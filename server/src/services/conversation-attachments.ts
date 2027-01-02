import { AgentSubmissionError } from './agents/submission.js';
import { sessionWorkspacePath } from './agents/session.js';
import {constants} from 'node:fs';
import {lstat,open,realpath,stat} from 'fs/promises';
import {extname,join} from 'path';
import {Readable} from 'node:stream';
import {getDb} from '../db/index.js';
import {createHash} from 'crypto';
import {isProjectAttachment} from './attachment-storage.js';
import {tabFileDirectory,tabFileAlias,tabUserFile} from './tab-storage.js';
import {conversationQuestionReply} from './conversation-question-reply.js';
import {MAX_FILE_UPLOAD_BYTES,MAX_FILE_UPLOAD_MB,saveBinaryUpload} from './file-upload.js';

export interface ConversationAttachment {kind:'image'|'file';name:string;path:string;offset?:number}
export type ConversationAnswerAttachments=Record<string,ConversationAttachment[]>;
/** Validate a whole answer group together so per-field uploads cannot bypass
 * the existing message-wide file count, image and size budgets. */
export async function validateConversationAnswerAttachments(sessionId:string,value:unknown):Promise<ConversationAnswerAttachments>{
  if(!value||typeof value!=='object'||Array.isArray(value))throw Error('回答附件格式无效');
  const groups=Object.entries(value);if(groups.length>20||groups.some(([id,files])=>!id||id.length>512||!Array.isArray(files)))throw Error('回答附件格式无效');
  const normalized=await validateConversationAttachments(sessionId,groups.flatMap(([,files])=>files));let offset=0;
  return Object.fromEntries(groups.map(([id,files])=>{const result=normalized.slice(offset,offset+files.length);offset+=files.length;return [id,result];}));
}
const MIB=1024*1024;
const maxGeneratedImageBytes = 10 * MIB;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');

/** Publish only the generated PNG bytes, in the already-authorized project file store. */
export async function publishConversationGeneratedImage(sessionId: string, encoded: string): Promise<string | undefined> {
  if (encoded.length > Math.ceil(maxGeneratedImageBytes / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length > maxGeneratedImageBytes || bytes.length < 33 ||
      !bytes.subarray(0, 8).equals(pngSignature) || bytes.toString('ascii', 12, 16) !== 'IHDR') return;

  try {
    const digest = createHash('sha256').update(bytes).digest('hex');
    const path = join(tabFileDirectory(sessionId, 'artifacts', true), `generated-image-${digest}.png`);
    const exists = await lstat(path).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!exists) await saveBinaryUpload(Readable.from([bytes]), path, bytes.length, 0o644).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
    const info = exists ?? await lstat(path);
    if (info.isFile() && info.size === bytes.length) return path;
  } catch { /* A missing or unavailable project file store cannot publish the image. */ }
}

export function formatConversationInput(text:string,attachments:ConversationAttachment[],includeImagePaths=false) {
  if(!attachments.length)return text;
  const files=attachments.filter(item=>includeImagePaths || item.kind==='file');
  return (text.trim()?text:'请查看附件。')+(files.length?'\n\n附件：\n'+files.map(item=>`- ${item.name}: ${item.path}`).join('\n'):'');
}

/** Native TUI history needs both image attachments and their inline text spans.
 * Positions from the browser use UTF-16; the native spans use UTF-8 bytes. */
export function nativeConversationInput(text:string,attachments:ConversationAttachment[]):[{type:'text';text:string;text_elements:{byteRange:{start:number;end:number};placeholder:string}[]},...{type:'localImage';path:string}[]] {
  const body=text.trim()?text:'请查看附件。';
  // Question-editor offsets refer to the answer, not its JSON envelope. Image
  // placeholders must never split that envelope or alter an answer's identity.
  const questionReply=conversationQuestionReply(body);
  const images=attachments.filter(item=>item.kind==='image').map((item,index)=>({item,index,offset:questionReply?body.length:Math.min(body.length,Math.max(0,item.offset??body.length))})).sort((a,b)=>a.offset-b.offset||a.index-b.index);
  let value='',cursor=0;
  const text_elements:{byteRange:{start:number;end:number};placeholder:string}[]=[];
  images.forEach(({offset,index})=>{
    value+=body.slice(cursor,offset);cursor=offset;
    const placeholder=`[Image #${index+1}]`,start=Buffer.byteLength(value);
    value+=placeholder;text_elements.push({byteRange:{start,end:start+Buffer.byteLength(placeholder)},placeholder});
  });
  value+=body.slice(cursor);
  return [{type:'text',text:formatConversationInput(value,attachments),text_elements},...attachments.filter(item=>item.kind==='image').map(item=>({type:'localImage' as const,path:item.path}))];
}

function inputKey(text:string,images:string[]) {
  return createHash('sha256').update(JSON.stringify([text.trim(),[...images].sort()])).digest('hex');
}
/** Display metadata stays in the application database, never in model text. */
export function rememberConversationAttachments(sessionId:string,clientId:string,text:string,attachments:ConversationAttachment[],nativeImages:boolean) {
  if(!attachments.length)return;
  const nativeText=nativeImages?nativeConversationInput(text,attachments)[0].text:formatConversationInput(text,attachments,true);
  const db = getDb();
  const body = text.trim() ? text : '请查看附件。';
  const encoded = JSON.stringify(attachments);
  // The stream can echo before submit returns. A rejected retry must never
  // replace the attachment metadata of an earlier message.
  const saved = db.prepare('SELECT input_text, attachments FROM conversation_attachments WHERE session_id=? AND client_id=?')
    .get(sessionId, clientId) as {input_text: string; attachments: string} | undefined;
  if (saved) {
    if (saved.input_text !== body || saved.attachments !== encoded)
      throw new AgentSubmissionError('消息标识已被其他内容使用', 'rejected');
    return;
  }
  const images = nativeImages ? attachments.filter(item => item.kind === 'image').map(item => item.path) : [];
  db.prepare('INSERT INTO conversation_attachments(session_id,client_id,input_key,input_text,attachments) VALUES(?,?,?,?,?)')
    .run(sessionId, clientId, inputKey(nativeText, images), body, encoded);
}

/** Both native localImage input and persisted image wrappers carry the same
 * uploaded path. Use it to restore metadata even after resume changes item IDs. */
export function conversationImagePaths(content:unknown):string[] {
  if(!Array.isArray(content))return [];
  return content.flatMap((part,index)=>{
    if(part?.type==='localImage' && typeof part.path==='string')return [part.path];
    if(part?.type==='input_text' && content[index+1]?.type==='input_image' && typeof part.text==='string') {
      const path=/^<image name=\[Image #\d+\] path="([\s\S]*)">$/.exec(part.text.trim())?.[1];return path?[path]:[];
    }
    return [];
  });
}

function attachmentPaths(sessionId:string, encoded:string): ConversationAttachment[] {
  return (JSON.parse(encoded) as ConversationAttachment[]).map(file=>({...file,path:tabFileAlias(sessionId,file.path)}));
}

function validAttachmentPath(sessionId:string,path:string,projectPath:string) {
  const tabFile=tabUserFile(path);
  return tabFile ? tabFile.id===sessionId&&tabFile.kind==='attachments' : isProjectAttachment(path,projectPath,true);
}

export function decorateConversationAttachments<T extends {role:string;text:string;client_id?:string;image_paths?:string[];attachments?:ConversationAttachment[]}>(sessionId:string,messages:T[]):T[] {
  return messages.map(message=>{
    const {image_paths,...visible}=message;
    if(message.role!=='user'||(!image_paths?.length && !message.client_id && !message.text.includes('\n\n附件：\n')))return visible as T;
    const row=getDb().prepare(`SELECT input_text,attachments FROM conversation_attachments WHERE session_id=? AND
      (client_id=? OR input_key=?) ORDER BY rowid DESC LIMIT 1`).get(sessionId,message.client_id||'',inputKey(message.text,image_paths||[])) as {input_text:string;attachments:string}|undefined;
    if(!row)return visible as T;
    const reply=conversationQuestionReply(row.input_text);
    return {...visible,text:reply?.text??row.input_text,attachments:attachmentPaths(sessionId,row.attachments),...(reply?{question_replies:reply.answers}:{})} as T;
  });
}

// Files may change between upload validation and dispatch. Never follow a
// replaced link, stream a device, or allocate beyond the remaining image budget.
async function readImageBytes(path: string, remaining: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || !info.size || info.size > remaining) throw Error('图片不可用');
    const data = Buffer.alloc(info.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== info.size) throw Error('图片已变化');
    return data.subarray(0, offset);
  } finally { await handle.close(); }
}

function imageMimeType(path: string, bytes: Buffer) {
  const extension = extname(path).toLowerCase();
  if (extension === '.png' && bytes.subarray(0, 8).equals(pngSignature)) return 'image/png';
  if (['.jpg', '.jpeg'].includes(extension) && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (extension === '.gif' && ['GIF87a', 'GIF89a'].includes(bytes.subarray(0, 6).toString())) return 'image/gif';
  if (extension === '.webp' && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  throw Error('图片格式无效');
}

export type ConversationImage = { type: 'image'; mimeType: string; data: string };

export async function encodeConversationImages(attachments: ConversationAttachment[]) {
  let remaining = 10 * MIB;
  const images: ConversationImage[] = [];
  for (const item of attachments) {
    if (item.kind !== 'image') continue;
    const bytes = await readImageBytes(item.path, remaining);
    remaining -= bytes.length;
    images.push({ type: 'image', mimeType: imageMimeType(item.path, bytes), data: bytes.toString('base64') });
  }
  return images;
}

/** Embedded image inputs in older transcripts have neither the upload path
 * nor the browser's ID. A repeated prompt alone cannot identify its images. */
export async function recoverConversationImageAttachments(sessionId:string,nativeId:string|null,messageId:string,projectPath:string,text:string,digests:string[],storageId=sessionId) {
  const db=getDb();
  const linked=nativeId && db.prepare(`SELECT a.input_text,a.attachments FROM conversation_input_links l
    JOIN conversation_attachments a USING (session_id,client_id)
    WHERE l.session_id=? AND l.native_id=? AND l.message_id=?`).get(sessionId,nativeId,messageId) as {input_text:string;attachments:string}|undefined;
  if(linked)return {text:linked.input_text,attachments:attachmentPaths(sessionId,linked.attachments)};
  const footer=text.lastIndexOf('\n\n附件：\n');
  const original=footer<0?text:text.slice(0,footer).trim();
  const candidates=db.prepare(`SELECT input_text,attachments FROM conversation_attachments
    WHERE session_id=? AND input_text IN (?,?) LIMIT 9`).all(sessionId,text,original) as Array<{input_text:string;attachments:string}>;
  if(candidates.length>8)return undefined;
  let match: {text:string; attachments:ConversationAttachment[]} | undefined;
  for(const row of candidates) {
    try {
      const attachments=attachmentPaths(sessionId,row.attachments);
      if(!Array.isArray(attachments)||attachments.length>8)continue;
      const files=attachments.filter(item=>item.kind==='file');
      const images=attachments.filter(item=>item.kind==='image');
      if(images.length!==digests.length||formatConversationInput(row.input_text,files,true).trim()!==text)continue;
      let remaining=10*MIB, verified=true;
      for(const [index,image] of images.entries()) {
        const path=await realpath(image.path);
        if(!validAttachmentPath(storageId,path,projectPath)){verified=false;break;}
        const data=await readImageBytes(path,remaining);
        if(createHash('sha256').update(data).digest('hex')!==digests[index]){verified=false;break;}
        remaining-=data.length;
      }
      if(!verified)continue;
      if(match&&JSON.stringify(match.attachments)!==JSON.stringify(attachments))return undefined;
      match={text:row.input_text,attachments};
    }catch{/* Missing files or corrupt metadata cannot establish identity. */}
  }
  return match;
}

/** Only files saved by the existing project-scoped paste/upload endpoints
 * can be sent as native images. Resolve symlinks before trusting a path. */
export async function validateConversationAttachments(sessionId:string,value:unknown):Promise<ConversationAttachment[]> {
  if(value===undefined)return [];
  if(!Array.isArray(value)||value.length>8)throw new Error('每条消息最多支持 8 个附件');
  if(!value.length)return [];
  const session=getDb().prepare('SELECT id,project_id FROM sessions WHERE id=?').get(sessionId) as {id:string; project_id:string|null}|undefined;
  const workspace=session && sessionWorkspacePath(session);
  if(!workspace)throw new Error('当前会话没有可用的工作目录');
  try {
    const attachments:ConversationAttachment[]=[];let total=0,images=0;
    for(const item of value) {
      if(!item || !['image','file'].includes(item.kind) || typeof item.name!=='string' || !item.name.trim() || item.name.length>255 || /[\0\r\n]/.test(item.name) || typeof item.path!=='string' || item.path.length>4096)throw new Error();
      const path=await realpath(tabFileAlias(sessionId,item.path));if(!validAttachmentPath(sessionId,path,workspace))throw new Error();
      const info=await stat(path);if(!info.isFile())throw new Error();
      total+=info.size;
      if(item.kind==='image') {
        if(info.size>10*MIB)throw new Error();images+=info.size;
        const handle=await open(path,'r');const header=Buffer.alloc(16);try{await handle.read(header,0,16,0);}finally{await handle.close();}
        imageMimeType(path, header);
      }
      if(item.offset!==undefined&&(!Number.isSafeInteger(item.offset)||item.offset<0||item.offset>65536))throw new Error();
      attachments.push({kind:item.kind,name:item.name,path,...(item.offset!==undefined?{offset:item.offset}:{})});
    }
    if(total>MAX_FILE_UPLOAD_BYTES || images>10*MIB)throw new Error(`附件总大小最多 ${MAX_FILE_UPLOAD_MB} MB，其中图片总大小最多 10 MB`);
    return attachments;
  } catch(error) {
    if(error instanceof Error && error.message.startsWith('附件总大小'))throw error;
    throw new Error('附件不可用，请通过当前会话重新上传');
  }
}

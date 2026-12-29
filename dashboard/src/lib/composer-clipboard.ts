import {composerContents} from './conversation-composer';
import type {ConversationAttachment, DraftAttachment} from './conversation-attachments';
import {conversationClientId} from './conversation-timeline';

type CopiedAttachment = Required<ConversationAttachment> & {size:number};
export interface ComposerCopy {
  sessionId:string;
  projectId:string|null;
  attachments:CopiedAttachment[];
}
export interface ComposerClipboard {
  userId:string;
  sessionId:string;
  paste?:(copy:ComposerCopy, replaced:string[], index:number)=>DraftAttachment[]|undefined;
}

const format='application/x-octoally-composer';
const storageKey='octoally-composer-clipboard';
type Snapshot = ComposerCopy & {id:string;userId:string};
let latest:Snapshot|undefined;

// Keep only the latest references locally. Neither file paths nor preview URLs
// belong on the system clipboard, and pasted HTML is never mounted or fetched.
export function copyComposer(data:DataTransfer, range:Range, items:DraftAttachment[], projectId:string|null, owner:ComposerClipboard) {
  const {text,positions}=composerContents(range.cloneContents());
  if(!positions.length)return;
  const attachments:CopiedAttachment[]=[];
  let plain='',start=0;
  for(const [id,offset] of positions){
    const item=items.find(value=>value.id===id);
    if(!item?.path||item.status!=='ready')return '请等附件上传成功后再复制。';
    const {name,path,kind,size}=item;
    attachments.push({name,path,kind,size,offset});
    plain+=text.slice(start,offset)+'['+name+']';
    start=offset;
  }
  plain+=text.slice(start);
  const id=conversationClientId();
  latest={id,userId:owner.userId,sessionId:owner.sessionId,projectId,attachments};
  try{localStorage.setItem(storageKey,JSON.stringify(latest));}catch{/* Same-page paste still works. */}
  data.setData('text/plain',plain);
  const fallback=document.createElement('span');
  fallback.dataset.octoallyCopy=id;
  fallback.textContent=plain;
  data.setData('text/html',fallback.outerHTML);
  try{data.setData(format,id);}catch{/* Some browsers only preserve HTML. */}
  return '';
}

export function readComposerCopy(data:DataTransfer,userId:string) {
  const id=data.getData(format)||data.getData('text/html').match(/data-octoally-copy="([a-f0-9]{32})"/)?.[1];
  if(!id||!/^[a-f0-9]{32}$/.test(id))return;
  let copy=latest;
  if(copy?.id!==id){
    try{copy=JSON.parse(localStorage.getItem(storageKey)||'null');}catch{return;}
  }
  if(!copy||copy.id!==id||copy.userId!==userId||typeof copy.sessionId!=='string'||
    (copy.projectId!==null&&typeof copy.projectId!=='string')||
    !Array.isArray(copy.attachments)||!copy.attachments.length||copy.attachments.length>8)return;
  let text=data.getData('text/plain').replace(/\r\n/g,'\n'),previous=0;
  for(const item of copy.attachments){
    if(!item||typeof item.path!=='string'||!item.path.startsWith('/')||typeof item.name!=='string'||
      !['file','image'].includes(item.kind)||!Number.isSafeInteger(item.size)||item.size<0||
      !Number.isSafeInteger(item.offset)||item.offset<previous)return;
    const label='['+item.name+']';
    if(!text.startsWith(label,item.offset))return;
    text=text.slice(0,item.offset)+text.slice(item.offset+label.length);
    previous=item.offset;
  }
  return {copy,text};
}

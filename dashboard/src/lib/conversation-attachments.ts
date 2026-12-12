export interface ConversationAttachment {kind:'image'|'file';name:string;path:string;offset?:number}
export function attachmentLabel(items: Pick<ConversationAttachment, 'kind' | 'name'>[], index: number) {
  const item = items[index];
  if (item.kind === 'file' && item.name.trim()) {
    const characters = Array.from(item.name);
    return characters.length <= 22 ? item.name : `${characters.slice(0, 11).join('')}…${characters.slice(-9).join('')}`;
  }
  const number = items.slice(0, index + 1).filter(other => other.kind === item.kind).length;
  return `${item.kind === 'image' ? '图片' : '文件'} ${number}`;
}

export function formatConversationInput(text:string,attachments:ConversationAttachment[]) {
  if(!attachments.length)return text;
  return `${text.trim()?text:'请查看附件。'}\n\n<agentmanager_attachments>\n${JSON.stringify(attachments.map(({kind,name,path})=>({kind,name,path})))}\n</agentmanager_attachments>`;
}
export function parseConversationInput(text:string):{text:string;attachments:ConversationAttachment[]} {
  const marker='\n\n<agentmanager_attachments>\n',position=text.lastIndexOf(marker);
  if(position<0 || !text.endsWith('\n</agentmanager_attachments>'))return {text,attachments:[]};
  try {
    const items:unknown=JSON.parse(text.slice(position+marker.length,-'\n</agentmanager_attachments>'.length));
    if(!Array.isArray(items)||items.length>8||items.some(item=>!item || !['image','file'].includes(item.kind)||typeof item.name!=='string'||item.name.length>255||typeof item.path!=='string'||item.path.length>4096||!item.path.startsWith('/')))return {text,attachments:[]};
    return {text:text.slice(0,position),attachments:items};
  }catch{return {text,attachments:[]};}
}

export interface DraftAttachment {id:string;name:string;kind:'image'|'file';size:number;path?:string;thumbnail?:string;status:'queued'|'packing'|'uploading'|'ready'|'error';error?:string;retryable?:false;offset?:number;progress?:number}

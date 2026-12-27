import type {ConversationAttachment} from './conversation-attachments';
import {isConversationQuote,type ConversationQuote} from './conversation-quote';
export interface BatchEntry {createdAt?:string;id:string;text:string;attachments:ConversationAttachment[]}
export interface ComposerState {restoredInput?:{clientId:string;nativeId:string};mode:'immediate'|'batch';draft:string;draftQuote?:ConversationQuote;draftAttachments?:ConversationAttachment[];entries:BatchEntry[];pending:{id:string;entryIds:string[];nativeId:string|null}|null;briefContext?:{prefix:string;nativeId:string;inputIdentity:string}}
export const emptyComposer=():ComposerState=>({mode:'immediate',draft:'',entries:[],pending:null});
export const composerKey=(userId:string|undefined,sessionId:string)=>`agentmanager-composer:${JSON.stringify([userId||'anonymous',sessionId])}`;
export function loadComposer(key:string):ComposerState {
 const raw=localStorage.getItem(key);if(!raw)return emptyComposer();
 const value=JSON.parse(raw) as ComposerState;
 if(!value||!['immediate','batch'].includes(value.mode)||typeof value.draft!=='string'||!Array.isArray(value.entries)||value.entries.some(e=>typeof e.id!=='string'||typeof e.text!=='string'||!Array.isArray(e.attachments)))throw Error('保存的草稿无法读取，请保留浏览器数据');
 if(value.draftQuote!==undefined&&!isConversationQuote(value.draftQuote))throw Error('保存的草稿引用无法读取');
 if(value.draftAttachments!==undefined&&(!Array.isArray(value.draftAttachments)||value.draftAttachments.length>8||value.draftAttachments.some(a=>!a||!['image','file'].includes(a.kind)||typeof a.name!=='string'||typeof a.path!=='string')))throw Error('保存的草稿附件无法读取');
 if(value.pending!==null&&(!value.pending||typeof value.pending.id!=='string'||!Array.isArray(value.pending.entryIds)||value.pending.entryIds.some(id=>typeof id!=='string')))throw Error('保存的发送状态无法读取');
 if(value.briefContext!==undefined&&(!value.briefContext||typeof value.briefContext.prefix!=='string'||value.briefContext.prefix.length>32768||typeof value.briefContext.nativeId!=='string'||!value.briefContext.nativeId||value.briefContext.nativeId.length>2048||typeof value.briefContext.inputIdentity!=='string'||value.briefContext.inputIdentity.length>262144))throw Error('保存的简要历史无法读取');
 return value;
}
export function saveComposer(key:string,value:ComposerState){localStorage.setItem(key,JSON.stringify(value));}
export function combinedBatch(entries:BatchEntry[]) {
 let text='';const attachments:ConversationAttachment[]=[];
 for(const [index,entry] of entries.entries()){if(index)text+='\n\n';const start=text.length;text+=entry.text;attachments.push(...entry.attachments.map(a=>({...a,offset:start+(a.offset??entry.text.length)})));}
 return {text,attachments};
}

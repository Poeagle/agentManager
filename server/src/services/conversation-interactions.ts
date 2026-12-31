import {formatConversationInput,type ConversationAnswerAttachments} from './conversation-attachments.js';
/** Only native, explicitly identified human requests become interactive cards. */
export interface ConversationQuestion {
  id:string;header:string;question:string;isOther:boolean;isSecret:boolean;multiSelect?:boolean;
  options:Array<{label:string;description:string}>|null;
}
export interface ConversationInteraction {
  id:string;turn_id:string;kind:'question'|'command'|'file'|'permissions';
  title:string;detail:string;blocking:boolean;submitted:boolean;
  questions?:ConversationQuestion[];
}
const object=(value:unknown):value is Record<string,any>=>!!value && typeof value==='object' && !Array.isArray(value);
const text=(value:unknown,max=12000)=>typeof value==='string'?value.slice(0,max):'';
export function conversationQuestions(items: unknown): ConversationQuestion[] | null {
  if (!Array.isArray(items) || !items.length || items.length > 20) return null;
  const ids=new Set<string>();const questions:ConversationQuestion[]=[];
  for(const q of items) {
    if(!object(q)||typeof q.id!=='string'||!q.id||ids.has(q.id)||typeof q.question!=='string')return null;
    ids.add(q.id);
    if(q.options!==null && q.options!==undefined && (!Array.isArray(q.options)||q.options.length>30||q.options.some((o:any)=>!object(o)||typeof o.label!=='string'||o.label.length>1000)))return null;
    questions.push({id:q.id,header:text(q.header,200),question:text(q.question),isOther:q.isOther===true,isSecret:q.isSecret===true,
      ...(q.multiSelect === true && {multiSelect:true}),
      options:q.options?.map((o:any)=>({label:o.label,description:text(o.description,3000)}))||null});
  }
  return questions;
}
export function approvalDecision(value:unknown):'accept'|'decline'|'cancel' {
  if(!object(value))throw Error('回答格式无效');
  const {decision}=value;
  if(decision!=='accept'&&decision!=='decline'&&decision!=='cancel')throw Error('请选择允许本次、拒绝或取消');
  return decision;
}
export function questionAnswer(request:ConversationInteraction,value:unknown) {
  if(request.kind!=='question'||!object(value))throw new Error('回答格式无效');
  if(!object(value.answers)||Object.keys(value.answers).length!==request.questions!.length)throw new Error('请回答全部问题');
  const attached=value.attachments as ConversationAnswerAttachments|undefined;
  if(attached&&(!object(attached)||Object.keys(attached).some(id=>!request.questions!.some(q=>q.id===id))))throw Error('回答附件不属于当前问题');
  const answers:Record<string,{answers:string[]}>=Object.create(null);
  for(const question of request.questions!) {
    const answer=value.answers[question.id];
    if(!object(answer)||!Array.isArray(answer.answers)||answer.answers.length!==1||typeof answer.answers[0]!=='string'||!answer.answers[0].trim()||Buffer.byteLength(answer.answers[0])>16000)throw new Error('请回答全部问题，每条回答不超过 16 KB');
    const selected=answer.answers[0];
    if(question.options?.length && !question.isOther && !question.options.some(option=>option.label===selected))throw new Error('请选择提供的选项');
    const files=attached?.[question.id]||[];
    if(files.length&&(question.isSecret||question.options?.length&&!question.isOther))throw Error('此问题不支持附件，请使用自由回答');
    const text=formatConversationInput(selected,files,true);if(Buffer.byteLength(text)>16000)throw Error('回答及附件引用超过 16 KB，请减少内容');
    answers[question.id]={answers:[text]};
  }
  return {answers};
}

export interface ConversationAsyncQuestion {id?:string;title:string;options:string[]|null}
export type {ConversationQuestionReply} from "./conversation-question-reply.js";

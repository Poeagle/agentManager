import {conversationQuestions,questionAnswer,type ConversationInteraction,type ConversationAsyncQuestion} from '../../conversation-interactions.js';
import {conversationQuestionReply as platformReply} from '../../conversation-question-reply.js';
const object=(value:unknown):value is Record<string,any>=>!!value && typeof value==='object' && !Array.isArray(value);
const text=(value:unknown,max=12000)=>typeof value==='string'?value.slice(0,max):'';
export function nativeInteraction(frame:any,threadId:string):ConversationInteraction|null {
  const p=frame?.params;
  if(!object(p)||p.threadId!==threadId||typeof p.turnId!=='string'||!['number','string'].includes(typeof frame.id))return null;
  const common={id:JSON.stringify(frame.id),turn_id:p.turnId,blocking:true,submitted:false};
  if(frame.method==='item/tool/requestUserInput') {
    const questions = conversationQuestions(p.questions);
    if (!questions) return null;
    return {...common,kind:'question',title:'Agent 需要你的回答',detail:'',blocking:p.isBlocking!==false,questions};
  }
  if(frame.method==='item/commandExecution/requestApproval')return {...common,kind:'command',title:'确认执行命令',detail:[text(p.reason),text(p.command),p.cwd?`工作目录：${text(p.cwd,4000)}`:''].filter(Boolean).join('\n\n')};
  if(frame.method==='item/fileChange/requestApproval')return {...common,kind:'file',title:'确认修改文件',detail:[text(p.reason),p.grantRoot?`允许修改范围：${text(p.grantRoot,4000)}`:''].filter(Boolean).join('\n\n')};
  if(frame.method==='item/permissions/requestApproval' && object(p.permissions))return {...common,kind:'permissions',title:'确认申请权限',detail:[text(p.reason),text(JSON.stringify(p.permissions,null,2))].filter(Boolean).join('\n\n')};
  return null;
}

/** Construct a response from the request we actually received; never relay a
 * browser-supplied protocol frame, permission profile, or persistent grant. */
export function nativeInteractionAnswer(request:ConversationInteraction,params:any,value:unknown):unknown {
  if(!object(value))throw new Error('回答格式无效');
  if(request.kind!=='question') {
    if(!['accept','decline','cancel'].includes(value.decision))throw new Error('请选择允许本次、拒绝或取消');
    if(request.kind==='permissions')return {permissions:value.decision==='accept'?Object.fromEntries(Object.entries(params.permissions).filter(([,v])=>v!==null)):{},scope:'turn'};
    return {decision:value.decision};
  }
  return questionAnswer(request,value);
}

/** Codex also delivers nonblocking questions as AgentMessage metadata. They
 * complete their tool call immediately; answers arrive as a later user turn. */
export function conversationAsyncQuestions(item:any):ConversationAsyncQuestion[]|undefined {
  if(item?.delivery!=='async'||!Array.isArray(item.questions)||!item.questions.length||item.questions.length>20)return;
  const questions:ConversationAsyncQuestion[]=[];
  for(const [index,q] of item.questions.entries()) {
    if(!object(q)||typeof q.title!=='string'||!q.title.trim()||q.title.length>12000)return;
    if(q.options!==null&&q.options!==undefined&&(!Array.isArray(q.options)||q.options.length>30||q.options.some((option:unknown)=>typeof option!=='string'||!option.trim()||option.length>1000)))return;
    questions.push({...typeof item.id==='string'&&item.id.length<=200?{id:JSON.stringify(['request_user_input_async',item.id,index])}:{},title:q.title,options:q.options?.length?[...q.options]:null});
  }
  return questions;
}


/** Match Codex's complete reply envelope. It resolves the same question in
 * other attached clients; quoted/partial JSON remains ordinary user text. */
export function conversationQuestionReply(text:string,repairNativeImages=false):ReturnType<typeof platformReply> {
  // Older platform uploads inserted editor image spans into the JSON wrapper.
  // Repair only when the native input independently contains an actual image;
  // ordinary text and quoted envelopes keep the strict default interpretation.
  if(repairNativeImages)return conversationQuestionReply(text)??conversationQuestionReply(text.replace(/\[Image #\d+\]/g,''));
  let value=text.trim();
  if(value.startsWith('# Context from my IDE setup:\n')) {const marker='\n## My request for Codex:\n',offset=value.lastIndexOf(marker);if(offset<0)return;value=value.slice(offset+marker.length).trim();}
  return platformReply(value);
}

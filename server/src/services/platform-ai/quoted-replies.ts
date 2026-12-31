import type {FastifyInstance} from 'fastify';
import {createHash} from 'crypto';
import {basename} from 'node:path';
import {customAlphabet} from 'nanoid';
import {requireChat} from './agent-chats.js';
import {getDb} from '../../db/index.js';
import {userCanUseSessionTool} from '../../auth.js';
import {agentForSession} from '../agents/index.js';
import {getSession} from '../session-manager.js';
import {readAgentRuntime} from '../agents/session.js';
import {sessionBindingId,nativeConversationId} from '../session-identity.js';
import {sessionPresenter} from '../session-labels.js';
import type {AgentTextMessage} from '../prompt-context.js';
import {ChannelError,compactText} from './channels.js';
import {messageAttachments,ownedImage,prepareImages} from './attachments.js';
import {channelQuoteSuffix} from './channel-inputs.js';
import {formatTaskNotification,trackTask,type Conversation,type InboxMessage} from './store.js';
import {notificationInputBoundary,settleNotificationsForInput,markNotificationsRead} from '../notifications.js';
import {encodeConversationQuestionReply,questionReplyReference,type ConversationQuestionReply} from '../conversation-question-reply.js';
import type {ConversationAttachment} from '../conversation-attachments.js';
import {observeSendGuardCompaction} from '../conversation-send-guard.js';
import {prepareBriefSend} from '../../shared/conversation-brief.js';

const token = customAlphabet('23456789abcdefghjkmnpqrstuvwxyz',12);
export const quotedReplyOperationId=(messageId:string)=>'quoted_'+messageId;
const ROUTE_TTL = 7*24*60*60*1000;
export interface ReplyTarget {session_id:string;native_id:string;environment_id:string;turn_key:string|null}
type QuotedReplyResume = {
  nativeId: string;
  environmentId: string;
  turnKey: string | null;
  action: 'brief'|'new'|'compact';
  input: string;
  cursor: number;
  warning?: string;
};
type ProjectNoticeAuthorizer=(key:string,conversationId:string)=>{channel_id:string;external_user_id:string;chat_id:string};
interface ReplyRoute extends ReplyTarget {id:string;notice_id:string;user_id:string;channel_id:string;external_user_id:string;chat_id:string;notice_key:string;expires_at:number}

/** Native references identify a request; ordinary web input falls back to its stable public record. */
export function replyTurnKey(message?:AgentTextMessage):string|null {
  if(!message)return null;
  if(message.task_reference)return 'ref:'+message.task_reference;
  return message.timestamp?'message:'+createHash('sha256').update(JSON.stringify([message.timestamp,message.text])).digest('hex'):null;
}
export function notificationReplyTarget(sessionId:string,turnKey:string|null):ReplyTarget|null {
  const session=getSession(sessionId),native=session&&nativeConversationId(session);
  return session&&native?{session_id:sessionId,native_id:native,environment_id:sessionBindingId(session),turn_key:turnKey}:null;
}

/** WeCom quotes contain text, not the original message ID. Match the delivered
 * text within the authorized chat; ambiguous identical notices fail closed. */
function quoteHash(text: string): string {
  const normalized = text.replace(/\r\n?/g,'\n').replace(/^ {0,3}#{1,6}\s+/gm,'')
    .replace(/^[ \t]*[·•●][ \t]+/gm,'- ')
    .replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)/g,'$1').replace(/\*\*([^*]+)\*\*/g,'$1')
    .replace(/\\([\\`*_[\]<>])/g,'$1').replace(/`([^`\n]+)`/g,'$1').replace(/\s+/g,' ').trim();
  return createHash('sha256').update(normalized).digest('hex');
}

/** Called only after outbound authorization. Freeze the actual Markdown sent
 * in the existing outbox metadata so retries and renames keep quote identity. */
export function prepareReplyNotification(input:{noticeId:string;noticeKey:string;target:ReplyTarget;userId:string;channelId:string;externalUserId:string;chatId:string;content:string}):string {
  const db=getDb(),now=Date.now();
  db.prepare('DELETE FROM platform_ai_reply_routes WHERE expires_at<?').run(now);
  let route=db.prepare('SELECT * FROM platform_ai_reply_routes WHERE notice_id=?').get(input.noticeId) as ReplyRoute|undefined;
  if(!route){
    // Bound the mapping independently from history retention; old notifications then fail closed.
    db.prepare('DELETE FROM platform_ai_reply_routes WHERE id IN (SELECT id FROM platform_ai_reply_routes ORDER BY expires_at DESC LIMIT -1 OFFSET 9999)').run();
    const id=token();
    db.prepare(`INSERT INTO platform_ai_reply_routes(id,notice_id,notice_key,user_id,channel_id,external_user_id,chat_id,session_id,native_id,environment_id,turn_key,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,input.noticeId,input.noticeKey,input.userId,input.channelId,input.externalUserId,input.chatId,input.target.session_id,input.target.native_id,input.target.environment_id,input.target.turn_key,now+ROUTE_TTL);
    route=db.prepare('SELECT * FROM platform_ai_reply_routes WHERE id=?').get(id) as ReplyRoute;
  }
  if(route.user_id!==input.userId||route.channel_id!==input.channelId||route.external_user_id!==input.externalUserId||route.chat_id!==input.chatId)throw new ChannelError('通知接收身份或聊天已变化，请等待最新通知。',409,true);
  const session=getSession(route.session_id);
  const label=session?sessionPresenter(input.userId)(session):null;
  const names=[label?.project_name,label?.tab_name].filter(Boolean);
  const heading=formatTaskNotification(names.join(' | ')||'工作会话','');
  const legacyHeading=formatTaskNotification(names.join(' / ')||'工作会话','');
  const row=db.prepare('SELECT reply_context FROM platform_ai_outbox WHERE id=?').get(input.noticeId) as {reply_context:string};
  const metadata=JSON.parse(row.reply_context);
  const body=input.content.startsWith(heading)?input.content
    : heading+(input.content.startsWith(legacyHeading)?input.content.slice(legacyHeading.length):input.content);
  const content=metadata.wecom_quote_text||compactText(body,4000);
  db.prepare("UPDATE platform_ai_outbox SET reply_context=json_set(reply_context,'$.wecom_quote_text',?,'$.wecom_quote_hash',?) WHERE id=?").run(content,quoteHash(content),input.noticeId);
  return content;
}

export function quotedReplyRoute(text:string,identity?:{channelId:string;externalUserId:string;chatId:string},allowGroupQuote=false):string|undefined {
  if(text.length>24000)throw new ChannelError('引用内容过长，请只引用一条任务通知。',400,true);
  if(identity){
    const routes=getDb().prepare(`SELECT r.id FROM platform_ai_reply_routes r
      JOIN platform_ai_outbox o ON o.id=r.notice_id
      JOIN platform_ai_bindings b ON b.channel_id=r.channel_id AND b.external_user_id=r.external_user_id AND b.user_id=r.user_id
      WHERE r.channel_id=? AND r.external_user_id=? AND r.chat_id=? AND r.expires_at>=?
      AND o.status IN ('sending','sent','pending') AND json_extract(o.reply_context,'$.wecom_quote_hash')=? LIMIT 2`)
      .all(identity.channelId,identity.externalUserId,identity.chatId,Date.now(),quoteHash(text)) as Array<{id:string}>;
    if(routes.length===1)return routes[0].id;
    if(routes.length>1)throw new ChannelError('引用内容对应多条相同通知，无法确定原轮次，请打开原 agent 回复。',409,true);
  }
  // Exact delivered content wins over marker-like text inside the Agent body.
  // Old visible headers remain readable until their seven-day routes expire.
  const tokens=[...new Set([...text.matchAll(/(?:^|\n)【[^\r\n】]{1,160} · AM-([23456789abcdefghjkmnpqrstuvwxyz]{12})】/g)].map(match=>match[1]))];
  if(tokens.length>1)throw new ChannelError('引用了多个通知目标，请只引用一条通知回复。',400,true);
  if(tokens.length===1&&text.startsWith('【'))return tokens[0];
  const heading = text.trimStart().split(/\r?\n/, 1)[0].replace(/^\*\*|\*\*$/g, '');
  const looksLikeNotice = heading === '工作会话' || /^[^|\r\n]{1,160} (?:\||\/) [^|\r\n]{1,160}$/.test(heading);
  if (allowGroupQuote && !tokens.length && !looksLikeNotice) return undefined;
  throw new ChannelError('这条引用没有可识别的通知关联，请引用最新通知或打开原 agent 回复。',400,true);
}

/** Use only notices that reached this sender's chat before their message. */
export function recentWecomNotices(conversation: Conversation, receivedAt: number) {
  const notices = getDb().prepare(`
    SELECT r.*, json_extract(o.reply_context,'$.wecom_quote_text') AS content,
      COALESCE(json_extract(o.reply_context,'$.wecom_sent_at'), r.expires_at - @ttl) AS delivered_at
    FROM platform_ai_reply_routes r JOIN platform_ai_outbox o ON o.id=r.notice_id
    WHERE r.channel_id=@channel_id AND r.external_user_id=@external_user_id
      AND r.chat_id=@external_chat_id AND r.user_id=@user_id AND o.conversation_id=@id
      AND o.status='sent' AND r.expires_at>=@receivedAt AND r.turn_key IS NOT NULL
      AND COALESCE(json_extract(o.reply_context,'$.wecom_sent_at'), r.expires_at - @ttl)<=@receivedAt
    ORDER BY delivered_at DESC, o.rowid DESC LIMIT 30
  `).all({...conversation, ttl: ROUTE_TTL, receivedAt}) as Array<ReplyRoute & {content: string|null; delivered_at: number}>;
  const seen = new Set<string>();
  return notices.flatMap(notice => {
    if (!notice.content || seen.has(notice.session_id) || seen.size >= 5) return [];
    const session = getSession(notice.session_id);
    if (!session || session.created_by_user_id !== conversation.user_id ||
      !userCanUseSessionTool(conversation.user_id, session.id, agentForSession(session).descriptor.id, session.mode === 'terminal' ? 'terminal' : 'session')) return [];
    seen.add(session.id);
    const label = sessionPresenter(conversation.user_id)(session);
    return [{route_id: notice.id, project: label.project_name, tab: label.tab_name, delivered_at: new Date(notice.delivered_at).toISOString(), content: notice.content.slice(0, 1500)}];
  });
}

/** Old routes can recover a missing turn only from the exact structured question. */
function quotedQuestion(route: ReplyRoute) {
  if (!route.notice_key.startsWith('project-notice:') || !route.notice_key.includes(':input:')) return;
  const row=getDb().prepare(`SELECT n.id,n.source_id,n.message_id,n.turn_id,n.state FROM platform_ai_outbox o
    JOIN notifications n ON n.id=json_extract(o.reply_context,'$.personal_notification_id')
    WHERE o.id=? AND o.dedupe_key=? AND n.kind='question' AND n.message_id IS NOT NULL
      AND n.user_id=? AND n.session_id=? AND n.native_id=?`)
    .get(route.notice_id,route.notice_key,route.user_id,route.session_id,route.native_id) as
      {id:number;source_id:string;message_id:string;turn_id:string|null;state:string}|undefined;
  if (row?.source_id.startsWith('question:') && route.notice_key.endsWith(`:structured:${row.id}:${row.message_id}`)) return row;
}

/** Does not invoke a model or retry a possibly submitted write. Durable operation records fence restarts. */
export async function dispatchQuotedReply(app:FastifyInstance,conversation:Conversation,message:InboxMessage,authorizeProjectNotice:ProjectNoticeAuthorizer,assertAuthorized:()=>void,signal?:AbortSignal, routeId?:string):Promise<string> {
  // Session observers also use the lightweight reply identity helpers.
  // Load the MCP tool registry only when actually dispatching a reply.
  const {platformApi,PlatformApiError,copyImagesToSession,uploadChannelImages}=await import('./tools.js');
  const id=routeId ?? JSON.parse(message.reply_context).direct_route;
  const grantId=typeof id==='string' && id.startsWith('agent:') ? id.slice(6) : undefined;
  const grant=grantId ? requireChat(conversation.user_id,conversation.id,grantId,'receive') : undefined;
  const target=grant && notificationReplyTarget(grant.session_id,null);
  if(grant&&!target)throw new ChannelError('接收 agent 尚未就绪，请先在网页恢复会话。',409,true);
  const route:ReplyRoute|undefined=target ? {...target,id,notice_id:'',notice_key:'',expires_at:Infinity,
    user_id:conversation.user_id,channel_id:conversation.channel_id!,external_user_id:conversation.external_user_id,
    chat_id:conversation.external_chat_id} :
    getDb().prepare('SELECT * FROM platform_ai_reply_routes WHERE id=?').get(id) as ReplyRoute|undefined;
  if(!route||route.expires_at<Date.now())throw new ChannelError('通知关联已过期，请打开原 agent 或引用最新通知。',409,true);
  if(route.user_id!==conversation.user_id||route.channel_id!==conversation.channel_id||route.external_user_id!==conversation.external_user_id||route.chat_id!==conversation.external_chat_id)throw new ChannelError('这条通知不属于当前用户或聊天，未投递。',403,true);
  const operationId=quotedReplyOperationId(message.id);
  const db=getDb();
  const previous=db.prepare('SELECT status,result,arguments FROM platform_ai_operations WHERE id=?').get(operationId) as
    {status:string;result:string|null;arguments:string}|undefined;
  const saved=previous?.status==='retry' ? JSON.parse(previous.arguments) : undefined;
  const resume:QuotedReplyResume|undefined=saved?.route_id===route.id ? saved?.resume : undefined;
  if(previous&&!resume)return previous.status==='done'&&previous.result?previous.result:'上次投递结果待核对，为避免重复执行，未再次发送。请查看原 agent。';
  const sourceTaskId=route.notice_key.startsWith('task:')?route.notice_key.split(':')[1]:null;
  const assertSource=()=>{
    if(grant)requireChat(conversation.user_id,conversation.id,grant.id,'receive');
    // Project rules and tracked tasks remain the source of notification authorization.
    if(route.notice_key.startsWith('project-notice:')){
      const recipient=authorizeProjectNotice(route.notice_key,(getDb().prepare('SELECT conversation_id FROM platform_ai_outbox WHERE id=?').get(route.notice_id) as {conversation_id:string}|undefined)?.conversation_id||'');
      if(recipient.channel_id!==route.channel_id||recipient.external_user_id!==route.external_user_id||recipient.chat_id!==route.chat_id)throw new ChannelError('通知接收绑定已变化，请引用最新通知。',403,true);
    }
    if(sourceTaskId){
      const task=getDb().prepare('SELECT status FROM platform_ai_tasks WHERE id=?').get(sourceTaskId) as {status:string}|undefined;
      if(!task||['cancelled','superseded','suspended','failed'].includes(task.status))throw new ChannelError('原任务已停止或被替代，请引用最新通知。',409,true);
    }
  };
  assertSource();
  const checkSession=(expectedNativeId=route.native_id,expectedEnvironment=route.environment_id)=>{
    const session=getSession(route.session_id);
    if(!session||nativeConversationId(session)!==expectedNativeId||sessionBindingId(session)!==expectedEnvironment)throw new ChannelError('agent 已更换对话或账号，旧通知不能继续回复，请引用最新通知。',409,true);
    if(session.created_by_user_id!==conversation.user_id||!userCanUseSessionTool(conversation.user_id,session.id,agentForSession(session).descriptor.id,session.mode==='terminal'?'terminal':'session'))throw new ChannelError('当前账号已无权向该 agent 发送消息。',403,true);
    return session;
  };
  const checkTarget=()=>checkSession(resume?.nativeId,resume?.environmentId);
  let session=checkTarget();
  const expectedQuestionTurn=route.turn_key?.startsWith('turn:')?route.turn_key.slice(5):undefined;
  const question=!grant&&(!route.turn_key||expectedQuestionTurn)?quotedQuestion(route):undefined;
  const questionTurn=question?.turn_id;
  const pendingQuestionError=()=>new ChannelError('原问题已更新、已回答或无法确认，请打开原 agent 核对',409,true);
  if(expectedQuestionTurn&&questionTurn!==expectedQuestionTurn)throw pendingQuestionError();
  if(!grant&&!route.turn_key&&!questionTurn)throw new ChannelError('原通知缺少任务轮次依据，请打开 agent 核对后回复',409,true);
  if(question?.turn_id&&question.state!=='pending')throw pendingQuestionError();
  // Check before copying attachments. Multiple chats may address the same agent.
  if(grant?.reply && db.prepare("SELECT 1 FROM platform_ai_tasks WHERE session_id=? AND status IN ('running','blocked','uncertain')").get(session.id)){
    if(message.attempts<8)throw new ChannelError('上一条渠道任务尚未结束',503);
    throw new ChannelError('此 agent 仍在处理上一条渠道任务，请等回复后再发',409,true);
  }
  if(!resume)await prepareImages(message.id,signal);
  const attachments=resume?[]:messageAttachments(message.id);
  if(attachments.some(image=>image.status!=='ready'))throw new ChannelError('图片接收失败，文字和图片均未投递，请重新发送。',400,true);
  assertAuthorized();assertSource();session=checkTarget();
  const images=attachments.map(image=>ownedImage(image.id,conversation.user_id,conversation.id));
  if(images.some(image=>!image))throw new ChannelError('图片不可用或无权访问，文字和图片均未投递。',403,true);
  let imagePrompt='';
  let questionAttachments:ConversationAttachment[]=[];
  try {
    const files=images.filter(image=>image!==undefined);
    if(questionTurn) {
      const paths=await uploadChannelImages(app,conversation.user_id,session.id,files);
      questionAttachments=paths.map(path=>({kind:'image',name:basename(path),path}));
    } else imagePrompt=await copyImagesToSession(app,conversation.user_id,session.id,files);
  } catch {throw new ChannelError('图片保存到会话失败，文字和图片均未投递。',400,true);}
  if(!questionTurn) {
    const native=await platformApi(app,conversation.user_id,'GET',`/api/sessions/${encodeURIComponent(session.id)}/agent-messages`);
    const latest=[...(native.messages||[])].reverse().find((m:AgentTextMessage)=>m.role==='user');
    if(grant)route.turn_key=replyTurnKey(latest);
    else if(replyTurnKey(latest)!==route.turn_key)throw new ChannelError('agent 已经进入其他任务轮次，请引用最新通知，未投递。',409,true);
  }
  const display=await platformApi(app,conversation.user_id,'GET',`/api/sessions/${encodeURIComponent(session.id)}/state`);
  if(['confirmation','choice'].includes(display.promptType))throw new ChannelError('该 agent 正在等待授权或交互选择，请在网页处理；本条文字未投递。',409,true);
  if(session.mode==='terminal')throw new ChannelError('agent 当前没有运行工作 Agent，请先恢复会话。',409,true);
  let answers:ConversationQuestionReply[]|undefined;
  if(question&&questionTurn) {
    const runtime=await readAgentRuntime(session);
    const updated=quotedQuestion(route);
    const id=question.source_id.slice('question:'.length);
    const pending=runtime.session_id===route.native_id && runtime.pending_questions
      ?.filter(group=>group.turn_id===questionTurn).flatMap(group=>group.questions).find(item=>item.id===id);
    if(!pending||updated?.source_id!==question.source_id||updated.state!=='pending'||updated.turn_id!==questionTurn)throw pendingQuestionError();
    answers=[{question_id:id,question:pending.title,answer:message.content}];
  }
  session=checkTarget();
  assertAuthorized();
  assertSource();
  if(signal?.aborted)throw new Error('图片回复处理已暂停');
  const active=getDb().prepare("SELECT id FROM platform_ai_tasks WHERE session_id=? AND status IN ('running','blocked','uncertain')").get(session.id) as {id:string}|undefined;
  if(grant?.reply && active)throw new ChannelError('当前 agent 已有其他渠道任务，请稍后再发',409,true);
  if(sourceTaskId&&active&&active.id!==sourceTaskId)throw new ChannelError('agent 已有更新的任务，请引用最新通知。',409,true);
  const boundary=notificationInputBoundary(session,conversation.user_id);
  const source=getDb().prepare("SELECT json_extract(reply_context,'$.personal_notification_id') AS id FROM platform_ai_outbox WHERE id=?").get(route.notice_id) as {id:number|null}|undefined;
  const exactId=source?.id&&getDb().prepare('SELECT 1 FROM notifications WHERE id=? AND user_id=? AND session_id=? AND native_id=?').get(source.id,conversation.user_id,session.id,route.native_id)?source.id:null;
  if(!resume){
    db.prepare("INSERT INTO platform_ai_operations(id,message_id,tool_name,arguments,status) VALUES(?,?, 'quoted_reply',?,'started')")
      .run(operationId,message.id,JSON.stringify({session_id:session.id,route_id:route.id}));
  }
  const notificationSession=session;
  const label=sessionPresenter(conversation.user_id)(session);
  const location=[label.project_name,label.tab_name].filter(Boolean).join(' / ');
  let result:string,acceptedOrUnknown=false,quietSuccess=false,guardAction:'brief'|'new'|'compact'|undefined,trackCursor=Number(display.cursor)||0;
  let briefWarning=resume?.warning;
  let guardDispatched=!!resume,lastInputError:unknown;
  let retryTarget=resume;
  let inputOutcome:'unattempted'|'unknown'|'rejected'|'accepted'='unattempted';
  const inputMayHaveBeenAccepted=()=>inputOutcome==='accepted'||inputOutcome==='unknown';
  const inputUrl=`/api/sessions/${encodeURIComponent(session.id)}/input`;
  // The current operation reference must remain the final marker, even when
  // older messages in the brief history contain their own task references.
  const quotedText=grant||conversation.external_chat_id!==conversation.external_user_id
    ? JSON.parse(message.reply_context).quoted_text as string|undefined : undefined;
  const input=answers?encodeConversationQuestionReply(answers):message.content+
    (quotedText?channelQuoteSuffix(quotedText):'')+imagePrompt+`\n\n[Platform task reference: ${operationId}]`;
  const submit=async(body:Record<string,unknown>)=>{
    inputOutcome='unknown';
    try{const sent=await platformApi(app,conversation.user_id,'POST',inputUrl,body);inputOutcome='accepted';return sent;}
    catch(error){
      lastInputError=error;
      if(error instanceof PlatformApiError&&error.submission!=='unknown'&&(error.submission==='rejected'||error.statusCode<500))inputOutcome='rejected';
      throw error;
    }
  };
  const readTurnKey=async()=>{
    const history=await platformApi(app,conversation.user_id,'GET',`/api/sessions/${encodeURIComponent(session.id)}/agent-messages`);
    return replyTurnKey([...(history.messages||[])].reverse().find((entry:AgentTextMessage)=>entry.role==='user'));
  };
  const body={input,source:'conversation',client_id:operationId,expected_native_id:route.native_id,expected_environment_id:route.environment_id,
    ...(questionAttachments.length?{attachments:questionAttachments}:{})};
  const submitAfterGuard=async(target:QuotedReplyResume)=>{
    session=checkSession(target.nativeId,target.environmentId);
    const check=await platformApi(app,conversation.user_id,'POST',`/api/sessions/${encodeURIComponent(session.id)}/input-check`,{input:target.input});
    if(check.native_id!==target.nativeId||check.required_action||target.action!=='compact'&&check.needs_confirmation||typeof check.token!=='string')
      throw new PlatformApiError('发送规则处理后仍需等待会话就绪',409,'rejected');
    if(await readTurnKey()!==target.turnKey)
      throw new PlatformApiError('agent 已经进入其他任务轮次，请引用最新通知',409,'rejected');
    assertAuthorized();assertSource();session=checkSession(target.nativeId,target.environmentId);
    signal?.throwIfAborted();
    if(resume){
      const claimed=db.prepare("UPDATE platform_ai_operations SET status='started' WHERE id=? AND status='retry'").run(operationId);
      if(!claimed.changes)throw new ChannelError('原回复已由其他尝试接管',409,true);
    }
    return submit({...body,input:target.input,expected_native_id:target.nativeId,expected_environment_id:target.environmentId,guard_token:check.token});
  };
  try {
    let sent;
    if(resume){
      guardAction=resume.action;trackCursor=resume.cursor;
      sent=await submitAfterGuard(resume);
    }else try{sent=await submit(body);}
    catch(error){
      // A generic 409 may mean stale identity, revoked access, or a busy
      // operation. Only a confirmed guard rejection proves input was not sent.
      if(answers||!(error instanceof PlatformApiError&&error.statusCode===409&&error.submission==='rejected'
        &&error.sendGuard?.needs_confirmation&&error.sendGuard.native_id===route.native_id))throw error;
      const action=error.sendGuard.required_action??'brief';
      if(action!=='brief'&&action!=='new'&&action!=='compact')throw error;
      if(action==='compact'?!error.sendGuard.can_compact:!error.sendGuard.can_new)
        throw new PlatformApiError(action==='compact'?'当前会话尚不能压缩':'当前会话尚不能新开',409,'rejected');
      const prepared=action==='brief'?await prepareBriefSend(session.id,route.native_id,{input},async query=>{
        signal?.throwIfAborted();
        return platformApi(app,conversation.user_id,'GET',`/api/sessions/${encodeURIComponent(session.id)}/conversation?${new URLSearchParams(query)}`);
      }):{input};
      const verifyOriginal=async()=>{
        assertAuthorized();assertSource();session=checkSession();
        if(await readTurnKey()!==route.turn_key)throw new PlatformApiError('agent 已经进入其他任务轮次，请引用最新通知',409,'rejected');
        const currentDisplay=await platformApi(app,conversation.user_id,'GET',`/api/sessions/${encodeURIComponent(session.id)}/state`);
        if(['confirmation','choice'].includes(currentDisplay.promptType))
          throw new PlatformApiError('该 agent 正在等待授权或交互选择，请在网页处理',409,'rejected');
        signal?.throwIfAborted();
        assertAuthorized();assertSource();session=checkSession();
      };
      await verifyOriginal();
      let expectedNative=route.native_id,expectedEnvironment=route.environment_id;
      if(action==='compact'){
        await observeSendGuardCompaction(session,conversation.user_id,Date.now(),signal,async()=>{
          guardDispatched=true;
          await platformApi(app,conversation.user_id,'POST',`/api/sessions/${encodeURIComponent(session.id)}/compact`,
            {expected_native_id:expectedNative,before_send:true});
        });
        await verifyOriginal();
      } else {
        guardDispatched=true;
        const fresh=await platformApi(app,conversation.user_id,'POST',`/api/sessions/${encodeURIComponent(session.id)}/new-conversation`,
          {expected_native_id:expectedNative,...(action==='brief'?{brief:true}:{})});
        if(typeof fresh.warning==='string'&&fresh.warning)briefWarning=fresh.warning.slice(0,300);
        const freshId=fresh.session&&nativeConversationId(fresh.session);
        if(!freshId||freshId===expectedNative)throw Error('新会话身份尚未确认，请在平台检查');
        expectedNative=freshId;
        expectedEnvironment=fresh.account_handoff?.native_id===freshId?fresh.account_handoff.environment_id:route.environment_id;
        trackCursor=0;
      }
      session=checkSession(expectedNative,expectedEnvironment);
      retryTarget={nativeId:expectedNative,environmentId:expectedEnvironment,turnKey:await readTurnKey(),
        action,input:prepared.input,cursor:trackCursor,warning:briefWarning};
      sent=await submitAfterGuard(retryTarget);
      guardAction=action;
    }
    acceptedOrUnknown=true;
    if(sent.guard_action==='brief'&&typeof sent.native_id==='string'&&sent.native_id!==route.native_id){
      const current=getSession(session.id);
      if(current&&nativeConversationId(current)===sent.native_id)session=current;
      trackCursor=0;guardAction='brief';
    }
    if(!['submitted','queued'].includes(sent.status))throw Error('Unknown input receipt');
    quietSuccess=true;
    result=`${guardAction==='brief'?'已简要压缩并':guardAction==='compact'?'已压缩并':guardAction==='new'?'已新开并':''}${sent.status==='queued'?'已排队提交':'已提交'}到「${location}」，等待 Agent 处理。`;
  }catch(error){
    if(resume&&signal?.aborted&&!inputMayHaveBeenAccepted())throw error;
    if(!routeId && retryTarget && !inputMayHaveBeenAccepted() && error instanceof PlatformApiError &&
        (error===lastInputError
          ? error.submission==='rejected' && !error.sendGuard && (error.statusCode===409 || error.statusCode===429 || error.statusCode>=500)
          : error.statusCode===429 || error.statusCode>=500)){
      db.prepare("UPDATE platform_ai_operations SET status='retry',arguments=json_set(arguments,'$.resume',json(?)) WHERE id=? AND status='started'")
        .run(JSON.stringify(retryTarget),operationId);
      throw new ChannelError(error.message,503);
    }
    if(!routeId && !guardDispatched && !inputMayHaveBeenAccepted() && error instanceof PlatformApiError &&
        (error.statusCode===429 || error.statusCode>=500 || error===lastInputError && error.statusCode===409 && error.submission==='rejected' && !error.sendGuard)) {
      getDb().prepare("DELETE FROM platform_ai_operations WHERE id=? AND status='started'").run(operationId);
      throw new ChannelError(error.message,503);
    }
    acceptedOrUnknown=inputMayHaveBeenAccepted();
    const reason=error instanceof Error?error.message:'自动处理失败';
    result=acceptedOrUnknown?`投递结果待核对，目标是「${location}」。请到该 agent 核对送达状态。`:`未投递到「${location}」：${reason}。请到平台核对后重新回复。`;
  }
  if(quietSuccess){
    try {settleNotificationsForInput(notificationSession,conversation.user_id,boundary);if(exactId)markNotificationsRead(conversation.user_id,[exactId]);}
    catch {quietSuccess=false;result+=' 网页通知状态未能更新，请在原 agent 核对。';}
  }
  if(briefWarning){quietSuccess=false;result+=' '+briefWarning;}
  if(acceptedOrUnknown && (!grant||grant.reply)){
    try{getDb().transaction(()=>{
      const previous=sourceTaskId?getDb().prepare('SELECT requirement FROM platform_ai_tasks WHERE id=?').get(sourceTaskId) as {requirement:string}|undefined:undefined;
      if(sourceTaskId)getDb().prepare("UPDATE platform_ai_tasks SET status='superseded',updated_at=datetime('now') WHERE id=? AND status IN ('running','blocked','uncertain')").run(sourceTaskId);
      const task=trackTask(conversation,session.id,((previous?.requirement||'')+'\n\n用户回复：'+message.content).slice(-24000),trackCursor,answers?questionReplyReference(answers):operationId);
      if(result.startsWith('投递结果待核对'))getDb().prepare("UPDATE platform_ai_tasks SET status='uncertain' WHERE id=?").run(task.id);
    })();}catch{quietSuccess=false;result+=' 任务跟踪未能更新，请到原 agent 核对后续结果。';}
  }
  getDb().prepare("UPDATE platform_ai_operations SET status='done',result=?,arguments=json_set(json_remove(arguments,'$.resume'),'$.quiet_success',?) WHERE id=?").run(result,Number(quietSuccess),operationId);
  return result;
}

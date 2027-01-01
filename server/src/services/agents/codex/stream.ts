import type {ConversationInteraction} from '../../conversation-interactions.js';
import {OversizedFrame,withReceiptConnection,readReceiptTurns} from './receipt-pages.js';
import {rememberCodexTitle} from './thread-title.js';
import {AgentAccountHandoffError,AgentQueueOccupiedError,AgentQuotaExhaustedError,AgentSubmissionError,submissionFailure} from '../submission.js';
import {rememberCodexSettings} from './settings-state.js';
import {currentCodexEngine,rememberCodexThread} from './engine-context.js';
import {historyTarget,rememberHistoryRejection} from './history-compatibility.js';
import {signalCodexNativeChildren} from './native-children.js';
import {readCodexBaseline,markOversizedBaseline} from './baseline.js';
import {readCodexQueue,ownCodexQueuedInput,startOwnedCodexQueue} from './queue.js';
import WebSocket from 'ws';
import {nativeInteraction,nativeInteractionAnswer,conversationAsyncQuestions,conversationQuestionReply} from './interactions.js';
import {homedir} from 'os';
import {join} from 'path';
import {randomUUID,createHash} from 'crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {conversationImagePaths,nativeConversationInput,type ConversationAttachment} from '../../conversation-attachments.js';
import {extractAgentMessages} from '../../prompt-context.js';
import {conversationMessageId,type ConversationMessage} from '../../conversation-reader.js';
import {codexAccountHandoffReason} from './quota-error.js';
import {conversationErrorMessage,retryableConversationError} from './conversation-error.js';
import {ActivityCommands,activityResultPreview,type ConversationActivity} from '../../conversation-activity.js';
import {codexConversationActivity} from './activity.js';
import {nativeUsageFrame} from '../../conversation-usage.js';
import {codexMessagePhase} from './text.js';
import {CODEX_REASONING_LIMIT,CODEX_REASONING_PARTS,codexReasoningParts,codexReasoningText} from './reasoning.js';
import {codexPlatformToolConfig,codexResumeParams} from './commands.js';
import {getDb} from '../../../db/index.js';
import {platformRecordGuidance, platformChannelRole, sessionContextParts} from '../../../shared/conversation-context.js';
import {setLiveCodexRuntime,clearLiveCodexRuntime,rememberLiveCodexInput,liveCodexInput,rememberCodexQuestionReply,syncQueuedCodexQuestionReplies} from './runtime-signals.js';
import type {CodexState} from './runtime.js';

import type {AgentCompaction as ConversationCompaction,AgentStreamFrame as ConversationStreamFrame} from '../events.js';
export type {AgentCompaction as ConversationCompaction,AgentStreamFrame as ConversationStreamFrame} from '../events.js';

/** Native public reason only; strip common credential forms and URL queries. */
export function publicCodexRpcMessage(value:string):string {
 return (value.replace(/(?:Bearer\s+)[^\s"']+/gi,'Bearer [redacted]')
  .replace(/((?:api[_-]?key|token|password|authorization)\s*[:=]\s*)[^\s,;"']+/gi,'$1[redacted]')
  .replace(/https?:\/\/[^\s"']+/g,url=>{try{const u=new URL(url);u.username='';u.password='';u.search='';u.hash='';return u.toString();}catch{return '[URL]';}})
  .replace(/sk-[A-Za-z0-9_-]{12,}/g,'[redacted]').slice(0,1000)) || '原生 Codex 暂未接受此操作，请稍后重试';
}
export class CodexRpcError extends Error {
  readonly submission='rejected';
  readonly handoffReason:ReturnType<typeof codexAccountHandoffReason>;
  constructor(readonly nativeMessage:string, details?:unknown) {
    super(publicCodexRpcMessage(nativeMessage));
    const data=details && typeof details==='object'?details:{};
    this.handoffReason=codexAccountHandoffReason({...data,message:nativeMessage});
  }
}
class CodexConnectionLost extends Error { readonly statusCode = 503; }
class CodexInputTargetChanged extends AgentSubmissionError {
  constructor(){super('恢复的 Codex 会话与原绑定不一致，消息尚未提交','rejected');}
}
const interruptedSocketCodes = new Set(['ECONNREFUSED','ECONNRESET','EPIPE','ENOENT','ETIMEDOUT']);
function socketFailure(cause: NodeJS.ErrnoException, message: string): Error {
  if(cause.code==='WS_ERR_UNSUPPORTED_MESSAGE_LENGTH')return new OversizedFrame(message);
  return interruptedSocketCodes.has(cause.code ?? '') ? new CodexConnectionLost(message) : new Error(message);
}
export type CodexRequest = (method:string,params:unknown)=>Promise<any>;
type ManagedThreadRecovery = () => {toolEnvironment?: Record<string,string>} | null;
type RecoverableThread = {id?:string;modelProvider?:string;model?:string;serviceTier?:string;reasoningEffort?:string};

function matchesManagedThread(threadId: string, thread?: RecoverableThread) {
  const {provider} = currentCodexEngine();
  return thread?.id === threadId && (!provider || !thread.modelProvider || provider === thread.modelProvider);
}

export async function recoverManagedCodexThread(request: CodexRequest, threadId: string, thread: RecoverableThread,
  toolEnvironment?: Record<string,string>) {
  if(!matchesManagedThread(threadId,thread))throw new CodexInputTargetChanged();
  const restored = await request('thread/resume', {
    threadId, excludeTurns:true,
    ...(typeof thread.model === 'string' ? {model:thread.model} : {}),
    ...(typeof thread.serviceTier === 'string' ? {serviceTier:thread.serviceTier} : {}),
    config: {
      ...(typeof thread.reasoningEffort === 'string' ? {model_reasoning_effort:thread.reasoningEffort} : {}),
      ...codexPlatformToolConfig(toolEnvironment),
    },
  });
  if(restored.thread?.id&&!matchesManagedThread(threadId,restored.thread))throw new CodexInputTargetChanged();
  if (!restored.thread?.id || !restored.thread.status?.type || restored.thread.status.type === 'notLoaded')
    throw new AgentSubmissionError('原生 Codex 会话未能恢复，消息尚未提交', 'rejected');
  return restored;
}

type ReasoningParts={summary:string[];content:string[]};
type StreamItem={message:ConversationMessage;phase:string|null;reasoning?:ReasoningParts};

// Normally the callback owns the socket. A staged switch can extend its
// lifetime through commit/rollback, scoped to that one native engine.
export async function withCodexConnection<T>(action:(request:CodexRequest,server:{userAgent:string|null;closed:Promise<void>})=>Promise<T>,keepUntil?:AbortSignal):Promise<T> {
  keepUntil?.throwIfAborted();
  const path=currentCodexEngine().socket;
  if(!path) throw new Error('Codex stream socket is not configured');
  const socket=new WebSocket(`ws+unix://${path}:/`,{maxPayload:2*1024*1024,handshakeTimeout:4000});
  const pending=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  let next=0;
  const request:CodexRequest=(method,params)=>new Promise((resolve,reject)=>{
    if (socket.readyState !== WebSocket.OPEN) { reject(new CodexConnectionLost('Codex 连接已关闭')); return; }
    const id=++next;const timer=setTimeout(()=>{pending.delete(id);reject(Object.assign(new Error('Codex 会话请求超时'),{statusCode:503}));},10000);
    pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));
  });
  const rejectPending = (error: Error) => {
    for (const waiting of pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(error);
    }
    pending.clear();
  };
  const opened = new Promise<void>((resolve, reject) => {
    socket.once('open', resolve);
    socket.on('error', (cause) => {
      const error = socketFailure(cause, '无法连接独立 Codex 服务');
      reject(error);
      rejectPending(error);
    });
    socket.once('close', (code) => {
      const error = [1000, 1001, 1005, 1006, 1012, 1013].includes(code)
        ? new CodexConnectionLost('Codex 连接已关闭')
        : new Error('Codex 连接已关闭');
      reject(error);
      rejectPending(error);
    });
  });
  socket.on('message',bytes=>{
    let frame:any;try{frame=JSON.parse(bytes.toString());}catch{return;}
    const waiting=!frame.method?pending.get(frame.id):undefined;if(!waiting)return;pending.delete(frame.id);clearTimeout(waiting.timer);
    if(frame.error) waiting.reject(new CodexRpcError(typeof frame.error.message==='string'?frame.error.message.slice(0,1000):'',frame.error.data));else {if(frame.result?.thread)rememberCodexThread(frame.result.thread);waiting.resolve(frame.result);}
  });
  const close=()=>{
    rejectPending(new Error('Codex 连接已关闭'));
    if(socket.readyState===WebSocket.CONNECTING)socket.terminate();else socket.close();
  };
  let retained=false;
  try {
    await opened;
    const initialized=await request('initialize',{clientInfo:{name:'octoally-terminal',version:'1.0.0'},capabilities:{experimentalApi:true,optOutNotificationMethods:['item/commandExecution/outputDelta','item/fileChange/outputDelta','item/reasoning/textDelta','item/reasoning/summaryTextDelta','item/reasoning/summaryPartAdded']}});
    socket.send(JSON.stringify({method:'initialized'}));
    const closed=new Promise<void>(resolve=>socket.once('close',()=>resolve()));
    keepUntil?.throwIfAborted();
    const result=await action(request,{closed,userAgent:typeof initialized?.userAgent==='string'?initialized.userAgent:null});
    if(keepUntil&&!keepUntil.aborted){
      keepUntil.addEventListener('abort',close,{once:true});
      retained=true;
    }
    return result;
  } finally {if(!retained)close();}
}

/** Flush native storage without a user message or a model turn so the agent
 * can resume the otherwise empty thread after this RPC connection closes. */
export async function persistIdleCodexThread(request:CodexRequest,id:string,history?:string,skills?:string,verify?:(settings:any)=>void,compactedItems?:object[]):Promise<void> {
  const text = history ? (await import('../../../shared/conversation-context.js')).engineHistoryBlock(history)
    : 'A fresh conversation was opened in this agent. Wait for the user to provide a task. Previous conversation history has not been carried over.';
  const message=(value:string,role='developer')=>({type:'message',role,content:[{type:'input_text',text:value}]});
  const items=[...(skills?[message(skills)]:[]),...(compactedItems??[message(text,history?'user':'developer')])];
  // Bound each request without splitting a native item or starting a turn.
  let batch:object[]=[],bytes=0;
  for(const item of items){
    const size=Buffer.byteLength(JSON.stringify(item))+1;
    if(batch.length&&bytes+size>1024*1024){
      await request('thread/inject_items',{threadId:id,items:batch});
      batch=[];bytes=0;
    }
    batch.push(item);bytes+=size;
  }
  await request('thread/inject_items',{threadId:id,items:batch});
  const verified=await request('thread/resume',{threadId:id,excludeTurns:true});
  if(verified.thread?.id!==id||verified.thread?.status?.type==='notLoaded'||(compactedItems&&verified.thread.status?.type!=='idle'))throw Error('新会话尚不可恢复');
  verify?.(verified);
  if(skills)rememberContextHash(platformSkillContextKey(id),contextHash(skills),skills);
}

/** Create the thread without a model turn when no initial task was supplied. */
export async function createStreamingCodexThread(cwd:string,task:string,preference?:import('../types.js').ModelPreference|null,initialClientId?:string,toolEnvironment?:Record<string,string>,skillInstructions?:string,history?:string):Promise<string> {
  return withCodexConnection(async request=>{
    if (!preference) await (await import('./controls.js')).assertCodexLaunchModel(request);
    const config={...preference?{model_reasoning_effort:preference.effort}:{},
      ...codexPlatformToolConfig(toolEnvironment)};
    const result=await request('thread/start',{cwd,approvalPolicy:'never',sandbox:'danger-full-access',
      ...Object.keys(config).length?{config}:{},
      ...(preference?{model:preference.model,...preference.provider?{modelProvider:preference.provider}:{},...preference.service_tier?{serviceTier:preference.service_tier}:{}}:{})});
    const id=result.thread?.id;
    if(typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id)) throw new Error('Codex 未返回原生会话标识');
    if (task.trim() && skillInstructions) {
      try { await injectCodexPlatformSkills(request, id, skillInstructions); }
      catch (error) { await request('thread/archive', {threadId:id}).catch(()=>{}); throw error; }
    }
    if(!task.trim()){
      try{await persistIdleCodexThread(request,id,history,skillInstructions);}catch(error){await request('thread/archive',{threadId:id}).catch(()=>{});throw error;}
    }else await request('turn/start',{threadId:id,...initialClientId?{clientUserMessageId:initialClientId}:{},input:[{type:'text',text:task,text_elements:[]}],...(preference?{model:preference.model,effort:preference.effort,...preference.service_tier?{serviceTier:preference.service_tier}:{}}:{})});
    return id;
  });
}

const platformContextFingerprints = new Map<string, {hash: string; sections: string[]; recordGuidance: string | undefined; channelRole?: string}>();
const platformContextUpdates = new Map<string, Promise<void>>();
const contextHash = (text: string) => createHash('sha256').update(text).digest('hex');

function storedContextHash(key: string) {
  const cached = platformContextFingerprints.get(key);
  if (cached) return cached.hash;
  try {
    return (getDb().prepare('SELECT content_hash FROM shared_resource_injections WHERE scope_key=?').get(key) as { content_hash: string } | undefined)?.content_hash;
  } catch { /* A file-only adapter has no platform journal. */ }
}

function rememberContextHash(key: string, hash: string, instructions: string,
  sections = sessionContextParts(instructions).map(part => contextHash(part.text))) {
  platformContextFingerprints.set(key, {hash, sections, recordGuidance: platformRecordGuidance(instructions), channelRole: platformChannelRole(instructions)});
  if (platformContextFingerprints.size > 1000) platformContextFingerprints.delete(platformContextFingerprints.keys().next().value!);
  try {
    getDb().prepare('INSERT INTO shared_resource_injections(scope_key,content_hash) VALUES(?,?) ON CONFLICT(scope_key) DO UPDATE SET content_hash=excluded.content_hash').run(key, hash);
  } catch { /* Native history is already updated. */ }
}

async function queuePlatformContextUpdate(key: string, update: () => Promise<void>) {
  const work = (platformContextUpdates.get(key) ?? Promise.resolve()).catch(() => {}).then(update);
  platformContextUpdates.set(key, work);
  try { await work; } finally { if (platformContextUpdates.get(key) === work) platformContextUpdates.delete(key); }
}

async function injectDeveloperContext(request: CodexRequest, threadId: string, text: string) {
  await request('thread/inject_items', { threadId, items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text }] }] });
}

const platformSkillContextKey = (threadId: string) => `${currentCodexEngine().socket}:${threadId}:platform-skills`;

export function invalidateCodexPlatformSkills(threadId: string) {
  const key = platformSkillContextKey(threadId);
  platformContextFingerprints.delete(key);
  try {
    getDb().prepare('DELETE FROM shared_resource_injections WHERE scope_key=?').run(key);
  } catch { /* A file-only adapter has no platform journal. */ }
}

/** Refresh a reopened tab before its terminal attaches, including TUI input. */
export async function configureStreamingPlatformSkills(threadId: string, instructions: string, resume = true, tools?:Record<string,string>) {
  const key = platformSkillContextKey(threadId);
  const hash = contextHash(instructions);
  if (storedContextHash(key) === hash) {
    if (!platformContextFingerprints.has(key)) rememberContextHash(key, hash, instructions);
    return;
  }
  await withCodexConnection(async request => {
    if (resume) await request('thread/resume',codexResumeParams(threadId,tools));
    await injectCodexPlatformSkills(request, threadId, instructions);
  });
}

/** Use the same persisted platform context on launch and on recovery after compaction. */
export async function injectCodexPlatformSkills(request: CodexRequest, threadId: string, instructions: string) {
  const key = platformSkillContextKey(threadId);
  const hash = contextHash(instructions);
  await queuePlatformContextUpdate(key, async () => {
    const previous = platformContextFingerprints.get(key);
    if (previous?.hash === hash) return;
    const parts = sessionContextParts(instructions);
    const sections = parts.map(part => contextHash(part.text));
    if (storedContextHash(key) !== hash) {
      // Only reuse sections acknowledged on this live thread. Compaction clears
      // the fingerprints. A cold or unrecognized layout gets the full prompt.
      const changed = previous && sections.length === previous.sections.length
        ? parts.filter((_, i) => sections[i] !== previous.sections[i]) : [];
      const text = changed.length && changed.every(part => ['platform_skills', 'memory_titles'].includes(part.context.kind))
        ? changed.map(part => part.text).join('\n\n') : instructions;
      await injectDeveloperContext(request, threadId, text);
    }
    rememberContextHash(key, hash, instructions, sections);
  });
}

export async function notifyStreamingKnowledge(threadId: string, notice: string) {
  const key = platformSkillContextKey(threadId);
  await queuePlatformContextUpdate(key, async () => {
    try {
      await withCodexConnection(async request => {
        // The idle snapshot can predate a queued turn. Injecting during generation
        // can make Codex sample again even after it emitted a final answer.
        const {thread} = await request('thread/read', {threadId});
        if (thread?.status?.type !== 'idle') {
          invalidateCodexPlatformSkills(threadId);
          return;
        }
        await injectDeveloperContext(request, threadId, notice);
      });
    } catch (error) {
      invalidateCodexPlatformSkills(threadId);
      throw error;
    }
  });
}

/** Closing a terminal client leaves its remote engine alive; explicit session
 * cancellation must interrupt that engine before detaching the terminal. */
export async function interruptStreamingCodexThread(threadId:string) {
  await withCodexConnection(async request=>{
    let current;
    try { current=await request('thread/read',{threadId}); } catch(error) {
      // The engine confirms no loaded work exists; local cleanup may proceed.
      if(error instanceof CodexRpcError && error.nativeMessage===`thread not loaded: ${threadId}`)return;
      throw error;
    }
    if(current.thread?.status?.type!=='active')return;
    const turns=await request('thread/turns/list',{threadId,limit:1,itemsView:'notLoaded'});
    const turn=turns.data?.find((item:any)=>item.status==='inProgress');
    if(turn) await request('turn/interrupt',{threadId,turnId:turn.id});
  });
}

/** Interrupt only the native turn observed by the caller. */
export async function stopStreamingCodexTurn(threadId:string,turnId:string):Promise<boolean> {
  return withCodexConnection(async request=>{
    const current=await request('thread/read',{threadId});
    if(current.thread?.status?.type!=='active')return false;
    const turns=await request('thread/turns/list',{threadId,limit:1,itemsView:'notLoaded'});
    if(!turns.data?.some((turn:any)=>turn.id===turnId&&turn.status==='inProgress'))return false;
    await request('turn/interrupt',{threadId,turnId});
    return true;
  });
}

type SubmissionResult=boolean|'queued';
type PlatformSkillInstructions = string | {load: () => Promise<string | undefined>; recordGuidance: string | undefined; channelRole?: string};
const acceptedInputs=new Map<string,{promise:Promise<SubmissionResult>;fingerprint:string}>();
const submissionRetryDelays=[100,200,400,800,1600] as const;

async function readCodexSubmissionReceipt(threadId:string,clientId:string):Promise<SubmissionResult> {
  if(liveCodexInput(threadId)?.clients.has(clientId))return true;
  return withReceiptConnection(async (request,paged)=>{
    const queue=await readCodexQueue(request,threadId).catch(()=>null);
    if(queue?.data.some(entry=>entry.clientUserMessageId===clientId))return 'queued';
    const turns=await readReceiptTurns(request,threadId,5,paged);
    return Array.isArray(turns.data)&&turns.data.some((turn:{items?:Array<{type:string;clientId?:string}>})=>
      turn.items?.some(item=>item.type==='userMessage'&&item.clientId===clientId));
  });
}

export function submitStreamingCodexInput(threadId:string,text:string,clientId?:string,attachments:ConversationAttachment[] = [], confirmReconnect?: () => void, afterCurrentTurn = false, immediate = false, skillInstructions?: PlatformSkillInstructions, recoverManagedThread?: ManagedThreadRecovery, turnNotice?: import('../types.js').AgentTurnNotice, workspace?: string|null):Promise<SubmissionResult> {
  const identity=clientId||randomUUID(),key=JSON.stringify([currentCodexEngine().socket,threadId,identity]),fingerprint=JSON.stringify([text,attachments,afterCurrentTurn,immediate]);
  const existing=acceptedInputs.get(key);if(existing)return existing.fingerprint===fingerprint?existing.promise:Promise.reject(new CodexRpcError('Client input identity has different contents'));
  let dispatched=false;
  const attempt = (confirmTarget?: () => void) => withReceiptConnection(async (request,paged) => {
    if(paged)confirmReconnect?.();
    const dispatch: CodexRequest = (method, params) => {
      confirmTarget?.();
      dispatched = true;
      return request(method, params);
    };
    const live=liveCodexInput(threadId);
    if(live?.clients.has(identity))return true;
    let current = live?.turnId ? {thread:{status:{type:'active'}}} : await request('thread/read',{threadId});
    if (current.thread?.status?.type === 'notLoaded') {
      confirmTarget ??= confirmReconnect;
      confirmTarget?.();
      const recovery = matchesManagedThread(threadId, current.thread) && recoverManagedThread?.();
      if (!recovery) return false;
      current = await recoverManagedCodexThread(request, threadId, current.thread, recovery.toolEnvironment);
      confirmTarget?.();
      rememberCodexSettings(threadId, current);
    }
    const key = platformSkillContextKey(threadId);
    await platformContextUpdates.get(key)?.catch(() => {});
    let catalog: string | undefined;
    if (typeof skillInstructions === 'object') {
      const cached = platformContextFingerprints.get(key);
      // A loaded thread can outlive a release or a read-only channel report.
      if (!cached || cached.recordGuidance !== skillInstructions.recordGuidance || cached.channelRole !== skillInstructions.channelRole)
        catalog = await skillInstructions.load();
    } else {
      catalog = skillInstructions;
    }
    if (catalog) {
      confirmTarget?.();
      await injectCodexPlatformSkills(request, threadId, catalog);
    }
    // Never wake a busy thread or add a synthetic user turn for a passive notice.
    if (turnNotice && current.thread?.status?.type==='idle' && !afterCurrentTurn) {
      await queuePlatformContextUpdate(key,async()=>{
        const notice=turnNotice();
        if (!notice) return;
        confirmTarget?.();
        await injectDeveloperContext(request,threadId,notice.text);
        notice.acknowledge();
      });
    }
    const input=nativeConversationInput(text,attachments);
    const queue=async()=>{
      const existing=await readCodexQueue(request,threadId);
      if(existing.data?.some((entry:any)=>entry.clientUserMessageId===identity))return 'queued' as const;
      if(afterCurrentTurn && existing.data.length)throw new AgentQueueOccupiedError();
      if(existing.data.length >= 100)throw new AgentSubmissionError('目标会话队列已满，本次消息未发送','rejected');
      confirmTarget?.();
      ownCodexQueuedInput(threadId,identity);
      dispatched=true;
      try{await request('thread/queue/add',{threadId,clientUserMessageId:identity,input});}
      catch(error){
        if(error instanceof CodexRpcError){
          ownCodexQueuedInput(threadId,identity,true);
          if(error.handoffReason)throw error;
          throw new AgentSubmissionError('原生队列拒绝了消息，本次未发送','rejected');
        }
        throw error;
      }
      ownCodexQueuedInput(threadId,identity);
      const started=await startOwnedCodexQueue(request,threadId).catch(()=>null);
      return started===identity?true:'queued' as const;
    };
    if(afterCurrentTurn)return queue();
    const submit=async()=>{
      // Already-loaded channel threads may still point to their old artifact directory.
      try {await dispatch('turn/start',{threadId,clientUserMessageId:identity,input,...workspace?{cwd:workspace}:{}});}
      catch(error){
        if(error instanceof CodexRpcError && current.thread?.model){
          const engine=currentCodexEngine();
          const provider=engine.provider??current.thread.modelProvider;
          const environment=engine.environmentId??(engine.provider?`provider:${engine.provider}`:'native');
          rememberHistoryRejection(historyTarget(environment,provider,current.thread.model),error.nativeMessage);
        }
        throw error;
      }
      return true;
    };
    try {
      if(current.thread?.status?.type==='active'){
        // A summary retains user receipts but excludes unbounded tool output.
        // Full histories can exceed the transport limit before any input is sent.
        const latest=live?.turnId?{data:[{id:live.turnId,status:'inProgress',items:[]}]}:await readReceiptTurns(request,threadId,1,paged);
        const turn=latest.data?.[0];
        if(turn?.items?.some((item:any)=>item.type==='userMessage'&&item.clientId===identity))return true;
        if(turn?.status==='inProgress'&&typeof turn.id==='string'){
          try{const receipt=await dispatch('turn/steer',{threadId,expectedTurnId:turn.id,clientUserMessageId:identity,input});if(typeof receipt.turnId!=='string')throw Error('原生追加结果尚未确认');return true;}
          catch(error){
            if(!(error instanceof CodexRpcError))throw error;
            dispatched=false;
            // Native precondition rejection is definitive; starting now is safe
            // if the observed turn finished/changed while preparing the input.
            if(/no active turn to steer|expected active turn id/i.test(error.nativeMessage))return submit();
            throw error;
          }
        }
      }
      return await submit();
    }catch(error){
      // Only an explicit rejection permits a second delivery path. Ordinary
      // running work is steered immediately, never put behind the whole turn.
      if(error instanceof CodexRpcError&&error.handoffReason)throw error;
      if(error instanceof CodexRpcError&&/cannot steer a compact turn|busy compacting|compact.*(?:active|running|progress)|already.*(?:turn|running|processing)|(?:turn|thread).*(?:active|running|busy)/i.test(error.nativeMessage)){
        dispatched=false;
        if(immediate)throw new AgentSubmissionError('目标会话当前无法插入消息，本次未发送','rejected');
        return queue();
      }
      throw error;
    }
  });
  const submitWithRetry=async():Promise<SubmissionResult>=>{
    const submit=async(confirmTarget?:()=>void)=>{
      dispatched=false;
      try{return await attempt(confirmTarget);}
      catch(error){
        if(error instanceof CodexRpcError&&error.handoffReason)
          throw error.handoffReason==='quota_exhausted'?new AgentQuotaExhaustedError():new AgentAccountHandoffError(error.handoffReason);
        throw submissionFailure(error,dispatched);
      }
    };
    let failure:unknown;
    try{return await submit(afterCurrentTurn||immediate?confirmReconnect:undefined);}
    catch(error){failure=error;}
    for(const wait of submissionRetryDelays){
      if(failure instanceof AgentAccountHandoffError||failure instanceof CodexInputTargetChanged)throw failure;
      await delay(wait);
      if((failure as {submission?:string}).submission==='unknown'){
        // The original request may have reached Codex. Only reconcile its
        // receipt; an absent record is not affirmative proof it was rejected.
        try{
          confirmReconnect?.();
          const receipt=await readCodexSubmissionReceipt(threadId,identity);
          if(receipt)return receipt;
        }catch{/* Keep the original unknown outcome. */}
        continue;
      }
      confirmReconnect?.();
      try{return await submit(confirmReconnect);}
      catch(error){failure=error;}
    }
    throw failure;
  };
  const operation=submitWithRetry();
  acceptedInputs.set(key,{promise:operation,fingerprint});
  void operation.then(result=>{
    if(!result)acceptedInputs.delete(key);
    else rememberCodexQuestionReply(threadId,identity,text,result==='queued');
  },error=>{if(error?.submission!=='unknown')acceptedInputs.delete(key);});
  if(acceptedInputs.size>512)acceptedInputs.delete(acceptedInputs.keys().next().value!);
  return operation;
}

/** Observe one bound Codex thread and optionally recover its managed runtime. */
export function observeCodexConversation(threadId:string,emit:(frame:ConversationStreamFrame)=>void,onFailure?:(turnId:string,error:unknown,willRetry:boolean)=>void,options:{
  incremental?:boolean;
  recoverManagedThread?: (unloaded:boolean) => ReturnType<ManagedThreadRecovery>;
}={}) {
  const engine=currentCodexEngine();
  let provider=engine.provider;
  let selectedModel:string|undefined, turnModel:string|undefined;
  const path=engine.socket
    || join(process.env.CODEX_HOME||join(homedir(),'.codex'),'app-server-control','app-server-control.sock');
  const socket=new WebSocket(`ws+unix://${path}:/`,{maxPayload:2*1024*1024,handshakeTimeout:4000});
  const pending=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void;timer:ReturnType<typeof setTimeout>}>();
  const items=new Map<string,StreamItem>();
  const activities=new Map<string,ConversationActivity>();
  const commands=new ActivityCommands();
  const interactions=new Map<string,{card:ConversationInteraction;nativeId:number|string;params:any}>();
  let next=0,closed=false,busy=false;
  const runtimeSource=randomUUID();let finishedState:CodexState='unknown';
  let turnId:string|null=null,startedAt:string|null=null,completedAt:string|null=null;
  let stage:'waiting'|'tools'|'answering'|'finishing'|'idle'='idle';
  let nativeRetry: import('../events.js').AgentStreamSnapshot['native_retry'];
  let compaction:ConversationCompaction|null=null;
  let revision=0;
  let retry:ReturnType<typeof setTimeout>|undefined;
  let flush:ReturnType<typeof setTimeout>|undefined;
  let lastUsageFingerprint:string|undefined;
  let full=true,lastState='';const publicItems=new Map<string,string>();const dirty=new Set<string>(),deltas=new Map<string,{id:string;offset:number;text:string}>();
  const activityOutputs=new WeakMap<ConversationActivity,string>();
  const visible=(message:ConversationMessage)=>!!(message.text.length||message.content_blocks?.length);
  function snapshot() {
    clearTimeout(flush);
    flush=undefined;
    if(!closed&&(busy||finishedState!=='unknown')){rememberLiveCodexInput(threadId,runtimeSource,busy?turnId:null);setLiveCodexRuntime(threadId,runtimeSource,[...interactions.values()].some(entry=>entry.card.blocking&&!entry.card.submitted)?'waiting_for_input':busy?'running':finishedState);}
    if(closed)return;
    const state={interactions:[...interactions.values()].map(entry=>entry.card),activities:[...activities.values()],compaction,busy,connected:true as const,turn_id:turnId,started_at:startedAt,completed_at:completedAt,stage,...nativeRetry===undefined?{}:{native_retry:nativeRetry}};
    const fingerprint=JSON.stringify(state);
    if(!options.incremental||full){emit({type:'snapshot',...state,messages:[...items.values()].map(item=>item.message).filter(visible)});full=false;}
    else{
      const upserts=[...dirty].map(id=>items.get(publicItems.get(id)!)?.message).filter((message):message is ConversationMessage=>!!message&&visible(message));
      const appended=[...deltas.values()].filter(delta=>!dirty.has(delta.id));
      if(upserts.length||appended.length||lastState!==fingerprint)emit({type:'patch',upserts,deltas:appended,...lastState!==fingerprint?{state}:{}});
    }
    dirty.clear();deltas.clear();lastState=fingerprint;
  }
  function changed(immediate=false){if(immediate){clearTimeout(flush);snapshot();}else if(!flush)flush=setTimeout(snapshot,25);}
  function endNativeRetry() {
    if (nativeRetry) nativeRetry = null;
  }
  function applyNativeState(state:unknown) {
    if(!['idle','active','systemError'].includes(String(state)))return;
    busy=state==='active';
    if(state==='systemError')finishedState='failed';else if(state==='idle'&&finishedState==='unknown')finishedState='idle';
    if(!busy){endNativeRetry();if(compaction?.status==='running')compaction={...compaction,status:state==='systemError'?'failed':'interrupted',completed_at:new Date().toISOString()};stage='idle';for(const item of items.values())if(item.message.streaming){item.message={...item.message,timestamp:null,streaming:false};dirty.add(item.message.id);}}
    changed(true);
  }
  async function syncNativeState() {
    const before=revision;
    try {
      const response=await request('thread/read',{threadId});
      if(!closed&&before===revision)applyNativeState(response.thread?.status?.type);
    }catch{/* The state event stream or next reconnect can recover. */}
  }
  function request(method:string,params:unknown):Promise<any> {
    const id=++next;
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{pending.delete(id);reject(new Error('Codex 事件连接超时'));},6000);
      pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params}));
    });
  }
  function unavailable(reconnect=false,retrying=false) {if(!closed) emit({type:'unavailable',reconnect,...retrying?{retrying:true}:{},reason:'当前会话尚未连接实时事件，已完成的回复仍会自动更新。'});}
  function reportError(id:string,error:unknown,willRetry:boolean,timestamp:string|null,live=false) {
    if(live&&!willRetry&&turnId===id&&turnModel){
      const environment=engine.environmentId??(engine.provider?`provider:${engine.provider}`:'native');
      rememberHistoryRejection(historyTarget(environment,provider,turnModel),error);
    }
    const message=conversationErrorMessage(id,error,willRetry,timestamp);if(!message)return;
    if (willRetry && timestamp) {
      turnId ??= id;
      nativeRetry = {message_id: message.id, started_at: timestamp};
    } else endNativeRetry();
    if(live)onFailure?.(id,error,willRetry);
    items.delete(`error:${message.id}`);items.set(`error:${message.id}`,{message,phase:'error'});dirty.add(message.id);publicItems.set(message.id,`error:${message.id}`);
    if(!willRetry)interactions.clear();
    if(!willRetry&&compaction?.status==='running')compaction={...compaction,status:'failed',completed_at:timestamp};
    busy=willRetry;finishedState=willRetry?'unknown':'failed';stage=willRetry?'waiting':'idle';
    for(const item of items.values())if(item.message.streaming){item.message={...item.message,timestamp,streaming:false};dirty.add(item.message.id);}
    changed(true);
  }
  function acceptActivity(item:any,completed:boolean,baseline=false) {
    const previous=activities.get(item?.id);
    const activity=codexConversationActivity(item,completed,previous,baseline?null:Date.now(),commands);
    if(!activity)return false;
    activity.turn_id=turnId;
    activity.after_message_id=previous && Object.hasOwn(previous,'after_message_id')?previous.after_message_id:[...items.values()].reverse().find(entry=>!entry.reasoning)?.message.id??null;
    if(item.type==='contextCompaction')compaction={...activity};
    activities.set(activity.id,activity);
    if(activities.size>8)activities.delete(activities.keys().next().value!);
    changed();
    return true;
  }
  let queueReading=false,queueAgain=false;
  async function readQueue(){
    if(queueReading){queueAgain=true;return;}queueReading=true;
    try{do{queueAgain=false;
    try{
      const result=await readCodexQueue(request,threadId);
      if(closed)return;if(queueAgain)continue;
      const messages:ConversationMessage[]=(result.data||[]).filter((item:any)=>typeof item.clientUserMessageId==='string'&&Array.isArray(item.input)).map((item:any)=>{
        const rawText=extractAgentMessages([{type:'response_item',payload:{type:'message',role:'user',content:item.input.filter((part:any)=>part.type==='text').map((part:any)=>({type:'input_text',text:part.text}))}}],'codex',128*1024)[0]?.text||'';
        const reply=conversationQuestionReply(rawText);
        return {id:`queued-${item.clientUserMessageId}`,role:'user' as const,client_id:item.clientUserMessageId,queued:true,timestamp:null,
          text:reply?.text??rawText,...reply?{question_replies:reply.answers}:{},image_paths:conversationImagePaths(item.input)};
      });
      syncQueuedCodexQuestionReplies(threadId,messages);emit({type:'queue',messages});
    }catch{/* Older native servers may not expose queued submissions. */}
    }while(queueAgain&&!closed);}finally{queueReading=false;}
  }
  function storeItem(nativeId:string,item:StreamItem) {
    const publicId=item.message.id;
    items.set(nativeId,item);dirty.add(publicId);publicItems.set(publicId,nativeId);
    if(items.size>256){const oldest=[...items.entries()].find(([,value])=>!value.message.streaming)??items.entries().next().value;if(oldest){items.delete(oldest[0]);publicItems.delete(oldest[1].message.id);dirty.delete(oldest[1].message.id);deltas.delete(oldest[1].message.id);}}
    changed();
  }
  function publishReasoning(nativeId:string,turnId:string,parts:ReasoningParts,streaming:boolean,timestamp?:number|null) {
    const previous=items.get(nativeId)?.message;
    const text=codexReasoningText(parts.summary,parts.content);
    storeItem(nativeId,{phase:'commentary',reasoning:parts,message:{
      id:conversationMessageId(turnId,'assistant',nativeId),role:'assistant',turn_id:turnId,phase:'commentary',text:'',
      timestamp:previous?.timestamp??(timestamp===null?null:new Date(timestamp??Date.now()).toISOString()),streaming,
      ...(text?{content_blocks:[{type:'thinking',index:0,text}]}:{}),
    }});
  }
  function acceptReasoningDelta(data:any,kind:keyof ReasoningParts) {
    const index=kind==='summary'?data.summaryIndex:data.contentIndex;
    const id=data.itemId;
    if(typeof id!=='string'||!id||id.length>200||typeof data.delta!=='string'||!data.delta||
      !Number.isInteger(index)||index<0||index>=CODEX_REASONING_PARTS||!busy||data.turnId!==turnId||!turnId)return;
    const previous=items.get(id);
    if(previous&&(!previous.reasoning||!previous.message.streaming))return;
    const parts=previous?.reasoning??{summary:[],content:[]};
    const group=parts[kind];
    const remaining=CODEX_REASONING_LIMIT-group.reduce((sum,part)=>sum+part.length,0);
    if(!remaining)return;
    group[index]=(group[index]??'')+data.delta.slice(0,remaining);
    endNativeRetry();
    stage='answering';
    publishReasoning(id,turnId,parts,true);
  }
  function acceptItem(item:any,turnId:string,streaming:boolean,timestamp?:number|null) {
    if(item?.type==='reasoning'&&typeof item.id==='string'&&item.id&&item.id.length<=200&&typeof turnId==='string'){
      const previous=items.get(item.id)?.reasoning;
      const summary=codexReasoningParts(item.summary),content=codexReasoningParts(item.content);
      publishReasoning(item.id,turnId,{
        summary:summary.some(part=>part.trim())?summary:previous?.summary??[],
        content:content.some(part=>part.trim())?content:previous?.content??[],
      },streaming,timestamp);
      return;
    }
    if(!['agentMessage','userMessage'].includes(item?.type)||typeof item.id!=='string'||typeof turnId!=='string') return;
    const role=item.type==='userMessage'?'user':'assistant';
    const previous=items.get(item.id);
    const rawText=role==='user'?extractAgentMessages([{type:'response_item',payload:{type:'message',role:'user',content:(item.content||[]).filter((part:any)=>part.type==='text').map((part:any)=>({type:'input_text',text:part.text}))}}],'codex',128*1024)[0]?.text||'':typeof item.text==='string'?item.text:'';
    const reply=role==='user'?conversationQuestionReply(rawText):undefined;
    const text=reply?.text??rawText;
    // A reconnect baseline can arrive after fresh deltas on the same socket.
    if(previous && streaming && (previous.message.text.length>text.length || (!previous.message.streaming && previous.message.text.length>=text.length))) return;
    const phase=codexMessagePhase(item.phase,item.delivery);
    const nativePhase=phase==='unknown'?previous?.phase??null:phase;
    const questions=role==='assistant'?conversationAsyncQuestions(item):undefined;
    storeItem(item.id,{phase:nativePhase,message:{
      id:conversationMessageId(turnId,role,item.id),role,turn_id:turnId,
      ...(role==='assistant'?{phase:questions||nativePhase==='final'?'final' as const:'commentary' as const}:{}),
      ...(reply?{question_replies:reply.answers}:{}),
      ...(questions?{async_questions:questions}:{}),
      ...(typeof item.clientId==='string'?{client_id:item.clientId}:{}),
      ...(role==='user'?{image_paths:conversationImagePaths(item.content)}:{}),
      text:text.slice(0,128*1024),timestamp:role==='assistant'&&!streaming?(timestamp===null?null:new Date(timestamp??Date.now()).toISOString()):previous?.message.timestamp || (timestamp===null?null:new Date(timestamp??Date.now()).toISOString()),streaming:role==='assistant' && streaming,
    }});
    if(role==='user'&&typeof item.clientId==='string')rememberLiveCodexInput(threadId,runtimeSource,busy?turnId:null,item.clientId);
  }
  function finalizeImplicitAssistant() {
    // A normal turn completion is the lifecycle proof for releases that omit
    // `phase` on the last AgentMessage. Explicit commentary remains progress.
    const last=[...items.entries()].reverse().find(([,value])=>value.message.role==='assistant'&&value.message.phase!=='error'&&!value.reasoning);
    if(!last||last[1].phase!==null)return;
    items.set(last[0],{phase:'final',message:{...last[1].message,phase:'final'}});
    dirty.add(last[1].message.id);
  }
  async function attach() {
    try {
      const current=await request('thread/read',{threadId});
      if(closed) return;
      const thread=current.thread;
      const unloaded=thread?.status?.type==='notLoaded';
      const recovery=thread?.id===threadId?options.recoverManagedThread?.(unloaded):null;
      // A terminal thread may be owned by a different daemon. Only a managed
      // binding with an active conversation subscriber can be loaded here.
      if(unloaded&&!recovery){unavailable(false,true);retry=setTimeout(()=>void attach(),2000);return;}
      if (recovery && !matchesManagedThread(threadId, thread)) { unavailable(); return; }
      const settings = unloaded && recovery
        ? await recoverManagedCodexThread(request, threadId, thread, recovery.toolEnvironment)
        : await request('thread/resume',codexResumeParams(threadId,recovery?.toolEnvironment));
      if(closed) return;
      rememberCodexSettings(threadId,settings);
      provider??=settings.thread?.modelProvider??thread?.modelProvider;
      selectedModel=settings.model??settings.thread?.model??thread?.model;
      void readQueue();
      const baselineRevision=revision;
      const baseline=await readCodexBaseline(request,threadId);
      if(closed) return;
      for(const turn of baseline.data||[]) {
        const newer=revision!==baselineRevision;
        if(newer&&turnId&&turnId!==turn.id)continue;
        const sameTurn=turnId===turn.id;
        if(!newer){
          busy=turn.status==='inProgress';
          if(busy)turnModel=turn.model??selectedModel;
          if(!busy)finishedState=turn.status==='failed'?'failed':turn.status==='interrupted'?'interrupted':'idle';
          turnId=turn.id;startedAt=typeof turn.startedAt==='number'?new Date(turn.startedAt*1000).toISOString():null;
          completedAt=typeof turn.completedAt==='number'?new Date(turn.completedAt*1000).toISOString():null;
          if (!busy || !sameTurn) endNativeRetry();
          if(!busy)stage='idle';else if(!sameTurn || stage==='idle')stage='waiting';
        }
        // A recovery response is an older prefix. It may fill missing items,
        // but cannot replace text, activities or completion already seen live.
        if(busy||newer) for(const item of turn.items||[]) {
          if(newer&&(items.has(item.id)||activities.has(item.id)))continue;
          let isActivity=false;
          if(!newer||busy){
            // Recover missing activities even if unrelated live events arrived
            // during the baseline read; known live items were excluded above.
            isActivity=acceptActivity(item.type==='contextCompaction'&&(turn.items||[]).length===1&&typeof turn.startedAt==='number'?{...item,startedAtMs:turn.startedAt*1000}:item,['completed','failed','declined'].includes(item.status) || typeof item.completedAtMs==='number' || (item.type==='contextCompaction'||item.type==='imageView')&&item!==(turn.items||[]).at(-1),true);
          }
          const streaming=!newer&&item===(turn.items||[]).at(-1) && ['agentMessage','reasoning'].includes(item.type) && !item.completedAtMs;
          acceptItem(item,turn.id,streaming,!streaming&&item.type==='agentMessage'?(typeof item.completedAtMs==='number'?item.completedAtMs:null):typeof item.startedAtMs==='number'?item.startedAtMs:typeof item.completedAtMs==='number'?item.completedAtMs:null);
          if(newer)continue;
          if(item.type==='agentMessage' && item.text?.length) stage=streaming?'answering':codexMessagePhase(item.phase,item.delivery)==='final'?'finishing':'tools';
          else if(isActivity)stage='tools';
        }
        if(!busy&&!newer)for(const item of turn.items||[])if(item.type==='contextCompaction'){acceptActivity(item,true,true);if(compaction&&turn.status==='interrupted')compaction={...compaction,status:'interrupted'};}
        if(turn.error&&!newer){
          const ended=typeof turn.completedAt==='number'?turn.completedAt*1000:null;
          // Recover a recently missed terminal failure. The retry manager still
          // verifies the latest turn, permissions, queue and durable budget.
          const age = ended === null ? Infinity : Date.now() - ended;
          const recover = turn.status === 'failed' && age >= 0 && age <= 5*60_000 &&
            (!!codexAccountHandoffReason(turn.error) || retryableConversationError(turn.error));
          if (turn.status === 'failed') reportError(turn.id,turn.error,false,ended===null?null:new Date(ended).toISOString(),recover);
        }
        // The baseline is an ordered prefix; fresh events may already have
        // inserted later items while the request was in flight.
        const ordered=new Map<string,StreamItem>();
        for(const item of turn.items||[]) {const value=items.get(item.id);if(value)ordered.set(item.id,value);}
        for(const [id,value] of items)if(!ordered.has(id))ordered.set(id,value);
        items.clear();for(const [id,value] of ordered)items.set(id,value);
      }
      snapshot();
      void syncNativeState();
      if(!busy&&finishedState==='idle')void startOwnedCodexQueue(request,threadId).catch(()=>{});
    } catch {if(!closed){unavailable(true);socket.close();}}
  }
  socket.on('open',()=>{
    void request('initialize',{clientInfo:{name:'octoally-conversation',version:'1.0.0'},capabilities:{experimentalApi:true,optOutNotificationMethods:['item/fileChange/outputDelta','item/reasoning/summaryPartAdded']}}).then(()=>{
      if(closed) return;socket.send(JSON.stringify({method:'initialized'}));return attach();
    }).catch(()=>{unavailable(true);socket.close();});
  });
  socket.on('message',bytes=>{
    let frame:any;try{frame=JSON.parse(bytes.toString());}catch{return;}
    const waiting=!frame.method?pending.get(frame.id):undefined;
    if(waiting) {pending.delete(frame.id);clearTimeout(waiting.timer);if(frame.error) waiting.reject(new Error('Codex 事件接口不可用'));else {if(frame.result?.thread)rememberCodexThread(frame.result.thread);waiting.resolve(frame.result);}return;}
    const data=frame.params;
    if(data?.threadId!==threadId) return;
    if (frame.method === 'turn/completed' || frame.method === 'item/completed' &&
        ['collabAgentToolCall', 'subAgentActivity'].includes(data.item?.type)) {
      signalCodexNativeChildren(path, threadId);
    }
    if(frame.method==='item/commandExecution/outputDelta') {
      if(data.turnId!==turnId || typeof data.delta!=='string')return;
      const activity=activities.get(data.itemId);
      if(!activity || activity.status!=='running')return;
      const output=((activityOutputs.get(activity)||'')+data.delta.slice(-8192)).slice(-8192);
      activityOutputs.set(activity,output);activity.result_preview=activityResultPreview(output);
      changed();return;
    }
    if(frame.method==='thread/name/updated'){rememberCodexTitle(threadId,data.threadName,currentCodexEngine().environmentId??'native');return;}
    if(frame.method==='thread/queue/changed'){void readQueue();return;}
    if(frame.method==='thread/tokenUsage/updated') {
      const usage=nativeUsageFrame(threadId,data.tokenUsage);
      if(usage&&!closed) {
        const fingerprint=JSON.stringify(usage.usage);
        if(fingerprint!==lastUsageFingerprint){lastUsageFingerprint=fingerprint;emit(usage);}
      }
      return;
    }
    if(frame.method==='thread/status/changed') {revision++;applyNativeState(data.status?.type);if(data.status?.type==='idle')void startOwnedCodexQueue(request,threadId).catch(()=>{});return;}
    if(frame.method==='thread/compacted') {invalidateCodexPlatformSkills(threadId);void syncNativeState();return;}
    if(frame.method==='thread/settings/updated'&&typeof data.threadSettings?.model==='string') {
      selectedModel=data.threadSettings.model;
      rememberCodexSettings(threadId,data.threadSettings);
      if(!closed)emit({type:'settings',model:data.threadSettings.model,effort:data.threadSettings.effort??null,...Object.hasOwn(data.threadSettings,'serviceTier')?{service_tier:data.threadSettings.serviceTier}:{}});return;
    }
    if(frame.method==='serverRequest/resolved') {interactions.delete(JSON.stringify(data.requestId));changed();return;}
    const card=nativeInteraction(frame,threadId);
    if(card) {if(!interactions.has(card.id))interactions.set(card.id,{card,nativeId:frame.id,params:data});changed();return;}
    if(!['turn/started','item/started','item/completed','item/agentMessage/delta','item/reasoning/textDelta','item/reasoning/summaryTextDelta','turn/completed','error'].includes(frame.method))return;
    revision++;
    if(frame.method==='item/reasoning/textDelta'||frame.method==='item/reasoning/summaryTextDelta'){
      acceptReasoningDelta(data,frame.method==='item/reasoning/summaryTextDelta'?'summary':'content');return;
    }
    if(frame.method==='turn/started') {
      turnModel=data.turn?.model??selectedModel;
      // A queued next turn can start before the text batch is emitted. Flush
      // the prior turn first so its accepted user message cannot disappear.
      if(flush){clearTimeout(flush);snapshot();}
      items.clear();publicItems.clear();dirty.clear();deltas.clear();full=true;activities.clear();commands.clear();compaction=null;interactions.clear();busy=true;completedAt=null;turnId=data.turn?.id||null;
      endNativeRetry();
      finishedState='unknown';
      startedAt=typeof data.turn?.startedAt==='number'?new Date(data.turn.startedAt*1000).toISOString():new Date().toISOString();
      stage='waiting';changed(true);
    }
    else if(frame.method==='item/started'||frame.method==='item/completed') {
      if(data.item?.type==='reasoning'&&(!busy||data.turnId!==turnId))return;
      if(data.turnId && turnId && data.turnId!==turnId && data.item?.type==='imageView')return;
      if (nativeRetry && data.turnId === turnId) {
        const item = data.item;
        const started = data.startedAtMs ?? item?.startedAtMs;
        const modelItem = ['agentMessage','reasoning'].includes(item?.type);
        const toolStarted = frame.method === 'item/started' && !!codexConversationActivity(item, false, undefined, null);
        // User input and completion of work already running do not confirm a retry.
        if (toolStarted || (modelItem && (frame.method === 'item/started' ||
            (typeof started === 'number' ? started >= Date.parse(nativeRetry.started_at) : !items.has(item.id))))) endNativeRetry();
      }
      if(data.item?.type==='contextCompaction'&&frame.method==='item/started'){busy=true;stage='tools';}
      const isActivity=acceptActivity({...data.item,...(typeof data.startedAtMs==='number'?{startedAtMs:data.startedAtMs}:{}),...(typeof data.completedAtMs==='number'?{completedAtMs:data.completedAtMs}:{})},frame.method==='item/completed');
      acceptItem(data.item,data.turnId,frame.method==='item/started',frame.method==='item/completed'?(data.completedAtMs??data.item?.completedAtMs??Date.now()):(data.startedAtMs??data.item?.startedAtMs));
      if(data.item?.type==='agentMessage' && data.item.text?.length) stage=frame.method==='item/completed'?(codexMessagePhase(data.item.phase,data.item.delivery)==='final'?'finishing':'tools'):'answering';
      else if(isActivity && (frame.method==='item/started'||stage==='waiting')) stage='tools';
      if(frame.method==='item/completed'&&data.item?.type==='contextCompaction'){
        invalidateCodexPlatformSkills(threadId);
        void syncNativeState();
      }
    }
    else if(frame.method==='item/agentMessage/delta') {
      if(typeof data.itemId!=='string'||typeof data.delta!=='string')return;
      if(!items.has(data.itemId)&&typeof data.turnId==='string')acceptItem({type:'agentMessage',id:data.itemId,text:''},data.turnId,true);
      const item=items.get(data.itemId);
      if(item){const offset=item.message.text.length,text=data.delta.slice(0,Math.max(0,128*1024-offset));
        if(!text.length)return;
        if (data.turnId === turnId) endNativeRetry();
        item.message={...item.message,text:item.message.text+text,streaming:true};
        if(offset===0)dirty.add(item.message.id); // Empty starts are omitted from public frames; seed the first visible text.
        const pending=deltas.get(item.message.id);deltas.set(item.message.id,{id:item.message.id,offset:pending?.offset??offset,text:(pending?.text||'')+text});
        if(text.length)stage='answering';changed();}
    } else if(frame.method==='error') {
      if(typeof data.turnId==='string' && (!turnId || turnId===data.turnId))reportError(data.turnId,data.error,data.willRetry===true,new Date().toISOString(),true);
    } else if(frame.method==='turn/completed') {
      if(turnId && data.turn?.id && turnId!==data.turn.id)return;
      const completed=data.turn?.status===undefined||data.turn?.status==='completed';
      completedAt=typeof data.turn?.completedAt==='number'?new Date(data.turn.completedAt*1000).toISOString():new Date().toISOString();
      // A completed compaction is its own step. Later turn completion must not
      // extend its duration or make an old completion look newly finished.
      if(compaction?.status==='running'){const status=data.turn?.status==='interrupted'?'interrupted':data.turn?.status==='failed'?'failed':'completed';compaction={...compaction,status,completed_at:completedAt,duration_ms:compaction.started_at?Math.max(0,Date.parse(completedAt!)-Date.parse(compaction.started_at)):compaction.duration_ms};}
      endNativeRetry();
      interactions.clear();busy=false;stage='idle';
      if(completed)finalizeImplicitAssistant();
      for(const item of items.values())if(item.message.streaming){item.message={...item.message,timestamp:completedAt,streaming:false};dirty.add(item.message.id);}
      finishedState=data.turn?.status==='failed'?'failed':data.turn?.status==='interrupted'?'interrupted':'idle';
      if(finishedState==='idle')void startOwnedCodexQueue(request,threadId).catch(()=>{});
      if(data.turn?.error)reportError(data.turn.id,data.turn.error,false,typeof data.turn.completedAt==='number'?new Date(data.turn.completedAt*1000).toISOString():new Date().toISOString(),true);
      changed(true);
    }
    if(frame.method==='item/completed'||frame.method==='item/started')changed(true);
  });
  const lost=()=>{if(closed)return;clearTimeout(retry);clearTimeout(flush);for(const waiting of pending.values()){clearTimeout(waiting.timer);waiting.reject(new Error('事件连接已关闭'));}pending.clear();unavailable(true);closed=true;clearLiveCodexRuntime(threadId,runtimeSource);};
  socket.on('error',(error:any)=>{if(error?.code==='WS_ERR_UNSUPPORTED_MESSAGE_LENGTH')markOversizedBaseline(threadId);lost();});socket.on('close',code=>{if(code===1009)markOversizedBaseline(threadId);lost();});
  let alive=true;socket.on('pong',()=>{alive=true;});const heartbeat=setInterval(()=>{if(closed)return;if(!alive){socket.terminate();return;}if(socket.readyState===WebSocket.OPEN){alive=false;socket.ping();}},25000);heartbeat.unref?.();
  socket.once('close',()=>clearInterval(heartbeat));
  const stop=()=>{clearInterval(heartbeat);
    closed=true;clearTimeout(retry);clearTimeout(flush);clearLiveCodexRuntime(threadId,runtimeSource);
    for(const waiting of pending.values()){clearTimeout(waiting.timer);waiting.reject(new Error('事件订阅已结束'));}pending.clear();
    if(socket.readyState===WebSocket.CONNECTING) socket.terminate();else socket.close();
  };
  return Object.assign(stop,{respond:(id:string,answer:unknown)=>{
    const entry=interactions.get(id);
    if(closed||socket.readyState!==WebSocket.OPEN)throw new Error('实时连接已断开，请重新连接后处理');
    if(!entry||entry.card.submitted)throw new Error('该请求已提交或已失效，请等待最新状态');
    const result=nativeInteractionAnswer(entry.card,entry.params,answer);
    entry.card={...entry.card,submitted:true};
    try {socket.send(JSON.stringify({id:entry.nativeId,result}));}catch {entry.card={...entry.card,submitted:false};throw new Error('提交失败，请检查连接');}
    changed();
  }});
}

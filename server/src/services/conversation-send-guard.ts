import {readSessionCacheMissCost} from './session-statistics.js';
import {createHash,createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {getDb} from '../db/index.js';
import {isAdmin} from '../auth.js';
import {agentForSession} from './agents/index.js';
import {sessionAgentContext,canReplaceAgentConversation} from './agents/session.js';
import {AgentSubmissionError} from './agents/submission.js';
import type {AgentCompaction} from './agents/events.js';
import type {AgentAdapter,AgentSession} from './agents/types.js';
import {normalizeSendGuardPolicy,sendGuardProviderKey,type SendGuardAction,type SendGuardRule} from '../shared/send-guard.js';
import {nativeConversationId} from './session-identity.js';
import {DEFAULT_SEND_GUARD,SEND_GUARD_KEY,validateSendGuard,evaluateSendGuard} from './send-guard-policy.js';
const secret=randomBytes(32),TTL=5*60_000;
export function sendGuardPolicy(){
 const row=getDb().prepare('SELECT value FROM settings WHERE key=?').get(SEND_GUARD_KEY) as {value:string}|undefined;
 const value=row?JSON.parse(row.value):DEFAULT_SEND_GUARD;
 validateSendGuard(value);
 return normalizeSendGuardPolicy(value);
}
function sessionProviderKey(session:AgentSession,adapter:AgentAdapter){
 const provider=adapter.management.providerForSession?.(session);
 return provider?sendGuardProviderKey(adapter.descriptor.id,provider):null;
}
function appliesToProvider(rule: SendGuardRule, provider: string | null): boolean {
 return !rule.provider_ids || (provider !== null && rule.provider_ids.includes(provider));
}
function scope(session:AgentSession,userId:string,payload:unknown,policy=sendGuardPolicy()){
 return createHash('sha256').update(JSON.stringify([
  userId,session.id,nativeConversationId(session),session.agent_environment_id??null,
  sessionProviderKey(session,agentForSession(session)),policy,payload,
 ])).digest('hex');
}
export function guardToken(session:AgentSession,userId:string,payload:unknown,now=Date.now(),policy=sendGuardPolicy()){
 const body=Buffer.from(JSON.stringify({scope:scope(session,userId,payload,policy),expires:now+TTL})).toString('base64url');return `${body}.${createHmac('sha256',secret).update(body).digest('base64url')}`;
}
export function validGuardToken(token:unknown,session:AgentSession,userId:string,payload:unknown,now=Date.now(),policy=sendGuardPolicy()){
 if(typeof token!=='string'||token.length>1000)return false;try{const parts=token.split('.');if(parts.length!==2)return false;const [body,signature]=parts;const actual=Buffer.from(signature||'','base64url'),expected=createHmac('sha256',secret).update(body).digest();if(actual.length!==expected.length||!timingSafeEqual(actual,expected))return false;const data=JSON.parse(Buffer.from(body,'base64url').toString());return Number.isFinite(data.expires)&&data.expires>now&&data.expires<=now+TTL&&data.scope===scope(session,userId,payload,policy);}catch{return false;}
}
/** Read neutral telemetry and runtime without changing the session. */
export async function inspectSendGuard(session:AgentSession,userId:string,payload:unknown,policy=sendGuardPolicy(),browserInput=false){
 const adapter=agentForSession(session),context=sessionAgentContext(session,{actorUserId:userId});
 let usage:Awaited<ReturnType<typeof adapter.telemetry.read>>|null=null,runtime:Awaited<ReturnType<typeof adapter.runtime.read>>|null=null;
 if(policy.enabled&&context.nativeId){
  const prepared=await adapter.telemetry.indexedGuard?.(context).catch(()=>undefined);
  if(prepared){
   usage=prepared;
   runtime=prepared.runtime;
  }else{
   const results=await Promise.allSettled([adapter.telemetry.read(context),adapter.runtime.read({...context,executionOnly:true})]);
   if(results[0].status==='fulfilled')usage=results[0].value;
   if(results[1].status==='fulfilled')runtime=results[1].value;
  }
 }
 const now=Date.now();
 const finite=(value:unknown):number|null=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
 const tokens=finite(usage?.usage?.last.total_tokens),window=finite(usage?.usage?.window),percent=tokens!==null&&window&&window>0?Math.min(100,tokens/window*100):null;
 const idle=!!runtime&&['idle','interrupted','failed'].includes(runtime.state),last=idle&&runtime?.last_turn_ended_at?Date.parse(runtime.last_turn_ended_at):NaN;
 const idleMinutes=Number.isFinite(last)&&last<=now?(now-last)/60000:null;
 const provider=sessionProviderKey(session,adapter);
 const applicable=policy.enabled?policy.rules.filter(rule=>appliesToProvider(rule,provider)):[];
 // Input sent during a turn continues the active conversation.
 const skipReminder=policy.reminder_enabled===false||runtime?.state==='running';
 const reminders=skipReminder?[]:applicable.filter(rule=>rule.action==='remind');
 const automatic=applicable.filter((rule):rule is SendGuardRule&{action:SendGuardAction}=>rule.action!=='remind');
 const values={context_percent:percent,context_tokens:tokens,idle_minutes:runtime&&['running','waiting_for_input'].includes(runtime.state)?0:idleMinutes};
 // A live browser correction belongs to the current turn. Recheck the runtime
 // inside the submission queue in case that turn ended after preflight.
 const rule=browserInput&&runtime?.state==='running'?undefined:
   automatic.find(rule=>evaluateSendGuard(rule.conditions,values)===true);
 const requiredAction=rule?.action??null;
 const matched=requiredAction?true:evaluateSendGuard({operator:'or',conditions:reminders.map(rule=>rule.conditions)},values);
 const canTransform=isAdmin(userId)&&session.created_by_user_id===userId;
 const canNew=canTransform&&canReplaceAgentConversation(runtime)&&!!adapter.descriptor.capabilities.newConversation;
 const inputTokens=finite(usage?.usage?.last.input_tokens);
 const cachedTokens=finite(usage?.usage?.last.cached_input_tokens);
 const cacheMissEstimate=matched===true&&!requiredAction&&inputTokens!==null&&Number.isSafeInteger(inputTokens)
   &&cachedTokens!==null&&Number.isSafeInteger(cachedTokens)&&cachedTokens>0&&cachedTokens<=inputTokens
  ? {tokens:cachedTokens,cost:readSessionCacheMissCost(context,inputTokens,cachedTokens)}
  : null;
 return {
  needs_confirmation:matched===true,
  required_action:requiredAction,
  cache_miss_estimate:cacheMissEstimate,
  matched,enabled:policy.enabled,
  context_tokens:tokens,context_window:window,context_percent:percent,
  idle_minutes:idleMinutes,last_completed_at:idle?runtime?.last_turn_ended_at??null:null,
  observed_at:usage?.observed_at??null,native_id:context.nativeId,checked_at:new Date(now).toISOString(),
  can_compact:canTransform&&idle&&!!adapter.descriptor.capabilities.compact,
  can_new:canNew,
  token:requiredAction?null:guardToken(session,userId,payload,now,policy),
 };
}

/** Confirmation can waive a reminder, even after usage changes. Automatic
 * rules are evaluated again inside the submission queue before dispatch. */
export async function checkSendGuardSubmission(session:AgentSession,userId:string,payload:unknown,token:unknown,{queued=false,browserInput=false}={}){
 const policy=sendGuardPolicy();
 if(!policy.enabled&&token===undefined)return null;
 const valid=validGuardToken(token,session,userId,payload,Date.now(),policy);
 if(valid){
  if(!queued||!policy.enabled)return null;
  const adapter=agentForSession(session),provider=sessionProviderKey(session,adapter);
  const hasAutomaticRule=policy.rules.some(rule=>rule.action!=='remind'&&appliesToProvider(rule,provider));
  if(!hasAutomaticRule)return null;
 }
 const check=await inspectSendGuard(session,userId,payload,policy,browserInput);
 const policyChanged=JSON.stringify(policy)!==JSON.stringify(sendGuardPolicy());
 if(check.required_action||policyChanged)return check;
 return !valid&&(check.needs_confirmation||token!==undefined)?check:null;
}


/** Subscribe before dispatch so even a fast native compaction is observable.
 * Without a dispatch callback, reconcile a previously started operation. */
export async function observeSendGuardCompaction(
 session:AgentSession,userId:string,startedAt:number,signal:AbortSignal|undefined,dispatch?:()=>Promise<void>,
):Promise<AgentCompaction> {
 const adapter=agentForSession(session),context=sessionAgentContext(session,{actorUserId:userId,streamFormat:'state'});
 signal?.throwIfAborted();
 let complete!:(result:AgentCompaction|null)=>void;
 const result=new Promise<AgentCompaction|null>(resolve=>{complete=resolve;});
 const stop=adapter.stream.observe(context,frame=>{
  const compaction=frame.type==='snapshot'?frame.compaction:frame.type==='patch'?frame.state?.compaction:null;
  if(!compaction||compaction.status==='running')return;
  const timestamp=Date.parse(compaction.started_at??compaction.completed_at??'');
  if(timestamp>=startedAt)complete(compaction);
 });
 const interrupt=()=>complete(null);
 const timer=setTimeout(interrupt,30_000);
 signal?.addEventListener('abort',interrupt,{once:true});
 try {
  await dispatch?.();
  const compaction=await result;
  if(!compaction)throw new AgentSubmissionError('等待原生压缩结果','unknown');
  if(compaction.status!=='completed')throw new AgentSubmissionError('原生压缩未完成','rejected');
  return compaction;
 } finally {
  clearTimeout(timer);
  signal?.removeEventListener('abort',interrupt);
  stop();
 }
}

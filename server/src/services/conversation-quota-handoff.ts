import {setTimeout as delay} from 'node:timers/promises';
import {prepareBriefSend,type BriefPayload} from '../shared/conversation-brief.js';
import {handoffStopMessages,type AccountHandoffReason,type QuotaHandoffProgress} from '../shared/quota-handoff-progress.js';
import {rebindActiveAgentDocsBatches} from './agent-docs-batches.js';
import {canUseSessionEnvironment} from './agents/environment-access.js';
import {agentForSession} from './agents/index.js';
import {canHandoffSessionAccount,sessionAccountLabels,sessionAgentContext,sessionHandoffTargets,trySessionHandoffTargets} from './agents/session.js';
import {AgentAccountHandoffError,AgentSubmissionError} from './agents/submission.js';
import {decorateConversationAttachments} from './conversation-attachments.js';
import {linkConversationInputs,prepareScheduledInputContinuation,readInputHandoffAccounts,rememberInputHandoffAccounts} from './conversation-input-links.js';
import {readConversation} from './conversation-reader.js';
import {RetrySuperseded,type ConversationRetry} from './conversation-retry.js';
import {broadcastEphemeral} from './event-store.js';
import {sessionBindingId,nativeConversationId} from './session-identity.js';
import {getSession,newSessionConversation,type Session} from './session-manager.js';

export const quotaHandoffEvent='session.quota-handoff';
const ACTIVE_PROGRESS_MS=5*60_000;
const COMPLETED_PROGRESS_MS=30_000;
const progressBySession=new Map<string,{
  userId:string;
  sourceNativeId:string;
  sourceEnvironmentId:string;
  resultNativeId?:string;
  target?:{id:string;label:string};
  expiresAt:number;
  progress:Omit<QuotaHandoffProgress,'remaining_ms'>;
}>();

export function readQuotaHandoffProgress(session:Session,userId:string):QuotaHandoffProgress|null {
  const record=progressBySession.get(session.id);
  if(!record||record.userId!==userId||session.created_by_user_id!==userId)return null;
  const remaining=record.expiresAt-Date.now();
  if(remaining<=0){progressBySession.delete(session.id);return null;}
  const native=nativeConversationId(session);
  if(native!==record.sourceNativeId&&native!==record.resultNativeId&&
     !(record.progress.stage==='switching'&&sessionBindingId(session)===record.target?.id))return null;
  if(!canUseSessionEnvironment({...session,agent_environment_id:record.sourceEnvironmentId},userId)||
     record.target&&!canUseSessionEnvironment({...session,agent_environment_id:record.target.id},userId))return null;
  return {...record.progress,remaining_ms:remaining};
}

function startQuotaHandoffProgress(session:Session,userId:string,native:string,reason:AccountHandoffReason,failedTurnId?:string) {
  const record:NonNullable<ReturnType<typeof progressBySession.get>>={
    userId,sourceNativeId:native,sourceEnvironmentId:sessionBindingId(session),
    expiresAt:Date.now()+ACTIVE_PROGRESS_MS,
    progress:{stage:'checking',reason,source_account:sessionAccountLabels()(session).agent_account_label??null,
      target_account:null,failed_turn_id:failedTurnId??null},
  };
  progressBySession.delete(session.id);
  progressBySession.set(session.id,record);
  if(progressBySession.size>256)progressBySession.delete(progressBySession.keys().next().value!);
  const report=(stage:QuotaHandoffProgress['stage'],details?:{target?:{id:string;label:string};resultNativeId?:string})=>{
    if(progressBySession.get(session.id)!==record||record.progress.stage==='switched')return;
    if(details?.target){record.target=details.target;record.progress.target_account=details.target.label;}
    if(details?.resultNativeId)record.resultNativeId=details.resultNativeId;
    record.progress.stage=stage;
    record.expiresAt=Date.now()+(['switched','no_account','failed'].includes(stage)?COMPLETED_PROGRESS_MS:ACTIVE_PROGRESS_MS);
    broadcastEphemeral({type:quotaHandoffEvent,session_id:session.id});
  };
  report('checking');
  return report;
}

function canHandoff(session: Session,userId: string) {
  return ['running','detached','released'].includes(session.status) && canHandoffSessionAccount(session,userId);
}

function historyBinding(session: Session) {
  return {...session,cli_type:session.cli_type??null,codex_session_id:session.codex_session_id??null,
    claude_session_id:session.claude_session_id??null,project_path:sessionAgentContext(session).projectPath??null};
}

export function matchesQuotaHandoff(session: Session,error: unknown): boolean {
  return !!agentForSession(session).quota.handoffReason?.(sessionAgentContext(session),error);
}

export function canTryAnotherHandoffAccount(session: Session,error: unknown,switched: boolean): error is AgentAccountHandoffError {
  return error instanceof AgentAccountHandoffError&&(switched||matchesQuotaHandoff(session,error));
}

export function quotaHandoffFailureMessage(error:unknown,trigger:AccountHandoffReason) {
  if(!(error instanceof RetrySuperseded)||!Object.hasOwn(handoffStopMessages,error.reason))return;
  if(error.reason!=='quota_no_account')
    return handoffStopMessages[error.reason as keyof typeof handoffStopMessages].replace(/。$/,'');
  return trigger==='model_unsupported'
    ?'当前账号不支持所选模型，没有可尝试的其他订阅账号'
    :'当前账号额度已用尽，没有可尝试的其他订阅账号';
}

/** Continue after a definitive subscription error by changing the tab binding.
 * The existing lifecycle owns rollback and source history. */
export async function switchExhaustedConversation(
  session: Session,userId: string,payload: BriefPayload,
  options: {reason:AccountHandoffReason; failedTurn?:{id:string; clientIds:Array<string|null>}; relatedTurnId?:string; visited?:Set<string>; verify?:()=>Promise<void>},
) {
  const adapter=agentForSession(session),native=nativeConversationId(session),environment=sessionBindingId(session);
  const context=sessionAgentContext(session,{actorUserId:userId});
  const validateSource=()=>{
    const current=getSession(session.id);
    if(!current||!native||!canHandoff(current,userId)||nativeConversationId(current)!==native||
       sessionBindingId(current)!==environment||current.project_id!==session.project_id||agentForSession(current)!==adapter)
      throw new RetrySuperseded('access_changed');
  };
  validateSource();
  const report=startQuotaHandoffProgress(session,userId,native!,options.reason,options.failedTurn?.id??options.relatedTurnId);
  try{
    if(!adapter.lifecycle.prepareFreshInEnvironment)throw new RetrySuperseded('quota_no_account');
    const visited=options.visited??new Set<string>();
    visited.add(environment);
    const targets=sessionHandoffTargets(context,visited);
    const noTargets=()=>new RetrySuperseded(visited.size>1?'quota_accounts_failed':'quota_no_account');
    if(!targets.length)throw noTargets();
    const binding=historyBinding(session);
    let prepared:BriefPayload;
    let failedInputFound=false;
    report('preparing',{target:targets[0]});
    try{
      prepared=await prepareBriefSend(session.id,native!,payload,async({before,limit})=>{
        const page=await readConversation(binding,{before,limit:Number(limit),plainText:true,includeGeneratedImages:true});
        const messages=decorateConversationAttachments(session.id,linkConversationInputs(session.id,native!,page.messages));
        if(options.failedTurn&&messages.some(message=>message.role==='user'&&
          (message.turn_id===options.failedTurn!.id||!!message.client_id&&options.failedTurn!.clientIds.includes(message.client_id))))
          failedInputFound=true;
        return {...page,session_id:session.id,native_id:native,messages};
      },{allowEmpty:!options.failedTurn});
    }catch(error){
      if(options.failedTurn)throw new RetrySuperseded('quota_brief_failed');
      // A first input can be explicitly rejected before the empty thread has
      // a rollout file. Verify that it really has no history before leading off.
      const snapshot=await adapter.retry.inspect(sessionAgentContext(session));
      if(snapshot.state!=='idle'||snapshot.turn||snapshot.queued)throw error;
      prepared=payload;
    }
    if(options.failedTurn&&!failedInputFound)throw new RetrySuperseded('quota_brief_failed');
    const verifySource=async()=>{
      validateSource();
      await options.verify?.();
      validateSource();
    };
    let unsupported=0;
    const switched=await trySessionHandoffTargets(context,targets,visited,verifySource,async(target,stillEligible)=>{
      const fresh=await newSessionConversation(session.id,undefined,undefined,native!,target.id,
        {automated:true,brief:true,verifySource:async()=>{
          await verifySource();
          if(!stillEligible())throw new RetrySuperseded('access_changed');
        }});
      if(!fresh.ok){
        if(fresh.submission==='unknown')throw new AgentSubmissionError(fresh.error||'新原生会话是否创建尚未确认','unknown');
        if(fresh.handoffFailure==='model_unsupported')unsupported++;
        await verifySource();
        return;
      }
      const next=getSession(session.id),newNative=next&&nativeConversationId(next);
      if(!next||!newNative||newNative===native||sessionBindingId(next)!==target.id||
         next.project_id!==session.project_id||agentForSession(next)!==adapter||!canHandoff(next,userId))
        throw new RetrySuperseded('access_changed');
      report('switched',{resultNativeId:newNative});
      rebindActiveAgentDocsBatches(session.id,native!,newNative,environment,target.id);
      broadcastEphemeral({type:'session.environment',session_id:session.id,project_id:session.project_id??undefined});
      return {session:next,nativeId:newNative,environmentId:target.id,payload:prepared};
    },target=>report('switching',{target}));
    if(!switched){
      if(unsupported===targets.length)throw new RetrySuperseded(options.reason==='quota_exhausted'?'quota_model_unavailable':'model_unavailable');
      throw noTargets();
    }
    return switched;
  }catch(error){
    report(error instanceof RetrySuperseded&&error.reason==='quota_no_account'?'no_account':'failed');
    throw error;
  }
}

const continuation='请依据简要历史接续最后一项尚未完成的任务。先核对已完成和结果未确认的操作，避免重复执行，再继续剩余步骤。';

export async function resumeQuotaFailedTurn(job: ConversationRetry,current:()=>boolean,
  recordContinuation?:(job:ConversationRetry,sourceClients:Array<string|null>,nativeId:string)=>void|(()=>void)) {
  const session=getSession(job.session_id);
  if(!session||!current()||!canHandoff(session,job.user_id)||nativeConversationId(session)!==job.native_id)
    throw new RetrySuperseded('access_changed');
  const adapter=agentForSession(session);
  const inspect=()=>adapter.retry.inspect(sessionAgentContext(session));
  const assertFailed=(state: Awaited<ReturnType<typeof inspect>>)=>{
    if(!current())throw new RetrySuperseded('new_input');
    if(!state.turn || state.turn.id!==job.root_turn_id)throw new RetrySuperseded('newer_turn');
    if(state.state!=='idle')throw new RetrySuperseded('thread_busy');
    if(state.queued)throw new RetrySuperseded('queued_input');
    if(state.turn.has_final)throw new RetrySuperseded('final_answer');
    if(state.turn.status!=='failed'||!state.turn.account_handoff_reason)throw new RetrySuperseded('turn_finished');
  };
  let state=await inspect();
  // The error notification can precede the terminal status or its error details.
  for(let attempt=0;attempt<10&&current()&&state.turn?.id===job.root_turn_id;attempt++){
    if(state.turn.has_final||state.queued||
       state.state==='idle'&&state.turn.status==='failed'&&state.turn.account_handoff_reason)break;
    await delay(500);
    state=await inspect();
  }
  assertFailed(state);
  const reason=state.turn!.account_handoff_reason!;
  const interruption=reason==='model_unsupported'?'上一次执行因原账号不支持当前模型而中断。':'上一次执行因订阅账号额度耗尽而中断。';
  const visited=readInputHandoffAccounts(session.id,job.native_id,state.turn!.user_client_ids);
  const recordSchedule=prepareScheduledInputContinuation(session.id,state.turn!.user_client_ids,job.client_id);
  let next=await switchExhaustedConversation(session,job.user_id,{input:interruption+continuation},{
    reason,visited,failedTurn:{id:job.root_turn_id,clientIds:state.turn!.user_client_ids},verify:async()=>assertFailed(await inspect()),
  });
  while(current()){
    rememberInputHandoffAccounts(next.session.id,next.nativeId,job.client_id!,visited);
    const context=sessionAgentContext(next.session,{actorUserId:job.user_id});
    const rollback=recordContinuation?.(job,state.turn!.user_client_ids,next.nativeId);
    const rollbackSchedule=recordSchedule?.();
    try {
      const sent=await adapter.input.submit(context,next.payload.input,job.client_id!,undefined,{immediate:true});
      if(sent!==true)throw new AgentSubmissionError('换号后的接续消息未被原生会话确认','rejected');
      return;
    }catch(error){
      if(error instanceof AgentSubmissionError&&error.submission==='rejected'){
        rollback?.();
        rollbackSchedule?.();
      }
      if(!canTryAnotherHandoffAccount(next.session,error,true))throw error;
      next=await switchExhaustedConversation(next.session,job.user_id,next.payload,{
        reason:error.reason,visited,relatedTurnId:job.root_turn_id,verify:async()=>{if(!current())throw new RetrySuperseded('new_input');},
      });
    }
  }
  throw new RetrySuperseded('new_input');
}

import {withConversationInput} from '../conversation-input-queue.js';
import {agentForSession} from './index.js';
import {sessionAgentContext,sessionPlatformTools,canHandoffSessionAccount} from './session.js';
import type {AgentCompaction,AgentStreamFrame} from './events.js';
import type {AgentSession} from './types.js';

// One observer per managed binding, independent of browsers and notification
// quotas. Never replay a historical checkpoint on startup or reconnect.
export function watchCompaction(session:AgentSession&{id:string},nativeId:string) {
  const since=Date.now();
  let warming:string|undefined,guardUntil=0,followUp=false;
  function warm(id:string){
    if(warming===id||!session.created_by_user_id)return;
    warming=id;
    const lifecycle=agentForSession(session).lifecycle;
    if(!lifecycle.prepareCompacted||!canHandoffSessionAccount(session,session.created_by_user_id))return;
    const context=sessionAgentContext(session,{nativeId,actorUserId:session.created_by_user_id});
    void lifecycle.warmFresh?.(context,'compaction').catch(()=>{});
    // Prime lazy modules and catalog reads, never reuse a permission decision.
    void sessionPlatformTools(session).catch(()=>{});
  }
  let pending:AgentCompaction|undefined,seen:string|undefined;
  let stopped=false,idle=false,switching=false,attempts=0;
  let timer:NodeJS.Timeout|undefined;
  function cancel(){clearTimeout(timer);timer=undefined;}
  async function notifyFailure(event:AgentCompaction){
    try{
      const {notificationSession,putNotification}=await import('../notifications.js');
      const {nativeConversationId}=await import('../session-identity.js');
      const current=notificationSession(session.id);
      if(current&&current.created_by_user_id===session.created_by_user_id&&nativeConversationId(current)===nativeId)
        putNotification(current,{kind:'error',state:'info',source_id:'compaction:'+event.id,
          title:'压缩后未完成会话切换',body:'原生记录仍保留。请核对当前任务和会话状态，必要时使用简要压缩接续。'});
    }catch{console.warn('[Conversation switch] native compaction handoff not confirmed');}
  }
  async function rotate(event:AgentCompaction){
    if(stopped||!idle||pending!==event||switching)return;
    switching=true;
    attempts++;
    try{
      // Share the submission lane so an input cannot enter the old thread
      // between the last source check and publishing the new binding.
      await withConversationInput(session.id,async()=>{
        const {getSession,newSessionConversation}=await import('../session-manager.js');
        if(stopped||!idle||pending!==event)return;
        const row=getSession(session.id);
        if(!row||row.status!=='running'||row.created_by_user_id!==session.created_by_user_id||
           row.project_id!==session.project_id||row.agent_environment_id!==session.agent_environment_id){
          pending=undefined;
          return;
        }
        const result=await newSessionConversation(session.id,undefined,undefined,nativeId,undefined,{compaction:event});
        if(result.ok||result.submission==='unknown')pending=undefined;
        if(!result.ok&&(!pending||attempts>=3||stopped))await notifyFailure(event);
      });
    }catch{
      pending=undefined;
      await notifyFailure(event);
    }finally{
      switching=false;
      schedule();
    }
  }
  function schedule(){
    const event=pending;
    if(stopped||!idle||!event||switching||timer||attempts>=3)return;
    // Only an explicitly announced follow-up gets a bounded grace period.
    // On a normal idle transition acquire the input lane in this tick.
    const delay=attempts ? (attempts===1?25:500) : followUp?1000:0;
    if(!delay){void rotate(event);return;}
    timer=setTimeout(()=>{timer=undefined;void rotate(event);},delay);
    timer.unref?.();
  }
  return {
    beforeSend(){
      guardUntil=Date.now()+120_000;
      return ()=>{guardUntil=0;};
    },
    observe(frame:AgentStreamFrame){
      if(frame.type==='unavailable'){idle=false;cancel();return;}
      const state=frame.type==='snapshot'?frame:frame.type==='patch'?frame.state:undefined;
      if(!state||stopped)return;
      const event=state.compaction;
      if(!frame.baseline&&event?.status==='running')warm(event.id);
      if(event?.status==='failed'||event?.status==='interrupted')guardUntil=0;
      if(!frame.baseline&&event?.status==='completed'&&event.id&&seen!==event.id&&
         Date.parse(event.completed_at??'')>=since){
        seen=event.id;
        // Start the read-only blank check at the native receipt. A long
        // remaining turn cannot reuse a completed probe at adoption.
        if(!guardUntil||guardUntil<=Date.now())
          agentForSession(session).lifecycle.probeFresh?.(sessionAgentContext(session,{nativeId}));
        followUp=guardUntil>Date.now();
        guardUntil=0;
        pending=event;
        attempts=0;
        cancel();
      }
      // An automatic compaction can finish mid-turn. Keep its checkpoint
      // across busy frames until all subsequent work is durably complete.
      if(event?.status==='running'&&event.id!==seen)pending=undefined;
      if(pending&&state.busy&&(!event||event.id!==pending.id))followUp=false;
      idle=state.connected&&!state.busy&&state.stage==='idle'&&!state.interactions?.length&&
        !state.native_retry&&event?.status!=='running';
      if(!idle){attempts=0;cancel();}
      else schedule();
    },
    stop(){stopped=true;cancel();},
  };
}

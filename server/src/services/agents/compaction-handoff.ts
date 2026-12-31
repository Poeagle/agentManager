import type {AgentCompaction,AgentStreamFrame} from './events.js';
import type {AgentSession} from './types.js';

// One observer per managed binding, independent of browsers and notification
// quotas. Never replay a historical checkpoint on startup or reconnect.
export function watchCompaction(session:AgentSession&{id:string},nativeId:string) {
  const since=Date.now();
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
  function schedule(){
    const event=pending;
    if(stopped||!idle||!event||switching||timer||attempts>=3)return;
    // Let an immediate send-guard submission or native queue drain first.
    timer=setTimeout(async()=>{
      timer=undefined;
      switching=true;
      attempts++;
      try {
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
      } catch {
        pending=undefined;
        await notifyFailure(event);
      } finally {
        switching=false;
        schedule();
      }
    },1000*2**attempts);
    timer.unref?.();
  }
  return {
    observe(frame:AgentStreamFrame){
      if(frame.type==='unavailable'){idle=false;cancel();return;}
      const state=frame.type==='snapshot'?frame:frame.type==='patch'?frame.state:undefined;
      if(!state||stopped)return;
      const event=state.compaction;
      if(!frame.baseline&&event?.status==='completed'&&event.id&&seen!==event.id&&
         Date.parse(event.completed_at??'')>=since){
        seen=event.id;
        pending=event;
        attempts=0;
        cancel();
      }
      // An automatic compaction can finish mid-turn. Keep its checkpoint
      // across busy frames until all subsequent work is durably complete.
      if(event?.status==='running'&&event.id!==seen)pending=undefined;
      idle=state.connected&&!state.busy&&state.stage==='idle'&&!state.interactions?.length&&
        !state.native_retry&&event?.status!=='running';
      if(!idle){attempts=0;cancel();}
      else schedule();
    },
    stop(){stopped=true;cancel();},
  };
}

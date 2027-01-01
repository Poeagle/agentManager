import {userCanAccessSession} from '../../../auth.js';
import {enqueueSessionRecordDeletion} from '../../session-record-deletion.js';
import {getDb} from '../../../db/index.js';
import {hasEnabledScheduledTasks, removeSessionTabs, savedSessionTabs, scheduledTabCloseConflict} from '../../session-tabs.js';
import {nativeConversationId} from '../../session-identity.js';
import {engineForEnvironment} from './environments.js';
import {runInCodexEngine} from './engine-context.js';
import {withCodexConnection} from './stream.js';
const activeStatuses=new Set(['pending','launching','running','detached','released']);
export interface EnvironmentTab {id:string;user_id:string|null;username:string;project_id:string|null;project_name:string;name:string;status:string;native_id:string|null;model:string|null;busy:boolean|null}
export function environmentTabs(id:string):EnvironmentTab[] {
 const rows=getDb().prepare(`SELECT s.*,u.username,p.name project_name FROM sessions s LEFT JOIN users u ON u.id=s.created_by_user_id LEFT JOIN projects p ON p.id=s.project_id WHERE COALESCE(s.agent_id,s.cli_type)='codex' AND COALESCE(s.agent_environment_id,'native')=?`).all(id) as any[];
 const saved=new Map(savedSessionTabs().map(tab=>[tab.sessionId,tab]));return rows.filter(row=>activeStatuses.has(row.status)||saved.has(row.id)).map(row=>({id:row.id,user_id:row.created_by_user_id,username:row.username||'未绑定用户',project_id:row.project_id,project_name:row.project_name||'无项目',name:saved.get(row.id)?.name||row.task?.slice(0,100)||row.id,status:row.status,native_id:nativeConversationId(row),model:null,busy:row.status==='pending'||row.status==='launching'?true:null}));
}
export async function environmentUsage(id:string):Promise<{tabs:EnvironmentTab[];busy:boolean;verified:boolean}> {
 const tabs=environmentTabs(id);if(!tabs.length)return {tabs,busy:false,verified:true};
 for(const tab of tabs)if(!tab.native_id)tab.busy=activeStatuses.has(tab.status);
 const bound=tabs.filter(tab=>tab.native_id);
 if(!bound.length)return {tabs,busy:tabs.some(tab=>tab.busy===true),verified:true};
 try{
  // Inspect the current socket without starting an engine during its own upgrade.
  const engine=await engineForEnvironment(id,{history:true});
  await runInCodexEngine(engine,()=>withCodexConnection(async request=>{
   // The socket multiplexes by request ID. Preserve tab order and let a
   // failed or malformed reply block mutation without losing other results.
   let next=0;
   async function inspect(){
    while(next<bound.length){
     const tab=bound[next++];
     try{
      const {thread}=await request('thread/read',{threadId:tab.native_id});
      tab.busy=thread?.status?.type ? thread.status.type==='active' : null;
      tab.model=thread?.model||null;
     }catch{tab.busy=null;}
    }
   }
   await Promise.all(Array.from({length:Math.min(8,bound.length)},inspect));
  }));
 }catch{/* Unknown execution state blocks mutation but never hides occupying tabs. */}
 return {tabs,busy:tabs.some(tab=>tab.busy===true),verified:tabs.every(tab=>tab.busy!==null)};
}
export class EnvironmentInUseError extends Error {
  readonly statusCode = 409;
  constructor() { super('该 Provider 有任务正在执行，请等待完成后再调整或重启'); }
}

export async function assertEnvironmentIdle(id:string):Promise<void> {
  const usage = await environmentUsage(id);
  if (usage.busy) throw new EnvironmentInUseError();
  if (!usage.verified) throw Object.assign(Error('无法确认占用 agent 的执行状态，请先检查连接或关闭相关 agent'), {statusCode:409});
}
export function assertEnvironmentUnused(id:string):void {
 const tabs=environmentTabs(id);
 if(tabs.length)throw Object.assign(Error(`该 Provider 仍有 ${tabs.length} 个 agent 被用户使用，请先关闭所有相关 agent`),{statusCode:409});
 // Removing a Provider can remove its entire native directory while the queue is still saving usage.
 const cleanup=getDb().prepare(`SELECT d.state FROM session_record_deletions d JOIN sessions s ON s.id=d.session_id
   WHERE d.platform_only=0 AND COALESCE(s.agent_id,s.cli_type)='codex'
   AND COALESCE(s.agent_environment_id,'native')=? AND COALESCE(s.native_session_id,s.codex_session_id) IS NOT NULL
   ORDER BY d.state LIMIT 1`).pluck().get(id);
 if(cleanup) {
  const message = cleanup==='failed' ? '该 Provider 仍有会话清理失败，请先在会话记录中重试' : '该 Provider 的会话正在清理，请等待清理完成后重试';
  throw Object.assign(Error(message),{statusCode:409});
 }
}
export async function closeEnvironmentTabs(id:string,ids:string[],deleteForOwner?:string) {
 const {killSession,waitForStoppedSessionLifecycle,isSessionActive}=await import('../../session-manager.js');
 const tabs=new Map(environmentTabs(id).map(tab=>[tab.id, tab]));if(ids.some(id=>!tabs.has(id)))throw Object.assign(Error('所选 agent 不属于此 Provider 或已关闭，请刷新列表'),{statusCode:409});
 const results:Array<{id:string;ok:boolean;error?:string;deletion?:'pending'}>=[];
 for (const sessionId of ids) {
  const blocked = {id: sessionId, ok: false, error: scheduledTabCloseConflict.error};
  if (hasEnabledScheduledTasks(sessionId)) {
   results.push(blocked);
   continue;
  }
  const tab = tabs.get(sessionId)!;
  const removeHistory = !!deleteForOwner && tab.user_id === deleteForOwner && !!tab.project_id;
  const canDelete = () => !!deleteForOwner && userCanAccessSession(deleteForOwner, sessionId, 'delete');
  if (removeHistory && !canDelete()) {
   results.push({id:sessionId,ok:false,error:'无权删除此 agent'});
   continue;
  }
  try {
   await killSession(sessionId);
   await waitForStoppedSessionLifecycle(sessionId);
   if (hasEnabledScheduledTasks(sessionId)) {
    results.push(blocked);
    continue;
   }
   if (isSessionActive(sessionId)) throw Error('后台会话仍未停止');
   const unchanged = getDb().prepare(`SELECT 1 FROM sessions WHERE id=? AND created_by_user_id IS ? AND project_id IS ?
     AND COALESCE(agent_id,cli_type)='codex' AND COALESCE(agent_environment_id,'native')=?
     AND COALESCE(native_session_id,codex_session_id,claude_session_id) IS ? AND status IN ('completed','failed','cancelled')`)
     .get(sessionId,tab.user_id,tab.project_id,id,tab.native_id);
   if (!unchanged || (removeHistory && (!canDelete() || !enqueueSessionRecordDeletion(sessionId)))) {
    results.push({id:sessionId,ok:false,error:'无法确认原绑定或安排清理，请刷新后重试'});
    continue;
   }
   if (tab.user_id && tab.project_id) removeSessionTabs(sessionId, {userId: tab.user_id, projectId: tab.project_id});
   else removeSessionTabs(sessionId);
   results.push({id:sessionId,ok:true,...(removeHistory ? {deletion:'pending' as const} : {})});
  } catch {
   results.push({id: sessionId, ok: false, error: '停止会话失败，agent 已保留，请检查后台状态后重试'});
  }
 }
 return results;
}

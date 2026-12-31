import {warmSharedIndex} from '../../shared-knowledge.js';
import {getDb} from '../../../db/index.js';
import {subscribe} from '../../event-store.js';
import {sessionAgentContext} from '../session.js';
import type {AgentSession} from '../types.js';
import {isAdmin,userCanUseSessionTool} from '../../../auth.js';
import {userHasPermission} from '../../rbac.js';
import {canControlEnvironment} from '../environment-access.js';
import {sessionEnvironmentId} from './environments.js';
import {codexAdapter} from './adapter.js';
import {standbyGaps,standbyCoverage,syncStandbySources,forgetFreshCodexConversation} from './fresh-reservation.js';

// Reconcile after lifecycle changes and periodically after a lost engine
// connection. Resolve the existing account before recovering a cold source.
export async function reconcileStandbys(signal:AbortSignal,previousProjects=new Set<string>(),onGap?:()=>void){
  const rows=getDb().prepare(`SELECT id,project_id,created_by_user_id,agent_id,cli_type,native_session_id,codex_session_id,
      agent_session_host,agent_environment_id,status,mode,private_knowledge_state
    FROM sessions WHERE COALESCE(agent_id,cli_type)='codex' AND status IN ('running','detached')
      AND mode='session' AND agent_session_host='managed' AND parent_session_id IS NULL
      AND created_by_user_id IS NOT NULL AND COALESCE(private_knowledge_state,'')!='isolated'
      AND COALESCE(native_session_id,codex_session_id) IS NOT NULL ORDER BY updated_at DESC`).all() as AgentSession[];
  const eligible=rows.filter(row=>{
    const owner=row.created_by_user_id!;
    return isAdmin(owner)&&userHasPermission(owner,'agent_api','write')&&
      userCanUseSessionTool(owner,row.id!,'codex','session','write')&&canControlEnvironment(sessionEnvironmentId(row),owner,'codex');
  });
  syncStandbySources(new Set(eligible.map(row=>(row.native_session_id??row.codex_session_id)!)),onGap);
  const projects=new Set(eligible.map(row=>row.project_id).filter((id):id is string=>!!id));
  async function warmProjects(){
    if(!previousProjects.size&&projects.size)await warmSharedIndex({scope:'platform'});
    for(const projectId of projects){
      if(signal.aborted)return;
      if(!previousProjects.has(projectId))await warmSharedIndex({scope:'project',projectId});
    }
    previousProjects.clear();
    for(const id of projects)previousProjects.add(id);
  }
  const work=eligible.values();
  async function fill(){
    for(const session of work){
      if(signal.aborted)return;
      try{
        await codexAdapter.lifecycle.warmFresh!(sessionAgentContext(session,{actorUserId:session.created_by_user_id!}),'input');
      }catch{forgetFreshCodexConversation((session.native_session_id??session.codex_session_id)!);}
    }
  }
  await Promise.all([fill(),fill(),warmProjects()]);
  return {...standbyCoverage(),missing:standbyGaps()};
}

export function startStandbys(maintain:(signal:AbortSignal)=>Promise<void>){
  let maintaining=false,nextMaintenance=0;
  const controller=new AbortController();
  let current:Promise<void>|undefined,again=false;
  let timer:NodeJS.Timeout;
  let last='';
  const projects=new Set<string>();
  let nextRepair=0;
  function repair(){
    // Coalesce a daemon restart across all subscriptions and bound reconnect churn.
    if(performance.now()<nextRepair)return;
    nextRepair=performance.now()+5_000;
    schedule(250);
  }
  function schedule(delay:number){
    if(controller.signal.aborted)return;
    if(current){again=true;return;}
    clearTimeout(timer);
    timer=setTimeout(()=>{
      // Share the existing maintenance tick. Slow CLI handshakes must not
      // delay native recovery or its shutdown. Each adapter owns cancellation.
      if(!maintaining && performance.now()>=nextMaintenance){
        maintaining=true;
        nextMaintenance=performance.now()+60_000;
        void maintain(controller.signal).catch(()=>console.warn('Automatic switch preparation failed'))
          .finally(()=>{maintaining=false;});
      }
      current=reconcileStandbys(controller.signal,projects,repair).then(coverage=>{
        const key=JSON.stringify(coverage);
        if(last!==key&&!controller.signal.aborted)console.info('[Codex standby]',coverage);
        last=key;
      }).catch(()=>{console.warn('Codex standby reconciliation failed');}).finally(()=>{
        current=undefined;
        schedule(again?250:60_000);
        again=false;
      });
    },delay).unref();
  }
  const refreshes=new Set<Promise<void>>();
  const stop=subscribe(event=>{
    if(event.type==='knowledge.published'&&event.data){
      const {scope,project_id}=JSON.parse(event.data);
      if(scope!=='platform'&&(scope!=='project'||!project_id))return;
      const refresh=warmSharedIndex(scope==='platform'?{scope}:{scope,projectId:project_id});
      refreshes.add(refresh);
      void refresh.finally(()=>refreshes.delete(refresh));
      return;
    }
    if(['session_start','session_end','session_exit','session_killed','conversation_new','session.lifecycle'].includes(event.type))schedule(250);
  });
  schedule(500);
  return async()=>{controller.abort();stop();clearTimeout(timer);await current;await Promise.all(refreshes);};
}

import { claimPrivateKnowledgeTab, isPrivateKnowledge, isProjectKnowledge } from '../shared-knowledge.js';
import {watchCompaction} from './compaction-handoff.js';
import {agentForSession} from './index.js';
import {sessionAgentContext,sessionAgentHost} from './session.js';
import {getDb} from '../../db/index.js';
import {broadcastEphemeral,subscribe} from '../event-store.js';
import {privateKnowledgeAllowedForTab} from '../platform-ai/channel-tabs.js';
import {agentDocsAllowed} from '../agent-docs.js';
import {canUseSessionEnvironment} from './environment-access.js';
import type {AgentSession,AgentConnection} from './types.js';
import type {AgentStreamFrame} from './events.js';
import { PendingKnowledgeNotices, type KnowledgeNotice } from '../../shared/knowledge-notice.js';
type Host={agentId:string;nativeId:string;stop:AgentConnection;compaction?:ReturnType<typeof watchCompaction>};
const hosts=new Map<string,Host>();
export function expectCompactionInput(id:string,nativeId:string) {
 const host=hosts.get(id);
 if(host?.nativeId===nativeId)return host.compaction?.beforeSend();
}
export function isManagedAgentActive(id:string){return hosts.has(id);}

function subscribeKnowledgeUpdates(session: AgentSession & { id: string }, nativeId: string) {
  const adapter = agentForSession(session);
  const notify = adapter.launch.notifyPlatformKnowledge;
  if (!notify) return;
  let ready = adapter.launch.knowledgeDelivery !== 'idle';
  let stopped = false, refreshing = false;
  const pending = new PendingKnowledgeNotices();
  function current() {
    const row = getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(session.id) as AgentSession | undefined;
    if (row && (row.native_session_id ?? adapter.identity.read(row)) === nativeId && row.project_id === session.project_id
      && (row.agent_environment_id ?? null) === (session.agent_environment_id ?? null) && row.created_by_user_id === session.created_by_user_id
      && agentForSession(row) === adapter && agentDocsAllowed(row) && canUseSessionEnvironment(row, row.created_by_user_id!)) return row;
  }
  async function flush() {
    try {
      while (!stopped && ready) {
        const batch = pending.snapshot();
        if (!batch.changes.length && !batch.omitted) break;
        pending.acknowledge(batch);
        const row = current();
        if (!row) continue;
        const privateChanges = batch.changes.some(change => isPrivateKnowledge(change.scope) || change.scope === 'personal');
        if (privateChanges && (!privateKnowledgeAllowedForTab(row) || !claimPrivateKnowledgeTab(session.id, row.created_by_user_id!))) {
          batch.changes = batch.changes.filter(change => !isPrivateKnowledge(change.scope) && change.scope !== 'personal');
          delete batch.omitted;
        }
        if (batch.changes.length || batch.omitted) {
          const context = sessionAgentContext(row);
          try { await notify!(context, batch); }
          catch { await adapter.launch.invalidatePlatformKnowledge?.(context).catch(() => {}); }
        }
      }
    } finally { refreshing = false; }
  }
  function schedule() {
    if (!ready || stopped || refreshing) return;
    refreshing = true;
    queueMicrotask(() => void flush().catch(() => {}));
  }
  const unsubscribe = subscribe(event => {
    if (event.type !== 'knowledge.published' || !event.data) return;
    const { scope, project_id, user_id, kind, id, title, revision, operation, owner_id, entry_scope, merged_sources } = JSON.parse(event.data) as KnowledgeNotice & {
      project_id?: string; user_id?: string; entry_scope?: KnowledgeNotice['scope']; merged_sources?: { item_id: string; revision: number }[];
    };
    if (!id || !kind || !operation || (isProjectKnowledge(scope) && project_id !== session.project_id)) return;
    if (isPrivateKnowledge(scope) && (!user_id || user_id !== session.created_by_user_id)) return;
    const changes: KnowledgeNotice[] = [{ scope: entry_scope ?? scope, kind, id, title, revision, operation, owner_id }];
    for (const source of merged_sources ?? []) changes.push({ scope, kind, id: source.item_id, operation: 'archive', revision: source.revision + 1, owner_id });
    pending.add({ changes });
    schedule();
  });
  return {
    observe(frame: AgentStreamFrame) {
      if (adapter.launch.knowledgeDelivery !== 'idle') return;
      const state = frame.type === 'snapshot' ? frame : frame.type === 'patch' ? frame.state : undefined;
      if (frame.type === 'unavailable') ready = false;
      if (!state) return;
      const idle = !state.busy && state.stage === 'idle';
      if (idle === ready) return;
      ready = idle;
      if (ready) schedule();
    },
    stop() {
      stopped = true;
      unsubscribe();
      void adapter.launch.invalidatePlatformKnowledge?.(sessionAgentContext(session, { nativeId })).catch(() => {});
    },
  };
}
/** Keep one state-only lease while the managed runtime is active. The shared
 * stream hub owns connection fan-out and replay for browsers and monitors. */
export function attachManagedAgent(session:AgentSession&{id:string}):void {
 const adapter=agentForSession(session),context=sessionAgentContext(session);
 if(sessionAgentHost(session,adapter)!=='managed'||!context.nativeId)throw Error('Agent service identity is unavailable');
 const current=hosts.get(session.id);if(current?.nativeId===context.nativeId&&current.agentId===adapter.descriptor.id)return;
 detachManagedAgent(session.id);
 let closed=false,reading=false,again=false,timer:ReturnType<typeof setTimeout>|undefined,last='',scheduled='';
 async function publish(){timer=undefined;if(closed)return;if(reading){again=true;return;}reading=true;
  try{const runtime=await adapter.runtime.read(context);if(closed)return;const {observed_at,...facts}=runtime;const fingerprint=JSON.stringify(facts);if(last===fingerprint)return;last=fingerprint;
   broadcastEphemeral({type:'session.runtime',session_id:session.id,...session.project_id?{project_id:session.project_id}:{},data:{runtime}});
  }catch{/* Native lifecycle events retry without adding a polling loop. */}
  finally{reading=false;if(again&&!closed){again=false;changed();}}
 }
 function changed(){if(!closed&&!timer)timer=setTimeout(()=>void publish(),50);}
 const knowledge=subscribeKnowledgeUpdates(session,context.nativeId);
 const compaction=session.mode==='session'&&session.created_by_user_id&&adapter.lifecycle.prepareCompacted
    ?watchCompaction(session,context.nativeId):undefined;
 function notify(frame:AgentStreamFrame){if(closed)return;
  knowledge?.observe(frame);
  compaction?.observe(frame);
  const fingerprint=frame.type==='snapshot'?JSON.stringify([frame.busy,frame.turn_id,frame.stage,frame.interactions,frame.compaction]):frame.type==='queue'?JSON.stringify(frame.messages.map(message=>message.client_id)):null;
  if(fingerprint!==null&&scheduled!==fingerprint){scheduled=fingerprint;changed();}
 }
 let connection:AgentConnection;
 try{connection=adapter.stream.observe({...context,streamFormat:'state'},notify);}
 catch(error){compaction?.stop();knowledge?.stop();throw error;}
 const stop=Object.assign(()=>{closed=true;clearTimeout(timer);compaction?.stop();knowledge?.stop();connection();},{respond:connection.respond});
 hosts.set(session.id,{agentId:adapter.descriptor.id,nativeId:context.nativeId,stop,compaction});
 try{getDb().prepare("UPDATE sessions SET status='running',pid=NULL,started_at=COALESCE(started_at,datetime('now')),completed_at=NULL,exit_code=NULL,updated_at=datetime('now') WHERE id=?").run(session.id);}catch(error){detachManagedAgent(session.id);throw error;}
 void publish();
}
export function observeAgentConversation(session:AgentSession&{id:string},emit:(frame:AgentStreamFrame)=>void,onFailure?:Parameters<import('./types.js').AgentStreamPort['observe']>[2],format:'incremental'|'snapshot'='snapshot'):AgentConnection{
 const adapter=agentForSession(session);if(sessionAgentHost(session,adapter)==='managed')attachManagedAgent(session);
 return adapter.stream.observe({...sessionAgentContext(session),streamFormat:format},emit,onFailure);
}
export function detachManagedAgent(id:string){const host=hosts.get(id);if(!host)return;hosts.delete(id);host.stop();}
export function detachManagedAgents(){for(const id of hosts.keys())detachManagedAgent(id);}

import { isPrivateKnowledge, isProjectKnowledge } from '../shared-knowledge.js';
import {agentForSession} from './index.js';
import {saveManagedKnowledgeContext,sessionAgentContext,sessionAgentHost,sessionPlatformTools} from './session.js';
import {getDb} from '../../db/index.js';
import {broadcastEphemeral,subscribe} from '../event-store.js';
import {privateKnowledgeAllowedForTab} from '../platform-ai/channel-tabs.js';
import {agentDocsAllowed} from '../agent-docs.js';
import {canUseSessionEnvironment} from './environment-access.js';
import type {AgentSession,AgentConnection} from './types.js';
import type {AgentStreamFrame} from './events.js';
type Host={agentId:string;nativeId:string;stop:AgentConnection};
const hosts=new Map<string,Host>();
export function isManagedAgentActive(id:string){return hosts.has(id);}

function subscribeKnowledgeUpdates(session: AgentSession & { id: string }, nativeId: string) {
  const adapter = agentForSession(session);
  const refresh = adapter.launch.refreshPlatformKnowledge;
  if (!refresh) return () => {};
  let stopped = false, refreshing = false, pending: { text: string; owner?: string } | undefined;
  function current() {
    const row = getDb().prepare('SELECT * FROM sessions WHERE id = ?').get(session.id) as AgentSession | undefined;
    if (row && (row.native_session_id ?? adapter.identity.read(row)) === nativeId && row.project_id === session.project_id
      && (row.agent_environment_id ?? null) === (session.agent_environment_id ?? null) && row.created_by_user_id === session.created_by_user_id
      && agentForSession(row) === adapter && agentDocsAllowed(row) && canUseSessionEnvironment(row, row.created_by_user_id!)) return row;
  }
  async function deliver(update: { text: string; owner?: string }) {
    const row = current();
    if (!row) return;
    if (update.owner && !privateKnowledgeAllowedForTab(row)) return;
    const platform = await sessionPlatformTools(row);
    if (stopped || !current() || !platform.platformToolInstructions) return;
    const context = sessionAgentContext(row, platform);
    await refresh!(context, update.text);
    if (!stopped && current()) saveManagedKnowledgeContext(context, nativeId);
  }
  async function flush() {
    refreshing = true;
    try {
      while (!stopped && pending) {
        const next = pending;
        pending = undefined;
        await deliver(next).catch(() => { /* The next launch or input rebuilds the discovery context. */ });
      }
    } finally { refreshing = false; }
  }
  const unsubscribe = subscribe(event => {
    if (event.type !== 'knowledge.published' || !event.data) return;
    const changed = JSON.parse(event.data) as { scope: string; project_id?: string; user_id?: string };
    if (isProjectKnowledge(changed.scope) && changed.project_id !== session.project_id) return;
    if (isPrivateKnowledge(changed.scope) && (!changed.user_id || changed.user_id !== session.created_by_user_id)) return;
    const facts = event.data.replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
    const text = changed.user_id
      ? 'Refresh your current knowledge catalog before relying on previously read entries.'
      : `Shared knowledge has changed. Refresh any previously read entries before relying on them. Published change metadata: ${facts}`;
    pending = { text, owner: changed.user_id };
    if (!refreshing) void flush();
  });
  return () => { stopped = true; unsubscribe(); };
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
 function notify(frame:AgentStreamFrame){if(closed)return;
  const fingerprint=frame.type==='snapshot'?JSON.stringify([frame.busy,frame.turn_id,frame.stage,frame.interactions,frame.compaction]):frame.type==='queue'?JSON.stringify(frame.messages.map(message=>message.client_id)):null;
  if(fingerprint!==null&&scheduled!==fingerprint){scheduled=fingerprint;changed();}
 }
 const connection=adapter.stream.observe({...context,streamFormat:'state'},notify);
 const stopKnowledge=subscribeKnowledgeUpdates(session,context.nativeId);
 const stop=Object.assign(()=>{closed=true;clearTimeout(timer);stopKnowledge();connection();},{respond:connection.respond});
 hosts.set(session.id,{agentId:adapter.descriptor.id,nativeId:context.nativeId,stop});
 try{getDb().prepare("UPDATE sessions SET status='running',pid=NULL,started_at=COALESCE(started_at,datetime('now')),completed_at=NULL,exit_code=NULL,updated_at=datetime('now') WHERE id=?").run(session.id);}catch(error){detachManagedAgent(session.id);throw error;}
 void publish();
}
export function observeAgentConversation(session:AgentSession&{id:string},emit:(frame:AgentStreamFrame)=>void,onFailure?:Parameters<import('./types.js').AgentStreamPort['observe']>[2],format:'incremental'|'snapshot'='snapshot'):AgentConnection{
 const adapter=agentForSession(session);if(sessionAgentHost(session,adapter)==='managed')attachManagedAgent(session);
 return adapter.stream.observe({...sessionAgentContext(session),streamFormat:format},emit,onFailure);
}
export function detachManagedAgent(id:string){const host=hosts.get(id);if(!host)return;hosts.delete(id);host.stop();}
export function detachManagedAgents(){for(const id of hosts.keys())detachManagedAgent(id);}

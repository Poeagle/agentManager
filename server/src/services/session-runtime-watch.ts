import {agentForSession} from './agents/index.js';
import {sessionAgentContext,readAgentRuntime} from './agents/session.js';
import {nativeConversationId} from './session-identity.js';
import {watchNativeFile} from './agents/file-watch.js';
import type {AgentSession} from './agents/types.js';
import {broadcastEphemeral} from './event-store.js';
type Binding=AgentSession&{id:string;project_id:string|null};
const watches=new Map<string,{key:string;stop:()=>void;latest:()=>Awaited<ReturnType<typeof readAgentRuntime>>|undefined}>();
function bindingKey(session:Binding) {
 return JSON.stringify([agentForSession(session).descriptor.id,nativeConversationId(session),session.agent_environment_id]);
}
export function observedSessionRuntime(session:Binding) {
 const watch=watches.get(session.id);
 return watch?.key===bindingKey(session) ? watch.latest() : undefined;
}
/** Runtime events are independent of rollout creation. A file observer is an
 * optional supplementary source, with recovery limited to observer failures. */
export function watchSessionRuntime(session:Binding):Promise<void>{
 const native=nativeConversationId(session),adapter=agentForSession(session),key=bindingKey(session);
 const previous=watches.get(session.id);if(previous?.key===key)return Promise.resolve();
 previous?.stop();watches.delete(session.id);if(!native)return Promise.resolve();
 for(const [id,entry] of watches)if(watches.size>=256){entry.stop();watches.delete(id);}
 let latest:Awaited<ReturnType<typeof readAgentRuntime>>|undefined;
 const context=sessionAgentContext(session);let closed=false,reading=false,again=false,last='',timer:ReturnType<typeof setTimeout>|undefined;
 function changed(){if(closed)return;again=true;if(!reading&&!timer)timer=setTimeout(()=>void refresh(),50);}
 async function refresh(){timer=undefined;if(closed)return;reading=true;again=false;
  try{const runtime=await readAgentRuntime(session,true);if(closed)return;const {observed_at,...facts}=runtime,fingerprint=JSON.stringify(facts);
   latest=runtime;
   if(last!==fingerprint){last=fingerprint;broadcastEphemeral({type:'session.runtime',session_id:session.id,...session.project_id?{project_id:session.project_id}:{},data:{runtime}});}
  }catch{/* The next native event or recovered file observer retries. */}
  finally{reading=false;if(again)changed();}
 }
 const file=adapter.history.file?watchNativeFile(()=>adapter.history.file!.locate(context),changed):undefined;
 const unsubscribe=adapter.runtime.subscribe(context,()=>{file?.poke();changed();});
 let childrenTimer: ReturnType<typeof setTimeout> | undefined;
 const stopChildren=adapter.nativeChildren?.subscribe(context,()=>{
   if(closed||childrenTimer)return;
   childrenTimer=setTimeout(()=>{
     childrenTimer=undefined;
     if(!closed)broadcastEphemeral({type:'session.native-children',session_id:session.id,project_id:session.project_id??undefined,
       data:{native_id:native,environment_id:session.agent_environment_id??null}});
   },100);
   childrenTimer.unref();
 });
 const stop=()=>{closed=true;clearTimeout(timer);clearTimeout(childrenTimer);file?.stop();unsubscribe();stopChildren?.();};
 watches.set(session.id,{key,stop,latest:()=>latest});changed();return Promise.resolve();
}
export function stopSessionRuntimeWatch(sessionId:string){
 watches.get(sessionId)?.stop();
 watches.delete(sessionId);
}
export function stopSessionRuntimeWatches(){for(const entry of watches.values())entry.stop();watches.clear();}

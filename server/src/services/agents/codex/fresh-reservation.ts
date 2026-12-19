import {createHash} from 'node:crypto';
import {catalogKey} from './controls.js';
import {currentCodexEngine} from './engine-context.js';
import {CodexRpcError,withCodexConnection,type CodexRequest} from './stream.js';

export type StartParams = {cwd:string;model:string;modelProvider?:string;config:{model_reasoning_effort?:string;[key:string]:unknown};[key:string]:unknown};

// A blank, unmaterialized thread can absorb native startup without creating
// history. Never send prompts, inject context or change the live binding here.
type Reservation = {
  id:string;
  fingerprint:string;
  effort?:string;
  release:(used:boolean)=>void;
  expires:number;
};
const reserved=new Map<string,Reservation>();
const preparing=new Map<string,Promise<void>>();
const jobs=new Set<Promise<void>>();
const leases=new Set<Promise<void>>();
const limits={threads:8,parallel:2,lifetime:30*60_000};

async function fingerprint(params:StartParams) {
  // A toolbar selection may make the engine's implicit effort explicit.
  // Only this field can be applied separately, and only after verifying the blank.
  const {model_reasoning_effort,...config}=params.config;
  return createHash('sha256').update(JSON.stringify([await catalogKey(currentCodexEngine()),{...params,config}])).digest('hex');
}

async function blank(request:CodexRequest,id:string,expected:Pick<StartParams,'model'|'modelProvider'|'cwd'>,effort?:string) {
  const {thread}=await request('thread/read',{threadId:id});
  if(thread?.id!==id||thread.status?.type!=='idle'||thread.preview)return false;
  if(thread.model!==expected.model||thread.modelProvider!==expected.modelProvider||
     (thread.cwd!=null&&thread.cwd!==expected.cwd)||(thread.reasoningEffort??undefined)!==effort)return false;
  const queue=await request('thread/queue/list',{threadId:id,limit:1});
  if(!Array.isArray(queue.data)||queue.data.length||queue.nextCursor)return false;
  try {
    // Even a persisted thread with zero turns could have been adopted or
    // received developer instructions. Only accept the native unsaved state.
    await request('thread/turns/list',{threadId:id,limit:1,itemsView:'notLoaded'});
    return false;
  } catch(error) {
    return error instanceof CodexRpcError && error.nativeMessage.startsWith(`thread ${id} is not materialized yet`);
  }
}

export function forgetFreshCodexConversation(threadId:string) {
  reserved.get(threadId)?.release(false);
  reserved.delete(threadId);
  preparing.delete(threadId);
}

export async function closeFreshCodexConversations(){
  const pending=[...jobs];
  preparing.clear();
  for(const key of reserved.keys())forgetFreshCodexConversation(key);
  await Promise.allSettled(pending);
  await Promise.allSettled([...leases]);
}

// Keep a subscription only on the empty target, never on the active source.
// The engine can reclaim an unsubscribed blank thread before the next turn.
function hold(threadId:string,params:StartParams,current:()=>boolean):Promise<void> {
  return new Promise<void>(ready=>{
    const lease=withCodexConnection(async(request,{closed})=>{
      const key=await fingerprint(params);
      if(!current())return;
      const {thread}=await request('thread/start',params);
      const id=thread?.id;
      if(typeof id!=='string'||!/^[a-f0-9-]{36}$/i.test(id)||id===threadId)return;
      let release!:(used:boolean)=>void;
      const released=new Promise<boolean>(resolve=>{release=resolve;});
      const effort=params.config.model_reasoning_effort;
      const slot={id,release,fingerprint:key,effort,expires:Date.now()+limits.lifetime};
      const timer=setTimeout(()=>{if(reserved.get(threadId)===slot)forgetFreshCodexConversation(threadId);},limits.lifetime);
      timer.unref();
      try {
        if(current()){
          if(reserved.size>=limits.threads)forgetFreshCodexConversation(reserved.keys().next().value!);
          reserved.set(threadId,slot);
          ready();
          const used=await Promise.race([released,closed.then(()=>true)]);
          if(used)return;
        }
        if(await blank(request,id,params,effort))await request('thread/delete',{threadId:id});
      } finally {
        clearTimeout(timer);
        if(reserved.get(threadId)===slot)reserved.delete(threadId);
      }
    }).catch(()=>{ /* Dropping the subscription also permits native reclamation. */ })
      .finally(()=>{leases.delete(lease);ready();});
    leases.add(lease);
  });
}

export function reserveFresh(threadId:string,stillCurrent:()=>boolean,
  plan:(create:(request:CodexRequest,params:StartParams)=>Promise<void>)=>Promise<void>) {
  const pending=preparing.get(threadId);
  if(pending)return pending;
  if(reserved.has(threadId)||jobs.size>=limits.parallel||leases.size>=limits.threads+limits.parallel)return Promise.resolve();
  const job:Promise<void>=plan((_,params)=>hold(threadId,params,()=>preparing.get(threadId)===job&&stillCurrent()))
    .catch(()=>{}).finally(()=>{
      jobs.delete(job);
      if(preparing.get(threadId)===job)preparing.delete(threadId);
    });
  jobs.add(job);
  preparing.set(threadId,job);
  return job;
}

export async function takeFresh(threadId:string,request:CodexRequest,params:StartParams) {
  const slot=reserved.get(threadId);
  if(!slot)return;
  reserved.delete(threadId);
  try {
    const effort=params.config.model_reasoning_effort;
    if(slot.expires>Date.now()&&slot.fingerprint===await fingerprint(params)&&
      (!slot.effort||slot.effort===effort)&&await blank(request,slot.id,params,slot.effort)){
      if(!slot.effort&&effort){
        await request('thread/settings/update',{threadId:slot.id,model:params.model,effort});
        if(!await blank(request,slot.id,params,effort))throw Error('未确认新会话推理强度');
      }
      slot.release(true);
      return slot.id;
    }
  } catch { /* Revalidate on the foreground connection before claiming a thread. */ }
  slot.release(false);
}

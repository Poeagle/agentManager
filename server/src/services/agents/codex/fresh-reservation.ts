import {createHash} from 'node:crypto';
import {catalogKey} from './controls.js';
import {currentCodexEngine,runInCodexEngine} from './engine-context.js';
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
  claiming?:boolean;
};
// Additional blanks are only for rapid consecutive switches in recently
// active tabs. Never lend a thread to another source or account.
const reserved=new Map<string,Reservation>();
const followUps=new Map<string,Reservation>();
const limits={threads:16,followUps:2,parallel:2,queued:16,lifetime:30*60_000};
type Plan=(create:(request:CodexRequest,params:StartParams)=>Promise<void>)=>Promise<void>;
type Job={
  run:()=>Promise<void>;
  burst:boolean;
  done:Promise<void>;
  finish:()=>void;
  starting?:{key:string;ready:Promise<void>};
  fillSpare?:()=>void;
};
const queued=new Map<string,Job>();
const preparing=new Map<string,Job>();
const jobs=new Set<Promise<void>>();
let parallelExtras=0;
const leases=new Set<Promise<void>>();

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

function remove(pool:Map<string,Reservation>,source:string) {
  const slot=pool.get(source);
  pool.delete(source);
  slot?.release(false);
}
function touch(pool:Map<string,Reservation>,source:string) {
  const slot=pool.get(source);
  if(!slot)return;
  if(slot.expires<=Date.now()){remove(pool,source);return;}
  slot.expires=Date.now()+limits.lifetime;
  pool.delete(source);
  pool.set(source,slot);
  return slot;
}
function cancelJob(source:string){
  queued.get(source)?.finish();
  queued.delete(source);
  preparing.delete(source);
}
export function forgetFreshCodexConversation(threadId:string) {
  cancelJob(threadId);
  remove(reserved,threadId);
  remove(followUps,threadId);
}

export async function closeFreshCodexConversations(){
  for(const key of queued.keys())cancelJob(key);
  preparing.clear();
  for(const key of reserved.keys())forgetFreshCodexConversation(key);
  for(const key of followUps.keys())remove(followUps,key);
  await Promise.allSettled([...jobs]);
  await Promise.allSettled([...leases]);
}

// A subscription prevents the engine reclaiming an unmaterialized blank.
// Its owner can change exactly once, when the preceding blank is taken.
function hold(source:string,params:StartParams,current:()=>boolean,job:Job):Promise<void> {
  let ready!:()=>void;
  const available=new Promise<void>(resolve=>{ready=resolve;});
  const lease=withCodexConnection(async(request,{closed})=>{
    const key=await fingerprint(params);
    if(!current()||reserved.get(source)?.claiming)return;
    if(!reserved.has(source)){
      const started=job.starting;
      job.starting={key,ready:started?Promise.race([started.ready,available]):available};
    }
    const {thread}=await request('thread/start',params);
    const id=thread?.id;
    if(typeof id!=='string'||!/^[a-f0-9-]{36}$/i.test(id)||id===source||id===reserved.get(source)?.id)return;
    let release!:(used:boolean)=>void;
    const released=new Promise<boolean>(resolve=>{release=resolve;});
    const effort=params.config.model_reasoning_effort;
    const slot={id,release,fingerprint:key,effort,expires:Date.now()+limits.lifetime};
    let timer:ReturnType<typeof setTimeout>|undefined;
    const expire=()=>{
      const remaining=slot.expires-Date.now();
      if(remaining>0){timer=setTimeout(expire,remaining);timer.unref();}
      else release(false);
    };
    try {
      const extra=reserved.has(source);
      if(current()&&(!extra||reserved.get(source)?.fingerprint===key)){
        const pool=extra?followUps:reserved;
        if(pool.size>=(extra?limits.followUps:limits.threads)){
          const oldest=[...pool].find(([,item])=>!item.claiming)?.[0];
          if(!oldest)return;
          if(extra)remove(pool,oldest);
          else forgetFreshCodexConversation(oldest);
        }
        pool.set(source,slot);
        expire();
        ready();
        if(await Promise.race([released,closed.then(()=>true)]))return;
      }
      if(await blank(request,id,params,effort))await request('thread/delete',{threadId:id});
    } finally {
      clearTimeout(timer);
      for(const [owner,item] of reserved)if(item===slot){
        reserved.delete(owner);
        remove(followUps,owner);
      }
      if(followUps.get(source)===slot)followUps.delete(source);
    }
  }).catch(()=>{ /* Disconnection also permits native reclamation. */ })
    .finally(()=>{leases.delete(lease);ready();drain();});
  leases.add(lease);
  return available;
}

// Keep only the most recent requests during bursts. A queued job restores
// its own engine scope instead of inheriting the previous job's account.
function drain(){
  while(queued.size&&jobs.size+parallelExtras<limits.parallel&&leases.size<limits.threads+limits.followUps+limits.parallel){
    // Prefer recent foreground activity over speculative work from past sends.
    const [source,job]=[...queued].reverse().find(([,item])=>item.burst)??queued.entries().next().value!;
    queued.delete(source);
    preparing.set(source,job);
    const work=job.run().catch(()=>{}).finally(()=>{
      if(preparing.get(source)===job)preparing.delete(source);
      jobs.delete(work);
      job.finish();
      drain();
    });
    jobs.add(work);
  }
  if(!queued.size&&jobs.size===1&&!parallelExtras){
    for(const pending of preparing.values())pending.fillSpare?.();
  }
}

export function reserveFresh(threadId:string,stillCurrent:()=>boolean,plan:Plan,burst=false) {
  const existing=touch(reserved,threadId);
  if(existing&&(!burst||touch(followUps,threadId)))return Promise.resolve();
  const pending=preparing.get(threadId)??queued.get(threadId);
  if(pending){
    pending.burst ||= burst;
    if(queued.delete(threadId))queued.set(threadId,pending);
    return pending.done;
  }
  if(queued.size>=limits.queued)cancelJob(queued.keys().next().value!);
  const engine=currentCodexEngine();
  let finish!:()=>void;
  const done=new Promise<void>(resolve=>{finish=resolve;});
  const current=()=>preparing.get(threadId)===job&&stillCurrent();
  const job:Job={done,finish,burst,run:async()=>{
    if(!current())return;
    await runInCodexEngine(engine,()=>plan(async(_,params)=>{
      if(!current())return;
      const start=()=>hold(threadId,params,current,job);
      if(!reserved.has(threadId)){
        // A stale launch from a previous setting can occupy one lane. Start
        // the spare as soon as that lane returns, on this job's own engine.
        const target=currentCodexEngine();
        const primary=start();
        let spare:Promise<void>|undefined;
        job.fillSpare=()=>{
          if(!job.burst||spare||queued.size||jobs.size+parallelExtras>=limits.parallel||
             leases.size>=limits.threads+limits.followUps+limits.parallel)return;
          parallelExtras++;
          spare=runInCodexEngine(target,start).finally(()=>{parallelExtras--;drain();});
        };
        job.fillSpare();
        await primary;
        job.fillSpare=undefined;
        if(spare){await spare;return;}
      }
      if(job.burst&&current()&&!queued.size&&reserved.has(threadId)&&!followUps.has(threadId)&&
          leases.size<limits.threads+limits.followUps+limits.parallel)await start();
    }));
  }};
  queued.set(threadId,job);
  drain();
  return done;
}

export async function takeFresh(threadId:string,request:CodexRequest,params:StartParams) {
  const starting=preparing.get(threadId)?.starting;
  // Join an already dispatched matching launch. Never wait for the backlog
  // or a speculative model lookup before starting a foreground operation.
  if(!reserved.has(threadId)&&starting&&starting.key===await fingerprint(params))await starting.ready;
  const slot=reserved.get(threadId);
  if(!slot){forgetFreshCodexConversation(threadId);return;}
  if(slot.claiming)return;
  // Keep the source visible until validation finishes so a simultaneous
  // second completion can still register its own independent blank.
  slot.claiming=true;
  try {
    const effort=params.config.model_reasoning_effort;
    if(slot.expires>Date.now()&&slot.fingerprint===await fingerprint(params)&&
      (!slot.effort||slot.effort===effort)&&await blank(request,slot.id,params,slot.effort)){
      if(!slot.effort&&effort){
        await request('thread/settings/update',{threadId:slot.id,model:params.model,effort});
        if(!await blank(request,slot.id,params,effort))throw Error('未确认新会话推理强度');
      }
      if(reserved.get(threadId)!==slot)return;
      cancelJob(threadId);
      reserved.delete(threadId);
      const next=followUps.get(threadId);
      if(next&&next.fingerprint===slot.fingerprint&&next.expires>Date.now()&&
          !reserved.has(slot.id)&&reserved.size<limits.threads){
        followUps.delete(threadId);
        reserved.set(slot.id,next);
      }else remove(followUps,threadId);
      slot.release(true);
      return slot.id;
    }
  } catch { /* The normal launch path retains the original binding. */ }
  if(reserved.get(threadId)===slot)forgetFreshCodexConversation(threadId);
}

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
  checkedAt:number;
  claiming?:boolean;
  request:CodexRequest;
  probe?:{started:number; pending:Promise<boolean>};
};
// Additional blanks are only for rapid consecutive switches in recently
// active tabs. Never lend a thread to another source or account.
const reserved=new Map<string,Reservation>();
const followUps=new Map<string,Reservation>();
const limits={threads:16,followUps:2,parallel:2,queued:16,lifetime:30*60_000};
let managed=new Set<string>();
let onGap:(()=>void)|undefined;
// Keep only the last attempted stage for managed sources. Diagnostics
// expose aggregate counts, never thread IDs or engine error text.
type Stage = 'source'|'recovery'|'settings'|'model'|'start'|'validation';
const stages=new Map<string,Stage>();
export function standbyStage(id:string,stage:Stage){
  if(managed.has(id))stages.set(id,stage);
}
export function standbyGaps(){
  const missing:Record<string,number>={};
  for(const id of managed){
    const slot=reserved.get(id);
    if(slot&&!slot.claiming&&slot.expires>Date.now())continue;
    const key=stages.get(id)??'binding';
    missing[key]=(missing[key]??0)+1;
  }
  return missing;
}
const capacity=()=>Math.max(limits.threads,managed.size);
const leaseLimit=()=>capacity()+limits.followUps+limits.parallel;

// A live managed binding owns its slot. The LRU only applies to unregistered
// requests arriving between reconciliations, never to another live agent.
export function syncStandbySources(sources:Set<string>,notifyGap?:()=>void){
  onGap=notifyGap;
  for(const id of managed)if(!sources.has(id))forgetFreshCodexConversation(id);
  managed=sources;
}
export function hasDedicatedStandbySource(source:string){return managed.has(source);}
export function standbyCoverage(){
  const now=Date.now();
  let ready=0;
  for(const source of managed){
    const slot=reserved.get(source);
    if(slot&&!slot.claiming&&slot.expires>now)ready++;
  }
  return {target:managed.size,ready};
}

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

export async function unmaterialized(request:CodexRequest,id:string) {
  try {
    await request('thread/turns/list',{threadId:id,limit:1,itemsView:'notLoaded'});
    return false;
  } catch(error) {
    return error instanceof CodexRpcError && error.nativeMessage.startsWith(`thread ${id} is not materialized yet`);
  }
}

// The reservation owns a live connection to its original engine. Join only
// an outstanding read on that exact slot. Never cache a completed verdict.
export function probeFresh(threadId:string) {
  const slot=reserved.get(threadId);
  if(!slot || slot.claiming || slot.expires<=Date.now())return;
  if(slot.probe)return slot.probe.pending;
  const pending=unmaterialized(slot.request,slot.id).finally(()=>{
    if(slot.probe?.pending===pending)delete slot.probe;
  });
  slot.probe={started:performance.now(),pending};
  return pending;
}

export async function blank(request:CodexRequest,id:string,expected:Pick<StartParams,'model'|'modelProvider'|'cwd'>,effort?:string,probe?:Promise<boolean>) {
  // All three probes are read-only. Require all of them before adoption.
  const [{thread},queue,unsaved]=await Promise.all([
    request('thread/read',{threadId:id}),
    request('thread/queue/list',{threadId:id,limit:1}),
    probe ?? unmaterialized(request,id),
  ]);
  return unsaved&&thread?.id===id&&thread.status?.type==='idle'&&!thread.preview&&
    thread.model===expected.model&&thread.modelProvider===expected.modelProvider&&
    (thread.cwd==null||thread.cwd===expected.cwd)&&(thread.reasoningEffort??undefined)===effort&&
    Array.isArray(queue.data)&&!queue.data.length&&!queue.nextCursor;
}

function remove(pool:Map<string,Reservation>,source:string) {
  const slot=pool.get(source);
  pool.delete(source);
  slot?.release(false);
}
function promoteSpare(source:string){
  const spare=touch(followUps,source);
  if(!spare)return false;
  followUps.delete(source);
  spare.expires=Date.now()+limits.lifetime;
  reserved.set(source,spare);
  return true;
}
function touch(pool:Map<string,Reservation>,source:string) {
  const slot=pool.get(source);
  if(!slot)return;
  if(slot.expires<=Date.now()){remove(pool,source);return;}
  slot.expires=Date.now()+(pool===followUps?60_000:limits.lifetime);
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
  stages.delete(threadId);
  cancelJob(threadId);
  remove(reserved,threadId);
  remove(followUps,threadId);
}

export async function closeFreshCodexConversations(){
  onGap=undefined;
  managed.clear();
  stages.clear();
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
    standbyStage(source,'start');
    const {thread}=await request('thread/start',params);
    const id=thread?.id;
    if(typeof id!=='string'||!/^[a-f0-9-]{36}$/i.test(id)||id===source||id===reserved.get(source)?.id)return;
    let release!:(used:boolean)=>void;
    const released=new Promise<boolean>(resolve=>{release=resolve;});
    const effort=params.config.model_reasoning_effort;
    const slot:Reservation={id,release,request,fingerprint:key,effort,checkedAt:Date.now(),expires:Date.now()+limits.lifetime};
    let timer:ReturnType<typeof setTimeout>|undefined;
    const expire=()=>{
      const remaining=slot.expires-Date.now();
      if(remaining>0){timer=setTimeout(expire,remaining);timer.unref();}
      else release(false);
    };
    try {
      // A started thread is not ready until we can prove it is idle and empty.
      standbyStage(source,'validation');
      if(managed.has(source)&&!await blank(request,id,params,effort))return;
      const extra=reserved.has(source);
      if(current()&&(!extra||reserved.get(source)?.fingerprint===key)){
        const pool=extra?followUps:reserved;
        if(extra)slot.expires=Date.now()+60_000;
        if(pool.size>=(extra?limits.followUps:capacity())){
          const oldest=[...pool].find(([owner,item])=>!item.claiming&&(extra||!managed.has(owner)))?.[0];
          if(!oldest)return;
          if(extra)remove(pool,oldest);
          else forgetFreshCodexConversation(oldest);
        }
        stages.delete(source);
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
        if(!promoteSpare(owner)&&managed.has(owner))onGap?.();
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
  while(queued.size&&jobs.size+parallelExtras<limits.parallel&&leases.size<leaseLimit()){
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
  const check=existing&&managed.has(threadId)&&Date.now()-existing.checkedAt>=30_000;
  if(existing&&!check&&(!burst||touch(followUps,threadId)))return Promise.resolve();
  const pending=preparing.get(threadId)??queued.get(threadId);
  if(pending){
    pending.burst ||= burst;
    if(queued.delete(threadId))queued.set(threadId,pending);
    return pending.done;
  }
  if(queued.size>=Math.max(limits.queued,managed.size)){
    const oldest=[...queued.keys()].find(id=>!managed.has(id));
    if(!oldest)return Promise.resolve();
    cancelJob(oldest);
  }
  const engine=currentCodexEngine();
  let finish!:()=>void;
  const done=new Promise<void>(resolve=>{finish=resolve;});
  const current=()=>preparing.get(threadId)===job&&stillCurrent();
  const job:Job={done,finish,burst,run:async()=>{
    if(!current())return;
    standbyStage(threadId,'source');
    await runInCodexEngine(engine,()=>plan(async(_,params)=>{
      if(!current())return;
      if(check&&reserved.get(threadId)===existing&&!existing.claiming){
        const matches=existing.fingerprint===await fingerprint(params)&&
          existing.effort===params.config.model_reasoning_effort;
        const healthy=matches&&await blank(existing.request,existing.id,params,existing.effort).catch(()=>false);
        // A concurrent claim or settings change owns the slot from here on.
        if(!current()||reserved.get(threadId)!==existing||existing.claiming)return;
        if(healthy){
          existing.checkedAt=Date.now();
          stages.delete(threadId);
        }else{
          remove(reserved,threadId);
          remove(followUps,threadId);
        }
      }
      const start=()=>hold(threadId,params,current,job);
      if(!reserved.has(threadId)){
        // A stale launch from a previous setting can occupy one lane. Start
        // the spare as soon as that lane returns, on this job's own engine.
        const target=currentCodexEngine();
        const primary=start();
        let spare:Promise<void>|undefined;
        job.fillSpare=()=>{
          if(!job.burst||spare||queued.size||jobs.size+parallelExtras>=limits.parallel||
             leases.size>=leaseLimit())return;
          parallelExtras++;
          spare=runInCodexEngine(target,start).finally(()=>{parallelExtras--;drain();});
        };
        job.fillSpare();
        await primary;
        job.fillSpare=undefined;
        if(spare){await spare;return;}
      }
      if(job.burst&&current()&&!queued.size&&reserved.has(threadId)&&!followUps.has(threadId)&&
          leases.size<leaseLimit())await start();
    }));
  }};
  queued.set(threadId,job);
  drain();
  return done;
}

// Join before reading source settings. A completed probe is never available
// to a later operation. Only this exact live slot may use the in-flight read.
export function joinFreshProbe(threadId:string) {
  const slot=reserved.get(threadId),probe=slot?.probe;
  if(!slot||slot.claiming||!probe)return;
  return (current:Reservation)=>current===slot&&performance.now()-probe.started<50
    ?probe:undefined;
}

export async function takeFresh(threadId:string,request:CodexRequest,params:StartParams,
  timing?:{probeLeadMs:number;turnsMs:number},joined?:ReturnType<typeof joinFreshProbe>):Promise<string|undefined> {
  const starting=preparing.get(threadId)?.starting;
  // Join an already dispatched matching launch. Never wait for the backlog
  // or a speculative model lookup before starting a foreground operation.
  if(!reserved.has(threadId)&&starting&&starting.key===await fingerprint(params)){
    // A hung speculative launch must not consume the entire native RPC timeout.
    let timer:NodeJS.Timeout|undefined;
    try{
      await Promise.race([starting.ready,new Promise<void>(resolve=>{timer=setTimeout(resolve,250);})]);
    }finally{clearTimeout(timer);}
  }
  const slot=reserved.get(threadId);
  if(!slot){forgetFreshCodexConversation(threadId);return;}
  if(slot.claiming)return;
  // Keep the source visible until validation finishes so a simultaneous
  // second completion can still register its own independent blank.
  slot.claiming=true;
  try {
    const effort=params.config.model_reasoning_effort;
    const matches=slot.expires>Date.now() && slot.fingerprint===await fingerprint(params) &&
      (!slot.effort||slot.effort===effort);
    const early=slot.probe??joined?.(slot);
    const start=performance.now();
    const probe=early && start-early.started<250 ? early.pending.then(value=>{
      if(timing){
        timing.probeLeadMs=Math.round(start-early.started);
        timing.turnsMs+=Math.round(performance.now()-start);
      }
      return value;
    }) : undefined;
    if(matches&&await blank(request,slot.id,params,slot.effort,probe)){
      if(!slot.effort&&effort){
        await request('thread/settings/update',{threadId:slot.id,model:params.model,effort});
        if(!await blank(request,slot.id,params,effort))throw Error('未确认新会话推理强度');
      }
      if(reserved.get(threadId)!==slot)return;
      if(slot.expires<=Date.now()){forgetFreshCodexConversation(threadId);return;}
      cancelJob(threadId);
      reserved.delete(threadId);
      const next=followUps.get(threadId);
      if(next&&next.fingerprint===slot.fingerprint&&next.expires>Date.now()&&
          !reserved.has(slot.id)&&reserved.size<capacity()){
        followUps.delete(threadId);
        next.expires=Date.now()+limits.lifetime;
        reserved.set(slot.id,next);
      }else remove(followUps,threadId);
      slot.release(true);
      return slot.id;
    }
  } catch { /* The normal launch path retains the original binding. */ }
  if(reserved.get(threadId)!==slot)return;
  cancelJob(threadId);
  remove(reserved,threadId);
  if(!promoteSpare(threadId))return;
  // Promotion consumes the only spare. Recheck it against the current plan.
  return takeFresh(threadId,request,params,timing);
}

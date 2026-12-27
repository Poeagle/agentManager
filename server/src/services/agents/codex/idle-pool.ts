import {nanoid} from 'nanoid';
import {createHash} from 'node:crypto';
import type {AgentContext, IdleLaunch, IdleLaunchScope} from '../types.js';

// Creation blanks have a future agent's identity, never an existing agent's
// credential. They cannot be borrowed for a switch, or vice versa.
type Slot = {
  ready: Promise<boolean>;
  claim?: () => IdleLaunch;
  close: () => void;
  expires: number;
};
const slots=new Map<string,Slot>();
const reservedIds=new Set<string>();
const leases=new Set<Promise<void>>();
const lifetime=150_000;
const key=({userId,projectId,path,environment,preference:p}:IdleLaunchScope,index:number)=>
  JSON.stringify([userId,projectId,path,environment,p?.model,p?.provider,p?.effort,p?.service_tier,index]);
// Native maps can arrive in a different order on each config/read. Keep
// arrays ordered and compare all keys without retaining plaintext settings.
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value,(_,item)=>
  item&&typeof item==='object'&&!Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(k=>[k,item[k]])) : item)).digest('hex');

async function hold(scope:IdleLaunchScope,name:string,slot:Slot,signal:(ready:boolean)=>void,release:Promise<void>){
  const [{engineForEnvironment},{runInCodexEngine},{withCodexConnection,persistIdleCodexThread},
    {catalogKey,assertCodexLaunchModel},{blank,unmaterialized},{codexPlatformToolConfig},{agentDocsEnvironment,withStandbyHandshake},
    {userCanUseToolForProject},{canUseEnvironment},{getDb}]=await Promise.all([
    import('./environments.js'),import('./engine-context.js'),import('./stream.js'),
    import('./controls.js'),import('./fresh-reservation.js'),import('./commands.js'),import('../../agent-docs.js'),
    import('../../../auth.js'),import('../environment-access.js'),import('../../../db/index.js')]);
  const {userId,projectId,path,environment,preference}=scope;
  const allowed=()=>userCanUseToolForProject(userId,projectId,'session','codex') &&
    canUseEnvironment('codex',environment,userId) &&
    !!getDb().prepare('SELECT 1 FROM projects WHERE id=? AND path=?').get(projectId,path);
  if(!allowed()||slots.get(name)!==slot)return;
  const engine=await engineForEnvironment(environment);
  const sessionId=nanoid(12);
  const identity={id:sessionId,project_id:projectId,created_by_user_id:userId,cli_type:'codex'};
  const tools=agentDocsEnvironment(identity);
  await withStandbyHandshake(identity,()=>runInCodexEngine(engine,()=>withCodexConnection(async(request,{closed})=>{
    const fingerprint=()=>runInCodexEngine(engine,async()=>{
      const [account,config]=await Promise.all([catalogKey(engine),preference
        ? request('config/read',{}).then(r=>r.config) : assertCodexLaunchModel(request)]);
      return hash([account,config??null]);
    });
    const initial=await fingerprint();
    if(slots.get(name)!==slot||!allowed())return;
    const config={...codexPlatformToolConfig(tools),...preference?{model_reasoning_effort:preference.effort}:{}};
    const result=await request('thread/start',{cwd:path,approvalPolicy:'never',sandbox:'danger-full-access',config,
      ...preference?{model:preference.model,modelProvider:preference.provider,serviceTier:preference.service_tier}:{}});
    const thread=result.thread,id=thread?.id;
    if(typeof id!=='string'||!/^[a-f0-9-]{36}$/i.test(id))return;
    if(reservedIds.has(id)||getDb().prepare('SELECT 1 FROM sessions WHERE native_session_id=? OR codex_session_id=? LIMIT 1').get(id,id))return;
    reservedIds.add(id);
    const expected={cwd:path,model:preference?.model??thread.model??result.model,modelProvider:preference?.provider??thread.modelProvider??result.modelProvider};
    const effort=preference?.effort??thread.reasoningEffort??result.reasoningEffort??undefined;
    const empty=()=>blank(request,id,expected,effort);
    let used=false;
    try{
      if(!await empty()||slots.get(name)!==slot||!allowed())return;
      slot.claim=()=>{
        // Overlap the slow native read with the DB transaction and context
        // assembly. Never reuse an already completed or expired check.
        const start=performance.now();
        let probe:Promise<boolean>|undefined=unmaterialized(request,id).finally(()=>{probe=undefined;});
        const activate=(context:AgentContext)=>runInCodexEngine(engine,async()=>{
          const pending=performance.now()-start<250?probe:undefined;
          const [current,pristine]=await Promise.all([fingerprint(),blank(request,id,expected,effort,pending)]);
          if(used||!pristine||current!==initial||!allowed()||context.session.id!==sessionId||
            context.projectPath!==path||hash(context.platformToolEnvironment??null)!==hash(tools))
            throw Error('预备线程已变化，请重新准备');
          used=true;
          try {
            await persistIdleCodexThread(request,id,undefined,context.platformSkillInstructions,settings=>{
              if(settings.thread?.status?.type!=='idle'||settings.thread.model!==expected.model||
                 settings.thread.modelProvider!==expected.modelProvider||
                 (settings.thread.reasoningEffort??undefined)!==effort||
                 (preference?.service_tier && (settings.serviceTier??'default')!==preference.service_tier))
                throw Error('预备线程还未就绪或设置不一致');
            });
            return {nativeId:id,sessionHost:'managed' as const};
          }catch(error){await request('thread/archive',{threadId:id}).catch(()=>{});throw error;}
        });
        return {sessionId,release:slot.close,activate};
      };
      signal(true);
      await Promise.race([release,closed]);
    }finally{
      try{
        if(!used&&await empty())await request('thread/delete',{threadId:id});
      }finally{reservedIds.delete(id);}
    }
  })));
}

function fill(scope:IdleLaunchScope,index=0,burst=false):Promise<boolean>{
  const name=key(scope,index),existing=slots.get(name);
  if(existing&&existing.expires>Date.now()){
    if(!burst)existing.expires=Date.now()+lifetime;
    return existing.ready;
  }
  existing?.close();
  // Bound speculative starts across projects and account changes.
  if(leases.size>=64||[...slots.values()].filter(s=>!s.claim).length>=3)return Promise.resolve(false);
  let signal!:(ready:boolean)=>void,release!:()=>void;
  const done=new Promise<void>(resolve=>{release=resolve;});
  const slot:Slot={ready:new Promise(resolve=>{signal=resolve;}),expires:Date.now()+(burst?30_000:lifetime),close:()=>{
    if(slots.get(name)===slot)slots.delete(name);
    clearTimeout(timer);
    release();
  }};
  const expire=()=>{
    const remaining=slot.expires-Date.now();
    if(remaining>0)timer=setTimeout(expire,remaining).unref();
    else slot.close();
  };
  let timer=setTimeout(expire,burst?30_000:lifetime).unref();
  slots.set(name,slot);
  const lease=hold(scope,name,slot,signal,done).catch(()=>{}).finally(()=>{
    slot.close();signal(false);leases.delete(lease);
  });
  leases.add(lease);
  return slot.ready;
}

export const idlePool={
  async warm(scope:IdleLaunchScope,count=1){
    if(!Number.isInteger(count)||count<1||count>50)return false;
    // Only explicit batch demand expands this pool beyond the two short
    // burst slots. Three workers keep native startup off the event loop.
    const queue=Array.from({length:count},(_,i)=>i).values();
    let failed=false;
    async function worker(){
      for(const index of queue){
        if(failed)return;
        if(!await fill(scope,index))failed=true;
      }
    }
    await Promise.all(Array.from({length:Math.min(3,count)},worker));
    if(failed)return false;
    for(let i=0;i<count;i++){
      const slot=slots.get(key(scope,i));
      if(!slot?.claim||slot.expires<=Date.now())return false;
    }
    return true;
  },
  claim(scope:IdleLaunchScope){
    for(let i=49;i>=0;i--){
      const name=key(scope,i),slot=slots.get(name);
      if(!slot?.claim||slot.expires<=Date.now())continue;
      slots.delete(name);
      // The foreground only consumes a ready lease. Refill one primary plus
      // a short-lived spare for rapid repeated creations after successful use.
      const lease=slot.claim();
      return {...lease,release(){
        lease.release();
        void fill(scope);
        void fill(scope,1,true);
      }};
    }
  },
};

export async function closeIdlePool(){
  for(const slot of slots.values())slot.close();
  await Promise.allSettled([...leases]);
}

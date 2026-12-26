import type { Worker } from 'node:worker_threads';
import { createServiceWorker } from './service-worker.js';
import { dailyAccess, localDayBounds, readDailyUserUsage, type DailyOptions, type DailySnapshot } from './user-daily-usage.js';
import { dailyQuotaSnapshot, type DailyQuotaSnapshot } from './agents/codex/usage-reports.js';
import { readTabUsage } from './session-tab-usage.js';
import { nativeConversationId } from './session-identity.js';

type Tab = Parameters<typeof readTabUsage>[0];
type Query = {kind:'daily';owner:string;timezone:string;options:DailyOptions;quota:DailyQuotaSnapshot}
  | {kind:'tab';tab:Tab};
type Result = {kind:'daily';data:DailySnapshot;access:string|null} | {kind:'tab';data:ReturnType<typeof readTabUsage>};
export type UsageRequest = {id:number;query:Query};
export type UsageReply = {id:number;result?:Result};
const unavailable=()=>Object.assign(new Error('Usage query temporarily unavailable'),{statusCode:503});

function createReader() {
  let worker:Worker|undefined;
  let sequence=0;
  const pending=new Map<number,{resolve:(value:Result)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout}>();
  const shared=new Map<string,Promise<Result>>();

  function reset(reader:Worker) {
    if(worker!==reader)return;
    worker=undefined;
    for(const request of pending.values()){
      clearTimeout(request.timer);
      request.reject(unavailable());
    }
    pending.clear();
    shared.clear();
  }
  function open(){
    const reader=createServiceWorker(import.meta.url,'usage-query-worker',{},256);
    reader.on('message',({id,result}:UsageReply)=>{
      const request=pending.get(id);
      if(!request)return;
      pending.delete(id);
      clearTimeout(request.timer);
      if(result)request.resolve(result);
      else request.reject(unavailable());
    });
    reader.once('error',error=>{
      console.error('Usage reader failed',error.name);
      reset(reader);
    });
    reader.once('exit',()=>reset(reader));
    reader.unref();
    return reader;
  }
  function run(key:string,query:Query){
    const existing=shared.get(key);
    if(existing)return existing;
    if(pending.size>=32)throw unavailable();
    const reader=worker??=open();
    const id=++sequence;
    const result=new Promise<Result>((resolve,reject)=>{
      const timer=setTimeout(()=>{
        reset(reader);
        void reader.terminate();
      },15000).unref();
      pending.set(id,{resolve,reject,timer});
      try { reader.postMessage({id,query} satisfies UsageRequest); }
      catch { clearTimeout(timer);pending.delete(id);reject(unavailable()); }
    }).finally(()=>{if(shared.get(key)===result)shared.delete(key);});
    shared.set(key,result);
    return result;
  }
  worker=open();
  return {run,async stop(){
    const reader=worker;
    if(reader){
      reset(reader);
      await reader.terminate();
    }
  }};
}

// An account reconciliation must never queue a small agent read behind it.
type Reader=ReturnType<typeof createReader>;
let readers:{daily:Reader;tab:Reader}|undefined;
export function startUsageQueries() {
  if(readers)throw new Error('Usage readers already running');
  const current=readers={daily:createReader(),tab:createReader()};
  return async()=>{
    if(readers===current)readers=undefined;
    await Promise.all([current.daily.stop(),current.tab.stop()]);
  };
}

export async function queryDailyUsage(owner:string,timezone:string,options:DailyOptions) {
  if(!readers)return readDailyUserUsage(owner,timezone,options);
  const now=options.now??Date.now();
  const bounds=localDayBounds(timezone,now);
  const quota=dailyQuotaSnapshot(bounds);
  const key=JSON.stringify(['daily',owner,timezone,options,bounds.start_at,quota.revision]);
  const result=await readers.daily.run(key,{kind:'daily',owner,timezone,options:{...options,now},quota});
  if(result.kind!=='daily')throw unavailable();
  if(!result.access || result.access!==dailyAccess(owner,options))
    throw Object.assign(new Error('Usage access changed'),{statusCode:403});
  return result.data;
}

export function usageBinding(tab:Tab) {
  return JSON.stringify([tab.id,tab.project_id,tab.created_by_user_id,tab.agent_id,tab.cli_type,
    tab.agent_environment_id,nativeConversationId(tab)]);
}

export async function queryTabUsage(session:Tab):Promise<ReturnType<typeof readTabUsage>>{
  if(!readers)return readTabUsage(session);
  const {id,project_id,created_by_user_id,agent_id,cli_type,agent_environment_id,
    native_session_id,codex_session_id,claude_session_id}=session;
  const tab={id,project_id,created_by_user_id,agent_id,cli_type,agent_environment_id,
    native_session_id,codex_session_id,claude_session_id};
  const result=await readers.tab.run(usageBinding(tab),{kind:'tab',tab});
  if(result.kind!=='tab')throw unavailable();
  return result.data;
}

import {accountCycle,type CycleQuery} from './agents/codex/account-cycle.js';
import {usageRateVersion} from './agents/codex/usage-credits.js';
import {agentContext} from './agents/index.js';
import {readTabUsageReport,readSessionListUsage} from './session-statistics.js';
import type {TabUsageReportQuery,UsageReportPage} from './session-usage-report.js';
import {createServiceReader} from './service-reader.js';
import { dailyAccess, localDayBounds, readDailyUserUsage, type DailyOptions, type DailySnapshot } from './user-daily-usage.js';
import { dailyQuotaSnapshot, type DailyQuotaSnapshot } from './agents/codex/usage-reports.js';
import { readTabUsage } from './session-tab-usage.js';
import { sessionReadBinding } from './session-identity.js';

type Tab = Parameters<typeof readTabUsage>[0];
type Query = {kind:'cycle';params:CycleQuery;priceVersion:string}
  | {kind:'daily';owner:string;timezone:string;options:DailyOptions;quota:DailyQuotaSnapshot}
  | {kind:'list';tabs:Tab[]}
  | {kind:'report';tab:Tab;params:TabUsageReportQuery}
  | {kind:'tab';tab:Tab};
type Result = {kind:'cycle';data:ReturnType<typeof accountCycle>}
  | {kind:'list';data:ReturnType<typeof readSessionListUsage>} | {kind:'report';data:UsageReportPage|null}
  | {kind:'daily';data:DailySnapshot;access:string|null} | {kind:'tab';data:ReturnType<typeof readTabUsage>};
export type UsageRequest = {id:number;query:Query};
export type UsageReply = {id:number;result?:Result};
const unavailable=()=>Object.assign(new Error('Usage query temporarily unavailable'),{statusCode:503});

const createReader=(lane:'daily'|'list'|'tab')=>createServiceReader<Query,Result>('usage-query-worker',256,{lane});

// An account reconciliation must never queue a small agent read behind it.
type Reader=ReturnType<typeof createReader>;
let readers:{daily:Reader;tab:Reader;list:Reader}|undefined;
export function startUsageQueries() {
  if(readers)throw new Error('Usage readers already running');
  const current=readers={daily:createReader('daily'),tab:createReader('tab'),list:createReader('list')};
  return async()=>{
    if(readers===current)readers=undefined;
    await Promise.all([current.daily.stop(),current.tab.stop(),current.list.stop()]);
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

export async function queryTabUsage(session:Tab):Promise<ReturnType<typeof readTabUsage>>{
  if(!readers)return readTabUsage(session);
  const tab=tabBinding(session);
  const result=await readers.tab.run(sessionReadBinding(tab),{kind:'tab',tab});
  if(result.kind!=='tab')throw unavailable();
  return result.data;
}

function tabBinding(session:Tab){
  const {id,project_id,created_by_user_id,agent_id,cli_type,agent_environment_id,
    native_session_id,codex_session_id,claude_session_id}=session;
  return {id,project_id,created_by_user_id,agent_id,cli_type,agent_environment_id,
    native_session_id,codex_session_id,claude_session_id};
}

// Reports share the heavy read-only connection, leaving small tab counters independent.
export async function queryUsageReport(session:Tab,params:TabUsageReportQuery){
  if(!readers)return readTabUsageReport(agentContext(session),params);
  const tab=tabBinding(session);
  const key=JSON.stringify(['report',sessionReadBinding(tab),params]);
  const result=await readers.daily.run(key,{kind:'report',tab,params});
  if(result.kind!=='report')throw unavailable();
  return result.data;
}

// Daily reconciliation can occupy every slot for seconds. Keep list reads
// independent and pass only the identifiers required to resolve bindings.
export async function querySessionListUsage(sessions:readonly Tab[]){
  if(!readers||!sessions.length)return readSessionListUsage(sessions);
  const tabs=sessions.map(tabBinding);
  const result=await readers.list.run(JSON.stringify(tabs),{kind:'list',tabs});
  if(result.kind!=='list')throw unavailable();
  return result.data;
}

export async function queryAccountCycle(params:CycleQuery){
  if(!readers)return accountCycle(params);
  const query={kind:'cycle' as const,params,priceVersion:usageRateVersion()};
  const result=await readers.daily.run(JSON.stringify(query),query);
  if(result.kind!=='cycle')throw unavailable();
  return result.data;
}

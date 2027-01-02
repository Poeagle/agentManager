import {agentContext} from './agents/index.js';
import {readTabUsageReport,readSessionListUsage} from './session-statistics.js';
import type {TabUsageReportQuery,UsageReportPage} from './session-usage-report.js';
import {createServiceReader} from './service-reader.js';
import { dailyAccess, localDayBounds, readDailyUserUsage, type DailyOptions, type DailySnapshot } from './user-daily-usage.js';
import {dailyLedger} from './agents/index.js';
type DailyQuotaSnapshot=ReturnType<Awaited<ReturnType<typeof dailyLedger.reports>>['dailyQuotaSnapshot']>;
import { readTabUsage } from './session-tab-usage.js';
import { sessionReadBinding } from './session-identity.js';

type Tab = Parameters<typeof readTabUsage>[0];
import {readInsights} from './request-insights.js';
import type {InsightQuery,InsightReport} from '../shared/request-insights.js';
export type InsightQuota=ReturnType<Awaited<ReturnType<typeof dailyLedger.reports>>['insightQuotaSnapshot']>;
type Query = {kind:'warm';now:number} | {kind:'insights';params:InsightQuery;viewer:string;tab?:Tab;quota?:InsightQuota} | {kind:'daily';owner:string;timezone:string;options:DailyOptions;quota:DailyQuotaSnapshot}
  | {kind:'list';tabs:Tab[]}
  | {kind:'report';tab:Tab;params:TabUsageReportQuery}
  | {kind:'tab';tab:Tab};
type Result = {kind:'warm'} | {kind:'insights';data:InsightReport|string} | {kind:'list';data:ReturnType<typeof readSessionListUsage>} | {kind:'report';data:UsageReportPage|null}
  | {kind:'daily';data:DailySnapshot;access:string|null} | {kind:'tab';data:ReturnType<typeof readTabUsage>};
export type UsageRequest = {id:number;query:Query};
export type UsageReply = {id:number;result?:Result};
const unavailable=()=>Object.assign(new Error('Usage query temporarily unavailable'),{statusCode:503});

const createReader=(lane:'daily'|'list'|'tab')=>createServiceReader<Query,Result>('usage-query-worker',256,{lane});

// An account reconciliation must never queue a small agent read behind it.
type Reader=ReturnType<typeof createReader>;
type Readers={daily:Reader;tab:Reader;list:Reader;analysis?:Reader};
let readers:Readers|undefined;
function analysisReader(current:Readers){
  return current.analysis??=createServiceReader<Query,Result>('usage-query-worker',1536,{lane:'analysis'});
}

// The existing publication event drives refresh, including when an earlier
// interval has been corrected. Heavy reads cannot block daily badge queries.
export function warmInsights(){
  if(!readers)return;
  void Promise.resolve().then(()=>readers && analysisReader(readers).run('warm',{kind:'warm',now:Date.now()}))
    .catch(()=>console.warn('Usage analysis warm-up unavailable'));
}
export function startUsageQueries() {
  if(readers)throw new Error('Usage readers already running');
  const current:Readers=readers={daily:createReader('daily'),tab:createReader('tab'),list:createReader('list')};
  return async()=>{
    if(readers===current)readers=undefined;
    await Promise.all([current.daily.stop(),current.tab.stop(),current.list.stop(),current.analysis?.stop()]);
  };
}

export async function queryDailyUsage(owner:string,timezone:string,options:DailyOptions) {
  if(!readers)return readDailyUserUsage(owner,timezone,options);
  const now=options.now??Date.now();
  const bounds=localDayBounds(timezone,now);
  const quota=(await dailyLedger.reports()).dailyQuotaSnapshot(bounds);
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

export async function queryInsights(params:InsightQuery,viewer:string,session?:Tab){
  const tab=session&&tabBinding(session);
  const quota=params.timeline?undefined:(await dailyLedger.reports()).insightQuotaSnapshot(params.from,params.until);
  if(!readers)return readInsights(params,{viewer,context:tab&&agentContext(tab),quota});
  const query={kind:'insights' as const,params,viewer,tab,quota};
  const result=await analysisReader(readers).run(JSON.stringify(query),query);
  if(result.kind!=='insights')throw unavailable();
  return result.data;
}

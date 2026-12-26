import {superAgentChannelNames,superAgentChannelSql} from './super-agent-usage.js';
import {channelTabs} from './platform-ai/channel-tabs.js';
import {userHasPermission} from './rbac.js';
import {inputEvidence} from './input-evidence.js';
import {nativeUsageRoots} from './native-usage.js';
import { dailyFacts, dayRange } from './daily-usage-facts.js';
import { usageRequestKey } from './agents/codex/usage-storage.js';
import type Database from 'better-sqlite3';
import type { DailyQuotaSnapshot } from './agents/codex/usage-reports.js';
import { findUserById, userProjectIds } from '../auth.js';
import { getDb } from '../db/index.js';
import { broadcastEphemeral } from './event-store.js';
import { agentDescriptors, getAgent } from './agents/registry.js';
import { canUseEnvironment } from './agents/environment-access.js';
import { CREDITS_PER_USD, registerUsageAggregate, type UsageReportMetrics } from './session-usage-report.js';
import { recordedInterval, emptyCounter } from './session-statistics-totals.js';

// A source belongs to its original accepted binding. Older sessions without
// binding events are attributable only when current and retained bindings agree.
export const firstBinding = (column: 'owner_id'|'fact') => `(
  SELECT ${column} FROM session_statistics_events e WHERE e.source=n.source
    AND evidence='platform' AND owner_id IS NOT NULL
    AND json_extract(fact,'$.action') IN ('create','resume') AND json_extract(fact,'$.state')='accepted'
  ORDER BY occurred_at,id LIMIT 1
)`;
const sourceOwner = `COALESCE(${firstBinding('owner_id')},(
  SELECT CASE WHEN MIN(owner)=MAX(owner) THEN MIN(owner) END FROM (
    SELECT created_by_user_id AS owner FROM sessions s WHERE s.agent_id=n.agent
      AND COALESCE(s.agent_environment_id,'native')=n.environment AND s.native_session_id=n.native_id
      AND s.created_by_user_id IS NOT NULL
    UNION ALL
    SELECT owner_id FROM session_tab_usage_sources t WHERE t.source=n.source AND t.owner_id IS NOT NULL
  )
))`;

export const sourceProject = (owner:'@owner'|'b.binding_owner') => `CASE WHEN binding_tab IS NOT NULL THEN COALESCE(
  json_extract(binding, '$.platform_project_id'),
  (SELECT project_id FROM sessions WHERE id=binding_tab AND created_by_user_id=${owner}),
  (SELECT project_id FROM session_tab_usage_sources WHERE tab_id=binding_tab AND source=b.source AND owner_id=${owner})
) ELSE (
  SELECT CASE WHEN MIN(project)=MAX(project) THEN NULLIF(MIN(project),'') END FROM (
    SELECT COALESCE(project_id,'') AS project FROM sessions s WHERE s.agent_id=b.agent
      AND COALESCE(s.agent_environment_id,'native')=b.environment AND s.native_session_id=b.native_id ${owner==='@owner'?'AND s.created_by_user_id=@owner':''}
    UNION ALL
    SELECT COALESCE(project_id,'') FROM session_tab_usage_sources t WHERE t.source=b.source ${owner==='@owner'?'AND t.owner_id=@owner':''}
  )
) END`;

const superProject = 'virtual:superAgent';

// Without a lifecycle event, current and retained identities must agree on
// one tab. Directory names alone cannot establish a private channel binding.
const originalTab = `coalesce(b.binding_tab, (
  SELECT CASE WHEN min(tab)=max(tab) THEN min(tab) END FROM (
    SELECT id tab FROM sessions s WHERE s.agent_id=b.agent
      AND coalesce(s.agent_environment_id,'native')=b.environment AND s.native_session_id=b.native_id
      AND s.created_by_user_id=b.binding_owner
    UNION ALL
    SELECT tab_id FROM session_tab_usage_sources t WHERE t.source=b.source AND t.owner_id=b.binding_owner
  )
))`;

function projectBindings(owner:'@owner'|'b.binding_owner', withTabs=false) {
  return `project_bindings AS MATERIALIZED (
    SELECT b.receipt_source,b.binding_owner,b.agent,b.environment,b.receipt_native_id,
      b.project,${withTabs ? 'b.original_tab,' : ''}CASE WHEN b.project IS NULL AND b.binding_owner=${owner}
        THEN (${superAgentChannelSql(withTabs?'b.original_tab':originalTab,'b.binding_owner')}) END AS channel
    FROM (
      SELECT b.*, ${sourceProject(owner)} project${withTabs ? ', '+originalTab+' original_tab' : ''}
      FROM (SELECT *,binding->>'$.platform_session_id' binding_tab FROM bindings) b
      ${owner==='@owner' ? 'JOIN owned o ON o.source=b.receipt_source' : ''}
    ) b
  )`;
}

const resolvedProject = `CASE WHEN b.channel IS NOT NULL THEN '${superProject}' ELSE b.project END`;

export function localDayBounds(timezone: string, now: number) {
  const format = new Intl.DateTimeFormat('en-CA', {timeZone:timezone, dateStyle:'short'});
  const second = Math.floor(now / 1000);
  const today = format.format(second * 1000);
  const belongsToToday = (time: number) => format.format(time * 1000) === today;
  const findBoundary = (low: number, high: number, lowerIsToday: boolean) => {
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2);
      if (belongsToToday(middle) === lowerIsToday) low = middle;
      else high = middle;
    }
    return new Date(high * 1000).toISOString();
  };
  const margin = 36 * 60 * 60;
  return {start_at:findBoundary(second - margin, second, false), end_at:findBoundary(second, second + margin, true)};
}

const at = "r.at";

const unit = "r.unit";
const amount = "r.amount";
const reference = `${unit}='USD' AND r.basis='public_usd_reference'`;
const creditReceipt = `${unit}='credits' OR (${reference})`;
const receiptUsage = "tab_usage_aggregate(json_set(r.fact,'$.report_tools',r.tool_calls),r.requests,r.tool_rounds)";
// Keep the original source for receipt joins, resolve only the binding through
// the ancestor. Both the admin audit and the user's totals use this mapping.
const dailyBindings = `${inputEvidence}, ${nativeUsageRoots}, origins AS (
    SELECT s.source AS receipt_source, s.native_id AS receipt_native_id, s.agent, s.environment,
      coalesce(r.root,s.source) AS source, coalesce(r.root_id,s.native_id) AS native_id
    FROM today JOIN session_statistics_sources s USING(source) LEFT JOIN native_roots r USING(source)
  ), bindings AS MATERIALIZED (
    SELECT n.*, ${sourceOwner} AS binding_owner, ${firstBinding('fact')} AS binding FROM origins n
  )`;
const ownedToday = `
  WITH today AS MATERIALIZED (
    SELECT DISTINCT source FROM statistics_daily
    WHERE day BETWEEN CAST(@start/86400000 AS INTEGER) AND CAST((@end-1)/86400000 AS INTEGER) AND last_ms>=@start AND first_ms<@end
    UNION SELECT source FROM statistics_day_changes WHERE day ${dayRange}
  ),
  ${dailyBindings}, owned AS MATERIALIZED (
    SELECT receipt_source AS source,agent,environment,receipt_native_id AS native_id,binding_owner FROM bindings b
    WHERE binding_owner=@owner OR EXISTS(SELECT 1 FROM proven p WHERE p.source=b.receipt_source AND p.actor=@owner)
  )
`;
const usageTotals = `
  ${receiptUsage} AS usage,
    SUM(CASE WHEN ${unit}='credits' THEN ${amount} WHEN ${reference} THEN ${amount}*${CREDITS_PER_USD} END) AS credits,
    coalesce(SUM(CASE WHEN ${creditReceipt} THEN r.requests END),0) AS credit_receipts,
    coalesce(SUM(CASE WHEN (${creditReceipt}) AND ${amount} IS NOT NULL AND r.complete=1 THEN r.requests END),0) AS priced_credits
`;
const creditEngine = `CASE WHEN owned.agent='codex' AND (${creditReceipt}) THEN owned.environment END`;
const countToday = `${ownedToday}${dailyFacts()} SELECT ${usageTotals},
  COUNT(DISTINCT ${creditEngine}) AS credit_engines, MIN(${creditEngine}) AS credit_engine
  FROM facts r JOIN owned USING(source)
`;
const attributedToday = `${ownedToday}, engine_sources AS MATERIALIZED (
  SELECT owned.*, mapping.value ->> 2 AS engine FROM owned
  LEFT JOIN json_each(@engineSources) mapping
    ON mapping.value ->> 0 = owned.agent AND mapping.value ->> 1 = owned.environment
)`;
const countTodayByEngine = `${attributedToday}${dailyFacts()} SELECT n.engine AS environment, ${usageTotals},
  ${receiptUsage} FILTER (WHERE r.basis='api' AND ${unit}<>'credits') AS api_usage
  FROM facts r JOIN engine_sources n USING(source)
  WHERE n.engine IS NOT NULL GROUP BY n.engine
`;

interface UsageRow {usage: string|null; credits: number|null; credit_receipts: number; priced_credits: number}
interface EngineRow extends UsageRow {environment:string;api_usage:string|null}
interface SummaryRow extends UsageRow {credit_engines:number;credit_engine:string|null}

function dailyTotals(row?: UsageRow) {
  const usage = row?.usage ? JSON.parse(row.usage) as UsageReportMetrics : recordedInterval(emptyCounter(), undefined);
  return {usage, estimated_credits:row?.credits ?? null, estimated_credits_complete:row?.credit_receipts === row?.priced_credits};
}

function estimatedApiCosts(apiUsage?: string|null) {
  if (!apiUsage) return [];
  const {costs, cost} = JSON.parse(apiUsage) as UsageReportMetrics;
  return (costs ?? (cost ? [cost] : [])).map(({unit, amount, complete}) => ({unit, amount, complete}));
}

const dimensions = {
  model: ['model', 'project', 'engine'],
  project: ['project', 'model', 'engine'],
  engine: ['engine', 'project', 'model'],
} as const;
export type DailyUsageDimension = keyof typeof dimensions;
export function isDailyUsageDimension(value: unknown): value is DailyUsageDimension {
  return typeof value === 'string' && Object.hasOwn(dimensions, value);
}

type BreakdownRow = UsageRow & {group_path:string;depth:number;channel_key:string|null;agent_key:number|null;api_usage:string|null};
type DailyUsageGroup = ReturnType<typeof dailyTotals> & {
  key:string|null; name:string; estimated_api_costs:ReturnType<typeof estimatedApiCosts>;
  estimated_quota_percent?:number|null; children:DailyUsageGroup[]; channels?:DailyUsageGroup[]; agents?:DailyUsageGroup[];
};

const usageRequestKeyRegistered = new WeakSet<Database.Database>();
function codexLedgerProject(db: Database.Database) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='codex_usage_records'").get()) return 'NULL';
  if (!usageRequestKeyRegistered.has(db)) {
    db.function('daily_usage_request_key', {deterministic:true}, usageRequestKey);
    usageRequestKeyRegistered.add(db);
  }
  // Use the preserved usage receipt only when the original project binding is
  // missing. The Engine, native thread and request must all agree.
  return `(SELECT CASE WHEN COUNT(*)=1 THEN MIN(project.id) END
    FROM codex_usage_records ledger JOIN projects project ON project.path=ledger.cwd
    WHERE p.agent='codex' AND p.engine IS NOT NULL
      AND ledger.account=p.environment AND ledger.event_id=unhex(daily_usage_request_key(r.request_id)) AND ledger.day IS NOT NULL
      AND json_extract(ledger.metadata,'$._session')=p.native_id
      AND julianday(ledger.at)=julianday(${at}))`;
}

// Directory titles are personal. Use the same access checks, aliases and
// active bindings as the sidebar. Only response-local keys leave this service.
function sidebarAgents(owner:string) {
  if (!userHasPermission(owner,'agent_api')) return [];
  const names = new Map<string,string>();
  for (const tab of channelTabs(owner)) {
    for (const chat of tab.conversations) {
      if (!chat.session_id) continue;
      const name = tab.channel_id ? tab.name+' / '+chat.title : tab.name;
      names.set(chat.session_id, name);
    }
  }
  const counts = new Map<string,number>();
  for (const name of names.values()) counts.set(name,(counts.get(name)??0)+1);
  const seen = new Map<string,number>();
  return [...names].map(([id,name]) => {
    const n = (seen.get(name)??0)+1;
    seen.set(name,n);
    return {id,name:counts.get(name)!>1 ? name+' ('+n+')' : name};
  });
}

function readBreakdown(db: Database.Database, params: {owner:string;start:number;end:number;engineSources:string}, groupBy: DailyUsageDimension,
  engines: Array<{environment_id:string;name:string;estimated_quota_percent:number|null;estimated_credits:number|null}>,
  quotaByProject:Map<string,Map<string|null,number>>) {
  const order = dimensions[groupBy];
  const [first, second, third] = order;
  const projectDepth = order.indexOf('project') + 1;
  const allowedProjects = [...userProjectIds(params.owner)];
  const engineNames = new Map(engines.map(row => [row.environment_id, row]));
  const agents = sidebarAgents(params.owner);
  const rows = db.prepare(`${attributedToday}, ${projectBindings('@owner',true)}, visible_agents AS MATERIALIZED (
    SELECT key AS idx,value AS tab FROM json_each(@tabs)
  ), source_projects AS MATERIALIZED (
    SELECT receipt_source AS source,b.binding_owner, ${resolvedProject} AS project, b.channel, v.idx,
      b.agent,b.environment,receipt_native_id AS native_id,engine
    FROM project_bindings b
    JOIN engine_sources e ON e.source=b.receipt_source
    LEFT JOIN visible_agents v ON v.tab=b.original_tab AND b.channel IS NOT NULL
  )${dailyFacts(true)}, receipts AS (
    SELECT r.requests,r.tool_rounds,r.fact,r.tool_calls,r.unit,r.amount,r.basis,r.complete,COALESCE(r.actor_project,p.project, ${codexLedgerProject(db)}) AS project,
      CASE WHEN r.actor_project IS NULL THEN p.channel END channel,p.engine,p.idx
    FROM facts r JOIN source_projects p USING(source)
  ), receipt_groups AS (
    SELECT requests,tool_rounds,fact,tool_calls,unit,amount,basis,complete,NULLIF(TRIM(json_extract(fact,'$.dimensions.model')),'') AS model,
      CASE WHEN channel IS NOT NULL OR project IN (SELECT value FROM json_each(@projectIds)) THEN project END AS project,engine,channel,idx
    FROM receipts
  ), levels(depth) AS (VALUES (1),(2),(3)), splits(split) AS (VALUES (0),(1),(2))
  SELECT depth,CASE WHEN split>0 THEN channel END channel_key,
    CASE WHEN split=2 THEN coalesce(idx,-1) END agent_key,json_array(${first},CASE WHEN depth>=2 THEN ${second} END,CASE WHEN depth=3 THEN ${third} END) AS group_path,
    ${usageTotals}, ${receiptUsage} FILTER (WHERE r.basis='api' AND ${unit}<>'credits') AS api_usage
  FROM receipt_groups r CROSS JOIN levels CROSS JOIN splits
  WHERE split=0 OR (channel IS NOT NULL AND depth>=${projectDepth} AND (split=1 OR @tabs<>'[]'))
  GROUP BY depth,group_path,channel_key,agent_key ORDER BY depth,split,credits DESC,group_path,channel_key,agent_key
  `).all({...params, tabs:JSON.stringify(agents.map(a=>a.id)), projectIds:JSON.stringify(allowedProjects)}) as BreakdownRow[];
  const projectNames = new Map((db.prepare('SELECT id,name FROM projects WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(allowedProjects)) as {id:string;name:string}[]).map(({id,name}) => [id,name]));
  projectNames.set(superProject,'superAgent');
  const roots: DailyUsageGroup[] = [];
  const groups = new Map<string, DailyUsageGroup>();
  for (const row of rows) {
    const path = (JSON.parse(row.group_path) as (string|null)[]).slice(0, row.depth);
    // Preserve the original three-level tree for existing clients. Channel
    // rows form an alternative drill-down at the virtual project only.
    const isChannel = row.channel_key != null && row.agent_key == null && row.depth === projectDepth;
    const isAgent = row.agent_key != null && row.depth === projectDepth;
    const key = isAgent ? 'agent:'+row.agent_key : isChannel ? row.channel_key : path.at(-1)!;
    const dimension = isAgent ? 'agent' : isChannel ? 'channel' : order[row.depth-1];
    const engine = key && dimension === 'engine' ? engineNames.get(key) : undefined;
    const name = dimension === 'agent' ? agents[row.agent_key!]?.name ?? '未关联会话'
      : dimension === 'channel' ? superAgentChannelNames.get(key ?? '') ?? '其他渠道'
      : dimension === 'engine' ? engine?.name ?? '未归属 Engine'
      : dimension === 'project' ? projectNames.get(key ?? '') ?? '未归属项目' : key ?? '未知模型';
    const group: DailyUsageGroup = {key,name,...dailyTotals(row),estimated_api_costs:estimatedApiCosts(row.api_usage),children:[]};
    if (row.depth === 1 && engine) group.estimated_quota_percent = engine.estimated_quota_percent;
    if (groupBy === 'engine' && dimension === 'project') {
      const account = engineNames.get(path[0] ?? '');
      if (account?.estimated_quota_percent != null && account.estimated_credits != null &&
        account.estimated_credits > 0 && row.credits != null) {
        const shares=quotaByProject.get(account.environment_id);
        group.estimated_quota_percent = shares?.size ? shares.get(key) ?? null
          : account.estimated_quota_percent * row.credits / account.estimated_credits;
      }
    }
    groups.set(JSON.stringify([row.channel_key,row.agent_key,...path]),group);
    if (isAgent) {
      const channel = groups.get(JSON.stringify([row.channel_key,null,...path]))!;
      (channel.agents ??= []).push(group);
    } else if (isChannel) {
      const project = groups.get(JSON.stringify([null,null,...path]))!;
      (project.channels ??= []).push(group);
    } else if (row.depth === 1) roots.push(group);
    else groups.get(JSON.stringify([row.channel_key,row.agent_key,...path.slice(0,-1)]))!.children.push(group);
  }
  return {dimensions:order,rows:roots};
}

function readReconciliation(db: Database.Database, params:{start:number;end:number}){
  return db.prepare(`WITH today AS MATERIALIZED (
    SELECT source FROM statistics_daily WHERE day ${dayRange} AND last_ms>=@start AND first_ms<@end
    UNION SELECT source FROM statistics_day_changes WHERE day ${dayRange}
  ), ${dailyBindings}, ${projectBindings('b.binding_owner')}, matches AS (
    SELECT count(responsible) assigned,count(*)-count(responsible) unbound,
      count(responsible) FILTER(WHERE project IS NULL) missing_project,total_tokens
    FROM (SELECT a.agent,r.*,coalesce(p.project,a.project,
        CASE WHEN r.at_ms<t.since OR t.since IS NULL OR p.actor=a.binding_owner THEN a.channel END) project,
      CASE WHEN r.at_ms>=t.since THEN p.actor ELSE a.binding_owner END responsible
      FROM project_bindings a CROSS JOIN statistics_receipts r ON r.source=a.receipt_source
      LEFT JOIN tracked t USING(source)
      LEFT JOIN proven p ON p.source=r.source AND p.message=r.input_id) r
    WHERE r.inherited IS NOT 1 AND at_ms>=@start AND at_ms<@end
    GROUP BY agent,request_id,at_ms,input_tokens,cached_input_tokens,output_tokens,reasoning_output_tokens,total_tokens
  ) SELECT coalesce(sum(assigned),0) assigned,coalesce(sum(missing_project),0) missing_project,
    coalesce(sum(unbound) FILTER(WHERE assigned>0 AND total_tokens IS NOT NULL),0) copies,
    coalesce(sum(unbound) FILTER(WHERE assigned=0 OR total_tokens IS NULL),0) unassigned,
    (SELECT count(*) FROM statistics_receipts WHERE inherited=1 AND at_ms>=@start AND at_ms<@end) inherited,
    CASE WHEN count(*) FILTER(WHERE unbound>0 AND total_tokens IS NULL)=0 THEN
      coalesce(sum(total_tokens*unbound) FILTER(WHERE assigned=0),0) END unassigned_tokens FROM matches`).get(params);
}

export type DailyOptions = {now?:number;includeEngines?:boolean;admin?:boolean;groupBy?:DailyUsageDimension};
type Reports = typeof import('./agents/codex/usage-reports.js');
export type DailySnapshot = ReturnType<typeof computeDailyUsage>;
const snapshots = new WeakMap<Database.Database,Map<string,{
  stamp:string;start:number;end:number;expires:number;data:DailySnapshot;
}>>();

// Any local write (including permissions), commit from a worker or new
// quota snapshot invalidates the result. Never retain an uncommitted read.
export async function readDailyUserUsage(owner:string,timezone:string,options:DailyOptions={}) {
  return readDailySnapshot(owner,timezone,options,await import('./agents/codex/usage-reports.js'));
}

function visibleEngines(owner:string) {
  return agentDescriptors().flatMap(({id:agent}) =>
    (getAgent(agent).statistics.usageEngines?.(owner) ?? []).map(engine => ({...engine,agent})));
}

// A result crossing a worker boundary must still match the caller's current scope.
export function dailyAccess(owner:string,options:DailyOptions) {
  const user=findUserById(owner);
  if (!user || user.disabled || (options.admin && user.role!=='admin')) return null;
  return JSON.stringify([user.role,visibleEngines(owner).map(({agent,id,enabled,aliases})=>[agent,id,enabled,aliases]),
    options.groupBy && [...userProjectIds(owner)].sort(),options.groupBy && sidebarAgents(owner)]);
}

export function readDailySnapshot(owner:string,timezone:string,options:DailyOptions,reports:Reports,remote?:DailyQuotaSnapshot) {
  const db=getDb(), now=options.now??Date.now();
  registerUsageAggregate(db);
  const key=JSON.stringify([owner,timezone,!!options.admin,!!options.includeEngines,options.groupBy]);
  const compute=()=>computeDailyUsage(db,reports,owner,timezone,now,options,remote);
  if(db.inTransaction && !db.readonly)return compute();
  let cache=snapshots.get(db);
  if(!cache)snapshots.set(db,cache=new Map());
  const stamp=[db.pragma('data_version',{simple:true}),db.prepare('SELECT total_changes()').pluck().get(),remote?.revision??reports.usageReportRevision()].join('/');
  const hit=cache.get(key);
  if(hit && hit.stamp===stamp && hit.start<=now && now<hit.end && hit.expires>performance.now())return hit.data;
  const data=db.inTransaction?compute():db.transaction(compute)();
  if(Buffer.byteLength(JSON.stringify(data))<=512*1024){
    cache.delete(key);
    if(cache.size>=32)cache.delete(cache.keys().next().value!);
    cache.set(key,{stamp,start:Date.parse(data.start_at),end:Date.parse(data.end_at),expires:performance.now()+30_000,data});
  }
  return data;
}

function computeDailyUsage(db:Database.Database,reports:Reports,owner:string,timezone:string,now:number,
    {includeEngines=false,groupBy,admin=false}:DailyOptions,remote?:DailyQuotaSnapshot){
    const bounds = localDayBounds(timezone, now);
    const params = {owner, start:Date.parse(bounds.start_at), end:Date.parse(bounds.end_at)};
    const summaryRow = db.prepare(countToday).get(params) as SummaryRow;
    const quotaEngine = summaryRow.credit_engines === 1 ? summaryRow.credit_engine : null;

    const quotaByProject=new Map<string,Map<string|null,number>>();
    const quotaByAccount=new Map<string,number|null>();
    const visibleProjects=groupBy==='engine'?new Set(userProjectIds(owner)):undefined;
    visibleProjects?.add(superProject);
    function personalQuota(id:string,credits:number){
      if(quotaByAccount.has(id))return quotaByAccount.get(id)!;
      const projects=new Map<string|null,number>();
      const bindings=`${ownedToday}, ${visibleProjects ? projectBindings('@owner') + ',' : ''} eligible AS MATERIALIZED (
        SELECT o.source,o.native_id,o.binding_owner,${visibleProjects ? resolvedProject : 'NULL'} project
        FROM owned o ${visibleProjects ? 'JOIN project_bindings b ON b.receipt_source=o.source' : ''}
        WHERE o.agent='codex' AND o.environment=@account
      )`;
      const share=reports.estimateDailyQuotaShare(id,bounds,credits/CREDITS_PER_USD,
        {bindings,owner,projects,visible:visibleProjects},remote);
      quotaByAccount.set(id,share);
      quotaByProject.set(id,projects);
      return share;
    }
    const estimated_quota_percent = quotaEngine && summaryRow.credits != null && canUseEnvironment('codex',quotaEngine,owner)
      ? personalQuota(quotaEngine,summaryRow.credits) : null;
    const summary = {...bounds, ...dailyTotals(summaryRow), estimated_quota_percent};
    if (!includeEngines && !groupBy) return summary;
    // The recorded native source keeps its Engine even when the tab switches accounts.
    const visible = visibleEngines(owner);
    const engineSources = visible.flatMap(({agent,id,aliases}) =>
      [id,...(aliases ?? [])].map(environment => [agent,environment,id]));
    const detailParams = {...params,engineSources:JSON.stringify(engineSources)};
    const rows = db.prepare(countTodayByEngine).all(detailParams) as EngineRow[];
    const byEngine = new Map(rows.map(row => [row.environment,row]));
    const engines = visible
      .filter(engine => engine.enabled || byEngine.has(engine.id))
      .map(engine => {
        const row = byEngine.get(engine.id);
        const total = dailyTotals(row);
        const estimated_quota_percent = engine.agent !== 'codex' || total.estimated_credits == null ? null
          : personalQuota(engine.id,total.estimated_credits);
        return {environment_id:engine.id, name:engine.name, ...total, estimated_api_costs:estimatedApiCosts(row?.api_usage), estimated_quota_percent};
      });
    const breakdown = groupBy ? readBreakdown(db, detailParams, groupBy, engines,quotaByProject) : undefined;
    if (groupBy === 'engine' && breakdown) {
      const used = new Set(breakdown.rows.map(row => row.key));
      for (const {environment_id,name,...engine} of engines) {
        if (!used.has(environment_id)) breakdown.rows.push({key:environment_id,name,...engine,children:[]});
      }
    }
    const reconciliation=admin&&groupBy?readReconciliation(db,params):undefined;
    return {...summary, ...(includeEngines ? {engines} : {}), ...(breakdown ? {breakdown} : {}),...(reconciliation?{reconciliation}:{})};
}

export const dailyUsageEvent = 'user.daily-usage';

export function notifyDailyUserUsage(db: Database.Database, source: string) {
  // A binding can arrive after the child receipts and before the parent's
  // rollout. Resolve the root even when it has no projected rows of its own.
  const row = db.prepare(`WITH today(source) AS (
      SELECT @source UNION SELECT source FROM statistics_native_parents WHERE parent_source=@source
    ), ${dailyBindings}
    SELECT binding_owner AS owner FROM bindings WHERE (receipt_source=@source OR source=@source) AND binding_owner IS NOT NULL LIMIT 1`)
    .get({source}) as {owner:string|null}|undefined;
  if (row?.owner) broadcastEphemeral({type:dailyUsageEvent, data:{user_id:row.owner}});
}

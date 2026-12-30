import type {ExternalProjectUsage} from '../shared/account-metrics.js';
import {receiptLookup} from './agents/codex/usage-partitions.js';
import {tokenColumns} from '../db/statistics-storage.js';
import {statisticsSchema,statisticsSchemas,statisticsLocalId} from '../db/statistics-database.js';
import {ledgerMatch,prepareQuotaMatch,quotaPrice,registerUsageLedger} from './agents/codex/usage-sources.js';
import {workspaceAgentId,superAgentChannelNames,superAgentChannelSql} from './super-agent-usage.js';
import {channelTabs} from './platform-ai/channel-tabs.js';
import {userHasPermission} from './rbac.js';
import {inputEvidence} from './input-evidence.js';
import {nativeUsageRoots} from './native-usage.js';
import { dailyActor, dailyAttribution, dailyFacts, dailyStatement, dayRange } from './daily-usage-facts.js';
import type Database from 'better-sqlite3';
import type { DailyQuotaSnapshot } from './agents/codex/usage-reports.js';
import { findUserById, userProjectIds } from '../auth.js';
import { getDb } from '../db/index.js';
import { broadcastEphemeral } from './event-store.js';
import { agentDescriptors, getAgent } from './agents/registry.js';
import {realpathSync} from 'node:fs';
import { canControlEnvironment,canUseEnvironment } from './agents/environment-access.js';
import { CREDITS_PER_USD, registerUsageAggregate, type UsageReportMetrics } from './session-usage-report.js';
import { recordedInterval, emptyCounter } from './session-statistics-totals.js';

// A source belongs to its original accepted binding. Older sessions without
// binding events are attributable only when current and retained bindings agree.
export const firstBinding = (column: 'owner_id'|'fact',schema='') => `(
  SELECT ${column} FROM ${schema}session_statistics_events e WHERE e.source=n.source
    AND evidence='platform' AND owner_id IS NOT NULL
    AND json_extract(fact,'$.action') IN ('create','resume') AND json_extract(fact,'$.state')='accepted'
  ORDER BY occurred_at,id LIMIT 1
)`;
// A source and its binding events reside on exactly one shard. ORDER BY
// over the union view otherwise walks each binding index for every source.
function bindingLookup(db:Database.Database,column:'owner_id'|'fact'){
  const probes=statisticsSchemas(db).map(schema=>firstBinding(column,schema+'.'));
  return probes.length===1?probes[0]:`coalesce(${probes.join(',')})`;
}
const sourceOwner = (db:Database.Database)=>`COALESCE(${bindingLookup(db,'owner_id')},(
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

function projectBindings(owner:'@owner'|'b.binding_owner', withTabs=false,name='project_bindings') {
  return `${name} AS MATERIALIZED (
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
const dailyBindings = (db:Database.Database,scoped=false)=>`${inputEvidence(db)}, ${nativeUsageRoots}, origins AS (
    SELECT s.source AS receipt_source, s.native_id AS receipt_native_id, s.agent, s.environment,
      coalesce(r.root,s.source) AS source, coalesce(r.root_id,s.native_id) AS native_id
    FROM ${scoped?'today s':'today JOIN session_statistics_sources s USING(source)'} LEFT JOIN native_roots r USING(source)
  ), bindings AS MATERIALIZED (
    SELECT n.*, ${sourceOwner(db)} AS binding_owner, ${bindingLookup(db,'fact')} AS binding FROM origins n
  )`;

// A directory identifies a project, never a sender. A missing client receipt
// can use the original session owner only when the ledger and scope agree.
// Keep this separate from proven, which is evidence of platform submission.
function dailyEvidence(db:Database.Database,priceFilter?:string, narrow=false,live=false,scoped=false) {
  // Bound receipt joins before combining shards. The global union can
  // otherwise expand all historical rows when even one day is dirty.
  const schemas=statisticsSchemas(db);
  const bindings=`${dailyBindings(db,scoped)}, day_receipts AS MATERIALIZED (
    ${schemas.map((schema,i)=>`SELECT r.source,r.request_id,r.input_id,r.at,r.at_ms,r.amount,r.tool_calls,
      r.inherited,${statisticsLocalId('r.template',i,schemas.length)} AS template,${tokenColumns.map(k=>'r.'+k)}
      FROM today t CROSS JOIN ${schema}.statistics_receipts r USING(source)
      ${priceFilter?`CROSS JOIN ${schema}.statistics_templates price ON price.id=r.template AND ${priceFilter}`:''}
      WHERE r.inherited IS NOT 1 AND r.at_ms>=${narrow?'@receiptStart':'@start'} AND r.at_ms<${narrow?'@receiptEnd':'@end'}`).join(' UNION ALL ')}
  )`;
  const empty='recovered(source,request_id,actor) AS (SELECT NULL,NULL,NULL WHERE 0)';
  if(!db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_conflicts'").get())return bindings+', '+empty;
  registerUsageLedger(db);
  if(!workspaceRegistered.has(db)){
    const identify=workspaceAgentId();
    db.function('daily_workspace_agent',{deterministic:true},(cwd:unknown)=>typeof cwd==='string'?identify(cwd)?.id??null:null);
    workspaceRegistered.add(db);
  }
  return `${bindings}, ${projectBindings('b.binding_owner',true,'bound_projects')},
    missing_turns AS MATERIALIZED (
      SELECT i.source,i.turn,b.binding_owner actor,b.project,b.channel,b.original_tab,b.environment,b.receipt_native_id native_id
      FROM inputs i JOIN bound_projects b ON b.receipt_source=i.source
      LEFT JOIN unique_messages u USING(source,message)
      LEFT JOIN attempts a ON a.source=i.source AND (a.client=i.client OR a.message=i.message)
      LEFT JOIN verified v ON v.source=i.source AND v.turn=i.turn AND v.message=i.message
      WHERE b.agent='codex' AND b.binding_owner IS NOT NULL AND (b.project IS NOT NULL OR b.channel IS NOT NULL)
        AND NOT EXISTS(SELECT 1 FROM eligible_turns e WHERE e.source=i.source AND e.turn=i.turn)
      GROUP BY i.source,i.turn
      HAVING count(u.message)=count(*) AND count(*) FILTER(WHERE a.operation IS NOT NULL AND
        (v.message IS NULL OR a.actor IS NOT b.binding_owner OR a.project IS NOT b.project OR a.state='failed'))=0
    ), recovered AS MATERIALIZED (
      SELECT DISTINCT s.source,r.request_id,s.actor
      FROM missing_turns s JOIN (SELECT DISTINCT source,turn,message FROM inputs) i USING(source,turn)
      CROSS JOIN day_receipts r ON r.source=s.source AND r.input_id=i.message
      CROSS JOIN ${live?'codex_usage_live':receiptLookup(db,'s.environment')} l ON ${ledgerMatch('s.environment')}
      WHERE r.inherited IS NOT 1 AND r.at_ms>=@start AND r.at_ms<@end AND l.metadata->>'$._turn'=s.turn
        AND (EXISTS(SELECT 1 FROM projects d WHERE d.id=s.project AND d.path=l.cwd)
          OR (s.channel IS NOT NULL AND daily_workspace_agent(l.cwd)=s.original_tab))
    )`;
}
// Join only unique receipt matches back to the account ledger. Ambiguous
// matches stay in the denominator without attributing them to a user.
// A null binding may also mean multiple owners. Keep such sessions out
// of the directory fallback, including retained tabs after deletion.
// Begin with the native ids present in the CSV. Keep the time and account
// checks on the same physical shard as the source, including dirty days.
function accountSourcesSql(db:Database.Database,scoped:boolean,versions=false){
  if(scoped)return `WITH requested AS MATERIALIZED (
    SELECT DISTINCT value FROM json_each(@sessions) WHERE value IS NOT NULL
  ), today AS MATERIALIZED (
    ${statisticsSchemas(db).map(schema=>`SELECT s.source,s.agent,s.environment,s.native_id${versions?',s.revision,hex(v.revision) AS receipt_revision':''}
      FROM requested q CROSS JOIN ${schema}.session_statistics_sources s
      ${versions?`LEFT JOIN ${schema}.statistics_report_versions v ON v.source=s.source`:''}
      WHERE s.agent='codex' AND s.environment=@account AND s.native_id=q.value
        AND (EXISTS(SELECT 1 FROM ${schema}.statistics_daily d WHERE d.source=s.source
          AND d.day ${dayRange} AND d.last_ms>=@start AND d.first_ms<@end)
          OR EXISTS(SELECT 1 FROM ${schema}.statistics_day_changes c WHERE c.source=s.source AND c.day ${dayRange}))`).join(' UNION ALL ')}
  )`;
  return `WITH today AS MATERIALIZED (
    SELECT source FROM (
      SELECT source FROM statistics_daily WHERE day ${dayRange} AND last_ms>=@start AND first_ms<@end
      UNION SELECT source FROM statistics_day_changes WHERE day ${dayRange}
    ) JOIN session_statistics_sources USING(source) WHERE agent='codex' AND environment=@account
  )`;
}
const platformSessions=`platform_sessions AS MATERIALIZED (
    SELECT b.receipt_native_id AS native_id FROM bindings b
    LEFT JOIN tracked t ON t.source=b.receipt_source
    WHERE b.binding_owner IS NOT NULL OR t.source IS NOT NULL
      OR EXISTS(SELECT 1 FROM sessions s WHERE s.agent_id=b.agent AND s.native_session_id=b.native_id
        AND COALESCE(s.agent_environment_id,'native')=b.environment AND s.created_by_user_id IS NOT NULL)
      OR EXISTS(SELECT 1 FROM session_tab_usage_sources h WHERE h.source=b.source AND h.owner_id IS NOT NULL)
  )`;

// The scanner and platform lifecycle writer advance the source revision
// with input evidence. Receipt corrections have their own version. Resolve
// mutable ownership (including ancestors and retained tabs) on every pass.
export function accountSenderVersions(db:Database.Database){
  return `${accountSourcesSql(db,true,true)}, ${dailyBindings(db,true)}, ${platformSessions},
    ${projectBindings('b.binding_owner',true,'bound_projects')}
    SELECT b.receipt_native_id id,json_group_array(json_array(
      b.receipt_source,s.revision,s.receipt_revision,b.binding_owner,b.project,b.original_tab,b.channel,
      EXISTS(SELECT 1 FROM platform_sessions p WHERE p.native_id=b.receipt_native_id)
    )) version
    FROM bound_projects b JOIN today s ON s.source=b.receipt_source
    GROUP BY b.receipt_native_id`;
}
export function accountSenders(db:Database.Database,narrow=false,scoped=false,live=false){
  return `${accountSourcesSql(db,scoped)}, ${dailyEvidence(db,undefined,narrow,live,scoped)}, ${platformSessions}, senders AS MATERIALIZED (
    SELECT l.event_id,l.day,${dailyActor('s')} actor
    FROM (SELECT receipt_source source,receipt_native_id native_id,binding_owner FROM bindings) s
    CROSS JOIN day_receipts r USING(source)
    ${dailyAttribution}
    CROSS JOIN ${live?'codex_usage_live':receiptLookup(db)} l ON ${ledgerMatch()}
    WHERE l.metadata->>'$._turn' IS NULL OR p.turn IS NULL OR l.metadata->>'$._turn'=p.turn
    GROUP BY l.event_id HAVING count(*)=1
  )`;
}
const workspaceRegistered=new WeakSet<Database.Database>();
const ownedToday = (db:Database.Database,quotaOnly=false)=>`
  WITH today AS MATERIALIZED (
    SELECT DISTINCT source FROM statistics_daily
    WHERE day BETWEEN CAST(@start/86400000 AS INTEGER) AND CAST((@end-1)/86400000 AS INTEGER) AND last_ms>=@start AND first_ms<@end
    UNION SELECT source FROM statistics_day_changes WHERE day ${dayRange}
  ),
  ${dailyEvidence(db,quotaOnly?quotaPrice:undefined)}, owned AS MATERIALIZED (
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
const attributedToday = (db:Database.Database)=>`${ownedToday(db)}, engine_sources AS MATERIALIZED (
  SELECT owned.*, mapping.value ->> 2 AS engine FROM owned
  LEFT JOIN json_each(@engineSources) mapping
    ON mapping.value ->> 0 = owned.agent AND mapping.value ->> 1 = owned.environment
)`;
// Compute both levels from the same facts. An unassigned receipt still
// contributes to the total, never to another account's share.
const countToday = (db:Database.Database)=>`${ownedToday(db)}${dailyFacts(db)},
 levels(detail) AS (VALUES(0),(1))
 SELECT mapping.value ->> 2 AS environment, ${usageTotals},
  COUNT(DISTINCT ${creditEngine}) AS credit_engines, MIN(${creditEngine}) AS credit_engine,
  ${receiptUsage} FILTER (WHERE detail AND r.basis='api' AND ${unit}<>'credits') AS api_usage
  FROM facts r JOIN owned USING(source) CROSS JOIN levels
  LEFT JOIN json_each(@engineSources) mapping
   ON detail AND mapping.value ->> 0 = owned.agent AND mapping.value ->> 1 = owned.environment
  WHERE NOT detail OR mapping.value IS NOT NULL
  GROUP BY detail, mapping.value ->> 2
`;

const quotaBindings=(db:Database.Database,byProject:boolean)=>`${ownedToday(db,true)}, ${byProject ? projectBindings('@owner') + ',' : ''} eligible AS MATERIALIZED (
  SELECT o.source,o.native_id,o.binding_owner,${byProject ? resolvedProject : 'NULL'} project
  FROM owned o ${byProject ? 'JOIN project_bindings b ON b.receipt_source=o.source' : ''}
  WHERE o.agent='codex' AND o.environment=@account
)`;

export function prepareDailyUsage(db:Database.Database) {
  registerUsageAggregate(db);
  dailyStatement(db,countToday(db));
  // Account tables are optional until the first provider registration.
  if(db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_intervals'").get()){
    prepareQuotaMatch(db,{bindings:quotaBindings(db,false)});
  }
}

interface UsageRow {usage: string|null; credits: number|null; credit_receipts: number; priced_credits: number}
interface EngineRow extends UsageRow {environment:string;api_usage:string|null}
interface SummaryRow extends UsageRow {environment:string|null;api_usage:string|null;credit_engines:number;credit_engine:string|null}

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
  external_usage?:ExternalProjectUsage;
  key:string|null; name:string; estimated_api_costs:ReturnType<typeof estimatedApiCosts>;
  estimated_quota_percent?:number|null; children:DailyUsageGroup[]; channels?:DailyUsageGroup[]; agents?:DailyUsageGroup[];
};

function codexLedgerProject(db: Database.Database) {
  if (!db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_records'").get()) return 'NULL';
  registerUsageLedger(db);
  // Use the preserved usage receipt only when the original project binding is
  // missing. The Engine, native thread and request must all agree.
  return `(SELECT CASE WHEN COUNT(*)=1 THEN MIN(project.id) END
    FROM ${receiptLookup(db,'p.environment')} ledger JOIN projects project ON project.path=ledger.cwd
    WHERE p.agent='codex' AND p.engine IS NOT NULL
      AND ledger.account=p.environment AND ledger.event_id=unhex(ledger_request_key(r.request_id)) AND ledger.day IS NOT NULL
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
  quotaByProject:Map<string,Map<string|null,number>>,ranking=false) {
  const order = dimensions[groupBy];
  const [first, second, third] = order;
  const projectDepth = order.indexOf('project') + 1;
  const allowedProjects = [...userProjectIds(params.owner)];
  const engineNames = new Map(engines.map(row => [row.environment_id, row]));
  const agents = ranking ? [] : sidebarAgents(params.owner);
  // The phone summary only consumes project totals. Keep the same receipt
  // attribution but skip nested dimensions, channel splits and the admin audit.
  const levels=ranking?'(1)':'(1),(2),(3)';
  const splits=ranking?'(0)':'(0),(1),(2)';
  const rows = dailyStatement(db,`${attributedToday(db)}, ${projectBindings('@owner',true)}, visible_agents AS MATERIALIZED (
    SELECT key AS idx,value AS tab FROM json_each(@tabs)
  ), source_projects AS MATERIALIZED (
    SELECT receipt_source AS source,b.binding_owner, ${resolvedProject} AS project, b.channel, v.idx,
      b.agent,b.environment,receipt_native_id AS native_id,engine
    FROM project_bindings b
    JOIN engine_sources e ON e.source=b.receipt_source
    LEFT JOIN visible_agents v ON v.tab=b.original_tab AND b.channel IS NOT NULL
  )${dailyFacts(db,true)}, receipts AS (
    SELECT r.requests,r.tool_rounds,r.fact,r.tool_calls,r.unit,r.amount,r.basis,r.complete,COALESCE(r.actor_project,p.project, ${codexLedgerProject(db)}) AS project,
      CASE WHEN r.actor_project IS NULL THEN p.channel END channel,p.engine,p.idx
    FROM facts r JOIN source_projects p USING(source)
  ), receipt_groups AS (
    SELECT requests,tool_rounds,fact,tool_calls,unit,amount,basis,complete,NULLIF(TRIM(json_extract(fact,'$.dimensions.model')),'') AS model,
      CASE WHEN channel IS NOT NULL OR project IN (SELECT value FROM json_each(@projectIds)) THEN project END AS project,engine,channel,idx
    FROM receipts
  ), levels(depth) AS (VALUES ${levels}), splits(split) AS (VALUES ${splits})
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

// Match both sides in one transaction. An unbound native thread may share a
// project's physical directory, but the directory never grants it a sender.
function auditAccounts(owner:string) {
  return userHasPermission(owner,'agent_api') ? visibleEngines(owner).filter(e=>e.agent==='codex'&&e.enabled&&canControlEnvironment(e.id,owner)) : [];
}
function projectReceipts(db:Database.Database,params:{owner:string;start:number;end:number},external:boolean) {
  if(!db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_usage_conflicts'").get())return [];
  const accounts=auditAccounts(params.owner);
  if(!accounts.length)return [];
  const projects=db.prepare('SELECT id,name,path,owner_id FROM projects WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify([...userProjectIds(params.owner)])) as {id:string;name:string;path:string;owner_id:string|null}[];
  const paths=new Map<string,string|null>();
  for(const {id,path} of projects){
    const aliases=new Set([path]);
    try{aliases.add(realpathSync(path));}catch{/* A removed root can still match its registered path. */}
    for(const alias of aliases)paths.set(alias,paths.has(alias)?null:id);
  }
  const rows=dailyStatement(db,`WITH today AS MATERIALIZED (
    SELECT source FROM statistics_daily WHERE day ${dayRange} AND last_ms>=@start AND first_ms<@end
    UNION SELECT source FROM statistics_day_changes WHERE day ${dayRange}
  ), ${dailyEvidence(db,"price.shape->>'$.cost.basis'='public_usd_reference' AND price.shape->>'$.cost.complete'=1")}, directories AS MATERIALIZED (
    SELECT key cwd,value project FROM json_each(@paths) WHERE value IS NOT NULL
  ), scoped AS MATERIALIZED (
    SELECT s.environment,l.event_id,d.project,${dailyActor('s')} actor,r.amount
      ${external?',s.source,s.native_id,t.since': ''}
    FROM (SELECT receipt_source source,receipt_native_id native_id,environment,binding_owner FROM bindings
      WHERE agent='codex' AND environment IN (SELECT value FROM json_each(@accounts))) s
    CROSS JOIN day_receipts r USING(source)
    ${dailyAttribution}
    CROSS JOIN ${receiptLookup(db,'s.environment')} l ON ${ledgerMatch('s.environment')}
    CROSS JOIN directories d ON d.cwd=l.cwd
    WHERE r.inherited IS NOT 1 AND r.at_ms>=@start AND r.at_ms<@end AND r.amount IS NOT NULL
    GROUP BY s.environment,l.event_id HAVING count(*)=1
  ) SELECT environment,project,count(*) requests, sum(amount) total_usd,
    total(amount) FILTER(WHERE actor=@owner) mine_usd,total(amount) FILTER(WHERE actor<>@owner) others_usd,
    total(amount) FILTER(WHERE actor IS NULL) pending_usd,count(*) FILTER(WHERE actor IS NULL) pending_requests
    FROM scoped q ${external?`WHERE actor IS NULL AND since IS NULL
      AND NOT EXISTS(SELECT 1 FROM session_statistics_events e WHERE e.source=q.source AND e.evidence='platform')
      AND NOT EXISTS(SELECT 1 FROM sessions t WHERE t.agent_id='codex' AND t.native_session_id=q.native_id)
      AND NOT EXISTS(SELECT 1 FROM session_tab_usage_sources z WHERE z.source=q.source)
      AND NOT EXISTS(SELECT 1 FROM statistics_native_parents n WHERE n.source=q.source)`:''}
    GROUP BY environment,project ORDER BY total_usd DESC`)
    .all({...params,accounts:JSON.stringify(accounts.map(e=>e.id)),paths:JSON.stringify(Object.fromEntries(paths))}) as
    {environment:string;project:string;requests:number;total_usd:number;mine_usd:number;others_usd:number;pending_usd:number;pending_requests:number}[];
  return rows.filter(row=>!external||projects.find(p=>p.id===row.project)?.owner_id===params.owner)
    .map(({environment,project,...metrics})=>({
      environment,project_id:project,project:projects.find(p=>p.id===project)!.name,
      account:accounts.find(e=>e.id===environment)!.name, ...metrics,
    }));
}

function projectAudit(db:Database.Database,params:{owner:string;start:number;end:number}) {
  return projectReceipts(db,params,false).map(({environment,project_id,...audit})=>audit);
}

function readReconciliation(db: Database.Database, params:{start:number;end:number}){
  return dailyStatement(db,`WITH today AS MATERIALIZED (
    SELECT source FROM statistics_daily WHERE day ${dayRange} AND last_ms>=@start AND first_ms<@end
    UNION SELECT source FROM statistics_day_changes WHERE day ${dayRange}
  ), ${dailyEvidence(db)}, ${projectBindings('b.binding_owner')}, matches AS (
    SELECT count(responsible) assigned,count(*)-count(responsible) unbound,
      count(responsible) FILTER(WHERE project IS NULL) missing_project,total_tokens
    FROM (SELECT a.agent,r.*,coalesce(p.project,a.project,
        CASE WHEN ${dailyActor('a')}=a.binding_owner THEN a.channel END) project,
      ${dailyActor('a')} responsible
      FROM project_bindings a CROSS JOIN day_receipts r ON r.source=a.receipt_source
      ${dailyAttribution}) r
    WHERE r.inherited IS NOT 1 AND at_ms>=@start AND at_ms<@end
    GROUP BY agent,request_id,at_ms,input_tokens,cached_input_tokens,output_tokens,reasoning_output_tokens,total_tokens
  ) SELECT coalesce(sum(assigned),0) assigned,coalesce(sum(missing_project),0) missing_project,
    coalesce(sum(unbound) FILTER(WHERE assigned>0 AND total_tokens IS NOT NULL),0) copies,
    coalesce(sum(unbound) FILTER(WHERE assigned=0 OR total_tokens IS NULL),0) unassigned,
    (SELECT count(*) FROM statistics_receipts WHERE inherited=1 AND at_ms>=@start AND at_ms<@end) inherited,
    CASE WHEN count(*) FILTER(WHERE unbound>0 AND total_tokens IS NULL)=0 THEN
      coalesce(sum(total_tokens*unbound) FILTER(WHERE assigned=0),0) END unassigned_tokens FROM matches`).get(params) as {assigned:number;missing_project:number;copies:number;unassigned:number;inherited:number;unassigned_tokens:number|null};
}

export type DailyOptions = {personal?:boolean;ranking?:boolean;now?:number;includeEngines?:boolean;admin?:boolean;groupBy?:DailyUsageDimension};
type Reports = typeof import('./agents/codex/usage-reports.js');
type Reconciliation = ReturnType<typeof readReconciliation> & {projects:ReturnType<typeof projectAudit>};
export type DailySnapshot = ReturnType<typeof computeDailyUsage> & {reconciliation?:Reconciliation};
type DailyTotalsCache = {sources?:string; rows?:SummaryRow[]; external?:Array<ExternalProjectUsage & {
  project_id:string;environment_id:string;project:string;
}>};
const snapshots = new WeakMap<Database.Database,Map<string,{
  stamp:string;start:number;end:number;expires:number;data:DailySnapshot;totals:DailyTotalsCache;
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
    options.groupBy && [...userProjectIds(owner)].sort(),
    options.personal&&options.admin&&options.groupBy&&getDb().prepare('SELECT id,path FROM projects WHERE owner_id=? ORDER BY id').all(owner),
    !options.ranking && options.groupBy && sidebarAgents(owner),
    !options.ranking && options.admin && options.groupBy && auditAccounts(owner).map(e=>e.id)]);
}

export function readDailySnapshot(owner:string,timezone:string,options:DailyOptions,reports:Reports,remote?:DailyQuotaSnapshot) {
  const db=getDb(), now=options.now??Date.now();
  registerUsageAggregate(db);
  const keyFor=(dimension?:DailyUsageDimension)=>JSON.stringify([owner,timezone,!!options.admin,!!options.personal,!!options.includeEngines,!!options.ranking,dimension]);
  const key=keyFor(options.groupBy);
  if(db.inTransaction && !db.readonly)return computeDailyUsage(db,reports,owner,timezone,now,options,remote);
  let cache=snapshots.get(db);
  if(!cache)snapshots.set(db,cache=new Map());
  const stamp=[db.pragma('data_version',{simple:true}),...statisticsSchemas(db).filter(s=>s!=='main').map(s=>db.pragma(s+'.data_version',{simple:true})),db.prepare('SELECT total_changes()').pluck().get(),remote?.revision??reports.usageReportRevision()].join('/');
  const verified=(dimension?:DailyUsageDimension)=>{
    const hit=cache.get(keyFor(dimension));
    return hit && hit.stamp===stamp && hit.start<=now && now<hit.end && hit.expires>performance.now() ? hit : undefined;
  };
  const hit=verified(options.groupBy);
  if(hit)return hit.data;
  // All dimensions share the same daily totals. Do not extend the original
  // deadline as the user switches views, or expose raw rows in the response.
  const previous=verified('engine') ?? verified('model') ?? verified('project') ?? verified();
  const totals:DailyTotalsCache={...previous?.totals};
  const compute=()=>computeDailyUsage(db,reports,owner,timezone,now,options,remote,previous?.data.reconciliation,totals);
  const data=db.inTransaction?compute():db.transaction(compute)();
  if(Buffer.byteLength(JSON.stringify([data,totals]))<=512*1024){
    cache.delete(key);
    if(cache.size>=32)cache.delete(cache.keys().next().value!);
    cache.set(key,{stamp,start:Date.parse(data.start_at),end:Date.parse(data.end_at),expires:previous?.expires ?? performance.now()+30_000,data,totals});
  }
  return data;
}

function computeDailyUsage(db:Database.Database,reports:Reports,owner:string,timezone:string,now:number,
    {includeEngines=false,groupBy,admin=false,ranking=false,personal=false}:DailyOptions,remote?:DailyQuotaSnapshot,audit?:Reconciliation,totals:DailyTotalsCache={}){
    const bounds = localDayBounds(timezone, now);
    const params = {owner, start:Date.parse(bounds.start_at), end:Date.parse(bounds.end_at)};
    // The recorded native source keeps its Engine even when the tab switches accounts.
    const visible = visibleEngines(owner);
    const engineSources = visible.flatMap(({agent,id,aliases}) =>
      [id,...(aliases ?? [])].map(environment => [agent,environment,id]));
    const detailParams = {...params,engineSources:JSON.stringify(engineSources)};
    if (!totals.rows || totals.sources !== detailParams.engineSources) {
      totals.sources = detailParams.engineSources;
      totals.rows = dailyStatement(db,countToday(db)).all(detailParams) as SummaryRow[];
    }
    const rows = totals.rows;
    const summaryRow = rows.find(row=>row.environment===null);
    const quotaEngine = summaryRow?.credit_engines === 1 ? summaryRow.credit_engine : null;

    const quotaByProject=new Map<string,Map<string|null,number>>();
    const quotaByAccount=new Map<string,number|null>();
    const visibleProjects=groupBy==='engine'?new Set(userProjectIds(owner)):undefined;
    visibleProjects?.add(superProject);
    function personalQuota(id:string,credits:number){
      if(quotaByAccount.has(id))return quotaByAccount.get(id)!;
      const projects=new Map<string|null,number>();
      const bindings=quotaBindings(db,!!visibleProjects);
      const share=reports.estimateDailyQuotaShare(id,bounds,credits/CREDITS_PER_USD,
        {bindings,owner,projects,visible:visibleProjects},remote);
      quotaByAccount.set(id,share);
      quotaByProject.set(id,projects);
      return share;
    }
    const estimated_quota_percent = quotaEngine && summaryRow?.credits != null && canUseEnvironment('codex',quotaEngine,owner)
      ? personalQuota(quotaEngine,summaryRow.credits) : null;
    const summary = {...bounds, ...dailyTotals(summaryRow), estimated_quota_percent};
    const splitQuota=(summaryRow?.credit_engines??0)>1;
    if (!includeEngines && !groupBy && !splitQuota) return summary;
    const byEngine = new Map(rows.filter((row):row is SummaryRow & EngineRow=>row.environment!==null)
      .map(row => [row.environment,row]));
    const engines = visible
      .filter(engine => engine.enabled || byEngine.has(engine.id))
      .map(engine => {
        const row = byEngine.get(engine.id);
        const total = dailyTotals(row);
        const estimated_quota_percent = engine.agent !== 'codex' || total.estimated_credits == null ? null
          : personalQuota(engine.id,total.estimated_credits);
        return {environment_id:engine.id, name:engine.name, ...total, estimated_api_costs:estimatedApiCosts(row?.api_usage), estimated_quota_percent};
      });
    const quota_by_engine=splitQuota?engines.flatMap(({environment_id,name,estimated_quota_percent,estimated_credits})=>
      estimated_credits!=null&&visible.some(item=>item.id===environment_id&&item.agent==='codex')
        ?[{environment_id,name,estimated_quota_percent}]:[]):undefined;
    const breakdown = groupBy ? readBreakdown(db, detailParams, groupBy, engines,quotaByProject,ranking) : undefined;
    if (groupBy === 'engine' && breakdown) {
      const used = new Set(breakdown.rows.map(row => row.key));
      for (const {environment_id,name,...engine} of engines) {
        if (!used.has(environment_id)) breakdown.rows.push({key:environment_id,name,...engine,children:[]});
      }
    }
    // An unbound native session can be associated with the registered
    // directory, never with the owner as its sender. Keep it out of all sums.
    if (breakdown && personal && admin && !ranking && (groupBy==='project'||groupBy==='engine')) {
      const external=totals.external??=projectReceipts(db,params,true).map(row=>({
        project_id:row.project_id,environment_id:row.environment,project:row.project,
        requests:row.requests,estimated_usd:row.total_usd,
      }));
      for (const entry of external) {
        const siblings=groupBy==='engine'
          ? breakdown.rows.find(row=>row.key===entry.environment_id)?.children : breakdown.rows;
        if (!siblings) continue;
        let project=siblings.find(row=>row.key===entry.project_id);
        if (!project) {
          project={key:entry.project_id,name:entry.project,...dailyTotals(),estimated_api_costs:[],children:[]};
          siblings.push(project);
        }
        const extra=project.external_usage??={requests:0,estimated_usd:0};
        extra.requests+=entry.requests;
        extra.estimated_usd+=entry.estimated_usd;
      }
    }
    const reconciliation=admin&&groupBy&&!ranking&&!personal?audit ?? {...readReconciliation(db,params),projects:projectAudit(db,params)}:undefined;
    return {...summary, ...(quota_by_engine?.length?{quota_by_engine}:{}), ...(includeEngines ? {engines} : {}), ...(breakdown ? {breakdown} : {}),...(reconciliation?{reconciliation}:{})};
}

export const dailyUsageEvent = 'user.daily-usage';

const ownerQueries=new WeakMap<Database.Database,Database.Statement>();
const directOwners=new WeakMap<Database.Database,Database.Statement>();
export function dailyUsageOwner(db: Database.Database, source: string) {
  // A binding can arrive after the child receipts and before the parent's
  // rollout. Resolve the root even when it has no projected rows of its own.
  // Most sources have no native spawn edges. Resolve them by primary key,
  // avoiding construction of recursive cross-shard paths on each receipt.
  let direct=directOwners.get(db);
  if(!direct)directOwners.set(db,direct=db.prepare(`SELECT ${sourceOwner(db)} AS owner
    FROM session_statistics_sources n WHERE n.source=@source
      AND NOT EXISTS(SELECT 1 FROM statistics_native_parents WHERE source=@source)
      AND NOT EXISTS(SELECT 1 FROM statistics_native_parents WHERE parent_source=@source)`));
  const hit=direct.get({source}) as {owner:string|null}|undefined;
  if(hit)return hit.owner;
  let read=ownerQueries.get(db);
  if(!read)ownerQueries.set(db,read=db.prepare(`WITH today(source) AS (
      SELECT @source UNION SELECT source FROM statistics_native_parents WHERE parent_source=@source
    ), ${dailyBindings(db)}
    SELECT binding_owner AS owner FROM bindings WHERE (receipt_source=@source OR source=@source) AND binding_owner IS NOT NULL LIMIT 1`));
  const row=read.get({source}) as {owner:string|null}|undefined;
  return row?.owner??null;
}

// Match only this scan's changed receipts. Reuse the reporting rules for
// mixed-user turns. A binding alone cannot identify a shared tab's sender.
function recipientQueries(db:Database.Database,schema:string) {
  const mixed=db.prepare(`SELECT 1 FROM ${schema}.statistics_input_attempts
    WHERE source=? AND actor IS NOT NULL AND actor IS NOT ? AND state<>'failed' LIMIT 1`);
  let matched:Database.Statement|undefined;
  return (source:string, owner:string|null, requests:string[])=>{
    const fallback=owner?[owner]:[];
    if(!mixed.get(source,owner))return fallback;
    matched??=db.prepare(`WITH today(source) AS (SELECT @source), ${inputEvidence(db)}
      SELECT DISTINCT CASE WHEN r.at_ms>=t.since THEN coalesce(p.actor,@owner) ELSE @owner END AS recipient
      FROM json_each(@requests) ids
      CROSS JOIN ${schema}.statistics_receipts r ON r.source=@source AND r.request_id=ids.value
      LEFT JOIN tracked t ON t.source=r.source
      LEFT JOIN proven p ON p.source=r.source AND p.message=r.input_id`);
    const rows=matched.all({source,owner,requests:JSON.stringify(requests)}) as {recipient:string|null}[];
    return rows.flatMap(row=>row.recipient?[row.recipient]:[]);
  };
}
const recipientCache=new WeakMap<Database.Database,Map<string,ReturnType<typeof recipientQueries>>>();
export function dailyUsageRecipients(db:Database.Database,source:string,requests:string[]) {
  let cache=recipientCache.get(db);
  if(!cache)recipientCache.set(db,cache=new Map());
  const schema=statisticsSchema(db,source);
  let read=cache.get(schema);
  if(!read)cache.set(schema,read=recipientQueries(db,schema));
  return read(source,dailyUsageOwner(db,source),requests);
}

export function notifyDailyUserUsage(db: Database.Database, source: string, owner=dailyUsageOwner(db,source)) {
  if(owner)broadcastEphemeral({type:dailyUsageEvent,data:{user_id:owner}});
}

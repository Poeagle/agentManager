import type Database from 'better-sqlite3';
import {statisticsSchema,statisticsSchemas} from '../db/statistics-database.js';
import {unboundNativeSource,nativeUsageRoots} from './native-usage.js';
import { getDb } from '../db/index.js';
import { nativeConversationId } from './session-identity.js';
import { readTabRequestUsageReport } from './session-usage-report.js';
import { agentContext, agentForSession } from './agents/index.js';
import { legacySessionAgentSql } from '../db/legacy-session-identity.js';
import { factId } from './agents/session-fact-values.js';
import type { SessionMetadata } from './agents/session-facts.js';
import type { AgentCostEstimate, AgentSession } from './agents/types.js';
import { broadcastEphemeral } from './event-store.js';

export interface TabUsage {
  total_tokens: number | null;
  costs: AgentCostEstimate[];
  complete: boolean;
}

type Tab = AgentSession & {id: string};

/** Keep a closed binding's native usage address independently of its transcript. */
export function retainTabUsage(tab: Tab) {
  const db = getDb(), native = nativeConversationId(tab);
  const adapter = agentForSession(tab);
  let source = native && (adapter.statistics.facts||adapter.statistics.settledTurns) ? factId(adapter.descriptor.id, tab.agent_environment_id || 'native', native) : '';
  if(source && !adapter.statistics.facts && adapter.statistics.settledTurns){
    const turns=adapter.statistics.settledTurns(agentContext(tab));
    if(!turns?.length) source='';
    else db.prepare(`INSERT INTO retained_usage_turns VALUES(?,?,?,?,?)
      ON CONFLICT(tab,source) DO UPDATE SET turns=excluded.turns
      WHERE owner IS excluded.owner AND project IS excluded.project`)
      .run(tab.id,source,tab.created_by_user_id??null,tab.project_id??null,JSON.stringify(turns));
  }
  db.prepare(`INSERT INTO ${statisticsSchema(db,source)}.session_tab_usage_sources VALUES (?,?,?,?,?)
    ON CONFLICT(tab_id,source) DO UPDATE SET
      parent_tab_id=excluded.parent_tab_id, project_id=excluded.project_id, owner_id=excluded.owner_id`)
    .run(tab.id, source, tab.parent_session_id ?? null, tab.project_id ?? null, tab.created_by_user_id ?? null);
}

export function retainDeletedChildUsage(tab: Tab) {
  if (tab.parent_session_id) retainTabUsage(tab);
  else {
    const db=getDb();
    db.prepare('DELETE FROM retained_usage_turns WHERE tab=?').run(tab.id);
    for(const schema of statisticsSchemas(db))
      db.prepare(`DELETE FROM ${schema}.session_tab_usage_sources WHERE tab_id=?`).run(tab.id);
  }
}

const nativeIdSql = 'COALESCE(native_session_id,codex_session_id,claude_session_id)';
const environmentSql = "COALESCE(agent_environment_id,'native')";

const tabQueries=new WeakMap<Database.Database,{layout:string;read:Database.Statement}>();
export function lifetimeSourcesSql(db:ReturnType<typeof getDb>) {
  const agentIdSql='COALESCE(agent_id,cli_type,'+legacySessionAgentSql+')';
  const schemas=statisticsSchemas(db);
  return `
    WITH RECURSIVE tabs(id) AS (
      VALUES (@id)
      UNION
      SELECT s.id FROM sessions s JOIN tabs t ON s.parent_session_id=t.id
        WHERE s.project_id IS @project AND s.created_by_user_id IS @owner
      UNION
      ${schemas.map(schema=>`SELECT s.tab_id FROM tabs t
        CROSS JOIN ${schema}.session_tab_usage_sources s ON s.parent_tab_id=t.id
        WHERE s.project_id IS @project AND s.owner_id IS @owner`).join(' UNION ')}
    ), direct(source) AS (
      ${schemas.map(schema=>`SELECT h.source FROM tabs t
        CROSS JOIN ${schema}.session_tab_usage_sources h ON h.tab_id=t.id
        WHERE h.project_id IS @project AND h.owner_id IS @owner AND h.source<>''`).join(' UNION ')}
      UNION
      SELECT n.source FROM tabs t JOIN sessions s ON s.id=t.id
        JOIN session_statistics_sources n ON n.agent=${agentIdSql} AND n.environment=${environmentSql} AND n.native_id=${nativeIdSql}
    ), sources(source) AS (
      SELECT source FROM direct
      UNION
      SELECT @current WHERE @current IS NOT NULL
      UNION
      ${schemas.map(schema=>`SELECT p.source FROM sources s
        CROSS JOIN ${schema}.statistics_native_parents p ON p.parent_source=s.source
        CROSS JOIN ${schema}.session_statistics_sources n ON n.source=p.source
        WHERE ${unboundNativeSource}`).join(' UNION ')}
    )
    `;
}
function compileTabUsage(db:ReturnType<typeof getDb>):Database.Statement {
  return db.prepare(`${lifetimeSourcesSql(db)}
    SELECT s.source,(SELECT a.summary FROM session_statistics_sources a WHERE a.source=s.source) AS summary,
      EXISTS (SELECT 1 FROM statistics_receipts r WHERE r.source=s.source AND r.inherited=1) AS inherited
    FROM sources s WHERE s.source IS NOT @current OR EXISTS (SELECT 1 FROM direct WHERE source=@current)
  `);
}

export function prepareTabUsage(db:Database.Database):Database.Statement {
  const layout=statisticsSchemas(db).join();
  const hit=tabQueries.get(db);
  if(hit?.layout===layout)return hit.read;
  const read=compileTabUsage(db);
  tabQueries.set(db,{layout,read});
  return read;
}

export function settledTotal(tab:Tab){
  const adapter=agentForSession(tab),current=agentContext(tab);
  if(!current.nativeId||!adapter.statistics.settledTurns||adapter.statistics.facts)return;
  const turns=adapter.statistics.settledTurns(current);
  if(!turns)return;
  const source=factId(adapter.descriptor.id,tab.agent_environment_id||'native',current.nativeId);
  return readTabRequestUsageReport(getDb(),{tab:tab.id,current:source,project:tab.project_id??null,owner:tab.created_by_user_id??null},
    {view:'total',timezone:'UTC',offset:0},turns).rows[0]?.usage;
}

export function readTabUsage(tab: Tab): TabUsage | null {
  if(agentForSession(tab).statistics.settledTurns){
    const total=settledTotal(tab);
    return total?{total_tokens:total.tokens?.total_tokens??null,complete:total.complete===true,
      costs:total.costs??(total.cost?[total.cost]:[])}:null;
  }
  const db = getDb();
  const native = nativeConversationId(tab);
  const current = native && factId(agentForSession(tab).descriptor.id, tab.agent_environment_id || 'native', native);
  const sources = prepareTabUsage(db).all({id:tab.id, current:current ?? null, project:tab.project_id ?? null, owner:tab.created_by_user_id ?? null}) as
    Array<{source:string|null; summary:string|null; inherited:number}>;
  let tokens:number|null = null, complete = true;
  const costs = new Map<string,AgentCostEstimate>();
  const add = (count:number|null|undefined, cost:AgentCostEstimate|null|undefined) => {
    if (count != null) tokens = (tokens ?? 0) + count;
    if (cost?.amount == null) return;
    const key = JSON.stringify([cost.unit,cost.basis ?? null]);
    const previous = costs.get(key);
    costs.set(key,{unit:cost.unit,basis:cost.basis,amount:(previous?.amount ?? 0)+cost.amount,
      complete:cost.complete && (previous?.complete ?? true)});
  };
  for (const row of sources) {
    if (!row.summary || !row.source) {complete = false; continue;}
    const summary = JSON.parse(row.summary) as SessionMetadata, totals = summary.totals;
    if (summary.status !== 'complete') complete = false;
    if (!row.inherited) {
      if (totals?.requests && (totals.tokens?.total_tokens == null || totals.cost?.complete !== true)) complete = false;
      add(totals?.tokens?.total_tokens, totals?.cost);
      continue;
    }
    // A fork includes historical receipts for rendering. Only the locally
    // executed requests belong to its new binding's contribution.
    const groups = db.prepare(`
      SELECT SUM(total_tokens) AS tokens, SUM(amount) AS amount, unit, basis,
        COUNT(*)=COUNT(total_tokens) AND
        COUNT(*)=COUNT(amount) FILTER (WHERE complete=1) AS complete
      FROM statistics_request_details WHERE source=? AND inherited IS NOT 1
      GROUP BY unit,basis
    `).all(row.source) as Array<{tokens:number|null; amount:number|null; unit:string|null; basis:string|null; complete:number}>;
    for (const group of groups) {
      if (!group.complete) complete = false;
      add(group.tokens,group.unit ? {unit:group.unit,basis:group.basis ?? undefined,amount:group.amount,complete:!!group.complete} : null);
    }
  }
  if (tokens === null && !costs.size) return null;
  return {total_tokens:tokens,costs:[...costs.values()].sort((a,b)=>a.unit.localeCompare(b.unit)||(a.basis??'').localeCompare(b.basis??'')),complete};
}

function prepareNotifications(db:ReturnType<typeof getDb>){
  const root = db.prepare(`WITH RECURSIVE today(source) AS (VALUES (?)), ${nativeUsageRoots}
    SELECT root,root_id FROM native_roots`);
  const tabs = db.prepare(`
    WITH RECURSIVE affected(id, parent_id, project_id, owner_id) AS (
      SELECT id,parent_session_id,project_id,created_by_user_id FROM sessions
        WHERE COALESCE(agent_id,cli_type)=?1 AND ${nativeIdSql}=?3 AND ${environmentSql}=?2
      UNION
      SELECT id,parent_session_id,project_id,created_by_user_id FROM sessions
        WHERE COALESCE(agent_id,cli_type) IS NULL AND ?1=${legacySessionAgentSql} AND ${nativeIdSql}=?3 AND ${environmentSql}=?2
      UNION
      SELECT tab_id,parent_tab_id,project_id,owner_id FROM session_tab_usage_sources WHERE source=?4
      UNION
      SELECT s.id,s.parent_session_id,s.project_id,s.created_by_user_id FROM affected a JOIN sessions s ON s.id=a.parent_id
        WHERE s.project_id IS a.project_id AND s.created_by_user_id IS a.owner_id
      UNION
      SELECT h.tab_id,h.parent_tab_id,h.project_id,h.owner_id FROM affected a JOIN session_tab_usage_sources h ON h.tab_id=a.parent_id
        WHERE h.project_id IS a.project_id AND h.owner_id IS a.owner_id
    )
    SELECT DISTINCT s.id,s.project_id FROM affected a JOIN sessions s ON s.id=a.id
    WHERE s.project_id IS a.project_id AND s.created_by_user_id IS a.owner_id
  `);
  return {root,tabs};
}
const notifications=new WeakMap<ReturnType<typeof getDb>,ReturnType<typeof prepareNotifications>>();

/** Invalidate only the affected tab and its ancestors, without polling models. */
export function affectedUsageTabs(source: string, agent: string, environment: string, native: string) {
  const db=getDb();
  let queries=notifications.get(db);
  if(!queries)notifications.set(db,queries=prepareNotifications(db));
  const origin=queries.root.get(source) as {root:string;root_id:string}|undefined;
  return queries.tabs.all({1:agent,2:environment,3:origin?.root_id ?? native,4:origin?.root ?? source}) as Array<{id:string;project_id:string|null}>;
}

export function notifyTabUsage(source:string,agent:string,environment:string,native:string,
  tabs=affectedUsageTabs(source,agent,environment,native)){
  for (const tab of tabs) if (tab.project_id)
    broadcastEphemeral({type:'session.tab-usage',session_id:tab.id,project_id:tab.project_id});
}

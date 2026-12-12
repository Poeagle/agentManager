import type Database from 'better-sqlite3';
import { getDb } from '../db/index.js';
import { broadcastEphemeral } from './event-store.js';
import { visibleCodexEnvironments } from './agents/codex/environments.js';
import { CREDITS_PER_USD, registerUsageAggregate, type UsageReportMetrics } from './session-usage-report.js';
import { recordedInterval, emptyCounter } from './session-statistics-totals.js';

// A source belongs to its original accepted binding. Older sessions without
// binding events are attributable only when current and retained bindings agree.
const sourceOwner = `COALESCE((
  SELECT owner_id FROM session_statistics_events e WHERE e.source=n.source
    AND evidence='platform' AND owner_id IS NOT NULL
    AND json_extract(fact,'$.action') IN ('create','resume') AND json_extract(fact,'$.state')='accepted'
  ORDER BY occurred_at,id LIMIT 1
),(
  SELECT CASE WHEN MIN(owner)=MAX(owner) THEN MIN(owner) END FROM (
    SELECT created_by_user_id AS owner FROM sessions s WHERE s.agent_id=n.agent
      AND COALESCE(s.agent_environment_id,'native')=n.environment AND s.native_session_id=n.native_id
      AND s.created_by_user_id IS NOT NULL
    UNION ALL
    SELECT owner_id FROM session_tab_usage_sources t WHERE t.source=n.source AND t.owner_id IS NOT NULL
  )
))`;

function localDayBounds(timezone: string, now: number) {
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

const at = "json_extract(r.fact,'$.at')";
const inDay = `${at}>=@start AND ${at}<@end AND json_extract(r.fact,'$.inherited') IS NOT 1`;
const unit = "json_extract(r.fact,'$.cost.unit')";
const amount = "json_extract(r.fact,'$.cost.amount')";
const reference = `${unit}='USD' AND json_extract(r.fact,'$.cost.basis')='public_usd_reference'`;
const creditReceipt = `${unit}='credits' OR (${reference})`;
const receiptUsage = "tab_usage_aggregate(json_set(r.fact,'$.report_tools',r.tool_calls))";
const ownedToday = `
  WITH today AS MATERIALIZED (SELECT DISTINCT r.source FROM session_statistics_requests r WHERE ${inDay}),
  owned AS MATERIALIZED (
    SELECT n.source,n.agent,n.environment FROM today JOIN session_statistics_sources n USING(source) WHERE ${sourceOwner}=@owner
  )
`;
const usageTotals = `
  ${receiptUsage} AS usage,
    SUM(CASE WHEN ${unit}='credits' THEN ${amount} WHEN ${reference} THEN ${amount}*${CREDITS_PER_USD} END) AS credits,
    COUNT(CASE WHEN ${creditReceipt} THEN 1 END) AS credit_receipts,
    COUNT(CASE WHEN (${creditReceipt}) AND ${amount} IS NOT NULL AND json_extract(r.fact,'$.cost.complete')=1 THEN 1 END) AS priced_credits
`;
const countToday = `${ownedToday} SELECT ${usageTotals}
  FROM session_statistics_requests r JOIN owned USING(source) WHERE ${inDay}
`;
const countTodayByEngine = `${ownedToday} SELECT owned.environment, ${usageTotals},
  ${receiptUsage} FILTER (WHERE json_extract(r.fact,'$.cost.basis')='api' AND ${unit}<>'credits') AS api_usage
  FROM session_statistics_requests r JOIN owned USING(source)
  WHERE owned.agent='codex' AND ${inDay} GROUP BY owned.environment
`;

interface UsageRow {usage: string|null; credits: number|null; credit_receipts: number; priced_credits: number}

function dailyTotals(row?: UsageRow) {
  const usage = row?.usage ? JSON.parse(row.usage) as UsageReportMetrics : recordedInterval(emptyCounter(), undefined);
  return {usage, estimated_credits:row?.credits ?? null, estimated_credits_complete:row?.credit_receipts === row?.priced_credits};
}

function estimatedApiCosts(apiUsage?: string|null) {
  if (!apiUsage) return [];
  const {costs, cost} = JSON.parse(apiUsage) as UsageReportMetrics;
  return (costs ?? (cost ? [cost] : [])).map(({unit, amount, complete}) => ({unit, amount, complete}));
}

export async function readDailyUserUsage(owner: string, timezone: string, {now = Date.now(), includeEngines = false} = {}) {
  const reports = includeEngines ? await import('./agents/codex/usage-reports.js') : null;
  const db = getDb();
  registerUsageAggregate(db);
  const bounds = localDayBounds(timezone, now);
  const params = {owner, start:bounds.start_at, end:bounds.end_at};
  const summary = {...bounds, ...dailyTotals(db.prepare(countToday).get(params) as UsageRow)};
  if (!reports) return summary;
  // The recorded native source keeps its Engine even when the tab switches accounts.
  const rows = db.prepare(countTodayByEngine).all(params) as Array<UsageRow & {environment:string;api_usage:string|null}>;
  const byEngine = new Map(rows.map(row => [row.environment,row]));
  const engines = visibleCodexEnvironments(owner)
    .filter(engine => engine.enabled || byEngine.has(engine.id))
    .map(engine => {
      const row = byEngine.get(engine.id);
      const total = dailyTotals(row);
      const estimated_quota_percent = total.estimated_credits == null ? null
        : reports.estimateDailyQuotaShare(engine.id, bounds, total.estimated_credits / CREDITS_PER_USD);
      return {environment_id:engine.id, name:engine.name, ...total, estimated_api_costs:estimatedApiCosts(row?.api_usage), estimated_quota_percent};
    });
  return {...summary, engines};
}

export const dailyUsageEvent = 'user.daily-usage';

export function notifyDailyUserUsage(db: Database.Database, source: string) {
  const row = db.prepare(`SELECT ${sourceOwner} AS owner FROM session_statistics_sources n WHERE source=?`)
    .get(source) as {owner:string|null}|undefined;
  if (row?.owner) broadcastEphemeral({type:dailyUsageEvent, data:{user_id:row.owner}});
}

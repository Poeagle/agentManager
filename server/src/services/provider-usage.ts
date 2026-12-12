import type Database from 'better-sqlite3';
import { firstBinding, sourceProject } from './user-daily-usage.js';
import { registerUsageAggregate, type UsageReportMetrics } from './session-usage-report.js';

const maxGroups = 20_000;
type Group = {
  period:string|null; cwd:string|null; name:string|null; model:string|null;
  usage:string; covered:number; caught_up:number;
};

/** Provider reports use the original binding, even after a tab moves or closes.
 * Both historical USD and CNY labels represent the same local display scale. */
export function readProviderUsage(db:Database.Database, agent:string, environments:string[], granularity:'day'|'hour') {
  registerUsageAggregate(db);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const checkedAt = new Date();
  const date = new Intl.DateTimeFormat('sv-SE',{timeZone:timezone}).format(checkedAt);
  const groups = db.prepare(`
    WITH bindings AS MATERIALIZED (
      SELECT n.source,n.agent,n.environment,n.native_id,n.caught_up,
        ${firstBinding('owner_id')} AS binding_owner, ${firstBinding('fact')} AS binding
      FROM session_statistics_sources n WHERE n.agent=@agent AND n.environment IN (SELECT value FROM json_each(@environments))
    ), sources AS MATERIALIZED (
      SELECT source,caught_up,${sourceProject('b.binding_owner')} AS project
      FROM (SELECT *,json_extract(binding,'$.platform_session_id') AS binding_tab FROM bindings) b
    ), receipts AS (
      SELECT strftime(@format,json_extract(r.fact,'$.at'),'localtime') AS period,
        p.path AS cwd,p.name, NULLIF(TRIM(json_extract(r.fact,'$.dimensions.model')),'') AS model,
        s.caught_up, r.tool_calls,
        CASE WHEN json_extract(r.fact,'$.cost.unit') IN ('USD','CNY') AND json_extract(r.fact,'$.cost.basis')='api'
          THEN json_set(r.fact,'$.cost.unit','CNY') ELSE json_remove(r.fact,'$.cost') END AS receipt
      FROM sources s JOIN session_statistics_requests r USING(source) LEFT JOIN projects p ON s.project=p.id
      WHERE json_extract(r.fact,'$.inherited') IS NOT 1
    )
    SELECT period,cwd,name,model,MIN(caught_up) AS caught_up,
      COUNT(CASE WHEN json_extract(receipt,'$.cost.complete')=1 THEN json_extract(receipt,'$.cost.amount') END) AS covered,
      tab_usage_aggregate(json_set(receipt,'$.report_tools',tool_calls)) AS usage
    FROM receipts GROUP BY period,cwd,name,model ORDER BY period DESC,cwd,name,model LIMIT @limit
  `).all({agent,environments:JSON.stringify(environments),format:granularity==='hour'?'%Y-%m-%dT%H:00':'%Y-%m-%d',limit:maxGroups+1}) as Group[];
  const truncated = groups.length > maxGroups;
  let partial = truncated;
  const today = {date,amount:null as number|null,partial:truncated,coverage:{covered:0,total:0}};
  const rows = groups.slice(0,maxGroups).flatMap(group=>{
    if (!group.period) {
      partial = true;
      return [];
    }
    const usage = JSON.parse(group.usage) as UsageReportMetrics;
    const day = group.period.slice(0,10);
    const amount = usage.cost?.amount ?? null;
    const coverage = {covered:group.covered,total:usage.requests};
    const incomplete = !group.caught_up || !usage.complete || group.covered < usage.requests;
    partial ||= incomplete;
    if (day===date) {
      if (amount!=null) today.amount = (today.amount ?? 0) + amount;
      today.partial ||= incomplete;
      today.coverage.total += usage.requests;
      today.coverage.covered += group.covered;
    }
    const metrics = {tokens:usage.tokens ?? {},api_cost:{amount,coverage,breakdown:usage.cost?.breakdown}};
    return [{date:day,hour:granularity==='hour'?group.period:null,cwd:group.cwd ?? '',project_name:group.name ?? '未归属项目',
      ...metrics,models:[{model:group.model,...metrics}]}];
  });
  return {rows,timezone,checked_at:checkedAt.toISOString(),initialized:true,partial,
    error:truncated?`仅列出最近 ${maxGroups} 条分组记录`:null,
    storage:{kind:'database',path:db.name},api_pricing:{currency:'CNY',timezone,today}};
}

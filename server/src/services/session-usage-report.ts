import {statisticsSchemas} from '../db/statistics-database.js';
import type Database from 'better-sqlite3';
import { completeDailyEvidence, dailyFact } from './daily-usage-facts.js';
import { z } from 'zod';
import type { AgentCostEstimate, AgentStatisticsInterval, SettledTurn } from './agents/types.js';
import type { NativeRequestFact, SessionTokens } from './agents/session-facts.js';
import { consistentUsage } from './agents/session-fact-values.js';
import { countRequest, emptyCounter, recordedInterval } from './session-statistics-totals.js';

const view = z.enum(['interval', 'hour', 'day', 'week', 'month', 'total', 'model', 'speed', 'models']);
const metric = z.enum(['label','detail','input','cached','uncached','hit','reasoning','output','total','round','call','cost']);
const date = z.iso.date();
export const usageReportTimezone = z.string().max(80).refine(value => {
  try { new Intl.DateTimeFormat('en', {timeZone:value}); return true; } catch { return false; }
});
export const tabUsageReportQuery = z.strictObject({
  view,
  sort: z.strictObject({key:metric,direction:z.enum(['asc','desc'])}).optional(),
  filters: z.partialRecord(metric, z.strictObject({
    text: z.string().max(120).optional(),
    min: z.number().finite().optional(),
    max: z.number().finite().optional(),
    missing: z.boolean().optional(),
  })).optional(),
  from: date.optional(),
  to: date.optional(),
  timezone: usageReportTimezone.default('UTC'),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  group: z.array(z.string().max(160)).min(1).max(2).optional(),
  parent: z.string().max(128).optional(),
}).refine(q => !q.from || !q.to || q.from <= q.to)
  .refine(q => q.view === 'interval' ? !q.group : !q.parent && (q.view !== 'models' || !q.group));

export type TabUsageReportQuery = z.output<typeof tabUsageReportQuery>;
type Metric = z.infer<typeof metric>;
export interface UsageReportMetrics extends AgentStatisticsInterval {
  costs?: AgentCostEstimate[];
}
export interface UsageReportRow {
  id: string;
  kind: 'group' | 'final' | 'progress' | 'item' | 'open' | 'unassigned';
  phase?: 'final' | null;
  historical?: boolean;
  at: string | null;
  usage: UsageReportMetrics | null;
  expandable: boolean;
  label?: string;
  detail?: string | null;
  group?: string[];
}
export interface UsageReportPage {rows: UsageReportRow[]; next_offset: number | null}
export interface TabUsageSourceScope {current:string; tab:string|null; project:string|null; owner:string|null}

export const tabUsageSourcesSql = `
  WITH tab_sources(source) AS (
    SELECT @current
    UNION
    SELECT source FROM session_tab_usage_sources
      WHERE tab_id=@tab AND project_id IS @project AND owner_id IS @owner AND source<>''
  )
`;

const token = (field: string) => `json_extract(usage,'$.tokens.${field}')`;
const input = token('input_tokens'), cached = token('cached_input_tokens');
const validCache = `${cached} BETWEEN 0 AND ${input} AND NOT EXISTS (
  SELECT 1 FROM json_each(usage,'$.reasons') WHERE value='counter_mismatch'
)`;
export const CREDITS_PER_USD = 25;

const cost = "json_extract(usage,'$.cost.amount')";
const unit = "json_extract(usage,'$.cost.unit')";
const metrics: Record<Metric,string> = {
  label: "COALESCE(at, NULLIF(label,''))", detail: "NULLIF(detail,'')",
  input, cached, uncached: `CASE WHEN ${validCache} THEN ${input}-${cached} END`,
  hit: `CASE WHEN ${validCache} AND ${input}>0 THEN 100.0*${cached}/${input} END`,
  reasoning: token('reasoning_output_tokens'), output:token('output_tokens'), total:token('total_tokens'),
  round: "CASE WHEN json_extract(usage,'$.coverage') IS NOT 'pending' OR json_extract(usage,'$.requests')>0 THEN json_extract(usage,'$.requests') END",
  call: "CASE WHEN json_extract(usage,'$.coverage') IS NOT 'pending' OR json_extract(usage,'$.requests')>0 OR json_extract(usage,'$.tool_calls')>0 THEN json_extract(usage,'$.tool_calls') END",
  cost: `CASE WHEN ${unit}='credits' THEN ${cost}/${CREDITS_PER_USD}.0 ELSE ${cost} END`,
};

/** Each input row has a unique id and carries only one level of a report. Numeric predicates apply before pagination. */
export function readUsageReportPage(
  db: Database.Database, withSql: string, params: Record<string,unknown>, query: TabUsageReportQuery,
  {filter=true, defaultOrder='at DESC,id DESC'}: {filter?:boolean; defaultOrder?:string} = {},
): UsageReportPage {
  const clauses: string[] = [];
  const args = {...params, offset:query.offset};
  const bound: Record<string,unknown> = args;
  if (filter) for (const [key, rule] of Object.entries(query.filters ?? {}) as [Metric,NonNullable<TabUsageReportQuery['filters']>[Metric]][]) {
    if (!rule) continue;
    const expression = metrics[key];
    if (rule.missing) { clauses.push(`${expression} IS NULL`); continue; }
    if (rule.text && (key==='label' || key==='detail')) {
      clauses.push(`instr(lower(COALESCE(${expression},'')),lower(@${key}_text))>0`);
      bound[key+'_text'] = rule.text;
    }
    if (rule.min !== undefined) { clauses.push(`${expression}>=@${key}_min`); bound[key+'_min'] = rule.min; }
    if (rule.max !== undefined) { clauses.push(`${expression}<=@${key}_max`); bound[key+'_max'] = rule.max; }
  }
  const sort = query.sort;
  const value = sort && metrics[sort.key];
  const currency = sort?.key==='cost' ? `CASE WHEN ${unit}='credits' THEN 'USD' ELSE ${unit} END,` : '';
  const order = value
    ? `${value} IS NULL,${currency}${value} COLLATE NOCASE ${sort!.direction==='asc'?'ASC':'DESC'},${defaultOrder}`
    : defaultOrder;
  const results = db.prepare(`${withSql}
    SELECT id, payload FROM report_rows ${clauses.length ? 'WHERE '+clauses.join(' AND ') : ''}
    ORDER BY ${order} LIMIT 51 OFFSET @offset`).all(bound) as {id:string;payload:string}[];
  return {rows:results.slice(0,50).map(row=>JSON.parse(row.payload) as UsageReportRow),
    next_offset:results.length>50 ? query.offset+50 : null};
}

export function registerUsageReportTime(db: Database.Database, zone: string) {
  const format = new Intl.DateTimeFormat('en-CA', {
    timeZone:zone, year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', hourCycle:'h23',
  });
  db.function('tab_usage_period', {deterministic:true}, (at: string|number|null, period: string) => {
    const ms=typeof at==='number' ? at : Date.parse(at??'');
    if (!Number.isFinite(ms)) return '';
    const parts = format.formatToParts(ms);
    const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(p=>p.type===type)?.value ?? '';
    const date = `${part('year')}-${part('month')}-${part('day')}`;
    if (period==='hour') return `${date} ${part('hour')}:00`;
    if (period==='month') return date.slice(0,7);
    if (period==='week') {
      const monday = new Date(date+'T00:00:00Z');
      monday.setUTCDate(monday.getUTCDate()-(monday.getUTCDay()+6)%7);
      return monday.toISOString().slice(0,10);
    }
    return date;
  });
}

const reportAggregate = new WeakSet<Database.Database>();
export function reportCostBreakdown(previous: AgentCostEstimate | undefined, current: AgentCostEstimate) {
  const next = current.breakdown;
  if (!previous) return next;
  const prior = previous.breakdown;
  if (!prior || !next) return undefined;
  return {
    input: prior.input + next.input,
    cache: prior.cache + next.cache,
    output: prior.output + next.output,
    reasoning: prior.reasoning === null || next.reasoning === null ? null : prior.reasoning + next.reasoning,
  };
}

export function registerUsageAggregate(db: Database.Database) {
  if (reportAggregate.has(db)) return;
  type State={counter:ReturnType<typeof emptyCounter>; costs:Map<string,AgentCostEstimate>; priced:number};
  db.aggregate<State>('tab_usage_aggregate', {
    start:()=>({counter:emptyCounter(),costs:new Map(),priced:0}),
    varargs:true,
    step(state, value, ...weights:unknown[]) {
      const count=Number(weights[0]??1),rounds=weights[1]==null?undefined:Number(weights[1]);
      const {report_tools:tools,...request} = JSON.parse(value as unknown as string) as NativeRequestFact&{report_tools:number};
      const cost = request.cost ? {...request.cost} : null;
      if (cost?.unit==='credits') {
        cost.unit='USD';
        if (cost.amount!=null) cost.amount/=CREDITS_PER_USD;
        if (cost.breakdown) {
          const { input, cache, output, reasoning } = cost.breakdown;
          cost.breakdown = { input: input / CREDITS_PER_USD, cache: cache / CREDITS_PER_USD, output: output / CREDITS_PER_USD,
            reasoning: reasoning === null ? null : reasoning / CREDITS_PER_USD };
        }
      }
      if (cost) delete cost.basis;
      countRequest(state.counter,{...request,cost},tools,count,rounds);
      if (!consistentUsage(request.tokens)) {
        const required: (keyof SessionTokens)[] = ['input_tokens','cached_input_tokens','output_tokens','total_tokens'];
        const reason = required.every(key=>request.tokens?.[key]!=null) ? 'counter_mismatch' : 'missing_usage';
        state.counter.gaps[reason]=(state.counter.gaps[reason]??0)+1;
      }
      if (cost?.amount!=null) {
        state.priced+=count;
        const previous = state.costs.get(cost.unit);
        state.costs.set(cost.unit,{unit:cost.unit,amount:(previous?.amount??0)+cost.amount,
          breakdown: reportCostBreakdown(previous, cost),
          complete:cost.complete&&(previous?.complete??true)});
      }
      return state;
    },
    result(state) {
      const usage:UsageReportMetrics=recordedInterval(state.counter,undefined);
      if (state.costs.size>1) usage.costs=[...state.costs.values()].sort((a,b)=>a.unit.localeCompare(b.unit))
        .map(cost=>({...cost,complete:cost.complete&&usage.complete&&state.priced===usage.requests}));
      return JSON.stringify(usage);
    },
  });
  reportAggregate.add(db);
}

const paths = {
  hour:['period','model','speed'],
  day:['period','model','speed'],
  week:['period','model','speed'],
  month:['period','model','speed'],
  total:['period','model','speed'],
  model:['model','speed','day'],
  speed:['speed','model','day'],
  models:['model','speed'],
} as const;

// Seek only the changed or ineligible source-days plus undated receipts.
// With date filters a UTC bucket can span two local dates. Split those
// buckets back into individual requests before filtering by local date.
const groupedReceipts = (schema:string,lifetime:boolean)=>`buckets_by_day AS MATERIALIZED (
  SELECT d.*,CASE WHEN priced IN (0,requests) AND ${completeDailyEvidence}
    AND ${lifetime?'1':`((@period='models' AND @from IS NULL AND @to IS NULL) OR
      tab_usage_period(first_ms,'day')=tab_usage_period(last_ms,'day'))`}
    THEN 1 ELSE 0 END usable
  FROM tab_sources s CROSS JOIN ${schema}.statistics_daily d ON d.source=s.source
  WHERE d.day>0 AND NOT EXISTS (
    SELECT 1 FROM ${schema}.statistics_day_changes c WHERE c.source=d.source AND c.day=d.day
  )
), fallback AS MATERIALIZED (
  SELECT source,day FROM buckets_by_day WHERE usable=0
  UNION
  SELECT source,day FROM ${schema}.statistics_day_changes JOIN tab_sources USING(source) WHERE day>0
), facts AS (
  SELECT b.source,${dailyFact} AS fact,b.tool_calls,b.first_ms AS at,b.requests,b.tool_rounds
  FROM buckets_by_day b JOIN ${schema}.statistics_templates t ON t.id=b.template WHERE b.usable=1
  UNION ALL
  SELECT r.source,r.fact,r.tool_calls,r.at,1,r.tool_calls>0
  FROM fallback f CROSS JOIN ${schema}.statistics_request_details r ON r.source=f.source
  WHERE r.inherited IS NOT 1 AND r.at_ms>=f.day*86400000 AND r.at_ms<(f.day+1)*86400000
    AND NOT EXISTS (
      SELECT 1 FROM buckets_by_day b WHERE b.source=f.source AND b.day=f.day AND b.template=r.template AND b.usable=1
    )
  UNION ALL
  SELECT r.source,r.fact,r.tool_calls,r.at,1,r.tool_calls>0
  FROM tab_sources s CROSS JOIN ${schema}.statistics_request_details r ON r.source=s.source
  WHERE r.inherited IS NOT 1 AND r.at_ms IS NULL
  UNION ALL
  SELECT r.source,r.fact,r.tool_calls,r.at,1,r.tool_calls>0
  FROM tab_sources s CROSS JOIN ${schema}.statistics_request_details r ON r.source=s.source
  WHERE r.inherited IS NOT 1 AND r.at_ms<86400000
)`;
const detailedReceipts = (schema:string)=>`facts AS MATERIALIZED (
  SELECT r.source,r.fact,r.tool_calls,r.at,1 AS requests,r.tool_calls>0 AS tool_rounds
  FROM tab_sources s CROSS JOIN ${schema}.statistics_request_details r ON r.source=s.source
  WHERE r.inherited IS NOT 1
)`;

// Join local tables before combining shards. Joining a UNION view to a CTE
// can materialize and decode the entire request history before filtering.
export function usageFactsSql(db:Database.Database,mode:'lifetime'|'hour'|'grouped'){
  return statisticsSchemas(db).map(schema=>{
    const sql=mode==='hour'?detailedReceipts(schema):groupedReceipts(schema,mode==='lifetime');
    return `SELECT * FROM (WITH ${sql} SELECT * FROM facts)`;
  }).join(' UNION ALL ');
}

export function readTabRequestUsageReport(db: Database.Database, scope: TabUsageSourceScope, query: TabUsageReportQuery,
  turns?:SettledTurn[]): UsageReportPage {
  if (query.view==='interval') return {rows:[],next_offset:null};
  registerUsageReportTime(db,query.timezone);
  registerUsageAggregate(db);
  const path = paths[query.view];
  const depth = query.group?.length ?? 0;
  const flat = query.view==='models';
  const dimension = path[depth];
  const period = query.view==='total' ? "'全部'" : 'tab_usage_period(at,@period)';
  const keyword=flat ? null : query.filters?.label?.text || null;
  const params: Record<string,unknown> = {...scope,from:query.from??null,to:query.to??null,period:query.view,keyword};
  const groupScope = (query.group??[]).map((value,index) => {
    params['level'+index] = value;
    return `AND ${path[index]}=@level${index}`;
  }).join(' ');
  const groupedColumns = flat ? 'model,speed' : dimension;
  const labels = {
    period:`COALESCE(NULLIF(period,''),'时间未知')`, model:`COALESCE(NULLIF(model,''),'未知模型')`,
    speed:`COALESCE(NULLIF(speed,''),'未知速度')`, day:`COALESCE(NULLIF(day,''),'日期未知')`,
  };
  const label = labels[dimension];
  const detail = flat ? labels.speed : 'NULL';
  const at = !flat && ['period','day'].includes(dimension) && query.view!=='total' ? `NULLIF(${dimension},'')` : 'NULL';
  const expandable = !flat && depth+1<path.length;
  const group = `json_array(${[...Array.from({length:depth},(_,i)=>'@level'+i),groupedColumns].join(',')})`;
  // A local-day bucket can feed any coarser dimension. Hourly views
  // still need individual receipt times (including repeated DST hours).
  let source=usageFactsSql(db,query.view==='hour'?'hour':'grouped');
  // The current journal wins after a failed switch/rollback. Do not project
  // these settlements into account usage, which already has the API receipts.
  source+=` UNION ALL SELECT h.source,j.value,j.value->>'$.tool_calls',j.value->>'$.item_at',
    j.value->>'$.requests',j.value->>'$.tool_rounds' FROM retained_usage_turns h CROSS JOIN json_each(h.turns) j
    WHERE h.tab=@tab AND h.project IS @project AND h.owner IS @owner AND h.source<>@current`;
  if (turns?.length) {
    params.turns=JSON.stringify(turns);
    source+=` UNION ALL SELECT @current,value,json_extract(value,'$.tool_calls'),json_extract(value,'$.item_at'),
      json_extract(value,'$.requests'),json_extract(value,'$.tool_rounds') FROM json_each(@turns)`;
  }
  const sql = `${tabUsageSourcesSql}, facts AS (${source}), receipts AS (
    SELECT fact,tool_calls,at,requests,tool_rounds,
      COALESCE(json_extract(fact,'$.dimensions.model'),'') AS model,
      COALESCE(json_extract(fact,'$.dimensions.speed'),'') AS speed
    FROM facts
  ), buckets AS (
    SELECT *,tab_usage_period(at,'day') AS day,${period} AS period FROM receipts
  ), grouped AS (
    SELECT ${groupedColumns},tab_usage_aggregate(json_set(fact,'$.report_tools',tool_calls),requests,tool_rounds) AS usage
    FROM buckets WHERE (@from IS NULL OR day>=@from) AND (@to IS NULL OR (day<>'' AND day<=@to))
      AND (@keyword IS NULL OR instr(lower(day||' '||${labels.period}||' '||${labels.model}||' '||${labels.speed}),lower(@keyword))>0)
      ${groupScope} GROUP BY ${groupedColumns}
  ), report_rows AS (
    SELECT ${group} AS id,${label} AS label,${detail} AS detail,${at} AS at,usage,
      json_object('id',${group},'group',json(${group}),'kind','group','label',${label},'detail',${detail},
        'at',${at},'usage',json(usage),'expandable',json('${expandable}')) AS payload
    FROM grouped
  )`;
  const chronological = !flat && (dimension==='period' || dimension==='day');
  const pagination=keyword ? {...query,filters:{...query.filters,label:{...query.filters?.label,text:undefined}}} : query;
  return readUsageReportPage(db,sql,params,pagination,{filter:depth===0,defaultOrder:chronological?'at DESC,id DESC':'json_extract(usage,\'$.requests\') DESC,id ASC'});
}

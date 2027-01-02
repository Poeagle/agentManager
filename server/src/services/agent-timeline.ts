import { getDb } from '../db/index.js';
import type {
  AgentTimeline,
  CallTrace,
  CallReading,
  InsightQuery,
  TimelineEvent,
} from '../shared/request-insights.js';
import { agentDescriptors, agentContext, agentForSession, type AgentContext, type AgentSession } from './agents/index.js';
import { reportSource } from './session-statistics.js';
import { statisticsSchemas } from '../db/statistics-database.js';
import { tabUsageSourcesSql } from './session-usage-report.js';
import type { Fact } from './request-insights.js';

const maxPoints = 50_000,
  maxEvents = 50_000;
function trace(context: AgentContext) {
  try {
    return agentForSession(context.session).statistics.callTrace?.(context);
  } catch {
    return { calls: [], events: [], limited: true };
  }
}
type TraceReceipt={seq:number;at:number;model:string;tokens:string};
function uniqueCalls<R extends TraceReceipt,I>(rows:R[],traces:Iterable<{series:CallTrace;identity:I}>){
  const key=(model:string,input:number,read:number,output:number,second:number)=>JSON.stringify([model,input,read,output,second]);
  const byUsage=new Map<string,typeof rows>();
  for (const row of rows) {
    const t=JSON.parse(row.tokens);
    const k=key(row.model,t.input_tokens,t.cached_input_tokens,t.output_tokens,Math.floor(row.at/1000));
    if (!byUsage.has(k)) byUsage.set(k,[]);
    byUsage.get(k)!.push(row);
  }
  const matches=new Map<number,{row:R;tools?:number;identity?:I}>();
  for (const {series,identity} of traces) for (const c of series.calls) {
    if (c.turn || c.duration==null || !c.model || c.input==null || c.read==null || c.output==null) continue;
    const {input,read,output}=c;
    const model=c.requestModel ?? c.model;
    const start=c.at-c.duration;
    const second=Math.floor(start/1000);
    const candidates=[second-1,second,second+1].flatMap(t=>
      byUsage.get(key(model,input,read,output,t))??[]).filter(r=>Math.abs(r.at-start)<=1000);
    if (candidates.length!==1) {
      for (const row of candidates) matches.set(row.seq,{row});
      continue;
    }
    const row=candidates[0];
    matches.set(row.seq,matches.has(row.seq)||c.status!=='success'?{row}:{row,identity,tools:c.tools});
  }
  return matches;
}

// Pre-attribution API receipts only. Include already attributed neighbours in the
// candidate set, so a second pass cannot claim an ambiguous or reused observation.
export function repairTraceIdentity() {
  const db=getDb();
  const candidates=db.prepare(`SELECT DISTINCT j.account,j.actor,j.cwd FROM subscription_receipts j
    WHERE j.identity='api' AND j.telemetry IS NULL AND j.actor IS NOT NULL AND j.event NOT GLOB 'claude:*'
      AND j.requests=1 AND j.cwd<>'' LIMIT 128`).all() as {account:string;actor:string;cwd:string}[];
  const sessions=db.prepare(`SELECT s.id,s.agent_id,s.native_session_id,s.agent_environment_id,s.created_by_user_id,s.project_id
    FROM sessions s JOIN projects p ON s.project_id=p.id WHERE p.path=@cwd AND s.created_by_user_id=@actor
    AND s.agent_environment_id=@account AND s.native_session_id IS NOT NULL LIMIT 33`);
  const read=db.prepare(`SELECT seq,at,model,tokens,telemetry FROM subscription_receipts
    WHERE identity='api' AND account=@account AND actor=@actor AND cwd=@cwd AND requests=1
    ORDER BY at LIMIT 10001`);
  const save=db.prepare(`UPDATE subscription_receipts SET telemetry=? WHERE seq=? AND telemetry IS NULL
    AND identity='api' AND account=? AND actor=? AND cwd=? AND tokens=? AND model=? AND at=? AND event NOT GLOB 'claude:*'`);
  let changed=0;
  const known=new Set(agentDescriptors().map(a=>a.id));
  for(const scope of candidates){
    const bound=sessions.all(scope) as AgentSession[];
    if(!bound.length || bound.length>32) continue;
    const traces=[];
    for(const session of bound){
      if(!session.agent_id || !known.has(session.agent_id) || !session.id || !session.native_session_id) {traces.length=0;break;}
      if(!agentForSession(session).statistics.callTrace)continue;
      const ctx=agentContext(session);
      const series=trace(ctx);
      if(!series || series.limited) {traces.length=0;break;}
      traces.push({series,identity:{engine:session.agent_id,native:ctx.nativeId,project:session.project_id,tab:session.id}});
    }
    if(!traces.length)continue;
    const rows=read.all(scope) as (TraceReceipt & {telemetry:string|null})[];
    if(rows.length>10000)continue;
    const matches=uniqueCalls(rows,traces);
    db.transaction(()=>{
      for(const {row,identity,tools} of matches.values())if(identity && !row.telemetry)
        changed+=save.run(JSON.stringify({...identity,tools,origin:'平台内',evidence:'native-trace'}),row.seq,
          scope.account,scope.actor,scope.cwd,row.tokens,row.model,row.at).changes;
    })();
  }
  return changed;
}

// Reconcile only unique observations in the verified binding. Never assign a turn
// total to a request, or use time proximity alone as evidence of identity.
export function recoverTraceTools(ctx: AgentContext, series = trace(ctx)) {
  if (!ctx.session.id || !ctx.nativeId || !series?.calls.length) return 0;
  const db = getDb();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='subscription_receipts'").get()) return 0;
  const rows = db.prepare(`SELECT seq,at,model,tokens,telemetry FROM subscription_receipts
    WHERE telemetry IS NOT NULL AND identity IN ('api','attempt') AND json_extract(telemetry,'$.tab')=?
      AND telemetry->>'$.engine'=? AND telemetry->>'$.native'=? AND telemetry->>'$.project' IS ?
      AND requests=1 ORDER BY at DESC LIMIT 10001`).all(ctx.session.id,agentForSession(ctx.session).descriptor.id,
        ctx.nativeId,ctx.session.project_id??null) as {seq:number;at:number;model:string;tokens:string;telemetry:string}[];
  if (!rows.length || rows.length>10000) return 0;
  const matches=uniqueCalls(rows,[{series,identity:ctx}]);
  const save=db.prepare(`UPDATE subscription_receipts SET telemetry=json_set(telemetry,'$.tools',?)
    WHERE seq=? AND telemetry=? AND json_extract(telemetry,'$.tools') IS NULL AND identity='api'`);
  return db.transaction(()=>{
    let changed=0;
    for (const {row,tools} of matches.values()) if (tools!=null && JSON.parse(row.telemetry).tools==null)
      changed+=save.run(tools,row.seq,row.telemetry).changes;
    return changed;
  })();
}

// The existing repair worker handles still-bound pre-upgrade journals off the UI thread.
export async function repairTraceTools(signal: AbortSignal) {
  const db=getDb();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='subscription_receipts'").get()) return;
  if(signal.aborted)return;
  repairTraceIdentity();
  const sessions=db.prepare(`SELECT id,agent_id,native_session_id,agent_environment_id,created_by_user_id,project_id
    FROM sessions s WHERE native_session_id IS NOT NULL AND EXISTS (
      SELECT 1 FROM subscription_receipts WHERE telemetry IS NOT NULL AND identity IN ('api','attempt')
        AND json_extract(telemetry,'$.tab')=s.id AND telemetry->>'$.native'=s.native_session_id
        AND telemetry->>'$.engine'=s.agent_id AND telemetry->>'$.tools' IS NULL)
    ORDER BY s.rowid DESC LIMIT 128`).all() as AgentSession[];
  for (const session of sessions) {
    if (signal.aborted) break;
    if (agentForSession(session).statistics.callTrace) recoverTraceTools(agentContext(session));
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
}

// The caller owns the successful switch transaction. Never retain history bodies.
export function retainTrace(
  ctx: AgentContext,
  kind: 'brief' | 'new' | 'compact' | 'environment' | 'engine',
  target: string,
) {
  if (!ctx.nativeId || !ctx.session.id) return;
  const engine = agentForSession(ctx.session).descriptor.id;
  const source = reportSource(ctx)!.key;
  const at = Date.now();
  const events: TimelineEvent[] = kind === 'engine' ? [] : [{ at, kind }];
  if (engine !== target) events.push({ kind: 'engine', at, before: engine, after: target });
  const previous = trace(ctx);
  if (previous) {
    try { recoverTraceTools(ctx,previous); }
    catch { console.warn('Could not reconcile historical tool counts before archiving'); }
  }
  getDb()
    .prepare(
      `INSERT INTO tab_usage_transitions(tab,source,owner,project,at,events,trace)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(tab,source) DO NOTHING`,
    )
    .run(
      ctx.session.id,
      source,
      ctx.session.created_by_user_id ?? null,
      ctx.session.project_id ?? null,
      at,
      JSON.stringify({ engine, events }),
      previous ? JSON.stringify(previous) : null,
    );
}

// Use the same binding, ownership and retention checks for usage and context evolution.
export function* observedTraces(q: InsightQuery, ctx: AgentContext, current: string) {
  yield {
    source: current,
    engine: agentForSession(ctx.session).descriptor.id,
    trace: trace(ctx),
    events: [] as TimelineEvent[],
  };
  const rows = getDb()
    .prepare(
      `SELECT source,events,trace FROM tab_usage_transitions
    WHERE tab=? AND owner IS ? AND project IS ? AND source<>? AND at>=? ORDER BY at DESC LIMIT 65`,
    )
    .iterate(
      q.agent,
      ctx.session.created_by_user_id ?? null,
      ctx.session.project_id ?? null,
      current,
      q.from,
    ) as Iterable<{ source: string; events: string; trace: string | null }>;
  for (const row of rows) {
    const { engine, events } = JSON.parse(row.events) as { engine: string; events: TimelineEvent[] };
    yield {
      source: row.source,
      engine,
      events,
      trace: row.trace ? (JSON.parse(row.trace) as CallTrace) : undefined,
    };
  }
}

type Sample = CallReading & { source: string; engine?: string; turn?: true };
export function agentTimeline(
  q: InsightQuery,
  ctx: AgentContext,
  facts: Fact[],
  partial: boolean,
): AgentTimeline {
  const engine = agentForSession(ctx.session).descriptor.id;
  const { db, key: current, owner } = reportSource(ctx)!;
  const samples: Sample[] = [],
    events: TimelineEvent[] = [];
  const engines = new Map([[current, engine]]),
    detailed = new Set<string>();
  let limited = partial;
  // Only completed native operations, never the parallel platform acknowledgement.
  const compactions = db
    .prepare(
      `${tabUsageSourcesSql} ${statisticsSchemas(db)
        .map(
          (schema) => `
    SELECT DISTINCT e.occurred_at FROM tab_sources t CROSS JOIN ${schema}.session_statistics_events e USING(source)
    WHERE e.evidence='native' AND e.occurred_at>=@from AND e.occurred_at<@until
      AND json_extract(e.fact,'$.action')='compact' AND json_extract(e.fact,'$.state')='completed'
      AND json_extract(e.fact,'$.inherited') IS NOT 1`,
        )
        .join(' UNION ')} ORDER BY occurred_at DESC LIMIT ${maxEvents + 1}`,
    )
    .pluck()
    .all({
      current,
      tab: q.agent,
      owner,
      project: ctx.session.project_id ?? null,
      from: new Date(q.from).toISOString(),
      until: new Date(q.until).toISOString(),
    }) as string[];
  for (const iso of compactions) {
    const at = Date.parse(iso);
    if (at >= q.from && at < q.until) events.push({ at, kind: 'compact' });
  }

  const inside = ({ at }: { at: number }) => at >= q.from && at < q.until;
  function append(source: string, engine: string, series?: CallTrace) {
    if (!series) return;
    limited ||= series.limited;
    events.push(...series.events.filter(inside));
    if (!series.calls.length) return;
    detailed.add(source);
    for (const { requestModel: _requestModel, ...call } of series.calls)
      if (inside(call)) samples.push({ ...call, source, engine });
  }
  for (const entry of observedTraces(q, ctx, current)) {
    if (engines.size > 64) {
      limited = true;
      break;
    }
    engines.set(entry.source, entry.engine);
    events.push(...entry.events.filter(inside));
    append(entry.source, entry.engine, entry.trace);
  }
  // Prefer observed calls for a source; never add its settlements to the same series.
  for (const f of facts) {
    const source = f.source;
    if (!source || detailed.has(source) || !inside(f)) continue;
    samples.push({
      at: f.at,
      source,
      model: f.model,
      tools: f.tools,
      engine: f.engine ?? engines.get(source),
      ...(f.settled ? { turn: true, requests: f.requests } : {}),
      input: f.tokens.input_tokens ?? null,
      read: f.tokens.cached_input_tokens ?? null,
      output: f.tokens.output_tokens ?? null,
      cost: f.cost?.amount,
      unit: f.cost?.unit,
      duration: f.timing?.duration,
      retry: f.timing?.retry,
      status: f.timing?.status === 'unknown' ? undefined : f.timing?.status,
    });
  }
  samples.sort((a, b) => a.at - b.at);
  limited ||= samples.length > maxPoints;
  let segment = 0,
    prev: Sample | undefined;
  const calls: AgentTimeline['calls'] = [];
  for (const item of samples.slice(-maxPoints)) {
    const { source, ...call } = item;
    const { at, model, input, read } = call;
    if (source !== prev?.source) {
      segment++;
      if (prev) events.push({ at, kind: 'session' });
    }
    if (prev?.model && model && prev.model !== model)
      events.push({ at, kind: 'model', before: prev.model, after: model });
    if (call.status === 'failed' || call.status === 'interrupted') events.push({ at, kind: call.status });
    if (call.retry) events.push({ at, kind: 'retry' });
    // Unlike billing components, non-hits include writes: input = read + fresh.
    const valid = input != null && read != null && read >= 0 && read <= input;
    calls.push({ ...call, read: valid ? read : null, fresh: valid ? input - read : null, segment });
    prev = item;
  }
  events.sort((a, b) => a.at - b.at);
  return { calls, events: events.slice(-maxEvents), limited: limited || events.length > maxEvents };
}

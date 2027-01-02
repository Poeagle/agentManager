import { getDb } from '../db/index.js';
import type {
  AgentTimeline,
  CallTrace,
  CallReading,
  InsightQuery,
  TimelineEvent,
} from '../shared/request-insights.js';
import { agentForSession, type AgentContext } from './agents/index.js';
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
    for (const call of series.calls) if (inside(call)) samples.push({ ...call, source, engine });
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

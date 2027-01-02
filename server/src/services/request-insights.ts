import {
  scopes,
  reportDimensions,
  facets,
  intervals,
  type Facet,
  type Group,
  type InsightMetrics,
  type InsightQuery,
  type InsightReport,
  type InsightRow,
} from '../shared/request-insights.js';
import { getDb } from '../db/index.js';
import { keyInventory, upstreamRows } from './agents/api-keys.js';
import { apiUsageHistory } from './agents/api-usage-history.js';
import {
  unindexedGatewayReceipt,
  gatewayIdentity,
  gatewayEvidence,
  receiptDigest,
  type RequestTiming,
  type ReceiptCost,
} from './agents/gateway-receipts.js';
import { agentDescriptors, dailyLedger, usageTimezone, usageReceipts } from './agents/index.js';

import { insightAgents, scopedReceipts, type InsightAccess } from './scoped-insights.js';
import { agentTimeline } from './agent-timeline.js';
import { quotaShare } from '../shared/account-metrics.js';
import { insightLimit } from './insight-cache.js';
const day = 86400000;
const cap = 50000;
export function parseInsights(input: Record<string, unknown>, now = Date.now()): InsightQuery | null {
  const {
    scope = 'upstream',
    group,
    timeline,
    breakdowns,
    interactive,
    interval = 'auto',
    from = now - day,
    until = now + 1,
    page = 1,
    limit = 30,
    multi,
    ...filters
  } = input;
  if (
    (interactive !== undefined && (interactive !== '1' || breakdowns !== '1')) ||
    (breakdowns !== undefined && (breakdowns !== '1' || timeline !== undefined || group !== undefined)) ||
    (timeline !== undefined &&
      (timeline !== '1' ||
        multi !== undefined ||
        scope !== 'tab' ||
        !filters.agent ||
        Object.keys(filters).length !== 1)) ||
    !scopes.some((s) => s === scope) ||
    (group !== undefined && ![...facets, 'key', 'upstream'].some((g) => g === group)) ||
    !intervals.some((i) => i === interval) ||
    ![from, until, page, limit].every((v) => /^\d+$/.test(String(v)) && Number.isSafeInteger(Number(v))) ||
    +String(from) >= +String(until) ||
    +String(until) > now + day ||
    +String(page) < 1 ||
    +String(limit) < 1 ||
    +String(limit) > 100
  )
    return null;
  const query: InsightQuery = {
    ...(interactive === '1' ? { interactive: true as const } : {}),
    ...(breakdowns === '1' ? { breakdowns: true as const } : {}),
    ...(timeline === '1' ? { timeline: true as const } : {}),
    scope: scope as InsightQuery['scope'],
    group: group as InsightQuery['group'],
    interval: interval as InsightQuery['interval'],
    from: Number(from),
    until: Number(until),
    timezone: scope === 'upstream' ? usageTimezone() : 'Asia/Shanghai',
    page: Number(page),
    limit: Number(limit),
  };
  for (const [k, v] of Object.entries(filters)) {
    if (typeof v !== 'string' || !v || v.length > 512 || ![...facets, 'key', 'upstream'].includes(k))
      return null;
    Object.assign(query, { [k]: v });
  }
  if (multi !== undefined) {
    if (typeof multi !== 'string' || multi.length > 6000) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(multi);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    query.multi = {};
    for (const [k, ids] of Object.entries(parsed)) {
      if (
        ![...facets, 'key', 'upstream'].includes(k) ||
        k in filters ||
        (scope === 'tab' && k === 'agent') ||
        ((scope === 'mine' || scope === 'tab') && ['key', 'user', 'upstream'].includes(k)) ||
        !Array.isArray(ids) ||
        !ids.length ||
        ids.length > 100 ||
        !ids.every((id) => typeof id === 'string' && id.length > 0 && id.length <= 512)
      )
        return null;
      Object.assign(query.multi, { [k]: [...new Set(ids)] });
    }
  }
  return query;
}
export type Fact = Partial<Record<Facet, string>> & {
  id: string;
  weeklyQuota?: number | null;
  unbound?: boolean;
  quotaConflict?: boolean;
  /** Matched subscription ledger cost. Null: unverified. Absent: not a native subscription. */
  quotaWeight?: number | null;
  at: number;
  key: string;
  requests: number;
  tokens: Record<string, number | null>;
  cost?: ReceiptCost;
  engineGroup?: string;
  timing?: Partial<RequestTiming>;
  tools?: number;
  settled?: boolean;
  observed?: Fact[];
  detailOnly?: boolean;
  turnTools?: number;
  source?: string;
};
const ratio = (a: number | null, b: number | null, k = 1) =>
  a != null && b != null && b > 0 ? (k * a) / b : null;
function aggregate(rows: Fact[], span: number, whole = false): InsightMetrics {
  let requests = 0,
    success = 0,
    failed = 0,
    throttled = 0,
    interrupted = 0,
    priced = 0,
    timed = 0,
    retries = 0,
    retryKnown = 0;
  let input: number | null = null,
    read: number | null = null,
    write: number | null = null,
    output: number | null = null,
    reasoning: number | null = null,
    total: number | null = null,
    tools: number | null = null,
    fresh: number | null = null,
    cost: number | null = null,
    inputCost: number | null = null,
    cacheCost: number | null = null,
    outputCost: number | null = null,
    cached = 0,
    counted = 0,
    knownInput = 0,
    knownRead = 0;
  let missingTools=false;
  let quotaAccount: string | undefined,
    quotaMixed = false;
  let weeklyQuota: number | null | undefined,
    missingQuota = false;
  let unit: string | undefined,
    mixed = false;
  let duration = 0,
    generated = 0,
    elapsed = 0;
  const times: number[] = [],
    edges: number[] = [];
  for (const row of rows) {
    const { cost: price, requests: n, tokens: t } = row;
    const w = row.timing?.write ?? t.cache_write_tokens;
    if (t.input_tokens != null) input = (input ?? 0) + t.input_tokens;
    if (t.cached_input_tokens != null) read = (read ?? 0) + t.cached_input_tokens;
    if (w != null) write = (write ?? 0) + w;
    if (t.output_tokens != null) output = (output ?? 0) + t.output_tokens;
    if (t.reasoning_output_tokens != null) reasoning = (reasoning ?? 0) + t.reasoning_output_tokens;
    if (t.total_tokens != null) {
      counted += n;
      total = (total ?? 0) + t.total_tokens;
    }
    if (t.input_tokens != null && t.cached_input_tokens != null) {
      cached += n;
      knownInput += t.input_tokens;
      knownRead += t.cached_input_tokens;
      fresh = (fresh ?? 0) + Math.max(0, t.input_tokens - t.cached_input_tokens - (w ?? 0));
    }
    const calls = row.tools ?? (whole ? row.turnTools : undefined);
    if (calls != null) tools = (tools ?? 0) + calls;
    else missingTools=true;
    const b = price?.breakdown;
    if (b?.input != null) inputCost = (inputCost ?? 0) + b.input;
    if (b?.cache != null) cacheCost = (cacheCost ?? 0) + b.cache;
    if (b?.output != null) outputCost = (outputCost ?? 0) + b.output;
    if (row.weeklyQuota !== undefined) {
      const id = row.account ?? row.key;
      quotaAccount ??= id;
      if (id !== quotaAccount) quotaMixed = true;
    }
    if (row.weeklyQuota === null) {
      missingQuota = true;
      weeklyQuota ??= null;
    } else if (row.weeklyQuota != null) weeklyQuota = (weeklyQuota ?? 0) + row.weeklyQuota;
    requests += n;
    if (price?.amount != null) {
      cost = (cost ?? 0) + price.amount;
      priced += n;
      unit ??= price.unit;
      if (unit !== price.unit) mixed = true;
    }
    if (!row.timing && !row.observed) continue;
    for (const { tokens: t, timing: m, at } of row.observed ?? [row]) {
      if (!m) continue;
      if (m.status === 'success') success++;
      if (m.status === 'failed') failed++;
      if (m.http === 429) throttled++;
      if (m.status === 'interrupted') interrupted++;
      if (m.retry != null) {
        retryKnown++;
        if (m.retry > 0) retries++;
      }
      if (m.duration == null) continue;
      if (m.ttft != null) {
        times.push(m.ttft);
        if (t.output_tokens != null && m.duration > m.ttft) {
          generated += t.output_tokens;
          elapsed += m.duration - m.ttft;
        }
      }
      duration += m.duration;
      timed++;
      if (m.stream != null && m.duration > 0) edges.push(at, -(at + m.duration));
    }
  }
  // Half-open lifetimes: end before start at the same timestamp.
  let active = 0,
    peak = 0;
  for (const edge of edges.sort((a, b) => Math.abs(a) - Math.abs(b) || a - b)) {
    active += edge < 0 ? -1 : 1;
    peak = Math.max(peak, active);
  }
  times.sort((a, b) => a - b);
  const percentile = (p: number) => times[Math.ceil(p * times.length) - 1] ?? null;
  // Most ranges use a single unit. Allocate currency groups only on mixed totals.
  const units = new Map<string, Fact[]>();
  if (mixed)
    for (const row of rows) {
      if (row.cost?.amount == null) continue;
      const key = row.cost.unit;
      if (!units.has(key)) units.set(key, []);
      units.get(key)!.push(row);
    }
  const known = success + failed + interrupted;
  return {
    requests,
    cached,
    counted,
    tools,
    toolsPartial: tools!=null && missingTools || undefined,
    weeklyQuota: quotaMixed ? null : weeklyQuota,
    weeklyQuotaMixed: quotaMixed || undefined,
    weeklyQuotaPartial: !quotaMixed && missingQuota && weeklyQuota != null ? true : undefined,
    unit: mixed ? undefined : unit,
    // A unit bucket contains only its own priced receipts. Its denominators must
    // never include another currency's requests or an unpriced receipt.
    ...(mixed && {
      costByUnit: [...units.keys()].sort().map((unit) => {
        const { cost, inputCost, cacheCost, outputCost, costPerRequest, perMillion, priced } = aggregate(
          units.get(unit)!,
          span,
        );
        return { unit, cost, inputCost, cacheCost, outputCost, costPerRequest, perMillion, priced };
      }),
    }),
    total,
    fresh,
    input,
    read,
    write,
    output,
    reasoning,
    hit: ratio(knownRead, knownInput, 100),
    cost,
    inputCost,
    cacheCost,
    outputCost,
    costPerRequest: priced === requests ? ratio(cost, requests) : null,
    perMillion: priced === requests && counted === requests ? ratio(cost, total, 1e6) : null,
    priced,
    mixed,
    success,
    failed,
    throttled,
    interrupted,
    unknown: requests - known,
    retries: retryKnown ? retries : null,
    successRate: ratio(success, known, 100),
    throttleRate: ratio(throttled, known, 100),
    interruptRate: ratio(interrupted, known, 100),
    retryRate: ratio(retries, retryKnown, 100),
    ttft: ratio(
      times.reduce((s, n) => s + n, 0),
      times.length,
    ),
    p50: percentile(0.5),
    p95: percentile(0.95),
    tps: ratio(generated, elapsed, 1000),
    duration: ratio(duration, timed),
    rpm: ratio(requests, span, 60000),
    tpm: ratio(total, span, 60000),
    peak: edges.length ? peak : null,
    timed,
  };
}
// Calendar boundaries use the platform reporting timezone (server local), not 24-hour arithmetic.
function bucket(at: number, interval: InsightReport['interval'], beijing: boolean) {
  if (interval === 'request' || interval === 'turn') return [at, at + 1];
  if (beijing && interval !== 'minute' && interval !== 'hour') {
    const offset = 28800000,
      d = new Date(at + offset);
    d.setUTCHours(0, 0, 0, 0);
    if (interval === 'month') d.setUTCDate(1);
    if (interval === 'week') d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    const start = d.getTime() - offset;
    if (interval === 'month') d.setUTCMonth(d.getUTCMonth() + 1);
    else d.setUTCDate(d.getUTCDate() + (interval === 'week' ? 7 : 1));
    return [start, d.getTime() - offset];
  }
  const d = new Date(at);
  if (interval === 'minute' || interval === 'hour') {
    const start =
      at - d.getMilliseconds() - 1000 * d.getSeconds() - (interval === 'hour' ? 60000 * d.getMinutes() : 0);
    return [start, start + (interval === 'minute' ? 60000 : 3600000)];
  }
  d.setHours(0, 0, 0, 0);
  if (interval === 'month') d.setDate(1);
  if (interval === 'week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  const start = d.getTime();
  if (interval === 'month') d.setMonth(d.getMonth() + 1);
  else d.setDate(d.getDate() + (interval === 'week' ? 7 : 1));
  return [start, d.getTime()];
}
// Name the activity visible in this window, not the start time of the original conversation.
function activityNames(
  query: InsightQuery,
  selected: Fact[],
  available: Fact[],
  options: InsightReport['options'],
  groups: InsightReport['groups'],
  names: InsightReport['names'],
) {
  const clock = new Intl.DateTimeFormat('sv-SE', {
    timeZone: query.timezone,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  for (const field of ['turn', 'session'] as const) {
    const ids = new Set(options[field]);
    if (query[field]) ids.add(query[field]);
    if (query.group === field) for (const group of groups) ids.add(group.id);
    if (!ids.size) continue;
    const activity = new Map<string, { first: Fact; last: number; agent?: string; model?: string }>();
    for (const row of selected) {
      const id = row[field];
      if (!id || !ids.has(id)) continue;
      const item = activity.get(id);
      if (!item) activity.set(id, { first: row, last: row.at, agent: row.agent, model: row.model });
      else {
        item.last = row.at;
        if (item.agent !== row.agent) item.agent = undefined;
        if (item.model !== row.model) item.model = undefined;
      }
    }
    // Alternative options still need readable names when a filter excludes their rows.
    const visible = available.length ? new Set(activity.keys()) : undefined;
    for (const row of available) {
      const id = row[field];
      if (!id || visible?.has(id) || !ids.has(id)) continue;
      const entry = activity.get(id);
      if (!entry || row.at < entry.first.at)
        activity.set(id, { first: row, last: row.at, agent: row.agent, model: row.model });
    }
    const labels = new Map<string, string>();
    const counts = new Map<string, number>();
    for (const [id, { first, last, agent, model }] of activity) {
      const start = clock.format(first.at),
        end = clock.format(last);
      const range =
        start === end ? start : start + '–' + (start.slice(0, 5) === end.slice(0, 5) ? end.slice(-8) : end);
      const name = agent && names.agent && Object.hasOwn(names.agent, agent) ? names.agent[agent] : undefined;
      const label = [name, range, !name && model].filter(Boolean).join(' · ');
      const n = (counts.get(label) ?? 0) + 1;
      counts.set(label, n);
      labels.set(id, n === 1 ? label : `${label} (${n})`);
    }
    names[field] = { ...names[field], ...Object.fromEntries(labels) };
    if (query.group === field) for (const group of groups) group.name = labels.get(group.id) ?? group.name;
  }
}
// Bound the response, not the time horizon. Keep real rows (including bucket
// membership), with both endpoints and local extrema of every plotted series.
const maxPoints = 5000;
const plotted = [
  'input',
  'read',
  'fresh',
  'write',
  'output',
  'hit',
  'requests',
  'cost',
  'total',
  'tools',
  'weeklyQuota',
] as const;
// Sampling only needs the plotted counters, not percentiles, currencies or concurrency.
function eventsFor(rows: Fact[]) {
  const events = new Set<string>();
  for (const row of rows) {
    if (row.timing?.retry) events.add('重试');
    if (row.status === 'failed') events.add('失败');
    if (row.status === 'interrupted') events.add('中断');
  }
  return [...events];
}

function envelope(rows: Fact[]) {
  if (rows.length !== 1) return aggregate(rows, 0);
  const f = rows[0],
    t = f.tokens,
    input = t.input_tokens,
    read = t.cached_input_tokens,
    write = f.timing?.write ?? t.cache_write_tokens;
  return {
    input,
    read,
    write,
    fresh: input == null || read == null ? null : Math.max(0, input - read - (write ?? 0)),
    output: t.output_tokens,
    hit: ratio(read, input, 100),
    requests: f.requests,
    cost: f.cost?.amount,
    weeklyQuota: f.weeklyQuota,
    total: t.total_tokens,
    tools: f.tools,
  };
}
function sampleBuckets<T>(buckets: T[], records: (bucket: T) => Fact[]): T[] {
  if (buckets.length <= maxPoints) return buckets;
  const keep = new Set([0, buckets.length - 1]);
  const windows = Math.floor((maxPoints - 2) / (2 * plotted.length + 1));
  const step = Math.ceil((buckets.length - 2) / windows);
  for (let i = 1; i < buckets.length - 1; i += step) {
    const low = new Float64Array(plotted.length).fill(Infinity);
    const high = new Float64Array(plotted.length).fill(-Infinity);
    const min = new Int32Array(plotted.length).fill(i);
    const max = new Int32Array(plotted.length).fill(i);
    keep.add(i);
    for (let j = i; j < Math.min(i + step, buckets.length - 1); j++) {
      const point = envelope(records(buckets[j]));
      for (let k = 0; k < plotted.length; k++) {
        const v = point[plotted[k]];
        if (v == null) continue;
        if (v < low[k]) {
          low[k] = v;
          min[k] = j;
        }
        if (v > high[k]) {
          high[k] = v;
          max[k] = j;
        }
      }
    }
    for (const index of min) keep.add(index);
    for (const index of max) keep.add(index);
  }
  const remaining = maxPoints - keep.size;
  for (let i = 0; i < remaining; i++) keep.add(Math.floor(((i + 0.5) * buckets.length) / remaining));
  return buckets.filter((_, i) => keep.has(i));
}
// Many consecutive native receipts belong to the same session. Fold only
// additive rows with identical grouping keys and missing-value masks. Timed
// calls need individual edges/percentiles and always stay intact.
function compactRanks(rows: Fact[]) {
  if (rows.length < 48) return rows;
  const last = new Map<string, Fact>();
  const result: Fact[] = [];
  for (const f of rows) {
    const t = f.tokens,
      c = f.cost,
      b = c?.breakdown;
    if (
      !f.session ||
      f.timing ||
      f.observed ||
      f.turnTools != null ||
      f.settled ||
      t.input_tokens == null ||
      t.cached_input_tokens == null ||
      t.total_tokens == null ||
      t.input_tokens < t.cached_input_tokens + (t.cache_write_tokens ?? 0)
    ) {
      result.push(f);
      continue;
    }
    const prev = last.get(f.session);
    if (
      prev &&
      (prev.tools == null) === (f.tools == null) &&
      prev.model === f.model &&
      prev.project === f.project &&
      prev.agent === f.agent &&
      prev.account === f.account &&
      prev.engine === f.engine &&
      prev.engineGroup === f.engineGroup &&
      prev.key === f.key &&
      prev.user === f.user &&
      prev.origin === f.origin &&
      prev.cost?.unit === c?.unit &&
      (prev.cost?.amount == null) === (c?.amount == null) &&
      typeof prev.weeklyQuota === typeof f.weeklyQuota &&
      !!prev.cost?.breakdown === !!b &&
      (prev.cost?.breakdown?.input == null) === (b?.input == null) &&
      (prev.cost?.breakdown?.output == null) === (b?.output == null) &&
      (prev.cost?.breakdown?.cache == null) === (b?.cache == null)
    ) {
      const v = prev.tokens;
      prev.requests += f.requests;
      v.input_tokens! += t.input_tokens;
      v.cached_input_tokens! += t.cached_input_tokens;
      v.total_tokens! += t.total_tokens;
      if (t.output_tokens != null) v.output_tokens = (v.output_tokens ?? 0) + t.output_tokens;
      if (t.cache_write_tokens != null)
        v.cache_write_tokens = (v.cache_write_tokens ?? 0) + t.cache_write_tokens;
      if (t.reasoning_output_tokens != null)
        v.reasoning_output_tokens = (v.reasoning_output_tokens ?? 0) + t.reasoning_output_tokens;
      if (f.tools != null) prev.tools = (prev.tools ?? 0) + f.tools;
      if (f.weeklyQuota != null) prev.weeklyQuota! += f.weeklyQuota;
      if (c?.amount != null) prev.cost!.amount! += c.amount;
      if (b) {
        const target = prev.cost!.breakdown!;
        if (b.input != null) target.input += b.input;
        if (b.cache != null) target.cache += b.cache;
        if (b.output != null) target.output += b.output;
      }
    } else {
      const copy = { ...f, tokens: { ...t }, cost: c && { ...c, breakdown: b && { ...b } } };
      last.set(f.session, copy);
      result.push(copy);
    }
  }
  return result;
}

export function summarizeInsights(
  query: InsightQuery,
  keys: InsightReport['keys'],
  facts: Fact[],
  partial = false,
  names: InsightReport['names'] = {},
): InsightReport {
  const keyInfo = new Map(keys.map((k) => [k.id, k]));
  const sets = new Map(facets.map((k) => [k, new Set<string>()]));
  const available: Fact[] = [];
  const candidateKeys = new Set<string>();
  const pair = query.interactive || query.group === 'provider' || query.provider || query.multi?.provider;
  const providerNames: Record<string, string> = {};
  const providerIds = new Map<string, Map<string, string>>();
  function provider(f: Fact) {
    const id = f.account ?? (f.key && keyInfo.has(f.key) ? f.key : '');
    const model = f.model ?? '';
    let models = providerIds.get(id);
    if (!models) providerIds.set(id, (models = new Map()));
    let value = models.get(model);
    if (!value) {
      value = JSON.stringify([id, model]);
      models.set(model, value);
      const name =
        (id &&
          (Object.hasOwn(names.account ?? {}, id) ? names.account![id] : (keyInfo.get(id)?.name ?? id))) ||
        '未归属';
      providerNames[value] = name + ' · ' + (model || '未记录模型');
    }
    return value;
  }
  // A row with one failed predicate can still be selected in that dimension.
  const alternatives = new Map<Group, Fact[]>();
  const interactiveGroups: Group[] = ['project', 'user', 'provider', 'model', 'engine', 'origin'];
  if (query.scope !== 'upstream') interactiveGroups.push('account');
  if (query.scope === 'upstream') interactiveGroups.push('key', 'upstream');
  // Upstream key windows have already been restricted (including historical aliases).
  const dimensions: readonly Group[] = query.scope === 'upstream' ? facets : [...facets, 'upstream', 'key'];
  const filters = dimensions.flatMap((field) => {
    const ids = query.multi?.[field] ?? (query[field] ? [query[field]!] : []);
    return ids.length ? [{ field, values: new Set(ids) }] : [];
  });
  const {
    origin,
    model,
    engine,
    account,
    session,
    project,
    agent,
    user,
    effort,
    turn,
    status,
    context,
    cacheState,
  } = Object.fromEntries(sets) as Record<Facet, Set<string>>;
  const dimensionId = (f:Fact,field:Group) => field==='upstream' ? keyInfo.get(f.key)?.upstream :
    field==='engine' ? f.engine ?? f.engineGroup : f[field];
  const all = facts
    .filter((f) => {
      if (f.at < query.from || f.at >= query.until) return false;
      if (pair) f.provider = provider(f);
      const input = f.tokens.input_tokens;
      if (input != null) f.context = input < 32000 ? '<32K' : input < 128000 ? '32K–128K' : '≥128K';
      if (f.tokens.cached_input_tokens != null)
        f.cacheState = f.tokens.cached_input_tokens ? '命中' : '未命中';
      f.status = f.timing?.status ?? 'unknown';
      // A picker's alternatives must satisfy every *other* active filter.
      // More than one mismatch means this row cannot contribute to any picker.
      let mismatch: Group | undefined;
      for (const { field, values } of filters) {
        if (values.has(dimensionId(f,field) ?? '')) continue;
        if (mismatch) return false;
        mismatch = field;
      }
      if (!mismatch || mismatch === 'key' || mismatch === 'upstream') candidateKeys.add(f.key);
      if (mismatch === 'session' || mismatch === 'turn') available.push(f);
      if (mismatch) {
        if (query.interactive && !f.detailOnly && interactiveGroups.includes(mismatch)) {
          let rows = alternatives.get(mismatch);
          if (!rows) alternatives.set(mismatch, (rows = []));
          rows.push(f);
        }
        const alternative=dimensionId(f,mismatch);
        if (mismatch !== 'key' && mismatch !== 'upstream' && alternative)
          sets.get(mismatch)!.add(alternative);
      } else {
        if (pair && f.provider) sets.get('provider')!.add(f.provider);
        if (f.origin) origin.add(f.origin);
        if (f.model) model.add(f.model);
        if (f.engine || f.engineGroup) engine.add((f.engine ?? f.engineGroup)!);
        if (f.account) account.add(f.account);
        if (f.session) session.add(f.session);
        if (f.project) project.add(f.project);
        if (f.agent) agent.add(f.agent);
        if (f.user) user.add(f.user);
        if (f.effort) effort.add(f.effort);
        if (f.turn) turn.add(f.turn);
        if (f.status) status.add(f.status);
        if (f.context) context.add(f.context);
        if (f.cacheState) cacheState.add(f.cacheState);
      }
      return !mismatch;
    })
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const matching = all.some((r) => r.detailOnly) ? all.filter((r) => !r.detailOnly) : all;
  const options = Object.fromEntries(
    [...sets].map(([k, s]) => [k, [...s].sort().slice(0, 1000)]),
  ) as InsightReport['options'];
  if (options.engine.length && (query.interactive || query.group === 'engine')) {
    const labels = agentDescriptors()
      .filter((d) => engine.has(d.id))
      .map((d) => [d.id, d.label]);
    names = { ...names, engine: Object.fromEntries(labels) };
  }
  if (pair) {
    const visible = new Set([
      ...options.provider,
      ...(query.multi?.provider ?? []),
      ...(query.provider ? [query.provider] : []),
    ]);
    names = {
      ...names,
      provider: Object.fromEntries(
        [...visible].filter((id) => providerNames[id]).map((id) => [id, providerNames[id]]),
      ),
    };
  }
  const span = query.until - (query.from || matching[0]?.at || 0);
  const interval =
    query.interval !== 'auto'
      ? query.interval
      : query.session && matching.length <= 1500 && matching.every((r) => !r.settled && r.requests === 1)
        ? 'request'
        : span <= 3600000
          ? 'minute'
          : span <= day * 10
            ? 'hour'
            : span <= day * 550
              ? 'day'
              : 'month';
  // Never infer turn boundaries from spacing; never split a settlement into synthetic calls.
  const unplaced: Fact[] = [];
  let omittedRequests = 0;
  const fine = interval === 'request' || interval === 'minute';
  const selected = all.filter((r) => {
    if (r.detailOnly) return fine;
    const eligible =
      interval === 'turn'
        ? r.settled || !!r.turn
        : interval === 'request' || interval === 'minute'
          ? !r.settled && r.requests === 1
          : true;
    if (!eligible) {
      omittedRequests += Math.max(0, r.requests - (r.observed?.length ?? 0));
      if (!r.observed) unplaced.push(r);
    }
    return eligible;
  });
  const turns = new Map<string, number>();
  let dimension = query.group;
  const groupId = (f: Fact) =>
    (dimension && dimensionId(f,dimension)) || '';
  const groups = new Map<number, Fact[]>(),
    byKey = new Map<string, Fact[]>();
  // Projection gaps affect the time series, never the scope, totals or facets.
  for (const row of matching) {
    if (row.key) {
      if (!byKey.has(row.key)) byKey.set(row.key, []);
      byKey.get(row.key)!.push(row);
    }
  }
  const ordinal = interval === 'request';
  if (!ordinal)
    for (const row of selected) {
      const at =
        interval === 'minute'
          ? Math.floor(row.at / 60000) * 60000
          : interval === 'hour' && query.scope !== 'upstream'
            ? Math.floor(row.at / 3600000) * 3600000
            : interval === 'day' && query.scope !== 'upstream'
              ? Math.floor((row.at + 28800000) / day) * day - 28800000
              : bucket(row.at, interval, query.scope !== 'upstream')[0];
      // Ordinal requests can share the same millisecond. Calendar buckets still aggregate.
      let index = interval === 'turn' ? groups.size : at;
      if (interval === 'turn' && !row.settled) {
        const key = JSON.stringify([row.engine, row.account, row.agent, row.session, row.turn]);
        index = turns.get(key) ?? index;
        turns.set(key, index);
      }
      if (!groups.has(index)) groups.set(index, []);
      groups.get(index)!.push(row);
    }
  // Keep ordinal requests in the sorted array. Only materialize the sampled rows.
  const visibleBuckets = ordinal
    ? sampleBuckets(selected, (row) => [row]).map((row, i): [number, Fact[]] => [i, [row]])
    : sampleBuckets([...groups], ([, rows]) => rows);
  const points: InsightReport['points'] = visibleBuckets.map(([index, rows]) => {
    const start = interval === 'request' || interval === 'turn' ? rows[0].at : index;
    const at = Math.max(start, query.from),
      until =
        interval === 'turn'
          ? rows.at(-1)!.at + 1
          : Math.min(query.until, bucket(start, interval, query.scope !== 'upstream')[1]);
    const events = eventsFor(rows);
    return {
      at,
      until,
      ...aggregate(rows, interval === 'request' || interval === 'turn' ? 0 : until - at, interval === 'turn'),
      events,
    };
  });
  const comparison = keys.flatMap((k) =>
    byKey.has(k.id) ? [{ key: k.id, name: k.name, ...aggregate(byKey.get(k.id)!, span) }] : [],
  );
  const count = interval === 'turn' ? groups.size : selected.length;
  const page = Math.min(query.page, Math.ceil(count / query.limit) || 1);
  const rows =
    interval === 'turn'
      ? [...groups.values()]
          .reverse()
          .slice((page - 1) * query.limit, page * query.limit)
          .map((records): InsightRow => {
            const first = records[0];
            const shared = Object.fromEntries(
              facets.filter((k) => records.every((r) => r[k] === first[k])).map((k) => [k, first[k]]),
            );
            return {
              ...shared,
              id: first.id,
              at: first.at,
              key: records.every((r) => r.key === first.key) ? first.key : '',
              settled: first.settled,
              ...aggregate(records, 0, true),
            };
          })
      : detailPage(selected, page);
  function detailPage(records: Fact[], number: number) {
    const end = records.length - (number - 1) * query.limit;
    return records
      .slice(Math.max(0, end - query.limit), end)
      .reverse()
      .map((f): InsightRow => {
        const { at, key, id, timing } = f;
        return {
          at,
          key,
          id,
          ...Object.fromEntries(facets.map((k) => [k, f[k]])),
          settled: f.settled,
          engineReason: f.engine ? undefined : f.engineGroup,
          http: timing?.http,
          retry: timing?.retry,
          ...aggregate([f], 0),
        };
      });
  }
  function groupName(id: string) {
    const map = dimension && dimension !== 'key' && dimension !== 'upstream' ? names[dimension] : undefined;
    const name =
      dimension === 'key' ? keyInfo.get(id)?.name : map && Object.hasOwn(map, id) ? map[id] : undefined;
    if (!id && dimension === 'engine') return '未记录 Agent';
    return id ? (name ?? id) : '未归属';
  }
  function rank(entries: Map<string, Fact[]>, period: number, limit: number, whole = false) {
    return [...entries]
      .map(([id, records]) => ({ id, name: groupName(id), ...aggregate(records, period, whole) }))
      .sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || b.requests - a.requests)
      .slice(0, limit);
  }
  function distribution(records: Fact[]) {
    const entries = new Map<string, Fact[]>();
    for (const f of records) {
      const id = groupId(f);
      const group = entries.get(id);
      if (group) group.push(f);
      else entries.set(id, [f]);
    }
    return entries;
  }
  const breakdowns: InsightReport['breakdowns'] = query.breakdowns ? {} : undefined;
  const requested = query.breakdowns
    ? (query.interactive ? interactiveGroups : reportDimensions).filter((k) => {
        if (k === 'key' || k === 'upstream')
          return keys.length && query.scope !== 'mine' && query.scope !== 'tab';
        if (k === 'user' && (query.scope === 'mine' || query.scope === 'tab')) return false;
        return options[k].length > 0;
      })
    : dimension
      ? [dimension]
      : [];
  // All rankings use the complete filtered period, before sampling and pagination.
  // Reuse a single distribution at a time, even for a high-cardinality session key.
  const rankings = new Map<Group, { groups: InsightReport['groups']; moreGroups: boolean }>();
  const rankBuckets = breakdowns ? visibleBuckets.map(([, records]) => compactRanks(records)) : [];
  const rankRows = !breakdowns
    ? matching
    : !ordinal &&
        interval !== 'turn' &&
        visibleBuckets.length === groups.size &&
        selected.length === matching.length &&
        matching === all
      ? rankBuckets.flat()
      : compactRanks(matching);
  const choices: InsightReport['choices'] = query.interactive ? {} : undefined;
  for (dimension of requested) {
    const entries = distribution(rankRows);
    // Turn-only evidence is safe in a ranking only when the entire turn stays in one group.
    const whole = !rankRows.some(f => f.turnTools != null) || entries.size === 1 ||
      dimension === 'agent' || dimension === 'engine' || dimension === 'session' || dimension === 'project';
    if (choices && filters.some((f) => f.field === dimension)) {
      const others = alternatives.get(dimension);
      const extra = others ? rank(distribution(compactRanks(others)), span, 1000) : [];
      choices[dimension] = [...rank(entries, span, 1000, whole), ...extra].slice(0, 1000);
    }
    rankings.set(dimension, { groups: rank(entries, span, 500, whole), moreGroups: entries.size > 500 });
  }
  names = { ...names };
  const activity = query.breakdowns && !query.interactive ? 'session' : query.group;
  activityNames(
    { ...query, group: activity },
    matching,
    available,
    options,
    activity ? (rankings.get(activity)?.groups ?? []) : [],
    names,
  );
  const limit = Math.min(500, Math.floor(5000 / points.length));
  for (dimension of requested) {
    const ranking = rankings.get(dimension)!;
    const slices: NonNullable<NonNullable<InsightReport['breakdowns']>[Group]>['points'] = [];
    for (const [i, [, records]] of visibleBuckets.entries()) {
      const point = points[i];
      if (records.length === 1 && !records[0].turnTools) {
        const id = groupId(records[0]);
        if (breakdowns) slices.push(id);
        else {
          const { at: _at, until: _until, events: _events, ...metrics } = point;
          point.groups = [{ id, name: groupName(id), ...metrics }];
        }
        continue;
      }
      const slice = distribution(rankBuckets[i] ?? records);
      if (breakdowns && slice.size === 1 && !records.some((row) => row.turnTools != null)) {
        slices.push(groupId(records[0]));
        continue;
      }
      const period = interval === 'request' || interval === 'turn' ? 0 : point.until - point.at;
      const groups = rank(slice, period, limit, interval === 'turn' && slice.size === 1);
      if (breakdowns) slices.push({ groups, moreGroups: slice.size > limit });
      else {
        point.groups = groups;
        if (slice.size > limit) point.moreGroups = true;
      }
    }
    if (breakdowns) breakdowns[dimension] = { ...ranking, points: slices };
  }
  // Project independently from the same observed calls. Never split a
  // settlement into synthetic requests or derive a page from chart samples.
  let requestSeries: InsightReport['requestSeries'];
  if (breakdowns && interval !== 'request' && !all.some((f) => f.turnTools)) {
    const missing: Fact[] = [];
    let omitted = 0;
    const observed = all.filter((f) => {
      if (f.detailOnly || (!f.settled && f.requests === 1)) return true;
      omitted += Math.max(0, f.requests - (f.observed?.length ?? 0));
      if (!f.observed) missing.push(f);
      return false;
    });
    const calls = sampleBuckets(observed, (f) => [f]);
    const ids: NonNullable<InsightReport['requestSeries']>['ids'] = {};
    for (dimension of requested) ids[dimension] = calls.map(groupId);
    const number = Math.min(query.page, Math.ceil(observed.length / query.limit) || 1);
    requestSeries = {
      ids,
      count: observed.length,
      page: number,
      rows: detailPage(observed, number),
      omittedRequests: omitted,
      unplaced: missing.length ? aggregate(missing, span) : undefined,
      limited: observed.length > calls.length,
      partial: partial || omitted > 0 || observed.some((f) => f.tokens.total_tokens == null),
      points: calls.map((f) => ({
        at: f.at,
        until: f.at + 1,
        ...aggregate([f], 0),
        events: eventsFor([f]),
      })),
    };
  }
  const ranking = query.group && rankings.get(query.group);
  return {
    timezone: query.timezone,
    interval,
    summary: aggregate(matching, span, true),
    ...(unplaced.length ? { unplaced: aggregate(unplaced, span) } : {}),
    names,
    truncated: partial,
    settled: selected.some((f) => f.settled),
    breakdowns,
    choices,
    requestSeries,
    moreGroups: ranking?.moreGroups ?? false,
    groups: ranking?.groups ?? [],
    points,
    comparison,
    keys:
      query.scope === 'platform' && filters.length
        ? keys.filter(
            (k) => candidateKeys.has(k.id) || query.key === k.id || query.multi?.key?.includes(k.id),
          )
        : keys,
    options,
    rows,
    count,
    omittedRequests,
    page,
    partial:
      partial ||
      omittedRequests > 0 ||
      selected.some((f) => (!f.settled && f.requests !== 1) || f.tokens.total_tokens == null),
    limited: (ordinal ? selected.length : groups.size) > points.length,
  };
}

export function assignInsightQuota(facts: Fact[], quota: InsightAccess['quota'], upstream = false) {
  if (!quota?.accounts.size) return;
  type Day = { amount: number; points: number | null };
  const allocated = new Map<Day, { total: number; detail: number; rows: Fact[] }>();
  for (const f of facts) {
    const id = upstream ? dailyLedger.routeAccount(f.key) : f.account;
    const account = id && quota.accounts.get(id);
    if (!account) continue;
    // Provider subscriptions use their gateway prices. Ordinary API receipts
    // sharing a native account ID never participate, even after a login change.
    const weight = account.kind === 'provider'
      ? (f.cost?.unit === 'USD' ? f.cost.amount : null)
      : f.quotaWeight;
    if (weight === undefined) continue;
    f.weeklyQuota = null;
    if (f.quotaConflict || !(f.at <= account.through) || weight == null) continue;
    const day = account.days.get(dailyLedger.usageDay(f.at, account.timezone));
    if (!day) continue;
    let batch = allocated.get(day);
    if (!batch) allocated.set(day, (batch = { total: 0, detail: 0, rows: [] }));
    // Settlements and their individual calls are alternative projections.
    if (!f.detailOnly) batch.total += weight;
    if (!f.settled) batch.detail += weight;
    batch.rows.push(f);
    f.weeklyQuota = quotaShare(weight, day.amount, day.points);
  }
  // Per-row checks alone miss many small receipts exceeding the denominator.
  // Invalidate the inconsistent account-day instead of clipping or rescaling.
  for (const [day, batch] of allocated) {
    if (quotaShare(Math.max(batch.total, batch.detail), day.amount, day.points) == null)
      for (const f of batch.rows) f.weeklyQuota = null;
  }
}
export function readInsights(query: InsightQuery, access?: InsightAccess) {
  if (query.scope !== 'upstream') {
    if (!access) throw new Error('Missing usage scope');
    const { keys, facts, names, partial, accessibleAgents } = scopedReceipts(
      query,
      access,
      query.scope === 'tab' ? cap : insightLimit,
    );
    assignInsightQuota(facts, access.quota);
    const report = summarizeInsights(query, keys, facts, partial, names);
    report.accessibleAgents = accessibleAgents;
    if (query.timeline && query.scope === 'tab' && access.context)
      report.timeline = agentTimeline(query, access.context, facts, partial);
    return report;
  }
  const db = getDb(),
    inventory = keyInventory(),
    providers = upstreamRows();
  const keys: InsightReport['keys'] = [],
    facts: Fact[] = [];
  const windows: Array<{ route: string; from: number; until: number; key: string }> = [];
  for (const members of inventory.all) {
    const routes = members.map((m) => m.route);
    const { route: id, url } = members.find((m) => m.record.enabled) ?? members[0];
    const upstream = providers.find((p) => p.fields.baseUrl === url)?.name ?? new URL(url).host;
    keys.push({ id, name: inventory.labels.get('provider:' + id) ?? upstream, upstream });
    if ((query.key && !routes.includes(query.key)) || (query.upstream && query.upstream !== upstream))
      continue;
    if (
      (query.multi?.key && !query.multi.key.includes(id)) ||
      (query.multi?.upstream && !query.multi.upstream.includes(upstream))
    )
      continue;
    const history = apiUsageHistory(routes);
    for (const w of [
      ...history.closed,
      ...routes.map((route) => ({ route, from: history.starts.get(route) ?? 0, until: query.until })),
    ]) {
      const from = Math.max(w.from, query.from),
        until = Math.min(w.until, query.until);
      if (until > from) windows.push({ key: id, route: w.route, from, until });
    }
  }
  let partial = false;
  const gateway =
    db.prepare(`SELECT seq,at,actor,model,requests,tokens,estimate,telemetry,${gatewayEvidence} FROM subscription_receipts j
    WHERE account=? AND identity IN ('api','attempt') AND at>=? AND at<? AND ${unindexedGatewayReceipt} ORDER BY at DESC LIMIT ?`);
  outer: for (const w of windows) {
    const { key, route, from, until } = w;
    for (const row of gateway.iterate('provider:' + route, from, until, cap + 1 - facts.length) as Iterable<{
      seq: number;
      actor: string | null;
      at: number;
      model: string;
      requests: number;
      tokens: string;
      estimate: string | null;
    } & Parameters<typeof gatewayIdentity>[0]>) {
      if (facts.length >= cap) {
        partial = true;
        break outer;
      }
      const identity = gatewayIdentity(row);
      facts.push({
        id: 'g' + row.seq,
        at: row.at,
        key,
        requests: row.requests,
        model: row.model,
        user: row.actor ?? undefined,
        ...identity,
        project: identity.timing?.project,
        tokens: JSON.parse(row.tokens),
        cost: row.estimate ? JSON.parse(row.estimate) : undefined,
      });
    }
    for (const { engine, row } of usageReceipts(w, () => {
      partial = true;
    })) {
      if (facts.length >= cap) {
        partial = true;
        break outer;
      }
      facts.push({
        id: receiptDigest(row.source, row.id).slice(0, 24),
        at: row.at,
        key,
        requests: 1,
        engine,
        origin: row.origin,
        model: row.model ?? undefined,
        session: row.session,
        project: row.project,
        agent: row.agent,
        turn: row.turn,
        tools: row.tools,
        tokens: { ...row.tokens, cache_write_tokens: row.write },
        cost: row.cost?.amount != null ? { ...row.cost, amount: row.cost.amount } : undefined,
      });
    }
  }
  assignInsightQuota(facts, access?.quota, true);
  const { agents, accessibleAgents } = insightAgents(facts, access?.viewer);
  return { ...summarizeInsights(query, keys, facts, partial, { agent: agents }), accessibleAgents };
}

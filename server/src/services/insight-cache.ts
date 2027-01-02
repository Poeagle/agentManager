import type Database from 'better-sqlite3';
import { tokenColumns,receiptDetails } from '../db/statistics-storage.js';
import { dailyBindings, projectBindings } from './daily-usage-bindings.js';
import { dailyActor, dailyAttribution, dayRange, dailyStatement } from './daily-usage-facts.js';
import { dailyLedger } from './agents/index.js';
import { receiptDigest } from './agents/gateway-receipts.js';
import type { Fact } from './request-insights.js';

// Cache evidence, never a user's permissions, visible names or response. The
// transaction re-resolves current/retained bindings even for immutable days.
type Block = {
  version: string;
  start: number;
  end: number;
  rows: NativeFact[];
  recovery?: { account: string; days: Set<string>; version: string };
};
type NativeFact = { fact: Fact; request: string; api: boolean; match?: string };
type Stamp = { source: string; version: string; first: number; last: number; requests: number };
const caches = new WeakMap<Database.Database, Map<string, Block>>();
const day = 86400000;
export const insightLimit = 350000;
const sourceLimit = 8192;

function sources(db: Database.Database, start: number, end: number) {
  return dailyStatement(
    db,
    `WITH today AS MATERIALIZED (
    SELECT source,min(day) first,max(day) last,sum(requests) requests FROM (
      SELECT source,day,requests FROM statistics_daily WHERE day ${dayRange} AND last_ms>=@start AND first_ms<@end
      UNION ALL SELECT source,day,1 FROM statistics_day_changes WHERE day ${dayRange}
    ) GROUP BY source
  ), ${dailyBindings(db)}, ${projectBindings('b.binding_owner', true)}
  SELECT b.receipt_source source,json_array(n.revision,hex(v.revision),b.binding_owner,b.project,b.original_tab,
    b.channel,b.environment,b.receipt_native_id,b.agent,(SELECT path FROM projects WHERE id=b.project),
    EXISTS(SELECT 1 FROM session_tab_usage_sources h WHERE h.source=b.receipt_source)) version,
    t.first,t.last,t.requests
  FROM project_bindings b JOIN today t ON t.source=b.receipt_source JOIN session_statistics_sources n ON n.source=b.receipt_source
  LEFT JOIN statistics_report_versions v ON v.source=b.receipt_source
  ORDER BY t.last DESC,b.receipt_source LIMIT ${sourceLimit + 1}`,
  ).all({ start, end }) as Stamp[];
}

export type InsightReceipt = {
  fallback?: number;
  unbound?: number;
  source: string;
  id: string;
  at: number;
  tools: number;
  shape:string;
  details:Buffer|string;
  amount:number|null;
  input_tokens:number|null;
  cached_input_tokens:number|null;
  output_tokens:number|null;
  total_tokens:number|null;
  reasoning_output_tokens:number|null;
  engine: string;
  environment: string;
  session: string;
  agent: string | null;
  project: string | null;
  user: string | null;
};
export const insightColumns=(shape: 'r.shape' | 'price.shape' = 'r.shape')=>`${shape},r.details,r.amount,${tokenColumns.map(k=>'r.'+k)}`;
export function nativeFact(r: InsightReceipt): NativeFact {
  const f = JSON.parse(r.shape);
  const {write,turn,breakdown}=receiptDetails(r.details);
  return {
    request: r.id,
    api: f.cost?.basis === 'api',
    match: r.engine === dailyLedger.agent ? (dailyLedger.requestKey(r.id) ?? undefined) : undefined,
    fact: {
      id: receiptDigest(r.source, r.id).slice(0, 24),
      at: r.at,
      requests: 1,
      tools: r.tools,
      engine: r.engine,
      account: r.environment,
      session: r.session,
      agent: r.agent ?? undefined,
      project: r.project ?? undefined,
      user: r.user ?? undefined,
      unbound: r.unbound === 1,
      turn,
      model: f.dimensions?.model ?? undefined,
      effort: f.dimensions?.effort ?? undefined,
      tokens: { input_tokens:r.input_tokens,cached_input_tokens:r.cached_input_tokens,
        output_tokens:r.output_tokens,total_tokens:r.total_tokens,reasoning_output_tokens:r.reasoning_output_tokens,
        cache_write_tokens:write },
      cost: f.cost ? {...f.cost,amount:r.amount,breakdown} : undefined,
      key: '',
    },
  };
}

function load(db: Database.Database, changed: Map<string, Block>, start: number, end: number, limit: number) {
  const read = dailyStatement(
    db,
    `WITH today AS MATERIALIZED (SELECT value source FROM json_each(@sources)),
    ${dailyLedger.insightEvidence(db)}, ${projectBindings('b.binding_owner', true)}, classified AS MATERIALIZED (
      SELECT b.*,b.binding_owner IS NULL AND b.original_tab IS NULL
        AND NOT EXISTS(SELECT 1 FROM session_statistics_events e WHERE e.source=b.receipt_source AND e.evidence='platform')
        AND NOT EXISTS(SELECT 1 FROM session_tab_usage_sources h WHERE h.source=b.receipt_source) unbound
      FROM project_bindings b
    )
      SELECT r.source,r.request_id id,r.at_ms at,r.tool_calls tools,${insightColumns()},b.agent engine,b.environment,b.receipt_native_id session,
      b.original_tab agent,coalesce(p.project,CASE WHEN b.channel IS NOT NULL THEN 'virtual:superAgent' ELSE b.project END) project,
      ${dailyActor('b')} user, r.at_ms>=t.since AND p.actor IS NULL fallback,
      b.unbound AND t.source IS NULL unbound
      FROM day_receipts r JOIN classified b ON b.receipt_source=r.source ${dailyAttribution}
      ORDER BY r.at_ms DESC LIMIT @limit`,
  );
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let count = 0;
  for (const row of read.iterate({
    start,
    end,
    limit,
    sources: JSON.stringify([...changed.keys()]),
  }) as Iterable<InsightReceipt>) {
    const block = changed.get(row.source)!;
    if (row.fallback && row.engine === dailyLedger.agent) {
      const dependency = (block.recovery ??= {
        account: row.environment,
        days: new Set<string>(),
        version: '',
      });
      dependency.days.add(dailyLedger.usageDay(row.at, zone));
    }
    block.rows.push(nativeFact(row));
    count++;
  }
  return count;
}

export function nativeBlocks(db: Database.Database, from: number, until: number, cap: number, warm = false) {
  const start = Math.floor(from / day) * day,
    end = Math.ceil(until / day) * day;
  const stamps = sources(db, start, end);
  const ledgerVersion = dailyLedger.recoveryVersions(db);
  let cache = caches.get(db);
  if (!cache) caches.set(db, (cache = new Map()));
  const changed = new Map<string, Block>(),
    blocks: Block[] = [];
  let partial = stamps.length > sourceLimit;
  let queued = 0,
    more = false;
  for (const { source, version, first, last, requests } of stamps.slice(0, sourceLimit)) {
    const old = cache.get(source);
    if (
      old &&
      old.version === version &&
      old.start <= first * day &&
      old.end >= (last + 1) * day &&
      (!old.recovery || old.recovery.version === ledgerVersion(old.recovery.account, old.recovery.days))
    ) {
      cache.delete(source);
      cache.set(source, old);
      blocks.push(old);
    } else {
      if (warm && queued >= 4000) {
        more = true;
        break;
      }
      queued += requests;
      const block: Block = { version, start, end, rows: [] };
      changed.set(source, block);
      blocks.push(block);
    }
  }
  if (changed.size) {
    const full = load(db, changed, start, end, cap + 1) > cap;
    partial ||= full;
    if (!full) {
      for (const [source, block] of changed) {
        if (block.recovery)
          block.recovery.version = ledgerVersion(block.recovery.account, block.recovery.days);
        cache.delete(source);
        cache.set(source, block);
      }
      let size = 0;
      for (const b of cache.values()) size += b.rows.length;
      // Stop the warm pass at capacity instead of evicting and reloading the same days.
      if (warm && size > insightLimit) more = false;
      while (cache.size > sourceLimit || size > insightLimit) {
        const first = cache.keys().next().value!;
        size -= cache.get(first)!.rows.length;
        cache.delete(first);
      }
    }
  }
  return { blocks, partial, changed: changed.size, more: more && !partial };
}

import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import { statisticsSchemas } from '../../db/statistics-database.js';
import { publicTokenCounters } from '../conversation-usage.js';
import type { SessionTokens } from './session-facts.js';

// Short transactions limit writer contention. After a commit leave time for
// SQLite's waiting writers to retry before the next batch takes the lock.
export const priceRepairBatchSize = 32;
export function yieldPriceRepair(wrote: boolean) {
  return new Promise<void>(resolve => wrote ? setTimeout(resolve, 25) : setImmediate(resolve));
}

// Query each physical shard so SQLite can seek its receipt index. Joining
// the reporting UNION views can materialize and sort the remaining history
// every time the cursor moves.
export function* priceRepairBatches<T extends { source: string; request_id: string }>(
  db: Database.Database,
  query: (schema: string) => string,
  signal: AbortSignal,
  ...params: number[]
) {
  for (const schema of statisticsSchemas(db)) {
    if (signal.aborted) return;
    const read = db.prepare<[...number[], string, string], T>(query(schema));
    let source = '', request = '';
    while (!signal.aborted) {
      const rows = read.all(...params, source, request);
      if (rows.length) yield rows;
      if (rows.length < priceRepairBatchSize) break;
      const last = rows.at(-1)!;
      source = last.source;
      request = last.request_id;
    }
  }
}

export function factId(...parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

export function nativeItemId(role: 'assistant' | 'user', id: string): string {
  return createHash('sha256').update('item:' + role + ':' + id).digest('hex').slice(0, 32);
}

export function factString(value: unknown, limit = 256): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= limit &&
    !/[\x00-\x1f\x7f]/.test(value) ? value : null;
}

export function factTime(value: unknown): string | null {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

export function parsedUsage(value: unknown): SessionTokens | null {
  const tokens = publicTokenCounters(value);
  if (Object.values(tokens).every(token => token === null)) return null;
  for (const key of Object.keys(tokens) as Array<keyof SessionTokens>)
    if (!Number.isSafeInteger(tokens[key])) tokens[key] = null;
  return tokens;
}

export function consistentUsage(tokens: SessionTokens | null): boolean {
  if (!tokens || tokens.input_tokens === null || tokens.output_tokens === null ||
    tokens.total_tokens === null || tokens.cached_input_tokens === null) return false;
  return tokens.input_tokens + tokens.output_tokens === tokens.total_tokens &&
    tokens.cached_input_tokens <= tokens.input_tokens &&
    (tokens.reasoning_output_tokens === null || tokens.reasoning_output_tokens <= tokens.output_tokens);
}

export function recordType(header: Buffer): string | undefined {
  return /"type"\s*:\s*"([\w-]+)"/.exec(header.subarray(0, 512).toString())?.[1];
}

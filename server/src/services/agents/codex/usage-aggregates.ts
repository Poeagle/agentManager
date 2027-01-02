import type Database from 'better-sqlite3';
import { getDb } from '../../../db/index.js';
import { tokenFields } from '../../conversation-usage.js';

export type UsageAggregate = {
  event_key: string;
  day: string;
  cwd: string;
  model: string | null;
  tier: string | null;
  tokens: string;
};
export const aggregateKey = (
  row: { day: string; cwd: string; model: string | null; tier: string | null },
  tokens: Record<string, number | null>,
) =>
  JSON.stringify([
    row.day,
    row.cwd,
    row.model,
    row.tier,
    tokenFields.map((k) => (tokens[k] == null ? 0 : 1)).join(''),
  ]);

/** Reconstruct historical aggregates from the retained SQLite receipts. */
export function projectedUsageAggregates(
  account: string,
  from: string | null = null,
  before: string | null = null,
  db: Database.Database = getDb(),
  subscription = false,
): UsageAggregate[] {
  const columns = tokenFields
    .map((k) => `CASE WHEN COUNT(${k})=COUNT(*) THEN SUM(${k}) ELSE NULL END AS ${k}`)
    .join(',');
  const masks = tokenFields.map((k) => `${k} IS NULL`).join(',');
  const rows = db
    .prepare(
      `SELECT day,cwd,model,tier,COUNT(*) requests,${columns} FROM codex_usage_records WHERE day IS NOT NULL AND account=? ${subscription ? "AND provider IS NOT 'native'" : ''} AND COALESCE(json_extract(metadata,'$._timezone'),'UTC')=COALESCE((SELECT timezone FROM codex_usage_ledger WHERE account=?),'UTC')${from ? ' AND day>=?' : ''}${before ? ' AND day<?' : ''} GROUP BY day,cwd,model,tier,${masks}`,
    )
    .all(account, account, ...(from ? [from] : []), ...(before ? [before] : [])) as Array<
    { day: string; cwd: string; model: string | null; tier: string | null; requests: number } & Record<
      (typeof tokenFields)[number],
      number | null
    >
  >;
  return rows.map((row) => {
    const tokens = { ...Object.fromEntries(tokenFields.map((k) => [k, row[k]])), requests: row.requests };
    return {
      event_key: aggregateKey(row, tokens),
      day: row.day,
      cwd: row.cwd,
      model: row.model,
      tier: row.tier,
      tokens: JSON.stringify(tokens),
    };
  });
}

export function usageAggregates(
  account: string,
  from: string | null = null,
  before: string | null = null,
  subscription = false,
): UsageAggregate[] {
  const stored = getDb()
    .prepare(
      `SELECT event_key,day,cwd,model,tier,tokens FROM codex_usage_events WHERE account=?${from ? ' AND day>=?' : ''}${before ? ' AND day<?' : ''}`,
    )
    .all(account, ...(from ? [from] : []), ...(before ? [before] : [])) as UsageAggregate[];
  // Some old ledgers retain only daily totals. Others have receipts without
  // a daily row. Match whole groups before merging to avoid counting both.
  const key = (r: UsageAggregate) => JSON.stringify([r.day, r.cwd, r.model, r.tier]);
  const mixed = new Set<string>();
  if (subscription) {
    const api = getDb()
      .prepare(
        `SELECT DISTINCT day,cwd,model,tier FROM codex_usage_records
   WHERE account=? AND provider='native' AND day IS NOT NULL${from ? ' AND day>=?' : ''}${before ? ' AND day<?' : ''}`,
      )
      .all(account, ...(from ? [from] : []), ...(before ? [before] : [])) as UsageAggregate[];
    for (const row of api) mixed.add(key(row));
  }
  const retained = stored.filter((row) => !mixed.has(key(row)));
  const known = new Set(retained.map((row) => aggregateKey(row, JSON.parse(row.tokens))));
  const groups = new Set(retained.map(key));
  const projected = projectedUsageAggregates(account, from, before, getDb(), subscription);
  const archived = getDb().prepare(
    'SELECT 1 FROM codex_usage_archived_aggregates WHERE account=? AND event_key=?',
  );
  return [
    ...retained,
    ...projected.filter(
      (row) => !groups.has(key(row)) || (!known.has(row.event_key) && archived.get(account, row.event_key)),
    ),
  ];
}

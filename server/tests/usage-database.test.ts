import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import {
  encodeCsv,
  usageCsvDirectory,
  receiptColumns,
  archiveTables,
} from '../src/services/agents/codex/usage-csv.js';
import { publishUsageIntervals } from '../src/services/agents/codex/usage-intervals.js';
import { splitStatistics } from '../src/db/statistics-database.js';
import { afterEach, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTestDatabase } from './helpers/database.js';
import { closeDb, getDb, initDb } from '../src/db/index.js';
import { initAccountUsage } from '../src/services/agents/codex/account-usage.js';
import { initAccountStatus } from '../src/services/agents/codex/account-status.js';
let fixture: ReturnType<typeof createTestDatabase>;
afterEach(() => fixture?.cleanup());
const day = '2025-01-03',
  at = day + 'T12:01:00.000Z';
function legacy(shards = 0) {
  fixture = createTestDatabase();
  if (shards) splitStatistics(getDb(), shards);
  initAccountUsage();
  initAccountStatus();
  const db = getDb(),
    account = 'native',
    key = 'a'.repeat(64);
  db.prepare('INSERT INTO codex_usage_event_ids VALUES(?,?,?,?)').run(
    account,
    Buffer.from(key, 'hex'),
    day,
    'UTC',
  );
  db.prepare('INSERT INTO codex_usage_dedup_events VALUES(?,?,?,?,?,?,?,?,?,?)').run(
    account,
    key,
    day,
    '/fixture',
    'model',
    null,
    null,
    JSON.stringify({
      _session: 'session',
      input_tokens: 8,
      cached_input_tokens: 5,
      output_tokens: 2,
      reasoning_output_tokens: null,
      total_tokens: 10,
    }),
    day + 'T12:00:00Z',
    at,
  );
  db.prepare('INSERT INTO codex_quota_samples VALUES(?,?,?,?,?,?)').run(
    account,
    'i',
    'fixture@example.invalid',
    at,
    1900000000,
    15,
  );
  db.prepare('INSERT INTO codex_usage_file_checkpoints VALUES(?,?,?)').run(account, 'f', '{"offset":10}');
  const before = db.prepare('SELECT * FROM codex_usage_records').all();
  // Construct a v3 source independently of the current SQLite writer.
  const root = usageCsvDirectory(account);
  mkdirSync(root, { recursive: true });
  const hash = (data: string) => createHash('sha256').update(data).digest('hex');
  const partFile = (prefix: string, columns: string[], rows: unknown[][]) => {
    const body = encodeCsv(columns, rows),
      name = prefix + '-' + hash(body) + '.csv';
    writeFileSync(join(root, name), body);
    return name;
  };
  const state = partFile(
    'state',
    ['relation', 'fields'],
    [['codex_usage_file_checkpoints', ['f', '{"offset":10}']]],
  );
  const rows = db
    .prepare('SELECT ' + receiptColumns.slice(1).join(',') + ' FROM codex_usage_records')
    .raw()
    .all() as unknown[][];
  const usage = partFile(
    'usage-' + day,
    receiptColumns,
    rows.map((row) => [at, ...row.map((v) => (Buffer.isBuffer(v) ? { hex: v.toString('hex') } : v))]),
  );
  const quota = partFile(
    'quota-' + day,
    ['kind', 'at', 'used', 'reset', 'email', 'identity'],
    [['sample', at, 15, 1900000000, 'fixture@example.invalid', 'i']],
  );
  const manifest = {
    account,
    version: 3,
    state,
    source: 'i',
    timezone: 'UTC',
    day,
    dates: { [day]: { usage, quota } },
  };
  writeFileSync(
    join(root, 'manifest.json'),
    JSON.stringify({ ...manifest, digest: hash(JSON.stringify(manifest)) }),
  );
  const inbox = join(root, '..', 'pending');
  mkdirSync(inbox);
  const pending = encodeCsv(
    ['account', 'identity', 'email', 'at', 'reset', 'used'],
    [[account, 'i', 'fixture@example.invalid', day + 'T12:02:00.000Z', 1900000000, 16]],
  );
  writeFileSync(join(inbox, hash(pending) + '.csv'), pending);
  const part = join(root, usage);
  db.exec(`CREATE TABLE codex_csv_accounts(account TEXT PRIMARY KEY); INSERT INTO codex_csv_accounts VALUES('native');
    DROP VIEW codex_usage_event_ids; DROP VIEW codex_usage_dedup_events;`);
  for (const table of archiveTables) db.exec('DROP TABLE ' + table);
  closeDb();
  return { root, part, before };
}
it.each([0, 2])(
  'imports the committed ledger and pending minute and resumes from SQLite alone (%i shards)',
  async (shards) => {
    const { root, part, before } = legacy(shards);
    const { startUsageDatabase } = await import('../src/services/agents/codex/usage-database.js');
    await initDb(startUsageDatabase);
    expect(existsSync(part)).toBe(false);
    const assertSql = () => {
      const db = getDb();
      expect(db.prepare('SELECT * FROM codex_usage_records WHERE at=?').all(at)).toEqual(before);
      expect(db.prepare('SELECT used FROM codex_quota_samples ORDER BY checked_at').pluck().all()).toEqual([
        15, 16,
      ]);
      expect(db.prepare('SELECT checkpoint FROM codex_usage_file_checkpoints').pluck().get()).toBe(
        '{"offset":10}',
      );
    };
    assertSql();
    publishUsageIntervals('native');
    expect(existsSync(join(root, 'manifest.json'))).toBe(false);
    closeDb();
    await initDb(startUsageDatabase);
    assertSql();
  },
);
it('rejects corrupt historical input atomically and retries without losing files', async () => {
  const { part } = legacy(),
    data = readFileSync(part);
  const { startUsageDatabase } = await import('../src/services/agents/codex/usage-database.js');
  writeFileSync(part, 'broken');
  await expect(initDb(startUsageDatabase)).rejects.toThrow();
  expect(readFileSync(part, 'utf8')).toEqual('broken');
  writeFileSync(part, data);
  await initDb(startUsageDatabase);
  expect(getDb().prepare('SELECT sum(total_tokens) FROM codex_usage_records').pluck().get()).toBe(10);
});

it('invalidates cached SQL hours on receipt correction, move and deletion', async () => {
  const { startUsageDatabase } = await import('../src/services/agents/codex/usage-database.js');
  const { dailyLedger } = await import('../src/services/agents/index.js');
  legacy();
  await initDb(startUsageDatabase);
  const db = getDb();
  const totals = (start = Date.parse(at)) =>
    [...dailyLedger.externalReceipts(db, { start, end: start + 60000, limit: 20 }, [], () => {})].map(
      (r) => r.tokens.total_tokens,
    );
  expect(totals()).toEqual([10]);
  expect(totals()).toEqual([10]);
  db.prepare('UPDATE codex_usage_records SET total_tokens=12 WHERE at=?').run(at);
  expect(totals()).toEqual([12]);
  const later = day + 'T15:01:00.000Z';
  db.prepare('UPDATE codex_usage_records SET at=? WHERE at=?').run(later, at);
  expect(totals()).toEqual([]);
  expect(totals(Date.parse(later))).toEqual([12]);
  db.prepare('DELETE FROM codex_usage_records WHERE at=?').run(later);
  expect(totals(Date.parse(later))).toEqual([]);
});

it('reuses unchanged closed SQLite rankings but refreshes a corrected receipt and the open day', async () => {
  const { startUsageDatabase } = await import('../src/services/agents/codex/usage-database.js');
  const { buildRankingIndex } = await import('../src/services/agents/codex/account-cycle.js');
  legacy(2);
  await initDb(startUsageDatabase);
  const checked_at = '2025-01-04T17:00:00Z';
  const closed = { date: day, checked_at, timezone: 'UTC', observed: null, partial: false };
  const days = [{ ...closed, date: '2025-01-04' }, closed];
  const first = buildRankingIndex('native', days);
  const again = buildRankingIndex('native', days, first);
  expect(again.dates[day].orders === first.dates[day].orders).toBe(true);
  expect(again.dates[days[0].date].orders).not.toBe(first.dates[days[0].date].orders);
  getDb().prepare('UPDATE codex_usage_records SET input_tokens=11, total_tokens=13 WHERE at=?').run(at);
  const updated = buildRankingIndex('native', days, again);
  expect(updated.dates[day].orders).not.toEqual(first.dates[day].orders);
  expect(updated.dates[day].orders).toEqual(buildRankingIndex('native', days).dates[day].orders);
});

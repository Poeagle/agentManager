import { publishUsageIntervals } from '../src/services/agents/codex/usage-intervals.js';
import { splitStatistics } from '../src/db/statistics-database.js';
import { afterEach, expect, it } from 'vitest';
import { createTestDatabase } from './helpers/database.js';
import { closeDb, getDb, initDb } from '../src/db/index.js';
import { startUsageDatabase } from '../src/services/agents/codex/usage-database.js';
let fixture: ReturnType<typeof createTestDatabase>;
afterEach(() => fixture?.cleanup());
const day = '2025-01-03',
  at = day + 'T12:01:00.000Z';
function seed(shards = 0) {
  fixture = createTestDatabase();
  if (shards) splitStatistics(getDb(), shards);
  startUsageDatabase();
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
  closeDb();
  return before;
}

it.each([0, 2])(
  'retains receipts, quota samples and checkpoints across SQLite restarts (%i shards)',
  async (shards) => {
    const before = seed(shards);
    for (let attempt = 0; attempt < 2; attempt++) {
      await initDb(startUsageDatabase);
      const db = getDb();
      expect(db.prepare('SELECT * FROM codex_usage_records WHERE at=?').all(at)).toEqual(before);
      expect(db.prepare('SELECT used FROM codex_quota_samples').pluck().all()).toEqual([15]);
      expect(db.prepare('SELECT checkpoint FROM codex_usage_file_checkpoints').pluck().get()).toBe(
        '{"offset":10}',
      );
      publishUsageIntervals('native');
      closeDb();
    }
  },
);

it.each(['unverified', 'pre-ledger'])(
  'refuses an incomplete %s database before initialization',
  async (layout) => {
    fixture = createTestDatabase();
    if (layout === 'unverified') {
      startUsageDatabase();
      getDb().exec('UPDATE usage_sqlite_generation SET verified=0');
    } else {
      getDb().exec('CREATE TABLE codex_csv_accounts(account TEXT PRIMARY KEY)');
    }
    closeDb();
    await expect(initDb(startUsageDatabase)).rejects.toThrow('Usage ledger not verified');
  },
);

it('invalidates cached SQL hours on receipt correction, move and deletion', async () => {
  const { dailyLedger } = await import('../src/services/agents/index.js');
  seed();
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
  const { buildRankingIndex } = await import('../src/services/agents/codex/account-cycle.js');
  seed(2);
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

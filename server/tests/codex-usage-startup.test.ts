import { it, expect, vi } from 'vitest';
import { createTestDatabase } from './helpers/database.js';
import { getDb, closeDb, initDb } from '../src/db/index.js';
import { startUsageDatabase } from '../src/services/agents/codex/usage-database.js';

it('revisits the closing day when a midnight quota interval becomes eligible on the following scan', async () => {
  const fixture = createTestDatabase();
  const { publishUsageIntervals } = await import('../src/services/agents/codex/usage-intervals.js');
  vi.useFakeTimers();
  vi.stubEnv('TZ', 'UTC');
  vi.setSystemTime(new Date('2026-01-02T23:59:00Z'));
  startUsageDatabase();
  const db = getDb();
  try {
    const usage = (n: number) =>
      JSON.stringify({
        input_tokens: n,
        cached_input_tokens: 0,
        output_tokens: 0,
        reasoning_output_tokens: 0,
        total_tokens: n,
        requests: 1,
      });
    const add = (day: string, at: string, n: number) => {
      db.prepare(
        'INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tier,tokens,hour,at) VALUES(?,?,?,?,?,?,?,?,?)',
      ).run(
        'midnight',
        day,
        day,
        '/p',
        'gpt-6.1-sol',
        null,
        usage(n),
        day + 'T' + (day.endsWith('02') ? '23' : '00') + ':00:00+00:00',
        at,
      );
      db.prepare('INSERT INTO codex_usage_events VALUES(?,?,?,?,?,?,?)').run(
        'midnight',
        day,
        day,
        '/p',
        'gpt-6.1-sol',
        null,
        usage(n),
      );
    };
    const sample = (at: string, used: number) =>
      db
        .prepare('INSERT INTO codex_quota_samples VALUES(?,?,?,?,?,?)')
        .run('midnight', 'identity', 'fixture@example.invalid', at, 2000000000, used);
    db.prepare('INSERT INTO codex_account_status(account,identity) VALUES(?,?)').run('midnight', 'identity');
    db.prepare('INSERT INTO codex_quota_samples VALUES(?,?,?,?,?,?)').run(
      'midnight',
      'old-identity',
      'fixture@example.invalid',
      '2026-01-02T23:55:00Z',
      2000000000,
      80,
    );
    sample('2026-01-02T23:53:00Z', 10);
    sample('2026-01-02T23:58:00Z', 11);
    add('2026-01-02', '2026-01-02T23:59:00Z', 100);
    db.prepare('INSERT OR REPLACE INTO codex_usage_scan_boundary VALUES(?,?)').run(
      'midnight',
      '2026-01-02T23:59:00Z',
    );
    publishUsageIntervals('midnight');

    vi.setSystemTime(new Date('2026-01-03T00:03:00Z'));
    sample('2026-01-03T00:03:00Z', 15);
    add('2026-01-03', '2026-01-03T00:01:00Z', 300);
    db.prepare('INSERT OR REPLACE INTO codex_usage_scan_boundary VALUES(?,?)').run(
      'midnight',
      '2026-01-03T00:02:00Z',
    );
    publishUsageIntervals('midnight');
    const { quotaSummary } = await import('../src/services/agents/codex/quota-ledger.js');
    const summary = () => quotaSummary('midnight', 'UTC', 'identity', [], null);
    expect(summary().range).toMatchObject({
      observed: 5,
      seconds: 600,
      gaps: 0,
      unallocated: 5,
      unallocated_reasons: { no_receipt: 1, pending: 4 },
    });
    vi.setSystemTime(new Date('2026-01-03T00:08:00Z'));
    db.prepare('INSERT OR REPLACE INTO codex_usage_scan_boundary VALUES(?,?)').run(
      'midnight',
      '2026-01-03T00:08:00Z',
    );
    closeDb();
    await initDb(startUsageDatabase);
    for (let i = 0; i < 2; i++) publishUsageIntervals('midnight');
    expect(summary().range).toMatchObject({ observed: 5, unallocated: 1 });
    expect(summary().hours.map((h) => h.quota)).toEqual([2, 3]);
    vi.setSystemTime(new Date('2026-01-04T00:08:00Z'));
    publishUsageIntervals('midnight');
    expect(summary().hours.map((h) => h.quota)).toEqual([2, 3]);
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    fixture.cleanup();
  }
});

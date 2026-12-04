import { expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { createTestDatabase } from './helpers/database.js';
import { getDb } from '../src/db/index.js';
import { createUser } from '../src/auth.js';
import Fastify from 'fastify';
import { authRoutes } from '../src/routes/auth.js';
import { initAccountUsage, USAGE_RULE_VERSION } from '../src/services/agents/codex/account-usage.js';
import { aggregateKey } from '../src/services/agents/codex/usage-aggregates.js';
import { readUsageCsv } from '../src/services/agents/codex/usage-csv.js';
import { runUsageJob, stopUsageJobs } from '../src/services/agents/codex/usage-collection-jobs.js';

it('publishes archived usage while the API serves login status on a separate connection', async () => {
  const fixture = createTestDatabase();
  const app = Fastify();
  try {
    vi.stubEnv('CODEX_HOME', join(fixture.dir, 'fixture-codex'));
    initAccountUsage();
    createUser({ username: 'fixture', password: 'fixture-password', role: 'admin' });
    await app.register(authRoutes, { prefix: '/api' });

    const db = getDb();
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    const day = '2025-09-01';
    const row = { day, cwd: '/project', model: null, tier: null };
    const tokens = { input_tokens: 3, cached_input_tokens: null, output_tokens: 4, reasoning_output_tokens: null, total_tokens: 7 };
    db.prepare('INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES(?,?,?)').run('native', day, timezone);
    db.prepare("INSERT INTO codex_usage_rule_versions(account,version,state) VALUES(?,?,'ready')").run('native', USAGE_RULE_VERSION);
    db.prepare('INSERT INTO codex_usage_archived_aggregates VALUES(?,?)').run('native', aggregateKey(row, tokens));
    db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,tokens) VALUES(?,?,?,?,?)')
      .run('native', 'fixture-event', day, row.cwd, JSON.stringify({ ...tokens, _timezone: timezone }));
    db.prepare('INSERT INTO codex_usage_csv_pending VALUES(?,?,1)').run('native', day);

    // Route reads still work while writes on their connection are forbidden.
    // Publishing must reconstruct the old aggregate and clear the durable marker.
    db.pragma('query_only = ON');
    const publish = runUsageJob({ kind: 'publish', account: 'native' });
    const [status] = await Promise.all([app.inject('/api/auth/status'), publish]);
    expect(status.statusCode).toBe(200);
    expect(status.json()).toMatchObject({ needsSetup: false, authenticated: false });
    expect(readUsageCsv('native')?.history).toEqual([[day, null, row.cwd, null, null, tokens, 1, null, null]]);
    expect(db.prepare('SELECT * FROM codex_usage_csv_pending').all()).toEqual([]);
  } finally {
    await stopUsageJobs();
    await app.close();
    fixture.cleanup();
    vi.unstubAllEnvs();
  }
}, 15_000);

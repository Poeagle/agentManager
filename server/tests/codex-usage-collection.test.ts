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

it('uses synchronized Codex pricing for new models, including after the worker has started',async()=>{
 const fixture=createTestDatabase();
 try{
  const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
  const {initModelPricing}=await import('../src/services/agents/model-pricing.js');
  initAccountUsage();initAccountStatus();initModelPricing();
  const db=getDb(),day='2027-01-01',start=day+'T00:00:00.000Z',end=day+'T00:05:00.000Z';
  db.prepare("INSERT INTO codex_usage_rule_versions(account,version,state) VALUES(?,?,'ready')").run('native',USAGE_RULE_VERSION);
  db.prepare('INSERT INTO codex_account_status(account,identity) VALUES(?,?)').run('native','id');
  db.prepare('INSERT INTO codex_usage_scan_boundary VALUES(?,?)').run('native',end);
  for(const [i,time] of [start,end].entries())db.prepare('INSERT INTO codex_quota_samples VALUES(?,?,?,?,?,?)')
    .run('native','id','fixture@example.invalid',time,2000000000,i);
  const tokens={input_tokens:10,cached_input_tokens:0,output_tokens:0,reasoning_output_tokens:0,total_tokens:10};
  db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tokens,hour,at) VALUES(?,?,?,?,?,?,?,?)')
    .run('native','event',day,'/p','new-model',JSON.stringify(tokens),start,end);
  const publish=async()=>{
   await runUsageJob({kind:'publish',account:'native'});
   return JSON.parse(db.prepare('SELECT data FROM codex_usage_intervals WHERE account=?').pluck().get('native') as string);
  };
  expect(await publish()).toMatchObject({reason:'unknown_weight',shares:[]});
  db.prepare('INSERT INTO agent_model_pricing VALUES(?,?,?,?)').run('codex',Date.parse(start),Date.parse(start),
   JSON.stringify({models:{'new-model':{bands:[{rates:{input:50,cached:1,output:100}}]}}}));
  expect(await publish()).toMatchObject({reason:null,rate:day,shares:[[expect.any(String),1]]});
 }finally{await stopUsageJobs();fixture.cleanup();}
},30000);

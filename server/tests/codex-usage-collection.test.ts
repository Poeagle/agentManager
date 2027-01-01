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
import * as workers from '../src/services/agents/codex/worker.js';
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
  expect(await publish()).toMatchObject({reason:'unknown_weight',weight:null});
  db.prepare('INSERT INTO agent_model_pricing VALUES(?,?,?,?)').run('codex',Date.parse(start),Date.parse(start),
   JSON.stringify({models:{'new-model':{bands:[{rates:{input:50,cached:1,output:100}}]}}}));
  const measured=await publish();
  expect(measured).toMatchObject({reason:null,rate:day,weight:expect.any(Number),hours:[[start,1]]});
  expect(measured).not.toHaveProperty('shares');
 }finally{await stopUsageJobs();fixture.cleanup();}
},30000);

it('skips worker startup for completed or absent hour ledgers and retries unfinished accounts',async()=>{
  const fixture = createTestDatabase();
  const create = vi.spyOn(workers, 'createCodexWorker');
  try {
    vi.stubEnv('CODEX_HOME', join(fixture.dir, 'fixture-codex'));
    initAccountUsage();
    const db = getDb();
    db.prepare('INSERT OR REPLACE INTO codex_usage_dedup_status(account,ready,hour_backfilled) VALUES(?,1,1)').run('native');
    const check = (account: string) => runUsageJob({ kind: 'backfill', account });
    await check('native');
    await check('missing');
    expect(create).not.toHaveBeenCalled();
    db.prepare('UPDATE codex_usage_dedup_status SET hour_backfilled=0 WHERE account=?').run('native');
    await check('native');
    expect(create).toHaveBeenCalledTimes(1);
    expect(db.prepare('SELECT hour_backfilled FROM codex_usage_dedup_status WHERE account=?').pluck().get('native')).toBe(1);
  } finally {
    await stopUsageJobs();
    create.mockRestore();
    fixture.cleanup();
    vi.unstubAllEnvs();
  }
}, 15_000);

it('refreshes API receipts while a previous provider source is still staged',async()=>{
 const fixture=createTestDatabase();
 const {startUsageArchive}=await import('../src/services/agents/codex/usage-archive.js');
 const {updateAgentManagement}=await import('../src/services/agents/management-store.js');
 const {recordApiReceipt}=await import('../src/services/agents/gateway-receipts.js');
 const {refreshUsageReports,readUsageReport,usageReportTarget,stopUsageReports}=await import('../src/services/agents/codex/usage-reports.js');
 const {usageDay,usageTimezone}=await import('../src/services/agents/codex/usage-time.js');
 try{
  vi.stubEnv('CODEX_HOME',join(fixture.dir,'fixture-codex'));
  (await import('../src/services/agents/model-pricing.js')).initModelPricing();
  startUsageArchive();
  updateAgentManagement('codex',()=>({defaults:{},providers:[{id:'meter',name:'Meter',kind:'responses',enabled:true,
   fields:{baseUrl:'https://fixture.invalid/v1',models:['m'],authMode:'api'}}]}));
  const account='provider:meter',db=getDb(),timezone=usageTimezone(),now=Date.now(),day=usageDay(now,timezone);
  const target=usageReportTarget([account],false);
  const old=['provider',join(fixture.dir,'old-provider'),'previous'];
  db.prepare('INSERT INTO codex_usage_sources VALUES(?,?)').run(account,JSON.stringify(old));
  db.prepare('INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES(?,?,?)').run(account,day,timezone);
  db.prepare('INSERT INTO codex_usage_status VALUES(?,?,NULL,0)').run(account,new Date(now-60000).toISOString());
  db.prepare("INSERT INTO codex_usage_rule_versions(account,version,state) VALUES(?,?,'ready')").run(account,USAGE_RULE_VERSION);
  db.prepare('INSERT INTO codex_usage_snapshots VALUES(?,1)').run(account);
  db.prepare('INSERT INTO codex_usage_dedup_status(account,ready) VALUES(?,1)').run(account);
  db.prepare('INSERT INTO codex_usage_dedup_events VALUES(?,?,?,?,?,?,?,?,?,?)').run(account,Buffer.alloc(32,1).toString('hex'),day,
   '/old-project','m',null,null,JSON.stringify({_timezone:timezone,input_tokens:100,cached_input_tokens:0,
    output_tokens:1,reasoning_output_tokens:0,total_tokens:101}),day+'T00:00:00Z',new Date(now).toISOString());
  await runUsageJob({kind:'publish',account});
  const add=(id:number)=>recordApiReceipt(account,now,id%2?'/project':'/another',undefined,'m',
   {input_tokens:10,cached_input_tokens:5,output_tokens:2,total_tokens:12},String(id),{unit:'USD',amount:0.01});
  add(0);
  await refreshUsageReports();
  expect(await readUsageReport(target,'day')).toMatchObject({rows:[{api_cost:{coverage:{total:1}}}]});
  for(let i=1;i<68;i++)add(i);
  await runUsageJob({kind:'prepare',account});
  expect(db.prepare('SELECT body IS NOT NULL FROM account_ram.report_preview WHERE account=?').pluck().get(account)).toBe(1);
  add(67); // duplicate delivery
  for(let pass=0;pass<2;pass++){
   await refreshUsageReports();
   for(const unit of ['day','hour'] as const){
    const report=await readUsageReport(target,unit,{from:day,to:day});
    const project={tokens:{total_tokens:408},api_cost:{coverage:{total:34}}};
    expect(report).toMatchObject({partial:true,rows:[project,project]});
    expect(await readUsageReport(target,unit,{view:'periods'})).toMatchObject({
     rows:[{tokens:{total_tokens:816},api_cost:{coverage:{total:68}}}]});
   }
  }
 }finally{
  await stopUsageReports();await stopUsageJobs();fixture.cleanup();vi.unstubAllEnvs();
 }
},30000);

it('serves an appended receipt and its ranking before the archive advances, then restores the same totals',async()=>{
 const fixture=createTestDatabase();
 const {startUsageArchive,restoreUsageArchive}=await import('../src/services/agents/codex/usage-archive.js');
 const {dailyManifest}=await import('../src/services/agents/codex/usage-csv.js');
 const {refreshUsageReports,readUsageReport,readAccountRanking,usageReportTarget,stopUsageReports,restoreUsageReports}=await import('../src/services/agents/codex/usage-reports.js');
 const {usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
 const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
 const {initModelPricing}=await import('../src/services/agents/model-pricing.js');
 const {closeDb,initDb}=await import('../src/db/index.js');
 const {usageDay,usageTimezone}=await import('../src/services/agents/codex/usage-time.js');
 vi.stubEnv('CODEX_HOME',join(fixture.dir,'fixture-codex'));
 try{
  initModelPricing();startUsageArchive();
  const account='native',db=getDb(),timezone=usageTimezone(),day=usageDay(Date.now(),timezone);
  const target=usageReportTarget([account],false);
  // Advance the watermark on each append. One row moves from the live
  // minute to the closed prefix, and one new row replaces the overlay.
  const now=Date.parse(day+'T12:00:00'),at=(n:number)=>new Date(now+n*60000).toISOString();
  const offset=-new Date(now).getTimezoneOffset();
  const pad=(n:number)=>String(Math.abs(n)).padStart(2,'0');
  const hour=day+'T12:00:00'+(offset>=0?'+':'-')+pad(Math.trunc(offset/60))+':'+pad(offset%60);
  const rate=(input:number)=>({input,cached:1,output:10});
  db.prepare('INSERT INTO agent_model_pricing VALUES(?,?,?,?)').run('openai',1,1,
    JSON.stringify({models:{'gpt-6-astra':{bands:[{min_input_tokens:0,rates:rate(2)},{min_input_tokens:80,rates:rate(6)}]}}}));
  const {loadModelPricing}=await import('../src/services/agents/model-pricing.js');
  loadModelPricing();
  db.prepare("INSERT INTO codex_usage_rule_versions(account,version,state) VALUES(?,?,'ready')").run(account,USAGE_RULE_VERSION);
  db.prepare('INSERT INTO codex_usage_sources(account,identity) VALUES(?,?)').run(account,usageIdentity(getCodexEnvironment(account)));
  db.prepare('INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES(?,?,?)').run(account,day,timezone);
  db.prepare('INSERT INTO codex_usage_snapshots VALUES(?,1)').run(account);
  db.prepare('INSERT INTO codex_usage_dedup_status(account,ready) VALUES(?,1)').run(account);
  const add=(n:number)=>{
   db.prepare('INSERT OR REPLACE INTO codex_usage_status VALUES(?,?,NULL,0)').run(account,at(n));
   db.prepare('INSERT INTO codex_usage_dedup_events VALUES(?,?,?,?,?,?,?,?,?,?)').run(account,Buffer.alloc(32,n).toString('hex'),day,
    '/data/alice/app','gpt-6-astra',null,null,JSON.stringify({_timezone:timezone,input_tokens:50,cached_input_tokens:2,
     output_tokens:4,reasoning_output_tokens:1,total_tokens:54}),hour,at(n));
   db.prepare('INSERT OR REPLACE INTO codex_usage_csv_pending VALUES(?,?,?)').run(account,day,n);
  };
  add(1);
  await runUsageJob({kind:'publish',account});
  const prior=dailyManifest(account)!;
  add(2);
  await runUsageJob({kind:'prepare',account});
  let checked=false;
  await refreshUsageReports({account,remaining:Promise.resolve(),persist:async()=>{
   expect(dailyManifest(account)!.digest).toBe(prior.digest);
   expect(await readUsageReport(target,'day')).toMatchObject({checked_at:at(2),rows:[{tokens:{total_tokens:108}}]});
   expect(readAccountRanking(target,{date:day,dimension:'project'})).toMatchObject({rows:[{requests:2}]});
   checked=true;
   await runUsageJob({kind:'persist',account});
  }});
  expect(checked).toBe(true);
  expect(dailyManifest(account)!.checkpoint).toBe(at(2));
  for(const n of [3,4]){
   add(n);
   await runUsageJob({kind:'prepare',account});
   await refreshUsageReports({account,remaining:Promise.resolve(),persist:async()=>{
    await runUsageJob({kind:'persist',account});
   }});
   for(const unit of ['day','hour'] as const){
    const view=await readUsageReport(target,unit);
    expect(view).toMatchObject({checked_at:at(n),rows:[{tokens:{total_tokens:54*n}}]});
    // Each request stays in the first band even as their combined input crosses 80.
    expect(view.rows[0].estimated_usd).toBeCloseTo(n*138/1e6,12);
   }
   expect(readAccountRanking(target,{date:day,dimension:'project'})).toMatchObject({rows:[{requests:n}]});
  }
  await stopUsageJobs();await stopUsageReports();
  closeDb();await initDb(startUsageArchive);
  await restoreUsageArchive(new AbortController().signal);
  expect(getDb().prepare('SELECT count(*) FROM codex_usage_records').pluck().get()).toBe(4);
  await restoreUsageReports();
  expect(await readUsageReport(target,'day')).toMatchObject({checked_at:at(4),rows:[{tokens:{total_tokens:216}}]});
 }finally{await stopUsageJobs();await stopUsageReports();fixture.cleanup();vi.unstubAllEnvs();}
},30000);

it('retries a blocked manifest swap and replays only the durable cursor and pending quota after worker loss',async()=>{
 const fixture=createTestDatabase();
 const {mkdirSync,rmdirSync,rmSync}=await import('node:fs');
 const {startUsageArchive,restoreUsageArchive}=await import('../src/services/agents/codex/usage-archive.js');
 const {dailyManifest,usageCsvDirectory}=await import('../src/services/agents/codex/usage-csv.js');
 const {stageQuotaSample}=await import('../src/services/agents/codex/usage-archive-data.js');
 const {closeDb,initDb}=await import('../src/db/index.js');
 const {usageDay,usageTimezone}=await import('../src/services/agents/codex/usage-time.js');
 const create=vi.spyOn(workers,'createCodexWorker');
 try{
  vi.stubEnv('CODEX_HOME',join(fixture.dir,'fixture-codex'));
  startUsageArchive();
  const account='native',timezone=usageTimezone(),day=usageDay(Date.now(),timezone);
  const at=(n:number)=>new Date(Date.now()-100+n).toISOString();
  getDb().prepare("INSERT INTO codex_usage_rule_versions(account,version,state) VALUES(?,?,'ready')").run(account,USAGE_RULE_VERSION);
  getDb().prepare('INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES(?,?,?)').run(account,day,timezone);
  const change=(n:number)=>{
   const db=getDb();
   db.prepare('INSERT OR REPLACE INTO codex_usage_status VALUES(?,?,NULL,0)').run(account,at(n));
   db.prepare('INSERT OR REPLACE INTO codex_usage_file_checkpoints VALUES(?,?,?)').run(account,'fixture',JSON.stringify({offset:n}));
   db.prepare('INSERT INTO codex_usage_event_ids VALUES(?,?,?,?)').run(account,Buffer.alloc(32,n),day,timezone);
  };
  const offset=()=>getDb().prepare("SELECT checkpoint->>'$.offset' FROM codex_usage_file_checkpoints WHERE account=?").pluck().get(account);
  change(1);
  await runUsageJob({kind:'publish',account});
  const first=dailyManifest(account)!;
  change(2);
  await runUsageJob({kind:'prepare',account});
  expect(dailyManifest(account)!.digest).toBe(first.digest);
  const previous=join(usageCsvDirectory(account),'manifest.previous.json');
  rmSync(previous,{force:true});mkdirSync(previous);
  try{await expect(runUsageJob({kind:'persist',account})).rejects.toThrow();}
  finally{rmdirSync(previous);}
  expect(dailyManifest(account)!.digest).toBe(first.digest);
  await runUsageJob({kind:'persist',account});
  await runUsageJob({kind:'persist',account});
  const second=dailyManifest(account)!;
  expect(second.digest).not.toBe(first.digest);
  stageQuotaSample([account,'source','fixture@example.invalid',at(3),2000000000,33]);
  change(3);
  await runUsageJob({kind:'prepare',account});
  expect(dailyManifest(account)!.digest).toBe(second.digest);
  const writer=create.mock.results[create.mock.calls.findIndex(([name])=>name==='usage-collection-worker')].value;
  await writer.terminate();
  await stopUsageJobs();
  closeDb();await initDb(startUsageArchive);
  await restoreUsageArchive(new AbortController().signal);
  expect(offset()).toBe(2);
  expect(getDb().prepare('SELECT count(*) FROM codex_quota_samples').pluck().get()).toBe(1);
  change(3);
  expect(()=>change(3)).toThrow('Duplicate usage identity');
  await runUsageJob({kind:'publish',account});
  expect(offset()).toBe(3);
  expect(getDb().prepare('SELECT count(*) FROM codex_usage_records').pluck().get()).toBe(3);
  expect(getDb().prepare('SELECT count(*) FROM codex_quota_samples').pluck().get()).toBe(1);
 }finally{await stopUsageJobs();create.mockRestore();fixture.cleanup();vi.unstubAllEnvs();}
},30000);

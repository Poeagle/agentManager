import {afterEach,expect,it,vi} from 'vitest';
import {join} from 'node:path';
import {readFileSync,writeFileSync} from 'node:fs';
import {createTestDatabase} from './helpers/database.js';
import {closeDb,getDb,initDb} from '../src/db/index.js';
import {initAccountUsage} from '../src/services/agents/codex/account-usage.js';
import {initAccountStatus} from '../src/services/agents/codex/account-status.js';
import {dailyManifest,usageCsvDirectory,readMinuteRows} from '../src/services/agents/codex/usage-csv.js';
import {startUsageArchive,flushUsageArchive,restoreUsageArchive} from '../src/services/agents/codex/usage-archive.js';

let fixture:ReturnType<typeof createTestDatabase>;
afterEach(()=>fixture?.cleanup());

it('retires account tables only after a lossless CSV cutover and replays identity-only, live and closed receipts',async()=>{
 fixture=createTestDatabase();
 initAccountUsage();
 initAccountStatus();
 let db=getDb();
 const day='2026-09-01',at=day+'T12:01:32.123Z';
 const tokens={input_tokens:6,cached_input_tokens:null,output_tokens:2,reasoning_output_tokens:1,total_tokens:8,
    _session:'s',_turn:'t',_legacy_key:'a'.repeat(64),_request_key:'b'.repeat(64)};
 db.prepare('INSERT INTO codex_usage_event_ids VALUES(?,?,?,?)').run('native',Buffer.alloc(32,5),day,'UTC');
 db.prepare('INSERT INTO codex_usage_dedup_events VALUES(?,?,?,?,?,?,?,?,?,?)').run('native','c'.repeat(64),day,'/data/a/app','test',null,null,JSON.stringify(tokens),day+'T12:00:00Z',at);
 db.prepare('INSERT INTO codex_quota_samples VALUES(?,?,?,?,?,?)').run('native','i','test@example.invalid',at,1900000000,15);
 db.prepare('INSERT INTO codex_usage_intervals VALUES(?,?,?,?,?)').run('native','i',at,day+'T12:00:00Z','{"hours":[]}');
 db.prepare('INSERT INTO codex_usage_file_checkpoints VALUES(?,?,?)').run('native','f','{"offset":10}');
 const raw=()=>db.prepare('SELECT * FROM codex_usage_records ORDER BY event_id').all();
 const expected=raw();
 closeDb();
 expect((await initDb(startUsageArchive)).backup).toBe('pages');
 db=getDb();
 initAccountUsage();
 initAccountStatus();
 const durable=()=>db.prepare("SELECT name FROM main.sqlite_schema WHERE name IN ('codex_usage_records','codex_quota_samples','codex_usage_intervals','codex_usage_file_checkpoints','codex_usage_events')").all();
 expect(durable()).toEqual([]);
 expect(raw()).toEqual(expected);
 const first=dailyManifest('native')!;
 expect(readMinuteRows('native',day,first)).toMatchObject([[day,day+'T12:01:00.000Z','/data/a/app','test',null,{total_tokens:8},1,'s',null,day+'T12:00:00Z',at,'c'.repeat(64)]]);
 const tomorrow='2026-09-02';
 db.prepare('INSERT INTO codex_usage_event_ids VALUES(?,?,?,?)').run('native','text-id',tomorrow,'UTC');
 flushUsageArchive('native');
 expect(dailyManifest('native')!.dates[day].usage).toBe(first.dates[day].usage);
 closeDb();
 await initDb();
 startUsageArchive();
 await restoreUsageArchive(new AbortController().signal);
 db=getDb();
 expect(durable()).toEqual([]);
 expect(raw()).toHaveLength(3);
 expect(raw()).toEqual(expect.arrayContaining(expected));
 expect(db.prepare('SELECT used FROM codex_quota_samples').pluck().get()).toBe(15);
 expect(db.prepare('SELECT data FROM codex_usage_intervals').pluck().get()).toBe('{"hours":[]}');
 expect(db.prepare('SELECT checkpoint FROM codex_usage_file_checkpoints').pluck().get()).toBe('{"offset":10}');
 const file=join(usageCsvDirectory('native'),dailyManifest('native')!.dates[day].usage);
 const contents=readFileSync(file);
 closeDb();
 writeFileSync(file,'bad');
 await initDb();
 startUsageArchive();
 const {readUsageReport,usageReportTarget}=await import('../src/services/agents/codex/usage-reports.js');
 const {tryRunUsageJob}=await import('../src/services/agents/codex/usage-collection-jobs.js');
 const target=usageReportTarget(['native'],false);
 await expect(restoreUsageArchive(new AbortController().signal)).rejects.toThrow(/checksum/i);
 db=getDb();
 expect(raw()).toEqual([]);
 expect(db.prepare('SELECT count(*) FROM codex_usage_file_checkpoints').pluck().get()).toBe(0);
 expect(tryRunUsageJob({kind:'publish',account:'native'})).toBeUndefined();
 expect(await readUsageReport(target,'day')).toMatchObject({report_pending:false,partial:true,rows:[],error:expect.stringContaining('加载失败')});
 writeFileSync(file,contents);
 await restoreUsageArchive(new AbortController().signal);
 expect(raw()).toHaveLength(3);
 expect(raw()).toEqual(expect.arrayContaining(expected));
},30000);

it('replays quota samples after an interrupted publish and shares the index with a collection worker',async()=>{
 fixture=createTestDatabase();
 const {initModelPricing}=await import('../src/services/agents/model-pricing.js');
 const {stageQuotaSample}=await import('../src/services/agents/codex/usage-archive-data.js');
 const {runUsageJob,stopUsageJobs}=await import('../src/services/agents/codex/usage-collection-jobs.js');
 const {markUsageCsvPending}=await import('../src/services/agents/codex/usage-csv-export.js');
 const {accountIndex}=await import('../src/db/account-index.js');
 const {existsSync}=await import('node:fs');
 initModelPricing();
 startUsageArchive();
 const root=accountIndex(fixture.path)!;
 const at='2026-10-21T12:01:00.000Z';
 const sample=['native','identity','test@example.invalid',at,1900000000,25];
 stageQuotaSample(sample);
 closeDb();
 expect(existsSync(root)).toBe(false);
 await initDb();
 startUsageArchive();
 await restoreUsageArchive(new AbortController().signal);
 const db=getDb();
 expect(db.prepare("SELECT count(*) FROM codex_quota_samples").pluck().get()).toBe(1);
 db.prepare("INSERT INTO codex_account_status(account,identity) VALUES('native','identity')").run();
 db.prepare("INSERT INTO codex_usage_sources VALUES('native','identity')").run();
 db.prepare("INSERT INTO codex_usage_status VALUES('native',?,NULL,0)").run(at);
 markUsageCsvPending('native','2026-10-21');
 try{
  await runUsageJob({kind:'publish-pending',account:'native'});
  expect(db.prepare('SELECT count(*) FROM codex_usage_csv_pending').pluck().get()).toBe(0);
  expect(dailyManifest('native')!.version).toBe(3);
 }finally{await stopUsageJobs();}
 // Simulate a crash between manifest publication and removing a staged sample.
 stageQuotaSample(sample);
 closeDb();
 await initDb();
 startUsageArchive();
 await restoreUsageArchive(new AbortController().signal);
 expect(getDb().prepare('SELECT count(*) FROM codex_quota_samples').pluck().get()).toBe(1);
 expect(getDb().prepare('SELECT count(*) FROM codex_usage_csv_pending').pluck().get()).toBe(0);
},30000);

it('rolls back retirement if an unrepresentable column would be lost',async()=>{
 fixture=createTestDatabase();
 initAccountUsage();
 initAccountStatus();
 getDb().exec(`ALTER TABLE codex_usage_records ADD COLUMN future TEXT;
   INSERT INTO codex_usage_records(account,event_id,seen_day,future) VALUES('native','receipt','2026-12-25','preserve')`);
 closeDb();
 await expect(initDb(startUsageArchive)).rejects.toThrow();
 await initDb();
 const db=getDb();
 expect(db.prepare('SELECT future FROM main.codex_usage_records').pluck().get()).toBe('preserve');
 expect(db.prepare("SELECT name FROM main.sqlite_schema WHERE name='codex_csv_accounts'").get()).toBeUndefined();
});

it('boots and restores an empty archive alongside the two independent session statistics shards',async()=>{
 fixture=createTestDatabase();
 closeDb();
 const {config}=await import('../src/config.js');
 config.dbPath=join(fixture.dir,'new.db');
 expect((await initDb(startUsageArchive)).to).toBe(43);
 const db=getDb();
 db.prepare("INSERT INTO codex_usage_event_ids VALUES('native',zeroblob(32),'2026-12-28','UTC')").run();
 flushUsageArchive('native');
 closeDb();
 expect((await initDb(startUsageArchive)).backup).toBe('none');
 await restoreUsageArchive(new AbortController().signal);
 expect(getDb().prepare('SELECT count(*) FROM codex_usage_event_ids').pluck().get()).toBe(1);
 expect(getDb().prepare('SELECT count(*) FROM session_statistics_sources').pluck().get()).toBe(0);
},30000);

it('stages quota during restore, cancels without publishing and replays the sample once',async()=>{
 fixture=createTestDatabase();
 startUsageArchive();
 closeDb();
 await initDb(startUsageArchive);
 const {collectAccountStatus}=await import('../src/services/agents/codex/account-status.js');
 const {accountIndexState}=await import('../src/db/account-index.js');
 expect(accountIndexState).toBe('loading');
 const stream=await import('../src/services/agents/codex/stream.js');
 const request=async(method:string)=>method==='account/read'
    ?{account:{type:'chatgpt',email:'test@example.invalid'}}
    :{rateLimits:{secondary:{usedPercent:27,windowDurationMins:10080,resetsAt:Date.now()/1000+604800}}};
 vi.spyOn(stream,'withCodexConnection').mockImplementation(async callback=>callback(request));
 await collectAccountStatus('native',undefined,()=>{});
 const samples=()=>getDb().prepare('SELECT used FROM codex_quota_samples').pluck().all();
 expect(samples()).toEqual([]);
 const controller=new AbortController();
 const loading=restoreUsageArchive(controller.signal);
 controller.abort();
 await loading;
 expect(samples()).toEqual([]);
 await restoreUsageArchive(new AbortController().signal);
 expect(samples()).toEqual([27]);
 closeDb();
 await initDb(startUsageArchive);
 await restoreUsageArchive(new AbortController().signal);
 expect(samples()).toEqual([27]);
},30000);

it('restores only filenames for closed dates, resolves old aliases and merges late records without copying history',async()=>{
 fixture=createTestDatabase();
 const {resolveTargetUsage}=await import('../src/services/agents/codex/usage-target.js');
 const {usageTimezone}=await import('../src/services/agents/codex/usage-time.js');
 initAccountUsage();initAccountStatus();
 const day='2025-01-01',account='native',zone=usageTimezone(),at=day+'T07:01:20Z';
 const insert=(id:number)=>{
  const db=getDb(),key=Buffer.alloc(32,id);
  db.prepare('INSERT INTO codex_usage_event_ids VALUES(?,?,?,?)').run(account,key,day,zone);
  db.prepare('INSERT INTO codex_usage_dedup_events VALUES(?,?,?,?,?,?,?,?,?,?)').run(account,key.toString('hex'),day,
    '/data/alice/交易,app','test',null,null,JSON.stringify({_session:'session',_timezone:zone,input_tokens:5,cached_input_tokens:2,
     output_tokens:4,reasoning_output_tokens:1,total_tokens:9}),day+'T07:00:00Z',at);
 };
 insert(1);insert(3);
 const rows=()=>getDb().prepare('SELECT * FROM codex_usage_records ORDER BY event_id').all();
 const before=rows();
 startUsageArchive();
 const restart=async()=>{
  closeDb();await initDb(startUsageArchive);
  await restoreUsageArchive(new AbortController().signal);
 };
 await restart();
 const active=()=>getDb().prepare('SELECT COUNT(*) FROM account_ram.codex_usage_live').pluck().get();
 expect(active()).toBe(0);
 const {receiptLookup}=await import('../src/services/agents/codex/usage-partitions.js');
 const point=()=>getDb().prepare(`SELECT total_tokens FROM ${receiptLookup(getDb(),"'native'","@id","@at")}`).pluck();
 expect(point().get({id:Buffer.alloc(32,1),at})).toBe(9);
 expect(rows()).toEqual(before);
 const key=Buffer.alloc(32,1).toString('hex');
 const duplicate=resolveTargetUsage(getDb(),account,[{key,request_key:key,alias_key:null,day,cwd:'/data/alice/交易,app',model:'test',tier:null,
    tokens:{input_tokens:5,cached_input_tokens:2,output_tokens:6,reasoning_output_tokens:1,total_tokens:11}}]);
 expect(duplicate?.events).toHaveLength(0);
 expect(duplicate?.conflicts).toHaveLength(1);
 insert(2);
 expect(point().get({id:Buffer.alloc(32,2),at})).toBe(9);
 expect(active()).toBe(1);
 const expected=rows();
 flushUsageArchive(account);
 expect(active()).toBe(0);
 expect(rows()).toEqual(expected);
 await restart();
 // Unrelated incremental reads must not scan any old partition.
 const root=usageCsvDirectory(account);
 const file=join(root,dailyManifest(account)!.dates[day].usage);
 const bytes=readFileSync(file);
 writeFileSync(file,'broken');
 try{
  expect(getDb().prepare('SELECT * FROM codex_usage_dedup_events WHERE account=? AND day>=?').all(account,'2025-01-02')).toEqual([]);
  const {projectedUsageAggregates}=await import('../src/services/agents/codex/usage-aggregates.js');
  expect(projectedUsageAggregates(account,'2025-01-02')).toEqual([]);
  expect(()=>point().get({id:Buffer.alloc(32,1),at})).toThrow(/checksum/i);
 }finally{writeFileSync(file,bytes);}
 expect(rows()).toEqual(expected);
 expect(active()).toBe(0);
},30000);

it('keeps unchanged quota intervals intact and revisits the exact pair for a late receipt',async()=>{
 fixture=createTestDatabase();
 vi.stubEnv('TZ','UTC');
 try{
  initAccountUsage();initAccountStatus();
  const {exportUsageCsv,markUsageCsvPending}=await import('../src/services/agents/codex/usage-csv-export.js');
  const db=getDb(),day=new Date().toISOString().slice(0,10),account='native';
  const at=(n:number)=>day+'T00:0'+n+':00.000Z';
  db.prepare("INSERT INTO codex_account_status(account,identity) VALUES(?,'id')").run(account);
  db.prepare('INSERT INTO codex_usage_scan_boundary VALUES(?,?)').run(account,at(5));
  for(const n of [0,1,2,3])db.prepare('INSERT INTO codex_quota_samples VALUES(?,?,?,?,?,?)')
   .run(account,'id','fixture@example.invalid',at(n),2000000000,n);
  startUsageArchive();
  exportUsageCsv(account);
  db.exec(`CREATE TEMP TRIGGER immutable_first_pair BEFORE INSERT ON account_ram.codex_usage_intervals
    WHEN NEW.end='${at(1)}' BEGIN SELECT RAISE(ABORT,'recalculated untouched pair'); END`);
  const add=(n:number)=>{
   const id=Buffer.alloc(32,n);
   db.prepare('INSERT INTO codex_usage_event_ids VALUES(?,?,?,?)').run(account,id,day,'UTC');
   db.prepare('INSERT INTO codex_usage_dedup_events VALUES(?,?,?,?,?,?,?,?,?,?)').run(account,id.toString('hex'),day,
    '/data/alice/app','gpt-6-astra',null,null,JSON.stringify({_timezone:'UTC',input_tokens:50,cached_input_tokens:2,
     output_tokens:4,reasoning_output_tokens:1,total_tokens:54}),at(0),at(n));
   markUsageCsvPending(account,day);
   exportUsageCsv(account);
  };
  const reason=(n:number)=>db.prepare("SELECT data->>'$.reason' FROM codex_usage_intervals WHERE account=? AND end=?").pluck().get(account,at(n));
  expect(reason(2)).toBe('no_receipt');
  add(3);
  expect(reason(3)).not.toBe('no_receipt');
  expect(reason(2)).toBe('no_receipt');
  add(2);
  expect(reason(2)).not.toBe('no_receipt');
  expect(reason(1)).toBe('no_receipt');
 }finally{vi.unstubAllEnvs();}
},30000);

it('appends new receipts in publication order, preserves the prior generation and replaces edits',async()=>{
 fixture=createTestDatabase();
 initAccountUsage();initAccountStatus();
 startUsageArchive();
 const {usageDay,usageTimezone}=await import('../src/services/agents/codex/usage-time.js');
 const {readPart}=await import('../src/services/agents/codex/usage-csv.js');
 const timezone=usageTimezone(),day=usageDay(Date.now(),timezone),root=usageCsvDirectory('native');
 const insert=(id:number)=>getDb().prepare('INSERT INTO codex_usage_event_ids VALUES(?,?,?,?)')
   .run('native',Buffer.alloc(32,id),day,timezone);
 const publish=()=>{
  flushUsageArchive('native');
  return dailyManifest('native')!.dates[day].usage;
 };
 insert(5);
 const first=publish(),prefix=readFileSync(join(root,first),'utf8');
 insert(2);
 const second=publish();
 expect(readFileSync(join(root,second),'utf8').startsWith(prefix)).toBe(true);
 expect(readFileSync(join(root,first),'utf8')).toBe(prefix);
 expect(readPart(root,second)).toHaveLength(2);
 getDb().prepare('DELETE FROM codex_usage_event_ids WHERE account=? AND event_id=?').run('native',Buffer.alloc(32,2));
 expect(readPart(root,publish())).toHaveLength(1);
 insert(1);
 writeFileSync(join(root,first),prefix.slice(0,-5));
 expect(readPart(root,publish())).toHaveLength(2);
 closeDb();
 await initDb(startUsageArchive);
 await restoreUsageArchive(new AbortController().signal);
 expect(getDb().prepare('SELECT count(*) FROM codex_usage_records').pluck().get()).toBe(2);
});

it('reuses prior quota hours, invalidates corrected intervals and preserves a reset inside today',async()=>{
 fixture=createTestDatabase();
 initAccountUsage();initAccountStatus();startUsageArchive();
 const {quotaSummary}=await import('../src/services/agents/codex/quota-ledger.js');
 const db=getDb(),day='2026-12-28',cutoff=day+'T17:00:00Z';
 const save=(date:string,value:number|null)=>{
  const start=date+'T12:00:00Z',end=date+'T12:01:00Z';
  const data={start,end,change:value,reason:value===null?'window':null,
    reset:Date.parse(end)/1000+7*86400,hours:[[start,value]]};
  db.prepare('INSERT OR REPLACE INTO codex_usage_intervals VALUES(?,?,?,?,?)').run('native','a',end,start,JSON.stringify(data));
 };
 const summary=(use:boolean)=>quotaSummary('native','UTC','a',[],null,[],cutoff,use);
 save('2026-11-01',5);
 expect(summary(true)).toEqual(summary(false));
 save(day,null);
 expect(summary(true)).toEqual(summary(false));
 expect(summary(true).segments).toHaveLength(2);
 const later=day+'T17:41:00Z';
 const readAt=(at:string,use:boolean)=>quotaSummary('native','UTC','a',[],null,[],at,use);
 const parse=vi.spyOn(JSON,'parse');
 try{
  const result=readAt(later,true);
  expect(parse.mock.calls.some(([raw])=>raw.includes(day+'T12:01:00Z')&&raw.includes('"change":'))).toBe(false);
  expect(result).toEqual(readAt(later,false));
 }finally{parse.mockRestore();}
 expect(readAt(day+'T10:00:00Z',true)).toEqual(readAt(day+'T10:00:00Z',false));
 save(day,2);
 expect(summary(true)).toEqual(summary(false));
 expect(summary(true).range.observed).toBe(7);
 save(day,null);
 save('2026-11-01',8);
 expect(summary(true).range.observed).toBe(8);
 expect(summary(true)).toEqual(summary(false));
 db.prepare('DELETE FROM codex_usage_intervals WHERE end<?').run(day);
 expect(summary(true)).toEqual(summary(false));
 expect(summary(true).range.observed).toBe(0);
});

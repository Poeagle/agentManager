import {it,expect,beforeEach,afterEach} from 'vitest';
import {createTestDatabase} from './helpers/database.js';
import {encodeCsv,decodeCsv,publishUsageCsv,readUsageCsv,usageCsvDirectory,csvUsageBreakdown} from '../src/services/agents/codex/usage-csv.js';
import {renameSync,writeFileSync,readdirSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
let fixture:ReturnType<typeof createTestDatabase>;beforeEach(()=>fixture=createTestDatabase());afterEach(()=>fixture.cleanup());
it('roundtrips paths and metadata without losing commas, quotes, newlines, nulls or zero',()=>{
 const rows=[['/a,b/"c"\nfile',null,0,{input_tokens:123}]];expect(decodeCsv(encodeCsv(['path','model','quota','tokens'],rows))).toEqual(rows);expect(()=>decodeCsv('x\n"broken')).toThrow();
});
it('atomically replaces daily files while preserving history across a rollover and restart',()=>{
 const history=[['2026-01-01','2026-01-01T10:00:00Z','/p','model','fast',{total_tokens:10},1,'session']];
 publishUsageCsv('account',{day:'2026-01-01',timezone:'UTC',current:history,history:[],quota:[]});
 expect(readUsageCsv('account')?.current).toEqual(history);
 // An interrupted writer cannot change the published generation.
 writeFileSync(join(usageCsvDirectory('account'),'interrupted.tmp'),'partial');expect(readUsageCsv('account')?.current).toEqual(history);
 publishUsageCsv('account',{day:'2026-01-02',timezone:'UTC',current:[],history,quota:[]});expect(readUsageCsv('account')).toMatchObject({day:'2026-01-02',current:[],history});
 publishUsageCsv('account',{day:'2026-01-02',timezone:'UTC',current:[],history,quota:[]});expect(readdirSync(usageCsvDirectory('account')).filter(f=>f.endsWith('.csv')).length).toBeLessThanOrEqual(8);
});
it('detects corruption rather than publishing silently changed usage',()=>{
 publishUsageCsv('a',{day:'2026-01-01',timezone:'UTC',current:[],history:[],quota:[]});const dir=usageCsvDirectory('a'),file=readdirSync(dir).find(f=>f.startsWith('usage-'))!;writeFileSync(join(dir,file),'broken');expect(()=>readUsageCsv('a')).toThrow('checksum');publishUsageCsv('a',{day:'2026-01-01',timezone:'UTC',current:[],history:[],quota:[]});expect(readUsageCsv('a')?.history).toEqual([]);
});
it('migrates precise hourly usage, preserves speed and session, and rolls today into history',async()=>{
 const {vi}=await import('vitest');const {getDb}=await import('../src/db/index.js');const {initAccountUsage}=await import('../src/services/agents/codex/account-usage.js');const {exportUsageCsv}=await import('../src/services/agents/codex/usage-csv-export.js');
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-02T12:00:00Z'));initAccountUsage();const db=getDb();const tokens={input_tokens:100,cached_input_tokens:20,output_tokens:10,total_tokens:110,reasoning_output_tokens:0,requests:1,_timezone:Intl.DateTimeFormat().resolvedOptions().timeZone,_session:'session'};
 try{
 db.prepare('INSERT INTO codex_usage_events VALUES(?,?,?,?,?,?,?)').run('a','aggregate','2026-01-02','/project','gpt-6.1-sol','fast',JSON.stringify(tokens));db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tier,tokens,hour,at) VALUES(?,?,?,?,?,?,?,?,?)').run('a','event','2026-01-02','/project','gpt-6.1-sol','fast',JSON.stringify(tokens),'2026-01-02T10:00:00+00:00','2026-01-02T10:02:00Z');
 db.prepare("UPDATE codex_usage_dedup_events SET provider='api-provider' WHERE account='a'").run();exportUsageCsv('a');expect(readUsageCsv('a')?.current).toHaveLength(1);expect(readUsageCsv('a')?.current[0][8]).toBe('api-provider');vi.setSystemTime(new Date('2026-01-03T12:00:00Z'));exportUsageCsv('a');const snapshot=readUsageCsv('a')!;expect(snapshot.current).toEqual([]);expect(snapshot.history).toHaveLength(1);expect(snapshot.history[0][1]).toBe('2026-01-02T10:00:00+00:00');expect(snapshot.history[0][4]).toBe('fast');expect(snapshot.history[0][7]).toBe('session');expect(snapshot.history[0][8]).toBe('api-provider');expect(snapshot.history[0][5]).toMatchObject({total_tokens:110});
 const root=usageCsvDirectory('a');
 const files=JSON.parse(readFileSync(join(root,'manifest.json'),'utf8')).dates;
 expect(Object.keys(files)).toEqual(['2026-01-02','2026-01-03']);
 const {usage,quota}=files['2026-01-02'];
 expect(usage).toMatch(/^usage-2026-01-02-/);
 expect(quota).toMatch(/^quota-2026-01-02-/);
 expect(readFileSync(join(root,usage),'utf8')).toContain('2026-01-02T10:02:00.000Z');
 db.prepare('DELETE FROM codex_usage_dedup_events WHERE account=?').run('a');db.prepare('DELETE FROM codex_usage_events WHERE account=?').run('a');exportUsageCsv('a');expect(readUsageCsv('a')?.history).toEqual(snapshot.history);
 }finally{vi.useRealTimers();}
});
it('archives 100000 requests into bounded hourly rows with conserved totals',async()=>{
 const {getDb}=await import('../src/db/index.js');const {initAccountUsage}=await import('../src/services/agents/codex/account-usage.js');const {exportUsageCsv}=await import('../src/services/agents/codex/usage-csv-export.js');initAccountUsage();const db=getDb();
 db.prepare(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n<100000) INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tier,tokens,hour,at) SELECT 'perf',printf('%064x',n),'2025-01-01','/p'||(n%10),'gpt-6.1-sol',NULL,'{"input_tokens":10,"cached_input_tokens":0,"output_tokens":1,"total_tokens":11,"reasoning_output_tokens":0}',printf('2025-01-01T%02d:00:00+00:00',n%24),'2025-01-01T00:01:00Z' FROM seq`).run();
 const start=performance.now();exportUsageCsv('perf');const snapshot=readUsageCsv('perf')!;expect(snapshot.current).toEqual([]);expect(snapshot.history.length).toBeLessThanOrEqual(240);expect(snapshot.history.reduce((n,r)=>n+(r[5] as any).total_tokens,0)).toBe(1100000);console.log(`CSV archive: 100000 requests in ${Math.round(performance.now()-start)}ms`);
},30000);
it('keeps a validated previous generation available for recovery',()=>{
 const snapshot={day:'2026-01-01',timezone:'UTC',current:[],history:[],quota:[],observed:[['2025-01-01T00:00:00+00:00',1]]};publishUsageCsv('backup',snapshot);publishUsageCsv('backup',{...snapshot,day:'2026-01-02',history:[['2026-01-01',null,'/p',null,null,{total_tokens:1},1,null]]});
 const root=usageCsvDirectory('backup'),manifest=JSON.parse(requireRead(join(root,'manifest.json')));writeFileSync(join(root,Object.values<{usage:string}>(manifest.dates).find(x=>readFileSync(join(root,x.usage),'utf8').split('\n').length>2)!.usage),'bad');expect(()=>readUsageCsv('backup')).toThrow();expect(readUsageCsv('backup',true)?.observed).toEqual(snapshot.observed);
});
function requireRead(path:string){return readFileSync(path,'utf8');}

it('rejects a stale checkpoint after an interrupted database-to-file publication',()=>{
 publishUsageCsv('checkpoint',{day:'2026-01-01',timezone:'UTC',checkpoint:'old',current:[],history:[],quota:[]});expect(csvUsageBreakdown('checkpoint','new','UTC')).toBeNull();expect(csvUsageBreakdown('checkpoint','old','Asia/Taipei')).toBeNull();expect(csvUsageBreakdown('checkpoint','old','UTC')).toEqual([]);
});
it('keeps archived observed hours visible after raw samples have expired',async()=>{
 const {initAccountUsage,cachedAccountUsage}=await import('../src/services/agents/codex/account-usage.js');initAccountUsage();const timezone=Intl.DateTimeFormat().resolvedOptions().timeZone;
 publishUsageCsv('native',{day:'2026-01-02',timezone,current:[],history:[],quota:[],observed:[['2025-01-01T00:00:00+00:00',2]]});expect(cachedAccountUsage('native').quota_hours).toEqual([{hour:'2025-01-01T00:00:00+00:00',quota:2,legacy:true}]);
});

it('revisits the closing day when a midnight quota interval becomes eligible on the following scan',async()=>{
 const {vi}=await import('vitest');const {getDb}=await import('../src/db/index.js');
 const {initAccountUsage}=await import('../src/services/agents/codex/account-usage.js');
 const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
 const {exportUsageCsv}=await import('../src/services/agents/codex/usage-csv-export.js');
 vi.useFakeTimers();vi.stubEnv('TZ','UTC');vi.setSystemTime(new Date('2026-01-02T23:59:00Z'));initAccountUsage();initAccountStatus();const db=getDb();
 try{
  const usage=(n:number)=>JSON.stringify({input_tokens:n,cached_input_tokens:0,output_tokens:0,reasoning_output_tokens:0,total_tokens:n,requests:1});
  const add=(day:string,at:string,n:number)=>{db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tier,tokens,hour,at) VALUES(?,?,?,?,?,?,?,?,?)').run('midnight',day,day,'/p','gpt-6.1-sol',null,usage(n),day+'T'+(day.endsWith('02')?'23':'00')+':00:00+00:00',at);db.prepare('INSERT INTO codex_usage_events VALUES(?,?,?,?,?,?,?)').run('midnight',day,day,'/p','gpt-6.1-sol',null,usage(n));};
  const sample=(at:string,used:number)=>db.prepare('INSERT INTO codex_quota_samples VALUES(?,?,?,?,?,?)').run('midnight','identity','fixture@example.invalid',at,2000000000,used);
  db.prepare('INSERT INTO codex_account_status(account,identity) VALUES(?,?)').run('midnight','identity');
  db.prepare('INSERT INTO codex_quota_samples VALUES(?,?,?,?,?,?)').run('midnight','old-identity','fixture@example.invalid','2026-01-02T23:55:00Z',2000000000,80);
  sample('2026-01-02T23:53:00Z',10);sample('2026-01-02T23:58:00Z',11);add('2026-01-02','2026-01-02T23:59:00Z',100);
  db.prepare('INSERT OR REPLACE INTO codex_usage_scan_boundary VALUES(?,?)').run('midnight','2026-01-02T23:59:00Z');exportUsageCsv('midnight');
  expect(readUsageCsv('midnight')?.observed).toEqual([['2026-01-02T23:00:00+00:00',1]]);
  vi.setSystemTime(new Date('2026-01-03T00:03:00Z'));sample('2026-01-03T00:03:00Z',15);add('2026-01-03','2026-01-03T00:01:00Z',300);
  db.prepare('INSERT OR REPLACE INTO codex_usage_scan_boundary VALUES(?,?)').run('midnight','2026-01-03T00:02:00Z');exportUsageCsv('midnight');
  const {quotaSummary}=await import('../src/services/agents/codex/quota-ledger.js');
  const summary=()=>quotaSummary('midnight','UTC','identity',[],null);
  expect(summary().range).toMatchObject({observed:5,seconds:600,gaps:0,unallocated:5,unallocated_reasons:{no_receipt:1,pending:4}});
  const history=readUsageCsv('midnight')!.history;expect(history).toHaveLength(1);
  vi.setSystemTime(new Date('2026-01-03T00:08:00Z'));db.prepare('INSERT OR REPLACE INTO codex_usage_scan_boundary VALUES(?,?)').run('midnight','2026-01-03T00:08:00Z');
  for(let i=0;i<2;i++){exportUsageCsv('midnight');expect(readUsageCsv('midnight')?.observed).toEqual([['2026-01-02T23:00:00+00:00',2],['2026-01-03T00:00:00+00:00',3]]);expect(readUsageCsv('midnight')?.history).toEqual(history);}
  expect(summary().range).toMatchObject({observed:5,unallocated:1});
  expect(summary().hours.map(h=>h.quota)).toEqual([2,3]);
  vi.setSystemTime(new Date('2026-01-04T00:08:00Z'));exportUsageCsv('midnight');expect(readUsageCsv('midnight')?.observed).toEqual([['2026-01-02T23:00:00+00:00',2],['2026-01-03T00:00:00+00:00',3]]);
 }finally{vi.useRealTimers();vi.unstubAllEnvs();}
});

it('keeps verified intervals and isolates email changes and failed archive writes across accounts',async()=>{
 const {getDb}=await import('../src/db/index.js');
 const {initAccountUsage}=await import('../src/services/agents/codex/account-usage.js');
 const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
 const {publishQuotaIntervals,quotaSummary}=await import('../src/services/agents/codex/quota-ledger.js');
 initAccountUsage();initAccountStatus();
 const db=getDb();
 for(const id of ['one','two']){
  db.prepare('INSERT INTO codex_account_status(account,identity) VALUES(?,?)').run(id,id);
  db.prepare('INSERT INTO codex_usage_scan_boundary VALUES(?,?)').run(id,'2020-01-01T01:00:00.000Z');
  for(let i=0;i<4;i++)db.prepare('INSERT INTO codex_quota_samples VALUES(?,?,?,?,?,?)')
   .run(id,id,i<2?'one@example.invalid':'two@example.invalid',new Date(Date.parse('2020-01-01T00:00Z')+300000*i).toISOString(),2000000000,i);
 }
 db.exec("CREATE TRIGGER archive_error BEFORE INSERT ON codex_usage_intervals WHEN NEW.account='two' BEGIN SELECT RAISE(ABORT,'write failed'); END");
 expect(()=>publishQuotaIntervals('two','UTC')).toThrow('write failed');
 publishQuotaIntervals('one','UTC');
 const samples=(id:string)=>db.prepare('SELECT COUNT(*) FROM codex_quota_samples WHERE account=?').pluck().get(id);
 expect(samples('two')).toBe(4);
 expect(samples('one')).toBe(4); // CSV recovery needs both original endpoints.
 const {range}=quotaSummary('one','UTC','one',[],null);
 expect(range).toMatchObject({identity_changes:1,gaps:1,observed:2,unallocated:2,seconds:600,unallocated_reasons:{identity:2,no_receipt:0},gap_reasons:{identity:1}});
});

it('repairs a persisted false reset once and refreshes older CSV observations on a scheduled scan',async()=>{
 const {getDb}=await import('../src/db/index.js');
 const {initAccountUsage}=await import('../src/services/agents/codex/account-usage.js');
 const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
 const {exportUsageCsv}=await import('../src/services/agents/codex/usage-csv-export.js');
 initAccountUsage();initAccountStatus();
 const db=getDb(), start='2026-01-01T00:08:07.000Z',end='2026-01-01T00:13:07.000Z';
 db.prepare('INSERT INTO codex_account_status(account,identity) VALUES(?,?)').run('native','id');
 db.prepare('INSERT INTO codex_usage_scan_boundary VALUES(?,?)').run('native',end);
 for(const [i,time] of [start,end].entries())db.prepare('INSERT INTO codex_quota_samples VALUES(?,?,?,?,?,?)')
   .run('native','id','fixture@example.invalid',time,1798845825-i,i);
 db.prepare('INSERT INTO codex_usage_intervals VALUES(?,?,?,?,?)').run('native','id',end,start,
   JSON.stringify({start,end,reason:'window',change:null,hours:[],shares:[]}));
 for(let i=0;i<2;i++){
   exportUsageCsv('native',{scheduled:true});
   expect(readUsageCsv('native')?.observed).toEqual([[expect.any(String),1]]);
 }
});

it('distinguishes a moving zero window, a rollback, a gap and missing prices without assigning them',async()=>{
 const {getDb}=await import('../src/db/index.js');
 const {initAccountUsage}=await import('../src/services/agents/codex/account-usage.js');
 const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
 const {publishQuotaIntervals,quotaSummary}=await import('../src/services/agents/codex/quota-ledger.js');
 initAccountUsage();initAccountStatus();
 const db=getDb(),id='interval-issues',base=Date.now()-3600000;
 const at=(n:number)=>new Date(base+60000*n).toISOString();
 db.prepare('INSERT INTO codex_account_status(account,identity) VALUES(?,?)').run(id,id);
 db.prepare('INSERT INTO codex_usage_scan_boundary VALUES(?,?)').run(id,at(59));
 for(const [i,used,delta] of [[0,90,0],[5,0,300],[10,0,600],[15,2,600],[40,5,600],[45,6,605]]){
  db.prepare('INSERT INTO codex_quota_samples VALUES(?,?,?,?,?,?)').run(id,id,'one@example.invalid',at(i),Math.floor(base/1000)+604800+delta,used);
 }
 db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tier,tokens,hour,at) VALUES(?,?,?,?,?,?,?,?,?)')
   .run(id,'one',at(12).slice(0,10),'/project','unknown',null,'{"input_tokens":10}',at(12),at(12));
 publishQuotaIntervals(id,'UTC');
 const summary=()=>quotaSummary(id,'UTC',id,[],null);
 const report=summary();
 expect(report.range).toMatchObject({gaps:4,observed:2,unallocated:2,gap_reasons:{gap:1,zero_shift:1,rollback:1,window:1},unallocated_reasons:{unknown_weight:2}});
 expect(report.hours.map(h=>h.quota)).toEqual([2]);
 db.prepare("UPDATE codex_usage_intervals SET data=json_set(data,'$.reason','window') WHERE account=? AND json_extract(data,'$.change') IS NULL AND end<=?").run(id,at(10));
 expect(summary().range).toEqual(report.range);
});

it('seals complete minutes, overlays the open minute once and restores daily trees from CSV',async()=>{
 const {vi}=await import('vitest');
 const {getDb}=await import('../src/db/index.js');
 const {initAccountUsage,cachedAccountUsage,usageIdentity}=await import('../src/services/agents/codex/account-usage.js');
 const {getCodexEnvironment}=await import('../src/services/agents/codex/environments.js');
 const {initAccountStatus}=await import('../src/services/agents/codex/account-status.js');
 const {exportUsageCsv}=await import('../src/services/agents/codex/usage-csv-export.js');
 const {buildRankingIndex,rankingPage}=await import('../src/services/agents/codex/account-cycle.js');
 const {usageDay,usageTimezone}=await import('../src/services/agents/codex/usage-time.js');
 vi.useFakeTimers();
 try{
  const account='native',timezone=usageTimezone();
  const at=(seconds:number)=>new Date(Date.parse('2026-12-10T10:00:00Z')+seconds*1000).toISOString();
  vi.setSystemTime(new Date(at(95)));
  initAccountUsage();initAccountStatus();
  const db=getDb(),identity=usageIdentity(getCodexEnvironment(account)),date=usageDay(Date.now(),timezone);
  db.prepare("INSERT INTO codex_usage_sources VALUES('native',?)").run(identity);
  db.prepare("INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES('native',?,?)").run(date,timezone);
  db.prepare("INSERT INTO codex_usage_status VALUES('native',?,NULL,0)").run(at(95));
  db.prepare("INSERT INTO codex_account_status VALUES('native',?,'{}',?,NULL)").run(identity,at(95));
  db.prepare("INSERT INTO codex_quota_samples VALUES('native',?,'fixture@example.invalid',?,?,3)").run(identity,at(60),Date.parse(at(604800))/1000);
  const add=(id:string,user:string,sec:number)=>db.prepare(`INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tokens,hour,at)
    VALUES('native',?,?,?,'gpt-6-astra',?,?,?)`).run(id,date,'/data/'+user+'/app',JSON.stringify({_timezone:timezone,
     input_tokens:100,cached_input_tokens:50,reasoning_output_tokens:0,output_tokens:20,total_tokens:120}),at(0),at(sec));
  add('a','alice',59);add('b','bob',60);
  const publish=()=>exportUsageCsv(account,{scheduled:true});
  publish();
  const disk=()=>readUsageCsv(account)!;
  expect(disk().current).toHaveLength(1);
  expect(disk().quota).toHaveLength(1);
  expect(cachedAccountUsage(account).rows.reduce((sum,r)=>sum+r.tokens.total_tokens!,0)).toBe(240);
  publish();
  expect(disk().current).toHaveLength(1);
  add('late','alice',50);
  vi.setSystemTime(new Date(at(125)));
  db.prepare("UPDATE codex_usage_status SET checked_at=? WHERE account='native'").run(at(125));
  publish();publish();
  expect(disk().current).toHaveLength(3);
  db.prepare("DELETE FROM codex_usage_dedup_events WHERE account='native'").run();
  const day={date,checked_at:at(125),timezone,observed:6,partial:false,quota_segments:[
    {start:'00:00',end:'10:01',quota:6},{start:'10:01',end:'10:02',start_ms:Date.parse(at(60)),quota:0}
  ]};
  const index=buildRankingIndex(account,[day]);
  expect(rankingPage(index,{account,day,dimension:'project'},false).rows).toMatchObject([
    {name:'app',requests:3,last_active_ms:Date.parse(at(60)),actual_quota:6,children:[
      {name:'alice',requests:2,last_active_ms:Date.parse(at(59))},{name:'bob',requests:1,last_active_ms:Date.parse(at(60))}]}
  ]);
  expect(rankingPage(index,{account,day,dimension:'project',secondary:'user'},false).rows[0].tokens.total_tokens).toBe(360);
  const page=(offset:number)=>rankingPage(index,{account,day,dimension:'user',limit:1,offset},false);
  expect(page(0)).toMatchObject({next_offset:1,rows:[{name:'alice',actual_quota:4,last_active_ms:Date.parse(at(59))}],quota_segments:[
    {rows:[{name:'alice',actual_quota:6,requests:2,children:[{name:'app',last_active_ms:Date.parse(at(59)),tokens:{total_tokens:240}}]}]},
    {rows:[{name:'bob',actual_quota:0,requests:1,children:[{last_active_ms:Date.parse(at(60))}]}]}
  ]});
  expect(page(1)).toMatchObject({next_offset:null,quota_segments:[{rows:[]},{rows:[]}]});
 }finally{vi.useRealTimers();}
});

it('shares a minute projection within one report only and isolates different publications',async()=>{
 const {dailyManifest,readMinuteRows,withMinuteProjection}=await import('../src/services/agents/codex/usage-csv.js');
 const day='2026-01-01';
 const publish=(cwd:string)=>publishUsageCsv('a',{day,timezone:'UTC',current:[[day,null,cwd,'model',null,{total_tokens:1},1]],history:[],quota:[]});
 const read=()=>readMinuteRows('a',day,dailyManifest('a')!);
 publish('/first');
 const result=withMinuteProjection(()=>{
  const first=read();
  expect(read()).toBe(first);
  publish('/second');
  const second=read();
  expect(second[0][2]).toBe('/second');
  return second;
 });
 expect(read()).not.toBe(result);
});

it('reuses only verified complete CSV prefixes across report passes and rereads the live minute',async()=>{
 const {dailyManifest,readMinuteRows,withMinuteProjection,receiptColumns}=await import('../src/services/agents/codex/usage-csv.js');
 const {engine}=await import('../src/services/agents/usage-native.js');
 const day='2026-01-01',hour=day+'T00:00:00Z',account='delta';
 const receipt=(n:number,cwd='/a')=>[hour,'event'+n,day,'UTC',day,cwd,'model',null,null,hour,day+'T00:0'+n+':05Z',
   10,5,1,0,11,JSON.stringify({_session:'s'}),null,null,null];
 const publish=(rows:unknown[][],minute:number)=>publishUsageCsv(account,{day,timezone:'UTC',current:[],history:[],quota:[],checkpoint:hour},undefined,
   {from:null,liveFrom:Date.parse(hour)+minute*60000,archive:{dates:new Set([day]),dirty:new Set([day]),readings:new Map(),
     state:encodeCsv(['relation','fields'],[]),receipts:()=>rows}});
 let live=0;
 const overlay=()=>{live++;return [];};
 const read=()=>withMinuteProjection(()=>{
   const result=readUsageCsv(account,false,new Set([day]),overlay,true)!;
   const rows=readMinuteRows(account,day,dailyManifest(account)!,overlay);
   return {rows,current:result.current};
 });
 publish([receipt(1),receipt(2)],2);
 const first=read();
 expect(first.rows).toHaveLength(1);
 publish([receipt(1),receipt(2),receipt(3)],3);
 const next=read();
 expect(next.rows.map(r=>r[11])).toEqual(['event1','event2']);
 if(engine)expect(next.rows[0]).toBe(first.rows[0]);
 expect(next.current[0][6]).toBe(2);
 expect(next.current[0][5]).toMatchObject({total_tokens:22});
 publish([receipt(1),receipt(2),receipt(3)],4);
 expect(read().current[0][6]).toBe(3);
 publish([receipt(1,'/b'),receipt(2),receipt(3)],4);
 const corrected=read();
 expect(corrected.rows[0][2]).toBe('/b');
 expect(corrected.current).toEqual(readUsageCsv(account,false,new Set([day]),undefined,true)!.current);
 publish([receipt(1)],2);
 expect(read().rows).toHaveLength(1);
 expect(live).toBe(5);
 const file=join(usageCsvDirectory(account),dailyManifest(account)!.dates[day].usage);
 // A same-size overwrite can share the original ctime on coarse clocks.
 writeFileSync(file+'.replacement',encodeCsv(receiptColumns,[receipt(1,'/z')]));
 renameSync(file+'.replacement',file);
 expect(read).toThrow('checksum');
});

it('keeps the contiguous sealed prefix when a live receipt precedes a late append',async()=>{
 const {engine}=await import('../src/services/agents/usage-native.js');
 if(!engine)return;
 const {dailyManifest,readMinuteRows,withMinuteProjection,sealedRows}=await import('../src/services/agents/codex/usage-csv.js');
 const day='2026-01-01',hour=day+'T00:00:00Z',account='late';
 const receipt=(n:number)=>[hour,'event'+n,day,'UTC',day,'/a','model',null,null,hour,day+'T00:0'+n+':05Z',
  10,5,1,0,11,JSON.stringify({_session:'s'}),null,null,null];
 const snapshot={day,timezone:'UTC',current:[],history:[],quota:[],checkpoint:hour};
 publishUsageCsv(account,snapshot,undefined,{from:null,liveFrom:Date.parse(hour)+180000,
  archive:{dates:new Set([day]),dirty:new Set([day]),readings:new Map(),
   state:encodeCsv(['relation','fields'],[]),receipts:()=>[receipt(1)]}});
 const manifest=dailyManifest(account)!;
 const preview={snapshot,base:manifest.digest,appended:[receipt(3),receipt(2)]};
 withMinuteProjection(()=>{
  const rows=readMinuteRows(account,day,{...manifest,preview});
  expect(rows.map(row=>row[11])).toEqual(['event1','event2']);
  expect(sealedRows(rows).end).toBe(1);
 });
});

it('keeps the committed CSV generation readable on failed native batch sync and retries cleanly',async()=>{
 const {engine}=await import('../src/services/agents/usage-native.js');
 if(!engine)return;
 const root=usageCsvDirectory('sync');
 publishUsageCsv('sync',{day:'2026-01-01',timezone:'UTC',current:[],history:[],quota:[]});
 const current=()=>readFileSync(join(root,'manifest.json'),'utf8');
 const before=current();
 expect(()=>engine.commitCsv(root,['missing.csv'],'stage.tmp','broken')).toThrow();
 expect(current()).toBe(before);
 expect(readdirSync(root).filter(name=>name.endsWith('.tmp'))).toEqual([]);
 engine.commitCsv(root,[],'stage.tmp',before);
 expect(readFileSync(join(root,'manifest.previous.json'),'utf8')).toEqual(before);
 expect(readUsageCsv('sync')?.day).toBe('2026-01-01');
});

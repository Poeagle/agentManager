import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import type { Worker } from 'node:worker_threads';
import { expect, it, vi } from 'vitest';
import { createTestDatabase } from './helpers/database.js';
import { getDb } from '../src/db/index.js';
import { subscribe } from '../src/services/event-store.js';
import { initAccountUsage } from '../src/services/agents/codex/account-usage.js';
import { initModelPricing } from '../src/services/agents/model-pricing.js';
import { publishUsageCsv } from '../src/services/agents/codex/usage-csv.js';
import { usageTimezone } from '../src/services/agents/codex/usage-time.js';
import * as workers from '../src/services/agents/codex/worker.js';
import { packReport, estimateDailyQuotaShare, readUsageReport, refreshUsageReports, restoreUsageReports, stopUsageReports, usageReportTarget } from '../src/services/agents/codex/usage-reports.js';

it('allocates observed quota to personal usage using the matching local day or full hours', async () => {
  const fixture = createTestDatabase();
  const sameDay = {start_at:'2026-12-11T16:00:00.000Z',end_at:'2026-12-12T16:00:00.000Z'};
  const utcDay = {start_at:'2026-12-12T00:00:00.000Z',end_at:'2026-12-13T00:00:00.000Z'};
  const quota_hours = [
    {hour:'2026-12-11T19:00:00+08:00',quota:9},
    {hour:'2026-12-12T00:00:00+08:00',quota:1.8},
    {hour:'2026-12-12T13:00:00+08:00',quota:2},
    {hour:'2026-12-13T00:00:00+08:00',quota:0},
  ];
  const create = vi.spyOn(workers, 'createCodexWorker').mockImplementation(() => {
    const child = Object.assign(new EventEmitter(),{terminate:async () => 0});
    const target = usageReportTarget(['native'], false);
    queueMicrotask(() => {
      child.emit('message',{key:target.key,bytes:1000,generatedAt:'2026-12-13T00:15:00Z',
        day:{initialized:true,timezone:'Asia/Taipei',quota_hours,rows:[
          {date:'2026-12-11',estimated_usd:60},
          {date:'2026-12-12',estimated_usd:35},
          {date:'2026-12-12',estimated_usd:5},
          {date:'2026-12-13',estimated_usd:0},
        ]},
        hour:{initialized:true,timezone:'Asia/Taipei',quota_hours,rows:[
          {date:'2026-12-11',hour:quota_hours[0].hour,estimated_usd:60},
          {date:'2026-12-12',hour:quota_hours[1].hour,estimated_usd:20},
          {date:'2026-12-12',hour:quota_hours[2].hour,estimated_usd:20},
          {date:'2026-12-13',hour:quota_hours[3].hour,estimated_usd:5},
        ]},
      });
      child.emit('exit',0);
    });
    return child as unknown as Worker;
  });
  try {
    expect(estimateDailyQuotaShare('native',sameDay,20)).toBeNull();
    await refreshUsageReports();
    expect(estimateDailyQuotaShare('native',sameDay,20)).toBeCloseTo(1.9);
    expect(estimateDailyQuotaShare('native',utcDay,20)).toBeCloseTo(1.6);
    expect(estimateDailyQuotaShare('native',sameDay,0)).toBe(0);
    expect(estimateDailyQuotaShare('native',sameDay,50)).toBeNull();
    expect(estimateDailyQuotaShare('native',{
      start_at:'2026-12-11T16:30:00.000Z',end_at:'2026-12-12T16:30:00.000Z',
    },20)).toBeNull();
    expect(estimateDailyQuotaShare('native',{
      start_at:'2026-12-14T16:00:00.000Z',end_at:'2026-12-15T16:00:00.000Z',
    },20)).toBeNull();
  } finally {
    await stopUsageReports();
    create.mockRestore();
    fixture.cleanup();
  }
});

it('retries a failed startup report independently of usage collection', async () => {
  const fixture = createTestDatabase();
  vi.stubEnv('CODEX_HOME', join(fixture.dir, 'fixture-codex'));
  vi.useFakeTimers();
  try {
    const target = usageReportTarget(['native'], false);
    const report = { initialized:true, rows:[{date:'2026-12-05'}] };
    const create = vi.spyOn(workers, 'createCodexWorker').mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { terminate:async () => 0 });
      const attempt = create.mock.calls.length;
      queueMicrotask(() => {
        if (attempt === 1) child.emit('error', new Error('Report worker failed to start'));
        else {
          child.emit('message',{key:target.key,day:report,hour:report,bytes:256,generatedAt:'2026-12-04T00:00:00Z',fromDisk:true});
          child.emit('message',{key:target.key,day:report,hour:report,bytes:256,generatedAt:'2026-12-05T00:00:00Z'});
        }
        child.emit('exit', attempt === 1 ? 1 : 0);
      });
      return child as unknown as Worker;
    });
    const published: Promise<string[]>[] = [];
    const unsubscribe = subscribe(event => {
      if (event.type === 'codex.insights.updated') {
        published.push(readUsageReport(target, 'hour').then(report=>report.rows.map(row=>row.date)));
      }
    });
    try {
      await expect(refreshUsageReports()).rejects.toThrow('Report worker failed to start');
      expect(await readUsageReport(target, 'day')).toMatchObject({initialized:false, report_pending:false, rows:[]});
      expect(published).toEqual([]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(await readUsageReport(target, 'hour')).toMatchObject({...report, report_generated_at:'2026-12-05T00:00:00Z'});
      expect(await Promise.all(published)).toEqual([['2026-12-05']]);
    } finally {
      unsubscribe();
    }
    expect(create).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(create).toHaveBeenCalledTimes(2);
  } finally {
    await stopUsageReports();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    fixture.cleanup();
  }
});

it('restores the exact prior report before recalculating after a process restart', async () => {
  const fixture = createTestDatabase();
  vi.stubEnv('CODEX_HOME', join(fixture.dir, 'fixture-codex'));
  try {
    initAccountUsage();
    initModelPricing();
    const db = getDb();
    const timezone = usageTimezone();
    const day = '2026-12-05';
    const checkpoint = day + 'T00:00:00.000Z';
    const tokens = {input_tokens:11,cached_input_tokens:1,reasoning_output_tokens:1,output_tokens:5,total_tokens:16};
    db.prepare("INSERT INTO codex_usage_status VALUES('native',?,NULL,0)").run(checkpoint);
    db.prepare("INSERT INTO codex_usage_snapshots VALUES('native',1)").run();
    db.prepare("INSERT INTO codex_usage_dedup_status(account,ready) VALUES('native',1)").run();
    db.prepare("INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES('native',?,?)").run(day, timezone);
    publishUsageCsv('native', { day, timezone, checkpoint, quota:[], history:[], current:[[day,checkpoint,'/fixture','gpt-6.2-sol',null,tokens,1]] });

    const target = usageReportTarget(['native'], false);
    await refreshUsageReports();
    const prior = await readUsageReport(target, 'day');
    expect(prior.rows).toMatchObject([{date:day,cwd:'/fixture',tokens}]);
    expect(prior).toHaveProperty('report_generated_at');
    await stopUsageReports();

    const checkRestore=async()=>{
      await restoreUsageReports();
      expect(await readUsageReport(target,'day')).toMatchObject({
        report_generated_at:'report_generated_at' in prior ? prior.report_generated_at : undefined,
        rows:JSON.parse(JSON.stringify(prior.rows)),checked_at:checkpoint,partial:prior.partial,
      });
      await stopUsageReports();
    };
    const {openUsageReportCache,serializeReport}=await import('../src/services/agents/codex/usage-report-cache.js');
    const cache=openUsageReportCache(fixture.path,[target]);
    const {bytes:_,...saved}=cache.read(target.key)!;
    const later=day+'T00:01:00.000Z';
    const save=(mismatch:boolean)=>{
      const {body}=serializeReport(mismatch?{...saved,hour:{...saved.hour,checked_at:later}}:saved);
      cache.write(target.key,body,Buffer.byteLength(body));
    };
    const rejectMixed=async()=>{
      save(true);
      await restoreUsageReports();
      expect(await readUsageReport(target,'day')).toMatchObject({initialized:false,report_pending:true});
      await stopUsageReports();
      save(false);
    };
    await rejectMixed();
    await checkRestore();
    // The collector can commit before the previous report worker finishes.
    // Serve the last exact generation, preserving its original checkpoint.
    publishUsageCsv('native',{day,timezone,checkpoint:later,quota:[],history:[],current:[]});
    await rejectMixed();
    await checkRestore();
    publishUsageCsv('native', {day,timezone,checkpoint,quota:[],history:[],current:[]});
    await restoreUsageReports();
    expect(await readUsageReport(target,'day')).toMatchObject({initialized:false,report_pending:true});
  } finally {
    await stopUsageReports();
    vi.unstubAllEnvs();
    fixture.cleanup();
  }
}, 30_000);

it('pages the full selection beyond both former limits and rejects a stale revision',async()=>{
 const fixture=createTestDatabase();
 const target=usageReportTarget(['native'],false);
 const create=vi.spyOn(workers,'createCodexWorker').mockImplementation(()=>{
  const child=Object.assign(new EventEmitter(),{terminate:async()=>0});
  const rows=Array.from({length:20001},(_,i)=>({date:i<5001?'2026-12-02':'2026-12-01',cwd:String(i),tokens:{total_tokens:1}}));
  const day={initialized:true,timezone:'UTC',rows,quota_basis:'period',quota_hours:[
    {hour:'2026-12-02T10:00:00Z',quota:4},{hour:'2026-12-01T10:00:00Z',quota:10}]};
  Object.assign(rows[0],{estimated_usd:1});
  Object.assign(rows[5000],{estimated_usd:3});
  Object.assign(rows[5001],{estimated_usd:50});
  queueMicrotask(()=>{child.emit('message',{...packReport({key:target.key,generatedAt:'2026-12-13T00:15:00Z',day,hour:{...day}} as any),bytes:1000});child.emit('exit',0);});
  return child as unknown as Worker;
 });
 try{
  await refreshUsageReports();
  const pending=readUsageReport(target,'hour');
  const full=await pending;
  expect(full.rows).toHaveLength(5000);
  const compact=await readUsageReport(target,'hour',{metadataOnly:true});
  expect(compact).toMatchObject({total_rows:20001,next_offset:5000,version:full.version,rows:[],summary:full.summary});
  const head=await readUsageReport(target,'day',{offset:0,limit:3});
  expect(head.rows.map(r=>r.cwd)).toEqual(['0','1','2']);
  const second=await readUsageReport(target,'day',{offset:1,limit:2});
  expect(second.rows.map(r=>r.cwd)).toEqual(['1','2']);
  const crossing=await readUsageReport(target,'day',{offset:99,limit:3});
  expect(crossing.rows.map(r=>r.cwd)).toEqual(['99','100','101']);
  const periods=await readUsageReport(target,'day',{view:'periods',limit:1});
  expect(periods).toMatchObject({view:'periods',total_rows:2,next_offset:1,rows:[{date:'2026-12-02',tokens:{total_tokens:5001},actual_quota:null}]});
  const {readUsageRankings}=await import('../src/services/agents/codex/usage-reports.js');
  const selected=await readUsageRankings(target,'day',{from:'2026-12-02',to:'2026-12-02',limit:2});
  expect(selected).toMatchObject({view:'rankings',total_rows:5001,next_offset:2});
  expect(selected.rows.map(r=>r.kind)).toEqual(['project','project']);
  expect(selected.rows.find(r=>r.kind==='project')).toMatchObject({amount:1,quota:1});
  const brush=await readUsageRankings(target,'day',{start_ms:Date.parse('2026-12-02'),end_ms:Date.parse('2026-12-02'),offset:5000,limit:1});
  expect(brush.rows).toMatchObject([{amount:3,quota:3}]);
  await expect(readUsageRankings(target,'day',{version:selected.version!,from:'2026-12-01'})).rejects.toMatchObject({statusCode:409});
  expect(periods.rows[0]).not.toHaveProperty('cwd');
  await expect(readUsageReport(target,'day',{version:periods.version})).rejects.toThrow();
  for(const [from,n] of [['2026-12-01',20001],['2026-12-02',5001]] as const){
   const page=await readUsageReport(target,'day',{from,offset:n-1,limit:100});
   expect(page).toMatchObject({total_rows:n,next_offset:null,rows:[{cwd:String(n-1)}]});
  }
  const older=await readUsageReport(target,'hour',{to:'2026-12-01',offset:14999,limit:1});
  expect(older).toMatchObject({total_rows:15000,summary:{total_tokens:15000},rows:[{cwd:'20000'}]});
  await expect(readUsageReport(target,'day',{offset:100,version:'000000000000000000000000'})).rejects.toThrow();
 }finally{await stopUsageReports();create.mockRestore();fixture.cleanup();}
});

it('prepares compact hour shares with separate model leaves and excludes undated rows',async()=>{
 const stamp='2026-12-02T00:00:00Z',date=stamp.slice(0,10);
 const base={date,hour:stamp,cwd:'/example',tokens:{total_tokens:9999},models:[
  {model:'a',tokens:{total_tokens:33},actual_quota:2,estimated_usd:3,api_cost:{amount:1,coverage:{covered:1,total:1}}},
  {model:'b',tokens:{total_tokens:12},actual_quota:null,estimated_usd:0},
 ]};
 const rows=[base,{...base,hour:null,last_active_ms:Date.parse(stamp)+9999},
  {...base,cwd:'/old',super_agent:{id:'one'},last_active_ms:Date.parse(stamp)+2000},
  {...base,cwd:'/new',super_agent:{id:'two'},last_active_ms:Date.parse(stamp)+1000}];
 const report=packReport({day:{rows:[]},hour:{rows}} as any);
 const ranks=report.rankings?.hour;
 expect(ranks).toHaveLength(2);
 expect(ranks?.find(row=>row.key==='superAgent')).toMatchObject({tokens:90,amount:6,api_amount:2,quota:4,last_active_ms:Date.parse(stamp)+2000});
 expect(ranks?.find(row=>row.label==='example')).not.toHaveProperty('last_active_ms');
 expect(ranks?.every(row=>row.kind==='project')).toBe(true);
 expect(ranks?.find(row=>row.label==='example')).toMatchObject({tokens:45,amount:3,api_amount:1,quota:2});
 const fixture=createTestDatabase();
 const target=usageReportTarget(['native'],false);
 const create=vi.spyOn(workers,'createCodexWorker').mockImplementation(()=>{
  const child=Object.assign(new EventEmitter(),{terminate:async()=>0});
  queueMicrotask(()=>{child.emit('message',{...report,key:target.key,bytes:1000,generatedAt:stamp});child.emit('exit',0);});
  return child as unknown as Worker;
 });
 try{
  await refreshUsageReports();
  expect(await readUsageReport(target,'hour',{view:'periods',include_rankings:true})).toMatchObject({rankings:ranks});
  expect(await readUsageReport(target,'hour',{view:'periods'})).not.toHaveProperty('rankings');
  expect(await readUsageReport(target,'hour',{view:'periods',include_rankings:true,from:date})).not.toHaveProperty('rankings');
 }finally{await stopUsageReports();create.mockRestore();fixture.cleanup();}
});

it('uses the entire ranked range for projects when daily quota jumps differ',()=>{
 const rows=[['a',90,0.9],['b',10,0.1],['a',10,0.3],['b',90,2.7]].map(([model,estimated_usd,actual_quota],i)=>({
   date:i<2?'2026-12-27':'2026-12-28',cwd:'/'+model,tokens:{total_tokens:1},
   models:[{model,estimated_usd,actual_quota,tokens:{total_tokens:1}}],
 }));
 const day={rows,quota_basis:'period',quota_hours:[{hour:'2026-12-27T00:00:00Z',quota:1},{hour:'2026-12-28T00:00:00Z',quota:3}]};
 const report=packReport({day,hour:{rows:[]}} as unknown as Parameters<typeof packReport>[0]);
 expect(report.rankings?.day?.map(r=>r.quota)).toEqual([2,2]);
});

it('counts same-name project directories once in calendars and rankings, retaining raw detail',()=>{
 const rows=['alice','bob'].map(user=>({date:'2026-12-28',cwd:'/data/'+user+'/app',tokens:{total_tokens:25}}));
 const report=packReport({day:{rows},hour:{rows:[]}} as unknown as Parameters<typeof packReport>[0]);
 expect(report.periods?.day).toMatchObject([{project_count:1}]);
 const projects=report.rankings?.day?.filter(r=>r.kind==='project');
 expect(projects).toMatchObject([{label:'app',tokens:50}]);
 expect(projects![0].path).toBeUndefined();
 expect(report.day.rows).toHaveLength(2);
});

it('keeps only the derived report across disposal of the volatile index and rejects damaged snapshots', async () => {
  const fixture = createTestDatabase();
  const {createAccountIndex,releaseAccountIndex}=await import('../src/db/account-index.js');
  const {openUsageReportCache,serializeReport,reportBytes}=await import('../src/services/agents/codex/usage-report-cache.js');
  const {readdirSync,appendFileSync,writeFileSync}=await import('node:fs');
  try {
    const target={key:'fixture',group:false,ids:['fixture']};
    const report={key:target.key,day:{initialized:true,rows:[]},hour:{initialized:true,rows:[]},generatedAt:new Date().toISOString()};
    const tree={user:{rows:Array.from({length:150},(_,i)=>({name:'user'+i,requests:100}))}};
    const hours=[{project:{key:'app',hour:'2026-12-01T08:00:00Z'},user:'alice',metrics:{requests:3}}];
    const saved={...report,hierarchy:{dates:{'2026-12-01':{orders:tree,hours}}}};
    const {body,bytes}=serializeReport(saved as never);
    expect(reportBytes(saved as never)).toBe(bytes);
    const daily={...saved,day:{rows:[{name:'目录'},{}]},periods:{hour:[{},{}]},
      packed:{hour:{days:[],blocks:['YWJj','ZA=='],rawBytes:4}},
      rankBuckets:{day:[{date:'2026-12-01',at:0,rows:[{name:'模型'}]}]}};
    expect(reportBytes(daily as never)).toBe(Buffer.byteLength(JSON.stringify(daily)));
    expect(bytes).toBe(Buffer.byteLength(JSON.stringify(saved)));
    expect(Buffer.byteLength(body)).toBeLessThan(bytes);
    expect(serializeReport(saved as never)).toEqual({body,bytes});
    createAccountIndex(fixture.path);
    openUsageReportCache(fixture.path,[target]).write(report.key,body,Buffer.byteLength(body));
    releaseAccountIndex();
    createAccountIndex(fixture.path);
    const cache=openUsageReportCache(fixture.path,[target]);
    expect(cache.read(target.key)).toEqual({...saved,bytes});
    expect(cache.read('wrong-source')).toBeUndefined();
    const dir=join(fixture.dir,'usage-csv','reports');
    const files=readdirSync(dir);
    expect(files).toHaveLength(1);
    const {USAGE_RULE_VERSION}=await import('../src/services/agents/codex/usage-csv.js');
    const {createHash}=await import('node:crypto');
    const rows=[{name:'app',requests:3,children:[{name:'alice',requests:3,children:[{name:'m',requests:3}]}]}];
    const orders={projectuser:{version:'old',rows,quota_segments:[{rows}]},userproject:{rows},modelproject:{rows}};
    const ranks=[{kind:'model',amount:5},{kind:'project',amount:5}];
    const legacy={...report,hierarchy:{dates:{day:{orders,cycleFacts:[{model:'m',user:'alice'}]}},cycle:orders},
      rankings:{day:ranks},rankBuckets:{hour:[{rows:ranks}]}};
    for(const version of [12,13]){
      const raw=version===12?JSON.stringify(legacy):serializeReport(legacy as never).body;
      const old='octoally-usage-report-'+version+':'+USAGE_RULE_VERSION+'\n'+createHash('sha256').update(raw).digest('hex')+'\n'+raw;
      writeFileSync(join(dir,files[0]),old);
      const restored=cache.read(target.key)!;
      const view=restored.hierarchy!.dates.day.orders.projectuser;
      expect(view.rows).toEqual([{name:'app',requests:3,children:[{name:'alice',requests:3}]}]);
      expect(view.quota_segments![0].rows).toEqual(view.rows);
      expect(view.version).not.toBe('old');
      expect(Object.keys(restored.hierarchy!.cycle)).toEqual(['projectuser','userproject']);
      expect(restored.hierarchy!.dates.day.cycleFacts).toEqual([{user:'alice'}]);
      expect(restored.rankings!.day).toEqual([ranks[1]]);
      expect(restored.rankBuckets!.hour![0].rows).toEqual([ranks[1]]);
      const {bytes:upgradedBytes,...upgraded}=restored;
      expect(reportBytes(upgraded)).toBe(upgradedBytes);
      const converted=serializeReport(upgraded).body;
      cache.write(report.key,converted,Buffer.byteLength(converted));
      expect(cache.read(target.key)).toEqual(restored);
    }
    cache.write(report.key,body,Buffer.byteLength(body));
    expect(cache.read(target.key)).toEqual({...saved,bytes});
    appendFileSync(join(dir,files[0]),'damaged');
    expect(cache.read(target.key)).toBeUndefined();
    openUsageReportCache(fixture.path,[]);
    expect(readdirSync(dir)).toEqual([]);
  } finally {
    releaseAccountIndex();
    fixture.cleanup();
  }
});

it('reuses the warm report worker, publishes changes and releases it on shutdown',async()=>{
 const fixture=createTestDatabase();
 vi.stubEnv('CODEX_HOME',join(fixture.dir,'fixture-codex'));
 const create=vi.spyOn(workers,'createCodexWorker');
 try{
  initAccountUsage();initModelPricing();
  const db=getDb(),timezone=usageTimezone(),day='2026-01-05';
  const target=usageReportTarget(['native'],false);
  const write=(n:number)=>{
   const checkpoint=day+'T00:0'+n+':00.000Z';
   const tokens={input_tokens:n,cached_input_tokens:0,reasoning_output_tokens:0,output_tokens:0,total_tokens:n};
   db.prepare("INSERT OR REPLACE INTO codex_usage_status VALUES('native',?,NULL,0)").run(checkpoint);
   publishUsageCsv('native',{day,timezone,checkpoint,quota:[],history:[],current:[[day,checkpoint,'/fixture','gpt-6.2-sol',null,tokens,1]]});
  };
  db.prepare("INSERT INTO codex_usage_snapshots VALUES('native',1)").run();
  db.prepare("INSERT INTO codex_usage_dedup_status(account,ready) VALUES('native',1)").run();
  db.prepare("INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES('native',?,?)").run(day,timezone);
  for(const n of [1,2,3]){
   if(n===2){
    // The reader must leave the previous generation visible until the
    // collector has committed this account, even on the warm worker.
    let release!:()=>void;
    const ready=new Promise<void>(resolve=>{release=resolve;});
    const pending=refreshUsageReports({account:'another',remaining:ready});
    try{
     await new Promise(resolve=>setTimeout(resolve,100));
     expect((await readUsageReport(target,'day')).rows[0].tokens.total_tokens).toBe(1);
     write(n);
    }finally{release();}
    await pending;
   }else{
    write(n);
    await refreshUsageReports();
   }
   expect((await readUsageReport(target,'day')).rows[0].tokens.total_tokens).toBe(n);
  }
  expect(create.mock.calls.filter(([name])=>name==='usage-report-worker')).toHaveLength(1);
  const child=create.mock.results[0].value as Worker;
  await stopUsageReports();
  expect(child.threadId).toBe(-1);
 }finally{await stopUsageReports();create.mockRestore();vi.unstubAllEnvs();fixture.cleanup();}
},30_000);

it('transfers only changed order trees and rejects a patch based on the wrong generation',async()=>{
 const fixture=createTestDatabase();
 const {reportTransfer,readAccountRanking}=await import('../src/services/agents/codex/usage-reports.js');
 const target=usageReportTarget(['native'],false);
 const date='2026-01-01',day={date,timezone:'UTC',checked_at:date+'T12:00:00Z'};
 const orders={userproject:{rows:[{name:'alice',requests:12}],total_rows:1}};
 const hours=[{project:{key:'app',project_name:'App',cwd:'/fixture',hour:date+'T08:00:00Z'},user:'alice',
   metrics:{requests:3,tokens:{total_tokens:500},estimated_usd:1,usd_coverage:{covered:3,total:3}}}];
 const report=(generatedAt:string)=>({key:target.key,generatedAt,bytes:1000,day:{initialized:true,rows:[]},
  hour:{initialized:true,rows:[]},hierarchy:{dates:{[date]:{day:{...day,checked_at:generatedAt},orders,hours,signature:'same'}},cycle:{}}}) as any;
 const first=report(date+'T12:00:00Z'),second=report(date+'T12:01:00Z');
 const patch=reportTransfer(second,first);
 expect(patch.hierarchy?.dates[date].orders).toEqual({});
 expect(patch.hierarchy?.dates[date].hours).toBeUndefined();
 expect(second.hierarchy.dates[date].orders).toBe(orders);
 const sequence=[first,patch,reportTransfer(report(date+'T12:02:00Z'),first)];
 const create=vi.spyOn(workers,'createCodexWorker').mockImplementation(()=>{
  const child=Object.assign(new EventEmitter(),{terminate:async()=>0});
  queueMicrotask(()=>{child.emit('message',structuredClone(sequence.shift()));child.emit('exit',0);});
  return child as unknown as Worker;
 });
 try{
  await refreshUsageReports();
  await refreshUsageReports();
  const view=()=>readAccountRanking(target,{date,dimension:'user',secondary:'project'});
  expect(view()).toMatchObject({checked_at:second.generatedAt,rows:[{name:'alice',requests:12}]});
  const stamp=Date.parse(hours[0].project.hour);
  expect(readAccountRanking(target,{date,dimension:'user',start_ms:stamp,end_ms:stamp})).toMatchObject({
    checked_at:second.generatedAt,rows:[{name:'alice',requests:3,children:[{name:'App',requests:3}]}],
  });
  await refreshUsageReports();
  expect(view()).toMatchObject({checked_at:second.generatedAt,partial:true,rows:[{name:'alice',requests:12}]});
 }finally{await stopUsageReports();create.mockRestore();fixture.cleanup();}
});

it('sends just changed local dates, including late corrections and deletions, for the exact preceding calendar',async()=>{
 const fixture=createTestDatabase();
 const {reportTransfer}=await import('../src/services/agents/codex/usage-reports.js');
 const target=usageReportTarget(['native'],false);
 const row=(date:string,n:number)=>({date,tokens:{total_tokens:n}});
 const today='2026-01-05',earlier='2026-01-04',removed='2026-01-03',old='2026-01-02';
 const kept=row(old,11),late=row(earlier,3),prior=row(today,1),shared={};
 const snapshot=(minute:number,rows:ReturnType<typeof row>[])=>({
  key:target.key,generatedAt:today+'T01:0'+minute+':00Z',bytes:8192,
  day:{rows,initialized:true},hour:{rows,initialized:true},periods:{day:rows,hour:rows},
  revisions:{context:'stable','*':'source'},
  hierarchy:{cycle:{},dates:Object.fromEntries(rows.map(({date})=>[date,{day:{date},signature:date,
    orders:date===old||date===earlier?shared:{}}]))},
 }) as any;
 const first=snapshot(1,[prior,late,row(removed,8),kept]);
 const second=snapshot(2,[row(today,5),row(earlier,4),kept]);
 const third=snapshot(3,[row(today,7),second.day.rows[1],kept]);
 const sequence=[first,reportTransfer(second,first,second),reportTransfer(third,second,third)];
 expect(sequence[2].periods.day).toEqual([row(today,7)]);
 expect(sequence[2].hour.rows).toEqual([row(today,7)]);
 const create=vi.spyOn(workers,'createCodexWorker').mockImplementation(()=>{
  const child=Object.assign(new EventEmitter(),{terminate:async()=>0});
  queueMicrotask(()=>{child.emit('message',structuredClone(sequence.shift()));child.emit('exit',0);});
  return child as unknown as Worker;
 });
 const read=(since?:string)=>readUsageReport(target,'day',{view:'periods',since});
 try{
  await refreshUsageReports();
  const before=(await read()).version!;
  await refreshUsageReports();
  const patch=await read(before);
  expect(patch).toMatchObject({base_version:before,full_rows:3,total_rows:2,rows:[row(today,5),row(earlier,4)]});
  expect(new Set((patch as any).replace_dates)).toEqual(new Set([today,earlier,removed]));
  expect(await read(patch.version!)).toMatchObject({rows:[],replace_dates:[]});
  await refreshUsageReports();
  expect(await read(patch.version!)).toMatchObject({rows:[row(today,7)],replace_dates:[today]});
  expect(await read(before)).not.toHaveProperty('base_version');
  expect((await read(before)).rows).toEqual(third.day.rows);
  expect((await readUsageReport(target,'hour')).rows).toEqual(third.hour.rows);
 }finally{await stopUsageReports();create.mockRestore();fixture.cleanup();}
});

it('notifies once when all accounts are readable without waiting for restart-cache IO',async()=>{
 const fixture=createTestDatabase();
 vi.stubEnv('CODEX_HOME',join(fixture.dir,'fixture-codex'));
 let notices=0;
 const unsubscribe=subscribe(e=>{if(e.type==='codex.insights.updated')notices++;});
 const child=Object.assign(new EventEmitter(),{terminate:async()=>0,unref:()=>{}});
 const create=vi.spyOn(workers,'createCodexWorker').mockReturnValue(child as unknown as Worker);
 try{
  initAccountUsage();initModelPricing();
  const pending=refreshUsageReports();
  const targets=(create.mock.calls[0][1] as {targets:{key:string}[]}).targets;
  try{
   expect(targets.length).toBeGreaterThan(0);
   for(const target of targets){
    expect(notices).toBe(0);
    const usage={initialized:true,rows:[]};
    child.emit('message',{key:target.key,bytes:42,generatedAt:'2026-12-05T00:00:00Z',day:usage,hour:usage});
   }
   expect(notices).toBe(1);
  }finally{
   child.emit('exit',0);
   await pending;
  }
  expect(notices).toBe(1);
 }finally{
  unsubscribe();create.mockRestore();await stopUsageReports();vi.unstubAllEnvs();fixture.cleanup();
 }
});

it('identifies a generation timeout and terminates the stalled worker before retrying',async()=>{
 const fixture=createTestDatabase();
 vi.stubEnv('CODEX_HOME',join(fixture.dir,'fixture-codex'));
 vi.useFakeTimers();
 const child=Object.assign(new EventEmitter(),{terminate:vi.fn(async()=>0)});
 const create=vi.spyOn(workers,'createCodexWorker').mockReturnValue(child as unknown as Worker);
 try{
  const result=refreshUsageReports().catch(error=>error);
  await vi.advanceTimersByTimeAsync(240_000);
  expect(await result).toMatchObject({code:'USAGE_REPORT_TIMEOUT'});
  expect(child.terminate).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledTimes(1);
 }finally{
  await stopUsageReports();create.mockRestore();vi.useRealTimers();vi.unstubAllEnvs();fixture.cleanup();
 }
});


it('publishes the period Codex and Grok denominators to analysis without including ordinary API keys', async () => {
  const fixture = createTestDatabase();
  const env = await import('../src/services/agents/codex/environments.js');
  const reports = await import('../src/services/agents/codex/usage-reports.js');
  const status = await import('../src/services/agents/codex/account-status.js');
  const base = { name: 'test', enabled: true, allowed_user_ids: null };
  const accounts: import('../src/services/agents/codex/environments.js').CodexEnvironment[] = [
    { ...base, id:'account:one',kind:'account' },
    { ...base, id:'provider:grok',kind:'provider',provider:'grok' },
    { ...base, id:'provider:api',kind:'provider',provider:'api' },
  ];
  const inventory = vi.spyOn(env,'allCodexEnvironments').mockReturnValue(accounts);
  const grok = vi.spyOn(status,'isGrokSubscription').mockImplementation(e=>e.provider==='grok');
  const balances = vi.spyOn(await import('../src/services/agents/codex/engine-balance.js'),'cachedEngineBalance')
    .mockReturnValue({auth_mode:'account',status:'unsupported'});
  const date='2027-01-02', checked_at='2027-01-03T09:00:00Z';
  const worker=vi.spyOn(workers,'createCodexWorker').mockImplementation(()=>{
    const child=Object.assign(new EventEmitter(),{terminate:async()=>0});
    queueMicrotask(()=>{
      for(const account of accounts){
        const key=reports.usageTargetForEnvironments([account],false).key;
        const day={initialized:true,checked_at,timezone:'UTC',quota_basis:'period',quota_range:{identity_changes:0},
          quota_hours:[{hour:date+'T01:00:00Z',quota:2},{hour:date+'T02:00:00Z',quota:100,legacy:true},
          {hour:'2027-01-03T02:00:00Z',quota:1}],
          rows:[{date,hour:date+'T01:00:00Z',estimated_usd:10},{date,hour:date+'T02:00:00Z',estimated_usd:5},
            {date:'2027-01-03',hour:'2027-01-03T02:00:00Z',estimated_usd:15}]};
        child.emit('message',{key,bytes:1000,day,hour:day,generatedAt:checked_at});
      }
      child.emit('exit',0);
    });
    return child as unknown as Worker;
  });
  try{
    await refreshUsageReports();
    const q=reports.insightQuotaSnapshot(Date.parse(date),Date.parse(checked_at));
    expect([...q.accounts.keys()]).toEqual(['account:one','provider:grok']);
    const hour=reports.insightQuotaSnapshot(Date.parse(date+'T01:00:00Z'),Date.parse(date+'T02:00:00Z'));
    expect(hour.accounts.get('account:one')).toMatchObject({amount:10,points:2});
    for(const account of q.accounts.values()){
      expect(account.through).toBe(Date.parse(checked_at));
      expect(account).toMatchObject({amount:30,points:3});
    }
  }finally{
    await stopUsageReports();
    for(const spy of [inventory,grok,balances,worker])spy.mockRestore();
    fixture.cleanup();
  }
});

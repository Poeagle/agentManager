import {afterEach,beforeEach,expect,it} from 'vitest';
import Database from 'better-sqlite3';
import {renameSync} from 'node:fs';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {createTestDatabase} from './helpers/database.js';
import {getDb,closeDb,initDb,mainWrite} from '../src/db/index.js';
import {splitOffline,requestSplitOnRestart,runRequestedSplit} from '../src/db/maintenance.js';
import {startSessionStatistics,stopSessionStatistics,updateSessionFacts,readSessionMetadata} from '../src/services/session-statistics.js';
import {agentContext} from '../src/services/agents/index.js';

let fixture:ReturnType<typeof createTestDatabase>;
beforeEach(()=>{fixture=createTestDatabase();});
afterEach(async()=>{await stopSessionStatistics();fixture.cleanup();});
it('does not switch an open database',async()=>{
  expect(await splitOffline(fixture.path)).toEqual({state:'busy'});
  expect(getDb().pragma('user_version',{simple:true})).toBe(41);
});
it('retains receipts and totals across cutover, restart and concurrent writes to the business database',async()=>{
  const context=agentContext({id:'test-agent',agent_id:'codex',native_session_id:'fixture'});
  const file=join(fixture.dir,'test.jsonl');
  const receipt=(id:string)=>JSON.stringify({type:'token_usage_record',timestamp:'2026-12-22T12:00:00Z',payload:{
    thread_id:'fixture',turn_id:'turn',response_id:id,usage:{input_tokens:10,cached_input_tokens:3,output_tokens:5,total_tokens:15}
  }})+'\n';
  await writeFile(file,receipt('a'));
  await updateSessionFacts(context,file);
  expect(readSessionMetadata(context)?.totals?.tokens?.total_tokens).toBe(15);
  closeDb();
  const result=await splitOffline(fixture.path);
  if(result.state!=='split')throw Error('No cutover');
  const old=new Database(result.backup,{readonly:true});
  try {
    expect(old.pragma('user_version',{simple:true})).toBe(41);
    expect(old.prepare('SELECT count(*) FROM statistics_receipts').pluck().get()).toBe(1);
  } finally {old.close();}
  await initDb();
  const db=getDb();
  expect(db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='statistics_receipts'").get()).toBeUndefined();
  expect(db.prepare('SELECT count(*) FROM usage.statistics_receipts').pluck().get()).toBe(1);
  expect(readSessionMetadata(context)?.totals?.tokens?.total_tokens).toBe(15);
  await writeFile(file,receipt('a')+receipt('b'));
  const business=new Database(fixture.path);
  try {
    business.exec('BEGIN IMMEDIATE');
    startSessionStatistics();
    await updateSessionFacts(context,file);
    expect(readSessionMetadata(context)?.totals?.tokens?.total_tokens).toBe(30);
    business.exec('ROLLBACK');
  } finally {business.close();await stopSessionStatistics();}
  closeDb();
  await initDb();
  expect(readSessionMetadata(context)?.totals?.tokens?.total_tokens).toBe(30);
  closeDb();
  renameSync(result.stats,result.stats+'.away');
  await expect(initDb()).rejects.toThrow();
  renameSync(result.stats+'.away',result.stats);
  await initDb();
  expect(getDb().prepare('SELECT count(*) FROM statistics_receipts').pluck().get()).toBe(2);
},30000);

it('rolls back a failed publish without leaving an empty replacement or losing the original tables',async()=>{
  const db=getDb();
  db.exec("INSERT INTO statistics_inventory VALUES('test','2026-12-20','{}'); CREATE TABLE statistics_database(id TEXT)");
  closeDb();
  await expect(splitOffline(fixture.path)).rejects.toThrow();
  const source=new Database(fixture.path,{fileMustExist:true});
  try {
    expect(source.pragma('user_version',{simple:true})).toBe(41);
    expect(source.prepare('SELECT agent FROM statistics_inventory').pluck().get()).toBe('test');
  } finally{source.close();}
});

it('fails closed for a mismatched side file even if the schema version is correct',async()=>{
  closeDb();
  const result=await splitOffline(fixture.path);
  if(result.state!=='split')throw Error('No cutover');
  const other=new Database(result.stats);
  try{other.exec("UPDATE statistics_database SET id='different'");}finally{other.close();}
  await expect(initDb()).rejects.toThrow();
  expect(()=>getDb()).toThrow();
});

it('checkpoints both files when automatic checkpoints are disabled',async()=>{
  const {splitStatistics}=await import('../src/db/statistics-database.js');
  const {startWalCheckpointWorker}=await import('../src/db/wal-checkpoint.js');
  const {readFileSync}=await import('node:fs');
  const {vi}=await import('vitest');
  const db=getDb(),stats=splitStatistics(db);
  const warn=vi.fn();
  const stop=startWalCheckpointWorker(db,warn);
  try{
    await vi.waitFor(()=>expect(db.pragma('wal_autocheckpoint',{simple:true})).toBe(0));
    db.exec("INSERT INTO statistics_inventory VALUES('test','now','usage-checkpoint-fixture')");
    await vi.waitFor(()=>expect(readFileSync(stats).includes('usage-checkpoint-fixture')).toBe(true),{timeout:5500});
    expect(warn).not.toHaveBeenCalled();
  } finally{await stop();}
},12000);

it('lets a foreground transaction finish before committing the next legacy receipt',async()=>{
  const context=agentContext({id:'test-tab',agent_id:'codex',native_session_id:'legacy'});
  const file=join(fixture.dir,'legacy.jsonl');
  await writeFile(file,'');
  startSessionStatistics();
  await updateSessionFacts(context,file);
  await writeFile(file,JSON.stringify({type:'token_usage_record',timestamp:'2026-12-23T12:00:00Z',payload:{
    thread_id:'legacy',turn_id:'turn',response_id:'id',usage:{input_tokens:10,cached_input_tokens:3,output_tokens:5,total_tokens:15}
  }})+'\n');
  const foreground=new Database(fixture.path);
  foreground.exec('BEGIN IMMEDIATE');
  const timer=setTimeout(()=>foreground.exec('ROLLBACK'),850);
  try{
    await updateSessionFacts(context,file);
    expect(readSessionMetadata(context)?.totals?.tokens?.total_tokens).toBe(15);
  } finally {clearTimeout(timer);foreground.close();}
},15000);

it('resumes a busy statistics slice without losing or duplicating receipts after a long checkpoint',async()=>{
  const {splitStatistics}=await import('../src/db/statistics-database.js');
  const stats=splitStatistics(getDb());
  const context=agentContext({id:'test-tab',agent_id:'codex',native_session_id:'busy'});
  const file=join(fixture.dir,'busy.jsonl');
  await writeFile(file,'');
  startSessionStatistics();
  await updateSessionFacts(context,file);
  const lines=Array.from({length:17},(_,i)=>JSON.stringify({type:'token_usage_record',timestamp:'2026-12-23T12:00:00Z',payload:{
    thread_id:'busy',turn_id:'turn',response_id:'busy-'+i,usage:{input_tokens:10,cached_input_tokens:3,output_tokens:5,total_tokens:15}
  }})+'\n').join('');
  await writeFile(file,lines);
  const writer=new Database(stats);
  writer.exec('BEGIN IMMEDIATE');
  const timer=setTimeout(()=>writer.exec('ROLLBACK'),3350);
  try{
    await updateSessionFacts(context,file);
    await updateSessionFacts(context,file);
    expect(readSessionMetadata(context)?.totals?.tokens?.total_tokens).toBe(17*15);
    expect(writer.prepare('SELECT count(*) FROM statistics_receipts').pluck().get()).toBe(17);
    expect(writer.prepare('SELECT offset FROM session_statistics_sources').pluck().get()).toBe(Buffer.byteLength(lines));
  } finally {clearTimeout(timer);writer.close();}
},15000);

it('keeps collecting and serving foreground writes while a different statistics writer is locked',async()=>{
  closeDb();
  const result=await splitOffline(fixture.path,2);
  if(result.state!=='split')throw Error('No cutover');
  await initDb();
  const db=getDb();
  const paths=db.prepare("SELECT file FROM pragma_database_list WHERE name LIKE 'usage%' ORDER BY name").pluck().all() as string[];
  expect(paths).toHaveLength(2);
  const {factId}=await import('../src/services/agents/session-fact-values.js');
  const {statisticsIndex}=await import('../src/db/statistics-database.js');
  const entries=await Promise.all([0,1].map(async shard=>{
    const native=Array.from({length:64},(_,i)=>'worker-'+i)
      .find(id=>statisticsIndex(factId('codex','native',id),2)===shard)!;
    expect(native).toBeDefined();
    const context=agentContext({id:native,agent_id:'codex',native_session_id:native});
    const path=join(fixture.dir,native+'.jsonl');
    const receipt=(id:string)=>JSON.stringify({type:'token_usage_record',timestamp:new Date().toISOString(),payload:{
      thread_id:native,turn_id:'turn',response_id:id,usage:{input_tokens:10,cached_input_tokens:3,output_tokens:5,total_tokens:15}
    }})+'\n';
    await writeFile(path,receipt('first'));
    return {path,context,receipt};
  }));
  startSessionStatistics();
  const collect=(i:number)=>updateSessionFacts(entries[i].context,entries[i].path);
  await Promise.all([collect(0),collect(1)]);
  for(const t of entries)await writeFile(t.path,t.receipt('first')+t.receipt('next'));
  const writer=new Database(paths[0],{fileMustExist:true});
  let slow:Promise<boolean>|undefined;
  let finished=false;
  try{
    writer.exec('BEGIN IMMEDIATE');
    slow=collect(0).then(x=>{finished=true;return x;});
    mainWrite(db,()=>db.prepare("INSERT INTO projects(id,name,path) VALUES('fg','fg',?)").run(fixture.dir));
    await collect(1);
    expect(finished).toBe(false);
    expect(readSessionMetadata(entries[1].context)?.totals?.tokens?.total_tokens).toBe(30);
    expect(readSessionMetadata(entries[0].context)?.totals?.tokens?.total_tokens).toBe(15);
  } finally {writer.close();await slow;}
  expect(db.prepare('SELECT sum(total_tokens) FROM statistics_daily').pluck().get()).toBe(60);
  await stopSessionStatistics();
  closeDb();await initDb();
  expect(getDb().prepare('SELECT count(*) FROM statistics_receipts').pluck().get()).toBe(4);
},30000);

it('upgrades v42 while retaining a restorable original pair and rejects missing shards',async()=>{
  const db=getDb();
  db.exec("INSERT INTO statistics_inventory VALUES('test','now','{}')");
  closeDb();
  const first=await splitOffline(fixture.path);
  if(first.state!=='split')throw Error('No split');
  const next=await splitOffline(fixture.path,4);
  if(next.state!=='split')throw Error('No migration');
  expect(next.files).toHaveLength(4);
  expect(next.previous).toBe(first.stats);
  const backup=new Database(next.backup,{readonly:true,fileMustExist:true});
  const previous=new Database(first.stats,{readonly:true,fileMustExist:true});
  try{
    expect(backup.prepare('SELECT id FROM statistics_database').pluck().get()).toBe(previous.prepare('SELECT id FROM statistics_database').pluck().get());
    expect(previous.prepare('SELECT count(*) FROM statistics_inventory').pluck().get()).toBe(1);
  }finally{backup.close();previous.close();}
  renameSync(next.files[2],next.files[2]+'.away');
  await expect(initDb()).rejects.toThrow();
  expect(()=>getDb()).toThrow();
  renameSync(next.files[2]+'.away',next.files[2]);
  await initDb();
  expect(getDb().prepare('SELECT count(*) FROM statistics_inventory').pluck().get()).toBe(1);
  closeDb();
  const wrong=new Database(next.files[1]);
  try{wrong.exec('UPDATE statistics_database SET shard=0');}finally{wrong.close();}
  await expect(initDb()).rejects.toMatchObject({cause:expect.objectContaining({message:'Mismatched statistics database'})});
});

it('refuses unsupported shard counts before starting an offline migration',async()=>{
  closeDb();
  for(const count of [0,3,16,NaN])await expect(splitOffline(fixture.path,count)).rejects.toThrow();
  expect((await initDb()).to).toBe(41);
});

it('consumes each restart request only once, including when another client holds the database',async()=>{
  const path=fixture.path;
  requestSplitOnRestart(path,2);
  expect(()=>requestSplitOnRestart(path,4)).toThrow();
  expect(await runRequestedSplit(path)).toEqual({state:'busy'});
  closeDb();
  expect(await runRequestedSplit(path)).toBeUndefined();
  expect((await initDb()).from).toBe(41);
  requestSplitOnRestart(path,2);
  closeDb();
  const result=await runRequestedSplit(path);
  expect(result).toMatchObject({state:'split'});
  expect(await runRequestedSplit(path)).toBeUndefined();
  expect((await initDb()).from).toBe(43);
});

it('does not apply a stale request after a delayed restart',async()=>{
  const {utimesSync}=await import('node:fs');
  requestSplitOnRestart(fixture.path,2);
  closeDb();
  utimesSync(fixture.path+'.split-once',1,1);
  expect(await runRequestedSplit(fixture.path)).toEqual({state:'expired'});
  expect((await initDb()).from).toBe(41);
});

it('opens a fresh installation on independent writers and validates all files on restart',async()=>{
  const {config}=await import('../src/config.js');
  closeDb();
  config.dbPath=join(fixture.dir,'new.db');
  try{
    expect((await initDb()).to).toBe(43);
    expect(getDb().pragma('database_list')).toEqual(expect.arrayContaining([
      expect.objectContaining({name:'usage0'}),expect.objectContaining({name:'usage1'}),
    ]));
    closeDb();expect((await initDb()).from).toBe(43);
  }finally{closeDb();config.dbPath=fixture.path;}
});

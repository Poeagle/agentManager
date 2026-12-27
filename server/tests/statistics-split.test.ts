import {afterEach,beforeEach,expect,it} from 'vitest';
import Database from 'better-sqlite3';
import {renameSync} from 'node:fs';
import {join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {createTestDatabase} from './helpers/database.js';
import {getDb,closeDb,initDb} from '../src/db/index.js';
import {splitOffline} from '../src/db/maintenance.js';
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

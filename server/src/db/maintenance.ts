import {attachStatistics,checkShardCount,splitStatistics,splitVersion} from './statistics-database.js';
import Database from 'better-sqlite3';
import {migrationBackup} from './migration-backup.js';
import { lstatSync,readFileSync,statfsSync,unlinkSync,writeFileSync } from 'node:fs';
import { registerStatisticsCodec } from './statistics-storage.js';
import { stageStatistics } from './statistics-migration.js';

export async function prepareUpgrade(path: string) {
  const db = new Database(path, {fileMustExist:true});
  try {
    if (db.pragma('user_version',{simple:true}) !== 40) throw Error('Expected a v40 database');
    registerStatisticsCodec(db);
    db.pragma('synchronous=NORMAL');
    db.pragma('cache_size=-131072');
    db.pragma('wal_autocheckpoint=8192');
    const backup=await migrationBackup(db,'stage',true);
    console.log('Verified v40 backup',backup);
    stageOnline(db);
    return backup;
  } finally { db.close(); }
}

// Called during exclusive maintenance or before the server opens any workers.
export function compactMain(db:Database.Database) {
  const value = (name:string)=>Number(db.pragma(name,{simple:true}));
  const free = value('freelist_count'), pages = value('page_count'), size = value('page_size');
  const before = pages * size;
  if (free*size < 128*1024*1024 || free*5 < pages) return {state:'below-threshold',before};
  const disk = statfsSync(db.name);
  if (disk.bavail*disk.bsize < 2*before) throw Error('Insufficient free space for offline maintenance');
  db.pragma('main.wal_checkpoint(TRUNCATE)');
  db.exec('VACUUM main');
  db.pragma('main.wal_checkpoint(TRUNCATE)');
  if (db.pragma('quick_check',{simple:true})!=='ok') throw Error('Database check failed');
  return {state:'compacted',before,after:value('page_count')*size};
}

export function compactOffline(path:string) {
  const db = new Database(path,{fileMustExist:true,timeout:0});
  try {
    // Take the exclusive lock before the first database read, including in WAL mode.
    db.pragma('locking_mode=EXCLUSIVE');
    db.exec('BEGIN EXCLUSIVE; COMMIT');
    return compactMain(db);
  } catch (error) {
    if ((error as {code?:string}).code==='SQLITE_BUSY') return {state:'busy'};
    throw error;
  } finally { db.close(); }
}

// CLI only. SQLite may wait up to 100 ms before a busy writer retries. Leave a
// full retry window between commits, including when resuming a partial staging.
export function stageOnline(db: Database.Database) {
  const wait = new Int32Array(new SharedArrayBuffer(4));
  stageStatistics(db, () => { Atomics.wait(wait,0,0,125); });
}

/** Offline only. Never switch files while another connection is active. */
export async function splitOffline(path:string,count=1){
  checkShardCount(count);
  const db=new Database(path,{fileMustExist:true,timeout:0});
  try{
    db.pragma('locking_mode=EXCLUSIVE');
    try{db.exec('BEGIN EXCLUSIVE; COMMIT');}
    catch(error){
      if((error as {code?:string}).code==='SQLITE_BUSY')return {state:'busy'} as const;
      throw error;
    }
    const version=db.pragma('user_version',{simple:true});
    if(version!==41&&!(version===splitVersion&&count>1))throw Error('Expected v41 or paired v42 with multiple target writers');
    let previous:string|undefined;
    if(version===splitVersion){
      attachStatistics(db);
      db.pragma('usage.locking_mode=EXCLUSIVE');
      db.exec('BEGIN EXCLUSIVE; COMMIT');
      const checkpoint=db.pragma('usage.wal_checkpoint(TRUNCATE)') as {busy:number}[];
      if(checkpoint[0].busy)return {state:'busy'} as const;
      if(db.pragma('usage.quick_check',{simple:true})!=='ok')throw Error('Invalid statistics file');
      previous=db.prepare("SELECT file FROM pragma_database_list WHERE name='usage'").pluck().get() as string;
    }
    registerStatisticsCodec(db);
    const disk=statfsSync(path);
    const pages=Number(db.pragma('page_count',{simple:true}))+(previous?Number(db.pragma('usage.page_count',{simple:true})):0);
    if(disk.bavail*disk.bsize < 4*pages*Number(db.pragma('page_size',{simple:true})))throw Error('Insufficient free space');
    const backup=await migrationBackup(db,'statistics',true);
    const stats=splitStatistics(db,count);
    const files=db.prepare("SELECT file FROM pragma_database_list WHERE name LIKE 'usage%' ORDER BY name").pluck().all() as string[];
    return {state:'split',backup,previous,stats,files} as const;
  }finally{db.close();}
}

// Some service managers only grant a restart, not separate stop and start.
// A private, one-use request is scoped to this inode and a short maintenance
// window. No data is copied until SQLite grants offline exclusive access.
const requestPath=(path:string)=>path+'.split-once';
export function requestSplitOnRestart(path:string,count:number){
  checkShardCount(count);
  const {dev,ino,uid}=lstatSync(path);
  if(process.getuid&&uid!==process.getuid())throw Error('Run as the database owner');
  writeFileSync(requestPath(path),JSON.stringify({dev,ino,count}),{mode:0o600,flag:'wx'});
}

export async function runRequestedSplit(path:string) {
  const file=requestPath(path);
  const stat=lstatSync(file,{throwIfNoEntry:false});
  if(!stat)return;
  if(!stat.isFile()||stat.size>256||(process.getuid&&(stat.uid!==process.getuid()||(stat.mode&0o077)!==0)))
    throw Error('Unsafe statistics migration request');
  const input=readFileSync(file,'utf8');
  unlinkSync(file);
  const {dev,ino,count}=JSON.parse(input);
  const current=lstatSync(path);
  if(!current.isFile()||dev!==current.dev||ino!==current.ino||stat.uid!==current.uid||Math.abs(Date.now()-stat.mtimeMs)>120_000)
    return {state:'expired'} as const;
  checkShardCount(count);
  return splitOffline(path,count);
}

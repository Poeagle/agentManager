import Database from 'better-sqlite3';
import { closeSync, openSync, statfsSync } from 'node:fs';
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
    // Pin one snapshot. Otherwise the backup restarts at page one after every write.
    const backup = path+'.pre-stage-'+new Date().toISOString().replace(/[:.]/g,'-')+'.bak';
    closeSync(openSync(backup,'wx',0o600));
    db.exec('BEGIN');
    db.pragma('schema_version');
    try {
      await db.backup(backup, {progress:()=>2048});
    } finally {
      db.exec('ROLLBACK');
    }
    const snapshot = new Database(backup,{readonly:true,fileMustExist:true});
    try {
      if (snapshot.pragma('quick_check',{simple:true})!=='ok') throw Error('Invalid migration backup');
    } finally { snapshot.close(); }
    console.log('Verified v40 backup',backup);
    stageOnline(db);
    return backup;
  } finally { db.close(); }
}

export function compactOffline(path:string) {
  const db = new Database(path,{fileMustExist:true,timeout:0});
  const value = (name:string)=>Number(db.pragma(name,{simple:true}));
  try {
    // Take the exclusive lock before the first database read, including in WAL mode.
    db.pragma('locking_mode=EXCLUSIVE');
    db.exec('BEGIN EXCLUSIVE; COMMIT');
    const free = value('freelist_count'), pages = value('page_count'), size = value('page_size');
    const before = pages * size;
    if (free*size < 128*1024*1024 || free*5 < pages) return {state:'below-threshold',before};
    const disk = statfsSync(path);
    if (disk.bavail*disk.bsize < 2*before) throw Error('Insufficient free space for offline maintenance');
    db.pragma('wal_checkpoint(TRUNCATE)');
    db.exec('VACUUM');
    db.pragma('wal_checkpoint(TRUNCATE)');
    if (db.pragma('quick_check',{simple:true})!=='ok') throw Error('Database check failed');
    return {state:'compacted',before,after:value('page_count')*size};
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

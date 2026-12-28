import {createPartitions,registerPartitions} from './usage-partitions.js';
import Database from 'better-sqlite3';
import {existsSync,lstatSync,readFileSync,readdirSync,unlinkSync,rmdirSync} from 'node:fs';
import {join} from 'node:path';
import {compactMain} from '../../../db/maintenance.js';
import {getDb} from '../../../db/index.js';
import {createCodexWorker} from './worker.js';
import {accountIndex,attachAccountIndex,createAccountIndex,setAccountIndexState,accountIndexState} from '../../../db/account-index.js';
import {initAccountStatus,initSampleTable} from './account-status.js';
import {initAccountUsage,initCollectorTables} from './account-usage.js';
import {createUsageStorage,createUsageViews} from './usage-storage.js';
import {archiveParts,archiveTables,restoreAccount,pendingSamples} from './usage-archive-data.js';
import {dailyManifest,publishUsageCsv,readPart,usageCsvDirectory} from './usage-csv.js';
import {exportUsageCsv,projectUsageCsv} from './usage-csv-export.js';
import {usageDay} from './usage-time.js';
import {usageStoredTimezone} from './usage-time-migration.js';

function migrateAccount(db:Database.Database,account:string){
 const timezone=usageStoredTimezone(account);
 const old=dailyManifest(account);
 // Earlier exporters retired old quota samples after committing them. Import
 // any such observations before retiring the last copy of their partitions.
 const source=db.prepare('SELECT identity FROM codex_account_status WHERE account=?').pluck().get(account);
 if(old?.version===2&&source&&source===old.source){
  const insert=db.prepare('INSERT OR IGNORE INTO codex_quota_samples VALUES(?,?,?,?,?,?)');
  for(const part of Object.values(old.dates)){
   for(const [kind,at,used,reset,email] of readPart(usageCsvDirectory(account),part.quota))
    if(kind==='sample')insert.run(account,source,email,at,reset,used);
  }
 }
 const snapshot=projectUsageCsv(account,{rebuild:true,incremental:true,timezone});
 if(old?.source===snapshot.source&&old?.timezone===timezone)snapshot.meter=old?.meter;
 const cutoff=Date.parse(snapshot.checkpoint??'');
 const liveFrom=Number.isFinite(cutoff)&&usageDay(cutoff,timezone)===snapshot.day?Math.floor(cutoff/60000)*60000:undefined;
 publishUsageCsv(account,snapshot,undefined,{archive:archiveParts(db,account,timezone,null),
  from:null,liveFrom});
}

function retireLegacyFiles(account:string){
 const root=usageCsvDirectory(account);
 const prior=join(root,'manifest.previous.json');
 const current=dailyManifest(account);
 if(current?.version!==3)return;
 const keep=new Set(Object.values(current.dates).flatMap(part=>[part.usage,part.quota]));
 if(existsSync(prior)){
  const previous=dailyManifest(account,true);
  if(previous?.version===3)for(const part of Object.values(previous.dates)){
   keep.add(part.usage);
   keep.add(part.quota);
  }else unlinkSync(prior);
 }
 for(const name of readdirSync(root)){
  if(!keep.has(name)&&/^(current|hourly|observed|quota|(?:usage|quota)-\d{4}-\d{2}-\d{2})-[a-f0-9]{64}\.csv$/.test(name))unlinkSync(join(root,name));
 }
}

function installTracking(index:Database.Database){
 index.exec('CREATE TABLE scan_generation(account TEXT PRIMARY KEY,token TEXT) WITHOUT ROWID');
 index.exec('CREATE TABLE report_preview(account TEXT PRIMARY KEY,token TEXT,body TEXT,committed TEXT) WITHOUT ROWID');
 index.exec('CREATE TABLE changed(account TEXT,day TEXT,first_at TEXT,PRIMARY KEY(account,day)) WITHOUT ROWID');
 // Append only while all mutations since the last committed generation
 // belong to newly inserted identities. An edit of any older row invalidates it.
 index.exec(`CREATE TABLE receipt_base(account TEXT PRIMARY KEY,day TEXT,file TEXT,totals TEXT) WITHOUT ROWID;
   CREATE TABLE receipt_delta(account TEXT,event_id BLOB,PRIMARY KEY(account,event_id)) WITHOUT ROWID;
   CREATE TRIGGER new_receipt AFTER INSERT ON codex_usage_live
    WHEN EXISTS(SELECT 1 FROM receipt_base WHERE account=NEW.account AND day=coalesce(NEW.day,NEW.seen_day))
    BEGIN INSERT INTO receipt_delta VALUES(NEW.account,NEW.event_id) ON CONFLICT DO NOTHING; END;
   CREATE TRIGGER remove_receipt AFTER DELETE ON codex_usage_live
    BEGIN DELETE FROM receipt_base WHERE account=OLD.account; END;
   CREATE TRIGGER edit_receipt AFTER UPDATE ON codex_usage_live
    WHEN OLD.account<>NEW.account OR OLD.event_id<>NEW.event_id OR
      NOT EXISTS(SELECT 1 FROM receipt_delta WHERE account=OLD.account AND event_id=OLD.event_id)
    BEGIN DELETE FROM receipt_base WHERE account IN (OLD.account,NEW.account); END;`);
 // This prefix lives only in the volatile writer index. Corrections to
 // either an interval or its original sample invalidate the affected account.
 index.exec(`CREATE TABLE quota_prefix(account TEXT,identity TEXT,zone TEXT,before TEXT,body TEXT,day TEXT,slot INTEGER,PRIMARY KEY(account,slot)) WITHOUT ROWID`);
 for(const name of archiveTables){
  const table=name==='codex_usage_records'?'codex_usage_live':name;
  for(const [action,side] of [['INSERT','NEW'],['DELETE','OLD'],['UPDATE','OLD'],['UPDATE','NEW']]){
   const day=name==='codex_usage_records'?'coalesce('+side+'.day,'+side+'.seen_day)':"''";
   // Track both sides of an edit. A seen-only fingerprint cannot change
   // a quota interval. A projection with no time requires a full day check.
   const at=name==='codex_usage_records'
    ?`CASE WHEN ${side}.day IS NOT NULL THEN coalesce(strftime('%Y-%m-%dT%H:%M:%fZ',${side}.at),'') END`
    :'NULL';
   const endpoint=name==='codex_usage_intervals'?'end':name==='codex_quota_samples'?'checked_at':null;
   const invalidate=endpoint?`DELETE FROM quota_prefix WHERE account=${side}.account AND ${side}.${endpoint}<before;`:'';
   const cursor=name==='codex_usage_file_checkpoints'?`DELETE FROM scan_generation WHERE account=${side}.account;`:'';
   index.exec(`CREATE TRIGGER dirty_${table}_${action}_${side} AFTER ${action} ON ${table}
    BEGIN ${cursor} ${invalidate} INSERT INTO changed VALUES(${side}.account,${day},${at})
     ON CONFLICT(account,day) DO UPDATE SET first_at=excluded.first_at
     WHERE excluded.first_at IS NOT NULL AND (first_at IS NULL OR excluded.first_at<first_at);
    END;`);
  }
 }
}

function verifyMigration(db:Database.Database){
 // Matching primary keys, row counts and every raw column, including blobs
 // and SQL NULL, are required. Totals alone cannot verify attribution.
 for(const table of archiveTables){
  const cols=db.pragma('main.table_info('+table+')') as {name:string;pk:number}[];
  const keys=cols.filter(c=>c.pk).map(c=>c.name);
  const unequal=cols.map(c=>'a.'+c.name+' IS NOT b.'+c.name).join(' OR ');
  if(!keys.length||cols.some(c=>!/^[a-z_]+$/.test(c.name)))throw Error('Unexpected account schema');
  const mismatch=db.prepare('SELECT 1 FROM main.'+table+' a LEFT JOIN account_ram.'+table+
   ' b USING('+keys.join(',')+') WHERE '+unequal+' LIMIT 1').get();
  if(mismatch||db.prepare('SELECT (SELECT count(*) FROM main.'+table+')<>(SELECT count(*) FROM account_ram.'+table+')').pluck().get())
   throw Error('CSV migration verification failed for '+table);
 }
}

export function restoreArchiveRows(index:Database.Database,registered:Set<string>,legacy?:Database.Database){
 const accounts=new Set(registered);
 // A first publication can be interrupted just after its manifest swap but
 // before inserting the account into the business catalog.
 const base=join(usageCsvDirectory(''),'..');
 if(existsSync(base))for(const directory of readdirSync(base,{withFileTypes:true})){
  if(!directory.isDirectory()||!/^[0-9a-f]{64}$/.test(directory.name))continue;
  const file=join(base,directory.name,'manifest.json');
  if(!existsSync(file)||!lstatSync(file).isFile())continue;
  const manifest=JSON.parse(readFileSync(file,'utf8'));
  if(manifest.version===3&&typeof manifest.account==='string'&&usageCsvDirectory(manifest.account)===join(base,directory.name))
   accounts.add(manifest.account);
 }
 registerPartitions(index);
 index.pragma('cache_size=-8192');
 index.pragma('synchronous=OFF');
 // Tracking is installed in the same commit as the last row. If a worker
 // exits after commit but before acknowledgement, retry only publication.
 if(!index.prepare("SELECT 1 FROM sqlite_schema WHERE name='changed'").get()){
  index.transaction(()=>{
   const bases:[string,string,string][]=[];
   for(const account of accounts){
    if(legacy&&registered.has(account))migrateAccount(legacy,account);
    const manifest=restoreAccount(index,account);
    const part=manifest.dates[manifest.day];
    if(part?.detailed)bases.push([account,manifest.day,part.usage]);
   }
   installTracking(index);
   const seed=index.prepare('INSERT INTO receipt_base VALUES(?,?,?,NULL)');
   for(const base of bases)seed.run(...base);
   if(!legacy)pendingSamples(index);
  })();
 }
 return accounts;
}

export function startUsageArchive(){
 const db=getDb();
 if(accountIndex(db.name))return;
 const legacy=!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='codex_csv_accounts'").get();
 let registered=new Set<string>(),accounts=new Set<string>();
 if(legacy){
  initAccountUsage();
  initAccountStatus();
  registered=new Set(db.prepare(archiveTables.map(t=>'SELECT account FROM main.'+t).join(' UNION ')).pluck().all() as string[]);
 }
 const index=new Database(createAccountIndex(db.name));
 try{
  index.pragma('journal_mode=WAL');
  createUsageStorage(index);
  index.exec('CREATE INDEX codex_usage_detail_days ON codex_usage_records(account,day) WHERE day IS NOT NULL');
  initCollectorTables(index);
  initSampleTable(index);
  // CSV archives span login identities. The ledger's (account,identity,end)
  // key alone would scan every interval on each new minute.
  index.exec('CREATE INDEX usage_archive_end ON codex_usage_intervals(account,end)');
  createPartitions(index);
  createUsageViews(index,false,true);
  if(legacy)accounts=restoreArchiveRows(index,registered,db);
 }finally{index.close();}
 attachAccountIndex(db);
 if(!legacy){
  setAccountIndexState('loading');
  return;
 }
 // The one-time cutover must finish under the migration backup before
 // exposing the database or allowing any concurrent writes.
 db.transaction(()=>{
  if(registered.size)verifyMigration(db);
  db.exec('CREATE TABLE codex_csv_accounts(account TEXT PRIMARY KEY) WITHOUT ROWID');
  const remember=db.prepare('INSERT INTO codex_csv_accounts VALUES(?)');
  for(const account of accounts)remember.run(account);
  db.exec('DROP VIEW main.codex_usage_event_ids; DROP VIEW main.codex_usage_dedup_events');
  for(const table of archiveTables)db.exec('DROP TABLE main.'+table);
 }).immediate();
 const pages=compactMain(db);
 console.log('Verified account CSV migration',{accounts:accounts.size,tables:archiveTables.length,...pages});
 for(const account of accounts)retireLegacyFiles(account);
 pendingSamples(db);
 removeOldReportCache(db);
}

function removeOldReportCache(db:Database.Database){
 const oldCache=db.name+'.usage-reports';
 if(existsSync(oldCache)&&lstatSync(oldCache).isDirectory()){
  for(const file of readdirSync(oldCache))if(/^[a-f0-9]{64}\.report$/.test(file))unlinkSync(join(oldCache,file));
  if(!readdirSync(oldCache).length)rmdirSync(oldCache);
 }
}

export async function restoreUsageArchive(signal:AbortSignal){
 if(signal.aborted||accountIndexState==='ready')return;
 const db=getDb();
 const started=performance.now();
 setAccountIndexState('loading');
 try{
  const registered=db.prepare('SELECT account FROM codex_csv_accounts').pluck().all() as string[];
  const child=createCodexWorker('usage-restore-worker',{registered},768);
  const accounts=await new Promise<string[]>((resolve,reject)=>{
   let result:string[]|undefined;
   let failure:Error|undefined;
   const cancel=()=>{void child.terminate();};
   const timer=setTimeout(()=>{
    failure=Object.assign(Error('Account index restore timed out'),{code:'ETIMEDOUT'});
    cancel();
   },600_000).unref();
   signal.addEventListener('abort',cancel,{once:true});
   child.once('message',ids=>{result=ids;});
   child.once('error',error=>{failure=error;});
   child.once('exit',code=>{
    clearTimeout(timer);
    signal.removeEventListener('abort',cancel);
    if(!failure&&code===0&&result)resolve(result);
    else reject(failure??Error('Account index worker stopped'));
   });
  });
  if(signal.aborted)return;
  if(registered.length!==accounts.length){
   const remember=db.prepare('INSERT OR IGNORE INTO codex_csv_accounts VALUES(?)');
   db.transaction(()=>{for(const account of accounts)remember.run(account);})();
  }
  removeOldReportCache(db);
  setAccountIndexState('ready');
  initAccountUsage();
  console.log('Account usage index ready',{accounts:accounts.length,durationMs:Math.round(performance.now()-started)});
 }catch(error){
  if(signal.aborted)return;
  setAccountIndexState('failed');
  throw error;
 }
}

// A native session may be removed immediately after this job acknowledges it.
// Do not leave a targeted scan or a rotated identity in volatile memory.
export function flushUsageArchive(account:string){
 const db=getDb();
 if(!accountIndex(db.name))return;
 const dirty=db.prepare('SELECT DISTINCT account FROM account_ram.changed WHERE account=? OR account LIKE ?').pluck().all(account,'archived:%') as string[];
 for(const id of dirty)exportUsageCsv(id);
}

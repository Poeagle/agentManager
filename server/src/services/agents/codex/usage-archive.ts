import Database from 'better-sqlite3';
import {existsSync,lstatSync,readFileSync,readdirSync,unlinkSync,rmdirSync} from 'node:fs';
import {join} from 'node:path';
import {compactMain} from '../../../db/maintenance.js';
import {getDb} from '../../../db/index.js';
import {accountIndex,attachAccountIndex,createAccountIndex} from '../../../db/account-index.js';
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
 index.exec('CREATE TABLE changed(account TEXT,day TEXT,PRIMARY KEY(account,day)) WITHOUT ROWID');
 for(const table of archiveTables){
  for(const [action,side] of [['INSERT','NEW'],['DELETE','OLD'],['UPDATE','OLD'],['UPDATE','NEW']]){
   const day=table==='codex_usage_records'?'coalesce('+side+'.day,'+side+'.seen_day)':"''";
   index.exec('CREATE TRIGGER dirty_'+table+'_'+action+'_'+side+' AFTER '+action+' ON '+table+
    ' BEGIN INSERT INTO changed VALUES('+side+'.account,'+day+') ON CONFLICT DO NOTHING; END;');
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

export function startUsageArchive(){
 const db=getDb();
 if(accountIndex(db.name))return;
 const legacy=!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='codex_csv_accounts'").get();
 if(legacy){initAccountUsage();initAccountStatus();}
 const registered=new Set(db.prepare(legacy?archiveTables.map(t=>'SELECT account FROM main.'+t).join(' UNION '):
    'SELECT account FROM codex_csv_accounts').pluck().all() as string[]);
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
 const index=new Database(createAccountIndex(db.name));
 try{
  index.pragma('journal_mode=WAL');
  index.pragma('cache_size=-32768');
  index.pragma('synchronous=OFF');
  createUsageStorage(index);
  createUsageViews(index);
  index.exec('CREATE INDEX codex_usage_detail_days ON codex_usage_records(account,day) WHERE day IS NOT NULL');
  initCollectorTables(index);
  initSampleTable(index);
  index.transaction(()=>{
   for(const account of accounts){
    if(legacy&&registered.has(account))migrateAccount(db,account);
    restoreAccount(index,account);
   }
  })();
  installTracking(index);
 }finally{index.close();}
 attachAccountIndex(db);
 if(legacy)db.transaction(()=>{
  if(registered.size)verifyMigration(db);
  db.exec('CREATE TABLE codex_csv_accounts(account TEXT PRIMARY KEY) WITHOUT ROWID');
  const remember=db.prepare('INSERT INTO codex_csv_accounts VALUES(?)');
  for(const account of accounts)remember.run(account);
  db.exec('DROP VIEW main.codex_usage_event_ids; DROP VIEW main.codex_usage_dedup_events');
  for(const table of archiveTables)db.exec('DROP TABLE main.'+table);
 }).immediate();
 if(legacy){
  const pages=compactMain(db);
  console.log('Verified account CSV migration',{accounts:accounts.size,tables:archiveTables.length,...pages});
  for(const account of accounts)retireLegacyFiles(account);
 }
 if(!legacy&&registered.size!==accounts.size){
  const remember=db.prepare('INSERT OR IGNORE INTO codex_csv_accounts VALUES(?)');
  for(const account of accounts)remember.run(account);
 }
 pendingSamples(db);
 const oldCache=db.name+'.usage-reports';
 if(existsSync(oldCache)&&lstatSync(oldCache).isDirectory()){
  for(const file of readdirSync(oldCache))if(/^[a-f0-9]{64}\.report$/.test(file))unlinkSync(join(oldCache,file));
  if(!readdirSync(oldCache).length)rmdirSync(oldCache);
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

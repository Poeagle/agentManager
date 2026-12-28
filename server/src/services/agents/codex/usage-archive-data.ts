import {retainPartition} from './usage-partitions.js';
import {accountIndex} from '../../../db/account-index.js';
import {existsSync,mkdirSync,readFileSync,readdirSync,unlinkSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {dirname,join} from 'node:path';
import type Database from 'better-sqlite3';
import {dailyManifest,encodeCsv,decodeCsv,writeUsageCacheFile,readPart,receiptColumns,statePattern,usageCsvDirectory,type ArchiveParts} from './usage-csv.js';

// The cursor generation is committed by the same manifest as its receipts.
// Never advance a file offset separately from the observations it covers.
const control=['day_versions','conflicts','snapshots','archived_aggregates','events','status',
 'rule_versions','scan_boundary','sources','progress','ledger','dedup_status','file_checkpoints',
 'csv_pending','unassigned'].map(name=>'codex_usage_'+name);
export const archiveTables=[...control,'codex_usage_records','codex_quota_samples','codex_usage_intervals'];
const pack=(v:unknown)=>Buffer.isBuffer(v)?{hex:v.toString('hex')}:v;
const unpack=(v:unknown)=>v&&typeof v==='object'&&'hex' in v?Buffer.from(String(v.hex),'hex'):v;
const fields=receiptColumns.slice(1).join(',');

export function archiveParts(db:Database.Database,account:string,timezone:string,from:string|null,publishedRevision?:number):ArchiveParts{
 function encodeState(){
  const state:unknown[][]=[];
  for(const table of control){
   for(const row of db.prepare('SELECT * FROM '+table+' WHERE account=?').raw().iterate(account) as Iterable<unknown[]>)
    if(table!=='codex_usage_csv_pending'||publishedRevision===undefined||row[2]!==publishedRevision)
     state.push([table,row.slice(1).map(pack)]);
  }
  return encodeCsv(['relation','fields'],state);
 }
 const dates=new Set<string>();
 const dirty=new Set<string>();
 if(from){
  if(accountIndex(db.name))for(const day of db.prepare('SELECT day FROM account_ram.changed WHERE account=?').pluck().all(account) as string[])
   if(day)dirty.add(day);
 }else{
  for(const day of db.prepare('SELECT DISTINCT day FROM codex_usage_records WHERE account=? AND day IS NOT NULL UNION SELECT DISTINCT seen_day FROM codex_usage_records WHERE account=? AND day IS NULL').pluck().all(account,account) as string[])
   dates.add(day);
 }
 for(const day of dirty)dates.add(day);
 const readings=new Map<string,unknown[][]>();
 // Quota observations for the report come from projectQuota. Serialize
 // the raw sample and interval archive only when the writer commits.
 let loaded=false;
 function loadReadings(){
  if(loaded)return;
  const clock=new Intl.DateTimeFormat('en-CA',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit'});
  const start=from?new Date(Date.parse(from)-86400000).toISOString():'';
  const samples=db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_quota_samples'").get();
  const quota=db.prepare((samples?`SELECT 'sample',checked_at,used,reset_at,email,identity FROM codex_quota_samples
    WHERE account=? AND checked_at>=? UNION ALL `:'')+`SELECT 'interval',end,data,start,NULL,identity FROM codex_usage_intervals
    WHERE account=? AND end>=? ORDER BY 2,1`);
  for(const row of quota.raw().iterate(...(samples?[account,start]:[]),account,start) as Iterable<unknown[]>){
   const date=clock.format(Date.parse(String(row[1])));
   if(from&&date<from)continue;
   const group=readings.get(date)??[];
   group.push(row);
   dates.add(date);
   readings.set(date,group);
  }
  loaded=true;
 }
 const active=!!accountIndex(db.name)&&!!db.prepare("SELECT 1 FROM pragma_database_list WHERE name='account_ram'").get();
 const partition=active?db.prepare('SELECT file FROM usage_partitions WHERE account=? AND day=?').pluck():null;
 const table=active?'codex_usage_live':'codex_usage_records';
 const select=db.prepare(`SELECT ${fields} FROM ${table} WHERE account=? AND day=?
    UNION ALL SELECT ${fields} FROM ${table} WHERE account=? AND day IS NULL AND seen_day=?`).raw();
 function receipt(row:unknown[]){
  const time=Date.parse(String(row[9]));
  const minute=Number.isFinite(time)?new Date(Math.floor(time/60000)*60000).toISOString():null;
  return [minute,...row.map(pack)];
 }
 return {tracked:active,dirty,
 get dates(){loadReadings();return dates;},
 get readings(){loadReadings();return readings;},
 get state(){return encodeState();},
 appended(date,file){
  if(!active||date!==from||dirty.size!==1||!dirty.has(date)||
     !db.prepare('SELECT 1 FROM account_ram.receipt_base WHERE account=? AND day=? AND file=?').get(account,date,file))return;
  const rows=db.prepare(`SELECT ${fields} FROM codex_usage_live WHERE account=? AND event_id IN
    (SELECT event_id FROM account_ram.receipt_delta WHERE account=?) AND coalesce(day,seen_day)=?`)
    .raw().all(account,account,date) as unknown[][];
  if(rows.length)return rows.map(receipt);
 },
 receipts(date){
  const file=partition?.get(account,date) as string|undefined;
  const rows:unknown[][]=file?readPart(usageCsvDirectory(account),file).filter(row=>row[0]!=='summary'):[];
  for(const row of select.iterate(account,date,account,date) as Iterable<unknown[]>){
   rows.push(receipt(row));
  }
  return rows;
 }};
}

export function restoreAccount(db:Database.Database,account:string){
 const manifest=dailyManifest(account);
 if(manifest?.version!==3||!manifest.state||!statePattern.test(manifest.state))throw Error('Missing committed usage CSV');
 const root=usageCsvDirectory(account);
 const inserts=new Map<string,Database.Statement>();
 for(const table of control){
  const columns=db.pragma('table_info('+table+')') as unknown[];
  inserts.set(table,db.prepare('INSERT INTO '+table+' VALUES('+columns.map(()=>'?').join(',')+')'));
 }
 for(const [table,values] of readPart(root,manifest.state)){
  const insert=inserts.get(String(table));
  if(!insert||!Array.isArray(values))throw Error('Invalid account checkpoint');
  insert.run(account,...values.map(unpack));
 }
 const record=db.prepare('INSERT INTO codex_usage_live(account,'+fields+') VALUES('+receiptColumns.map(()=>'?').join(',')+')');
 const sample=db.prepare('INSERT INTO codex_quota_samples VALUES(?,?,?,?,?,?)');
 const interval=db.prepare('INSERT INTO codex_usage_intervals VALUES(?,?,?,?,?)');
 for(const [day,pair] of Object.entries(manifest.dates)){
  if(day<manifest.day)retainPartition(db,account,day,pair);
  else for(const row of readPart(root,pair.usage)){
   if(row[0]!=='summary')record.run(account,...row.slice(1).map(unpack));
  }
  for(const [kind,at,value,reset,email,identity] of readPart(root,pair.quota)){
   if(kind==='sample')sample.run(account,identity,email,at,reset,value);
   else if(kind==='interval')interval.run(account,identity,at,reset,value);
   else if(kind!=='hour')throw Error('Invalid quota row');
  }
 }
 return manifest;
}

// Sampling runs independently of scans. The small, durable inbox is consumed
// only after the worker commits the corresponding generation. Replaying the
// same observation is harmless because account and checked_at are unique.
const inbox=()=>join(dirname(usageCsvDirectory('')),'pending');
const checksum=(text:string)=>createHash('sha256').update(text).digest('hex');
export function stageQuotaSample(values:unknown[]){
 const dir=inbox();
 mkdirSync(dir,{recursive:true,mode:0o700});
 const data=encodeCsv(['account','identity','email','checked_at','reset_at','used'],[values]);
 writeUsageCacheFile(join(dir,checksum(data)+'.csv'),data);
}

export function pendingSamples(db:Database.Database,account?:string){
 const dir=inbox();
 const files:string[]=[];
 let first:string|undefined;
 if(existsSync(dir)){
  const insert=db.prepare('INSERT OR IGNORE INTO codex_quota_samples VALUES(?,?,?,?,?,?)');
  for(const name of readdirSync(dir)){
   if(!/^[a-f0-9]{64}\.csv$/.test(name))continue;
   const file=join(dir,name),text=readFileSync(file,'utf8');
   if(checksum(text)+'.csv'!==name)throw Error('Quota sample checksum mismatch');
   const [row]=decodeCsv(text);
   if(account!==undefined&&row[0]!==account)continue;
   insert.run(...row);
   const at=String(row[3]);
   if(!first||at<first)first=at;
   files.push(file);
  }
 }
 return {first,commit(){for(const file of files)unlinkSync(file);}};
}

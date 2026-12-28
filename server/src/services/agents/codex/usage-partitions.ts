import type Database from 'better-sqlite3';
import {join} from 'node:path';
import {accountIndex} from '../../../db/account-index.js';
import {dailyManifest,readPart,receiptColumns,usageCsvDirectory,usageStamp} from './usage-csv.js';

const fields=receiptColumns.slice(1);
const unpack=(v:unknown)=>v&&typeof v==='object'&&'hex' in v?Buffer.from(String(v.hex),'hex'):v;
const keyOf=(id:unknown)=>Buffer.isBuffer(id)?id.toString('hex'):String(id);
type Entry={rows:unknown[][];keys?:Map<string,unknown[]>;size:number};

// Readers see the same immutable filenames as the control transaction.
// A worker never needs a copy of all receipts or a global set of their IDs.
export function registerPartitions(db:Database.Database){
 const cache=new Map<string,Entry>();
 let count=0;
 function load(account:string,file:string):Entry{
  const name=account+'/'+file;
  const hit=cache.get(name);
  if(hit){cache.delete(name);cache.set(name,hit);return hit;}
  const root=usageCsvDirectory(account);
  const data=readPart(root,file);
  const rows:unknown[][]=[];
  for(const row of data){
   if(row[0]==='summary')continue;
   if(row.length!==receiptColumns.length)throw Error('Invalid usage receipt');
   rows.push(row.slice(1).map(unpack));
  }
  const size=rows.length;
  const entry:Entry={rows,size};
  while(cache.size&&(cache.size>=4||count+size>60000)){
   const first=cache.keys().next().value!;
   count-=cache.get(first)!.size;
   cache.delete(first);
  }
  // Always keep the current file while probing many keys from it.
  cache.set(name,entry);
  count+=size;
  return entry;
 }
 db.table('usage_partition_rows',{
  columns:fields,parameters:['owner','file'],
  rows:function*(owner:unknown,file:unknown){
   if(typeof owner==='string'&&typeof file==='string')yield* load(owner,file).rows;
  }
 });
 db.table('usage_by_key',{
  columns:['account',...fields],parameters:['owner','key','file','live'],
  rows:function*(owner:unknown,key:unknown,file:unknown,live:unknown){
   if(typeof owner!=='string'||!Buffer.isBuffer(key))return;
   if(typeof live==='string'&&live){
    yield [owner,key,...JSON.parse(live)];
   }else if(typeof file==='string'&&file){
    const part=load(owner,file);
    part.keys??=new Map(part.rows.map(r=>[keyOf(r[0]),r]));
    const row=part.keys.get(keyOf(key));
    if(row)yield [owner,...row];
   }
  }
 });
}

// Point joins must not materialize a UNION over every historical partition.
// Bind the request ID and its local date before opening a file.
export function receiptLookup(db:Database.Database,account='@account',id='unhex(ledger_request_key(r.request_id))',time='r.at'){
 if(!accountIndex(db.name))return 'codex_usage_records';
 const live=fields.slice(1).map(f=>['legacy_key','request_key'].includes(f)?'NULL':'v.'+f);
 return `usage_by_key(${account},${id},
  coalesce((SELECT p.file FROM usage_partitions p WHERE p.account=${account} AND p.day=date(${time},'localtime')),''),
  coalesce((SELECT json_array(${live}) FROM codex_usage_live v WHERE v.account=${account} AND v.event_id=${id}),''))`;
}

export function createPartitions(index:Database.Database){
 index.exec(`ALTER TABLE codex_usage_records RENAME TO codex_usage_live;
  CREATE TABLE usage_partitions(account TEXT,day TEXT,file TEXT NOT NULL,PRIMARY KEY(account,day)) WITHOUT ROWID;
  CREATE VIEW codex_usage_records AS
   SELECT * FROM codex_usage_live UNION ALL
   SELECT p.account,r.* FROM usage_partitions p CROSS JOIN usage_partition_rows(p.account,p.file) r;
  CREATE VIEW usage_dated AS
   SELECT * FROM codex_usage_live WHERE day IS NOT NULL UNION ALL
   SELECT p.account,${fields.map(k=>k==='day'?'p.day':'r.'+k)} FROM usage_partitions p
     CROSS JOIN usage_partition_rows(p.account,p.file) r WHERE r.day IS NOT NULL;`);
}

// Only mutable dates enter the writer's transactional working set. A file
// whose metadata changed since publication must be verified before use.
export function retainPartition(db:Database.Database,account:string,day:string,part:{usage:string;usageStamp?:string}){
 const path=join(usageCsvDirectory(account),part.usage);
 if(usageStamp(path)!==part.usageStamp)readPart(usageCsvDirectory(account),part.usage);
 db.prepare('INSERT OR REPLACE INTO usage_partitions VALUES(?,?,?)').run(account,day,part.usage);
}

export function freezePublishedDays(db:Database.Database,account:string){
 const manifest=dailyManifest(account);
 if(!manifest||manifest.version!==3)throw Error('Missing committed account publication');
 const remove=db.prepare('DELETE FROM codex_usage_live WHERE account=? AND (day=? OR (day IS NULL AND seen_day=?))');
 const known=new Map((db.prepare('SELECT day,file FROM usage_partitions WHERE account=?').raw().all(account) as [string,string][]));
 for(const [day,part] of Object.entries(manifest.dates)){
  if(day>=manifest.day||known.get(day)===part.usage)continue;
  retainPartition(db,account,day,part);
  remove.run(account,day,day);
 }
 // Bind the restart snapshot to exactly the generation frozen above.
 return manifest;
}

export function writableRecords(db:Database.Database){
 return accountIndex(db.name)?'codex_usage_live':'codex_usage_records';
}


// Only repairs that modify existing rows need a writable copy of that day.
// New receipts can sit next to an immutable partition until publication.
export function reopenDates(db:Database.Database,account:string,dates?:Set<string>){
 if(!accountIndex(db.name))return;
 const parts=db.prepare('SELECT day,file FROM usage_partitions WHERE account=?').all(account) as {day:string;file:string}[];
 const copy=db.prepare('INSERT OR IGNORE INTO codex_usage_live SELECT ?,r.* FROM usage_partition_rows(?,?) r');
 const remove=db.prepare('DELETE FROM usage_partitions WHERE account=? AND day=?');
 for(const part of parts){
  if(dates&&!dates.has(part.day))continue;
  copy.run(account,account,part.file);
  remove.run(account,part.day);
 }
}

import {statisticsSchemas} from '../../../db/statistics-database.js';
import {getDb} from '../../../db/index.js';

export function initUsageProvenance(){
 getDb().exec(`CREATE TABLE IF NOT EXISTS codex_usage_archives(account TEXT,identity TEXT,archive TEXT PRIMARY KEY,archived_at TEXT);
 CREATE TABLE IF NOT EXISTS codex_usage_origins(account TEXT NOT NULL,thread_id TEXT NOT NULL,imported INTEGER NOT NULL,after_at TEXT,PRIMARY KEY(account,thread_id))`);
}

// Account rotation archives ledger keys. Only generated import IDs remain
// excluded across rotations, never the old account's active fork boundaries.
const imports=`(SELECT account,thread_id FROM codex_usage_origins WHERE imported=1
 UNION ALL SELECT a.account,o.thread_id FROM codex_usage_archives a
 JOIN codex_usage_origins o ON o.account=a.archive WHERE o.imported=1)`;

export function importedHistoryLookup(){
 initUsageProvenance();
 const query=getDb().prepare(`SELECT 1 FROM ${imports} WHERE account=@account AND thread_id=@id`);
 return (account:string,id:string)=>!!query.get({account,id});
}
/** Imported ancestors remain native history, but are never target consumption. */
export function recordUsageImports(account:string,ids:string[]){
 initUsageProvenance();const insert=getDb().prepare('INSERT OR IGNORE INTO codex_usage_origins VALUES(?,?,1,NULL)');getDb().transaction(()=>{for(const id of ids)insert.run(account,id);})();
}
export function recordUsageFork(account:string,id:string,after:string){
 initUsageProvenance();getDb().prepare('INSERT OR IGNORE INTO codex_usage_origins VALUES(?,?,0,?)').run(account,id,after);
}
export function usageOrigins(account:string,rotating=false){
 const rows=getDb().prepare(`SELECT thread_id,imported,after_at FROM codex_usage_origins
   WHERE account=@account AND imported=0 AND NOT @rotating
   UNION ALL SELECT thread_id,1,NULL FROM ${imports} WHERE account=@account LIMIT 20001`)
   .all({account,rotating:Number(rotating)}) as {thread_id:string;imported:number;after_at:string|null}[];
 if(rows.length>20000)throw Error('Usage origin limit exceeded');
 return Object.fromEntries(rows.map(row=>[row.thread_id,row.imported?{exclude:true}:{after:row.after_at}]));
}

// Earlier inventory passes indexed archived import files as standalone sessions.
// Write through the fact view so both the receipt template and daily rollups change.
export function repairImportedReceipts(){
 const db=getDb();
 let changed=0;
 for(const schema of statisticsSchemas(db)){
  const sources=db.prepare(`SELECT s.source FROM ${imports} o
    CROSS JOIN ${schema}.session_statistics_sources s
    ON s.agent='codex' AND s.environment=o.account AND s.native_id=o.thread_id`).pluck().all() as string[];
  const batch=db.prepare(`SELECT request_id FROM ${schema}.statistics_receipts
    WHERE source=? AND inherited IS NOT 1 AND request_id>? ORDER BY request_id LIMIT 256`);
  const mark=db.prepare(`UPDATE ${schema}.session_statistics_requests SET fact=json_set(fact,'$.inherited',json('true'))
    WHERE source=? AND request_id=?`);
  const apply=db.transaction((source:string,after:string)=>{
   const ids=batch.pluck().all(source,after) as string[];
   for(const id of ids)mark.run(source,id);
   return ids;
  });
  for(const source of sources){
   let after='';
   for(;;){
    const ids=apply(source,after);
    changed+=ids.length;
    if(ids.length<256)break;
    after=ids[ids.length-1];
   }
  }
 }
 return changed;
}

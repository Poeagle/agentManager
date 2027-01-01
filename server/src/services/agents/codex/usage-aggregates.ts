import type Database from 'better-sqlite3';
import {getDb} from '../../../db/index.js';
import {tokenFields} from '../../conversation-usage.js';

export type UsageAggregate={event_key:string;day:string;cwd:string;model:string|null;tier:string|null;tokens:string};
export const aggregateKey=(row:{day:string;cwd:string;model:string|null;tier:string|null},tokens:Record<string,number|null>)=>JSON.stringify([row.day,row.cwd,row.model,row.tier,tokenFields.map(k=>tokens[k]==null?0:1).join('')]);

/** Retained request projections are still needed for cross-Engine deduplication.
 * Reconstruct removable daily summaries from those identities only on fallback
 * or rebuild; normal report reads use the verified CSV generation. */
export function projectedUsageAggregates(account:string,from:string|null=null,before:string|null=null,db:Database.Database=getDb(),appended=false,subscription=false):UsageAggregate[]{
 const columns=tokenFields.map(k=>`CASE WHEN COUNT(${k})=COUNT(*) THEN SUM(${k}) ELSE NULL END AS ${k}`).join(',');
 const masks=tokenFields.map(k=>`${k} IS NULL`).join(',');
 // Filter on the partition's date before opening any historical file.
 const table=appended?'account_ram.codex_usage_live':db.prepare("SELECT 1 FROM pragma_table_list WHERE name='usage_dated'").get()?'usage_dated':'codex_usage_records';
 const rows=db.prepare(`SELECT day,cwd,model,tier,COUNT(*) requests,${columns} FROM ${table} WHERE day IS NOT NULL AND account=? ${subscription?"AND provider IS NOT 'native'":''} AND COALESCE(json_extract(metadata,'$._timezone'),'UTC')=COALESCE((SELECT timezone FROM codex_usage_ledger WHERE account=?),'UTC')${from?' AND day>=?':''}${before?' AND day<?':''}${appended?' AND event_id IN (SELECT event_id FROM account_ram.receipt_delta WHERE account=?)':''} GROUP BY day,cwd,model,tier,${masks}`)
  .all(account,account,...(from?[from]:[]),...(before?[before]:[]),...(appended?[account]:[])) as Array<{day:string;cwd:string;model:string|null;tier:string|null;requests:number}&Record<(typeof tokenFields)[number],number|null>>;
 return rows.map(row=>{const tokens={...Object.fromEntries(tokenFields.map(k=>[k,row[k]])),requests:row.requests};return {event_key:aggregateKey(row,tokens),day:row.day,cwd:row.cwd,model:row.model,tier:row.tier,tokens:JSON.stringify(tokens)};});
}

export function usageAggregates(account:string,from:string|null=null,before:string|null=null,subscription=false):UsageAggregate[]{
 const stored=getDb().prepare(`SELECT event_key,day,cwd,model,tier,tokens FROM codex_usage_events WHERE account=?${from?' AND day>=?':''}${before?' AND day<?':''}`)
  .all(account,...(from?[from]:[]),...(before?[before]:[])) as UsageAggregate[];
 // aggregateKey starts with the ISO date. Bound the primary-key lookup
 // before deciding whether the selected range needs receipt reconstruction.
 const prefix=(day:string)=>JSON.stringify([day]).slice(0,-1);
 const archived=new Set(getDb().prepare(`SELECT event_key FROM codex_usage_archived_aggregates
   WHERE account=?${from?' AND event_key>=?':''}${before?' AND event_key<?':''}`).pluck()
   .all(account,...(from?[prefix(from)]:[]),...(before?[prefix(before)]:[])) as string[]);
 if(subscription){
  // Aggregate-only legacy dates have no routing evidence. Replace only groups
  // whose individual receipts prove that an API binding contributed.
  const mixed=getDb().prepare(`SELECT DISTINCT day,cwd,model,tier FROM codex_usage_records
   WHERE account=? AND provider='native' AND day IS NOT NULL${from?' AND day>=?':''}${before?' AND day<?':''}`)
   .all(account,...(from?[from]:[]),...(before?[before]:[])) as UsageAggregate[];
  if(mixed.length){
   const key=(r:UsageAggregate)=>JSON.stringify([r.day,r.cwd,r.model,r.tier]);
   const affected=new Set(mixed.map(key));
   const retained=stored.filter(row=>!affected.has(key(row)));
   const known=new Set(retained.map(row=>aggregateKey(row,JSON.parse(row.tokens))));
   const projected=projectedUsageAggregates(account,from,before,getDb(),false,true);
   return [...retained,...projected.filter(row=>affected.has(key(row))||archived.has(row.event_key)&&!known.has(row.event_key))];
  }
 }
 if(!archived.size)return stored;
 const existing=new Set(stored.map(row=>aggregateKey(row,JSON.parse(row.tokens))));
 return [...stored,...projectedUsageAggregates(account,from,before).filter(row=>archived.has(row.event_key)&&!existing.has(row.event_key))];
}

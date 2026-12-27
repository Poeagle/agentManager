import {usageAggregates} from './usage-aggregates.js';
import {pruneUsageCsvDuplicates} from './usage-csv-prune.js';
import {getDb} from '../../../db/index.js';
import {publishQuotaIntervals} from './quota-ledger.js';

import {createHash} from 'node:crypto';
import {creditRateDate,usdReferenceRateDate} from './usage-credits.js';
import {advanceUsageCsv,readUsageCsv,publishUsageCsv,type UsageCsvSnapshot} from './usage-csv.js';
import {usageDay,usageTimezone} from './usage-time.js';
import {usageStoredTimezone} from './usage-time-migration.js';
import {tokenFields} from '../../conversation-usage.js';

export function markUsageCsvPending(account: string, firstDay: string): void {
 getDb().prepare(`INSERT INTO codex_usage_csv_pending(account,from_day,revision) VALUES(?,?,1)
   ON CONFLICT(account) DO UPDATE SET from_day=MIN(from_day,excluded.from_day),revision=revision+1`).run(account,firstDay);
}

export function usageCsvPending(account: string) {
 return getDb().prepare('SELECT from_day,revision FROM codex_usage_csv_pending WHERE account=?').get(account) as
  {from_day:string;revision:number} | undefined;
}

/** Project pending dates from the ledger without writing files. The same
 * projection serves readers before the collector publishes the CSV. */
export function projectUsageCsv(account:string,options:{rebuild?:boolean;fromDay?:string;timezone?:string}={}):UsageCsvSnapshot {
 const db=getDb(),timezone=options.timezone??usageTimezone(),today=usageDay(Date.now(),timezone),groups=new Map<string,any[]>();
 let prior:ReturnType<typeof readUsageCsv>=null;
 let damaged=false;
 try{prior=readUsageCsv(account);}catch{
  // An older generation is only evidence for legacy observations.
  // Its token totals can predate the newest committed requests.
  damaged=true;
  try{prior=readUsageCsv(account,true);}catch{}
 }
 const source=(db.prepare('SELECT identity FROM codex_usage_sources WHERE account=?').get(account) as {identity:string}|undefined)?.identity??null;
 const canReuse=!damaged&&prior&&(prior.source??null)===source&&prior.timezone===timezone&&prior.day<=today&&!options.rebuild;
 const from=canReuse&&prior?(options.fromDay&&options.fromDay<prior.day?options.fromDay:prior.day):null;
 const rows=db.prepare(`SELECT day,hour,at,cwd,model,tier,provider,tokens FROM codex_usage_dedup_events WHERE account=?${from?' AND day>=?':''}`)
  .iterate(account,...(from?[from]:[])) as Iterable<{day:string;hour:string|null;at:string|null;cwd:string;model:string|null;tier:string|null;provider?:string|null;tokens:string}>;
 for(const row of rows){const tokens=JSON.parse(row.tokens);if(from&&row.day<from||tokens._timezone&&tokens._timezone!==timezone)continue;const session=tokens._session??null,bucket=row.day===today?row.at:row.hour,key=JSON.stringify([row.day,bucket,row.cwd,row.model,row.tier,session,row.provider??null,tokenFields.map(k=>tokens[k]==null?0:1)]);let entry=groups.get(key);
  if(!entry){entry=[row.day,bucket,row.cwd,row.model,row.tier,Object.fromEntries(tokenFields.map(k=>[k,tokens[k]??null])),1,session,row.provider??null];groups.set(key,entry);}
  else{entry[6]++;for(const field of tokenFields)entry[5][field]=entry[5][field]==null||tokens[field]==null?null:entry[5][field]+tokens[field];}
 }
 const current:unknown[][]=[],history:unknown[][]=from?(prior?.history??[]).filter(r=>typeof r[0]==='string'&&r[0]<from):[];
 for(const entry of groups.values())(entry[0]===today?current:history).push(entry);
 // Preserve legacy daily totals when detailed projections cannot represent them.
 const aggregates=usageAggregates(account,from);
 const detailed=new Map<string,Record<string,number|null>>();
 for(const entry of groups.values()){const key=JSON.stringify([entry[0],entry[2],entry[3],entry[4]]),old=detailed.get(key);if(!old)detailed.set(key,{...entry[5],requests:entry[6]});else{old.requests=(old.requests??0)+entry[6];for(const k of tokenFields)old[k]=old[k]==null||entry[5][k]==null?null:old[k]!+entry[5][k];}}
 const fallback=new Set<string>(),aggregateTotals=new Map<string,Record<string,number|null>>();
 for(const row of aggregates){const key=JSON.stringify([row.day,row.cwd,row.model,row.tier]),tokens=JSON.parse(row.tokens),old=aggregateTotals.get(key);if(!old)aggregateTotals.set(key,{...tokens,requests:tokens.requests??1});else{old.requests=(old.requests??0)+(tokens.requests??1);for(const k of tokenFields)old[k]=old[k]==null||tokens[k]==null?null:old[k]!+tokens[k];}}
 for(const [key,value] of aggregateTotals){const detail=detailed.get(key);if(!detail||[...tokenFields,'requests'].some(k=>detail[k]!==value[k]))fallback.add(key);}

 for(const entries of [current,history])for(let i=entries.length-1;i>=0;i--)if(fallback.has(JSON.stringify([entries[i][0],entries[i][2],entries[i][3],entries[i][4]])))entries.splice(i,1);
 for(const row of aggregates)if(fallback.has(JSON.stringify([row.day,row.cwd,row.model,row.tier]))){const tokens=JSON.parse(row.tokens);(row.day===today?current:history).push([row.day,null,row.cwd,row.model,row.tier,Object.fromEntries(tokenFields.map(k=>[k,tokens[k]??null])),tokens.requests??1,null,null]);}

 const checkpoint=(db.prepare('SELECT checked_at FROM codex_usage_status WHERE account=?').get(account) as {checked_at:string|null}|undefined)?.checked_at??null;
 return {day:today,timezone,checkpoint,source,current,history,...projectQuota(account,timezone,today,source,prior,from)};
}

function projectQuota(account:string,timezone:string,today:string,source:string|null,prior:UsageCsvSnapshot|null,from:string|null){
 const db=getDb();
 // Revisit the previous local day for intervals that close after midnight.
 // One more day supplies context on both sides of its opening boundary.
 const quotaFrom=from?new Date(Date.parse(from+'T00:00:00Z')-86400000).toISOString().slice(0,10):null;
 const detailFrom=quotaFrom?new Date(Date.parse(quotaFrom+'T00:00:00Z')-86400000).toISOString().slice(0,10):null;
 // Both the CSV and the UI consume the same immutable interval shares.
 // Include an extra UTC day for offsets and pairs crossing local midnight.
 const status=db.prepare("SELECT 1 FROM sqlite_master WHERE name='codex_account_status'").get()
   ?db.prepare('SELECT identity FROM codex_account_status WHERE account=?').pluck().get(account):null;
 const hours=new Map<string,number>();
 const start=status?db.prepare('SELECT min(start) FROM codex_usage_intervals WHERE account=? AND identity=?').pluck().get(account,status) as string|null:null;
 const first=start?usageDay(Date.parse(start),timezone):null;
 if(prior?.timezone===timezone&&(prior.source??null)===source)for(const [hour,value] of prior.observed??[]){
  if(typeof hour==='string'&&typeof value==='number'&&(!first||hour.slice(0,10)<first||(quotaFrom&&hour.slice(0,10)<quotaFrom)))hours.set(hour,value);
 }
 if(status&&start){
  const rows=db.prepare(`SELECT h.value->>0 hour,sum(h.value->>1) quota
    FROM codex_usage_intervals i,json_each(i.data,'$.hours') h
    WHERE i.account=? AND i.identity=? AND i.end>=? AND i.data->>'$.reason' IS NOT 'pending' AND substr(h.value->>0,1,10)>=?
    GROUP BY hour ORDER BY hour`).iterate(account,status,detailFrom??'',quotaFrom??'') as Iterable<{hour:string;quota:number}>;
  for(const row of rows)hours.set(row.hour,row.quota);
 }
 const yesterday=new Date(Date.parse(today+'T00:00:00Z')-86400000).toISOString();
 const quota=status?db.prepare('SELECT checked_at,used,reset_at,email FROM codex_quota_samples WHERE account=? AND identity=? AND checked_at>=? ORDER BY checked_at')
    .all(account,status,yesterday) as Array<{checked_at:string;used:number;reset_at:number;email:string}>:[];
 return {quota:quota.filter(r=>usageDay(Date.parse(r.checked_at),timezone)===today).map(r=>[r.checked_at,r.used,r.reset_at,r.email]),observed:[...hours]};
}

export function exportUsageCsv(account:string,options:{rebuild?:boolean;scheduled?:boolean}={}) {
 const db=getDb();
 let pending=usageCsvPending(account);
 const timezone=pending?usageStoredTimezone(account):usageTimezone();
 publishQuotaIntervals(account,timezone,options.rebuild?'0001-01-01':pending?.from_day,firstDay=>{
  markUsageCsvPending(account,firstDay);
  pending=usageCsvPending(account);
 });
 const status=db.prepare(`SELECT checked_at,identity,started_at FROM codex_usage_status
   LEFT JOIN codex_usage_sources USING(account) LEFT JOIN codex_usage_scan_boundary USING(account)
   WHERE account=?`).get(account) as {checked_at:string;identity:string;started_at:string}|undefined;
 const samples=db.prepare("SELECT 1 FROM sqlite_master WHERE name='codex_quota_samples'").get()?
   db.prepare(`SELECT q.identity,q.checked_at,q.used,q.reset_at,q.email,
     (SELECT max(end) FROM codex_usage_intervals WHERE account=q.account AND identity=q.identity) published,
     (SELECT min(start) FROM codex_usage_intervals WHERE account=q.account AND identity=q.identity AND json_extract(data,'$.reason')='pending') pending
     FROM codex_quota_samples q JOIN codex_account_status s USING(account,identity)
     WHERE q.account=? ORDER BY q.checked_at DESC LIMIT 1`).get(account):null;
 const projection=createHash('sha256').update(JSON.stringify([status?.identity,timezone,usageDay(Date.now(),timezone),
   creditRateDate(),usdReferenceRateDate(),samples])).digest('hex');
 if(options.scheduled&&!pending&&!options.rebuild&&status?.checked_at){
  try{const day=usageDay(Date.now(),timezone);
   if(advanceUsageCsv(account,projection,status.checked_at,{day,timezone,source:status.identity??null,
    update:prior=>projectQuota(account,timezone,day,prior.source??null,prior,day)}))return;}catch{/* Rebuild a damaged generation. */}
 }
 publishUsageCsv(account,projectUsageCsv(account,{...options,rebuild:options.rebuild||pending?.from_day==='0001-01-01',fromDay:pending?.from_day,timezone}),projection);
 if (pending) getDb().prepare('DELETE FROM codex_usage_csv_pending WHERE account=? AND revision=?').run(account,pending.revision);
 pruneUsageCsvDuplicates(account);
}

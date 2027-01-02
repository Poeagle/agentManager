import {usesUsageDatabase} from './usage-storage.js';
import {freezePublishedDays} from './usage-partitions.js';
import {archiveParts,pendingSamples} from './usage-archive-data.js';
import {accountIndex} from '../../../db/account-index.js';
import {projectedUsageAggregates,usageAggregates,aggregateKey} from './usage-aggregates.js';
import {pruneUsageCsvDuplicates} from './usage-csv-prune.js';
import {getDb} from '../../../db/index.js';
import {publishQuotaIntervals,quotaSummary} from './quota-ledger.js';

import {createHash,randomUUID} from 'node:crypto';
import {creditRateDate,usdReferenceRateDate} from './usage-credits.js';
import {dailyManifest,intactParts,readUsageCsv,publishUsageCsv,type UsageCsvSnapshot,type UsagePreview,type Manifest} from './usage-csv.js';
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

type VerifiedBase={manifest:Manifest;totals?:string};
// The receipt_base row is removed by the writer on edits and deletes.
// When it still matches, only inserted receipts can affect the counters.
function projectedTotals(account:string,date:string,base?:VerifiedBase){
 const db=getDb();
 const file=base?.manifest.dates[date]?.usage;
 const saved=file&&db.prepare('SELECT totals FROM account_ram.receipt_base WHERE account=? AND day=? AND file=?')
   .pluck().get(account,date,file) as string|null;
 const totals=new Map<string,Record<string,number|null>>(saved?JSON.parse(saved):[]);
 for(const row of projectedUsageAggregates(account,date,null,db,!!saved)){
  const next=JSON.parse(row.tokens),old=totals.get(row.event_key);
  if(old)for(const key of [...tokenFields,'requests']){
   next[key]=old[key]==null||next[key]==null?null:old[key]+next[key];
  }
  totals.set(row.event_key,next);
 }
 if(base&&totals.size<=512){
  const body=JSON.stringify([...totals]);
  if(Buffer.byteLength(body)<=128*1024)base.totals=body;
 }
 return totals;
}

/** Project pending dates from the ledger without writing files. The same
 * projection serves readers before the collector publishes the CSV. */
export function projectUsageCsv(account:string,options:{rebuild?:boolean;fromDay?:string;timezone?:string;incremental?:boolean}={},base?:VerifiedBase):UsageCsvSnapshot {
 const db=getDb(),timezone=options.timezone??usageTimezone(),today=usageDay(Date.now(),timezone),groups=new Map<string,any[]>();
 let prior:ReturnType<typeof readUsageCsv>=null;
 let damaged=false;
 if(base){
  // All stamps and the manifest digest were checked by this export.
  // Only historical observed hours are needed for a same-day projection.
  const {day,source,checkpoint,dates}=base.manifest;
  const observed:unknown[][]=[];
  for(const pair of Object.values(dates))for(const [,hour,value] of pair.observed)observed.push([hour,value]);
  prior={day,source,checkpoint,timezone,observed,history:[],current:[],quota:[]};
 }else try{prior=readUsageCsv(account,false,options.incremental?new Set():undefined);}catch{
  // An older generation is only evidence for legacy observations.
  // Its token totals can predate the newest committed requests.
  damaged=true;
  try{prior=readUsageCsv(account,true);}catch{}
 }
 const source=(db.prepare('SELECT identity FROM codex_usage_sources WHERE account=?').get(account) as {identity:string}|undefined)?.identity??null;
 const canReuse=!damaged&&prior&&(prior.source??null)===source&&prior.timezone===timezone&&prior.day<=today&&!options.rebuild;
 const from=canReuse&&prior?(options.fromDay&&options.fromDay<prior.day?options.fromDay:prior.day):null;
 // A v3 publication writes receipts directly. Unless a legacy aggregate
 // disagrees, it needs no per-request UI projection to discover summary rows.
 if(options.incremental&&from===today&&accountIndex(db.name)&&
    !db.prepare('SELECT 1 FROM account_ram.codex_usage_live WHERE account=? AND day>=? AND (day>? OR at IS NULL) LIMIT 1').get(account,today,today)){
  const detail=projectedTotals(account,from,base);
  const seen=new Set<string>();
  const matches=usageAggregates(account,from).every(row=>{
    const counters=JSON.parse(row.tokens),key=aggregateKey(row,counters),actual=detail.get(key);
    if(!actual||seen.has(key))return false;
    seen.add(key);
    return (counters.requests??1)===actual.requests&&tokenFields.every(k=>(counters[k]??null)===actual[k]);
  });
  if(matches&&seen.size===detail.size){
   const checkpoint=db.prepare('SELECT checked_at FROM codex_usage_status WHERE account=?').pluck().get(account) as string|undefined;
   return {day:today,timezone,checkpoint:checkpoint??null,source,current:[],history:[],...projectQuota(account,timezone,today,source,prior,from,!!options.incremental)};
  }
 }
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
 return {day:today,timezone,checkpoint,source,current,history,...projectQuota(account,timezone,today,source,prior,from,!!options.incremental)};
}

function projectQuota(account:string,timezone:string,today:string,source:string|null,prior:UsageCsvSnapshot|null,from:string|null,archiving:boolean){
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
 // Archive exports read the original samples through archiveParts at
 // commit. A second, local-day projection is only needed by direct readers.
 if(archiving)return {quota:[],observed:[...hours]};
 const yesterday=new Date(Date.parse(today+'T00:00:00Z')-86400000).toISOString();
 const quota=status?db.prepare('SELECT checked_at,used,reset_at,email FROM codex_quota_samples WHERE account=? AND identity=? AND checked_at>=? ORDER BY checked_at')
    .all(account,status,yesterday) as Array<{checked_at:string;used:number;reset_at:number;email:string}>:[];
 return {quota:quota.filter(r=>usageDay(Date.parse(r.checked_at),timezone)===today).map(r=>[r.checked_at,r.used,r.reset_at,r.email]),observed:[...hours]};
}

// The collection worker is the sole writer. A job that can mutate this
// account must finish its prepared generation before starting the next one.
const prepared=new Map<string,()=>void>();
export function persistUsageCsv(account:string){
 const commit=prepared.get(account);
 if(!commit)return;
 prepared.delete(account);
 try{commit();}
 finally{getDb().prepare('UPDATE account_ram.report_preview SET body=NULL WHERE account=?').run(account);}
}

export function drainPreparedUsage(){
 for(const account of prepared.keys()){
  try{persistUsageCsv(account);}
  catch{console.warn('Usage archive unavailable at shutdown. Recovery will resume from the last manifest.');}
 }
}

// Undefined means there is no pending publication. Null invalidates this
// target until the next collection establishes the current source.
export function reportPreview(account:string,source:string){
 const db=getDb();
 if(!accountIndex(db.name))return;
 const entry=db.prepare('SELECT token,body FROM account_ram.report_preview WHERE account=? AND body IS NOT NULL')
  .get(account) as {token:string;body:string}|undefined;
 if(!entry)return;
 const preview=JSON.parse(entry.body) as UsagePreview;
 const base=dailyManifest(account);
 if(!base||base.digest!==preview.base)throw Error('Stale usage preview');
 if(base.source!==source||preview.snapshot.source!==source)return null;
 const {checkpoint,meter}=preview.snapshot;
 const manifest:Manifest={...base,preview,checkpoint:checkpoint??null,meter,digest:entry.token,
  liveFrom:Math.floor(Date.parse(checkpoint!)/60000)*60000};
 return manifest;
}

export function exportUsageCsv(account:string,options:{rebuild?:boolean;scheduled?:boolean;defer?:boolean}={}) {
 const db=getDb();
 const started=performance.now();
 let pending=usageCsvPending(account);
 const active=!!accountIndex(db.name);
 const staged=active?pendingSamples(db,account):undefined;
 const sql=usesUsageDatabase(db);
 const timezone=pending||active||sql?usageStoredTimezone(account):usageTimezone();
 publishQuotaIntervals(account,timezone,options.rebuild?'0001-01-01':pending?.from_day,firstDay=>{
  markUsageCsvPending(account,firstDay);
  pending=usageCsvPending(account);
 });
 if(sql){
  if(pending)db.prepare('DELETE FROM codex_usage_csv_pending WHERE account=? AND revision=?').run(account,pending.revision);
  return;
 }
 const status=db.prepare(`SELECT checked_at,identity,started_at FROM codex_usage_status
   LEFT JOIN codex_usage_sources USING(account) LEFT JOIN codex_usage_scan_boundary USING(account)
   WHERE account=?`).get(account) as {checked_at:string;identity:string;started_at:string}|undefined;
 const samples=db.prepare("SELECT 1 FROM pragma_table_list WHERE name='codex_quota_samples'").get()?
   db.prepare(`SELECT q.identity,q.checked_at,q.used,q.reset_at,q.email,
     (SELECT max(end) FROM codex_usage_intervals WHERE account=q.account AND identity=q.identity) published,
     (SELECT min(start) FROM codex_usage_intervals WHERE account=q.account AND identity=q.identity AND json_extract(data,'$.reason')='pending') pending
     FROM codex_quota_samples q JOIN codex_account_status s USING(account,identity)
     WHERE q.account=? ORDER BY q.checked_at DESC LIMIT 1`).get(account):null;
 const projection=createHash('sha256').update(JSON.stringify([status?.identity,timezone,usageDay(Date.now(),timezone),
   creditRateDate(),usdReferenceRateDate(),samples])).digest('hex');
 let prior:ReturnType<typeof dailyManifest>=null;
 try{prior=dailyManifest(account);}catch{/* Full repair from the retained ledger. */}
 const today=usageDay(Date.now(),timezone);
 const compatible=prior?.version===3&&prior.day<=today&&prior.source===(status?.identity??null)&&prior.timezone===timezone;
 let from=compatible&&!options.rebuild&&pending?.from_day!=='0001-01-01'
  ?pending&&pending.from_day<prior!.day?pending.from_day:prior!.day:null;
 if(from&&active){
  const earliest=db.prepare("SELECT min(day) FROM account_ram.changed WHERE account=? AND day<>''").pluck().get(account) as string|null;
  if(earliest&&earliest<from)from=earliest;
  if(staged?.first){
   const date=usageDay(Date.parse(staged.first),timezone);
   if(date<from)from=date;
  }
 }
 if(from){
  try{
   // A missing partition must be repaired even on an otherwise empty scan.
   if(!intactParts(account,prior!))from=null;
  }catch{from=null;}
 }
 const intervals=performance.now();
 const verified:VerifiedBase|undefined=active&&from===today&&prior?.day===today?{manifest:prior}:undefined;
 const snapshot=projectUsageCsv(account,{rebuild:!from,incremental:true,fromDay:from??undefined,timezone},verified);
 // Preserve the observation window with the same projection as the hours.
 // Never age out the only raw sample before the manifest has been committed.
 if(status?.identity&&status.checked_at&&samples){
  const meter=quotaSummary(account,timezone,status.identity,[],status.started_at,snapshot.observed,status.checked_at,active);
  if(meter.range.end)snapshot.meter=meter;
 }
 const cutoff=Date.parse(snapshot.checkpoint??'');
 const liveFrom=Number.isFinite(cutoff)&&usageDay(cutoff,timezone)===today
   ?Math.floor(cutoff/60000)*60000:undefined;
 const projected=performance.now();
 const archive=archiveParts(db,account,timezone,from,pending?.revision);
 const preparedAt=performance.now();
 // Only append-only, same-day detailed receipts can share the last
 // verified generation. Corrections and legacy summaries commit first.
 const base=prior?.dates[today];
 let token:string|undefined;
 let previewDelta:unknown[][]|undefined;
 if(options.defer&&active&&from===today&&prior?.day===today&&base?.detailed&&liveFrom!=null&&
    snapshot.current.length<=4096&&snapshot.current.every(row=>!!row[1])&&!snapshot.history.length&&prepared.size<32){
  const appended=archive.dirty.size?archive.appended?.(today,base.usage):[];
  if(appended&&appended.length<=4096){
   const parent=db.prepare('SELECT token FROM account_ram.report_preview WHERE account=? AND committed=?')
     .pluck().get(account,prior!.digest) as string|undefined;
   const body=JSON.stringify({parent,snapshot:{...snapshot,current:[],quota:[]},appended,base:prior!.digest} satisfies UsagePreview);
   if(Buffer.byteLength(body)<=1024*1024){
    token=randomUUID();
    previewDelta=appended;
    db.prepare('INSERT OR REPLACE INTO account_ram.report_preview VALUES(?,?,?,NULL)').run(account,token,body);
    prepared.set(account,commit);
    return;
   }
  }
 }
 commit();
 function commit(){
  const archived=performance.now();
  // A promoted prefix must have exactly the same order as its preview.
  // If the append was invalidated, commit a repair without authorizing reuse.
  if(token&&archive.dirty.size){
   const delta=archive.appended?.(today,base!.usage);
   if(!delta||JSON.stringify(delta)!==JSON.stringify(previewDelta)){
    token=undefined;
    if(verified)verified.totals=undefined;
   }
   else archive.appended=()=>delta;
  }
  publishUsageCsv(account,snapshot,projection,{archive,from,liveFrom});
  const written=performance.now();
  if(active){
   db.prepare('INSERT OR IGNORE INTO main.codex_csv_accounts VALUES(?)').run(account);
   staged?.commit();
  }
  if (pending) getDb().prepare('DELETE FROM codex_usage_csv_pending WHERE account=? AND revision=?').run(account,pending.revision);
  pruneUsageCsvDuplicates(account,snapshot.day);
  if(active)db.transaction(()=>{
   const manifest=freezePublishedDays(db,account);
   if(token)db.prepare('UPDATE account_ram.report_preview SET body=NULL,committed=? WHERE account=? AND token=?')
     .run(manifest.digest,account,token);
   const part=manifest.dates[today];
   db.prepare('DELETE FROM account_ram.receipt_delta WHERE account=?').run(account);
   db.prepare('DELETE FROM account_ram.receipt_base WHERE account=?').run(account);
   if(part?.detailed)db.prepare('INSERT INTO account_ram.receipt_base VALUES(?,?,?,?)').run(account,today,part.usage,verified?.totals??null);
   db.prepare('DELETE FROM account_ram.changed WHERE account=?').run(account);
  })();
  const done=performance.now();
  if(options.scheduled&&done-started>=100)console.info('Usage archive timings (ms)',JSON.stringify({
   intervals:Math.round(intervals-started),projection:Math.round(projected-intervals),
   archive:Math.round(preparedAt-projected),deferred:Math.round(archived-preparedAt),write:Math.round(written-archived),finish:Math.round(done-written),
  }));
 }
}


// Both sides of the watermark use the same deduplicated receipt identity.
// The open minute is read only by background builders, never by a route.
// A scanned file can be ahead of the collector clock. Keep those receipts in
// the live view until the watermark advances. CSV recovery includes both sides.
export function liveMinuteRows(account:string,date:string,timezone:string,start:number){

 const detailed=getDb().prepare(`SELECT event_key,hour,at,cwd,model,tier,provider,tokens
  FROM codex_usage_dedup_events WHERE account=? AND day=? AND at IS NOT NULL AND julianday(at)>=julianday(?)`);
  const rows:unknown[][]=[];
  for(const row of detailed.iterate(account,date,new Date(start).toISOString()) as Iterable<{event_key:string;hour:string|null;at:string|null;cwd:string;model:string|null;tier:string|null;provider:string|null;tokens:string}>){
   const tokens=JSON.parse(row.tokens);
   if(tokens._timezone&&tokens._timezone!==timezone)continue;
   const time=Date.parse(row.at??'');
   const minute=Number.isFinite(time)?new Date(Math.floor(time/60000)*60000).toISOString():null;
   rows.push([date,minute,row.cwd,row.model,row.tier,Object.fromEntries(tokenFields.map(k=>[k,tokens[k]??null])),
    1,tokens._session??null,row.provider,row.hour,row.at,row.event_key]);
  }
  return rows;
}

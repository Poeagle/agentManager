import {config} from '../../../config.js';
import {usageAggregates} from './usage-aggregates.js';
import {usageCsvDirectory} from './usage-csv.js';
import {getDb} from '../../../db/index.js';
import {assertUsageRebuildPreserves} from './usage-rule-guard.js';
// Increment when persisted interpretation of native usage records changes.
export const USAGE_RULE_VERSION=6;
import {quotaSamples,initAccountStatus,collectAccountStatus,stopAccountStatus} from './account-status.js';
import {allocateQuota} from './quota-allocation.js';
import {quotaHours} from './quota-periods.js';
import {exportUsageCsv,markUsageCsvPending,projectUsageCsv,usageCsvPending} from './usage-csv-export.js';
import {readUsageCsv,csvUsageBreakdown,csvHourlyEvents,type UsageCsvSnapshot} from './usage-csv.js';
import {allCodexEnvironments,environmentConnection,getCodexEnvironment} from './environments.js';
import {localHome} from './account-files.js';
import {accountCommandInput,localCommandInput} from './account-transport.js';
import {USAGE_EVENT_LIMIT,USAGE_SCAN} from './usage-scanner.js';
import {resolveTargetUsage} from './usage-target.js';
import {tokenFields} from '../../conversation-usage.js';
import {creditRateDate,usdReferenceRateDate,estimateUsageCredits,estimateUsageBreakdown,estimateUsageUsd,estimateUsageUsdBreakdown} from './usage-credits.js';
import {apiTariffAt,estimatePublicApiCost,pricingSnapshot,publicApiModel,type PricingBand,type PublicApiCatalog} from '../model-pricing.js';
import {createHash} from 'node:crypto';
import {deepseekCatalogModel,deepseekDay,deepseekOrigin,estimateDeepseekBreakdown} from '../deepseek-pricing.js';
import {codexApiEstimate,codexApiPricing} from './statistics-cost.js';
import type {TokenCostBreakdown} from '../types.js';
import {initUsageProvenance,usageOrigins} from './usage-provenance.js';
import {realpathSync} from 'fs';
import {resolve,join} from 'path';
import {homedir,userInfo} from 'os';
import {readAgentManagement} from '../management-store.js';
import {externalProviderCodexHome} from './management.js';
import {cachedEngineBalance} from './engine-balance.js';
import {usageTimezone,usageDay} from './usage-time.js';
import {initUsageTimeStorage,usageStoredTimezone,retainUnassignedUsage,unassignedUsage,type MatchedUsage} from './usage-time-migration.js';
let timer:ReturnType<typeof setTimeout>|undefined;
let stopped=true;
const pending=new Map<string,Promise<void>>();
const hourlyPending=new Map<string,Promise<void>>();
const controllers=new Map<string,AbortController>();
const databaseStorage=()=>({kind:'database' as const,path:config.dbPath});
const csvStorage=(id:string)=>({kind:'csv' as const,path:usageCsvDirectory(id)});
function safeUsageCsv(id:string){try{return readUsageCsv(id);}catch{try{return readUsageCsv(id,true);}catch{return null;}}}
function pendingUsageProjection(id:string):UsageCsvSnapshot|null|undefined {
 const pending=usageCsvPending(id);
 if(!pending)return undefined;
 try{return projectUsageCsv(id,{fromDay:pending.from_day,timezone:usageStoredTimezone(id)});}catch{return null;}
}
function usageHome(e:ReturnType<typeof getCodexEnvironment>){if(e.kind!=='provider')return localHome(e);const provider=readAgentManagement('codex').providers.find(p=>p.id===e.provider);return provider?externalProviderCodexHome(provider):'';}
/** Resolve aliases only for report grouping. Raw event paths and fingerprints
 * remain unchanged so normalization cannot merge distinct request identities. */
function usageDirectoryPresenter(){
 const resolved=new Map<string,string>();
 const canonical=(path:string)=>{if(resolved.has(path))return resolved.get(path)!;let value=path;if(path.startsWith('/'))try{value=realpathSync(path);}catch{}resolved.set(path,value);return value;};
 const projects=(getDb().prepare('SELECT name,path FROM projects').all() as {name:string;path:string}[]).map(project=>({...project,canonical:canonical(project.path)})).sort((a,b)=>b.canonical.length-a.canonical.length);
 return (path:string)=>{const value=canonical(path),project=projects.find(project=>value===project.canonical||value.startsWith(project.canonical.replace(/\/$/,'')+'/'));return {cwd:project&&value===project.canonical?project.path:value,project_name:project?.name??(value.split('/').filter(Boolean).pop()||'未归属')};};
}
/** Source locations only; never return account credentials or source identities. */
export function accountUsageSources(id:string){
 const environment=getCodexEnvironment(id);
 const home=environment.kind==='account'?(environment.connection?.codexHome||'~/.codex'):usageHome(environment);
 return {environment:environment.name,history:home?[`${home.replace(/\/$/,'')}/sessions`,`${home.replace(/\/$/,'')}/archived_sessions`]:[],cache:usageCsvDirectory(id)};
}
const balanceGroup=(id:string)=>{try{return cachedEngineBalance(id).groupKey??null;}catch{return null;}};
export const usageIdentity=(e:ReturnType<typeof getCodexEnvironment>)=>JSON.stringify(e.kind==='account'?[e.connection?.username,e.connection?.codexHome]:e.kind==='provider'?[e.kind,usageHome(e),balanceGroup(e.id)]:[e.kind,usageHome(e)]);
function providerHistoryIsShared(id:string,home:string):boolean {
 const canonical=(path:string)=>{try{return realpathSync(path);}catch{return resolve(path);}};
 const target=canonical(home);
 const group=balanceGroup(id);
 return allCodexEnvironments().some(e=>e.id!==id&&e.enabled&&e.kind!=='account'&&!!usageHome(e)&&canonical(usageHome(e))===target&&(!group||balanceGroup(e.id)!==group));
}
export function initAccountUsage(){initUsageProvenance();getDb().exec(`
 DROP TABLE IF EXISTS codex_usage_cursors;
 CREATE TABLE IF NOT EXISTS codex_usage_snapshots(account TEXT PRIMARY KEY,initialized INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS codex_usage_archived_aggregates(account TEXT NOT NULL,event_key TEXT NOT NULL,PRIMARY KEY(account,event_key));
 CREATE TABLE IF NOT EXISTS codex_usage_events(account TEXT NOT NULL,event_key TEXT NOT NULL,day TEXT NOT NULL,cwd TEXT NOT NULL,model TEXT,tier TEXT,tokens TEXT NOT NULL,PRIMARY KEY(account,event_key));
 CREATE INDEX IF NOT EXISTS codex_usage_days ON codex_usage_events(account,day);
 CREATE TABLE IF NOT EXISTS codex_usage_status(account TEXT PRIMARY KEY,checked_at TEXT,error TEXT,partial INTEGER NOT NULL DEFAULT 1);
 CREATE TABLE IF NOT EXISTS codex_usage_rule_versions(account TEXT PRIMARY KEY,version INTEGER NOT NULL,state TEXT NOT NULL,retry_at TEXT);
 CREATE TABLE IF NOT EXISTS codex_usage_scan_boundary(account TEXT PRIMARY KEY,started_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS codex_usage_sources(account TEXT PRIMARY KEY,identity TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS codex_usage_progress(account TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS codex_usage_event_ids(account TEXT NOT NULL,event_id BLOB NOT NULL,day TEXT NOT NULL,PRIMARY KEY(account,event_id));
 CREATE INDEX IF NOT EXISTS codex_usage_event_id_days ON codex_usage_event_ids(account,day);
 CREATE TABLE IF NOT EXISTS codex_usage_ledger(account TEXT PRIMARY KEY,baseline_at TEXT,last_day TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS codex_usage_dedup_events(account TEXT NOT NULL,event_key TEXT NOT NULL,day TEXT NOT NULL,cwd TEXT NOT NULL,model TEXT,tier TEXT,provider TEXT,tokens TEXT NOT NULL,PRIMARY KEY(account,event_key));
 CREATE TABLE IF NOT EXISTS codex_usage_dedup_status(account TEXT PRIMARY KEY,ready INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS codex_usage_file_checkpoints(account TEXT NOT NULL,file_id TEXT NOT NULL,checkpoint TEXT NOT NULL,PRIMARY KEY(account,file_id));
 CREATE INDEX IF NOT EXISTS codex_usage_target_checkpoints ON codex_usage_file_checkpoints(account,lower(json_extract(checkpoint,'$.settings[8]'))) WHERE json_valid(checkpoint);
 CREATE TABLE IF NOT EXISTS codex_usage_csv_pending(account TEXT PRIMARY KEY,from_day TEXT NOT NULL,revision INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS codex_usage_detail_days ON codex_usage_dedup_events(account,day);
`);
 initUsageTimeStorage();
 const db=getDb();
 if(!(db.prepare('PRAGMA table_info(codex_usage_rule_versions)').all() as {name:string}[]).some(column=>column.name==='reason'))db.exec('ALTER TABLE codex_usage_rule_versions ADD COLUMN reason TEXT');
 if(!(db.prepare('PRAGMA table_info(codex_usage_dedup_events)').all() as {name:string}[]).some(column=>column.name==='hour'))db.exec('ALTER TABLE codex_usage_dedup_events ADD COLUMN hour TEXT');
 if(!(db.prepare('PRAGMA table_info(codex_usage_dedup_events)').all() as {name:string}[]).some(column=>column.name==='at'))db.exec('ALTER TABLE codex_usage_dedup_events ADD COLUMN at TEXT');
 if(!(db.prepare('PRAGMA table_info(codex_usage_dedup_status)').all() as {name:string}[]).some(column=>column.name==='hour_backfilled'))db.exec('ALTER TABLE codex_usage_dedup_status ADD COLUMN hour_backfilled INTEGER NOT NULL DEFAULT 0');
}
export async function collectAccountUsage(id:string,options:{rebuild?:boolean;preserveExisting?:boolean;nativeId?:string}={}):Promise<void>{
 if(!options.rebuild&&!options.nativeId&&pending.has(id))return pending.get(id)!;
 while(pending.has(id))await pending.get(id)!.catch(()=>{});
 if(options.rebuild&&hourlyPending.has(id)){controllers.get('hourly:'+id)?.abort();await hourlyPending.get(id);}
 const task=(async()=>{
  const db=getDb(),e=getCodexEnvironment(id);if(!e.enabled&&!options.rebuild&&!options.nativeId)return;
  const identity=usageIdentity(e);
  let source=db.prepare('SELECT identity FROM codex_usage_sources WHERE account=?').get(id) as {identity:string}|undefined;
  if(source&&e.kind==='provider'){
   try{const old=JSON.parse(source.identity),current=JSON.parse(identity);if(Array.isArray(old[2])&&old[0]===current[0]&&old[1]===current[1]&&old[2].some((r:unknown)=>Array.isArray(r)&&r[0]===id&&r[1]===current[1]&&r[2]===current[2])){db.prepare('UPDATE codex_usage_sources SET identity=? WHERE account=?').run(identity,id);source={identity};}}catch{/* An incompatible source requires a fresh baseline. */}
  }
  if(!options.rebuild&&source?.identity!==identity){
   if(source&&options.nativeId)throw Error('账号历史来源已变化，原始历史已保留');
   db.transaction(()=>{
    for(const table of ['codex_usage_snapshots','codex_usage_archived_aggregates','codex_usage_events','codex_usage_status','codex_usage_scan_boundary','codex_usage_progress','codex_usage_event_ids','codex_usage_ledger','codex_usage_dedup_events','codex_usage_dedup_status','codex_usage_unassigned','codex_usage_file_checkpoints'])db.prepare(`DELETE FROM ${table} WHERE account=?`).run(id);
    if(source)db.prepare('DELETE FROM codex_usage_origins WHERE account=?').run(id);
    db.prepare('INSERT OR REPLACE INTO codex_usage_sources VALUES(?,?)').run(id,identity);
   })();
  }
  const initialized=!options.rebuild&&!!db.prepare('SELECT initialized FROM codex_usage_snapshots WHERE account=? AND initialized=1').get(id);
  const dedupStatus=options.rebuild?undefined:db.prepare('SELECT ready FROM codex_usage_dedup_status WHERE account=?').get(id) as {ready:number}|undefined;
  const previousTimezone=usageStoredTimezone(id);
  // A targeted flush reads only one history file. An account-wide timezone
  // migration needs a full scan to preserve the previously assigned rows.
  const timezone=options.nativeId?previousTimezone:usageTimezone();
  const rebin=initialized&&previousTimezone!==timezone;
  const day=usageDay(Date.now(),timezone),previousDay=new Date(Date.parse(day+'T00:00:00Z')-86400000).toISOString().slice(0,10);
  const previousLedger=db.prepare('SELECT last_day FROM codex_usage_ledger WHERE account=?').get(id) as {last_day:string}|undefined;
  const missedDays=!!previousLedger&&previousLedger.last_day<previousDay;
  const recoveryFrom=initialized&&dedupStatus?.ready===1&&!rebin&&missedDays?previousLedger!.last_day:null;
  const mode=options.nativeId?'full':recoveryFrom?'catchup':initialized&&dedupStatus?.ready===1&&!rebin?'daily':'full';
  const targeted=!!options.nativeId&&!options.rebuild&&!options.preserveExisting;
  const controller=new AbortController();controllers.set(id,controller);
  try{
   const home=e.kind==='account'?e.connection?.codexHome:usageHome(e);
   if(e.kind==='provider'&&(!home||providerHistoryIsShared(id,home)))throw Error('历史目录无法独立归属');
   const ledger=options.rebuild?undefined:db.prepare('SELECT baseline_at,last_day FROM codex_usage_ledger WHERE account=?').get(id) as {baseline_at:string|null;last_day:string}|undefined;
   const prior=db.prepare('SELECT checked_at,error,partial FROM codex_usage_status WHERE account=?').get(id) as {checked_at:string|null;error:string|null;partial:number}|undefined;
   const baseline=ledger?.baseline_at??(!ledger&&initialized?prior?.checked_at:null)??null;
   if(initialized&&!ledger&&(!baseline||!Number.isFinite(Date.parse(baseline))))throw Error('Legacy usage baseline unavailable');
   const yesterday=new Date(Date.parse(day+'T00:00:00Z')-86400000).toISOString().slice(0,10);
   const lastDay=ledger?.last_day??prior?.checked_at?.slice(0,10);
   const days=mode==='daily'&&lastDay&&lastDay<day?[yesterday,day]:[day];
   const incremental=!options.rebuild&&!rebin&&!options.nativeId&&(!initialized||dedupStatus?.ready===1);
   const checkpointRows=incremental?db.prepare('SELECT file_id,checkpoint FROM codex_usage_file_checkpoints WHERE account=? LIMIT 20000').all(id) as Array<{file_id:string;checkpoint:string}>:[];
   const checkpoints=incremental?Object.fromEntries(checkpointRows.map(row=>[row.file_id,JSON.parse(row.checkpoint)])):undefined;
   const knownEvents=()=>{
    const known=options.rebuild&&!options.preserveExisting?[]:db.prepare('SELECT event_id FROM codex_usage_event_ids WHERE account=? AND (? OR timezone!=? OR day>=? AND day<=?) LIMIT 2000001').all(id,rebin||mode==='full'||incremental?1:0,timezone,recoveryFrom??days[0],day) as {event_id:Buffer}[];
    if(known.length>2000000)throw Error('Usage identity limit exceeded');
    return Buffer.concat(known.map(row=>row.event_id)).toString('base64');
   };
   const targetCheckpoints=targeted?db.prepare(`SELECT file_id,checkpoint FROM codex_usage_file_checkpoints WHERE account=?
     AND json_valid(checkpoint) AND lower(json_extract(checkpoint,'$.settings[8]'))=lower(?) LIMIT 20000`)
     .all(id,options.nativeId) as {file_id:string;checkpoint:string}[]:[];
   const input={home,mode,day,days,since_day:recoveryFrom,timezone,previous_timezone:previousTimezone,
    rebin,baseline_at:baseline,checkpoint_version:USAGE_RULE_VERSION,
    origins:usageOrigins(id),includeEvents:true,rebuildEvents:initialized&&dedupStatus?.ready!==1&&!options.nativeId,
    native_id:options.nativeId,checkpoints,reconcile:!!options.preserveExisting,save_checkpoints:!options.nativeId};
   const commandOptions={timeoutMs:mode!=='daily'?300000:120000,maxOutputBytes:256*1024*1024,signal:controller.signal};
   const scanStartedAt=new Date().toISOString();
   const scan=async (parameters:Record<string,unknown>)=>{
    const payload=JSON.stringify({...input,...parameters});
    return JSON.parse(await (e.kind==='account'?accountCommandInput(environmentConnection(e),USAGE_SCAN,payload,commandOptions):localCommandInput(USAGE_SCAN,payload,commandOptions)));
   };
   let result;
   if(targeted){
    result=await scan({target_candidates:true,target_checkpoints:Object.fromEntries(targetCheckpoints.map(row=>[row.file_id,JSON.parse(row.checkpoint)]))});
    if(result.candidates_truncated)result=await scan({known_events:knownEvents()});
    else {
     if(!Array.isArray(result.candidates)||result.candidates.length>USAGE_EVENT_LIMIT)throw Error('Target usage candidates unavailable');
     const resolved=resolveTargetUsage(db,id,result.candidates);
     result=resolved?{...result,...resolved}:await scan({known_events:knownEvents()});
    }
   }else result=await scan({known_events:knownEvents()});
   if(!Array.isArray(result.rows)||result.rows.length>50000||result.mode!==mode||result.day!==day)throw Error('Invalid usage response');
   const inWindow=(date:string)=>incremental||mode==='full'||(mode==='daily'?days.includes(date):date>=recoveryFrom!&&date<=day);
   const requestsPerDay=new Map<string,number>();
   for(const row of result.rows){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(row.day)||!inWindow(row.day)||typeof row.cwd!=='string'||row.cwd.length>4096||!Number.isSafeInteger(row.requests)||row.requests<1||!row.tokens||tokenFields.some(k=>row.tokens[k]!==null&&(!Number.isFinite(row.tokens[k])||row.tokens[k]<0)))throw Error('Invalid usage row');
    requestsPerDay.set(row.day,(requestsPerDay.get(row.day)??0)+row.requests);
   }
   if(!result.event_keys||typeof result.event_keys!=='object'||Array.isArray(result.event_keys))throw Error('Usage identities unavailable');
   const events:Array<{day:string;keys:Buffer}>=[];let count=0;
   for(const [eventDay,encoded]of Object.entries(result.event_keys)){
    if(!/^\d{4}-\d{2}-\d{2}$/.test(eventDay)||!inWindow(eventDay)||typeof encoded!=='string')throw Error('Invalid usage identities');
    const keys=Buffer.from(encoded,'base64');
    if(keys.length%32||keys.toString('base64')!==encoded)throw Error('Invalid usage identities');
    count+=keys.length/32;if(count>2000000)throw Error('Usage identity limit exceeded');
    if((requestsPerDay.get(eventDay)??0)!==keys.length/32)throw Error('Usage identity count mismatch');
    events.push({day:eventDay,keys});
   }
   if(result.rows.reduce((n:number,r:any)=>n+r.requests,0)!==count)throw Error('Usage identity count mismatch');
   if(rebin&&(!Array.isArray(result.matched_rows)||result.matched_rows.length>50000||result.matched_rows.some((r:MatchedUsage)=>typeof r.legacy!=='boolean'||!/^\d{4}-\d{2}-\d{2}$/.test(r.day)||typeof r.cwd!=='string'||r.cwd.length>4096||!Number.isSafeInteger(r.requests)||r.requests<1||!r.tokens||tokenFields.some(k=>r.tokens[k]!==null&&(!Number.isFinite(r.tokens[k])||r.tokens[k]!<0)))))throw Error('Invalid timezone reconciliation');
   if(!Array.isArray(result.events)||result.events.length>USAGE_EVENT_LIMIT||result.events.some((event:any)=>!/^\w{64}$/.test(event.key)||event.legacy_key!=null&&!/^[a-f0-9]{64}$/.test(event.legacy_key)||!/^\d{4}-\d{2}-\d{2}$/.test(event.day)||event.at!=null&&(typeof event.at!=='string'||!Number.isFinite(Date.parse(event.at)))||event.hour!=null&&(!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):00:00(?:Z|[+-]\d{2}:\d{2})$/.test(event.hour)||!event.hour.startsWith(event.day))||!inWindow(event.day)||typeof event.cwd!=='string'||event.cwd.length>4096||[event.provider,event.model,event.tier].some(v=>v!=null&&(typeof v!=='string'||v.length>120))||!event.tokens||tokenFields.some(k=>event.tokens[k]!==null&&(!Number.isFinite(event.tokens[k])||event.tokens[k]<0))))throw Error('Invalid deduplication response');
   if(options.preserveExisting&&(result.events_truncated||result.events.length!==count||result.events.some((event:any)=>!event.hour)||previousTimezone!==timezone))throw Error('历史重读不完整');
   if(options.rebuild&&(result.events_truncated||result.events.length!==count||result.events.some((event:any)=>!event.hour)||(result.errors&&count===0)))throw Error('Rebuild incomplete');
   const nextCheckpoints=Object.entries(result.checkpoints??{});
   if(nextCheckpoints.length>20000||nextCheckpoints.some(([key,value])=>!/^[a-f0-9]{64}$/.test(key)||!value||typeof value!=='object'||JSON.stringify(value).length>8192))throw Error('Invalid usage checkpoints');
   const current=getCodexEnvironment(id);if((!current.enabled&&!options.rebuild&&!options.nativeId)||usageIdentity(current)!==identity){if(options.rebuild||options.nativeId)throw Error('Environment changed');return;}
   db.transaction(()=>{
    if(options.preserveExisting)assertUsageRebuildPreserves(db,id,result.events,USAGE_EVENT_LIMIT);
    if(options.rebuild){
     for(const table of ['codex_usage_snapshots','codex_usage_archived_aggregates','codex_usage_events','codex_usage_status','codex_usage_scan_boundary','codex_usage_progress','codex_usage_event_ids','codex_usage_ledger','codex_usage_dedup_events','codex_usage_dedup_status','codex_usage_unassigned','codex_usage_file_checkpoints'])db.prepare(`DELETE FROM ${table} WHERE account=?`).run(id);
     db.prepare('INSERT OR REPLACE INTO codex_usage_sources VALUES(?,?)').run(id,identity);
    }
    // Request identities and aggregates commit together. Missing/truncated files
    // never retract recorded consumption; repeated/forked records cannot add it.
    if(rebin){retainUnassignedUsage(id,previousTimezone,result.matched_rows);db.prepare('DELETE FROM codex_usage_archived_aggregates WHERE account=?').run(id);db.prepare('DELETE FROM codex_usage_events WHERE account=?').run(id);}
    const record=db.prepare(rebin?'INSERT INTO codex_usage_event_ids(account,event_id,day,timezone) VALUES(?,?,?,?) ON CONFLICT(account,event_id) DO UPDATE SET day=excluded.day,timezone=excluded.timezone':'INSERT INTO codex_usage_event_ids(account,event_id,day,timezone) VALUES(?,?,?,?)');
    for(const event of events)for(let i=0;i<event.keys.length;i+=32)record.run(id,event.keys.subarray(i,i+32),event.day,timezone);
    const lookup=db.prepare('SELECT tokens FROM codex_usage_events WHERE account=? AND event_key=?');
    const insert=db.prepare('INSERT OR REPLACE INTO codex_usage_events VALUES(?,?,?,?,?,?,?)');
    const archived=new Map<string,Map<string,{tokens:string}>>();
    for(const row of result.rows){
     const key=JSON.stringify([row.day,row.cwd,row.model,row.tier,tokenFields.map(k=>row.tokens[k]===null?0:1).join('')]);
     let previous=lookup.get(id,key) as {tokens:string}|undefined;
     if(!previous&&row.day<previousDay&&!options.rebuild&&!rebin){
      let onDay=archived.get(row.day);
      if(!onDay){const nextDay=new Date(Date.parse(row.day+'T00:00:00Z')+86400000).toISOString().slice(0,10);onDay=new Map(usageAggregates(id,row.day,nextDay).map(entry=>[entry.event_key,entry]));archived.set(row.day,onDay);}
      previous=onDay.get(key);
     }
     const old=previous?JSON.parse(previous.tokens):null;
     const tokens=old?Object.fromEntries(tokenFields.map(k=>[k,old[k]==null||row.tokens[k]===null?null:old[k]+row.tokens[k]])):row.tokens;
     insert.run(id,key,row.day,row.cwd,row.model||null,row.tier||null,JSON.stringify({...tokens,requests:row.requests+(old?.requests??0)}));
    }
    const eventInsert=db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tier,provider,tokens,hour,at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account,event_key) DO UPDATE SET day=excluded.day,cwd=excluded.cwd,model=excluded.model,tier=excluded.tier,provider=excluded.provider,tokens=excluded.tokens,hour=COALESCE(excluded.hour,hour),at=COALESCE(excluded.at,at)');
    for(const event of result.events)eventInsert.run(id,event.key,event.day,event.cwd,event.model||null,event.tier||null,event.provider||null,JSON.stringify({
      ...event.tokens,_timezone:timezone,...event.legacy_key?{_legacy_key:event.legacy_key}:{},
      ...typeof event.request_key==='string'&&/^[a-f0-9]{64}$/.test(event.request_key)?{_request_key:event.request_key}:{},
      _session:typeof event.session==='string'?event.session.slice(0,200):null,
    }),event.hour||null,event.at||null);
    if(!result.events_truncated&&nextCheckpoints.length){
     const save=db.prepare('INSERT OR REPLACE INTO codex_usage_file_checkpoints VALUES(?,?,?)');
     for(const [key,value] of nextCheckpoints)save.run(id,key,JSON.stringify(value));
    }
    if(options.nativeId){
     const addedDays=events.filter(event=>event.keys.length>0).map(event=>event.day).sort();
     if(addedDays.length)markUsageCsvPending(id,addedDays[0]);
     return;
    }
    db.prepare('INSERT INTO codex_usage_dedup_status(account,ready) VALUES(?,?) ON CONFLICT(account) DO UPDATE SET ready=excluded.ready').run(id,!result.events_truncated&&(mode==='full'||dedupStatus?.ready===1)?1:0);
    if(options.rebuild)db.prepare('UPDATE codex_usage_dedup_status SET hour_backfilled=1 WHERE account=?').run(id);
    db.prepare('INSERT INTO codex_usage_ledger(account,baseline_at,last_day,timezone) VALUES(?,?,?,?) ON CONFLICT(account) DO UPDATE SET last_day=excluded.last_day,timezone=excluded.timezone').run(id,baseline,previousLedger&&(result.partial||result.errors||result.events_truncated)?previousLedger.last_day:day,timezone);
    db.prepare('INSERT OR REPLACE INTO codex_usage_snapshots VALUES(?,1)').run(id);
    if(options.rebuild||!initialized)db.prepare("INSERT OR REPLACE INTO codex_usage_rule_versions(account,version,state,retry_at,reason) VALUES(?,?,?,?,NULL)").run(id,USAGE_RULE_VERSION,options.preserveExisting&&result.partial?'ready_partial':'ready',options.preserveExisting&&result.partial?new Date(Date.now()+86400000).toISOString():null);
    const ruleState=db.prepare('SELECT state FROM codex_usage_rule_versions WHERE account=?').get(id) as {state:string}|undefined;
    const historicalIncomplete=mode==='daily'&&prior?.error==='部分记录不可读取或缺少统计字段'&&ruleState?.state!=='ready_partial';
    db.prepare('INSERT OR REPLACE INTO codex_usage_status VALUES(?,?,?,?)').run(id,new Date().toISOString(),result.errors||historicalIncomplete?'部分记录不可读取或缺少统计字段':null,result.partial||result.errors||historicalIncomplete?1:0);
    db.prepare('INSERT OR REPLACE INTO codex_usage_scan_boundary VALUES(?,?)').run(id,scanStartedAt);
    if(result.progress)db.prepare('INSERT OR REPLACE INTO codex_usage_progress VALUES(?,?)').run(id,JSON.stringify(result.progress));
   })();
   if(!options.nativeId)exportUsageCsv(id,{rebuild:!!options.rebuild||rebin||missedDays||mode==='full'});
   if(options.nativeId&&(result.errors||result.partial||result.events_truncated))throw Error('最后的账号用量不完整，原始历史已保留');
  }catch(error){const message=error instanceof Error&&error.message==='历史目录无法独立归属'?'历史目录与其他 Engine 共用或无法确认，未统计以避免重复':'采集失败，保留上次成功数据';if(options.preserveExisting){const reasons=new Set(['历史重读不完整','历史记录存在未归属数据','历史请求身份不完整','重读请求身份重复','部分历史请求无法从原始文件中找到','历史请求的归属或 Token 与缓存不一致','历史计数不可验证','历史计数超限','历史请求身份缺失','历史聚合无法核对']);const reason=error instanceof Error&&reasons.has(error.message)?error.message:'无法完整扫描或验证原始历史';throw Object.assign(Error(reason),{statusCode:409});}if(options.nativeId)throw Error('最后的账号用量无法完整核对，原始历史已保留');if(options.rebuild)throw Object.assign(Error(message),{statusCode:409});db.prepare('INSERT INTO codex_usage_status(account,error,partial) VALUES(?,?,1) ON CONFLICT(account) DO UPDATE SET error=excluded.error,partial=1').run(id,message);}
  finally{controllers.delete(id);}
 })();pending.set(id,task);try{await task;}finally{pending.delete(id);}
}
function allocatedQuota(id:string,range?:{start:string|null;end:string|null;gaps?:number},periods?:Array<{hour:string;quota:number}>,timezone=usageStoredTimezone(id),projection?:UsageCsvSnapshot|null){
 const db=getDb(),samples=quotaSamples(id);
 const readSnapshot=()=>projection===undefined?safeUsageCsv(id):projection;
 const restoreArchive=()=>{const saved=periods?readSnapshot():null;if(saved?.timezone===timezone)periods?.push(...(saved.observed??[]).map(([hour,quota])=>({hour:hour as string,quota:quota as number})));return new Map<string,number>();};
 if(samples.length<2)return restoreArchive();
 const status=db.prepare('SELECT checked_at,partial FROM codex_usage_status WHERE account=?').get(id) as {checked_at:string|null;partial:number}|undefined;
 const ready=db.prepare('SELECT ready FROM codex_usage_dedup_status WHERE account=?').get(id) as {ready:number}|undefined;
 // Keep observed allocations visible when unrelated history is incomplete.
 // The public usage response remains partial so callers can signal that the
 // allocation weights may be incomplete; individual intervals still require
 // matching samples, known credits and a completed subsequent scan.
 if(!ready?.ready||!status)return restoreArchive();
 const events=db.prepare('SELECT at,day,hour,cwd,model,tier,tokens FROM codex_usage_dedup_events WHERE account=? AND at IS NOT NULL AND julianday(at)>julianday(?) AND julianday(at)<=julianday(?) ORDER BY at LIMIT ?').all(id,samples[0].checked_at,samples[samples.length-1].checked_at,USAGE_EVENT_LIMIT+1) as Array<{at:string;day:string;hour:string|null;cwd:string;model:string|null;tier:string|null;tokens:string}>;
 if(events.length>USAGE_EVENT_LIMIT)return restoreArchive();
 const boundary=db.prepare('SELECT started_at FROM codex_usage_scan_boundary WHERE account=?').get(id) as {started_at:string}|undefined;
 if(periods){const observed=quotaHours(samples,events,boundary?.started_at??null,timezone);const saved=readSnapshot();periods.push(...(saved?.observed?.length&&saved.checkpoint===status.checked_at?saved.observed.map(([hour,quota])=>({hour:hour as string,quota:quota as number})):observed.hours));if(range)Object.assign(range,observed.range,{gaps:observed.gaps});return new Map<string,number>();}
 const hourly=allocateQuota(samples,events,boundary?.started_at??null,(start,end)=>{if(range&&!periods){range.start??=start;range.end=end;}}),result=new Map(hourly);
 for(const [key,value] of hourly){const [day,,cwd,model]=JSON.parse(key);const daily=JSON.stringify([day,null,cwd,model]);result.set(daily,(result.get(daily)??0)+value);}
 return result;
}
function quotaByModel(allocation:Map<string,number>,day:string,cwd:string,model:string|null,hour?:string|null){
 return allocation.get(JSON.stringify([day,hour??null,cwd,model]))??null;
}
function addBreakdown(a:TokenCostBreakdown|undefined,b:TokenCostBreakdown):TokenCostBreakdown{
 return a?{input:a.input+b.input,cache:a.cache+b.cache,output:a.output+b.output,reasoning:a.reasoning===null||b.reasoning===null?null:a.reasoning+b.reasoning}:{...b};
}
type OfficialApiEstimate={amount:number;coverage:{covered:number;total:number};breakdown:TokenCostBreakdown};
function addOfficialApiEstimate(target:OfficialApiEstimate,cost:NonNullable<ReturnType<typeof estimatePublicApiCost>>,requests:number){
 target.amount+=cost.amount;target.coverage.covered+=requests;
 target.breakdown={input:target.breakdown.input+cost.breakdown.input,cache:target.breakdown.cache+cost.breakdown.cache,
  output:target.breakdown.output+cost.breakdown.output,reasoning:target.breakdown.reasoning===null||cost.breakdown.reasoning===null?null:target.breakdown.reasoning+cost.breakdown.reasoning};
}
type OfficialApiCatalog=PublicApiCatalog|'deepseek';
function officialApiCatalog(model:string|null):OfficialApiCatalog|null{
 if(!model)return null;
 const id=model.toLowerCase().split('/').at(-1)??model.toLowerCase();
 if(id.startsWith('gpt-'))return 'openai';
 if(id.startsWith('claude-'))return 'claude';
 if(id.startsWith('deepseek-'))return 'deepseek';
 if(id.startsWith('grok-'))return 'xai';
 if(id.startsWith('gemini-'))return 'gemini';
 if(id.startsWith('kimi-'))return 'kimi';
 if(id.startsWith('glm-'))return 'glm';
 return null;
}
function officialApiCost(catalog:OfficialApiCatalog,model:string|null,at:string,tokens:Record<string,number|null>,tier:string|null){
 if(catalog==='deepseek'){
  const breakdown=estimateDeepseekBreakdown(model,Date.parse(at),tokens);
  return breakdown?{amount:breakdown.input+breakdown.cache+breakdown.output,breakdown}:null;
 }
 return estimatePublicApiCost(catalog,model,at,tokens,undefined,tier);
}
function officialApiBands(catalog:OfficialApiCatalog,model:string,tier:string|null,at:number):PricingBand[]|undefined{
 if(catalog==='deepseek'){
  const peak=deepseekCatalogModel(model)?.api_pricing?.peak;
  // Aliases are canonicalized by the pricing helper itself. They do not need
  // to exist as a duplicate key in the persisted tariff table.
  return peak?[{rates:peak,min_input_tokens:undefined}]:undefined;
 }
 if(catalog==='openai')return apiTariffAt(catalog,model,at,tier)?.bands;
 return publicApiModel(catalog,model)?.api_pricing.bands;
}
function officialApiEstimates(id:string,timezone:string,rows:Array<Record<string,any>>,directoryFor:(path:string)=>{cwd:string}){
 const estimates=new Map<string,OfficialApiEstimate>(),tieredModels=new Map<string,Set<string|null>>();
 const now=Date.now(),rateAt=new Date(now).toISOString();
 const key=(day:string,cwd:string,model:string|null)=>JSON.stringify([day,cwd,model]);
 const blank=()=>({amount:0,coverage:{covered:0,total:0},breakdown:{input:0,cache:0,output:0,reasoning:0 as number|null}});
 for(const row of rows){
  const estimateKey=key(row.day,row.cwd,row.model),estimate=estimates.get(estimateKey)??blank();
  estimate.coverage.total+=row.requests;
  const catalog=officialApiCatalog(row.model),bands=row.model&&catalog?officialApiBands(catalog,row.model,row.tier,now):undefined;
  if(bands?.length===1&&bands[0].max_input_tokens==null){
   // A single-band tariff is safe for the already grouped counters.
   const cost=catalog?officialApiCost(catalog,row.model,row.at??rateAt,row,row.tier):null;
   if(cost)addOfficialApiEstimate(estimate,cost,row.requests);
   else estimate.breakdown.reasoning=null;
  }else if(row.model&&(catalog==='deepseek'||bands?.length&&(bands[0].max_input_tokens!=null||bands.every(band=>band.min_input_tokens!=null)))){
   // Another speed for the same model can have a flat tariff already counted above.
   const tiers=tieredModels.get(row.model)??new Set<string|null>();
   tiers.add(row.tier);tieredModels.set(row.model,tiers);
  }else estimate.breakdown.reasoning=null;
  estimates.set(estimateKey,estimate);
 }
 let detailsIncomplete=false;
 if(tieredModels.size){
  const models=[...tieredModels.keys()],placeholders=models.map(()=>'?').join(',');
  const query=getDb().prepare(`SELECT day,cwd,model,tier,tokens FROM codex_usage_dedup_events WHERE account=? AND model IN (${placeholders}) LIMIT ?`);
  let scanned=0;
  for(const event of query.iterate(id,...models,USAGE_EVENT_LIMIT+1) as Iterable<{day:string;cwd:string;model:string;tier:string|null;tokens:string}>){
   if(++scanned>USAGE_EVENT_LIMIT){detailsIncomplete=true;break;}
   if(!tieredModels.get(event.model)?.has(event.tier))continue;
   const tokens=JSON.parse(event.tokens) as Record<string,number|null>&{_timezone?:string};
   if((tokens._timezone??'UTC')!==timezone)continue;
   const cwd=directoryFor(event.cwd).cwd;
   const catalog=officialApiCatalog(event.model);
   const estimate=estimates.get(key(event.day,cwd,event.model));
   const cost=catalog?officialApiCost(catalog,event.model,rateAt,tokens,event.tier):null;
   if(estimate&&cost)addOfficialApiEstimate(estimate,cost,1);
   else if(estimate)estimate.breakdown.reasoning=null;
  }
 }
 const catalogs=new Set(rows.flatMap(row=>{const catalog=officialApiCatalog(row.model);return catalog?[catalog]:[];}));
 const checked=[...catalogs].reduce<number|undefined>((latest,catalog)=>{
   const time=pricingSnapshot(catalog)?.checked;
   return time!==undefined&&(latest===undefined||time>latest)?time:latest;
  },undefined);
 return {estimates,detailsIncomplete,rateDate:checked?new Date(checked).toISOString().slice(0,10):undefined};
}
type ModelUsage={model:string|null;tokens:Record<string,number|null>;estimated_credits:number|null;credit_coverage:{covered:number;total:number};estimated_usd:number|null;usd_coverage:{covered:number;total:number};usd_breakdown?:TokenCostBreakdown;cost_breakdown?:TokenCostBreakdown;api_cost?:ApiCost};
function accountApiEstimate(id:string,model:string|null,at:string|null,tokens:Record<string,number|null>|null){
 const authMode=id==='native'?cachedEngineBalance(id).auth_mode:null;
 if(!id.startsWith('provider:')&&authMode!=='api')return null;
 const pricing=codexApiPricing(id,authMode);
 if(!pricing||!at||!model||!tokens)return null;
 return codexApiEstimate(pricing,pricing.provider,model,null,at,tokens);
}
function accountRequestEventEstimates(id:string,days:Set<string>){
 const groups=new Map<string,ApiCost>(),models=new Map<string,ApiCost>();
 const authMode=id==='native'?cachedEngineBalance(id).auth_mode:null;
 if(!id.startsWith('provider:')&&authMode!=='api'||!days.size)return {groups,models};
 const pricing=codexApiPricing(id,authMode),providerId=pricing?.provider;
 if(!pricing||!providerId)return {groups,models};
 const query=id==='native'
  ?getDb().prepare('SELECT day,cwd,model,at,tokens FROM codex_usage_dedup_events WHERE account=? AND COALESCE(json_extract(tokens,\'$._timezone\'),\'UTC\')=COALESCE((SELECT timezone FROM codex_usage_ledger WHERE account=?),\'UTC\') ORDER BY at LIMIT ?')
  :getDb().prepare('SELECT day,cwd,model,at,tokens FROM codex_usage_dedup_events WHERE account=? AND provider=? AND COALESCE(json_extract(tokens,\'$._timezone\'),\'UTC\')=COALESCE((SELECT timezone FROM codex_usage_ledger WHERE account=?),\'UTC\') ORDER BY at LIMIT ?');
 const events=(id==='native'?query.all(id,id,USAGE_EVENT_LIMIT+1):query.all(id,providerId,id,USAGE_EVENT_LIMIT+1)) as Array<{day:string;cwd:string;model:string|null;at:string|null;tokens:string}>;
 if(events.length>USAGE_EVENT_LIMIT)return {groups,models};
 for(const event of events){
  if(!days.has(event.day))continue;
  const eventTokens=JSON.parse(event.tokens) as Record<string,number|null>;
  const cost=codexApiEstimate(pricing,providerId,event.model,null,event.at,eventTokens);
  const contribution={amount:cost.amount,coverage:{covered:cost.amount===null?0:typeof eventTokens.requests==='number'?eventTokens.requests:1,total:typeof eventTokens.requests==='number'?eventTokens.requests:1},...(cost.breakdown?{breakdown:cost.breakdown}:{})};
  const groupKey=JSON.stringify([event.day,event.cwd]),group=groups.get(groupKey)??emptyApiCost();addApiCost(group,contribution);groups.set(groupKey,group);
  const modelKey=JSON.stringify([event.day,event.cwd,event.model]),model=models.get(modelKey)??emptyApiCost();addApiCost(model,contribution);models.set(modelKey,model);
 }
 return {groups,models};
}
type UsageDateRange = { from?: string; to?: string };
const inUsageDateRange = (day: string, { from, to }: UsageDateRange) =>
 (!from || day >= from) && (!to || day <= to);

export const usageResponseRowLimit = 5000;
function readUsageInput(id: string) {
 const projected = pendingUsageProjection(id);
 return { csv: projected === undefined ? safeUsageCsv(id) : projected, published: projected === undefined };
}
type UsageInput = ReturnType<typeof readUsageInput>;

export function cachedAccountUsage(id:string,input?:UsageInput,range:UsageDateRange={},rowLimit=usageResponseRowLimit){
 const db=getDb(),timezone=usageStoredTimezone(id),timezone_pending=timezone!==usageTimezone()?usageTimezone():null;
 const environment=getCodexEnvironment(id),basis=environment.kind==='provider'?'credits':'subscription',unassigned=unassignedUsage(id,basis);
 const source=db.prepare('SELECT identity FROM codex_usage_sources WHERE account=?').get(id) as {identity:string}|undefined;
 if(source&&source.identity!==usageIdentity(getCodexEnvironment(id)))return {storage:databaseStorage(),initialized:false,checked_at:null,error:null,partial:true,progress:null,timezone,credit_rate_date:creditRateDate(),rows:[]};
 if(environment.kind==='provider'&&(!usageHome(environment)||providerHistoryIsShared(id,usageHome(environment))))return {storage:databaseStorage(),initialized:false,checked_at:null,error:'历史目录与其他 Engine 共用或无法确认，未统计以避免重复',partial:true,progress:null,timezone,credit_rate_date:creditRateDate(),rows:[]};
 const status=db.prepare('SELECT checked_at,error,partial FROM codex_usage_status WHERE account=?').get(id) as {checked_at:string|null;error:string|null;partial:number}|undefined;
 const rule=db.prepare('SELECT version,state,reason FROM codex_usage_rule_versions WHERE account=?').get(id) as {version:number;state:string;reason:string|null}|undefined;
 const ruleWarning=!rule||rule.version!==USAGE_RULE_VERSION?'统计规则已更新，历史缓存等待校验':rule.state==='blocked'?`历史缓存无法完整核对（${rule.reason||'原因未知'}），已保留旧数据；部分估算可能使用旧规则`:rule.state==='ready_partial'?'历史部分记录不可读取；已核对的数据已按新规则更新':rule.state==='pending'?'正在校验统计规则和历史缓存':null;
 const {csv,published}=input??readUsageInput(id);
 const fileBreakdown=status?.checked_at?csvUsageBreakdown(id,status.checked_at,timezone,csv):null;
 const directoryFor=usageDirectoryPresenter();
 const breakdown=(fileBreakdown??usageAggregates(id).map(row=>{const tokens=JSON.parse(row.tokens);return {...row,...tokens,requests:tokens.requests??1};}))
  .filter(row=>inUsageDateRange(row.day,range)).map(row=>({...row,cwd:directoryFor(row.cwd).cwd}));
 const officialApi=officialApiEstimates(id,timezone,breakdown,directoryFor);
 const groups=new Map<string,Record<string,any>>();for(const row of breakdown){const key=JSON.stringify([row.day,row.cwd]);let group=groups.get(key);if(!group){group={day:row.day,cwd:row.cwd,...Object.fromEntries(tokenFields.map(k=>[k,row[k]??null]))};groups.set(key,group);}else for(const k of tokenFields)group[k]=group[k]==null||row[k]==null?null:group[k]+row[k];}
 const dayRows=[...groups.values()].sort((a,b)=>b.day.localeCompare(a.day)||a.cwd.localeCompare(b.cwd)).slice(0,rowLimit+1);
 const apiRows=accountRequestEventEstimates(id,new Set(dayRows.map(row=>row.day)));
 const estimates=new Map<string,{value:number;covered:number;requests:number;usd:number;usdCovered:number}>();
 const models=new Map<string,Map<string,ModelUsage>>();
 for(const row of breakdown){
  const key=JSON.stringify([row.day,row.cwd]),group=estimates.get(key)||{value:0,covered:0,requests:0,usd:0,usdCovered:0};const value=estimateUsageCredits(row.model,row.tier,row,basis),usd=estimateUsageUsd(row.model,row.tier,row);group.requests+=row.requests;if(value!==null){group.value+=value;group.covered+=row.requests;}if(usd!==null){group.usd+=usd;group.usdCovered+=row.requests;}estimates.set(key,group);
  const byModel=models.get(key)||new Map<string,ModelUsage>(),modelKey=JSON.stringify(row.model);
  const model:ModelUsage=byModel.get(modelKey)||{model:row.model,tokens:Object.fromEntries(tokenFields.map(k=>[k,0])),estimated_credits:null,credit_coverage:{covered:0,total:0},estimated_usd:null,usd_coverage:{covered:0,total:0}};
  for(const field of tokenFields)model.tokens[field]=model.tokens[field]===null||row[field]===null?null:model.tokens[field]!+row[field];
  model.credit_coverage.total+=row.requests;if(value!==null){model.estimated_credits=(model.estimated_credits??0)+value;model.credit_coverage.covered+=row.requests;const cost=estimateUsageBreakdown(row.model,row.tier,row,basis);if(cost)model.cost_breakdown=addBreakdown(model.cost_breakdown,cost);}
  model.usd_coverage.total+=row.requests;if(usd!==null){model.estimated_usd=(model.estimated_usd??0)+usd;model.usd_coverage.covered+=row.requests;const cost=estimateUsageUsdBreakdown(row.model,row.tier,row);if(cost)model.usd_breakdown=addBreakdown(model.usd_breakdown,cost);}
  const api=apiRows.models.get(JSON.stringify([row.day,row.cwd,row.model]));if(api)model.api_cost=api;
  byModel.set(modelKey,model);models.set(key,byModel);
 }
 if(officialApi)for(const [groupKey,entries]of models){
  const [day,cwd]=JSON.parse(groupKey) as [string,string];
  for(const model of entries.values()){
   const estimate=officialApi.estimates.get(JSON.stringify([day,cwd,model.model]));
   const complete=estimate&&estimate.coverage.covered===model.usd_coverage.total;
   model.estimated_usd=complete?estimate.amount:null;
   model.usd_breakdown=complete?estimate.breakdown:undefined;
   model.usd_coverage={covered:complete?estimate.coverage.covered:0,total:model.usd_coverage.total};
  }
 }
 const quota_range:{start:string|null;end:string|null}={start:null,end:null},hours:Array<{hour:string;quota:number}>=[],allocation=allocatedQuota(id,quota_range,hours,timezone,csv);
 const quota_hours=hours.filter(sample=>inUsageDateRange(sample.hour.slice(0,10),range));
 const dailyQuota=new Map<string,number>(),dailyUsd=new Map<string,number>();
 for(const h of quota_hours)dailyQuota.set(h.hour.slice(0,10),(dailyQuota.get(h.hour.slice(0,10))??0)+h.quota);
 for(const [key,entries] of models){
  const [day]=JSON.parse(key);
  for(const model of entries.values())if(model.estimated_usd!==null)dailyUsd.set(day,(dailyUsd.get(day)??0)+model.estimated_usd);
 }
 allocation.clear();
 for(const [key,entries] of models){
  const [day,cwd]=JSON.parse(key),total=dailyQuota.get(day),amount=dailyUsd.get(day);
  if(total===undefined||!amount)continue;
  for(const model of entries.values())if(model.estimated_usd!==null)allocation.set(JSON.stringify([day,null,cwd,model.model]),total*model.estimated_usd/amount);
 }

 const progress=db.prepare('SELECT data FROM codex_usage_progress WHERE account=?').get(id) as {data:string}|undefined;
 const initialized=!!db.prepare('SELECT account FROM codex_usage_snapshots WHERE account=? AND initialized=1').get(id);
 return {storage:fileBreakdown!==null&&published?csvStorage(id):databaseStorage(),initialized,checked_at:status?.checked_at??null,quota_range,quota_hours,error:ruleWarning??status?.error??(timezone_pending?'正在按本地时间重建历史统计':unassigned?'部分历史原始日志缺失，已保留用量但无法按本地日期归属':null),partial:!!ruleWarning||status?.partial!==0||dayRows.length>rowLimit||!!timezone_pending||!!unassigned||!!officialApi?.detailsIncomplete,timezone_pending,unassigned,progress:progress?JSON.parse(progress.data):null,timezone,credit_rate_date:creditRateDate(),usd_rate_date:officialApi?(officialApi.rateDate??'未提供'):usdReferenceRateDate(),rows:dayRows.slice(0,rowLimit).map(row=>{

  const estimate=estimates.get(JSON.stringify([row.day,row.cwd]));
  const modelRows=[...(models.get(JSON.stringify([row.day,row.cwd]))?.values()||[])];
  const knownUsd=modelRows.filter(model=>model.estimated_usd!==null),usdCoverage={covered:modelRows.reduce((sum,model)=>sum+model.usd_coverage.covered,0),total:modelRows.reduce((sum,model)=>sum+model.usd_coverage.total,0)};
  return {date:row.day,...directoryFor(row.cwd),tokens:Object.fromEntries(tokenFields.map(k=>[k,row[k]])),estimated_credits:estimate?.covered?estimate.value:null,credit_coverage:estimate?{covered:estimate.covered,total:estimate.requests}:null,estimated_usd:knownUsd.length?knownUsd.reduce((sum,model)=>sum+model.estimated_usd!,0):null,usd_coverage:usdCoverage,models:modelRows.map(model=>({...model,actual_quota:quotaByModel(allocation,row.day,row.cwd,model.model)})).sort((a,b)=>(b.tokens.total_tokens??0)-(a.tokens.total_tokens??0))};
 })};
}
/** Populate timestamps only for previously recorded event identities. Existing
 * totals remain authoritative even when a history file has been deleted. */
export async function backfillUsageHours(id:string):Promise<void>{
 if(pending.has(id))return;
 if(hourlyPending.has(id))return hourlyPending.get(id)!;
 const task=(async()=>{
  const db=getDb(),status=db.prepare('SELECT hour_backfilled FROM codex_usage_dedup_status WHERE account=?').get(id) as {hour_backfilled:number}|undefined;
  if(!status||status.hour_backfilled)return;
  if(!db.prepare('SELECT 1 FROM codex_usage_dedup_events WHERE account=? AND hour IS NULL LIMIT 1').get(id)){db.prepare('UPDATE codex_usage_dedup_status SET hour_backfilled=1 WHERE account=?').run(id);return;}
  const e=getCodexEnvironment(id),identity=usageIdentity(e);if(!e.enabled)return;
  const home=e.kind==='account'?e.connection?.codexHome:usageHome(e);
  if(e.kind==='provider'&&(!home||providerHistoryIsShared(id,home)))return;
  const controller=new AbortController();controllers.set('hourly:'+id,controller);
  try{
   const timezone=usageTimezone();if(usageStoredTimezone(id)!==timezone)return;
   const day=usageDay(Date.now(),timezone),input=JSON.stringify({home,mode:'full',day,days:[day],timezone,baseline_at:new Date().toISOString(),known_events:'',origins:usageOrigins(id),includeEvents:true,rebuildEvents:true});
   const options={timeoutMs:300000,maxOutputBytes:256*1024*1024,signal:controller.signal};
   const raw=await(e.kind==='account'?accountCommandInput(environmentConnection(e),USAGE_SCAN,input,options):localCommandInput(USAGE_SCAN,input,options));
   const data=JSON.parse(raw);if(!Array.isArray(data.events)||data.events.length>USAGE_EVENT_LIMIT)throw Error('Invalid hourly backfill');
   if(usageIdentity(getCodexEnvironment(id))!==identity)return;
   db.transaction(()=>{
    const update=db.prepare('UPDATE codex_usage_dedup_events SET hour=? WHERE account=? AND event_key=? AND day=? AND hour IS NULL');
    for(const event of data.events){if(typeof event.key==='string'&&/^[a-f0-9]{64}$/.test(event.key)&&typeof event.day==='string'&&typeof event.hour==='string'&&/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):00:00(?:Z|[+-]\d{2}:\d{2})$/.test(event.hour)&&event.hour.startsWith(event.day))update.run(event.hour,id,event.key,event.day);}
    db.prepare('UPDATE codex_usage_dedup_status SET hour_backfilled=1 WHERE account=?').run(id);
   })();
   exportUsageCsv(id,{rebuild:true});
  }catch{/* Keep original totals; a later scheduled pass may retry. */}
  finally{controllers.delete('hourly:'+id);}
 })();hourlyPending.set(id,task);try{await task;}finally{hourlyPending.delete(id);}
}
type ApiCost={amount:number|null;coverage:{covered:number;total:number};breakdown?:TokenCostBreakdown};
const deepseekGroup=createHash('sha256').update(deepseekOrigin).digest('hex');
const emptyApiCost=():ApiCost=>({amount:null,coverage:{covered:0,total:0}});
function addApiCost(target:ApiCost,source:ApiCost){
 target.coverage.total+=source.coverage.total;
 target.coverage.covered+=source.coverage.covered;
 if(source.amount!==null)target.amount=(target.amount??0)+source.amount;
 if(source.breakdown)target.breakdown=addBreakdown(target.breakdown,source.breakdown);
}
/** Combine per-request snapshots using their content fingerprints. Conflicting
 * copies are excluded and marked partial rather than counted twice. */
export function cachedGroupUsage(ids:string[],granularity:'day'|'hour'='day',single=false,range:UsageDateRange={},rowLimit=usageResponseRowLimit,
 prepared?: { input: UsageInput; day: ReturnType<typeof cachedAccountUsage> }){
 type GroupEvent={day:string;hour:string|null;at?:string|null;cwd:string;model:string|null;tier:string|null;provider:string|null;tokens:string};
 const official=!single&&ids.length>0&&ids.every(id=>balanceGroup(id)===deepseekGroup);
 const apiProviders=new Map(ids.map(id=>{
  const authMode=id==='native'?cachedEngineBalance(id).auth_mode:null;
  return [id==='native'?'native':id.slice('provider:'.length),codexApiPricing(id,authMode)] as const;
 }));
 const providerCurrency=[...apiProviders.values()].find(pricing=>pricing?.unit==='USD')?.unit??[...apiProviders.values()].find(pricing=>pricing?.unit==='CNY')?.unit??null;
 const currency=official?'CNY':providerCurrency;
 const timezone=usageTimezone(),billingTimezone=official?'Asia/Shanghai':timezone;
 const billingDay=(at:number)=>official?deepseekDay(at):usageDay(at,timezone);
 const today=emptyApiCost(),todayDate=billingDay(Date.now()),ambiguousTimes=new Set<string>();
 const basis=single&&getCodexEnvironment(ids[0]).kind!=='provider'?'subscription':'credits';
 let storage:ReturnType<typeof databaseStorage>|ReturnType<typeof csvStorage>=databaseStorage();
 let singleAccountUsage:ReturnType<typeof cachedAccountUsage>|undefined;
 const db=getDb(),events=new Map<string,GroupEvent|null>(),legacy:Array<{key:string;event:GroupEvent;unassigned?:boolean}>=[],aliases=new Map<string,string|null>();let partial=false,processed=0;const checked:string[]=[],unassignedEvents=new Map<string,GroupEvent|null>();
 const merge=(key:string,event:GroupEvent)=>{
  if(!events.has(key)){events.set(key,event);return;}
  const current=events.get(key);if(!current)return;
  const {hour:a,at:leftAt,...left}=current,{hour:b,at:rightAt,...right}=event;
  if(JSON.stringify(left)!==JSON.stringify(right)||a&&b&&a!==b){events.set(key,null);partial=true;return;}
  current.hour??=b;
  if(currency&&leftAt&&rightAt&&Date.parse(leftAt)!==Date.parse(rightAt))ambiguousTimes.add(key);
  current.at??=rightAt;
 };
 const all=allCodexEnvironments().filter(e=>e.enabled);
 const canonical=(path:string)=>{try{return realpathSync(path);}catch{return resolve(path);}};
 const homeFor=(e:ReturnType<typeof getCodexEnvironment>)=>e.kind==='account'?(e.connection?.codexHome||((e.connection?.username===userInfo().username)?join(homedir(),'.codex'):'')):usageHome(e);
 for(const id of ids){
  const environment=getCodexEnvironment(id),home=homeFor(environment),group=balanceGroup(id),providerId=single?undefined:cachedEngineBalance(id).providerId;
  if(!single&&!providerId){partial=true;continue;}
  if(!single&&(!home||all.some(other=>{const otherHome=homeFor(other);return other.id!==id&&!!otherHome&&canonical(otherHome)===canonical(home)&&(!group||balanceGroup(other.id)!==group);}))){partial=true;continue;}
  const input=single?(prepared?.input??readUsageInput(id)):undefined;
  const snapshot=single&&prepared?prepared.day:cachedAccountUsage(id,input,range,rowLimit);
  if(single)singleAccountUsage=snapshot;
  const ready=db.prepare('SELECT ready FROM codex_usage_dedup_status WHERE account=?').get(id) as {ready:number}|undefined;
  if(!snapshot.initialized||!ready?.ready||snapshot.timezone!==timezone){partial=true;continue;}if(snapshot.partial)partial=true;if(snapshot.checked_at)checked.push(snapshot.checked_at);
  const fileRows=input&&snapshot.checked_at?csvHourlyEvents(id,snapshot.checked_at,timezone,input.csv):null;
  if(fileRows!==null&&input?.published)storage=csvStorage(id);
  const rows=fileRows??db.prepare(`SELECT event_key,day,hour,at,cwd,model,tier,provider,tokens FROM codex_usage_dedup_events WHERE account=? LIMIT ${USAGE_EVENT_LIMIT+1}`).all(id) as Array<GroupEvent&{event_key:string}>;
  if(rows.length>USAGE_EVENT_LIMIT){partial=true;continue;}
  for(const {event_key,...raw} of rows){
   if(!single&&!raw.provider){partial=true;continue;}if(!single&&raw.provider!==providerId)continue;
   if(++processed>USAGE_EVENT_LIMIT)return {partial:true,error:'统计记录过多，无法安全合并',rows:[]};
   const parsed=JSON.parse(raw.tokens),legacyKey=typeof parsed._legacy_key==='string'?parsed._legacy_key:null;
   const requestKey=typeof parsed._request_key==='string'?parsed._request_key:null;
   const event={...raw,tokens:JSON.stringify({...Object.fromEntries(tokenFields.map(k=>[k,parsed[k]??null])),requests:parsed.requests??1})};
   const unassigned=(parsed._timezone??'UTC')!==timezone;
   const canonical=requestKey??event_key;
   if(requestKey)aliases.set(event_key,canonical);
   if(legacyKey){if(!aliases.has(legacyKey))aliases.set(legacyKey,canonical);else if(aliases.get(legacyKey)!==canonical)aliases.set(legacyKey,null);}
   if(unassigned||!legacyKey&&!requestKey)legacy.push({key:canonical,event,unassigned});else merge(canonical,event);
  }
 }
 // Old caches used timestamp-based identities. Bridge only unambiguous aliases;
 // two verified native turns remain separate even at identical timestamps.
 for(const {key,event,unassigned} of legacy){
  const alias=aliases.get(key);if(alias===null){partial=true;continue;}const resolved=alias??key;
  if(!unassigned){merge(resolved,event);continue;}
  const recovered=events.get(resolved);
  if(recovered&&JSON.stringify({...recovered,day:'',hour:null,at:null})===JSON.stringify({...event,day:'',hour:null,at:null}))continue;
  partial=true;if(!unassignedEvents.has(resolved))unassignedEvents.set(resolved,event);else if(JSON.stringify(unassignedEvents.get(resolved))!==JSON.stringify(event))unassignedEvents.set(resolved,null);
 }
 const retained={tokens:Object.fromEntries(tokenFields.map(k=>[k,0])) as Record<string,number|null>,requests:0,estimated_credits:null as number|null,estimated_usd:null as number|null};
 for(const event of unassignedEvents.values())if(event){const counters=JSON.parse(event.tokens);retained.requests++;for(const k of tokenFields)retained.tokens[k]=retained.tokens[k]===null||counters[k]===null?null:retained.tokens[k]!+counters[k];const amount=estimateUsageCredits(event.model,event.tier,counters,basis),usd=estimateUsageUsd(event.model,event.tier,counters);if(amount!==null)retained.estimated_credits=(retained.estimated_credits??0)+amount;if(usd!==null)retained.estimated_usd=(retained.estimated_usd??0)+usd;}
 const directoryFor=usageDirectoryPresenter();
 const grouped=new Map<string,{date:string;hour?:string|null;cwd:string;tokens:Record<string,number|null>;requests:number;models:Map<string,ModelUsage>;api_cost?:ApiCost}>();
 let unknownTodayTime=false;
 for(const [requestId,event] of events){
  if(!event||!inUsageDateRange(event.day,range))continue;const cwd=directoryFor(event.cwd).cwd,hour=granularity==='hour'?event.hour:null;if(granularity==='hour'&&!hour)partial=true;const key=JSON.stringify([event.day,hour,cwd]);let row=grouped.get(key);
  if(!row){row={date:event.day,...granularity==='hour'?{hour}:{},cwd,tokens:Object.fromEntries(tokenFields.map(k=>[k,0])),requests:0,models:new Map()};grouped.set(key,row);}
  const tokens=JSON.parse(event.tokens);const requests=tokens.requests??1;row.requests+=requests;
  const modelKey=JSON.stringify(event.model);let model=row.models.get(modelKey);
  if(!model){model={model:event.model,tokens:Object.fromEntries(tokenFields.map(k=>[k,0])),estimated_credits:null,credit_coverage:{covered:0,total:0},estimated_usd:null,usd_coverage:{covered:0,total:0}};row.models.set(modelKey,model);}
  model.credit_coverage.total+=requests;const estimate=estimateUsageCredits(event.model,event.tier,tokens,basis),usd=estimateUsageUsd(event.model,event.tier,tokens);if(estimate!==null){model.estimated_credits=(model.estimated_credits??0)+estimate;model.credit_coverage.covered+=requests;const cost=estimateUsageBreakdown(event.model,event.tier,tokens,basis);if(cost)model.cost_breakdown=addBreakdown(model.cost_breakdown,cost);}model.usd_coverage.total+=requests;if(usd!==null){model.estimated_usd=(model.estimated_usd??0)+usd;model.usd_coverage.covered+=requests;const cost=estimateUsageUsdBreakdown(event.model,event.tier,tokens);if(cost)model.usd_breakdown=addBreakdown(model.usd_breakdown,cost);}
  if(currency){
   const at=Date.parse(event.at??''),timeKnown=Number.isFinite(at)&&!ambiguousTimes.has(requestId);
   const pricing=single?[...apiProviders.values()][0]??null:event.provider?apiProviders.get(event.provider):null;
   const breakdown=requests===1&&timeKnown?(official?estimateDeepseekBreakdown(event.model,at,tokens)
    :pricing?.unit===currency?codexApiEstimate(pricing,event.provider,event.model,event.tier,event.at??null,tokens).breakdown:null):null;
   const amount=breakdown?breakdown.input+breakdown.cache+breakdown.output:null;
   const cost={amount,coverage:{covered:amount===null?0:requests,total:requests},...breakdown?{breakdown}:{}};
   addApiCost(model.api_cost??=emptyApiCost(),cost);
   addApiCost(row.api_cost??=emptyApiCost(),cost);
   if(timeKnown&&billingDay(at)===todayDate)addApiCost(today,cost);
   if(!timeKnown&&Math.abs(Date.parse(event.day)-Date.parse(todayDate))<=86400000){
    unknownTodayTime=true;
    if(timezone===billingTimezone&&event.day===todayDate)addApiCost(today,cost);
   }
  }
  for(const field of tokenFields){row.tokens[field]=row.tokens[field]===null||tokens[field]===null?null:row.tokens[field]!+tokens[field];model.tokens[field]=model.tokens[field]===null||tokens[field]===null?null:model.tokens[field]!+tokens[field];}
 }
 if(grouped.size>rowLimit)partial=true;
 if(singleAccountUsage&&granularity==='hour'){
  const daily=singleAccountUsage.rows;
  const knownDaily=daily.reduce((sum,row)=>sum+(row.tokens.total_tokens??0),0);
  const knownHourly=[...grouped.values()].reduce((sum,row)=>sum+(row.tokens.total_tokens??0),0);
  if(knownDaily!==knownHourly||daily.some(row=>row.tokens.total_tokens==null))partial=true;
 }
 const quota_range=singleAccountUsage?.quota_range??{start:null,end:null};
 const quota_hours=singleAccountUsage?.quota_hours??[];
 const allocation=new Map<string,number>();
 if(singleAccountUsage&&granularity==='hour'){
  const hourTotals=new Map(quota_hours.map(h=>[h.hour,h.quota])),hourUsd=new Map<string,number>();
  for(const row of grouped.values())for(const model of row.models.values()){
   if(row.hour&&model.estimated_usd!==null)hourUsd.set(row.hour,(hourUsd.get(row.hour)??0)+model.estimated_usd);
  }
  for(const row of grouped.values()){
   if(!row.hour)continue;
   const total=hourTotals.get(row.hour),amount=hourUsd.get(row.hour);
   if(total===undefined||!amount)continue;
   for(const model of row.models.values())if(model.estimated_usd!==null)allocation.set(JSON.stringify([row.date,row.hour,row.cwd,model.model]),total*model.estimated_usd/amount);
  }
 }

  const api_pricing=currency&&today.coverage.covered?{currency,timezone:billingTimezone,today:{...today,date:todayDate,partial:partial||unknownTodayTime||today.coverage.covered<today.coverage.total}}:undefined;
  return {storage,initialized:checked.length>0,checked_at:checked.sort()[0]??null,quota_range,quota_hours,timezone,unassigned:single?unassignedUsage(ids[0],basis):retained.requests?retained:null,credit_rate_date:creditRateDate(),usd_rate_date:usdReferenceRateDate(),partial,...api_pricing?{api_pricing}:{},error:partial?(granularity==='hour'?'小时统计尚未完整：部分历史记录不可读取或时间未知；按日统计不受影响。':'部分环境尚未完成采集或存在无法去重的记录'):null,rows:[...grouped.values()].sort((a,b)=>b.date.localeCompare(a.date)||(b.hour||'').localeCompare(a.hour||'')||a.cwd.localeCompare(b.cwd)).slice(0,rowLimit).map(({models,...row})=>{const entries=[...models.values()].map(model=>({...model,actual_quota:quotaByModel(allocation,row.date,row.cwd,model.model,row.hour)})),known=entries.filter(m=>m.estimated_credits!==null),money=entries.filter(m=>m.estimated_usd!==null);return {...row,...directoryFor(row.cwd),models:entries,estimated_credits:known.length?known.reduce((s,m)=>s+m.estimated_credits!,0):null,credit_coverage:{covered:entries.reduce((s,m)=>s+m.credit_coverage.covered,0),total:entries.reduce((s,m)=>s+m.credit_coverage.total,0)},estimated_usd:money.length?money.reduce((s,m)=>s+m.estimated_usd!,0):null,usd_coverage:{covered:entries.reduce((s,m)=>s+m.usd_coverage.covered,0),total:entries.reduce((s,m)=>s+m.usd_coverage.total,0)}};})};
}
export function buildAccountUsageReports(id: string, rowLimit: number) {
 const input = readUsageInput(id);
 const day = cachedAccountUsage(id, input, {}, rowLimit);
 const hour = cachedGroupUsage([id], 'hour', true, {}, rowLimit, { input, day });
 return { day, hour };
}

/** Re-read with the current rule version, replacing only a proven superset of
 * the existing cache. A failed check retains all old data and retries later. */
export async function refreshUsageRules(id:string):Promise<void>{
 const db=getDb();
 const current=db.prepare('SELECT version,state,retry_at FROM codex_usage_rule_versions WHERE account=?').get(id) as {version:number;state:string;retry_at:string|null}|undefined;
 if(current?.version===USAGE_RULE_VERSION&&(current.state==='ready'||['blocked','ready_partial'].includes(current.state)&&current.retry_at&&Date.parse(current.retry_at)>Date.now()))return;
 db.prepare("INSERT OR REPLACE INTO codex_usage_rule_versions(account,version,state,retry_at,reason) VALUES(?,?,'pending',NULL,NULL)").run(id,USAGE_RULE_VERSION);
 try{await collectAccountUsage(id,{rebuild:true,preserveExisting:true});}
 catch(error){const reason=error instanceof Error?error.message:'无法完整扫描或验证原始历史';db.prepare("INSERT OR REPLACE INTO codex_usage_rule_versions(account,version,state,retry_at,reason) VALUES(?,?,'blocked',?,?)").run(id,USAGE_RULE_VERSION,new Date(Date.now()+86400000).toISOString(),reason);}
}
/** One background clock owns both quota acquisition and usage scanning.
 * Frontend reads are inert. Never overlap cycles or replay missed ticks. */
export function startAccountUsage(afterCollection?:(signal:AbortSignal)=>Promise<void>){
 if(!stopped)return;
 initAccountUsage();initAccountStatus();stopped=false;
 const tick=async()=>{
  const triggeredAt=Date.now();
  try{
   const environments=allCodexEnvironments();
   for(const e of environments){
    if(stopped)break;
    if(!e.enabled){if(usageCsvPending(e.id))exportUsageCsv(e.id);continue;}
    // Start both acquisitions in the same tick. They retain their own actual
    // completion timestamps; this does not imply an atomic upstream snapshot.
    await Promise.all([collectAccountStatus(e.id,new Date().toISOString()),collectAccountUsage(e.id)]);
    if(stopped)break;
    await refreshUsageRules(e.id);
    // Republish after both collectors finish, even if quota returned after the
    // scan exported its first snapshot. No consumer triggers this operation.
    exportUsageCsv(e.id);
   }
   for(const e of environments){if(stopped)break;if(e.enabled)await backfillUsageHours(e.id);}
   if(!stopped&&afterCollection){
    const controller=new AbortController();
    controllers.set('session-statistics',controller);
    const inventory=afterCollection(controller.signal);
    hourlyPending.set('session-statistics',inventory);
    try{await inventory;}finally{controllers.delete('session-statistics');hourlyPending.delete('session-statistics');}
   }
  }catch{/* Retry configuration changes and partial failures next cycle. */}
  finally{if(!stopped){timer=setTimeout(()=>void tick(),Math.max(1000,300000-(Date.now()-triggeredAt)));timer.unref();}}
 };
 timer=setTimeout(()=>void tick(),1000);timer.unref();
}
export async function stopAccountUsage(){stopped=true;clearTimeout(timer);for(const controller of controllers.values())controller.abort();await Promise.allSettled([...pending.values(),...hourlyPending.values(),stopAccountStatus()]);}

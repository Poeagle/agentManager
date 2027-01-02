import {apiUsageHistory} from '../api-usage-history.js';
import {engine as usageEngine} from '../usage-native.js';
import {reopenDates,writableRecords} from './usage-partitions.js';
import {accountIndex,accountIndexState} from '../../../db/account-index.js';
import {recordActivity,type UsageActivity,usageProjectName,assignPeriodQuota,type QuotaHour,type Metrics} from '../../../shared/account-metrics.js';
import {superAgentChannelNames,superAgentChannelSql} from '../../super-agent-usage.js';
import {accountSources} from './usage-sources.js';
import {deflateSync} from 'node:zlib';
import {usesUsageDatabase,needsUsageHourBackfill} from './usage-storage.js';
import {UsageIndex} from './usage-index.js';
import {config} from '../../../config.js';
import {usageAggregates} from './usage-aggregates.js';
import {dailyManifest,usageCsvDirectory,USAGE_RULE_VERSION} from './usage-csv.js';
import {getDb} from '../../../db/index.js';
import {openUsageReplay,ReplayFailure} from './usage-replay.js';
import {annotateUsageIssues,assertUsageRebuildPreserves,RetainedUsage} from './usage-rule-guard.js';
export {USAGE_RULE_VERSION} from './usage-csv.js';
import {quotaSamples} from './account-status.js';
import {initQuotaLedger,quotaSummary} from './quota-ledger.js';
import {liveMinuteRows,exportUsageCsv,markUsageCsvPending,projectUsageCsv,usageCsvPending} from './usage-csv-export.js';
import {readDaily,type Manifest,csvPriceWindow,sealedRows,csvPriceEvents,readUsageCsv,csvUsageBreakdown,csvHourlyEvents,type UsageCsvSnapshot} from './usage-csv.js';
import {allCodexEnvironments,environmentConnection,getCodexEnvironment} from './environments.js';
import {localHome} from './account-files.js';
import {accountCommandInput,localCommandInput} from './account-transport.js';
import {USAGE_EVENT_LIMIT,USAGE_SCAN,scanCheckpoints} from './usage-scanner.js';
import {resolveTargetUsage} from './usage-target.js';
import {tokenFields} from '../../conversation-usage.js';
import {usageRateVersion,creditRateDate,usdReferenceRateDate,estimateUsageCredits,estimateUsageBreakdown,flatUsdEstimate,flatUsdBreakdown} from './usage-credits.js';
import {mergeReferences,referenceSummary,type ReferencedCost,type UsdReference} from '../../../shared/account-metrics.js';
import {tokenPriceBreakdown,apiTariffAt,estimatePublicApiCost,pricingSnapshot,publicApiModel,type PricingBand,type PublicApiCatalog} from '../model-pricing.js';
import {createHash,randomUUID} from 'node:crypto';
import {officialApiCatalog as officialEndpoint,officialModelId} from '../provider-pricing.js';
import {deepseekCatalogModel,deepseekDay,deepseekReferenceId,estimateDeepseekBreakdown} from '../deepseek-pricing.js';
import { deepseekOrigin, isOfficialDeepSeek } from '../model-routing.js';
import {codexApiEstimate,codexApiPricing} from './statistics-cost.js';
import type {TokenCostBreakdown} from '../types.js';
import {initUsageProvenance,usageOrigins} from './usage-provenance.js';
import {realpathSync} from 'fs';
import {resolve,join} from 'path';
import {workspaceAgentId} from '../../super-agent-usage.js';
import {homedir,userInfo} from 'os';
import {providerRemoved, runtimeProviders} from '../provider-interop.js';
import {providerCodexHome} from './management.js';
import {cachedEngineBalance,upstreamAddress} from './engine-balance.js';
import {usageTimezone,usageDay} from './usage-time.js';
import {initUsageTimeStorage,usageStoredTimezone,planUnassignedUsage,unassignedUsage,type MatchedUsage} from './usage-time-migration.js';
const pending=new Map<string,Promise<void>>();
const hourlyPending=new Map<string,Promise<void>>();
const controllers=new Map<string,AbortController>();
const databaseStorage=()=>({kind:'database' as const,path:config.dbPath});
const csvStorage=(id:string)=>({kind:'csv' as const,path:usageCsvDirectory(id)});
function safeUsageCsv(id:string,days?:ReadonlySet<string>){try{return readUsageCsv(id,false,days,liveMinuteRows,days!==undefined);}catch{try{return readUsageCsv(id,true);}catch{return null;}}}
function pendingUsageProjection(id:string):UsageCsvSnapshot|null|undefined {
 const pending=usageCsvPending(id);
 if(!pending)return undefined;
 try{return projectUsageCsv(id,{fromDay:pending.from_day,timezone:usageStoredTimezone(id)});}catch{return null;}
}
function usageHome(environment:ReturnType<typeof getCodexEnvironment>) {
 if(environment.kind!=='provider')return localHome(environment);
 const provider=runtimeProviders('codex').find(item=>item.id===environment.provider);
 return provider ? providerCodexHome(provider) : '';
}
// Resolve both current workspaces and historical artifact directories. Match only
// bound platform agents and expose no private chat titles, contacts or prompts.
function channelWorkspaceLabels(){
 const identify=workspaceAgentId();
 const lookup=getDb().prepare(superAgentChannelSql('?')).pluck();
 const cache=new Map<string,{id:string;name:string}|undefined>();
 return (cwd:string)=>{
  const result=identify(cwd);
  if(!result)return;
  const {id}=result;
  if(!cache.has(id)){
   const name=superAgentChannelNames.get(String(lookup.get(id)??''));
   cache.set(id,name?{id,name}:undefined);
  }
  const super_agent=cache.get(id);
  return {project_name:super_agent?'superAgent':'未归属',super_agent};
 };
}
/** Resolve aliases only for report grouping. Raw event paths and fingerprints
 * remain unchanged so normalization cannot merge distinct request identities. */
export function usageDirectoryPresenter(){
 const channelLabel=channelWorkspaceLabels();
 const resolved=new Map<string,string>();
 const canonical=(path:string)=>{if(resolved.has(path))return resolved.get(path)!;let value=path;if(path.startsWith('/'))try{value=realpathSync(path);}catch{}resolved.set(path,value);return value;};
 const projects=(getDb().prepare('SELECT name,path FROM projects').all() as {name:string;path:string}[])
  // This workspace can itself appear in the project list. Its display
  // alias must not swallow projects nested under the user's home.
  .filter(project=>project.path.replace(/\/+$/,'')!=='/home/xlli/ymchen')
  .map(project=>({...project,canonical:canonical(project.path)})).sort((a,b)=>b.canonical.length-a.canonical.length);
 return (path:string):{cwd:string;project_name:string;super_agent?:{id:string;name:string}}=>{
  const value=canonical(path);
  const label=channelLabel(value);
  if(label)return {cwd:value,...label};
  const project=projects.find(project=>value===project.canonical||value.startsWith(project.canonical.replace(/\/$/,'')+'/'));
  return {cwd:project&&value===project.canonical?project.path:value,project_name:usageProjectName({cwd:value,project_name:project?.name})};
 };
}
/** Source locations only; never return account credentials or source identities. */
export function accountUsageSources(account:string|ReturnType<typeof getCodexEnvironment>){
 const environment=typeof account==='string'?getCodexEnvironment(account):account;
 const id=environment.id;
 const home=environment.kind==='account'?(environment.connection?.codexHome||'~/.codex'):usageHome(environment);
 return {environment:environment.name,history:home?[`${home.replace(/\/$/,'')}/sessions`,`${home.replace(/\/$/,'')}/archived_sessions`]:[],cache:usesUsageDatabase(getDb())?config.dbPath:usageCsvDirectory(id)};
}
const balanceGroup=(id:string)=>{try{return cachedEngineBalance(id,'upstream').groupKey??null;}catch{return null;}};
export function usageIdentity(e:ReturnType<typeof getCodexEnvironment>){
 if(e.kind==='account')return JSON.stringify([e.connection?.username,e.connection?.codexHome]);
 if(e.kind!=='provider')return JSON.stringify([e.kind,usageHome(e)]);
 // A wallet sample may arrive after the first scan or expire after a settings edit.
 // Its availability must not change the identity of a configured history.
 const provider=runtimeProviders('codex').find(item=>item.id===e.provider);
 return JSON.stringify([e.kind,provider?providerCodexHome(provider):'',upstreamAddress(provider?.fields.baseUrl).groupKey??null]);
}
function providerHistoryIsShared(id:string,home:string):boolean {
 const canonical=(path:string)=>{try{return realpathSync(path);}catch{return resolve(path);}};
 const target=canonical(home);
 const group=balanceGroup(id);
 return allCodexEnvironments().some(e=>e.id!==id&&e.enabled&&e.kind!=='account'&&!!usageHome(e)&&canonical(usageHome(e))===target&&(!group||balanceGroup(e.id)!==group));
}
export function initAccountUsage(){
 const db=getDb();
 initUsageProvenance();
 db.exec(`
 DROP TABLE IF EXISTS codex_usage_cursors;
 CREATE TABLE IF NOT EXISTS codex_usage_archives(account TEXT,identity TEXT,archive TEXT PRIMARY KEY,archived_at TEXT);
 CREATE TABLE IF NOT EXISTS codex_usage_config_versions(account TEXT PRIMARY KEY, revision INTEGER NOT NULL);
 CREATE TRIGGER IF NOT EXISTS track_codex_usage_config AFTER UPDATE OF config,enabled ON agent_environments
 WHEN NEW.agent_id='codex' AND (OLD.config IS NOT NEW.config OR OLD.enabled<>NEW.enabled)
 BEGIN INSERT INTO codex_usage_config_versions VALUES(NEW.id,1) ON CONFLICT(account) DO UPDATE SET revision=revision+1; END;
 `);
 if(accountIndexState!=='ready')return;
 if(!accountIndex(db.name))initCollectorTables(db);
 // Accounts collected before day versions have no generation marker. Seed
 // exactly once. A rebuild or a source replacement still rotates the marker.
 db.exec(`INSERT OR IGNORE INTO codex_usage_day_versions(account,day,revision)
   SELECT account,'*',hex(randomblob(16)) FROM codex_usage_snapshots WHERE initialized=1`);
 // Deleted providers no longer appear in the collector's inventory. Only a
 // valid catalog authorizes discarding their pending exports, never the ledger.
 db.transaction(()=>{
  if(!db.prepare("SELECT 1 FROM settings WHERE key='agent_management_codex'").get())return;
  const stale=db.prepare("SELECT account FROM codex_usage_csv_pending WHERE account GLOB 'provider:*'").pluck().all() as string[];
  const remove=db.prepare('DELETE FROM codex_usage_csv_pending WHERE account=?');
  for(const account of stale)if(providerRemoved('codex',account.slice(9)))remove.run(account);
 })();
}

export function initCollectorTables(db:ReturnType<typeof getDb>){
 db.exec(`
 CREATE INDEX IF NOT EXISTS codex_usage_seen_only ON codex_usage_records(account,seen_day) WHERE day IS NULL;
 CREATE TABLE IF NOT EXISTS codex_usage_day_versions(account TEXT,day TEXT,revision TEXT NOT NULL,PRIMARY KEY(account,day)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS codex_usage_conflicts(account TEXT,event_id BLOB,observed TEXT,detected_at TEXT,PRIMARY KEY(account,event_id)) WITHOUT ROWID;

 CREATE TABLE IF NOT EXISTS codex_usage_snapshots(account TEXT PRIMARY KEY,initialized INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS codex_usage_archived_aggregates(account TEXT NOT NULL,event_key TEXT NOT NULL,PRIMARY KEY(account,event_key));
 CREATE TABLE IF NOT EXISTS codex_usage_events(account TEXT NOT NULL,event_key TEXT NOT NULL,day TEXT NOT NULL,cwd TEXT NOT NULL,model TEXT,tier TEXT,tokens TEXT NOT NULL,PRIMARY KEY(account,event_key));
 CREATE INDEX IF NOT EXISTS codex_usage_days ON codex_usage_events(account,day);
 CREATE TABLE IF NOT EXISTS codex_usage_status(account TEXT PRIMARY KEY,checked_at TEXT,error TEXT,partial INTEGER NOT NULL DEFAULT 1);
 CREATE TABLE IF NOT EXISTS codex_usage_rule_versions(account TEXT PRIMARY KEY,version INTEGER NOT NULL,state TEXT NOT NULL,retry_at TEXT);
 CREATE TABLE IF NOT EXISTS codex_usage_scan_boundary(account TEXT PRIMARY KEY,started_at TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS codex_usage_sources(account TEXT PRIMARY KEY,identity TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS codex_usage_progress(account TEXT PRIMARY KEY,data TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS codex_usage_ledger(account TEXT PRIMARY KEY,baseline_at TEXT,last_day TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS codex_usage_dedup_status(account TEXT PRIMARY KEY,ready INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS codex_usage_file_checkpoints(account TEXT NOT NULL,file_id TEXT NOT NULL,checkpoint TEXT NOT NULL,PRIMARY KEY(account,file_id));
 CREATE INDEX IF NOT EXISTS codex_usage_target_checkpoints ON codex_usage_file_checkpoints(account,lower(json_extract(checkpoint,'$.settings[8]'))) WHERE json_valid(checkpoint);
 CREATE TABLE IF NOT EXISTS codex_usage_csv_pending(account TEXT PRIMARY KEY,from_day TEXT NOT NULL,revision INTEGER NOT NULL);
`);
 initUsageTimeStorage(db);
 initQuotaLedger(db);

 if(!(db.prepare('PRAGMA table_info(codex_usage_rule_versions)').all() as {name:string}[]).some(column=>column.name==='reason'))db.exec('ALTER TABLE codex_usage_rule_versions ADD COLUMN reason TEXT');
 if(!(db.prepare('PRAGMA table_info(codex_usage_dedup_status)').all() as {name:string}[]).some(column=>column.name==='hour_backfilled'))db.exec('ALTER TABLE codex_usage_dedup_status ADD COLUMN hour_backfilled INTEGER NOT NULL DEFAULT 0');
}
function matchesLegacyProviderSource(id:string,stored:string,identity:string):boolean {
 try {
  const old=JSON.parse(stored),current=JSON.parse(identity);
  if(old[0]!==current[0]||!current[1]||old[1]!==current[1])return false;
  if(Array.isArray(old[2])){
   const entry=old[2].find((row:unknown)=>Array.isArray(row)&&row[0]===id&&row[1]===current[1]);
   // A verified publication can disambiguate the old multi-engine signature.
   return !!entry&&(entry[2]===current[2]||entry[2]===null&&!usesUsageDatabase(getDb())&&dailyManifest(id)?.source===identity);
  }
  if(old[2]!==null||!current[2])return false;
  // Before wallet discovery a provider could publish an empty ledger with
  // no endpoint. Without native directories a full replay can never rotate it.
  const db=getDb();
  return !['records','events','archived_aggregates','unassigned','file_checkpoints','origins','conflicts','intervals']
   .some(table=>db.prepare(`SELECT 1 FROM codex_usage_${table} WHERE account=? LIMIT 1`).get(id));
 } catch {return false;}
}

export async function collectAccountUsage(id:string,options:{rebuild?:boolean;preserveExisting?:boolean;nativeId?:string;deferExport?:boolean;resident?:boolean}={}):Promise<void>{
 if(!options.rebuild&&!options.nativeId&&pending.has(id))return pending.get(id)!;
 while(pending.has(id))await pending.get(id)!.catch(()=>{});
 if(options.rebuild&&hourlyPending.has(id)){controllers.get('hourly:'+id)?.abort();await hourlyPending.get(id);}
 const task=(async()=>{
  const db=getDb(),e=getCodexEnvironment(id);if(!e.enabled&&!options.rebuild&&!options.nativeId)return;
  const identity=usageIdentity(e);
  const configVersion=()=>db.prepare('SELECT revision FROM codex_usage_config_versions WHERE account=?').pluck().get(id)??0;
  const generation=configVersion();
  let source=db.prepare('SELECT identity FROM codex_usage_sources WHERE account=?').get(id) as {identity:string}|undefined;
  if(source&&source.identity!==identity&&e.kind==='provider'){
   // Older shared Claude aliases recorded an empty home before the first scan failed.
   // Repair only that placeholder, without erasing provenance or accepting a moved source.
   const emptyAlias=e.provider?.startsWith('_claude_') && source.identity===JSON.stringify(['provider','',null])
    && !db.prepare('SELECT 1 FROM codex_usage_records WHERE account=? LIMIT 1').get(id)
    && !db.prepare('SELECT 1 FROM codex_usage_ledger WHERE account=?').get(id);
   if(emptyAlias || matchesLegacyProviderSource(id,source.identity,identity)) {
    db.prepare('UPDATE codex_usage_sources SET identity=? WHERE account=?').run(identity,id);
    source={identity};
   }
  }
  const rotating=!!source&&source.identity!==identity;
  if(rotating){
   if(options.nativeId||options.preserveExisting)throw Error('账号历史来源已变化，原始历史已保留');
   // Build under a private replay database. Move the old generation only in
   // the transaction that publishes a complete replacement.
   options={...options,rebuild:true};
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
  let replay:ReturnType<typeof openUsageReplay>|undefined,discard=false;
  let phase='准备',stageNumber=0;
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
   const repairProjection=initialized&&dedupStatus?.ready!==1&&!options.nativeId&&!rebin;
   const incremental=!options.rebuild&&!rebin&&!options.nativeId;
   // Every cursor mutation clears this volatile generation in its transaction.
   // A miss (including scanner restart) seeds from SQLite before any scan.
   const bank=options.resident&&usageEngine&&incremental&&!repairProjection&&
     mode==='daily'&&accountIndex(db.name);
   const generationOf=()=>bank?db.prepare('SELECT token FROM account_ram.scan_generation WHERE account=?').pluck().get(id) as string|undefined:undefined;
   let parent=generationOf();
   const readCursors=()=>db.prepare('SELECT file_id,checkpoint FROM codex_usage_file_checkpoints WHERE account=? LIMIT 20000')
    .all(id) as Array<{file_id:string;checkpoint:string}>;
   let checkpointRows=incremental&&!repairProjection&&!parent?readCursors():[];
   const decode=()=>Object.fromEntries(checkpointRows.map(row=>[row.file_id,JSON.parse(row.checkpoint)]));
   let checkpoints=incremental?decode():undefined;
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
    origins:rotating?{}:usageOrigins(id),includeEvents:true,rebuildEvents:repairProjection,
    native_id:options.nativeId,checkpoints,reconcile:!!options.preserveExisting,save_checkpoints:!options.nativeId};
   const commandOptions={resident:options.resident&&incremental&&mode==='daily'?id:undefined,timeoutMs:mode!=='daily'?300000:120000,maxOutputBytes:256*1024*1024,signal:controller.signal};
   const scanStartedAt=new Date().toISOString();
   if(commandOptions.resident)console.info('Usage scan started',usageEngine?'rust':'python',scanStartedAt);
   const started=performance.now();let sent=0,received=0;
   const scan=async (parameters:Record<string,unknown>)=>{
    const body=JSON.stringify({...input,...parameters});
    const payload=body.length>65536
     ?JSON.stringify({compressed:deflateSync(body,{level:1}).toString('base64')}):body;
    const raw=await (e.kind==='account'?accountCommandInput(environmentConnection(e),USAGE_SCAN,payload,commandOptions):localCommandInput(USAGE_SCAN,payload,commandOptions));
    sent+=Buffer.byteLength(payload);received+=Buffer.byteLength(raw);
    const response=JSON.parse(raw);
    // Conflict evidence may only come from the local comparison.
    delete response.conflicts;
    return response;
   };
   if(options.rebuild||rebin)replay=openUsageReplay(db,id,JSON.stringify([identity,generation,input.origins,timezone,input.checkpoint_version,input.reconcile,rebin,previousTimezone,baseline]),timezone);
   let bytes=0,newErrors=0;
   const lastProgress=db.prepare('SELECT data FROM codex_usage_progress WHERE account=?').pluck().get(id) as string|undefined;
   const lastHistory=lastProgress?JSON.parse(lastProgress).history:null;
   for(;;){
   if(controller.signal.aborted)throw Error('Stopped');
   phase='扫描';stageNumber++;
   let result;
   const cursorGeneration=bank?randomUUID():undefined;
   if(targeted){
    result=await scan({target_candidates:true,target_checkpoints:Object.fromEntries(targetCheckpoints.map(row=>[row.file_id,JSON.parse(row.checkpoint)]))});
    if(result.candidates_truncated)result=await scan({known_events:knownEvents()});
    else {
     if(!Array.isArray(result.candidates)||result.candidates.length>USAGE_EVENT_LIMIT)throw Error('Target usage candidates unavailable');
     const resolved=resolveTargetUsage(db,id,result.candidates);
     result=resolved?{...result,...resolved}:await scan({known_events:knownEvents()});
    }
   }else if(incremental||replay){
    if(replay||!checkpoints||repairProjection){
     result=await scan({candidate_page:true,checkpoints:replay?.checkpoints??checkpoints,replay:!!replay});
    }else{
     const page={candidate_page:true,replay:false};
     if(parent){
      result=await scan({...page,cursor_parent:parent,cursor_generation:cursorGeneration});
      if(result.cursor_miss||result.more||result.inventory_ids){
       checkpointRows=readCursors();
       checkpoints=decode();
       if(result.cursor_miss)result=undefined;
      }
     }
     if(!result){
      const seed=cursorGeneration&&checkpointRows.reduce((n,row)=>n+row.checkpoint.length+70,0)<=4*1024*1024;
      result=await scan(seed?{...page,checkpoints,cursor_generation:cursorGeneration}:{...page,...scanCheckpoints(checkpoints)});
     }
     if(parent&&parent!==generationOf())throw Error('Stale usage scan');
     parent=undefined;
     if(result.changed_buckets!==undefined){
      const changed=result.changed_buckets;
      if(!Array.isArray(changed)||!changed.length||changed.length>256||
         !changed.every(key=>typeof key==='string'&&/^[a-f0-9]{2}$/.test(key)))throw Error('Invalid inventory digest');
      result=await scan({...page,...scanCheckpoints(checkpoints,changed)});
      // A second concurrent inventory change falls back to the exact,
      // full checkpoint protocol. No probe has committed any usage.
      if(result.changed_buckets!==undefined)result=await scan({...page,checkpoints});
     }
    }
    phase='检查回执';
    if(result.candidates!==undefined){
     if(!Array.isArray(result.candidates)||result.candidates_truncated||result.candidates.length>8192)throw Error('Invalid usage page');
     const eligible=repairProjection&&baseline
      ?result.candidates.filter((event:{at:string})=>Date.parse(event.at)>Date.parse(baseline)):result.candidates;
     const resolved=resolveTargetUsage(db,rotating?'archival-stage:'+id:id,eligible,!!replay);
     if(!resolved)throw Error('历史计数超限');
     // Legacy counters already include pre-baseline requests. Recover their
     // projections without charging them or registering new identities.
     if(repairProjection){
      const projection=resolveTargetUsage(db,id,result.candidates,true);
      if(!projection)throw Error('历史计数超限');
      resolved.events=projection.events;
     }
     Object.assign(result,resolved);
    }else if(replay){replay.close(true);replay=undefined;}
   }else result=await scan({known_events:knownEvents()});
   if(rebin&&result.events_truncated)throw Error('Incomplete timezone rebin');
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
   if(rebin&&!replay&&(!Array.isArray(result.matched_rows)||result.matched_rows.length>50000||result.matched_rows.some((r:MatchedUsage)=>typeof r.legacy!=='boolean'||!/^\d{4}-\d{2}-\d{2}$/.test(r.day)||typeof r.cwd!=='string'||r.cwd.length>4096||!Number.isSafeInteger(r.requests)||r.requests<1||!r.tokens||tokenFields.some(k=>r.tokens[k]!==null&&(!Number.isFinite(r.tokens[k])||r.tokens[k]!<0)))))throw Error('Invalid timezone reconciliation');
   if(!Array.isArray(result.events)||result.events.length>USAGE_EVENT_LIMIT||result.events.some((event:any)=>!/^\w{64}$/.test(event.key)||event.legacy_key!=null&&!/^[a-f0-9]{64}$/.test(event.legacy_key)||!/^\d{4}-\d{2}-\d{2}$/.test(event.day)||event.at!=null&&(typeof event.at!=='string'||!Number.isFinite(Date.parse(event.at)))||event.hour!=null&&(!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):00:00(?:Z|[+-]\d{2}:\d{2})$/.test(event.hour)||!event.hour.startsWith(event.day))||!inWindow(event.day)||typeof event.cwd!=='string'||event.cwd.length>4096||[event.provider,event.model,event.tier].some(v=>v!=null&&(typeof v!=='string'||v.length>120))||!event.tokens||tokenFields.some(k=>event.tokens[k]!==null&&(!Number.isFinite(event.tokens[k])||event.tokens[k]<0))))throw Error('Invalid deduplication response');
   if(options.preserveExisting&&(result.events_truncated||result.events.length!==count||result.events.some((event:any)=>!event.hour)||previousTimezone!==timezone))throw Error('历史重读不完整');
   if((options.rebuild||replay)&&(result.events_truncated||result.events.length!==count||result.events.some((event:any)=>!event.hour)||(!replay&&result.errors&&count===0)))throw Error('Rebuild incomplete');
   let nextCheckpoints=Object.entries(result.checkpoints??{});
   if(nextCheckpoints.length>20000||nextCheckpoints.some(([key,value])=>!/^[a-f0-9]{64}$/.test(key)||!value||typeof value!=='object'||JSON.stringify(value).length>8192))throw Error('Invalid usage checkpoints');
   const current=getCodexEnvironment(id);if(configVersion()!==generation||(!current.enabled&&!options.rebuild&&!options.nativeId)||usageIdentity(current)!==identity){if(options.rebuild||options.nativeId)throw Error('Environment changed');return;}
   // Only the collection worker mutates these ledgers. Verify and load archived
   // totals before the write transaction so readers and unrelated writers can proceed.
   if(result.progress)bytes+=result.progress.bytes_read??0;
   const previousCursors=replay?.checkpoints??checkpoints;
   if(result.more&&(!result.progress?.bytes_read||!nextCheckpoints.some(([key,value])=>
    JSON.stringify(previousCursors?.[key])!==JSON.stringify(value))))throw new ReplayFailure('扫描中断 · 文件游标未推进');
   const more=!!result.more;
   // Each page starts again at the first file and counts earlier pages'
   // newly written checkpoints as carried. They are new for this entire run.
   if(incremental){
    newErrors+=Math.max(0,(result.errors??0)-(result.carried_errors??0));
    result.carried_errors=Math.max(0,(result.errors??0)-newErrors);
   }
   if(replay){
    phase='暂存';
    if(result.conflicts?.length)throw new ReplayFailure('历史请求的 Token 计数冲突');
    replay.append(result.events,nextCheckpoints,result.file_ids,result.invalidated);
    if(more)continue;
    discard=true;
    if(!result.inventory_complete)throw new ReplayFailure('扫描中断 · 文件盘点不完整');
    phase='汇总';
    const totals=replay.prepare();
    if(rebin)result.matched_rows=replay.matches();
    if(result.errors&&!totals.length)throw new ReplayFailure('扫描中断 · 无可验证回执');
    result.rows=totals.map(row=>({...row,tokens:JSON.parse(row.tokens),requests:JSON.parse(row.tokens).requests}));
    events.length=0;result.events=[];
    nextCheckpoints=Object.entries(replay.checkpoints);
   }
   if(result.progress){
    result.progress.bytes_read=bytes;
    result.progress.pages=stageNumber;
    result.progress.elapsed_ms=Math.round(performance.now()-started);
    result.progress.transfer_bytes=sent+received;
    result.progress.errors=result.errors??0;
    result.progress.carried_errors=result.carried_errors??0;
    result.progress.history=lastHistory;
    if((replay||!initialized)&&result.inventory_complete&&!more){
      const dates=(result.rows as {day:string}[]).map(row=>row.day).sort();
      const bounds={first_day:dates[0]??null,last_day:dates.at(-1)??null};
      result.progress.history={...bounds,verified_at:new Date().toISOString(),partial:!!result.partial};
    }
   }
   if(rotating&&(result.partial||result.errors||result.events_truncated||result.progress?.roots_available===0))throw new ReplayFailure('新来源基线不完整');
   phase='核对';
   if(options.preserveExisting&&source&&source.identity!==identity)throw new ReplayFailure('校验中断 · 账号来源已变化');
   if(options.preserveExisting)assertUsageRebuildPreserves(db,id,replay?null:result.events);
   const unassigned=rebin?planUnassignedUsage(id,previousTimezone,result.matched_rows):[];
   const archived=new Map<string,Map<string,{tokens:string}>>();
   const usageKey=(row:{day:string;cwd:string;model:string|null;tier:string|null;tokens:Record<string,number|null>})=>
    JSON.stringify([row.day,row.cwd,row.model,row.tier,tokenFields.map(k=>row.tokens[k]===null?0:1).join('')]);
   const lookup=db.prepare('SELECT tokens FROM codex_usage_events WHERE account=? AND event_key=?');
   if(!options.rebuild&&!rebin){
    for(const row of result.rows){
     const historicalDay=row.day;
     if(historicalDay>=previousDay||archived.has(historicalDay)||lookup.get(id,usageKey(row)))continue;
     const nextDay=new Date(Date.parse(historicalDay+'T00:00:00Z')+86400000).toISOString().slice(0,10);
     archived.set(historicalDay,new Map(usageAggregates(id,historicalDay,nextDay).map(entry=>[entry.event_key,entry])));
    }
   }
   phase='提交';
   db.transaction(()=>{
    if(configVersion()!==generation)throw Error('Environment changed');
    const writable=writableRecords(db);
    if(rotating){
     reopenDates(db,id);
     const archive='archived:'+randomUUID();
     db.prepare('INSERT INTO codex_usage_archives VALUES(?,?,?,?)').run(id,source!.identity,archive,new Date().toISOString());
     for(const suffix of ['records','snapshots','archived_aggregates','events','status','scan_boundary','progress','ledger','dedup_status','unassigned','file_checkpoints','origins','sources','rule_versions','csv_pending','conflicts','intervals','day_versions']){
      db.prepare('UPDATE '+(suffix==='records'?writable:'codex_usage_'+suffix)+' SET account=? WHERE account=?').run(archive,id);
     }
    }
    if(!source||rotating)db.prepare('INSERT OR REPLACE INTO codex_usage_sources VALUES(?,?)').run(id,identity);
    if(options.rebuild){
     if(accountIndex(db.name))db.prepare('DELETE FROM usage_partitions WHERE account=?').run(id);
     db.prepare('DELETE FROM '+writable+' WHERE account=?').run(id);
     for(const table of ['codex_usage_snapshots','codex_usage_archived_aggregates','codex_usage_events','codex_usage_status','codex_usage_scan_boundary','codex_usage_progress','codex_usage_ledger','codex_usage_dedup_status','codex_usage_unassigned','codex_usage_file_checkpoints'])db.prepare(`DELETE FROM ${table} WHERE account=?`).run(id);
     db.prepare('INSERT OR REPLACE INTO codex_usage_sources VALUES(?,?)').run(id,identity);
    }
    // Request identities and aggregates commit together. Missing/truncated files
    // never retract recorded consumption; repeated/forked records cannot add it.
    if(rebin){
     const retain=db.prepare('INSERT OR IGNORE INTO codex_usage_unassigned VALUES(?,?,?,?,?,?,?,?)');
     for(const row of unassigned)retain.run(...row);
     db.prepare('DELETE FROM codex_usage_archived_aggregates WHERE account=?').run(id);
     db.prepare('DELETE FROM codex_usage_events WHERE account=?').run(id);
    }
    if(rebin)reopenDates(db,id);
    else if(repairProjection)reopenDates(db,id,new Set(result.events.map((event:{day:string})=>event.day)));
    replay?.publish();
    const record=db.prepare(rebin?'INSERT INTO '+writable+'(account,event_id,seen_day,timezone) VALUES(?,?,?,?) ON CONFLICT(account,event_id) DO UPDATE SET seen_day=excluded.seen_day,timezone=excluded.timezone':'INSERT INTO codex_usage_event_ids(account,event_id,day,timezone) VALUES(?,?,?,?)');
    for(const event of events)for(let i=0;i<event.keys.length;i+=32)record.run(id,event.keys.subarray(i,i+32),event.day,timezone);
    const insert=db.prepare('INSERT OR REPLACE INTO codex_usage_events VALUES(?,?,?,?,?,?,?)');
    for(const row of result.rows){
     const key=usageKey(row);
     const previous=(lookup.get(id,key) as {tokens:string}|undefined)??archived.get(row.day)?.get(key);
     const old=previous?JSON.parse(previous.tokens):null;
     const tokens=old?Object.fromEntries(tokenFields.map(k=>[k,old[k]==null||row.tokens[k]===null?null:old[k]+row.tokens[k]])):row.tokens;
     insert.run(id,key,row.day,row.cwd,row.model||null,row.tier||null,JSON.stringify({...tokens,requests:row.requests+(old?.requests??0)}));
    }
    const eventInsert=db.prepare('INSERT INTO codex_usage_dedup_events(account,event_key,day,cwd,model,tier,provider,tokens,hour,at) VALUES(?,?,?,?,?,?,?,?,?,?)');
    for(const event of result.events)eventInsert.run(id,event.key,event.day,event.cwd,event.model||null,event.tier||null,event.provider||null,JSON.stringify({
      ...event.tokens,_timezone:timezone,...event.legacy_key?{_legacy_key:event.legacy_key}:{},
      ...typeof event.request_key==='string'&&/^[a-f0-9]{64}$/.test(event.request_key)?{_request_key:event.request_key}:{},
      _turn:typeof event.turn==='string'?event.turn.slice(0,200):null,_session:typeof event.session==='string'?event.session.slice(0,200):null,
    }),event.hour||null,event.at||null);
    const inventory: unknown = result.inventory_ids;
    if(incremental && (result.inventory_complete || !result.partial && !result.errors) && !result.events_truncated &&
       Array.isArray(inventory) && inventory.length>0 && inventory.length<=20000 &&
       inventory.length===result.progress?.files_complete && inventory.length===result.progress?.history_files &&
       inventory.every(key=>typeof key==='string' && /^[a-f0-9]{64}$/.test(key))){
      const live = new Set(inventory);
      const remove = db.prepare('DELETE FROM codex_usage_file_checkpoints WHERE account=? AND file_id=? AND checkpoint=?');
      for(const row of checkpointRows) if(!live.has(row.file_id))remove.run(id,row.file_id,row.checkpoint);
    }
    if(!result.events_truncated&&nextCheckpoints.length){
     const save=db.prepare('INSERT OR REPLACE INTO codex_usage_file_checkpoints VALUES(?,?,?)');
     for(const [key,value] of nextCheckpoints)save.run(id,key,JSON.stringify(value));
    }
    if(cursorGeneration&&result.cursor_generation===cursorGeneration&&!more&&!result.events_truncated)
     db.prepare('INSERT OR REPLACE INTO account_ram.scan_generation VALUES(?,?)').run(id,cursorGeneration);
    if(result.conflicts?.length){
     const save=db.prepare('INSERT OR IGNORE INTO codex_usage_conflicts VALUES(?,unhex(?),?,?)');
     for(const {key,tokens} of result.conflicts)save.run(id,key,JSON.stringify(tokens),new Date().toISOString());
    }
    const invalidate=db.prepare('INSERT OR REPLACE INTO codex_usage_day_versions VALUES(?,?,?)');
    if(options.rebuild||rebin||repairProjection||!initialized)invalidate.run(id,'*',randomUUID());
    else for(const day of requestsPerDay.keys())invalidate.run(id,day,randomUUID());
    const firstChangedDay=events.map(event=>event.day).sort()[0];
    if(options.deferExport&&(options.rebuild||rebin||missedDays||mode==='full'))markUsageCsvPending(id,'0001-01-01');
    else if(firstChangedDay&&(options.deferExport||options.nativeId||more||firstChangedDay<previousDay))markUsageCsvPending(id,firstChangedDay);
    if(options.nativeId)return;
    db.prepare('INSERT INTO codex_usage_dedup_status(account,ready) VALUES(?,?) ON CONFLICT(account) DO UPDATE SET ready=excluded.ready').run(id,!result.events_truncated&&(!repairProjection||!more)&&(mode==='full'||dedupStatus?.ready===1)?1:0);
    if(options.rebuild)db.prepare('UPDATE codex_usage_dedup_status SET hour_backfilled=1 WHERE account=?').run(id);
    // A previously recorded bad line must not pin every future scan in
    // catchup. Only a complete inventory with no new failures can advance.
    const conflicts=db.prepare('SELECT 1 FROM codex_usage_conflicts WHERE account=? LIMIT 1').get(id);
    if(conflicts){
     result.partial=true;
     if(result.progress)result.progress.issues={...result.progress.issues,conflicting_receipts:1};
    }
    const onlyCarried=!newErrors&&!conflicts&&result.inventory_complete&&!more&&result.errors>0&&result.errors===result.carried_errors;
    db.prepare('INSERT INTO codex_usage_ledger(account,baseline_at,last_day,timezone) VALUES(?,?,?,?) ON CONFLICT(account) DO UPDATE SET last_day=excluded.last_day,timezone=excluded.timezone').run(id,baseline,previousLedger&&(result.events_truncated||!onlyCarried&&(result.partial||result.errors))?previousLedger.last_day:day,timezone);
    db.prepare('INSERT OR REPLACE INTO codex_usage_snapshots VALUES(?,1)').run(id);
    if(options.rebuild||!initialized)db.prepare("INSERT OR REPLACE INTO codex_usage_rule_versions(account,version,state,retry_at,reason) VALUES(?,?,?,?,NULL)").run(id,USAGE_RULE_VERSION,options.preserveExisting&&result.partial?'ready_partial':'ready',options.preserveExisting&&result.partial?new Date(Date.now()+86400000).toISOString():null);
    const ruleState=db.prepare('SELECT state FROM codex_usage_rule_versions WHERE account=?').get(id) as {state:string}|undefined;
    const historicalIncomplete=mode==='daily'&&prior?.error==='部分记录不可读取或缺少统计字段'&&ruleState?.state!=='ready_partial';
    db.prepare('INSERT OR REPLACE INTO codex_usage_status VALUES(?,?,?,?)').run(id,new Date().toISOString(),result.errors||historicalIncomplete?'部分记录不可读取或缺少统计字段':null,result.partial||result.errors||historicalIncomplete?1:0);
    if(!more&&!result.events_truncated&&(onlyCarried||!result.partial&&!result.errors))db.prepare('INSERT OR REPLACE INTO codex_usage_scan_boundary VALUES(?,?)').run(id,scanStartedAt);
    if(result.progress?.history&&!initialized&&!replay&&!more){
     const bounds=db.prepare('SELECT min(day) first_day,max(day) last_day FROM codex_usage_events WHERE account=?').get(id);
     Object.assign(result.progress.history,bounds);
    }
    if(result.progress)db.prepare('INSERT OR REPLACE INTO codex_usage_progress VALUES(?,?)').run(id,JSON.stringify(result.progress));
   })();
   if(more&&incremental){Object.assign(checkpoints!,result.checkpoints);continue;}
   const rebuild=!!options.rebuild||rebin||missedDays||mode==='full';
   phase='发布 CSV';
   if(!options.nativeId&&!options.deferExport)exportUsageCsv(id,{rebuild});
   if(options.nativeId&&(result.errors||result.partial||result.events_truncated))throw Error('最后的账号用量不完整，原始历史已保留');
   break;
   }
  }catch(error){if(error instanceof ReplayFailure)discard=true;
   const message=error instanceof Error&&error.message==='历史目录无法独立归属'?'历史目录与其他 Engine 共用或无法确认，未统计以避免重复':'采集失败，保留上次成功数据';
   if(options.preserveExisting){
    const reasons=new Set(['历史重读不完整','历史记录存在未归属数据','历史请求身份不完整','重读请求身份重复','部分历史请求无法从原始文件中找到','历史请求的归属或 Token 与缓存不一致','历史计数不可验证','历史计数超限','历史请求身份缺失','历史聚合无法核对']);
    const reason=error instanceof ReplayFailure||error instanceof Error&&reasons.has(error.message)?error.message:`无法完整扫描或验证原始历史（${phase}，第 ${stageNumber} 批）`;
    if(error instanceof RetainedUsage && replay){
     annotateUsageIssues(db,id,replay.checkpoints);
     throw Object.assign(error,{statusCode:409});
    }
    throw Object.assign(Error(reason),{statusCode:409});
   }
   if(options.nativeId)throw Error('最后的账号用量无法完整核对，原始历史已保留');
   if(rotating)return;
   if(options.rebuild)throw Object.assign(Error(message),{statusCode:409});
   db.prepare('INSERT INTO codex_usage_status(account,error,partial) VALUES(?,?,1) ON CONFLICT(account) DO UPDATE SET error=excluded.error,partial=1').run(id,message);}
  finally{controllers.delete(id);replay?.close(discard);}
 })();pending.set(id,task);try{await task;}finally{pending.delete(id);}
}
// Re-run after merging reused dates. Quota can advance even without new receipts.
export function applyReportQuota(report:{rows:(Metrics & {date:string;hour?:string|null;models:Metrics[]})[];
 quota_hours?:QuotaHour[];quota_range?:{identity_changes?:number;start:string|null}},hourly:boolean,truncated:boolean){
 const samples=truncated||report.quota_range?.identity_changes?[]:report.quota_hours??[];
 if(usageEngine&&report.rows.every(r=>r.models.length)){
  const data=usageEngine.allocatePeriod(JSON.stringify({
   samples:samples.filter(s=>!s.legacy).map(s=>[hourly?s.hour:s.hour.slice(0,10),s.quota]),
   rows:report.rows.map(r=>[hourly?r.hour??'':r.date,r.models.map(m=>m.estimated_usd)])
  }));
  const {rows,complete}=JSON.parse(data) as {rows:[number|null,number|null,(number|null)[]][];complete:boolean};
  report.rows.forEach((r,i)=>{
   const [rate,q,items]=rows[i];
   r.actual_quota=q;r.usd_per_quota_point=rate??undefined;
   r.models.forEach((m,j)=>{m.actual_quota=items[j];m.usd_per_quota_point=items[j]==null?undefined:rate??undefined;});
  });
  return complete;
 }
 const observed=assignPeriodQuota(report.rows,samples,(date,hour)=>hourly?hour??'':date);
 for(const row of report.rows){
  for(const model of row.models){
   const share=model.actual_quota;
   if(share==null)continue;
   const key=hourly?row.hour??'':row.date;
   observed.set(key,(observed.get(key)??0)-share);
  }
 }
 // Periods without priced usage have no project denominator.
 return [...observed.values()].every(value=>Math.abs(value)<1e-8);
}
export function addBreakdown(a:TokenCostBreakdown|undefined,b:TokenCostBreakdown):TokenCostBreakdown{
 return a?{input:a.input+b.input,cache:a.cache+b.cache,output:a.output+b.output,reasoning:a.reasoning===null||b.reasoning===null?null:a.reasoning+b.reasoning}:{...b};
}
type OfficialApiEstimate=ReferencedCost&{amount:number;coverage:{covered:number;total:number};breakdown:TokenCostBreakdown};
// A missing price on one receipt must not discard other priced requests in the bucket.
function applyUsdEstimate(model:ModelUsage,estimate:OfficialApiEstimate|undefined){
 const total=model.usd_coverage.total;
 const priced=estimate&&estimate.coverage.total<=total&&estimate.coverage.covered>0?estimate:undefined;
 model.estimated_usd=priced?.amount??null;
 model.usd_breakdown=priced?.breakdown;
 model.usd_coverage.covered=priced?.coverage.covered??0;
 if(priced)mergeReferences(model,priced);
}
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
const sparkModel='gpt-5.3-codex-spark';
// Spark has no public tariff. Only subscription report estimates may use the
// GPT-5.3-Codex reference price (USD per million tokens), never wallet charges.
// https://developers.openai.com/api/docs/models/gpt-5.3-codex
function referencePrice(model:string|null,tier:string|null,tokens:Record<string,number|null>,unique:string|undefined,at:string){
 if(tokens.input_tokens===0&&tokens.cached_input_tokens===0&&tokens.output_tokens===0&&tokens.total_tokens===0){
  return {amount:0,breakdown:{input:0,cache:0,output:0,reasoning:0}};
 }
 if(tier&&!['default','standard','fast','priority'].includes(tier))return null;
 const missing=!model;
 const selected=model||unique;
 if(!selected?.startsWith('gpt-'))return null;
 const spark=selected===sparkModel&&!apiTariffAt('openai',selected,Date.parse(at));
 const reference=spark?'gpt-5.3-codex':selected;
 if(!missing&&!spark)return null;
 let cost=estimatePublicApiCost('openai',reference,at,tokens,undefined,tier);
 if(!cost&&spark&&(!tier||tier==='default'||tier==='standard')&&!apiTariffAt('openai',reference,Date.parse(at))){
  const breakdown=tokenPriceBreakdown(tokens,{input:1.75,cached:0.175,output:14});
  if(breakdown)cost={amount:breakdown.input+breakdown.cache+breakdown.output,breakdown};
 }
 if(!cost)return null;
 const reason:UsdReference['reason']=missing?'missing_model':'spark';
 return {...cost,usd_references:[{model:reference,reason,amount:cost.amount,requests:1}]};
}
// Only the closed part of a verified append can seed tiered pricing.
// Each entry is owned by the same bounded CSV prefix as the hourly fold.
type PriceFold={
 token:string;closed:unknown[][];tariffs:string;paths:Map<string,string>;
 daily:Map<string,OfficialApiEstimate>;hourly:Map<string,OfficialApiEstimate>;
};
const priceFolds=new WeakMap<object,PriceFold>();
function officialApiEstimates(id:string,timezone:string,rows:Array<Record<string,any>>,directoryFor:(path:string)=>{cwd:string},csv?:UsageCsvSnapshot){
 const hourly=new Map<string,OfficialApiEstimate>();
 const estimates=new Map<string,OfficialApiEstimate>(),tieredModels=new Map<string,Set<string|null>>();
 const now=Date.now(),rateAt=new Date(now).toISOString();
 const pricing=codexApiPricing(id,id==='native'?cachedEngineBalance(id).auth_mode:null);
 const subscription=id==='native'&&!pricing;
 const gateway=pricing&&!officialEndpoint(pricing.fields.baseUrl)&&!isOfficialDeepSeek(pricing.fields.baseUrl);
 const referenceModel=(model:string,at:string)=>gateway?deepseekReferenceId(officialModelId(model),Date.parse(at)):model;
 const key=(day:string,cwd:string,model:string|null)=>JSON.stringify([day,cwd,model]);
 const blank=():OfficialApiEstimate=>({amount:0,coverage:{covered:0,total:0},breakdown:{input:0,cache:0,output:0,reasoning:0 as number|null}});
 for(const row of rows){
  const estimateKey=key(row.day,row.cwd,row.model),estimate=estimates.get(estimateKey)??blank();
  estimate.coverage.total+=row.requests;
  const catalog=officialApiCatalog(row.model),at=row.at??rateAt;
  // A gateway variant needs the receipt time to select its historical prefix and peak rate.
  const model=catalog==='deepseek'&&row.at?referenceModel(row.model,at):row.model;
  const bands=model&&catalog?officialApiBands(catalog,model,row.tier,now):undefined;
  if(bands?.length===1&&bands[0].max_input_tokens==null){
   // A single-band tariff is safe for the already grouped counters.
   const cost=catalog?officialApiCost(catalog,model,at,row,row.tier):null;
   if(cost)addOfficialApiEstimate(estimate,cost,row.requests);
   else estimate.breakdown.reasoning=null;
  }else if(row.model&&(catalog==='deepseek'||bands?.length&&(bands[0].max_input_tokens!=null||bands.every(band=>band.min_input_tokens!=null)))){
   // Another speed for the same model can have a flat tariff already counted above.
   const tiers=tieredModels.get(row.model)??new Set<string|null>();
   tiers.add(row.tier);tieredModels.set(row.model,tiers);
  }else estimate.breakdown.reasoning=null;
  estimates.set(estimateKey,estimate);
 }
 if(tieredModels.size){
  const models=[...tieredModels.keys()],placeholders=models.map(()=>'?').join(',');
  const query=getDb().prepare(`SELECT day,hour,cwd,model,tier,tokens,at FROM codex_usage_dedup_events WHERE account=? ${subscription?"AND provider IS NOT 'native'":''} AND model IN (${placeholders}) AND day IN (SELECT value FROM json_each(?))`);
  const dates=new Set<string>(rows.map(r=>r.day));
  // Mixed flat and tiered speeds have a pre-priced daily subtotal. Keep
  // those, provider pricing and historical imports on the exact full pass.
  const candidate=csv&&dates.size===1&&dates.has(csv.day)&&!pricing&&models.every(model=>officialApiCatalog(model)==='openai')&&
   rows.every(row=>!tieredModels.has(row.model)||tieredModels.get(row.model)!.has(row.tier))
    ?csvPriceWindow(csv,id,liveMinuteRows):undefined;
  // A filtered stream cannot reuse offsets from the unfiltered minute list.
  const window=subscription&&candidate?.rows.some(row=>row[8]==='native')?undefined:candidate;
  const tariffs=window?JSON.stringify([...tieredModels].map(([model,tiers])=>
    [model,[...tiers].map(tier=>[tier,officialApiBands('openai',model,tier,now)])])):'';
  const last=window&&priceFolds.get(window.owner);
  const prior=window&&last&&last.token===window.parent&&last.tariffs===tariffs&&
    sealedRows(window.rows,last.closed).reuse&&[...last.paths].every(([path,cwd])=>directoryFor(path).cwd===cwd)?last:undefined;
  let position=prior?.closed.length??0;
  const paths=new Map(prior?.paths);
  const daily=new Map<string,OfficialApiEstimate>();
  if(prior){
   for(const [k,v] of prior.daily){
    const copy={...v,coverage:{...v.coverage,total:estimates.get(k)!.coverage.total}};
    daily.set(k,copy);
    estimates.set(k,copy);
   }
   for(const [k,v] of prior.hourly)hourly.set(k,{...v,coverage:{...v.coverage}});
  }
  function seal(){
   if(!window||paths.size>512||daily.size+hourly.size>2048||tariffs.length>65536)return;
   const copy=(source:Map<string,OfficialApiEstimate>)=>new Map([...source].map(([k,v])=>
    [k,{...v,coverage:{...v.coverage}}] as const));
   priceFolds.set(window.owner,{token:window.token,closed:window.rows.slice(0,window.closed),
    tariffs,paths,daily:copy(daily),hourly:copy(hourly)});
  }
  const events=csv&&csvPriceEvents(csv,id,dates,liveMinuteRows,position,subscription)||query.iterate(id,...models,JSON.stringify([...dates])) as Iterable<{
    day:string;hour:string|null;cwd:string;model:string;tier:string|null;tokens:string;at:string|null}>;
  for(const event of events){
   if(window&&position++===window.closed)seal();
   if(!event.model||!tieredModels.has(event.model))continue;
   const needsDailyPrice=tieredModels.get(event.model)?.has(event.tier);
   const tokens=typeof event.tokens==='string'?JSON.parse(event.tokens):event.tokens;
   if(typeof event.tokens==='string'&&(tokens._timezone??'UTC')!==timezone)continue;
   const cwd=directoryFor(event.cwd).cwd;
   const catalog=officialApiCatalog(event.model);
   const dailyKey=key(event.day,cwd,event.model);
   const estimate=estimates.get(dailyKey);
   if(window&&position<=window.closed){
    paths.set(event.cwd,cwd);
    if(estimate)daily.set(dailyKey,estimate);
   }
   const at=catalog==='deepseek'?event.at:rateAt;
   const model=catalog==='deepseek'&&at?referenceModel(event.model,at):event.model;
   const cost=catalog&&at?officialApiCost(catalog,model,at,tokens,event.tier):null;
   // Historical CSV rows may combine many short requests in one hour.
   // Reuse the same raw receipt pass as the daily context-band estimates.
   const bucket=JSON.stringify([event.day,event.hour,cwd,event.model]);
   const period=hourly.get(bucket)??blank();
   period.coverage.total++;
   if(cost)addOfficialApiEstimate(period,cost,1);
   hourly.set(bucket,period);
   if(!needsDailyPrice)continue; // A flat speed was already counted in the daily aggregate.
   if(estimate&&cost)addOfficialApiEstimate(estimate,cost,1);
   else if(estimate)estimate.breakdown.reasoning=null;
  }
  if(window&&position===window.closed)seal();
 }
 // Reprice only affected account-days. The request counters, not a CSV
 // subtotal, determine the long-context band. Never change the recorded model.
 const referenceDays=new Set<string>();
 if(getCodexEnvironment(id).kind!=='provider'&&!pricing&&
    (id!=='native'||cachedEngineBalance(id).auth_mode!=='api')&&rows.some(r=>!r.model||r.model===sparkModel)){
  const known=new Map<string,Set<string>>();
  for(const row of rows){
   if(row.model){
    const models=known.get(row.day)??new Set<string>();
    models.add(row.model);known.set(row.day,models);
   }
   if(!row.model||row.model===sparkModel&&!apiTariffAt('openai',sparkModel,now))referenceDays.add(row.day);
  }
  if(referenceDays.size){
   const sql=getDb().prepare(`SELECT day,hour,cwd,model,tier,tokens FROM codex_usage_dedup_events
    WHERE account=? ${subscription?"AND provider IS NOT 'native'":''} AND day IN (SELECT value FROM json_each(?)) AND (model IS NULL OR model='' OR model=?)`);
   const spark=apiTariffAt('openai',sparkModel,now)?'':sparkModel;
   const events=csv&&csvPriceEvents(csv,id,referenceDays,liveMinuteRows,0,subscription)||sql.iterate(id,JSON.stringify([...referenceDays]),spark) as Iterable<{
     day:string;hour:string|null;cwd:string;model:string|null;tier:string|null;tokens:string}>;
   for(const event of events){
    if(event.model&&event.model!==spark)continue;
    const tokens=typeof event.tokens==='string'?JSON.parse(event.tokens):event.tokens;
    if(typeof event.tokens==='string'&&((tokens._timezone??'UTC')!==timezone||(tokens.requests??1)!==1))continue;
    const cwd=directoryFor(event.cwd).cwd;
    const daily=estimates.get(key(event.day,cwd,event.model));
    if(!daily)continue;
    const bucket=JSON.stringify([event.day,event.hour,cwd,event.model]);
    const period=hourly.get(bucket)??blank();
    period.coverage.total++;hourly.set(bucket,period);
    const models=known.get(event.day);
    const cost=referencePrice(event.model,event.tier,tokens,models?.size===1?models.values().next().value:undefined,rateAt);
    if(!cost)continue;
    for(const target of [daily,period]){
     addOfficialApiEstimate(target,cost,1);
     if('usd_references' in cost)mergeReferences(target,cost);
    }
   }
  }
 }
 const catalogs=new Set(rows.flatMap(row=>{const catalog=officialApiCatalog(row.model);return catalog?[catalog]:[];}));
 const checked=[...catalogs].reduce<number|undefined>((latest,catalog)=>{
   const time=pricingSnapshot(catalog)?.checked;
   return time!==undefined&&(latest===undefined||time>latest)?time:latest;
  },undefined);
 return {estimates,hourly:{buckets:hourly,models:new Set(tieredModels.keys())},rateDate:checked?new Date(checked).toISOString().slice(0,10):undefined};
}
type ModelUsage=ReferencedCost&{model:string|null;tokens:Record<string,number|null>;estimated_credits:number|null;credit_coverage:{covered:number;total:number};estimated_usd:number|null;usd_coverage:{covered:number;total:number};usd_breakdown?:TokenCostBreakdown;cost_breakdown?:TokenCostBreakdown;api_cost?:ApiCost};
function accountApiEstimate(id:string,model:string|null,at:string|null,tokens:Record<string,number|null>|null){
 const authMode=id==='native'?cachedEngineBalance(id).auth_mode:null;
 if(!id.startsWith('provider:')&&authMode!=='api')return null;
 const pricing=codexApiPricing(id,authMode);
 if(!pricing||!at||!model||!tokens)return null;
 return codexApiEstimate(pricing,pricing.provider,model,null,at,tokens);
}
function accountRequestEventEstimates(id:string,days:Set<string>,directoryFor:ReturnType<typeof usageDirectoryPresenter>){
 const activity=new Map<string,UsageActivity>(),groups=new Map<string,ApiCost>(),models=new Map<string,ApiCost>();
 const authMode=id==='native'?cachedEngineBalance(id).auth_mode:null;
 if(!id.startsWith('provider:')&&authMode!=='api'||!days.size)return {groups,models,activity};
 const pricing=codexApiPricing(id,authMode),providerId=pricing?.provider;
 if(!pricing||!providerId)return {groups,models,activity};
 const query=id==='native'
  ?getDb().prepare('SELECT day,cwd,model,tier,at,tokens FROM codex_usage_dedup_events WHERE account=? AND day IN (SELECT value FROM json_each(?)) AND COALESCE(json_extract(tokens,\'$._timezone\'),\'UTC\')=COALESCE((SELECT timezone FROM codex_usage_ledger WHERE account=?),\'UTC\') ORDER BY at')
  :getDb().prepare('SELECT day,cwd,model,tier,at,tokens FROM codex_usage_dedup_events WHERE account=? AND provider=? AND day IN (SELECT value FROM json_each(?)) AND COALESCE(json_extract(tokens,\'$._timezone\'),\'UTC\')=COALESCE((SELECT timezone FROM codex_usage_ledger WHERE account=?),\'UTC\') ORDER BY at');
 const selected=JSON.stringify([...days]);
 const events=(id==='native'?query.iterate(id,selected,id):query.iterate(id,providerId,selected,id)) as Iterable<{day:string;cwd:string;model:string|null;tier:string|null;at:string|null;tokens:string}>;
 for(const event of events){
  if(!days.has(event.day))continue;
  const eventTokens=JSON.parse(event.tokens) as Record<string,number|null>;
  const requests=eventTokens.requests??1;
  const cost=requests===1&&Number.isFinite(Date.parse(event.at??''))
   ?codexApiEstimate(pricing,providerId,event.model,event.tier,event.at,eventTokens):null;
  const contribution={amount:cost?.amount??null,coverage:{covered:cost?.amount!=null?1:0,total:requests},breakdown:cost?.breakdown};
  const cwd=directoryFor(event.cwd).cwd;
  const groupKey=JSON.stringify([event.day,cwd]),group=groups.get(groupKey)??emptyApiCost();addApiCost(group,contribution);groups.set(groupKey,group);
  if(requests===1&&event.at){
   const latest=activity.get(groupKey)??{};
   recordActivity(latest,Date.parse(event.at));
   activity.set(groupKey,latest);
  }
  const modelKey=JSON.stringify([event.day,cwd,event.model]),model=models.get(modelKey)??emptyApiCost();addApiCost(model,contribution);models.set(modelKey,model);
 }
 return {groups,models,activity};
}
type UsageDateRange = { from?: string; to?: string };
const inUsageDateRange = (day: string, { from, to }: UsageDateRange) =>
 (!from || day >= from) && (!to || day <= to);

export const usageResponseRowLimit = 5000;
function readUsageInput(id: string,days?:ReadonlySet<string>,preview?:Manifest) {
 if(usesUsageDatabase(getDb()))return {csv:null,published:true,sqlDays:days};
 const projected=preview?undefined:pendingUsageProjection(id);
 const csv=preview?readDaily(preview,days,liveMinuteRows,days!==undefined):
   projected===undefined?safeUsageCsv(id,days):projected;
 // The native home survives a switch from managed API credentials to ChatGPT.
 // Keep API receipts in storage for historical key reconciliation only.
 if(csv&&id==='native'&&cachedEngineBalance(id).auth_mode!=='api'){
  csv.history=csv.history.filter(row=>row[8]!=='native');
  csv.current=csv.current.filter(row=>row[8]!=='native');
 }
 return {csv,published:projected===undefined};
}
type UsageInput = ReturnType<typeof readUsageInput> & {deferQuota?:boolean};

export function unavailableUsage(timezone=usageTimezone()){
 return {storage:databaseStorage(),initialized:false,checked_at:null,error:null,partial:true,progress:null,timezone,credit_rate_date:creditRateDate(),rows:[]};
}
export function cachedAccountUsage(id:string,input?:UsageInput,range:UsageDateRange={},rowLimit=usageResponseRowLimit){
 const db=getDb(),timezone=usageStoredTimezone(id),timezone_pending=timezone!==usageTimezone()?usageTimezone():null;
 const environment=getCodexEnvironment(id),basis=environment.kind==='provider'?'credits':'subscription',unassigned=unassignedUsage(id,basis);
 const source=db.prepare('SELECT identity FROM codex_usage_sources WHERE account=?').get(id) as {identity:string}|undefined;
 if(source&&source.identity!==usageIdentity(environment))return unavailableUsage(timezone);
 if(environment.kind==='provider'&&(!usageHome(environment)||providerHistoryIsShared(id,usageHome(environment))))return {storage:databaseStorage(),initialized:false,checked_at:null,error:'历史目录与其他 Engine 共用或无法确认，未统计以避免重复',partial:true,progress:null,timezone,credit_rate_date:creditRateDate(),rows:[]};
 const status=db.prepare('SELECT checked_at,error,partial FROM codex_usage_status WHERE account=?').get(id) as {checked_at:string|null;error:string|null;partial:number}|undefined;
 const rule=db.prepare('SELECT version,state,reason FROM codex_usage_rule_versions WHERE account=?').get(id) as {version:number;state:string;reason:string|null}|undefined;
 const ruleWarning=!rule||rule.version!==USAGE_RULE_VERSION?'统计规则已更新，历史缓存等待校验':rule.state==='retained'?`已保留旧账（${rule.reason}）`:rule.state==='blocked'?`历史缓存无法完整核对（${rule.reason||'原因未知'}），已保留旧数据；部分估算可能使用旧规则`:rule.state==='ready_partial'?'历史部分记录不可读取；已核对的数据已按新规则更新':rule.state==='pending'?'正在校验统计规则和历史缓存':null;
 const {csv,published}=input??readUsageInput(id);
 const fileBreakdown=status?.checked_at?csvUsageBreakdown(id,status.checked_at,timezone,csv):null;
 const directoryFor=usageDirectoryPresenter();
 const subscription=id==='native'&&cachedEngineBalance(id).auth_mode!=='api';
 // Only the collector can advance a day revision. Bound both the aggregate
 // lookup and receipt reconstruction to the dates replaced in this snapshot.
 const aggregates=()=>input?.sqlDays?[...input.sqlDays].flatMap(date=>
   usageAggregates(id,date,new Date(Date.parse(date+'T00:00:00Z')+86400000).toISOString().slice(0,10),subscription)
 ):usageAggregates(id,null,null,subscription);
 const breakdown=(fileBreakdown??aggregates().map(row=>{const tokens=JSON.parse(row.tokens);return {...row,...tokens,requests:tokens.requests??1};}))
  .filter(row=>inUsageDateRange(row.day,range)).map(row=>({...row,cwd:directoryFor(row.cwd).cwd}));
 const officialApi=officialApiEstimates(id,timezone,breakdown,directoryFor,fileBreakdown&&csv?csv:undefined);
 const groups=new Map<string,Record<string,any>>();for(const row of breakdown){const key=JSON.stringify([row.day,row.cwd]);let group=groups.get(key);if(!group){group={day:row.day,cwd:row.cwd,...Object.fromEntries(tokenFields.map(k=>[k,row[k]??null]))};groups.set(key,group);}else for(const k of tokenFields)group[k]=group[k]==null||row[k]==null?null:group[k]+row[k];}
 const dayRows=[...groups.values()].sort((a,b)=>b.day.localeCompare(a.day)||a.cwd.localeCompare(b.cwd)).slice(0,rowLimit+1);
 const apiRows=accountRequestEventEstimates(id,new Set(dayRows.map(row=>row.day)),directoryFor);
 const estimates=new Map<string,{value:number;covered:number;requests:number}>();
 const models=new Map<string,Map<string,ModelUsage>>();
 for(const row of breakdown){
  const key=JSON.stringify([row.day,row.cwd]),group=estimates.get(key)??{value:0,covered:0,requests:0};
  const value=estimateUsageCredits(row.model,row.tier,row,basis);
  group.requests+=row.requests;
  if(value!==null){group.value+=value;group.covered+=row.requests;}
  estimates.set(key,group);
  const byModel=models.get(key)||new Map<string,ModelUsage>(),modelKey=JSON.stringify(row.model);
  const model:ModelUsage=byModel.get(modelKey)||{model:row.model,tokens:Object.fromEntries(tokenFields.map(k=>[k,0])),estimated_credits:null,credit_coverage:{covered:0,total:0},estimated_usd:null,usd_coverage:{covered:0,total:0}};
  for(const field of tokenFields)model.tokens[field]=model.tokens[field]===null||row[field]===null?null:model.tokens[field]!+row[field];
  model.credit_coverage.total+=row.requests;if(value!==null){model.estimated_credits=(model.estimated_credits??0)+value;model.credit_coverage.covered+=row.requests;const cost=estimateUsageBreakdown(row.model,row.tier,row,basis);if(cost)model.cost_breakdown=addBreakdown(model.cost_breakdown,cost);}
  model.usd_coverage.total+=row.requests;
  const api=apiRows.models.get(JSON.stringify([row.day,row.cwd,row.model]));if(api)model.api_cost=api;
  byModel.set(modelKey,model);models.set(key,byModel);
 }
 for(const [groupKey,entries]of models){
  const [day,cwd]=JSON.parse(groupKey) as [string,string];
  for(const model of entries.values()){
   const estimate=officialApi.estimates.get(JSON.stringify([day,cwd,model.model]));
   applyUsdEstimate(model,estimate);
  }
 }
 const boundary=db.prepare('SELECT started_at FROM codex_usage_scan_boundary WHERE account=?').pluck().get(id) as string|undefined;
 const meter=fileBreakdown&&published&&csv?.source===usageIdentity(environment)?csv.meter:undefined;
 const observed=usesUsageDatabase(db)?db.prepare('SELECT hour,value FROM usage_legacy_hours WHERE account=? AND source IS ? AND timezone=? ORDER BY hour').raw().all(id,source?.identity??null,timezone) as unknown[][]:csv?.observed;
 const summary=meter??quotaSummary(id,timezone,usageIdentity(environment),()=>quotaSamples(id),boundary??null,observed,status?.checked_at);
 const {range:quota_range}=summary;
 const quota_hours=summary.hours.filter(sample=>inUsageDateRange(sample.hour.slice(0,10),range));
 const progress=db.prepare('SELECT data FROM codex_usage_progress WHERE account=?').get(id) as {data:string}|undefined;
 const initialized=!!db.prepare('SELECT account FROM codex_usage_snapshots WHERE account=? AND initialized=1').get(id);
 const report={quota_basis:"period",quota_segments:summary.segments,storage:fileBreakdown!==null&&published?csvStorage(id):databaseStorage(),initialized,checked_at:status?.checked_at??null,quota_range,quota_hours,error:ruleWarning??(quota_range.identity_changes?'历史目录存在多个登录身份，按来源保留用量，停止项目额度分摊':null)??status?.error??(timezone_pending?'正在按本地时间重建历史统计':unassigned?'部分历史原始日志缺失，已保留用量但无法按本地日期归属':null),partial:!!quota_range.identity_changes||!!ruleWarning||status?.partial!==0||dayRows.length>rowLimit||!!timezone_pending||!!unassigned,timezone_pending,unassigned,progress:progress?{...JSON.parse(progress.data),history_state:rule?.state??'pending',history_error:rule?.reason??null,collection_error:status?.error??null}:null,timezone,credit_rate_date:creditRateDate(),usd_rate_date:officialApi.rateDate??'未提供',rows:dayRows.slice(0,rowLimit).map(row=>{

  const key=JSON.stringify([row.day,row.cwd]);
  const estimate=estimates.get(key);
  const api_cost=apiRows.groups.get(key);
  const modelRows=[...(models.get(key)?.values()||[])];
  const knownUsd=modelRows.filter(model=>model.estimated_usd!==null),usdCoverage={covered:modelRows.reduce((sum,model)=>sum+model.usd_coverage.covered,0),total:modelRows.reduce((sum,model)=>sum+model.usd_coverage.total,0)};
  return {...referenceSummary(knownUsd),...apiRows.activity.get(key),api_cost,date:row.day,...directoryFor(row.cwd),tokens:Object.fromEntries(tokenFields.map(k=>[k,row[k]])),estimated_credits:estimate?.covered?estimate.value:null,credit_coverage:estimate?{covered:estimate.covered,total:estimate.requests}:null,estimated_usd:knownUsd.length?knownUsd.reduce((sum,model)=>sum+model.estimated_usd!,0):null,usd_coverage:usdCoverage,models:modelRows.map(model=>({...model,actual_quota:null as number|null})).sort((a,b)=>(b.tokens.total_tokens??0)-(a.tokens.total_tokens??0))};
 })};
 hourlyEstimates.set(report,officialApi.hourly);
 if(!input?.deferQuota)applyReportQuota(report,false,dayRows.length>rowLimit);
 return report;
}
const hourlyEstimates=new WeakMap<object,ReturnType<typeof officialApiEstimates>['hourly']>();
/** Populate timestamps only for previously recorded event identities. Existing
 * totals remain authoritative even when a history file has been deleted. */
export async function backfillUsageHours(id:string):Promise<void>{
 if(pending.has(id))return;
 if(hourlyPending.has(id))return hourlyPending.get(id)!;
 const task=(async()=>{
  const db=getDb();
  if(!needsUsageHourBackfill(db,id))return;
  if(!db.prepare('SELECT 1 FROM codex_usage_dedup_events WHERE account=? AND hour IS NULL LIMIT 1').get(id)){db.prepare('UPDATE codex_usage_dedup_status SET hour_backfilled=1 WHERE account=?').run(id);return;}
  const e=getCodexEnvironment(id),identity=usageIdentity(e);if(!e.enabled)return;
  const home=e.kind==='account'?e.connection?.codexHome:usageHome(e);
  if(e.kind==='provider'&&(!home||providerHistoryIsShared(id,home)))return;
  const controller=new AbortController();controllers.set('hourly:'+id,controller);
  try{
   const timezone=usageTimezone();if(usageStoredTimezone(id)!==timezone)return;
   const day=usageDay(Date.now(),timezone),checkpoints:Record<string,unknown>={};
   const request={home,mode:'full',day,days:[day],timezone,origins:usageOrigins(id),candidate_page:true,checkpoints};
   const options={timeoutMs:300000,maxOutputBytes:256*1024*1024,signal:controller.signal};
   for(;;){
    if(controller.signal.aborted)return;
    const input=JSON.stringify(request);
    const raw=await(e.kind==='account'?accountCommandInput(environmentConnection(e),USAGE_SCAN,input,options):localCommandInput(USAGE_SCAN,input,options));
    const data=JSON.parse(raw);
    if(!Array.isArray(data.candidates)||data.candidates.length>8192||data.candidates_truncated)throw Error('Invalid hourly backfill');
    const resolved=resolveTargetUsage(db,id,data.candidates,true);
    if(!resolved||data.more&&(!data.progress?.bytes_read||!Object.entries(data.checkpoints).some(([k,v])=>
       JSON.stringify(checkpoints[k])!==JSON.stringify(v))))throw Error('Invalid hourly cursor');
    Object.assign(checkpoints,data.checkpoints);
    if(usageIdentity(getCodexEnvironment(id))!==identity)return;
    db.transaction(()=>{
     db.prepare("INSERT OR REPLACE INTO codex_usage_day_versions VALUES(?,'*',?)").run(id,randomUUID());
     reopenDates(db,id,new Set(resolved.events.map(event=>event.day)));
     const update=db.prepare('UPDATE '+writableRecords(db)+' SET hour=? WHERE account=? AND event_id=unhex(?) AND day=? AND hour IS NULL');
     for(const event of resolved.events){if(typeof event.key==='string'&&/^[a-f0-9]{64}$/.test(event.key)&&typeof event.day==='string'&&typeof event.hour==='string'&&/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):00:00(?:Z|[+-]\d{2}:\d{2})$/.test(event.hour)&&event.hour.startsWith(event.day))update.run(event.hour,id,event.key,event.day);}
     if(!data.more&&data.inventory_complete)db.prepare('UPDATE codex_usage_dedup_status SET hour_backfilled=1 WHERE account=?').run(id);
    })();
    if(!data.more)break;
   }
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
export function cachedGroupUsage(ids:string[],granularity:'day'|'hour'='day',sameKey=false,range:UsageDateRange={},rowLimit=usageResponseRowLimit,
 prepared?: { input: UsageInput; day: ReturnType<typeof cachedAccountUsage>; filtered:boolean }){
 // One credential can have several Codex histories after a Key migration.
 // A receipt copied into another provider home keeps its original route.
 const single=sameKey && ids.length===1;
 const wallet=!sameKey;
 type GroupEvent={source?:string;day:string;hour:string|null;at?:string|null;cwd:string;model:string|null;tier:string|null;provider:string|null;tokens:string};
 const official=wallet&&ids.length>0&&ids.every(id=>balanceGroup(id)===deepseekGroup);
 const apiProviders=new Map(ids.map(id=>{
  const authMode=id==='native'?cachedEngineBalance(id).auth_mode:null;
  return [id==='native'?'native':id.slice('provider:'.length),codexApiPricing(id,authMode)] as const;
 }));
 const {starts}=apiUsageHistory([...apiProviders].filter(([,pricing])=>pricing).map(([route])=>route));
 if(prepared&&starts.size)prepared.filtered=true;
 const providerCurrency=[...apiProviders.values()].find(pricing=>pricing?.unit==='USD')?.unit??[...apiProviders.values()].find(pricing=>pricing?.unit==='CNY')?.unit??null;
 const currency=official?'CNY':providerCurrency;
 const timezone=usageTimezone(),billingTimezone=official?'Asia/Shanghai':timezone;
 const billingDay=(at:number)=>official?deepseekDay(at):usageDay(at,timezone);
 const today=emptyApiCost(),todayDate=billingDay(Date.now()),ambiguousTimes=new Set<string>();
 const basis=single&&getCodexEnvironment(ids[0]).kind!=='provider'?'subscription':'credits';
 let storage:ReturnType<typeof databaseStorage>|ReturnType<typeof csvStorage>=databaseStorage();
 let singleAccountUsage:ReturnType<typeof cachedAccountUsage>|undefined;
 const db=getDb(),events=new UsageIndex<GroupEvent|null>(),legacy=new UsageIndex<{key:string;event:GroupEvent;unassigned?:boolean}>(),aliases=new UsageIndex<string|null>();
 let partial=false,index=0;const checked:string[]=[],unassignedEvents=new UsageIndex<GroupEvent|null>();
 try{
 const merge=(key:string,event:GroupEvent)=>{
  const current=events.get(key);
  if(current===undefined){events.set(key,event);return;}
  if(!current)return;
  const {hour:a,at:leftAt,source:leftSource,...left}=current,{hour:b,at:rightAt,source:rightSource,...right}=event;
  if(JSON.stringify(left)!==JSON.stringify(right)||a&&b&&a!==b){events.set(key,null);partial=true;return;}
  // A copied receipt retains the original provider even in another history.
  if(rightSource===event.provider && leftSource!==event.provider)current.source=rightSource;
  current.hour??=b;
  if(currency&&leftAt&&rightAt&&Date.parse(leftAt)!==Date.parse(rightAt))ambiguousTimes.add(key);
  current.at??=rightAt;
  events.set(key,current);
 };
 const all=allCodexEnvironments().filter(e=>e.enabled);
 const canonical=(path:string)=>{try{return realpathSync(path);}catch{return resolve(path);}};
 const homeFor=(e:ReturnType<typeof getCodexEnvironment>)=>e.kind==='account'?(e.connection?.codexHome||((e.connection?.username===userInfo().username)?join(homedir(),'.codex'):'')):usageHome(e);
 for(const id of ids){
  const environment=getCodexEnvironment(id),home=homeFor(environment),group=balanceGroup(id),providerId=wallet?cachedEngineBalance(id).providerId:undefined;
  if(wallet&&!providerId){partial=true;continue;}
  if(wallet&&(!home||all.some(other=>{const otherHome=homeFor(other);return other.id!==id&&!!otherHome&&canonical(otherHome)===canonical(home)&&(!group||balanceGroup(other.id)!==group);}))){partial=true;continue;}
  const input=single?(prepared?.input??readUsageInput(id)):undefined;
  const snapshot=single&&prepared?prepared.day:cachedAccountUsage(id,input,range,rowLimit);
  if(single)singleAccountUsage=snapshot;
  const ready=db.prepare('SELECT ready FROM codex_usage_dedup_status WHERE account=?').get(id) as {ready:number}|undefined;
  if(!snapshot.initialized||!ready?.ready||snapshot.timezone!==timezone){partial=true;continue;}if(snapshot.partial)partial=true;if(snapshot.checked_at)checked.push(snapshot.checked_at);
  // CSV buckets lose provider, exact time and per-request pricing bands. API
  // reports need the same individual receipts as accountRequestEventEstimates.
  const fileRows=input&&snapshot.checked_at&&!currency?csvHourlyEvents(id,snapshot.checked_at,timezone,input.csv):null;
  if(fileRows!==null&&input?.published)storage=csvStorage(id);
  const dates=input?.sqlDays;
  const rows=fileRows??db.prepare('SELECT event_key,day,hour,at,cwd,model,tier,provider,tokens FROM codex_usage_dedup_events WHERE account=?'+
   (dates?' AND day IN (SELECT value FROM json_each(?))':'')).iterate(id,...(dates?[JSON.stringify([...dates])]:[])) as Iterable<GroupEvent&{event_key:string}>;
  const route=environment.provider??id;
  for(const {event_key,...raw} of rows){
   if(single&&id==='native'&&!apiProviders.get('native')&&raw.provider==='native')continue;
   if(sameKey&&environment.kind==='provider'&&apiProviders.get(route)&&raw.provider&&!apiProviders.has(raw.provider)){
    if(prepared)prepared.filtered=true;
    continue;
   }
   const start=starts.get(raw.provider&&apiProviders.has(raw.provider)?raw.provider:route);
   if(start!=null){
    const at=Date.parse('at' in raw?raw.at??'':'');
    if(!Number.isFinite(at)){partial=true;continue;}
    if(at<start)continue;
   }
   if(wallet&&!raw.provider){partial=true;continue;}if(wallet&&raw.provider!==providerId)continue;
   const parsed=JSON.parse(raw.tokens),legacyKey=typeof parsed._legacy_key==='string'?parsed._legacy_key:null;
   const requestKey=typeof parsed._request_key==='string'?parsed._request_key:null;
   const event={...raw,source:sameKey&&!single?environment.provider??id:undefined,tokens:JSON.stringify({...Object.fromEntries(tokenFields.map(k=>[k,parsed[k]??null])),cache_write_input_tokens:parsed.cache_write_input_tokens,requests:parsed.requests??1})};
   const unassigned=(parsed._timezone??'UTC')!==timezone;
   const canonical=requestKey??event_key;
   if(requestKey)aliases.set(event_key,canonical);
   if(legacyKey){if(aliases.get(legacyKey)===undefined)aliases.set(legacyKey,canonical);else if(aliases.get(legacyKey)!==canonical)aliases.set(legacyKey,null);}
   if(unassigned||!legacyKey&&!requestKey)legacy.set(String(index++).padStart(16,'0'),{key:canonical,event,unassigned});else merge(canonical,event);
  }
 }
 // Old caches used timestamp-based identities. Bridge only unambiguous aliases;
 // two verified native turns remain separate even at identical timestamps.
 for(const [,{key,event,unassigned}] of legacy){
  const alias=aliases.get(key);if(alias===null){partial=true;continue;}const resolved=alias??key;
  if(!unassigned){merge(resolved,event);continue;}
  const recovered=events.get(resolved);
  if(recovered&&JSON.stringify({...recovered,day:'',hour:null,at:null})===JSON.stringify({...event,day:'',hour:null,at:null}))continue;
  partial=true;if(unassignedEvents.get(resolved)===undefined)unassignedEvents.set(resolved,event);else if(JSON.stringify(unassignedEvents.get(resolved))!==JSON.stringify(event))unassignedEvents.set(resolved,null);
 }
 const retained={tokens:Object.fromEntries(tokenFields.map(k=>[k,0])) as Record<string,number|null>,requests:0,estimated_credits:null as number|null,estimated_usd:null as number|null};
 for(const [,event] of unassignedEvents)if(event){const counters=JSON.parse(event.tokens);retained.requests++;for(const k of tokenFields)retained.tokens[k]=retained.tokens[k]===null||counters[k]===null?null:retained.tokens[k]!+counters[k];const amount=estimateUsageCredits(event.model,event.tier,counters,basis),usd=flatUsdEstimate(event.model,event.tier,counters);if(amount!==null)retained.estimated_credits=(retained.estimated_credits??0)+amount;if(usd!==null)retained.estimated_usd=(retained.estimated_usd??0)+usd;}
 const directoryFor=usageDirectoryPresenter();
 const grouped=new Map<string,UsageActivity & {date:string;hour?:string|null;cwd:string;tokens:Record<string,number|null>;requests:number;models:Map<string,ModelUsage>;api_cost?:ApiCost}>();
 let unknownTodayTime=false;
 for(const [requestId,event] of events){
  if(!event||!inUsageDateRange(event.day,range))continue;const cwd=directoryFor(event.cwd).cwd,hour=granularity==='hour'?event.hour:null;if(granularity==='hour'&&!hour)partial=true;const key=JSON.stringify([event.day,hour,cwd]);let row=grouped.get(key);
  if(!row){row={date:event.day,...granularity==='hour'?{hour}:{},cwd,tokens:Object.fromEntries(tokenFields.map(k=>[k,0])),requests:0,models:new Map()};grouped.set(key,row);}
  const tokens=JSON.parse(event.tokens);const requests=tokens.requests??1;row.requests+=requests;
  const modelKey=JSON.stringify(event.model);let model=row.models.get(modelKey);
  if(!model){model={model:event.model,tokens:Object.fromEntries(tokenFields.map(k=>[k,0])),estimated_credits:null,credit_coverage:{covered:0,total:0},estimated_usd:null,usd_coverage:{covered:0,total:0}};row.models.set(modelKey,model);}
  model.credit_coverage.total+=requests;const estimate=estimateUsageCredits(event.model,event.tier,tokens,basis),usd=flatUsdEstimate(event.model,event.tier,tokens);if(estimate!==null){model.estimated_credits=(model.estimated_credits??0)+estimate;model.credit_coverage.covered+=requests;const cost=estimateUsageBreakdown(event.model,event.tier,tokens,basis);if(cost)model.cost_breakdown=addBreakdown(model.cost_breakdown,cost);}model.usd_coverage.total+=requests;if(usd!==null){model.estimated_usd=(model.estimated_usd??0)+usd;model.usd_coverage.covered+=requests;const cost=flatUsdBreakdown(event.model,event.tier,tokens);if(cost)model.usd_breakdown=addBreakdown(model.usd_breakdown,cost);}
  if(currency){
   const at=Date.parse(event.at??''),timeKnown=Number.isFinite(at)&&!ambiguousTimes.has(requestId);
   if(requests===1&&timeKnown)recordActivity(row,at);
   const route=event.source??event.provider;
   const pricing=single?[...apiProviders.values()][0]??null:route?apiProviders.get(route):null;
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
 if(singleAccountUsage&&granularity==='hour'&&!starts.size&&!prepared?.filtered){
  const hourly=hourlyEstimates.get(singleAccountUsage);
  if(hourly?.buckets.size||hourly?.models.size)for(const row of grouped.values())for(const model of row.models.values()){
    const estimate=hourly.buckets.get(JSON.stringify([row.date,row.hour,row.cwd,model.model]));
    if(!estimate&&(!model.model||!hourly.models.has(model.model)))continue;
    applyUsdEstimate(model,estimate);
  }
  const daily=singleAccountUsage.rows;
  const knownDaily=daily.reduce((sum,row)=>sum+(row.tokens.total_tokens??0),0);
  const knownHourly=[...grouped.values()].reduce((sum,row)=>sum+(row.tokens.total_tokens??0),0);
  if(knownDaily!==knownHourly||daily.some(row=>row.tokens.total_tokens==null))partial=true;
 }
 const quota_range=singleAccountUsage&&'quota_range' in singleAccountUsage?singleAccountUsage.quota_range:{start:null,end:null};
 const quota_hours=singleAccountUsage&&'quota_hours' in singleAccountUsage?singleAccountUsage.quota_hours:[];
  const api_pricing=currency&&today.coverage.covered?{currency,timezone:billingTimezone,today:{...today,date:todayDate,partial:partial||unknownTodayTime||today.coverage.covered<today.coverage.total}}:undefined;
  const report={quota_basis:'period',storage,initialized:checked.length>0,checked_at:checked.sort()[0]??null,quota_range,quota_hours,timezone,unassigned:single?unassignedUsage(ids[0],basis):retained.requests?retained:null,credit_rate_date:creditRateDate(),usd_rate_date:usdReferenceRateDate(),partial,...api_pricing?{api_pricing}:{},error:partial?(singleAccountUsage?.error||(granularity==='hour'?'小时统计尚未完整：部分历史记录不可读取或时间未知；按日统计不受影响。':'部分环境尚未完成采集或存在无法去重的记录')):null,rows:[...grouped.values()].sort((a,b)=>b.date.localeCompare(a.date)||(b.hour||'').localeCompare(a.hour||'')||a.cwd.localeCompare(b.cwd)).slice(0,rowLimit).map(({models,...row})=>{const entries=[...models.values()].map(model=>({...model,actual_quota:null as number|null})),known=entries.filter(m=>m.estimated_credits!==null),money=entries.filter(m=>m.estimated_usd!==null);return {...row,...referenceSummary(money),...directoryFor(row.cwd),models:entries,estimated_credits:known.length?known.reduce((s,m)=>s+m.estimated_credits!,0):null,credit_coverage:{covered:entries.reduce((s,m)=>s+m.credit_coverage.covered,0),total:entries.reduce((s,m)=>s+m.credit_coverage.total,0)},estimated_usd:money.length?money.reduce((s,m)=>s+m.estimated_usd!,0):null,usd_coverage:{covered:entries.reduce((s,m)=>s+m.usd_coverage.covered,0),total:entries.reduce((s,m)=>s+m.usd_coverage.total,0)}};})};
  if(!prepared?.input.deferQuota)applyReportQuota(report,granularity==='hour',grouped.size>rowLimit);
  return report;
 }finally{events.close();legacy.close();aliases.close();unassignedEvents.close();}
}
// Keep failed dates dirty without invalidating independent periods.
const quotaGaps=new WeakMap<object,Set<string>>();
// Only reuse rows from the exact source, pricing rules, project map and
// local day. A generation change invalidates all dates, including deletions.
export function buildAccountUsageReports(id:string,rowLimit:number,previous?:import('./usage-reports.js').ReportResult,preview?:Manifest,
 shared?:import('./subscription-report.js').SubscriptionReport){
 const db=getDb(),timezone=usageStoredTimezone(id);
 const versions=db.prepare('SELECT day,revision FROM codex_usage_day_versions WHERE account=?').all(id) as {day:string;revision:string}[];
 const revisions:Record<string,string>=Object.fromEntries(versions.map(row=>[row.day,row.revision]));
 if(shared)for(const [date,revision] of shared.revisions)
   revisions[date]=JSON.stringify([revisions[date],revision]);
 revisions.context=createHash('sha256').update(JSON.stringify([usageIdentity(getCodexEnvironment(id)),timezone,
   rowLimit,usageRateVersion(),usageDay(Date.now(),timezone),process.env.AGENTMANAGER_TAB_STORAGE_DIR,USAGE_RULE_VERSION,creditRateDate(),usdReferenceRateDate(),
   db.prepare('SELECT name,path FROM projects ORDER BY id').all()])).digest('hex');
 // Historical evidence and snapshot completeness are independent. Only
 // reuse an intact projection. A fresh error must never inherit the previous
 // scan's coverage, and an incomplete generation cannot seed another one.
 const state=db.prepare(`SELECT s.checked_at,s.partial,s.error,r.state,r.version,d.ready,
   p.data->>'$.errors' errors,p.data->>'$.carried_errors' carried,
   p.data->>'$.files_total' files,p.data->>'$.files_complete' complete
   FROM codex_usage_status s JOIN codex_usage_rule_versions r USING(account)
   JOIN codex_usage_dedup_status d USING(account)
   LEFT JOIN codex_usage_progress p USING(account) WHERE s.account=?`).get(id) as
   {checked_at:string;partial:number;error:string|null;state:string;version:number;ready:number;
    errors:number|null;carried:number|null;files:number|null;complete:number|null}|undefined;
 const stable=state?.checked_at&&state.ready===1&&state.version===USAGE_RULE_VERSION&&
   ['ready','ready_partial','retained'].includes(state.state)&&timezone===usageTimezone()&&
   (!state.partial||state.error==='部分记录不可读取或缺少统计字段'&&state.files!=null&&
     state.files===state.complete&&state.errors!=null&&state.errors===state.carried)&&
   !db.prepare('SELECT 1 FROM codex_usage_conflicts WHERE account=? LIMIT 1').get(id);
 const prior=previous?.revisions;
 const reuse=!!previous&&!!prior&&!!revisions['*']&&prior['*']===revisions['*']&&prior.context===revisions.context
   &&!previous.packed&&stable&&previous.day.initialized&&previous.hour.initialized
   &&getCodexEnvironment(id).kind!=='provider'&&cachedEngineBalance(id).auth_mode!=='api';
 const changed=new Set(Object.keys(revisions).filter(key=>prior?.[key]!==revisions[key]));
 if(shared)revisions.subscription=shared.checkpoint;
 // Always refresh the open date, including the current minute.
 if(state?.checked_at)changed.add(usageDay(Date.parse(state.checked_at),timezone));
 const dates=[...changed].filter(d=>/^\d{4}-\d{2}-\d{2}$/.test(d));
 const partialRead=reuse&&dates.length<=32;
 let input=readUsageInput(id,partialRead?new Set(dates):undefined,preview);
 const sql=usesUsageDatabase(db);
 const published=!!(stable&&input.published&&(sql||input.csv&&input.csv.timezone===timezone&&
   input.csv.checkpoint===state.checked_at&&input.csv.source===usageIdentity(getCodexEnvironment(id))));
 // A failed validation after selecting days must fall back to unfiltered input.
 if(partialRead&&!published)input=readUsageInput(id,undefined,preview);
 const incremental=partialRead&&published;
 if(incremental&&input.csv){
   const dirty=(row:unknown[])=>changed.has(String(row[0]));
   input.csv.history=input.csv.history.filter(dirty);
   input.csv.current=input.csv.current.filter(dirty);
 }
 const deferred={...input,deferQuota:true};
 const day=cachedAccountUsage(id,deferred,{},rowLimit);
 const prepared={input:deferred,day,filtered:false};
 const hour=cachedGroupUsage([id],'hour',true,{},rowLimit,prepared);
 if(prepared.filtered){
   // Daily CSV aggregates lose both provider identity and exact rotation time.
   const filtered=cachedGroupUsage([id],'day',true,{},rowLimit,prepared);
   return {day:{...day,...filtered,api_pricing:filtered.api_pricing},hour,revisions:undefined,source_tokens:undefined};
 }
 if(day.initialized&&hour.initialized)shared?.append(day,hour,incremental?changed:undefined,usageDirectoryPresenter(),rowLimit);
 const recalculated=day.rows.length;
 type ReportRow=import('./usage-reports.js').UsageReport['rows'][number];
 const quotaDates=new Set(changed);
 const merge=incremental&&previous&&day.initialized&&hour.initialized?previous:undefined;
 // A later observation can revise a closed period independently of the
 // receipt ledger. Compare both denominators, preserving zero vs absent.
 const useQuota=merge&&quotaGaps.has(merge.day.rows)&&quotaGaps.has(merge.hour.rows)&&
   'quota_range' in day&&!day.quota_range.identity_changes;
 if(merge){
   if(useQuota){
     for(const report of [merge.day,merge.hour])
       for(const date of quotaGaps.get(report.rows)!)quotaDates.add(date);
     const points=(samples:QuotaHour[])=>{
       const sums=new Map<string,number>();
       for(const sample of samples)if(!sample.legacy){
         for(const key of [sample.hour,sample.hour.slice(0,10)])
           sums.set(key,(sums.get(key)??0)+sample.quota);
       }
       return sums;
     };
     const before=points('quota_hours' in merge.day?merge.day.quota_hours:[]);
     const after=points(day.quota_hours);
     for(const key of new Set([...before.keys(),...after.keys()]))
       if(before.get(key)!==after.get(key))quotaDates.add(key.slice(0,10));
   }
   const channelLabel=channelWorkspaceLabels();
   for(const unit of ['day','hour'] as const){
    const next=unit==='day'?day:hour;
    const output:ReportRow[]=next.rows;
    const old=merge[unit].rows;
    const split=output.length;
    for(const row of old){
      if(changed.has(row.date))continue;
      const label=channelLabel(row.cwd);
      const relabel=label&&(label.project_name!==row.project_name||label.super_agent?.id!==row.super_agent?.id||
         label.super_agent?.name!==row.super_agent?.name);
      output.push(relabel?{...row,...label}:row);
    }
    if(split&&output[split]&&output[split-1].date<=output[split].date)
      output.sort((a,b)=>b.date.localeCompare(a.date));
    if(next.rows.length>rowLimit){next.partial=true;next.rows.length=rowLimit;}
   }
 }
 // Unknown hours on a reused day are still unknown after a clean scan.
 if(hour.rows.some(row=>!row.hour)){
   hour.partial=true;
   hour.error??='小时统计尚未完整：部分历史记录不可读取或时间未知；按日统计不受影响。';
 }
 if(day.progress)day.progress.recalculated_daily_rows=recalculated;
 const total=day.rows.reduce((n,r)=>n+(r.tokens.total_tokens??NaN),0);
 // Check the final merged rows, including reused dates. Never redistribute
 // a mismatch across the visible projects to force the totals to agree.
 const storage=sql?'database':'csv';
 const reusable=published&&day.initialized&&hour.initialized&&day.storage.kind===storage&&hour.storage.kind===storage&&
   day.rows.length<rowLimit&&hour.rows.length<rowLimit&&!('unassigned' in day&&day.unassigned)&&
   'quota_range' in day&&!day.quota_range.identity_changes&&Number.isSafeInteger(total)&&
   total===hour.rows.reduce((n,row)=>n+(row.tokens.total_tokens??NaN),0);
 // Share verified historical rows unchanged. Isolate all mutable leaves
 // before repricing, including when truncation disables allocation.
 for(const report of [day,hour]){
   const rows:ReportRow[]=report.rows;
   const skip=useQuota&&rows.length<rowLimit;
   const dirty:ReportRow[]=[];
   for(let i=0;i<rows.length;i++){
     const row=rows[i];
     if(skip&&!quotaDates.has(row.date))continue;
     if(merge&&!changed.has(row.date))rows[i]={...row,models:row.models.map(m=>({...m}))};
     dirty.push(rows[i]);
   }
   const samples='quota_hours' in report?report.quota_hours:[];
   const subset={...report,rows:dirty,quota_hours:skip?samples.filter(s=>quotaDates.has(s.hour.slice(0,10))):samples};
   const gaps=new Set<string>();
   if(!applyReportQuota(subset,report===hour,rows.length>=rowLimit)){
     report.partial=true;
     report.error??='额度核对未通过，部分时段缺少预估金额或分摊与观测不一致';
     if(reusable){
       const remaining=new Map<string,number>();
       for(const sample of subset.quota_hours)if(!sample.legacy){
         const key=report===hour?sample.hour:sample.hour.slice(0,10);
         remaining.set(key,(remaining.get(key)??0)+sample.quota);
       }
       for(const row of dirty){
         const key=report===hour&&'hour' in row?row.hour??'':row.date;
         for(const model of row.models)if(model.actual_quota!=null)
           remaining.set(key,(remaining.get(key)??0)-model.actual_quota);
       }
       for(const [key,value] of remaining)if(Math.abs(value)>=1e-8)gaps.add(key.slice(0,10));
       if(!gaps.size)continue;
     }
   }
   if(reusable)quotaGaps.set(rows,gaps);
 }
 const source_tokens=day.initialized&&!day.partial&&getCodexEnvironment(id).kind!=='provider'
   ?accountSources(id,total,id!=='native'||cachedEngineBalance(id).auth_mode!=='api'):null;
 return {day,hour,revisions:reusable?revisions:undefined,source_tokens};
}

/** Re-read with the current rule version, replacing only a proven superset of
 * the existing cache. A failed check retains all old data and retries later. */
export async function refreshUsageRules(id:string,deferExport=false):Promise<void>{
 const db=getDb();
 const current=db.prepare('SELECT version,state,retry_at,reason FROM codex_usage_rule_versions WHERE account=?').get(id) as {version:number;state:string;retry_at:string|null;reason:string|null}|undefined;
 // Re-evaluate pre-diagnostic blocks once. New failures carry a phase or
 // counted reason, so repeated failures still respect their retry window.
 const legacy=current?.state==='blocked'&&['无法完整扫描或验证原始历史','历史请求的归属或 Token 与缓存不一致'].includes(current.reason??'');
 if(!legacy&&current?.version===USAGE_RULE_VERSION&&(current.state==='ready'||['blocked','ready_partial','retained'].includes(current.state)&&current.retry_at&&Date.parse(current.retry_at)>Date.now()))return;
 db.prepare("INSERT OR REPLACE INTO codex_usage_rule_versions(account,version,state,retry_at,reason) VALUES(?,?,'pending',NULL,NULL)").run(id,USAGE_RULE_VERSION);
 try{await collectAccountUsage(id,{rebuild:true,preserveExisting:true,deferExport});}
 catch(error){
  const reason=error instanceof Error?error.message:'历史校验中断';
  db.prepare('INSERT OR REPLACE INTO codex_usage_rule_versions(account,version,state,retry_at,reason) VALUES(?,?,?,?,?)')
   .run(id,USAGE_RULE_VERSION,error instanceof RetainedUsage?'retained':'blocked',new Date(Date.now()+86400000).toISOString(),reason);
 }
}
export async function stopUsageScans(): Promise<void> {
 for(const controller of controllers.values())controller.abort();
 await Promise.allSettled([...pending.values(),...hourlyPending.values()]);
}

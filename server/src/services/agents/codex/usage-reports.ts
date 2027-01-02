import {isGrokSubscription} from './account-status.js';
import {apiUsageHistory} from '../api-usage-history.js';
import {keyInventory} from '../api-keys.js';
import {localHour} from './quota-ledger.js';
import {engine} from '../usage-native.js';
import {getDb} from '../../../db/index.js';
import {accountIndexState} from '../../../db/account-index.js';
import {rankingPage,rankingRulesVersion,type RankingIndex,type CycleQuery} from './account-cycle.js';
import {createServiceReader} from '../../service-reader.js';
import type {BlockQuery,BlockReply} from './usage-block-worker.js';
import {accumulateRanks,reportSnapshotRowLimit,usageReportPageSize,type ProjectUsage,type RankRange} from './usage-blocks.js';
export {reportSnapshotRowLimit,usageReportPageSize} from './usage-blocks.js';
import {recordActivity,mergeReferences,usageProjectName,usageProjectKey,aggregateMetrics,quotaShare,type Metrics,type RankingDimension,type UsageRank} from '../../../shared/account-metrics.js';
import type {PublishedAccount} from './usage-collector.js';
import {createHash} from 'node:crypto';
import {deflateRawSync,inflateRawSync} from 'node:zlib';
import type { Worker } from 'node:worker_threads';
import { broadcastEphemeral, codexInsightsUpdatedEvent } from '../../event-store.js';
import { createCodexWorker } from './worker.js';
import { usageIdentity, usageResponseRowLimit, type cachedAccountUsage, type cachedGroupUsage } from './account-usage.js';
import { cachedEngineBalance } from './engine-balance.js';
import { allCodexEnvironments, getCodexEnvironment, type CodexEnvironment } from './environments.js';
import { usageDay, usageTimezone } from './usage-time.js';
import { usageRateVersion } from './usage-credits.js';
import { matchedQuota, type QuotaScope } from './usage-sources.js';
import { immutableBytes, usageReportCacheLimit } from './usage-report-cache.js';

export type UsageReport = ReturnType<typeof cachedAccountUsage> | ReturnType<typeof cachedGroupUsage>;
export type ReportTarget = { key: string; ids: string[]; group: boolean; previousGeneration?:string; waitForCollection?:boolean; deferCache?:boolean };
type PackedRows = { firstCount?:number; days: [string,{count:number;tokens:number|null}][]; blocks: string[]; rawBytes?:number };
export type ReportResult = {
  partialHours?:string[];
  recovered?:Record<string,number>;
  hierarchy?:RankingIndex;
  delta?:{base:string;dates:string[]};
  source_tokens?:ReturnType<typeof import('./usage-sources.js').accountSources>;
  revisions?:Record<string,string>;
  priceVersion?:string;
  restoreContext?:string;
  rankBuckets?:Partial<Record<'day'|'hour',RankBucket[]>>;
  rankings?:Partial<Record<'day'|'hour',UsageRank[]>>;
  periods?:Partial<Record<'day'|'hour',Period[]>>;
  packed?:Partial<Record<'day'|'hour',PackedRows>>;
  key: string;
  day: UsageReport;
  hour: UsageReport;
  generatedAt: string;
  bytes: number;
};
// A closed day's order trees are immutable. Only elide them if the main
// thread holds the exact base version and the worker reused the same object.
// The restart file always contains the complete report.
export function reportTransfer(report:ReportResult, base?:ReportResult,expanded?:Pick<ReportResult,'day'|'hour'>) {
  const hierarchy=report.hierarchy;
  if(!hierarchy||!base?.hierarchy)return report;
  const dates={...hierarchy.dates},reuse:string[]=[];
  for(const [date,item] of Object.entries(dates)){
    if(item.orders!==base.hierarchy.dates[date]?.orders)continue;
    dates[date]={...item,orders:{},hours:undefined};
    reuse.push(date);
  }
  let delta:ReportResult['delta'];
  if(expanded&&base.revisions&&report.revisions&&base.revisions.context===report.revisions.context&&
      base.revisions['*']===report.revisions['*']){
    // A ranking change can leave the token total untouched. Require both
    // identical row objects (after quota allocation) and the same order tree.
    const stable=new Set(reuse);
    for(const unit of ['day','hour'] as const){
      const old=base[unit].rows;
      let i=0;
      for(const row of expanded[unit].rows){
        if(!stable.has(row.date))continue;
        while(i<old.length&&old[i].date>row.date){
          stable.delete(old[i++].date);
        }
        if(old[i]!==row)stable.delete(row.date);
        else i++;
      }
      while(i<old.length)stable.delete(old[i++].date);
    }
    const all=new Set([...Object.keys(base.hierarchy.dates),...Object.keys(dates)]);
    for(const source of [expanded,base])for(const unit of ['day','hour'] as const)
      for(const row of source[unit].rows)all.add(row.date);
    const changed=[...all].filter(date=>!stable.has(date));
    if(changed.length<=64)delta={base:base.generatedAt,dates:changed};
  }
  const message:PublishedReport={...report,delta,hierarchy:{...hierarchy,dates},reuse,base:base.generatedAt};
  // The same validated dates cover detail, chart periods and range rankings.
  // Packed pages have independent boundaries and always travel intact.
  if(delta&&reuse.length&&(['day','hour'] as const).every(unit=>
    (!report.rankBuckets?.[unit]||base.rankBuckets?.[unit])&&(!report.periods?.[unit]||base.periods?.[unit]))){
    const changed=new Set(delta.dates);
    const keep=(row:{date:string})=>changed.has(row.date);
    message.periods={...report.periods};
    message.rankBuckets={...report.rankBuckets};
    message.compact=true;
    for(const unit of ['day','hour'] as const){
      if(!report.packed?.[unit]&&base[unit].rows.length<=usageResponseRowLimit)
        message[unit]={...report[unit],rows:report[unit].rows.filter(keep)} as UsageReport;
      if(report.periods?.[unit])message.periods[unit]=report.periods[unit].filter(keep);
      if(report.rankBuckets?.[unit])message.rankBuckets[unit]=report.rankBuckets[unit].filter(keep);
    }
  }
  return message;
}

type PublishedReport=ReportResult & {fromDisk?:true;reuse?:string[];base?:string;compact?:true};
function completeReport(report:PublishedReport, previous?:ReportResult) {
  if(report.delta&&report.delta.base!==previous?.generatedAt)delete report.delta;
  if(!report.reuse?.length)return true;
  if(!report.hierarchy||!previous?.hierarchy||previous.generatedAt!==report.base)return false;
  for(const date of report.reuse){
    const prior=previous.hierarchy.dates[date],next=report.hierarchy.dates[date];
    if(!prior||prior.signature!==next?.signature)return false;
    next.orders=prior.orders;
    next.hours=prior.hours;
  }
  if(report.compact){
    if(!report.delta)return false;
    const changed=new Set(report.delta.dates);
    // Stable date order preserves the original hour and directory order
    // inside each day, including repeated hours on a DST boundary.
    const merge=<T extends {date:string}>(before:T[],next:T[])=>[
      ...next,...before.filter(row=>!changed.has(row.date)),
    ].sort((a,b)=>b.date.localeCompare(a.date));
    for(const unit of ['day','hour'] as const){
      if(!report.packed?.[unit]&&!previous.packed?.[unit])
        report[unit].rows=merge<ProjectUsage>(previous[unit].rows,report[unit].rows) as UsageReport['rows'];
      if(report.periods?.[unit]){
        if(!previous.periods?.[unit])return false;
        report.periods[unit]=merge(previous.periods[unit],report.periods[unit]);
      }
      if(report.rankBuckets?.[unit]){
        if(!previous.rankBuckets?.[unit])return false;
        report.rankBuckets[unit]=merge(previous.rankBuckets[unit],report.rankBuckets[unit]);
      }
    }
    delete report.compact;
  }
  delete report.base;
  delete report.reuse;
  return true;
}

// Bounded worker safety limit. Long reports are compressed in independently
// readable pages, including in the persistent restart snapshot.
const snapshots = new Map<string, ReportResult>();
const unavailable = new Set<string>();
const reportFailed = (target:ReportTarget) => accountIndexState==='failed'||unavailable.has(target.key);
let snapshotBytes = 0;
let active: Promise<void> | undefined;
let worker: Worker | undefined;
let idleWorker: Worker | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let refreshQueued = false;
let generation = 0;
let revision = 0;
export const usageReportRevision = () => revision;

// Take the same observation and cutoff as the daily project report.
export function readAccountRanking(target:ReportTarget,query:Omit<CycleQuery,'account'|'day'>&{date?:string;start_ms?:number;end_ms?:number}){
  const snapshot=snapshots.get(target.key);
  const failed=reportFailed(target);
  const day=query.date&&snapshot?snapshot.hierarchy?.dates[query.date]?.day??rankingDay(snapshot,query.date):undefined;
  if(query.date&&!day)return {initialized:false,report_pending:!failed,partial:true,rows:[],dimension:query.dimension};
  const {start_ms,end_ms}=query;
  if(day&&snapshot&&start_ms!=null&&end_ms!=null){
    const hour=localHour(day.timezone);
    if([start_ms,end_ms].some(ms=>hour(ms).slice(0,10)!==day.date||Date.parse(hour(ms))!==ms))
      throw Object.assign(Error('请选择同一天内的整点'),{statusCode:400});
    const selected=(stamp:string)=>{
      const ms=Date.parse(stamp);
      return ms>=start_ms&&ms<=end_ms;
    };
    let observed:number|null=null,accountUsd:number|null=null;
    if(day.observed!=null&&'quota_hours' in snapshot.day)for(const sample of snapshot.day.quota_hours){
      if(!sample.legacy&&selected(sample.hour))observed=(observed??0)+sample.quota;
    }
    for(const row of snapshot.periods?.hour??[]){
      if(row.date===day.date&&row.hour&&selected(row.hour)&&row.estimated_usd!=null)
        accountUsd=(accountUsd??0)+row.estimated_usd;
    }
    return rankingPage(snapshot.hierarchy,{...query,account:target.ids[0],
      day:{...day,start_ms,end_ms,observed,accountUsd,quota_segments:undefined,partial:failed||day.partial}},failed);
  }
  return rankingPage(snapshot?.hierarchy,{...query,account:target.ids[0],day},failed);
}

// Group the hourly evidence once. A report has many dates, and a single
// date request must agree with the index built for the entire report.
type Totals={count:number;observations:Map<string,number>;amounts:Map<string,number|null|undefined>};
function rankingTotals(snapshot:Omit<ReportResult,'bytes'>):Totals{
  const report=snapshot.day,observations=new Map<string,number>();
  if('quota_hours' in report)for(const sample of report.quota_hours){
    if(sample.legacy)continue;
    const date=sample.hour.slice(0,10);
    observations.set(date,(observations.get(date)??0)+sample.quota);
  }
  return {observations,amounts:new Map(snapshot.periods?.day?.map(p=>[p.date,p.estimated_usd])),
    count:snapshot.packed?.day?.days.reduce((n,[,d])=>n+d.count,0)??report.rows.length};
}
export function rankingDays(snapshot:Omit<ReportResult,'bytes'>){
  const totals=rankingTotals(snapshot);
  // Before packing, use the same priced leaves and order as calendarPeriods.
  if(!snapshot.periods?.day)for(const row of snapshot.day.rows){
    let amount=totals.amounts.get(row.date)??null;
    for(const leaf of row.models?.length?row.models:[row]){
      if(leaf.estimated_usd!=null)amount=(amount??0)+leaf.estimated_usd;
    }
    totals.amounts.set(row.date,amount);
  }
  return [...totals.amounts.keys()].map(date=>rankingDay(snapshot,date,totals)).filter(day=>day!==undefined);
}
export function rankingDay(snapshot:Omit<ReportResult,'bytes'>,date:string,totals=rankingTotals(snapshot)){
  const report=snapshot.day;
  if(!report.initialized||!report.checked_at)return;
  const {count,observations,amounts}=totals;
  const observed='quota_basis' in report && report.quota_basis==='period' && count<reportSnapshotRowLimit &&
    'identity_changes' in report.quota_range && !report.quota_range.identity_changes
    ?observations.get(date)??null
    :null;
  const quota_segments='quota_segments' in report&&date===usageDay(Date.parse(report.checked_at),report.timezone)
    ?report.quota_segments:undefined;
  return {date,checked_at:report.checked_at,timezone:report.timezone,observed,quota_segments,
    report_generated_at:snapshot.generatedAt,accountUsd:amounts.get(date),partial:report.partial};
}

export function usageTargetForEnvironments(environments: CodexEnvironment[], group: boolean): ReportTarget {
  const ordered = [...environments].sort((a, b) => a.id.localeCompare(b.id));
  const routes=ordered.flatMap(e=>e.kind==='provider'&&e.provider?[e.provider]:
    e.kind==='native'?['native']:[]);
  const {starts,closed}=apiUsageHistory(routes);
  const signature=starts.size||closed.length?[createHash('sha256').update(JSON.stringify([[...starts],closed])).digest('hex')]:[];
  const native=ordered.find(e=>e.kind==='native');
  if(native)signature.push(cachedEngineBalance(native.id,'upstream',native).auth_mode==='api'?'api':'subscription');
  return {
    key: JSON.stringify([group, ordered.map(environment => [environment.id, usageIdentity(environment)]),...signature]),
    ids: ordered.map(environment => environment.id),
    group,
  };
}

export function usageReportTarget(ids: string[], group: boolean): ReportTarget {
  return usageTargetForEnvironments(ids.map(getCodexEnvironment), group);
}

// A wallet may contain several different credentials. Only identical keys
// on the same upstream can share a per-key receipt index.
export function sharedKeyAccounts(environments:CodexEnvironment[]) {
  const enabled=new Map(environments.filter(e=>e.enabled && e.kind!=='account').map(e=>[e.id,e]));
  const groups:CodexEnvironment[][]=[];
  for(const keys of keyInventory().all){
    if(keys.length<2)continue;
    const members=keys.flatMap(({route})=>{
      const account=enabled.get(route==='native'?'native':'provider:'+route);
      if(!account || (account.kind==='native' && cachedEngineBalance(account.id).auth_mode!=='api'))return [];
      return [account];
    });
    if(members.length>1)groups.push(members);
  }
  return groups;
}

function reportTargets() {
  const environments = allCodexEnvironments().filter(environment => environment.enabled);
  const groups = new Map<string, CodexEnvironment[]>();
  for (const environment of environments) {
    const balance = cachedEngineBalance(environment.id);
    if (balance.auth_mode !== 'api' || !balance.groupKey) continue;
    const members = groups.get(balance.groupKey) ?? [];
    members.push(environment);
    groups.set(balance.groupKey, members);
  }
  return [
    ...environments.map(environment => usageTargetForEnvironments([environment], false)),
    ...sharedKeyAccounts(environments).map(members=>usageTargetForEnvironments(members,false)),
    ...[...groups.values()].filter(members => members.length <= 100).map(members => usageTargetForEnvironments(members, true)),
  ];
}

function discard(key: string) {
  const value = snapshots.get(key);
  if (!value) return;
  snapshotBytes -= value.bytes;
  snapshots.delete(key);
  if(lastRanking?.key===key)lastRanking=undefined;
  revision++;
}

// Capture display settings in the caller. The restore worker only needs
// the manifest and report files, never the receipt index or agent adapters.
export function reportRules(){
  const db=getDb(),zone=usageTimezone();
  return {zone,inputs:[rankingRulesVersion,usageDay(Date.now(),zone),usageRateVersion(),
    process.env.AGENTMANAGER_TAB_STORAGE_DIR,
    db.prepare("SELECT id,name FROM customer_model_keys WHERE binding GLOB 'provider:_sub_*' ORDER BY id").all(),
    db.prepare('SELECT id,name,path FROM projects ORDER BY id').all(),
    db.prepare('SELECT id,username FROM users ORDER BY id').all(),
  ]};
}

async function buildReports(runGeneration: number, restoreOnly=false, first?:PublishedAccount) {
  const started=performance.now();
  const targets:ReportTarget[] = reportTargets().map(target=>({...target,previousGeneration:snapshots.get(target.key)?.generatedAt}));
  if(first){
    for(const target of targets){
      target.waitForCollection=target.group||target.ids.length>1||target.ids[0]!==first.account;
      target.deferCache=!!first.persist;
    }
    targets.sort((a,b)=>Number(a.waitForCollection)-Number(b.waitForCollection));
  }
  const retainedKeys = new Set(targets.map(target => target.key));
  const pendingKeys = new Set(retainedKeys);
  for (const key of snapshots.keys()) if (!retainedKeys.has(key)) discard(key);
  for (const key of unavailable) if (!retainedKeys.has(key)) unavailable.delete(key);
  // Run once at startup even with no accounts to prune removed sources.
  const reuse = !restoreOnly && targets.length ? idleWorker : undefined;
  if (!reuse && idleWorker) await idleWorker.terminate();
  idleWorker = undefined;
  if (!targets.length&&!restoreOnly) return;

  const child = reuse ?? (restoreOnly
    ?createCodexWorker('usage-report-restore-worker',{targets,rules:reportRules()},384)
    :createCodexWorker('usage-report-worker',{targets},384));
  worker = child;
  if(!reuse && !restoreOnly){
    // Also handle a worker failing between two scheduled collections.
    const forget=()=>{ if(idleWorker===child)idleWorker=undefined; };
    child.once('error',forget);
    child.once('exit',forget);
  }
  // One collection can publish several accounts and shared groups. Refresh
  // active dashboards once per pass, not once for every account.
  let changed=false;
  function notify(){
    if(changed&&runGeneration===generation){
      changed=false;
      broadcastEphemeral({type:codexInsightsUpdatedEvent});
    }
  }
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let done=false;
  let detach: (()=>void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timeout = setTimeout(() => reject(Object.assign(new Error('Usage report generation timed out'), {code:'USAGE_REPORT_TIMEOUT'})), 240000).unref();
      const receive = (result: PublishedReport | { key: string } | {done:true} | {ready:true}) => {
        if('ready' in result){
          if(first?.persist)void first.remaining.then(first.persist).then(()=>{
            if(worker===child&&generation===runGeneration&&!done)child.postMessage('persisted');
          }).catch(reject);
          return;
        }
        if ('done' in result) { done=true; resolve(); return; }
        if (runGeneration !== generation || !retainedKeys.has(result.key)) return;
        if (!('day' in result) || !result.fromDisk) pendingKeys.delete(result.key);
        if (!('day' in result) || !completeReport(result,snapshots.get(result.key)) || snapshotBytes - (snapshots.get(result.key)?.bytes ?? 0) + result.bytes > usageReportCacheLimit) {
          unavailable.add(result.key);
          if(!pendingKeys.size)notify();
          return;
        }
        if (result.fromDisk && snapshots.has(result.key)) return;
        discard(result.key);
        unavailable.delete(result.key);
        snapshots.set(result.key, result);
        revision++;
        snapshotBytes += result.bytes;
        changed=true;
        // The worker still drains the restart cache before it becomes idle.
        if(!pendingKeys.size)notify();
      };
      const exit=(code:number)=>code===0 ? resolve() : reject(new Error('Usage report worker stopped'));
      child.on('message',receive);
      child.once('error', reject);
      child.once('exit',exit);
      detach=()=>{child.off('message',receive);child.off('error',reject);child.off('exit',exit);};
      if(reuse){child.ref();child.postMessage(targets);}
      if(first&&targets.some(t=>t.waitForCollection)){
        void first.remaining.then(()=>{
          if(worker===child&&generation===runGeneration&&!done)child.postMessage('committed');
        });
      }
    });
  } catch (error) {
    if (runGeneration !== generation) return;
    if(!restoreOnly)for (const key of pendingKeys) unavailable.add(key);
    throw error;
  } finally {
    clearTimeout(timeout);
    if(restoreOnly&&changed)console.info('Restored usage reports (ms)',Math.round(performance.now()-started));
    notify();
    detach?.();
    if(done && !restoreOnly && runGeneration===generation && child.threadId!==-1){
      idleWorker=child;
      child.unref();
    }else await child.terminate();
    if (worker === child) worker = undefined;
  }
}

// Bootstrap can run while the raw receipt index is still being rebuilt.
// Coalesce a concurrent collection into a normal refresh after the restore.
export function restoreUsageReports(): Promise<void> {
  return active??refreshReports(3,true);
}

export function refreshUsageReports(first?:PublishedAccount): Promise<void> {
  if(active&&first){
    const epoch=generation;
    return Promise.all([active.catch(()=>{}),first.remaining]).then(()=>
      epoch===generation?refreshUsageReports(first):undefined);
  }
  return refreshReports(3,false,first);
}

function refreshReports(retriesRemaining: number,restoreOnly=false,first?:PublishedAccount): Promise<void> {
  if (active) {
    refreshQueued = true;
    return active;
  }
  clearTimeout(retryTimer);
  const runGeneration = generation;
  let failed = false;
  active = (async () => {
    do {
      refreshQueued = false;
      if(restoreOnly){
        await buildReports(runGeneration,true).catch(()=>{}); // optional cache, never block collection
        restoreOnly=false;
      }else {
        await buildReports(runGeneration,false,first);
        first=undefined;
      }
    } while (refreshQueued && generation === runGeneration);
  })().catch(error => {
    failed = true;
    throw error;
  }).finally(() => {
    active = undefined;
    if (runGeneration !== generation || retriesRemaining === 0) return;
    if (failed || [...unavailable].some(key => !snapshots.has(key))) {
      // Recover a missing report even when a history scan or export is stalled.
      retryTimer = setTimeout(() => {
        void refreshReports(retriesRemaining - 1).catch(() => {});
      }, 30_000).unref();
    }
  });
  return active;
}

export async function stopUsageReports() {
  generation++;
  clearTimeout(retryTimer);
  refreshQueued = false;
  const reader=blockReader;
  blockReader=undefined;
  await Promise.all([worker?.terminate(),idleWorker?.terminate(),reader?.stop()]);
  idleWorker=undefined;
  await active?.catch(() => {});
  snapshots.clear();
  lastRanking=undefined;
  revision++;
  unavailable.clear();
  snapshotBytes = 0;
}

type DayBounds = {start_at:string;end_at:string};
type QuotaBasis = {accountUsd:number;quota:number;published?:string};

// Only pass published cost denominators and observed weekly points to the
// analysis worker. Filtered rows must never become their own denominator.
export function insightQuotaSnapshot(from:number,until:number){
  const accounts=new Map<string,{through:number;amount:number;points:number|null}>();
  const priceVersion=usageRateVersion();
  for(const env of allCodexEnvironments()){
    if(!env.enabled)continue;
    const id=env.id;
    if(env.kind==='provider' && !isGrokSubscription(env))continue;
    if(env.kind==='native'&&cachedEngineBalance(id,'upstream',env).auth_mode!=='account')continue;
    const snapshot=snapshots.get(usageTargetForEnvironments([env],false).key);
    accounts.set(id,{through:0,amount:0,points:null});
    if(!snapshot||snapshot.priceVersion&&snapshot.priceVersion!==priceVersion)continue;
    const report=snapshot.day;
    if(!report.initialized||!report.checked_at||!('quota_basis' in report)||report.quota_basis!=='period'
        ||!('identity_changes' in report.quota_range)||report.quota_range.identity_changes)continue;
    const through=Date.parse(report.checked_at);
    // Share the full selected period. The account ledger publishes observations
    // by hour, so both cost and quota include the same boundary hours.
    const hour=localHour(report.timezone);
    const start=Date.parse(hour(from)), end=Date.parse(hour(until-1));
    const hourly=snapshot.hour;
    if(!hourly.initialized||hourly.checked_at!==report.checked_at||hourly.timezone!==report.timezone||
      (snapshot.packed?.hour?.days.reduce((n,[,d])=>n+d.count,0)??hourly.rows.length)>=reportSnapshotRowLimit)continue;
    let amount=0,points:number|null=null;
    for(const sample of report.quota_hours){
      const at=Date.parse(sample.hour);
      if(!sample.legacy&&at>=start&&at<=end)points=(points??0)+sample.quota;
    }
    for(const row of snapshot.periods?.hour??hourly.rows){
      if(!('hour' in row)||!row.hour||row.estimated_usd==null)continue;
      const at=Date.parse(row.hour);
      if(at>=start&&at<=end)amount+=row.estimated_usd;
    }
    accounts.set(id,{through,amount,points});
  }
  return {revision,accounts,priceVersion};
}

// Transfer only period totals and the publication boundary to the reader.
export function dailyQuotaSnapshot(bounds:DayBounds) {
  const bases = new Map<string,QuotaBasis>();
  for (const [key,report] of snapshots) {
    if (JSON.parse(key)[0]) continue;
    const basis = quotaBasis(report,bounds);
    if (basis) bases.set(key,basis);
  }
  return {revision,bases,priceVersion:usageRateVersion()};
}
export type DailyQuotaSnapshot = ReturnType<typeof dailyQuotaSnapshot>;

export function estimateDailyQuotaShare(id:string,bounds:DayBounds,personalUsd:number,scope?:QuotaScope,remote?:DailyQuotaSnapshot) {
  if (!Number.isFinite(personalUsd) || personalUsd < 0) return null;
  const key=usageReportTarget([id],false).key;
  const basis=remote ? remote.bases.get(key) : quotaBasis(snapshots.get(key),bounds);
  if (!basis) return null;
  if (basis.published) return scope ? matchedQuota(id,basis.published,
    Date.parse(bounds.start_at),Date.parse(bounds.end_at),scope,basis) : null;
  return quotaShare(personalUsd,basis.accountUsd,basis.quota);
}

function quotaBasis(snapshot:ReportResult|undefined,bounds:DayBounds):QuotaBasis|null {
  if (!snapshot || !('timezone' in snapshot.day)) return null;
  if(snapshot.priceVersion&&snapshot.priceVersion!==usageRateVersion())return null;
  const start = Date.parse(bounds.start_at), end = Date.parse(bounds.end_at);
  const current='quota_basis' in snapshot.day;
  if(current && (!snapshot.day.initialized||!snapshot.day.checked_at||
     !('quota_range' in snapshot.day)||!('identity_changes' in snapshot.day.quota_range)||
     snapshot.day.quota_range.identity_changes))return null;
  const timezone = snapshot.day.timezone;
  const day = usageDay(start, timezone);
  const sameDay = usageDay(start - 1, timezone) !== day
    && usageDay(end - 1, timezone) === day && usageDay(end, timezone) !== day;
  const report = sameDay ? snapshot.day : snapshot.hour;
  if (!('quota_hours' in report) || !report.initialized || report.timezone !== timezone) return null;
  const unit=sameDay?'day':'hour';
  const rows=snapshot.periods?.[unit]??report.rows;
  if((snapshot.packed?.[unit]?.days.reduce((n,[,d])=>n+d.count,0)??report.rows.length)>=reportSnapshotRowLimit)return null;

  const hourMs = 60 * 60 * 1000;
  const inside = (at: number) => at >= start && at + hourMs <= end;
  const overlaps = (at: number) => at < end && at + hourMs > start;
  // A different browser timezone can split a cached hour. Skip that estimate
  // when either the account's costs or its quota observations cross the boundary.
  const observations = (report.quota_hours ?? []).filter(sample => !sample.legacy && overlaps(Date.parse(sample.hour)));
  if (!observations.length || observations.some(({hour}) => !inside(Date.parse(hour)))) return null;
  let accountUsd = 0;
  for (const row of rows) {
    if (sameDay) {
      if (row.date !== day) continue;
    } else {
      const at = 'hour' in row && row.hour ? Date.parse(row.hour) : NaN;
      if (!Number.isFinite(at) && row.date >= day && row.date <= usageDay(end - 1, timezone)) return null;
      if (!overlaps(at)) continue;
      if (!inside(at)) return null;
    }
    accountUsd += row.estimated_usd ?? 0;
  }
  return {accountUsd,...current?{published:snapshot.day.checked_at!}:{},quota:observations.reduce((sum,item)=>sum+item.quota,0)};
}

// Build the small calendar view once in the report worker. Model-level
// quota shares may differ from the totals at the directory level.
type Period = Metrics & {date:string;hour?:string|null;project_count:number};
function calendarPeriods(rows:ProjectUsage[], hourly:boolean) {
  const buckets=new Map<string,ProjectUsage[]>();
  for (const row of rows) {
    const key=hourly ? row.hour || row.date : row.date;
    const bucket=buckets.get(key);
    if(bucket)bucket.push(row);
    else buckets.set(key,[row]);
  }
  return Array.from(buckets.values(),items=>{
    const first=items[0];
    const estimates=items.flatMap(row=>row.models?.length?row.models:[row]);
    return {date:first.date,...hourly?{hour:first.hour??null}:{},
      project_count:new Set(items.map(usageProjectKey)).size,
      ...aggregateMetrics(estimates)};
  });
}

type RankBucket={date:string;at:number;rows:UsageRank[]};

// Group once on publication. Arbitrary chart brushes combine only the selected
// period totals, without decoding the detail pages or revisiting model leaves.
function rankBuckets(rows:ProjectUsage[],unit:'day'|'hour'){
  const buckets=new Map<string,Map<string,UsageRank>>();
  let count=0;
  for(const row of rows){
    const key=unit==='day'?row.date:row.hour;
    if(!key)continue;
    let group=buckets.get(key);
    if(!group)buckets.set(key,group=new Map());
    count-=group.size;
    accumulateRanks(group,row,unit,{});
    count+=group.size;
    // Very high cardinality stays in compressed in-memory blocks.
    if(count>30000)return;
  }
  const result=Array.from(buckets,([key,group])=>({date:key.slice(0,10),at:Date.parse(key),rows:[...group.values()]}));
  if(Buffer.byteLength(JSON.stringify(result))<=6*1024*1024)return result;
}

function combineBuckets(buckets:RankBucket[],range:RankRange){
  const sums=new Map<string,UsageRank>();
  for(const {date,at,rows} of buckets){
    if(range.from&&date<range.from||range.to&&date>range.to||
       range.start_ms!=null&&at<range.start_ms||range.end_ms!=null&&at>range.end_ms)continue;
    for(const row of rows){
      const key=row.key;
      const entry=sums.get(key);
      if(!entry){
        sums.set(key,{...row,...row.usd_references?{usd_references:row.usd_references.map(r=>({...r}))}:{}});
        continue;
      }
      if(entry.path!==row.path)delete entry.path;
      recordActivity(entry,row.last_active_ms);
      mergeReferences(entry,row);
      for(const field of ['tokens','amount','api_amount','quota'] as const){
        if(row[field]!=null)entry[field]=(entry[field]??0)+row[field]!;
      }
    }
  }
  return [...sums.values()];
}

type NativeDay={periods:Period[];buckets?:[string,UsageRank[]][];ranks?:UsageRank[]};
type CachedDay={rows:ProjectUsage[];result:NativeDay;bytes:number};
// Calendar results are immutable for the lifetime of a verified day.
const dayBuckets=new WeakMap<NativeDay,RankBucket[]>();
type CachedPage={rows:ProjectUsage[];data:string;bytes:number};
// Weak keys are the expanded snapshot, retained only by the bounded warm
// worker. Never trust row identity across a restart or a deserialized report.
type Packing={days:CachedDay[];pages:CachedPage[];budget:{remaining:number}};
const packing=new WeakMap<ProjectUsage[],Packing>();
function sameRows(before:ProjectUsage[],after:ProjectUsage[],start=0,end=after.length){
  return before.length===end-start&&before.every((row,i)=>row===after[start+i]);
}
function nativePeriods(rows:ProjectUsage[],unit:'day'|'hour',prior?:Packing,next?:Packing){
  // Keep display labels and calendar parsing in the platform. The engine
  // reduces each model leaf once for both the chart and its rankings.
  const days=new Map<string,ProjectUsage[]>();
  for(const row of rows){
    let input=days.get(row.date);
    if(!input)days.set(row.date,input=[]);
    input.push(row);
  }
  const periods:Period[]=[],buckets:RankBucket[]=[],totals:RankBucket[]=[];
  const previous=new Map(prior?.days.map(d=>[d.rows[0].date,d]));
  let count=0,bucketBytes=2,available=true;
  for(const [date,items] of days){
    const old=previous.get(date);
    let result:NativeDay,bytes:number;
    if(old&&sameRows(old.rows,items))({result,bytes}=old);
    else{
      const input=items.map(row=>[
        row.date,row.hour,[usageProjectKey(row),usageProjectName(row),row.super_agent?null:row.cwd],
        row.models?.length?row.models:[row],Number.isFinite(Date.parse(unit==='hour'?row.hour??'':row.date+'T00:00:00Z')),
      ]);
      const output=engine!.summarizePeriods(JSON.stringify(input),unit==='hour',usageResponseRowLimit);
      result=JSON.parse(output);
      // The native reducer prices model leaves. Activity belongs to the
      // containing directory and must only be merged into its own period.
      const byPeriod=new Map(result.buckets?.map(([key,rows])=>[key,new Map(rows.map(row=>[row.key,row]))]));
      const all=new Map(result.ranks?.map(row=>[row.key,row]));
      for(const row of items){
        const period=unit==='hour'?row.hour:row.date;
        if(!period||row.last_active_ms==null)continue;
        const key=usageProjectKey(row);
        const part=byPeriod.get(period)?.get(key),total=all.get(key);
        if(part)recordActivity(part,row.last_active_ms);
        if(total)recordActivity(total,row.last_active_ms);
      }
      bytes=Buffer.byteLength(output);
    }
    if(next&&bytes<=next.budget.remaining){
      next.budget.remaining-=bytes;
      next.days.push({rows:items,result,bytes});
    }
    for(const item of result.periods)periods.push(item);
    if(!result.buckets)count=Infinity;
    else if(count<=30000){
      let group=dayBuckets.get(result);
      if(!group){
        group=result.buckets.map(([key,rows])=>({date:key.slice(0,10),at:Date.parse(key),rows}));
        dayBuckets.set(result,group);
      }
      for(const bucket of group){
        count+=bucket.rows.length;
        bucketBytes+=immutableBytes(bucket)+(buckets.length?1:0);
        if(count>30000||bucketBytes>6*1024*1024){count=Infinity;break;}
        buckets.push(bucket);
      }
    }
    if(result.ranks)totals.push({date,at:0,rows:result.ranks});
    else available=false;
  }
  const ranks=available?combineBuckets(totals,{}):undefined;
  return {periods,ranks:ranks&&ranks.length<=usageResponseRowLimit?ranks:undefined,
    buckets:count<=30000?buckets:undefined};
}

export function packReport(report:Omit<ReportResult,'bytes'>,previous?:ReportResult,budget?:{remaining:number}){
  report.priceVersion=usageRateVersion();
  for(const dimension of ['day','hour'] as const){
    const usage=report[dimension];
    const prior=previous&&packing.get(previous[dimension].rows);
    const next:Packing|undefined=engine&&report.revisions&&budget?{days:[],pages:[],budget}:undefined;
    if(next)packing.set(usage.rows,next);
    const native=engine?nativePeriods(usage.rows,dimension,prior,next):undefined;
    (report.periods??={})[dimension]=native?.periods??calendarPeriods(usage.rows as ProjectUsage[],dimension==='hour');
    const buckets=native?native.buckets:rankBuckets(usage.rows as ProjectUsage[],dimension);
    if(buckets)(report.rankBuckets??={})[dimension]=buckets;
    // Reuse the worker's expanded rows for the default chart. Leave unusual
    // high-cardinality snapshots on the same lazy path as filtered ranges.
    const groups=new Map<string,UsageRank>();
    if(!native)for(const row of usage.rows){
      accumulateRanks(groups,row,dimension,{});
      if(groups.size>usageResponseRowLimit)break;
    }
    const ranked=native?native.ranks:groups.size<=usageResponseRowLimit?[...groups.values()]:undefined;
    if(ranked){
      const rows=rangeShares(ranked,usage,dimension,{},usage.rows.length);
      if(Buffer.byteLength(JSON.stringify(rows))<=256*1024)(report.rankings??={})[dimension]=rows;
    }
    if(usage.rows.length<=usageResponseRowLimit)continue;
    const days=new Map<string,{count:number;tokens:number|null}>(),blocks:string[]=[];
    for(const row of usage.rows){
      const sum=days.get(row.date)??{count:0,tokens:0};
      sum.count++;
      sum.tokens=sum.tokens==null||row.tokens?.total_tokens==null?null:sum.tokens+row.tokens.total_tokens;
      days.set(row.date,sum);
    }
    let rawBytes=0;
    // Anchor blocks at the oldest row. A new row at the front can then
    // only invalidate the leading block, even when a page boundary moves.
    const firstCount=usage.rows.length%usageReportPageSize||usageReportPageSize;
    for(let end=firstCount;end<=usage.rows.length;end+=usageReportPageSize){
      const i=Math.max(0,end-usageReportPageSize);
      const old=prior?.pages.at(-1-(usage.rows.length-end)/usageReportPageSize);
      if(old&&sameRows(old.rows,usage.rows,i,end)){
        blocks.push(old.data);
        rawBytes+=old.bytes;
        next?.pages.push(old);
        continue;
      }
      const page=usage.rows.slice(i,end);
      const body=JSON.stringify(page);
      const size=Buffer.byteLength(body);
      rawBytes+=size;
      if(size>16*1024*1024)throw Error('Oversize usage page');
      const data=engine?.packBlock(body)??deflateRawSync(body,{level:1}).toString('base64');
      blocks.push(data);
      next?.pages.push({rows:page,data,bytes:size});
    }
    (report.packed??={})[dimension]={days:[...days],blocks,rawBytes,firstCount};
    usage.rows=[];
  }
  return report;
}

// Only the worker expands a prior snapshot for merging. HTTP reads remain
// bounded to the blocks intersecting the requested page.
export function expandReport(report:ReportResult){
  for(const unit of ['day','hour'] as const){
    const packed=report.packed?.[unit];
    if(!packed)continue;
    report[unit].rows=packed.blocks.flatMap(block=>JSON.parse(inflateRawSync(
      Buffer.from(block,'base64'),{maxOutputLength:16*1024*1024}).toString()));
  }
  delete report.packed;
}

// Older restart snapshots used a full leading block.
function blockRange(packed:PackedRows,begin:number,end:number){
  const padding=usageReportPageSize-(packed.firstCount??usageReportPageSize);
  const first=Math.floor((begin+padding)/usageReportPageSize);
  return {blocks:packed.blocks.slice(first,Math.ceil((end+padding)/usageReportPageSize)),
    offset:first===0?begin:(begin+padding)%usageReportPageSize};
}

function partialInRange(snapshot:ReportResult,unit:'day'|'hour',{from,to,start_ms,end_ms}:RankRange){
  if(snapshot[unit].partial)return true;
  return snapshot.partialHours?.some(hour=>{
    const date=hour.slice(0,10);
    if(from&&date<from||to&&date>to)return false;
    if(start_ms==null&&end_ms==null)return true;
    const stamp=Date.parse(unit==='hour'?hour:date+'T00:00:00Z');
    return (start_ms==null||stamp>=start_ms)&&(end_ms==null||stamp<=end_ms);
  })??false;
}

export async function readUsageReport(target: ReportTarget, granularity: 'day' | 'hour',
  options: { encodedRows?:(json:string)=>void; metadataOnly?:boolean; since?:string; view?:'periods'; include_rankings?:boolean; from?: string; to?: string; limit?: number; offset?: number; version?:string } = {}) {
  const { from, to, limit, offset } = options;
  const scoped = from !== undefined || to !== undefined || limit !== undefined || offset !== undefined;
  const snapshot = snapshots.get(target.key);
  const failed = reportFailed(target);
  const versionFor=(stamp?:string)=>createHash('sha256').update(JSON.stringify([target.key,stamp,granularity,from,to,options.view,!!options.include_rankings])).digest('hex').slice(0,24);
  const version=versionFor(snapshot?.generatedAt);
  if(options.version&&(!snapshot||version!==options.version))throw Object.assign(Error('报表已更新，请从首页重新查询'),{statusCode:409});
  if (!snapshot) return {
    initialized: false, checked_at: null, report_pending: !failed, partial: true, timezone: usageTimezone(), rows: [],
    error: accountIndexState==='failed' ? '统计数据加载失败，请检查账号用量归档' : failed ? '用量报表生成失败，等待后台重试' : null,
    // Keep the same selectable keys during a cold start. A null version
    // means there is no snapshot to page through yet.
    ...(options.view === 'periods'
      ? { view: 'periods' as const, version: null, total_rows: null, next_offset: null }
      : { quota_hours: [], ...(scoped ? { next_offset: null } : {}) }),
  };
  const usage = snapshot[granularity];
  const partial=failed||partialInRange(snapshot,granularity,options);
  const includes = (date: string) => (!from || date >= from) && (!to || date <= to);
  const recovered_requests=Object.entries(snapshot.recovered??{}).reduce((sum,[date,count])=>includes(date)?sum+count:sum,0)||undefined;
  const start=offset??0, size=scoped?(limit??usageReportPageSize):usageResponseRowLimit;
  if(options.view==='periods'){
    const all=snapshot.periods?.[granularity];
    if(!all)throw Object.assign(Error('周期统计等待后台生成'),{statusCode:503});
    const since=!target.group&&!scoped&&!options.version&&!options.metadataOnly&&!failed?options.since:undefined;
    const changes=since&&since===version?[]:
      since&&snapshot.delta&&since===versionFor(snapshot.delta.base)?snapshot.delta.dates:undefined;
    const changed=changes&&new Set(changes);
    const patch=changed&&all.filter(p=>changed.has(p.date));
    const delta=patch&&patch.length<=size?{base_version:since,replace_dates:changes,full_rows:all.length}:undefined;
    const list=delta?patch!:from||to?all.filter(p=>includes(p.date)):all;
    const {rows:_,...metadata}=usage;
    return {...metadata,...delta,recovered_requests,quota_hours:undefined,view:'periods' as const,
      ...(!options.metadataOnly&&options.include_rankings&&!from&&!to&&start===0&&snapshot.rankings?.[granularity]
        ?{rankings:snapshot.rankings[granularity]}:{}),
      rows:options.metadataOnly?[]:list.slice(start,start+size),total_rows:list.length,version,
      ...(!from&&!to&&snapshot.source_tokens?{source_tokens:snapshot.source_tokens}:{}),
      ...(usage.partial&&(snapshot.packed?.[granularity]?.days.reduce((n,[,day])=>n+day.count,0)??usage.rows.length)>=reportSnapshotRowLimit?{partial_reason:'snapshot_limit'}:{}),
      next_offset:start+size<list.length?start+size:null,
      report_generated_at:snapshot.generatedAt,partial,
      error:failed?'报表更新失败，已保留上次的结果':usage.error};
  }
  const packed=snapshot.packed?.[granularity];
  let total=0,tokens:number|null=0;
  const rows:UsageReport['rows'][number][]=[];
  if(packed){
    // Both report builders order rows by descending local date. A date
    // selection therefore corresponds to one contiguous range of blocks.
    let skip=0;
    for(const [date,day] of packed.days){
      if(includes(date)){
        total+=day.count;
        tokens=tokens==null||day.tokens==null?null:tokens+day.tokens;
      }else if(to&&date>to)skip+=day.count;
    }
    const end=skip+Math.min(total,start+size);
    const begin=skip+start;
    if(!options.metadataOnly&&begin<end){
      const result=await readBlocks(JSON.stringify([version,begin,end]),{
        kind:'page',...blockRange(packed,begin,end),count:end-begin,
      });
      if(snapshots.get(target.key)!==snapshot)throw Object.assign(Error('报表已更新，请从首页重新查询'),{statusCode:409});
      if(result.kind!=='page')throw Error('Invalid usage page');
      if(options.encodedRows)options.encodedRows(result.json);
      else rows.push(...JSON.parse(result.json));
    }
  }else{
    const selected=from||to?usage.rows.filter(row=>includes(row.date)):usage.rows;
    total=selected.length;
    for(const row of selected)tokens=tokens==null||row.tokens?.total_tokens==null?null:tokens+row.tokens.total_tokens;
    if(!options.metadataOnly)rows.push(...selected.slice(start,start+size));
  }
  const hours='quota_hours' in usage?usage.quota_hours:undefined;
  const segments='quota_segments' in usage&&usage.quota_segments&&usage.checked_at&&
    includes(usageDay(Date.parse(usage.checked_at),usage.timezone))?usage.quota_segments:undefined;
  return {
    ...usage, recovered_requests, quota_segments:segments, rows, total_rows:total, version,
    ...(options.metadataOnly?{quota_hours:undefined}:{}),
    summary:{total_tokens:total&&Number.isSafeInteger(tokens)?tokens:null},
    ...(usage.partial&&(packed?packed.days.reduce((n,[,day])=>n+day.count,0):usage.rows.length)>=reportSnapshotRowLimit?{partial_reason:'snapshot_limit'}:{}),
    ...(!from&&!to&&snapshot.source_tokens?{source_tokens:snapshot.source_tokens}:{}),
    next_offset:start+size<total?start+size:null,
    ...(!options.metadataOnly&&(from||to)?{quota_hours:hours?.filter(sample=>includes(sample.hour.slice(0,10)))}:{}),
    report_generated_at:snapshot.generatedAt,partial,
    error:failed?'报表更新失败，已保留上次的结果':usage.error,
  };
}

const rankingReads=new Map<string,Promise<UsageRank[]>>();
let lastRanking:{key:string;version:string;rows:UsageRank[]}|undefined;

// Start only when an expanded page or a filtered breakdown is actually needed.
const openBlockReader=()=>createServiceReader<BlockQuery,BlockReply>('agents/codex/usage-block-worker',256);
let blockReader:ReturnType<typeof openBlockReader>|undefined;
let queuedBytes=0;
async function readBlocks(key:string,query:BlockQuery) {
  const bytes=query.blocks.reduce((sum,block)=>sum+block.length,0);
  if(queuedBytes+bytes>usageReportCacheLimit)throw Object.assign(Error('用量查询繁忙，请稍后重试'),{statusCode:503});
  queuedBytes+=bytes;
  try {
    const result=await (blockReader??=openBlockReader()).run(key,query);
    if('overflow' in result)throw Object.assign(Error('占比条目过多，请缩小范围'),{statusCode:413});
    return result;
  } finally { queuedBytes-=bytes; }
}

async function collectRankings(snapshot:ReportResult,unit:'hour'|'day',range:RankRange,version:string){
  const {from,to}=range;
  const packed=snapshot.packed?.[unit],source=snapshot[unit].rows;
  const buckets=snapshot.rankBuckets?.[unit];
  if(buckets)return rangeShares(combineBuckets(buckets,range),snapshot[unit],unit,range,
    packed?.days.reduce((n,[,d])=>n+d.count,0)??source.length);
  let start=0,end=source.length;
  if(packed){
    end=0;
    for(const [date,day] of packed.days){
      if(to&&date>to)start+=day.count;
      if(!from||date>=from)end+=day.count;
    }
  }
  const blocks=packed?blockRange(packed,start,end).blocks:[];
  const result=await readBlocks(version,{kind:'rank',blocks,rows:packed?[]:source,range,unit});
  if(result.kind!=='rank')throw Error('Invalid ranking result');
  return rangeShares(result.rows,snapshot[unit],unit,range,packed?.days.reduce((n,[,d])=>n+d.count,0)??source.length);
}

function rangeShares(rows:UsageRank[],usage:UsageReport,unit:'hour'|'day',range:RankRange,count:number){
  if(!('quota_basis' in usage)||usage.quota_basis!=='period')return rows;
  let points:number|null=null;
  if(count<reportSnapshotRowLimit&&!(usage.quota_range && 'identity_changes' in usage.quota_range && usage.quota_range.identity_changes)){
    for(const sample of usage.quota_hours){
      const date=sample.hour.slice(0,10);
      const at=Date.parse(unit==='hour'?sample.hour:date+'T00:00:00Z');
      if(sample.legacy||range.from&&date<range.from||range.to&&date>range.to||
         range.start_ms!=null&&at<range.start_ms||range.end_ms!=null&&at>range.end_ms)continue;
      points=(points??0)+sample.quota;
    }
  }
  const total=rows.reduce((sum,row)=>sum+(row.amount??0),0);
  for(const row of rows)row.quota=quotaShare(row.amount,total,points);
  return rows;
}

export async function readUsageRankings(target:ReportTarget,unit:'hour'|'day',
  options:RankRange&{limit?:number;offset?:number;version?:string}){
  const snapshot=snapshots.get(target.key);
  const {from,to,start_ms,end_ms,limit=usageResponseRowLimit,offset=0}=options;
  const version=createHash('sha256').update(JSON.stringify([target.key,snapshot?.generatedAt,unit,from,to,'project-rankings',start_ms,end_ms])).digest('hex').slice(0,24);
  if(options.version&&(!snapshot||options.version!==version))throw Object.assign(Error('占比已更新，请从首页重新查询'),{statusCode:409});
  const failed=reportFailed(target);
  if(!snapshot)return {view:'rankings',initialized:false,report_pending:!failed,partial:true,
    version:null,rows:[] as UsageRank[],total_rows:null,next_offset:null,timezone:usageTimezone()};
  let rows=lastRanking?.version===version?lastRanking.rows:
    !from&&!to&&start_ms==null&&end_ms==null?snapshot.rankings?.[unit]:undefined;
  if(!rows){
    let pending=rankingReads.get(version);
    if(!pending){
      if(rankingReads.size>=4)throw Object.assign(Error('占比查询繁忙，请稍后重试'),{statusCode:503});
      pending=collectRankings(snapshot,unit,options,version).finally(()=>rankingReads.delete(version));
      rankingReads.set(version,pending);
    }
    rows=await pending;
    if(snapshots.get(target.key)!==snapshot)throw Object.assign(Error('占比已更新，请重试'),{statusCode:409});
    if(rows.length<=20000&&rows.reduce((n,r)=>n+r.key.length+r.label.length+(r.path?.length??0),0)<=1024*1024)
      lastRanking={key:target.key,version,rows};
  }
  const usage=snapshot[unit];
  return {view:'rankings',version,rows:rows.slice(offset,offset+limit),total_rows:rows.length,
    next_offset:offset+limit<rows.length?offset+limit:null,report_generated_at:snapshot.generatedAt,
    timezone:usage.timezone,initialized:usage.initialized,partial:failed||partialInRange(snapshot,unit,options)};
}

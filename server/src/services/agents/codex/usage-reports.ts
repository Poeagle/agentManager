import {promisify} from 'node:util';
import {aggregateMetrics,type Metrics,type UsageRank} from '../../../shared/account-metrics.js';
import {createHash} from 'node:crypto';
import {deflateRawSync,inflateRawSync,inflateRaw} from 'node:zlib';
import type { Worker } from 'node:worker_threads';
import { broadcastEphemeral, codexInsightsUpdatedEvent } from '../../event-store.js';
import { createCodexWorker } from './worker.js';
import { usageIdentity, usageResponseRowLimit, type cachedAccountUsage, type cachedGroupUsage } from './account-usage.js';
import { cachedEngineBalance } from './engine-balance.js';
import { allCodexEnvironments, getCodexEnvironment, type CodexEnvironment } from './environments.js';
import { usageDay, usageTimezone } from './usage-time.js';
import { usageRateVersion } from './usage-credits.js';
import { matchedQuota, type QuotaScope } from './usage-sources.js';
import { usageReportCacheLimit } from './usage-report-cache.js';

export type UsageReport = ReturnType<typeof cachedAccountUsage> | ReturnType<typeof cachedGroupUsage>;
export type ReportTarget = { key: string; ids: string[]; group: boolean };
type PackedRows = { days: [string,{count:number;tokens:number|null}][]; blocks: string[] };
export type ReportResult = {
  source_tokens?:ReturnType<typeof import('./usage-sources.js').accountSources>;
  revisions?:Record<string,string>;
  rankings?:Partial<Record<'day'|'hour',UsageRank[]>>;
  periods?:Partial<Record<'day'|'hour',Period[]>>;
  packed?:Partial<Record<'day'|'hour',PackedRows>>;
  key: string;
  day: UsageReport;
  hour: UsageReport;
  generatedAt: string;
  bytes: number;
};
// Bounded worker safety limit. Long reports are compressed in independently
// readable pages, including in the persistent restart snapshot.
export const reportSnapshotRowLimit = 250_000;
export const usageReportPageSize = 100;
const snapshots = new Map<string, ReportResult>();
const unavailable = new Set<string>();
let snapshotBytes = 0;
let active: Promise<void> | undefined;
let worker: Worker | undefined;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let refreshQueued = false;
let generation = 0;
let revision = 0;
export const usageReportRevision = () => revision;

function targetFor(environments: CodexEnvironment[], group: boolean): ReportTarget {
  const ordered = [...environments].sort((a, b) => a.id.localeCompare(b.id));
  return {
    key: JSON.stringify([group, ordered.map(environment => [environment.id, usageIdentity(environment)])]),
    ids: ordered.map(environment => environment.id),
    group,
  };
}

export function usageReportTarget(ids: string[], group: boolean): ReportTarget {
  return targetFor(ids.map(getCodexEnvironment), group);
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
    ...environments.map(environment => targetFor([environment], false)),
    ...[...groups.values()].filter(members => members.length <= 100).map(members => targetFor(members, true)),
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

async function buildReports(runGeneration: number) {
  const targets = reportTargets();
  const retainedKeys = new Set(targets.map(target => target.key));
  const pendingKeys = new Set(retainedKeys);
  for (const key of snapshots.keys()) if (!retainedKeys.has(key)) discard(key);
  for (const key of unavailable) if (!retainedKeys.has(key)) unavailable.delete(key);
  if (!targets.length) return;

  const restoreKeys = targets.filter(target => !snapshots.has(target.key)).map(target => target.key);
  const child = createCodexWorker('usage-report-worker', { targets, restoreKeys }, 384);
  worker = child;
  // One collection can publish several accounts and shared groups. Refresh
  // active dashboards once per pass, not once for every account.
  let changed=false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error('Usage report generation timed out')), 120000).unref();
      child.on('message', (result: (ReportResult & {fromDisk?:true}) | { key: string }) => {
        if (runGeneration !== generation || !retainedKeys.has(result.key)) return;
        if (!('day' in result) || !result.fromDisk) pendingKeys.delete(result.key);
        if (!('day' in result) || snapshotBytes - (snapshots.get(result.key)?.bytes ?? 0) + result.bytes > usageReportCacheLimit) {
          unavailable.add(result.key);
          return;
        }
        if (result.fromDisk && snapshots.has(result.key)) return;
        discard(result.key);
        unavailable.delete(result.key);
        snapshots.set(result.key, result);
        revision++;
        snapshotBytes += result.bytes;
        changed=true;
      });
      child.once('error', reject);
      child.once('exit', code => code === 0 ? resolve() : reject(new Error('Usage report worker stopped')));
    });
  } catch (error) {
    if (runGeneration !== generation) return;
    for (const key of pendingKeys) unavailable.add(key);
    throw error;
  } finally {
    clearTimeout(timeout);
    if(changed && runGeneration===generation) broadcastEphemeral({type:codexInsightsUpdatedEvent});
    await child.terminate();
    if (worker === child) worker = undefined;
  }
}

export function refreshUsageReports(): Promise<void> {
  return refreshReports(3);
}

function refreshReports(retriesRemaining: number): Promise<void> {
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
      await buildReports(runGeneration);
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
  await worker?.terminate();
  await active?.catch(() => {});
  snapshots.clear();
  lastRanking=undefined;
  revision++;
  unavailable.clear();
  snapshotBytes = 0;
}

type DayBounds = {start_at:string;end_at:string};
type QuotaBasis = {published:string} | {accountUsd:number;quota:number};

// Transfer only the publication boundary or legacy totals, never the account's request history.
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
  if ('published' in basis) return scope ? matchedQuota(id,usageIdentity(getCodexEnvironment(id)),basis.published,
    Date.parse(bounds.start_at),Date.parse(bounds.end_at),scope) : null;
  if (basis.accountUsd<=0 || personalUsd>basis.accountUsd+1e-6) return null;
  return basis.quota * Math.min(personalUsd/basis.accountUsd,1);
}

function quotaBasis(snapshot:ReportResult|undefined,bounds:DayBounds):QuotaBasis|null {
  if (!snapshot || !('timezone' in snapshot.day)) return null;
  const start = Date.parse(bounds.start_at), end = Date.parse(bounds.end_at);
  if (Reflect.has(snapshot.day,'quota_basis')) {
    const range='quota_range' in snapshot.day ? snapshot.day.quota_range : null;
    if(!snapshot.day.initialized||!range?.end||!('identity_changes' in range)||range.identity_changes)return null;
    return {published:range.end};
  }
  if(snapshot.packed)return null;
  const timezone = snapshot.day.timezone;
  const day = usageDay(start, timezone);
  const sameDay = usageDay(start - 1, timezone) !== day
    && usageDay(end - 1, timezone) === day && usageDay(end, timezone) !== day;
  const report = sameDay ? snapshot.day : snapshot.hour;
  if (!('quota_hours' in report) || !report.initialized || report.timezone !== timezone) return null;
  if (report.rows.length >= reportSnapshotRowLimit && report.rows.at(-1)?.date === day) return null;

  const hourMs = 60 * 60 * 1000;
  const inside = (at: number) => at >= start && at + hourMs <= end;
  const overlaps = (at: number) => at < end && at + hourMs > start;
  // A different browser timezone can split a cached hour. Skip that estimate
  // when either the account's costs or its quota observations cross the boundary.
  const observations = (report.quota_hours ?? []).filter(({hour}) => overlaps(Date.parse(hour)));
  if (!observations.length || observations.some(({hour}) => !inside(Date.parse(hour)))) return null;
  let accountUsd = 0;
  for (const row of report.rows) {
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
  return {accountUsd,quota:observations.reduce((sum,item)=>sum+item.quota,0)};
}

// Build the small calendar view once in the report worker. Model-level
// quota shares may differ from the totals at the directory level.
type Period = Metrics & {date:string;hour?:string|null;project_count:number};
type ProjectUsage = Metrics & {date:string;hour?:string|null;cwd:string;models?:Metrics[];super_agent?:unknown};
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
      project_count:new Set(items.map(r=>r.super_agent?null:r.cwd)).size,
      ...aggregateMetrics(estimates)};
  });
}

export function packReport(report:Omit<ReportResult,'bytes'>){
  for(const dimension of ['day','hour'] as const){
    const usage=report[dimension];
    (report.periods??={})[dimension]=calendarPeriods(usage.rows as ProjectUsage[],dimension==='hour');
    // Reuse the worker's expanded rows for the default chart. Leave unusual
    // high-cardinality snapshots on the same lazy path as filtered ranges.
    const groups=new Map<string,UsageRank>();
    for(const row of usage.rows){
      accumulateRanks(groups,row,dimension,{});
      if(groups.size>usageResponseRowLimit)break;
    }
    if(groups.size<=usageResponseRowLimit){
      const rows=[...groups.values()];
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
    for(let i=0;i<usage.rows.length;i+=usageReportPageSize){
      const body=JSON.stringify(usage.rows.slice(i,i+usageReportPageSize));
      if(Buffer.byteLength(body)>16*1024*1024)throw Error('Oversize usage page');
      blocks.push(deflateRawSync(body,{level:1}).toString('base64'));
    }
    (report.packed??={})[dimension]={days:[...days],blocks};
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

export function readUsageReport(target: ReportTarget, granularity: 'day' | 'hour',
  options: { view?:'periods'; include_rankings?:boolean; from?: string; to?: string; limit?: number; offset?: number; version?:string } = {}) {
  const { from, to, limit, offset } = options;
  const scoped = from !== undefined || to !== undefined || limit !== undefined || offset !== undefined;
  const snapshot = snapshots.get(target.key);
  const failed = unavailable.has(target.key);
  const version=createHash('sha256').update(JSON.stringify([target.key,snapshot?.generatedAt,granularity,from,to,options.view,!!options.include_rankings])).digest('hex').slice(0,24);
  if(options.version&&(!snapshot||version!==options.version))throw Object.assign(Error('报表已更新，请从首页重新查询'),{statusCode:409});
  if (!snapshot) return {
    initialized: false, checked_at: null, report_pending: !failed, partial: true, timezone: usageTimezone(), rows: [],
    error: failed ? '用量报表生成失败，等待后台重试' : null,
    // Keep the same selectable keys during a cold start. A null version
    // means there is no snapshot to page through yet.
    ...(options.view === 'periods'
      ? { view: 'periods' as const, version: null, total_rows: null, next_offset: null }
      : { quota_hours: [], ...(scoped ? { next_offset: null } : {}) }),
  };
  const usage = snapshot[granularity];
  const includes = (date: string) => (!from || date >= from) && (!to || date <= to);
  const start=offset??0, size=scoped?(limit??usageReportPageSize):usageResponseRowLimit;
  if(options.view==='periods'){
    const all=snapshot.periods?.[granularity];
    if(!all)throw Object.assign(Error('周期统计等待后台生成'),{statusCode:503});
    const list=from||to?all.filter(p=>includes(p.date)):all;
    const {rows:_,...metadata}=usage;
    return {...metadata,quota_hours:undefined,view:'periods' as const,
      ...(options.include_rankings&&!from&&!to&&start===0&&snapshot.rankings?.[granularity]
        ?{rankings:snapshot.rankings[granularity]}:{}),
      rows:list.slice(start,start+size),total_rows:list.length,version,
      ...(!from&&!to&&snapshot.source_tokens?{source_tokens:snapshot.source_tokens}:{}),
      ...(usage.partial&&(snapshot.packed?.[granularity]?.days.reduce((n,[,day])=>n+day.count,0)??usage.rows.length)>=reportSnapshotRowLimit?{partial_reason:'snapshot_limit'}:{}),
      next_offset:start+size<list.length?start+size:null,
      report_generated_at:snapshot.generatedAt,partial:usage.partial||failed,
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
    for(let i=skip+start;i<end;){
      const block=packed.blocks[Math.floor(i/usageReportPageSize)];
      const page=JSON.parse(inflateRawSync(Buffer.from(block,'base64'),{maxOutputLength:16*1024*1024}).toString());
      const first=i%usageReportPageSize,n=Math.min(page.length-first,end-i);
      if(n<=0)throw Error('Invalid usage page');
      rows.push(...page.slice(first,first+n));
      i+=n;
    }
  }else{
    const selected=from||to?usage.rows.filter(row=>includes(row.date)):usage.rows;
    total=selected.length;
    for(const row of selected)tokens=tokens==null||row.tokens?.total_tokens==null?null:tokens+row.tokens.total_tokens;
    rows.push(...selected.slice(start,start+size));
  }
  const hours='quota_hours' in usage?usage.quota_hours:undefined;
  return {
    ...usage, rows, total_rows:total, version,
    summary:{total_tokens:total&&Number.isSafeInteger(tokens)?tokens:null},
    ...(usage.partial&&(packed?packed.days.reduce((n,[,day])=>n+day.count,0):usage.rows.length)>=reportSnapshotRowLimit?{partial_reason:'snapshot_limit'}:{}),
    ...(!from&&!to&&snapshot.source_tokens?{source_tokens:snapshot.source_tokens}:{}),
    next_offset:start+size<total?start+size:null,
    ...(from||to?{quota_hours:hours?.filter(sample=>includes(sample.hour.slice(0,10)))}:{}),
    report_generated_at:snapshot.generatedAt,partial:usage.partial||failed,
    error:failed?'报表更新失败，已保留上次的结果':usage.error,
  };
}

type RankRange={from?:string;to?:string;start_ms?:number;end_ms?:number};
const inflate=promisify(inflateRaw);
const rankingReads=new Map<string,Promise<UsageRank[]>>();
let lastRanking:{key:string;version:string;rows:UsageRank[]}|undefined;

function accumulateRanks(groups:Map<string,UsageRank>,row:ProjectUsage&{project_name?:string},
  unit:'day'|'hour',{start_ms,end_ms}:RankRange){
  function rank(kind:UsageRank['kind'],key:string,label:string,path?:string){
    const id=kind+':'+key;
    let entry=groups.get(id);
    if(!entry){
      if(groups.size>=reportSnapshotRowLimit)throw Object.assign(Error('占比条目过多，请缩小范围'),{statusCode:413});
      entry={kind,key,label,path,tokens:null,quota:null,amount:null,api_amount:null};
      groups.set(id,entry);
    }
    return entry;
  }
  const stamp=Date.parse(unit==='hour'?row.hour??'':row.date+'T00:00:00Z');
  if(!Number.isFinite(stamp)||start_ms!=null&&stamp<start_ms||end_ms!=null&&stamp>end_ms)return;
  const project=row.super_agent?rank('project','superAgent','superAgent'):
    rank('project',JSON.stringify(['directory',row.cwd]),row.project_name||row.cwd.split(/[\\/]/).filter(Boolean).pop()||'未归属',row.cwd);
  for(const leaf of row.models?.length?row.models:[row]){
    const name='model' in leaf&&typeof leaf.model==='string'?leaf.model:'';
    const model=rank('model',name,name||'未知模型');
    for(const group of [project,model]){
      const add=(key:'tokens'|'quota'|'amount'|'api_amount',value?:number|null)=>{
        if(value!=null&&Number.isFinite(value)&&value>=0)group[key]=(group[key]??0)+value;
      };
      add('tokens',leaf.tokens.total_tokens);
      add('amount',leaf.estimated_usd);
      add('api_amount',leaf.api_cost?.amount);
      add('quota',leaf.actual_quota);
    }
  }
}

// Walk only intersecting pages of the immutable snapshot. Never expand a
// complete compressed report on the event loop or add parents to their leaves.
async function collectRankings(snapshot:ReportResult,unit:'hour'|'day',range:RankRange){
  const {from,to}=range;
  const includes=(day:string)=>(!from||day>=from)&&(!to||day<=to);
  const groups=new Map<string,UsageRank>();
  const packed=snapshot.packed?.[unit],source=snapshot[unit].rows;
  let start=0,end=source.length;
  if(packed){
    end=0;
    for(const [date,day] of packed.days){
      if(to&&date>to)start+=day.count;
      if(!from||date>=from)end+=day.count;
    }
  }
  for(let i=Math.floor(start/usageReportPageSize)*usageReportPageSize;i<end;i+=usageReportPageSize){
    if(i)await new Promise<void>(resolve=>setImmediate(resolve));
    const page:(ProjectUsage&{project_name?:string})[]=packed
      ?JSON.parse((await inflate(Buffer.from(packed.blocks[i/usageReportPageSize],'base64'),{maxOutputLength:16*1024*1024})).toString())
      :source.slice(i,i+usageReportPageSize);
    for(const row of page){
      if(!includes(row.date))continue;
      accumulateRanks(groups,row,unit,range);
    }
  }
  return [...groups.values()];
}

export async function readUsageRankings(target:ReportTarget,unit:'hour'|'day',
  options:RankRange&{limit?:number;offset?:number;version?:string}){
  const snapshot=snapshots.get(target.key);
  const {from,to,start_ms,end_ms,limit=usageResponseRowLimit,offset=0}=options;
  const version=createHash('sha256').update(JSON.stringify([target.key,snapshot?.generatedAt,unit,from,to,'rankings',start_ms,end_ms])).digest('hex').slice(0,24);
  if(options.version&&(!snapshot||options.version!==version))throw Object.assign(Error('占比已更新，请从首页重新查询'),{statusCode:409});
  const failed=unavailable.has(target.key);
  if(!snapshot)return {view:'rankings',initialized:false,report_pending:!failed,partial:true,
    version:null,rows:[] as UsageRank[],total_rows:null,next_offset:null,timezone:usageTimezone()};
  let rows=lastRanking?.version===version?lastRanking.rows:
    !from&&!to&&start_ms==null&&end_ms==null?snapshot.rankings?.[unit]:undefined;
  if(!rows){
    let pending=rankingReads.get(version);
    if(!pending){
      if(rankingReads.size>=4)throw Object.assign(Error('占比查询繁忙，请稍后重试'),{statusCode:503});
      pending=collectRankings(snapshot,unit,options).finally(()=>rankingReads.delete(version));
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
    timezone:usage.timezone,initialized:usage.initialized,partial:usage.partial||failed};
}

import {createHash} from 'node:crypto';
import {getDb} from '../../../db/index.js';
import type {AccountCycle,CycleProject} from '../../../shared/account-metrics.js';
import {cachedAccountStatus} from './account-status.js';
import {usageDirectoryPresenter,usageIdentity} from './account-usage.js';
import {getCodexEnvironment} from './environments.js';
import {estimateUsageUsd} from './usage-credits.js';
import {usageReportPageSize} from './usage-blocks.js';

export type CycleQuery={account:string;offset?:number;limit?:number};
const counters=['input_tokens','cached_input_tokens','output_tokens','total_tokens'] as const;

// The hourly report can straddle a reset. Read indexed, deduplicated receipts
// and already published quota intervals in the same read transaction.
export function accountCycle({account,offset=0,limit=usageReportPageSize}:CycleQuery) {
  const db=getDb(),environment=getCodexEnvironment(account);
  const status=cachedAccountStatus(account,environment);
  const quota=status.quota;
  const reset=quota?.resetsAt*1000,start=reset-quota?.windowDurationMins*60000;
  const now=Date.now();
  const unavailable={view:'cycle',cycle:null,partial:true,rows:[],version:null,total_rows:0,next_offset:null};
  if(environment.kind==='provider'||!status.checked_at||!status.account.email||
     !(start<=now&&now<reset&&start<=Date.parse(status.checked_at))||quota.windowDurationMins!==10080)
    return unavailable;
  const identity=usageIdentity(environment);
  const scan=db.prepare(`SELECT u.checked_at,u.partial,u.error FROM codex_usage_status u
    JOIN codex_usage_sources s USING(account) JOIN codex_usage_dedup_status d USING(account)
    WHERE u.account=? AND s.identity=? AND d.ready=1`).get(account,identity) as
    {checked_at:string;partial:number;error:string|null}|undefined;
  const end=Math.min(now,Date.parse(scan?.checked_at??''));
  if(!scan||!(end>=start))return unavailable;
  const cycle:AccountCycle={start_at:new Date(start).toISOString(),reset_at:new Date(reset).toISOString(),
    checked_at:new Date(end).toISOString(),quota_checked_at:status.checked_at,stale:status.stale,
    used_percent:quota.usedPercent,remaining_percent:quota.remainingPercent};
  if(db.prepare(`SELECT 1 FROM codex_quota_samples WHERE account=? AND identity=?
    AND checked_at>=? AND email<>? LIMIT 1`).get(account,identity,cycle.start_at,status.account.email))return unavailable;

  const directory=usageDirectoryPresenter();
  const groups=new Map<string,CycleProject>();
  const paths=new Map<string,CycleProject>();
  const receipts=db.prepare(`SELECT cwd,model,tier,input_tokens,cached_input_tokens,output_tokens,total_tokens
    FROM codex_usage_records WHERE account=? AND day IS NOT NULL AND at IS NOT NULL
    AND julianday(at)>=julianday(?) AND julianday(at)<=julianday(?) ORDER BY julianday(at)`)
    .iterate(account,cycle.start_at,cycle.checked_at) as Iterable<{
      cwd:string;model:string|null;tier:string|null}&Record<typeof counters[number],number|null>>;
  for(const {cwd,model,tier,...tokens} of receipts){
    let row=paths.get(cwd);
    if(!row){
      const info=directory(cwd),key=info.super_agent?'superAgent':info.cwd;
      row=groups.get(key);
      if(!row){
        if(groups.size>=20000)return {...unavailable,overflow:true};
        row={name:info.project_name,requests:0,tokens:{},estimated_usd:null,usd_coverage:{covered:0,total:0},actual_quota:null};
        groups.set(key,row);
      }
      paths.set(cwd,row);
    }
    row.requests++;
    for(const k of counters){
      const value=tokens[k];
      row.tokens[k]=row.tokens[k]===null||value==null||value<0?null:(row.tokens[k]??0)+value;
    }
    const usd=estimateUsageUsd(model,tier,tokens);
    row.usd_coverage.total++;
    if(usd!=null){
      row.estimated_usd=(row.estimated_usd??0)+usd;
      row.usd_coverage.covered++;
    }
  }
  const intervals=db.prepare(`SELECT data FROM codex_usage_intervals
    WHERE account=? AND identity=? AND end>? AND end<=? AND start>=? ORDER BY end`)
    .pluck().iterate(account,identity,cycle.start_at,cycle.checked_at,cycle.start_at);
  for(const data of intervals){
    const item=JSON.parse(String(data));
    if(Math.abs(item.reset-quota.resetsAt)>1)continue;
    for(const [key,points] of item.shares){
      const row=paths.get(JSON.parse(key)[2]);
      if(row)row.actual_quota=(row.actual_quota??0)+points;
    }
  }
  const rows=[...groups.values()].sort((a,b)=>(b.actual_quota??-1)-(a.actual_quota??-1)
    ||(b.estimated_usd??-1)-(a.estimated_usd??-1)||(b.tokens.total_tokens??-1)-(a.tokens.total_tokens??-1));
  const partial=!!(scan.partial||scan.error||rows.some(r=>r.tokens.total_tokens==null||r.usd_coverage.covered<r.requests));
  const version=createHash('sha256').update(JSON.stringify([account,cycle,partial,rows])).digest('hex').slice(0,24);
  return {view:'cycle',cycle,partial,version,rows:rows.slice(offset,offset+limit),total_rows:rows.length,
    next_offset:offset+limit<rows.length?offset+limit:null};
}

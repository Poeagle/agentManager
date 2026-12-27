import {quotaShare,rankingOrder,type RankingDimension} from '../../../shared/account-metrics.js';
import {createHash} from 'node:crypto';
import {accountSenders} from '../../user-daily-usage.js';
import {dailyStatement} from '../../daily-usage-facts.js';
import {getDb} from '../../../db/index.js';
import type {AccountCycle,AccountRankingRow,QuotaSegment} from '../../../shared/account-metrics.js';
import {cachedAccountStatus} from './account-status.js';
import {addBreakdown,usageDirectoryPresenter,usageIdentity} from './account-usage.js';
import {getCodexEnvironment} from './environments.js';
import {receiptUsdEstimate} from './usage-credits.js';
import {usageReportPageSize} from './usage-blocks.js';

export type RankingDay={date:string;checked_at:string;timezone:string;observed:number|null;partial:boolean;accountUsd?:number|null;report_generated_at?:string;quota_segments?:QuotaSegment[]};
export type CycleQuery={account:string;offset?:number;limit?:number;dimension?:RankingDimension;secondary?:RankingDimension;day?:RankingDay};
const counters=['input_tokens','cached_input_tokens','output_tokens','reasoning_output_tokens','total_tokens'] as const;

// The hourly report can straddle a reset. Read indexed, deduplicated receipts
// and the weekly account reading in the same read transaction.
function currentCycle(account:string) {
  const db=getDb(),environment=getCodexEnvironment(account);
  const status=cachedAccountStatus(account,environment);
  const quota=status.quota;
  const reset=quota?.resetsAt*1000,start=reset-quota?.windowDurationMins*60000;
  const now=Date.now();
  if(environment.kind==='provider'||!status.checked_at||!status.account.email||
     !(start<=now&&now<reset&&start<=Date.parse(status.checked_at))||quota.windowDurationMins!==10080)
    return null;
  const identity=usageIdentity(environment);
  const scan=db.prepare(`SELECT u.checked_at,u.partial,u.error FROM codex_usage_status u
    JOIN codex_usage_sources s USING(account) JOIN codex_usage_dedup_status d USING(account)
    WHERE u.account=? AND s.identity=? AND d.ready=1`).get(account,identity) as
    {checked_at:string;partial:number;error:string|null}|undefined;
  const end=Math.min(now,Date.parse(scan?.checked_at??''));
  if(!scan||!(end>=start))return null;
  const cycle:AccountCycle={start_at:new Date(start).toISOString(),reset_at:new Date(reset).toISOString(),
    checked_at:new Date(end).toISOString(),quota_checked_at:status.checked_at,stale:status.stale,
    used_percent:quota.usedPercent,remaining_percent:quota.remainingPercent};
  if(db.prepare(`SELECT 1 FROM codex_quota_samples WHERE account=? AND identity=?
    AND checked_at>=? AND email<>? LIMIT 1`).get(account,identity,cycle.start_at,status.account.email))return null;

  return {cycle,partial:!!(scan.partial||scan.error)};
}

export function accountCycle({account,offset=0,limit=usageReportPageSize,dimension,secondary,day}:CycleQuery) {
  const db=getDb(),weekly=day?null:currentCycle(account);
  const period=day?{view:'day',date:day.date,checked_at:day.checked_at,timezone:day.timezone,
    observed:day.observed,report_generated_at:day.report_generated_at,quota_segments:day.quota_segments,cycle:null}:{view:'cycle',cycle:weekly?.cycle??null};
  const unavailable={...period,dimension,partial:true,rows:[],version:null,total_rows:0,next_offset:null};
  if(!day&&!weekly)return unavailable;
  const observed=day?day.observed:weekly!.cycle.used_percent;
  // The ledger day is already localized. Pad the UTC evidence window for
  // timezone offsets and DST, then select exactly that day in the ledger.
  const start=day?Date.parse(day.date)-86400000:Date.parse(weekly!.cycle.start_at);
  const end=day?Math.min(start+3*86400000,Date.parse(day.checked_at)+1):Date.parse(weekly!.cycle.checked_at)+1;
  // Do not expand legacy view=cycle responses unless a dimension is requested.
  const levels:RankingDimension[]=dimension?rankingOrder(dimension,secondary):['project'];
  const directory=usageDirectoryPresenter();
  const paths=new Map<string,ReturnType<typeof directory>>();
  type Bucket={row:AccountRankingRow;children:Map<string|null,Bucket>};
  const groups=new Map<string|null,Bucket>();
  let count=0;
  const receipts=dailyStatement(db,`${dimension?accountSenders(db):''}
    SELECT ${dimension?'u.username':'NULL'} sender,l.cwd,l.model,l.tier,l.input_tokens,l.cached_input_tokens,l.output_tokens,l.reasoning_output_tokens,l.total_tokens
    FROM codex_usage_records l
    ${dimension?'LEFT JOIN senders s ON s.event_id=l.event_id LEFT JOIN users u ON u.id=s.actor':''}
    WHERE l.account=@account AND l.day IS NOT NULL AND ${day?'l.day=@date AND (l.at IS NULL OR julianday(l.at)<=julianday(@last))':`l.at IS NOT NULL
      AND julianday(l.at)>=julianday(@first) AND julianday(l.at)<=julianday(@last) ORDER BY julianday(l.at)`}`)
    .iterate({account,start,end,date:day?.date,first:weekly?.cycle.start_at,last:day?.checked_at??weekly?.cycle.checked_at}) as Iterable<{
      sender:string|null;cwd:string;model:string|null;tier:string|null}&Record<typeof counters[number],number|null>>;
  for(const {sender,cwd,model,tier,...tokens} of receipts){
    let project=paths.get(cwd);
    if(!project){
      project=directory(cwd);
      paths.set(cwd,project);
    }
    const keys={project:project.super_agent?'superAgent':project.cwd,user:sender,model};
    const usd=receiptUsdEstimate(model,tier,tokens);
    let buckets=groups;
    for(const level of levels){
      const key=keys[level];
      let bucket=buckets.get(key);
      if(!bucket){
        if(++count>20000)return {...unavailable,overflow:true};
        const name=level==='project'?project.project_name:level==='user'?sender??'未归属':model??'未知模型';
        const row:AccountRankingRow={name,requests:0,tokens:{},estimated_usd:null,usd_coverage:{covered:0,total:0},actual_quota:null};
        if(level==='user'&&sender==null)row.unattributed=true;
        if(day&&level==='project'&&!project.super_agent)row.cwd=project.cwd;
        bucket={row,children:new Map()};
        buckets.set(key,bucket);
      }
      const {row}=bucket;
      buckets=bucket.children;
      row.requests++;
      for(const k of counters){
        const value=tokens[k];
        row.tokens[k]=row.tokens[k]===null||value==null||value<0?null:(row.tokens[k]??0)+value;
      }
      row.usd_coverage.total++;
      if(usd!=null){
        row.estimated_usd=(row.estimated_usd??0)+usd.amount;
        row.usd_breakdown=addBreakdown(row.usd_breakdown,usd.breakdown);
        row.usd_coverage.covered++;
      }
    }
  }
  // Allocate before sorting or pagination, regardless of when the meter ticked.
  let total=0;
  for(const {row} of groups.values())total+=row.estimated_usd??0;
  const denominator=day?.accountUsd===undefined?total:day.accountUsd??0;
  const mismatch=Math.abs(total-denominator)>1e-9*Math.max(1,denominator);
  let partial=!!(weekly?.partial||day?.partial||mismatch||observed==null||total<=0&&observed>0);
  function finish(buckets:Map<string|null,Bucket>):AccountRankingRow[]{
    const rows:AccountRankingRow[]=[];
    for(const {row,children} of buckets.values()){
      row.actual_quota=quotaShare(row.estimated_usd,denominator,observed);
      if(row.unattributed||row.tokens.total_tokens==null||row.usd_coverage.covered<row.requests)partial=true;
      if(children.size)row.children=finish(children);
      rows.push(row);
    }
    return rows.sort((a,b)=>(b.actual_quota??-1)-(a.actual_quota??-1)
      ||(b.estimated_usd??-1)-(a.estimated_usd??-1)||(b.tokens.total_tokens??-1)-(a.tokens.total_tokens??-1));
  }
  const rows=finish(groups);
  const version=createHash('sha256').update(JSON.stringify([account,period,levels,partial,rows])).digest('hex').slice(0,24);
  return {...period,dimension,secondary,partial,version,rows:rows.slice(offset,offset+limit),total_rows:rows.length,
    next_offset:offset+limit<rows.length?offset+limit:null};
}

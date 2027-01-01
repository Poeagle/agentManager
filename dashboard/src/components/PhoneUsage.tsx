import {costReadings,metricText} from './metric-text';
import {walletRow} from './wallet-usage';
import {ConversationContextUsage} from './ConversationContextUsage';
import {useAccountRanking} from './use-account-ranking';
import {metricColor,tokenMetric} from '../lib/usage-color';
import {quotaColor} from '../lib/quota-color';
import { rankingDimensions, rankingOrder, type RankingDimension, type AccountCycle, type QuotaSegment, type AccountRankingRow } from '../../../server/src/shared/account-metrics';
import { contextUsedPercent, recordedCachePercent, uncachedInputTokens } from '../lib/session-metadata';
import {UsageTreeLabel} from './UsageTreeLabel';
import { ArrowDown, ChartColumn, ChevronRight, Info, X } from 'lucide-react';
import { Fragment, useEffect, useRef, useState, useSyncExternalStore, type ReactNode, type ComponentProps } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type CodexEngineBalance, type AgentWeeklyQuota, type ConversationControlsData, type ConversationCostEstimate, type ConversationInterval, type DailyUsageGroup } from '../lib/api';
import {UsageActivityTime} from './UsageActivityTime';
import { displayTimeZone, estimatedServerNow, formatDisplayTimestamp } from '../lib/display-clock';
import { dailyBreakdown, useBeijingDay, useDailyAgentUsage, useDailyUsageScope } from '../lib/use-daily-user-usage';
import {TableFrame,TableSpanningCell} from './table/DataTable';
import { Dialog } from './Dialog';
import { compactUsageCosts, dailyQuotaText, estimatedTokenAmount, formatEstimatedTokenCost } from './estimated-token-cost';
import { aggregateMetrics,groupUsage,usageUserTitle,type Metrics,type UsageRow } from './codex-usage-groups';
import { UsageAnalysis, UsageMetric, type HourPreview } from './UsageAnalysis';
import { usageTimestamp, type UsageSelection } from './usage-date-range';
import type { UsageResponse } from './ProviderUsageReport';
import { formatUsageTokens, readAccountPages, readProviderReport, tokenMetrics } from './usage-report-data';

const compact = new Intl.NumberFormat('en', { notation:'compact', maximumFractionDigits:1 });
type Usage = ConversationInterval & {costs?: ConversationCostEstimate[]};
const tokens = (value?: number | null) => value == null || value < 0 ? '—' : compact.format(value);
const total = (usage?: Usage | null) => usage?.tokens?.total_tokens ?? (usage?.requests === 0 ? 0 : null);
function costsOf(usage?: Usage | null) {
  return compactUsageCosts(usage?.costs?.length ? usage.costs : usage?.cost ? [usage.cost] : []);
}
function amounts(usage?: Usage | null) {
  return costReadings(costsOf(usage), !!usage?.complete, true);
}

function cachePercent(usage?:Usage) {
  return usage?.reasons?.includes('counter_mismatch') ? null : recordedCachePercent(usage?.tokens);
}

function QuotaShare({value}:{value:number|null}) {
  const text=dailyQuotaText(value);
  return <b>{metricText(text??'—', value!=null && text ? metricColor('quota',value) : undefined)}</b>;
}

export function PhoneDailyUsage({userId}:{userId:string}) {
  const {queryKey,timezone,connected}=useDailyUsageScope(userId);
  const daily=useQuery({
    queryKey:[...queryKey,'ranking'],
    queryFn:({signal})=>api.auth.dailyUsage(timezone,signal,'project','ranking'),
    staleTime:connected?Infinity:0,refetchInterval:connected?false:30_000,retry:false,
  });
  const {data,isError}=daily;
  const [open,setOpen]=useState(false);
  const amount = amounts(data?.usage);
  const cache=cachePercent(data?.usage);
  const sum=tokens(total(data?.usage));
  const hit = cache == null ? null : Math.round(cache) + '%';
  const shares = (data?.quota_by_engine?.length
    ? data.quota_by_engine.map(account=>account.estimated_quota_percent)
    : [data?.estimated_quota_percent]).filter((n): n is number => dailyQuotaText(n) != null);
  return <div className="phone-daily" role="group" aria-label="当前用户今日用量">
    <button type="button" aria-label="查看我的今日项目排名" aria-haspopup="dialog" aria-expanded={open}
      title={isError ? '今日用量读取失败' : '本人今日 Token、预估金额和预计消耗的周额度'} onClick={()=>setOpen(true)}>
      <strong className="phone-token-counts" aria-label={`总量 ${sum}，缓存率 ${hit ?? '—'}`}>
        {metricText(sum, metricColor('tokens',total(data?.usage)))}{cache!=null&&<em> ({metricText(hit, metricColor('cacheRate',cache))})</em>}
      </strong>
      <span>{amount ? <b>{amount}</b> : '—'} | {shares.length ? shares.map((n,i)=>
        <Fragment key={i}>{i>0 && ' · '}<em>{metricText(dailyQuotaText(n), metricColor('quota',n))}</em></Fragment>) : '—'}</span>
    </button>
    {open && <Ranking title="我的今日项目排名" byQuota={false} query={daily} onClose={()=>setOpen(false)}
      report={data?.breakdown && {personal:data.usage,rows:data.breakdown.rows.map(personalRow)}}/>}
  </div>;
}

type Row = {name:string;metrics?:Metrics;requests?:number;project?:DailyUsageGroup;children?:Row[]; details?:AccountRankingRow; tokens?:number|null; amount?:number|null; unit?:string; quota?:number|null; partial?:boolean};
type Report = {rows:Row[];pricing?:ApiPricing;recovered?:number;retained?:boolean;hours?:{rows:UsageRow[];timezone:string;date:string;path:string;snapshot?:string;checked:string|null};personal?:Usage;segments?:QuotaSegment[];segment?:QuotaSegment;observed?:number|null;cycle?:AccountCycle|null;today?:string; partial?:boolean};
type Toggle = {onClose:()=>void};

function personalRow(row:DailyUsageGroup):Row {
  const costs=costsOf(row.usage);
  const [cost]=costs.length ? costs : compactUsageCosts([
    ...(row.estimated_api_costs ?? []),
    ...(row.estimated_credits != null ? [{amount:row.estimated_credits,unit:'credits',complete:row.estimated_credits_complete}] : []),
  ]);
  const price=cost && estimatedTokenAmount(cost.amount,cost.unit);
  return {project:row,name:row.name,tokens:total(row.usage),amount:price?.amount,unit:price?.unit,
    quota:row.estimated_quota_percent,partial:!row.usage.complete || cost?.complete===false};
}

function PersonalSummary({usage}:{usage:Usage}) {
  const sum=total(usage);
  return <div className="ranking-summary" aria-label="本人今日合计" role="group">
    <div>
      <span title={exact(sum)}><b>{metricText(formatUsageTokens(sum), metricColor('tokens',sum))}</b> Token</span>
      <span><b>{metricText(formatUsageTokens(usage.requests), metricColor('requests',usage.requests))}</b> 次请求</span>
      <span>预估 <b>{amounts(usage)??'—'}</b></span>
    </div>
  </div>;
}

function PersonalEntry({row,rank,usage}:{row:Row;rank:number;usage:Usage}) {
  const [open,setOpen]=useState(false);
  const {tokens,requests,tool_calls}=usage;
  const hit=cachePercent(usage);
  const [cost]=costsOf(usage);
  const parts=cost?.breakdown;
  const metric=(label:string,count:number|null|undefined,amount?:number|null,kind:'tokens'|'output'|'requests'='tokens')=>{
    const price=cost && estimatedTokenAmount(amount,cost.unit);
    return <div title={exact(count)}>
      <dt>{label}</dt>
      <dd>{metricText(formatUsageTokens(count), metricColor(kind,count))}
        {price && <span> ({metricText(formatEstimatedTokenCost(price.amount,price.unit,!!row.partial), metricColor('amount',price.amount))})</span>}
      </dd>
    </div>;
  };
  return <>
    <tr data-depth="0">
      <td>{row.amount==null?'—':rank}</td>
      <th scope="row">
        <button type="button" className="ci-group-label" aria-expanded={open} aria-label={(open?'收起 ':'展开 ')+row.name}
          onClick={()=>setOpen(value=>!value)}>
          <span className="ci-model-toggle" aria-hidden="true"><ChevronRight size={13}/></span>
          <span className="ci-group-title" title={row.name}>{row.name}</span>
        </button>
      </th>
      <td>{metricText(formatUsageTokens(requests), metricColor('requests',requests))}</td>
      <td>{metricText(hit==null?'—':hit.toFixed(2)+'%', hit==null?undefined:metricColor('cacheRate',hit))}</td>
      <td title={exact(row.tokens)}>{metricText(formatUsageTokens(row.tokens), metricColor('tokens',row.tokens))}</td>
      <td>{metricText(formatEstimatedTokenCost(row.amount,row.unit??'',!!row.partial), metricColor('amount',row.amount))}</td>
    </tr>
    {open && <tr data-depth="1"><TableSpanningCell columnCount={6} data-preview-interactive="">
      <dl role="group" aria-label={row.name+'用量明细'} className="personal-breakdown">
        {metric('未缓存输入',usage.reasons?.includes('counter_mismatch')?null:uncachedInputTokens(tokens),parts?.input)}
        {metric('缓存输入',tokens?.cached_input_tokens,parts?.cache)}
        {metric('输出',tokens?.output_tokens,parts?.output,'output')}
        {metric('其中推理',tokens?.reasoning_output_tokens,parts?.reasoning,'output')}
        {metric('工具调用',tool_calls,null,'requests')}
      </dl>
    </TableSpanningCell></tr>}
  </>;
}

function PersonalRanking({userId,engine,onClose}:{userId:string;engine:string}&Toggle) {
  const {queryKey,timezone,connected}=useDailyUsageScope(userId);
  const query=useQuery({...dailyBreakdown(queryKey,timezone,'engine'),
    refetchInterval:connected?false:30_000});
  const groups=query.data?.breakdown?.rows;
  const rows=groups?.find(row=>row.key===engine||row.binding_aliases?.includes(engine))?.children ?? [];
  return <Ranking title="本人今日项目排名 · 当前账号" onClose={onClose}
    byQuota query={query} report={groups && {rows:rows.map(personalRow)}}/>;
}

export type AccountReport = {
  id:string;
  path:string;
  quota?:AgentWeeklyQuota|null;
  walletFailed?:boolean;
  wallet?:Partial<CodexEngineBalance> & {stale?:boolean};
  mode:'quota'|'balance'|'provider';
};

function todayRange(day:string,checked:string|null,timezone:string) {
  const start=day.slice(5)+' 00:00';
  if(checked && Number.isFinite(Date.parse(checked))){
    const cutoff=new Intl.DateTimeFormat('sv-SE',{timeZone:timezone||displayTimeZone,
      year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(checked));
    if(cutoff.slice(0,10)===day)return start+' 至 '+cutoff.slice(11,16);
  }
  return start+' 起，等待今日采集';
}

type ApiPricing={currency:string;useApiCost:boolean};

function apiProjects(groups:ReturnType<typeof groupUsage>,pricing:ApiPricing):Row[]{
  return groups.map(({label,metrics})=>{
    const price=pricing.useApiCost?metrics.api_cost:undefined;
    const coverage=pricing.useApiCost?price?.coverage:metrics.usd_coverage;
    // Provider rows may only carry API coverage. Their fallback USD count is per model.
    const requests=coverage?.total??metrics.usd_coverage?.total;
    return {name:label,metrics,requests,tokens:metrics.tokens.total_tokens,
      amount:pricing.useApiCost?price?.amount:metrics.estimated_usd,unit:pricing.currency,
      partial:!!coverage && coverage.covered<coverage.total};
  }).sort((a,b)=>((b.amount??-1)-(a.amount??-1)) || ((b.tokens??-1)-(a.tokens??-1)));
}

async function loadAccount(account:AccountReport,day:string,hourly:boolean,signal:AbortSignal):Promise<Report|null> {
  const root=account.path+'?'+new URLSearchParams({from:day,to:day});
  const {usage}=account.mode==='provider'&&!hourly
    ? await readProviderReport<UsageResponse>(root+'&dimension=project','all',0,'',signal)
    : await readAccountPages(root+(hourly?'&granularity=hour':''),signal);
  if (usage.report_pending===false) throw Error('报表生成失败');
  if (usage.report_pending || usage.initialized===false) return null;
  const pricing={currency:usage.api_pricing?.currency||'USD',useApiCost:account.mode==='provider'||!!usage.api_pricing?.currency};
  const timezone=usage.timezone||displayTimeZone;
  const hours=hourly?{path:account.path,date:day,checked:usage.checked_at,timezone,rows:usage.rows.filter(row=>row.date===day)}:undefined;
  return {pricing,hours,today:todayRange(day,usage.checked_at,timezone),partial:usage.partial,
    recovered:usage.recovered_requests,retained:usage.progress?.history_state==='retained',
    rows:hourly?[]:apiProjects(usage.groups??groupUsage(usage.rows,'project'),pricing)};
}

const labels={project:'项目',user:'用户'};
function toRankingRow(details:AccountRankingRow):Row{
  return {name:details.name,details,tokens:details.tokens.total_tokens,quota:details.actual_quota,
    amount:details.estimated_usd,unit:'USD',partial:details.usd_coverage.covered<details.requests,
    children:details.children?.map(toRankingRow)};
}
async function loadRanking(account:AccountReport,cycle:boolean,dimension:RankingDimension|'hour',day:string,signal:AbortSignal):Promise<Report|null> {
  if(account.mode!=='quota')return loadAccount(account,day,dimension==='hour',signal);
  const range=cycle?'view=cycle':new URLSearchParams({from:day,to:day}).toString();
  if(dimension==='hour'){
    const {usage}=await readAccountPages(account.path+'?'+range+'&view=periods&granularity=hour',signal);
    if(usage.report_pending===false)throw Error('小时报表不可用');
    if(usage.report_pending||usage.initialized===false)return null;
    if(usage.view!=='periods')throw Error('小时报表不可用');
    return {rows:[],hours:{path:account.path,date:day,checked:usage.checked_at,snapshot:usage.report_generated_at,rows:usage.rows.filter(row=>row.date===day),timezone:usage.timezone||displayTimeZone},
      today:todayRange(day,usage.checked_at,usage.timezone),partial:usage.partial};
  }
  const {usage}=await readAccountPages<AccountRankingRow>(account.path+'?'+range+'&dimension='+dimension,signal);
  if(usage.report_pending===false||usage.dimension!==dimension)throw Error('排名报表不可用');
  if(usage.report_pending||usage.initialized===false)return null;
  return {cycle:usage.cycle,observed:usage.observed,segments:usage.quota_segments,
    today:cycle?undefined:todayRange(day,usage.checked_at,usage.timezone),
    partial:usage.partial,rows:usage.rows.map(toRankingRow)};
}

function AccountRanking({account,name,userId,onClose}:{account:AccountReport;name:string;userId:string}&Toggle) {
  const day=formatDisplayTimestamp(useBeijingDay()).slice(0,10);
  const subscription=account.mode==='quota';
  const [cycle,setCycle]=useState(subscription);
  const [dimension,setDimension]=useState<RankingDimension>('project');
  const [hourly,setHourly]=useState(false);
  const view=hourly?'hour':dimension;
  function changePeriod(next:boolean){
    setHourly(false);
    setCycle(next);
  }
  const [selectedStart,setSelectedStart]=useState<number|string|null>(null);
  const query=useQuery({
    queryKey:[account.mode==='provider'?'claude-insights':'codex-insights',account.id,'ranking',userId,account.mode,
      view,cycle?'cycle':day,cycle?account.quota?.resetsAt:null],
    queryFn:({signal})=>{
      const bounded=AbortSignal.any([signal,AbortSignal.timeout(16_000)]);
      return loadRanking(account,cycle,view,day,bounded);
    },
    staleTime:30_000,retry:false,
    refetchInterval:q=>q.state.data===null && !q.state.error ? 5000 : 300_000,
  });
  const {refetch}=query;
  const deadline=cycle && query.data?.cycle ? Date.parse(query.data.cycle.reset_at) : null;
  useEffect(()=>{
    if(deadline==null)return;
    const timer=setTimeout(()=>void refetch(),Math.max(0,deadline-estimatedServerNow()));
    return ()=>clearTimeout(timer);
  },[deadline,refetch]);
  const chartButton=<button className="ranking-chart-toggle" type="button" aria-pressed={hourly}
    title="查看今日每小时柱状图" onClick={()=>{setCycle(false);setHourly(subscription || !hourly);}}>
    <ChartColumn aria-hidden="true" size={15}/>每小时
  </button>;
  const actions=<div className="ranking-period ranking-views" role="group" aria-label="统计范围">
    {subscription && <button type="button" aria-pressed={cycle} onClick={()=>changePeriod(true)}>本轮</button>}
    <button type="button" aria-pressed={!cycle&&!hourly} onClick={()=>changePeriod(false)}>今日</button>
    {chartButton}
  </div>;
  const segments=subscription&&!cycle&&!query.isError?splitRanking(query.data):undefined;
  const segment=segments?.find(s=>(s.start_ms??s.start)===selectedStart);
  const report:Report|null|undefined=segment?{
    segment,rows:segment.rows.map(toRankingRow),observed:segment.quota,partial:segment.partial,
    today:day.slice(5)+' '+segment.start+' 至 '+segment.end,
  }:query.data;
  const dimensions=subscription && <div className="ranking-period" data-dimension={dimension} role="group" aria-label="排名维度">
    {rankingDimensions.map(key=><button key={key} type="button" aria-pressed={dimension===key}
      onClick={()=>setDimension(key)}>{labels[key]}</button>)}
  </div>;
  const resetOptions=segments && <div className="ranking-period ranking-reset" role="group" aria-label="今日时段">
    {segments.map((item,index)=><button type="button" key={item.start_ms??item.start}
      aria-pressed={segment===item} title={item.start+'–'+item.end}
      onClick={()=>setSelectedStart(item.start_ms??item.start)}>{segmentName(index,segments.length)}</button>)}
    <button type="button" aria-pressed={!segment} onClick={()=>setSelectedStart(null)}>总计</button>
  </div>;
  return <Ranking resetOptions={resetOptions} dimension={dimension} hourlyDay={hourly?day:undefined} hourlyKey={['codex-insights',account.id,'ranking',userId]} dimensions={dimensions} title={hourly?'账号今日每小时用量':subscription?'账号'+labels[dimension]+'排名':'当前账号今日项目排名'} byQuota={subscription} query={query}
    name={name} actions={actions} cycle={cycle} report={report}
    walletFailed={account.walletFailed || account.wallet?.status==='unavailable'}
    wallet={account.wallet && formatDisplayTimestamp(account.wallet.checkedAt).startsWith(day) ? account.wallet : undefined}
    quota={account.quota} onPeriod={subscription?changePeriod:undefined} onClose={onClose}/>;
}

export function AccountRankingButton({account,userId,isAdmin,amount,amountLabel,name,children}:{
  account:AccountReport;userId:string;isAdmin:boolean;amount:ReactNode;amountLabel:string;name:string;children?:ReactNode;
}) {
  const [open,setOpen]=useState(false);
  const onClose=()=>setOpen(false);
  const period=isAdmin && account.mode==='quota'?'本轮和今日':'今日';
  return <>
    {!children && <span className="phone-account-name" title={name}>{name}</span>}
    <button type="button" className={children?'desktop-account':'phone-account'}
      aria-label={`${name} 当前会话剩余额度或余额 ${amountLabel}，查看${period}项目排名${isAdmin&&account.mode==='quota'?'和用户排名':''}`}
      aria-haspopup="dialog" aria-expanded={open} onClick={()=>setOpen(true)}>
      {children || <span>{amount}</span>}
    </button>
    {open && (isAdmin ? <AccountRanking name={name} account={account} userId={userId} onClose={onClose}/>
      : <PersonalRanking userId={userId} engine={account.id} onClose={onClose}/>)}
  </>;
}

const exact=(value?:number|null)=>value==null?'—':value.toLocaleString('en-US');
const shortTime=(stamp:string)=>formatDisplayTimestamp(stamp).slice(5,16);
function splitRanking(report?:Report|null){
  const segments=report?.segments;
  if(!report?.cycle&&segments&&segments.length>1&&segments.every(s=>s.rows))
    return segments as (QuotaSegment & {rows:AccountRankingRow[]})[];
}
function segmentName(index:number,count:number){
  return index===0?'重置前':index===count-1?'重置后':'第'+(index+1)+'段';
}
const narrowRanking=typeof window==='undefined'?undefined:window.matchMedia?.('(max-width: 580px)');
function subscribeRankingWidth(notify:()=>void){
  narrowRanking?.addEventListener('change',notify);
  return ()=>narrowRanking?.removeEventListener('change',notify);
}
const isNarrowRanking=()=>narrowRanking?.matches??false;

function AccountHeading({name,report,quota,rangeActions}:{rangeActions?:ReactNode;name:string;report?:Report|null;quota?:AgentWeeklyQuota|null}){
  const cycle=report?.cycle;
  const weekly=cycle ?? (quota && (!quota.resetsAt||quota.resetsAt*1000>estimatedServerNow()) ? {
    used_percent:quota.usedPercent,remaining_percent:quota.remainingPercent,stale:quota.stale,
    reset_at:quota.resetsAt?new Date(quota.resetsAt*1000).toISOString():null,quota_checked_at:quota.checkedAt,
  }:null);
  const today=!rangeActions && !cycle && report ? reportQuota(report) : null;
  const reset=weekly?.reset_at && <span className="ranking-reset-time">重置 {shortTime(weekly.reset_at)}</span>;
  const inlineQuota=!!(rangeActions && weekly);
  const identity=<>
    <h3>{name}</h3>
    {weekly && <div className="ranking-week">
      <span>已用 <b>{metricText(weekly.used_percent, metricColor('quota',weekly.used_percent))}%</b></span>
      <span>剩余 <b>{metricText(weekly.remaining_percent, quotaColor(weekly.remaining_percent))}%</b></span>
      {!inlineQuota && reset}
    </div>}
  </>;
  return <div className="ranking-account">
    {inlineQuota?<div className="ranking-identity">{identity}</div>:identity}
    {(cycle||report?.today||rangeActions) && <div className="ranking-range">
      {inlineQuota && reset}
      <span aria-live={rangeActions?'polite':undefined}>{cycle?shortTime(cycle.start_at)+' 至 '+shortTime(cycle.checked_at):report?.today}</span>
      {!rangeActions && !cycle && (report?.segment||today!=null) && <span>{report?.segment?'本段':'今日'}耗用 <QuotaShare value={today}/></span>}
      {rangeActions}
      {weekly?.quota_checked_at && <span className="ranking-detail">额度采样 {shortTime(weekly.quota_checked_at)}</span>}
    </div>}
    {!cycle && !splitRanking(report) && report?.segments && report.segments.length>1 && <div className="ranking-segments">
      {report.segments.map((segment,index,all)=><span key={index}>
        {segmentName(index,all.length)} {segment.start}–{segment.end} <QuotaShare value={segment.quota}/>
      </span>)}
    </div>}
    {weekly?.stale && <p role="status">额度采样已过期，显示上次读数</p>}
  </div>;
}

function allocatedQuota(rows:Row[]){
  return rows.reduce<number|null>((sum,row)=>row.quota==null?sum:(sum??0)+row.quota,null);
}

function reportQuota(report:Report){
  return report.observed===undefined?allocatedQuota(report.rows):report.observed;
}

function AccountSummary({label,report,compact}:{label:string;report:Report;compact:boolean}) {
  const [expanded,setExpanded]=useState(false);
  const {rows,cycle}=report;
  const known=rows.filter(row=>row.amount!=null);
  const amount=known.length?known.reduce((n,row)=>n+row.amount!,0):null;
  const sum=rows.length && rows.every(row=>row.tokens!=null)?rows.reduce((n,row)=>n+row.tokens!,0):null;
  const counts=rows.map(row=>row.details?.requests??row.requests);
  const requests=counts.length && counts.every(n=>n!=null)?counts.reduce((sum,n)=>sum+n,0):null;
  const currency='USD';
  const partial=rows.some(row=>row.partial||row.amount==null);
  const estimate=formatEstimatedTokenCost(amount,currency,partial);
  const allocated=cycle?allocatedQuota(rows):null;
  const difference=cycle && allocated!=null?cycle.used_percent-allocated:null;
  const discrepancy=difference!=null && Math.abs(difference)>=0.005 &&
      <span>{difference>0?'分摊差额':'分摊超出'} <QuotaShare value={Math.abs(difference)}/></span>;
  const info=<button type="button" className="ranking-info" aria-label="统计说明" aria-expanded={expanded}
          onClick={()=>setExpanded(value=>!value)}><Info size={15}/></button>;
  const notes=expanded && <div className="ranking-notes" data-preview-interactive="">
      <p>剩余额度、余额和缓存命中率越高越绿。消耗量、费用和占用率越高越红。</p>
      <p className="ranking-detail">括号内为预估金额（{currency}）。缓存输入已计入输入，缓存率为缓存输入占全部输入的比例。</p>
      <p>「加速」表示该项目的请求全部使用加速档。混用时，百分比表示加速请求次数占该行调用次数的比例。</p>
      <p>调用次数为所选时段内该行的用量请求数，活跃时间取最近一笔请求的时间。展开后只统计该用户在该项目中的请求。</p>
      <p>平台请求按发送人统计，平台外请求按工作目录识别用户，同名合并。展开的明细已计入上一级。</p>
      <p>按耗用额度从高到低排名。{label}耗用额度 = {cycle?'本轮':report.segment?'本段':'今日'}账号耗用 × {label}预估金额 ÷ 同期账号预估总额。仅计入已估价部分，缺少依据时显示「—」。逐项四舍五入后相加可能有尾差。</p>
      {cycle && allocated!=null && <p>本轮已分摊 <QuotaShare value={allocated}/></p>}
    </div>;
  if(compact){
    const quota=cycle?allocated:reportQuota(report);
    if(!rows.length && quota==null)return null;
    const quotaLabel=cycle?'分摊额度':report.segment?'本段耗用':'今日耗用';
    return <div className="ranking-summary">
      <div className="flex items-center"><div className="ci-metrics flex-1">
        <span><UsageMetric metric="amount" value={amount} currency={currency} partial={partial}/></span>
        <span><UsageMetric metric="quota" label={quotaLabel} value={quota}/></span>
        <span><UsageMetric metric="tokens" value={sum} showTokens/></span>
        <span><UsageMetric metric="requests" value={requests}/></span>
      </div>{info}</div>
      {discrepancy}
      {notes}
    </div>;
  }
  return <div className="ranking-summary">
    {discrepancy}
    <div>{rows.length>0 && <>
      <span title={exact(sum)}><b>{metricText(formatUsageTokens(sum), metricColor('tokens',sum))}</b> Token</span>
      {requests!=null && <span className="ranking-detail"><b>{metricText(formatUsageTokens(requests), metricColor('requests',requests))}</b> 次请求</span>}
    </>}
      <span className="ranking-estimate">
        {rows.length>0 && <span>预估 <b>{metricText(estimate, metricColor('amount',amount))} {currency}</b></span>}
        {info}
      </span>
    </div>
    {notes}
  </div>;
}

function useRankingSwipe(onPeriod?: (cycle:boolean)=>void):ComponentProps<typeof Dialog>['touchHandlers'] {
  const start=useRef<{x:number;y:number;id:number}|null>(null);
  if(!onPeriod)return;
  return {
    onTouchStart({touches,target}) {
      if(target instanceof Element && target.closest('[role=slider]')){start.current=null;return;}
      const first=touches[0];
      start.current=touches.length===1?{x:first.clientX,y:first.clientY,id:first.identifier}:null;
    },
    onTouchMove({touches}) {
      const p=start.current;
      if(!p || touches.length!==1){start.current=null;return;}
      const dx=Math.abs(touches[0].clientX-p.x),dy=Math.abs(touches[0].clientY-p.y);
      if(dy>10 && dy>=dx)start.current=null;
    },
    onTouchCancel(){start.current=null;},
    onTouchEnd({touches,changedTouches}) {
      const p=start.current, last=changedTouches[0];
      start.current=null;
      if(!p || touches.length || last?.identifier!==p.id || window.getSelection()?.isCollapsed===false)return;
      const dx=last.clientX-p.x,dy=last.clientY-p.y;
      if(Math.abs(dx)>=48 && Math.abs(dx)>Math.abs(dy)*1.5)onPeriod(dx>0);
    },
  };
}

function RankingNumbers({metrics,requests,partial}:{metrics:Metrics;requests?:number;partial:boolean}){
  const hit=recordedCachePercent(metrics.tokens);
  const [input,cache,,,output,total]=tokenMetrics(metrics,false);
  const cell=({key,count,cost,amount}:typeof input)=><td className="ranking-detail" title={count==null?undefined:exact(count)+' Token'}>
    <span>{metricText(formatUsageTokens(count), metricColor(tokenMetric(key),count))}</span>{' '}
    <span className="ranking-cost">({metricText(cost, metricColor('amount',amount))})</span>
  </td>;
  return <>
    <td>{metricText(formatUsageTokens(requests), metricColor('requests',requests))}</td>
    {cell(input)}{cell(cache)}
    <td className="ranking-detail">{metricText(hit==null?'—':hit.toFixed(2)+'%', hit==null?undefined:metricColor('cacheRate',hit))}</td>
    {cell(output)}{cell(total)}
    <td className="ranking-compact" title={exact(total.count)}>{metricText(formatUsageTokens(total.count), metricColor('tokens',total.count))}</td>
    <td className="ranking-compact ranking-price">{metricText(formatEstimatedTokenCost(total.amount,'USD',partial), metricColor('amount',total.amount))}</td>
    <td>{metricText(dailyQuotaText(metrics.actual_quota)??'—', metricColor('quota',metrics.actual_quota))}</td>
  </>;
}

function accelerationBadge(row?:AccountRankingRow) {
  const count=row?.accelerated_requests;
  if(!row||!count||!Number.isSafeInteger(count)||!Number.isSafeInteger(row.requests)||count<1||count>row.requests)return;
  const percent=100*count/row.requests;
  const share=percent<0.1?'<0.1':percent>99.9?'>99.9':String(Number(percent.toFixed(1)));
  return {text:count===row.requests?'加速':`加速 ${share}%`,description:`加速请求 ${exact(count)} / ${exact(row.requests)}`};
}

const preciseCost=new Intl.NumberFormat('en-US',{maximumSignificantDigits:14});
function apiAmount(amount?:number|null,partial=false){
  if(amount==null)return '—';
  const value=amount>0&&amount<0.0001?'<0.0001':amount.toFixed(4);
  return partial?value+'*':value;
}

function ApiProjectTable({title,rows,pricing}:{title:string;rows:Row[];pricing:ApiPricing}){
  const {currency,useApiCost}=pricing;
  const showCoverage=rows.some(row=>row.partial);
  return <TableFrame label={title} pagination={false} tableClassName="phone-ranking-table api-projects"
    header={<><th>项目</th><th aria-label="调用次数">{showCoverage?'已计价 / 次数':'次数'}</th><th>输入</th><th>缓存输入</th><th>非缓存输入</th>
      <th>缓存率</th><th>推理</th><th>输出</th><th>总量 ({currency})</th></>}>
    {rows.map(({name,metrics,requests,partial},index)=>{
      if(!metrics)return null;
      const coverage=useApiCost?metrics.api_cost?.coverage:metrics.usd_coverage;
      const hit=recordedCachePercent(metrics.tokens);
      const [input,cache,uncached,reasoning,output,total]=tokenMetrics(metrics,useApiCost,currency);
      const cell=({key,count,amount}:typeof total)=>{
        const cost=amount==null?'—':preciseCost.format(amount)+' '+currency;
        return <td title={`${exact(count)} Token (${cost})`}>{metricText(formatUsageTokens(count), metricColor(tokenMetric(key),count))}{' '}
          {(count!=null||amount!=null)&&<span className="ranking-cost">({metricText(apiAmount(amount,partial), metricColor('amount',amount))})</span>}</td>;
      };
      return <tr key={name+index}>
        <th scope="row">{name}</th>
        <td>{showCoverage&&coverage?<span title="已计价 / 调用次数">{metricText(formatUsageTokens(coverage.covered),metricColor('requests',coverage.covered))} / {metricText(formatUsageTokens(coverage.total),metricColor('requests',coverage.total))}</span>:metricText(formatUsageTokens(requests),metricColor('requests',requests))}</td>
        {cell(input)}{cell(cache)}{cell(uncached)}
        <td>{metricText(hit==null?'—':hit.toFixed(2)+'%', hit==null?undefined:metricColor('cacheRate',hit))}</td>
        {cell(reasoning)}{cell(output)}{cell(total)}
      </tr>;
    })}
  </TableFrame>;
}

function RankingEntry({row,levels,cycle,depth=0}:{row:Row;levels:RankingDimension[];cycle?:boolean;depth?:number}){
  const [open,setOpen]=useState(false);
  const kind=levels[depth];
  return <>
    <tr data-depth={depth}>
      <th scope="row" aria-label={row.name}>
        <UsageTreeLabel badge={kind==='project'?accelerationBadge(row.details):undefined} label={row.name} title={usageUserTitle(row.name,row.details?.directory_requests)}
          kind={kind} childKind={levels[depth+1]} depth={depth} size={levels[depth+1]?row.children?.length??0:0}
          countColor={metricColor('children',row.children?.length)} open={open} toggle={()=>setOpen(!open)}/>
      </th>
      <td className="ranking-activity">
        <UsageActivityTime at={row.details?.last_active_ms} showDate={!!cycle}/>
      </td>
      <RankingNumbers metrics={row.metrics??row.details!} requests={row.details?.requests??row.requests} partial={!!row.partial}/>
    </tr>
    {open && row.children?.map((child,i)=><RankingEntry key={child.name+i} row={child} depth={depth+1} levels={levels} cycle={cycle}/>)}
  </>;
}

function ApiCells({requests,hit,tokens,amount,partial,unit}:{
  requests?:number|null;hit?:number|null;tokens?:number|null;amount?:number|null;partial?:boolean;unit?:string;
}){
  return <>
    <td>{metricText(formatUsageTokens(requests), metricColor('requests',requests))}</td>
    <td>{metricText(hit==null?'—':hit.toFixed(2)+'%', hit==null?undefined:metricColor('cacheRate',hit))}</td>
    <td title={exact(tokens)}>{metricText(tokens==null?'—':formatUsageTokens(tokens), metricColor('tokens',tokens))}</td>
    <td title={amount==null?undefined:String(amount)}>{metricText(apiAmount(amount,partial), metricColor('amount',amount))}{unit&&' '+unit}</td>
  </>;
}

function difference(actual:number|null|undefined,local:number|null,format:(n:number)=>string){
  if(actual==null||local==null)return <td>—</td>;
  const delta=actual-local;
  const sign=delta<0?'−':delta>0?'+':'';
  return <td title={preciseCost.format(delta)}>{sign}{format(Math.abs(delta))}</td>;
}

function ApiTotals({rows,pricing,wallet}:{rows:Row[];pricing:ApiPricing;wallet:AccountReport['wallet']}){
  const priced=rows.filter(row=>row.amount!=null);
  const amount=priced.length?priced.reduce((sum,row)=>sum+row.amount!,0):null;
  const requests=rows.every(row=>row.requests!=null)?rows.reduce((sum,row)=>sum+row.requests!,0):null;
  const tokens=rows.every(row=>row.tokens!=null)?rows.reduce((sum,row)=>sum+row.tokens!,0):null;
  const hit=rows.length?recordedCachePercent(aggregateMetrics(rows.map(row=>row.metrics!)).tokens):null;
  const upstream=wallet?.status==='available'&&!wallet.stale&&wallet.todayActualCost!=null&&wallet.currency?wallet:null;
  const narrow=useSyncExternalStore(subscribeRankingWidth,isNarrowRanking,()=>false);
  if(!rows.length&&!upstream)return null;
  const showOrigin=!!wallet?.origin || wallet?.upstreamRate!=null;
  const origin=wallet?.origin||'—';
  const rate=wallet?.upstreamRate==null?'—':wallet.upstreamRate+'×';
  const compare=!!rows.length&&!!upstream;
  const comparableAmount=pricing.useApiCost&&pricing.currency===upstream?.currency&&
    rows.every(row=>!row.partial&&row.amount!=null);
  const shared=showOrigin&&!narrow&&<>
    <td rowSpan={compare?3:1}>{origin}</td>
    <td rowSpan={compare?3:1}>{rate}</td>
  </>;
  return <TableFrame label="今日用量对比" className="api-comparison" tableClassName="phone-ranking-table api-totals" fitWidth pagination={false}
    header={<><th>来源</th>{showOrigin&&!narrow&&<><th className="api-origin-heading">上游地址</th><th>倍率</th></>}<th>次数</th><th>缓存率</th><th>Token</th><th>{pricing.currency}</th></>}>
    {!!rows.length&&<tr><th scope="row">{pricing.useApiCost?'平台预估':'平台参考'}</th>{shared}
      <ApiCells requests={requests} tokens={tokens} hit={hit} amount={amount} partial={rows.some(row=>row.partial||row.amount==null)}/>
    </tr>}
    {upstream&&<tr><th scope="row" title={'读取时间 '+formatDisplayTimestamp(upstream.checkedAt)}>上游实扣</th>{!rows.length&&shared}
      <ApiCells requests={upstream.todayRequests} tokens={upstream.todayTokens} amount={upstream.todayActualCost}
        unit={upstream.currency===pricing.currency?undefined:upstream.currency??undefined}
        hit={walletRow({inputTokens:upstream.todayInputTokens,cacheReadTokens:upstream.todayCacheReadTokens,
          cacheWriteTokens:upstream.todayCacheWriteTokens,outputTokens:upstream.todayOutputTokens,totalTokens:upstream.todayTokens},'今日').cacheRate}/>
    </tr>}
    {compare&&<tr><th scope="row" title="上游实扣减平台统计">上游差额</th>
      {difference(upstream.todayRequests,requests,formatUsageTokens)}
      <td>—</td>
      {difference(upstream.todayTokens,tokens,formatUsageTokens)}
      {difference(upstream.todayActualCost,comparableAmount?amount:null,apiAmount)}
    </tr>}
    {showOrigin&&narrow&&<tr><TableSpanningCell columnCount={5}><div className="api-origin">上游地址 <span>{origin}</span>倍率 <span>{rate}</span></div></TableSpanningCell></tr>}
  </TableFrame>;
}

function AccountTable({rows,dimension,cycle,title,hourly=false}:{
  rows:Row[];dimension:RankingDimension;cycle?:boolean;title:string;hourly?:boolean;
}){
  const levels=rankingOrder(dimension);
  const header=<>
    <th>{labels[dimension]}<span className="ranking-detail">{levels.slice(1).map(k=>' ｜ '+labels[k])}</span></th>
    <th className="ranking-activity">活跃时间</th><th aria-label="调用次数"><span className="ranking-detail">调用</span>次数</th>
    <th className="ranking-detail">输入</th><th className="ranking-detail" title="已包含在输入中">缓存输入</th>
    <th className="ranking-detail" title="缓存输入 ÷ 输入">缓存率</th><th className="ranking-detail">输出</th>
    <th>Token<span className="ranking-detail"> (USD)</span></th><th className="ranking-compact">预估金额</th>
    <th aria-sort="descending"><span className="inline-flex items-center whitespace-nowrap">{hourly?'分摊额度':'耗用额度'}<ArrowDown size="1em" aria-hidden="true"/></span></th>
  </>;
  return <TableFrame label={title} fitWidth pagination={false} tableClassName="phone-ranking-table" header={header}>
    {rows.map((row,index)=><RankingEntry key={row.name+index} row={row} levels={levels} cycle={cycle}/>)}
  </TableFrame>;
}

function selectedTime(hours:NonNullable<Report['hours']>,selection:UsageSelection){
  const time=new Intl.DateTimeFormat('sv-SE',{timeZone:hours.timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
  const cutoff=Date.parse(hours.checked??'');
  const end=Math.min(selection.to+3600000-1,cutoff>=selection.to?cutoff:Infinity);
  return hours.date.slice(5)+' '+time.format(selection.from)+' 至 '+time.format(end);
}

function HourlyUsage({rows,timezone,partial,dimension,selection,preview,summaryRows,onSelect,...source}:NonNullable<Report['hours']>&{
  dimension:RankingDimension;partial?:boolean;queryKey:string[];refresh:()=>void;
  preview:HourPreview;selection:UsageSelection|null;summaryRows:UsageRow[];onSelect:(next:UsageSelection|null)=>void;
}){
  const {usage,isError,refetch}=useAccountRanking({...source,dimension,selection:selection??{from:preview.at,to:preview.at}});
  const hit=recordedCachePercent(aggregateMetrics(summaryRows).tokens);
  const label=labels[dimension];
  return <div className="ranking-hours" data-preview-interactive="">
    <UsageAnalysis accountHours preview={preview} hourly apiMode={false} currency="USD" timezone={timezone} empty={null}
      rows={rows} summaryRows={summaryRows} selection={selection} onSelect={onSelect}/>
    <div className="hourly-note">
      <strong>{selection?'选区':'该小时'}{label}明细</strong>
      <span>缓存率 {hit==null?'—':hit.toFixed(2)+'%'}</span>
      {(partial||usage?.partial)&&<span>部分数据待确认</span>}
      <span>空档无记录，圆点为零。均值只计有读数的小时。</span>
    </div>
    {isError?<p role="alert">无法读取{label}明细 <button onClick={()=>void refetch()}>重试</button></p>:
      !usage?<p role="status">正在读取{label}明细…</p>:
      !usage.rows.length?<p role="status">{usage.partial?'该时段用量待确认':'该时段暂无请求'}</p>:
      <AccountTable key={JSON.stringify([dimension,selection])} hourly title={'今日每小时'+label+'明细'}
        dimension={dimension} rows={usage.rows.map(toRankingRow)}/>}
  </div>;
}

function ApiHours({hours,pricing,selection,preview,onSelect,summaryRows}:{
  hours:NonNullable<Report['hours']>;pricing:ApiPricing;preview:HourPreview;selection:UsageSelection|null;
  onSelect:(next:UsageSelection|null)=>void;summaryRows:UsageRow[];
}){
  const projects=apiProjects(groupUsage(summaryRows,'project'),pricing);
  return <div className="ranking-hours" data-preview-interactive="">
    <UsageAnalysis accountHours preview={preview} hourly apiMode={pricing.useApiCost} currency={pricing.currency}
      timezone={hours.timezone} empty={null} rows={hours.rows} summaryRows={summaryRows} selection={selection} onSelect={onSelect}/>
    <div className="hourly-note"><strong>{selection?'选区':'该小时'}项目明细</strong>
    </div>
    {projects.length?<ApiProjectTable title="今日每小时项目明细" rows={projects} pricing={pricing}/>:<p role="status">该时段暂无请求</p>}
  </div>;
}

function Ranking({title,wallet,walletFailed,hourlyDay,hourlyKey,dimension='project',dimensions,resetOptions,byQuota,report,query,onClose,name,cycle,actions,onPeriod,quota}:Toggle & {
  title:string;walletFailed?:boolean;wallet?:AccountReport['wallet'];hourlyDay?:string;hourlyKey?:string[];dimension?:RankingDimension;dimensions?:ReactNode;resetOptions?:ReactNode;byQuota:boolean;report?:Report|null;name?:string;cycle?:boolean;actions?:ReactNode;
  onPeriod?:(cycle:boolean)=>void;quota?:AgentWeeklyQuota|null;
  query:{isError:boolean;isPending:boolean;refetch:()=>unknown};
}) {
  const narrow=useSyncExternalStore(subscribeRankingWidth,isNarrowRanking,()=>false);
  const compactHours=narrow && !!hourlyDay;
  const touchHandlers=useRankingSwipe(onPeriod);
  const subscription=!!onPeriod;
  const personal=report?.personal;
  const [range,setRange]=useState<UsageSelection|null>(null);
  const hours=report?.hours;
  const [hover,setHover]=useState<number|null>(null);
  const latest=hours?.rows.reduce((last,row)=>{
    const at=usageTimestamp(row,true);
    return Number.isFinite(at)?Math.max(last,at):last;
  },-Infinity)??-Infinity;
  if(hover!==null&&(!hourlyDay||hover>latest))setHover(null);
  const preview={at:hover??latest,move:setHover};
  function select(next:UsageSelection|null){setRange(next);setHover(null);}
  const selected=range&&hours?hours.rows.filter(row=>{
    const at=usageTimestamp(row,true);
    return at>=range.from&&at<=range.to;
  }):[];
  const selection=selected.length?range:null;
  if(range&&(!hourlyDay||hours&&!selection))setRange(null);
  const period=selection??{from:preview.at,to:preview.at};
  const summaryRows=selection?selected:hours?.rows.filter(row=>usageTimestamp(row,true)===preview.at)??[];
  const headingReport=hours&&Number.isFinite(latest)?{...report!,today:selectedTime(hours,period)}:report;
  const label=hourlyDay?'每小时':labels[dimension];
  const key=byQuota?'quota':'amount';
  const rows=report?.rows.slice().sort((a,b)=>
    ((b[key]??-1)-(a[key]??-1)) || ((b.amount??-1)-(a.amount??-1)) || ((b.tokens??-1)-(a.tokens??-1)));
  const apiRanking=name!==undefined&&!subscription;
  const [showNotes,setShowNotes]=useState(false);
  const accountRanking=subscription||apiRanking;
  const unknownProjects=apiRanking && !rows?.length && report?.partial && !report.retained;
  const missing=report?.pricing?.useApiCost && rows?.reduce((sum,row)=>{
    const coverage=row.metrics?.api_cost?.coverage;
    return sum+(coverage?coverage.total-coverage.covered:0);
  },0);
  const partial=report?.partial || report?.retained || rows?.some(row=>row.partial);
  const segments=subscription&&!cycle?splitRanking(report):undefined;
  const viewKey=hourlyDay??label+(cycle?'cycle':report?.segment?.start_ms??report?.segment?.start??'today');
  const unplaced=segments&&rows?rows.reduce((n,r)=>n+(r.details?.requests??0),0)
    -segments.reduce((n,s)=>n+s.rows.reduce((sum,r)=>sum+r.requests,0),0):0;
  const retry=<button type="button" onClick={()=>void query.refetch()}>重试</button>;
  let body:ReactNode;
  if(query.isError)body=<p role="alert">无法读取{label}用量 {retry}</p>;
  else if(query.isPending || report===null)body=<p role="status">正在读取{label}用量…</p>;
  else if(hourlyDay && hours && report)body=!Number.isFinite(latest)?
    <p role="status">{hours.rows.length?'请求时间未知，无法按小时统计':report.partial?'每小时用量暂不可用':'今日暂无每小时用量'}</p>:
    report.pricing?<ApiHours hours={hours} pricing={report.pricing} selection={selection} preview={preview} summaryRows={summaryRows} onSelect={select}/>:
    <HourlyUsage {...hours} queryKey={hourlyKey!} selection={selection} preview={preview} summaryRows={summaryRows}
      onSelect={select} dimension={dimension} partial={report.partial} refresh={query.refetch}/>;
  else if(cycle && (!report?.cycle || Date.parse(report.cycle.reset_at)<=estimatedServerNow()))
    body=<p role="status">本轮重置时间或用量尚未确认，可切换到今日。{retry}</p>;
  else body=<>
    {unplaced>0 && <p role="status">{formatUsageTokens(unplaced)} 笔请求缺少时间，仅计入全天汇总。</p>}
    {personal && !!rows?.length && <PersonalSummary usage={personal}/>}
    {apiRanking&&walletFailed&&<p role="status">上游余额读取失败</p>}
    {apiRanking&&(report?.retained||!!report?.recovered)&&<div className="api-history" role="status">
      {!!report.recovered&&<span>平台含旧绑定 {formatUsageTokens(report.recovered)} 次</span>}
      {report.retained&&<span>历史核验不全，已保留旧账</span>}
    </div>}
    {report?.pricing&&rows&&<ApiTotals wallet={wallet} pricing={report.pricing} rows={rows}/>}
    {unknownProjects ? <p role="status">今日项目用量暂时无法确认</p> :
    !rows?.length ? <p role="status">{report?.segment?'本段暂无请求':apiRanking?'今天暂无可归属的项目记录':rows && !partial?(cycle?'本轮':'今天')+'暂无'+label+'用量':label+'用量暂不可用'}</p> :
    report?.pricing?<ApiProjectTable rows={rows} pricing={report.pricing} title={title}/>:subscription?<AccountTable rows={rows} dimension={dimension} title={title} cycle={cycle}/>:
    <TableFrame label={title} fitWidth pagination={false} tableClassName="phone-ranking-table"
      header={<><th>排名</th><th>{label}</th>
        {personal&&<th aria-label="调用次数">次数</th>}{personal&&<th>缓存率</th>}
        <th>Token</th><th aria-sort={byQuota?undefined:'descending'}>预估金额</th>
        {byQuota&&<th aria-sort="descending"><span className="inline-flex items-center whitespace-nowrap">耗用额度<ArrowDown size="1em" aria-hidden="true"/></span></th>}
      </>}>
      {rows.map((row,index)=>
        personal && row.project ? <PersonalEntry key={JSON.stringify(row.project.key)} row={row} usage={row.project.usage} rank={index+1}/>:<tr key={index}>
        <td>{row[key]==null?'—':index+1}</td><th scope="row">{row.name}</th>
        <td title={exact(row.tokens)}>{metricText(formatUsageTokens(row.tokens), metricColor('tokens',row.tokens))}</td>
        <td>{metricText(formatEstimatedTokenCost(row.amount,row.unit??'',!!row.partial), metricColor('amount',row.amount))}</td>
        {byQuota && <td>{metricText(dailyQuotaText(row.quota)??'—', metricColor('quota',row.quota))}</td>}
      </tr>)}
    </TableFrame>}
    {!accountRanking && partial && <p>部分用量或金额尚未确认</p>}
  </>;
  const heading=subscription && rows?.length && !query.isError?title+'（'+rows.length+'）':title;
  const dialogClass=['phone-ranking', (personal||accountRanking)&&'account-ranking', personal&&'personal-ranking',
    apiRanking&&'api-ranking', apiRanking&&!hourlyDay&&'api-today', narrow&&accountRanking&&'compact-ranking', compactHours&&'compact-hours'].filter(Boolean).join(' ');
  const rangeActions=apiRanking&&!hourlyDay&&report&&!query.isError?<>
    {partial&&!unknownProjects&&(!report.retained||!!missing)&&<span className="api-status">{missing?`${formatUsageTokens(missing)} 次未计价`:'部分数据待确认'}</span>}
    <button type="button" className="ranking-info" aria-label="统计说明" aria-expanded={showNotes}
      onClick={()=>setShowNotes(value=>!value)}><Info size={15}/></button>
  </>:narrow && (dimensions||selection) && <>
    {selection&&<button type="button" className="ranking-clear" aria-label="清除选区" title="返回最新小时" onClick={event=>{
      event.currentTarget.closest('[role=dialog]')?.querySelector<HTMLElement>('[role=slider]')?.focus({preventScroll:true});
      setRange(null);
    }}><X size={15}/></button>}
    {dimensions}
  </>;
  const controls=accountRanking?<>
    <AccountHeading name={name!} report={query.isError?null:headingReport} quota={quota} rangeActions={rangeActions}/>
    {subscription&&!narrow?<div className="ranking-switches">{dimensions}{actions}</div>:actions}
  </>:actions;
  return <Dialog dismissOnTap title={heading} hideTitle={accountRanking} actions={controls} onClose={onClose} size={accountRanking?'lg':'md'}
    touchHandlers={touchHandlers} className={dialogClass} maxHeight={accountRanking?undefined:"80dvh"}>
    {subscription && !hourlyDay && <div className="ranking-toolbar">{resetOptions}
      {!query.isError && report && (!cycle||report.cycle) && <AccountSummary compact={narrow} key={viewKey} label={label} report={report}/>}
    </div>}
    {apiRanking&&!hourlyDay&&showNotes&&!query.isError&&report&&<div className="ranking-source" data-preview-interactive="">
      {report.pricing?.useApiCost?'平台按 API 费率预估。':'平台采用美元参考价。'}{wallet&&'差额为上游减平台，两边采样时间和统计范围可能不同。仅在同币种且平台全部计价时比较金额。'}
      {missing?'* 仅含已计价请求。':''}{report.retained?'部分历史回执无法核验，今天的项目记录和上游实扣分别统计。':report.partial?'部分数据待确认。':''}
    </div>}
    {accountRanking ? <div key={viewKey} className="ranking-report" data-period={cycle?'cycle':'today'}>{body}</div> : body}
  </Dialog>;
}

type PhoneContextProps={usage:ConversationControlsData['usage'];sessionId:string;controls?:ConversationControlsData;observedAt?:string|null};

export function PhoneContextUsage(props:PhoneContextProps) {
  const {controls,sessionId}=props;
  const canInspect=controls?.agent?.capabilities.contextBreakdown===true;
  return <ContextReadout key={JSON.stringify([sessionId,controls?.native_id,canInspect])} {...props} canInspect={canInspect}/>;
}

function ContextReadout({usage,sessionId,controls,observedAt,canInspect}:PhoneContextProps & {canInspect:boolean}) {
  const [open,setOpen]=useState(false);
  if (!usage?.window || usage.window < 0) return null;
  const percent = contextUsedPercent(usage);
  const ratio = percent == null ? '—' : percent + '%';
  const label=<>{tokens(usage.window)} <span>({metricText(ratio, percent == null ? undefined : metricColor('quota',percent))})</span></>;
  const props={className:'phone-context-usage','aria-label':'当前会话上下文窗口',title:`上下文窗口 ${usage.window.toLocaleString()}，已用 ${ratio}`};
  if (!canInspect || !controls?.native_id) return <span {...props} role="group">{label}</span>;
  return <>
    <button {...props} type="button" aria-haspopup="dialog" onClick={()=>setOpen(true)}>{label}</button>
    {open&&<ConversationContextUsage sessionId={sessionId} nativeId={controls.native_id} usage={usage}
      observedAt={observedAt??controls.usage_observed_at} model={controls.model} onClose={()=>setOpen(false)}/>}
  </>;
}

export function PhoneAgentUsage({sessionId,userId,nativeId}:{sessionId:string;userId:string;nativeId:string}) {
  const {usage,empty}=useDailyAgentUsage(userId,sessionId,nativeId);
  return <div className="phone-agent-usage" aria-label="当前 agent 今日用量" role="group">
    <strong title="Token 用量">{metricText(empty?'0':tokens(total(usage)), metricColor('tokens',empty?0:total(usage)))}</strong> · <b title="预估金额">{empty?metricText('0.00',metricColor('amount',0)):amounts(usage)??'—'}</b> · <em>{metricText(empty?0:usage?.requests??'—', metricColor('requests',empty?0:usage?.requests))}</em> 次
  </div>;
}

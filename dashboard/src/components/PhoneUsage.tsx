import type { AccountCycle, CycleProject } from '../../../server/src/shared/account-metrics';
import { contextUsedPercent, recordedCachePercent } from '../lib/session-metadata';
import { Info } from 'lucide-react';
import { Fragment, useEffect, useRef, useState, type ReactNode, type ComponentProps } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type AgentWeeklyQuota, type ConversationControlsData, type ConversationCostEstimate, type ConversationInterval, type DailyUsageGroup } from '../lib/api';
import { displayTimeZone, estimatedServerNow, formatDisplayTimestamp } from '../lib/display-clock';
import { dailyBreakdown, useBeijingDay, useDailyUsageScope } from '../lib/use-daily-user-usage';
import { DAILY_USAGE_QUERY_KEY } from '../lib/websocket';
import {TableFrame} from './table/DataTable';
import { Dialog } from './Dialog';
import { compactUsageCosts, dailyQuotaText, estimatedTokenAmount, formatEstimatedTokenCost } from './estimated-token-cost';
import { groupUsage } from './codex-usage-groups';
import type { UsageResponse } from './ProviderUsageReport';
import { readAccountPages, readProviderReport } from './usage-report-data';

const compact = new Intl.NumberFormat('en', { notation:'compact', maximumFractionDigits:1 });
type Usage = ConversationInterval & {costs?: ConversationCostEstimate[]};
const tokens = (value?: number | null) => value == null || value < 0 ? '—' : compact.format(value);
const total = (usage?: Usage | null) => usage?.tokens?.total_tokens ?? (usage?.requests === 0 ? 0 : null);
function costsOf(usage?: Usage | null) {
  return compactUsageCosts(usage?.costs?.length ? usage.costs : usage?.cost ? [usage.cost] : []);
}
function amountText(usage?: Usage | null) {
  return costsOf(usage).map(cost=>formatEstimatedTokenCost(cost.amount,cost.unit,!cost.complete || !usage?.complete)).join(' / ');
}

function usedColor(value:number) {
  const percent = Math.max(0,Math.min(100,value));
  const ramp = percent < 50
    ? `color-mix(in srgb, var(--success), #be7a00 ${percent*2}%)`
    : `color-mix(in srgb, #be7a00, var(--error) ${(percent-50)*2}%)`;
  return `color-mix(in srgb, ${ramp} 77%, var(--text-primary))`;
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
  const amount = amountText(data?.usage);
  const counters=data?.usage.tokens;
  const cache=data?.usage.reasons?.includes('counter_mismatch') ? null : recordedCachePercent(counters);
  const sum=tokens(total(data?.usage));
  const hit = cache == null ? null : Math.round(cache) + '%';
  const shares = (data?.quota_by_engine?.length
    ? data.quota_by_engine.map(account=>account.estimated_quota_percent)
    : [data?.estimated_quota_percent]).filter((n): n is number => dailyQuotaText(n) != null);
  return <div className="phone-daily" role="group" aria-label="当前用户今日用量">
    <button type="button" aria-label="查看我的今日项目排名" aria-haspopup="dialog" aria-expanded={open}
      title={isError ? '今日用量读取失败' : '本人今日 Token、预估金额和预计消耗的周额度'} onClick={()=>setOpen(true)}>
      <strong className="phone-token-counts" aria-label={`总量 ${sum}，缓存率 ${hit ?? '—'}`}>
        {hit == null ? sum : `${sum} (${hit})`}
      </strong>
      <span>{amount && amount !== '—' ? <b>{amount}</b> : '—'} | {shares.length ? shares.map((n,i)=>
        <Fragment key={i}>{i>0 && ' · '}<em style={{color:usedColor(n)}}>{dailyQuotaText(n)}</em></Fragment>) : '—'}</span>
    </button>
    {open && <Ranking title="我的今日项目排名" byQuota={false} query={daily} onClose={()=>setOpen(false)}
      report={data?.breakdown && {rows:data.breakdown.rows.map(personalRow)}}/>}
  </div>;
}

type Row = {name:string; details?:{requests?:number;tokens:CycleProject['tokens']}; tokens?:number|null; amount?:number|null; unit?:string; quota?:number|null; partial?:boolean};
type Report = {rows:Row[];observed?:number|null;cycle?:AccountCycle|null;today?:string; partial?:boolean};
type Toggle = {onClose:()=>void};

function personalRow(row:DailyUsageGroup):Row {
  const costs=costsOf(row.usage);
  const [cost]=costs.length ? costs : compactUsageCosts([
    ...(row.estimated_api_costs ?? []),
    ...(row.estimated_credits != null ? [{amount:row.estimated_credits,unit:'credits',complete:row.estimated_credits_complete}] : []),
  ]);
  const price=cost && estimatedTokenAmount(cost.amount,cost.unit);
  return {name:row.name,tokens:total(row.usage),amount:price?.amount,unit:price?.unit,
    quota:row.estimated_quota_percent,partial:!row.usage.complete || cost?.complete===false};
}

function PersonalRanking({userId,engine,onClose}:{userId:string;engine:string}&Toggle) {
  const {queryKey,timezone,connected}=useDailyUsageScope(userId);
  const query=useQuery({...dailyBreakdown(queryKey,timezone,'engine'),
    refetchInterval:connected?false:30_000});
  const groups=query.data?.breakdown?.rows;
  const rows=groups?.find(row=>row.key===engine)?.children ?? [];
  return <Ranking title="本人今日项目排名 · 当前账号" onClose={onClose}
    byQuota query={query} report={groups && {rows:rows.map(personalRow)}}/>;
}

export type AccountReport = {
  id:string;
  path:string;
  quota?:AgentWeeklyQuota|null;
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

async function loadAccount(account:AccountReport,day:string,signal:AbortSignal):Promise<Report|null> {
  const range=new URLSearchParams({from:day,to:day});
  const root=account.path+'?'+range;
  const {usage}=account.mode==='provider'
    ? await readProviderReport<UsageResponse>(root+'&dimension=project','all',0,'',signal)
    : await readAccountPages(root,signal);
  if (usage.report_pending===false) throw Error('报表生成失败');
  if (usage.report_pending || usage.initialized===false) return null;
  const groups=usage.groups ?? groupUsage(usage.rows,'project');
  const observed=usage.quota_basis==='period'&&!usage.quota_range?.identity_changes
    ?usage.quota_hours?.reduce<number|null>((sum,sample)=>sample.legacy?sum:(sum??0)+sample.quota,null):undefined;
  return {observed,today:todayRange(day,usage.checked_at,usage.timezone),partial:usage.partial,rows:groups.map(({label,metrics})=>{
    const apiCost=account.mode==='quota'?undefined:metrics.api_cost;
    const coverage=apiCost?.coverage ?? metrics.usd_coverage;
    // For subscription reports the pricing denominator includes unpriced requests too.
    return {name:label,tokens:metrics.tokens.total_tokens,quota:metrics.actual_quota,
      details:{tokens:metrics.tokens,requests:metrics.usd_coverage?.total},
      amount:apiCost ? apiCost.amount : metrics.estimated_usd,unit:apiCost ? usage.api_pricing?.currency : 'USD',
      partial:!!coverage && coverage.covered<coverage.total};
  })};
}

async function loadCycle(account:AccountReport,signal:AbortSignal):Promise<Report> {
  const {usage}=await readAccountPages<CycleProject>(account.path+'?view=cycle',signal);
  return {cycle:usage.cycle,partial:usage.partial,rows:usage.rows.map(details=>({
    name:details.name,details,tokens:details.tokens.total_tokens,quota:details.actual_quota,
    amount:details.estimated_usd,unit:'USD',partial:details.usd_coverage.covered<details.requests,
  }))};
}

function AccountRanking({account,name,userId,onClose}:{account:AccountReport;name:string;userId:string}&Toggle) {
  const day=formatDisplayTimestamp(useBeijingDay()).slice(0,10);
  const subscription=account.mode==='quota';
  const [cycle,setCycle]=useState(subscription);
  const query=useQuery({
    queryKey:[account.mode==='provider'?'claude-insights':'codex-insights',account.id,'ranking',userId,account.mode,
      cycle?'cycle':day,cycle?account.quota?.resetsAt:null],
    queryFn:({signal})=>{
      const bounded=AbortSignal.any([signal,AbortSignal.timeout(16_000)]);
      return cycle?loadCycle(account,bounded):loadAccount(account,day,bounded);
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
  const actions=subscription && <div className="ranking-period" data-period={cycle?'cycle':'today'} role="group" aria-label="统计范围">
    <button type="button" aria-pressed={cycle} onClick={()=>setCycle(true)}>本轮</button>
    <button type="button" aria-pressed={!cycle} onClick={()=>setCycle(false)}>今日</button>
  </div>;
  return <Ranking title={subscription?'账号项目排名':'当前账号今日项目排名'} byQuota={subscription} query={query}
    name={name} actions={actions} cycle={cycle} report={query.data}
    quota={account.quota} onPeriod={subscription?setCycle:undefined} onClose={onClose}/>;
}

export function AccountRankingButton({account,userId,isAdmin,amount,color,name,children}:{
  account:AccountReport;userId:string;isAdmin:boolean;amount:string;color?:string;name:string;children?:ReactNode;
}) {
  const [open,setOpen]=useState(false);
  const onClose=()=>setOpen(false);
  const period=isAdmin && account.mode==='quota'?'本轮和今日':'今日';
  return <>
    {!children && <span className="phone-account-name" title={name}>{name}</span>}
    <button type="button" className={children?'desktop-account':'phone-account'}
      aria-label={`${name} 当前会话剩余额度或余额 ${amount}，查看${period}项目排名`} style={children?undefined:{color}}
      aria-haspopup="dialog" aria-expanded={open} onClick={()=>setOpen(true)}>
      {children || <span>{amount==='暂不可用'?'—':amount}</span>}
    </button>
    {open && (isAdmin ? <AccountRanking name={name} account={account} userId={userId} onClose={onClose}/>
      : <PersonalRanking userId={userId} engine={account.id} onClose={onClose}/>)}
  </>;
}

const exact=(value?:number|null)=>value==null?'—':value.toLocaleString('en-US');
const shortTime=(stamp:string)=>formatDisplayTimestamp(stamp).slice(5,16);
function AccountSummary({name,report,quota,partial}:{name:string;report:Report;quota?:AgentWeeklyQuota|null;partial:boolean}) {
  const [expanded,setExpanded]=useState(false);
  const {rows,cycle}=report;
  const known=rows.filter(row=>row.amount!=null);
  const amount=known.length?known.reduce((n,row)=>n+row.amount!,0):null;
  const sum=rows.every(row=>row.tokens!=null)?rows.reduce((n,row)=>n+row.tokens!,0):null;
  const requests=rows.every(row=>row.details?.requests!=null)?rows.reduce((n,row)=>n+row.details!.requests!,0):null;
  const shares=rows.filter(row=>row.quota!=null);
  const allocated=shares.length?shares.reduce((n,row)=>n+row.quota!,0):null;
  const today=report.observed===undefined?allocated:report.observed;
  const difference=cycle && allocated!=null?cycle.used_percent-allocated:null;
  const weekly=cycle ?? (quota && (!quota.resetsAt||quota.resetsAt*1000>estimatedServerNow()) ? {
    used_percent:quota.usedPercent,remaining_percent:quota.remainingPercent,stale:quota.stale,
    reset_at:quota.resetsAt?new Date(quota.resetsAt*1000).toISOString():null,quota_checked_at:quota.checkedAt,
  }:null);
  return <div className="ranking-summary">
    <div><strong>{name}</strong>{weekly && <>
      <span>{!cycle && '本轮'}已用 {weekly.used_percent}%</span><span>剩余 {weekly.remaining_percent}%</span>
      {weekly.reset_at && <span>重置 {shortTime(weekly.reset_at)}</span>}
    </>}</div>
    <div><span>{cycle?shortTime(cycle.start_at)+' 至 '+shortTime(cycle.checked_at):report.today}</span>
      {weekly?.quota_checked_at && <span className="ranking-detail">额度采样 {shortTime(weekly.quota_checked_at)}</span>}
      {difference!=null && Math.abs(difference)>=0.005 &&
        <span>{difference>0?'分摊差额':'分摊超出'} {dailyQuotaText(Math.abs(difference))}</span>}
      {!cycle && today!=null && <span>今日耗用 {dailyQuotaText(today)}</span>}
    </div>
    <div>{rows.length>0 && <>
      <span title={exact(sum)}>{tokens(sum)} Token</span>
      {requests!=null && <span className="ranking-detail">{exact(requests)} 次请求</span>}
      <span>预估 <b>{formatEstimatedTokenCost(amount,'USD',rows.some(row=>row.partial))} USD</b></span>
    </>}
      <button type="button" className="ranking-info" aria-label="统计说明" aria-expanded={expanded}
        onClick={()=>setExpanded(value=>!value)}>{partial && '部分待确认'}<Info size={15}/></button>
    </div>
    {weekly?.stale && <p role="status">额度采样已过期，显示上次读数</p>}
    {expanded && <div className="ranking-notes" data-preview-interactive="">
      {partial && <p>部分用量或金额尚未确认。</p>}
      <p>按耗用额度从高到低排名。项目耗用额度 = {cycle?'本轮':'今日'}账号耗用 × 项目预估金额 ÷ 同期账号预估总额。仅计入已估价部分，缺少依据时显示「—」。逐项四舍五入后相加可能有尾差。</p>
      {cycle && allocated!=null && <p>本轮已分摊 {dailyQuotaText(allocated)}</p>}
    </div>}
  </div>;
}

function useRankingSwipe(onPeriod?: (cycle:boolean)=>void):ComponentProps<typeof Dialog>['touchHandlers'] {
  const start=useRef<{x:number;y:number;id:number}|null>(null);
  if(!onPeriod)return;
  return {
    onTouchStart({touches}) {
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

function Ranking({title,byQuota,report,query,onClose,name,cycle,actions,onPeriod,quota}:Toggle & {
  title:string;byQuota:boolean;report?:Report|null;name?:string;cycle?:boolean;actions?:ReactNode;
  onPeriod?:(cycle:boolean)=>void;quota?:AgentWeeklyQuota|null;
  query:{isError:boolean;isPending:boolean;refetch:()=>unknown};
}) {
  const touchHandlers=useRankingSwipe(onPeriod);
  const subscription=!!onPeriod;
  const key=byQuota?'quota':'amount';
  const rows=report?.rows.slice().sort((a,b)=>
    ((b[key]??-1)-(a[key]??-1)) || ((b.amount??-1)-(a.amount??-1)) || ((b.tokens??-1)-(a.tokens??-1)));
  const partial=report?.partial || rows?.some(row=>row.partial);
  const retry=<button type="button" onClick={()=>void query.refetch()}>重试</button>;
  let body:ReactNode;
  if(query.isError)body=<p role="alert">无法读取项目用量 {retry}</p>;
  else if(query.isPending || report===null)body=<p role="status">正在读取项目用量…</p>;
  else if(cycle && (!report?.cycle || Date.parse(report.cycle.reset_at)<=estimatedServerNow()))
    body=<p role="status">本轮重置时间或用量尚未确认，可切换到今日。{retry}</p>;
  else body=<>
    {subscription && report && <AccountSummary name={name!} report={report} quota={quota} partial={!!partial}/>}
    {!rows?.length ? <p role="status">{rows && !partial?(cycle?'本轮暂无项目用量':'今天暂无项目用量'):'项目用量暂不可用'}</p> :
    <TableFrame label={title} fitWidth pagination={false} tableClassName="phone-ranking-table"
      header={<><th>排名</th><th>项目</th>
        {subscription && <><th className="ranking-detail">请求次数</th><th className="ranking-detail">输入</th>
          <th className="ranking-detail" title="已包含在输入中">缓存输入</th><th className="ranking-detail">输出</th></>}
        <th>Token</th>
        <th aria-sort={byQuota?undefined:'descending'}>预估金额</th>{byQuota&&<th aria-sort="descending">耗用额度</th>}
      </>}>
      {rows.map((row,index)=><tr key={index}>
        <td>{row[key]==null?'—':index+1}</td><th scope="row">{row.name}</th>
        {subscription && <><td className="ranking-detail">{exact(row.details?.requests)}</td>
          {['input_tokens','cached_input_tokens','output_tokens'].map(k=>
            <td key={k} className="ranking-detail">{exact(row.details?.tokens[k])}</td>)}</>}
        <td title={exact(row.tokens)}>{subscription?<><span className="ranking-detail">{exact(row.tokens)}</span>
          <span className="ranking-compact">{tokens(row.tokens)}</span></>:tokens(row.tokens)}</td>
        <td>{formatEstimatedTokenCost(row.amount,row.unit??'',!!row.partial)}</td>
        {byQuota && <td>{dailyQuotaText(row.quota)??'—'}</td>}
      </tr>)}
    </TableFrame>}
    {!subscription && partial && <p>部分用量或金额尚未确认</p>}
  </>;
  const heading=subscription && rows?.length && !query.isError?title+'（'+rows.length+'）':title;
  return <Dialog dismissOnTap title={heading} actions={actions} onClose={onClose} size={subscription?'lg':'md'}
    touchHandlers={touchHandlers} className={subscription?'phone-ranking account-ranking':'phone-ranking'} maxHeight="80dvh">
    {subscription ? <div key={cycle?'cycle':'today'} className="ranking-report" data-period={cycle?'cycle':'today'}>{body}</div> : body}
  </Dialog>;
}

export function PhoneContextUsage({usage}:{usage:ConversationControlsData['usage']}) {
  if (!usage?.window || usage.window < 0) return null;
  const percent = contextUsedPercent(usage);
  const ratio = percent == null ? '—' : percent + '%';
  return <span className="phone-context-usage" role="group" aria-label="当前会话上下文窗口"
    title={`上下文窗口 ${usage.window.toLocaleString()}，已用 ${ratio}`}>
    {tokens(usage.window)} <span style={{color:percent == null ? undefined : usedColor(percent)}}>({ratio})</span>
  </span>;
}

export function PhoneAgentUsage({sessionId,userId,nativeId}:{sessionId:string;userId:string;nativeId:string}) {
  const day=useBeijingDay();
  const date=formatDisplayTimestamp(day).slice(0,10);
  const {data,isError}=useQuery({
    queryKey:[...DAILY_USAGE_QUERY_KEY,userId,displayTimeZone,day,'agent',sessionId,nativeId],
    queryFn:({signal})=>api.agent.conversationUsageReport(sessionId,{view:'total',timezone:displayTimeZone,from:date,to:date},signal),
    retry:false,staleTime:15_000,
  });
  const usage=isError?null:data?.report?.rows[0]?.usage;
  const empty=!isError && data?.report?.rows.length===0;
  return <div className="phone-agent-usage" aria-label="当前 agent 今日用量" role="group">
    <strong title="Token 用量">{empty?'0':tokens(total(usage))}</strong> · <b title="预估金额">{empty?'0.00':amountText(usage)||'—'}</b> · <em>{empty?0:usage?.requests??'—'}</em> 次
  </div>;
}

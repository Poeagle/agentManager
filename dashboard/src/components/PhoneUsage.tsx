import { contextUsedPercent, recordedCachePercent } from '../lib/session-metadata';
import { Fragment, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type ConversationControlsData, type ConversationCostEstimate, type ConversationInterval, type DailyUsageGroup } from '../lib/api';
import { displayTimeZone, formatDisplayTimestamp } from '../lib/display-clock';
import { dailyBreakdown, useBeijingDay, useDailyUsageScope, useDailyUserUsage, usePrepareDailyBreakdown } from '../lib/use-daily-user-usage';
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
  const daily = useDailyUserUsage(userId);
  const {data,isError} = daily;
  const [open,setOpen] = useState(false);
  const {trigger,prepare} = usePrepareDailyBreakdown(daily,'project',open);
  const amount = amountText(data?.usage);
  const counters=data?.usage.tokens;
  const cache=data?.usage.reasons?.includes('counter_mismatch') ? null : recordedCachePercent(counters);
  const sum=tokens(total(data?.usage));
  const hit = cache == null ? null : Math.round(cache) + '%';
  const shares = (data?.quota_by_engine?.length
    ? data.quota_by_engine.map(account=>account.estimated_quota_percent)
    : [data?.estimated_quota_percent]).filter((n): n is number => dailyQuotaText(n) != null);
  return <div className="phone-daily" role="group" aria-label="当前用户今日用量">
    <button ref={trigger} onPointerEnter={prepare} onFocus={prepare} type="button" aria-label="查看我的今日项目排名" aria-haspopup="dialog" aria-expanded={open}
      title={isError ? '今日用量读取失败' : '本人今日 Token、预估金额和预计消耗的周额度'} onClick={()=>setOpen(true)}>
      <strong className="phone-token-counts" aria-label={`总量 ${sum}，缓存率 ${hit ?? '—'}`}>
        {hit == null ? sum : `${sum} (${hit})`}
      </strong>
      <span>{amount && amount !== '—' ? <b>{amount}</b> : '—'} | {shares.length ? shares.map((n,i)=>
        <Fragment key={i}>{i>0 && ' · '}<em style={{color:usedColor(n)}}>{dailyQuotaText(n)}</em></Fragment>) : '—'}</span>
    </button>
    {open && <PersonalRanking userId={userId} onClose={()=>setOpen(false)}/>}
  </div>;
}

type Row = {name:string; tokens?:number|null; amount?:number|null; unit?:string; quota?:number|null; partial?:boolean};
type Report = {rows:Row[]; partial?:boolean};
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

function PersonalRanking({userId,engine,onClose}:{userId:string;engine?:string}&Toggle) {
  const {queryKey,timezone,connected}=useDailyUsageScope(userId);
  const query=useQuery({...dailyBreakdown(queryKey,timezone,engine?'engine':'project'),
    refetchInterval:connected?false:30_000});
  const groups=query.data?.breakdown?.rows;
  const rows=engine ? groups?.find(row=>row.key===engine)?.children ?? [] : groups ?? [];
  return <Ranking title={engine?'本人今日项目排名 · 当前账号':'我的今日项目排名'} onClose={onClose}
    byQuota={!!engine} query={query} report={groups && {rows:rows.map(personalRow)}}/>;
}

export type PhoneAccountReport = {
  id:string;
  path:string;
  mode:'quota'|'balance'|'provider';
};

async function loadAccount(account:PhoneAccountReport,day:string,signal:AbortSignal):Promise<Report|null> {
  const range=new URLSearchParams({from:day,to:day});
  const root=account.path+'?'+range;
  const {usage}=account.mode==='provider'
    ? await readProviderReport<UsageResponse>(root+'&dimension=project','all',0,'',signal)
    : await readAccountPages(root,signal);
  if (usage.report_pending===false) throw Error('报表生成失败');
  if (usage.report_pending || usage.initialized===false) return null;
  const groups=usage.groups ?? groupUsage(usage.rows,'project');
  return {partial:usage.partial,rows:groups.map(({label,metrics})=>{
    const apiCost=account.mode==='quota'?undefined:metrics.api_cost;
    const coverage=apiCost?.coverage ?? metrics.usd_coverage;
    return {name:label,tokens:metrics.tokens.total_tokens,quota:metrics.actual_quota,
      amount:apiCost ? apiCost.amount : metrics.estimated_usd,unit:apiCost ? usage.api_pricing?.currency : 'USD',
      partial:!!coverage && coverage.covered<coverage.total};
  })};
}

function AccountRanking({account,userId,onClose}:{account:PhoneAccountReport;userId:string}&Toggle) {
  const day=formatDisplayTimestamp(useBeijingDay()).slice(0,10);
  const query=useQuery({
    queryKey:[account.mode==='provider'?'claude-insights':'codex-insights',account.id,'phone',userId,day,account.mode],
    queryFn:({signal})=>loadAccount(account,day,signal),
    staleTime:30_000,retry:false,
    refetchInterval:q=>q.state.data===null && !q.state.error ? 5000 : false,
  });
  return <Ranking title="当前账号今日项目排名" byQuota={account.mode==='quota'} query={query}
    report={query.data} onClose={onClose}/>;
}

export function PhoneAccountButton({account,userId,isAdmin,amount,color,name}:{
  account:PhoneAccountReport;userId:string;isAdmin:boolean;amount:string;color?:string;name?:string;
}) {
  const [open,setOpen]=useState(false);
  const onClose=()=>setOpen(false);
  return <>
    <button type="button" className="phone-account" aria-label={`${name ? name + " " : ""}当前会话剩余额度或余额 ${amount}，查看今日项目排名`} style={{color}}
      aria-haspopup="dialog" aria-expanded={open} onClick={()=>setOpen(true)}>
      {name && <span className="phone-account-name" title={name}>{name}</span>}
      <span>{amount==='暂不可用'?'—':amount}</span>
    </button>
    {open && (isAdmin ? <AccountRanking account={account} userId={userId} onClose={onClose}/>
      : <PersonalRanking userId={userId} engine={account.id} onClose={onClose}/>)}
  </>;
}

function Ranking({title,byQuota,report,query,onClose}:Toggle & {
  title:string;byQuota:boolean;report?:Report|null;
  query:{isError:boolean;isPending:boolean;refetch:()=>unknown};
}) {
  const key=byQuota?'quota':'amount';
  const rows=report?.rows.slice().sort((a,b)=>
    ((b[key]??-1)-(a[key]??-1)) || ((b.amount??-1)-(a.amount??-1)) || ((b.tokens??-1)-(a.tokens??-1)));
  const partial=report?.partial || rows?.some(row=>row.partial);
  let body:ReactNode;
  if(query.isError)body=<p role="alert">无法读取项目用量 <button type="button" onClick={()=>void query.refetch()}>重试</button></p>;
  else if(query.isPending || report===null)body=<p role="status">正在读取今日项目用量…</p>;
  else if(!rows?.length)body=<p role="status">{rows && !partial?'今天暂无项目用量':'项目用量暂不可用'}</p>;
  else body=<>
    <TableFrame label={title} fitWidth pagination={false} tableClassName="phone-ranking-table"
      header={<><th>排名</th><th>项目</th><th>Token</th>
        <th aria-sort={byQuota?undefined:'descending'}>预估金额</th>{byQuota&&<th aria-sort="descending">耗用额度</th>}
      </>}>
      {rows.map((row,index)=><tr key={index}>
        <td>{row[key]==null?'—':index+1}</td><th scope="row">{row.name}</th>
        <td>{tokens(row.tokens)}</td><td>{formatEstimatedTokenCost(row.amount,row.unit??'',!!row.partial)}</td>
        {byQuota && <td>{dailyQuotaText(row.quota)??'—'}</td>}
      </tr>)}
    </TableFrame>
    {partial && <p>部分用量或金额尚未确认</p>}
  </>;
  return <Dialog dismissOnTap title={title} onClose={onClose} className="phone-ranking" maxHeight="80dvh">{body}</Dialog>;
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

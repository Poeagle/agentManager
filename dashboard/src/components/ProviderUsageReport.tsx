import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import {useTouchPhone} from '../lib/phone-workspace';
import type {UsageRank,AccountCycle,AccountRankingRow,QuotaSegment,RankingDimension} from '../../../server/src/shared/account-metrics';
import {displayTimeZone,eventTimeMs} from '../lib/display-clock';
import {useEffect,useEffectEvent,useMemo,useState,useSyncExternalStore,type ReactNode} from 'react';
import {skipToken,useQuery,useQueryClient} from '@tanstack/react-query';
import {Search} from 'lucide-react';
import {RankingDetails,Group,ReportDetails,PeriodDetails} from './UsageReportRows';
import {formatApiCost,formatUsageTokens,readAccountPages,readAccountPeriods,readProviderReport,tokenMetrics,treeKeys} from './usage-report-data';
import type {AuthStatus,MyPermissions} from '../lib/api';
import {channelTabsKey,type ChannelTab} from '../lib/platform-ai';
import {CHANNEL_DIRECTORIES,channelDirectoryFor} from '../lib/channel-directories';
import {featureAllowed,hasPermission} from '../lib/permissions';
import './CodexAccountInsights.css';
import {UsageAnalysis} from './UsageAnalysis';
import {TableFrame,TableStateRow,TableHeaders} from './table/DataTable';
import {TablePagination,tablePageCount,tablePageRows,useTablePagination,type TablePageSize} from './table/TablePagination';
import {aggregateMetrics,groupUsage,dimensionLabels,usageProjectKey,type ApiCost,type Metrics,type UsageRow as Row,type Dimension,type UsageGroup} from './codex-usage-groups';
import {sortGroups,useUsageTable} from './use-usage-table';
import {usageDateRange,usageRangeLabel,usageTimestamp,type UsageSelection} from './usage-date-range';
import {allocateSelection,allocateUsagePeriods} from './usage-period-allocation';
import {ProviderDiagnostics,QuotaDiagnostics,type ProviderPage} from './ProviderDiagnostics';
export type UsageRebuild={state:'running'|'completed'|'failed';error?:string};
const issueLabels:Record<string,string>={
  conflicting_receipts:'同一请求计数冲突',invalid_counters:'原始计数不一致',delta_mismatch:'累计变化与本次用量不符',parse:'解析失败',
  legacy:'旧版未分类',lineage:'继承基线不可用',unknown_fork:'分支起点未知',total_missing:'缺少总量',
  oversize:'记录超限',symlink:'跳过符号链接',primary_fields:'缺少请求字段',changed_no_usage:'缺少用量明细',
};
export type Usage<T=Row>={
 recovered_requests?:number;
 base_version?:string;replace_dates?:string[];full_rows?:number;
 dimension?:RankingDimension;quota_segments?:QuotaSegment[];observed?:number|null;rankings?:UsageRank[];cycle?:AccountCycle|null;view?:T extends UsageRank?'rankings':T extends AccountRankingRow?'cycle'|'day':'periods';report_generated_at?:string;
 api_pricing?:{currency:string;timezone?:string;today:ApiCost&{date:string;partial:boolean}};
 source_tokens?:{platform:number;pending:number;external:number|null};next_offset?:number|null;total_rows?:number;version?:string;quota_basis?:string;partial_reason?:string;storage?:{kind:'csv'|'database';path:string};quota_hours?:Array<{hour:string;quota:number;legacy?:boolean}>;quota_range?:{identity_changes?:number;start:string|null;end:string|null;gaps?:number;gap_reasons?:{gap:number;window:number;rollback:number;zero_shift:number;identity:number};
 unallocated_reasons?:{pending:number;no_receipt:number;unknown_weight:number;identity:number};seconds?:number;observed?:number;unallocated?:number;legacy?:number};timezone_pending?:string|null;unassigned?:{tokens:Record<string,number|null>;requests:number;estimated_credits:number|null;estimated_usd?:number|null}|null;initialized?:boolean;report_pending?:boolean;checked_at:string|null;partial:boolean;error:string|null;rows:T[];timezone:string;credit_rate_date?:string;usd_rate_date?:string;progress?:{roots_available?:number;elapsed_ms?:number;transfer_bytes?:number;recalculated_daily_rows?:number;carried_errors?:number;issues?:Record<string,number>;history?:{verified_at:string;first_day:string|null;last_day:string|null;partial:boolean}|null;history_state?:string;history_error?:string|null;collection_error?:string|null;pages?:number;errors?:number;history_files?:number;files_selected?:number;mode?:string;day?:string;files_total:number;files_complete:number;bytes_total:number;bytes_read:number}|null};
const sum=(rows:Metrics[],field:string):number|null=>!rows.length||rows.some(r=>r.tokens[field]==null)?null:rows.reduce((s,r)=>s+r.tokens[field]!,0);
const estimatedMoney=(rows:Metrics[])=>{const known=rows.filter(r=>r.estimated_usd!=null);return known.length?known.reduce((s,r)=>s+r.estimated_usd!,0):null;};

export type UsageResponse<T=Row>={
 detailKeys?:Record<string,string>;
 usage:Usage<T>&Partial<ProviderPage>;
 rebuild?:UsageRebuild;
 sources?:Array<{environment:string;history:string[];cache:string}>;
};

// Immutable query rows own their formatted period groups. Dropping the
// corresponding query also releases the index. Never cache viewer aliases.
const periodGroups=new WeakMap<Row[],UsageGroup[]>();
function calendarGroups(rows:Row[],hourly:boolean){
 const prior=periodGroups.get(rows);
 if(prior)return prior;
 const groups=groupUsage(rows,hourly?'hour':'day');
 periodGroups.set(rows,groups);
 return groups;
}
const totalsByRows=new WeakMap<Row[],Metrics>();
function rowTotals(rows:Row[]){
 const previous=totalsByRows.get(rows);
 if(previous)return previous;
 const totals=aggregateMetrics(rows);
 totalsByRows.set(rows,totals);
 return totals;
}
const noRows:Row[]=[];
const dayOrders:Record<string,string>={
  'project-user':'项目 → 用户','user-project':'用户 → 项目',
};
const narrowScreen=typeof window!=='undefined'?window.matchMedia?.('(max-width: 800px)'):undefined;
function subscribeWidth(notify:()=>void) {
 narrowScreen?.addEventListener('change',notify);
 return ()=>narrowScreen?.removeEventListener('change',notify);
}
const isNarrow=()=>narrowScreen?.matches??false;

// Join the viewer's sidebar locally. Shared account snapshots must never
// contain a user's private aliases or conversation titles.
function useUsageAgentNames() {
 const auth=useQuery<AuthStatus>({queryKey:['auth-status'],queryFn:skipToken});
 const access=useQuery<MyPermissions>({queryKey:['rbac-me'],queryFn:skipToken});
 const user=auth.data?.user;
 const allowed=!auth.isError&&!access.isError&&user?.id&&user.role==='admin'&&
   hasPermission(access.data,'agent_api')&&featureAllowed(access.data,'platform_ai');
 const sidebar=useQuery<{tabs:ChannelTab[]}>({queryKey:[...channelTabsKey,user?.id],queryFn:skipToken});
 const tabs=allowed&&!sidebar.isError?sidebar.data?.tabs:undefined;
 return useMemo(()=>{
  const names=new Map<string,string>();
  for(const tab of tabs??[]){
   const directory=channelDirectoryFor(tab);
   const prefix=CHANNEL_DIRECTORIES.find(item=>item.id===directory)?.name;
   for(const chat of tab.conversations){
    if(!chat.session_id)continue;
    const path=tab.channel_id?[prefix,tab.name,chat.title]:[prefix,tab.name];
    names.set(chat.session_id,path.filter(Boolean).join(' / '));
   }
  }
  return names;
 },[tabs]);
}

export function useProviderUsage(queryKey:string[], path:string, apiMode:boolean, {numericOnly=false,live=false,analysis=false}={}) {
 const [expansion,setExpansion]=useState<Record<string,boolean>>({});
 const [tableDimension,setDimension]=useState<Dimension>('day');
 const [order,setOrder]=useState('project-user');
 const [chartInterval,setChartInterval]=useState<'day'|'hour'>('day');
 const dimension=analysis?chartInterval:tableDimension;
 const [search,setSearch]=useState(''),[from,setFrom]=useState(''),[to,setTo]=useState('');
 const hourly=dimension==='hour';
 const remote=useUsageTable([],dimension);
 const [version,setVersion]=useState('');
 const [term,setTerm]=useState('');
 useEffect(()=>{const timer=setTimeout(()=>setTerm(search),250);return ()=>clearTimeout(timer);},[search]);
 const params=new URLSearchParams({dimension});
 if(from)params.set('from',from);
 if(to)params.set('to',to);
 if(term)params.set('search',term);
 if(remote.table.sort){params.set('sort',remote.table.sort.key);params.set('direction',remote.table.sort.direction);}
 if(Object.keys(remote.table.filters).length)params.set('filters',JSON.stringify(remote.table.filters));
 const root=path+'?'+params;
 const pagination=useTablePagination(undefined,{resetKey:live?root:'',initialPageSize:live?'all':10});
 const {page,pageSize,setPage}=pagination;
 const [details,setDetails]=useState(false);
 const [expandedPage,setExpandedPage]=useState(false);
 const periods=!live&&!details&&!search&&(dimension==='hour'||dimension==='day');
 const range=new URLSearchParams();
 if(!live&&!periods&&(dimension==='hour'||dimension==='day')&&(!from||!to||from<=to)){
   if(from)range.set('from',from);
   if(to)range.set('to',to);
 }
 const url=path+(periods?(hourly?'?granularity=hour&view=periods':'?view=periods'):hourly?'?granularity=hour':'')+(range.size?(hourly?'&':'?')+range:'')
   +(periods&&analysis?'&include_rankings=true':'');
 const client=useQueryClient();
 const usageKey=[...queryKey,live?[root,page,pageSize,page?version:'']:url];
 const usage=useQuery({
  queryKey:usageKey,
  queryFn:({signal})=>{
   const bounded=AbortSignal.any([signal,AbortSignal.timeout(20_000)]);
   if(live)return readProviderReport<UsageResponse>(root,pageSize,page,page?version:'',bounded);
   const reportSignal=AbortSignal.any([signal,AbortSignal.timeout(120_000)]);
   return periods&&!apiMode&&queryKey[0]==='codex-insights'
    ?readAccountPeriods(url,reportSignal,client.getQueryData<UsageResponse>(usageKey))
    :readAccountPages(url,reportSignal);
  },
  retry:false,
  staleTime:query=>query.state.data?.rebuild?.state==='running'||query.state.data?.usage.report_pending!==undefined?0:300_000,
  refetchInterval:query=>query.state.data?.rebuild?.state==='running'||query.state.data?.usage.report_pending!==undefined?5000:300_000,
 });
 const data=usage.isError && live ? undefined : usage.data?.usage;
 const adoptPage=useEffectEvent((index:number)=>{setPage(index);setExpansion({});setExpandedPage(false);});
 useEffect(()=>{
   if(live&&data?.version&&data.page!==undefined&&data.page!==page)adoptPage(data.page);
 },[live,data,page]);
 const reportError=data?.report_pending===false?data.error:null;
 const pricing=data?.api_pricing;
 const currency=numericOnly?'':pricing?.currency;
 const timezone=data?.timezone||displayTimeZone;
 const collectionTime=(value:string)=>new Intl.DateTimeFormat('zh-CN',{timeZone:displayTimeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(eventTimeMs(value));
 const zoneLabel=data?.timezone_pending?`原缓存 ${timezone} · 本地日期重建中`:`统计时区（${timezone}）`;
 const reportRange=useMemo(()=>data?.range??usageDateRange(from,to,dimension,[...(data?.rows||[]).map(row=>row.date),...(data?.quota_hours||[]).map(sample=>sample.hour.slice(0,10))]),[data,from,to,dimension]);
 const datedRows=useMemo(()=>!from&&!to?data?.rows??noRows:(data?.rows||[]).filter(r=>(!reportRange.from||r.date>=reportRange.from)&&(!reportRange.to||r.date<=reportRange.to)),[data,reportRange,from,to]);
 const agentNames=useUsageAgentNames();
 const period=data?.quota_basis==='period'&&!data.quota_range?.identity_changes&&!data.partial_reason;
 const filteredRows=useMemo(()=>{
  if(data?.view==='periods')return datedRows;
  // Rebuild longer periods before filtering. An old interval snapshot or a
  // truncated account cannot supply the full denominator.
  let allocated=datedRows;
  if(!apiMode&&(period||(!data?.partial&&!data?.quota_basis))&&(data?.quota_hours||dimension==='total')){
   const hours=(data?.quota_hours||[]).filter(h=>(!reportRange.from||h.hour.slice(0,10)>=reportRange.from)&&(!reportRange.to||h.hour.slice(0,10)<=reportRange.to));
   allocated=allocateUsagePeriods(datedRows,hours,dimension);
  }
  const named=agentNames.size?allocated.map(row=>{
   const agent=row.super_agent;
   const name=agent&&agentNames.get(agent.id);
   return agent&&name?{...row,super_agent:{...agent,name}}:row;
  }):allocated;
  const term=search.toLowerCase();
  return term?named.filter(r=>`${r.cwd} ${r.project_name||''} ${r.super_agent?.name||''}`.toLowerCase().includes(term)):named;
 },[data,datedRows,reportRange,search,apiMode,dimension,agentNames,period]);
 const calendar=data?.view==='periods';
 // A selection follows the same subscription and interval between chart and table.
 const linked=!apiMode&&!live;
 const scope=JSON.stringify([path,linked?dimension:analysis,chartInterval,timezone,from,to,search]);
 const [brush,setBrush]=useState<(UsageSelection&{scope:string})|null>(null);
 if(brush&&brush.scope!==scope&&(!usage.isPending||linked&&dimension!==chartInterval))setBrush(null);
 const selection=brush?.scope===scope?brush:null;
 function selectRange(next:UsageSelection|null) {
  if(next?.from===selection?.from&&next?.to===selection?.to)return;
  if(next&&linked){
    setDimension(chartInterval);
    setPage(0);
    setExpansion({});
    setExpandedPage(false);
  }
  setBrush(next&&{...next,scope});
 }
 const tableRows=useMemo(()=>analysis||!selection||calendar?filteredRows:filteredRows.filter(row=>{
   const at=usageTimestamp(row,hourly);
   return at>=selection.from&&at<=selection.to;
 }),[analysis,selection,calendar,filteredRows,hourly]);
 const local=useUsageTable(calendar?noRows:tableRows,dimension,calendar?noRows:datedRows,reportRange,!analysis&&!calendar,apiMode&&!live&&!analysis);
 const {amountTotals}=local;
 const rows=calendar?datedRows:local.rows;
 const needStamps=analysis||!!selection;
 const stamps=useMemo(()=>needStamps?rows.map(row=>usageTimestamp(row,hourly)):[],[needStamps,rows,hourly]);
 const summaryRows=useMemo(()=>{
  const visible=selection?rows.filter((_,index)=>stamps[index]>=selection.from&&stamps[index]<=selection.to):rows;
  if(!analysis||calendar||apiMode||!period||!data?.quota_hours)return visible;
  return allocateSelection(visible,datedRows,data.quota_hours,hourly,selection);
 },[analysis,calendar,apiMode,period,data,datedRows,hourly,rows,stamps,selection]);
 // A ranking has its own rows. Never replace a plotted period with a group
 // total, or combine an old calendar with rankings from a newer snapshot.
 const periodSummary=analysis&&calendar;
 const embedded=periodSummary&&!from&&!to&&!selection?data?.rankings:undefined;
 const rankParams=new URLSearchParams({granularity:hourly?'hour':'day',view:'rankings'});
 if(from)rankParams.set('from',from);
 if(to)rankParams.set('to',to);
 if(selection){
   rankParams.set('start_ms',String(selection.from));
   rankParams.set('end_ms',String(selection.to));
 }
 const rankUrl=path+'?'+rankParams;
 const rankingRequested=periodSummary&&!embedded&&summaryRows.length>0&&(!from||!to||from<=to);
 const [settledRange,setSettledRange]=useState('');
 useEffect(()=>{
   if(!rankingRequested)return;
   const timer=setTimeout(()=>setSettledRange(rankUrl),180);
   return ()=>clearTimeout(timer);
 },[rankingRequested,rankUrl,selection]);
 const moving=settledRange!==rankUrl;
 const ranking=useQuery({
   queryKey:[...queryKey,rankUrl,data?.report_generated_at,'rankings'],
   enabled:rankingRequested&&!moving,retry:false,staleTime:300_000,gcTime:60_000,
   queryFn:({signal})=>readAccountPages<UsageRank>(rankUrl,AbortSignal.any([signal,AbortSignal.timeout(120_000)])),
 });
 const ranked=rankingRequested?ranking.data?.usage:undefined;
 const stale=ranked&&ranked.report_generated_at!==data?.report_generated_at;
 const ranks=embedded??(ranked?.view==='rankings'&&!stale&&ranked.report_pending===undefined?ranked.rows:undefined);
 const rankingControl=!rankingRequested||ranks?undefined:
   moving||ranking.isFetching||usage.isFetching?<span role="status">正在读取项目占比…</span>:
   <span role="alert">项目占比暂不可用。<button className="ci-button" onClick={()=>void (stale?usage.refetch():ranking.refetch())}>重试</button></span>;
 const model=live?remote.table:local.table;
 const table={...model,
   toggleSort(key:string){setPage(0);model.toggleSort(key);},
   setFilter(...args:Parameters<typeof model.setFilter>){setPage(0);setDetails(true);model.setFilter(...args);},
 };
 const remoteGroups=live&&data?.groups!==undefined;
 const calendarRows=selection?summaryRows:calendar&&!from&&!to?data.rows:datedRows;
 const groups=useMemo(()=>analysis?[]:calendar?sortGroups(calendarGroups(calendarRows,hourly),model.sort):data?.groups??local.groups,
   [analysis,calendar,calendarRows,hourly,model.sort,data?.groups,local.groups]);
 const count=data?.total??groups.length;
 const pages=tablePageCount(count,pageSize)!;
 const currentPage=data?.page??Math.min(page,pages-1);
 const shown=remoteGroups?groups:tablePageRows(groups,{page:currentPage,pageSize});
 const children=remoteGroups&&data?.version?{root,version:data.version,queryKey,refresh:()=>void usage.refetch()}:undefined;
 const footerPagination={
   ...pagination,page:usage.isPending ? page : currentPage,pages:usage.isPending ? undefined : pages,total:data ? count : undefined,
   setPage(next:number){setVersion(data?.version??'');setPage(next);setExpansion({});setExpandedPage(false);},
   setPageSize(size:TablePageSize){pagination.setPageSize(size);setExpansion({});setExpandedPage(false);},
 };
 const input=sum(summaryRows,'input_tokens'),cached=sum(summaryRows,'cached_input_tokens'),cacheRate=input!==null&&input>0&&cached!==null&&cached<=input?cached/input*100:null;
 const progress=data?.progress;
 const {errors,carried_errors:carried}=progress??{};
 const added=errors!=null&&carried!=null&&Number.isSafeInteger(errors)&&Number.isSafeInteger(carried)&&
   carried>=0&&carried<=errors?errors-carried:null;
 // Carried counts refer to earlier scans. They cannot certify a specific date.
 const historyOnly=!!(data?.initialized&&data.checked_at&&data.partial&&!data.report_pending&&
   !data.partial_reason&&!data.quota_range?.identity_changes&&!data.timezone_pending&&!data.unassigned&&
   (!data.error||data.error.startsWith('已保留旧账')||data.error===progress?.collection_error)&&
   progress?.history_state==='retained'&&progress.files_total>0&&progress.files_complete===progress.files_total&&
   progress.roots_available!==0&&added===0&&(!progress.collection_error||
   (errors&&progress.collection_error==='部分记录不可读取或缺少统计字段')));
 const incompletePricing=!!data?.rows.some(row=>row.models?.length?row.models.some(model=>model.estimated_usd==null||!!model.usd_coverage&&model.usd_coverage.covered<model.usd_coverage.total):row.estimated_usd==null||!!row.usd_coverage&&row.usd_coverage.covered<row.usd_coverage.total);
 const summaryMetrics=useMemo(()=>{
  const metrics=tokenMetrics(rowTotals(summaryRows),apiMode,currency);
  return [5,0,1,3,4].map((index,i)=>({...metrics[index],label:['总量','输入','缓存','推理','输出'][i]}));
 },[summaryRows,apiMode,currency]);
 const rangeTotal=useMemo(()=>analysis||calendar?null:estimatedMoney(datedRows),[analysis,calendar,datedRows]);
 const byPeriod=['hour','day','week','month','total'].includes(dimension);
 const narrow=useSyncExternalStore(subscribeWidth,isNarrow,()=>false);
 const columns=table.columns.filter(column=>!apiMode||!['cost','share'].includes(column.key));
 if (narrow&&!live) {
  // Keep a usable summary next to the sticky label before horizontal scrolling.
  const order=['label','total','cost','share'];
  const priority=(key:string)=>order.includes(key)?order.indexOf(key):order.length;
  columns.sort((a,b)=>priority(a.key)-priority(b.key));
 }
 const phone=useTouchPhone();
 const [showColumns,setShowColumns]=useState(false);
 const [showFilters,setShowFilters]=useState(false);
 const compact=phone&&!showColumns;
 const canOrder=!analysis&&linked&&periods;
 const drill=canOrder&&calendar?order:'';
 const visibleColumns=compact?columns.filter(column=>column.key==='label'||column.key==='total'):columns;
 const displayTable={...table,columns:drill?visibleColumns.map(column=>column.key==='label'
   ?{...column,title:(hourly?'小时':'日期')+' ｜ '+dayOrders[drill].replaceAll(' → ',' ｜ ')}:column):visibleColumns};
 const fields=displayTable.columns.slice(1).map(column=>column.key);
 const periodName=dimension==='total'?'范围':dimension==='hour'?'小时':dimension==='day'?'日期':dimension==='week'?'周期':'月份';
 const usageColumns=<colgroup>{displayTable.columns.map(({key})=><col key={key} className={`ci-usage-col-${key}`}/>)}</colgroup>;
 const estimate = pricing ? <span title={`今日预估 Token 费用（${pricing.timezone==='Asia/Shanghai'||!pricing.timezone?'北京时间':pricing.timezone} ${pricing.today.date}）`}>
   {metricText(live&&!pricing.today.coverage.total?(data?.initialized?'今日无请求':'待采集'):live&&pricing.today.amount==null?'缺少估价':formatApiCost(pricing.today.amount,currency??''), metricColor('amount',pricing.today.amount))}{pricing.today.partial&&pricing.today.amount!=null&&' · 部分统计'}
 </span> : usage.isPending ? '读取中…' : '未提供';
 const records=<>
      {!apiMode&&data?.quota_range?.start&&data.quota_range.end&&<span>额度采样 {collectionTime(data.quota_range.start)} ～ {collectionTime(data.quota_range.end)}</span>}
      {data?.progress?.issues&&<span>{Object.entries(data.progress.issues).filter(([,count])=>count>0)
       .map(([key,count])=>`${issueLabels[key]??'其他异常'} ${count}`).join(' · ')}</span>}
      {!apiMode&&data?.source_tokens&&<span>全部历史 Token · 已确认平台内 {data.source_tokens.platform.toLocaleString()} · 待确认 {data.source_tokens.pending.toLocaleString()} · 平台外 {data.source_tokens.external?.toLocaleString()??'未知'}</span>}
      {!apiMode&&data?.quota_basis&&data.quota_range?.start&&<span>全部历史观测 <span>{metricText(data.quota_range.observed?.toFixed(2), metricColor('quota',data.quota_range.observed))}</span> 个百分点 · 采样时未分摊 <span>{metricText(data.quota_range.unallocated?.toFixed(2), metricColor('quota',data.quota_range.unallocated))}</span> · 有效覆盖 {Math.round((data.quota_range.seconds??0)/60)} 分钟</span>}
      {!apiMode&&!!data?.quota_range?.legacy&&<span>历史小时观测 <span>{metricText(data.quota_range.legacy.toFixed(2), metricColor('quota',data.quota_range.legacy))}</span> 个百分点，缺少区间依据</span>}
      {!apiMode&&data?.quota_range&&<QuotaDiagnostics range={data.quota_range}/>}
 </>;
 function tableContent({tabs,actions,refresh=usage.refetch}: {
  tabs?:ReactNode; actions?:ReactNode; refresh?:()=>void;
 } = {}) {
  function recent(days:number) {
   const end=usageDateRange('','','day',(data?.rows??[]).map(row=>row.date)).to;
   if(!end)return;
   const start=new Date(end+'T00:00:00Z');
   start.setUTCDate(start.getUTCDate()-days+1);
   setBrush(null);setFrom(start.toISOString().slice(0,10));setTo(end);setPage(0);
  }
  const stamp=(ms:number)=>hourly?new Intl.DateTimeFormat('sv-SE',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'}).format(ms):new Date(ms).toISOString().slice(0,10);
  const empty=usage.isPending?'正在读取缓存…':usage.isError?<span role="alert">读取用量报表失败。<button className="ci-button ml-2" onClick={()=>refresh()}>重试</button></span>:reportError??(data?.report_pending?'后台报表生成后自动显示':'所选范围暂无用量记录');
  return <section aria-label={analysis?'用量分析':'每日项目用量'} className="ci-section">
    <div className="ci-toolbar">{tabs}
     {!analysis&&selection&&<>
       <span>已选 {stamp(selection.from)}{selection.to!==selection.from&&' 至 '+stamp(selection.to)}</span>
       <button type="button" className="ci-button" onClick={()=>{selectRange(null);setPage(0);}}>清除选区</button>
     </>}
     {phone&&<>
      <button type="button" className="ci-button" aria-expanded={showFilters} onClick={()=>setShowFilters(!showFilters)}>筛选</button>
      {!analysis&&<button type="button" className="ci-button" aria-pressed={showColumns} onClick={()=>setShowColumns(!showColumns)}>{showColumns?'精简列':'完整明细'}</button>}
     </>}
     {(!phone||showFilters)&&<>
     {analysis?<div className="ci-interval">
      {(['day','hour'] as const).map(key=><button key={key} aria-pressed={chartInterval===key} onClick={()=>setChartInterval(key)}>按{dimensionLabels[key]}</button>)}
     </div>:<label className="ci-dimension"><span>统计维度</span><select aria-label="统计维度" value={dimension} onChange={e=>{setDimension(e.target.value as Dimension);setPage(0);setExpansion({});setExpandedPage(false);}}>{Object.entries(dimensionLabels).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>}
     {canOrder&&<select aria-label="展开顺序" title={hourly?'按小时展开明细':'按日期展开明细'} value={order}
       onChange={e=>{setOrder(e.target.value);setExpansion({});setExpandedPage(false);}}>
       {Object.entries(dayOrders).map(([key,label])=><option key={key} value={key}>{label}</option>)}
     </select>}
     <label className="ci-search"><Search size={14} aria-hidden="true"/><input aria-label="搜索项目或目录" placeholder={live?"搜索项目名称或工作目录":"搜索项目、agent 或工作目录"} value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}}/></label>
     {analysis&&[7,30].map(days=><button key={days} className="ci-button" disabled={!data?.rows.length} title="截至报表最后有记录的日期" onClick={()=>recent(days)}>近 {days} 天</button>)}
     <label className="ci-dates">日期 <input type="date" aria-label="开始日期" value={from} onChange={e=>{setFrom(e.target.value);setPage(0);}}/>—<input type="date" aria-label="结束日期" value={to} onChange={e=>{setTo(e.target.value);setPage(0);}}/></label>
     <button className="ci-button" onClick={()=>{table.reset();setOrder('project-user');setDetails(false);setExpansion({});setExpandedPage(false);setBrush(null);setSearch('');setFrom('');setTo('');setPage(0);}}>清除全部</button>
     {!analysis&&<><button className="ci-button" onClick={()=>{setExpandedPage(true);setExpansion(Object.fromEntries(treeKeys(shown).map(key=>[key,true])));}}>展开本页</button><button className="ci-button" onClick={()=>{setExpandedPage(false);setExpansion(Object.fromEntries(treeKeys(groups).map(key=>[key,false])));}}>收起全部</button>
      {actions}</>}
     </>}
    </div>
    {live&&data?.sources&&data.summary?<ProviderDiagnostics data={data as Usage&ProviderPage} time={collectionTime}/>:<div className="ci-report-status">
      <span className={`ci-dot${data?.partial&&!historyOnly?' pending':''}`}/>
      <span role="status">{usage.isError?'读取失败':usage.isPending?'读取中…':reportError?'报表生成失败':data?.report_pending?'统计数据加载中…':data?.initialized===false?'等待首次采集':historyOnly?'本次扫描无新增异常':data?.partial?data.error?.startsWith('已保留旧账')?'已保留历史用量，部分原始回执无法核对':data.progress?.history_state==='retained'?'数据不完整，历史核对有差异，已保留旧账':'数据不完整':'已更新'}</span>
      {(reportRange.from||reportRange.to)&&<span className="ci-report-range" title={dimension==='week'?'日期选择扩展为完整自然周（周一至周日）':dimension==='month'?'日期选择扩展为完整自然月':'严格按所选起止日期统计，包含起止当天'}>{analysis?'筛选范围':'统计范围'}：{usageRangeLabel(reportRange)}</span>}
      <ReportDetails title="采集详情">
      {live ? <span>报表读取：{data?.checked_at?collectionTime(data.checked_at):'尚未完成'}</span> : <span title="这份用量报表最近一次成功采集的完成时间；合并多个环境时采用最早检查点">用量报表采集：{data?.checked_at?collectionTime(data.checked_at):'尚未完成'}</span>}
      <span>{zoneLabel}</span>
      {data?.error&&!data.progress?.history_error&&<span>{data.error}</span>}
      {historyOnly?<span>本次扫描完成 · 新增异常 0</span>:<>
      {added!=null&&added>0&&<span>本次新增异常 {added} · 既有异常 {carried}</span>}
      {data?.progress?.history_state && <span>
        {data.progress.collection_error
          ?data.progress.errors && data.progress.errors===data.progress.carried_errors && data.progress.collection_error==='部分记录不可读取或缺少统计字段'
            ?'已采集，含历史异常':'采集异常'
          :'已采集'} · 历史{({blocked:'校验受阻',retained:'部分可核对，已保留旧账',pending:'待校验',ready_partial:'部分核对',ready:'已核对'} as Record<string,string>)[data.progress.history_state]??'待校验'}
      </span>}
      {data?.progress?.history_error&&<span>{data.progress.history_error}</span>}
      </>}
      {data?.progress?.roots_available===0&&<span>尚未发现原生历史目录</span>}
      {data?.progress?.elapsed_ms!=null&&<span>扫描 {data.progress.elapsed_ms} ms · 读入 {data.progress.bytes_read.toLocaleString()} 字节 · 传输 {data.progress.transfer_bytes?.toLocaleString()??'未知'} 字节 · 重算日行数 {data.progress.recalculated_daily_rows??'未知'}</span>}
      {!!data?.quota_range?.identity_changes&&<span>检测到登录身份变化，按目录保留历史，项目额度待确认</span>}
      {historyOnly&&!apiMode&&data?.quota_range?.end&&<span>最近额度采样 {collectionTime(data.quota_range.end)}</span>}
      {historyOnly?<details className="ci-history-records">
       <summary>历史核对与额度记录{carried?' · 既有异常 '+carried:''}</summary>
       {progress?.history_error&&<span>{progress.history_error}</span>}
       {records}
      </details>:records}
      {!apiMode&&incompletePricing&&<span>部分请求无法估价</span>}
      </ReportDetails>
    </div>}
    {analysis?<>
      {Object.keys(table.filters).length>0&&<p className="ci-muted">已应用明细表列筛选</p>}
      <UsageAnalysis ranks={ranks} rankingControl={rankingControl} selection={selection} onSelect={selectRange} summaryRows={summaryRows}
       apiMode={apiMode} currency={apiMode?currency:'USD'} rows={rows} hourly={hourly} timezone={hourly?displayTimeZone:timezone} gaps={data?.quota_range?.gaps} empty={empty}/>
    </>:<>
    <TableFrame label="用量统计" fitWidth={compact} className={compact?"ci-table-scroll ci-usage-table-scroll ci-phone-summary":"ci-table-scroll ci-usage-table-scroll"} tableClassName={`ci-table ci-usage-table${apiMode?' ci-usage-table-api':''}`} columns={usageColumns} header={compact?displayTable.columns.map(column=><th key={column.key}>{column.key==='total'?'Token 总量':column.title}</th>):<TableHeaders model={displayTable}/>} pagination={false}
      footer={<div className="ci-pagination"><span>{data?.view==='periods'?`${data.rows.length} 个${hourly?'小时':'日期'}`:live?`${formatUsageTokens(data?.summary?.tokens.total_tokens)} Token`:`${new Set(rows.map(row=>JSON.stringify([row.date,usageProjectKey(row)]))).size} 条日期｜项目记录`}</span>
        {!apiMode&&<ReportDetails title="统计说明">
         <p>金额按 {data?.usd_rate_date||'当前'} 官方模型 API 费率、逐请求上下文档位及 Token 用量估算为美元等值，实际账单以服务商为准。Codex Credits 另行统计。</p>
         <p>剩余额度、余额和缓存命中率越高越绿。消耗量、费用和占用率越高越红。</p>
         <p>带 * 的金额只覆盖可估价的请求。无法估价时显示 —。</p>
         <p>分摊额度 = 同期账号耗用 × 该项预估金额 ÷ 同期账号预估总额。按所选周期分别计算，项目排名使用整个选区。单位为百分点，括号内是每个百分点对应的美元金额。缺少依据时显示 —。</p>
         <p>占比以实际统计范围内{byPeriod?`对应${periodName}`:'全部范围'}全部项目的预估金额为分母。搜索与字段筛选不改变分母。</p>
         <a href="https://learn.chatgpt.com/docs/pricing" target="_blank" rel="noreferrer">费率依据</a>
        </ReportDetails>}
        <TablePagination label="用量统计" pagination={footerPagination}/>
      </div>}>
     {!groups.length&&<TableStateRow columnCount={displayTable.columns.length}>{empty}</TableStateRow>}
     {shown.map((node,index)=><Group key={node.key} hideProjectCount={!!drill&&!drill.startsWith('project-')} fields={fields} remote={children} periodDetails={node.period&&data?.report_generated_at?(parent)=>
       drill&&(!hourly||Number.isFinite(usageTimestamp(node.period!,true)))?<RankingDetails parent={parent}
         at={hourly?usageTimestamp(node.period!,true):undefined} order={drill} date={node.period!.date} path={path} queryKey={queryKey}
         snapshot={data.report_generated_at!} revision={usage.data?.detailKeys?.[node.period!.date]} refresh={()=>void usage.refetch()} sort={model.sort} expandAll={expandedPage}/>:
       <PeriodDetails parent={parent} path={path} queryKey={queryKey} snapshot={data.report_generated_at!} revision={usage.data?.detailKeys?.[node.period!.date]} hourly={hourly}
         period={node.period!} names={agentNames} refresh={()=>void usage.refetch()} sort={model.sort} expandAll={expandedPage}/>:undefined} node={node} amountTotal={node.period?node.metrics.estimated_usd??null:byPeriod?amountTotals.get(node.key)??null:rangeTotal} depth={0} apiMode={apiMode} currency={currency} defaultOpen={!remoteGroups&&currentPage===0&&index===0} expansion={expansion} setExpansion={setExpansion}/>)}
    </TableFrame>
    {apiMode&&<p className="ci-footnote">日期按报表统计时区，周从周一开始；周、月扩展为完整自然周期，总量严格按所选日期统计。余额与实际扣费来自上游；Token 来自本地历史。</p>}
    </>}
   </section>;
 }
 return {usage,cacheRate,summaryMetrics,estimate,tableContent};
}

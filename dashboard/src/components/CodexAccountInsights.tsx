import {Fragment,useMemo,useState} from 'react';
import {useMutation,useQuery,useQueryClient,type UseQueryResult} from '@tanstack/react-query';
import {ChevronRight,Folder,RefreshCw,Cpu} from 'lucide-react';
import {fetchJSON,type AgentQuotaResponse} from '../lib/api';
import './CodexAccountInsights.css';
import {TableFrame,TableStateRow,TableHeaders} from './table/DataTable';
import {aggregateMetrics,dimensionLabels,type ApiCost,type Metrics,type UsageRow as Row,type Dimension,type UsageGroup} from './codex-usage-groups';
import {useUsageTable,usageFieldDescriptions} from './use-usage-table';
import {usageDateRange,usageRangeLabel} from './usage-date-range';
import {allocateUsagePeriods} from './usage-period-allocation';
import {formatEstimatedTokenCost} from './estimated-token-cost';
type UsageRebuild={state:'running'|'completed'|'failed';error?:string};
type Usage={storage?:{kind:'csv'|'database';path:string};quota_hours?:Array<{hour:string;quota:number}>;quota_range?:{start:string|null;end:string|null;gaps?:number};timezone_pending?:string|null;unassigned?:{tokens:Record<string,number|null>;requests:number;estimated_credits:number|null;estimated_usd?:number|null}|null;initialized?:boolean;report_pending?:boolean;checked_at:string|null;partial:boolean;error:string|null;rows:Row[];timezone:string;credit_rate_date?:string;usd_rate_date?:string;progress?:{history_files?:number;files_selected?:number;mode?:string;day?:string;files_total:number;files_complete:number;bytes_total:number;bytes_read:number}|null};
type AccountStatus={collection_started_at?:string|null;checked_at?:string|null;error?:string|null;stale?:boolean;pending?:boolean;account:{email:string|null;plan:string|null};windows?:Array<{usedPercent:number;windowDurationMins:number|null;resetsAt:number|null}>;usageCredits?:{balance:string|null;unlimited:boolean}|null;resets:{availableCount:number;credits:Array<{expiresAt:number|null;grantedAt:number|null;status:string|null}>|null}|null};
type ResetResult={
 outcome:'reset'|'alreadyRedeemed'|'nothingToReset'|'noCredit'|'unknown';
 refreshed:boolean;
 status:AccountStatus;
};
const resetMessages:Record<ResetResult['outcome'],string>={
 reset:'额度已重置。',
 alreadyRedeemed:'已确认这次重置成功。',
 nothingToReset:'当前额度无需重置，重置卡未使用。',
 noCredit:'此账号没有可用的重置卡。',
 unknown:'尚未确认重置结果。可使用同一请求继续核对。',
};

function resetRequestId() {
 // LAN HTTP supports getRandomValues even when randomUUID is unavailable.
 const bytes=crypto.getRandomValues(new Uint8Array(16));
 bytes[6]=(bytes[6]&15)|64;
 bytes[8]=(bytes[8]&63)|128;
 const hex=Array.from(bytes,byte=>byte.toString(16).padStart(2,'0')).join('');
 return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}

const numeric=(n:number|null|undefined)=>n==null?'—':n.toLocaleString(undefined,{maximumFractionDigits:2});
const compact=(n:number|null)=>n===null?'—':new Intl.NumberFormat('en-US',{notation:'compact',maximumFractionDigits:1}).format(n);
const summaryTokenCount=new Intl.NumberFormat('en-US',{notation:'compact',minimumFractionDigits:2,maximumFractionDigits:2});
const summaryNumber=new Intl.NumberFormat('en-US',{useGrouping:false,minimumFractionDigits:2,maximumFractionDigits:2});
const quotaNumber=(n:number|null)=>n===null?'':n.toLocaleString(undefined,{maximumFractionDigits:4});
const time=(value:number|null)=>value===null?'未提供':new Date(value*1000).toLocaleString();
const sum=(rows:Metrics[],field:string):number|null=>!rows.length||rows.some(r=>r.tokens[field]==null)?null:rows.reduce((s,r)=>s+r.tokens[field]!,0);
const estimatedMoney=(rows:Metrics[])=>{const known=rows.filter(r=>r.estimated_usd!=null);return known.length?known.reduce((s,r)=>s+r.estimated_usd!,0):null;};
const partialMoney=(row:Metrics)=>row.estimated_usd==null||row.usd_coverage&&row.usd_coverage.covered<row.usd_coverage.total;
const treeKeys=(nodes:UsageGroup[]):string[]=>nodes.flatMap(n=>[n.key,...treeKeys(n.children)]);

function usageCostText(row:Metrics){
 const amount=row.estimated_usd??null,quota=row.actual_quota??null;
 if(amount===null&&quota===null)return '';
 const ratio=row.usd_per_quota_point??(amount!==null&&quota!==null&&quota>0?amount/quota:null);
 return `${amount===null?'—':formatApiCost(amount,'USD')+(partialMoney(row)?' *':'')} | ${quota===null?'—':quotaNumber(quota)} (${ratio!==null&&Number.isFinite(ratio)?numeric(ratio):'—'})`;
}

export function CodexAccountInsights({id,name,groupId,apiOverview,quotaQuery,canRebuild=false}:{id:string;name:string;groupId?:string;apiOverview?:React.ReactNode;quotaQuery?:UseQueryResult<AgentQuotaResponse>;canRebuild?:boolean}){
 const apiMode=!!groupId;
 const [expansion,setExpansion]=useState<Record<string,boolean>>({});
 const [dimension,setDimension]=useState<Dimension>('day');
 const [search,setSearch]=useState(''),[from,setFrom]=useState(''),[to,setTo]=useState(''),[page,setPage]=useState(0),[tab,setTab]=useState<'usage'|'cards'>('usage');
 const base='/codex/environments/'+encodeURIComponent(id);
 const hourly=dimension==='hour';
 const usage=useQuery({
  queryKey:groupId?['codex-group-insights',groupId,hourly]:['codex-insights',id,hourly],
  queryFn:({signal})=>fetchJSON<{usage:Usage;rebuild?:UsageRebuild;sources?:Array<{environment:string;history:string[];cache:string}>}>(
   (groupId?'/codex/balance-groups/'+encodeURIComponent(groupId)+'/insights':base+'/insights')+(hourly?'?granularity=hour':''),
   {signal:AbortSignal.any([signal,AbortSignal.timeout(20_000)])},
  ),
  retry:false,
  staleTime:query=>query.state.data?.rebuild?.state==='running'||query.state.data?.usage.report_pending!==undefined?0:300_000,
  refetchInterval:query=>query.state.data?.rebuild?.state==='running'||query.state.data?.usage.report_pending!==undefined?5000:300_000,
 });
 const client=useQueryClient();
 const rebuild=useMutation({
  mutationFn:()=>fetchJSON<{rebuild:UsageRebuild}>(base+'/insights/rebuild?background=true',{method:'POST'}),
  onSuccess:async ({rebuild})=>{
    await client.cancelQueries({queryKey:['codex-insights',id]});
    client.setQueriesData<{usage:Usage;rebuild?:UsageRebuild}>({queryKey:['codex-insights',id]}, current=>current&&{...current,rebuild});
    void client.invalidateQueries({queryKey:['codex-insights',id]});
  },
 });
 const rebuildState=usage.data?.rebuild;
 const resetKey=['codex-reset-credits',id];
 const resets=useQuery({queryKey:resetKey,queryFn:({signal})=>fetchJSON<AccountStatus>(base+'/reset-credits',{signal}),retry:false,refetchInterval:300000,staleTime:300000,enabled:!apiMode});
 const redemption=useMutation({
  mutationFn:({email,requestId}:{email:string;requestId:string;storageKey:string})=>fetchJSON<ResetResult>(base+'/reset-credits/redeem',{
   method:'POST',
   headers:{'Content-Type':'application/json'},
   body:JSON.stringify({expected_email:email,request_id:requestId}),
  }),
  retry:false,
  onSuccess:async(result,{storageKey})=>{
   if(result.outcome!=='unknown')sessionStorage.removeItem(storageKey);
   await client.cancelQueries({queryKey:resetKey,exact:true});
   client.setQueryData(resetKey,result.status);
   void client.invalidateQueries({
    predicate:({queryKey})=>queryKey[0]==='agent-weekly-quota'&&(
     queryKey[1]==='codex'&&(queryKey[2]===id||queryKey[2]==='global')||queryKey[2]==='codex'
    ),
   });
  },
 });
 const data=usage.data?.usage;
 const reportError=data?.report_pending===false?data.error:null;
 const pricing=(data as (Usage&{api_pricing?:{currency:string;timezone?:string;today:ApiCost&{date:string;partial:boolean}}})|undefined)?.api_pricing;
 const timezone=data?.timezone||Intl.DateTimeFormat().resolvedOptions().timeZone;
 const collectionTime=(value:string)=>new Intl.DateTimeFormat('zh-CN',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date(value));
 const zoneLabel=data?.timezone_pending?`原缓存 ${timezone} · 本地日期重建中`:`本地时间（${timezone}）`;
 const reportRange=useMemo(()=>usageDateRange(from,to,dimension,[...(data?.rows||[]).map(row=>row.date),...(data?.quota_hours||[]).map(sample=>sample.hour.slice(0,10))]),[data,from,to,dimension]);
 const datedRows=useMemo(()=>(data?.rows||[]).filter(r=>(!reportRange.from||r.date>=reportRange.from)&&(!reportRange.to||r.date<=reportRange.to)),[data,reportRange]);
 const filteredRows=useMemo(()=>{const dated=datedRows;const hours=(data?.quota_hours||[]).filter(h=>(!reportRange.from||h.hour.slice(0,10)>=reportRange.from)&&(!reportRange.to||h.hour.slice(0,10)<=reportRange.to));const allocated=!apiMode&&(data?.quota_hours||dimension==='total')?allocateUsagePeriods(dated,hours,dimension):dated;return allocated.filter(r=>!search||`${r.cwd} ${r.project_name||''}`.toLowerCase().includes(search.toLowerCase()));},[data,datedRows,reportRange,search,apiMode,dimension]);
 const {rows,groups,table,amountTotals}=useUsageTable(filteredRows,dimension,datedRows,reportRange);
 const pages=Math.max(1,Math.ceil(groups.length/10)),currentPage=Math.min(page,pages-1),shown=groups.slice(currentPage*10,currentPage*10+10);
 const input=sum(rows,'input_tokens'),cached=sum(rows,'cached_input_tokens'),cacheRate=input!==null&&input>0&&cached!==null&&cached<=input?cached/input*100:null;
 const incompletePricing=!!data?.rows.some(row=>row.models?.length?row.models.some(model=>model.estimated_usd==null||!!model.usd_coverage&&model.usd_coverage.covered<model.usd_coverage.total):row.estimated_usd==null||!!row.usd_coverage&&row.usd_coverage.covered<row.usd_coverage.total);
 const summaryMetrics=useMemo(()=>{
  const metrics=tokenMetrics(aggregateMetrics(rows),apiMode,pricing?.currency);
  return [5,0,1,3,4].map((index,i)=>({...metrics[index],label:['总量','输入','缓存','推理','输出'][i]}));
 },[rows,apiMode,pricing?.currency]);
 const rangeTotal=estimatedMoney(datedRows),byPeriod=['hour','day','week','month','total'].includes(dimension);
 const displayTable=apiMode?{...table,columns:table.columns.filter(column=>!['cost','share'].includes(column.key))}:table;
 const periodName=dimension==='total'?'范围':dimension==='hour'?'小时':dimension==='day'?'日期':dimension==='week'?'周期':'月份';
 const cards=resets.data?.resets;
 const accountEmail=resets.data?.account.email;
 const attemptStorageKey='codex-reset-attempt:'+id+':'+accountEmail?.toLowerCase();
 const pendingAttempt=accountEmail?sessionStorage.getItem(attemptStorageKey):null;
 const resetMessage=redemption.data
  ? resetMessages[redemption.data.outcome]+(redemption.data.refreshed?' 额度与卡片已更新。':' 暂未取得最新额度，页面将继续读取后台状态。')
  : null;
 const redeem=()=>{
  if(!accountEmail||redemption.isPending)return;
  if(!pendingAttempt&&!window.confirm(`为 ${accountEmail} 重置 Codex 额度？成功后将使用 1 张重置卡。`))return;
  const requestId=pendingAttempt??resetRequestId();
  sessionStorage.setItem(attemptStorageKey,requestId);
  redemption.mutate({email:accountEmail,requestId,storageKey:attemptStorageKey});
 };
 const usageCredits=resets.data?.usageCredits;
 const balance=usageCredits?.balance;
 const creditBalance=usageCredits?.unlimited?'不限量':balance==null?null:summaryNumber.format(Number(balance));
 const cacheRateText=cacheRate===null?null:`${summaryNumber.format(cacheRate)}%`;
 const creditBalanceText=creditBalance??(resets.isError||resets.data?.error?'暂不可用':resets.isPending||resets.data?.pending?'读取中…':'未提供');
 const refresh=()=>{
  void usage.refetch();
  if(!apiMode){
   void resets.refetch();
   void quotaQuery?.refetch();
  }
 };
 const tabs=<nav className="ci-tabs" aria-label="账号详情栏目"><button aria-selected={tab==='usage'} onClick={()=>setTab('usage')}>每日项目用量</button><button aria-selected={tab==='cards'} onClick={()=>setTab('cards')}>重置卡{cards?` (${cards.availableCount})`:''}</button></nav>;
 const usageColumns=<colgroup>{displayTable.columns.map(({key})=><col key={key} className={`ci-usage-col-${key}`}/>)}</colgroup>;
 const weeklyQuota=quotaQuery?.data?.quota;
 const header=!apiMode&&<div className="ci-header-details">
  <div className="ci-header-summary" role="region" aria-label="账号额度与用量" tabIndex={0}>
   <div className="ci-identity">
    <span>{accountEmail||name}</span><span className="ci-tag">{resets.data?.account.plan||'套餐未提供'}</span>
   </div>
   <section>
    {resets.data?.windows?.length?resets.data.windows.map((window,i)=><div className="ci-quota" key={i}>
     {!(window.windowDurationMins===10080&&weeklyQuota)&&<>
      <span>{window.windowDurationMins===10080?'周额度':window.windowDurationMins?`${numeric(window.windowDurationMins/60)} 小时`:'额度'}</span>
      <strong>剩余 {summaryNumber.format(Math.max(0,100-window.usedPercent))}%</strong>
     </>}
     <small title="当前额度窗口的下次重置时刻；不是采样统计的起止时间">重置 {time(window.resetsAt)}</small>
    </div>):weeklyQuota?<small>周额度重置 {time(weeklyQuota.resetsAt ?? null)}</small>
    :<p>{resets.isPending?'正在读取…':'额度暂不可用'}</p>}
    <span className="ci-credit-balance" title="Codex 返回的消费 Credits 余额">
     Credits 余额 <strong>{creditBalanceText}</strong>{creditBalance!=null&&(resets.data?.stale||resets.isError)&&'（上次）'}
    </span>
   </section>
   <section>
    <span className="ci-token-summary" role="group" aria-label="Token 用量">
     {summaryMetrics.map(({label,key,count,cost},index)=><Fragment key={key}>
      {index>0&&<span aria-hidden="true"> ｜ </span>}
      <span title={`${label} · ${usageFieldDescriptions[key]} ${numeric(count)} Token · 预估金额 ${cost}`}>
       <span className="sr-only">{label} </span>{count==null?'—':summaryTokenCount.format(count)} ({cost})
      </span>
     </Fragment>)}
    </span>
    <span className="ci-cache-rate" title="筛选范围内缓存输入除以输入 Token；输入为零或数据缺失时未知" aria-label={`缓存率 ${cacheRateText??'未知'}`}>
     <span aria-hidden="true"/>缓存率 <strong>{cacheRateText??'—'}</strong>
    </span>
   </section>
  </div>
  <button className="ci-button ci-refresh-action" title="重新读取后台缓存，不触发采集" onClick={refresh} disabled={usage.isFetching||resets.isFetching||quotaQuery?.isFetching}><RefreshCw size={14}/>刷新缓存</button>
 </div>;
 return <div className="codex-insights">
   {header}
   {apiMode?<>{apiOverview}{pricing&&<p className="ci-observation">今日预估 Token 费用（{pricing.timezone==='Asia/Shanghai'||!pricing.timezone?'北京时间':pricing.timezone} {pricing.today.date}） <strong>{formatApiCost(pricing.today.amount,pricing.currency)}</strong>{pricing.today.partial&&' · 部分统计'}</p>}</>:<>
   {resets.data?.error&&<p className="ci-notice" role="status">{resets.data.error}</p>}
   {tab==='cards'&&tabs}
</>}
   {tab==='cards'?<section aria-label="重置卡" className="ci-section">
    <div className="ci-reset-actions">
     <h4>重置卡：{resets.isPending?'读取中…':cards?`${cards.availableCount} 张`:'未提供'}</h4>
     <button type="button" className="ci-button" onClick={redeem} disabled={redemption.isPending||!accountEmail||(!pendingAttempt&&!cards?.availableCount)}>
      {redemption.isPending?'重置并更新额度中…':pendingAttempt?'核对重置结果':'重置额度'}
     </button>
    </div>
    {redemption.isError&&<p className="ci-notice" role="alert">{redemption.error.message || '无法确认重置结果。可使用同一请求继续核对。'}</p>}
    {resetMessage&&<p className="ci-notice" role="status">{resetMessage}</p>}
    {resets.isError&&<p className="ci-notice" role="alert">重置卡读取失败，请刷新重试。</p>}
    {cards?.credits===null&&<p className="ci-muted">服务仅返回数量，未提供到期明细。</p>}
    {cards?.credits&&<TableFrame label="重置卡列表" className="ci-table-scroll" tableClassName="ci-table" header={<><th>卡片</th><th>状态</th><th>发放时间</th><th>到期时间</th></>}>{cards.credits.map((c,i)=><tr key={i}><td>重置卡 {i+1}</td><td><span className="ci-tag">{c.status==='available'?'可用':c.status||'未提供'}</span></td><td>{time(c.grantedAt)}</td><td>{time(c.expiresAt)}</td></tr>)}</TableFrame>}
    {cards?.credits&&cards.credits.length<cards.availableCount&&<p className="ci-muted">服务未返回全部卡片明细。</p>}
   </section>:<section aria-label="每日项目用量" className="ci-section">
    <div className="ci-toolbar">{!apiMode&&tabs}<label>统计维度 <select aria-label="统计维度" value={dimension} onChange={e=>{setDimension(e.target.value as Dimension);setPage(0);setExpansion({});}}>{Object.entries(dimensionLabels).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label><input aria-label="搜索项目或目录" placeholder="搜索项目名称或工作目录" value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}}/><label>日期 <input type="date" aria-label="开始日期" value={from} onChange={e=>{setFrom(e.target.value);setPage(0);}}/>—<input type="date" aria-label="结束日期" value={to} onChange={e=>{setTo(e.target.value);setPage(0);}}/></label><button className="ci-button" onClick={()=>{table.reset();setSearch('');setFrom('');setTo('');setPage(0);}}>清除全部</button><button className="ci-button" onClick={()=>setExpansion(Object.fromEntries(treeKeys(shown).map(key=>[key,true])))}>展开本页</button><button className="ci-button" onClick={()=>setExpansion(Object.fromEntries(treeKeys(groups).map(key=>[key,false])))}>收起全部</button>
    {canRebuild&&<>
      <button type="button" className="ci-button" disabled={rebuild.isPending||rebuildState?.state==='running'}
        onClick={()=>rebuild.mutate()}>重建用量</button>
      {(rebuild.isPending||rebuildState)&&<span role="status">{rebuild.isPending?'正在提交重建…':
        rebuildState?.state==='running'?'正在重建，继续显示已有报表':
        rebuildState?.state==='failed'?rebuildState.error:'用量重建完成'}</span>}
      {rebuild.error&&<span role="alert">{rebuild.error.message}</span>}
    </>}
    </div>
    <div className="ci-observation" title={[
      data?.error,
      data?.progress && `历史文件 ${numeric(data.progress.history_files)}；本轮读取 ${numeric(data.progress.bytes_read/1048576)} MB`,
      !apiMode && data?.quota_range?.start && data.quota_range.end && `额度采样 ${collectionTime(data.quota_range.start)} ～ ${collectionTime(data.quota_range.end)}`,
      !apiMode && data?.quota_range?.gaps && '部分额度时段未覆盖',
      !apiMode && incompletePricing && '部分请求缺少公开 USD 费率或 Token，无法计算金额',
      `每 5 分钟后台采集 · ${zoneLabel}`,
    ].filter(Boolean).join('\n')}>
      <span className={`ci-dot${data?.partial?' pending':''}`}/>
      <span>{usage.isError?'读取失败':usage.isPending?'读取中…':reportError?'报表生成失败':data?.report_pending?'等待后台生成报表':data?.initialized===false?'等待首次采集':data?.partial?'数据不完整':'已更新'}</span>
      <span className="ci-source" title={data?.storage?.path}>{data?.storage?<>{data.storage.kind==='csv'?'CSV 目录':'数据库'}：{data.storage.path}</>:'统计来源待确认'}</span>
      <span title="这份用量报表最近一次成功采集的完成时间；合并多个环境时采用最早检查点">用量报表采集：{data?.checked_at?collectionTime(data.checked_at):'尚未完成'}</span>
      {(reportRange.from||reportRange.to)&&<span className="ci-report-range" title={dimension==='week'?'日期选择扩展为完整自然周（周一至周日）':dimension==='month'?'日期选择扩展为完整自然月':'严格按所选起止日期统计，包含起止当天'}>统计范围：{usageRangeLabel(reportRange)}</span>}
    </div>
    {rows.some(row=>!row.models?.length)&&<p className="ci-notice" role="status">部分项目的模型明细未返回，请刷新；若仍未恢复，请检查后台服务版本。</p>}
    <TableFrame label="用量统计" className="ci-table-scroll ci-usage-table-scroll" tableClassName={`ci-table ci-usage-table${apiMode?' ci-usage-table-api':''}`} columns={usageColumns} header={<TableHeaders model={displayTable}/> }>
     {!groups.length&&<TableStateRow columnCount={displayTable.columns.length}>{usage.isPending?'正在读取缓存…':usage.isError?<span role="alert">读取用量报表失败。<button className="ci-button ml-2" onClick={refresh}>重试</button></span>:reportError??(data?.report_pending?'后台报表生成后自动显示':'所选范围暂无用量记录')}</TableStateRow>}
     {shown.map((node,index)=><Group key={node.key} node={node} amountTotal={byPeriod?amountTotals.get(node.key)??null:rangeTotal} depth={0} apiMode={apiMode} currency={pricing?.currency} defaultOpen={currentPage===0&&index===0} expansion={expansion} setExpansion={setExpansion}/>)}
    </TableFrame>
    <div className="ci-pagination"><span>{groups.length} 个{byPeriod?periodName:dimensionLabels[dimension]} · {new Set(rows.map(row=>JSON.stringify([row.date,row.cwd]))).size} 条日期｜项目记录</span><button className="ci-button" disabled={currentPage===0} onClick={()=>setPage(currentPage-1)}>上一页</button><span>{currentPage+1} ｜ {pages}</span><button className="ci-button" disabled={currentPage+1>=pages} onClick={()=>setPage(currentPage+1)}>下一页</button></div>
    {apiMode?<p className="ci-footnote">日期按本地时间，周从周一开始；周、月扩展为完整自然周期，总量严格按所选日期统计。余额与实际扣费来自上游；Token 来自本地历史。</p>:<p className="ci-footnote">金额按 {data?.usd_rate_date||'当前'} 官方模型 API 费率、逐请求上下文档位及 Token 用量估算为 USD 等值；这是用量参考，不是实际账单。Codex Credits 另行统计；带 * 表示部分请求缺少官方费率或逐请求明细，无法完整估算时显示 —。占比以实际统计范围内{byPeriod?`对应${periodName}`:'全部范围'}全部项目及模型的预估金额为分母，搜索与字段筛选不改变分母。<a href="https://learn.chatgpt.com/docs/pricing" target="_blank" rel="noreferrer">费率依据</a></p>}
   </section>}
 </div>;
}
function UsageCostCell({row}:{row:Metrics}){return <td className="ci-usage-cost" data-field-description={usageFieldDescriptions.cost} title={partialMoney(row)?'部分请求无法估价，额度按已知金额分摊。括号内为同期每百分点的参考金额。':usageFieldDescriptions.cost}>{usageCostText(row)}</td>;}
const formatApiCost=(amount:number|null|undefined,currency:string)=>amount==null?'未提供':`${currency==='USD'||currency==='CNY'?'':`${currency} `}${amount.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})}`;
function tokenMetrics(row:Metrics,apiMode:boolean,currency?:string){
 const tokens=row.tokens,unit=apiMode?currency:'USD',breakdown=apiMode?row.api_cost?.breakdown:row.usd_breakdown;
 const coverage=apiMode?row.api_cost?.coverage:row.usd_coverage,totalCost=apiMode?row.api_cost?.amount:row.estimated_usd;
 const part=(key:string,count:number|null|undefined,amount:number|null|undefined)=>({key,count,cost:formatEstimatedTokenCost(amount,unit??'USD',!!coverage&&coverage.covered<coverage.total)});
 const input=tokens.input_tokens,cache=tokens.cached_input_tokens;
 return [part('input',input,breakdown?breakdown.input+breakdown.cache:null),part('cached',cache,breakdown?.cache),
  part('uncached',input!=null&&cache!=null&&cache<=input?input-cache:null,breakdown?.input),
  part('reasoning',tokens.reasoning_output_tokens,breakdown?.reasoning),part('output',tokens.output_tokens,breakdown?.output),
  part('total',tokens.total_tokens,totalCost)];
}
function MetricCells({row,amountTotal,apiMode,currency}:{row:Metrics;amountTotal:number|null;apiMode:boolean;currency?:string}){
 const unit=apiMode?currency:'USD',amount=apiMode?row.api_cost?.amount??null:row.estimated_usd??null;
 const {input_tokens:input,cached_input_tokens:cached}=row.tokens;
 const metrics=tokenMetrics(row,apiMode,currency);
 const cell=({key,count,cost}:ReturnType<typeof tokenMetrics>[number])=><td key={key} data-field-description={usageFieldDescriptions[key]} title={count==null?undefined:`${count.toLocaleString()} Token`}>{count==null?'':compact(count)}<span className="ci-token-cost" title={unit?`预估耗费 (${unit})`:'预估耗费未知：缺少可核验费率或必需 Token 数据'}> ({cost})</span></td>;
 return <>{metrics.slice(0,3).map(cell)}<td data-field-description={usageFieldDescriptions.hit}>{input!=null&&cached!=null&&cached<=input&&input>0?`${(cached/input*100).toFixed(1)}%`:''}</td>{metrics.slice(3).map(cell)}{!apiMode&&<><UsageCostCell row={row}/><td data-field-description={usageFieldDescriptions.share}>{amountTotal&&amount!==null?`${(amount/amountTotal*100).toFixed(1)}%`:''}</td></>}</>;
}
function Group({node,amountTotal,depth,apiMode,currency,defaultOpen=false,expansion,setExpansion}:{node:UsageGroup;amountTotal:number|null;depth:number;apiMode:boolean;currency?:string;defaultOpen?:boolean;expansion:Record<string,boolean>;setExpansion:React.Dispatch<React.SetStateAction<Record<string,boolean>>>}){
 const open=expansion[node.key]??defaultOpen,childKind=node.children[0]?.kind;
 const count=node.missingModels&&childKind==='model'?'模型明细不可用':node.children.length?`${node.children.length} ${childKind==='project'?'项目':childKind==='model'?'模型':'日期'}`:'';
 return <><tr className={depth===0?'ci-day':node.kind==='model'?'ci-model':'ci-project'}><td data-field-description={usageFieldDescriptions.label}><div className="ci-group-label" style={{paddingLeft:depth*20}}>{node.children.length>0?<button className="ci-model-toggle" aria-label={`${open?'收起':'展开'} ${node.label}${node.kind==='project'&&childKind==='model'?' 模型':''}`} aria-expanded={open} onClick={()=>setExpansion(p=>({...p,[node.key]:!open}))}><ChevronRight size={13} style={{transform:open?'rotate(90deg)':undefined}}/></button>:<span className="ci-model-toggle-spacer" aria-hidden="true"/>}{node.kind==='project'?<Folder size={14}/>:node.kind==='model'?<Cpu size={14}/>:null}<span className="ci-group-title" title={node.title||node.label}>{node.label}</span>{count&&<span className="ci-count">{count}</span>}</div></td><td data-field-description={usageFieldDescriptions.cwd} className="ci-directory-cell" title={node.kind==='project'?node.detail:undefined}>{node.kind==='project'?node.detail||'':null}</td><MetricCells row={node.metrics} amountTotal={amountTotal} apiMode={apiMode} currency={currency}/></tr>{open&&node.children.map(child=><Group key={child.key} node={child} amountTotal={amountTotal} depth={depth+1} apiMode={apiMode} currency={currency} expansion={expansion} setExpansion={setExpansion}/>)}</>;
}

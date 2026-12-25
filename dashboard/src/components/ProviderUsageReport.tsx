import {useEffect,useMemo,useState,type ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import {ChevronRight,Folder,Cpu} from 'lucide-react';
import {fetchJSON} from '../lib/api';
import './CodexAccountInsights.css';
import {UsageAnalysis} from './UsageAnalysis';
import {TableFrame,TableStateRow,TableHeaders,TableDetailRow} from './table/DataTable';
import {TablePagination,tablePageCount,tablePageRows,useTablePagination,type TablePageSize} from './table/TablePagination';
import {aggregateMetrics,dimensionLabels,type ApiCost,type Metrics,type UsageRow as Row,type Dimension,type UsageGroup} from './codex-usage-groups';
import {useUsageTable,usageFieldDescriptions} from './use-usage-table';
import {usageDateRange,usageRangeLabel} from './usage-date-range';
import {allocateUsagePeriods} from './usage-period-allocation';
import {formatEstimatedTokenCost} from './estimated-token-cost';
import {ProviderDiagnostics, type ProviderPage} from './ProviderDiagnostics';
export type UsageRebuild={state:'running'|'completed'|'failed';error?:string};
const issueLabels:Record<string,string>={
  invalid_counters:'原始计数不一致',delta_mismatch:'累计变化与本次用量不符',parse:'解析失败',
  legacy:'旧版未分类',lineage:'继承基线不可用',unknown_fork:'分支起点未知',total_missing:'缺少总量',
  oversize:'记录超限',symlink:'跳过符号链接',primary_fields:'缺少请求字段',changed_no_usage:'缺少用量明细',
};
export type Usage={storage?:{kind:'csv'|'database';path:string};quota_hours?:Array<{hour:string;quota:number}>;quota_range?:{start:string|null;end:string|null;gaps?:number};timezone_pending?:string|null;unassigned?:{tokens:Record<string,number|null>;requests:number;estimated_credits:number|null;estimated_usd?:number|null}|null;initialized?:boolean;report_pending?:boolean;checked_at:string|null;partial:boolean;error:string|null;rows:Row[];timezone:string;credit_rate_date?:string;usd_rate_date?:string;progress?:{carried_errors?:number;issues?:Record<string,number>;history?:{verified_at:string;first_day:string|null;last_day:string|null;partial:boolean}|null;history_state?:string;history_error?:string|null;collection_error?:string|null;pages?:number;errors?:number;history_files?:number;files_selected?:number;mode?:string;day?:string;files_total:number;files_complete:number;bytes_total:number;bytes_read:number}|null};
export const numeric=(n:number|null|undefined)=>n==null?'—':n.toLocaleString(undefined,{maximumFractionDigits:2});
const compact=(n:number|null)=>n===null?'—':new Intl.NumberFormat('en-US',{notation:'compact',maximumFractionDigits:1}).format(n);
const quotaNumber=(n:number|null)=>n===null?'':n.toLocaleString(undefined,{maximumFractionDigits:4});
const sum=(rows:Metrics[],field:string):number|null=>!rows.length||rows.some(r=>r.tokens[field]==null)?null:rows.reduce((s,r)=>s+r.tokens[field]!,0);
const estimatedMoney=(rows:Metrics[])=>{const known=rows.filter(r=>r.estimated_usd!=null);return known.length?known.reduce((s,r)=>s+r.estimated_usd!,0):null;};
const partialMoney=(row:Metrics)=>row.estimated_usd==null||row.usd_coverage&&row.usd_coverage.covered<row.usd_coverage.total;
const treeKeys=(nodes:readonly UsageGroup[]):string[]=>nodes.flatMap(n=>[n.key,...treeKeys(n.children)]);

function usageCostText(row:Metrics){
 const amount=row.estimated_usd??null,quota=row.actual_quota??null;
 if(amount===null&&quota===null)return '';
 const ratio=row.usd_per_quota_point??(amount!==null&&quota!==null&&quota>0?amount/quota:null);
 return `${amount===null?'—':formatApiCost(amount,'USD')+(partialMoney(row)?' *':'')} | ${quota===null?'—':quotaNumber(quota)} (${ratio!==null&&Number.isFinite(ratio)?numeric(ratio):'—'})`;
}

async function readProviderReport<T extends {usage: Partial<ProviderPage>}>(root:string, size:TablePageSize, page:number, version:string, signal:AbortSignal) {
 const limit=size==='all'?100:size;
 const read=(index:number,snapshot:string)=>fetchJSON<T>(root+'&'+new URLSearchParams({
   limit:String(limit),...(index?{page:String(index)}:{}),...(snapshot?{version:snapshot}:{}),
 }),{signal});
 const first=await read(page,version);
 const {total,groups,version:snapshot}=first.usage;
 if(size!=='all'||!groups||total==null||!snapshot||version&&version!==snapshot||groups.length>=total)return first;
 const rows=[...groups];
 for(let index=1;rows.length<total;index++){
   signal.throwIfAborted();
   const next:Partial<ProviderPage>=(await read(index,snapshot)).usage;
   if(next.version!==snapshot||next.page!==index||!next.groups?.length)throw Error('用量报表已更新，请重试');
   rows.push(...next.groups);
 }
 return {...first,usage:{...first.usage,groups:rows}};
}

type UsageResponse={
 usage:Usage&Partial<ProviderPage>;
 rebuild?:UsageRebuild;
 sources?:Array<{environment:string;history:string[];cache:string}>;
};

export function useProviderUsage(queryKey:string[], path:string, apiMode:boolean, {numericOnly=false,live=false,analysis=false}={}) {
 const [expansion,setExpansion]=useState<Record<string,boolean>>({});
 const [tableDimension,setDimension]=useState<Dimension>('day');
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
 const pagination=useTablePagination(undefined,{resetKey:live?root:''});
 const {page,pageSize,setPage}=pagination;
 const url=path+(hourly?'?granularity=hour':'');
 const usage=useQuery({
  queryKey:[...queryKey,live?[root,page,pageSize,page?version:'']:url],
  queryFn:({signal})=>{
   const bounded=AbortSignal.any([signal,AbortSignal.timeout(20_000)]);
   return live?readProviderReport<UsageResponse>(root,pageSize,page,page?version:'',bounded)
     :fetchJSON<UsageResponse>(url,{signal:bounded});
  },
  retry:false,
  staleTime:query=>query.state.data?.rebuild?.state==='running'||query.state.data?.usage.report_pending!==undefined?0:300_000,
  refetchInterval:query=>query.state.data?.rebuild?.state==='running'||query.state.data?.usage.report_pending!==undefined?5000:300_000,
 });
 const data=usage.isError && live ? undefined : usage.data?.usage;
 useEffect(()=>{
   if(live&&data?.version&&data.page!==undefined&&data.page!==page){setPage(data.page);setExpansion({});}
 },[live,data,page]);
 const reportError=data?.report_pending===false?data.error:null;
 const pricing=(data as (Usage&{api_pricing?:{currency:string;timezone?:string;today:ApiCost&{date:string;partial:boolean}}})|undefined)?.api_pricing;
 const currency=numericOnly?'':pricing?.currency;
 const timezone=data?.timezone||Intl.DateTimeFormat().resolvedOptions().timeZone;
 const collectionTime=(value:string)=>new Intl.DateTimeFormat('zh-CN',{timeZone:timezone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date(value));
 const zoneLabel=data?.timezone_pending?`原缓存 ${timezone} · 本地日期重建中`:`本地时间（${timezone}）`;
 const reportRange=useMemo(()=>data?.range??usageDateRange(from,to,dimension,[...(data?.rows||[]).map(row=>row.date),...(data?.quota_hours||[]).map(sample=>sample.hour.slice(0,10))]),[data,from,to,dimension]);
 const datedRows=useMemo(()=>(data?.rows||[]).filter(r=>(!reportRange.from||r.date>=reportRange.from)&&(!reportRange.to||r.date<=reportRange.to)),[data,reportRange]);
 const filteredRows=useMemo(()=>{const dated=datedRows;const hours=(data?.quota_hours||[]).filter(h=>(!reportRange.from||h.hour.slice(0,10)>=reportRange.from)&&(!reportRange.to||h.hour.slice(0,10)<=reportRange.to));const allocated=!apiMode&&(data?.quota_hours||dimension==='total')?allocateUsagePeriods(dated,hours,dimension):dated;return allocated.filter(r=>!search||`${r.cwd} ${r.project_name||''}`.toLowerCase().includes(search.toLowerCase()));},[data,datedRows,reportRange,search,apiMode,dimension]);
 const local=useUsageTable(filteredRows,dimension,datedRows,reportRange,!analysis);
 const {rows,amountTotals}=local;
 const model=live?remote.table:local.table;
 const table={...model,
   toggleSort(key:string){setPage(0);model.toggleSort(key);},
   setFilter(...args:Parameters<typeof model.setFilter>){setPage(0);model.setFilter(...args);},
 };
 const remoteGroups=live&&data?.groups!==undefined;
 const groups=data?.groups??local.groups;
 const count=data?.total??groups.length;
 const pages=tablePageCount(count,pageSize)!;
 const currentPage=data?.page??Math.min(page,pages-1);
 const shown=remoteGroups?groups:tablePageRows(groups,{page:currentPage,pageSize});
 const children=remoteGroups&&data?.version?{root,version:data.version,queryKey,refresh:()=>void usage.refetch()}:undefined;
 const footerPagination={
   ...pagination,page:usage.isPending ? page : currentPage,pages:usage.isPending ? undefined : pages,total:data ? count : undefined,
   setPage(next:number){setVersion(data?.version??'');setPage(next);setExpansion({});},
   setPageSize(size:TablePageSize){pagination.setPageSize(size);setExpansion({});},
 };
 const input=sum(rows,'input_tokens'),cached=sum(rows,'cached_input_tokens'),cacheRate=input!==null&&input>0&&cached!==null&&cached<=input?cached/input*100:null;
 const incompletePricing=!!data?.rows.some(row=>row.models?.length?row.models.some(model=>model.estimated_usd==null||!!model.usd_coverage&&model.usd_coverage.covered<model.usd_coverage.total):row.estimated_usd==null||!!row.usd_coverage&&row.usd_coverage.covered<row.usd_coverage.total);
 const summaryMetrics=useMemo(()=>{
  const metrics=tokenMetrics(aggregateMetrics(rows),apiMode,currency);
  return [5,0,1,3,4].map((index,i)=>({...metrics[index],label:['总量','输入','缓存','推理','输出'][i]}));
 },[rows,apiMode,currency]);
 const rangeTotal=estimatedMoney(datedRows),byPeriod=['hour','day','week','month','total'].includes(dimension);
 const displayTable=apiMode?{...table,columns:table.columns.filter(column=>!['cost','share'].includes(column.key))}:table;
 const periodName=dimension==='total'?'范围':dimension==='hour'?'小时':dimension==='day'?'日期':dimension==='week'?'周期':'月份';
 const usageColumns=<colgroup>{displayTable.columns.map(({key})=><col key={key} className={`ci-usage-col-${key}`}/>)}</colgroup>;
 const estimate = pricing ? <span title={`今日预估 Token 费用（${pricing.timezone==='Asia/Shanghai'||!pricing.timezone?'北京时间':pricing.timezone} ${pricing.today.date}）`}>
   {live&&!pricing.today.coverage.total?(data?.initialized?'今日无请求':'待采集'):live&&pricing.today.amount==null?'缺少估价':formatApiCost(pricing.today.amount,currency??'')}{pricing.today.partial&&pricing.today.amount!=null&&' · 部分统计'}
 </span> : usage.isPending ? '读取中…' : '未提供';
 function tableContent({tabs,actions,refresh=usage.refetch}: {
  tabs?:ReactNode; actions?:ReactNode; refresh?:()=>void;
 } = {}) {
  function recent(days:number) {
   const end=usageDateRange('','','day',(data?.rows??[]).map(row=>row.date)).to;
   if(!end)return;
   const start=new Date(end+'T00:00:00Z');
   start.setUTCDate(start.getUTCDate()-days+1);
   setFrom(start.toISOString().slice(0,10));setTo(end);setPage(0);
  }
  const empty=usage.isPending?'正在读取缓存…':usage.isError?<span role="alert">读取用量报表失败。<button className="ci-button ml-2" onClick={()=>refresh()}>重试</button></span>:reportError??(data?.report_pending?'后台报表生成后自动显示':'所选范围暂无用量记录');
  return <section aria-label={analysis?'用量分析':'每日项目用量'} className="ci-section">
    <div className="ci-toolbar">{!apiMode&&tabs}
     {analysis?<div className="ci-interval">
      {(['day','hour'] as const).map(key=><button key={key} aria-pressed={chartInterval===key} onClick={()=>setChartInterval(key)}>按{dimensionLabels[key]}</button>)}
     </div>:<label>统计维度 <select aria-label="统计维度" value={dimension} onChange={e=>{setDimension(e.target.value as Dimension);setPage(0);setExpansion({});}}>{Object.entries(dimensionLabels).map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>}
     <input aria-label="搜索项目或目录" placeholder="搜索项目名称或工作目录" value={search} onChange={e=>{setSearch(e.target.value);setPage(0);}}/>
     {analysis&&[7,30].map(days=><button key={days} className="ci-button" disabled={!data?.rows.length} title="截至报表最后有记录的日期" onClick={()=>recent(days)}>近 {days} 天</button>)}
     <label>日期 <input type="date" aria-label="开始日期" value={from} onChange={e=>{setFrom(e.target.value);setPage(0);}}/>—<input type="date" aria-label="结束日期" value={to} onChange={e=>{setTo(e.target.value);setPage(0);}}/></label>
     <button className="ci-button" onClick={()=>{table.reset();setSearch('');setFrom('');setTo('');setPage(0);}}>清除全部</button>
     {!analysis&&<><button className="ci-button" onClick={()=>setExpansion(Object.fromEntries(treeKeys(shown).map(key=>[key,true])))}>展开本页</button><button className="ci-button" onClick={()=>setExpansion(Object.fromEntries(treeKeys(groups).map(key=>[key,false])))}>收起全部</button>
      {actions}</>}
    </div>
    {live&&data?.sources&&data.summary?<ProviderDiagnostics data={data as Usage&ProviderPage} time={collectionTime}/>:<details className="ci-report-status">
     <summary>
      <span className={`ci-dot${data?.partial?' pending':''}`}/>
      <span>{usage.isError?'读取失败':usage.isPending?'读取中…':reportError?'报表生成失败':data?.report_pending?'等待后台生成报表':data?.initialized===false?'等待首次采集':data?.partial?'数据不完整':'已更新'}</span>
      {(reportRange.from||reportRange.to)&&<span className="ci-report-range" title={dimension==='week'?'日期选择扩展为完整自然周（周一至周日）':dimension==='month'?'日期选择扩展为完整自然月':'严格按所选起止日期统计，包含起止当天'}>统计范围：{usageRangeLabel(reportRange)}</span>}
      <span className="ci-status-toggle">采集详情<ChevronRight size={12} aria-hidden="true"/></span>
     </summary>
     <div>
      {live ? <span>报表读取：{data?.checked_at?collectionTime(data.checked_at):'尚未完成'}</span> : <span title="这份用量报表最近一次成功采集的完成时间；合并多个环境时采用最早检查点">用量报表采集：{data?.checked_at?collectionTime(data.checked_at):'尚未完成'}</span>}
      <span>{zoneLabel}</span>
      {data?.progress?.history_state && <span>
        {data.progress.collection_error
          ?data.progress.errors && data.progress.errors===data.progress.carried_errors && data.progress.collection_error==='部分记录不可读取或缺少统计字段'
            ?'已采集，含历史异常':'采集异常'
          :'已采集'} · 历史{({blocked:'校验受阻',retained:'部分可核对，已保留旧账',pending:'待校验',ready_partial:'部分核对',ready:'已核对'} as Record<string,string>)[data.progress.history_state]??'待校验'}
      </span>}
      {data?.progress?.issues&&<span>{Object.entries(data.progress.issues).filter(([,count])=>count>0)
       .map(([key,count])=>`${issueLabels[key]??'其他异常'} ${count}`).join(' · ')}</span>}
      {!apiMode&&data?.quota_range?.start&&data.quota_range.end&&<span>额度采样 {collectionTime(data.quota_range.start)} ～ {collectionTime(data.quota_range.end)}</span>}
      {!apiMode&&!!data?.quota_range?.gaps&&<span>部分额度时段未覆盖</span>}
      {!apiMode&&incompletePricing&&<span>部分请求无法估价</span>}
     </div>
    </details>}
    {rows.some(row=>!row.models?.length)&&<p className="ci-notice" role="status">部分项目的模型明细未返回，请刷新；若仍未恢复，请检查后台服务版本。</p>}
    {analysis?<>
      {Object.keys(table.filters).length>0&&<p className="ci-muted">已应用明细表列筛选</p>}
      <UsageAnalysis rows={rows} hourly={hourly} timezone={timezone} gaps={data?.quota_range?.gaps} partial={data?.partial} empty={empty}/>
    </>:<>
    <TableFrame label="用量统计" className="ci-table-scroll ci-usage-table-scroll" tableClassName={`ci-table ci-usage-table${apiMode?' ci-usage-table-api':''}`} columns={usageColumns} header={<TableHeaders model={displayTable}/>} pagination={false}
      footer={<div className="ci-pagination"><span>{live?`${numeric(data?.summary?.tokens.total_tokens)} Token`:`${new Set(rows.map(row=>JSON.stringify([row.date,row.cwd]))).size} 条日期｜项目记录`}</span>
        <TablePagination label="用量统计" pagination={footerPagination}/>
      </div>}>
     {!groups.length&&<TableStateRow columnCount={displayTable.columns.length}>{empty}</TableStateRow>}
     {shown.map((node,index)=><Group key={node.key} remote={children} node={node} amountTotal={byPeriod?amountTotals.get(node.key)??null:rangeTotal} depth={0} apiMode={apiMode} currency={currency} defaultOpen={!remoteGroups&&currentPage===0&&index===0} expansion={expansion} setExpansion={setExpansion}/>)}
    </TableFrame>
    {apiMode?<p className="ci-footnote">日期按本地时间，周从周一开始；周、月扩展为完整自然周期，总量严格按所选日期统计。余额与实际扣费来自上游；Token 来自本地历史。</p>:<p className="ci-footnote">金额按 {data?.usd_rate_date||'当前'} 官方模型 API 费率、逐请求上下文档位及 Token 用量估算为 USD 等值；这是用量参考，不是实际账单。Codex Credits 另行统计；带 * 表示部分请求缺少官方费率或逐请求明细，无法完整估算时显示 —。占比以实际统计范围内{byPeriod?`对应${periodName}`:'全部范围'}全部项目及模型的预估金额为分母，搜索与字段筛选不改变分母。<a href="https://learn.chatgpt.com/docs/pricing" target="_blank" rel="noreferrer">费率依据</a></p>}
    </>}
   </section>;
 }
 return {usage,cacheRate,summaryMetrics,estimate,tableContent};
}
function UsageCostCell({row}:{row:Metrics}){return <td className="ci-usage-cost" data-field-description={usageFieldDescriptions.cost} title={partialMoney(row)?'部分请求无法估价，额度按已知金额分摊。括号内为同期每百分点的参考金额。':usageFieldDescriptions.cost}>{usageCostText(row)}</td>;}
const formatApiCost=(amount:number|null|undefined,currency:string)=>amount==null?'未提供':`${!currency||currency==='USD'||currency==='CNY'?'':`${currency} `}${amount.toLocaleString(undefined,{minimumFractionDigits:2,maximumFractionDigits:2})}`;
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
 const costTitle=unit===''?'预估耗费':unit?`预估耗费 (${unit})`:'预估耗费未知：缺少可核验费率或必需 Token 数据';
 const cell=({key,count,cost}:ReturnType<typeof tokenMetrics>[number])=><td key={key} data-field-description={usageFieldDescriptions[key]} title={count==null?undefined:`${count.toLocaleString()} Token`}>{count==null?'':compact(count)}<span className="ci-token-cost" title={costTitle}> ({cost})</span></td>;
 return <>{metrics.slice(0,3).map(cell)}<td data-field-description={usageFieldDescriptions.hit}>{input!=null&&cached!=null&&cached<=input&&input>0?`${(cached/input*100).toFixed(1)}%`:''}</td>{metrics.slice(3).map(cell)}{!apiMode&&<><UsageCostCell row={row}/><td data-field-description={usageFieldDescriptions.share}>{amountTotal&&amount!==null?`${(amount/amountTotal*100).toFixed(1)}%`:''}</td></>}</>;
}
type Remote={root:string;version:string;queryKey:string[];refresh:()=>void};
type GroupProps={node:UsageGroup;remote?:Remote;amountTotal:number|null;depth:number;apiMode:boolean;currency?:string;defaultOpen?:boolean;expansion:Record<string,boolean>;setExpansion:React.Dispatch<React.SetStateAction<Record<string,boolean>>>};
function ChildPage(props:GroupProps&{remote:Remote}){
 const {remote,node}=props;
 const pagination=useTablePagination();
 const {page,pageSize}=pagination;
 const root=remote.root+'&'+new URLSearchParams({parent:node.key});
 const result=useQuery({
   queryKey:[...remote.queryKey,root,remote.version,page,pageSize],
   queryFn:({signal})=>readProviderReport<{usage:ProviderPage}>(root,pageSize,page,remote.version,signal),retry:false,staleTime:300_000,
 });
 const data=result.data?.usage;
 const obsolete=data&&data.version!==remote.version;
 useEffect(()=>{if(obsolete)remote.refresh();},[obsolete]);
 const columnCount=props.apiMode?9:11;
 return <>
   {result.isError?<TableStateRow columnCount={columnCount} error onRetry={()=>void result.refetch()}>明细读取失败</TableStateRow>
    : !data||obsolete?<TableStateRow columnCount={columnCount} loading>读取明细中…</TableStateRow>
    : data.groups.map(child=><Group {...props} node={child} depth={props.depth+1} defaultOpen={false} key={child.key}/>)}
   {!obsolete&&data?.total!==0&&<TableDetailRow columnCount={columnCount}>
     <TablePagination label={node.label+'明细'} pagination={{...pagination,page:data?.page??page,total:data?.total,pages:tablePageCount(data?.total,pageSize)}}/>
   </TableDetailRow>}
 </>;
}
function Group(props:GroupProps){
 const {node,amountTotal,depth,apiMode,currency,defaultOpen=false,expansion,setExpansion,remote}=props;
 const open=expansion[node.key]??defaultOpen,childKind=node.childKind??node.children[0]?.kind;
 const size=node.childCount??node.children.length;
 const count=node.missingModels&&childKind==='model'?'模型明细不可用':size?`${size} ${childKind==='project'?'项目':childKind==='model'?'模型':'日期'}`:'';
 return <><tr className={depth===0?'ci-day':node.kind==='model'?'ci-model':'ci-project'}>
   <td data-field-description={usageFieldDescriptions.label}><div className="ci-group-label" style={{paddingLeft:depth*20}}>
    {size>0?<button className="ci-model-toggle" aria-label={`${open?'收起':'展开'} ${node.label}${node.kind==='project'&&childKind==='model'?' 模型':''}`} aria-expanded={open} onClick={()=>setExpansion(p=>({...p,[node.key]:!open}))}><ChevronRight size={13} style={{transform:open?'rotate(90deg)':undefined}}/></button>:<span className="ci-model-toggle-spacer" aria-hidden="true"/>}
    {node.kind==='project'?<Folder size={14}/>:node.kind==='model'?<Cpu size={14}/>:null}<span className="ci-group-title" title={node.title||node.label}>{node.label}</span>{count&&<span className="ci-count">{count}</span>}
   </div></td><td data-field-description={usageFieldDescriptions.cwd} className="ci-directory-cell" title={node.kind==='project'?node.detail:undefined}>{node.kind==='project'?node.detail||'':null}</td>
   <MetricCells row={node.metrics} amountTotal={amountTotal} apiMode={apiMode} currency={currency}/></tr>
   {open&&size>0&&(remote?<ChildPage {...props} remote={remote} key={remote.root+remote.version}/>:node.children.map(child=><Group {...props} key={child.key} node={child} defaultOpen={false} depth={depth+1}/>))}</>;
}

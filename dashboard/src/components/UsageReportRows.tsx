import {useEffect,useEffectEvent,useMemo,useState,type ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import {rankingOrder,type RankingDimension,type AccountRankingRow} from '../../../server/src/shared/account-metrics';
import {ChevronRight,Folder,Cpu,Bot,UserRound} from 'lucide-react';
import {Dialog} from './Dialog';
import {cacheHitColor} from '../lib/session-metadata';
import {TableStateRow,TableDetailRow} from './table/DataTable';
import {TablePagination,tablePageCount,useTablePagination} from './table/TablePagination';
import {groupUsage,type UsageRow as Row,type Metrics,type UsageGroup} from './codex-usage-groups';
import type {ProviderPage} from './ProviderDiagnostics';
import {sortGroups,usageFieldDescriptions} from './use-usage-table';
import {formatApiCost,numeric,readAccountPages,readProviderReport,tokenMetrics,treeKeys} from './usage-report-data';

const compact=new Intl.NumberFormat('en-US',{notation:'compact',maximumFractionDigits:1});
const quotaFormatter=new Intl.NumberFormat(undefined,{maximumFractionDigits:4});
const countFormatter=new Intl.NumberFormat();
const quotaNumber=(n:number|null)=>n===null?'':quotaFormatter.format(n);
const partialMoney=(row:Metrics)=>row.estimated_usd==null||row.usd_coverage&&row.usd_coverage.covered<row.usd_coverage.total;

export function ReportDetails({title,children}:{title:string;children:ReactNode}) {
 const [open,setOpen]=useState(false);
 return <>
  <button type="button" className="ci-status-toggle" aria-haspopup="dialog" onClick={()=>setOpen(true)}>
   {title}<ChevronRight size={12} aria-hidden="true"/>
  </button>
  {open&&<Dialog title={title} appearance="manager" onClose={()=>setOpen(false)}>
   <div className="ci-report-details">{children}</div>
  </Dialog>}
 </>;
}

function UsageCostCell({row}:{row:Metrics}){
 const amount=row.estimated_usd??null,quota=row.actual_quota??null;
 const ratio=row.usd_per_quota_point??(amount!==null&&quota!==null&&quota>0?amount/quota:null);
 return <td className="ci-usage-cost" data-field-description={usageFieldDescriptions.cost}
  title={row.usd_references?.map(r=>(r.reason==='spark'?'Spark':'缺少模型名')+' 参考 '+r.model+' · '+r.requests+' 笔').join('，')||(partialMoney(row)?'部分请求无法估价，额度按已知金额分摊。括号内为同期每百分点的参考金额。':usageFieldDescriptions.cost)}>
  {(amount!==null||quota!==null)&&<div>
   {amount===null?'—':<strong>{formatApiCost(amount,'USD')}{row.usd_references?.length?' 估':''}{partialMoney(row)&&' *'}</strong>}
   <span> | </span><span>{quota===null?'—':quotaNumber(quota)}</span>
   <span> ({ratio!==null&&Number.isFinite(ratio)?numeric(ratio):'—'})</span>
  </div>}
 </td>;
}

function MetricCells({node,fields,amountTotal,apiMode,currency}:GroupProps){
 const row=node.metrics;
 const unit=apiMode?currency:'USD',amount=apiMode?row.api_cost?.amount??null:row.estimated_usd??null;
 const {input_tokens:input,cached_input_tokens:cached}=row.tokens;
 const metrics=tokenMetrics(row,apiMode,currency);
 const costTitle=unit===''?'预估耗费':unit?`预估耗费 (${unit})`:'预估耗费未知：缺少可核验费率或必需 Token 数据';
 const hit=input!=null&&cached!=null&&cached<=input&&input>0?cached/input*100:null;
 const share=amountTotal&&amount!==null?amount/amountTotal*100:null;
 return fields.map(key=>{
  const description=usageFieldDescriptions[key];
  if (key==='cwd') return <td key={key} data-field-description={description} className="ci-directory-cell"
   title={node.kind==='project'||node.kind==='agent'?node.detail:undefined}>{node.kind==='project'||node.kind==='agent'?node.detail||'':null}</td>;
  if (key==='hit') return <td key={key} data-field-description={description} style={{color:cacheHitColor(hit)}}>
   {hit!==null&&hit.toFixed(1)+'%'}
  </td>;
  if (key==='cost') return <UsageCostCell key={key} row={row}/>;
  if (key==='share') return <td key={key} data-field-description={description}>
   {share!==null&&<div className="ci-spend-share" data-full={share===100}>
    <span aria-hidden="true"><i style={{width:share+'%'}}/></span>
    {share.toFixed(1)}%
   </div>}
  </td>;
  const {count,cost}=metrics.find(metric=>metric.key===key)!;
  return <td key={key} data-field-description={description} className={key==='total'?'ci-total':undefined}
   title={count==null?undefined:`${countFormatter.format(count)} Token`}>
   {count==null?'':compact.format(count)}<span className="ci-token-cost" title={costTitle}> ({cost})</span>
  </td>;
 });
}
type Remote={root:string;version:string;queryKey:string[];refresh:()=>void};
export type GroupProps={node:UsageGroup;periodDetails?:(parent:GroupProps)=>ReactNode;hideProjectCount?:boolean;fields:string[];remote?:Remote;amountTotal:number|null;depth:number;apiMode:boolean;currency?:string;defaultOpen?:boolean;expansion:Record<string,boolean>;setExpansion:React.Dispatch<React.SetStateAction<Record<string,boolean>>>};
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
 const refresh=useEffectEvent(()=>remote.refresh());
 useEffect(()=>{if(obsolete)refresh();},[obsolete]);
 const columnCount=props.fields.length+1;
 return <>
   {result.isError?<TableStateRow columnCount={columnCount} error onRetry={()=>void result.refetch()}>明细读取失败</TableStateRow>
    : !data||obsolete?<TableStateRow columnCount={columnCount} loading>读取明细中…</TableStateRow>
    : data.groups.map(child=><Group {...props} node={child} depth={props.depth+1} defaultOpen={false} key={child.key}/>)}
   {!obsolete&&data?.total!==0&&<TableDetailRow columnCount={columnCount}>
     <TablePagination label={node.label+'明细'} pagination={{...pagination,page:data?.page??page,total:data?.total,pages:tablePageCount(data?.total,pageSize)}}/>
   </TableDetailRow>}
 </>;
}
export function Group(props:GroupProps){
 const {node,depth,defaultOpen=false,expansion,setExpansion,remote}=props;
 const open=expansion[node.key]??defaultOpen,childKind=node.childKind??node.children[0]?.kind;
 const size=node.childCount??node.children.length;
 const count=depth===0&&props.hideProjectCount?'':node.missingModels&&childKind==='model'?'模型明细不可用':size?`${size} ${childKind==='project'?'项目':childKind==='agent'?'agent':childKind==='user'?'用户':childKind==='model'?'模型':'日期'}`:'';
 return <><tr className={depth===0?'ci-day':node.kind==='model'?'ci-model':'ci-project'}>
   <td data-field-description={usageFieldDescriptions.label}><div className="ci-group-label" data-kind={node.kind} style={{paddingLeft:depth*14}}>
    {size>0?<button className="ci-model-toggle" aria-label={`${open?'收起':'展开'} ${node.label}${node.kind==='project'&&childKind==='model'?' 模型':''}`} aria-expanded={open} onClick={()=>setExpansion(p=>({...p,[node.key]:!open}))}><ChevronRight size={13} style={{transform:open?'rotate(90deg)':undefined}}/></button>:<span className="ci-model-toggle-spacer" aria-hidden="true"/>}
    {node.kind==='user'?<UserRound size={14}/>:node.kind==='agent'?<Bot size={14}/>:node.kind==='project'?<Folder size={14}/>:node.kind==='model'?<Cpu size={14}/>:null}<span className="ci-group-title" title={node.title||node.label}>{node.label}</span>{count&&<span className="ci-count">{count}</span>}
   </div></td>
   <MetricCells {...props}/></tr>
   {open&&size>0&&(depth===0&&props.periodDetails?props.periodDetails(props):remote?<ChildPage {...props} remote={remote} key={remote.root+remote.version}/>:node.children.map(child=><Group {...props} key={child.key} node={child} defaultOpen={false} depth={depth+1}/>))}</>;
}

// Fetch only the opened date, sharing the same query for all of its hours.
export function PeriodDetails({parent,period,path,queryKey,hourly,snapshot,refresh,names,sort,expandAll}:{
 parent:GroupProps;period:Row;path:string;queryKey:string[];hourly:boolean;snapshot:string;refresh:()=>void;
 names:Map<string,string>;sort:Parameters<typeof sortGroups>[1];expandAll:boolean;
}){
 const query=new URLSearchParams({from:period.date,to:period.date});
 if(hourly)query.set('granularity','hour');
 const url=path+'?'+query;
 const result=useQuery({
   queryKey:[...queryKey,url,snapshot],staleTime:300_000,gcTime:60_000,retry:false,
   queryFn:({signal})=>readAccountPages(url,AbortSignal.any([signal,AbortSignal.timeout(20_000)])),
 });
 const usage=result.data?.usage;
 const obsolete=!!usage&&usage.report_generated_at!==snapshot;
 const reload=useEffectEvent(refresh);
 useEffect(()=>{if(obsolete)reload();},[obsolete]);
 const children=useMemo(()=>{
   if(!usage||obsolete)return [];
   const rows=usage.rows.filter(row=>!hourly||row.hour===period.hour).map(row=>{
     const agent=row.super_agent,name=agent&&names.get(agent.id);
     return agent&&name?{...row,super_agent:{...agent,name}}:row;
   });
   return sortGroups(groupUsage(rows,hourly?'hour':'day')[0]?.children??[],sort);
 },[usage,obsolete,names,hourly,period.hour,sort]);
 const columnCount=parent.fields.length+1;
 if(result.isError)return <TableStateRow columnCount={columnCount} error onRetry={()=>void result.refetch()}>读取项目明细失败</TableStateRow>;
 if(!usage||obsolete)return <TableStateRow columnCount={columnCount} loading>读取项目明细中…</TableStateRow>;
 const expansion=expandAll?{...Object.fromEntries(treeKeys(children).map(key=>[key,true])),...parent.expansion}:parent.expansion;
 return <>{children.map(child=><Group {...parent} key={child.key} node={child} depth={1} defaultOpen={expandAll}
  expansion={expansion}/>)}</>;
}


// Expand only the requested day. All three levels use the day's full USD
// denominator, even when the user opens just one project or one model.
export function RankingDetails({parent,order,date,path,queryKey,snapshot,refresh,sort,expandAll}:{
 parent:GroupProps;order:string;date:string;path:string;queryKey:string[];snapshot:string;refresh:()=>void;
 sort:Parameters<typeof sortGroups>[1];expandAll:boolean;
}){
 const [dimension,secondary]=order.split('-') as RankingDimension[];
 const url=path+'?'+new URLSearchParams({from:date,to:date,dimension,secondary});
 const result=useQuery({
   queryKey:[...queryKey,url,snapshot],staleTime:300_000,gcTime:60_000,retry:false,
   queryFn:({signal})=>readAccountPages<AccountRankingRow>(url,AbortSignal.any([signal,AbortSignal.timeout(20_000)])),
 });
 const usage=result.data?.usage;
 const obsolete=!!usage?.report_generated_at&&usage.report_generated_at!==snapshot;
 const reload=useEffectEvent(refresh);
 useEffect(()=>{if(obsolete)reload();},[obsolete]);
 const children=useMemo(()=>{
   if(!usage||obsolete||usage.dimension!==dimension)return [];
   const levels=rankingOrder(dimension,secondary);
   function groups(rows:AccountRankingRow[],prefix:string,depth:number):UsageGroup[]{
     return rows.map((row,index)=>{
       const key=JSON.stringify([prefix,row.name,row.cwd,index]);
       return {key,kind:levels[depth],label:row.name,detail:row.cwd,metrics:row,missingModels:false,
         children:row.children?groups(row.children,key,depth+1):[]};
     });
   }
   return sortGroups(groups(usage.rows,date+order,0),sort);
 },[usage,obsolete,dimension,secondary,sort,date,order]);
 const columnCount=parent.fields.length+1;
 if(result.isError||usage&&(!usage.report_generated_at||usage.dimension!==dimension))
   return <TableStateRow columnCount={columnCount} error onRetry={()=>void result.refetch()}>读取用量明细失败</TableStateRow>;
 if(!usage||obsolete)return <TableStateRow columnCount={columnCount} loading>读取用量明细中…</TableStateRow>;
 if(!children.length)return <TableStateRow columnCount={columnCount}>该日期暂无可归属的请求明细</TableStateRow>;
 const expansion=expandAll?{...Object.fromEntries(treeKeys(children).map(key=>[key,true])),...parent.expansion}:parent.expansion;
 return <>{children.map(child=><Group {...parent} key={child.key} node={child} depth={1} defaultOpen={expandAll} expansion={expansion}/>)}</>;
}

import {GroupedRows} from './table/GroupedRows';
import {groupRows} from './table/group-rows';
import {Dialog} from './Dialog';
import {TableActionButton} from './table/TableActions';
import {displayTimeZone,eventTimeMs} from '../lib/display-clock';
import {useState,type ReactNode} from 'react';
import {useMutation,useQuery,useQueryClient} from '@tanstack/react-query';
import {api,type AgentModelCatalog,type AgentModelPricing} from '../lib/api';
import {TableFrame,TableHeaders,TableActionsHeader,TableStateRow} from './table/DataTable';
import {formatUsageTokens} from './usage-report-data';
import {useTableModel} from './table/use-table-model';

type ModelRow=AgentModelCatalog['models'][number];
const queryKey=['agent-model-catalog'];
const localTime=new Intl.DateTimeFormat('sv-SE',{timeZone:displayTimeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
function updatedTime(row:ModelRow){
 const time=eventTimeMs(row.updated_at??'');
 return Number.isFinite(time)?localTime.format(time):null;
}
type RateKey='input'|'output'|'cached';

function amount(value:number,currency:string){
 if(currency==='USD')return '$'+value;
 if(currency==='CNY')return '¥'+value;
 return `${value} ${currency}`;
}

function inputRule(label:string|undefined){
 if(!label)return '';
 const chinese=label.match(/^([≤≥<>])\s*(\S+)\s+输入\s*Token$/i);
 if(chinese)return `输入 ${chinese[1]}${chinese[2]}`;
 const english=label.match(/^(?:for\s+)?prompts?\s+(up to|over|above|greater than|more than)\s+([\d,]+)\s+tokens?$/i);
 if(!english)return label;
 const threshold=Number(english[2].replaceAll(',',''));
 const count=threshold%1000===0?`${threshold/1000}K`:String(threshold);
 return `输入 ${english[1].toLowerCase()==='up to'?'≤':'>'}${count}`;
}

function priceLines(pricing:AgentModelPricing|undefined,key:RateKey,credits:ModelRow['reference_credits']){
 if(!pricing){
  const rate=credits?.[key];
  return rate==null?[]:[{amount:amount(rate,'Credits'),rule:''}];
 }
 if(pricing.peak&&pricing.off_peak){
  return [
   {value:pricing.peak[key],rule:'高峰'},
   {value:pricing.off_peak[key],rule:'空闲'},
  ].flatMap(({value,rule})=>value==null?[]:[{amount:amount(value,pricing.currency),rule}]);
 }
 return pricing.bands?.flatMap(band=>{
  const value=band.rates[key];
  return value==null?[]:[{amount:amount(value,pricing.currency),rule:inputRule(band.label)}];
 })??[];
}

const missing=<span aria-label="未提供" title="未提供">—</span>;
const rateColumns=[
 {key:'input',title:'未缓存输入'},
 {key:'output',title:'输出'},
 {key:'cached',title:'缓存命中'},
] as const;
const rateUnit='每百万 Token';
const columns=[
 {key:'vendor',title:'厂商',value:(row:ModelRow)=>row.vendor},
 {key:'model',title:'模型',value:(row:ModelRow)=>row.model},
 {key:'released',title:'发布日期',value:(row:ModelRow)=>row.release_date,kind:'date'},
 {key:'context',title:'上下文',value:(row:ModelRow)=>row.official_context_window??row.context_window,kind:'number'},
 ...rateColumns.map(({key,title})=>({
  key,title,description:`${title}费率（${rateUnit}）`,
  value:(row:ModelRow)=>priceLines(row.api_pricing,key,row.reference_credits).map(line=>[line.rule,line.amount].filter(Boolean).join(' ')).join(' · ')||null,
 })),
 {key:'updated',title:'更新时间',description:'该模型资料最近一次变更时间',kind:'date',value:(row:ModelRow)=>updatedTime(row)?.slice(0,10),
  compare:(a:ModelRow,b:ModelRow)=>Date.parse(a.updated_at!)-Date.parse(b.updated_at!)},
] as const;

const headerGroups = [['vendor','model'], ...columns.slice(2).map(({key})=>[key] as const)] as const;
const columnCount = headerGroups.length + 1;

export function AgentModelInformation({active=true,navigation,readOnly=false}:{active?:boolean;navigation?:ReactNode;readOnly?:boolean}){
 const client=useQueryClient();
 const refresh=useMutation({
  mutationFn:api.agentManagement.refreshModelCatalog,
  onSuccess:()=>client.invalidateQueries({queryKey}),
 });
 const query=useQuery({queryKey,queryFn:api.agentManagement.modelCatalog,enabled:active,refetchInterval:active?30*60*1000:false});
 const [selected,setSelected]=useState<Pick<ModelRow,'vendor'|'model'>>();
 const detail=selected&&query.data?.models.find(row=>row.vendor===selected.vendor&&row.model===selected.model);
 const [showSources,setShowSources]=useState(false);
 const sources=query.data?.sources??[];
 const issues=sources.filter(source=>source.error||source.stale).length;
 const table=useTableModel(query.data?.models??[],columns);
 return <>
  <div className="agent-management-navigation">
   {navigation}
   {active&&<div className="agent-model-information-toolbar">
    <div className="agent-model-information-summary">
     <span aria-live="polite">{table.rows.length} 个模型</span>
     <span>费率 / 百万 Token</span>
    </div>
    {sources.length>0&&<button type="button" className="agent-management-button" data-issues={issues>0} onClick={()=>setShowSources(true)}>
     {issues?`${issues} 家异常`:'同步状态'}
    </button>}
    {!readOnly&&<button type="button" className="agent-management-button" onClick={()=>refresh.mutate()} disabled={refresh.isPending||query.isFetching}>
     {refresh.isPending?'更新中…':'更新资料'}
    </button>}
   </div>}
  </div>
  {active&&<section className="agent-model-information" aria-label="模型资料">
   {refresh.isError&&<div role="alert" className="agent-management-error">{refresh.error.message}</div>}
   {query.isRefetchError&&<div role="alert" className="agent-management-error">{query.error.message}</div>}
   {showSources&&<Dialog title="同步状态" width={480} appearance="manager" onClose={()=>setShowSources(false)}>
    <p>每小时同步官方价目。模型的更新时间记录资料最近一次变更。</p>
    <dl className="model-catalog-detail">
     {sources.map(source=><div key={source.vendor} className="contents">
      <dt>{source.vendor}</dt>
      <dd>{source.last_success_at?<>最近成功 <time dateTime={source.last_success_at}>{localTime.format(eventTimeMs(source.last_success_at))}</time></>:'尚未同步成功'}
       {(source.error||source.stale)&&<div className="agent-management-error">
        {[source.stale&&source.last_success_at?'已过期':null,source.error].filter(Boolean).join(' · ')}
       </div>}
      </dd>
     </div>)}
    </dl>
   </Dialog>}
   <TableFrame label="模型资料" fitWidth className="agent-model-information-table" loading={query.isPending}
    resetPageKey={JSON.stringify([table.sort,table.filters])}
    header={<><TableHeaders model={table} groups={headerGroups}/><TableActionsHeader width={66}/></>}>
    {query.isPending?<TableStateRow columnCount={columnCount} loading>加载中…</TableStateRow>
     :query.isLoadingError?<TableStateRow columnCount={columnCount} error onRetry={()=>void query.refetch()}>{query.error.message}</TableStateRow>
     :!table.rows.length?<TableStateRow columnCount={columnCount}>暂无模型资料</TableStateRow>
     :groupRows(table.rows,row=>row.vendor).map(([vendor,items])=>
      <GroupedRows key={vendor} items={items} label={'厂商 '+vendor} columns={columnCount}
       summary={<><strong>{vendor}</strong><span>{items.length} 个模型</span></>} render={row=>{
     const context=row.official_context_window??row.context_window;
     const updated=updatedTime(row);
     return <tr key={`${row.vendor}:${row.model}`} className="tree-child">
      <td className="tree-label" title={row.providers.length?row.providers.join('、'):'官方模型资料'}><code>{row.model}</code></td>
      <td>{row.release_date||missing}</td>
      <td data-field-description={context?.toLocaleString('en-US')}>{context==null?missing:formatUsageTokens(context)}</td>
      {rateColumns.map(({key})=>{
       const rates=priceLines(row.api_pricing,key,row.reference_credits);
       return <td key={key} title={rates.map(r=>[r.rule,r.amount].filter(Boolean).join(' ')).join(' · ')}>
        {rates.length?rates.map((rate,index)=><div className="agent-model-price-line" key={index}>
         <span>{rate.amount}</span>
         {rate.rule&&<small>{rate.rule}</small>}
        </div>):missing}
       </td>;
      })}
      <td>{updated?<time dateTime={row.updated_at}>{updated}</time>:missing}</td>
      <td><TableActionButton aria-label={'查看模型 '+row.model} onClick={()=>setSelected({vendor:row.vendor,model:row.model})}>查看</TableActionButton></td>
     </tr>;
    }}/>)}
   </TableFrame>
   {detail && <Dialog title={detail.model+' 模型资料'} width={520} appearance="manager" onClose={()=>setSelected(undefined)}>
     <dl className="model-catalog-detail">
       <dt>厂商</dt><dd>{detail.vendor}</dd>
       <dt>模型</dt><dd>{detail.model}</dd>
       <dt>来源</dt><dd>{detail.providers.join('、')||'官方模型资料'}</dd>
       <dt>发布日期</dt><dd>{detail.release_date||missing}</dd>
       <dt>上下文</dt><dd>{(detail.official_context_window??detail.context_window)?.toLocaleString('en-US')??missing}</dd>
       {rateColumns.map(({key,title})=><div key={key} className="contents">
         <dt>{title} / 百万 Token</dt>
         <dd>{priceLines(detail.api_pricing,key,detail.reference_credits).map(line=>[line.rule,line.amount].filter(Boolean).join(' ')).join(' · ')||missing}</dd>
       </div>)}
       <dt>资料更新时间</dt><dd>{updatedTime(detail)||missing}</dd>
     </dl>
   </Dialog>}
  </section>}
 </>;
}

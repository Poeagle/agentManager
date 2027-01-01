import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import {UsageActivityTime} from './UsageActivityTime';
import {recordActivity,referenceSummary,type UsageActivity,type UsageRank} from '../../../server/src/shared/account-metrics';
import {useEffect, useId, useMemo, useRef, useState, type PointerEvent, type ReactNode} from 'react';
import {ChevronLeft, ChevronRight, X} from 'lucide-react';
import {usageProjectKey,type UsageRow} from './codex-usage-groups';
import {usageTimestamp,type UsageSelection} from './usage-date-range';
import {Dialog} from './Dialog';
import './UsageAnalysis.css';

const labels = {amount:'预估金额', quota:'分摊额度', tokens:'Token 总量', requests:'调用次数'};
type Metric = keyof typeof labels;
type Totals = Record<Metric, number | null>;
type Entry = UsageActivity & {label:string; path?:string; totals:Totals};
const metrics:Metric[] = ['amount','quota','tokens'];
const blank = ():Totals => ({amount:null,quota:null,tokens:null,requests:null});
const money = new Intl.NumberFormat('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const compact = new Intl.NumberFormat('en-US',{notation:'compact',maximumFractionDigits:2});
const axis = new Intl.NumberFormat('en-US',{notation:'compact',maximumSignificantDigits:4});
const quotaPoints = new Intl.NumberFormat('en-US',{maximumFractionDigits:4});

function format(key:Metric, value:number|null, currency?:string) {
 if (value==null) return '—';
 if (key==='amount') {
  const prefix=currency==='USD'?'$':currency==='CNY'?'¥':currency?currency+' ':'';
  return value>0 && value<0.01 ? '<'+prefix+'0.01' : prefix+money.format(value);
 }
 if (key==='requests') return value.toLocaleString('en-US',{maximumFractionDigits:2});
 if (key==='quota') return (value>0 && value<0.0001 ? '<0.0001' : quotaPoints.format(value))+' 点';
 return compact.format(value);
}

export function UsageMetric({metric,value,currency,partial,showTokens,label}:{
 metric:Metric;value:number|null;currency?:string;partial?:boolean;showTokens?:boolean;label?:string;
}) {
 return <>
  <span>{label??labels[metric]}{partial&&value!=null?' *':''}</span>
  <strong title={showTokens&&metric==='tokens'&&value!=null?value.toLocaleString('en-US')+' Token':undefined}>{metricText(format(metric,value,currency), metricColor(metric,value))}</strong>
 </>;
}

function entry(map:Map<string,Entry>, id:string, label:string, path?:string) {
 let item=map.get(id);
 if (!item) {
  item={label,path,totals:blank()};
  map.set(id,item);
 }else if(item.path!==path)delete item.path;
 return item;
}

// The table passes a single filtered row per project and time bucket. Never sum the parent a second time.
function summarize(rows:UsageRow[], hourly:boolean, apiMode:boolean, accountHours=false) {
 const projects=new Map<string,Entry>(), series=new Map<number,Totals>();
 const totals=blank(), incomplete=new Set<Metric>();
 const referenced=new Set<number>(),partialAmounts=new Set<number>();
 const references=apiMode?undefined:referenceSummary(rows).usd_references;
 const available=metrics.filter(key=>!apiMode||key!=='quota');
 if(accountHours)available.push('requests');
 let undated=false;
 const withoutTime=blank();
 for (const row of rows) {
  // Subscription periods count every request in the denominator, even without a price.
  const values:Totals={
   requests:accountHours?(apiMode?row.api_cost?.coverage.total:undefined)??row.usd_coverage?.total??null:null,
   amount:(apiMode?row.api_cost?.amount:row.estimated_usd)??null,
   quota:row.actual_quota??null,tokens:row.tokens.total_tokens??null,
  };
  const stamp=usageTimestamp(row,hourly);
  if (!Number.isFinite(stamp)) {
   undated=true;
   if(accountHours)for(const key of available){
    const value=values[key];
    if(value!=null&&Number.isFinite(value)&&value>=0)withoutTime[key]=(withoutTime[key]??0)+value;
    else incomplete.add(key);
   }
   continue;
  }
  const targets=[totals];
  if(!accountHours&&row.project_count==null){
   const project=row.project_name||row.cwd.split(/[\\/]/).filter(Boolean).pop()||'未归属';
   const item=entry(projects,usageProjectKey(row),project,row.super_agent?undefined:row.cwd);
   recordActivity(item,row.last_active_ms);
   targets.push(item.totals);
  }
  if (!series.has(stamp)) series.set(stamp,blank());
  targets.push(series.get(stamp)!);
  const coverage=apiMode?row.api_cost?.coverage:row.usd_coverage;
  if(!apiMode&&row.usd_references?.length)referenced.add(stamp);
  if(values.amount==null||coverage&&coverage.covered<coverage.total){
   incomplete.add('amount');partialAmounts.add(stamp);
  }
  for (const key of available) {
   const n=values[key];
   if (n==null || !Number.isFinite(n) || n<0) {incomplete.add(key);continue;}
   for (const target of targets) target[key]=(target[key]??0)+n;
  }
 }
 const timeline=Array.from(series, ([at,values])=>({at,values})).sort((a,b)=>a.at-b.at);
 const rates=available.flatMap(key=>{
  // A gap occupies time on the axis but never enters the denominator.
  const points=timeline.flatMap(({at,values})=>{
   const value=values[key];
   return value==null?[]:[{at,value}];
  });
  if (!points.length) return [];
  const peak=points.reduce((best,p)=>p.value>best.value?p:best);
  return [{key,points,firstAt:timeline[0].at,lastAt:timeline[timeline.length-1].at,mean:totals[key]!/points.length,peak,series,referenced,partialAmounts}];
 });
 // Undated requests belong to the full-day table, never to a bar or its mean.
 for(const key of available)if(withoutTime[key]!=null)totals[key]=(totals[key]??0)+withoutTime[key]!;
 return {totals,rates,projects,incomplete,undated,references};
}

function Ranking({title,entries,metric,total,currency}:{currency?:string;title:string;entries:Map<string,Entry>;metric:Metric;total:number|null}) {
 const ranked=useMemo(()=>Array.from(entries.entries()).filter(([,item])=>item.totals[metric]!=null)
  .sort(([,a],[,b])=>b.totals[metric]!-a.totals[metric]!),[entries,metric]);
 const [offset,setOffset]=useState<number|null>(null);
 const list=useRef<HTMLDivElement>(null);
 function changePage(next:number) {
  setOffset(next);
  if (list.current?.parentElement) list.current.parentElement.scrollTop=0;
 }
 const pageSize=50;
 const start=Math.min(offset??0,Math.max(0,Math.ceil(ranked.length/pageSize)-1)*pageSize);
 const activityLabel=<span className="ci-activity-label" title="所选时段内最后一笔用量请求的北京时间">活跃时间</span>;
 function shares(limit:number,from=0) {
  if (!total) return <p className="ci-muted">暂无可计算的占比</p>;
  return ranked.slice(from,from+limit).map(([key,item])=>{
   const value=item.totals[metric]!;
   const percent=100*value/total;
   return <div key={key} className="ci-share">
    <span title={item.path||item.label}>{item.label}</span>
    <div aria-hidden="true"><i style={{width:percent+'%'}}/></div>
    <span>{metricText(format(metric,value,currency), metricColor(metric,value))}</span><span>{metricText(percent>0&&percent<0.1?'<0.1':percent.toFixed(1), metricColor('quota',percent))}%</span>
    <span className="ci-activity"><UsageActivityTime at={item.last_active_ms}/></span>
   </div>;
  });
 }
 return <section aria-label={title} className="ci-ranking">
  <header><h4>{title}</h4>
   {!!total&&ranked.length>6&&<button className="ci-link" aria-haspopup="dialog" onClick={()=>setOffset(0)}>
    查看全部 {ranked.length} 项
   </button>}
   {!!total&&activityLabel}
  </header>
  {shares(6)}
  {offset!==null&&<Dialog title={title} appearance="manager" size="image" width={640} maxHeight="80dvh"
   className="ci-ranking-dialog" onClose={()=>setOffset(null)}
   actions={<div className="ci-ranking-summary">
    <span>{labels[metric]} <span>{metricText(format(metric,total,currency), metricColor(metric,total))}</span> · {ranked.length} 项</span>
    {ranked.length>pageSize&&<div className="ci-period">
     <button aria-label="上一页" disabled={!start} onClick={()=>changePage(start-pageSize)}><ChevronLeft size={15}/></button>
     <span aria-live="polite">{start+1} – {Math.min(start+pageSize,ranked.length)}</span>
     <button aria-label="下一页" disabled={start+pageSize>=ranked.length} onClick={()=>changePage(start+pageSize)}><ChevronRight size={15}/></button>
    </div>}
   </div>}>
   <div className="ci-ranking-detail" data-metric={metric} ref={list}>{activityLabel}{shares(pageSize,start)}</div>
  </Dialog>}
 </section>;
}

type Point={at:number;value:number};
type Rate={key:Metric;points:Point[];peak:Point;mean:number};
type Overview=Rate&{
 firstAt:number;lastAt:number;
 series?:Map<number,Partial<Record<Rate['key'],number|null>>>;
 referenced?:Set<number>;partialAmounts?:Set<number>;
};
export type HourPreview={at:number;move:(at:number)=>void};
type RangeProps={preview?:HourPreview;selection:UsageSelection|null;onSelect:(range:UsageSelection|null)=>void};
type Drag={pointer:number;anchor:number;offsetX:number;previous:UsageSelection|null};
function Trend({rate,overview,hourly,timezone,currency,selection,onSelect,preview,title,timeOnly}:RangeProps&{
 rate:Rate;overview:Overview;currency?:string;hourly:boolean;timezone:string;title?:string;timeOnly?:boolean;
}) {
 const {key:metric,peak,mean}=rate;
 const {points}=overview;
 const hour=3600000;
 const latest=overview.lastAt;
 const count=hourly?1+Math.round((latest-overview.firstAt)/hour):points.length;
 const capacity=hourly?72:180;
 const instructions=useId();
 const plot=useRef<HTMLDivElement>(null);
 const drag=useRef<Drag|null>(null);
 const [cursor,setCursor]=useState<number|null>(null);
 useEffect(()=>{
  if (!selection) return;
  function clearOutside(event:MouseEvent) {
   const target=event.target;
   if (event.button!==0||drag.current||!(target instanceof Element)||plot.current?.contains(target)) return;
   // Switching metrics and inspecting a ranking both use the selected range.
   if (target.closest('.ci-analysis button, .ci-ranking-dialog, .wallet-fields, .wallet-usage-table, .account-ranking, .ci-tabs')) return;
   setCursor(null);
   onSelect(null);
  }
  document.addEventListener('click',clearOutside,true);
  return ()=>document.removeEventListener('click',clearOutside,true);
 },[selection,onSelect]);
 // When switching metrics, sparse samples may put the same date on a different page.
 const [offset,setOffset]=useState(()=>selection
  ?Math.floor((hourly?Math.max(0,latest-selection.to)/hour:points.filter(p=>p.at>selection.to).length)/capacity):0);
 const date=useMemo(()=>new Intl.DateTimeFormat('sv-SE',{
  timeZone:hourly?timezone:'UTC',
  ...(!timeOnly?{year:'numeric',month:'2-digit',day:'2-digit'}:{}),
  ...(hourly?{hour:'2-digit',minute:'2-digit',hourCycle:'h23'}:{}),
 }),[hourly,timezone,timeOnly]);
 const page=Math.min(offset,Math.floor((count-1)/capacity));
 const end=count-page*capacity;
 const start=Math.max(0,end-capacity);
 // Only materialize one page, even when years separate two observations.
 const visible=hourly?Array.from({length:end-start},(_,i)=>{
  const at=latest-(count-1-start-i)*hour;
  return {at,value:overview.series?.get(at)?.[metric]??null};
 }):points.slice(start,end);
 const size=visible.length;
 const first=selection?visible.findIndex(p=>p.at>=selection.from):-1;
 let last=selection?size-1:-1;
 while (selection&&last>=0&&visible[last].at>selection.to) last--;
 const highlighted=first>=0&&last>=first;
 const previewIndex=preview&&!selection?visible.findIndex(p=>p.at===preview.at):-1;
 const index=previewIndex>=0?previewIndex:Math.min(size-1,cursor??(highlighted?last:size-1));
 function inspect(slot:number){
  if(preview&&!selection)preview.move(visible[slot].at);
  else setCursor(slot);
 }
 const {at,value}=visible[index];
 // Keep the original scale and bars fixed while the brush changes the statistics.
 const maximum=overview.peak.value;
 const scale=10**Math.floor(Math.log10(maximum||1));
 const top=Math.ceil((maximum||1)/scale*2)/2*scale;
 const reading=value==null?(!overview.series?.has(at)?'无记录':metric==='amount'?'未计价':'无读数'):format(metric,value,currency);
 const reference=metric==='amount'&&overview.referenced?.has(at);
 const partial=metric==='amount'&&value!==null&&overview.partialAmounts?.has(at);
 const notes=(reference?' · 含参考估价':'')+(partial?' · 仅已计价部分':'');
 const label=date.format(at)+' · '+reading+notes;
 const ticks=Math.min(size,5);
 const clamp=(slot:number)=>Math.max(0,Math.min(size-1,slot));
 function slotAt(event:PointerEvent<HTMLDivElement>) {
  const rect=event.currentTarget.getBoundingClientRect();
  return clamp(Math.floor((event.clientX+(drag.current?.offsetX??0)-rect.left)*size/rect.width));
 }
 function select(anchor:number,slot:number) {
  const target=visible[slot].at;
  setCursor(slot);
  const from=Math.min(anchor,target),to=Math.max(anchor,target);
  if(visible.some(p=>p.at>=from&&p.at<=to&&p.value!=null))onSelect({from,to});
 }
 function startDrag(event:PointerEvent<HTMLDivElement>) {
  if (!event.isPrimary||event.button!==0||drag.current) return;
  const slot=slotAt(event);
  const edge=(event.target as HTMLElement).dataset.edge;
  const anchor=selection&&edge?edge==='start'?selection.to:selection.from:visible[slot].at;
  event.currentTarget.setPointerCapture(event.pointerId);
  // Grab a handle anywhere across its width without nudging a dense chart by a day.
  const rect=event.currentTarget.getBoundingClientRect();
  const offsetX=edge?rect.left+((edge==='start'?first:last)+.5)*rect.width/size-event.clientX:0;
  drag.current={pointer:event.pointerId,anchor,offsetX,previous:selection};
  setCursor(slot);
 }
 function cancelDrag(event:PointerEvent<HTMLDivElement>) {
  if (drag.current?.pointer!==event.pointerId) return;
  onSelect(drag.current.previous);
  drag.current=null;
 }
 function move(n:number) {
  setOffset(page+n);
  setCursor(null);
  onSelect(null);
 }
 const rangeLabel=selection&&(selection.from===selection.to?date.format(selection.from)
  :date.format(selection.from)+' 至 '+date.format(selection.to));
 return <section className="ci-trend" aria-label="消耗趋势">
  <header><h4>{title ?? <>{hourly?'每小时':'每日'}消耗 · {metric==='quota'?'百分点':metric==='amount'?(currency||'币种未提供'):'Token'}</>}</h4>
   <span className="ci-average">均值 {metricText(format(metric,mean,currency), metricColor(metric,mean))} · {rate.points.length} {hourly?'小时':'天'}</span>
   <span>峰值 {metricText(format(metric,peak.value,currency), metricColor(metric,peak.value))} · {date.format(peak.at)}</span>
   {count>capacity&&<div className="ci-period">
    <button aria-label="上一段时间" disabled={start===0} onClick={()=>move(1)}><ChevronLeft size={15}/></button>
    {date.format(visible[0].at)} 至 {date.format(visible[size-1].at)}
    <button aria-label="下一段时间" disabled={!page} onClick={()=>move(-1)}><ChevronRight size={15}/></button>
   </div>}
   {!timeOnly&&!selection&&count<=capacity&&size>1&&<span>{date.format(visible[0].at)} 至 {date.format(visible[size-1].at)}</span>}
   {selection?<span className="ci-selected-time">
    <span role="status">已选 {rangeLabel}</span>
    <button type="button" aria-label="清除选区" title="清除选区" onClick={()=>{plot.current?.focus({preventScroll:true});setCursor(null);onSelect(null);}}><X size={14}/></button>
   </span>:<span className="ci-select-hint">{preview?'点击固定，拖动选择时段':'拖动选择时段'}</span>}
   <strong>{date.format(at)} · {metricText(reading,metricColor(metric,value))}{notes}</strong>
  </header>
  <span className="sr-only" id={instructions}>拖动选择时段，点击或按回车选择单个时段。按住 Shift 并按方向键扩展选区，点击图表外或按 Esc 清除选区。</span>
  <div className="ci-chart">
   <div className="ci-scale">{[1,.75,.5,.25,0].map(n=><span key={n}>{axis.format(top*n)}</span>)}</div>
   <div ref={plot} className="ci-plot" role="slider" tabIndex={0} aria-label="选择时段查看消耗" aria-valuemin={1} aria-valuemax={size}
    aria-valuenow={index+1} aria-valuetext={label} aria-describedby={instructions}
    onPointerDown={startDrag}
    onPointerMove={event=>{
     const slot=slotAt(event);
     if (!drag.current) {if (!preview||!selection) inspect(slot);}
     else if (drag.current.pointer===event.pointerId) select(drag.current.anchor,slot);
    }}
    onPointerUp={event=>{
     if (drag.current?.pointer!==event.pointerId) return;
     select(drag.current.anchor,slotAt(event));
     drag.current=null;
    }}
    onPointerCancel={cancelDrag} onLostPointerCapture={cancelDrag}
    onKeyDown={e=>{
     if (e.key==='Escape'&&(selection||drag.current)) {
      e.preventDefault();e.stopPropagation();drag.current=null;onSelect(null);return;
     }
     if (e.key==='Enter'||e.key===' ') {e.preventDefault();select(at,index);return;}
     const target=({ArrowRight:index+1,ArrowUp:index+1,ArrowLeft:index-1,ArrowDown:index-1,Home:0,End:size-1} as Record<string,number>)[e.key];
     if(target==null)return;
     e.preventDefault();
     if (!e.shiftKey) inspect(clamp(target));
     else {
      const anchor=at===selection?.from?selection.to:at===selection?.to?selection.from:at;
      select(anchor,clamp(target));
     }
    }}>
    {[0,25,50,75,100].map(n=><i key={n} style={{bottom:n+'%'}}/>)}
    {visible.map(({at,value},slot)=>value==null?
     <span key={at} className="ci-hour-gap" data-unpriced={overview.series?.has(at)} style={{left:100*(slot+.5)/size+'%'}}/>:
     <b key={at} data-reference={metric==='amount'&&overview.referenced?.has(at)} data-current={slot===index} data-muted={highlighted&&(slot<first||slot>last)} data-zero={value===0} style={{left:100*(slot+.5)/size+'%',width:76/size+'%',height:100*value/top+'%'}}/>
    )}
    {hourly&&<span aria-hidden="true" className="ci-hour-value" style={{left:'clamp(38px, '+100*(index+.5)/size+'%, 100% - 38px)',bottom:100*(value??0)/top+'%'}}>{reading}</span>}
    {highlighted&&<div className="ci-brush" aria-hidden="true"
     style={{left:100*first/size+'%',width:100*(last-first+1)/size+'%'}}>
     <i data-edge="start"/><i data-edge="end"/>
    </div>}
    <div className="ci-mean" style={{bottom:100*mean/top+'%',left:highlighted?100*first/size+'%':0,right:highlighted?100*(size-last-1)/size+'%':0}}/>
    <div className="ci-crosshair" style={{left:100*(index+.5)/size+'%'}}/>
    <div className="ci-ticks" data-dense={size>10||hourly&&size>4}>{Array.from({length:ticks},(_,i)=>{
     const slot=Math.round(i*(size-1)/Math.max(ticks-1,1));
     const t=visible[slot].at;
     return <span key={t} style={{left:100*(slot+.5)/size+'%'}}>{timeOnly?date.format(t):date.format(t).slice(5)}</span>;
    })}</div>
   </div>
  </div>
 </section>;
}

type DailyMetric = {key:'amount'|'tokens'|'requests';label:string;points:Point[]};

// Each metric has its own observed dates. A missing charge must never become a zero.
export function DailyUsageTrend({metrics,currency,selection,onSelect}:RangeProps&{
 metrics:DailyMetric[];currency?:string;
}) {
 const [selected,setMetric]=useState<DailyMetric['key']>('amount');
 const peak=(values:Point[])=>values.reduce((best,p)=>p.value>best.value?p:best);
 const rates=metrics.flatMap(metric=>{
  const points=selection?metric.points.filter(p=>p.at>=selection.from&&p.at<=selection.to):metric.points;
  if(!points.length)return [];
  const total=points.reduce((sum,p)=>sum+p.value,0);
  const rate={key:metric.key,points,peak:peak(points),mean:total/points.length};
  const overview={...rate,points:metric.points,peak:selection?peak(metric.points):rate.peak,
   firstAt:metric.points[0].at,lastAt:metric.points[metric.points.length-1].at};
  return [{rate,overview,label:metric.label,total}];
 });
 const current=rates.find(item=>item.rate.key===selected)??rates[0];
 if(!current)return null;
 const {rate,overview,label}=current;
 const title=rate.key==='tokens'?'每日 Token 总量':'每日'+label+(rate.key==='amount'&&currency?' · '+currency:'');
 return <div className="ci-analysis" data-metric={rate.key}>
  <div className="ci-metrics">
   {rates.map(({rate:item,label,total})=><button type="button" key={item.key}
    aria-pressed={item.key===rate.key} onClick={()=>setMetric(item.key)}>
    <span>{label}</span><strong>{metricText(format(item.key,total,currency), metricColor(item.key,total))}</strong>
    <span>日均 {metricText(format(item.key,item.mean,currency), metricColor(item.key,item.mean))}</span>
   </button>)}
  </div>
  <Trend key={rate.key} rate={rate} overview={overview} selection={selection} onSelect={onSelect}
   hourly={false} timezone="UTC" currency={currency} title={title}/>
 </div>;
}

export function UsageAnalysis({accountHours,preview,ranks,rankingControl,rows,summaryRows,selection,onSelect,hourly,timezone,gaps,empty,apiMode,currency}:RangeProps&{
 accountHours?:boolean;ranks?:UsageRank[];rankingControl?:ReactNode;
 summaryRows:UsageRow[];
 apiMode:boolean;currency?:string;
 rows:UsageRow[];hourly:boolean;timezone:string;gaps?:number;empty:ReactNode;
}) {
 const overview=useMemo(()=>summarize(rows,hourly,apiMode,accountHours),[rows,hourly,apiMode,accountHours]);
 const summary=useMemo(()=>summaryRows===rows?overview:summarize(summaryRows,hourly,apiMode,accountHours),
  [summaryRows,rows,overview,hourly,apiMode,accountHours]);
 const ranking=useMemo(()=>{
  if(!ranks)return summary;
  const projects=new Map<string,Entry>();
  for(const item of ranks){
   if(item.kind==='project')projects.set(item.key,{label:item.label,path:item.path,last_active_ms:item.last_active_ms,
    totals:{amount:apiMode?item.api_amount:item.amount,tokens:item.tokens,quota:item.quota,requests:null}});
  }
  return {projects};
 },[summary,ranks,apiMode]);
 const [selected,setMetric]=useState<Metric>('amount');
 if (!rows.length) return <p className="ci-muted">{empty}</p>;
 const {totals,incomplete}=summary;
 // A preview changes totals, not the available metrics or the comparison period.
 const rates=preview&&!selection?overview.rates:summary.rates;
 const rate=rates.find(item=>item.key===selected)??rates[0];
 if (!rate) return <p className="ci-no-chart">此范围暂无可统计的用量数据
  {selection&&<button className="ci-button" onClick={()=>onSelect(null)}>清除选区</button>}</p>;
 const metric=rate.key;
 const fullRate=overview.rates.find(item=>item.key===metric)??rate;
 const hasPartial=incomplete.has(metric);
 const hasGaps=metric==='quota'&&hasPartial&&!!gaps;
 return <div className="ci-analysis" data-metric={metric}>
  <div className="ci-metrics">
   {rates.map(({key,mean})=><button key={key} aria-pressed={metric===key} onClick={()=>setMetric(key)}>
    <UsageMetric metric={key} value={totals[key]} partial={incomplete.has(key)} currency={currency} showTokens={accountHours}/>
    {!accountHours&&<span>{hourly?'小时均值':'日均'} {metricText(format(key,mean,currency), metricColor(key,mean))}</span>}
   </button>)}
  </div>
  {(hasPartial||summary.undated||metric==='amount'&&summary.references)&&<div className="ci-muted" role="status">
   {hasPartial&&(metric==='amount'?'* 部分请求未计价，已保留其余金额。':hasGaps?'* 部分额度时段未覆盖。':'* 仅统计有读数的记录。')}
   {summary.undated&&(accountHours?'时间未知的请求只计入全天合计。':'已排除时间未知的记录。')}
   {metric==='amount'&&summary.references?.map(r=><span key={r.reason+r.model}>
    {r.reason==='spark'?'Spark 参考 ':'缺少模型名，参考当天唯一模型 '}{r.model} · {r.requests} 笔参考估价 {format('amount',r.amount,'USD')} 已计入总额。 </span>)}
  </div>}
  <Trend timeOnly={accountHours} title={accountHours?'每小时 '+labels[metric]+(metric==='amount'?' · '+currency:''):undefined}
   preview={preview} selection={selection} onSelect={onSelect} overview={fullRate}
   key={[metric,hourly,fullRate.firstAt,fullRate.lastAt].join('-')} rate={rate} currency={currency} hourly={hourly} timezone={timezone}/>
  {!accountHours&&<>
   {rankingControl??<div className="ci-rankings">
    <Ranking currency={currency} title="项目占比" entries={ranking.projects} metric={metric} total={totals[metric]}/>
   </div>}
   <p className="ci-muted">按 {timezone} 统计。{hourly?'空档表示无记录，圆点表示零。均值只计算有读数的小时。':'只统计有读数的日期。'}含未结束时段。占比以{selection?'选区内':'筛选后'}该指标的已知总量为基数。{apiMode?'金额按 API 报表费率估算，实际扣费以钱包为准。':'金额按 API 费率估算，非实际账单。周额度按所选时段内的预估金额占比分摊，1 点为 1 个百分点。'}</p>
  </>}
 </div>;
}

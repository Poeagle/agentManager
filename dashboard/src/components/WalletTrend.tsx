import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import {useEffect, useId, useMemo, useRef, useState, type PointerEvent} from 'react';
import {ChevronLeft, ChevronRight, X} from 'lucide-react';
import './WalletTrend.css';
export type UsageSelection={from:number;to:number};
type Metric='amount'|'tokens'|'requests';
const money = new Intl.NumberFormat('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const compact = new Intl.NumberFormat('en-US',{notation:'compact',maximumFractionDigits:2});
const axis = new Intl.NumberFormat('en-US',{notation:'compact',maximumFractionDigits:2});
function format(key:Metric, value:number|null) {
 if (value==null) return '—';
 if (key==='amount') {
  return value>0 && value<0.01 ? '<0.01' : money.format(value);
 }
 return compact.format(value);
}

type Point={at:number;value:number};
type Rate={key:Metric;points:Point[];peak:Point;mean:number};
type RangeProps={selection:UsageSelection|null;onSelect:(range:UsageSelection|null)=>void};
type Drag={pointer:number;anchor:number;offsetX:number;previous:UsageSelection|null};
function Trend({rate,overview,selection,onSelect,title}:RangeProps&{
 rate:Rate;overview:Rate;title:string;
}) {
 const {key:metric,peak,mean}=rate;
 const {points}=overview;
 const count=points.length;
 const capacity=180;
 const instructions=useId();
 const plot=useRef<HTMLDivElement>(null);
 const drag=useRef<Drag|null>(null);
 const [cursor,setCursor]=useState<number|null>(null);
 useEffect(()=>{
  if (!selection) return;
  function clearOutside(event:MouseEvent) {
   const target=event.target;
   if (event.button!==0||drag.current||!(target instanceof Element)||plot.current?.contains(target)) return;
   // Keep the selected range when switching wallet metrics.
   if (target.closest('.ci-analysis button, .wallet-fields, .wallet-usage-table, .ci-tabs')) return;
   setCursor(null);
   onSelect(null);
  }
  document.addEventListener('click',clearOutside,true);
  return ()=>document.removeEventListener('click',clearOutside,true);
 },[selection,onSelect]);
 // When switching metrics, sparse samples may put the same date on a different page.
 const [offset,setOffset]=useState(()=>selection
  ?Math.floor(points.filter(p=>p.at>selection.to).length/capacity):0);
 const date=useMemo(()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'UTC',year:'numeric',month:'2-digit',day:'2-digit'}),[]);
 const page=Math.min(offset,Math.floor((count-1)/capacity));
 const end=count-page*capacity;
 const start=Math.max(0,end-capacity);
 // Only materialize one page, even when years separate two observations.
 const visible=points.slice(start,end);
 const size=visible.length;
 const first=selection?visible.findIndex(p=>p.at>=selection.from):-1;
 let last=selection?size-1:-1;
 while (selection&&last>=0&&visible[last].at>selection.to) last--;
 const highlighted=first>=0&&last>=first;
 const index=Math.min(size-1,cursor??(highlighted?last:size-1));
 const {at,value}=visible[index];
 // Keep the original scale and bars fixed while the brush changes the statistics.
 const maximum=overview.peak.value;
 const scale=10**Math.floor(Math.log10(maximum||1));
 const top=Math.ceil((maximum||1)/scale*2)/2*scale;
 const reading=format(metric,value);
 const label=date.format(at)+' · '+reading;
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
  onSelect({from,to});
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
  <header><h4>{title}</h4>
   <span className="ci-average">均值 {metricText(format(metric,mean), metricColor(metric,mean))} · {rate.points.length} 天</span>
   <span>峰值 {metricText(format(metric,peak.value), metricColor(metric,peak.value))} · {date.format(peak.at)}</span>
   {count>capacity&&<div className="ci-period">
    <button aria-label="上一段时间" disabled={start===0} onClick={()=>move(1)}><ChevronLeft size={15}/></button>
    {date.format(visible[0].at)} 至 {date.format(visible[size-1].at)}
    <button aria-label="下一段时间" disabled={!page} onClick={()=>move(-1)}><ChevronRight size={15}/></button>
   </div>}
   {!selection&&count<=capacity&&size>1&&<span>{date.format(visible[0].at)} 至 {date.format(visible[size-1].at)}</span>}
   {selection?<span className="ci-selected-time">
    <span role="status">已选 {rangeLabel}</span>
    <button type="button" aria-label="清除选区" title="清除选区" onClick={()=>{plot.current?.focus({preventScroll:true});setCursor(null);onSelect(null);}}><X size={14}/></button>
   </span>:<span className="ci-select-hint">拖动选择时段</span>}
   <strong>{date.format(at)} · {metricText(reading,metricColor(metric,value))}</strong>
  </header>
  <span className="sr-only" id={instructions}>拖动选择时段，点击或按回车选择单个时段。按住 Shift 并按方向键扩展选区，点击图表外或按 Esc 清除选区。</span>
  <div className="ci-chart">
   <div className="ci-scale">{[1,.75,.5,.25,0].map(n=><span key={n}>{axis.format(top*n)}</span>)}</div>
   <div ref={plot} className="ci-plot" role="slider" tabIndex={0} aria-label="选择时段查看消耗" aria-valuemin={1} aria-valuemax={size}
    aria-valuenow={index+1} aria-valuetext={label} aria-describedby={instructions}
    onPointerDown={startDrag}
    onPointerMove={event=>{
     const slot=slotAt(event);
     if (!drag.current) {setCursor(slot);}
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
     if (!e.shiftKey) setCursor(clamp(target));
     else {
      const anchor=at===selection?.from?selection.to:at===selection?.to?selection.from:at;
      select(anchor,clamp(target));
     }
    }}>
    {[0,25,50,75,100].map(n=><i key={n} style={{bottom:n+'%'}}/>)}
    {visible.map(({at,value},slot)=>
     <b key={at} data-current={slot===index} data-muted={highlighted&&(slot<first||slot>last)} data-zero={value===0} style={{left:100*(slot+.5)/size+'%',width:76/size+'%',height:100*value/top+'%'}}/>
    )}
    {highlighted&&<div className="ci-brush" aria-hidden="true"
     style={{left:100*first/size+'%',width:100*(last-first+1)/size+'%'}}>
     <i data-edge="start"/><i data-edge="end"/>
    </div>}
    <div className="ci-mean" style={{bottom:100*mean/top+'%',left:highlighted?100*first/size+'%':0,right:highlighted?100*(size-last-1)/size+'%':0}}/>
    <div className="ci-crosshair" style={{left:100*(index+.5)/size+'%'}}/>
    <div className="ci-ticks" data-dense={size>10}>{Array.from({length:ticks},(_,i)=>{
     const slot=Math.round(i*(size-1)/Math.max(ticks-1,1));
     const t=visible[slot].at;
     return <span key={t} style={{left:100*(slot+.5)/size+'%'}}>{date.format(t).slice(5)}</span>;
    })}</div>
   </div>
  </div>
 </section>;
}

type DailyMetric = {key:Metric;label:string;points:Point[]};

// Each metric has its own observed dates. A missing charge must never become a zero.
export function DailyUsageTrend({metrics,selection,onSelect}:RangeProps&{
 metrics:DailyMetric[];
}) {
 const [selected,setMetric]=useState<DailyMetric['key']>('amount');
 const peak=(values:Point[])=>values.reduce((best,p)=>p.value>best.value?p:best);
 const rates=metrics.flatMap(metric=>{
  const points=selection?metric.points.filter(p=>p.at>=selection.from&&p.at<=selection.to):metric.points;
  if(!points.length)return [];
  const total=points.reduce((sum,p)=>sum+p.value,0);
  const rate={key:metric.key,points,peak:peak(points),mean:total/points.length};
  const overview={...rate,points:metric.points,peak:selection?peak(metric.points):rate.peak};
  return [{rate,overview,label:metric.label,total}];
 });
 const current=rates.find(item=>item.rate.key===selected)??rates[0];
 if(!current)return null;
 const {rate,overview,label}=current;
 const title=rate.key==='tokens'?'每日 Token 总量':'每日'+label;
 return <div className="ci-analysis" data-metric={rate.key}>
  <div className="ci-metrics">
   {rates.map(({rate:item,label,total})=><button type="button" key={item.key}
    aria-pressed={item.key===rate.key} onClick={()=>setMetric(item.key)}>
    <span>{label}</span><strong>{metricText(format(item.key,total), metricColor(item.key,total))}</strong>
    <span>日均 {metricText(format(item.key,item.mean), metricColor(item.key,item.mean))}</span>
   </button>)}
  </div>
  <Trend key={rate.key} rate={rate} overview={overview} selection={selection} onSelect={onSelect}
   title={title}/>
 </div>;
}

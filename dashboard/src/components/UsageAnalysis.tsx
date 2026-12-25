import {useMemo, useState, type MouseEvent, type ReactNode} from 'react';
import {ChevronLeft, ChevronRight} from 'lucide-react';
import type {UsageRow} from './codex-usage-groups';
import {Dialog} from './Dialog';
import './UsageAnalysis.css';

const labels = {amount:'预估金额', quota:'分摊额度', tokens:'Token 总量'};
type Metric = keyof typeof labels;
type Totals = Record<Metric, number | null>;
type Entry = {label:string; path?:string; totals:Totals};
const metrics = Object.keys(labels) as Metric[];
const blank = ():Totals => ({amount:null,quota:null,tokens:null});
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
 if (key==='quota') return (value>0 && value<0.0001 ? '<0.0001' : quotaPoints.format(value))+' 点';
 return compact.format(value);
}

function entry(map:Map<string,Entry>, id:string, label:string, path?:string) {
 let item=map.get(id);
 if (!item) {
  item={label,path,totals:blank()};
  map.set(id,item);
 }
 return item.totals;
}

// The table passes a single filtered leaf per model. Never sum the parent a second time.
function summarize(rows:UsageRow[], hourly:boolean, apiMode:boolean) {
 const projects=new Map<string,Entry>(), models=new Map<string,Entry>(), series=new Map<number,Totals>();
 const totals=blank(), incomplete=new Set<Metric>();
 const available=metrics.filter(key=>!apiMode||key!=='quota');
 let undated=false;
 for (const row of rows) {
  const values:Totals={amount:(apiMode?row.api_cost?.amount:row.estimated_usd)??null,quota:row.actual_quota??null,tokens:row.tokens.total_tokens??null};
  const stamp=Date.parse(hourly?row.hour??'':row.date+'T00:00:00Z');
  if (!Number.isFinite(stamp)) {undated=true;continue;}
  const model=row.models?.[0]?.model;
  const project=row.project_name||row.cwd.split(/[\\/]/).filter(Boolean).pop()||'未归属';
  const targets=[totals,entry(projects,row.cwd,project,row.cwd),entry(models,model??'',model||'未知模型')];
  if (!series.has(stamp)) series.set(stamp,blank());
  targets.push(series.get(stamp)!);
  const coverage=apiMode?row.api_cost?.coverage:row.usd_coverage;
  if (coverage && coverage.covered<coverage.total) incomplete.add('amount');
  for (const key of available) {
   const n=values[key];
   if (n==null || !Number.isFinite(n) || n<0) {incomplete.add(key);continue;}
   for (const target of targets) target[key]=(target[key]??0)+n;
  }
 }
 const timeline=Array.from(series, ([at,values])=>({at,values})).sort((a,b)=>a.at-b.at);
 const rates=available.flatMap(key=>{
  // Use the same set of measured periods for bars, navigation and averages.
  const points=timeline.flatMap(({at,values})=>{
   const value=values[key];
   return value==null?[]:[{at,value}];
  });
  if (!points.length) return [];
  const peak=points.reduce((best,p)=>p.value>best.value?p:best);
  return [{key,points,mean:totals[key]!/points.length,peak}];
 });
 return {totals,rates,projects,models,incomplete,undated};
}

function Ranking({title,entries,metric,total,currency}:{currency?:string;title:string;entries:Map<string,Entry>;metric:Metric;total:number|null}) {
 const ranked=useMemo(()=>Array.from(entries.entries()).filter(([,item])=>item.totals[metric]!=null)
  .sort(([,a],[,b])=>b.totals[metric]!-a.totals[metric]!),[entries,metric]);
 const [offset,setOffset]=useState<number|null>(null);
 const pageSize=50;
 const start=Math.min(offset??0,Math.max(0,Math.ceil(ranked.length/pageSize)-1)*pageSize);
 function shares(limit:number,from=0) {
  if (!total) return <p className="ci-muted">暂无可计算的占比</p>;
  return ranked.slice(from,from+limit).map(([key,item])=>{
   const value=item.totals[metric]!;
   const percent=100*value/total;
   return <div key={key} className="ci-share">
    <span title={item.path||item.label}>{item.label}</span>
    <div aria-hidden="true"><i style={{width:percent+'%'}}/></div>
    <span>{format(metric,value,currency)}</span><span>{percent>0&&percent<0.1?'<0.1':percent.toFixed(1)}%</span>
   </div>;
  });
 }
 return <section aria-label={title} className="ci-ranking">
  <header><h4>{title}</h4>
   {!!total&&ranked.length>6&&<button className="ci-link" aria-haspopup="dialog" onClick={()=>setOffset(0)}>
    查看全部 {ranked.length} 项
   </button>}
  </header>
  {shares(6)}
  {offset!==null&&<Dialog title={title} appearance="manager" size="image" width={640} maxHeight="80dvh" onClose={()=>setOffset(null)}>
   <div className="ci-ranking-detail" data-metric={metric}>
    <p>{labels[metric]} · {format(metric,total,currency)} · 共 {ranked.length} 项</p>
    {ranked.length>pageSize&&<div className="ci-period">
     <button aria-label="上一页" disabled={!start} onClick={()=>setOffset(start-pageSize)}><ChevronLeft size={15}/></button>
     {start+1} – {Math.min(start+pageSize,ranked.length)}
     <button aria-label="下一页" disabled={start+pageSize>=ranked.length} onClick={()=>setOffset(start+pageSize)}><ChevronRight size={15}/></button>
    </div>}
    {shares(pageSize,start)}
   </div>
  </Dialog>}
 </section>;
}

type Rate=ReturnType<typeof summarize>['rates'][number];
function Trend({rate,hourly,timezone,currency}:{currency?:string;rate:Rate;hourly:boolean;timezone:string}) {
 const {key:metric,points,peak,mean}=rate;
 const count=points.length;
 const [cursor,setCursor]=useState<number|null>(null);
 const [offset,setOffset]=useState(0);
 const capacity=hourly?72:180;
 const date=useMemo(()=>new Intl.DateTimeFormat('sv-SE',{
  timeZone:hourly?timezone:'UTC',year:'numeric',month:'2-digit',day:'2-digit',
  ...(hourly?{hour:'2-digit',minute:'2-digit',hourCycle:'h23'}:{}),
 }),[hourly,timezone]);
 const page=Math.min(offset,Math.floor((count-1)/capacity));
 const end=count-page*capacity;
 const start=Math.max(0,end-capacity);
 const visible=points.slice(start,end);
 const size=visible.length;
 const index=Math.min(size-1,cursor??size-1);
 const {at,value}=visible[index];
 const maximum=peak.value;
 const scale=10**Math.floor(Math.log10(maximum||1));
 const top=Math.ceil((maximum||1)/scale*2)/2*scale;
 const label=date.format(at)+' · '+format(metric,value,currency);
 const ticks=Math.min(size,5);
 const selectPeriod=(event:MouseEvent<HTMLDivElement>)=>{
  const rect=event.currentTarget.getBoundingClientRect();
  setCursor(Math.max(0,Math.min(size-1,Math.floor((event.clientX-rect.left)*size/rect.width))));
 };
 const move=(n:number)=>{setOffset(page+n);setCursor(null);};
 return <section className="ci-trend" aria-label="消耗趋势">
  <header><h4>{hourly?'每小时':'每日'}消耗 · {metric==='quota'?'百分点':metric==='amount'?(currency||'币种未提供'):'Token'}</h4>
   <span className="ci-average">均值 {format(metric,mean,currency)} · {count} {hourly?'小时':'天'}</span>
   <span>峰值 {format(metric,maximum,currency)} · {date.format(peak.at)}</span>
   {count>capacity&&<div className="ci-period">
    <button aria-label="上一段时间" disabled={start===0} onClick={()=>move(1)}><ChevronLeft size={15}/></button>
    {date.format(visible[0].at)} 至 {date.format(visible[size-1].at)}
    <button aria-label="下一段时间" disabled={!page} onClick={()=>move(-1)}><ChevronRight size={15}/></button>
   </div>}
   {count<=capacity&&size>1&&<span>{date.format(visible[0].at)} 至 {date.format(visible[size-1].at)}</span>}
   <strong>{label}</strong>
  </header>
  <div className="ci-chart">
   <div className="ci-scale">{[1,.75,.5,.25,0].map(n=><span key={n}>{axis.format(top*n)}</span>)}</div>
   <div className="ci-plot" role="slider" tabIndex={0} aria-label="选择时段查看消耗" aria-valuemin={1} aria-valuemax={size}
    aria-valuenow={index+1} aria-valuetext={label}
    onPointerMove={selectPeriod} onClick={selectPeriod}
    onKeyDown={e=>{
     const target=({ArrowRight:index+1,ArrowUp:index+1,ArrowLeft:index-1,ArrowDown:index-1,Home:0,End:size-1} as Record<string,number>)[e.key];
     if(target!=null){e.preventDefault();setCursor(Math.max(0,Math.min(size-1,target)));}
    }}>
    {[0,25,50,75,100].map(n=><i key={n} style={{bottom:n+'%'}}/>)}
    {visible.map(({at,value},slot)=>
     <b key={at} data-current={slot===index} data-zero={value===0} style={{left:100*(slot+.5)/size+'%',width:76/size+'%',height:100*value/top+'%'}}/>
    )}
    <div className="ci-mean" style={{bottom:100*mean/top+'%'}}/>
    <div className="ci-crosshair" style={{left:100*(index+.5)/size+'%'}}/>
    <div className="ci-ticks" data-dense={size>10||hourly&&size>4}>{Array.from({length:ticks},(_,i)=>{
     const slot=Math.round(i*(size-1)/Math.max(ticks-1,1));
     const t=visible[slot].at;
     return <span key={t} style={{left:100*(slot+.5)/size+'%'}}>{date.format(t).slice(5)}</span>;
    })}</div>
   </div>
  </div>
 </section>;
}

export function UsageAnalysis({rows,hourly,timezone,gaps,partial,empty,apiMode,currency}:{
 apiMode:boolean;currency?:string;
 rows:UsageRow[];hourly:boolean;timezone:string;gaps?:number;partial?:boolean;empty:ReactNode;
}) {
 const summary=useMemo(()=>summarize(rows,hourly,apiMode),[rows,hourly,apiMode]);
 const [selected,setMetric]=useState<Metric>('amount');
 if (!rows.length) return <p className="ci-muted">{empty}</p>;
 const {rates,totals,incomplete}=summary;
 const rate=rates.find(item=>item.key===selected)??rates[0];
 if (!rate) return <p className="ci-no-chart">此范围暂无可统计的用量数据</p>;
 const metric=rate.key;
 const hasPartial=rates.some(({key})=>incomplete.has(key));
 const hasGaps=!apiMode&&!!gaps;
 return <div className="ci-analysis" data-metric={metric}>
  <div className="ci-metrics">
   {rates.map(({key,mean})=><button key={key} aria-pressed={metric===key} onClick={()=>setMetric(key)}>
    <span>{labels[key]}{incomplete.has(key)&&totals[key]!=null?' *':''}</span>
    <strong>{format(key,totals[key],currency)}</strong>
    <span>{hourly?'小时均值':'日均'} {format(key,mean,currency)}</span>
   </button>)}
  </div>
  {(partial||hasPartial||hasGaps||summary.undated)&&<div className="ci-muted" role="status">
   {partial&&'报表不完整。'}{hasPartial&&'部分指标缺失，* 仅统计已知用量。'}{hasGaps&&'部分额度时段未覆盖。'}{summary.undated&&'已排除时间未知的记录。'}
  </div>}
  <Trend key={[metric,hourly,rate.points[0]?.at,rate.points.at(-1)?.at].join('-')} rate={rate} currency={currency} hourly={hourly} timezone={timezone}/>
  <div className="ci-rankings">
   <Ranking currency={currency} title="项目占比" entries={summary.projects} metric={metric} total={totals[metric]}/>
   <Ranking currency={currency} title="模型占比" entries={summary.models} metric={metric} total={totals[metric]}/>
  </div>
  <p className="ci-muted">按 {timezone} 统计。横轴和统计只包含有读数的{hourly?'小时':'日期'}，含未结束时段。占比以筛选后该指标的已知总量为基数。{apiMode?'金额按 API 报表费率估算，实际扣费以钱包为准。':'金额按 API 费率估算，非实际账单。周额度按同期预估金额分摊，1 点为 1 个百分点。'}</p>
 </div>;
}

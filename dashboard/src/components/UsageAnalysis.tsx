import {useMemo, useState, type MouseEvent, type ReactNode} from 'react';
import {ChevronLeft, ChevronRight} from 'lucide-react';
import type {UsageRow} from './codex-usage-groups';
import './UsageAnalysis.css';

const labels = {usd:'预估金额', quota:'分摊额度', tokens:'Token 总量'};
type Metric = keyof typeof labels;
type Totals = Record<Metric, number | null>;
type Entry = {label:string; path?:string; totals:Totals};
const metrics = Object.keys(labels) as Metric[];
const blank = ():Totals => ({usd:null,quota:null,tokens:null});
const dollars = new Intl.NumberFormat('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const compact = new Intl.NumberFormat('en-US',{notation:'compact',maximumFractionDigits:2});
const axis = new Intl.NumberFormat('en-US',{notation:'compact',maximumSignificantDigits:4});
const points = new Intl.NumberFormat('en-US',{maximumFractionDigits:4});

function format(key:Metric, value:number|null) {
 if (value==null) return '—';
 if (key==='usd') return value>0 && value<0.01 ? '<$0.01' : '$'+dollars.format(value);
 if (key==='quota') return (value>0 && value<0.0001 ? '<0.0001' : points.format(value))+' 点';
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
function summarize(rows:UsageRow[], hourly:boolean) {
 const projects=new Map<string,Entry>(), models=new Map<string,Entry>(), series=new Map<number,Totals>();
 const totals=blank(), incomplete=new Set<Metric>();
 let undated=false;
 for (const row of rows) {
  const values:Totals={usd:row.estimated_usd??null,quota:row.actual_quota??null,tokens:row.tokens.total_tokens??null};
  const stamp=Date.parse(hourly?row.hour??'':row.date+'T00:00:00Z');
  const model=row.models?.[0]?.model;
  const project=row.project_name||row.cwd.split(/[\\/]/).filter(Boolean).pop()||'未归属';
  const targets=[totals,entry(projects,row.cwd,project,row.cwd),entry(models,model??'',model||'未知模型')];
  if (Number.isFinite(stamp)) {
   if (!series.has(stamp)) series.set(stamp,blank());
   targets.push(series.get(stamp)!);
  } else undated=true;
  if (row.usd_coverage && row.usd_coverage.covered<row.usd_coverage.total) incomplete.add('usd');
  for (const key of metrics) {
   const n=values[key];
   if (n==null || !Number.isFinite(n) || n<0) {incomplete.add(key);continue;}
   for (const target of targets) target[key]=(target[key]??0)+n;
  }
 }
 const timeline=Array.from(series, ([at,values])=>({at,values})).sort((a,b)=>a.at-b.at);
 const rates=metrics.map(key=>{
  let count=0, total=0, peak=timeline[0];
  for (const point of timeline) {
   const value=point.values[key];
   if (value==null) continue;
   if (!count || value>peak.values[key]!) peak=point;
   count++;
   total+=value;
  }
  return {key,count,mean:count?total/count:null,peak:count?peak.at:null};
 });
 return {totals,rates,timeline,projects,models,incomplete,undated};
}

type Summary = ReturnType<typeof summarize>;
function Ranking({title,entries,metric,total}:{title:string;entries:Map<string,Entry>;metric:Metric;total:number|null}) {
 const ranked=useMemo(()=>Array.from(entries.entries()).filter(([,item])=>item.totals[metric]!=null)
  .sort(([,a],[,b])=>b.totals[metric]!-a.totals[metric]!),[entries,metric]);
 const [expanded,setExpanded]=useState(false);
 const limit=expanded?50:6;
 return <section aria-label={title} className="ci-ranking">
  <header><h4>{title}</h4>
   {ranked.length>6&&<button className="ci-link" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
    {expanded?'收起':ranked.length>50?'查看前 50 项':'查看全部 '+ranked.length+' 项'}
   </button>}
  </header>
  {!total?<p className="ci-muted">暂无可计算的占比</p>:ranked.slice(0,limit).map(([key,item])=>{
   const value=item.totals[metric]!;
   const percent=100*value/total;
   return <div key={key} className="ci-share">
    <span title={item.path||item.label}>{item.label}</span>
    <div aria-hidden="true"><i style={{width:percent+'%'}}/></div>
    <span>{format(metric,value)}</span><span>{percent>0&&percent<0.1?'<0.1':percent.toFixed(1)}%</span>
   </div>;
  })}
 </section>;
}

type TrendProps={summary:Summary; metric:Metric; hourly:boolean; timezone:string};
function Trend({summary,metric,hourly,timezone}:TrendProps) {
 const {timeline,rates}=summary;
 const {mean,peak,count}=rates.find(rate=>rate.key===metric)!;
 const [cursor,setCursor]=useState<number|null>(null);
 const [offset,setOffset]=useState(0);
 const step=hourly?3600000:86400000;
 const capacity=hourly?72:180;
 const first=timeline[0]?.at, last=timeline.at(-1)?.at;
 const date=useMemo(()=>new Intl.DateTimeFormat('sv-SE',{
  timeZone:hourly?timezone:'UTC',year:'numeric',month:'2-digit',day:'2-digit',
  ...(hourly?{hour:'2-digit',minute:'2-digit',hourCycle:'h23'}:{}),
 }),[hourly,timezone]);
 if (mean==null || first==null || last==null || peak==null) return <p className="ci-no-chart">
  {metric==='quota'?'此范围暂无可分摊的额度数据':'此范围暂无可绘制的趋势数据'}
 </p>;
 const page=Math.min(offset,Math.floor((last-first)/step/capacity));
 const end=last-page*capacity*step;
 const start=Math.max(first,end-(capacity-1)*step);
 const size=Math.round((end-start)/step)+1;
 const index=Math.min(size-1,cursor??size-1);
 const at=start+index*step;
 const visible=timeline.filter(point=>point.at>=start&&point.at<=end);
 const value=visible.find(point=>point.at===at)?.values[metric];
 const maximum=timeline.find(point=>point.at===peak)!.values[metric]!;
 const scale=10**Math.floor(Math.log10(maximum||1));
 const top=Math.ceil((maximum||1)/scale*2)/2*scale;
 const label=date.format(at)+' · '+(value==null?'暂无数据':format(metric,value));
 const ticks=Math.min(size,5);
 const selectPeriod=(event:MouseEvent<HTMLDivElement>)=>{
  const rect=event.currentTarget.getBoundingClientRect();
  setCursor(Math.max(0,Math.min(size-1,Math.floor((event.clientX-rect.left)*size/rect.width))));
 };
 const move=(n:number)=>{setOffset(page+n);setCursor(null);};
 return <section className="ci-trend" aria-label="消耗趋势">
  <header><h4>{hourly?'每小时':'每日'}消耗 · {metric==='quota'?'百分点':metric==='usd'?'USD':'Token'}</h4>
   <span className="ci-average">均值 {format(metric,mean)} · {count} {hourly?'小时':'天'}</span>
   <span>峰值 {format(metric,maximum)} · {date.format(peak)}</span>
   {last-first>=capacity*step&&<div className="ci-period">
    <button aria-label="上一段时间" disabled={start===first} onClick={()=>move(1)}><ChevronLeft size={15}/></button>
    {date.format(start)} 至 {date.format(end)}
    <button aria-label="下一段时间" disabled={!page} onClick={()=>move(-1)}><ChevronRight size={15}/></button>
   </div>}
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
    {visible.map(point=>{
     const n=point.values[metric];
     if (n==null) return null;
     const slot=Math.round((point.at-start)/step);
     return <b key={point.at} data-current={slot===index} data-zero={n===0} style={{left:100*(slot+.5)/size+'%',width:76/size+'%',height:100*n/top+'%'}}/>;
    })}
    <div className="ci-mean" style={{bottom:100*mean/top+'%'}}/>
    <div className="ci-crosshair" style={{left:100*(index+.5)/size+'%'}}/>
    <div className="ci-ticks" data-dense={size>10}>{Array.from({length:ticks},(_,i)=>{
     const slot=Math.round(i*(size-1)/Math.max(ticks-1,1));
     const t=start+slot*step;
     return <span key={t} style={{left:100*(slot+.5)/size+'%'}}>{date.format(t).slice(5)}</span>;
    })}</div>
   </div>
  </div>
 </section>;
}

export function UsageAnalysis({rows,hourly,timezone,gaps,partial,empty}:{
 rows:UsageRow[];hourly:boolean;timezone:string;gaps?:number;partial?:boolean;empty:ReactNode;
}) {
 const summary=useMemo(()=>summarize(rows,hourly),[rows,hourly]);
 const [metric,setMetric]=useState<Metric>('usd');
 if (!rows.length) return <p className="ci-muted">{empty}</p>;
 const {rates,totals,incomplete,timeline}=summary;
 return <div className="ci-analysis" data-metric={metric}>
  <div className="ci-metrics">
   {rates.map(({key,mean})=><button key={key} aria-pressed={metric===key} onClick={()=>setMetric(key)}>
    <span>{labels[key]}{incomplete.has(key)&&totals[key]!=null?' *':''}</span>
    <strong>{format(key,totals[key])}</strong>
    <span>{hourly?'小时均值':'日均'} {format(key,mean)}</span>
   </button>)}
  </div>
  {(partial||incomplete.size>0||!!gaps||summary.undated)&&<div className="ci-muted" role="status">
   {partial&&'报表不完整。'}{incomplete.size>0&&'部分指标缺失，* 仅统计已知用量。'}{!!gaps&&'部分额度时段未覆盖。'}{summary.undated&&'时间未知的记录仅计入总量和占比。'}
  </div>}
  <Trend key={hourly+'-'+timeline[0]?.at+'-'+timeline.at(-1)?.at} summary={summary} metric={metric} hourly={hourly} timezone={timezone}/>
  <div className="ci-rankings">
   <Ranking title="项目占比" entries={summary.projects} metric={metric} total={totals[metric]}/>
   <Ranking title="模型占比" entries={summary.models} metric={metric} total={totals[metric]}/>
  </div>
  <p className="ci-muted">按 {timezone} 统计。均值只计有读数的{hourly?'小时':'日期'}，含未结束时段。占比以筛选后该指标的已知总量为基数。金额按 API 费率估算，非实际账单。周额度按同期预估金额分摊，1 点为 1 个百分点。</p>
 </div>;
}

import {metricText} from './metric-text';
import {metricColor,tokenColor,tokenMetric} from '../lib/usage-color';
import {useEffect,useId,useLayoutEffect,useRef,useState,type RefObject} from 'react';
import {createPortal} from 'react-dom';
import {TableFrame} from './table/DataTable';
import {Loader2} from 'lucide-react';
import type {BoundaryUsage} from '../lib/api';
import {estimatedServerNow} from '../lib/display-clock';
import {formatConversationTimestamp} from '../lib/conversation-timing';
import {cacheHitColor,recordedCachePercent,totalInputTokens,uncachedInputTokens} from '../lib/session-metadata';
import {estimatedCostColor,formatConversationCost,formatEstimatedTokenCost} from './estimated-token-cost';

const labels={new:'新开会话',brief:'简要压缩',compact:'压缩',switch:'会话切换'};
const count=new Intl.NumberFormat('en').format;
const decimal=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2}).format;
const percent=new Intl.NumberFormat('en',{style:'percent',maximumFractionDigits:1}).format;
const contextScale=250_000;

function BoundaryTokens({value,windowSize,segment=false}:{
  value?:number|null; windowSize?:number|null; segment?:boolean;
}){
  if(value==null||!Number.isFinite(value)||value<0)return <>—</>;
  const limit=windowSize&&Number.isFinite(windowSize)&&windowSize>0?windowSize:null;
  const occupancy=limit?value/limit:null;
  const color=tokenColor(value,limit??(segment?undefined:contextScale));
  return <span className="session-boundary-tokens"
    title={limit?`上下文窗口 ${count(limit)} Token`:undefined}>
    {metricText(count(value),color)}{occupancy!=null&&<> ({metricText(percent(occupancy),color)})</>}
  </span>;
}

function Stopwatch({start}:{start:number}){
  const [now,setNow]=useState(estimatedServerNow);
  useEffect(()=>{
    const timer=setInterval(()=>setNow(estimatedServerNow()),1000);
    return ()=>clearInterval(timer);
  },[]);
  return <span aria-live="off">{Math.max(0,Math.floor((now-start)/1000))} 秒</span>;
}

function SegmentDetails({usage,anchor,id}:{usage:BoundaryUsage;anchor:RefObject<HTMLDivElement|null>;id:string}){
  const panel=useRef<HTMLDivElement>(null);
  useLayoutEffect(()=>{
    const node=panel.current!;
    if(!anchor.current)return;
    const rect=anchor.current.getBoundingClientRect();
    const left=Math.max(8,Math.min(innerWidth-node.offsetWidth-8,rect.left+(rect.width-node.offsetWidth)/2));
    const above=rect.top>innerHeight-rect.bottom;
    node.style.left=left+'px';
    node.style.maxHeight=Math.max(0,(above?rect.top:innerHeight-rect.bottom)-8)+'px';
    if(above)node.style.bottom=innerHeight-rect.top+'px';
    else node.style.top=rect.bottom+'px';
  },[anchor]);
  const {tokens,costs}=usage;
  const hit=recordedCachePercent(tokens);
  const rows=[
    ['合计',usage.total_tokens,'amount'],
    ['未缓存输入',uncachedInputTokens(tokens),'input'],
    ['缓存命中',tokens?.cached_input_tokens,'cache'],
    ['输出',tokens?.output_tokens,'output'],
    ['其中推理',tokens?.reasoning_output_tokens,'reasoning'],
  ] as const;
  const input=totalInputTokens(tokens);
  const partial=!usage.complete||costs.some(cost=>!cost.complete);
  return createPortal(<div className="session-segment-details" ref={panel} id={id} role="tooltip">
    <div className="session-segment-heading"><strong>本段用量</strong>
      <span className="session-chat-tool-counts">{[usage.requests!=null&&usage.requests+' 轮请求',
        usage.tool_calls!=null&&usage.tool_calls+' 次工具调用'].filter(Boolean).join(' · ')}</span>
    </div>
    <TableFrame label="本段用量" fitWidth pagination={false} tableClassName="segment-usage" header={<>
        <th>分类</th><th>Token</th>
        {costs.map((cost,i)=><th key={i}>预计 {cost.unit==='credits'?'USD 等值':cost.unit}</th>)}
    </>}>
      {rows.map(([name,value,field])=><tr key={field}>
        <th scope="row">{name}</th><td>{metricText(value==null?'—':count(value), metricColor(tokenMetric(field),value))}</td>
        {costs.map((cost,i)=>{
          const amount=field==='amount'?cost.amount:cost.breakdown?.[field];
          return <td key={i} className={'session-chat-estimated-cost'+(field==='amount'?' session-chat-estimated-cost--total':'')}>
            {metricText(formatEstimatedTokenCost(amount,cost.unit,!cost.complete||!usage.complete), estimatedCostColor(amount,cost.unit))}
          </td>;
        })}
      </tr>)}
    </TableFrame>
    <div className="session-segment-cache">
      <span>总输入 {input==null?'—':count(input)} Token</span>
      <span>缓存率 <strong className="session-chat-cache-hit">{metricText(hit==null?'—':decimal(hit)+'%', cacheHitColor(hit))}</strong></span>
    </div>
    <div className="session-segment-note">输出已含推理，合计只计一次。{partial&&' * 仅覆盖部分用量或费用。'}
      {costs.some(cost=>cost.unit==='credits')&&' 25 Credits 折算 1 USD。'}
    </div>
  </div>,document.body);
}

export function ConversationBoundary({kind,timestamp,duration_ms,usage,startedAt,before_tokens:before,after_tokens:after,before_window,after_window,archived}:{
  kind:keyof typeof labels; timestamp?:string|null; duration_ms?:number|null;
  usage?:BoundaryUsage; startedAt?:number; before_tokens?:number|null; after_tokens?:number|null;
  before_window?:number|null; after_window?:number|null; archived?:boolean;
}){
  const pending=startedAt!=null;
  const label=pending?'正在'+labels[kind]+'…':labels[kind];
  const from=before??usage?.before_tokens, to=after??usage?.after_tokens;
  const quota=usage?.estimated_quota_percent;
  const details=!pending&&usage?.tokens?usage:null;
  const id=useId();
  const anchor=useRef<HTMLDivElement>(null);
  const [open,setOpen]=useState(false);
  useEffect(()=>{
    if(!open)return;
    const close=()=>setOpen(false);
    const outside=(e:Event)=>{
      const target=e.target;
      if(target instanceof Node&&document.getElementById(id)?.contains(target))return;
      if(e.type==='pointerdown'&&target instanceof Node&&anchor.current?.contains(target))return;
      close();
    };
    const key=(e:KeyboardEvent)=>{if(e.key==='Escape')close();};
    document.addEventListener('keydown',key);
    document.addEventListener('pointerdown',outside,true);
    window.addEventListener('scroll',outside,true);
    window.addEventListener('resize',close);
    return ()=>{
      document.removeEventListener('keydown',key);
      document.removeEventListener('pointerdown',outside,true);
      window.removeEventListener('scroll',outside,true);
      window.removeEventListener('resize',close);
    };
  },[open,id]);
  const show=()=>setOpen(true);
  const total=usage?.total_tokens!=null
    ? <>本段 <BoundaryTokens value={usage.total_tokens} segment/> Token{!usage.complete&&'（部分）'}</>
    : '本段用量';

  return <div className="session-chat-boundary" role="separator" aria-label={label}
    data-archive-item={archived?'':undefined} data-pending={pending||undefined}>
    <div className="session-chat-boundary-info" ref={anchor}
      onMouseEnter={details?show:undefined} onMouseLeave={()=>setOpen(false)}>
      <span className="session-chat-boundary-title" aria-live="polite">
        {pending&&<Loader2 size={12} className="animate-spin motion-reduce:animate-none" aria-hidden/>}
        <span>{label}</span>
      </span>
      {pending?<Stopwatch start={startedAt}/>:duration_ms!=null&&<span>
        {duration_ms>0&&duration_ms<10?'<0.01':decimal(duration_ms/1000)} 秒
      </span>}
      {(from!=null||to!=null||usage||kind==='brief'||kind==='new')&&<span title={details?undefined:'优先显示原生上下文读数，缺失时参考分界前最后请求总量和分界后首次请求输入量'}>
        上下文 <BoundaryTokens value={from} windowSize={before_window}/> → <BoundaryTokens value={to} windowSize={after_window}/> Token
      </span>}
      {details?<button type="button" className="session-segment-trigger" aria-label="查看本段用量明细"
        aria-describedby={open?id:undefined} aria-expanded={open}
        onFocus={show} onClick={show} onBlur={()=>setOpen(false)}>{total}</button>
        :usage?.total_tokens!=null&&<span title="上次分界后已记录的请求总量，含重复上下文">{total}</span>}
      {open&&details&&<SegmentDetails usage={details} anchor={anchor} id={id}/>}
      {usage?.costs.map(cost=>cost.amount!=null&&<span key={cost.unit+cost.basis}
        title={details?undefined:cost.unit==='credits'?'按 25 Credits 折算 1 USD，星号表示估算不完整':'星号表示估算不完整'}>
        预计 <strong className="session-chat-estimated-cost session-chat-estimated-cost--total">
          {metricText(formatConversationCost({...cost,complete:cost.complete&&usage.complete}), estimatedCostColor(cost.amount,cost.unit))}
        </strong> {cost.unit==='credits'?'USD 等值':cost.unit}
      </span>)}
      {quota!=null&&<span title={details?undefined:'按本段已匹配请求的预估金额占覆盖小时内账号总金额的比例分摊周额度'}>
        预计周额度 {metricText(quota>0&&quota<0.01?'<0.01':decimal(quota), metricColor('quota',quota))}%
      </span>}
      {timestamp&&<time dateTime={timestamp}>{formatConversationTimestamp(timestamp)}</time>}
    </div>
  </div>;
}

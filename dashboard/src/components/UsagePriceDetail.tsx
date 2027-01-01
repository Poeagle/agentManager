import {metricText} from './metric-text';
import {formatUsageTokens} from './usage-report-data';
import {metricColor,tokenMetric} from '../lib/usage-color';
import {useEffect,useId,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import type {ConversationCostEstimate,UsageTariffGroup} from '../lib/api';
import {TableFrame} from './table/DataTable';
import {estimatedCostColor,estimatedTokenAmount} from './estimated-token-cost';

const labels={total:'合计',input:'未缓存输入',cache:'缓存命中',reasoning:'推理',output:'输出'};
type Field=keyof typeof labels;
const decimal=new Intl.NumberFormat('en',{maximumSignificantDigits:14}).format;
const count=(n:number|null|undefined)=>n==null||n<0?'—':decimal(n);
function money(n:number|null|undefined,unit:string) {
  const value=estimatedTokenAmount(n,unit);
  return value ? `${decimal(value.amount)} ${value.unit}` : '—';
}

type Counter=keyof UsageTariffGroup['tokens'];
type Rate=keyof UsageTariffGroup['rates'];
const categories:Record<Exclude<Field,'total'>,readonly [string,Counter,Rate][]> = {
  input:[['输入','input','input'],['写入 5m','write5','cache_write_5m'],['写入 1h','write60','cache_write_1h']],
  cache:[['缓存','cache','cached']],
  output:[['输出','output','output']],
  reasoning:[['推理','reasoning','output']],
};
const totalCategories=[...categories.input,...categories.cache,...categories.output];

function range(groups:UsageTariffGroup[],read:(group:UsageTariffGroup)=>number|null|undefined){
  let min=Infinity,max=-Infinity;
  for(const group of groups){
    const value=read(group);
    if(value==null||!Number.isFinite(value)||value<0)return '—';
    min=Math.min(min,value);
    max=Math.max(max,value);
  }
  return min===max?decimal(min):decimal(min)+'–'+decimal(max);
}

function tariffLines(groups:UsageTariffGroup[],field:Field,unit:string){
  const rows=field==='total'?totalCategories:categories[field];
  return rows.flatMap(([name,key,rate])=>{
    const active=groups.filter(group=>group.tokens[key]!==0);
    if(!active.length&&(key==='write5'||key==='write60'))return [];
    // Price each recorded group before summing. A changed rate or multiplier
    // must never be applied retroactively to earlier requests.
    let tokens:number|null=0,amount:number|null=0;
    for(const group of active){
      const n=group.tokens[key],price=group.rates[rate];
      tokens=tokens==null||n==null?null:tokens+n;
      amount=amount==null||price==null||n==null?null:amount+n*price*group.multiplier/1e6;
    }
    const price=range(active.length?active:groups,g=>estimatedTokenAmount(g.rates[rate],unit)?.amount);
    return [{key,name,tokens,price,amount:estimatedTokenAmount(amount,unit)?.amount}];
  });
}

function CostDetail({field,cost,name,tokens,cachePercent}:Pick<Props,'field'|'tokens'|'cachePercent'> & {cost:ConversationCostEstimate;name:string}){
  const {unit,tariffs}=cost;
  const amount=field==='total'?cost.amount:cost.breakdown?.[field];
  const lines=tariffs?.length?tariffLines(tariffs,field,unit):[];
  const models=new Set(tariffs?.map(group=>group.model));
  const currency=unit==='credits'?'USD':unit;
  return <>
    <div className="session-segment-heading usage-price-summary">
      <strong>{name}</strong><span>{metricText(formatUsageTokens(tokens), metricColor(tokenMetric(field),tokens))} Token</span>
      <strong title="本项预估金额" className={'session-chat-estimated-cost'+(field==='total'?' session-chat-estimated-cost--total':'')}>{metricText(money(amount,unit), estimatedCostColor(amount,unit))}</strong>
    </div>
    {tariffs?.length ? <>
      <div className="usage-price-model">
        <strong>{tariffs[0].model}{models.size>1&&` 等 ${models.size} 个模型`}</strong>
        <span className="session-chat-tool-counts">{formatUsageTokens(tariffs.reduce((sum,group)=>sum+group.requests,0))} 轮</span>
        <span>倍率 ×{range(tariffs,g=>g.multiplier)}</span>
      </div>
      {lines.length===1?<div className="session-segment-heading">
        <span>单价 / 百万 Token</span><span>{lines[0].price} {currency}</span>
      </div>:<TableFrame label="预估金额明细" fitWidth pagination={false} tableClassName="usage-price-table"
        header={<><th>项目</th><th>Token</th><th>单价/百万</th><th>预估 ({currency})</th></>}>
        {lines.map(line=><tr key={line.key}>
          <th scope="row">{line.name}{line.key==='cache'&&cachePercent!=null&&
            <> ({metricText(cachePercent.toFixed(2),metricColor('cacheRate',cachePercent))}%)</>}</th>
          <td>{metricText(formatUsageTokens(line.tokens), metricColor(tokenMetric(field),line.tokens))}</td><td>{line.price}</td>
          <td className="session-chat-estimated-cost">{metricText(count(line.amount), metricColor('amount',line.amount))}</td>
        </tr>)}
      </TableFrame>}
    </> : <div className="session-segment-note">模型单价、倍率未记录</div>}
  </>;
}

interface Props {
  field:Field;
  tokens:number|null|undefined;
  cachePercent:number|null;
  costs:ConversationCostEstimate[];
  complete:boolean;
  note?:string;
  children:ReactNode;
}
export function UsagePriceDetail({field,tokens,cachePercent,costs,complete,note,children}:Props){
  const id=useId(),anchor=useRef<HTMLSpanElement>(null),panel=useRef<HTMLDivElement>(null);
  const [open,setOpen]=useState(false);
  const name=field==='input'&&note?'总输入':labels[field];
  useLayoutEffect(()=>{
    if(!open||!anchor.current||!panel.current)return;
    const rect=anchor.current.getBoundingClientRect(),node=panel.current;
    const above=rect.top>innerHeight-rect.bottom;
    node.style.left=Math.max(8,Math.min(innerWidth-node.offsetWidth-8,rect.left+(rect.width-node.offsetWidth)/2))+'px';
    node.style.maxHeight=Math.max(0,(above?rect.top:innerHeight-rect.bottom)-8)+'px';
    node.style.top=above?'auto':rect.bottom+'px';
    node.style.bottom=above?innerHeight-rect.top+'px':'auto';
  },[open,costs]);
  useEffect(()=>{
    if(!open)return;
    const outside=(event:Event)=>{
      if(event.target instanceof Node && (anchor.current?.contains(event.target)||panel.current?.contains(event.target)))return;
      setOpen(false);
    };
    const escape=(event:KeyboardEvent)=>{if(event.key==='Escape')setOpen(false);};
    document.addEventListener('keydown',escape);
    document.addEventListener('pointerdown',outside,true);
    window.addEventListener('scroll',outside,true);
    window.addEventListener('resize',outside);
    return ()=>{
      document.removeEventListener('keydown',escape);
      document.removeEventListener('pointerdown',outside,true);
      window.removeEventListener('scroll',outside,true);
      window.removeEventListener('resize',outside);
    };
  },[open]);
  return <span ref={anchor} data-usage={field} title="" tabIndex={0} role="button"
    aria-label={`${name} ${count(tokens)} Token`} aria-describedby={open?id:undefined}
    onFocus={()=>setOpen(true)} onBlur={()=>setOpen(false)} onMouseEnter={()=>setOpen(true)} onMouseLeave={()=>setOpen(false)}
    onClick={event=>{event.preventDefault();event.stopPropagation();setOpen(true);}}
    onKeyDown={event=>{if(event.key==='Enter'||event.key===' '){event.preventDefault();event.stopPropagation();setOpen(true);}}}>
    {children}
    {open&&createPortal(<div className="session-segment-details usage-price-details" ref={panel} role="tooltip" id={id}>
      {costs.length?costs.map((cost,index)=><CostDetail key={index} cost={cost} field={field} name={name} tokens={tokens} cachePercent={cachePercent}/>):<>
        <div className="session-segment-heading"><strong>{name}</strong><span>{metricText(formatUsageTokens(tokens), metricColor(tokenMetric(field),tokens))} Token</span></div>
        <div>模型单价、倍率及金额未记录</div>
      </>}
      {note&&<div className="session-segment-note">{note}</div>}
      {(!complete||costs.some(cost=>!cost.complete))&&<div className="session-segment-note">仅覆盖已记录的用量或费用</div>}
    </div>,document.body)}
  </span>;
}

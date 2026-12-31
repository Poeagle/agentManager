import {useEffect,useId,useLayoutEffect,useRef,useState,type ReactNode} from 'react';
import {createPortal} from 'react-dom';
import type {ConversationCostEstimate,UsageTariffGroup} from '../lib/api';
import {estimatedTokenAmount} from './estimated-token-cost';

const labels={total:'合计',input:'未缓存输入',cache:'缓存命中',reasoning:'推理',output:'输出'};
type Field=keyof typeof labels;
const decimal=new Intl.NumberFormat('en',{maximumSignificantDigits:14}).format;
const count=(n:number|null|undefined)=>n==null||n<0?'—':decimal(n);
function money(n:number|null|undefined,unit:string) {
  const value=estimatedTokenAmount(n,unit);
  return value ? `${decimal(value.amount)} ${value.unit}` : '—';
}

function tariffLines({rates,tokens:t,multiplier}:UsageTariffGroup,field:Field){
  const lines:Array<{name:string;tokens:number|null;price:number|null;amount:number|null}>=[];
  function line(name:string,tokens:number|null,price:number|null|undefined){
    lines.push({name,tokens,price:price??null,amount:price==null||tokens==null?null:tokens*price*multiplier/1e6});
  }
  if(field==='total'||field==='input'){
    line('输入',t.input,rates.input);
    if(t.write5)line('写入 5m',t.write5,rates.cache_write_5m);
    if(t.write60)line('写入 1h',t.write60,rates.cache_write_1h);
  }
  if(field==='total'||field==='cache')line('缓存',t.cache,rates.cached);
  if(field==='total'||field==='output')line('输出',t.output,rates.output);
  if(field==='reasoning')line('推理',t.reasoning,rates.output);
  return lines;
}

function CostDetail({field,cost}:{field:Field;cost:ConversationCostEstimate}){
  const {unit,tariffs}=cost;
  const amount=field==='total'?cost.amount:cost.breakdown?.[field];
  return <>
    {tariffs?.length ? tariffs.map((group,index)=>{
      const lines=tariffLines(group,field);
      return <div className="usage-price-group" key={index}>
        <div className="session-segment-heading"><strong>{group.model}</strong><span>倍率 ×{decimal(group.multiplier)}</span></div>
        {lines.map(line=><div key={line.name} className="usage-price-line">
          <span>{line.name} {count(line.tokens)} Token</span>
          <span>单价 {money(line.price,unit)} / 百万 Token</span>
          {(lines.length>1||tariffs.length>1)&&<span>小计 {money(line.amount,unit)}</span>}
        </div>)}
      </div>;
    }) : <div className="session-segment-note">模型单价、倍率未记录</div>}
    <div className="session-segment-heading"><span>本项预估金额</span>
      <strong className={'session-chat-estimated-cost'+(field==='total'?' session-chat-estimated-cost--total':'')}>{money(amount,unit)}</strong>
    </div>
  </>;
}

interface Props {
  field:Field;
  tokens:number|null|undefined;
  costs:ConversationCostEstimate[];
  complete:boolean;
  note?:string;
  children:ReactNode;
}
export function UsagePriceDetail({field,tokens,costs,complete,note,children}:Props){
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
      <div className="session-segment-heading"><strong>{name}</strong><strong>{count(tokens)} Token</strong></div>
      {costs.length?costs.map((cost,index)=><CostDetail key={index} cost={cost} field={field}/>):<div>模型单价、倍率及金额未记录</div>}
      {note&&<div className="session-segment-note">{note}</div>}
      {(!complete||costs.some(cost=>!cost.complete))&&<div className="session-segment-note">仅覆盖已记录的用量或费用</div>}
    </div>,document.body)}
  </span>;
}

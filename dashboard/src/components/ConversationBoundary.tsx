import {useEffect,useState} from 'react';
import {Loader2} from 'lucide-react';
import type {BoundaryUsage} from '../lib/api';
import {estimatedServerNow} from '../lib/display-clock';
import {formatConversationTimestamp} from '../lib/conversation-timing';
import {formatConversationCost} from './estimated-token-cost';

const labels={new:'新开会话',brief:'简要压缩',compact:'压缩',switch:'会话切换'};
const count=new Intl.NumberFormat('en').format;
const decimal=new Intl.NumberFormat('zh-CN',{maximumFractionDigits:2}).format;
function Stopwatch({start}:{start:number}){
  const [now,setNow]=useState(estimatedServerNow);
  useEffect(()=>{
    const timer=setInterval(()=>setNow(estimatedServerNow()),1000);
    return ()=>clearInterval(timer);
  },[]);
  return <span aria-live="off">{Math.max(0,Math.floor((now-start)/1000))} 秒</span>;
}

export function ConversationBoundary({kind,timestamp,duration_ms,usage,startedAt,before_tokens:before,after_tokens:after,archived}:{
  kind:keyof typeof labels; timestamp?:string|null; duration_ms?:number|null;
  usage?:BoundaryUsage; startedAt?:number; before_tokens?:number|null; after_tokens?:number|null; archived?:boolean;
}){
  const pending=startedAt!=null;
  const label=pending?'正在'+labels[kind]+'…':labels[kind];
  const from=before??usage?.before_tokens, to=after??usage?.after_tokens;
  const quota=usage?.estimated_quota_percent;
  return <div className="session-chat-boundary" role="separator" aria-label={label}
    data-archive-item={archived?'':undefined} data-pending={pending||undefined}>
    <div className="session-chat-boundary-info">
      <span className="session-chat-boundary-title" aria-live="polite">
        {pending&&<Loader2 size={12} className="animate-spin motion-reduce:animate-none" aria-hidden/>}
        <span>{label}</span>
      </span>
      {pending?<Stopwatch start={startedAt}/>:duration_ms!=null&&<span>
        {duration_ms>0&&duration_ms<10?'<0.01':decimal(duration_ms/1000)} 秒
      </span>}
      {(from!=null||to!=null||usage)&&<span title="优先显示原生上下文读数，缺失时参考分界前最后请求总量和分界后首次请求输入量">
        上下文 {from==null?'—':count(from)} → {to==null?'—':count(to)} Token
      </span>}
      {usage?.total_tokens!=null&&<span title="上次分界后已记录的请求总量，含重复上下文">
        本段 {count(usage.total_tokens)} Token{!usage.complete&&'（部分）'}
      </span>}
      {usage?.costs.map(cost=>cost.amount!=null&&<span key={cost.unit+cost.basis}
        title={cost.unit==='credits'?'按 25 Credits 折算 1 USD，星号表示估算不完整':'星号表示估算不完整'}>
        预计 <strong className="session-chat-estimated-cost session-chat-estimated-cost--total">
          {formatConversationCost({...cost,complete:cost.complete&&usage.complete})}
        </strong> {cost.unit==='credits'?'USD 等值':cost.unit}
      </span>)}
      {quota!=null&&<span title="根据该账号同期观测到的周额度消耗按费用占比分摊">
        预计周额度 {quota>0&&quota<0.01?'<0.01':decimal(quota)}%
      </span>}
      {timestamp&&<time dateTime={timestamp}>{formatConversationTimestamp(timestamp)}</time>}
    </div>
  </div>;
}

import {Fragment,memo} from 'react';
import type {ConversationCostEstimate,ConversationInterval,ConversationMessage,ConversationStatistics} from '../lib/api';
import {formatConversationTimestamp} from '../lib/conversation-timing';
import {cacheHitColor,coverageReason,intervalCoverageText,recordedCachePercent,totalInputTokens,uncachedInputTokens} from '../lib/session-metadata';
import {compactUsageCosts,formatEstimatedTokenCost} from './estimated-token-cost';
import {browserTimeZone} from '../lib/display-clock';
const number=new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:1}).format;
const percent=new Intl.NumberFormat('en',{maximumFractionDigits:2}).format;
const integer=new Intl.NumberFormat('en').format;
const valid=(value:number|null|undefined)=>typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
/** Every displayed field belongs to the same recorded interval. Cache hit is a
 * ratio of those counters; neither reasoning nor cached input is added twice. */
export const ConversationStatisticsLabel=memo(function ConversationStatisticsLabel({statistics,interval=false,progress=false}:{statistics:ConversationStatistics|null;interval?:boolean;progress?:boolean}) {
 const recorded=statistics?.interval,summary=!interval?statistics?.conclusion:undefined;
 const part=interval?recorded:summary,value=part??statistics,shared=!!part&&part.shared_messages>1;
 const description=summary?'Usage between completed Final boundaries.':progress?'Usage for the Items in this Progress.':part?'Usage for this Item.':'Cumulative usage for this native turn (legacy snapshot).';
 if(interval&&recorded?.shared_reference)return <span className="session-chat-message-statistics" title="请求用量已计入同组 Item">共享请求</span>;
 return <span className="conversation-usage-slot"><UsageStatisticsLabel value={value} description={description} shared={shared} collapsible/></span>;
});

type Usage = Omit<ConversationInterval,'shared_messages'> & {shared_messages?:number; costs?:ConversationCostEstimate[]};
export function UsageStatisticsLabel({value,description,shared=false,quotaPercent,collapsible=false}:{value:Usage|null|undefined;description:string;shared?:boolean;quotaPercent?:number|null;collapsible?:boolean}) {
 const complete=value?.complete??false,tokens=value?.tokens;
 const coverage=value?.coverage, pending=coverage==='pending';
 const coverageLabel=coverage&&intervalCoverageText(coverage,value?.reasons);
 if(pending&&!tokens&&!value?.requests&&!value?.tool_calls){
  return <span className="session-chat-message-statistics session-chat-statistics-coverage"
    title="原生用量回执到达后自动更新。">{coverageLabel}</span>;
 }
 const totalInput=valid(totalInputTokens(tokens)),cached=valid(tokens?.cached_input_tokens),output=valid(tokens?.output_tokens);
 const cacheCountersConsistent=!value?.reasons?.includes('counter_mismatch');
 const input=cacheCountersConsistent?uncachedInputTokens(tokens):null;
 const hit=cacheCountersConsistent?recordedCachePercent(tokens):null;
 const hitText=hit===null?'—':percent(hit)+'%';
 const partialPrefix=!coverage&&!complete?'≥':'';
 const count=(n:number|null|undefined)=>valid(n)===null||!complete&&!value?.requests&&n===0?'—':partialPrefix+n;
 const formatted=(value:number|null|undefined)=>{const n=valid(value);return n===null?'—':partialPrefix+number(n);};
 const estimates=value?.costs?.length?value.costs:value?.cost!==null?[value?.cost]:[];
 const costs=value?.costs?.length?compactUsageCosts(value.costs):estimates;
 const quota = valid(quotaPercent);
 const quotaText = quota === null ? null : quota.toFixed(2)+'%';
 const exact=(value:number|null|undefined)=>valid(value)===null?'unknown':integer(value!);
 const currency=(cost:ConversationCostEstimate|undefined)=>cost?.unit==='credits'?'USD':cost?.unit??'USD';
 const title=[
  description,
  `Total ${exact(tokens?.total_tokens)}; Input ${exact(input)} (uncached); Cache ${exact(cached)}; total input ${exact(totalInput)}; cache hit ${hitText}; Reasoning ${exact(tokens?.reasoning_output_tokens)} (included in Output); Output ${exact(output)}.`,
  shared?`${value?.shared_messages} updates share the same model request. Per-update usage cannot be split reliably; this request group used ${tokens?.total_tokens==null?'unknown':number(tokens.total_tokens)} tokens.`:'',
  coverage&&coverage!=='complete'?coverageLabel+'。'+(value?.reasons??[]).map(reason=>coverageReason[reason]).join('、'):!complete?'Partial recorded interval: ≥ marks a lower bound.':'',
  'Rounds count recorded model requests. Calls count native tool calls. One request issuing three tools is 1 round | 3 calls.',
  quotaText ? `今日观测到的周额度耗用估算 ${quotaText}。` : '',
  ...estimates.map(cost=>`Estimated ${currency(cost)}: ${cost?.amount==null?'unknown':formatEstimatedTokenCost(cost.amount,cost.unit,false)}. ${cost?.rate_date?`Rate date ${cost.rate_date}. `:''}${cost?.amount==null?'Pricing is unavailable until usage and applicable rates are recorded. ':''}* marks incomplete usage or pricing coverage. ${cost?.basis==='api'?'Based on recorded requests and public API tariffs.':cost?.basis==='public_usd_reference'?'USD-equivalent estimate based on public model tariffs, not an invoice.':'Reference estimate based on each request’s model and speed.'}`),
  !costs.length?'Pricing unavailable for this engine.':'',
 ].filter(Boolean).join(' ');
 const estimate=(field:'amount'|'input'|'cache'|'reasoning'|'output',label:string)=>costs.map((cost,index)=>{
  const amount=field==='amount'?cost?.amount:cost?.breakdown?.[field];
  const total=field==='amount'&&amount!=null;
  return <Fragment key={index}>{index>0&&' / '}<span className={total?'session-chat-estimated-cost session-chat-estimated-cost--total':'session-chat-estimated-cost'}
    title={cost?.unit===''?`Estimated ${label}`:`Estimated ${label} (${currency(cost)})`}>{formatEstimatedTokenCost(amount,cost?.unit??'USD',!cost?.complete||!complete)}</span></Fragment>;
 });
 const fieldEstimates=costs.some(Boolean)&&!!tokens;
 const values=[<Fragment key="total">{formatted(tokens?.total_tokens)}{costs.length>0&&<> ({estimate('amount','total')}{quotaText && <> | <span title="今日观测到的周额度耗用估算">{quotaText}</span></>})</>}</Fragment>,<Fragment key="input">{formatted(input)}{fieldEstimates&&<> ({estimate('input','uncached input')})</>}</Fragment>,<Fragment key="cache">{formatted(cached)}{(cached!==null||fieldEstimates)&&<> ({fieldEstimates&&estimate('cache','cached input')}{cached!==null&&<>{fieldEstimates&&' | '}<span className="session-chat-cache-hit" title={`Cache hit rate = cached input / input: ${hitText}${!complete?' (recorded requests only)':''}`} style={{color:cacheHitColor(hit)}}>{hitText}</span></>})</>}</Fragment>,<Fragment key="reasoning">{formatted(tokens?.reasoning_output_tokens)}{fieldEstimates&&<> ({estimate('reasoning','reasoning, included in output')})</>}</Fragment>,<Fragment key="output">{formatted(output)}{fieldEstimates&&<> ({estimate('output','output, including reasoning')})</>}</Fragment>];
 return <span className="session-chat-message-statistics" role="group" aria-label={title} title={title}
  tabIndex={collapsible?0:undefined} onClick={collapsible?event=>{event.preventDefault();event.currentTarget.focus();}:undefined}
  onKeyDown={collapsible?event=>{if(event.key==='Escape')event.currentTarget.blur();}:undefined}>
  {coverage&&coverage!=='complete'&&<span className="session-chat-statistics-coverage usage-detail">{coverageLabel} · </span>}
  {shared&&<span className="usage-detail">Shared request · </span>}
  {values[0]}<span className="usage-detail">{values.slice(1).map((value,index)=><Fragment key={index}>｜{value}</Fragment>)} · <span className="session-chat-tool-counts">
   {count(value?.requests)} {value?.requests===1?'round':'rounds'} | {count(value?.tool_calls)} {value?.tool_calls===1?'call':'calls'}
  </span></span>
 </span>;
}
export function englishMetadataDuration(label:string){return label.replace('本轮耗时 ','Total time: ').replace('耗时 ','Elapsed: ').replace('距上次更新 ','Since last update: ').replace(/(\d+)时/g,'$1h ').replace(/(\d+)分/g,'$1m ').replace(/(\d+)秒/g,'$1s').trim();}
export function metadataDurationTitle(phase:ConversationMessage['phase']) {return phase==='final'?'Time from the previous conclusion completing to this conclusion completing, including time waiting for input, tools and retries. The first conclusion starts at the first task.':'Time between native progress updates, including tools and waits; not text-generation time.';}
export function metadataTimestampTitle(message:ConversationMessage,compact:boolean){return `${compact?'Progress completion time':'Native message time'}: ${formatConversationTimestamp(message.timestamp)} (browser time · ${browserTimeZone})`;}

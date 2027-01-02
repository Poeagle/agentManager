import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import {Fragment,memo} from 'react';
import {UsagePriceDetail} from './UsagePriceDetail';
import {formatUsageTokens} from './usage-report-data';
import type {ConversationCostEstimate,ConversationInterval,ConversationStatistics} from '../lib/api';
import {cacheHitColor,coverageReason,intervalCoverageText,recordedCachePercent,totalInputTokens,uncachedInputTokens} from '../lib/session-metadata';
import {estimatedCostColor,dailyQuotaText,compactUsageCosts,formatEstimatedTokenCost} from './estimated-token-cost';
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
export function UsageStatisticsLabel({value,description,shared=false,quotaPercent,quotaByEngine,collapsible=false}:{value:Usage|null|undefined;description:string;shared?:boolean;quotaPercent?:number|null;quotaByEngine?:import('../lib/api').DailyUserUsage['quota_by_engine'];collapsible?:boolean}) {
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
 const combinedInput=cacheCountersConsistent&&cached===null&&input===null&&totalInput!=null;
 const hit=cacheCountersConsistent?recordedCachePercent(tokens):null;
 const hitText=hit===null?'—':percent(hit)+'%';
 const partialPrefix=!coverage&&!complete?'≥':'';
 const count=(n:number|null|undefined)=>valid(n)===null||!complete&&!value?.requests&&n===0?'—':partialPrefix+n;
 const formatted=(value:number|null|undefined,metric:'tokens'|'output'='tokens')=>{
  const n=valid(value);
  return n===null?'—':<span>{metricText(partialPrefix+number(n), metricColor(metric,n))}</span>;
 };
 const estimates=value?.costs?.length?value.costs:value?.cost!==null?[value?.cost]:[];
 const costs=value?.costs?.length?compactUsageCosts(value.costs):estimates;
 const quotaText = dailyQuotaText(quotaPercent,quotaByEngine);
 const exact=(value:number|null|undefined)=>valid(value)===null?'unknown':integer(value!);
 const quotaTitle='今日观测到的周额度耗用估算（按已匹配请求的预估金额占账号当日预估总额的比例分摊）';
 const quotaLabel=quotaByEngine?.length?quotaByEngine.map((account,i)=>
  <Fragment key={account.environment_id}>{i>0&&' · '}<span title={quotaTitle}>
   {account.name} {metricText(dailyQuotaText(account.estimated_quota_percent)??'—', metricColor('quota',account.estimated_quota_percent))}
  </span></Fragment>):<span title={quotaTitle}>{metricText(quotaText, metricColor('quota',quotaPercent))}</span>;
 const currency=(cost:ConversationCostEstimate|undefined)=>cost?.unit==='credits'?'USD':cost?.unit??'USD';
 const title=[
  description,
  combinedInput?'上游未返回缓存明细，总输入包含缓存命中的部分。':'',
  `Total ${exact(tokens?.total_tokens)}; Input ${exact(input)} (uncached); Cache ${exact(cached)}; total input ${exact(totalInput)}; cache hit ${hitText}; Reasoning ${exact(tokens?.reasoning_output_tokens)} (included in Output); Output ${exact(output)}.`,
  shared?`${value?.shared_messages} updates share the same model request. Per-update usage cannot be split reliably; this request group used ${tokens?.total_tokens==null?'unknown':number(tokens.total_tokens)} tokens.`:'',
  coverage&&coverage!=='complete'?coverageLabel+'。'+(value?.reasons??[]).map(reason=>coverageReason[reason]).join('、'):!complete?'Partial recorded interval: ≥ marks a lower bound.':'',
  'Rounds count recorded model requests. Calls count native tool calls. One request issuing three tools is 1 round | 3 calls.',
  quotaText ? `今日观测到的周额度耗用估算（按已匹配请求的预估金额占账号当日预估总额的比例分摊） ${quotaText}。` : '',
  ...estimates.map(cost=>`Estimated ${currency(cost)}: ${cost?.amount==null?'unknown':formatEstimatedTokenCost(cost.amount,cost.unit,false)}. ${cost?.rate_date?`Rate date ${cost.rate_date}. `:''}${cost?.amount==null?'Pricing is unavailable until usage and applicable rates are recorded. ':''}* marks incomplete usage or pricing coverage. ${cost?.basis==='api'?'Based on recorded requests and public API tariffs.':cost?.basis==='public_usd_reference'?'USD-equivalent estimate based on public model tariffs, not an invoice.':'Reference estimate based on each request’s model and speed.'}`),
  !costs.length?'Pricing unavailable for this engine.':'',
 ].filter(Boolean).join(' ');
 const hint=(text:string)=>collapsible?{'aria-label':text}:{title:text};
 const estimate=(field:'amount'|'input'|'cache'|'reasoning'|'output',label:string)=>costs.map((cost,index)=>{
  const amount=field==='amount'?cost?.amount:cost?.breakdown?.[field];
  const total=field==='amount'&&amount!=null;
  return <Fragment key={index}>{index>0&&' / '}<span className={total?'session-chat-estimated-cost session-chat-estimated-cost--total':'session-chat-estimated-cost'}
    {...hint(cost?.unit===''?`Estimated ${label}`:`Estimated ${label} (${currency(cost)})`)}>{metricText(formatEstimatedTokenCost(amount,cost?.unit??'USD',!cost?.complete||!complete), estimatedCostColor(amount,cost?.unit??'USD'))}</span></Fragment>;
 });
 const fieldEstimates=costs.some(Boolean)&&!!tokens;
 const fields=[
  ['total',tokens?.total_tokens,undefined,<>{formatted(tokens?.total_tokens)}{costs.length>0&&<> ({estimate('amount','total')}{collapsible&&hit!==null&&<span className="usage-summary-hit"> | {metricText(hit.toFixed(2)+'%',cacheHitColor(hit))}</span>}{quotaText && <> | {quotaLabel}</>})</>}</>],
  ['input',combinedInput?totalInput:input,combinedInput?'上游未返回缓存明细。':undefined,<>{combinedInput?<>总输入 {formatted(totalInput)}</>:formatted(input)}{!combinedInput&&fieldEstimates&&<> ({estimate('input','uncached input')})</>}</>],
  ['cache',cached,`缓存命中率 ${hitText} · 总输入 ${formatUsageTokens(totalInput)} Token`,<>{formatted(cached)}{(cached!==null||fieldEstimates)&&<> ({fieldEstimates&&estimate('cache','cached input')}{cached!==null&&<>{fieldEstimates&&' | '}<span className="session-chat-cache-hit" {...hint(`Cache hit rate = cached input / input: ${hitText}${!complete?' (recorded requests only)':''}`)}>{metricText(hitText, cacheHitColor(hit))}</span></>})</>}</>],
  ['reasoning',tokens?.reasoning_output_tokens,'已含在输出中，不重复计费。',<>{formatted(tokens?.reasoning_output_tokens,'output')}{fieldEstimates&&<> ({estimate('reasoning','reasoning, included in output')})</>}</>],
  ['output',output,'输出已含推理。',<>{formatted(output,'output')}{fieldEstimates&&<> ({estimate('output','output, including reasoning')})</>}</>],
 ] as const;
 const recordedCosts=estimates.filter((cost):cost is ConversationCostEstimate=>!!cost);
 const values=fields.map(([field,n,note,content])=>collapsible?
   <UsagePriceDetail key={field} field={field} tokens={n} cachePercent={hit} note={note} costs={recordedCosts} complete={complete}>{content}</UsagePriceDetail>:content);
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

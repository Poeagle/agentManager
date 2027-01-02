import { useState } from 'react';
import type { ConversationControlsData, ConversationCostEstimate, ConversationInterval } from '../lib/api';
import { contextUsedPercent, recordedCachePercent } from '../lib/session-metadata';
import { useDailyUserUsage } from '../lib/use-daily-user-usage';
import { metricColor } from '../lib/usage-color';
import { ConversationContextUsage } from './ConversationContextUsage';
import { compactUsageCosts } from './estimated-token-cost';
import { costReadings, metricText } from './metric-text';
import { AnalysisButton } from './RequestInsights';

const compact = new Intl.NumberFormat('en', { notation:'compact', maximumFractionDigits:1 });
type Usage = ConversationInterval & {costs?: ConversationCostEstimate[]};
const tokens = (value?: number | null) => value == null || value < 0 ? '—' : compact.format(value);
const total = (usage?: Usage | null) => usage?.tokens?.total_tokens ?? (usage?.requests === 0 ? 0 : null);
function costsOf(usage?: Usage | null) {
  return compactUsageCosts(usage?.costs?.length ? usage.costs : usage?.cost ? [usage.cost] : []);
}
function amounts(usage?: Usage | null) {
  return costReadings(costsOf(usage), !!usage?.complete, true);
}

function cachePercent(usage?:Usage) {
  return usage?.reasons?.includes('counter_mismatch') ? null : recordedCachePercent(usage?.tokens);
}

export function PhoneDailyUsage({userId}:{userId:string}) {
  const {data,isError,day}=useDailyUserUsage(userId);
  const amount = amounts(data?.usage);
  const cache=cachePercent(data?.usage);
  const sum=tokens(total(data?.usage));
  const hit = cache == null ? null : Math.round(cache) + '%';
  return <div className="phone-daily" role="group" aria-label="当前用户今日用量">
    <AnalysisButton key={day} scope="mine" className="" label="查看今日 Token 用量" title={isError?'今日用量读取失败':'本人今日 Token、缓存率和预估金额'}>
      <strong className="phone-token-counts" aria-label={`总量 ${sum}，缓存率 ${hit ?? '—'}`}>
        {metricText(sum, metricColor('tokens',total(data?.usage)))}{cache!=null&&<em> ({metricText(hit, metricColor('cacheRate',cache))})</em>}
      </strong>
      <span>{amount ? <b>{amount}</b> : '—'}</span>
    </AnalysisButton>
  </div>;
}

type PhoneContextProps={usage:ConversationControlsData['usage'];sessionId:string;controls?:ConversationControlsData;observedAt?:string|null};

export function PhoneContextUsage(props:PhoneContextProps) {
  const {controls,sessionId}=props;
  const canInspect=controls?.agent?.capabilities.contextBreakdown===true;
  return <ContextReadout key={JSON.stringify([sessionId,controls?.native_id,canInspect])} {...props} canInspect={canInspect}/>;
}

function ContextReadout({usage,sessionId,controls,observedAt,canInspect}:PhoneContextProps & {canInspect:boolean}) {
  const [open,setOpen]=useState(false);
  if (!usage?.window || usage.window < 0) return null;
  const percent = contextUsedPercent(usage);
  const ratio = percent == null ? '—' : percent + '%';
  const label=<>{tokens(usage.window)} <span>({metricText(ratio, percent == null ? undefined : metricColor('quota',percent))})</span></>;
  const props={className:'phone-context-usage','aria-label':'当前会话上下文窗口',title:`上下文窗口 ${usage.window.toLocaleString()}，已用 ${ratio}`};
  if (!canInspect || !controls?.native_id) return <span {...props} role="group">{label}</span>;
  return <>
    <button {...props} type="button" aria-haspopup="dialog" onClick={()=>setOpen(true)}>{label}</button>
    {open&&<ConversationContextUsage sessionId={sessionId} nativeId={controls.native_id} usage={usage}
      observedAt={observedAt??controls.usage_observed_at} model={controls.model} onClose={()=>setOpen(false)}/>}
  </>;
}

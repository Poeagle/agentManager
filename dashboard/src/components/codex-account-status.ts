import {estimatedTokenAmount} from './estimated-token-cost';
import {metricColor} from '../lib/usage-color';
import {queryOptions,useQuery} from '@tanstack/react-query';
import {useEffect,useReducer} from 'react';
import type {AccountRankingRow,AccountCycle} from '../../../server/src/shared/account-metrics';
import {quotaDollars,usdPerQuotaPoint} from './usage-report-data';
import {estimatedServerNow} from '../lib/display-clock';
import {api,fetchJSON,type AgentWeeklyQuota} from '../lib/api';

export type AccountStatus={collection_started_at?:string|null;checked_at?:string|null;error?:string|null;stale?:boolean;pending?:boolean;account:{email:string|null;plan:string|null};windows?:Array<{usedPercent:number;windowDurationMins:number|null;resetsAt:number|null}>;usageCredits?:{balance:string|null;unlimited:boolean}|null;resets:{availableCount:number;credits:Array<{expiresAt:number|null;grantedAt:number|null;status:string|null}>|null}|null};
export function creditBalanceColor(status?:AccountStatus) {
 const credits=status?.usageCredits;
 return credits?.unlimited || !credits?.balance?.trim() ? undefined : metricColor('balance',estimatedTokenAmount(Number(credits.balance),'credits')?.amount);
}
export function creditBalanceText(query: {data?: AccountStatus; isError: boolean; isPending: boolean}) {
  const credits = query.data?.usageCredits;
  const value = credits?.unlimited ? '不限量' : credits?.balance == null ? null : Number(credits.balance).toFixed(2);
  if (value == null) return query.isError || query.data?.error ? '暂不可用' : query.isPending || query.data?.pending ? '读取中…' : '未提供';
  return value + (query.data?.stale || query.isError ? '（上次）' : '');
}

export function codexAccountStatusOptions(id:string) {
 return queryOptions({
  queryKey:['codex-reset-credits',id],
  queryFn:({signal})=>fetchJSON<AccountStatus>('/codex/environments/'+encodeURIComponent(id)+'/reset-credits',{signal}),
  retry:false,refetchInterval:300000,staleTime:300000,
 });
}

export function useCodexAccountQuota(id:string,enabled=true) {
  return useQuery({
    queryKey:['agent-weekly-quota','codex',id],
    queryFn:()=>api.codexEnvironments.quota(id),
    enabled,
    retry:false,
    staleTime:300_000,
    refetchInterval:300_000,
  });
}

export function useCyclePointAmount(id:string, userId:string|undefined, quota?:AgentWeeklyQuota|null) {
  const reset = (quota?.resetsAt ?? 0) * 1000;
  const enabled = !!userId && !!quota && !quota.stale && quota.usedPercent > 0 && reset > estimatedServerNow();
  const [,refresh] = useReducer(n=>n+1,0);
  useEffect(()=>{
    if (!enabled) return;
    const timer = setTimeout(refresh, Math.ceil(reset-estimatedServerNow()));
    return ()=>clearTimeout(timer);
  },[enabled,reset]);
  const {data,isError} = useQuery({
    queryKey:['codex-insights',id,'cycle-point',userId,reset],
    // The server allocates before pagination. Every positive share has the
    // same USD/point ratio, so a single flat row suffices even for large accounts.
    queryFn:({signal})=>fetchJSON<{usage:{rows:AccountRankingRow[];cycle?:AccountCycle|null;error?:string|null;report_pending?:boolean}}>(
      '/codex/environments/'+encodeURIComponent(id)+'/insights?view=cycle&limit=1',{signal}),
    enabled, retry:false, staleTime:300_000, refetchInterval:300_000,
  });
  const usage = data?.usage;
  const cycle = usage?.cycle;
  const row = usage?.rows[0];
  if (!enabled || isError || !cycle || cycle.stale || Date.parse(cycle.reset_at)!==reset ||
      cycle.used_percent!==quota.usedPercent || !row || usage.error || usage.report_pending) return;
  const rate = usdPerQuotaPoint(row);
  if (rate==null || !Number.isFinite(rate) || rate<=0) return;
  return quotaDollars(rate,rate.toFixed(2));
}

import {queryOptions,useQuery} from '@tanstack/react-query';
import {api,fetchJSON} from '../lib/api';

export type AccountStatus={collection_started_at?:string|null;checked_at?:string|null;error?:string|null;stale?:boolean;pending?:boolean;account:{email:string|null;plan:string|null};windows?:Array<{usedPercent:number;windowDurationMins:number|null;resetsAt:number|null}>;usageCredits?:{balance:string|null;unlimited:boolean}|null;resets:{availableCount:number;credits:Array<{expiresAt:number|null;grantedAt:number|null;status:string|null}>|null}|null};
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

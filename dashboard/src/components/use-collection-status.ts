import {useQuery} from '@tanstack/react-query';
import type {ApiCost,Metrics} from '../../../server/src/shared/account-metrics';
import {fetchJSON} from '../lib/api';

export type UsageRebuild={state:'running'|'completed'|'failed';error?:string};
export type Usage={
 api_pricing?:{currency:string;timezone?:string;today:ApiCost&{date:string;partial:boolean}};
 source_tokens?:{platform:number;pending:number;external:number|null};
 quota_basis?:string;partial_reason?:string;
 quota_range?:{identity_changes?:number;start:string|null;end:string|null;gaps?:number;
 gap_reasons?:{gap:number;window:number;rollback:number;zero_shift:number;identity:number};
 unallocated_reasons?:{pending:number;no_receipt:number;unknown_weight:number;identity:number};
 seconds?:number;observed?:number;unallocated?:number;legacy?:number};
 timezone_pending?:string|null;unassigned?:unknown;initialized?:boolean;report_pending?:boolean;
 checked_at:string|null;partial:boolean;error:string|null;timezone:string;
 progress?:{
  roots_available?:number;elapsed_ms?:number;transfer_bytes?:number;recalculated_daily_rows?:number;
  carried_errors?:number;issues?:Record<string,number>;history_state?:string;history_error?:string|null;
  collection_error?:string|null;errors?:number;files_total:number;files_complete:number;bytes_read:number;
 }|null;
};
type Counts=Record<string,number>;
export type ProviderPage={
  range:{from:string;to:string};
  sources:{issues:number;total:number;pending:number;lag_bytes:number;reasons:Counts;undated:number;latest:string;last_change:string|null};
  inventory?:{success_at:string|null;checked:number;changed:number;failed:number;limited:boolean}|null;
  summary:Metrics&{valid:number;native:number;unassigned:number;reasons:Counts;units:Counts;rates:Counts};
};
export type CollectionSnapshot={usage:Usage&Partial<ProviderPage>; rebuild?:UsageRebuild};
// Management needs collection metadata and today's estimate, not the report rows.
export function useCollectionStatus(source:'codex'|'codex-group'|'claude',id:string) {
 const base=source==='codex-group'?'/codex/balance-groups/':`/${source}/environments/`;
 const query=source==='claude'?'dimension=day':'view=periods';
 return useQuery({
  queryKey:[source+'-insights',id,'collection'],
  queryFn:({signal})=>fetchJSON<CollectionSnapshot>(base+encodeURIComponent(id)+'/insights?'+query+'&limit=1',{
   signal:AbortSignal.any([signal,AbortSignal.timeout(20_000)]),
  }),
  retry:false,
  staleTime:query=>query.state.data?.rebuild?.state==='running'||query.state.data?.usage.report_pending!==undefined?0:300_000,
  refetchInterval:query=>query.state.data?.rebuild?.state==='running'||query.state.data?.usage.report_pending!==undefined?5000:300_000,
 });
}

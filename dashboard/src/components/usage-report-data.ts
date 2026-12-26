import {fetchJSON} from '../lib/api';
import type {TablePageSize} from './table/TablePagination';
import type {Metrics} from './codex-usage-groups';
import type {ProviderPage} from './ProviderDiagnostics';
import {formatEstimatedTokenCost} from './estimated-token-cost';

const decimal=new Intl.NumberFormat(undefined,{maximumFractionDigits:2});
const money=new Intl.NumberFormat(undefined,{minimumFractionDigits:2,maximumFractionDigits:2});
export const numeric=(n:number|null|undefined)=>n==null?'—':decimal.format(n);
export const formatApiCost=(amount:number|null|undefined,currency:string)=>amount==null?'未提供':`${!currency||currency==='USD'||currency==='CNY'?'':`${currency} `}${money.format(amount)}`;
export function tokenMetrics(row:Metrics,apiMode:boolean,currency?:string){
 const tokens=row.tokens,unit=apiMode?currency:'USD',breakdown=apiMode?row.api_cost?.breakdown:row.usd_breakdown;
 const coverage=apiMode?row.api_cost?.coverage:row.usd_coverage,totalCost=apiMode?row.api_cost?.amount:row.estimated_usd;
 const part=(key:string,count:number|null|undefined,amount:number|null|undefined)=>({key,count,cost:formatEstimatedTokenCost(amount,unit??'USD',!!coverage&&coverage.covered<coverage.total)});
 const input=tokens.input_tokens,cache=tokens.cached_input_tokens;
 return [part('input',input,breakdown?breakdown.input+breakdown.cache:null),part('cached',cache,breakdown?.cache),
  part('uncached',input!=null&&cache!=null&&cache<=input?input-cache:null,breakdown?.input),
  part('reasoning',tokens.reasoning_output_tokens,breakdown?.reasoning),part('output',tokens.output_tokens,breakdown?.output),
  part('total',tokens.total_tokens,totalCost)];
}

export async function readProviderReport<T extends {usage: Partial<ProviderPage>}>(root:string, size:TablePageSize, page:number, version:string, signal:AbortSignal) {
 const limit=size==='all'?100:size;
 const read=(index:number,snapshot:string)=>fetchJSON<T>(root+'&'+new URLSearchParams({
   limit:String(limit),...(index?{page:String(index)}:{}),...(snapshot?{version:snapshot}:{}),
 }),{signal});
 const first=await read(page,version);
 const {total,groups,version:snapshot}=first.usage;
 if(size!=='all'||!groups||total==null||!snapshot||version&&version!==snapshot||groups.length>=total)return first;
 const rows=[...groups];
 for(let index=1;rows.length<total;index++){
   signal.throwIfAborted();
   const next:Partial<ProviderPage>=(await read(index,snapshot)).usage;
   if(next.version!==snapshot||next.page!==index||!next.groups?.length)throw Error('用量报表已更新，请重试');
   rows.push(...next.groups);
 }
 return {...first,usage:{...first.usage,groups:rows}};
}

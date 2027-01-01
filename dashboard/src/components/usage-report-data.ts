import type {UsageResponse} from './ProviderUsageReport';
import {fetchJSON} from '../lib/api';
import type {TablePageSize} from './table/TablePagination';
import type {Metrics,UsageGroup,UsageRow} from './codex-usage-groups';
import type {ProviderPage} from './ProviderDiagnostics';
import {formatEstimatedTokenCost} from './estimated-token-cost';

const compactCount=new Intl.NumberFormat('en-US',{notation:'compact',maximumFractionDigits:2});
export const formatUsageTokens=(n:number|null|undefined)=>n==null||n<0?'—':compactCount.format(n);
const decimal=new Intl.NumberFormat(undefined,{maximumFractionDigits:2});
const money=new Intl.NumberFormat(undefined,{minimumFractionDigits:2,maximumFractionDigits:2});
export const numeric=(n:number|null|undefined)=>n==null?'—':decimal.format(n);
export const formatApiCost=(amount:number|null|undefined,currency:string)=>amount==null?'未提供':`${!currency||currency==='USD'||currency==='CNY'?'':`${currency} `}${money.format(amount)}`;
const subCent=new Intl.NumberFormat(undefined,{maximumSignificantDigits:3});
export function quotaDollars(amount:number,otherwise:string){
 return amount>0&&amount<0.01?subCent.format(amount):otherwise;
}
export function usdPerQuotaPoint(row:Metrics){
 const {estimated_usd:amount,actual_quota:points}=row;
 return row.usd_per_quota_point??(amount!=null&&points!=null&&points>0?amount/points:null);
}
export function tokenMetrics(row:Metrics,apiMode:boolean,currency?:string){
 const tokens=row.tokens,unit=apiMode?currency:'USD',breakdown=apiMode?row.api_cost?.breakdown:row.usd_breakdown;
 const coverage=apiMode?row.api_cost?.coverage:row.usd_coverage,totalCost=apiMode?row.api_cost?.amount:row.estimated_usd;
 const part=(key:string,count:number|null|undefined,amount:number|null|undefined)=>({key,count,amount,cost:formatEstimatedTokenCost(amount,unit??'USD',!!coverage&&coverage.covered<coverage.total)});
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

export const treeKeys=(nodes:readonly UsageGroup[]):string[]=>nodes.flatMap(n=>[n.key,...treeKeys(n.children)]);

export async function readAccountPages<T=UsageRow>(url:string,signal:AbortSignal,since?:string){
 for(let attempt=0;;attempt++){
  try{
   const first=since&&!attempt?url+'&since='+encodeURIComponent(since):url;
   const result=await fetchJSON<UsageResponse<T>>(first,{signal});
   const {version,total_rows}=result.usage;
   let offset=result.usage.next_offset;
   if(offset==null){
    if(total_rows!=null&&result.usage.rows.length!==total_rows)throw Error('用量报表不完整，请重试');
    return result;
   }
   let {partial,error}=result.usage;
   const rows=result.usage.rows.slice();
   const quota_segments=result.usage.quota_segments?.map(s=>({...s,rows:s.rows?.slice()}));
   while(offset!=null){
    if(!version||offset!==rows.length||offset<=0||offset>=250000)throw Error('用量报表分页异常，请重试');
    const start:number=offset;
    const count=total_rows!=null&&total_rows<=250000?Math.min(4,Math.ceil((total_rows-start)/100)):1;
    if(count<1)throw Error('用量报表分页异常，请重试');
    const batch=new AbortController();
    const bounded=AbortSignal.any([signal,batch.signal]);
    try{
     const pages=await Promise.all(Array.from({length:count},(_,i)=>{
      const next=url+(url.includes('?')?'&':'?')+new URLSearchParams({version,offset:String(start+i*100),limit:'100'});
      return fetchJSON<UsageResponse<T>>(next,{signal:bounded});
     }));
     for(const [index,{usage}] of pages.entries()){
      if(offset!==start+index*100||offset!==rows.length||usage.version!==version||usage.total_rows!==total_rows||!usage.rows.length)
       throw Error('用量报表已更新，请重试');
      partial ||= usage.partial;
      error ??= usage.error;
      rows.push(...usage.rows);
      quota_segments?.forEach((segment,i)=>{
       if(!segment.rows)return;
       const next=usage.quota_segments?.[i];
       if(!next?.rows||next.start!==segment.start||next.end!==segment.end)throw Error('用量报表已更新，请重试');
       segment.rows.push(...next.rows);
      });
      offset=usage.next_offset;
     }
    }finally{batch.abort();}
   }
   if(rows.length!==total_rows)throw Error('用量报表不完整，请重试');
   return {...result,usage:{...result.usage,partial,error,rows,quota_segments,next_offset:null}};
  }catch(error){
   if(attempt||signal.aborted||(error as {status?:number}).status!==409)throw error;
  }
 }
}

// Only a complete, matching calendar can be patched. Replacing a whole
// local date also removes hours absent from a corrected generation.
export async function readAccountPeriods(url:string,signal:AbortSignal,prior?:UsageResponse):Promise<UsageResponse>{
 const base=prior?.usage;
 const since=base?.view==='periods'&&base.report_generated_at&&base.initialized&&!base.report_pending&&
   base.next_offset==null&&base.total_rows===base.rows.length&&/^[a-f0-9]{24}$/.test(base.version??'')?base.version:undefined;
 const response=await readAccountPages(url,signal,since);
 const {base_version,replace_dates,full_rows,...usage}=response.usage;
 if(base_version==null)return response;
 const changed=new Set(replace_dates);
 if(!since||base_version!==since||!base?.report_generated_at||!usage.report_generated_at||
    !Array.isArray(replace_dates)||!usage.version||usage.rows.some(row=>!changed.has(row.date)))
   return readAccountPages(url,signal);
 const rows=base.rows.filter(row=>!changed.has(row.date)).concat(usage.rows);
 if(rows.length!==full_rows)return readAccountPages(url,signal);
 rows.sort((a,b)=>b.date.localeCompare(a.date)||String(b.hour??'').localeCompare(String(a.hour??'')));
 const detailKeys:Record<string,string>={};
 for(const row of rows){
   detailKeys[row.date]=changed.has(row.date)?usage.report_generated_at:
    prior?.detailKeys?.[row.date]??base.report_generated_at;
 }
 return {...response,detailKeys,usage:{...usage,rows,total_rows:full_rows}};
}

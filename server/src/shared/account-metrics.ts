type Breakdown={input:number;cache:number;output:number;reasoning:number|null};
export type ApiCost={amount:number|null;coverage:{covered:number;total:number};breakdown?:Breakdown};
// Directory attribution is supplemental. It carries no personal quota or sender.
export type ExternalProjectUsage={requests:number;estimated_usd:number};
export type UsdReference={reason:'missing_model'|'spark';model:string;requests:number;amount:number};
export type ReferencedCost={usd_references?:UsdReference[]};
export function mergeReferences(target:ReferencedCost,source:ReferencedCost){
 if(!source.usd_references?.length)return;
 const refs=target.usd_references??=[];
 for(const item of source.usd_references){
  const match=refs.find(r=>r.reason===item.reason&&r.model===item.model);
  if(match){match.amount+=item.amount;match.requests+=item.requests;}
  else refs.push({...item});
 }
}
export function referenceSummary(rows:ReferencedCost[]){
 const result:ReferencedCost={};
 for(const row of rows)mergeReferences(result,row);
 return result;
}
export type Metrics=ReferencedCost&{tokens:Record<string,number|null>;estimated_credits?:number|null;estimated_usd?:number|null;usd_coverage?:{covered:number;total:number}|null;usd_breakdown?:Breakdown;actual_quota?:number|null;usd_per_quota_point?:number;credit_coverage?:{covered:number;total:number}|null;cost_breakdown?:Breakdown;api_cost?:ApiCost};
function aggregateBreakdown<T>(priced:T[],read:(value:T)=>Breakdown|undefined):Breakdown|undefined{
 if(!priced.length)return undefined;
 const sum:Breakdown={input:0,cache:0,output:0,reasoning:0};
 for(const row of priced){
  const b=read(row);if(!b)return undefined;
  sum.input+=b.input;sum.cache+=b.cache;sum.output+=b.output;
  sum.reasoning=sum.reasoning===null||b.reasoning===null?null:sum.reasoning+b.reasoning;
 }
 return sum;
}
export function aggregateMetrics(rows:Metrics[]):Metrics{
 const fields=new Set(rows.flatMap(r=>Object.keys(r.tokens)));
 const tokens=Object.fromEntries([...fields].map(k=>[k,rows.some(r=>r.tokens[k]==null)?null:rows.reduce((n,r)=>n+r.tokens[k]!,0)]));
 const known=rows.filter(r=>r.estimated_credits!=null);
 const cost_breakdown=aggregateBreakdown(known,r=>r.cost_breakdown);
 const usdRows=rows.filter(r=>r.estimated_usd!=null);
 const positiveUsdRows=usdRows.filter(r=>r.estimated_usd!>0);
 const rate=positiveUsdRows[0]?.usd_per_quota_point;
 const commonRate=rate!==undefined&&positiveUsdRows.every(r=>r.usd_per_quota_point===rate);
 const usd_breakdown=aggregateBreakdown(usdRows,r=>r.usd_breakdown);
 const api_cost=rows.reduce<ApiCost|undefined>((cost,row)=>{
  if(!row.api_cost)return cost;
  const {amount,coverage}=row.api_cost;
  if(!cost)return {amount,coverage:{...coverage}};
  if(amount!==null)cost.amount=(cost.amount??0)+amount;
  cost.coverage.covered+=coverage.covered;
  cost.coverage.total+=coverage.total;
  return cost;
 },undefined);
 if(api_cost)api_cost.breakdown=aggregateBreakdown(rows.filter(r=>r.api_cost?.amount!=null),r=>r.api_cost?.breakdown);
 return {...referenceSummary(usdRows),tokens,actual_quota:rows.some(r=>r.actual_quota!=null)?rows.reduce((n,r)=>n+(r.actual_quota??0),0):null,...commonRate?{usd_per_quota_point:rate}:{},estimated_credits:known.length?known.reduce((n,r)=>n+r.estimated_credits!,0):null,credit_coverage:{covered:rows.reduce((n,r)=>n+(r.credit_coverage?.covered??(r.estimated_credits!=null?1:0)),0),total:rows.reduce((n,r)=>n+(r.credit_coverage?.total??1),0)},estimated_usd:usdRows.length?usdRows.reduce((n,r)=>n+r.estimated_usd!,0):null,usd_coverage:{covered:rows.reduce((n,r)=>n+(r.usd_coverage?.covered??(r.estimated_usd!=null?1:0)),0),total:rows.reduce((n,r)=>n+(r.usd_coverage?.total??1),0)},...usd_breakdown?{usd_breakdown}:{},...cost_breakdown?{cost_breakdown}:{},...api_cost?{api_cost}:{}};
}

export type UsageActivity = {last_active_ms?:number};

export function recordActivity(target:UsageActivity,at?:number){
 if(at!=null&&Number.isFinite(at)&&Math.abs(at)<=8.64e15&&(target.last_active_ms==null||at>target.last_active_ms))
  target.last_active_ms=at;
}

export type UsageRank = ReferencedCost & UsageActivity & {
 kind:'project'; key:string; label:string; path?:string;
 tokens:number|null; quota:number|null; amount:number|null; api_amount:number|null;
};

export type AccountCycle = {
  start_at:string; reset_at:string; checked_at:string; quota_checked_at:string;
  used_percent:number; remaining_percent:number; stale:boolean;
};
export const rankingDimensions=['project','user'] as const;
export type RankingDimension=typeof rankingDimensions[number];
export function rankingOrder(first:RankingDimension):RankingDimension[]{
  return first==='project'?['project','user']:['user','project'];
}
// Preserve receipt paths in the ledger, but group reports by project name.
// Keep the virtual superAgent project distinct from a real directory of that name.
type UsageProject={cwd:string;project_name?:string;super_agent?:unknown};
export function usageProjectName(row:UsageProject){
  if(row.super_agent)return 'superAgent';
  return row.project_name||row.cwd?.split(/[\\/]/).filter(Boolean).pop()||'未归属';
}
export function usageProjectKey(row:UsageProject){
  if(row.super_agent)return 'superAgent';
  const name=usageProjectName(row);
  return name&&name!=='未归属'?JSON.stringify(['project',name]):JSON.stringify(['directory',row.cwd]);
}

export type AccountRankingRow = {
  children?:AccountRankingRow[]; cwd?:string; directory_count?:number; last_active_ms?:number;
  name:string; unattributed?:true; directory_requests?:number; accelerated_requests?:number; requests:number; tokens:Record<string,number|null>; usd_breakdown?:Breakdown;
  estimated_usd:number|null; usd_coverage:{covered:number;total:number}; actual_quota:number|null;
};

// One denominator per account and period. Unknown observations and zero
// observations have different meanings. Round only for display.
export function quotaShare(amount:number|null|undefined,total:number,points:number|null|undefined){
 if(amount==null||!Number.isFinite(amount)||amount<0||!Number.isFinite(total)||total<=0||
    points==null||!Number.isFinite(points)||points<0||amount>total+1e-9*Math.max(1,total))return null;
 return points*Math.min(1,amount/total);
}

type QuotaRow=Metrics & {date:string;hour?:string|null;models?:Metrics[]};
export type QuotaSegment={start:string;end:string;start_ms?:number;quota:number|null;partial?:boolean;rows?:AccountRankingRow[]};
export type QuotaHour={hour:string;quota:number;legacy?:boolean};
export function assignPeriodQuota(rows:QuotaRow[],hours:QuotaHour[],period:(date:string,hour?:string|null)=>string){
 const observed=new Map<string,number>(),amounts=new Map<string,number>();
 for(const sample of hours){
  if(sample.legacy)continue;
  const key=period(sample.hour.slice(0,10),sample.hour);
  observed.set(key,(observed.get(key)??0)+sample.quota);
 }
 for(const row of rows){
  const key=period(row.date,row.hour);
  for(const item of row.models?.length?row.models:[row]){
   const usd=item.estimated_usd;
   if(usd!=null&&Number.isFinite(usd)&&usd>=0)amounts.set(key,(amounts.get(key)??0)+usd);
  }
 }
 for(const row of rows){
  const key=period(row.date,row.hour),total=amounts.get(key)??0,points=observed.get(key);
  row.actual_quota=null;
  const rate=points!=null&&points>0&&total>0?total/points:undefined;
  row.usd_per_quota_point=rate;
  for(const item of row.models?.length?row.models:[row]){
   const value=quotaShare(item.estimated_usd,total,points);
   if(item!==row){
    item.actual_quota=value;
    item.usd_per_quota_point=value==null?undefined:rate;
   }
   if(value!=null)row.actual_quota=(row.actual_quota??0)+value;
  }
 }
 return observed;
}

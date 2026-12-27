import {usageTimestamp,type UsageSelection} from './usage-date-range';
import {assignPeriodQuota,quotaShare,type QuotaHour} from '../../../server/src/shared/account-metrics';
import type {Dimension,UsageRow} from './codex-usage-groups';
export function usagePeriod(date:string,hour:string|null|undefined,dimension:Dimension){
 if(dimension==='hour')return hour&&Number.isFinite(Date.parse(hour))?new Date(hour).toISOString():`${date} unknown`;
 if(dimension==='day')return date;
 if(dimension==='month')return date.slice(0,7);
 if(dimension==='week'){const value=new Date(date+'T00:00:00Z');value.setUTCDate(value.getUTCDate()-(value.getUTCDay()+6)%7);return value.toISOString().slice(0,10);}
 return 'all';
}
// Allocate on copies before search or filtering. Keep full precision until
// rendering, so grouping or reordering projects cannot affect their shares.
export function allocateUsagePeriods(rows:UsageRow[],hours:QuotaHour[],dimension:Dimension):UsageRow[]{
 const result=rows.map(row=>({...row,models:row.models?.map(model=>({...model}))}));
 assignPeriodQuota(result,hours,(date,hour)=>usagePeriod(date,hour,dimension));
 return result;
}

// A chart brush changes the period. Search and column filters only change
// the numerator. Preserve the original day/hour values for the trend.
export function allocateSelection(visible:UsageRow[],account:UsageRow[],hours:QuotaHour[],hourly:boolean,selection:UsageSelection|null){
 const includes=(at:number)=>Number.isFinite(at)&&(!selection||at>=selection.from&&at<=selection.to);
 let points:number|null=null,total=0;
 for(const sample of hours){
  const stamp=Date.parse(hourly?sample.hour:sample.hour.slice(0,10)+'T00:00:00Z');
  if(!sample.legacy&&includes(stamp))points=(points??0)+sample.quota;
 }
 for(const row of account){
  if(!includes(usageTimestamp(row,hourly)))continue;
  for(const model of row.models?.length?row.models:[row])total+=model.estimated_usd??0;
 }
 return visible.map(row=>({...row,actual_quota:quotaShare(row.estimated_usd,total,points)}));
}

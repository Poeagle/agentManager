import type {UsageRow} from './codex-usage-groups';

export type UsageDateRange={from:string;to:string};
export function usageDateRange(from:string,to:string,availableDates:string[]=[]):UsageDateRange{
 if(from&&to&&from>to)return {from,to};
 let earliest='',latest='';
 for(const date of availableDates){if(!earliest||date<earliest)earliest=date;if(!latest||date>latest)latest=date;}
 return {from:from||earliest,to:to||latest};
}
export function usageRangeLabel(range:UsageDateRange){return range.from===range.to?range.from:`${range.from||'起始'} ~ ${range.to||'至今'}`;}

// Daily dates are local calendar labels. Hourly samples carry their own offset.
export type UsageSelection={from:number;to:number};
export function usageTimestamp(row:UsageRow,hourly:boolean) {
 return Date.parse(hourly?row.hour??'':row.date+'T00:00:00Z');
}

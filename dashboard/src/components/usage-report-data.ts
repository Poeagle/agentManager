import type {Metrics} from '../../../server/src/shared/account-metrics';

const compactCount=new Intl.NumberFormat('en-US',{notation:'compact',maximumFractionDigits:2});
export const formatUsageTokens=(n:number|null|undefined)=>n==null||n<0?'—':compactCount.format(n);
const decimal=new Intl.NumberFormat(undefined,{maximumFractionDigits:2});
const money=new Intl.NumberFormat(undefined,{minimumFractionDigits:2,maximumFractionDigits:2});
export function usagePercent(value:number|null|undefined,digits?:1|2){
 if(value==null||!Number.isFinite(value))return '—';
 if(value>0&&value<0.01)return '<0.01%';
 return (digits==null?decimal.format(value):value.toFixed(value>0&&value<0.1?2:digits))+'%';
}
export const numeric=(n:number|null|undefined)=>n==null?'—':quotaDollars(n,decimal.format(n));
export const formatApiCost=(amount:number|null|undefined)=>amount==null?'未提供':quotaDollars(amount,money.format(amount));

export function quotaDollars(amount:number,otherwise:string){
 return amount>0&&amount<0.01?'<0.01':otherwise;
}
export function usdPerQuotaPoint(row:Metrics){
 const {estimated_usd:amount,actual_quota:points}=row;
 return row.usd_per_quota_point??(amount!=null&&points!=null&&points>0?amount/points:null);
}

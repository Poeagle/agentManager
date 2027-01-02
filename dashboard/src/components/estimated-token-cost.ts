import {metricColor} from '../lib/usage-color';
import type { ConversationCostEstimate } from '../lib/api';
const money = new Intl.NumberFormat('en', {minimumFractionDigits:2,maximumFractionDigits:2});
const CREDITS_PER_USD=25;

export function estimatedTokenAmount(amount:number|null|undefined,unit:string) {
 if(amount==null||!Number.isFinite(amount)||amount<0)return null;
 return unit==='credits'?{unit:'USD',amount:amount/CREDITS_PER_USD}:{unit,amount};
}

// Normalize subscription equivalents once. Never add different currencies.
export function compactUsageCosts(costs: ConversationCostEstimate[]): ConversationCostEstimate[] {
 const groups=new Map<string,ConversationCostEstimate[]>();
 for(const cost of costs){
   const unit=cost.unit==='credits'?'USD':cost.unit;
   if(!groups.has(unit))groups.set(unit,[]);
   groups.get(unit)!.push(cost);
 }
 return Array.from(groups,([unit,items])=>{
   if(items.length===1&&items[0].unit===unit)return items[0];
   const sum=(part?:'input'|'cache'|'output'|'reasoning')=>items.reduce<number|null>((n,c)=>{
     const value=estimatedTokenAmount(part?c.breakdown?.[part]:c.amount,c.unit);
     return value?(n??0)+value.amount:n;
   },null);
   return {unit,amount:sum(),complete:items.every(c=>c.complete&&c.amount!=null),
     breakdown:items.every(c=>c.breakdown)?{input:sum('input')!,cache:sum('cache')!,output:sum('output')!,reasoning:sum('reasoning')}:undefined};
 });
}

export function estimatedCostColor(amount:number|null|undefined, unit:string) {
 return metricColor('amount',estimatedTokenAmount(amount,unit)?.amount);
}

export function formatEstimatedTokenCost(amount:number|null|undefined,unit:string,partial:boolean){
 const cost=estimatedTokenAmount(amount,unit);
 if(!cost)return '—';
 const {amount:valueInCurrency}=cost;
 const value=valueInCurrency>0&&valueInCurrency<0.01?`<0.01`:`${money.format(valueInCurrency)}`;
 return value+(partial?'*':'');
}

export function conversationCostHeading(cost: ConversationCostEstimate | null | undefined, billingMode?: 'api' | 'account' | 'grok' | 'gemini' | null) {
  if (cost) return '预估金额';
  if (billingMode === 'api') return '预估金额';
  if (billingMode === 'account') return '预估金额';
  return '预估费用';
}

export function formatConversationCost(cost: ConversationCostEstimate) {
  return formatEstimatedTokenCost(cost.amount, cost.unit, !cost.complete);
}

export function dailyQuotaText(value:number|null|undefined,accounts?:import('../lib/api').DailyUserUsage['quota_by_engine']){
 const format=(share:number|null|undefined)=>share==null||!Number.isFinite(share)||share<0?null:
   share>0&&share<0.01?'<0.01%':share.toFixed(2)+'%';
 return accounts?.length?accounts.map(account=>account.name+' '+(format(account.estimated_quota_percent)??'—')).join(' · '):format(value);
}

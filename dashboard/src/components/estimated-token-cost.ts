import {metricColor} from '../lib/usage-color';
import type { ConversationCostEstimate } from '../lib/api';
const money = new Intl.NumberFormat('en', {minimumFractionDigits:2,maximumFractionDigits:2});
const CREDITS_PER_USD=25;

export function estimatedTokenAmount(amount:number|null|undefined,unit:string) {
 if(amount==null||!Number.isFinite(amount)||amount<0)return null;
 return unit==='credits'?{unit:'USD',amount:amount/CREDITS_PER_USD}:{unit,amount};
}

// These units share a display scale. Sum before rounding, keeping source estimates intact.
export function compactUsageCosts(costs: ConversationCostEstimate[]): ConversationCostEstimate[] {
  if (costs.length < 2) return costs;
  const combined = costs.filter(cost => ['USD', 'CNY', 'credits'].includes(cost.unit));
  if (combined.length < 2) return costs;
  const sum = (read: (cost: ConversationCostEstimate) => number | null | undefined) => {
    let total: number | null = null;
    for (const cost of combined) {
      const value = estimatedTokenAmount(read(cost), cost.unit);
      if (value) total = (total ?? 0) + value.amount;
    }
    return total;
  };
  const breakdown = combined.every(cost => cost.breakdown) ? {
    input: sum(cost => cost.breakdown?.input)!, cache: sum(cost => cost.breakdown?.cache)!,
    output: sum(cost => cost.breakdown?.output)!, reasoning: sum(cost => cost.breakdown?.reasoning),
  } : undefined;
  return [{unit: '', amount: sum(cost => cost.amount), breakdown,
    complete: combined.every(cost => cost.complete && cost.amount != null)}, ...costs.filter(cost => !combined.includes(cost))];
}

export function estimatedCostColor(amount:number|null|undefined, unit:string) {
 return metricColor('amount',estimatedTokenAmount(amount,unit)?.amount);
}

export function formatEstimatedTokenCost(amount:number|null|undefined,unit:string,partial:boolean){
 const cost=estimatedTokenAmount(amount,unit);
 if(!cost)return '—';
 const {unit:currency,amount:valueInCurrency}=cost;
 const prefix=!currency||currency==='USD'||currency==='CNY'?'':`${currency} `;
 const value=valueInCurrency>0&&valueInCurrency<0.01?`<${prefix}0.01`:`${prefix}${money.format(valueInCurrency)}`;
 return value+(partial?'*':'');
}

export function conversationCostHeading(cost: ConversationCostEstimate | null | undefined, billingMode?: 'api' | 'account' | 'grok' | 'gemini' | null) {
  if (cost) return '预估金额';
  if (billingMode === 'api') return '预估金额';
  if (billingMode === 'account') return '预估金额';
  return '预估费用';
}

export function sessionReceiptCost(costs?:ConversationCostEstimate[]) {
  return costs?.filter(cost=>cost.amount!=null).map(cost=>{
    const unit=cost.unit==='credits'?'USD 等值':cost.unit;
    return `${formatConversationCost(cost)} ${unit}`;
  }).join(' · ');
}

export function formatConversationCost(cost: ConversationCostEstimate) {
  return formatEstimatedTokenCost(cost.amount, cost.unit, !cost.complete);
}

export function dailyQuotaText(value:number|null|undefined,accounts?:import('../lib/api').DailyUserUsage['quota_by_engine']){
 const format=(share:number|null|undefined)=>share==null||!Number.isFinite(share)||share<0?null:
   share>0&&share<0.01?'<0.01%':share.toFixed(2)+'%';
 return accounts?.length?accounts.map(account=>account.name+' '+(format(account.estimated_quota_percent)??'—')).join(' · '):format(value);
}

import {bundledModelRecords,apiTariffAt,pricingSnapshot,tokenPrice,estimateBandCost} from '../model-pricing.js';

/** Current-rate equivalent, not an invoice or historical price reconstruction.
 * Source: https://learn.chatgpt.com/docs/pricing (verified 2026-11-22).
 * Values are credits per million uncached input / cached input / output. */
export const CREDIT_RATE_DATE='2026-11-22';
export const CREDIT_RATES:Record<string,readonly [number,number,number]>={
 'gpt-6.2-astra':[200,10,1000],
 'gpt-6.2-sol':[50,2.5,250],
 'gpt-6-astra':[250,25,1250],
 'gpt-6.1-sol':[50,2.5,250],
 'gpt-6.1-terra':[25,1.25,125],
 'gpt-6-sol':[50,5,250],
 'gpt-6-luna':[2.5,0.25,12.5],
 'gpt-5.6-sol':[100,10,500],
 'gpt-5.6-terra':[50,5,300],
 'gpt-5.6-luna':[5,0.5,30],
};
/** Codex USD usage is priced at 25 credits per dollar. */
export const CREDITS_PER_USD=25;
export type UsageEstimateBasis='credits'|'subscription';
export function creditRate(model:string){
 const snapshot=pricingSnapshot('codex');
 const fallback=Object.hasOwn(CREDIT_RATES,model)?CREDIT_RATES[model]:null;
 const rates=snapshot?(Object.hasOwn(snapshot.data.models,model)?snapshot.data.models[model].bands[0].rates:null):fallback?{input:fallback[0],cached:fallback[1],output:fallback[2]}:null;
 return rates?{rates,as_of:creditRateDate()}:null;
}
export function creditRateDate(){const snapshot=pricingSnapshot('codex');return snapshot?new Date(snapshot.from).toISOString().slice(0,10):CREDIT_RATE_DATE;}
// The promotion ends at midnight Pacific time, not UTC. Estimates always use
// the current rate, including for archived tokens; event dates are not prices.
const ULTRAFAST_PROMOTION_END=Date.parse('2027-03-01T00:00:00-08:00');
function speedMultiplier(model:string,tier:string|null,basis:UsageEstimateBasis,now=Date.now()):number|null{
 const is62=model==='gpt-6.2-astra'||model==='gpt-6.2-sol';
 if(!tier||tier==='default'||tier==='standard')return 1;
 const synced=pricingSnapshot('codex');
 if(synced){
  const speed=synced.data.speeds?.[model]?.[tier==='priority'?'fast':tier];
  if(!speed)return null;
  return basis==='credits'&&speed.after&&now>=speed.after.at?speed.after.credits:speed[basis];
 }
 if(tier==='fast'||tier==='priority')return basis==='subscription'&&!is62?2.5:2;
 if(tier==='ultrafast'){
  if(is62){
   if(basis==='subscription')return 6;
   return now<ULTRAFAST_PROMOTION_END?3:6;
  }
  if(model==='gpt-6-astra'||model==='gpt-6.1-sol')return basis==='subscription'?8:6;
 }
 return null;
}
export function estimateUsageCredits(model:string|null,tier:string|null,tokens:Record<string,number|null>,basis:UsageEstimateBasis='credits'):number|null{
 if(!model)return null;
 const rate=creditRate(model),multiplier=speedMultiplier(model,tier,basis);
 const amount=rate&&tokenPrice(tokens,rate.rates);
 return amount===null||multiplier===null?null:amount*multiplier;
}

export function estimateUsageBreakdown(model:string|null,tier:string|null,tokens:Record<string,number|null>,basis:UsageEstimateBasis='credits') {
 const total=estimateUsageCredits(model,tier,tokens,basis);
 if(total===null||!model)return null;
 const {rates:rate}=creditRate(model)!, multiplier=speedMultiplier(model,tier,basis)!/1e6;
 const reasoning=tokens.reasoning_output_tokens;
 return {input:(tokens.input_tokens!-tokens.cached_input_tokens!)*rate.input*multiplier,cache:tokens.cached_input_tokens!*(rate.cached??0)*multiplier,output:tokens.output_tokens!*rate.output*multiplier,reasoning:typeof reasoning==='number'&&Number.isFinite(reasoning)&&reasoning>=0&&reasoning<=tokens.output_tokens!?reasoning*rate.output*multiplier:null};
}

export function usageRateVersion(){
 return ['subscription-reference-v1',pricingSnapshot('codex')?.from??CREDIT_RATE_DATE,pricingSnapshot('openai')?.from??'flat',pricingSnapshot('xai')?.from??'flat'].join('/');
}
export function usdReferenceRateDate(){
 const snapshot=pricingSnapshot('openai');
 return snapshot?new Date(snapshot.from).toISOString().slice(0,10):creditRateDate();
}
// Public USD estimates are per request. Never select a context band from
// aggregated counters, or apply the credit multiplier to a Fast API tariff.
// The ranking batch and individual quota intervals share this plan.
export function receiptPlan(model:string|null,tier:string|null,now:number){
 if(!model)return null;
 const api=(!tier||['default','standard','fast','priority'].includes(tier))&&apiTariffAt(model.startsWith('grok-')?'xai':'openai',model,now,tier);
 if(api)return {bands:api.bands};
 // Before the first sync a flat credit equivalent loses the long-input tier.
 if((!tier||tier==='default'||tier==='standard')&&!pricingSnapshot('openai',now)){
  const item=bundledModelRecords.find(row=>row.catalog==='openai'&&row.model===model);
  const bands=item?.pricing?.bands;
  if(item?.updated_at&&Date.parse(item.updated_at)<=now&&item.pricing?.currency==='USD'&&bands&&bands.length>1&&bands.every(b=>b.min_input_tokens!=null))return {bands};
 }
 const rate=creditRate(model),multiplier=speedMultiplier(model,tier,'credits',now);
 return rate&&multiplier!==null?{bands:[{rates:rate.rates}],multiplier,divisor:CREDITS_PER_USD}:null;
}
export function receiptUsdEstimate(model:string|null,tier:string|null,tokens:Record<string,number|null>){
 const plan=receiptPlan(model,tier,Date.now());
 if(!plan)return null;
 const cost=estimateBandCost(plan.bands,tokens);
 if(!cost||!model)return null;
 if(plan.multiplier===undefined)return {amount:cost.amount,breakdown:cost.breakdown,tariff:{model,rates:cost.rates,multiplier:1}};
 const {multiplier,divisor}=plan;
 const {input,cache,output,reasoning}=cost.breakdown;
 const usd=(amount:number)=>amount*multiplier/divisor;
 const rates={input:cost.rates.input/divisor,cached:cost.rates.cached==null?null:cost.rates.cached/divisor,output:cost.rates.output/divisor};
 return {amount:usd(cost.amount),tariff:{model,multiplier,rates},breakdown:{
  input:usd(input),cache:usd(cache),output:usd(output),reasoning:reasoning===null?null:usd(reasoning),
 }};
}
export function estimateUsageUsd(model:string|null,tier:string|null,tokens:Record<string,number|null>){
 return receiptUsdEstimate(model,tier,tokens)?.amount??null;
}
export function estimateUsageUsdBreakdown(model:string|null,tier:string|null,tokens:Record<string,number|null>){
 return receiptUsdEstimate(model,tier,tokens)?.breakdown??null;
}

export function flatUsdEstimate(model:string|null,tier:string|null,tokens:Record<string,number|null>):number|null{
 const credits=estimateUsageCredits(model,tier,tokens,'credits');
 return credits===null?null:credits/CREDITS_PER_USD;
}
export function flatUsdBreakdown(model:string|null,tier:string|null,tokens:Record<string,number|null>){
 const breakdown=estimateUsageBreakdown(model,tier,tokens,'credits');
 return breakdown?{input:breakdown.input/CREDITS_PER_USD,cache:breakdown.cache/CREDITS_PER_USD,output:breakdown.output/CREDITS_PER_USD,reasoning:breakdown.reasoning===null?null:breakdown.reasoning/CREDITS_PER_USD}:null;
}

import {protocolSelector} from '../model-routing.js';
import {pricedGroup,addTariff,intervalTariffs} from '../usage-tariffs.js';
import type {AgentCostEstimate,TokenCostBreakdown} from '../types.js';
import {readAgentManagement, type StoredProvider} from '../management-store.js';
import {runtimeProviders} from '../provider-interop.js';
import {apiPricingCurrency,estimateProviderApiCost} from '../provider-pricing.js';
import {usdReferenceRateDate,receiptUsdEstimate} from './usage-credits.js';

export type CodexPricing={unit:'CNY'|'USD';provider:string;fields:StoredProvider['fields']};
export type CodexAuthMode='api'|'account'|null;
export function codexApiPricing(environment:string|null|undefined,authMode:CodexAuthMode=environment==='native'?'account':null):CodexPricing|null{
 if(environment==='native'&&authMode!=='api')return null;
 if(!environment?.startsWith('provider:')&&environment!=='native')return null;
 const id=environment==='native'?'native':environment.slice('provider:'.length);
 const providers=id.startsWith('_')?runtimeProviders('codex'):readAgentManagement('codex').providers;
 const provider=providers.find(entry=>entry.id===id);
 if(!provider)return null;
 const base=provider.fields.baseUrl;
 if(typeof base!=='string'||!base)return null;
 return {unit:apiPricingCurrency(base,provider.fields.models),provider:id,fields:provider.fields};
}
export function codexApiEstimate(pricing:CodexPricing,provider:string|null,model:string|null,tier:string|null,at:string|null,tokens:Record<string,number|null>|null):AgentCostEstimate{
 let breakdown:TokenCostBreakdown|null=null;
 let tariffs:AgentCostEstimate['tariffs'];
 // Codex retains the aggregate write count but loses the Claude 5m/1h split.
 const unknownWriteRate=!!tokens?.cache_write_input_tokens && protocolSelector(pricing.fields,'responses')(model??undefined)==='anthropic_messages';
 if(!unknownWriteRate&&tokens&&at&&(provider===pricing.provider||pricing.provider==='native')){
  if(!tier||tier==='default'||tier==='standard'){
   const estimate=estimateProviderApiCost(pricing.fields.baseUrl,pricing.fields,model,at,tokens);
   if(estimate?.unit===pricing.unit){
    breakdown=estimate.breakdown;
    tariffs=[pricedGroup(estimate.tariff,tokens)];
   }
  }
 }
 return {unit:pricing.unit,basis:'api',amount:breakdown?breakdown.input+breakdown.cache+breakdown.output:null,complete:breakdown!==null,...breakdown?{breakdown,tariffs}:{}};
}

export interface CostTotals {tariffs?:AgentCostEstimate['tariffs'];value:number;priced:number;requests:number;gaps:number;input:number;cache:number;output:number;reasoning:number;reasoningMissing:number;unit?:CodexPricing['unit']}
export const emptyCostTotals=():CostTotals=>({value:0,priced:0,requests:0,gaps:0,input:0,cache:0,output:0,reasoning:0,reasoningMissing:0});
export function recordCost(total:CostTotals,model:string|null,tier:string|null,tokens:Record<string,number|null>,api?:AgentCostEstimate){
 const reference=api?null:receiptUsdEstimate(model,tier,tokens);
 const result=api??reference;
 const group=api?.tariffs?.[0]??(reference&&pricedGroup(reference.tariff,tokens));
 if(group)total.tariffs=addTariff(total.tariffs,group);
 total.requests++;
 if(api)total.unit=api.unit as CodexPricing['unit'];
 if(result?.amount!=null && result.breakdown){total.value+=result.amount;const b=result.breakdown;total.input+=b.input;total.cache+=b.cache;total.output+=b.output;if(b.reasoning===null)total.reasoningMissing++;else total.reasoning+=b.reasoning;total.priced++;}
}
export function costDifference(end:CostTotals,start?:CostTotals):CostTotals{return {tariffs:intervalTariffs(end.tariffs,start?.tariffs,end.priced-(start?.priced??0)),unit:end.unit,value:Math.max(0,end.value-(start?.value??0)),priced:end.priced-(start?.priced??0),requests:end.requests-(start?.requests??0),gaps:end.gaps-(start?.gaps??0),input:end.input-(start?.input??0),cache:end.cache-(start?.cache??0),output:end.output-(start?.output??0),reasoning:end.reasoning-(start?.reasoning??0),reasoningMissing:end.reasoningMissing-(start?.reasoningMissing??0)};}
export function costSnapshot(total:CostTotals):AgentCostEstimate{return {tariffs:intervalTariffs(total.tariffs,undefined,total.priced),amount:total.priced?total.value:null,unit:total.unit??'USD',complete:total.requests>0&&total.priced===total.requests&&!total.gaps,...total.unit?{basis:'api'}:{rate_date:usdReferenceRateDate(),basis:'public_usd_reference'},breakdown:total.priced?{input:total.input,cache:total.cache,output:total.output,reasoning:total.reasoningMissing?null:total.reasoning}:undefined};}

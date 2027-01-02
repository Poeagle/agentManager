import type {StoredProvider} from './management-store.js';
import {apiTariffAt,tokenPriceBreakdown,confirmedClaudeMetadata,estimatePublicApiCost,publicApiModel,pricingSnapshot,type PublicApiCatalog} from './model-pricing.js';
import {deepseekCatalogModel,deepseekListRates,deepseekReferenceId,deepseekRates} from './deepseek-pricing.js';
import { isOfficialDeepSeek } from './model-routing.js';
import type {AgentModelMetadata} from './types.js';
import {storedModelCapabilities,parseModelCapabilities} from './model-capabilities.js';

type Fields = StoredProvider['fields'];
export interface ProviderBillingSnapshot {
 source:'sub2api';observedAt:number;resolvedRate:number;effectiveRate:number;peakEnabled:boolean;
 groupRate?:number;groupName?:string;groupDescription?:string;
 peakMultiplier?:number;peakStart?:string;peakEnd?:string;timeZone?:string;
}
const sub2apiOrigins=new Set(['https://sub.wanzhao.top','https://xindu.xyz']);
export function sub2ApiOrigin(baseUrl:unknown):string|null{
 try{
  if(typeof baseUrl!=='string')return null;
  const url=new URL(baseUrl);
  return url.username||url.password||url.search||url.hash?null:sub2apiOrigins.has(url.origin)?url.origin:null;
 }catch{return null;}
}
export interface ProviderBillingMetadata extends Omit<ProviderBillingSnapshot,'observedAt'|'effectiveRate'>{observedAt:string;}
type RateVersion = {at:number;rates:Record<string,number>;providerRate?:number|null;providerBilling?:ProviderBillingSnapshot;effective?:boolean;fallbackRate?:number};

export function providerRateFields(base:unknown,fields?:Fields) {
  if(!base)return [];
  if(officialApiCatalog(base)||isOfficialDeepSeek(base))return [{key:'providerRateMultiplier',label:'官方倍率',type:'text' as const,
    value:'1',readOnly:true,description:'官方 API 按官方费率计价。'}];
  return [{key:'providerRateMultiplier',label:'Provider 计费倍率',type:'text' as const,
    ...(fields?.providerRateSource==='sub2api'?{label:'Provider 自动倍率'}:{}),
    value:typeof fields?.providerRateMultiplier==='string'?fields.providerRateMultiplier:'',
    ...(fields?.providerRateSource==='sub2api'?{readOnly:true}:{}),
    description:(fields?.providerRateSource==='sub2api'?'按 Sub2API 分组自动同步倍率与峰时规则，更换分组后自动更新。':'第三方未提供模型费率时，用此倍率折算官方参考价。')+' 仅修改倍率时，保存后立即用于后续请求。'}];
}

function versions(fields?:Fields):RateVersion[] {
  return typeof fields?.modelRateVersions==='string'?JSON.parse(fields.modelRateVersions) as RateVersion[]:[];
}

function configuredRate(fields?:Fields) {
  return fields?.providerRateMultiplier ? Number(fields.providerRateMultiplier) : 1;
}

function appendRateVersion(history:RateVersion[], version:RateVersion, previous?:Fields) {
  // Legacy estimates used the current provider rate whenever no version applied.
  // Freeze that fallback before changing it so older receipts retain their cost.
  const fallbackRate=configuredRate(previous);
  for(const entry of history) entry.fallbackRate??=fallbackRate;
  if(history.at(-1)?.at!==0) history.push({at:0,rates:{},fallbackRate});
  history.unshift({...version,fallbackRate:1});
}

export function saveModelRates(next:Fields, previous?:Fields, now=Date.now()) {
  delete next.modelRateVersions;
  const sameEndpoint=next.baseUrl===previous?.baseUrl;
  const history=sameEndpoint?versions(previous):[];
  if(!sameEndpoint){delete next.providerRateSource;delete next.providerBillingSnapshot;}
  if(previous&&!sameEndpoint&&next.providerRateMultiplier===previous.providerRateMultiplier)
    delete next.providerRateMultiplier;
  if(sameEndpoint&&previous?.providerRateSource==='sub2api'&&next.providerRateMultiplier!==previous.providerRateMultiplier){
    delete next.providerRateSource;delete next.providerBillingSnapshot;
  }
  if(previous?.providerRateSource==='sub2api'&&next.providerRateMultiplier===previous.providerRateMultiplier){
    next.providerRateSource='sub2api';
    if(typeof previous.providerBillingSnapshot==='string')
      next.providerBillingSnapshot=previous.providerBillingSnapshot;
  }
  let providerRate:number|null|undefined;
  const raw=next.providerRateMultiplier;
  if(raw!==undefined){
    if(typeof raw!=='string'||(raw!==''&&(!/^\d{1,4}(?:\.\d{1,6})?$/.test(raw)||Number(raw)<=0)))
      throw Object.assign(Error('Provider 计费倍率必须为正数，最多 4 位整数和 6 位小数'),{statusCode:400});
    providerRate=raw===''?null:Number(raw);
    if(providerRate!==null&&(officialApiCatalog(next.baseUrl)||isOfficialDeepSeek(next.baseUrl)))
      throw Object.assign(Error('官方 API 按官方费率计价'),{statusCode:400});
    next.providerRateMultiplier=providerRate===null?'':String(providerRate);
  }
  const value=next.modelRateMultipliers??[];
  const invalid=()=>Object.assign(Error('模型计费倍率格式应为 模型ID=倍率，模型不得重复'),{statusCode:400});
  if(!Array.isArray(value)||value.length>256)throw invalid();
  const rates=new Map<string,number>();
  for(const line of value){
    const match=typeof line==='string'&&/^([A-Za-z0-9._:/@+\-[\]]{1,200})\s*=\s*(\d{1,4}(?:\.\d{1,6})?)$/.exec(line.trim());
    if(!match||rates.has(match[1])||Number(match[2])<=0)throw invalid();
    rates.set(match[1],Number(match[2]));
  }
  const entries=[...rates].sort(([a],[b])=>a.localeCompare(b));
  const normalized=entries.map(([model,rate])=>`${model}=${rate}`);
  if(providerRate!==history[0]?.providerRate||JSON.stringify(normalized)!==JSON.stringify(sameEndpoint?previous?.modelRateMultipliers??[]:[])){
    appendRateVersion(history,{at:now,rates:Object.fromEntries(entries),providerRate},sameEndpoint?previous:undefined);
  }
  next.modelRateMultipliers=normalized;
  if(history.length)next.modelRateVersions=JSON.stringify(history);
}

export function saveProviderBillingSnapshot(next:Fields,previous:Fields,snapshot:ProviderBillingSnapshot,at=Date.now()){
 // The upstream observation can predate local acceptance. Never reprice earlier requests.
 const history=versions(previous);
 const stored:ProviderBillingSnapshot={source:'sub2api',observedAt:snapshot.observedAt,resolvedRate:snapshot.resolvedRate,effectiveRate:snapshot.effectiveRate,peakEnabled:snapshot.peakEnabled,
  ...(snapshot.groupRate!==undefined?{groupRate:snapshot.groupRate}:{}),
  ...(snapshot.groupName?{groupName:snapshot.groupName}:{}),
  ...(snapshot.groupDescription?{groupDescription:snapshot.groupDescription}:{}),
  ...(snapshot.peakEnabled?{peakMultiplier:snapshot.peakMultiplier,peakStart:snapshot.peakStart,peakEnd:snapshot.peakEnd,timeZone:snapshot.timeZone}:{})};
 const first=history[0];
 if(!first?.effective||first.providerRate!==snapshot.effectiveRate||JSON.stringify(first.providerBilling?{...first.providerBilling,observedAt:0}:null)!==JSON.stringify({...stored,observedAt:0}))
  appendRateVersion(history,{at,rates:first?.rates??{},providerRate:snapshot.effectiveRate,providerBilling:stored,effective:true},previous);
 next.providerRateMultiplier=String(snapshot.effectiveRate);
 next.providerRateSource='sub2api';
 next.providerBillingSnapshot=JSON.stringify(stored);
 next.modelRateVersions=JSON.stringify(history);
}

export function providerBillingSnapshot(fields?:Fields):ProviderBillingSnapshot|undefined{
 if(fields?.providerRateSource!=='sub2api'||typeof fields.providerBillingSnapshot!=='string')return;
 try{const value=JSON.parse(fields.providerBillingSnapshot) as ProviderBillingSnapshot;return value.source==='sub2api'?value:undefined;}catch{return;}
}

export function providerBillingMetadata(fields?:Fields):ProviderBillingMetadata|undefined{
 const snapshot=providerBillingSnapshot(fields);if(!snapshot)return;
 const {observedAt,effectiveRate,...rest}=snapshot;
 return {...rest,observedAt:new Date(observedAt).toISOString()};
}

export function modelRate(fields:Fields|undefined,model:string|null,at=Infinity):number|undefined {
  if(!model)return undefined;
  const version=versions(fields).find(version=>version.at<=at);
  if(version?.providerRate!==undefined)return version.providerRate??undefined;
  const rates=version?.rates;
  return rates&&Object.hasOwn(rates,model)?rates[model]:undefined;
}

function rateVersion(fields:Fields|undefined,model:string|null,at:number){
 if(!model)return;
 const version=versions(fields).find(item=>item.at<=at);
 if(version?.providerRate!==undefined)return version;
 return version?.rates&&Object.hasOwn(version.rates,model)?version:undefined;
}

function isPeak(timestamp:number,snapshot:ProviderBillingSnapshot){
 if(!snapshot.peakEnabled||!snapshot.timeZone||!snapshot.peakStart||!snapshot.peakEnd)return false;
 let local:string;
 try{local=new Intl.DateTimeFormat('en-GB',{timeZone:snapshot.timeZone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(timestamp);}catch{return false;}
 return local>=snapshot.peakStart&&local<snapshot.peakEnd;
}

export function providerMultiplier(fields:Fields|undefined,model:string|null,at=Infinity){
 const version=rateVersion(fields,model,at);
 if(!version)return;
 if(version.providerRate!==undefined){
  const base=version.providerRate??undefined;
  if(base===undefined)return;
  const billing=version.providerBilling;
  return {rate:base,source:billing?.source??'manual' as const,billing};
 }
 return {rate:version.rates[model!]!,source:'manual' as const};
}

const catalogOrigins:Record<string,PublicApiCatalog>={
  'https://api.openai.com':'openai','https://api.anthropic.com':'claude','https://api.x.ai':'xai',
  'https://generativelanguage.googleapis.com':'gemini','https://api.moonshot.ai':'kimi','https://api.z.ai':'glm',
};

export function officialApiCatalog(base:unknown):PublicApiCatalog|undefined {
  if(typeof base!=='string')return;
  try{
    const url=new URL(base);
    if(!url.username&&!url.password&&!url.search&&!url.hash&&['','/v1','/v1beta','/api/paas/v4'].includes(url.pathname.replace(/\/+$/,'')))
      return catalogOrigins[url.origin];
  }catch{return undefined;}
}

export function modelApiCatalog(model:string|null):PublicApiCatalog|undefined {
  if(!model)return;
  const prefix=model.split('-')[0];
  switch(prefix){
    case 'gpt':return 'openai';
    case 'claude':return 'claude';
    case 'grok':return 'xai';
    case 'gemini':return 'gemini';
    case 'kimi':return 'kimi';
    case 'glm':return 'glm';
  }
}

const modelNamespaces:Record<string,string>={openai:'gpt-',anthropic:'claude-','x-ai':'grok-',google:'gemini-',moonshotai:'kimi-', 'z-ai':'glm-',deepseek:'deepseek-'};
export function officialModelId(model:string){
  const [namespace,id,...rest]=model.split('/');
  return id&&rest.length===0&&Object.hasOwn(modelNamespaces,namespace)&&id.startsWith(modelNamespaces[namespace])?id:model;
}

function openRouterEndpoint(base:unknown){
  return typeof base==='string'&&/^https:\/\/openrouter\.ai\/api\/v1\/*$/.test(base);
}

export function providerModelMetadata(model:string,base:unknown,fields?:Fields):AgentModelMetadata {
  const id=officialModelId(model),catalog=modelApiCatalog(id);
  const info=catalog?publicApiModel(catalog,id):deepseekCatalogModel(id);
  const confirmed=catalog==='claude'?confirmedClaudeMetadata(model):undefined;
  const endpoint=officialApiCatalog(base);
  const official=!!catalog&&catalog===endpoint||isOfficialDeepSeek(base);
  const reference=info?.api_pricing??(!official&&!endpoint&&id.startsWith('deepseek-')
    ?deepseekCatalogModel(deepseekReferenceId(id))?.api_pricing:undefined);
  const gatewayDeepseek=!!reference&&'peak' in reference&&!official&&!!sub2ApiOrigin(base);
  const listed=gatewayDeepseek?{currency:reference.currency,source:reference.source,bands:[{rates:reference.peak!}]}:reference;
  const provider=openRouterEndpoint(base)?publicApiModel('openrouter',model):undefined;
  const stored=storedModelCapabilities(fields?.modelCapabilities);
  const capabilities=Object.hasOwn(stored,model)?stored[model]:undefined;
  const officialWindow=info&&'context_window' in info?info.context_window as number|undefined:undefined;
  const officialInputs=info&&'input_modalities' in info?info.input_modalities as string[]|undefined:undefined;
  return {
    canonical_model:info&&'canonical_model' in info?info.canonical_model as string|undefined:undefined,
    release_date:confirmed?.release_date??info?.release_date,
    official_context_window:officialWindow,
    context_window:storedModelCapabilities(fields?.modelContextOverrides)[model]?.context_window
      ??capabilities?.context_window??provider?.context_window??officialWindow,
    input_modalities:capabilities?.input_modalities??provider?.input_modalities??officialInputs,
    api_pricing:listed?{...listed,reference_only:!official,provider_multiplier:official?1:provider?undefined:modelRate(fields,model)??(fields?.providerRateMultiplier?Number(fields.providerRateMultiplier):undefined)}:undefined,
    provider_pricing:provider?.api_pricing,
    provider_billing:providerBillingMetadata(fields),
  };
}

export function detectedModelMetadata(model:string,base:unknown,row:Record<string,unknown>):AgentModelMetadata{
  return {...providerModelMetadata(model,base),...parseModelCapabilities(row)};
}

export function apiPricingCurrency(base:unknown,models:unknown):'CNY'|'USD'{
  return isOfficialDeepSeek(base)||!officialApiCatalog(base)&&!openRouterEndpoint(base)&&Array.isArray(models)&&models.length>0&&
    models.every(model=>typeof model==='string'&&officialModelId(model).startsWith('deepseek-'))?'CNY':'USD';
}

export function estimateProviderApiCost(base:unknown,fields:Fields|undefined,model:string|null,at:string|null,tokens:Record<string,number|null>|null,cacheWrites?:readonly [number,number]) {
  if(!at||!model||!tokens)return null;
  const epoch=Date.parse(at);
  if(!Number.isFinite(epoch))return null;
  const official=officialApiCatalog(base),deepseek=isOfficialDeepSeek(base);
  const id=official||deepseek?model:officialModelId(model);
  const catalog=official??modelApiCatalog(id);
  const useProvider=openRouterEndpoint(base)&&!!apiTariffAt('openrouter',model,epoch);
  const useDeepseek=deepseek||!official&&!useProvider&&id.startsWith('deepseek-');
  const estimate=useProvider?estimatePublicApiCost('openrouter',model,at,tokens,cacheWrites):
    catalog&&!useDeepseek?estimatePublicApiCost(catalog,id,at,tokens,cacheWrites):null;
  const priceId=useDeepseek&&!deepseek?deepseekReferenceId(id,epoch):id;
  const gateway=!deepseek&&!!sub2ApiOrigin(base);
  const rates=useDeepseek?(deepseek?deepseekRates(priceId,epoch):gateway?deepseekListRates(priceId,epoch):deepseekRates(priceId,epoch)):estimate?.rates;
  if(!rates)return null;
  const breakdown=useDeepseek?(cacheWrites?.some(Boolean)?null:tokenPriceBreakdown(tokens,rates)):estimate?.breakdown;
  if(!breakdown)return null;
  const {versionAt,multiplier,amount,breakdown:scaled}=applyProviderRate(fields,model,epoch,breakdown,!!official||deepseek||useProvider);
  const source=useDeepseek?'deepseek':useProvider?'openrouter':catalog;
  const snapshot=source&&pricingSnapshot(source,epoch);
  const rateVersion=`${source}@${snapshot?.from??'bundled'}/${versionAt}`;
  return {rateVersion,multiplier,tariff:{model,multiplier,rates},unit:useDeepseek?'CNY' as const:'USD' as const,amount,breakdown:scaled};
}

export function applyProviderRate(fields:Fields|undefined,model:string,epoch:number,
  breakdown:{input:number;cache:number;output:number;reasoning:number|null},fixed=false) {
  const version=versions(fields).find(entry=>entry.at<=epoch);
  const providerRate=version?.providerRate;
  const schedule=version?.providerBilling;
  const peak=!version?.effective&&providerRate!==undefined&&providerRate!==null&&schedule&&isPeak(epoch,schedule)?schedule.peakMultiplier??1:1;
  const modelRate=version?.rates&&Object.hasOwn(version.rates,model)?version.rates[model]:undefined;
  const fallbackRate=fixed?1:providerRate??modelRate??version?.fallbackRate??configuredRate(fields);
  const multiplier=fallbackRate*peak;
  const {input,cache,output,reasoning}=breakdown;
  return {versionAt:version?.at??0,multiplier,amount:(input+cache+output)*multiplier,breakdown:{input:input*multiplier,cache:cache*multiplier,
    output:output*multiplier,reasoning:reasoning===null?null:reasoning*multiplier}};
}

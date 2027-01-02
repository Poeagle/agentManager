import {walletDetails,type WalletDetails} from './balance-protocol.js';
import {credentialOwner,library,libraryKeys} from './api-keys.js';
import {readAgentManagement,updateAgentManagement,type StoredProvider} from './management-store.js';
import {providerBillingSnapshot,saveProviderBillingSnapshot,sub2ApiOrigin,type ProviderBillingSnapshot} from './provider-pricing.js';

export {sub2ApiOrigin} from './provider-pricing.js';
const MAX_RESPONSE_BYTES=32768;

export type ProviderBillingFailure='unsupported'|'missing_key'|'unauthorized'|'invalid_response'|'timeout'|'network'|'too_large';
export type ProviderBillingResult={status:'available';snapshot:ProviderBillingSnapshot;details?:WalletDetails}|{status:'unavailable';error:ProviderBillingFailure};

function object(value:unknown):Record<string,unknown>{return value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{};}
function positive(value:unknown):number|null{return typeof value==='number'&&Number.isFinite(value)&&value>0?value:null;}
function clock(value:unknown):string|null{return typeof value==='string'&&/^\d{2}:\d{2}$/.test(value)&&Number(value.slice(0,2))<24&&Number(value.slice(3))<60?value:null;}
function text(value:unknown,max:number):string|undefined{
 if(typeof value!=='string')return;
 const trimmed=value.trim();
 return trimmed&&trimmed.length<=max&&!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(trimmed)?trimmed:undefined;
}

export function parseProviderBilling(value:unknown,now=Date.now()):ProviderBillingSnapshot|null{
 const data=object(value),scope=data.billing_scope;
 const resolved=positive(data.resolved_rate_multiplier),effective=positive(data.effective_rate_multiplier);
 const peakEnabled=data.peak_rate_enabled===true;
 const peakMultiplier=positive(data.peak_rate_multiplier);
 const peakStart=clock(data.peak_start),peakEnd=clock(data.peak_end);
 const timeZone=data.timezone;
 const groupRate=positive(data.group_rate_multiplier);
 const groupName=text(data.group_name,80),groupDescription=text(data.group_description,300);
 const observed=typeof data.observed_at==='string'?Date.parse(data.observed_at):now;
 if(scope!=='token'||resolved===null||effective===null||!Number.isFinite(observed))return null;
 if(peakEnabled&&(!peakMultiplier||!peakStart||!peakEnd||typeof timeZone!=='string'||!timeZone.trim()))return null;
 return {source:'sub2api',observedAt:observed,resolvedRate:resolved,effectiveRate:effective,peakEnabled,
  ...(groupRate!==null?{groupRate}:{}),...(groupName?{groupName}:{}),...(groupDescription?{groupDescription}:{}),
  ...(peakEnabled?{peakMultiplier:peakMultiplier!,peakStart:peakStart!,peakEnd:peakEnd!,timeZone:String(timeZone)}:{})};
}

export async function readProviderBilling(baseUrl:string,key:string,options:{fetch?:typeof fetch;timeoutMs?:number;maxBytes?:number;now?:number}={}):Promise<ProviderBillingResult>{
 const origin=sub2ApiOrigin(baseUrl);
 if(!origin)return {status:'unavailable',error:'unsupported'};
 if(!key)return {status:'unavailable',error:'missing_key'};
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),options.timeoutMs??5000);
 try{
  const response=await (options.fetch??fetch)(new URL('/v1/sub2api/billing?include=group',origin),{headers:{Authorization:`Bearer ${key}`,Accept:'application/json'},redirect:'error',signal:controller.signal});
  if(response.status===401||response.status===403)return {status:'unavailable',error:'unauthorized'};
  if(response.status===404)return {status:'unavailable',error:'unsupported'};
  if(!response.ok)return {status:'unavailable',error:'network'};
  const reader=response.body?.getReader();if(!reader)return {status:'unavailable',error:'invalid_response'};
  const chunks:Uint8Array[]=[];let size=0;
  try{while(true){const item=await reader.read();if(item.done)break;size+=item.value.byteLength;if(size>(options.maxBytes??MAX_RESPONSE_BYTES)){await reader.cancel();return {status:'unavailable',error:'too_large'};}chunks.push(item.value);}}finally{reader.releaseLock();}
  let data:unknown;try{data=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{return {status:'unavailable',error:'invalid_response'};}
  const snapshot=parseProviderBilling(data,options.now);
  const details=walletDetails(data,key);
  const peak=object(data).peak_rate_enabled;
  if(typeof peak==='boolean')details.peakRateEnabled=peak;
  if(Object.values(details).some(v=>typeof v==='string'&&v.includes(key))||JSON.stringify(snapshot).includes(key))return {status:'unavailable',error:'invalid_response'};
  return snapshot?{status:'available',snapshot,...(Object.keys(details).length?{details}:{})}:{status:'unavailable',error:'invalid_response'};
 }catch{return {status:'unavailable',error:controller.signal.aborted?'timeout':'network'};}finally{clearTimeout(timer);}
}

export function applyObservedBilling(agentId:string,id:string,baseUrl:string,snapshot:ProviderBillingSnapshot,versions:StoredProvider['fields'][string]|undefined,now=Date.now()){
 [agentId,id]=credentialOwner(agentId,id);
 const provider=(agentId===library?libraryKeys():readAgentManagement(agentId).providers).find(p=>p.id===id);
 if(!provider?.enabled||provider.fields.baseUrl!==baseUrl||provider.fields.modelRateVersions!==versions)return;
 const previous=providerBillingSnapshot(provider.fields);
 if(previous&&previous.observedAt>snapshot.observedAt)return;
 const fields={...provider.fields};
 saveProviderBillingSnapshot(fields,provider.fields,snapshot,now);
 if(fields.modelRateVersions===versions&&fields.providerRateMultiplier===provider.fields.providerRateMultiplier&&previous)return;
 if(agentId===library)delete fields.baseUrl;
 updateAgentManagement(agentId,current=>({...current,providers:current.providers.map(p=>p.id===id?{...p,fields}:p)}));
}

export async function refreshStoredProviderBilling(agentId:string,keyFor:(provider:StoredProvider)=>string,options:{fetch?:typeof fetch;now?:number;providerId?:string}={}):Promise<void>{
 const stored=()=>agentId===library?libraryKeys():readAgentManagement(agentId).providers;
 for(const provider of stored()){
  if(!provider.enabled||options.providerId&&provider.id!==options.providerId)continue;
  const baseUrl=provider.fields.baseUrl;
  if(typeof baseUrl!=='string'||!sub2ApiOrigin(baseUrl))continue;
  const key=keyFor(provider);
  const result=await readProviderBilling(baseUrl,key,{fetch:options.fetch,now:options.now});
  if(result.status!=='available')continue;
  const current=stored().find(p=>p.id===provider.id);
  if(!current||keyFor(current)!==key)continue;
  applyObservedBilling(agentId,provider.id,baseUrl,result.snapshot,provider.fields.modelRateVersions,options.now);
 }
}

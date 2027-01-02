/** Provider-specific wallet protocols. An origin is supported only when it is
 * explicitly registered; Responses API compatibility says nothing about billing. */
export type BalanceProtocol = 'sub2api' | 'deepseek';
export type BalanceFailure = 'missing_key' | 'unauthorized' | 'unsupported' | 'invalid_response' | 'timeout' | 'network' | 'too_large';
export interface WalletUsage {
 requests?:number;inputTokens?:number;outputTokens?:number;cacheReadTokens?:number;cacheWriteTokens?:number;
 totalTokens?:number;cost?:number;actualCost?:number;accountCost?:number;
}
export interface WalletStatistics {
 averageDurationMs?:number;todayCost?:number;totalCost?:number;todayCacheWriteTokens?:number;totalCacheWriteTokens?:number;
 dailyUsage?:(WalletUsage & {date:string})[];modelStats?:(WalletUsage & {model:string})[];
 grantedBalance?:number;toppedUpBalance?:number;groupRate?:number;
 resolvedRate?:number;peakRateEnabled?:boolean;peakMultiplier?:number;peakStart?:string;peakEnd?:string;timeZone?:string;rateObservedAt?:string;
}
const walletWindows = ['5h', '1d', '7d'] as const;
export interface WalletRateLimit {
 window: typeof walletWindows[number];
 limit: number;
 used: number;
 remaining: number;
 resetAt?: string;
}
export interface WalletDetails extends WalletStatistics {rateLimits?:WalletRateLimit[];keyName?:string;groupName?:string;groupDescription?:string;accountName?:string;planName?:string;expiresAt?:string;valid?:boolean;todayInputTokens?:number;todayOutputTokens?:number;todayCacheReadTokens?:number;totalInputTokens?:number;totalOutputTokens?:number;totalCacheReadTokens?:number;rpm?:number;tpm?:number;upstreamStatus?:'active'|'disabled'|'quota_exhausted'|'expired';todayTokens?:number;totalTokens?:number;totalRequests?:number;quotaLimit?:number;quotaUsed?:number;concurrency?:number;upstreamRate?:number;}
export type WalletResult = WalletDetails & {status:'available';amount?:number;currency:string;mode:string|null;todayActualCost:number|null;todayRequests:number|null;totalActualCost:number|null} | {status:'unavailable'|'unsupported';error:BalanceFailure};

const protocols:Record<string,BalanceProtocol>={
 'https://sub.wanzhao.top':'sub2api',
 'https://xindu.xyz':'sub2api',
 'https://api.deepseek.com':'deepseek',
};
export function balanceProtocol(baseUrl:string):BalanceProtocol|null {
 try{return protocols[new URL(baseUrl).origin]??null;}catch{return null;}
}
const number=(value:unknown):number|null=>{
 if(typeof value==='string'&&value.trim()!=='')value=Number(value);
 return typeof value==='number'&&Number.isFinite(value)&&value>=0?value:null;
};
const record=(value:unknown):Record<string,any>=>value&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,any>:{};
function usageRow(row:Record<string,unknown>):WalletUsage {
 const values={requests:row.requests,inputTokens:row.input_tokens,outputTokens:row.output_tokens,
  cacheReadTokens:row.cache_read_tokens,cacheWriteTokens:row.cache_creation_tokens??row.cache_write_tokens,
  totalTokens:row.total_tokens,cost:row.cost,actualCost:row.actual_cost,accountCost:row.account_cost};
 return Object.fromEntries(Object.entries(values).flatMap(([field,value])=>{
  const parsed=number(value);
  return parsed===null?[]:[[field,parsed]];
 }));
}
function timestamp(value: unknown): string | undefined {
 if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
}
function walletRateLimits(value: unknown): WalletRateLimit[] {
 if (!Array.isArray(value)) return [];
 const windows = value.map(record);
 return walletWindows.flatMap(window => {
  const entry = windows.find(item => item.window === window);
  const limit = number(entry?.limit), used = number(entry?.used), remaining = number(entry?.remaining);
  if (limit === null || limit === 0 || used === null || remaining === null || remaining > limit) return [];
  const resetAt = timestamp(entry?.reset_at);
  return [{window, limit, used, remaining, ...(resetAt ? {resetAt} : {})}];
 });
}
export function walletDetails(value:unknown,credential?:string):WalletDetails{
 const data=record(value),usage=record(data.usage),today=record(usage.today),total=record(usage.total);
 const key=record(data.api_key),group=record(data.group),quota=record(data.quota);
 const details:WalletDetails={};
 const label=(value:unknown)=>typeof value==='string'&&value.trim()&&value.length<=80&&!/[\x00-\x1f]|sk-|Bearer /i.test(value)?value.trim():undefined;
 const subscription=record(data.subscription);
 if(Array.isArray(data.daily_usage)){
  const days=data.daily_usage.slice(-366).flatMap((entry:unknown)=>{
   const row=record(entry),date=row.date;
   return typeof date==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(date)&&Number.isFinite(Date.parse(date))?[{date,...usageRow(row)}]:[];
  });
  if(days.length)details.dailyUsage=days;
 }
 if(Array.isArray(data.model_stats)){
  const models=data.model_stats.slice(0,200).flatMap((entry:unknown)=>{
   const row=record(entry),model=label(row.model);
   return model&&!(credential&&model.includes(credential))?[{model,...usageRow(row)}]:[];
  });
  if(models.length)details.modelStats=models;
 }
 if(['active','disabled','quota_exhausted','expired'].includes(data.status))details.upstreamStatus=data.status;
 const text={keyName:label(data.key_name??data.api_key_name??key.name),groupName:label(data.group_name??group.name??data.group??(Object.keys(subscription).length?data.planName:undefined)),
   accountName:label(data.account_name??record(data.account).name),planName:label(data.planName??data.plan_name)};
 for(const [k,v] of Object.entries(text))if(v)Object.assign(details,{[k]:v});
 const description=typeof data.group_description==='string'?data.group_description.trim():'';
 if(description&&description.length<=300&&!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(description))details.groupDescription=description;
 for(const [k,v] of Object.entries({todayTokens:today.tokens??today.total_tokens,totalTokens:total.tokens??total.total_tokens,
   todayInputTokens:today.input_tokens,todayOutputTokens:today.output_tokens,todayCacheReadTokens:today.cache_read_tokens,
   totalInputTokens:total.input_tokens,totalOutputTokens:total.output_tokens,totalCacheReadTokens:total.cache_read_tokens,
   todayCacheWriteTokens:today.cache_creation_tokens??today.cache_write_tokens,totalCacheWriteTokens:total.cache_creation_tokens??total.cache_write_tokens,
   todayCost:today.cost,totalCost:total.cost,averageDurationMs:usage.average_duration_ms,groupRate:data.group_rate_multiplier,
   rpm:usage.rpm,tpm:usage.tpm,totalRequests:total.requests,quotaLimit:quota.limit??quota.total,quotaUsed:quota.used,concurrency:data.current_concurrency,
   upstreamRate:data.effective_rate_multiplier??data.rate_multiplier??group.rate_multiplier})){
   const n=number(v);if(n!==null)Object.assign(details,{[k]:n});
 }
 const expires = timestamp(data.expires_at ?? key.expires_at ?? subscription.expires_at);
 if (expires) details.expiresAt = expires;
 if(typeof data.isValid==='boolean')details.valid=data.isValid;
 return details;
}
export function parseWallet(protocol:BalanceProtocol,value:unknown,credential?:string):WalletResult {
 const data=record(value);
 if(protocol==='deepseek'){
  const first=record(Array.isArray(data.balance_infos)?data.balance_infos[0]:null),amount=number(first.total_balance);
  if(amount===null||typeof first.currency!=='string'||!first.currency.trim())return {status:'unavailable',error:'invalid_response'};
  const granted=number(first.granted_balance),toppedUp=number(first.topped_up_balance);
  return {status:'available',amount,currency:first.currency,...(granted!==null?{grantedBalance:granted}:{}),...(toppedUp!==null?{toppedUpBalance:toppedUp}:{}),...(typeof data.is_available==='boolean'?{valid:data.is_available}:{}),mode:null,todayActualCost:null,todayRequests:null,totalActualCost:null};
 }
 const amount=number(data.balance)??number(data.remaining)??number(record(data.quota).remaining);
 const usage=record(data.usage),today=record(usage.today),total=record(usage.total);
 const rateLimits = data.mode === 'quota_limited' ? walletRateLimits(data.rate_limits) : [];
 if (amount === null && !(data.mode === 'quota_limited' && (typeof data.isValid === 'boolean' || rateLimits.length))) {
  return {status:'unavailable',error:'invalid_response'};
 }
 return {...walletDetails(data,credential),...(rateLimits.length ? {rateLimits} : {}),status:'available',...amount!==null?{amount}:{},currency:typeof data.unit==='string'&&data.unit.trim()?data.unit:'USD',mode:typeof data.mode==='string'?data.mode:null,todayActualCost:number(today.actual_cost),todayRequests:number(today.requests),totalActualCost:number(total.actual_cost)};
}

export async function readWallet(baseUrl:string,key:string,options:{fetch?:typeof fetch;timeoutMs?:number;maxBytes?:number}={}):Promise<WalletResult>{
 if(!key)return {status:'unavailable',error:'missing_key'};
 const protocol=balanceProtocol(baseUrl);
 if(!protocol)return {status:'unsupported',error:'unsupported'};
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),options.timeoutMs??8000);
 try{
  const url=new URL(protocol==='sub2api'?'/v1/usage':'/user/balance',new URL(baseUrl).origin);
  const response=await (options.fetch??fetch)(url,{headers:{Authorization:`Bearer ${key}`,Accept:'application/json'},redirect:'error',signal:controller.signal});
  if(response.status===401||response.status===403)return {status:'unavailable',error:'unauthorized'};
  if(response.status===404)return {status:'unsupported',error:'unsupported'};
  if(!response.ok)return {status:'unavailable',error:'network'};
  const reader=response.body?.getReader();if(!reader)return {status:'unavailable',error:'invalid_response'};
  const chunks:Uint8Array[]=[];let size=0;const max=options.maxBytes??262144;
  try{while(true){const result=await reader.read();if(result.done)break;size+=result.value.byteLength;if(size>max){await reader.cancel();return {status:'unavailable',error:'too_large'};}chunks.push(result.value);}}finally{reader.releaseLock();}
  try{const parsed=parseWallet(protocol,JSON.parse(Buffer.concat(chunks).toString('utf8')),key);
   for(const [k,v] of Object.entries(parsed))if(typeof v==='string'&&v.includes(key)&&['keyName','groupName','accountName','planName','currency','mode'].includes(k))return {status:'unavailable',error:'invalid_response'};
   return parsed;}catch{return {status:'unavailable',error:'invalid_response'};}
 }catch{return {status:'unavailable',error:controller.signal.aborted?'timeout':'network'};}finally{clearTimeout(timer);}
}

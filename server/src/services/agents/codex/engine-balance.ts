import {grokCredentialConfigured} from './grok-subscription.js';
import {geminiCredentialConfigured} from './gemini-subscription.js';
import {legacyOwner} from '../legacy-provider-bindings.js';
import {routeSecret,credentialOwner,sealed as storedSecret,library,sealedApiSecret,storedWalletIdentity,walletIdentity} from '../api-keys.js';
import {loadEnvironmentModelCatalog} from './controls.js';
import {createHash} from 'crypto';
import {statSync} from 'fs';
import {homedir} from 'os';
import {join} from 'path';
import {getDb} from '../../../db/index.js';
import {broadcastEphemeral,codexAccountStatusUpdatedEvent} from '../../event-store.js';
import {applyObservedBilling,readProviderBilling} from '../provider-billing.js';
import {readAgentManagement} from '../management-store.js';
import {runtimeProviders} from '../provider-interop.js';
import {allCodexEnvironments,environmentConnection,engineForEnvironment,getCodexEnvironment} from './environments.js';
import {accountCommandInput,localCommandInput} from './account-transport.js';
import {runInCodexEngine} from './engine-context.js';
import {withCodexConnection} from './stream.js';
import {nativeCodexConnectionConfig,providerApiKey,providerApiKeyConfigured} from './management.js';
import {balanceProtocol,readWallet,type WalletDetails,type BalanceFailure} from '../balance-protocol.js';

type AuthMode='account'|'api';
type Cached=WalletDetails & {auth_mode:AuthMode|null;providerId?:string;groupKey?:string;origin?:string;status:'available'|'unavailable'|'unsupported'|'stale';amount?:number;currency?:string;mode?:string|null;todayActualCost?:number|null;todayRequests?:number|null;totalActualCost?:number|null;checkedAt?:string|null;error?:BalanceFailure|'auth_unknown'};
const pending=new Map<string,Promise<void>>();
let timer:ReturnType<typeof setTimeout>|undefined,stopped=true;
function sourceProvider(e:ReturnType<typeof getCodexEnvironment>){
 return e.kind==='provider'?runtimeProviders('codex').find(p=>p.id===e.provider):undefined;
}
function sourceIdentity(id:string,e=getCodexEnvironment(id),p=sourceProvider(e)):string {
 const provider=e.kind==='native'?'native':e.provider;
 const sealed = provider ? storedSecret(...legacyOwner(provider)) : '';
 const envKey=e.kind==='native'?nativeCodexConnectionConfig().envKey:p?.fields.envKey;
 const env=typeof envKey==='string'?process.env[envKey]||'':'';
 // Rate snapshots change independently of the wallet and model catalogue.
 const fields=p&&Object.fromEntries(Object.entries(p.fields).filter(([name])=>
  !['providerBillingSnapshot','providerRateSource','providerRateMultiplier','modelRateVersions'].includes(name)));
 const home=process.env.CODEX_HOME||join(homedir(),'.codex');
 const files=e.kind==='native'?['config.toml','auth.json'].map(file=>{try{const stat=statSync(join(home,file));return [stat.mtimeMs,stat.size];}catch{return null;}}):null;
 return createHash('sha256').update(JSON.stringify([e.kind,e.connection,fields,p?.id.startsWith('_key_')?sealedApiSecret(p):sealed??'',env,home,files])).digest('hex');
}
type ModelSnapshot = Awaited<ReturnType<typeof loadEnvironmentModelCatalog>>;
type CatalogEntry = { identity: string; data?: ModelSnapshot; checked_at: string | null; failed?: boolean };
const modelCatalogs = new Map<string,CatalogEntry>();
const listeners = new Set<(id:string,entry:CatalogEntry)=>void>();
// Share only the model inventory. The runner checks sourceIdentity and current
// grants itself, including during a platform outage.
export function observeModelCatalogs(send:(id:string,entry:CatalogEntry)=>void) {
  for(const [id,entry] of modelCatalogs) if(entry.data)send(id,entry);
  listeners.add(send);
  return ()=>listeners.delete(send);
}
export function receiveModelCatalog(id:string,entry:CatalogEntry) {
  const previous=modelCatalogs.get(id);
  if (!entry.data || !entry.checked_at || (previous?.checked_at && previous.checked_at>entry.checked_at)) return;
  modelCatalogs.set(id,entry);
  if(modelCatalogs.size>100)modelCatalogs.delete(modelCatalogs.keys().next().value!);
}
const loadingModels = new Map<string, Promise<void>>();

export function cachedEngineModelCatalog(id: string, environment?:ReturnType<typeof getCodexEnvironment>) {
 const cached = modelCatalogs.get(id);
 const entry = cached && cached.identity === sourceIdentity(id,environment) ? cached : undefined;
 const checked_at = entry?.checked_at ?? null;
 const stale = entry?.failed || (checked_at && Date.now()-Date.parse(checked_at)>600_000);
 return {
  models: entry?.data?.models ?? [],
  default_model: entry?.data?.default_model ?? null,
  state: entry?.data ? stale ? 'stale' as const : 'ready' as const : entry?.failed ? 'unavailable' as const : 'pending' as const,
  checked_at,
 };
}

export function refreshEngineModelCatalog(id: string): Promise<void> {
 const pending = loadingModels.get(id);
 if (pending) return pending;
 const identity = sourceIdentity(id);
 const refresh = (async () => {
  try {
   const data = await loadEnvironmentModelCatalog(id);
   if (sourceIdentity(id) === identity) modelCatalogs.set(id, {identity,data,checked_at:new Date().toISOString()});
  } catch {
   const previous = modelCatalogs.get(id);
   if (sourceIdentity(id) === identity) {
    modelCatalogs.set(id, {...(previous?.identity===identity?previous:{identity,checked_at:null}),failed:true});
   }
  }
  if(modelCatalogs.size>100)modelCatalogs.delete(modelCatalogs.keys().next().value!);
  const current = modelCatalogs.get(id);
  if(current?.data)for(const send of listeners)send(id,current);
 })().finally(() => loadingModels.delete(id));
 loadingModels.set(id,refresh);
 return refresh;
}

export function initEngineBalance(){getDb().exec('CREATE TABLE IF NOT EXISTS codex_engine_balance (id TEXT PRIMARY KEY, identity TEXT NOT NULL, data TEXT NOT NULL)');}
const script=`import json,os,pathlib,sys
try:
 p=json.load(sys.stdin); home=pathlib.Path(p['home']) if p.get('home') else pathlib.Path(os.environ.get('CODEX_HOME') or pathlib.Path.home()/'.codex')
 config={}
 if not p.get('runtime_provider'):
  try:
   import tomllib
   config=tomllib.loads((home/'config.toml').read_text())
  except Exception:pass
 provider=config.get('model_providers',{}).get(config.get('model_provider',''),{})
 try:auth=json.loads((home/'auth.json').read_text()) if (home/'auth.json').exists() else {}
 except Exception:auth={}
 envkey=p.get('envkey') or provider.get('env_key','')
 print(json.dumps({'base':provider.get('base_url',''),'provider':config.get('model_provider',''),'key':os.environ.get(envkey,'') or auth.get('OPENAI_API_KEY',''),'envkey':envkey}))
except Exception: print('{}')`;
async function apiConfig(id:string,runtime?:{providerId:string;base:string;envkey:string}):Promise<{base:string;key:string;providerId:string}>{
 const e=getCodexEnvironment(id);
 if(e.kind==='provider'){
  const p=runtimeProviders('codex').find(p=>p.id===e.provider);
  const env=typeof p?.fields.envKey==='string'?p.fields.envKey:'';
  return {base:typeof p?.fields.baseUrl==='string'?p.fields.baseUrl:'',providerId:e.provider||'',key:e.provider?.startsWith('_claude_')?routeSecret(e.provider):providerApiKey(e.provider!)||(env?process.env[env]||'':'')};
 }
 const home=e.connection?.codexHome||'';
 const input=JSON.stringify({home,runtime_provider:runtime?.providerId||'',envkey:runtime?.envkey||''});
 const raw=e.kind==='account'?await accountCommandInput(environmentConnection(e),script,input):await localCommandInput(script,input);
 const result=JSON.parse(raw) as {base?:unknown;key?:unknown;envkey?:unknown;provider?:unknown};
 const env=e.kind==='native'&&typeof result.envkey==='string'?process.env[result.envkey]||'':'';
 return {base:runtime?.base||(typeof result.base==='string'?result.base:''),providerId:runtime?.providerId||(typeof result.provider==='string'?result.provider:''),key:env||(typeof result.key==='string'?result.key:'')};
}
function saveEngineBalance(id: string, identity: string, balance: Cached) {
  const result = getDb().prepare(`
    INSERT INTO codex_engine_balance (id, identity, data) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET identity = excluded.identity, data = excluded.data
    WHERE identity <> excluded.identity OR data <> excluded.data
  `).run(id, identity, JSON.stringify(balance));
  if (result.changes) broadcastEphemeral({ type: codexAccountStatusUpdatedEvent });
}

export function managedWallet(e:Pick<ReturnType<typeof getCodexEnvironment>,'kind'|'provider'>){
 if(e.kind==='native')return nativeCodexConnectionConfig().apiMode;
 return !!e.provider&&(e.provider.startsWith('_key_')||e.provider.startsWith('_claude_')||providerApiKeyConfigured(e.provider));
}

function sample(base:string,key:string){
 return {wallet:readWallet(base,key),billing:readProviderBilling(base,key)};
}
export type WalletRound=Map<string,ReturnType<typeof sample>>;
const active:WalletRound=new Map();
function sampleKey(base:string,key:string,round?:WalletRound){
 const token=walletIdentity(base,key);
 let request=round?.get(token)??active.get(token);
 if(!request){
  request=sample(base,key);
  active.set(token,request);
  void Promise.allSettled([request.wallet,request.billing]).then(()=>active.delete(token));
 }
 round?.set(token,request);
 return request;
}

function billingOwner(provider:ReturnType<typeof sourceProvider>){
 const [agent,id]=provider?.id.startsWith('_key_')
   ? credentialOwner(String(provider.fields.sourceAgent||library),String(provider.fields.sourceId||provider.id))
   : credentialOwner(...legacyOwner(provider?.id??'native'));
 return {agent,id};
}

// Only compare authorized bindings. The equality token stays inside this call.
export function walletRepresentatives(environments: Array<{id:string;enabled:boolean;can_control:boolean;provider?:string}>){
 const providers=new Map(runtimeProviders('codex').map(p=>[p.id,p]));
 const representatives=new Map<string,string>();
 const visible=new Map<string,string>();
 for(const environment of environments){
  if(!environment.enabled)continue;
  const native=environment.id==='native'&&environment.can_control?nativeCodexConnectionConfig():null;
  const provider=environment.provider?providers.get(environment.provider):undefined;
  const base=native?.apiMode?native.baseUrl:provider?.fields.baseUrl;
  if(typeof base!=='string'||!balanceProtocol(base))continue;
  const owner=billingOwner(provider);
  const identity=storedWalletIdentity(base,owner.agent,owner.id,native?process.env[native.envKey]:undefined);
  if(!identity)continue;
  const representative=representatives.get(identity)??environment.id;
  representatives.set(identity,representative);
  visible.set(environment.id,representative);
 }
 return visible;
}

export function upstreamAddress(base:unknown):{origin?:string;groupKey?:string}{
 if(typeof base!=='string')return {};
 try{
  const {origin,pathname}=new URL(base);
  const path=pathname.replace(/\/+$/,'').replace(/\/v1$/,'');
  return {origin,groupKey:createHash('sha256').update(origin+path).digest('hex')};
 }catch{return {};}
}

export async function collectEngineBalance(id:string,round?:WalletRound):Promise<void>{
 if(pending.has(id))return pending.get(id)!;
 const task=(async()=>{
  const e=getCodexEnvironment(id);if(!e.enabled)return;const sourceKey=sourceIdentity(id);
  const storedConfig=e.kind==='native'?nativeCodexConnectionConfig():null;
  let auth:AuthMode|null=null,runtimeProviderId:string|null=null,runtimeConfig:{providerId:string;base:string;envkey:string}|undefined;
  const managed=storedConfig?.apiMode??managedWallet(e);
  if(managed)auth='api';
  else try{
   const {result,config}=await runInCodexEngine(await engineForEnvironment(id),()=>withCodexConnection(async request=>({result:await request('account/read',{}),config:await request('config/read',{}).catch(()=>null)})));
   const settings=config?.config as Record<string,any>|undefined,provider=settings?.model_providers?.[settings?.model_provider];
   if(typeof settings?.model_provider==='string'&&settings.model_provider)runtimeProviderId=settings.model_provider;
   if(runtimeProviderId&&provider)runtimeConfig={providerId:runtimeProviderId,base:typeof provider.base_url==='string'?provider.base_url:'',envkey:typeof provider.env_key==='string'?provider.env_key:''};
   if(provider&&(typeof provider.env_key==='string'&&provider.env_key||provider.requires_openai_auth===false)||result.account?.type==='apiKey'||!result.account&&result.requiresOpenaiAuth===false)auth='api';
   else if(result.account?.type==='chatgpt'||result.account?.type==='chatgptAuthTokens')auth='account';
  }catch{ /* No runtime authentication available. */ }
  if(auth!=='api'){
   const current=cachedEngineBalance(id,'upstream');
   if(sourceIdentity(id)!==sourceKey)return;
   if(auth==='account')saveEngineBalance(id,sourceKey,{auth_mode:'account',status:'unsupported'});
   else saveEngineBalance(id,sourceKey,current.auth_mode?{...current,status:current.checkedAt?'stale':'unavailable',error:'auth_unknown'}:{auth_mode:null,status:'unavailable',error:'auth_unknown'});
   return;
  }
  // Keep the configured endpoint and credential together. A previous login's
  // auth.json may still be present after switching to a managed API key.
  let cfg:{base:string;key:string;providerId:string};
  if(storedConfig?.apiMode){
   cfg={base:storedConfig.baseUrl,providerId:storedConfig.providerId,
    key:providerApiKey('native')||process.env[storedConfig.envKey]||''};
  }else{
   try{cfg=await apiConfig(id,runtimeConfig);}
   catch{cfg={base:runtimeConfig?.base||'',key:'',providerId:runtimeConfig?.providerId||''};}
   if(storedConfig)cfg={...cfg,base:cfg.base||storedConfig.baseUrl,providerId:cfg.providerId||storedConfig.providerId};
   if(runtimeProviderId&&cfg.providerId&&runtimeProviderId!==cfg.providerId)cfg={base:'',key:'',providerId:runtimeProviderId};
  }
  const identity=sourceKey;
  const row=getDb().prepare('SELECT identity,data FROM codex_engine_balance WHERE id=?').get(id) as {identity:string;data:string}|undefined;
  const previous:Cached|undefined=row?.identity===identity?JSON.parse(row.data):undefined;
  const sample=managed&&cfg.key&&balanceProtocol(cfg.base)?sampleKey(cfg.base,cfg.key,round):undefined;
  const provider=sourceProvider(e)??(storedConfig?readAgentManagement('codex').providers.find(p=>p.id==='native'):undefined);
  const billing=sample?.billing.then(result=>{
   if(result.status==='available'&&getCodexEnvironment(id).enabled&&sourceIdentity(id)===sourceKey){
    const owner=billingOwner(provider);
    applyObservedBilling(owner.agent,owner.id,cfg.base,result.snapshot,provider?.fields.modelRateVersions);
   }
   return result;
  }).catch(()=>undefined); // A failed rate update must not discard a successful wallet reading.
  const [result,rate]=await Promise.all([sample?.wallet??readWallet(cfg.base,cfg.key),billing]);
  const {origin,groupKey}=upstreamAddress(cfg.base);
  let next:Cached;
  if(result.status==='available'){
   next={auth_mode:'api',providerId:cfg.providerId,groupKey,origin,...result,checkedAt:new Date().toISOString()};
   if(rate?.status==='available'){
     const {upstreamStatus,valid,...details}=rate.details??{};
     Object.assign(next,details,{upstreamStatus:result.upstreamStatus??upstreamStatus,valid:result.valid??valid});
   }
  }
  else if(previous?.checkedAt)next={...previous,status:'stale',error:result.error};
  else next={auth_mode:'api',providerId:cfg.providerId,groupKey,origin,...result};
  if(rate?.status==='available'){
   next.upstreamRate=rate.snapshot.effectiveRate;
   next.resolvedRate=rate.snapshot.resolvedRate;
   next.rateObservedAt=new Date(rate.snapshot.observedAt).toISOString();
   next.peakRateEnabled=rate.details?.peakRateEnabled;
   if(rate.snapshot.peakEnabled){
    next.peakMultiplier=rate.snapshot.peakMultiplier;
    next.peakStart=rate.snapshot.peakStart;
    next.peakEnd=rate.snapshot.peakEnd;
    next.timeZone=rate.snapshot.timeZone;
   }
  }
  if(getCodexEnvironment(id).enabled&&sourceIdentity(id)===sourceKey)saveEngineBalance(id,identity,next);
 })();pending.set(id,task);try{await task;}finally{pending.delete(id);}
}
// Preserve the URL identity of collected history and pricing. Only wallet reports
// partition an upstream by account. Never write the derived key into the cache.
export function cachedEngineBalance(id:string,scope:'wallet'|'upstream'='wallet',environment=getCodexEnvironment(id)):Cached{
 const provider=sourceProvider(environment);
 initEngineBalance();
 const row=getDb().prepare('SELECT data FROM codex_engine_balance WHERE id=? AND identity=?').get(id,sourceIdentity(id,environment,provider)) as {data:string}|undefined;
 if(!row){
  if(id==='native'){
   const native=nativeCodexConnectionConfig();
   if(native.authMode==='api')return {auth_mode:'api',status:'unavailable',error:'auth_unknown'};
   if(native.authMode==='account')return {auth_mode:'account',status:'unsupported'};
  }
  return {auth_mode:null,status:'unavailable',error:'auth_unknown'};
 }
 const data:Cached=JSON.parse(row.data);
 if(scope==='wallet'&&data.auth_mode==='api'&&data.groupKey){
  const account=provider?.fields.account;
  if(typeof account==='string'&&account.trim())data.accountName=account.trim();
  const subscription=provider&&(grokCredentialConfigured(provider.id)||geminiCredentialConfigured(provider.id));
  const identity=subscription?['subscription',id]:['api',data.accountName||null];
  data.groupKey=createHash('sha256').update(JSON.stringify([data.groupKey,...identity])).digest('hex');
 }
 if(data.status==='available'&&data.checkedAt&&Date.now()-Date.parse(data.checkedAt)>(managedWallet(environment)?60_000:600_000))return {...data,status:'stale'};
 return data;
}
// The Claude wallet view uses the same authorized binding and sampling job.
// Keep its transient-failure contract and expose only the public wallet fields.
export async function readSharedWallet(id:string,refresh:boolean){
 const environment=allCodexEnvironments().find(e=>e.id===id&&e.enabled);
 if(!environment||!managedWallet(environment))return {status:'unsupported',error:'unsupported'};
 const identity=sourceIdentity(id,environment);
 let value=cachedEngineBalance(id,'upstream');
 if(refresh||value.error==='auth_unknown'){
  if(pending.size>=35&&!pending.has(id))throw Object.assign(Error('钱包队列已满'),{statusCode:503});
  await collectEngineBalance(id);
  if(sourceIdentity(id)!==identity)throw Object.assign(Error('钱包配置已变更'),{statusCode:409});
  value=cachedEngineBalance(id,'upstream');
 }
 const {groupKey,auth_mode,providerId,...wallet}=value;
 if(wallet.status!=='stale')return wallet;
 if(wallet.checkedAt&&Date.now()-Date.parse(wallet.checkedAt)<900_000&&(!wallet.error||['timeout','network'].includes(wallet.error)))
  return {...wallet,status:'available',stale:true,lastSuccessAt:wallet.checkedAt};
 return {origin:wallet.origin,status:'unavailable',error:wallet.error};
}

// Keep engine discovery and model loading on their slower schedule. The Key
// sampler never needs to launch an engine or open a remote account connection.
export function startEngineBalance(){
 initEngineBalance();
 stopped=false;
 const tick=async()=>{
  try{
   const providers=runtimeProviders('codex');
   for(const e of allCodexEnvironments()){
    if(stopped)break;
    if(!e.enabled)continue;
    const models=!e.provider?.startsWith('_')&&!providers.some(p=>p.id===e.provider&&p.fields.upstreamId);
    await Promise.allSettled([!managedWallet(e)&&collectEngineBalance(e.id),models&&refreshEngineModelCatalog(e.id)]);
   }
  }catch{/* Retry discovery on the next pass. */}
  finally{if(!stopped)timer=setTimeout(tick,300_000).unref();}
 };
 timer=setTimeout(tick,1000).unref();
}
export async function stopEngineBalance(){stopped=true;clearTimeout(timer);await Promise.allSettled([...pending.values(),...loadingModels.values()]);modelCatalogs.clear();}

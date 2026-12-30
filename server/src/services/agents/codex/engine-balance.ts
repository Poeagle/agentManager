import {grokCredentialConfigured} from './grok-subscription.js';
import {geminiCredentialConfigured} from './gemini-subscription.js';
import {sealedApiSecret} from '../api-keys.js';
import {loadEnvironmentModelCatalog} from './controls.js';
import {createHash} from 'crypto';
import {statSync} from 'fs';
import {homedir} from 'os';
import {join} from 'path';
import {getDb} from '../../../db/index.js';
import {broadcastEphemeral,codexAccountStatusUpdatedEvent} from '../../event-store.js';
import {readProviderBilling,sub2ApiOrigin} from '../provider-billing.js';
import {runtimeProviders} from '../management-store.js';
import {allCodexEnvironments,environmentConnection,engineForEnvironment,getCodexEnvironment} from './environments.js';
import {accountCommandInput,localCommandInput} from './account-transport.js';
import {runInCodexEngine} from './engine-context.js';
import {withCodexConnection} from './stream.js';
import {nativeCodexConnectionConfig,providerApiKey,providerApiKeyConfigured} from './management.js';
import {readWallet,type WalletDetails,type BalanceFailure} from '../balance-protocol.js';

type AuthMode='account'|'api';
type Cached=WalletDetails & {auth_mode:AuthMode|null;providerId?:string;groupKey?:string;origin?:string;status:'available'|'unavailable'|'unsupported'|'stale';amount?:number;currency?:string;mode?:string|null;todayActualCost?:number|null;todayRequests?:number|null;totalActualCost?:number|null;checkedAt?:string|null;error?:BalanceFailure|'auth_unknown'};
const pending=new Map<string,Promise<void>>();
let timer:ReturnType<typeof setTimeout>|undefined,stopped=true;
function sourceProvider(e:ReturnType<typeof getCodexEnvironment>){
 return e.kind==='provider'?runtimeProviders('codex').find(p=>p.id===e.provider):undefined;
}
function sourceIdentity(id:string,e=getCodexEnvironment(id),p=sourceProvider(e)):string {
 const sealed=e.provider?.startsWith('_claude_')?(getDb().prepare('SELECT value FROM settings WHERE key=?').get('agent_management_claude_provider_secret:'+e.provider.slice(8)) as {value:string}|undefined)?.value:e.provider?(getDb().prepare('SELECT value FROM settings WHERE key=?').get(`agent_management_codex_provider_secret:${e.provider}`) as {value:string}|undefined)?.value:'';
 const env=typeof p?.fields.envKey==='string'?process.env[p.fields.envKey]||'':'';
 const home=process.env.CODEX_HOME||join(homedir(),'.codex');
 const files=e.kind==='native'?['config.toml','auth.json'].map(file=>{try{const stat=statSync(join(home,file));return [stat.mtimeMs,stat.size];}catch{return null;}}):null;
 return createHash('sha256').update(JSON.stringify([e.kind,e.connection,p?.fields,p?.id.startsWith('_key_')?sealedApiSecret(p):sealed,env,home,files])).digest('hex');
}
type ModelSnapshot = Awaited<ReturnType<typeof loadEnvironmentModelCatalog>>;
const modelCatalogs = new Map<string, { identity: string; data?: ModelSnapshot; checked_at: string | null; failed?: boolean }>();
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
  return {base:typeof p?.fields.baseUrl==='string'?p.fields.baseUrl:'',providerId:e.provider||'',key:e.provider?.startsWith('_claude_')?(await import('../claude/providers.js')).claudeProviderApiKey(e.provider.slice(8)):providerApiKey(e.provider!)||(env?process.env[env]||'':'')};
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

export async function collectEngineBalance(id:string):Promise<void>{
 if(pending.has(id))return pending.get(id)!;
 const task=(async()=>{
  const e=getCodexEnvironment(id);if(!e.enabled)return;const sourceKey=sourceIdentity(id);
 const storedConfig=e.kind==='native'?nativeCodexConnectionConfig():null;
  let auth:AuthMode|null=null,runtimeProviderId:string|null=null,runtimeConfig:{providerId:string;base:string;envkey:string}|undefined;
  if(e.provider&&(e.provider.startsWith('_key_')||e.provider.startsWith('_claude_')||providerApiKeyConfigured(e.provider)))auth='api';
  else try{
   const {result,config}=await runInCodexEngine(await engineForEnvironment(id),()=>withCodexConnection(async request=>({result:await request('account/read',{}),config:await request('config/read',{}).catch(()=>null)})));
   const settings=config?.config as Record<string,any>|undefined,provider=settings?.model_providers?.[settings?.model_provider];
   if(typeof settings?.model_provider==='string'&&settings.model_provider)runtimeProviderId=settings.model_provider;
   if(runtimeProviderId&&provider)runtimeConfig={providerId:runtimeProviderId,base:typeof provider.base_url==='string'?provider.base_url:'',envkey:typeof provider.env_key==='string'?provider.env_key:''};
   if(storedConfig?.apiMode||provider&&(typeof provider.env_key==='string'&&provider.env_key||provider.requires_openai_auth===false)||result.account?.type==='apiKey'||!result.account&&result.requiresOpenaiAuth===false)auth='api';
   else if(result.account?.type==='chatgpt'||result.account?.type==='chatgptAuthTokens')auth='account';
  }catch{
   if(storedConfig?.apiMode)auth='api';
  }
  if(auth!=='api'){
   const current=cachedEngineBalance(id,'upstream');
   if(sourceIdentity(id)!==sourceKey)return;
   if(auth==='account')saveEngineBalance(id,sourceKey,{auth_mode:'account',status:'unsupported'});
   else saveEngineBalance(id,sourceKey,current.auth_mode?{...current,status:current.amount!==undefined?'stale':'unavailable',error:'auth_unknown'}:{auth_mode:null,status:'unavailable',error:'auth_unknown'});
   return;
  }
  let cfg:{base:string;key:string;providerId:string};try{cfg=await apiConfig(id,runtimeConfig);}catch{cfg={base:runtimeConfig?.base||'',key:'',providerId:runtimeConfig?.providerId||''};}
  if(e.kind==='native'&&(!cfg.base||!cfg.providerId)){
   if(storedConfig)cfg={...cfg,base:cfg.base||storedConfig.baseUrl,providerId:cfg.providerId||storedConfig.providerId};
  }
  if(e.kind==='native'&&!cfg.key){
   if(storedConfig?.apiMode)cfg.key=providerApiKey('native')||(storedConfig.envKey?process.env[storedConfig.envKey]||'':'');
  }
  if(runtimeProviderId&&cfg.providerId&&runtimeProviderId!==cfg.providerId)cfg={base:'',key:'',providerId:runtimeProviderId};
  const identity=sourceKey;
  const row=getDb().prepare('SELECT identity,data FROM codex_engine_balance WHERE id=?').get(id) as {identity:string;data:string}|undefined;
  const previous:Cached|undefined=row?.identity===identity?JSON.parse(row.data):undefined;
  const result=await readWallet(cfg.base,cfg.key);
  let groupKey:string|undefined,origin:string|undefined;
  try{const url=new URL(cfg.base);origin=url.origin;const path=url.pathname.replace(/\/+$/,'').replace(/\/v1$/,'');groupKey=createHash('sha256').update(origin+path).digest('hex');}catch{/* No valid upstream URL. */}
  let next:Cached;
  if(result.status==='available'){
   next={auth_mode:'api',providerId:cfg.providerId,groupKey,origin,...result,checkedAt:new Date().toISOString()};
   if(e.provider&&providerApiKeyConfigured(e.provider)&&sub2ApiOrigin(cfg.base)){
     const billing=await readProviderBilling(cfg.base,cfg.key);
     if(billing.status==='available')Object.assign(next,billing.details,{upstreamRate:billing.snapshot.effectiveRate});
   }
  }
  else if(previous?.amount!==undefined)next={...previous,status:'stale',error:result.error};
  else next={auth_mode:'api',providerId:cfg.providerId,groupKey,origin,...result};
  if(getCodexEnvironment(id).enabled&&sourceIdentity(id)===sourceKey)saveEngineBalance(id,identity,next);
 })();pending.set(id,task);try{await task;}finally{pending.delete(id);}
}
// Preserve the URL identity of collected history and pricing. Only wallet reports
// partition an upstream by account. Never write the derived key into the cache.
export function cachedEngineBalance(id:string,scope:'wallet'|'upstream'='wallet'):Cached{
 const environment=getCodexEnvironment(id);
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
 if(data.status==='available'&&data.checkedAt&&Date.now()-Date.parse(data.checkedAt)>600000)return {...data,status:'stale'};
 return data;
}
export function startEngineBalance(){initEngineBalance();stopped=false;const configured=Number(process.env.AGENTMANAGER_CODEX_BALANCE_INTERVAL_MS);const interval=Number.isSafeInteger(configured)&&configured>=60000&&configured<=86400000?configured:300000;const tick=async()=>{try{for(const e of allCodexEnvironments()){if(stopped)break;if(e.enabled)await Promise.allSettled([collectEngineBalance(e.id),!e.provider?.startsWith('_')&&!runtimeProviders('codex').some(p=>p.id===e.provider&&p.fields.upstreamId)&&refreshEngineModelCatalog(e.id)]);}}catch{/* Retry on the next pass. */}finally{if(!stopped){timer=setTimeout(()=>void tick(),interval);timer.unref();}}};timer=setTimeout(()=>void tick(),1000);timer.unref();}
export async function stopEngineBalance(){stopped=true;clearTimeout(timer);await Promise.allSettled([...pending.values(),...loadingModels.values()]);modelCatalogs.clear();}

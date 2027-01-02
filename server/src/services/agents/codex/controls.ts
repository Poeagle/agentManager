import {AgentAccountHandoffError} from '../submission.js';
import {cachedAccountStatus} from './account-status.js';
import {canUseEnvironment} from '../environment-access.js';
import {rememberCodexSettings,codexSettings} from './settings-state.js';
import {currentCodexEngine,defaultCodexEngine,configuredCodexEngines,runInCodexEngine,rememberCodexProvider,engineForProvider,type CodexEngine} from './engine-context.js';
import type {AgentModelMetadata,ModelPreference} from '../types.js';
import {open,readFile,stat} from 'fs/promises';
import {join} from 'path';
import {homedir} from 'os';
import {creditRate} from './usage-credits.js';
import {runtimeProviders} from '../provider-interop.js';
import {providerModelMetadata} from '../provider-pricing.js';

import {findCodexRollout} from './rollout.js';
import {withCodexConnection} from './stream.js';
import {installedCodexVersion} from './version.js';
import {execFile} from 'child_process';
import {promisify} from 'util';
import type {ConversationUsage} from '../../conversation-usage.js';
import {codexUsageCounters} from './runtime.js';
import {safeGitEnv} from '../../git-config.js';
import {codexPlatformToolConfig,codexResumeParams} from './commands.js';
const execute=promisify(execFile);

export interface ModelChoice extends AgentModelMetadata {input_modalities?:string[];default_service_tier?:string|null;service_tiers?:Array<{id:string;name:string;description:string}>;provider?:string;model:string;name:string;description:string;efforts:Array<{value:string;description:string}>;defaultEffort:string}
export type {ModelPreference} from '../types.js';
const finite=(n:unknown):number|null=>typeof n==='number'&&Number.isFinite(n)&&n>=0?n:null;
function windows(value:any,camel=false) {return [value?.primary,value?.secondary].flatMap(window=>{
  const used=finite(camel?window?.usedPercent:window?.used_percent),minutes=finite(camel?window?.windowDurationMins:window?.window_minutes);
  return used===null||minutes===null?[]:[{used_percent:Math.min(100,used),minutes,resets_at:finite(camel?window?.resetsAt:window?.resets_at)}];
});}
interface Telemetry {model:string|null;effort:string|null;permission:string|null;approval:string|null;service_tier:string|null;usage:ConversationUsage|null;limits:ReturnType<typeof windows>;observed_at:string|null}
const empty=():Telemetry=>({model:null,effort:null,permission:null,approval:null,service_tier:null,usage:null,limits:[],observed_at:null});
const telemetryCache=new Map<string,{size:number;inode:number;device:number;mtime:number;ctime:number;partial:Buffer;data:Telemetry}>();
/** Only allowlisted public counters and settings are retained. No tool output,
 * credentials, prompts or reasoning text is sent to the browser. */
export async function readConversationTelemetry(threadId:string):Promise<Telemetry> {
  const path=await findCodexRollout(threadId);if(!path)return empty();
  const handle=await open(path,'r');
  try {
    const stat=await handle.stat(),saved=telemetryCache.get(path);
    if(saved&&saved.size===stat.size&&saved.inode===stat.ino&&saved.device===stat.dev&&saved.mtime===stat.mtimeMs&&saved.ctime===stat.ctimeMs)return saved.data;
    const resumed=!!saved&&saved.inode===stat.ino&&saved.device===stat.dev&&saved.size<stat.size;
    const data:Telemetry=resumed?{...saved.data}:empty();
    const start=resumed?Math.max(saved.size,stat.size-2*1024*1024):Math.max(0,stat.size-2*1024*1024);
    const buffer=Buffer.alloc(stat.size-start);await handle.read(buffer,0,buffer.length,start);
    const continued=resumed&&start===saved.size;
    const bytes=continued?Buffer.concat([saved.partial,buffer]):buffer;
    const first=continued||start===0?0:bytes.indexOf(10)+1;
    const end=bytes.lastIndexOf(10)+1;
    const partial=bytes.subarray(Math.max(first,end));
    const lines=end>first?bytes.subarray(first,end).toString('utf8').split('\n'):[];
    for(const line of lines) {
      if(line.length>256*1024||!/^\s*\{/.test(line))continue;
      const header=line.slice(0,400);if(!/"type"\s*:\s*"(?:turn_context|token_count)"/.test(header))continue;
      let record:any;try{record=JSON.parse(line);}catch{continue;}const p=record.payload;
      if(record.type==='turn_context'&&p) {
        data.model=typeof p.model==='string'?p.model:null;data.effort=typeof p.effort==='string'?p.effort:null;
        data.permission=typeof p.sandbox_policy?.type==='string'?p.sandbox_policy.type:null;
        data.approval=typeof p.approval_policy==='string'?p.approval_policy:null;
        data.service_tier=typeof p.service_tier==='string'?p.service_tier:null;
      } else if(record.type==='event_msg'&&p?.type==='token_count') {
        if(p.info){data.usage=codexUsageCounters(p.info);if(typeof record.timestamp==='string')data.observed_at=record.timestamp;}
        if(p.rate_limits)data.limits=windows(p.rate_limits);
      }
    }
    telemetryCache.delete(path);telemetryCache.set(path,{size:stat.size,inode:stat.ino,device:stat.dev,mtime:stat.mtimeMs,ctime:stat.ctimeMs,partial:partial.length<=256*1024?Buffer.from(partial):Buffer.alloc(0),data});
    if(telemetryCache.size>64)telemetryCache.delete(telemetryCache.keys().next().value!);
    return data;
  }finally{await handle.close();}
}

type ModelMetadata={slug:string;context_window?:number;max_context_window?:number;input_modalities?:string[];release_date?:string};
/** Only public, bounded catalog fields are returned, and account catalogs are read as their owning system user. */
async function modelMetadata(engine:ReturnType<typeof currentCodexEngine>):Promise<ModelMetadata[]> {
 try {
  if(engine.environmentId?.startsWith('account:')) {
   if(!engine.accountHome)return [];
   const {getCodexEnvironment,environmentConnection}=await import('./environments.js');
   const {accountCommand}=await import('./account-transport.js');
   const environment=getCodexEnvironment(engine.environmentId),connection=environmentConnection(environment);
   const script=`import json,pathlib
p=pathlib.Path(${JSON.stringify(engine.accountHome||'')})/'models_cache.json'
try:
 if p.stat().st_size>4194304:raise ValueError()
 data=json.loads(p.read_text())
 rows=[{k:m.get(k) for k in ('slug','context_window','max_context_window','input_modalities','release_date') if k in m} for m in data.get('models',[])[:300] if isinstance(m,dict)]
 print(json.dumps(rows))
except Exception:print('[]')`;
   const data=JSON.parse(await accountCommand(connection,script,2000));return Array.isArray(data)?data:[];
  }
  if(engine.environmentId?.startsWith('provider:') || (engine.provider && engine.models)) {
   const {readModelConfigsForProvider}=await import('./management.js');
   return (await readModelConfigsForProvider(engine.provider!)).map(m=>({slug:m.model,context_window:m.contextWindow??undefined,max_context_window:m.maxContextWindow??undefined,input_modalities:m.inputModalities}));
  }
  const path=join(process.env.CODEX_HOME||join(homedir(),'.codex'),'models_cache.json');
  if((await stat(path)).size>4194304)return [];
  const data=JSON.parse(await readFile(path,'utf8'));return Array.isArray(data?.models)?data.models.slice(0,300):[];
 } catch{return [];}
}
const CATALOG_REFRESH_MS = 5 * 60_000;
const LAUNCH_CATALOG_MAX_AGE_MS = 30 * 60_000;
const catalogs=new Map<string,{fetchedAt:number;data:ModelChoice[];defaultModel:string|null;engine:CodexEngine;codexContextOnly:boolean}>();
function catalogScope(engine: CodexEngine, codexContextOnly = false): string {
  const environment = engine.environmentId ?? (engine.models && engine.provider ? 'provider:' + engine.provider : 'native');
  return JSON.stringify([engine.socket, environment, engine.accountHome, engine.models, codexContextOnly]);
}
export async function catalogKey(engine: CodexEngine, codexContextOnly = false): Promise<string> {
  // A recreated socket may be serving a different Engine or reconfigured account.
  const socket = await stat(engine.socket).catch(() => undefined);
  let account: {email: string | null; plan: string | null} | undefined;
  if (!engine.models && !engine.environmentId?.startsWith('provider:')) {
    try { account = cachedAccountStatus(engine.environmentId ?? 'native').account; }
    catch { /* Account status may not be populated during startup. */ }
  }
  return JSON.stringify([catalogScope(engine,codexContextOnly), socket?.dev, socket?.ino, socket?.ctimeMs,
    account?.email ?? null, account?.plan ?? null]);
}
const loadingCatalogs=new Map<string,Promise<ModelChoice[]>>();
const catalogFailures=new Map<string,{until:number;error:unknown}>();
class EmptyCodexModelCatalog extends Error {
  constructor(){super('Codex 未返回可用模型，请稍后刷新');}
}
/** Shared keys may reach the engine through a local bridge URL; the provider record owns the billing endpoint. */
export function codexMetadataGateway(providerId:string|undefined,upstream:unknown){
 if(!providerId)return;
 const providers=runtimeProviders('codex');
 return providers.find(entry=>entry.id===providerId&&(entry.fields.baseUrl===upstream||entry.kind==='shared'))
  ??providers.find(entry=>entry.id===providerId)
  ??(typeof upstream==='string'?providers.find(entry=>entry.fields.baseUrl===upstream):undefined);
}
async function readEngineModels(force=false,codexContextOnly=false,options:{cacheFailure?:boolean}={}):Promise<ModelChoice[]> {
  const engine=currentCodexEngine(),key=await catalogKey(engine,codexContextOnly);
  const catalog=catalogs.get(key);if(!force&&catalog&&Date.now()-catalog.fetchedAt<CATALOG_REFRESH_MS)return catalog.data;
  const loading=loadingCatalogs.get(key);if(loading)return loading;
  const failure=catalogFailures.get(key);if(!force&&failure&&failure.until>Date.now())throw failure.error;
  const metadataPromise=modelMetadata(engine);
  const promise=withCodexConnection(async request=>{
    const config=await request('config/read',{}).then(r=>r.config??{}).catch(()=>({}));
    rememberCodexProvider(config.model_provider);
    const provider=engine.provider??config.model_provider;
    if(engine.provider&&config.model_provider&&engine.provider!==config.model_provider)throw Error(`模型服务 ${engine.provider} 的引擎实际配置为 ${config.model_provider}，请修正独立引擎配置`);
    const upstream=typeof provider==='string'?config.model_providers?.[provider]?.base_url:undefined;
    const gateway=codexMetadataGateway(engine.provider,upstream);
    const metadata=await metadataPromise;
    const data:ModelChoice[]=[];let cursor:string|undefined;
    for(let i=0;i<4;i++) {
      const response=await request('model/list',{includeHidden:false,limit:100,...cursor?{cursor}:{}});
      for(const item of response.data||[]) {
        if(engine.models&&!engine.models.includes(item.model))continue;
        if(item.hidden||typeof item.model!=='string'||typeof item.displayName!=='string'||!Array.isArray(item.supportedReasoningEfforts))continue;
        const efforts=item.supportedReasoningEfforts.filter((e:any)=>typeof e.reasoningEffort==='string').map((e:any)=>({value:e.reasoningEffort,description:typeof e.description==='string'?e.description:''}));
        const info=metadata.find(m=>m&&typeof m==='object'&&m.slug===item.model);
        const contextWindow=codexContextOnly?item.contextWindow??info?.context_window:info?.context_window??item.contextWindow;
        const modalities=info?.input_modalities??item.inputModalities,credit=creditRate(item.model);
        const rate=credit?.rates.cached!=null?[credit.rates.input,credit.rates.cached,credit.rates.output]:null;
        const CREDIT_RATE_DATE=credit?.as_of??'';
        if(efforts.length)data.push({context_window:typeof contextWindow==='number'&&Number.isSafeInteger(contextWindow)&&contextWindow>0?contextWindow:null,input_modalities:Array.isArray(modalities)?modalities.filter((v:unknown):v is string=>typeof v==='string'&&v.length<=50).slice(0,10):[],release_date:typeof (info?.release_date??item.releaseDate)==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(info?.release_date??item.releaseDate)?(info?.release_date??item.releaseDate):null,reference_credits:rate?{input:rate[0],cached:rate[1],output:rate[2],as_of:CREDIT_RATE_DATE}:null,...typeof provider==='string'?{provider}:{},model:item.model,name:item.displayName,default_service_tier:typeof item.defaultServiceTier==='string'?item.defaultServiceTier:null,service_tiers:(Array.isArray(item.serviceTiers)?item.serviceTiers:[]).filter((tier:any)=>typeof tier.id==='string'&&typeof tier.name==='string').map((tier:any)=>({id:tier.id,name:tier.name,description:typeof tier.description==='string'?tier.description:''})),description:typeof item.description==='string'?item.description:'',efforts,defaultEffort:item.defaultReasoningEffort});
        if(efforts.length){
          const choice=data[data.length-1],details=providerModelMetadata(item.model,gateway?.fields.baseUrl??upstream,gateway?.fields);
          Object.assign(choice,details,{
            release_date:details.release_date??choice.release_date,
            context_window:choice.context_window??(codexContextOnly?null:details.context_window),
            input_modalities:choice.input_modalities?.length?choice.input_modalities:details.input_modalities,
          });
        }
      }
      if(!response.nextCursor)break;cursor=response.nextCursor;
    }
    if(!data.length)throw new EmptyCodexModelCatalog();
    catalogs.set(key,{fetchedAt:Date.now(),data,defaultModel:typeof config.model==='string'?config.model:null,engine,codexContextOnly});if(catalogs.size>17)catalogs.delete(catalogs.keys().next().value!);return data;
  });loadingCatalogs.set(key,promise);try{const result=await promise;catalogFailures.delete(key);return result;}catch(error){if(options.cacheFailure!==false&&!(error instanceof EmptyCodexModelCatalog))catalogFailures.set(key,{until:Date.now()+30000,error});if(catalogFailures.size>17)catalogFailures.delete(catalogFailures.keys().next().value!);throw error;}finally{if(loadingCatalogs.get(key)===promise)loadingCatalogs.delete(key);}
}

/** Probe one explicit engine. Provider isolation is preserved; callers that
 * intentionally want a combined catalog use readCodexModels(). */
export async function readEngineModelsForProvider(providerId?: string, force=false): Promise<ModelChoice[]> {
  const engine = providerId && providerId !== 'native'
    ? configuredCodexEngines().find(item => item.provider === providerId)
    : (currentCodexEngine().provider ? currentCodexEngine() : defaultCodexEngine());
  if (!engine) throw Error(`模型服务 ${providerId} 尚未配置独立引擎`);
  // Provider status discovery also repairs daemon-redirected sockets. Make the
  // same route visible to the connection layer before the first RPC.
  if (providerId && providerId !== 'native') {
    const state = await import('./management.js').then(module => module.inspectManagedCodexProvider(providerId));
    if (state?.socket && state.status === 'ready') engine.socket = state.socket;
  }
  return runInCodexEngine(engine, () => readEngineModels(force));
}

/** Provider catalogs remain isolated. Alternate engines are explicit deployment
 * routes, not inferred from descriptions or gateway names. */
export async function readCodexModels(force=false,userId?:string):Promise<ModelChoice[]> {
 const current=currentCodexEngine();if(current.environmentId)return readEngineModels(force);
 const all=[current,...[defaultCodexEngine(),...configuredCodexEngines()].filter((e,i,list)=>e.socket!==current.socket&&list.findIndex(item=>item.socket===e.socket)===i)];
 const nativeSocket=defaultCodexEngine().socket;
 const accessible=all.filter(engine=>!userId||canUseEnvironment('codex',engine.environmentId||(engine.socket===nativeSocket?'native':engine.provider?'provider:'+engine.provider:'native'),userId));
 if(!accessible.length)return [];
 const results=await Promise.allSettled(accessible.map(engine=>runInCodexEngine(engine,()=>readEngineModels(force))));
 if(results[0].status==='rejected')throw results[0].reason;
 return results.flatMap(result=>result.status==='fulfilled'?result.value:[]);
}

export {readModelPreference,saveModelPreference} from '../model-preferences.js';
/** Launch can use a recent positive snapshot while a refresh is pending.
 * A missing model still gets a fresh, scoped lookup before rejection or handoff. */
async function launchCatalogSnapshot(): Promise<ModelChoice[] | undefined> {
  const snapshot = catalogs.get(await catalogKey(currentCodexEngine()));
  if (snapshot && Date.now() - snapshot.fetchedAt < LAUNCH_CATALOG_MAX_AGE_MS) return snapshot.data;
}
export async function findFreshCodexModel(
  matches: (model: ModelChoice) => boolean, acceptsSnapshot: (model: ModelChoice) => boolean = () => true,
): Promise<ModelChoice | undefined> {
  const key = await catalogKey(currentCodexEngine());
  const snapshot = catalogs.get(key);
  if (snapshot && Date.now() - snapshot.fetchedAt < LAUNCH_CATALOG_MAX_AGE_MS) {
    const known = snapshot.data.find(matches);
    if (known && acceptsSnapshot(known)) return known;
  }
  try {
    const fresh = snapshot !== undefined && Date.now() - snapshot.fetchedAt < CATALOG_REFRESH_MS;
    return (await readEngineModels(fresh)).find(matches);
  } catch (error) {
    if (!(error instanceof EmptyCodexModelCatalog)) throw error;
  }
  // An empty response may be transient during Engine initialization.
  try {
    return (await readEngineModels(true)).find(matches);
  } catch (error) {
    if (!(error instanceof EmptyCodexModelCatalog)) throw error;
  }
}

/** Refresh the default and previously read catalogs, without opening new account transports. */
export async function refreshCodexLaunchCatalogs(signal: AbortSignal): Promise<void> {
  const engines = new Map<string, CodexEngine>();
  for (const snapshot of catalogs.values()) {
    if (!snapshot.codexContextOnly) engines.set(catalogScope(snapshot.engine), snapshot.engine);
  }
  const native = defaultCodexEngine();
  engines.set(catalogScope(native), native);
  for (const engine of engines.values()) {
    if (signal.aborted) return;
    if (!engine.socket) continue;
    await runInCodexEngine(engine, () => readEngineModels(true)).catch(() => {});
  }
}

export async function codexFreshModelUnavailable(message:string,provider?:string):Promise<Error> {
  const engine=currentCodexEngine();
  if((provider&&provider!=='openai')||engine.environmentId?.startsWith('provider:'))return Error(message);
  const {officialSubscription}=await import('./account-status.js');
  const subscription=await withCodexConnection(async request=>{
    const [auth,runtime]=await Promise.all([request('account/read',{}),request('config/read',{})]);
    return officialSubscription(auth.account?.type,runtime?.config)===true;
  }).catch(()=>false);
  return subscription?new AgentAccountHandoffError('model_unsupported',message):Error(message);
}

export async function validateModelPreference(
  value: unknown, {currentEngineOnly = false, forFresh = false, startup = false}: {
    currentEngineOnly?: boolean; forFresh?: boolean; startup?: boolean;
  } = {},
): Promise<ModelPreference> {
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!['model','effort','provider','service_tier'].includes(k)))throw Error('请选择模型和推理强度');
  const p=value as ModelPreference;
  const scoped=currentEngineOnly||!!currentCodexEngine().environmentId;
  const matches=(m:ModelChoice)=>m.model===p.model&&(!p.provider||m.provider===p.provider);
  const canRetryCatalog=forFresh&&typeof p.model==='string'&&!!p.model&&typeof p.effort==='string'&&!!p.effort;
  const supportsEffort = (model: ModelChoice) => model.efforts.some(e => e.value === p.effort);
  const supportsTier = (model: ModelChoice) => p.service_tier === undefined || p.service_tier === 'default' ||
    model.service_tiers?.some(tier => tier.id === p.service_tier) === true;
  const model=canRetryCatalog || (startup && scoped)
    ? await findFreshCodexModel(matches, known => supportsEffort(known) && supportsTier(known))
    : (scoped ? await readEngineModels() : await readCodexModels()).find(matches);
  const unavailable='该模型或推理强度当前不可用，请刷新后重新选择';
  if(!model&&canRetryCatalog)throw await codexFreshModelUnavailable(unavailable,p.provider);
  if(!model||!supportsEffort(model))throw Error(unavailable);
  if(!supportsTier(model))throw Error('当前模型不支持所选服务档位');
  // The bound Engine's catalog already validates its Provider. Only an
  // unbound selection needs a route to a different Engine.
  if(p.provider&&!scoped)engineForProvider(p.provider);
  return {model:p.model,effort:p.effort,...model.provider?{provider:model.provider}:{},...p.service_tier!==undefined?{service_tier:p.service_tier}:{}};
}
type ControlTools = () => Promise<Record<string,string>|undefined>;
const settingWrites=new Map<string,Promise<ModelPreference>>();
/** The same settings-only RPC used by Codex TUI /model. Never starts a turn,
 * sends user input, changes permissions or interrupts an in-flight request. */
export function applyCodexModelSettings(threadId:string,value:ModelPreference,tools?:ControlTools):Promise<ModelPreference> {
  const prior=settingWrites.get(threadId)||Promise.resolve();
  const work=prior.catch(()=>{}).then(()=>withCodexConnection(async request=>{
    const before=await request('thread/read',{threadId});
    if(!before.thread||before.thread.status?.type==='notLoaded')throw Error('请保存模型选择后恢复或重载会话');
    if(value.provider&&before.thread.modelProvider&&value.provider!==before.thread.modelProvider)throw Error('切换模型服务需要新开会话；原会话已保留');
    await request('thread/settings/update',{threadId,model:value.model,effort:value.effort,...value.service_tier!==undefined?{serviceTier:value.service_tier}:{}});
    if(value.service_tier!==undefined){
      const settings=await request('thread/resume',codexResumeParams(threadId,await tools?.()));rememberCodexSettings(threadId,settings);
      if((settings.serviceTier||'default')!==value.service_tier)throw Error('Fast 档位尚未确认，请刷新后重试');
    }
    const actual=await request('thread/read',{threadId});
    if(actual.thread?.model!==value.model||actual.thread?.reasoningEffort!==value.effort)throw Error('设置状态尚未确认，请手动刷新查看');
    return value;
  }));settingWrites.set(threadId,work);return work.finally(()=>{if(settingWrites.get(threadId)===work)settingWrites.delete(threadId);});
}

const gitCache=new Map<string,{until:number;data:{branch:string;changes:number}|null}>();
async function readGitInfo(cwd:string|null,force=false,projectPath?:string|null) {
  if(!cwd)return null;const key=JSON.stringify([cwd,projectPath]);const cached=gitCache.get(key);if(!force&&cached&&cached.until>Date.now())return cached.data;
  let data:{branch:string;changes:number}|null=null;
  try {
    const {stdout}=await execute('git',['-C',cwd,'status','--porcelain=v1','--branch','--untracked-files=normal','--ignore-submodules=all'],{timeout:1500,maxBuffer:128*1024,env:{...safeGitEnv(projectPath||undefined),GIT_OPTIONAL_LOCKS:'0'}});
    const lines=stdout.trimEnd().split('\n'),header=lines.shift()||'';const branch=header.startsWith('## No commits yet on ')?header.slice(21):header.startsWith('## HEAD ')?'Detached':header.slice(3).split('...')[0].split(' [')[0];
    data={branch,changes:lines.filter(Boolean).length};
  }catch{/* Not every session directory is a Git repository. */}
  gitCache.set(key,{until:Date.now()+3000,data});if(gitCache.size>64)gitCache.delete(gitCache.keys().next().value!);return data;
}
export async function readConversationControls(threadId:string,sharedAccess:boolean,force=false,userId?:string,projectPath?:string|null,tools?:ControlTools) {
  const telemetryRequest=readConversationTelemetry(threadId).catch(()=>empty());
  const installedRequest=installedCodexVersion(force).catch(()=>null);
  let native:any=null,loaded=false,models:ModelChoice[]=[],warning:string|null=null,limits:Telemetry['limits']=[],engineVersion:string|null=null;
  if(sharedAccess&&process.env.AGENTMANAGER_CODEX_STREAM_SOCKET) {
    try {
      native=await withCodexConnection(async(request,server)=>{
        engineVersion=server.userAgent?.match(/\b(\d+\.\d+\.\d+(?:[-.][\w.]+)?)/)?.[1]||null;
        const response=await request('thread/read',{threadId});
        loaded=!!response.thread&&response.thread.status?.type!=='notLoaded';
        if(!loaded)engineVersion=null;
        if(loaded&&(!codexSettings(threadId)||force)){const settings=await request('thread/resume',codexResumeParams(threadId,await tools?.()));rememberCodexSettings(threadId,settings);}
        return response.thread;
      });
      models = (!force ? await launchCatalogSnapshot() : undefined) ?? await readEngineModels(force);

    }catch(error){warning=error instanceof Error?error.message:'实时设置暂不可用，可稍后刷新';}
  }
  if(sharedAccess)try {
    const snapshot=cachedAccountStatus(currentCodexEngine().environmentId??'native');
    limits=(snapshot.windows??[]).map((w:any)=>({used_percent:w.usedPercent,minutes:w.windowDurationMins,resets_at:w.resetsAt}));
  }catch{/* Before scheduler initialization, account usage remains unknown. */}
  // Host account quotas are never exposed through an ordinary member session.
  if(!sharedAccess)limits=[];
  const cwd=typeof native?.cwd==='string'?native.cwd:null;
  const [git,installed,telemetry]=await Promise.all([readGitInfo(cwd||projectPath||null,force,projectPath),installedRequest,telemetryRequest]);
  if(!warning&&engineVersion&&installed&&engineVersion!==installed)warning=`客户端 ${installed} · 共享引擎 ${engineVersion}。重连保留当前引擎，不会重启其他会话。`;
  return {model:typeof native?.model==='string'?native.model:telemetry.model,effort:typeof native?.reasoningEffort==='string'?native.reasoningEffort:telemetry.effort,
    provider:typeof native?.modelProvider==='string'?native.modelProvider:null,cwd,cli_version:typeof native?.cliVersion==='string'?native.cliVersion:null,engine_version:engineVersion,installed_cli_version:installed,git,state:typeof native?.status?.type==='string'?native.status.type:null,
    permission:telemetry.permission,approval:telemetry.approval,service_tier:codexSettings(threadId)?codexSettings(threadId)!.tier:telemetry.service_tier,usage:telemetry.usage,limits,usage_observed_at:telemetry.observed_at,
    models,loaded,warning,supports_model_recovery:true,supports_fresh_model:true,native_id:threadId,checked_at:new Date().toISOString()};
}

/** Explicit recovery selection wins over persisted unavailable model. Never
 * silently swap models or replay a failed user turn. */
export async function prepareCodexModelRecovery(threadId:string,preference:ModelPreference|null,toolEnvironment?:Record<string,string>) {
 return withCodexConnection(async request=>{
  const {thread}=await request('thread/read',{threadId});
  if(thread?.id!==threadId)throw Error('未找到原生会话');
  const provider=currentCodexEngine().provider;
  if(thread?.modelProvider&&provider&&thread.modelProvider!==provider)throw Error(`此会话使用 ${thread.modelProvider}，引擎当前使用 ${provider}；请接入对应 provider 引擎或新开会话`);
  if(thread.status?.type==='active')return 'active';
  if(preference?.provider&&thread.modelProvider&&preference.provider!==thread.modelProvider)throw Error('跨模型服务恢复需要新开会话，原会话已保留');
  const value=preference?await validateModelPreference(preference,{currentEngineOnly:true,startup:true}):null;
  if(value?.provider&&thread?.modelProvider&&value.provider!==thread.modelProvider)throw Error('跨模型服务恢复需要新开会话，原会话已保留');
  if(!value&&thread.model&&!await findFreshCodexModel(m=>m.model===thread.model))throw Error(`原会话模型 ${thread.model} 当前不可用，请在模型选择器中保存可用模型后再恢复`);
  // Codex only applies config overrides when it loads the thread. Load it with
  // the tab's shell environment before the TUI or context refresh can attach.
  if(thread?.status?.type==='notLoaded'){
    const restored=await request('thread/resume',{threadId,excludeTurns:true,
      ...(value?{model:value.model,...value.provider?{modelProvider:value.provider}:{},...value.service_tier!==undefined?{serviceTier:value.service_tier}:{}}:{}),
      config:{...(value?{model_reasoning_effort:value.effort}:{}),...codexPlatformToolConfig(toolEnvironment)},
    });
    if(restored.thread?.id!==threadId||restored.thread.status?.type==='notLoaded')throw Error('原生会话尚未恢复');
  }
  if(!value)return;
  // A loaded thread already reports its model and effort. An explicit tier
  // is only verifiable through resume, so keep that confirmation path.
  if(thread.status?.type==='idle' && thread.model===value.model && thread.reasoningEffort===value.effort &&
     (!value.provider||thread.modelProvider===value.provider)){
    if(value.service_tier===undefined)return;
    const settings=await request('thread/resume',codexResumeParams(threadId,toolEnvironment));
    const current=settings.thread;
    if(current?.id!==threadId||current.status?.type==='notLoaded')throw Error('原生会话尚未恢复');
    if(current.status?.type==='active')return 'active';
    if(current.status?.type==='idle' && settings.serviceTier!==undefined &&
       (settings.serviceTier??'default')===value.service_tier &&
       (settings.model??current.model)===value.model &&
       (settings.reasoningEffort??current.reasoningEffort)===value.effort &&
       (!value.provider||(settings.modelProvider??current.modelProvider)===value.provider)){
      rememberCodexSettings(threadId,settings);
      return;
    }
  }
  await request('thread/settings/update',{threadId,model:value.model,effort:value.effort,...value.service_tier!==undefined?{serviceTier:value.service_tier}:{}});
    if(value.service_tier!==undefined){
      const settings=await request('thread/resume',codexResumeParams(threadId,toolEnvironment));rememberCodexSettings(threadId,settings);
      if((settings.serviceTier||'default')!==value.service_tier)throw Error('Fast 档位尚未确认，请刷新后重试');
    }
  const actual=(await request('thread/read',{threadId})).thread;
  if(actual?.model!==value.model||actual?.reasoningEffort!==value.effort)throw Error('恢复模型尚未确认，未提交任务，请刷新后重试');
 });
}
export async function assertCodexLaunchModel(request:(method:string,params:unknown)=>Promise<any>) {
 const result=await request('config/read',{}),config=result?.config;
 if(!config)return;
 rememberCodexProvider(config.model_provider);
 if(typeof config.model==='string'&&!await findFreshCodexModel(m=>m.model===config.model))throw Error(`配置模型 ${config.model} 不在当前模型服务 ${config.model_provider||'默认'} 的可用目录中；请修正配置后新开会话`);
 return config;
}

export async function readEngineModelsForEnvironment(id:string,force=false,codexContextOnly=false):Promise<ModelChoice[]> {
 const {engineForEnvironment}=await import('./environments.js');
 return runInCodexEngine(await engineForEnvironment(id),()=>readEngineModels(force,codexContextOnly));
}


export async function loadEnvironmentModelCatalog(id: string) {
 const {engineForEnvironment}=await import('./environments.js');
 const engine = await engineForEnvironment(id);
 const models = await runInCodexEngine(engine, () => readEngineModels(true,false,{cacheFailure:false}));
 const catalog = catalogs.get(await catalogKey(engine));
 return { models, default_model: catalog?.defaultModel ?? null };
}

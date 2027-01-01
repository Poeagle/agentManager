import {changeApiBindings} from '../api-usage-history.js';
import { onEnvironmentChange } from '../environment-access.js';
import {isXaiResponsesHost} from '../responses-endpoint.js';
import {accountIndexState} from '../../../db/account-index.js';
import {assertEnvironmentIdle,assertEnvironmentUnused} from './environment-usage.js';
import { existsSync, lstatSync, mkdirSync, unlinkSync, readFileSync, renameSync, statSync, writeFileSync } from 'fs';
import { readFile, rm, writeFile } from 'fs/promises';
import { homedir } from 'os';
import { dirname, join } from 'path';
import { spawn } from 'child_process';
import WebSocket from 'ws';
import { getDb } from '../../../db/index.js';
import { config } from '../../../config.js';
import type {
  AgentDescriptor,
  AgentManagementPort,
  AgentManagementState,
  AgentProviderInput,
  AgentProviderState,
  AgentModelConfig,
  AgentModelConfigUpdate,
  AgentOperationReporter,
} from '../types.js';
import { findExecutable, probeCliVersion, redactOutput, runCli } from '../management-cli.js';
import { expandHome } from '../management-common.js';
import { managedLaunchCommand, readAgentManagement, sealAgentSecret, updateAgentManagement, writeAgentManagement, type StoredProvider } from '../management-store.js';
import { deleteGrokCredential, grokCredentialConfigured } from './grok-subscription.js';
import { deleteGeminiCredential, geminiCredentialConfigured } from './gemini-subscription.js';
import {detectedModelMetadata,providerRateFields,providerModelMetadata,saveModelRates} from '../provider-pricing.js';
import {refreshStoredProviderBilling} from '../provider-billing.js';
import {applyImageOverride,modelImageOverride,saveModelCapabilities,saveModelImageOverrides,storedModelImageOverrides,storedModelCapabilities} from '../model-capabilities.js';
import { configuredCodexEngines } from './engine-context.js';
import { clearManagedCodexRuntimeSocket, managedCodexSocket, managedCodexRuntimeSocket, setManagedCodexRuntimeSocket } from './provider-config.js';
import {
  disableLegacyCodexLaunchAgents,
  ensureNativeCodexEngine,
  inspectNativeCodexEngine,
  nativeEngineLaunchDescription,
  probeCodexEngineSocket,
  restartNativeCodexEngine,
  stopNativeCodexEngine,
} from './native-engine.js';
import { nativeEngineConfig, updateNativeEngineConfig } from './native-engine-config.js';
import { displayEngineCommand, normalizeEngineArgs, normalizeEngineCommand } from './engine-command.js';
import { durableProcessCommand, matchesEngineProcess, processAlive, inspectProcess, socketPid, resolveUnixSocketPath, terminateDetachedProcess, waitForSocketReady } from './process-lifecycle.js';
import { codexEngineBaseUrl, codexEngineUsesLocalBridge } from './xai-responses.js';
import {sealed,libraryKeys,apiSources,sealedApiSecret,routeSecret,assertKeyUnused} from '../api-keys.js';
import {deriveAgentSecret} from '../management-store.js';
import {runtimeProviders} from '../provider-interop.js';

const processes = new Map<string, { pid: number; startedAt: string; credential?: string }>();
// This value stays in memory. Only the proof bound to one live socket is persisted.
function launchIdentity(provider: StoredProvider, key?: string) {
  return codexEngineUsesLocalBridge(provider.fields) ? undefined :
    deriveAgentSecret(JSON.stringify(['launch',provider.id,provider.fields.baseUrl,provider.fields.models,
      provider.fields.defaultModel,provider.fields.command,provider.fields.launchArgs,launchProviderHome(provider),
      key ?? providerApiKey(provider.id)]));
}

// A Web restart loses processes, but the detached app-server retains its key.
// Bind proof of the launch to both its owner and the actual socket behind any symlink.
function launchProof(socket: string, pid: number, credential: string): string {
  const file = statSync(socket, {bigint:true});
  if (!file.isSocket()) throw Error('Provider socket 不可用');
  return deriveAgentSecret(JSON.stringify(['codex-socket', credential, pid,
    String(file.dev), String(file.ino), String(file.birthtimeNs), String(file.ctimeNs)]));
}

function matchesDirectLaunch(socket: string, pid: number, credential: string): boolean {
  try {
    const proof = socket + '.launch';
    const file = lstatSync(proof);
    if (!file.isFile() || file.size !== credential.length) return false;
    return readFileSync(proof, 'utf8') === launchProof(socket, pid, credential);
  } catch { return false; }
}

const startupErrors = new Map<string, string>();
const providerStarts = new Map<string, Promise<void>>();
let bundledModelTemplate: Promise<Record<string, unknown> | null> | undefined;
const configPath = () => join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'config.toml');
const validId = (id: string) => /^[a-z][a-z0-9_.-]{0,63}$/.test(id);
const stringField = (provider: StoredProvider, key: string, fallback = '') =>
  typeof provider.fields[key] === 'string' ? provider.fields[key] as string : fallback;
const listField = (provider: StoredProvider, key: string) =>
  Array.isArray(provider.fields[key]) ? (provider.fields[key] as unknown[]).filter((value): value is string => typeof value === 'string') : [];
const secretKeyName = (providerId: string) => `agent_management_codex_provider_secret:${providerId}`;
const secretPurpose = (providerId: string) => `codex-provider:${providerId}`;

/** Codex requires every catalog model to carry its agent instructions. Reuse
 * the installed CLI's bundled template so custom Providers remain compatible
 * as Codex evolves, instead of pinning a thousands-line prompt in this repo. */
function loadBundledModelTemplate(): Promise<Record<string, unknown> | null> {
  bundledModelTemplate ||= (async () => {
    const executable = await findExecutable('codex');
    if (!executable) return null;
    const result = await runCli(executable, ['debug', 'models', '--bundled'], { timeout: 15_000 });
    if (!result.ok) return null;
    try {
      const parsed = JSON.parse(result.stdout) as { models?: unknown };
      if (!Array.isArray(parsed.models)) return null;
      return parsed.models.find(item => item && typeof item === 'object'
        && typeof (item as Record<string, unknown>).model_messages === 'object') as Record<string, unknown> | undefined || null;
    } catch { return null; }
  })();
  return bundledModelTemplate;
}

async function catalogInstructions(): Promise<Record<string, unknown>> {
  const template = await loadBundledModelTemplate();
  const base = typeof template?.base_instructions === 'string' ? template.base_instructions : null;
  const messages = template?.model_messages && typeof template.model_messages === 'object'
    ? template.model_messages as Record<string, unknown> : null;
  if (!base && !messages?.instructions_template) {
    throw Object.assign(Error('当前 Codex CLI 未提供模型指令模板，无法生成有效的模型目录'), { statusCode: 409 });
  }
  return {
    ...(base ? { base_instructions: base } : {}),
    ...(messages?.instructions_template ? {
      model_messages: {
        instructions_template: messages.instructions_template,
        ...(messages.instructions_variables && typeof messages.instructions_variables === 'object'
          ? { instructions_variables: messages.instructions_variables } : {}),
        approvals: null,
        auto_review: null,
        permissions: null,
      },
    } : {}),
    include_skills_usage_instructions: false,
    default_reasoning_summary: 'none',
    apply_patch_tool_type: 'freeform',
    web_search_tool_type: 'text_and_image',
    supports_parallel_tool_calls: true,
  };
}

export function providerApiKey(providerId: string): string {
  // A translated Messages route only receives a local bridge credential.
  return providerId.startsWith('_claude_') ? '' : routeSecret(providerId);
}
export function providerApiKeyConfigured(providerId:string):boolean {
  if(providerId.startsWith('_key_')){
    const key=apiSources().find(p=>p.id===providerId&&p.enabled);
    return !!key&&!!sealedApiSecret(key);
  }
  return !!sealed('codex',providerId);
}

function catalogPathFromConfig(config: string): string | null {
  return config.match(/^\s*model_catalog_json\s*=\s*"([^"]+)"/m)?.[1] || null;
}

async function providerCatalogSettings(providerId: string) {
  const native = providerId === 'native';
  const provider = native ? undefined : runtimeProviders('codex').find(item => item.id === providerId);
  if (!native && !provider) return null;
  const file = provider ? join(providerCodexHome(provider), 'config.toml') : configPath();
  const config = existsSync(file) ? await readFile(file, 'utf8') : '';
  const path = catalogPathFromConfig(config) ?? (provider ? join(dirname(file), 'model-catalog.json') : null);
  const root = config.split(/^\s*\[/m, 1)[0];
  const override = /^\s*model_context_window\s*=\s*(\d[\d_]*)\s*(?:#.*)?$/m.exec(root)?.[1];
  return {path, window: override ? Number(override.replaceAll('_', '')) : undefined};
}

async function providerCatalogPath(providerId: string): Promise<{path:string;content:string}|null> {
  const path = (await providerCatalogSettings(providerId))?.path;
  if (!path || (providerId !== 'native' && !existsSync(path))) return null;
  return {path, content: await readFile(path, 'utf8')};
}

function modelConfigsFromCatalog(content: string, sourceFile: string, provider?: string): AgentModelConfig[] {
  const catalog = JSON.parse(content) as { models?: Array<Record<string, unknown>> };
  return (catalog.models || []).flatMap(item => {
    if (typeof item.slug !== 'string') return [];
    const input = Array.isArray(item.input_modalities) ? item.input_modalities.filter((value): value is string => typeof value === 'string') : ['text'];
    return [{
      ...(provider ? { provider } : {}), model: item.slug,
      name: typeof item.display_name === 'string' ? item.display_name : item.slug,
      contextWindow: typeof item.context_window === 'number' ? item.context_window : null,
      maxContextWindow: typeof item.max_context_window === 'number' ? item.max_context_window : null,
      effectiveContextWindowPercent: typeof item.effective_context_window_percent === 'number' ? item.effective_context_window_percent : null,
      inputModalities: input,
      supportsImages: input.includes('image'),
      sourceFile,
    }];
  });
}

export async function readModelConfigsForProvider(providerId: string): Promise<AgentModelConfig[]> {
  const target = await providerCatalogPath(providerId);
  return target ? modelConfigsFromCatalog(target.content, target.path, providerId) : [];
}

// Import legacy catalog-only values once, before accepting requests. The
// catalog may be unavailable on a new host. Retry when it becomes readable.
export async function migrateApiWindows() {
  for (const provider of readAgentManagement('codex').providers) {
    const { id, fields } = provider;
    if (fields?.sharedKeyId || !fields?.baseUrl || !Array.isArray(fields.models) || !fields.models.length || fields.apiWindowsImported || (fields.authMode && fields.authMode !== 'api')) continue;
    if (id === 'native') {
      let native;
      try { native = nativeCodexConnectionConfig(); } catch { continue; }
      if (native.authMode !== 'api' || native.baseUrl !== fields.baseUrl) continue;
    }
    const rows = await readModelConfigsForProvider(id).catch(() => []);
    if (!rows.length) continue;
    const models = listField(provider, 'models');
    const imported = Object.fromEntries(rows.filter(row => models.includes(row.model) && row.contextWindow != null)
      .map(row => [row.model, {context_window:row.contextWindow}]));
    if (!Object.keys(imported).length) continue;
    updateAgentManagement('codex', current => {
      const target = current.providers.find(item => item.id === id && item.fields.baseUrl === fields.baseUrl);
      if (!target || target.fields.apiWindowsImported) return current;
      const overrides = {...imported, ...storedModelCapabilities(target.fields.modelContextOverrides)};
      const encoded = JSON.stringify(overrides);
      if (encoded.length > 64000 || Object.keys(overrides).length > 256) return current;
      target.fields.modelContextOverrides = JSON.stringify(storedModelCapabilities(encoded));
      target.fields.apiWindowsImported = true;
      return current;
    });
  }
}

async function readModelSettings(providerId:string,fields?:StoredProvider['fields']):Promise<AgentModelConfig[]> {
  const catalog=await readModelConfigsForProvider(providerId).catch(()=>[]);
  const configured=Array.isArray(fields?.models)?fields.models:[];
  const available=Array.isArray(fields?.availableModels)?fields.availableModels:[];
  const windows=new Map(Object.entries(storedModelCapabilities(fields?.modelContextOverrides)));
  const byModel=new Map(catalog.map(model=>[model.model,model]));
  return [...new Set([...byModel.keys(),...configured,...available])].map(model=>{
    const details=providerModelMetadata(model,fields?.baseUrl,fields);
    const config=byModel.get(model)??{
      model,provider:providerId,name:model,contextWindow:null,maxContextWindow:null,effectiveContextWindowPercent:null,
      inputModalities:details.input_modalities??[],supportsImages:details.input_modalities?.length?details.input_modalities.includes('image'):null,sourceFile:null,
    };
    const imageInputOverride=modelImageOverride(fields,model);
    const window=fields?.sharedKeyId ? details.context_window : windows.get(model)?.context_window;
    return {...details,...config,...(window===undefined?{}:{contextWindow:window,maxContextWindow:window}),...(imageInputOverride===undefined?{}:{
      imageInputOverride,supportsImages:imageInputOverride,
      inputModalities:applyImageOverride(byModel.get(model)?.inputModalities??details.input_modalities,imageInputOverride),
    })};
  });
}

async function readAllModelSettings(): Promise<AgentModelConfig[]> {
  const providers = readAgentManagement('codex').providers;
  const current = nativeCodexConnectionConfig();
  const fields = providers.find(provider => provider.id === 'native')?.fields;
  const native = current.authMode === 'api' && fields?.baseUrl === current.baseUrl ? fields : undefined;
  return (await Promise.all([
    readModelSettings('native', native),
    ...providers.filter(provider => provider.id !== 'native').map(provider => readModelSettings(provider.id, provider.fields)),
  ])).flat();
}

async function updateModelConfigsForProvider(providerId: string, updates: AgentModelConfigUpdate[]): Promise<AgentModelConfig[]> {
  const target = await providerCatalogPath(providerId);
  if (!target) throw Object.assign(Error('该 Provider 没有可读取的模型目录'), { statusCode: 409 });
  const catalog = JSON.parse(target.content) as { models?: Array<Record<string, unknown>> };
  const updateMap = new Map(updates.map(update => [update.model, update]));
  catalog.models = (catalog.models || []).map(item => {
    if (typeof item.slug !== 'string') return item;
    const update = updateMap.get(item.slug);
    if (!update) return item;
    const next = { ...item };
    for (const key of ['contextWindow', 'maxContextWindow', 'effectiveContextWindowPercent'] as const) {
      const value = update[key];
      const catalogKey = key === 'contextWindow' ? 'context_window' : key === 'maxContextWindow' ? 'max_context_window' : 'effective_context_window_percent';
      if (value !== undefined) next[catalogKey] = value;
    }
    if (update.supportsImages === null) {
      delete next.input_modalities;
    } else if (update.supportsImages !== undefined) {
      next.input_modalities = applyImageOverride(next.input_modalities, update.supportsImages);
    }
    return next;
  });
  await writeFile(target.path, JSON.stringify(catalog, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  return modelConfigsFromCatalog(JSON.stringify(catalog), target.path, providerId);
}

function saveProviderApiKey(providerId: string, apiKey?: string): void {
  if (apiKey === undefined) return;
  const sealed = apiKey.trim() ? sealAgentSecret(apiKey.trim(), secretPurpose(providerId)) : '';
  getDb().prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(secretKeyName(providerId), sealed);
}

async function externalProviders(): Promise<AgentProviderState[]> {
  const stored = readAgentManagement('codex');
  const routes = configuredCodexEngines();
  const known = new Set(runtimeProviders('codex').map(provider => provider.id));
  const discovered: StoredProvider[] = [];
  await Promise.all(stored.providers.map(provider => ensureManagedProviderCatalog(provider).catch(() => {})));
  for (const engine of routes.filter(item => item.provider && !known.has(item.provider))) {
    const provider = {
      id: engine.provider!, name: engine.provider!, kind: 'responses', enabled: true,
      fields: { baseUrl: '', envKey: '', codexHome: process.env.CODEX_HOME || join(homedir(), '.codex'), models: engine.models || [], defaultModel: engine.models?.[0] || '' },
    };
    discovered.push(provider); known.add(provider.id);
  }
  if (discovered.length) writeAgentManagement('codex', { ...stored, providers: [...stored.providers, ...discovered] });
  return Promise.all(runtimeProviders('codex').flatMap(provider => {
    const engine = routes.find(item => item.provider === provider.id);
    if (!engine || provider.id === 'native' || provider.kind === 'shared') return [];
    const known=processes.get(provider.id);
    const socket=managedCodexRuntimeSocket(provider.id)||engine.socket;
    if(known && matchesEngineProcess(known.pid,socket,provider.id) && resolveUnixSocketPath(socket)){
      return [Promise.resolve({...managedProviderState(provider),socket,pid:known.pid,
        status:'ready' as const,statusText:`独立 Engine 运行中 · PID ${known.pid}`})];
    }
    return [socketPid(engine.socket).then(async pid => {
      const recovered = await recoverRuntimeProviderState(provider.id);
      if (recovered) return {
        ...managedProviderState(provider), socket: recovered.socket, pid: recovered.pid,
        status: 'ready' as const, statusText: `独立 Engine 运行中 · PID ${recovered.pid}`,
      };
      return {
        ...managedProviderState(provider), socket: engine.socket, pid,
        status: pid ? 'ready' as const : 'warning' as const,
        statusText: pid ? `独立 Engine 运行中 · PID ${pid}` : '独立 Engine 已配置，等待启动',
      };
    })];
  }));
}

async function recoverRuntimeProviderState(providerId: string): Promise<{ pid: number; socket: string } | null> {
  const previous=processes.get(providerId);
  const result = await inspectProcess('ps', ['-ax', '-o', 'pid=,command=']);
  const configuredSocket = managedCodexSocket(providerId);
  const runtimeSocket = managedCodexRuntimeSocket(providerId);
  const line = (result || '').split('\n').find(item => !item.includes('systemd-run ') && item.includes('codex app-server')
    && (item.includes(`--listen unix://${configuredSocket}`) || (runtimeSocket && item.includes(`--listen unix://${runtimeSocket}`)))
    && (item.includes(`model_providers.${providerId}.`) || item.includes(`model_provider="${providerId}"`)));
  if (!line) return null;
  const pid = Number(line.trim().split(/\s+/, 1)[0]);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const socket = await discoverProviderSocket(pid) || (line.includes(`--listen unix://${configuredSocket}`) ? configuredSocket : runtimeSocket || configuredSocket);
  // A concurrent start or stop owns the new state while ps/lsof were pending.
  if(processes.get(providerId)!==previous||!processAlive(pid))return null;
  if (pid !== previous?.pid) processes.set(providerId, { pid, startedAt: new Date().toISOString() });
  setManagedCodexRuntimeSocket(providerId, socket);
  return { pid, socket };
}

/** Resolve a persisted provider back to its configured engine route. */
function engineForStoredProvider(providerId: string) {
  return configuredCodexEngines().find(engine => engine.provider === providerId);
}

function nativeProviderName(): string {
  const defaults=readAgentManagement('codex').defaults;
  return typeof defaults.nativeDisplayName==='string'&&defaults.nativeDisplayName.trim()
    ? defaults.nativeDisplayName.trim()
    : 'OpenAI / Codex 原生';
}

function tomlString(value:string):string {
  return JSON.stringify(value);
}

function tomlKey(value:string):string {
  return /^[A-Za-z0-9_-]+$/.test(value) ? value : tomlString(value);
}

/** Read the native Provider through Codex's own config rather than duplicate
 * connection state in AgentManager. */
export function nativeCodexConnectionConfig():{
  baseUrl:string;
  models:string[];
  defaultModel:string|null;
  providerId:string;
  envKey:string;
  apiKeyConfigured:boolean;
  apiMode:boolean;
  authMode: 'account' | 'api' | 'uninitialized';
} {
  const config=existsSync(configPath())?readFileSync(configPath(),'utf8'):'';
  const providerId=config.match(/^\s*model_provider\s*=\s*"([^"]+)"/m)?.[1]||'';
  const model=config.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1]||null;
  const catalogFile=catalogPathFromConfig(config);
  let models:string[]=[];
  if(catalogFile&&existsSync(catalogFile))try{
    const parsed=JSON.parse(readFileSync(catalogFile,'utf8')) as {models?:unknown};
    if(Array.isArray(parsed.models))models=parsed.models.flatMap(item=>{
      if(!item||typeof item!=='object'||Array.isArray(item))return [];
      const slug=(item as Record<string,unknown>).slug;
      return typeof slug==='string'&&slug.trim()?[slug.trim()]:[];
    });
  }catch{/* Preserve config; an unreadable optional catalog is reported as empty. */}
  if(model&&!models.includes(model))models.push(model);
  const providerPattern=new RegExp(`^\\s*\\[model_providers\\.${providerId.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')}\\]\\s*$`,'m');
  const sectionStart=providerId?config.search(providerPattern):-1;
  const section=sectionStart<0?'':config.slice(sectionStart);
  const baseUrl=section.match(/^\s*base_url\s*=\s*"([^"]+)"/m)?.[1]||'';
  const envKey=section.match(/^\s*env_key\s*=\s*"([^"]+)"/m)?.[1]||'';
  const hasAccountAuth = existsSync(join(dirname(configPath()),'auth.json'));
  const shared = readAgentManagement('codex').providers.find(p => p.id === 'native' && p.fields.sharedKeyId && p.fields.baseUrl === baseUrl);
  const hasApiKeyInDb = providerApiKeyConfigured('native');
  // API 配置和已保存 Key 优先于遗留 auth.json。这样从账号登录切换到
  // API Provider 后，旧凭据文件不会继续把运行模式误判为账号模式。
  const isApiConfigured = !!envKey && !!baseUrl;
  const isApiKeyAvailable = hasApiKeyInDb || !!(envKey && process.env[envKey]);
  const isApiMode = isApiConfigured && isApiKeyAvailable;

  // 认证模式：account（账号登录）、api（API Key）、uninitialized（未初始化）
  let authMode: 'account' | 'api' | 'uninitialized';
  if (isApiConfigured) {
    authMode = 'api';
  } else if (hasAccountAuth) {
    authMode = 'account';
  } else {
    authMode = 'uninitialized';
  }

  return {
    baseUrl,
    models:shared ? listField(shared,'models') : models,
    defaultModel:shared ? String(shared.fields.defaultModel) : model,
    providerId,
    envKey,
    apiKeyConfigured: hasAccountAuth || isApiKeyAvailable,
    apiMode: isApiMode,
    authMode,
  };
}

function replaceTomlRootString(config:string,key:string,value:string):string {
  const pattern=new RegExp(`^(\\s*${key}\\s*=\\s*)"(?:[^"\\\\]|\\\\.)*"`,'m');
  const line=`${key} = ${tomlString(value)}`;
  if(pattern.test(config))return config.replace(pattern,line);
  const firstTable=config.search(/^\s*\[/m);
  return firstTable<0
    ? `${config}${config&&!config.endsWith('\n')?'\n':''}${line}\n`
    : `${config.slice(0,firstTable)}${line}\n${config.slice(firstTable)}`;
}

function replaceTomlProviderField(config:string,providerId:string,field:string,value:string):string {
  const providerKey=tomlKey(providerId);
  const sectionPattern=new RegExp(`^\\s*\\[model_providers\\.${providerKey}\\]\\s*$`,'m');
  const match=sectionPattern.exec(config);
  const line=`${field} = ${tomlString(value)}`;
  if(!match)return `${config}${config&&!config.endsWith('\n')?'\n':''}\n[model_providers.${providerKey}]\n${line}\n`;
  const start=match.index;
  const bodyStart=start+match[0].length;
  const rest=config.slice(bodyStart);
  const nextSection=rest.search(/^\s*\[/m);
  const bodyEnd=nextSection<0?config.length:bodyStart+nextSection;
  const body=config.slice(bodyStart,bodyEnd);
  const fieldPattern=new RegExp(`^\\s*${field}\\s*=\\s*.*$`,'m');
  const nextBody=fieldPattern.test(body)
    ? body.replace(fieldPattern,line)
    : `${body}${body&&!body.endsWith('\n')?'\n':''}${line}\n`;
  return config.slice(0,bodyStart)+nextBody+config.slice(bodyEnd);
}

function writePrivateFileAtomically(path:string, content:string):void {
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  const temporary=`${path}.agentmanager-${process.pid}-${Date.now()}.tmp`;
  try{
    writeFileSync(temporary,content,{encoding:'utf8',mode:0o600,flag:'wx'});
    renameSync(temporary,path);
  }catch(error){
    try{unlinkSync(temporary);}catch{/* no temporary file was created */}
    throw error;
  }
}

// A referenced native Engine consumes the current library models at launch.
// Use its original catalog only as a template and leave that file intact.
export async function writeSharedNativeCatalog(output:string, provider:StoredProvider, source?:string) {
  const models = listField(provider,'models');
  const template = source ?? (await providerCatalogSettings('native'))?.path;
  await updateNativeProviderCatalog(output, {models,baseUrl:String(provider.fields.baseUrl)}, provider.fields, models, template ?? output);
}

async function updateNativeProviderCatalog(catalog:string, settings:{models:string[];baseUrl:string}, fields:StoredProvider['fields'], resets: string[], source=catalog):Promise<void> {
  const parsed=existsSync(source)?JSON.parse(readFileSync(source,'utf8')) as {models?:Array<Record<string,unknown>>}:{};
  const existing=new Map((parsed.models||[]).flatMap(item=>
    typeof item.slug==='string'?[[item.slug,item] as const]:[]));
  const template=[...existing.values()].find(model=>
    typeof model.supported_reasoning_levels!=='undefined'&&typeof model.default_reasoning_level!=='undefined'
    && (typeof model.base_instructions==='string'||model.model_messages&&typeof model.model_messages==='object')
  );
  const instructions=fields.sharedKeyId && template ? {} : await catalogInstructions();
  const windows=storedModelCapabilities(fields.modelContextOverrides);
  parsed.models=settings.models.map((model,index)=>{
    const previous=existing.get(model);
    const metadata=providerModelMetadata(model,settings.baseUrl,fields);
    const reset = resets.includes(model);
    const context=reset ? metadata.context_window : windows[model]?.context_window??previous?.context_window??metadata.context_window;
    const images=modelImageOverride(fields,model);
    const inputs=previous?.input_modalities??metadata.input_modalities??['text'];
    return {
      ...(template||nativeCatalogModelTemplate(model,settings.baseUrl)),
      ...instructions,
      ...previous,
      ...(previous?{}:{slug:model,display_name:model,description:`${model} via ${settings.baseUrl}`}),
      ...(reset ? {context_window:context,max_context_window:context} :
        context!=null?{context_window:context,max_context_window:windows[model]?.context_window??previous?.max_context_window??context}:{}),
      input_modalities:images===undefined?inputs:applyImageOverride(inputs,images),
      priority:index,
    };
  });
  writeFileSync(catalog,JSON.stringify(parsed,null,2)+'\n',{encoding:'utf8',mode:0o600});
}

function nativeCatalogModelTemplate(model:string,baseUrl:string):Record<string,unknown> {
  return {
    slug:model,
    display_name:model,
    description:`${model} via ${baseUrl}`,
    default_reasoning_level:'medium',
    supported_reasoning_levels:[
      {effort:'low',description:'Fast responses'},
      {effort:'medium',description:'Balanced reasoning'},
      {effort:'high',description:'Greater reasoning depth'},
    ],
    shell_type:'shell_command',
    visibility:'list',
    supported_in_api:true,
    priority:0,
    upgrade:null,
    context_window:200000,
    max_context_window:200000,
    support_verbosity:true,
    default_verbosity:'low',
    truncation_policy:{mode:'tokens',limit:10_000},
    comp_hash:'3000',
    effective_context_window_percent:95,
    experimental_supported_tools:[],
    input_modalities:['text'],
    supports_search_tool:true,
    supports_image_detail_original:true,
    use_responses_lite:false,
    tool_mode:null,
    multi_agent_version:'v2',
  };
}

function validateNativeConnection(input:AgentProviderInput,current:ReturnType<typeof nativeCodexConnectionConfig>):{
  baseUrl:string;
  models:string[];
  defaultModel:string;
} {
  const baseUrl=typeof input.fields?.baseUrl==='string'?input.fields.baseUrl.trim():current.baseUrl.trim();
  const models=Array.isArray(input.fields?.models)
    ? [...new Set(input.fields.models.filter((value):value is string=>typeof value==='string'&&!!value.trim()).map(value=>value.trim()))].slice(0,100)
    : current.models;
  const defaultModel=typeof input.fields?.defaultModel==='string'
    ? input.fields.defaultModel.trim()
    : current.defaultModel||'';
  if(!/^https?:\/\/\S+$/.test(baseUrl))throw Object.assign(Error('Responses API 地址无效'),{statusCode:400});
  if(!models.length)throw Object.assign(Error('至少配置一个模型'),{statusCode:400});
  if(defaultModel&&!models.includes(defaultModel))throw Object.assign(Error('默认模型必须来自已选模型'),{statusCode:400});
  return {baseUrl,models,defaultModel:defaultModel||models[0]};
}

function resetWindows(fields: AgentProviderInput['fields']) {
  const encoded = fields?.modelContextOverrides;
  if (typeof encoded !== 'string') return [];
  if (encoded.length > 64000) throw Object.assign(Error('模型配置过大'), {statusCode:400});
  const values = JSON.parse(encoded);
  return Object.keys(values).filter(model => values[model] === null);
}

function preserveDisabledModels(fields: AgentProviderInput['fields'], previous: AgentModelConfig[], baseUrl: unknown) {
  if (!Array.isArray(fields?.availableModels) || !Array.isArray(fields.models)
    || (fields.baseUrl !== undefined && fields.baseUrl !== baseUrl)) return fields;
  // Only enabled models are written to the runtime catalog.
  const options = new Set(fields.availableModels);
  const enabled = new Set(fields.models);
  const disabled = previous.filter(model => options.has(model.model) && !enabled.has(model.model));
  return {...fields,
    modelContextOverrides:JSON.stringify({
      ...Object.fromEntries(disabled.filter(model=>model.contextWindow!=null).map(model=>[model.model,{context_window:model.contextWindow}])),
      ...storedModelCapabilities(fields.modelContextOverrides),
      ...Object.fromEntries(resetWindows(fields).map(id=>[id,null])),
    }),
    modelImageOverrides:JSON.stringify({
      ...Object.fromEntries(disabled.filter(model=>model.supportsImages!=null).map(model=>[model.model,model.supportsImages])),
      ...storedModelImageOverrides(fields.modelImageOverrides),
    }),
  };
}

function hasCatalogSettings(input: AgentProviderInput) {
  const fields = input.fields;
  return fields?.availableModels !== undefined || fields?.modelImageOverrides !== undefined
    || fields?.modelContextOverrides !== undefined || fields?.modelCapabilities !== undefined;
}

async function updateNativeConnection(input:AgentProviderInput):Promise<{restartRequired:boolean}> {
  const current=nativeCodexConnectionConfig();
  if(current.authMode==='account'&&!input.apiKey?.trim()) {
    throw Object.assign(Error('账号模式的模型目录只读'),{statusCode:409});
  }
  const name=input.name?.trim();
  if(input.name!==undefined&&(!name||name.length>100))throw Object.assign(Error('名称须为 1–100 个字符'),{statusCode:400});
  const next=validateNativeConnection(input,current);
  const connectionChanged=(input.fields?.baseUrl!==undefined&&next.baseUrl!==current.baseUrl)||input.apiKey!==undefined;
  if (input.fields?.availableModels !== undefined) {
    const previous = await readModelConfigsForProvider('native');
    input = {...input,fields:preserveDisabledModels(input.fields,previous,current.baseUrl)};
  }
  const prior=readAgentManagement('codex').providers.find(item=>item.id==='native');
  const fields={...prior?.fields,...input.fields,...next};
  saveProviderModelSettings(fields,prior,input,next.models,next.baseUrl);
  saveModelRates(fields,prior?.fields);
  let config=existsSync(configPath())?readFileSync(configPath(),'utf8'):'';
  const providerId=config.match(/^\s*model_provider\s*=\s*"([^"]+)"/m)?.[1]||'';
  if(!providerId)throw Object.assign(Error('Codex config.toml 尚未配置 model_provider，无法保存连接设置'),{statusCode:409});
  const catalog=catalogPathFromConfig(config);
  config=replaceTomlRootString(config,'model',next.defaultModel);
  config=replaceTomlProviderField(config,providerId,'base_url',next.baseUrl);
  if(connectionChanged)config=replaceTomlProviderField(config,providerId,'env_key','AGENTMANAGER_CODEX_API_KEY');
  if(!catalog)config=replaceTomlRootString(config,'model_catalog_json',join(dirname(configPath()),'model-catalog.json'));
  await updateNativeProviderCatalog(catalog||join(dirname(configPath()),'model-catalog.json'),next,fields,resetWindows(input.fields));
  writePrivateFileAtomically(configPath(),config);
  changeApiBindings(() => {
    saveProviderApiKey('native',input.apiKey);

    // 保存扩展字段（倍率等）到数据库
    const stored = readAgentManagement('codex');
    let nativeRecord = stored.providers.find(item => item.id === 'native');
    if (!nativeRecord) {
      nativeRecord = { id: 'native', name: nativeProviderName(), kind: 'native', enabled: true, fields: {} };
      stored.providers.push(nativeRecord);
    }
    if(name)stored.defaults.nativeDisplayName=name;
    nativeRecord.fields = fields;
    writeAgentManagement('codex', stored);
  });

  return {restartRequired:connectionChanged||hasCatalogSettings(input)};
}

async function nativeProviders(): Promise<AgentProviderState[]> {
  const engine = await inspectNativeCodexEngine();
  const codexHome = join(dirname(configPath()));
  const launchConfig = nativeEngineConfig();
  const launch = nativeEngineLaunchDescription();
  const nativeSettings=nativeCodexConnectionConfig();
  const stored = readAgentManagement('codex');
  const nativeRecord = stored.providers.find(item => item.id === 'native');
  const nativeFields = nativeRecord?.fields || {};
  return [{
    id: 'native',
    name: nativeProviderName(),
    kind: 'native',
    enabled: true,
    managed: true,
    status: engine.status,
    statusText: engine.statusText,
    authentication: {
      status: existsSync(join(codexHome, 'auth.json')) ? 'authenticated' : nativeSettings.authMode === 'api' ? 'authenticated' : 'unknown',
      method: nativeSettings.authMode === 'api' ? 'API Key' : nativeSettings.authMode === 'account' ? 'Codex 账号' : '待初始化',
      mode: nativeSettings.authMode,
    },
    models: nativeSettings.models,
    defaultModel: nativeSettings.defaultModel,
    socket: engine.socket,
    pid: engine.pid,
    codexHome,
    launchCommand: displayEngineCommand(launch.command, launch.args),
    launchArgs: launch.args,
    configFiles: [{path:configPath(),exists:existsSync(configPath()),format:'TOML',description:'Codex 原生配置',writable:true,purpose:'当前原生环境实际读取的 Provider、模型与启动设置。'},
      ...(()=>{try{const path=catalogPathFromConfig(readFileSync(configPath(),'utf8'));return path&&existsSync(path)?[{path,exists:true,format:'JSON',description:'当前启用的模型能力目录',writable:true,purpose:'由当前 config.toml 的 model_catalog_json 实际引用。'}]:[];}catch{return [];}})()],
    fields: [
      {
        key: 'baseUrl',
        label: 'OpenAI 兼容 API 地址',
        type: 'text',
        value: nativeSettings.baseUrl,
        required: true,
        description: '保存到 Codex config.toml 当前 Provider；重启 Engine 后生效。',
      },
      {
        key: 'envKey',
        label: 'API Key',
        type: 'password',
        value: '',
        configured: !!nativeSettings.apiKeyConfigured,
        placeholder: nativeSettings.apiKeyConfigured ? '已安全保存；输入新值可替换' : '输入 API Key',
        description: '平台加密保存，不写入 config.toml 或前端回显；重启 Engine 后生效。',
      },
      {
        key: 'codexHome',
        label: 'CODEX_HOME',
        type: 'text',
        value: codexHome,
        readOnly: true,
        description: '原生 Provider 共用 Agents 当前 CODEX_HOME；独立目录请使用 API Provider。',
      },
      {
        key: 'models',
        label: '模型',
        type: 'string-list',
        value: nativeSettings.models,
        required: true,
        description: '每行一个模型 ID；模型目录与 Codex 配置同步更新。',
      },
      ...providerRateFields(nativeSettings.baseUrl, nativeFields),
      {
        key: 'defaultModel',
        label: '默认模型',
        type: 'text',
        value: nativeSettings.defaultModel || '',
        description: '新会话默认模型；必须来自上方已配置模型。',
      },
      {
        key: 'command',
        label: '启动命令',
        type: 'text',
        value: launchConfig.command,
        required: true,
        description: '作为无 shell 的可执行文件路径或 PATH 中的命令名启动。',
      },
      {
        key: 'launchArgs',
        label: '附加启动参数',
        type: 'string-list',
        value: launchConfig.extraArgs,
        description: '每行一个 argv；追加到 Agents 生成的基础 app-server 参数之后，重启 Engine 后生效。',
      },
    ],
  }];
}

// This Responses group rejects hosted tools even when the prompt never uses them.
// Launch overrides also cover existing homes without rewriting their config.toml.
function rejectsHostedTools(baseUrl: string, models: string[]): boolean {
  if (!models.length || !models.every(model => /^deepseek-/i.test(model))) return false;
  try {
    const url = new URL(baseUrl);
    return url.origin === 'https://xindu.xyz' && /^\/v1(?:\/responses)?\/?$/.test(url.pathname);
  } catch { return false; }
}

// Keep the credential reference usable by app-server without passing it to Bash.
const shellPolicy = 'shell_environment_policy.exclude = ["AGENTMANAGER_PROVIDER_API_KEY","AGENTMANAGER_CODEX_API_KEY"]';

function providerLaunch(provider: StoredProvider): { command: string; args: string[] } {
  const socket = managedCodexSocket(provider.id);
  const defaultModel = stringField(provider, 'defaultModel') || listField(provider, 'models')[0];
  const envKey = 'AGENTMANAGER_PROVIDER_API_KEY';
  const baseUrl = codexEngineBaseUrl(provider.id, provider.fields, config.port);
  const base = [
    'app-server', '--listen', `unix://${socket}`,
    '-c', `model_provider=${JSON.stringify(provider.id)}`,
    ...(provider.kind === 'shared' ? ['-c',shellPolicy] : []),
    '-c', `model_providers.${provider.id}.name=${JSON.stringify(provider.name)}`,
    '-c', `model_providers.${provider.id}.base_url=${JSON.stringify(baseUrl)}`,
    '-c', `model_providers.${provider.id}.wire_api="responses"`,
    '-c', `model_providers.${provider.id}.env_key=${JSON.stringify(envKey)}`,
    '-c', `model_providers.${provider.id}.requires_openai_auth=false`,
    '-c', `model_providers.${provider.id}.supports_websockets=false`,
    ...(rejectsHostedTools(baseUrl, listField(provider, 'models'))
      ? ['-c', 'web_search="disabled"', '-c', 'features.image_generation=false'] : []),
    ...(defaultModel ? ['-c', `model=${JSON.stringify(defaultModel)}`] : []),
  ];
  return {
    command: normalizeEngineCommand(provider.fields.command, 'codex'),
    args: [...base, ...normalizeEngineArgs(provider.fields.launchArgs)],
  };
}

function managedProviderState(provider: StoredProvider): AgentProviderState {
  const processInfo = processes.get(provider.id);
  const socket = managedCodexRuntimeSocket(provider.id) || managedCodexSocket(provider.id);
  const envKey = stringField(provider, 'envKey');
  const codexHome = externalProviderCodexHome(provider);
  const storedApiKey = providerApiKey(provider.id);
  const environmentApiKey = envKey && process.env[envKey] ? `环境变量 ${envKey}` : '';
  const grokSubscription = grokCredentialConfigured(provider.id);
  const grokEmail = typeof provider.fields.grokEmail === 'string' ? provider.fields.grokEmail : '';
  const geminiSubscription = geminiCredentialConfigured(provider.id);
  const geminiEmail = typeof provider.fields.geminiEmail === 'string' ? provider.fields.geminiEmail : '';
  const effectiveApiKey = storedApiKey || environmentApiKey || (grokSubscription ? 'grok-subscription' : geminiSubscription ? 'gemini-subscription' : '');
  const running = !!processInfo;
  const startupError = startupErrors.get(provider.id);
  const launch = providerLaunch(provider);
  return {
    id: provider.id,
    name: provider.name,
    kind: provider.kind,
    enabled: provider.enabled,
    managed: true,
    status: !provider.enabled ? 'unavailable' : startupError ? 'error' : running ? 'ready' : 'warning',
    statusText: !provider.enabled ? '已停用' : startupError ? `启动失败：${startupError}` : running
      ? `Engine 运行中 · PID ${processInfo.pid}`
      : '已启用，Engine 尚未运行',
    authentication: {
      status: effectiveApiKey ? 'authenticated' : 'missing',
      method: grokSubscription ? (grokEmail ? `Grok 订阅 · ${grokEmail}` : 'Grok 订阅')
        : geminiSubscription ? (geminiEmail ? `Gemini 订阅 · ${geminiEmail}` : 'Gemini 订阅')
        : storedApiKey ? '加密 API Key' : environmentApiKey || '缺少认证',
      ...(grokSubscription ? { mode: 'grok' as const } : geminiSubscription ? { mode: 'gemini' as const } : {}),
    },
    models: listField(provider, 'models'),
    defaultModel: stringField(provider, 'defaultModel') || null,
    codexHome,
    authenticationConfigured: !!storedApiKey,
    socket,
    pid: processInfo?.pid ?? null,
    launchCommand: displayEngineCommand(launch.command, launch.args),
    launchArgs: launch.args,
    configFiles: [
      { path: join(codexHome, 'config.toml'), exists: existsSync(join(codexHome, 'config.toml')), format: 'TOML', description: 'Provider Engine 启动配置', writable: true, purpose: '决定该 Provider 的 API 地址、默认模型、API Key 环境变量和 CODEX_HOME。' },
      { path: join(codexHome, 'model-catalog.json'), exists: existsSync(join(codexHome, 'model-catalog.json')), format: 'JSON', description: '可选模型目录与能力声明', writable: true, purpose: '定义模型上下文长度、有效比例、图片输入等能力，并供模型选择使用。' },
    ],
    fields: [
      { key: 'baseUrl', label: 'Provider API 地址', type: 'text', value: stringField(provider, 'baseUrl'), required: true },
      { key: 'protocol', label: '上游协议', type: 'select', value: provider.fields.protocol === 'chat_completions' || provider.fields.protocol === 'gemini' ? provider.fields.protocol : 'responses', readOnly: true,
        options: [{ value: 'responses', label: 'OpenAI Responses' }, { value: 'chat_completions', label: 'OpenAI Chat Completions' }, { value: 'gemini', label: 'Gemini generateContent' }],
        description: provider.fields.protocol === 'chat_completions'
          ? 'Codex 通过 Agents 本机兼容桥接访问 Chat Completions 上游。'
          : provider.fields.protocol === 'gemini'
            ? 'Codex 通过 Agents 本机兼容桥接访问 Gemini generateContent。Claude 共享此 Provider 时先转成 Responses，再进入同一条桥。'
          : isXaiResponsesHost(stringField(provider, 'baseUrl'))
            ? 'Codex 仍走 Responses。发往 xAI 前，本机桥接会把 custom 工具改成 function，并把调用结果改回 Codex 能执行的 custom_tool_call。'
            : '创建或重新探测时自动识别。' },
      { key: 'envKey', label: 'API Key', type: 'password', value: '', configured: !!effectiveApiKey,
        placeholder: effectiveApiKey ? '已安全保存；输入新值可替换' : '输入 API Key',
        description: storedApiKey ? '密钥加密保存在本机平台凭据。' : environmentApiKey ? '由独立 Engine 的启动环境提供。' : '密钥加密保存到本机平台凭据，仅用于启动该 Provider。' },
      { key: 'codexHome', label: '独立 CODEX_HOME', type: 'text', value: codexHome },
      { key: 'models', label: '模型', type: 'string-list', value: listField(provider, 'models'), required: true },
      ...providerRateFields(provider.fields.baseUrl,provider.fields),
      { key: 'defaultModel', label: '默认模型', type: 'text', value: stringField(provider, 'defaultModel') },
      {
        key: 'command',
        label: '启动命令',
        type: 'text',
        value: normalizeEngineCommand(provider.fields.command, 'codex'),
        required: true,
        description: '作为无 shell 的可执行文件路径或 PATH 中的命令名启动。',
      },
      {
        key: 'launchArgs',
        label: '附加启动参数',
        type: 'string-list',
        value: normalizeEngineArgs(provider.fields.launchArgs),
        description: '每行一个 argv；追加到 Agents 生成的 Provider 参数之后，重启 Engine 后生效。',
      },
    ],
  };
}

function validateProvider(input: AgentProviderInput, prior?: StoredProvider): StoredProvider {
  const id = (input.id || prior?.id || '').trim();
  if (!validId(id)) throw Object.assign(Error('Provider ID 必须以小写字母开头，只能包含字母、数字、点、横线和下划线'), { statusCode: 400 });
  const fields = { ...(prior?.fields || {}), ...(input.fields || {}) };
  fields.protocol = fields.protocol === 'chat_completions' || fields.protocol === 'gemini' ? fields.protocol : 'responses';
  const baseUrl = typeof fields.baseUrl === 'string' ? fields.baseUrl.trim() : '';
  const models = Array.isArray(fields.models)
    ? fields.models.filter(value => typeof value === 'string' && value.trim()).slice(0, 100).map(value => String(value).trim())
    : [];
  if (!/^https?:\/\/\S+$/.test(baseUrl)) throw Object.assign(Error('Responses API 地址无效'), { statusCode: 400 });
  if (!models.length) throw Object.assign(Error('至少配置一个模型'), { statusCode: 400 });
  const envKey = typeof fields.envKey === 'string' ? fields.envKey.trim() : '';
  if (envKey && !/^[A-Z_][A-Z0-9_]*$/.test(envKey)) throw Object.assign(Error('API Key 环境变量名无效'), { statusCode: 400 });
  const command = normalizeEngineCommand(fields.command, 'codex');
  const launchArgs = normalizeEngineArgs(fields.launchArgs);
  fields.baseUrl=baseUrl;
  fields.models=models;
  if(input.fields?.defaultModel!==undefined&&
     (typeof fields.defaultModel!=='string'||fields.defaultModel&&!models.includes(fields.defaultModel)))
    throw Object.assign(Error('默认模型必须来自已选模型'),{statusCode:400});
  saveProviderModelSettings(fields,prior,input,models,baseUrl);
  saveModelRates(fields,prior?.fields);
  return {
    id,
    name: input.name?.trim() || prior?.name || id,
    kind: input.kind?.trim() || prior?.kind || 'responses',
    enabled: input.enabled ?? prior?.enabled ?? true,
    fields: { ...fields, baseUrl, models, envKey, command, launchArgs },
  };
}

function saveProviderModelSettings(fields:StoredProvider['fields'],prior:StoredProvider|undefined,input:AgentProviderInput,models:string[],baseUrl:string) {
  const previousOptions = baseUrl === prior?.fields.baseUrl && Array.isArray(prior.fields.availableModels)
    ? prior.fields.availableModels : [];
  const requestedOptions = input.fields?.availableModels;
  const available = [...new Set([...models,...(Array.isArray(requestedOptions)?requestedOptions:previousOptions)
    .filter(model=>typeof model==='string'&&model.trim()&&model.trim().length<=200).map(model=>model.trim())])].slice(0,256);
  delete fields.availableModels;
  if (available.some(model=>!models.includes(model))) fields.availableModels=available;
  saveModelCapabilities(fields,prior?.fields,input.fields?.modelCapabilities,available);
  saveModelImageOverrides(fields,prior?.fields,input.fields?.modelImageOverrides,available);
  const priorWindows = storedModelCapabilities(prior?.fields.modelContextOverrides);
  for (const id of resetWindows(input.fields)) delete priorWindows[id];
  saveModelCapabilities(fields,{baseUrl:prior?.fields.baseUrl ?? null,modelContextOverrides:JSON.stringify(priorWindows)},
    input.fields?.modelContextOverrides,available,'modelContextOverrides');
  fields.apiWindowsImported = true;
}

// Configuration writes invalidate idle direct processes immediately. Busy or
// unverified threads keep their running turn and must pass the reuse check.
onEnvironmentChange(() => {
  for (const [id,current] of processes) {
    if (!current.credential || providerStarts.has(id)) continue;
    const retire = async () => {
      const provider = runtimeProviders('codex').find(p=>p.id===id && p.enabled);
      if (provider && launchIdentity(provider) === current.credential) return;
      await assertEnvironmentIdle('provider:'+id);
      if (processes.get(id)===current) await stopProvider(id);
    };
    const pending=retire().catch(()=>{}).finally(()=>providerStarts.delete(id));
    providerStarts.set(id,pending);
  }
});

export function hasDirectLaunch(id: string) {
  return !!processes.get(id)?.credential;
}

export async function ensureSharedEngine(id: string) {
  if(!id.startsWith('_claude_')&&!config.manageCodexEngines)throw Object.assign(Error('当前实例未启用托管引擎'),{statusCode:409});
  await providerStarts.get(id);
  const provider = runtimeProviders('codex').find(p => p.id === id && (p.kind === 'shared'||p.fields.upstreamId) && p.enabled);
  if (!provider) throw Object.assign(Error('共享 Provider 已停用'), {statusCode: 409});
  await startProvider({...provider,kind:'shared'}, undefined, true);
  const launched=processes.get(id);
  const current = runtimeProviders('codex').find(p => p.id === id && p.enabled);
  if (!current || launched?.credential !== launchIdentity(current) ||
      codexEngineBaseUrl(id,provider.fields,config.port) !== codexEngineBaseUrl(id,current.fields,config.port))
    throw Object.assign(Error('Provider 启动配置已变化，请重新连接'),{statusCode:409});
}

function startProvider(provider: StoredProvider, report?: AgentOperationReporter, preserveRunning = false): Promise<void> {
  const pending = providerStarts.get(provider.id);
  if (pending) return pending;
  const operation = launchProvider(provider, report, preserveRunning).catch(error => {
    startupErrors.set(provider.id, redactOutput(error instanceof Error ? error.message : 'Provider Engine 启动失败'));
    throw error;
  }).finally(() => providerStarts.delete(provider.id));
  providerStarts.set(provider.id, operation);
  return operation;
}

async function launchProvider(provider: StoredProvider, report: AgentOperationReporter | undefined, preserveRunning: boolean): Promise<void> {
  const socket = managedCodexSocket(provider.id);
  const cached = processes.get(provider.id);
  if (cached && !processAlive(cached.pid)) processes.delete(provider.id);
  const expected = provider.kind === 'shared' ? launchIdentity(provider) : undefined;
  if (!processes.has(provider.id)) await recoverRuntimeProviderState(provider.id);
  let orphan = processes.get(provider.id);
  if (expected && !orphan?.credential) {
    // lsof can omit the owner of redirected sockets on macOS. The live
    // app-server command matched by recovery also identifies the launch PID.
    const pid = await socketPid(socket) ?? orphan?.pid;
    if (pid && processes.get(provider.id) === orphan && processAlive(pid) && matchesDirectLaunch(socket, pid, expected)) {
      orphan = {pid, startedAt: new Date().toISOString(), credential: expected};
      processes.set(provider.id, orphan);
      setManagedCodexRuntimeSocket(provider.id, socket);
    }
  }
  if (provider.kind === 'shared') {
    // Older shared engines started without a catalog and cannot reload it in place.
    if (orphan && (orphan.credential !== expected || !await sharedCatalogConfigured(provider))) {
      await assertEnvironmentIdle('provider:' + provider.id);
      await stopProvider(provider.id);
      orphan = undefined;
    }
    if (!orphan) await ensureManagedProviderCatalog(provider);
  }
  const route = engineForStoredProvider(provider.id)?.socket || socket;
  let unresponsive = false;
  // Check both the registered route and the configured socket before touching a live Engine.
  for (const candidate of new Set([route, socket])) {
    const probe = await probeCodexEngineSocket(candidate);
    if (probe === 'unreachable') continue;
    if (probe === 'unresponsive') {
      unresponsive = true;
      continue;
    }
    setManagedCodexRuntimeSocket(provider.id, candidate);
    const pid = await socketPid(candidate);
    if (pid && pid !== orphan?.pid) processes.set(provider.id, { pid, startedAt: new Date().toISOString() });
    startupErrors.delete(provider.id);
    return;
  }
  if (unresponsive || (preserveRunning && ((orphan && processAlive(orphan.pid)) || await socketPid(route) || await socketPid(socket)))) {
    throw Object.assign(Error('Provider Engine 进程仍在运行，但连接不可用。请检查运行信息。'), { statusCode: 409 });
  }
  if (orphan) await stopProvider(provider.id);
  startupErrors.delete(provider.id);
  report?.({ stage: 'command', message: '校验 Engine 启动命令', progress: 10 });
  const launch = providerLaunch(provider);
  const executable = await findExecutable(launch.command);
  if (!executable) throw Object.assign(Error(`Engine 命令不可执行：${launch.command}`), { statusCode: 409 });
  report?.({ stage: 'prepare', message: '准备 CODEX_HOME、socket 与启动参数', progress: 25 });
  const codexHome = launchProviderHome(provider);
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 });
  mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  const defaultModel = stringField(provider, 'defaultModel') || listField(provider, 'models')[0];
  const envKey = 'AGENTMANAGER_PROVIDER_API_KEY';
  const credentialName = stringField(provider, 'envKey');
  const engineCredential = codexEngineUsesLocalBridge(provider.fields)
    ? deriveAgentSecret(`codex-responses-bridge:${provider.id}`)
    : providerApiKey(provider.id) || (credentialName && process.env[credentialName]) || '';
  if (provider.kind === 'shared' && !engineCredential) throw Error('共享 Provider 缺少凭据');
  const configFile = join(codexHome, 'config.toml');
  if (!existsSync(configFile)) {
    await writeFile(configFile, [
      `model_provider = ${JSON.stringify(provider.id)}`,
      `model = ${JSON.stringify(defaultModel)}`,
      shellPolicy,
      `[model_providers.${provider.id}]`,
      `name = ${JSON.stringify(provider.name)}`,
      `base_url = ${JSON.stringify(codexEngineBaseUrl(provider.id, provider.fields, config.port))}`,
      'wire_api = "responses"',
      'requires_openai_auth = false',
      'supports_websockets = false',
      ...(envKey ? [`env_key = ${JSON.stringify(envKey)}`] : []),
      '',
    ].join('\n'), { encoding: 'utf8', mode: 0o600 });
  }
  try { unlinkSync(socket); } catch { /* stale socket */ }
  const args = launch.args;
  report?.({ stage: 'spawn', message: '启动 Codex app-server', progress: 45 });
  const launchCommand = await durableProcessCommand(executable, args);
  const child = spawn(launchCommand.command, launchCommand.args, {
    env: { ...process.env, ...launchCommand.env, CODEX_HOME: codexHome, ...(engineCredential ? { [envKey]: engineCredential } : {}) },
    detached: true,
    stdio: 'ignore',
  });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  child.unref();
  if (!child.pid) throw Object.assign(Error('Codex Provider Engine 启动失败'), { statusCode: 502 });
  const processInfo = { pid: child.pid, startedAt: new Date().toISOString(),
    credential: provider.kind === 'shared' && !codexEngineUsesLocalBridge(provider.fields)
      ? launchIdentity(provider,engineCredential) : undefined };
  processes.set(provider.id, processInfo);
  child.once('exit', () => {
    if (processes.get(provider.id) !== processInfo || processInfo.pid !== child.pid) return;
    processes.delete(provider.id);
    clearManagedCodexRuntimeSocket(provider.id);
  });
  report?.({ stage: 'socket', message: '等待 Engine socket 就绪', progress: 70 });
  const connectedSocket = await waitForSocketReady(socket)
    ? socket
    : await discoverProviderSocketBySocket(socket) || await discoverProviderSocket(child.pid);
  if (!connectedSocket || await probeCodexEngineSocket(connectedSocket) !== 'ready') {
    if (processes.get(provider.id) === processInfo) processes.delete(provider.id);
    try { process.kill(child.pid, 'SIGTERM'); } catch { /* already exited */ }
    const log = redactOutput(await providerStartupLog(codexHome));
    const message = log
      ? `Codex Provider Engine 未创建可连接的 socket。启动日志：${log}`
      : 'Codex Provider Engine 未创建可连接的 socket';
    throw Object.assign(Error(message), { statusCode: 502 });
  }
  const actualPid = await socketPid(connectedSocket) || (await recoverRuntimeProviderState(provider.id))?.pid;
  if (child.exitCode !== null && (!actualPid || actualPid === child.pid))
    throw Object.assign(Error('Codex Provider Engine 启动失败'), { statusCode: 502 });
  if (actualPid) processInfo.pid = actualPid;
  if (processInfo.credential) {
    try {
      const proof = launchProof(connectedSocket, processInfo.pid, processInfo.credential);
      writePrivateFileAtomically(socket + '.launch', proof);
    } catch {
      // Keep the verified live launch. Future Web processes must wait for idle.
      try { unlinkSync(socket + '.launch'); } catch { /* no previous proof */ }
    }
  }
  processes.set(provider.id, processInfo);
  setManagedCodexRuntimeSocket(provider.id, connectedSocket);
  report?.({ stage: 'confirm', message: '确认 Engine 进程与 socket 状态', progress: 95 });
}

async function discoverProviderSocket(pid: number): Promise<string> {
  const result = await inspectProcess('lsof', ['-a', '-p', String(pid), '-U', '-Fn']);
  const lines = (result || '').split('\n').filter(line => line.startsWith('n/'));
  return lines.map(line => line.slice(1)).find(path => existsSync(path)) || '';
}

async function providerStartupLog(codexHome: string): Promise<string> {
  const database = join(codexHome, 'logs_2.sqlite');
  if (!existsSync(database)) return '';
  const result = await inspectProcess('sqlite3', [database, "SELECT message FROM logs WHERE level IN ('ERROR','WARN') ORDER BY rowid DESC LIMIT 3;"]);
  return (result || '').trim().replace(/\s+/g, ' ').slice(0, 500);
}

// Claude's configured limit is already the usable window. Applying Codex's
// default reserve again would give the same shared model two different budgets.
function sharedWindow(provider: StoredProvider, model: string): number | undefined {
  if (provider.kind !== 'shared') return undefined;
  const configured = Number(provider.fields.contextWindow);
  if (Number.isSafeInteger(configured) && configured > 0 && configured <= 10_000_000) return configured;
  return providerModelMetadata(model, provider.fields.baseUrl, provider.fields).context_window ?? undefined;
}

/** Persist provider config into its own CODEX_HOME before a restart. */
async function writeProviderConfigFile(provider: StoredProvider, resetImageModels: ReadonlySet<string> = new Set(),
  resetContextModels: ReadonlySet<string> = new Set()): Promise<void> {
  const home = providerCodexHome(provider);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const configFile = join(home, 'config.toml');
  const previousConfig = await readFile(configFile, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  const webSearch = /^\s*web_search\s*=\s*["'](disabled|cached|indexed|live)["']\s*(?:#.*)?$/m.exec(previousConfig.split(/^\s*\[/m, 1)[0])?.[1];
  const models = listField(provider, 'models');
  const catalogPath = join(home, 'model-catalog.json');
  const defaultModel = stringField(provider, 'defaultModel') || models[0] || '';
  const previous = existsSync(catalogPath)
    ? await readFile(catalogPath, 'utf8').then(value => JSON.parse(value) as { models?: Array<Record<string, unknown>> }).catch(() => null)
    : null;
  const previousModels = new Map((previous?.models || []).flatMap(item =>
    typeof item.slug === 'string' ? [[item.slug, item] as const] : []));
  const instructions = await catalogInstructions();
  const windows=new Map(Object.entries(storedModelCapabilities(provider.fields.modelContextOverrides)));
  const modelConfig = (model: string) => {
    const details=providerModelMetadata(model,provider.fields.baseUrl,provider.fields);
    const shared = sharedWindow(provider, model);
    const contextOverride=shared ?? windows.get(model)?.context_window;
    const window=contextOverride??details.context_window??200000;
    // Codex's catalog accepts its native text and image modalities.
    const inputs=details.input_modalities?.includes('image')?['text','image']:['text'];
    const previous=previousModels.get(model);
    const imageInputOverride=modelImageOverride(provider.fields,model);
    return {
    slug: model, display_name: model, description: `${model} via ${provider.name}`,
    default_reasoning_level: 'medium',
    supported_reasoning_levels: [
      { effort: 'low', description: 'Fast responses' },
      { effort: 'medium', description: 'Balanced reasoning' },
      { effort: 'high', description: 'Greater reasoning depth' },
    ],
    shell_type: 'shell_command', visibility: 'list', supported_in_api: true,
    priority: models.indexOf(model), upgrade: null, context_window: window, max_context_window: window,
    support_verbosity: true, default_verbosity: 'low',
    truncation_policy: { mode: 'tokens', limit: 10_000 },
    comp_hash: '3000', effective_context_window_percent: 95, experimental_supported_tools: [],
    input_modalities: inputs, supports_search_tool: true, supports_image_detail_original: true,
    use_responses_lite: false, tool_mode: null, multi_agent_version: 'v2',
    ...instructions,
    // Legacy catalogs can contain manually edited context and modalities.
    ...previous,
    ...(shared !== undefined ? { effective_context_window_percent: 100 } : {}),
    ...(resetImageModels.has(model)?{input_modalities:inputs}:{}),
    ...(contextOverride!==undefined||resetContextModels.has(model)?{context_window:window,max_context_window:window}:{}),
    ...(imageInputOverride===undefined?{}:{input_modalities:applyImageOverride(previous?.input_modalities??inputs,imageInputOverride)}),
    };
  };
  await writeFile(catalogPath, JSON.stringify({
    models: models.map(modelConfig),
  }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  await writeFile(configFile, [
    `model_provider = ${JSON.stringify(provider.id)}`,
    `model = ${JSON.stringify(defaultModel)}`,
    `model_catalog_json = ${JSON.stringify(catalogPath)}`,
    shellPolicy,
    ...(webSearch ? [`web_search = ${JSON.stringify(webSearch)}`] : []),
    `[model_providers.${provider.id}]`,
    `name = ${JSON.stringify(provider.name)}`,
    `base_url = ${JSON.stringify(codexEngineBaseUrl(provider.id, provider.fields, config.port))}`,
    'wire_api = "responses"',
    'requires_openai_auth = false',
    'supports_websockets = false',
    'env_key = "AGENTMANAGER_PROVIDER_API_KEY"',
    '',
  ].join('\n'), { encoding: 'utf8', mode: 0o600 });
}

async function sharedCatalogConfigured(provider: StoredProvider): Promise<boolean> {
  const home = providerCodexHome(provider);
  const catalog = join(home, 'model-catalog.json');
  const file = join(home, 'config.toml');
  if (!existsSync(catalog) || !existsSync(file)) return false;
  const saved = await readFile(file, 'utf8');
  if (catalogPathFromConfig(saved) !== catalog) return false;
  const lines = saved.split(/\r?\n/);
  const section = lines.indexOf(`[model_providers.${provider.id}]`);
  const end = lines.findIndex((line,index) => index > section && line.startsWith('['));
  const fields = lines.slice(section+1,end < 0 ? undefined : end);
  const url = codexEngineBaseUrl(provider.id,provider.fields,config.port);
  if (section < 0 || !lines.slice(0,section).includes(shellPolicy) || !lines.includes('model_provider = '+JSON.stringify(provider.id)) ||
      !fields.includes('base_url = '+JSON.stringify(url)) || !fields.includes('wire_api = "responses"') ||
      !fields.includes('env_key = "AGENTMANAGER_PROVIDER_API_KEY"')) return false;
  const rows = await readFile(catalog, 'utf8').then(value => modelConfigsFromCatalog(value, catalog)).catch(() => []);
  if (provider.id.startsWith('_key_')||provider.fields.upstreamId) {
    if (!lines.includes('model = ' + JSON.stringify(provider.fields.defaultModel)) ||
        rows.length !== listField(provider,'models').length) return false;
  }
  return listField(provider, 'models').every(model => {
    const row = rows.find(item => item.model === model);
    const window = sharedWindow(provider, model);
    return row && (window === undefined || (row.contextWindow === window && row.maxContextWindow === window && row.effectiveContextWindowPercent === 100));
  });
}

/** Fill fields introduced by a newer Codex without discarding user-managed
 * model context, modality, or instruction customization. */
export async function ensureManagedProviderCatalog(provider: StoredProvider): Promise<boolean> {
  const home = providerCodexHome(provider);
  const catalogPath = join(home, 'model-catalog.json');
  if (!existsSync(catalogPath) || (provider.kind === 'shared' && !await sharedCatalogConfigured(provider))) {
    await writeProviderConfigFile(provider);
    return true;
  }
  try {
    const value = JSON.parse(await readFile(catalogPath, 'utf8')) as { models?: unknown };
    const instructions = await catalogInstructions().catch(() => null);
    if (!Array.isArray(value.models) || !value.models.length) throw Error('empty model catalog');
    let changed = false;
    const models = value.models as unknown[];
    const normalizedModels = models.map(item => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
      const model = item as Record<string, unknown>;
      const normalized = { ...model };
      if (typeof normalized.support_verbosity !== 'boolean') {
        normalized.support_verbosity = true;
        changed = true;
      }
      if (typeof normalized.default_verbosity !== 'string') {
        normalized.default_verbosity = 'low';
        changed = true;
      }
      if (!normalized.truncation_policy || typeof normalized.truncation_policy !== 'object' || Array.isArray(normalized.truncation_policy)) {
        normalized.truncation_policy = { mode: 'tokens', limit: 10_000 };
        changed = true;
      }
      const missingInstructions = !normalized.base_instructions
        && !(normalized.model_messages && typeof normalized.model_messages === 'object'
          && typeof (normalized.model_messages as Record<string, unknown>).instructions_template === 'string');
      if (missingInstructions && instructions) {
        Object.assign(normalized, instructions);
        changed = true;
      }
      return normalized;
    });
    const invalid = normalizedModels.some(item => !item || typeof item !== 'object' || Array.isArray(item)
      || typeof (item as Record<string, unknown>).slug !== 'string');
    if (invalid) throw Error('invalid model catalog');
    value.models = normalizedModels;
    if (changed) {
      await writeFile(catalogPath, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    }
    return changed;
  } catch { /* Rewrite malformed or empty managed catalogs. */ }
  await writeProviderConfigFile(provider);
  return true;
}

function launchProviderHome(provider: StoredProvider): string {
  return expandHome(stringField(provider, 'codexHome', `~/.codex-agentmanager/${provider.id}`));
}

export function providerCodexHome(provider: StoredProvider): string {
  if (provider.kind === 'shared') return launchProviderHome(provider);
  return externalProviderCodexHome(provider);
}

async function removeProviderDirectory(providerId: string): Promise<void> {
  const provider = readAgentManagement('codex').providers.find(item => item.id === providerId);
  if (!provider) return;
  const home = providerCodexHome(provider);
  const defaultHomes = [
    join(homedir(), '.codex-agentmanager', providerId),
    join(homedir(), `.codex-${providerId}`),
  ];
  const expected = defaultHomes.includes(home) || home.includes(`.codex-agentmanager/${providerId}`)
    || home === join(process.env.CODEX_HOME || '', `../.codex-${providerId}`)
    || home.startsWith(join(dirname(getDb().name || '' ), 'codex-agentmanager'));
  if (!expected) throw Object.assign(Error('拒绝删除非 Agents 管理的 Provider 目录'), { statusCode: 409 });
  if (!existsSync(home)) return;
  await rm(home, { recursive: true, force: true });
}

/** Exposed only to the Codex adapter's focused tests; not a route or CLI port. */
export async function removeManagedProviderStorage(providerId: string): Promise<void> {
  await removeProviderDirectory(providerId);
  const db=getDb();
  changeApiBindings(()=>{
    db.prepare('DELETE FROM settings WHERE key = ?').run(secretKeyName(providerId));
    deleteGrokCredential(providerId);
    deleteGeminiCredential(providerId);
    db.prepare('DELETE FROM agent_environment_user_access WHERE environment_id = ?').run('provider:'+providerId);
    if(accountIndexState==='ready'&&db.prepare("SELECT 1 FROM pragma_table_list WHERE type='table' AND name='codex_usage_csv_pending'").get()){
      db.prepare('DELETE FROM codex_usage_csv_pending WHERE account=?').run('provider:'+providerId);
    }
    updateAgentManagement('codex', current => ({
      ...current,
      providers: current.providers.filter(item => item.id !== providerId),
    }));
  });
}

export function externalProviderCodexHome(provider: StoredProvider): string {
  return expandHome(stringField(provider, 'codexHome', join(homedir(), `.codex-${provider.id}`)));
}

function allowedProviderConfigPath(provider: StoredProvider, path: string): boolean {
  const home = providerCodexHome(provider);
  return path === join(home, 'config.toml')
    || path === join(home, 'model-catalog.json')
    || path === join(home, 'models_cache.json');
}

function nativeConfigPaths(): string[] {
  const home = dirname(configPath());
  return [
    join(home, 'config.toml'),
    join(home, 'models_cache.json'),
    join(home, 'models.json'),
    join(home, 'model-catalog.json'),
    join(home, 'model-catalog-all.json'),
    join(home, 'model-catalog-grok-4.6.json'),
    join(home, '.codex-global-state.json'),
    join(home, 'history.jsonl'),
    join(home, 'auth.json'),
  ];
}

function isNativeSensitivePath(path: string): boolean {
  return path === join(dirname(configPath()), 'auth.json');
}

async function readProviderConfig(provider: StoredProvider, path: string): Promise<string> {
  if (!allowedProviderConfigPath(provider, path)) throw Object.assign(Error('只能编辑该 Provider 的 CODEX_HOME 配置文件'), { statusCode: 403 });
  try { return await readFile(path, 'utf8'); }
  catch (error: any) {
    if (error?.code === 'ENOENT') return '';
    throw Object.assign(Error('无法读取 Provider 配置文件'), { statusCode: 500 });
  }
}

export async function probeProviderModels(endpoint: string, apiKey: string) {
  const base = endpoint.replace(/\/+$/, '');
  const response = await fetch(`${base}/models`, {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw Error(`模型探测失败 (${response.status})`);
  const body = await response.json() as { data?: Array<Record<string,unknown>> };
  if (!Array.isArray(body.data)) throw Error('模型列表格式无效');
  return body.data.flatMap(item => typeof item?.id === 'string' && item.id.trim()
    ? [{ model: item.id.trim(), name: typeof item.name === 'string' ? item.name : item.id.trim(),...detectedModelMetadata(item.id.trim(),endpoint,item) }]
    : []);
}

export async function stopProvider(providerId: string): Promise<void> {
  if (!processes.has(providerId)) await recoverRuntimeProviderState(providerId);
  const processInfo = processes.get(providerId);
  const pid = processInfo?.pid
    || await socketPid(managedCodexRuntimeSocket(providerId) || managedCodexSocket(providerId));
  if (pid) await terminateDetachedProcess(pid, `Provider ${providerId} Engine`);
  processes.delete(providerId);
  clearManagedCodexRuntimeSocket(providerId);
  try { unlinkSync(managedCodexSocket(providerId)); } catch { /* socket already gone */ }
  try { unlinkSync(managedCodexSocket(providerId) + '.launch'); } catch { /* no direct launch */ }
}

export async function restoreManagedCodexProviders(onFailure?: (providerId: string, message: string) => void): Promise<void> {
  // The native Provider's Engine is owned by ensureNativeCodexEngine(); starting
  // a second stored-Provider Engine for the same id used to create a duplicate
  // Provider row and a second socket under a different CODEX_HOME.
  for (const provider of readAgentManagement('codex').providers.filter(item => item.enabled && item.id !== 'native'&&!item.fields.upstreamId)) {
    await ensureManagedProviderCatalog(provider).catch(() => false);
    await startProvider(provider).catch(() => {
      onFailure?.(provider.id, startupErrors.get(provider.id) || 'Provider Engine 启动失败');
    });
  }
}

export async function initializeManagedCodexEngines(onProviderFailure?: (providerId: string, message: string) => void): Promise<void> {
  const providerIds = readAgentManagement('codex').providers.map(provider => provider.id);
  const takeOverLaunchAgents = !config.isDev && config.takeoverCodexLaunchAgents;
  if (takeOverLaunchAgents) await disableLegacyCodexLaunchAgents(providerIds);
  const results = await Promise.allSettled([
    ensureNativeCodexEngine(takeOverLaunchAgents),
    restoreManagedCodexProviders(onProviderFailure),
  ]);
  const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
  if (failure) throw failure.reason;
}

async function discoverProviderSocketBySocket(socket: string): Promise<string> {
  const pid = await socketPid(socket);
  return pid ? await discoverProviderSocket(pid) || socket : '';
}

/** Refresh one Provider route and register its daemon-redirected socket before
 * issuing model RPCs. Status inspection alone previously repaired only its DTO. */
export async function inspectManagedCodexProvider(providerId: string): Promise<AgentProviderState | null> {
  const provider = readAgentManagement('codex').providers.find(item => item.id === providerId);
  if (!provider) return null;
  const engine = engineForStoredProvider(providerId);
  if (engine) {
    const actual = await discoverProviderSocketBySocket(engine.socket);
    const pid = actual ? await socketPid(actual) : null;
    if (actual && pid) {
      const current = processes.get(providerId);
      if (current?.pid !== pid) processes.set(providerId, { pid, startedAt: new Date().toISOString() });
      setManagedCodexRuntimeSocket(providerId, actual);
    }
  }
  if (!processes.has(provider.id)) await recoverRuntimeProviderState(provider.id);
  const state = managedProviderState(provider);
  const socket = managedCodexRuntimeSocket(providerId) || engine?.socket;
  if (!provider.enabled || !socket) return state;
  const probe = await probeCodexEngineSocket(socket);
  if (probe === 'ready') {
    const pid = state.pid ?? await socketPid(socket);
    return {...state, socket, pid, status:'ready', statusText:pid ? `独立 Engine 运行中 · PID ${pid}` : '独立 Engine 可连接 · 进程身份未知'};
  }
  if (state.status === 'error') return state;
  return {...state, status:'warning', statusText:state.pid || probe === 'unresponsive'
    ? 'Engine Socket 无法连接' : '已启用，Engine 尚未运行'};
}

/** Merge Provider views without repeating an id. The platform-managed native
 * view is listed first, so a stale stored record for the same id can no longer
 * render as a duplicate row that edits a different Engine. */
export function uniqueProviderStates(states: AgentProviderState[]): AgentProviderState[] {
  const seen = new Set<string>();
  return states.filter(state => {
    if (seen.has(state.id)) return false;
    seen.add(state.id);
    return true;
  });
}

export function renameCodexProvider(providerId: string, nameInput: string): void {
  const name = nameInput.trim();
  if (!name || name.length > 100) throw Object.assign(Error('名称须为 1–100 个字符'), { statusCode: 400 });
  updateAgentManagement('codex', current => {
    if (providerId === 'native') return {...current, defaults: {...current.defaults, nativeDisplayName: name}};
    if (!current.providers.some(item => item.id === providerId)) throw Object.assign(Error('Provider 不存在'), { statusCode: 404 });
    return {...current, providers: current.providers.map(item => item.id === providerId ? {...item, name} : item)};
  });
}

export function codexManagement(descriptor: AgentDescriptor): AgentManagementPort {
  const inspect = async (force = false): Promise<AgentManagementState> => {
    const executable = await findExecutable('codex');
    const version = executable ? await probeCliVersion(executable, ['--version'], force) : null;
    const doctor = executable && force ? await runCli(executable, ['doctor', '--json'], { timeout: 30_000 }) : null;
    let doctorJson: any = null;
    try { doctorJson = JSON.parse(doctor?.stdout || 'null'); } catch { /* optional diagnostic */ }
    const authStatus = doctorJson?.checks?.auth?.credentials?.status?.status;
    const stored = readAgentManagement('codex');
    const external = await externalProviders();
    return {
      agent: descriptor,
      installation: {
        status: executable ? 'ready' : 'unavailable',
        executable,
        version: version?.version ?? null,
        latestVersion: null,
        updateAvailable: false,
        installCommand: 'npm install -g @openai/codex@latest',
        updateCommand: 'codex update',
      },
      authentication: {
        status: authStatus === 'pass' ? 'authenticated' : authStatus === 'fail' ? 'missing' : 'unknown',
        method: 'Codex 原生登录或 Provider 环境变量',
        detail: authStatus === 'pass' ? 'Codex 原生凭据可用。' : '可运行 codex login，或为自定义 Provider 配置密钥环境变量。',
      },
      defaults: [
        { key: 'command', label: '启动命令', type: 'text', value: managedLaunchCommand('codex', descriptor.launchCommand || 'codex'), description: '用于后续新开和恢复的 Codex 会话；正在运行的进程不会被改写。' },
        { key: 'model', label: '默认模型', type: 'text', value: typeof stored.defaults.model === 'string' ? stored.defaults.model : '', placeholder: '留空使用 Codex 默认模型', description: '传递给新会话的启动命令；当前会话可即时切换模型。' },
        { key: 'effort', label: '默认推理强度', type: 'select', value: typeof stored.defaults.effort === 'string' ? stored.defaults.effort : '', options: [
          { value: '', label: '使用 Codex 默认值' }, { value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' }, { value: 'xhigh', label: 'XHigh' },
        ] },
      ],
      providers: uniqueProviderStates([...await nativeProviders(), ...external, ...stored.providers.filter(provider => !configuredCodexEngines().some(engine => engine.provider === provider.id)).map(managedProviderState)]),
      configFiles: [
        { path: configPath(), exists: existsSync(configPath()), format: 'TOML', description: 'Codex 原生配置', writable: true },
        { path: join(dirname(configPath()), 'model-catalog.json'), exists: existsSync(join(dirname(configPath()), 'model-catalog.json')), format: 'JSON', description: 'Codex 原生模型目录', writable: true },
        { path: join(dirname(configPath()), 'auth.json'), exists: existsSync(join(dirname(configPath()), 'auth.json')), format: 'JSON', description: 'Codex 原生凭据，仅显示存在状态', writable: false, sensitive: true },
      ],
      diagnostics: [
        { id: 'installation', status: executable ? 'ready' : 'error', label: 'CLI', detail: executable || '未找到 Codex CLI' },
        ...(doctorJson ? [{ id: 'doctor', status: doctorJson.overallStatus === 'pass' ? 'ready' as const : 'warning' as const, label: 'Codex Doctor', detail: `综合状态：${doctorJson.overallStatus || 'unknown'}` }] : []),
      ],
      actions: [
        { id: 'refresh', label: '重新检测', available: true },
        { id: 'diagnose', label: '运行诊断', available: !!executable },
        { id: 'update', label: '升级', kind: 'primary', confirm: '将执行 codex update', available: !!executable },
      ],
      providerManagement: {
        create: false,
        update: true,
        delete: true,
        actions: ['start', 'stop', 'restart', 'test'],
        fields: [],
      },
      applySemantics: {
        settings: 'new_session',
        providers: 'immediate',
        detail: 'Engine 命令、参数与启停由 Agents 即时管理；模型默认值用于新开或恢复的会话。正在运行的会话请在对话底部控制条切换。',
      },
      checkedAt: new Date().toISOString(),
    };
  };

  return {
    program: { registry: 'npm', packageName: '@openai/codex', binary: 'codex', command: () => nativeEngineConfig().command },
    canEditAccount(id, input) {
      const account=id==='native'?nativeCodexConnectionConfig().authMode!=='api':
        grokCredentialConfigured(id)||geminiCredentialConfigured(id);
      if(!account)return false;
      if(input===undefined)return id!=='native';
      if(!input||typeof input!=='object'||Array.isArray(input))return false;
      const {fields}=input as AgentProviderInput;
      if(Object.keys(input).some(k=>k!=='name'&&k!=='fields'))return false;
      if(fields===undefined)return true;
      const allowed=['models','availableModels','defaultModel','modelImageOverrides','modelContextOverrides','modelCapabilities'];
      return id!=='native'&&!!fields&&Object.keys(fields).every(k=>allowed.includes(k));
    },
    async initializeApiKey(id) {
      await ensureSharedEngine(id);
      return 'started';
    },
    async releaseApiKey(id) {
      await providerStarts.get(id)?.catch(()=>{});
      await stopProvider(id);
    },
    providerForSession(session) {
      const id=session.agent_environment_id;
      if(!id||id==='native')return 'native';
      return id.startsWith('provider:')?id.slice('provider:'.length):null;
    },
    inspect,
    inspectProvider: async providerId => {
      if (providerId === 'native') return (await nativeProviders())[0];
      let provider = readAgentManagement('codex').providers.find(item => item.id === providerId);
      if (!provider) {
        await externalProviders();
        provider = readAgentManagement('codex').providers.find(item => item.id === providerId);
      }
      if (!provider) return null;
      return await inspectManagedCodexProvider(providerId) || managedProviderState(provider);
    },
    update: async input => {
      updateAgentManagement('codex', current => ({ ...current, defaults: { ...current.defaults, ...(input.defaults || {}) } }));
      return inspect(true);
    },
    action: async action => {
      if (action === 'update') {
        const executable = await findExecutable('codex');
        if (!executable) throw Object.assign(Error('Codex CLI 未安装'), { statusCode: 409 });
        const result = await runCli(executable, ['update'], { timeout: 120_000 });
        if (!result.ok) throw Object.assign(Error(result.stderr || result.stdout || 'Codex 升级失败'), { statusCode: 502 });
      } else if (!['refresh', 'diagnose'].includes(action)) throw Object.assign(Error(`不支持的操作: ${action}`), { statusCode: 400 });
      return inspect(true);
    },
    createProvider: async input => {
      const provider = validateProvider(input);
      updateAgentManagement('codex', current => {
        if (current.providers.some(item => item.id === provider.id) || provider.id === 'native') {
          throw Object.assign(Error('Provider ID 已存在'), { statusCode: 409 });
        }
        return { ...current, providers: [...current.providers, provider] };
      });
      saveProviderApiKey(provider.id, input.apiKey);
      if (provider.enabled) {
        await writeProviderConfigFile(provider);
        await startProvider(provider);
        void import('./engine-balance.js').then(module=>module.collectEngineBalance('provider:'+provider.id)).catch(()=>{});
      }
      return inspect(false);
    },
    updateProvider: async (providerId, input, report) => {
      if (readAgentManagement('codex').providers.some(p => p.id === providerId && p.fields.sharedKeyId))
        throw Object.assign(Error('请在上游中编辑共享 Key'),{statusCode:409});
      if (input.name !== undefined && input.fields === undefined && input.kind === undefined && input.enabled === undefined && input.apiKey === undefined) {
        renameCodexProvider(providerId, input.name);
        return inspect();
      }
      if (input.fields?.providerRateMultiplier !== undefined) {
        const native = providerId==='native' ? nativeCodexConnectionConfig() : undefined;
        if (native && native.authMode!=='api') {
          throw Object.assign(Error('仅 API Provider 支持设置计费倍率'), {statusCode:409});
        }
        if (Object.keys(input.fields).length===1 &&
            input.name===undefined && input.kind===undefined && input.enabled===undefined && input.apiKey===undefined) {
          const rate = input.fields.providerRateMultiplier;
          const connection = native && {baseUrl:native.baseUrl,models:native.models,defaultModel:native.defaultModel};
          updateAgentManagement('codex', current => {
            const prior = current.providers.find(item=>item.id===providerId);
            if (!prior && !connection) throw Object.assign(Error('Provider 不支持设置计费倍率'), {statusCode:409});
            const previous = prior?.fields ?? connection;
            const fields = {...previous,...connection,providerRateMultiplier:rate};
            saveModelRates(fields,previous);
            const updated = prior ? {...prior,fields} : {id:providerId,name:nativeProviderName(),kind:'native',enabled:true,fields};
            return {...current,providers:prior?current.providers.map(item=>item.id===providerId?updated:item):[...current.providers,updated]};
          });
          return inspect(false);
        }
      }
      await assertEnvironmentIdle(providerId==='native'?'native':'provider:'+providerId);
      if (providerId === 'native') {
        report?.({ stage: 'validate', message: '校验 Engine 启动命令与附加参数', progress: 10 });
        let restartRequired=true;
        if(input.fields?.baseUrl!==undefined||input.fields?.models!==undefined||input.fields?.defaultModel!==undefined||input.apiKey!==undefined||input.fields?.providerRateMultiplier!==undefined||hasCatalogSettings(input)) {
          report?.({ stage: 'save', message: '写入 Codex 连接配置与加密凭据', progress: 20 });
          restartRequired=(await updateNativeConnection(input)).restartRequired;
        }
        updateNativeEngineConfig(input);
        report?.({ stage: 'save', message: '保存原生 Engine 启动配置', progress: 25 });
        if(restartRequired)await restartNativeCodexEngine(progress => report?.({ ...progress, progress: 25 + progress.progress * 0.75 }));
        return inspect(false);
      }
      let updated: StoredProvider | undefined;
      const resetImageModels = new Set<string>();
      const resetContextModels = new Set(resetWindows(input.fields));
      const priorProvider=readAgentManagement('codex').providers.find(item=>item.id===providerId);
      const previousModels=input.fields?.availableModels!==undefined&&priorProvider
        ? await readModelConfigsForProvider(providerId).catch(()=>[]) : [];
      report?.({ stage: 'validate', message: '校验 Provider 配置', progress: 10 });
      changeApiBindings(() => {
        updateAgentManagement('codex', current => {
          const prior = current.providers.find(item => item.id === providerId);
          if (!prior) throw Object.assign(Error('原生 Provider 只能在 Codex config.toml 中编辑'), { statusCode: 409 });
          const fields=preserveDisabledModels(input.fields,previousModels,prior.fields.baseUrl);
          updated = validateProvider({ ...input, fields, id: providerId }, prior);
          if (updated.fields.baseUrl !== prior.fields.baseUrl) {
            for (const model of Object.keys(storedModelImageOverrides(prior.fields.modelImageOverrides))) resetImageModels.add(model);
            for (const model of Object.keys(storedModelCapabilities(prior.fields.modelContextOverrides))) resetContextModels.add(model);
          }
          return { ...current, providers: current.providers.map(item => item.id === providerId ? updated! : item) };
        });
        saveProviderApiKey(providerId, input.apiKey);
      });
      if (updated && (updated.enabled || input.fields?.availableModels !== undefined || input.fields?.modelImageOverrides !== undefined
        || input.fields?.modelContextOverrides !== undefined || resetImageModels.size || resetContextModels.size)) {
        report?.({ stage: 'save', message: '写入 Provider 配置与模型目录', progress: 25 });
        await writeProviderConfigFile(updated, resetImageModels, resetContextModels);
      }
      if (updated?.enabled) {
        report?.({ stage: 'stop', message: '停止现有 Provider Engine', progress: 35 });
        await stopProvider(providerId);
        await startProvider(updated, progress => report?.({ ...progress, progress: 35 + progress.progress * 0.65 }));
        void import('./engine-balance.js').then(module=>module.collectEngineBalance('provider:'+providerId)).catch(()=>{});
      } else {
        await stopProvider(providerId);
      }
      return inspect(false);
    },
    deleteProvider: async providerId => {
      const provider = readAgentManagement('codex').providers.find(item => item.id === providerId);
      if (!provider) throw Object.assign(Error('Provider 不存在或属于原生配置'), { statusCode: 409 });
      assertKeyUnused(providerId);
      assertEnvironmentUnused('provider:'+providerId);
      await stopProvider(providerId);
      await removeManagedProviderStorage(providerId);
      return inspect(false);
    },
    providerAction: async (providerId, action, report) => {
      if(['stop','disable','restart'].includes(action))await assertEnvironmentIdle(providerId==='native'?'native':'provider:'+providerId);
      if (providerId === 'native') {
        if (action === 'start' || action === 'enable') await ensureNativeCodexEngine(undefined, report);
        else if (action === 'stop' || action === 'disable') await stopNativeCodexEngine(report);
        else if (action === 'restart') await restartNativeCodexEngine(report);
        else throw Object.assign(Error(`不支持的原生 Engine 操作: ${action}`), { statusCode: 400 });
        report?.({ stage: 'complete', message: `${action === 'stop' || action === 'disable' ? 'Engine 已停止' : 'Engine 已就绪'}`, progress: 100 });
        return inspect(false);
      }
      const provider = readAgentManagement('codex').providers.find(item => item.id === providerId);
      if (!provider) throw Object.assign(Error('原生 Provider 不支持此操作'), { statusCode: 409 });
      if (action === 'start' || action === 'enable') {
        report?.({ stage: 'enable', message: '启用 Provider 启动配置', progress: 5 });
        updateAgentManagement('codex', current => ({ ...current, providers: current.providers.map(item => item.id === providerId ? { ...item, enabled: true } : item) }));
        await startProvider({ ...provider, enabled: true }, report, true);
      } else if (action === 'stop' || action === 'disable') {
        report?.({ stage: 'stop', message: '停止 Provider Engine', progress: 25 });
        await stopProvider(providerId);
        updateAgentManagement('codex', current => ({ ...current, providers: current.providers.map(item => item.id === providerId ? { ...item, enabled: false } : item) }));
        report?.({ stage: 'cleanup', message: '清理 socket 与运行状态', progress: 90 });
      } else if (action === 'restart') {
        report?.({ stage: 'stop', message: '停止当前 Provider Engine', progress: 15 });
        await stopProvider(providerId);
        await startProvider(provider, progress => report?.({ ...progress, progress: 20 + progress.progress * 0.8 }));
      } else if (action === 'test') {
        report?.({ stage: 'inspect', message: '检查 Provider Engine 路由', progress: 50 });
        if (!configuredCodexEngines().some(engine => engine.provider === providerId)) throw Object.assign(Error('Provider Engine 未启用'), { statusCode: 409 });
      } else throw Object.assign(Error(`不支持的 Provider 操作: ${action}`), { statusCode: 400 });
      report?.({ stage: 'complete', message: 'Engine 状态已更新', progress: 100 });
      return inspect(false);
    },
    detectModels: async input => {
      if(input?.providerId==='native'){
        const native=nativeCodexConnectionConfig();

        // 未初始化：不能探测，提示用户先配置
        if (native.authMode === 'uninitialized') {
          throw Object.assign(
            Error('原生 Codex 尚未初始化，请填写 API 地址和 Key 后点击"探测模型"'),
            { statusCode: 409 }
          );
        }

        // API 模式：必须从上游 API 探测，失败时明确报错
        if (native.authMode === 'api') {
          const apiKey = providerApiKey('native') || (native.envKey ? process.env[native.envKey] || '' : '');
          if (!apiKey) {
            throw Object.assign(
              Error('API Key 读取失败，请重新配置 API 连接'),
              { statusCode: 409 }
            );
          }
          try {
            return await probeProviderModels(native.baseUrl, apiKey);
          } catch (error) {
            throw Object.assign(
              Error(`探测上游模型失败: ${error instanceof Error ? error.message : String(error)}`),
              { statusCode: 502 }
            );
          }
        }

        // 账号模式：读取本地 Engine 模型目录（Engine 从 OpenAI 同步）
        // 继续执行到 readEngineModelsForProvider
      }
      const { readEngineModelsForProvider } = await import('./controls.js');
      return readEngineModelsForProvider(input?.providerId, true);
    },
    refreshProviderBilling:async providerId=>refreshStoredProviderBilling('codex',provider=>providerApiKey(provider.id),{providerId}),
    catalogProviders(){
      const native=nativeCodexConnectionConfig();
      const stored=[...readAgentManagement('codex').providers,...libraryKeys()];
      const providers=new Map(stored.map(provider=>[provider.id,provider]));
      const fields=(value:string)=>[{key:'baseUrl',label:'Provider API 地址',type:'text' as const,value}];
      const entries=[{id:'native',name:nativeProviderName(),models:native.models,fields:fields(native.baseUrl)}];
      for(const engine of configuredCodexEngines()){
        const id=engine.provider;
        if(id&&id!=='native'&&!providers.has(id)&&!id.startsWith('_claude_')&&!id.startsWith('_key_'))
          entries.push({id,name:id,models:engine.models??[],fields:fields('')});
      }
      for(const provider of stored){
        if(provider.id!=='native')entries.push({id:provider.id,name:provider.name,models:listField(provider,'models'),
          fields:fields(stringField(provider,'baseUrl'))});
      }
      return entries;
    },
    readModelConfigs: readAllModelSettings,
    updateModelConfigs: async updates => {
      if (updates.some(({contextWindow:w}) => w != null && (!Number.isSafeInteger(w) || w < 1 || w > 10_000_000)))
        throw Object.assign(Error('模型上下文窗口无效'), {statusCode:400});
      const grouped = new Map<string, AgentModelConfigUpdate[]>();
      const available = await Promise.all([
        readModelConfigsForProvider('native').catch(() => []),
        ...readAgentManagement('codex').providers.filter(provider=>provider.id!=='native').map(provider=>
          readModelConfigsForProvider(provider.id).catch(() => [])),
      ]);
      const all = available.flat();
      const providerIdFor = (config: AgentModelConfig) => config.provider || 'native';
      for (const update of updates) {
        const requestedProvider = update.provider === 'wanzhao' && !all.some(item=>item.provider==='wanzhao') ? 'native' : update.provider;
        const config = all.find(item => item.model === update.model
          && (!requestedProvider || providerIdFor(item) === requestedProvider));
        if (!config) continue;
        const providerId = providerIdFor(config);
        grouped.set(providerId, [...(grouped.get(providerId) || []), update]);
      }
      if (grouped.has('native') && readAgentManagement('codex').providers.some(p => p.id === 'native' && p.fields.sharedKeyId))
        throw Object.assign(Error('请在上游中编辑共享 Key'),{statusCode:409});
      if (grouped.has('native') && nativeCodexConnectionConfig().authMode === 'account') {
        throw Object.assign(Error('账号模式的模型目录只读'), {statusCode:409});
      }
      for (const [providerId, values] of grouped) {
        const provider = readAgentManagement('codex').providers.find(p => p.id === providerId);
        const defaults = {...provider?.fields};
        delete defaults.modelContextOverrides;
        const catalogUpdates = values.map(update => {
          if (update.contextWindow === undefined) return update;
          const window = update.contextWindow ?? providerModelMetadata(update.model, defaults.baseUrl, defaults).context_window ?? null;
          return {...update, contextWindow:window, maxContextWindow:update.maxContextWindow === undefined ? window : update.maxContextWindow};
        });
        await updateModelConfigsForProvider(providerId, catalogUpdates);
        const imageUpdates = values.filter(update => update.supportsImages !== undefined);
        const contextUpdates = values.filter(update => update.contextWindow !== undefined);
        if (!imageUpdates.length&&!contextUpdates.length) continue;
        updateAgentManagement('codex', current => ({
          ...current, providers: current.providers.map(provider => {
            if (provider.id !== providerId) return provider;
            const overrides = new Map(Object.entries(storedModelImageOverrides(provider.fields.modelImageOverrides)));
            for (const update of imageUpdates) {
              if (typeof update.supportsImages === 'boolean') overrides.set(update.model, update.supportsImages);
              else overrides.delete(update.model);
            }
            const fields = { ...provider.fields };
            const available = [...listField(provider,'models'),...listField(provider,'availableModels')];
            saveModelImageOverrides(fields, { ...fields, modelImageOverrides: JSON.stringify(Object.fromEntries(overrides)) }, undefined, available);
            if (contextUpdates.length) {
              const windows = new Map(Object.entries(storedModelCapabilities(fields.modelContextOverrides)));
              for (const update of contextUpdates) {
                if (update.contextWindow == null) windows.delete(update.model);
                else windows.set(update.model, { context_window: update.contextWindow });
              }
              fields.apiWindowsImported = true;
              // A file edit is authoritative for the row it edited. Other
              // overrides, including those for disabled rows, stay intact.
              saveModelCapabilities(fields, {...fields,modelContextOverrides:JSON.stringify(Object.fromEntries(windows))},
                undefined,available,'modelContextOverrides');
            }
            return { ...provider, fields };
          }),
        }));
      }
      return readAllModelSettings();
    },
    readConfigFile: async file => {
      const owner = readAgentManagement('codex').providers.find(item => allowedProviderConfigPath(item, file.path));
      if (owner) {
        const content = await readProviderConfig(owner, file.path);
        return { path: file.path, content, exists: existsSync(file.path), format: file.path.endsWith('.json') ? 'JSON' : 'TOML' };
      }
      const allowed = nativeConfigPaths();
      if (!allowed.includes(file.path)) throw Object.assign(Error('只能编辑 Codex 已声明的配置文件'), { statusCode: 403 });
      if (isNativeSensitivePath(file.path)) return { path: file.path, content: '', exists: existsSync(file.path), format: 'JSON' };
      try { return { path: file.path, content: await readFile(file.path, 'utf8'), exists: true, format: file.path.endsWith('.json') ? 'JSON' : 'TOML' }; }
      catch (error: any) {
        if (error?.code !== 'ENOENT') throw Object.assign(Error('无法读取 Codex 配置文件'), { statusCode: 500 });
        return { path: file.path, content: '', exists: false, format: file.path.endsWith('.json') ? 'JSON' : 'TOML' };
      }
    },
    writeConfigFile: async file => {
      const owner = readAgentManagement('codex').providers.find(item => allowedProviderConfigPath(item, file.path));
      const allowed = nativeConfigPaths();
      if (!owner && !allowed.includes(file.path)) throw Object.assign(Error('只能编辑 Codex 已声明的配置文件'), { statusCode: 403 });
      if (owner) {
        const current = await readProviderConfig(owner, file.path);
        if (file.expectedContent !== undefined && file.expectedContent !== null && current !== file.expectedContent) {
          throw Object.assign(Error('配置文件已在磁盘上发生变化，请重新加载后再保存'), { statusCode: 409 });
        }
        await writeFile(file.path, file.content, { encoding: 'utf8', mode: 0o600 });
        const route = engineForStoredProvider(owner.id);
        if (route && owner.enabled) {
          await stopProvider(owner.id);
          await startProvider(owner);
        }
        return { path: file.path, content: file.content, exists: true, format: file.path.endsWith('.json') ? 'JSON' : 'TOML', restarted: true };
      }
      if (file.expectedContent !== undefined && file.expectedContent !== null) {
        const current = existsSync(file.path) ? await readFile(file.path, 'utf8') : '';
        if (current !== file.expectedContent) throw Object.assign(Error('配置文件已在磁盘上发生变化，请重新加载后再保存'), { statusCode: 409 });
      }
      await writeFile(file.path, file.content, { encoding: 'utf8', mode: 0o600 });
      const nativeEngineFile = file.path === configPath()
        || file.path === join(dirname(configPath()), 'model-catalog.json')
        || file.path === join(dirname(configPath()), 'model-catalog-all.json')
        || file.path === join(dirname(configPath()), 'model-catalog-grok-4.6.json')
        || file.path === join(dirname(configPath()), 'models.json')
        || file.path === join(dirname(configPath()), 'models_cache.json');
      if (nativeEngineFile) await restartNativeCodexEngine();
      return { path: file.path, content: file.content, exists: true, format: file.path.endsWith('.json') ? 'JSON' : 'TOML', restarted: nativeEngineFile };
    },
  };
}

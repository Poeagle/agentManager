import {apiSecret, sealed} from '../api-keys.js';
import {changeApiBindings} from '../api-usage-history.js';
import { directEndpoint, messagesUrl, protocolSelector } from '../model-routing.js';
import { authorizedApiProvider } from '../shared-api.js';
import { routeSecret } from '../api-keys.js';
import {issueModelSecret,bindModelGateway,keyDigest,upstreamSessionHeaders} from '../model-gateway.js';
import {modelAccounts,sharedLoginProviders,loginUsageProviders,loginAccountName} from '../model-accounts.js';
import {apiSourceById,assertKeyUnused,forEngine} from '../api-keys.js';
import { config } from '../../../config.js';
import {deriveAgentSecret} from '../management-store.js';
import {runtimeProviders,canUseApiKey,importedProvider} from '../provider-interop.js';
import {environmentRecord} from '../environment-access.js';
import { getDb } from '../../../db/index.js';
import {
  readAgentManagement,
  sealAgentSecret,
  updateAgentManagement,
  type StoredProvider,
} from '../management-store.js';
import type {
  AgentModelDetectionInput,
  AgentProviderInput,
  AgentProviderState,
} from '../types.js';
import { environmentUserOverride } from '../environment-access.js';
import { readManagedEnvironment, updateManagedEnvironment } from '../environment-store.js';
import {detectedModelMetadata,providerRateFields,providerModelMetadata,saveModelRates} from '../provider-pricing.js';
import {saveModelImageOverrides,saveModelCapabilities} from '../model-capabilities.js';
import type {AgentModelMetadata} from '../types.js';

const ID_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
/** Provider-native model IDs are opaque; brackets are used by some Claude
 * compatible providers to select a context window (for example [1m]). */
const MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+\-[\]]{0,199}$/;
const secretKey = (providerId: string) =>
  `agent_management_claude_provider_secret:${providerId}`;
const secretPurpose = (providerId: string) => `claude-provider:${providerId}`;
export const claudeEnvironmentName = (providerId: string) =>
  `claude-provider:${providerId}`;

/** The UI uses the stable native provider id; storage and authorization use
 * the fully-qualified environment id. */
export function claudeEnvironmentId(environmentId: string): string {
  return environmentId === 'anthropic'
    ? claudeEnvironmentName('anthropic')
    : environmentId;
}

export interface ClaudeProviderRuntime {
  id: string;
  name: string;
  baseUrl: string;
  authToken: string;
  runtimeScope?: string;
  direct?: (model:string) => {baseUrl:string; key:string; headers:Record<string,string>} | undefined;
  bindMessages?: (model:string)=>ReturnType<typeof bindModelGateway>;
  models: string[];
  defaultModel: string | null;
  haikuModel: string | null;
  subagentModel: string | null;
  effort: string | null;
  autoCompactWindow: number | null;
  adaptiveThinking: boolean;
  contextWindow: number | null;
  maxOutputTokens: number | null;
  billingBaseUrl?: string;
  billingFields?: Partial<Pick<StoredProvider['fields'],'modelRateVersions'|'modelCapabilities'|'modelContextOverrides'|'providerRateMultiplier'>>;
}

export type ClaudeModelConfig = Pick<ClaudeProviderRuntime, 'id' | 'models' | 'defaultModel' | 'baseUrl' | 'contextWindow' | 'billingBaseUrl' | 'billingFields'>;

export async function claudeContextWindows(provider: ClaudeModelConfig | null) {
  return (model: string | null) => {
    if (provider?.contextWindow) return provider.contextWindow;
    if (!model) return null;
    return providerModelMetadata(model, provider?.billingBaseUrl ?? provider?.baseUrl, provider?.billingFields).context_window ?? null;
  };
}

// SDK env replaces the whole child environment. Preserve the shell's execution
// context without inheriting unrelated service credentials or model overrides.
const inheritedEnvironmentKeys = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
] as const;

export async function claudeProviderEnvironment(
  provider: ClaudeProviderRuntime | null,
  model?: string,
): Promise<Record<string, string> | undefined> {
  if (!provider) return undefined;
  const selected = model || provider.defaultModel || '';
  const localBridge = provider.id.startsWith('_codex_');
  const windowFor = await claudeContextWindows(provider);
  const contextWindow = windowFor(selected);
  const capabilities = provider.adaptiveThinking
    ? 'adaptive_thinking'
    : undefined;
  const direct = provider.direct?.(selected);
  const environment: Record<string, string> = {
    // Compatible gateways may lose tool_reference results after ToolSearch.
    // Send the tool definitions in the initial request instead.
    ...(provider.id !== 'anthropic' ? { ENABLE_TOOL_SEARCH: 'false' } : {}),
    ANTHROPIC_BASE_URL: direct?.baseUrl ?? provider.baseUrl,
    // The local Messages bridge authenticates the SDK's x-api-key header.
    ANTHROPIC_AUTH_TOKEN: localBridge ? '' : provider.authToken,
    ANTHROPIC_API_KEY: localBridge && !direct ? provider.authToken : '',
    ...(direct && {
      CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR:'3',
      ANTHROPIC_CUSTOM_HEADERS:Object.entries(direct.headers).map(([name,value])=>name+': '+value).join('\n'),
    }),
    ANTHROPIC_MODEL: selected,
    ANTHROPIC_DEFAULT_OPUS_MODEL: selected,
    ANTHROPIC_DEFAULT_SONNET_MODEL: selected,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: provider.haikuModel || selected,
    // Claude Code may spawn Agent/workflow subagents with a separate model
    // selection. Bind those aliases to the exact session model as well, so a
    // Provider cannot silently route an internal turn to an incompatible model.
    CLAUDE_CODE_SUBAGENT_MODEL: provider.subagentModel || selected,
    CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL: selected,
    ...(provider.effort ? { CLAUDE_CODE_EFFORT_LEVEL: provider.effort } : {}),
    ...(provider.autoCompactWindow
      ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(provider.autoCompactWindow) }
      : {}),
    ...(capabilities
      ? {
          ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES: capabilities,
          ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES: capabilities,
          ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES: capabilities,
        }
      : {}),
    ...(contextWindow
      ? { CLAUDE_CODE_MAX_CONTEXT_TOKENS: String(contextWindow) }
      : {}),
    ...(provider.maxOutputTokens
      ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(provider.maxOutputTokens) }
      : {}),
  };
  for (const key of inheritedEnvironmentKeys) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  return environment;
}

function stringField(
  provider: StoredProvider,
  key: string,
  fallback = '',
): string {
  return typeof provider.fields[key] === 'string'
    ? (provider.fields[key] as string)
    : fallback;
}

function claudeProviderOptions(provider: StoredProvider) {
  const models = modelField(provider);
  const model = (value: unknown) =>
    typeof value === 'string' && models.includes(value.trim())
      ? value.trim()
      : null;
  const effort = stringField(provider, 'effort').trim();
  return {
    haikuModel: model(provider.fields.haikuModel),
    subagentModel: model(provider.fields.subagentModel),
    effort: /^(?:low|medium|high|xhigh|max)$/.test(effort) ? effort : null,
    autoCompactWindow: boundedNumber(
      provider.fields.autoCompactWindow,
      '自动压缩窗口',
      1,
      10_000_000,
    ),
  };
}

function modelField(provider: StoredProvider): string[] {
  const value = provider.fields.models;
  return Array.isArray(value)
    ? [
        ...new Set(
          value.filter(
            (model): model is string =>
              typeof model === 'string' && MODEL_RE.test(model.trim()),
          ),
        ),
      ]
    : [];
}

/** Claude Agent SDK uses adaptive thinking for Claude 4.6 and newer. Infer
 * that capability for existing providers, while allowing an explicit
 * Provider-level override for gateways and older models. */
export function modelSupportsAdaptiveThinking(model: string): boolean {
  const id = model.trim().toLowerCase();
  return (
    /^claude-opus-(?:4-(?:6|7|8)|5(?:-5)?)(?:[.@-]|$)/.test(id) ||
    /^claude-sonnet-(?:4-6|5(?:-5)?)(?:[.@-]|$)/.test(id) ||
    /^claude-haiku-5-5(?:[.@-]|$)/.test(id) ||
    /^claude-(?:fable|mythos)-5(?:-(?:1|2))?(?:[.@-]|$)/.test(id)
  );
}

function adaptiveThinkingField(
  provider: StoredProvider,
  models: string[],
): boolean {
  const configured = provider.fields.adaptiveThinking;
  if (typeof configured === 'boolean') return configured;
  if (configured === 'true' || configured === 'false')
    return configured === 'true';
  return models.some(modelSupportsAdaptiveThinking);
}

// An exact API binding does not need catalogs for unrelated subscription engines.
function subscriptionProviders(){
  return sharedLoginProviders().map(provider=>({...provider,id:'_codex_'+provider.id}));
}
function configuredProvider(id: string) {
  if (id.startsWith('_codex__key_')) {
    const source = apiSourceById(id.slice(7));
    return source && forEngine({ ...source, id }, 'claude');
  }
  if (id.startsWith('_codex__sub_')) return subscriptionProviders().find(provider => provider.id === id);
  if (id.startsWith('_codex_')) return importedProvider('claude',id.slice(7));
  const local = apiSourceById(id, 'claude');
  return local && forEngine(local, 'claude');
}

function configuredProviders(): StoredProvider[] {
  return [...runtimeProviders('claude'), ...subscriptionProviders()];
}

/** Native Anthropic uses the same encrypted provider store after migration. */
function nativeProviderState(): AgentProviderState {
  const stored=readAgentManagement('claude').providers.find(provider=>provider.id==='anthropic');
  if(stored)return claudeProviderState(stored);
  const env = readManagedEnvironment();
  const models = [
    ...new Set(
      [
        env.ANTHROPIC_MODEL,
        env.ANTHROPIC_DEFAULT_OPUS_MODEL,
        env.ANTHROPIC_DEFAULT_SONNET_MODEL,
        env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
      ].filter((model): model is string => typeof model === 'string' && !!model.trim()),
    ),
  ];
  const configured = !!env.ANTHROPIC_AUTH_TOKEN || !!env.ANTHROPIC_API_KEY;
  const adaptiveThinking = models.some(modelSupportsAdaptiveThinking);
  const baseUrl = env.ANTHROPIC_BASE_URL || '';
  return {
    id: 'anthropic',
    name: 'Anthropic',
    kind: 'official',
    enabled: true,
    managed: true,
    status: configured && baseUrl ? 'ready' : 'warning',
    statusText: configured && baseUrl ? '原生配置可切换' : configured ? '缺少 API 地址' : '缺少 API Key',
    authentication: {
      status: configured ? 'authenticated' : 'missing',
      method: 'ANTHROPIC_AUTH_TOKEN（原生配置）',
      ...(baseUrl ? {mode:'api' as const} : {}),
    },
    models,
    defaultModel: env.ANTHROPIC_MODEL || null,
    fields: [
      { key: 'baseUrl', label: 'API 地址', type: 'text', value: baseUrl, required: true, description: '此 Provider 的 Anthropic 兼容网关根地址。' },
      { key: 'envKey', label: 'API Key', type: 'password', value: '', configured, required: true, description: '保存后写回此 Provider 的配置；密钥不会回显。' },
      { key: 'models', label: '模型', type: 'string-list', value: models, required: true, description: '此 Provider 可用模型。' },
      ...providerRateFields(baseUrl),
      { key: 'defaultModel', label: '默认模型', type: 'text', value: env.ANTHROPIC_MODEL || models[0] || '', description: '新建会话默认模型。' },
      { key: 'haikuModel', label: 'Haiku 模型', type: 'text', value: env.ANTHROPIC_DEFAULT_HAIKU_MODEL || '', description: 'Claude Code 内部轻量请求使用此模型。' },
      { key: 'subagentModel', label: '子 Agent 模型', type: 'text', value: env.CLAUDE_CODE_SUBAGENT_MODEL || '', description: 'Claude Code 子 Agent 使用此模型。' },
      { key: 'effort', label: 'Effort 等级', type: 'text', value: env.CLAUDE_CODE_EFFORT_LEVEL || '', description: '通过 CLAUDE_CODE_EFFORT_LEVEL 传给 Claude Code。' },
      { key: 'autoCompactWindow', label: '自动压缩窗口', type: 'text', value: env.CLAUDE_CODE_AUTO_COMPACT_WINDOW || '', description: '通过 CLAUDE_CODE_AUTO_COMPACT_WINDOW 传给 Claude Code。' },
      { key: 'adaptiveThinking', label: '自适应思考', type: 'toggle', value: adaptiveThinking, description: 'Claude 4.6 及更新模型应开启；旧模型或网关不支持时关闭。' },
      { key: 'contextWindow', label: '上下文窗口', type: 'text', value: env.CLAUDE_CODE_MAX_CONTEXT_TOKENS || '', placeholder: '可选，例如 200000' },
      { key: 'maxOutputTokens', label: '最大输出 Token', type: 'text', value: env.CLAUDE_CODE_MAX_OUTPUT_TOKENS || '', placeholder: '可选' },
    ],
    configFiles: [],
  };
}

function providerOrThrow(providerId: string): StoredProvider {
  const provider = readAgentManagement('claude').providers.find((item) => item.id === providerId);
  if (!provider)
    throw Object.assign(Error('Claude Provider 不存在'), {
      statusCode: 404,
    });
  return provider;
}

export function claudeProviderApiKey(providerId: string): string {
  return apiSecret('claude',providerId);
}

export function nativeClaudeProviderState(): AgentProviderState {
  return nativeProviderState();
}

export function nativeClaudeProviderApiKey(): string {
  return claudeProviderApiKey('anthropic')
    || readManagedEnvironment().ANTHROPIC_AUTH_TOKEN
    || readManagedEnvironment().ANTHROPIC_API_KEY
    || '';
}

/** Materialize an unmigrated native environment without changing it. This lets
 * old sessions and every new native session use the same resolved provider. */
export function ensureNativeClaudeProvider(): void {
  if(readAgentManagement('claude').providers.some(provider=>provider.id==='anthropic'))return;
  const env=readManagedEnvironment();
  const models=[...new Set([
    env.ANTHROPIC_MODEL,
    env.ANTHROPIC_DEFAULT_OPUS_MODEL,
    env.ANTHROPIC_DEFAULT_SONNET_MODEL,
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL,
  ].filter((model):model is string=>typeof model==='string'&&!!model.trim()))];
  const baseUrl=env.ANTHROPIC_BASE_URL;
  const apiKey=env.ANTHROPIC_AUTH_TOKEN||env.ANTHROPIC_API_KEY;
  if(!baseUrl||!models.length||!apiKey)return;
  const fields=validateFields({
    baseUrl,
    models,
    defaultModel:env.ANTHROPIC_MODEL||models[0],
    adaptiveThinking:models.some(modelSupportsAdaptiveThinking),
  });
  updateAgentManagement('claude',current=>({
    ...current,
    providers:[...current.providers.filter(provider=>provider.id!=='anthropic'),{id:'anthropic',name:'Anthropic',kind:'official',enabled:true,fields}],
  }));
  saveProviderApiKey('anthropic',apiKey);
}

export function updateNativeClaudeProvider(input: AgentProviderInput): void {
  const patch = input.fields;
  if (patch && Object.keys(patch).every(key => key === 'defaultModel' || key === 'providerRateMultiplier')) {
    ensureNativeClaudeProvider();
    if (configuredProviders().some(provider => provider.id === 'anthropic')) {
      updateClaudeProvider('anthropic', input);
      return;
    }
  }
  const env = readManagedEnvironment();
  const models = Array.isArray(input.fields?.models)
    ? (input.fields!.models as unknown[]).filter(
        (model): model is string =>
          typeof model === 'string' && MODEL_RE.test(model.trim()),
      )
    : nativeProviderState().models;
  const baseUrl =
    typeof input.fields?.baseUrl === 'string'
      ? validEndpoint(input.fields.baseUrl)
      : env.ANTHROPIC_BASE_URL || '';
  const defaultModel =
    typeof input.fields?.defaultModel === 'string'
      ? input.fields.defaultModel.trim()
      : !input.fields?.models && env.ANTHROPIC_MODEL && models.includes(env.ANTHROPIC_MODEL)
        ? env.ANTHROPIC_MODEL
        : models[0] || '';
  if (!baseUrl) throw Object.assign(Error('请填写 API 地址'), { statusCode: 400 });
  if (!models.length) throw Object.assign(Error('至少选择一个 Claude 模型'), { statusCode: 400 });
  if (defaultModel && !models.includes(defaultModel))
    throw Object.assign(Error('默认模型必须来自已选模型'), { statusCode: 400 });
  const contextWindow =
    typeof input.fields?.contextWindow === 'string'
      ? input.fields.contextWindow.trim()
      : env.CLAUDE_CODE_MAX_CONTEXT_TOKENS || '';
  const maxOutputTokens =
    typeof input.fields?.maxOutputTokens === 'string'
      ? input.fields.maxOutputTokens.trim()
      : env.CLAUDE_CODE_MAX_OUTPUT_TOKENS || '';
  const adaptiveThinking =
    typeof input.fields?.adaptiveThinking === 'boolean'
      ? input.fields.adaptiveThinking
      : models.some(modelSupportsAdaptiveThinking);
  const optionalFields = Object.fromEntries(
    [
      ['haikuModel', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'],
      ['subagentModel', 'CLAUDE_CODE_SUBAGENT_MODEL'],
      ['effort', 'CLAUDE_CODE_EFFORT_LEVEL'],
      ['autoCompactWindow', 'CLAUDE_CODE_AUTO_COMPACT_WINDOW'],
    ].map(([key, envKey]) => [
      key,
      typeof input.fields?.[key] === 'string'
        ? input.fields[key]
        : env[envKey] || '',
    ]),
  );
  boundedNumber(contextWindow, '上下文窗口', 1, 10_000_000);
  boundedNumber(maxOutputTokens, '最大输出 Token', 1, 10_000_000);
  updateAgentManagement('claude',(current)=>({
    ...current,
    providers:[
      ...current.providers.filter(provider=>provider.id!=='anthropic'),
      {
        id:'anthropic',name:'Anthropic',kind:'official',enabled:true,
        fields:validateFields({baseUrl,models,defaultModel,adaptiveThinking,contextWindow,maxOutputTokens,...optionalFields,
          ...(input.fields?.modelImageOverrides!==undefined?{modelImageOverrides:input.fields.modelImageOverrides}:{}),
          ...(input.fields?.modelCapabilities!==undefined?{modelCapabilities:input.fields.modelCapabilities}:{}),
          ...(input.fields?.modelRateMultipliers!==undefined?{modelRateMultipliers:input.fields.modelRateMultipliers}:{}),
          ...(input.fields?.providerRateMultiplier!==undefined?{providerRateMultiplier:input.fields.providerRateMultiplier}:{})},
          current.providers.find(provider=>provider.id==='anthropic')),
      },
    ],
  }));
  saveProviderApiKey('anthropic',input.apiKey);
}

function saveProviderApiKey(providerId: string, apiKey?: string): void {
  if (apiKey === undefined) return;
  const sealed = apiKey.trim()
    ? sealAgentSecret(apiKey.trim(), secretPurpose(providerId))
    : '';
  getDb()
    .prepare(
      'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    )
    .run(secretKey(providerId), sealed);
}

function deleteProviderSecret(providerId: string): void {
  getDb().prepare('DELETE FROM settings WHERE key=?').run(secretKey(providerId));
}

function validEndpoint(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw Object.assign(Error('Provider 地址无效'), { statusCode: 400 });
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password
  )
    throw Object.assign(Error('Provider 地址必须是 HTTP(S) URL，且不能包含凭据'), {
      statusCode: 400,
    });
  url.hash = '';
  return url.toString().replace(/\/+$/, '');
}

function boundedNumber(
  value: string | boolean | string[] | null | undefined,
  label: string,
  minimum: number,
  maximum: number,
): number | null {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < minimum || number > maximum)
    throw Object.assign(Error(`${label}必须在 ${minimum}–${maximum} 之间`), {
      statusCode: 400,
    });
  return number;
}

function validateFields(
  fields: AgentProviderInput['fields'],
  current?: StoredProvider,
): StoredProvider['fields'] {
  const next = { ...(current?.fields || {}), ...(fields || {}) };
  if (fields?.baseUrl !== undefined || !current) {
    if (typeof fields?.baseUrl !== 'string')
      throw Object.assign(Error('请填写 Provider 地址'), { statusCode: 400 });
    next.baseUrl = validEndpoint(fields.baseUrl);
  }
  if (fields?.models !== undefined) {
    if (
      !Array.isArray(fields.models) ||
      !fields.models.length ||
      fields.models.length > 256
    )
      throw Object.assign(Error('至少选择一个 Claude 模型'), {
        statusCode: 400,
      });
    next.models = [
      ...new Set(
        fields.models.map((model) => {
          if (typeof model !== 'string' || !MODEL_RE.test(model.trim()))
            throw Object.assign(Error('模型 ID 无效'), { statusCode: 400 });
          return model.trim();
        }),
      ),
    ];
  }
  if (fields?.defaultModel !== undefined) {
    const model =
      typeof fields.defaultModel === 'string' ? fields.defaultModel.trim() : '';
    if (
      model &&
      !((next.models as string[] | undefined) || []).includes(model)
    )
      throw Object.assign(Error('默认模型必须来自已选模型'), {
        statusCode: 400,
      });
    next.defaultModel = model;
  }
  for (const [key, label] of [
    ['haikuModel', 'Haiku 模型'],
    ['subagentModel', '子 Agent 模型'],
  ] as const) {
    if (fields?.[key] === undefined) continue;
    const model = typeof fields[key] === 'string' ? fields[key].trim() : '';
    if (model && !MODEL_RE.test(model))
      throw Object.assign(Error(`${label} ID 无效`), { statusCode: 400 });
    next[key] = model;
  }
  if (fields?.effort !== undefined) {
    const effort = typeof fields.effort === 'string' ? fields.effort.trim() : '';
    if (effort && !/^(?:low|medium|high|xhigh|max)$/.test(effort))
      throw Object.assign(Error('Effort 等级无效'), { statusCode: 400 });
    next.effort = effort;
  }
  if (fields?.adaptiveThinking !== undefined) {
    if (typeof fields.adaptiveThinking !== 'boolean')
      throw Object.assign(Error('自适应思考配置无效'), { statusCode: 400 });
    next.adaptiveThinking = fields.adaptiveThinking;
  }
  for (const [key, label] of [
    ['contextWindow', '上下文窗口'],
    ['maxOutputTokens', '最大输出 Token'],
    ['autoCompactWindow', '自动压缩窗口'],
  ] as const) {
    if (fields?.[key] !== undefined) {
      boundedNumber(fields[key], label, 1, 10_000_000);
      next[key] = fields[key] as string;
    }
  }
  saveModelCapabilities(next,current?.fields,fields?.modelCapabilities);
  saveModelCapabilities(next,current?.fields,fields?.modelContextOverrides,undefined,'modelContextOverrides');
  saveModelImageOverrides(next,current?.fields,fields?.modelImageOverrides);
  saveModelRates(next,current?.fields);
  return next;
}

export function enabledClaudeProviders(options: { includeSharedCodex?: boolean } = {}): AgentProviderState[] {
  ensureNativeClaudeProvider();
  const stored=readAgentManagement('claude').providers;
  return [stored.some(provider=>provider.id==='anthropic')?claudeProviderState(stored.find(provider=>provider.id==='anthropic')!):nativeProviderState(), ...stored
    .filter(provider=>provider.id!=='anthropic')
    .filter((provider) => provider.enabled)
    .map((provider) => claudeProviderState(provider)), ...(options.includeSharedCodex ? configuredProviders()
      .filter(provider=>provider.id.startsWith('_codex_')&&provider.enabled)
      .map(provider=>claudeProviderState(provider)) : [])];
}

export function claudeProviderState(
  provider: StoredProvider,
  options: { resolveSecret?: boolean } = {},
): AgentProviderState {
  const models = modelField(provider);
  const configured = !!(
    options.resolveSecret
      ? claudeProviderApiKey(provider.id)
      : sealed('claude',provider.id)
  );
  const address = stringField(provider, 'baseUrl');
  return {
    id: provider.id,
    name: provider.name,
    kind: provider.kind || 'anthropic-compatible',
    enabled: provider.enabled,
    managed: true,
    status: provider.enabled && configured && address ? 'ready' : provider.enabled ? 'warning' : 'unavailable',
    statusText: !provider.enabled
      ? '已停用'
      : !configured
        ? '缺少 API Key'
        : !address
          ? '缺少 API 地址'
          : '可安全注入独立 SDK 会话',
    authentication: {
      status: configured ? 'authenticated' : 'missing',
      method: 'ANTHROPIC_AUTH_TOKEN（加密存储）',
      mode: 'api',
    },
    models,
    defaultModel:
      stringField(provider, 'defaultModel') || models[0] || null,
    providerOptions: {
      haikuModel: stringField(provider, 'haikuModel') || null,
      subagentModel: stringField(provider, 'subagentModel') || null,
      effort: stringField(provider, 'effort') || null,
      autoCompactWindow:
        stringField(provider, 'autoCompactWindow') || null,
    },
    fields: [
      {
        key: 'baseUrl',
        label: 'API 地址',
        type: 'text',
        value: address,
        required: true,
        description: 'Claude Code 请求使用的 Anthropic 兼容网关地址。',
      },
      {
        key: 'envKey',
        label: 'API Key',
        type: 'password',
        value: '',
        configured,
        required: true,
        description: '加密保存，仅注入绑定此 Provider 的 SDK 会话。',
      },
      {
        key: 'models',
        label: '模型',
        type: 'string-list',
        value: models,
        required: true,
        description: '可通过网关使用、并会在会话模型选择中出现的模型 ID。',
      },
      {
        key: 'defaultModel',
        label: '默认模型',
        type: 'text',
        value: stringField(provider, 'defaultModel') || models[0] || '',
        description: '新建会话默认使用的模型。',
      },
      ...providerRateFields(address,provider.fields),
      {
        key: 'haikuModel',
        label: 'Haiku 模型',
        type: 'text',
        value: stringField(provider, 'haikuModel'),
        description: '可选。Claude Code 的内部轻量请求使用此模型；留空沿用默认模型。',
      },
      {
        key: 'subagentModel',
        label: '子 Agent 模型',
        type: 'text',
        value: stringField(provider, 'subagentModel'),
        description: '可选。Claude Code 的子 Agent 使用此模型；留空沿用默认模型。',
      },
      {
        key: 'effort',
        label: 'Effort 等级',
        type: 'text',
        value: stringField(provider, 'effort'),
        placeholder: '可选，例如 max',
        description: '可选。通过 CLAUDE_CODE_EFFORT_LEVEL 传给此 Provider。',
      },
      {
        key: 'autoCompactWindow',
        label: '自动压缩窗口',
        type: 'text',
        value: stringField(provider, 'autoCompactWindow'),
        placeholder: '可选，例如 786432',
        description: '可选。通过 CLAUDE_CODE_AUTO_COMPACT_WINDOW 传给此 Provider。',
      },
      {
        key: 'adaptiveThinking',
        label: '自适应思考',
        type: 'toggle',
        value: adaptiveThinkingField(provider, models),
        description:
          '控制此 Provider 的模型是否使用 adaptive thinking。Claude 4.6 及更新模型应开启，避免固定思考预算被上游拒绝。',
      },
      {
        key: 'contextWindow',
        label: '上下文窗口',
        type: 'text',
        value: stringField(provider, 'contextWindow'),
        placeholder: '可选，例如 200000',
        description: '可选。通过 CLAUDE_CODE_MAX_CONTEXT_TOKENS 传给该 Provider 的会话。',
      },
      {
        key: 'maxOutputTokens',
        label: '最大输出 Token',
        type: 'text',
        value: stringField(provider, 'maxOutputTokens'),
        placeholder: '可选',
        description: '可选。通过 CLAUDE_CODE_MAX_OUTPUT_TOKENS 传给该 Provider 的会话。',
      },
    ],
    configFiles: [],
  };
}

function validateNewClaudeProvider(input: AgentProviderInput) {
  const id = input.id?.trim() || '';
  if (!ID_RE.test(id))
    throw Object.assign(Error('Provider ID 无效'), { statusCode: 400 });
  if (id === 'anthropic' || id === 'native')
    throw Object.assign(Error('Provider ID 与保留环境冲突'), { statusCode: 400 });
  const current = readAgentManagement('claude');
  if (current.providers.some((provider) => provider.id === id))
    throw Object.assign(Error('Provider 已存在'), { statusCode: 409 });
  const fields = validateFields(input.fields);
  if (!input.apiKey?.trim())
    throw Object.assign(Error('请填写 API Key'), { statusCode: 400 });
  return { id, fields };
}

export function createClaudeProvider(
  input: AgentProviderInput,
): void {
  const { id, fields } = validateNewClaudeProvider(input);
  updateAgentManagement('claude', (value) => ({
    ...value,
    providers: [
      ...value.providers,
      {
        id,
        name: input.name?.trim() || id,
        kind: input.kind?.trim() || 'anthropic-compatible',
        enabled: input.enabled !== false,
        fields,
      },
    ],
  }));
  try {
    saveProviderApiKey(id, input.apiKey);
  } catch (error) {
    updateAgentManagement('claude', (value) => ({
      ...value,
      providers: value.providers.filter((provider) => provider.id !== id),
    }));
    throw error;
  }
}

/** Save only after the selected models successfully serve the Claude Messages
 * protocol. A model-list entry alone does not make a gateway usable by Claude
 * Code. Failed checks never create a provider or persist its secret. */
export async function verifyAndCreateClaudeProvider(
  input: AgentProviderInput,
): Promise<void> {
  const { id, fields } = validateNewClaudeProvider(input);
  if (!Array.isArray(fields.models) || !fields.models.length)
    throw Object.assign(Error('至少选择一个 Claude 模型'), { statusCode: 400 });
  const runtime: ClaudeProviderRuntime = {
    id,
    name: input.name?.trim() || id,
    baseUrl: String(fields.baseUrl),
    authToken: String(input.apiKey).trim(),
    models: fields.models,
    defaultModel:
      typeof fields.defaultModel === 'string' ? fields.defaultModel : null,
    haikuModel:
      typeof fields.haikuModel === 'string' ? fields.haikuModel : null,
    subagentModel:
      typeof fields.subagentModel === 'string' ? fields.subagentModel : null,
    effort: typeof fields.effort === 'string' ? fields.effort : null,
    autoCompactWindow:
      typeof fields.autoCompactWindow === 'string'
        ? Number(fields.autoCompactWindow)
        : null,
    adaptiveThinking: false,
    contextWindow: null,
    maxOutputTokens: null,
  };
  // Check every explicitly selected model, but stop after the provider
  // conclusively rejects the Messages protocol so later attempts cannot turn
  // one rejection into repeated upstream calls.
  let preflightFailure: unknown;
  for (const model of runtime.models) {
    try {
      await verifyClaudeProviderModel(runtime, model);
    } catch (error) {
      if ((error as { code?: string })?.code === 'model_protocol_unavailable')
        throw error;
      preflightFailure ??= error;
    }
  }
  if (preflightFailure) throw preflightFailure;
  createClaudeProvider(input);
}

export function updateClaudeProvider(
  providerId: string,
  input: AgentProviderInput,
): void {
  const current = providerOrThrow(providerId);
  const fields = validateFields(input.fields, current);
  if (
    typeof fields.baseUrl !== 'string' ||
    !Array.isArray(fields.models)
  )
    throw Object.assign(Error('Provider 配置不完整'), { statusCode: 400 });
  changeApiBindings(() => {
    updateAgentManagement('claude', (value) => ({
      ...value,
      providers: value.providers.map((provider) =>
        provider.id === providerId
          ? {
              ...provider,
              name: input.name?.trim() || provider.name,
              kind: input.kind?.trim() || provider.kind,
              enabled: input.enabled ?? provider.enabled,
              fields: {...fields,...input.apiKey?.trim()?{envKey:'ANTHROPIC_AUTH_TOKEN'}:{}},
            }
          : provider,
      ),
    }));
    saveProviderApiKey(providerId, input.apiKey);
  });
}

export function deleteClaudeProvider(providerId: string): void {
  assertKeyUnused('_claude_'+providerId);
  providerOrThrow(providerId);
  const active = getDb()
    .prepare(
      "SELECT 1 FROM sessions WHERE agent_environment_id=? AND status IN ('running','detached') LIMIT 1",
    )
    .get(`claude-provider:${providerId}`);
  if (active)
    throw Object.assign(Error('仍有运行中的 Claude 会话绑定此 Provider'), {
      statusCode: 409,
    });
  changeApiBindings(() => {
    updateAgentManagement('claude', (value) => ({
      ...value,
      providers: value.providers.filter((provider) => provider.id !== providerId),
    }));
    deleteProviderSecret(providerId);
  });
}

export function toggleClaudeProvider(
  providerId: string,
  enabled: boolean,
): void {
  providerOrThrow(providerId);
  updateAgentManagement('claude', (value) => ({
    ...value,
    providers: value.providers.map((provider) =>
      provider.id === providerId ? { ...provider, enabled } : provider,
    ),
  }));
}

export function claudeProviderIdForSession(
  session: { agent_environment_id?: string | null },
): string | null {
  const id = session.agent_environment_id || '';
  if(id==='claude-provider:anthropic')return 'anthropic';
  return id.startsWith('claude-provider:') ? id.slice(16) : null;
}

export function claudeSessionAccountLabel(session: { agent_environment_id?: string | null }): string | undefined {
  const id = claudeProviderIdForSession({ agent_environment_id: claudeEnvironmentId(session.agent_environment_id ?? '') });
  if (id?.startsWith('_codex__sub_')) return loginAccountName(modelAccounts.bindingFor(claudeKeyRoute(id)));
  return id ? configuredProvider(id)?.name : undefined;
}

export function claudeKeyRoute(provider: string) {
  return provider.startsWith('_codex_') ? provider.slice(7) : '_claude_' + provider;
}

export function visibleClaudeEnvironments(userId: string) {
  const shared = configuredProviders().filter(p => p.id.startsWith('_codex_')).map(p => ({
    ...p, models:modelField(p), status: 'ready', authentication: { status: 'authenticated' },
  }));
  return [...enabledClaudeProviders(), ...shared].flatMap(provider => {
    const id = claudeEnvironmentName(provider.id);
    if (provider.id === 'anthropic' && provider.status !== 'ready') return [];
    if (!provider.enabled || !claudeProviderAccess(provider.id, userId)) return [];
    const native = provider.id === 'anthropic';
    return [{id, name:native ? 'Anthropic 原生' : provider.name,
      ...(provider.upstreamName?{upstream_name:provider.upstreamName}:{}),
      ...(provider.keyName?{key_name:provider.keyName}:{}),
      kind:native ? 'native' : 'provider', enabled:true, provider:provider.id,launch_models:provider.models,
      auth_mode:provider.id.startsWith('_codex__sub_') ? 'account' : provider.authentication.status === 'authenticated' ? 'api' : null,
      can_control:provider.id.startsWith('_codex_') ? false : canControlClaudeEnvironment(id,userId)}];
  });
}

export function claudeProviderAccess(providerId: string, userId: string): boolean {
  if (providerId.startsWith('_codex_')) {
    const sourceId = providerId.slice('_codex_'.length);
    if(sourceId.startsWith('_sub_'))return !!modelAccounts.authorizedChoice?.(userId,modelAccounts.bindingFor(sourceId));
    return canUseApiKey(sourceId, userId);
  }
  return hasClaudeAccess(claudeEnvironmentName(providerId), userId);
}

export function claudeUsageEngines(userId: string) {
  const providers = runtimeProviders('claude');
  const native = providers.find(provider => provider.id === 'anthropic');
  const engines = [native ?? {id:'anthropic', name:'Anthropic 原生', enabled:true},
    ...providers.filter(provider => provider.id !== 'anthropic')];
  const visible = engines.flatMap(provider => {
    const id = claudeEnvironmentName(provider.id);
    if (!provider.enabled || !hasClaudeAccess(id, userId)) return [];
    return [{id, name:provider.name, enabled:provider.id !== 'anthropic' || !!native,
      aliases:provider.id === 'anthropic' ? ['native','anthropic'] : []}];
  });
  return visible.concat(loginUsageProviders(userId).map(({id,name}) => ({
    id:claudeEnvironmentName('_codex_'+id), name, enabled:true, aliases:[],
  })));
}

function hasClaudeAccess(environmentId: string, userId: string) {
  if (environmentId.startsWith('claude-provider:_codex_')) {
    const id = environmentId.slice('claude-provider:_codex_'.length);
    if(id.startsWith('_sub_'))return !!modelAccounts.authorizedChoice?.(userId,modelAccounts.bindingFor(id));
    const source = id === 'native' ? id : `provider:${id}`;
    return environmentRecord(source)?.enabled !== 0 && canUseApiKey(id, userId);
  }
  const user = getDb().prepare('SELECT role FROM users WHERE id=? AND disabled=0').get(userId) as {role:string}|undefined;
  return !!user && (user.role === 'admin' || environmentUserOverride(environmentId, userId) !== false);
}

export function canUseClaudeEnvironment(
  environmentId: string,
  userId: string,
): boolean {
  environmentId = claudeEnvironmentId(environmentId);
  if (!environmentId) return hasClaudeAccess(claudeEnvironmentName('anthropic'), userId);
  const native = environmentId === claudeEnvironmentName('anthropic');
  if (native) ensureNativeClaudeProvider();
  const providerId = environmentId.startsWith('claude-provider:')
    ? environmentId.slice(16)
    : '';
  // canUseApiKey already checks existence, enabled state and both source grants.
  if (providerId.startsWith('_codex__key_') || providerId.startsWith('_codex__sub_')) return claudeProviderAccess(providerId, userId);
  const provider = configuredProvider(providerId);
  if (!provider) throw Object.assign(Error('原生 Anthropic 配置尚未就绪，请检查 API 地址和认证密钥'), {
    statusCode: 409,
  });
  if (!provider.enabled) return false;
  if (providerId.startsWith('_codex_')) return claudeProviderAccess(providerId, userId);
  return hasClaudeAccess(environmentId, userId);
}

export function canControlClaudeEnvironment(
  environmentId: string,
  userId: string,
): boolean {
  environmentId = claudeEnvironmentId(environmentId);
  if (environmentId.startsWith('claude-provider:_codex_')) return false;
  if (!canUseClaudeEnvironment(environmentId, userId)) return false;
  const user = getDb().prepare('SELECT role FROM users WHERE id=? AND disabled=0').get(userId) as {role:string}|undefined;
  if (user?.role==='admin') return true;
  const override = environmentUserOverride(environmentId || claudeEnvironmentName('anthropic'), userId, 'control');
  return override ?? !environmentId;
}

export function claudeRuntimeProvider(
  session: import('../types.js').AgentSession,
  environmentAccess?: (environmentId: string) => boolean,
  options: { materializeNative?: boolean } = { materializeNative: true },
): ClaudeProviderRuntime | null {
  const providerId = claudeProviderIdForSession(session);
  if (options.materializeNative !== false && !providerId?.startsWith('_codex_')) ensureNativeClaudeProvider();
  if (!providerId) return null;
  // The session callback accepts Claude IDs. canUseClaudeEnvironment resolves
  // shared aliases against the source Codex grant within that check.
  if (environmentAccess && !environmentAccess(claudeEnvironmentName(providerId)))
    throw Object.assign(Error('无权使用该 Claude Provider，或环境已停用'), { statusCode: 403 });
  const provider = configuredProvider(providerId);
  if (!provider?.enabled)
    throw Object.assign(Error('Claude Provider 不存在或已停用'), {
      statusCode: 409,
    });
  const shared = providerId.startsWith('_codex_');
  // Diagnostics have no session. Only launches that use the Messages bridge
  // bind a short-lived handle for the internal Key.
  const account = shared && session.created_by_user_id && session.id
    ? modelAccounts.account(session.created_by_user_id,'provider:'+providerId.slice(7))
    : undefined;
  const accountId = account?.kind === 'API' ? modelAccounts.gatewayAliases().get(account.id) ?? account.id : account?.id;
  const authToken = accountId ? issueModelSecret(accountId) : (shared ? deriveAgentSecret(`claude-messages-bridge:${providerId}`) : providerId==='anthropic'
    ? nativeClaudeProviderApiKey()
    : claudeProviderApiKey(providerId));
  const baseUrl = shared ? `http://127.0.0.1:${config.port}/api/claude-providers/${encodeURIComponent(providerId)}` : stringField(provider, 'baseUrl');
  if (!authToken || !baseUrl)
    throw Object.assign(Error('Claude Provider 缺少 API 地址或密钥'), {
      statusCode: 409,
    });
  const models = modelField(provider);
  const requested = stringField(provider, 'defaultModel');
  const providerOptions = claudeProviderOptions(provider);
  // CLI 2.1 supports a one-shot key descriptor. Keep mixed auxiliary models,
  // subscriptions and nonstandard Messages URLs on their existing scoped bridge.
  const direct: ClaudeProviderRuntime['direct'] = model => {
    if (!['linux', 'darwin'].includes(process.platform) || account?.kind !== 'API' || !session.id || !session.created_by_user_id) return;
    const id = providerId.slice(7);
    const source = authorizedApiProvider(session.created_by_user_id, 'provider:'+id, model, account.id);
    if (!source || (environmentAccess && !environmentAccess(claudeEnvironmentName(providerId))))
      throw Error('Claude Provider 或模型授权已失效');
    if (typeof source.fields.baseUrl !== 'string' ||
        protocolSelector(source.fields,'messages')(model) !== 'anthropic_messages' ||
        [providerOptions.haikuModel,providerOptions.subagentModel].some(item=>item && item!==model)) return;
    const url = messagesUrl(source.fields.baseUrl);
    if (!directEndpoint(url) || !url.pathname.endsWith('/v1/messages')) return;
    const key = routeSecret(id);
    if (!key) throw Error('Claude Provider 缺少凭据');
    const native = session.native_session_id ?? session.claude_session_id;
    const affinity = keyDigest(JSON.stringify(['claude',account.id,session.created_by_user_id,session.id,native,model]));
    return {baseUrl:url.href.slice(0,-'/v1/messages'.length),key,headers:upstreamSessionHeaders(affinity)};
  };
  return {
    id: provider.id,
    name: provider.name,
    baseUrl,
    authToken,
    ...(accountId && account ? {
      direct,
      runtimeScope: JSON.stringify([session.id, session.created_by_user_id, session.project_id, account.id]),
      bindMessages:(model:string)=>bindModelGateway(accountId,'messages',{...session,agent_id:'claude'},model,undefined,account.id)} : {}),
    ...(shared ? {billingBaseUrl: stringField(provider, 'baseUrl')} : {}),
    billingFields: {
      modelRateVersions: provider.fields.modelRateVersions ?? null,
      modelContextOverrides: provider.fields.modelContextOverrides, modelCapabilities: provider.fields.modelCapabilities,
      providerRateMultiplier: provider.fields.providerRateMultiplier,
    },
    models,
    defaultModel: models.includes(requested) ? requested : models[0] || null,
    ...providerOptions,
    adaptiveThinking: adaptiveThinkingField(provider, models),
    contextWindow: boundedNumber(
      provider.fields.contextWindow,
      '上下文窗口',
      1,
      10_000_000,
    ),
    maxOutputTokens: boundedNumber(
      provider.fields.maxOutputTokens,
      '最大输出 Token',
      1,
      10_000_000,
    ),
  };
}

export function claudeNativeRuntimeProvider(
  environmentAccess?: (environmentId: string) => boolean,
): ClaudeProviderRuntime | null {
  ensureNativeClaudeProvider();
  const stored=readAgentManagement('claude').providers.find(provider=>provider.id==='anthropic');
  if(stored)return claudeRuntimeProvider({agent_environment_id:'claude-provider:anthropic'},environmentAccess);
  return null;
}

export function claudeProviderForEnvironment(
  environmentId: string,
): ClaudeProviderRuntime | null {
  if (environmentId === 'anthropic') return null;
  if (!environmentId.startsWith('claude-provider:'))
    throw Object.assign(Error('不是 Claude Provider 环境'), {
      statusCode: 400,
    });
  return claudeRuntimeProvider({ agent_environment_id: environmentId });
}

export function pendingClaudeSubscription(session: import('../types.js').AgentSession, access?: (id:string)=>boolean) {
  const id=claudeProviderIdForSession(session);
  if (!id?.startsWith('_codex__sub_') || !session.created_by_user_id || configuredProvider(id)) return;
  if (access && !access(claudeEnvironmentName(id))) return;
  const source=modelAccounts.authorizedChoice?.(session.created_by_user_id,modelAccounts.bindingFor(id.slice(7)));
  if (source) return id;
}

/** Read the selected provider without migrating native environment state. */
export function readClaudeRuntimeProvider(
  session: { agent_environment_id?: string | null },
  environmentAccess?: (environmentId: string) => boolean,
): ClaudeProviderRuntime | null {
  return claudeRuntimeProvider(session, environmentAccess, {
    materializeNative: false,
  });
}

/** Read the bound provider without materializing credentials for status routes. */
export function claudeProviderChoiceForEnvironment(
  environmentId: string,
): ClaudeModelConfig & {
  id: string;
  name: string;
  haikuModel: string | null;
  subagentModel: string | null;
  effort: string | null;
  autoCompactWindow: number | null;
  adaptiveThinking: boolean;
} | null {
  if (environmentId === 'anthropic') return null;
  const providerId = environmentId.startsWith('claude-provider:')
    ? environmentId.slice(16)
    : '';
  const provider = configuredProvider(providerId);
  if (!provider)
    throw Object.assign(Error('Claude Provider 不存在或已停用'), {
      statusCode: 404,
    });
  const models = modelField(provider);
  const requested = stringField(provider, 'defaultModel');
  const providerOptions = claudeProviderOptions(provider);
  return {
    id: provider.id,
    name: provider.name,
    baseUrl: stringField(provider, 'baseUrl'),
    billingFields: {modelRateVersions: null, modelContextOverrides: provider.fields.modelContextOverrides, modelCapabilities: provider.fields.modelCapabilities},
    models,
    defaultModel: models.includes(requested) ? requested : models[0] || null,
    ...providerOptions,
    adaptiveThinking: adaptiveThinkingField(provider, models),
    contextWindow: boundedNumber(
      provider.fields.contextWindow,
      '上下文窗口',
      1,
      10_000_000,
    ),
  };
}

export function claudeProviderModelsForEnvironment(
  environmentId: string,
): string[] {
  if (environmentId === 'anthropic' || environmentId === 'claude-provider:anthropic') {
    ensureNativeClaudeProvider();
    const provider = enabledClaudeProviders().find(item => item.id === 'anthropic');
    return provider?.models || [];
  }
  return claudeProviderForEnvironment(environmentId)?.models || [];
}

export function claudeModelChoice(
  provider: string,
  model: string,
): {
  provider: string;
  model: string;
  name: string;
  description: string;
  efforts: Array<{ value: string; description: string }>;
  defaultEffort: string;
} {
  return {
    provider,
    model,
    name: model,
    description: 'Claude 兼容网关模型',
    efforts: [{ value: '', description: '由原生客户端决定' }],
    defaultEffort: '',
  };
}

/** A user-selected model must never silently fall back to another catalog item. */
export function assertClaudeSelectedModel(
  provider: ClaudeProviderRuntime | null,
  model: string,
) {
  if (!provider) return;
  if (!provider.models.includes(model))
    throw Object.assign(
      Error(`所选模型 ${model} 不属于 Provider ${provider.name}`),
      { statusCode: 400 },
    );
}

export function claudeManagementProviderState(
  providerId: string,
): AgentProviderState | null {
  const provider = configuredProvider(providerId);
  return provider ? claudeProviderState(provider) : null;
}

export function claudeProviderModelChoices(
  session: { agent_environment_id?: string | null },
) {
  return claudeProviderModels(session).map((model) => ({
    provider:
      claudeRuntimeProvider(session)?.id || "anthropic",
    model,
    name: model,
    description: "Claude 兼容网关模型",
    efforts: [{ value: "", description: "由原生客户端决定" }],
    defaultEffort: "",
  }));
}

export function claudeProviderModels(
  session: { agent_environment_id?: string | null },
  environmentAccess?: (environmentId: string) => boolean,
): string[] {
  return claudeRuntimeProvider(session, environmentAccess)?.models || [];
}

export async function detectClaudeProviderModels(
  input: AgentModelDetectionInput,
): Promise<Array<AgentModelMetadata & { model: string; name: string; description?: string }>> {
  let endpoint = input.endpoint || '';
  let apiKey = input.apiKey || '';
  if (input.providerId) {
    const provider = providerOrThrow(input.providerId);
    endpoint ||= stringField(provider, 'baseUrl');
    apiKey ||= claudeProviderApiKey(provider.id);
  }
  const baseUrl = validEndpoint(endpoint);
  // The form accepts an Anthropic-compatible root or an OpenAI-style `/v1`
  // root. Both mean the same provider; `/models` belongs at the API root.
  endpoint = /\/v1$/i.test(baseUrl) ? baseUrl.slice(0, -3) : baseUrl;
  if (!apiKey.trim())
    throw Object.assign(Error('请先填写 API Key'), { statusCode: 400 });
  const headers = {
    Authorization: `Bearer ${apiKey.trim()}`,
    'x-api-key': apiKey.trim(),
    'anthropic-version': '2023-06-01',
  };
  // A Claude-compatible root may expose its model catalog at the origin API
  // root while reserving the `/anthropic` prefix for Messages.
  const candidates = [endpoint];
  const parsed = new URL(endpoint);
  if (parsed.pathname !== '/' && parsed.pathname !== '')
    candidates.push(parsed.origin);
  let response: Response | null = null;
  for (const candidate of candidates) {
    const current = await fetch(`${candidate}/models`, {
      headers,
      signal: AbortSignal.timeout(20_000),
    });
    response = current;
    if (current.ok || current.status !== 404) break;
  }
  if (!response)
    throw Object.assign(Error('模型探测失败'), { statusCode: 502 });
  if (response.status === 404)
    throw Object.assign(
      Error(
        '此地址没有提供 /models 目录。Anthropic 兼容 Provider 可手工填写模型 ID，保存后会用 Messages 请求验证。',
      ),
      { statusCode: 409, code: 'model_catalog_unavailable' },
    );
  if (!response.ok)
    throw Object.assign(Error(`模型探测失败 (${response.status})`), {
      statusCode: 502,
    });
  const body = (await response.json()) as {
    data?: Array<Record<string,unknown>>;
  };
  if (!Array.isArray(body.data))
    throw Object.assign(Error('模型列表格式无效'), { statusCode: 502 });
  return body.data.flatMap((item) => {
    if (typeof item?.id !== 'string' || !MODEL_RE.test(item.id.trim()))
      return [];
    const model = item.id.trim();
    const name =
      typeof item.display_name === 'string'
        ? item.display_name
        : typeof item.name === 'string'
          ? item.name
          : model;
    return [{ model, name, description: '由 Claude 兼容网关返回', ...detectedModelMetadata(model,baseUrl,item) }];
  });
}

/** Resolve the URL the Claude Agent SDK will actually call. The configured
 * value is a root, so a root that already contains `/v1` must not produce
 * `/v1/v1/messages`. */
export function claudeMessagesEndpoint(baseUrl: string): string {
  const root = baseUrl.trim().replace(/\/+$/, '');
  return /\/v1$/i.test(root) ? `${root}/messages` : `${root}/v1/messages`;
}

export async function verifyClaudeProviderModel(
  provider: ClaudeProviderRuntime,
  model: string,
): Promise<string> {
  assertClaudeSelectedModel(provider, model);
  const response = await fetch(claudeMessagesEndpoint(provider.baseUrl), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": provider.authToken,
      Authorization: `Bearer ${provider.authToken}`,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 1,
      messages: [{ role: "user", content: "Reply with OK." }],
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok)
    throw Object.assign(
      Error(
        `Provider 的 Claude Messages 预检失败（HTTP ${response.status}）；当前模型 ${model} 不能用于 Claude Code，请检查模型是否支持 Anthropic Messages 协议。`,
      ),
      { statusCode: 409, code: 'model_protocol_unavailable' },
    );
  const body = await response.json() as { model?: unknown };
  if (typeof body.model !== "string" || !body.model)
    throw Error("Provider 响应未包含实际模型，不能确认所选模型");
  if (body.model !== model)
    throw Error(
      `Provider 实际返回模型 ${body.model}，与所选模型 ${model} 不一致`,
    );
  return body.model;
}

export async function persistDetectedClaudeModels(
  providerId: string,
  models: Array<{ model: string; name: string }>,
): Promise<void> {
  const provider = providerOrThrow(providerId);
  const discovered = [
    ...new Set(
      models
        .map((item) => item.model.trim())
        .filter((model) => MODEL_RE.test(model)),
    ),
  ];
  const currentDefault = stringField(provider, 'defaultModel');
  updateAgentManagement('claude', (value) => ({
    ...value,
    providers: value.providers.map((item) =>
      item.id === providerId
        ? {
            ...item,
            fields: {
              ...item.fields,
              models: discovered,
              defaultModel: discovered.includes(currentDefault)
                ? currentDefault
                : discovered[0] || '',
            },
          }
        : item,
    ),
  }));
}

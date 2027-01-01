import type {ExternalProjectUsage} from '../../../server/src/shared/account-metrics';
import type {SendGuardAction} from '../../../server/src/shared/send-guard';
import type {AgentDescriptor} from './agents';
import {bootstrapServerClock,calibrateServerClock} from './display-clock';
import type {AiSource} from './ai-source';
import type {ConversationAttachment} from './conversation-attachments';
const API_BASE = '/api';
export interface PreviewFontReport {checked:boolean;substitutions:Array<{requested:string;replacement:string}>;omitted?:number}

function fileEndpoint(url: string, projectId?: string): string {
  return projectId ? `${url}${url.includes('?') ? '&' : '?'}project_id=${encodeURIComponent(projectId)}` : url;
}

export type AgentProgramAction = 'install' | 'update' | 'uninstall';
export interface AgentProgramJob {
  id: string;
  agentId: string;
  action: AgentProgramAction;
  state: 'running' | 'succeeded' | 'failed';
  stage: 'queued' | 'checking' | 'applying' | 'verifying';
  elapsedMs: number;
  version?: string | null;
  error?: string;
}
export interface AgentProgram {
  executable?: { defaultCommand: string; hint: string };
  agent: AgentDescriptor;
  status: 'installed' | 'missing' | 'error' | 'unsupported';
  version: string | null;
  latestVersion: string | null;
  publishedAt: string | null;
  installVersion?: string | null;
  scope: 'managed' | 'global' | 'environment' | 'local' | null;
  inUse: boolean;
  canUpdate: boolean;
  detail?: string;
}

export interface SendGuardCheck {
  needs_confirmation: boolean;
  required_action: SendGuardAction | null;
  cache_miss_estimate?: {tokens:number;cost:{amount:number;unit:string}|null} | null;
  matched: boolean | null;
  enabled: boolean;
  context_tokens: number | null;
  context_window: number | null;
  context_percent: number | null;
  idle_minutes: number | null;
  last_completed_at: string | null;
  observed_at: string | null;
  native_id: string | null;
  checked_at: string;
  can_compact: boolean;
  can_new: boolean;
  token: string | null;
}
// Scoped to one brief send. Never put the input or the token into query data.
export interface BriefCheck { input: string; onChecked: (check:SendGuardCheck)=>void }
export interface SendGuardPayload {input:string;attachments?:ConversationAttachment[];batch?:Array<{length:number;attachments:number}>}
export class ApiError extends Error {
  readonly status: number;
  readonly submission?: string;
  readonly sendGuard?: SendGuardCheck;
  readonly code?: string;

  constructor(message: string, status: number, submission?: string, sendGuard?: SendGuardCheck, code?: string) {
    super(message);
    this.status = status;
    this.submission = submission;
    this.sendGuard = sendGuard;
    this.code = code;
  }
}

export class GenerationProbeError extends ApiError {
  readonly modelIds: string[];
  constructor(message: string, modelIds: string[]) {
    super(message, 400, undefined, undefined, 'generation_failed');
    this.modelIds = modelIds;
  }
}

export async function fetchJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const headers: Record<string, string> = {};
  if (init?.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${API_BASE}${url}`, {
    headers,
    ...init,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    if (res.status === 400 && body?.code === 'generation_failed' && Array.isArray(body.modelIds))
      throw new GenerationProbeError(body.error, body.modelIds);
    throw new ApiError(body?.error || `API error: ${res.status}`,res.status,body?.submission,body?.send_guard,body?.code);
  }
  bootstrapServerClock(res.headers);
  return res.json();
}

async function streamProviderOperation(
  url: string,
  body: Record<string, unknown>,
  method: 'POST' | 'PUT',
  onProgress?: (progress: AgentOperationProgress) => void,
): Promise<{provider: AgentProviderState}> {
  const response = await fetch(`${API_BASE}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    throw new ApiError(body?.error || `API error: ${response.status}`,response.status);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('浏览器不支持 Engine 操作进度流');
  const decoder = new TextDecoder();
  let buffer = '';
  let complete: {provider: AgentProviderState} | null = null;
  const consume = (line: string) => {
    if (!line.trim()) return;
    const event = JSON.parse(line) as {
      type: 'progress' | 'complete' | 'error';
      stage?: string;
      message?: string;
      progress?: number;
      provider?: AgentProviderState;
      error?: string;
      status?: number;
    };
    if (event.type === 'progress' && event.stage && event.message) {
      onProgress?.({
        stage: event.stage,
        message: event.message,
        progress: event.progress ?? 0,
      });
    } else if (event.type === 'complete' && event.provider) {
      complete = { provider: event.provider };
    } else if (event.type === 'error') {
      throw new ApiError(event.error || 'Engine 操作失败', event.status || 400);
    }
  };
  while (true) {
    const { done, value } = await reader.read();
    buffer += decoder.decode(value, { stream: !done });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) consume(line);
    if (done) break;
  }
  consume(buffer);
  if (!complete) throw new Error('Engine 操作未返回完成状态');
  return complete;
}

// XMLHttpRequest reports file upload progress; fetch does not expose it.
// `onProgress` receives a 0..1 fraction.
function uploadWithProgress<T>(url: string, file: File, onProgress?: (fraction: number) => void, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    signal?.throwIfAborted();
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `${API_BASE}${url}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.responseType = 'json';
    xhr.withCredentials = true;
    if (onProgress) {
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(e.loaded / e.total);
      };
    }
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(xhr.response as T);
      } else {
        const r = xhr.response as { error?: string } | null;
        reject(new Error(r?.error || `API error: ${xhr.status}`));
      }
    };
    xhr.onerror = () => reject(new Error('Network error during upload'));
    xhr.onabort = () => reject(new Error('Upload cancelled'));
    const abort = () => xhr.abort();
    signal?.addEventListener('abort', abort, { once: true });
    xhr.onloadend = () => signal?.removeEventListener('abort', abort);
    xhr.send(file);
  });
}

export interface UserEngineAccess { id:string;agent_id?:string;key_group_id?:string;source_agent_id?:string;grant_id?:string;name:string;kind:'native'|'provider'|'account';enabled:boolean;access:'inherit'|'use'|'allow'|'deny';effective:boolean;can_control:boolean }
export interface AuthUser { id: string; username: string; display_name: string; role: 'admin' | 'member'; role_ids?: string[]; disabled?: number; max_tabs?: number; can_create_projects?: number; created_at?: string; }
export type PermissionLevel = 'read' | 'write' | 'delete';
export type PermissionGrants = Record<string, PermissionLevel>;
export interface PermissionDefinition { key: string; label: string; levels: PermissionLevel[]; }
export type FeatureLimits = Record<string, 'none' | PermissionLevel>;
export interface FeatureDefinition { key: string; label: string; group: string; levels: Array<'none' | PermissionLevel>; }
export interface UserFeaturePolicy { permissions: PermissionGrants; feature_limits: FeatureLimits; role_limits: FeatureLimits; effective_limits: FeatureLimits; }
export interface RoleInput { name: string; description: string; permissions: PermissionGrants; feature_limits?: FeatureLimits; }
export interface PlatformRole extends RoleInput { id: string; builtin: number; member_count: number; }
export interface MyPermissions { permissions: PermissionGrants; roles: Array<{ id: string; name: string }>; catalog: PermissionDefinition[]; features?: FeatureDefinition[]; feature_limits?: FeatureLimits; }
export interface AuthStatus { needsSetup: boolean; authenticated: boolean; user: AuthUser | null; }
export interface AuthCredentials { username: string; password: string; display_name?: string; }
export type PromptEnhancerMode = 'base' | 'lite' | 'standard' | 'expert' | 'publish';
export interface PromptEnhancerConfig {
  source?:AiSource;
  enabled: boolean;
  endpoint: string;
  model: string;
  mode: PromptEnhancerMode;
  context_rounds: number;
  timeout_ms: number;
  api_key_configured: boolean;
}

export interface AgentApiEndpoint {
  category: string;
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE' | 'WS';
  path: string;
  description: string;
  public?: boolean;
  request?: Record<string, unknown>;
  response?: Record<string, unknown>;
  errors?: Record<string, string>;
  incomingMessages?: unknown[];
  outgoingMessages?: unknown[];
}

export interface AgentManagementField {
  key: string;
  label: string;
  type: 'text' | 'password' | 'select' | 'toggle' | 'string-list';
  value?: string | boolean | string[] | null;
  required?: boolean;
  configured?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  description?: string;
  options?: Array<{ value: string; label: string }>;
}
export interface AgentConfigFile {
  path: string;
  exists: boolean;
  format: string;
  description: string;
  writable?: boolean;
  sensitive?: boolean;
  purpose?: string;
}
export interface AgentProviderState {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  managed: boolean;
  status: 'ready' | 'warning' | 'error' | 'unavailable' | 'unknown';
  statusText: string;
  authentication: { status: 'authenticated' | 'missing' | 'unknown'; method: string; mode?: 'api'|'account'|'grok'|'gemini'|'unknown'|'uninitialized' };
  models: string[];
  defaultModel: string | null;
  providerOptions?: Record<string, string | number | null>;
  fields: AgentManagementField[];
  socket?: string | null;
  pid?: number | null;
  codexHome?: string | null;
  launchCommand?: string;
  launchArgs?: string[];
  configFiles?: AgentConfigFile[];
}
export interface AgentOperationProgress {
  stage: string;
  message: string;
  progress: number;
}
export interface AgentManagementState {
  agent: AgentDescriptor;
  installation: {
    status: 'ready' | 'warning' | 'error' | 'unavailable' | 'unknown';
    executable: string | null;
    version: string | null;
    latestVersion: string | null;
    updateAvailable: boolean;
    installCommand: string;
    updateCommand: string;
    requirement?: string | null;
  };
  authentication: {
    status: 'authenticated' | 'missing' | 'unknown' | 'not_applicable';
    method: string;
    detail: string;
  };
  defaults: AgentManagementField[];
  providers: AgentProviderState[];
  configFiles: AgentConfigFile[];
  environment?: AgentEnvironmentVariable[];
  diagnostics: Array<{ id: string; status: 'ready' | 'warning' | 'error' | 'unavailable' | 'unknown'; label: string; detail: string }>;
  actions: Array<{ id: string; label: string; kind?: 'primary' | 'secondary' | 'danger'; confirm?: string; available: boolean }>;
  providerManagement: {
    editor?: 'api';
    create: boolean;
    update: boolean;
    delete: boolean;
    actions: string[];
    fields: AgentManagementField[];
  };
  applySemantics: {
    settings: 'immediate' | 'new_session' | 'restart';
    providers: 'immediate' | 'new_session' | 'restart';
    detail: string;
  };
  checkedAt: string;
}
export interface AgentEnvironmentVariable {
  name: string;
  value: string;
  configured: boolean;
  secret?: boolean;
  description: string;
  source: string;
  editable: boolean;
}
export interface DetectedAgentModel extends AgentModelMetadata {
  provider?: string;
  model: string;
  name: string;
  description: string;
  efforts: Array<{ value: string; description: string }>;
  defaultEffort: string;
  default_service_tier?: string | null;
  service_tiers?: Array<{ id: string; name: string; description: string }>;
}
export interface DetectedAgentProvider {
  protocol: 'responses' | 'chat_completions' | 'gemini';
  models: DetectedAgentModel[];
}
export interface AgentConfigFileContent { path: string; content: string; exists: boolean; format: string; restarted?: boolean; }
export interface AgentModelPricing {
  currency:string;
  source:string;
  reference_only?:boolean;
  provider_multiplier?:number;
  peak?:ApiTokenRates;
  off_peak?:ApiTokenRates;
  peak_hours?:number[][];
  timezone?:string;
  bands?:Array<{label?:string;min_input_tokens?:number;rates:ApiTokenRates}>;
}
export interface AgentModelMetadata {
  release_date?:string|null;
  api_pricing?:AgentModelPricing;
  provider_pricing?:AgentModelPricing;
  provider_billing?:{source:'sub2api';observedAt:string;resolvedRate:number;peakEnabled:boolean;peakMultiplier?:number;peakStart?:string;peakEnd?:string;timeZone?:string};
  canonical_model?:string;
  context_window?:number|null;
  input_modalities?:string[];
  official_context_window?:number;
  reference_credits?:{input:number;cached:number;output:number;as_of:string}|null;
}
export interface AgentModelConfig extends AgentModelMetadata {
  provider?: string;
  model: string;
  name: string;
  contextWindow: number | null;
  maxContextWindow: number | null;
  effectiveContextWindowPercent: number | null;
  inputModalities: string[];
  supportsImages: boolean | null;
  imageInputOverride?: boolean;
  sourceFile: string | null;
}

export interface AgentApiContract {
  name: string;
  version: string;
  updatedAt: string;
  scope: string;
  description: string;
  authentication: {
    type: string;
    cookieName: string;
    loginEndpoint: string;
    capabilitiesEndpoint: string;
    login: string;
    usage: string;
    errors: Record<string, string>;
    security: string;
  };
  authorization: Record<string, string>;
  critical: string[];
  quickstart: string[];
  stateMachine: {
    states: Record<string, string>;
  };
  promptTypes: Record<string, string>;
  endpoints: AgentApiEndpoint[];
  tips: string[];
  operationalGuidance: Record<string, unknown>;
}

// Sessions
export type UpstreamKey=AgentProviderState & {sources?:string[];aliases?:string[];variants?:UpstreamKey[]};
export interface ApiUpstream {
  id:string;
  name:string;
  baseUrl:string;
  initialize:string[];
  keys:UpstreamKey[];
}
export interface UpstreamResult {
  keyId?:string;
  upstreams:ApiUpstream[];
  initialization:Array<{agent:string;status:'started'|'prepared'|'failed'}>;
}
export const api = {
  codexEnvironments: {

    quota:(id:string)=>fetchJSON<AgentQuotaResponse>('/codex/environments/'+encodeURIComponent(id)+'/quota'),
    grokAllowance:(id:string)=>fetchJSON<GrokAllowanceResponse>('/codex/environments/'+encodeURIComponent(id)+'/grok-allowance'),
    configFiles:(id:string)=>fetchJSON<{files:Array<{id:string;path:string;exists:boolean;label:string;description:string;format:string;sensitive?:boolean}>}>('/codex/environments/'+encodeURIComponent(id)+'/config-files'),
    readConfigFile:(id:string,file:string)=>fetchJSON<{content:string;revision:string;exists:boolean}>('/codex/environments/'+encodeURIComponent(id)+'/config-files?file='+encodeURIComponent(file)),
    writeConfigFile:(id:string,file:string,content:string,revision:string)=>fetchJSON<{content:string;revision:string;exists:boolean}>('/codex/environments/'+encodeURIComponent(id)+'/config-files',{method:'PUT',body:JSON.stringify({file,content,revision})}),
    details:(id:string,refresh=false)=>fetchJSON<{details:CodexAccountDetails}>('/codex/environments/'+encodeURIComponent(id)+'/details'+(refresh?'?refresh=true':'')),
    remove:(id:string)=>fetchJSON<{ok:boolean}>('/codex/environments/'+encodeURIComponent(id),{method:'DELETE'}),
    usage:(id:string)=>fetchJSON<{tabs:ProviderUsageTab[];busy:boolean;verified:boolean}>('/codex/environments/'+encodeURIComponent(id)+'/usage'),
    closeTabs:(id:string,ids:string[],deleteOwnHistory=false)=>fetchJSON<{results:Array<{id:string;ok:boolean;error?:string;deletion?:'pending'}>}>('/codex/environments/'+encodeURIComponent(id)+'/close-tabs',{method:'POST',body:JSON.stringify({session_ids:ids,delete_own_history:deleteOwnHistory})}),
    list:()=>fetchJSON<{environments:CodexEnvironment[]}>('/codex/environments'),
    management:()=>fetchJSON<{environments:CodexEnvironment[];users:Array<{id:string;username:string;display_name:string;role?:string}>}>('/codex/environments?management=true'),
    save:(input:{name:string;enabled:boolean;allowed_user_ids:string[]|null;connection?:CodexEnvironment['connection']},id?:string)=>fetchJSON<{environment:CodexEnvironment}>('/codex/environments'+(id?'/'+encodeURIComponent(id):''),{method:id?'PUT':'POST',body:JSON.stringify(input)}),
    checkConnection:(connection:NonNullable<CodexEnvironment['connection']>&{environment_id?:string;project_id?:string})=>fetchJSON<EnvironmentPreflight>('/codex/environments/check-connection',{method:'POST',body:JSON.stringify(connection)}),
    preflight:(id:string,projectId?:string)=>fetchJSON<EnvironmentPreflight>('/codex/environments/'+encodeURIComponent(id)+'/preflight',{method:'POST',body:JSON.stringify(projectId?{project_id:projectId}:{})}),
  },
  sessionEnvironments: {
    forSession:(id:string)=>fetchJSON<{current:string;history_mode?:'copy'|'fresh'|'full';preserve_settings?:boolean;environments:SessionEnvironment[]}>('/sessions/'+encodeURIComponent(id)+'/environments'),
    sessionModels:(id:string,environment:string,signal?:AbortSignal)=>fetchJSON<{
      models: ConversationControlsData['models'];
      state: 'pending' | 'ready' | 'stale' | 'unavailable';
      default_model: string | null;
      checked_at: string | null;
    }>('/sessions/'+encodeURIComponent(id)+'/environments/'+encodeURIComponent(environment)+'/models',{signal}),
    sessionPreflight:(id:string,environment:string,signal:AbortSignal)=>fetchJSON<EnvironmentPreflight>(
      '/sessions/'+encodeURIComponent(id)+'/environments/'+encodeURIComponent(environment)+'/preflight',{method:'POST',signal}),
    transfer:(id:string,input:{environment_id:string;model:string;effort:string;provider?:string;expected_native_id?:string})=>fetchJSON<{ok:boolean;session:Session;history_id?:string;previous_conversation_deletion?:'pending'|'failed';warning?:string}>('/sessions/'+encodeURIComponent(id)+'/environment',{method:'POST',body:JSON.stringify(input)}),
  },
  claudeEnvironments: {
    list:()=>fetchJSON<{current:string;environments:CodexEnvironment[]}>('/claude/environments'),
  },

  auth: {
    status: (signal?: AbortSignal) => {
      const timeout = AbortSignal.timeout(10_000);
      return fetchJSON<AuthStatus>('/auth/status', { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    },
    dailyUsage: (timezone: string, signal?: AbortSignal, groupBy?: DailyUsageDimension, view?:'ranking'|'personal') => fetchJSON<DailyUserUsage>(
      '/auth/me/daily-usage?' + new URLSearchParams({timezone, ...groupBy && {group_by:groupBy}, ...view && {view}}),
      {signal:AbortSignal.any([AbortSignal.timeout(16_000),...signal?[signal]:[]])}),
    setup: (data: AuthCredentials) => fetchJSON<{ user: AuthUser }>('/auth/setup', { method: 'POST', body: JSON.stringify(data) }),
    login: (data: AuthCredentials & {keep_user_id?:string}) => fetchJSON<{ user: AuthUser }>('/auth/login', { method: 'POST', body: JSON.stringify(data) }),
    accounts: (signal?:AbortSignal) => fetchJSON<{accounts:Pick<AuthUser,'id'|'username'|'display_name'>[]}>('/auth/accounts',{signal}),
    savedAccount: (action:'switch'|'logout',user_id:string) => fetchJSON<{ok:boolean}>('/auth/accounts/'+action,{method:'POST',body:JSON.stringify({user_id})}),
    logout: () => fetchJSON<{ ok: boolean }>('/auth/logout', { method: 'POST', body: JSON.stringify({}) }),
    changePassword: (data: { current_password: string; new_password: string }) =>
      fetchJSON<{ ok: boolean }>('/auth/change-password', { method: 'POST', body: JSON.stringify(data) }),
  },
  users: {
    engineAccess:(id:string)=>fetchJSON<{administrator:boolean;environments:UserEngineAccess[]}>(`/users/${encodeURIComponent(id)}/codex-environments`),
    setEngineAccess:(id:string,entries:Array<{id:string;access:UserEngineAccess['access']}>)=>fetchJSON<{ok:boolean}>(`/users/${encodeURIComponent(id)}/codex-environments`,{method:'PUT',body:JSON.stringify({entries})}),
    list: () => fetchJSON<{ users: AuthUser[] }>('/users'),
    create: (data: { username: string; password: string; display_name?: string; role?: 'admin' | 'member'; max_tabs?: number; can_create_projects?: boolean }) =>
      fetchJSON<{ user: AuthUser }>('/users', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: string, data: { role?: 'admin' | 'member'; disabled?: boolean; password?: string; max_tabs?: number; can_create_projects?: boolean }) =>
      fetchJSON<{ user: AuthUser }>(`/users/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
    delete: (id: string) =>
      fetchJSON<{ ok: boolean; closed_sessions: number }>(`/users/${id}`, { method: 'DELETE' }),
  },
  rbac: {
    me: () => fetchJSON<MyPermissions>('/rbac/me'),
    roles: () => fetchJSON<{ roles: PlatformRole[]; catalog: PermissionDefinition[]; features?: FeatureDefinition[] }>('/rbac/roles'),
    userFeatures: (id:string) => fetchJSON<UserFeaturePolicy>(`/rbac/users/${encodeURIComponent(id)}/features`),
    saveFeatures: (id:string, feature_limits:FeatureLimits) => fetchJSON<UserFeaturePolicy>(`/rbac/users/${encodeURIComponent(id)}/features`, {method:'PUT', body:JSON.stringify({feature_limits})}),
    assignableRoles: () => fetchJSON<{ roles: Array<Pick<PlatformRole, 'id' | 'name' | 'builtin'>> }>('/rbac/assignable-roles'),
    createRole: (data: RoleInput) =>
      fetchJSON<{ role: PlatformRole }>('/rbac/roles', { method: 'POST', body: JSON.stringify(data) }),
    updateRole: (id: string, data: RoleInput) =>
      fetchJSON<{ role: PlatformRole }>(`/rbac/roles/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
    deleteRole: (id: string) => fetchJSON<{ ok: boolean }>(`/rbac/roles/${id}`, { method: 'DELETE' }),
    assignRoles: (userId: string, roleIds: string[]) =>
      fetchJSON<{ ok: boolean }>(`/rbac/users/${userId}/roles`, { method: 'PUT', body: JSON.stringify({ role_ids: roleIds }) }),
  },
  admin: {
    monitor: (ids: string[], signal: AbortSignal) => fetchJSON<AdminMonitorResponse>(
      '/admin/monitor?details=' + (ids.length ? ids.map(encodeURIComponent).join(',') : 'none'),
      {signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)])},
    ),
    serverResources: () => fetchJSON<Pick<AdminMonitorResponse, 'server_resources'>>('/admin/server-resources'),
    resourceBreakdown: (kind:'cpu'|'memory'|'disk',path?:string,refresh=false) => fetchJSON<ResourceBreakdown>(`/admin/resource-breakdown?${new URLSearchParams({kind,...path?{path}:{},...refresh?{refresh:'true'}:{}})}`),
    renameMonitorTab: (userId: string, projectId: string, sessionId: string, name: string) =>
      fetchJSON<{ ok: boolean; tab: { id: string; name: string } }>(
        `/admin/monitor/users/${encodeURIComponent(userId)}/projects/${encodeURIComponent(projectId)}/tabs/${encodeURIComponent(sessionId)}`,
        { method: 'PATCH', body: JSON.stringify({ name }) },
      ),
    deleteMonitorTab: (userId: string, projectId: string, sessionId: string) =>
      fetchJSON<{ ok: boolean; session_continues: boolean }>(
        `/admin/monitor/users/${encodeURIComponent(userId)}/projects/${encodeURIComponent(projectId)}/tabs/${encodeURIComponent(sessionId)}`,
        { method: 'DELETE' },
      ),
  },
  sessions: {
    launchModels:(project:string,agent:string,environment:string,signal?:AbortSignal)=>
      fetchJSON<{models:Array<{model_id:string;provider?:string;reasoning_efforts:string[];default_reasoning_effort?:string;service_tiers:string[]}>}>(
        '/sessions/launch-models?'+new URLSearchParams({project_id:project,agent_id:agent,environment_id:environment}),{signal}),
    list: (status?: string, projectId?: string, signal?: AbortSignal, view?: 'summary' | 'workspace', sessionId?: string, includeUsage = false) => {
      const query = new URLSearchParams();
      if (status) query.set('status', status);
      if (projectId) query.set('project_id', projectId);
      if (view) query.set('view', view);
      if (sessionId) query.set('session_id', sessionId);
      if (includeUsage) query.set('include_usage', '1');
      const suffix = query.size ? `?${query.toString()}` : '';
      return fetchJSON<{ sessions: Session[]; view?: 'summary' | 'workspace' }>(`/sessions${suffix}`, { signal, priority: sessionId ? 'auto' : 'low' });
    },
    get: (id: string) => fetchJSON<{ session: Session }>(`/sessions/${id}`, { priority: 'high' }),
    access:(id:string,signal?:AbortSignal)=>fetchJSON<{requires_review?:boolean;grants:TabUserAccess[];users:Array<{id:string;username:string;display_name:string}>}>(`/sessions/${encodeURIComponent(id)}/access`,{signal}),
    setAccess:(id:string,userId:string,level:SessionAccessLevel,shared_history?:string)=>fetchJSON<{ok:boolean;shared_session_id?:string}>(`/sessions/${encodeURIComponent(id)}/access/${encodeURIComponent(userId)}`,{method:'PUT',body:JSON.stringify({level,shared_history})}),
    startShared:(id:string,initial_input:string)=>fetchJSON<{ok:boolean;session:Session}>(`/sessions/${encodeURIComponent(id)}/resume`,{method:'POST',body:JSON.stringify({initial_input})}),
    removeAccess:(id:string,userId:string)=>fetchJSON<{ok:boolean}>(`/sessions/${encodeURIComponent(id)}/access/${encodeURIComponent(userId)}`,{method:'DELETE'}),
    nativeChildren: (id: string, signal?: AbortSignal) => fetchJSON<{children: NativeAgentChild[]}>(`/sessions/${encodeURIComponent(id)}/native-children`, {signal}),
    nativeChildReplies: (id: string, childId: string, signal?: AbortSignal) => fetchJSON<{replies: string[]}>(`/sessions/${encodeURIComponent(id)}/native-children?child_id=${encodeURIComponent(childId)}`, {signal}),
    ignoreQuestions:(id:string,questionIds:string[],ignored=true)=>fetchJSON<{ok:boolean;ignored_question_ids:string[]}>(`/sessions/${encodeURIComponent(id)}/questions/ignore`,{method:'POST',body:JSON.stringify({question_ids:questionIds,ignored})}),
    prepare: (project:Pick<Project,'id'|'path'>, environment:string, model:string|undefined,count:number|undefined,cli:string,effort?:string) =>
      fetchJSON<{ready:true;count:number}>('/sessions/prepare',{method:'POST',body:JSON.stringify({
        project_id:project.id,project_path:project.path,cli_type:cli,environment_id:environment,count,
        ...(model?{launch_preference:{model_id:model,...effort&&{reasoning_effort:effort}}}:{}),
      })}),
    create: (data: { project_path: string; require_prepared?:boolean; tab_name?:string; launch_preference?:{model_id:string;reasoning_effort?:string}; allow_private_knowledge?: boolean; task?: string; mode?: 'session'; project_id?: string; cli_type?: string;environment_id?:string;client_id?:string;background_start?:boolean }) =>
      fetchJSON<{ ok: boolean; session: Session }>('/sessions', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    kill: (id: string) =>
      fetchJSON<{ ok: boolean }>(`/sessions/${id}`, { method: 'DELETE' }),
    reconnect: (id: string) =>
      fetchJSON<{ ok: boolean; session: Session }>(`/sessions/${id}/reconnect`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    pasteImage: (id: string, dataUrl: string, signal?: AbortSignal) =>
      fetchJSON<{ ok: boolean; path: string }>(`/sessions/${encodeURIComponent(id)}/paste-image`, {
        method: 'POST', body: JSON.stringify({ dataUrl }), signal,
      }),
    pasteFile: (id: string, file: File, filename: string, signal?: AbortSignal, onProgress?: (fraction: number) => void) =>
      uploadWithProgress<{ ok: boolean; path: string }>(
        `/sessions/${encodeURIComponent(id)}/paste-file?filename=${encodeURIComponent(filename)}`, file, onProgress, signal,
      ),
    // Resume an ended Claude/Codex conversation; reuses the same app session id.
    resume: (id: string, automatic = false,expectedNativeId?:string) =>
      fetchJSON<{ ok: boolean; session: Session }>(`/sessions/${id}/resume`, {
        method: 'POST',
        body: JSON.stringify(automatic ? { automatic: true,expected_native_id:expectedNativeId } : {}),
      }),
    engineModels:(id:string,agent_id:string,environment_id:string) => fetchJSON<{models:EngineModel[]}>(`/sessions/${encodeURIComponent(id)}/engine-models?${new URLSearchParams({agent_id,environment_id})}`),
    prepareEngine:(id:string,input:EngineTransfer) => fetchJSON<{ready:boolean}>(`/sessions/${encodeURIComponent(id)}/engine/prepare`,{method:'POST',body:JSON.stringify(input)}),
    switchEngine:(id:string,input:EngineTransfer) => fetchJSON<{session:Session;history_id:string;previous_conversation_deletion?:'pending'|'failed';warning?:string}>(`/sessions/${encodeURIComponent(id)}/engine`,{method:'POST',body:JSON.stringify(input)}),
    moveProject:(id:string,source:string,target:string,native:string)=>fetchJSON<{session:Session;warning?:string}>(
      `/sessions/${encodeURIComponent(id)}/move-project`,{method:'POST',body:JSON.stringify({
        source_project_id:source,target_project_id:target,expected_native_id:native,
      })}),
    newConversation:(id:string,preference?:AgentModelPreference,expectedNativeId?:string,environmentId?:string,brief?:boolean,preparationMs?:number,briefCheckInput?:string)=>fetchJSON<{ok:boolean;session:Session;send_guard?:SendGuardCheck;previous_conversation_deletion:'pending'|'failed';history_id?:string;warning?:string;account_handoff?:{native_id:string;environment_id:string}}>(`/sessions/${encodeURIComponent(id)}/new-conversation`,{method:'POST',body:JSON.stringify({preference,expected_native_id:expectedNativeId,environment_id:environmentId,brief,preparation_ms:preparationMs,brief_check_input:briefCheckInput})}),
    compactConversation:(id:string,expectedNativeId?:string,beforeSend=false)=>fetchJSON<{ok:boolean}>(`/sessions/${encodeURIComponent(id)}/compact`,{
      method:'POST',...(expectedNativeId||beforeSend?{body:JSON.stringify({expected_native_id:expectedNativeId,...beforeSend?{before_send:true}:{}})}:{}),
    }),
    reload:(id:string)=>fetchJSON<{ok:boolean;session:Session;client_version?:string;scheduled?:boolean;warning?:string}>(`/sessions/${encodeURIComponent(id)}/reload`,{method:'POST'}),
    queueRecordDeletion: (id: string) =>
      fetchJSON<{ok: true; accepted: true}>(`/sessions/${encodeURIComponent(id)}/record?close_tab=true`, {method:'DELETE'}),
    queueEndedRecordDeletions: async (projectId: string, sessionIds: string[], platformOnlyIds?: string[]) => {
      try {
        return await fetchJSON<{ accepted_ids: string[]; rejected_ids: string[] }>('/sessions/records/ended', {
          method: 'POST', body: JSON.stringify({ project_id: projectId, session_ids: sessionIds, platform_only_ids: platformOnlyIds }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (error) {
        if (error instanceof ApiError && error.status < 500) throw error;
        throw new Error('未能确认删除提交结果。请取消后刷新列表，确认哪些记录仍可提交。');
      }
    },
    // Claude on-disk conversation history for a project (the real, complete history).
    claudeHistory: (projectId: string) =>
      fetchJSON<{ projectId: string | null; sessions: ClaudeHistoryItem[] }>(`/sessions/claude-history?project_id=${encodeURIComponent(projectId)}`),
    resumeClaude: (data: { project_id: string; claude_session_id: string; title?: string }) =>
      fetchJSON<{ ok: boolean; session: Session }>('/sessions/resume-claude', { method: 'POST', body: JSON.stringify(data) }),
    deleteClaudeHistory: (uuid: string, projectId: string) =>
      fetchJSON<{ ok: boolean }>(`/sessions/claude-history/${encodeURIComponent(uuid)}?project_id=${encodeURIComponent(projectId)}`, { method: 'DELETE' }),
  },
  events: {
    list: (params?: { session_id?: string; project_id?: string; project_path?: string; limit?: number }) => {
      const qs = new URLSearchParams();
      if (params?.session_id) qs.set('session_id', params.session_id);
      if (params?.project_id) qs.set('project_id', params.project_id);
      if (params?.project_path) qs.set('project_path', params.project_path);
      if (params?.limit) qs.set('limit', String(params.limit));
      return fetchJSON<{ events: Event[] }>(`/events?${qs}`);
    },
  },
  tasks: {
    list: (status?: string, projectId?: string) => {
      const query = new URLSearchParams();
      if (status) query.set('status', status);
      if (projectId) query.set('project_id', projectId);
      return fetchJSON<{ tasks: Task[] }>(`/tasks${query.size ? `?${query}` : ''}`);
    },
    create: (data: { title: string; description?: string | null; project_id: string; priority?: number | null }) =>
      fetchJSON<{ ok: boolean; task: Task }>('/tasks', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
  },
  scheduledTasks: {
    retryDelivery:(task:string,id:string)=>fetchJSON<{ok:true}>(`/scheduled-tasks/${task}/deliveries/${id}/retry`,{method:'POST'}),
    check:(draft: ScheduledTaskInput)=>fetchJSON<{checks:string[];times:string[]}>('/scheduled-tasks/check',{
      method:'POST',body:JSON.stringify(draft),
    }),
    agentQuota:(projectId:string,agentId:string)=>fetchJSON<AgentQuotaResponse>(`/scheduled-tasks/agent-quota?project_id=${encodeURIComponent(projectId)}&agent_id=${encodeURIComponent(agentId)}`),
    list: async (projectId?: string, signal?: AbortSignal) => {
      const tasks: ScheduledTask[] = [];
      const query = new URLSearchParams({ view:'full', limit:'100' });
      if (projectId) query.set('project_id',projectId);
      let offset = 0;
      while (true) {
        query.set('offset',String(offset));
        const page = await fetchJSON<{tasks: ScheduledTask[]; next_offset: number | null}>(`/scheduled-tasks?${query}`, {signal});
        tasks.push(...page.tasks);
        if (page.next_offset === null) return {tasks};
        if (!Number.isSafeInteger(page.next_offset) || page.next_offset <= offset) throw new Error('定时任务分页位置无效');
        offset = page.next_offset;
      }
    },
    create: (data: ScheduledTaskInput) =>
      fetchJSON<{ ok: boolean; task: ScheduledTask }>('/scheduled-tasks', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: Partial<ScheduledTaskInput>) =>
      fetchJSON<{ ok: boolean; task: ScheduledTask }>(`/scheduled-tasks/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchJSON<{ ok: boolean }>(`/scheduled-tasks/${id}`, { method: 'DELETE' }),
    run: (id: string, background = false) =>
      fetchJSON<{ ok: boolean; run: {id:string;status:ScheduledTaskRun['status'];session_id:string|null;error?:string} }>(
        `/scheduled-tasks/${id}/run${background ? '?background=true' : ''}`, { method: 'POST' },
      ),
    runs: (id: string, before?: string) =>
      fetchJSON<{ runs: ScheduledTaskRun[]; next_before?: string }>(
        `/scheduled-tasks/${id}/runs?view=full` + (before ? '&before='+encodeURIComponent(before) : '')),
    logs: (id:string,run:string,stage:number,after:number,signal:AbortSignal) =>
      fetchJSON<ProgramLogPage>(`/scheduled-tasks/${encodeURIComponent(id)}/logs/${encodeURIComponent(run)}?stage=${stage}&after=${after}`,{signal}),
    result: (id:string,run:string)=>fetchJSON<{runs:ScheduledTaskRun[]}>(`/scheduled-tasks/${id}/runs?run_id=${encodeURIComponent(run)}`),
    results: (session:string,before:number|null,signal:AbortSignal)=>fetchJSON<{messages:ProgramMessage[];before:number|null}>(
      '/scheduled-tasks/program-results?session_id='+encodeURIComponent(session)+(before?'&before='+before:''),{signal}),
    programFile:(id:string,run:string,index:number)=>`${API_BASE}/scheduled-tasks/${id}/files/${run}/${index}`,
    stop:(id:string,run_id:string)=>fetchJSON<{ok:boolean}>(`/scheduled-tasks/${id}/stop`,{method:'POST',body:JSON.stringify({run_id})}),
  },
  agentQuota:{read:(agentId:string,force=false)=>fetchJSON<AgentQuotaResponse>(`/agent-quota/${encodeURIComponent(agentId)}${force?'?refresh=true':''}`)},
  projects: {
    list: async () => {const data=await fetchJSON<{projects:Project[];agents?:AgentDescriptor[]}>('/projects');return {...data,projects:data.projects.map(project=>({...project,agent_catalog:data.agents}))};},
    create: (data: { name: string; path: string; description?: string; color?: string }) =>
      fetchJSON<{ ok: boolean; project: Project; snapshot_warning?: string }>('/projects', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
    update: (id: string, data: { name?: string; description?: string; color?: string }) =>
      fetchJSON<{ ok: boolean; project: Project; snapshot_warning?: string }>(`/projects/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),
    delete: (id: string) =>
      fetchJSON<{ ok: boolean; snapshot_warning?: string }>(`/projects/${id}`, { method: 'DELETE' }),
    browse: (path?: string) =>
      fetchJSON<BrowseResult>(`/browse${path ? `?path=${encodeURIComponent(path)}` : ''}`),
    access: (id: string, signal?: AbortSignal) =>
      fetchJSON<{ access: ProjectUserAccess[]; clients: SessionClient[]; users:Array<{id:string;username:string;display_name:string;role:'admin'|'member'}> }>(`/projects/${id}/access`, {signal}),
    setAccess: (id: string, userId: string, access: ProjectToolPermissions) =>
      fetchJSON<{ ok: boolean; access: ProjectUserAccess }>(`/projects/${id}/access/${userId}`, {
        method: 'PUT',
        body: JSON.stringify(access),
      }),
    removeAccess: (id: string, userId: string) =>
      fetchJSON<{ ok: boolean }>(`/projects/${id}/access/${userId}`, { method: 'DELETE' }),
  },
  skills: {
    library: () => fetchJSON<{ skills: PlatformSkill[] }>('/skills/library'),
    removePersonal: (id: string) =>
      fetchJSON<{ ok: boolean }>(`/skills/library/personal/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    // Project-scoped skills and global references.
    list: (projectId: string) =>
      fetchJSON<{ groups: SkillGroup[] }>(`/skills?project_id=${encodeURIComponent(projectId)}`),
    marketplaceSearch: (projectId: string, query: string) => {
      const params = new URLSearchParams({ project_id: projectId });
      if (query.trim()) params.set('q', query.trim());
      return fetchJSON<SkillMarketplaceSearchResponse>(`/skills/marketplace/search?${params.toString()}`);
    },
    marketplaceInstall: (
      projectId: string,
      skill: Pick<SkillMarketplaceResult, 'provider' | 'slug' | 'author' | 'skillId'>,
    ) =>
      fetchJSON<{ ok: boolean; skill: PlatformSkill }>('/skills/marketplace/install', {
        method: 'POST',
        body: JSON.stringify({
          project_id: projectId,
          provider: skill.provider,
          slug: skill.slug,
          ...(skill.provider === 'clawhub' && skill.author ? { ownerHandle: skill.author } : {}),
          ...(skill.skillId ? { skillId: skill.skillId } : {}),
        }),
      }),
    create: (projectId: string, tool: string, scope: string, data: { name: string; description?: string; content?: string }) =>
      fetchJSON<{ ok: boolean; tool: string; scope: string; dirName: string; path: string }>(`/skills/${tool}/${scope}`, {
        method: 'POST',
        body: JSON.stringify({ ...data, project_id: projectId }),
      }),
    remove: (projectId: string, tool: string, scope: string, name: string) =>
      fetchJSON<{ ok: boolean }>(`/skills/${tool}/${scope}/${encodeURIComponent(name)}?project_id=${encodeURIComponent(projectId)}`, { method: 'DELETE' }),
  },
  files: {
    createUploadDirectory: (path: string, relativePath = '', projectId?: string) => fetchJSON<{ok:boolean;path:string}>(fileEndpoint('/files/upload-directory',projectId),{method:'POST',body:JSON.stringify({path,relative_path:relativePath})}),
    createDirectory: (path: string, projectId?: string) => fetchJSON<{ok:boolean;created:boolean}>(fileEndpoint('/files/directory',projectId),{method:'POST',body:JSON.stringify({path})}),
    upload: (path: string, file: File, onProgress?: (fraction: number) => void, projectId?: string) =>
      uploadWithProgress<{ ok: boolean; path: string; size: number }>(
        fileEndpoint(`/files/upload?path=${encodeURIComponent(path)}&filename=${encodeURIComponent(file.name)}`, projectId),
        file, onProgress,
      ),
    list: (path: string, showHidden?: boolean, projectId?: string, signal?: AbortSignal) =>
      fetchJSON<{ path: string; files: FileEntry[] }>(fileEndpoint(`/files?path=${encodeURIComponent(path)}${showHidden ? '&showHidden=true' : ''}`, projectId), {signal}),
    read: (path: string, projectId?: string, options?: { line?: number; signal?: AbortSignal }) =>
      fetchJSON<{ path: string; content: string; extension: string; size: number; version?: string; previewType?: FilePreviewType; lineWindow?: FileLineWindow }>(
        fileEndpoint(`/files/read?path=${encodeURIComponent(path)}${options?.line === undefined ? '' : '&line=' + options.line}`, projectId),
        options?.signal ? { signal: options.signal } : undefined,
      ),
    previewUrl:(path:string,projectId?:string)=>`${API_BASE}${fileEndpoint(`/files/preview?path=${encodeURIComponent(path)}`,projectId)}`,
    preview: async (path: string, signal?: AbortSignal, projectId?: string,onFonts?:(report:PreviewFontReport)=>void) => {
      const res = await fetch(`${API_BASE}${fileEndpoint(`/files/preview?path=${encodeURIComponent(path)}`, projectId)}`, { signal });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || `预览失败：${res.status}`);
      }
      const header=res.headers.get('X-Preview-Fonts');
      if(header&&onFonts)try{const report=JSON.parse(decodeURIComponent(header));if(typeof report.checked==='boolean'&&Array.isArray(report.substitutions)&&report.substitutions.every((entry:PreviewFontReport['substitutions'][number])=>typeof entry.requested==='string'&&typeof entry.replacement==='string'))onFonts(report);}catch{/* Ignore malformed preview metadata. */}
      return res.blob();
    },
    export: async (path: string, signal?: AbortSignal, projectId?: string) => {
      const res = await fetch(`${API_BASE}${fileEndpoint(`/files/export?path=${encodeURIComponent(path)}`, projectId)}`, { signal });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        throw new Error(body?.error || `API error: ${res.status}`);
      }
      return res;
    },
    write: (path: string, content: string, expectedContent?: string | null, projectId?: string) =>
      fetchJSON<{ ok: boolean; size: number }>(fileEndpoint('/files/write', projectId), {
        method: 'PUT',
        body: JSON.stringify({ path, content, expectedContent }),
      }),
    diff: (pathA: string, pathB: string, projectId?: string) =>
      fetchJSON<{ diff: string }>(fileEndpoint('/files/diff', projectId), {
        method: 'POST',
        body: JSON.stringify({ pathA, pathB }),
      }),
    delete: (path: string, projectId?: string) =>
      fetchJSON<{ ok: boolean }>(fileEndpoint('/files/delete', projectId), {
        method: 'POST',
        body: JSON.stringify({ path }),
      }),
    rename: (path: string, newName: string, projectId?: string) =>
      fetchJSON<{ ok: boolean; path: string }>(fileEndpoint('/files/move', projectId), {
        method: 'POST',
        body: JSON.stringify({ src:path, new_name:newName }),
      }),
    move: (src: string, destDir: string, projectId?: string) =>
      fetchJSON<{ ok: boolean; path: string }>(fileEndpoint('/files/move', projectId), {
        method: 'POST',
        body: JSON.stringify({ src, dest_dir:destDir }),
      }),
    copy: (src: string, destDir: string, projectId?: string) =>
      fetchJSON<{ ok: boolean; path: string }>(fileEndpoint('/files/copy', projectId), {
        method: 'POST',
        body: JSON.stringify({ src, dest_dir:destDir }),
      }),
  },
  git: {
    status: (path: string, signal?: AbortSignal) =>
      fetchJSON<GitStatus>(`/git/status?path=${encodeURIComponent(path)}`, {signal}),
    log: (path: string, limit = 20) =>
      fetchJSON<{ commits: GitCommit[] }>(
        `/git/log?path=${encodeURIComponent(path)}&limit=${limit}`
      ),
    diff: (path: string, file?: string, staged?: boolean, ignoreWhitespace?: boolean, fullFile?: boolean) => {
      const qs = new URLSearchParams({ path });
      if (file) qs.set('file', file);
      if (staged) qs.set('staged', 'true');
      if (ignoreWhitespace) qs.set('ignoreWhitespace', 'true');
      if (fullFile) qs.set('fullFile', 'true');
      return fetchJSON<{ diff: string }>(`/git/diff?${qs}`);
    },
    show: (path: string, hash: string, ignoreWhitespace?: boolean, fullFile?: boolean) => {
      const qs = new URLSearchParams({ path, hash });
      if (ignoreWhitespace) qs.set('ignoreWhitespace', 'true');
      if (fullFile) qs.set('fullFile', 'true');
      return fetchJSON<{ files: CommitFile[]; diff: string }>(`/git/show?${qs}`);
    },
    setStaged: (path: string, files: string[], staged:boolean) =>
      fetchJSON<{ok:boolean;staged:boolean}>('/git/index', {
        method:'PUT', body:JSON.stringify({path,files,staged}),
      }),
    commit: (path: string, message: string) =>
      fetchJSON<{ ok: boolean; output: string }>('/git/commit', {
        method: 'POST',
        body: JSON.stringify({ path, message }),
      }),
    push: (path: string) =>
      fetchJSON<{ ok: boolean; output: string }>('/git/push', {
        method: 'POST',
        body: JSON.stringify({ path }),
      }),
    discard: (path: string, files: string[]) =>
      fetchJSON<{ ok: boolean }>('/git/discard', {
        method: 'POST',
        body: JSON.stringify({ path, files }),
      }),
    branches: (path: string) =>
      fetchJSON<{ branches: GitBranch[]; current: string }>(
        `/git/branches?path=${encodeURIComponent(path)}`
      ),
    checkout: (path: string, branch: string, isRemote?: boolean) =>
      fetchJSON<{ ok: boolean }>('/git/checkout', {
        method: 'POST',
        body: JSON.stringify({ path, branch, isRemote }),
      }),
    fetch: (path: string) =>
      fetchJSON<{ ok: boolean; output: string }>('/git/fetch', {
        method: 'POST',
        body: JSON.stringify({ path }),
      }),
    pull: (path: string) =>
      fetchJSON<{ ok: boolean; output: string }>('/git/pull', {
        method: 'POST',
        body: JSON.stringify({ path }),
      }),
    ghAccounts: () =>
      fetchJSON<{ accounts: string[] }>('/git/gh-accounts'),
    createRepo: (data: { path: string; name?: string; owner?: string; private?: boolean; defaultBranch?: string }) =>
      fetchJSON<{ ok: boolean; output: string }>('/git/create-repo', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
  },
  agent: {
    stopTurn:(sessionId:string,turnId:string)=>fetchJSON<{status:'accepted'}>(`/sessions/${encodeURIComponent(sessionId)}/conversation/stop`,{method:'POST',body:JSON.stringify({turn_id:turnId})}),
    stopTurnAndWait:(sessionId:string,turnId:string,nativeId:string)=>fetchJSON<{status:'idle'}>(`/sessions/${encodeURIComponent(sessionId)}/conversation/stop`,{method:'POST',body:JSON.stringify({turn_id:turnId,expected_native_id:nativeId,wait_for_idle:true})}),
    cancelQueuedInput:(sessionId:string,clientId:string)=>fetchJSON<{ok:boolean}>(`/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(clientId)}`,{method:'DELETE'}),
    tabUsage:(sessionId:string,signal?:AbortSignal)=>fetchJSON<{usage:ConversationTabUsage|null}>(`/sessions/${encodeURIComponent(sessionId)}/tab-usage`,{signal}),
    controls:(sessionId:string,refresh=false)=>fetchJSON<ConversationControlsData>(`/sessions/${encodeURIComponent(sessionId)}/controls${refresh?'?refresh=true':''}`),
    contextBreakdown:(sessionId:string,refresh=false,signal?:AbortSignal)=>fetchJSON<{context:ConversationContextBreakdown}>(`/sessions/${encodeURIComponent(sessionId)}/context-breakdown${refresh?'?refresh=true':''}`,{signal}),
    setControls:(sessionId:string,value:AgentModelPreference|null)=>fetchJSON<{ok:boolean;pending:AgentModelPreference|null;pending_status?:'saved'|'submitted'|null;model?:string;effort?:string;provider?:string;service_tier?:string}>(`/sessions/${encodeURIComponent(sessionId)}/controls`,{method:'PUT',body:JSON.stringify(value)}),
    conversation:(sessionId:string,query:{after?:string;before?:string;limit?:string;include_context?:'true';include_runtime?:'false'}={},signal?:AbortSignal)=>fetchJSON<ConversationPage>(`/sessions/${encodeURIComponent(sessionId)}/conversation?${new URLSearchParams(query)}`,{signal, priority: query.before || query.after ? 'auto' : 'high'}),
    artifacts:(session:string,directory:string,offset:number,signal:AbortSignal)=>fetchJSON<{files:AgentArtifact[];directories:string[];next_offset?:number}>(
      '/files/artifacts?'+new URLSearchParams({session_id:session,directory,offset:String(offset)}),{signal}),
    searchHistory:(id:string,query:string,cursor:import('../../../server/src/shared/history-search').SearchCursor|undefined,files:boolean,signal:AbortSignal)=>
      fetchJSON<import('../../../server/src/shared/history-search').SearchPage>(`/sessions/${encodeURIComponent(id)}/conversation/search`,{method:'POST',body:JSON.stringify({query,cursor,files}),signal}),
    historyWindow:({id,...target}:import('../../../server/src/shared/history-search').HistoryTarget,signal:AbortSignal)=>
      fetchJSON<{rows:import('../../../server/src/shared/history-search').SearchRow[]}>(`/sessions/${encodeURIComponent(id)}/conversation/search`,{method:'POST',body:JSON.stringify(target),signal}),
    previousConversations:(sessionId:string,nativeId:string,before?:string,signal?:AbortSignal)=>
      fetchJSON<ConversationArchivePage>(`/sessions/${encodeURIComponent(sessionId)}/conversation/archive?${new URLSearchParams({expected_native_id:nativeId,...(before?{before}:{})})}`,{signal}),
    conversationBrief: (sessionId: string, nativeId: string, draftBytes: number, signal?: AbortSignal) =>
      fetchJSON<{prefix:string}>(`/sessions/${encodeURIComponent(sessionId)}/conversation/brief?${new URLSearchParams({
        expected_native_id: nativeId, draft_bytes: String(draftBytes),
      })}`, {signal}),
    conversationMetadata:(sessionId:string,query:{event_before?:string;cache_before?:string}={},signal?:AbortSignal)=>fetchJSON<{metadata:SessionMetadataDetails|null}>(`/sessions/${encodeURIComponent(sessionId)}/conversation/metadata?${new URLSearchParams(query)}`,{signal}),
    conversationUsageReport:(sessionId:string,query:UsageReportQuery,signal?:AbortSignal)=>fetchJSON<{report:UsageReportPage|null}>(`/sessions/${encodeURIComponent(sessionId)}/conversation/usage-report?${new URLSearchParams({query:JSON.stringify(query)})}`,{signal}),
    conversationUsageIntervals:(sessionId:string,query:{scope?:'tab';parent?:string;before?:string},signal?:AbortSignal)=>fetchJSON<{intervals:SessionUsageIntervalPage|null}>(`/sessions/${encodeURIComponent(sessionId)}/conversation/usage-intervals?${new URLSearchParams(query)}`,{signal}),
    checkSend:(sessionId:string,payload:SendGuardPayload,signal?:AbortSignal)=>fetchJSON<SendGuardCheck>(`/sessions/${encodeURIComponent(sessionId)}/input-check`,{method:'POST',body:JSON.stringify(payload),signal}),
    sendInput:(sessionId:string,input:string,clientId?:string,attachments?:ConversationAttachment[],batch?:Array<{length:number;attachments:number}>,guardToken?:string,expectedNativeId?:string)=>fetchJSON<{status:string;native_id?:string;guard_action?:'brief'}>(`/sessions/${encodeURIComponent(sessionId)}/input`,{method:'POST',body:JSON.stringify({input,source:'conversation',client_id:clientId,attachments,batch,guard_token:guardToken,expected_native_id:expectedNativeId})}),
    capabilities: () => fetchJSON<AgentApiContract>('/agent/capabilities'),
    state: (sessionId: string) =>
      fetchJSON<SessionStateResponse>(`/sessions/${sessionId}/state`),
  },
  settings: {
    agentPrograms: () => fetchJSON<{ programs: AgentProgram[] }>('/settings/agent-programs'),
    programProgress: (signal: AbortSignal) => fetchJSON<{ jobs: AgentProgramJob[] }>('/settings/agent-programs/progress', { signal }),
    changeAgentProgram: ({ row, action }: { row: AgentProgram; action: AgentProgramAction }) =>
      fetchJSON<{ job: AgentProgramJob } | Pick<AgentProgram, 'status' | 'version'>>(
        `/settings/agent-programs/${encodeURIComponent(row.agent.id)}/${action}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json', Prefer: 'respond-async' },
          body: JSON.stringify(action === 'install' ? {} : { scope: row.scope }) },
      ),
    get: async () => {
      const started=performance.now();
      const result=await fetchJSON<{ settings: Record<string, string>;server_time?:number }>('/settings');
      if(typeof result.server_time==='number')calibrateServerClock(result.server_time,performance.now()-started);
      return result;
    },
    update: (settings: Record<string, string>) =>
      fetchJSON<{ ok: boolean; settings: Record<string, string> }>('/settings', {
        method: 'PUT',
        body: JSON.stringify({ settings }),
      }),
    statusline: {
      get: () => fetchJSON<{ installed: boolean }>('/settings/statusline'),
      setInstalled: (installed:boolean) => fetchJSON<{ok:boolean;installed:boolean}>('/settings/statusline', {
        method:'PUT',body:JSON.stringify({installed}),
      }),
    },
  },
  agentManagement: {
    saveUpstream:(input:Record<string,unknown>)=>fetchJSON<UpstreamResult>('/agent-management/upstreams',{method:'PUT',body:JSON.stringify(input)}),
    detectKey:(options:{probeModel?:string;upstreamId?:string;baseUrl?:string;providerId?:string;apiKey?:string;protocol?:'responses'|'chat_completions'|'gemini'|'anthropic_messages'})=>fetchJSON<DetectedAgentProvider|{protocol:'anthropic_messages';models:DetectedAgentModel[]}>('/agent-management/upstreams/detect',{method:'POST',body:JSON.stringify(options)}),
    list: () => fetchJSON<{ upstreams?:ApiUpstream[];apiEngines?:string[];agents: Array<{ agent: AgentDescriptor; state: AgentManagementState }> }>('/agent-management'),
    modelCatalog: () => fetchJSON<{ models: Array<AgentModelMetadata & { vendor:string; model:string; providers:string[]; updated_at?:string }> }>('/agent-management/model-catalog'),
    get: (agentId: string) => fetchJSON<{ state: AgentManagementState }>(`/agent-management/${encodeURIComponent(agentId)}`),
    provider: (agentId: string, providerId: string) =>
      fetchJSON<{ provider: AgentProviderState }>(`/agent-management/${encodeURIComponent(agentId)}/providers/${encodeURIComponent(providerId)}`),
    detectModels: (agentId: string, options: { providerId?: string; endpoint?: string; apiKey?: string; all?: boolean } = {}) => fetchJSON<{ models: DetectedAgentModel[] }>(`/agent-management/${encodeURIComponent(agentId)}/detect-models`, {
      method: 'POST', body: JSON.stringify({ refresh: true, ...options }),
    }),
    detectProvider: (agentId: string, options: { providerId?: string; endpoint?: string; apiKey?: string } = {}) => fetchJSON<DetectedAgentProvider>(`/agent-management/${encodeURIComponent(agentId)}/detect-provider`, {
      method: 'POST', body: JSON.stringify(options),
    }),
    updateDefaults: (agentId: string, defaults: Record<string, string | boolean | string[] | null>) =>
      fetchJSON<{ state: AgentManagementState }>(`/agent-management/${encodeURIComponent(agentId)}`, {
        method: 'PUT', body: JSON.stringify({ defaults }),
      }),
    action: (agentId: string, action: string) =>
      fetchJSON<{ state: AgentManagementState }>(`/agent-management/${encodeURIComponent(agentId)}/action`, {
        method: 'POST', body: JSON.stringify({ action }),
      }),
    startGrokSubscription: (agentId: string) =>
      fetchJSON<{ authUrl: string; sessionId: string; state: string; automatic?: boolean }>(`/agent-management/${encodeURIComponent(agentId)}/grok-subscription/start`, {
        method: 'POST', body: JSON.stringify({ automatic: ['localhost','127.0.0.1','[::1]'].includes(location.hostname) }),
      }),
    previewGrokModels: (agentId: string, input: { sessionId: string; callback?: string; cancel?: boolean }) =>
      fetchJSON<{ pending?: boolean; models?: string[]; metadata?: AgentModelMetadata[]; cancelled?: boolean }>(`/agent-management/${encodeURIComponent(agentId)}/grok-subscription/models`, {
        method: 'POST', body: JSON.stringify(input),
      }),
    completeGrokSubscription: (agentId: string, input: { sessionId: string; models: string[]; defaultModel: string; providerId?: string }) =>
      fetchJSON<{ email: string; models: string[]; restarted: boolean; warning?: string; provider: AgentProviderState | null }>(`/agent-management/${encodeURIComponent(agentId)}/grok-subscription/complete`, {
        method: 'POST', body: JSON.stringify(input),
      }),
    startGeminiSubscription: (agentId: string) =>
      fetchJSON<{ authUrl: string; sessionId: string; state: string; automatic?: boolean }>(`/agent-management/${encodeURIComponent(agentId)}/gemini-subscription/start`, {
        method: 'POST', body: JSON.stringify({ automatic: ['localhost','127.0.0.1','[::1]'].includes(location.hostname) }),
      }),
    previewGeminiModels: (agentId: string, input: { sessionId: string; callback?: string; cancel?: boolean }) =>
      fetchJSON<{ pending?: boolean; models?: string[]; metadata?: AgentModelMetadata[]; cancelled?: boolean }>(`/agent-management/${encodeURIComponent(agentId)}/gemini-subscription/models`, {
        method: 'POST', body: JSON.stringify(input),
      }),
    completeGeminiSubscription: (agentId: string, input: { sessionId: string; models: string[]; defaultModel: string; providerId?: string }) =>
      fetchJSON<{ email: string; models: string[]; restarted: boolean; warning?: string; provider: AgentProviderState | null }>(`/agent-management/${encodeURIComponent(agentId)}/gemini-subscription/complete`, {
        method: 'POST', body: JSON.stringify(input),
      }),
    createProvider: (agentId: string, input: { id?: string; name?: string; kind?: string; enabled?: boolean; apiKey?: string; fields?: Record<string, string | boolean | string[] | null> }) =>
      fetchJSON<{ state: AgentManagementState }>(`/agent-management/${encodeURIComponent(agentId)}/providers`, {
        method: 'POST', body: JSON.stringify(input),
      }),
    updateProvider: (agentId: string, providerId: string, input: { name?: string; kind?: string; enabled?: boolean; apiKey?: string; fields?: Record<string, string | boolean | string[] | null> }) =>
      fetchJSON<{ state: AgentManagementState }>(`/agent-management/${encodeURIComponent(agentId)}/providers/${encodeURIComponent(providerId)}`, {
        method: 'PUT', body: JSON.stringify(input),
      }),
    updateProviderStream: (agentId: string, providerId: string, input: { name?: string; kind?: string; enabled?: boolean; apiKey?: string; fields?: Record<string, string | boolean | string[] | null> }, onProgress?: (progress: AgentOperationProgress) => void) =>
      streamProviderOperation(`/agent-management/${encodeURIComponent(agentId)}/providers/${encodeURIComponent(providerId)}/update-stream`, input, 'PUT', onProgress),
    deleteProvider: (agentId: string, providerId: string) =>
      fetchJSON<{ state: AgentManagementState }>(`/agent-management/${encodeURIComponent(agentId)}/providers/${encodeURIComponent(providerId)}`, { method: 'DELETE' }),
    providerAction: (agentId: string, providerId: string, action: string) =>
      fetchJSON<{ state: AgentManagementState }>(`/agent-management/${encodeURIComponent(agentId)}/providers/${encodeURIComponent(providerId)}/action`, {
        method: 'POST', body: JSON.stringify({ action }),
      }),
    providerActionStream: (agentId: string, providerId: string, action: string, onProgress?: (progress: AgentOperationProgress) => void) =>
      streamProviderOperation(`/agent-management/${encodeURIComponent(agentId)}/providers/${encodeURIComponent(providerId)}/action-stream`, { action }, 'POST', onProgress),
    readFile: (agentId: string, path: string, revealSensitive = false) =>
      fetchJSON<{ file: AgentConfigFileContent }>(`/agent-management/${encodeURIComponent(agentId)}/config-file`, {
        method: 'POST', body: JSON.stringify({ path, revealSensitive }),
      }),
    writeFile: (agentId: string, file: { path: string; content: string; expectedContent?: string | null }) =>
      fetchJSON<{ file: AgentConfigFileContent }>(`/agent-management/${encodeURIComponent(agentId)}/config-file`, {
        method: 'PUT', body: JSON.stringify(file),
      }),
    modelConfigs: (agentId: string) =>
      fetchJSON<{ models: AgentModelConfig[] }>(`/agent-management/${encodeURIComponent(agentId)}/model-configs`),
    updateModelConfigs: (agentId: string, models: Array<{
      provider?: string; model: string; contextWindow?: number | null; maxContextWindow?: number | null;
      effectiveContextWindowPercent?: number | null; supportsImages?: boolean | null;
    }>) => fetchJSON<{ models: AgentModelConfig[] }>(`/agent-management/${encodeURIComponent(agentId)}/model-configs`, {
      method: 'PUT', body: JSON.stringify({ models }),
    }),
    updateEnvironment: (agentId: string, environment: { values: Record<string, string>; clear?: string[]; restart?: boolean }) =>
      fetchJSON<{ environment: AgentEnvironmentVariable[] }>(`/agent-management/${encodeURIComponent(agentId)}/environment`, {
        method: 'PUT', body: JSON.stringify(environment),
      }),
    saveSelectedModels: (agentId: string, models: string[], defaultModel: string | null, restart = false) =>
      fetchJSON<{ environment: AgentEnvironmentVariable[] }>(`/agent-management/${encodeURIComponent(agentId)}/selected-models`, {
        method: 'PUT', body: JSON.stringify({ models, defaultModel, restart }),
      }),
  },
  promptEnhancer: {
    config: () => fetchJSON<{ config: PromptEnhancerConfig }>('/prompt-enhancer/config'),
    updateConfig: (config: {
      source?:AiSource;
      enabled?: boolean;
      endpoint?: string;
      model?: string;
      mode?: PromptEnhancerMode;
      context_rounds?: number;
      timeout_ms?: number;
      api_key?: string;
      clear_api_key?: boolean;
    }) => fetchJSON<{ ok: boolean; config: PromptEnhancerConfig }>('/prompt-enhancer/config', {
      method: 'PUT',
      body: JSON.stringify(config),
    }),
    test: () => fetchJSON<{ ok: boolean }>('/prompt-enhancer/test', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
    models: (config: { endpoint?: string; api_key?: string }) => fetchJSON<{ models: string[] }>('/prompt-enhancer/models', {
      method: 'POST',
      body: JSON.stringify(config),
    }),
    enhance: (data: { session_id: string; prompt: string; mode?: PromptEnhancerMode; attachments?: import('./conversation-attachments').ConversationAttachment[] }, signal?: AbortSignal) =>
      fetchJSON<{
        prompt: string;
        warnings?: string[];
        context?: { requested_rounds: number; included_rounds: number };
      }>('/prompt-enhancer/enhance', {
        method: 'POST',
        body: JSON.stringify(data),
        signal,
      }),
  },
  // Per-user UI view state — cross-device sync of open tabs + custom names.
  userState: {
    getAll: () => fetchJSON<{ state: Record<string, unknown> }>('/user-state', { priority: 'high' }),
    set: (key: string, value: unknown) =>
      fetchJSON<{ ok: boolean }>(`/user-state/${encodeURIComponent(key)}`, {
        method: 'PUT',
        body: JSON.stringify({ value }),
      }),
    remove: (key: string) =>
      fetchJSON<{ ok: boolean }>(`/user-state/${encodeURIComponent(key)}`, { method: 'DELETE' }),
  },
  health: () => fetchJSON<{ name: string; version: string; status: string; uptime?: number; reconnecting?: boolean; reconnectTotal?: number; reconnectDone?: number }>('/health'),
  versionCheck: () =>
    fetchJSON<{ current: string; latest: string; name: string; url: string; prerelease: boolean; channel: string; updateAvailable: boolean; unavailable?: boolean }>('/version-check'),
};

// Keep the project context on every explorer operation, including writes.
export function scopeProjectFiles(files: typeof api.files, projectId?: string): typeof api.files {
  if (!projectId) return files;
  return {
    createUploadDirectory: (path, child) => files.createUploadDirectory(path,child,projectId),
    createDirectory: (path) => files.createDirectory(path, projectId),
    list: (path, hidden, _projectId, signal) => signal ? files.list(path, hidden, projectId, signal) : files.list(path, hidden, projectId),
    read: (path, _projectId, options) => options ? files.read(path, projectId, options) : files.read(path, projectId),
    previewUrl: (path) => files.previewUrl(path,projectId),
    preview: (path, signal,_projectId,onFonts) => onFonts?files.preview(path, signal, projectId,onFonts):files.preview(path, signal, projectId),
    upload: (path, file, progress) => files.upload(path, file, progress, projectId),
    export: (path, signal) => files.export(path, signal, projectId),
    write: (path, content, expected) => files.write(path, content, expected, projectId),
    diff: (a, b) => files.diff(a, b, projectId),
    delete: (path) => files.delete(path, projectId),
    rename: (path, name) => files.rename(path, name, projectId),
    move: (src, dest) => files.move(src, dest, projectId),
    copy: (src, dest) => files.copy(src, dest, projectId),
  };
}

// Types
export interface NativeAgentChild {
  id: string;
  parent_id: string | null;
  name: string;
  role: string | null;
  model: string | null;
  status: 'running' | 'completed' | 'failed' | 'interrupted' | 'idle' | 'unknown';
  updated_at: string | null;
}

export interface Session {
  private_knowledge_state?:string;
  shared_history?:string;
  project_name?: string;
  tab_name?: string;
  created_by_user_id?:string|null;
  my_access_level?:SessionAccessLevel|null;
  can_manage_access?:boolean;
  parent_session_id?: string | null;
  native_title?:string|null;
  agent_environment_id?: string | null;
  can_recover_on_open?: boolean;
  agent_account_label?: string;
  recorded_usage?: (Omit<ConversationInterval,'shared_messages'> & { costs?: ConversationCostEstimate[] }) | null;
  id: string;
  project_id: string | null;
  task: string;
  status: 'pending' | 'launching' | 'running' | 'completed' | 'failed' | 'cancelled' | 'detached' | 'released';
  pid: number | null;
  started_at: string | null;
  completed_at: string | null;
  exit_code: number | null;
  created_at: string;
  updated_at?: string;
  last_activity_at?: string | null;
  content_summary?: string | null;
  platform_only_deletion?: boolean;
  record_deletion?: 'pending' | 'failed';
  record_deletion_error?: string;
  tab_closed?: true;
  stop_reason?: 'memory_pressure';
  cli_type?: string;
  agent_id?:string|null;native_session_id?:string|null;agent?:AgentDescriptor;
  mode?: 'session' | 'terminal';
  claude_session_id?: string | null;
  codex_session_id?: string | null;
  agent_runtime?: {
    source: string; session_id: string | null;
    state: 'ready' | 'running' | 'idle' | 'waiting_for_input' | 'interrupted' | 'failed' | 'unknown';
    last_activity_at: string | null; last_turn_ended_at?:string|null; observed_at: string; reason: string;
    compaction?:import('./agents').AgentCompaction|null;
    pending_question_count?: number;
    completed_turn_id?:string;
    ignored_question_ids?:string[];
    submitted_question_ids?:string[];queued_answer_count?:number;
    pending_questions?: Array<{id:string;questions:NonNullable<ConversationMessage['async_questions']>;timestamp:string|null;turn_id?:string}>;
  };
  // Live process-state (present when the session has an active in-memory tracker).
  processState?: 'busy' | 'idle' | 'waiting_for_input';
  promptType?: 'choice' | 'confirmation' | 'text' | null;
  isPermission?: boolean;
}

export type ScheduleKind = import('../../../server/src/shared/schedule').ScheduleKind;
export type ScheduledTargetType = 'existing' | 'new';
export type ScheduledNewMode = 'session' | 'terminal';

export type ScheduledTaskCondition =
  | { type: 'time_after'; value: string }
  | { type: 'time_range'; value: { start: string; end: string } }
  | { type: 'weekday'; value: 'workday' | 'weekend' }
  | { type: 'target_idle'; value: boolean }
  | { type: 'quota_below' | 'successes_today' | 'failures_today' | 'completed_today' | 'execution_failures_today'; value: number };
export interface ScheduledConditionGroup {
  operator: 'and' | 'or';
  conditions: Array<ScheduledTaskCondition | ScheduledConditionGroup>;
}

export interface ScheduledProgram {
  platform_api?:boolean|'read';
  execution_project_id?:string;
  runtime:'python'|'node'|'shell'|'workflow';
  steps?:WorkflowStage[];
  script?:string;source?:string;args?:string[];cwd?:string;interpreter?:string;timeout?:number;
  display?:'each';
  notify?:'never'|'alerts'|'always';channel_notify?:boolean;
  analyze?:'never'|'alerts'|'signal'|'always';
}
export type WorkflowStage = {name:string;depends_on?:number[];when?:'success'|'always';timeout?:number} & (
  {runtime:'ai'; prompt:string} | (Pick<ScheduledProgram,'platform_api'|'script'|'source'|'args'|'cwd'|'interpreter'> & {runtime:'python'|'node'|'shell'})
);
export interface StageReceipt {
  input?:string;depends_on?:number[];
  name:string;runtime:WorkflowStage['runtime'];status:'pending'|'running'|'queued'|'success'|'failed'|'stopped'|'skipped';
  started_at?:string;finished?:string;
  output?:ProgramResult & {stdout:string;stderr:string};
}
type ProgramCell=string|number|boolean|null;
export type ProgramBlock=
 | {type:'markdown'|'text'|'code'|'log';text:string;language?:string}
 | {type:'metrics';items:{label:string;value:ProgramCell;unit?:string}[]}
 | {type:'table';columns:string[];rows:ProgramCell[][]}
 | {type:'chart';title?:string;labels:string[];values:number[]}
 | {type:'file'|'image';name:string;index:number};
export interface ProgramLogEntry {
  seq:number; at:number; stream:'stdout'|'stderr'; text:string;
}
export interface ProgramLogPage {
  entries:ProgramLogEntry[]; first:number; next:number; more:boolean; reset:boolean; truncated:boolean;
}
export interface ProgramResult {
  log_bytes?:number; log_error?:string; stdout_truncated?:boolean; stderr_truncated?:boolean;
  summary:string;level:string;content:ProgramBlock[];duration_ms:number;exit_code:number|null;
  channel?:string;recovery?:boolean;steps?:StageReceipt[];failure?:string;
}
export interface ProgramMessage {
  task_id:string;id:string;name:string;published_at:string;finished:string;started_at:string;
  trigger?:ScheduledTaskRun['trigger'];scheduled_for?:string;
  status:ScheduledTaskRun['status'];analysis?:string;result:ProgramResult;
}

export type ScheduleNotice={
  site:'never'|'alerts'|'always';
  channel:'never'|'always'|'alerts'|'custom'|'smart'|'signal';
  content:'result'|'summary'|'status';
  condition?:string;recipient_ids?:string[];
};
export interface ScheduledTaskInput {
  notification?:ScheduleNotice|null;
  program?:ScheduledProgram|null;
  project_id: string | null;
  name: string;
  prompt: string;
  schedule_kind: ScheduleKind;
  missed_policy?: 'latest'|'skip';
  schedule_value: string;
  timezone: string;
  target_type: ScheduledTargetType;
  target_session_id?: string | null;
  new_mode?: ScheduledNewMode | null;
  new_cli_type?: string | null;
  new_environment_id?: string | null;
  new_model_preference?: AgentModelPreference | null;
  inactive_policy?: 'resume' | 'fail';
  stop_at?: string | null;
  daily_stop_time?: string | null;
  daily_start_time?: string | null;
  daily_end_time?: string | null;
  start_conditions?: ScheduledConditionGroup | null;
  daily_stop_conditions?: ScheduledConditionGroup | null;
  condition_unmet_policy?: 'wait' | 'skip';
  max_successful_runs?: number | null;
  quota_remaining_below?: number | null;
  max_consecutive_failures?: number | null;
  stop_on_target_unavailable?: boolean;
  enabled?: boolean;
}

export interface ScheduledTask extends Omit<ScheduledTaskInput, 'enabled'> {
  id: string;
  user_id: string;
  enabled: number;
  next_run_at: string | null;
  daily_stop_at: string | null;
  daily_paused_until?: string | null;
  daily_pause_reason?: string | null;
  waiting_reason?: string | null;
  successful_runs: number;
  consecutive_failures: number;
  last_quota_remaining: number | null;
  stopped_at: string | null;
  stop_reason: string | null;
  latest_run?: {business_level?:string|null;deliveries?:string[];id:string;status:ScheduledTaskRun['status'];started_at:string;state:NonNullable<ScheduledTaskRun['execution']>['state']|null}|null;
  last_run_at: string | null;
  last_status: 'success' | 'queued' | 'unknown' | 'failed' | 'stopped' | 'skipped' | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface ScheduledTaskRun {
  notice_reason?:string|null;
  delivery_details?:Array<{id:string;name:string|null;status:string;error:string|null;sent_at:string|null}>;
  execution?:{state:'unconfirmed'|'running'|'retrying'|'completed'|'failed';client_id:string;native_id?:string;turn_id?:string;message_id?:string;input_id?:string};
  deliveries?:string[];
  observation?:string|null;
  business_level?:string|null;
  name?:string;summary?:string;result?:ProgramResult;stdout?:string;stderr?:string;analysis?:string;finished?:string;
  id: string;
  task_id: string;
  trigger: 'scheduled' | 'manual';
  scheduled_for: string;
  status: 'running' | 'success' | 'queued' | 'unknown' | 'failed' | 'stopped' | 'skipped';
  session_id: string | null;
  error: string | null;
  started_at: string;
  completed_at: string | null;
}

export interface GrokAllowanceResponse {allowance:{usedPercent:number;remainingPercent:number;resetsAt:number;checkedAt:string}}
export interface AgentQuotaResponse {quota:AgentWeeklyQuota|null;reason?:'not_applicable';message?:string}
export interface AgentWeeklyQuota {
  stale?: boolean;
  usedPercent: number;
  remainingPercent: number;
  windowDurationMins: number;
  resetsAt: number | null;
  planType: string | null;
  checkedAt: string;
}
export type CodexWeeklyQuota=AgentWeeklyQuota;


export interface AdminMonitorSession {
  id: string;
  project_id: string | null;
  task: string;
  status: string;
  mode: 'session' | 'terminal' | null;
  cli_type: string | null;
  created_by_user_id: string;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  last_activity_at: string | null;
  last_output: string | null;
  last_output_at?: string | null;
  agent_state?: 'ready' | 'running' | 'idle' | 'waiting_for_input' | 'interrupted' | 'failed' | null;
  agent_state_reason?: string | null;
  memory_source?: 'cgroup' | 'rss' | null;
  root_pid: number | null;
  process_count: number | null;
  memory_bytes: number | null;
  process_state: 'busy' | 'idle' | 'waiting_for_input' | null;
  prompt_type: 'choice' | 'confirmation' | 'text' | null;
  choices: string[] | null;
  is_permission: boolean;
}

export interface AdminMonitorProject {
  id: string | null;
  name: string;
  path: string | null;
  is_open: boolean;
  is_active: boolean;
  custom_name: string | null;
  state_updated_at: string | null;
  tabs: AdminMonitorTab[];
  sessions: AdminMonitorSession[];
}

export interface AdminMonitorTab {
  id: string;
  name: string;
  kind: 'session';
  is_active: boolean;
}

export interface AdminMonitorUser extends AuthUser {
  online: boolean;
  presence?:AdminMonitorPresence;
  login_sessions?:AdminMonitorLogin[];
  last_seen_at: string | null;
  active_sessions: number;
  open_projects: number;
  memory_bytes: number | null;
  memory_sampled_sessions?: number;
  tab_quota_used?: number | null;
  projects: AdminMonitorProject[];
}

export interface AdminMonitorPresence {
  state:'online'|'offline'|'unresponsive';
  connections:number;
  last_heartbeat_at:string|null;
}
export interface AdminMonitorLogin {
  login_at:string;
  last_seen_at:string;
  login_ip:string|null;
  last_ip:string|null;
  user_agent:string|null;
  presence:AdminMonitorPresence;
}

export type ResourceBreakdown =
 | {kind:'cpu'|'memory';rows:Array<{pid:number;user:string;program:string;cpu_percent:number|null;memory_bytes:number}>;partial:boolean;cpu_method:'sampled'|'ps_average';sampled_at:string}
 | {kind:'disk';rows:Array<{path:string;bytes:number}>;partial:boolean;mount:string;path:string;sampled_at:string;cached?:boolean};

export interface AdminMonitorResponse {
  generated_at: string;
  login_session_policy?:{idle_ttl_days:number};
  server_resources: {
    sampled_at: string;
    hostname: string;
    uptime_seconds: number;
    cpu: {
      usage_percent: number;
      core_count: number;
      load_average_1m: number;
    };
    memory: {
      total_bytes: number;
      used_bytes: number;
      available_bytes: number;
      usage_percent: number;
      reliable?: boolean;
    };
    disk: {
      total_bytes: number;
      used_bytes: number;
      available_bytes: number;
      usage_percent: number;
      mount: string;
    } | null;
  };
  active_users: number;
  active_sessions: number;
  total_memory_bytes: number | null;
  memory_sampled_sessions?: number;
  users: AdminMonitorUser[];
}

export interface ClaudeHistoryItem {
  uuid: string;
  title: string;
  startTime: string | null;
  lastActivity: number;
  sizeBytes: number;
  model: string | null;
  /** Set when an AgentManager session is currently bound to this conversation. */
  liveSessionId: string | null;
  liveStatus: string | null;
}

export interface Event {
  id: number;
  session_id: string | null;
  type: string;
  tool_name: string | null;
  data: string | null;
  timestamp: string;
}

export type AgentArtifact={path:string;name:string;size:number;modified:string};
export interface Project {
  agent_catalog?:AgentDescriptor[];
  owner_id?: string | null;
  owner?: { id: string; username: string; display_name: string } | null;
  id: string;
  name: string;
  path: string;
  description: string | null;
  color: string;
  created_at: string;
  updated_at?: string;
  tool_access?: ProjectToolPermissions | null;
}

export interface SessionClient { id: string; label: string; }

export interface ProjectToolPermissions {
  access_level?:SessionAccessLevel|null;
  session_clients: string[];
  can_session: boolean;
  can_terminal: boolean;
}

export interface ProjectUserAccess extends ProjectToolPermissions {
  user_id: string;
  username: string;
  display_name: string;
  role: 'admin' | 'member';
  owner_id?: string | null;
  granted_by?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface FileLineWindow {
  firstLine: number;
  lastLine: number;
  targetLine: number;
}
export type SessionAccessLevel='read'|'write'|'delete';
export interface TabUserAccess {user_id:string;username:string;display_name:string;level:SessionAccessLevel;effective_level:SessionAccessLevel|null;granted_by:string|null;created_at:string;updated_at:string}

export type FilePreviewType = 'text' | 'pdf' | 'word' | 'presentation' | 'spreadsheet' | 'csv' | 'image' | 'drawio' | 'video' | 'audio';

export interface FileEntry {
  name: string;
  type: 'file' | 'directory';
  size: number;
  extension: string;
  modified_at?: string;
}

export interface GitStatus {
  branch: string;
  ahead: number;
  behind: number;
  files: GitFileStatus[];
  remoteUrl: string | null;
}

export interface GitFileStatus {
  x: string; // index status
  y: string; // worktree status
  path: string;
}

export interface GitCommit {
  hash: string;
  author: string;
  date: string;
  message: string;
}

export interface CommitFile {
  status: string;
  path: string;
}

export interface GitBranch {
  name: string;
  current: boolean;
  remote: boolean;
  tracking?: string;
}



export interface SkillSummary {
  name: string;
  dirName: string;
  description: string;
  fileCount: number;
  path: string; // absolute path to the skill directory (for FileExplorer)
  updated_at?: string;
}
export interface SkillGroup {
  key: string;
  tool: string;
  toolLabel: string;
  scope: string;
  label: string;
  dir: string;
  readOnly: boolean;
  skills: SkillSummary[];
}

export type SkillMarketplaceProviderId = 'clawhub' | 'skills.sh';
export interface PlatformSkill {
  id: string;
  source: 'builtin' | 'personal' | 'project' | 'platform' | 'private-project' | 'private-platform';
  name: string;
  description: string;
  entry: 'SKILL.md';
  updated_at?: string;
  agent_read_count?: number;
  owner_id?: string;
  owner_name?: string;
}

export interface SkillMarketplaceResult {
  id: string;
  provider: SkillMarketplaceProviderId;
  providerLabel: string;
  skillId?: string;
  slug: string;
  name: string;
  description: string;
  author: string | null;
  downloads: number;
  installs: number | null;
  version: string | null;
  url: string;
  featured: boolean;
  official: boolean;
  installed: boolean;
}

export interface SkillMarketplaceProviderStatus {
  id: SkillMarketplaceProviderId;
  label: string;
  enabled: boolean;
  ok: boolean;
  message?: string;
}

export interface SkillMarketplaceSearchResponse {
  query: string;
  skills: SkillMarketplaceResult[];
  providers: SkillMarketplaceProviderStatus[];
}

export interface BrowseResult {
  path: string;
  parent: string | null;
  folderName: string;
  dirs: { name: string; path: string; hasChildren: boolean }[];
}

export interface Task {
  id: string;
  project_id: string | null;
  title: string;
  description: string | null;
  priority: number;
  status: 'queued' | 'running' | 'completed' | 'failed';
  session_id: string | null;
  created_at: string;
}


export interface UsageTariff {model:string; multiplier:number; rates:ApiTokenRates}
export interface UsageTariffGroup extends UsageTariff {
  requests:number;
  tokens:{input:number;cache:number;output:number;reasoning:number|null;write5:number;write60:number};
}
export interface ConversationCostEstimate {tariffs?:UsageTariffGroup[];amount:number|null;unit:string;complete:boolean;rate_date?:string;basis?:string;breakdown?:{input:number;cache:number;output:number;reasoning:number|null}}
export interface ConversationInterval {coverage?:StatisticsCoverage;reasons?:StatisticsReason[];cost?:ConversationCostEstimate|null;tokens:Record<string,number|null>|null;requests:number;tool_calls:number;tool_rounds:number;complete:boolean;shared_messages:number;shared_reference?:boolean;unassigned?:ConversationInterval}
interface DailyUsageTotals {
  usage: ConversationInterval & { costs?: ConversationCostEstimate[] };
  estimated_credits: number | null;
  estimated_credits_complete: boolean;
}
export type DailyUsageDimension = 'model' | 'project' | 'engine';
export interface DailyUsageGroup extends DailyUsageTotals {
  binding_aliases?: string[];
  external_usage?: ExternalProjectUsage;
  key: string | null;
  name: string;
  estimated_api_costs: Array<Pick<ConversationCostEstimate,'unit'|'amount'|'complete'>>;
  estimated_quota_percent?: number | null;
  children: DailyUsageGroup[];
  channels?: DailyUsageGroup[];
  agents?: DailyUsageGroup[];
}
export interface DailyUserUsage extends DailyUsageTotals {
  quota_by_engine?: Array<{environment_id:string;name:string;estimated_quota_percent:number|null}>;
  reconciliation?: {projects?:Array<{account:string;project:string;requests:number;total_usd:number;mine_usd:number;others_usd:number;pending_usd:number;pending_requests:number}>;assigned:number; copies?:number; missing_project:number; unassigned:number; unassigned_tokens:number|null; inherited:number};
  start_at: string;
  end_at: string;
  estimated_quota_percent?: number | null;
  breakdown?: {dimensions: DailyUsageDimension[]; rows: DailyUsageGroup[]};
  engines?: Array<DailyUsageTotals & {
    environment_id:string;
    name:string;
    estimated_api_costs?: Array<Pick<ConversationCostEstimate,'unit'|'amount'|'complete'>>;
    estimated_quota_percent?: number | null;
  }>;
}
export interface ConversationConclusion extends ConversationInterval {start_at:string|null;end_at:string|null;elapsed_ms:number|null}
export interface BoundaryUsage {
  tokens?:Record<string,number|null>;
  requests?:number;
  tool_calls?:number;
  before_tokens:number|null;
  after_tokens:number|null;
  total_tokens:number|null;
  complete:boolean;
  costs:ConversationCostEstimate[];
  estimated_quota_percent?:number|null;
}
export interface ConversationArchivePage {
  state:'ready'|'pending'|'failed';
  before:string|null;
  rows:Array<{id:string;timestamp:string|null} & (
    {kind:'new'|'brief'|'switch'|'compact';duration_ms?:number|null;before_tokens?:number|null;after_tokens?:number|null;before_window?:number;after_window?:number;usage?:BoundaryUsage} | {kind:'user'|'progress'|'final';text:string;client_id?:string;statistics?:ConversationStatistics}
  )>;
}

export interface ConversationMessage {
  startup_kind?: import('../../../server/src/shared/conversation-context').StartupKind;
  injected_context?: string;
  channel_record?:{channel_time_ms?:number|null;status?:string; error?:string|null; quote?:{text?:string|null; images?:import('./platform-ai').AiAttachment[]}; report?:{status:string; error:string|null; content:string|null; delivered_content?: string | null}; images?:Array<{id:string;status:string;mime:string;bytes:number;error:string|null}>}; usage?:Record<string,number|null>;batch?:Array<{text:string;attachments:ConversationAttachment[]}>;statistics?:ConversationStatistics;id:string;role:'user'|'assistant';text:string;timestamp:string|null;turn_id?:string;streaming?:boolean;queued?:boolean;phase?:'commentary'|'final'|'error';content_blocks?:Array<{type:'text';index:number;text:string}|{type:'thinking';index:number;text:string}|{type:'tool_use';index:number;id:string;name:string;input:unknown;status:'running'|'completed'|'failed';result?:string;is_error?:boolean}>;presentation?:'compaction_summary';compaction?:{usage?:BoundaryUsage;before_tokens:number|null;after_tokens:number|null;before_window?:number;after_window?:number;duration_ms:number|null;replaces_message_id?:string};error?:{code?:string;will_retry:boolean};client_id?:string;input_source?:{kind:string;label:string};native_client_id?:string;sequence?:number;attachments?:ConversationAttachment[];generated_image?:{path:string;name:string;source_path?:string};async_questions?:Array<{id?:string;title:string;options:string[]|null}>;question_replies?:Array<{question_id:string;question:string;answer:string}>}
export interface ConversationProgressSegment {last_request_at?:string;coverage?:StatisticsCoverage;reasons?:StatisticsReason[];cost?:ConversationCostEstimate|null;id:string;start_at:string|null;end_at:string|null;elapsed_ms:number|null;end_reason:'input'|'compact'|'completed'|'interrupted'|'unknown'|null;tokens:Record<string,number|null>|null;requests:number;tool_calls:number;tool_rounds:number;complete:boolean;unassigned?:ConversationInterval}
interface RequestTokenEdges { first_input_tokens?:number|null; last_total_tokens?:number|null }
export interface ConversationStatistics extends RequestTokenEdges {coverage?:StatisticsCoverage;reasons?:StatisticsReason[];cost?:ConversationCostEstimate|null;sequence:number;item_at?:string|null;progress_id?:string;revision?:number;message_id?:string;turn_id:string;tokens:Record<string,number|null>|null;requests:number;tool_calls:number;tool_rounds:number;complete:boolean;interval?:ConversationInterval;segment?:ConversationProgressSegment;conclusion?:ConversationConclusion}
export interface ConversationProgressStatistics extends RequestTokenEdges {turn_id:string;revision?:number;tokens:Record<string,number|null>|null;requests:number;tool_calls:number;tool_rounds:number;complete:boolean;cost?:ConversationCostEstimate|null;segment?:ConversationProgressSegment;step?:ConversationInterval&{segment_id:string;after_message_id:string|null;after_sequence:number|null;start_at:string|null}}
export type ConversationContextBreakdown = import('../../../server/src/shared/context-breakdown').ContextBreakdown<ConversationControlsData['usage']>;
export interface ConversationUsageUpdate {native_id:string;usage:NonNullable<ConversationControlsData['usage']>;observed_at:string;/** Browser receive time of this frame; observed_at only identifies the native usage receipt. */received_at?:number}
export interface SessionEnvironment {
  auth_mode?:'account'|'api'|'grok'|'gemini'|null;
  id:string;
  name:string;
  kind:string;
  enabled:boolean;
  can_control?:boolean;
  provider?:string;
}
export interface CodexEnvironment extends SessionEnvironment {binding_aliases?:string[];launch_models?:string[];api_key_id?:string;kind:'native'|'provider'|'account';subscription_plan?:string|null;balance_group?:string|null;wallet_key_id?:string;source?:'managed_host'|'managed_provider'|'system_user';allowed_user_ids:string[]|null;connection?:{username:string;port:number;identityFile:string;codexCommand:string;codexHome:string;authMethod?:'key'|'password';password?:string;passwordConfigured?:boolean}}
export interface WalletUsage {
 requests?:number;inputTokens?:number;outputTokens?:number;cacheReadTokens?:number;cacheWriteTokens?:number;
 totalTokens?:number;cost?:number;actualCost?:number;accountCost?:number;
}
export interface WalletStatistics {
 averageDurationMs?:number;todayCost?:number;totalCost?:number;todayCacheWriteTokens?:number;totalCacheWriteTokens?:number;
 dailyUsage?:(WalletUsage & {date:string})[];modelStats?:(WalletUsage & {model:string})[];
 grantedBalance?:number;toppedUpBalance?:number;groupRate?:number;
 resolvedRate?:number;peakRateEnabled?:boolean;rateObservedAt?:string;
}
export interface CodexEngineBalance extends WalletStatistics {rateLimits?:{window:'5h'|'1d'|'7d';limit:number;used:number;remaining:number;resetAt?:string}[];keyName?:string;groupName?:string;accountName?:string;planName?:string;expiresAt?:string;valid?:boolean;todayInputTokens?:number;todayOutputTokens?:number;todayCacheReadTokens?:number;totalInputTokens?:number;totalOutputTokens?:number;totalCacheReadTokens?:number;rpm?:number;tpm?:number;upstreamStatus?:'active'|'disabled'|'quota_exhausted'|'expired';todayTokens?:number;totalTokens?:number;totalRequests?:number;quotaLimit?:number;quotaUsed?:number;concurrency?:number;upstreamRate?:number;auth_mode:'account'|'api'|null;groupKey?:string;origin?:string;status:'available'|'unavailable'|'unsupported'|'stale';amount?:number;currency?:string;mode?:string|null;todayActualCost?:number|null;todayRequests?:number|null;totalActualCost?:number|null;checkedAt?:string|null;error?:string|null}
export interface ProviderUsageTab {id:string;user_id:string|null;username:string;project_id:string|null;project_name:string;name:string;status:string;native_id:string|null;model:string|null;busy:boolean|null}
export interface EnvironmentCheck {stage:string;ok:boolean;message:string}
export interface EnvironmentPreflight {ok:boolean;checks:EnvironmentCheck[];models?:ConversationControlsData['models']}
export interface AgentModelPreference {service_tier?:string;model:string;effort:string;provider?:string}
type ApiTokenRates={input:number;cached:number|null;output:number;cache_write_5m?:number;cache_write_1h?:number};
export interface ConversationTabUsage {total_tokens:number|null;costs:ConversationCostEstimate[];complete:boolean}
export interface EngineTarget {id:string; label:string; environments:Array<{id:string;name:string;default_model?:string}>}
interface EngineModel {model_id:string;reasoning_efforts:string[];default_reasoning_effort?:string}
export interface EngineTransfer {
  expected_agent_id:string; expected_native_id:string; agent_id:string; environment_id:string;
  model_id:string; reasoning_effort?:string; mode:'full'|'brief'|'empty';
}
export interface ConversationControlsData {
  engine_targets?:EngineTarget[];
  account_target?:{current:string;name?:string;environments:EngineTarget['environments']};
  engine_transfer?:{source_label:string;mode:EngineTransfer['mode'];history_bytes:number};
  supports_model_recovery?:boolean;supports_fresh_model?:boolean;
  agent?:AgentDescriptor;can_edit_features?:Partial<Record<import('./agents').AgentFeature,boolean>>;
  engine_version?:string|null;installed_cli_version?:string|null;git?:{branch:string;changes:number}|null;state?:string|null;
  model:string|null;effort:string|null;provider:string|null;cwd:string|null;cli_version:string|null;permission:string|null;approval:string|null;service_tier:string|null;
  usage:{costs?:ConversationCostEstimate[];total:Record<string,number|null>;last:Record<string,number|null>;window:number|null;window_source?:'catalog'}|null;
  limits:Array<{used_percent:number;minutes:number;resets_at:number|null}>;
  models:Array<DetectedAgentModel & {max_output_tokens?:number|null;input_modalities?:string[]}>;
  pending_status?:'saved'|'submitted'|null;can_edit:boolean;loaded:boolean;pending:AgentModelPreference|null;warning:string|null;native_id:string;checked_at:string;usage_observed_at:string|null;
}
export interface ConversationPage {
  context_before?:string;
  metadata?:SessionMetadata|null;cache_drops?:SessionCacheDrop[];
  startup_context?:ConversationMessage[];
  managed_knowledge_context?:ConversationMessage;
  artifact_directory?:string;
  messages:ConversationMessage[];statistics?:ConversationStatistics[];has_more:boolean;reset:boolean;available:boolean;generation:string|null;
  agent?:AgentDescriptor;agent_id?:string;native_session_id?:string|null;session_id:string;session_status:Session['status'];session_active:boolean;native_id:string|null;
  runtime:Session['agent_runtime']|null;
  interaction:{processState:'busy'|'idle'|'waiting_for_input';promptType:'choice'|'confirmation'|'text'|null;isPermission:boolean;choices:string[]|null}|null;
}

export interface SessionStateResponse {
  sessionId: string;
  processState: 'busy' | 'idle' | 'waiting_for_input';
  lastActivity: number;
  promptType: 'choice' | 'confirmation' | 'text' | null;
  choices: string[] | null;
}

export interface CodexAccountDetails {
  id:string;system_user?:string|null;checked_at:string;executable:string|null;version:string|null;home:string|null;
  engine:{state:string;pid:number|null};
  authentication:{status:string;type:string|null;email:string|null;plan:string|null};
  config:{path:string|null;exists:boolean;notice:string|null};
  settings:Record<string,string|null>;
  models:Array<AgentModelMetadata & {model:string;name?:string;description?:string;defaultEffort?:string;efforts?:Array<{value:string;description:string}>;service_tiers?:Array<{id:string;name:string;description:string}>;default_service_tier?:string|null}>;
}
import type { SessionCacheDrop, SessionMetadata, SessionMetadataDetails, SessionUsageIntervalPage, UsageReportPage, UsageReportQuery, StatisticsCoverage, StatisticsReason } from './session-metadata';

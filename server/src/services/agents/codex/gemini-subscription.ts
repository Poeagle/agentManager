import { listenForGrokLogin } from './grok-loopback.js';
import { createHash, randomBytes } from 'crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getDb } from '../../../db/index.js';
import { openAgentSecret, sealAgentSecret } from '../management-store.js';
import type { AgentProviderInput } from '../types.js';

export type GeminiOAuthClient = { clientId: string; clientSecret: string };

const installedOauthFiles = [
  '/opt/homebrew/lib/node_modules/@google/gemini-cli/node_modules/@google/gemini-cli-core/dist/src/code_assist/oauth2.js',
  '/usr/local/lib/node_modules/@google/gemini-cli/node_modules/@google/gemini-cli-core/dist/src/code_assist/oauth2.js',
];

/** Read the desktop client from an installed Gemini CLI build. The values stay on this machine. */
export function readGeminiCliOAuthClient(source: string): GeminiOAuthClient | null {
  const clientId = /OAUTH_CLIENT_ID\s*=\s*'([^']+)'/.exec(source)?.[1]?.trim() ?? '';
  const clientSecret = /OAUTH_CLIENT_SECRET\s*=\s*'([^']+)'/.exec(source)?.[1]?.trim() ?? '';
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export function resolveGeminiOAuthClient(env: NodeJS.ProcessEnv = process.env, readFile: (path: string) => string = path => readFileSync(path, 'utf8')): GeminiOAuthClient {
  const clientId = env.GEMINI_OAUTH_CLIENT_ID?.trim() ?? '';
  const clientSecret = env.GEMINI_OAUTH_CLIENT_SECRET?.trim() ?? '';
  if (clientId && clientSecret) return { clientId, clientSecret };
  const paths = [env.GEMINI_CLI_OAUTH_FILE, ...installedOauthFiles, join(homedir(), '.npm-global/lib/node_modules/@google/gemini-cli/node_modules/@google/gemini-cli-core/dist/src/code_assist/oauth2.js')]
    .filter((path): path is string => !!path?.trim());
  for (const path of paths) {
    try {
      const parsed = readGeminiCliOAuthClient(readFile(path));
      if (parsed) return parsed;
    } catch { /* try the next installed copy */ }
  }
  throw oauthError(400, '未找到 Gemini 登录客户端。请安装 Gemini CLI，或设置 GEMINI_OAUTH_CLIENT_ID 与 GEMINI_OAUTH_CLIENT_SECRET。');
}
export const geminiAuthorizeUrl = 'https://accounts.google.com/o/oauth2/v2/auth';
export const geminiTokenUrl = 'https://oauth2.googleapis.com/token';
export const geminiCodeAssistBase = 'https://cloudcode-pa.googleapis.com/v1internal';
export const geminiRedirectUri = 'http://127.0.0.1:56122/oauth2callback';
export const geminiScope = [
  'https://www.googleapis.com/auth/cloud-platform',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/userinfo.profile',
].join(' ');

const sessionTtlMs = 30 * 60 * 1000;
const refreshSkewMs = 5 * 60 * 1000;
const oauthTimeoutMs = 30_000;
const clientMetadata = {
  ideType: 'IDE_UNSPECIFIED',
  platform: 'PLATFORM_UNSPECIFIED',
  pluginType: 'GEMINI',
};

type JsonObject = Record<string, any>;

export type GeminiSubscriptionCredential = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  email: string;
  projectId: string;
  tierId: string;
  tierName: string;
};

type OAuthSession = {
  state: string;
  verifier: string;
  client: GeminiOAuthClient;
  owner?: string;
  listener?: Awaited<ReturnType<typeof listenForGrokLogin>>;
  timer?: NodeJS.Timeout;
  callback?: string;
  wake?: () => void;
  credential?: GeminiSubscriptionCredential;
  models?: string[];
  busy?: boolean;
  createdAt: number;
};

type TokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  id_token?: string;
  error?: string;
};

type Tier = { id?: string; name?: string; isDefault?: boolean };
type LoadResponse = {
  currentTier?: Tier;
  paidTier?: Tier;
  allowedTiers?: Tier[];
  cloudaicompanionProject?: string;
  ineligibleTiers?: Array<{ reasonCode?: string; reasonMessage?: string; validationUrl?: string }>;
};

const sessions = new Map<string, OAuthSession>();

export function resetGeminiOAuthSessions(): void {
  for (const id of sessions.keys()) closeLogin(id);
}

export function geminiCredentialKey(providerId: string): string {
  return `agent_management_codex_gemini_oauth:${providerId}`;
}

function credentialPurpose(providerId: string): string {
  return `codex-gemini-oauth:${providerId}`;
}

function base64Url(bytes: Buffer): string {
  return bytes.toString('base64url');
}

function randomToken(bytes: number): string {
  return base64Url(randomBytes(bytes));
}

function pruneSessions(now: number): void {
  for (const [id, session] of sessions) {
    if (now - session.createdAt > sessionTtlMs) closeLogin(id);
  }
}

export function isGeminiCodeAssist(endpoint: string): boolean {
  try {
    return new URL(endpoint).hostname.toLowerCase() === 'cloudcode-pa.googleapis.com';
  } catch {
    return false;
  }
}

function oauthError(status: number, message: string): Error {
  return Object.assign(Error(message), { statusCode: status });
}

export function buildGeminiAuthorizeUrl(input: { state: string; challenge: string; client: GeminiOAuthClient }): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: input.client.clientId,
    redirect_uri: geminiRedirectUri,
    scope: geminiScope,
    state: input.state,
    access_type: 'offline',
    prompt: 'consent',
    code_challenge: input.challenge,
    code_challenge_method: 'S256',
  });
  return `${geminiAuthorizeUrl}?${params.toString()}`;
}

export function startGeminiOAuth(now = Date.now(), client = resolveGeminiOAuthClient()): { authUrl: string; sessionId: string; state: string } {
  pruneSessions(now);
  if (sessions.size >= 64) throw oauthError(429, '登录请求过多，请稍后重试');
  const verifier = randomToken(32);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomToken(16);
  const sessionId = randomToken(16);
  const timer = setTimeout(() => closeLogin(sessionId), sessionTtlMs);
  timer.unref();
  sessions.set(sessionId, { state, verifier, client, createdAt: now, timer });
  return { authUrl: buildGeminiAuthorizeUrl({ state, challenge, client }), sessionId, state };
}

export function parseGeminiCallback(raw: string): { code: string; state: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = trimmed.startsWith('?') || !trimmed.includes('://')
      ? new URL(`http://127.0.0.1/oauth2callback${trimmed.startsWith('?') ? trimmed : `?${trimmed}`}`)
      : new URL(trimmed);
  } catch {
    return null;
  }
  const code = parsed.searchParams.get('code')?.trim() ?? '';
  const state = parsed.searchParams.get('state')?.trim() ?? '';
  if (!code || !state) return null;
  return { code, state };
}

function emailFromIdToken(idToken: string | undefined): string {
  if (!idToken) return '';
  const payload = idToken.split('.')[1];
  if (!payload) return '';
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { email?: unknown };
    return typeof claims.email === 'string' ? claims.email : '';
  } catch {
    return '';
  }
}

async function requestToken(body: URLSearchParams, fetchImpl: typeof fetch): Promise<TokenResponse> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), oauthTimeoutMs);
  timeout.unref?.();
  try {
    const response = await fetchImpl(geminiTokenUrl, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body,
      redirect: 'error',
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({})) as TokenResponse;
    if (!response.ok || !payload.access_token) {
      const code = typeof payload.error === 'string' ? payload.error : String(response.status);
      throw oauthError(502, `Gemini 订阅登录失败 (${code})`);
    }
    return payload;
  } finally {
    clearTimeout(timeout);
  }
}

async function readEmail(accessToken: string, fetchImpl: typeof fetch): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), oauthTimeoutMs);
  timeout.unref?.();
  try {
    const response = await fetchImpl('https://www.googleapis.com/oauth2/v2/userinfo', {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) return '';
    const payload = await response.json() as { email?: unknown };
    return typeof payload.email === 'string' ? payload.email : '';
  } catch {
    return '';
  } finally {
    clearTimeout(timeout);
  }
}

function credentialFromToken(payload: TokenResponse, previous: GeminiSubscriptionCredential | undefined, email: string, now: number): GeminiSubscriptionCredential {
  const refreshToken = payload.refresh_token?.trim() || previous?.refreshToken || '';
  if (!payload.access_token || !refreshToken) throw oauthError(502, 'Gemini 订阅登录未返回可用凭证');
  const expiresIn = Number(payload.expires_in);
  return {
    accessToken: payload.access_token,
    refreshToken,
    expiresAt: now + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 3600_000),
    email: email || previous?.email || '',
    projectId: previous?.projectId || '',
    tierId: previous?.tierId || '',
    tierName: previous?.tierName || '',
  };
}

function closeLogin(id: string) {
  const session = sessions.get(id);
  if (!session) return;
  sessions.delete(id);
  clearTimeout(session.timer);
  session.listener?.close();
  session.wake?.();
}

export async function beginGeminiLogin(owner: string, automatic: boolean, port = Number(new URL(geminiRedirectUri).port), client = resolveGeminiOAuthClient()) {
  const login = startGeminiOAuth(Date.now(), client);
  const session = sessions.get(login.sessionId)!;
  session.owner = owner;
  if (automatic) {
    session.listener = await listenForGrokLogin(session.state, port, callback => {
      session.callback = callback;
      session.wake?.();
    }, '/oauth2callback');
  }
  return { ...login, automatic: !!session.listener, port: session.listener?.port };
}

type LoginInput = {
  sessionId: string;
  owner?: string;
  callback?: string;
  fetchImpl?: typeof fetch;
  now?: number;
};

function loginFor(input: LoginInput) {
  pruneSessions(input.now ?? Date.now());
  const session = sessions.get(input.sessionId);
  if (!session || session.owner !== input.owner) throw oauthError(400, '登录已过期，请重新开始');
  return session;
}

async function redeem(input: LoginInput, session: OAuthSession) {
  const now = input.now ?? Date.now();
  const callback = session.callback || input.callback || '';
  if (session.callback && new URL(session.callback).searchParams.has('error')) throw oauthError(400, '授权已取消，请重新开始');
  const parsed = parseGeminiCallback(callback);
  if (!parsed) throw oauthError(400, '请粘贴完整回调地址，其中需要包含 code 和 state');
  if (parsed.state !== session.state) throw oauthError(400, '回调 state 与本次登录不一致');
  const fetchImpl = input.fetchImpl ?? fetch;
  const payload = await requestToken(new URLSearchParams({
    grant_type: 'authorization_code',
    code: parsed.code,
    redirect_uri: geminiRedirectUri,
    client_id: session.client.clientId,
    client_secret: session.client.clientSecret,
    code_verifier: session.verifier,
  }), fetchImpl);
  const email = emailFromIdToken(payload.id_token) || await readEmail(payload.access_token || '', fetchImpl);
  return credentialFromToken(payload, undefined, email, now);
}

async function codeAssist(accessToken: string, method: string, body: JsonObject | undefined, fetchImpl: typeof fetch, httpMethod: 'POST' | 'GET' = 'POST'): Promise<JsonObject> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), oauthTimeoutMs);
  timeout.unref?.();
  try {
    const url = httpMethod === 'GET'
      ? `${geminiCodeAssistBase}/${method.replace(/^\/+/, '')}`
      : `${geminiCodeAssistBase}:${method}`;
    const response = await fetchImpl(url, {
      method: httpMethod,
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: 'application/json',
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({})) as JsonObject;
    if (!response.ok) {
      const error = payload.error;
      const code = typeof error === 'object' && error && typeof error.status === 'string' ? error.status : String(response.status);
      throw Object.assign(oauthError(502, `Gemini 订阅请求失败 (${code})`), { upstreamStatus: response.status });
    }
    return payload;
  } catch (error) {
    if (error instanceof Error && 'statusCode' in error) throw error;
    throw oauthError(502, controller.signal.aborted ? 'Gemini 订阅请求超时' : 'Gemini 订阅请求失败');
  } finally {
    clearTimeout(timeout);
  }
}

function chosenTier(load: LoadResponse): Tier | undefined {
  if (load.paidTier?.id) return load.paidTier;
  if (load.currentTier?.id || load.currentTier) return load.currentTier;
  return load.allowedTiers?.find(tier => tier.isDefault) ?? load.allowedTiers?.find(tier => tier.id);
}

export async function resolveGeminiAccount(accessToken: string, fetchImpl: typeof fetch = fetch): Promise<{ projectId: string; tierId: string; tierName: string }> {
  const load = await codeAssist(accessToken, 'loadCodeAssist', { metadata: clientMetadata }, fetchImpl) as LoadResponse;
  const validation = !load.currentTier
    ? load.ineligibleTiers?.find(tier => tier.reasonCode === 'VALIDATION_REQUIRED' && tier.validationUrl)
    : undefined;
  if (validation?.validationUrl) throw oauthError(400, `需要先完成 Google 账号验证：${validation.validationUrl}`);
  let tier = chosenTier(load);
  let projectId = typeof load.cloudaicompanionProject === 'string' ? load.cloudaicompanionProject : '';
  if (!load.currentTier) {
    if (!tier?.id) {
      const reason = load.ineligibleTiers?.map(item => item.reasonMessage).filter(Boolean).join('；');
      throw oauthError(502, reason ? `这个 Google 账号不能使用 Gemini 订阅（${reason.slice(0, 180)}）` : '这个 Google 账号还没有可用的 Code Assist 项目');
    }
    let operation = await codeAssist(accessToken, 'onboardUser', { tierId: tier.id, metadata: clientMetadata }, fetchImpl);
    for (let attempt = 0; attempt < 3 && operation.done !== true && typeof operation.name === 'string'; attempt += 1) {
      operation = await codeAssist(accessToken, operation.name.replace(/^\/+/, ''), undefined, fetchImpl, 'GET');
    }
    const project = operation.response?.cloudaicompanionProject;
    projectId = typeof project?.id === 'string' ? project.id : projectId;
  }
  if (!projectId) throw oauthError(502, '这个 Google 账号还没有可用的 Code Assist 项目');
  return {
    projectId,
    tierId: tier?.id || 'standard-tier',
    tierName: tier?.name || tier?.id || '',
  };
}

function modelId(value: string): string {
  const id = value.trim().replace(/^models\//, '');
  if (!/^[A-Za-z][A-Za-z0-9._-]{0,127}$/.test(id)) return '';
  if (id.startsWith('chat_') || id.startsWith('tab_')) return '';
  return id;
}

export function geminiModelIds(payload: unknown): string[] {
  const body = payload && typeof payload === 'object' ? payload as JsonObject : {};
  const ids: string[] = [];
  const models = body.models;
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    ids.push(...Object.keys(models));
  } else if (Array.isArray(models)) {
    for (const item of models) {
      if (typeof item === 'string') ids.push(item);
      else if (item && typeof item === 'object') ids.push(String(item.name || item.id || ''));
    }
  }
  const buckets = Array.isArray(body.buckets) ? body.buckets : [];
  for (const bucket of buckets) {
    if (bucket && typeof bucket === 'object' && typeof bucket.modelId === 'string') ids.push(bucket.modelId);
  }
  return [...new Set(ids.map(modelId).filter(Boolean))].slice(0, 100);
}

async function listGeminiModels(accessToken: string, projectId: string, fetchImpl: typeof fetch): Promise<string[]> {
  let listed: string[] = [];
  try {
    listed = geminiModelIds(await codeAssist(accessToken, 'fetchAvailableModels', { project: projectId }, fetchImpl));
  } catch (error) {
    const status = (error as { upstreamStatus?: number }).upstreamStatus;
    if (status === 401) throw error;
  }
  if (listed.length) return listed;
  const quota = geminiModelIds(await codeAssist(accessToken, 'retrieveUserQuota', { project: projectId }, fetchImpl));
  if (!quota.length) throw oauthError(502, 'Gemini 订阅账号没有返回可用模型');
  return quota;
}

export async function previewGeminiModels(input: LoginInput & { cancel?: boolean }) {
  const session = loginFor(input);
  if (input.cancel) {
    closeLogin(input.sessionId);
    return { cancelled: true };
  }
  if (session.busy || session.wake) throw oauthError(409, '正在处理登录');
  if (!session.callback && !input.callback && !session.credential) {
    if (!session.listener) throw oauthError(400, '请先完成授权');
    await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 12000);
      session.wake = () => { clearTimeout(timer); resolve(); };
    });
    session.wake = undefined;
    loginFor(input);
    if (!session.callback) return { pending: true };
  }
  session.busy = true;
  try {
    const fetchImpl = input.fetchImpl ?? fetch;
    session.credential ??= await redeem(input, session);
    loginFor(input);
    session.listener?.close();
    session.callback = undefined;
    if (!session.credential.projectId) {
      const account = await resolveGeminiAccount(session.credential.accessToken, fetchImpl);
      loginFor(input);
      session.credential = { ...session.credential, ...account };
    }
    if (!session.models) {
      const models = await listGeminiModels(session.credential.accessToken, session.credential.projectId, fetchImpl);
      loginFor(input);
      session.models = models;
    }
    return { models: session.models, email: session.credential.email, tierName: session.credential.tierName };
  } finally {
    session.busy = false;
  }
}

export function saveGeminiCredential(providerId: string, credential: GeminiSubscriptionCredential): void {
  const sealed = sealAgentSecret(JSON.stringify(credential), credentialPurpose(providerId));
  getDb().prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(geminiCredentialKey(providerId), sealed);
}

export function deleteGeminiCredential(providerId: string): void {
  getDb().prepare('DELETE FROM settings WHERE key = ?').run(geminiCredentialKey(providerId));
}

export function geminiCredentialConfigured(providerId: string): boolean {
  return !!getDb().prepare('SELECT 1 FROM settings WHERE key=?').get(geminiCredentialKey(providerId));
}

export function readGeminiCredential(providerId: string): GeminiSubscriptionCredential | null {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(geminiCredentialKey(providerId)) as { value: string } | undefined;
  if (!row?.value) return null;
  const parsed = JSON.parse(openAgentSecret(row.value, credentialPurpose(providerId))) as Partial<GeminiSubscriptionCredential>;
  if (!parsed.accessToken || !parsed.refreshToken || typeof parsed.expiresAt !== 'number' || !parsed.projectId) return null;
  return {
    accessToken: parsed.accessToken,
    refreshToken: parsed.refreshToken,
    expiresAt: parsed.expiresAt,
    email: typeof parsed.email === 'string' ? parsed.email : '',
    projectId: parsed.projectId,
    tierId: typeof parsed.tierId === 'string' ? parsed.tierId : '',
    tierName: typeof parsed.tierName === 'string' ? parsed.tierName : '',
  };
}

const refreshLocks = new Map<string, Promise<GeminiSubscriptionCredential>>();

export async function refreshGeminiCredential(providerId: string, options: { force?: boolean; fetchImpl?: typeof fetch; now?: number; client?: GeminiOAuthClient } = {}): Promise<GeminiSubscriptionCredential> {
  const pending = refreshLocks.get(providerId);
  if (pending) return pending;
  const operation = refreshGeminiCredentialOnce(providerId, options).finally(() => refreshLocks.delete(providerId));
  refreshLocks.set(providerId, operation);
  return operation;
}

async function refreshGeminiCredentialOnce(providerId: string, options: { force?: boolean; fetchImpl?: typeof fetch; now?: number; client?: GeminiOAuthClient }): Promise<GeminiSubscriptionCredential> {
  const now = options.now ?? Date.now();
  const current = readGeminiCredential(providerId);
  if (!current) throw oauthError(502, 'Gemini 订阅凭证不可用');
  if (!options.force && current.expiresAt - now > refreshSkewMs) return current;
  const fetchImpl = options.fetchImpl ?? fetch;
  const client = options.client ?? resolveGeminiOAuthClient();
  const refreshed = credentialFromToken(await requestToken(new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: current.refreshToken,
  }), fetchImpl), current, '', now);
  const next = { ...current, ...refreshed, email: refreshed.email || current.email };
  saveGeminiCredential(providerId, next);
  return next;
}

export async function geminiSubscriptionUpstream(providerId: string, endpoint: string): Promise<{ token: string; projectId: string } | null> {
  if (!isGeminiCodeAssist(endpoint) || !geminiCredentialConfigured(providerId)) return null;
  const credential = await refreshGeminiCredential(providerId);
  return { token: credential.accessToken, projectId: credential.projectId };
}

export function codeAssistUrl(action: 'generateContent' | 'streamGenerateContent', stream: boolean): string {
  const url = new URL(`${geminiCodeAssistBase}:${action}`);
  if (stream) url.searchParams.set('alt', 'sse');
  return url.toString();
}

export function codeAssistRequest(model: string, projectId: string, request: JsonObject): JsonObject {
  return { model, project: projectId, request };
}

export function unwrapCodeAssistPayload(payload: JsonObject): JsonObject {
  const inner = payload?.response;
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) return payload;
  const response = { ...(inner as JsonObject) };
  if (typeof payload.traceId === 'string' && typeof response.responseId !== 'string') response.responseId = payload.traceId;
  return response;
}

function rewriteFrame(frame: string): string {
  return frame.split(/\r?\n/).map(line => {
    if (!line.startsWith('data:')) return line;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') return line;
    try {
      return `data: ${JSON.stringify(unwrapCodeAssistPayload(JSON.parse(payload)))}`;
    } catch {
      return line;
    }
  }).join('\n');
}

export function unwrapCodeAssistStream(upstream: Response): Response {
  if (!upstream.body) return upstream;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  const stream = upstream.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      buffer += decoder.decode(chunk, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      const out = frames.map(rewriteFrame).filter(Boolean).join('\n\n');
      if (out) controller.enqueue(encoder.encode(`${out}\n\n`));
    },
    flush(controller) {
      buffer += decoder.decode();
      if (buffer.trim()) controller.enqueue(encoder.encode(`${rewriteFrame(buffer)}\n\n`));
    },
  }));
  return new Response(stream, { status: upstream.status, statusText: upstream.statusText, headers: upstream.headers });
}

type ProviderWriter = {
  exists: boolean;
  persisted?: () => boolean;
  createProvider: (input: AgentProviderInput) => Promise<unknown>;
  updateProvider: (providerId: string, input: AgentProviderInput) => Promise<unknown>;
};

export async function connectGeminiProvider(input: LoginInput & {
  models?: string[];
  defaultModel?: string;
  providerId: string;
  name?: string;
  writer: ProviderWriter;
}): Promise<{ email: string; models: string[]; restarted: boolean; warning?: string }> {
  const providerId = input.providerId.trim();
  if (!validGeminiProviderId(providerId)) throw oauthError(400, 'Provider ID 必须以小写字母开头，只能包含字母、数字、点、横线和下划线');
  const session = loginFor(input);
  if (!session.models && input.callback) {
    await previewGeminiModels(input);
    loginFor(input);
  }
  if (session.busy || !session.credential?.projectId || !session.models) throw oauthError(409, '请先完成授权并获取模型');
  const credential = session.credential;
  const available = session.models;
  const models = input.models === undefined ? available : input.models;
  if (!Array.isArray(models) || !models.length || models.length > available.length ||
      new Set(models).size !== models.length || models.some(model => !available.includes(model))) {
    throw oauthError(400, '请选择账号可用的模型');
  }
  const defaultModel = input.defaultModel ?? models[0];
  if (!models.includes(defaultModel)) throw oauthError(400, '默认模型必须已启用');
  const fields = {
    baseUrl: geminiCodeAssistBase,
    protocol: 'gemini',
    authMode: 'gemini_subscription',
    geminiEmail: credential.email,
    geminiTier: credential.tierName || credential.tierId,
    envKey: '',
    models,
    defaultModel,
    codexHome: `~/.codex-agentmanager/${providerId}`,
  };
  const name = input.name?.trim();
  session.busy = true;
  try {
    if (input.writer.exists) {
      await input.writer.updateProvider(providerId, { ...(name ? { name } : {}), fields });
    } else {
      await input.writer.createProvider({ id: providerId, name: name || geminiProviderName(providerId), kind: 'responses', enabled: true, fields });
    }
  } catch (error) {
    const status = (error as { statusCode?: number })?.statusCode;
    if ((input.writer.exists && status === 409) || input.writer.persisted?.()) {
      closeLogin(input.sessionId);
      saveGeminiCredential(providerId, credential);
      return { email: credential.email, models, restarted: false, warning: error instanceof Error ? error.message : '凭证已保存，Engine 尚未重启' };
    }
    session.busy = false;
    throw error;
  }
  closeLogin(input.sessionId);
  saveGeminiCredential(providerId, credential);
  return { email: credential.email, models, restarted: true };
}

export function validGeminiProviderId(id: string): boolean {
  return /^[a-z][a-z0-9_.-]{0,63}$/.test(id);
}

export function nextGeminiProviderId(existing: readonly string[]): string {
  if (!existing.includes('gemini')) return 'gemini';
  for (let index = 2; index < 100; index += 1) {
    const id = `gemini-${index}`;
    if (!existing.includes(id)) return id;
  }
  throw oauthError(409, 'Gemini Provider 数量已达上限');
}

export function geminiProviderName(providerId: string): string {
  const suffix = /^gemini-(\d+)$/.exec(providerId);
  return suffix ? `Gemini ${suffix[1]}` : 'Gemini';
}

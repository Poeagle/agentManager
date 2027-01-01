import { listenForGrokLogin } from './grok-loopback.js';
import { createHash, randomBytes } from 'crypto';
import { getDb } from '../../../db/index.js';
import { openAgentSecret, sealAgentSecret } from '../management-store.js';
import type { AgentProviderInput } from '../types.js';

export const grokAuthorizeUrl = 'https://auth.x.ai/oauth2/authorize';
export const grokTokenUrl = 'https://auth.x.ai/oauth2/token';
export const grokCliBaseUrl = 'https://cli-chat-proxy.grok.com/v1';
export const grokClientId = 'b1a00492-073a-47ea-816f-4c329264a828';
export const grokScope = 'openid profile email offline_access grok-cli:access api:access';
export const grokRedirectUri = 'http://127.0.0.1:56121/callback';
export const grokCliVersion = '1.0.116';
const grokCliVersionFloor = '1.0.13';
const sessionTtlMs = 30 * 60 * 1000;
const refreshSkewMs = 5 * 60 * 1000;
const oauthTimeoutMs = 30_000;

export type GrokSubscriptionCredential = {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  email: string;
};

type OAuthSession = {
  state: string;
  verifier: string;
  owner?: string;
  listener?: Awaited<ReturnType<typeof listenForGrokLogin>>;
  timer?: NodeJS.Timeout;
  callback?: string;
  wake?: () => void;
  credential?: GrokSubscriptionCredential;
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

const sessions = new Map<string, OAuthSession>();

export function resetGrokOAuthSessions(): void {
  for (const id of sessions.keys()) closeLogin(id);
}

export function grokCredentialKey(providerId: string): string {
  return `agent_management_codex_grok_oauth:${providerId}`;
}

function credentialPurpose(providerId: string): string {
  return `codex-grok-oauth:${providerId}`;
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

export function isGrokCliProxy(endpoint: string): boolean {
  try {
    return new URL(endpoint).hostname.toLowerCase() === 'cli-chat-proxy.grok.com';
  } catch {
    return false;
  }
}

function versionAtLeast(version: string, minimum: string): boolean {
  const left = version.split('.').map(part => Number(part));
  const right = minimum.split('.').map(part => Number(part));
  if (left.some(part => !Number.isInteger(part)) || right.some(part => !Number.isInteger(part))) return false;
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}

export function grokCliIdentityVersion(env = process.env): string {
  const override = env.XAI_GROK_CLI_VERSION?.trim() ?? '';
  return versionAtLeast(override, grokCliVersionFloor) ? override : grokCliVersion;
}

export function grokCliIdentityHeaders(env = process.env): Record<string, string> {
  const version = grokCliIdentityVersion(env);
  return {
    'X-XAI-Token-Auth': 'xai-grok-cli',
    'x-grok-client-version': version,
    'x-grok-client-identifier': 'grok-shell',
    'User-Agent': `xai-grok-workspace/${version}`,
  };
}

export function buildGrokAuthorizeUrl(input: { state: string; challenge: string; nonce: string }): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: grokClientId,
    redirect_uri: grokRedirectUri,
    scope: grokScope,
    state: input.state,
    nonce: input.nonce,
    code_challenge: input.challenge,
    code_challenge_method: 'S256',
    plan: 'generic',
    referrer: 'agentmanager',
  });
  return `${grokAuthorizeUrl}?${params.toString()}`;
}

export function startGrokOAuth(now = Date.now()): { authUrl: string; sessionId: string; state: string } {
  pruneSessions(now);
  if (sessions.size >= 64) throw oauthError(429, '登录请求过多，请稍后重试');
  const verifier = randomToken(32);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomToken(16);
  const sessionId = randomToken(16);
  const timer = setTimeout(() => closeLogin(sessionId), sessionTtlMs);
  timer.unref();
  sessions.set(sessionId, { state, verifier, createdAt: now, timer });
  return {
    authUrl: buildGrokAuthorizeUrl({ state, challenge, nonce: randomToken(16) }),
    sessionId,
    state,
  };
}

export function parseGrokCallback(raw: string): { code: string; state: string } | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const candidate = trimmed.includes('://') || trimmed.startsWith('?') || trimmed.includes('code=')
    ? trimmed
    : '';
  if (!candidate) return null;
  let parsed: URL;
  try {
    parsed = candidate.startsWith('?') || !candidate.includes('://')
      ? new URL(`http://127.0.0.1/callback${candidate.startsWith('?') ? candidate : `?${candidate}`}`)
      : new URL(candidate);
  } catch {
    return null;
  }
  const code = parsed.searchParams.get('code')?.trim() ?? '';
  const state = parsed.searchParams.get('state')?.trim() ?? '';
  if (!code || !state) return null;
  return { code, state };
}

function oauthError(status: number, message: string): Error {
  return Object.assign(Error(message), { statusCode: status });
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
    const response = await fetchImpl(grokTokenUrl, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body,
      redirect: 'error',
      signal: controller.signal,
    });
    const payload = await response.json().catch(() => ({})) as TokenResponse;
    if (!response.ok || !payload.access_token) {
      const code = typeof payload.error === 'string' ? payload.error : String(response.status);
      throw Object.assign(oauthError(502, `Grok 订阅登录失败 (${code})`), {expiredGrant: code==='invalid_grant'});
    }
    return payload;
  } finally {
    clearTimeout(timeout);
  }
}

function credentialFromToken(payload: TokenResponse, previousRefresh: string, now: number): GrokSubscriptionCredential {
  const refreshToken = payload.refresh_token?.trim() || previousRefresh;
  if (!payload.access_token || !refreshToken) throw oauthError(502, 'Grok 订阅登录未返回可用凭证');
  const expiresIn = Number(payload.expires_in);
  return {
    accessToken: payload.access_token,
    refreshToken,
    expiresAt: now + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 3600_000),
    email: emailFromIdToken(payload.id_token),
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

export async function beginGrokLogin(owner: string, automatic: boolean, port = Number(new URL(grokRedirectUri).port)) {
  const login = startGrokOAuth();
  const session = sessions.get(login.sessionId)!;
  session.owner = owner;
  if (automatic) {
    session.listener = await listenForGrokLogin(session.state, port, callback => {
      session.callback = callback;
      session.wake?.();
    });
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
  const parsed = parseGrokCallback(callback);
  if (!parsed) throw oauthError(400, '请粘贴完整回调地址，其中需要包含 code 和 state');
  if (parsed.state !== session.state) throw oauthError(400, '回调 state 与本次登录不一致');
  return credentialFromToken(await requestToken(new URLSearchParams({
    grant_type: 'authorization_code',
    code: parsed.code,
    redirect_uri: grokRedirectUri,
    client_id: grokClientId,
    code_verifier: session.verifier,
  }), input.fetchImpl ?? fetch), '', now);
}

export async function exchangeGrokCallback(input: LoginInput) {
  const session = loginFor(input);
  const credential = await redeem(input, session);
  closeLogin(input.sessionId);
  return credential;
}

export async function previewGrokModels(input: LoginInput & {cancel?: boolean}) {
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
    session.credential ??= await redeem(input, session);
    loginFor(input);
    session.listener?.close();
    session.callback = undefined;
    if (!session.models) {
      const models = await listGrokModels(session.credential.accessToken, input.fetchImpl);
      if (!models.length) throw oauthError(502, 'Grok 订阅账号没有返回可用模型');
      loginFor(input);
      session.models = models;
    }
    return { models: session.models };
  } finally {
    session.busy = false;
  }
}

export function saveGrokCredential(providerId: string, credential: GrokSubscriptionCredential): void {
  const sealed = sealAgentSecret(JSON.stringify(credential), credentialPurpose(providerId));
  getDb().prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(grokCredentialKey(providerId), sealed);
}

export function deleteGrokCredential(providerId: string): void {
  getDb().prepare('DELETE FROM settings WHERE key = ?').run(grokCredentialKey(providerId));
}

export function grokCredentialConfigured(providerId: string): boolean {
  return !!getDb().prepare('SELECT 1 FROM settings WHERE key=?').get(grokCredentialKey(providerId));
}

export function readGrokCredential(providerId: string): GrokSubscriptionCredential | null {
  const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(grokCredentialKey(providerId)) as { value: string } | undefined;
  if (!row?.value) return null;
  const parsed = JSON.parse(openAgentSecret(row.value, credentialPurpose(providerId))) as Partial<GrokSubscriptionCredential>;
  if (!parsed.accessToken || !parsed.refreshToken || typeof parsed.expiresAt !== 'number') return null;
  return {
    accessToken: parsed.accessToken,
    refreshToken: parsed.refreshToken,
    expiresAt: parsed.expiresAt,
    email: typeof parsed.email === 'string' ? parsed.email : '',
  };
}

const refreshLocks = new Map<string, Promise<GrokSubscriptionCredential>>();

export async function refreshGrokCredential(providerId: string, options: { force?: boolean; fetchImpl?: typeof fetch; now?: number } = {}): Promise<GrokSubscriptionCredential> {
  const pending = refreshLocks.get(providerId);
  if (pending) return pending;
  const operation = refreshGrokCredentialOnce(providerId, options).finally(() => refreshLocks.delete(providerId));
  refreshLocks.set(providerId, operation);
  return operation;
}

async function refreshGrokCredentialOnce(providerId: string, options: { force?: boolean; fetchImpl?: typeof fetch; now?: number }): Promise<GrokSubscriptionCredential> {
  const now = options.now ?? Date.now();
  const current = readGrokCredential(providerId);
  if (!current) throw oauthError(502, 'Grok 订阅凭证不可用');
  if (!options.force && current.expiresAt - now > refreshSkewMs) return current;
  const refreshed = credentialFromToken(await requestToken(new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: grokClientId,
    refresh_token: current.refreshToken,
  }), options.fetchImpl ?? fetch), current.refreshToken, now);
  const next = { ...refreshed, email: refreshed.email || current.email };
  saveGrokCredential(providerId, next);
  return next;
}

export async function grokSubscriptionUpstream(providerId: string, endpoint: string): Promise<{ token: string; headers: Record<string, string> } | null> {
  if (!isGrokCliProxy(endpoint) || !grokCredentialConfigured(providerId)) return null;
  const credential = await refreshGrokCredential(providerId);
  return { token: credential.accessToken, headers: grokCliIdentityHeaders() };
}

export type GrokAllowance = {
  usedPercent: number;
  remainingPercent: number;
  resetsAt: number;
  checkedAt: string;
};

export function parseGrokAllowance(value: unknown, checkedAt: string): GrokAllowance {
  const config = value && typeof value === 'object' && !Array.isArray(value)
    ? (value as { config?: unknown }).config : undefined;
  const body = config && typeof config === 'object' && !Array.isArray(config) ? config as {
    creditUsagePercent?: unknown;
    currentPeriod?: { type?: unknown; end?: unknown };
  } : {};
  const used = body.creditUsagePercent;
  const end = body.currentPeriod?.end;
  const resetsAt = typeof end === 'string' ? Math.floor(Date.parse(end) / 1000) : NaN;
  if ((body.currentPeriod?.type != null && body.currentPeriod.type !== 'USAGE_PERIOD_TYPE_WEEKLY') ||
      typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100 || !Number.isFinite(resetsAt)) {
    throw oauthError(502, 'Grok 订阅额度响应无法识别');
  }
  return {
    usedPercent: used,
    remainingPercent: Number((100 - used).toFixed(8)),
    resetsAt,
    checkedAt,
  };
}

const allowanceReads = new Map<string, Promise<GrokAllowance>>();

export async function readGrokAllowance(providerId: string, fetchImpl: typeof fetch = fetch): Promise<GrokAllowance> {
  const pending = allowanceReads.get(providerId);
  if (pending) return pending;
  const read = readGrokAllowanceOnce(providerId, fetchImpl).finally(() => allowanceReads.delete(providerId));
  allowanceReads.set(providerId, read);
  return read;
}

async function readGrokAllowanceOnce(providerId: string, fetchImpl: typeof fetch): Promise<GrokAllowance> {
  const load = (force = false) => refreshGrokCredential(providerId, { force, fetchImpl }).then(credential => ({
    token: credential.accessToken,
    headers: grokCliIdentityHeaders(),
  }));
  let upstream = await load();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), oauthTimeoutMs);
  timeout.unref?.();
  const request = (token: string, headers: Record<string, string>) => fetchImpl(`${grokCliBaseUrl}/billing?format=credits`, {
    headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...headers },
    redirect: 'error',
    signal: controller.signal,
  });
  try {
    let response = await request(upstream.token, upstream.headers);
    if (response.status === 401) {
      upstream = await load(true);
      response = await request(upstream.token, upstream.headers);
    }
    if (response.status === 401 || response.status === 403) throw oauthError(502, 'Grok 订阅额度无权读取');
    if (!response.ok) throw oauthError(502, `读取 Grok 订阅额度失败 (${response.status})`);
    return parseGrokAllowance(await response.json(), new Date().toISOString());
  } catch (error) {
    if (error instanceof Error && 'statusCode' in error) throw error;
    throw oauthError(502, controller.signal.aborted ? '读取 Grok 订阅额度超时' : '读取 Grok 订阅额度失败');
  } finally {
    clearTimeout(timeout);
  }
}

export async function listGrokModels(accessToken: string, fetchImpl: typeof fetch = fetch): Promise<string[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), oauthTimeoutMs);
  timeout.unref?.();
  try {
    const response = await fetchImpl(`${grokCliBaseUrl}/models`, {
      headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', ...grokCliIdentityHeaders() },
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok) throw oauthError(502, `读取 Grok 模型失败 (${response.status})`);
    const payload = await response.json() as { data?: Array<{ id?: string }> };
    return [...new Set((payload.data ?? []).map(item => item.id?.trim() ?? '').filter(Boolean))].slice(0, 100);
  } finally {
    clearTimeout(timeout);
  }
}


type ProviderWriter = {
  exists: boolean;
  persisted?: () => boolean;
  createProvider: (input: AgentProviderInput) => Promise<unknown>;
  updateProvider: (providerId: string, input: AgentProviderInput) => Promise<unknown>;
};

export async function connectGrokProvider(input: LoginInput & {
  models?: string[];
  defaultModel?: string;
  providerId: string;
  name?: string;
  writer: ProviderWriter;
}): Promise<{ email: string; models: string[]; restarted: boolean; warning?: string }> {
  const providerId = input.providerId.trim();
  if (!validGrokProviderId(providerId)) throw oauthError(400, 'Provider ID 必须以小写字母开头，只能包含字母、数字、点、横线和下划线');
  const session = loginFor(input);
  if (!session.models && input.callback) {
    await previewGrokModels(input);
    loginFor(input);
  }
  if (session.busy || !session.credential || !session.models) throw oauthError(409, '请先完成授权并获取模型');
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
    baseUrl: grokCliBaseUrl,
    protocol: 'responses',
    authMode: 'grok_subscription',
    grokEmail: credential.email,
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
      await input.writer.createProvider({ id: providerId, name: name || grokProviderName(providerId), kind: 'responses', enabled: true, fields });
    }
  } catch (error) {
    const status = (error as { statusCode?: number })?.statusCode;
    if ((input.writer.exists && status === 409) || input.writer.persisted?.()) {
      closeLogin(input.sessionId);
      saveGrokCredential(providerId, credential);
      return { email: credential.email, models, restarted: false, warning: error instanceof Error ? error.message : '凭证已保存，Engine 尚未重启' };
    }
    session.busy = false;
    throw error;
  }
  closeLogin(input.sessionId);
  saveGrokCredential(providerId, credential);
  return { email: credential.email, models, restarted: true };
}

export function validGrokProviderId(id: string): boolean {
  return /^[a-z][a-z0-9_.-]{0,63}$/.test(id);
}

export function nextGrokProviderId(existing: readonly string[]): string {
  if (!existing.includes('grok')) return 'grok';
  for (let index = 2; index < 100; index += 1) {
    const id = `grok-${index}`;
    if (!existing.includes(id)) return id;
  }
  throw oauthError(409, 'Grok Provider 数量已达上限');
}

export function grokProviderName(providerId: string): string {
  const suffix = /^grok-(\d+)$/.exec(providerId);
  return suffix ? `Grok ${suffix[1]}` : 'Grok';
}

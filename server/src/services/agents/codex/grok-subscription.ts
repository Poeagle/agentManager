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
  sessions.clear();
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
    if (now - session.createdAt > sessionTtlMs) sessions.delete(id);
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
  const verifier = randomToken(32);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomToken(16);
  const sessionId = randomToken(16);
  sessions.set(sessionId, { state, verifier, createdAt: now });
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
      throw oauthError(502, `Grok 订阅登录失败 (${code})`);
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

export async function exchangeGrokCallback(input: {
  sessionId: string;
  callback: string;
  fetchImpl?: typeof fetch;
  now?: number;
}): Promise<GrokSubscriptionCredential> {
  const now = input.now ?? Date.now();
  pruneSessions(now);
  const session = sessions.get(input.sessionId);
  if (!session || now - session.createdAt > sessionTtlMs) {
    sessions.delete(input.sessionId);
    throw oauthError(400, '登录会话已过期，请重新生成链接');
  }
  const parsed = parseGrokCallback(input.callback);
  if (!parsed) throw oauthError(400, '请粘贴完整回调地址，其中需要包含 code 和 state');
  if (parsed.state !== session.state) throw oauthError(400, '回调 state 与本次登录不一致');
  const credential = credentialFromToken(await requestToken(new URLSearchParams({
    grant_type: 'authorization_code',
    code: parsed.code,
    redirect_uri: grokRedirectUri,
    client_id: grokClientId,
    code_verifier: session.verifier,
  }), input.fetchImpl ?? fetch), '', now);
  sessions.delete(input.sessionId);
  return credential;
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

export async function connectGrokProvider(input: {
  sessionId: string;
  callback: string;
  providerId: string;
  name?: string;
  writer: ProviderWriter;
  fetchImpl?: typeof fetch;
}): Promise<{ email: string; models: string[]; restarted: boolean; warning?: string }> {
  const providerId = input.providerId.trim();
  if (!validGrokProviderId(providerId)) throw oauthError(400, 'Provider ID 必须以小写字母开头，只能包含字母、数字、点、横线和下划线');
  const credential = await exchangeGrokCallback({ sessionId: input.sessionId, callback: input.callback, fetchImpl: input.fetchImpl });
  const models = await listGrokModels(credential.accessToken, input.fetchImpl);
  if (!models.length) throw oauthError(502, 'Grok 订阅账号没有返回可用模型');
  const fields = {
    baseUrl: grokCliBaseUrl,
    protocol: 'responses',
    authMode: 'grok_subscription',
    grokEmail: credential.email,
    envKey: '',
    models,
    defaultModel: models[0],
    codexHome: `~/.codex-agentmanager/${providerId}`,
  };
  const name = input.name?.trim();
  try {
    if (input.writer.exists) {
      await input.writer.updateProvider(providerId, { ...(name ? { name } : {}), fields });
    } else {
      await input.writer.createProvider({ id: providerId, name: name || grokProviderName(providerId), kind: 'responses', enabled: true, fields });
    }
  } catch (error) {
    const status = (error as { statusCode?: number })?.statusCode;
    if ((input.writer.exists && status === 409) || input.writer.persisted?.()) {
      saveGrokCredential(providerId, credential);
      return { email: credential.email, models, restarted: false, warning: error instanceof Error ? error.message : '凭证已保存，Engine 尚未重启' };
    }
    throw error;
  }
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

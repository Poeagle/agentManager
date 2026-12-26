import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { authHook } from '../src/auth.js';
import { deriveAgentSecret, updateAgentManagement } from '../src/services/agents/management-store.js';
import { codexProviderProxyRoutes } from '../src/routes/codex-provider-proxy.js';
import { getDb } from '../src/db/index.js';
import { createTestDatabase } from './helpers/database.js';
import {
  beginGeminiLogin,
  codeAssistRequest,
  connectGeminiProvider,
  deleteGeminiCredential,
  geminiCodeAssistBase,
  geminiCredentialKey,
  geminiModelIds,
  geminiRedirectUri,
  nextGeminiProviderId,
  parseGeminiCallback,
  previewGeminiModels,
  readGeminiCliOAuthClient,
  readGeminiCredential,
  refreshGeminiCredential,
  resetGeminiOAuthSessions,
  resolveGeminiAccount,
  resolveGeminiOAuthClient,
  saveGeminiCredential,
  startGeminiOAuth,
  unwrapCodeAssistPayload,
} from '../src/services/agents/codex/gemini-subscription.js';

const testClient = { clientId: 'gemini-test-client', clientSecret: 'gemini-test-secret' };

afterEach(() => {
  resetGeminiOAuthSessions();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const idToken = `header.${Buffer.from(JSON.stringify({ email: 'owner@example.com' })).toString('base64url')}.sig`;

function tokenResponse() {
  return Response.json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600, id_token: idToken });
}

it('builds a Google login URL for the Gemini CLI callback', () => {
  const started = startGeminiOAuth(1_700_000_000_000, testClient);
  const url = new URL(started.authUrl);
  expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
  expect(url.searchParams.get('redirect_uri')).toBe(geminiRedirectUri);
  expect(url.searchParams.get('access_type')).toBe('offline');
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect(url.searchParams.get('state')).toBe(started.state);
  expect(url.searchParams.get('client_secret')).toBeNull();
  expect(url.searchParams.get('client_id')).toBe(testClient.clientId);
  expect(started.authUrl).not.toContain('googleusercontent');
  expect(parseGeminiCallback(`${geminiRedirectUri}?code=abc&state=${started.state}`)).toEqual({ code: 'abc', state: started.state });
});

it('reads a Gemini CLI client from its source or the environment', () => {
  expect(readGeminiCliOAuthClient("const OAUTH_CLIENT_ID = 'client.example';\nconst OAUTH_CLIENT_SECRET = 'local-secret';"))
    .toEqual({ clientId: 'client.example', clientSecret: 'local-secret' });
  expect(resolveGeminiOAuthClient({ GEMINI_OAUTH_CLIENT_ID: 'from-env', GEMINI_OAUTH_CLIENT_SECRET: 'from-env-secret' } as NodeJS.ProcessEnv, () => {
    throw Error('should not read a file');
  })).toEqual({ clientId: 'from-env', clientSecret: 'from-env-secret' });
});

it('keeps internal model ids out of the selectable list', () => {
  expect(geminiModelIds({
    models: { 'gemini-2.5-flash': {}, chat_20706: {}, 'tab_flash_lite_preview': {} },
    buckets: [{ modelId: 'gemini-2.5-pro' }, { modelId: 'chat_hidden' }],
  })).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);
});

it('seals the refresh token and the Code Assist project', async () => {
  const db = createTestDatabase();
  try {
    const login = await beginGeminiLogin('owner', false, undefined, testClient);
    const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === 'https://oauth2.googleapis.com/token') return tokenResponse();
      if (url.endsWith(':loadCodeAssist')) return Response.json({
        currentTier: { id: 'g1-pro-tier', name: 'Google One Pro' },
        cloudaicompanionProject: 'managed-project',
      });
      if (url.endsWith(':fetchAvailableModels')) return Response.json({ models: { 'gemini-2.5-flash': {}, 'gemini-2.5-pro': {} } });
      return new Response('unexpected', { status: 500 });
    });
    const preview = await previewGeminiModels({
      owner: 'owner', sessionId: login.sessionId,
      callback: `${geminiRedirectUri}?code=code-1&state=${login.state}`,
      fetchImpl,
    });
    expect(preview.models).toEqual(['gemini-2.5-flash', 'gemini-2.5-pro']);
    const tokenBody = String(fetchImpl.mock.calls[0]?.[1]?.body);
    expect(tokenBody).toContain('code_verifier=');
    expect(tokenBody).not.toContain('refresh-1');
    const connected = await connectGeminiProvider({
      owner: 'owner', sessionId: login.sessionId, providerId: 'gemini',
      writer: { exists: false, createProvider: async () => undefined, updateProvider: async () => undefined },
    });
    expect(connected.email).toBe('owner@example.com');
    const stored = String((getDb().prepare('SELECT value FROM settings WHERE key=?').get(geminiCredentialKey('gemini')) as { value: string }).value);
    expect(stored).not.toContain('refresh-1');
    expect(stored).not.toContain('access-1');
    expect(stored).not.toContain(testClient.clientSecret);
    expect(readGeminiCredential('gemini')).toMatchObject({ projectId: 'managed-project', tierId: 'g1-pro-tier', email: 'owner@example.com' });
    deleteGeminiCredential('gemini');
    expect(readGeminiCredential('gemini')).toBeNull();
  } finally {
    db.cleanup();
  }
});

it('onboards an account that has no current tier and falls back to quota models', async () => {
  const fetchImpl = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith(':loadCodeAssist')) return Response.json({ allowedTiers: [{ id: 'free-tier', name: 'Free', isDefault: true }] });
    if (url.endsWith(':onboardUser')) return Response.json({ done: true, response: { cloudaicompanionProject: { id: 'new-project' } } });
    if (url.endsWith(':fetchAvailableModels')) return Response.json({ error: { status: 'PERMISSION_DENIED' } }, { status: 403 });
    if (url.endsWith(':retrieveUserQuota')) return Response.json({ buckets: [{ modelId: 'gemini-2.5-flash' }] });
    return new Response('unexpected', { status: 500 });
  });
  await expect(resolveGeminiAccount('access-1', fetchImpl)).resolves.toMatchObject({ projectId: 'new-project', tierId: 'free-tier' });
  const login = await beginGeminiLogin('owner', false, undefined, testClient);
  const listed = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === 'https://oauth2.googleapis.com/token') return tokenResponse();
    return fetchImpl(input);
  });
  const preview = await previewGeminiModels({
    owner: 'owner', sessionId: login.sessionId,
    callback: `${geminiRedirectUri}?code=code-1&state=${login.state}`,
    fetchImpl: listed,
  });
  expect(preview.models).toEqual(['gemini-2.5-flash']);
});

it('refreshes the access token without dropping the project', async () => {
  const db = createTestDatabase();
  try {
    const now = 1_800_000_000_000;
    saveGeminiCredential('gemini', {
      accessToken: 'access-old', refreshToken: 'refresh-old', expiresAt: now + 60 * 60 * 1000,
      email: 'owner@example.com', projectId: 'managed-project', tierId: 'g1-pro-tier', tierName: 'Google One Pro',
    });
    const idle = vi.fn();
    await expect(refreshGeminiCredential('gemini', { fetchImpl: idle, now })).resolves.toMatchObject({ accessToken: 'access-old', projectId: 'managed-project' });
    expect(idle).not.toHaveBeenCalled();
    const fetchImpl = vi.fn(async () => Response.json({ access_token: 'access-new', expires_in: 3600 }));
    const refreshed = await refreshGeminiCredential('gemini', { force: true, fetchImpl, now, client: testClient });
    expect(refreshed).toMatchObject({ accessToken: 'access-new', refreshToken: 'refresh-old', projectId: 'managed-project' });
    expect(String(fetchImpl.mock.calls[0]?.[1]?.body)).toContain('grant_type=refresh_token');
    expect(nextGeminiProviderId(['gemini'])).toBe('gemini-2');
  } finally {
    db.cleanup();
  }
});

it('sends a Code Assist envelope and unwraps the inner generateContent response', async () => {
  const db = createTestDatabase();
  const app = Fastify();
  try {
    updateAgentManagement('codex', current => ({ ...current, providers: [{
      id: 'gemini', name: 'Gemini', kind: 'responses', enabled: true,
      fields: { baseUrl: geminiCodeAssistBase, protocol: 'gemini', models: ['gemini-2.5-flash'] },
    }] }));
    saveGeminiCredential('gemini', {
      accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: Date.now() + 60 * 60 * 1000,
      email: 'owner@example.com', projectId: 'managed-project', tierId: 'g1-pro-tier', tierName: 'Google One Pro',
    });
    app.addHook('onRequest', authHook);
    await app.register(codexProviderProxyRoutes, { prefix: '/api' });
    await app.ready();
    vi.stubEnv('GEMINI_OAUTH_CLIENT_ID',testClient.clientId);
    vi.stubEnv('GEMINI_OAUTH_CLIENT_SECRET',testClient.clientSecret);
    let attempts = 0;
    const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('https://oauth2.googleapis.com/token')) return Response.json({ access_token: 'access-2', expires_in: 3600 });
      attempts += 1;
      if (attempts === 1) return new Response(JSON.stringify({ error: { status: 'UNAUTHENTICATED' } }), { status: 401 });
      return Response.json({
        traceId: 'trace-1',
        response: {
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'from subscription' }] } }],
          usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
        },
      });
    });
    vi.stubGlobal('fetch', fetchImpl);
    const response = await app.inject({
      method: 'POST', url: '/api/codex-providers/gemini/v1/responses',
      headers: { authorization: `Bearer ${deriveAgentSecret('codex-responses-bridge:gemini')}` },
      payload: { model: 'gemini-2.5-flash', input: 'hello' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ output_text: 'from subscription', usage: { input_tokens: 3, output_tokens: 2 } });
    const calls = fetchImpl.mock.calls.filter(([url]) => String(url).includes(':generateContent'));
    expect(calls).toHaveLength(2);
    expect(String(calls[0][0])).toBe('https://cloudcode-pa.googleapis.com/v1internal:generateContent');
    const firstHeaders = calls[0][1]?.headers as Record<string, string>;
    const secondHeaders = calls[1][1]?.headers as Record<string, string>;
    expect(firstHeaders.authorization).toBe('Bearer access-1');
    expect(secondHeaders.authorization).toBe('Bearer access-2');
    expect(JSON.parse(String(calls[1][1]?.body))).toEqual(codeAssistRequest('gemini-2.5-flash', 'managed-project', JSON.parse(String(calls[0][1]?.body)).request));
    expect(JSON.stringify(calls)).not.toContain('refresh-1');
    expect(unwrapCodeAssistPayload({ traceId: 'trace-1', response: { candidates: [] } }).responseId).toBe('trace-1');
  } finally {
    await app.close();
    db.cleanup();
  }
});

import Fastify from 'fastify';
import { deriveAgentSecret, updateAgentManagement } from '../src/services/agents/management-store.js';
import { codexProviderProxyPlugin } from '../src/services/agents/codex/responses-chat-bridge.js';
import { afterEach, expect, it, vi } from 'vitest';
import { createTestDatabase } from './helpers/database.js';
import {
  beginGrokLogin,
  previewGrokModels,
  buildGrokAuthorizeUrl,
  connectGrokProvider,
  deleteGrokCredential,
  exchangeGrokCallback,
  grokCliIdentityHeaders,
  grokProviderName,
  nextGrokProviderId,
  grokCredentialKey,
  grokRedirectUri,
  grokSubscriptionUpstream,
  parseGrokAllowance,
  parseGrokCallback,
  readGrokAllowance,
  readGrokCredential,
  refreshGrokCredential,
  resetGrokOAuthSessions,
  saveGrokCredential,
  startGrokOAuth,
} from '../src/services/agents/codex/grok-subscription.js';
import { getDb } from '../src/db/index.js';

afterEach(() => {
  resetGrokOAuthSessions();
  vi.unstubAllGlobals();
});

it('builds a PKCE login URL that returns to the public CLI callback', () => {
  const started = startGrokOAuth(1_700_000_000_000);
  const url = new URL(started.authUrl);
  expect(url.origin + url.pathname).toBe('https://auth.x.ai/oauth2/authorize');
  expect(url.searchParams.get('redirect_uri')).toBe(grokRedirectUri);
  expect(url.searchParams.get('code_challenge_method')).toBe('S256');
  expect(url.searchParams.get('state')).toBe(started.state);
  expect(url.searchParams.get('referrer')).toBe('agentmanager');
  expect(url.searchParams.get('code_challenge')).toBeTruthy();
  expect(parseGrokCallback(`${grokRedirectUri}?code=abc&state=${started.state}`)).toEqual({
    code: 'abc',
    state: started.state,
  });
});

it('exchanges the pasted callback and seals the refresh token', async () => {
  const db = createTestDatabase();
  try {
    const started = startGrokOAuth();
    const fetchImpl = vi.fn(async () => Response.json({
      access_token: 'access-1',
      refresh_token: 'refresh-1',
      expires_in: 3600,
      id_token: `header.${Buffer.from(JSON.stringify({ email: 'user@example.com' })).toString('base64url')}.sig`,
    }));
    const credential = await exchangeGrokCallback({
      sessionId: started.sessionId,
      callback: `${grokRedirectUri}?code=code-1&state=${started.state}`,
      fetchImpl,
    });
    expect(credential.email).toBe('user@example.com');
    const body = String(fetchImpl.mock.calls[0]?.[1]?.body);
    expect(body).toContain('grant_type=authorization_code');
    expect(body).toContain('code_verifier=');
    expect(body).not.toContain('refresh-1');
    saveGrokCredential('grok', credential);
    const stored = String((getDb().prepare('SELECT value FROM settings WHERE key=?').get(grokCredentialKey('grok')) as { value: string }).value);
    expect(stored).not.toContain('refresh-1');
    expect(stored).not.toContain('access-1');
    expect(readGrokCredential('grok')?.refreshToken).toBe('refresh-1');
    deleteGrokCredential('grok');
    expect(readGrokCredential('grok')).toBeNull();
  } finally {
    db.cleanup();
  }
});

it('refreshes only inside the skew and keeps the previous refresh token', async () => {
  const db = createTestDatabase();
  try {
    const now = 1_800_000_000_000;
    saveGrokCredential('grok', { accessToken: 'access-old', refreshToken: 'refresh-old', expiresAt: now + 60 * 60 * 1000, email: 'user@example.com' });
    const idle = vi.fn();
    await expect(refreshGrokCredential('grok', { fetchImpl: idle, now })).resolves.toMatchObject({ accessToken: 'access-old' });
    expect(idle).not.toHaveBeenCalled();

    const fetchImpl = vi.fn(async () => Response.json({ access_token: 'access-new', expires_in: 3600 }));
    const refreshed = await refreshGrokCredential('grok', { force: true, fetchImpl, now });
    expect(refreshed.refreshToken).toBe('refresh-old');
    expect(readGrokCredential('grok')?.accessToken).toBe('access-new');
    expect(String(fetchImpl.mock.calls[0]?.[1]?.body)).toContain('grant_type=refresh_token');
  } finally {
    db.cleanup();
  }
});

it('attaches CLI identity only when a sealed subscription calls the CLI proxy', async () => {
  const db = createTestDatabase();
  try {
    expect(grokCliIdentityHeaders({ XAI_GROK_CLI_VERSION: '0.2.130' })['x-grok-client-version']).toBe('1.0.116');
    expect(grokCliIdentityHeaders({ XAI_GROK_CLI_VERSION: '1.0.50' })['User-Agent']).toBe('xai-grok-workspace/1.0.50');
    saveGrokCredential('grok', { accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: Date.now() + 60 * 60 * 1000, email: '' });
    await expect(grokSubscriptionUpstream('grok', 'https://api.x.ai/v1')).resolves.toBeNull();
    await expect(grokSubscriptionUpstream('other', 'https://cli-chat-proxy.grok.com/v1')).resolves.toBeNull();
    const upstream = await grokSubscriptionUpstream('grok', 'https://cli-chat-proxy.grok.com/v1');
    expect(upstream?.token).toBe('access-1');
    expect(upstream?.headers).toMatchObject({
      'X-XAI-Token-Auth': 'xai-grok-cli',
      'x-grok-client-identifier': 'grok-shell',
    });
  } finally {
    db.cleanup();
  }
});

it('connects a provider without putting tokens in provider fields', async () => {
  const started = startGrokOAuth();
  const fetchImpl = vi.fn(async (url: string) => {
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'grok-4' }, { id: 'grok-4' }] });
    return Response.json({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 3600 });
  });
  const db = createTestDatabase();
  try {
    const created: Array<Record<string, unknown>> = [];
    const result = await connectGrokProvider({
      sessionId: started.sessionId,
      callback: `code=code-1&state=${started.state}`,
      providerId: 'grok',
      writer: {
        exists: false,
        createProvider: async input => { created.push(input as Record<string, unknown>); },
        updateProvider: async () => { throw Error('should not update'); },
      },
      fetchImpl,
    });
    expect(result.models).toEqual(['grok-4']);
    expect(JSON.stringify(created[0])).not.toContain('refresh-1');
    expect(created[0]?.fields).toMatchObject({ baseUrl: 'https://cli-chat-proxy.grok.com/v1', protocol: 'responses', authMode: 'grok_subscription' });
    expect(readGrokCredential('grok')?.refreshToken).toBe('refresh-1');
    expect(buildGrokAuthorizeUrl({ state: 's', challenge: 'c', nonce: 'n' })).toContain('redirect_uri=http%3A%2F%2F127.0.0.1%3A56121%2Fcallback');
  } finally {
    db.cleanup();
  }
});

it('rejects a callback that does not match the login session', async () => {
  const started = startGrokOAuth();
  await expect(exchangeGrokCallback({
    sessionId: started.sessionId,
    callback: `${grokRedirectUri}?code=code-1&state=other`,
    fetchImpl: vi.fn(),
  })).rejects.toThrow('回调 state 与本次登录不一致');
});

it('allocates the next unused Grok provider id', () => {
  expect(nextGrokProviderId([])).toBe('grok');
  expect(nextGrokProviderId(['grok', 'other'])).toBe('grok-2');
  expect(grokProviderName('grok')).toBe('Grok');
  expect(grokProviderName('grok-2')).toBe('Grok 2');
});

it('receives only this login on loopback, previews once and saves only selected models', async () => {
  const db = createTestDatabase();
  try {
    const login = await beginGrokLogin('owner', true, 0);
    const url = `http://127.0.0.1:${login.port}/callback?code=example&state=`;
    expect((await fetch(url + 'other')).status).toBe(400);
    expect((await fetch(url + login.state)).status).toBe(200);
    await expect(fetch(url + login.state)).rejects.toThrow();
    const fetchImpl = vi.fn(async (path: string | URL | Request) => String(path).endsWith('/models')
      ? Response.json({ data: [{id:'a'}, {id:'b'}, {id:'c'}] })
      : Response.json({access_token:'test',refresh_token:'fixture'}));
    const input = {sessionId:login.sessionId,owner:'owner',fetchImpl};
    await expect(previewGrokModels({...input,owner:'another'})).rejects.toThrow();
    expect(await previewGrokModels(input)).toEqual({models:['a','b','c']});
    expect(readGrokCredential('grok')).toBeNull();
    const writer = {exists:false,createProvider:vi.fn(),updateProvider:vi.fn()};
    const save = {...input,providerId:'grok',writer,defaultModel:'b'};
    await expect(connectGrokProvider({...save,models:['unknown']})).rejects.toThrow();
    await expect(connectGrokProvider({...save,models:['a']})).rejects.toThrow();
    expect(writer.createProvider).not.toHaveBeenCalled();
    writer.createProvider.mockRejectedValueOnce(Error('save failed'));
    await expect(connectGrokProvider({...save,models:['a','b']})).rejects.toThrow('save failed');
    expect(readGrokCredential('grok')).toBeNull();
    await connectGrokProvider({...save,models:['a','b']});
    expect(writer.createProvider.mock.calls[0][0].fields).toMatchObject({models:['a','b'],defaultModel:'b'});
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await expect(connectGrokProvider({...save,models:['b']})).rejects.toThrow();
  } finally { db.cleanup(); }
});

it('releases the listener on cancellation or expiry and leaves an occupied port alone', async () => {
  const login = await beginGrokLogin('owner', true, 0);
  const other = await beginGrokLogin('owner', true, login.port);
  expect(other.automatic).toBe(false);
  const input = {sessionId:login.sessionId,owner:'owner'};
  const waiting = previewGrokModels(input);
  await previewGrokModels({...input,cancel:true});
  await expect(waiting).rejects.toThrow('过期');
  const next = await beginGrokLogin('owner', true, login.port);
  expect(next.automatic).toBe(true);
  await expect(previewGrokModels({...input,sessionId:next.sessionId,now:Date.now()+3600000})).rejects.toThrow('过期');
  await expect(fetch(`http://127.0.0.1:${login.port}/callback`)).rejects.toThrow();
});

it('replays completed Grok stream items across successive Codex turns', async () => {
  const db = createTestDatabase();
  const app = Fastify();
  try {
    updateAgentManagement('codex', current => ({
      ...current,
      providers: [{ id: 'grok', name: 'Grok', kind: 'responses', enabled: true, fields: {
        baseUrl: 'https://cli-chat-proxy.grok.com/v1', protocol: 'responses', authMode: 'grok_subscription',
      } }],
    }));
    saveGrokCredential('grok', { accessToken: 'fixture', refreshToken: 'fixture', expiresAt: Date.now() + 3600000, email: '' });
    await app.register(codexProviderProxyPlugin, { prefix: '/api' });
    const history: object[] = [];
    const upstream = vi.fn<typeof fetch>(async (_, options) => {
      const { input, tools } = JSON.parse(String(options?.body));
      expect(tools).toMatchObject([{ type: 'function', name: 'tool_search' }]);
      expect(input).toHaveLength(history.length);
      for (let index = 1; index < input.length; index += 3) {
        expect(input[index]).toStrictEqual({ type: 'reasoning', id: `rs_${index}`, summary: [], encrypted_content: 'fixture' });
        expect(input[index + 1]).toMatchObject({ role: 'assistant', content: [{ text: 'PINE' }] });
      }
      const output = [
        { type: 'reasoning', id: `rs_${input.length}`, summary: [], encrypted_content: 'fixture' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'PINE' }] },
      ];
      const events = [
        ...output.map(item => ({ type: 'response.output_item.done', item })),
        { type: 'response.completed', response: { status: 'completed', output } },
      ];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    vi.stubGlobal('fetch', upstream);
    for (const text of ['Remember PINE', 'Which word?', 'Repeat it']) {
      history.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text }] });
      const response = await app.inject({
        method: 'POST', url: '/api/codex-providers/grok/v1/responses',
        headers: { authorization: `Bearer ${deriveAgentSecret('codex-responses-bridge:grok')}` },
        payload: { model: 'grok-4.7', stream: true, input: history, tools: [{ type: 'tool_search', execution: 'client' }] },
      });
      expect(response.statusCode).toBe(200);
      const events = response.body.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
      expect(events.at(-1)?.type).toBe('response.completed');
      for (const { type, item } of events) {
        if (type !== 'response.output_item.done') continue;
        // Codex serializes missing reasoning content as null when resuming.
        history.push(item.type === 'reasoning' ? { ...item, content: null } : item);
      }
    }
    expect(history).toHaveLength(9);
    expect(upstream).toHaveBeenCalledTimes(3);
  } finally {
    await app.close();
    db.cleanup();
  }
});

it('reads the weekly Grok allowance and refreshes a rejected token once', async () => {
  expect(parseGrokAllowance({
    config: { creditUsagePercent: 37.2, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-12-31T00:00:00Z' } },
  }, '2026-12-24T00:00:00.000Z')).toEqual({
    usedPercent: 37.2, remainingPercent: 62.8, resetsAt: Date.parse('2026-12-31T00:00:00Z') / 1000, checkedAt: '2026-12-24T00:00:00.000Z',
  });
  expect(() => parseGrokAllowance({ config: { creditUsagePercent: 120, currentPeriod: { end: '2026-12-31T00:00:00Z' } } }, 'now')).toThrow('无法识别');
  const db = createTestDatabase();
  try {
    saveGrokCredential('grok', { accessToken: 'expired', refreshToken: 'refresh-1', expiresAt: Date.now() + 60 * 60 * 1000, email: '' });
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      if (String(url).endsWith('/token')) return Response.json({ access_token: 'fresh', expires_in: 3600 });
      const token = new Headers(init?.headers).get('authorization');
      if (token === 'Bearer expired') return new Response(null, { status: 401 });
      expect(token).toBe('Bearer fresh');
      expect(new Headers(init?.headers).get('x-xai-token-auth')).toBe('xai-grok-cli');
      return Response.json({ config: { creditUsagePercent: 0, currentPeriod: { end: '2026-12-31T00:00:00Z' } } });
    });
    await expect(readGrokAllowance('grok', fetchImpl)).resolves.toMatchObject({ usedPercent: 0, remainingPercent: 100 });
    expect(fetchImpl.mock.calls.map(call => String(call[0]))).toEqual([
      'https://cli-chat-proxy.grok.com/v1/billing?format=credits',
      'https://auth.x.ai/oauth2/token',
      'https://cli-chat-proxy.grok.com/v1/billing?format=credits',
    ]);
    await expect(readGrokAllowance('missing', fetchImpl)).rejects.toThrow('凭证不可用');
  } finally {
    db.cleanup();
  }
});

it('reports delegated bridge stages and never replays an uncertain request',async()=>{
  const {failureMessage}=await import('../src/services/agents/stdio/provider.js');
  const db = createTestDatabase();
  const app = Fastify();
  try {
    updateAgentManagement('codex', current => ({
      ...current,
      providers: [{ id: 'grok', name: 'Grok', kind: 'responses', enabled: true, fields: {
        baseUrl: 'https://cli-chat-proxy.grok.com/v1', protocol: 'responses', authMode: 'grok_subscription',
      } }],
    }));
    saveGrokCredential('grok', { accessToken: 'fixture', refreshToken: 'fixture', expiresAt: Date.now() + 3600000, email: '' });
    await app.register(codexProviderProxyPlugin, { prefix: '/api' });

    const send=()=>app.inject({method:'POST',url:'/api/codex-providers/grok/v1/responses',
      headers:{authorization:'Bearer '+deriveAgentSecret('codex-responses-bridge:grok')},
      payload:{model:'grok-4.7',input:'fixture',stream:false}});
    for(const [mode,count,message] of [
      ['initial',0,/授权或刷新失败/],['retry',1,/401.*刷新失败/],
      ['http',1,/上游服务返回 HTTP 502/],['network',1,/连接中断.*未知/],['ok',1,null],
    ] as const){
      saveGrokCredential('grok',{accessToken:'fixture',refreshToken:'fixture',
        expiresAt:Date.now()+(mode==='initial'?1:3600000),email:''});
      let posts=0;
      vi.stubGlobal('fetch',vi.fn(async(url)=>{
        if (!String(url).includes('/responses')) return new Response('private',{status:503});
        posts++;
        if(mode==='network') throw new Error('private');
        return mode==='ok'?Response.json({output:[]}):new Response('private',{status:mode==='retry'?401:502});
      }));
      const result=await send();
      expect(posts,mode).toBe(count);
      expect(result.statusCode,mode).toBe(message?502:200);
      if(message){
        const response=new Response(null,{status:502,headers:{'x-octo-provider-stage':String(result.headers['x-octo-provider-stage'])}});
        expect.soft(failureMessage(response,true,false,'Grok',false,false),mode).toMatch(message);
        expect(result.body).not.toContain('private');
      }
    }
  } finally {vi.unstubAllGlobals();await app.close();db.cleanup();}
});

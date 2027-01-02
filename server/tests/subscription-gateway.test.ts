import { listenModelGateway } from './helpers/model-gateway.js';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { agentRoutes } from '../src/routes/agent.js';
import { sessionRoutes } from '../src/routes/sessions.js';
import { homeFor, Journal } from '../src/services/agents/stdio/history.js';
import { saveModelPreference } from '../src/services/agents/model-preferences.js';
import { writeAgentManagement } from '../src/services/agents/management-store.js';
import { authHook, createSession, createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { createTestDatabase } from './helpers/database.js';
import { getAgent, agentContext } from '../src/services/agents/index.js';
import {
  collectAccountStatus,
  initAccountStatus,
  publicAccountStatus,
} from '../src/services/agents/codex/account-status.js';
import * as balance from '../src/services/agents/codex/engine-balance.js';
import * as stream from '../src/services/agents/codex/stream.js';
import { managedProviders } from '../src/services/agents/stdio/providers.js';
import { openGateway } from '../src/services/agents/stdio/provider.js';
import { modelAccounts } from '../src/services/agents/model-accounts.js';
import { claudeRuntimeProvider, visibleClaudeEnvironments } from '../src/services/agents/claude/providers.js';
import { protocolProxyPlugin } from '../src/services/agents/index.js';
import Fastify from 'fastify';
import { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
let db: ReturnType<typeof createTestDatabase>, user: string;
const rpc = vi.fn();
const model = 'gpt-test',
  binding = 'provider:_sub_native';
const completion = {
  type: 'response.completed',
  response: {
    id: 'resp_id',
    model,
    status: 'completed',
    output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }],
    usage: { input_tokens: 2000, input_tokens_details: { cached_tokens: 1728 }, output_tokens: 3 },
  },
};
const post = globalThis.fetch;
let platform: ReturnType<typeof Fastify>;
const upstream = vi.fn();
function deny() {
  getDb()
    .prepare(
      'INSERT OR REPLACE INTO agent_environment_user_access(environment_id,user_id,allowed,can_control) VALUES(?,?,0,0)',
    )
    .run('native', user);
}
beforeEach(async () => {
  vi.clearAllMocks();
  db = createTestDatabase();
  platform=Fastify();
  platform.addHook('onRequest', authHook);
  await listenModelGateway(platform);
  initAccountStatus();
  user = createUser({ username: 'reader', password: 'fixture-only' }).id;
  rpc.mockImplementation(async (method: string) => {
    switch (method) {
      case 'initialize':
        return { userAgent: 'octoally-terminal/0.167.0-alpha.2 (fixture OS; arm64) private-editor' };
      case 'config/read':
        return { config: { model } };
      case 'account/read':
        return { account: { type: 'chatgpt', email: 'fixture@example.invalid', planType: 'pro' } };
      case 'getAuthStatus':
        return { authMethod: 'chatgpt', authToken: 'opaque-fixture' };
      case 'model/list':
        return {
          data: [
            {
              model,
              displayName: model,
              supportedReasoningEfforts: [{ reasoningEffort: 'high' }],
              secret: 'never-publish',
            },
            { model: 'hidden', hidden: true },
          ],
        };
      default:
        return {};
    }
  });
  vi.spyOn(stream, 'withCodexConnection').mockImplementation(async (callback) =>
    callback(rpc, { userAgent: null, closed: Promise.resolve() }),
  );
  await collectAccountStatus('native');
  vi.spyOn(balance, 'cachedEngineModelCatalog').mockReturnValue({
    state: 'ready',
    checked_at: null,
    default_model: model,
    models: [
      {
        model,
        name: model,
        description: '',
        defaultEffort: 'high',
        efforts: [{ value: 'high', description: '' }],
      },
    ],
  });
  upstream.mockImplementation(
    async () =>
      new Response('data: ' + JSON.stringify(completion) + '\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      }),
  );
  vi.stubGlobal('fetch', upstream);
});
afterEach(async () => {
  await platform.close();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  db.cleanup();
});
it('only includes visible shared receipts once, even after late and out-of-order arrivals',async()=>{
  const {observeSubscription}=await import('../src/services/agents/codex/subscription-usage.js');
  const {subscriptionReport}=await import('../src/services/agents/codex/subscription-report.js');
  const at=Date.parse('2026-12-29T16:00:00Z');
  const identity=getDb().prepare("SELECT identity FROM codex_account_status WHERE account='native'").pluck().get() as string;
  async function receive(id:string,ms:number){
    const event={...completion,response:{...completion.response,id}};
    const line='data: '+JSON.stringify(event)+'\n\n';
    const response=observeSubscription(new Response(line+line),'native','gpt-6-luna',ms,{cwd:db.dir,actor:user});
    expect(await response.text()).toBe(line+line);
  }
  await receive('first',at-1);
  await receive('later',at+5);
  await receive('late',at-2);
  const report=(id:string,time:number,prior?:string)=>subscriptionReport('native',id,'Asia/Taipei',new Date(time).toISOString(),prior);
  expect(report('other',at)).toBeUndefined();
  const first=report(identity,at)!;
  expect([...first.receipts('2026-12-29')]).toHaveLength(2);
  expect([...first.receipts('2026-12-30')]).toHaveLength(0);
  const next=report(identity,at+5,first.checkpoint)!;
  expect([...next.receipts('2026-12-29')]).toHaveLength(2);
  expect([...next.receipts('2026-12-30')]).toMatchObject([{requests:1,sender:'reader',metrics:{tokens:{total_tokens:2003}}}]);
});

it('keeps seven visible sessions and read-only controls while the subscription catalog warms', async () => {
  const agents = ['opencode', 'deepseek', 'pi'];
  const catalog = vi.mocked(balance.cachedEngineModelCatalog);
  const ready = catalog('native');
  catalog.mockReturnValue({ state: 'pending', models: [], default_model: null, checked_at: null });
  getDb().prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)').run('p', 'test', db.dir, user);
  const add = getDb().prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,created_by_user_id,agent_environment_id)
    VALUES(?,'p','test','released','session',?,?,?,?,?)`);
  const bound = (agent: string, environment: string) => {
    const nativeId = crypto.randomUUID();
    add.run(agent, agent, agent, nativeId, user, environment);
    if (agent === 'claude') return;
    const journal = new Journal(homeFor(agent, nativeId), true);
    try { journal.bind({ owner:user, remote:'test', environment, model, effort:'high' }); }
    finally { journal.close(); }
  };
  for (const agent of agents) bound(agent, binding);
  for (let i = 0; i < 4; i++) add.run('ordinary-' + i, 'codex', 'codex', crypto.randomUUID(), user, 'native');

  const app = Fastify();
  try {
    app.addHook('onRequest', authHook);
    await app.register(sessionRoutes, { prefix: '/api' });
    await app.register(agentRoutes, { prefix: '/api' });
    const headers = { cookie: 'agentmanager_session=' + createSession(user) };
    const list = async () => (await app.inject({ url: '/api/sessions?project_id=p&view=summary', headers })).json().sessions;
    const controls = (agent: string) => app.inject({ url: '/api/sessions/' + agent + '/controls', headers });
    for (let i = 0; i < 2; i++) {
      expect(await list()).toHaveLength(7);
      for (const agent of agents) {
        const result = await controls(agent);
        expect(result.statusCode, result.body).toBe(200);
        expect(result.json()).toMatchObject({ models: [], can_edit: false, warning: expect.any(String) });
      }
    }
    catalog.mockReturnValue(ready);
    expect(await list()).toHaveLength(7);
    for (const agent of agents) expect((await controls(agent)).json().models).toMatchObject([{ model }]);
    const firstIds = (await list()).map((session: { id: string }) => session.id);
    expect(firstIds).toHaveLength(7);
    bound('freehand', binding);
    bound('claude', 'claude-provider:_codex__sub_native');
    catalog.mockReturnValue({ state: 'pending', models: [], default_model: null, checked_at: null });
    expect(await list()).toHaveLength(9);
    for (const agent of ['freehand', 'claude']) {
      const result = await controls(agent);
      expect(result.statusCode, result.body).toBe(200);
      expect(result.json()).toMatchObject({ models: [], can_edit: false, warning: expect.any(String) });
    }
    catalog.mockReturnValue(ready);
    for (const agent of ['freehand', 'claude']) expect((await controls(agent)).json().models).toMatchObject([{ model }]);

    catalog.mockReturnValue({ state: 'pending', models: [], default_model: null, checked_at: null });
    deny();
    const listed = (await list()).map((session: { id: string }) => session.id);
    for (const agent of [...agents, 'claude', 'freehand']) {
      expect((await controls(agent)).statusCode).toBe(403);
      expect(listed).not.toContain(agent);
    }
  } finally {
    await app.close();
  }
});

it.each(['opencode', 'deepseek', 'pi', 'freehand'])(
  'restores %s with native defaults without leaving a pending subscription preference',
  async (agent) => {
    const engine = getAgent(agent);
    // Edits can trigger a prewarm. Never start an installed CLI in this fixture.
    for (const bin of ['OPENCODE', 'DSH', 'PI']) vi.stubEnv(`AGENTMANAGER_${bin}_BIN`, db.dir + '/no-cli');
    const nativeId = crypto.randomUUID();
    const choice = { agent_id: agent, environment_id: binding, model_id: model };
    const { preference } = await engine.launch.validateSelection!(user, 'p', choice);
    expect(preference).toBeDefined();
    getDb().prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)').run('p', 'test', db.dir, user);
    getDb().prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,created_by_user_id,agent_environment_id)
      VALUES('tab','p','test','released','session',?,?,?,?,?)`).run(agent, agent, nativeId, user, binding);
    const journal = new Journal(homeFor(agent, nativeId), true);
    try {
      journal.bind({ owner: user, remote: 'test', environment: binding, ...preference! });
    } finally {
      journal.close();
    }
    saveModelPreference(user, 'tab', preference!);
    const app = Fastify();
    try {
      app.addHook('onRequest', authHook);
      await app.register(sessionRoutes, { prefix: '/api' });
      await app.register(agentRoutes, { prefix: '/api' });
      const headers = { cookie: 'agentmanager_session=' + createSession(user) };
      const url = '/api/sessions/tab/controls';
      const read = async () => (await app.inject({ url, headers })).json();
      const detail = await app.inject({ url: '/api/sessions/tab', headers });
      expect(detail.statusCode, detail.body).toBe(200);
      expect(detail.json().session.agent_account_label).toBe('本机默认 Codex');
      const controls = await read();
      expect(controls).toMatchObject({ model, loaded: true, pending: null, pending_status: null, effort: 'default' });
      expect(controls.models[0].efforts.map((e: { value: string }) => e.value)).toEqual(['default', 'high']);
      saveModelPreference(user, 'tab', { model, effort: 'high' });
      expect(await read()).toMatchObject({ pending: { model, effort: 'high' }, pending_status: 'saved' });
      for (const effort of ['high', 'default', 'high', '']) {
        const result = await app.inject({ method: 'PUT', url, headers, payload: { model, effort } });
        expect(result.statusCode, result.body).toBe(200);
        expect(await read()).toMatchObject({ model, effort: effort || 'default', pending: null });
      }
      deny();
      expect((await app.inject({ url, headers })).statusCode).toBe(403);
    } finally {
      await engine.stream.shutdown?.();
      await app.close();
    }
  },
  15_000,
);

it.each([
  ['codex', 'native'],
  ['claude', 'claude-provider:_codex__sub_native'],
  ...['opencode', 'deepseek', 'pi', 'freehand'].map(agent => [agent, binding]),
])('uses just the configured account name for %s session labels', (agent, environment) => {
  writeAgentManagement('codex', { defaults: { nativeDisplayName: 'ym' }, providers: [] });
  const session = { agent_environment_id: environment, created_by_user_id: user, agent_id: agent };
  expect(getAgent(agent).identity.accountLabel!(session)).toBe('ym');
  expect(modelAccounts.choices(user).find(p => p.id === binding)?.name).toBe('Codex · ym');
});

it.each(['pi', 'deepseek', 'opencode', 'freehand'])(
  'binds %s to an authorized subscription and preserves the cache across reconnects',
  async (agent) => {
    const engine = getAgent(agent);
    const choices = engine.environment!.choices!(user);
    expect(choices).toContainEqual(
      expect.objectContaining({ id: binding, models: [model], reasoning_efforts: { [model]: ['default','high'] } }),
    );
    expect(JSON.stringify([choices, publicAccountStatus('native')])).not.toMatch(
      /never-publish|opaque-fixture|supportedReasoning/,
    );
    const launch = engine.launch!.validateSelection!;
    const pick = { agent_id: agent, environment_id: binding, model_id: model, reasoning_effort: 'high' };
    expect(await launch(user, 'project', pick)).toMatchObject({ preference: { model, effort: 'high' } });
    expect(await launch(user, 'project', { ...pick, reasoning_effort: 'invalid' })).toHaveProperty('error');
    const source = managedProviders(agent, modelAccounts).source;
    const state = 'x-codex-turn-state';
    let ticket = '';
    upstream.mockImplementation(async () => new Response('data: ' + JSON.stringify(completion) + '\n\n', {
      headers: { 'content-type': 'text/event-stream', [state]: 'fixture-state' },
    }));
    const request = async (nativeId: string, stream = true, revoked = false) => {
      const context = {
        ...agentContext({ id: 'tab', agent_id: agent, created_by_user_id: user, agent_environment_id: binding }),
        nativeId,
      };
      const gateway = await openGateway(source, context, model, undefined, undefined, () => 'high',
        () => user, true, { directClient: () => true, nativeGemini: agent !== 'freehand' });
      expect(gateway.direct, agent).toBeUndefined();
      expect(gateway, agent).not.toHaveProperty('credential');
      expect(gateway.url, agent).not.toContain('chatgpt.com');
      try {
        if (revoked) deny();
        const r = await post(gateway.url + '/responses', {
          method: 'POST',
          headers: { ...gateway.headers, authorization: 'Bearer ' + gateway.token, 'content-type': 'application/json', [state]: ticket, 'x-codex-turn-metadata': '{"turn_id":"client-turn"}' },
          body: JSON.stringify({
            model,
            input: [{ role: 'user', content: 'hello' }],
            prompt_cache_key: 'random-client-value',
            service_tier: 'fast',
            tools: [{ type: 'function', name: 'read' }],
            stream,
            max_output_tokens: 100,
          }),
        });
        expect(r.status).toBe(revoked ? 403 : 200);
        const text = await r.text();
        if (!revoked) {
          expect(text).toContain('1728');
          ticket = r.headers.get(state) ?? '';
          expect(ticket).toBeTruthy();
          expect(ticket).not.toContain('fixture-state');
        }
        expect(text).not.toContain('opaque-fixture');
      } finally {
        await gateway.close();
      }
    };
    await request('first');
    await request('first', false);
    await request('second');
    expect(getDb().prepare('SELECT requests,tokens->>\'$.total_tokens\' total FROM subscription_receipts').all())
      .toEqual([{requests:1,total:2003}]); // All three responses replay the same upstream ID.
    expect(JSON.parse(getDb().prepare('SELECT telemetry FROM subscription_receipts').pluck().get() as string))
      .toMatchObject({engine:agent,requestId:expect.any(String),tab:'tab',native:'first',origin:'平台内'});
    const calls = upstream.mock.calls.map(([url, init]) => {
      expect(String(url)).toBe('https://chatgpt.com/backend-api/codex/responses');
      const body = JSON.parse(init.body);
      expect(body).toMatchObject({
        model,
        store: false,
        stream: true,
        reasoning: { effort: 'high' },
        tools: [{ type: 'function', name: 'read' }],
      });
      expect(body.max_output_tokens).toBe(100);
      const identity = new Headers(init.headers);
      expect(identity.get('user-agent')).toBe('codex_cli_rs/' + identity.get('version') + ' (Ubuntu 22.4.0; x86_64) xterm-256color');
      expect(identity.get('originator')).toBe('codex_cli_rs');
      expect(body.service_tier).toBe('priority');
      expect(identity.get('x-codex-routing-hint')).toBe(`model=${body.model};tier=priority`);
      expect(identity.get('x-codex-beta-features')).toBe('remote_compaction_v2');
      // Body and headers each carry a scoped identity: the body uses the UUID
      // cache key, the headers the short isolated session id.
      expect(body.prompt_cache_key).not.toBe('random-client-value');
      expect(identity.get('conversation_id')).not.toBe(body.prompt_cache_key);
      expect(body.prompt_cache_key).toBe(body.client_metadata.session_id);
      // Only the underscore session headers reach this upstream endpoint.
      expect(identity.get('session_id')).toBe(identity.get('conversation_id'));
      expect(identity.get('session-id')).toBeNull();
      expect(identity.get('thread-id')).toBeNull();
      expect(identity.get('x-client-request-id')).toBeNull();
      expect(identity.get('openai-beta')).toBeNull();
      expect(identity.get('x-codex-installation-id')).toBe(body.client_metadata.installation_id);
      expect(body.client_metadata).toEqual({
        installation_id: expect.any(String),
        session_id: JSON.parse(identity.get('x-codex-turn-metadata')!).session_id,
        thread_id: JSON.parse(identity.get('x-codex-turn-metadata')!).thread_id,
        turn_id: JSON.parse(identity.get('x-codex-turn-metadata')!).turn_id,
      });
      return body.prompt_cache_key;
    });
    expect(upstream.mock.calls.map(([, init]) => new Headers(init.headers).get(state)))
      .toEqual([null, 'fixture-state', null]);
    const sessions = upstream.mock.calls.map(([, init]) => new Headers(init.headers).get('session_id'));
    expect(sessions[0]).toMatch(/^[0-9a-f]{16}$/);
    expect(sessions[1]).toBe(sessions[0]);
    expect(sessions[2]).not.toBe(sessions[0]);
    const turns = upstream.mock.calls.map(([, init]) => JSON.parse(new Headers(init.headers).get('x-codex-turn-metadata')!));
    expect(turns[0]).toMatchObject({
      installation_id: expect.any(String),
      session_id: expect.any(String),
      thread_id: expect.any(String),
      turn_id: expect.any(String),
      window_id: expect.any(String),
      turn_started_at_unix_ms: expect.any(Number),
    });
    expect(turns[0].thread_id).toBe(turns[1].thread_id);
    expect(turns[0].thread_id).not.toBe(turns[2].thread_id);
    expect(new Set(turns.map((turn) => turn.turn_id)).size).toBe(3);
    // A session belongs to one isolated conversation, a device to the account.
    expect(turns[0].session_id).toBe(turns[1].session_id);
    expect(turns[0].session_id).not.toBe(turns[2].session_id);
    expect(turns[0].installation_id).toBe(turns[2].installation_id);
    expect(turns[0].window_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(turns[0].window_id).toBe(turns[1].window_id);
    expect(turns[0].window_id).not.toBe(turns[2].window_id);
    expect(calls[0]).toBeTruthy();
    // The cache key follows the isolated conversation, so reconnecting keeps it
    // and a different conversation starts a new one.
    expect(calls[0]).toBe(calls[1]);
    expect(calls[0]).not.toBe(calls[2]);
    await request('third', true, true);
    expect(upstream).toHaveBeenCalledTimes(3);
    expect(engine.environment!.canUse(binding, user)).toBe(false);
  },
);
it('converts Claude requests with a scope-bound credential and refuses reuse after revocation', async () => {
  const env = 'claude-provider:_codex__sub_native';
  expect(visibleClaudeEnvironments(user).map((p) => p.id)).toContain(env);
  const session = { id: 'fixture', agent_environment_id: env, created_by_user_id: user };
  getDb().prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)').run('p', 'test', db.dir, user);
  getDb()
    .prepare(
      "INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,native_session_id,created_by_user_id,agent_environment_id) VALUES('fixture','p','test','running','session','claude','claude','test-native',?,?)",
    )
    .run(user, env);
  const provider = claudeRuntimeProvider(session, undefined, { materializeNative: false })!;
  expect(provider.direct?.(model)).toBeUndefined();
  const grant=provider.bindMessages!(model);
  const pi=await openGateway(managedProviders('pi',modelAccounts).source,{
    ...agentContext({id:'pi',agent_id:'pi',created_by_user_id:user,agent_environment_id:binding}),nativeId:'pi-native'
  },model);
  const app = Fastify();
  try {
    expect(pi.token===provider.authToken).toBe(true);
    await app.register(protocolProxyPlugin);
    const send = (key: string) =>
      app.inject({
        url: '/claude-providers/' + provider.id + '/v1/messages',
        method: 'POST',
        headers: { 'x-api-key': key,...grant.headers },
        payload: { model, messages: [{ role: 'user', content: 'hi' }], max_tokens: 321 },
      });
    expect((await send('wrong')).statusCode).toBe(401);
    const result = await send(provider.authToken);
    expect(JSON.parse(upstream.mock.calls[0][1].body).max_output_tokens).toBe(321);
    const identity = new Headers(upstream.mock.calls[0][1].headers);
    expect(identity.get('originator')).toBe('codex_cli_rs');
    expect(identity.get('user-agent')).toBe('codex_cli_rs/' + identity.get('version') + ' (Ubuntu 22.4.0; x86_64) xterm-256color');
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      content: [{ type: 'text', text: 'hello' }],
      usage: { cache_read_input_tokens: 1728 },
    });
    expect(getDb().prepare("SELECT requests,tokens->>'$.total_tokens' total FROM subscription_receipts").all())
      .toEqual([{requests:1,total:2003}]);
    expect(JSON.parse(getDb().prepare('SELECT telemetry FROM subscription_receipts').pluck().get() as string))
      .toMatchObject({engine:'claude',tab:'fixture',native:'test-native',project:'p',origin:'平台内'});
    deny();
    expect((await send(provider.authToken)).statusCode).toBe(403);
    await grant.close();
    expect((await send(provider.authToken)).statusCode).toBe(401);
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally {
    await grant.close();
    await pi.close();
    await app.close();
  }
});

it('uses the selected local account socket and rechecks access while authorization is in flight', async () => {
  vi.mocked(stream.withCodexConnection).mockRestore();
  const socket = db.dir + '/fixture.sock';
  vi.stubEnv('AGENTMANAGER_CODEX_STREAM_SOCKET', socket);
  const listener = createServer();
  const wss = new WebSocketServer({ server: listener });
  let revoke = false;
  wss.on('connection', (peer) =>
    peer.on('message', async (data) => {
      const { id, method, params } = JSON.parse(String(data));
      if (!id) return;
      if (revoke && method === 'getAuthStatus') deny();
      peer.send(JSON.stringify({ id, result: await rpc(method, params) }));
    }),
  );
  try {
    await new Promise<void>((resolve, reject) => listener.once('error', reject).listen(socket, resolve));
    const { sendSubscription } = await import('../src/services/agents/codex/subscription.js');
    const send = () =>
      sendSubscription(
        '_sub_native',
        user,
        'session',
        {
          model,
          input: [
            { role: 'system', content: 'instructions' },
            { role: 'user', content: 'hi' },
          ],
          stream: true,
        },
        new AbortController().signal,
      );
    expect((await send()).ok).toBe(true);
    const headers = new Headers(upstream.mock.calls[0][1].headers);
    expect(headers.get('user-agent')).toBe('codex_cli_rs/0.167.0-alpha.2 (Ubuntu 22.4.0; x86_64) xterm-256color');
    expect(headers.get('originator')).toBe('codex_cli_rs');
    expect(headers.get('version')).toBe('0.167.0-alpha.2');
    expect(JSON.parse(upstream.mock.calls[0][1].body)).toMatchObject({
      instructions: 'instructions',
      input: [{ role: 'user', content: 'hi' }],
    });
    revoke = true;
    await expect(send()).rejects.toThrow('账号已变化');
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally {
    for (const peer of wss.clients) peer.terminate();
    wss.close();
    await new Promise<void>((resolve) => listener.close(() => resolve()));
  }
});

it('refreshes once on a rejected bearer and never resubmits an ambiguous failure', async () => {
  const { sendSubscription } = await import('../src/services/agents/codex/subscription.js');
  const payload = { model, input: 'hi', stream: true };
  const send = () => sendSubscription('_sub_native', user, 'one', payload, new AbortController().signal);
  upstream.mockResolvedValueOnce(new Response(null, { status: 401 }));
  expect((await send()).status).toBe(200);
  expect(rpc).toHaveBeenCalledWith('getAuthStatus', { includeToken: true, refreshToken: true });
  expect(upstream.mock.calls[0][1].body).toEqual(upstream.mock.calls[1][1].body);
  upstream.mockRejectedValueOnce(Error('fixture timeout'));
  await expect(send()).rejects.toThrow('fixture timeout');
  expect(upstream).toHaveBeenCalledTimes(3);
  rpc.mockResolvedValueOnce({ account: { email: 'changed@example.invalid', type: 'chatgpt' } });
  await expect(send()).rejects.toThrow('订阅登录已变化');
  expect(upstream).toHaveBeenCalledTimes(3);
});
it('keeps the exact tool pair and signed reasoning in a repeated prefix and disallows unsupported continuations', async () => {
  const { sendSubscription } = await import('../src/services/agents/codex/subscription.js');
  const input = [
    { role: 'user', content: 'hi' },
    { type: 'reasoning', encrypted_content: 'fixture-record', summary: [] },
    { type: 'function_call', name: 'read', call_id: 'call_1', arguments: '{}' },
    { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
  ];
  const send = (body: object) =>
    sendSubscription(
      '_sub_native',
      user,
      'one',
      { model, input, stream: true, ...body },
      new AbortController().signal,
    );
  expect((await send({ previous_response_id: 'resp_not_retained' })).status).toBe(400);
  await send({});
  await send({ input: [...input, { role: 'user', content: 'more' }] });
  for (const [, init] of upstream.mock.calls)
    expect(JSON.parse(init.body).input.slice(0, input.length)).toEqual(input);
  expect(upstream).toHaveBeenCalledTimes(2);
});
it('distinguishes unknown cache counts, explicit misses and DeepSeek cache receipts', async () => {
  const { geminiUsage } = await import('../src/services/agents/gemini-bridge.js');
  const { chatUsageToResponsesUsage: usage } =
    await import('../src/services/agents/codex/responses-chat-bridge.js');
  expect(geminiUsage({ promptTokenCount: 16 })?.input_tokens_details?.cached_tokens).toBe(0);
  expect(
    geminiUsage({ promptTokenCount: 16, cachedContentTokenCount: 0 })?.input_tokens_details.cached_tokens,
  ).toBe(0);
  expect(usage({ prompt_tokens: 16 }).input_tokens_details.cached_tokens).toBe(0);
  expect(
    usage({ prompt_tokens: 16, prompt_cache_hit_tokens: 12, prompt_cache_miss_tokens: 4 }).input_tokens_details
      .cached_tokens,
  ).toBe(12);
  expect(
    usage({ prompt_tokens: 16, prompt_cache_hit_tokens: 12, prompt_cache_miss_tokens: 6 }).input_tokens_details
      .cached_tokens,
  ).toBe(0);
});
it.each(['pi', 'opencode', 'deepseek', 'freehand'])(
  'routes %s Grok and Gemini subscriptions to the existing authenticated bridge',
  async (agent) => {
    const { saveGrokCredential, grokCliBaseUrl } =
      await import('../src/services/agents/codex/grok-subscription.js');
    const { saveGeminiCredential, geminiCodeAssistBase } =
      await import('../src/services/agents/codex/gemini-subscription.js');
    const { updateAgentManagement } = await import('../src/services/agents/management-store.js');
    const creds = {
      accessToken: 'fixture-access',
      refreshToken: 'fixture-refresh',
      expiresAt: Date.now() + 3600000,
      email: 'fixture@example.invalid',
    };
    saveGrokCredential('grok', creds);
    saveGeminiCredential('gemini', { ...creds, projectId: 'test', tierName: 'Test', tierId: 'test' });
    updateAgentManagement('codex', (current) => ({
      ...current,
      providers: ['grok', 'gemini'].map((id) => ({
        id,
        name: id,
        kind: 'responses',
        enabled: true,
        fields: {
          models: [id + '-test'],
          authMode: id + '_subscription',
          baseUrl: id === 'grok' ? grokCliBaseUrl : geminiCodeAssistBase,
          protocol: id === 'grok' ? 'responses' : 'gemini',
        },
      })),
    }));
    const source = managedProviders(agent, modelAccounts).source;
    const {TurnUsage}=await import('../src/services/agents/stdio/usage.js');
    for (const id of ['grok', 'gemini']) {
      const selected = source.choices(user).find((p) => p.id === 'provider:' + id);
      expect(selected?.models).toEqual([id + '-test']);
      const route = source.route(selected!.id);
      expect(route.baseUrl).toMatch(
        new RegExp('^http://127[.]0[.]0[.]1:[0-9]+/api/codex-providers/' + id + '/v1$'),
      );
      expect(JSON.stringify([route, selected])).not.toMatch(/fixture-access|fixture-refresh/);
      const turn=new TurnUsage();
      const gateway=await openGateway(source,{
        ...agentContext({id:'tab',agent_id:agent,created_by_user_id:user,agent_environment_id:selected!.id}),
        nativeId:'fixture',projectPath:db.dir,
      },id+'-test',()=>turn,undefined,undefined,()=>user,true,
        {directClient:()=>true,nativeGemini:agent!=='freehand'});
      expect(gateway.direct,agent+' '+id).toBeUndefined();
      expect(gateway,agent+' '+id).not.toHaveProperty('credential');
      try {
        for(let repeat=0;repeat<2;repeat++){
          const response=await post(gateway.url+'/responses',{
            method:'POST',headers:{...gateway.headers,authorization:'Bearer '+gateway.token,'content-type':'application/json'},
            body:JSON.stringify({model:id+'-test',input:'hello',stream:true}),
          });
          expect(response.status).toBe(200);
          await response.text();
        }
        expect(turn.last?.input_tokens).toBe(2000);
        expect(getDb().prepare(`SELECT actor,cwd,model,requests,json_extract(tokens,'$.input_tokens') AS input
          FROM subscription_receipts WHERE account=? AND identity='api'`).all(selected!.id))
          .toEqual([{actor:user,cwd:db.dir,model:id+'-test',requests:1,input:2000}]);
      } finally { await gateway.close(); }
    }
  },
);

it.each(['pi','opencode','deepseek','freehand'])('applies internal forwarding edits to a running %s without altering its login', async agent => {
  const sdk=await import('../src/services/agents/codex/subscription-sdk.js');
  const send=vi.spyOn(sdk,'sdkSubscription').mockImplementation(async()=>new Response(
    'data: '+JSON.stringify(completion)+'\n\n',{headers:{'content-type':'text/event-stream'}}));
  const account=modelAccounts.account(user,binding).id;
  const gateway=await openGateway(managedProviders(agent,modelAccounts).source,{
    ...agentContext({id:'tab',agent_id:agent,created_by_user_id:user,agent_environment_id:binding}),nativeId:'fixture',
  },model);
  const call=async (extra:object={})=>post(gateway.url+'/responses',{
    method:'POST',headers:{...gateway.headers,authorization:'Bearer '+gateway.token,'content-type':'application/json'},
    body:JSON.stringify({model,input:'hello',...extra}),
  });
  try {
    const first=await call();
    expect(first.status).toBe(200);
    await first.text();
    expect(upstream).toHaveBeenCalledOnce();
    getDb().prepare("INSERT INTO model_sdk_settings(account,forwarding,concurrency,instances,idle_seconds) VALUES(?,'sdk',4,1,120)").run(account);
    const second=await call();
    expect(second.status).toBe(200);
    expect(await second.text()).toContain('hello');
    expect(send.mock.calls[0][1]).toMatchObject({account,key:'internal-'+account,resume:true});
    const rejected=await call({tools:[{type:'function',name:'run'}]});
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).toContain('unsupported_sdk_input');
    deny();
    const denied=await call();
    expect(denied.status).toBe(403);
    await denied.text();
    expect(send).toHaveBeenCalledOnce();
    expect(upstream).toHaveBeenCalledOnce();
  } finally { await gateway.close(); }
},30000);

it('keeps the native Codex and Claude account bindings outside shared Key transport', async () => {
  const {engineForEnvironment} = await import('../src/services/agents/codex/environments.js');
  const {claudeProviderForEnvironment, claudeProviderEnvironment} = await import('../src/services/agents/claude/providers.js');
  const engine=await engineForEnvironment('native');
  expect(engine.environmentId).toBe('native');
  expect(engine.provider).toBeUndefined();
  expect(await claudeProviderEnvironment(claudeProviderForEnvironment('anthropic'),'demo')).toBeUndefined();
  expect(upstream).not.toHaveBeenCalled();
});

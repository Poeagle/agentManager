import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { createServer } from 'node:http';
import * as zlib from 'node:zlib';
import WebSocket, { WebSocketServer } from 'ws';
import * as transport from '../src/services/agents/codex/subscription-transport.js';
import { requestMetadata, requestPayload } from '../src/services/agents/customer-request.js';
import { retainedCustomerClient } from '../src/services/agents/customer-client.js';
import { routingHint, turnStateScope } from '../src/services/agents/codex/subscription-request.js';
import Fastify from 'fastify';
import { authHook, createUser, createSession } from '../src/auth.js';
import { createTestDatabase } from './helpers/database.js';
import { getDb } from '../src/db/index.js';
import { agentRoutes } from '../src/routes/agent.js';
import { customerModelRoutes } from '../src/routes/customer-models.js';
import { installPlatformApiRegistry } from '../src/services/platform-ai/api-registry.js';
import {
  deriveAgentSecret,
  sealAgentSecret,
  writeAgentManagement,
} from '../src/services/agents/management-store.js';
import { saveGrokCredential, grokCliBaseUrl } from '../src/services/agents/codex/grok-subscription.js';
import { collectAccountStatus, initAccountStatus } from '../src/services/agents/codex/account-status.js';
import * as balance from '../src/services/agents/codex/engine-balance.js';
import * as stream from '../src/services/agents/codex/stream.js';

import { config } from '../src/config.js';
import { agentContext } from '../src/services/agents/index.js';
import { modelAccounts } from '../src/services/agents/model-accounts.js';
import { managedProviders } from '../src/services/agents/stdio/providers.js';
import { openGateway, type Gateway } from '../src/services/agents/stdio/provider.js';
import { codexProviderProxyPlugin } from '../src/services/agents/codex/responses-chat-bridge.js';
import {
  geminiCodeAssistBase,
  saveGeminiCredential,
} from '../src/services/agents/codex/gemini-subscription.js';

const network = globalThis.fetch;
let db: ReturnType<typeof createTestDatabase>,
  app: ReturnType<typeof Fastify>,
  admin: string,
  reader: string,
  issuer: string;
const url = '/api/agent-management/customer-keys';
const upstream = vi.fn();
const list = async () => (await app.inject({ url, headers: { cookie: admin } })).json();
const issue = (account: string, options = {}, cookie = admin) =>
  app.inject({
    url,
    method: 'POST',
    headers: { cookie },
    payload: {
      account,
      name: 'client',
      models: ['m1'],
      daily_limit: 2,
      days: 1,
      ...options,
    },
  });
const send = (key: any, body?: object, headers = {}, path = body ? 'responses' : 'models') =>
  app.inject({
    url: new URL(key.base_url).pathname + '/' + path,
    method: body ? 'POST' : 'GET',
    headers: { authorization: 'Bearer ' + key.secret, ...headers },
    payload: body,
  });
const input = { model: 'm1', input: 'hello' };
beforeEach(async () => {
  db = createTestDatabase();
  app = Fastify();
  installPlatformApiRegistry(app);
  app.addHook('onRequest', authHook);
  await app.register(agentRoutes, { prefix: '/api' });
  await app.register(codexProviderProxyPlugin, { prefix: '/api' });
  await app.register(customerModelRoutes, { prefix: '/api' });
  issuer = createUser({ username: 'manager', password: 'fixture-only', role: 'admin' }).id;
  admin = 'agentmanager_session=' + createSession(issuer);
  reader =
    'agentmanager_session=' + createSession(createUser({ username: 'member', password: 'fixture-only' }).id);
  vi.stubEnv('AGENTMANAGER_CUSTOMER_ORIGIN', '');
  vi.stubEnv('AGENTMANAGER_CUSTOMER_LAN_ORIGIN', '');
  vi.stubGlobal('fetch', upstream);
  upstream
    .mockReset()
    .mockImplementation(async () =>
      Response.json({ output: [], usage: { input_tokens: 5, output_tokens: 2 } }),
    );
});
afterEach(async () => {
  await app.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  db.cleanup();
});
async function setup(protocol = 'responses', daily_limit = 2) {
  const write = (payload: object) =>
    app.inject({
      url: '/api/agent-management/upstreams',
      method: 'PUT',
      headers: { cookie: admin },
      payload,
    });
  const upstreamId = (
    await write({ action: 'save_upstream', name: 'test', baseUrl: 'https://example.invalid/v1' })
  ).json().upstreams[0].id;
  for (const name of ['first', 'second']) {
    const result = await write({
      action: 'save_key',
      upstreamId,
      name,
      apiKey: 'fixture-' + name,
      fields: { protocol, models: ['m1', 'm2'] },
    });
    expect(result.statusCode).toBe(200);
  }
  const data = await list();
  expect(data.accounts).toHaveLength(2);
  const [one, two] = data.accounts;
  const created = await issue(one.id, { daily_limit });
  expect(created.statusCode).toBe(200);
  return { one, two, key: created.json() };
}

it('separates customer and admin credentials, accounts, models and network boundaries', async () => {
  const { one, two, key } = await setup();
  expect((await app.inject({ url, headers: { cookie: reader } })).statusCode).toBe(403);
  expect((await issue(one.id, {}, reader)).statusCode).toBe(403);
  expect((await issue(one.id, { authorized: true })).statusCode).toBe(200);
  expect((await issue(one.id, { authorized: false })).statusCode).toBe(400);
  expect((await issue('x'.repeat(24))).statusCode).toBe(403);
  expect((await issue(one.id, { models: ['removed'] })).statusCode).toBe(400);
  expect((await app.inject({ url, headers: { authorization: 'Bearer ' + key.secret } })).statusCode).toBe(
    401,
  );
  expect(new URL(key.base_url).pathname).toBe('/api/v1');
  expect(two.base_url).toBe(key.base_url);
  const otherKey = (await issue(two.id, { models: ['m2'] })).json();
  expect((await send(otherKey)).json().data.map((m: any) => m.id)).toEqual(['m2']);
  expect((await send(otherKey, input)).statusCode).toBe(403);
  const removed = await app.inject({
    url: '/api/model-gateway/' + one.id + '/v1/models',
    headers: { cookie: admin, authorization: 'Bearer ' + key.secret },
  });
  expect(removed.statusCode).not.toBe(200);
  expect((await send({ ...key, secret: 'unknown' }, undefined, { cookie: admin })).statusCode).toBe(401);
  expect((await send(key, undefined, { 'x-forwarded-for': '203.0.113.1' })).statusCode).toBe(403);
  expect(
    (
      await app.inject({
        url: new URL(key.base_url).pathname + '/models',
        remoteAddress: '203.0.113.1',
        headers: { authorization: 'Bearer ' + key.secret },
      })
    ).statusCode,
  ).toBe(403);
  expect((await send(key)).json().data.map((m: any) => m.id)).toEqual(['m1']);
  expect((await send(key, { ...input, model: 'm2' })).statusCode).toBe(403);
  for (const extra of [
    { previous_response_id: 'abc' },
    { tools: [{ type: 'file_search' }] },
    { input: [{ type: 'item_reference', id: 'other' }] },
  ]) {
    expect((await send(key, { ...input, ...extra })).statusCode).toBe(400);
  }
  expect(upstream).not.toHaveBeenCalled();
  expect(JSON.stringify(await list())).not.toContain(key.secret);
  expect(JSON.stringify(getDb().prepare('SELECT * FROM customer_model_keys').all())).not.toContain(
    key.secret,
  );
  expect(
    (await app.inject({ url: url + '/' + key.id, method: 'DELETE', headers: { cookie: reader } })).statusCode,
  ).toBe(403);
  for (let i = 0; i < 2; i++)
    expect(
      (await app.inject({ url: url + '/' + key.id, method: 'DELETE', headers: { cookie: admin } }))
        .statusCode,
    ).toBe(200);
  expect((await send(key)).statusCode).toBe(401);
});

it('recognizes the leading identity in clipped Responses snapshots without scanning user or tool text', () => {
  for (const role of ['developer', 'user', 'assistant']) {
    const input = [
      { type: 'message', role, content: [{ type: 'input_text', text: 'You are Codex, an agent.' }] },
    ];
    const clipped = JSON.stringify({ model: 'fixture', stream: true, input }).slice(0, -5);
    expect(retainedCustomerClient(clipped)).toBe(role === 'developer' ? 'Codex' : null);
  }
  expect(retainedCustomerClient('{"tools":[{"instructions":"You are Codex, an agent.')).toBeNull();
});

it('labels the calling agent from client headers and leading instructions only', async () => {
  const { key } = await setup('responses', 8);
  const cases = [
    [
      { input: [{ role: 'developer', content: [{ type: 'input_text', text: 'You are Codex, an agent.' }] }] },
      {},
      'Codex',
    ],
    [{ instructions: 'You are a coding assistant running inside pi, a coding agent harness.' }, {}, 'Pi'],
    [{ input: [{ role: 'system', content: 'You are an AI agent powered by DeepSeek Harness.' }] }, {}, 'dsh'],
    [{}, { 'x-opencode-session': 'private-session' }, 'OpenCode'],
    [{}, { 'user-agent': 'codex_cli_rs/1.2.3' }, 'Codex'],
    [{ instructions: 'You are Claude Code, an assistant.' }, {}, 'Claude Code'],
    [{ input: [{ role: 'user', content: 'You are Codex, an agent.' }] }, {}, null],
    [{ instructions: 'Review a prompt: You are Codex.' }, { 'user-agent': 'OpenAI/JS' }, null],
  ] as const;
  for (const [payload, headers] of cases)
    expect((await send(key, { ...input, ...payload }, headers)).statusCode).toBe(200);
  const calls = url + '/' + key.id + '/calls?view=table';
  expect((await app.inject({ url: calls, headers: { cookie: reader } })).statusCode).toBe(403);
  getDb().prepare('DELETE FROM customer_call_content WHERE key_id=?').run(key.id);
  const result = await app.inject({ url: calls, headers: { cookie: admin } });
  expect(
    result
      .json()
      .calls.map((c: { client_agent: string | null }) => c.client_agent)
      .reverse(),
  ).toEqual(cases.map(([, , label]) => label));
  expect(result.body).not.toContain('private-session');
  expect(result.body).not.toContain('codex_cli_rs');
});

it('backfills only retained legacy calls, including clipped requests, without reading user prompts as identity', async () => {
  const { key } = await setup('chat_completions', 3);
  for (const role of ['system', 'user', 'developer']) {
    const messages = [{ role, content: 'You are OpenCode, a coding assistant.' + 'x'.repeat(68000) }];
    expect((await send(key, { model: 'm1', messages }, {}, 'chat/completions')).statusCode).toBe(200);
  }
  const db = getDb();
  db.prepare('UPDATE customer_model_calls SET client_agent=NULL WHERE key_id=?').run(key.id);
  db.prepare(
    'UPDATE customer_call_content SET sealed=? WHERE call_id=(SELECT min(call_id) FROM customer_call_content)',
  ).run('unreadable');
  const last = db.prepare('SELECT max(call_id) FROM customer_call_content').pluck().get() as number;
  const legacy = {
    request: JSON.stringify({ messages: [{ role: 'developer', content: 'You are OpenCode, a coding assistant.' + 'x'.repeat(68000) }] }).slice(0, 65536),
    response: '',
    truncated: true,
  };
  db.prepare('UPDATE customer_call_content SET sealed=? WHERE call_id=?')
    .run(sealAgentSecret(JSON.stringify(legacy), 'customer-call:' + key.id + ':' + last), last);
  const content = await app.inject({ url: url + '/' + key.id + '/calls/' + last, headers: { cookie: admin } });
  expect(content.json()).toEqual(legacy);
  const read = async (cookie: string) =>
    (await app.inject({ url: url + '/' + key.id + '/calls', headers: { cookie } }))
      .json()
      .calls.map((c: { client_agent: string | null }) => c.client_agent);
  const peer =
    'agentmanager_session=' +
    createSession(createUser({ username: 'peer', password: 'fixture-only', role: 'admin' }).id);
  expect(await read(peer)).toEqual([null, null, null]);
  expect(await read(admin)).toEqual(['OpenCode', null, null]);
  db.prepare('DELETE FROM customer_call_content WHERE key_id=?').run(key.id);
  expect(await read(peer)).toEqual(['OpenCode', null, null]);
});

const localTools = [
  { type: 'namespace', name: 'local', tools: [{ type: 'function', name: 'read' }] },
  { type: 'custom', name: 'apply_patch' },
  { type: 'tool_search', execution: 'client' },
];
const question = {
  model: 'm1',
  stream: true,
  store: false,
  instructions: 'Help with HTML',
  input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Draw a bird' }] }],
  tools: [...localTools, { type: 'web_search' }, { type: 'image_generation' }],
  tool_choice: 'auto',
  parallel_tool_calls: true,
  include: ['reasoning.encrypted_content'],
  client_metadata: { session: 'private-client' },
  prompt_cache_options: { retention: 'in-memory' },
  stream_options: { include_obfuscation: false },
};

it('keeps inline Responses tool history stateless and rejects hosted or referenced inputs before charging', async () => {
  const { key } = await setup();
  for (const extra of [
    { tools: [{ type: 'namespace', tools: [{ type: 'file_search' }] }] },
    { tools: [{ type: 'tool_search', execution: 'server' }] },
    { tool_choice: { type: 'web_search' } },
    { tools: [{ type: 'web_search' }] },
    { input: [{ type: 'tool_search_output', execution: 'client', tools: [{ type: 'mcp' }] }] },
    { input: [{ type: 'additional_tools', tools: [{ type: 'code_interpreter' }] }] },
    { input: [{ type: 'custom_tool_call_output', output: [{ type: 'input_file', file_id: 'remote' }] }] },
    { input: [{ type: 'reasoning', id: 'remote' }] },
    { input: [{ type: 'item_reference', id: 'remote' }] },
    { previous_response_id: 'remote' },
    { store: true },
  ]) {
    expect((await send(key, { ...question, ...extra })).statusCode).toBe(400);
  }
  expect(upstream).not.toHaveBeenCalled();
  expect((await list()).keys[0].requests).toBe(0);
  const history = [
    ...question.input,
    { type: 'reasoning', encrypted_content: 'opaque-fixture', summary: [] },
    { type: 'tool_search_call', execution: 'client', call_id: 'a', arguments: {} },
    { type: 'tool_search_output', execution: 'client', call_id: 'a', tools: [localTools[0]] },
    { type: 'additional_tools', id: 'inline-1', tools: [localTools[0]] },
    { type: 'function_call', call_id: 'b', name: 'read', arguments: '{}' },
    { type: 'function_call_output', call_id: 'b', output: [{ type: 'input_text', text: 'result' }] },
    { type: 'custom_tool_call', call_id: 'c', name: 'apply_patch', input: 'edit' },
    { type: 'custom_tool_call_output', call_id: 'c', output: 'done' },
  ];
  expect((await send(key, { ...question, input: history, stream: false })).statusCode).toBe(200);
  expect(upstream).toHaveBeenCalledOnce();
  const forwarded = JSON.parse(upstream.mock.calls[0][1].body);
  expect(forwarded).toMatchObject({ input: history, store: false, tools: localTools });
  for (const field of ['client_metadata', 'prompt_cache_options', 'stream_options'])
    expect(forwarded).not.toHaveProperty(field);
});

it('reserves concurrent requests atomically, records receipts, isolates and reuses cache keys', async () => {
  const { one, key } = await setup();
  const statuses = await Promise.all([1, 2, 3].map(async () => (await send(key, input)).statusCode));
  expect(statuses.sort()).toEqual([200, 200, 429]);
  const stats = (await list()).keys[0];
  expect(stats).toMatchObject({
    today: 2,
    requests: 2,
    receipts: 2,
    input_tokens: 10,
    output_tokens: 4,
    cached_tokens: null,
  });
  const other = (await issue(one.id)).json();
  expect(other.base_url).toEqual(key.base_url);
  expect((await send(other, input)).statusCode).toBe(200);
  const keys = upstream.mock.calls.map(([url, options]) => {
    expect(url).toBe('https://example.invalid/v1/responses');
    expect(options.headers.authorization).toMatch(/^Bearer fixture-/);
    expect(options.redirect).toBe('error');
    return JSON.parse(options.body).prompt_cache_key;
  });
  expect(keys[0]).toBe(keys[1]);
  expect(keys[1]).not.toBe(keys[2]);
  const groups = getDb().prepare('SELECT cache_session FROM customer_model_calls ORDER BY id').pluck().all();
  expect(groups).toHaveLength(3);
  expect(groups[0]).toBe(groups[1]);
  expect(groups[1]).not.toBe(groups[2]);
  getDb().prepare('UPDATE customer_model_keys SET expires_at=0 WHERE id=?').run(other.id);
  expect((await send(other)).statusCode).toBe(401);
  getDb().prepare('UPDATE users SET disabled=1 WHERE id=?').run(issuer);
  expect((await send(key)).statusCode).toBe(401);
});

it('uses explicit session headers first and a stable initial prefix when no conversation ID is sent', async () => {
  const { key } = await setup('responses', 15);
  const first = [
    { role: 'developer', content: 'fixed' },
    { role: 'user', content: 'initial' },
  ];
  const next = [...first, { role: 'assistant', content: 'answer' }, { role: 'user', content: 'next' }];
  const cacheKey = async (input: unknown, headers = {}, extra = {}) => {
    const r = await send(key, { model: 'm1', input, ...extra }, headers);
    expect(r.statusCode).toBe(200);
    const options = upstream.mock.calls.at(-1)![1];
    const value = JSON.parse(options.body).prompt_cache_key;
    expect(value).toBe(options.headers.session_id);
    return value;
  };
  const initial = await cacheKey(first);
  expect(await cacheKey(next, { 'x-request-id': 'rotating' })).toBe(initial);
  expect(await cacheKey([first[0], { role: 'user', content: 'other' }])).not.toBe(initial);
  const withTools = await cacheKey(first, {}, { tools: localTools });
  expect(withTools).not.toBe(initial);
  const reordered = localTools.map((tool) => Object.fromEntries(Object.entries(tool).reverse()));
  expect(await cacheKey(next, {}, { tools: reordered })).toBe(withTools);
  expect(await cacheKey('initial')).toBe(
    await cacheKey([{ role: 'user', content: [{ type: 'input_text', text: 'initial' }] }, ...next.slice(2)]),
  );
  const session = await cacheKey(first, { 'session-id': 'thread' });
  expect(
    await cacheKey(next, { 'session-id': ' ', 'x-session-id': 'thread' }, { prompt_cache_key: 'other' }),
  ).toBe(session);
  expect(await cacheKey('different', { 'x-conversation-id': 'thread' })).toBe(session);
  expect(await cacheKey('different', {}, { prompt_cache_key: 'thread' })).toBe(session);
  expect(await cacheKey('different', { 'x-opencode-session': 'thread-b' })).not.toBe(session);
  const log = await app.inject({ url: url + '/' + key.id + '/calls', headers: { cookie: admin } });
  expect(log.body).not.toContain('thread');
  expect(log.body).not.toContain(session);
  const groups = log
    .json()
    .calls.reverse()
    .map((c: { cache_session: string }) => c.cache_session);
  expect(groups[0]).toMatch(/^P-[0-9a-f]{12}$/);
  expect(groups[1]).toBe(groups[0]);
  expect(groups[2]).not.toBe(groups[0]);
  expect(groups[3]).toBe(groups[4]);
  expect(groups[7]).toMatch(/^S-[0-9a-f]{12}$/);
  expect(groups.slice(7, 11)).toEqual(Array(4).fill(groups[7]));
  expect(groups[11]).not.toBe(groups[7]);
});

it('streams Chat Completions with bounded usage accounting and hides provider failures', async () => {
  const { key } = await setup('chat_completions');
  expect((await send(key, input)).statusCode).toBe(400);
  const body = {
    model: 'm1',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
    prompt_cache_key: 'client-session',
  };
  const invalid = {
    role: 'assistant',
    tool_calls: [{ type: 'function', id: 'a', function: { name: 'math', arguments: '{}' } }],
    content: [{ type: 'file', file: { file_id: 'other' } }],
  };
  expect((await send(key, { ...body, messages: [invalid] }, {}, 'chat/completions')).statusCode).toBe(400);
  const sse =
    'data: {"usage":{"prompt_tokens":234,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":100}}}\n\ndata: [DONE]\n\n';
  upstream.mockResolvedValueOnce(new Response(sse, { headers: { 'content-type': 'text/event-stream' } }));
  expect((await send(key, body, {}, 'chat/completions')).body).toBe(sse);
  const forwarded = upstream.mock.calls[0][1];
  expect(JSON.parse(forwarded.body).prompt_cache_key).toBe(forwarded.headers['session-id']);
  expect(forwarded.body).not.toContain('client-session');
  expect((await list()).keys[0]).toMatchObject({ receipts: 1, cached_tokens: 100 });
  upstream.mockResolvedValueOnce(new Response('sensitive', { status: 401 }));
  const failed = await send(key, body, {}, 'chat/completions');
  expect(failed.statusCode).toBe(502);
  expect(failed.body).not.toContain('sensitive');
  expect(upstream).toHaveBeenCalledTimes(2);
});

it('issues directly on the Grok bridge and rejects replacement logins', async () => {
  writeAgentManagement('codex', {
    defaults: {},
    providers: [
      {
        id: 'sample',
        kind: 'api',
        enabled: true,
        name: 'Example',
        fields: {
          authMode: 'grok_subscription',
          baseUrl: grokCliBaseUrl,
          protocol: 'responses',
          models: ['m1'],
        },
      },
    ],
  });
  const credential = {
    accessToken: 'fixture',
    refreshToken: 'fixture',
    expiresAt: Date.now() + 1000000,
    email: 'one@example.invalid',
  };
  saveGrokCredential('sample', credential);
  const account = (await list()).accounts[0];
  expect(account.enabled).toBe(true);
  expect((await issue(account.id, {}, reader)).statusCode).toBe(403);
  const key = (await issue(account.id)).json();
  expect((await send(key, input)).statusCode).toBe(200);
  expect(upstream.mock.calls[0][0]).toContain('/api/codex-providers/sample/v1/responses');
  saveGrokCredential('sample', { ...credential, email: 'two@example.invalid' });
  expect((await send(key, input)).statusCode).toBe(403);
});

const engineAgent = 'codex_cli_rs/0.166.0 (fixture OS; arm64) private-terminal (editor; 1.2.3)';

async function subscriptionKey(model = 'm1', userAgent: string | null = engineAgent) {
  initAccountStatus();
  const rpc = vi.fn(
    async (method: string) =>
      ({
        'config/read': { config: { model } },
        'account/read': { account: { type: 'chatgpt', email: 'test@example.invalid', planType: 'pro' } },
        getAuthStatus: { authMethod: 'chatgpt', authToken: 'opaque-fixture' },
      })[method] ?? {},
  );
  vi.spyOn(stream, 'withCodexConnection').mockImplementation(async (callback) =>
    callback(rpc, { userAgent, closed: Promise.resolve() }),
  );
  await collectAccountStatus('native');
  vi.spyOn(balance, 'cachedEngineModelCatalog').mockReturnValue({
    state: 'ready',
    checked_at: null,
    default_model: model,
    models: [
      {
        model,
        name: 'm1',
        description: '',
        defaultEffort: 'high',
        efforts: [{ value: 'high', description: '' }],
      },
    ],
  });
  const account = (await list()).accounts[0];
  expect(account.enabled).toBe(true);
  expect((await issue(account.id, {}, reader)).statusCode).toBe(403);
  const response = await app.inject({
    url,
    method: 'POST',
    headers: { cookie: admin },
    payload: { account: account.id, name: 'demo', models: [model] },
  });
  expect(response.statusCode).toBe(200);
  const key = response.json();
  return key;
}

it('scopes subscription turn state to a key and session, without relaying client identity or upstream secrets', async () => {
  const key = await subscriptionKey();
  const second = (await issue((await list()).accounts[0].id)).json();
  const state = 'x-codex-turn-state';
  const sse =
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":2}}}\n\n';
  upstream.mockImplementation(
    async () =>
      new Response(sse, {
        headers: { 'content-type': 'text/event-stream', [state]: 'private-state', 'set-cookie': 'private' },
      }),
  );
  const invoke = (k: any, session: string, token: string) =>
    send(k, question, {
      session_id: session,
      [state]: token,
      'user-agent': 'untrusted',
      originator: 'untrusted',
      version: '99.99.99',
      'x-client-version': 'untrusted',
      'x-stainless-os': 'untrusted',
    });
  const first = await invoke(key, 'one', 'fake');
  expect(first.statusCode).toBe(200);
  const ticket = first.headers[state] as string;
  expect(ticket).toBeTruthy();
  expect(ticket).not.toContain('private-state');
  expect(first.headers['set-cookie']).toBeUndefined();
  await invoke(key, 'one', ticket);
  await invoke(key, 'two', ticket);
  await invoke(second, 'one', ticket);
  await invoke(key, 'one', 'X' + ticket.slice(2));
  const inferred = await send(key, question, { [state]: ticket });
  expect(inferred.headers[state]).toBeUndefined();
  expect(upstream.mock.calls.map(([, init]) => new Headers(init.headers).get(state))).toEqual([
    null,
    'private-state',
    null,
    null,
    null,
    null,
  ]);
  for (const [, init] of upstream.mock.calls) {
    const headers = new Headers(init.headers);
    expect(headers.get('user-agent')).toBe('codex_cli_rs/0.166.0 (Ubuntu 22.4.0; x86_64) xterm-256color');
    expect(headers.get('originator')).toBe('codex_cli_rs');
    expect(headers.get('version')).toBe('0.166.0');
    expect(headers.has('x-client-version')).toBe(false);
    expect(headers.has('x-stainless-os')).toBe(false);
  }
  expect(first.body).toBe(sse);
  const calls = url + '/' + key.id + '/calls';
  const page = await app.inject({ url: calls, headers: { cookie: admin } });
  const detail = await app.inject({
    url: calls + '/' + page.json().calls.at(-1).id,
    headers: { cookie: admin },
  });
  for (const secret of [ticket, 'private-state']) {
    expect(detail.body).not.toContain(secret);
    expect(page.body).not.toContain(secret);
  }
});

it('accepts legacy client functions and limits on subscription Responses only', async () => {
  const key = await subscriptionKey();
  upstream.mockImplementation(
    async () =>
      new Response(
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  );
  const fn = { name: 'read', description: 'local', parameters: { type: 'object' }, strict: true };
  const body = {
    model: 'm1',
    input: 'hello',
    stream: true,
    max_tokens: 89,
    functions: [fn],
    function_call: { name: 'read' },
  };
  expect((await send(key, body)).statusCode).toBe(200);
  const forwarded = JSON.parse(upstream.mock.calls[0][1].body);
  expect(forwarded).toMatchObject({
    input: [{ type: 'message', role: 'user', content: 'hello' }],
    max_output_tokens: 89,
    tools: [{ type: 'function', ...fn }],
    tool_choice: { type: 'function', name: 'read' },
  });
  expect(forwarded).not.toHaveProperty('functions');
  expect(forwarded).not.toHaveProperty('max_tokens');
  const tool = { type: 'function', function: fn };
  const second = {
    ...question,
    tools: [tool],
    tool_choice: tool,
    max_tokens: 90,
    max_output_tokens: 98,
    input: [
      ...question.input,
      { type: 'function_call', name: 'read', call_id: 'c', arguments: '{}' },
      { role: 'tool', tool_call_id: 'c', content: [{ type: 'text', text: 'result' }] },
    ],
  };
  expect((await send(key, second)).statusCode).toBe(200);
  const next = JSON.parse(upstream.mock.calls[1][1].body);
  expect(next.max_output_tokens).toBe(98);
  expect(next.input.at(-1)).toEqual({ type: 'function_call_output', call_id: 'c', output: 'result' });
  expect(next.tools[0]).toMatchObject({ type: 'function', ...fn });
  expect(next.tool_choice).toEqual({ type: 'function', name: 'read' });
  await send(key, { ...question, max_output_tokens: null });
  expect(JSON.parse(upstream.mock.calls[2][1].body)).not.toHaveProperty('max_output_tokens');
  for (const invalid of [
    { functions: [{ type: 'image_generation' }] },
    { function_call: { type: 'file_search' } },
    { functions: 123 },
  ]) {
    expect((await send(key, { ...body, ...invalid })).statusCode).toBe(400);
  }
  expect(upstream).toHaveBeenCalledTimes(3);
});

it('repairs rejected optional reasoning once without replaying accepted or unrelated errors', async () => {
  const key = await subscriptionKey();
  const turn = {
    ...question,
    input: [{ type: 'reasoning', encrypted_content: 'fixture' }, ...question.input],
  };
  const reject = (status = 400, code = 'invalid_encrypted_content') =>
    Response.json({ error: { code, message: 'private' } }, { status });
  upstream
    .mockResolvedValueOnce(reject())
    .mockResolvedValueOnce(
      new Response(
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    );
  const result = await send(key, turn);
  expect(result.statusCode).toBe(200);
  expect(result.body).not.toContain('private');
  const [first, second] = upstream.mock.calls.map(([, init]) => JSON.parse(init.body));
  expect(first.input).toEqual(turn.input);
  expect(second).toEqual({ ...first, input: question.input });
  upstream.mockImplementation(async () => reject());
  expect((await send(key, turn)).statusCode).toBe(400);
  expect(upstream).toHaveBeenCalledTimes(4);
  await send(key, question);
  upstream.mockResolvedValueOnce(reject(400, 'other'));
  await send(key, turn);
  upstream.mockResolvedValueOnce(reject(500));
  await send(key, turn);
  expect(upstream).toHaveBeenCalledTimes(7);
  upstream.mockResolvedValueOnce(new Response('bad json', { status: 400 }));
  expect((await send(key, turn)).statusCode).toBe(400);
  upstream.mockResolvedValueOnce(
    Response.json(
      { error: { code: 'invalid_encrypted_content', message: 'x'.repeat(65536) } },
      { status: 400 },
    ),
  );
  expect((await send(key, turn)).statusCode).toBe(400);
  expect(upstream).toHaveBeenCalledTimes(9);
});

it.each([null, 'unknown/0.123.4', 'codex_cli_rs/broken (OS 1.2.3)', 'codex_cli_rs/0.123.4\r\nx: test', 'codex_cli_rs/0.143.9'])(
  'uses the canonical Codex identity when the engine version is absent or too old (%s)',
  async (userAgent) => {
    const key = await subscriptionKey('m1', userAgent);
    upstream.mockResolvedValueOnce(
      new Response('data: {"type":"response.completed","response":{}}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    expect((await send(key, question, { version: '9.9.9', originator: 'untrusted' })).statusCode).toBe(200);
    const headers = new Headers(upstream.mock.calls[0][1].headers);
    expect(headers.get('user-agent')).toBe('codex_cli_rs/0.177.3 (Ubuntu 22.4.0; x86_64) xterm-256color');
    expect(headers.get('originator')).toBe('codex_cli_rs');
    expect(headers.get('version')).toBe('0.177.3');
  },
);

it('derives routing only from valid final model and effective tier', () => {
  for (const model of ['', 'm;tier=priority', 'a=b', 'x\ny']) expect(routingHint({ model })).toBeUndefined();
  for (const tier of ['fast', 'priority', 'flex', 'ultrafast', 'default', 'other']) {
    const expected =
      { fast: ';tier=priority', priority: ';tier=priority', flex: ';tier=flex', ultrafast: ';tier=ultrafast' }[tier] ?? '';
    expect(routingHint({ model: ' m1 ', service_tier: tier })).toBe('model=m1' + expected);
  }
});

it('uses client language and beta features but derives routing from the submitted model', async () => {
  const key = await subscriptionKey();
  upstream.mockResolvedValueOnce(
    new Response('data: {"type":"response.completed","response":{}}\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    }),
  );
  const result = await send(key, { ...question, service_tier: 'fast' }, {
    'accept-language': 'zh-CN, en;q=0.8',
    'x-codex-beta-features': 'fixture_feature',
    'x-codex-routing-hint': 'model=other;tier=priority',
    'x-codex-turn-metadata': '{"private":"fixture"}',
  });
  expect(result.statusCode).toBe(200);
  const init = upstream.mock.calls[0][1];
  const headers = new Headers(init.headers);
  expect(headers.get('accept-language')).toBe('zh-CN, en;q=0.8');
  expect(headers.get('x-codex-beta-features')).toBe('fixture_feature');
  // The caller's tier reaches the upstream, and the gateway ignores a
  // caller-supplied routing hint in favour of the submitted model.
  expect(headers.get('x-codex-routing-hint')).toBe('model=m1;tier=priority');
  expect(JSON.parse(init.body).service_tier).toBe('priority');
  expect(JSON.parse(headers.get('x-codex-turn-metadata')!)).toMatchObject({
    private: 'fixture',
    installation_id: headers.get('x-codex-installation-id'),
    session_id: JSON.parse(init.body).client_metadata.session_id,
    thread_id: JSON.parse(init.body).client_metadata.thread_id,
    window_id: headers.get('x-codex-window-id'),
    turn_id: expect.any(String),
    turn_started_at_unix_ms: expect.any(Number),
  });
});

it('normalizes only direct Responses tiers and rejects invalid tiers before charging a key', async () => {
  const key = await subscriptionKey();
  for (const service_tier of [' ', 'other', 1, {}, ['fast']]) {
    const rejected = await send(key, { ...question, service_tier });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error.code).toBe('unsupported_parameter');
  }
  const chat = { model: 'm1', messages: [{ role: 'user', content: 'hi' }], service_tier: 'fast' };
  expect((await send(key, chat, {}, 'chat/completions')).statusCode).toBe(400);
  expect((await list()).keys[0].requests).toBe(0);
  expect(upstream).not.toHaveBeenCalled();
  upstream.mockImplementation(async () => new Response('data: {"type":"response.completed","response":{}}\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  }));
  for (const [service_tier, effective] of [
    [' FAST ', 'priority'], ['priority', 'priority'], ['flex', 'flex'], ['ultrafast', 'ultrafast'],
    ['auto', 'auto'], ['default', 'default'], ['scale', 'scale'], [null, undefined], [undefined, undefined],
  ]) {
    expect((await send(key, { ...question, service_tier })).statusCode).toBe(200);
    const init = upstream.mock.calls.at(-1)![1];
    expect(JSON.parse(init.body).service_tier).toBe(effective);
    const suffix = effective && ['priority', 'flex', 'ultrafast'].includes(effective) ? `;tier=${effective}` : '';
    expect(new Headers(init.headers).get('x-codex-routing-hint')).toBe('model=m1' + suffix);
  }
});

it('scopes a distinct Codex cache key inside the selected session', async () => {
  const key = await subscriptionKey();
  upstream.mockImplementation(async () => new Response('data: {"type":"response.completed","response":{}}\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  }));
  const submit = async (session_id: string, prompt_cache_key: string) => {
    expect((await send(key, { ...question, prompt_cache_key }, { session_id })).statusCode).toBe(200);
    const init = upstream.mock.calls.at(-1)![1];
    const body = JSON.parse(init.body);
    expect(init.body).not.toContain('private-');
    return { header: new Headers(init.headers).get('session_id'), session: body.client_metadata.session_id, cache: body.prompt_cache_key };
  };
  const first = await submit('private-one', 'private-one');
  const split = await submit('private-one', 'private-cache');
  expect(split.header).toBe(first.header);
  expect(split.session).toBe(first.session);
  expect(split.cache).not.toBe(first.cache);
  expect(await submit('private-one', 'private-cache')).toEqual(split);
  expect((await submit('private-other', 'private-cache')).cache).not.toBe(split.cache);
});

it('keeps complete turn metadata stable across tool continuations without forwarding client IDs', async () => {
  const key = await subscriptionKey();
  upstream.mockImplementation(async () => new Response('data: {"type":"response.completed","response":{}}\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  }));
  const submit = async (turn_id: string, turn_started_at_unix_ms: unknown) => {
    const value = {
      turn_id, turn_started_at_unix_ms, window_id: 'private-window', sandbox: 'workspace-write',
      'session-id': 'private-id', 'X-Codex-Installation-Id': 'private-device', 'x-client-request-id': 'private-request',
    };
    const result = await send(key, { ...question, prompt_cache_key: 'private-session' }, {
      session_id: 'private-session', 'x-codex-turn-metadata': JSON.stringify(value),
    });
    expect(result.statusCode).toBe(200);
    const init = upstream.mock.calls.at(-1)![1];
    const headers = new Headers(init.headers);
    const metadata = JSON.parse(headers.get('x-codex-turn-metadata')!);
    expect(metadata.window_id).toMatch(/^[0-9a-f-]{36}$/);
    expect(metadata.window_id).toBe(headers.get('x-codex-window-id'));
    expect(metadata.turn_id).toBe(JSON.parse(init.body).client_metadata.turn_id);
    expect(JSON.stringify(metadata) + init.body).not.toContain('private-');
    return metadata;
  };
  const start = 1798790909033;
  const first = await submit('private-turn', start);
  expect(first.turn_started_at_unix_ms).toBe(start);
  expect(await submit('private-turn', start)).toEqual(first);
  expect((await submit('private-next', start)).turn_id).not.toBe(first.turn_id);
  expect((await submit('private-turn', -1)).turn_started_at_unix_ms).toBeGreaterThan(0);
});

it('replaces client identity in complete subscription turn metadata and keeps one device per account', async () => {
  const key = await subscriptionKey();
  const other = (await issue((await list()).accounts[0].id)).json();
  const header = 'x-codex-turn-metadata';
  upstream.mockImplementation(async () => new Response('data: {"type":"response.completed","response":{}}\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  }));
  const submit = async (client = key, session = 'one', turn = 'first') => {
    const value = JSON.stringify({
      session_id: 'private', thread_id: 'thread', turn_id: turn, installation_id: 'secret',
      sandbox: 'workspace-write', thread_source: 'user',
    });
    expect((await send(client, question, { session_id: session, [header]: value })).statusCode).toBe(200);
    const headers = new Headers(upstream.mock.calls.at(-1)![1].headers);
    const metadata = JSON.parse(headers.get(header)!);
    const sent = JSON.parse(upstream.mock.calls.at(-1)![1].body);
    expect(metadata).toMatchObject({ sandbox: 'workspace-write', thread_source: 'user' });
    expect(metadata.installation_id).toBe(headers.get('x-codex-installation-id'));
    expect(metadata.session_id).toBe(sent.client_metadata.session_id);
    expect(metadata.thread_id).toBe(sent.client_metadata.thread_id);
    expect(metadata.window_id).toBe(headers.get('x-codex-window-id'));
    expect(headers.has('session-id')).toBe(false);
    expect(headers.has('thread-id')).toBe(false);
    expect(headers.has('x-client-request-id')).toBe(false);
    expect(headers.has('openai-beta')).toBe(false);
    expect(headers.get('session_id')).toMatch(/^[0-9a-f]{16}$/);
    expect(headers.get('session_id')).toBe(headers.get('conversation_id'));
    expect(sent.prompt_cache_key).toBe(sent.client_metadata.session_id);
    expect(sent.client_metadata).toEqual({
      installation_id: metadata.installation_id, session_id: metadata.session_id,
      thread_id: metadata.thread_id, turn_id: metadata.turn_id,
    });
    expect(metadata.installation_id).not.toBe('secret');
    expect(metadata.thread_id).not.toBe('thread');
    expect(metadata.turn_id).not.toBe(turn);
    return metadata;
  };
  const first = await submit();
  const again = await submit();
  expect(again).toMatchObject({
    installation_id: first.installation_id, session_id: first.session_id, thread_id: first.thread_id,
  });
  expect(again.turn_id).not.toBe(first.turn_id);
  const next = await submit(key, 'one', 'second');
  expect(next.thread_id).toBe(first.thread_id);
  expect(next.turn_id).not.toBe(first.turn_id);
  const separate = await submit(other);
  expect(separate.installation_id).toBe(first.installation_id);
  // One device per account, but each isolated conversation is its own session.
  expect(separate.session_id).not.toBe(first.session_id);
  expect(separate.thread_id).not.toBe(first.thread_id);
  expect((await submit(key, 'two')).thread_id).not.toBe(first.thread_id);
  const identity = ['installation_id', 'session_id', 'thread_id', 'turn_id', 'turn_started_at_unix_ms', 'window_id'];
  for (const value of ['invalid', 'null', '{"turn_id":123}', JSON.stringify({ turn_id: 'a'.repeat(4096) })]) {
    expect((await send(key, question, { [header]: value })).statusCode).toBe(200);
    const headers = new Headers(upstream.mock.calls.at(-1)![1].headers);
    expect(Object.keys(JSON.parse(headers.get(header)!)).sort()).toEqual(identity);
  }
});

it('does not accept expired or malformed turn hints', () => {
  const scope = turnStateScope('example', 'fake@example.invalid');
  const ticket = scope.issue('opaque');
  expect(scope.read(ticket)).toBe('opaque');
  expect(scope.read(ticket + '!')).toBeUndefined();
  expect(scope.issue('x'.repeat(2049))).toBeUndefined();
  expect(scope.issue('a\nb')).toBeUndefined();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 16 * 60000);
  expect(scope.read(ticket)).toBeUndefined();
});

it.runIf(typeof zlib.zstdDecompressSync === 'function')(
  'compresses all nonempty subscription HTTP bodies when opted in',
  async () => {
    const key = await subscriptionKey();
    const big = { ...question, input: 'hello '.repeat(5000) };
    upstream.mockImplementation(
      async () =>
        new Response(
          'data: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
          { headers: { 'content-type': 'text/event-stream' } },
        ),
    );
    await send(key, big);
    vi.stubEnv('AGENTMANAGER_CODEX_SUBSCRIPTION_ZSTD', 'true');
    await send(key, question);
    await send(key, big);
    const init = upstream.mock.calls.map(([, init]) => init);
    expect(init.map((i) => new Headers(i.headers).get('content-encoding'))).toEqual([null, 'zstd', 'zstd']);
    expect(JSON.parse(zlib.zstdDecompressSync(init[1].body).toString()).model).toBe('m1');
    expect(init[2].body.length).toBeLessThan(init[0].body.length);
    const [plain, compressed] = [JSON.parse(init[0].body), JSON.parse(zlib.zstdDecompressSync(init[2].body).toString())];
    expect(compressed).toEqual({ ...plain, client_metadata: compressed.client_metadata });
    expect(compressed.client_metadata.thread_id).toBe(plain.client_metadata.thread_id);
  },
);

it('negotiates subscription WebSockets, only falling back before submission on unsupported upgrades', async () => {
  const key = await subscriptionKey();
  let fallback: Headers | undefined;
  const http = createServer((req, res) => {
    fallback = new Headers(req.headers as Record<string, string>);
    req.resume();
    res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
    res.end('data: ' + JSON.stringify(done) + '\n\n');
  });
  const ws = new WebSocketServer({ noServer: true });
  const sent: any[] = [];
  const handshakes: any[] = [];
  let rejectCode = 0;
  const done = {
    type: 'response.completed',
    response: { id: 'fixture', usage: { input_tokens: 5, output_tokens: 2 } },
  };
  ws.on('headers', (headers) => headers.push('x-codex-turn-state: private-state'));
  http.on('upgrade', (req, socket, head) => {
    handshakes.push(req.headers);
    if (rejectCode) {
      socket.end('HTTP/1.1 ' + rejectCode + ' Rejected\r\nRetry-After: 30\r\nContent-Length: 0\r\n\r\n');
      rejectCode = 0;
      return;
    }
    ws.handleUpgrade(req, socket, head, (client) => {
      client.on('error', () => {});
      client.on('message', (bytes) => {
        sent.push(JSON.parse(bytes.toString()));
        if (sent.length === 3) return client.terminate();
        client.send(JSON.stringify(done));
      });
    });
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  try {
    vi.spyOn(transport, 'openSubscriptionSocket').mockImplementation(
      (headers) => new WebSocket('ws://127.0.0.1:' + (http.address() as any).port, { headers }),
    );
    vi.stubEnv('AGENTMANAGER_CODEX_SUBSCRIPTION_TRANSPORT', 'websocket');
    const first = await send(
      key,
      { ...question, max_output_tokens: 120, service_tier: 'fast' },
      {
        session_id: 'one', 'user-agent': 'client-a', version: 'private-a', originator: 'client-a',
        'x-client-request-id': 'private-request',
        'x-codex-routing-hint': 'model=wrong;tier=priority',
        'x-codex-turn-metadata': '{"turn_id":"private-turn","sandbox":"workspace-write"}',
      },
    );
    expect(first.statusCode).toBe(200);
    expect(first.body).toContain('response.completed');
    expect(sent[0]).toMatchObject({
      type: 'response.create',
      model: 'm1',
      store: false,
      input: question.input,
    });
    const calls = url + '/' + key.id + '/calls';
    const read = async (path: string) => (await app.inject({ url: path, headers: { cookie: admin } })).json();
    const latest = async () => (await read(calls + '/' + (await read(calls)).calls[0].id)).forwarded;
    const wsRequest = await latest();
    expect(wsRequest.method).toBe('WebSocket');
    expect(JSON.parse(wsRequest.payload)).toEqual(sent[0]);
    expect(wsRequest.headers).toContainEqual(['authorization', '[REDACTED]']);
    expect(sent[0]).toMatchObject({ stream: true, service_tier: 'priority' });
    expect(sent[0].client_metadata['x-codex-turn-metadata']).toBe(handshakes[0]['x-codex-turn-metadata']);
    expect(JSON.stringify(sent[0])).not.toContain('private-turn');
    expect(sent[0].prompt_cache_key).toBe(handshakes[0]['session-id']);
    expect(fallback).toBeUndefined();
    expect(sent[0].max_output_tokens).toBe(120);
    expect(sent[0].client_metadata.installation_id).toBe(handshakes[0]['x-codex-installation-id']);
    expect(sent[0].client_metadata.thread_id).toBe(
      JSON.parse(String(handshakes[0]['x-codex-turn-metadata'])).thread_id,
    );
    expect(handshakes[0]['openai-beta']).toContain('responses_websockets');
    const state = 'x-codex-turn-state';
    const next = await send(
      key,
      { ...question, stream: false },
      { session_id: 'one', [state]: first.headers[state] as string, 'x-client-request-id': 'private-request' },
    );
    expect(next.json()).toEqual(done.response);
    expect(handshakes[1][state]).toBe('private-state');
    expect(handshakes[0]['x-client-request-id']).not.toBe('private-request');
    expect(handshakes[0]['x-client-request-id']).toBe(handshakes[1]['x-client-request-id']);
    const lost = await send(key, question);
    expect(lost.body).toContain('response.failed');
    const page = await app.inject({ url: url + '/' + key.id + '/calls', headers: { cookie: admin } });
    expect(page.json().calls.map((c: any) => [c.http_status, c.status])).toEqual([
      [101, 'failed'],
      [101, 'success'],
      [101, 'success'],
    ]);
    rejectCode = 429;
    const limited = await send(key, question);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('30');
    rejectCode = 401;
    expect((await send(key, question)).body).toContain('response.completed');
    expect(sent).toHaveLength(4);
    expect(handshakes).toHaveLength(6);
    expect(upstream).not.toHaveBeenCalled();
    rejectCode = 426;
    upstream.mockImplementationOnce((_url, init) =>
      network('http://127.0.0.1:' + (http.address() as any).port, init),
    );
    expect((await send(key, question, { 'x-codex-turn-metadata': '{"turn_id":"one"}' })).body).toContain('response.completed');
    const metadata = 'x-codex-turn-metadata';
    expect((await latest()).method).toBe('POST');
    expect(fallback?.get(metadata)).toBeTruthy();
    expect(handshakes.at(-1)?.[metadata]).toBe(fallback?.get(metadata));
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(4);
    expect(fallback).toBeDefined();
    for (const [index, handshake] of handshakes.entries()) {
      expect(handshake.originator).toBe('codex_cli_rs');
      expect(handshake.version).toBe('0.166.0');
      expect(handshake['x-codex-routing-hint']).toBe(index === 0 ? 'model=m1;tier=priority' : 'model=m1');
      expect(handshake['x-codex-beta-features']).toBe('remote_compaction_v2');
      for (const name of [
        'user-agent', 'originator', 'version', 'x-codex-beta-features',
        'x-codex-installation-id',
      ]) {
        expect(handshake[name]).toBe(fallback!.get(name));
      }
      const turn = JSON.parse(handshake['x-codex-turn-metadata']);
      expect(handshake['session-id']).toBe(turn.session_id);
      expect(handshake['thread-id']).toBe(turn.thread_id);
      expect(handshake['x-client-request-id']).toMatch(/^[0-9a-f-]{36}$/);
      expect(handshake.session_id).toBe(handshake.conversation_id);
      expect(JSON.parse(handshake['x-codex-turn-metadata']).window_id).toBe(handshake['x-codex-window-id']);
    }
    for (const name of ['session-id', 'thread-id', 'x-client-request-id', 'openai-beta'])
      expect(fallback!.has(name)).toBe(false);
    expect(handshakes[0].conversation_id).toBe(handshakes[1].conversation_id);
    expect(handshakes[0].conversation_id).not.toBe(handshakes[2].conversation_id);
    expect(handshakes[0].session_id).toBe(handshakes[0].conversation_id);
  } finally {
    for (const client of ws.clients) client.terminate();
    await Promise.all([
      new Promise((resolve) => ws.close(resolve)),
      new Promise((resolve) => http.close(resolve)),
    ]);
  }
});

it('returns only a valid retry delay for an upstream rate limit without replay', async () => {
  const key = await subscriptionKey();
  for (const value of ['42', 'private error']) {
    upstream.mockResolvedValueOnce(
      new Response('private reason', {
        status: 429,
        headers: { 'retry-after': value, 'set-cookie': 'private' },
      }),
    );
    const answer = await send(key, question);
    expect(answer.statusCode).toBe(429);
    expect(answer.headers['retry-after']).toBe(value === '42' ? '42' : undefined);
    expect(answer.headers['set-cookie']).toBeUndefined();
    expect(answer.body).not.toContain('private');
  }
  expect(upstream).toHaveBeenCalledTimes(2);
});

it('keeps reusable Astra developer instructions in the cached prefix across tool rounds and reconnects', async () => {
  const model = 'gpt-6.3-astra';
  const key = await subscriptionKey(model);
  const developer = {
    role: 'developer',
    content: [{ type: 'input_text', text: 'Stable guidance. '.repeat(1200) }],
  };
  const initial = [developer, ...question.input];
  const follow = [
    ...initial,
    { type: 'function_call', name: 'read', call_id: 'a', arguments: '{}' },
    { type: 'function_call_output', call_id: 'a', output: 'done' },
  ];
  const turns = [
    { ...question, model, instructions: '', input: initial },
    { ...question, model, instructions: '', input: follow, prompt_cache_key: 'one' },
    { ...question, model, instructions: 'For this turn only', input: follow },
  ];
  for (const [index, turn] of turns.entries()) {
    upstream.mockResolvedValueOnce(
      new Response(
        'data: {"type":"response.completed","response":{"usage":{"input_tokens":5000,"output_tokens":1}}}\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    );
    expect((await send(key, turn, index === 1 ? {} : { session_id: 'one' })).statusCode).toBe(200);
    const forwarded = JSON.parse(upstream.mock.calls[index][1].body);
    expect(forwarded.instructions).toBe(turn.instructions);
    expect(forwarded.input).toEqual(turn.input);
    expect(forwarded.tools).toEqual(localTools);
    expect(forwarded.prompt_cache_key).toBe(forwarded.client_metadata.session_id);
    expect(upstream.mock.calls[index][1].headers.conversation_id).toBe(upstream.mock.calls[0][1].headers.conversation_id);
    expect(forwarded.prompt_cache_key).toBe(JSON.parse(upstream.mock.calls[0][1].body).prompt_cache_key);
  }
});

it('recognizes subscription SSE without a reliable content type and never replays or exposes an invalid 200', async () => {
  const key = await subscriptionKey();
  const sse =
    'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"你好"}\r\n\r\n' +
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":20,"input_tokens_details":{"cached_tokens":12},"output_tokens":2}}}\n\n';
  for (const type of [
    undefined,
    'text/plain',
    'application/octet-stream',
    'text/event-stream, text/event-stream',
  ]) {
    const frame =
      type === 'text/plain'
        ? sse.replace(
            '{"type":"response.output_text.delta"',
            '{"sequence_number":1,"type":"response.output_text.delta"',
          )
        : sse;
    const bytes = new TextEncoder().encode(frame);
    const body = new ReadableStream({
      start(controller) {
        for (const chunk of [bytes.slice(0, 2), bytes.slice(2, 37), bytes.slice(37, 81), bytes.slice(81)])
          controller.enqueue(chunk);
        controller.close();
      },
    });
    upstream.mockResolvedValueOnce(new Response(body, { headers: type ? { 'content-type': type } : {} }));
    const answer = await send(key, question);
    expect(answer.statusCode).toBe(200);
    expect(answer.headers['content-type']).toContain('text/event-stream');
    expect(answer.body).toBe(frame);
  }
  expect((await list()).keys[0]).toMatchObject({ today: 4, receipts: 4, cached_tokens: 48 });
  upstream.mockResolvedValueOnce(
    new Response('<html>private upstream page</html>', { headers: { 'content-type': 'text/html' } }),
  );
  const failure = await send(key, question);
  expect(failure.headers['content-type']).toContain('text/event-stream');
  expect(failure.body).toContain('response.failed');
  expect(failure.body).not.toContain('private');
  expect(upstream).toHaveBeenCalledTimes(5);
  const calls = (await app.inject({ url: url + '/' + key.id + '/calls', headers: { cookie: admin } })).json()
    .calls;
  expect(calls[0]).toMatchObject({ status: 'failed', stream: true, http_status: 200, input_tokens: null });
  expect(calls[1]).toMatchObject({ status: 'success', stream: true, cached_tokens: 12 });
});

it('keeps setup failures distinct from an ambiguous submission in the log and daily budgets', async () => {
  const key = await subscriptionKey();
  expect((await edit(key.id, { daily_token_limit: 20 })).statusCode).toBe(200);
  const { ModelSetupError } = await import('../src/services/agents/model-source.js');
  upstream.mockRejectedValueOnce(
    new TypeError('private', { cause: new ModelSetupError('connect_reset', 3) }),
  );
  const result = await send(key, question);
  expect(result.statusCode).toBe(502);
  expect(result.body).not.toContain('private');
  expect((await list()).keys[0]).toMatchObject({ today: 1, today_tokens: 0 });
  upstream.mockRejectedValueOnce(
    new TypeError('private', { cause: Object.assign(new Error('private'), { code: 'ECONNRESET' }) }),
  );
  expect((await send(key, question)).statusCode).toBe(502);
  expect(upstream).toHaveBeenCalledTimes(2);
  expect((await list()).keys[0]).toMatchObject({ today: 2, today_tokens: null });
  expect((await send(key, question)).json().error.code).toBe('usage_unknown');
  const resultLog = await app.inject({
    url: url + '/' + key.id + '/calls?view=table',
    headers: { cookie: admin },
  });
  expect(resultLog.body).not.toContain('private');
  expect(resultLog.json().calls).toMatchObject([
    {
      status: 'failed',
      http_status: null,
      failure_stage: 'no_response',
      upstream_headers_ms: null,
      first_event_ms: null,
    },
    { status: 'failed', http_status: null, failure_stage: 'connect_reset' },
  ]);
});

it('preserves requested streaming on a pre-stream failure and rejects untrusted HTML', async () => {
  const { key } = await setup();
  upstream.mockResolvedValueOnce(
    new Response('<html>private upstream page</html>', { headers: { 'content-type': 'text/html' } }),
  );
  const result = await send(key, question);
  expect(result.statusCode).toBe(502);
  expect(result.body).not.toContain('private');
  const calls = (await app.inject({ url: url + '/' + key.id + '/calls', headers: { cookie: admin } })).json()
    .calls;
  expect(calls[0]).toMatchObject({ status: 'failed', stream: true, http_status: 200 });
});

it('lets admins issue directly for a Codex subscription with default limits and revoke it', async () => {
  const key = await subscriptionKey();
  const [record] = (await list()).keys;
  expect(record).toMatchObject({ daily_limit: 100, concurrency_limit: 4 });
  expect(record.expires_at - record.created_at).toBe(30 * 86400000);
  upstream.mockResolvedValueOnce(
    new Response(
      'data: {"type":"response.completed","response":{"id":"resp","usage":{"input_tokens":6,"output_tokens":1}}}\n\n',
    ),
  );
  expect((await send(key, input)).json().id).toBe('resp');
  expect(upstream.mock.calls[0][0]).toBe('https://chatgpt.com/backend-api/codex/responses');
  expect((await list()).keys[0].receipts).toBe(1);
  expect(getDb().prepare('SELECT cwd,actor,model,requests FROM subscription_receipts').all()).toEqual([
    { cwd: '客户 API', actor: null, model: 'm1', requests: 1 },
  ]);
  expect((await send(key)).json().data).toContainEqual(
    expect.objectContaining({ id: 'm1', protocol: 'responses' }),
  );
  const sse =
    'data: {"type":"response.output_text.delta","delta":"hello"}\n\n' +
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":4,"output_tokens":1}}}\n\n';
  upstream.mockResolvedValueOnce(new Response(sse, { headers: { 'content-type': 'text/event-stream' } }));
  const turn = { ...question, reasoning: { effort: 'high' }, include: [] };
  const answer = await send(key, turn, { session_id: 'one' });
  expect(answer.statusCode).toBe(200);
  expect(answer.body).toBe(sse);
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(JSON.parse(upstream.mock.calls[1][1].body)).toMatchObject({
    input: question.input,
    tools: localTools,
    stream: true,
    store: false,
  });
  const prefix = JSON.parse(upstream.mock.calls[1][1].body);
  expect(prefix.include).toContain('reasoning.encrypted_content');
  const replay = [
    ...turn.input,
    { type: 'reasoning', encrypted_content: 'fixture-reasoning', summary: [] },
    { type: 'custom_tool_call', name: 'apply_patch', call_id: 'a', input: 'edit' },
    { type: 'custom_tool_call_output', call_id: 'a', output: 'done' },
  ];
  upstream.mockResolvedValueOnce(new Response(sse, { headers: { 'content-type': 'text/event-stream' } }));
  expect((await send(key, { ...turn, input: replay }, { conversation_id: 'one' })).body).toBe(sse);
  const resumed = JSON.parse(upstream.mock.calls[2][1].body);
  expect({ ...resumed, client_metadata: undefined }).toEqual({ ...prefix, client_metadata: undefined, input: replay });
  expect(upstream.mock.calls[2][1].headers.conversation_id).toMatch(/^[0-9a-f]{16}$/);
  expect(upstream.mock.calls[2][1].headers.conversation_id).toBe(upstream.mock.calls[1][1].headers.conversation_id);
  expect((await list()).keys[0]).toMatchObject({ requests: 3, receipts: 3 });
  expect(
    (await app.inject({ url: url + '/' + key.id, method: 'DELETE', headers: { cookie: admin } })).statusCode,
  ).toBe(200);
  expect((await send(key, input)).statusCode).toBe(401);
});

it('requires a matching HTTPS proxy on loopback and fails closed for invalid settings', async () => {
  const { key } = await setup();
  const headers = { host: 'gateway.example.org', 'x-forwarded-proto': 'https' };
  expect((await send(key, undefined, headers)).statusCode).toBe(403);
  vi.stubEnv('AGENTMANAGER_CUSTOMER_ORIGIN', 'http://gateway.example.org');
  expect((await list()).local_only).toBe(true);
  vi.stubEnv('AGENTMANAGER_CUSTOMER_ORIGIN', 'https://gateway.example.org');
  expect((await list()).local_only).toBe(false);
  expect((await list()).accounts[0].base_url).toBe(
    'https://gateway.example.org' + new URL(key.base_url).pathname,
  );
  expect((await send(key, undefined, headers)).statusCode).toBe(200);
  for (const wrong of [
    { host: 'other.example.org' },
    { 'x-forwarded-proto': 'http' },
    { 'x-agentmanager-client-ip': '203.0.113.1' },
  ]) {
    expect((await send(key, undefined, { ...headers, ...wrong })).statusCode).toBe(403);
  }
  expect(
    (
      await app.inject({
        url: new URL(key.base_url).pathname + '/models',
        remoteAddress: '203.0.113.1',
        headers: { ...headers, authorization: 'Bearer ' + key.secret },
      })
    ).statusCode,
  ).toBe(403);
});

it('enforces per-key concurrency independently of daily limits and releases slots', async () => {
  const { one, key } = await setup();
  for (const concurrency_limit of [0, 9, 1.5]) {
    expect((await issue(one.id, { concurrency_limit })).statusCode).toBe(400);
  }
  const second = (await issue(one.id, { concurrency_limit: 1 })).json();
  expect((await list()).keys.map((k: any) => k.concurrency_limit).sort()).toEqual([1, 4]);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  upstream.mockImplementationOnce(async () => {
    await blocked;
    return Response.json({ output: [] });
  });
  const pending = Promise.resolve(send(second, input));
  try {
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(1));
    expect((await send(second, input)).statusCode).toBe(429);
    expect((await send(key, input)).statusCode).toBe(200);
  } finally {
    release();
  }
  expect((await pending).statusCode).toBe(200);
  expect((await send(second, input)).statusCode).toBe(200);
});

it.each(['Grok', 'Gemini'])(
  'shares one %s login across engines, never a runtime or manual grant',
  async (kind) => {
    const grok = kind === 'Grok';
    const previous = config.port;
    const origin = await app.listen({ host: '127.0.0.1', port: 0 });
    config.port = Number(new URL(origin).port);
    const gateways: Gateway[] = [];
    try {
      writeAgentManagement('codex', {
        defaults: {},
        providers: [
          {
            id: 'sample',
            kind: 'api',
            enabled: true,
            name: 'Example',
            fields: {
              authMode: grok ? 'grok_subscription' : 'gemini_subscription',
              baseUrl: grok ? grokCliBaseUrl : geminiCodeAssistBase,
              protocol: grok ? 'responses' : 'gemini',
              models: ['m1'],
            },
          },
        ],
      });
      function login(email: string) {
        const credential = {
          email,
          accessToken: 'fixture',
          refreshToken: 'fixture',
          expiresAt: Date.now() + 3600000,
        };
        if (grok) saveGrokCredential('sample', credential);
        else
          saveGeminiCredential('sample', {
            ...credential,
            projectId: 'managed-project',
            tierId: 'g1',
            tierName: 'fixture',
          });
      }
      login('one@example.invalid');
      const calls: string[] = [];
      upstream.mockImplementation(async (url, options) => {
        if (String(url).startsWith(origin + '/api/codex-providers/')) return network(url, options);
        calls.push(new URL(url).hostname);
        return Response.json(
          grok
            ? { id: 'resp', status: 'completed', output: [], usage: { input_tokens: 7, output_tokens: 1 } }
            : {
                response: {
                  candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'hello' }] } }],
                  usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 1, totalTokenCount: 8 },
                },
              },
        );
      });
      const account = (await list()).accounts[0];
      expect(account).toMatchObject({ kind, enabled: true });
      const open = async (agent_id: string) => {
        const context = {
          ...agentContext({
            id: agent_id,
            agent_id,
            created_by_user_id: issuer,
            agent_environment_id: 'provider:sample',
          }),
          nativeId: 'native-' + agent_id,
        };
        const gateway = await openGateway(managedProviders(agent_id, modelAccounts).source, context, 'm1');
        gateways.push(gateway);
        return gateway;
      };
      for (const id of ['pi', 'opencode', 'deepseek', 'freehand']) await open(id);
      const request = async (g: Gateway, headers: Record<string, string> = g.headers) => {
        const res = await network(g.url + '/responses', {
          method: 'POST',
          headers: { authorization: 'Bearer ' + g.token, ...headers },
          body: JSON.stringify({ model: 'm1', input: [{ role: 'user', content: 'ok' }] }),
        });
        await res.text();
        return res.status;
      };
      expect(new Set(gateways.map((g) => g.token)).size).toBe(1);
      expect(new Set(gateways.map((g) => g.url))).toEqual(new Set([account.base_url]));
      expect(await request(gateways[0], {})).toBe(401);
      const inventory = await list();
      expect(inventory.internal_keys).toHaveLength(1);
      expect(inventory.internal_keys[0].agents).toHaveLength(4);
      expect(inventory.keys).toHaveLength(0);
      expect(JSON.stringify(inventory).includes(gateways[0].token)).toBe(false);
      for (const gateway of gateways) expect(await request(gateway)).toBe(200);
      expect(calls).toEqual(Array(4).fill(new URL(grok ? grokCliBaseUrl : geminiCodeAssistBase).hostname));
      expect((await list()).internal_keys[0]).toMatchObject({
        requests: 4,
        today: 4,
        receipts: 4,
        input_tokens: 28,
      });
      await gateways[0].close();
      expect(await request(gateways[0])).toBe(401);
      expect(await request(gateways[1])).toBe(200);
      expect((await list()).internal_keys[0].agents).toHaveLength(3);
      expect((await open('pi')).token === gateways[0].token).toBe(true);
      login('two@example.invalid');
      expect(await request(gateways[1])).toBe(403);
      expect((await list()).accounts[0].id).not.toBe(account.id);
    } finally {
      await Promise.all(gateways.map((g) => g.close()));
      config.port = previous;
    }
  },
);

it('routes by Key on one address and sums internal receipts across old engine bindings', async () => {
  const add = (agent: string) => {
    writeAgentManagement(agent, {
      defaults: {},
      providers: [
        {
          id: 'legacy',
          name: 'Same',
          kind: agent === 'codex' ? 'responses' : 'api',
          enabled: true,
          fields: { baseUrl: 'https://example.invalid/v1', models: ['m1'], protocol: 'responses' },
        },
      ],
    });
    getDb()
      .prepare('INSERT INTO settings(key,value) VALUES(?,?)')
      .run(
        'agent_management_' + agent + '_provider_secret:legacy',
        sealAgentSecret('fixture-only', agent + '-provider:legacy'),
      );
  };
  add('pi');
  const [old] = (await list()).accounts;
  const key = (await issue(old.id)).json();
  add('codex');
  const [current] = (await list()).accounts;
  expect(current.id).not.toBe(old.id);
  const record = getDb().prepare(`INSERT INTO internal_model_usage(id,day,day_requests,requests,receipts,
    input_tokens,output_tokens,cache_receipts,cached_tokens) VALUES(?,date('now'),1,2,1,4,3,?,1)`);
  record.run(old.id, 0);
  record.run(current.id, 1);
  const data = await list();
  expect(data.internal_keys).toEqual([]);
  expect(data.internal_usage).toMatchObject([
    {
      account: current.id,
      requests: 4,
      today: 2,
      receipts: 2,
      input_tokens: 8,
      output_tokens: 6,
      cached_tokens: null,
    },
  ]);
  expect(data.keys).toMatchObject([{ account: current.id, base_url: key.base_url }]);
  expect((await send(key)).statusCode).toBe(200);
  expect(current.base_url).toBe(key.base_url);
});

it('reveals only an active manual key to its issuing admin and leaves legacy hashes usable', async () => {
  const { key } = await setup();
  const reveal = (cookie = admin) =>
    app.inject({ method: 'POST', url: url + '/' + key.id + '/reveal', headers: { cookie } });
  expect((await reveal(reader)).statusCode).toBe(403);
  const other =
    'agentmanager_session=' +
    createSession(createUser({ username: 'second-admin', password: 'fixture-only', role: 'admin' }).id);
  expect((await reveal(other)).statusCode).toBe(403);
  const response = await reveal();
  expect(response.headers['cache-control']).toContain('no-store');
  expect(response.json().secret === key.secret).toBe(true);
  expect((await list()).keys[0].can_reveal).toBe(true);
  expect(JSON.stringify(await list()).includes(key.secret)).toBe(false);
  getDb().prepare('UPDATE customer_model_keys SET sealed_secret=NULL WHERE id=?').run(key.id);
  expect((await reveal()).statusCode).toBe(409);
  expect((await send(key)).statusCode).toBe(200);
  expect((await list()).keys[0].can_reveal).toBe(false);
});

it('separates model checks and billable requests per IP without trusting direct forwarding headers', async () => {
  const { key } = await setup();
  const clients = (cookie = admin) =>
    app.inject({ url: url + '/' + key.id + '/clients', headers: { cookie } });
  expect((await clients(reader)).statusCode).toBe(403);
  expect((await send(key, input, { 'x-real-ip': '192.0.2.1' })).statusCode).toBe(403);
  expect((await send(key)).statusCode).toBe(200);
  expect((await send(key, input)).statusCode).toBe(200);
  vi.stubEnv('AGENTMANAGER_CUSTOMER_ORIGIN', 'https://gateway.example.org');
  const headers = { host: 'gateway.example.org', 'x-forwarded-proto': 'https', 'x-real-ip': '2001:db8::1' };
  expect((await send(key, undefined, headers)).statusCode).toBe(200);
  expect((await send(key, input, headers)).statusCode).toBe(200);
  expect((await send(key, input, headers)).statusCode).toBe(429);
  const data = (await clients()).json();
  expect(data.clients).toHaveLength(2);
  for (const ip of ['127.0.0.1', '2001:db8::1']) {
    expect(data.clients.find((row: any) => row.ip === ip)).toMatchObject({
      requests: 1,
      today: 1,
      probes: 1,
      last_model: 'm1',
      last_seen: expect.any(Number),
    });
  }
  expect(data.unattributed).toBe(0);
  expect(JSON.stringify(data).includes(key.secret)).toBe(false);
  await app.inject({ method: 'DELETE', url: url + '/' + key.id, headers: { cookie: admin } });
  expect(
    (await app.inject({ method: 'POST', url: url + '/' + key.id + '/reveal', headers: { cookie: admin } }))
      .statusCode,
  ).toBe(409);
});

it('opts in to one private dashboard address only for LAN manual keys and preserves local clients', async () => {
  const { key } = await setup();
  const headers = { host: '192.168.12.10:8080', 'x-agentmanager-client-ip': '::ffff:192.168.12.12' };
  expect((await send(key, undefined, headers)).statusCode).toBe(403);
  vi.stubEnv('AGENTMANAGER_CUSTOMER_LAN_ORIGIN', 'http://192.168.12.10:8080');
  expect((await list()).accounts[0].base_url).toBe('http://' + headers.host + new URL(key.base_url).pathname);
  expect((await send(key, undefined, headers)).statusCode).toBe(200);
  expect((await send(key, input, headers)).statusCode).toBe(200);
  expect((await send(key)).statusCode).toBe(200);
  for (const extra of [
    { host: 'evil.example' },
    { 'x-real-ip': '192.168.0.1' },
    { 'x-forwarded-for': '192.168.0.1' },
    { 'x-agentmanager-client-ip': '203.0.113.1' },
    { origin: 'http://client.invalid' },
  ]) {
    expect((await send(key, undefined, { ...headers, ...extra })).statusCode).toBe(403);
  }
  expect(
    (await send({ ...key, secret: 'sk-octo-agent-' + 'x'.repeat(43) }, undefined, headers)).statusCode,
  ).toBe(403);
  const summary = (
    await app.inject({ url: url + '/' + key.id + '/clients', headers: { cookie: admin } })
  ).json();
  expect(summary.clients).toContainEqual(
    expect.objectContaining({ ip: '192.168.12.12', requests: 1, probes: 1 }),
  );
  vi.stubEnv('AGENTMANAGER_CUSTOMER_LAN_ORIGIN', 'http://203.0.113.1:8080');
  expect((await list()).local_only).toBe(true);
});

it('keeps ordinary JSON fields and repeated headers while masking escaped and nested credentials', () => {
  const text = '{"task":"task-12345678901","api\\u005fkey":"private","secret":[{"nested":"hidden"}],"token":23,"max_tokens":400,"key":"lookup"}';
  expect(JSON.parse(requestPayload(text))).toEqual({
    task: 'task-12345678901', api_key: '[REDACTED]', secret: '[REDACTED]', token: '[REDACTED]', max_tokens: 400, key: 'lookup',
  });
  const info = requestMetadata('POST', 'https://example.invalid/?api%5Fkey=private&tag=1', [
    'X-Foo', 'one', 'X-Foo', 'two', 'X-Codex-Turn-State', 'private',
  ]);
  expect(info.headers).toEqual([['X-Foo', 'one'], ['X-Foo', 'two'], ['X-Codex-Turn-State', '[REDACTED]']]);
  expect(info.url).toBe('https://example.invalid/?api%5Fkey=[REDACTED]&tag=1');
});

it('captures the original JSON before normalization and the actual outgoing request, masking credentials', async () => {
  const { key } = await setup();
  const raw = String.raw`{ "model":"m1", "service_tier":"auto", "temperature":1.00, "input":"a\u0062" }`;
  vi.stubEnv('AGENTMANAGER_CUSTOMER_LAN_ORIGIN', 'http://192.168.12.10:8080');
  const result = await app.inject({
    method: 'POST', url: '/api/v1/responses?trace=ok&token=hidden-query',
    headers: { authorization: 'Bearer ' + key.secret, 'content-type': 'application/json',
      cookie: 'hidden-cookie', 'x-api-key': 'hidden-key', 'x-trace': 'visible' },
    payload: raw,
  });
  expect(result.statusCode).toBe(200);
  const calls = url + '/' + key.id + '/calls';
  const read = async (path: string) => (await app.inject({ url: path, headers: { cookie: admin } })).json();
  const data = await read(calls + '/' + (await read(calls)).calls[0].id);
  expect(data.request).toBe(raw);
  expect(data.incoming).toMatchObject({ method: 'POST', url: expect.stringContaining('/api/v1/responses?trace=ok') });
  expect(data.incoming.url).toMatch(/^http:\/\/localhost/);
  expect(data.incoming.headers).toContainEqual(['x-trace', 'visible']);
  expect(data.incoming.headers).toContainEqual(['authorization', '[REDACTED]']);
  expect(data.forwarded.url).toBe('https://example.invalid/v1/responses');
  expect(data.forwarded.headers).toContainEqual(['content-type', 'application/json']);
  const outgoing = JSON.parse(upstream.mock.calls[0][1].body);
  expect(JSON.parse(data.forwarded.payload)).toEqual(outgoing);
  expect(data.forwarded.payload).not.toContain('service_tier');
  expect(JSON.stringify(data)).not.toMatch(/hidden-|fixture-first|fixture-second|sk-octo-/);
});

it('lists accepted calls newest first and keeps encrypted request and reply issuer-only', async () => {
  const { one, key } = await setup();
  const other = (await issue(one.id)).json();
  const calls = url + '/' + key.id + '/calls';
  const read = (url: string, cookie = admin) => app.inject({ url, headers: { cookie } });
  await send(key);
  const msg = 'review this draft';
  upstream.mockResolvedValueOnce(
    Response.json({
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'reviewed' }] }],
      usage: { input_tokens: 12, output_tokens: 6, input_tokens_details: { cached_tokens: 4 } },
    }),
  );
  await send(key, { ...input, input: msg + ' ' + key.secret, instructions: 'be brief' });
  upstream.mockResolvedValueOnce(new Response('private upstream failure', { status: 429 }));
  await send(key, input);
  const page = await read(calls + '?limit=1');
  expect(page.statusCode).toBe(200);
  expect(page.json().calls).toMatchObject([{ status: 'failed', http_status: 429, input_tokens: null }]);
  const older = await read(calls + '?before=' + page.json().next_cursor);
  expect(older.json().calls).toMatchObject([
    {
      status: 'success',
      model: 'm1',
      ip: '127.0.0.1',
      input_tokens: 12,
      cached_tokens: 4,
      output_tokens: 6,
      gateway_ms: expect.any(Number),
      upstream_headers_ms: expect.any(Number),
      first_event_ms: null,
      first_token_ms: null,
      tokens_per_second: null,
      has_content: true,
    },
  ]);
  expect(older.body).not.toContain(msg);
  const id = older.json().calls[0].id;
  const content = calls + '/' + id;
  expect((await read(calls, reader)).statusCode).toBe(403);
  expect((await read(content, reader)).statusCode).toBe(403);
  expect((await read(calls + '?limit=0')).statusCode).toBe(400);
  expect((await read(url + '/' + other.id + '/calls/' + id)).statusCode).toBe(404);
  const second =
    'agentmanager_session=' +
    createSession(createUser({ username: 'admin2', password: 'fixture-only', role: 'admin' }).id);
  expect((await read(content, second)).statusCode).toBe(403);
  const detail = await read(content);
  expect(detail.headers['cache-control']).toContain('no-store');
  expect(detail.json().request).toContain(msg);
  expect(detail.json().request).toContain('be brief');
  expect(detail.json().response).toContain('reviewed');
  expect(detail.body.includes(key.secret)).toBe(false);
  expect(JSON.stringify(getDb().prepare('SELECT * FROM customer_call_content').all())).not.toContain(msg);
});

it('separates gateway preparation, HTTP waits, first SSE event and first output across subscription refresh', async () => {
  const key = await subscriptionKey();
  let now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const authorize = vi.mocked(stream.withCodexConnection).getMockImplementation()!;
  vi.mocked(stream.withCodexConnection).mockImplementation(async (callback) => {
    now += 13;
    return authorize(callback);
  });
  upstream.mockImplementationOnce(async () => {
    now += 24;
    return new Response(null, { status: 401 });
  });
  upstream.mockImplementationOnce(async () => {
    now += 75;
    return new Response(
      new ReadableStream({
        async start(controller) {
          controller.enqueue(Buffer.from(': ping\n\ndata: {"type":"response.cre'));
          await new Promise((resolve) => setImmediate(resolve));
          now += 40;
          controller.enqueue(Buffer.from('ated"}\n\n'));
          await new Promise((resolve) => setImmediate(resolve));
          now += 300;
          controller.enqueue(
            Buffer.from('data: {"type":"response.function_call_arguments.delta","delta":"{}"}\n\n'),
          );
          controller.close();
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
  expect((await send(key, question)).statusCode).toBe(200);
  const calls = url + '/' + key.id + '/calls';
  const result = await app.inject({ url: calls + '?view=table', headers: { cookie: admin } });
  expect(result.json().calls[0]).toMatchObject({
    gateway_ms: 26,
    upstream_headers_ms: 99,
    first_event_ms: 165,
    first_token_ms: 465,
  });
});

it('measures only streamed output deltas and reconstructs the answer once', async () => {
  const { key } = await setup('chat_completions');
  const stream = new ReadableStream({
    async start(ctrl) {
      const send = (data: object) => ctrl.enqueue(Buffer.from('data: ' + JSON.stringify(data) + '\n\n'));
      send({ choices: [{ delta: { role: 'assistant' } }] });
      send({ choices: [{ delta: { content: '回答' } }] });
      await new Promise((r) => setTimeout(r, 20));
      send({ choices: [{ delta: { content: '完毕' }, finish_reason: 'stop' }] });
      send({ usage: { prompt_tokens: 12, completion_tokens: 4 } });
      ctrl.close();
    },
  });
  upstream.mockResolvedValueOnce(new Response(stream, { headers: { 'content-type': 'text/event-stream' } }));
  await send(
    key,
    { model: 'm1', messages: [{ role: 'user', content: '开始' }], stream: true },
    {},
    'chat/completions',
  );
  const calls = url + '/' + key.id + '/calls';
  const read = async (url: string) => (await app.inject({ url, headers: { cookie: admin } })).json();
  const [row] = (await read(calls)).calls;
  expect(row.gateway_ms).toBeGreaterThanOrEqual(0);
  expect(row.upstream_headers_ms).toBeGreaterThanOrEqual(0);
  expect(row.first_event_ms).toBeGreaterThanOrEqual(row.gateway_ms + row.upstream_headers_ms);
  expect(row.first_token_ms).toBeGreaterThanOrEqual(row.first_event_ms);
  expect(row.tokens_per_second).toBeGreaterThan(0);
  expect(row.first_token_ms).toBeGreaterThanOrEqual(0);
  expect(row.output_tokens).toBe(4);
  expect((await read(calls + '/' + row.id)).response).toContain('回答完毕');
});
it('masks the key and only lets its issuer restore the matching original once', async () => {
  const { key, one } = await setup();
  expect((await list()).keys[0].masked_key).toBe('sk-octo-••••••••' + key.secret.slice(-4));
  const other = (await issue(one.id)).json();
  getDb().prepare('UPDATE customer_model_keys SET sealed_secret=NULL WHERE id=?').run(key.id);
  const save = (secret: string, cookie = admin) =>
    app.inject({
      url: url + '/' + key.id + '/restore',
      method: 'POST',
      headers: { cookie },
      payload: { secret },
    });
  expect((await save(other.secret)).statusCode).toBe(409);
  expect((await save(key.secret, reader)).statusCode).toBe(403);
  expect((await save(key.secret)).json()).toEqual({ ok: true });
  expect((await save(key.secret)).statusCode).toBe(409);
});

it('retains only the latest 100 encrypted bodies per key and keeps long requests without duplicating Responses deltas', async () => {
  const { one } = await setup();
  const key = (await issue(one.id, { daily_limit: 110 })).json();
  const calls = url + '/' + key.id + '/calls';
  const read = async (url: string) => app.inject({ url, headers: { cookie: admin } });
  const db = getDb();
  const seed = db.prepare(
    "INSERT INTO customer_model_calls(key_id,started_at,ip,model,protocol,stream) VALUES(?,?,'127.0.0.1','m1','responses',1)",
  );
  const add = db.prepare('INSERT INTO customer_call_content(call_id,key_id,sealed) VALUES(?,?,?)');
  for (let i = 0; i < 100; i++) add.run(seed.run(key.id, Date.now()).lastInsertRowid, key.id, 'placeholder');
  const sse = [
    { type: 'response.output_text.delta', delta: 'result' },
    {
      type: 'response.completed',
      response: {
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'result' }] }],
        usage: { input_tokens: 10, output_tokens: 4, output_tokens_details: { reasoning_tokens: 1 } },
      },
    },
  ]
    .map((event) => 'data: ' + JSON.stringify(event) + '\n\n')
    .join('');
  upstream.mockResolvedValueOnce(new Response(sse, { headers: { 'content-type': 'text/event-stream' } }));
  expect((await send(key, { ...input, stream: true, input: 'a'.repeat(70000) })).body).toBe(sse);
  const table = (await read(calls + '?view=table')).json();
  expect(table.calls).toHaveLength(101);
  expect(table.next_cursor).toBeNull();
  expect(table.calls.at(-1)).toMatchObject({
    cache_session: null,
    admission_ms: null,
    gateway_ms: null,
    upstream_headers_ms: null,
    first_event_ms: null,
  });
  expect(JSON.stringify(table)).not.toContain('placeholder');
  for (const suffix of ['?view=unknown', '?view=table&limit=15', '?view=table&before=42'])
    expect((await read(calls + suffix)).statusCode).toBe(400);
  const log = (await read(calls)).json().calls[0];
  expect(log).toMatchObject({ status: 'success', reasoning_tokens: 1, tokens_per_second: null });
  const detail = (await read(calls + '/' + log.id)).json();
  expect(detail.truncated).toBe(false);
  expect(JSON.parse(detail.request).input).toHaveLength(70000);
  expect(JSON.parse(detail.forwarded.payload).input).toHaveLength(70000);
  expect(detail.response.match(/result/g)).toHaveLength(1);
  expect((await read(calls + '/1')).statusCode).toBe(404);
  expect(db.prepare('SELECT count(*) AS n FROM customer_call_content').get()).toEqual({ n: 100 });
});

it('deletes only a revoked manual key after forwarding finishes and removes just its history', async () => {
  const { one, key } = await setup();
  const other = (await issue(one.id)).json();
  const remove = (suffix: string, cookie = admin) =>
    app.inject({ url: url + '/' + key.id + suffix, method: 'DELETE', headers: { cookie } });
  expect((await remove('/record')).statusCode).toBe(409);
  expect((await send(other, input)).statusCode).toBe(200);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  upstream.mockImplementationOnce(async () => {
    await blocked;
    return Response.json({ output: [] });
  });
  const pending = Promise.resolve(send(key, input));
  try {
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(2));
    expect((await remove('')).statusCode).toBe(200);
    expect((await remove('/record')).statusCode).toBe(409);
  } finally {
    release();
    await pending;
  }
  expect((await remove('/record', reader)).statusCode).toBe(403);
  expect((await list()).keys).toHaveLength(2);
  expect((await remove('/record')).json()).toEqual({ ok: true });
  expect((await remove('/record')).statusCode).toBe(404);
  expect((await send(key)).statusCode).toBe(401);
  expect((await send(other)).statusCode).toBe(200);
  expect((await list()).keys.map((k: any) => k.id)).toEqual([other.id]);
  for (const table of ['customer_model_clients', 'customer_model_calls', 'customer_call_content']) {
    expect(
      getDb()
        .prepare('SELECT key_id FROM ' + table)
        .all(),
    ).toEqual([{ key_id: other.id }]);
  }
});

it('detects a LAN key for free then streams a question through the saved Responses bridge', async () => {
  const origin = 'http://192.168.12.10:8080';
  vi.stubEnv('AGENTMANAGER_CUSTOMER_LAN_ORIGIN', origin);
  const { key } = await setup('responses', 4);
  const path = '/api/agent-management/upstreams';
  const saved = await app.inject({
    method: 'PUT',
    url: path,
    headers: { cookie: admin },
    payload: { action: 'save_upstream', name: 'LAN', baseUrl: key.base_url },
  });
  const upstreamId = saved.json().upstreams.find((p: { name: string }) => p.name === 'LAN').id;
  const detect = (apiKey: string) =>
    app.inject({
      method: 'POST',
      url: path + '/detect',
      headers: { cookie: admin },
      payload: { upstreamId, apiKey },
    });
  const sse =
    'data: {"type":"response.output_text.delta","delta":"bird"}\n\n' +
    'data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":2,"input_tokens_details":{"cached_tokens":3}}}}\n\n';
  const requests: string[] = [];
  const cacheKeys: string[] = [];
  upstream.mockImplementation(async (url: string, options: RequestInit) => {
    const target = new URL(url);
    requests.push(target.href);
    if (target.origin === 'https://example.invalid') {
      const body = JSON.parse(String(options.body));
      expect(body.tools).toEqual(localTools);
      expect(body.input.slice(0, question.input.length)).toEqual(question.input);
      expect(new Headers(options.headers).get('session_id')).toBe(body.prompt_cache_key);
      cacheKeys.push(body.prompt_cache_key);
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } });
    }
    expect(target.origin).toBe(origin);
    const response = await app.inject({
      method: options.body ? 'POST' : 'GET',
      payload: options.body ? JSON.parse(String(options.body)) : undefined,
      url: target.pathname,
      headers: {
        ...Object.fromEntries(new Headers(options.headers)),
        host: target.host,
        'x-agentmanager-client-ip': '::ffff:192.168.12.42',
        authorization: new Headers(options.headers).get('authorization') ?? '',
      },
    });
    return new Response(response.body, {
      status: response.statusCode,
      headers: { 'content-type': String(response.headers['content-type']) },
    });
  });
  const result = await detect(key.secret);
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({ protocol: 'responses', models: [{ model: 'm1' }] });
  expect(requests).toEqual([origin + '/api/v1/models']);
  expect((await list()).keys[0].today).toBe(0);
  expect((await detect('invalid')).json().error).toContain('401');
  expect((await detect((await list()).keys[0].masked_key)).json().error).toContain('完整');
  expect((await detect('Bearer ' + key.secret)).json().error).toContain('Bearer');
  expect((await detect(key.secret.slice(0, -5))).json().error).toContain('完整');
  expect(requests).toHaveLength(2);

  const save = await app.inject({
    method: 'PUT',
    url: path,
    headers: { cookie: admin },
    payload: {
      action: 'save_key',
      upstreamId,
      apiKey: key.secret,
      name: 'client',
      fields: { protocol: result.json().protocol, models: ['m1'] },
    },
  });
  expect(save.statusCode).toBe(200);
  const alias = save.json().keyId;
  const ask = (payload: object, session = 'private-thread-a') =>
    app.inject({
      method: 'POST',
      url: '/api/codex-providers/' + alias + '/v1/responses',
      headers: {
        session_id: session,
        authorization: 'Bearer ' + deriveAgentSecret('codex-responses-bridge:' + alias),
      },
      payload,
    });
  const answer = await ask(question);
  expect(answer.statusCode).toBe(200);
  expect(answer.body).toBe(sse);
  expect(requests.slice(2)).toEqual([origin + '/api/v1/responses', 'https://example.invalid/v1/responses']);
  // Codex replays each earlier view_image result. Neither result alone
  // reaches 4 MiB, but the second follow-up used to fail on the LAN hop.
  const bytes = Buffer.alloc(1800000);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const image = 'data:image/png;base64,' + bytes.toString('base64');
  const turns = [1, 2].flatMap((i) => [
    { type: 'function_call', name: 'view_image', call_id: 'call' + i, arguments: '{}' },
    {
      type: 'function_call_output',
      call_id: 'call' + i,
      output: [{ type: 'input_image', image_url: image }],
    },
  ]);
  const followUp = { ...question, input: [...question.input, ...turns, { role: 'user', content: 'more' }] };
  expect(Buffer.byteLength(JSON.stringify(followUp))).toBeGreaterThan(4 * 1024 * 1024);
  expect((await ask(followUp)).body).toBe(sse);
  expect((await ask(question, 'private-thread-b')).body).toBe(sse);
  // After reconnect the SDK can send the same conversation only in the body.
  expect((await ask({ ...followUp, prompt_cache_key: 'private-thread-a' }, '')).body).toBe(sse);
  const posted = JSON.parse(
    upstream.mock.calls.filter(([url]) => String(url).startsWith('https://example.invalid')).at(-1)![1].body,
  );
  expect(posted.input.slice(question.input.length, -1)).toEqual(turns);
  expect(cacheKeys).toHaveLength(4);
  expect(cacheKeys[0]).toBe(cacheKeys[3]);
  expect(cacheKeys[0]).toBeTruthy();
  expect(cacheKeys[0]).toBe(cacheKeys[1]);
  expect(cacheKeys[0]).not.toBe(cacheKeys[2]);
  expect(
    upstream.mock.calls.map(([, options]) => new Headers(options.headers).get('session_id')),
  ).not.toContain('private-thread-a');
  const rejected = await ask({ ...question, previous_response_id: 'private-ref' });
  expect(rejected.statusCode).toBe(400);
  expect(rejected.json().error.message).toContain('400');
  expect(rejected.body).not.toContain('private-ref');
  expect(requests).toHaveLength(11);
  upstream.mockResolvedValueOnce(
    Response.json({ error: { code: 'model_payload_too_large', message: 'private' } }, { status: 413 }),
  );
  const oversized = await ask(question);
  expect(oversized.statusCode).toBe(413);
  expect(oversized.json().error.message).toContain('64 MiB');
  expect(oversized.body).not.toContain('private');
  expect((await list()).keys[0]).toMatchObject({ today: 4, receipts: 4, cached_tokens: 12 });
});

const edit = (id: string, payload: object, cookie = admin) =>
  app.inject({ url: url + '/' + id, method: 'PATCH', headers: { cookie }, payload });

it('edits exhausted manual keys without rotating the secret, clearing usage or granting other admins access', async () => {
  const { key, two } = await setup('responses', 1);
  const original = (await list()).keys[0];
  expect(original.can_edit).toBe(true);
  expect((await send(key, input)).statusCode).toBe(200);
  expect((await send(key, input)).statusCode).toBe(429);
  const other =
    'agentmanager_session=' +
    createSession(createUser({ username: 'second-admin', password: 'fixture-only', role: 'admin' }).id);
  for (const user of [reader, other])
    expect((await edit(key.id, { daily_limit: 9 }, user)).statusCode).toBe(403);
  for (const payload of [
    {},
    { name: ' ' },
    { account: two.id },
    { models: ['not-offered'] },
    { daily_limit: 0 },
    { daily_token_limit: -1 },
    { daily_usd_limit: 0 },
    { expires_at: 1 },
    { concurrency_limit: 9 },
    { today: 0 },
  ])
    expect((await edit(key.id, payload)).statusCode).toBe(400);
  expect(
    (
      await edit(key.id, {
        daily_limit: 4,
        name: 'new',
        concurrency_limit: 3,
        models: ['m2'],
        daily_token_limit: 14,
      })
    ).json(),
  ).toEqual({ ok: true });
  expect((await list()).keys[0]).toMatchObject({
    id: key.id,
    name: 'new',
    today: 1,
    requests: 1,
    today_tokens: 7,
    daily_limit: 4,
    daily_token_limit: 14,
    expires_at: original.expires_at,
    concurrency_limit: 3,
  });
  expect((await send(key, input)).statusCode).toBe(403);
  const next = { ...input, model: 'm2' };
  expect((await send(key, next)).statusCode).toBe(200);
  expect((await send(key, next)).json().error.code).toBe('daily_token_limit');
  expect((await send(key)).statusCode).toBe(200);
  expect((await list()).keys[0]).toMatchObject({ today: 2, today_tokens: 14 });
  expect((await edit(key.id, { daily_limit: null, daily_token_limit: null })).statusCode).toBe(200);
  expect((await send(key, next)).statusCode).toBe(200);
  await app.inject({ url: url + '/' + key.id, method: 'DELETE', headers: { cookie: admin } });
  expect((await edit(key.id, { name: 'revive' })).statusCode).toBe(409);
  expect((await send(key)).statusCode).toBe(401);
});

it('applies token budgets on creation, blocks missing receipts, and resets by UTC admission day', async () => {
  const { one } = await setup();
  const issued = await issue(one.id, { daily_limit: null, daily_token_limit: 7 });
  expect(issued.statusCode).toBe(200);
  const key = issued.json();
  upstream.mockResolvedValueOnce(Response.json({ output: [] }));
  expect((await send(key, input)).statusCode).toBe(200);
  expect((await send(key, input)).json().error.code).toBe('usage_unknown');
  getDb().prepare("UPDATE customer_model_keys SET day=date('now','-1 day') WHERE id=?").run(key.id);
  expect((await send(key, input)).statusCode).toBe(200);
  expect((await send(key, input)).json().error.code).toBe('daily_token_limit');
  expect((await list()).keys.find((k: any) => k.id === key.id)).toMatchObject({
    today: 1,
    requests: 2,
    today_tokens: 7,
    daily_limit: null,
  });
});

it('uses cached input pricing for daily USD budgets, preserves spent amounts and rejects unpriced models', async () => {
  const { one, key } = await setup();
  expect((await issue(one.id, { daily_usd_limit: 1 })).statusCode).toBe(400);
  expect((await edit(key.id, { daily_usd_limit: 1 })).statusCode).toBe(400);
  const pricing = await import('../src/services/agents/provider-pricing.js');
  vi.spyOn(pricing, 'estimateProviderApiCost').mockImplementation((_base, _fields, _model, _at, tokens) => {
    if (!tokens || tokens.cached_input_tokens == null) return null;
    const breakdown = {
      input: (tokens.input_tokens! - tokens.cached_input_tokens) * 0.001,
      cache: tokens.cached_input_tokens * 0.0001,
      output: tokens.output_tokens! * 0.002,
      reasoning: null,
    };
    return {
      amount: breakdown.input + breakdown.cache + breakdown.output,
      unit: 'USD',
      breakdown,
      multiplier: 1,
      rateVersion: 'test',
    };
  });
  expect((await edit(key.id, { daily_usd_limit: 0.0063 })).statusCode).toBe(200);
  upstream.mockResolvedValueOnce(
    Response.json({
      usage: { input_tokens: 5, output_tokens: 2, input_tokens_details: { cached_tokens: 3 } },
    }),
  );
  expect((await send(key, input)).statusCode).toBe(200);
  expect((await list()).keys[0]).toMatchObject({ today_usd: 0.0063, today_tokens: 7 });
  expect((await send(key, input)).json().error.code).toBe('daily_usd_limit');
  expect((await edit(key.id, { daily_usd_limit: 1, daily_limit: 10 })).statusCode).toBe(200);
  expect((await send(key, input)).statusCode).toBe(200);
  expect((await send(key, input)).json().error.code).toBe('usage_unknown');
  expect((await list()).keys[0]).toMatchObject({ today_usd: null, today_tokens: 14 });
});

it('groups forwarded subscription consumption under agents and the actual customer key name in both rankings', async () => {
  const { initAccountUsage } = await import('../src/services/agents/codex/account-usage.js');
  const { subscriptionReport } = await import('../src/services/agents/codex/subscription-report.js');
  const { buildRankingIndex, rankingPage } = await import('../src/services/agents/codex/account-cycle.js');
  initAccountUsage();
  const key = await subscriptionKey();
  upstream.mockResolvedValueOnce(
    new Response(
      'data: {"type":"response.completed","response":{"id":"demo-1","usage":{"input_tokens":12,"input_tokens_details":{"cached_tokens":7},"output_tokens":1}}}\n\n',
    ),
  );
  expect((await send(key, input)).statusCode).toBe(200);
  expect(getDb().prepare(`SELECT telemetry->>'$.origin' origin,telemetry->>'$.engine' engine,customer_key_id IS NOT NULL customer,
    identity=(SELECT identity FROM codex_account_status WHERE account='native') active FROM subscription_receipts`).all())
    .toEqual([{origin:'外部 API',engine:null,customer:1,active:1}]);
  const identity = getDb()
    .prepare("SELECT identity FROM codex_account_status WHERE account='native'")
    .pluck()
    .get() as string;
  const checked_at = new Date(Date.now() + 10).toISOString();
  const day = { date: checked_at.slice(0, 10), checked_at, timezone: 'UTC', partial: false, observed: null };
  const report = subscriptionReport('native', identity, day.timezone, checked_at)!;
  const index = buildRankingIndex('native', [day], undefined, undefined, report);
  const rows = (dimension: 'project' | 'user') =>
    rankingPage(index, { account: 'native', dimension, day }, false).rows;
  expect(rows('user')).toMatchObject([
    {
      name: 'agents',
      requests: 1,
      tokens: { input_tokens: 12, cached_input_tokens: 7 },
      children: [{ name: 'demo' }],
    },
  ]);
  expect(rows('project')).toMatchObject([{ name: 'demo', requests: 1, children: [{ name: 'agents' }] }]);
});

it('backfills only uniquely matched subscription receipts and preserves totals on restart or rename', async () => {
  const { initSubscriptionUsage } = await import('../src/services/agents/codex/subscription-usage.js');
  const { subscriptionReport } = await import('../src/services/agents/codex/subscription-report.js');
  const key = await subscriptionKey();
  const conn = getDb();
  const identity = conn
    .prepare("SELECT identity FROM codex_account_status WHERE account='native'")
    .pluck()
    .get() as string;
  conn.exec('ALTER TABLE subscription_receipts DROP COLUMN customer_key_id');
  const start = Date.parse('2026-12-29T15:00:00Z');
  const call = conn.prepare(
    "INSERT INTO customer_model_calls(key_id,started_at,ip,model,protocol,stream,status,input_tokens,cached_tokens,output_tokens) VALUES(?,?,'local','m1','responses',1,'success',12,7,3)",
  );
  const add = conn.prepare(
    "INSERT INTO subscription_receipts(account,identity,event,at,cwd,actor,model,requests,tokens) VALUES('native',?,?,?,'客户 API',NULL,'m1',1,?)",
  );
  const tokens = JSON.stringify({
    input_tokens: 12,
    cached_input_tokens: 7,
    output_tokens: 3,
    total_tokens: 15,
  });
  for (const i of [0, 1, 2, 3]) call.run(key.id, start + 1000 * i);
  call.run(key.id, start + 1001);
  for (const i of [0, 1, 2, 3]) add.run(identity, String(i), start + 1000 * i + (i === 3 ? 301 : 4), tokens);
  add.run(identity, 'duplicate', start + 2006, tokens);
  initSubscriptionUsage(conn);
  initSubscriptionUsage(conn);
  expect(
    conn.prepare('SELECT customer_key_id FROM subscription_receipts ORDER BY seq').pluck().all(),
  ).toEqual([key.id, null, null, null, null]);
  const read = (prior?: string) =>
    subscriptionReport('native', identity, 'UTC', new Date(start + 5000).toISOString(), prior)!;
  const first = read();
  expect([...first.receipts('2026-12-29')].map((r) => r.cwd)).toEqual([
    '模型 API/demo',
    ...Array(4).fill('模型 API'),
  ]);
  expect([...first.receipts('2026-12-29')].map((r) => r.customerName)).toEqual([
    'demo',
    ...Array(4).fill('未识别的 Key'),
  ]);
  expect((await edit(key.id, { name: '新名称' })).statusCode).toBe(200);
  const after = read(first.checkpoint);
  expect(after.revisions.get('2026-12-29')).not.toBe(first.revisions.get('2026-12-29'));
  expect([...after.receipts('2026-12-29')][0]).toMatchObject({
    sender: 'agents',
    customerName: '新名称',
    cwd: '模型 API/' + encodeURIComponent('新名称'),
  });
});

it('keeps view_image tool outputs and inline user images in issuer-only subscription follow-up snapshots', async () => {
  const key = await subscriptionKey();
  const png =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY9sAAAAASUVORK5CYII=';
  const image = { type: 'input_image', image_url: png, detail: 'original' };
  const call = { type: 'function_call', call_id: 'image1', name: 'view_image', arguments: '{}' };
  const result = {
    type: 'function_call_output',
    call_id: 'image1',
    output: [{ type: 'input_text', text: 'preview' }, image],
  };
  const text = { role: 'user', content: 'check' };
  const reply = () =>
    new Response(
      'data: {"type":"response.completed","response":{"id":"demo","usage":{"input_tokens":10,"output_tokens":1}}}\n\n',
    );
  upstream.mockImplementation(reply);
  for (const history of [[text], [text, call, result], [{ role: 'user', content: [image] }]]) {
    expect((await send(key, { ...question, input: history })).statusCode).toBe(200);
    expect(JSON.parse(upstream.mock.calls.at(-1)![1].body).input).toEqual(history);
  }
  const groups = upstream.mock.calls.map(([, init]) => JSON.parse(init.body).prompt_cache_key);
  expect(groups[0]).toBe(groups[1]);
  expect(groups[2]).not.toBe(groups[0]);
  const logs = (await app.inject({ url: url + '/' + key.id + '/calls', headers: { cookie: admin } })).json();
  const record = await app.inject({
    url: url + '/' + key.id + '/calls/' + logs.calls[1].id,
    headers: { cookie: admin },
  });
  expect(record.statusCode).toBe(200);
  expect(record.body).toContain('input_image');
  expect(JSON.parse(record.json().request).input[2]).toEqual(result);
  expect(JSON.parse(record.json().forwarded.payload).input[2]).toEqual(result);
  expect(JSON.stringify(logs)).not.toContain('iVBORw0');
  for (const bad of [
    { ...image, image_url: 'https://example.invalid/x' },
    { ...image, image_url: 'file:///x' },
    { ...image, file_id: 'remote' },
    { ...image, image_url: 'data:image/png;base64,aGVsbG8=' },
    { ...image, image_url: png + '!' },
    { type: 'input_file', file_id: 'remote' },
  ]) {
    expect(
      (await send(key, { ...question, input: [text, call, { ...result, output: [bad] }] })).statusCode,
    ).toBe(400);
  }
  expect(upstream).toHaveBeenCalledTimes(3);
  expect((await list()).keys[0].today).toBe(3);
});

it('rejects oversized transcripts after authentication but before charging and distinguishes upstream 413', async () => {
  const { key } = await setup();
  const tooBig = { 'content-length': String(64 * 1024 * 1024 + 1) };
  expect((await send({ ...key, secret: 'invalid' }, input, tooBig)).statusCode).toBe(401);
  const denied = await send(key, input, tooBig);
  expect(denied.statusCode).toBe(413);
  expect(denied.json().error).toMatchObject({
    code: 'model_payload_too_large',
    message: expect.stringContaining('64 MiB'),
  });
  expect(upstream).not.toHaveBeenCalled();
  expect((await list()).keys[0].today).toBe(0);
  upstream.mockResolvedValueOnce(new Response('private upstream message', { status: 413 }));
  const remote = await send(key, input);
  expect(remote.statusCode).toBe(413);
  expect(remote.json().error.code).toBe('upstream_payload_too_large');
  expect(remote.body).not.toContain('private');
  expect((await list()).keys[0].today).toBe(1);
  expect(upstream).toHaveBeenCalledOnce();
});

it('reserves a bounded upload budget before parsing and releases it after disconnect', async () => {
  const { request } = await import('node:http');
  const { key } = await setup();
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const endpoint = origin + new URL(key.base_url).pathname + '/responses';
  const headers = { authorization: 'Bearer ' + key.secret, 'content-type': 'application/json' };
  const pending: ReturnType<typeof request>[] = [];
  try {
    for (let i = 0; i < 4; i++) {
      const received = new Promise<void>((resolve) => app.server.once('request', () => resolve()));
      const upload = request(endpoint, {
        method: 'POST',
        headers: { ...headers, 'content-length': 64 * 1024 * 1024 },
      });
      pending.push(upload);
      upload.on('error', () => {});
      upload.write('{');
      await received;
    }
    const busy = await send(key, input);
    expect(busy.statusCode).toBe(429);
    expect(busy.json().error.code).toBe('payload_capacity');
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    for (const req of pending) req.destroy();
  }
  await vi.waitFor(async () => expect((await send(key, input)).statusCode).toBe(200));
  expect(upstream).toHaveBeenCalledOnce();
  expect((await list()).keys[0].today).toBe(1);
});

const chatBody = { model: 'm1', messages: [{ role: 'user', content: 'hello' }] };
const chatPath = 'chat/completions';
const chatUsage = {
  input_tokens: 8,
  input_tokens_details: { cached_tokens: 5 },
  output_tokens: 3,
  output_tokens_details: { reasoning_tokens: 1 },
};
const chatAnswer = {
  id: 'resp_1',
  status: 'completed',
  output: [{ type: 'message', content: [{ type: 'output_text', text: '你好' }] }],
  usage: chatUsage,
};
const responseStream = (...events: object[]) =>
  new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\r\n\r\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  });

const probeImage = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const ping = { ...chatBody, stream: false, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] };

it.each([false, true])('forwards a one-token Chat ping once to a subscription (image=%s)', async (image) => {
  const key = await subscriptionKey();
  upstream.mockImplementation(async (_, init) => {
    if (JSON.parse(init.body).max_output_tokens < 16)
      return Response.json(
        { error: { code: 'integer_below_min_value', param: 'max_output_tokens' } },
        { status: 400 },
      );
    return responseStream({ type: 'response.completed', response: chatAnswer });
  });
  const content = image
    ? [{ type: 'text', text: 'ping' }, { type: 'image_url', image_url: { url: probeImage } }]
    : 'ping';
  const body = { ...ping, messages: [{ role: 'user', content }] };
  const result = await send(key, body, {}, chatPath);
  expect(result.statusCode).toBe(200);
  expect(result.json().usage.completion_tokens).toBe(3);
  expect(upstream).toHaveBeenCalledOnce();
  const request = JSON.parse(upstream.mock.calls[0][1].body);
  expect(request.max_output_tokens).toBe(16);
  expect(request.input[0].content).toEqual(image
    ? [{ type: 'input_text', text: 'ping' }, { type: 'input_image', image_url: probeImage }]
    : 'ping');
  expect((await list()).keys[0]).toMatchObject({ requests: 1, receipts: 1 });
});

it('preserves explicit limits outside legacy subscription Chat pings', async () => {
  const key = await subscriptionKey();
  upstream.mockImplementation(async () => Response.json({}, { status: 400 }));
  for (const body of [
    { ...ping, messages: chatBody.messages },
    { ...ping, stream: true },
    { ...ping, max_completion_tokens: 1 },
    { ...ping, response_format: { type: 'json_object' } },
    { ...ping, messages: [...chatBody.messages, ...ping.messages] },
    { ...ping, max_tokens: 32 },
  ]) {
    expect((await send(key, body, {}, chatPath)).statusCode).toBe(400);
    expect(JSON.parse(upstream.mock.calls.at(-1)![1].body).max_output_tokens).toBe(body.max_tokens);
  }
  await send(key, { model: 'm1', input: 'ping', max_output_tokens: 1 });
  expect(JSON.parse(upstream.mock.calls.at(-1)![1].body).max_output_tokens).toBe(1);
});

it('preserves one-token Chat pings for API providers', async () => {
  const { key } = await setup();
  upstream.mockResolvedValueOnce(Response.json(chatAnswer));
  expect((await send(key, ping, {}, chatPath)).statusCode).toBe(200);
  expect(JSON.parse(upstream.mock.calls[0][1].body).max_output_tokens).toBe(1);
});

it.each(['api', 'subscription'])(
  'bridges Chat Completions to %s Responses with one receipt',
  async (kind) => {
    const key = kind === 'api' ? (await setup()).key : await subscriptionKey();
    upstream.mockResolvedValueOnce(
      kind === 'api'
        ? Response.json(chatAnswer)
        : responseStream({ type: 'response.completed', response: chatAnswer }),
    );
    const result = await send(
      key,
      { ...chatBody, n: 1, frequency_penalty: 0, presence_penalty: 0, max_tokens: 100 },
      {},
      chatPath,
    );
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      object: 'chat.completion',
      model: 'm1',
      choices: [{ index: 0, message: { role: 'assistant', content: '你好' }, finish_reason: 'stop' }],
      usage: {
        prompt_tokens: 8,
        completion_tokens: 3,
        total_tokens: 11,
        prompt_tokens_details: { cached_tokens: 5 },
        completion_tokens_details: { reasoning_tokens: 1 },
      },
    });
    expect(upstream).toHaveBeenCalledTimes(1);
    const [target, init] = upstream.mock.calls[0];
    expect(target).toMatch(/\/responses$/);
    expect(JSON.parse(init.body)).toMatchObject({
      input: [{ role: 'user', content: 'hello' }],
      store: false,
      max_output_tokens: 100,
    });
    expect((await list()).keys[0]).toMatchObject({ requests: 1, receipts: 1 });
    const calls = url + '/' + key.id + '/calls';
    const read = async (url: string) => (await app.inject({ url, headers: { cookie: admin } })).json();
    const [call] = (await read(calls)).calls;
    expect(call).toMatchObject({
      protocol: chatPath,
      stream: false,
      status: 'success',
      input_tokens: 8,
      cached_tokens: 5,
      output_tokens: 3,
    });
    const saved = await read(calls + '/' + call.id);
    expect(JSON.parse(saved.request).messages).toEqual(chatBody.messages);
    expect(saved.response).toContain('你好');
  },
);

const readChunks = (body: string) =>
  body
    .split('\n\n')
    .filter((line) => line && line !== 'data: [DONE]')
    .map((line) => JSON.parse(line.slice(6)));

it('streams Chat text and parallel calls once, including fallback snapshots and optional usage', async () => {
  const key = await subscriptionKey();
  const fn = { type: 'function_call', name: 'lookup', call_id: 'c1', arguments: '{"a":1}' };
  const other = { ...fn, call_id: 'c2', arguments: '{}' };
  upstream.mockResolvedValueOnce(
    responseStream(
      { type: 'response.created' },
      { type: 'response.output_text.delta', output_index: 1, delta: '你' },
      { type: 'response.output_text.delta', output_index: 1, delta: '好' },
      { type: 'response.output_item.done', output_index: 1, item: chatAnswer.output[0] },
      { type: 'response.output_item.added', output_index: 2, item: { ...fn, arguments: '' } },
      { type: 'response.function_call_arguments.delta', output_index: 2, delta: '{"a":' },
      { type: 'response.function_call_arguments.delta', output_index: 2, delta: '1}' },
      { type: 'response.function_call_arguments.done', output_index: 2, arguments: fn.arguments },
      { type: 'response.output_item.done', output_index: 2, item: fn },
      {
        type: 'response.completed',
        response: {
          ...chatAnswer,
          output: [{ type: 'reasoning', encrypted_content: 'hidden' }, ...chatAnswer.output, fn, other],
        },
      },
    ),
  );
  const result = await send(
    key,
    { ...chatBody, stream: true, stream_options: { include_usage: true } },
    {},
    chatPath,
  );
  expect(result.statusCode).toBe(200);
  expect(result.headers['content-type']).toBe('text/event-stream');
  expect(result.body).not.toContain('hidden');
  expect(result.body.endsWith('data: [DONE]\n\n')).toBe(true);
  const chunks = readChunks(result.body);
  expect(new Set(chunks.map((c) => c.id)).size).toBe(1);
  expect(chunks[0]).toMatchObject({
    object: 'chat.completion.chunk',
    choices: [{ delta: { role: 'assistant' } }],
  });
  const deltas = chunks.flatMap((c) => c.choices.map((v: any) => v.delta));
  expect(deltas.map((d) => d.content).join('')).toBe('你好');
  const calls = deltas.flatMap((d) => d.tool_calls ?? []);
  expect(calls.filter((c) => c.id).map((c) => [c.index, c.id])).toEqual([
    [0, 'c1'],
    [1, 'c2'],
  ]);
  expect(
    calls
      .filter((c) => c.index === 0)
      .map((c) => c.function.arguments)
      .join(''),
  ).toBe(fn.arguments);
  expect(chunks.at(-2).choices[0].finish_reason).toBe('tool_calls');
  expect(chunks.at(-1)).toMatchObject({ choices: [], usage: { total_tokens: 11 } });
  expect((await list()).keys[0]).toMatchObject({ receipts: 1, requests: 1 });
});

it('bridges Chat function history, image input and structured output while keeping the client snapshot private', async () => {
  const { key } = await setup();
  const image =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aY9sAAAAASUVORK5CYII=';
  const tool = {
    type: 'function',
    function: { name: 'lookup', parameters: { type: 'object' }, strict: true },
  };
  const call = { type: 'function', id: 'c1', function: { name: 'lookup', arguments: '{}' } };
  const format = { name: 'result', strict: true, schema: { type: 'object' } };
  const body = {
    model: 'm1',
    messages: [
      { role: 'system', content: 'help' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'read' },
          { type: 'image_url', image_url: { url: image, detail: 'low' } },
        ],
      },
      { role: 'assistant', content: null, tool_calls: [call] },
      { role: 'tool', tool_call_id: 'c1', content: 'found' },
    ],
    tools: [tool],
    tool_choice: { type: 'function', function: { name: 'lookup' } },
    max_completion_tokens: 42,
    reasoning_effort: 'high',
    response_format: { type: 'json_schema', json_schema: format },
  };
  upstream.mockResolvedValueOnce(
    Response.json({
      ...chatAnswer,
      output: [{ type: 'function_call', call_id: 'c2', name: 'lookup', arguments: '{}' }],
    }),
  );
  const result = await send(key, body, {}, chatPath);
  expect(result.json().choices[0]).toMatchObject({
    finish_reason: 'tool_calls',
    message: { content: null, tool_calls: [{ ...call, id: 'c2' }] },
  });
  expect(JSON.parse(upstream.mock.calls[0][1].body)).toMatchObject({
    input: [
      { role: 'system', content: 'help' },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'read' },
          { type: 'input_image', image_url: image, detail: 'low' },
        ],
      },
      { type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: 'found' },
    ],
    tools: [{ type: 'function', ...tool.function }],
    tool_choice: { type: 'function', name: 'lookup' },
    max_output_tokens: 42,
    reasoning: { effort: 'high' },
    text: { format: { ...format, type: 'json_schema' } },
  });
  const calls = url + '/' + key.id + '/calls';
  const read = async (url: string) => (await app.inject({ url, headers: { cookie: admin } })).json();
  const saved = await read(calls + '/' + (await read(calls)).calls[0].id);
  expect(saved.request).toContain(image);
  expect(saved.forwarded.payload).toContain(image);
});

it('rejects unauthorized and unsupported Chat requests before admission and respects limits', async () => {
  const { key } = await setup('responses', 1);
  expect((await send({ ...key, secret: 'unknown' }, chatBody, {}, chatPath)).statusCode).toBe(401);
  expect((await send(key, { ...chatBody, model: 'm2' }, {}, chatPath)).statusCode).toBe(403);
  for (const extra of [
    { n: 2 },
    { stop: ['end'] },
    { tools: [{ type: 'web_search' }] },
    { tools: [{ type: 'function' }] },
    { messages: [{ role: 'tool', content: 'no id' }] },
    {
      messages: [
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'https://example.invalid/image.png' } }],
        },
      ],
    },
    { store: true },
    { previous_response_id: 'other' },
  ]) {
    expect((await send(key, { ...chatBody, ...extra }, {}, chatPath)).statusCode).toBe(400);
  }
  expect(upstream).not.toHaveBeenCalled();
  expect((await list()).keys[0].requests).toBe(0);
  upstream.mockResolvedValueOnce(new Response('private', { status: 429, headers: { 'retry-after': '3' } }));
  const result = await send(key, chatBody, {}, chatPath);
  expect(result.statusCode).toBe(429);
  expect(result.headers['retry-after']).toBe('3');
  expect(result.body).not.toContain('private');
  expect((await send(key, chatBody, {}, chatPath)).statusCode).toBe(429);
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('distinguishes incomplete Chat output, failed events, missing terminal events and invalid JSON', async () => {
  const { key } = await setup('responses', 4);
  upstream
    .mockResolvedValueOnce(
      responseStream({ type: 'response.incomplete', response: { ...chatAnswer, status: 'incomplete' } }),
    )
    .mockResolvedValueOnce(
      responseStream({ type: 'response.failed', response: { error: { message: 'private' } } }),
    )
    .mockResolvedValueOnce(responseStream({ type: 'response.output_text.delta', delta: 'partial' }))
    .mockResolvedValueOnce(new Response('private', { headers: { 'content-type': 'application/json' } }));
  const stream = () => send(key, { ...chatBody, stream: true }, {}, chatPath);
  const truncated = await stream();
  expect(readChunks(truncated.body).at(-1).choices[0].finish_reason).toBe('length');
  expect(truncated.body).not.toContain('usage');
  for (const result of [await stream(), await stream()]) {
    expect(result.body).not.toContain('private');
    expect(result.body).not.toContain('[DONE]');
    expect(readChunks(result.body).at(-1).error.code).toBe('invalid_response');
  }
  const invalid = await send(key, chatBody, {}, chatPath);
  expect(invalid.statusCode).toBe(502);
  expect(invalid.body).not.toContain('private');
  const { calls } = (
    await app.inject({ url: url + '/' + key.id + '/calls', headers: { cookie: admin } })
  ).json();
  expect(calls.map((c: any) => c.status)).toEqual(['failed', 'failed', 'failed', 'incomplete']);
  expect((await list()).keys[0]).toMatchObject({ requests: 4, receipts: 1 });
});

it('delivers Chat deltas over HTTP before completion and cancels the upstream on disconnect', async () => {
  const { key } = await setup();
  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  let cancelled = false;
  upstream.mockImplementationOnce(
    async (_url: string, init: RequestInit) =>
      new Response(
        new ReadableStream({
          start(controller) {
            init.signal!.addEventListener(
              'abort',
              () => {
                cancelled = true;
                controller.error(new Error('disconnected'));
              },
              { once: true },
            );
            const data = Buffer.from(
              'data: ' + JSON.stringify({ type: 'response.output_text.delta', delta: '你好' }) + '\n\n',
            );
            const split = data.indexOf('你') + 1;
            controller.enqueue(data.subarray(0, split));
            controller.enqueue(data.subarray(split));
          },
        }),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
  );
  const { request } = await import('node:http');
  const client = request(origin + '/api/v1/chat/completions', {
    method: 'POST',
    agent: false,
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key.secret },
    signal: AbortSignal.timeout(3000),
  });
  try {
    const received = once(client, 'response');
    client.end(JSON.stringify({ ...chatBody, stream: true }));
    const [result] = await received;
    expect(result.statusCode).toBe(200);
    let text = '';
    for await (const part of result.setEncoding('utf8')) {
      text += part;
      if (text.includes('你好')) break;
    }
    expect(text).toContain('你好');
    expect(text).toContain('chat.completion.chunk');
    expect(text).not.toContain('[DONE]');
  } finally {
    client.destroy();
  }
  await vi.waitFor(async () => {
    expect(cancelled).toBe(true);
    const response = await app.inject({ url: url + '/' + key.id + '/calls', headers: { cookie: admin } });
    expect(response.json().calls[0].status).toBe('interrupted');
  });
  expect(upstream).toHaveBeenCalledTimes(1);
});

it('sets SDK forwarding per key, validates account limits and meters each response once', async () => {
  const sdk = await import('../src/services/agents/codex/subscription-sdk.js');
  const call = vi.spyOn(sdk, 'sdkSubscription').mockImplementation(async () => new Response(
    'data: '+JSON.stringify({type:'response.completed',response:{id:'test-sdk',status:'completed',
      output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'answer'}]}],
      usage:{input_tokens:17,output_tokens:3}}})+'\n\n', {headers:{'content-type':'text/event-stream'}}));
  const first = await subscriptionKey();
  const data = await list();
  const account = data.accounts[0];
  expect(account.sdk).toMatchObject({ agent_id:'codex',environment_id:'native',concurrency:4,instances:1,idle_seconds:120 });
  expect(data.keys[0].forwarding).toBe('direct');
  const patch = (id:string, payload:object,cookie=admin) => app.inject({
    url:url+'/'+id, method:'PATCH', headers:{cookie},payload,
  });
  expect(data.internal_keys).toEqual([]);
  expect(data.internal_usage).toEqual([]);
  const internal = data.accounts[0].sdk.settings_id;
  const settings = {forwarding:'sdk',instances:2,concurrency:3,idle_seconds:15};
  expect((await patch(internal,settings,reader)).statusCode).toBe(403);
  expect((await patch(internal,{...settings,instances:4})).statusCode).toBe(400);
  expect((await patch(internal,settings)).statusCode).toBe(200);
  expect(await list()).toMatchObject({internal_keys:[], accounts:[{sdk:{forwarding:'sdk',settings_id:internal}}]});
  expect((await patch(first.id,{forwarding:'sdk'},reader)).statusCode).toBe(403);
  const second = (await issue(account.id,{forwarding:'sdk'})).json();
  expect((await send(second,question)).json().error.code).toBe('unsupported_sdk_input');
  expect(call).not.toHaveBeenCalled();
  const reply = await send(second,{model:'m1',messages:[{role:'user',content:'hello'}]},
    {'session-id':'a'},'chat/completions');
  expect(reply.statusCode,reply.body).toBe(200);
  expect(reply.json().choices[0].message.content).toBe('answer');
  expect(call.mock.calls[0][1]).toMatchObject({account:account.id,key:second.id,limits:settings,resume:true});
  expect((await list()).keys.find((k:any)=>k.id===second.id)).toMatchObject({forwarding:'sdk',requests:1,receipts:1,input_tokens:17});
  expect(getDb().prepare('SELECT count(*) FROM subscription_receipts WHERE customer_key_id=?').pluck().get(second.id)).toBe(1);
  expect((await patch(first.id,{forwarding:'sdk'})).statusCode).toBe(200);
  call.mockRejectedValueOnce(Error('private'));
  expect((await send(first,input)).statusCode).toBe(502);
  expect(upstream).not.toHaveBeenCalled();
  expect((await patch(first.id,{forwarding:'direct'})).statusCode).toBe(200);
  upstream.mockResolvedValueOnce(new Response('data: {"type":"response.completed","response":{"output":[]}}\n\n'));
  expect((await send(first,input)).statusCode).toBe(200);
  expect(upstream).toHaveBeenCalledOnce();
},30000);

it('refuses SDK for ordinary API sources on creation, editing and internal configuration',async()=>{
  const {one,key}=await setup();
  expect((await issue(one.id,{forwarding:'sdk'})).statusCode).toBe(400);
  for(const id of [key.id,'internal-'+one.id]) {
    const payload=id===key.id?{forwarding:'sdk'}:{forwarding:'sdk',instances:1,concurrency:1,idle_seconds:1};
    expect((await app.inject({url:url+'/'+id,method:'PATCH',headers:{cookie:admin},payload})).statusCode).toBe(400);
  }
});

it('prepares SDK keys without inference, preserves admin standby, and retires the last revoked key', async () => {
  const { startSdkPrewarm, stopSdkPrewarm } = await import('../src/services/agents/sdk-prewarm.js');
  const runtime = await import('../src/services/agents/codex/sdk-runtime.js');
  const credentials = await import('../src/services/agents/codex/background-model.js');
  const { id } = await subscriptionKey();
  const data = await list();
  const account = data.accounts[0].id;
  expect(data.internal_keys).toEqual([]);
  expect(data.internal_usage).toEqual([]);
  const internal = data.accounts[0].sdk.settings_id;
  const settings = { forwarding: 'direct', instances: 1, concurrency: 1, idle_seconds: 1 };
  const patch = (id: string, payload: object, cookie = admin) =>
    app.inject({
      url: url + '/' + id,
      method: 'PATCH',
      headers: { cookie },
      payload,
    });
  const login = vi
    .spyOn(credentials, 'accessCredentials')
    .mockResolvedValue({ tokens: { access_token: 'opaque-fixture' } });
  const request = vi.fn(async () => ({ data: [] }));
  const dispose = vi.fn(async () => {});
  const open = vi.spyOn(runtime, 'openSdk').mockResolvedValue({
    request,
    dispose,
    closed: false,
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
  });
  const state = async () => (await list()).accounts[0].sdk;
  try {
    startSdkPrewarm();
    expect(await state()).toMatchObject({ state: 'idle', prewarm: false });
    expect((await patch(internal, { ...settings, prewarm: true }, reader)).statusCode).toBe(403);
    expect((await patch(internal, { ...settings, prewarm: 1 })).statusCode).toBe(400);
    expect((await patch(id, { prewarm: true })).statusCode).toBe(400);
    expect((await patch(internal, { ...settings, prewarm: true })).statusCode).toBe(200);
    expect(await state()).toMatchObject({ state: 'idle', prewarm: true });
    expect(login).not.toHaveBeenCalled();
    const second = (await issue(account, { forwarding: 'sdk' })).json();
    await vi.waitFor(async () => expect((await state()).state).toBe('ready'));
    expect((await patch(id, { forwarding: 'sdk' })).statusCode).toBe(200);
    expect((await patch(internal, settings)).statusCode).toBe(200);
    expect(await state()).toMatchObject({ state: 'ready', prewarm: true });
    expect(open).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith('model/list', expect.anything());
    expect((await list()).keys.every((key: any) => key.requests === 0 && key.receipts === 0)).toBe(true);
    expect(getDb().prepare('SELECT COUNT(*) FROM model_sdk_threads').pluck().get()).toBe(0);
    await stopSdkPrewarm();
    await runtime.stopSdkPool();
    startSdkPrewarm();
    await vi.waitFor(async () => expect((await state()).state).toBe('ready'));
    expect(open).toHaveBeenCalledTimes(2);
    expect((await patch(id, { forwarding: 'direct' })).statusCode).toBe(200);
    expect((await state()).state).toBe('ready');
    expect(
      (await app.inject({ url: url + '/' + second.id, method: 'DELETE', headers: { cookie: admin } }))
        .statusCode,
    ).toBe(200);
    expect((await state()).state).toBe('idle');
    expect(dispose).toHaveBeenCalledTimes(2);
    expect((await patch(internal, { ...settings, prewarm: false })).statusCode).toBe(200);
    expect((await state()).prewarm).toBe(false);
    login.mockResolvedValueOnce({ tokens: { access_token: 'changed' } });
    expect((await patch(internal, { ...settings, forwarding: 'sdk' })).statusCode).toBe(200);
    await vi.waitFor(async () => expect((await state()).state).toBe('idle'));
    expect(open).toHaveBeenCalledTimes(2);
    expect(upstream).not.toHaveBeenCalled();
  } finally {
    await stopSdkPrewarm();
    await runtime.stopSdkPool();
  }
}, 30000);

it('backs off failed standby, rechecks admin access and releases an expired manual-only reservation', async () => {
  const { startSdkPrewarm, stopSdkPrewarm } = await import('../src/services/agents/sdk-prewarm.js');
  const runtime = await import('../src/services/agents/codex/sdk-runtime.js');
  const credentials = await import('../src/services/agents/codex/background-model.js');
  const { id } = await subscriptionKey();
  const { account, binding } = getDb()
    .prepare('SELECT account,binding FROM customer_model_keys WHERE id=?')
    .get(id) as { account: string; binding: string };
  getDb()
    .prepare("UPDATE customer_model_keys SET forwarding='sdk',expires_at=? WHERE id=?")
    .run(Date.now() + 90000, id);
  getDb()
    .prepare(
      `INSERT INTO model_sdk_settings(account,forwarding,concurrency,instances,idle_seconds,prewarm_user,prewarm_binding)
    VALUES(?,'direct',1,1,1,?,?)`,
    )
    .run(account, issuer, binding);
  const login = vi
    .spyOn(credentials, 'accessCredentials')
    .mockResolvedValue({ tokens: { access_token: 'opaque-fixture' } });
  const dispose = vi.fn(async () => {});
  const open = vi
    .spyOn(runtime, 'openSdk')
    .mockRejectedValueOnce(Error('offline'))
    .mockResolvedValue({
      request: async () => ({ data: [] }),
      dispose,
      closed: false,
      subscribe: vi.fn(),
      unsubscribe: vi.fn(),
    });
  vi.useFakeTimers();
  try {
    startSdkPrewarm();
    await vi.advanceTimersByTimeAsync(45000);
    expect(open).toHaveBeenCalledOnce();
    getDb().prepare('UPDATE users SET disabled=1 WHERE id=?').run(issuer);
    await vi.advanceTimersByTimeAsync(15000);
    expect(login).toHaveBeenCalledOnce();
    getDb().prepare('UPDATE users SET disabled=0 WHERE id=?').run(issuer);
    await vi.advanceTimersByTimeAsync(15000);
    expect(runtime.sdkState(account)).toBe('ready');
    await vi.advanceTimersByTimeAsync(30000);
    expect(runtime.sdkState(account)).toBe('idle');
    expect(dispose).toHaveBeenCalledOnce();
    expect(login).toHaveBeenCalledTimes(2);
  } finally {
    await stopSdkPrewarm();
    await runtime.stopSdkPool();
    vi.useRealTimers();
  }
});

it('records subscription pool wait independently of response time',async()=>{
  const {subscriptionDispatcher,createSubscriptionDispatcher}=await import('../src/services/agents/codex/subscription-transport.js');
  const key=await subscriptionKey();
  const single=createSubscriptionDispatcher(1);
  const dispatch=vi.spyOn(subscriptionDispatcher,'dispatch').mockImplementation(single.dispatch.bind(single));
  let release!:()=>void, arrived!:()=>void;
  const held=new Promise<void>(resolve=>{release=resolve;});
  const ready=new Promise<void>(resolve=>{arrived=resolve;});
  const http=createServer(async(req,res)=>{
    req.resume();
    arrived();
    await held;
    res.writeHead(200,{'content-type':'text/event-stream'});
    res.end('data: {"type":"response.completed","response":{}}\n\n');
  });
  http.listen(0,'127.0.0.1');
  await once(http,'listening');
  const origin='http://127.0.0.1:'+(http.address() as any).port;
  upstream.mockImplementation((_url,init)=>network(origin+'/responses',init));
  try {
    const first=send(key,question).then(r=>r.statusCode);
    await ready;
    const second=send(key,question).then(r=>r.statusCode);
    await vi.waitFor(()=>expect(dispatch).toHaveBeenCalledTimes(2));
    await new Promise(resolve=>setTimeout(resolve,60));
    release();
    expect(await first).toBe(200);
    expect(await second).toBe(200);
    const page=await app.inject({url:url+'/'+key.id+'/calls',headers:{cookie:admin}});
    const [queued,free]=page.json().calls;
    expect(free.pool_wait_ms).toBe(0);
    expect(queued.pool_wait_ms).toBeGreaterThanOrEqual(50);
    expect(queued.upstream_headers_ms).toBeGreaterThanOrEqual(queued.pool_wait_ms);
  } finally {
    release();
    dispatch.mockRestore();
    await single.destroy();
    await new Promise(resolve=>http.close(resolve));
  }
});

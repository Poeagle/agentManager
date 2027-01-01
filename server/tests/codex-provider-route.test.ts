import { mkdirSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import Fastify from 'fastify';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { authHook } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { updateAgentManagement } from '../src/services/agents/management-store.js';
import { deriveAgentSecret, sealAgentSecret } from '../src/services/agents/management-store.js';
import { codexProviderProxyRoutes } from '../src/routes/codex-provider-proxy.js';
import { createTestDatabase } from './helpers/database.js';

afterEach(() => vi.unstubAllGlobals());

async function setupBridge() {
  const database = createTestDatabase();
  const app = Fastify();
  onTestFinished(async () => {
    await app.close();
    database.cleanup();
  });
  const providerId = 'lunar-fixture';
  const apiKey = 'fixture-upstream-key';
  updateAgentManagement('codex', current => ({
    ...current,
    providers: [{ id: providerId, name: 'Fixture', kind: 'responses', enabled: true, fields: {
      baseUrl: 'https://gateway.example/v1', protocol: 'chat_completions', models: ['fixture-model'], envKey: 'FIXTURE_UPSTREAM_KEY',
    } }],
  }));
  const encrypted = sealAgentSecret(apiKey, `codex-provider:${providerId}`);
  getDb().prepare('INSERT INTO settings (key,value) VALUES (?,?)').run(
    `agent_management_codex_provider_secret:${providerId}`, encrypted,
  );
  app.addHook('onRequest', authHook);
  await app.register(codexProviderProxyRoutes, { prefix: '/api' });
  await app.ready();
  const fetchMock = vi.fn<typeof fetch>(async () => Response.json({
    id: 'chat-fixture', model: 'fixture-model', choices: [{ message: { content: 'bridge works' } }],
  }));
  vi.stubGlobal('fetch', fetchMock);
  const url = `/api/codex-providers/${providerId}/v1/responses`;
  const headers = { authorization: `Bearer ${deriveAgentSecret(`codex-responses-bridge:${providerId}`)}` };
  const post = (input: string | object[], stream = false) => app.inject({
    method: 'POST', url, headers, payload: { model: 'fixture-model', input, stream },
  });
  return { app, url, headers, apiKey, fetchMock, post };
}

it('requires the local capability and bridges a Chat Completions response', async () => {
  const { app, url, apiKey, fetchMock, post } = await setupBridge();
  const unauthorized = await app.inject({ method: 'POST', url, payload: { model: 'fixture-model', input: 'hello' } });
  expect(unauthorized.statusCode).toBe(401);
  expect(fetchMock).not.toHaveBeenCalled();
  const authorized = await post('hello');
  expect(authorized.statusCode).toBe(200);
  expect(authorized.json()).toMatchObject({ object: 'response', output_text: 'bridge works' });
  expect(fetchMock).toHaveBeenCalledWith('https://gateway.example/v1/chat/completions', expect.objectContaining({
    headers: expect.objectContaining({ authorization: `Bearer ${apiKey}` }),
    body: JSON.stringify({ model: 'fixture-model', messages: [{ role: 'user', content: 'hello' }] }),
  }));
  fetchMock.mockResolvedValueOnce(Response.json({
    error: { code: 'qq_bind_required', message: 'private upstream details' },
  }, { status: 403 }));
  const rejected = await post('hello');
  expect(rejected.statusCode).toBe(403);
  expect(rejected.json().error.message).toBe('上游 Chat Completions 请求失败 (403: qq_bind_required)');
});

it('keeps Chat routing stable through tool turns and reconnects without exposing native identities', async () => {
  const { app, url, headers, fetchMock } = await setupBridge();
  const ask = async (identity: Record<string, string>, key?: unknown, model = 'fixture-model') => {
    const response = await app.inject({
      method: 'POST', url, headers: { ...headers, ...identity, 'x-request-id': 'private-request' },
      payload: { model, prompt_cache_key: key, input: [
        { type: 'message', role: 'user', content: 'hello' },
        { type: 'function_call', call_id: 'call', name: 'read', arguments: '{}' },
        { type: 'function_call_output', call_id: 'call', output: String(fetchMock.mock.calls.length) },
      ] },
    });
    expect(response.statusCode).toBe(200);
    const sent = fetchMock.mock.lastCall![1]!;
    const upstream = new Headers(sent.headers);
    const cache = JSON.parse(String(sent.body)).prompt_cache_key;
    expect(JSON.stringify([sent.headers, sent.body])).not.toContain('private-');
    for (const name of ['session-id', 'session_id', 'conversation_id'])
      expect(upstream.get(name)).toBe(cache ?? null);
    return cache;
  };
  const key = await ask({ 'session-id': 'private-thread' });
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(await ask({ session_id: 'private-thread' }, 'private-other')).toBe(key);
  expect(await ask({ conversation_id: 'private-thread' })).toBe(key);
  expect(await ask({}, ' private-thread ')).toBe(key);
  expect(await ask({}, 'private-other')).not.toBe(key);
  expect(await ask({}, 'private-thread', 'other-model')).not.toBe(key);
  expect(await ask({}, '  ')).toBeUndefined();
  expect(await ask({}, { id: 'private-thread' })).toBeUndefined();
});

it('retains routing headers and usage when Chat explicitly refuses a cache key', async () => {
  const { app, url, headers, fetchMock } = await setupBridge();
  const ask = () => app.inject({
    method: 'POST', url, headers: { ...headers, session_id: 'private-thread' },
    payload: { model: 'fixture-model', input: 'hello', stream: true },
  });
  fetchMock.mockResolvedValueOnce(Response.json({
    error: { code: 'unsupported_parameter', param: 'prompt_cache_key' },
  }, { status: 422 })).mockResolvedValueOnce(new Response('data: [DONE]\n\n'));
  expect((await ask()).statusCode).toBe(200);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const [initial, retry] = fetchMock.mock.calls.map(([, init]) => init!);
  const key = JSON.parse(String(initial.body)).prompt_cache_key;
  expect(key).toBeTruthy();
  expect(new Headers(retry.headers).get('session-id')).toBe(key);
  const payload = JSON.parse(String(retry.body));
  expect(payload).not.toHaveProperty('prompt_cache_key');
  expect(payload.stream_options).toEqual({ include_usage: true });
  for (const status of [400, 429, 500]) {
    fetchMock.mockResolvedValueOnce(Response.json({
      error: { message: 'unsupported model' }, request: { prompt_cache_key: 'echo', stream_options: {} },
    }, {status}));
    expect((await ask()).statusCode).toBe(status);
  }
  expect(fetchMock).toHaveBeenCalledTimes(5);
});

it('accepts a Codex transcript larger than Fastify\'s default 1 MiB limit', async () => {
  const { post } = await setupBridge();
  const response = await post('x'.repeat(1024 * 1024 + 128));
  expect(response.statusCode).toBe(200);
});

it('sends streamed parallel calls back as one assistant message followed by both results', async () => {
  const { fetchMock, post } = await setupBridge();
  const calls = ['first', 'second'].map((id, index) => ({
    id, type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ index }) },
  }));
  const delta = { tool_calls: calls.map((call, index) => ({ ...call, index })) };
  const frame = { choices: [{ delta, finish_reason: 'tool_calls' }] };
  fetchMock.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(frame)}\n\ndata: [DONE]\n\n`));
  const stream = await post('hello', true);
  const completed = stream.body.split('\n\n').find(event => event.startsWith('event: response.completed\n'))!;
  const { output } = JSON.parse(completed.split('data: ')[1]).response;
  const followUp = await post([
    ...output,
    { type: 'function_call_output', call_id: 'first', output: 'one' },
    { type: 'function_call_output', call_id: 'second', output: 'two' },
  ]);
  expect(followUp.statusCode).toBe(200);
  expect(JSON.parse(String(fetchMock.mock.lastCall?.[1]?.body)).messages).toEqual([
    { role: 'assistant', content: null, tool_calls: calls },
    { role: 'tool', tool_call_id: 'first', content: 'one' },
    { role: 'tool', tool_call_id: 'second', content: 'two' },
  ]);
});

it('reports only recognized validation categories on upstream 400 responses', async () => {
  const { apiKey, fetchMock, post } = await setupBridge();
  for (const [error, expected] of [
    [{ message: `An assistant message with 'tool_calls' must be followed by tool messages. ${apiKey}` }, '400: 工具调用与结果未配对'],
    [{ code: 'context_length_exceeded', message: 'private text' }, '400: context_length_exceeded'],
    [{ code: apiKey, message: 'private text' }, '400'],
    [{ message: 'x'.repeat(5000), code: 'context_length_exceeded' }, '400'],
  ] as const) {
    fetchMock.mockResolvedValueOnce(Response.json({ error }, { status: 400 }));
    const badRequest = await post('hello', true);
    expect(badRequest.statusCode).toBe(400);
    expect(badRequest.json().error).toEqual({ type: 'upstream_error', message: `上游 Chat Completions 请求失败 (${expected})` });
  }
});

it('forwards a trailing Chat Completions usage frame as a Responses receipt', async () => {
  const { fetchMock, post } = await setupBridge();
  const frames = [
    { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13, prompt_tokens_details: { cached_tokens: 5 }, completion_tokens_details: { reasoning_tokens: 1 } } },
  ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
  fetchMock.mockResolvedValueOnce(new Response(frames, { headers: { 'content-type': 'text/event-stream' } }));
  const stream = await post('hello', true);
  expect(stream.statusCode).toBe(200);
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toMatchObject({
    stream: true,
    stream_options: { include_usage: true },
  });
  const completed = stream.body.split('\n\n').find(event => event.startsWith('event: response.completed\n'))!;
  expect(JSON.parse(completed.split('data: ')[1]).response.usage).toEqual({
    input_tokens: 11,
    output_tokens: 2,
    total_tokens: 13,
    input_tokens_details: { cached_tokens: 5 },
    output_tokens_details: { reasoning_tokens: 1 },
  });
});

it('retries a stream once when the upstream explicitly rejects usage options', async () => {
  const { app, url, headers, fetchMock } = await setupBridge();
  fetchMock
    .mockResolvedValueOnce(Response.json({ error: { message: 'unknown field stream_options.include_usage' } }, { status: 400 }))
    .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  const stream = await app.inject({
    method: 'POST', url, headers, payload: { model: 'fixture-model', input: 'hello', stream: true, prompt_cache_key: 'private-thread' },
  });
  expect(stream.statusCode).toBe(200);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const keys = fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).prompt_cache_key);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).stream_options).toBeUndefined();
  expect(stream.body).toContain('event: response.completed');
  expect(stream.body).not.toContain('"usage"');
});

it('rewrites Codex custom tools before calling the official xAI Responses API', async () => {
  const database = createTestDatabase();
  const app = Fastify();
  onTestFinished(async () => {
    await app.close();
    database.cleanup();
  });
  const providerId = 'xai-fixture';
  updateAgentManagement('codex', current => ({
    ...current,
    providers: [{ id: providerId, name: 'xAI', kind: 'responses', enabled: true, fields: {
      baseUrl: 'https://api.x.ai/v1', protocol: 'responses', models: ['grok-4.7'], envKey: 'XAI_FIXTURE_KEY',
    } }],
  }));
  getDb().prepare('INSERT INTO settings (key,value) VALUES (?,?)').run(
    `agent_management_codex_provider_secret:${providerId}`,
    sealAgentSecret('xai-secret', `codex-provider:${providerId}`),
  );
  app.addHook('onRequest', authHook);
  await app.register(codexProviderProxyRoutes, { prefix: '/api' });
  await app.ready();
  const fetchMock = vi.fn<typeof fetch>(async () => Response.json({
    output: [{ type: 'function_call', name: 'exec', call_id: 'call-1', arguments: JSON.stringify({ input: 'ls' }) }],
  }));
  vi.stubGlobal('fetch', fetchMock);
  const response = await app.inject({
    method: 'POST',
    url: `/api/codex-providers/${providerId}/v1/responses`,
    headers: { authorization: `Bearer ${deriveAgentSecret(`codex-responses-bridge:${providerId}`)}` },
    payload: {
      model: 'grok-4.7',
      tools: [
        { type: 'function', name: 'list_dir', parameters: { type: 'object' } },
        { type: 'web_search' },
        { type: 'shell' },
        { type: 'tool_search' },
        { type: 'function', name: 'read_file', parameters: { type: 'object' } },
        { type: 'custom', name: 'exec', description: 'Run a command' },
      ],
      input: '介绍你自己',
    },
  });
  expect(response.statusCode).toBe(200);
  expect(fetchMock).toHaveBeenCalledWith('https://api.x.ai/v1/responses', expect.objectContaining({
    headers: expect.objectContaining({ authorization: 'Bearer xai-secret' }),
  }));
  const forwarded = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
  expect(forwarded.tools[5]).toMatchObject({ type: 'function', name: 'exec' });
  expect(forwarded.tools.some((tool: { type: string }) => tool.type === 'custom')).toBe(false);
  expect(response.json().output[0]).toMatchObject({ type: 'custom_tool_call', name: 'exec', input: 'ls' });
});

it('strips a duplicated responses suffix before calling xAI', async () => {
  const database = createTestDatabase();
  const app = Fastify();
  onTestFinished(async () => {
    await app.close();
    database.cleanup();
  });
  const providerId = 'xai-suffix';
  updateAgentManagement('codex', current => ({
    ...current,
    providers: [{ id: providerId, name: 'xAI', kind: 'responses', enabled: true, fields: {
      baseUrl: 'https://api.x.ai/v1/responses', protocol: 'responses', models: ['grok-4.7'], envKey: 'XAI_SUFFIX_KEY',
    } }],
  }));
  getDb().prepare('INSERT INTO settings (key,value) VALUES (?,?)').run(
    `agent_management_codex_provider_secret:${providerId}`,
    sealAgentSecret('suffix-secret', `codex-provider:${providerId}`),
  );
  app.addHook('onRequest', authHook);
  await app.register(codexProviderProxyRoutes, { prefix: '/api' });
  await app.ready();
  const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ output: [] }));
  vi.stubGlobal('fetch', fetchMock);
  const response = await app.inject({
    method: 'POST',
    url: `/api/codex-providers/${providerId}/v1/responses`,
    headers: { authorization: `Bearer ${deriveAgentSecret(`codex-responses-bridge:${providerId}`)}` },
    payload: { model: 'grok-4.7', input: 'ping', tools: [{ type: 'custom', name: 'exec' }] },
  });
  expect(response.statusCode).toBe(200);
  expect(fetchMock.mock.calls[0][0]).toBe('https://api.x.ai/v1/responses');
  const forwarded = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
  expect(forwarded.tools[0].type).toBe('function');
});

it('restores a streamed xAI function call as the custom tool Codex executes', async () => {
  const database = createTestDatabase();
  const app = Fastify();
  onTestFinished(async () => {
    await app.close();
    database.cleanup();
  });
  const providerId = 'xai-stream';
  updateAgentManagement('codex', current => ({
    ...current,
    providers: [{ id: providerId, name: 'xAI', kind: 'responses', enabled: true, fields: {
      baseUrl: 'https://api.x.ai/v1', protocol: 'responses', models: ['grok-4.7'], envKey: 'XAI_STREAM_KEY',
    } }],
  }));
  getDb().prepare('INSERT INTO settings (key,value) VALUES (?,?)').run(
    `agent_management_codex_provider_secret:${providerId}`,
    sealAgentSecret('stream-secret', `codex-provider:${providerId}`),
  );
  app.addHook('onRequest', authHook);
  await app.register(codexProviderProxyRoutes, { prefix: '/api' });
  await app.ready();
  const delta = JSON.stringify({ input: 'ls' });
  const sse = [
    'event: response.output_item.added',
    'data: ' + JSON.stringify({ type: 'response.output_item.added', item: { id: 'fc_1', type: 'function_call', name: 'exec', call_id: 'call-1', arguments: '' } }),
    '',
    'event: response.function_call_arguments.delta',
    'data: ' + JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta }),
    '',
    'event: response.output_item.done',
    'data: ' + JSON.stringify({ type: 'response.output_item.done', item: { id: 'fc_1', type: 'function_call', name: 'exec', call_id: 'call-1', arguments: '' } }),
    '',
    '',
  ].join('\n');
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => new Response(sse, { headers: { 'content-type': 'text/event-stream' } })));
  const response = await app.inject({
    method: 'POST',
    url: `/api/codex-providers/${providerId}/v1/responses`,
    headers: { authorization: `Bearer ${deriveAgentSecret(`codex-responses-bridge:${providerId}`)}` },
    payload: { model: 'grok-4.7', stream: true, input: 'ping', tools: [{ type: 'custom', name: 'exec' }] },
  });
  expect(response.statusCode).toBe(200);
  expect(response.body).toContain('"type":"custom_tool_call"');
  expect(response.body).toContain('"input":"ls"');
  expect(response.body).not.toContain('function_call_arguments');
});

it('uses the native Codex config host and env key for the official xAI bridge', async () => {
  const database = createTestDatabase();
  const home = join(database.dir, 'codex-home');
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'config.toml'), [
    'model_provider = "xai"',
    '[model_providers.xai]',
    'base_url = "https://api.x.ai/v1/responses"',
    'env_key = "XAI_NATIVE_FIXTURE_KEY"',
    'wire_api = "responses"',
    '',
  ].join('\n'));
  vi.stubEnv('CODEX_HOME', home);
  vi.stubEnv('XAI_NATIVE_FIXTURE_KEY', 'native-upstream-fixture');
  onTestFinished(() => vi.unstubAllEnvs());
  const app = Fastify();
  onTestFinished(async () => {
    await app.close();
    database.cleanup();
  });
  app.addHook('onRequest', authHook);
  await app.register(codexProviderProxyRoutes, { prefix: '/api' });
  await app.ready();
  const fetchMock = vi.fn<typeof fetch>(async () => Response.json({ output: [] }));
  vi.stubGlobal('fetch', fetchMock);
  const response = await app.inject({
    method: 'POST',
    url: '/api/codex-providers/native/v1/responses',
    headers: { authorization: `Bearer ${deriveAgentSecret('codex-responses-bridge:native')}` },
    payload: { model: 'grok-4.7', input: 'ping', tools: [{ type: 'custom', name: 'exec' }] },
  });
  expect(response.statusCode).toBe(200);
  expect(fetchMock).toHaveBeenCalledWith('https://api.x.ai/v1/responses', expect.objectContaining({
    headers: expect.objectContaining({ authorization: 'Bearer native-upstream-fixture' }),
  }));
});

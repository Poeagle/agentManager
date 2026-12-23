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
  return { app, url, apiKey, fetchMock, post };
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
  const { fetchMock, post } = await setupBridge();
  fetchMock
    .mockResolvedValueOnce(Response.json({ error: { message: 'unknown field stream_options.include_usage' } }, { status: 400 }))
    .mockResolvedValueOnce(new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n', { headers: { 'content-type': 'text/event-stream' } }));
  const stream = await post('hello', true);
  expect(stream.statusCode).toBe(200);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).stream_options).toBeUndefined();
  expect(stream.body).toContain('event: response.completed');
  expect(stream.body).not.toContain('"usage"');
});

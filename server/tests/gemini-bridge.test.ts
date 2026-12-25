import Fastify from 'fastify';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { authHook } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { config } from '../src/config.js';
import { deriveAgentSecret, sealAgentSecret, updateAgentManagement } from '../src/services/agents/management-store.js';
import { codexProviderProxyRoutes } from '../src/routes/codex-provider-proxy.js';
import { protocolProxyRoutes } from '../src/routes/protocol-proxy.js';
import { detectProviderProtocol } from '../src/services/agents/codex/provider-probe.js';
import { codexEngineBaseUrl } from '../src/services/agents/codex/xai-responses.js';
import {
  forwardGeminiStream,
  geminiGenerateUrl,
  geminiHeaders,
  geminiResultToResponse,
  responsesRequestToGemini,
} from '../src/services/agents/codex/gemini-bridge.js';
import { claudeProviderEnvironment, claudeRuntimeProvider } from '../src/services/agents/claude/providers.js';
import { createTestDatabase } from './helpers/database.js';

afterEach(() => vi.unstubAllGlobals());

it('builds Gemini URLs and keeps the official key out of the Authorization header', () => {
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta';
  expect(geminiGenerateUrl(endpoint, 'models/gemini-2.5-flash', false))
    .toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent');
  expect(geminiGenerateUrl(`${endpoint}/models`, 'gemini-2.5-flash', true))
    .toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse');
  expect(geminiHeaders(endpoint, 'google-key', 'application/json')).toEqual({
    accept: 'application/json', 'content-type': 'application/json', 'x-goog-api-key': 'google-key',
  });
  expect(geminiHeaders('https://gateway.example/v1beta', 'gateway-key', 'application/json').authorization)
    .toBe('Bearer gateway-key');
  expect(codexEngineBaseUrl('gemini', { protocol: 'gemini', baseUrl: endpoint }, 3210))
    .toBe('http://127.0.0.1:3210/api/codex-providers/gemini/v1');
});

it('maps Responses conversation, tools and images onto generateContent', () => {
  expect(responsesRequestToGemini({
    model: 'gemini-2.5-flash',
    instructions: 'Be concise',
    input: [
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'Use tools' }] },
      { type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'look here' },
        { type: 'input_image', image_url: 'data:image/png;base64,aaaa' },
      ] },
      { type: 'reasoning', content: null },
      { type: 'function_call', call_id: 'call-1', name: 'lookup', arguments: '{"q":"weather"}' },
      { type: 'function_call_output', call_id: 'call-1', output: 'sunny' },
      { type: 'additional_tools', tools: [{ type: 'custom', name: 'shell', description: 'Run a command' }] },
    ],
    tools: [{ type: 'function', name: 'lookup', description: 'Find', parameters: { type: 'object', properties: { q: { type: 'string' } } } }],
    tool_choice: { type: 'function', name: 'lookup' },
    max_output_tokens: 32,
    temperature: 0.2,
    text: { format: { type: 'json_object' } },
  })).toEqual({
    systemInstruction: { parts: [{ text: 'Be concise\n\nUse tools' }] },
    contents: [
      { role: 'user', parts: [{ text: 'look here' }, { inlineData: { mimeType: 'image/png', data: 'aaaa' } }] },
      { role: 'model', parts: [{ functionCall: { name: 'lookup', args: { q: 'weather' }, id: 'call-1' } }] },
      { role: 'user', parts: [{ functionResponse: { name: 'lookup', response: { result: 'sunny' }, id: 'call-1' } }] },
    ],
    tools: [{ functionDeclarations: [
      { name: 'lookup', description: 'Find', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
      { name: 'shell', description: 'Run a command\nPass the entire tool payload as the input string.', parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] } },
    ] }],
    toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['lookup'] } },
    generationConfig: { maxOutputTokens: 32, temperature: 0.2, responseMimeType: 'application/json' },
  });
  expect(() => responsesRequestToGemini({
    model: 'gemini-2.5-flash',
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'https://example.invalid/a.png' }] }],
  })).toThrow('data URL');
  expect(() => responsesRequestToGemini({
    model: 'gemini-2.5-flash',
    input: [{ type: 'function_call_output', call_id: 'missing', output: 'x' }],
  })).toThrow('函数名');
});

it('maps Gemini candidates, tool calls and usage without inventing a receipt', () => {
  expect(geminiResultToResponse({
    responseId: 'abc',
    modelVersion: 'gemini-2.5-flash',
    candidates: [{
      finishReason: 'STOP',
      content: { role: 'model', parts: [
        { thought: true, text: 'hidden' },
        { text: 'ready' },
        { functionCall: { name: 'lookup', id: 'call-1', args: { q: 'weather' } } },
      ] },
    }],
    usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4, totalTokenCount: 20, cachedContentTokenCount: 3, thoughtsTokenCount: 5 },
  }, 'gemini-2.5-flash')).toMatchObject({
    id: 'resp_abc', object: 'response', status: 'completed', model: 'gemini-2.5-flash', output_text: 'ready',
    output: [
      { type: 'message', content: [{ type: 'output_text', text: 'ready' }] },
      { type: 'function_call', call_id: 'call-1', name: 'lookup', arguments: '{"q":"weather"}' },
    ],
    usage: { input_tokens: 11, output_tokens: 4, total_tokens: 20, input_tokens_details: { cached_tokens: 3 }, output_tokens_details: { reasoning_tokens: 5 } },
  });
  expect(geminiResultToResponse({
    candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: 'partial' }] } }],
  }, 'gemini-2.5-flash')).toMatchObject({ status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output_text: 'partial' });
  expect(geminiResultToResponse({ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'plain' }] } }] }, 'gemini-2.5-flash').usage).toBeUndefined();
  expect(() => geminiResultToResponse({ candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }] }, 'gemini-2.5-flash')).toThrow('SAFETY');
});

it('streams incremental Gemini text and a function call as Responses events', async () => {
  const chunks = [
    { candidates: [{ content: { role: 'model', parts: [{ text: 'Hel' }] } }] },
    { candidates: [{ content: { role: 'model', parts: [{ text: 'lo' }, { functionCall: { name: 'lookup', args: { q: 1 } } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 } },
  ];
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
      controller.close();
    },
  });
  const written: string[] = [];
  const reply = { raw: { write: (value: string) => written.push(value), end: (value?: string) => { if (value) written.push(value); } } };
  await forwardGeminiStream(new Response(body), reply, new AbortController().signal, 'gemini-2.5-flash');
  const events = written.join('');
  expect(events).toContain('"delta":"Hel"');
  expect(events).toContain('"delta":"lo"');
  expect(events).toContain('"name":"lookup"');
  expect(events).toContain('"arguments":"{\\"q\\":1}"');
  expect(events).toContain('"type":"response.completed"');
  expect(events).toContain('"input_tokens":2');
  expect(events).toContain('data: [DONE]');
  expect(events).not.toContain('hidden');
});

it('detects an official Gemini host from its model list and one generateContent probe', async () => {
  const fetchMock = vi.fn(async (url: string) => {
    if (String(url).endsWith('/models')) {
      return Response.json({ models: [
        { name: 'models/gemini-embedding', displayName: 'Embed', supportedGenerationMethods: ['embedContent'] },
        { name: 'models/gemini-2.5-flash', displayName: 'Flash', supportedGenerationMethods: ['generateContent'] },
      ] });
    }
    return Response.json({ candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] });
  });
  vi.stubGlobal('fetch', fetchMock);
  const result = await detectProviderProtocol('https://generativelanguage.googleapis.com/v1beta', 'google-key');
  expect(result.protocol).toBe('gemini');
  expect(result.models.map(model => model.model)).toEqual(['gemini-2.5-flash']);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    'https://generativelanguage.googleapis.com/v1beta/models',
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
  ]);
  expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ 'x-goog-api-key': 'google-key' });
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).generationConfig.maxOutputTokens).toBe(8);
});

it('retries a Gemini probe once when maxOutputTokens is below the stated floor', async () => {
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (String(url).endsWith('/models')) return Response.json({ models: [{ name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] }] });
    const body = JSON.parse(String(options?.body)) as { generationConfig: { maxOutputTokens: number } };
    if (body.generationConfig.maxOutputTokens === 8) {
      return Response.json({ error: { status: 'INVALID_ARGUMENT', message: 'maxOutputTokens must be at least 16' } }, { status: 400 });
    }
    return Response.json({ candidates: [{ content: { parts: [{ text: 'OK' }] }, finishReason: 'STOP' }] });
  });
  vi.stubGlobal('fetch', fetchMock);
  const result = await detectProviderProtocol('https://gateway.example/gemini', 'gateway-key');
  expect(result.protocol).toBe('gemini');
  expect(fetchMock.mock.calls.map(([, options]) => options?.body ? JSON.parse(String(options.body)).generationConfig.maxOutputTokens : null)).toEqual([null, null, 8, 16]);
});

it('bridges Codex Responses and shared Claude Messages through one Gemini upstream', async () => {
  const localFetch = globalThis.fetch;
  const database = createTestDatabase();
  const app = Fastify();
  const providerId = 'gemini';
  const endpoint = 'https://generativelanguage.googleapis.com/v1beta';
  onTestFinished(async () => { await app.close(); database.cleanup(); });
  updateAgentManagement('codex', current => ({ ...current, providers: [{
    id: providerId, name: 'Gemini', kind: 'responses', enabled: true,
    fields: { baseUrl: endpoint, protocol: 'gemini', models: ['gemini-2.5-flash'] },
  }] }));
  getDb().prepare('INSERT INTO settings (key,value) VALUES (?,?)').run(
    `agent_management_codex_provider_secret:${providerId}`,
    sealAgentSecret('google-key', `codex-provider:${providerId}`),
  );
  app.addHook('onRequest', authHook);
  await app.register(codexProviderProxyRoutes, { prefix: '/api' });
  await app.register(protocolProxyRoutes, { prefix: '/api' });
  await app.ready();
  const fetchMock = vi.fn<typeof fetch>(async () => Response.json({
    responseId: 'upstream',
    candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'bridge works' }] } }],
    usageMetadata: { promptTokenCount: 6, candidatesTokenCount: 2, totalTokenCount: 8 },
  }));
  vi.stubGlobal('fetch', fetchMock);
  const denied = await app.inject({ method: 'POST', url: `/api/codex-providers/${providerId}/v1/responses`, payload: { model: 'gemini-2.5-flash', input: 'hello' } });
  expect(denied.statusCode).toBe(401);
  const bridged = await app.inject({
    method: 'POST', url: `/api/codex-providers/${providerId}/v1/responses`,
    headers: { authorization: `Bearer ${deriveAgentSecret(`codex-responses-bridge:${providerId}`)}` },
    payload: { model: 'gemini-2.5-flash', instructions: 'Be concise', input: 'hello' },
  });
  expect(bridged.statusCode).toBe(200);
  expect(bridged.json()).toMatchObject({ object: 'response', output_text: 'bridge works', usage: { input_tokens: 6, output_tokens: 2 } });
  expect(fetchMock).toHaveBeenCalledWith(
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent',
    expect.objectContaining({ headers: expect.objectContaining({ 'x-goog-api-key': 'google-key' }) }),
  );
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).systemInstruction.parts[0].text).toBe('Be concise');

  const origin = await app.listen({ host: '127.0.0.1', port: 0 });
  const port = config.port;
  onTestFinished(() => { config.port = port; });
  config.port = Number(new URL(origin).port);
  const model = 'gemini-2.5-flash';
  const provider = claudeRuntimeProvider({ agent_environment_id: `claude-provider:_codex_${providerId}` });
  const env = (await claudeProviderEnvironment(provider, model))!;
  const url = `${env.ANTHROPIC_BASE_URL}/v1/messages`;
  expect(new URL(url).origin).toBe(origin);
  fetchMock.mockImplementation(async (input, init) => {
    if (new URL(String(input)).origin === origin) return localFetch(input, init);
    return Response.json({
      responseId: 'shared',
      candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'from claude' }, { functionCall: { name: 'lookup', id: 'call-9', args: { q: 'x' } } }] } }],
      usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3, totalTokenCount: 7 },
    });
  });
  const response = await localFetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': env.ANTHROPIC_API_KEY },
    body: JSON.stringify({
      model, max_tokens: 40,
      system: 'Platform',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'find it' }] }],
      tools: [{ name: 'lookup', description: 'Find', input_schema: { type: 'object', properties: { q: { type: 'string' } } } }],
    }),
  });
  const raw = await response.text();
  expect(response.status, raw).toBe(200);
  const payload = JSON.parse(raw) as { content: Array<Record<string, unknown>>; usage: Record<string, number> };
  expect(payload.content).toEqual([
    { type: 'text', text: 'from claude' },
    { type: 'tool_use', id: 'call-9', name: 'lookup', input: { q: 'x' } },
  ]);
  expect(payload.usage).toMatchObject({ input_tokens: 4, output_tokens: 3 });
  const geminiCalls = fetchMock.mock.calls.filter(([input]) => String(input).includes(':generateContent'));
  const geminiBody = JSON.parse(String(geminiCalls.at(-1)?.[1]?.body));
  expect(geminiBody.contents[0].parts[0].text).toBe('find it');
  expect(geminiBody.tools[0].functionDeclarations[0].name).toBe('lookup');
  expect(geminiBody.generationConfig.maxOutputTokens).toBe(40);
});

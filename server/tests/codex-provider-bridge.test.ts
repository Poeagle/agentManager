import { afterEach, expect, it, vi } from 'vitest';
import { detectProviderProtocol, probeProviderModels, providerApiUrl } from '../src/services/agents/provider-probe.js';
import {
  chatCompletionToResponse,
  chatUsageToResponsesUsage,
  forwardStream,
  responsesRequestToChat,
} from '../src/services/agents/codex/responses-chat-bridge.js';

afterEach(() => vi.unstubAllGlobals());

it('normalizes provider URLs and falls back when Responses cannot generate', async () => {
  expect(providerApiUrl('https://gateway.example/v1/chat/completions', 'models'))
    .toBe('https://gateway.example/v1/models');
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'deepseek-v4.1-flash' }] }))
    .mockResolvedValueOnce(Response.json({ error: { message: 'upstream unavailable' } }, { status: 502 }))
    .mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'OK' } }] }));
  vi.stubGlobal('fetch', fetchMock);

  const result = await detectProviderProtocol('https://gateway.example/v1', 'fixture-key');

  expect(result.protocol).toBe('chat_completions');
  expect(result.models.map(model => model.model)).toEqual(['deepseek-v4.1-flash']);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    'https://gateway.example/v1/models',
    'https://gateway.example/v1/responses',
    'https://gateway.example/v1/chat/completions',
  ]);
  expect(fetchMock.mock.calls.slice(1).map(([, options]) => options?.method)).toEqual(['POST', 'POST']);
  expect(fetchMock.mock.calls.slice(1).map(([, options]) => JSON.parse(String(options?.body)))).toEqual([
    { model: 'deepseek-v4.1-flash', input: 'Reply with OK.', max_output_tokens: 8, stream: false },
    { model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 8, stream: false },
  ]);
});

it('reports a bounded upstream authentication code when model discovery is rejected', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    error: { code: 'qq_bind_required', message: 'private upstream details' },
  }, { status: 403 })));

  await expect(probeProviderModels('https://gateway.example/v1', 'fixture-key'))
    .rejects.toThrow('模型探测失败 (403: qq_bind_required)');
});

it('reports a denied generation probe without claiming that the API key is invalid', async () => {
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ data: [{ id: 'model-a' }] }))
    .mockResolvedValueOnce(new Response('not found', { status: 404 }))
    .mockResolvedValueOnce(Response.json({
      error: { code: 'qq_bind_required', message: 'private upstream details' },
    }, { status: 403 }));
  vi.stubGlobal('fetch', fetchMock);

  await expect(detectProviderProtocol('https://gateway.example/v1', 'fixture-key'))
    .rejects.toThrow('模型请求被上游拒绝 (403: qq_bind_required)');
});

it('probes xindu Responses successfully when a small output limit returns an opaque 400', async () => {
  const model = 'gpt-6.3-astra';
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [{ id: model }] });
    const body = JSON.parse(String(options?.body));
    return url === 'https://xindu.xyz/v1/responses' && body.max_output_tokens === 16
      ? Response.json({ output_text: 'OK' })
      : new Response(null, { status: 400 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const result = await detectProviderProtocol('https://xindu.xyz/v1/', 'fixture', 'responses', model);
  expect(result.protocol).toBe('responses');
  expect(result.models[0].model).toBe(model);
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it('retries Responses once when the provider rejects an output token floor of 8', async () => {
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'gpt-6.3-astra' }] });
    const body = JSON.parse(String(options?.body)) as { max_output_tokens?: number };
    if (body.max_output_tokens === 8) {
      return Response.json({
        error: {
          code: 'integer_below_min_value',
          message: "Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 16, but got 8 instead.",
          param: 'max_output_tokens',
          type: 'invalid_request_error',
        },
      }, { status: 400 });
    }
    if (body.max_output_tokens === 16) return Response.json({ output_text: 'OK' });
    return Response.json({ error: { message: 'unexpected probe' } }, { status: 500 });
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await detectProviderProtocol('https://gateway.example/v1', 'fixture-key');

  expect(result.protocol).toBe('responses');
  expect(result.models.map(model => model.model)).toEqual(['gpt-6.3-astra']);
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    'https://gateway.example/v1/models',
    'https://gateway.example/v1/responses',
    'https://gateway.example/v1/responses',
  ]);
  expect(fetchMock.mock.calls.slice(1).map(([, options]) => JSON.parse(String(options?.body)).max_output_tokens)).toEqual([8, 16]);
});

it('retries Chat Completions at the stated token floor when Responses is unavailable', async () => {
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'chat-model' }] });
    if (String(url).endsWith('/responses')) return new Response('not found', { status: 404 });
    const body = JSON.parse(String(options?.body)) as { max_tokens?: number };
    if (body.max_tokens === 8) {
      return Response.json({
        error: { code: 'integer_below_min_value', message: 'max_tokens 不能小于 32', param: 'max_tokens' },
      }, { status: 422 });
    }
    if (body.max_tokens === 32) return Response.json({ choices: [{ message: { content: 'OK' } }] });
    return Response.json({ error: { message: 'unexpected probe' } }, { status: 500 });
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await detectProviderProtocol('https://gateway.example/v1', 'fixture-key');

  expect(result.protocol).toBe('chat_completions');
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    'https://gateway.example/v1/models',
    'https://gateway.example/v1/responses',
    'https://gateway.example/v1/chat/completions',
    'https://gateway.example/v1/chat/completions',
  ]);
  expect(fetchMock.mock.calls.slice(2).map(([, options]) => JSON.parse(String(options?.body)).max_tokens)).toEqual([8, 32]);
});

it('does not enlarge a probe for an unrelated minimum or a floor above 64', async () => {
  const privateMessage = '本站当前仅开放 Responses，密钥 sk-secret 不应出现';
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'gpt-6.3-astra' }] });
    const body = JSON.parse(String(options?.body)) as { max_output_tokens?: number; max_tokens?: number };
    if (String(url).endsWith('/responses')) {
      expect(body.max_output_tokens).toBe(8);
      return Response.json({
        error: {
          code: 'integer_below_min_value',
          message: "Invalid 'max_output_tokens': integer below minimum value. Expected a value >= 128, but got 8 instead.",
          param: 'max_output_tokens',
        },
      }, { status: 400 });
    }
    expect(body.max_tokens).toBe(8);
    return Response.json({
      error: { code: 'invalid_request_error', message: privateMessage },
    }, { status: 400 });
  });
  vi.stubGlobal('fetch', fetchMock);

  await expect(detectProviderProtocol('https://gateway.example/v1', 'fixture-key')).rejects.toThrow(
    '模型 gpt-6.3-astra 已列出，但 Responses 与 Chat Completions 均无法完成最小生成请求（Responses 400: integer_below_min_value，输出下限 128 超过探测上限 64，Chat Completions 400: invalid_request_error）',
  );
  expect(String(await detectProviderProtocol('https://gateway.example/v1', 'fixture-key').catch(error => error))).not.toContain('sk-secret');
  expect(fetchMock.mock.calls.filter(([url]) => String(url).endsWith('/responses')).map(([, options]) => JSON.parse(String(options?.body)).max_output_tokens)).toEqual([8, 8]);
});

it('ignores a non-token minimum and keeps the original 8-token Responses probe', async () => {
  const fetchMock = vi.fn(async (url: string, options?: RequestInit) => {
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'model-a' }] });
    if (String(url).endsWith('/responses')) {
      return Response.json({
        error: { code: 'integer_below_min_value', message: 'Expected a value >= 16, but got 0 instead.', param: 'temperature' },
      }, { status: 400 });
    }
    return Response.json({ choices: [{ message: { content: 'OK' } }] });
  });
  vi.stubGlobal('fetch', fetchMock);

  const result = await detectProviderProtocol('https://gateway.example/v1', 'fixture-key');

  expect(result.protocol).toBe('chat_completions');
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
    'https://gateway.example/v1/models',
    'https://gateway.example/v1/responses',
    'https://gateway.example/v1/chat/completions',
  ]);
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body)).max_output_tokens).toBe(8);
});

it('lowers Responses instructions, messages, tools and generation settings to Chat Completions', () => {
  expect(responsesRequestToChat({
    model: 'deepseek-v4.1-flash',
    instructions: 'Be concise',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] },
      { type: 'additional_tools', tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }] },
    ],
    tools: [],
    tool_choice: { type: 'function', name: 'lookup' },
    max_output_tokens: 300,
    reasoning: { effort: 'high' },
    text: { format: { type: 'json_object' } },
  })).toEqual({
    model: 'deepseek-v4.1-flash',
    messages: [
      { role: 'system', content: 'Be concise' },
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    ],
    tools: [{ type: 'function', function: { name: 'lookup', description: undefined, parameters: { type: 'object' } } }],
    tool_choice: { type: 'function', function: { name: 'lookup' } },
    max_completion_tokens: 300,
    reasoning_effort: 'high',
    response_format: { type: 'json_object' },
  });
});

it('round-trips three parallel calls, out-of-order results and a separate next round', () => {
  const calls = ['a', 'b', 'c'].map(id => ({
    id, type: 'function', function: { name: 'lookup', arguments: JSON.stringify({ id }) },
  }));
  const { output } = chatCompletionToResponse({ id: 'batch', choices: [{ message: { tool_calls: calls } }] });
  const { messages } = responsesRequestToChat({ input: [
    ...output,
    ...['b', 'c', 'a'].map(id => ({ type: 'function_call_output', call_id: id, output: `result-${id}` })),
    { type: 'function_call', call_id: 'd', name: 'finish', arguments: {} },
    { type: 'function_call_output', call_id: 'd', output: 'done' },
  ] });
  expect(messages).toEqual([
    { role: 'assistant', content: null, tool_calls: calls },
    { role: 'tool', tool_call_id: 'b', content: 'result-b' },
    { role: 'tool', tool_call_id: 'c', content: 'result-c' },
    { role: 'tool', tool_call_id: 'a', content: 'result-a' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'd', type: 'function', function: { name: 'finish', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'd', content: 'done' },
  ]);
});

it('maps non-stream responses and preserves usage and tool calls', () => {
  expect(chatCompletionToResponse({
    id: 'chat-1', model: 'model-1', created: 42,
    choices: [{ message: { content: 'done', tool_calls: [{ id: 'call-1', function: { name: 'lookup', arguments: '{"q":"x"}' } }] } }],
    usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, prompt_tokens_details: { cached_tokens: 2 }, completion_tokens_details: { reasoning_tokens: 1 } },
  })).toMatchObject({
    id: 'resp_chat-1', status: 'completed', created_at: 42,
    output_text: 'done',
    output: [
      { type: 'message', content: [{ type: 'output_text', text: 'done' }] },
      { type: 'function_call', call_id: 'call-1', name: 'lookup', arguments: '{"q":"x"}' },
    ],
    usage: {
      input_tokens: 7, output_tokens: 3, total_tokens: 10,
      input_tokens_details: { cached_tokens: 2 },
      output_tokens_details: { reasoning_tokens: 1 },
    },
  });
});

it('asks a streaming Chat Completions request for a usage receipt', () => {
  expect(responsesRequestToChat({ model: 'grok-4.7', input: 'ok', stream: true })).toMatchObject({
    stream: true,
    stream_options: { include_usage: true },
  });
  expect(responsesRequestToChat({ model: 'grok-4.7', input: 'ok', stream: true }, false).stream_options).toBeUndefined();
});

it('keeps a trailing stream usage frame on response.completed', async () => {
  const frames = [
    { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
    { choices: [], usage: {
      prompt_tokens: 1252, completion_tokens: 8, total_tokens: 1297,
      prompt_tokens_details: { cached_tokens: 1152, cache_write_tokens: 4 },
      completion_tokens_details: { reasoning_tokens: 37 },
    } },
  ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
  const encoder = new TextEncoder();
  const upstream = new Response(new ReadableStream({ start(controller) { controller.enqueue(encoder.encode(frames)); controller.close(); } }));
  const writes: string[] = [];
  const reply = { raw: { write: (value: string) => writes.push(value), end: (value?: string) => { if (value) writes.push(value); } } };
  await forwardStream(upstream, reply, new AbortController().signal);
  const completed = writes.join('').split('\n\n').find(event => event.startsWith('event: response.completed\n'))!;
  expect(JSON.parse(completed.split('data: ')[1]).response.usage).toEqual(chatUsageToResponsesUsage({
    prompt_tokens: 1252, completion_tokens: 8, total_tokens: 1297,
    prompt_tokens_details: { cached_tokens: 1152, cache_write_tokens: 4 },
    completion_tokens_details: { reasoning_tokens: 37 },
  }));
});

it('keeps Codex response.completed parseable when the chat receipt omits cached_tokens', async () => {
  const frames = [
    { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] },
    { choices: [], usage: { prompt_tokens: 20, completion_tokens: 3, total_tokens: 23 } },
  ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
  const encoder = new TextEncoder();
  const upstream = new Response(new ReadableStream({ start(controller) { controller.enqueue(encoder.encode(frames)); controller.close(); } }));
  const writes: string[] = [];
  const reply = { raw: { write: (value: string) => writes.push(value), end: (value?: string) => { if (value) writes.push(value); } } };
  await forwardStream(upstream, reply, new AbortController().signal);
  const completed = writes.join('').split('\n\n').find(event => event.startsWith('event: response.completed\n'))!;
  expect(JSON.parse(completed.split('data: ')[1]).response.usage.input_tokens_details).toEqual({ cached_tokens: 0 });
});

it('emits tool item creation before argument deltas and completes once', async () => {
  const frames = [
    { id: 'chat-1', model: 'model-1', choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'lookup', arguments: '{"q":' } }] } }] },
    { id: 'chat-1', model: 'model-1', choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] }, finish_reason: 'tool_calls' }] },
  ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n';
  const encoder = new TextEncoder();
  const upstream = new Response(new ReadableStream({ start(controller) { controller.enqueue(encoder.encode(frames)); controller.close(); } }));
  const writes: string[] = [];
  const reply = { raw: { write: (value: string) => writes.push(value), end: (value?: string) => { if (value) writes.push(value); } } };

  await forwardStream(upstream, reply, new AbortController().signal);

  const body = writes.join('');
  expect(body.indexOf('response.output_item.added')).toBeLessThan(body.indexOf('response.function_call_arguments.delta'));
  expect(body.match(/event: response.completed/g)).toHaveLength(1);
  expect(body).toContain('"arguments":"{\\"q\\":\\"x\\"}"');
});

it('discovers declared gateway protocols without consuming inference quota',async()=>{
  const request=vi.fn().mockImplementation(async()=>Response.json({data:[
    {id:'gateway-model',owned_by:'gateway',protocol:'chat/completions'},
  ]}));
  vi.stubGlobal('fetch',request);
  const result=await detectProviderProtocol('http://192.168.12.10:8080/api/v1','fixture-only');
  expect(result.protocol).toBe('chat_completions');
  expect(request).toHaveBeenCalledTimes(1);
});

it.each(['responses','chat_completions'] as const)('never switches a forced %s probe to another generation route',async protocol=>{
  const request=vi.fn().mockResolvedValueOnce(Response.json({data:[{id:'example'}]}))
    .mockResolvedValueOnce(Response.json({error:{message:'unavailable'}},{status:404}));
  vi.stubGlobal('fetch', request);
  await expect(detectProviderProtocol('https://gateway.example/v1','fixture-only',protocol)).rejects.toThrow('模型请求被上游拒绝');
  expect(request.mock.calls.map(([url])=>url)).toEqual(['https://gateway.example/v1/models',
    'https://gateway.example/v1/'+(protocol==='responses'?'responses':'chat/completions')]);
});

it.each([401,402,403,429])('stops probing other routes and models on HTTP %i',async status=>{
  const request=vi.fn().mockResolvedValueOnce(Response.json({data:[{id:'one'},{id:'two'},{id:'fixture-only'}]}))
    .mockResolvedValueOnce(Response.json({error:{code:'fixture-only',message:'private'}},{status}));
  vi.stubGlobal('fetch',request);
  await expect(detectProviderProtocol('https://gateway.example/v1','fixture-only')).rejects.toMatchObject({
    hint:expect.stringContaining('Responses '+status),modelIds:['one','two'],
  });
  expect(request).toHaveBeenCalledTimes(2);
});

it('avoids non-chat entries and honors a forced protocol across model fallback',async()=>{
  const request=vi.fn().mockResolvedValueOnce(Response.json({data:[{id:'text-embedding-3'},{id:'a'},{id:'a'},{id:'b'}]}))
    .mockResolvedValueOnce(new Response(null,{status:404})).mockResolvedValueOnce(Response.json({choices:[]}));
  vi.stubGlobal('fetch',request);
  const result=await detectProviderProtocol('https://gateway.example/v1','fixture-only','chat_completions');
  expect(result.models[0].model).toBe('b');
  expect(request.mock.calls.slice(1).map(([url,init])=>[url,JSON.parse(init.body).model])).toEqual([
    ['https://gateway.example/v1/chat/completions','a'],['https://gateway.example/v1/chat/completions','b'],
  ]);
});

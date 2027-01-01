import {isXaiResponsesHost} from '../src/services/agents/responses-endpoint.js';
import { expect, it } from 'vitest';
import {
  adaptXaiResponsesBody,
  codexEngineBaseUrl,
  codexXaiBridgeLaunchArgs,
  createXaiRewriteState,
  restoreXaiResponsesPayload,
  rewriteXaiEvent,
} from '../src/services/agents/codex/xai-responses.js';

const codexTools = [
  { type: 'web_search' },
  { type: 'function', name: 'list_dir', parameters: { type: 'object' } },
  { type: 'shell' },
  { type: 'tool_search' },
  { type: 'function', name: 'read_file', parameters: { type: 'object' } },
  { type: 'custom', name: 'exec', description: 'Run a command', format: { type: 'text' } },
];

it('recognizes the xAI Responses hosts and routes those engines through the local bridge', () => {
  expect(isXaiResponsesHost('https://api.x.ai/v1')).toBe(true);
  expect(isXaiResponsesHost('https://cli-chat-proxy.grok.com/v1')).toBe(true);
  expect(isXaiResponsesHost('https://gateway.example/v1')).toBe(false);
  expect(codexEngineBaseUrl('grok', { protocol: 'responses', baseUrl: 'https://api.x.ai/v1' }, 3210))
    .toBe('http://127.0.0.1:3210/api/codex-providers/grok/v1');
  expect(codexEngineBaseUrl('other', { protocol: 'responses', baseUrl: 'https://gateway.example/v1' }, 3210))
    .toBe('https://gateway.example/v1');
});

it('turns Codex custom tools into xAI function tools and restores the call', () => {
  const state = createXaiRewriteState();
  const adapted = adaptXaiResponsesBody({
    model: 'grok-4.7',
    tools: codexTools,
    input: [
      { type: 'custom_tool_call', name: 'exec', call_id: 'call-old', input: 'pwd' },
      { type: 'custom_tool_call_output', call_id: 'call-old', output: '/tmp' },
    ],
  }, state);
  expect(adapted.tools.map((tool: { type: string }) => tool.type)).toEqual([
    'web_search', 'function', 'shell', 'tool_search', 'function', 'function',
  ]);
  expect(adapted.tools[5]).toMatchObject({
    type: 'function',
    name: 'exec',
    parameters: { required: ['input'] },
  });
  expect(adapted.tools[5].format).toBeUndefined();
  expect(JSON.parse(adapted.input[0].arguments)).toEqual({ input: 'pwd' });
  expect(adapted.input[1].type).toBe('function_call_output');

  const restored = restoreXaiResponsesPayload({
    output: [{ type: 'function_call', name: 'exec', call_id: 'call-new', arguments: JSON.stringify({ input: 'ls' }) }],
  }, state);
  expect(restored.output[0]).toMatchObject({ type: 'custom_tool_call', name: 'exec', input: 'ls' });
  expect(restored.output[0].arguments).toBeUndefined();
});

it('keeps streamed custom calls on the output items Codex parses', () => {
  const state = createXaiRewriteState();
  adaptXaiResponsesBody({ tools: [{ type: 'custom', name: 'exec' }] }, state);
  const added = rewriteXaiEvent({
    type: 'response.output_item.added',
    item: { id: 'fc_1', type: 'function_call', name: 'exec', call_id: 'call-1', arguments: '' },
  }, state);
  expect(added[0].item).toMatchObject({ type: 'custom_tool_call', call_id: 'call-1', input: '' });
  expect(rewriteXaiEvent({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"input":' }, state)).toEqual([]);
  expect(rewriteXaiEvent({
    type: 'response.function_call_arguments.done',
    item_id: 'fc_1',
    arguments: JSON.stringify({ input: 'ls' }),
  }, state)).toEqual([]);
  const done = rewriteXaiEvent({
    type: 'response.output_item.done',
    item: { id: 'fc_1', type: 'function_call', name: 'exec', call_id: 'call-1', arguments: '' },
  }, state);
  expect(done[0].item).toMatchObject({ type: 'custom_tool_call', input: 'ls' });
  expect(done[0].item.arguments).toBeUndefined();
});

it('points a native xAI engine at the local bridge without changing its stored host', () => {
  expect(codexXaiBridgeLaunchArgs('xai', 'native', 3210)).toEqual([
    '-c', 'model_providers.xai.base_url="http://127.0.0.1:3210/api/codex-providers/native/v1"',
    '-c', 'model_providers.xai.env_key="AGENTMANAGER_PROVIDER_API_KEY"',
    '-c', 'model_providers.xai.wire_api="responses"',
    '-c', 'model_providers.xai.requires_openai_auth=false',
    '-c', 'model_providers.xai.supports_websockets=false',
  ]);
});

it('bridges client tool discovery and exposes discovered functions on subsequent requests', () => {
  const state = createXaiRewriteState();
  const parameters = { type: 'object', properties: { query: { type: 'string' } } };
  const search = { type: 'tool_search', execution: 'client', description: 'Find tools', parameters };
  const first = adaptXaiResponsesBody({ tools: [search], tool_choice: { type: 'tool_search' } }, state);
  expect(first.tools).toEqual([{ type: 'function', name: 'tool_search', description: 'Find tools', parameters }]);
  expect(first.tool_choice).toEqual({ type: 'function', name: 'tool_search' });
  const call = { type: 'function_call', id: 'fc', call_id: 'c', name: 'tool_search', arguments: '' };
  const added = rewriteXaiEvent({ type: 'response.output_item.added', item: call }, state);
  expect(added[0].item.type).toBe('tool_search_call');
  expect(rewriteXaiEvent({ type: 'response.function_call_arguments.delta', item_id: 'fc', delta: '{"query":"lookup"}' }, state)).toEqual([]);
  const done = rewriteXaiEvent({ type: 'response.output_item.done', item: call }, state)[0].item;
  expect(done).toEqual({ type: 'tool_search_call', execution: 'client', id: 'fc', call_id: 'c', arguments: { query: 'lookup' } });
  const found = { type: 'namespace', name: 'platform', tools: [{ type: 'function', name: 'lookup', defer_loading: true, parameters }] };
  const output = { type: 'tool_search_output', execution: 'client', call_id: 'c', tools: [found] };
  const next = adaptXaiResponsesBody({ tools: [search], input: [done, output, { type: 'additional_tools', tools: [found] }] });
  expect(next.input).toEqual([{ ...call, arguments: '{"query":"lookup"}' }, { type: 'function_call_output', call_id: 'c', output: '["platform__lookup"]' }]);
  expect(next.tools.slice(1)).toEqual([{ type: 'function', name: 'platform__lookup', parameters }]);
  expect(adaptXaiResponsesBody({ tools: [{ type: 'tool_search', execution: 'server' }] }).tools).toEqual([{ type: 'tool_search', execution: 'server' }]);
});

it('omits null reasoning content when replaying Codex history to xAI', () => {
  const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'fixture' };
  const history = [
    { type: 'message', role: 'user', content: 'Remember this word' },
    { ...reasoning, content: null },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] },
    { ...reasoning, id: 'rs_2', content: [{ type: 'reasoning_text', text: 'fixture' }] },
    { type: 'message', role: 'user', content: 'Which word?' },
  ];
  const request = adaptXaiResponsesBody({ input: history });
  expect(request.input).toStrictEqual([history[0], reasoning, ...history.slice(2)]);
  expect(history[1].content).toBeNull();
});

it('uses one native app-server for a shared catalog only if every model accepts Responses', () => {
  const baseUrl = 'https://gateway.example/v1';
  const fields = {
    baseUrl, upstreamId: 'shared', models: ['first','second'], protocol: 'responses',
    modelProtocols: JSON.stringify({first:['anthropic_messages','responses']}),
  };
  expect(codexEngineBaseUrl('_key_test', fields, 3210)).toBe(baseUrl);
  fields.modelProtocols = JSON.stringify({first:['anthropic_messages']});
  expect(codexEngineBaseUrl('_key_test', fields, 3210)).toContain('/api/codex-providers/');
});

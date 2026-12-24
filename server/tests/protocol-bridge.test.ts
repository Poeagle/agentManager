import { describe, expect, it } from 'vitest';
import { chatToMessages, messagesToChat, messagesToResponse, responseToMessages, toCodexStream } from '../src/services/agents/protocol-bridge.js';

describe('provider protocol conversion', () => {
  it('keeps Claude Code system text separate from user and assistant turns in both protocols', () => {
    const body = { model: 'model', system: 'Base', messages: [
      { role: 'user', content: 'hello' },
      { role: 'system', content: [{ type: 'text', text: 'First' }, { type: 'text', text: 'Second' }] },
      { role: 'assistant', content: 'ready' },
      { role: 'user', content: 'again' },
      { role: 'system', content: 'Last' },
    ] };
    const prompt = 'Base\n\nFirst\n\nSecond\n\nLast';
    expect(messagesToChat(body).messages).toEqual([
      { role: 'system', content: prompt }, body.messages[0], body.messages[2], body.messages[3],
    ]);
    expect(messagesToResponse(body).input).toEqual([
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: prompt }] },
      ...[0, 2, 3].map(index => ({ type: 'message', ...body.messages[index] })),
    ]);
    expect(messagesToChat({ messages: body.messages.slice(0, 2) }).messages).toEqual([
      { role: 'system', content: 'First\n\nSecond' }, body.messages[0],
    ]);
  });

  it('preserves Anthropic tool calls and results through Chat Completions', () => {
    const request = messagesToChat({ model: 'grok', max_tokens: 300, system: 'Be concise', tools: [{ name: 'read', input_schema: { type: 'object', properties: { path: { type: 'string' } } } }], messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'read', input: { path: '/tmp/a' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'file data' }] },
    ] });
    expect(request.messages).toEqual([
      { role: 'system', content: 'Be concise' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read', arguments: '{"path":"/tmp/a"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'file data' },
    ]);
    expect(chatToMessages({ id: 'resp_1', model: 'grok', choices: [{ finish_reason: 'tool_calls', message: { tool_calls: [{ id: 'call_2', function: { name: 'read', arguments: '{"path":"/tmp/b"}' } }] } }], usage: { prompt_tokens: 11, completion_tokens: 4 } }, 'grok')).toMatchObject({
      stop_reason: 'tool_use', usage: { input_tokens: 11, output_tokens: 4 }, content: [{ type: 'tool_use', id: 'call_2', input: { path: '/tmp/b' } }],
    });
  });

  it('keeps Responses function calls and results in the next request', () => {
    const request = messagesToResponse({ model: 'model', max_tokens: 32, messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 'call_1', name: 'run', input: { cmd: 'pwd' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_1', content: 'ok' }] },
    ] });
    expect(request.input).toEqual([
      { type: 'function_call', call_id: 'call_1', name: 'run', arguments: '{"cmd":"pwd"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    ]);
    expect(responseToMessages({ id: 'resp_2', output: [{ type: 'function_call', call_id: 'call_2', name: 'run', arguments: '{"cmd":"ls"}' }], usage: { input_tokens: 3, output_tokens: 2 } }, 'model')).toMatchObject({
      stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'call_2', input: { cmd: 'ls' } }], usage: { input_tokens: 3, output_tokens: 2 },
    });
  });

  it('rejects malformed tool argument JSON instead of fabricating empty input', () => {
    expect(() => chatToMessages({ choices: [{ message: { tool_calls: [{ id: 'c', function: { name: 'run', arguments: '{bad' } }] } }] }, 'model')).toThrow('工具参数必须是 JSON 对象');
  });

  it('ignores Claude thinking blocks while converting streamed text and tools to Responses events', async () => {
    const events = [
      { type: 'message_start', message: { id: 'msg-1', model: 'claude-model', role: 'assistant', content: [], usage: { input_tokens: 7 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'private reasoning' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'hello' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'call-1', name: 'lookup', input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"key":"x"}' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ];
    const upstream = new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
    const result = [];
    for await (const event of toCodexStream(upstream)) result.push(event);
    expect(result.map(event => event.type)).toEqual([
      'response.created', 'response.output_item.added', 'response.output_text.delta', 'response.output_item.done',
      'response.output_item.added', 'response.output_item.done', 'response.completed',
    ]);
    expect(result.at(-1)).toMatchObject({ type: 'response.completed', response: { output: [
      { type: 'message', content: [{ type: 'output_text', text: 'hello' }] },
      { type: 'function_call', call_id: 'call-1', name: 'lookup', arguments: '{"key":"x"}' },
    ], usage: { input_tokens: 7, output_tokens: 3 } } });
  });
});

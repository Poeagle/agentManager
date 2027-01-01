import { ensureMessagesCache, messagesUrl } from '../src/services/agents/model-routing.js';
import { responseUsage } from '../src/services/agents/response-usage.js';
import { describe, expect, it, vi } from 'vitest';
import { messagesRequestUsage } from '../src/services/agents/messages-usage.js';
import { messagesResult, toClaudeStream, chatToMessages, messagesToChat, messagesToResponse, responseToMessages, toCodexStream } from '../src/services/agents/protocol-bridge.js';

describe('provider protocol conversion', () => {
  it('preserves native cache breakpoints and only supplies missing ones to a verified Messages relay',()=>{
    const url=messagesUrl('https://xindu.xyz/v1');
    const body={messages:[{role:'user',content:'hello'}]};
    expect(ensureMessagesCache(messagesUrl('https://relay.invalid'),body)).toBe(false);
    expect(ensureMessagesCache(url,body)).toBe(true);
    expect(ensureMessagesCache(url,body)).toBe(false);
    const original={messages:[{role:'user',content:[{type:'text',text:'hello',cache_control:{type:'ephemeral',ttl:'1h'}}]}]};
    expect(ensureMessagesCache(url,original)).toBe(false);
    expect(original).not.toHaveProperty('cache_control');
    expect(messagesUrl('https://relay.invalid').href).toBe('https://relay.invalid/v1/messages');
    expect(messagesUrl('https://relay.invalid/v1/messages/').href).toBe('https://relay.invalid/v1/messages');
  });

  it('prices Messages cache creation separately on native JSON and converted Responses and ignores interrupted SSE',()=>{
    const receipt=vi.fn();
    const usage={input_tokens:2,output_tokens:3,cache_creation_input_tokens:101,cache_read_input_tokens:200,
      cache_creation:{ephemeral_5m_input_tokens:1,ephemeral_1h_input_tokens:100}};
    const message={type:'message',id:'msg_test',content:[],usage};
    const incomplete=responseUsage(true,receipt);
    incomplete.write(Buffer.from('data: '+JSON.stringify({type:'message_start',message})+'\n\n'));
    incomplete.end();
    expect(receipt).not.toHaveBeenCalled();
    for(const data of [message,messagesResult(message)]){
      const meter=responseUsage(false,receipt,undefined,'https://xindu.xyz/v1');
      meter.write(Buffer.from(JSON.stringify(data)));
      meter.end();
      expect(receipt).toHaveBeenLastCalledWith(expect.objectContaining({input_tokens:303,cached_input_tokens:200,
        output_tokens:3}),data.id,[1,100]);
    }
    expect(receipt).toHaveBeenCalledTimes(2);
  });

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

const inputDetails = { cached_tokens: 24000, cache_write_tokens: 125 };
const outputDetails = { reasoning_tokens: 13 };
const responsesUsage = { input_tokens: 28425, input_tokens_details: inputDetails,
  output_tokens: 643, output_tokens_details: outputDetails, total_tokens: 29068 };
const chatUsage = { prompt_tokens: 28425, prompt_tokens_details: inputDetails,
  completion_tokens: 643, completion_tokens_details: outputDetails, total_tokens: 29068 };
const messagesUsage = { input_tokens: 4300, cache_read_input_tokens: 24000, cache_creation_input_tokens: 125,
  output_tokens: 643, output_tokens_details: { thinking_tokens: 13 } };
const sse = (events: object[]) => new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n');

it('splits inclusive input and preserves reasoning inside output in both directions', () => {
  expect(responseToMessages({usage: responsesUsage}, 'model').usage).toMatchObject(messagesUsage);
  expect(chatToMessages({choices:[{message:{}}], usage: chatUsage}, 'model').usage).toMatchObject(messagesUsage);
  expect(messagesResult({content: [], usage: messagesUsage}).usage).toEqual(responsesUsage);
  expect(messagesRequestUsage(messagesUsage)).toEqual({input_tokens:28425, cached_input_tokens:24000,
    output_tokens:643, reasoning_output_tokens:13, total_tokens:29068});
});

it.each([true, false])('streams text before the final usage receipt (chat=%s)', async chat => {
  const events = chat ? [
    {choices:[{delta:{content:'ok'},finish_reason:'stop'}]}, {choices:[],usage:chatUsage},
  ] : [
    {type:'response.output_text.delta',delta:'ok'},
    {type:'response.completed',response:{usage:responsesUsage}},
  ];
  const result = [];
  for await (const event of toClaudeStream(sse(events), 'model', chat)) result.push(event);
  expect(result[2]).toMatchObject({type:'content_block_delta',delta:{text:'ok'}});
  expect(result.at(-2)).toMatchObject({type:'message_delta',usage:messagesUsage});
  expect(result.at(-1)?.type).toBe('message_stop');
});

it('preserves initial Claude counters through partial usage updates on the final frame', async () => {
  const events = [
    {type:'message_start',message:{id:'a',model:'m',usage:{...messagesUsage,output_tokens:1}}},
    {type:'message_delta',delta:{stop_reason:'end_turn'},usage:{input_tokens:null,cache_read_input_tokens:null,output_tokens:643}},
    {type:'message_stop'},
  ];
  const result = [];
  for await (const event of toCodexStream(sse(events))) result.push(event);
  expect(result.at(-1)?.response.usage).toEqual(responsesUsage);
});

it('distinguishes explicit zero, full cache hits and unknown or malformed detail after CLI zero filling', () => {
  const project = (usage:object) => messagesRequestUsage({input_tokens:0,output_tokens:0,cache_read_input_tokens:0,
    output_tokens_details:{thinking_tokens:0},...responseToMessages({usage}, 'model').usage});
  for (const cached of [0,10]) {
    expect(project({input_tokens:10,input_tokens_details:{cached_tokens:cached},output_tokens:2,output_tokens_details:{reasoning_tokens:0}}))
      .toMatchObject({input_tokens:10,cached_input_tokens:cached,reasoning_output_tokens:0,total_tokens:12});
  }
  for (const invalid of [undefined,-1,2.5,11,'1']) {
    expect(project({input_tokens:10,input_tokens_details:{cached_tokens:invalid},output_tokens:2,output_tokens_details:{reasoning_tokens:invalid}}))
      .toEqual({input_tokens:10,cached_input_tokens:null,output_tokens:2,reasoning_output_tokens:null,total_tokens:12});
  }
  expect(project({})).toBeNull();
});

it('uses native aggregate counters when Claude includes a sampling iteration', () => {
  const usage = {...messagesUsage, iterations:[{type:'message',...messagesUsage,output_tokens:1}]};
  expect(messagesRequestUsage(usage)).toMatchObject({output_tokens:643,reasoning_output_tokens:13,total_tokens:29068});
});

const firstCall = { type: 'function_call', id: 'item-1', call_id: 'call-1', name: 'read', arguments: '{"key":1}' };
const itemDone = { type: 'response.output_item.done', output_index: 1, item: firstCall };
const finalResponse = { type: 'response.completed', response: { status: 'completed', output: [firstCall], usage: responsesUsage } };

it.each([false, true])('delivers validated tools before reading the usage tail (chat=%s)', async chat => {
  const parts = chat ? [
    [{ choices: [{ delta: { tool_calls: [
      { index: 0, id: 'call-1', function: { name: 'read', arguments: '{"key":' } },
      { index: 1, id: 'call-2', function: { name: 'read', arguments: '{"key":2}' } },
    ] } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, finish_reason: 'tool_calls' }] }],
    [{ choices: [], usage: chatUsage }],
  ] : [
    [{ type: 'response.function_call_arguments.delta', delta: '{"key":' }, itemDone],
    [itemDone, { type: 'response.output_item.done', output_index: 2, item: { ...firstCall, id: 'item-2', call_id: 'call-2', arguments: '{"key":2}' } }, finalResponse],
  ];
  let reads = 0;
  const stream = new ReadableStream({ pull(controller) {
    const part = parts[reads++];
    if (part) controller.enqueue(new TextEncoder().encode(part.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')));
    else controller.close();
  } }, { highWaterMark: 0 });
  const result = [];
  for await (const event of toClaudeStream(new Response(stream), 'model', chat)) {
    if (event.type === 'content_block_stop' && event.index === 0) expect(reads).toBe(1);
    result.push(event);
  }
  expect(result.filter(e => e.type === 'content_block_start').map(e => e.content_block.id)).toEqual(['call-1', 'call-2']);
  expect(result.filter(e => e.type === 'content_block_delta').map(e => e.delta.partial_json)).toEqual(['{"key":1}', '{"key":2}']);
  expect(result.at(-2)).toMatchObject({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: messagesUsage });
  expect(result.at(-1)?.type).toBe('message_stop');
});

it('keeps text and tool blocks in stream order and fills in final-only calls once', async () => {
  const events = [
    { type: 'response.output_text.delta', output_index: 0, delta: 'before' }, itemDone,
    { type: 'response.output_text.delta', output_index: 2, delta: 'after' },
    { type: 'response.completed', response: { output: [
      { type: 'message', content: [{ type: 'output_text', text: 'before' }] }, firstCall,
      { type: 'message', content: [{ type: 'output_text', text: 'after' }] },
      { ...firstCall, id: 'item-3', call_id: 'call-3' },
    ] } },
  ];
  const result = [];
  for await (const e of toClaudeStream(sse(events), 'model', false)) result.push(e);
  expect(result.filter(e => e.type === 'content_block_delta').map(e => [e.index, e.delta.text ?? e.delta.partial_json]))
    .toEqual([[0, 'before'], [1, '{"key":1}'], [2, 'after'], [3, '{"key":1}']]);
  expect(result.filter(e => e.type === 'content_block_stop').map(e => e.index)).toEqual([0, 1, 2, 3]);
});

it('never publishes incomplete or malformed arguments and does not turn a broken tail into success', async () => {
  const collect = async (events: object[], result: string[]) => {
    for await (const e of toClaudeStream(sse(events), 'model', false)) result.push(e.type);
  };
  const result: string[] = [];
  await expect(collect([{ ...itemDone, item: { ...firstCall, status: 'incomplete' } },
    { ...itemDone, item: { ...firstCall, arguments: '{bad' } }, finalResponse], result)).rejects.toThrow('工具参数');
  expect(result).toEqual(['message_start']);
  const broken: string[] = [];
  await expect(collect([itemDone, {type: 'response.failed'}], broken)).rejects.toThrow('上游流失败');
  expect(broken).toEqual(['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop']);
});


it('deduplicates unindexed deltas after reasoning and waits for missing tool fields in the snapshot', async () => {
  const message = { type: 'message', content: [{ type: 'output_text', text: 'once' }] };
  const events = [
    { type: 'response.output_text.delta', delta: 'once' },
    { type: 'response.output_item.done', output_index: 1, item: message },
    { ...itemDone, item: { ...firstCall, arguments: undefined } },
    { type: 'response.completed', response: { output: [{ type: 'reasoning' }, message, firstCall] } },
  ];
  const deltas = [];
  for await (const event of toClaudeStream(sse(events), 'model', false)) {
    if (event.delta) deltas.push(event.delta.text ?? event.delta.partial_json ?? event.delta.stop_reason);
  }
  expect(deltas).toEqual(['once', firstCall.arguments, 'tool_use']);
});

it.each([true, false])('withholds truncated tool calls even if the received JSON parses (chat=%s)', async chat => {
  const events = chat ? [{ choices: [{ delta: { tool_calls: [
    { index: 0, id: 'call', function: { name: 'read', arguments: '{}' } },
  ] }, finish_reason: 'length' }] }] : [{ type: 'response.incomplete', response: { output: [firstCall] } }];
  const result = [];
  for await (const event of toClaudeStream(sse(events), 'model', chat)) result.push(event);
  expect(result.map(event => event.type)).toEqual(['message_start', 'message_delta', 'message_stop']);
  expect(result[1].delta.stop_reason).toBe('max_tokens');
});

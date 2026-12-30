import { claudeRequestUsage, tokenCount } from './claude/usage.js';

type Json = Record<string, any>;

export type ProviderProtocol = 'anthropic_messages' | 'chat_completions' | 'responses';

function systemText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value) || value.some(part => part?.type !== 'text' || typeof part.text !== 'string')) {
    throw Error('Anthropic 系统消息必须是文本');
  }
  return value.map(part => part.text).join('\n\n');
}

function parseArguments(value: unknown): Json {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Json;
  if (typeof value !== 'string' || !value.trim()) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { throw Error('工具参数必须是 JSON 对象'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('工具参数必须是 JSON 对象');
  return parsed as Json;
}

function toolChoice(value: Json) {
  if (value.type === 'tool') return { type: 'function', function: {name: value.name} };
  return value.type === 'any' ? 'required' : value.type;
}

export function messagesToChat(body: Json): Json {
  const messages: Json[] = [];
  // Claude Code can append system reminders after user turns, including on resume.
  const system = body.system == null ? [] : [systemText(body.system)];
  for (const source of body.messages ?? []) {
    if (source?.role === 'system') {
      system.push(systemText(source.content));
      continue;
    }
    if (!source || !['user', 'assistant'].includes(source.role)) throw Error('Anthropic 消息角色无效');
    if (!Array.isArray(source.content)) {
      messages.push({ role: source.role, content: source.content });
      continue;
    }
    const regular: Json[] = [];
    const results: Json[] = [];
    const calls: Json[] = [];
    for (const part of source.content) {
      if (part?.type === 'text') regular.push({ type: 'text', text: part.text });
      else if (part?.type === 'image' && part.source?.type === 'base64') {
        regular.push({ type: 'image_url', image_url: { url: `data:${part.source.media_type};base64,${part.source.data}` } });
      } else if (part?.type === 'image' && part.source?.type === 'url' && typeof part.source.url === 'string') {
        regular.push({ type: 'image_url', image_url: { url: part.source.url } });
      } else if (part?.type === 'tool_use') {
        calls.push({ id: part.id, type: 'function', function: { name: part.name, arguments: JSON.stringify(parseArguments(part.input)) } });
      } else if (part?.type === 'tool_result') {
        results.push({ role: 'tool', tool_call_id: part.tool_use_id, content: typeof part.content === 'string' ? part.content : JSON.stringify(part.content ?? []) });
      } else if (!['thinking','redacted_thinking'].includes(part?.type)) throw Error(`不支持的 Anthropic 内容块: ${String(part?.type)}`);
    }
    if (source.role === 'assistant') {
      if (regular.length || calls.length) messages.push({ role: 'assistant', content: regular.map(part => part.text).join('') || null, ...(calls.length ? { tool_calls: calls } : {}) });
    } else {
      messages.push(...results);
      if (regular.length) messages.push({ role: 'user', content: regular });
    }
  }
  const prompt = system.filter(Boolean).join('\n\n');
  if (prompt) messages.unshift({ role: 'system', content: prompt });
  const tools = (body.tools ?? []).map((tool: Json) => ({ type: 'function', function: {
    name: tool.name, description: tool.description,
    parameters: { ...(tool.input_schema ?? { type: 'object', properties: {} }), required: tool.input_schema?.required ?? [] },
  } }));
  return { model: body.model, messages, max_tokens: body.max_tokens, stream: body.stream === true,
    ...(body.stream === true ? { stream_options: { include_usage: true } } : {}),
    ...(tools.length ? { tools, ...(body.tool_choice ? { tool_choice: toolChoice(body.tool_choice) } : {}) } : {}),
    ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    ...(typeof body.top_p === 'number' ? { top_p: body.top_p } : {}),
    ...(Array.isArray(body.stop_sequences) ? { stop: body.stop_sequences } : {}) };
}

// Both OpenAI protocols include cache reads/writes in input and reasoning in output.
function messagesUsage(input: unknown, output: unknown, inputDetails?: Json, outputDetails?: Json): Json {
  const totalInput = tokenCount(input);
  const totalOutput = tokenCount(output);
  const cached = tokenCount(inputDetails?.cached_tokens);
  const written = tokenCount(inputDetails?.cache_write_tokens ?? inputDetails?.cache_creation_input_tokens ?? 0);
  const reasoning = tokenCount(outputDetails?.reasoning_tokens);
  const validSplit = totalInput !== null && written !== null && (cached ?? 0) + written <= totalInput;
  const read = validSplit ? cached : null;
  const write = validSplit ? written : 0;
  const details = reasoning !== null && totalOutput !== null && reasoning <= totalOutput
    ? { thinking_tokens: reasoning } : null;
  const usage = {
    input_tokens: totalInput === null ? null : totalInput - (read ?? 0) - write,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: write,
    output_tokens: totalOutput,
    output_tokens_details: details,
  };
  // Claude Code fills missing top-level counters with zero in JSONL. Its per-iteration
  // record preserves the upstream nulls, including an entirely absent receipt.
  if (read === null || details === null) return { ...usage, iterations: [{ type: 'message', agentmanager_bridge: true, ...usage }] };
  return usage;
}

export async function rejectsUsageOption(response: Response): Promise<boolean> {
  const text = await response.text().catch(() => '');
  return /stream_options|include_usage/i.test(text.slice(0, 2000));
}

export function chatToMessages(chat: Json, model: string): Json {
  const choice = chat.choices?.[0];
  if (!choice) throw Error('Chat Completions 响应缺少 choice');
  const message = choice.message ?? {};
  const content: Json[] = [];
  if (typeof message.content === 'string' && message.content) content.push({ type: 'text', text: message.content });
  for (const call of message.tool_calls ?? []) {
    if (!call?.id || !call.function?.name) throw Error('Chat Completions 工具调用缺少身份或名称');
    content.push({ type: 'tool_use', id: call.id, name: call.function.name, input: parseArguments(call.function.arguments) });
  }
  const stop = choice.finish_reason;
  return { id: chat.id ?? `msg_${Date.now()}`, type: 'message', role: 'assistant', model: chat.model ?? model,
    content, stop_reason: message.tool_calls?.length ? 'tool_use' : stop === 'length' ? 'max_tokens' : stop === 'stop' ? 'end_turn' : null,
    stop_sequence: null, usage: messagesUsage(chat.usage?.prompt_tokens, chat.usage?.completion_tokens,
      chat.usage?.prompt_tokens_details, chat.usage?.completion_tokens_details) };
}

export function chatInput(messages: Json[], developerSystem = false): Json[] {
  return messages.flatMap((message: Json) => {
    const { role, content } = message;
    if (developerSystem && role === 'system')
      return [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: content }] }];
    if (role === 'tool') {
      const output = Array.isArray(content) ? content.map((part: Json) => part.text).join('') : content;
      return [{ type: 'function_call_output', call_id: message.tool_call_id, output }];
    }
    const items: Json[] = [];
    if (content) {
      const parts = Array.isArray(content)
        ? content.map((part: Json) =>
            part.type === 'image_url'
              ? { type: 'input_image', image_url: part.image_url.url, detail: part.image_url.detail }
              : { type: role === 'assistant' ? 'output_text' : 'input_text', text: part.text },
          )
        : content;
      items.push({ type: 'message', role, content: parts });
    }
    for (const call of message.tool_calls ?? [])
      items.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
    return items;
  });
}

export function messagesToResponse(body: Json): Json {
  const source = messagesToChat(body);
  const input = chatInput(source.messages, true);
  const tools = (body.tools ?? []).map((tool: Json) => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.input_schema ?? {} }));
  return { model: body.model, input, store: false, tool_choice: source.tool_choice?.function ? {type:'function',name:source.tool_choice.function.name} : source.tool_choice, max_output_tokens: body.max_tokens, stream: body.stream === true,
    ...(tools.length ? { tools } : {}), ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    ...(typeof body.top_p === 'number' ? { top_p: body.top_p } : {}) };
}

export function responseToMessages(response: Json, model: string): Json {
  const content: Json[] = [];
  for (const item of response.output ?? []) {
    if (item.type === 'message') for (const part of item.content ?? []) {
      if (part.type === 'output_text') content.push({ type: 'text', text: part.text });
      else if (part.type === 'refusal') content.push({ type: 'text', text: part.refusal });
    }
    if (item.type === 'function_call') content.push({ type: 'tool_use', id: item.call_id ?? item.id, name: item.name, input: parseArguments(item.arguments) });
  }
  const usage = response.usage ?? {};
  return { id: response.id ?? `msg_${Date.now()}`, type: 'message', role: 'assistant', model: response.model ?? model,
    content, stop_reason: content.some(part => part.type === 'tool_use') ? 'tool_use' : response.status === 'incomplete' ? 'max_tokens' : 'end_turn', stop_sequence: null,
    usage: messagesUsage(usage.input_tokens, usage.output_tokens, usage.input_tokens_details, usage.output_tokens_details) };
}

function inputBlocks(value: any): Json[] {
  if (typeof value === 'string') return [{type:'text', text:value}];
  return value.map((part: Json) => {
    if (part.type === 'input_image') {
      const data = /^data:([^;]+);base64,(.+)$/.exec(part.image_url);
      const source = data ? {type:'base64', media_type:data[1], data:data[2]} : {type:'url',url:part.image_url};
      return {type:'image', source};
    }
    if (typeof part.text !== 'string') throw Error('不支持的输入块');
    return {type:'text', text:part.text};
  });
}

export function responsesToMessages(body: Json): Json {
  const messages: Json[] = [];
  const system = body.instructions ? inputBlocks(body.instructions) : [];
  function append(role: string, content: Json[]) {
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...content);
    else messages.push({role, content});
  }
  const input = typeof body.input === 'string' ? [{role:'user',content:body.input}] : body.input;
  for (const item of input) {
    if (item.role === 'developer' || item.role === 'system') system.push(...inputBlocks(item.content));
    else if (item.role) append(item.role, inputBlocks(item.content));
    else if (item.type === 'function_call') append('assistant', [{type:'tool_use', id:item.call_id, name:item.name, input:parseArguments(item.arguments)}]);
    else if (item.type === 'function_call_output') append('user', [{type:'tool_result', tool_use_id:item.call_id, content:inputBlocks(item.output)}]);
  }
  const tools = [...(body.tools ?? []), ...input.flatMap((item:Json) => item.type === 'additional_tools' ? item.tools : [])]
    .filter(tool => tool.type === 'function').map(tool => ({name:tool.name, description:tool.description, input_schema:{type:'object', ...tool.parameters}}));
  const choice = body.tool_choice;
  const tool_choice = choice?.type === 'function' ? {type:'tool',name:choice.name} : {type:choice === 'required' ? 'any' : choice ?? 'auto'};
  return {model:body.model, messages, ...(system.length ? {system} : {}), stream:body.stream === true, max_tokens:body.max_output_tokens ?? 8192,
    temperature:body.temperature, top_p:body.top_p, ...(tools.length ? {tools,tool_choice} : {})};
}

export function messagesResult(message: Json): Json {
  const output: Json[] = [];
  for (const [index, block] of message.content.entries()) {
    const id = `msg_${message.id}_${index}`;
    if (block.type === 'text') output.push({id, type:'message', status:'completed', role:'assistant', content:[{type:'output_text',text:block.text,annotations:[]}]});
    if (block.type === 'tool_use') output.push({id:block.id,type:'function_call',status:'completed',call_id:block.id,name:block.name,arguments:JSON.stringify(parseArguments(block.input))});
  }
  const incomplete = message.stop_reason === 'max_tokens';
  const tokens = claudeRequestUsage(message.usage);
  const written = tokenCount(message.usage?.cache_creation_input_tokens);
  const usage = tokens && tokens.total_tokens !== null ? {
    input_tokens: tokens.input_tokens,
    output_tokens: tokens.output_tokens,
    total_tokens: tokens.total_tokens,
    input_tokens_details: {
      cached_tokens: tokens.cached_input_tokens,
      ...(written !== null ? { cache_write_tokens: written } : {}),
    },
    ...(tokens.reasoning_output_tokens !== null
      ? { output_tokens_details: { reasoning_tokens: tokens.reasoning_output_tokens } } : {}),
  } : undefined;
  return {id:`resp_${message.id}`,object:'response',model:message.model,output,status:incomplete?'incomplete':'completed',
    incomplete_details:incomplete?{reason:'max_output_tokens'}:null, usage};
}

export async function* frames(response: Response): AsyncGenerator<Json> {
  if (!response.body) throw Error('流为空');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let size = 0;
  try {
    while (true) {
      const {value,done} = await reader.read();
      size += value?.length ?? 0;
      if (size > 64 * 1024 * 1024) throw Error('流超限');
      buffer += decoder.decode(value,{stream:!done});
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = done ? '' : parts.pop()!;
      for (const part of parts) {
        const data = part.split(/\r?\n/).filter(line=>line.startsWith('data:')).map(line=>line.slice(5)).join('\n').trim();
        if (!data) continue;
        if (data === '[DONE]') return;
        const event = JSON.parse(data);
        if (event.error || event.type === 'response.failed') throw Error('上游流失败');
        yield event;
      }
      if (done) return;
    }
  } finally { await reader.cancel().catch(()=>{}); reader.releaseLock(); }
}

// Stream text immediately. Validate complete parallel calls before exposing executable inputs.
export async function* toClaudeStream(response: Response, model: string, chat: boolean): AsyncGenerator<Json> {
  const calls = new Map<number, Json>();
  let text = '';
  let finish: string | undefined;
  let usage: Json | undefined;
  let message: Json | undefined;
  yield {type:'message_start',message:{id:`msg_${Date.now()}`,model,role:'assistant',type:'message',content:[],stop_reason:null,stop_sequence:null,usage:{}}};
  for await (const event of frames(response)) {
    const choice = event.choices?.[0];
    if (chat) {
      usage = event.usage ?? usage;
      finish = choice?.finish_reason ?? finish;
      for (const part of choice?.delta?.tool_calls ?? []) {
        const call = calls.get(part.index) ?? {id:'',function:{name:'',arguments:''}};
        call.id ||= part.id;
        call.function.name += part.function?.name ?? '';
        call.function.arguments += part.function?.arguments ?? '';
        calls.set(part.index,call);
      }
    } else if (['response.completed','response.incomplete'].includes(event.type)) {
      message = responseToMessages(event.response,model);
      break;
    }
    const delta = chat ? choice?.delta?.content : event.type === 'response.output_text.delta' ? event.delta : '';
    if (delta) {
      if (!text) yield {type:'content_block_start',index:0,content_block:{type:'text',text:''}};
      text += delta;
      yield {type:'content_block_delta',index:0,delta:{type:'text_delta',text:delta}};
    }
  }
  if (chat && finish) message = chatToMessages({choices:[{finish_reason:finish,message:{content:text,tool_calls:[...calls.values()]}}],usage},model);
  if (!message?.stop_reason) throw Error('上游流未完成');
  if (text) yield {type:'content_block_stop',index:0};
  let index = text ? 1 : 0;
  for (const block of message.content) {
    if (block.type === 'text' && text) continue;
    const tool = block.type === 'tool_use';
    yield {type:'content_block_start',index,content_block:tool ? {...block,input:{}} : {type:'text',text:''}};
    yield {type:'content_block_delta',index,delta:tool ? {type:'input_json_delta',partial_json:JSON.stringify(block.input)} : {type:'text_delta',text:block.text}};
    yield {type:'content_block_stop',index};
    index++;
  }
  yield {type:'message_delta',delta:{stop_reason:message.stop_reason,stop_sequence:null},usage:message.usage};
  yield {type:'message_stop'};
}

export async function* toCodexStream(response: Response): AsyncGenerator<Json> {
  let message: Json | undefined;
  let activeBlock: { sourceIndex: number; outputIndex: number; type: string; arguments: string } | undefined;
  for await (const event of frames(response)) {
    if (event.type === 'message_start') {
      const started = {...event.message,content:[]};
      message = started;
      yield {type:'response.created',response:{id:`resp_${started.id}`,object:'response',status:'in_progress',output:[]}};
      continue;
    }
    if (!message) continue;
    if (event.type === 'content_block_start') {
      const block = event.content_block;
      if (!['text','tool_use'].includes(block.type)) continue;
      activeBlock = { sourceIndex: event.index, outputIndex: message.content.length, type: block.type, arguments: '' };
      const index = activeBlock.outputIndex;
      message.content.push(block);
      const item = messagesResult(message).output[index];
      yield {type:'response.output_item.added',output_index:index,item:{...item,status:'in_progress',...(block.type==='text'?{content:[]}:{arguments:''})}};
    } else if (event.type === 'content_block_delta') {
      if (!activeBlock || activeBlock.sourceIndex !== event.index) continue;
      if (event.delta?.type === 'input_json_delta' && activeBlock.type === 'tool_use') activeBlock.arguments += event.delta.partial_json;
      if (event.delta?.type === 'text_delta' && activeBlock.type === 'text') {
        message.content[activeBlock.outputIndex].text += event.delta.text;
        yield {type:'response.output_text.delta',item_id:`msg_${message.id}_${activeBlock.outputIndex}`,output_index:activeBlock.outputIndex,content_index:0,delta:event.delta.text};
      }
    } else if (event.type === 'content_block_stop' && activeBlock && activeBlock.sourceIndex === event.index) {
      const completed = activeBlock;
      const { outputIndex, type, arguments: args } = completed;
      if (args && type === 'tool_use') message.content[outputIndex].input = parseArguments(args);
      yield {type:'response.output_item.done',output_index:outputIndex,item:messagesResult(message).output[outputIndex]};
      activeBlock = undefined;
    } else if (event.type === 'message_delta') {
      message.stop_reason = event.delta.stop_reason;
      // Delta counts are cumulative. Nullable fields may only be present at message_start.
      const updates = Object.entries(event.usage ?? {}).filter(([, value]) => value != null);
      message.usage = { ...message.usage, ...Object.fromEntries(updates) };
    } else if (event.type === 'message_stop' && message.stop_reason && !activeBlock) {
      const result = messagesResult(message);
      yield {type:`response.${result.status}`,response:result};
      return;
    }
  }
  throw Error('上游流未完成');
}

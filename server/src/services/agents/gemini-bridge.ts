type JsonObject = Record<string, any>;

const googleHost = 'generativelanguage.googleapis.com';

export function isGeminiHost(endpoint: string): boolean {
  try {
    return new URL(endpoint).hostname.toLowerCase() === googleHost;
  } catch {
    return false;
  }
}

export function geminiModelId(model: string): string {
  const id = model.trim().replace(/^models\//, '');
  if (!id || id.includes('/') || id.includes(':')) throw Error('Gemini 模型标识无效');
  return id;
}

function geminiRoot(endpoint: string): URL {
  const url = new URL(endpoint.trim());
  let path = url.pathname.replace(/\/+$/, '');
  path = path.replace(/\/models\/[^/]+:(?:stream)?[Gg]enerateContent$/, '');
  path = path.replace(/\/models$/, '');
  url.pathname = path;
  url.search = '';
  url.hash = '';
  return url;
}

export function geminiCollectionUrl(endpoint: string): string {
  const url = geminiRoot(endpoint);
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`;
  return url.toString();
}

export function geminiGenerateUrl(endpoint: string, model: string, stream: boolean): string {
  const url = geminiRoot(endpoint);
  const action = stream ? 'streamGenerateContent' : 'generateContent';
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/models/${geminiModelId(model)}:${action}`;
  if (stream) url.searchParams.set('alt', 'sse');
  return url.toString();
}

export function geminiHeaders(endpoint: string, apiKey: string, accept: string): Record<string, string> {
  return {
    accept,
    'content-type': 'application/json',
    ...(isGeminiHost(endpoint) ? { 'x-goog-api-key': apiKey } : { authorization: `Bearer ${apiKey}` }),
  };
}

function textPieces(content: unknown): string[] {
  if (typeof content === 'string') return content ? [content] : [];
  if (!Array.isArray(content)) throw Error('不支持的输入块');
  return content.map(part => {
    if (typeof part === 'string') return part;
    if (part?.type === 'input_text' || part?.type === 'output_text' || part?.type === 'text') {
      if (typeof part.text !== 'string') throw Error('不支持的输入块');
      return part.text;
    }
    return '';
  }).filter(Boolean);
}

function contentParts(content: unknown): JsonObject[] {
  if (typeof content === 'string') return content ? [{ text: content }] : [];
  if (!Array.isArray(content)) throw Error('不支持的输入块');
  return content.map(part => {
    if (typeof part === 'string') return { text: part };
    if (part?.type === 'input_text' || part?.type === 'output_text' || part?.type === 'text') {
      if (typeof part.text !== 'string') throw Error('不支持的输入块');
      return { text: part.text };
    }
    if (part?.type === 'input_image' && typeof part.image_url === 'string') {
      const data = /^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/.exec(part.image_url);
      if (!data) throw Error('Gemini 桥接只接受 data URL 图片');
      return { inlineData: { mimeType: data[1], data: data[2] } };
    }
    throw Error(`不支持的输入块: ${String(part?.type)}`);
  });
}

function callArgs(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function objectValue(value: unknown): JsonObject {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as JsonObject;
  if (typeof value === 'string') {
    if (!value.trim()) return { result: '' };
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
      return { result: parsed };
    } catch {
      return { result: value };
    }
  }
  return { result: value ?? null };
}

function callArguments(item: JsonObject): JsonObject {
  if (item.type === 'custom_tool_call') return { input: typeof item.input === 'string' ? item.input : JSON.stringify(item.input ?? '') };
  if (typeof item.arguments === 'string') {
    if (!item.arguments.trim()) return {};
    try {
      const parsed = JSON.parse(item.arguments);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
    } catch {
      throw Error('工具参数必须是 JSON 对象');
    }
    throw Error('工具参数必须是 JSON 对象');
  }
  if (item.arguments && typeof item.arguments === 'object' && !Array.isArray(item.arguments)) return item.arguments;
  return {};
}

function pushPart(contents: JsonObject[], role: 'user' | 'model', part: JsonObject) {
  const last = contents.at(-1);
  if (last?.role === role) last.parts.push(part);
  else contents.push({ role, parts: [part] });
}

function functionDeclarations(tools: unknown): JsonObject[] {
  if (!Array.isArray(tools)) return [];
  const declarations: JsonObject[] = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== 'object' || typeof tool.name !== 'string' || !tool.name) continue;
    if (tool.type === 'function') {
      declarations.push({
        name: tool.name,
        ...(typeof tool.description === 'string' ? { description: tool.description } : {}),
        parameters: tool.parameters && typeof tool.parameters === 'object' ? tool.parameters : { type: 'object', properties: {} },
      });
    } else if (tool.type === 'custom') {
      declarations.push({
        name: tool.name,
        description: [tool.description, 'Pass the entire tool payload as the input string.'].filter(part => typeof part === 'string' && part.trim()).join('\n'),
        parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] },
      });
    }
  }
  return declarations;
}

/** Convert one Codex Responses request into a Gemini generateContent body. */
export function responsesRequestToGemini(body: JsonObject): JsonObject {
  if (!body || typeof body.model !== 'string' || !body.model.trim()) throw Error('Gemini 请求缺少模型');
  const system: string[] = [];
  if (typeof body.instructions === 'string' && body.instructions) system.push(body.instructions);
  const contents: JsonObject[] = [];
  const names = new Map<string, string>();
  const items = typeof body.input === 'string'
    ? [{ type: 'message', role: 'user', content: body.input }]
    : Array.isArray(body.input) ? body.input : [];
  const extraTools: JsonObject[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'additional_tools' && Array.isArray(item.tools)) {
      extraTools.push(...item.tools);
      continue;
    }
    if (item.type === 'reasoning' || item.type === 'tool_search_output') continue;
    if (item.type === 'message' || (typeof item.role === 'string' && item.type == null)) {
      if (item.role === 'system' || item.role === 'developer') {
        system.push(...textPieces(item.content));
        continue;
      }
      const role = item.role === 'assistant' ? 'model' : 'user';
      for (const part of contentParts(item.content)) pushPart(contents, role, part);
      continue;
    }
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      if (typeof item.name !== 'string' || !item.name) throw Error('工具调用缺少名称');
      const id = typeof item.call_id === 'string' && item.call_id ? item.call_id : typeof item.id === 'string' ? item.id : '';
      if (id) names.set(id, item.name);
      pushPart(contents, 'model', { functionCall: { name: item.name, args: callArguments(item), ...(id ? { id } : {}) } });
      continue;
    }
    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output') {
      const id = typeof item.call_id === 'string' ? item.call_id : '';
      const name = (id && names.get(id)) || (typeof item.name === 'string' ? item.name : '');
      if (!name) throw Error('工具结果缺少函数名');
      pushPart(contents, 'user', { functionResponse: { name, response: objectValue(item.output), ...(id ? { id } : {}) } });
    }
  }
  if (!contents.length) throw Error('Gemini 请求缺少对话内容');
  const declarations = functionDeclarations([...(Array.isArray(body.tools) ? body.tools : []), ...extraTools]);
  const choice = body.tool_choice;
  const toolConfig = !declarations.length ? undefined : choice === 'none'
    ? { functionCallingConfig: { mode: 'NONE' } }
    : choice === 'required'
      ? { functionCallingConfig: { mode: 'ANY' } }
      : choice?.type === 'function' && typeof choice.name === 'string'
        ? { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [choice.name] } }
        : { functionCallingConfig: { mode: 'AUTO' } };
  const generationConfig: JsonObject = {};
  if (typeof body.max_output_tokens === 'number') generationConfig.maxOutputTokens = body.max_output_tokens;
  if (typeof body.temperature === 'number') generationConfig.temperature = body.temperature;
  if (typeof body.top_p === 'number') generationConfig.topP = body.top_p;
  if (typeof body.stop === 'string') generationConfig.stopSequences = [body.stop];
  else if (Array.isArray(body.stop) && body.stop.every(item => typeof item === 'string')) generationConfig.stopSequences = body.stop;
  const format = body.text?.format;
  if (format?.type === 'json_schema') {
    const schema = format.schema ?? format.json_schema?.schema;
    generationConfig.responseMimeType = 'application/json';
    if (schema && typeof schema === 'object') generationConfig.responseSchema = schema;
  } else if (format?.type === 'json_object') {
    generationConfig.responseMimeType = 'application/json';
  }
  return {
    ...(system.filter(Boolean).length ? { systemInstruction: { parts: [{ text: system.filter(Boolean).join('\n\n') }] } } : {}),
    contents,
    ...(declarations.length ? { tools: [{ functionDeclarations: declarations }], ...(toolConfig ? { toolConfig } : {}) } : {}),
    ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
  };
}

const blockedReasons = new Set(['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'LANGUAGE']);

export function geminiUsage(metadata: unknown): JsonObject | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const usage = metadata as JsonObject;
  const input = usage.promptTokenCount;
  const output = usage.candidatesTokenCount;
  const total = usage.totalTokenCount;
  if (typeof input !== 'number' && typeof output !== 'number' && typeof total !== 'number') return undefined;
  return {
    input_tokens: typeof input === 'number' ? input : 0,
    output_tokens: typeof output === 'number' ? output : 0,
    total_tokens: typeof total === 'number' ? total : (typeof input === 'number' ? input : 0) + (typeof output === 'number' ? output : 0),
    input_tokens_details: {
      cached_tokens: Number.isSafeInteger(usage.cachedContentTokenCount) && usage.cachedContentTokenCount >= 0 && usage.cachedContentTokenCount <= input
        ? usage.cachedContentTokenCount : 0,
    },
    output_tokens_details: { reasoning_tokens: typeof usage.thoughtsTokenCount === 'number' ? usage.thoughtsTokenCount : 0 },
  };
}

export function geminiResultToResponse(payload: JsonObject, model: string): JsonObject {
  if (payload?.error) throw Error('Gemini 上游请求失败');
  const block = payload?.promptFeedback?.blockReason;
  const candidate = payload?.candidates?.[0];
  if (!candidate) throw Error(typeof block === 'string' ? `Gemini 拒绝了这次请求 (${block})` : 'Gemini 响应缺少 candidate');
  const output: JsonObject[] = [];
  let text = '';
  for (const part of candidate.content?.parts ?? []) {
    if (!part || typeof part !== 'object' || part.thought === true) continue;
    if (typeof part.text === 'string' && part.text) text += part.text;
    if (part.functionCall && typeof part.functionCall.name === 'string') {
      const id = typeof part.functionCall.id === 'string' && part.functionCall.id ? part.functionCall.id : `call_${output.length + 1}`;
      output.push({
        id, type: 'function_call', status: 'completed', call_id: id, name: part.functionCall.name,
        arguments: JSON.stringify(callArgs(part.functionCall.args)),
      });
    }
  }
  const finish = typeof candidate.finishReason === 'string' ? candidate.finishReason : '';
  if (blockedReasons.has(finish) && !text && !output.length) throw Error(`Gemini 拒绝了这次请求 (${finish})`);
  if (text) {
    output.unshift({
      id: `msg_${payload.responseId ?? 'gemini'}`, type: 'message', status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    });
  }
  const incomplete = finish === 'MAX_TOKENS';
  const usage = geminiUsage(payload.usageMetadata);
  return {
    id: `resp_${payload.responseId ?? Date.now()}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    status: incomplete ? 'incomplete' : 'completed',
    error: null,
    incomplete_details: incomplete ? { reason: 'max_output_tokens' } : null,
    model: typeof payload.modelVersion === 'string' ? payload.modelVersion : model,
    output,
    output_text: text,
    ...(usage ? { usage } : {}),
  };
}

function writeEvent(reply: any, event: string, data: JsonObject) {
  reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/** Map incremental Gemini SSE chunks onto Responses events. Text parts are deltas, not cumulative text. */
export async function forwardGeminiStream(upstream: Response, reply: any, signal: AbortSignal, model: string): Promise<void> {
  if (!upstream.body) throw Error('Gemini 上游未返回流');
  const responseId = `resp_${Date.now()}`;
  let text = '';
  let buffer = '';
  let textIndex: number | null = null;
  let nextIndex = 0;
  let finished = false;
  let failed = false;
  let usage: JsonObject | undefined;
  const calls: JsonObject[] = [];
  writeEvent(reply, 'response.created', { type: 'response.created', response: { id: responseId, object: 'response', status: 'in_progress', model, output: [] } });
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  const fail = (message: string) => {
    failed = true;
    writeEvent(reply, 'response.failed', { type: 'response.failed', response: { id: responseId, object: 'response', status: 'failed', error: { code: 'upstream_error', message } } });
  };
  try {
    while (!signal.aborted && !failed) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const payload = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
        if (!payload || payload === '[DONE]') continue;
        let chunk: JsonObject;
        try { chunk = JSON.parse(payload); } catch { continue; }
        const mapped = geminiUsage(chunk.usageMetadata);
        if (mapped) usage = mapped;
        const block = chunk.promptFeedback?.blockReason;
        const candidate = chunk.candidates?.[0];
        if (!candidate) {
          if (typeof block === 'string') fail(`Gemini 拒绝了这次请求 (${block})`);
          if (failed) break;
          continue;
        }
        for (const part of candidate.content?.parts ?? []) {
          if (!part || part.thought === true) continue;
          if (typeof part.text === 'string' && part.text) {
            if (textIndex === null) {
              textIndex = nextIndex++;
              writeEvent(reply, 'response.output_item.added', { type: 'response.output_item.added', output_index: textIndex, item: { id: `${responseId}_msg`, type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
              writeEvent(reply, 'response.content_part.added', { type: 'response.content_part.added', item_id: `${responseId}_msg`, output_index: textIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
            }
            text += part.text;
            writeEvent(reply, 'response.output_text.delta', { type: 'response.output_text.delta', item_id: `${responseId}_msg`, output_index: textIndex, content_index: 0, delta: part.text });
          }
          if (part.functionCall && typeof part.functionCall.name === 'string') {
            const id = typeof part.functionCall.id === 'string' && part.functionCall.id ? part.functionCall.id : `call_${calls.length + 1}`;
            const outputIndex = nextIndex++;
            const item = { id, type: 'function_call', status: 'completed', call_id: id, name: part.functionCall.name, arguments: JSON.stringify(callArgs(part.functionCall.args)) };
            calls.push(item);
            writeEvent(reply, 'response.output_item.added', { type: 'response.output_item.added', output_index: outputIndex, item: { ...item, status: 'in_progress', arguments: '' } });
            writeEvent(reply, 'response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: id, output_index: outputIndex, delta: item.arguments });
            writeEvent(reply, 'response.function_call_arguments.done', { type: 'response.function_call_arguments.done', item_id: id, output_index: outputIndex, arguments: item.arguments });
            writeEvent(reply, 'response.output_item.done', { type: 'response.output_item.done', output_index: outputIndex, item });
          }
        }
        const finish = typeof candidate.finishReason === 'string' ? candidate.finishReason : '';
        if (blockedReasons.has(finish) && !text && !calls.length) fail(`Gemini 拒绝了这次请求 (${finish})`);
        if (failed) break;
        if (finish) finished = true;
      }
      if (done) break;
    }
    if (!failed && !signal.aborted && !text && !calls.length) fail('Gemini 响应缺少 candidate');
    if (!failed && !signal.aborted && (text || calls.length)) {
      const output: JsonObject[] = [];
      if (text && textIndex !== null) {
        const item = { id: `${responseId}_msg`, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] };
        writeEvent(reply, 'response.output_text.done', { type: 'response.output_text.done', item_id: item.id, output_index: textIndex, content_index: 0, text });
        writeEvent(reply, 'response.content_part.done', { type: 'response.content_part.done', item_id: item.id, output_index: textIndex, content_index: 0, part: item.content[0] });
        writeEvent(reply, 'response.output_item.done', { type: 'response.output_item.done', output_index: textIndex, item });
        output.push(item);
      }
      output.push(...calls);
      const response: JsonObject = { id: responseId, object: 'response', status: 'completed', model, output };
      if (usage) response.usage = usage;
      writeEvent(reply, 'response.completed', { type: 'response.completed', response });
      finished = true;
    }
  } finally {
    reader.releaseLock();
  }
  reply.raw.end(!signal.aborted && (finished || failed) ? 'data: [DONE]\n\n' : undefined);
}

export async function geminiErrorDetail(response: Response): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < 4096) {
      const { value, done } = await reader.read();
      if (value?.byteLength) {
        const chunk = value.subarray(0, 4096 - size);
        chunks.push(chunk);
        size += chunk.byteLength;
        if (chunk.byteLength !== value.byteLength) break;
      }
      if (done || !value?.byteLength) break;
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    const body = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))) as { error?: { status?: unknown; message?: unknown } };
    const status = body.error?.status;
    if (typeof status === 'string' && /^[A-Z0-9_]{1,64}$/.test(status)) return status;
    const message = typeof body.error?.message === 'string' ? body.error.message : '';
    if (/maxOutputTokens/.test(message) && /at least|minimum|不少于|至少/.test(message)) return 'max_output_tokens';
    return null;
  } catch {
    return null;
  }
}

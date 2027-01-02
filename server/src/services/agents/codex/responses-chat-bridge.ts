import {isXaiResponsesHost} from '../responses-endpoint.js';
import type { FastifyPluginAsync } from 'fastify';
import { traceRoute } from '../model-trace.js';
import { keyDigest, modelSessionHeader, upstreamSessionHeaders, modelBodyLimit, modelBodyError, modelPayloadError } from '../model-gateway.js';
import {deriveAgentSecret} from '../management-store.js';
import {runtimeProviders} from '../provider-interop.js';
import { nativeCodexConnectionConfig, providerApiKey } from './management.js';
import { grokSubscriptionUpstream, refreshGrokCredential } from './grok-subscription.js';
import { codeAssistRequest, codeAssistUrl, geminiSubscriptionUpstream, isGeminiCodeAssist, refreshGeminiCredential, unwrapCodeAssistPayload, unwrapCodeAssistStream } from './gemini-subscription.js';
import { protocolSelector, messagesUrl, ensureMessagesCache } from '../model-routing.js';
import { providerApiUrl, providerErrorDetail } from '../provider-probe.js';
import { requiresToolImageText, adaptXaiResponsesBody, createXaiRewriteState, restoreXaiResponsesPayload, rewriteXaiEvent } from './xai-responses.js';
import { forwardGeminiStream, geminiErrorDetail, geminiGenerateUrl, geminiHeaders, geminiResultToResponse, responsesRequestToGemini } from '../gemini-bridge.js';
import { routeSecret } from '../api-keys.js';
import { dropRejectedChatOptions, responseToMessages, responsesToMessages, messagesResult, toCodexStream } from '../protocol-bridge.js';

type JsonObject = Record<string, any>;

function isLoopback(address = ''): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
    || address.startsWith('::ffff:127.');
}

export function responsesInputToChatMessages(body: JsonObject): JsonObject[] {
  const messages: JsonObject[] = [];
  if (typeof body.instructions === 'string' && body.instructions) {
    messages.push({ role: 'system', content: body.instructions });
  }
  if (typeof body.input === 'string') {
    messages.push({ role: 'user', content: body.input });
    return messages;
  }
  if (!Array.isArray(body.input)) return messages;
  for (const item of body.input) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message') {
      const role = ['system', 'developer', 'assistant'].includes(item.role) ? item.role : 'user';
      const content = Array.isArray(item.content)
        ? item.content.map((part: JsonObject) => part.type === 'input_text' || part.type === 'output_text'
          ? { type: 'text', text: part.text }
          : part.type === 'input_image' && part.image_url
            ? { type: 'image_url', image_url: { url: part.image_url } }
            : null).filter(Boolean)
        : item.content;
      messages.push({ role, content });
    } else if (item.type === 'function_call_output') {
      messages.push({ role: 'tool', tool_call_id: item.call_id, content: String(item.output ?? '') });
    } else if (item.type === 'function_call') {
      const call = {
        id: item.call_id,
        type: 'function',
        function: { name: item.name, arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}) },
      };
      // Chat requires all results for an assistant's tool calls before the next assistant message.
      const batch = messages.at(-1)?.tool_calls;
      if (batch) batch.push(call);
      else messages.push({ role: 'assistant', content: null, tool_calls: [call] });
    }
  }
  return messages;
}

function toChatTools(tools: unknown): JsonObject[] | undefined {
  if (!Array.isArray(tools)) return undefined;
  const mapped = tools.flatMap((tool: JsonObject) => tool?.type === 'function' && tool.name
    ? [{ type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters ?? {} } }]
    : []);
  return mapped.length ? mapped : undefined;
}

export function responsesRequestToChat(body: JsonObject, includeUsage = true): JsonObject {
  const toolChoice = typeof body.tool_choice === 'object' && body.tool_choice?.type === 'function'
    ? { type: 'function', function: { name: body.tool_choice.name } }
    : body.tool_choice;
  const additionalTools = Array.isArray(body.input)
    ? body.input.flatMap((item: JsonObject) => item?.type === 'additional_tools' && Array.isArray(item.tools) ? item.tools : [])
    : [];
  const effectiveTools = toChatTools([...(body.tools ?? []), ...additionalTools]);
  const textFormat = body.text?.format;
  return {
    model: body.model,
    messages: responsesInputToChatMessages(body),
    ...(effectiveTools ? { tools: effectiveTools } : {}),
    ...(body.tool_choice && effectiveTools ? { tool_choice: toolChoice } : {}),
    ...(typeof body.temperature === 'number' ? { temperature: body.temperature } : {}),
    ...(typeof body.top_p === 'number' ? { top_p: body.top_p } : {}),
    ...(typeof body.max_output_tokens === 'number' ? { max_completion_tokens: body.max_output_tokens } : {}),
    ...(typeof body.stop === 'string' || Array.isArray(body.stop) ? { stop: body.stop } : {}),
    ...(body.parallel_tool_calls === false ? { parallel_tool_calls: false } : {}),
    ...(body.reasoning?.effort ? { reasoning_effort: body.reasoning.effort } : {}),
    ...(textFormat?.type === 'json_schema' ? { response_format: { type: 'json_schema', json_schema: textFormat } }
      : textFormat?.type === 'json_object' ? { response_format: { type: 'json_object' } } : {}),
    ...(body.stream === true ? { stream: true, ...(includeUsage ? { stream_options: { include_usage: true } } : {}) } : {}),
  };
}

export function chatCompletionToResponse(chat: JsonObject): JsonObject {
  const choice = chat.choices?.[0];
  const message = choice?.message ?? {};
  const output: JsonObject[] = [];
  if (typeof message.refusal === 'string' && message.refusal) {
    output.push({ id: `msg_${chat.id}`, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'refusal', refusal: message.refusal }] });
  }
  if (typeof message.content === 'string' && message.content) {
    output.push({ id: `msg_${chat.id}`, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: message.content, annotations: [] }] });
  }
  for (const call of message.tool_calls ?? []) {
    output.push({ id: call.id, type: 'function_call', status: 'completed', call_id: call.id, name: call.function?.name ?? '', arguments: call.function?.arguments ?? '{}' });
  }
  return {
    id: `resp_${chat.id ?? Date.now()}`,
    object: 'response',
    created_at: chat.created ?? Math.floor(Date.now() / 1000),
    status: 'completed',
    error: null,
    incomplete_details: null,
    model: chat.model,
    output,
    output_text: typeof message.content === 'string' ? message.content : '',
    ...(chat.usage ? { usage: chatUsageToResponsesUsage(chat.usage) } : {}),
  };
}

/** Map one Chat Completions usage object onto the Responses fields Codex records.
 * Codex 0.180.0 requires input_tokens_details.cached_tokens. Omitting it fails
 * the whole turn with "missing field `cached_tokens`". An unverified receipt is
 * 0, not a missing field and not a claimed hit. */
export function chatUsageToResponsesUsage(usage: JsonObject): JsonObject {
  const promptDetails = usage.prompt_tokens_details ?? {};
  const completionDetails = usage.completion_tokens_details ?? {};
  const cached = promptDetails.cached_tokens ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens;
  const missed = usage.prompt_cache_miss_tokens;
  const prompt = usage.prompt_tokens;
  const consistent = missed == null || (Number.isSafeInteger(missed) && missed >= 0 && cached + missed === prompt);
  const known = Number.isSafeInteger(cached) && cached >= 0 && Number.isSafeInteger(prompt) && cached <= prompt && consistent;
  const cacheWrite = promptDetails.cache_write_tokens ?? promptDetails.cache_creation_input_tokens;
  return {
    input_tokens: prompt ?? 0,
    output_tokens: usage.completion_tokens ?? 0,
    total_tokens: usage.total_tokens ?? 0,
    input_tokens_details: {
      cached_tokens: known ? cached : 0,
      ...(Number.isSafeInteger(cacheWrite) && cacheWrite >= 0 ? { cache_write_tokens: cacheWrite } : {}),
    },
    output_tokens_details: { reasoning_tokens: Number.isSafeInteger(completionDetails.reasoning_tokens) ? completionDetails.reasoning_tokens : 0 },
  };
}

function writeEvent(reply: any, event: string, data: JsonObject): void {
  reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

export async function forwardStream(upstream: Response, reply: any, signal: AbortSignal): Promise<void> {
  if (!upstream.body) throw Error('上游未返回流式响应');
  const responseId = `resp_${Date.now()}`;
  let text = '';
  let buffer = '';
  const toolCalls = new Map<number, JsonObject>();
  const startedTools = new Set<number>();
  const toolOutputIndexes = new Map<number, number>();
  let textOutputIndex: number | null = null;
  let nextOutputIndex = 0;
  let finished = false;
  let usage: JsonObject | null = null;
  let completed: JsonObject | null = null;
  writeEvent(reply, 'response.created', { type: 'response.created', response: { id: responseId, object: 'response', status: 'in_progress', output: [] } });
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        const payload = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
        if (!payload || payload === '[DONE]') continue;
        let chunk: JsonObject;
        try { chunk = JSON.parse(payload); } catch { continue; }
        if (chunk.usage && typeof chunk.usage === 'object') usage = chunk.usage;
        for (const choice of chunk.choices ?? []) {
          const delta = choice.delta ?? {};
          if (typeof delta.content === 'string' && delta.content) {
            if (textOutputIndex === null) {
              textOutputIndex = nextOutputIndex++;
              writeEvent(reply, 'response.output_item.added', { type: 'response.output_item.added', output_index: textOutputIndex, item: { id: `${responseId}_msg`, type: 'message', status: 'in_progress', role: 'assistant', content: [] } });
              writeEvent(reply, 'response.content_part.added', { type: 'response.content_part.added', item_id: `${responseId}_msg`, output_index: textOutputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } });
            }
            text += delta.content;
            writeEvent(reply, 'response.output_text.delta', { type: 'response.output_text.delta', item_id: `${responseId}_msg`, output_index: textOutputIndex, content_index: 0, delta: delta.content });
          }
          for (const part of delta.tool_calls ?? []) {
            const index = Number(part.index ?? 0);
            const call = toolCalls.get(index) ?? { id: '', name: '', arguments: '' };
            if (!toolOutputIndexes.has(index)) toolOutputIndexes.set(index, nextOutputIndex++);
            const outputIndex = toolOutputIndexes.get(index)!;
            if (part.id) call.id = part.id;
            if (part.function?.name) call.name += part.function.name;
            if (!startedTools.has(index) && call.id) {
              startedTools.add(index);
              writeEvent(reply, 'response.output_item.added', { type: 'response.output_item.added', output_index: outputIndex, item: { id: call.id, type: 'function_call', status: 'in_progress', call_id: call.id, name: call.name, arguments: '' } });
            }
            if (part.function?.arguments) {
              call.arguments += part.function.arguments;
              if (call.id) writeEvent(reply, 'response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: call.id, output_index: outputIndex, delta: part.function.arguments });
            }
            toolCalls.set(index, call);
          }
          if (choice.finish_reason && !finished) {
            finished = true;
            const output: JsonObject[] = [];
            if (text) {
              const item = { id: `${responseId}_msg`, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] };
              writeEvent(reply, 'response.output_text.done', { type: 'response.output_text.done', item_id: item.id, output_index: textOutputIndex, content_index: 0, text });
              writeEvent(reply, 'response.content_part.done', { type: 'response.content_part.done', item_id: item.id, output_index: textOutputIndex, content_index: 0, part: item.content[0] });
              writeEvent(reply, 'response.output_item.done', { type: 'response.output_item.done', output_index: textOutputIndex, item });
              output.push(item);
            }
            for (const [index, call] of toolCalls) {
              const item = { id: call.id, type: 'function_call', status: 'completed', call_id: call.id, name: call.name, arguments: call.arguments };
              const outputIndex = toolOutputIndexes.get(index) ?? nextOutputIndex++;
              if (!startedTools.has(index)) writeEvent(reply, 'response.output_item.added', { type: 'response.output_item.added', output_index: outputIndex, item: { ...item, status: 'in_progress' } });
              writeEvent(reply, 'response.function_call_arguments.done', { type: 'response.function_call_arguments.done', item_id: call.id, output_index: outputIndex, arguments: call.arguments });
              writeEvent(reply, 'response.output_item.done', { type: 'response.output_item.done', output_index: outputIndex, item });
              output.push(item);
            }
            output.sort((left, right) => {
              const leftIndex = left.type === 'message' ? textOutputIndex ?? 0 : [...toolCalls.entries()].find(([_, call]) => call.id === left.id)?.[0] ?? 0;
              const rightIndex = right.type === 'message' ? textOutputIndex ?? 0 : [...toolCalls.entries()].find(([_, call]) => call.id === right.id)?.[0] ?? 0;
              return leftIndex - rightIndex;
            });
            completed = { type: 'response.completed', response: { id: responseId, object: 'response', status: 'completed', output } };
          }
        }
      }
      if (done) break;
    }
    if (!finished && !signal.aborted) {
      const output: JsonObject[] = [];
      if (text) output.push({ id: `${responseId}_msg`, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] });
      for (const call of toolCalls.values()) output.push({ id: call.id, type: 'function_call', status: 'completed', call_id: call.id, name: call.name, arguments: call.arguments });
      completed = { type: 'response.completed', response: { id: responseId, object: 'response', status: 'completed', output } };
      finished = output.length > 0;
    }
    if (completed && !signal.aborted) {
      if (usage) completed.response.usage = chatUsageToResponsesUsage(usage);
      writeEvent(reply, 'response.completed', completed);
    }
  } finally {
    reader.releaseLock();
  }
  reply.raw.end(finished && !signal.aborted ? 'data: [DONE]\n\n' : undefined);
}


function rewriteSseFrame(frame: string, state: ReturnType<typeof createXaiRewriteState>): string[] {
  const data = frame.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('\n');
  if (!data) return [`${frame.replace(/\s*$/, '')}\n\n`];
  if (data === '[DONE]') return ['data: [DONE]\n\n'];
  let payload: JsonObject;
  try { payload = JSON.parse(data); } catch { return [`${frame.replace(/\s*$/, '')}\n\n`]; }
  return rewriteXaiEvent(payload, state).map(event => {
    const type = typeof event.type === 'string' ? event.type : '';
    return type ? `event: ${type}\ndata: ${JSON.stringify(event)}\n\n` : `data: ${JSON.stringify(event)}\n\n`;
  });
}

export async function forwardXaiStream(upstream: Response, reply: any, signal: AbortSignal, state: ReturnType<typeof createXaiRewriteState>): Promise<void> {
  if (!upstream.body) throw Error('上游未返回流式响应');
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const frames = buffer.split(/\r?\n\r?\n/);
      buffer = frames.pop() ?? '';
      for (const frame of frames) {
        for (const rewritten of rewriteSseFrame(frame, state)) reply.raw.write(rewritten);
      }
      if (done) break;
    }
    if (buffer.trim() && !signal.aborted) {
      for (const rewritten of rewriteSseFrame(buffer, state)) reply.raw.write(rewritten);
    }
  } finally {
    reader.releaseLock();
  }
  reply.raw.end();
}

// Normalize the outbound copy only. A resumed turn may contain several older
// image results, and a valid mixed result must keep its original order.
function addToolImageText(input: unknown) {
  if (!Array.isArray(input)) return;
  for (const item of input) {
    if (item?.type !== 'function_call_output' && item?.type !== 'custom_tool_call_output') continue;
    const parts: JsonObject[] = item.output;
    if (Array.isArray(parts) && parts.some(part => part?.type === 'input_image') &&
        !parts.some(part => part?.type === 'input_text' && typeof part.text === 'string' && part.text.trim())) {
      parts.unshift({ type: 'input_text', text: 'Image attached.' });
    }
  }
}

export const codexProviderProxyPlugin: FastifyPluginAsync = async app => {
  app.post<{ Params: { providerId: string }; Body: JsonObject }>('/codex-providers/:providerId/v1/responses', { bodyLimit: modelBodyLimit, errorHandler: modelBodyError }, async (request, reply) => {
    if (!isLoopback(request.raw.socket.remoteAddress)) return reply.code(403).send({ error: { message: '本机 Provider 代理仅允许本机访问', type: 'invalid_request_error' } });
    const providerId = request.params.providerId;
    const expected = deriveAgentSecret(`codex-responses-bridge:${providerId}`);
    const authorization = request.headers.authorization ?? '';
    if (authorization !== `Bearer ${expected}`) return reply.code(401).send({ error: { message: 'Provider 代理凭证无效', type: 'authentication_error' } });
    const provider = runtimeProviders('codex').find(item => item.id === providerId);
    const sharedKey=providerId.startsWith('_key_')||!!provider?.fields.upstreamId;
    if(sharedKey&&(!provider?.enabled||!Array.isArray(provider.fields.models)||!provider.fields.models.includes(request.body?.model)))
      return reply.code(403).send({error:{message:'Key 或模型不可用',type:'invalid_request_error'}});
    // An intermediate Responses envelope must not change a Messages client's
    // choice. Verify its target against the current declaration after auth.
    const messagesTarget = request.headers['x-octo-messages-target'];
    const selectedProtocol = provider && protocolSelector(provider.fields,messagesTarget ? 'messages' : 'responses')(request.body?.model);
    if (messagesTarget && (messagesTarget !== selectedProtocol ||
        (messagesTarget !== 'gemini' && messagesTarget !== 'responses')))
      return reply.code(409).send({error:{message:'模型协议已变化',type:'invalid_request_error'}});
    const cacheKey = request.body?.prompt_cache_key;
    const identity = modelSessionHeader(request.headers) ?? (typeof cacheKey === 'string' ? cacheKey.trim() : '');
    const scoped = identity ? keyDigest(JSON.stringify([providerId, request.body?.model, identity])) : undefined;
    const toolImageText = selectedProtocol === 'responses' && requiresToolImageText(String(provider?.fields.baseUrl), request.body?.model);
    if (toolImageText) addToolImageText(request.body.input);
    const trace = traceRoute(reply.raw,{agent:'responses',provider:'provider:'+providerId,model:request.body?.model,
      reason:toolImageText || isXaiResponsesHost(String(provider?.fields.baseUrl)) ? 'tool-schema'
        : provider && Array.isArray(provider.fields.models) && provider.fields.models.some(model =>
          protocolSelector(provider.fields,'responses')(model) !== 'responses') ? 'mixed-engine-catalog' : 'shared-engine-credential',
      session:identity,affinity:scoped,parent:request.headers['x-octo-model-request'],input:'responses',output:selectedProtocol ?? 'responses',payload:request.body ?? {}},
      (fields,message)=>request.log.info(fields,message));
    if (provider && selectedProtocol==='anthropic_messages') {
      const source = provider.enabled ? provider : undefined;
      const apiKey = sharedKey ? providerApiKey(providerId) : routeSecret(providerId);
      if (!source || typeof source.fields.baseUrl !== 'string' || !apiKey) return reply.code(404).send({ error: { message: 'Claude Provider 不可用', type: 'invalid_request_error' } });
      let body: JsonObject;
      try {
        if (!request.body || typeof request.body.model !== 'string' || (typeof request.body.input !== 'string' && !Array.isArray(request.body.input))) throw Error('Responses 请求无效');
        body = responsesToMessages(request.body);
      } catch (error) {
        return reply.code(400).send({ error: { message: error instanceof Error ? error.message : 'Responses 请求无效', type: 'invalid_request_error' } });
      }
      const controller = new AbortController();
      request.raw.socket.on('close', () => controller.abort());
      reply.raw.once('close', () => { if (!reply.raw.writableEnded) controller.abort(); });
      let timedOut = false;
      const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 120_000);
      timeout.unref();
      try {
        const url = messagesUrl(source.fields.baseUrl);
        ensureMessagesCache(url, body);
        const response = await fetch(url.href, {
          method: 'POST', headers: { ...(scoped && upstreamSessionHeaders(scoped)), 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json', accept: body.stream ? 'text/event-stream' : 'application/json' },
          body: JSON.stringify(body), redirect: 'error', signal: controller.signal,
        });
        trace?.response(response);
        if (!response.ok) return reply.code(response.status).send({ error: { message: `Claude 上游请求失败 (${response.status})`, type: 'upstream_error' } });
        if (body.stream) {
          if (!response.body) return reply.code(502).send({ error: { message: 'Claude 上游未返回流', type: 'upstream_error' } });
          reply.hijack();
          reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
          for await (const event of toCodexStream(response)) reply.raw.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          reply.raw.end('data: [DONE]\n\n');
          return reply;
        }
        return messagesResult(await response.json() as JsonObject);
      } catch (error) {
        if (controller.signal.aborted && !timedOut) return reply;
        request.log.warn({ err: error, providerId }, 'Codex to Claude protocol bridge failed');
        if (reply.raw.headersSent) {
          reply.raw.write(`event: response.failed\ndata: ${JSON.stringify({ type: 'response.failed', response: { object: 'response', status: 'failed', error: { code: timedOut ? 'upstream_timeout' : 'upstream_error', message: timedOut ? 'Claude 上游请求超时' : 'Claude 上游请求失败' } } })}\n\n`);
          reply.raw.end('data: [DONE]\n\n');
          return reply;
        }
        return reply.code(timedOut ? 504 : 502).send({ error: { message: timedOut ? 'Claude 上游请求超时' : 'Claude 上游请求失败', type: 'upstream_error' } });
      } finally { clearTimeout(timeout); }
    }
    const storedEndpoint = typeof provider?.fields.baseUrl === 'string' ? provider.fields.baseUrl : '';
    const native = providerId === 'native'
      ? (() => { try { return nativeCodexConnectionConfig(); } catch { return null; } })()
      : null;
    const nativeEndpoint = native?.baseUrl || '';
    const endpoint = isXaiResponsesHost(nativeEndpoint) ? nativeEndpoint : storedEndpoint;
    const gemini = selectedProtocol === 'gemini';
    const xaiResponses = !gemini && selectedProtocol !== 'chat_completions' && isXaiResponsesHost(endpoint);
    const responses = xaiResponses || (sharedKey && selectedProtocol === 'responses');
    if (!sharedKey && !xaiResponses && !gemini && (!provider || selectedProtocol !== 'chat_completions')) return reply.code(404).send({ error: { message: 'Provider 不存在或不需要协议转换', type: 'invalid_request_error' } });
    const envField = provider?.fields.envKey;
    const envKey = typeof envField === 'string' && envField
      ? envField
      : native?.envKey || '';
    const started = Date.now();
    // Only pass bounded, locally classified diagnostics to the managed client.
    const failure = (stage: string, status = 502, error?: unknown) => {
      const code = (error as {cause?:{code?:unknown}})?.cause?.code;
      const network = typeof code === 'string' && /^(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_(?:SOCKET|CONNECT_TIMEOUT))$/.test(code) ? code : undefined;
      request.log.warn({ providerId, stage, status, network, elapsed_ms: Date.now()-started }, 'Provider bridge failure');
      return reply.header('x-octo-provider-stage', stage);
    };
    const authFailure = (error: unknown, rejected = false) => failure(
      (error as {expiredGrant?:boolean})?.expiredGrant ? 'expired_grant' : rejected ? 'refresh_after_401' : 'authorization', 502, error);
    let grokAuth: { token: string; headers: Record<string, string> } | null = null;
    let geminiAuth: { token: string; projectId: string } | null = null;
    try {
      grokAuth = await grokSubscriptionUpstream(providerId, endpoint);
      if (gemini && isGeminiCodeAssist(endpoint)) geminiAuth = await geminiSubscriptionUpstream(providerId, endpoint);
    } catch (error) {
      return authFailure(error).code(502).send({ error: { message: '订阅凭证不可用', type: 'authentication_error' } });
    }
    if (gemini && isGeminiCodeAssist(endpoint) && !geminiAuth) return authFailure(null).code(502).send({ error: { message: 'Gemini 订阅凭证不可用', type: 'authentication_error' } });
    let apiKey = grokAuth?.token || geminiAuth?.token || providerApiKey(providerId) || (envKey ? process.env[envKey] ?? '' : '');
    if (!apiKey) return reply.code(502).send({ error: { message: 'Provider API Key 不可用', type: 'server_error' } });
    const controller = new AbortController();
    reply.raw.once('close', () => { if (!reply.raw.writableEnded) controller.abort(); });
    // Keep the same scoped identity if a reconnect moves the session ID
    // between a header and the body. Never pass native thread IDs through.
    const affinity = !gemini && !xaiResponses ? scoped : undefined;
    if (responses && affinity && typeof cacheKey === 'string') request.body.prompt_cache_key = affinity;
    const upstreamHeaders = (accept: string, token = apiKey) => ({
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept,
      ...(affinity && upstreamSessionHeaders(affinity)),
      ...(grokAuth?.headers ?? {}),
    });
    let refreshing = false,waitingForHeaders = false;
    const fetchUpstream = async (url: string, body: string, accept: string) => {
      waitingForHeaders = true;
      let response = await fetch(url, {
        method: 'POST',
        headers: upstreamHeaders(accept),
        body,
        redirect: 'error',
        signal: controller.signal,
      });
      waitingForHeaders = false;
      if (grokAuth && response.status === 401) {
        await response.body?.cancel().catch(() => {});
        refreshing = true;
        apiKey = (await refreshGrokCredential(providerId, { force: true })).accessToken;
        refreshing = false;
        waitingForHeaders = true;
        response = await fetch(url, {
          method: 'POST',
          headers: upstreamHeaders(accept, apiKey),
          body,
          redirect: 'error',
          signal: controller.signal,
        });
      }
      waitingForHeaders = false;
      trace?.response(response);
      return response;
    };
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, xaiResponses || gemini ? 600_000 : 120_000);
    timeout.unref();
    try {
      if (gemini) {
        let geminiBody: JsonObject;
        try { geminiBody = responsesRequestToGemini(request.body); }
        catch (error) {
          return reply.code(400).send({ error: { message: error instanceof Error ? error.message : 'Responses 请求无效', type: 'invalid_request_error' } });
        }
        const stream = request.body.stream === true;
        const model = String(request.body.model);
        const sendGemini = async (token: string) => fetch(geminiAuth ? codeAssistUrl(stream ? 'streamGenerateContent' : 'generateContent', stream) : geminiGenerateUrl(endpoint, model, stream), {
          method: 'POST',
          headers: geminiAuth
            ? { authorization: `Bearer ${token}`, accept: stream ? 'text/event-stream' : 'application/json', 'content-type': 'application/json' }
            : geminiHeaders(endpoint, token, stream ? 'text/event-stream' : 'application/json'),
          body: JSON.stringify(geminiAuth ? codeAssistRequest(model, geminiAuth.projectId, geminiBody) : geminiBody),
          redirect: 'error',
          signal: controller.signal,
        });
        waitingForHeaders = true;
        let upstream = await sendGemini(apiKey);
        trace?.response(upstream);
        waitingForHeaders = false;
        if (geminiAuth && upstream.status === 401) {
          await upstream.body?.cancel().catch(() => {});
          refreshing = true;
          apiKey = (await refreshGeminiCredential(providerId, { force: true })).accessToken;
          refreshing = false;
          waitingForHeaders = true;
          upstream = await sendGemini(apiKey);
          waitingForHeaders = false;
        }
        if (!upstream.ok) {
          failure('upstream', upstream.status);
          const detail = await geminiErrorDetail(upstream);
          return reply.code(upstream.status).send({ error: {
            message: `上游 Gemini 请求失败 (${upstream.status}${detail ? `: ${detail}` : ''})`,
            type: 'upstream_error',
          } });
        }
        if (stream) {
          reply.hijack();
          reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
          await forwardGeminiStream(geminiAuth ? unwrapCodeAssistStream(upstream) : upstream, reply, controller.signal, model);
          return reply;
        }
        try {
          const payload = await upstream.json() as JsonObject;
          return geminiResultToResponse(geminiAuth ? unwrapCodeAssistPayload(payload) : payload, model);
        } catch (error) {
          return failure('bridge').code(502).send({ error: { message: error instanceof Error ? error.message : '上游 Gemini 请求失败', type: 'upstream_error' } });
        }
      }
      if (responses) {
        const state = xaiResponses ? createXaiRewriteState() : null;
        const upstream = await fetchUpstream(
          providerApiUrl(endpoint, 'responses'),
          JSON.stringify(state ? adaptXaiResponsesBody(request.body, state) : request.body),
          request.body.stream ? 'text/event-stream' : 'application/json',
        );
        if (!upstream.ok || !upstream.body) {
          const status = upstream.ok ? 502 : upstream.status;
          const detail = status === 413
            ? (await providerErrorDetail(upstream)) === modelPayloadError.error.code
              ? modelPayloadError.error.message
              : '上游拒绝了过大的请求，请压缩对话历史或减少图片后再发送。'
            : status === 400 || (xaiResponses && status >= 400 && status < 500)
            ? await providerErrorDetail(upstream) : null;
          await upstream.body?.cancel().catch(() => {});
          failure(upstream.ok ? 'empty' : 'upstream', status);
          return reply.code(status).send({ error: {
            message: `上游 Responses 请求失败 (${status}${detail ? `: ${detail}` : ''})`,
            type: 'upstream_error',
          } });
        }
        if (!state) {
          const { Readable } = await import('node:stream');
          return reply.type(request.body.stream ? 'text/event-stream' : 'application/json')
            .send(Readable.fromWeb(upstream.body as any));
        }
        if (request.body.stream) {
          reply.hijack();
          reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
          await forwardXaiStream(upstream, reply, controller.signal, state);
          return reply;
        }
        return restoreXaiResponsesPayload(await upstream.json() as JsonObject, state);
      }
      const chat = responsesRequestToChat(request.body);
      if (affinity) chat.prompt_cache_key = affinity;
      const sendChat = () => fetchUpstream(
        providerApiUrl(endpoint, 'chat/completions'),
        JSON.stringify(chat),
        chat.stream ? 'text/event-stream' : 'application/json',
      );
      let upstream = await sendChat();
      // Retry only an explicit option rejection, before forwarding any output.
      if ((chat.stream_options || chat.prompt_cache_key) && [400, 422].includes(upstream.status)
          && await dropRejectedChatOptions(upstream.clone(), chat)) {
        await upstream.body?.cancel().catch(() => {});
        upstream = await sendChat();
      }
      if (!upstream.ok) {
        failure('upstream', upstream.status);
        const detail = [400, 401, 403].includes(upstream.status)
          ? await providerErrorDetail(upstream)
          : null;
        return reply.code(upstream.status).send({ error: {
          message: `上游 Chat Completions 请求失败 (${upstream.status}${detail ? `: ${detail}` : ''})`,
          type: 'upstream_error',
        } });
      }
      if (request.body.stream) {
        reply.hijack();
        reply.raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
        await forwardStream(upstream, reply, controller.signal);
        return reply;
      }
      return chatCompletionToResponse(await upstream.json() as JsonObject);
    } catch (error) {
      clearTimeout(timeout);
      if (timedOut && !reply.raw.headersSent)
        return failure('timeout',504).code(504).send({error:{type:'upstream_error',message:'上游请求超时'}});
      if (controller.signal.aborted) return reply;
      if (reply.raw.headersSent) {
        reply.raw.end();
        return reply;
      }
      if (refreshing) return authFailure(error, true).code(502).send({error:{type:'authentication_error',message:'订阅凭证刷新失败'}});
      failure(waitingForHeaders ? 'connection' : 'bridge',502,error);
      return reply.code(502).send({ error: { message: gemini ? '上游 Gemini 请求失败' : responses ? '上游 Responses 请求失败' : '上游 Chat Completions 请求失败', type: 'upstream_error' } });
    } finally {
      clearTimeout(timeout);
    }
  });
};

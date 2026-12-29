import {isClientSource,runAiClient,type ModelResponseFormat} from '../ai-source.js';
import type { AiConfig } from './config.js';

export interface ToolCall { id: string; type: 'function'; function: { name: string; arguments: string } }
export interface ModelMessage { role: 'system' | 'user' | 'assistant' | 'tool'; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string }
export interface ModelTool { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } }
export interface ModelUsage { prompt_tokens: number; completion_tokens: number | null; cached_tokens: number | null; cache_miss_tokens: number | null }

function modelUsage(value: any): ModelUsage | undefined {
  const count = (value: unknown): number | null => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const prompt = count(value?.prompt_tokens);
  if (prompt === null) return;
  const cached = count(value?.prompt_cache_hit_tokens) ?? count(value?.prompt_tokens_details?.cached_tokens);
  return {prompt_tokens: prompt, completion_tokens: count(value?.completion_tokens), cached_tokens: cached,
    cache_miss_tokens: count(value?.prompt_cache_miss_tokens) ?? (cached !== null && cached <= prompt ? prompt - cached : null)};
}

export class ModelRequestError extends Error {
  constructor(message: string, public reachable: boolean, public httpStatus?: number) { super(message); }
}

export function modelApiUrl(endpoint: string, path: 'models' | 'chat/completions'): string {
  const url = new URL(endpoint);
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(?:chat\/completions|models)$/, '') + '/' + path;
  return url.toString();
}

/** Share authentication, URL rules, bounds and error redaction with configuration probes. */
async function requestModelResponse(config: AiConfig, path: 'models' | 'chat/completions', body?: unknown, signal?: AbortSignal) {
  const abort = AbortSignal.any([AbortSignal.timeout(config.timeout_ms), ...(signal ? [signal] : [])]);
  let response: Response;
  try {
    response = await fetch(modelApiUrl(config.endpoint, path), {
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), Authorization: `Bearer ${config.api_key}` },
      ...(body === undefined ? {} : {body: JSON.stringify(body)}), signal: abort,
    });
  } catch {
    throw new ModelRequestError(abort.aborted ? '模型请求超时或已取消' : '无法连接模型接口，请检查地址、网络和 TLS 配置', false);
  }
  if (!response.ok) {
    await response.body?.cancel();
    const hint = response.status === 401 || response.status === 403 ? '，请检查 API Key 和模型权限'
      : response.status === 404 ? '，请检查 API 地址及该接口是否受支持'
      : response.status === 429 ? '，请检查额度或稍后重试' : '';
    throw new ModelRequestError(`模型请求失败 (HTTP ${response.status})${hint}`, true, response.status);
  }
  return {response, abort};
}

async function readModelJson(response: Response, abort: AbortSignal): Promise<any> {
  const reader = response.body?.getReader();
  if (!reader) throw new ModelRequestError('模型返回了空响应', true);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024 * 1024) {
        await reader.cancel();
        throw new ModelRequestError('模型响应超过大小限制', true);
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ModelRequestError) throw error;
    throw new ModelRequestError(abort.aborted ? '模型响应超时或已取消' : '读取模型响应失败', true);
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new ModelRequestError('模型返回了无效 JSON，请检查 API 地址', true); }
}

export async function requestModelJson(config: AiConfig, path: 'models' | 'chat/completions', body?: unknown, signal?: AbortSignal): Promise<any> {
  const {response, abort} = await requestModelResponse(config, path, body, signal);
  return readModelJson(response, abort);
}

async function requestStreamedChat(config: AiConfig, body: Record<string, unknown>, signal: AbortSignal | undefined, onContent: (content: string) => void): Promise<any> {
  let upstream;
  try { upstream = await requestModelResponse(config, 'chat/completions', {...body, stream: true, stream_options: {include_usage: true}}, signal); }
  catch (error) {
    // Only fall back when streaming was explicitly rejected, before any output.
    // Never retry a partially received turn or execute incomplete tool arguments.
    if (!(error instanceof ModelRequestError) || ![400, 415, 422].includes(error.httpStatus || 0)) throw error;
    const data = await requestModelJson(config, 'chat/completions', body, signal);
    if (typeof data?.choices?.[0]?.message?.content === 'string') onContent(data.choices[0].message.content);
    return data;
  }
  const {response, abort} = upstream;
  if (!response.headers.get('content-type')?.includes('text/event-stream')) {
    const data = await readModelJson(response, abort);
    if (typeof data?.choices?.[0]?.message?.content === 'string') onContent(data.choices[0].message.content);
    return data;
  }
  const reader = response.body?.getReader();
  if (!reader) throw new ModelRequestError('模型返回了空响应', true);
  const decoder = new TextDecoder();
  let buffer = '', content = '', size = 0, finished = false, doneMarker = false;
  let usage: unknown;
  const calls = new Map<number, ToolCall>();
  const event = (frame: string) => {
    const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data) return;
    if (data.trim() === '[DONE]') {doneMarker = true; return;}
    let payload: any;
    try { payload = JSON.parse(data); } catch { throw new ModelRequestError('模型流返回了无效 JSON', true); }
    if (payload.error) throw new ModelRequestError('模型流报告请求失败', true);
    if (payload.usage) usage = payload.usage;
    const choice = payload.choices?.[0];
    if (!choice) return;
    const delta = choice.delta || {};
    if (delta.content != null && typeof delta.content !== 'string') throw new ModelRequestError('模型流回复格式无效', true);
    if (delta.content) {
      content += delta.content;
      if (content.length > 16000) throw new ModelRequestError('模型回复超过大小限制', true);
      onContent(content);
    }
    if (delta.tool_calls != null && !Array.isArray(delta.tool_calls)) throw new ModelRequestError('模型流工具调用格式无效', true);
    for (const fragment of delta.tool_calls || []) {
      const index = fragment.index;
      if (!Number.isInteger(index) || index < 0 || index >= 8) throw new ModelRequestError('模型流工具调用数量或索引无效', true);
      const call = calls.get(index) || {id: '', type: 'function', function: {name: '', arguments: ''}};
      if (fragment.type != null && fragment.type !== 'function') throw new ModelRequestError('模型流工具类型无效', true);
      for (const value of [fragment.id, fragment.function?.name, fragment.function?.arguments]) {
        if (value != null && typeof value !== 'string') throw new ModelRequestError('模型流工具调用格式无效', true);
      }
      call.id += fragment.id || '';
      call.function.name += fragment.function?.name || '';
      call.function.arguments += fragment.function?.arguments || '';
      if (call.id.length > 200 || call.function.name.length > 200 || call.function.arguments.length > 64000) throw new ModelRequestError('模型流工具参数超过大小限制', true);
      calls.set(index, call);
    }
    if (choice.finish_reason != null) {
      if (!['stop', 'tool_calls'].includes(choice.finish_reason)) throw new ModelRequestError('模型回复被截断或过滤，请调整模型配置后重试', true);
      finished = true;
    }
  };
  try {
    while (!doneMarker) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1024 * 1024) throw new ModelRequestError('模型流响应超过大小限制', true);
      buffer = (buffer + decoder.decode(value, {stream: true})).replace(/\r\n/g, '\n');
      let boundary: number;
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
        event(frame);
        if (doneMarker) break;
      }
    }
    if (!doneMarker) {
      buffer += decoder.decode();
      if (buffer.trim()) event(buffer);
    }
    if (!finished) throw new ModelRequestError('模型流提前断开，本轮回复尚未完成', true);
  } catch (error) {
    if (error instanceof ModelRequestError) throw error;
    throw new ModelRequestError(abort.aborted ? '模型响应超时或已取消' : '读取模型流失败', true);
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
  return {usage, choices: [{message: {content: content || null, ...(calls.size ? {tool_calls: [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call)} : {})}}]};
}

export async function callModel(config: AiConfig, messages: ModelMessage[], tools?: ModelTool[], signal?: AbortSignal, options?: {maxTokens?: number; fastDraft?:boolean; onContent?: (content: string) => void; onUsage?: (usage: ModelUsage) => void; userId?: string; toolChoice?: 'auto' | 'none'; responseFormat?: ModelResponseFormat}): Promise<ModelMessage> {
  if (!config.enabled) throw new Error('辅助模型尚未启用');
  if (!isClientSource(config.source) && (!config.api_key || !config.endpoint || !config.model))
    throw new Error('辅助模型配置不完整');
  if(isClientSource(config.source)){const response=await runAiClient(config.source!,{messages:messages,tools,model:config.model,tool_choice:options?.toolChoice,response_format:options?.responseFormat},config.timeout_ms,signal,undefined,{fastDraft:options?.fastDraft});if(response.content)options?.onContent?.(response.content);return response;}
  const body = {
    model: config.model, messages: messages,
    ...(options?.responseFormat ? {response_format: options.responseFormat} : {}),
    ...(tools?.length ? { tools, tool_choice: options?.toolChoice ?? 'auto', parallel_tool_calls: false } : {}),
    max_tokens: options?.maxTokens ?? 2400,
  };
  const data = options?.onContent ? await requestStreamedChat(config, body, signal, options.onContent)
    : await requestModelJson(config, 'chat/completions', body, signal);
  const message = data?.choices?.[0]?.message;
  const usage = modelUsage(data?.usage);
  if (usage) options?.onUsage?.(usage);
  if (!message || (message.content != null && typeof message.content !== 'string')) throw new ModelRequestError('模型没有返回有效回复', true);
  if (message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length > 8 || message.tool_calls.some((call: any) =>
    typeof call?.id !== 'string' || call.id.length > 200 || call.type !== 'function' || typeof call.function?.name !== 'string' || typeof call.function?.arguments !== 'string' || call.function.arguments.length > 64000))) {
    throw new ModelRequestError('模型返回的工具调用无效', true);
  }
  if (!message.content?.trim() && !message.tool_calls?.length) throw new ModelRequestError('模型返回了空回复', true);
  return { role: 'assistant', content: message.content?.slice(0, 16000) || null, ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}) };
}

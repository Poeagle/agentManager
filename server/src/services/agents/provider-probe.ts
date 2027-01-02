import { openAiBaseUrl } from './model-routing.js';
import { recordApiReceipt } from './gateway-receipts.js';
import { keyInventory, walletIdentity } from './api-keys.js';
import { modelReceipt } from './response-usage.js';
import { isModelId } from './api-validation.js';
import { detectedModelMetadata } from './provider-pricing.js';
import { geminiCollectionUrl, geminiErrorDetail, geminiGenerateUrl, geminiHeaders, geminiModelId, geminiUsage, isGeminiHost } from './gemini-bridge.js';
import type {
  AgentModelMetadata,
  AgentProviderDetection,
} from './types.js';

export const apiKeyProbe = { detect: detectProviderProtocol };

export type ProviderWireApi = 'responses' | 'chat_completions' | 'gemini';

type DetectedModel = AgentModelMetadata & {
  provider?: string;
  model: string;
  name: string;
  description?: string;
  efforts?: Array<{ value: string; description: string }>;
};

function trimEndpoint(endpoint: string): string {
  return endpoint.trim().replace(/\/+$/, '');
}

function badRequestDetail(code: unknown, message: unknown): string | null {
  // Providers can echo private prompts, tool arguments and identifiers in validation errors.
  if (typeof message === 'string' && /tool_calls?.*must be followed by|tool_call_id.*(?:missing|did not have|not found)|must be a response to.*tool_calls/i.test(message)) {
    return '工具调用与结果未配对';
  }
  if (code === 'unsupported_input') return '请检查输入内容和工具调用历史';
  if (code === 'unsupported_tools') return '请检查工具类型和执行方式';
  if (code === 'unsupported_parameter') return '请检查请求参数，使用无状态请求';
  if (code === 'context_length_exceeded' || code === 'invalid_tool_calls' || code === 'invalid_request_error') return code;
  return null;
}

type ProviderErrorFields = {
  code: unknown;
  message: unknown;
  param: unknown;
};

function safeErrorCode(code: unknown): string | null {
  return typeof code === 'string' && /^[a-z0-9_-]{1,64}$/i.test(code) ? code : null;
}

async function readProviderErrorText(response: Response): Promise<string> {
  if (!response.body) return '';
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
    return '';
  } finally {
    // Cancelling a cloned response may wait for its other reader.
    void reader.cancel().catch(() => {});
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

// A successful generation may carry a bounded usage summary. Bodies past the
// cap are dropped instead of buffered.
async function readProbeJson(response: Response, limit: number): Promise<unknown> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < limit) {
      const { value, done } = await reader.read();
      if (value?.byteLength) {
        const chunk = value.subarray(0, limit - size);
        chunks.push(chunk);
        size += chunk.byteLength;
        if (chunk.byteLength !== value.byteLength) return null;
      }
      if (done || !value?.byteLength) break;
    }
  } catch {
    return null;
  } finally {
    void reader.cancel().catch(() => {});
  }
  try {
    return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
  } catch { return null; }
}

export async function readProviderErrorFields(response: Response): Promise<ProviderErrorFields | null> {
  const text = await readProviderErrorText(response);
  try {
    const body = JSON.parse(text) as {
      error?: { code?: unknown; message?: unknown; param?: unknown } | string;
      code?: unknown;
      message?: unknown;
      param?: unknown;
    };
    const error = typeof body.error === 'object' && body.error ? body.error : body;
    return {
      code: error.code,
      message: typeof body.error === 'string' ? body.error : error.message,
      param: error.param,
    };
  } catch {
    // Don't match fields in echoed request JSON, including a truncated response.
    if (!text || /^\s*[\[{]/.test(text)) return null;
    return { message: text, code: undefined, param: undefined };
  }
}

export async function providerErrorDetail(response: Response): Promise<string | null> {
  const error = await readProviderErrorFields(response);
  if (!error) return null;
  if (response.status === 400) return badRequestDetail(error.code, error.message);
  return safeErrorCode(error.code);
}

export function providerWireApi(value: unknown): ProviderWireApi {
  return value === 'chat_completions' || value === 'gemini' ? value : 'responses';
}

export function providerApiUrl(
  endpoint: string,
  path: 'models' | 'responses' | 'chat/completions',
): string {
  const url = new URL(openAiBaseUrl(trimEndpoint(endpoint)));
  const suffix = path === 'chat/completions' ? '/chat/completions' : `/${path}`;
  const knownSuffixes = ['/chat/completions', '/responses', '/models'];
  for (const known of knownSuffixes) {
    if (url.pathname.endsWith(known)) {
      url.pathname = url.pathname.slice(0, -known.length);
      break;
    }
  }
  url.pathname = `${url.pathname.replace(/\/+$/, '')}${suffix}`;
  return url.toString();
}

function providerErrorBody(value: string): string {
  try {
    const parsed = JSON.parse(value) as {
      error?: { message?: unknown; code?: unknown } | string;
      message?: unknown;
    };
    const error = parsed.error;
    const message = typeof error === 'string'
      ? error
      : typeof error?.message === 'string'
        ? error.message
        : typeof parsed.message === 'string'
          ? parsed.message
          : value;
    return String(message).replace(/\s+/g, ' ').trim().slice(0, 500);
  } catch {
    return value.replace(/\s+/g, ' ').trim().slice(0, 500);
  }
}

export async function probeProviderModels(
  endpoint: string,
  apiKey: string,
): Promise<DetectedModel[]> {
  return (await probeDirectory(endpoint,apiKey)).models;
}

async function probeDirectory(endpoint:string,apiKey:string) {
  const modelsUrl=providerApiUrl(endpoint,'models');
  const response = await fetch(modelsUrl, {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    const code = response.status === 401 || response.status === 403
      ? await providerErrorDetail(response)
      : null;
    throw Error(`模型探测失败 (${response.status}${code ? `: ${code}` : ''})`);
  }
  const body = await response.json() as { data?: Array<Record<string, unknown>> };
  if (!Array.isArray(body.data)) throw Error('模型列表格式无效');
  const models = body.data.flatMap(item => typeof item?.id === 'string' && item.id.trim()
    ? [{
        model: item.id.trim(),
        name: typeof item.name === 'string' ? item.name : item.id.trim(),
        ...detectedModelMetadata(item.id.trim(), endpoint, item),
      }]
    : []);
  // The model gateway declares its protocol. A synthetic generation here
  // would count against the user's daily limit even on a failed probe.
  const protocol=body.data[0]?.protocol;
  const declared = new URL(modelsUrl).pathname==='/api/v1/models' &&
    body.data.every(item=>item?.owned_by==='gateway'&&item.protocol===protocol)
    ? protocol==='responses'?'responses':protocol==='chat/completions'?'chat_completions':undefined
    :undefined;
  return {models,declared} as const;
}

const STOP_PROBE_STATUSES = new Set([401, 402, 403, 429]);
const PROBE_OUTPUT_TOKENS = 8;
const PROBE_OUTPUT_TOKEN_CEILING = 64;
const OUTPUT_TOKEN_PARAM = /^(max_output_tokens|max_tokens|max_completion_tokens)$/;

type ProbeFailure = { status: number; code: string | null; reason?: string };
type ProbeReceipt = { model: string; at: number; tokens: NonNullable<ReturnType<typeof modelReceipt>> };
// A new Key can be tested before it has a route. Keep only counters and a
// process-local equality token, never the credential or the generation body.
const pendingProbes = new Map<ProbeReceipt, string>();
const probeIdentity = (url: string, key: string) => url + ' ' + walletIdentity(url, key);
export function reconcileProbes(address: string, key: string, receipt?: ProbeReceipt) {
  if (!receipt && !pendingProbes.size) return;
  const parsed = new URL(address);
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return;
  const url = parsed.href.replace(/\/+$/, '');
  const identity = probeIdentity(url, key);
  const route = keyInventory().bySecret(url, key)?.[0]?.route;
  const cutoff = Date.now() - 30 * 60_000;
  if (receipt) pendingProbes.set(receipt, identity);
  for (const [item, token] of pendingProbes) {
    if (item.at < cutoff) pendingProbes.delete(item);
    else if (route && identity === token) {
      recordApiReceipt('provider:' + route, item.at, '上游探测', undefined, item.model, item.tokens, undefined, undefined, undefined, {origin:'系统探测'});
      pendingProbes.delete(item);
    }
  }
  if (pendingProbes.size > 256) pendingProbes.delete(pendingProbes.keys().next().value!);
}

async function collectProbeUsage(response: Response, model: string, at: number, protocol: ProviderWireApi, endpoint: string, apiKey: string) {
  const body = await readProbeJson(response, 64 * 1024) as { usage?: unknown; usageMetadata?: unknown } | null;
  const tokens = modelReceipt(protocol === 'gemini' ? geminiUsage(body?.usageMetadata) : body?.usage);
  if (tokens) reconcileProbes(endpoint, apiKey, { model, at, tokens });
}

type ProbeRouteResult = { ok: boolean; failure: ProbeFailure | null };

function probeRequestBody(chat: boolean, model: string, tokens: number) {
  return chat
    ? { model, messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: tokens, stream: false }
    : { model, input: 'Reply with OK.', max_output_tokens: tokens, stream: false };
}

function outputTokenFloor(error: ProviderErrorFields, sent: number): number | null {
  const message = typeof error.message === 'string' ? error.message : '';
  const param = typeof error.param === 'string' ? error.param : '';
  if (param && !OUTPUT_TOKEN_PARAM.test(param)) return null;
  const namesTokenField = OUTPUT_TOKEN_PARAM.test(param) || /\bmax_(?:output_|completion_)?tokens\b/.test(message);
  if (!namesTokenField) return null;
  const minimumSignal = error.code === 'integer_below_min_value'
    || /below minimum|too small|at least|不少于|至少|不能小于|大于等于/.test(message);
  if (!minimumSignal) return null;
  const match = message.match(/(?:>=|至少为?|不少于|不能小于|大于等于|at least|minimum(?:\s+(?:value|is))?(?:\s+of)?)\s*(\d{1,6})/i);
  if (!match) return null;
  const value = Number(match[1]);
  if (!Number.isInteger(value) || value <= sent) return null;
  return value;
}

function describeProbeFailure(route: 'Responses' | 'Chat Completions' | 'Gemini', failure: ProbeFailure | null): string {
  if (!failure || failure.status === 0) return `${route} 请求未完成`;
  const code = failure.code ? `: ${failure.code}` : '';
  const reason = failure.reason ? `，${failure.reason}` : '';
  return `${route} ${failure.status}${code}${reason}`;
}

async function probeGenerationRoute(
  endpoint: string,
  apiKey: string,
  model: string,
  protocol: ProviderWireApi,
): Promise<ProbeRouteResult> {
  const chat = protocol === 'chat_completions';
  // This endpoint returns a bare 400 below its Responses output floor.
  const url = providerApiUrl(endpoint, chat ? 'chat/completions' : 'responses');
  let tokens = url === 'https://xindu.xyz/v1/responses' ? 16 : PROBE_OUTPUT_TOKENS;
  let failure: ProbeFailure = { status: 0, code: null };
  // Retry once at the stated floor, and never above the ceiling.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response: Response;
    const at = Date.now();
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(probeRequestBody(chat, model, tokens)),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      return { ok: false, failure: { status: 0, code: null } };
    }
    if (response.ok) {
      await collectProbeUsage(response, model, at, protocol, endpoint, apiKey);
      return { ok: true, failure: null };
    }
    if (STOP_PROBE_STATUSES.has(response.status)) {
      return { ok: false, failure: { status: response.status, code: await providerErrorDetail(response) } };
    }
    const errorBody = response.status === 400 || response.status === 422
      ? await readProviderErrorFields(response)
      : null;
    if (!errorBody) await response.body?.cancel().catch(() => {});
    const floor = errorBody ? outputTokenFloor(errorBody, tokens) : null;
    const code = safeErrorCode(errorBody?.code)
      ?? (response.status === 400 && errorBody ? badRequestDetail(errorBody.code, errorBody.message) : null);
    if (floor && floor > PROBE_OUTPUT_TOKEN_CEILING) {
      return {
        ok: false,
        failure: {
          status: response.status,
          code,
          reason: `输出下限 ${floor} 超过探测上限 ${PROBE_OUTPUT_TOKEN_CEILING}`,
        },
      };
    }
    failure = { status: response.status, code };
    if (floor && attempt === 0) {
      tokens = floor;
      continue;
    }
    return { ok: false, failure };
  }
  return { ok: false, failure };
}

function geminiTokenFloor(message: string, sent: number): number | null {
  if (!/maxOutputTokens|output tokens/i.test(message)) return null;
  const values = [...message.matchAll(/\d{1,6}/g)].map(match => Number(match[0])).filter(value => value > sent);
  return values.length ? values[0] : null;
}

async function readGeminiMessage(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  try {
    const body = JSON.parse(text.slice(0, 4096)) as { error?: { message?: unknown } };
    return typeof body.error?.message === 'string' ? body.error.message : '';
  } catch {
    return '';
  }
}

export async function probeGeminiModels(endpoint: string, apiKey: string): Promise<DetectedModel[]> {
  const response = await fetch(geminiCollectionUrl(endpoint), {
    headers: geminiHeaders(endpoint, apiKey, 'application/json'),
    redirect: 'error',
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    const code = response.status === 401 || response.status === 403 ? await geminiErrorDetail(response) : null;
    throw Error(`模型探测失败 (${response.status}${code ? `: ${code}` : ''})`);
  }
  const body = await response.json() as { models?: Array<Record<string, unknown>> };
  if (!Array.isArray(body.models)) throw Error('模型列表格式无效');
  return body.models.flatMap(item => {
    if (typeof item?.name !== 'string') return [];
    const methods = item.supportedGenerationMethods;
    if (Array.isArray(methods) && !methods.includes('generateContent')) return [];
    let model = '';
    try { model = geminiModelId(item.name); } catch { return []; }
    return [{
      model,
      name: typeof item.displayName === 'string' && item.displayName.trim() ? item.displayName : model,
      ...detectedModelMetadata(model, endpoint, item),
    }];
  });
}

async function probeGeminiGeneration(endpoint: string, apiKey: string, model: string): Promise<ProbeRouteResult> {
  let tokens = PROBE_OUTPUT_TOKENS;
  let failure: ProbeFailure = { status: 0, code: null };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response: Response;
    const at = Date.now();
    try {
      response = await fetch(geminiGenerateUrl(endpoint, model, false), {
        method: 'POST',
        headers: geminiHeaders(endpoint, apiKey, 'application/json'),
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }],
          generationConfig: { maxOutputTokens: tokens },
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      return { ok: false, failure: { status: 0, code: null } };
    }
    if (response.ok) {
      await collectProbeUsage(response, model, at, 'gemini', endpoint, apiKey);
      return { ok: true, failure: null };
    }
    if (response.status === 401 || response.status === 403) {
      const code = await geminiErrorDetail(response);
      throw Object.assign(Error(`模型请求被上游拒绝 (${response.status}${code ? `: ${code}` : ''})`), { statusCode: 502 });
    }
    const message = response.status === 400 ? await readGeminiMessage(response) : '';
    const floor = message ? geminiTokenFloor(message, tokens) : null;
    if (floor && floor > PROBE_OUTPUT_TOKEN_CEILING) {
      return { ok: false, failure: { status: response.status, code: 'max_output_tokens', reason: `输出下限 ${floor} 超过探测上限 ${PROBE_OUTPUT_TOKEN_CEILING}` } };
    }
    failure = { status: response.status, code: floor ? 'max_output_tokens' : null };
    if (floor && attempt === 0) {
      tokens = floor;
      continue;
    }
    return { ok: false, failure };
  }
  return { ok: false, failure };
}

export async function detectGeminiProtocol(endpoint: string, apiKey: string): Promise<AgentProviderDetection> {
  const models = await probeGeminiModels(endpoint, apiKey);
  if (!models.length) throw Error('Provider 未返回可用模型，无法确认接口模式');
  const model = models[0].model;
  const generated = await probeGeminiGeneration(endpoint, apiKey, model);
  if (!generated.ok) {
    throw Object.assign(
      Error(`模型 ${model} 已列出，但 Gemini generateContent 无法完成最小生成请求（${describeProbeFailure('Gemini', generated.failure)}）`),
      { statusCode: 409 },
    );
  }
  return { protocol: 'gemini', models };
}

function canTryGemini(error: unknown): boolean {
  return error instanceof Error && /模型列表格式无效|模型探测失败 \(404\)/.test(error.message);
}

type ProbeAttempt = { route: 'Responses' | 'Chat Completions'; failure: ProbeFailure };

export class GenerationProbeError extends Error {
  constructor(message: string, readonly statusCode: number, readonly modelIds: string[], readonly hint: string) {
    super(message);
  }
}

function generationError(directory: string[], key: string, model: string, attempts: ProbeAttempt[], selected: boolean) {
  const last = attempts[attempts.length - 1].failure;
  const denied = STOP_PROBE_STATUSES.has(last.status);
  const detail = attempts.map(({route, failure}) => describeProbeFailure(route, failure)).join('，');
  const message = selected || denied
    ? `模型请求被上游拒绝 (${last.status}${last.code ? ': ' + last.code : ''})`
    : `模型 ${model} 已列出，但 Responses 与 Chat Completions 均无法完成最小生成请求（${detail}）`;
  // Never include arbitrary provider error codes, messages or credentials in dashboard diagnostics.
  const statuses = attempts.map(({route, failure}) => describeProbeFailure(route, {...failure, code:null})).join('，');
  const advice = last.code === 'qq_bind_required' ? '上游要求先绑定 QQ'
    : last.code === 'insufficient_quota' ? '上游报告额度不足'
    : last.status === 401 ? '请核对生成接口的认证信息'
    : last.status === 402 ? '请检查可用余额'
    : last.status === 403 ? '请检查模型调用权限和账号限制'
    : last.status === 429 ? '请检查速率限制和额度'
    : '请核对协议或选择其他模型重试';
  const ids = directory.filter(id => isModelId(id) && (!key || !id.includes(key))).slice(0, 4096);
  const name = ids.includes(model) ? '，最后验证的模型为 ' + model : '';
  return new GenerationProbeError(message, denied ? 502 : 409, ids,
    `已读取模型列表，但生成验证失败${name}（${statuses}）。${advice}。`);
}

/** A directory may include non-chat models or models outside the key's group. */
export async function detectProviderProtocol(
  endpoint: string,
  apiKey: string,
  selected?: ProviderWireApi,
  probeModel?: string,
): Promise<AgentProviderDetection> {
  if (probeModel && (selected === 'gemini' || (!selected && isGeminiHost(endpoint)))) throw Error('指定验证模型仅支持 Responses 和 Chat Completions');
  if (selected === 'gemini' || (!selected && isGeminiHost(endpoint))) return detectGeminiProtocol(endpoint, apiKey);
  let models: DetectedModel[];
  try {
    const directory=await probeDirectory(endpoint,apiKey);
    models=directory.models;
    if(!selected && models.length && directory.declared) {
      if(probeModel && !models.some(m=>m.model===probeModel))throw Error('验证模型不在当前模型列表中');
      return {protocol:directory.declared,models};
    }
  } catch (error) {
    if (!selected && !probeModel && canTryGemini(error)) return detectGeminiProtocol(endpoint, apiKey);
    throw error;
  }
  if (!models.length) throw Error('Provider 未返回可用模型，无法确认接口模式');
  const ids = [...new Set(models.map(m => m.model))];
  if (probeModel && !ids.includes(probeModel)) throw Error('验证模型不在当前模型列表中');
  const textModels = ids.filter(id => !/(?:^|[-_/:])(?:embeddings?|rerank|whisper|tts|image|moderation|dall-e)(?:[-_/:]|$)/i.test(id));
  const candidates = probeModel ? [probeModel] : (textModels.length ? textModels : ids).slice(0, 3);
  const routes = selected ? [selected] : ['responses', 'chat_completions'] as const;
  for (const model of candidates) {
    const attempts: ProbeAttempt[] = [];
    for (const protocol of routes) {
      const result = await probeGenerationRoute(endpoint, apiKey, model, protocol);
      if (result.ok) {
        // New keys default to the first model. Keep all other entries in directory order.
        const first = models.find(m => m.model === model)!;
        return { protocol, models: [first, ...models.filter(m => m.model !== model)] };
      }
      const failure = result.failure!;
      attempts.push({route: protocol === 'responses' ? 'Responses' : 'Chat Completions', failure});
      if (STOP_PROBE_STATUSES.has(failure.status)) break;
    }
    // Only try another model on a definite rejection. Never multiply timeouts or quota failures.
    if (model === candidates.at(-1) || !attempts.every(a => [400, 404, 422, 503].includes(a.failure.status))) {
      throw generationError(ids, apiKey, model, attempts, !!selected);
    }
  }
  throw Error('Provider 未返回可用模型');
}

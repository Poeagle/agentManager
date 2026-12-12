import { detectedModelMetadata } from '../provider-pricing.js';
import type {
  AgentModelMetadata,
  AgentProviderDetection,
} from '../types.js';

export type ProviderWireApi = 'responses' | 'chat_completions';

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
  if (code === 'context_length_exceeded' || code === 'invalid_tool_calls' || code === 'invalid_request_error') return code;
  return null;
}

export async function providerErrorDetail(response: Response): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < 4096) {
      const { value, done } = await reader.read();
      if (done) break;
      const chunk = value.subarray(0, 4096 - size);
      chunks.push(chunk);
      size += chunk.byteLength;
      if (chunk.byteLength !== value.byteLength) break;
    }
  } catch {
    return null;
  } finally {
    await reader.cancel().catch(() => {});
  }
  try {
    const body = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks))) as {
      error?: { code?: unknown; message?: unknown } | string;
      code?: unknown;
      message?: unknown;
    };
    const error = typeof body.error === 'object' && body.error ? body.error : body;
    const code = error.code;
    if (response.status === 400) {
      return badRequestDetail(code, typeof body.error === 'string' ? body.error : error.message);
    }
    return typeof code === 'string' && /^[a-z0-9_-]{1,64}$/i.test(code) ? code : null;
  } catch {
    return null;
  }
}

export function providerWireApi(value: unknown): ProviderWireApi {
  return value === 'chat_completions' ? 'chat_completions' : 'responses';
}

export function providerApiUrl(
  endpoint: string,
  path: 'models' | 'responses' | 'chat/completions',
): string {
  const url = new URL(trimEndpoint(endpoint));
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
  const response = await fetch(providerApiUrl(endpoint, 'models'), {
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
  return body.data.flatMap(item => typeof item?.id === 'string' && item.id.trim()
    ? [{
        model: item.id.trim(),
        name: typeof item.name === 'string' ? item.name : item.id.trim(),
        ...detectedModelMetadata(item.id.trim(), endpoint, item),
      }]
    : []);
}

async function probeGenerationRoute(
  endpoint: string,
  apiKey: string,
  model: string,
  protocol: ProviderWireApi,
): Promise<boolean> {
  const chat = protocol === 'chat_completions';
  const response = await fetch(providerApiUrl(endpoint, chat ? 'chat/completions' : 'responses'), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(chat
      ? { model, messages: [{ role: 'user', content: 'Reply with OK.' }], max_tokens: 8, stream: false }
      : { model, input: 'Reply with OK.', max_output_tokens: 8, stream: false }),
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (response.ok) {
    await response.body?.cancel().catch(() => {});
    return true;
  }
  if (response.status === 401 || response.status === 403) {
    const code = await providerErrorDetail(response);
    throw Object.assign(
      Error(`模型请求被上游拒绝 (${response.status}${code ? `: ${code}` : ''})`),
      { statusCode: 502 },
    );
  }
  await response.body?.cancel().catch(() => {});
  return false;
}

/** Verify the model directory and one generation route with a bounded request. */
export async function detectProviderProtocol(
  endpoint: string,
  apiKey: string,
): Promise<AgentProviderDetection> {
  const models = await probeProviderModels(endpoint, apiKey);
  if (!models.length) throw Error('Provider 未返回可用模型，无法确认接口模式');
  const model = models[0].model;
  let responses = false;
  try {
    responses = await probeGenerationRoute(endpoint, apiKey, model, 'responses');
  } catch (error) {
    if (error && typeof error === 'object' && 'statusCode' in error) throw error;
  }
  if (!responses) {
    try {
      const chatCompletions = await probeGenerationRoute(endpoint, apiKey, model, 'chat_completions');
      if (chatCompletions) return { protocol: 'chat_completions', models };
    } catch (error) {
      if (error && typeof error === 'object' && 'statusCode' in error) throw error;
    }
    throw Object.assign(
      Error(`模型 ${model} 已列出，但 Responses 与 Chat Completions 均无法完成最小生成请求`),
      { statusCode: 409 },
    );
  }
  return { protocol: 'responses', models };
}

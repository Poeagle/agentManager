import { createRequire } from 'node:module';
import * as zlib from 'node:zlib';
import type { ModelRequestOptions } from '../model-source.js';
import { deriveAgentSecret, openAgentSecret, sealAgentSecret } from '../management-store.js';

const { version: gatewayVersion } = createRequire(import.meta.url)('../../../../package.json');
const gateway = 'OctoAlly/' + gatewayVersion;
const engineProduct =
  /^(codex_cli_rs|octoally-(?:terminal|conversation|engine-health|account-preflight))\/(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?)(?= |$)/;

// Only the account engine's leading product is relevant. Its OS, terminal and
// editor suffixes can contain unrelated versions and private host information.
export function subscriptionClient(userAgent: string | null): Record<string, string> {
  const product =
    userAgent && userAgent.length <= 512 && !/[\r\n]/.test(userAgent) ? engineProduct.exec(userAgent) : null;
  if (!product) return { 'user-agent': gateway, originator: 'octoally', version: String(gatewayVersion) };
  const [productId, originator, version] = product;
  return { 'user-agent': `${productId} ${gateway}`, originator, version };
}

type Turn = NonNullable<ModelRequestOptions['clientPreferences']>['turn'];

function parseTurn(raw?: string): Turn {
  if (!raw) return;
  try {
    const obj = JSON.parse(raw);
    const id = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9._:-]{1,256}$/.test(value) ? value : undefined;
    const turn = id(obj?.turn_id);
    const thread = id(obj?.thread_id);
    const includeSession = !!id(obj?.session_id);
    if (turn || thread || includeSession) return { id: turn, thread, includeSession };
  } catch {
    // Optional malformed metadata must not fail the inference request.
  }
}

export function scopedTurnMetadata(turn: Turn, key: string, login: string) {
  if (!turn) return;
  const scoped = (kind: string, value?: string) => value && deriveAgentSecret(JSON.stringify(['codex-turn', key, login, kind, value]));
  return JSON.stringify({
    session_id: turn.includeSession ? key : undefined,
    thread_id: scoped('thread', turn.thread),
    turn_id: scoped('turn', turn.id),
  });
}

export function subscriptionPreferences(headers: NodeJS.Dict<string | string[]>) {
  const read = (name: string) => {
    const raw = headers[name];
    const value = (Array.isArray(raw) ? raw.join(', ') : raw)?.trim();
    return value && value.length <= 1024 && /^[\x20-\x7e]+$/.test(value) ? value : undefined;
  };
  return {
    language: read('accept-language'),
    betaFeatures: read('x-codex-beta-features'),
    turn: parseTurn(read('x-codex-turn-metadata')),
  };
}

// Only the final upstream body determines routing. Never trust a caller's hint.
export function routingHint(request: { model: string; service_tier?: unknown }) {
  const model = request.model.trim();
  if (!model || /[;=]|[^\x20-\x7e]/.test(model)) return;
  const tier = typeof request.service_tier === 'string' ? request.service_tier.trim().toLowerCase() : '';
  if (tier === 'fast' || tier === 'priority') return `model=${model};tier=priority`;
  return tier === 'flex' ? `model=${model};tier=flex` : `model=${model}`;
}

export const turnStateHeader = 'x-codex-turn-state';
const ttl = 15 * 60_000;

// State is an upstream routing hint, never a login or a substitute for history.
// The gateway only accepts its own envelope for this account and conversation.
export function turnStateScope(key: string, email: string) {
  const purpose = 'model-turn:' + key + ':' + email;
  return {
    read(ticket?: string | string[]) {
      if (typeof ticket !== 'string' || !ticket || ticket.length > 4096) return;
      try {
        if (Buffer.from(ticket, 'base64').toString('base64') !== ticket) return;
        const [expires, state] = JSON.parse(openAgentSecret(ticket, purpose));
        if (expires > Date.now() && typeof state === 'string') return state;
      } catch {
        // Invalid, stale or unrelated hints do not block an inline request.
      }
    },
    issue(state: string | null) {
      if (!state || !/^[\x20-\x7e]{1,2048}$/.test(state)) return;
      const ticket = sealAgentSecret(JSON.stringify([Date.now() + ttl, state]), purpose);
      return ticket.length <= 4096 ? ticket : undefined;
    },
  };
}

export async function subscriptionBody(body: string) {
  if (
    process.env.AGENTMANAGER_CODEX_SUBSCRIPTION_ZSTD === 'true' &&
    typeof zlib.zstdCompress === 'function' &&
    body.length > 0
  ) {
    return new Promise<Buffer<ArrayBuffer>>((resolve, reject) =>
      zlib.zstdCompress(body, (error, data) => (error ? reject(error) : resolve(data))),
    );
  }
  return body;
}

type Json = Record<string, any>;

function hasName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

// Some Chat clients test connectivity or vision with a one-token ping.
// Restrict the subscription minimum to that probe, never ordinary completions.
function isLegacyPing(chat: Readonly<Json>) {
  if (chat.max_tokens !== 1 || chat.stream || chat.messages?.length !== 1) return false;
  if (Object.keys(chat).some((key) => !['model', 'messages', 'stream', 'max_tokens'].includes(key))) return false;
  const { role, content } = chat.messages[0];
  if (role !== 'user') return false;
  return (
    content === 'ping' ||
    (Array.isArray(content) &&
      content.length === 2 &&
      content[0].type === 'text' &&
      content[0].text === 'ping' &&
      content[1].type === 'image_url')
  );
}

// Only translate local function declarations. Invalid legacy fields are left
// in place so the customer gateway rejects them before admitting a request.
export function normalizeSubscriptionResponses(payload: Json, originalChat?: Readonly<Json>) {
  if (originalChat && isLegacyPing(originalChat)) payload.max_output_tokens = 16;
  if ('max_tokens' in payload) {
    payload.max_output_tokens ??= payload.max_tokens;
    delete payload.max_tokens;
  }
  if (Array.isArray(payload.functions) && payload.functions.every((fn) => hasName(fn?.name))) {
    payload.tools = payload.functions.map((fn: Json) => ({ type: 'function', function: fn }));
    delete payload.functions;
  }
  if (typeof payload.function_call === 'string' || hasName(payload.function_call?.name)) {
    payload.tool_choice =
      typeof payload.function_call === 'string'
        ? payload.function_call
        : { type: 'function', name: payload.function_call.name };
    delete payload.function_call;
  }
  if (Array.isArray(payload.tools)) {
    for (const tool of payload.tools) {
      if (tool?.type !== 'function' || hasName(tool.name) || !hasName(tool.function?.name)) continue;
      for (const field of ['name', 'description', 'parameters', 'strict'])
        if (field in tool.function && !(field in tool)) tool[field] = tool.function[field];
    }
  }
  const choice = payload.tool_choice;
  if (choice?.type === 'function') {
    const name = hasName(choice.name) ? choice.name.trim() : choice.function?.name;
    payload.tool_choice =
      hasName(name) &&
      Array.isArray(payload.tools) &&
      payload.tools.some((tool: Json) => tool?.type === 'function' && tool.name === name)
        ? { type: 'function', name }
        : 'auto';
  }
}

export function subscriptionInput(item: Json) {
  if (item?.role === 'system') return { ...item, role: 'developer' };
  if (item?.role !== 'tool') return item;
  const id = [item.call_id, item.tool_call_id, item.id].find(hasName);
  if (!id) return { type: 'message', role: 'user', content: item.content };
  const text = Array.isArray(item.content)
    ? item.content
        .map((part: Json) => part?.text)
        .filter(hasName)
        .join('\n')
    : item.content;
  const fallback = typeof item.output === 'string' ? item.output : JSON.stringify(item.content ?? '');
  return { type: 'function_call_output', call_id: id.trim(), output: text || fallback };
}

// A rejected optional reasoning item can be omitted without changing messages
// or tool results. Never inspect a successful response or infer rejection from
// a transport error. Read only a bounded JSON error and discard its contents.
export async function rejectsReasoning(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return false;
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 64 * 1024) return false;
      if (value.byteLength) chunks.push(value);
    }
    const { error } = JSON.parse(Buffer.concat(chunks).toString());
    return error?.code === 'invalid_encrypted_content';
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

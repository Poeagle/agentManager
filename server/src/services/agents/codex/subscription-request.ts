import { createHash, randomUUID } from 'node:crypto';
import * as zlib from 'node:zlib';
import type { ModelRequestOptions } from '../model-source.js';
import { deriveAgentSecret, openAgentSecret, sealAgentSecret } from '../management-store.js';

const engineVersion =
  /^(?:codex_cli_rs|octoally-(?:terminal|conversation|engine-health|account-preflight))\/(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?)(?= |$)/;

// Upstream inference presents the official Codex CLI. The originator must pair
// with the leading User-Agent product and the version must not fall below the
// upstream minimum, so the whole identity follows one declared version. The
// TUI originator is risk-layered by upstream, so the CLI identity is used.
const codexOriginator = 'codex_cli_rs';
const codexAgentSuffix = ' (Ubuntu 22.4.0; x86_64) xterm-256color';
const codexMinVersion = '0.144.0';
const codexFallbackVersion = '0.177.3';

function atLeast(version: string, minimum: string) {
  const left = version.split('-')[0].split('.').map(Number);
  const right = minimum.split('-')[0].split('.').map(Number);
  for (let i = 0; i < 3; i++) if (left[i] !== right[i]) return left[i] > right[i];
  return true;
}

// Only the account engine's declared version is read. Client-reported identity
// never reaches the upstream, and the engine's OS and terminal suffix is ignored.
export function subscriptionClient(userAgent: string | null): Record<string, string> {
  const declared =
    userAgent && userAgent.length <= 512 && !/[\r\n]/.test(userAgent) ? engineVersion.exec(userAgent)?.[1] : undefined;
  const version = declared && atLeast(declared, codexMinVersion) ? declared : codexFallbackVersion;
  return {
    'user-agent': `${codexOriginator}/${version}${codexAgentSuffix}`,
    originator: codexOriginator,
    version,
  };
}

type ClientPreferences = NonNullable<ModelRequestOptions['clientPreferences']>;
const identityAlias = /^(?:(?:x-codex-)?(?:installation|window|session|thread|turn|conversation)[_-]id|x-client-request-id|x-codex-turn-metadata)$/i;

// Client turn metadata is optional context. Keep scalar entries and let the
// gateway overwrite the identity fields, so no caller-supplied device or
// session identifier reaches the upstream.
function parseTurnMetadata(raw?: string): ClientPreferences['turn'] {
  if (!raw) return;
  try {
    const object = JSON.parse(raw);
    if (!object || typeof object !== 'object' || Array.isArray(object)) return;
    const entries = Object.entries(object).filter(
      ([name, value]) =>
        /^[A-Za-z0-9_.-]{1,64}$/.test(name) &&
        (!identityAlias.test(name) || name === 'turn_id') &&
        ((typeof value === 'string' && value.length <= 1024 && /^[\x20-\x7e]*$/.test(value)) ||
          typeof value === 'boolean' ||
          (typeof value === 'number' && Number.isFinite(value))),
    ) as [string, string | number | boolean][];
    return entries.length ? Object.fromEntries(entries) : undefined;
  } catch {
    // Optional malformed metadata must not fail the inference request.
  }
}

export function subscriptionPreferences(headers: NodeJS.Dict<string | string[]>, cacheVariant?: string) {
  const read = (name: string) => {
    const raw = headers[name];
    const value = (Array.isArray(raw) ? raw.join(', ') : raw)?.trim();
    return value && value.length <= 1024 && /^[\x20-\x7e]+$/.test(value) ? value : undefined;
  };
  return {
    cacheVariant,
    requestId: read('x-client-request-id'),
    language: read('accept-language'),
    betaFeatures: read('x-codex-beta-features'),
    turn: parseTurnMetadata(read('x-codex-turn-metadata')),
  };
}

function stableUuid(scope: string) {
  const bytes = createHash('sha256').update(deriveAgentSecret(scope)).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export type UpstreamFingerprint = ReturnType<typeof upstreamFingerprint>;

// The installation belongs to the login. Each conversation has its own session,
// thread and window. A complete turn can span several tool submissions.
export function upstreamFingerprint(account: string, login: string, key: string, prefs?: ClientPreferences) {
  const turn = prefs?.turn;
  const installation = stableUuid(JSON.stringify(['codex-installation', account, login]));
  const session = stableUuid(JSON.stringify(['codex-session', key, login]));
  const cache = prefs?.cacheVariant
    ? stableUuid(JSON.stringify(['codex-cache', key, login, prefs.cacheVariant]))
    : session;
  const thread = stableUuid(JSON.stringify(['codex-thread', key, login]));
  const window = stableUuid(JSON.stringify(['codex-window', key, login]));
  const start = turn?.turn_started_at_unix_ms;
  const validStart = typeof start === 'number' && Number.isSafeInteger(start) && start > 0;
  const startedAt = validStart ? start : Date.now();
  const turnId = validStart && typeof turn?.turn_id === 'string' && turn.turn_id.trim()
    ? stableUuid(JSON.stringify(['codex-turn', key, login, turn.turn_id, start]))
    : randomUUID();
  const metadata = JSON.stringify({
    ...turn,
    installation_id: installation,
    session_id: session,
    thread_id: thread,
    turn_id: turnId,
    window_id: window,
    turn_started_at_unix_ms: startedAt,
  });
  const requestId = prefs?.requestId
    ? stableUuid(JSON.stringify(['codex-request', key, login, prefs.requestId]))
    : undefined;
  return { installation, session, cache, thread, turn: turnId, window, metadata, requestId };
}

// HTTP and WebSocket share the same short session headers.
export function isolatedSessionId(account: string, login: string, key: string) {
  return createHash('sha256')
    .update(JSON.stringify(['codex-upstream-session', account, login, key]))
    .digest('hex')
    .slice(0, 16);
}

export function upstreamClientMetadata(fingerprint: UpstreamFingerprint) {
  return {
    installation_id: fingerprint.installation,
    session_id: fingerprint.session,
    thread_id: fingerprint.thread,
    turn_id: fingerprint.turn,
  };
}

export function upstreamServiceTier(value: unknown) {
  if (typeof value !== 'string') return undefined;
  const tier = value.trim().toLowerCase();
  if (tier === 'fast') return 'priority';
  return ['priority', 'flex', 'auto', 'default', 'scale', 'ultrafast'].includes(tier) ? tier : undefined;
}

// Only the final upstream body determines routing. Never trust a caller's hint.
export function routingHint(request: { model: string; service_tier?: unknown }) {
  const model = request.model.trim();
  if (!model || /[;=]|[^\x20-\x7e]/.test(model)) return;
  const tier = upstreamServiceTier(request.service_tier);
  return tier === 'priority' || tier === 'flex' || tier === 'ultrafast' ? `model=${model};tier=${tier}` : `model=${model}`;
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

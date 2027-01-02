import type { StoredProvider } from './management-store.js';

export const wireProtocols = ['responses', 'chat_completions', 'anthropic_messages', 'gemini'] as const;
type Protocol = typeof wireProtocols[number];
type Client = 'managed' | 'responses' | 'messages' | 'customer';

// Only explicit declarations expand a Key's capabilities. Never infer
// compatibility from a model name or replay a failed generation to discover it.
export function protocolSelector(fields: StoredProvider['fields'], client: Client, nativeGemini = false) {
  const rules: Record<string, Protocol[]> = typeof fields.modelProtocols === 'string'
    ? JSON.parse(fields.modelProtocols) : {};
  const native: readonly Protocol[] = client === 'managed' ? nativeGemini ? wireProtocols : ['responses','chat_completions','anthropic_messages']
    : client === 'customer' ? ['responses','chat_completions']
    : client === 'messages' ? ['anthropic_messages'] : ['responses'];
  return (model?: string, fallback = fields.protocol) => {
    if (!model || !Object.hasOwn(rules, model)) return fallback;
    const allowed = rules[model];
    return allowed.find(protocol => native.includes(protocol)) ?? allowed[0];
  };
}

// Only verified protocol roots share credentials. Never collapse tenant paths,
// custom ports or arbitrary endpoints just because their display names match.
export const deepseekOrigin = 'https://api.deepseek.com';
const deepseekRoots = [deepseekOrigin, deepseekOrigin + '/v1', deepseekOrigin + '/anthropic'];
const xinduOrigin = 'https://xindu.xyz';
const xinduRoots = [xinduOrigin, xinduOrigin + '/v1'];

export function isOfficialDeepSeek(baseUrl: unknown): boolean {
  if (typeof baseUrl !== 'string' || !URL.canParse(baseUrl)) return false;
  return deepseekRoots.includes(new URL(baseUrl).href.replace(/\/+$/, ''));
}

export function protocolRoots(endpoint: string) {
  return [deepseekRoots, xinduRoots].find(roots => roots.includes(endpoint)) ?? [endpoint];
}

export function openAiBaseUrl(endpoint: string) {
  const root = endpoint.replace(/\/+$/, '');
  if (root === deepseekOrigin + '/anthropic') return deepseekOrigin;
  if (root === xinduOrigin) return xinduOrigin + '/v1';
  return endpoint;
}

export function messagesUrl(endpoint: string) {
  if (isOfficialDeepSeek(endpoint)) return new URL('/anthropic/v1/messages', deepseekOrigin);
  const url = new URL(endpoint);
  const prefix = url.pathname.replace(/\/+$/, '').replace(/\/(messages|responses|chat\/completions|models)$/i, '');
  url.pathname = (prefix || '/v1') + '/messages';
  return url;
}

// Preserve SDK breakpoints including custom TTLs. Only add automatic caching
// to the verified relay when a conversion or SDK omitted all cache markers.
export function ensureMessagesCache(url: URL, body: Record<string, any>) {
  if (url.href !== 'https://xindu.xyz/v1/messages' || 'cache_control' in body || !body.messages?.length) return false;
  const marked = (blocks: unknown) => Array.isArray(blocks) && blocks.some(block => block?.cache_control != null);
  if (marked(body.system) || marked(body.tools) || !Array.isArray(body.messages) ||
      body.messages.some((m: any) => marked(m?.content))) return false;
  body.cache_control = { type:'ephemeral' };
  return true;
}

/** Native clients may only carry credentials to a fixed, secure API root. */
export function directEndpoint(url: URL) {
  return !url.username && !url.password && !url.search && !url.hash &&
    (url.protocol === 'https:' || url.origin.startsWith('http://127.0.0.1:'));
}

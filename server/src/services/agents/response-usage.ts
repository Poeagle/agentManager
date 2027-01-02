import { messagesRequestUsage } from './messages-usage.js';
import { StringDecoder } from 'node:string_decoder';

type Tokens = Record<string, number | null>;
const count = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null);

export function modelReceipt(usage: any, omittedCacheIsZero = false): Tokens | null {
  const input = count(usage?.input_tokens ?? usage?.prompt_tokens);
  const output = count(usage?.output_tokens ?? usage?.completion_tokens);
  if (input === null || output === null) return null;
  const read = usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens
    ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens ?? usage.cache_read_input_tokens;
  const cached = read == null && omittedCacheIsZero && usage.prompt_cache_miss_tokens == null ? 0 : count(read);
  const missed = count(usage.prompt_cache_miss_tokens);
  const reasoning = count(usage.output_tokens_details?.reasoning_tokens ?? usage.completion_tokens_details?.reasoning_tokens
    ?? usage.completion_thinking_tokens);
  return {
    input_tokens: input,
    output_tokens: output,
    total_tokens: count(usage.total_tokens) ?? input + output,
    cached_input_tokens: cached !== null && cached <= input && (missed === null || missed + cached === input) ? cached : null,
    reasoning_output_tokens: reasoning !== null && reasoning <= output ? reasoning : null,
  };
}

export type CacheWrites = readonly [number, number];
export type UsageRecorder = (tokens: Tokens, id?: string, writes?: CacheWrites | null) => void;

// xindu includes writes in input_tokens and bills an unsplit write at the 5m rate.
// An inconsistent split must not silently fall back to ordinary input pricing.
export function cacheWrites(usage: any): CacheWrites | null | undefined {
  const split = usage.cache_creation;
  const total = usage.cache_creation_input_tokens ?? usage.input_tokens_details?.cache_write_tokens;
  if (split == null && total == null) return;
  if (split == null) return count(total) === null ? null : [total, 0];
  const short = count(split.ephemeral_5m_input_tokens);
  const long = count(split.ephemeral_1h_input_tokens);
  if (short === null || long === null || (total != null && short + long !== total)) return null;
  return [short, long];
}

// Consume a small error body once. Never forward the upstream diagnostic text.
export async function readErrorJson(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) return;
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 64 * 1024) return;
      if (value.byteLength) chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    return;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Observe only bounded accounting records. Forward the original bytes even
// for an unknown event, malformed JSON or an oversized line.
export function responseUsage(stream: boolean, record: UsageRecorder, observe?: (event: any) => void, baseUrl?: string) {
  const xindu = /^https:\/\/xindu\.xyz\/v1(?:\/responses)?\/?$/.test(baseUrl ?? '');
  const decoder = new StringDecoder('utf8');
  let pending = '',
    skip = false,
    done = false;
  let message: {id?: string; usage: Record<string, unknown>} | undefined;
  function mergeUsage(usage: any) {
    if (!message || !usage) return;
    for (const key of ['input_tokens','output_tokens','cache_read_input_tokens','cache_creation_input_tokens',
      'cache_creation','output_tokens_details']) {
      if (Object.hasOwn(usage,key)) message.usage[key] = usage[key];
    }
  }
  function finishMessage(value: {id?: string; usage: any}) {
    const tokens = messagesRequestUsage(value.usage);
    if (!tokens || tokens.total_tokens == null) return;
    done = true;
    record({...tokens}, typeof value.id === 'string' ? value.id : undefined, cacheWrites(value.usage));
  }
  function parse(line: string) {
    if (done || !line.trim()) return;
    if (stream && !line.startsWith('data:')) return;
    try {
      const event = JSON.parse(stream ? line.slice(5) : line);
      observe?.(event);
      // Messages splits cumulative usage across frames. A broken stream has no final receipt.
      if (!stream && event.type === 'message') return finishMessage(event);
      if (stream && event.type === 'message_start') {
        message = {id: event.message?.id, usage: {}};
        mergeUsage(event.message?.usage);
        return;
      }
      if (message) {
        if (event.type === 'message_delta') mergeUsage(event.usage);
        if (event.type === 'message_stop') finishMessage(message);
        if (event.type === 'error') done = true;
        return;
      }
      const failed = event.type === 'response.failed';
      if (event.type && !failed && event.type !== 'response.completed' && event.type !== 'response.incomplete') return;
      const metadata = event.usageMetadata;
      if (metadata && Array.isArray(event.candidates)) {
        if (!event.candidates.some((item: any) => item?.finishReason)) return;
        const tokens = modelReceipt({
          input_tokens: metadata.promptTokenCount, output_tokens: metadata.candidatesTokenCount,
          total_tokens: metadata.totalTokenCount, cached_tokens: metadata.cachedContentTokenCount,
          output_tokens_details: {reasoning_tokens:metadata.thoughtsTokenCount},
        });
        if (tokens) {
          done = true;
          record(tokens,typeof event.responseId === 'string' ? event.responseId : undefined);
        }
        return;
      }
      const usage = event.response?.usage ?? event.usage;
      const responses = xindu && usage?.input_tokens != null && usage?.output_tokens != null;
      // Failure receipts may bill input without reporting whether it was cached.
      const tokens = modelReceipt(usage, responses && !failed);
      if (tokens) {
        done = true;
        const id = event.response?.id ?? event.id;
        record(tokens, typeof id === 'string' ? id : undefined, responses ? cacheWrites(usage) : undefined);
      }
    } catch {
      /* Non-JSON frames have no usage receipt. */
    }
  }
  function feed(value: string) {
    const lines = stream ? value.split('\n') : [value];
    for (const [index, line] of lines.entries()) {
      if (!skip && pending.length + line.length <= 2 * 1024 * 1024) pending += line;
      else skip = true;
      if (index < lines.length - 1) {
        if (!skip) parse(pending);
        pending = '';
        skip = false;
      }
    }
  }
  return {
    write(bytes: Uint8Array) { if (!done) feed(decoder.write(bytes)); },
    end() {
      if (!done) {
        feed(decoder.end());
        if (!skip) parse(pending);
      }
    },
  };
}

import { StringDecoder } from 'node:string_decoder';

type Tokens = Record<string, number | null>;
const count = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null);

export function modelReceipt(usage: any): Tokens | null {
  const input = count(usage?.input_tokens ?? usage?.prompt_tokens);
  const output = count(usage?.output_tokens ?? usage?.completion_tokens);
  if (input === null || output === null) return null;
  const cached = count(usage.input_tokens_details?.cached_tokens ?? usage.prompt_tokens_details?.cached_tokens
    ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens ?? usage.cache_read_input_tokens);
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

// Observe only bounded accounting records. Forward the original bytes even
// for an unknown event, malformed JSON or an oversized line.
export function responseUsage(stream: boolean, record: (tokens: Tokens, id?: string) => void, observe?: (event: any) => void) {
  const decoder = new StringDecoder('utf8');
  let pending = '',
    skip = false,
    done = false;
  function parse(line: string) {
    if (done || !line.trim()) return;
    if (stream && !line.startsWith('data:')) return;
    try {
      const event = JSON.parse(stream ? line.slice(5) : line);
      observe?.(event);
      if (event.type && event.type !== 'response.completed' && event.type !== 'response.incomplete') return;
      const tokens = modelReceipt(event.response?.usage ?? event.usage);
      if (tokens) {
        done = true;
        const id = event.response?.id ?? event.id;
        record(tokens, typeof id === 'string' ? id : undefined);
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

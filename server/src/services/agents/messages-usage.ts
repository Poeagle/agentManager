import type { SessionTokens } from './session-facts.js';

export const tokenCount = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

export function messagesRequestUsage(value: unknown): SessionTokens | null {
  if (!value || typeof value !== 'object') return null;
  const usage = value as Record<string, unknown>;
  const iteration = Array.isArray(usage.iterations) && usage.iterations.length === 1 ? usage.iterations[0] : null;
  // A single bridged sampling iteration retains absent counters that the CLI zero-fills.
  const source = iteration?.type === 'message' && iteration.agentmanager_bridge === true ? iteration : usage;
  const input = tokenCount(source.input_tokens);
  const read = Object.hasOwn(source, 'cache_read_input_tokens') ? tokenCount(source.cache_read_input_tokens) : 0;
  const write = Object.hasOwn(source, 'cache_creation_input_tokens') ? tokenCount(source.cache_creation_input_tokens) : 0;
  const output = tokenCount(source.output_tokens);
  const reasoning = tokenCount(source.output_tokens_details?.thinking_tokens);
  const fullInput = input === null || write === null || (read === null && source !== iteration)
    ? null : tokenCount(input + (read ?? 0) + write);
  if (fullInput === null && output === null) return null;
  return {
    input_tokens: fullInput,
    cached_input_tokens: read,
    output_tokens: output,
    reasoning_output_tokens: reasoning !== null && output !== null && reasoning <= output ? reasoning : null,
    total_tokens: fullInput === null || output === null ? null : tokenCount(fullInput + output),
  };
}

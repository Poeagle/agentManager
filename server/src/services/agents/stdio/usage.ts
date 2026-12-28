import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import type { StoredProvider } from '../management-store.js';
import { applyProviderRate, estimateProviderApiCost, officialModelId, modelApiCatalog } from '../provider-pricing.js';
import { bundledModelRecords, tokenPriceBreakdown } from '../model-pricing.js';
import type { AgentCostEstimate, AgentStatistics } from '../types.js';

type Tokens = Record<string, number | null>;
const count = (n: unknown) => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null);

function receipt(usage: any): Tokens | null {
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

// Fresh installations can have a bundled rate before the first pricing sync.
function referenceRate(model: string, at: string, tokens: Tokens, fields?: StoredProvider['fields']) {
  const id = officialModelId(model);
  const catalog = modelApiCatalog(id);
  if (!catalog) return;
  const record = bundledModelRecords.find((row) => row.model === id && row.catalog === catalog);
  const input = tokens.input_tokens;
  const pricing = record?.pricing;
  if (input == null || !pricing || !record?.updated_at || Date.parse(record.updated_at) > Date.parse(at))
    return;
  const bands = pricing.bands?.filter(
    (band) =>
      (band.min_input_tokens ?? 0) <= input &&
      (band.max_input_tokens == null || input <= band.max_input_tokens),
  );
  const band = bands?.at(-1);
  if (!band || (bands!.length > 1 && band.min_input_tokens == null)) return;
  const breakdown = tokenPriceBreakdown(tokens, band.rates);
  if (breakdown)
    return {
      unit: pricing.currency,
      ...applyProviderRate(fields, model, Date.parse(at), breakdown),
    };
}

// Observe only bounded accounting records. Forward the original bytes even
// for an unknown event, malformed JSON or an oversized line.
function monitor(stream: boolean, record: (tokens: Tokens) => void) {
  const decoder = new StringDecoder('utf8');
  let pending = '',
    skip = false,
    done = false;
  function parse(line: string) {
    if (done || !line.trim()) return;
    if (stream && !line.startsWith('data:')) return;
    try {
      const event = JSON.parse(stream ? line.slice(5) : line);
      if (event.type && event.type !== 'response.completed' && event.type !== 'response.incomplete') return;
      const tokens = receipt(event.response?.usage ?? event.usage);
      if (tokens) {
        done = true;
        record(tokens);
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
  return new Transform({
    transform(bytes, _encoding, next) {
      if (!done) feed(decoder.write(bytes));
      next(null, bytes);
    },
    flush(next) {
      if (!done) {
        feed(decoder.end());
        if (!skip) parse(pending);
      }
      next();
    },
  });
}

export class TurnUsage {
  constructor(private onReceipt?: () => void) {}
  private requests = 0;
  private receipts = 0;
  // A turn can issue multiple requests. Context occupancy uses only the latest.
  last?: Tokens;
  private totals: Tokens | null = null;
  private calls = new Set<string>();
  private rounds = new Set<number>();
  private cost?: AgentCostEstimate;
  private priced = 0;
  private overflow = false;
  tool(id: string) {
    if (this.calls.has(id)) return;
    if (this.calls.size >= 4096) {
      this.overflow = true;
      return;
    }
    this.calls.add(id);
    this.rounds.add(this.requests);
  }
  request(baseUrl: string, model: string, stream: boolean, fields?: StoredProvider['fields'], at = new Date().toISOString()) {
    const request = ++this.requests;
    this.last = undefined;
    return monitor(stream, (tokens) => {
      this.receipts++;
      if (request === this.requests) this.last = tokens;
      if (!this.totals) this.totals = { ...tokens };
      else
        for (const [key, value] of Object.entries(tokens)) {
          const prior = this.totals[key];
          this.totals[key] = prior === null || value === null ? null : prior + value;
        }
      const estimate =
        estimateProviderApiCost(baseUrl, fields, model, at, tokens) ?? referenceRate(model, at, tokens, fields);
      if (!estimate || (this.cost && estimate.unit !== this.cost.unit)) {
        this.onReceipt?.();
        return;
      }
      this.priced++;
      const a = this.cost?.breakdown,
        b = estimate.breakdown;
      this.cost = {
        unit: estimate.unit,
        amount: (this.cost?.amount ?? 0) + estimate.amount,
        complete: true,
        basis: 'api',
        breakdown: {
          input: (a?.input ?? 0) + b.input,
          cache: (a?.cache ?? 0) + b.cache,
          output: (a?.output ?? 0) + b.output,
          reasoning: a?.reasoning === null || b.reasoning === null ? null : (a?.reasoning ?? 0) + b.reasoning,
        },
      };
      this.onReceipt?.();
    });
  }
  snapshot(
    turn_id: string,
    message_id: string,
    start_at: string | null,
    end_at: string,
  ): AgentStatistics | undefined {
    if (!this.requests && !this.calls.size) return;
    const complete = !this.overflow && this.requests > 0 && this.receipts === this.requests;
    const value = {
      requests: this.requests,
      tool_calls: this.calls.size,
      tool_rounds: this.rounds.size,
      tokens: this.totals,
      complete,
      cost: this.cost ? { ...this.cost, complete: complete && this.priced === this.requests } : null,
    };
    const interval = { ...value, shared_messages: 1 };
    return {
      ...value,
      sequence: 0,
      turn_id,
      message_id,
      item_at: end_at,
      interval,
      conclusion: {
        ...interval,
        start_at,
        end_at,
        elapsed_ms: start_at ? Math.max(0, Date.parse(end_at) - Date.parse(start_at)) : null,
      },
    };
  }
}

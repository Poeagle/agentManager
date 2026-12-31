import {addTariff,pricedGroup,intervalTariffs} from '../usage-tariffs.js';
import type {ReceiptCost} from '../gateway-receipts.js';
import { Transform } from 'node:stream';
import { responseUsage } from '../response-usage.js';
import type { StoredProvider } from '../management-store.js';
import { applyProviderRate, estimateProviderApiCost, officialModelId, modelApiCatalog } from '../provider-pricing.js';
import { bundledModelRecords, tokenPriceBreakdown } from '../model-pricing.js';
import type { AgentCostEstimate, AgentStatistics, TokenCostBreakdown, UsageTariff } from '../types.js';

type Tokens = Record<string, number | null>;
// Fresh installations can have a bundled rate before the first pricing sync.
export function referenceRate(model: string, at: string, tokens: Tokens, fields?: StoredProvider['fields']) {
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
  if (breakdown) {
    const scaled=applyProviderRate(fields,model,Date.parse(at),breakdown);
    return {unit:pricing.currency,...scaled,tariff:{model,rates:band.rates,multiplier:scaled.multiplier}};
  }
}

export function monitorModelUsage(stream: boolean, record: (tokens: Tokens, id?: string) => void, observe?: (event: any) => void) {
  const usage = responseUsage(stream, record, observe);
  return new Transform({
    transform(bytes, _encoding, next) {
      usage.write(bytes);
      next(null, bytes);
    },
    flush(next) {
      usage.end();
      next();
    },
  });
}

class UsageCounters {
  requests = 0;
  calls = 0;
  rounds = 0;
  private receipts = 0;
  private totals: Tokens | null = null;
  private cost?: AgentCostEstimate;
  private priced = 0;

  record(tokens: Tokens, estimate?: { tariff: UsageTariff; unit: string; amount: number; breakdown: TokenCostBreakdown }) {
    this.receipts++;
    if (!this.totals) this.totals = { ...tokens };
    else
      for (const [key, value] of Object.entries(tokens)) {
        const prior = this.totals[key];
        this.totals[key] = prior === null || value === null ? null : prior + value;
      }
    if (!estimate || (this.cost && estimate.unit !== this.cost.unit)) return;
    this.priced++;
    const a = this.cost?.breakdown, b = estimate.breakdown;
    this.cost = {
      tariffs:addTariff(this.cost?.tariffs,pricedGroup(estimate.tariff,tokens)),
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
  }

  snapshot(overflow: boolean) {
    const complete = !overflow && this.requests > 0 && this.receipts === this.requests;
    return {
      requests: this.requests,
      tool_calls: this.calls,
      tool_rounds: this.rounds,
      tokens: this.totals && { ...this.totals },
      complete,
      cost: this.cost ? { ...this.cost, tariffs:intervalTariffs(this.cost.tariffs,undefined,this.priced), complete: complete && this.priced === this.requests } : null,
    };
  }
}

export class TurnUsage {
  constructor(private onReceipt?: () => void) {}
  private turn = new UsageCounters();
  private item = new UsageCounters();
  private calls = new Set<string>();
  private lastToolRequest = -1;
  private overflow = false;
  // A turn can issue multiple requests. Context occupancy uses only the latest.
  last?: Tokens;
  visible?: import('./context-breakdown.js').VisibleCounts;
  private firstInput: number | null = null;

  private edges() {
    return { first_input_tokens: this.firstInput, last_total_tokens: this.last?.total_tokens ?? null };
  }

  tool(id: string) {
    if (this.calls.has(id)) return;
    if (this.calls.size >= 4096) {
      this.overflow = true;
      return;
    }
    this.calls.add(id);
    this.turn.calls++;
    this.item.calls++;
    if (this.lastToolRequest !== this.turn.requests) {
      this.lastToolRequest = this.turn.requests;
      this.turn.rounds++;
      this.item.rounds++;
    }
  }

  request(baseUrl: string, model: string, stream: boolean, fields?: StoredProvider['fields'], at = new Date().toISOString(), record?: (tokens: Tokens, id?: string, estimate?: ReceiptCost)=>void, visible?: import('./context-breakdown.js').VisibleCounts) {
    const request = ++this.turn.requests;
    // An overlapping request still belongs to the item that opened it.
    const item = this.item;
    item.requests++;
    this.last = undefined;
    this.visible = undefined;
    return monitorModelUsage(stream, (tokens, id) => {
      if (request === 1) this.firstInput = tokens.input_tokens ?? null;
      if (request === this.turn.requests) { this.last = tokens; this.visible = visible; }
      const estimate =
        estimateProviderApiCost(baseUrl, fields, model, at, tokens) ?? referenceRate(model, at, tokens, fields);
      this.turn.record(tokens, estimate);
      item.record(tokens, estimate);
      this.onReceipt?.();
      record?.(tokens,id,estimate);
    });
  }

  interval() {
    return { ...this.item.snapshot(this.overflow), shared_messages: 1 };
  }

  progress(turn_id: string, start_at: string | null) {
    const counts = this.turn.snapshot(this.overflow);
    return {
      ...counts, ...this.edges(), turn_id,
      segment: { ...counts, id: turn_id, start_at, end_at: null, elapsed_ms: null, end_reason: null },
    };
  }

  finishStep(turn_id: string, message_id: string, start_at: string | null, end_at: string): AgentStatistics | undefined {
    if (!this.turn.requests && !this.calls.size) return;
    const interval = this.interval();
    this.item = new UsageCounters();
    return { ...this.progress(turn_id, start_at), sequence: 0, message_id, item_at: end_at, interval };
  }

  snapshot(
    turn_id: string,
    message_id: string,
    start_at: string | null,
    end_at: string,
  ): AgentStatistics | undefined {
    if (!this.turn.requests && !this.calls.size) return;
    const value = this.turn.snapshot(this.overflow);
    return {
      ...value,
      ...this.edges(),
      sequence: 0,
      turn_id,
      message_id,
      item_at: end_at,
      interval: this.interval(),
      conclusion: {
        ...value,
        shared_messages: 1,
        start_at,
        end_at,
        elapsed_ms: start_at ? Math.max(0, Date.parse(end_at) - Date.parse(start_at)) : null,
      },
    };
  }
}

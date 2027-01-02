import {addTariff,pricedGroup,intervalTariffs} from '../usage-tariffs.js';
import type {CacheWrites} from '../response-usage.js';
import type {ReceiptCost} from '../gateway-receipts.js';
import type { StoredProvider } from '../management-store.js';
import type { AgentCostEstimate, AgentStatistics, TokenCostBreakdown, UsageTariff } from '../types.js';
import {estimateProviderApiCost} from '../provider-pricing.js';
import {referenceRate,monitorModelUsage} from '../model-usage.js';

type Tokens = Record<string, number | null>;

class UsageCounters {
  requests = 0;
  calls = 0;
  rounds = 0;
  private receipts = 0;
  private totals: Tokens | null = null;
  private cost?: AgentCostEstimate;
  private priced = 0;

  record(tokens: Tokens, estimate?: { tariff: UsageTariff; unit: string; amount: number; breakdown: TokenCostBreakdown }, writes?: CacheWrites) {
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
      tariffs:addTariff(this.cost?.tariffs,pricedGroup(estimate.tariff,tokens,writes)),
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
  constructor(private onReceipt?: () => void, readonly turnId?:string) {}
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

  request(baseUrl: string, model: string, stream: boolean, fields?: StoredProvider['fields'], at = new Date().toISOString(), record?: (tokens: Tokens, id?: string, estimate?: ReceiptCost, writes?: CacheWrites|null)=>void, visible?: import('./context-breakdown.js').VisibleCounts, observe?: (event:any)=>void) {
    const request = ++this.turn.requests;
    // An overlapping request still belongs to the item that opened it.
    const item = this.item;
    item.requests++;
    this.last = undefined;
    this.visible = undefined;
    return monitorModelUsage(stream, (tokens, id, writes) => {
      if (request === 1) this.firstInput = tokens.input_tokens ?? null;
      if (request === this.turn.requests) { this.last = tokens; this.visible = visible; }
      const estimate = writes === null ? undefined :
        estimateProviderApiCost(baseUrl, fields, model, at, tokens, writes) ?? referenceRate(model, at, tokens, fields, writes);
      this.turn.record(tokens, estimate, writes ?? undefined);
      item.record(tokens, estimate, writes ?? undefined);
      this.onReceipt?.();
      record?.(tokens,id,estimate,writes);
    }, observe, baseUrl);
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

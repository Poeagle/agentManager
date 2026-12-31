import type {AgentModelPricing, WalletUsage} from '../lib/api';

const parts = ['inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens'] as const;
type Part = typeof parts[number];
type Rates = Partial<Record<Part,number>>;
type ModelUsage = WalletUsage & {model:string};
type CatalogEntry = {model:string;api_pricing?:AgentModelPricing};
export type WalletRow = WalletUsage & {
  label:string;
  inputTotal?:number;
  cacheRate?:number;
  estimates?:Rates & {inputTotal:number};
};

// The wallet has aggregates, not individual request sizes or write lifetimes.
// Use base-tier prices and short writes for relative weights only.
export function walletRates(models:ModelUsage[], catalog:CatalogEntry[], currency?:string) {
  const prices = new Map(catalog.map(entry=>[entry.model,entry.api_pricing]));
  const byModel = new Map<string,Rates>();
  const weights:Rates = {};
  const counts:Rates = {};
  for (const row of models) {
    const price = prices.get(row.model);
    if (!price || price.currency !== currency) continue;
    const base = price.bands?.[0]?.rates;
    if (!base) continue;
    const rates:Rates = {inputTokens:base.input,cacheReadTokens:base.cached ?? undefined,
      cacheWriteTokens:base.cache_write_5m,outputTokens:base.output};
    byModel.set(row.model,rates);
    for (const key of parts) {
      const count = row[key], rate = rates[key];
      if (!count || rate == null) continue;
      weights[key] = (weights[key] ?? 0) + count * rate;
      counts[key] = (counts[key] ?? 0) + count;
    }
  }
  // Daily and period rows omit the model dimension. Blend each unit price
  // by that component's token volume in the priced models of this Key.
  const blended:Rates = {};
  for (const key of parts) {
    const count = counts[key];
    if (count) blended[key] = weights[key]! / count;
  }
  return {byModel,blended};
}

export function walletRow(usage:WalletUsage, label:string, rates?:Rates):WalletRow {
  const row:WalletRow = {...usage,label};
  const {inputTokens:input,cacheReadTokens:read,outputTokens:output,totalTokens:total,actualCost} = row;
  if (input == null || read == null) return row;
  const write = row.cacheWriteTokens ?? (output != null && input + read + output === total ? 0 : undefined);
  if (write == null) return row;
  row.inputTotal = input + read + write;
  if (row.inputTotal > 0) row.cacheRate = read / row.inputTotal * 100;
  if (!rates || actualCost == null || output == null || (total != null && row.inputTotal + output !== total)) return row;
  const costs = {inputTokens:0,cacheReadTokens:0,cacheWriteTokens:0,outputTokens:0};
  let sum = 0;
  for (const key of parts) {
    const count = row[key], rate = rates[key];
    if (!count) continue;
    if (rate == null) return row;
    costs[key] = count * rate;
    sum += costs[key];
  }
  if (sum > 0 && Number.isFinite(sum)) {
    for (const key of parts) costs[key] = costs[key] / sum * actualCost;
    row.estimates = {...costs,inputTotal:costs.inputTokens + costs.cacheReadTokens + costs.cacheWriteTokens};
  }
  return row;
}

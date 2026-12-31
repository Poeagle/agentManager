import type {AgentCostEstimate, UsageTariff, UsageTariffGroup} from './types.js';

// Keep the immutable rate only on native receipts. Their counters already live
// in dedicated columns and must not create a new pricing template per request.
export function receiptCost(cost: AgentCostEstimate | null) {
  if (!cost?.tariffs?.length) return {cost};
  const {tariffs, ...estimate} = cost;
  const {model, rates, multiplier} = tariffs[0];
  return {cost: estimate, tariff: {model, rates, multiplier}};
}

export function pricedGroup(tariff: UsageTariff, tokens: Record<string,number|null>, writes?: readonly [number,number]): UsageTariffGroup {
  const [write5, write60] = writes ?? [0,0];
  return {...tariff, requests: 1, tokens: {
    input: tokens.input_tokens! - tokens.cached_input_tokens! - write5 - write60,
    cache: tokens.cached_input_tokens!, output: tokens.output_tokens!,
    reasoning: tokens.reasoning_output_tokens ?? null, write5, write60,
  }};
}

type Groups = UsageTariffGroup[] | undefined;
function same(a: UsageTariff, b: UsageTariff) {
  return a.model === b.model && a.multiplier === b.multiplier && a.rates.input === b.rates.input &&
    a.rates.output === b.rates.output && a.rates.cached === b.rates.cached &&
    a.rates.cache_write_5m === b.rates.cache_write_5m && a.rates.cache_write_1h === b.rates.cache_write_1h;
}
function combine(a: UsageTariffGroup, b: UsageTariffGroup, sign: 1|-1) {
  const x = a.tokens, y = b.tokens;
  return {...a, requests:a.requests + sign*b.requests, tokens:{
    input:x.input + sign*y.input, cache:x.cache + sign*y.cache, output:x.output + sign*y.output,
    reasoning:x.reasoning == null || y.reasoning == null ? null : x.reasoning + sign*y.reasoning,
    write5:x.write5 + sign*y.write5, write60:x.write60 + sign*y.write60,
  }};
}
// Copy on write: item boundaries retain shallow copies of cumulative counters.
export function addTariff(groups: Groups = [], entry: UsageTariffGroup) {
  const prior = groups.find(row=>same(row,entry));
  return prior ? groups.map(row=>row===prior ? combine(row,entry,1) : row) : [...groups.slice(-7),entry];
}
export function intervalTariffs(end: Groups, start: Groups, priced: number) {
  if (!end?.length || !priced) return;
  const rows = end.map(row=>{
    const previous = start?.find(item=>same(row,item));
    return previous ? combine(row,previous,-1) : row;
  }).filter(row=>row.requests>0);
  // Older or evicted rate groups must never be presented as a complete tariff.
  return rows.reduce((n,row)=>n+row.requests,0)===priced ? rows : undefined;
}

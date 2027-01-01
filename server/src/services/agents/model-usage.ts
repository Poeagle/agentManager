import { Transform } from 'node:stream';
import { responseUsage, type UsageRecorder, type CacheWrites } from './response-usage.js';
import type { StoredProvider } from './management-store.js';
import { applyProviderRate, officialModelId, modelApiCatalog } from './provider-pricing.js';
import { bundledModelRecords, estimateBandCost } from './model-pricing.js';
type Tokens = Record<string, number | null>;
// Fresh installations can have a bundled rate before the first pricing sync.
export function referenceRate(model: string, at: string, tokens: Tokens, fields?: StoredProvider['fields'], writes?: CacheWrites) {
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
  const breakdown = estimateBandCost([band], tokens, writes)?.breakdown;
  if (breakdown) {
    const scaled=applyProviderRate(fields,model,Date.parse(at),breakdown);
    return {unit:pricing.currency,...scaled,tariff:{model,rates:band.rates,multiplier:scaled.multiplier}};
  }
}

export function monitorModelUsage(stream: boolean, record: UsageRecorder, observe?: (event: any) => void, baseUrl?: string) {
  const usage = responseUsage(stream, record, observe, baseUrl);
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

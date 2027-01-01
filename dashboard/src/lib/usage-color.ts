// A segment or account total includes repeated context and has no window limit.
const cumulativeTokenScale = 30_000_000;

export function usageColor(level: number) {
  const fraction = Math.max(0, Math.min(1, level));
  const endpoint = fraction < 0.5 ? 'var(--usage-low)' : 'var(--usage-high)';
  return `color-mix(in srgb, ${endpoint} ${Math.abs(fraction * 2 - 1) * 100}%, var(--usage-mid))`;
}

export function tokenColor(value: number | null, limit = cumulativeTokenScale) {
  if (value == null || !Number.isFinite(value) || value < 0) return undefined;
  return usageColor(value / limit);
}

// Fixed bands keep like readings comparable across periods, filters and drill-downs.
const prices = [1, 3, 10, 20, 50, 100, 250, 500, 1000];
const percentages = [1, 5, 10, 20, 35, 50, 65, 80, 95];
const thresholds = {
  tokens: [100_000, 1e6, 5e6, 20e6, 50e6, 200e6, 500e6, 1e9, 2e9],
  output: [1000, 10_000, 50_000, 100_000, 250_000, 500_000, 1e6, 2e6, 5e6],
  amount: prices,
  balance: prices,
  quota: percentages,
  remaining: percentages,
  cacheRate: [10, 25, 40, 50, 65, 75, 85, 90, 95],
  speed: [5, 10, 15, 20, 30, 40, 60, 80, 120], // generated tokens per second
  durationMs: [100, 250, 500, 1000, 2000, 5000, 10000, 30000, 60000],
  requests: [10, 50, 100, 250, 500, 1000, 2000, 5000, 10000],
  children: [1, 2, 3, 4, 5, 8, 12, 20, 40],
};
const steps = thresholds.quota.length;
const bands = Array.from({length: steps + 1}, (_, index) => usageColor(index / steps));

export function metricColor(metric: keyof typeof thresholds, value: number | null | undefined) {
  if (value == null || !Number.isFinite(value) || value < 0) return undefined;
  const index = thresholds[metric].findIndex(limit => value < limit);
  const level = index < 0 ? steps : index;
  const higherIsBetter = metric === 'balance' || metric === 'remaining' || metric === 'cacheRate' || metric === 'speed';
  return bands[higherIsBetter ? steps - level : level];
}

export function tokenMetric(key: string) {
  return key === 'output' || key === 'reasoning' ? 'output' : 'tokens';
}

export function resourceColor(percent: number | null): string {
  if (percent === null) return 'var(--text-muted)';
  if (percent >= 90) return 'var(--error)';
  if (percent >= 80) return '#e57b18';
  if (percent >= 60) return '#b7790b';
  return 'var(--success)';
}

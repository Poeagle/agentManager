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

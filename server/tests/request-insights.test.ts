import { it, expect } from 'vitest';
import { parseInsights, summarizeInsights, type Fact } from '../src/services/request-insights.js';
const query = parseInsights({ from: '1000', until: '61000', interval: 'request' })!;
function row(at: number, t: number): Fact {
  return {
    at,
    id: String(at),
    key: 'key',
    requests: 1,
    session: 'n',
    tokens: { input_tokens: t, cached_input_tokens: 10, total_tokens: t + 10, output_tokens: 10 },
    timing: { engine: 'engine', stream: true, duration: 500, ttft: t, status: 'success', retry: 0 },
    cost: { unit: 'USD', amount: 0.12 },
  };
}
it('keeps elapsed time, half-open dates, weighted ratios, nearest rank tails and concurrent peaks', () => {
  const report = summarizeInsights(
    { ...query, limit: 2 },
    [],
    [row(61000, 100), row(1000, 10), row(1499, 40), row(60000, 150)],
  );
  expect(report.points.map((p) => p.at)).toEqual([1000, 1499, 60000]);
  expect(report.summary).toMatchObject({
    requests: 3,
    hit: 15,
    fresh: 170,
    p50: 40,
    p95: 150,
    peak: 2,
    rpm: 3,
    tpm: 230,
    total: 230,
    successRate: 100,
  });
  expect(report.rows.map((r) => r.at)).toEqual([60000, 1499]);
});
it('never guesses old performance, combines unlike currencies or counts unknowns as successes', () => {
  const a = row(1000, 20),
    b = row(2000, 100);
  b.cost!.unit = 'CNY';
  delete a.timing;
  const r = summarizeInsights(
    query,
    [],
    [a, b, { ...b, id: 'c', timing: { ...b.timing!, status: 'failed', http: 429 } }],
  );
  expect(r.summary).toMatchObject({
    mixed: true,
    cost: null,
    perMillion: null,
    timed: 2,
    unknown: 1,
    successRate: 50,
    throttleRate: 50,
  });
  expect(r.points[0].p95).toBeNull();
});
it('bounds queries and rejects undeclared dimensions', () => {
  for (const p of [
    { from: '1', until: '1' },
    { interval: 'year' },
    { page: '-1' },
    { limit: '101' },
    { key: ['a', 'b'] },
    { sql: 'x' },
  ])
    expect(parseInsights(p)).toBeNull();
});

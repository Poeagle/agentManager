/** Half-open intervals in Unix milliseconds. Missing metrics are not zero. */
export const intervals = ['auto', 'request', 'minute', 'hour', 'day', 'week', 'month'] as const;
export type Interval = (typeof intervals)[number];
export const facets = [
  'model',
  'engine',
  'account',
  'session',
  'project',
  'agent',
  'user',
  'effort',
  'turn',
  'status',
  'context',
  'cacheState',
] as const;
export type Facet = (typeof facets)[number];
export const scopes = ['upstream', 'platform', 'mine', 'tab'] as const;
export type Scope = (typeof scopes)[number];
export type Group = Facet | 'key' | 'upstream';
export type InsightQuery = Partial<Record<Facet, string>> & {
  scope: Scope;
  group?: Group;
  key?: string;
  upstream?: string;
  from: number;
  until: number;
  interval: Interval;
  timezone: string;
  page: number;
  limit: number;
};
export interface InsightMetrics {
  requests: number;
  tools: number | null;
  unit?: string;
  cached: number;
  counted: number;
  total: number | null;
  fresh: number | null;
  input: number | null;
  read: number | null;
  write: number | null;
  output: number | null;
  reasoning: number | null;
  hit: number | null;
  cost: number | null;
  inputCost: number | null;
  cacheCost: number | null;
  outputCost: number | null;
  costPerRequest: number | null;
  perMillion: number | null;
  priced: number;
  mixed: boolean;
  success: number;
  failed: number;
  throttled: number;
  interrupted: number;
  unknown: number;
  retries: number | null;
  successRate: number | null;
  throttleRate: number | null;
  interruptRate: number | null;
  retryRate: number | null;
  ttft: number | null;
  p50: number | null;
  p95: number | null;
  tps: number | null;
  duration: number | null;
  rpm: number | null;
  tpm: number | null;
  peak: number | null;
  timed: number;
}
export interface InsightPoint extends InsightMetrics {
  at: number;
  until: number;
  events?: string[];
}
export interface InsightRow extends Partial<Record<Facet, string>>, InsightMetrics {
  at: number;
  key: string;
  id: string;
  http?: number;
  logical?: string;
  retry?: number;
}
export interface InsightReport {
  timezone: string;
  interval: Exclude<Interval, 'auto'>;
  summary: InsightMetrics;
  groups: Array<InsightMetrics & { id: string; name: string }>;
  names: Partial<Record<Facet, Record<string, string>>>;
  moreGroups: boolean;
  truncated: boolean;
  settled: boolean;
  points: InsightPoint[];
  comparison: Array<InsightMetrics & { key: string; name: string }>;
  keys: Array<{ id: string; name: string; upstream: string }>;
  options: Record<Facet, string[]>;
  rows: InsightRow[];
  count: number;
  page: number;
  partial: boolean;
  limited: boolean;
}

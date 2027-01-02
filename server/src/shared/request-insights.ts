/** Half-open intervals in Unix milliseconds. Missing metrics are not zero. */
export const intervals = ['auto', 'request', 'turn', 'minute', 'hour', 'day', 'week', 'month'] as const;
export type Interval = (typeof intervals)[number];
export const facets = [
  'provider',
  'origin',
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
export const reportDimensions = [
  'provider',
  'model',
  'project',
  'agent',
  'account',
  'engine',
  'session',
  'key',
  'upstream',
  'user',
  'origin',
] as const satisfies readonly Group[];
export type InsightQuery = Partial<Record<Facet, string>> & {
  scope: Scope;
  timeline?: true;
  breakdowns?: true;
  interactive?: true;
  multi?: Partial<Record<Group, string[]>>;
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
export type UnitCost = Pick<
  InsightMetrics,
  'cost' | 'inputCost' | 'cacheCost' | 'outputCost' | 'costPerRequest' | 'perMillion' | 'priced'
> & { unit: string };
export interface InsightMetrics {
  /** Estimated percentage points of weekly subscription allowance. Null if all eligible receipts lack evidence. */
  weeklyQuota?: number | null;
  weeklyQuotaPartial?: true;
  weeklyQuotaMixed?: true;
  /** Optional original subtotals for accounting clients. Analysis uses cost across all receipts. */
  costByUnit?: UnitCost[];
  requests: number;
  tools: number | null;
  /** Only a subset of these requests reported tool counts. */
  toolsPartial?: boolean;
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
  groups?: InsightReport['groups'];
  moreGroups?: boolean;
  at: number;
  until: number;
  events?: string[];
}
export interface InsightRow extends Partial<Record<Facet, string>>, InsightMetrics {
  engineReason?: string;
  at: number;
  key: string;
  id: string;
  settled?: boolean;
  http?: number;
  logical?: string;
  retry?: number;
}
export interface InsightReport {
  timeline?: AgentTimeline;
  /** Same filtered period. Only observed requests appear in this projection. */
  requestSeries?: Pick<
    InsightReport,
    'points' | 'rows' | 'count' | 'page' | 'unplaced' | 'omittedRequests' | 'partial' | 'limited'
  > & {
    ids: Partial<Record<Group, string[]>>;
  };
  choices?: Partial<Record<Group, InsightReport['groups']>>;
  breakdowns?: Partial<
    Record<
      Group,
      {
        groups: InsightReport['groups'];
        moreGroups: boolean;
        /** One id reuses point metrics. Multiple contributors have an independent ranking. */
        points: Array<string | { groups: InsightReport['groups']; moreGroups: boolean }>;
      }
    >
  >;
  accessibleAgents?: string[];
  timezone: string;
  interval: Exclude<Interval, 'auto'>;
  summary: InsightMetrics;
  groups: Array<InsightMetrics & { id: string; name: string }>;
  names: Partial<Record<Facet, Record<string, string>>>;
  moreGroups: boolean;
  truncated: boolean;
  settled: boolean;
  /** Included in summary and facets but not attributable to a point at this grain. */
  unplaced?: InsightMetrics;
  omittedRequests?: number;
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

/** Observed request, or an explicitly labelled settled turn. Never a progress snapshot. */
export interface CallReading {
  turn?: true;
  requests?: number;
  at: number;
  model?: string;
  input: number | null;
  read: number | null;
  output?: number | null;
  tools?: number;
  duration?: number;
  cost?: number;
  unit?: string;
  status?: 'failed' | 'interrupted' | 'success';
  retry?: number;
}
export interface TimelineEvent {
  at: number;
  kind:
    | 'new'
    | 'brief'
    | 'compact'
    | 'edit'
    | 'engine'
    | 'environment'
    | 'model'
    | 'failed'
    | 'interrupted'
    | 'retry'
    | 'session';
  before?: string;
  after?: string;
}
export interface CallTrace {
  /** Internal matching key only; timeline output uses the observed model. */
  calls: (CallReading & { requestModel?: string })[];
  events: TimelineEvent[];
  limited: boolean;
}
export interface AgentTimeline extends CallTrace {
  calls: (CallReading & { fresh: number | null; segment: number; engine?: string })[];
}

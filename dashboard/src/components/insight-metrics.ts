import type { InsightMetrics } from '../../../server/src/shared/request-insights';
import { formatUsageTokens, numeric, usagePercent } from './usage-report-data';
const labels = {
  key: 'Key',
  upstream: '上游',
  account: '账号',
  model: '模型',
  engine: '引擎',
  session: '原生会话',
  agent: 'agent',
  project: '项目',
  user: '用户',
  turn: '轮次',
  effort: '推理档位',
  status: '状态',
  context: '输入规模',
  cacheState: '缓存状态',
};
const units = { auto: '自动', request: '逐请求', minute: '分钟', hour: '小时', day: '日', week: '周', month: '月' };
const metrics = {
  fresh: '非缓存输入',
  input: '输入',
  read: '缓存读取',
  write: '缓存写入',
  output: '输出',
  reasoning: '推理',
  total: '总 Token',
  hit: '缓存率',
  cost: '预估费用',
  inputCost: '输入费用',
  cacheCost: '缓存费用',
  outputCost: '输出费用',
  perMillion: '百万成本',
  ttft: '首字 ms',
  duration: '耗时 ms',
  p50: '首字 P50 (ms)',
  p95: '首字 P95 (ms)',
  tps: 'TPS',
  successRate: '成功率',
  throttleRate: '限流率',
  interruptRate: '中断率',
  retryRate: '重试率',
  requests: '请求',
  tools: '工具调用',
  success: '成功',
  failed: '失败',
  interrupted: '中断',
  throttled: '限流',
  retries: '重试',
  rpm: 'RPM',
  tpm: 'TPM',
  peak: '峰值并发',
};
type Metric = keyof typeof metrics;
const views = {
  概览: { columns: ['cost', 'total', 'hit', 'requests', 'tools', 'p95', 'successRate'], tracks: [['cost']] },
  Token: { columns: ['input', 'output', 'total'], tracks: [['input', 'output']] },
  费用: {
    columns: ['cost', 'inputCost', 'cacheCost', 'outputCost', 'perMillion', 'requests'],
    tracks: [['inputCost', 'cacheCost', 'outputCost'], ['perMillion']],
  },
  缓存: {
    columns: ['hit', 'read', 'fresh', 'write', 'input', 'cacheCost'],
    tracks: [['hit'], ['fresh', 'read', 'write']],
  },
  性能: { columns: ['p50', 'p95', 'ttft', 'duration', 'tps'], tracks: [['p50', 'p95'], ['tps']] },
  可靠性: {
    columns: ['successRate', 'failed', 'throttled', 'interrupted', 'retries', 'requests'],
    tracks: [['successRate'], ['throttleRate', 'interruptRate', 'retryRate']],
  },
  吞吐: { columns: ['rpm', 'tpm', 'peak', 'requests', 'total'], tracks: [['tpm'], ['rpm'], ['peak']] },
} satisfies Record<string, { columns: Metric[]; tracks: Metric[][] }>;
type Mode = keyof typeof views;
const rate = (k: Metric) => k.endsWith('Rate') || k === 'hit';
function value(row: InsightMetrics, k: Metric) {
  const v = row[k];
  if (v == null || (row.requests === row.unknown && ['failed', 'success', 'interrupted', 'throttled'].includes(k)))
    return '—';
  if (rate(k)) return usagePercent(v, 2);
  if (/cost|million/i.test(k)) return (row.priced < row.requests ? '≈' : '') + numeric(v);
  if (['p50', 'p95', 'ttft', 'duration', 'tps', 'rpm'].includes(k))
    return v > 0 && v < 0.01 ? '<0.01' : String(+v.toFixed(2));
  return formatUsageTokens(v);
}
function clock(zone: string) {
  const fmt = new Intl.DateTimeFormat('sv-SE', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  return (at: number) => fmt.format(at) + '.' + String(at % 1000).padStart(3, '0');
}
// Calendar selection in the reporting timezone, even across daylight-saving changes.
function midnight(day: string, zone: string) {
  let low = Date.parse(day) - 86400000,
    high = low + 172800000;
  const format = clock(zone);
  while (high - low > 1) {
    const t = Math.floor((low + high) / 2);
    if (format(t).slice(0, 10) < day) low = t;
    else high = t;
  }
  return high;
}
type Bounds = { from: number; until: number };

export { units, metrics, views, rate, labels, value, clock, midnight, type Bounds, type Mode, type Metric };

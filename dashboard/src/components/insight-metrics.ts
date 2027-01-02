import type {
  Group,
  InsightMetrics,
  InsightPoint,
  InsightReport,
} from '../../../server/src/shared/request-insights';
import { formatUsageTokens, numeric, usagePercent } from './usage-report-data';
const labels = {
  origin: '来源',
  key: 'Key',
  upstream: '上游',
  account: 'Provider',
  model: '模型',
  engine: 'Agent',
  provider: 'Provider',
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
const units = {
  auto: '自动',
  request: '逐请求',
  turn: '逐轮',
  minute: '分钟',
  hour: '小时',
  day: '日',
  week: '周',
  month: '月',
};
const metrics = {
  fresh: '未缓存输入',
  input: '输入',
  read: '缓存读取',
  write: '缓存写入',
  output: '输出',
  reasoning: '推理',
  total: '总 Token',
  hit: '缓存率',
  cost: '预估费用',
  weeklyQuota: '预估周额度',
  inputCost: '未缓存输入费用',
  cacheCost: '缓存费用',
  outputCost: '输出费用',
  costPerRequest: '每次费用',
  perMillion: '每百万费用',
  ttft: '平均首字延迟 (ms)',
  duration: '平均耗时 (ms)',
  p50: '首字中位数 (ms)',
  p95: '首字延迟 P95 (ms)',
  tps: '生成 Token/秒',
  successRate: '成功率',
  throttleRate: '限流率',
  interruptRate: '中断率',
  retryRate: '重试率',
  requests: '请求次数',
  tools: '工具调用',
  success: '成功',
  failed: '失败',
  interrupted: '中断',
  throttled: '限流',
  retries: '重试',
  rpm: '每分钟请求',
  tpm: '每分钟 Token',
  peak: '峰值并发',
};
type Metric = keyof typeof metrics;
export const series = {
  input: '#5268ce',
  read: 'light-dark(#8054ce, #bd9afa)',
  fresh: '#5084e0',
  write: '#ab7955',
  output: '#ca5083',
  hit: 'light-dark(#008879, #26c6ac)',
  requests: 'light-dark(#637a9f, #90a7d0)',
  cost: 'light-dark(#ce5c12, #ff9959)',
  weeklyQuota: '#a65486',
  total: 'light-dark(#3168e6, #709dff)',
  tools: '#a46c32',
};
export type Series = keyof typeof series;
export const defaultLines: Series[] = ['cost', 'total', 'hit', 'requests'];
const rate = (k: Metric) => k.endsWith('Rate') || k === 'hit';
// Keep narrow chart gutters legible, including small per-request charges.
export function axisNumber(n: number) {
  if (!n) return '0';
  if (n >= 1000) return formatUsageTokens(Number(n.toPrecision(2)));
  if (n < 0.001) return n.toExponential(0);
  return String(+n.toPrecision(n < 0.01 ? 1 : 2));
}
export function tableAmount(amount: number, phone = false) {
  if (!phone) return numeric(amount);
  if (amount >= 10000) return formatUsageTokens(amount);
  return numeric(amount).replace(/(\d),(?=\d{3}\b)/g, '$1');
}
export function tableValue(row: InsightMetrics, k: Metric, phone = false) {
  const text = value(row, k, phone);
  if (k !== 'cost' || row.weeklyQuota == null || row.weeklyQuotaMixed) return text;
  return `${text}${phone ? '\n' : ''}(${value(row, 'weeklyQuota')})`;
}

function value(row: InsightMetrics, k: Metric, phone = false) {
  if (k === 'weeklyQuota' && row.weeklyQuotaMixed) return '分账号查看';
  const v = row[k];
  if (k === 'weeklyQuota' && v == null) return v === null ? '缺样本' : '不适用';
  if (k === 'tools' && v == null) return '未记录';
  if (
    v == null ||
    (row.requests === row.unknown && ['failed', 'success', 'interrupted', 'throttled'].includes(k))
  )
    return '—';
  if (k === 'tools' && row.toolsPartial) return '≥' + v.toLocaleString('en-US');
  if (k === 'requests' || k === 'tools') return v.toLocaleString('en-US');
  if (k === 'weeklyQuota')
    return (row.weeklyQuotaPartial ? '≈' : '') + (v > 0 && v < 0.01 ? '<0.01%' : usagePercent(v, 2));
  if (rate(k))
    return usagePercent(v, 2)
      .replace(/\.00%$/, '%')
      .replace(/(\.\d)0%$/, '$1%');
  if (/cost|million/i.test(k)) return (row.priced < row.requests ? '≈' : '') + tableAmount(v, phone);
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

export { units, metrics, labels, value, clock, midnight, type Bounds, type Metric };

export type FilterOptions = Pick<InsightReport, 'options' | 'keys' | 'names'>;
const statuses: Record<string, string> = {
  success: '成功',
  failed: '失败',
  interrupted: '中断',
  unknown: '未记录状态',
};
export function caption(report: FilterOptions | undefined, k: Group, id: string) {
  if (k === 'status' && Object.hasOwn(statuses, id)) return statuses[id];
  if (k === 'key') return report?.keys.find((key) => key.id === id)?.name ?? id;
  if (k === 'upstream') return id;
  const map = report?.names?.[k];
  if (map && Object.hasOwn(map, id) && map[id]) return map[id];
  if (k === 'turn' || k === 'session') return report ? '无匹配记录' : '…';
  return id;
}
export function pointLabel(
  report: InsightReport,
  stamp: (n: number) => string,
  p: InsightPoint,
  full = false,
) {
  const from = stamp(p.at),
    until = stamp(p.until);
  const sameDay = stamp(report.points[0].at).slice(0, 10) === stamp(report.points.at(-1)!.at).slice(0, 10);
  switch (report.interval) {
    case 'month':
      return from.slice(0, 7);
    case 'week':
    case 'day':
      return from.slice(0, 10);
    case 'turn':
    case 'request':
      return from.slice(sameDay ? 11 : 5, full ? 23 : 19);
    default:
      return from.slice(sameDay ? 11 : 5, 16) + (full ? ' – ' + until.slice(11, 16) : '');
  }
}

export type Filters = Partial<Record<Group, string[]>>;
export function withinLimit(f: Filters) {
  return (
    Object.values(f).every((ids) => ids.length <= 100 && ids.every((id) => id.length <= 512)) &&
    encodeURIComponent(JSON.stringify(f)).length <= 6000
  );
}
export function withSelection(filters: Filters, k: Group, values: string[]): Filters {
  const next = { ...filters };
  if (k === 'upstream') delete next.key;
  if (values.length) next[k] = values;
  else delete next[k];
  return next;
}

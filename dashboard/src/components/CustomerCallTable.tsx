import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import { useMemo, useState } from 'react';
import { useTableModel, type TableColumn, type TableModel } from './table/use-table-model';
import { formatDisplayTimestamp } from '../lib/display-clock';

export type Call = {
  id: number;
  started_at: number;
  ip: string;
  cache_session: string | null;
  client_agent: string | null;
  model: string;
  protocol: string;
  stream: boolean;
  status: string;
  http_status: number | null;
  failure_stage?: string | null;
  duration_ms: number | null;
  admission_ms?: number | null;
  gateway_ms?: number | null;
  pool_wait_ms?: number | null;
  upstream_headers_ms?: number | null;
  first_event_ms?: number | null;
  first_token_ms: number | null;
  tokens_per_second: number | null;
  input_tokens: number | null;
  cached_tokens: number | null;
  output_tokens: number | null;
  reasoning_tokens: number | null;
  has_content: boolean;
};
export const labels: Record<string, string> = {
  success: '成功',
  failed: '失败',
  running: '进行中',
  interrupted: '已中断',
  incomplete: '未完成',
  unknown: '未知',
};

const failureLabels: Record<string, string> = {
  authorization: '订阅授权失败',
  dns: '域名解析失败',
  connect: '连接失败',
  connect_timeout: '建连超时',
  connect_reset: '建连时断开',
  certificate: '证书验证失败',
  tls: 'TLS 握手失败',
  no_response: '未收到响应头',
};
export function upstreamResult(row: Call) {
  if (row.http_status != null) return '上游 HTTP ' + row.http_status;
  if (row.status !== 'failed') return null;
  return failureLabels[row.failure_stage ?? ''] ?? '原因未留存';
}

type Usage = Pick<Call, 'input_tokens' | 'cached_tokens'>;
function percentage({ input_tokens: input, cached_tokens: cached }: Usage) {
  return input != null && input > 0 && cached != null && cached >= 0 && cached <= input
    ? (100 * cached) / input
    : null;
}
export function cacheRate(row: Usage) {
  const rate = percentage(row);
  return rate == null ? '—' : <span style={{fontWeight:400}}>{metricText(rate.toFixed(2), metricColor('cacheRate',rate))}%</span>;
}

export const clientAgent = (r: Call) => r.client_agent ?? '未知';
export const sessionSource = (r: Call) =>
  !r.cache_session ? '未记录' : r.cache_session.startsWith('S-') ? '客户端' : '前缀';
export const protocolLabel = (r: Call) => (r.protocol === 'responses' ? 'Responses' : 'Chat');
export const streamLabel = (r: Call) =>
  r.stream ? '流式' : r.status === 'failed' && r.input_tokens == null ? '未知' : '非流式';
export const actionLabel = (r: Call, canView: boolean) =>
  r.has_content && canView ? '详情' : r.admission_ms != null ? '耗时明细' : r.has_content ? '仅签发人' : '—';
const seconds = (ms: number | null) => (ms == null ? null : ms / 1000);

const pageSize = 15;
const empty: Call[] = [];
function metric(
  key: string,
  title: string,
  read: (r: Call) => number | null,
  unit = 'Token',
): TableColumn<Call> {
  return {
    key,
    title,
    kind: 'number',
    filterMode: 'range',
    unit,
    description: title + '（' + unit + '）',
    value: (r) => {
      const v = read(r);
      if (v == null) return null;
      return unit === '%' || (unit === '秒' && v >= 1) ? Number(v.toFixed(2)) : v;
    },
    compare: (a, b) => Number(read(a)) - Number(read(b)),
  };
}
function columns(canView: boolean): TableColumn<Call>[] {
  return [
    {
      key: 'time',
      title: '请求时间',
      filterMode: 'text',
      value: (r) => formatDisplayTimestamp(r.started_at),
      compare: (a, b) => a.started_at - b.started_at,
    },
    { key: 'ip', title: '来源 IP', filterMode: 'text', value: (r) => (r.ip === 'unknown' ? '未知' : r.ip) },
    {
      key: 'agent',
      title: 'Agent',
      description: '根据客户端标识或开场指令识别',
      filterMode: 'enum',
      value: clientAgent,
    },
    {
      key: 'session',
      title: '缓存会话',
      description: '点击标识筛选同一缓存会话',
      filterMode: 'text',
      value: (r) => r.cache_session ?? null,
      format: (v) => String(v ?? '未记录'),
    },
    { key: 'source', title: '会话来源', filterMode: 'enum', value: sessionSource },
    { key: 'model', title: '模型', filterMode: 'enum', value: (r) => r.model },
    { key: 'protocol', title: '协议', filterMode: 'enum', value: protocolLabel },
    { key: 'stream', title: '传输方式', filterMode: 'enum', value: streamLabel },
    { key: 'status', title: '状态', filterMode: 'enum', value: (r) => labels[r.status] ?? '未知' },
    { key: 'http', title: '上游结果', filterMode: 'enum', value: (r) => r.http_status ?? upstreamResult(r) },
    metric('input', '输入', (r) => r.input_tokens),
    metric('cached', '缓存', (r) => r.cached_tokens),
    metric('rate', '缓存率', percentage, '%'),
    metric('output', '输出', (r) => r.output_tokens),
    metric('first', '首字', (r) => seconds(r.first_token_ms), '秒'),
    metric('duration', '耗时', (r) => seconds(r.duration_ms), '秒'),
    metric('speed', '生成速度', (r) => r.tokens_per_second, 'Token/s'),
    { key: 'action', title: '操作', filterMode: 'enum', value: (r) => actionLabel(r, canView) },
  ];
}
export const callHeaders = [
  ['time'],
  ['ip'],
  ['agent'],
  ['session', 'source'],
  ['model'],
  ['protocol', 'stream'],
  ['status', 'http'],
  ['input'],
  ['cached', 'rate'],
  ['output'],
  ['first'],
  ['duration'],
  ['speed'],
  ['action'],
] as const;

export function useCallTable(calls: Call[] = empty, canView = false) {
  const descriptors = useMemo(() => columns(canView), [canView]);
  const base = useTableModel(calls, descriptors);
  const [index, setIndex] = useState(0);
  // The API already returns the newest admissions first when the user clears sorting.
  const model: TableModel<Call> = {
    ...base,
    sort: base.sort ?? { key: 'time', direction: 'desc' },
    toggleSort(key) {
      setIndex(0);
      base.toggleSort(key);
    },
    setFilter(key, filter) {
      setIndex(0);
      base.setFilter(key, filter);
    },
  };
  const total = model.rows.length;
  const page = Math.min(index, Math.max(0, Math.ceil(total / pageSize) - 1));
  const rows = model.rows.slice(page * pageSize, (page + 1) * pageSize);
  const active = descriptors.filter((col) => model.filters[col.key]);
  const filtered = active.length > 0;
  const controls = filtered && (
    <div className="ck-call-tags">
      {active.map(({ key, title, unit }) => {
        const { text, min, max, values } = model.filters[key];
        const label = values?.length
          ? model
              .options(key)
              .filter((o) => values.includes(o.key))
              .map((o) => o.label)
              .join('、') || '所选值'
          : (text ?? (min || '不限') + ' – ' + (max || '不限') + (unit ?? ''));
        return (
          <button key={key} title={'移除' + title + '筛选'} onClick={() => model.setFilter(key, {})}>
            {title} {label} ×
          </button>
        );
      })}
      <button className="ck-link" onClick={() => active.forEach((col) => model.setFilter(col.key, {}))}>
        清空筛选
      </button>
    </div>
  );
  return {
    model,
    controls,
    rows,
    page,
    setIndex,
    total,
    filtered,
    hasNext: (page + 1) * pageSize < total,
    focusSession: (text: string) => model.setFilter('session', { text }),
  };
}

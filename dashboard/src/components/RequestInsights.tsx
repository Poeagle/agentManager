import { useRef, useState } from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import { fetchJSON, type CodexEngineBalance, type AuthStatus } from '../lib/api';
import {
  intervals,
  facets,
  type InsightReport,
  type InsightMetrics,
  type Interval,
  type Facet,
  type InsightPoint,
} from '../../../server/src/shared/request-insights';
import { Dialog } from './Dialog';
import { UsageRangePicker, shiftDate } from './UsageRangePicker';
import { formatUsageTokens } from './usage-report-data';
import './request-insights.css';

const labels = {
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
  input: '总输入',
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
  p50: '首字 P50',
  p95: '首字 P95',
  tps: 'TPS',
  successRate: '成功率',
  throttleRate: '限流率',
  interruptRate: '中断率',
  retryRate: '重试率',
  requests: '请求',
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
const charts: Record<string, Metric[][]> = {
  Token: [['fresh', 'input', 'output', 'write', 'read', 'reasoning', 'total'], ['hit']],
  费用: [['cost', 'inputCost', 'cacheCost', 'outputCost'], ['perMillion']],
  性能: [['ttft', 'p50', 'p95', 'duration'], ['tps']],
  可靠性: [['successRate', 'throttleRate', 'interruptRate', 'retryRate'], ['peak']],
  请求: [['requests', 'success', 'failed', 'interrupted', 'throttled', 'retries'], ['peak']],
  吞吐: [['tpm'], ['rpm']],
};
const compare: Metric[] = [
  'requests',
  'total',
  'hit',
  'cost',
  'perMillion',
  'p50',
  'p95',
  'tps',
  'successRate',
  'throttleRate',
  'retryRate',
];
const palette = [
  '#237be7',
  '#f36a35',
  '#e7a000',
  '#0bae87',
  '#b95bb4',
  '#64748b',
  '#7555e3',
  '#008ca9',
  '#bc5363',
  '#8f8f42',
];
const rate = (k: Metric) => k.endsWith('Rate') || k === 'hit';
function value(row: InsightMetrics, k: Metric) {
  const v = row[k];
  if (v == null) return '—';
  if (rate(k)) return v.toFixed(2) + '%';
  if (/cost|million/i.test(k))
    return (row.priced < row.requests ? '≈' : '') + (v > 0 && v < 1e-6 ? '<0.000001' : String(+v.toFixed(6)));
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
function Plot({
  report,
  mode,
  onSelect,
  onZoom,
}: {
  report: InsightReport;
  mode: string;
  onSelect: (p: InsightPoint) => void;
  onZoom: (range: Bounds) => void;
}) {
  const [hover, setHover] = useState<number | null>(null),
    [hidden, hide] = useState<Metric[]>([]);
  const [drag, start] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const { points, timezone } = report;
  if (!points.length) return <p>所选范围内没有请求</p>;
  const stamp = clock(timezone),
    first = points[0].at,
    last = points.at(-1)!.at,
    span = last - first;
  const x = (p: InsightPoint) => (span ? (p.at - first) / span : 0.5);
  const group = charts[mode],
    all = group.flat(),
    color = (k: Metric) => palette[all.indexOf(k)];
  const current = hover == null ? null : points[hover];
  function nearest(client: number) {
    const rect = ref.current!.getBoundingClientRect(),
      pos = (client - rect.left) / Math.max(rect.width, 1);
    return points.reduce((best, p, i) => (Math.abs(x(p) - pos) < Math.abs(x(points[best]) - pos) ? i : best), 0);
  }
  return (
    <>
      <div className="ri-line">
        {all.map((k) => (
          <button
            key={k}
            type="button"
            aria-pressed={!hidden.includes(k)}
            className="ri-legend"
            onClick={() => hide(hidden.includes(k) ? hidden.filter((a) => a !== k) : [...hidden, k])}
          >
            <i style={{ background: color(k) }} />
            {metrics[k]}
          </button>
        ))}
      </div>
      <div
        className="ri-plot"
        ref={ref}
        role="slider"
        aria-label="按时间查看请求，回车筛选"
        tabIndex={0}
        aria-valuemin={first}
        aria-valuemax={last}
        aria-valuenow={current?.at ?? first}
        aria-valuetext={stamp(current?.at ?? first)}
        onKeyDown={(e) => {
          if (['ArrowLeft', 'ArrowRight'].includes(e.key)) {
            e.preventDefault();
            setHover(Math.min(points.length - 1, Math.max(0, (hover ?? 0) + (e.key === 'ArrowLeft' ? -1 : 1))));
          }
          if (e.key === 'Enter') onSelect(current ?? points[0]);
          if (e.key === 'Escape') setHover(null);
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          ref.current?.setPointerCapture?.(e.pointerId);
          start(nearest(e.clientX));
          setHover(nearest(e.clientX));
        }}
        onPointerMove={(e) => setHover(nearest(e.clientX))}
        onPointerLeave={() => {
          if (drag == null) setHover(null);
        }}
        onPointerCancel={() => start(null)}
        onPointerUp={(e) => {
          if (drag == null || !points[drag]) return;
          const i = nearest(e.clientX);
          start(null);
          if (i === drag) onSelect(points[i]);
          else onZoom({ from: points[Math.min(i, drag)].at, until: points[Math.max(i, drag)].until });
        }}
      >
        {group.map((set, j) => {
          const show = set.filter((k) => !hidden.includes(k)),
            max = rate(set[0]) ? 100 : Math.max(0, ...points.flatMap((p) => show.map((k) => p[k] ?? 0)));
          return (
            <div key={j} className="ri-track">
              <small>
                {max ? (max < 1 ? +max.toPrecision(3) : formatUsageTokens(max)) : '—'}
                {rate(set[0]) ? '%' : ''}
              </small>
              <small>0</small>
              <svg viewBox="0 0 1000 100" preserveAspectRatio="none" width="100%" height="100%" aria-hidden>
                {show.map((k) => {
                  let line = false;
                  const path = points
                    .map((p) => {
                      if (p[k] == null) {
                        line = false;
                        return '';
                      }
                      const command = line ? 'L' : 'M';
                      line = true;
                      return `${command}${(x(p) * 1000).toFixed(2)} ${(100 - (p[k] * 100) / (max || 1)).toFixed(2)}`;
                    })
                    .join(' ');
                  return (
                    <path
                      key={k}
                      d={path}
                      stroke={color(k)}
                      fill="none"
                      strokeWidth="1.7"
                      vectorEffect="non-scaling-stroke"
                    />
                  );
                })}
              </svg>
              {show.flatMap((k) =>
                points.map((p, i) =>
                  p[k] != null &&
                  (points.length < 40 || hover === i || (points[i - 1]?.[k] == null && points[i + 1]?.[k] == null)) ? (
                    <i
                      key={k + i}
                      style={{ left: x(p) * 100 + '%', bottom: (p[k] * 100) / (max || 1) + '%', background: color(k) }}
                    />
                  ) : null,
                ),
              )}
            </div>
          );
        })}
        {points.map((p) =>
          p.events?.length ? <span className="ri-event" key={p.at} style={{ left: x(p) * 100 + '%' }} /> : null,
        )}
        {drag != null && points[drag] && current && (
          <div
            className="ri-drag"
            style={{
              left: Math.min(x(current), x(points[drag])) * 100 + '%',
              width: Math.abs(x(current) - x(points[drag])) * 100 + '%',
            }}
          />
        )}
        {current && (
          <>
            <div className="ri-guide" style={{ left: x(current) * 100 + '%' }} />
            <section className="ri-tip" style={x(current) > 0.5 ? { right: '50%' } : { left: '50%' }}>
              <b>{stamp(current.at)}</b>
              {current.events?.join(' · ')}
              {all.map((k) => (
                <div key={k}>
                  <i style={{ background: color(k) }} />
                  {metrics[k]}
                  <strong>{value(current, k)}</strong>
                </div>
              ))}
              {!all.includes('cost') && (
                <div>
                  预估费用<strong>{value(current, 'cost')}</strong>
                </div>
              )}
              点击筛选明细 · 拖选放大
            </section>
          </>
        )}
        <div className="ri-ticks">
          {(span ? [0, 0.5, 1] : [0]).map((t) => (
            <span key={t}>
              {stamp(first + Math.round(t * span)).slice(
                span >= 86400000 ? 5 : 11,
                span > 86400000 * 30 ? 10 : span < 60000 ? 23 : 16,
              )}
            </span>
          ))}
        </div>
      </div>
    </>
  );
}

function Reconciliation({
  wallet,
  report,
  start,
  end,
}: {
  wallet: CodexEngineBalance;
  report: InsightReport;
  start: string;
  end: string;
}) {
  const date = clock(report.timezone);
  const local = new Map(report.points.map((point) => [date(point.at).slice(0, 10), point]));
  const days = wallet.dailyUsage
    ?.filter((row) => row.date >= start && row.date <= end)
    .sort((a, b) => b.date.localeCompare(a.date));
  if (!days?.length) return <small>所选日期没有上游日账单，未按本地用量推算扣费。</small>;
  const money = (v?: number) => (v == null ? '—' : v > 0 && v < 1e-6 ? '<0.000001' : String(+v.toFixed(6)));
  return (
    <div className="ri-scroll">
      <table aria-label="每日对账">
        <caption>上游自然日与本地同名日期并列，时区和入账时间可能不同。仅本地预估参与请求分析。</caption>
        <thead>
          <tr>
            {[
              '日期',
              '上游请求',
              '本地请求',
              '上游 Token',
              '本地 Token',
              '标准费用',
              '实际扣费',
              '有效倍率',
              '本地预估',
            ].map((t) => (
              <th key={t}>{t}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {days.map(({ date, requests, totalTokens, cost, actualCost }) => {
            const p = local.get(date);
            return (
              <tr key={date}>
                <td>{date}</td>
                <td>{requests ?? '—'}</td>
                <td>{p?.requests ?? '—'}</td>
                <td>{totalTokens == null ? '—' : formatUsageTokens(totalTokens)}</td>
                <td>{p ? value(p, 'total') : '—'}</td>
                <td>{money(cost)}</td>
                <td>{money(actualCost)}</td>
                <td>{cost != null && cost > 0 && actualCost != null ? money(actualCost / cost) + '×' : '—'}</td>
                <td>{p ? value(p, 'cost') : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
function useReport(params: URLSearchParams, enabled = true) {
  const path = '/agent-management/upstreams/insights?' + params;
  return useQuery({
    queryKey: ['request-insights', path],
    queryFn: ({ signal }) => fetchJSON<InsightReport>(path, { signal }),
    enabled,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
}
export function RequestInsights({
  initialKey,
  wallet,
  onClose,
}: {
  initialKey: string;
  wallet?: CodexEngineBalance;
  onClose: () => void;
}) {
  const [filters, setFilters] = useState<Partial<Record<Facet | 'key' | 'upstream', string>>>({ key: initialKey });
  const [period, setPeriod] = useState({ from: '', to: '', rolling: true });
  const [range, setRange] = useState<Bounds>(() => ({ from: Date.now() - 86400000, until: Date.now() + 1 }));
  const [zoom, setZoom] = useState<Bounds>(),
    [detail, select] = useState<InsightPoint>();
  const [page, paginate] = useState(1),
    [mode, setMode] = useState('Token'),
    [unit, setUnit] = useState<Interval>('auto');
  const params = new URLSearchParams({
    interval: unit,
    from: String((zoom ?? range).from),
    until: String((zoom ?? range).until),
  });
  for (const [k, v] of Object.entries(filters)) if (v) params.set(k, v);
  const main = useReport(params),
    report = main.data;
  const sub = new URLSearchParams(params);
  sub.set('page', String(page));
  if (detail) {
    sub.set('from', String(detail.at));
    sub.set('until', String(detail.until));
  }
  const separate = !!detail || page !== 1,
    selection = useReport(sub, separate);
  const table = separate ? selection.data : report,
    timezone = report?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const stamp = clock(timezone);
  function reset() {
    paginate(1);
    select(undefined);
  }
  function filter(k: keyof typeof filters, v: string) {
    reset();
    setFilters({ ...filters, [k]: v, ...(k === 'upstream' ? { key: '' } : {}) });
  }
  function choice(k: keyof typeof filters, label: string, options: string[], names?: Map<string, string>) {
    return (
      <select key={k} aria-label={label} value={filters[k] ?? ''} onChange={(e) => filter(k, e.target.value)}>
        <option value="">全部{label}</option>
        {[...new Set([...options, filters[k]])].map(
          (s) =>
            s && (
              <option key={s} value={s}>
                {names?.get(s) ?? s}
              </option>
            ),
        )}
      </select>
    );
  }
  const names = new Map(report?.keys.map((k) => [k.id, k.name]));
  function dates(from: string, to: string, rolling: boolean) {
    const now = Date.now();
    reset();
    setZoom(undefined);
    setPeriod({ from, to, rolling });
    setRange({
      from: rolling ? now - 86400000 : from ? midnight(from, timezone) : 0,
      until: to ? Math.min(now + 1, midnight(shiftDate(to, 1), timezone)) : now + 1,
    });
  }
  const cols = Array.from(new Set([...charts[mode].flat(), ...compare]));
  return (
    <Dialog
      appearance="manager"
      size="report"
      width={1250}
      maxHeight="92dvh"
      className="ri-dialog"
      title="上游请求分析"
      onClose={onClose}
      dismissOnTap={false}
    >
      <div className="ri-body">
        <div className="ri-line">
          时间范围{' '}
          <UsageRangePicker {...period} allowRolling rolling24={period.rolling} timezone={timezone} onChange={dates} />
          <select
            aria-label="统计粒度"
            value={unit}
            onChange={(e) => {
              reset();
              setUnit(e.target.value as Interval);
            }}
          >
            {intervals.map((k) => (
              <option key={k} value={k}>
                {units[k]}
              </option>
            ))}
          </select>
          {choice('upstream', '上游', report?.keys.map((k) => k.upstream) ?? [])}
          {choice(
            'key',
            'Key',
            report?.keys.filter((k) => !filters.upstream || filters.upstream === k.upstream).map((k) => k.id) ?? [],
            names,
          )}
          {facets
            .filter((k) => report?.options[k]?.length || filters[k])
            .map((k) => choice(k, labels[k], report?.options[k] ?? []))}
          <button
            onClick={() => {
              reset();
              setFilters({ ...filters, key: '', upstream: '' });
            }}
          >
            对比全部 Key
          </button>
          <button onClick={() => dates(period.from, period.to, period.rolling)}>刷新</button>
          {zoom && (
            <button
              onClick={() => {
                reset();
                setZoom(undefined);
              }}
            >
              还原缩放
            </button>
          )}
        </div>
        {main.isError ? (
          <p role="alert">请求分析加载失败，请检查权限或重试。</p>
        ) : !report ? (
          <p role="status">正在读取请求…</p>
        ) : (
          <>
            <div className="ri-line ri-bar">
              {Object.keys(charts).map((k) => (
                <button key={k} aria-pressed={mode === k} onClick={() => setMode(k)}>
                  {k}
                </button>
              ))}
              <span>
                {units[report.interval]} · {timezone} · 请求 {formatUsageTokens(report.summary.requests)} · Token{' '}
                {value(report.summary, 'total')} · 预估 {value(report.summary, 'cost')} · 已计价 {report.summary.priced}{' '}
                · 有计时 {report.summary.timed} · 状态未知 {report.summary.unknown}
              </span>
            </div>
            {(report.partial || report.limited || report.summary.mixed) && (
              <p role="status">
                {report.partial && '数据不完整，请缩小范围核对。'}
                {report.limited && '仅绘制最近 2000 个时间点。'}
                {report.summary.mixed && '不同币种不合计。'}
              </p>
            )}
            {mode === '费用' &&
            filters.key === initialKey &&
            wallet?.dailyUsage?.length &&
            !facets.some((k) => filters[k]) &&
            !zoom ? (
              report.interval === 'day' && !period.rolling ? (
                <Reconciliation
                  wallet={wallet}
                  report={report}
                  start={period.from}
                  end={period.to || stamp(range.until - 1).slice(0, 10)}
                />
              ) : (
                <div className="ri-line">
                  <button
                    onClick={() => {
                      setUnit('day');
                      dates(stamp(range.from).slice(0, 10), stamp(range.until - 1).slice(0, 10), false);
                    }}
                  >
                    按自然日对账
                  </button>
                </div>
              )
            ) : null}
            <Plot
              report={report}
              mode={mode}
              onSelect={(p) => {
                paginate(1);
                select(p);
              }}
              onZoom={(b) => {
                reset();
                setZoom(b);
              }}
            />
            {report.comparison.length > 1 && (
              <div className="ri-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>上游 Key</th>
                      {compare.map((k) => (
                        <th key={k}>{metrics[k]}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {report.comparison.map((r) => (
                      <tr key={r.key}>
                        <td>
                          <button onClick={() => filter('key', r.key)}>{r.name}</button>
                        </td>
                        {compare.map((k) => (
                          <td key={k}>{value(r, k)}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            <div className="ri-line">
              <b>请求明细</b>
              {detail && <button onClick={reset}>{stamp(detail.at)} ×</button>}
              <small>按请求开始时间 · — 未知 · ≈ 部分计价</small>
            </div>
            {!table ? (
              <span role="status">{selection.isError ? '明细加载失败' : '读取中…'}</span>
            ) : (
              <div className="ri-scroll">
                <table>
                  <thead>
                    <tr>
                      <th>时间</th>
                      <th>Key</th>
                      <th>模型</th>
                      <th>状态</th>
                      {cols.map((k) => (
                        <th key={k}>{metrics[k]}</th>
                      ))}
                      <th>引擎</th>
                      <th>原生会话</th>
                      <th>轮次</th>
                      <th>记录</th>
                    </tr>
                  </thead>
                  <tbody>
                    {table.rows.map((r) => (
                      <tr key={r.id}>
                        <td>{stamp(r.at)}</td>
                        <td>{names.get(r.key)}</td>
                        <td>{r.model ?? '—'}</td>
                        <td>
                          {r.status} {r.http}
                        </td>
                        {cols.map((k) => (
                          <td key={k} title={String(r[k] ?? '')}>
                            {value(r, k)}
                          </td>
                        ))}
                        <td>{r.engine}</td>
                        <td>
                          {r.session && <button onClick={() => filter('session', r.session!)}>{r.session}</button>}
                        </td>
                        <td>{r.turn}</td>
                        <td>{r.id}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>
      <div className="ri-line ri-pages">
        <span>{table?.count ?? '—'} 条</span>
        <button disabled={!table || table.page <= 1} onClick={() => paginate((table?.page ?? page) - 1)}>
          上一页
        </button>
        {table?.page ?? page}
        <button disabled={!table || table.page * 30 >= table.count} onClick={() => paginate((table?.page ?? page) + 1)}>
          下一页
        </button>
      </div>
    </Dialog>
  );
}
export function InsightEntry({ id, wallet }: { id: string; wallet?: CodexEngineBalance }) {
  const [open, setOpen] = useState(false);
  const auth = useQuery<AuthStatus>({ queryKey: ['auth-status'], queryFn: skipToken });
  if (auth.isError || auth.data?.user?.role !== 'admin') return null;
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        分析
      </button>
      {open && <RequestInsights wallet={wallet} initialKey={id} onClose={() => setOpen(false)} />}
    </>
  );
}

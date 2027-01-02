import { useMemo, useRef, useState, Fragment, type ReactNode } from 'react';
import { skipToken, useQuery } from '@tanstack/react-query';
import { fetchJSON, type CodexEngineBalance, type AuthStatus } from '../lib/api';
import {
  intervals,
  facets,
  type InsightReport,
  type InsightMetrics,
  type Interval,
  type Group,
  type Scope,
  type InsightPoint,
} from '../../../server/src/shared/request-insights';
import { Dialog } from './Dialog';
import { UsageRangePicker, shiftDate } from './UsageRangePicker';
import { numeric, formatUsageTokens, usagePercent } from './usage-report-data';
import './request-insights.css';

import { RefreshCw, SlidersHorizontal, ChevronRight, ChevronDown } from 'lucide-react';
import {
  units,
  metrics,
  series,
  defaultLines,
  type Series,
  labels,
  value,
  clock,
  midnight,
  type Bounds,
  type Metric,
} from './insight-metrics';
import { InsightFilters, caption, type Filters } from './InsightFilters';
import { currencyLabel, inCurrency } from './insight-costs';
import { AgentTimeline } from './AgentTimeline';
import { Plot, pointLabel } from './InsightPlot';
import { estimatedServerNow, displayTimeZone } from '../lib/display-clock';
import { hasPermission } from '../lib/permissions';
import type { MyPermissions } from '../lib/api';
function Reconciliation({
  wallet,
  report,
  start,
  end,
}: {
  wallet: Partial<CodexEngineBalance>;
  report: InsightReport;
  start: string;
  end: string;
}) {
  const date = clock(report.timezone);
  const local = new Map(report.points.map((point) => [date(point.at).slice(0, 10), point]));
  const days = wallet.dailyUsage
    ?.filter((row) => row.date >= start && row.date <= end)
    .sort((a, b) => b.date.localeCompare(a.date));
  if (!days?.length) return <small>暂无上游日账单</small>;
  const money = numeric;
  return (
    <div className="ri-scroll">
      <table aria-label="每日对账">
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
                <td>
                  {cost != null && cost > 0 && actualCost != null ? money(actualCost / cost) + '×' : '—'}
                </td>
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
  // Only a dimension switch may retain the last result, never a scope, filter,
  // range, detail page or timeline change. Keep its original heading until ready.
  const base = new URLSearchParams(params);
  base.delete('group');
  const identity = base.toString();
  return useQuery({
    queryKey: ['request-insights', identity, params.get('group')],
    queryFn: async ({ signal }) => ({
      ...(await fetchJSON<InsightReport>(path, { signal })),
      dimension: params.get('group') as Group | null,
    }),
    placeholderData: (data, previous) => (previous?.queryKey[1] === identity ? data : undefined),
    enabled,
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
}
type Props = {
  initialKey?: string;
  lifetime?: boolean;
  scope?: Scope;
  agent?: string;
  account?: string;
  name?: string;
  wallet?: Partial<CodexEngineBalance>;
  onClose: () => void;
};
const entries = (f: Filters) => Object.entries(f) as [Group, string][];
const titles = {
  upstream: '上游请求分析',
  platform: '全局分析',
  mine: '我的用量分析',
  tab: 'agent 用量分析',
};
function Delta({ current, prior, k }: { current: InsightMetrics; prior: InsightMetrics; k: Metric }) {
  const a = current[k],
    b = prior[k];
  if (
    a == null ||
    b == null ||
    (/cost|million/i.test(k) &&
      (current.unit !== prior.unit || current.priced !== current.requests || prior.priced !== prior.requests))
  )
    return <small>不可比</small>;
  const rate = k === 'hit' || k.endsWith('Rate');
  const change = rate ? a - b : b ? ((a - b) * 100) / b : null;
  return (
    <small title={'对比期 ' + value(prior, k)}>
      {change == null
        ? '原值 ' + value(prior, k)
        : (change > 0 ? '+' : '') + Number(change.toFixed(2)) + (rate ? ' 个百分点' : '%')}
    </small>
  );
}
type Dimension = Group | 'time';
function AnalysisGrid({
  report,
  group,
  openAgent,
  prior,
  onZoom,
  onSelect,
  lines,
  setLines,
  summaryLabel,
  children,
}: {
  children: ReactNode;
  report: InsightReport;
  group: Dimension;
  openAgent: (id: string) => void;
  prior?: InsightReport;
  onZoom: (b: Bounds) => void;
  onSelect: (p: InsightPoint) => void;
  lines: Series[];
  setLines: (v: Series[]) => void;
  summaryLabel: string;
}) {
  const [sort, order] = useState<{ k: Series | 'time'; asc: boolean }>();
  const [index, hover] = useState<number | null>(null);
  const grid = useRef<HTMLDivElement>(null);
  const byTime = group === 'time';
  const stamp = useMemo(() => clock(report.timezone), [report.timezone]);
  const columns = useMemo(
    () => (Object.keys(series) as Series[]).filter((k) => k !== 'write' || !!report.summary.write),
    [report],
  );
  const active = useMemo(
    () => columns.filter((k) => lines.includes(k) && report.summary[k] != null),
    [columns, lines, report],
  );
  const k = sort?.k ?? (byTime ? 'time' : 'requests');
  const asc = sort?.asc ?? byTime;
  const rows = useMemo(() => {
    const data =
      group === 'time'
        ? report.points.map((p, i) => ({
            ...p,
            id: String(p.at),
            name: pointLabel(report, stamp, p, true),
            i,
          }))
        : (report.groups ?? []).map((g) => ({ ...g, i: null }));
    return data.sort((a, b) => {
      const v = k === 'time' ? a.i : a[k],
        w = k === 'time' ? b.i : b[k];
      if (v == null || w == null) return Number(w != null) - Number(v != null);
      return (v - w) * (asc ? 1 : -1);
    });
  }, [report, group, k, asc, stamp]);
  function locate(i: number | null) {
    if (i === index) return;
    hover(i);
    if (i == null || !byTime || !grid.current) return;
    const box = grid.current,
      row = box.querySelector<HTMLElement>(`[data-index="${i}"]`);
    if (!row) return;
    const top = row.getBoundingClientRect().top - box.getBoundingClientRect().top;
    const head = box.querySelector('thead')!.offsetHeight;
    if (top < head || top + row.offsetHeight > box.clientHeight)
      box.scrollTop += top - (head + box.clientHeight - row.offsetHeight) / 2;
  }
  const sortButton = (key: Series | 'time') => (
    <button
      className="ri-sort"
      aria-label={(key === 'time' ? '时间' : metrics[key]) + '排序'}
      onClick={() => order({ k: key, asc: key === k ? !asc : false })}
    >
      {k === key ? (asc ? '↑' : '↓') : '↕'}
    </button>
  );
  const total = report.summary;
  return (
    <>
      <Plot report={report} lines={active} index={index} hover={locate} onSelect={onSelect} onZoom={onZoom} />
      {children}
      <div className="ri-scroll ri-grid" ref={grid}>
        <table aria-label="用量分布">
          <thead>
            <tr>
              <th aria-sort={k === 'time' ? (asc ? 'ascending' : 'descending') : undefined}>
                {group === 'time' ? <>时间{sortButton('time')}</> : labels[group]}
              </th>
              {columns.map((m) => (
                <th key={m} aria-sort={m === k ? (asc ? 'ascending' : 'descending') : undefined}>
                  <label title={m === 'perMillion' ? '每百万 Token 预估费用' : metrics[m]}>
                    <input
                      type="checkbox"
                      checked={lines.includes(m)}
                      style={{ accentColor: series[m] }}
                      onChange={(e) =>
                        setLines(e.target.checked ? [...lines, m] : lines.filter((key) => key !== m))
                      }
                    />
                    {metrics[m]}
                  </label>
                  {sortButton(m)}
                </th>
              ))}
              {!byTime && <th>请求占比</th>}
            </tr>
            <tr className="ri-sum">
              <td>{summaryLabel}</td>
              {columns.map((m) => (
                <td key={m}>
                  {value(total, m)}
                  {prior && <Delta current={total} prior={prior.summary} k={m} />}
                </td>
              ))}
              {!byTime && <td>100%</td>}
            </tr>
          </thead>
          <tbody onPointerLeave={() => hover(null)}>
            {rows.map((g) => (
              <tr
                key={g.id}
                data-index={g.i ?? undefined}
                className={index !== null && g.i === index ? 'ri-linked' : undefined}
                onPointerEnter={() => hover(g.i)}
              >
                <td>
                  {group === 'time' ? (
                    g.name
                  ) : !g.id ? (
                    ['turn', 'session', 'model'].includes(group) ? (
                      '未记录' + labels[group]
                    ) : (
                      g.name
                    )
                  ) : (
                    <div className="ri-label">
                      <span
                        className="ri-name"
                        title={
                          ['session', 'agent', 'turn'].includes(group)
                            ? `${g.name} · ${g.id}`
                            : caption(report, group, g.id)
                        }
                      >
                        {group === 'status'
                          ? caption(report, group, g.id)
                          : g.name.trim() || '未命名' + labels[group]}
                      </span>
                      {group === 'agent' && report.accessibleAgents?.includes(g.id) && (
                        <button aria-label={`${g.name} 全周期`} onClick={() => openAgent(g.id)}>
                          全周期
                        </button>
                      )}
                    </div>
                  )}
                </td>
                {columns.map((m) => (
                  <td key={m}>{value(g, m)}</td>
                ))}
                {!byTime && (
                  <td>
                    {usagePercent((100 * g.requests) / total.requests, 2)
                      .replace(/\.00%$/, '%')
                      .replace(/(\.\d)0%$/, '$1%')}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
        {!byTime && report.moreGroups && <small>只列前 500 组，可进一步筛选。</small>}
      </div>
    </>
  );
}
function RequestRows({ table }: { table: InsightReport }) {
  const [expanded, open] = useState('');
  const columns: Metric[] = ['input', 'read', 'fresh', 'output', 'hit', 'total', 'cost', 'tools'];
  const stamp = clock(table.timezone);
  return (
    <div className="ri-scroll">
      <table aria-label="请求明细">
        <thead>
          <tr>
            <th>时间</th>
            <th>模型</th>
            <th>状态</th>
            {columns.map((k) => (
              <th key={k}>{metrics[k]}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map((r) => (
            <Fragment key={r.id}>
              <tr className="ri-clickable" onClick={() => open(expanded === r.id ? '' : r.id)}>
                <td>
                  <button aria-expanded={r.id === expanded} title={stamp(r.at)}>
                    {expanded === r.id ? '⌄' : '›'} {stamp(r.at).slice(5)}
                  </button>
                </td>
                <td>{r.model ?? '—'}</td>
                <td>
                  {r.status && r.status !== 'unknown' ? caption(table, 'status', r.status) : '—'} {r.http}
                </td>
                {columns.map((k) => (
                  <td key={k} title={String(r[k] ?? '—')}>
                    {value(r, k)}
                    {table.summary.mixed && r.unit && r[k] != null && /cost|million/i.test(k)
                      ? ` ${r.unit}`
                      : ''}
                  </td>
                ))}
              </tr>
              {expanded === r.id && (
                <tr>
                  <td colSpan={3 + columns.length}>
                    <div className="ri-line ri-record">
                      {(['key', ...facets] as const).map((k) => {
                        const id = r[k];
                        return id ? (
                          <span key={k}>
                            {labels[k]} · {caption(table, k, id)}
                          </span>
                        ) : null;
                      })}
                    </div>
                    <div className="ri-line ri-record">
                      {(
                        [
                          'input',
                          'read',
                          'fresh',
                          'write',
                          'output',
                          'reasoning',
                          'tools',
                          'cost',
                          'ttft',
                          'duration',
                          'tps',
                        ] as Metric[]
                      ).map(
                        (k) =>
                          r[k] != null && (
                            <span key={k}>
                              {metrics[k]} {value(r, k)}
                              {k === 'cost' && r.unit ? ` ${r.unit}` : ''}
                            </span>
                          ),
                      )}
                    </div>
                  </td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}
export function RequestInsights({
  scope = 'upstream',
  lifetime = false,
  agent,
  account,
  initialKey,
  wallet,
  name,
  onClose,
}: Props) {
  const [inspect, openAgent] = useState<string>();
  const [currency, chooseCurrency] = useState<string>();
  const locked: Filters = agent ? { agent } : account ? { account } : {};
  const [filters, setFilters] = useState<Filters>(initialKey ? { key: initialKey } : {});
  const [panel, showPanel] = useState(false);
  const [lines, setLines] = useState<Series[]>(defaultLines);
  const [trajectory, showTrace] = useState(false);
  const [group, setGroup] = useState<Dimension>('time');
  const [unit, setUnit] = useState<Interval>('auto'),
    [zoom, setZoom] = useState<Bounds>(),
    [detail, select] = useState<InsightPoint>();
  const [page, paginate] = useState(1),
    [details, expand] = useState(false),
    [compare, toggle] = useState(false);
  const [custom, compareRange] = useState<{ from: string; to: string }>();
  const [now, tick] = useState(() => Math.floor(estimatedServerNow()));
  const [period, setPeriod] = useState(() => {
    const today = clock(displayTimeZone)(now).slice(0, 10);
    if (lifetime) return { from: '', to: '', rolling: false };
    return agent || account || scope === 'mine'
      ? { from: today, to: today, rolling: false }
      : { from: '', to: '', rolling: true };
  });
  const [zone, setZone] = useState<string>(displayTimeZone);
  const bounds = (from: string, to: string, rolling = false) => ({
    from: rolling ? now - 86400000 : from ? midnight(from, zone) : 0,
    until: to ? Math.min(now + 1, midnight(shiftDate(to, 1), zone)) : now + 1,
  });
  const range = zoom ?? bounds(period.from, period.to, period.rolling);
  const params = new URLSearchParams({
    scope,
    ...(group === 'time' ? {} : { group }),
    interval: unit,
    from: String(range.from),
    until: String(range.until),
  });
  if (trajectory && agent) {
    params.set('timeline', '1');
    params.set('agent', agent);
    params.set('limit', '1');
    params.delete('interval');
    params.delete('group');
  } else for (const [k, v] of entries({ ...filters, ...locked })) if (v) params.set(k, v);
  const main = useReport(params);
  const unitsWithCost = main.data?.summary.costByUnit;
  const selectedUnit =
    unitsWithCost?.find((item) => item.unit === currency)?.unit ?? unitsWithCost?.[0]?.unit;
  const report = useMemo(() => main.data && inCurrency(main.data, selectedUnit), [main.data, selectedUnit]);
  const displayed = main.data?.dimension ?? 'time';
  const timezone = report?.timezone ?? zone,
    stamp = clock(timezone);
  const prev = custom
    ? bounds(custom.from, custom.to)
    : { from: range.from - (range.until - range.from), until: range.from };
  const priorParams = new URLSearchParams(params);
  priorParams.set('from', String(prev.from));
  priorParams.set('until', String(prev.until));
  priorParams.set('limit', '1');
  const valid = prev.from >= 0 && prev.from < prev.until;
  const previous = useReport(priorParams, !trajectory && compare && valid);
  const sub = new URLSearchParams(params);
  sub.set('page', String(page));
  if (detail) {
    sub.set('from', String(detail.at));
    sub.set('until', String(detail.until));
  }
  const separate = !!detail || page !== 1,
    selection = useReport(sub, separate && details);
  const table = separate ? selection.data : main.data;
  function reset() {
    paginate(1);
    select(undefined);
  }
  function apply(f: Filters) {
    reset();
    showPanel(false);
    setFilters(f);
  }
  function dates(from: string, to: string, rolling: boolean) {
    reset();
    setZone(timezone);
    tick(Math.floor(estimatedServerNow()));
    setZoom(undefined);
    setPeriod({ from, to, rolling });
  }
  const dims: Group[] = [
    'model',
    'project',
    ...(agent ? [] : ['agent' as const]),
    'account',
    'engine',
    'session',
    'turn',
    'key',
    'upstream',
    'user',
    'effort',
    'status',
    'context',
    'cacheState',
  ];
  const options = dims.filter(
    (k) =>
      k === group ||
      (!locked[k] &&
        (k === 'key' || k === 'upstream' ? !!report?.keys.length : !!report?.options[k]?.length)),
  );
  const active = entries(filters),
    title = titles[scope];
  const root = account ? (name ?? account) : '清空筛选';
  const canReconcile =
    wallet?.dailyUsage?.length &&
    ((initialKey && filters.key === initialKey && active.length === 1) || (account && !active.length)) &&
    !zoom;
  const tabName = agent ? (report?.names?.agent?.[agent] ?? name) : undefined;
  return (
    <Dialog
      appearance="manager"
      size="report"
      maxHeight="92dvh"
      maxWidth="min(1220px, 96vw)"
      className="ri-dialog"
      title={title}
      hideTitle
      onClose={onClose}
      dismissOnTap={false}
      actions={
        <div className="ri-toolbar">
          {agent && (
            <div className="ri-tabs" role="group" aria-label="分析主题">
              {tabName && <span title={tabName}>{tabName}</span>}
              <button aria-pressed={!trajectory} onClick={() => showTrace(false)}>
                用量
              </button>
              <button
                aria-pressed={trajectory}
                onClick={() => {
                  reset();
                  showPanel(false);
                  showTrace(true);
                }}
              >
                轨迹
              </button>
            </div>
          )}
          <span className="ri-fill" />
          <div className="ri-controls">
            {agent && (
              <button
                aria-pressed={!range.from}
                onClick={() => {
                  apply({});
                  toggle(false);
                  setUnit('auto');
                  dates('', '', false);
                }}
              >
                全周期
              </button>
            )}
            <UsageRangePicker
              {...period}
              allowRolling
              rolling24={period.rolling}
              timezone={timezone}
              onChange={dates}
            />
            {!trajectory && (
              <>
                <select
                  aria-label="统计粒度"
                  value={unit}
                  onChange={(e) => {
                    reset();
                    setUnit(e.target.value as Interval);
                  }}
                >
                  {intervals.map((k) => (
                    <option value={k} key={k}>
                      {units[k]}
                    </option>
                  ))}
                </select>
                {unitsWithCost?.length ? (
                  <select
                    aria-label="费用币种"
                    value={selectedUnit}
                    onChange={(e) => chooseCurrency(e.target.value)}
                  >
                    {unitsWithCost.map(({ unit, cost }) => (
                      <option key={unit} value={unit}>
                        {currencyLabel(unit)} {numeric(cost)}
                      </option>
                    ))}
                  </select>
                ) : report?.summary.unit ? (
                  <span>{currencyLabel(report.summary.unit)}</span>
                ) : null}
                <button aria-pressed={compare} onClick={() => toggle(!compare)}>
                  对比上期
                </button>
                <button
                  aria-expanded={panel}
                  disabled={!report || main.isPlaceholderData}
                  onClick={() => showPanel(!panel)}
                >
                  <SlidersHorizontal size={14} />
                  筛选{active.length ? ` (${active.length})` : ''}
                </button>
              </>
            )}
            <button
              aria-label="刷新"
              title="刷新"
              disabled={main.isFetching}
              onClick={() => {
                tick(Math.floor(estimatedServerNow()));
                if (zoom || (period.to && period.to < stamp(now).slice(0, 10))) void main.refetch();
              }}
            >
              <RefreshCw size={14} />
            </button>
          </div>
        </div>
      }
    >
      <div className="ri-body" aria-busy={main.isFetching}>
        {!trajectory && (account || active.length > 0 || zoom) && (
          <div className="ri-line ri-path">
            {active.length > 0 ? (
              <button onClick={() => apply({})}>{root}</button>
            ) : account ? (
              <span>{root}</span>
            ) : null}
            {active.map(([k, id]) => (
              <button
                key={k}
                aria-label={'移除' + labels[k]}
                title={caption(report, k, id)}
                onClick={() => {
                  const next = { ...filters };
                  delete next[k];
                  apply(next);
                }}
              >
                {labels[k]} · {caption(report, k, id)} ×
              </button>
            ))}
            {zoom && (
              <button
                onClick={() => {
                  reset();
                  setZoom(undefined);
                }}
              >
                还原缩放 · {stamp(zoom.from).slice(5, 16)} – {stamp(zoom.until - 1).slice(5, 16)}
              </button>
            )}
          </div>
        )}
        {panel && report && (
          <InsightFilters
            report={report}
            filters={filters}
            apply={apply}
            close={() => showPanel(false)}
            locked={locked}
          />
        )}
        {!trajectory && compare && (
          <div className="ri-line">
            <span>对比期</span>{' '}
            <UsageRangePicker
              timezone={timezone}
              from={custom?.from ?? stamp(prev.from).slice(0, 10)}
              to={custom?.to ?? stamp(prev.until - 1).slice(0, 10)}
              onChange={(from, to) => {
                setZone(timezone);
                compareRange({ from, to });
              }}
            />
            {custom ? (
              <button onClick={() => compareRange(undefined)}>恢复等长上期</button>
            ) : (
              <small>
                {valid
                  ? stamp(prev.from).slice(5, 19) + ' – ' + stamp(prev.until - 1).slice(5, 19)
                  : '请选择对比日期'}
              </small>
            )}
            {valid &&
              (previous.isError
                ? '对比读取失败'
                : !previous.data
                  ? '读取中…'
                  : previous.data.partial
                    ? '对比期数据不完整'
                    : '')}
          </div>
        )}
        {main.isError ? (
          <p role="alert">
            用量分析加载失败，请检查权限或重试。<button onClick={() => void main.refetch()}>重试</button>
          </p>
        ) : !report ? (
          <p role="status">正在读取用量…</p>
        ) : trajectory ? (
          report.timeline ? (
            <AgentTimeline key={params.toString()} timeline={report.timeline} timezone={timezone} />
          ) : (
            <p role="status">暂无轨迹</p>
          )
        ) : !report.summary.requests ? (
          <p className="ri-empty" role="status">
            所选范围内没有请求
          </p>
        ) : (
          <>
            {report.truncated ? (
              <small role="status">仅统计部分记录</small>
            ) : report.limited ? (
              <small role="status">仅显示最近 2,000 个时间点</small>
            ) : null}
            <AnalysisGrid
              key={displayed + range.from + range.until + unit}
              report={report}
              group={displayed}
              lines={lines}
              setLines={setLines}
              openAgent={openAgent}
              summaryLabel={
                period.from && period.from === period.to && !zoom && period.from === stamp(now).slice(0, 10)
                  ? '今天合计'
                  : '合计'
              }
              prior={
                compare && valid && previous.data
                  ? inCurrency(previous.data, selectedUnit ?? report.summary.unit)
                  : undefined
              }
              onSelect={(p) => {
                paginate(1);
                select(p);
              }}
              onZoom={(b) => {
                reset();
                setZoom(b);
              }}
            >
              <div className="ri-line ri-dim" role="group" aria-label="分组维度">
                <button aria-pressed={group === 'time'} onClick={() => setGroup('time')}>
                  时间
                </button>
                {options.map((k) => (
                  <button key={k} aria-pressed={group === k} onClick={() => setGroup(k)}>
                    {labels[k]}
                  </button>
                ))}
              </div>
            </AnalysisGrid>
            {!!canReconcile &&
              wallet &&
              (report.interval === 'day' && !period.rolling ? (
                <Reconciliation
                  wallet={wallet}
                  report={report}
                  start={period.from}
                  end={period.to || stamp(range.until - 1).slice(0, 10)}
                />
              ) : (
                <button
                  onClick={() => {
                    setUnit('day');
                    dates(stamp(range.from).slice(0, 10), stamp(range.until - 1).slice(0, 10), false);
                  }}
                >
                  按自然日对账
                </button>
              ))}
          </>
        )}
      </div>
      {!trajectory && !!report?.summary.requests && (
        <>
          <div className="ri-line ri-pages">
            <button aria-expanded={details} onClick={() => expand(!details)}>
              {details ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              {report.settled ? '用量记录' : '请求明细'} · {table?.count ?? '—'}
            </button>
            {detail && <button onClick={reset}>{stamp(detail.at).slice(5, 19)} ×</button>}
            <span className="ri-fill" />
            {details && (
              <>
                <button disabled={!table || table.page <= 1} onClick={() => paginate(page - 1)}>
                  上一页
                </button>
                {table?.page ?? page}
                <button
                  disabled={!table || table.page * 30 >= table.count}
                  onClick={() => paginate(page + 1)}
                >
                  下一页
                </button>
              </>
            )}
          </div>
          {details &&
            (!table ? (
              <span role="status">{selection.isError ? '明细加载失败' : '读取中…'}</span>
            ) : (
              <RequestRows table={table} />
            ))}
        </>
      )}
      {inspect && (
        <RequestInsights scope="tab" agent={inspect} lifetime onClose={() => openAgent(undefined)} />
      )}
    </Dialog>
  );
}
export function AnalysisButton({
  children = '分析',
  className = 'ri-entry',
  label,
  title,
  ...props
}: Omit<Props, 'onClose'> & { children?: ReactNode; className?: string; label?: string; title?: string }) {
  const [opened, open] = useState(false);
  const access = useQuery<MyPermissions>({ queryKey: ['rbac-me'], queryFn: skipToken });
  const auth = useQuery<AuthStatus>({ queryKey: ['auth-status'], queryFn: skipToken });
  const admin =
    auth.data?.user?.role === 'admin' &&
    !auth.isError &&
    !access.isError &&
    hasPermission(access.data, 'settings');
  if ((!props.scope || props.scope === 'platform') && !admin && !props.account) return null;
  const scope = props.account && !admin ? 'mine' : props.scope;
  return (
    <>
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={opened}
        aria-label={label}
        title={title}
        className={className}
        onClick={(e) => {
          e.stopPropagation();
          open(true);
        }}
      >
        {children}
      </button>
      {opened && (
        <RequestInsights
          {...props}
          scope={scope}
          key={JSON.stringify([props.agent, props.account, auth.data?.user?.id, scope])}
          onClose={() => open(false)}
        />
      )}
    </>
  );
}
export function InsightEntry({ id, wallet }: { id: string; wallet?: CodexEngineBalance }) {
  return <AnalysisButton className="" initialKey={id} wallet={wallet} />;
}

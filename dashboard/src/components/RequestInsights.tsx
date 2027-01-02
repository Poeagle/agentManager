import { TableFrame, TableSpanningCell } from './table/DataTable';
import { useEffect, useMemo, useRef, useState, Fragment, type ReactNode } from 'react';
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

import { RefreshCw, LockKeyhole, ChevronRight, ChevronDown } from 'lucide-react';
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
import { useDailyUsageScope } from '../lib/use-daily-user-usage';
import { useQueryClient } from '@tanstack/react-query';
import { TodayRows } from './TodayRows';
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
      <TableFrame
        pagination={false}
        tableClassName=""
        label="每日对账"
        header={
          <>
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
          </>
        }
      >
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
      </TableFrame>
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
  model?: string;
  fixed?: { range: Bounds; filters: Filters; title: string };
  lifetime?: boolean;
  scope?: Scope;
  agent?: string;
  account?: string;
  name?: string;
  wallet?: Partial<CodexEngineBalance>;
  onClose: () => void;
};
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
    (/cost|million/i.test(k) && (current.priced !== current.requests || prior.priced !== prior.requests))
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
  onModel,
  today,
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
  openAgent?: (id: string) => void;
  onModel: (id: string) => void;
  today: boolean;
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
            id: `${p.at}:${i}`,
            name:
              (report.interval === 'turn' ? `第 ${report.count - report.points.length + i + 1} 轮 · ` : '') +
              pointLabel(report, stamp, p, true),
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
  const daily = today && (group === 'account' || group === 'project' || group === 'model');
  return (
    <>
      <Plot report={report} lines={active} index={index} hover={locate} onSelect={onSelect} onZoom={onZoom} />
      {children}
      <div className="ri-scroll ri-grid" ref={grid} onPointerLeave={() => hover(null)}>
        <TableFrame
          pagination={false}
          tableClassName=""
          label="用量分布"
          header={
            <>
              <th aria-sort={k === 'time' ? (asc ? 'ascending' : 'descending') : undefined}>
                {group === 'time' ? (
                  <>
                    {report.interval === 'turn' ? '轮次 · 时间' : '时间'}
                    {sortButton('time')}
                  </>
                ) : (
                  labels[group]
                )}
              </th>
              {daily && group === 'account' && <th>余额</th>}
              {columns.map((m) => (
                <th key={m} aria-sort={m === k ? (asc ? 'ascending' : 'descending') : undefined}>
                  <label title={metrics[m]}>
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
            </>
          }
          summary={
            <tr className="ri-sum">
              <td>{summaryLabel}</td>
              {daily && group === 'account' && <td />}
              {columns.map((m) => (
                <td key={m}>
                  {value(total, m)}
                  {prior && <Delta current={total} prior={prior.summary} k={m} />}
                </td>
              ))}
              {!byTime && <td>100%</td>}
            </tr>
          }
        >
          {daily ? (
            <TodayRows group={group} rows={rows} columns={columns} onModel={onModel} total={total.requests} />
          ) : (
            rows.map((g) => (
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
                      {group === 'model' ? (
                        <button className="ri-name" onClick={() => onModel(g.id)}>
                          {g.name}
                        </button>
                      ) : (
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
                      )}
                      {openAgent && group === 'agent' && report.accessibleAgents?.includes(g.id) && (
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
            ))
          )}
        </TableFrame>
        {!byTime && report.moreGroups && <small>只列前 500 组，可进一步筛选。</small>}
      </div>
    </>
  );
}
function RequestRows({ table }: { table: InsightReport }) {
  const [expanded, open] = useState('');
  const columns: Metric[] = ['requests', 'input', 'read', 'fresh', 'output', 'hit', 'total', 'cost', 'tools'];
  const stamp = clock(table.timezone);
  return (
    <div className="ri-scroll">
      <TableFrame
        pagination={false}
        tableClassName=""
        label={table.interval === 'turn' ? '轮次明细' : table.settled ? '用量记录' : '请求明细'}
        header={
          <>
            <th>时间</th>
            <th>模型</th>
            <th>状态</th>
            {columns.map((k) => (
              <th key={k}>{metrics[k]}</th>
            ))}
          </>
        }
      >
        {table.rows.map((r) => (
          <Fragment key={r.id}>
            <tr className="ri-clickable" onClick={() => open(expanded === r.id ? '' : r.id)}>
              <td>
                <button aria-expanded={r.id === expanded} title={stamp(r.at)}>
                  {expanded === r.id ? '⌄' : '›'} {r.settled ? '整轮结算 ' : ''} {stamp(r.at).slice(5)}
                </button>
              </td>
              <td>{r.model ?? '—'}</td>
              <td>
                {r.status && r.status !== 'unknown' ? caption(table, 'status', r.status) : '—'} {r.http}
              </td>
              {columns.map((k) => (
                <td key={k} title={String(r[k] ?? '—')}>
                  {value(r, k)}
                </td>
              ))}
            </tr>
            {expanded === r.id && (
              <tr>
                <TableSpanningCell columnCount={3 + columns.length}>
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
                          </span>
                        ),
                    )}
                  </div>
                </TableSpanningCell>
              </tr>
            )}
          </Fragment>
        ))}
      </TableFrame>
    </div>
  );
}
export function RequestInsights({
  scope = 'upstream',
  lifetime = false,
  agent,
  account,
  initialKey,
  model,
  fixed,
  wallet,
  name,
  onClose,
}: Props) {
  const [inspect, openAgent] = useState<string>();
  const [inspectModel, setModel] = useState<string>();
  const personal = scope === 'mine' && !account && !model;
  const free = !agent && !account && !initialKey && !model && scope !== 'mine';
  const focus = useRef<HTMLDivElement>(null);
  const locked = { agent, account, key: initialKey, model };
  const [filters, setFilters] = useState<Filters>(fixed?.filters ?? {});
  const [chosen, setLines] = useState<Series[]>();
  const [trajectory, showTrace] = useState(false);
  const [group, setGroup] = useState<Dimension>(personal ? 'model' : 'time');
  const [unit, setUnit] = useState<Interval>('auto'),
    [zoom, setZoom] = useState<Bounds>(),
    [detail, select] = useState<InsightPoint>();
  const [page, paginate] = useState(1),
    [details, expand] = useState(false),
    [compare, toggle] = useState(false);
  const [custom, compareRange] = useState<{ from: string; to: string }>();
  const [now, tick] = useState(() => Math.floor(estimatedServerNow()));
  const client = useQueryClient();
  const user = client.getQueryData<AuthStatus>(['auth-status'])?.user;
  const { queryKey } = useDailyUsageScope(user?.id ?? '');
  useEffect(() => {
    if (!personal && !agent) return;
    return client.getQueryCache().subscribe((event) => {
      if (
        event.type === 'updated' &&
        event.action.type === 'success' &&
        (agent
          ? event.query.queryKey[0] === 'tab-usage' && event.query.queryKey[1] === agent
          : event.query.queryKey.length === queryKey.length &&
            queryKey.every((part, i) => event.query.queryKey[i] === part))
      )
        tick(Math.floor(estimatedServerNow()));
    });
  }, [client, personal, queryKey, agent]);
  const [period, setPeriod] = useState(() => {
    const today = clock(displayTimeZone)(now).slice(0, 10);
    if (lifetime) return { from: '', to: '', rolling: false };
    return agent || account || initialKey || scope === 'mine'
      ? { from: today, to: today, rolling: false }
      : { from: '', to: '', rolling: true };
  });
  const [zone, setZone] = useState<string>(displayTimeZone);
  const bounds = (from: string, to: string, rolling = false) => ({
    from: rolling ? now - 86400000 : from ? midnight(from, zone) : 0,
    until: to ? Math.min(now + 1, midnight(shiftDate(to, 1), zone)) : now + 1,
  });
  const range = fixed?.range ?? zoom ?? bounds(period.from, period.to, period.rolling);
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
  } else {
    const multi: Filters = {};
    for (const [k, ids] of Object.entries(filters)) {
      if (ids?.length === 1) params.set(k, ids[0]);
      else if (ids?.length) multi[k as Group] = ids;
    }
    if (Object.keys(multi).length) params.set('multi', JSON.stringify(multi));
    for (const [k, id] of Object.entries(locked)) if (id) params.set(k, id);
  }
  const main = useReport(params);
  const report = main.data;
  const filterOptions = useRef<InsightReport | undefined>(undefined);
  if (report && !trajectory) filterOptions.current = report;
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
    setZoom(undefined);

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
    'agent',
    'account',
    'engine',
    'session',
    'key',
    'upstream',
    'user',
    'origin',
  ];
  const options = dims.filter(
    (k) =>
      k === group ||
      (!(k in locked && locked[k as keyof typeof locked]) &&
        ((personal && ['model', 'project', 'account'].includes(k)) ||
          (k === 'key' || k === 'upstream' ? !!report?.keys.length : !!report?.options[k]?.length))),
  );
  const title = titles[scope];
  const canReconcile = wallet?.dailyUsage?.length && (initialKey || account) && !model && !zoom;
  const tabName = agent ? (report?.names?.agent?.[agent] ?? name) : undefined;
  const scopeLabel =
    fixed?.title ??
    (agent
      ? (tabName ?? 'agent')
      : account
        ? (name ?? account)
        : initialKey
          ? caption(report, 'key', initialKey)
          : personal
            ? '我的用量'
            : '用量分析');
  const today = clock(timezone)(now).slice(0, 10);
  const periodLabel = !period.from ? '全周期' : period.from === today ? '今天' : period.from;
  return (
    <Dialog
      appearance="manager"
      initialFocus={focus}
      size="report"
      maxHeight="92dvh"
      maxWidth="96vw"
      className="ri-dialog"
      title={title}
      hideTitle
      onClose={onClose}
      dismissOnTap={false}
      actions={
        <div className="ri-toolbar" ref={focus} tabIndex={-1}>
          <strong title={scopeLabel}>{scopeLabel}</strong>
          {!free && (
            <span className="ri-lock">
              <LockKeyhole size={12} />
              {model && <b>{model}</b>}
              {!fixed && !agent && periodLabel}
            </span>
          )}
          {agent &&
            !model &&
            (['全周期', '今天'] as const).map((label) => (
              <button
                key={label}
                aria-pressed={periodLabel === label}
                onClick={() => {
                  const day = label === '今天' ? stamp(estimatedServerNow()).slice(0, 10) : '';
                  dates(day, day, false);
                }}
              >
                {label}
              </button>
            ))}
          {!trajectory && report && (
            <small>
              {report.truncated
                ? '仅统计部分记录'
                : report.limited
                  ? '仅显示最近 2,000 个时间点'
                  : report.interval === 'request'
                    ? '每行 1 次模型请求'
                    : report.interval === 'turn'
                      ? '每行 1 轮 · 请求次数为轮内合计'
                      : report.settled
                        ? '含整轮结算 · 按结算时间'
                        : ''}
            </small>
          )}
          {agent && !model && (
            <div className="ri-tabs" role="group" aria-label="分析主题">
              <button aria-pressed={!trajectory} onClick={() => showTrace(false)}>
                用量
              </button>
              <button
                aria-pressed={trajectory}
                onClick={() => {
                  reset();

                  showTrace(true);
                }}
              >
                轨迹
              </button>
            </div>
          )}
          <span className="ri-fill" />
          <div className="ri-controls">
            {free && (
              <UsageRangePicker
                {...period}
                allowRolling
                rolling24={period.rolling}
                timezone={timezone}
                onChange={dates}
              />
            )}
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
                {free && (
                  <button aria-pressed={compare} onClick={() => toggle(!compare)}>
                    对比上期
                  </button>
                )}
              </>
            )}
            <button
              aria-label="刷新"
              title="刷新"
              disabled={main.isFetching}
              onClick={() => {
                if (zoom) {
                  reset();
                  setZoom(undefined);
                }
                tick(Math.floor(estimatedServerNow()));
                if (fixed || zoom || (period.to && period.to < stamp(now).slice(0, 10))) void main.refetch();
              }}
            >
              <RefreshCw size={14} />
            </button>
          </div>
        </div>
      }
    >
      <div className="ri-body" aria-busy={main.isFetching}>
        {free && filterOptions.current && (
          <InsightFilters report={filterOptions.current} filters={filters} apply={apply} />
        )}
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
        {!trajectory && !!report?.omittedRequests && (
          <small role="status">
            {report.omittedRequests} 次请求缺少{report.interval === 'turn' ? '轮次标识' : '逐笔回执'}
            ，未计入本视图{report.interval !== 'turn' && agent ? '，可切换逐轮查看' : ''}
          </small>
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
            {report.omittedRequests ? '所选粒度没有可核实的数据' : '所选范围内没有请求'}
          </p>
        ) : (
          <>
            <AnalysisGrid
              key={displayed + range.from + range.until + unit}
              report={report}
              group={displayed}
              lines={
                chosen ??
                (report.interval === 'request' ? defaultLines.filter((k) => k !== 'requests') : defaultLines)
              }
              setLines={setLines}
              today={personal}
              openAgent={free ? openAgent : undefined}
              onModel={setModel}
              summaryLabel={
                period.from && period.from === period.to && !zoom && period.from === stamp(now).slice(0, 10)
                  ? '今天合计'
                  : '合计'
              }
              prior={compare && valid && previous.data ? previous.data : undefined}
              onSelect={(p) => {
                paginate(1);
                if (report.interval !== 'turn') select(p);
              }}
              onZoom={(b) => {
                if (!free) return;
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
              {report.interval === 'turn' ? '轮次明细' : report.settled ? '用量记录' : '请求明细'} ·{' '}
              {table?.count ?? '—'}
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
      {inspectModel && (
        <RequestInsights
          scope={scope}
          account={account}
          initialKey={initialKey}
          agent={agent}
          model={inspectModel}
          fixed={{
            range,
            filters: { ...filters, model: undefined },
            title:
              scopeLabel +
              ' · ' +
              (free
                ? stamp(range.from).slice(5, 16) + ' – ' + stamp(range.until - 1).slice(5, 16)
                : periodLabel),
          }}
          onClose={() => setModel(undefined)}
        />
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

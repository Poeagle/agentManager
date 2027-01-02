import { TableFrame, TableSpanningCell } from './table/DataTable';
import {
  memo,
  useLayoutEffect,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  Fragment,
  type ReactNode,
} from 'react';
import { skipToken, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, fetchJSON, type AuthStatus } from '../lib/api';
import {
  intervals,
  reportDimensions,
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
import { usagePercent } from './usage-report-data';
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
  type FilterOptions,
  fields,
  caption,
  pointLabel,
} from './insight-metrics';
import { InsightFilters, type Filters } from './InsightFilters';
import { TodayRows } from './TodayRows';
import { AgentTimeline } from './AgentTimeline';
import { Plot } from './InsightPlot';
import { estimatedServerNow, displayTimeZone } from '../lib/display-clock';
import { hasPermission } from '../lib/permissions';
import type { MyPermissions } from '../lib/api';
function useReport(windowId: string, params: URLSearchParams, enabled = true, reuse = false) {
  const path = '/agent-management/upstreams/insights?' + params;
  // Only a dimension switch may retain the last result, never a scope, filter,
  // range, detail page or timeline change. Keep its original heading until ready.
  const base = new URLSearchParams(params);
  base.delete('group');
  const identity = base.toString();
  return useQuery({
    queryKey: ['request-insights', windowId, identity, params.get('group')],
    queryFn: async ({ signal }) => ({
      ...(await fetchJSON<InsightReport>(path, { signal })),
      dimension: params.get('group') as Group | null,
    }),
    placeholderData: (data, previous) =>
      previous?.queryKey[1] === windowId && previous.queryKey[2] === identity ? data : undefined,
    enabled,
    retry: false,
    staleTime: reuse ? 30_000 : 0,
    gcTime: reuse ? 30_000 : 0,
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
  accounts?: string[];
  onManage?: () => void;
  name?: string;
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
const requestLines = defaultLines.filter((k) => k !== 'requests');
type Dimension = Group | 'time';
type AnalysisProps = {
  options: Dimension[];
  changeGroup: (k: Dimension) => void;
  report: InsightReport;
  group: Dimension;
  openAgent: (id: string) => void;
  onModel: (id: string) => void;
  today: boolean;
  prior?: InsightReport;
  onZoom: (b: Bounds) => void;
  onSelect: (p: InsightPoint) => void;
  lines: Series[];
  setLines: (v: Series[]) => void;
  summaryLabel: string;
};

function AnalysisGrid(props: AnalysisProps) {
  const { report, group: initial, options, lines, onSelect, onZoom, changeGroup, today } = props;
  const [local, choose] = useState(initial);
  const group = report.breakdowns && options.includes(local) ? local : initial;
  const [index, hover] = useState<number | null>(null);
  const locate = useRef<((i: number | null) => void) | null>(null);
  const columns = useMemo(
    () =>
      (Object.keys(series) as Series[]).filter((k) =>
        k === 'weeklyQuota'
          ? report.summary.weeklyQuota !== undefined
          : k !== 'write' || !!report.summary.write,
      ),
    [report],
  );
  const active = useMemo(
    () => columns.filter((k) => lines.includes(k) && report.summary[k] != null),
    [columns, lines, report],
  );
  // Only the first viewport of each ranking is mounted. Switching toggles
  // visibility without rebuilding the plot, query observers or table cells.
  const panels = report.breakdowns && !today ? options : [group];
  const graph = useMemo(
    () => (
      <Plot
        report={report}
        lines={active}
        index={index}
        hover={(i) => {
          hover(i);
          locate.current?.(i);
        }}
        onSelect={onSelect}
        onZoom={onZoom}
      />
    ),
    [report, active, index, onSelect, onZoom],
  );
  return (
    <>
      {graph}
      <div className="ri-line ri-dim" role="group" aria-label="分组维度">
        {options.map((k) => (
          <button
            key={k}
            aria-pressed={group === k}
            onClick={() => {
              hover(null);
              choose(k);
              changeGroup(k);
            }}
          >
            {k === 'time' ? '时间' : labels[k]}
          </button>
        ))}
      </div>
      <div className="ri-stack">
        {panels.map((k) => (
          <div key={k} className="ri-panel" aria-hidden={k !== group} inert={k !== group}>
            <DistributionTable
              config={props}
              group={k}
              columns={columns}
              index={k === group ? index : null}
              hover={hover}
              locateRef={locate}
            />
          </div>
        ))}
      </div>
    </>
  );
}

const DistributionTable = memo(function DistributionTable({
  config,
  group,
  columns,
  index,
  hover,
  locateRef,
}: {
  config: AnalysisProps;
  group: Dimension;
  columns: Series[];
  index: number | null;
  hover: (i: number | null) => void;
  locateRef: { current: ((i: number | null) => void) | null };
}) {
  const { report, openAgent, onModel, today, prior, lines, setLines, summaryLabel } = config;
  const [sort, order] = useState<{ k: Series | 'time'; asc: boolean }>();
  const grid = useRef<HTMLDivElement>(null);
  const byTime = group === 'time';
  const sample = !byTime && index != null ? report.points[index] : undefined;
  const breakdown = group === 'time' ? undefined : report.breakdowns?.[group];
  const slice = index == null ? undefined : breakdown?.points[index];
  const focused = useMemo(() => {
    if (!sample || group === 'time') return;
    if (slice === undefined) return sample.groups ? sample : undefined;
    if (typeof slice !== 'string') return { ...sample, ...slice };
    const name = slice ? caption(report, group, slice) : '未归属';
    return { ...sample, groups: [{ ...sample, id: slice, name }] };
  }, [sample, group, slice, report]);
  const stamp = useMemo(() => clock(report.timezone), [report.timezone]);
  const k = sort?.k ?? (byTime ? 'time' : 'requests');
  const asc = sort?.asc ?? byTime;
  const timeRows = useMemo(
    () => (byTime ? report.points.map((p, i) => ({ ...p, id: String(i), name: '', i })) : []),
    [byTime, report.points],
  );
  const rows = useMemo(() => {
    if (byTime && k === 'time' && asc) return timeRows;
    const data =
      group === 'time'
        ? timeRows.slice()
        : (focused?.groups ?? breakdown?.groups ?? report.groups ?? []).map((g) => ({ ...g, i: null }));
    return data.sort((a, b) => {
      const v = k === 'time' ? a.i : a[k],
        w = k === 'time' ? b.i : b[k];
      if (v == null || w == null) return Number(w != null) - Number(v != null);
      return (v - w) * (asc ? 1 : -1);
    });
  }, [report, focused, breakdown, group, k, asc, byTime, timeRows]);
  // Time rows are single line. Keep a small overscan around the viewport, including
  // when the plot jumps straight to a row not mounted in the current window.
  const daily = !focused && today && (group === 'account' || group === 'project' || group === 'model');
  const windowed = !daily && rows.length > 20;
  const [offset, setStart] = useState(0);
  const start = windowed ? Math.min(offset, Math.max(0, rows.length - 20)) : 0;
  const rowHeight = 33;
  const end = windowed ? Math.min(start + 20, rows.length) : rows.length;
  const positions = useMemo(
    () => (byTime && windowed && rows !== timeRows ? new Map(rows.map((r, n) => [r.i, n])) : null),
    [byTime, windowed, rows, timeRows],
  );
  function windowAt(scroll: number) {
    setStart(Math.max(0, Math.min(rows.length - 20, Math.floor(scroll / rowHeight) - 3)));
  }
  function spacer(n: number) {
    return (
      n > 0 && (
        <tr aria-hidden="true">
          <td
            colSpan={columns.length + (byTime ? 1 : 2)}
            style={{ height: n * rowHeight, padding: 0, border: 0 }}
          />
        </tr>
      )
    );
  }
  function locate(i: number | null) {
    if (grid.current?.parentElement?.inert) return;
    if (i == null || !byTime || !grid.current) return;
    const box = grid.current;
    const position = rows === timeRows && windowed ? i : positions?.get(i);
    if (position != null) {
      const height = box.clientHeight - box.querySelector('thead')!.offsetHeight;
      const top = position * rowHeight + (box.querySelector<HTMLElement>('.ri-unplaced')?.offsetHeight ?? 0);
      if (top < box.scrollTop || top + rowHeight > box.scrollTop + height) {
        box.scrollTop = top - (height - rowHeight) / 2;
        windowAt(box.scrollTop);
      }
      return;
    }
    const row = box.querySelector<HTMLElement>(`[data-index="${i}"]`);
    if (!row) return;
    const top = row.getBoundingClientRect().top - box.getBoundingClientRect().top;
    const head = box.querySelector('thead')!.offsetHeight;
    if (top < head || top + row.offsetHeight > box.clientHeight)
      box.scrollTop += top - (head + box.clientHeight - row.offsetHeight) / 2;
  }
  useLayoutEffect(() => {
    if (!byTime) return;
    locateRef.current = locate;
    return () => {
      locateRef.current = null;
    };
  });
  const sortButton = (key: Series | 'time') => (
    <button
      className="ri-sort"
      aria-label={(key === 'time' ? '时间' : metrics[key]) + '排序'}
      onClick={() => order({ k: key, asc: key === k ? !asc : false })}
    >
      {k === key ? (asc ? '↑' : '↓') : '↕'}
    </button>
  );
  const total = focused ?? report.summary;
  return (
    <>
      <div
        className="ri-scroll ri-grid"
        ref={grid}
        onScroll={windowed ? (e) => windowAt(e.currentTarget.scrollTop) : undefined}
        onPointerLeave={() => hover(null)}
      >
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
                  <label
                    title={
                      m === 'weeklyQuota'
                        ? '按账号所选时段覆盖的整小时总费用占比分摊周额度，多个账号分别查看。≈ 仅含可估部分，— 代表无有效样本或不适用'
                        : metrics[m]
                    }
                  >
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
              <td>{focused ? pointLabel(report, stamp, focused, true) : summaryLabel}</td>
              {daily && group === 'account' && <td />}
              {columns.map((m) => (
                <td key={m}>
                  {value(total, m)}
                  {prior && !focused && <Delta current={total} prior={prior.summary} k={m} />}
                </td>
              ))}
              {!byTime && <td>100%</td>}
            </tr>
          }
        >
          {byTime && report.unplaced && (
            <tr className="ri-unplaced">
              <td>{report.interval === 'turn' ? '未归属轮次' : '仅整轮结算'}</td>
              {columns.map((m) => (
                <td key={m}>{value(report.unplaced!, m)}</td>
              ))}
            </tr>
          )}
          {windowed && spacer(start)}
          {daily ? (
            <TodayRows group={group} rows={rows} columns={columns} onModel={onModel} total={total.requests} />
          ) : (
            rows.slice(windowed ? start : 0, end).map((g) => (
              <tr
                key={g.id}
                style={windowed ? { height: rowHeight } : undefined}
                data-index={g.i ?? undefined}
                className={index !== null && g.i === index ? 'ri-linked' : undefined}
                onPointerEnter={() => hover(g.i)}
              >
                <td>
                  {group === 'time' ? (
                    pointLabel(report, stamp, report.points[g.i!], true)
                  ) : !g.id ? (
                    ['turn', 'session', 'model'].includes(group) ? (
                      '未记录' + labels[group]
                    ) : (
                      g.name
                    )
                  ) : (
                    <div className="ri-label">
                      {group === 'model' || group === 'agent' ? (
                        <button
                          className="ri-name"
                          title={g.id}
                          onClick={() => (group === 'model' ? onModel(g.id) : openAgent(g.id))}
                        >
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
          {windowed && spacer(rows.length - end)}
        </TableFrame>
        {!byTime && (focused ?? breakdown ?? report).moreGroups && (
          <small>只列前 {rows.length} 组，可进一步筛选。</small>
        )}
      </div>
    </>
  );
});
function RequestRows({ table }: { table: InsightReport }) {
  const [expanded, open] = useState('');
  const columns: Metric[] = ['requests', 'input', 'read', 'fresh', 'output', 'hit', 'total', 'cost', 'tools'];
  if (table.summary.weeklyQuota !== undefined) columns.splice(columns.indexOf('cost') + 1, 0, 'weeklyQuota');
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
  accounts,
  onManage,
  initialKey,
  model,
  fixed,
  name,
  onClose,
}: Props) {
  const [inspectModel, setModel] = useState<string>();
  const accountIds = account ? [account] : accounts;
  const daily = scope === 'mine' && !accountIds && !onManage;
  const personal = daily && !model;
  const free = !agent && !accountIds && !initialKey && !model && scope !== 'mine';
  const focus = useRef<HTMLDivElement>(null);
  // Entry constraints are not editable filters. The URL, pickers and grouping
  // bar all derive from the same scope, including nested model reports.
  const locked: Filters = {};
  if (agent) locked.agent = [agent];
  if (accountIds) locked.account = accountIds;
  if (initialKey) locked.key = [initialKey];
  if (model) locked.model = [model];
  const dimensions = fields.filter((k) => {
    if (locked[k] || (scope === 'tab' && (k === 'project' || k === 'origin'))) return false;
    if ((scope === 'mine' || scope === 'tab') && ['key', 'upstream', 'user'].includes(k)) return false;
    if ((accountIds || initialKey) && ['key', 'upstream', 'account'].includes(k)) return false;
    return true;
  });
  const [filters, setFilters] = useState<Filters>(fixed?.filters ?? {});
  const [chosen, setLines] = useState<Series[]>();
  const [traceTools, setTraceTools] = useState<HTMLDivElement | null>(null);
  const [trajectory, showTrace] = useState(false);
  const [group, setGroup] = useState<Dimension>(personal ? 'model' : 'time');
  const selectedGroup = useRef(group);
  const [projection, projectRequests] = useState<{ key: string; base: Interval }>();
  const [unit, setUnit] = useState<Interval>('auto'),
    [zoom, setZoom] = useState<Bounds>(),
    [detail, select] = useState<InsightPoint>();
  const [page, paginate] = useState(1),
    [details, expand] = useState(false),
    [compare, toggle] = useState(false);
  const [custom, compareRange] = useState<{ from: string; to: string }>();
  const [now, tick] = useState(() => Math.floor(estimatedServerNow()));
  // The dialog owns its time window. Live badge updates must not reset a selection.
  const [period, setPeriod] = useState(() => {
    const today = clock(displayTimeZone)(now).slice(0, 10);
    if (lifetime) return { from: '', to: '', rolling: false };
    return agent || accountIds || initialKey || scope === 'mine'
      ? { from: today, to: today, rolling: false }
      : { from: '', to: '', rolling: true };
  });
  const [zone, setZone] = useState<string>(displayTimeZone);
  const today = clock(displayTimeZone)(now).slice(0, 10);
  const bounds = (from: string, to: string, rolling = false) => ({
    from: rolling ? now - 86400000 : from ? midnight(from, zone) : 0,
    until: to ? Math.min(now + 1, midnight(shiftDate(to, 1), zone)) : now + 1,
  });
  const range =
    zoom ?? fixed?.range ?? (daily ? bounds(today, today) : bounds(period.from, period.to, period.rolling));
  const params = new URLSearchParams({
    scope,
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
    for (const [k, ids] of Object.entries({ ...filters, ...locked })) {
      if (ids?.length === 1) params.set(k, ids[0]);
      else if (ids?.length) multi[k as Group] = ids;
    }
    if (Object.keys(multi).length) params.set('multi', JSON.stringify(multi));
  }
  const client = useQueryClient();
  const instance = useId();
  const [revision, refresh] = useState(0);
  const windowId = instance + '/' + revision;
  const bundled = new URLSearchParams(params);
  if (!trajectory) {
    bundled.set('breakdowns', '1');
    bundled.set('limit', '90');
  }
  const requestParams = new URLSearchParams(bundled);
  requestParams.set('interval', 'request');
  const requestKey = windowId + '?' + requestParams;
  const projecting = unit === 'request' && projection?.key === requestKey;
  if (projecting) bundled.set('interval', projection.base);

  const baseReport = useReport(windowId, bundled, true, !trajectory);
  // A running dashboard may briefly talk to a backend from before the reload.
  const oldFormat = !!baseReport.data?.summary.requests && !baseReport.data.breakdowns;
  const legacy =
    !trajectory &&
    ((baseReport.error instanceof ApiError && baseReport.error.status === 400) ||
      (oldFormat && group !== 'time'));
  const single = new URLSearchParams(params);
  if (group !== 'time') single.set('group', group);
  const fallback = useReport(windowId, single, legacy, true);
  const main = legacy ? fallback : baseReport;
  // Never reuse a result across dialogs, refreshes, or authorization scopes.
  // A full report can include 5000 points, so expire by count as well as time.
  useEffect(() => {
    return () => client.removeQueries({ queryKey: ['request-insights', windowId] });
  }, [client, windowId]);
  useEffect(() => {
    // Wait for the new observer to attach. During observerRemoved the incoming
    // query also has zero observers and evicting it would cause a fetch loop.
    const cache = client.getQueryCache();
    const unused = cache
      .findAll({ queryKey: ['request-insights', windowId] })
      .filter((q) => !q.getObserversCount() && q.state.data !== undefined);
    if (unused.length > 3) {
      unused.sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
      for (const old of unused.slice(3)) cache.remove(old);
    }
  }, [client, windowId, main.data, main.isFetching]);
  const report = useMemo(() => {
    const data = main.data;
    const series = data?.requestSeries;
    if (!data || !series || !projecting) return data;
    const breakdowns = { ...data.breakdowns };
    for (const key of reportDimensions) {
      const entry = breakdowns[key];
      if (entry) breakdowns[key] = { ...entry, points: series.ids[key] ?? [] };
    }
    return { ...data, ...series, settled: false, interval: 'request' as const, breakdowns };
  }, [main.data, projecting]);

  // Keep only the open picker's alternatives while a new filter is pending.
  const [pendingOptions, keepOptions] = useState<FilterOptions>();
  const filterOptions = report ?? (main.isFetching ? pendingOptions : undefined);
  const displayed = legacy ? (main.data?.dimension ?? 'time') : group;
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
  const previous = useReport(windowId, priorParams, !trajectory && compare && valid);
  const sub = new URLSearchParams(params);
  // Fetch three adjacent detail pages in one read. The chart stays mounted.
  const batch = report?.breakdowns ? 3 : 1;
  const block = Math.ceil(page / batch);
  sub.set('page', String(block));
  sub.set('limit', String(batch * 30));
  if (detail) {
    sub.set('from', String(detail.at));
    sub.set('until', String(detail.until));
  }
  const separate = !!detail || block !== 1;
  const selection = useReport(windowId, sub, separate && details, true);
  const source = separate ? selection.data : report;
  const current = Math.min(page, Math.ceil((source?.count ?? 0) / 30) || 1);
  const offset = ((current - 1) % batch) * 30;
  const table = source && { ...source, page: current, rows: source.rows?.slice(offset, offset + 30) ?? [] };
  function reset() {
    setGroup(selectedGroup.current);
    paginate(1);
    select(undefined);
  }
  function magnify(b: Bounds) {
    // The plot remounts for the new range. Keep Escape inside this dialog.
    focus.current?.focus({ preventScroll: true });
    reset();
    setZoom(b);
  }
  useEffect(() => {
    if (!zoom) return;
    const restore = (e: Event) => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return;
      const frame = focus.current?.closest('[role=dialog]');
      if (!frame || !(e.target instanceof Element) || e.target.closest('[role=dialog]') !== frame) return;
      if (e instanceof KeyboardEvent) {
        e.preventDefault();
        e.stopPropagation();
      } else if (e.target.closest('.ri-dual,.ri-trace')) return;
      reset();
      setZoom(undefined);
    };
    window.addEventListener('pointerdown', restore, true);
    window.addEventListener('keydown', restore, true);
    return () => {
      window.removeEventListener('pointerdown', restore, true);
      window.removeEventListener('keydown', restore, true);
    };
  }, [zoom]);
  function canGroup(k: Group, f: Filters) {
    if (!dimensions.includes(k) || f[k]?.length === 1) return false;
    return !(f.key?.length === 1 && k === 'upstream');
  }
  function apply(f: Filters) {
    if (report) keepOptions({ keys: report.keys, options: report.options, names: report.names });
    if (selectedGroup.current !== 'time' && !canGroup(selectedGroup.current, f)) {
      selectedGroup.current = 'time';
      setGroup('time');
    }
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
  const options = reportDimensions.filter(
    (k) =>
      canGroup(k, filters) &&
      (k === group ||
        (personal && ['model', 'project', 'account'].includes(k)) ||
        (k === 'key' || k === 'upstream' ? !!report?.keys.length : !!report?.options[k]?.length)),
  );
  const title = titles[scope];
  const tabName = agent ? (report?.names?.agent?.[agent] ?? name) : undefined;
  const scopeLabel =
    fixed?.title ??
    (agent
      ? (tabName ?? 'agent')
      : accountIds
        ? (name ?? accountIds.join('、'))
        : initialKey
          ? caption(report, 'key', initialKey)
          : personal
            ? '我的用量 · 今天'
            : title);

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
                  ? '全时段抽样 · 拖选查看细节'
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
          {trajectory && <div className="ri-trace-tools" ref={setTraceTools} />}
          <span className="ri-fill" />
          <div className="ri-controls">
            {onManage && <button onClick={onManage}>账号管理</button>}
            {!fixed && !daily && (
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
                    const next = e.target.value as Interval;
                    projectRequests(
                      next === 'request' && report?.requestSeries
                        ? { key: requestKey, base: unit }
                        : undefined,
                    );
                    setUnit(next);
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
                setGroup(selectedGroup.current);
                refresh((value) => value + 1);
              }}
            >
              <RefreshCw size={14} />
            </button>
          </div>
        </div>
      }
    >
      <div className="ri-body" aria-busy={main.isFetching}>
        {!trajectory && filterOptions && (
          <InsightFilters dimensions={dimensions} report={filterOptions} filters={filters} apply={apply} />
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
            {report.omittedRequests} 次请求{report.interval === 'turn' ? '未记录轮次' : '只有结算记录'}
            ，已计入合计，不绘入时间点。
          </small>
        )}
        {main.isError ? (
          <p role="alert">
            {main.error instanceof ApiError && main.error.status === 403
              ? '无权查看此范围的用量。'
              : main.error instanceof ApiError && main.error.status === 503
                ? '用量查询繁忙或超时，请缩小时间范围或重试。'
                : '用量分析加载失败，请重试。'}
            <button onClick={() => void main.refetch()}>重试</button>
          </p>
        ) : !report ? (
          <p role="status">正在读取用量…</p>
        ) : trajectory ? (
          report.timeline ? (
            <AgentTimeline
              key={params.toString()}
              timeline={report.timeline}
              timezone={timezone}
              toolbar={traceTools}
              onZoom={magnify}
            />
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
              key={range.from + '/' + range.until + '/' + unit}
              report={report}
              group={displayed}
              options={['time', ...options]}
              changeGroup={(k) => {
                selectedGroup.current = k;
                if (legacy || oldFormat) setGroup(k);
              }}
              lines={chosen ?? (report.interval === 'request' ? requestLines : defaultLines)}
              setLines={setLines}
              today={personal && !zoom && !Object.values(filters).some((ids) => ids?.length)}
              openAgent={(id) => apply({ ...filters, agent: [id] })}
              onModel={setModel}
              summaryLabel={
                !zoom &&
                !fixed &&
                (daily ||
                  (period.from && period.from === period.to && period.from === stamp(now).slice(0, 10)))
                  ? '今天合计'
                  : '合计'
              }
              prior={compare && valid && previous.data ? previous.data : undefined}
              onSelect={(p) => {
                paginate(1);
                if (report.interval !== 'turn') select(p);
              }}
              onZoom={magnify}
            />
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
          accounts={accounts}
          initialKey={initialKey}
          agent={agent}
          model={inspectModel}
          fixed={{
            range,
            filters: Object.fromEntries(Object.entries(filters).filter(([field]) => field !== 'model')),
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
  if (props.accounts && !props.accounts.length) return null;
  const scopedAccount = props.account || props.accounts;
  if ((!props.scope || props.scope === 'platform') && !admin && !scopedAccount) return null;
  const scope = scopedAccount && !admin ? 'mine' : props.scope;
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
          key={JSON.stringify([props.agent, scopedAccount, props.initialKey, auth.data?.user?.id, scope])}
          onClose={() => open(false)}
        />
      )}
    </>
  );
}
export function InsightEntry({ id }: { id: string }) {
  return <AnalysisButton className="" initialKey={id} />;
}

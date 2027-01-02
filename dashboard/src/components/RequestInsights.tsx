import { useState, Fragment, type ReactNode } from 'react';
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
  views,
  labels,
  value,
  clock,
  midnight,
  type Bounds,
  type Mode,
  type Metric,
} from './insight-metrics';
import { InsightFilters, caption, type Filters } from './InsightFilters';
import { Plot, Shares } from './InsightPlot';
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
type Props = {
  initialKey?: string;
  scope?: Scope;
  agent?: string;
  account?: string;
  name?: string;
  wallet?: Partial<CodexEngineBalance>;
  onClose: () => void;
};
const entries = (f: Filters) => Object.entries(f) as [Group, string][];
const titles = { upstream: '上游请求分析', platform: '全局分析', mine: '我的用量分析', tab: 'agent 用量分析' };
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
function MetricRow({
  report,
  columns,
  primary,
  select,
  prior,
}: {
  report: InsightReport;
  columns: Metric[];
  primary: Metric;
  select: (k: Metric) => void;
  prior?: InsightReport;
}) {
  return (
    <div className="ri-kpis">
      {columns.map((k) => {
        const content = (
          <>
            <span>{metrics[k]}</span>
            <b>{value(report.summary, k)}</b>
            {prior && <Delta current={report.summary} prior={prior.summary} k={k} />}
          </>
        );
        return (
          <button
            type="button"
            key={k}
            aria-pressed={primary === k}
            onClick={() => select(k)}
            title={'查看' + metrics[k] + '趋势'}
          >
            {content}
          </button>
        );
      })}
    </div>
  );
}
function tokenReading(row: InsightMetrics, k: Metric) {
  const price =
    k === 'input'
      ? row.inputCost == null || row.cacheCost == null
        ? null
        : row.inputCost + row.cacheCost
      : k === 'output'
        ? row.outputCost
        : row.cost;
  return `${value(row, k)} (${numeric(price)})${k === 'input' ? ' | ' + value(row, 'hit') : ''}`;
}
function Distribution({
  report,
  mode,
  group,
  drill,
  primary,
}: {
  report: InsightReport;
  mode: Mode;
  group: Group;
  primary: Metric;
  drill: (id: string) => void;
}) {
  const [sort, order] = useState<{ k: Metric; asc: boolean }>();
  const columns: Metric[] = views[mode].filter((k) => report.summary[k] != null && value(report.summary, k) !== '—');
  if (!columns.length) columns.push('requests');
  const k = sort && columns.includes(sort.k) ? sort.k : columns.includes(primary) ? primary : columns[0];
  const groups = [...(report.groups ?? [])].sort((a, b) =>
    a[k] == null ? Number(b[k] != null) : b[k] == null ? -1 : ((a[k] ?? 0) - (b[k] ?? 0)) * (sort?.asc ? 1 : -1),
  );
  const max = Math.max(...groups.map((g) => g[k] ?? 0));
  if (!groups.length) return null;
  return (
    <div className="ri-scroll">
      <table aria-label="用量分布">
        <thead>
          <tr>
            <th>{labels[group]}</th>
            {columns.map((m) => (
              <Fragment key={m}>
                <th aria-sort={k === m ? (sort?.asc ? 'ascending' : 'descending') : undefined}>
                  <button onClick={() => order({ k: m, asc: m === k && !sort?.asc })}>
                    {mode === 'Token' && m === 'input'
                      ? '输入 | 缓存率'
                      : mode === 'Token' && m === 'total'
                        ? '总量'
                        : metrics[m]}
                    {m === k ? (sort?.asc ? ' ↑' : ' ↓') : ''}
                  </button>
                </th>
                {mode === '请求次数' && m === 'requests' && <th>请求占比</th>}
              </Fragment>
            ))}
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => (
            <tr key={g.id} onClick={g.id ? () => drill(g.id) : undefined} className={g.id ? 'ri-clickable' : ''}>
              <td>
                {g.id ? (
                  <button
                    className={group === 'session' || group === 'turn' ? 'ri-activity' : undefined}
                    title={group === 'status' ? caption(report, group, g.id) : g.name}
                  >
                    {group === 'status' ? caption(report, group, g.id) : g.name} ›
                  </button>
                ) : group === 'model' ? (
                  '未记录模型'
                ) : group === 'session' ? (
                  '未记录会话'
                ) : group === 'turn' ? (
                  '未记录轮次'
                ) : (
                  g.name
                )}
              </td>
              {columns.map((m) => (
                <Fragment key={m}>
                  <td
                    title={value(g, m)}
                    style={
                      m === k && max > 0
                        ? {
                            backgroundImage: `linear-gradient(to right, var(--ri-tint) ${(100 * (g[m] ?? 0)) / max}%, transparent 0)`,
                          }
                        : undefined
                    }
                  >
                    {mode === 'Token' ? tokenReading(g, m) : value(g, m)}
                  </td>
                  {mode === '请求次数' && m === 'requests' && (
                    <td>{usagePercent((100 * g.requests) / report.summary.requests)}</td>
                  )}
                </Fragment>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {report.moreGroups && <small>只列前 500 组，可进一步筛选。</small>}
    </div>
  );
}
function RequestRows({
  table,
  mode,
  drill,
}: {
  table: InsightReport;
  mode: Mode;
  drill: (k: Group, id: string) => void;
}) {
  const [expanded, open] = useState('');
  const columns: Metric[] =
    mode === '概览'
      ? ['total', 'hit', 'output', 'cost', 'tools']
      : mode === '请求次数'
        ? ['requests', 'total', 'cost']
        : mode === '性能'
          ? ['ttft', 'duration', 'tps']
          : mode === '可靠性'
            ? ['retries', 'duration']
            : mode === '吞吐'
              ? ['total', 'duration', 'tps']
              : views[mode];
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
                          <button key={k} title={caption(table, k, id)} onClick={() => drill(k, id)}>
                            {labels[k]} · {caption(table, k, id)}
                          </button>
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
export function RequestInsights({ scope = 'upstream', agent, account, initialKey, wallet, name, onClose }: Props) {
  const locked: Filters = agent ? { agent } : account ? { account } : {};
  const [filters, setFilters] = useState<Filters>(initialKey ? { key: initialKey } : {});
  const [panel, showPanel] = useState(false),
    [mode, setMode] = useState<Mode>('概览'),
    [primary, setPrimary] = useState<Metric>('cost');
  const [group, setGroup] = useState<Group>(scope === 'mine' && !account ? 'project' : 'model');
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
    group,
    interval: unit,
    from: String(range.from),
    until: String(range.until),
  });
  for (const [k, v] of entries({ ...filters, ...locked })) if (v) params.set(k, v);
  const main = useReport(params),
    report = main.data;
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
  const previous = useReport(priorParams, compare && valid);
  const sub = new URLSearchParams(params);
  sub.set('page', String(page));
  if (detail) {
    sub.set('from', String(detail.at));
    sub.set('until', String(detail.until));
  }
  const separate = !!detail || page !== 1,
    selection = useReport(sub, separate && details);
  const table = separate ? selection.data : report;
  function reset() {
    paginate(1);
    select(undefined);
  }
  function apply(f: Filters) {
    reset();
    showPanel(false);
    setFilters(f);
  }
  function drill(k: Group, id: string) {
    if (locked[k]) return;
    const f = { ...filters };
    if (k === 'upstream') delete f.key;
    apply({ ...f, [k]: id });
    if (group === k) {
      const next: Group =
        k === 'project'
          ? 'agent'
          : k === 'agent'
            ? 'session'
            : k === 'session'
              ? 'turn'
              : k === 'upstream'
                ? 'key'
                : k === 'model'
                  ? 'project'
                  : 'model';
      setGroup(next);
    }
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
    'key',
    'upstream',
    'user',
    'turn',
    'effort',
    'status',
    'context',
    'cacheState',
  ];
  const options = dims.filter(
    (k) =>
      k === group ||
      (!locked[k] && (k === 'key' || k === 'upstream' ? !!report?.keys.length : !!report?.options[k]?.length)),
  );
  const active = entries(filters),
    title = titles[scope];
  const root = account ? (name ?? account) : scope === 'mine' ? '本人' : '清空筛选';
  const canReconcile =
    wallet?.dailyUsage?.length &&
    ((initialKey && filters.key === initialKey && active.length === 1) || (account && !active.length)) &&
    !zoom;
  const columns: Metric[] = report ? views[mode].filter((k) => value(report.summary, k) !== '—') : [];
  const fallback = columns.includes(primary) ? primary : columns[0];
  function changeMode(next: Mode) {
    if (mode === next) return;
    setMode(next);
    setPrimary(next === 'Token' ? 'total' : views[next][0]);
    if (next === '请求次数') setGroup('model');
  }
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
          <div className="ri-tabs" role="group" aria-label="分析主题">
            {(Object.keys(views) as Mode[]).map((k) => (
              <button key={k} aria-pressed={mode === k} onClick={() => changeMode(k)}>
                {k}
              </button>
            ))}
          </div>
          <span className="ri-fill" />
          <div className="ri-controls">
            <UsageRangePicker
              {...period}
              allowRolling
              rolling24={period.rolling}
              timezone={timezone}
              onChange={dates}
            />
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
            <button aria-pressed={compare} onClick={() => toggle(!compare)}>
              对比上期
            </button>
            <button aria-expanded={panel} disabled={!report} onClick={() => showPanel(!panel)}>
              <SlidersHorizontal size={14} />
              筛选{active.length ? ` (${active.length})` : ''}
            </button>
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
      <div className="ri-body">
        {(account || active.length > 0 || zoom) && (
          <div className="ri-line ri-path">
            {active.length > 0 ? (
              <button onClick={() => apply({})}>{root}</button>
            ) : account ? (
              <span>{root}</span>
            ) : null}
            {active.map(([k, id], i) => (
              <Fragment key={k}>
                <ChevronRight aria-hidden size={12} />
                <button
                  title={caption(report, k, id)}
                  onClick={() => apply(Object.fromEntries(active.slice(0, i + 1)))}
                >
                  {labels[k]} · {caption(report, k, id)}
                </button>
                <button
                  aria-label={'移除' + labels[k]}
                  onClick={() => {
                    const next = { ...filters };
                    delete next[k];
                    apply(next);
                  }}
                >
                  ×
                </button>
              </Fragment>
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
        {compare && (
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
                {valid ? stamp(prev.from).slice(5, 19) + ' – ' + stamp(prev.until - 1).slice(5, 19) : '请选择对比日期'}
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
        ) : !report.summary.requests ? (
          <p className="ri-empty" role="status">
            所选范围内没有请求
          </p>
        ) : (
          <>
            {columns.length > 0 && (
              <MetricRow
                report={report}
                columns={columns}
                primary={fallback}
                select={setPrimary}
                prior={compare && valid ? previous.data : undefined}
              />
            )}
            {report.truncated ? (
              <small role="status">仅统计部分记录</small>
            ) : report.limited ? (
              <small role="status">仅显示最近 2,000 个时间点</small>
            ) : null}
            {report.summary.mixed && mode === '费用' && <small role="status">不同计价单位</small>}
            {mode === '可靠性' && report.summary.unknown > 0 && report.summary.unknown < report.summary.requests && (
              <small>状态未知 {report.summary.unknown.toLocaleString()}</small>
            )}
            {!columns.length ||
            (mode === '可靠性' &&
              report.summary.unknown === report.summary.requests &&
              report.summary.retries == null) ? (
              <div className="ri-empty" role="status">
                {mode === '性能' ? '暂无计时记录' : mode === '可靠性' ? '暂无状态记录' : '暂无该指标'}
              </div>
            ) : (
              <div className="ri-visuals">
                <Plot
                  key={mode + fallback + params.toString()}
                  report={report}
                  primary={fallback}
                  onSelect={(p) => {
                    paginate(1);
                    select(p);
                    expand(true);
                  }}
                  onZoom={(b) => {
                    reset();
                    setZoom(b);
                  }}
                />
                <Shares report={report} primary={fallback} group={group} drill={(id) => drill(group, id)} />
              </div>
            )}
            {mode === '费用' &&
              !!canReconcile &&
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
            <div className="ri-line ri-dim" role="group" aria-label="分组维度">
              <b>{mode === '请求次数' ? '请求分布' : '用量分布'}</b>
              {options.slice(0, 7).map((k) => (
                <button key={k} aria-pressed={group === k} onClick={() => setGroup(k)}>
                  {labels[k]}
                </button>
              ))}
              {options.length > 7 && (
                <select
                  aria-label="更多维度"
                  value={options.slice(7).includes(group) ? group : ''}
                  onChange={(e) => setGroup(e.target.value as Group)}
                >
                  <option disabled value="">
                    更多
                  </option>
                  {options.slice(7).map((k) => (
                    <option key={k} value={k}>
                      {labels[k]}
                    </option>
                  ))}
                </select>
              )}
            </div>
            <Distribution
              key={group + mode + fallback}
              report={report}
              mode={mode}
              primary={fallback}
              group={group}
              drill={(id) => drill(group, id)}
            />
          </>
        )}
      </div>
      {!!report?.summary.requests && (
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
                <button disabled={!table || table.page * 30 >= table.count} onClick={() => paginate(page + 1)}>
                  下一页
                </button>
              </>
            )}
          </div>
          {details &&
            (!table ? (
              <span role="status">{selection.isError ? '明细加载失败' : '读取中…'}</span>
            ) : (
              <RequestRows table={table} mode={mode} drill={drill} />
            ))}
        </>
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
    auth.data?.user?.role === 'admin' && !auth.isError && !access.isError && hasPermission(access.data, 'settings');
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

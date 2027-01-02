import { createPortal } from 'react-dom';
import { useInsightBrush } from './use-insight-brush';
import { TableFrame } from './table/DataTable';
import { useState } from 'react';
import type { AgentTimeline as Timeline, TimelineEvent } from '../../../server/src/shared/request-insights';
import { formatUsageTokens as tokens, usagePercent, numeric } from './usage-report-data';
import { clock, type Bounds } from './insight-metrics';

type Point = Timeline['calls'][number];
const events: Record<TimelineEvent['kind'], string> = {
  new: '新开',
  brief: '简要压缩',
  compact: '压缩',
  edit: '上下文编辑',
  environment: '切换环境',
  engine: '切换引擎',
  model: '更换模型',
  session: '切换会话',
  failed: '请求失败',
  interrupted: '请求中断',
  retry: '重试',
};
const lines = [
  ['input', '总输入', '#3979db'],
  ['read', '缓存输入', '#169987'],
  ['fresh', '非缓存输入', '#5084e0'],
] as const;
const rate = (p: Point) => (p.input && p.read != null ? (p.read / p.input) * 100 : null);
function changes(data: Point[]) {
  const drop = { label: '输入最大下降', i: 0, n: 0, format: tokens },
    miss = { label: '缓存率最大回落', i: 0, n: 0, format: (n: number) => numeric(n) + ' 个百分点' },
    expense = { label: '费用最大增加', i: 0, n: 0, format: numeric };
  for (let i = 1; i < data.length; i++) {
    const a = data[i - 1],
      b = data[i];
    if (a.turn !== b.turn) continue;
    const x = rate(a),
      y = rate(b);
    if (a.input != null && b.input != null && a.input - b.input > drop.n)
      Object.assign(drop, { i, n: a.input - b.input });
    if (x != null && y != null && x - y > miss.n) Object.assign(miss, { i, n: x - y });
    if (a.cost != null && b.cost != null && b.cost - a.cost > expense.n)
      Object.assign(expense, { i, n: b.cost - a.cost });
  }
  return [drop, miss, expense].filter((item) => item.n > 0);
}
function curve(data: Point[], get: (p: Point) => number | null | undefined, max: number, area = false) {
  let path = '',
    lastX: number | undefined;
  function close() {
    if (area && lastX !== undefined) path += `L${lastX},150Z`;
    lastX = undefined;
  }
  data.forEach((point, i) => {
    const v = get(point),
      x = (1000 * i) / (data.length - 1);
    if (i && point.segment !== data[i - 1].segment) close();
    if (v == null) {
      close();
      return;
    }
    path += `${lastX !== undefined ? 'L' : area ? `M${x},150L` : 'M'}${x},${150 - (150 * v) / max}h0.001`;
    lastX = x;
  });
  close();
  return path;
}
export function AgentTimeline({
  timeline,
  timezone,
  toolbar,
  onZoom,
}: {
  timeline: Timeline;
  timezone: string;
  toolbar?: HTMLElement | null;
  onZoom?: (range: Bounds) => void;
}) {
  const { calls } = timeline;
  const turns = calls.some((p) => p.turn),
    requests = calls.some((p) => !p.turn);
  const [byTurn, switchUnit] = useState(!requests);
  const data = calls.filter((p) => !!p.turn === byTurn);
  const date = clock(timezone),
    time = (at: number) => date(at).slice(5, 19);
  const [details, showDetails] = useState(false);
  const [focus, select] = useState<number>();
  const end = data.length - 1,
    index = Math.min(end, focus ?? end),
    point = data[index];
  const unit = byTurn ? '轮' : '次请求';
  const { drag, handlers } = useInsightBrush(
    (el, client) => {
      const r = el.getBoundingClientRect();
      return Math.max(0, Math.min(end, Math.round(((client - r.left) * end) / r.width)));
    },
    select,
    (first, last) => onZoom?.({ from: data[first].at, until: data[last].at + 1 }),
  );
  const max = Math.max(1, ...data.map((p) => p.input ?? 0));
  const costMax = Math.max(0, ...data.map((p) => p.cost ?? 0));
  const highlight = changes(data);
  const marks = timeline.events.map((e) => {
    let lo = 0,
      hi = data.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (data[mid].at < e.at) lo = mid + 1;
      else hi = mid;
    }
    return {
      ...e,
      index: lo,
      label: events[e.kind] + (e.before && e.after ? ` · ${e.before} → ${e.after}` : ''),
    };
  });
  const positioned = marks.filter((e) => e.kind !== 'edit' && e.index <= end && e.at >= data[0]?.at);
  const before = data[index - 1];
  const prior = before;
  const controls = (
    <div className="ri-line ri-trace-actions">
      {turns &&
        requests &&
        [false, true].map((t) => (
          <button
            key={String(t)}
            aria-pressed={byTurn === t}
            onClick={() => {
              switchUnit(t);
              select(undefined);
            }}
          >
            {t ? '整轮结算' : '逐次请求'}
          </button>
        ))}
      {point && (
        <span>
          {data.length} {unit}
        </span>
      )}
      {timeline.limited && <small>部分记录</small>}
      {highlight.map((h) => (
        <button key={h.label} onClick={() => select(h.i)}>
          {h.label} {h.format(h.n)}
        </button>
      ))}
    </div>
  );
  const crossDay = point && date(data[0].at).slice(0, 10) !== date(data[end].at).slice(0, 10);
  return (
    <section aria-label="agent 轨迹" className="ri-timeline">
      {toolbar ? createPortal(controls, toolbar) : controls}
      {!point && !marks.length && <p role="status">暂无轨迹</p>}
      {point && (
        <>
          <div className="ri-line ri-sample" aria-live="polite">
            <span>{date(point.at).slice(5, 23)}</span>
            {point.model && <span>{point.model}</span>}
            {byTurn && point.requests != null && <span>{point.requests} 次请求</span>}
            {lines.map(
              ([key, title, color]) =>
                point[key] != null && (
                  <span key={key}>
                    <i style={{ background: color }} />
                    {title} {index === focus && prior?.[key] != null ? `${tokens(prior[key])} → ` : ''}
                    {tokens(point[key])}
                  </span>
                ),
            )}
            {rate(point) != null && (
              <span style={{ color: '#8047ca' }}>
                缓存率{' '}
                {index === focus && prior && rate(prior) != null ? `${usagePercent(rate(prior))} → ` : ''}
                {usagePercent(rate(point))}
              </span>
            )}
            {point.cost != null && (
              <span style={{ color: '#d96113' }}>
                费用 {index === focus && prior?.cost != null ? `${numeric(prior.cost)} → ` : ''}
                {numeric(point.cost)}
              </span>
            )}
          </div>
          {end > 0 && data.some((p) => p.input != null) && (
            <div
              className="ri-plot ri-trace"
              role="slider"
              tabIndex={0}
              aria-label="按顺序查看输入 Token"
              aria-valuemin={1}
              aria-valuemax={data.length}
              aria-valuenow={index + 1}
              aria-valuetext={`${time(point.at)} 总输入 ${tokens(point.input)}`}
              onKeyDown={(e) => {
                const jump: Record<string, number> = {
                  ArrowLeft: index - 1,
                  ArrowRight: index + 1,
                  Home: 0,
                  End: end,
                };
                if (e.key in jump) {
                  e.preventDefault();
                  select(Math.max(0, Math.min(end, jump[e.key])));
                }
              }}
              {...handlers}
            >
              <div className="ri-track">
                <span className="ri-trace-left-title">输入 Token</span>
                <small>{tokens(max)}</small>
                <small>0</small>
                <svg
                  width="100%"
                  height="100%"
                  viewBox="0 0 1000 150"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  <path
                    fill="#5084e04a"
                    d={curve(data, (p) => (p.read != null ? p.input : null), max, true)}
                  />
                  <path fill="#169987a0" d={curve(data, (p) => p.read, max, true)} />
                  <path
                    fill="none"
                    vectorEffect="non-scaling-stroke"
                    stroke="#3979db"
                    d={curve(data, (p) => p.input, max)}
                  />
                  <path
                    fill="none"
                    vectorEffect="non-scaling-stroke"
                    stroke="#8047ca"
                    strokeWidth="1.6"
                    d={curve(data, rate, 100)}
                  />
                  {costMax > 0 && (
                    <path
                      fill="none"
                      vectorEffect="non-scaling-stroke"
                      stroke="#d96113"
                      strokeWidth="1.6"
                      d={curve(data, (p) => p.cost, costMax)}
                    />
                  )}
                </svg>
                {positioned.map((e, i) => (
                  <span
                    key={i}
                    className="ri-guide ri-mark"
                    style={{ left: `${(100 * e.index) / end}%` }}
                    title={e.label}
                  />
                ))}
                <span className="ri-guide" style={{ left: `${(100 * index) / end}%` }} />
                {drag != null && drag !== index && (
                  <span
                    className="ri-drag"
                    style={{
                      left: `${(100 * Math.min(drag, index)) / end}%`,
                      width: `${(100 * Math.abs(drag - index)) / end}%`,
                    }}
                  />
                )}
                <span className="ri-trace-values ri-trace-title">
                  <span>缓存率</span>
                  {costMax > 0 && <span> | 费用</span>}
                </span>
                <span className="ri-trace-values">
                  <span>100%</span>
                  {costMax > 0 && <span> | {numeric(costMax)}</span>}
                </span>
              </div>
              <div className="ri-ticks">
                {Array.from({ length: Math.min(5, data.length) }, (_, i) => (
                  <span key={i}>
                    {date(data[Math.round((i * end) / Math.min(4, end))].at).slice(crossDay ? 5 : 11, 19)}
                  </span>
                ))}
              </div>
            </div>
          )}
        </>
      )}
      {(point || !!marks.length) && (
        <div className="ri-scroll">
          <div className="ri-line ri-dim">
            <button aria-pressed={!details} onClick={() => showDetails(false)}>
              事件 · {marks.length}
            </button>
            {!!data.length && (
              <button aria-pressed={details} onClick={() => showDetails(true)}>
                {byTurn ? '结算明细' : '请求明细'} · {data.length}
              </button>
            )}
          </div>
          {details && data.length ? (
            <TableFrame
              label={byTurn ? '轨迹结算明细' : '轨迹请求明细'}
              tableClassName=""
              resetPageKey={unit}
              header={
                <>
                  <th>时间</th>
                  <th>模型</th>
                  <th>总输入</th>
                  <th>缓存输入</th>
                  <th>缓存率</th>
                  <th>费用</th>
                </>
              }
            >
              {data
                .slice()
                .reverse()
                .map((item, i) => (
                  <tr key={i} className={index === end - i ? 'ri-mark-selected' : ''}>
                    <td>
                      <button onClick={() => select(end - i)}>{date(item.at).slice(5, 23)}</button>
                    </td>
                    <td>{item.model ?? '—'}</td>
                    <td>{item.input == null ? '—' : tokens(item.input)}</td>
                    <td>{item.read == null ? '—' : tokens(item.read)}</td>
                    <td>{rate(item) == null ? '—' : usagePercent(rate(item))}</td>
                    <td>{item.cost == null ? '—' : numeric(item.cost)}</td>
                  </tr>
                ))}
            </TableFrame>
          ) : (
            <TableFrame
              pagination={false}
              tableClassName=""
              label="轨迹事件"
              header={
                <>
                  <th>事件</th>
                  <th>时间</th>
                  <th>前后总输入</th>
                  <th>前后缓存率</th>
                </>
              }
            >
              {!marks.length && (
                <tr>
                  <td colSpan={4}>
                    {timeline.limited ? '已返回的轨迹中没有记录到事件' : '所选时间内没有记录到事件'}
                  </td>
                </tr>
              )}
              {marks.reverse().map((e, i) => {
                const a = data[e.index - 1],
                  b = data[e.index];
                return (
                  <tr key={i} className={focus === e.index ? 'ri-mark-selected' : ''}>
                    <td>
                      {b ? (
                        <button onClick={() => select(e.index)} title={e.label}>
                          {e.label}
                        </button>
                      ) : (
                        e.label
                      )}
                    </td>
                    <td>{time(e.at)}</td>
                    <td>
                      {a?.input != null && b?.input != null ? `${tokens(a.input)} → ${tokens(b.input)}` : '—'}
                    </td>
                    <td>
                      {a && b && rate(a) != null && rate(b) != null
                        ? `${usagePercent(rate(a))} → ${usagePercent(rate(b))}`
                        : '—'}
                    </td>
                  </tr>
                );
              })}
            </TableFrame>
          )}
        </div>
      )}
    </section>
  );
}

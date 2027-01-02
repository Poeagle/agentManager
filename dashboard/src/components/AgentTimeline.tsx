import { useState } from 'react';
import type { AgentTimeline as Timeline, TimelineEvent } from '../../../server/src/shared/request-insights';
import { formatUsageTokens as tokens, usagePercent, numeric } from './usage-report-data';
import { clock } from './insight-metrics';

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
  ['fresh', '非缓存输入', '#da8027'],
] as const;
const rate = (p: Point) => (p.input && p.read != null ? (p.read / p.input) * 100 : null);
function changes(data: Point[]) {
  const drop = { label: '输入最大下降', i: 0, n: 0, format: tokens },
    miss = { label: '缓存率最大回落', i: 0, n: 0, format: (n: number) => numeric(n) + ' 个百分点' },
    expense = { label: '费用最大增加', i: 0, n: 0, format: numeric };
  for (let i = 1; i < data.length; i++) {
    const a = data[i - 1],
      b = data[i];
    if (a.segment !== b.segment || a.turn !== b.turn) continue;
    const x = rate(a),
      y = rate(b);
    if (a.input != null && b.input != null && a.input - b.input > drop.n)
      Object.assign(drop, { i, n: a.input - b.input });
    if (x != null && y != null && x - y > miss.n) Object.assign(miss, { i, n: x - y });
    if (a.unit && a.unit === b.unit && a.cost != null && b.cost != null && b.cost - a.cost > expense.n)
      Object.assign(expense, { i, n: b.cost - a.cost });
  }
  return [drop, miss, expense].filter((item) => item.n > 0);
}
function series(data: Point[], key: (typeof lines)[number][0], max: number) {
  return data
    .map((p, i) => {
      const n = p[key],
        last = data[i - 1];
      if (n == null) return '';
      const cont = last && last.segment === p.segment && last[key] != null;
      return `${cont ? 'L' : 'M'}${((1000 * i) / (data.length - 1)).toFixed(2)},${(150 - (150 * n) / max).toFixed(2)}${cont ? '' : 'h0.01'}`;
    })
    .join('');
}
export function AgentTimeline({ timeline, timezone }: { timeline: Timeline; timezone: string }) {
  const { calls } = timeline;
  const turns = calls.some((p) => p.turn),
    requests = calls.some((p) => !p.turn);
  const [byTurn, switchUnit] = useState(!requests);
  const data = calls.filter((p) => !!p.turn === byTurn);
  const date = clock(timezone),
    time = (at: number) => date(at).slice(5, 19);
  const [focus, select] = useState<number>();
  const end = data.length - 1,
    index = Math.min(end, focus ?? end),
    point = data[index];
  const unit = byTurn ? '轮' : '次请求';
  const max = Math.max(1, ...data.map((p) => p.input ?? 0));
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
  const positioned = marks.filter((e) => e.index <= end && e.at >= data[0]?.at);
  const before = data[index - 1];
  const prior = before?.segment === point?.segment ? before : undefined;
  return (
    <section aria-label="agent 轨迹" className="ri-timeline">
      <div className="ri-line">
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
            {byTurn ? '整轮结算' : '逐次请求'} · {data.length} {unit}
          </span>
        )}
        {timeline.limited && <small>部分记录</small>}
        {highlight.map((h) => (
          <button key={h.label} onClick={() => select(h.i)}>
            {h.label} {h.format(h.n)}
          </button>
        ))}
      </div>
      {!point && !marks.length && <p role="status">暂无轨迹</p>}
      {point && (
        <>
          <div className="ri-line ri-sample" aria-live="polite">
            <span>
              第 {index + 1} {unit} · {time(point.at)}
            </span>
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
              <span>
                缓存率{' '}
                {index === focus && prior && rate(prior) != null ? `${usagePercent(rate(prior))} → ` : ''}
                {usagePercent(rate(point))}
              </span>
            )}
            {point.cost != null && (
              <span>
                费用{' '}
                {index === focus && prior?.cost != null && point.unit === prior.unit
                  ? `${numeric(prior.cost)} → `
                  : ''}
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
              onPointerDown={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                select(Math.max(0, Math.min(end, Math.round(((e.clientX - rect.left) / rect.width) * end))));
              }}
            >
              <div className="ri-track">
                <small>{tokens(max)}</small>
                <small>0</small>
                <svg
                  width="100%"
                  height="100%"
                  viewBox="0 0 1000 150"
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  {lines.map(([key, , color]) => (
                    <path
                      key={key}
                      stroke={color}
                      strokeWidth="2"
                      strokeLinecap="round"
                      vectorEffect="non-scaling-stroke"
                      fill="none"
                      d={series(data, key, max)}
                    />
                  ))}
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
                {lines.map(
                  ([key, , color]) =>
                    point[key] != null && (
                      <i
                        key={key}
                        style={{
                          left: `${(100 * index) / end}%`,
                          bottom: `${(100 * point[key]) / max}%`,
                          background: color,
                        }}
                      />
                    ),
                )}
              </div>
              <div className="ri-ticks">
                <span>{time(data[0].at)}</span>
                <span>{time(data[end].at)}</span>
              </div>
            </div>
          )}
        </>
      )}
      {!!marks.length && (
        <div className="ri-scroll">
          <table aria-label="轨迹事件">
            <thead>
              <tr>
                <th>事件</th>
                <th>时间</th>
                <th>前后总输入</th>
                <th>前后缓存率</th>
              </tr>
            </thead>
            <tbody>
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
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

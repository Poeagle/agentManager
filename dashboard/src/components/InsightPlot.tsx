import { useRef, useState } from 'react';
import type { InsightPoint, InsightReport } from '../../../server/src/shared/request-insights';
import { formatUsageTokens } from './usage-report-data';
import { type Mode, type Metric, type Bounds, clock, metrics, views, value, rate } from './insight-metrics';
export function Plot({
  report,
  mode,
  primary,
  onSelect,
  onZoom,
}: {
  report: InsightReport;
  mode: Mode;
  primary: Metric;
  onSelect: (p: InsightPoint) => void;
  onZoom: (range: Bounds) => void;
}) {
  const palette = ['#3979d9', '#d58131', '#258e83', '#8563be', '#b95066'];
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
  const completeParts = points.every(
    (p) => p.cost == null || (p.inputCost != null && p.cacheCost != null && p.outputCost != null),
  );
  const completeInput = points.every((p) => p.input == null || (p.fresh != null && p.read != null));
  const group: Metric[][] = (mode === '概览' ? [[primary]] : (views[mode].tracks as Metric[][]))
    .map((list: Metric[]) =>
      list.includes('inputCost') && !completeParts
        ? (['cost'] as Metric[])
        : list.includes('fresh') && !completeInput
          ? ((list.includes('output') ? ['input', 'output'] : ['input']) as Metric[])
          : list,
    )
    .map((list) => list.filter((k) => points.some((p) => p[k] != null)))
    .filter((list) => list.length);
  if (!group.length)
    return (
      <p className="ri-empty" role="status">
        {mode === '性能'
          ? '没有请求计时，无法计算延迟和速度。'
          : mode === '可靠性'
            ? '没有已知请求状态，无法计算成功率。'
            : mode === '概览'
              ? '该指标没有记录，请选择其他指标。'
              : '该范围没有可用读数。'}
      </p>
    );
  const all = group.flat(),
    color = (k: Metric) =>
      (({ fresh: '#387bdd', read: '#209e91', write: '#8368ba', output: '#ce842e' }) as Partial<Record<Metric, string>>)[
        k
      ] ?? palette[all.indexOf(k) % palette.length];
  if (points.length === 1)
    return (
      <div className="ri-line">
        <button onClick={() => onSelect(points[0])}>{stamp(first).slice(5, 19)} ›</button>仅一个时间点
      </div>
    );
  const current = hover == null ? null : points[hover];
  function nearest(client: number) {
    const rect = ref.current!.getBoundingClientRect(),
      pos = (client - rect.left) / Math.max(rect.width, 1);
    let lo = 0,
      hi = points.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (x(points[mid]) < pos) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && pos - x(points[lo - 1]) < x(points[lo]) - pos ? lo - 1 : lo;
  }
  return (
    <>
      <div className="ri-line ri-keys">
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
            stack =
              mode !== '概览' &&
              report.interval !== 'request' &&
              (set.includes('fresh') || set.includes('inputCost') || set.includes('input')),
            bars = points.map((p) => show.reduce((sum, k) => sum + (p[k] ?? 0), 0)),
            max = rate(set[0])
              ? 100
              : stack
                ? Math.max(...bars)
                : Math.max(0, ...points.flatMap((p) => show.map((k) => p[k] ?? 0)));
          return (
            <div key={j} className="ri-track">
              <small>
                {max ? (max < 1 ? +max.toPrecision(3) : formatUsageTokens(max)) : '—'}
                {rate(set[0]) ? '%' : ''}
              </small>
              <small>0</small>
              <svg viewBox="0 0 1000 100" preserveAspectRatio="none" width="100%" height="100%" aria-hidden>
                {stack
                  ? points.map((p, i) => {
                      const width = Math.max(
                        0.5,
                        Math.min(
                          40,
                          (800 * (x(points[i + 1] ?? p) - x(points[i - 1] ?? p))) / (i && points[i + 1] ? 2 : 1) || 36,
                        ),
                      );
                      let bottom = 100;
                      return (
                        <g key={p.at}>
                          {show.map((k) => {
                            const height = (100 * (p[k] ?? 0)) / (max || 1);
                            bottom -= height;
                            return (
                              <rect
                                key={k}
                                x={x(p) * 1000 - width / 2}
                                y={bottom}
                                width={width}
                                height={height}
                                fill={color(k)}
                              />
                            );
                          })}
                        </g>
                      );
                    })
                  : show.map((k) => {
                      let line = false;
                      const path = points
                        .map((p, idx) => {
                          if (p[k] == null) {
                            line = false;
                            return '';
                          }
                          const command = line && p.at === points[idx - 1]?.until ? 'L' : 'M';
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
              {!stack &&
                show.flatMap((k) =>
                  points.map((p, i) =>
                    p[k] != null &&
                    (report.interval === 'request' ||
                      points.length < 40 ||
                      hover === i ||
                      p.at !== points[i - 1]?.until ||
                      (points[i - 1]?.[k] == null && points[i + 1]?.[k] == null)) ? (
                      <i
                        key={k + i}
                        style={{
                          left: x(p) * 100 + '%',
                          bottom: (p[k] * 100) / (max || 1) + '%',
                          background: color(k),
                        }}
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

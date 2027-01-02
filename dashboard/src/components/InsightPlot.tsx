import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { InsightReport, InsightPoint } from '../../../server/src/shared/request-insights';
import { type Bounds, clock, metrics, series, type Series, value } from './insight-metrics';
import { formatUsageTokens, numeric } from './usage-report-data';

const tokenKeys: Series[] = ['read', 'fresh', 'write', 'input', 'output', 'total'];
const bars = new Set<Series>(['read', 'fresh', 'write', 'requests']);
// A lane can have at most two scales. Rates and unit prices are never added
// to absolute values. When only two units remain they share one lane.
export function lanes(checked: Series[]) {
  const axes = [tokenKeys, ['hit'], ['requests'], ['cost'], ['perMillion'], ['costPerRequest']] as Series[][];
  const active = axes.map((axis) => axis.filter((k) => checked.includes(k))).filter((axis) => axis.length);
  return active.filter((_, i) => i % 2 === 0).map((_, i) => active.slice(i * 2, i * 2 + 2));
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
    case 'request':
      return from.slice(full && !sameDay ? 5 : 11, full ? 23 : 19);
    default:
      return from.slice(sameDay ? 11 : 5, 16) + (full ? ' – ' + until.slice(11, 16) : '');
  }
}
function ceiling(n: number) {
  if (!n) return 1;
  const unit = 10 ** Math.floor(Math.log10(n / 4));
  return Math.ceil(n / 4 / unit) * 4 * unit;
}
function scale(points: InsightPoint[], axis: Series[]) {
  if (axis[0] === 'hit') return 100;
  let peak = 0;
  for (const p of points) {
    let stack = 0;
    for (const k of axis) {
      const v = p[k] ?? 0;
      if (bars.has(k)) stack += v;
      else peak = Math.max(peak, v);
    }
    peak = Math.max(peak, stack);
  }
  if (axis[0] === 'requests' && peak < 4) return 4;
  return ceiling(peak);
}
function tick(k: Series, n: number) {
  if (k === 'hit') return n + '%';
  return tokenKeys.includes(k) || k === 'requests' ? formatUsageTokens(n) : numeric(n);
}
// Keep the expensive paths stationary while moving the cursor.
const Traces = memo(function Traces({
  points,
  axis,
  x,
  maximum,
  width,
  continuous,
}: {
  points: InsightPoint[];
  axis: Series[];
  x: number[];
  maximum: number;
  width: number;
  continuous: boolean;
}) {
  const top = points.map(() => 0);
  return (
    <>
      {axis.map((k) => {
        const bar = bars.has(k);
        const dots: number[] = [];
        const path = points
          .map((p, i) => {
            if (p[k] == null) return '';
            const height = (100 * p[k]) / maximum;
            if (bar) {
              const base = 100 - top[i];
              top[i] += height;
              return `M${x[i] - width / 2} ${base}v${-height}h${width}v${height}Z`;
            }
            const connected =
              i > 0 && points[i - 1][k] != null && (continuous || points[i - 1].until >= p.at);
            if (
              points.length < 72 ||
              (!connected &&
                (!points[i + 1] || points[i + 1][k] == null || (!continuous && p.until < points[i + 1].at)))
            )
              dots.push(i);
            return `${connected ? 'L' : 'M'}${x[i]} ${100 - height}`;
          })
          .join('');
        return (
          <div key={k} style={{ color: series[k] }}>
            <svg data-series={k} viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
              <path
                d={path}
                vectorEffect="non-scaling-stroke"
                fill={bar ? 'currentColor' : 'none'}
                opacity={bar ? 0.65 : 1}
                stroke={bar ? 'none' : 'currentColor'}
                strokeWidth="2.2"
                strokeLinejoin="round"
              />
            </svg>
            {dots.map((i) => (
              <i key={i} style={{ left: x[i] / 10 + '%', bottom: (100 * points[i][k]!) / maximum + '%' }} />
            ))}
          </div>
        );
      })}
    </>
  );
});
export function Plot({
  report,
  lines,
  index,
  hover,
  onSelect,
  onZoom,
}: {
  report: InsightReport;
  lines: Series[];
  index: number | null;
  hover: (i: number | null) => void;
  onSelect: (p: InsightPoint) => void;
  onZoom: (b: Bounds) => void;
}) {
  const { points, interval } = report;
  const stamp = useMemo(() => clock(report.timezone), [report.timezone]);
  const [drag, start] = useState<number | null>(null);
  const plot = useRef<HTMLDivElement>(null);
  const [pixels, resize] = useState(600);
  const last = points.length - 1;
  const visible = last >= 0 && lines.length > 0;
  useLayoutEffect(() => {
    if (!visible || !plot.current) return;
    const observer = new ResizeObserver(([entry]) => resize(entry.contentRect.width));
    observer.observe(plot.current);
    return () => observer.disconnect();
  }, [visible]);
  const axes = useMemo(
    () => lanes(lines).map((lane) => lane.map((keys) => ({ keys, max: scale(points, keys) }))),
    [lines, points],
  );
  const { x, width } = useMemo(() => {
    // Requests are ordinal. Calendar buckets retain gaps, including idle hours.
    const ordinal = interval === 'request';
    const step = {
      minute: 60000,
      hour: 3600000,
      day: 86400000,
      week: 604800000,
      month: 2592000000,
      request: 1,
    }[interval];
    const span = ordinal ? points.length : points.length ? points[last].at - points[0].at + step : 1;
    const x = points.map((p, i) => (1000 * (ordinal ? i + 0.5 : p.at - points[0].at + step / 2)) / span);
    return { x, width: Math.min(45, Math.max(0.26, (480 * step) / span)) };
  }, [points, interval, last]);
  if (!visible) return null;
  const current = index == null ? undefined : points[index];
  const pos = current ? x[index!] / 10 : 0;
  const label = (i: number) => pointLabel(report, stamp, points[i]);
  const tickGap = ((label(0).length * 7 + 10) * 1000) / Math.max(pixels, 1);
  const ticks = [0];
  for (let i = 1; i <= last; i++)
    if (x[i] - x[ticks.at(-1)!] >= tickGap && (i === last || x[last] - x[i] >= tickGap)) ticks.push(i);
  function nearest(client: number) {
    const box = plot.current!.getBoundingClientRect();
    const target = (1000 * (client - box.left)) / box.width;
    let l = 0,
      r = last;
    while (l < r) {
      const m = (l + r) >> 1;
      if (x[m] < target) l = m + 1;
      else r = m;
    }
    return l > 0 && target - x[l - 1] < x[l] - target ? l - 1 : l;
  }
  return (
    <div
      className="ri-dual"
      role="slider"
      aria-label="多指标趋势"
      tabIndex={0}
      aria-valuemin={0}
      aria-valuemax={last}
      aria-valuenow={index ?? 0}
      aria-valuetext={[
        label(index ?? 0),
        ...lines.map((k) => metrics[k] + ' ' + value(current ?? points[0], k)),
      ].join(' · ')}
      onKeyDown={(e) => {
        if (['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) {
          e.preventDefault();
          hover(
            e.key === 'Home'
              ? 0
              : e.key === 'End'
                ? last
                : Math.max(0, Math.min(last, (index ?? 0) + (e.key === 'ArrowRight' ? 1 : -1))),
          );
        }
        if (e.key === 'Escape') hover(null);
        if (e.key === 'Enter') onSelect(current ?? points[0]);
      }}
      onPointerLeave={() => {
        if (drag == null) hover(null);
      }}
      onPointerCancel={() => {
        start(null);
        hover(null);
      }}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        const i = nearest(e.clientX);
        start(i);
        hover(i);
      }}
      onPointerMove={(e) => hover(nearest(e.clientX))}
      onPointerUp={(e) => {
        if (drag == null) return;
        start(null);
        const i = nearest(e.clientX);
        if (drag === i) onSelect(points[i]);
        else onZoom({ from: points[Math.min(i, drag)].at, until: points[Math.max(i, drag)].until });
      }}
    >
      {axes.map((lane, n) => (
        <div key={n} className="ri-combo">
          <div className="ri-legends">
            {lane.map(({ keys }, j) => (
              <div key={j}>
                {keys.length > 1 && tokenKeys.includes(keys[0]) && (
                  <b>{keys.every((k) => bars.has(k)) ? '输入 Token' : 'Token'}</b>
                )}
                {keys.map((k) => (
                  <span key={k} style={{ color: bars.has(k) ? undefined : series[k] }}>
                    <i className={bars.has(k) ? '' : 'ri-line-key'} style={{ background: series[k] }} />
                    {metrics[k]} {value(current ?? report.summary, k)}
                  </span>
                ))}
              </div>
            ))}
          </div>
          <div className="ri-field" ref={n === 0 ? plot : undefined}>
            {current && <div className="ri-cursor" style={{ left: pos + '%', width: width / 7 + '%' }} />}
            {drag != null && current && (
              <div
                className="ri-drag"
                style={{ left: Math.min(x[drag] / 10, pos) + '%', width: Math.abs(x[drag] / 10 - pos) + '%' }}
              />
            )}
            {lane.map(({ keys, max }, j) => (
              <div key={j}>
                <div
                  className={j ? 'ri-scale ri-right' : 'ri-scale'}
                  style={{ color: j ? series[keys[0]] : undefined }}
                >
                  {[4, 3, 2, 1, 0].map((t) => (
                    <span key={t}>{tick(keys[0], (max * t) / 4)}</span>
                  ))}
                </div>
                <Traces
                  axis={keys}
                  maximum={max}
                  points={points}
                  x={x}
                  width={width}
                  continuous={interval === 'request'}
                />
                {current &&
                  keys.map(
                    (k) =>
                      !bars.has(k) &&
                      current[k] != null && (
                        <i
                          className="ri-node"
                          key={k}
                          style={{
                            color: series[k],
                            left: pos + '%',
                            bottom: (100 * current[k]) / max + '%',
                          }}
                        />
                      ),
                  )}
              </div>
            ))}
            {n === axes.length - 1 && (
              <div className="ri-axis">
                {ticks.map((i) => (
                  <span
                    key={i}
                    style={{
                      left: x[i] / 10 + '%',
                      visibility: current && Math.abs(pos - x[i] / 10) < tickGap / 10 ? 'hidden' : undefined,
                    }}
                  >
                    {label(i)}
                  </span>
                ))}
                {current && <strong style={{ left: pos + '%' }}>{label(index!)}</strong>}
              </div>
            )}
          </div>
        </div>
      ))}
    </div>
  );
}

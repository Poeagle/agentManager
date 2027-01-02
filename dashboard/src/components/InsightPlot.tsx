import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { InsightReport, InsightPoint } from '../../../server/src/shared/request-insights';
import { type Bounds, clock, metrics, series, type Series, value } from './insight-metrics';
import { formatUsageTokens, numeric } from './usage-report-data';

const tokenKeys: Series[] = ['read', 'fresh', 'write', 'input', 'output', 'total'];
const bars = new Set<Series>(['requests']);
const scales: { keys: Series[]; label: string; right?: boolean }[] = [
  { keys: ['requests', 'tools'], label: '次数' },
  { keys: tokenKeys, label: 'Token' },
  { keys: ['hit'], label: '缓存率', right: true },
  { keys: ['cost'], label: '费用', right: true },
];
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
    case 'turn':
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
  if (axis.includes('requests') || axis.includes('tools')) return Math.max(4, Math.ceil(peak / 4) * 4);
  return ceiling(peak);
}
function tick(k: Series, n: number) {
  if (k === 'hit') return n + '%';
  return tokenKeys.includes(k) || k === 'requests' || k === 'tools'
    ? formatUsageTokens(n)
    : n > 0 && n < 0.01
      ? String(+n.toPrecision(2))
      : numeric(n);
}
// Keep the expensive paths stationary while moving the cursor.
const Traces = memo(function Traces({
  points,
  k,
  x,
  maximum,
  width,
  idle,
}: {
  points: InsightPoint[];
  k: Series;
  x: number[];
  maximum: number;
  width: number;
  idle: boolean;
}) {
  const bar = bars.has(k);
  const dots: number[] = [];
  const path = points
    .map((p, i) => {
      if (p[k] == null) return '';
      const height = (100 * p[k]) / maximum;
      if (bar) {
        const base = 100;
        return `M${x[i] - width / 2} ${base}v${-height}h${width}v${height}Z`;
      }
      const previous = points[i - 1];
      if (points.length < 48 || (previous?.[k] == null && points[i + 1]?.[k] == null)) dots.push(i);
      const to = `${x[i]} ${100 - height}`;
      if (!previous || previous[k] == null) return `M${to}`;
      // Empty buckets are zero volume, not a zero hit rate. Never manufacture missing prices.
      if (idle && previous.until < p.at && k !== 'hit') {
        const step =
          ((x[i] - x[i - 1]) * Math.max(p.until - p.at, previous.until - previous.at)) / (p.at - previous.at);
        const dx = Math.min(step, (x[i] - x[i - 1]) / 2);
        return `L${x[i - 1] + dx} 100L${x[i] - dx} 100L${to}`;
      }
      return `L${to}`;
    })
    .join('');
  return (
    <div key={k} style={{ color: series[k] }}>
      <svg data-series={k} viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
        <path
          d={path}
          vectorEffect="non-scaling-stroke"
          fill={bar ? 'currentColor' : 'none'}
          opacity={bar ? 0.32 : 1}
          stroke={bar ? 'none' : 'currentColor'}
          strokeWidth={points.length > 600 ? 1.15 : 1.8}
          strokeLinejoin="round"
        />
      </svg>
      {dots.map((i) => (
        <i key={i} style={{ left: x[i] / 10 + '%', bottom: (100 * points[i][k]!) / maximum + '%' }} />
      ))}
    </div>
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
  const anchor = useRef(0);
  const zooming = useRef(false);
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
  const [highlight, emphasize] = useState<Series>();
  const axes = useMemo(
    () =>
      scales.flatMap((axis) => {
        const keys = axis.keys.filter((k) => lines.includes(k));
        return keys.length ? [{ ...axis, keys, max: scale(points, keys) }] : [];
      }),
    [lines, points],
  );
  const { x, width } = useMemo(() => {
    // Requests are ordinal. Calendar buckets retain gaps, including idle hours.
    const ordinal = interval === 'request' || interval === 'turn';
    const step = {
      minute: 60000,
      hour: 3600000,
      day: 86400000,
      week: 604800000,
      month: 2592000000,
      request: 1,
      turn: 1,
    }[interval];
    const span = ordinal ? points.length : points.length ? points[last].at - points[0].at + step : 1;
    const x = points.map((p, i) => (1000 * (ordinal ? i + 0.5 : p.at - points[0].at + step / 2)) / span);
    return { x, width: Math.min(45, Math.max(0.26, (480 * step) / span)) };
  }, [points, interval, last]);
  if (!visible) return null;
  const current = index == null ? undefined : points[index];
  const pos = current ? x[index!] / 10 : 0;
  const label = (i: number) =>
    interval === 'turn' || interval === 'request'
      ? `#${Math.max(0, report.count - points.length) + i + 1}`
      : pointLabel(report, stamp, points[i]);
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
  function axisLabels(right: boolean) {
    const side = axes.filter((a) => !!a.right === right);
    return (
      !!side.length && (
        <div className={'ri-scale' + (right ? ' ri-right' : '')}>
          {[null, 4, 3, 2, 1, 0].map((t) => (
            <div key={t ?? 'title'}>
              {side.map(({ keys, label, max }, i) => (
                <span
                  key={label}
                  style={{
                    color: series[keys[0]],
                    opacity: highlight && !keys.includes(highlight) ? 0.4 : 1,
                  }}
                >
                  {i > 0 && <em> | </em>}
                  {t == null ? label : tick(keys[0], (max * t) / 4)}
                </span>
              ))}
            </div>
          ))}
        </div>
      )
    );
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
        anchor.current = e.clientX;
        zooming.current = e.shiftKey;
        start(i);
        hover(i);
      }}
      onPointerMove={(e) => hover(nearest(e.clientX))}
      onPointerUp={(e) => {
        if (drag == null) return;
        start(null);
        const i = nearest(e.clientX);
        if (Math.abs(e.clientX - anchor.current) < 6) onSelect(points[i]);
        else if (zooming.current && e.shiftKey && drag !== i)
          onZoom({ from: points[Math.min(i, drag)].at, until: points[Math.max(i, drag)].until });
      }}
    >
      <div className="ri-combo">
        <div
          className="ri-legends"
          onPointerDown={(e) => e.stopPropagation()}
          onPointerMove={(e) => e.stopPropagation()}
        >
          {lines.map((k) => (
            <span key={k} onPointerEnter={() => emphasize(k)} onPointerLeave={() => emphasize(undefined)}>
              <i className={bars.has(k) ? '' : 'ri-line-key'} style={{ background: series[k] }} />
              {metrics[k]} <b style={{ color: series[k] }}>{value(current ?? report.summary, k)}</b>
            </span>
          ))}
          <small>{current ? pointLabel(report, stamp, current, true) : '合计'}</small>
        </div>
        <div className="ri-field" ref={plot}>
          {axisLabels(false)}
          {axisLabels(true)}
          {current && <div className="ri-cursor" style={{ left: pos + '%', width: width / 7 + '%' }} />}
          {drag != null && current && drag !== index && zooming.current && (
            <div
              className="ri-drag"
              style={{ left: Math.min(x[drag] / 10, pos) + '%', width: Math.abs(x[drag] / 10 - pos) + '%' }}
            />
          )}
          {axes.map(({ keys, max, label }) => (
            <div key={label}>
              {keys.map((k) => (
                <div key={k} style={{ opacity: highlight && highlight !== k ? 0.16 : 1 }}>
                  <Traces
                    k={k}
                    maximum={max}
                    points={points}
                    x={x}
                    width={width}
                    idle={
                      interval !== 'turn' &&
                      interval !== 'request' &&
                      !report.partial &&
                      !report.settled &&
                      !report.truncated
                    }
                  />
                </div>
              ))}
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
        </div>
      </div>
    </div>
  );
}

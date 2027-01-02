import { usePhoneTable } from './use-phone-table';
import { useInsightBrush } from './use-insight-brush';
import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { InsightReport, InsightPoint } from '../../../server/src/shared/request-insights';
import {
  type Bounds,
  axisNumber,
  clock,
  metrics,
  pointLabel,
  series,
  type Series,
  value,
} from './insight-metrics';
import { formatUsageTokens, numeric } from './usage-report-data';

const tokenKeys: Series[] = ['read', 'fresh', 'write', 'input', 'output', 'total'];
const bars = new Set<Series>(['requests']);
const scales: { keys: Series[]; label: string; right?: boolean }[] = [
  { keys: ['requests', 'tools'], label: '次数' },
  { keys: tokenKeys, label: 'Token' },
  { keys: ['hit'], label: '缓存率', right: true },
  { keys: ['cost'], label: '费用', right: true },
  { keys: ['weeklyQuota'], label: '预估周额度', right: true },
];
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
  if (k === 'hit' || k === 'weeklyQuota') return numeric(n) + '%';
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
  calendar,
}: {
  points: InsightPoint[];
  k: Series;
  x: number[];
  maximum: number;
  width: number;
  calendar: boolean;
}) {
  const bar = bars.has(k);
  const dots: number[] = [];
  // A missing calendar bucket is not a measurement. Ordinal events are adjacent by definition.
  function joins(i: number) {
    const left = points[i - 1], right = points[i];
    return left?.[k] != null && right?.[k] != null && (!calendar || left.until >= right.at);
  }
  const path = points
    .map((p, i) => {
      if (p[k] == null) return '';
      const height = (100 * p[k]) / maximum;
      if (bar) {
        const base = 100;
        return `M${x[i] - width / 2} ${base}v${-height}h${width}v${height}Z`;
      }
      const connected = joins(i);
      if (points.length < 48 || (!connected && !joins(i + 1))) dots.push(i);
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
  available = lines,
  toggle,
  index,
  hover,
  onSelect,
  onZoom,
}: {
  report: InsightReport;
  lines: Series[];
  available?: Series[];
  toggle?: (key: Series) => void;
  index: number | null;
  hover: (i: number | null) => void;
  onSelect: (p: InsightPoint) => void;
  onZoom: (b: Bounds) => void;
}) {
  const phone = usePhoneTable();
  const { points, interval } = report;
  const stamp = useMemo(() => clock(report.timezone), [report.timezone]);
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
  const ordinal = interval === 'request' || interval === 'turn';
  const { x, width, bucketWidth } = useMemo(() => {
    // Requests are ordinal. Calendar buckets retain gaps, including idle hours.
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
    return { x, width: Math.min(45, Math.max(0.26, (480 * step) / span)), bucketWidth: (1000 * step) / span };
  }, [points, interval, last, ordinal]);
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
  function inGap(client: number, i: number) {
    if (ordinal) return false;
    const box = plot.current!.getBoundingClientRect();
    const target = (1000 * (client - box.left)) / box.width;
    const next = target < x[i] ? i : i + 1;
    return next > 0 && next <= last && points[next - 1].until < points[next].at &&
      Math.abs(target - x[i]) > bucketWidth / 2;
  }
  const { drag, handlers } = useInsightBrush(
    (_, client) => nearest(client),
    hover,
    (first, last) =>
      onZoom({
        from: points[first].at,
        until: Math.max(...points.slice(first, last + 1).map((p) => p.until)),
      }),
    (i) => onSelect(points[i]),
    (client, i) => {
      if (!inGap(client, i)) return false;
      hover(null);
      return true;
    },
  );
  if (!visible) return null;
  const current = index == null ? undefined : points[index];
  const pos = current ? x[index!] / 10 : 0;
  const label = (i: number) => pointLabel(report, stamp, points[i]);
  // Keep timestamps inside the plot, including the first and last dense samples.
  const tickGap = Math.min(1000, ((label(0).length * 7 + 16) * 1000) / Math.max(pixels, 1));
  const tickX = (i: number) => Math.max(tickGap / 2, Math.min(1000 - tickGap / 2, x[i]));
  const ticks = [0];
  for (let i = 1; i <= last; i++) {
    if (tickX(i) - tickX(ticks.at(-1)!) >= tickGap && (i === last || tickX(last) - tickX(i) >= tickGap))
      ticks.push(i);
  }
  function axisLabels(right: boolean) {
    const side = axes.filter((a) => !!a.right === right);
    if (phone && side.length) {
      const primary = side.find((a) => a.label === 'Token' || a.label === '缓存率');
      const ordered = primary ? [primary, ...side.filter((a) => a !== primary)] : side;
      return (
        <div className={'ri-mobile-axis' + (right ? ' ri-right' : '')}>
          <div className="ri-mobile-units">
            {ordered.map(({ label, keys }) => (
              <span key={label} style={{ color: series[keys[0]] }}>
                {label}
              </span>
            ))}
          </div>
          {[4, 2, 0].map((t) => (
            <div key={t} style={{ top: 100 - t * 25 + '%' }}>
              {ordered.map(({ label, keys, max }) => {
                const n = (max * t) / 4;
                const text = tick(keys[0], n);
                const short = keys[0] === 'hit' ? text : axisNumber(n);
                return (
                  <span key={label} title={label + ' ' + text} style={{ color: series[keys[0]] }}>
                    {short}
                  </span>
                );
              })}
            </div>
          ))}
        </div>
      );
    }
    return (
      !!side.length && (
        <div className={'ri-scale' + (right ? ' ri-right' : '')}>
          {side.map(({ keys, label, max }) => (
            <div
              key={label}
              style={{ color: series[keys[0]], opacity: highlight && !keys.includes(highlight) ? 0.4 : 1 }}
            >
              <b>{label}</b>
              {[4, 3, 2, 1, 0].map((t) => (
                <span key={t}>{tick(keys[0], (max * t) / 4)}</span>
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
      {...handlers}
    >
      <div className="ri-combo">
        <div
          className="ri-legends"
          onPointerDown={(e) => e.stopPropagation()}
          onPointerMove={(e) => e.stopPropagation()}
        >
          {available.map((k) => (
            <button
              type="button"
              key={k}
              className="ri-legend"
              aria-label={metrics[k]}
              aria-pressed={lines.includes(k)}
              disabled={lines.length === 1 && lines.includes(k)}
              onClick={() => toggle?.(k)}
              onKeyDown={(e) => e.stopPropagation()}
              onPointerEnter={() => emphasize(k)}
              onPointerLeave={() => emphasize(undefined)}
            >
              <i
                className={bars.has(k) ? '' : 'ri-line-key'}
                style={{ background: series[k], color: series[k] }}
              />
              {metrics[k]} <b style={{ color: series[k] }}>{value(current ?? report.summary, k)}</b>
            </button>
          ))}
          {!phone && <small>{current ? pointLabel(report, stamp, current, true) : '合计'}</small>}
        </div>
        {axisLabels(false)}
        <div className="ri-field" ref={plot}>
          {current && <div className="ri-cursor" style={{ left: pos + '%', width: width / 7 + '%' }} />}
          {drag != null && current && drag !== index && (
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
                    calendar={!ordinal}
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
                  left: tickX(i) / 10 + '%',
                  visibility: current && Math.abs(tickX(index!) - tickX(i)) < tickGap ? 'hidden' : undefined,
                }}
              >
                {label(i)}
              </span>
            ))}
            {current && <strong style={{ left: tickX(index!) / 10 + '%' }}>{label(index!)}</strong>}
          </div>
        </div>
        {axisLabels(true)}
      </div>
    </div>
  );
}

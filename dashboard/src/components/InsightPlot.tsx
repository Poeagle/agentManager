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

function ceiling(n: number) {
  if (!n) return 1;
  const unit = 10 ** Math.floor(Math.log10(n / 4));
  return Math.ceil(n / 4 / unit) * 4 * unit;
}
function scale(points: InsightPoint[], keys: Series[]) {
  let high = 0;
  for (const point of points) {
    for (const k of keys) high = Math.max(high, point[k] ?? 0);
  }
  const k = keys[0];
  if (k === 'hit') return 100;
  if (k === 'requests' || k === 'tools') return Math.max(4, Math.ceil(high / 4) * 4);
  return ceiling(high);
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
  const bar = k === 'requests';
  const dots: number[] = [];
  // A missing calendar bucket is not a measurement. Ordinal events are adjacent by definition.
  function joins(i: number) {
    const left = points[i - 1],
      right = points[i];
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
      const next = joins(i + 1);
      if (!connected && !next) dots.push(i);
      return `${connected ? 'L' : 'M'}${x[i]} ${100 - height}`;
    })
    .join('');
  return (
    <div style={{ color: series[k] }}>
      <svg data-series={k} viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
        <path
          d={path}
          vectorEffect="non-scaling-stroke"
          fill={bar ? 'currentColor' : 'none'}
          opacity={bar ? 0.38 : 1}
          strokeDasharray={k === 'read' ? '5 3' : k === 'input' ? '2 3' : undefined}
          stroke={bar ? 'none' : 'currentColor'}
          strokeWidth={points.length > 600 ? 1.15 : 1.8}
          strokeLinejoin="round"
        />
      </svg>
      {dots.map((i) => (
        <i
          key={i}
          style={{
            left: x[i] / 10 + '%',
            bottom: (100 * points[i][k]!) / maximum + '%',
          }}
        />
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
  preview,
  locked = false,
  onSelect,
  onZoom,
}: {
  report: InsightReport;
  lines: Series[];
  available?: Series[];
  toggle?: (key: Series) => void;
  index: number | null;
  hover: (i: number | null) => void;
  preview?: number | null;
  locked?: boolean;
  onSelect: (p?: InsightPoint) => void;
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
  const [compact, compress] = useState(false);
  const traces = useMemo(() => {
    const tokens = lines.filter((k) => tokenKeys.includes(k));
    const tokenMax = scale(points, tokens);
    const counts: Series[] = lines.filter((k) => k === 'requests' || k === 'tools');
    const countMax = scale(points, counts);
    const mixed = lines.length > counts.length;
    return lines.map((k) => {
      const count = counts.includes(k);
      const max = tokens.includes(k) ? tokenMax : count ? countMax : scale(points, [k]);
      // Counts occupy the bottom quarter when overlaid with other units.
      return { k, max: count && mixed ? max * 4 : max };
    });
  }, [lines, points]);
  const ordinal = interval === 'request' || interval === 'turn';
  const gaps = useMemo(
    () => (ordinal ? [] : points.flatMap((p, i) => (i && points[i - 1].until < p.at ? [i] : []))),
    [points, ordinal],
  );
  const compressed = compact && gaps.length > 0;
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
    const equal = ordinal || compressed;
    const span = equal ? points.length : points.length ? points[last].at - points[0].at + step : 1;
    const x = points.map((p, i) => (1000 * (equal ? i + 0.5 : p.at - points[0].at + step / 2)) / span);
    const bucketWidth = (1000 * (equal ? 1 : step)) / span;
    return { x, width: Math.min(45, Math.max(0.26, bucketWidth * 0.48)), bucketWidth };
  }, [points, interval, last, ordinal, compressed]);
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
    if (ordinal || compressed) return false;
    const box = plot.current!.getBoundingClientRect();
    const target = (1000 * (client - box.left)) / box.width;
    const next = target < x[i] ? i : i + 1;
    return (
      next > 0 &&
      next <= last &&
      points[next - 1].until < points[next].at &&
      Math.abs(target - x[i]) > bucketWidth / 2
    );
  }
  function pin(i: number) {
    const clear = locked && i === index;
    hover(null);
    onSelect(clear ? undefined : points[i]);
  }
  const { drag, handlers } = useInsightBrush(
    (_, client) => nearest(client),
    hover,
    (first, last) =>
      onZoom({
        from: points[first].at,
        until: Math.max(...points.slice(first, last + 1).map((p) => p.until)),
      }),
    pin,
    (client, i) => {
      if (!inGap(client, i)) return false;
      if (!locked) hover(null);
      return true;
    },
  );
  const gapMarks = useMemo(
    () =>
      gaps.map((i) => {
        const left = (x[i - 1] + bucketWidth / 2) / 10;
        const size = Math.max(0, (x[i] - x[i - 1] - bucketWidth) / 10);
        const note = compressed ? '省略空档' : '无记录';
        return (
          <div
            key={i}
            className={'ri-gap' + (compressed ? ' compressed' : '')}
            style={{ left: left + '%', width: size + '%' }}
          >
            {(compressed ? (bucketWidth * pixels) / 1000 > 52 : (size * pixels) / 100 > 58) && (
              <span>{note}</span>
            )}
          </div>
        );
      }),
    [gaps, x, bucketWidth, pixels, compressed],
  );
  if (!visible) return null;
  const current = index == null ? undefined : points[index];
  const pos = current ? x[index!] / 10 : 0;
  const end = locked ? preview : index;
  const label = (i: number) => pointLabel(report, stamp, points[i]);
  // Keep timestamps inside the plot, including the first and last dense samples.
  const tickGap = Math.min(1000, ((label(0).length * 7 + 16) * 1000) / Math.max(pixels, 1));
  const tickX = (i: number) => Math.max(tickGap / 2, Math.min(1000 - tickGap / 2, x[i]));
  const ticks = [0];
  for (let i = 1; i <= last; i++) {
    if (tickX(i) - tickX(ticks.at(-1)!) >= tickGap && (i === last || tickX(last) - tickX(i) >= tickGap))
      ticks.push(i);
  }
  const focus = traces.find((t) => t.k === highlight);
  const left = traces.find((t) => t.k === 'total') ?? traces.find((t) => tokenKeys.includes(t.k));
  const right =
    focus && !tokenKeys.includes(focus.k)
      ? focus
      : (traces.find((t) => t.k === 'cost') ?? traces.find((t) => !tokenKeys.includes(t.k)));
  const rate = traces.find((t) => t.k === 'hit' && t !== right);
  const sample = current ?? report.summary;
  function legendValue(k: Series) {
    return phone && k === 'requests' && sample.requests >= 10000
      ? formatUsageTokens(sample.requests)
      : value(sample, k, phone);
  }
  function axis(trace: typeof left, t: number) {
    if (!trace) return null;
    const { k, max } = trace;
    const n = (max * t) / 100;
    const unit = tokenKeys.includes(k) ? 'Token' : metrics[k];
    return (
      <span title={unit + ' ' + tick(k, n)} style={{ color: series[k] }}>
        {phone && k !== 'hit' ? axisNumber(n) + (k === 'weeklyQuota' ? '%' : '') : tick(k, n)}
      </span>
    );
  }
  return (
    <div
      className="ri-dual"
      aria-description="左右键查看，单击或回车锁定，再次选择取消，拖选缩放"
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
          const next =
            e.key === 'Home'
              ? 0
              : e.key === 'End'
                ? last
                : Math.max(0, Math.min(last, (index ?? 0) + (e.key === 'ArrowRight' ? 1 : -1)));
          if (locked) onSelect(points[next]);
          else hover(next);
        }
        if (e.key === 'Escape') {
          hover(null);
          if (locked) {
            e.stopPropagation();
            onSelect(undefined);
          }
        }
        if (e.key === 'Enter') pin(index ?? 0);
      }}
      onPointerLeave={() => {
        if (drag == null) hover(null);
      }}
      {...handlers}
    >
      <div className="ri-combo">
        <div
          className="ri-legends"
          onKeyDown={(e) => {
            if (e.key !== 'Escape') e.stopPropagation();
          }}
          onPointerDown={(e) => e.stopPropagation()}
          onPointerMove={(e) => e.stopPropagation()}
        >
          <div className="ri-keys">
            {available.map((k) => (
              <button
                key={k}
                type="button"
                aria-label={metrics[k]}
                aria-pressed={lines.includes(k)}
                disabled={lines.length === 1 && lines.includes(k)}
                onClick={() => toggle?.(k)}
                onPointerEnter={() => emphasize(k)}
                onPointerLeave={() => emphasize(undefined)}
                onFocus={() => emphasize(k)}
                onBlur={() => emphasize(undefined)}
              >
                <i style={{ background: series[k] }} />
                {metrics[k]} <b>{legendValue(k)}</b>
              </button>
            ))}
          </div>
          <div className="ri-tools">
            <small>
              {locked ? '已锁定 · ' : ''}
              {current ? pointLabel(report, stamp, current, true) : '合计'}
            </small>
            {!!gaps.length && (
              <div className="ri-period">
                {['活跃时段', '连续时间'].map((name, i) => (
                  <button
                    key={name}
                    type="button"
                    aria-pressed={compressed === !i}
                    onClick={() => compress(!i)}
                  >
                    {name}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
        <div className="ri-field" ref={plot} data-left={!!left} data-right={!!right} data-rate={!!rate && !phone}>
          {ticks.map((i) => (
            <div key={i} className="ri-vline" style={{ left: x[i] / 10 + '%' }} />
          ))}
          {gapMarks}
          {current && <div className="ri-cursor" style={{ left: pos + '%' }} />}
          {drag != null && end != null && drag !== end && (
            <div
              className="ri-drag"
              style={{
                left: Math.min(x[drag], x[end]) / 10 + '%',
                width: Math.abs(x[drag] - x[end]) / 10 + '%',
              }}
            />
          )}
          {[0, 25, 50, 75, 100].map((t) => (
            <div className="ri-level" key={t} style={{ bottom: t + '%' }}>
              <div className="ri-left-scale">{axis(left, t)}</div>
              <div className="ri-right-scale">
                {axis(right, t)}
                {!phone && pixels > 480 && axis(rate, t)}
              </div>
            </div>
          ))}
          <div className="ri-trace-area">
            {traces.map(({ k, max }) => {
              const reading = current?.[k];
              return (
                <div
                  key={k}
                  className="ri-layer"
                  style={{
                    opacity: focus && focus.k !== k ? 0.15 : 1,
                    zIndex: focus?.k === k ? 2 : k === 'requests' ? 0 : 1,
                  }}
                >
                  <Traces k={k} maximum={max} points={points} x={x} width={width} calendar={!ordinal} />
                  {reading != null && (
                    <i
                      className="ri-node"
                      style={{ color: series[k], left: pos + '%', bottom: (100 * reading) / max + '%' }}
                    />
                  )}
                </div>
              );
            })}
          </div>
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
      </div>
    </div>
  );
}

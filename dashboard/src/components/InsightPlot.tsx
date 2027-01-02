import { useRef, useState } from 'react';
import type { Group, InsightPoint, InsightReport } from '../../../server/src/shared/request-insights';
import { formatUsageTokens, usagePercent, numeric } from './usage-report-data';
import { type Metric, type Bounds, clock, metrics, labels, value, rate, units } from './insight-metrics';
import { caption } from './InsightFilters';
const colors = ['#3979d9', '#209e91', '#d58131', '#8969bb', '#999da5'];
const parts: Partial<Record<Metric, Metric[]>> = {
  total: ['input', 'output'],
  cost: ['inputCost', 'cacheCost', 'outputCost'],
  input: ['fresh', 'read', 'write'],
};
// Only split additive totals when the parts reconcile. Never infer missing slices.
function reconciles(total: number | null, values: (number | null)[]) {
  return (
    total != null &&
    values.every((n) => n != null && n >= 0) &&
    Math.abs(values.reduce<number>((sum, n) => sum + (n ?? 0), 0) - total) <= 1e-9 * Math.abs(total)
  );
}
export function Shares({
  report,
  primary,
  group,
  drill,
}: {
  report: InsightReport;
  primary: Metric;
  group: Group;
  drill: (id: string) => void;
}) {
  const total = report.summary[primary];
  if (
    !total ||
    report.truncated ||
    report.moreGroups ||
    !report.groups?.length ||
    rate(primary) ||
    ![
      'cost',
      'requests',
      'total',
      'tools',
      'read',
      'write',
      'fresh',
      'input',
      'output',
      'failed',
      'throttled',
      'retries',
      'interrupted',
      'cacheCost',
      'outputCost',
      'inputCost',
    ].includes(primary)
  )
    return null;
  if (
    !reconciles(
      total,
      report.groups.map((g) => g[primary]),
    )
  )
    return null;
  const rows = report.groups
    .map((g) => ({
      id: g.id,
      name: group === 'status' && g.id ? caption(report, group, g.id) : g.name,
      n: g[primary]!,
    }))
    .filter((g) => g.n > 0)
    .sort((a, b) => b.n - a.n);
  if (rows.length < 2) return null;
  const slices = rows.slice(0, 5);
  if (rows.length > 5) slices[4] = { id: '', name: '其他', n: rows.slice(4).reduce((s, g) => s + g.n, 0) };
  let end = 0;
  const gradient = slices.map(({ n }, i) => {
    const start = end;
    end += (100 * n) / total;
    return `${colors[i]} ${start}% ${end}%`;
  });
  const title = `${labels[group]} · ${primary === 'requests' ? '请求' : metrics[primary]}占比`;
  return (
    <section className="ri-shares" aria-label={title}>
      <i aria-hidden style={{ background: `conic-gradient(${gradient.join(',')})` }} />
      <div>
        <small>{title}</small>
        {slices.map(({ name, id, n }, i) => (
          <button type="button" key={i} disabled={!id} onClick={() => drill(id)} title={name}>
            <i style={{ background: colors[i] }} />
            <span>{name}</span>
            {usagePercent((100 * n) / total)}
          </button>
        ))}
      </div>
    </section>
  );
}
export function Plot({
  report,
  primary,
  onSelect,
  onZoom,
}: {
  report: InsightReport;
  primary: Metric;
  onSelect: (p: InsightPoint) => void;
  onZoom: (range: Bounds) => void;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const [drag, start] = useState<number | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const { points, timezone } = report;
  if (points.length < 2) return null;
  const stamp = clock(timezone),
    first = points[0].at,
    last = points.at(-1)!.at,
    span = last - first;
  const x = (p: InsightPoint) => (span ? (p.at - first) / span : 0.5);
  const bars =
    report.interval !== 'request' &&
    [
      'total',
      'input',
      'output',
      'cost',
      'requests',
      'tools',
      'failed',
      'retries',
      'interrupted',
      'throttled',
      'fresh',
      'write',
      'read',
    ].includes(primary);
  const candidate = parts[primary];
  const show =
    bars &&
    candidate &&
    points.every(
      (p) =>
        p[primary] == null ||
        reconciles(
          p[primary],
          candidate.map((k) => p[k]),
        ),
    )
      ? candidate
      : [primary];
  const color = (k: Metric) => colors[show.indexOf(k)];
  const observed = points.filter((p) => p[primary] != null && value(p, primary) !== '—');
  if (observed.length < 2) return null;
  const peak = observed.reduce((a, b) => (a[primary]! >= b[primary]! ? a : b));
  const maximum = peak[primary]!;
  if (!maximum && !rate(primary)) return null;
  const max = rate(primary) ? 100 : maximum;

  const formatTick = (at: number) =>
    stamp(at).slice(
      span >= 86400000 ? 5 : 11,
      span >= 86400000 * 3 ? 10 : span < 60000 ? 23 : span < 3600000 ? 19 : 16,
    );
  const peakTime = stamp(peak.at).slice(
    stamp(first).slice(0, 10) === stamp(last).slice(0, 10) ? 11 : 5,
    report.interval === 'request' ? 19 : ['day', 'week', 'month'].includes(report.interval) ? 10 : 16,
  );
  const ticks = Array.from(new Set([0, 0.25, 0.5, 0.75, 1].map((t) => Math.round(t * (points.length - 1)))));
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
    <div className="ri-trend">
      <div className="ri-keys">
        <span>
          {metrics[primary]} · {report.interval === 'request' ? '逐请求' : '按' + units[report.interval]}
        </span>
        {show.length > 1 &&
          show.map((k) => (
            <span key={k}>
              <i style={{ background: color(k) }} />
              {metrics[k]}
            </span>
          ))}
        {!report.limited && !report.truncated && !rate(primary) && observed.some((p) => p[primary] !== maximum) && (
          <span className="ri-peak">
            峰值 {peakTime} · {value(peak, primary)}
            {primary === 'requests' ? ' 次' : ''}
          </span>
        )}
      </div>
      <div
        className="ri-plot"
        ref={ref}
        role="slider"
        aria-label={metrics[primary] + '趋势'}
        tabIndex={0}
        aria-valuemin={first}
        aria-valuemax={last}
        aria-valuenow={current?.at ?? first}
        aria-valuetext={stamp(current?.at ?? first) + ' · ' + value(current ?? points[0], primary)}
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
        <div className="ri-track">
          <small>
            {max < 1 ? numeric(max) : formatUsageTokens(max)}
            {rate(primary) ? '%' : ''}
          </small>
          <small>0</small>
          <svg viewBox="0 0 1000 100" preserveAspectRatio="none" width="100%" height="100%" aria-hidden>
            {bars
              ? points.map((p, i) => {
                  if (p[primary] == null || value(p, primary) === '—') return null;
                  const width = Math.max(
                    0.5,
                    Math.min(
                      40,
                      (740 *
                        Math.min(
                          p.until - p.at,
                          points[i + 1] ? points[i + 1].at - p.at : Infinity,
                          i ? p.at - points[i - 1].at : Infinity,
                        )) /
                        span,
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
                            x={Math.max(0, Math.min(1000 - width, x(p) * 1000 - width / 2))}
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
                      const command =
                        report.interval !== 'request' && line && p.at === points[idx - 1]?.until ? 'L' : 'M';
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
          {!bars &&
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
              <b>{stamp(current.at).slice(5, report.interval === 'request' ? 23 : 16)}</b>
              {current.events?.join(' · ')}
              {[primary, ...show.filter((k) => k !== primary)].map((k) => (
                <div key={k}>
                  {metrics[k]}
                  <strong>{value(current, k)}</strong>
                </div>
              ))}
            </section>
          </>
        )}
        <div className="ri-ticks">
          {ticks.map((idx, i) => {
            const pos = x(points[idx]);
            if (i && i < ticks.length - 1 && (pos < 0.16 || pos > 0.84 || pos - x(points[ticks[i - 1]]) < 0.16))
              return null;
            return (
              <span
                key={idx}
                style={{
                  left: pos * 100 + '%',
                  transform: `translateX(${i === 0 ? 0 : i === ticks.length - 1 ? -100 : -50}%)`,
                }}
              >
                {formatTick(points[idx].at)}
              </span>
            );
          })}
        </div>
      </div>
    </div>
  );
}

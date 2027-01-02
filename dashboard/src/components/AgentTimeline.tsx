import { createPortal } from 'react-dom';
import { useInsightBrush } from './use-insight-brush';
import { TableFrame } from './table/DataTable';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { AgentTimeline as Timeline, TimelineEvent } from '../../../server/src/shared/request-insights';
import { formatUsageTokens as tokens, usagePercent, numeric } from './usage-report-data';
import { usePhoneTable } from './use-phone-table';
import { axisNumber, clock, tableAmount, type Bounds } from './insight-metrics';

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
// Bucket only the painted overview. Cursor, brush, events and rows retain
// the original ordinal domain. Summed reads / summed inputs weight the rate.
function phoneOverview(data: Point[]) {
  if (data.length <= 300) return data;
  const bins = 96;
  return Array.from({ length: bins }, (_, i) => {
    const start = Math.floor((i * data.length) / bins),
      end = Math.floor(((i + 1) * data.length) / bins);
    let input = 0,
      read = 0,
      cost = 0;
    for (let j = start; j < end; j++) {
      const p = data[j];
      input += p.input ?? NaN;
      read += p.read ?? NaN;
      cost += p.cost ?? NaN;
    }
    const size = end - start;
    return {
      ...data[start],
      segment: 0,
      input: Number.isFinite(input) ? input / size : null,
      read: Number.isFinite(read) ? read / size : null,
      cost: Number.isFinite(cost) ? cost / size : undefined,
    };
  });
}
function ceiling(n: number) {
  const unit = 10 ** Math.floor(Math.log10(n / 4));
  return Math.ceil(n / 4 / unit) * 4 * unit;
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
  const phone = usePhoneTable();
  const { calls } = timeline;
  const [turns, requests] = useMemo(() => [calls.some((p) => p.turn), calls.some((p) => !p.turn)], [calls]);
  const [byTurn, switchUnit] = useState(!requests);
  const data = useMemo(() => calls.filter((p) => !!p.turn === byTurn), [calls, byTurn]);
  const date = useMemo(() => clock(timezone), [timezone]);
  const time = (at: number) => date(at).slice(5, 19);
  const [details, showDetails] = useState(false);
  const [focus, select] = useState<number>();
  const end = data.length - 1,
    index = Math.min(end, focus ?? end),
    point = data[index];
  const scroll = useRef<HTMLDivElement>(null);
  const [offset, setOffset] = useState(0);
  const fromPlot = useRef(true);
  function locate(i: number) {
    fromPlot.current = true;
    select(i);
  }
  function link(i: number) {
    if (i <= end) {
      fromPlot.current = false;
      select(i);
    }
  }

  const { drag, handlers } = useInsightBrush(
    (el, client) => {
      const r = el.getBoundingClientRect();
      return Math.max(0, Math.min(end, Math.round(((client - r.left) * end) / r.width)));
    },
    locate,
    (first, last) => onZoom?.({ from: data[first].at, until: data[last].at + 1 }),
  );
  const overview = useMemo(() => (phone ? phoneOverview(data) : data), [phone, data]);
  const dense = overview !== data;
  const { max, costMax, paths, unit, hasInput } = useMemo(() => {
    let top = 1,
      cost = 0,
      hasInput = false;
    const units = new Set<string>();
    for (const p of overview) {
      if (p.input != null) {
        top = Math.max(top, p.input);
        hasInput = true;
      }
      if (p.cost != null) cost = Math.max(cost, p.cost);
    }
    for (const p of data) if (p.cost != null) units.add(p.unit ?? '');
    const max = ceiling(top),
      costMax = cost && units.size === 1 ? ceiling(cost) : 0;
    const unit = units.has('USD') ? '$' : [...units][0];
    const paths =
      data.length < 2 ? null : (
        <svg width="100%" height="100%" viewBox="0 0 1000 150" preserveAspectRatio="none" aria-hidden="true">
          <path fill="#5084e04a" d={curve(overview, (p) => (p.read != null ? p.input : null), max, true)} />
          <path fill="#169987a0" d={curve(overview, (p) => p.read, max, true)} />
          <path
            fill="none"
            vectorEffect="non-scaling-stroke"
            stroke="#3979db"
            d={curve(overview, (p) => p.input, max)}
          />
          <path
            fill="none"
            vectorEffect="non-scaling-stroke"
            stroke="#8047ca"
            strokeWidth="1.6"
            d={curve(overview, rate, 100)}
          />
          {!!costMax && (
            <path
              fill="none"
              vectorEffect="non-scaling-stroke"
              stroke="#d96113"
              strokeWidth="1.6"
              d={curve(overview, (p) => p.cost, costMax)}
            />
          )}
        </svg>
      );
    return { max, costMax, unit, paths, hasInput };
  }, [data, overview]);
  const marks = useMemo(
    () =>
      timeline.events.map((e) => {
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
      }),
    [timeline.events, data],
  );
  const guides = useMemo(() => {
    const bins = new Map<number, (typeof marks)[number]>();
    if (end > 0)
      for (const e of marks)
        if (e.kind !== 'edit' && e.index <= end && e.at >= data[0].at)
          bins.set(Math.round((e.index * (phone ? 48 : 1000)) / end), e);
    return [...bins.values()].map((e) => (
      <span
        key={e.index}
        className="ri-guide ri-mark"
        style={{ left: (100 * e.index) / end + '%' }}
        title={e.label}
      />
    ));
  }, [marks, data, end, phone]);
  const length = details ? data.length : marks.length;
  const rowHeight = 36,
    windowSize = 36;
  const start = Math.min(offset, Math.max(0, length - windowSize));
  const stop = Math.min(length, start + windowSize);
  const space = (n: number) =>
    n > 0 ? (
      <tr aria-hidden="true">
        <td colSpan={details && !phone ? 7 : 4} style={{ height: n * rowHeight, padding: 0, border: 0 }} />
      </tr>
    ) : null;
  useLayoutEffect(() => {
    const el = scroll.current;
    if (!el || !length || !fromPlot.current) return;
    let n = end - index;
    if (!details) {
      let a = 0,
        b = marks.length;
      while (a < b) {
        const mid = (a + b) >> 1;
        if (marks[mid].index < index) a = mid + 1;
        else b = mid;
      }
      if (marks[a]?.index !== index) return;
      n = marks.length - 1 - a;
    }
    const h = Math.max(rowHeight, el.clientHeight - 36);
    const pos = n * rowHeight;
    if (pos < el.scrollTop || pos + rowHeight > el.scrollTop + h) {
      el.scrollTop = Math.max(0, pos - (h - rowHeight) / 2);
      setOffset(Math.max(0, Math.floor(el.scrollTop / rowHeight) - 4));
    }
  }, [index, details, end, marks, length]);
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
              setOffset(0);
              fromPlot.current = true;
              select(undefined);
            }}
          >
            {t ? '整轮结算' : '逐次请求'}
          </button>
        ))}
    </div>
  );
  const levels = phone ? [4, 2, 0] : [4, 3, 2, 1, 0];
  const crossDay = point && date(data[0].at).slice(0, 10) !== date(data[end].at).slice(0, 10);
  return (
    <section aria-label="agent 轨迹" className="ri-timeline">
      {toolbar ? createPortal(controls, toolbar) : controls}
      {!point && !marks.length && <p role="status">暂无轨迹</p>}
      {point && (
        <>
          <div className="ri-line ri-sample" aria-live="polite">
            {phone && (
              <div className="ri-reading-time">
                <span>{date(point.at).slice(5, 19)}</span>
                <span>{timezone === 'Asia/Shanghai' ? '北京时间' : timezone}</span>
                <span title={point.model}>{point.model}</span>
                {byTurn && point.requests != null && <span>{point.requests} 次</span>}
              </div>
            )}
            {!phone && (
              <>
                <span>{date(point.at).slice(5, 23)}</span>
                {point.model && <span>{point.model}</span>}
                {byTurn && point.requests != null && <span>{point.requests} 次请求</span>}
              </>
            )}
            {lines.map(
              ([key, title, color]) =>
                point[key] != null && (
                  <span key={key}>
                    <i style={{ background: color }} />
                    {title}{' '}
                    {!phone && index === focus && prior?.[key] != null ? `${tokens(prior[key])} → ` : ''}
                    {tokens(point[key])}
                  </span>
                ),
            )}
            {rate(point) != null && (
              <span style={{ color: '#8047ca' }}>
                缓存率{' '}
                {!phone && index === focus && prior && rate(prior) != null
                  ? `${usagePercent(rate(prior))} → `
                  : ''}
                {usagePercent(rate(point))}
              </span>
            )}
            {point.cost != null && (
              <span style={{ color: '#d96113' }}>
                费用 {!phone && index === focus && prior?.cost != null ? `${numeric(prior.cost)} → ` : ''}
                {numeric(point.cost)}
              </span>
            )}
          </div>
          {phone && end > 0 && hasInput && (
            <div className="ri-trace-caption">
              <span>输入 Token</span>
              <span>{dense ? (byTurn ? '分段均值 · 轮次' : '分段均值 · 请求') : ''}</span>
              <span>
                <span style={{ color: '#8047ca' }}>缓存率</span>
                {costMax > 0 && (
                  <span style={{ color: '#d96113' }}> · 费用{unit ? ' (' + unit + ')' : ''}</span>
                )}
              </span>
            </div>
          )}
          {end > 0 && hasInput && (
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
                  locate(Math.max(0, Math.min(end, jump[e.key])));
                }
              }}
              {...handlers}
            >
              <div className={'ri-track' + (costMax ? ' ri-with-cost' : '')}>
                <div className="ri-axis-col input">
                  <b>输入 Token</b>
                  {levels.map((n) => (
                    <span key={n}>{phone ? axisNumber((max * n) / 4) : tokens((max * n) / 4)}</span>
                  ))}
                </div>
                <div className="ri-axis-col hit">
                  <b>缓存率</b>
                  {levels.map((n) => (
                    <span key={n}>{n * 25}%</span>
                  ))}
                </div>
                {!!costMax && (
                  <div className="ri-axis-col cost">
                    <b>{byTurn ? '每轮' : '单次'}费用</b>
                    {levels.map((n) => (
                      <span key={n}>
                        {!phone && unit === '$' ? '$' : ''}
                        {phone ? axisNumber((costMax * n) / 4) : Number(((costMax * n) / 4).toPrecision(3))}
                        {phone || unit === '$' ? '' : unit}
                      </span>
                    ))}
                  </div>
                )}
                {paths}
                {guides}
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
                <small className="ri-trace-zone">
                  {timezone === 'Asia/Shanghai' ? '北京时间' : timezone}
                </small>
              </div>
              <div className="ri-ticks">
                {phone
                  ? [0, end].map((i) => (
                      <span key={i}>{date(data[i].at).slice(crossDay ? 5 : 11, crossDay ? 16 : 19)}</span>
                    ))
                  : Array.from({ length: Math.min(5, data.length) }, (_, i) => (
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
        <>
          <div className="ri-line ri-dim">
            <button
              aria-pressed={!details}
              onClick={() => {
                fromPlot.current = true;
                setOffset(0);
                showDetails(false);
              }}
            >
              事件 · {marks.length}
            </button>
            {!!data.length && (
              <button
                aria-pressed={details}
                onClick={() => {
                  fromPlot.current = true;
                  setOffset(0);
                  showDetails(true);
                }}
              >
                {byTurn ? '结算明细' : '请求明细'} · {data.length}
              </button>
            )}
          </div>
          <div
            key={String(details) + String(byTurn)}
            className={
              'ri-scroll ri-trace-table' + (phone ? (details ? ' ri-phone-grid' : ' ri-phone-events') : '')
            }
            ref={scroll}
            onScroll={(e) => setOffset(Math.max(0, Math.floor(e.currentTarget.scrollTop / rowHeight) - 4))}
          >
            {details && data.length ? (
              <TableFrame
                label={byTurn ? '轨迹结算明细' : '轨迹请求明细'}
                tableClassName=""
                pagination={false}
                header={
                  <>
                    <th>时间</th>
                    {phone ? (
                      <>
                        <th>金额</th>
                        <th>总 Token</th>
                        <th>缓存率</th>
                      </>
                    ) : (
                      <>
                        <th>模型</th>
                        <th>总输入</th>
                        <th>缓存输入</th>
                        <th>非缓存输入</th>
                        <th>缓存率</th>
                        <th>费用</th>
                      </>
                    )}
                  </>
                }
              >
                {space(start)}
                {data
                  .slice(length - stop, length - start)
                  .reverse()
                  .map((item, i) => (
                    <tr
                      key={start + i}
                      onMouseEnter={() => link(end - start - i)}
                      onClick={() => link(end - start - i)}
                      className={index === end - start - i ? 'ri-mark-selected' : ''}
                    >
                      <td>
                        <button onClick={() => link(end - start - i)}>
                          {phone ? date(item.at).slice(11, 19) : date(item.at).slice(5, 23)}
                        </button>
                      </td>
                      {phone ? (
                        <>
                          <td title={item.unit}>{item.cost == null ? '—' : tableAmount(item.cost, true)}</td>
                          <td>
                            {item.input == null || item.output == null
                              ? '—'
                              : tokens(item.input + item.output)}
                          </td>
                          <td>{rate(item) == null ? '—' : usagePercent(rate(item))}</td>
                        </>
                      ) : (
                        <>
                          <td>{item.model ?? '—'}</td>
                          <td>{item.input == null ? '—' : tokens(item.input)}</td>
                          <td>{item.read == null ? '—' : tokens(item.read)}</td>
                          <td>{item.fresh == null ? '—' : tokens(item.fresh)}</td>
                          <td>{rate(item) == null ? '—' : usagePercent(rate(item))}</td>
                          <td>
                            {item.cost == null
                              ? '—'
                              : numeric(item.cost) + (item.unit ? ' ' + item.unit : '')}
                          </td>
                        </>
                      )}
                    </tr>
                  ))}
                {space(length - stop)}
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
                    <th>{phone ? '输入变化' : '前后总输入'}</th>
                    <th>{phone ? '缓存率变化' : '前后缓存率'}</th>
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
                {space(start)}
                {marks
                  .slice(length - stop, length - start)
                  .reverse()
                  .map((e, i) => {
                    const a = data[e.index - 1],
                      b = data[e.index];
                    return (
                      <tr
                        key={start + i}
                        onMouseEnter={() => link(e.index)}
                        onClick={() => link(e.index)}
                        className={focus === e.index ? 'ri-mark-selected' : ''}
                      >
                        <td>
                          {b ? (
                            <button onClick={() => link(e.index)} title={e.label}>
                              {e.label}
                            </button>
                          ) : (
                            e.label
                          )}
                        </td>
                        <td>{phone ? date(e.at).slice(11, 19) : time(e.at)}</td>
                        <td>
                          {a?.input != null && b?.input != null
                            ? `${tokens(a.input)}${phone ? '\n' : ' → '}${tokens(b.input)}`
                            : '—'}
                        </td>
                        <td>
                          {a && b && rate(a) != null && rate(b) != null
                            ? `${usagePercent(rate(a))}${phone ? '\n' : ' → '}${usagePercent(rate(b))}`
                            : '—'}
                        </td>
                      </tr>
                    );
                  })}
                {space(length - stop)}
              </TableFrame>
            )}
          </div>
        </>
      )}
      {timeline.limited && <small role="status">较早记录可能缺失，可缩小时间范围查看</small>}
    </section>
  );
}

import { DEFAULT_APP_FONT } from './app-font';
import type { Mermaid } from 'mermaid';
import type { PieDB } from 'mermaid/dist/diagrams/pie/pieTypes.js';
import type timelineDB from 'mermaid/dist/diagrams/timeline/timelineDb.js';
import type xyDB from 'mermaid/dist/diagrams/xychart/xychartDb.js';

export function chartTheme(dark: boolean) {
  return {
    ink: dark ? '#edf2fa' : '#19283e',
    muted: dark ? '#b5c2d4' : '#52627a',
    rule: dark ? '#394555' : '#dfe6ef',
    paper: dark ? '#1e1d1b' : '#fbfaf7',
    border: dark ? '#8196b4' : '#8196af',
    panel: dark ? '#1c293b' : '#eef5ff',
    series: dark
      ? ['#70b4ff','#ffb357','#50d2b0','#bf9aff','#ff869e','#ded66b','#6bcede','#e9a0d9']
      : ['#286dd6','#dd7916','#098575','#8651bf','#c64169','#947813','#1487ab','#b14a99'],
  };
}

export function hasChartLayout(source: string) {
  return /^(?:xychart(?:-beta)?|pie|timeline)\b/i.test(source.replace(/^\s*%%[^\n]*$/gm, '').trimStart());
}

function dataChartTheme(dark: boolean) {
  const base = chartTheme(dark);
  return {
    ...base,
    ink: dark ? '#f4f4f5' : '#191919',
    muted: dark ? '#bdbdc2' : '#59595d',
    rule: dark ? '#38383c' : '#e2e2e2',
    border: dark ? '#707074' : '#aaaab0',
    series: [dark ? '#a8cdff' : '#204f98', dark ? '#598fe5' : '#4382da', ...base.series.slice(2)],
    contrast: base.series[1],
  };
}

type Theme = ReturnType<typeof dataChartTheme>;
type Attributes = Record<string, string | number>;

function append(parent: SVGElement, tag: string, attrs: Attributes, text?: string) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  if (text !== undefined) node.textContent = text;
  parent.append(node);
  return node;
}

function chart(theme: Theme, title: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('role', 'img');
  svg.setAttribute('font-family', DEFAULT_APP_FONT);
  svg.style.backgroundColor = theme.paper;
  svg.style.fontVariantNumeric = 'tabular-nums';
  const context = document.createElement('canvas').getContext('2d')!;
  function measure(value: string, size = 14) {
    context.font = '600 ' + size + 'px ' + DEFAULT_APP_FONT;
    return Math.ceil(context.measureText(value).width);
  }
  function label(parent: SVGElement, value: string, x: number, y: number, size = 14,
    anchor = 'middle', fill = theme.ink, weight = 400, attrs: Attributes = {}) {
    return append(parent, 'text', {
      x, y, 'text-anchor': anchor, 'font-size': size, 'font-weight': weight, fill, ...attrs,
    }, value);
  }
  const header = title ? 32 : 0;
  function finish(width: number, height: number) {
    width = Math.ceil(width);
    height = Math.ceil(height);
    svg.setAttribute('width', String(width));
    svg.setAttribute('height', String(height));
    svg.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
    if (title) label(svg, title, 12, 22, 17, 'start', theme.ink, 600);
    return svg;
  }
  return { svg, measure, label, header, finish, titleWidth: measure(title, 17) + 24 };
}

// Keep endpoints, including an explicit non-round maximum, without crowding the last interval.
function ticks(min: number, max: number, count: number) {
  const range = max - min;
  const unit = 10 ** Math.floor(Math.log10(range / count));
  const step = [1, 2, 2.5, 5, 10].map(n => n * unit).find(n => n >= range / count) ?? range;
  const first = Math.ceil(min / step);
  const values = [min];
  for (let i = 0; i <= count; i++) {
    const value = Number(((first + i) * step).toPrecision(12));
    if (value > min + step * .55 && value < max - step * .55) values.push(value);
  }
  return [...values, max];
}

// Only thin ticks on numeric and time axes. Category names and bar labels
// need a one-to-one association with their marks.
const periodLabel = /^(?:[WQ]\d+|\d{1,4}(?:[-/:.]\d{1,2}){0,2}|(?:\d+[年月日周时分秒])+)$/i;

function xyChart(db: typeof xyDB, theme: Theme, available: number) {
  const { plots, xAxis, yAxis } = db.getXYChartData();
  const data = plots[0]?.data;
  const bars = plots.filter(plot => plot.type === 'bar');
  const horizontal = db.getChartConfig().chartOrientation === 'horizontal';
  // Direct labels cover one or two lines. Keep native legends for other named
  // charts, continuous scales and author-supplied point annotations.
  const compare = !bars.length && plots.length <= 2;
  if (!data?.length || data.length > 120 || yAxis.type !== 'linear' || bars.length > 1 ||
    (horizontal && (!bars.length || plots.length > 1)) ||
    (xAxis.type === 'linear' && (xAxis.min !== 1 || xAxis.max !== data.length)) ||
    plots.some(plot => (plot.title && !compare) || ('pointLabels' in plot && plot.pointLabels) ||
      plot.data.length !== data.length || plot.data.some(([,v]) => !Number.isFinite(v) || v < yAxis.min || v > yAxis.max))) return;

  const {svg, label, measure, header, titleWidth, finish} = chart(theme, db.getDiagramTitle());
  const min = bars.length ? Math.min(0, yAxis.min) : yAxis.min;
  const max = bars.length ? Math.max(0, yAxis.max) : yAxis.max;
  const high = max === min ? min + 1 : max;
  if (!Number.isFinite(high - min) || high <= min) return;
  const labels = data.map(([name]) => name);
  const values = data.map(([,v]) => String(v));
  const widest = (names: string[], size: number) => Math.max(...names.map(s => measure(s, size)));
  const categories = widest(labels, 14), digits = widest(values, 15);
  const marks = ticks(min, high, horizontal && available < 420 ? 3 : 5);
  const tickWidth = widest(marks.map(String), 13);
  const singleBar = bars.length === 1 && plots.length === 1;
  const n = labels.length;
  const height = horizontal ? n * (available < 420 ? 42 : 54) : available < 420 ? 156 : 184;
  const endings = compare ? plots.map(plot => {
    const value = plot.data[n - 1][1];
    return {value, text: plot.title ? plot.title + ' ' + value : String(value)};
  }) : [];
  const negativeSpace = horizontal && min < 0 ? digits + 12 : 0;
  const left = (horizontal ? categories + negativeSpace : tickWidth) + 22;
  const pitch = Math.max(categories, singleBar ? digits : 0) + 12;
  // Keep labels beside the last points unless they collide or squeeze the plot.
  const endWidth = endings.length ? widest(endings.map(end => end.text), 14) + 20 : 0;
  const crowded = endings.length === 2 &&
    Math.abs(endings[0].value - endings[1].value) / (high - min) * height < 22;
  const legend = compare && (crowded || endWidth > available * .27 || left + n * pitch + endWidth > available);
  const right = horizontal ? digits + 24 : legend ? 14 : Math.max(14, endWidth);
  const legendTop = header + (yAxis.title ? 30 : 4);
  const legendStart = legend ? 12 + measure(labels[n - 1], 14) + 16 : 0;
  const legendItem = endWidth + 24;
  const stack = legendStart + legendItem * endings.length > available;
  const legendHeight = legend ? (stack ? endings.length : 1) * 24 : 0;
  const top = legendTop + legendHeight + (bars.length ? 22 : 18);
  const preferred = Math.min(available, Math.max(420, Math.min(800, 184 + n * 108)));
  const sparse = compare && n > 2 && labels.every(name => periodLabel.test(name));
  const minimumSpan = horizontal ? marks.length * (tickWidth + 12) : (sparse ? 2 : n) * pitch;
  const width = Math.max(titleWidth, preferred, legend ? legendStart + legendItem : 0,
    measure(yAxis.title) + 28, measure(xAxis.title) + 28, left + right + minimumSpan);
  const bottom = top + height;
  const span = width - left - right;
  const slot = (horizontal ? height : span) / n;
  const stretch = compare && n > 1;
  const spacing = stretch ? (span - pitch) / (n - 1) : slot;
  const center = (i: number) => stretch
    ? left + pitch / 2 + i * spacing
    : (horizontal ? top : left) + (i + .5) * slot;
  const scale = (v: number) => horizontal ? left + (v - min) / (high - min) * span : bottom - (v - min) / (high - min) * height;
  const zero = scale(0);
  if (bars.length && min < 0 && !marks.includes(0)) {
    append(svg, 'line', {x1:horizontal ? zero : left, x2:horizontal ? zero : width-right,
      y1:horizontal ? top : zero, y2:horizontal ? bottom : zero, stroke:theme.border});
  }
  const foot = bottom + (min < 0 && !horizontal && singleBar ? 40 : 24);
  if (yAxis.title) label(svg, yAxis.title, 12, header + 20, 14, 'start', theme.muted, 500);
  if (xAxis.title) label(svg, xAxis.title, width / 2, foot + 25, 14, 'middle', theme.muted);
  if (legend) label(svg, labels[n - 1], 12, legendTop + 17, 14, 'start', theme.muted, 500, {class:'legend-period'});
  for (const tick of marks) {
    const pos = scale(tick);
    append(svg, 'line', { x1: horizontal ? pos : left, x2: horizontal ? pos : stretch ? center(n - 1) : width - right,
      y1: horizontal ? top : pos, y2: horizontal ? bottom : pos, stroke: tick === 0 ? theme.border : theme.rule });
    label(svg, String(tick), horizontal ? pos : left - 10, horizontal ? foot : pos + 4, 13,
      horizontal ? 'middle' : 'end', theme.muted, 400, {class:'tick'});
  }
  // Space the selected ticks by whole data intervals, anchoring both ends.
  const step = sparse ? Math.min(n - 1, Math.ceil(pitch / spacing)) : 1;
  const intervals = Math.floor((n - 1) / step);
  for (let tick = 0; tick <= intervals; tick++) {
    const i = intervals ? Math.round(tick * (n - 1) / intervals) : 0;
    label(svg, labels[i], horizontal ? left - negativeSpace - 10 : center(i), horizontal ? center(i) + 5 : foot,
      14, horizontal ? 'end' : 'middle', theme.ink, 400, {class:'category'});
  }
  // Keep contrasting hues where lines cross bars.
  const seriesColor = (i: number) => !compare && i === 1 ? theme.contrast : theme.series[i % theme.series.length];
  if (bars.length) {
    const thickness = Math.min(56, slot * .46);
    const fill = seriesColor(plots.indexOf(bars[0]));
    bars[0].data.forEach(([,v],i) => {
      const p = center(i), end = scale(v), start = Math.min(zero, end), length = Math.abs(zero - end);
      append(svg, 'rect', {class:'bar', fill, rx: Math.min(4, thickness / 5, length / 4),
        x: horizontal ? start : p - thickness / 2, y: horizontal ? p - thickness / 2 : start,
        width: horizontal ? length : thickness, height: horizontal ? thickness : length});
      if (singleBar) label(svg, String(v), horizontal ? end + (v < 0 ? -8 : 8) : p,
        horizontal ? p + 5 : end + (v < 0 ? 18 : -8), 15, horizontal ? (v < 0 ? 'end' : 'start') : 'middle',
        theme.ink, 600, { class:'value', 'paint-order':'stroke', stroke:theme.paper, 'stroke-width':3 });
    });
  }
  plots.forEach((plot, i) => {
    if (plot.type !== 'line') return;
    const color = seriesColor(i);
    const line: Attributes = {stroke:color, 'stroke-width':1.8};
    if (compare && i === 1) line['stroke-dasharray'] = '5 4';
    const group = append(svg, 'g', {class:'line-plot-' + i});
    const points = plot.data.map(([,v], index) => [center(index), scale(v)]);
    append(group, 'path', {d:'M' + points.join(' L'), fill:'none', ...line, 'stroke-linejoin':'round'});
    points.forEach(([cx, cy], index) => {
      const last = index === n - 1;
      const marker = append(group, 'circle', {cx, cy, r:last ? 3.8 : Math.min(3.2, spacing / 3), fill:last ? color : theme.paper, stroke:color, 'stroke-width':1.3});
      if (step > 1) append(marker, 'title', {}, labels[index] + ' · ' + plot.data[index][1]);
    });
    if (!compare) return;
    if (legend) {
      const x = legendStart + (stack ? 0 : i * legendItem);
      const y = legendTop + 12 + (stack ? i * 24 : 0);
      append(group, 'line', {x1:x, x2:x + 23, y1:y, y2:y, ...line});
      label(group, endings[i].text, x + 30, y + 5, 14, 'start', theme.ink, 500, {class:'legend'});
    } else {
      const [x,y] = points[n - 1];
      label(group, endings[i].text, x + 10, y + 5, 14, 'start', theme.ink, 500,
        {class:'endpoint', 'paint-order':'stroke', stroke:theme.paper, 'stroke-width':4});
    }
  });
  return finish(width, foot + (xAxis.title ? 38 : 12));
}

function pieChart(db: PieDB, theme: Theme, available: number) {
  const entries = [...db.getSections()];
  const sum = entries.reduce((total, [,value]) => total + value, 0);
  if (!entries.length || entries.length > 120 || !Number.isFinite(sum)) return;
  const {svg, label, measure, header, titleWidth, finish} = chart(theme, db.getDiagramTitle());
  const rows = entries.map(([name, value], i) => {
    const percent = value / sum * 100;
    const share = !sum ? '—' : percent > 0 && percent < .1 ? '<0.1%' :
      percent < 100 && percent > 99.9 ? '>99.9%' : Number(percent.toFixed(1)) + '%';
    return { name, value, amount: db.getShowData() ? String(value) : '', share, color: theme.series[i % theme.series.length] };
  });
  const amountWidth = db.getShowData() ? Math.max(...rows.map(r => measure(r.amount, 15))) + 22 : 0;
  const shareWidth = Math.max(44, ...rows.map(r => measure(r.share, 15)));
  const legendWidth = 26 + Math.max(66, ...rows.map(r => measure(r.name, 15))) + amountWidth + 20 + shareWidth;
  const rowHeight = rows.length <= 4 ? 40 : 32;
  const legendHeight = rows.length * rowHeight;
  const stacked = available < legendWidth + 228;
  const radius = stacked ? 76 : Math.min(104, (available - legendWidth - 74) / 2);
  const diameter = radius * 2;
  const area = stacked ? Math.max(legendWidth, diameter) : diameter + 42 + legendWidth;
  const width = Math.max(area + 32, titleWidth);
  const height = stacked ? diameter + 12 + legendHeight : Math.max(diameter, legendHeight);
  const cx = stacked ? width / 2 : (width - area) / 2 + radius;
  const cy = header + 16 + (stacked ? radius : height / 2);
  const x = stacked ? (width - legendWidth) / 2 : cx + radius + 42;
  const y = stacked ? cy + radius + 12 : cy - legendHeight / 2;
  const point = (angle: number) => [cx + Math.sin(angle) * radius, cy - Math.cos(angle) * radius].join(',');
  let angle = 0;
  // No rounding or minimum angle in the geometry. Only format the legend text.
  for (const [i, row] of rows.entries()) {
    if (row.value > 0) {
      const sweep = row.value / sum * 2 * Math.PI;
      const attrs = {class:'pieCircle', fill:row.color};
      if (row.value === sum) append(svg, 'circle', {cx, cy, r:radius, ...attrs});
      else append(svg, 'path', {...attrs, d:`M${cx},${cy} L${point(angle)} A${radius},${radius} 0 ${sweep > Math.PI ? 1 : 0} 1 ${point(angle + sweep)} Z`});
      angle += sweep;
    }
    const group = append(svg, 'g', {class:'legend'});
    const mid = y + (i + .5) * rowHeight;
    if (i) append(group, 'line', {x1:x, x2:x+legendWidth, y1:mid-rowHeight/2, y2:mid-rowHeight/2, stroke:theme.rule});
    append(group, 'rect', {x, y:mid-6.5, width:13, height:13, rx:3, fill:row.color});
    label(group, row.name, x + 24, mid + 5, 15, 'start');
    if (row.amount) label(group, row.amount, x + legendWidth - shareWidth - 20, mid + 5, 15, 'end', theme.muted);
    label(group, row.share, x + legendWidth, mid + 5, 15, 'end', theme.ink, 600);
  }
  if (!sum) append(svg, 'circle', {cx, cy, r:radius, fill:'none', stroke:theme.border});
  return finish(width, height + header + 32);
}

// Native timelines split only on spaces. Keep Mermaid's periods and events,
// but measure the lines before placing the next event or period.
function timelineChart(db: typeof timelineDB, theme: Theme, available: number) {
  const periods: {task: string; section: string; events: string[]}[] = db.getTasks();
  if (!periods.length || periods.length > 300 || !Intl.Segmenter) return;
  // Empty sections have no corresponding period. Preserve them in Mermaid's own layout.
  const sections = new Set(periods.map(period => period.section));
  if (db.getSections().some(section => !sections.has(section))) return;
  const {svg, label, measure, finish} = chart(theme, '');
  const vertical = db.getDirection() === 'TD' || db.getSections().length > 0 || available < periods.length * 176;
  const width = Math.min(available, vertical ? 560 : 268 * periods.length + 12);
  const step = (width - 12) / periods.length;
  const cardWidth = vertical ? width - 44 : step - 12;
  const words = new Intl.Segmenter('zh', {granularity:'word'});
  const chars = new Intl.Segmenter('zh', {granularity:'grapheme'});

  function wrap(text: string, limit: number, size: number) {
    return text.trim().split(/<br\s*\/?>/i).flatMap(part => {
      const length = measure(part, size);
      if (length <= limit) return [part];
      // Balance short two-line captions at a word boundary, keeping punctuation attached.
      const rows: string[] = [];
      let line = '';
      function add(token: string) {
        const halfway = !rows.length && length < limit * 1.75 && measure(line, size) > length / 2
          && !/^[\s，。！？、：；」』）,.!?]/.test(token);
        if (line && (halfway || measure(line + token, size) > limit)) {
          rows.push(line);
          line = '';
        }
        line += token;
      }
      for (const {segment} of words.segment(part)) {
        if (measure(segment, size) <= limit) add(segment);
        else for (const glyph of chars.segment(segment)) add(glyph.segment);
      }
      return [...rows, line];
    });
  }

  function lines(parent: SVGElement, rows: string[], x: number, top: number, size: number, bold = false) {
    const text = label(parent, '', x, top, size, vertical ? 'start' : 'middle', theme.ink, bold ? 600 : 400);
    rows.forEach((row, i) => append(text, 'tspan', {x, y:top + size + i * (size + 6)}, row));
    return top + rows.length * (size + 6);
  }

  const title = db.getCommonDb().getDiagramTitle();
  let top = title ? lines(svg, wrap(title, width - 30, 18), vertical ? 12 : width / 2, 8, 18, true) + 14 : 10;
  const headings = periods.map(p => wrap(p.task, cardWidth - 16, 16));
  const axisY = top + Math.max(...headings.map(rows => rows.length)) * 22 + 10;
  const axis = append(svg, 'line', {stroke:theme.border, 'stroke-width':1.5});
  let bottom = top;
  for (const [i, period] of periods.entries()) {
    const left = vertical ? 32 : 12 + step * i;
    const center = left + cardWidth / 2;
    if (period.section && period.section !== periods[i-1]?.section) {
      top = lines(svg, wrap(period.section, cardWidth, 17), left, top, 17, true) + 6;
    }
    const heading = headings[i];
    const dotX = vertical ? 16 : center;
    const dotY = vertical ? top + 10 : axisY;
    if (!i) {
      axis.setAttribute('x1', String(dotX));
      axis.setAttribute('y1', String(dotY));
    }
    axis.setAttribute('x2', String(dotX));
    axis.setAttribute('y2', String(dotY));
    append(svg, 'circle', {cx:dotX, cy:dotY, r:6, fill:theme.series[0], stroke:theme.paper, 'stroke-width':2});
    const end = lines(svg, heading, vertical ? left : center, vertical ? top : axisY - 10 - heading.length * 22, 16, true);
    let y = vertical ? end + 6 : axisY + 16;
    for (const event of period.events) {
      const rows = wrap(event, cardWidth - 28, 14);
      const group = append(svg, 'g', {class:'eventWrapper'});
      const height = rows.length * 20 + 16;
      append(group, 'rect', {x:left, y, width:cardWidth, height, rx:7, fill:theme.paper, stroke:theme.rule});
      lines(group, rows, vertical ? left + 12 : center, y + 8, 14);
      y += height + 8;
    }
    bottom = Math.max(bottom, y);
    if (vertical) top = bottom + 10;
  }
  return finish(width, bottom + 4);
}

// Use Mermaid's parser and validation inside the same serialized render queue.
// Unsupported chart options keep the native renderer, including its diagnostics.
export async function renderChart(mermaid: Mermaid, source: string, dark: boolean, width: number) {
  const diagram = await mermaid.mermaidAPI.getDiagramFromText(source);
  const theme = dataChartTheme(dark);
  const db = diagram.db;
  const timeline = diagram.type === 'timeline' && 'getTasks' in db ? db as typeof timelineDB : undefined;
  const svg = timeline ? timelineChart(timeline, theme, width)
    : diagram.type === 'pie' && 'getSections' in db ? pieChart(db as PieDB, theme, width)
    : diagram.type === 'xychart' && 'getXYChartData' in db ? xyChart(db as typeof xyDB, theme, width) : undefined;
  if (!svg) return;
  svg.setAttribute('aria-roledescription', diagram.type);
  const metadata = timeline?.getCommonDb() ?? db;
  const title = metadata.getAccTitle?.() || metadata.getDiagramTitle?.();
  const description = metadata.getAccDescription?.();
  if (title) append(svg, 'title', {}, title);
  if (description) append(svg, 'desc', {}, description);
  return new XMLSerializer().serializeToString(svg);
}

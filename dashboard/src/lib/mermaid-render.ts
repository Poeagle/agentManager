import { readTrace, type FlowTrace } from './mermaid-trace';
import { emphasizeFlowchartArrows, flowchartStyles, flowTypography, styleFlowRoles, shadeFlowchartGroups, strengthenFlowLabels, styleDiagram } from './mermaid-theme';
import { chartTheme, hasChartLayout, renderChart } from './mermaid-charts';
import { offsetDiagramLabels } from './mermaid-labels';
import type { Mermaid } from 'mermaid';
import { isDynamicModuleLoadError } from './module-load-error';

export class MermaidLoadError extends Error {}
export class MermaidSourceError extends Error {}

// Failed imports stay in the browser's module map. The standalone build from
// the same package also covers a failed lazy diagram chunk, without a reload.
let standalone: Mermaid | undefined;
let retryAfter = 0;

async function loadStandalone(manual: boolean): Promise<Mermaid> {
  // Work is serialized. Avoid another download per diagram in a long history.
  if (!manual && Date.now() < retryAfter) throw new MermaidLoadError();
  const script = document.createElement('script');
  script.src = new URL('mermaid/dist/mermaid.min.js', import.meta.url).href;
  let timeout: number | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      timeout = window.setTimeout(reject, 30000);
      script.onload = () => resolve();
      script.onerror = reject;
      document.head.append(script);
    });
    const renderer = (window as Window & { mermaid?: Mermaid }).mermaid;
    if (!renderer?.render) throw new MermaidLoadError();
    standalone = renderer;
    return renderer;
  } catch (cause) {
    retryAfter = Date.now() + 5000;
    throw new MermaidLoadError('Mermaid unavailable', { cause });
  } finally {
    clearTimeout(timeout);
    script.remove();
  }
}

let sequence=0;
let queue:Promise<unknown>=Promise.resolve();
const cache=new Map<string,{svg:string; trace?: FlowTrace}>();
const maxEdges = 300;
export function isMermaidCode(source:string,language='') {
  const name=language.toLowerCase();if(name==='mermaid')return true;if(name&&!['text','txt','plaintext'].includes(name))return false;
  return /^(?:(?:flowchart|graph)\s+(?:TD|TB|BT|LR|RL)\b|(?:xychart(?:-beta)?(?:[ \t]+(?:horizontal|vertical))?|sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|mindmap|timeline|gitGraph|journey)\s*(?:$|\n))/i.test(source.trimStart());
}

// Interrupt vertical connectors only behind labels. A text halo
// still leaves a line between characters, especially inside loop headings.
function clearVerticalLabels(diagram: SVGSVGElement) {
  const labels = [...diagram.querySelectorAll('text.messageText, text.loopText, text.sectionTitle, g.architecture-service text')]
    .map(label => label.getBoundingClientRect()).sort((a, b) => a.top - b.top);
  const lines = diagram.querySelectorAll<SVGGeometryElement>('line.actor-line, .architecture-edges path.edge');
  for (const [index, line] of lines.entries()) {
    const bounds = line.getBoundingClientRect();
    if (bounds.width || !bounds.height) continue;
    const hits = labels.filter(box => box.left - 2 < bounds.x && bounds.x < box.right + 2
      && box.top < bounds.bottom && box.bottom > bounds.top);
    if (!hits.length) continue;
    const clip = document.createElementNS('http://www.w3.org/2000/svg', 'clipPath');
    clip.id = `${diagram.id}-connector-${index}`;
    const {x, y, height} = line.getBBox();
    const scale = height / bounds.height;
    let start = bounds.top;
    for (const box of [...hits, bounds]) {
      const end = box === bounds ? bounds.bottom : box.top - 2;
      if (end - start >= 4) {
        const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        rect.setAttribute('x', String(x - 4));
        rect.setAttribute('width', '8');
        rect.setAttribute('y', String(y + (start - bounds.top) * scale));
        rect.setAttribute('height', String((end - start) * scale));
        clip.append(rect);
      }
      start = Math.max(start, box.bottom + 2);
    }
    diagram.append(clip);
    line.setAttribute('clip-path', `url(#${clip.id})`);
  }
}

// Neo reserves an icon band even on plain sequence participants. Trim
// only the outer edge of each card so its lifeline still meets the box.
function compactSequence(diagram: SVGSVGElement, box: number[]) {
  const cards = diagram.querySelectorAll<SVGRectElement>('rect.actor[data-look="neo"]');
  for (const card of cards) {
    const lines = [...card.parentElement!.querySelectorAll<SVGTextElement>(':scope > text.actor-box')];
    if (!lines.length || lines.some(text => !text.y.baseVal.numberOfItems || text.hasAttribute('transform') || text.querySelector('tspan[y]'))) continue;
    const bounds = lines.map(text => text.getBBox());
    const content = Math.max(...bounds.map(b => b.y + b.height)) - Math.min(...bounds.map(b => b.y));
    const height = card.height.baseVal.value;
    const trim = height - Math.max(36, Math.ceil(content) + 14);
    if (trim <= 0) continue;
    const top = card.classList.contains('actor-top');
    card.setAttribute('height', String(height - trim));
    if (top) card.setAttribute('y', String(card.y.baseVal.value + trim));
    for (const text of lines) text.setAttribute('y', String(text.y.baseVal.getItem(0).value + (top ? trim : -trim) / 2));
  }
  // boxMargin also controls the gap below message text. Distribute the
  // reduction on both sides of the label to keep arrowheads clear.
  for (const message of diagram.querySelectorAll<SVGTextElement>('text.messageText[y]')) {
    message.setAttribute('y', String(message.y.baseVal.getItem(0).value - 3));
  }
  clearVerticalLabels(diagram);
  const bounds = diagram.getBBox();
  if (bounds.height <= 0) return;
  box[1] = bounds.y - 10;
  box[3] = bounds.height + 20;
  diagram.setAttribute('viewBox', box.join(' '));
}

// Neo places state text at a fixed left inset, even for a short label on
// a minimum-width card. Center each row, then align the whole text block.
function centerStateLabels(diagram: SVGSVGElement) {
  for (const node of diagram.querySelectorAll('g.node.statediagram-state')) {
    const card = node.querySelector<SVGRectElement>(':scope > rect.basic')?.getBBox();
    const label = node.querySelector<SVGGElement>(':scope > g.label');
    const text = label?.querySelector('text');
    if (!card || !label || !text || label.querySelectorAll('text').length !== 1) continue;
    text.setAttribute('text-anchor', 'middle');
    const bounds = text.getBBox();
    const x = card.x + (card.width - bounds.width) / 2 - bounds.x;
    const y = card.y + (card.height - bounds.height) / 2 - bounds.y;
    label.setAttribute('transform', 'translate(' + x + ',' + y + ')');
  }
}

/** SVG percentage dimensions behave differently when embedded as an image.
 * Keep the diagram's own viewBox dimensions so a narrow flowchart cannot grow
 * to the width of a document preview. */
function intrinsicSvg(svg:string, container:HTMLElement, diagramType:string, dark:boolean) {
  const document=new DOMParser().parseFromString(svg,'image/svg+xml'),root=document.documentElement;
  const box=(root.getAttribute('viewBox')||'').trim().split(/[\s,]+/).map(Number);
  if(root.localName!=='svg'||box.length!==4||!box.every(Number.isFinite)||box[2]<=0||box[3]<=0)throw Error('图表尺寸无效');
  const diagram = root as unknown as SVGSVGElement;
  styleDiagram(diagram, diagramType, container, box, dark);
  const state = diagramType === 'stateDiagram' || diagramType === 'stateDiagram-v2';
  if (diagramType === 'sequence' || diagramType === 'flowchart-v2' || state) container.append(diagram);
  if (state) {
    centerStateLabels(diagram);
    offsetDiagramLabels(diagram, box);
  }
  if (diagramType === 'architecture') {
    container.append(diagram);
    clearVerticalLabels(diagram);
  }
  if (diagramType === 'sequence') compactSequence(diagram, box);
  if (diagramType === 'flowchart-v2') {
    offsetDiagramLabels(diagram, box);
    // When no adjacent space is free, keep the original inline caption
    // and fully mask the stroke behind its text in standalone SVGs too.
    for (const background of diagram.querySelectorAll<SVGRectElement>('g.edgeLabel rect.background')) {
      background.style.setProperty('fill', chartTheme(dark).paper, 'important');
      background.style.setProperty('fill-opacity', '1', 'important');
      background.style.setProperty('opacity', '1', 'important');
      background.setAttribute('rx', '4');
    }
    for (const marker of diagram.querySelectorAll('marker[id$="_flowchart-v2-pointEnd-margin"]')) {
      marker.setAttribute('markerWidth', '9');
      marker.setAttribute('markerHeight', '9');
      marker.setAttribute('preserveAspectRatio', 'none');
      const arrow = marker.querySelector('path');
      if (!arrow) continue;
      arrow.setAttribute('d', 'M0,0 L11.5,7 L0,14 L2,7 Z');
      // Neo supplies a larger polygon at the start of a bidirectional edge.
      // Mirror the same path, preserving the start marker's own tip offset.
      const start = diagram.getElementById(marker.id.replace(/pointEnd-margin$/, 'pointStart-margin'));
      if (start) {
        for (const attr of ['markerWidth', 'markerHeight', 'preserveAspectRatio']) start.setAttribute(attr, marker.getAttribute(attr)!);
        const mirrored = arrow.cloneNode(true) as SVGPathElement;
        mirrored.setAttribute('transform', 'translate(11.5 0) scale(-1 1)');
        start.replaceChildren(mirrored);
      }
    }
    shadeFlowchartGroups(diagram);
    for (const shadow of diagram.querySelectorAll('filter[id$="-drop-shadow"] feDropShadow')) {
      shadow.setAttribute('dx', '0');
      shadow.setAttribute('dy', '2');
      shadow.setAttribute('stdDeviation', '2');
      shadow.setAttribute('flood-opacity', '0.05');
    }
  }
  root.setAttribute('width',String(Math.ceil(box[2])));root.setAttribute('height',String(Math.ceil(box[3])));
  for(const key of ['width','height','max-width','max-height'])root.style.removeProperty(key);
  // Match the Neo sequence participant corners in both preview and SVG export.
  for(const rect of root.querySelectorAll('g.node > rect.basic.label-container, g.cluster > rect, rect.note')){
    if(Number(rect.getAttribute('rx'))>0||Number(rect.getAttribute('ry'))>0)continue;
    const radius = diagramType === 'flowchart-v2' ? '9' : '6';
    rect.setAttribute('rx',radius);
    rect.setAttribute('ry',radius);
  }
  const graph = diagramType === 'flowchart-v2' ? readTrace(diagram) : undefined;
  if (graph) styleFlowRoles(diagram, graph, dark);
  if (diagramType === 'flowchart-v2') {
    strengthenFlowLabels(diagram);
    emphasizeFlowchartArrows(diagram);
  }
  const xml = new XMLSerializer().serializeToString(root);
  return {svg:xml, trace: graph && {...graph, svg:xml}};
}
export function cleanMermaidSource(source: string): string {
  const clean = source.replace(/^\s*---\r?\n[\s\S]*?\r?\n---\s*\r?\n/,'').replace(/%%\{[\s\S]*?\}%%/g,'');
  if (!/^(?:flowchart|graph)\s+(?:TD|TB|BT|LR|RL)\b/i.test(clean.replace(/^\s*%%[^\n]*$/gm, '').trimStart())) return clean;

  // A spaced annotation after a list of targets describes the whole fan-out.
  // Keep attached node shapes and lines inside multiline labels verbatim.
  let quoted = false;
  return clean.split('\n').map(line => {
    if (!quoted && line.trimStart().startsWith('%%')) return line;
    if (quoted || line.includes('"')) {
      for (const char of line) if (char === '"') quoted = !quoted;
      return line;
    }
    const fanout = /^([ \t]*[\w-]+[ \t]*-->)([ \t]*[\w-]+(?:[ \t]*&[ \t]*[\w-]+)+)[ \t]+\(([^()|<>`;\r\n]{1,120})\)([ \t]*;?[ \t]*\r?)$/;
    return line.replace(fanout, (raw, arrow, targets, note, end) =>
      note.trim() ? `${arrow}|"${note.trim()}"|${targets}${end}` : raw);
  }).join('\n');
}

// Mermaid's XY lexer accepts Unicode categories only inside double quotes.
// Match complete lists so commas in quoted labels and broken syntax stay intact.
function quoteXYCategories(source: string): string {
  const header = source.replace(/^\s*%%[^\n]*$/gm, '').trimStart();
  if (!/^xychart(?:-beta)?\b/i.test(header)) return source;
  return source.replace(/^([ \t]*x-axis[ \t]*(?:"[^"\r\n]*"[ \t]*)?\[)((?:"[^"\r\n]*"|[^[\]"\r\n])*)\]/gim,
    (_, prefix: string, list: string) => prefix + list.replace(/"[^"]*"|[^",]+/g, token => {
      const label = token.trim();
      if (label.startsWith('"') || !/[^\u0020-\u007e]/.test(label)) return token;
      return '"' + label + '"';
    }) + ']');
}

const compactWidth = 116;
const wrapWidth = 140;

// SVG images cannot inherit the app’s webfonts. Use local multilingual
// faces, with the same stack for the layout probe and the standalone image.
const flowFont = 'Arial, PingFang SC, Microsoft YaHei, Noto Sans CJK SC, sans-serif';
// Measure short Chinese labels and identifiers
// before layout so a small width increase doesn't require a second render.
function initialWrap(source: string, chartWidth: number) {
  if (!/^\s*(?:flowchart|graph)\s/im.test(source)) return wrapWidth;
  const words = source.match(/\b[A-Za-z]\w{15,37}\b/g)?.filter(word => word.includes('_')) ?? [];
  // Measure the entire label, including punctuation and Latin words.
  // Do not join lines across a manual break or a node boundary.
  for (const [, label] of source.matchAll(/[[({]"?([^"[\](){}<>\r\n]{1,48})"?[\])}]/gu)) {
    if (/\p{Script=Han}/u.test(label)) words.push(label);
  }
  if (!words.length) return wrapWidth;
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return wrapWidth;
  const font = flowTypography(chartWidth);
  ctx.font = `${font.weight} ${font.size}px ${flowFont}`;
  let width = wrapWidth;
  for (const word of new Set(words)) {
    const size = Math.ceil(ctx.measureText(word).width);
    // A short Latin suffix can leave the last Chinese character on its own line.
    const limit = /\p{Script=Han}.* [A-Z]+$/u.test(word) ? 224 : wrapWidth + 60;
    if (size > wrapWidth && size <= limit) width = Math.max(width, size + (/\p{Script=Han}/u.test(word) ? 8 : 4));
  }
  return width;
}

async function layout(mermaid: Mermaid, source: string, dark: boolean, wrappingWidth: number, chartWidth: number) {
  const flowchart = /^\s*(?:flowchart|graph)\s/im.test(source);
  const direction = source.match(/^\s*(?:flowchart|graph)\s+(LR|RL|TD|TB|BT)\b/im)?.[1].toUpperCase();
  const grouped = /^\s*subgraph\s/im.test(source);
  const font = flowTypography(chartWidth);
  // Vertical groups need room beside the inlet for the group title.
  const horizontalGroup = grouped && (direction === 'LR' || direction === 'RL');
  const theme = chartTheme(dark);
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    maxTextSize: 40000,
    maxEdges,
    theme: dark ? 'redux-dark' : 'redux',
    look: 'neo',
    themeVariables: {
      xyChart: { plotColorPalette: theme.series.join(', ') },
      ...Object.fromEntries(theme.series.map((color,i) => ['venn' + (i+1), color])),
      vennSetTextColor: theme.ink,
      wardley: {
        backgroundColor: theme.paper, axisColor: theme.border, axisTextColor: theme.muted,
        componentFill: theme.panel, componentStroke: theme.series[0], componentLabelColor: theme.ink,
        linkStroke: theme.muted, annotationStroke: theme.border,
      },
      quadrantPointFill: theme.series[0], quadrantPointTextFill: theme.ink,
      quadrant1Fill: theme.panel, quadrant2Fill: theme.paper, quadrant3Fill: theme.panel, quadrant4Fill: theme.paper,
      quadrantInternalBorderStrokeFill: theme.border, quadrantExternalBorderStrokeFill: theme.border,
    },
    venn: {width: 520, height: 300},
    'wardley-beta': {width: 680, height: 380, axisFontSize: 14, labelFontSize: 13},
    cynefin: {width: 640, height: 400, padding: 16, boundaryAmplitude: 2, seed: 1},
    quadrantChart: {chartWidth: 400, chartHeight: 400, pointLabelFontSize: 14, pointRadius: 5},
    radar: {width: 422, height: 334, marginRight: 100, marginLeft: 45, marginTop: 44, marginBottom: 40},
    packet: {bitWidth: 21},
    ...{treemap: {nodeWidth: 68, nodeHeight: 31}},
    gantt: {fontSize: 14, sectionFontSize: 14, barHeight: 24, barGap: 6},
    journey: {width: 125, taskMargin: 30, actorColours: theme.series},
    timeline: {width: 130, padding: 30},
    sankey: {width: 610, height: 300},
    // Mermaid's sequence renderer otherwise overwrites all three sizes with the global default.
    ...(/^\s*sequenceDiagram\b/m.test(source) && { fontSize: undefined }),
    sequence: {
      width: 132, actorMargin: 26, boxMargin: 6, boxTextMargin: 9, diagramMarginX: 20,
      actorFontSize: 16, messageFontSize: 14, noteFontSize: 14,
    },
    // Depth-first cycle breaking can send a whole fan-out backwards across a subgraph.
    elk: {
      straightenEdges: true, lineHops: false, mergeEdges: false, keepEntryNodeOnTop: true,
      cycleBreakingStrategy: grouped ? 'GREEDY_MODEL_ORDER' : 'DEPTH_FIRST',
    },
    ...(flowchart && { layout: 'elk' }),
    flowchart: {
      curve: 'rounded', minNodeWidth: horizontalGroup || font.compact ? 72 : compactWidth, wrappingWidth,
      diagramPadding: font.compact ? 6 : 12,
      subGraphTitleMargin: {top: 8, bottom: 2},
    },
    themeCSS: `
      ${flowchart ? flowchartStyles(dark, font) : ''}
      rect.actor, rect.note {
        stroke: ${theme.border}; stroke-width: 1.35px;
      }
      rect.actor { fill: ${theme.panel}; }
      text.messageText, text.loopText, text.sectionTitle {
        paint-order: stroke; stroke: ${theme.paper}; stroke-width: 3px; stroke-linejoin: round;
      }`,
    htmlLabels: false,
    fontFamily: flowchart ? flowFont : 'Arial, sans-serif',
  });
  const container = document.createElement('div');
  container.style.cssText = 'position:fixed;left:-100000px;top:0;width:1400px;visibility:hidden;pointer-events:none';
  if (/^\s*gantt\b/im.test(source)) container.style.width = '820px';
  container.setAttribute('aria-hidden', 'true');
  document.body.append(container);
  try {
    const chart = hasChartLayout(source) ? await renderChart(mermaid, source, dark, chartWidth) : undefined;
    const result = chart ? { svg: chart, diagramType: 'chart' }
      : await mermaid.render(`octoally-mermaid-${++sequence}`, source, container);
    if (result.svg.length > 2 * 1024 * 1024) throw new MermaidSourceError('图表过大，请拆分后查看。');
    const rendered = intrinsicSvg(result.svg, container, result.diagramType, dark);
    // A short numeric suffix may wrap one digit onto a line of its own.
    // Retry once with space for the suffix, leaving explicit breaks intact.
    let extra = 0;
    if (direction && wrappingWidth === wrapWidth) {
      for (const row of container.querySelectorAll<SVGTSpanElement>('g.node text > tspan + tspan')) {
        const prefix = row.previousElementSibling?.textContent?.match(/\d+$/)?.[0];
        const suffix = row.textContent ?? '';
        if (prefix && /^\d{1,4}$/.test(suffix) && source.includes(prefix + suffix)) {
          extra = Math.max(extra, Math.ceil(row.getComputedTextLength()) + 4);
        }
      }
    }
    return { ...rendered, extra };
  } finally {
    container.remove();
  }
}

async function draw(mermaid: Mermaid, source: string, dark: boolean, width: number) {
  const preferred = initialWrap(source, width);
  const first = await layout(mermaid, source, dark, preferred, width);
  if (!first.extra) return first;
  const wrappingWidth = preferred + Math.min(48, first.extra);
  return layout(mermaid, source, dark, wrappingWidth, width).catch(() => first);
}

async function renderWithRecovery(source: string, dark: boolean, manual: boolean, width: number) {
  if (standalone) return draw(standalone, source, dark, width);
  try {
    const mermaid = (await import('mermaid')).default;
    return await draw(mermaid, source, dark, width);
  } catch (error) {
    if (!isDynamicModuleLoadError(error)) throw error;
    return draw(await loadStandalone(manual), source, dark, width);
  }
}

export function renderMermaid(source: string, dark: boolean, manual = false, width = 800, onTrace?: (trace: FlowTrace) => void): Promise<string> {
  if (source.length > 40000) return Promise.reject(new MermaidSourceError('图表源码超过 40 KB，请拆成较小的图表。'));
  if (/@\{[^}]*\bimg\s*:|<\s*(?:img|image)\b/i.test(source)) {
    return Promise.reject(new MermaidSourceError('图表不支持加载外部图片，请使用文字节点。'));
  }
  // Document directives must not override application security or inject CSS.
  const clean = quoteXYCategories(cleanMermaidSource(source));
  const key = JSON.stringify([clean, dark, width]);
  const result = ({svg,trace}: {svg:string; trace?: FlowTrace}) => {
    if (trace) onTrace?.(trace);
    return svg;
  };
  const saved = cache.get(key);
  if (saved) return Promise.resolve(result(saved));
  const work = queue.catch(() => {}).then(async () => {
    const again = cache.get(key);
    if (again) return again;
    const svg = await renderWithRecovery(clean, dark, manual, width);
    cache.set(key, svg);
    if (cache.size > 12) cache.delete(cache.keys().next().value!);
    return svg;
  });
  queue = work;
  return work.then(result);
}

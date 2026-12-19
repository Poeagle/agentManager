import { offsetFlowchartLabels } from './mermaid-labels';
import type { Mermaid } from 'mermaid';
import { joinFlowchartArrows } from './mermaid-joins';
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
const cache=new Map<string,string>();
export function isMermaidCode(source:string,language='') {
  const name=language.toLowerCase();if(name==='mermaid')return true;if(name&&!['text','txt','plaintext'].includes(name))return false;
  return /^(?:(?:flowchart|graph)\s+(?:TD|TB|BT|LR|RL)\b|(?:sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|erDiagram|gantt|pie|mindmap|timeline|gitGraph|journey)\s*(?:$|\n))/i.test(source.trimStart());
}

/** SVG percentage dimensions behave differently when embedded as an image.
 * Keep the diagram's own viewBox dimensions so a narrow flowchart cannot grow
 * to the width of a document preview. */
function intrinsicSvg(svg:string, container:HTMLElement, diagramType:string) {
  const document=new DOMParser().parseFromString(svg,'image/svg+xml'),root=document.documentElement;
  const box=(root.getAttribute('viewBox')||'').trim().split(/[\s,]+/).map(Number);
  if(root.localName!=='svg'||box.length!==4||!box.every(Number.isFinite)||box[2]<=0||box[3]<=0)throw Error('图表尺寸无效');
  let blocked = { count: 0, width: 0 };
  if (diagramType === 'flowchart-v2') {
    const diagram = root as unknown as SVGSVGElement;
    container.append(diagram);
    joinFlowchartArrows(diagram);
    blocked = offsetFlowchartLabels(diagram, box);
    for (const marker of diagram.querySelectorAll('marker[id$="_flowchart-v2-pointEnd-margin"]')) {
      marker.setAttribute('markerWidth', '9');
      marker.setAttribute('markerHeight', '12');
    }
    for (const shadow of diagram.querySelectorAll('filter[id$="-drop-shadow"] feDropShadow')) {
      shadow.setAttribute('dx', '0');
      shadow.setAttribute('dy', '2');
      shadow.setAttribute('stdDeviation', '2');
      shadow.setAttribute('flood-opacity', '0.1');
    }
  }
  root.setAttribute('width',String(Math.ceil(box[2])));root.setAttribute('height',String(Math.ceil(box[3])));
  for(const key of ['width','height','max-width','max-height'])root.style.removeProperty(key);
  // Match the Neo sequence participant corners in both preview and SVG export.
  for(const rect of root.querySelectorAll('g.node > rect.basic.label-container, g.cluster > rect, rect.note')){
    if(Number(rect.getAttribute('rx'))>0||Number(rect.getAttribute('ry'))>0)continue;
    rect.setAttribute('rx','6');
    rect.setAttribute('ry','6');
  }
  return {svg:new XMLSerializer().serializeToString(root),blocked};
}
export function cleanMermaidSource(source: string): string {
  return source.replace(/^\s*---\r?\n[\s\S]*?\r?\n---\s*\r?\n/,'').replace(/%%\{[\s\S]*?\}%%/g,'');
}

async function layout(mermaid: Mermaid, source: string, dark: boolean, minNodeWidth = 140) {
  const line = dark ? '#b8c2d6' : '#53596c';
  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    maxTextSize: 40000,
    maxEdges: 300,
    theme: dark ? 'redux-dark' : 'redux',
    look: 'neo',
    // Keep up to ten full-width CJK characters on one line in equal-width boxes.
    flowchart: { minNodeWidth, wrappingWidth: 140, diagramPadding: 12 },
    themeCSS: ` .flowchart-link { stroke: ${line}; } .marker.flowchart-v2 { stroke: ${line}; fill: ${line}; }`,
    htmlLabels: false,
    fontFamily: 'Arial, sans-serif',
  });
  const container = document.createElement('div');
  container.style.cssText = 'position:fixed;left:-100000px;top:0;width:1400px;visibility:hidden;pointer-events:none';
  container.setAttribute('aria-hidden', 'true');
  document.body.append(container);
  try {
    const result = await mermaid.render(`octoally-mermaid-${++sequence}`, source, container);
    if (result.svg.length > 2 * 1024 * 1024) throw new MermaidSourceError('图表过大，请拆分后查看。');
    return intrinsicSvg(result.svg, container, result.diagramType);
  } finally {
    container.remove();
  }
}

async function draw(mermaid: Mermaid, source: string, dark: boolean) {
  const normal = await layout(mermaid, source, dark);
  if (!normal.blocked.count) return normal.svg;
  // Make room for the widest unplaced label. Cap growth at one node width
  // and keep the validated compact layout if the single retry cannot help.
  const extra = Math.min(140, Math.ceil(normal.blocked.width));
  const expanded = await layout(mermaid, source, dark, 140 + extra).catch(() => normal);
  return expanded.blocked.count < normal.blocked.count ? expanded.svg : normal.svg;
}

async function renderWithRecovery(source: string, dark: boolean, manual: boolean) {
  if (standalone) return draw(standalone, source, dark);
  try {
    const mermaid = (await import('mermaid')).default;
    return await draw(mermaid, source, dark);
  } catch (error) {
    if (!isDynamicModuleLoadError(error)) throw error;
    return draw(await loadStandalone(manual), source, dark);
  }
}

export function renderMermaid(source: string, dark: boolean, manual = false): Promise<string> {
  if (source.length > 40000) return Promise.reject(new MermaidSourceError('图表源码超过 40 KB，请拆成较小的图表。'));
  if (/@\{[^}]*\bimg\s*:|<\s*(?:img|image)\b/i.test(source)) {
    return Promise.reject(new MermaidSourceError('图表不支持加载外部图片，请使用文字节点。'));
  }
  // Document directives must not override application security or inject CSS.
  const clean = cleanMermaidSource(source);
  const key = JSON.stringify([clean, dark]);
  const saved = cache.get(key);
  if (saved) return Promise.resolve(saved);
  const work = queue.catch(() => {}).then(async () => {
    const again = cache.get(key);
    if (again) return again;
    const svg = await renderWithRecovery(clean, dark, manual);
    cache.set(key, svg);
    if (cache.size > 12) cache.delete(cache.keys().next().value!);
    return svg;
  });
  queue = work;
  return work;
}

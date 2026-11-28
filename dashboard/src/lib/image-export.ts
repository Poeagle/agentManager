import { cleanMermaidSource } from './mermaid-render';

export type ImageExportFormat = 'png' | 'jpeg' | 'webp' | 'svg' | 'pdf' | 'html' | 'mmd' | 'drawio' | 'xml' | 'drawio.svg' | 'drawio.png' | 'excalidraw' | 'vsdx' | 'fodg' | 'original';
export interface ExportableImage { src: string; name: string; mimeType?: string; mermaidSource?: string }
const mime = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml' };
const extension: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/gif': 'gif', 'image/avif': 'avif', 'image/bmp': 'bmp' };
const formats = [
  {value:'png',label:'PNG'}, {value:'jpeg',label:'JPEG'}, {value:'webp',label:'WebP'},
  {value:'svg',label:'SVG（矢量）'}, {value:'pdf',label:'PDF'}, {value:'html',label:'HTML'},
  {value:'drawio',label:'draw.io（可编辑）'}, {value:'xml',label:'draw.io XML'},
  {value:'drawio.svg',label:'draw.io SVG（可编辑）'}, {value:'drawio.png',label:'draw.io PNG（可编辑）'},
  {value:'vsdx',label:'Visio（VSDX）'}, {value:'excalidraw',label:'Excalidraw（可编辑）'},
  {value:'fodg',label:'LibreOffice Draw（FODG）'}, {value:'mmd',label:'Mermaid 源码'},
  {value:'original',label:'原图'},
] as const satisfies ReadonlyArray<{ value: ImageExportFormat; label: string }>;

export function imageExportFormats(image: ExportableImage) {
  const diagram = image.mermaidSource && cleanMermaidSource(image.mermaidSource).replace(/^\s*%%[^\n]*$/gm, '').trimStart();
  const drawio = diagram && /^(?:(?:flowchart|graph|flowchart-elk|sequenceDiagram|classDiagram(?:-v2)?|stateDiagram(?:-v2)?|erDiagram|gantt|pie|mindmap|timeline|gitGraph|journey|quadrantChart|sankey-beta|block-beta|architecture-beta|xychart-beta|requirementDiagram|kanban|packet-beta|radar-beta|treemap-beta|swimlane-beta)\b)/i.test(diagram);
  const excalidraw = diagram && /^(?:flowchart|graph|swimlane-beta|sequenceDiagram|classDiagram(?:-v2)?|erDiagram|stateDiagram(?:-v2)?|gantt|quadrantChart|timeline)\b/i.test(diagram);
  return formats.filter(({value}) => {
    if (value === 'svg') return isSvgImage(image);
    if (value === 'drawio' || value === 'xml' || value.startsWith('drawio.')) return Boolean(drawio);
    if (value === 'excalidraw') return Boolean(excalidraw);
    if (value === 'mmd' || value === 'html' || value === 'vsdx' || value === 'fodg') return Boolean(diagram);
    return true;
  });
}

export function isSvgImage(image: { src: string; name: string; mimeType?: string }): boolean {
  return image.mimeType?.split(';')[0] === 'image/svg+xml' || /^data:image\/svg\+xml[;,]/i.test(image.src) || /\.svg(?:$|[?#&])/i.test(image.src) || /\.svg$/i.test(image.name);
}
export function imageExportName(name: string, format: ImageExportFormat, sourceType?: string): string {
  // eslint-disable-next-line no-control-regex -- Filenames cannot contain ASCII control characters.
  const safe = name.split(/[\\/]/).at(-1)?.replace(/[\x00-\x1f<>:"|?*]/g, '_').replace(/[. ]+$/, '') || 'image';
  const originalExtension = /\.([a-z0-9]{1,8})$/i.exec(safe)?.[1];
  if(format==='original'&&originalExtension&&!extension[sourceType?.split(';')[0]||''])return safe;
  const suffix = format === 'original' ? extension[sourceType?.split(';')[0] || ''] || originalExtension : format === 'jpeg' ? 'jpg' : format;
  if (!suffix) return safe;
  return `${safe.replace(/\.(?:png|jpe?g|webp|svg|gif|avif|bmp|ico)$/i, '')}.${suffix}`;
}

function imageDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

function loadImage(src: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    const cleanup = () => { image.onload = null; image.onerror = null; signal?.removeEventListener('abort', abort); };
    const abort = () => { cleanup(); image.src = ''; reject(new DOMException('Aborted', 'AbortError')); };
    if (signal?.aborted) { abort(); return; }
    signal?.addEventListener('abort', abort, { once: true });
    image.onload = () => { cleanup(); resolve(image); };
    image.onerror = () => { cleanup(); reject(new Error('图片无法转换，请尝试下载原图或 SVG。')); };
    image.src = src;
  });
}

/** Export original pixels/vector data, independent of the preview's zoom. */
export async function imageExportBlob(image: ExportableImage, format: ImageExportFormat, options: { signal?: AbortSignal; background?: string } = {}): Promise<Blob> {
  options.signal?.throwIfAborted();
  if (format === 'mmd' && image.mermaidSource) {
    return new Blob([image.mermaidSource], { type: 'text/plain;charset=utf-8' });
  }
  if (format === 'excalidraw' && image.mermaidSource) {
    const [{ parseMermaidToExcalidraw }, { convertToExcalidrawElements, serializeAsJSON }] = await Promise.all([
      import('@excalidraw/mermaid-to-excalidraw'),
      import('@excalidraw/excalidraw'),
    ]);
    const { elements, files } = await parseMermaidToExcalidraw(cleanMermaidSource(image.mermaidSource), { maxTextSize: 40000, maxEdges: 300 });
    options.signal?.throwIfAborted();
    if (!elements.length || elements.every(element => element.type === 'image')) throw new Error('此 Mermaid 图表暂不支持可编辑的 Excalidraw 导出。');
    const scene = convertToExcalidrawElements(elements, { regenerateIds: false });
    return new Blob([serializeAsJSON(scene, {}, files ?? {}, 'local')], { type: 'application/vnd.excalidraw+json' });
  }
  if (format === 'drawio' || format === 'xml' || format === 'drawio.svg' || format === 'drawio.png') {
    if (!image.mermaidSource) throw new Error('需要 Mermaid 源码才能导出可编辑图表。');
    const { mermaidToDrawio, embedDrawioInPng } = await import('./drawio-export');
    const xml = await mermaidToDrawio(cleanMermaidSource(image.mermaidSource), image.name, options.signal);
    if (format === 'drawio' || format === 'xml') {
      return new Blob([format === 'xml' ? '<?xml version="1.0" encoding="UTF-8"?>\n' : '', xml], {
        type: format === 'xml' ? 'application/xml' : 'application/vnd.jgraph.mxfile',
      });
    }
    if (format === 'drawio.png') return embedDrawioInPng(await imageExportBlob(image, 'png', options), xml);
    const svg = await imageExportBlob(image, 'svg', options);
    const document = new DOMParser().parseFromString(await svg.text(), 'image/svg+xml');
    if (document.documentElement.localName !== 'svg') throw new Error('图表 SVG 无效，无法添加 draw.io 数据。');
    document.documentElement.setAttribute('content', xml);
    return new Blob([new XMLSerializer().serializeToString(document)], { type: mime.svg });
  }
  if (format === 'mmd' || format === 'excalidraw') throw new Error('此图片没有可导出的 Mermaid 源码。');

  const response = await fetch(image.src, { credentials: 'same-origin', signal: options.signal });
  if (!response.ok) throw new Error('图片读取失败，无法下载。');
  const source = await response.blob();
  const vector = isSvgImage(image) || source.type.split(';')[0] === 'image/svg+xml';
  if (format === 'original') return source;
  if (format === 'svg') {
    if (!vector) throw new Error('仅矢量图片支持 SVG；普通图片请选择 PNG、JPEG、WebP 或原图。');
    return source.type === mime.svg ? source : new Blob([source], { type: mime.svg });
  }
  if (format === 'vsdx' || format === 'fodg') {
    if (!image.mermaidSource || !vector) throw new Error('此格式需要 Mermaid 图表。');
    const { exportOfficeDiagram } = await import('./office-diagram-export');
    return exportOfficeDiagram(await source.text(), format, options.signal);
  }
  if (format === 'html') {
    if (!image.mermaidSource || !vector) throw new Error('HTML 导出需要 Mermaid 图表。');
    const dataUrl = await imageDataUrl(new Blob([source], { type: mime.svg }));
    const title = document.createElement('span');
    title.textContent = image.name;
    return new Blob([`<!doctype html><html lang="zh"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title.innerHTML}</title><body style="margin:16px"><img src="${dataUrl}" alt="Mermaid" style="display:block;max-width:100%;height:auto;margin:auto"></body></html>`], { type: 'text/html;charset=utf-8' });
  }
  const url = URL.createObjectURL(source);
  try {
    const loaded = await loadImage(url, options.signal);
    const width = loaded.naturalWidth, height = loaded.naturalHeight;
    if (!width || !height || width > 16384 || height > 16384 || width * height > 32 * 1024 * 1024) throw new Error('图片尺寸过大，请下载原图或 SVG。');
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
    try {
      const context = canvas.getContext('2d');
      if (!context) throw new Error('浏览器暂不支持图片转换，请下载原图。');
      if (vector || format === 'jpeg') { context.fillStyle = options.background || '#ffffff'; context.fillRect(0, 0, width, height); }
      context.drawImage(loaded, 0, 0, width, height);
      options.signal?.throwIfAborted();
      const outputType = mime[format === 'pdf' ? 'png' : format];
      const raster = await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
        if (!blob || blob.type !== outputType) reject(new Error('浏览器不支持所选格式，请选择 PNG 或原图。'));
        else resolve(blob);
      }, outputType, .95));
      if (format !== 'pdf') return raster;
      const { PDFDocument } = await import('pdf-lib');
      const pdf = await PDFDocument.create();
      const embedded = await pdf.embedPng(await raster.arrayBuffer());
      const points = Math.min(0.75, 14400 / Math.max(width, height));
      const page = pdf.addPage([width * points, height * points]);
      page.drawImage(embedded, { x: 0, y: 0, width: width * points, height: height * points });
      options.signal?.throwIfAborted();
      return new Blob([(await pdf.save()).slice()], { type: 'application/pdf' });
    } finally { canvas.width = 0; canvas.height = 0; }
  } finally { URL.revokeObjectURL(url); }
}

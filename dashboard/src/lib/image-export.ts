import { cleanMermaidSource } from './mermaid-render';

export type ImageExportFormat = 'png' | 'jpeg' | 'webp' | 'svg' | 'pdf' | 'mmd' | 'drawio' | 'excalidraw' | 'vsdx' | 'fodg' | 'original';
export interface ExportableImage { src: string; name: string; mimeType?: string; mermaidSource?: string }
const mime = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml' };
const exportMimeTypes: Record<Exclude<ImageExportFormat, 'original'>, string> = {
  ...mime,
  pdf: 'application/pdf',
  mmd: 'text/plain',
  drawio: 'application/vnd.jgraph.mxfile',
  excalidraw: 'application/vnd.excalidraw+json',
  vsdx: 'application/vnd.ms-visio.drawing',
  fodg: 'application/vnd.oasis.opendocument.graphics-flat-xml',
};
const extension: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/gif': 'gif', 'image/avif': 'avif', 'image/bmp': 'bmp' };
const formats = [
  {value:'png',label:'PNG'}, {value:'jpeg',label:'JPEG'}, {value:'webp',label:'WebP'},
  {value:'svg',label:'SVG（矢量）'}, {value:'pdf',label:'PDF'},
  {value:'drawio',label:'draw.io（可编辑）'},
  {value:'vsdx',label:'Visio（VSDX）'}, {value:'excalidraw',label:'Excalidraw（可编辑）'},
  {value:'fodg',label:'LibreOffice Draw（FODG）'}, {value:'mmd',label:'Mermaid 源码'},
  {value:'original',label:'原图'},
] as const satisfies ReadonlyArray<{ value: ImageExportFormat; label: string }>;

export function imageExportFormats(image: ExportableImage) {
  const diagram = image.mermaidSource && cleanMermaidSource(image.mermaidSource).replace(/^\s*%%[^\n]*$/gm, '').trimStart();
  const drawio = diagram && /^(?:(?:flowchart|graph|flowchart-elk|sequenceDiagram|classDiagram(?:-v2)?|stateDiagram(?:-v2)?|erDiagram|gantt|pie|mindmap|timeline|gitGraph|journey|quadrantChart|sankey-beta|block-beta|architecture-beta|xychart(?:-beta)?|requirementDiagram|kanban|packet-beta|radar-beta|treemap-beta|swimlane-beta)\b)/i.test(diagram);
  const excalidraw = diagram && /^(?:flowchart|graph|swimlane-beta|sequenceDiagram|classDiagram(?:-v2)?|erDiagram|stateDiagram(?:-v2)?|gantt|quadrantChart|timeline)\b/i.test(diagram);
  return formats.filter(({value}) => {
    if (value === 'drawio') return !diagram || Boolean(drawio);
    if (value === 'jpeg' || value === 'webp' || value === 'original') return !diagram;
    if (value === 'excalidraw') return Boolean(excalidraw);
    if (value === 'mmd' || value === 'vsdx' || value === 'fodg') return Boolean(diagram);
    return true;
  }).map(option => {
    if (option.value === 'svg' && !isSvgImage(image)) return { ...option, label: 'SVG（嵌入位图）' };
    if (option.value === 'drawio' && !diagram) return { ...option, label: 'draw.io（整图）' };
    return option;
  });
}

export function isSvgImage(image: { src: string; name: string; mimeType?: string }): boolean {
  return image.mimeType?.split(';')[0] === 'image/svg+xml' || /^data:image\/svg\+xml[;,]/i.test(image.src) || /\.svg(?:$|[?#&])/i.test(image.src) || /\.svg$/i.test(image.name);
}

export function imageExportMimeType(image: ExportableImage, format: ImageExportFormat): string | undefined {
  if (format !== 'original') return exportMimeTypes[format];
  const declared = image.mimeType?.split(';')[0] || /^data:(image\/[^;,]+)/i.exec(image.src)?.[1];
  if (declared?.startsWith('image/')) return declared;
  if (isSvgImage(image)) return mime.svg;
  const suffix = (image.name.match(/\.([a-z0-9]+)$/i) ?? image.src.match(/\.([a-z0-9]+)(?:$|[?#&])/i))?.[1].toLowerCase();
  return Object.keys(extension).find(type => extension[type] === (suffix === 'jpeg' ? 'jpg' : suffix));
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

// A screenshot has no node data. Embed one self-contained, decoded PNG
// in either document, with its natural size and no external references.
async function embedSnapshot(raster: Blob, width: number, height: number, format: 'svg' | 'drawio', signal?: AbortSignal) {
  const uri = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    const abort = () => reader.abort();
    signal?.addEventListener('abort', abort, { once: true });
    reader.onloadend = () => {
      signal?.removeEventListener('abort', abort);
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(signal?.reason ?? reader.error ?? new Error('无法嵌入图片。'));
    };
    reader.readAsDataURL(raster);
  });
  signal?.throwIfAborted();
  const size = `width="${width}" height="${height}"`;
  if (format === 'svg') {
    return new Blob([`<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ${size} viewBox="0 0 ${width} ${height}"><image ${size} xlink:href="${uri}"/></svg>`], { type: mime.svg });
  }
  // mxGraph uses semicolons to separate style keys and restores ";base64" on load.
  const style = 'shape=image;aspect=fixed;image=' + uri.replace(';base64,', ',') + ';';
  return new Blob([`<mxfile><diagram name="Page-1"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>
    <mxCell id="2" parent="1" vertex="1" style="${style}"><mxGeometry ${size} as="geometry"/></mxCell>
    </root></mxGraphModel></diagram></mxfile>`], { type: exportMimeTypes.drawio });
}

/** Export original pixels/vector data, independent of the preview's zoom. */
export async function imageExportBlob(image: ExportableImage, format: ImageExportFormat, options: { signal?: AbortSignal; background?: string; quality?: number } = {}): Promise<Blob> {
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
  if (format === 'drawio' && image.mermaidSource) {
    const { mermaidToDrawio } = await import('./drawio-export');
    const xml = await mermaidToDrawio(cleanMermaidSource(image.mermaidSource), image.name, options.signal);
    return new Blob([xml], { type: 'application/vnd.jgraph.mxfile' });
  }
  if (format === 'mmd' || format === 'excalidraw') throw new Error('此图片没有可导出的 Mermaid 源码。');

  const response = await fetch(image.src, { credentials: 'same-origin', signal: options.signal });
  if (!response.ok) throw new Error('图片读取失败。');
  const source = await response.blob();
  const vector = isSvgImage(image) || source.type.split(';')[0] === 'image/svg+xml';
  if (format === 'original') return source;
  if (format === 'svg' && vector) {
    return source.type === mime.svg ? source : new Blob([source], { type: mime.svg });
  }
  if (format === 'vsdx' || format === 'fodg') {
    if (!image.mermaidSource || !vector) throw new Error('此格式需要 Mermaid 图表。');
    const { exportOfficeDiagram } = await import('./office-diagram-export');
    return exportOfficeDiagram(await source.text(), format, options.signal);
  }
  if ((format === 'png' || format === 'jpeg' || format === 'webp') && source.type === mime[format]) return source;
  const url = URL.createObjectURL(source);
  try {
    const loaded = await loadImage(url, options.signal);
    // Keep compact diagrams crisp in bitmap exports without enlarging the PDF page.
    const scale = vector && image.mermaidSource && loaded.naturalWidth <= 2048 && loaded.naturalHeight <= 2048 ? 2 : 1;
    const width = loaded.naturalWidth * scale, height = loaded.naturalHeight * scale;
    if (!width || !height || width > 16384 || height > 16384 || width * height > 32 * 1024 * 1024) throw new Error('图片尺寸过大，请下载原图或 SVG。');
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
    try {
      const context = canvas.getContext('2d');
      if (!context) throw new Error('浏览器暂不支持图片转换，请下载原图。');
      if (vector || format === 'jpeg') { context.fillStyle = options.background || '#ffffff'; context.fillRect(0, 0, width, height); }
      context.drawImage(loaded, 0, 0, width, height);
      options.signal?.throwIfAborted();
      const outputType = format === 'jpeg' || format === 'webp' ? mime[format] : mime.png;
      const raster = await new Promise<Blob>((resolve, reject) => canvas.toBlob(blob => {
        if (!blob || blob.type !== outputType) reject(new Error('浏览器不支持所选格式，请选择 PNG 或原图。'));
        else resolve(blob);
      }, outputType, options.quality ?? .95));
      options.signal?.throwIfAborted();
      if (format === 'svg' || format === 'drawio') return embedSnapshot(raster, width, height, format, options.signal);
      if (format !== 'pdf') return raster;
      const { PDFDocument } = await import('pdf-lib');
      const pdf = await PDFDocument.create();
      const embedded = await pdf.embedPng(await raster.arrayBuffer());
      const points = Math.min(0.75 / scale, 14400 / Math.max(width, height));
      const page = pdf.addPage([width * points, height * points]);
      page.drawImage(embedded, { x: 0, y: 0, width: width * points, height: height * points });
      options.signal?.throwIfAborted();
      return new Blob([(await pdf.save()).slice()], { type: 'application/pdf' });
    } finally { canvas.width = 0; canvas.height = 0; }
  } finally { URL.revokeObjectURL(url); }
}

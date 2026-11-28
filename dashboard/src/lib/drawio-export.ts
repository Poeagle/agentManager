import { diagramScriptInput, runDiagramExport } from './diagram-export-sandbox';

export async function mermaidToDrawio(source: string, name: string, signal?: AbortSignal): Promise<string> {
  const [{ default: viewer }, { default: elk }, { default: converter }] = await Promise.all([
    import('../vendor/drawio/viewer-static.min.js?raw'),
    import('../vendor/drawio/drawio-elk.min.js?raw'),
    import('../vendor/drawio/drawio-mermaid.min.js?raw'),
  ]);
  const model = await runDiagramExport(['window.MathJax = {};', viewer, elk, converter],
    `mxMermaidToDrawio.parseText(${diagramScriptInput(source)}, null, { version: '12' })`, 'draw.io', signal);
  signal?.throwIfAborted();
  if (typeof model !== 'string') throw new Error('此 Mermaid 图表类型暂不支持 draw.io 导出。');
  if (model.length > 4 * 1024 * 1024) throw new Error('图表数据过大，请拆分后导出。');

  const xml = new DOMParser().parseFromString(model, 'application/xml');
  if (xml.documentElement.localName !== 'mxGraphModel' || !xml.querySelector('mxCell[vertex="1"], mxCell[edge="1"]')) {
    throw new Error('此图表没有可导出的 draw.io 图形。');
  }
  for (const cell of xml.querySelectorAll('[link]')) {
    const link = cell.getAttribute('link')?.trim() ?? '';
    if (!/^(https?:\/\/|mailto:|#)/i.test(link)) cell.removeAttribute('link');
  }
  const file = document.implementation.createDocument(null, 'mxfile');
  const page = file.createElement('diagram');
  page.setAttribute('id', 'mermaid');
  page.setAttribute('name', name);
  page.append(file.importNode(xml.documentElement, true));
  file.documentElement.append(page);
  return new XMLSerializer().serializeToString(file);
}

/** Insert the draw.io text chunk before image data, leaving all pixels unchanged. */
export async function embedDrawioInPng(png: Blob, xml: string): Promise<Blob> {
  const bytes = new Uint8Array(await png.arrayBuffer());
  const header = new DataView(bytes.buffer);
  let offset = 8;
  while (offset + 12 <= bytes.length && header.getUint32(offset + 4) !== 0x49444154) {
    offset += header.getUint32(offset) + 12;
  }
  if (offset + 12 > bytes.length) throw new Error('无法在 PNG 中写入 draw.io 数据。');

  const payload = new TextEncoder().encode(`mxfile\0${encodeURIComponent(xml)}`);
  const chunk = new Uint8Array(payload.length + 12);
  const fields = new DataView(chunk.buffer);
  fields.setUint32(0, payload.length);
  fields.setUint32(4, 0x74455874); // tEXt
  chunk.set(payload, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  fields.setUint32(chunk.length - 4, crc ^ 0xffffffff);
  return new Blob([bytes.subarray(0, offset), chunk, bytes.subarray(offset)], { type: 'image/png' });
}

import viewerUrl from '../vendor/drawio/viewer-static.min.js.txt?url';
import elkUrl from '../vendor/drawio/drawio-elk.min.js.txt?url';
import converterUrl from '../vendor/drawio/drawio-mermaid.min.js.txt?url';
import { diagramScriptInput, loadDiagramScript, runDiagramExport } from './diagram-export-sandbox';

let lastExport: { source: string; name: string; xml: string } | undefined;

export async function mermaidToDrawio(source: string, name: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  if (lastExport?.source === source && lastExport.name === name) return lastExport.xml;

  const [viewer, elk, converter] = await Promise.all(
    [viewerUrl, elkUrl, converterUrl].map(url => loadDiagramScript(url, signal)),
  );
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
  const output = new XMLSerializer().serializeToString(file);
  lastExport = { source, name, xml: output };
  return output;
}

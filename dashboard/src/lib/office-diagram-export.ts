import { diagramScriptInput, runDiagramExport } from './diagram-export-sandbox';

export async function exportOfficeDiagram(svg: string, format: 'vsdx' | 'fodg', signal?: AbortSignal): Promise<Blob> {
  const shared = await Promise.all([
    import('../vendor/svgtovisio/scene-model.js?raw'), import('../vendor/svgtovisio/scene-layout.js?raw'),
    import('../vendor/svgtovisio/svg-transform.js?raw'), import('../vendor/svgtovisio/svg-style.js?raw'),
    import('../vendor/svgtovisio/svg-parser.js?raw'),
  ]);
  const office = await (format === 'vsdx' ? Promise.all([
    import('jszip/dist/jszip.min.js?raw'), import('../vendor/svgtovisio/vsdx-builder.js?raw'),
  ]) : Promise.all([import('../vendor/svgtovisio/odg-builder.js?raw')]));
  const label = format === 'vsdx' ? 'Visio' : 'LibreOffice Draw';
  const builder = format === 'vsdx' ? 'VsdxBuilder' : 'OdgBuilder';
  const result = await runDiagramExport([...shared, ...office].map(module => module.default),
    `new ${builder}(new SvgParser(${diagramScriptInput(svg)}).parse()).build()`, label, signal);
  signal?.throwIfAborted();
  if (format === 'fodg' && typeof result === 'string' && result.includes('<office:drawing>')) {
    return new Blob([result], { type: 'application/vnd.oasis.opendocument.graphics-flat-xml' });
  }
  if (format === 'vsdx' && result instanceof Blob && result.size) {
    return new Blob([result], { type: 'application/vnd.ms-visio.drawing' });
  }
  throw new Error(`${label} 返回的图表无效。`);
}

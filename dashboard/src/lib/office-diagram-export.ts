import jszipUrl from 'jszip/dist/jszip.min.js?url&no-inline';
import { diagramScriptInput, loadDiagramScript, runDiagramExport } from './diagram-export-sandbox';

export async function exportOfficeDiagram(svg: string, format: 'vsdx' | 'fodg', signal?: AbortSignal): Promise<Blob> {
  const shared = await Promise.all([
    import('../vendor/svgtovisio/scene-model.js?raw'), import('../vendor/svgtovisio/scene-layout.js?raw'),
    import('../vendor/svgtovisio/svg-transform.js?raw'), import('../vendor/svgtovisio/svg-style.js?raw'),
    import('../vendor/svgtovisio/svg-parser.js?raw'),
  ]);
  // Load the UMD bundle as text so the isolated frame can use its JSZip global.
  // Importing the package as JavaScript lets Vite prebundle it as a module.
  const office = format === 'vsdx' ? await Promise.all([
    loadDiagramScript(jszipUrl, signal),
    import('../vendor/svgtovisio/vsdx-builder.js?raw').then(module => module.default),
  ]) : [(await import('../vendor/svgtovisio/odg-builder.js?raw')).default];
  const label = format === 'vsdx' ? 'Visio' : 'LibreOffice Draw';
  const builder = format === 'vsdx' ? 'VsdxBuilder' : 'OdgBuilder';
  const result = await runDiagramExport([...shared.map(module => module.default), ...office],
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

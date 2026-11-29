import { expect, it, vi } from 'vitest';
import { mermaidToDrawio } from '../src/lib/drawio-export';
import { runDiagramExport } from '../src/lib/diagram-export-sandbox';

vi.mock('../src/lib/diagram-export-sandbox', async importOriginal => ({
  ...await importOriginal<typeof import('../src/lib/diagram-export-sandbox')>(),
  loadDiagramScript: vi.fn().mockResolvedValue(''),
  runDiagramExport: vi.fn(),
}));

it('reuses the last successful conversion and retries a failed one', async () => {
  const convert = vi.mocked(runDiagramExport);
  const first = 'flowchart TD\nA --> B';
  const second = 'flowchart TD\nB --> C';
  const model = '<mxGraphModel><root><mxCell id="2" vertex="1"/></root></mxGraphModel>';
  convert.mockResolvedValue(model);

  const output = await mermaidToDrawio(first, '图表');
  expect(await mermaidToDrawio(first, '图表')).toBe(output);
  expect(convert).toHaveBeenCalledTimes(1);

  convert.mockRejectedValueOnce(new Error('conversion failed'));
  await expect(mermaidToDrawio(second, '图表')).rejects.toThrow('conversion failed');
  expect(await mermaidToDrawio(first, '图表')).toBe(output);
  expect(convert).toHaveBeenCalledTimes(2);

  await mermaidToDrawio(second, '图表');
  const renamed = await mermaidToDrawio(second, '新图表');
  expect(renamed).toContain('name="新图表"');
  expect(convert).toHaveBeenCalledTimes(4);
});

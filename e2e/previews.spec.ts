import { expect, test } from '@playwright/test';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { deflateRawSync } from 'zlib';
import { docxFixture, odpFixture, xlsxFixture } from '../server/tests/helpers/office-fixtures';

function pdfFixture(): Buffer {
  const firstPage = 'BT /F1 24 Tf 72 200 Td (PDF preview works) Tj ET';
  const secondPage = 'BT /F1 24 Tf 72 200 Td (Page two works) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Resources << /Font << /F1 5 0 R >> >> /Contents 6 0 R >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 300] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${Buffer.byteLength(firstPage)} >>\nstream\n${firstPage}\nendstream`,
    `<< /Length ${Buffer.byteLength(secondPage)} >>\nstream\n${secondPage}\nendstream`,
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(pdf));
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n`;
  pdf += offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
  pdf += `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf);
}

test('previews diagrams, tables, images, PDF, and readable wrapped text locally', async ({ page }, testInfo) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  })).ok()).toBeTruthy();
  const root = join(process.cwd(), '.test-data', 'e2e', 'previews-local-project');
  mkdirSync(root, { recursive: true });
  const model = '<mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/><mxCell id="2" value="开始 Start" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;" vertex="1" parent="1"><mxGeometry x="40" y="40" width="140" height="60" as="geometry"/></mxCell><mxCell id="3" value="完成 Finish" style="ellipse;whiteSpace=wrap;html=1;fillColor=#d5e8d4;strokeColor=#82b366;" vertex="1" parent="1"><mxGeometry x="260" y="40" width="140" height="60" as="geometry"/></mxCell><mxCell id="4" style="edgeStyle=orthogonalEdgeStyle;endArrow=block;" edge="1" source="2" target="3" parent="1"><mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel>';
  writeFileSync(join(root, 'flow.drawio'), `<mxfile><diagram name="Flow">${model}</diagram><diagram name="Second">${deflateRawSync(Buffer.from(encodeURIComponent(model.replace('开始 Start', '第二页 Second')))).toString('base64')}</diagram></mxfile>`);
  writeFileSync(join(root, 'table.csv'), 'name,value\n"first\nsecond",42');
  writeFileSync(join(root, 'readme.md'), '# 阅读测试\n\n第一行\n第二行\n');
  writeFileSync(join(root, 'notes.txt'), '第一行\n第二行\n' + 'Long text content '.repeat(120));
  writeFileSync(join(root, 'slides.odp'), odpFixture());
  writeFileSync(join(root, 'report.docx'), docxFixture());
  writeFileSync(join(root, 'sheet.xlsx'), xlsxFixture());
  writeFileSync(join(root, 'image.svg'), '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" fill="#dae8fc"/><text x="15" y="50">Image preview</text></svg>');
  writeFileSync(join(root, 'test.pdf'), pdfFixture());
  const { project } = await (await page.request.post('/api/projects', { data: { name: 'Preview Project', path: root } })).json();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.request.put('/api/user-state/app', { data: { value: {
    projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}`,
  } } });
  await page.goto('/');
  await page.getByTitle('File Explorer', { exact: true }).click();
  const tree = page.getByLabel('文件上传区域').filter({ visible: true });

  await tree.getByRole('button', { name: 'table.csv', exact: true }).click();
  await expect(page.getByRole('cell', { name: '42', exact: true })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'first second' })).toHaveCSS('white-space', 'pre-wrap');

  await tree.getByRole('button', { name: 'readme.md', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Markdown 可视编辑区' })).toContainText('第一行');
  await tree.getByRole('button', { name: 'notes.txt', exact: true }).click();
  await expect(page.locator('.cm-lineWrapping')).toBeVisible();
  await expect(page.locator('.cm-content')).toHaveCSS('font-size', '13px');

  await tree.getByRole('button', { name: 'image.svg', exact: true }).click();
  const image = page.getByRole('img', { name: 'image.svg' });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBe(200);

  await tree.getByRole('button', { name: 'test.pdf', exact: true }).click();
  const pdfScroll = page.getByLabel('PDF 预览').locator('.overflow-auto');
  const pdfPage = page.locator('canvas[aria-label="PDF 第 1 页"]');
  await expect(pdfPage).toHaveAttribute('data-rendered', 'true');
  expect(await pdfPage.evaluate(canvas => {
    const pixels = (canvas as HTMLCanvasElement).getContext('2d')!.getImageData(0, 0, (canvas as HTMLCanvasElement).width, (canvas as HTMLCanvasElement).height).data;
    for (let index = 0; index < pixels.length; index += 4) {
      if (pixels[index + 3] > 0 && pixels[index] < 100 && pixels[index + 1] < 100 && pixels[index + 2] < 100) return true;
    }
    return false;
  })).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('pdf-preview.png') });
  await expect(page.getByText('2 页 · 连续滚动')).toBeVisible();
  await expect(page.getByRole('button', { name: '下一页' })).toHaveCount(0);
  await expect.poll(() => pdfScroll.evaluate(node => node.scrollHeight - node.clientHeight)).toBeGreaterThan(0);
  await pdfScroll.evaluate(node => { node.scrollTop = node.scrollHeight; });
  const secondPage = page.locator('canvas[aria-label="PDF 第 2 页"]');
  await expect(secondPage).toBeInViewport();
  await expect(secondPage).toHaveAttribute('data-rendered', 'true');
  await pdfScroll.evaluate(node => { node.scrollTop = 0; });
  await expect(pdfPage).toBeInViewport();
  await expect(pdfPage).toHaveAttribute('data-rendered', 'true');
  await pdfScroll.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(secondPage).toBeInViewport();
  await expect(secondPage).toHaveAttribute('data-rendered', 'true');
  await page.getByRole('button', { name: '放大 PDF' }).click();
  await expect(secondPage).toHaveAttribute('data-rendered', 'true');
  await expect(page.getByText('125%', { exact: true })).toBeVisible();
  // A canvas from the previous preview may still be visible during the switch.
  const openDocument = async (name: string) => {
    const loaded = page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname.endsWith('/files/preview') && url.searchParams.get('path')?.endsWith('/'+name) === true;
    });
    await tree.getByRole('button', {name, exact:true}).click();
    await loaded;
  };
  await openDocument('slides.odp');
  if (existsSync('/usr/lib/libreoffice/program/libsdlo.so') && existsSync('/usr/bin/bwrap')) {
    await expect(page.locator('canvas[aria-label="PDF 第 1 页"]')).toHaveAttribute('data-rendered', 'true');
  } else await expect(page.getByRole('alert')).toContainText('LibreOffice');
  await openDocument('report.docx');
  if (existsSync('/usr/lib/libreoffice/program/libswlo.so') && existsSync('/usr/bin/bwrap')) {
    await expect(page.locator('canvas[aria-label="PDF 第 1 页"]')).toHaveAttribute('data-rendered', 'true');
  } else await expect(page.getByRole('alert')).toContainText('LibreOffice');
  await tree.getByRole('button', { name: 'sheet.xlsx', exact: true }).click();
  if (existsSync('/usr/lib/libreoffice/program/libsclo.so') && existsSync('/usr/bin/bwrap')) {
    await expect(page.getByRole('cell', { name: '42', exact: true })).toBeVisible();
    // LibreOffice may prefix sheet titles with their ordinal, e.g. "Sheet 2: Costs".
    const costs = page.getByRole('option', { name: /(?:^|: )Costs$/ });
    await expect(costs).toHaveCount(1);
    await page.getByLabel('工作表', { exact: true }).selectOption({label: await costs.innerText()});
    await expect(page.getByRole('cell', { name: '10', exact: true })).toBeVisible();
  } else await expect(page.getByRole('alert')).toContainText('LibreOffice');

  const remoteRequests: string[] = [];
  page.on('request', request => { if (!request.url().startsWith('http://127.0.0.1') && !request.url().startsWith('blob:') && !request.url().startsWith('data:')) remoteRequests.push(request.url()); });
  await tree.getByRole('button', { name: 'flow.drawio', exact: true }).click();
  const frame = page.frameLocator('iframe[title="draw.io 图表预览"]');
  await expect(frame.locator('svg').first()).toBeVisible();
  await expect(frame.getByText('开始 Start', { exact: true })).toBeVisible();
  await frame.getByTitle('Next Page', { exact: true }).click();
  await expect(frame.getByText('第二页 Second', { exact: true })).toBeVisible();
  await expect(page.getByTitle('draw.io 图表预览')).toHaveAttribute('sandbox', 'allow-scripts');
  expect(remoteRequests).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('document-preview.png') });
});

import {test,expect} from '@playwright/test';
import {createRequire} from 'module';
import {docxFixture} from '../server/tests/helpers/office-fixtures';
import {existsSync,mkdirSync,mkdtempSync,readFileSync,writeFileSync} from 'fs';
import {join} from 'path';
const require=createRequire(import.meta.url),Database=require('../server/node_modules/better-sqlite3');

test('a linked PNG file can maximize and restore its preview like a Mermaid diagram', async ({page}) => {
  const root = join(process.cwd(), '.test-data/e2e');
  const directory = mkdtempSync(join(root, 'png-preview-'));
  const name = 'axial-age.png';
  const native = '019ff001-4141-7414-8414-414141414144';
  const logs = join(root, 'home/.codex/sessions');
  mkdirSync(logs, {recursive: true});
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1600;
    canvas.height = 2400;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#eef4ff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  writeFileSync(join(directory, name), Buffer.from(png, 'base64'));
  const record = (type: string, payload: unknown) => JSON.stringify({timestamp: new Date().toISOString(), type, payload});
  writeFileSync(join(logs, `rollout-${native}.jsonl`), [
    record('event_msg', {type: 'user_message', message: '查看图片文件'}),
    record('event_msg', {type: 'task_complete', last_agent_message: `[查看轴心时代图片](${name})`}),
    '',
  ].join('\n'));

  const auth = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: {username: 'e2e-admin', password: 'test-password'},
  })).ok()).toBeTruthy();
  const {project} = await (await page.request.post('/api/projects', {data: {name: '图片文件预览', path: directory}})).json();
  const {session} = await (await page.request.post('/api/sessions', {data: {project_id: project.id, project_path: directory, mode: 'terminal'}})).json();
  const db = new Database(join(root, 'agentmanager.db'));
  try {
    db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex', native, session.id);
  } finally {
    db.close();
  }

  try {
    await page.request.put('/api/settings', {data: {settings: {statusline_prompted: 'true'}}});
    await page.request.put('/api/user-state/app', {data: {value: {
      projectTabs: [{projectId: project.id, projectName: project.name}], activeTab: 'project-' + project.id,
    }}});
    await page.request.put('/api/user-state/' + encodeURIComponent('project:' + project.id), {data: {value: {
      terminalInstances: [{id: session.id, label: '图片文件预览'}], activeTerminalId: session.id, explorerInstances: [],
    }}});
    await page.addInitScript(() => Object.defineProperty(window, 'showSaveFilePicker', {value: undefined, configurable: true}));
    await page.setViewportSize({width: 1500, height: 900});
    await page.goto('/');
    await page.getByRole('link', {name: '查看轴心时代图片'}).click();
    const preview = page.getByRole('dialog', {name: '文件预览 · ' + name});
    const image = preview.getByRole('img', {name});
    const maximize = preview.getByRole('button', {name: '最大化预览窗口'});
    const restore = preview.getByRole('button', {name: '还原预览窗口'});
    await expect.poll(() => image.evaluate((node: HTMLImageElement) => node.naturalHeight)).toBe(2400);
    const normal = (await preview.boundingBox())!;
    const normalImage = (await image.boundingBox())!;
    await expect(maximize).toBeVisible();
    await maximize.click();
    await expect(restore).toBeFocused();
    await expect.poll(async () => (await preview.boundingBox())!.height).toBeGreaterThan(normal.height + 100);
    await expect.poll(async () => (await image.boundingBox())!.height).toBeGreaterThan(normalImage.height + 100);
    await page.keyboard.press('f');
    await expect(maximize).toBeFocused();
    await expect.poll(async () => (await preview.boundingBox())!.height).toBe(normal.height);

    await preview.getByRole('button', {name: '显示到侧边'}).click();
    const side = page.getByRole('complementary', {name: '文件预览 · ' + name});
    await expect(side.getByRole('img', {name})).toBeVisible();
    await side.getByRole('button', {name: '最大化预览窗口'}).click();
    await expect(restore).toBeVisible();
    await restore.click();
    await expect(side.getByRole('img', {name})).toBeVisible();
    await side.getByRole('button', {name: '居中显示'}).click();

    await page.setViewportSize({width: 390, height: 720});
    await expect(maximize).toBeInViewport({ratio: 1});
    await maximize.focus();
    await page.keyboard.press('f');
    await expect(restore).toBeInViewport({ratio: 1});
    await expect(preview.getByRole('button', {name: '关闭文件预览 · ' + name})).toBeInViewport({ratio: 1});
    const downloadEvent = page.waitForEvent('download');
    await preview.getByRole('button', {name: '下载原文件', exact: true}).click();
    const download = await downloadEvent;
    expect(readFileSync((await download.path())!)).toEqual(Buffer.from(png, 'base64'));
    await restore.focus();
    await page.keyboard.press('Escape');
    await expect(preview).toHaveCount(0);

    await page.setViewportSize({width: 1500, height: 900});
    await page.getByRole('button', {name: 'File Explorer', exact: true}).click();
    await page.getByRole('complementary', {name: '项目文件树'}).getByRole('button', {name, exact: true}).click();
    const workspaceImage = page.getByRole('region', {name: '图片预览画布'}).getByRole('img', {name});
    const workspaceMaximize = page.getByRole('button', {name: '最大化预览窗口'});
    await expect(workspaceImage).toBeVisible();
    await workspaceMaximize.click();
    const workspacePreview = page.getByRole('dialog', {name: '图片预览 · ' + name});
    await expect(workspacePreview.getByRole('button', {name: '关闭图片预览 · ' + name})).toBeVisible();
    await expect.poll(() => workspacePreview.getByRole('img', {name}).evaluate((node: HTMLImageElement) => node.naturalHeight)).toBe(2400);
    await page.keyboard.press('Escape');
    await expect(workspaceMaximize).toBeFocused();
    await expect(workspaceImage).toBeVisible();
  } finally {
    await page.request.delete('/api/sessions/' + session.id).catch(() => {});
  }
});

test('document previews fit SVG, retain images and render local HTML with assets and isolated scripts',async({page},info)=>{
 const root=join(process.cwd(),'.test-data/e2e'),directory=join(root,'preview-project'),native='019ff001-4141-7414-8414-414141414141';mkdirSync(join(directory,'assets'),{recursive:true});mkdirSync(join(directory,'presentation'),{recursive:true});const logs=join(root,'home/.codex/sessions');mkdirSync(logs,{recursive:true});
 writeFileSync(join(directory,'README.md'),'# 开发文档\n\n![三种部署图](assets/deploy.svg)\n\n[查看网页](presentation/index.html)');
 writeFileSync(join(directory,'assets/deploy.svg'),'<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="1040" viewBox="0 0 1400 1040"><rect width="1400" height="1040" fill="#eef4ff"/><text x="40" y="80" font-size="40">三种部署图</text><rect x="40" y="120" width="1320" height="780" fill="#dbeafe"/><text x="40" y="1000" font-size="32">完整图底部</text></svg>');
 const html='<!doctype html><html><head><meta charset="UTF-8"><link rel="stylesheet" href="style.css"></head><body><h1>实际网页效果</h1><button id="click">点击交互</button><p id="count">0</p><p id="module"></p><p id="data"></p><p id="sandbox"></p><script src="main.js"></script><script type="module">import {answer} from "./values.mjs";document.querySelector("#module").textContent=answer;</script><script>fetch("./info.json").then(r=>r.json()).then(d=>document.querySelector("#data").textContent=d.label);try{parent.document.body.dataset.previewEscape="yes";}catch(e){document.querySelector("#sandbox").textContent="isolated";}</script><a href="../README.md">返回文档</a></body></html>'.replace('</body>', '\n'+'<p>页面内容</p>\n'.repeat(45)+'<h2>网页定位目标</h2>\n</body>');
 const linkedLine=html.split('\n').findIndex(line=>line.includes('网页定位目标'))+1;
 writeFileSync(join(directory,'presentation/index.html'),html);
 writeFileSync(join(directory,'presentation/style.css'),'h1{color:rgb(17,34,51)}body{font-family:Arial;background:#f5f8ff}');writeFileSync(join(directory,'presentation/main.js'),'document.querySelector("#click").addEventListener("click",()=>{document.querySelector("#count").textContent=Number(document.querySelector("#count").textContent)+1;});');writeFileSync(join(directory,'presentation/values.mjs'),'export const answer="module works";');writeFileSync(join(directory,'presentation/info.json'),'{"label":"local JSON works"}');
 const record=(type:string,payload:unknown)=>JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n';writeFileSync(join(logs,`rollout-${native}.jsonl`),record('event_msg',{type:'user_message',message:'查看文档'})+record('event_msg',{type:'task_complete',last_agent_message:'[开发文档](README.md)\n\n[定位网页](presentation/index.html#L'+linkedLine+')'}));
 const auth=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();const {project}=await(await page.request.post('/api/projects',{data:{name:'文档预览验证',path:directory}})).json();const {session}=await(await page.request.post('/api/sessions',{data:{project_id:project.id,project_path:directory,mode:'terminal'}})).json();const db=new Database(join(root,'agentmanager.db'));db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,session.id);db.close();
 try{
 await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'开发预览'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});await page.goto('/');await page.getByRole('link',{name:'开发文档',exact:true}).click();const modal=page.getByRole('dialog',{name:'文件预览 · README.md'}),image=modal.getByRole('img',{name:'三种部署图'});await expect(image).toBeVisible();await expect.poll(()=>image.evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBe(1400);const size=await image.boundingBox();expect(size!.height).toBeLessThanOrEqual(page.viewportSize()!.height*.55+1);expect(size!.width/size!.height).toBeCloseTo(1400/1040,2);const src=await image.getAttribute('src');const reader=modal.locator('.explorer-markdown').locator('..');await reader.evaluate(node=>node.scrollTop=90);const top=await reader.evaluate(node=>node.scrollTop);await image.click();await expect(page.getByRole('dialog',{name:'图片预览 · 三种部署图'})).toBeVisible();await page.keyboard.press('Escape');await expect(modal).toBeVisible();expect(await reader.evaluate(node=>node.scrollTop)).toBe(top);
 await modal.getByRole('button',{name:'显示到侧边'}).click();const side=page.getByRole('complementary',{name:'文件预览 · README.md'});expect(await side.getByRole('img',{name:'三种部署图'}).getAttribute('src')).toBe(src);
 const separator=page.getByRole('separator',{name:'调整文件预览宽度'}),before=await side.boundingBox(),handle=await separator.boundingBox();await page.mouse.move(handle!.x+6,handle!.y+100);await page.mouse.down();await page.mouse.move(handle!.x-114,handle!.y+100,{steps:8});await page.mouse.up();await expect.poll(async()=>(await side.boundingBox())!.width).toBeGreaterThan(before!.width+100);expect(await side.getByRole('img',{name:'三种部署图'}).getAttribute('src')).toBe(src);const resized=Number(await separator.getAttribute('aria-valuenow'));await separator.focus();await page.keyboard.press('ArrowRight');await expect.poll(async()=>Number(await separator.getAttribute('aria-valuenow'))).toBeLessThan(resized);const remembered=Number(await separator.getAttribute('aria-valuenow'));await side.getByRole('button',{name:'居中显示'}).click();await modal.getByRole('button',{name:'显示到侧边'}).click();await expect(separator).toHaveAttribute('aria-valuenow',String(remembered));await side.getByRole('button',{name:'居中显示'}).click();expect(await image.getAttribute('src')).toBe(src);await page.screenshot({path:info.outputPath('responsive-svg-preview.png')});
 await modal.getByRole('link',{name:'查看网页'}).click();const frame=page.frameLocator('iframe[title="网页预览 · index.html"]');await expect(frame.getByRole('heading',{name:'实际网页效果'})).toBeVisible();await expect(frame.getByRole('heading',{name:'实际网页效果'})).toHaveCSS('color','rgb(17, 34, 51)');await expect(frame.locator('#module')).toHaveText('module works');await expect(frame.locator('#data')).toHaveText('local JSON works');await expect(frame.locator('#sandbox')).toHaveText('isolated');expect(await page.evaluate(()=>document.body.dataset.previewEscape)).toBeUndefined();await frame.getByRole('button',{name:'点击交互'}).click();await expect(frame.locator('#count')).toHaveText('1');await modal.getByRole('button',{name:'显示到侧边'}).click();await expect(frame.locator('#count')).toHaveText('1');await page.getByRole('complementary',{name:'文件预览 · README.md'}).getByRole('button',{name:'居中显示'}).click();await expect(frame.locator('#count')).toHaveText('1');await page.setViewportSize({width:1000,height:640});await expect(frame.locator('#count')).toHaveText('1');await page.screenshot({path:info.outputPath('html-page-preview.png')});await modal.getByRole('button',{name:'源码',exact:true}).click();await expect(modal.locator('.cm-content')).toContainText('<!doctype html>');await modal.getByRole('button',{name:'网页预览',exact:true}).click();await expect(frame.getByRole('heading',{name:'实际网页效果'})).toBeVisible();
 await page.keyboard.press('Escape');
 await page.getByRole('link',{name:'定位网页',exact:true}).click();
 await expect(page.getByRole('dialog',{name:'文件预览 · index.html'}).getByText('第 '+linkedLine+' 行')).toBeVisible();
 const target=frame.getByRole('heading',{name:'网页定位目标'});
 await expect(target).toHaveCSS('outline-style','solid');
 await expect(target).toBeInViewport();
 }finally{await page.request.delete(`/api/sessions/${session.id}`).catch(()=>{});}
});

test('Word keeps a compact toolbar, fits the split and reloads saved revisions in place', async ({page}) => {
  const root = join(process.cwd(), '.test-data/e2e');
  const directory = join(root, 'compact-word-preview');
  const native = '019ff001-4141-7414-8414-414141414143';
  const name = '19_流表写入到订阅事件及验证结果.docx';
  const path = join(directory, name);
  const logs = join(root, 'home/.codex/sessions');
  mkdirSync(directory, {recursive: true});
  mkdirSync(logs, {recursive: true});
  writeFileSync(path, 'test document');
  const record = (type: string, payload: unknown) => JSON.stringify({timestamp: new Date().toISOString(), type, payload}) + '\n';
  writeFileSync(join(logs, 'rollout-' + native + '.jsonl'),
    record('event_msg', {type: 'user_message', message: '查看 Word'}) +
    record('event_msg', {type: 'task_complete', last_agent_message: '[查看 Word 报告](' + name + ')'}));

  const {PDFDocument} = createRequire(join(process.cwd(), 'dashboard/package.json'))('pdf-lib');
  const pdf = await PDFDocument.create();
  pdf.addPage();
  pdf.addPage();
  const previewUrl = (url: URL) => url.pathname === '/api/files/preview' && url.searchParams.get('path') === path;
  await page.route(previewUrl, async route => {
    await route.fulfill({
      contentType: 'application/pdf',
      headers: {'X-Preview-Fonts': encodeURIComponent(JSON.stringify({
        checked: false,
        substitutions: [{requested: '仿宋', replacement: 'FandolFang'}],
      }))},
      body: Buffer.from(await pdf.save()),
    });
  });

  const {needsSetup} = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: {username: 'e2e-admin', password: 'test-password'},
  })).ok()).toBeTruthy();
  const {project} = await (await page.request.post('/api/projects', {data: {name: 'Word 预览验证', path: directory}})).json();
  const {session} = await (await page.request.post('/api/sessions', {data: {project_id: project.id, project_path: directory, mode: 'terminal'}})).json();
  const db = new Database(join(root, 'agentmanager.db'));
  try {
    db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex', native, session.id);
  } finally {
    db.close();
  }

  try {
    await page.request.put('/api/settings', {data: {settings: {statusline_prompted: 'true'}}});
    await page.request.put('/api/user-state/app', {data: {value: {
      projectTabs: [{projectId: project.id, projectName: project.name}], activeTab: 'project-' + project.id,
    }}});
    await page.request.put('/api/user-state/' + encodeURIComponent('project:' + project.id), {data: {value: {
      terminalInstances: [{id: session.id, label: 'Word 预览'}], activeTerminalId: session.id, explorerInstances: [],
    }}});
    await page.addInitScript(() => Object.defineProperty(window, 'showSaveFilePicker', {value: undefined, configurable: true}));
    await page.setViewportSize({width: 1600, height: 900});
    await page.goto('/');
    await page.getByRole('link', {name: '查看 Word 报告'}).click();
    const preview = page.getByRole('dialog', {name: '文件预览 · ' + name});
    const file = preview.getByRole('button', {name, exact: true});
    const download = preview.getByRole('button', {name: '下载原文件', exact: true});
    const close = preview.getByRole('button', {name: '关闭文件预览 · ' + name});
    const dock = preview.getByRole('button', {name: '显示到侧边'});
    const fonts = preview.getByLabel('文档字体提示').locator('summary');

    await expect(download).toHaveCount(1);
    for (const width of [1600, 390, 320]) {
      await page.setViewportSize({width, height: 900});
      await expect(fonts).toBeInViewport({ratio: 1});
      const row = (await close.boundingBox())!;
      for (const control of [file, fonts, download, dock]) {
        await expect(control).toBeInViewport({ratio: 1});
        const bounds = (await control.boundingBox())!;
        expect(Math.abs(bounds.y + bounds.height / 2 - row.y - row.height / 2)).toBeLessThan(2);
      }

      await expect(preview.getByText('仿宋 → FandolFang')).toBeHidden();
      await fonts.press('Enter');
      await expect(preview.getByText('仿宋 → FandolFang')).toBeInViewport({ratio: 1});
      await fonts.press('Enter');
    }

    const downloaded = page.waitForEvent('download');
    await download.click();
    expect((await downloaded).suggestedFilename()).toBe(name);

    await page.setViewportSize({width: 1600, height: 900});
    await dock.click();
    const side = page.getByRole('complementary', {name: '文件预览 · ' + name});
    await expect(side.getByText('2 页 · 连续滚动')).toBeVisible();
    const reader = side.getByLabel('PDF 预览').locator('.overflow-auto');
    const separator = page.getByRole('separator', {name: '调整文件预览宽度'});
    const sheet = side.locator('[data-pdf-page="1"]');
    async function expectFit() {
      await expect.poll(async () => Math.abs(
        await reader.evaluate(node => node.clientWidth - 16) - (await sheet.boundingBox())!.width
      )).toBeLessThan(2);
      await expect(side.getByLabel('PDF 页面')).toHaveAttribute('data-columns', '1');
    }
    await expectFit();
    const initial = (await sheet.boundingBox())!.width;
    await side.getByLabel('放大 PDF').click();
    const grip = (await separator.boundingBox())!;
    await page.mouse.move(grip.x + 6, grip.y + 80);
    await page.mouse.down();
    await page.mouse.move(grip.x - 114, grip.y + 80, {steps: 8});
    await page.mouse.up();
    await expectFit();
    expect((await sheet.boundingBox())!.width).toBeGreaterThan(initial + 100);
    await separator.press('Home');
    await expectFit();
    expect((await sheet.boundingBox())!.width).toBeLessThan(initial);
    await separator.press('End');
    await expectFit();
    await side.getByLabel('放大 PDF').click();
    await side.getByLabel('放大 PDF').click();
    await reader.evaluate(node => { node.scrollTop = 600; });
    pdf.addPage();
    writeFileSync(path, 'next document');
    await expect(side.getByText('3 页 · 连续滚动')).toBeVisible({timeout: 6000});
    await expect(side.getByText('150%', {exact: true})).toBeVisible();
    await expect.poll(() => reader.evaluate(node => node.scrollTop)).toBeGreaterThan(500);
    await separator.press('ArrowRight');
    await expectFit();
    await expect.poll(() => reader.evaluate(node => node.scrollTop)).toBeGreaterThan(300);
    if (existsSync('/usr/lib/libreoffice/program/libswlo.so') && existsSync('/usr/bin/bwrap')) {
      await page.unroute(previewUrl);
      writeFileSync(path, docxFixture());
      await expect(side.getByText('1 页 · 连续滚动')).toBeVisible();
      await expect(side.locator('canvas[aria-label="PDF 第 1 页"]')).toHaveAttribute('data-rendered', 'true');
    }
  } finally {
    await page.request.delete('/api/sessions/' + session.id).catch(() => {});
  }
});

test('docked files and split widths belong to each conversation and refresh on return', async ({page}) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  })).ok()).toBe(true);

  const root = join(process.cwd(), '.test-data', 'e2e');
  const projectPath = join(root, 'docked-reports');
  const logs = join(root, 'home', '.codex', 'sessions');
  mkdirSync(projectPath, { recursive: true });
  mkdirSync(logs, { recursive: true });
  const { project } = await (await page.request.post('/api/projects', {
    data: { name: '并排查看报告', path: projectPath },
  })).json();

  const db = new Database(join(root, 'agentmanager.db'));
  const tabs: { id: string; label: string; customLabel: string }[] = [];
  try {
    for (const [index, text] of ['报告甲', '报告乙'].entries()) {
      const created = await page.request.post('/api/sessions', {
        data: { project_id: project.id, project_path: projectPath, mode: 'terminal' },
      });
      expect(created.ok()).toBe(true);
      const { session } = await created.json();
      const native = `019ff001-4765-7282-8282-28282828282${index}`;
      db.prepare("UPDATE sessions SET cli_type='codex', codex_session_id=? WHERE id=?").run(native, session.id);
      writeFileSync(join(projectPath, text + '.md'), '# ' + text + '初稿');
      const records = Array.from({ length: 20 }, (_, turn) => [
        { type: 'user_message', message: '问题 ' + turn },
        { type: 'task_complete', last_agent_message: turn === 19 ? '[查看' + text + '](' + text + '.md)' : '回答 ' + turn },
      ]).flat().map((payload, i) => JSON.stringify({
        timestamp: new Date(Date.UTC(2026, 10, 30, 0, i)).toISOString(), type: 'event_msg', payload,
      }));
      writeFileSync(join(logs, `rollout-${native}.jsonl`), records.join('\n') + '\n');
      tabs.push({ id: session.id, label: text, customLabel: text });
    }
  } finally {
    db.close();
  }
  expect((await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } })).ok()).toBe(true);
  expect((await page.request.put('/api/user-state/app', { data: {
    value: { projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}` },
  } })).ok()).toBe(true);
  expect((await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`, { data: {
    value: { terminalInstances: tabs, activeTerminalId: tabs[1].id, explorerInstances: [] },
  } })).ok()).toBe(true);

  try {
    await page.setViewportSize({width: 1600, height: 900});
    await page.goto('/');
    const navigation = page.locator('#project-session-branch-' + project.id).getByRole('navigation', {name: 'agent 列表'});
    const select = (name: string) => navigation.getByRole('button', {name, exact: true}).click();
    const separator = page.getByRole('separator', {name: '调整文件预览宽度'});
    const side = page.getByRole('complementary', {name: /^文件预览/});
    const widths = async () => [
      (await side.boundingBox())!.width,
      (await page.locator('.conversation-preview-main:visible').filter({has: page.getByRole('region', {name: '会话对话'})}).boundingBox())!.width,
    ];
    async function dock(name: string, key: string) {
      await page.getByRole('link', {name: '查看' + name}).click();
      await page.getByRole('button', {name: '显示到侧边'}).click();
      const heading = side.getByRole('heading', {name: name + '初稿'});
      await expect(heading).toBeVisible();
      await separator.press(key);
      await expect(heading).toHaveCSS('font-size', '18px');
      const scroll = page.locator('.session-chat-scroll:visible');
      expect(await scroll.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      return widths();
    }
    const second = await dock('报告乙', 'End');
    await select('报告甲');
    await expect(side).toHaveCount(0);
    const first = await dock('报告甲', 'Home');
    expect(first[0]).toBeLessThan(second[0]);
    writeFileSync(join(projectPath, '报告乙.md'), '# 报告乙修订');
    await select('报告乙');
    await expect(side.getByRole('heading', {name: '报告乙修订'})).toBeVisible({timeout: 6000});
    await expect.poll(widths).toEqual(second);
    await page.setViewportSize({width: 390, height: 850});
    await expect(page.getByRole('dialog', {name: '文件预览 · 报告乙.md'})).toBeVisible();
    await page.setViewportSize({width: 1600, height: 900});
    await expect(side).toBeVisible();
    await expect.poll(widths).toEqual(second);
    await side.getByRole('button', {name: /关闭文件预览/}).click();
    await select('报告甲');
    await expect(side.getByRole('heading', {name: '报告甲初稿'})).toBeVisible();
    await expect.poll(widths).toEqual(first);
    writeFileSync(join(projectPath, '报告甲.md'), '# 报告甲修订');
    await expect(side.getByRole('heading', {name: '报告甲修订'})).toBeVisible();
    writeFileSync(join(projectPath, '附录.md'), '# 附录内容');
    writeFileSync(join(projectPath, '报告甲.md'), '[打开附录](附录.md)');
    await side.getByRole('link', {name: '打开附录'}).click();
    await expect(side.getByRole('heading', {name: '附录内容'})).toBeVisible();
    await select('报告乙');
    await expect(side).toHaveCount(0);
    await select('报告甲');
    await expect(side.getByRole('heading', {name: '附录内容'})).toBeVisible({timeout: 4000});
  } finally {
    for (const tab of tabs) await page.request.delete('/api/sessions/' + tab.id);
  }
});

import { usageFork, controlFlows, diagramExamples, parallelFlows, releaseFlow, routingStress, stagedFlow, nestedCluster, workerPools } from './mermaid-examples';
import {test,expect,type Locator,type Page} from '@playwright/test';
import {mkdirSync,writeFileSync,readFileSync,rmSync} from 'fs';
import {join} from 'path';
import {createRequire} from 'node:module';

test('renders a complete HTML reply inline with CSS and SVG in an offline sandbox',async({page})=>{
 const dir=join(process.cwd(),'dashboard/.test-data/html-proof');
 mkdirSync(dir,{recursive:true});
 const fixture=join(dir,'html-harness.tsx');
 const source=`<!DOCTYPE html><html lang="zh-CN"><head><title>网页预览验证</title>
  <meta http-equiv="refresh" content="0;url=/html-preview-blocked">
  <style>@import url('/html-preview-blocked');
   @keyframes glide { to { transform: translateX(36px) } }
   .motion { animation: glide 1s linear infinite alternate; }
   body { color: rgb(0, 128, 128); }
   @media(max-width:500px) { body { color: rgb(0, 0, 128); } }
  </style></head><body onload="document.body.dataset.ran='onload'">
  <script>document.body.dataset.ran='script'</script>
  <h1>网页中的标题</h1><svg class="motion" viewBox="0 0 80 60" width="80" height="60">
   <circle cx="24" cy="24" r="18" fill="teal"/>
  </svg><img src="/html-preview-blocked" alt=""><a href="/html-preview-blocked">外部链接</a></body></html>`;
 try{
  writeFileSync(fixture,`import React from 'react';import {createRoot} from 'react-dom/client';
   import {ConversationMarkdown} from '../../src/components/ConversationMarkdown';
   import '../../src/index.css';
   createRoot(document.getElementById('root')!).render(
    <ConversationMarkdown content={${JSON.stringify(source)}} messageId="html" projectId={null} onNavigate={()=>{}}/>);`);
  const requests:string[]=[];
  await page.route('**/html-preview-blocked',route=>{
   requests.push(route.request().url());
   return route.fulfill({status:204});
  });
  await page.route('**/html-proof',route=>route.fulfill({contentType:'text/html',body:`<!doctype html>
    <script type="module">import RefreshRuntime from "/@react-refresh";RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>
    <div id="root"></div><script type="module" src="/@fs${fixture}"></script>`}));
  await page.setViewportSize({width:1100,height:750});
  await page.goto('/html-proof');
  const selector='iframe[title="网页预览 · 网页预览验证"]';
  const iframe=page.locator(selector);
  const frame=page.frameLocator(selector);
  await expect(iframe).toHaveAttribute('sandbox','');
  await expect(frame.getByRole('heading',{name:'网页中的标题'})).toHaveCSS('color','rgb(0, 128, 128)');
  const motion=frame.locator('svg.motion');
  await expect(motion).toBeVisible();
  const first=await motion.evaluate(node=>getComputedStyle(node).transform);
  await expect.poll(()=>motion.evaluate(node=>getComputedStyle(node).transform)).not.toBe(first);
  await expect(frame.locator('body')).not.toHaveAttribute('data-ran');
  await expect(frame.getByText('外部链接')).not.toHaveAttribute('href');

  await page.setViewportSize({width:390,height:720});
  await expect(frame.getByRole('heading',{name:'网页中的标题'})).toHaveCSS('color','rgb(0, 0, 128)');
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.getByText('查看 HTML 源码').click();
  await expect(page.getByLabel('代码内容')).toContainText('<!DOCTYPE html>');
  await page.reload();
  const trigger=page.getByRole('button',{name:'放大网页预览'});
  await trigger.focus();
  await trigger.press('Enter');
  const dialog=page.getByRole('dialog',{name:'网页预览 · 网页预览验证'});
  await expect(dialog.frameLocator(selector).getByRole('heading',{name:'网页中的标题'})).toBeVisible();
  const frameHeight=(await dialog.locator(selector).boundingBox())!.height;
  await dialog.getByRole('button',{name:'最大化预览窗口'}).click();
  await expect.poll(async()=>(await dialog.locator(selector).boundingBox())!.height).toBeGreaterThan(frameHeight+60);
  await page.keyboard.press('f');
  await expect.poll(async()=>(await dialog.locator(selector).boundingBox())!.height).toBe(frameHeight);
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  expect(requests).toEqual([]);
 }finally{
  rmSync(dir,{recursive:true,force:true});
 }
});

test('plays inline SVG animation in the conversation and preserves its source across reload',async({page})=>{
 const dir=join(process.cwd(),'dashboard/.test-data/svg-proof');
 mkdirSync(dir,{recursive:true});
 const smil='<svg viewBox="0 0 160 100"><title>SMIL 动画</title><rect width="160" height="100" fill="white"/><circle cx="25" cy="50" r="16" fill="red"><animate attributeName="cx" values="25;135;25" dur="2s" repeatCount="indefinite"/></circle></svg>';
 const css='<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100"><title>CSS 动画</title><style>@keyframes slide { to { transform: translateX(110px) } } circle { animation: slide 1s linear infinite alternate; }</style><rect width="160" height="100" fill="white"/><circle cx="25" cy="50" r="16" fill="blue"/></svg>';
 const fixture=join(dir,'svg-harness.tsx');
 try {
  writeFileSync(fixture,`import React from 'react';import {createRoot} from 'react-dom/client';
    import {ConversationMarkdown} from '../../src/components/ConversationMarkdown';
    import '../../src/components/SessionConversation.css';
    const samples=${JSON.stringify([smil,'```svg\n'+css+'\n```'])};
    createRoot(document.getElementById('root')!).render(samples.map((content,i)=>
      <ConversationMarkdown key={i} content={content} messageId={'svg-'+i} projectId={null} onNavigate={()=>{}}/>));`);
  await page.route('**/svg-proof',route=>route.fulfill({contentType:'text/html',body:`<!doctype html>
    <script type="module">import RefreshRuntime from "/@react-refresh";RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script>
    <div id="root"></div><script type="module" src="/@fs${fixture}"></script>`}));
  await page.setViewportSize({width:390,height:720});
  await page.goto('/svg-proof');
  for(const name of ['SMIL 动画','CSS 动画']){
   const image=page.getByRole('img',{name});
   await image.evaluate((img:HTMLImageElement)=>img.decode());
   const size=await image.evaluate((img:HTMLImageElement)=>({
    width:img.width,height:img.height,naturalWidth:img.naturalWidth,naturalHeight:img.naturalHeight,
   }));
   expect(size).toEqual({width:104,height:65,naturalWidth:160,naturalHeight:100});
   await expect(image).toBeInViewport({ratio:1});
   const first=await image.screenshot();
   await expect.poll(async()=>first.equals(await image.screenshot())).toBe(false);
  }
  await page.getByText('查看 SVG 源码').first().click();
  await expect(page.getByLabel('代码内容')).toContainText('repeatCount');
  await page.reload();
  const trigger=page.getByRole('button',{name:'预览图片 SMIL 动画'});
  await trigger.focus();
  await trigger.press('Enter');
  const enlarged=page.getByRole('dialog',{name:'图片预览 · SMIL 动画'}).getByRole('img');
  await expect(enlarged).toHaveCSS('width','160px');
  await expect(enlarged).toHaveCSS('height','100px');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
 } finally {
  rmSync(dir,{recursive:true,force:true});
 }
});

async function diagramAppearance(image: Locator, selectors = ['g.node rect', 'path.flowchart-link']) {
  return image.evaluate(async (img: HTMLImageElement, [nodeSelector, edgeSelector]) => {
    const frame = document.createElement('iframe');
    frame.hidden = true;
    const loaded = new Promise<void>(resolve => frame.addEventListener('load', () => resolve(), { once: true }));
    frame.src = img.currentSrc;
    document.body.append(frame);
    try {
      await loaded;
      const svg = frame.contentDocument!;
      const styles = (selector: string) => frame.contentWindow!.getComputedStyle(svg.querySelector(selector)!);
      const node = styles(nodeSelector);
      const edge = styles(edgeSelector);
      return {
        fill: node.fill,
        border: node.stroke,
        borderWidth: node.strokeWidth,
        shadow: node.filter,
        corners: [node.getPropertyValue('rx'), node.getPropertyValue('ry')],
        edge: edge.stroke,
        edgeWidth: edge.strokeWidth,
      };
    } finally {
      frame.remove();
    }
  }, selectors);
}

test('Mermaid renders in chat, platform replies and editable Markdown; source and zoom remain available',async({page},info)=>{
 await page.addInitScript(()=>Object.defineProperty(window,'showSaveFilePicker',{value:undefined,configurable:true}));
 const dir=join(process.cwd(),'dashboard/.test-data/mermaid-proof');mkdirSync(dir,{recursive:true});
 const sequence = '```mermaid\nsequenceDiagram\n actor A as 交易员\n participant B as QITStudio\n A->>B: 启动策略脚本\n Note over B: 读取历史行情\n B-->>A: 展示结果\n```';
 const branches = `\`\`\`mermaid
flowchart LR
 A[组合 A] -->|包含| B[上季末的一笔持仓]
 B -->|对应证券| C[债券 X]
 C -->|由其发行| D[甲融资公司]
 D -->|直接会计并表母公司| E[甲集团母公司]
 C -->|由其担保| E
\`\`\``;
 const content='# 数据流程\n\n```mermaid\nflowchart TD\n A[客户端业务对象 / DataFrame / Vector] --> B[类型校验、批处理、序列化]\n B --> C[接收数据]\n C --> D[按分区拆分本批数据]\n D --> E[查找分区位置和副本]\n E --> F[向数据副本执行写入]\n F --> G[事务日志与缓存]\n G --> H[事务提交与版本确认]\n H --> I[向客户端返回成功]\n H --> J[后台排序、合并缓存]\n J --> K[写入 Level File]\n K --> L[更新引擎元数据]\n L --> M[后台合并]\n```\n\n```js\nconst n = 42;\n```';
 writeFileSync(join(dir,'mermaid-harness.tsx'),`import React from 'react';import {createRoot} from 'react-dom/client';import {ConversationMarkdown} from '../../src/components/ConversationMarkdown';import {MarkdownDocument} from '../../src/components/MarkdownContent';import {MarkdownVisualEditor} from '../../src/components/MarkdownVisualEditor';import '../../src/index.css';import '../../src/components/SessionConversation.css';const content=${JSON.stringify(content)};window.changes=[];Object.assign(window,{createElement:React.createElement,createRoot});createRoot(document.getElementById('root')!).render(<><section id="chat" className="session-chat-message session-chat-message-final"><ConversationMarkdown content={content} messageId="proof" projectId={null} onNavigate={()=>{}}/></section><section id="branches"><ConversationMarkdown content={${JSON.stringify(branches)}} messageId="branches" projectId={null} onNavigate={()=>{}}/></section><section id="sequence"><ConversationMarkdown content={${JSON.stringify(sequence)}} messageId="sequence" projectId={null} onNavigate={()=>{}}/></section><section id="platform" className="manager-ui-host"><div className="manager-ui"><MarkdownDocument content={content}/></div></section><section id="editor"><MarkdownVisualEditor value={content} onChange={v=>window.changes.push(v)} filesApi={{}} resolveLocalPath={()=>null} onOpenFile={()=>{}}/></section></>);`);
 await page.route('**/mermaid-proof',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html data-theme="light"><head><style>body{font-family:Arial;--border:#ddd;--bg-primary:#fbfaf7;--accent:#2563eb;--text-secondary:#555}section{max-width:900px;margin:20px auto}</style></head><script type="module">import RefreshRuntime from "/@react-refresh";RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script><body><div id="root"></div><script type="module" src="/@fs'+join(dir,'mermaid-harness.tsx')+'"></script></body></html>'}));
 const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));await page.goto('/mermaid-proof');
 for(const id of ['chat','platform','editor']){const section=page.locator(`#${id}`);await expect(section.getByRole('img',{name:'Mermaid 图表'})).toBeVisible();expect(await section.getByRole('img',{name:'Mermaid 图表'}).evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBeGreaterThan(50);await expect(section.locator('pre').filter({hasText:'const n = 42;'})).toBeVisible();}
 const typography = (id: string) => page.locator('#' + id).evaluate(section =>
   ['.markdown-preview', 'h1', 'pre', 'pre code'].map(selector => {
     const style = getComputedStyle(section.querySelector(selector)!);
     return [style.fontFamily, style.fontSize, style.fontWeight, style.lineHeight, style.color, style.padding, style.margin];
   }));
 expect(await typography('platform')).toEqual(await typography('chat'));
 for (const id of ['chat', 'platform', 'editor']) {
  const image = page.locator(`#${id}`).getByRole('img', { name: 'Mermaid 图表' });
  await expect(page.locator('#' + id + ' .mermaid-diagram').first()).toHaveCSS('background-color','rgb(251, 250, 247)');
  const appearance = await diagramAppearance(image);
  expect.soft(appearance).toMatchObject({
    fill: 'rgb(52, 57, 53)',
    border: 'rgb(52, 57, 53)',
    borderWidth: '1px',
    corners: ['9px', '9px'],
    edge: 'rgb(119, 121, 117)',
    edgeWidth: '1.2px',
  });
  expect.soft(appearance.shadow).toBe('none');
 }
 const chatImage = page.locator('#chat').getByRole('img', { name: 'Mermaid 图表' });
 await expect(page.locator('#chat').getByRole('button',{name:'放大 Mermaid 图表'})).toBeVisible();
 await expect(page.locator('#chat .mermaid-diagram figcaption')).toHaveCount(0);

 const branchImage = page.locator('#branches').getByRole('img', { name: 'Mermaid 图表' });
 await expect(branchImage).toBeVisible();
 const branchLabels = await branchImage.evaluate(async (image: HTMLImageElement) => {
   const frame = document.createElement('iframe');
   frame.hidden = true;
   const loaded = new Promise<void>(resolve => frame.addEventListener('load', () => resolve(), { once: true }));
   frame.src = image.currentSrc;
   document.body.append(frame);
   try {
     await loaded;
     const svg = frame.contentDocument!.documentElement as unknown as SVGSVGElement;
     return [...svg.querySelectorAll<SVGGElement>('g.edgeLabel')].map(label => {
       const inner = label.querySelector('g.label')!;
       const edge = svg.querySelector<SVGPathElement>(`path.flowchart-link[data-id="${inner.getAttribute('data-id')}"]`)!;
       const bounds = label.getBBox();
       const { e: x, f: y } = label.transform.baseVal.consolidate()!.matrix;
       const points = Array.from({ length: 101 }, (_, i) => edge.getPointAtLength(edge.getTotalLength() * i / 100));
       const line = points.reduce((closest, point) => Math.abs(point.x - x) < Math.abs(closest.x - x) ? point : closest);
       const view = svg.viewBox.baseVal;
       return { text: label.textContent, gap: y + bounds.y - line.y, visible: y + bounds.y + bounds.height < view.y + view.height };
     });
   } finally {
     frame.remove();
   }
 });
 expect(branchLabels.map(label => label.text)).toEqual(['包含', '对应证券', '由其发行', '直接会计并表母公司', '由其担保']);
 for (const label of branchLabels) {
   expect(label.gap, label.text ?? '').toBeGreaterThanOrEqual(3);
   expect(label.visible).toBe(true);
 }
 const sequenceImage = page.locator('#sequence').getByRole('img', { name: 'Mermaid 图表' });
 await expect(sequenceImage).toBeVisible();
 const sequenceSelectors = ['rect.actor', '.messageLine0'];
 const lightSequenceSource = await sequenceImage.getAttribute('src');
 const lightSequence = await diagramAppearance(sequenceImage, sequenceSelectors);
 expect.soft(lightSequence).toMatchObject({ fill: 'rgb(238, 245, 255)', border: 'rgb(129, 150, 175)', borderWidth: '1.35px', corners: ['6px', '6px'] });
 expect.soft(lightSequence.shadow).toContain('-drop-shadow');
 const lightSource = await chatImage.getAttribute('src');
 await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
 await expect(chatImage).not.toHaveAttribute('src', lightSource!);
 expect.soft(await diagramAppearance(chatImage)).toMatchObject({
   fill: 'rgb(233, 227, 216)',
   border: 'rgb(233, 227, 216)',
   borderWidth: '1px',
   edgeWidth: '1.2px',
   corners: ['9px', '9px'],
 });
 await expect(sequenceImage).not.toHaveAttribute('src', lightSequenceSource!);
 expect.soft(await diagramAppearance(sequenceImage, sequenceSelectors)).toMatchObject({
   fill: 'rgb(28, 41, 59)', border: 'rgb(129, 150, 180)', borderWidth: '1.35px', corners: ['6px', '6px'],
 });
 const darkSource = await chatImage.getAttribute('src');
 await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
 await expect(chatImage).not.toHaveAttribute('src', darkSource!);
 // A wide flow scrolls inside the phone reading column at its natural scale.
 for (const viewport of [{width:1280,height:720}, {width:640,height:480}, {width:320,height:640}]) {
  await page.setViewportSize(viewport);
  for (const id of ['chat','platform','editor']) {
   const image = page.locator(`#${id}`).getByRole('img',{name:'Mermaid 图表'});
   const phone = viewport.width < 768;
   await expect(page.locator(`#${id} .mermaid-flow-scroll`)).toHaveCount(phone ? 1 : 0);
   const size = await image.evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    const svg = new DOMParser().parseFromString(await (await fetch(img.src)).text(),'image/svg+xml').documentElement;
    const rect = img.getBoundingClientRect();
    const area = img.closest('.mermaid-diagram-image')!.getBoundingClientRect();
    return {
      naturalWidth: img.naturalWidth, viewWidth: Number(svg.getAttribute('viewBox')!.split(/[ ,]+/)[2]),
      width: rect.width, height: rect.height, ratio: img.naturalWidth / img.naturalHeight,
      available: area.width - 38, offset: rect.left + rect.width / 2 - (area.left + area.width / 2),
      overlay: img.closest('.mermaid-trace-image')?.getBoundingClientRect().width,
    };
   });
   expect(size.naturalWidth).toBe(Math.ceil(size.viewWidth));
   expect(size.width).toBeCloseTo(phone ? size.naturalWidth : Math.min(size.naturalWidth, size.available), 0);
   if (size.available - size.width >= 22) expect(size.offset).toBeCloseTo(0, 0);
   if (size.overlay) expect(size.width).toBeCloseTo(size.overlay, 1);
   expect(size.width / size.height).toBeCloseTo(size.ratio, 2);
  }
 }
 await page.setViewportSize({width:1280,height:720});
 expect(await page.evaluate(()=>(window as any).changes)).toEqual([]);
 await page.locator('#chat').getByRole('button',{name:'查看源码'}).click();await expect(page.locator('#chat .mermaid-diagram-source')).toContainText('flowchart TD');
 await page.locator('#platform').getByRole('button',{name:'放大 Mermaid 图表'}).click();
 const preview=page.getByRole('dialog',{name:'图片预览 · Mermaid 图表'});await expect(preview).toBeVisible();
 const diagram=preview.getByRole('img');
 await expect.poll(()=>diagram.evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBeGreaterThan(0);
 const frame=await preview.boundingBox();
 const image=await diagram.boundingBox();
 const close=preview.getByRole('button',{name:'关闭图片预览 · Mermaid 图表'});
 const zoomIn=preview.getByRole('button',{name:'放大图片',exact:true});
 const zoomOut=preview.getByRole('button',{name:'缩小图片',exact:true});
 const stage=preview.getByLabel('图片预览区域');
 const overflow=()=>stage.evaluate(node=>[node.scrollWidth-node.clientWidth,node.scrollHeight-node.clientHeight]);
 await page.keyboard.press('f');
 await expect(preview).toHaveClass(/maximized/);
 await page.keyboard.press('f');
 await expect(preview).not.toHaveClass(/maximized/);
 await page.keyboard.press('=');
 expect((await diagram.boundingBox())!.height).toBeGreaterThan(image!.height);
 await page.keyboard.press('-');
 await expect.poll(()=>preview.boundingBox()).toEqual(frame);
 await page.keyboard.press('Shift+=');
 expect((await diagram.boundingBox())!.height).toBeGreaterThan(image!.height);
 await page.keyboard.press('0');
 await expect.poll(()=>preview.boundingBox()).toEqual(frame);
 await zoomIn.click();
 expect((await preview.boundingBox())!.height).toBeGreaterThan(frame!.height);
 expect((await diagram.boundingBox())!.height).toBeGreaterThan(image!.height);
 await expect.poll(overflow).toEqual([0,0]);
 await zoomOut.click();
 await expect.poll(()=>preview.boundingBox()).toEqual(frame);
 await preview.press('f');
 await expect(preview).toHaveClass(/maximized/);
 const expanded=await preview.boundingBox();
 expect((await diagram.boundingBox())!.width).toBeGreaterThan(image!.width);
 expect(expanded!.height).toBeGreaterThan(frame!.height);
 await expect.poll(async()=>(await diagram.boundingBox())!.height).toBeGreaterThan(image!.height);

 const scale=preview.getByLabel('图片缩放比例');
 await preview.getByRole('button',{name:'放大图片',exact:true}).click();
 const manualScale=await scale.textContent();
 expect((await diagram.boundingBox())!.height).toBeGreaterThan(expanded!.height);
 await preview.press('f');
 await expect(scale).toHaveText(manualScale!);
 await preview.getByRole('button',{name:'适应窗口'}).click();
 await expect.poll(()=>preview.boundingBox()).toEqual(frame);
 await preview.press('f');

 const desktop=page.viewportSize()!;
 await page.setViewportSize({width:390,height:260});
 await expect(close).toBeInViewport({ratio:1});
 await expect.poll(overflow).toEqual([0,0]);
 const picker=preview.getByRole('combobox',{name:'图片下载格式'});
 const options=preview.getByRole('listbox');
 await expect(picker).toHaveCount(0);
 await expect(preview.getByRole('button',{name:'下载图片'})).toBeVisible();
 // Only the desktop toolbar offers a format picker. Keep the viewport short.
 await page.setViewportSize({width:900,height:260});
 await picker.click();
 await expect(options).toBeVisible();
 await picker.press('f');
 await expect(preview).toHaveClass(/maximized/);
 const buttonBounds=await picker.boundingBox(), menuBounds=await options.boundingBox();
 expect(menuBounds!.y+menuBounds!.height).toBeLessThanOrEqual(buttonBounds!.y);
 await expect(options).toBeInViewport({ratio:1});
 expect(await options.evaluate(menu=>menu.scrollHeight>menu.clientHeight)).toBe(true);
 await expect(options.getByRole('option')).toHaveText([
  'PNG','SVG（矢量）','PDF','draw.io（可编辑）','Visio（VSDX）','Excalidraw（可编辑）','LibreOffice Draw（FODG）','Mermaid 源码',
 ]);
 await picker.press('End');
 await picker.press('Enter');
 await expect(picker).toHaveText('Mermaid 源码');
 await picker.press('ArrowDown');
 await expect(options).toBeVisible();
 await picker.press('Escape');
 await expect(options).toBeHidden();
 await expect(preview).toBeVisible();
 await expect(picker).toBeFocused();
 await picker.click();
 await preview.getByRole('button',{name:'适应窗口'}).click({timeout:3000});
 await expect(options).toBeHidden();
 await preview.press('f');
 await page.setViewportSize(desktop);
 await expect.poll(()=>diagram.boundingBox()).toEqual(image);

 const dimensions=await preview.getByRole('img').evaluate((img:HTMLImageElement)=>({width:img.naturalWidth,height:img.naturalHeight}));
 await preview.getByRole('button',{name:'放大图片',exact:true}).click();
 const downloadFormat=async(label:string,extension:string)=>{
  await picker.click();
  await options.getByRole('option',{name:label,exact:true}).click();
  const downloaded=page.waitForEvent('download',{timeout:15000});
  await preview.getByRole('button',{name:'下载图片',exact:true}).click();
  const download=await downloaded.catch(async error=>{
   const alert=preview.getByRole('alert');
   throw await alert.isVisible()?new Error(await alert.innerText()):error;
  });
  expect(download.suggestedFilename()).toBe(`Mermaid 图表.${extension}`);
  return readFileSync((await download.path())!);
 };
 const png=await downloadFormat('PNG','png');
 expect([...png.subarray(0,8)]).toEqual([137,80,78,71,13,10,26,10]);
 const decoded=await page.evaluate(async base64=>{
  const image=await createImageBitmap(await(await fetch(`data:image/png;base64,${base64}`)).blob());
  return {width:image.width,height:image.height};
 },png.toString('base64'));
 expect(decoded).toEqual({width:dimensions.width*2,height:dimensions.height*2});
 const svg=(await downloadFormat('SVG（矢量）','svg')).toString();
 expect(svg).toContain('<svg');
 expect(svg).toContain('viewBox=');
 expect(svg).toMatch(/<rect[^>]* rx="9"[^>]* ry="9"/);
 const pdf=await downloadFormat('PDF','pdf');
 expect(pdf.subarray(0,5).toString()).toBe('%PDF-');
 expect((await downloadFormat('Mermaid 源码','mmd')).toString()).toContain('flowchart TD');
 const flowchart=(await downloadFormat('draw.io（可编辑）','drawio')).toString();
 expect(flowchart).toContain('客户端业务对象');
 expect(flowchart).toMatch(/<mxCell[^>]* edge="1"/);
 await preview.press('Escape');
 await expect(preview).toBeHidden();

 await page.locator('#sequence').getByRole('button',{name:'放大 Mermaid 图表'}).click();
 const drawio=(await downloadFormat('draw.io（可编辑）','drawio')).toString();
 const cells=await page.evaluate(xml=>{
  const document=new DOMParser().parseFromString(xml,'application/xml');
  return {
   page:document.querySelector('mxfile > diagram')?.getAttribute('name'),
   vertices:document.querySelectorAll('mxCell[vertex="1"]').length,
   edges:document.querySelectorAll('mxCell[edge="1"]').length,
  };
 },drawio);
 expect(cells.page).toBe('Mermaid 图表');
 expect(cells.vertices).toBeGreaterThan(2);
 expect(cells.edges).toBeGreaterThanOrEqual(2);
 expect(drawio).toContain('交易员');
 expect(drawio).toContain('读取历史行情');
 expect((await downloadFormat('draw.io（可编辑）','drawio')).toString()).toBe(drawio);
 const visio=await downloadFormat('Visio（VSDX）','vsdx');
 const {unzipSync,strFromU8}=createRequire(import.meta.url)('../dashboard/node_modules/fflate');
 const visioFiles=unzipSync(visio);
 expect(strFromU8(visioFiles['visio/pages/page1.xml'])).toMatch(/<Shape\b[\s\S]*交易员/);
 const fodg=await downloadFormat('LibreOffice Draw（FODG）','fodg');
 expect(fodg.toString()).toMatch(/<draw:page\b[\s\S]*读取历史行情/);
 writeFileSync(info.outputPath('sequence.vsdx'),visio);
 writeFileSync(info.outputPath('sequence.fodg'),fodg);
 const scene=JSON.parse((await downloadFormat('Excalidraw（可编辑）','excalidraw')).toString());
 expect(scene.type).toBe('excalidraw');
 expect(scene.elements.some((element:{type:string})=>element.type==='arrow')).toBe(true);
 expect(scene.elements.some((element:{type:string;text?:string})=>element.type==='text' && element.text?.includes('交易员'))).toBe(true);
 await preview.press('Escape');
 await expect(preview).toBeHidden();
 // Reopen the downloaded PNG through the same preview, without Mermaid source.
 await page.evaluate(async base64=>{
  const previewModule='/src/components/ConversationImagePreview.tsx';
  const {ImagePreview}=await import(previewModule);
  const {createElement,createRoot}=window as unknown as {createElement: (component: unknown, props: unknown) => unknown; createRoot: (node: HTMLElement) => {render(node:unknown):void; unmount():void}};
  const root=createRoot(document.body.appendChild(document.createElement('div')));
  root.render(createElement(ImagePreview,{image:{name:'Mermaid 图表',src:'data:image/png;base64,'+base64},onClose:()=>root.unmount()}));
 },png.toString('base64'));
 await expect(preview).toBeVisible();
 await picker.click();
 await expect(options.getByRole('option',{name:'SVG（嵌入位图）'})).toBeVisible();
 await expect(options.getByRole('option',{name:'draw.io（整图）'})).toBeVisible();
 await expect(options.getByRole('option',{name:'draw.io（可编辑）'})).toHaveCount(0);
 await picker.press('Escape');
 const embedded=(await downloadFormat('SVG（嵌入位图）','svg')).toString();
 const snapshot=(await downloadFormat('draw.io（整图）','drawio')).toString();
 const size=await page.evaluate(async ({embedded,snapshot})=>{
  const image=new Image();
  image.src='data:image/svg+xml,'+encodeURIComponent(embedded);
  await image.decode();
  const viewerModule='/src/lib/drawio-preview.ts';
  const {loadDrawioPreview}=await import(viewerModule);
  const viewer=document.createElement('iframe');
  viewer.id='drawio';
  viewer.sandbox.add('allow-scripts');
  viewer.srcdoc=await loadDrawioPreview(snapshot,new AbortController().signal);
  document.body.append(viewer);
  return {width:image.naturalWidth,height:image.naturalHeight};
 },{embedded,snapshot});
 expect(size).toEqual(decoded);
 expect(embedded).toContain('data:image/png;base64,');
 await expect(page.frameLocator('#drawio').locator('#diagram svg image').first()).toBeAttached();
 await preview.press('Escape');
 await expect(preview).toBeHidden();
 await page.locator('#editor summary').click();const code=page.locator('#editor [data-node-view-content]');await expect(code.first()).toBeVisible();await page.screenshot({path:info.outputPath('mermaid-three-views.png'),fullPage:true});expect(errors).toEqual([]);
});

for (const [scenario, title] of [
  ['once', 'Mermaid recovers from a failed module request without reloading the conversation'],
  ['offline', 'Mermaid keeps the source and retries on demand after an outage'],
  ['syntax', 'Mermaid identifies parser errors without requesting the fallback bundle'],
] as const) {
  test(title, async ({ page }) => {
    const dir = join(process.cwd(), 'dashboard/.test-data/mermaid-retry');
    mkdirSync(dir, { recursive: true });
    const fixture = join(dir, `retry-${scenario}.tsx`);
    const source = scenario === 'syntax' ? 'flowchart LR\n  A --> --> B' : 'flowchart LR\n  subgraph App["应用层"]\n    A["主进程"] --> B{"检查"}\n  end\n  B -->|"allow"| C["放行"]';
    const content = ['```mermaid', source, '```'].join('\n');
    try {
      writeFileSync(fixture, `import React from 'react';
        import {createRoot} from 'react-dom/client';
        import {ConversationMarkdown} from '../../src/components/ConversationMarkdown';
        createRoot(document.getElementById('root')!).render(
          <ConversationMarkdown messageId="retry" projectId={null} onNavigate={()=>{}} content={${JSON.stringify(content)}}/>);`);
      await page.route('**/mermaid-retry', route => route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html data-theme="light"><head><meta charset="UTF-8"></head><body><input aria-label="草稿"><div id="root"></div>
          <script type="module" src="/@fs${fixture}"></script></body></html>`,
      }));
      let failures = 0;
      let offline = scenario === 'offline';
      await page.route(/\/mermaid(?:\.min)?\.js(?:\?|$)/, route => {
        const fallback = new URL(route.request().url()).pathname.endsWith('/mermaid.min.js');
        if (offline || (scenario === 'once' && failures === 0) || (scenario === 'syntax' && fallback)) {
          failures++;
          return route.abort('failed');
        }
        return route.continue();
      });
      await page.setViewportSize({width: 360, height: 720});
      await page.goto('/mermaid-retry');
      const draft = page.getByLabel('草稿');
      await draft.fill('保留输入');
      if (scenario === 'syntax') {
        await expect(page.getByRole('alert')).toContainText('第 2 行');
        await expect(page.getByRole('button', {name: '重试绘图'})).toHaveCount(0);
        expect(failures).toBe(0);
        return;
      }
      await expect.poll(() => failures).toBeGreaterThan(0);
      if (offline) {
        await expect(page.getByRole('alert')).toContainText('Mermaid 渲染器加载失败');
        await expect(page.getByRole('code')).toContainText('应用层');
        expect(failures).toBe(2);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
        offline = false;
        await page.getByRole('button', {name: '重试绘图'}).click();
      }
      const diagram = page.getByRole('img', {name: 'Mermaid 图表'});
      await expect(diagram).toBeVisible();
      await diagram.evaluate((image: HTMLImageElement) => image.decode());
      await expect(draft).toHaveValue('保留输入');
      await expect(page.getByRole('alert')).toHaveCount(0);
      await expect(page.getByRole('code')).toHaveCount(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

async function routeDiagram(page: Page) {
  await page.route('**/mermaid-routing', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }));
  await page.goto('/mermaid-routing');
  return (source: string, dark = false, zoom = 1, width = 800) => page.evaluate(async ({ source, dark, zoom, width }) => {
    const modulePath = '/src/lib/mermaid-render.ts';
    const { renderMermaid } = await import(modulePath);
    document.body.style.zoom = String(zoom);
    const svg = await renderMermaid(source, dark, false, width);
    document.body.style.zoom = '1';
    const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
    document.body.replaceChildren(root);
    const paths = [...root.querySelectorAll<SVGPathElement>('path.flowchart-link')];
    const tips = paths.filter(edge => edge.hasAttribute('marker-end')).map(edge => {
      const { x, y } = edge.getPointAtLength(edge.getTotalLength());
      return { x, y };
    });
    // Compare arrow endpoints and node translations in local SVG coordinates.
    // C4 wraps nodes in an extra group and has no translation on the node itself.
    const centers = [...root.querySelectorAll<SVGGElement>('g.node[transform]')].map(node => {
      const { e: x, f: y } = node.transform.baseVal.getItem(0).matrix;
      return { x, y };
    });
    const lines = [...root.querySelectorAll('g.node')].map(node => node.querySelectorAll('text > tspan').length);
    const starts = paths.map(edge => {
      const point = edge.getPointAtLength(0);
      return { x: point.x, y: point.y };
    });
    // Match the visible ends of both short and long alphanumeric node IDs
    // against their own cards.
    const detached: string[] = [];
    const pairs = paths.map(p => p.dataset.id?.match(/^L_([A-Z0-9]+)_([A-Z0-9]+)_\d+$/i)?.slice(1));
    const edges = pairs.map(pair => pair?.join(''));
    const cards = new Map([...root.querySelectorAll<SVGGElement>('g.node')].map(node =>
      [node.id.match(/-flowchart-([A-Z0-9]+)-\d+$/i)?.[1], node]));
    for (const [i, path] of paths.entries()) {
      const pair = pairs[i];
      if (!pair) continue;
      for (const end of [0, 1]) {
        const p = path.getPointAtLength(end ? path.getTotalLength() : 0);
        const node = cards.get(pair[end]);
        if (!node) { detached.push(pair + ' missing ' + pair[end]); continue; }
        const shape = node.querySelector('.label-container') ?? node;
        const box = shape.getBoundingClientRect();
        const {x, y} = p.matrixTransform(path.getScreenCTM()!);
        const rx = box.width / 2, ry = box.height / 2;
        const dx = Math.abs(x - box.left - rx), dy = Math.abs(y - box.top - ry);
        const gap = shape instanceof SVGPolygonElement && shape.points.length === 4
          ? Math.abs(dx / rx + dy / ry - 1) / Math.hypot(1 / rx, 1 / ry)
          : Math.abs(Math.max(dx - rx, dy - ry));
        // Neo leaves four units for the arrowhead. Allow for rounded corners.
        if (gap > 6) detached.push(pair + ' at ' + pair[end] + ': ' + gap.toFixed(1));
      }
    }
    const runs = paths.flatMap(path => {
      if (!path.dataset.points) return [];
      const points: {x: number; y: number}[] = JSON.parse(atob(path.dataset.points));
      return points.slice(1).map((end, i) => ({start: points[i], end}));
    });
    let crossings = 0;
    for (const {start: a, end: b} of runs) {
      if (Math.abs(a.x-b.x) > 0.1) continue;
      for (const {start: c, end: d} of runs) {
        if (Math.abs(c.y-d.y) < 0.1 && Math.min(c.x,d.x) + 1 < a.x && Math.max(c.x,d.x) - 1 > a.x
          && Math.min(a.y,b.y) + 1 < c.y && Math.max(a.y,b.y) - 1 > c.y) crossings++;
      }
    }
    return { crossings, detached, edges, tips, starts, centers, count: paths.length, lines, stroke: paths.length ? getComputedStyle(paths[0]).stroke : undefined };
  }, { source, dark, zoom, width });
}

async function checkChartExports(page: Page, source: string, name: string, output: string) {
  const files = await page.evaluate(async ({source,name}) => {
    const path = '/src/lib/image-export.ts';
    const { imageExportBlob } = await import(path);
    const url = URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(document.querySelector('svg')!)], {type:'image/svg+xml'}));
    try {
      const image = {src:url, name, mimeType:'image/svg+xml', mermaidSource:source};
      const read = async (format:string) => (await imageExportBlob(image, format)).text();
      return {svg:await read('svg'), drawio:await read('drawio'), mmd:await read('mmd')};
    } finally { URL.revokeObjectURL(url); }
  }, {source,name});
  expect(files.mmd).toBe(source);
  expect(files.svg).toContain('<text');
  expect(files.drawio).toMatch(/<mxCell[^>]* vertex="1"/);
  expect(files.drawio).not.toContain('data:image/');
  for (const [format, data] of Object.entries(files)) writeFileSync(output+'.'+format, data);
  return files;
}

test('converging flows distinguish the entry, processing, junction and results in both themes', async ({page},info)=>{
  const render = await routeDiagram(page);
  const source = `flowchart TD
  A[OctoAlly 平台] --> B[统一账号与模型网关]
  A --> C[记忆与 Skill]
  A --> D[权限与执行隔离]
  A --> E[协作与任务调度]
  A --> F[用量与成本统计]
  B --> G[Freehand 极简执行引擎]
  C --> G
  D --> G
  E --> G
  F --> G
  G --> H[模型自主规划]
  G --> I[模型自主构建工具]
  G --> J[模型自主管理上下文]`;
  for (const dark of [false,true]) {
    const {tips, detached} = await render(source,dark);
    const svg = page.locator('body > svg');
    await svg.screenshot({path:info.outputPath(dark?'platform-dark.png':'platform-light.png')});
    expect(tips).toHaveLength(13);
    expect(detached).toHaveLength(0);
    const roles = await svg.locator('g.node').evaluateAll(groups => groups.map(g => ({
      name:g.textContent?.trim(), fill:getComputedStyle(g.querySelector('rect')!).fill,
    })));
    expect(roles).toHaveLength(10);
    expect(new Set(roles.map(r=>r.fill)).size).toBe(4);
    for (const pattern of [/^模型/, /网关|Skill|隔离|调度|统计/]) {
      expect(new Set(roles.filter(r=>pattern.test(r.name!)).map(r=>r.fill)).size).toBe(1);
    }
  }
});

test('a six-step flow keeps labels readable without heavy outlines', async ({page}, info) => {
  const render = await routeDiagram(page);
  const {tips, detached} = await render(`flowchart LR
    A[申请动态公钥] --> B[创建公私钥文件] --> C[写入并关闭文件] --> D[重新打开私钥文件] --> E[读取公钥] --> F[清理临时密钥文件]`);
  expect(tips).toHaveLength(5);
  expect(detached).toHaveLength(0);
  const svg = page.locator('body > svg');
  await expect(svg.locator('g.node text')).toHaveCount(6);
  await expect(svg.locator('.node.default .label-container').first()).toHaveCSS('stroke-width','1px');
  await expect(svg.locator('.node.default .label-container').first()).toHaveCSS('filter','none');
  await svg.screenshot({path:info.outputPath('six-steps.png')});
});

test('architecture labels keep consistent weight across adapters, a colored hub and exits', async ({page}, info) => {
  const render = await routeDiagram(page);
  const source = `flowchart LR
    A[Claude] --> B[Claude 适配器] --> G[平台中立契约]
    C[Codex] --> D[Codex 适配器] --> G
    E[其他 Agent] --> F[其他适配器] --> G
    G --> H[网页界面]
    G --> I[渠道]
    G --> J[历史记录]
    G --> K[自动化任务]
    style G fill:#fff0cc,stroke:#e5a323,color:#754c10`;
  const {tips, detached, lines} = await render(source);
  expect(tips).toHaveLength(10);
  expect(detached).toEqual([]);
  expect(lines).toEqual(Array(11).fill(1));
  const svg = page.locator('body > svg');
  await page.locator('body').evaluate(body => body.style.background = '#fbfaf7');
  await svg.screenshot({path:info.outputPath('architecture.png')});
  const labels = await svg.locator('g.node .label tspan[font-weight="normal"]').evaluateAll(spans =>
    spans.map(span => {
      const {fontWeight, fontSize, fill, stroke} = getComputedStyle(span);
      return {fontWeight, fontSize, fill, stroke};
    }));
  expect(labels.length).toBeGreaterThanOrEqual(11);
  for (const label of labels) {
    expect(label.fontWeight).toBe('415');
    expect(label.fontSize).toBe('14px');
    expect(label.stroke).toBe(label.fill);
  }
});

test('flowchart nodes, group headers and secondary labels have distinct weights and colors', async ({page}, info) => {
  const render = await routeDiagram(page);
  const source = `flowchart TD
    Client[客户端] --> VIP[虚拟 IP]
    subgraph A[服务器 A]
      SA[systemd] -->|进程管理及自动重启| DA[DolphinDB]
      KA[Keepalived] -->|健康检查| DA
    end
    subgraph B[服务器 B]
      KB[Keepalived] -->|健康检查| DB[DolphinDB]
      SB[systemd] -->|进程管理及自动重启| DB
    end
    VIP -->|正常访问| DA
    VIP -.故障切换.-> DB
    KA <-->|VRRP 心跳| KB`;
  for (const dark of [false, true]) {
    const width = dark ? 375 : 900;
    const {tips,detached} = await render(source, dark, 1, width);
    expect(tips).toHaveLength(8);
    expect(detached).toEqual([]);
    const svg = page.locator('body > svg');
    const fills = (selector: string) => svg.locator(selector).evaluateAll(labels =>
      [...new Set(labels.map(label => getComputedStyle(label).fill))]);
    const ink = dark ? 'rgb(244, 239, 229)' : 'rgb(35, 36, 33)';
    expect.soft(await fills('g.node text')).toEqual(expect.arrayContaining([ink, dark ? 'rgb(255, 197, 158)' : 'rgb(139, 57, 27)']));
    expect.soft(await fills('g.cluster-label text')).toEqual([ink]);
    const accent = dark ? 'rgb(255, 173, 112)' : 'rgb(182, 75, 6)';
    const primary = svg.locator('[data-id="L_VIP_DA_0"].flowchart-link');
    const secondary = svg.locator('[data-id="L_VIP_DB_0"].flowchart-link');
    await expect(primary).toHaveCSS('stroke',accent);
    await expect(secondary).not.toHaveCSS('stroke',accent);
    await expect(secondary).not.toHaveCSS('stroke-dasharray','none');
    await expect(svg.locator('g.edgeLabel text').filter({hasText:'正常访问'})).toHaveCSS('fill',accent);
    expect.soft(await fills('g.edgeLabel text')).toEqual(expect.arrayContaining([dark ? 'rgb(210, 203, 192)' : 'rgb(96, 97, 92)', accent]));
    await expect(svg.locator('g.node tspan[font-weight="normal"]').first()).toHaveCSS('font-weight', width === 375 ? '600' : '415');
    await expect(svg.locator('.cluster-label tspan[font-weight="normal"]').first()).toHaveCSS('font-weight', width === 375 ? '700' : '600');
    await svg.screenshot({path:info.outputPath(dark ? 'keepalived-dark.png' : 'keepalived-light.png')});
  }
});

test('flowchart emphasis follows explicit arrows in both themes and preserves author colors', async ({page}) => {
  const render = await routeDiagram(page);
  const source = `flowchart LR
    A[事件] ==> B[运行]:::highlight
    B --> C[记忆]
    B ==> D[回执]
    linkStyle 2 stroke:#663399
    style A fill:#ffe9d9,stroke:#be5100,color:#7d3000`;
  for (const dark of [false, true]) {
    await render(source, dark);
    const edges = await page.locator('path.flowchart-link').evaluateAll(paths => paths.map(edge => {
      const id = edge.getAttribute('marker-end')!.slice(5, -1);
      const tip = document.getElementById(id)!.querySelector('path')!;
      const {stroke, strokeWidth} = getComputedStyle(edge);
      return [edge.getAttribute('data-id'), stroke, strokeWidth, getComputedStyle(tip).fill];
    }));
    const orange = dark ? 'rgb(255, 173, 112)' : 'rgb(182, 75, 6)';
    const ink = dark ? 'rgb(168, 169, 166)' : 'rgb(119, 121, 117)';
    const highlighted = page.locator('g.node').filter({hasText:'运行'});
    const focus = highlighted.locator('rect.label-container');
    await expect(focus).toHaveCSS('stroke', orange);
    await expect(highlighted.locator('text')).toHaveCSS('fill', orange);
    await expect(focus).toHaveCSS('fill', dark ? 'rgb(74, 44, 28)' : 'rgb(255, 234, 219)');
    expect(edges).toEqual(expect.arrayContaining([
      ['L_A_B_0', orange, '2.5px', orange],
      ['L_B_C_0', ink, '1.2px', ink],
      ['L_B_D_0', 'rgb(102, 51, 153)', '2.5px', 'rgb(102, 51, 153)'],
    ]));
    await expect(page.locator('g.node').filter({hasText:'事件'}).locator('text')).toHaveCSS('fill', 'rgb(125, 48, 0)');
  }
});

test('Mermaid keeps the central branch straight through unequal sibling widths', async ({page}, info) => {
  const render = await routeDiagram(page);
  const result = await render(usageFork);
  expect(result.detached).toEqual([]);
  expect(result.crossings).toBe(0);
  await page.locator('svg').first().screenshot({path:info.outputPath('usage-fork.png')});
  const path = page.locator('path.flowchart-link[data-id="L_E_G_0"][marker-end]');
  const span = await path.evaluate(edge => (edge as SVGPathElement).getBBox().width);
  expect(span).toBeLessThan(0.1);
});

test('grouped flowchart keeps the outgoing and return lines straight across the inbox boundary', async ({page}) => {
  const render = await routeDiagram(page);
  const result = await render(`flowchart LR
  subgraph input[消息来源]
    A[事件收件箱]:::highlight
  end
  subgraph work[任务执行]
    B[处理请求] <-->|读写| M[记忆]
    B -->|检查| P[权限]
  end
  subgraph output[输出]
    C[发件箱]
  end
  A ==>|触发| B
  B ==>|发送| C
  C ==> U[用户]
  U -->|继续提问| A`);
  expect(result.detached).toEqual([]);
  expect(result.count).toBe(6);
  const heights = await page.evaluate(() => {
    const inbox = document.querySelector('g.cluster[id$="-input"] > rect')!.getBoundingClientRect();
    return ['L_A_B_0', 'L_U_A_0'].map((id, index) => {
      const edge = document.querySelector<SVGPathElement>(`path[data-id="${id}"][marker-end]`)!;
      const length = edge.getTotalLength();
      const at = (offset: number) => edge.getPointAtLength(index ? length - offset : offset)
        .matrixTransform(edge.getScreenCTM()!);
      const start = at(0);
      const outside = at(inbox.right - start.x + 16);
      return {start: start.y, outside: outside.y};
    });
  });
  for (const line of heights) expect.soft(line.outside).toBeCloseTo(line.start, 1);
  expect(heights[1].start - heights[0].start).toBeGreaterThan(8);
});

test('Mermaid separates nested groups and keeps sibling backgrounds consistent', async ({page}) => {
  const render = await routeDiagram(page);
  const group = (id: string) => page.locator(`g.cluster[id$="-${id}"] > rect`);
  const fill = (id: string) => group(id).evaluate(rect => getComputedStyle(rect).fill);
  for (const dark of [false, true]) {
    await render(nestedCluster, dark);
    const inner = await fill('DN1');
    expect.soft(inner).not.toBe(await fill('Cluster'));
    expect.soft(await fill('DN2')).toBe(inner);
    expect.soft(await fill('DN3')).toBe(inner);

    await render(`flowchart LR
      subgraph Outer
        subgraph Middle
          subgraph Inner
            A --> B
          end
        end
      end
      subgraph Peer
        C --> D
      end
      B --> C
      style Middle stroke:#336699`, dark, 0.8);
    expect(await fill('Middle')).toBe(inner);
    expect(await fill('Inner')).toBe(await fill('Outer'));
    expect(await fill('Peer')).toBe(await fill('Outer'));
    await expect(group('Middle')).toHaveCSS('stroke', 'rgb(51, 102, 153)');
  }
});

test('Mermaid renders warm groups and honors explicit group styles', async ({page}, info) => {
  const render = await routeDiagram(page);
  const svg = page.locator('body > svg');
  for (const dark of [false, true]) {
    const result = await render(workerPools, dark);
    expect(result.edges).toHaveLength(14);
    await page.evaluate(dark => {document.body.style.background = dark ? '#111113' : '#fff';}, dark);
    await svg.screenshot({path:info.outputPath(dark ? 'pools-dark.png' : 'pools-light.png')});
    const palette = await svg.locator('g.cluster > rect').evaluateAll(rects => rects.map(rect =>
      [getComputedStyle(rect).fill, getComputedStyle(rect).stroke,
       getComputedStyle(rect.parentElement!.querySelector('.cluster-label text')!).fill]));
    const group = dark
      ? ['rgb(53, 49, 43)', 'rgb(81, 75, 66)', 'rgb(244, 239, 229)']
      : ['rgb(244, 243, 239)', 'rgb(230, 228, 221)', 'rgb(35, 36, 33)'];
    const nested = dark
      ? ['rgb(72, 66, 56)', 'rgb(104, 96, 82)', group[2]]
      : ['rgb(250, 249, 245)', 'rgb(208, 201, 189)', group[2]];
    expect.soft(palette).toEqual([group, nested]);
    const rows = await svg.locator("g.node text > tspan").allTextContents();
    expect.soft(rows).toContain("facplf_workflow_run_helper");
  }
  await render(workerPools+'\n style Pool fill:#ede8d0,stroke:#463410');
  await expect(svg.locator('g.cluster[id$="-Pool"] > rect')).toHaveCSS('fill','rgb(237, 232, 208)');
});

test('Mermaid preserves the endpoints of complex routes in every reading direction', async ({page}, info) => {
  const render = await routeDiagram(page);
  const layouts = [
    diagramExamples.find(e => e.name === '边缘网关与三级服务')!,
    diagramExamples.find(e => e.name === '跨组调用与返回')!,
    ...routingStress,
  ];
  for (const [i, sample] of layouts.entries()) {
    for (const dir of ['LR','TB','RL','BT']) {
      const result = await render(sample.source.replace(/^flowchart \w+/, 'flowchart '+dir),dir==='BT');
      const context = sample.name+' '+dir;
      const svg = page.locator('body > svg');
      await svg.screenshot({path:info.outputPath('routes-'+i+'-'+dir+'.png')});
      expect.soft(result.detached, context).toEqual([]);
      if ('edges' in sample) expect.soft(result.edges.sort(),context).toEqual(sample.edges.split(' ').sort());
      expect.soft(result.tips, context).toHaveLength(result.count);
    }
  }
});

test('Mermaid traces labelled neighbors without replacing the exported graph or changing zoom', async ({page},info) => {
  const dir=join(process.cwd(),'dashboard/.test-data/mermaid-trace');
  mkdirSync(dir,{recursive:true});
  const src = [stagedFlow, workerPools, 'flowchart TB\n  db_one[同名] <-->|同步| db_two[同名]\n db_two -->|写入| s[(存储)]\n db_two -->|归档| s'];
  writeFileSync(join(dir,'app.tsx'),`import React from 'react';import {createRoot} from 'react-dom/client';
    import {MermaidDiagram} from '../../src/components/MermaidDiagram';
    import '../../src/index.css';
    createRoot(document.getElementById('root')).render(<>{${JSON.stringify(src)}.map(source=><MermaidDiagram key={source} source={source}/>)}</>)`);
  try {
    await page.route('**/mermaid-trace',r=>r.fulfill({contentType:'text/html',body:`<!doctype html><html data-theme="light"><head><script type="module">
      import RefreshRuntime from '/@react-refresh';RefreshRuntime.injectIntoGlobalHook(window);
      window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;
      </script></head><body><div id="root" style="max-width:940px;margin:auto"></div><script type="module" src="/@fs${join(dir,'app.tsx')}"></script></body></html>`}));
    await page.goto('/mermaid-trace');
    const cards=page.locator('figure.mermaid-diagram');
    const first=cards.first(), second=cards.last();
    const task=first.getByRole('button',{name:'追踪 计算与回测任务'});
    const img=first.getByRole('img');
    await expect(img).toBeVisible();
    const original=await img.getAttribute('src');
    await task.click({timeout:4000});
    const panel=first.getByRole('region',{name:'节点追踪'});
    for(const text of ['private_db','public_db','config_db','研发测试','公开对象计算','执行配置','运行记录','run_db']){
      await expect(panel).toContainText(text);
    }
    await expect(img).not.toHaveAttribute('src',original!);
    await expect(second.getByRole('region')).toHaveCount(0);
    const active = await img.evaluate(async (el:HTMLImageElement) => {
      const xml = await (await fetch(el.src)).text();
      const doc = new DOMParser().parseFromString(xml,'image/svg+xml');
      return [...doc.querySelectorAll<SVGPathElement>('path.flowchart-link')].filter(p => !p.style.opacity).map(p=>p.dataset.id).sort();
    });
    expect(active).toEqual(['L_Config_Task_0','L_Private_Task_0','L_Public_Task_0','L_Task_RunDB_0']);
    await first.screenshot({path:info.outputPath('trace-light.png')});
    await panel.getByRole('button',{name:/private_db/}).click();
    await expect(panel).toContainText('提审');
    await first.getByRole('button',{name:'退出追踪'}).click();
    await expect(img).toHaveAttribute('src',original!);
    await task.press('Enter');
    await expect(panel).toBeVisible();
    await task.press('Escape');
    await expect(panel).toHaveCount(0);
    const pool = cards.nth(1);
    await pool.getByRole('button',{name:'追踪 submitJob'}).click();
    await expect(pool.getByRole('region')).toContainText('输出 1');
    await expect(pool.getByRole('region')).toContainText('工作流调度器');
    await expect.poll(()=>pool.getByRole('img').evaluate(async (el: HTMLImageElement) => {
      const xml = await (await fetch(el.src)).text();
      const doc = new DOMParser().parseFromString(xml,'image/svg+xml');
      return [...doc.querySelectorAll<SVGPathElement>('path[marker-end]')].filter(p=>!p.style.opacity).length;
    })).toBe(2);
    await page.evaluate(()=>{ document.documentElement.dataset.theme='dark'; });
    await expect(img).not.toHaveAttribute('src',original!);
    await page.setViewportSize({width:390,height:844});
    const viewport = first.locator('.mermaid-flow-scroll');
    await expect(viewport).toBeVisible();
    await img.evaluate((el: HTMLImageElement) => el.decode());
    const size=await img.boundingBox();
    await task.scrollIntoViewIfNeeded();
    const offset = await viewport.evaluate(el => el.scrollLeft);
    expect(offset).toBeGreaterThan(0);
    await task.click();
    await expect(panel).toBeVisible();
    await img.evaluate((el: HTMLImageElement) => el.decode());
    expect(await viewport.evaluate(el => el.scrollLeft)).toBe(offset);
    expect((await img.boundingBox())?.width).toBe(size?.width);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(390);
    await first.screenshot({path:info.outputPath('trace-dark.png')});
    const peer=second.getByRole('button',{name:/追踪 同名.*db_two/});
    await peer.click();
    const details=second.getByRole('region',{name:'节点追踪'});
    for(const text of ['双向','同步','写入','归档'])await expect(details).toContainText(text);
    await first.getByRole('button',{name:'放大 Mermaid 图表'}).click();
    const preview=page.getByRole('dialog');
    const enlarged=preview.getByRole('img');
    await expect(enlarged).toBeVisible();
    const before=await enlarged.boundingBox();
    await preview.getByRole('button',{name:'追踪 计算与回测任务'}).click();
    await expect(preview.getByRole('region',{name:'节点追踪'})).toContainText('执行配置');
    expect((await enlarged.boundingBox())!.width).toBeCloseTo(before!.width,1);
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('Mermaid keeps many-to-many paths traceable in every direction', async ({page}, info) => {
  const render = await routeDiagram(page);
  for (const direction of ['LR', 'RL', 'TB', 'BT']) {
    const source = `flowchart ${direction}
      A[入口甲] --> C[服务甲]
      A --> D[服务乙]
      B[入口乙] --> C
      B --> D`;
    const result = await render(source);
    const svg = page.locator('svg');
    await svg.screenshot({ path: info.outputPath(`mesh-${direction}.png`) });
    writeFileSync(info.outputPath(`mesh-${direction}.svg`), await svg.evaluate(el => el.outerHTML));
    expect(result.tips).toHaveLength(4);
    expect(result.detached).toEqual([]);
    expect(new Set(result.tips.map(p => [p.x, p.y].join())).size).toBe(4);
    expect(new Set(result.starts.map(p => [p.x, p.y].join())).size).toBe(4);
    await expect(svg.locator('path.flowchart-link[d*="A5,5"]')).toHaveCount(0);
    const connections = await svg.evaluate(root => {
      const nodes = [...root.querySelectorAll('g.node')];
      const owner = (point: DOMPoint) => nodes.find(node => {
        const box = node.getBoundingClientRect();
        return point.x >= box.left - 5 && point.x <= box.right + 5 && point.y >= box.top - 5 && point.y <= box.bottom + 5;
      })?.textContent;
      return [...root.querySelectorAll<SVGPathElement>('path.flowchart-link')].map(path => {
        const matrix = path.getScreenCTM()!;
        const start = path.getPointAtLength(0).matrixTransform(matrix);
        const end = path.getPointAtLength(path.getTotalLength()).matrixTransform(matrix);
        return `${owner(start)}→${owner(end)}`;
      });
    });
    expect(connections.sort()).toEqual(['入口甲→服务甲', '入口甲→服务乙', '入口乙→服务甲', '入口乙→服务乙'].sort());
  }
});

test('Mermaid preserves connections with more fields, more clusters and fewer copies', async ({page}) => {
  const render = await routeDiagram(page);
  for (const sample of parallelFlows) {
    for (const dir of ['TB', 'BT', 'LR', 'RL']) {
      const context = sample.name + ' ' + dir;
      const result = await render(sample.source.replace(/^flowchart \w+/, 'flowchart ' + dir));
      expect.soft(result.detached, context).toEqual([]);
      expect.soft(result.edges.sort(), context).toEqual(sample.edges.split(' ').sort());
      const peers = sample.source.match(/<-->/g)?.length ?? 0;
      await expect(page.locator('path.flowchart-link[marker-start][marker-end]')).toHaveCount(peers);
    }
  }
});

test('Mermaid renders XY charts with unquoted multilingual categories and retains both lines', async ({ page }, info) => {
  const diagram = await routeDiagram(page);
  const source = `xychart-beta
    title "A 与 B 的变化趋势"
    x-axis [1月, 2月, 3月, 4月, 5月, 6月]
    y-axis "数值" 0 --> 100
    line [20, 32, 45, 58, 72, 85]
    line [80, 68, 55, 43, 30, 18]`;
  await diagram(source);
  const svg = page.locator('svg');
  await svg.screenshot({ path: info.outputPath('xy.png') });
  const files = await checkChartExports(page, source, '变化趋势', info.outputPath('trend'));
  expect(files.drawio).toContain('6月');
  await expect(svg.locator('text').filter({ hasText: /^\d月$/ })).toHaveText(['1月', '2月', '3月', '4月', '5月', '6月']);
  await expect(svg.locator('g[class*="line-plot-"] path')).toHaveCount(2);
  await diagram('xychart horizontal\n x-axis "阶段" ["A, B", 第二期, Q3]\n bar [3, 2, 4]', true);
  for (const label of ['A, B', '第二期', 'Q3']) await expect(svg.getByText(label, { exact: true })).toHaveCount(1);
  await expect(diagram(source.replace('32,', 'oops,'))).rejects.toThrow();
});

test('Mermaid labels the ends of comparable lines and separates coincident readings', async ({page}, info) => {
  const draw = await routeDiagram(page);
  const source = diagramExamples.find(e => e.name === '每周处理量')!.source;
  const svg = page.locator('body > svg');
  for (const dark of [false, true]) {
    await draw(source, dark);
    await expect(svg.locator('text').filter({hasText:'每周处理量'})).toHaveAttribute('text-anchor', 'start');
    await expect(svg.locator('.endpoint')).toHaveText(['A 组 86', 'B 组 48']);
    const lines = svg.locator('g[class^="line-plot-"] path');
    await expect(lines.first()).toHaveCSS('stroke-dasharray', 'none');
    await expect(lines.last()).not.toHaveCSS('stroke-dasharray', 'none');
    await svg.screenshot({path:info.outputPath(dark ? 'comparison-dark.png' : 'comparison.png')});
    await draw(source.replace('42, 48', '42, 86'), dark);
    await expect(svg.locator('.legend')).toHaveText(['A 组 86', 'B 组 86']);
    await draw(source, dark, 1, 280);
    await expect(svg.locator('.legend-period')).toHaveText('W6');
    await expect(svg.locator('.legend')).toHaveText(['A 组 86', 'B 组 48']);
    expect((await svg.boundingBox())!.width).toBeLessThanOrEqual(280);
    const boxes = await svg.locator('text').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()));
    for (const [i, a] of boxes.entries()) {
      for (const b of boxes.slice(i + 1)) {
        expect(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top).toBe(true);
      }
    }
  }
  await draw(source);
  const files = await checkChartExports(page, source, '每周处理量', info.outputPath('comparison'));
  expect(files.svg).toContain('A 组 86');
});

test('narrow time series retain every observation and both ends of the time axis', async ({page}) => {
  const draw = await routeDiagram(page);
  const source = `xychart
    x-axis [1月,2月,3月,4月,5月,6月,7月,8月,9月,10月,11月,12月]
    line "A" [18,17,22,24,33,40,55,67,86,95,96,98]`;
  await draw(source, false, 1, 280);
  const svg = page.locator('body > svg');
  expect((await svg.boundingBox())!.width).toBeLessThanOrEqual(280);
  await expect(svg.locator('circle')).toHaveCount(12);
  const ticks = svg.locator('.category');
  await expect(ticks.first()).toHaveText('1月');
  await expect(ticks.last()).toHaveText('12月');
  expect(await ticks.count()).toBeLessThan(12);
  const boxes = await ticks.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()));
  expect(boxes.slice(1).every((box,i) => boxes[i].right < box.left)).toBe(true);
  await draw(source);
  await expect(ticks).toHaveCount(12);
  await draw(source.replaceAll('月','厂'), false, 1, 280);
  await expect(ticks).toHaveCount(12);
});

test('Mermaid fits decisions to text and connects the branches to the diamond', async ({ page }, info) => {
  const diagram = await routeDiagram(page);
  await diagram(`flowchart TD
    A[平行线、截线、交点] --> D{如何表示}
    D --> B[文字表示] --> E[推导线段关系] --> G[构造角与三角形] --> H[结论]
    D --> C[几何图形] --> F[视觉识别角和三角形] --> H
    style F fill:#ebffeb,stroke:#23b653,color:#20844a`);
  const svg = page.locator('svg');
  await svg.screenshot({path:info.outputPath('decision.png')});
  const inspect = () => svg.evaluate(root => {
    const shape = root.querySelector<SVGPolygonElement>('g.node polygon')!;
    const bounds = shape.getBoundingClientRect(), label = shape.parentElement!.querySelector('text')!.getBoundingClientRect();
    const distance = (x: number, y: number) =>
      Math.abs(2 * (x - bounds.x) / bounds.width - 1) + Math.abs(2 * (y - bounds.y) / bounds.height - 1);
    const corners = [label.left, label.right].flatMap(x => [label.top, label.bottom].map(y => distance(x, y)));
    const paths = [...root.querySelectorAll<SVGPathElement>('path.flowchart-link')];
    const contacts = paths.flatMap(path => {
      const ctm = path.getScreenCTM()!;
      return [0, path.getTotalLength()].map(len => path.getPointAtLength(len).matrixTransform(ctm));
    }).filter(p => Math.abs(distance(p.x,p.y) - 1) < 0.2);
    return {height:bounds.height, width:bounds.width, clearance:Math.max(...corners), contacts:contacts.length};
  });
  const result = await inspect();
  expect(result.width).toBeGreaterThan(0);
  expect(result.clearance).toBeLessThan(0.93);
  expect(result.contacts).toBe(3);
  await diagram('flowchart TD\n A --> B{通过吗} -->|是| C\n B -->|否| D');
  expect((await inspect()).contacts).toBe(3);
  await expect(svg.locator('g.edgeLabel')).toHaveText(['是','否']);
  for (const direction of ['LR','RL','TD','BT']) {
    await diagram('flowchart '+direction+'\n A --> B{数据是否完整且符合当前处理条件} --> C');
    const long = await inspect();
    expect(long.clearance).toBeLessThan(0.95);
    expect(long.contacts).toBe(2);
  }
});

test('Mermaid preserves decisions and their labels on long branches', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  for (const [i, source] of [releaseFlow, `flowchart TB
    P[本地缓存] --> Q{命中？}
    R[远程查询] --> S{查询成功？}
    S -->|通过| T[清洗] --> U[入库] --> V[通知]
    Q -->|命中| U
    S -->|失败| W[记录失败]
    Q -->|未命中| W`, `flowchart TD
    D{格式正确？} -->|接受| A[转换] --> B[复核] --> C[归档]
    E{签名有效？} -->|通过| F[登记] --> C
    D -->|格式错误| G[退回]
    E -->|签名无效| G`].entries()) {
    const result = await diagram(source, i === 1, i ? 0.8 : 1);
    expect(result.detached).toEqual([]);
    expect(result.tips).toHaveLength([11,8,7][i]);
    const labels = await page.locator('g.edgeLabel').allTextContents();
    expect(labels.sort()).toEqual([...source.matchAll(/\|([^|]+)\|/g)].map(m => m[1]).sort());
    await page.locator('svg').screenshot({path:info.outputPath('decision-' + i + '.png')});
  }
});

test('Mermaid keeps dense control flows connected at fractional zoom in every direction', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  for (const example of controlFlows) {
    for (const dir of ['TD', 'BT', 'LR', 'RL']) {
      for (const zoom of [0.6, 1.25]) {
        const source = example.source.replace(/^flowchart \w+/, 'flowchart ' + dir);
        const result = await diagram(source, zoom > 1, zoom);
        const context = example.name + ' ' + dir + ' ' + zoom;
        expect.soft(result.detached, context).toEqual([]);
        if (example.source === releaseFlow) {
          expect.soft(result.tips, context).toHaveLength(11);
          expect.soft(result.crossings, context).toBe(0);
        }
        expect.soft(result.edges.sort(), context).toEqual(example.edges.split(' ').sort());
        if (example === controlFlows[0] && dir === 'TD' && zoom === 0.6) {
          const svg = page.locator('svg');
          await svg.screenshot({path:info.outputPath('fork.png')});
          await expect(svg.locator('g.edgeLabel')).toHaveText(['否', '是']);
          await expect(svg.locator('path[data-id^="L_J_"][marker-end]')).toHaveCount(2);
          await expect(svg.locator('path[data-id="L_F_J_0"][marker-end]')).toHaveCount(1);
        }
      }
    }
  }
});

test('Mermaid fits both rows of participant cards to their labels', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const source = `sequenceDiagram
    participant A as A 应用
    participant N as 网络
    participant B as B 应用
    participant M as B 内存
    A->>N: 请求读取数据
    N->>B: 收到请求
    B->>M: 执行读取
    M-->>B: 返回数据
    B-->>N: 发送响应
    N-->>A: 返回结果`;
  const svg = page.locator('svg');
  for (const multiline of [false, true]) {
    const example = multiline ? source.replace('B 内存', 'B 内存<br/>数据区') : source;
    await diagram(example);
    await svg.screenshot({path:info.outputPath(multiline ? 'multi.png' : 'read.png')});
    if (!multiline) await checkChartExports(page, source, '读取时序', info.outputPath('read'));
    const cards = await svg.evaluate(root => [...root.querySelectorAll('rect.actor')].map(card => {
      const rect = card.getBoundingClientRect();
      const text = [...card.parentElement!.querySelectorAll('text.actor-box')].map(el => el.getBoundingClientRect());
      return {
        label:card.parentElement!.textContent, height:rect.height,
        top:Math.min(...text.map(t => t.top)) - rect.top,
        bottom:rect.bottom - Math.max(...text.map(t => t.bottom)),
      };
    }));
    expect(cards).toHaveLength(8);
    for (const card of cards) {
      expect(Math.min(card.top, card.bottom)).toBeGreaterThanOrEqual(5);
      expect(card.height).toBeLessThanOrEqual(card.label?.includes('数据区') ? 56 : 38);
    }
  }
});

test('Mermaid tightens card and arrow spacing while preserving text room', async ({ page }, info) => {
  const diagram = await routeDiagram(page);
  const source = `sequenceDiagram
    participant U as 用户
    participant P as 平台
    participant A as 当前线程 A
    participant B as 备用线程 B
    U->>P: 发送消息
    P->>A: 提交任务
    par 正常工作
        A->>A: 模型推理、执行任务
    and 后台预热
        P->>B: 创建空白线程
        B-->>P: 就绪，保持连接
    end
    A-->>U: 返回结果
    U->>P: 点击新开或简要压缩
    P->>B: 校验设置并启用
    P-->>U: 切换完成
    P->>A: 后台归档并清理`;
  await diagram(source);
  const files = await checkChartExports(page, source, '会话切换', info.outputPath('session'));
  expect(files.drawio).toContain('校验设置并启用');
  expect(files.drawio).toMatch(/<mxCell[^>]* edge="1"/);
  const svg = page.locator('svg');
  await svg.screenshot({ path: info.outputPath('sequence-spacing.png') });
  const sequence = await svg.evaluate(root => {
    const bounds = (selector: string) => [...root.querySelectorAll(selector)].map(node => node.getBoundingClientRect());
    const cards = bounds('rect.actor-top').sort((a, b) => a.left - b.left);
    const arrows = bounds('line.messageLine0, line.messageLine1');
    const messages = bounds('text.messageText');
    return {
      cardWidth: cards[0].width, cardHeight: cards[0].height, gap: Math.min(cards[1].left - cards[0].right, cards[2].left - cards[1].right),
      pitch: arrows[1].top - arrows[0].top,
      textGap: arrows[1].top - messages[1].bottom,
      font: getComputedStyle(root.querySelector('text.messageText')!).fontSize,
      inside: messages.every(message => message.left >= root.getBoundingClientRect().left && message.right <= root.getBoundingClientRect().right),
      connected: bounds('line.actor-line').every(line => cards.some(card =>
        Math.abs(card.bottom - line.top) < 1 && Math.abs((card.left + card.right) / 2 - line.left) < 1)),
    };
  });
  expect(sequence).toMatchObject({ font: '14px', inside: true, connected: true });
  expect.soft(sequence.cardWidth).toBeLessThan(150);
  expect.soft(sequence.cardHeight).toBeLessThan(65);
  expect.soft(sequence.gap).toBeLessThan(50);
  expect.soft(sequence.pitch).toBeLessThan(44);
  expect.soft(sequence.textGap).toBeGreaterThan(3);
  expect.soft(sequence.gap).toBeGreaterThanOrEqual(20);
  expect.soft(sequence.pitch).toBeGreaterThanOrEqual(36);
  for (const direction of ['LR', 'TD']) {
    await diagram('flowchart ' + direction + '\n A[开始] --> B[下一步] & C[另一路]');
    const gaps = await svg.locator('g.node').evaluateAll((nodes, vertical) => {
      const [a, b, c] = nodes.map(node => node.getBoundingClientRect());
      return {
        width: a.width, height: a.height,
        rank: vertical ? b.top - a.bottom : b.left - a.right,
        adjacent: vertical ? Math.abs(c.left - b.left) - b.width : Math.abs(c.top - b.top) - b.height,
      };
    }, direction === 'TD');
    expect(gaps.width).toBeLessThan(172);
    expect(gaps.height).toBeGreaterThanOrEqual(36);
    expect.soft(gaps.rank).toBeLessThanOrEqual(64);
    expect.soft(gaps.adjacent).toBeLessThanOrEqual(64);
    expect(gaps.rank).toBeGreaterThanOrEqual(28);
    expect(gaps.adjacent).toBeGreaterThanOrEqual(24);
  }
});

test('Mermaid uses matching arrowheads at both ends and keeps group titles clear', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const source = `flowchart TD
    subgraph C[计算资源池]
        C1[计算节点 A]
        C2[计算节点 B]
        C3[计算节点 C]
    end
    NET[RDMA 高速网络]
    subgraph M[内存资源池]
        M1[内存节点 1]
        M2[内存节点 2]
        M3[内存节点 3]
    end
    C1 <--> NET
    C2 <--> NET
    C3 <--> NET
    NET <--> M1
    NET <--> M2
    NET <--> M3
    style NET fill:#dbeafe,stroke:#2563eb,color:#111
    style M1 fill:#dcfce7,stroke:#16a34a,color:#111
    style M2 fill:#dcfce7,stroke:#16a34a,color:#111
    style M3 fill:#dcfce7,stroke:#16a34a,color:#111`;
  for (const dark of [false, true]) {
    await diagram(source, dark);
    const svg = page.locator('svg');
    if (dark) await svg.evaluate(root => { (root as SVGSVGElement).style.backgroundColor = '#111113'; });
    await svg.screenshot({path:info.outputPath(dark ? 'pool-dark.png' : 'pool.png')});
    const result = await svg.evaluate(root => {
      const lines = [...root.querySelectorAll<SVGPathElement>('path.flowchart-link[marker-start][marker-end]')];
      const marker = (edge: SVGPathElement, side: string) => {
        const id = edge.getAttribute('marker-' + side)!.slice(5, -1);
        const m = document.getElementById(id) as unknown as SVGMarkerElement;
        return [m.markerWidth.baseVal.value, m.markerHeight.baseVal.value, m.firstElementChild?.getAttribute('d')];
      };
      const titles = [...root.querySelectorAll('g.cluster-label')].map(n => n.getBoundingClientRect());
      const overlap = lines.some(line => {
        const matrix = line.getScreenCTM()!;
        const length = line.getTotalLength();
        for (let i = 0; i < length; i += 2) {
          const {x,y} = line.getPointAtLength(i).matrixTransform(matrix);
          if (titles.some(t => x > t.left - 3 && x < t.right + 3 && y > t.top - 3 && y < t.bottom + 3)) return true;
        }
        return false;
      });
      return {arrows:lines.map(edge => [marker(edge,'start'), marker(edge,'end')]), overlap, titles:titles.map(t => t.left)};
    });
    expect(result.arrows).toHaveLength(6);
    for (const [start,end] of result.arrows) expect(start).toEqual(end);
    expect(result.overlap).toBe(false);
    expect(result.titles[0]).toBeCloseTo(result.titles[1], 0);
    if (!dark) await checkChartExports(page, source, '资源池', info.outputPath('pool'));
  }
});

test('Mermaid keeps grouped branches and their notification', async ({ page }, info) => {
  const diagram = await routeDiagram(page);
  const source = `flowchart LR
    A[应用程序] -->|提交工作请求| B[发送队列 SQ]
    A -->|预置接收缓冲区| C[接收队列 RQ]

    subgraph QP[Queue Pair 队列对]
        B
        C
    end

    B --> D[RNIC]
    C --> D
    D -->|执行操作| E[网络]
    D -->|写入完成记录| F[完成队列 CQ]
    F -->|轮询或事件通知| A

    style D fill:#dbeafe,stroke:#2563eb,color:#111
    style F fill:#dcfce7,stroke:#16a34a,color:#111`;
  for (const dark of [false, true]) {
    const result = await diagram(source, dark);
    expect(result.edges.sort()).toEqual(['AB','AC','BD','CD','DE','DF','FA']);
    expect(result.tips).toHaveLength(7);
    expect(result.detached).toEqual([]);
    if (!dark) await checkChartExports(page, source, '队列对', info.outputPath('queue'));
  }
});

test('Mermaid retains a separate arrow and label per return', async ({ page }, info) => {
  const diagram = await routeDiagram(page);
  const example = `flowchart LR
    Chart[外部图表] -->|持续提供整体结构| Brain[大脑]
    Brain --> A[分析局部关系]
    Brain --> B[推演系统行为]
    Brain --> C[发现潜在问题]
    A -->|按需查阅| Chart
    B -->|按需查阅| Chart
    C -->|按需查阅| Chart
    style Chart fill:#307ab0,color:white,font-weight:bold
    style Brain fill:#30866d,color:white,font-weight:bold`;
  const feedback = await diagram(example);
  await page.locator('svg').screenshot({ path: test.info().outputPath('feedback.png') });
  expect(feedback.tips).toHaveLength(7);
  await expect(page.locator('g.edgeLabel').filter({hasText: '按需查阅'})).toHaveCount(3);
  for (const direction of ['LR', 'RL', 'TD', 'BT']) {
    const source = 'flowchart ' + direction + '\n X --> Z --> S\n S --> P & Q & R & U\n P & Q & R & U -->|reset| X';
    const { tips, detached } = await diagram(source);
    expect.soft(tips, direction).toHaveLength(10);
    expect.soft(detached, direction).toEqual([]);
    await expect(page.locator('g.edgeLabel')).toHaveText(Array(4).fill('reset'));
  }
});

test('Mermaid keeps edge labels clear of neighboring nodes and other labels', async ({ page }, info) => {
  await page.route('**/mermaid-labels', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body></body>' }));
  await page.goto('/mermaid-labels');
  const source = `flowchart TD
  A[创始人及股东] -->|出资1000万元| B[基金管理公司]
  B -->|支付| C[工资、办公、服务器、行情数据]
  B -->|负责投资管理| D[私募基金产品]
  D -->|管理费、业绩报酬| B
  E[高净值个人] --> D
  F[机构投资者] --> D
  G[其他合格投资者] --> D
  D -->|投资| H[股票、期货等金融市场]
  H -->|产生盈亏| D
  D -->|扣费后的投资收益| I[基金投资者]
  style B fill:#1e65a2,color:#fff,font-weight:bold
  style D fill:#25836d,color:#fff,font-weight:bold
  style I fill:#d1fae5,color:#14532d`;
  const workers = `flowchart TD
    Browser[浏览器] -->|HTTP 请求| API[API 网关]
    API -->|身份验证| Auth[认证服务]
    API -->|提交任务| Tasks[任务服务]
    Auth -->|查询用户| Users[(用户数据库)]
    Tasks -->|写入任务| Queue[消息队列]
    Queue -->|分发| A[执行器 A]
    Queue -->|分发| B[执行器 B]
    Queue -->|分发| C[执行器 C]
    A -->|写入结果| Results[(结果数据库)]
    A -->|发送通知| Events[事件服务]
    B -->|写入结果| Results
    B -->|发送通知| Events
    C -->|写入结果| Results
    C -->|发送通知| Events
    Tasks -->|查询历史结果| Results
    Events -->|WebSocket 推送| Browser
    style Browser fill:#dbeafe,color:#1e3a8a
    style API fill:#dbeafe,color:#1e3a8a
    style Queue fill:#fef3c7,color:#92400e
    classDef worker fill:#dcfce7,color:#166534
    class A,B,C worker
    classDef db fill:#ede9fe,color:#5b21b6
    class Results,Users db`;
  const longerLabels = workers.replaceAll('写入结果', '写入执行结果').replaceAll('发送通知', '发送完成通知');
  for (const [chart, direction, dark, width] of [
    [workers, 'TD', false, 1280], [workers, 'TD', true, 390], [longerLabels, 'TD', false, 1200],
    [source, 'TD', false, 1280], [source, 'TD', true, 390], [source, 'LR', false, 1280],
  ] as const) {
    await page.setViewportSize({ width, height: 720 });
    const collisions = await page.evaluate(async ({ source, dark }) => {
      const modulePath = '/src/lib/mermaid-render.ts';
      const { renderMermaid } = await import(modulePath);
      const svg = await renderMermaid(source, dark);
      const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
      document.body.replaceChildren(root);
      root.setAttribute('style', 'max-width:100%;height:auto');
      document.body.style.backgroundColor = dark ? '#111113' : 'white';
      const labels = [...root.querySelectorAll('g.edgeLabels > g.edgeLabel')];
      const nodes = [...root.querySelectorAll('g.node')];
      const frame = root.getBoundingClientRect();
      const conflicts: string[] = [];
      const strokes = [...root.querySelectorAll<SVGPathElement>('path.flowchart-link')].flatMap(path => {
        const transform = path.getScreenCTM()!;
        const length = path.getTotalLength();
        return Array.from({ length: Math.ceil(length / 3) }, (_, i) =>
          path.getPointAtLength(i * 3).matrixTransform(transform));
      });
      for (const [i, label] of labels.entries()) {
        const a = label.getBoundingClientRect();
        if (a.left < frame.left || a.right > frame.right || a.top < frame.top || a.bottom > frame.bottom) {
          conflicts.push(label.textContent + ' outside SVG');
        }
        if (strokes.some(p => p.x > a.left && p.x < a.right && p.y > a.top && p.y < a.bottom)) {
          conflicts.push(label.textContent + ' / line');
        }
        for (const other of [...nodes, ...labels.slice(i + 1)]) {
          const b = other.getBoundingClientRect();
          if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) {
            conflicts.push(label.textContent + ' / ' + other.textContent);
          }
        }
      }
      return conflicts;
    }, { source: chart.replace('flowchart TD', 'flowchart ' + direction), dark });
    const diagram = page.locator('svg');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    const isWorkers = chart !== source;
    await diagram.screenshot({ path: info.outputPath(`${isWorkers ? 'workers' : 'labels'}-${direction}-${width}.png`) });
    await expect(diagram.locator('g.edgeLabels > g.edgeLabel')).toHaveCount(isWorkers ? 16 : 7);
    await expect(diagram.locator('g.node')).toHaveCount(isWorkers ? 11 : 9);
    if (isWorkers) {
      await expect(diagram.locator('g.edgeLabel').filter({ hasText: '分发' })).toHaveCount(3);
      // Each worker writes to storage and sends an event. All six paths
      // and the independent history lookup must retain their own arrows.
      await expect(diagram.locator('path.flowchart-link[marker-end]')).toHaveCount(16);
    }
    expect(collisions, direction).toEqual([]);
  }
});

const groupedFlows = [
  `flowchart LR
  subgraph F[RPC 发起节点]
    S[单 epoll 线程] --> A[Worker 1] & B[Worker 2] & C[Worker N]
  end
  A & B & C --> T[TCP 网络]
  subgraph R[RPC 接收节点]
    D[单 epoll 线程] --> E[Worker 1] & G[Worker 2] & H[Worker N]
  end
  T --> D`,
  `flowchart LR
  subgraph F[RPC 发起节点]
    A[epoll 线程 1]
    B[epoll 线程 2]
    C[epoll 线程 N]
  end
  A & B & C --> T[RDMA 网络]
  T --> D
  subgraph R[RPC 接收节点]
    D[单 epoll 线程] --> E[Worker 1] & G[Worker 2] & H[Worker N]
  end
  style T fill:#dbeafe,stroke:#2563eb,color:#111
  classDef active fill:#dcfce7,stroke:#16a34a,color:#111
  class A,B,C active`,
  `flowchart TD
  subgraph F[原始数据分布]
    A[节点 A<br/>1月行情]
    B[节点 B<br/>2月行情]
    C[节点 C<br/>3月行情]
  end
  subgraph R[Shuffle 数据交换]
    T[RDMA RPC]
  end
  subgraph P[按证券代码重新分布]
    D[节点 A<br/>证券组 1]
    E[节点 B<br/>证券组 2]
    G[节点 C<br/>证券组 3]
  end
  A & B & C --> T
  T --> D & E & G
  D --> X[本地 Join]
  E --> Y[本地 Join]
  G --> Z[本地 Join]
  style T fill:#dcfce7,stroke:#16a34a,color:#111`,
  `flowchart LR
  S[fdbpy SDK] --> A[IPC 同机通信] & B[Socket 跨机通信] & C[RDMA 跨机通信]
  A & B & C --> T[FeatureDB]
  style C fill:#dcfce7,stroke:#16a34a,color:#111
  style T fill:#dbeafe,stroke:#2563eb,color:#111`,
  `flowchart TD
  subgraph Clients[外部客户端]
    GUI[GUI / Web]
    PY[Python API]
    CPP[C++ API]
  end
  subgraph Cluster[DolphinDB 集群]
    CT[控制节点]
    CN[计算节点]
    D1[数据节点 1]
    D2[数据节点 2]
    D3[数据节点 3]
  end
  GUI & PY & CPP -->|TCP| CN
  CT <-->|内部 RPC| CN
  CN <-->|RDMA RPC| D1 & D2 & D3
  D1 <-->|RDMA RPC| D2
  D2 <-->|RDMA RPC| D3
  style CT fill:#fef3c7,stroke:#d97706,color:#111
  style CN fill:#dbeafe,stroke:#2563eb,color:#111
  classDef active fill:#dcfce7,stroke:#16a34a,color:#111
  class D1,D2,D3 active`,
];

test('Mermaid keeps grouped ports and bidirectional arrows visible', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  for (const dark of [false, true]) {
    await page.setViewportSize({width: dark ? 390 : 1360, height: 900});
    for (const [i, source] of groupedFlows.entries()) {
      const result = await diagram(source, dark);
      const svg = page.locator('svg');
      if (dark) {
        await svg.evaluate(root => root.setAttribute('style', 'background:#111113;max-width:100%;height:auto'));
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      }
      const name = 'rank-' + i + (dark ? '-dark' : '');
      await svg.screenshot({path:info.outputPath(name + '.png')});
      const geometry = await svg.evaluate(root => {
        const labels = [...root.querySelectorAll('g.cluster-label, g.edgeLabel')].map(n => n.getBoundingClientRect());
        const nodes = [...root.querySelectorAll('g.node')].map(n => n.getBoundingClientRect());
        const lines = [...root.querySelectorAll<SVGPathElement>('path.flowchart-link')];
        const collisions = lines.filter(line => {
          const matrix = line.getScreenCTM()!;
          const length = line.getTotalLength();
          for (let i = 0; i < length; i += 2) {
            const {x,y} = line.getPointAtLength(i).matrixTransform(matrix);
            if (labels.some(t => x > t.left - 1 && x < t.right + 1 && y > t.top - 1 && y < t.bottom + 1)) return true;
            if (nodes.some(n => x > n.left + 1 && x < n.right - 1 && y > n.top + 1 && y < n.bottom - 1)) return true;
          }
          return false;
        });
        return {
          collisions: collisions.map(line => line.id),
          twoWay: lines.filter(line => line.hasAttribute('marker-start') && line.hasAttribute('marker-end')).length,
        };
      });
      expect.soft(geometry.collisions, name).toEqual([]);
      expect.soft(result.tips, name).toHaveLength([10,7,9,6,9][i]);
      if (i === 4) {
        expect.soft(geometry.twoWay).toBe(6);
        expect.soft(await svg.locator('g.edgeLabel').allTextContents()).toEqual([...Array(3).fill('TCP'),'内部 RPC',...Array(5).fill('RDMA RPC')]);
      }
      if (!dark) await checkChartExports(page, source, name, info.outputPath(name));
    }
  }
});

test('Mermaid preserves repeated captions across directions and preserves distinct edge meanings', async ({page}) => {
  const diagram = await routeDiagram(page);
  for (const direction of ['TD', 'BT', 'LR', 'RL']) {
    for (const count of [2, 4, 5]) {
      const ids = Array.from({length: count}, (_,i) => 'item' + i);
      const source = ['flowchart ' + direction, 'subgraph inputs', ...ids, 'end', 'subgraph outputs', 'res', 'end',
        ids.join(' & ') + ' -->|ok| res'].join('\n');
      const result = await diagram(source);
      expect.soft(result.tips, source).toHaveLength(count);
      expect.soft(result.detached, source).toEqual([]);
      await expect(page.locator('g.edgeLabel')).toHaveText(Array(count).fill('ok'));
    }
  }
  const different = await diagram('flowchart TD\nsubgraph inputs\nA\nB\nC\nend\nA -->|x| T\nB -->|y| T\nC -.-> T');
  expect(different.tips).toHaveLength(3);
  await expect(page.locator('g.edgeLabel')).toHaveText(['x','y']);
});

const eventpollSource = `flowchart TB
    subgraph EP[内核中的 eventpoll 对象]
        direction LR
        R[红黑树 rbr]
        L[就绪链表 rdllist]
        W[等待队列 wq]
    end

    R --> E1[epitem 1]
    R --> E2[epitem 2]
    R --> E3[epitem 3]

    E1 --> S1[Socket 1]
    E2 --> S2[Socket 2]
    E3 --> S3[Socket 3]

    L -->|引用就绪项| E3
    W --> T[正在睡眠的应用线程]

    style R fill:#dbeafe,stroke:#2563eb,color:#111
    style L fill:#dcfce7,stroke:#16a34a,color:#111
    style W fill:#fef3c7,stroke:#d97706,color:#111
    style E3 fill:#dcfce7,stroke:#16a34a,color:#111
    style S3 fill:#dcfce7,stroke:#16a34a,color:#111`;

const epollSource = `flowchart TB
    subgraph U[用户空间]
        A[DolphinDB 网络线程]
    end

    subgraph K[Linux 内核]
        subgraph EP[epoll 实例]
            B["监听集合 · 红黑树<br/>1、2、3、……、10000"]
            C["就绪链表<br/>3 → 57 → 892"]
        end

        S1[Socket 1]
        S2[Socket 2]
        S3[Socket 3]
        S4[Socket 57]
        S5[Socket 892]
        S6[Socket 10000]

        S3 -->|就绪通知| C
        S4 -->|就绪通知| C
        S5 -->|就绪通知| C
    end

    A -->|epoll_ctl 注册监听| B
    C -->|epoll_wait 返回就绪事件| A

    style B fill:#dbeafe,stroke:#2563eb,color:#111
    style C fill:#dcfce7,stroke:#16a34a,color:#111
    style S3 fill:#dcfce7,stroke:#16a34a,color:#111
    style S4 fill:#dcfce7,stroke:#16a34a,color:#111
    style S5 fill:#dcfce7,stroke:#16a34a,color:#111`;

test('Mermaid separates the labelled reference from the fan-out', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  for (const dark of [false, true]) {
    const {centers, tips} = await diagram(eventpollSource, dark);
    const svg = page.locator('svg');
    if (dark) await svg.evaluate(root => root.setAttribute('style','background:#111113'));
    await svg.screenshot({path:info.outputPath(dark ? 'eventpoll-dark.png' : 'eventpoll.png')});
    expect(centers).toHaveLength(10);
    expect(tips).toHaveLength(8);
    await expect(svg.locator('path[data-id*="_E3_"][marker-end]')).toHaveCount(3);
    expect.soft(await svg.locator('g.edgeLabel').allTextContents()).toEqual(['引用就绪项']);
    expect.soft(await svg.locator('g.edgeLabel rect.background').count()).toBe(0);
    if (!dark) await checkChartExports(page, eventpollSource, 'eventpoll', info.outputPath('eventpoll'));
  }
});

test('Mermaid retains disconnected peers and repeated notifications', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  for (const dark of [false, true]) {
    const {centers, tips, lines} = await diagram(epollSource, dark);
    const svg = page.locator('svg');
    if (dark) await svg.evaluate(root => root.setAttribute('style','background:#111113'));
    await svg.screenshot({path:info.outputPath(dark ? 'epoll-dark.png' : 'epoll.png')});
    expect(centers).toHaveLength(9);
    expect(lines[1]).toBe(2);
    expect(tips).toHaveLength(5);
    await expect(svg.locator('g.edgeLabel')).toHaveText(['就绪通知','就绪通知','就绪通知','epoll_ctl 注册监听','epoll_wait 返回就绪事件']);
    if (!dark) await checkChartExports(page, epollSource, 'epoll', info.outputPath('epoll'));
  }
});

test('Mermaid centers state card text and keeps transition labels off the lines', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const source = `stateDiagram-v2
    state "运行中" as Running
    state "等待网络数据" as Blocked
    state "就绪，等待 CPU" as Ready
    Running --> Blocked : recv 无数据
    Blocked --> Ready : 网络数据到达
    Running --> Ready : 时间片用完
    Ready --> Running : CPU 调度`;
  for (const [name, chart, dark] of [
    ['states', source, false], ['states-dark', source, true],
    ['states-lines', source.replace('运行中','运行中<br/>使用 CPU'), false],
  ] as const) {
    await diagram(chart, dark);
    const svg = page.locator('svg');
    if (dark) await svg.evaluate(root => root.setAttribute('style','background:#111113'));
    await svg.screenshot({path:info.outputPath(name + '.png')});
    const offsets = await svg.locator('g.statediagram-state').evaluateAll(cards => cards.flatMap(card => {
      const rect = card.querySelector('rect.basic')!.getBoundingClientRect();
      const text = card.querySelector('text')!.getBoundingClientRect();
      const rows = [...card.querySelectorAll('text > tspan')];
      return [text.top + text.height / 2 - rect.top - rect.height / 2, ...rows.map(row => {
        const line = row.getBoundingClientRect();
        return line.left + line.width / 2 - rect.left - rect.width / 2;
      })];
    }));
    expect.soft(offsets).toHaveLength(name === 'states-lines' ? 7 : 6);
    for (const d of offsets) expect.soft(Math.abs(d)).toBeLessThan(1);
    await expect(svg.locator('g.edgeLabel')).toHaveCount(4);
    expect.soft(await svg.locator('g.edgeLabel rect.background').count()).toBe(0);
    if (name === 'states') {
      writeFileSync(info.outputPath('states.mmd'), source);
      writeFileSync(info.outputPath('states.svg'), await svg.evaluate(root => new XMLSerializer().serializeToString(root)));
    }
  }
});

test('Mermaid keeps group titles and branch labels readable after changing direction', async ({page}) => {
  const diagram = await routeDiagram(page);
  await page.setViewportSize({width:390, height:780});
  for (const direction of ['TB','BT','LR','RL']) {
    for (const source of [eventpollSource, epollSource]) {
      const {tips} = await diagram(source.replace('TB', direction), true);
      const svg = page.locator('svg');
      expect.soft(tips).toHaveLength(source === epollSource ? 5 : 8);
      const conflicts = await svg.evaluate(root => {
        root.setAttribute('style', 'max-width:100%;height:auto');
        const failures: string[] = [];
        const labels = [...root.querySelectorAll('g.cluster-label, g.edgeLabel, g.node')];
        const obstacles = labels.map(item => item.getBoundingClientRect());
        for (const title of root.querySelectorAll('g.cluster-label')) {
          const frame = title.parentElement!.querySelector('rect')!.getBoundingClientRect();
          const box = title.getBoundingClientRect();
          // Chromium rounds SVG text bounds to CSS pixels on narrow screens.
          if (box.left < frame.left - 1 || box.top < frame.top - 1 || box.bottom > frame.bottom + 1 || box.right > frame.right + 1)
            failures.push(title.textContent + ' outside frame');
        }
        for (const path of root.querySelectorAll<SVGPathElement>('path.flowchart-link')) {
          const matrix = path.getScreenCTM()!;
          const length = path.getTotalLength();
          for (let i = 1; i < length; i += 2) {
            const {x,y} = path.getPointAtLength(i).matrixTransform(matrix);
            const hit = obstacles.findIndex(b => x > b.left + 0.1 && x < b.right - 0.1 && y > b.top + 0.1 && y < b.bottom - 0.1);
            if (hit < 0) continue;
            failures.push(path.id + ' through ' + labels[hit].textContent);
            break;
          }
        }
        return failures;
      });
      expect.soft(conflicts, direction).toEqual([]);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    }
  }
});

test('Mermaid keeps Chinese queue events clear of state transitions', async ({ page }) => {
  const diagram = await routeDiagram(page);
  const source = `stateDiagram-v2
    [*] --> Q : 入队
    Q --> X : 取消成功
    Q --> W : 后台领取
    W --> R : 文件就绪`;
  for (const width of [390, 1152]) {
    await page.setViewportSize({ width, height: 780 });
    await diagram(source, width === 1152);
    const svg = page.locator('svg');
    await expect(svg.locator('g.edgeLabel')).toHaveCount(4);
    const collisions = await svg.evaluate(root => {
      root.setAttribute('style', 'max-width:100%;height:auto');
      const labels = [...root.querySelectorAll('g.edgeLabel')].map(label => ({
        text: label.textContent, box: label.getBoundingClientRect(),
      }));
      const paths = [...root.querySelectorAll<SVGPathElement>('g.edgePaths path')];
      if (paths.length < 4) throw new Error('Missing transition paths');
      const hits = new Set<string | null>();
      for (const path of paths) {
        const matrix = path.getScreenCTM()!;
        const length = path.getTotalLength();
        for (let i = 0; i < length; i++) {
          const { x, y } = path.getPointAtLength(i).matrixTransform(matrix);
          for (const { text, box } of labels) {
            if (x > box.left && x < box.right && y > box.top && y < box.bottom) hits.add(text);
          }
        }
      }
      return [...hits];
    });
    expect.soft(collisions, `${width}px`).toEqual([]);
  }
});

for (const dark of [false, true]) {
  test(`Mermaid visual gallery protects labels, paths and messages in ${dark ? 'dark' : 'light'} mode`, async ({page}, info) => {
    test.setTimeout(90000);
    const diagram = await routeDiagram(page);
    for (const [index, example] of diagramExamples.entries()) {
      const {name, source} = example;
      const result = await diagram(source, dark);
      const svg = page.locator('body > svg');
      const report = await svg.evaluate((root: SVGSVGElement, dark) => {
        document.body.style.background = dark ? '#111113' : '#fff';
        const frame = root.getBoundingClientRect();
        const problems: string[] = [];
        const all = (selector: string) => [...root.querySelectorAll<SVGGraphicsElement>(selector)];
        const text = all('text').filter(t => t.getBoundingClientRect().width && !t.closest('defs'));
        const name = (el: Element) => el.textContent?.trim() || el.id;
        function inside(a: DOMRect, b: DOMRect) {
          return a.left >= b.left - 1 && a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
        }
        for (const [i, item] of text.entries()) {
          const box = item.getBoundingClientRect();
          if (!inside(box, frame)) problems.push('clipped ' + name(item));
          const style = getComputedStyle(item);
          if (style.fill === 'none' || style.visibility !== 'visible' || style.opacity === '0') problems.push('invisible ' + name(item));
          const card = item.closest('g.cluster-label')?.parentElement;
          const shape = item.closest('g.node')?.querySelector('.label-container') ??
            (card ? card.querySelector('rect') : item.parentElement?.querySelector(':scope > rect.actor'));
          if (shape && !inside(box, shape.getBoundingClientRect())) problems.push('outside card ' + name(item));
          for (const other of text.slice(0, i)) {
            const b = other.getBoundingClientRect();
            if (Math.min(b.right, box.right) - Math.max(b.left, box.left) > 2 &&
                Math.min(b.bottom, box.bottom) - Math.max(b.top, box.top) > 2) problems.push(name(item) + ' overlaps ' + name(other));
          }
        }
        for (const label of all('text.loopText, text.messageText, g.architecture-service text')) {
          const box = label.getBoundingClientRect();
          for (const line of all('line.actor-line, .architecture-edges path.edge')) {
            const x = line.getBoundingClientRect().left;
            if (x > box.left && x < box.right && document.elementsFromPoint(x, box.top + box.height / 2).includes(line)) {
              problems.push('line through ' + name(label));
            }
          }
        }
        const obstacles = all('g.edgeLabel, g.cluster-label, g.node text, text.messageText').map(el => {
          const background = el.querySelector('rect.background');
          const style = background && getComputedStyle(background);
          const opaque = style?.opacity === '1' && style.fillOpacity === '1' && style.fill.startsWith('rgb(');
          return {box: el.getBoundingClientRect(), label: name(el),
            backing: opaque && el.matches('g.edgeLabel') ? background!.getBoundingClientRect() : null,
            link: el.querySelector('g.label')?.getAttribute('data-id')};
        });
        const messages = all('.messageLine0, .messageLine1');
        const actors = all('line.actor-line');
        const participant = (x: number) => actors.find(actor =>
          Math.abs(actor.getBoundingClientRect().left - x) < 20)?.dataset.id;
        const exchanges = (messages as SVGGeometryElement[]).map(line => {
          const at = (len: number) => participant(line.getPointAtLength(len).matrixTransform(line.getScreenCTM()!).x);
          return [at(0), at(line.getTotalLength())];
        });
        const nodes = all('g.node');
        for (const [index, node] of nodes.entries()) {
          const box = node.getBoundingClientRect();
          for (const other of nodes.slice(0, index)) {
            const b = other.getBoundingClientRect();
            if (box.left < b.right && b.left < box.right && box.top < b.bottom && b.top < box.bottom)
              problems.push('overlapping nodes ' + name(node) + ' and ' + name(other));
          }
        }
        const shapes = all('g.node .label-container').flatMap(shape => {
          if (!(shape instanceof SVGGeometryElement)) return [];
          return [{shape, bounds: shape.getBoundingClientRect(), inverse: shape.getScreenCTM()!.inverse()}];
        });
        for (const path of [...all('path.flowchart-link'), ...messages] as SVGGeometryElement[]) {
          const length = path.getTotalLength();
          const matrix = path.getScreenCTM()!;
          for (let i = 0; i <= length; i += 2) {
            const {x,y} = path.getPointAtLength(i).matrixTransform(matrix);
            const hit = obstacles.find(({box}) => x > box.left + 1 && x < box.right - 1 && y > box.top + 1 && y < box.bottom - 1);
            const crossed = shapes.find(({shape, bounds, inverse}) => x > bounds.left && x < bounds.right && y > bounds.top
              && y < bounds.bottom && shape.isPointInFill(new DOMPoint(x, y).matrixTransform(inverse)));
            if (crossed && i > 2 && i < length - 2) {
              problems.push(path.id + ' crosses ' + name(crossed.shape.closest('g.node')!));
              break;
            }
            if (hit) {
              // A label may mask its own line only where the backing is opaque.
              const cover = hit.backing;
              if (cover && hit.link === path.dataset.id && x >= cover.left && x <= cover.right
                && y >= cover.top && y <= cover.bottom) continue;
              problems.push(path.id + ' through ' + hit.label);
              break;
            }
          }
        }
        const captions = all('text.messageText').map(name).join('');
        const serviceCount = all('g.architecture-service').length;
        const links = all('g.architecture-edges path.edge').length;
        return {problems, exchanges, messages: messages.length, captions, serviceCount, links};
      }, dark);
      if ('nodes' in example) {
        expect.soft(result.tips, name).toHaveLength(result.count - ('undirected' in example ? example.undirected : 0));
        expect.soft(result.centers, name).toHaveLength(example.nodes);
        if ('edges' in example) {
          expect.soft(result.edges.sort(), name).toEqual(example.edges.split(' ').sort());
          expect.soft(result.detached, name).toEqual([]);
        } else expect.soft(result.tips, name).toHaveLength(example.tips);
      }
      if (name === '分块存储与多副本') {
        await expect(svg.locator('g.edgeLabel').filter({hasText: '多副本'})).toHaveCount(2);
        await expect(svg.locator('g.edgeLabel').filter({hasText: '记录每个 Block 的位置和副本'})).toHaveCount(4);
      }
      if ('dependencies' in example) {
        expect.soft(result.count, name).toBe(example.dependencies);
        await expect(svg.locator('path[data-id^="L_SCHED_API_"][marker-end]')).toHaveCount(3);
        const labels = await svg.locator('g.edgeLabel').allTextContents();
        expect.soft(labels.sort(), name).toEqual([
          '写入期望状态', '存储', '查询未调度 Pod', '绑定到节点', 'watch Pod 变化', '启动/停止容器', '持续对比期望vs实际',
        ].sort());
        await expect(svg.locator('g.node').filter({hasText:'kube-proxy'})).toHaveCount(1);
      }
      if ('messages' in example) {
        const captions = source.split('\n').flatMap(line => line.match(/^\s*\w+-+[^:]+:\s*(.+)$/)?.[1] ?? []).join('').replaceAll('<br/>', '');
        await expect(svg.locator('text.actor').first()).toHaveCSS('font-size', '16px');
        await expect(svg.locator('text.messageText').first()).toHaveCSS('font-size', '14px');
        if (/^\s*Note /im.test(source)) {
          await expect(svg.locator('text.noteText').first()).toHaveCSS('font-size', '14px');
        }
        const exchanges = source.split('\n').flatMap(line => {
          const message = line.match(/^\s*(\w+)-+[^\w:]+(\w+):/);
          return message ? [[message[1], message[2]]] : [];
        });
        expect.soft(report.exchanges, name).toEqual(exchanges);
        expect.soft(report.messages, name).toBe(example.messages);
        expect.soft(report.captions, name).toBe(captions);
      }
      if ('services' in example) {
        expect.soft(report.serviceCount, name).toBe(example.services);
        expect.soft(report.links, name).toBe('links' in example ? example.links : example.services - 1);
      }
      expect.soft(report.problems, name).toEqual([]);
      await svg.screenshot({path:info.outputPath(`sample-${index}.png`)});
      writeFileSync(info.outputPath(`sample-${index}.svg`), await svg.evaluate(root => new XMLSerializer().serializeToString(root)));
    }
  });
}

// An <img> hides the SVG text tree. Isolate its styles and let the browser
// apply the viewBox and any nested transforms at the actual image dimensions.
async function nodeFontSizes(image: Locator) {
  return image.evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    const xml = await (await fetch(img.src)).text();
    const svg = new DOMParser().parseFromString(xml, 'image/svg+xml').documentElement;
    const host = document.createElement('div');
    host.style.cssText = 'position:fixed;visibility:hidden;inset:0;overflow:hidden';
    host.attachShadow({mode:'closed'}).append(svg);
    document.body.append(host);
    try {
      const {width, height} = img.getBoundingClientRect();
      svg.style.width = width + 'px';
      svg.style.height = height + 'px';
      const labels = [...svg.querySelectorAll<SVGTextElement>('g.node text')].filter(t => t.textContent?.trim());
      if (!labels.length) throw Error('Flowchart is missing node text');
      const median = (values: number[]) => values.sort((a,b) => a-b)[Math.floor(values.length / 2)];
      const fonts = labels.map(t => parseFloat(getComputedStyle(t).fontSize));
      const displayed = labels.map((t, i) => {
        const {c, d} = t.getScreenCTM()!;
        return fonts[i] * Math.hypot(c, d);
      });
      const nodeWeight = median(labels.map(label => Number(getComputedStyle(label.querySelector('tspan[font-weight]') ?? label).fontWeight)));
      const edge = svg.querySelector<SVGTextElement>('g.edgeLabel text');
      const edgePx = edge && parseFloat(getComputedStyle(edge).fontSize) * edge.getScreenCTM()!.d;
      return {sourcePx: median(fonts), displayedPx: median(displayed), nodeWeight, edgePx};
    } finally {
      host.remove();
    }
  });
}

async function checkMobileFlowcharts(page: Page, images: Locator, output: string) {
  const samples: {
    number: number; name: string; sourcePx: number; displayedPx: number; detailPx?: number;
  }[] = [];
  for (const [index, example] of diagramExamples.entries()) {
    if (!example.source.startsWith('flowchart ')) continue;
    const sizes = await nodeFontSizes(images.nth(index));
    expect.soft(sizes.displayedPx, example.name).toBeGreaterThanOrEqual(15);
    expect.soft(sizes.nodeWeight, example.name).toBeGreaterThanOrEqual(550);
    samples.push({number: index + 1, name: example.name, ...sizes});
  }
  // Exercise the full-image preview for complex and compact flows.
  const smallest = samples.reduce((a,b) => a.displayedPx < b.displayedPx ? a : b);
  for (const name of new Set([smallest.name, '边缘网关与三级服务', '跨组调用与返回', '冷链配送与质检回流', '双向对账与旁路核销', '旁路与降级'])) {
    const sample = samples.find(s => s.name === name)!;
    if (name === '旁路与降级') expect(sample.displayedPx).toBeCloseTo(sample.sourcePx, 1);
    const figure = page.locator('figure.mermaid-diagram').nth(sample.number - 1);
    const ends = await figure.locator('.mermaid-flow-scroll').evaluate(viewport => {
      const img = viewport.querySelector('img')!;
      const bounds = viewport.getBoundingClientRect();
      viewport.scrollLeft = viewport.scrollWidth;
      const right = img.getBoundingClientRect().right;
      viewport.scrollLeft = 0;
      return {left: img.getBoundingClientRect().left >= bounds.left - 1, right: right <= bounds.right + 1};
    });
    expect(ends, name).toEqual({left:true, right:true});
    await images.nth(sample.number - 1).click({position:{x:1,y:1}});
    const preview = page.getByRole('dialog', {name:'图片预览 · Mermaid 图表'});
    const img = preview.getByRole('img');
    await expect(img).toBeVisible();
    let detail = await nodeFontSizes(img);
    for (let i = 0; i < 16 && detail.displayedPx < sample.sourcePx - 0.1; i++) {
      await page.keyboard.press('=');
      detail = await nodeFontSizes(img);
    }
    sample.detailPx = detail.displayedPx;
    expect(sample.detailPx, name).toBeGreaterThanOrEqual(sample.sourcePx - 0.1);
    const reachable = await preview.getByLabel('图片预览区域').evaluate(stage => {
      const style = getComputedStyle(stage);
      if (stage.scrollWidth > stage.clientWidth && !['auto','scroll'].includes(style.overflowX)) return false;
      if (stage.scrollHeight > stage.clientHeight && !['auto','scroll'].includes(style.overflowY)) return false;
      stage.scrollTo(stage.scrollWidth, stage.scrollHeight);
      const image = stage.querySelector('img')!.getBoundingClientRect();
      const bounds = stage.getBoundingClientRect();
      return image.right <= bounds.right + 1 && image.bottom <= bounds.bottom + 1;
    });
    expect(reachable, name).toBe(true);
    await page.keyboard.press('Escape');
    await expect(preview).toBeHidden();
  }
  writeFileSync(output, JSON.stringify(samples, null, 2));
}

test('Mermaid gallery fits the conversation at desktop and mobile widths after a theme switch', async ({page}, info) => {
  test.setTimeout(120_000);
  const dir = join(process.cwd(), 'dashboard/.test-data/mermaid-gallery');
  mkdirSync(dir, {recursive:true});
  try {
    const content = diagramExamples.map(({source}) => '```mermaid\n' + source + '\n```').join('\n\n');
    writeFileSync(join(dir, 'gallery.tsx'), `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {ConversationMarkdown} from '../../src/components/ConversationMarkdown';
      import '../../src/index.css';
      import '../../src/components/SessionConversation.css';
      createRoot(document.getElementById('root')).render(
        <ConversationMarkdown content={${JSON.stringify(content)}} messageId="gallery" projectId={null} onNavigate={()=>{}}/>
      );`);
    await page.route('**/gallery', route => route.fulfill({contentType:'text/html', body:`<!doctype html>
      <html data-theme="light"><head><script type="module">
        import RefreshRuntime from '/@react-refresh';
        RefreshRuntime.injectIntoGlobalHook(window);
        window.$RefreshReg$=()=>{};
        window.$RefreshSig$=()=>type=>type;
        window.__vite_plugin_react_preamble_installed__=true;
      </script></head><body><main id="root" class="session-chat-message session-chat-message-final" style="max-width:940px;margin:auto"></main>
      <script type="module" src="/@fs${join(dir, 'gallery.tsx')}"></script></body></html>`}));
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'clipboard', {value: {
        writeText: async (text: string) => { document.body.dataset.copied = text; },
      }});
    });
    await page.goto('/gallery');
    const images = page.locator('figure.mermaid-diagram img');
    let previous: string[] = [];
    for (const theme of ['light','dark']) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await expect.poll(() => images.evaluateAll((items: HTMLImageElement[], old) =>
        items.filter(img => img.naturalWidth && !old.includes(img.src)).length, previous), {timeout:30000}).toBe(diagramExamples.length);
      previous = await images.evaluateAll((items: HTMLImageElement[]) => items.map(img => img.src));
      for (const width of [1280, 390, 320]) {
        await page.setViewportSize({width, height:width === 390 ? 844 : 800});
        // A resize can replace chart images. Inspect cards and their current
        // images in one DOM snapshot and wait for every replacement to load.
        await expect.poll(() => page.evaluate(names => {
          const figures = document.querySelectorAll('figure.mermaid-diagram');
          return names.filter((_, index) => {
            const figure = figures[index];
            const img = figure?.querySelector('img');
            if (!img?.naturalWidth) return true;
            const rect = img.getBoundingClientRect();
            const scroll = figure.querySelector('.mermaid-flow-scroll');
            const visible = scroll?.getBoundingClientRect() ?? rect;
            const toolbar = figure.querySelector('.mermaid-diagram-actions')!.getBoundingClientRect();
            const distorted = Math.abs(rect.height - rect.width * img.naturalHeight / img.naturalWidth) > 1;
            if (figure.hasAttribute('data-flow') && innerWidth < 768) {
              if (!scroll || getComputedStyle(scroll).overflowX !== 'auto' || rect.width !== img.naturalWidth) return true;
            }
            return visible.width < 1 || distorted || visible.left < 0 || visible.right > toolbar.left || toolbar.right > innerWidth;
          });
        }, diagramExamples.map(example => example.name)), {message: `${theme} ${width}`}).toEqual([]);
        if (width === 1280) {
          const sample = images.nth(diagramExamples.findIndex(item => item.name === '资源感知与工作记忆'));
          const {sourcePx, displayedPx} = await nodeFontSizes(sample);
          await sample.screenshot({path: info.outputPath(theme + '-agent.png')});
          expect(displayedPx).toBeCloseTo(sourcePx, 1);
        }
        if (width === 390) await checkMobileFlowcharts(page, images, info.outputPath(theme + '-390-fonts.json'));
        await page.locator('#root').screenshot({path: info.outputPath(`${theme}-${width}.png`)});
      }
      const kubernetes = diagramExamples.findIndex(example => 'dependencies' in example);
      const figure = page.locator('figure.mermaid-diagram').nth(kubernetes);
      await page.evaluate(() => { delete document.body.dataset.copied; });
      await figure.getByRole('button', {name:/^(复制源码|已复制)$/}).click();
      expect((await page.locator('body').getAttribute('data-copied'))?.trim()).toBe(diagramExamples[kubernetes].source);
      await figure.getByRole('button', {name:'查看源码'}).click();
      expect((await figure.locator('code').textContent())?.trim()).toBe(diagramExamples[kubernetes].source);
      await figure.getByRole('button', {name:'收起源码'}).click();
      for (const name of ['嵌套服务与独立通道', '重试与退出', '跨列异步消息', '服务组与共享存储', '常驻进程与任务记录', '两组进程访问同一服务器', '跨组调用与返回', '并行发起与定向返回']) {
        const index = diagramExamples.findIndex(example => example.name === name);
        await page.locator('figure.mermaid-diagram').nth(index).getByRole('button', {name:'放大 Mermaid 图表'}).click();
        const preview = page.getByRole('dialog', {name:'图片预览 · Mermaid 图表'});
        await expect(preview).toBeVisible();
        const enlarged = preview.getByRole('img');
        await expect(enlarged).toBeVisible();
        const before = await enlarged.boundingBox();
        await page.keyboard.press('=');
        await expect.poll(async () => (await enlarged.boundingBox())!.width).toBeGreaterThan(before!.width);
        await page.keyboard.press('Escape');
        await expect(preview).toBeHidden();
      }
    }
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
});

test('Mermaid preserves styled edges, implicit group members and repeated labelled actions', async ({page}) => {
  const diagram = await routeDiagram(page);
  const base = 'flowchart TD\nsubgraph Group\nA[输入]\nB[输出]\nA --> B\nend\nA -->|同步| B';
  for (const [source, count] of [
    [base, 2],
    [base + '\nlinkStyle 0 stroke:red', 2],
    [base.replace('A[输入]\nB[输出]\n', ''), 2],
    [base.replace('A --> B', 'A -.-> B'), 2],
    [base + '\nA -->|同步| B', 3],
    [base.replace('A -->|同步| B', 'B -->|同步| A'), 2],
  ] as const) {
    const result = await diagram(source);
    expect.soft(result.count, source).toBe(count);
    expect.soft(result.centers, source).toHaveLength(2);
  }
});


for (const name of ['服务组与共享存储','常驻进程与任务记录','两组进程访问同一服务器','跨组调用与返回','分块存储与多副本','研发审批公开与执行']) {
  test('Mermaid preserves labelled dependencies and export in ' + name, async ({page}, info) => {
    const diagram = await routeDiagram(page);
    const sample = diagramExamples.find(e => e.name === name)!;
    if (!('tips' in sample)) throw new Error('Missing arrow count for ' + name);
    for (const direction of ['TD','BT','LR','RL']) {
      const source = sample.source.replace(/^flowchart \w+/, 'flowchart ' + direction);
      const result = await diagram(source, direction === 'BT', direction === 'RL' ? 1.25 : 1);
      expect(result.tips).toHaveLength(sample.tips);
      const svg = page.locator('body > svg');
      const orphanLabels = await svg.evaluate(root => {
        const links = new Set([...root.querySelectorAll('path.flowchart-link')].map(p => p.getAttribute('data-id')));
        return [...root.querySelectorAll('g.edgeLabel g.label')].filter(n => !links.has(n.getAttribute('data-id'))).map(n => n.textContent);
      });
      expect(orphanLabels).toEqual([]);
      if (direction === 'TD') await checkChartExports(page, source, name, info.outputPath(name));
    }
  });
}

test('Mermaid keeps distinct parallel operations on unfamiliar graphs', async ({page}) => {
  const diagram = await routeDiagram(page);
  for (const direction of ['TB','BT','LR','RL']) {
    const prefix = 'flowchart ' + direction + '\n';
    await diagram(prefix + 'A -->|读取| B\nA -->|写入| B\nA -->|发布| C\nB --> D\nC --> D');
    const calls = page.locator('path.flowchart-link[data-id^="L_A_B_"][marker-end]');
    await expect(calls).toHaveCount(2);
    // These graphs have no service groups, common node names or fixed card sizes.
    for (const graph of [
      'a --> b & c\nb --> d & e\nc --> f & g\nd --> f\ng --> e\ne --> a\nb --> g',
      'a --> h & f\nb --> g & f\nc --> d & h\nf --> d\nd --> g\ne --> b & c\na --> c',
    ]) {
      const result = await diagram(prefix + graph);
      expect(result.detached).toEqual([]);
      expect(result.tips).toHaveLength(result.count);
    }
  }
});

test('Mermaid keeps grouped routes connected with bypass and feedback', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  for (const direction of ['TD','BT','LR','RL']) {
    const source = `flowchart ${direction}
      subgraph S[接入]
        a --> b & c
      end
      subgraph T[运行]
        d --> e --> f
      end
      b --> d
      c --> f
      c --> e
      a --> f
      f -->|结果| a`;
    const result = await diagram(source);
    expect(result.count).toBe(9);
    expect(result.tips).toHaveLength(9);
    const svg = page.locator('body > svg');
    await svg.screenshot({path:info.outputPath('bypass-' + direction + '.png')});
    expect(result.detached).toEqual([]);
    await expect(svg.locator('g.edgeLabel')).toHaveText('结果');
  }
});

test('Mermaid returns to the selected caller', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const source = diagramExamples.find(e => e.name === '并行发起与定向返回')!.source;
  for (const [kind, chart] of [
    ['selection', source],
    ['variant', source.replace('仅返回给Runner 2', '授权').replaceAll('轮询', '验证').replace('DDB匹配Runner身份', '允许访问')
      .replace('Q -->|查询|', 'X[服务器E<br/>Runner 4] -->|验证| Q\n    Q -->|查询|')],
  ]) {
    const result = await diagram(chart);
    const svg = page.locator('body > svg');
    await svg.screenshot({path:info.outputPath(kind + '.png')});
    expect(result.tips).toHaveLength(kind === 'selection' ? 9 : 10);
    expect(result.edges).toContain('QC');
    expect(result.edges).toContain('CQ');
    await expect(svg.locator('path[data-id^="L_Q_C_"][marker-end]')).toHaveCount(1);
    await checkChartExports(page, chart, kind, info.outputPath(kind));
  }
});

const batchBars = diagramExamples.find(sample => sample.name === '批次通过量')!.source;
const batchPie = diagramExamples.find(sample => sample.name === '复核比例')!.source;

test('Mermaid batch bars use a zero baseline, sparse ticks and exact values', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  await diagram(batchBars);
  const svg = page.locator('body > svg');
  await svg.screenshot({path:info.outputPath('bar.png')});
  expect((await svg.boundingBox())!.height).toBeLessThanOrEqual(290);
  await expect(svg.locator('.value')).toHaveText(['190','230','150']);
  await expect(svg.locator('.tick')).toHaveText(['0','50','100','150','200','250']);
  const heights = await svg.locator('.bar').evaluateAll(items => items.map(item => item.getBoundingClientRect().height));
  expect(heights[0] / heights[1]).toBeCloseTo(190/230, 4);
  expect(heights[2] / heights[1]).toBeCloseTo(150/230, 4);
  expect((await svg.locator('.bar').first().boundingBox())!.width).toBeLessThanOrEqual(64);
  await checkChartExports(page, batchBars, '通过量', info.outputPath('bar'));
  await diagram('xychart\n x-axis [甲, 乙, 丙, 丁]\n bar [0, 0.25, 1.125, 2]', true);
  await expect(svg.locator('.value')).toHaveText(['0','0.25','1.125','2']);
  await diagram('xychart horizontal\n x-axis [甲, 乙, 丙]\n bar [-20, 0, 15]');
  await expect(svg.locator('.value')).toHaveText(['-20','0','15']);
  const bounds = await svg.locator('.bar').evaluateAll(items=>items.map(item=>item.getBoundingClientRect()));
  expect(bounds[0].right).toBeCloseTo(bounds[2].left, 3);
  expect(bounds[1].width).toBe(0);
});

test('Mermaid pie pairs each amount and share with its slice, including sub-percent values', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  await diagram(batchPie);
  const svg = page.locator('body > svg');
  await svg.screenshot({path:info.outputPath('pie.png')});
  expect((await svg.boundingBox())!.height).toBeLessThanOrEqual(260);
  const rows = svg.locator('.legend');
  await expect(rows).toHaveText([/通过\s*570\s*95%/,/待复核\s*30\s*5%/]);
  const colors = await svg.locator('.pieCircle').evaluateAll(items => items.map(item => getComputedStyle(item).fill));
  expect(new Set(colors).size).toBe(2);
  expect(await rows.locator('rect').evaluateAll(items => items.map(item => getComputedStyle(item).fill))).toEqual(colors);
  await checkChartExports(page, batchPie, '复核', info.outputPath('pie'));
  await diagram('pie\n title 小比例\n "甲": 999\n "乙": 1\n "丙": 0', true);
  await expect(svg.locator('.pieCircle')).toHaveCount(2);
  await expect(rows).toHaveText([/甲\s*99.9%/,/乙\s*0.1%/,/丙\s*0%/]);
});

test('Mermaid shared themes distinguish series and keep reference labels legible', async ({page}) => {
  const diagram = await routeDiagram(page);
  const svg = page.locator('body > svg');
  for (const dark of [false, true]) {
    for (const name of ['雷达图','目录树','报文','甘特图','横向条形图','折线图','矩形树图','韦恩图','事件建模','Wardley地图','Cynefin决策框架']) {
      await diagram(diagramExamples.find(sample => sample.name === name)!.source, dark);
      const frame = (await svg.boundingBox())!;
      expect.soft(frame.width, name).toBeLessThanOrEqual(860);
      expect.soft(frame.height, name).toBeLessThanOrEqual(445);
      if (name === 'Cynefin决策框架') {
        await expect(svg.locator('.cynefinConfusion')).toHaveCSS('fill-opacity', '1');
      }
      if (name === '事件建模') {
        const lane = svg.locator('.em-swimlane rect').first();
        await expect(lane).toHaveCSS('fill', dark ? 'rgb(28, 41, 59)' : 'rgb(238, 245, 255)');
      }
      if (name === '雷达图') {
        const colors = await svg.locator('path[class^="radarCurve-"]').evaluateAll(items => items.map(el=>getComputedStyle(el).stroke));
        expect.soft(colors).toHaveLength(2);
        expect.soft(colors.every(c => {
          const rgb = c.match(/\d+/g)!.map(Number);
          return Math.max(...rgb) - Math.min(...rgb) > 60;
        })).toBe(true);
      }
      if (name === '横向条形图') {
        const widths = await svg.locator('.bar').evaluateAll(items => items.map(item => item.getBoundingClientRect().width));
        expect.soft(widths[0] / widths[2]).toBeCloseTo(3 / 7, 4);
      }
      if (dark) {
        const faded = await svg.locator('.treeView-node-label,.packetByte,.radarAxisLabel,.venn-circle text,.wardley-node-label,.cynefinDomainLabel').evaluateAll(items =>
          items.filter(item => Math.max(...getComputedStyle(item).fill.match(/\d+/g)!.map(Number)) < 150).map(item => item.textContent));
        expect.soft(faded).toEqual([]);
      }
    }
  }
});

test('Batch charts reflow in chat and Markdown preview and export at full resolution', async ({page}, info) => {
  const dir = join(process.cwd(), 'dashboard/.test-data/batch-charts');
  mkdirSync(dir, {recursive:true});
  try {
    const content = [batchBars,batchPie].map(source => '```mermaid\n' + source + '\n```').join('\n\n');
    const fixture = join(dir, 'charts.tsx');
    writeFileSync(fixture, `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {ConversationMarkdown} from '../../src/components/ConversationMarkdown';
      import {MarkdownDocument} from '../../src/components/MarkdownContent';
      import '../../src/index.css';
      const content = ${JSON.stringify(content)};
      createRoot(document.getElementById('root')).render(<>
        <section id="chat" className="session-chat-message session-chat-message-final">
          <ConversationMarkdown content={content} messageId="chart" projectId={null} onNavigate={()=>{}}/>
        </section>
        <section id="preview"><MarkdownDocument content={content}/></section>
      </>);`);
    await page.route('**/batch-charts',route=>route.fulfill({contentType:'text/html',body:`<!doctype html>
      <html data-theme="light"><script type="module">
        import RefreshRuntime from '/@react-refresh';
        RefreshRuntime.injectIntoGlobalHook(window);
        window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;
        window.__vite_plugin_react_preamble_installed__=true;
      </script><body><main id="root" style="max-width:860px;margin:auto"></main>
      <script type="module" src="/@fs${fixture}"></script></body></html>`}));
    await page.goto('/batch-charts');
    const images = page.locator('figure.mermaid-diagram img');
    for (const theme of ['light','midnight']) {
      const old = await images.evaluateAll((imgs:HTMLImageElement[])=>imgs.map(img=>img.src));
      await page.evaluate(theme => {document.documentElement.dataset.theme=theme;}, theme);
      if (theme !== 'light') await expect.poll(()=>images.evaluateAll((imgs: HTMLImageElement[],old)=>
        imgs.filter(i=>!old.includes(i.src)).length,old)).toBe(4);
      for (const width of [1100,320,390]) {
        await page.setViewportSize({width,height:850});
        await expect.poll(()=>images.evaluateAll((items:HTMLImageElement[], desktop) =>
          items.filter(img => img.naturalWidth && (desktop ? img.naturalWidth > 420 : img.naturalWidth <= 360)).length,
          width===1100)).toBe(4);
        for (const id of ['chat','preview']) {
          await page.locator('#'+id).screenshot({path:info.outputPath(id+'-'+theme+'-'+width+'.png')});
        }
        const reports = await images.evaluateAll(async (imgs:HTMLImageElement[])=>Promise.all(imgs.map(async img=>{
          const frame=document.createElement('iframe');
          frame.style.cssText='position:fixed;left:-10000px;top:0;border:none';
          frame.width=String(img.naturalWidth);frame.height=String(img.naturalHeight);
          frame.src=img.src;
          const loaded=new Promise(resolve=>frame.onload=resolve);
          document.body.append(frame);
          try {
            await loaded;
            const svg=frame.contentDocument!.documentElement;
            const labels=[...svg.querySelectorAll('text')].map(t=>t.getBoundingClientRect());
            const clipped=labels.some(t=>t.left<0||t.top<0||t.right>img.naturalWidth||t.bottom>img.naturalHeight);
            const overlaps=labels.some((a,i)=>labels.slice(0,i).some(b=>
              Math.min(a.right,b.right)>Math.max(a.left,b.left)&&Math.min(a.bottom,b.bottom)>Math.max(a.top,b.top)));
            return {clipped,overlaps, fits:img.getBoundingClientRect().right<=innerWidth};
          } finally {frame.remove();}
        })));
        expect(reports).toEqual(Array(4).fill({clipped:false,overlaps:false,fits:true}));
        for (const [index,source] of [batchBars,batchPie].entries()) {
          const img=images.nth(index);
          const files=await img.evaluate(async (image:HTMLImageElement,source)=>{
            const path='/src/lib/image-export.ts';
            const {imageExportBlob}=await import(path);
            const input={src:image.src,name:'chart',mimeType:'image/svg+xml',mermaidSource:source};
            const files: Record<string,string>={};
            for(const format of ['svg','png','pdf']) {
              const blob=await imageExportBlob(input,format);
              const bytes=new Uint8Array(await blob.arrayBuffer());
              let binary='';
              for(const value of bytes) binary+=String.fromCharCode(value);
              files[format]=btoa(binary);
            }
            return {files,width:image.naturalWidth,height:image.naturalHeight};
          },source);
          for(const [format,data] of Object.entries(files.files)) {
            const bytes=Buffer.from(data,'base64');
            if(format==='png') expect([bytes.readUInt32BE(16),bytes.readUInt32BE(20)]).toEqual([files.width*2,files.height*2]);
            if(format==='pdf') expect(bytes.subarray(0,5).toString()).toBe('%PDF-');
            if(format==='svg') expect(bytes.toString()).toContain(index===0?'>230<':'>95%<');
            writeFileSync(info.outputPath((index===0?'bar':'pie')+'-'+theme+'-'+width+'.'+format),bytes);
          }
        }
      }
      for (let i=0;i<2;i++) {
        await images.nth(i).click();
        const preview=page.getByRole('dialog',{name:'图片预览 · Mermaid 图表'});
        const enlarged=preview.getByRole('img');
        await expect(enlarged).toBeVisible();
        const before=await enlarged.boundingBox();
        await page.keyboard.press('=');
        await expect.poll(async()=>(await enlarged.boundingBox())!.width).toBeGreaterThan(before!.width);
        await page.keyboard.press('Escape');
      }
    }
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});

test('Mermaid keeps the feedback separate from the fork', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const original = diagramExamples.find(e => e.name === '协作与工具反馈')!.source;
  for (const [direction, source, branches] of [
    ['TD', original, 'BCDE'],
    ['TB', 'flowchart TB\nA --> B & C & D & E & J & K\nB & C & D & E & J & K --> F --> G --> H --> I --> F', 'BCDEJK'],
    ['BT', 'graph BT\nA --> B & C & D\nB & C & D --> F --> G --> H --> I --> F', 'BCD'],
    ['LR', 'graph LR\nA --> B & C\nB & C --> F --> G --> H --> I --> F', 'BC'],
    ['RL', 'graph RL\nA --> B & C & D & E & J\nB & C & D & E & J --> F --> G --> H --> I --> F', 'BCDEJ'],
  ]) {
    const result = await diagram(source, direction === 'BT', direction === 'LR' ? 1.25 : 1);
    const svg = page.locator('svg').first();
    await svg.screenshot({path:info.outputPath(direction + '.png')});
    expect(result.tips).toHaveLength(2 * branches.length + 4);
    expect(result.detached).toEqual([]);
    expect(result.crossings).toBe(0);
    await expect(svg.locator('path[data-id^="L_I_F_"]')).toHaveAttribute('d', /Q/);
  }
});

test('Mermaid preserves independent return targets', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const original = diagramExamples.find(e => e.name === '效率提升与两种结果')!.source;
  for (const direction of ['TD', 'BT', 'LR', 'RL']) {
    const dual = direction !== 'TD';
    const source = original.replace('flowchart TD', 'flowchart ' + direction) + (dual ? '\nI --> G' : '');
    const result = await diagram(source, direction === 'BT', direction === 'LR' ? 1.25 : 1);
    const svg = page.locator('body > svg');
    await svg.screenshot({path: info.outputPath('columns-' + direction + '.png')});
    expect.soft(result.detached).toEqual([]);
    expect.soft(result.crossings).toBe(0);
    expect.soft(result.lines.every(n => n === 1)).toBe(true);
    expect(result.edges.filter(edge => edge === 'IG' || edge === 'FB').sort()).toEqual(dual ? ['FB','IG'] : ['FB']);
  }
});

test('Mermaid preserves nested forks, unequal joins and independent exits without inventing links', async ({page}) => {
  const diagram = await routeDiagram(page);
  for (const [graph, edges] of [
    ['A --> B & C\nB --> D & E\nC --> F --> G\nD --> H --> J --> D', 'AB AC BD BE CF FG DH HJ JD'],
    ['A --> B & C\nB --> D --> E\nC --> E\nE --> F --> G --> E', 'AB AC BD DE CE EF FG GE'],
    ['A --> B & C & D\nB --> E\nC --> F --> G --> H\nD --> I', 'AB AC AD BE CF FG GH DI'],
  ] as const) {
    const result = await diagram('flowchart TD\n' + graph);
    expect.soft(result.edges.sort(), graph).toEqual(edges.split(' ').sort());
    expect.soft(result.detached, graph).toEqual([]);
    expect.soft(result.crossings, graph).toBe(0);
  }
});

test('Mermaid keeps a single closed cycle on axis with one outer return in every direction', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const original = diagramExamples.find(e => e.name === '单列任务闭环')!.source;
  for (const direction of ['TD', 'BT', 'LR', 'RL']) {
    const source = original.replace('flowchart TD', 'flowchart ' + direction);
    const result = await diagram(source, direction === 'BT', direction === 'LR' ? 1.25 : 1);
    const svg = page.locator('body > svg');
    await svg.screenshot({path: info.outputPath('cycle-' + direction + '.png')});
    expect.soft(result.edges.sort(), direction).toEqual(['AB','BC','CD','DE','EF','FG','GH','HA']);
    expect.soft(result.tips, direction).toHaveLength(8);
    expect.soft(result.detached, direction).toEqual([]);
    expect.soft(result.crossings, direction).toBe(0);
    const axis = direction === 'LR' || direction === 'RL' ? 'y' : 'x';
    const along = axis === 'x' ? 'y' : 'x';
    const sign = direction === 'BT' || direction === 'RL' ? -1 : 1;
    const centers = result.centers.map(p => p[axis]);
    expect.soft(Math.max(...centers) - Math.min(...centers), direction).toBeLessThan(0.1);
    const paths = await svg.locator('path.flowchart-link').evaluateAll(paths => paths.map(path => ({
      back: path.getAttribute('data-id')!.startsWith('L_H_A_'),
      points: JSON.parse(atob(path.getAttribute('data-points')!)) as {x:number; y:number}[],
    })));
    const forward = paths.filter(p => !p.back);
    expect.soft(forward.map(p => p.points.length), direction).toEqual([2,2,2,2,2,2,2]);
    expect.soft(forward.every(({points:[a,b]}) => Math.abs(a[axis]-b[axis]) < 0.1 &&
      sign * (b[along]-a[along]) > 0), direction).toBe(true);
    const loop = paths.find(p => p.back)!.points;
    const outside = axis === 'x' ? -1 : 1;
    expect.soft(outside * (loop[1][axis] - loop[0][axis]), direction).toBeGreaterThanOrEqual(24);
    expect.soft(outside * (loop.at(-2)![axis] - loop.at(-1)![axis]), direction).toBeGreaterThanOrEqual(24);
    expect.soft(sign * (loop.at(-1)![along] - loop[0][along]), direction).toBeLessThan(0);
  }
});

test('Mermaid keeps partial joins and terminal branches distinct from perimeter returns', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const original = diagramExamples.find(e => e.name === '整理与日常工作')!;
  for (const direction of ['LR', 'RL', 'TD', 'BT']) {
    for (const [name, source, edges, loop] of [
      ['partial', original.source, original.edges, 'FA'],
      ['labelled', original.source.replace('C --> F', 'C -->|读取| F').replace('D --> F', 'D -->|执行| F'),
        original.edges, 'FA'],
      ['full', original.source + '\nE --> F', original.edges + ' EF', 'FA'],
      ['nested', 'flowchart LR\nA --> B & C\nB --> D & E\nD & E --> G --> H\nC --> H --> I --> A',
        'AB AC BD BE DG EG GH CH HI IA', 'IA'],
      ['local', 'flowchart LR\nX --> A --> B & C & D\nB --> E --> F\nC --> F --> G -->|重试| A',
        'XA AB AC AD BE EF CF FG GA', 'GA'],
    ]) {
      const result = await diagram(source.replace('flowchart LR', 'flowchart ' + direction),
        direction === 'BT', direction === 'RL' ? 1.25 : 1);
      const svg = page.locator('body > svg');
      await svg.screenshot({path: info.outputPath(name + '-' + direction + '.png')});
      const key = name + ' ' + direction;
      expect.soft(result.edges.sort(), key).toEqual(edges.split(' ').sort());
      expect.soft(result.detached, key).toEqual([]);
      expect.soft(result.crossings, key).toBe(0);
      const back = svg.locator('path[data-id^="L_' + loop[0] + '_' + loop[1] + '_"][marker-end]');
      await expect(back).toHaveAttribute('d', /Q/);
      if (name === 'labelled') await expect(svg.locator('g.edgeLabel')).toHaveText(['读取', '执行']);
      if (name === 'partial' && direction === 'LR') {
        const ports = await svg.locator('path[data-id*="_F_"][marker-end]').evaluateAll(paths =>
          paths.filter(p => !p.getAttribute('data-id')!.startsWith('L_F_')).map(p => {
            const path = p as SVGPathElement;
            return path.getPointAtLength(path.getTotalLength()).y;
          }));
        expect(Math.abs(ports[0] - ports[1])).toBeGreaterThanOrEqual(12);
      }
    }
  }
});

test('Mermaid preserves generated branch membership and separates incoming and outgoing ports', async ({page}) => {
  test.setTimeout(90_000);
  const diagram = await routeDiagram(page);
  for (const direction of ['LR', 'RL', 'TB', 'BT']) {
    for (let count = 3; count <= 6; count++) {
      for (const mode of ['open', 'closed', 'inner']) {
        const links = ['AB'];
        const arms = 'CDEFGH'.slice(0, count);
        for (const [i, arm] of [...arms].entries()) {
          links.push('B' + arm);
          let tail = arm;
          for (let step = 0; step < (i + count) % 3; step++) {
            const next = 'IJKLMNOPQRST'[2*i + step];
            links.push(tail + next);
            tail = next;
          }
          if (i % 3 !== (count % 3)) links.push(tail + 'Y');
        }
        links.push('YZ');
        if (mode !== 'open') links.push(mode === 'closed' ? 'ZA' : 'ZB');
        const source = ['flowchart ' + direction, ...links.map(([a, b]) =>
          a + ' --> ' + (b === 'D' ? 'D[一个更长的分支节点名称]' : b))].join('\n');
        const result = await diagram(source, count % 2 === 0, count === 4 ? 1.25 : 1);
        const key = direction + ' ' + count + ' ' + mode;
        expect.soft(result.edges.sort(), key).toEqual(links.sort());
        expect.soft(result.crossings, key).toBe(0);
        expect.soft(result.detached, key).toEqual([]);
        // Compare the actual stroked endpoints at every card, even if
        // there is no crossing or missing arrow in the rendered diagram.
        const closePorts = await page.locator('path.flowchart-link').evaluateAll(paths => {
          const ends = paths.map(p => {
            const path = p as SVGPathElement;
            return {id: path.dataset.id!, start: path.getPointAtLength(0),
              end: path.getPointAtLength(path.getTotalLength()), tip: path.hasAttribute('marker-end')};
          });
          return ends.flatMap(a => ends.filter(b => a.tip && a !== b &&
            a.id.split('_')[2] === b.id.split('_')[1] && Math.hypot(a.end.x-b.start.x, a.end.y-b.start.y) < 12)
            .map(b => [a.id, b.id]));
        });
        expect.soft(closePorts, key).toEqual([]);
      }
    }
  }
});

test('Mermaid routes retries through free outer faces even with a continuation and a nearby column', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  for (const [name, source] of [
    ['retry', diagramExamples.find(e => e.name === '左侧退回与并行通知')!.source.split('\n').slice(1).join('\n')],
    ['adjacent', 'A --> B --> D --> E\nD -->|退回| B'],
    ['nested', 'A --> B --> C --> D --> E\nD -->|退回| B\nE --> A'],
    ['long', 'A --> B[收到内容] --> C[完成一项有很长说明的检查] --> D --> E\nD -->|退回| B\nA --> F --> G'],
  ]) {
    const result = await diagram('flowchart TD\n' + source);
    const svg = page.locator('body > svg');
    await svg.screenshot({path:info.outputPath(name+'.png')});
    const {points,from,to,limit} = await svg.evaluate(root => {
      const card = (id:string) => {
        const node = root.querySelector<SVGGElement>('g.node[id*="-flowchart-'+id+'-"]')!;
        const {e:x,f:y} = node.transform.baseVal.getItem(0).matrix;
        return {x:x-node.getBBox().width/2, y};
      };
      const points = JSON.parse(atob(root.querySelector('path[data-id^="L_D_B_"][marker-end]')!.getAttribute('data-points')!));
      return {points,from:card('D'),to:card('B'),limit:Math.min(...[...'BCD'].filter(id=>
        root.querySelector('g.node[id*="-flowchart-'+id+'-"]')).map(id=>card(id).x))};
    });
    expect.soft(result.detached,name).toEqual([]);
    expect.soft(result.crossings,name).toBe(0);
    for (const [point, card] of [[points[0],from],[points.at(-1),to]]) {
      expect.soft(point.x,name).toBeCloseTo(card.x);
      expect.soft(point.y,name).toBeCloseTo(card.y);
    }
    expect.soft(points[1].x,name).toBeLessThanOrEqual(limit-24);
    expect.soft(points[1].x,name).toBeCloseTo(points.at(-2).x);
    const path = await svg.locator('path[data-id^="L_D_B_"]').getAttribute('d');
    expect.soft(path?.match(/Q/g),name).toHaveLength(2);
    await expect(svg.locator('g.edgeLabel')).toHaveText('退回');
    if (name === 'retry') {
      const files = await checkChartExports(page, 'flowchart TD\n' + source, '退回', info.outputPath('retry'));
      expect(files.svg).toContain('d="' + path + '"');
      for (const link of ['B_C','C_D','D_E']) {
        await expect(svg.locator('path[data-id^="L_' + link + '_"]')).toHaveAttribute('d', /^M[^A-Z]+L[^A-Z]+$/);
      }
    }
  }
});

test.describe('phone diagram preview', () => {
  test.use({hasTouch:true, isMobile:true, viewport:{width:390,height:844}});
  test('keeps transparent labels and connectors readable at fit and detail zoom', async ({page}, info) => {
    const dir = join(process.cwd(), 'dashboard/.test-data/phone-diagrams');
    mkdirSync(dir, {recursive:true});
    try {
      writeFileSync(join(dir,'preview.tsx'), `import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {ImagePreview} from '../../src/components/ConversationImagePreview';
      import {MermaidDiagram} from '../../src/components/MermaidDiagram';
      import '../../src/index.css';
      const canvas = document.createElement('canvas');
      canvas.width=320; canvas.height=96;
      const ctx=canvas.getContext('2d')!;
      ctx.font='20px sans-serif';
      ctx.fillText('请求  ⟶  校验  ⟶  入库',40,56);
      const png = canvas.toDataURL();
      const svg = (ink:string) => 'data:image/svg+xml,'+encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="320" height="96"><text x="40" y="56" font-size="20" fill="'+ink+'">请求  ⟶  校验  ⟶  入库</text></svg>');
      const root = createRoot(document.querySelector('#root')!);
      const samples = {png,svg:svg('black'),white:svg('white')};
      const show = () => root.render(<>
        <MermaidDiagram source={'flowchart TD\\n A[接收请求] --> B{校验通过？}\\n B -->|是| C[写入数据库]\\n B -->|否| D[返回错误]'}/>
        {Object.entries(samples).map(([name,src])=><button key={name} onClick={()=>
          root.render(<ImagePreview image={{name,src}} onClose={show}/>)}>{name}</button>)}
      </>);
      show();`);
      await page.route('**/phone-diagrams', route => route.fulfill({contentType:'text/html', body:`<!doctype html>
        <html data-theme="light"><meta name="viewport" content="width=device-width,initial-scale=1">
        <body><div id="root"></div><script type="module" src="/@fs${join(dir,'preview.tsx')}"></script></body></html>`}));
      await page.goto('/phone-diagrams');
      const preview = page.getByRole('dialog');
      const img = preview.getByRole('img');
      for (const name of ['light', 'dark', 'png', 'svg', 'white']) {
        if (name === 'dark') {
          const inline = page.getByRole('img');
          const url = await inline.getAttribute('src');
          await page.evaluate(() => document.documentElement.dataset.theme='midnight');
          await expect(inline).not.toHaveAttribute('src', url!);
        }
        const mermaid = name==='light' || name==='dark';
        if (mermaid) {
          const inline = page.getByRole('img');
          const sizes = await nodeFontSizes(inline);
          await page.screenshot({path:info.outputPath(name+'-inline.png')});
          expect.soft(sizes.displayedPx).toBeGreaterThanOrEqual(16);
          expect.soft(sizes.nodeWeight).toBeGreaterThanOrEqual(550);
          expect.soft(sizes.edgePx).toBeGreaterThanOrEqual(14);
          const entry = page.getByRole('button', {name:'追踪 接收请求'});
          await entry.tap();
          await expect(page.getByRole('region', {name:'节点追踪'})).toBeVisible();
          expect(await entry.evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgba(0, 0, 0, 0)');
          await page.getByRole('button', {name:'退出追踪'}).tap();
        }
        await page.getByRole('button',{name:mermaid?'放大 Mermaid 图表':name,exact:true}).tap();
        await img.evaluate((el:HTMLImageElement)=>el.decode());
        await expect(preview.getByRole('button',{name:'下载图片'})).toBeEnabled();
        await page.screenshot({path:info.outputPath(name+'.png')});
        // Sample the composited screenshot, including the paper behind transparent pixels.
        const corner = await page.evaluate(async data => {
          const image=new Image();
          image.src='data:image/png;base64,'+data;
          await image.decode();
          const ctx=document.createElement('canvas').getContext('2d')!;
          ctx.drawImage(image,0,0);
          return ctx.getImageData(3,3,1,1).data[0];
        },(await img.screenshot()).toString('base64'));
        if (name==='dark'||name==='white') expect.soft(corner,name).toBeLessThan(60);
        else expect.soft(corner,name).toBeGreaterThan(240);
        const width=(await img.boundingBox())!.width;
        await page.touchscreen.tap(190,510);
        await page.touchscreen.tap(190,510);
        await expect.poll(async()=>(await img.boundingBox())!.width).toBeGreaterThan(width);
        await preview.getByRole('button',{name:'适应窗口'}).tap();
        if (mermaid) {
          await preview.getByRole('button',{name:'追踪 接收请求'}).tap();
          await expect(preview.getByRole('region',{name:'节点追踪'})).toContainText('校验通过');
          // A node tap must outlast the lightbox's delayed single-tap dismissal.
          await page.waitForTimeout(400);
          await preview.getByRole('button',{name:'退出追踪'}).tap({timeout:1500});
        }
        await page.touchscreen.tap(190,120);
        await expect(preview).toBeHidden();
      }
    } finally {
      rmSync(dir,{recursive:true,force:true});
    }
  });
});

test('Mermaid timeline keeps Chinese events inside their own cards at desktop and phone widths', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const source = `timeline
    title 两件事别混在一起
    2018 : 肯德基中国开始做周四优惠 : 每周换一批产品降价
    2022 : 网友把段子写成很长的文案
         : 结尾固定落到「V我50，今天疯狂星期四」
         : 疯四文学传开
    之后 : 肯德基顺着这个热度继续做周四活动 : 优惠还在，梗也还在`;
  const svg = page.locator('body > svg');
  for (const width of [800, 280, 360]) {
    await diagram(source, width === 360, 1, width);
    await svg.screenshot({path: info.outputPath('timeline-' + width + '.png')});
    const cards = await svg.locator('.eventWrapper').evaluateAll(nodes => nodes.map(node => {
      const card = node.querySelector('rect,path')!.getBoundingClientRect();
      const text = node.querySelector('text')!;
      const box = text.getBoundingClientRect();
      return {value:text.textContent, padding:Math.min(box.left-card.left, card.right-box.right,
        box.top-card.top, card.bottom-box.bottom), x:card.left, y:card.top, bottom:card.bottom};
    }));
    expect(cards.map(c => c.value)).toEqual([
      '肯德基中国开始做周四优惠', '每周换一批产品降价', '网友把段子写成很长的文案',
      '结尾固定落到「V我50，今天疯狂星期四」', '疯四文学传开', '肯德基顺着这个热度继续做周四活动', '优惠还在，梗也还在',
    ]);
    expect(cards.filter(c => c.padding < 4)).toEqual([]);
    expect((await svg.boundingBox())!.width).toBeLessThanOrEqual(width);
    expect(new Set(cards.map(c => c.x)).size).toBe(width === 800 ? 3 : 1);
    for (let i = 1; i < cards.length; i++) {
      if (cards[i].x === cards[i-1].x) expect(cards[i].y).toBeGreaterThan(cards[i-1].bottom);
    }
  }
});

test('Mermaid timeline preserves sections, line breaks and unspaced identifiers', async ({page}) => {
  const diagram = await routeDiagram(page);
  const id = 'ReleaseCandidateBuildNumber1234567890'.repeat(3);
  await diagram(`timeline TD
    title 分阶段测试中文和英文混排的时间线标题在手机上的展示效果
    accTitle: 发布进度
    section 验证
    首次提交之后的第一个周五下午进行验收 : 编译<br>测试
    section 上线
    发布 : ${id}`, true, 1.25, 280);
  const svg = page.locator('body > svg');
  await expect(svg.locator('title')).toHaveText('发布进度');
  expect(await svg.locator('text').allTextContents()).toEqual([
    '分阶段测试中文和英文混排的时间线标题在手机上的展示效果', '验证',
    '首次提交之后的第一个周五下午进行验收', '编译测试', '上线', '发布', id,
  ]);
  await expect(svg.locator('.eventWrapper').first().locator('tspan')).toHaveText(['编译','测试']);
  const overflow = await svg.evaluate(root => {
    const bounds = root.getBoundingClientRect();
    return [...root.querySelectorAll('text')].filter(text => {
      const box = text.getBoundingClientRect();
      const card = text.closest('.eventWrapper')?.querySelector('rect')?.getBoundingClientRect() ?? bounds;
      return box.left < card.left || box.right > card.right || box.top < card.top || box.bottom > card.bottom;
    }).map(text => text.textContent);
  });
  expect(overflow).toEqual([]);
});

import { controlFlows, diagramExamples, parallelFlows, releaseFlow, routingStress, stagedFlow, workerPools } from './mermaid-examples';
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
   expect(size).toEqual({width:160,height:100,naturalWidth:160,naturalHeight:100});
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
  await expect(page.getByRole('dialog',{name:'图片预览 · SMIL 动画'})).toBeVisible();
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
 await page.route('**/mermaid-proof',route=>route.fulfill({contentType:'text/html',body:'<!doctype html><html data-theme="light"><head><style>body{font-family:Arial;--border:#ddd;--bg-primary:white;--accent:#2563eb;--text-secondary:#555}section{max-width:900px;margin:20px auto}</style></head><script type="module">import RefreshRuntime from "/@react-refresh";RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>type=>type;window.__vite_plugin_react_preamble_installed__=true;</script><body><div id="root"></div><script type="module" src="/@fs'+join(dir,'mermaid-harness.tsx')+'"></script></body></html>'}));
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
  const appearance = await diagramAppearance(image);
  expect.soft(appearance).toMatchObject({
    fill: 'rgb(255, 255, 255)',
    border: 'rgb(129, 150, 175)',
    borderWidth: '1.35px',
    corners: ['6px', '6px'],
    edge: 'rgb(83, 89, 108)',
    edgeWidth: '2px',
  });
  expect.soft(appearance.shadow).toContain('-drop-shadow');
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
   fill: 'rgb(17, 17, 19)',
   border: 'rgb(129, 150, 180)',
   borderWidth: '1.35px',
   edgeWidth: '2px',
   corners: ['6px', '6px'],
 });
 await expect(sequenceImage).not.toHaveAttribute('src', lightSequenceSource!);
 expect.soft(await diagramAppearance(sequenceImage, sequenceSelectors)).toMatchObject({
   fill: 'rgb(28, 41, 59)', border: 'rgb(129, 150, 180)', borderWidth: '1.35px', corners: ['6px', '6px'],
 });
 const darkSource = await chatImage.getAttribute('src');
 await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
 await expect(chatImage).not.toHaveAttribute('src', darkSource!);
 // The full diagram scales to both the preview width and viewport height.
 // Keep aspect ratio and adapt again when the browser window changes.
 for(const id of ['chat','platform','editor']){
  const image=page.locator(`#${id}`).getByRole('img',{name:'Mermaid 图表'});
  const size=await image.evaluate(async(img:HTMLImageElement)=>{const svg=new DOMParser().parseFromString(await(await fetch(img.src)).text(),'image/svg+xml').documentElement;const box=svg.getAttribute('viewBox')!.split(/[ ,]+/).map(Number);return {width:img.width,height:img.height,naturalWidth:img.naturalWidth,viewWidth:box[2],viewportHeight:img.parentElement!.clientHeight,scrollHeight:img.parentElement!.scrollHeight};});
  expect(size.naturalWidth).toBeCloseTo(Math.ceil(size.viewWidth),0);expect(size.width).toBeLessThanOrEqual(size.naturalWidth+1);expect(size.height).toBeLessThanOrEqual(page.viewportSize()!.height*.55+1);expect(size.scrollHeight).toBeLessThanOrEqual(size.viewportHeight+1);
 }
 await page.setViewportSize({width:640,height:480});
 for(const id of ['chat','platform','editor']){
  const size=await page.locator(`#${id}`).getByRole('img',{name:'Mermaid 图表'}).evaluate((img:HTMLImageElement)=>({width:img.getBoundingClientRect().width,height:img.getBoundingClientRect().height,ratio:img.naturalWidth/img.naturalHeight,available:img.closest('.mermaid-diagram-image')!.clientWidth-38,overlay:img.closest('.mermaid-trace-image')?.getBoundingClientRect().width}));
  expect(size.height).toBeLessThanOrEqual(480*.55+1);expect(size.width).toBeLessThanOrEqual(size.available+1);if(size.overlay)expect(size.width).toBeCloseTo(size.overlay,1);expect(size.width/size.height).toBeCloseTo(size.ratio,2);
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
 const maximize=preview.getByRole('button',{name:'最大化预览窗口'});
 const restore=preview.getByRole('button',{name:'还原预览窗口'});
 const close=preview.getByRole('button',{name:'关闭图片预览 · Mermaid 图表'});
 const zoomIn=preview.getByRole('button',{name:'放大图片',exact:true});
 const zoomOut=preview.getByRole('button',{name:'缩小图片',exact:true});
 const stage=preview.getByLabel('图片预览区域');
 const overflow=()=>stage.evaluate(node=>[node.scrollWidth-node.clientWidth,node.scrollHeight-node.clientHeight]);
 await page.keyboard.press('f');
 await expect(restore).toBeVisible();
 await page.keyboard.press('f');
 await expect(maximize).toBeVisible();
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
 await maximize.click();
 await expect(restore).toBeFocused();
 const expanded=await preview.boundingBox();
 expect(expanded!.width).toBeGreaterThan(frame!.width);
 expect(expanded!.height).toBeGreaterThan(frame!.height);
 await expect.poll(async()=>(await diagram.boundingBox())!.height).toBeGreaterThan(image!.height);

 const scale=preview.getByLabel('图片缩放比例');
 await preview.getByRole('button',{name:'放大图片',exact:true}).click();
 const manualScale=await scale.textContent();
 expect(await preview.boundingBox()).toEqual(expanded);
 await restore.click();
 await expect(scale).toHaveText(manualScale!);
 expect((await preview.boundingBox())!.width).toBeLessThan(expanded!.width);
 await preview.getByRole('button',{name:'适应窗口'}).click();
 await expect.poll(()=>preview.boundingBox()).toEqual(frame);
 await maximize.click();

 const desktop=page.viewportSize()!;
 await page.setViewportSize({width:390,height:300});
 const mobileRestore=await restore.boundingBox(),mobileClose=await close.boundingBox();
 expect(mobileRestore!.y).toBe(mobileClose!.y);
 expect(mobileRestore!.x+mobileRestore!.width).toBeLessThanOrEqual(mobileClose!.x);
 await expect.poll(overflow).toEqual([0,0]);
 const picker=preview.getByRole('combobox',{name:'图片下载格式'});
 const options=preview.getByRole('listbox');
 await picker.click();
 await expect(options).toBeVisible();
 await picker.press('f');
 await expect(restore).toBeVisible();
 const buttonBounds=await picker.boundingBox(), menuBounds=await options.boundingBox(), dialogBounds=await preview.boundingBox();
 expect(menuBounds!.y).toBeGreaterThanOrEqual(buttonBounds!.y+buttonBounds!.height);
 expect(menuBounds!.x).toBeGreaterThanOrEqual(dialogBounds!.x);
 expect(menuBounds!.x+menuBounds!.width).toBeLessThanOrEqual(dialogBounds!.x+dialogBounds!.width);
 expect(menuBounds!.y+menuBounds!.height).toBeLessThanOrEqual(dialogBounds!.y+dialogBounds!.height);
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
 await preview.getByRole('heading').click();
 await expect(options).toBeHidden();
 await restore.click();
 await page.setViewportSize(desktop);
 await expect.poll(()=>preview.boundingBox()).toEqual(frame);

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
 expect(svg).toMatch(/<rect[^>]* rx="6"[^>]* ry="6"/);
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
  return (source: string, dark = false, zoom = 1) => page.evaluate(async ({ source, dark, zoom }) => {
    const modulePath = '/src/lib/mermaid-render.ts';
    const { renderMermaid } = await import(modulePath);
    document.body.style.zoom = String(zoom);
    const svg = await renderMermaid(source, dark);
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
    const joins = paths.filter(edge => !edge.hasAttribute('marker-end')).map(edge => {
      const point = edge.getPointAtLength(edge.getTotalLength());
      return paths.some(other => other !== edge && other.isPointInStroke(point));
    });
    const lines = [...root.querySelectorAll('g.node')].map(node => node.querySelectorAll('text > tspan').length);
    const starts = paths.map(edge => {
      const point = edge.getPointAtLength(0);
      const connected = paths.some(other => other !== edge && other.isPointInStroke(point));
      return { x: point.x, y: point.y, connected };
    });
    // Match the visible ends of both short and long alphanumeric node IDs
    // against their own cards or a shared shaft with the same source/target.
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
        if ((!end || !path.hasAttribute('marker-end')) && paths.some((other, j) =>
          j !== i && pairs[j]?.[end] === pair[end] && other.isPointInStroke(p))) continue;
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
    return { crossings, detached, edges, tips, starts, centers, count: paths.length, joins, lines, stroke: paths.length ? getComputedStyle(paths[0]).stroke : undefined };
  }, { source, dark, zoom });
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

test('Mermaid keeps native nested group colors and honors explicit group styles', async ({page}, info) => {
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
    const native = dark
      ? ['rgb(30, 26, 46)', 'rgb(255, 255, 255)', 'rgb(223, 224, 224)']
      : ['rgb(249, 249, 251)', 'rgb(40, 37, 61)', 'rgb(0, 0, 0)'];
    expect.soft(palette).toEqual([native, native]);
    const rows = await svg.locator("g.node text > tspan").allTextContents();
    expect.soft(rows).toContain("facplf_workflow_run_helper");
  }
  await render(workerPools+'\n style Pool fill:#ede8d0,stroke:#463410');
  await expect(svg.locator('g.cluster[id$="-Pool"] > rect')).toHaveCSS('fill','rgb(237, 232, 208)');
});

test('Mermaid chooses clear routes and a single bridge in every reading direction', async ({page}, info) => {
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
      const minimum = 'minimumCrossings' in sample ? sample.minimumCrossings : 0;
      expect.soft(result.crossings, context).toBe(minimum);
      expect.soft(result.detached, context).toEqual([]);
      if ('edges' in sample) expect.soft(result.edges.sort(),context).toEqual(sample.edges.split(' ').sort());
      const jumps = await svg.locator('path.flowchart-link').evaluateAll(paths =>
        paths.reduce((n,p)=>n+(p.getAttribute('d')?.match(/A[\d.]+,[\d.]+ 0 0 /g)?.length??0),0));
      expect.soft(jumps, context).toBe(minimum);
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
    const size=await img.boundingBox();
    await task.click();
    await expect(panel).toBeVisible();
    expect((await img.boundingBox())?.width).toBe(size?.width);
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(390);
    await first.screenshot({path:info.outputPath('trace-dark.png')});
    const peer=second.getByRole('button',{name:/追踪 同名.*db_two/});
    await peer.click();
    const details=second.getByRole('region',{name:'节点追踪'});
    for(const text of ['双向','同步','写入','归档'])await expect(details).toContainText(text);
    await first.getByRole('button',{name:'放大 Mermaid 图表'}).click();
    const preview=page.getByRole('dialog');
    const zoom=preview.getByLabel('图片缩放比例');
    await expect(preview.getByRole('img')).toBeVisible();
    const before=await zoom.innerText();
    await preview.getByRole('button',{name:'追踪 计算与回测任务'}).click();
    await expect(preview.getByRole('region',{name:'节点追踪'})).toContainText('执行配置');
    await expect(zoom).toHaveText(before);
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
    // Every route still runs from its own source to its own target. With
    // identical fan-outs, both sources feed the same two visible arrows.
    expect(new Set(result.tips.map(p => [p.x, p.y].join())).size).toBe(2);
    expect(new Set(result.starts.map(p => [p.x, p.y].join())).size).toBe(2);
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
      expect.soft(result.crossings, context).toBe(0);
      expect.soft(result.detached, context).toEqual([]);
      expect.soft(result.edges.sort(), context).toEqual(sample.edges.split(' ').sort());
      const peers = sample.source.match(/<-->/g)?.length ?? 0;
      await expect(page.locator('path.flowchart-link[marker-start][marker-end]')).toHaveCount(peers);
    }
  }
});

test('Mermaid separates overlapping dependencies, replication links and broadcast traffic in every direction', async ({page}, info) => {
  test.setTimeout(90000);
  const render = await routeDiagram(page);
  const examples = ['多级血缘与交叉派生', '双区多活与交叉复制', '分块存储与多副本'];
  for (const [index, name] of examples.entries()) {
    const sample = diagramExamples.find(e => e.name === name)!;
    for (const dir of ['TB', 'BT', 'LR', 'RL']) {
      const source = sample.source.replace(/^flowchart \w+/, 'flowchart ' + dir);
      const result = await render(source, dir === 'RL', dir === 'LR' ? 1.25 : 1);
      const svg = page.locator('svg');
      const context = name + ' ' + dir;
      await svg.screenshot({path:info.outputPath('parallel-' + index + '-' + dir + '.png')});
      expect.soft(result.crossings, context).toBe(0);
      expect.soft(result.detached, context).toEqual([]);
      expect.soft(result.count, context).toBe([14,11,14][index]);
      if ('edges' in sample) expect.soft(result.edges.sort(), context).toEqual(sample.edges.split(' ').sort());
      if (index === 1) {
        await expect(svg.locator('path[data-id="L_F_G_0"][marker-start][marker-end]')).toHaveCount(1);
      }
      if (index === 2) {
        const links = await svg.locator('path.flowchart-link[marker-end]').evaluateAll(paths => paths.map(p => p.getAttribute('data-id')));
        expect.soft(links.sort(), context).toEqual([
          'FILE_PARTS','PARTS_CHUNK1','PARTS_CHUNK2','PARTS_CHUNK3',
          'CHUNK1_NODE1','CHUNK1_NODE2','CHUNK2_NODE3','CHUNK2_NODE4','CHUNK3_NODE1','CHUNK3_NODE3',
          'META_NODE1','META_NODE2','META_NODE3','META_NODE4',
        ].map(pair => 'L_' + pair + '_0').sort());
        await expect(svg.locator('g.edgeLabel')).toHaveCount(6);
        const labels = svg.locator('g.edgeLabel').filter({hasText: '记录每个 Block 的位置和副本'});
        const axes = await labels.evaluateAll((items, horizontal) => items.map(item => {
          const box = item.getBoundingClientRect();
          return horizontal ? box.x : box.y;
        }), dir === 'LR' || dir === 'RL');
        expect.soft(axes, context).toHaveLength(4);
        expect.soft(Math.max(...axes) - Math.min(...axes), context).toBeLessThan(1);
      }
    }
  }
});

test('Mermaid separates opposing labelled fans and keeps return arrows out of forks', async ({page}, info) => {
  const render = await routeDiagram(page);
  for (const dir of ['LR','RL','TD','BT']) {
    for (const [i, links] of [
      'A -->|首选| C\nA -->|备用| D\nB -->|备用| C\nB -->|首选| D',
      'A -->|主| C & D\nA -->|备| E\nB -->|备| C & D\nB -->|主| E',
    ].entries()) {
      const result = await render('flowchart ' + dir + '\n' + links);
      expect.soft(result.detached).toEqual([]);
      expect.soft(result.tips).toHaveLength(4 + i * 2);
      await expect(page.locator('g.edgeLabel')).toHaveCount(4 + i * 2);
      const svg = page.locator('svg');
      await svg.screenshot({path:info.outputPath('fans-' + dir + i + '.png')});
      expect.soft(result.crossings, dir + links).toBe(0);
    }
  }
  const loop = controlFlows.find(f => f.name === '分区扫描与提前中止')!;
  const result = await render(loop.source);
  expect(result.crossings).toBe(0);
});

test('Mermaid folds a staged bypass without crossing the main path or merging labelled inlets', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  for (const [i, source] of [
    stagedFlow,
    stagedFlow.replace('flowchart LR', 'flowchart RL').replace('公开对象计算', '使用已审核的版本计算')
      .replace('        Workflow --> Private', '        Workflow --> Private\n        Data[输入数据] --> Private'),
  ].entries()) {
    const rendered = await diagram(source, i === 1);
    expect(rendered.crossings).toBe(0);
    const svg = page.locator('svg');
    await svg.screenshot({path: info.outputPath('stages-' + i + '.png')});
    const result = await svg.evaluate(root => {
      const {width, height} = root.getBoundingClientRect();
      const inlet = [...root.querySelectorAll<SVGPathElement>('path[data-id$="_Task_0"][marker-end]')];
      const tips = inlet.map(p => p.getPointAtLength(p.getTotalLength()));
      const bends = inlet.map(p => JSON.parse(atob(p.dataset.points!)).length - 2);
      return {ratio:width / height, bends, tips: new Set(tips.map(p => [p.x,p.y].join())).size};
    });
    expect.soft(result.tips).toBe(3);
    expect.soft(result.bends).toEqual([0, 0, 0]);
    expect.soft(result.ratio).toBeLessThan(2.5);
    await expect(svg.locator('g.edgeLabel')).toHaveCount(6);
  }
});

test('Mermaid shares only complete uniform connections and keeps partial or labelled routes distinct', async ({page}) => {
  const render = await routeDiagram(page);
  for (const dir of ['TD','BT','LR','RL']) {
    for (const graph of ['A & B --> D & E & F', 'A & B & C --> D & E & F', 'A & B & C --> D & E']) {
      const result = await render('flowchart ' + dir + '\n' + graph);
      const targets = graph.split(' --> ')[1].split(' & ');
      expect(result.detached, dir + graph).toEqual([]);
      expect(result.crossings, dir + graph).toBe(0);
      expect(new Set(result.tips.map(p => [p.x, p.y].join())).size, dir + graph).toBe(targets.length);
      await expect(page.locator('path.flowchart-link[d*="A5,5"]')).toHaveCount(0);
    }
    for (const graph of [
      'A -->|主| C\nA -->|备| D\nB -->|备| C\nB -->|主| D',
      'A --> C & D\nB --> C & D & E',
      'A --> C & D\nB --> C\nB -.-> D',
      'A --> C & D\nB --> C & D\nA --> C',
    ]) {
      const result = await render('flowchart ' + dir + '\n' + graph);
      expect(result.tips.length, dir + graph).toBeGreaterThanOrEqual(4);
      expect(new Set(result.tips.map(p => [p.x, p.y].join())).size, dir + graph).toBe(result.tips.length);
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
  expect(result.height).toBeLessThan(95);
  expect(result.width).toBeGreaterThan(result.height);
  expect(result.clearance).toBeLessThan(0.93);
  expect(result.contacts).toBe(2);
  await diagram('flowchart TD\n A --> B{通过吗} -->|是| C\n B -->|否| D');
  expect((await inspect()).contacts).toBe(2);
  await expect(svg.locator('g.edgeLabel')).toHaveText(['是','否']);
  for (const direction of ['LR','RL','TD','BT']) {
    await diagram('flowchart '+direction+'\n A --> B{数据是否完整且符合当前处理条件} --> C');
    const long = await inspect();
    expect(long.clearance).toBeLessThan(0.95);
    expect(long.contacts).toBe(2);
  }
});

test('Mermaid separates decision exits and keeps conditions near the source on long branches', async ({page}, info) => {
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
    expect(result.crossings).toBe(0);
    const svg = page.locator('svg');
    await svg.screenshot({path:info.outputPath('paired-' + i + '.png')});
    const branches = await svg.evaluate(root => {
      const paths = [...root.querySelectorAll<SVGPathElement>('path.flowchart-link')];
      return [...root.querySelectorAll<SVGGElement>('g.edgeLabel g.label[data-id]')].map(label => {
        const path = paths.find(p => p.dataset.id === label.dataset.id)!;
        const start = path.getPointAtLength(0).matrixTransform(path.getScreenCTM()!);
        const box = label.getBoundingClientRect();
        return { text:label.textContent, independent: !path.dataset.sharedBase && path.hasAttribute('marker-end'),
          distance: Math.hypot(Math.max(0,box.left-start.x,start.x-box.right), Math.max(0,box.top-start.y,start.y-box.bottom)) };
      });
    });
    expect(branches).toHaveLength(4);
    for (const b of branches) {
      expect.soft(b.independent, b.text!).toBe(true);
      expect.soft(b.distance, b.text!).toBeLessThan(48);
    }
    if (!i) {
      expect(result.tips).toHaveLength(11);
      expect(Math.max(...result.lines)).toBe(1);
      const widths = await svg.locator('g.node').evaluateAll(nodes => nodes
        .filter(n => /-flowchart-[DEFGHK]-/.test(n.id)).map(n => n.getBoundingClientRect().width));
      expect(Math.max(...widths) - Math.min(...widths)).toBeLessThan(1);
      const positions = await svg.locator('g.node').evaluateAll(nodes => Object.fromEntries(nodes.map(n => {
        const box = n.getBoundingClientRect();
        return [n.id.match(/-flowchart-(\w+)-\d+$/)![1], box.left + box.width / 2];
      })));
      for (const id of 'BDEFGHK') expect(positions[id]).toBeCloseTo(positions.A, 0);
      expect(positions.I).toBeCloseTo(positions.J, 0);
      expect(positions.C).toBeGreaterThan(positions.B);
      expect(positions.C).toBeLessThan(positions.J);
    }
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
    expect.soft(gaps.rank).toBeLessThan(40);
    expect.soft(gaps.adjacent).toBeLessThan(40);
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

test('Mermaid shares one exit per source side and keeps the individual destinations', async ({ page }, info) => {
  const diagram = await routeDiagram(page);
  const tree = await diagram(`flowchart TD
    Root[同一个复杂系统] --> A[静态结构] & B[动态行为] & C[信息组织] & D[物理实现] & E[长期演化]
    A --> A1[架构图] & A2[类图]
    B --> B1[控制流图] & B2[时序图] & B3[状态机图]
    C --> C1[数据流图] & C2[实体关系图]
    D --> D1[部署图]
    E --> E1[因果回路图] & E2[存量流量图]
    style Root fill:#1e65a2,color:white,font-weight:bold
    style A fill:#dbeafe,color:#1e3a8a
    style B fill:#dcfce7,color:#166534
    style C fill:#fef3c7,color:#92400e
    style D fill:#ede9fe,color:#5b21b6
    style E fill:#fce7f3,color:#831843`);
  await page.locator('svg').screenshot({ path: info.outputPath('tree.png') });
  expect(tree.tips).toHaveLength(15);
  // A single level crossbar must span the whole first row. Sample the
  // actual stroke between each pair of children, clear of rounded bends.
  const crossbar = await page.locator('path.flowchart-link').evaluateAll((paths, { centers, tips }) => {
    const children = tips.slice(0, 5).map(p => p.x).sort((a, b) => a - b);
    for (let y = centers[0].y + 21; y < tips[0].y - 5; y++) {
      const onLine = (x: number, row: number) => paths.some(path =>
        (path as SVGPathElement).isPointInStroke(new DOMPoint(x, row)));
      if (children.slice(1).every((x, i) => onLine((x + children[i]) / 2, y))
        && children.every(x => onLine(x, y + 8))) return true;
    }
    return false;
  }, tree);
  expect(crossbar).toBe(true);
  for (const center of tree.centers.slice(0, 6)) {
    const outlets = tree.starts.filter(p => !p.connected && Math.abs(p.x - center.x) < 0.1 && p.y > center.y && p.y < center.y + 30);
    expect(outlets).toHaveLength(1);
  }
  expect.soft(tree.starts.filter(p => !p.connected)).toHaveLength(6);
  for (const direction of ['TD', 'BT', 'LR', 'RL']) {
    const { starts, tips, centers } = await diagram('flowchart ' + direction + '\n S -->|甲| A\n S -->|乙| B\n S -->|丙| C', true);
    const exits = starts.filter(p => !p.connected);
    expect.soft(exits, direction).toHaveLength(1);
    const across = direction === 'LR' || direction === 'RL' ? 'y' : 'x';
    expect.soft(exits[0][across], direction).toBeCloseTo(centers[0][across]);
    expect(new Set(tips.map(tip => tip[across])).size).toBe(3);
    expect(await page.locator('g.edgeLabels > g.edgeLabel').allTextContents()).toEqual(['甲', '乙', '丙']);
  }
  const diamond = await diagram('flowchart LR\n S --> A & B\n A & B --> T');
  expect.soft(diamond.starts.filter(p => !p.connected)).toHaveLength(3);
  expect(diamond.tips).toHaveLength(3);
  expect(diamond.joins).toEqual([true]);
  for (const edges of ['S --> A\n S -.-> B', 'S <--> A\n S --> B', 'S --> A & B\n linkStyle 0 stroke:red']) {
    const result = await diagram('flowchart LR\n ' + edges);
    expect(result.starts.filter(p => !p.connected), edges).toHaveLength(2);
  }
});

test('Mermaid joins compatible incoming branches at the target and preserves labels', async ({ page }) => {
  const diagram = await routeDiagram(page);
  const pair = await diagram('flowchart LR\n D[感性所接受的材料] --> E[经验世界]\n A[空间与时间] --> C[主体的先天认识形式]\n B[因果性、实体性等范畴] --> C\n C --> E');
  expect(pair.count).toBe(4);
  expect(pair.tips).toHaveLength(2);
  expect(pair.lines).toEqual([1, 1, 1, 1, 1]);
  expect(pair.joins).toEqual([true, true]);
  for (const tip of pair.tips) {
    expect(pair.centers.some(node => node.x > tip.x && Math.abs(node.y - tip.y) < 0.01)).toBe(true);
  }
  for (const direction of ['TD', 'BT', 'RL']) {
    const { tips, centers, count, stroke } = await diagram('flowchart ' + direction + '\n A & B & C --> D', true);
    expect(stroke).toBe('rgb(184, 194, 214)');
    expect(count).toBe(3);
    expect(tips).toHaveLength(1);
    const axis = direction === 'RL' ? 'y' : 'x';
    const ordered = centers.map(node => node[axis]).sort((a, b) => a - b);
    expect(tips[0][axis]).toBeCloseTo((ordered[0] + ordered.at(-1)!) / 2);
  }
  const cases = [
    ['LR', 'A -->|阅读与重建| Target[读者的系统模型]\n B -->|观察与理解| Target', 2],
    ['TD', 'A -->|主流| T\n B -->|支流| T\n C -->|左侧| T', 3],
    ['RL', 'A -->|1| T\n B -->|2| T\n C -->|3| T\n D -->|4| T', 4],
    ['BT', 'A -->|one| T[(Storage)]\n B -->|two| T', 2],
    ['LR', 'A -->|yes| C\n B --> C', 2],
    ['LR', 'A --> T\n A --> T', 2],
    ['LR', 'A -->|test| T\n B --> T\n C --> T\n D --> T\n E --> T\n F --> T', 6],
  ] as const;
  for (const [index, [direction, edges, count]] of cases.entries()) {
    const joined = await diagram('flowchart ' + direction + '\n ' + edges);
    await page.locator('svg').screenshot({ path: test.info().outputPath('joined-' + direction + '-' + index + '.png') });
    expect.soft(joined.count, edges).toBe(count);
    expect.soft(joined.tips, edges).toHaveLength(1);
    expect.soft(joined.joins, edges).toEqual(Array(count - 1).fill(true));
    expect.soft(await page.locator('g.edgeLabels > g.edgeLabel').allTextContents())
      .toEqual([...edges.matchAll(/\|([^|]+)\|/g)].map(match => match[1]));
  }
  expect((await diagram('flowchart LR\n A & B --> C{choice}')).tips).toHaveLength(1);
  const shared = await diagram('flowchart LR\n A -->|完成| T\n B -->|完成| T');
  expect(shared.tips).toHaveLength(1);
  expect(shared.joins).toEqual([true]);
  await expect(page.locator('g.edgeLabel')).toHaveText(['完成']);
  await expect(page.locator('path[aria-label="完成"]')).toHaveCount(2);
  const detour = await diagram('flowchart LR\n A -->|test| T\n A --> B --> C --> T');
  expect(detour.tips).toHaveLength(3);
  expect(detour.joins).toEqual([true]);
  for (const edges of ['A --> B & C', 'A -.-> C\n B --> C',
    'A & B --> C\n linkStyle 0 stroke:red', 'A <--> C\n B --> C']) {
    expect((await diagram('flowchart LR\n ' + edges)).tips, edges).toHaveLength(2);
  }
});

test('Mermaid keeps grouped branches downstream and returns a single notification below them', async ({ page }, info) => {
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
    const svg = page.locator('svg');
    if (dark) await svg.evaluate(root => { (root as SVGSVGElement).style.backgroundColor = '#111113'; });
    await svg.screenshot({ path: info.outputPath(dark ? 'queue-dark.png' : 'queue.png') });
    const layout = await svg.evaluate(root => {
      const bounds = (node: Element) => node.getBoundingClientRect().toJSON();
      const nodes = Object.fromEntries([...root.querySelectorAll('g.node')].map(n => [n.textContent!, bounds(n)]));
      const group = bounds(root.querySelector('g.cluster')!);
      const back = root.querySelector<SVGPathElement>('path[data-id$="L_F_A_0"]')!;
      const end = back.getPointAtLength(back.getTotalLength()).matrixTransform(back.getScreenCTM()!);
      const start = back.getPointAtLength(0).matrixTransform(back.getScreenCTM()!);
      const labels = [...root.querySelectorAll('g.edgeLabel')].map(n => n.textContent).sort();
      return { nodes, group, labels, start: start.y, end: end.y, lane: bounds(back).bottom };
    });
    const {nodes, group, labels} = layout;
    expect(nodes['应用程序'].right).toBeLessThan(group.left);
    expect(group.right).toBeLessThan(nodes.RNIC.left);
    expect(nodes['发送队列 SQ'].bottom).toBeLessThan(nodes['接收队列 RQ'].top);
    expect(nodes.RNIC.right).toBeLessThan(nodes['网络'].left);
    expect(nodes.RNIC.right).toBeLessThan(nodes['完成队列 CQ'].left);
    expect(layout.start).toBeCloseTo(nodes['完成队列 CQ'].bottom, 0);
    expect(layout.end).toBeCloseTo(nodes['应用程序'].bottom + 4, 0);
    expect(layout.lane).toBeGreaterThan(group.bottom + 12);
    expect(result.count).toBe(7);
    expect(result.tips).toHaveLength(6);
    expect(result.joins).toEqual([true]);
    expect(labels).toEqual(['提交工作请求','预置接收缓冲区','执行操作','写入完成记录','轮询或事件通知'].sort());
    if (!dark) await checkChartExports(page, source, '队列对', info.outputPath('queue'));
  }
});

test('Mermaid routes feedback outside the forward paths and preserves each destination', async ({ page }, info) => {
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
  expect(feedback.tips).toHaveLength(5);
  expect(feedback.joins).toEqual([true, true]);
  const inspect = async (labels: string[]) => {
    const result = await page.locator('svg').evaluate(svg => {
      const paths = [...svg.querySelectorAll<SVGPathElement>('path.flowchart-link')];
      const cards = [...svg.querySelectorAll<SVGGElement>('g.node')].map(node => {
        const { e: x, f: y } = node.transform.baseVal.getItem(0).matrix;
        const b = node.getBBox();
        return { x, y, w: b.width / 2, h: b.height / 2 };
      });
      // Measure actual strokes instead of relying on the renderer's metadata.
      const distance = (p: DOMPoint) => Math.min(...cards.map(n =>
        Math.max(Math.abs(p.x - n.x) - n.w, Math.abs(p.y - n.y) - n.h)));
      const failures: string[] = [];
      for (const path of paths) {
        const id = path.getAttribute('data-id');
        const length = path.getTotalLength();
        const first = path.getPointAtLength(0), last = path.getPointAtLength(length);
        const touches = (p: DOMPoint) => paths.some(other => other !== path && other.isPointInStroke(p));
        if (Math.abs(distance(first)) > 0.2 && !touches(first)) failures.push(id + ' disconnected start');
        if (path.hasAttribute('marker-end') ? Math.abs(distance(last) - 4) > 0.2 : !touches(last)) {
          failures.push(id + ' disconnected end');
        }
        for (let i = 1; i < length; i += 2) {
          if (distance(path.getPointAtLength(i)) < -0.2) {
            failures.push(id + ' crosses a card');
            break;
          }
        }
      }
      return {
        failures, labels: [...svg.querySelectorAll('g.edgeLabel')].map(l => l.textContent).sort(),
        jumps: paths.filter(p => p.getAttribute('d')?.includes('A')).length,
      };
    });
    expect.soft(result.failures).toEqual([]);
    expect.soft(result.labels).toEqual(labels.sort());
    expect.soft(result.jumps).toBe(0);
  };
  await inspect(['持续提供整体结构', '按需查阅']);
  await expect(page.locator('path[aria-label="按需查阅"]')).toHaveCount(3);
  expect(feedback.centers[0].y).toBeCloseTo(feedback.centers[1].y);
  expect(feedback.tips.some(p => Math.abs(p.x - feedback.centers[0].x) < 0.1 && p.y > feedback.centers[0].y)).toBe(true);
  await diagram(example.replace('A -->|按需查阅|', 'A -->|复核|').replace('C -->|按需查阅|', 'C -->|更新状态|'));
  await page.locator('svg').screenshot({ path: info.outputPath('mixed.png') });
  await inspect(['持续提供整体结构', '复核', '按需查阅', '更新状态']);
  await diagram(example, true);
  await page.locator('svg').evaluate(root => { (root as SVGSVGElement).style.backgroundColor = '#111113'; });
  await page.locator('svg').screenshot({ path: info.outputPath('dark.png') });
  await inspect(['持续提供整体结构', '按需查阅']);
  const cases: [string, string[], number][] = [
    ['X --> A & B\n A -->|检查| X\n B -->|检查| X', ['检查'], 3],
    ['X -->|发出任务| A & B & C & D & E\n A & B & C & D & E -->|反馈| X', ['发出任务', '反馈'], 6],
    ['X --> A & B\n A --> D & E\n B --> F & G\n D & E & F & G -->|反馈| X', ['反馈'], 7],
    ['X --> A & B\n A & B --> S\n S --> D & E\n D & E -->|反馈| X', ['反馈'], 6],
    ['X --> Y --> S\n S -->|one| D\n S -->|two| E\n S -->|three| F\n D & E & F -->|反馈| X', ['one', 'two', 'three', '反馈'], 6],
    ['X --> A & B\n A & B -->|反馈| X\n X --> Other', ['反馈'], 4],
  ];
  for (const [edges, labels, tips] of cases) {
    const rendered = await diagram('flowchart LR\n' + edges);
    expect.soft(rendered.tips, edges).toHaveLength(tips);
    await inspect(labels);
  }
  for (const direction of ['LR', 'RL', 'TD', 'BT']) {
    const source = 'flowchart ' + direction + '\n X --> Z --> S\n S --> P & Q & R & U\n P & Q & R & U -->|reset| X';
    const { tips, joins } = await diagram(source);
    expect.soft(tips, direction).toHaveLength(7);
    expect.soft(joins, direction).toEqual([true, true, true]);
    await inspect(['reset']);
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
    await expect(diagram.locator('g.edgeLabels > g.edgeLabel')).toHaveCount(isWorkers ? 14 : 7);
    await expect(diagram.locator('g.node')).toHaveCount(isWorkers ? 11 : 9);
    if (isWorkers) {
      await expect(diagram.locator('g.edgeLabel').filter({ hasText: '分发' })).toHaveCount(1);
      await expect(diagram.locator('path.flowchart-link[aria-label="分发"]')).toHaveCount(3);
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

test('Mermaid keeps parallel ranks in declaration order and joins across group boundaries', async ({page}, info) => {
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
        const points = (line: SVGPathElement): {x:number, y:number}[] => JSON.parse(atob(line.getAttribute('data-points')!));
        return {
          collisions: collisions.map(line => line.id),
          twoWay: lines.filter(line => line.hasAttribute('marker-start') && line.hasAttribute('marker-end')).length,
          tcp: lines.filter(line => line.getAttribute('aria-label') === 'TCP').map(points),
          bends: lines.map(points),
        };
      });
      expect.soft(geometry.collisions, name).toEqual([]);
      expect.soft(result.tips, name).toHaveLength([8,5,7,4,7][i]);
      expect.soft(result.joins, name).toEqual([true,true]);
      const axis = i === 2 || i === 4 ? 'x' : 'y';
      for (const start of [[1,6], [0,5], [0,4], [1], [0]][i]) {
        const rows = result.centers.slice(start, start + 3).map(n => n[axis]);
        expect.soft(rows, name).toEqual([...rows].sort((a,b) => a-b));
      }
      if (i === 2 || i === 4) expect.soft(Number(await svg.getAttribute('width'))).toBeLessThan(700);
      if (i === 3) {
        const [first,,,last] = geometry.bends;
        const left = first.at(-1)!.x - first[0].x;
        const right = last[1].x - last[0].x;
        expect.soft(left).toBeCloseTo(right);
      }
      if (i === 4) {
        expect.soft(geometry.twoWay).toBe(6);
        expect.soft(geometry.bends.slice(3).filter(p => p.length === 2).length).toBeGreaterThanOrEqual(4);
        expect.soft(geometry.tcp.map(p => p.length)).toEqual([3,2,3]);
        expect.soft(geometry.tcp[1]?.[0].x).toBe(geometry.tcp[1]?.[1].x);
        expect.soft(await svg.locator('g.edgeLabel').allTextContents()).toEqual(['TCP','内部 RPC',...Array(5).fill('RDMA RPC')]);
      }
      if (!dark) await checkChartExports(page, source, name, info.outputPath(name));
    }
  }
});

test('Mermaid keeps compatible joins clear across directions and preserves distinct edge meanings', async ({page}) => {
  const diagram = await routeDiagram(page);
  for (const direction of ['TD', 'BT', 'LR', 'RL']) {
    for (const count of [2, 4, 5]) {
      const ids = Array.from({length: count}, (_,i) => 'item' + i);
      const source = ['flowchart ' + direction, 'subgraph inputs', ...ids, 'end', 'subgraph outputs', 'res', 'end',
        ids.join(' & ') + ' -->|ok| res'].join('\n');
      const result = await diagram(source);
      expect.soft(result.tips, source).toHaveLength(1);
      expect.soft(result.joins, source).toEqual(Array(count - 1).fill(true));
      const axis = direction === 'LR' || direction === 'RL' ? 'y' : 'x';
      const positions = result.centers.slice(0, count).map(p => p[axis]);
      expect.soft(positions, source).toEqual([...positions].sort((a,b) => a-b));
      expect.soft(await page.locator('g.edgeLabel').allTextContents(), source).toEqual(['ok']);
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

test('Mermaid keeps shared targets level and separates the labelled reference from the fan-out', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  for (const dark of [false, true]) {
    const {centers, tips, starts} = await diagram(eventpollSource, dark);
    const svg = page.locator('svg');
    if (dark) await svg.evaluate(root => root.setAttribute('style','background:#111113'));
    await svg.screenshot({path:info.outputPath(dark ? 'eventpoll-dark.png' : 'eventpoll.png')});
    const [tree, list, queue, ...rest] = centers;
    expect.soft(tree.x).toBeLessThan(list.x);
    expect.soft(list.x).toBeLessThan(queue.x);
    for (const i of [0, 1, 2]) {
      expect.soft(rest[i].y).toBeCloseTo(rest[0].y);
      expect.soft(rest[i+3].y).toBeCloseTo(rest[3].y);
      expect.soft(rest[i].x).toBeCloseTo(rest[i+3].x);
      if (i) expect.soft(rest[i].x).toBeGreaterThan(rest[i-1].x);
    }
    expect.soft(tips).toHaveLength(8);
    expect.soft(starts.slice(0,3).filter(p => !p.connected)).toHaveLength(1);
    expect.soft(tips.filter(t => Math.abs(t.x - rest[2].x) < 70 && t.y < rest[2].y && t.y > rest[2].y - 32)).toHaveLength(2);
    expect.soft(await svg.locator('g.edgeLabel').allTextContents()).toEqual(['引用就绪项']);
    expect.soft(await svg.locator('g.edgeLabel rect.background').count()).toBe(0);
    if (!dark) await checkChartExports(page, eventpollSource, 'eventpoll', info.outputPath('eventpoll'));
  }
});

test('Mermaid keeps disconnected peers ordered and routes bypass edges separately from a nested join', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  for (const dark of [false, true]) {
    const {centers, tips, joins, lines} = await diagram(epollSource, dark);
    const svg = page.locator('svg');
    if (dark) await svg.evaluate(root => root.setAttribute('style','background:#111113'));
    await svg.screenshot({path:info.outputPath(dark ? 'epoll-dark.png' : 'epoll.png')});
    const positions = centers.slice(3).map(n => n.x);
    expect.soft(positions).toEqual([...positions].sort((a,b) => a-b));
    expect.soft(lines[1]).toBe(2);
    expect.soft(tips).toHaveLength(3);
    expect.soft(joins).toEqual([true,true]);
    expect.soft(await svg.locator('g.edgeLabel').allTextContents()).toEqual(['就绪通知','epoll_ctl 注册监听','epoll_wait 返回就绪事件']);
    expect.soft(await svg.locator('path[aria-label="就绪通知"]').count()).toBe(3);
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
      expect.soft(tips).toHaveLength(source === epollSource ? 3 : 8);
      const conflicts = await svg.evaluate(root => {
        root.setAttribute('style', 'max-width:100%;height:auto');
        const failures: string[] = [];
        const labels = [...root.querySelectorAll('g.cluster-label, g.edgeLabel, g.node')];
        const obstacles = labels.map(item => item.getBoundingClientRect());
        for (const title of root.querySelectorAll('g.cluster-label')) {
          const frame = title.parentElement!.querySelector('rect')!.getBoundingClientRect();
          const box = title.getBoundingClientRect();
          if (box.left < frame.left || box.top < frame.top || box.bottom > frame.bottom || box.right > frame.right)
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

test('Mermaid uses one crossbar for unequal sibling cards across group boundaries', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  for (const direction of ['TD', 'BT', 'LR', 'RL']) {
    const source = `flowchart ${direction}
      subgraph orchestration[编排层]
        K["Kubernetes<br/>调度 · 扩缩 · 自愈 ·<br/>服务发现"]
      end
      subgraph runtime[运行时层]
        D["Docker<br/>docker run /<br/>docker-compose"]
        P["Podman<br/>daemonless · rootless"]
        subgraph low[底层]
          R["containerd / runc<br/>(OCI 运行时)"]
        end
      end
      K -->|管理 Pod 中的容器| D
      K -->|管理 Pod 中的容器| P
      D --> R
      P --> R`;
    const result = await diagram(source);
    const svg = page.locator('svg');
    await svg.screenshot({path: info.outputPath(direction + '.png')});
    const lengths = () => svg.locator('path.flowchart-link').evaluateAll(lines =>
      lines.map(line => JSON.parse(atob(line.getAttribute('data-points')!)).length));
    expect.soft((await lengths()).sort(), direction).toEqual([3, 3, 4, 4]);
    expect.soft(result.starts.filter(start => start.connected), direction).toHaveLength(1);
    expect.soft(await svg.locator('g.edgeLabel').allTextContents(), direction).toEqual(['管理 Pod 中的容器']);
    expect.soft(result.tips, direction).toHaveLength(3);
    expect.soft(result.joins, direction).toEqual([true]);

    const distinct = await diagram(source.replace('管理 Pod 中的容器| P', '另一分支| P'), true);
    expect.soft((await lengths()).sort(), direction).toEqual([3, 3, 4, 4]);
    expect.soft(distinct.tips, direction).toHaveLength(3);
    expect.soft(await svg.locator('g.edgeLabel').allTextContents(), direction).toEqual(['管理 Pod 中的容器', '另一分支']);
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
        const obstacles = all('g.edgeLabel, g.cluster-label, g.node text, text.messageText').map(el => ({box: el.getBoundingClientRect(), label: name(el)}));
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
              problems.push(path.id + ' through ' + hit.label);
              break;
            }
          }
        }
        const lengths = all('path.flowchart-link').map(path => JSON.parse(atob(path.getAttribute('data-points')!)).length);
        const captions = all('text.messageText').map(name).join('');
        const serviceCount = all('g.architecture-service').length;
        const links = all('g.architecture-edges path.edge').length;
        return {problems, lengths, exchanges, messages: messages.length, captions, serviceCount, links};
      }, dark);
      if ('fork' in example) {
        for (const branch of example.fork) expect.soft(report.lengths[branch], name).toBeLessThanOrEqual(4);
      }
      if ('nodes' in example) {
        expect.soft(result.crossings, name).toBe('minimumCrossings' in example ? example.minimumCrossings : 0);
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
        expect.soft(result.joins, name).toEqual([true, true, true]);
        const labels = await svg.locator('g.edgeLabel').allTextContents();
        expect.soft(labels.sort(), name).toEqual([
          '写入期望状态', '存储', '查询未调度 Pod绑定到节点', 'watch Pod 变化', '启动/停止容器', '持续对比期望vs实际',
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
      return {sourcePx: median(fonts), displayedPx: median(displayed)};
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
    expect(sizes.displayedPx, example.name).toBeGreaterThan(0);
    samples.push({number: index + 1, name: example.name, ...sizes});
  }
  // Include the most compressed new example, the original routing cases and
  // a compact graph. A thumbnail need not use a fixed minimum font size.
  const smallest = samples.reduce((a,b) => a.displayedPx < b.displayedPx ? a : b);
  for (const name of new Set([smallest.name, '边缘网关与三级服务', '跨组调用与返回', '冷链配送与质检回流', '双向对账与旁路核销', '旁路与降级'])) {
    const sample = samples.find(s => s.name === name)!;
    if (name === '旁路与降级') expect(sample.displayedPx).toBeCloseTo(sample.sourcePx, 1);
    await images.nth(sample.number - 1).click({position:{x:1,y:1}});
    const preview = page.getByRole('dialog', {name:'图片预览 · Mermaid 图表'});
    const img = preview.getByRole('img');
    await expect(img).toBeVisible();
    let detail = await nodeFontSizes(img);
    const zoom = preview.getByRole('button', {name:'放大图片', exact:true});
    for (let i = 0; i < 16 && detail.displayedPx < sample.sourcePx - 0.1; i++) {
      if (!await zoom.isEnabled()) break;
      await zoom.click();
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
            const toolbar = figure.querySelector('.mermaid-diagram-actions')!.getBoundingClientRect();
            const distorted = Math.abs(rect.height - rect.width * img.naturalHeight / img.naturalWidth) > 1;
            return rect.width < 1 || distorted || rect.left < 0 || rect.right > toolbar.left || toolbar.right > innerWidth;
          });
        }, diagramExamples.map(example => example.name)), {message: `${theme} ${width}`}).toEqual([]);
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
        // The centre can be an actionable node. Padding inside the SVG stays a zoom target.
        await images.nth(index).click({position:{x:1,y:1}});
        const preview = page.getByRole('dialog', {name:'图片预览 · Mermaid 图表'});
        await expect(preview).toBeVisible();
        const enlarged = preview.getByRole('img');
        await expect(enlarged).toBeVisible();
        const before = await enlarged.boundingBox();
        await preview.getByRole('button', {name:'放大图片', exact:true}).click();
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
    [base, 1],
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

test('Mermaid keeps service group connections clear and aligns storage clients', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const source = diagramExamples.find(e => e.name === '服务组与共享存储')!.source;
  const result = await diagram(source);
  expect(result.count).toBe(13);
  expect(result.joins).toEqual([true, true]);
  const svg = page.locator('body > svg');
  await svg.screenshot({path:info.outputPath('services.png')});
  await checkChartExports(page, source, 'services', info.outputPath('services'));
  const node = async (name: string) => (await svg.locator('g.node').filter({hasText: name}).boundingBox())!;
  const basic = await node('业务管理');
  const mid = basic.y + basic.height / 2;
  for (const label of ['登录认证', '计算与调度', '环境初始化', 'Django']) {
    const box = await node(label);
    expect(box.y + box.height / 2).toBeCloseTo(mid, 1);
  }
  const frame = (await svg.locator('.cluster > rect').boundingBox())!;
  expect((await node('Django')).x).toBeGreaterThan(frame.x + frame.width);
  const edge = (id: string) => svg.locator(`path.flowchart-link[data-id="L_${id}_0"]`);
  // The group link ends directly over its border. It must not double back
  // below the application services to reach an internal card.
  const web = await edge('Web_DDB').evaluate((el: SVGPathElement) => {
    const last = el.getPointAtLength(el.getTotalLength()).matrixTransform(el.getScreenCTM()!);
    return {x: last.x, y: last.y, left: el.getBoundingClientRect().left};
  });
  expect(web.x).toBeCloseTo(web.left, 1);
  expect(frame.y - web.y).toBeGreaterThan(0);
  expect(frame.y - web.y).toBeLessThan(8);
  const ports = [];
  for (const id of ['AI_Basic', 'Runner_Basic']) {
    const path = edge(id);
    await expect(path).toHaveAttribute('marker-end', /pointEnd/);
    const tip = await path.evaluate((el: SVGPathElement) => {
      const p = el.getPointAtLength(el.getTotalLength()).matrixTransform(el.getScreenCTM()!);
      return {x:p.x, y:p.y};
    });
    expect(tip.x).toBeGreaterThan(basic.x);
    expect(tip.x).toBeLessThan(basic.x + basic.width);
    expect(basic.y - tip.y).toBeGreaterThan(0);
    expect(basic.y - tip.y).toBeLessThan(8);
    ports.push(tip.x);
  }
  expect(ports[1] - ports[0]).toBeGreaterThan(12);
  await expect(edge('Run_Basic')).toHaveAttribute('marker-end', /pointEnd/);
  expect(await edge('Run_Basic').evaluate((path: SVGPathElement) => path.getBBox().height)).toBeLessThan(1);
});

test('Mermaid separates repeated calls from a labelled fork and preserves worker order', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const source = diagramExamples.find(e => e.name === '常驻进程与任务记录')!.source;
  const result = await diagram(source);
  expect(result.count).toBe(10);
  expect(result.joins).toEqual([true]);
  const svg = page.locator('body > svg');
  await svg.screenshot({path:info.outputPath('workers.png')});
  await checkChartExports(page, source, 'workers', info.outputPath('workers'));
  const workers = await svg.locator('g.node').filter({hasText:'子进程'}).evaluateAll(nodes =>
    nodes.sort((a,b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x).map(n => n.textContent));
  expect(workers[0]).toContain('子进程 1');
  expect(workers[1]).toContain('子进程 2');
  expect(workers[2]).toContain('子进程 3');
  await expect(svg.locator('g.edgeLabel').filter({hasText:'启动'})).toHaveCount(1);
  // SVG paths attach to the center of the outline. Playwright's bounding
  // box includes the stroke, so compare the path to the SVG geometry.
  const history = await svg.locator('g.node').filter({hasText:'py_task_history'}).locator('.label-container')
    .evaluate(el => {
      const {x, y, width, height} = el.getBoundingClientRect();
      return {x, y, width, height};
    });
  const runner = await svg.locator('g.node').filter({hasText:'Python Runner'}).locator('rect.basic')
    .evaluate(el => {
      const {x, y, width} = el.getBoundingClientRect();
      return {x, y, width};
    });
  const calls = svg.locator('path.flowchart-link[data-id^="L_D_C_"][marker-end]');
  await expect(calls).toHaveCount(2);
  const ports = await calls.evaluateAll((paths: SVGPathElement[]) => paths.map(path => {
    const matrix = path.getScreenCTM()!;
    const start = path.getPointAtLength(0).matrixTransform(matrix);
    const end = path.getPointAtLength(path.getTotalLength()).matrixTransform(matrix);
    return {x: start.x, y: start.y, endX: end.x, endY: end.y};
  }));
  for (const port of ports) {
    expect(port.y).toBeCloseTo(runner.y, 1);
    expect(port.x).toBeGreaterThan(runner.x);
    expect(port.x).toBeLessThan(runner.x + runner.width);
    expect(port.endX).toBeGreaterThan(history.x);
    expect(port.endX).toBeLessThan(history.x + history.width);
    expect(port.endY - history.y - history.height).toBeGreaterThan(0);
    expect(port.endY - history.y - history.height).toBeLessThan(8);
  }
  expect(Math.abs(ports[0].endX - ports[1].endX)).toBeGreaterThan(12);
  const model = (await svg.locator('g.node').filter({hasText:'模型文件'}).boundingBox())!;
  const database = (await svg.locator('g.node').filter({hasText:'业务数据库'}).boundingBox())!;
  expect(database.y).toBeGreaterThan(model.y + model.height);
});

test('Mermaid gives parallel groups direct links to a central server', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const source = diagramExamples.find(e => e.name === '两组进程访问同一服务器')!.source;
  const {tips} = await diagram(source);
  const svg = page.locator('body > svg');
  await svg.screenshot({path:info.outputPath('servers.png')});
  await checkChartExports(page, source, 'servers', info.outputPath('servers'));
  expect(tips).toHaveLength(8);
  const groups = await svg.locator('g.cluster').evaluateAll(nodes =>
    nodes.sort((a,b) => a.getBoundingClientRect().x - b.getBoundingClientRect().x).map(n => n.textContent));
  expect(groups[0]).toContain('服务器 B');
  expect(groups[1]).toContain('服务器 A');
  expect(groups[2]).toContain('服务器 C');
  const direct = await svg.locator('path.flowchart-link').evaluateAll((paths: SVGPathElement[]) => paths.map(path => {
    const length = path.getTotalLength();
    const a = path.getPointAtLength(0), b = path.getPointAtLength(length);
    return length - Math.hypot(a.x - b.x, a.y - b.y);
  }));
  for (const excess of direct) expect(excess).toBeLessThan(0.1);
});

test('Mermaid separates internal and cross-group request and return paths', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const source = diagramExamples.find(e => e.name === '跨组调用与返回')!.source;
  await diagram(source);
  const svg = page.locator('body > svg');
  await svg.screenshot({path:info.outputPath('requests.png')});
  await checkChartExports(page, source, 'requests', info.outputPath('requests'));
  const paths = await svg.evaluate(root => Object.fromEntries(
    [...root.querySelectorAll('g.edgeLabels > g.edgeLabel')].map(label => {
      const id = label.querySelector('g.label')!.getAttribute('data-id');
      const path = [...root.querySelectorAll<SVGPathElement>('path.flowchart-link')].find(p => p.dataset.id === id)!;
      const length = path.getTotalLength(), a = path.getPointAtLength(0), b = path.getPointAtLength(length);
      return [label.textContent, {dx:b.x-a.x, dy:b.y-a.y, x:a.x, y:a.y, tip:path.hasAttribute('marker-end')}];
    })));
  for (const key of ['启动','返回执行结果']) {
    expect(paths[key].tip).toBe(true);
    expect(Math.abs(paths[key].dy)).toBeLessThan(0.1);
  }
  expect(paths['启动'].dx).toBeGreaterThan(0);
  expect(paths['返回执行结果'].dx).toBeLessThan(0);
  expect(paths['返回执行结果'].y - paths['启动'].y).toBeGreaterThan(10);
  for (const key of ['请求任务','返回 task_id']) {
    expect(paths[key].tip).toBe(true);
    expect(Math.abs(paths[key].dx)).toBeLessThan(0.1);
  }
  expect(paths['请求任务'].dy).toBeGreaterThan(0);
  expect(paths['返回 task_id'].dy).toBeLessThan(0);
  expect(paths['返回 task_id'].x - paths['请求任务'].x).toBeGreaterThan(12);
});

test('Mermaid keeps distinct parallel operations and limits unnecessary turns on unfamiliar graphs', async ({page}) => {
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
      expect(result.joins.every(Boolean)).toBe(true);
      const turns = await page.locator('path.flowchart-link').evaluateAll(paths => paths.map(path => {
        const points = JSON.parse(atob(path.getAttribute('data-points')!));
        return points.length - 2;
      }));
      expect(Math.max(...turns), direction + ' ' + graph).toBeLessThanOrEqual(2);
    }
  }
});

test('Mermaid avoids repeated stair steps in grouped routes with bypass and feedback', async ({page}, info) => {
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
    expect(result.joins.every(Boolean)).toBe(true);
    const svg = page.locator('body > svg');
    await svg.screenshot({path:info.outputPath('bypass-' + direction + '.png')});
    const corners = await svg.locator('path.flowchart-link').evaluateAll(paths => paths.map(path => {
      const points: {x:number;y:number}[] = JSON.parse(atob(path.getAttribute('data-points')!));
      return points.filter((p,i) => i && i+1 < points.length &&
        (points[i-1].x !== p.x) !== (p.x !== points[i+1].x)).length;
    }));
    expect.soft(Math.max(...corners), direction).toBeLessThanOrEqual(4);
    const feedback = svg.locator('path[data-id^="L_f_a_"][marker-end]');
    const bends = await feedback.evaluate(path => JSON.parse(atob(path.getAttribute('data-points')!)).length - 2);
    expect.soft(bends, direction + ' feedback').toBeLessThanOrEqual(2);
  }
});

test('Mermaid aligns equivalent callers and returns directly to the selected caller', async ({page}, info) => {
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
    const peers = await svg.locator('g.node').filter({hasText:'服务器'}).evaluateAll(nodes =>
      nodes.map(n => n.getBoundingClientRect()).map(r => ({x:r.x+r.width/2, y:r.y+r.height/2})));
    expect(new Set(peers.map(p => p.x)).size).toBe(1);
    expect(peers[0].y).toBeLessThan(peers[1].y);
    expect(peers[1].y).toBeLessThan(peers[2].y);
    const paths = await svg.locator('path.flowchart-link').evaluateAll(paths => Object.fromEntries(paths.map(path =>
      [path.getAttribute('data-id'), JSON.parse(atob(path.getAttribute('data-points')!))])));
    for (const points of Object.values(paths)) expect(points).toHaveLength(2);
    if (kind === 'variant') {
      const crosses = await svg.evaluate(root => {
        const card = root.querySelector<SVGGraphicsElement>('g.node path.outer-path')!.getBoundingClientRect();
        const line = root.querySelector<SVGPathElement>('path[data-id="L_X_Q_0"]')!;
        for (let i = 0; i < line.getTotalLength(); i++) {
          const p = line.getPointAtLength(i).matrixTransform(line.getScreenCTM()!);
          if (p.x > card.left && p.x < card.right && p.y > card.top && p.y < card.bottom) return true;
        }
        return false;
      });
      expect(crosses).toBe(false);
    }
    const poll = paths.L_C_Q_0, reply = paths.L_Q_C_0;
    expect(poll[0].x).toBeGreaterThan(poll[1].x);
    expect(reply[0].x).toBeLessThan(reply[1].x);
    expect(reply[0].y - poll[0].y).toBeGreaterThan(12);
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
        await preview.getByRole('button',{name:'放大图片',exact:true}).click();
        await expect.poll(async()=>(await enlarged.boundingBox())!.width).toBeGreaterThan(before!.width);
        await page.keyboard.press('Escape');
      }
    }
  } finally {
    rmSync(dir,{recursive:true,force:true});
  }
});

test('Mermaid centers the main chain and keeps the feedback outside the fork', async ({page}, info) => {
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
    const vertical = direction !== 'LR' && direction !== 'RL';
    const axis = vertical ? 'x' : 'y';
    const centers = await svg.locator('g.node').evaluateAll(nodes => Object.fromEntries(nodes.map(node => {
      const box = node.getBoundingClientRect();
      return [node.id.match(/-flowchart-(\w+)-\d+$/)![1], {x:box.x+box.width/2, y:box.y+box.height/2, width:box.width}];
    })));
    const middle = (centers[branches[0]][axis] + centers[branches.at(-1)!][axis]) / 2;
    for (const id of 'AFGHI') expect.soft(centers[id][axis], direction + id).toBeCloseTo(middle, 1);
    const points = await svg.locator('path[data-id^="L_I_F_"][marker-end]').evaluate(path =>
      JSON.parse(atob(path.getAttribute('data-points')!)) as {x:number; y:number}[]);
    expect.soft(points).toHaveLength(4);
    expect.soft(points[1][axis]).toBeGreaterThan(Math.max(points[0][axis], points.at(-1)![axis]));
    expect.soft(result.detached).toEqual([]);
    expect.soft(result.joins).toEqual(Array(branches.length - 1).fill(true));
    const direct = await svg.locator('path[data-id^="L_F_G_"], path[data-id^="L_G_H_"], path[data-id^="L_H_I_"]')
      .evaluateAll(paths => paths.map(path => JSON.parse(atob(path.getAttribute('data-points')!)).length));
    expect.soft(direct).toEqual([2, 2, 2]);
    expect.soft(result.crossings).toBe(0);
    if (direction === 'TD') {
      expect.soft(result.lines.every(n => n === 1)).toBe(true);
      expect.soft(new Set([...'AFGHI'].map(id => centers[id].width)).size).toBe(1);
    }
  }
});

test('Mermaid centers independent branches and routes each return beside its own column', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const original = diagramExamples.find(e => e.name === '效率提升与两种结果')!.source;
  for (const direction of ['TD', 'BT', 'LR', 'RL']) {
    const vertical = direction === 'TD' || direction === 'BT';
    const axis = vertical ? 'x' : 'y';
    const along = vertical ? 'y' : 'x';
    const dual = direction !== 'TD';
    const source = original.replace('flowchart TD', 'flowchart ' + direction) + (dual ? '\nI --> G' : '');
    const result = await diagram(source, direction === 'BT', direction === 'LR' ? 1.25 : 1);
    const svg = page.locator('body > svg');
    await svg.screenshot({path: info.outputPath('columns-' + direction + '.png')});
    expect.soft(result.detached).toEqual([]);
    expect.soft(result.crossings).toBe(0);
    expect.soft(result.lines.every(n => n === 1)).toBe(true);
    const nodes = await svg.locator('g.node').evaluateAll(groups => Object.fromEntries(groups.map(node => {
      const {e:x, f:y} = (node as SVGGElement).transform.baseVal.getItem(0).matrix;
      return [node.id.match(/-flowchart-(\w+)-\d+$/)![1], {x, y}];
    })));
    expect.soft(nodes.A[axis]).toBeCloseTo((nodes.B[axis] + nodes.G[axis])/2);
    expect.soft(nodes.B[axis]).toBeLessThan(nodes.G[axis]);
    for (const [left,right] of ['BG','CH','DI']) expect.soft(nodes[left][along]).toBeCloseTo(nodes[right][along]);
    for (const chain of ['BCDEF', 'GHI']) {
      for (const id of chain) expect.soft(nodes[id][axis]).toBeCloseTo(nodes[chain[0]][axis]);
    }
    for (const edge of dual ? ['F_B','I_G'] : ['F_B']) {
      const points = await svg.locator('path[data-id^="L_' + edge + '_"][marker-end]').evaluate(path =>
        JSON.parse(atob(path.getAttribute('data-points')!)) as {x:number; y:number}[]);
      expect.soft(points).toHaveLength(4);
      expect.soft(points[0][along]).toBeCloseTo(nodes[edge[0]][along]);
      expect.soft(points.at(-1)![along]).toBeCloseTo(nodes[edge[2]][along]);
      expect.soft(points[1][axis]).toBeGreaterThan(points[0][axis]);
      if (edge === 'F_B') expect.soft(points[1][axis]).toBeLessThan(nodes.G[axis]);
    }
  }
});

test('Mermaid centers nested forks, unequal joins and independent exits without inventing links', async ({page}) => {
  const diagram = await routeDiagram(page);
  for (const [graph, edges, axes] of [
    ['A --> B & C\nB --> D & E\nC --> F --> G\nD --> H --> J --> D', 'AB AC BD BE CF FG DH HJ JD', ['CFG','DHJ']],
    ['A --> B & C\nB --> D --> E\nC --> E\nE --> F --> G --> E', 'AB AC BD DE CE EF FG GE', ['AEFG','BD']],
    ['A --> B & C & D\nB --> E\nC --> F --> G --> H\nD --> I', 'AB AC AD BE CF FG GH DI', ['BE','ACFGH','DI']],
  ] as const) {
    const result = await diagram('flowchart TD\n' + graph);
    expect.soft(result.edges.sort(), graph).toEqual(edges.split(' ').sort());
    expect.soft(result.detached, graph).toEqual([]);
    expect.soft(result.crossings, graph).toBe(0);
    const x = await page.locator('g.node').evaluateAll(nodes => Object.fromEntries(nodes.map(node =>
      [node.id.match(/-flowchart-(\w+)-\d+$/)![1], (node as SVGGElement).transform.baseVal.getItem(0).matrix.e])));
    for (const ids of axes) for (const id of ids) expect.soft(x[id], graph).toBeCloseTo(x[ids[0]]);
    if (graph.includes('D & E')) expect.soft(x.B).toBeCloseTo((x.D + x.E) / 2);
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
    expect.soft(loop, direction).toHaveLength(4);
    expect.soft(loop[1][axis], direction).toBeCloseTo(loop[2][axis]);
    expect.soft(loop[1][axis], direction).toBeGreaterThan(Math.max(loop[0][axis], loop.at(-1)![axis]));
    expect.soft(sign * (loop.at(-1)![along] - loop[0][along]), direction).toBeLessThan(0);
  }
});

test('Mermaid keeps partial joins and terminal branches distinct from perimeter returns', async ({page}, info) => {
  const diagram = await routeDiagram(page);
  const original = diagramExamples.find(e => e.name === '整理与日常工作')!;
  for (const direction of ['LR', 'RL', 'TD', 'BT']) {
    const across = direction === 'LR' || direction === 'RL' ? 'y' : 'x';
    const along = across === 'x' ? 'y' : 'x';
    for (const [name, source, edges, chain, loop] of [
      ['partial', original.source, original.edges, 'ABF', 'FA'],
      ['labelled', original.source.replace('C --> F', 'C -->|读取| F').replace('D --> F', 'D -->|执行| F'),
        original.edges, 'ABF', 'FA'],
      ['full', original.source + '\nE --> F', original.edges + ' EF', 'ABF', 'FA'],
      ['nested', 'flowchart LR\nA --> B & C\nB --> D & E\nD & E --> G --> H\nC --> H --> I --> A',
        'AB AC BD BE DG EG GH CH HI IA', 'AHI', 'IA'],
      ['local', 'flowchart LR\nX --> A --> B & C & D\nB --> E --> F\nC --> F --> G -->|重试| A',
        'XA AB AC AD BE EF CF FG GA', 'XAFG', 'GA'],
    ]) {
      const result = await diagram(source.replace('flowchart LR', 'flowchart ' + direction),
        direction === 'BT', direction === 'RL' ? 1.25 : 1);
      const svg = page.locator('body > svg');
      await svg.screenshot({path: info.outputPath(name + '-' + direction + '.png')});
      const key = name + ' ' + direction;
      expect.soft(result.edges.sort(), key).toEqual(edges.split(' ').sort());
      expect.soft(result.detached, key).toEqual([]);
      expect.soft(result.crossings, key).toBe(0);
      expect.soft(result.joins.every(Boolean), key).toBe(true);
      const cards = await svg.locator('g.node').evaluateAll(nodes => Object.fromEntries(nodes.map(node => {
        const {e:x, f:y} = (node as SVGGElement).transform.baseVal.getItem(0).matrix;
        const {width, height} = (node as SVGGElement).getBBox();
        return [node.id.match(/-flowchart-(\w+)-\d+$/)![1], {x, y, width, height}];
      })));
      for (const id of chain) expect.soft(cards[id][across], key).toBeCloseTo(cards.A[across], 1);
      const path = svg.locator('path[data-id^="L_' + loop[0] + '_' + loop[1] + '_"][marker-end]');
      const points = await path.evaluate(p => JSON.parse(atob(p.getAttribute('data-points')!)) as {x:number;y:number}[]);
      expect.soft(points, key).toHaveLength(4);
      expect.soft(points[0][along], key).toBeCloseTo(cards[loop[0]][along], 1);
      expect.soft(points.at(-1)![along], key).toBeCloseTo(cards.A[along], 1);
      const boundary = Math.max(...Object.values(cards).map(c => c[across] + (across === 'y' ? c.height : c.width)/2));
      expect.soft(points[1][across], key).toBeGreaterThan(boundary + 18);
      expect.soft(points[2][across], key).toBeCloseTo(points[1][across], 1);
      if (name === 'partial' || name === 'labelled') {
        expect.soft(cards.B[across], key).toBeCloseTo(cards.D[across], 1);
        expect.soft(result.tips, key).toHaveLength(7);
        // Measure the stroke at each end. A count of arrowheads alone
        // cannot tell a clean side entry from a near-coincident return.
        const faces = await svg.evaluate(root => {
          const sides: Record<string, string[]> = {B: [], F: []};
          for (const path of root.querySelectorAll<SVGPathElement>('path.flowchart-link')) {
            const [, from, to] = path.dataset.id!.split('_');
            for (const id of [from, to]) {
              if (!sides[id]) continue;
              const node = root.querySelector<SVGGElement>('g.node[id*="-flowchart-' + id + '-"]')!;
              const {e:x, f:y} = node.transform.baseVal.getItem(0).matrix;
              const {width, height} = node.getBBox();
              const p = path.getPointAtLength(id === from ? 0 : path.getTotalLength());
              sides[id].push(Math.abs(p.x - x) / width > Math.abs(p.y - y) / height
                ? (p.x > x ? 'right' : 'left') : (p.y > y ? 'bottom' : 'top'));
            }
          }
          return sides;
        });
        expect.soft(new Set(faces.B).size, key).toBe(4);
        expect.soft(new Set(faces.F).size, key).toBe(3);
        await expect(svg.locator('path[data-id^="L_E_"]')).toHaveCount(0);
      }
      if (name === 'labelled') await expect(svg.locator('g.edgeLabel')).toHaveText(['读取', '执行']);
      if (name === 'local') await expect(svg.locator('g.edgeLabel')).toHaveText('重试');
    }
  }
});

// Cover families of graphs without enumerating screenshots. Every case
// includes unequal depths, at least one terminal, and a different subset
// of the remaining arms feeding the continuation.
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
        const axis = direction === 'LR' || direction === 'RL' ? 'y' : 'x';
        const centers = await page.locator('g.node').evaluateAll(nodes => Object.fromEntries(nodes.map(node => {
          const {e:x, f:y} = (node as SVGGElement).transform.baseVal.getItem(0).matrix;
          return [node.id.match(/-flowchart-(\w+)-\d+$/)![1], {x, y}];
        })));
        for (const id of 'BYZ') expect.soft(centers[id][axis], key).toBeCloseTo(centers.A[axis], 1);
      }
    }
  }
});

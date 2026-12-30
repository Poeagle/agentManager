import {test,expect} from '@playwright/test';

test('platform font previews, reverts, persists and falls back',async({page},testInfo)=>{
 const auth=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
 await page.request.put('/api/settings',{data:{settings:{app_font_family:'Noto Sans SC',app_font_size:'15',app_theme:'light',statusline_prompted:'true'}}});await page.goto('/');
 const dialog=page.getByRole('dialog',{name:'平台管理'});
 const open=async()=>{await page.getByTitle('My account').click();await dialog.getByRole('navigation',{name:'平台管理分类'}).getByRole('button',{name:'平台设置',exact:true}).click();await dialog.getByRole('button',{name:'外观',exact:true}).click();};
 const checkNavigation = async () => {
   const tabs = dialog.getByRole('complementary',{name:'设置分类'}).getByRole('button');
   await expect(tabs).toHaveText(['普通会话','外观','辅助模型','提示词增强','发送保护']);
   const sizes = await tabs.evaluateAll(buttons => buttons.map(button => {
     const {top, height} = button.getBoundingClientRect();
     return [top, height, getComputedStyle(button).fontSize];
   }));
   expect(new Set(sizes.map(row => row.join(','))).size).toBe(1);
 };
 const bodyFont=()=>page.locator('body').evaluate(node=>getComputedStyle(node).fontFamily);
 const systemFont=await bodyFont();
 const other=await page.context().newPage();
 await other.goto('/');
 await expect(other.getByTitle('My account')).toBeVisible();
 const writes:string[]=[];
 page.on('request',r=>{if(r.method()==='PUT' && new URL(r.url()).pathname==='/api/settings') writes.push(r.url());});
 await open();
 await checkNavigation();
 await expect(dialog.getByLabel('平台字体',{exact:true})).toHaveValue('system');
 await expect(dialog.getByLabel('字体预览')).toHaveCSS('font-size','17px');
 await expect(dialog.getByLabel('字体预览')).toHaveCSS('font-family',/Source Serif 4 Variable.*Noto Serif SC Variable/);
 const client = await page.context().newCDPSession(page);
 await client.send('DOM.enable');
 await client.send('CSS.enable');
 const {root} = await client.send('DOM.getDocument');
 for (const [option, family] of [['sans', 'Noto Sans SC'], ['serif', 'Noto Serif SC'],
   ['wenkai-screen', 'LXGW WenKai'], ['xiaowei', 'ZCOOL XiaoWei'], ['source-sans', 'Source Sans 3'], ['source-serif', 'Source Serif 4']]) {
   await dialog.getByLabel('平台字体',{exact:true}).selectOption(option);
   await expect(dialog.getByRole('status').filter({hasText:'内置字体'})).toBeVisible();
   await expect.poll(async () => {
     const {nodeId} = await client.send('DOM.querySelector',{nodeId:root.nodeId,selector:'[aria-label="字体预览"]'});
     const {fonts} = await client.send('CSS.getPlatformFontsForNode',{nodeId});
     return fonts.filter(font => font.isCustomFont).map(font => font.familyName).join(',');
   }).toContain(family);
   if (option === 'wenkai-screen') {
     await page.evaluate(() => document.fonts.ready);
     await page.screenshot({path:testInfo.outputPath('font-wenkai.png')});
   }
 }
 await client.detach();
 const comparison = dialog.locator('.font-comparison');
 await comparison.locator('summary').click();
 const wenkai = comparison.getByRole('button',{name:/霞鹜文楷/});
 await wenkai.click();
 await expect(wenkai).toHaveAttribute('aria-pressed','true');
 await expect(dialog.getByLabel('平台字体',{exact:true})).toHaveValue('wenkai-screen');
 await page.evaluate(()=>document.fonts.ready);
 await comparison.screenshot({path:testInfo.outputPath('font-comparison.png')});
 await comparison.locator('summary').click();
 const slider=dialog.getByRole('slider',{name:'应用字体大小'});
 const groupLabel = dialog.getByRole('navigation',{name:'平台管理分类'}).getByText('个人',{exact:true});
 const checkScale = async (size:number) => {
   await expect(groupLabel).toHaveCSS('font-size',11 * size / 16 + 'px',{timeout:1500});
   await expect(comparison.locator('summary')).toHaveCSS('font-size',12 * size / 16 + 'px');
   await expect(page.locator('.workspace-brand')).toHaveCSS('font-size',13 * size / 16 + 'px');
 };
 await checkScale(16);
 await slider.fill('20');
 await checkScale(20);
 await slider.fill('32');
 await checkScale(32);
 const chooser = dialog.getByLabel('平台字体',{exact:true});
 // Native selects can report a line-height of "normal". Compare against
 // the browser's intrinsic height for the same options and font.
 const heights = await chooser.evaluate(node => {
   const probe = node.cloneNode(true) as HTMLSelectElement;
   probe.removeAttribute('id');
   probe.style.cssText = 'position:absolute; visibility:hidden; height:auto; min-height:0';
   node.after(probe);
   const natural = probe.offsetHeight;
   probe.remove();
   return {actual:node.getBoundingClientRect().height, natural};
 });
 expect(heights.actual).toBeGreaterThanOrEqual(heights.natural);
 await page.screenshot({path:testInfo.outputPath('font-largest.png')});
 await slider.fill('10');
 await expect(groupLabel).toHaveCSS('font-size','8px');
 await expect(comparison.locator('summary')).toHaveCSS('font-size','8px');
 await slider.fill('13');
 await checkScale(13);
 await expect(dialog.getByLabel('字体预览')).toHaveCSS('font-size','13px');
 await dialog.getByLabel('平台字体',{exact:true}).selectOption('yahei');await expect.poll(bodyFont).toMatch(/^"?Microsoft YaHei/);
 await expect.poll(()=>dialog.locator('.settings-panel-shell').evaluate(node=>getComputedStyle(node).fontFamily)).toContain('Microsoft YaHei');
 await dialog.getByRole('button',{name:'关闭平台管理'}).click();await expect.poll(bodyFont).toBe(systemFont);await expect(page.locator('html')).toHaveCSS('font-size','16px');
 await open();await checkScale(16);await slider.fill('15');await dialog.getByLabel('平台字体',{exact:true}).selectOption('custom');await dialog.getByLabel('自定义字体名称',{exact:true}).fill('DejaVu Serif');await expect.poll(bodyFont).toContain('DejaVu Serif');
 await expect(dialog.getByLabel('字体预览')).toContainText('项目、对话与任务进展');await page.screenshot({path:testInfo.outputPath('platform-font-preview.png')});
 await dialog.getByRole('button',{name:'保存设置',exact:true}).click();await expect(dialog.getByRole('button',{name:'已保存',exact:true})).toBeVisible();
 expect(writes).toHaveLength(0);
 expect((await(await page.request.get('/api/settings')).json()).settings).toMatchObject({app_font_family:'Noto Sans SC',app_font_size:'15'});
 await other.reload();
 await expect(other.getByTitle('My account')).toBeVisible();
 await expect(other.locator('body')).toHaveCSS('font-family',systemFont);
 await expect(other.locator('html')).toHaveCSS('font-size','16px');
 await other.close();
 const newTab=await page.context().newPage();
 await newTab.goto('/');
 await expect(newTab.locator('body')).toHaveCSS('font-family',/DejaVu Serif/);
 await expect(newTab.locator('html')).toHaveCSS('font-size','15px');
 await newTab.close();
 await page.reload();await expect.poll(bodyFont).toContain('DejaVu Serif');
 await expect(page.locator('html')).toHaveCSS('font-size','15px');
 await open();await checkScale(15);await expect(slider).toHaveValue('15');await expect(dialog.getByLabel('自定义字体名称',{exact:true})).toHaveValue('DejaVu Serif');
 await dialog.getByLabel('平台字体',{exact:true}).selectOption('custom');await dialog.getByLabel('自定义字体名称',{exact:true}).fill('MissingFontForFallback');
 await expect.poll(bodyFont).toContain('MissingFontForFallback');expect(await bodyFont()).toContain('sans-serif');
 await expect(dialog.getByRole('status').filter({hasText:'中文已回退'})).toContainText('英文已回退',{timeout:3000});
 await page.setViewportSize({width:390,height:844});await dialog.getByLabel('平台字体',{exact:true}).scrollIntoViewIfNeeded();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await checkNavigation();await page.screenshot({path:testInfo.outputPath('platform-font-mobile.png')});
 await dialog.getByRole('button',{name:'关闭平台管理'}).click();await expect.poll(bodyFont).toContain('DejaVu Serif');
 await page.setViewportSize({width:1280,height:720});await open();
 await expect(slider).toHaveValue('15');
 await expect(dialog.getByLabel('自定义字体名称',{exact:true})).toHaveValue('DejaVu Serif');
 await slider.fill('16');await dialog.getByLabel('平台字体',{exact:true}).selectOption('system');await dialog.getByRole('button',{name:'保存设置',exact:true}).click();await expect(dialog.getByRole('button',{name:'已保存',exact:true})).toBeVisible();expect((await (await page.request.get('/api/settings')).json()).settings).toMatchObject({app_font_family:'Noto Sans SC',app_font_size:'15'});
 await page.reload();await expect.poll(bodyFont).toBe(systemFont);expect(writes).toHaveLength(0);
});

test('file preview fragment navigation stays in the sandbox', async ({page}) => {
  await page.route('**/fragment-host', route => route.fulfill({contentType:'text/html',body:'<iframe sandbox="allow-scripts"></iframe>'}));
  await page.goto('/fragment-host');
  await page.evaluate(async () => {
    const modulePath = '/src/lib/html-preview.ts';
    const {buildHtmlPreview} = await import(modulePath);
    const result = await buildHtmlPreview('<a href="#code">代码与公式</a><div style="height:900px"></div><pre id="code">print(42)</pre>', '/demo/file.html', '/demo', {}, new AbortController().signal);
    document.querySelector('iframe')!.srcdoc = result.html;
  });
  const frame = page.frameLocator('iframe');
  await frame.getByText('代码与公式').click();
  await expect(frame.locator('#code')).toBeInViewport();
  await expect(page).toHaveURL(/fragment-host$/);
});

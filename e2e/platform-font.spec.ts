import {test,expect} from './settings-fixture';

test('platform font previews, reverts, persists and falls back',async({page},testInfo)=>{
 const auth=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
 await page.request.put('/api/settings',{data:{settings:{app_font_family:'Noto Sans SC',app_font_size:'15',app_theme:'light',statusline_prompted:'true'}}});await page.goto('/');
 const dialog=page.getByRole('dialog',{name:'平台管理'});
 const open=async()=>{await page.getByTitle('My account').click();await dialog.getByRole('navigation',{name:'平台管理分类'}).getByRole('button',{name:'平台设置',exact:true}).click();await dialog.getByRole('button',{name:'外观',exact:true}).click();};
 const checkNavigation = async () => {
   const tabs = dialog.getByRole('complementary',{name:'设置分类'}).getByRole('button');
   await expect(tabs).toHaveText(['外观','提示词增强','远程实例','发送保护']);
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
 const menu=page.getByRole('dialog',{name:'选择平台字体'});
 const picker=dialog.getByRole('button',{name:'平台字体',exact:true});
 const choose=async(name:RegExp)=>{
   await picker.click();
   await page.getByRole('dialog',{name:'选择平台字体'}).locator('.font-picker-list').getByRole('button',{name}).click();
 };
 await expect(picker).toContainText('阅读默认');
 await expect(dialog.getByLabel('字体预览')).toHaveCSS('font-size','17px');
 await expect(dialog.getByText('输入框 · Agent 0123')).toHaveCSS('font-weight','400',{timeout:1500});
 await expect(dialog.getByLabel('字体预览')).toHaveCSS('font-weight','400',{timeout:1200});
 await expect(dialog.getByLabel('字体预览')).toHaveCSS('font-family',/Source Serif 4 Variable.*Noto Serif SC Variable/);
 const client = await page.context().newCDPSession(page);
 await client.send('DOM.enable');
 await client.send('CSS.enable');
 const {root} = await client.send('DOM.getDocument');
 const renderedFonts = async (selector: string) => {
   const {nodeId} = await client.send('DOM.querySelector',{nodeId:root.nodeId,selector});
   const {fonts} = await client.send('CSS.getPlatformFontsForNode',{nodeId});
   return fonts.filter(font => font.isCustomFont).map(font => font.familyName).join(',');
 };
 const prose = '[aria-label="字体预览"]';
 await choose(/人文阅读/);
 const reply = dialog.getByLabel('字体预览');
 await expect(reply).toHaveCSS('font-size','16px',{timeout:1500});
 await expect(reply).toHaveCSS('font-weight','400');
 await expect(dialog.getByText('下一步 · What’s next')).toBeVisible();
 for (const [selector, families] of [
   [`div:has(+ ${prose})`, ['Newsreader', 'Noto Serif SC']],
   [prose, ['Inter', 'Noto Sans SC']],
   [`${prose} + div`, ['Inter', 'Noto Sans SC']],
   [`${prose} ~ code`, ['JetBrains Mono']],
 ] as const) {
   for (const family of families) await expect.poll(() => renderedFonts(selector)).toContain(family);
 }
 await dialog.getByLabel('字体预览').locator('..').screenshot({path:testInfo.outputPath('humanist.png')});
 for (const [option, family] of [['sans', 'Noto Sans SC'], ['serif', 'Noto Serif SC'],
   ['wenkai-screen', 'LXGW WenKai'], ['xiaowei', 'ZCOOL XiaoWei'], ['source-sans', 'Source Sans 3'], ['source-serif', 'Source Serif 4']]) {
   await choose(option === 'wenkai-screen' ? /霞鹜文楷 · 屏幕版/ : new RegExp(family));
   await expect(dialog.getByRole('status').filter({hasText:'内置字体'})).toBeVisible();
   await expect.poll(() => renderedFonts(prose)).toContain(family);
   if (option === 'wenkai-screen') {
     await page.evaluate(() => document.fonts.ready);
     await page.screenshot({path:testInfo.outputPath('font-wenkai.png')});
   }
 }
 await client.detach();
 await choose(/霞鹜文楷 · 屏幕版/);
 await expect(picker).toContainText('霞鹜文楷');
 await page.setViewportSize({width:1280,height:900});
 await picker.click();
 await menu.getByLabel('字体来源').selectOption({label:'内置'});
 const comparison = page.getByRole('dialog',{name:'选择平台字体'}).locator('.font-picker-list');
 await expect(comparison.getByRole('button')).toHaveCount(8);
 for (const label of ['阅读默认', '内置黑体']) {
   const row = comparison.getByRole('button',{name:new RegExp(label)});
   await expect(row.getByText('阅读与排版 · Agents 123')).toHaveCSS('font-weight', '400');
 }
 await expect(comparison.getByRole('button',{name:/霞鹜文楷/})).toHaveAttribute('aria-pressed','true');
 await page.evaluate(()=>document.fonts.ready);
 await menu.screenshot({path:testInfo.outputPath('font-comparison.png')});
 await menu.getByRole('button',{name:'关闭选择平台字体'}).click();
 await expect(picker).toBeFocused();
 await page.setViewportSize({width:1280,height:720});
 const slider=dialog.getByRole('slider',{name:'应用字体大小'});
 const groupLabel = dialog.getByRole('navigation',{name:'平台管理分类'}).getByText('个人',{exact:true});
 const checkScale = async (size:number) => {
   await expect(groupLabel).toHaveCSS('font-size',11 * size / 16 + 'px',{timeout:1500});
   await expect(dialog.locator('.font-picker-heading')).toHaveCSS('font-size',12 * size / 16 + 'px');
   await expect(page.locator('.workspace-brand')).toHaveCSS('font-size',13 * size / 16 + 'px');
 };
 await checkScale(16);
 await slider.fill('20');
 await checkScale(20);
 await slider.fill('32');
 await checkScale(32);
 const chooser = dialog.getByLabel('平台字体',{exact:true});
 // The trigger must fit its label even at the maximum font size.
 const heights = await chooser.evaluate(node => {
   const probe = node.cloneNode(true) as HTMLButtonElement;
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
 await expect(dialog.locator('.font-picker-heading')).toHaveCSS('font-size','8px');
 await slider.fill('13');
 await checkScale(13);
 await expect(dialog.getByLabel('字体预览')).toHaveCSS('font-size','13px');
 await choose(/微软雅黑/);await expect.poll(bodyFont).toMatch(/^"?Microsoft YaHei/);
 await expect.poll(()=>dialog.locator('.settings-panel-shell').evaluate(node=>getComputedStyle(node).fontFamily)).toContain('Microsoft YaHei');
 await dialog.getByRole('button',{name:'关闭平台管理'}).click();await expect.poll(bodyFont).toBe(systemFont);await expect(page.locator('html')).toHaveCSS('font-size','16px');
 await open();await checkScale(16);await slider.fill('15');await dialog.getByRole('button',{name:'自定义字体'}).click();await dialog.getByLabel('自定义字体名称',{exact:true}).fill('DejaVu Serif');await expect.poll(bodyFont).toContain('DejaVu Serif');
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
 await dialog.getByRole('button',{name:'自定义字体'}).click();await dialog.getByLabel('自定义字体名称',{exact:true}).fill('MissingFontForFallback');
 await expect.poll(bodyFont).toContain('MissingFontForFallback');expect(await bodyFont()).toContain('sans-serif');
 await expect(dialog.getByRole('status').filter({hasText:'中文已回退'})).toContainText('英文已回退',{timeout:3000});
 await page.setViewportSize({width:390,height:844});await dialog.getByLabel('平台字体',{exact:true}).scrollIntoViewIfNeeded();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await checkNavigation();await page.screenshot({path:testInfo.outputPath('platform-font-mobile.png')});
 await dialog.getByRole('button',{name:'关闭平台管理'}).click();await expect.poll(bodyFont).toContain('DejaVu Serif');
 await page.setViewportSize({width:1280,height:720});await open();
 await expect(slider).toHaveValue('15');
 await expect(dialog.getByLabel('自定义字体名称',{exact:true})).toHaveValue('DejaVu Serif');
 await slider.fill('16');await choose(/阅读默认/);await dialog.getByRole('button',{name:'保存设置',exact:true}).click();await expect(dialog.getByRole('button',{name:'已保存',exact:true})).toBeVisible();expect((await (await page.request.get('/api/settings')).json()).settings).toMatchObject({app_font_family:'Noto Sans SC',app_font_size:'15'});
 await page.reload();await expect.poll(bodyFont).toBe(systemFont);expect(writes).toHaveLength(0);
});

for (const width of [1420,390]) test('file preview fragment navigation stays in the sandbox '+width, async ({page}) => {
  await page.setViewportSize({width,height:780});
  await page.route('**/fragment-host', route => route.fulfill({contentType:'text/html',body:'<iframe sandbox="allow-scripts"></iframe>'}));
  await page.goto('/fragment-host');
  await page.evaluate(async () => {
    const modulePath = '/src/lib/html-preview.ts';
    const {buildHtmlPreview} = await import(modulePath);
    window.addEventListener('message',event=>{
      if(event.data?.type==='octoally-preview-link') document.body.dataset.link=event.data.href;
    });
    const result = await buildHtmlPreview('<a href="#code">代码与公式</a><div style="height:900px"></div><pre id="code">print(42)</pre><math><mi>x</mi></math><button onclick="this.textContent=42">计算</button><a href="guide.html">文档</a>', '/demo/file.html', '/demo', {}, new AbortController().signal);
    document.querySelector('iframe')!.srcdoc = result.html;
  });
  const frame = page.frameLocator('iframe');
  await frame.getByText('代码与公式').click();
  await expect(frame.locator('#code')).toBeInViewport();
  await expect(frame.locator('math')).toHaveCount(1);
  await frame.getByText('计算').click();
  await expect(frame.locator('button')).toHaveText('42');
  await frame.getByText('文档').click();
  await expect(page.locator('body')).toHaveAttribute('data-link','guide.html');
  expect(await frame.locator('pre').evaluate(el=>[location.href,window.origin,el.textContent]))
    .toEqual(['about:srcdoc#code','null','print(42)']);
  await expect(page).toHaveURL(/fragment-host$/);
});

test('local families are searchable, paged, previewed and saved without uploading the list', async ({page}, info) => {
  const auth=await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',
    {data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
  await page.request.put('/api/settings',{data:{settings:{app_theme:'light',statusline_prompted:'true'}}});
  await page.addInitScript(() => {
    Object.defineProperty(window, 'queryLocalFonts', {configurable:true, value:async () => [
      {family:'STFangsong', fullName:'华文仿宋'},
      {family:'FandolFang', fullName:'Fandol 仿宋'},
      {family:'朱雀仿宋（预览版）', postscriptName:'ZhuqueFangsong-Regular'},
      {family:'朱雀仿宋（预览版）', postscriptName:'ZhuqueFangsong-Bold'},
      ...Array.from({length:2650}, (_,i)=>({family:'Fixture Sans '+i})),
    ]});
  });
  const leaks:string[]=[];
  page.on('request',request=>{
    if (/Fixture Sans|ZhuqueFangsong|朱雀仿宋/.test(request.url()+(request.postData()??''))) leaks.push(request.method());
  });
  await page.goto('/');
  const dialog=page.getByRole('dialog',{name:'平台管理'});
  const open=async()=>{
    await page.getByTitle('My account').click();
    await dialog.getByRole('navigation',{name:'平台管理分类'}).getByRole('button',{name:'平台设置',exact:true}).click();
    await dialog.getByRole('button',{name:'外观',exact:true}).click();
    await dialog.getByRole('button',{name:'平台字体',exact:true}).click();
  };
  await open();
  const menu=page.getByRole('dialog',{name:'选择平台字体'});
  const list=menu.locator('.font-picker-list');
  const checkCenter=async()=>{
    await expect(menu).toBeVisible({timeout:2500});
    const box=await menu.boundingBox();
    const {width,height}=page.viewportSize()!;
    expect(box!.x+box!.width/2).toBeCloseTo(width/2,0);
    expect(box!.y+box!.height/2).toBeCloseTo(height/2,0);
    expect(await menu.evaluate(node=>node.scrollWidth-node.clientWidth)).toBe(0);
  };
  await checkCenter();
  await menu.getByRole('button',{name:'读取本机字体'}).click();
  await expect(menu.getByText('2653 个字体家族')).toBeVisible();
  await expect(list.getByRole('button')).toHaveCount(24);
  const sample=list.getByText('阅读与排版 · Agents 123',{exact:true}).first();
  await expect(sample).toHaveCSS('text-align','center');
  const first=await sample.boundingBox();
  expect(Math.abs(first!.x+first!.width/2-page.viewportSize()!.width/2)).toBeLessThan(2);
  const filters=menu.getByLabel('字体来源');
  const top=(await filters.boundingBox())!.y;
  await list.evaluate(el=>el.scrollTop=el.scrollHeight);
  expect((await filters.boundingBox())!.y).toBe(top);
  await menu.screenshot({path:info.outputPath('local-families.png')});
  await menu.getByRole('button',{name:'下一页字体'}).click();
  await expect(list.getByRole('button').first()).toContainText('Fixture Sans 21');
  await expect(list.getByRole('button').first()).toBeInViewport();
  await list.getByRole('button').last().click();
  await dialog.getByRole('button',{name:'平台字体',exact:true}).click();
  const selected=list.getByRole('button',{name:/Fixture Sans 44/,pressed:true});
  await expect(selected).toBeInViewport({ratio:1});
  await filters.selectOption({label:'本机'});
  await menu.getByLabel('字体分类').selectOption({label:'仿宋'});
  expect((await filters.boundingBox())!.y).toBe(top);
  await expect(list.getByRole('button')).toHaveCount(3);
  await expect(list.getByRole('button',{name:/华文仿宋/}).locator('span').last()).toHaveCSS('font-family',/STFangsong/);
  await menu.screenshot({path:info.outputPath('fangsong.png')});
  const search=menu.getByRole('searchbox',{name:'搜索字体'});
  await search.fill('zhuque fangsong bold');
  expect((await filters.boundingBox())!.y).toBe(top);
  await expect(list.getByRole('button')).toHaveCount(1);
  await search.fill('朱雀');
  await list.getByRole('button',{name:/朱雀仿宋/}).click();
  await expect(dialog.getByLabel('字体预览')).toHaveCSS('font-family',/朱雀仿宋（预览版）/);
  await dialog.getByRole('button',{name:'保存设置',exact:true}).click();
  await expect(dialog.getByRole('button',{name:'已保存',exact:true})).toBeVisible();
  await page.reload();
  await expect(page.locator('body')).toHaveCSS('font-family',/朱雀仿宋（预览版）/);
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'permissions', {value:{query: async () => ({state:'granted'})}});
  });
  await open();
  await expect(menu.getByRole('button',{name:'刷新本机字体'})).toBeVisible();
  await expect(menu.getByLabel('字体来源')).toHaveValue('');
  await search.fill('朱雀');
  await expect(list.getByRole('button',{name:/朱雀仿宋/})).toHaveAttribute('aria-pressed','true');
  await expect(list.locator('[aria-pressed=true]')).toBeInViewport();
  await search.press('Escape');
  await expect(dialog.getByLabel('平台字体',{exact:true})).toBeFocused();
  await dialog.getByRole('button',{name:'关闭平台管理'}).click();
  await page.reload();
  await page.evaluate(()=>Object.defineProperty(window,'queryLocalFonts',{value:async()=>{throw new DOMException('denied','NotAllowedError');}}));
  await open();
  await page.setViewportSize({width:390,height:844});
  await menu.getByRole('button',{name:'读取本机字体'}).click();
  await expect(menu.getByText(/未获本机字体权限/)).toBeVisible();
  await checkCenter();
  await expect(list.getByRole('button',{name:/阅读默认/})).toBeVisible();
  await list.scrollIntoViewIfNeeded();
  await expect(list.getByRole('button').first()).toBeInViewport();
  expect(await list.evaluate(node=>node.scrollWidth-node.clientWidth)).toBe(0);
  await menu.screenshot({path:info.outputPath('font-picker-mobile.png')});
  await search.press('Escape');
  await expect(list).toBeHidden();
  await dialog.getByRole('button',{name:'自定义字体',exact:true}).click();
  await dialog.getByLabel('自定义字体名称').fill('Test (Regular)');
  await expect(dialog.getByRole('button',{name:'保存设置',exact:true})).toBeEnabled();
  expect(leaks).toEqual([]);
});

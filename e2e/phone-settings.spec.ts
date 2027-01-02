import { touchScreen } from './phone-touch';
import { expect, test, type Page } from '@playwright/test';

for (const shell of [false, true]) {
  test.describe(shell ? 'Agents iOS' : 'Safari', () => {
    test.use({
      hasTouch: true,
      isMobile: true,
      viewport: { width: 390, height: 844 },
      userAgent: 'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148' + (shell ? ' AgentsMobile/2' : ''),
    });
    async function phoneManagement(page: Page) {
      const status = await (await page.request.get('/api/auth/status')).json();
      const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
        data: { username: 'e2e-admin', password: 'test-password' },
      });
      expect(auth.ok()).toBeTruthy();
      await page.request.put('/api/settings', {
        data: { settings: { statusline_prompted: 'true', app_theme: 'light' } },
      });
      // Mirror a mixed list with stale, unsupported and current balances.
      const catalog = await (await page.request.get('/api/agent-management')).json();
      const codex = catalog.agents.find((item:{agent:{id:string}})=>item.agent.id==='codex').state;
      const providers = ['Atlas','North','Test-API','Luna','Edge'].map((name,index)=>({
        ...codex.providers[0], id:'sample-'+index, name, enabled:true, status:'ready',
        authentication:{mode:'api', method:'API Key'}, fields:[{key:'protocol',value:['responses','gemini','anthropic_messages','chat_completions','gemini'][index]},{key:'baseUrl',value:'https://gateway.invalid/v1'},{key:'providerRateMultiplier',value:'0.2'}],
      }));
      codex.providers = [...providers, ...codex.providers];
      catalog.upstreams = [{id:'gateway',name:'gateway.invalid',baseUrl:'https://gateway.invalid/v1',initialize:[],keys:providers},{
        id:'demo',name:'Studio',baseUrl:'https://studio.invalid/v1',initialize:[],
        keys:['Pro','Build'].map((name,index)=>({...providers[index],name,id:'sample-key-'+index,
          models:['demo-model'],defaultModel:'demo-model',fields:[{key:'protocol',value:index?'gemini':'responses'}]})),
      }];
      await page.route('**/api/claude/environments', route=>route.fulfill({json:{environments:[
        {id:'sample',name:'Test Claude',enabled:true,can_control:true},
      ]}}));
      await page.route('**/api/claude/environments/sample/balance*', route=>route.fulfill({json:{
        amount:15.25,status:'available',todayActualCost:3.25,
      }}));
      await page.route('**/api/codex/environments', route=>route.fulfill({json:{environments:
        providers.map(({name,id})=>({id:'provider:'+id,name,enabled:true,kind:'provider',auth_mode:'api'}))}}));
      await page.route('**/api/agent-management{,?view=upstreams}', route=>route.fulfill({json:catalog}));
      await page.route('**/api/agent-management/codex/providers/sample-*', route=>
        route.fulfill({json:{provider:providers.find(item=>route.request().url().endsWith(item.id))}}));
      await page.route('**/api/codex/environments/*sample-*/insights*', route=>route.fulfill({json:{usage:{
        initialized:true,partial:false,timezone:'UTC',rows:[],
      }}}));
      await page.route('**/api/codex/environments/*sample-*/balance', route=>{
        const index = Number(route.request().url().split('/').at(-2)?.slice(-1));
        return route.fulfill({json:index===3 ? {error:'unsupported'} :
          {status:index===0?'stale':'available', amount: [91.1,90.23,0,0,48.8][index], currency:'USD', todayActualCost:[2.37,1.55,0,0,3.10][index], todayRequests:[143,28,0,0,395][index], origin:'https://api.example.test'}});
      });
      await page.context().clearCookies();
      await page.goto('/');
      await expect(page.getByLabel('用户名')).toBeVisible();
      const change = page.getByRole('link', { name: '更改服务器' });
      await expect(change).toHaveCount(shell ? 1 : 0, { timeout: 2500 });
      await page.getByLabel('用户名').fill('e2e-admin');
      await page.getByLabel('密码', { exact: true }).fill('test-password');
      await page.getByRole('button', { name: '登录', exact: true }).tap();
      const tabs = page.getByRole('navigation', { name: '手机主导航' });
      await expect(tabs).toBeVisible({ timeout: 4000 });
      await tabs.getByRole('button', { name: '我的', exact: true }).tap();
      const dialog = page.getByRole('dialog', { name: '平台管理' });
      const nav = dialog.getByRole('navigation', { name: '平台管理分类' });
      await expect(nav).toBeVisible();
      return {dialog, nav, tabs, change};
    }
    test('phone Usage opens analysis before separate account management', async ({page},info)=>{
      const {dialog,nav}=await phoneManagement(page);
      await nav.getByRole('button',{name:'Provider',exact:true}).tap();
      const content=dialog.locator('.manager-content');
      const entry = content.getByRole('button',{name:'Usage',exact:true});
      await expect(entry).toHaveCount(1);
      await expect(content.getByRole('button',{name:/^(Codex|Claude) 用量$/})).toHaveCount(0);
      await entry.tap();
      const global = page.getByRole('dialog',{name:'全局分析'});
      await expect(global.getByRole('combobox',{name:'统计粒度'})).toBeVisible();
      expect(await global.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
      await global.getByRole('button',{name:'账号管理'}).tap();
      const usage = page.getByRole('dialog',{name:'Usage',exact:true});
      await expect(usage).toBeVisible();
      await expect(usage.getByText('2.37',{exact:true}).first()).toBeVisible();
      await expect(usage.getByLabel('统计维度')).toHaveCount(0);
      await expect(usage.getByText('每日项目用量')).toHaveCount(0);
      await page.screenshot({path:info.outputPath('phone-usage.png')});
      await usage.getByRole('tab',{name:/Test Claude/}).tap();
      await expect(usage.getByText('3.25',{exact:true})).toBeInViewport({ratio:1});
      await usage.getByRole('button',{name:'关闭Usage'}).tap();
      await global.getByRole('button',{name:'关闭全局分析'}).tap();
      await expect(content).toBeVisible();
    });
    test('phone settings offers account, Provider, appearance, font size and reload', async ({
      page,
    }, info) => {
      const {dialog,nav,tabs,change}=await phoneManagement(page);
      const themes = nav.getByRole('button', { name: '外观', exact: true });
      const account = nav.getByRole('button', { name: '我的账户', exact: true });
      const appearance = dialog.getByRole('group', { name: '手机外观' });
      await expect(nav.getByRole('button')).toHaveText(['我的账户','Provider','外观','字体与字号','刷新应用'], {timeout:1800});
      await expect(appearance).toBeHidden();
      await expect(change).toHaveCount(0);
      await expect(dialog.getByRole('heading', { name: '我的' })).toHaveCount(0);
      await page.screenshot({ path: info.outputPath('mine.png'), animations: 'disabled' });
      const html = page.locator('html');
      const tint = page.locator('meta[name="theme-color"]');
      async function checkStatusSurface(hex: string, rgb: string) {
        await expect(html).toHaveCSS('background-color', rgb, {timeout:1200});
        await expect(page.locator('body')).toHaveCSS('background-color', rgb);
        await expect(tint).toHaveAttribute('content', hex);
      }
      await expect(page.locator('meta[name="apple-mobile-web-app-status-bar-style"]'))
        .toHaveAttribute('content', 'black-translucent', {timeout:1200});
      await themes.tap();
      await appearance.getByRole('button', { name: '深色' }).tap();
      await expect(html).toHaveAttribute('data-theme', 'midnight');
      await checkStatusSurface('#1e1d1b', 'rgb(30, 29, 27)');
      await dialog.getByRole('button',{name:'返回管理分类'}).tap();
      const fonts = nav.getByRole('button', { name: '字体与字号', exact: true });
      await fonts.tap();
      const sizes = dialog.getByRole('group', { name: '正文字号' });
      const preview = dialog.getByRole('group', { name: '字体预览' }).locator('p').last();
      const question = dialog.getByRole('group', { name: '字体预览' }).locator('p').first();
      const family = dialog.getByRole('combobox', { name: '字体', exact: true });
      await expect(family).toHaveValue('Microsoft YaHei');
      await expect(question).toHaveCSS('font-family', /^"Microsoft YaHei",/, { timeout: 1500 });
      await expect(dialog.locator('.phone-font-family [role=status]')).toContainText(/中文.*英文/);
      await page.screenshot({ path: info.outputPath('phone-font-default.png') });
      await expect(question).toHaveCSS('font-weight', '400');
      await expect(preview).toHaveCSS('font-family', await question.evaluate(el => getComputedStyle(el).fontFamily));
      await expect(preview).toHaveCSS('font-weight', '400');
      await expect(preview).toHaveCSS('font-size', '16px');
      await family.selectOption('人文阅读');
      await expect(preview.locator('strong')).toHaveCSS('font-family', /Newsreader Variable.*Noto Serif SC Variable/);
      await expect(preview.locator('strong')).toHaveCSS('font-weight','600');
      await expect(dialog.getByText('下一步 · What’s next')).toHaveCSS('font-family', /Newsreader Variable/);
      await expect(preview).toHaveCSS('font-family', await question.evaluate(el => getComputedStyle(el).fontFamily));
      await expect(preview).toHaveCSS('font-size', '16px');
      await expect(question).toHaveCSS('font-family', /Inter Variable.*Noto Sans SC Variable/);
      await family.selectOption('Noto Serif SC');
      await expect(preview).toHaveCSS('font-family', /Noto Serif SC Variable/);
      await expect(question).toHaveCSS('font-family', await preview.evaluate(el => getComputedStyle(el).fontFamily));
      await family.selectOption('Noto Sans SC');
      await expect(preview).toHaveCSS('font-family', /Inter Variable.*Noto Sans SC Variable/);
      await expect(dialog.locator('.phone-font-family [role=status]')).toHaveText('内置字体 · 无需安装');
      for (const size of [14, 18, 20, 22]) {
        const button = sizes.getByRole('button', { name: String(size), exact: true });
        await button.tap();
        await expect(button).toHaveAttribute('aria-pressed', 'true');
        await expect(preview).toHaveCSS('font-size', size + 'px');
        await expect(dialog.locator('.phone-font-note')).toHaveCSS('font-size', 14 * size / 16 + 'px', {timeout:1500});
      }
      const superTab = tabs.getByRole('button', { name: 'Super Agent', exact: true });
      await expect(superTab).toHaveCSS('font-size', '16.5px');
      expect((await superTab.locator('svg').boundingBox())!.height).toBe(23);
      expect(await tabs.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath('font-night.png') });
      await dialog.getByRole('button', { name: '返回管理分类' }).tap();
      const refresh = nav.getByRole('button', { name: '刷新应用', exact: true });
      await expect(refresh).toBeInViewport({ ratio: 1, timeout: 1500 });
      expect((await refresh.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      const address = page.url();
      await Promise.all([
        page.waitForEvent('framenavigated', { predicate: frame => frame === page.mainFrame(), timeout: 5000 }),
        refresh.tap(),
      ]);
      await expect(tabs.getByRole('button', { name: 'Agent', exact: true })).toHaveAttribute('aria-current', 'page');
      expect(page.url()).toBe(address);
      expect(await page.evaluate(() => (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming).type)).toBe('reload');
      await expect(html).toHaveAttribute('data-theme', 'midnight');
      await checkStatusSurface('#1e1d1b', 'rgb(30, 29, 27)');
      await tabs.getByRole('button', { name: '我的', exact: true }).tap();
      await expect(fonts).toHaveCSS('font-size', '22px');
      await themes.tap();
      await expect(appearance.getByRole('button', { name: '深色' })).toHaveAttribute('aria-pressed', 'true');
      await page.screenshot({ path: info.outputPath('night.png'), animations: 'disabled' });
      await appearance.getByRole('button', { name: '浅色' }).tap();
      await expect(html).toHaveAttribute('data-theme', 'light');
      await checkStatusSurface('#fbfaf7', 'rgb(251, 250, 247)');
      await appearance.getByRole('button', { name: '跟随系统' }).tap();
      await page.emulateMedia({ colorScheme: 'dark' });
      await expect(html).toHaveAttribute('data-theme', 'midnight');
      await checkStatusSurface('#1e1d1b', 'rgb(30, 29, 27)');
      await page.emulateMedia({ colorScheme: 'light' });
      await expect(html).toHaveAttribute('data-theme', 'light');
      await checkStatusSurface('#fbfaf7', 'rgb(251, 250, 247)');
      await dialog.getByRole('button',{name:'返回管理分类'}).tap();
      for (const name of ['我的账户', 'Provider', '外观', '字体与字号']) {
        await nav.getByRole('button', { name, exact: true }).tap();
        await expect(dialog.locator('.manager-navigation')).toBeHidden();
        const content = dialog.locator('.manager-content');
        await expect(content).toBeVisible();
        if (name === 'Provider') {
          const entry = content.getByRole('button',{name:'Usage',exact:true});
          await expect(content.getByRole('tab',{name:'其他接入'})).toHaveCount(0);
          const more=content.getByRole('button',{name:'筛选和更多配置'});
          await more.tap();
          await expect(content.getByRole('button',{name:'Anthropic Messages'})).toHaveCount(0);
          await more.tap();
          await content.getByRole('button',{name:'新增上游'}).tap();
          const editor=page.getByRole('dialog',{name:'新增上游'});
          await editor.getByLabel('上游名称').fill('Mobile gateway');
          await editor.getByLabel('API 地址').fill('https://gateway.example.invalid/v1');
          await expect(editor.getByRole('button',{name:'保存并添加 Key'})).toBeEnabled();
          expect(await editor.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
          page.once('dialog',dialog=>dialog.accept());
          await editor.getByRole('button',{name:'关闭新增上游'}).tap();
          const group=content.getByRole('table',{name:'上游与 Key'});
          await expect(group.getByRole('columnheader')).toHaveText(['Key 名称','协议','余额','请求','今日费用','操作']);
          const gateway=group.getByRole('button',{name:/gateway.invalid/}).first();
          const atlas=group.getByRole('row').filter({hasText:'Atlas'}).first();
          await expect(atlas).toContainText('$91.10');
          await expect(atlas).toContainText('过期');
          await expect(group.getByText('$0.00',{exact:true}).first()).toBeVisible();
          await expect(group.getByText('不支持',{exact:true})).toBeVisible();
          await gateway.tap();
          await expect(atlas).toHaveCount(0);
          await gateway.tap();
          await expect(atlas).toBeVisible();
          await page.evaluate(()=>document.fonts.ready);
          for(const width of [320,390]){
            await page.setViewportSize({width,height:844});
            await expect(content.getByRole('tab',{name:'模型 API'})).toBeInViewport({ratio:1});
            await expect(content.getByRole('tab',{name:'Agent 程序'})).toBeInViewport({ratio:1});
            await expect(entry).toBeInViewport({ratio:1});
            expect(await atlas.locator('.phone-key-name').evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
            expect(await group.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
            expect(await group.locator('tbody > tr').evaluateAll(rows=>rows.map(r=>r.getBoundingClientRect().height).filter(h=>h>48))).toEqual([]);
            await page.screenshot({path:info.outputPath('keys-large-'+width+'.png')});
          }
          const normal=await page.addStyleTag({content:'html{font-size:16px!important}'});
          await page.screenshot({path:info.outputPath('keys.png')});
          await group.getByRole('button',{name:'查看 Pro 详情'}).tap();
          await expect(group.getByRole('button',{name:'编辑 Key Pro'})).toBeVisible();
          await expect(group.getByRole('button',{name:'删除 Key Pro'})).toBeVisible();
          await expect(group.getByText('demo-model',{exact:true}).first()).toBeVisible();
          await page.screenshot({path:info.outputPath('key-details.png')});
          await group.getByRole('button',{name:'收起 Pro 详情'}).tap();
          await normal.evaluate(el=>el.remove());
          await content.evaluate(el=>el.scrollTop=0);
          await atlas.getByRole('button',{name:/查看/}).tap();
          await expect(group.getByText('余额 $91.10 · 已过期')).toBeVisible();
          await expect(group.getByRole('button',{name:/编辑 Key Atlas/})).toBeVisible();
          await page.screenshot({path:info.outputPath('key-details-large.png')});
          await atlas.getByRole('button',{name:/收起/}).tap();
          await expect(group.getByText('余额 $91.10 · 已过期')).toHaveCount(0);
          await content.getByRole('searchbox',{name:'搜索 Provider'}).fill('Luna');
          await expect(group.getByRole('row').filter({hasText:'Luna'})).toHaveCount(1);
          await expect(group.getByText('Atlas')).toHaveCount(0);
          await content.getByRole('searchbox',{name:'搜索 Provider'}).clear();
          await page.route('**/api/settings/agent-programs',route=>route.fulfill({json:{programs:[]}}));
          await page.route('**/api/settings/agent-programs/progress',route=>route.fulfill({json:{jobs:[]}}));
          await content.getByRole('tab',{name:'Agent 程序'}).tap();
          await expect(content.getByText('已安装 0 / 0')).toBeVisible();
          await expect(content.getByRole('heading',{name:/Agent 程序/})).toHaveCount(0);
          await page.route('**/api/agent-management/customer-keys', route=>route.fulfill({json:{
            keys:[],internal_keys:[],internal_usage:[],local_only:true,
            accounts:[{id:'sdk-test',name:'测试订阅',enabled:true,models:[],sdk:{agent_id:'codex',environment_id:'native',
              settings_id:'internal-sdk-test',forwarding:'direct',concurrency:4,instances:1,idle_seconds:120}}],
          }}));
          await content.getByRole('tab',{name:'官方账号'}).tap();
          await expect(entry).toBeVisible();
          const list=content.getByRole('table',{name:'Agent Provider'});
          const models=list.getByRole('row').filter({hasText:'Codex'}).first().getByRole('button',{name:/模型/});
          await models.tap();
          await expect(models).toHaveAttribute('aria-expanded','true');
          await list.getByRole('button',{name:'SDK 设置 · 测试订阅'}).tap();
          const sdk = page.getByRole('dialog',{name:'SDK 设置 · 测试订阅'});
          await expect(sdk.getByLabel('账号 SDK 总并发')).toHaveValue('4');
          await sdk.getByRole('button',{name:'取消'}).tap();
          await models.tap();
          await expect(models).toHaveAttribute('aria-expanded','false');
          await expect(list.getByRole('button',{name:/编辑 .* · Claude/})).toHaveCount(0);
          await expect(list.getByText('Anthropic',{exact:true}).first()).toBeVisible();
        }
        await expect(content.getByText('正在加载…', { exact: true })).toHaveCount(0);
        await expect(content).not.toBeEmpty();
        for (const width of [320, 390, 844]) {
          await page.setViewportSize({ width, height: width === 844 ? 390 : 780 });
          await expect
            .poll(() => content.evaluate((el) => el.scrollWidth - el.clientWidth), {
              message: name + ' ' + width,
              timeout: 2500,
            })
            .toBeLessThanOrEqual(1);
          await expect(dialog.getByRole('button', { name: '返回管理分类' })).toBeInViewport({ ratio: 1 });
          await expect(dialog.getByRole('button', { name: '关闭平台管理' })).toBeInViewport({ ratio: 1 });
          if (name === 'Provider') {
            await content.getByRole('button',{name:'Usage',exact:true}).evaluate(button=>button.parentElement!.scrollIntoView({block:'start'}));
            const list = content.getByRole('table',{name:'Agent Provider'});
            await expect(list.locator('thead')).toHaveCount(1);
            for (const target of [content.getByRole('button',{name:'Usage',exact:true}),
              content.getByRole('button',{name:'添加官方账号'}), content.getByRole('button',{name:'重新检测'}),
              list.getByRole('button',{name:/模型/}).first()]) {
              const box = await target.boundingBox();
              expect(box?.width).toBeGreaterThanOrEqual(44);
              expect(box?.height).toBeGreaterThanOrEqual(44);
            }
            const shortcut = content.getByRole('button',{name:'Usage',exact:true});
            const modelApi=content.getByRole('tab',{name:'模型 API'});
            expect((await shortcut.boundingBox())!.y).toBeCloseTo((await modelApi.boundingBox())!.y,0);
            expect(await shortcut.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
            if (width !== 844) await page.screenshot({path:info.outputPath('phone-providers-'+width+'.png')});
          }
          if (name === '字体与字号') {
            await expect(family).toHaveValue('Noto Sans SC');
            await expect(preview).toHaveCSS('font-family', /Inter Variable.*Noto Sans SC Variable/);
            expect(await content.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
            await expect(sizes.getByRole('button', { name: '22' })).toHaveAttribute('aria-pressed', 'true');
            for (const button of await sizes.getByRole('button').all()) {
              expect((await button.boundingBox())!.width).toBeGreaterThanOrEqual(44);
            }
            await page.screenshot({ path: info.outputPath('font-' + width + '.png') });
          }
          if (width === 390 && name === '我的账户')
            await page.screenshot({ path: info.outputPath('settings.png') });
        }
        await page.setViewportSize({ width: 390, height: 844 });
        if (name === '字体与字号') {
          await dialog.getByRole('button', { name: '恢复默认' }).tap();
          await expect(preview).toHaveCSS('font-size', '16px');
          await expect(family).toHaveValue('Microsoft YaHei');
          await expect(preview).toHaveCSS('font-family', /^"Microsoft YaHei",/);
        }
        const finger = touchScreen(page);
        try {
          if (name === '我的账户') {
            await expect(content.getByRole('button',{name:'退出登录'})).toBeVisible();
            await expect(content.getByRole('button',{name:'修改密码'})).toBeVisible();
            await expect(content.getByRole('button', { name: '切换用户' })).toBeVisible();
            await expect(content.getByRole('button', { name: '切换平台' })).toHaveCount(0);
            await finger.start([96, 25]);
            await finger.move([215, 25]);
            await expect(dialog).toHaveAttribute('data-swipe', '', { timeout: 700 });
            await expect(dialog.locator('.manager-navigation')).toBeVisible({ timeout: 1200 });
            await page.screenshot({ path: info.outputPath('settings-swipe.png') });
            await finger.move([100, 25]);
            await finger.end();
            await expect(dialog.locator('.manager-navigation')).toBeHidden();
            await expect(content).toBeVisible();
          }
          const x = shell ? 295 : 96;
          await finger.start([x, 25]);
          await finger.move([shell ? 366 : 220, 25]);
          await finger.end();
          await expect(nav).toBeVisible({ timeout: 2000 });
          await expect(content).toBeHidden();
          await expect(tabs.getByRole('button', { name: '我的' })).toHaveAttribute('aria-current', 'page');
        } finally {
          await finger.detach();
        }
      }
      await page.setViewportSize({ width: 390, height: 435 });
      await themes.tap();
      await expect(appearance).toBeVisible();
      const finger = touchScreen(page);
      try {
        await finger.start([90, 155]);
        await finger.move([235, 155]);
        await finger.end();
        await expect(nav).toBeVisible({ timeout: 2000 });
        await expect(account).toBeVisible();
      } finally {
        await finger.detach();
      }
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(appearance).toBeHidden();
      await tabs.getByRole('button', { name: 'Agent', exact: true }).tap();
      await expect(dialog).toBeHidden();
      await expect(tabs).toBeVisible();
    });
  });
}

test.describe('phone development server stability', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
  test('skips the dev reload socket while keeping the workspace stream', async ({ page }) => {
    const status = await (await page.request.get('/api/auth/status')).json();
    const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
      data: { username: 'e2e-admin', password: 'test-password' },
    });
    expect(login.ok()).toBeTruthy();
    const sockets: string[] = [];
    page.on('websocket', (socket) => sockets.push(new URL(socket.url()).pathname));
    await page.goto('/');
    await expect(page.getByRole('navigation', { name: '手机主导航' })).toBeVisible();
    await expect.poll(() => sockets.includes('/api/stream')).toBe(true);
    expect(sockets).not.toContain('/');
  });
});

test('desktop development server keeps the live update socket', async ({ page }) => {
  const paths: string[] = [];
  page.on('websocket', (socket) => paths.push(new URL(socket.url()).pathname));
  await page.goto('/');
  await expect.poll(() => paths.includes('/')).toBe(true);
});

test.describe('mobile account sessions',()=>{
  test.use({hasTouch:true,isMobile:true,viewport:{width:390,height:844}});
  test('switches verified users and requires authentication after sign-out',async({page},info)=>{
    const status=await (await page.request.get('/api/auth/status')).json();
    const login={username:'e2e-admin',password:'test-password'};
    expect((await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{data:login})).ok()).toBe(true);
    const other={username:'phone-second-'+info.retry,password:'test-password'};
    expect((await page.request.post('/api/users',{data:{...other,role:'member'}})).ok()).toBe(true);
    await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true'}}});
    await page.goto('/');
    const me=page.getByRole('navigation',{name:'手机主导航'}).getByRole('button',{name:'我的',exact:true});
    const dialog=page.getByRole('dialog',{name:'平台管理'});
    async function accounts(username:string, expectedSize: number, newSize?: number){
      await me.tap();
      const fontMenu = dialog.getByRole('button', { name: '字体与字号', exact: true });
      await expect(fontMenu).toHaveCSS('font-size', expectedSize + 'px');
      await fontMenu.tap();
      const family = dialog.getByRole('combobox', { name: '字体', exact: true });
      await expect(family).toHaveValue(newSize ? 'Microsoft YaHei' : 'Noto Sans SC');
      if (newSize) {
        await family.selectOption(username === other.username ? 'Noto Serif SC' : 'Noto Sans SC');
        await dialog.getByRole('group', { name: '正文字号' }).getByRole('button', { name: String(newSize) }).tap();
      }
      await dialog.getByRole('button', { name: '返回管理分类' }).tap();
      if (username === other.username) {
        await dialog.getByRole('button',{name:'Provider',exact:true}).tap();
        await expect(dialog.getByRole('button',{name:/新增上游|添加 Key|Anthropic Messages/})).toHaveCount(0);
        await dialog.getByRole('tab',{name:'官方账号'}).tap();
        const claude=dialog.getByRole('row').filter({hasText:'Claude'}).first();
        const models=claude.getByRole('button',{name:/的模型/});
        await models.tap();
        await expect(models).toHaveAttribute('aria-expanded','true');
        await expect(dialog.getByRole('button',{name:'编辑',exact:true})).toHaveCount(0);
        await expect(dialog.getByRole('button',{name:/添加官方账号|编辑 .* ·/})).toHaveCount(0);
        await expect(dialog.getByRole('button',{name:'Usage',exact:true})).toHaveCount(0);
        expect((await page.request.put('/api/agent-management/upstreams',{data:{}})).status()).toBe(403);
        await dialog.getByRole('button',{name:'返回管理分类'}).tap();
      }
      await dialog.getByRole('button',{name:'我的账户'}).tap();
      await expect(dialog.locator('.account-identity')).toContainText(username);
      await dialog.getByRole('button',{name:'切换用户'}).tap({timeout:1800});
    }
    await accounts(login.username, 16, 20);
    const add=dialog.getByRole('button',{name:'添加用户'});
    await dialog.getByLabel('用户名',{exact:true}).fill(other.username);
    await dialog.getByLabel('密码',{exact:true}).fill('invalid-password');
    await add.tap();
    await expect(dialog.getByRole('alert')).toBeVisible();
    await expect(dialog.locator('.account-identity')).toContainText(login.username);
    await dialog.getByLabel('密码',{exact:true}).fill(other.password);
    await Promise.all([page.waitForEvent('framenavigated', {timeout:6000}),add.tap()]);
    await accounts(other.username, 16, 18);
    const back=dialog.getByRole('button',{name:'切换到 '+login.username});
    await expect(back).toBeVisible();
    await page.screenshot({path:info.outputPath('accounts.png')});
    expect(await page.evaluate(()=>document.cookie.includes('session') || JSON.stringify(localStorage).includes('test-password'))).toBe(false);
    await Promise.all([page.waitForEvent('framenavigated',{timeout:6000}),back.tap()]);
    await accounts(login.username, 20);
    await dialog.getByRole('button',{name:'退出 '+other.username}).tap();
    await expect(dialog.getByRole('button',{name:'切换到 '+other.username})).toHaveCount(0);
    await dialog.getByRole('button',{name:'退出登录',exact:true}).tap();
    await expect(page.getByRole('button',{name:'登录',exact:true})).toBeVisible();
    expect((await page.request.get('/api/auth/accounts')).status()).toBe(401);
  });
});

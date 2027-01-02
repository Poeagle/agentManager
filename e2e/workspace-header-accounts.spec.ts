import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

test('keeps account actions on one line directly above the API key table', async ({page}, testInfo) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: {username:'e2e-admin',password:'test-password'},
  });
  expect(login.ok()).toBeTruthy();
  await page.request.put('/api/settings', {data:{settings:{statusline_prompted:'true'}}});
  await page.goto('/');
  await page.getByTitle('My account').click();
  const dialog = page.getByRole('dialog',{name:'平台管理'});
  const actions = ['修改密码','退出登录','新建 API'].map(name=>dialog.getByRole('button',{name,exact:true}));
  const table = dialog.getByRole('table',{name:'API Key 列表'});
  await expect(table).toBeVisible();
  await expect(dialog.locator('..')).toHaveCSS('backdrop-filter','none');
  await expect(dialog.getByRole('heading',{name:'平台管理'})).toHaveCSS('font-size','16px');
  for (const width of [1280,900,390,320]) {
    await page.setViewportSize({width,height:800});
    for (const action of actions) await expect(action).toBeInViewport({ratio:1});
    const boxes = await Promise.all(actions.map(async action=>(await action.boundingBox())!));
    const centers = boxes.map(box=>box.y+box.height/2);
    expect(Math.max(...centers)-Math.min(...centers)).toBeLessThan(2);
    for (const box of boxes) expect(box.height).toBeCloseTo(28, 3);
    await expect(table.getByText('暂无 API Key')).toBeInViewport({ratio:1,timeout:2000});
    if (width>=900) {
      const identity = (await dialog.getByText(/e2e-admin/).first().boundingBox())!;
      expect(Math.abs(identity.y+identity.height/2-centers[0])).toBeLessThan(3);
    }
    const gap = (await table.boundingBox())!.y - Math.max(...boxes.map(box=>box.y+box.height));
    expect(gap).toBeGreaterThanOrEqual(4);
    expect(gap).toBeLessThanOrEqual(9);
    expect(await dialog.locator('[data-section="account"]').evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
    if (width===1280 || width===320) await dialog.screenshot({path:testInfo.outputPath(`account-${width}.png`)});
  }
  await actions[2].click();
  await expect(page.getByRole('dialog',{name:'新建 API'})).toBeVisible();
});

test('keeps a single Usage entry and switches Provider pages on narrow screens', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 900, height: 900 });
  const status = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBeTruthy();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true', app_theme: 'light' } } });
  const path = join(process.cwd(), '.test-data', 'e2e', 'header-accounts');
  mkdirSync(path, { recursive: true });
  const created = await page.request.post('/api/projects', { data: { name: 'Header accounts', path } });
  expect(created.ok()).toBeTruthy();
  const { project } = await created.json();
  await page.request.put('/api/user-state/app', {
    data: { value: { projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}` } },
  });

  const names = ['xindu', 'ds', 'luna', 'demo.invalid · GPT', '超长账号名'.repeat(18)];
  let releaseAccounts!: () => void;
  const pendingAccounts = new Promise<void>(resolve => { releaseAccounts = resolve; });
  let listRequests = 0;
  let remainingPercent = 75;
  let checkedAt = '2026-01-01T00:00:00.000Z';
  let reportCheckpoint = '2026-01-01T00:00:00.000Z';
  let publish: ((type: string) => void) | undefined;
  await page.routeWebSocket('**/api/stream', socket => {
    publish = type => socket.send(JSON.stringify({ type }));
  });
  await page.route('**/api/codex/balance-groups/{shared,solo}/insights**', route=>route.fulfill({
    json:{usage:{initialized:true,timezone:'UTC',rows:[{date:'2026-12-30',cwd:'/demo',tokens:{total_tokens:100},
      models:[{model:'model-a',tokens:{total_tokens:60}},{model:'model-b',tokens:{total_tokens:40}}]}]}},
  }));
  const balanceRequests: string[] = [];
  await page.route('**/api/codex/environments', async route => {
    listRequests++;
    await pendingAccounts;
    await route.fulfill({ json: { environments: names.map((name, index) => ({
      id: `provider:${index}`, name, kind: 'provider', enabled: true, auth_mode: 'api', allowed_user_ids: null,
      ...(index < 3 && {balance_group:'shared'}),
      ...(index===3 && {balance_group:'solo'}),
    })).concat({ id: 'account:fixture', name: '测试订阅账号', kind: 'account', enabled: true, auth_mode: 'account', allowed_user_ids: null }) } });
  });
  const models = ['demo-model','demo-b','demo-c','demo-d','demo-e'];
  await page.route('**/api/agent-management/model-catalog', route => route.fulfill({json:{
    models:models.map(model=>({model,api_pricing:{currency:'USD',bands:[{rates:{input:2,cached:0.1,output:10}}]}})),
  }}));
  await page.route('**/api/codex/environments/*/balance', route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-2)!);
    balanceRequests.push(id);
    if (id === 'provider:0') return route.fulfill({json: {auth_mode:'api',status:'unavailable',error:'unauthorized'}});
    return route.fulfill({json: {auth_mode: 'api', status: 'available',
      ...(['provider:1','provider:2'].includes(id) && {accountName:'xindu',origin:'https://xindu.xyz'}),
      ...(id==='provider:3' && {origin:'https://api.deepseek.com',accountName:'ds'}),
      ...(['provider:1','provider:3'].includes(id) && {checkedAt,upstreamRate:0.04,groupRate:0.04,
        peakRateEnabled:false,averageDurationMs:10700,rpm:0,tpm:0,
        todayRequests:470,todayActualCost:3.47,todayCost:86.75,todayTokens:148430000,
        todayInputTokens:13870000,todayCacheReadTokens:134200000,todayCacheWriteTokens:0,todayOutputTokens:360000,
        totalRequests:12996,totalActualCost:139.27,totalCost:2015.20,totalTokens:1204700000,
        totalInputTokens:176000000,totalCacheReadTokens:1024000000,totalCacheWriteTokens:0,totalOutputTokens:4700000,
        modelStats:models.map((model,i)=>({model,requests:10413-i,inputTokens:133950000,cacheReadTokens:850740000,
          cacheWriteTokens:0,outputTokens:3680000,totalTokens:988370000,cost:1893.81,actualCost:121.52,accountCost:1857.18})),
        dailyUsage:[{date:'2026-12-31',requests:470,actualCost:3.47}]}),
      amount: ['provider:1','provider:2'].includes(id) ? 63.17 : 24.68, currency: 'USD'}});
  });
  await page.route(/\/api\/codex\/environments\/[^/]+\/insights(?:\?.*)?$/, route => route.fulfill({
    json: {usage: {rows: [], timezone: 'UTC', initialized: true, checked_at: reportCheckpoint}},
  }));
  await page.route('**/api/codex/environments/*/reset-credits', route => route.fulfill({
    json: {account: {email: null, plan: null}, resets: null},
  }));
  await page.route('**/api/codex/environments/*/quota', route => route.fulfill({
    json: { quota: { remainingPercent, usedPercent: 100 - remainingPercent, checkedAt } },
  }));
  await page.route('**/api/claude/environments', route=>route.fulfill({json:{environments:[
    {id:'team',name:'Team Provider',enabled:true,can_control:true,provider:'team'},
    {id:'other',name:'Other',enabled:true,can_control:true,provider:'other'},
    {id:'hidden',name:'Hidden Provider',enabled:true,can_control:false},
  ]}}));
  let walletAvailable = true;
  await page.route(/\/api\/claude\/environments\/[^/]+\/balance(?:\?.*)?$/,route=>walletAvailable
    ? route.fulfill({json:{status:'available',amount:44.72,currency:'CNY',todayActualCost:1.05}})
    : route.fulfill({status:503,json:{error:'余额暂不可用'}}));
  await page.route('**/api/claude/environments/*/insights*',route=>{
    const tokens={input_tokens:100,cached_input_tokens:70,output_tokens:30,reasoning_output_tokens:null,total_tokens:130};
    const api_cost={amount:5.56,coverage:{covered:1,total:1}};
    const project_name=route.request().url().includes('/team/')?'Team history':'Other history';
    return route.fulfill({json:{usage:{timezone:'Asia/Shanghai',api_pricing:{currency:'USD',today:{...api_cost,date:'2026-12-01'}},
      rows:[{date:'2026-12-01',cwd:'/fixture',project_name,tokens,models:[{model:'claude-test',tokens,api_cost}]}]}}});
  });
  await page.route('**/api/agent-management/claude', route => route.fulfill({
    json: { state: { authentication: { status: 'authenticated', method: 'oauth_token' },
      providers:[{id:'team',defaultModel:'claude-test-model',enabled:true,status:'ready'}] } },
  }));

  const header = page.locator('.workspace-header');
  const account = header.getByTitle('My account');
  const providers = header.getByRole('region', { name: 'Agent Provider 状态' });
  const resources = header.getByLabel('部署服务器资源');
  const usage = providers.getByRole('button', {name:'Usage', exact:true});
  await page.goto('/');
  try {
    await expect(usage).toBeVisible();
    await expect.poll(() => listRequests).toBe(1);
    await expect(providers.getByRole('button',{name:/^(Codex|Claude)$/})).toHaveCount(0);
  } finally {
    releaseAccounts();
  }
  await expect(usage).toHaveCount(1);
  await expect(header).toHaveCSS('border-bottom-width','0px',{timeout:1500});
  await expect(header).toHaveCSS('background-image',/linear-gradient/);
  const resize = page.locator('.workspace-navigation-resize');
  await expect(resize).toHaveCSS('width','1px');
  await expect(resize).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
  expect(await resize.evaluate(node=>getComputedStyle(node,'::before').backgroundImage)).toBe('none');
  expect(await resize.evaluate(node=>parseFloat(getComputedStyle(node,'::before').width))).toBeGreaterThanOrEqual(9);
  await expect(usage).toHaveText('Usage');
  await expect(resources.getByRole('button')).toHaveCount(3);
  await page.evaluate(() => document.fonts.ready);
  const {gaps, textTops, clip, controlsCount} = await header.evaluate(element => {
    const controls = Array.from(element.querySelectorAll('.workspace-header-providers > button[aria-haspopup="dialog"], .server-resource-indicator > button'));
    const textTops: number[] = [];
    const bounds = controls.map(control => {
      const range = document.createRange();
      const walker = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        range.selectNodeContents(walker.currentNode);
        textTops.push(range.getBoundingClientRect().top);
      }
      if (control.matches('.workspace-provider-status')) return control.getBoundingClientRect();
      range.selectNodeContents(control);
      return range.getBoundingClientRect();
    });
    const gaps = bounds.slice(1).map((rect, index) => rect.left - bounds[index].right);
    const {y, height} = element.getBoundingClientRect();
    const clip = {x: bounds[0].left - 4, y, width: bounds.at(-1)!.right - bounds[0].left + 8, height};
    return {gaps, textTops, clip, controlsCount: controls.length};
  });
  await page.screenshot({clip, path: testInfo.outputPath('header-status.png')});
  expect(textTops.length).toBeGreaterThanOrEqual(controlsCount);
  expect(new Set(textTops).size, `文字顶部坐标 ${textTops}`).toBe(1);
  expect(gaps).toHaveLength(3);
  expect(Math.min(...gaps)).toBeGreaterThanOrEqual(0);
  expect(Math.abs(gaps[1]-gaps[2])).toBeLessThan(1);
  await usage.click();
  await page.getByRole('tab',{name:/Team Provider/}).click();
  await expect(page.getByRole('dialog', { name: 'Usage' })).toContainText('Claude Code 原生账号已登录');
  await expect(page.getByRole('dialog',{name:'Usage'})).toContainText('Team Provider');
  await expect(page.getByRole('dialog',{name:'Usage'})).toContainText('claude-test-model');
  await expect(page.getByText('Hidden Provider')).toHaveCount(0);
  const claudeDialog=page.getByRole('dialog',{name:'Usage'});
  await expect(claudeDialog.getByRole('tab',{name:'Team Provider (44.72)'})).toHaveAttribute('aria-selected','true');
  const claudeWallet = claudeDialog.getByRole('table',{name:'Provider 钱包与实际扣费'});
  await expect(claudeWallet).toContainText('1.05');
  const providerName = claudeWallet.getByRole('button',{name:'查看 Team Provider 上游用量'});
  await providerName.click();
  const claudeDetails = page.getByRole('dialog',{name:'Team Provider 上游用量'});
  await expect(claudeDetails.getByRole('table')).toContainText('1.05');
  await expect(claudeDetails.getByRole('tab')).toHaveCount(1);
  await expect(claudeDetails.getByRole('tab',{name:'概览'})).toBeVisible();
  await claudeDetails.getByRole('button',{name:/关闭/}).click();
  await expect(providerName).toBeFocused();
  await expect(claudeWallet.getByRole('columnheader',{name:'今日预估费用'})).toBeVisible({timeout:3000});
  await expect(claudeWallet.getByRole('cell',{name:'5.56'})).toBeVisible();
  const walletBox = (await claudeWallet.boundingBox())!;
  const filtersBox = (await claudeDialog.getByLabel('统计维度').boundingBox())!;
  expect(filtersBox.y - walletBox.y - walletBox.height).toBeLessThanOrEqual(10);
  await expect(claudeDialog.getByRole('table',{name:'用量统计'})).toContainText('Team history');
  await expect(claudeDialog).not.toContainText(/CNY|USD|[$¥]/);
  await expect(claudeDialog.locator('[title*="USD"], [title*="CNY"]')).toHaveCount(0);
  const refresh = claudeDialog.getByRole('button',{name:'刷新 Claude 状态'});
  walletAvailable = false;
  await refresh.click();
  await expect(claudeDialog.getByText('读取失败',{exact:true})).toBeVisible();
  await expect(claudeDialog.getByText('Team history')).toBeVisible();
  walletAvailable = true;
  await refresh.click();
  await expect(claudeDialog.getByRole('tab',{name:'Team Provider (44.72)'})).toBeVisible();
  await claudeDialog.getByRole('button',{name:'展开本页'}).click();
  await expect(claudeDialog.getByRole('row').filter({hasText:'Team history'})).toContainText('130');
  await expect(claudeDialog.getByText('claude-test',{exact:true})).toHaveCount(0);
  await expect(claudeDialog.getByRole('option',{name:'模型'})).toHaveCount(0);
  await claudeDialog.getByLabel('搜索项目或目录').fill('missing');
  await expect(claudeDialog.getByText('所选范围暂无用量记录')).toBeVisible();
  await claudeDialog.getByRole('tab',{name:/Other/}).click();
  await expect(claudeDialog.getByText('Other history')).toBeVisible();
  for(const width of [1600,390,320,900]) {
    await page.setViewportSize({width,height:900});
    await expect(claudeDialog).toBeInViewport({ratio:1});
    expect(Math.round((await claudeDialog.boundingBox())!.width)).toBe(Math.min(1450,width-32));
    expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(width);
  }
  await page.keyboard.press('Escape');
  await expect(usage).toBeFocused();
  await expect.poll(() => balanceRequests.length).toBe(names.length);

  const initialAccountRight = await account.evaluate(button => button.getBoundingClientRect().right);
  const initialRailWidth = (await providers.boundingBox())!.width;
  await usage.click();
  const dialog = page.getByRole('dialog', { name: 'Usage' });
  await expect(dialog.getByRole('tab',{name:'内部转发'})).toHaveCount(1);
  const globalButton=dialog.getByRole('button',{name:'全局分析',exact:true});
  for (const width of [320,390,1366,900]) {
    await page.setViewportSize({width,height:900});
    await expect(globalButton).toBeInViewport({ratio:1});
    const close=dialog.getByRole('button',{name:'关闭Usage',exact:true});
    const b=await globalButton.boundingBox();
    expect(b!.x+b!.width).toBeLessThan((await close.boundingBox())!.x);
    await globalButton.click({trial:true});
    await close.click({trial:true});
  }
  await globalButton.click();
  const globalAnalysis=page.getByRole('dialog',{name:'全局分析',exact:true});
  await expect(globalAnalysis.getByRole('button',{name:'刷新',exact:true})).toBeVisible();
  await globalAnalysis.getByRole('button',{name:'关闭全局分析'}).click();
  const endpoint='**/api/agent-management/upstreams/insights?**';
  let resume!:()=>void;
  const pending = new Promise<void>(resolve=>{resume=resolve;});
  await page.route(endpoint, async route=>{
    const metrics=(requests:number)=>({requests,priced:requests,input:requests*9000,read:requests*8000,fresh:requests*1000,output:requests*1000,total:requests*10000,
      cost:requests*.01,perMillion:1,costPerRequest:0.01,hit:92,rpm:requests/1440,tools:requests*2});
    const at=Date.UTC(2027,0,1,0);
    const points=[32,48,115,77,69,91,145,215,78,130].map((n,i)=>({...metrics(n),at:at+i*3600000,until:at+(i+1)*3600000,hit:80+n%20}));
    const groups=[['Atlas',560],['Nova',255],['Orbit',125],['Spark',60]].map(([name,n])=>({id:name,name,...metrics(Number(n))}));
    const dimension=new URL(route.request().url()).searchParams.get('group');
    if(dimension==='project') await pending;
    const options={model:groups.map(g=>g.id),project:['work'],agent:['tab'],session:['native'],turn:['t'],engine:['e'],account:['a'],effort:['low'],context:['small'],cacheState:['命中']};
    const many=Array.from({length:20},(_,i)=>({id:'p'+i,name:'Project '+i,...metrics(50)}));
    const mixed={mixed:true,cost:12,perMillion:null,costPerRequest:null,costByUnit:[{unit:'CNY',priced:200,cost:4,perMillion:2,costPerRequest:.02},{unit:'USD',priced:800,cost:8,perMillion:1,costPerRequest:.01}]};
    const fees=dimension==='engine';
    await route.fulfill({json:{points:fees?points.map(p=>({...p,...mixed})):points,summary:{...metrics(1000),...(fees?mixed:{})},options,accessibleAgents:['tab'],names:{agent:{tab:'UI'}},
      groups:dimension==='project'?many:fees?[{...metrics(1000),...mixed,id:'low',name:'low'}]:dimension==='agent'?[{...metrics(1000),id:'tab',name:'UI'}]:groups,
      keys:[],rows:[],count:1000,page:1,interval:'hour',timezone:'Asia/Shanghai'}});
  });
  await globalButton.click();
  const grid=globalAnalysis.getByRole('table',{name:'用量分布'});
  const trend=globalAnalysis.getByRole('slider',{name:'多指标趋势'});
  const metric=(name:string)=>grid.getByRole('checkbox',{name,exact:true});
  await expect(grid.getByRole('columnheader').first()).toContainText('时间');
  await expect(grid.getByRole('row')).toHaveCount(12);
  await expect(globalAnalysis.locator('.ri-sum')).toContainText('92%');
  await expect(globalAnalysis.locator('.ri-sum')).toContainText('1,000');
  await expect(globalAnalysis.locator('.ri-sum')).toContainText('10');
  await expect(trend.locator('.ri-combo')).toHaveCount(1);
  await expect(trend.locator('[data-series="read"]')).toBeVisible();
  await page.setViewportSize({width:1366,height:900});
  await trend.press('ArrowRight');
  await globalAnalysis.screenshot({path:test.info().outputPath('default.png')});
  await trend.press('Home');
  await expect(metric('输出')).not.toBeChecked();
  await metric('输出').check();
  await expect(trend.locator('[data-series="output"]')).toBeVisible();
  await trend.press('ArrowRight');
  for(const text of ['09:00','请求次数 48','缓存读取 384K','未缓存输入 48K','输出 48K','缓存率 88%','预估费用 0.48']) await expect(trend).toContainText(text);
  const line=grid.locator('tr.ri-linked');
  await expect(line).toContainText('09:00');
  await expect(line).toContainText('432K');
  await expect(line).toContainText('0.48');
  await expect(line).toContainText('88%');
  await expect(trend.locator('.ri-cursor')).toHaveCount(1);
  await globalAnalysis.screenshot({path:test.info().outputPath('combined.png')});
  for(const k of ['输出','请求次数','缓存读取','未缓存输入'])await metric(k).uncheck();
  await expect(trend.locator('.ri-combo')).toHaveCount(1);
  await expect(trend.locator('[data-series="requests"]')).toHaveCount(0);
  await expect(grid.getByRole('columnheader',{name:/请求次数/})).toBeVisible();
  for(const k of ['请求次数','缓存读取','未缓存输入'])await metric(k).check();
  await grid.getByRole('button',{name:'请求次数排序'}).click();
  await expect(grid.locator('tbody tr').first()).toContainText('215');
  await expect(metric('请求次数')).toBeChecked();
  await globalAnalysis.getByRole('button',{name:'模型',exact:true}).click();
  await expect(grid.locator('tbody tr').first()).toContainText('Atlas');
  await expect(grid.locator('tbody tr').first()).toContainText('56%');
  for (const width of [1366,390,320,900]) {
    await page.setViewportSize({width,height:850});
    await expect(globalAnalysis.getByRole('button',{name:'关闭全局分析'})).toBeInViewport({ratio:1});
    for(const part of ['header','.ri-body']) expect(await globalAnalysis.locator(part).evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    expect(await grid.locator('tbody .ri-name').first().evaluate(el=>el.clientHeight)).toBeLessThan(28);
    await globalAnalysis.screenshot({path:test.info().outputPath(`requests-${width}.png`)});
  }
  await grid.getByText('Atlas',{exact:true}).click();
  await expect(page.getByRole('dialog',{name:'全局分析'}).last().locator('.ri-lock')).toContainText('Atlas');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog',{name:'全局分析'})).toHaveCount(1);
  await expect(globalAnalysis.locator('.ri-path')).toHaveCount(0);
  const dims=globalAnalysis.getByRole('group',{name:'分组维度'});
  await expect.soft(dims).not.toContainText('模型请求 · 按',{timeout:100});
  await expect.soft(dims.getByRole('combobox')).toHaveCount(0,{timeout:100});
  const stable=async()=>[Math.round((await globalAnalysis.boundingBox())!.y),await dims.evaluateAll(els=>els.length?Math.round(els[0].getBoundingClientRect().y):-1)];
  const initial=await stable();
  await dims.getByRole('button',{name:'项目'}).click();
  try {
    await page.waitForTimeout(150);
    expect.soft(await stable()).toEqual(initial);
    await expect.soft(globalAnalysis.getByRole('slider')).toBeVisible({timeout:100});
  } finally {resume();}
  await expect(globalAnalysis.getByRole('columnheader').first()).toHaveText('项目');
  expect.soft(await stable()).toEqual(initial);
  await expect(dims).not.toContainText(/推理档位|缓存状态/);
  await expect(globalAnalysis.getByLabel('费用币种')).toHaveCount(0);
  await dims.getByRole('button',{name:'引擎',exact:true}).click();
  await expect(globalAnalysis.locator('.ri-sum')).toContainText('12');
  const filters=globalAnalysis.getByRole('group',{name:'用量筛选'});
  await filters.getByRole('button',{name:'模型筛选'}).click();
  await filters.getByLabel('Atlas').check();
  const multi=page.waitForRequest(req=>new URL(req.url()).searchParams.get('multi')===JSON.stringify({model:['Atlas','Nova']}));
  await filters.getByLabel('Nova').check();await multi;
  await filters.getByRole('button',{name:'模型筛选'}).click();
  await expect(filters).toContainText('+1');
  await filters.getByRole('button',{name:'重置'}).click();
  await expect(globalAnalysis.getByRole('slider')).toBeVisible();
  await dims.getByRole('button',{name:'agent',exact:true}).click();
  await globalAnalysis.getByRole('button',{name:'UI 全周期'}).click();
  await expect(page.getByRole('dialog',{name:'agent 用量分析'}).getByRole('button',{name:"全周期",exact:true})).toBeVisible();
  await page.getByRole('button',{name:'关闭agent 用量分析'}).click();
  await globalAnalysis.getByRole('button',{name:'关闭全局分析'}).click();
  await page.unroute(endpoint);
  await expect(dialog.getByRole('tab')).toHaveCount(names.length + 2);
  expect(listRequests).toBe(1);
  await expect(dialog.getByRole('tab', {name: names[0] + ' (63.17)', exact: true})).toBeVisible();
  const wallet = dialog.getByRole('table', {name:'Provider 钱包与实际扣费'});
  await expect(wallet.getByRole('row')).toHaveCount(2);
  await expect(dialog.getByRole('button',{name:'用量分析'})).toBeVisible();
  await expect(wallet.getByText('63.17', {exact:true})).toHaveCount(1);
  await expect(wallet.getByText('2/3 读取成功')).toHaveAttribute('title', /xindu.*没有余额查询权限/);
  await expect.poll(() => [...balanceRequests].sort()).toEqual(names.map((_, index) => 'provider:' + index));
  const keyPicker = dialog.getByRole('combobox',{name:'按 Key 查看用量'});
  const dayCell = dialog.locator('.ci-usage-table .ci-day td').first();
  await expect(dayCell).toBeVisible();
  await page.mouse.move(0,0);
  for (const theme of ['midnight','light']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
    await expect.poll(() => dayCell.evaluate(cell => {
      const swatch = document.createElement('span');
      cell.append(swatch);
      const matches = (node:Element, background:string) => {
        swatch.style.backgroundColor = background;
        return getComputedStyle(node).backgroundColor === getComputedStyle(swatch).backgroundColor;
      };
      const colors = {
        row: matches(cell, 'var(--bg-primary)'),
        expanded: matches(cell.querySelector('.ci-model-toggle')!, 'var(--bg-secondary)'),
      };
      swatch.remove();
      return colors;
    }), {timeout:1500}).toEqual({row:true, expanded:true});
  }
  await dialog.getByRole('button',{name:'展开 demo'}).click();
  await expect(dialog.getByText('model-a',{exact:true})).toBeVisible();
  await expect(dialog.getByText('model-b',{exact:true})).toBeVisible();
  await keyPicker.selectOption('provider:0');
  await expect(dialog.getByText('model-a',{exact:true})).toHaveCount(0);
  await expect(wallet).toContainText('没有余额查询权限');
  await expect(wallet).not.toContainText('63.17');
  await keyPicker.selectOption('provider:1');
  await page.setViewportSize({width:1492,height:940});
  await expect(dialog.getByRole('region',{name:'ds 上游用量'})).toHaveCount(0);
  const statusGap = await wallet.getByRole('columnheader',{name:'用量查询'}).evaluate(status=>{
    const range=document.createRange();
    range.selectNodeContents(status.previousElementSibling!);
    const right=range.getBoundingClientRect().right;
    range.selectNodeContents(status);
    return range.getBoundingClientRect().left-right;
  });
  expect(statusGap).toBeGreaterThanOrEqual(28);
  const detailsButton = wallet.getByRole('button',{name:'查看 ds 上游用量'});
  await detailsButton.click();
  const details = page.getByRole('dialog',{name:'ds 上游用量'});
  const upstreamUsage = details.getByRole('region',{name:'ds 上游用量',exact:true});
  await expect(upstreamUsage).toContainText('0.04×');
  await expect(upstreamUsage.locator('[title^="预估分项费用"]').first()).toBeVisible();
  await expect(details.getByRole('tab',{name:'概览'})).toBeFocused();
  await details.screenshot({path:testInfo.outputPath('wallet-summary.png')});
  await page.keyboard.press('ArrowRight');
  await expect(details.getByRole('tab',{name:/模型用量/})).toHaveAttribute('aria-selected','true');
  await expect(upstreamUsage.getByText('demo-e')).toBeInViewport({ratio:1});
  expect(await upstreamUsage.evaluate(el=>el.scrollHeight-el.clientHeight)).toBeLessThanOrEqual(1);
  await expect(upstreamUsage.getByRole('table')).toHaveCount(1);
  await page.screenshot({path:testInfo.outputPath('wallet-expanded.png')});
  for (const width of [1492,390]) {
    await page.setViewportSize({width,height:940});
    const box = (await details.boundingBox())!;
    expect(Math.abs(box.x*2+box.width-width)).toBeLessThan(2);
    expect(Math.abs(box.y*2+box.height-940)).toBeLessThan(2);
    expect(await details.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await details.screenshot({path:testInfo.outputPath('wallet-mobile.png')});
  await details.getByLabel('精确数值').check();
  await expect(upstreamUsage.getByText('demo-model').locator('..')).toContainText('988,370,000');
  const modelTable = upstreamUsage.getByRole('table',{name:'ds 模型用量'});
  await modelTable.getByRole('columnheader',{name:'账号成本'}).scrollIntoViewIfNeeded();
  await expect(modelTable.getByText('demo-model')).toBeInViewport({ratio:1});
  await details.screenshot({path:testInfo.outputPath('wallet-narrow.png')});
  await details.getByRole('tab',{name:/每日用量/}).click();
  await expect(upstreamUsage.getByRole('table',{name:'ds 每日用量'})).toContainText('470');
  await expect(upstreamUsage.getByText('demo-model')).toHaveCount(0);
  await expect(details.getByLabel('精确数值')).toBeChecked();
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await expect(detailsButton).toBeFocused();
  await expect(keyPicker).toHaveValue('provider:1');
  await page.setViewportSize({width:900,height:900});
  await keyPicker.selectOption('');
  await expect(detailsButton).toHaveCount(0);
  await expect(wallet).toContainText('63.17');
  expect(await account.evaluate(button => button.getBoundingClientRect().right)).toBe(initialAccountRight);
  expect((await providers.boundingBox())!.width).toBe(initialRailWidth);
  await expect(usage).toHaveCount(1);

  await page.setViewportSize({width:1492,height:940});
  await dialog.getByRole('tab',{name:'deepseek (24.68)'}).click();
  const single = wallet.getByRole('button',{name:'查看 '+names[3]+' 上游用量'});
  await expect(single).toHaveText(names[3]);
  await expect(dialog.getByRole('button',{name:'展开 demo'})).toBeVisible();
  await single.click();
  const singleDetails = page.getByRole('dialog',{name:names[3]+' 上游用量'});
  await expect(singleDetails).toContainText('24.68');
  await singleDetails.screenshot({path:testInfo.outputPath('wallet-solo-summary.png')});
  await singleDetails.getByRole('tab',{name:'模型用量'}).click();
  await expect(singleDetails.getByText('demo-e')).toBeInViewport({ratio:1});
  await page.mouse.move(0,0);
  await page.screenshot({path:testInfo.outputPath('wallet-provider.png')});
  await page.keyboard.press('Escape');
  await expect(single).toBeFocused();
  await dialog.getByRole('tab',{name:'xindu (63.17)'}).click();

  const firstRow = dialog.getByRole('banner');
  const title = firstRow.getByRole('heading', {name: 'Usage'});
  const close = firstRow.getByRole('button', {name: '关闭Usage'});
  const tabs = firstRow.getByRole('tablist', {name: 'Provider'});
  const first = tabs.getByRole('tab', {name: names[0] + ' (63.17)', exact: true});
  const subscription = tabs.getByRole('tab', {name: 'codex', exact: true});
  const longProvider = tabs.getByRole('tab', {name: names.at(-1) + ' (24.68)', exact: true});
  const summary = dialog.getByRole('region', {name: '账号额度与用量'});
  await expect(title).toHaveCount(0);
  await expect(subscription).toBeVisible();
  for (const tab of [first,subscription]) {
    await expect(tab.locator('.ci-provider-tab-name')).toHaveCSS('font-size','13px');
    await expect(tab.locator('.ci-provider-tab-name')).toHaveCSS('font-weight',tab===first?'600':'500');
    if (tab===first) await expect(tab.locator('.ci-provider-tab-value')).toHaveCSS('font-size','13px');
  }
  await firstRow.screenshot({path:testInfo.outputPath('usage-title.png')});

  // Simulate the space occupied by a non-overlay horizontal scrollbar.
  await page.addStyleTag({content:'.ci-provider-tabs {padding-bottom: 12px !important}'});
  for (const width of [1450, 900, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    if (width < 768) {
      await expect(header.getByRole('button', { name: '工作区工具' })).toHaveAttribute('aria-expanded','true');
      for (const control of [account, resources, usage]) await expect(control).toBeInViewport({ratio:1});
    } else {
      for (const control of [account, resources]) await expect(control).toBeInViewport({ratio:1});
      await expect(header).toHaveCSS('height', '32px');
    }
    await expect(dialog).toBeInViewport({ratio: 1});
    if (width >= 768) {
      const rail = (await providers.boundingBox())!;
      const metrics = (await resources.boundingBox())!;
      expect(rail.width).toBeGreaterThan(0);
      expect(rail.x + rail.width).toBeLessThan(metrics.x);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);

    const bounds = await dialog.boundingBox();
    const headerCenters = await Promise.all([first.locator('.ci-provider-tab-name'), first.locator('.ci-provider-tab-value'), close].map(async element => {
      const box = (await element.boundingBox())!;
      return box.y + box.height / 2;
    }));
    expect(Math.max(...headerCenters) - Math.min(...headerCenters)).toBeLessThan(2);

    await first.focus();
    await page.keyboard.press('End');
    await expect(tabs.getByRole('tab',{name:'内部转发'})).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await expect(tabs.getByRole('tab',{name:/Other/})).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowLeft');
    await expect(subscription).toBeFocused();
    await expect(dialog.getByRole('button',{name:'用量分析'})).toBeInViewport();
    await expect(summary.getByRole('group', {name: 'Token 用量'})).toBeVisible();
    await expect(dialog.getByRole('table',{name:'Codex 账号总览'}).getByText('75%')).toBeVisible();
    expect(await dialog.boundingBox()).toEqual(bounds);

    await page.keyboard.press('ArrowLeft');
    await expect(longProvider).toBeFocused();
    await expect(longProvider).toBeInViewport();
    await expect(dialog.getByRole('button',{name:'用量分析'})).toBeVisible();
    await expect(dialog.getByRole('table', {name: 'Provider 钱包与实际扣费'})).toBeVisible();
    expect(await dialog.boundingBox()).toEqual(bounds);

    await page.keyboard.press('Home');
    await expect(first).toBeFocused();
  }

  await subscription.click();
  await dialog.getByRole('button',{name:'用量分析'}).click();
  await expect(dialog.getByRole('region',{name:'用量分析'})).toContainText('所选范围暂无用量记录');
  await dialog.getByText('采集详情').click();
  const collected = page.getByRole('dialog',{name:'采集详情'}).getByText(/用量报表采集：/);
  await expect(collected).toContainText('2026/01/01');
  await expect.poll(() => Boolean(publish)).toBe(true);
  remainingPercent = 70;
  checkedAt = '2026-01-02T00:01:00.000Z';
  publish?.('codex.account-status.updated');
  await expect(dialog.getByRole('table',{name:'Codex 账号总览'}).getByText('70%')).toBeVisible();
  await expect(collected).toContainText('2026/01/01');
  reportCheckpoint = '2026-01-02T00:02:00.000Z';
  publish?.('codex.insights.updated');
  await expect(collected).toContainText('2026/01/02');
  await page.keyboard.press('Escape');
  await expect(dialog.getByRole('button',{name:'采集详情'})).toBeFocused();

  await expect(page.getByRole('dialog')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(usage).toBeFocused();

  await page.route('**/api/claude/environments', route => route.fulfill({json:{environments:[
    {id:'shared', name:'Shared', enabled:true, can_control:false},
  ]}}));
  await usage.click();
  await page.getByRole('tab',{name:/Team Provider/}).click();
  await page.getByRole('button', {name:'刷新 Claude 状态'}).click();
  await expect(claudeDialog.getByRole('tab',{name:/Team Provider/})).toHaveCount(0);
  await expect(claudeDialog.getByRole('tab',{name:/xindu/})).toHaveAttribute('aria-selected','true');
  await page.keyboard.press('Escape');
  await expect(usage).toBeVisible();
});

test('redeems one Codex reset and refreshes quota in the Provider page', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 850 });
  const status = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBeTruthy();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  const path = join(process.cwd(), '.test-data', 'e2e', 'header-codex-reset');
  mkdirSync(path, { recursive: true });
  const created = await page.request.post('/api/projects', { data: { name: 'Codex reset fixture', path } });
  expect(created.ok()).toBeTruthy();
  const { project } = await created.json();
  await page.request.put('/api/user-state/app', {
    data: { value: { projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}` } },
  });

  const email = 'reset-fixture@example.invalid';
  let redemptions = 0;
  let hasQuotaSnapshot = true;
  const accountStatus = () => ({
    account: { email, plan: 'pro' },
    windows: [{ usedPercent: redemptions ? 0 : 100, windowDurationMins: 10080, resetsAt: redemptions ? 1900000000 : 1899000000 }],
    resets: { availableCount: 2 - redemptions, credits: null },
  });
  await page.route('**/api/codex/environments', route => route.fulfill({ json: {
    environments: ['Studio','Research','Design'].map((name,index)=>({
      id:index ? 'account:team-'+index : 'account:fixture-reset', name, kind:'account', enabled:true, auth_mode:'account',
    })),
  } }));
  const isResearch = (url:string) => url.includes('team-1/');
  await page.route('**/api/codex/environments/*/insights*', route => {
    const project_name = isResearch(route.request().url()) ? 'Research Lab' : 'Studio Docs';
    const tokens = {input_tokens:12000,cached_input_tokens:8000,output_tokens:3000,total_tokens:15000};
    const rows = [{date:'2027-01-01',cwd:'/demo',project_name,tokens,estimated_usd:0.32}];
    return route.fulfill({json:{usage:{rows,timezone:'UTC',initialized:true}}});
  });
  await page.route('**/api/codex/environments/*/quota', route => route.fulfill({ json: {
    quota: route.request().url().includes('team-') ? null : hasQuotaSnapshot ? {
      remainingPercent: redemptions ? 100 : 0, usedPercent: redemptions ? 0 : 100, checkedAt: '2026-01-01T00:00:00.000Z',
    } : null,
  } }));
  await page.route('**/api/codex/environments/*/reset-credits', route => {
    const url = route.request().url();
    if (!url.includes('team-')) return route.fulfill({json:accountStatus()});
    const research = isResearch(url);
    return route.fulfill({json:{
      account:{email:research?'lab@example.invalid':'design@example.invalid',plan:research?'plus':'pro'},
      usageCredits:{balance:research?'0':'85.30',unlimited:false},resets:null,
      windows:[{usedPercent:research?22:60,windowDurationMins:10080,resetsAt:research?1899100000:1899200000}],
    }});
  });
  await page.route('**/api/codex/environments/*/reset-credits/redeem', async route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({ expected_email: email, request_id: expect.any(String) });
    redemptions++;
    await route.fulfill({ json: { outcome: 'reset', refreshed: true, status: accountStatus() } });
  });

  await page.goto('/');
  await page.getByRole('button', {name: '工作区工具'}).click();
  await page.locator('.workspace-header').getByRole('button', {name: 'Usage', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Usage'});
  const overview = dialog.getByRole('table',{name:'Codex 账号总览'});
  await expect(overview.getByRole('columnheader').first()).toHaveText('账号名称');
  await expect(overview.getByRole('row')).toHaveCount(4);
  await expect(overview.getByRole('columnheader').first()).toHaveCSS('font-size','12px');
  await expect(overview.locator('tbody td').first()).toHaveCSS('font-size','12px');
  await expect(overview.locator('tbody td').first()).toHaveCSS('line-height','22px');
  await expect(overview.getByText('0%',{exact:true})).toBeVisible();
  await expect(overview.getByText(email)).toBeVisible();
  await expect(dialog.getByText('Studio Docs',{exact:true}).first()).toBeVisible();
  await overview.getByText('lab@example.invalid').click();
  const research = overview.getByRole('button',{name:'Research'});
  await expect(research).toHaveAttribute('aria-pressed','true');
  await expect(overview.getByRole('row',{name:/Research.*Plus.*78.00%.*2030.*0.00/})).toBeVisible();
  await expect(dialog.getByText('Research Lab',{exact:true}).first()).toBeVisible();
  await expect(dialog.getByText('Studio Docs',{exact:true})).toHaveCount(0);
  for (const width of [1512,390]) {
    await page.setViewportSize({width,height:900});
    await expect(research).toBeInViewport({ratio:1});
    await expect(dialog.getByRole('button',{name:'每日项目用量'})).toBeInViewport();
    expect(await overview.locator('tbody tr').evaluateAll(rows=>rows.every(row=>row.clientHeight<=36))).toBe(true);
    await dialog.screenshot({path:info.outputPath('overview-'+width+'.png')});
    await overview.evaluate(node=>{node.parentElement!.scrollLeft=node.scrollWidth;});
    await expect(research).toBeInViewport({ratio:1});
  }
  await page.setViewportSize({width:1512,height:900});
  await overview.getByRole('button',{name:'Studio'}).press('Enter');
  await expect(dialog.getByText('Studio Docs',{exact:true}).first()).toBeVisible();
  const initialBounds = await dialog.boundingBox();
  await dialog.getByRole('button', { name: '重置卡 (2)' }).click();
  const reset = dialog.getByRole('button', { name: '重置额度' });
  await expect(reset).toBeInViewport();
  page.once('dialog', async confirmation => {
    expect(confirmation.message()).toContain(email);
    await confirmation.accept();
  });
  await reset.click();
  await expect(overview.getByText('100%',{exact:true})).toBeVisible();
  await expect(dialog.getByRole('button', { name: '重置卡 (1)' })).toBeVisible();
  await expect(dialog.getByRole('heading', { name: '重置卡：1 张' })).toBeVisible();
  expect(await dialog.boundingBox()).toEqual(initialBounds);
  expect(redemptions).toBe(1);

  // The account window still reports its two-decimal value if the brief snapshot is unavailable.
  hasQuotaSnapshot = false;
  await dialog.getByRole('button', {name: '刷新缓存'}).click();
  await expect(overview.getByText('100.00%', {exact: true})).toBeVisible();
  await expect(overview.getByRole('button',{name:'Studio'})).toHaveAttribute('aria-pressed','true');
  await expect(dialog.getByRole('heading', {name: '重置卡：1 张'})).toBeVisible();
  expect(redemptions).toBe(1);
});

test('hides Usage on desktop for a signed-in member with a visible Provider', async ({page}) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const password = 'test-password';
  const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: {username:'e2e-admin',password},
  });
  expect(login.ok()).toBe(true);
  const member = {username:'usage-member',password};
  expect((await page.request.post('/api/users',{data:{...member,role:'member'}})).ok()).toBe(true);
  await page.request.post('/api/auth/logout');
  expect((await page.request.post('/api/auth/login',{data:member})).ok()).toBe(true);
  await page.route('**/api/codex/environments',route=>route.fulfill({json:{environments:[
    {id:'fixture',name:'Member account',enabled:true,kind:'account',auth_mode:'account'},
  ]}}));
  await page.goto('/');
  await page.getByTitle('My account').click();
  await expect(page.getByRole('dialog',{name:'平台管理'}).locator('.account-identity')).toContainText(member.username);
  await page.getByRole('button',{name:'关闭平台管理'}).click();
  const header = page.getByRole('region',{name:'Agent Provider 状态'});
  await expect(header).toBeAttached();
  await expect(header.getByRole('button',{name:'Usage',exact:true})).toHaveCount(0);
  expect((await page.request.get('/api/claude/environments/anthropic/insights')).status()).toBe(403);
});

test('shows disk capacity and progressive directory sizes, and stops polling on close',async({page},testInfo)=>{
  const status=await (await page.request.get('/api/auth/status')).json();
  const login=await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{
    data:{username:'e2e-admin',password:'test-password'},
  });
  expect(login.ok()).toBeTruthy();
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true'}}});
  const queries:URLSearchParams[]=[];
  let finish=false;
  const child='/volume/'+'example'.repeat(16);
  await page.route('**/api/admin/resource-breakdown?*',route=>{
    const query=new URL(route.request().url()).searchParams;
    queries.push(query);
    const path=query.get('path')||'/volume';
    const scanning=!finish;
    return route.fulfill({json:{kind:'disk',mount:'/volume',path,sampled_at:new Date().toISOString(),
      scanning,partial:scanning,cached:finish,rows:path===child?[]:[{path:child,bytes:3*1024**3}]}});
  });
  await page.goto('/');
  await page.getByRole('button',{name:/^Disk usage/}).click();
  const dialog=page.getByRole('dialog',{name:'Disk usage'});
  await expect(dialog.getByText(/已用 .*总量 .*可用/)).toBeVisible();
  await expect(dialog.getByText(/扫描中/)).toBeVisible();
  await expect(dialog.getByText('3.0 GiB',{exact:true})).toBeVisible();
  await page.setViewportSize({width:820,height:720});
  await expect(dialog).toBeVisible();
  expect(await dialog.locator('.disk-usage-table').evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  expect(await dialog.locator('.disk-usage-table').evaluate(node=>{
    const used=node.querySelector('tbody td:last-child')!;
    return used.scrollWidth<=used.clientWidth+1&&used.getBoundingClientRect().right<=node.closest('[role=dialog]')!.getBoundingClientRect().right;
  })).toBe(true);
  await dialog.screenshot({path:testInfo.outputPath('disk-scan.png')});
  finish=true;
  await expect(dialog.getByText(/Cached/)).toBeVisible();
  await dialog.getByRole('button',{name:child}).click();
  await expect(dialog.getByText('未找到可读取的子目录')).toBeVisible();
  expect(queries.at(-1)?.get('path')).toBe(child);
  await dialog.getByRole('button',{name:'Up'}).click();
  await expect(dialog.getByText('3.0 GiB',{exact:true})).toBeVisible();
  finish=false;
  await dialog.getByRole('button',{name:'Refresh'}).click();
  await expect(dialog.getByText(/扫描中/)).toBeVisible();
  expect(queries.at(-1)?.get('refresh')).toBe('true');
  expect(queries.every(q=>q.get('progressive')==='true'&&q.get('kind')==='disk')).toBe(true);
  await dialog.getByRole('button',{name:'关闭Disk usage'}).click();
  await expect(dialog).toHaveCount(0);
  const count=queries.length;
  await page.waitForTimeout(2200);
  expect(queries).toHaveLength(count);
});

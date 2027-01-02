import { createServer } from 'node:http';
import { expect, test } from '@playwright/test';

test('shows Agent-specific settings for Codex and Claude', async ({ page }) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  })).ok()).toBeTruthy();
  const token = process.env.AGENTMANAGER_E2E_SESSION_TOKEN;
  if (token) {
  await page.context().addCookies([{
    name: 'agentmanager_session', value: token, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Lax',
  }]);
  }
  let refreshed=false;
  const sources=[{vendor:'Google',last_success_at:'2027-01-01T10:00:00Z',stale:false,error:null}];
  await page.route('**/api/agent-management**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/agent-management/model-catalog/refresh' && route.request().method()==='POST') {
      refreshed=true;
      return route.fulfill({json:{sources}});
    }
    if (path === '/api/agent-management/model-catalog' && refreshed) {
      return route.fulfill({json:{models:[{vendor:'Google',model:'gemini-new',providers:[]}],sources}});
    }
    if (path === '/api/agent-management/model-catalog') return route.fulfill({ json: {
      sources:[{vendor:'Google',last_success_at:'2026-12-15T10:00:00Z',stale:true,error:'HTTP 503'}],models: [{
      vendor: 'OpenAI', model: 'gpt-6.2-sol', providers: ['xindu'], release_date: '2026-11-17', updated_at:'2026-12-04T12:00:00Z', context_window: 1_050_000,
      api_pricing: { currency: 'USD', source: 'official', bands: [
        { label: '≤ 272K 输入 Token', min_input_tokens: 0, rates: { input: 2, cached: 0.1, output: 10 } },
        { label: '> 272K 输入 Token', min_input_tokens: 272_001, rates: { input: 4, cached: 0.2, output: 15 } },
      ] },
    }, {vendor:'OpenAI',model:'long-model-vision-preview-2026-10',providers:[],context_window:1_000_000},
    {vendor:'Other',model:'short',providers:[],context_window:128_000}] } });
    if (path.endsWith('/model-configs')) return route.fulfill({ json: { models: [] } });
    if (path.endsWith('/detect-models')) return route.fulfill({ json: { models: [] } });
    if (path === '/api/agent-management/codex') return route.fulfill({ json: { state: stateFor('codex') } });
    if (path === '/api/agent-management/claude') return route.fulfill({ json: { state: stateFor('claude') } });
    return route.fulfill({ json: { agents: [{ agent: descriptor('codex', 'Codex'), state: stateFor('codex') }, { agent: descriptor('claude', 'Claude'), state: stateFor('claude') }] } });
  });
  await page.goto('/');
  await page.getByTitle('My account').click();
  await page.getByRole('button', { name: 'Agent 配置' }).click();
  const navigation = page.locator('.agent-management-navigation');
  const tabs = navigation.getByRole('tablist', { name: 'Agent 配置页面' });
  await expect(tabs).toBeVisible();
  const desktop = page.viewportSize()!;
  for (const width of [desktop.width, 768, 390]) {
    await page.setViewportSize({width, height: desktop.height});
    const tabBox = await tabs.boundingBox();
    for (const control of [
      navigation.getByRole('searchbox',{name:'搜索 Provider'}),
      navigation.getByRole('button', {name: '重新检测'}),
      navigation.getByRole('button', {name: '新增上游'}),
    ]) {
      await expect(control).toBeVisible();
      const box = (await control.boundingBox())!;
      if (width >= 1000) {
        expect(Math.abs(tabBox!.y + tabBox!.height / 2 - box.y - box.height / 2)).toBeLessThan(2);
      }
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(width);
    }
  }
  await page.setViewportSize(desktop);
  await expect(page.getByRole('button',{name:'Anthropic Messages'})).toHaveCount(0);
  await expect(page.getByText('未配置地址')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'编辑 xindu · Codex'})).toHaveCount(0);
  await page.getByRole('tab', { name: '模型资料' }).click();
  const catalog = page.getByRole('table', { name: '模型资料' });
  const gptRow = catalog.getByRole('row', { name: /gpt-6\.2-sol/ });
  const inputRates = gptRow.locator('td').nth(3).locator('.agent-model-price-line');
  await expect(inputRates).toHaveText(['2输入 ≤272K', '4输入 >272K']);
  for (const rate of ['15', '0.2']) await expect(gptRow.getByText(rate, {exact: true})).toBeVisible();
  await expect(navigation.getByText('3 个模型')).toBeVisible();
  const vendor = catalog.getByRole('button',{name:'收起厂商 OpenAI'});
  const longModel = catalog.getByText('long-model-vision-preview-2026-10',{exact:true});
  await expect(gptRow.getByText('1.05M')).toBeVisible();
  await vendor.click();
  await expect(longModel).toHaveCount(0);
  await expect(catalog.getByText('short',{exact:true})).toBeVisible();
  await catalog.getByRole('button',{name:'展开厂商 OpenAI'}).click();
  const refreshButton = navigation.getByRole('button', {name: '更新资料'});
  await expect(refreshButton).toBeVisible();
  const fitsWidth = () => catalog.evaluate(table => {
    const wrapper = table.parentElement!;
    return table.getBoundingClientRect().width <= wrapper.clientWidth + 1 && wrapper.scrollWidth <= wrapper.clientWidth + 1;
  });
  for (const width of [desktop.width, 768, 390]) {
    await page.setViewportSize({width, height: desktop.height});
    await expect.poll(fitsWidth).toBe(true);
    await expect(vendor).toBeVisible();
    expect(await vendor.evaluate(el => el.getBoundingClientRect().left - el.closest('table')!.getBoundingClientRect().left)).toBeLessThan(18);
    await expect(longModel).toBeVisible();
    expect(await longModel.evaluate(el => el.clientWidth >= 100 && el.scrollWidth <= el.clientWidth + 1 && el.closest('td')!.scrollWidth <= el.closest('td')!.clientWidth + 1)).toBe(true);
    await expect(gptRow.getByRole('button',{name:/查看模型/})).toBeVisible();
    if(width===390){
      await navigation.getByRole('button',{name:/1 家异常/}).click();
      const sync=page.getByRole('dialog',{name:'同步状态'});
      await expect(sync).toContainText('HTTP 503');
      expect(await sync.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
      await sync.getByRole('button',{name:/关闭/}).click();
      await gptRow.getByRole('button',{name:/查看模型/}).click();
      const detail=page.getByRole('dialog',{name:/gpt-6.2-sol 模型资料/});
      await expect(detail).toContainText('输入 >272K');
      await expect(detail).toContainText('0.2');
      await expect(detail).toContainText('更新时间');
      await detail.getByRole('button',{name:/关闭/}).click();
    }
    const tabBox = await tabs.boundingBox(), refreshBox = await refreshButton.boundingBox();
    if (width >= 768) {
      expect(Math.abs(tabBox!.y + tabBox!.height / 2 - refreshBox!.y - refreshBox!.height / 2)).toBeLessThan(2);
    }
    expect(refreshBox!.x + refreshBox!.width).toBeLessThanOrEqual(width);
    if(width>1000)await expect(gptRow.getByText('0.2', {exact: true})).toBeVisible();
  }
  await refreshButton.click();
  await expect(catalog.getByText('gemini-new')).toBeVisible();
  await expect(navigation.getByRole('button',{name:'同步状态'})).toBeVisible();
  await page.setViewportSize(desktop);
  await page.getByRole('tab', { name: '官方账号' }).click();
  await expect(page.getByRole('cell',{name:'Anthropic',exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'编辑 Anthropic · Claude'})).toHaveCount(0);
});

function descriptor(id: string, label: string) {
  return { id, label, presentation: { icon: id, color: '#60a5fa' }, capabilities: {} };
}
function stateFor(id: string) {
  const files = id === 'codex'
    ? [{ path: '/Users/ymchen/.codex-xindu/config.toml', exists: true, format: 'TOML', description: 'Provider Engine 启动配置', writable: true }]
    : [{ path: '/Users/ymchen/.claude/settings.json', exists: true, format: 'JSON', description: 'Claude Code 用户设置', writable: true }];
  return {
    agent: descriptor(id, id === 'codex' ? 'Codex' : 'Claude'),
    installation: { status: 'ready', executable: `/${id}`, version: '1.0.0', latestVersion: null, updateAvailable: false, installCommand: '', updateCommand: '' },
    authentication: { status: 'authenticated', method: 'fixture', detail: '测试凭据。' },
    defaults: [], providers: id === 'codex' ? [{
      id: 'xindu', name: 'xindu', kind: 'responses', enabled: true, managed: true, status: 'ready', statusText: '独立 Engine 运行中',
      authentication: { status: 'authenticated', method: 'fixture' }, models: ['deepseek-v4.1-flash'], defaultModel: 'deepseek-v4.1-flash',
      fields: [{ key: 'baseUrl', label: 'Responses API 地址', type: 'text', value: 'https://xindu.example/v1', required: true }],
      codexHome: '/Users/ymchen/.codex-xindu', pid: 123, configFiles: files,
    }] : [{ id: 'anthropic', name: 'Anthropic', kind: 'official', enabled: true, managed: false, status: 'ready', statusText: '原生配置', authentication: { status: 'authenticated', method: 'fixture' }, models: [], defaultModel: null, fields: [] }],
    configFiles: files, diagnostics: [], actions: [],
    providerManagement: { create: id === 'codex', update: id === 'codex', delete: id === 'codex', actions: [], fields: [] },
    applySemantics: { settings: 'new_session', providers: 'immediate', detail: 'fixture' }, checkedAt: new Date().toISOString(),
  };
}

test('filters, updates and reloads a long API model list without losing the default or rate', async ({page},testInfo) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login', {
    data:{username:'e2e-admin',password:'test-password'},
  })).ok()).toBeTruthy();
  const providers='/api/agent-management/upstreams';
  const models=Array.from({length:38},(_,i)=>'fixture-model-'+i);
  const created=await page.request.put(providers,{data:{action:'save_key',name:'Pi Test',apiKey:'fixture-only',baseUrl:'https://pi-models.invalid/v1',
    fields:{protocol:'responses',models,defaultModel:models[4],providerRateMultiplier:'0.25'}}});
  const {keyId,upstreams}=await created.json();
  expect(created.ok()).toBeTruthy();
  try {
    await page.goto('/');
    await page.getByTitle('My account').click();
    await page.getByRole('button',{name:'Agent 配置'}).click();
    const search=page.getByRole('searchbox',{name:'搜索 Provider'});
    await search.fill('fixture-model-37');
    const row=page.getByRole('row').filter({hasText:'Pi Test'});
    await expect(row).toContainText('0.25×');
    await page.screenshot({path:testInfo.outputPath('provider-list.png')});
    const edit=row.getByRole('button',{name:/编辑 Key Pi Test/});
    const remove=row.getByRole('button',{name:'删除 Key Pi Test'});
    for (const width of [390,850,1280]) {
      await page.setViewportSize({width,height:750});
      await expect(edit).toBeInViewport({ratio:1});
      await expect(remove).toBeInViewport({ratio:1});
      expect((await edit.boundingBox())!.y).toBe((await remove.boundingBox())!.y);
    }
    await edit.click();
    const dialog=page.getByRole('dialog',{name:/编辑 Key · /});
    const save=dialog.getByRole('button',{name:'保存 Key'});
    await expect(dialog.getByText(/重启|Engine|运行信息/)).toHaveCount(0);
    await expect(dialog.getByLabel('默认模型',{exact:true})).toHaveValue(models[4]);
    await expect(save).toBeInViewport();
    await page.screenshot({path:testInfo.outputPath('provider-desktop.png')});
    await page.setViewportSize({width:390,height:750});
    await expect(save).toBeInViewport();
    expect(await dialog.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await dialog.getByLabel('搜索模型').fill('model-37');
    const batch=dialog.getByLabel('批量操作（1 个模型）');
    await expect(batch).toBeInViewport({ratio:1});
    await batch.selectOption('images-on');
    await batch.selectOption('disable');
    await dialog.getByLabel('默认模型',{exact:true}).selectOption(models[5]);
    await page.screenshot({path:testInfo.outputPath('provider-phone.png')});
    await save.click();
    await expect(dialog).toHaveCount(0);
    await search.fill('Pi Test');
    await expect(row).toContainText(models[5]);
    await edit.click();
    await expect(dialog.getByLabel('默认模型',{exact:true})).toHaveValue(models[5]);
    await expect(dialog.getByLabel('Provider 计费倍率')).toHaveValue('0.25');
    await dialog.getByLabel('搜索模型').fill('model-37');
    await expect(dialog.getByLabel('启用 fixture-model-37')).not.toBeChecked();
    await expect(dialog.getByLabel('fixture-model-37 图片输入')).toBeChecked();
    await dialog.getByLabel('搜索模型').fill('model-36');
    await expect(dialog.getByLabel('启用 fixture-model-36')).toBeChecked();
    await expect(dialog.getByLabel('fixture-model-36 图片输入')).not.toBeChecked();
    await expect(dialog.getByLabel('API Key',{exact:true})).toHaveValue('');
  } finally {
    await removeFixture(page,keyId,upstreams);
  }
});

test('deduplicates stored API credentials across engines and refreshes upstream usage',async({page},testInfo)=>{
  const auth=await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
  const endpoint='/api/agent-management/upstreams';
  const data={action:'save_key',name:'研发组',apiKey:'sample-only',baseUrl:'https://team.invalid/v1',
    fields:{protocol:'responses',models:['deepseek-v4.1-flash','unknown'],defaultModel:'deepseek-v4.1-flash'}};
  const created=await page.request.put(endpoint,{data});
  expect(created.ok()).toBeTruthy();
  const {keyId,upstreams}=await created.json();
  try{
    expect((await page.request.put(endpoint,{data:{...data,name:'重复'}})).status()).toBe(409);
    await page.route('**/api/agent-management/model-catalog',route=>route.fulfill({json:{models:[{
      model:'demo',api_pricing:{currency:'USD',bands:[{rates:{input:2,cached:0.1,output:10}}]},
    }]}}));
    await page.route('**/api/codex/environments/*/balance*',route=>route.fulfill({json:{
      auth_mode:'api',status:'available',amount:route.request().url().includes('refresh=1')?86.25:87.45,currency:'USD',
      groupName:'通用模型',accountName:'研发团队',keyName:'开发环境',todayActualCost:1.55,totalActualCost:119.13,todayRequests:58,
      modelStats:[{model:'demo',inputTokens:230250,cacheReadTokens:929946,cacheWriteTokens:0,outputTokens:16991,actualCost:1.55}],
      dailyUsage:[0,4,6,2,14,8,5,1,3,9,1,6,18,21,3,1,2,12,5,7,8,4,19,26,9,14,5,4,11,15].map((n,i)=>({
        date:'2026-12-'+String(i+1).padStart(2,'0'),requests:2*n,inputTokens:8000*n,cacheReadTokens:32000*n,
        cacheWriteTokens:0,outputTokens:500*n,totalTokens:40500*n,cost:1.25*n,actualCost:0.05*n})),
      todayCost:38.75,totalCost:1965.791645,todayCacheWriteTokens:0,totalCacheWriteTokens:0,
      todayTokens:1177187,todayInputTokens:230250,todayOutputTokens:16991,todayCacheReadTokens:929946,
      totalRequests:11349,totalTokens:1018405949,totalInputTokens:158551758,totalOutputTokens:4206567,totalCacheReadTokens:855647624,
      upstreamRate:0.1,groupRate:0.1,resolvedRate:0.1,peakRateEnabled:false,rateObservedAt:'2026-12-29T04:53:56Z',averageDurationMs:7900,concurrency:0,planName:'钱包余额',rpm:0,tpm:0,checkedAt:'2026-12-29T04:53:57Z',
    }}));
    await page.goto('/');
    await page.getByTitle('My account').click();
    await page.getByRole('button',{name:'Agent 配置'}).click();
    const group=page.getByRole('table',{name:'上游与 Key'});
    await expect(group).toContainText('1 / 1 启用');
    await expect(group.getByRole('row').filter({hasText:'研发组'})).toHaveCount(1);
    await expect(group).toContainText('通用模型');
    await group.getByRole('button',{name:'更新 研发组 的余额和用量'}).click();
    await expect(group).toContainText('86.25');
    const analysis=page.getByRole('dialog',{name:'上游请求分析'});
    await group.getByRole('button',{name:'分析',exact:true}).first().click();
    await expect(analysis.getByText('所选范围内没有请求')).toBeVisible();
    const at=Date.now()-80000;
    let dense=false;
    await page.route('**/api/agent-management/upstreams/insights?**',async route=>{
      const params=new URL(route.request().url()).searchParams;
      const base={requests:1,input:150,read:140,output:20,total:170,hit:93.33,cost:.000138,priced:1,timed:1,unknown:0,p95:200};
      const points=(dense?Array.from({length:3748},(_,i)=>i*20):[0,10000,70000]).map(t=>({...base,at:at+t,until:at+t+1})).filter(p=>p.at>=Number(params.get('from'))&&p.at<Number(params.get('until')));
      const project=(i:number)=>({...base,id:'p'+i,name:'项目'+i});
      await route.fulfill({json:{summary:{...base,requests:points.length},groups:[project(0),project(1)],points:points.map((p,i)=>({...p,groups:[project(i)]})),options:{session:['session-A','session-B'],project:['p0','p1']},keys:[{id:keyId,name:'研发组',upstream:'模拟'}],comparison:[],rows:points.slice(0,30).map(p=>({...p,id:String(p.at),key:keyId,session:'session-A'})),count:points.length,page:1,interval:params.get('interval')==='day'?'day':'request',timezone:'Asia/Shanghai'}});
    });
    await analysis.getByRole('button',{name:'刷新',exact:true}).click();
    const plotArea=analysis.getByRole('slider');
    await expect(plotArea).toBeVisible();
    const dims=analysis.getByRole('group',{name:'分组维度'});
    await expect(analysis.getByRole('button',{name:/^(上游|Key|Provider)(筛选)?$/})).toHaveCount(0);
    await dims.getByRole('button',{name:'项目',exact:true}).click();
    const grid=analysis.getByRole('table',{name:'用量分布'});
    await expect(grid).toContainText('项目1');
    await plotArea.locator('.ri-field').hover();
    await expect(grid).toContainText('项目1');
    await expect(grid).not.toContainText('项目0');
    await expect(grid.locator('.ri-sum')).toContainText(new Date(at+10000+8*3600000).toISOString().slice(11,19));
    await analysis.locator('header strong').first().hover();
    await expect(grid).toContainText('项目0');
    await dims.getByRole('button',{name:'时间',exact:true}).click();
    const filter=analysis.getByRole('button',{name:'项目筛选'});
    await filter.click();
    await analysis.getByRole('button',{name:'全选'}).click();
    await analysis.getByRole('button',{name:'应用'}).click();
    await expect(filter).toHaveAttribute('data-chosen','true');
    const chart=(await plotArea.locator('.ri-field').boundingBox())!;
    await page.mouse.move(chart.x+chart.width*.15,chart.y+10);
    await page.mouse.down();
    await page.mouse.move(chart.x+chart.width*.52,chart.y+10,{steps:6});
    await page.mouse.up();
    await expect(plotArea).toHaveAttribute('aria-valuemax','1');
    await expect(analysis.getByText(/还原缩放/)).toHaveCount(0);
    expect((await plotArea.locator('.ri-field').boundingBox())!.y).toBeCloseTo(chart.y,0);
    await analysis.locator('header strong').first().click();
    await expect(plotArea).toHaveAttribute('aria-valuemax','1');
    await dims.getByRole('button',{name:'项目'}).click();
    await expect(plotArea).toHaveAttribute('aria-valuemax','1');
    await dims.getByRole('button',{name:'时间'}).click();
    await analysis.getByRole('button',{name:'清除框选时间'}).click();
    await expect(plotArea).toHaveAttribute('aria-valuemax','2');
    await expect(filter).toHaveAttribute('data-chosen','true');
    const firstTime=new Date(at+8*3600000).toISOString().slice(11,19);
    await expect(plotArea.locator('.ri-axis span').first()).toHaveText(firstTime);
    await plotArea.press('Home');
    await expect(plotArea.locator('.ri-axis strong')).toHaveText(firstTime);
    await analysis.getByRole('button',{name:/请求明细/}).click();
    await expect(analysis.getByRole('table',{name:'请求明细'}).locator('tbody tr')).toHaveCount(3);
    const field=plotArea.locator('.ri-field');
    const insightBounds=(await field.boundingBox())!;
    await field.click({position:{x:insightBounds.width/7,y:30}});
    await expect(analysis.getByRole('table',{name:'请求明细'}).locator('tbody tr')).toHaveCount(1);
    await analysis.getByRole('table',{name:'请求明细'}).locator('tbody tr').first().click();
    await expect(analysis.getByRole('table',{name:'请求明细'}).locator('tbody button').first()).toHaveAttribute('aria-expanded','true');
    await expect(analysis.getByRole('table',{name:'请求明细'}).locator('tbody')).not.toContainText(String(at+10000));

    await expect(analysis.getByRole('table',{name:'请求明细'}).locator('tbody')).toContainText('<0.01');
    await expect(analysis.getByText('按自然日对账')).toHaveCount(0);
    const before=page.viewportSize()!;
    await page.setViewportSize({width:390,height:750});
    await analysis.getByRole('table',{name:'请求明细'}).locator('tbody button').first().click();
    await analysis.getByRole('button',{name:/×/}).click();
    await expect(analysis.getByRole('table',{name:'请求明细'}).locator('tbody tr')).toHaveCount(3);
    await expect(analysis.getByRole('button',{name:'下一页'})).toBeInViewport();
    await expect(analysis.getByRole('button',{name:'按自然日对账'})).toHaveCount(0);
    await analysis.getByRole('combobox',{name:'统计粒度'}).selectOption('day');
    await expect(plotArea.locator('.ri-axis span').first()).toHaveText(/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/);
    await expect(analysis.getByRole('button',{name:'按自然日对账'})).toHaveCount(0);
    await expect(analysis.getByRole('table',{name:'每日对账'})).toHaveCount(0);
    dense=true;
    await analysis.getByRole('combobox',{name:'统计粒度'}).selectOption('request');
    await expect(plotArea).toHaveAttribute('aria-valuemax','3747');
    await plotArea.press('End');
    await expect(grid.locator('.ri-linked')).toHaveAttribute('data-index','3747');
    await expect(grid.locator('.ri-linked')).toBeInViewport();
    expect(await grid.locator('tbody tr').count()).toBeLessThan(200);
    await plotArea.press('Home');
    await expect(grid.locator('.ri-linked')).toHaveAttribute('data-index','0');
    await expect(grid.locator('.ri-linked')).toBeInViewport();
    for (const width of [390, 900, 1900]) {
      await page.setViewportSize({width,height:900});
      expect((await analysis.locator('.ri-grid').boundingBox())!.height).toBeGreaterThan(120);
      await analysis.screenshot({path:testInfo.outputPath('usage-'+width+'.png')});
      const chart = await plotArea.locator('.ri-field').boundingBox();
      const area = await plotArea.boundingBox();
      expect(chart!.width).toBeGreaterThan(area!.width - 170);
      const header = await analysis.locator('header').boundingBox();
      const legends = await plotArea.locator('.ri-legends').boundingBox();
      expect(legends!.y-header!.y-header!.height).toBeLessThan(12);
      await plotArea.press('End');
      await expect.poll(()=>plotArea.locator('.ri-axis').evaluate(el=>{
        const ticks = Array.from(el.children).filter(t=>getComputedStyle(t).visibility!=='hidden');
        const boxes = ticks.map(t=>t.getBoundingClientRect()).sort((a,b)=>a.left-b.left);
        return ticks.length>=2 && ticks.every(t=>/\d\d:\d\d:\d\d/.test(t.textContent!)) &&
          boxes.every((box,i)=>box.left>=0 && box.right<=innerWidth && (!i || box.left>boxes[i-1].right+3));
      })).toBe(true);
    }
    await analysis.getByRole('button',{name:'关闭上游请求分析'}).click();
    await page.setViewportSize(before);
    const viewButton=group.getByRole('button',{name:'查看 研发组 上游用量'});
    await page.mouse.move(0,0);
    const tableArea=async (name:string) => {
      const box=await group.boundingBox();
      const nav=await page.locator('.library-nav').boundingBox();
      await page.screenshot({path:testInfo.outputPath(name+'.png'), clip:{x:box!.x-8,y:nav!.y-6,width:box!.width+16,height:box!.y+box!.height-nav!.y+16}});
    };
    await tableArea('api-table-dark');
    await page.evaluate(()=>document.documentElement.dataset.theme='light');
    await tableArea('api-table');
    await page.setViewportSize({width:1550,height:850});
    await tableArea('api-wide');
    const keys=group;
    const row=keys.getByRole('row').filter({has:page.getByRole('button',{name:'编辑 Key 研发组'})});
    await expect(row.getByRole('cell',{name:'1.55',exact:true})).toBeVisible();
    for (const width of [1550,1280]){
      await page.setViewportSize({width,height:850});
      expect(await keys.locator(':scope > thead .smart-table-sort span').evaluateAll(labels=>labels.filter(label=>label.scrollWidth>label.clientWidth+1).map(label=>label.textContent))).toEqual([]);
    }
    await expect(keys.getByRole('button',{name:'今日费用排序'})).toBeVisible();
    await viewButton.click();
    const details=page.getByRole('dialog',{name:'研发组 上游用量'});
    await expect(details).toBeVisible();
    const box=(await details.boundingBox())!;
    const viewport=page.viewportSize()!;
    expect(Math.abs(box.x+box.width/2-viewport.width/2)).toBeLessThan(2);
    expect(Math.abs(box.y+box.height/2-viewport.height/2)).toBeLessThan(2);
    await expect(details.getByRole('tab',{name:'概览',selected:true})).toBeFocused();
    await expect(details).toContainText('当前并发0');
    const prices=details.getByRole('table',{name:'模型单价'});
    await expect(prices).toContainText('deepseek-v4.1-flash');
    await expect(prices.getByText('暂无报价')).toBeVisible();
    await expect(prices.getByRole('row').filter({hasText:'折算价'}).first().getByRole('cell')).toHaveText(['折算价','0.2','0.004','0.8']);
    await expect(details.getByRole('heading')).toHaveCount(0);
    await expect(prices.getByText('钱包余额')).toBeVisible();
    await expect(prices.getByText('读取时间')).toBeVisible();
    await expect(details.getByText('用量汇总')).toHaveCount(0);
    await expect(details.getByText(/括号内为预估分项费用/)).toHaveCount(0);
    await expect(details.getByRole('tabpanel').getByLabel('精确数值')).toHaveCount(0);
    await expect(details.getByText('峰时计费',{exact:true})).toHaveCount(1);
    await expect(details.getByText('0.1×',{exact:true})).toHaveCount(1);
    const overview=details.getByRole('table',{name:'研发组 用量'});
    const today=overview.getByRole('row').filter({hasText:'今日'});
    await expect(today).toContainText('80.2%');
    await expect(today.locator('[data-metric=cacheReadTokens]')).toHaveText('929.95K (0.20)');
    await expect(today.locator('[data-metric=actualCost]')).toHaveText('1.55');
    expect(await overview.evaluate(el=>el.parentElement!.scrollWidth-el.parentElement!.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({path:testInfo.outputPath('shared-usage.png')});
    const daily=details.getByRole('tab',{name:'每日用量'});
    await daily.click();
    await expect(daily).toBeFocused();
    const days=details.getByRole('table',{name:'研发组 每日用量'});
    await expect(days.getByRole('row')).toHaveCount(31);
    await expect(days.getByRole('row').nth(1)).toContainText('2026-12-30');
    await expect(days.getByRole('columnheader',{name:'账号成本'})).toHaveCount(0);
    await expect(days.getByTitle(/预估分项费用/).first()).toBeVisible();
    await page.mouse.move(0,0);
    await page.screenshot({path:testInfo.outputPath('key-daily.png')});
    const plot=details.getByRole('slider');
    await expect(plot).toHaveAttribute('aria-valuemax','30');
    await expect(plot).toHaveAttribute('aria-valuetext','2026-12-30 · 0.75');
    const bounds=(await plot.boundingBox())!;
    await page.mouse.move(bounds.x+bounds.width*20.5/30,bounds.y+40);
    await page.mouse.down();
    await page.mouse.move(bounds.x+bounds.width*24.5/30,bounds.y+40,{steps:6});
    await page.mouse.up();
    await expect(days.getByRole('row')).toHaveCount(6);
    await expect(details.getByRole('region',{name:'消耗趋势'})).toContainText('峰值 1.30 · 2026-12-24');
    await details.getByRole('button',{name:/Token 总量/}).click();
    await expect(details.getByRole('slider')).toHaveAttribute('aria-valuetext','2026-12-25 · 364.5K');
    await expect(days.getByRole('row')).toHaveCount(6);
    await page.screenshot({path:testInfo.outputPath('key-brush.png')});
    await details.getByRole('button',{name:'清除选区'}).click();
    await expect(plot).toBeFocused();
    await expect(days.getByRole('row')).toHaveCount(31);
    const oldest=days.getByRole('row').last();
    await oldest.getByText('2026-12-01').scrollIntoViewIfNeeded();
    await expect(oldest.getByRole('cell',{name:'0.00',exact:true})).toHaveCount(2);
    await expect(days.getByRole('columnheader',{name:'日期'})).toBeInViewport({ratio:1});
    await page.keyboard.press('Escape');
    await expect(viewButton).toBeFocused();
    await page.setViewportSize({width:390,height:800});
    expect(await group.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await tableArea('key-mobile');
    await viewButton.click();
    await details.getByRole('tab',{name:'概览'}).click();
    await expect(overview.getByRole('columnheader',{name:'周期'})).toBeVisible();
    expect(await overview.locator('th,td').evaluateAll(cells=>cells.filter(cell=>cell.scrollWidth>cell.clientWidth+1).map(cell=>cell.textContent))).toEqual([]);
    expect(await prices.evaluate(el=>el.parentElement!.scrollWidth-el.parentElement!.clientWidth)).toBeLessThanOrEqual(1);
    await page.setViewportSize({width:390,height:1040});
    await details.screenshot({path:testInfo.outputPath('shared-phone.png')});
    const aligned=await overview.evaluate(table=>Array.from(table.querySelectorAll('th')).every((th,i)=>
      Array.from(table.querySelectorAll('tbody tr')).every(tr=>Math.abs(th.getBoundingClientRect().top-tr.children[i].getBoundingClientRect().top)<1)));
    expect(aligned).toBe(true);
    await details.getByLabel('精确数值').check();
    await expect(overview.getByRole('row').filter({hasText:'累计'})).toContainText('1,018,405,949');
    await expect(today.locator('[data-metric=cacheReadTokens]')).toContainText('929,946');
    expect(await overview.locator('th,td').evaluateAll(cells=>cells.filter(cell=>cell.scrollWidth>cell.clientWidth+1).map(cell=>cell.textContent))).toEqual([]);
    await details.getByLabel('精确数值').uncheck();
    await details.getByRole('button',{name:'关闭研发组 上游用量'}).click();
    await expect(viewButton).toBeFocused();
    await viewButton.click();
    await details.getByRole('tab',{name:'模型用量'}).click();
    await expect(details.getByRole('table',{name:'研发组 模型用量'})).toContainText('demo');
    await page.keyboard.press('Escape');
    await expect(viewButton).toBeFocused();
    await page.setViewportSize({width:390,height:1040});
    await viewButton.click();
    await details.getByRole('tab',{name:'每日用量'}).click();
    await expect(days).toBeVisible();
    const narrow=(await details.boundingBox())!;
    expect(Math.abs(narrow.x*2+narrow.width-390)).toBeLessThan(2);
    expect(Math.abs(narrow.y*2+narrow.height-1040)).toBeLessThan(2);
    expect(await details.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await details.screenshot({path:testInfo.outputPath('key-mobile-daily.png')});
    await expect(details.getByRole('slider')).toBeInViewport({ratio:1});
    await details.getByRole('button',{name:/请求次数/}).click();
    await expect(details.getByRole('slider')).toHaveAttribute('aria-valuetext','2026-12-30 · 30');
    await details.getByRole('button',{name:'收起趋势图'}).click();
    await expect(details.getByRole('slider')).toHaveCount(0);
    await oldest.getByRole('cell').last().scrollIntoViewIfNeeded();
    await expect(oldest.getByText('2026-12-01')).toBeInViewport({ratio:1});
    await details.getByRole('button',{name:'关闭研发组 上游用量'}).click();
    await expect(viewButton).toBeFocused();
    await page.setViewportSize({width:1280,height:720});
    await group.getByRole('button',{name:'编辑 Key 研发组'}).click();
    const dialog=page.getByRole('dialog',{name:/编辑 Key/});
    await expect(dialog.getByText(/重启|Engine|运行信息/)).toHaveCount(0);
    await expect(dialog.getByLabel('分组',{exact:true})).toHaveAttribute('placeholder','上游 · 通用模型');
    await page.screenshot({path:testInfo.outputPath('shared-editor.png')});
    await dialog.getByLabel('Key 名称',{exact:true}).fill('开发组');
    await dialog.getByRole('button',{name:'保存 Key'}).click();
    await expect(dialog).toHaveCount(0);
    await expect(group).toContainText('开发组');
    await page.reload();
    await page.getByTitle('My account').click();
    await page.getByRole('button',{name:'Agent 配置'}).click();
    await expect(group).toContainText('1 / 1 启用');
    await expect(group).toContainText('开发组');
  }finally{
    await removeFixture(page,keyId,upstreams);
  }
});

test('shares a single header and one line per upstream and Key across mixed protocols',async({page},info)=>{
  const auth=await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
  const catalog=await (await page.request.get('/api/agent-management')).json();
  const base=catalog.agents.find((item:{agent:{id:string}})=>item.agent.id==='codex').state.providers[0];
  for(const entry of catalog.agents) entry.state.providers=[];
  catalog.upstreams=['xindu.xyz','api.deepseek.com'].map((host,index)=>({
    id:'up'+index,name:host,baseUrl:'https://'+host+(index?'/v1':'/team/development/openai/v1'),initialize:[],
    keys:(index?[['deepseek-flash','chat_completions','deepseek-v4.1-flash']]:[['gpt','responses','gpt-6'],['sonnet','anthropic_messages','claude-sonnet'],['gemini','gemini','gemini-pro']])
      .map(([name,protocol,model])=>({...base,id:name,name,kind:'api',enabled:true,models:[model],defaultModel:model,
        fields:[{key:'protocol',value:protocol},{key:'account',value:'team'},{key:'group',value:index?'DeepSeek福利（全天峰价）':'63A专属限时特惠'}]})),
  }));
  const tiered=catalog.upstreams[0].keys[0];
  tiered.modelPricing=[{model:tiered.defaultModel,pricing:{currency:'USD',reference_only:true,bands:[
    {label:'≤ 272K 输入 Token',rates:{input:8,cached:0.4,output:40}},
    {label:'> 272K 输入 Token',rates:{input:16,cached:0.8,output:60}},
  ]}}];
  await page.route('**/api/agent-management?view=upstreams',route=>route.fulfill({json:catalog}));
  await page.route('**/api/codex/environments/*/balance*',route=>route.fulfill({json:route.request().url().includes('gemini')?{status:'unsupported',error:'unsupported'}:{
    groupDescription:'并发限制5 RPM60 圣诞限时福利',peakRateEnabled:false,averageDurationMs:7370,rpm:1,tpm:122220,
    status:'available',amount:50.81,currency:'USD',upstreamRate:0.04,todayRequests:2175,todayActualCost:13.0768,totalActualCost:165.1428,
  }}));
  await page.setViewportSize({width:1550,height:840});
  await page.goto('/');
  await page.getByTitle('My account').click();
  await page.getByRole('button',{name:'Agent 配置'}).click();
  const table=page.getByRole('table',{name:'上游与 Key'});
  await expect(table).toHaveCount(1);
  await expect(table.locator('thead')).toHaveCount(1);
  const rows=table.locator(':scope > tbody > tr');
  await expect(rows).toHaveCount(6);
  await expect(rows.nth(0).getByRole('button',{name:/收起上游/})).toHaveText('xindu');
  await expect(rows.nth(4).getByRole('button',{name:/收起上游/})).toHaveText('deepseek');
  await expect(rows.first().getByRole('cell')).toHaveCount(1);
  await expect(rows.nth(1)).toContainText('2.18K');
  await expect(rows.nth(1)).toContainText('13.0768');
  for(const [index,wire] of [[1,'Responses'],[2,'Claude'],[3,'Gemini'],[5,'Chat']] as const){
    await expect(rows.nth(index).getByRole('cell').nth(1)).toHaveText(wire);
  }
  await page.evaluate(()=>document.documentElement.dataset.theme='light');
  await rows.nth(1).getByRole('button',{name:/查看 .*上游用量/}).click();
  const priceTable=page.getByRole('table',{name:'模型单价'});
  await expect(priceTable.getByText('并发限制5 RPM60 圣诞限时福利')).toBeVisible();
  const scaled=priceTable.getByRole('row').filter({hasText:'折算价'});
  await expect(scaled.first().getByRole('cell')).toHaveText(['折算价','0.32','0.016','1.6']);
  await expect(scaled.last().getByRole('cell')).toHaveText(['折算价','0.64','0.032','2.4']);
  for (const width of [1550,390]) {
    await page.setViewportSize({width,height:840});
    expect(await priceTable.evaluate(el=>el.parentElement!.scrollWidth-el.parentElement!.clientWidth)).toBeLessThanOrEqual(1);
    await page.screenshot({path:info.outputPath('tiered-'+width+'.png')});
  }
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1550,height:840});
  await page.evaluate(()=>document.fonts.ready);
  await expect(rows.nth(1)).toContainText('165.1428');
  const unavailable=table.getByRole('button',{name:'更新 gemini 的余额和用量'});
  await expect(unavailable).toHaveText('不支持');
  await expect(unavailable).toHaveAccessibleDescription('该 Provider 未声明余额接口');
  const header=table.getByRole('columnheader',{name:'今日费用'});
  await expect(header).toHaveCSS('font-weight','500');
  const tabs=page.getByRole('tablist',{name:'Agent 配置页面'});
  const active=tabs.getByRole('tab',{selected:true});
  await expect(active).toHaveCSS('border-bottom-width','0px');
  await expect(active).toHaveCSS('border-radius','6px');
  await expect(active).toHaveCSS('background-color',await header.evaluate(el=>getComputedStyle(el).backgroundColor));
  await expect(tabs.getByRole('tab',{name:'官方账号'})).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
  await page.mouse.move(0,0);
  await expect(header.locator('.smart-table-sort svg')).toHaveCSS('opacity','0');
  await page.getByRole('dialog',{name:'平台管理',exact:true}).screenshot({path:info.outputPath('agent-config.png')});
  for(const width of [1603,1550,1280,960]){
    await page.setViewportSize({width,height:840});
    await expect(rows.last().getByRole('cell')).toHaveCount(11);
    const bodySize=await rows.last().getByRole('cell').nth(1).evaluate(el=>getComputedStyle(el).fontSize);
    for(const name of [rows.nth(4).getByText('deepseek',{exact:true}),rows.last().getByRole('cell').first().getByText('deepseek-flash')]){
      await expect(name).toHaveCSS('font-size',bodySize);
      await expect(name).toHaveCSS('font-weight','400');
    }
    expect(await table.locator('td, .library-toggle span, td:first-child > *, .smart-table-sort span, .key-balance button span').evaluateAll(cells=>
      cells.filter(cell=>cell.scrollWidth>cell.clientWidth+1).map(cell=>cell.textContent))).toEqual([]);
    const wrap=table.locator('..');
    if(width>=1550){
      expect(await wrap.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    }else{
      await wrap.evaluate(el=>el.scrollLeft=el.scrollWidth);
    }
    // A sticky action cell can cover a price without overflowing the price cell itself.
    const cells=rows.nth(1).getByRole('cell');
    const actions=await cells.last().boundingBox();
    for(const index of [8,9]){
      const amount=cells.nth(index).locator(':scope > span');
      await expect(amount).toBeInViewport({ratio:1});
      const rect=await amount.boundingBox();
      expect(rect!.x+rect!.width).toBeLessThanOrEqual(actions!.x);
    }
    await wrap.evaluate(el=>el.scrollLeft=0);
    expect(await rows.evaluateAll(trs=>trs.map(tr=>tr.getBoundingClientRect().height).filter(h=>h>40))).toEqual([]);
    await expect(table.getByRole('button',{name:'编辑 Key sonnet'})).toBeInViewport({ratio:1});
    if(width===1550)await table.screenshot({path:info.outputPath('upstreams.png')});
  }
  await page.setViewportSize({width:1603,height:949});
  await page.evaluate(()=>document.documentElement.dataset.theme='midnight');
  const filter=table.getByRole('button',{name:'筛选协议'});
  await filter.focus();
  await expect(filter).toHaveCSS('opacity','1');
  await filter.press('Enter');
  const dialog=page.getByRole('dialog',{name:'协议筛选'});
  await dialog.getByRole('checkbox',{name:'Responses'}).check();
  await dialog.getByRole('button',{name:'筛选',exact:true}).click();
  await expect(rows).toHaveCount(2);
  await page.mouse.move(0,0);
  await filter.press('Tab');
  await expect(filter).toHaveCSS('opacity','1');
  await filter.click();
  await dialog.getByRole('button',{name:'重置'}).click();
  await expect(rows).toHaveCount(6);
  await page.mouse.move(0,0);
  await table.screenshot({path:info.outputPath('upstreams-dark.png')});
  await page.setViewportSize({width:960,height:840});
  await table.getByRole('button',{name:'协议排序'}).click();
  await page.getByRole('button',{name:'清除列筛选和排序'}).click();
  await expect(table.getByRole('columnheader',{name:'协议'})).toHaveAttribute('aria-sort','none');
  await rows.first().getByRole('button',{name:'收起上游 xindu.xyz'}).click();
  await expect(rows).toHaveCount(3);
  await expect(rows.last()).toContainText('deepseek-flash');
  await rows.first().getByRole('button',{name:'展开上游 xindu.xyz'}).click();
  await table.getByRole('button',{name:'编辑 Key sonnet'}).click();
  await expect(page.getByLabel('Key 协议')).toHaveValue('anthropic_messages');
});


test('groups protocol endpoints under one upstream and keeps each Key destination',async({page})=>{
  const auth=await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
  const catalog=await (await page.request.get('/api/agent-management')).json();
  const base=catalog.agents.find((item:{agent:{id:string}})=>item.agent.id==='codex').state.providers[0];
  const key=(id:string,name:string,protocol:string,baseUrl:string)=>({...base,id,name,kind:'api',enabled:true,models:['fixture-model'],defaultModel:'fixture-model',
    fields:[{key:'protocol',value:protocol},{key:'baseUrl',value:baseUrl}]});
  catalog.upstreams=[
    {id:'xindu-root',name:'xindu',baseUrl:'https://xindu.xyz',initialize:[],keys:[key('xindu-claude','kiro','anthropic_messages','https://xindu.xyz')]},
    {id:'xindu-v1',name:'xd',baseUrl:'https://xindu.xyz/v1',initialize:[],keys:[key('xindu-responses','63a','responses','https://xindu.xyz/v1')]},
    {id:'deepseek-root',name:'deepseek',baseUrl:'https://api.deepseek.com',initialize:[],keys:[key('deepseek-responses','ds','responses','https://api.deepseek.com')]},
    {id:'deepseek-anthropic',name:'api.deepseek.com 2',baseUrl:'https://api.deepseek.com/anthropic',initialize:[],keys:[key('deepseek-claude','DeepSeek','anthropic_messages','https://api.deepseek.com/anthropic')]},
  ];
  catalog.upstreams[2].keys[0].fields.push({key:'modelProtocols',value:JSON.stringify({'fixture-model':['responses','anthropic_messages']})});
  await page.route('**/api/agent-management?view=upstreams',route=>route.fulfill({json:catalog}));
  await page.route('**/api/codex/environments/*/balance*',route=>route.fulfill({json:{status:'unsupported',error:'unsupported'}}));
  await page.goto('/');
  await page.getByTitle('My account').click();
  await page.getByRole('button',{name:'Agent 配置'}).click();
  const table=page.getByRole('table',{name:'上游与 Key'});
  await expect(table.getByRole('row',{name:/编辑 Key ds/})).toContainText('Responses → Claude');
  const parents=table.locator(':scope > tbody > tr.library-parent');
  await expect(parents).toHaveCount(2);
  await expect(table.getByRole('button',{name:'收起上游 xindu'}).locator('..')).toContainText('2 个地址');
  await expect(table.getByRole('button',{name:'收起上游 deepseek'}).locator('..')).toContainText('2 个地址');
  await expect(table).toContainText('kiro');
  await expect(table).toContainText('63a');
  await expect(table).toContainText('DeepSeek');
  await expect(table.getByRole('button',{name:'添加 Key'})).toHaveCount(2);
  await table.getByRole('button',{name:'编辑 Key kiro'}).click();
  const existing=page.getByRole('dialog',{name:/编辑 Key/});
  await expect(existing).toContainText('https://xindu.xyz');
  await expect(existing.getByLabel('Key 协议')).toHaveValue('anthropic_messages');
  await existing.getByRole('button',{name:/^关闭/}).click();
  const xindu=parents.filter({hasText:'xindu'});
  await xindu.getByRole('button',{name:'添加 Key'}).click();
  const add=page.getByRole('dialog',{name:'添加 Key · xindu'});
  await expect(add.getByLabel('接入地址').locator('option')).toHaveText(['https://xindu.xyz','https://xindu.xyz/v1']);
  await expect(add.getByLabel('Key 协议').locator('option')).toHaveText([
    '自动识别协议','OpenAI Responses','OpenAI Chat Completions','Claude Messages','Gemini generateContent',
  ]);
  await add.getByRole('button',{name:'关闭添加 Key · xindu'}).click();
});

test('retries a selected upstream model on mobile after desktop generation is denied',async({page})=>{
  const auth=await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
  const requests:string[]=[];
  const upstream=createServer(async(req,res)=>{
    res.setHeader('content-type','application/json');
    if(req.url==='/v1/models')return res.end(JSON.stringify({data:[{id:'restricted'},{id:'usable'}]}));
    let body='';
    for await(const chunk of req)body+=chunk;
    const {model}=JSON.parse(body);
    requests.push(model);
    if(model==='usable')return res.end(JSON.stringify({output_text:'OK'}));
    res.writeHead(403).end(JSON.stringify({error:{message:'private upstream error'}}));
  });
  await new Promise<void>(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  try {
    const addr=upstream.address();
    if(!addr||typeof addr==='string')throw Error('Missing test address');
    const catalog=await (await page.request.get('/api/agent-management')).json();
    catalog.upstreams=[{id:'',name:'Fixture',baseUrl:`http://127.0.0.1:${addr.port}/v1`,initialize:[],keys:[]}];
    await page.route('**/api/agent-management?view=upstreams',route=>route.fulfill({json:catalog}));
    await page.goto('/');
    await page.getByTitle('My account').click();
    await page.getByRole('button',{name:'Agent 配置'}).click();
    await page.getByRole('button',{name:'添加 Key'}).click();
    const dialog=page.getByRole('dialog',{name:'添加 Key · Fixture'});
    await dialog.getByLabel('Key 名称').fill('probe');
    await dialog.getByLabel('API Key',{exact:true}).fill('fixture-only');
    const detect=dialog.getByRole('button',{name:'探测模型'});
    await detect.click();
    await expect(dialog.getByRole('alert')).toContainText('Responses 403');
    await expect(dialog.getByRole('button',{name:'保存 Key'})).toBeDisabled();
    await expect(dialog.getByRole('table',{name:'Provider 模型'})).toContainText('usable');
    await page.setViewportSize({width:390,height:844});
    await dialog.getByLabel('验证模型').selectOption('usable');
    await expect(detect).toBeInViewport();
    await detect.click();
    await expect(dialog.getByLabel('默认模型',{exact:true})).toHaveValue('usable');
    await expect(dialog.getByRole('button',{name:'保存 Key'})).toBeEnabled();
    await dialog.getByText(/按模型设置协议/).click();
    await dialog.getByLabel('Anthropic Messages',{exact:true}).check();
    await dialog.getByLabel('OpenAI Responses',{exact:true}).check();
    await expect(dialog.getByLabel('Key 协议')).toHaveValue('auto');
    await dialog.getByRole('button',{name:'恢复默认',exact:true}).click();
    await expect(dialog.getByLabel('Anthropic Messages',{exact:true})).not.toBeChecked();
    expect(requests).toEqual(['restricted','usable']);
  } finally {
    await new Promise<void>(resolve=>upstream.close(()=>resolve()));
  }
});

async function removeFixture(page:import('@playwright/test').Page,keyId:string,upstreams:Array<{id:string;keys:Array<{id:string}>}>){
  const parent=upstreams.find(p=>p.keys.some(k=>k.id===keyId))!;
  for(const [action,id] of [['delete_key',keyId],['delete_upstream',parent.id]])
    expect((await page.request.put('/api/agent-management/upstreams',{data:{action,id}})).ok()).toBeTruthy();
}

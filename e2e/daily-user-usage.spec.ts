import {attachStatistics,statisticsSchema} from '../server/src/db/statistics-database';
import { expect, test, type Locator, type WebSocket } from '@playwright/test';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import {registerStatisticsCodec} from '../server/src/db/statistics-storage';
const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');

test('daily use groups in a centered dialog and updates from another project', async ({page}, info) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data:{username:'e2e-admin',password:'test-password'},
  })).ok()).toBe(true);
  const credentials = {username:'daily-usage-browser',password:'test-password'};
  const member = await page.request.post('/api/users', {data:{...credentials,can_create_projects:true}});
  expect(member.ok()).toBe(true);
  const {user} = await member.json();
  await page.request.put('/api/settings', {data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.request.post('/api/auth/logout');
  expect((await page.request.post('/api/auth/login', {data:credentials})).ok()).toBe(true);
  const root = join(process.cwd(), '.test-data/e2e');
  const logs = join(root, 'home/.codex/sessions');
  mkdirSync(logs, {recursive:true});
  const setups = [];
  for (const [index, name] of ['Current work', 'Background work'].entries()) {
    const path = join(root, 'daily-usage-project-'+index);
    mkdirSync(path, {recursive:true});
    const response = await page.request.post('/api/projects', {data:{name,path}});
    expect(response.ok()).toBe(true);
    const {project} = await response.json();
    setups.push({project,tab:'daily-usage-tab-'+index,native:`019ff001-4141-7414-8414-41414141434${index}`});
  }
  const [current, other] = setups;
  const logFor = (native: string) => join(logs, `rollout-usage-${native}.jsonl`);
  const record = (type: string, payload: unknown) => JSON.stringify({type,payload,timestamp:new Date().toISOString()})+'\n';
  const begin = (native: string) => record('session_meta',{id:native})+
    record('event_msg',{type:'task_started',turn_id:'turn'})+
    record('event_msg',{type:'user_message',message:'Check usage',turn_id:'turn'});
  const usage = (id: string, input: number, cache: number, output: number, reasoning: number) =>
    record('token_usage_record',{response_id:id,turn_id:'turn',model:'gpt-6.2-sol',service_tier:'default',
      usage:{input_tokens:input,cached_input_tokens:cache,output_tokens:output,reasoning_output_tokens:reasoning,total_tokens:input+output}});
  const message = (id: string, text: string, phase: string) =>
    record('response_item',{type:'message',id,role:'assistant',phase,content:[{type:'output_text',text}]});
  writeFileSync(logFor(current.native),begin(current.native)+message('progress','Reading progress','commentary')+
    usage('progress',4_470_000,4_375_200,17_500,5_800)+message('final','Done','final_answer')+
    record('event_msg',{type:'task_complete',turn_id:'turn',last_agent_message:'Done'}));
  writeFileSync(logFor(other.native),begin(other.native));
  const db = new Database(join(root, 'agentmanager.db'));
  try {
    const insert = db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,codex_session_id)
      VALUES(?,?,?,'completed','session','codex',?,?)`);
    for (const row of setups) insert.run(row.tab,row.project.id,row.project.name,user.id,row.native);
    db.prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES(?,'codex',?,'account',1,?,?)")
      .run('account:backup','Backup Engine',JSON.stringify({username:'test-backup',codexHome:'',port:22,codexCommand:'codex'}),JSON.stringify([user.id]));
    db.prepare("INSERT INTO platform_ai_channels(id,name,kind,enabled) VALUES('usage-channel','Usage Bot','wecom_bot',0)").run();
    db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES('usage-binding','usage-channel','usage-sender',?)").run(user.id);
    db.prepare(`INSERT INTO platform_ai_conversations(id,user_id,channel_id,external_chat_id,external_user_id,title,session_id)
      VALUES('usage-conversation',?,'usage-channel','usage-chat','usage-sender','Usage Chat',?)`).run(user.id,current.tab);
  } finally { db.close(); }
  await page.request.put('/api/user-state/app', {data:{value:{
    projectTabs:[{projectId:current.project.id,projectName:current.project.name}],
    activeTab:`project-${current.project.id}`,
  }}});
  await page.request.put(`/api/user-state/project:${current.project.id}`, {data:{value:{
    terminalInstances:[{id:current.tab,label:'Current work'}],activeTerminalId:current.tab,
  }}});

  let stream: WebSocket | undefined;
  page.on('websocket', socket => {
    if (new URL(socket.url()).pathname === '/api/stream') stream = socket;
  });
  let multipleAccounts=false;
  const usagePath = '/api/auth/me/daily-usage';
  const accounts = await (await page.request.get('/api/codex/environments')).json();
  const nativeName:string = accounts.environments.find((item:{id:string}) => item.id === 'native').name;
  await page.route(url => url.pathname === usagePath && !url.searchParams.has('group_by'), async route => {
    const response = await route.fetch();
    await route.fulfill({response,json:{...await response.json(),estimated_quota_percent:multipleAccounts?null:4.22,
      ...multipleAccounts?{quota_by_engine:[{environment_id:'native',name:'First',estimated_quota_percent:4.22},
        {environment_id:'account:second',name:'Second',estimated_quota_percent:0}]}:{}}});
  });
  await page.route(url => url.pathname === '/api/codex/environments', async route => {
    const response = await route.fetch();
    const body = await response.json();
    for (const engine of body.environments ?? []) {
      if (engine.id === 'native') engine.auth_mode = 'account';
    }
    await route.fulfill({response,json:body});
  });
  const checkedAt = new Date().toISOString();
  await page.route('**/api/codex/environments/native/quota', route => route.fulfill({
    json:{quota:{remainingPercent:66,usedPercent:34,resetsAt:null,planType:'pro',checkedAt}},
  }));
  await page.setViewportSize({width:1600,height:900});
  await page.goto('/');
  const chat = page.getByRole('region',{name:'会话对话'}).filter({visible:true});
  const checkAccountOrder = async (scope: Locator) => {
    if (page.viewportSize()!.width === 390) {
      await scope.getByRole('button', {name:'账号用量',exact:true}).click();
      await scope.getByRole('button', {name:'发送选项',exact:true}).click();
    }
    const tools = scope.locator('.session-chat-input-tools');
    const account = scope.locator('.conversation-reading-toolbar .conversation-active-account');
    await expect(tools.locator('.conversation-active-account')).toHaveCount(0);
    await expect(account.locator('time[datetime="' + checkedAt + '"]')).toBeVisible();
    await expect(scope.locator('.session-chat-context-panel > summary')).toBeVisible();
    await expect(tools.getByRole('combobox', {name:'选择模型'})).toBeVisible();
    const status = scope.getByLabel('Model and session status');
    await expect(status).toBeVisible();
    const actions = (await tools.boundingBox())!;
    const metrics = (await status.boundingBox())!;
    expect(metrics.y).toBeGreaterThanOrEqual(actions.y + actions.height);
    await expect(account).toBeInViewport({ratio:1});
    const label = (await account.boundingBox())!;
    const context = (await scope.locator('.session-chat-context-panel > summary').boundingBox())!;
    expect(label.y + label.height).toBeLessThan(actions.y);
    expect((await account.locator('time').boundingBox())!.height).toBeLessThanOrEqual(16.5);
    if (page.viewportSize()!.width < 768) expect(context.y + context.height).toBeLessThanOrEqual(label.y);
    else expect(label.x + label.width).toBeLessThanOrEqual(context.x);
    if ((page.viewportSize()?.width ?? 0) >= 1500) {
      const bar = (await scope.locator('.conversation-reading-toolbar').boundingBox())!;
      expect(label.x).toBeGreaterThan(bar.x + bar.width / 2);
      expect(context.x - label.x - label.width).toBeLessThanOrEqual(16);
      expect(Math.abs(context.y - label.y)).toBeLessThan(3);
    }
  };
  const reading = chat.getByRole('group',{name:'对话阅读工具'});
  const daily = chat.getByRole('group',{name:'当前用户今日用量'});
  const statistics = daily.locator('.session-chat-message-statistics');
  await expect(reading.getByRole('button',{name:'搜索对话'})).toBeVisible();
  await checkAccountOrder(chat);
  await expect(statistics).toContainText('4.5M');
  await expect(statistics).toContainText('94.8K');
  await expect(statistics).toContainText('4.4M');
  await expect(statistics).toContainText('97.88%');
  await expect(statistics).toContainText('5.8K');
  await expect(statistics).toContainText('17.5K');
  await expect(statistics).toContainText('1 round | 0 calls');
  // Long input tier: 94,800 × 4 + 4,375,200 × 0.2 + 17,500 × 15 per million.
  await expect(statistics).toContainText('4.5M (1.52 | 4.22%)');
  await expect(daily.getByText(/预计消耗额度/)).toHaveCount(0);
  const finalUsage = chat.locator('footer.session-chat-final-meta .session-chat-message-statistics');
  await page.mouse.move(0,0);
  for (const usage of [statistics, finalUsage]) {
    const total = usage.locator('.session-chat-estimated-cost--total');
    await expect(total.locator('[data-metric-value]').first()).toHaveAttribute('style',/--usage-low/);
    await expect(total).toHaveCSS('font-weight', '400');
  }
  await expect(finalUsage.locator('.session-chat-cache-hit')).toBeVisible();
  await expect(finalUsage.locator('.session-chat-tool-counts')).toBeVisible();
  await chat.locator('footer.session-chat-final-meta').screenshot({path:info.outputPath('full-final-usage.png')});
  await expect(statistics).toHaveCSS('color', await finalUsage.evaluate(node => getComputedStyle(node).color));
  const toolsBox = (await reading.boundingBox())!, dailyBox = (await daily.boundingBox())!;
  expect(dailyBox.x).toBeGreaterThanOrEqual(toolsBox.x + toolsBox.width);
  expect(Math.abs(dailyBox.y+dailyBox.height/2-toolsBox.y-toolsBox.height/2)).toBeLessThan(3);
  const engineTrigger = daily.getByRole('button',{name:'查看今日 Token 用量',exact:true});
  await expect(engineTrigger.locator('.session-chat-message-statistics')).toBeVisible();
  await expect(daily.getByText('今日用量',{exact:true})).toHaveCount(0);
  const dialog = page.getByRole('dialog',{name:'今日用量',exact:true});
  const engines = dialog.getByRole('table',{name:'今日用量明细'});
  await expect(engines).toBeHidden();
  await engineTrigger.press('Enter');
  await expect(engineTrigger).toHaveAttribute('aria-expanded','true');
  const byEngine = dialog.getByRole('button',{name:'按 Engine',exact:true});
  await expect(byEngine).toHaveAttribute('aria-pressed','true');
  await expect(engines.getByRole('columnheader',{name:'Engine 账号',exact:true})).toBeVisible();
  await expect(engines.getByRole('row',{name:`${nativeName} Pro`}).getByRole('cell',{name:'66%',exact:true})).toBeVisible();
  await expect(engines.locator('time')).toHaveCount(0);
  const analysis=page.getByRole('dialog',{name:'我的用量分析'});
  expect(await dialog.getByRole('button',{name:'分析',exact:true}).evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
  await dialog.getByRole('button',{name:'分析',exact:true}).click();
  await expect(analysis.locator('.ri-kpis')).toContainText('97.88%');
  await analysis.screenshot({path:test.info().outputPath('overview.png')});
  const themes=analysis.getByRole('group',{name:'分析主题'});
  await themes.getByRole('button',{name:'请求次数',exact:true}).click();
  const ranking=analysis.getByRole('table',{name:'用量分布'});
  await expect(ranking.getByRole('columnheader').first()).toHaveText('模型');
  await expect(ranking).toContainText('请求占比');
  await expect(ranking).toContainText('100%');
  await themes.getByRole('button',{name:'概览'}).click();
  await expect(analysis.getByRole('table',{name:'请求明细'})).toHaveCount(0);
  await analysis.getByRole('button',{name:'模型',exact:true}).click();
  await ranking.getByText('gpt-6.2-sol',{exact:false}).first().click();
  await expect(analysis.locator('.ri-path')).toHaveCount(0);
  for(const dimension of ['项目','模型']){
    await analysis.getByRole('group',{name:'分组维度'}).getByRole('button',{name:dimension,exact:true}).click();
    await expect(ranking.getByRole('columnheader').first()).toHaveText(dimension);
    await ranking.locator('tbody td').first().click();
    await expect(analysis.locator('.ri-path')).toHaveCount(0);
    await expect(analysis.locator('.ri-kpis')).toContainText('97.88%');
  }
  await analysis.getByRole('button',{name:'费用',exact:true}).click();
  await expect(analysis.getByRole('button',{name:'费用',exact:true})).toHaveAttribute('aria-pressed','true');
  await analysis.getByRole('button',{name:'对比上期'}).click();
  await expect(analysis.getByText('对比期',{exact:true})).toBeVisible();
  await analysis.getByRole('button',{name:'关闭我的用量分析'}).click();
  const byModel = dialog.getByRole('button',{name:'按模型',exact:true});
  await byModel.click();
  await expect(byModel).toHaveAttribute('aria-pressed','true');
  const checkHeader = async () => {
    // Loading rows can recenter the modal between separate boundingBox calls.
    const header = dialog.locator('header').first();
    await expect(header.getByRole('heading')).toHaveCount(0);
    for (const name of ['按模型','按项目','按 Engine','分析','关闭今日用量']) {
      const control = header.getByRole('button',{name,exact:true});
      await expect(control).toBeInViewport({ratio:1});
      const offset=await control.evaluate(node=>{
        const first=node.closest('header')!.querySelector('button')!.getBoundingClientRect();
        const button=node.getBoundingClientRect();
        return Math.abs(button.y+button.height/2-first.y-first.height/2);
      });
      expect(offset).toBeLessThan(3);
    }
    const switcher = dialog.getByRole('group',{name:'今日用量分组',exact:true});
    await expect(switcher).toHaveCSS('border-top-width','0px');
    await expect(switcher).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
    const tableRegion = dialog.getByRole('region',{name:'可滚动的今日用量明细'});
    await expect.poll(async () => {
      const [controls, table] = await Promise.all([switcher.boundingBox(), tableRegion.boundingBox()]);
      return controls && table ? table.y - (controls.y + controls.height) : null;
    }, {message:'The dimension switcher has space above the table', timeout:3000}).toBeGreaterThanOrEqual(14);
  };
  await expect(engines.getByRole('columnheader',{name:'模型',exact:true})).toBeVisible();
  await checkHeader();
  await engines.getByRole('button',{name:'展开 gpt-6.2-sol',exact:true}).click();
  await engines.getByRole('button',{name:'展开 Current work',exact:true}).click();
  await expect(engines.getByRole('row',{name:`${nativeName} Pro`}).getByRole('cell',{name:'66%',exact:true})).toBeVisible();
  const desktopBounds = (await dialog.boundingBox())!;
  expect(desktopBounds.x + desktopBounds.width/2).toBeCloseTo(800);
  expect(desktopBounds.y + desktopBounds.height/2).toBeCloseTo(450);
  await dialog.getByRole('button',{name:'按项目',exact:true}).click();
  await expect(engines.getByRole('columnheader',{name:'项目',exact:true})).toBeVisible();
  await engines.getByRole('button',{name:'展开 Current work',exact:true}).click();
  await expect(engines.getByRole('row',{name:/gpt-6.2-sol/})).toBeVisible();
  await dialog.getByRole('button',{name:'按 Engine',exact:true}).click();
  await expect(engines.getByRole('columnheader',{name:'Engine 账号'})).toBeVisible();
  for (const heading of ['Engine 账号','余额','输入 | 缓存率','输出','总量','轮次','工具调用','预计费用']) {
    await expect(engines.getByRole('button',{name:`${heading}排序`,exact:true})).toBeVisible();
    await expect(engines.getByRole('button',{name:`筛选${heading}`,exact:true})).toBeVisible();
  }
  const collapsedBounds = (await dialog.boundingBox())!;
  expect(collapsedBounds.width).toEqual(desktopBounds.width);
  expect(collapsedBounds.y + collapsedBounds.height/2).toBeCloseTo(450);
  expect(collapsedBounds.height).toBeLessThan(desktopBounds.height);
  const nativeEngine = engines.getByRole('row',{name:nativeName});
  await expect(nativeEngine).toContainText('4.49M');
  await expect(nativeEngine.getByRole('cell',{name:'1.52',exact:true})).toBeVisible();
  await expect(engines.getByRole('row',{name:/Backup Engine/})).toContainText('0');

  let refreshes = 0;
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === usagePath && !url.searchParams.has('group_by')) refreshes++;
  });
  const originalTab = page.url();
  const otherConversation = `/api/sessions/${other.tab}/conversation`;
  for (let index=1; index<=2; index++) {
    appendFileSync(logFor(other.native),usage('receipt-'+index,10_000,5_000,1_000,100));
    expect((await page.request.get(otherConversation)).ok()).toBe(true);
  }
  await expect(statistics).toContainText('3 rounds | 0 calls');
  await expect(statistics).toContainText('1.56 | 4.22%');
  await expect(nativeEngine).toContainText('4.51M');
  await expect(nativeEngine.getByRole('cell',{name:'1.56',exact:true})).toBeVisible();
  await engines.getByRole('button',{name:`展开 ${nativeName}`,exact:true}).click();
  await engines.getByRole('button',{name:'总量排序',exact:true}).click();
  await expect(engines.getByRole('columnheader',{name:'总量',exact:true})).toHaveAttribute('aria-sort','ascending');
  await expect(engines.getByRole('rowheader')).toContainText(['Backup Engine',nativeName,'Background work','Current work']);
  await engines.getByRole('button',{name:'筛选总量',exact:true}).click();
  const filter = page.getByRole('dialog',{name:'总量筛选',exact:true});
  await filter.getByRole('spinbutton',{name:'总量最大值'}).fill('25000');
  await filter.getByRole('button',{name:'筛选',exact:true}).click();
  await expect(engines.getByRole('rowheader',{name:/Background work/})).toBeVisible();
  await expect(engines.getByRole('rowheader',{name:/Current work/})).toHaveCount(0);
  await expect(nativeEngine).toBeVisible();
  await page.mouse.move(0,0);
  await dialog.getByRole('region',{name:'可滚动的今日用量明细'}).focus();
  await expect(engines.getByRole('button',{name:'筛选总量'})).toHaveCSS('opacity','1');
  await page.keyboard.press('Escape');
  await expect(engines).toBeHidden();
  await expect(engineTrigger).toHaveAttribute('aria-expanded','false');
  await expect(engineTrigger).toBeFocused();
  expect(refreshes).toBe(1);
  expect(page.url()).toBe(originalTab);
  await daily.locator('..').screenshot({path:info.outputPath('daily-usage-desktop.png')});

  await page.setViewportSize({width:390,height:844});
  await checkAccountOrder(chat);
  await expect(daily.getByText(/预计消耗额度/)).toHaveCount(0);
  await expect(chat.getByText('Done',{exact:true})).toBeVisible();
  expect(await daily.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await engineTrigger.click();
  await expect(engines).toBeVisible();
  await expect(byEngine).toHaveAttribute('aria-pressed','true');
  await checkHeader();
  const popup = dialog.getByRole('region',{name:'可滚动的今日用量明细'});
  await expect.poll(() => popup.evaluate(node => {
    const bounds = node.getBoundingClientRect();
    return bounds.left >= 0 && bounds.right <= innerWidth && node.scrollWidth > node.clientWidth;
  })).toBe(true);
  await page.keyboard.press('Escape');
  await expect(engines).toBeHidden();
  expect(refreshes).toBe(1);
  await daily.locator('..').screenshot({path:info.outputPath('daily-usage-mobile.png')});

  await page.clock.install();
  const visibility = async (state: 'hidden'|'visible') => page.evaluate(value => {
    Object.defineProperty(document,'visibilityState',{configurable:true,value});
    document.dispatchEvent(new Event('visibilitychange',{bubbles:true}));
  }, state);
  multipleAccounts=true;
  await visibility('hidden');
  expect(stream).toBeDefined();
  const published = stream!.waitForEvent('framereceived', frame => String(frame.payload).includes('user.daily-usage'));
  appendFileSync(logFor(other.native),usage('receipt-hidden',10_000,5_000,1_000,100));
  expect((await page.request.get(otherConversation)).ok()).toBe(true);
  await published;
  await page.clock.runFor(1600);
  expect(refreshes).toBe(1);
  await visibility('visible');
  await expect(statistics).toContainText('4 rounds | 0 calls');
  await expect(statistics).toContainText('First 4.22% · Second 0.00%');
  expect(refreshes).toBe(2);

  const apiDb = new Database(join(root, 'agentmanager.db'));
  try {
    registerStatisticsCodec(apiDb);
    attachStatistics(apiDb);
    // An unopened native child has no platform tab. Only its own receipt
    // contributes to the parent project in the shared daily usage dialog.
    const parent=apiDb.prepare("SELECT source FROM session_statistics_sources WHERE native_id=?").get(other.native);
    apiDb.prepare(`INSERT INTO ${statisticsSchema(apiDb,'child-source')}.session_statistics_sources
      VALUES('child-source','codex','child-thread','native',100,'file',0,0,'','','',0,1,1,'null','{}','{}')`).run();
    apiDb.prepare(`INSERT INTO ${statisticsSchema(apiDb,'child-source')}.statistics_native_parents VALUES('child-source',?,?)`).run(parent.source,other.native);
    for(const inherited of [true,false]){
      const id=inherited?'copied-receipt':'new-receipt';
      apiDb.prepare(`INSERT INTO ${statisticsSchema(apiDb,'child-source')}.session_statistics_requests VALUES('child-source',?,'generation',0,NULL,1,?)`)
        .run(id,JSON.stringify({id,inherited,at:new Date().toISOString(),dimensions:{model:'gpt-6.2-sol'},
          tokens:{input_tokens:1000,cached_input_tokens:100,output_tokens:200,reasoning_output_tokens:20,total_tokens:1200},
          cost:{unit:'USD',basis:'public_usd_reference',amount:0.25,complete:true}}));
    }
    apiDb.prepare(`INSERT INTO settings(key,value) VALUES('agent_management_claude',?)
      ON CONFLICT(key) DO UPDATE SET value=json_insert(settings.value, '$.providers[#]', json_extract(excluded.value, '$.providers[0]'))`).run(JSON.stringify({
      defaults:{},providers:[{id:'gateway-usage',name:'Claude Gateway',kind:'anthropic-compatible',enabled:true,fields:{}}],
    }));
    apiDb.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,native_session_id,agent_environment_id)
      VALUES('claude-usage-tab',?,'Claude work','completed','session','claude',?,'claude-native','claude-provider:gateway-usage')`).run(other.project.id,user.id);
    apiDb.prepare(`INSERT INTO ${statisticsSchema(apiDb,'claude-source')}.session_statistics_sources
      VALUES('claude-source','claude','claude-native','claude-provider:gateway-usage',100,'file',0,0,'','','',0,1,1,'null','{}','{}')`).run();
    apiDb.prepare(`INSERT INTO ${statisticsSchema(apiDb,'claude-source')}.session_statistics_requests VALUES('claude-source','claude-receipt','generation',0,NULL,10,?)`)
      .run(JSON.stringify({id:'claude-receipt',at:new Date().toISOString(),dimensions:{model:'claude-opus-5-5'},
        tokens:{input_tokens:702000,cached_input_tokens:500000,output_tokens:960,reasoning_output_tokens:0,total_tokens:702960},
        cost:{unit:'USD',basis:'api',amount:0.04,complete:true}}));
    apiDb.prepare(`INSERT INTO settings(key,value) VALUES('agent_management_codex',?)
      ON CONFLICT(key) DO UPDATE SET value=json_insert(settings.value, '$.providers[#]', json_extract(excluded.value, '$.providers[0]'))`).run(JSON.stringify({
      defaults:{},providers:[{id:'metered',name:'Metered API',kind:'responses',enabled:true,fields:{baseUrl:'https://example.invalid/v1'}}],
    }));
    apiDb.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,native_session_id,agent_environment_id)
      VALUES('metered-tab',?,'API work','completed','session','codex',?,'metered-native','provider:metered')`).run(other.project.id,user.id);
    apiDb.prepare(`INSERT INTO ${statisticsSchema(apiDb,'metered-source')}.session_statistics_sources
      VALUES('metered-source','codex','metered-native','provider:metered',100,'file',0,0,'','','',0,1,1,'null','{}','{}')`).run();
    const insertReceipt = apiDb.prepare(`INSERT INTO ${statisticsSchema(apiDb,'metered-source')}.session_statistics_requests VALUES('metered-source',?,'generation',0,NULL,0,?)`);
    for (const [unit, amount] of [['USD',0.02],['CNY',0.03]] as const) {
      const id = 'metered-receipt-'+unit;
      insertReceipt.run(id,JSON.stringify({
        id,at:new Date().toISOString(),
        tokens:{input_tokens:1000,cached_input_tokens:100,output_tokens:200,reasoning_output_tokens:20,total_tokens:1200},
        cost:{unit,basis:'api',amount,complete:true},
      }));
    }
  } finally { apiDb.close(); }

  await page.route(url => url.pathname === usagePath && url.searchParams.get('group_by') === 'engine', async route => {
    const response = await route.fetch();
    const data = await response.json();
    const native = data.breakdown.rows.find((engine: {key:string}) => engine.key === 'native');
    native.estimated_quota_percent = 1.9;
    native.children.find((project: {name:string}) => project.name === 'Background work').estimated_quota_percent = 0.13;
    await route.fulfill({response,json:data});
  });
  await page.setViewportSize({width:1600,height:900});
  await page.getByRole('button',{name:'SuperAgent',exact:true}).click();
  await page.getByLabel('企微渠道目录').getByRole('button',{name:'Usage Chat',exact:true}).click();
  const channel = page.getByRole('region',{name:'Usage Bot 渠道工作区'});
  const channelTrigger = channel.getByRole('button',{name:'查看今日 Token 用量',exact:true});
  const channelTable = dialog.getByRole('table',{name:'今日用量明细'});
  for (const width of [1600,390,320]) {
    await page.setViewportSize({width,height:900});
    await checkAccountOrder(channel);
    await channelTrigger.click();
    await expect(byEngine).toHaveAttribute('aria-pressed','true');
    await expect(channelTable.getByRole('row',{name:/Backup Engine/})).toBeVisible();
    expect(await dialog.getByRole('button',{name:'分析',exact:true}).evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await dialog.getByRole('button',{name:'分析',exact:true}).click();
    await expect(analysis.getByRole('table',{name:'用量分布'})).toBeVisible();
    await analysis.screenshot({path:test.info().outputPath('overview-'+width+'.png')});
    await expect(analysis.getByRole('button',{name:'关闭我的用量分析'})).toBeInViewport({ratio:1});
    expect(await analysis.locator('.ri-body').evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
    await analysis.getByRole('button',{name:'关闭我的用量分析'}).click();
    await checkHeader();
    const balanceCell=channelTable.getByRole('row',{name:nativeName}).getByRole('cell',{name:'66%',exact:true});
    await expect(balanceCell).toBeInViewport({ratio:1});
    await expect(balanceCell).toHaveCSS('text-align','end');
    await expect(channelTable.locator('tbody')).not.toContainText('余额');
    await expect(dialog.getByRole('button',{name:'关闭今日用量'})).toBeInViewport({ratio:1});
    await expect(channelTable.getByRole('row',{name:/Metered API/}).getByRole('cell',{name:'0.03 · 0.02',exact:true})).toBeVisible();
    const claude = channelTable.getByRole('row',{name:/Claude Gateway/});
    await expect(claude).toContainText('702.96K');
    await expect(claude.getByRole('cell',{name:'0.04',exact:true})).toBeVisible();
    await expect(channelTable.getByText('未归属 Engine')).toHaveCount(0);
    await expect(channelTable.getByRole('row',{name:nativeName}).getByRole('cell',{name:'1.83 (1.9%)',exact:true})).toBeVisible();
    await channelTable.getByRole('button',{name:`展开 ${nativeName}`,exact:true}).click();
    await expect(channelTable.getByRole('row',{name:/Background work/})).toContainText('34.2K');
    await expect(channelTable.getByRole('row',{name:/Background work/}).getByRole('cell',{name:'0.31 (0.13%)',exact:true})).toBeVisible();
    await expect.poll(() => dialog.evaluate(node => {
      const bounds = node.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth;
    })).toBe(true);
    await page.keyboard.press('Escape');
    await expect(channelTable).toBeHidden();
  }

  await page.setViewportSize({width:1600,height:900});
  await page.getByRole('button',{name:'Projects',exact:true}).click();
  await page.getByRole('button',{name:'Current work 的会话记录',exact:true}).click();
  const records = page.getByRole('table',{name:'会话历史',exact:true});
  const recordRow = records.getByRole('row').filter({has:page.getByRole('button',{name:'Current work',exact:true})});
  for (const width of [1600, 390]) {
    await page.setViewportSize({width,height:844});
    for (const [name, value] of [['总 Token','4.5M (1.52)'], ['轮次','1'], ['调用','0']]) {
      const header = records.getByRole('columnheader',{name,exact:true});
      await expect(header).toBeVisible();
      const index = await header.evaluate(cell => (cell as HTMLTableCellElement).cellIndex);
      await expect(recordRow.getByRole('cell').nth(index)).toHaveText(value);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
});

test('Claude wallet follows the bound session in Projects and Channels', async ({page}, info) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data:{username:'e2e-admin',password:'test-password'},
  });
  expect(login.ok()).toBe(true);
  const {user} = await (await page.request.get('/api/auth/status')).json();
  const root = join(process.cwd(), '.test-data/e2e');
  const path = join(root, 'wallet-project');
  mkdirSync(path, {recursive:true});
  const {project} = await (await page.request.post('/api/projects', {data:{name:'Wallet project',path}})).json();
  const tab = 'wallet-claude-tab';
  const db = new Database(join(root, 'agentmanager.db'));
  try {
    db.prepare(`INSERT INTO settings(key,value) VALUES('agent_management_claude',?)
      ON CONFLICT(key) DO UPDATE SET value=json_insert(settings.value, '$.providers[#]', json_extract(excluded.value, '$.providers[0]'))`).run(JSON.stringify({
      defaults:{},providers:[{id:'wallet-test',name:'Gateway',kind:'anthropic-compatible',enabled:true,fields:{}}],
    }));
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,agent_id,created_by_user_id,native_session_id,agent_environment_id)
      VALUES(?,?,'Wallet','completed','session','claude','claude',?,'wallet-native','claude-provider:wallet-test')`).run(tab,project.id,user.id);
    db.prepare("INSERT INTO platform_ai_channels(id,name,kind,enabled) VALUES('wallet-channel','Wallet Bot','wecom_bot',0)").run();
    db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES('wallet-binding','wallet-channel','wallet-sender',?)").run(user.id);
    db.prepare(`INSERT INTO platform_ai_conversations(id,user_id,channel_id,external_chat_id,external_user_id,title,session_id)
      VALUES('wallet-conversation',?,'wallet-channel','wallet-chat','wallet-sender','Wallet Chat',?)`).run(user.id,tab);
  } finally { db.close(); }
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.request.put('/api/user-state/app',{data:{value:{
    projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`,
  }}});
  await page.request.put(`/api/user-state/project:${project.id}`,{data:{value:{
    terminalInstances:[{id:tab,label:'Wallet'}],activeTerminalId:tab,
  }}});
  await page.route('**/api/claude/environments/claude-provider%3Awallet-test/balance', route => route.fulfill({
    json:{status:'available',amount:8.1067,currency:'USD',todayActualCost:1.25,checkedAt:'2026-11-09T00:00:00Z'},
  }));
  const checkWallet = async (scope:Locator, view:string) => {
    const account = scope.locator('.conversation-reading-toolbar .conversation-active-account');
    for (const width of [1600,1004,390,320]) {
      await page.setViewportSize({width,height:900});
      if (width === 390) await scope.getByRole('button',{name:'账号用量',exact:true}).click();
      await expect(account.getByText('Gateway')).toBeVisible();
      await expect(account.getByText('(余额 8.11)')).toBeInViewport({ratio:1});
      await expect(account.locator('time')).toHaveText('11-09 08:00:00');
      await expect(scope.locator('.session-chat-context-panel > summary')).toBeInViewport({ratio:1});
      const name = (await account.getByText('Gateway').boundingBox())!;
      const time = (await account.locator('time').boundingBox())!;
      expect(Math.abs(name.y - time.y)).toBeLessThan(3);
      await scope.locator('.conversation-reading-toolbar').screenshot({path:info.outputPath(`${view}-${width}.png`)});
    }
  };
  await page.goto('/');
  const chat = page.getByRole('region',{name:'会话对话'}).filter({visible:true});
  await checkWallet(chat,'projects');
  await page.setViewportSize({width:1600,height:900});
  await page.reload();
  await expect(chat.getByText('(余额 8.11)')).toBeVisible();
  await page.getByRole('button',{name:'SuperAgent',exact:true}).click();
  await page.getByLabel('企微渠道目录').getByRole('button',{name:'Wallet Chat',exact:true}).click();
  await checkWallet(page.getByRole('region',{name:'Wallet Bot 渠道工作区'}),'channels');
});

async function reportProject(page: import('@playwright/test').Page, tab:string, isolated=false) {
  const auth = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data:{username:'e2e-admin',password:'test-password'},
  });
  expect(login.ok()).toBe(true);
  if (isolated) {
    // Isolate personal totals.
    const credentials = {username:tab,password:'test-password'};
    expect((await page.request.post('/api/users',{data:{...credentials,role:'admin'}})).ok()).toBe(true);
    await page.request.post('/api/auth/logout');
    expect((await page.request.post('/api/auth/login',{data:credentials})).ok()).toBe(true);
  }
  const {user} = await (await page.request.get('/api/auth/status')).json();
  const path = join(process.cwd(), '.test-data/e2e/'+tab);
  mkdirSync(path, {recursive:true});
  const {project} = await (await page.request.post('/api/projects',{data:{name:tab,path}})).json();
  const db = new Database(join(process.cwd(), '.test-data/e2e/agentmanager.db'));
  try {
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,codex_session_id)
      VALUES(?,?,'Report','completed','session','codex',?,?)`).run(tab,project.id,user.id,tab+'-native');
  } finally { db.close(); }
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.request.put('/api/user-state/app',{data:{value:{
    projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`,
  }}});
  await page.request.put(`/api/user-state/project:${project.id}`,{data:{value:{
    terminalInstances:[{id:tab,label:'Report'}],activeTerminalId:tab,
  }}});
  return user.id as string;
}

test('verified superAgent usage drills down by channel without double counting',async({page},info)=>{
  const owner=await reportProject(page,'super-report-tab',true);
  const timezone = 'Asia/Shanghai';
  const baseline = await page.request.get('/api/auth/me/daily-usage', {params:{timezone,group_by:'project'}});
  expect(baseline.ok()).toBe(true);
  const {reconciliation} = await baseline.json();
  const db=new Database(join(process.cwd(),'.test-data/e2e/agentmanager.db'));
  try {
    registerStatisticsCodec(db);
    attachStatistics(db);
    const at=new Date().toISOString();
    for(const [kind,rounds,total,cached,output,reasoning,calls,cost] of [
      ['web',40,4927184,4821749,12311,529,38,3.385],
      ['web',16,2000000,1900000,5000,200,15,1.50],
      ['qq',10,216676,180000,2000,1200,9,0.009],
      ['wecom_bot',6,156498,135989,1221,714,0,0.006],
    ] as const){
      const id='daily-'+kind+'-'+rounds;
      db.prepare(`INSERT INTO sessions(id,task,status,mode,cli_type,agent_id,created_by_user_id,native_session_id)
        VALUES(?,'fixture','completed','session','codex','codex',?,?)`).run(id,owner,id);
      if(kind!=='web')db.prepare('INSERT INTO platform_ai_channels(id,name,kind) VALUES(?,?,?)').run(id,'Private bot',kind);
      db.prepare(`INSERT INTO platform_ai_conversations(id,user_id,channel_id,external_chat_id,external_user_id,session_id)
        VALUES(?,?,?,?,?,?)`).run(id,owner,kind==='web'?null:id,kind==='web'?'manager:'+id:id,'fixture',id);
      if(kind==='web'){
        db.prepare("INSERT INTO platform_ai_channel_tabs(id,user_id,conversation_id,name) VALUES(?,?,?,?)").run(id,owner,id,rounds===40?'JIRA':'平台');
      } else {
        db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,user_id,external_user_id) VALUES(?,?,?,'fixture')").run(id,id,owner);
        db.prepare("UPDATE platform_ai_channels SET name=? WHERE id=?").run(kind==='qq'?'QQ 机器人':'运维平台群聊',id);
        db.prepare("UPDATE platform_ai_conversations SET title=? WHERE id=?").run(kind==='qq'?'Demo':'AI 运维平台',id);
      }
      db.prepare(`INSERT INTO ${statisticsSchema(db,id)}.session_statistics_sources VALUES(?,'codex',?,'native',100,'file',0,0,'','','',0,1,1,'null','{}','{}')`).run(id,id);
      db.prepare(`INSERT INTO ${statisticsSchema(db,id)}.session_statistics_events VALUES(?,'binding',?,1,'platform',?,?)`).run(id,at,owner,
        JSON.stringify({action:'create',state:'accepted',platform_session_id:id}));
      const insert=db.prepare(`INSERT INTO ${statisticsSchema(db,id)}.session_statistics_requests VALUES(?,?,'generation',?,NULL,?,?)`);
      for(let i=0;i<rounds;i++){
        const part=(n:number)=>Math.floor(n/rounds)+Number(i<n%rounds);
        const output_tokens=part(output),total_tokens=part(total);
        insert.run(id,id+i,i,part(calls),JSON.stringify({id:id+i,at,dimensions:{model:kind==='web'?'gpt-6.3-astra':'gpt-6-luna'},
          tokens:{input_tokens:total_tokens-output_tokens,cached_input_tokens:part(cached),output_tokens,reasoning_output_tokens:part(reasoning),total_tokens},
          cost:{unit:'USD',basis:'public_usd_reference',amount:cost/rounds,complete:true}}));
      }
    }
  } finally {db.close();}
  await page.setViewportSize({width:1280,height:800});
  await page.goto('/');
  const dialog=page.getByRole('dialog',{name:'今日用量'});
  const table=dialog.getByRole('table');
  const open=()=>page.getByRole('button',{name:'查看今日 Token 用量'}).filter({visible:true}).click();
  await open();
  await table.getByRole('button',{name:/^展开 /}).first().click();
  const project=table.getByRole('row').filter({has:page.getByText('superAgent',{exact:true})});
  await expect(project.getByRole('cell')).toHaveText([/7.28M.*96.67%/,/20.53K/,/7.3M/,'72','62','4.90']);
  await expect(table.getByText('未归属项目')).toHaveCount(0);
  // All 72 new requests must be assigned without increasing the platform's missing-project count.
  await expect(dialog.getByLabel('平台用量对账')).toHaveCount(0);
  const updated = await page.request.get('/api/auth/me/daily-usage', {params:{timezone,group_by:'project'}});
  expect((await updated.json()).reconciliation).toMatchObject({
    assigned:reconciliation.assigned+72,missing_project:reconciliation.missing_project,
  });
  await table.getByRole('button',{name:'展开 superAgent',exact:true}).click();
  for (const [name,total] of [['平台','6.93M'],['QQ','216.68K'],['企微','156.5K']]){
    await expect(table.getByRole('row').filter({has:page.getByRole('button',{name:'收起 '+name,exact:true})})).toContainText(total);
  }
  await expect(table.getByText('网页 superAgent')).toHaveCount(0);
  await expect(table.getByRole('row').filter({has:page.getByText('JIRA',{exact:true})})).toContainText('4.93M');
  await expect(table.getByRole('row').filter({has:page.getByRole('button',{name:'展开 平台',exact:true})})).toContainText('2M');
  await table.getByRole('button',{name:'展开 JIRA'}).click();
  await expect(table.getByText('gpt-6.3-astra')).toHaveCount(1);
  await page.mouse.move(0,0);
  expect(await dialog.locator('.daily-usage-table-scroll').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await dialog.screenshot({path:info.outputPath('super-agent.png')});
  await dialog.getByRole('button',{name:'按模型'}).click();
  await table.getByRole('button',{name:'展开 gpt-6-luna'}).click();
  await table.getByRole('button',{name:'展开 superAgent',exact:true}).click();
  await table.getByRole('button',{name:'展开 QQ 机器人 / Demo'}).click();
  // A previous test may have renamed the native account. Compare its current display name.
  const {environments} = await (await page.request.get('/api/codex/environments')).json();
  const native = environments.find((engine:{id:string}) => engine.id === 'native');
  expect(native?.name).toBeTruthy();
  await expect(table.getByRole('rowheader', {name:native.name, exact:true})).toHaveCount(1);
  await page.setViewportSize({width:390,height:844});
  await page.reload();
  await page.getByRole('button',{name:'账号用量',exact:true}).click();
  await open();
  await dialog.getByRole('button',{name:'按项目'}).click();
  await table.getByRole('button',{name:'展开 superAgent',exact:true}).click();
  const agent = table.getByText('运维平台群聊 / AI 运维平台',{exact:true});
  await expect(agent).toBeInViewport({ratio:1});
  expect(await agent.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await dialog.screenshot({path:info.outputPath('agents-mobile.png')});
  await table.getByRole('button',{name:'展开 运维平台群聊 / AI 运维平台'}).click();
  await expect(table.getByText('gpt-6-luna')).toBeInViewport();
  await expect(table.getByText('7.3M')).toHaveCount(1);
});

test('daily usage fits a short account list and keeps platform reconciliation separate', async ({page}, info) => {
  await reportProject(page,'daily-report-tab');
  const checkedAt = new Date().toISOString();
  const environments = ['native','wallet','free'].map((id,i)=>({
    id, name:['alex','gpt','ym'][i], enabled:true, auth_mode:i===1?'api':'account', kind:i===1?'provider':'account',
  }));
  await page.route('**/api/codex/environments', route => route.fulfill({json:{environments}}));
  await page.route('**/api/codex/environments/*/quota', route => {
    const pro = route.request().url().includes('/native/');
    return route.fulfill({json:{quota:{remainingPercent:pro?94:82,usedPercent:pro?6:18,planType:pro?'pro':'free',checkedAt}}});
  });
  await page.route('**/api/codex/environments/wallet/balance', route => route.fulfill({
    json:{status:'available',amount:91.20,currency:'USD',checkedAt},
  }));
  const usage = {complete:true,requests:815,tool_calls:765,tokens:{total_tokens:102048331,input_tokens:101761085,
    cached_input_tokens:99879541,output_tokens:287246,reasoning_output_tokens:25375}};
  const active = {key:'native',name:'alex',usage,estimated_api_costs:[],estimated_credits:1592.25,
    estimated_credits_complete:true,estimated_quota_percent:3.14,children:[]};
  const idle = {usage:{complete:true,requests:0,tool_calls:0,tokens:null},estimated_api_costs:[],children:[]};
  await page.route(url => url.pathname==='/api/auth/me/daily-usage', route => {
    const projectView = new URL(route.request().url()).searchParams.get('group_by')==='project';
    const external_usage={requests:199,estimated_usd:15.6414};
    const rows = projectView ? Array.from({length:12},(_,i)=>({...idle,key:String(i),name:'项目 '+(i+1),external_usage:i===0?external_usage:undefined}))
      : [{...active,children:[{...active,name:'项目 1',external_usage,usage:{...usage,requests:5419,tool_calls:5209,tokens:{total_tokens:705546057,input_tokens:704101454,cached_input_tokens:695733733,output_tokens:1444603,reasoning_output_tokens:184078}}}]}, {...idle,key:'wallet',name:'xd · 63a'},
         {...idle,key:'free',name:'ym'}, {...idle,key:'other',name:'test · t1 API 余额暂不可用',usage:{...usage,complete:false,requests:12125,tool_calls:23512,tokens:{...usage.tokens,output_tokens:413178,reasoning_output_tokens:226365}}}];
    return route.fulfill({json:{usage,breakdown:{dimensions:projectView?['project']:['engine','project'],rows},
      reconciliation:{projects:[{account:'alex',project:'项目 1',requests:818,total_usd:66.69,mine_usd:63.69,others_usd:1,pending_usd:2,pending_requests:2}],assigned:815,missing_project:72,unassigned:1098,unassigned_tokens:156692315,copies:0,inherited:0}}});
  });
  await page.setViewportSize({width:1112,height:800});
  await page.goto('/');
  await page.getByRole('button',{name:'查看今日 Token 用量'}).filter({visible:true}).click();
  const dialog = page.getByRole('dialog',{name:'今日用量'});
  const table = dialog.getByRole('table');
  const audit = dialog.getByLabel('平台用量对账');
  await expect(table).toContainText('91.20');
  const names = table.locator('button.daily-usage-row-label');
  const cropped = () => names.evaluateAll(labels=>labels.filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>el.textContent));
  expect(await cropped()).toEqual([]);
  await expect(table).toContainText('≥102.05M');
  await expect(table).toContainText('94%');
  await expect(audit).toHaveCount(0);
  await expect(dialog).not.toContainText(/全平台请求|项目金额核对|待确认/);
  await page.mouse.move(0,0);
  await expect(table.locator('tbody td').first()).toHaveCSS('padding-right','4px');
  expect(await table.locator('thead .smart-table-sort span').evaluateAll(labels=>labels.filter(el=>el.scrollWidth>el.clientWidth+1).map(el=>el.textContent))).toEqual([]);
  await dialog.screenshot({path:info.outputPath('report.png')});
  expect((await dialog.boundingBox())!.height).toBeLessThan(350);
  await expect(dialog.getByRole('group',{name:'今日用量明细分页'})).toHaveCount(0);
  const scroll = dialog.getByRole('region',{name:'可滚动的今日用量明细'});
  expect(await scroll.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  const column = table.getByRole('columnheader',{name:'总量'});
  const filter = column.getByRole('button',{name:'筛选总量'});
  await expect(filter).toHaveCSS('opacity','0');
  await column.hover();
  expect(Number(await filter.evaluate(el=>getComputedStyle(el).opacity))).toBeGreaterThan(0.8);
  await page.mouse.move(0,0);
  await filter.focus();
  await expect(filter).toHaveCSS('opacity','1');
  await table.getByRole('button',{name:'展开 alex'}).press('Enter');
  await expect(table.getByText('项目 1')).toBeVisible();
  const expanded = table.getByRole('row',{name:/项目 1 /}).first();
  for(const count of ['705.55M','5.42K']) await expect(expanded).toContainText(count);
  expect(await scroll.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(0);
  const extra=table.getByRole('row',{name:/平台外用量（按目录）/});
  await expect(extra).toContainText('199 次 · 15.64');
  await dialog.screenshot({path:info.outputPath('external.png')});
  await page.setViewportSize({width:375,height:720});
  expect(await cropped()).toEqual([]);
  await expect(extra.getByText('15.64')).toBeInViewport({ratio:1});
  await dialog.screenshot({path:info.outputPath('external-mobile.png')});
  await page.setViewportSize({width:1112,height:800});
  await table.getByRole('button',{name:'收起 alex'}).press('Enter');
  await dialog.focus();
  await page.evaluate(()=>document.documentElement.dataset.theme='midnight');
  await dialog.screenshot({path:info.outputPath('report-dark.png')});
  await page.evaluate(()=>document.documentElement.dataset.theme='light');
  await page.setViewportSize({width:390,height:844});
  await dialog.screenshot({path:info.outputPath('report-mobile.png')});
  expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
  await table.getByText('102.05M',{exact:true}).scrollIntoViewIfNeeded();
  await expect(table.getByText('102.05M',{exact:true})).toBeInViewport({ratio:1});
  const account = table.getByRole('rowheader').first();
  const left = (await account.boundingBox())!.x;
  await scroll.evaluate(el=>{el.scrollLeft=el.scrollWidth;});
  // Horizontal scroll offsets round to CSS pixels. Check the full amount and
  // quota text independently of the cell's trailing padding.
  const fee=table.getByRole('cell',{name:'63.69 (3.14%)'});
  await expect(fee.getByText('63.69',{exact:true})).toBeInViewport({ratio:1});
  await expect(fee.getByText('(3.14%)',{exact:true})).toBeInViewport({ratio:1});
  expect((await account.boundingBox())!.x).toBeCloseTo(left);
  await page.setViewportSize({width:320,height:360});
  await expect(dialog.getByRole('button',{name:'关闭今日用量'})).toBeInViewport({ratio:1});
  await expect(scroll).toBeInViewport();
  await page.setViewportSize({width:1112,height:800});
  await dialog.getByRole('button',{name:'按项目'}).click();
  await expect(extra).toContainText('199 次 · 15.64');
  const pagination = dialog.getByRole('group',{name:'今日用量明细分页'});
  await pagination.getByRole('combobox').selectOption('10');
  await pagination.getByRole('button',{name:'下一页'}).click();
  await expect(table.getByText('项目 12')).toBeVisible();
  await expect(pagination).toContainText('2 / 2');
  const title = (await dialog.getByRole('group',{name:'今日用量分组'}).boundingBox())!;
  const pager = (await pagination.boundingBox())!;
  expect(Math.abs(title.y+title.height/2-pager.y-pager.height/2)).toBeLessThan(3);
});

test('remaining Codex Credits follow the subscription in Projects and Channels', async ({page}, info) => {
  const tab = 'credits-header-tab';
  const owner = await reportProject(page, tab);
  const db = new Database(join(process.cwd(), '.test-data/e2e/agentmanager.db'));
  try {
    db.prepare("INSERT INTO platform_ai_channels(id,name,kind,enabled) VALUES('credits-channel','Credits Bot','wecom_bot',0)").run();
    db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES('credits-binding','credits-channel','credits-sender',?)").run(owner);
    db.prepare(`INSERT INTO platform_ai_conversations(id,user_id,channel_id,external_chat_id,external_user_id,title,session_id)
      VALUES('credits-conversation',?,'credits-channel','credits-chat','credits-sender','Credits Chat',?)`).run(owner,tab);
  } finally { db.close(); }
  await page.route('**/api/codex/environments', route => route.fulfill({
    json:{environments:[{id:'native',name:'Demo',kind:'native',auth_mode:'account',enabled:true}]},
  }));
  const resetsAt = Math.floor(Date.now()/1000)+4*86400;
  await page.route('**/api/codex/environments/native/quota', route => route.fulfill({
    json:{quota:{remainingPercent:92,usedPercent:8,resetsAt,planType:'pro',checkedAt:'2026-12-26T10:31:07.123Z'}},
  }));
  await page.route('**/api/codex/environments/native/insights?from=*',route=>{
    const date=new URL(route.request().url()).searchParams.get('from');
    const params=new URL(route.request().url()).searchParams;
    if(params.get('view')==='periods'||params.has('start_ms')){
      const at=(i:number)=>date+'T0'+i+':00:00+08:00';
      const rows=[36,14,9,18,0,11,31,78,459,67].map((n,i)=>({
        date,hour:at(i),project_count:2,estimated_usd:i===8?36.09:n*0.14,actual_quota:i===8?2:n*0.01,
        usd_coverage:{covered:n,total:n},tokens:i===8?
          {input_tokens:62000000,cached_input_tokens:61132000,output_tokens:1996,total_tokens:62001996}:
          {input_tokens:n*160000,cached_input_tokens:n*150000,output_tokens:n*320,total_tokens:n*160320},
      }));
      if(!params.has('start_ms'))
        return route.fulfill({json:{usage:{view:'periods',checked_at:date+'T09:42:50+08:00',timezone:'Asia/Taipei',rows}}});
      const start=Number(params.get('start_ms')),end=Number(params.get('end_ms')),dimension=params.get('dimension');
      const picked=rows.filter(r=>Date.parse(r.hour)>=start&&Date.parse(r.hour)<=end);
      const sum=(read:(r:typeof rows[number])=>number)=>picked.reduce((n,r)=>n+read(r),0);
      const part=(name:string,f:number)=>{
        const count=(read:(r:typeof rows[number])=>number)=>Math.round(sum(read)*f);
        const requests=count(r=>r.usd_coverage.total),input_tokens=count(r=>r.tokens.input_tokens),output_tokens=count(r=>r.tokens.output_tokens);
        const estimated_usd=f*sum(r=>r.estimated_usd);
        return {name,requests,last_active_ms:end+1800000,estimated_usd,
          usd_breakdown:{input:estimated_usd*.17,cache:estimated_usd*.8,output:estimated_usd*.03,reasoning:null},actual_quota:f*sum(r=>r.actual_quota),
          usd_coverage:{covered:requests,total:requests},tokens:{input_tokens,output_tokens,total_tokens:input_tokens+output_tokens,
          cached_input_tokens:count(r=>r.tokens.cached_input_tokens)}};
      };
      const [a,b,c,d]=dimension==='user'?['成员甲','成员乙','工作台','文档']:['工作台','文档','成员甲','成员乙'];
      return route.fulfill({json:{usage:{dimension,start_ms:start,end_ms:end,rows:[
        {...part(a,2/3),children:[part(c,1/3),part(d,1/3)]},{...part(b,1/3),children:[part(c,1/3)]}]}}});
    }
    if(route.request().url().includes('dimension=user'))return route.fulfill({json:{usage:{dimension:'user',observed:1.5,
      checked_at:date+'T00:42:50+08:00',timezone:'Asia/Taipei',rows:[{name:'成员甲',last_active_ms:Date.parse(date+'T00:41:50+08:00'),estimated_usd:77.35,actual_quota:1.5,
      requests:33,tokens:{input_tokens:12500,total_tokens:13000},usd_coverage:{covered:33,total:33},
      children:[{name:'reportstudy',accelerated_requests:2,last_active_ms:Date.parse(date+'T00:41:50+08:00'),requests:33,estimated_usd:77.35,
        actual_quota:1.5,tokens:{input_tokens:12500,total_tokens:13000},usd_coverage:{covered:33,total:33}}]}]}}});
    return route.fulfill({json:{usage:{dimension:'project',checked_at:date+'T00:42:50+08:00',timezone:'Asia/Taipei',
      quota_segments:[{start:'00:00',end:'00:37',quota:1.5,rows:[
        {name:'今日工作台',last_active_ms:Date.parse(date+'T00:36:59+08:00'),requests:31,estimated_usd:75.35,actual_quota:1.5,usd_coverage:{covered:31,total:31},
          tokens:{input_tokens:12000,cached_input_tokens:200,output_tokens:450,total_tokens:12450}}]},
        {start:'00:37',end:'00:42',quota:0,rows:[
        {name:'今日工作台',accelerated_requests:2,last_active_ms:Date.parse(date+'T00:41:50+08:00'),requests:2,estimated_usd:2,actual_quota:0,usd_coverage:{covered:2,total:2},
          tokens:{input_tokens:500,cached_input_tokens:0,output_tokens:50,total_tokens:550}}]}],
      rows:[{date,requests:33,accelerated_requests:2,name:'今日工作台',last_active_ms:Date.parse(date+'T00:41:50+08:00'),estimated_usd:77.35,actual_quota:1.5,
        tokens:{input_tokens:12500,cached_input_tokens:200,output_tokens:500,total_tokens:13000},usd_coverage:{covered:33,total:33}}]}}});
  });
  const at=(days:number)=>new Date((resetsAt+(days-4)*86400)*1000).toISOString();
  const cycle={start_at:at(-3),checked_at:at(0),reset_at:at(4),quota_checked_at:at(0),used_percent:8,remaining_percent:92};
  await page.route('**/api/codex/environments/native/insights?view=cycle&limit=1',route=>
    route.fulfill({json:{usage:{cycle,rows:[{estimated_usd:552.65,actual_quota:8}]}}}));
  await page.route('**/api/codex/environments/native/insights?view=cycle&dimension=project',route=>{
    const details={requests:1623,estimated_usd:552.65,actual_quota:8,
      usd_breakdown:{input:201.1,cache:120.1,output:231.45,reasoning:null},
      tokens:{input_tokens:881100000,cached_input_tokens:852000000,output_tokens:11500000,total_tokens:892600000},
      usd_coverage:{covered:1623,total:1623}};
    return route.fulfill({json:{usage:{cycle,dimension:'project',rows:[{name:'dolphindb_manager',...details,last_active_ms:Date.parse(at(-1)),children:[
      {name:'成员甲',...details,last_active_ms:Date.parse(at(-1))}]}]}}});
  });
  await page.route('**/api/sessions/'+tab+'/conversation/usage-report?*',route=>route.fulfill({json:{report:{
    next_offset:null,rows:[{usage:{tokens:{total_tokens:55000},requests:3,complete:true,cost:{amount:3.25,unit:'USD',complete:true}}}],
  }}}));
  let balance = '58599.943133';
  await page.route('**/api/codex/environments/native/reset-credits', route => route.fulfill({
    json:{account:{plan:'pro'},usageCredits:{balance,unlimited:false},resets:null},
  }));
  const check = async (scope:Locator, view:string) => {
    const bar = scope.locator('.conversation-reading-toolbar');
    const account = bar.locator('.conversation-active-account');
    for (const width of [1600,1004,390,375,320]) {
      await page.setViewportSize({width,height:900});
      const today=scope.getByLabel('当前 agent 今日用量').filter({visible:true});
      await expect(today).toContainText('3.25');
      await today.scrollIntoViewIfNeeded();
      await expect(today).toBeInViewport({ratio:1});
      if(width===1600||width===390)await scope.locator('.conversation-status-metrics, .phone-usage-footer')
        .filter({has:page.getByLabel('当前 agent 今日用量'),visible:true}).screenshot({path:info.outputPath(`agent-today-${view}-${width}.png`)});
      if (width === 390) await scope.getByRole('button',{name:'账号用量',exact:true}).click();
      await expect(account.getByText('(92% | 69.08)')).toBeInViewport({ratio:1});
      await expect(account.getByText('58599.94 Credits')).toBeInViewport({ratio:1});
      await expect(account.locator('time')).toHaveText('12-26 18:31:07');
      await expect(account.locator('time')).toBeInViewport({ratio:1});
      await expect(bar.locator('.session-chat-context-panel > summary')).toBeInViewport({ratio:1});
      if (width === 1600) expect((await account.boundingBox())!.height).toBeLessThanOrEqual(18);
      await bar.screenshot({path:info.outputPath(`${view}-${width}.png`)});
      await account.getByRole('button',{name:/查看本轮和今日项目排名/}).click();
      const ranking=page.getByRole('dialog',{name:'账号项目排名'});
      await expect(ranking.getByRole('rowheader')).toHaveText('dolphindb_manager1 用户');
      const checkCentered=async(dialog:Locator)=>{
        const box=(await dialog.boundingBox())!;
        const viewport=page.viewportSize()!;
        expect(Math.abs(box.y + box.height/2 - viewport.height/2)).toBeLessThan(1);
        expect(box.y).toBeGreaterThanOrEqual(15);
      };
      if(width>580)await checkCentered(ranking);
      const dialogBox=await ranking.boundingBox();
      const checkFrame=async()=>{
        const frame=page.locator('.account-ranking');
        const box=(await frame.boundingBox())!;
        if(width<=580) expect.soft(box).toEqual(dialogBox);
        else {
          expect.soft(box).toMatchObject({x:dialogBox!.x,width:dialogBox!.width});
          if(!await frame.locator('.ranking-hours').count())await checkCentered(frame);
          else expect(box.y).toBeGreaterThanOrEqual(15);
          const gaps=await frame.evaluate(el=>{
            const table=el.querySelector('table')!;
            const bottom=table.getBoundingClientRect().bottom;
            return [table.parentElement!.getBoundingClientRect().bottom-bottom,el.getBoundingClientRect().bottom-bottom];
          });
          expect.soft(gaps[0], 'extra space inside the table').toBeLessThanOrEqual(2);
          expect.soft(gaps[1], 'extra space below the table').toBeLessThanOrEqual(20);
        }
      };
      await expect(ranking.getByRole('columnheader',{name:'活跃时间'})).toBeVisible();
      await expect(ranking.getByRole('columnheader',{name:'调用次数'})).toBeInViewport({ratio:1});
      await expect(ranking.getByRole('cell',{name:'1.62K'})).toBeInViewport({ratio:1});
      await expect(ranking.locator('.ranking-activity time')).toHaveAttribute('datetime',at(-1));
      await expect(ranking.getByRole('group',{name:'今日时段'})).toHaveCount(0);
      const checkCompactHeading=async(dialog:Locator)=>{
        const header=dialog.locator(':scope > header');
        const dimensions=header.getByRole('group',{name:'排名维度'});
        await expect(dimensions).toBeInViewport({ratio:1});
        const times=header.getByText(/^重置 \d{2}-\d{2} /);
        const range=header.getByText(/^\d{2}-\d{2} .* 至 /);
        const resetBox=(await times.boundingBox())!,rangeBox=(await range.boundingBox())!;
        const switcher=(await dimensions.boundingBox())!;
        expect(Math.abs((resetBox.y+rangeBox.y+rangeBox.height)/2-switcher.y-switcher.height/2)).toBeLessThan(4);
        if(width>=375)expect(Math.abs(resetBox.y-rangeBox.y)).toBeLessThan(4);
        if(width===320)expect(resetBox.y+resetBox.height).toBeLessThanOrEqual(rangeBox.y);
        expect(await header.evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
        const totals=dialog.locator('.ci-metrics strong');
        const tops=await totals.evaluateAll(nodes=>nodes.map(el=>el.getBoundingClientRect().y));
        expect(tops).toHaveLength(4);
        expect(Math.max(...tops)-Math.min(...tops)).toBeLessThan(3);
      };
      const checkSwitches=async(dialog:Locator)=>{
        if(width<=580)return;
        const header=dialog.locator(':scope > header');
        const dimension=header.getByRole('group',{name:'排名维度'});
        const period=header.getByRole('group',{name:'统计范围'});
        await expect(dimension).toBeInViewport({ratio:1});
        await expect(period).toBeInViewport({ratio:1});
        const a=(await dimension.boundingBox())!,b=(await period.boundingBox())!;
        expect(a.x+a.width).toBeLessThan(b.x);
        expect(Math.abs(a.y+a.height/2-b.y-b.height/2)).toBeLessThan(2);
        expect(await header.evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
      };
      const checkHeading=async()=>{
        await checkSwitches(ranking);
        if(width<=580)return checkCompactHeading(ranking);
        if(width<1004)return;
        const tops=await ranking.locator('header h3, .ranking-week span, .ranking-range span').evaluateAll(
          fields=>fields.map(field=>field.getBoundingClientRect().top));
        expect(tops.length).toBeGreaterThanOrEqual(6);
        expect(Math.max(...tops)-Math.min(...tops)).toBeLessThan(6);
      };
      await checkHeading();
      if(width<=580)await expect(ranking.locator('.ranking-summary strong')).toHaveText(['552.65','8 点','892.6M','1.62K']);
      const colors=()=>ranking.locator('.ranking-week b, .ranking-range b, .ranking-summary b, .ranking-summary strong').evaluateAll(nodes=>{
        const ctx=document.createElement('canvas').getContext('2d')!;
        return nodes.map(node=>{
          const color=getComputedStyle(node.querySelector('[data-metric-value]')??node).color;
          if(color===getComputedStyle(node.parentElement!).color)return 'neutral';
          ctx.fillStyle=color;
          ctx.fillRect(0,0,1,1);
          const [r,g,b]=ctx.getImageData(0,0,1,1).data;
          return r>g && r>b?'red':g>b?'green':'blue';
        });
      });
      await page.evaluate(theme=>document.documentElement.dataset.theme=theme,width===1004||width===320?'midnight':'light');
      expect(await colors()).toEqual(width<=580?['green','green','red','green','red','red']:['green','green','red','red','red']);
      await expect(ranking.getByRole('cell',{name:'892.6M'})).toBeVisible();
      await expect(ranking.getByRole('columnheader',{name:'输入 | 缓存率'})).toHaveCount(width>=880?1:0);
      if(width>=880){
        await expect(ranking.getByRole('cell',{name:/881.1M.*96.70%/})).toBeVisible();
        await expect(ranking.getByText('(321.20)',{exact:true})).toBeVisible();
        await expect(ranking.getByText('(552.65)',{exact:true})).toBeVisible();
      }
      if(width>=880)await expect(ranking.getByTitle('881,100,000 Token')).toContainText('881.1M');
      expect(await ranking.locator('table').evaluate(el=>el.parentElement!.scrollWidth-el.parentElement!.clientWidth)).toBe(0);
      await page.mouse.move(0,0);
      const parent=ranking.locator('tbody tr').first();
      if(width<880){
        const layout=await parent.evaluate(row=>{
          const title=row.querySelector('.ci-group-title')!;
          const fields=row.querySelectorAll('.ci-group-title, .ci-count, time');
          const bounds=Array.from(fields).filter(el=>el.getClientRects().length).map(el=>el.getBoundingClientRect());
          return {clipped:title.scrollWidth-title.clientWidth,
            height:Math.max(...bounds.map(rect=>rect.bottom))-Math.min(...bounds.map(rect=>rect.top))};
        });
        expect(layout.height).toBeLessThan(20);
        if(width>=375)expect(layout.clipped).toBe(0);
      }
      const surface=await ranking.evaluate(el=>getComputedStyle(el).backgroundColor);
      const neutral=await parent.locator('time').evaluate(el=>getComputedStyle(el).color);
      const values=parent.locator('td:not(.ranking-activity):not(:has(span)):visible, td.ranking-detail:visible > span, .ci-count:visible > span:first-child');
      const shades=await values.evaluateAll(nodes=>nodes.map(el=>getComputedStyle(el.matches('[data-metric-value]') ? el : el.querySelector('[data-metric-value]')!).color));
      expect(shades).toHaveLength(width>=880?9:width===320?4:5);
      expect(shades).not.toContain(neutral);
      await expect(parent).toHaveCSS('background-color',surface,{timeout:1500});
      await ranking.getByRole('button',{name:'展开 dolphindb_manager'}).click();
      await expect(ranking.getByRole('rowheader',{name:'成员甲'})).toHaveText('成员甲');
      await expect(ranking.locator('td.ranking-activity time')).toHaveCount(2);
      await checkFrame();
      const offsets=await ranking.locator('.ci-group-title').evaluateAll(nodes=>nodes.map(n=>n.getBoundingClientRect().left));
      expect(offsets[0]).toBeLessThan(offsets[1]);
      if(width===1600){
        await parent.hover();
        await expect(parent).toHaveCSS('background-color','rgb(234, 231, 223)');
        await ranking.getByRole('columnheader',{name:'调用次数'}).hover();
        await expect(parent).toHaveCSS('background-color','rgb(251, 250, 247)');
        await expect(ranking.locator('tbody tr').last()).toHaveCSS('background-color','rgb(242, 240, 234)');
      }
      await ranking.screenshot({path:info.outputPath(`cycle-${view}-${width}.png`)});
      await ranking.getByRole('button',{name:'今日'}).click();
      const periods=ranking.getByRole('group',{name:'今日时段'});
      await expect(periods.getByRole('button',{name:'总计',pressed:true})).toBeVisible();
      const chartButton=ranking.getByRole('group',{name:'统计范围'}).getByRole('button',{name:'每小时'});
      await expect(chartButton).toBeInViewport({ratio:1});
      await expect(chartButton).toHaveText('每小时');
      await expect(periods).toBeInViewport({ratio:1});
      for(const [name,time,amount,share,calls] of [
        ['总计','00:00 至 00:42','77.35','1.50%','33'],
        ['重置前','00:00 至 00:37','75.35','1.50%','31'],
        ['重置后','00:37 至 00:42','2.00','0.00%','2'],
      ]){
        await periods.getByRole('button',{name}).click();
        await expect(periods.getByRole('button',{name,pressed:true})).toBeVisible();
        await expect(ranking.getByRole('rowheader')).toHaveText('今日工作台'+(name==='总计'?'加速 6.1%':name==='重置后'?'加速':''));
        if(name!=='重置前')await expect(ranking.locator('.ci-name-badge')).toBeInViewport({ratio:1});
        await expect(ranking.getByRole('cell',{name:calls,exact:true})).toBeVisible();
        await expect(ranking.locator('td.ranking-activity')).toHaveText(name==='重置前'?'00:36':'00:41');
        await expect(ranking.locator('tbody tr td:last-child')).toHaveText(share);
        if(width<=580){
          await expect(ranking.locator('.ranking-summary strong')).toHaveText([
            amount,parseFloat(share)+' 点',name==='总计'?'13K':name==='重置前'?'12.45K':'550',calls,
          ]);
        }else{
          await expect(ranking.locator('.ranking-summary')).toContainText(amount);
          await expect(ranking.locator('.ranking-range')).toContainText(share);
        }
        await expect(ranking.locator('.ranking-range')).toContainText(time);
        await checkHeading();
        const priceColor=name==='重置后'?'green':'red';
        expect(await colors()).toEqual(width<=580?['green','green',priceColor,'green','green','green']:['green','green','green','green','green',priceColor]);
        expect(await ranking.locator('table').evaluate(el=>el.parentElement!.scrollWidth-el.parentElement!.clientWidth)).toBe(0);
        expect(await ranking.locator('.ranking-toolbar').evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
      }
      await ranking.screenshot({path:info.outputPath(`today-${view}-${width}.png`)});
      await checkFrame();
      await ranking.getByRole('button',{name:'用户'}).click();
      const users=page.getByRole('dialog',{name:'账号用户排名'});
      await expect(users.getByRole('rowheader')).toHaveText('成员甲1 项目');
      await expect(users.getByRole('group',{name:'今日时段'})).toHaveCount(0);
      await expect(users.locator('header')).toContainText('00:00 至 00:42');
      await expect(users.getByRole('cell',{name:'12.5K'})).toBeVisible({visible:width>=880});
      await users.getByRole('button',{name:'展开 成员甲'}).click();
      await expect(users.getByRole('rowheader',{name:'reportstudy'})).toHaveText('reportstudy加速 6.1%');
      await expect(users.locator('.ci-name-badge')).toBeInViewport({ratio:1});
      await expect(users.getByRole('cell',{name:'33',exact:true})).toHaveCount(2);
      await expect(users.locator('td.ranking-activity')).toHaveText(['00:41','00:41']);
      await expect(users.locator('.ranking-activity time').last()).toBeInViewport({ratio:1});
      expect(await users.locator('table').evaluate(el=>el.parentElement!.scrollWidth-el.parentElement!.clientWidth)).toBe(0);
      if(width>580)await checkCentered(users);
      if(width===1600 && view==='projects')await page.screenshot({path:info.outputPath('users-centered.png')});
      await users.screenshot({path:info.outputPath(`users-${view}-${width}.png`)});
      if(view==='projects'&&[1600,390,320].includes(width)){
        await users.getByRole('button',{name:'每小时'}).click();
        const hourly=page.getByRole('dialog',{name:'账号今日每小时用量'});
        await expect(hourly.getByRole('rowheader',{name:'成员甲'})).toBeVisible();
        await checkSwitches(hourly);
        await expect(hourly.locator('.ranking-toolbar')).toHaveCount(0);
        await expect(hourly.locator('.ranking-range')).toContainText('09:00 至 09:42');
        await expect(hourly.getByRole('button',{name:/调用次数/})).toContainText('67');
        const plot=hourly.getByRole('slider');
        await expect(plot).toBeInViewport({ratio:1});
        const box=(await plot.boundingBox())!;
        if(width<=390){
          await hourly.screenshot({path:info.outputPath('hours-overview-'+width+'.png')});
          await expect(hourly.locator('.ranking-week')).toContainText(/已用 8%.*剩余 92%/);
          const reset=hourly.getByText(/^重置 \d{2}-\d{2} /);
          await expect(reset).toBeInViewport({ratio:1});
          if(width===390){
            // The default account has a long name. Give it space to fit alongside both percentages.
            await page.setViewportSize({width:480,height:900});
            const name=(await hourly.getByRole('heading').boundingBox())!;
            const quota=(await hourly.locator('.ranking-week').boundingBox())!;
            expect(Math.abs(name.y+name.height/2-quota.y-quota.height/2)).toBeLessThan(4);
            expect(quota.x).toBeGreaterThanOrEqual(name.x+name.width);
            expect((await hourly.locator(':scope > header').boundingBox())!.height).toBeLessThan(90);
            await page.setViewportSize({width,height:900});
          }
          await expect(hourly.locator('.ci-trend header, .hourly-note, .ci-mean, .ranking-activity').filter({visible:true})).toHaveCount(0);
          await checkCompactHeading(hourly);
          const first=await hourly.getByRole('rowheader').first().boundingBox();
          const space=dialogBox!.y+dialogBox!.height-first!.y;
          expect(space).toBeGreaterThanOrEqual(9*first!.height);
        }
        await checkFrame();
        const checkLayout=async()=>{
          await checkFrame();
          expect.soft(await plot.boundingBox()).toEqual(box);
        };
        await plot.click({position:{x:box.width*0.85,y:box.height/2}});
        await expect(hourly.locator('.ranking-range')).toContainText('08:00 至 08:59');
        await expect(hourly.getByRole('button',{name:/调用次数/})).toContainText('459');
        await expect(hourly.getByRole('button',{name:/预估金额/})).toContainText('36.09');
        await expect(hourly.getByText('缓存率 98.60%')).toBeVisible({visible:width>580});
        await expect(hourly.getByTitle('62,001,996 Token')).toBeVisible();
        await expect(hourly.getByRole('rowheader')).toHaveCount(2);
        await checkLayout();
        await hourly.getByRole('button',{name:'展开 成员甲'}).click();
        await expect(hourly.getByRole('rowheader',{name:'文档'})).toBeVisible();
        await checkLayout();
        await expect(hourly.locator('tr[data-depth="0"] td:nth-child(3)')).toHaveText(['306','153']);
        await hourly.getByRole('button',{name:'项目',exact:true}).click();
        await hourly.getByRole('button',{name:'展开 工作台'}).click();
        await expect(hourly.getByRole('rowheader',{name:'成员乙'})).toBeVisible();
        await expect(hourly.locator('.ranking-range')).toContainText('08:00 至 08:59');
        await expect(hourly.getByRole('table')).toHaveCount(1);
        expect(await hourly.locator('table').evaluate(el=>el.parentElement!.scrollWidth-el.parentElement!.clientWidth)).toBe(0);
        expect(await hourly.evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
        await expect(hourly.getByRole('rowheader').last()).toBeInViewport({ratio:1});
        await checkLayout();
        await hourly.screenshot({path:info.outputPath(`hourly-${width}.png`),animations:'disabled'});
        await hourly.getByRole('button',{name:/Token 总量/}).click();
        await checkLayout();
        await expect(hourly.locator('.ranking-range')).toContainText('08:00 至 08:59');
        await plot.press('End');
        await plot.press('Shift+ArrowLeft');
        await expect(hourly.getByRole('button',{name:'清除选区'})).toBeVisible();
        await expect(hourly.locator('.ranking-range')).toContainText('08:00 至 09:42');
        await expect(hourly.locator('tr[data-depth="0"] td:nth-child(3)')).toHaveText(['351','175']);
        await hourly.getByRole('button',{name:'用户',exact:true}).click();
        await expect(hourly.getByRole('rowheader',{name:'成员乙'})).toBeVisible();
        await expect(hourly.getByRole('button',{name:/调用次数/})).toContainText('526');
        await checkLayout();
        await hourly.screenshot({path:info.outputPath(`hourly-range-${width}.png`),animations:'disabled'});
        await hourly.getByRole('button',{name:'清除选区'}).click();
        await expect(plot).toBeFocused();
        await expect(hourly.getByRole('rowheader')).toHaveCount(2);
        await checkLayout();
        await expect(hourly.getByRole('button',{name:/调用次数/})).toContainText('67');
        await expect(hourly.getByRole('group',{name:'统计范围'}).getByRole('button',{name:'每小时'})).toHaveAttribute('aria-pressed','true');
        await hourly.getByRole('button',{name:'今日',exact:true}).click();
        await expect(users.getByRole('rowheader')).toHaveCount(1);
      }
      await page.keyboard.press('Escape');
      await expect(ranking).toHaveCount(0);
      await expect(account).toContainText('(92% | 69.08)');
    }
  };
  await page.goto('/');
  const chat = page.getByRole('region',{name:'会话对话'}).filter({visible:true});
  await check(chat,'projects');
  await page.setViewportSize({width:1600,height:900});
  await page.getByRole('button',{name:'SuperAgent',exact:true}).click();
  await page.getByLabel('企微渠道目录').getByRole('button',{name:'Credits Chat',exact:true}).click();
  const channel = page.getByRole('region',{name:'Credits Bot 渠道工作区'});
  await check(channel,'channels');
  balance = '0';
  await page.reload();
  await expect(channel.getByLabel('当前 agent 今日用量').filter({visible:true})).toContainText('3.25');
  await channel.getByRole('button',{name:'账号用量',exact:true}).click();
  await expect(channel.locator('.conversation-active-account')).toContainText('(92% | 69.08)');
  await expect(channel.locator('.conversation-active-account')).not.toContainText('Credits');
});

test.describe('personal phone ranking',()=>{
  test.use({hasTouch:true});
  for (const engine of ['codex','claude']) test(`opens API project costs from the touch chat footer for ${engine}`,async({page},info)=>{
    const tab='touch-api-ranking-'+engine;
    await reportProject(page,tab,true);
    const db=new Database(join(process.cwd(),'.test-data/e2e/agentmanager.db'));
    try {
      db.prepare("UPDATE sessions SET status='running',agent_session_host='managed' WHERE id=?").run(tab);
      if (engine==='claude') {
        db.prepare(`INSERT INTO settings(key,value) VALUES('agent_management_claude',?)
          ON CONFLICT(key) DO UPDATE SET value=json_insert(settings.value,'$.providers[#]',json_extract(excluded.value,'$.providers[0]'))`).run(JSON.stringify({
          defaults:{},providers:[{id:'demo',name:'Demo',kind:'anthropic-compatible',enabled:true,fields:{}}],
        }));
        db.prepare(`UPDATE sessions SET cli_type='claude',agent_id='claude',native_session_id=codex_session_id,
          codex_session_id=NULL,agent_environment_id='claude-provider:demo' WHERE id=?`).run(tab);
      }
    } finally {db.close();}
    if (engine==='claude') {
      await page.route('**/api/claude/environments',route=>route.fulfill({json:{environments:[
        {id:'claude-provider:current',binding_aliases:['claude-provider:demo'],name:'Demo · gpt',kind:'provider',enabled:true,can_control:false,api_key_id:'shared'},
      ]}}));
    }
    await page.route('**/api/codex/environments',route=>route.fulfill({json:{environments:[
      {id:'current',binding_aliases:['native'],name:'Demo · gpt',kind:'provider',enabled:true,can_control:true,auth_mode:'api',api_key_id:'shared'},
    ]}}));
    await page.route('**/api/codex/environments/current/balance*',route=>route.fulfill({json:{
      status:'available',amount:73.39,currency:'USD',todayActualCost:2.631,todayRequests:856,checkedAt:new Date().toISOString(),
    }}));
    await page.route('**/api/codex/environments/current/insights?from=*',route=>{
      const date=new URL(route.request().url()).searchParams.get('from');
      return route.fulfill({json:{usage:{initialized:true,api_pricing:{currency:'USD'},checked_at:date+'T13:37:00+08:00',rows:[
        {date,project_name:'octoally-app',cwd:'/fixture/app',tokens:{input_tokens:51000000,cached_input_tokens:49000000,output_tokens:10000,total_tokens:51010000,reasoning_output_tokens:3200},
          api_cost:{amount:2.5917,coverage:{total:844,covered:842},breakdown:{input:1.2,cache:1.176,output:0.2157,reasoning:0.06}}},
        {date,project_name:'dolphindb_manager',cwd:'/fixture/db',tokens:{input_tokens:249000,cached_input_tokens:199200,output_tokens:613,total_tokens:249613},
          api_cost:{amount:0.034821072,coverage:{total:12,covered:12},breakdown:{input:0.03,cache:0.003,output:0.001821072,reasoning:null}}},
      ]}}});
    });
    await page.setViewportSize({width:393,height:852});
    await page.goto('/');
    const groups=page.getByRole('list',{name:'我的项目'});
    await groups.getByRole('button',{name:tab,exact:true}).tap();
    await groups.getByRole('list',{name:tab+'的 agent'}).getByRole('button').first().tap();
    const ranking=page.locator('.phone-usage-footer').getByRole('button',{name:/余额 .*73.39.*查看今日项目排名/});
    await expect(ranking).toBeInViewport({ratio:1});
    await ranking.tap();
    const dialog=page.getByRole('dialog',{name:'当前账号今日项目排名'});
    await dialog.getByRole('button',{name:/关闭当前账号今日项目排名/}).tap();
    await expect(dialog).toBeHidden();
    await ranking.tap();
    await expect(dialog.getByRole('rowheader',{name:'平台预估'})).toBeVisible();
    await expect(dialog.getByRole('cell',{name:/249K.*80.00%/})).toBeVisible();
    const projects=dialog.getByRole('table',{name:'当前账号今日项目排名'});
    await expect(projects.getByRole('button')).toHaveCount(0);
    await expect(projects.getByText('842 / 844')).toBeVisible();
    for (const width of [393,320]) {
      await page.setViewportSize({width,height:852});
      const last=projects.getByRole('row',{name:/dolphindb_manager/}).getByRole('cell').last();
      await last.scrollIntoViewIfNeeded();
      await expect(last.getByText('(0.03)',{exact:true})).toBeInViewport({ratio:1});
      await expect(projects.getByText('dolphindb_manager')).toBeInViewport();
      await expect(last).toContainText('0.03');
      await dialog.screenshot({path:info.outputPath('touch-account-'+width+'.png')});
    }
  });

  test('keeps projects on one line and expands costs inside the dialog',async({page},info)=>{
    const tab='personal-ranking';
    await reportProject(page,tab,true);
    const db=new Database(join(process.cwd(),'.test-data/e2e/agentmanager.db'));
    try {
      db.prepare("UPDATE sessions SET status='running',agent_session_host='managed' WHERE id=?").run(tab);
    } finally {db.close();}
    const usage=(requests:number,millions:number,amount:number)=>({
      requests,tool_calls:requests*3,complete:true,
      tokens:{input_tokens:Math.round(millions*990000),cached_input_tokens:Math.round(millions*980000),
        output_tokens:Math.round(millions*10000),reasoning_output_tokens:Math.round(millions*6000),total_tokens:Math.round(millions*1000000)},
      cost:{amount,unit:'USD',complete:true,breakdown:{input:amount*.2,cache:amount*.45,output:amount*.35,reasoning:null}},
    });
    const rows=[
      {name:'octoally-app',usage:usage(1623,522.66,295.32)},
      {name:'dolphindb_manager',usage:usage(324,98.73,43.12)},
      {name:'temp',usage:usage(148,49.42,29.72)},
      {name:'eqtask',usage:usage(96,38.08,23.50)},
      {name:'superAgent',usage:usage(22,5.58,2.91)},
    ].map(row=>({...row,key:row.name,children:[]}));
    await page.route('**/auth/me/daily-usage?*',route=>route.fulfill({json:{
      usage:usage(2213,714.47,394.57),breakdown:{dimensions:['project'],rows},
    }}));
    await page.setViewportSize({width:393,height:852});
    await page.goto('/');
    const groups=page.getByRole('list',{name:'我的项目'});
    await groups.getByRole('button',{name:tab,exact:true}).tap();
    await groups.getByRole('list',{name:tab+'的 agent'}).getByRole('button').first().tap();
    await page.getByRole('button',{name:'查看我的今日项目排名'}).tap();
    const dialog=page.getByRole('dialog',{name:'我的今日项目排名'});
    await expect(dialog.getByRole('group',{name:'本人今日合计'})).toContainText('2.21K 次请求');
    await dialog.getByRole('button',{name:'展开 octoally-app'}).tap();
    const details=dialog.getByRole('group',{name:'octoally-app用量明细'});
    await expect(details).not.toContainText('缓存输入');await expect(details).toContainText('输入517.43M (191.96)输出5.23M (103.36)');
    for (const width of [393,375,320]) {
      await page.setViewportSize({width,height:852});
      await expect(details).toBeInViewport({ratio:1});
      expect(await dialog.locator('table').evaluate(el=>el.parentElement!.scrollWidth-el.parentElement!.clientWidth)).toBe(0);
      expect(await dialog.locator('.ci-group-title').evaluateAll(nodes=>nodes.every(el=>
        el.clientHeight<18 && el.clientWidth>0 && (innerWidth<375 || el.scrollWidth<=el.clientWidth)))).toBe(true);
      await dialog.screenshot({path:info.outputPath('projects-'+width+'.png')});
    }
    await dialog.getByRole('button',{name:'收起 octoally-app'}).tap();
    await expect(details).toHaveCount(0);
    await expect(dialog).toBeVisible();
  });
});

test('shared API project ranking shows calls and separates retained history in Projects and Channels',async({page},info)=>{
  const tab='api-ranking-tab';
  const owner=await reportProject(page,tab);
  const db=new Database(join(process.cwd(),'.test-data/e2e/agentmanager.db'));
  try{
    db.prepare("INSERT INTO platform_ai_channels(id,name,kind,enabled) VALUES('api-ranking','API Bot','wecom_bot',0)").run();
    db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES('api-binding','api-ranking','api-sender',?)").run(owner);
    db.prepare(`INSERT INTO platform_ai_conversations(id,user_id,channel_id,external_chat_id,external_user_id,title,session_id)
      VALUES('api-conversation',?,'api-ranking','api-chat','api-sender','API Chat',?)`).run(owner,tab);
  }finally{db.close();}
  await page.route('**/api/codex/environments',route=>route.fulfill({json:{environments:[
    {id:'native',name:'Demo',kind:'native',enabled:true,auth_mode:'api',api_key_id:'native'},
  ]}}));
  await page.route('**/api/codex/environments/native/balance*',route=>route.fulfill({json:{status:'available',amount:7,currency:'USD',todayActualCost:8.5234,todayRequests:1655,origin:'https://example.test',upstreamRate:0.04,checkedAt:new Date().toISOString()}}));
  await page.route('**/api/codex/environments/native/insights?from=*',route=>{
    const query=new URL(route.request().url()).searchParams;
    const date=query.get('from')!;
    const row=(calls:number,tokens:number,amount:number,hour?:string)=>({
      date,hour,project_name:'Demo Project',cwd:'/fixture',usd_coverage:{total:calls,covered:calls},
      tokens:{input_tokens:tokens-100,cached_input_tokens:12000,output_tokens:100,total_tokens:tokens},
      estimated_usd:0.19,api_cost:{amount,coverage:{total:calls,covered:hour?calls:calls-4}},
    });
    return route.fulfill({json:{usage:{initialized:true,partial:true,progress:{history_state:'retained'},
      timezone:'Asia/Shanghai',recovered_requests:7,checked_at:date+'T11:20:00+08:00',api_pricing:{currency:'USD'},
      rows:query.get('granularity')==='hour'
        ?[row(2,22838,0.004777616,date+'T09:00:00+08:00'),row(10,226775,0.030043456,date+'T10:00:00+08:00')]
        :[row(12,249613,0.034821072)],
    }}});
  });
  async function check(scope:Locator,view:string){
    for(const width of [1440,390,320]){
      await page.setViewportSize({width,height:844});
      if(width===390)await scope.getByRole('button',{name:'账号用量',exact:true}).click();
      await scope.getByRole('button',{name:/查看今日项目排名/}).click();
      const dialog=page.getByRole('dialog',{name:'当前账号今日项目排名'});
      await expect(dialog.getByText('Demo Project')).toBeVisible();
      const platform=dialog.getByRole('row',{name:/平台预估/});
      const actual=dialog.getByRole('row',{name:/上游实扣/});
      const project=dialog.getByRole('row',{name:/Demo Project/});
      await expect(project.getByRole("rowheader")).toHaveCSS("box-shadow","none",{timeout:1500});
      const totals=dialog.getByRole('table',{name:'今日用量对比'});
      await expect(dialog.getByRole('table')).toHaveCount(2);
      await expect(totals.getByText('https://example.test')).toBeInViewport({ratio:1});
      await expect(totals.getByText('0.04×')).toBeInViewport({ratio:1});
      await expect(platform.getByRole('cell',{name:'0.03*',exact:true})).toBeInViewport({ratio:1});
      await expect(project.getByRole('button')).toHaveCount(0);
      await expect(project).toContainText('0.03*');
      await expect(project).toContainText('249.61K');
      await expect(actual.getByRole('cell',{name:'1.66K'})).toBeVisible();
      await expect(dialog.getByText('平台含旧绑定 7 次')).toBeInViewport({ratio:1});
      await expect(dialog.getByText('历史核验不全，已保留旧账')).toBeInViewport({ratio:1,timeout:2000});
      await expect(totals.getByRole('row',{name:/上游差额/})).toContainText('+1.64K');
      await expect(dialog.getByText(/4 次未计价/)).toBeVisible();
      const infoButton=dialog.getByRole('button',{name:'统计说明'});
      await expect(dialog.getByText(/历史回执/)).toHaveCount(0);
      await infoButton.click();
      await expect(dialog.locator('.ranking-range')).toContainText('00:00 至 11:20');
      await expect(dialog.getByRole('button',{name:'本轮'})).toHaveCount(0);
      await expect(dialog.getByText(/历史回执/)).toBeVisible();
      await infoButton.click();
      expect(await dialog.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
      await dialog.screenshot({path:info.outputPath('api-ranking-'+view+'-'+width+'.png')});
      const frame=await dialog.boundingBox();
      const actions=dialog.getByRole('group',{name:'统计范围'});
      const appearance=(name:string)=>actions.getByRole('button',{name,exact:true}).evaluate(el=>{
        const s=getComputedStyle(el);return [s.fontSize,s.fontWeight,s.lineHeight,s.padding,s.borderRadius,el.getBoundingClientRect().height];
      });
      expect(await appearance('分析')).toEqual(await appearance('每小时'));
      await dialog.getByRole('button',{name:'每小时'}).click();
      const hourly=page.getByRole('dialog',{name:'账号今日每小时用量'});
      await expect(hourly.getByRole('cell',{name:'10',exact:true})).toBeVisible();
      await expect(hourly.getByText(/上游实扣/)).toHaveCount(0);
      const plot=hourly.getByRole('slider');
      const bounds=(await plot.boundingBox())!;
      const left={x:bounds.width*.25,y:bounds.height/2};
      const right={x:bounds.width*.75,y:bounds.height/2};
      await plot.hover({position:left});
      await expect(hourly.getByRole('cell',{name:'2',exact:true})).toBeVisible();
      await expect(hourly.getByRole('button',{name:/调用次数/})).toContainText('2');
      await plot.click({position:left});
      await plot.hover({position:right});
      await expect(hourly.getByRole('cell',{name:'2',exact:true})).toBeVisible();
      if(width<=390){
        await hourly.screenshot({path:info.outputPath('api-hour-'+view+'-'+width+'.png')});
        const row=hourly.getByRole('row').filter({hasText:'Demo Project'});
        const name=await row.getByRole('rowheader').boundingBox();
        const calls=await row.getByRole('cell',{name:'2',exact:true}).boundingBox();
        expect(Math.abs(calls!.y-name!.y)).toBeLessThan(1);
        expect(await hourly.evaluate(el=>el.scrollWidth-el.clientWidth)).toBeLessThanOrEqual(1);
        await expect(hourly.getByText(/均值|峰值/).filter({visible:true})).toHaveCount(0);
        await expect(hourly.getByRole('button',{name:'清除选区'})).toBeVisible();
      }
      const detail=hourly.getByRole('row',{name:/Demo Project/});
      await expect(detail.getByRole('button')).toHaveCount(0);
      await expect(detail).toContainText('<0.01');
      await expect(detail).not.toContainText('0.03');
      if(width===320){
        await page.setViewportSize({width,height:568});
        const total=detail.getByRole('cell').last();
        await total.scrollIntoViewIfNeeded();
        await expect(total).toBeInViewport({ratio:1});
        expect(await hourly.locator('.table-wrap').evaluate(el=>el.scrollHeight-el.clientHeight)).toBeLessThanOrEqual(1);
        await page.setViewportSize({width,height:844});
      }
      await expect(hourly.getByRole('button',{name:/Token 总量/})).toContainText('22.84K');
      await expect(hourly.getByRole('button',{name:/分摊额度/})).toHaveCount(0);
      expect((await hourly.boundingBox())!.width).toEqual(frame!.width);
      expect(frame!.height).toBeLessThan(400);
      expect(await plot.boundingBox()).toEqual(bounds);
      await hourly.getByRole('button',{name:'清除选区'}).click();
      await expect(hourly.getByRole('cell',{name:'10',exact:true})).toBeVisible();
      await hourly.getByRole('button',{name:'每小时',exact:true}).click();
      await expect(platform.getByRole('cell',{name:'12',exact:true})).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
    }
  }
  await page.goto('/');
  await check(page.getByRole('region',{name:'会话对话'}).filter({visible:true}),'projects');
  await page.setViewportSize({width:1440,height:844});
  await page.getByRole('button',{name:'SuperAgent',exact:true}).click();
  await page.getByLabel('企微渠道目录').getByRole('button',{name:'API Chat',exact:true}).click();
  await check(page.getByRole('region',{name:'API Bot 渠道工作区'}),'channels');
});

test('Freehand Grok project usage recovers from an incomplete snapshot after refresh',async({page},info)=>{
  const tab='freehand-login-usage';
  await reportProject(page,tab,true);
  const id='provider:grok-2';
  const db=new Database(join(process.cwd(),'.test-data/e2e/agentmanager.db'));
  try {
    db.prepare(`UPDATE sessions SET agent_id='freehand',cli_type='freehand',agent_environment_id=?,
      agent_session_host='managed',native_session_id=codex_session_id,codex_session_id=NULL WHERE id=?`).run(id,tab);
  }finally{db.close();}
  const account={id,name:'Grok 2',api_key_id:'grok-2',enabled:true};
  await page.route('**/api/projects',async route=>{
    const response=await route.fetch();
    const body=await response.json();
    for(const agent of body.agents)if(agent.id==='freehand')agent.launch_providers=[{...account,models:['grok-4.7']}];
    await route.fulfill({response,json:body});
  });
  await page.route('**/api/codex/environments',route=>route.fulfill({json:{environments:[
    {...account,kind:'provider',can_control:true,auth_mode:'grok'},
  ]}}));
  const reset=Date.now()+3600000;
  const cycle={start_at:new Date(reset-7*86400000).toISOString(),checked_at:new Date().toISOString(),
    reset_at:new Date(reset).toISOString(),quota_checked_at:new Date().toISOString(),used_percent:37,remaining_percent:63};
  await page.route('**/api/codex/environments/provider%3Agrok-2/grok-allowance',route=>route.fulfill({json:{allowance:{
    usedPercent:37,remainingPercent:63,resetsAt:reset/1000,checkedAt:cycle.checked_at,
  }}}));
  let published=false;
  await page.route('**/api/codex/environments/provider%3Agrok-2/insights?*',route=>{
    const query=new URL(route.request().url()).searchParams;
    const date=query.get('from');
    const weekly=query.get('view')==='cycle';
    const hour=query.get('view')==='periods'?date+'T15:00:00+08:00':undefined;
    return route.fulfill({json:{usage:{initialized:true,partial:!published,timezone:'Asia/Shanghai',
      view:query.get('view'),dimension:query.get('dimension'),cycle:weekly&&published?cycle:null,
      checked_at:date?date+'T15:15:00+08:00':cycle.checked_at,
      rows:published?[{date,hour,name:'Demo Project',requests:25,actual_quota:weekly?37:1,
        tokens:{input_tokens:722178,cached_input_tokens:670100,output_tokens:20100,total_tokens:742278,reasoning_output_tokens:13800},
        estimated_usd:weekly?74:0.559864,usd_coverage:{total:25,covered:25}}]:[],
    }}});
  });
  await page.goto('/');
  const open=page.getByRole('region',{name:'会话对话'}).filter({visible:true}).getByRole('button',{name:/63%.*查看本轮和今日项目排名/});
  await open.click();
  const dialog=page.getByRole('dialog',{name:/账号项目排名/});
  await expect(dialog.getByText(/本轮重置时间或用量尚未确认/)).toBeVisible();
  await dialog.getByRole('button',{name:'今日',exact:true}).click();
  await expect(dialog.getByText('项目用量暂不可用')).toBeVisible();
  published=true;
  await page.reload();
  await expect(open).toHaveAccessibleName(/本轮每点额度预估 2.00/);
  await open.click();
  await expect(dialog.getByRole('row',{name:/Demo Project/})).toContainText('742.28K');
  await dialog.getByRole('button',{name:'今日',exact:true}).click();
  await expect(dialog.getByRole('row',{name:/Demo Project/})).toContainText('0.56');
  await expect(dialog.getByText(/上游实扣|上游地址|倍率/)).toHaveCount(0);
  await dialog.screenshot({path:info.outputPath('freehand-grok-day.png')});
  await dialog.getByRole('button',{name:'每小时'}).click();
  await expect(page.getByRole('table',{name:'今日每小时项目明细'}).getByRole('row',{name:/Demo Project/})).toContainText('742.28K');
});

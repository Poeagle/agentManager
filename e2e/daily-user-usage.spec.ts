import { expect, test, type WebSocket } from '@playwright/test';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');

test('daily use and Credits update in the reading toolbar from another project', async ({page}, info) => {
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
  await page.setViewportSize({width:1600,height:900});
  await page.goto('/');
  const chat = page.getByRole('region',{name:'会话对话'}).filter({visible:true});
  const reading = chat.getByRole('group',{name:'对话阅读工具'});
  const daily = chat.getByRole('group',{name:'当前用户今日用量'});
  const statistics = daily.locator('.session-chat-message-statistics');
  await expect(reading.getByRole('button',{name:'搜索对话'})).toBeVisible();
  await expect(statistics).toContainText('4.5M');
  await expect(statistics).toContainText('94.8K');
  await expect(statistics).toContainText('4.4M');
  await expect(statistics).toContainText('97.88%');
  await expect(statistics).toContainText('5.8K');
  await expect(statistics).toContainText('17.5K');
  await expect(statistics).toContainText('1 round | 0 calls');
  await expect(daily).toContainText('预计消耗额度 20.05 Credits');
  const progress = chat.locator('.session-chat-progress-toggle .session-chat-message-statistics');
  await expect(statistics).toHaveCSS('color', await progress.evaluate(node => getComputedStyle(node).color));
  const toolsBox = (await reading.boundingBox())!, dailyBox = (await daily.boundingBox())!;
  expect(dailyBox.x).toBeGreaterThanOrEqual(toolsBox.x + toolsBox.width);
  expect(Math.abs(dailyBox.y+dailyBox.height/2-toolsBox.y-toolsBox.height/2)).toBeLessThan(3);
  const engineTrigger = daily.getByRole('button',{name:'今日用量按 Engine 查看'});
  const engines = daily.getByRole('table',{name:'我的 Codex Engine 今日用量'});
  await expect(engines).toBeHidden();
  await engineTrigger.click();
  await expect(engineTrigger).toHaveAttribute('aria-expanded','true');
  await expect(engines.getByRole('columnheader',{name:'Engine 账号'})).toBeVisible();
  expect(await engines.getByText('我的 Codex Engine 今日用量',{exact:true}).isVisible()).toBe(false);
  const nativeEngine = engines.getByRole('row',{name:/本机默认 Codex/});
  await expect(nativeEngine).toContainText('4,487,500');
  await expect(nativeEngine.getByRole('cell',{name:'0.80',exact:true})).toBeVisible();
  await expect(engines.getByRole('row',{name:/Backup Engine/})).toContainText('0');

  let refreshes = 0;
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/auth/me/daily-usage' && !url.searchParams.has('include_engines')) refreshes++;
  });
  const originalTab = page.url();
  const otherConversation = `/api/sessions/${other.tab}/conversation`;
  for (let index=1; index<=2; index++) {
    appendFileSync(logFor(other.native),usage('receipt-'+index,10_000,5_000,1_000,100));
    expect((await page.request.get(otherConversation)).ok()).toBe(true);
  }
  await expect(statistics).toContainText('3 rounds | 0 calls');
  await expect(daily).toContainText('预计消耗额度 21.08 Credits');
  await expect(nativeEngine).toContainText('4,509,500');
  await expect(nativeEngine.getByRole('cell',{name:'0.84',exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(engines).toBeHidden();
  await expect(engineTrigger).toHaveAttribute('aria-expanded','false');
  expect(refreshes).toBe(1);
  expect(page.url()).toBe(originalTab);
  await daily.locator('..').screenshot({path:info.outputPath('daily-usage-desktop.png')});

  await page.setViewportSize({width:390,height:844});
  await expect(daily).toContainText('预计消耗额度 21.08 Credits');
  await expect(chat.getByText('Done',{exact:true})).toBeVisible();
  expect(await daily.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  expect(await daily.evaluate(node => {
    const heading = node.querySelector('.conversation-daily-usage-heading')!.getBoundingClientRect();
    const firstLine = node.querySelector('.session-chat-message-statistics')!.getClientRects()[0];
    return Math.abs(heading.y - firstLine.y);
  })).toBeLessThan(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await engineTrigger.click();
  await expect(engines).toBeVisible();
  const popup = daily.getByRole('region',{name:'我的 Codex Engine 今日用量'});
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
  expect(refreshes).toBe(2);

  const apiDb = new Database(join(root, 'agentmanager.db'));
  try {
    apiDb.prepare("INSERT INTO settings(key,value) VALUES('agent_management_codex',?)").run(JSON.stringify({
      defaults:{},providers:[{id:'metered',name:'Metered API',kind:'responses',enabled:true,fields:{baseUrl:'https://example.invalid/v1'}}],
    }));
    apiDb.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,native_session_id,agent_environment_id)
      VALUES('metered-tab',?,'API work','completed','session','codex',?,'metered-native','provider:metered')`).run(other.project.id,user.id);
    apiDb.prepare(`INSERT INTO session_statistics_sources
      VALUES('metered-source','codex','metered-native','provider:metered',100,'file',0,0,'','','',0,1,1,'null','{}','{}')`).run();
    const insertReceipt = apiDb.prepare(`INSERT INTO session_statistics_requests VALUES('metered-source',?,'generation',0,NULL,0,?)`);
    for (const [unit, amount] of [['USD',0.02],['CNY',0.03]] as const) {
      const id = 'metered-receipt-'+unit;
      insertReceipt.run(id,JSON.stringify({
        id,at:new Date().toISOString(),
        tokens:{input_tokens:1000,cached_input_tokens:100,output_tokens:200,reasoning_output_tokens:20,total_tokens:1200},
        cost:{unit,basis:'api',amount,complete:true},
      }));
    }
  } finally { apiDb.close(); }

  await page.route(url => url.pathname === '/api/auth/me/daily-usage' && url.searchParams.get('include_engines') === 'true', async route => {
    const response = await route.fetch();
    const data = await response.json();
    const native = data.engines.find((engine: {environment_id:string}) => engine.environment_id === 'native');
    native.estimated_quota_percent = 1.9;
    await route.fulfill({response,json:data});
  });
  await page.setViewportSize({width:1600,height:900});
  await page.getByRole('button',{name:'Channels',exact:true}).click();
  await page.getByRole('button',{name:'Usage Chat',exact:true}).click();
  const channel = page.getByRole('region',{name:'Usage Bot 渠道工作区'});
  const channelTrigger = channel.getByRole('button',{name:'今日用量按 Engine 查看'});
  const channelTable = channel.getByRole('table',{name:'我的 Codex Engine 今日用量'});
  for (const width of [1600,390]) {
    await page.setViewportSize({width,height:900});
    await channelTrigger.click();
    await expect(channelTable.getByRole('row',{name:/Backup Engine/})).toBeVisible();
    await expect(channelTable.getByRole('row',{name:/Metered API/}).getByRole('cell',{name:'CNY 0.03 · 0.02',exact:true})).toBeVisible();
    await expect(channelTable.getByRole('row',{name:/本机默认 Codex/}).getByRole('cell',{name:'0.86 (1.9%)',exact:true})).toBeVisible();
    await expect.poll(() => channel.getByRole('region',{name:'我的 Codex Engine 今日用量'}).evaluate(node => {
      const bounds = node.getBoundingClientRect();
      return bounds.left >= 0 && bounds.right <= innerWidth;
    })).toBe(true);
    await page.keyboard.press('Escape');
    await expect(channelTable).toBeHidden();
  }
});

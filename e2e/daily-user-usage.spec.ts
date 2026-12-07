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

  let refreshes = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/auth/me/daily-usage') refreshes++;
  });
  const originalTab = page.url();
  const otherConversation = `/api/sessions/${other.tab}/conversation`;
  for (let index=1; index<=2; index++) {
    appendFileSync(logFor(other.native),usage('receipt-'+index,10_000,5_000,1_000,100));
    expect((await page.request.get(otherConversation)).ok()).toBe(true);
  }
  await expect(statistics).toContainText('3 rounds | 0 calls');
  await expect(daily).toContainText('预计消耗额度 21.08 Credits');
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
});

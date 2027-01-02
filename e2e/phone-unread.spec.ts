import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { touchScreen } from './phone-touch';
import { test, expect } from '@playwright/test';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
test('phone tabs always show agents without aggregate or orphan unread badges', async ({ page }) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(auth.ok()).toBeTruthy();
  await page.request.put('/api/settings', {
    data: { settings: { app_theme: 'light', statusline_prompted: 'true' } },
  });
  // Aggregate counts include archived work and channel notifications without a project row.
  await page.route(/\/api\/notifications(\?.*)?$/, (route) =>
    route.fulfill({
      json: {
        unread: 3,
        notifications: [],
        has_more: true,
        unread_by_session: { 'older-session': 3 },
        unread_by_project: {},
        pending: 0,
        preferences: { muted_project_ids: [] },
      },
    }),
  );
  await page.goto('/');
  const tabs = page.getByRole('navigation', { name: '手机主导航' });
  for (const name of ['Agent', 'Super Agent', 'Agent']) {
    const tab = tabs.getByRole('button', { name, exact: true });
    await tab.tap();
    await expect(tab).toHaveAttribute('aria-current', 'page');
    await expect.soft(page.getByRole('heading', { name, exact: true })).toHaveCount(0, { timeout: 400 });
    const filter = page.getByRole('searchbox', { name: '筛选消息或项目' });
    const globalSearch = page.getByRole('button', { name: '全局搜索', exact: true });
    await expect(globalSearch).toHaveText('');
    await expect(globalSearch.locator('svg')).toBeVisible();
    const add = page.getByRole('button', { name: '添加项目', exact: true });
    if (name === 'Agent') {
      await expect(add).toBeVisible();
      const box = (await add.boundingBox())!;
      const searchBox = (await globalSearch.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(searchBox.x + searchBox.width);
      expect(box.y).toBe(searchBox.y);
      expect(box.width).toBeGreaterThanOrEqual(44);
    } else await expect(add).toHaveCount(0);
    const field = (await filter.boundingBox())!;
    const action = (await globalSearch.boundingBox())!;
    expect.soft(field.y).toBeLessThan(32);
    expect.soft(Math.abs(field.y + field.height / 2 - action.y - action.height / 2)).toBeLessThan(2);
    expect.soft(action.x).toBeGreaterThan(field.x + field.width);
    await expect(page.getByRole('list', { name: name === 'Agent' ? '我的项目' : 'Super Agent 会话' })).toBeVisible();
    await expect(tabs.locator('b')).toHaveCount(0, { timeout: 1000 });
    await expect(page.getByRole('button', { name: /未读|全部消息/ })).toHaveCount(0);
    await expect(page.getByRole('list', { name: '未读消息' })).toHaveCount(0);
  }
  await page.setViewportSize({ width: 320, height: 700 });
  const search = page.getByRole('button', { name: '全局搜索', exact: true });
  await expect(search).toBeInViewport({ ratio: 1 });
  await search.tap();
  await expect(page.getByLabel('全局关键词')).toBeVisible();
  await page.getByRole('button', { name: '关闭全局搜索' }).tap();
  await expect(tabs).toBeVisible();
});

test('reopening a Super Agent archive starts at its latest message without an active session', async ({
  page,
}) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(auth.ok()).toBeTruthy();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  const chat = {
    id: 'archive-test',
    title: '历史回看',
    updated_at: '2026-12-01T00:01:00Z',
    kind: 'web',
    can_send: false,
  };
  await page.route('**/api/platform-ai/channel-tabs', (route) =>
    route.fulfill({
      json: {
        tabs: [
          { id: 'archive-tab', name: '我的助手', enabled: true, channel_id: null, conversations: [chat] },
        ],
      },
    }),
  );
  await page.route('**/api/platform-ai/conversations/archive-test', (route) =>
    route.fulfill({
      json: {
        conversation: chat,
        messages: Array.from({ length: 40 }, (_, i) => ({
          id: String(i),
          role: 'assistant',
          content: '记录第 ' + (i + 1) + ' 条',
          created_at: '2026-12-01T00:00:' + String(i).padStart(2, '0') + 'Z',
        })),
      },
    }),
  );
  await page.route('**/api/platform-ai/conversations/archive-test/events', (route) => route.abort());
  await page.route('**/api/platform-ai/channel-tabs/conversations/archive-test/session', (route) =>
    route.fulfill({
      status: 403,
      json: { error: '只能查看记录' },
    }),
  );
  await page.goto('/');
  const tabs = page.getByRole('navigation', { name: '手机主导航' });
  await tabs.getByRole('button', { name: 'Super Agent', exact: true }).tap();
  const row = page.getByRole('list', { name: 'Super Agent 会话' }).getByRole('button', { name: /历史回看/ });
  await row.tap();
  const latest = page.getByText('记录第 40 条', { exact: true });
  await expect(latest).toBeInViewport({ timeout: 3500 });
  await page.getByText('记录第 1 条', { exact: true }).scrollIntoViewIfNeeded();
  await expect(latest).not.toBeInViewport();
  const back = touchScreen(page);
  await back.start([65, 410]);
  await back.move([265, 410]);
  await back.end();
  await back.detach();
  await expect(tabs).toBeVisible();
  await row.tap();
  await expect(latest).toBeInViewport({ timeout: 1500 });
});

test('Super Agent keeps QQ history readable and retries only the denied session after returning', async ({ page }, info) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(auth.ok()).toBeTruthy();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  const chat = { id: 'qq-chat', session_id: 'qq-agent', title: '问候打招呼', kind: 'single', can_send: true,
    updated_at: '2026-12-01T00:01:00Z' };
  await page.route('**/api/platform-ai/channel-tabs', route => route.fulfill({ json: { tabs: [
    { id: 'qq-tab', name: '我的助手', kind: 'qq', enabled: true, channel_id: 'qq', conversations: [chat] },
  ] } }));
  const messages = [
    { role: 'user', content: '帮我核对一下记录' },
    { role: 'assistant', content: '已提交给项目助理，等待处理。' },
    { role: 'notice', content: '**项目 | 答疑**\n\n已收到通知' },
    { role: 'assistant', content: '详情 https://example.com/' + 'q'.repeat(70) },
  ].map((message, i) => ({ ...message, id: String(i), status: 'done', created_at: '2026-12-01T00:00:00Z' }));
  await page.route('**/api/platform-ai/conversations/qq-chat', route => route.fulfill({ json: { conversation: chat, messages } }));
  await page.route('**/api/platform-ai/conversations/qq-chat/events', route => route.abort());
  let opens = 0;
  await page.route('**/api/platform-ai/channel-tabs/conversations/qq-chat/session', route => {
    opens++;
    return route.fulfill({ json: { session_id: chat.session_id } });
  });
  let available = false;
  const session = { id: chat.session_id, mode: 'session', status: 'running', agent_id: 'freehand', cli_type: 'freehand',
    native_session_id: 'qq-native', project_id: null, my_access_level: 'write' };
  await page.route('**/api/sessions/qq-agent', route => route.fulfill(available ? { json: { session } } :
    { status: 403, json: { error: '会话环境不可用或权限不足' } }));
  await page.route('**/api/sessions/qq-agent/conversation*', route => route.fulfill({ json: { messages: [], has_more: false } }));
  await page.setViewportSize({ width: 393, height: 852 });
  await page.goto('/');
  const tabs = page.getByRole('navigation', { name: '手机主导航' });
  await tabs.getByRole('button', { name: 'Super Agent', exact: true }).tap();
  const row = page.getByRole('list', { name: 'Super Agent 会话' }).getByRole('button', { name: /问候打招呼/ });
  await row.tap();
  const history = page.getByLabel('渠道消息历史');
  const retry = page.getByRole('button', { name: '重试连接' });
  await expect(retry).toBeVisible();
  await page.screenshot({ path: info.outputPath('qq-history.png') });
  for (const width of [393, 320]) {
    await page.setViewportSize({ width, height: 852 });
    const avatar = history.locator('.phone-message-avatar').first();
    const reply = history.getByText('已提交给项目助理，等待处理。');
    await expect(reply).toBeInViewport();
    const box = (await avatar.boundingBox())!;
    expect.soft(box.x + box.width).toBeLessThanOrEqual(width - 10);
    expect.soft((await reply.boundingBox())!.x).toBeGreaterThanOrEqual(10);
    expect.soft(await history.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await expect(page.getByRole('alert')).toContainText('仅可查看历史');
  await expect(retry).toBeInViewport({ ratio: 1 });
  await page.getByRole('button', { name: '编辑会话名称' }).tap();
  const rename = page.getByRole('textbox', { name: '编辑会话名称' });
  await expect(rename).toHaveValue(chat.title);
  await expect(rename).toHaveCSS('font-size', '16px');
  await rename.press('Escape');
  await page.getByRole('button', { name: '返回 Super Agent' }).tap({ timeout: 2000 });
  await expect(row).toBeVisible();
  await row.tap();
  await expect(retry).toBeEnabled();
  available = true;
  await retry.tap();
  await expect(history).toHaveCount(0);
  await expect(retry).toHaveCount(0);
  await expect(page.locator('.session-chat-editor')).toBeVisible();
  await page.getByRole('button', { name: '返回 Super Agent' }).tap();
  available = false;
  await row.tap();
  await expect(retry).toBeEnabled();
  await expect(history).toBeVisible();
  await expect(page.locator('.session-chat-editor')).toHaveCount(0);
  expect(opens).toBe(0);
});

test('a cold Super Agent list resolves each visible runtime without opening a chat', async ({page},info) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBeTruthy();
  const states = ['running','idle','waiting_for_input','failed','unknown','ready'];
  const sessions = states.map((state,index)=>({
    id:'phone-'+state,mode:'session',status:'running',cli_type:index%2?'claude':'codex',
    native_session_id:'native-'+index,project_id:null,
  }));
  const requests:string[]=[];
  await page.route('**/api/platform-ai/channel-tabs',route=>route.fulfill({json:{tabs:[
    {id:'mobile-bot',name:'协作助手',enabled:true,channel_id:null,conversations:sessions.map((session,i)=>({
      id:'chat-'+i,title:['值班助手','日报汇总','上线确认','构建检查','备用会话','新建会话'][i],session_id:session.id,kind:'web',
    }))},
  ]}}));
  await page.route(url=>url.pathname==='/api/sessions',route=>{
    const id=new URL(route.request().url()).searchParams.get('session_id');
    if(!id)return route.fulfill({json:{sessions,view:'workspace'}});
    requests.push(id);
    const index=sessions.findIndex(s=>s.id===id);
    const session=sessions[index];
    return route.fulfill({json:{sessions:[{...session,agent_runtime:{
      state:states[index],session_id:session.native_session_id,observed_at:new Date().toISOString(),
    }}]}});
  });
  await page.goto('/');
  await page.getByRole('navigation',{name:'手机主导航'}).getByRole('button',{name:'Super Agent'}).tap();
  const list=page.getByRole('list',{name:'Super Agent 会话'});
  for (const title of ['运行中','等待回答','执行失败']) {
    await expect(list.getByText(title,{exact:true})).toBeVisible({timeout:3500});
  }
  for (const name of ['日报汇总', '新建会话']) {
    const row = list.getByRole('button', { name: new RegExp(name) });
    await expect(row.getByText('空闲', { exact: true })).toBeVisible({ timeout: 3500 });
    await expect(row.getByRole('img', { name: '空闲' })).toHaveCSS('background-color', 'rgb(34, 197, 94)');
  }
  await expect(list.getByText('执行状态未知')).toHaveCount(0);
  expect(requests.sort()).toEqual(sessions.map(s=>s.id).sort());
  await page.screenshot({path:info.outputPath('phone-status.png')});
});

test('adds a project on the phone and keeps it after the last agent is deleted until project deletion is confirmed', async ({ page }, info) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(auth.ok()).toBeTruthy();
  const path = join(process.cwd(), '.test-data', 'e2e', 'home', 'mobile-project');
  mkdirSync(path, { recursive: true });
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/');
  const add = page.getByRole('button', { name: '添加项目', exact: true });
  const filter = page.getByRole('searchbox', { name: '筛选消息或项目' });
  await filter.fill('无匹配');
  await expect(add).toBeInViewport({ ratio: 1 });
  await add.tap();
  const dialog = page.getByRole('dialog', { name: '添加项目' });
  const name = dialog.getByLabel('项目名称');
  const location = dialog.getByLabel('项目路径');
  const create = dialog.getByRole('button', { name: '创建', exact: true });
  await expect(create).toBeDisabled();
  await dialog.getByRole('button', { name: '浏览目录' }).tap();
  await dialog.getByRole('button', { name: 'mobile-project', exact: true }).tap();
  await expect(dialog.getByTitle(path)).toBeVisible();
  await expect(create).toBeDisabled();
  expect(await dialog.getByTitle(path).evaluate(el =>
    el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);
  await dialog.screenshot({ path: info.outputPath('browse-project.png') });
  await dialog.getByRole('button', { name: '选择此目录' }).tap();
  await expect(location).toHaveValue(path);
  await expect(name).toHaveValue('mobile-project');
  await page.setViewportSize({ width: 320, height: 302 });
  await name.fill('手机项目');
  await name.press('Enter');
  for (const field of [name, location, create]) await expect(field).toBeInViewport({ ratio: 1 });
  await location.fill(path + '/missing');
  await create.tap();
  await expect(dialog.getByRole('alert')).toContainText('目录');
  await expect(name).toHaveValue('手机项目');
  await location.fill(path);
  await page.screenshot({ path: info.outputPath('add-project.png') });
  const result = page.waitForResponse(r => r.url().endsWith('/api/projects') && r.request().method() === 'POST');
  await create.tap();
  const { project } = await (await result).json();
  expect(project).toMatchObject({ name: '手机项目', path });
  await expect(dialog).toHaveCount(0);
  await expect(filter).toHaveValue('');
  await page.setViewportSize({ width: 390, height: 844 });
  const firstAgent = page.getByRole('button', { name: '在 手机项目 新建 agent' });
  await expect(firstAgent).toBeVisible();
  await page.reload();
  await expect(firstAgent).toBeVisible();
  await page.screenshot({ path: info.outputPath('new-project-row.png') });
  const group = page.getByRole('button', { name: '手机项目', exact: true });
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  await expect(group.locator('span')).toHaveText('0');
  await expect(firstAgent).toHaveText('');
  const layout = async () => Promise.all([group, group.locator('svg'), group.locator('strong'),
    group.locator('span'), firstAgent].map(async element => {
      const { x, height } = (await element.boundingBox())!;
      return { x, height };
    }));
  const emptyLayout = await layout();
  const remove = page.getByRole('button', { name: '删除项目 手机项目' });
  const swipe = async (distance: number, target = group) => {
    const box = (await target.boundingBox())!;
    const y = box.y + box.height / 2;
    const finger = touchScreen(page);
    try {
      await finger.start([150, y]);
      await finger.move([150 + distance / 2, y]);
      await finger.move([150 + distance, y]);
      await finger.end();
    } finally { await finger.detach(); }
  };
  const deletes: string[] = [];
  page.on('request', request => {
    if (request.method() === 'DELETE') deletes.push(new URL(request.url()).pathname);
  });
  await swipe(-95);
  await expect(remove).toBeInViewport({ ratio: 1 });
  await swipe(95);
  await expect(remove).toBeHidden();
  await expect(group).toHaveAttribute('aria-expanded', 'false');
  expect(deletes).toEqual([]);
  await add.tap();
  await name.fill('演示项目');
  await location.fill('/workspace/demo');
  await page.screenshot({ path: info.outputPath('project-form.png') });
  await location.fill(path);
  await create.tap();
  await expect(dialog.getByRole('alert')).toContainText('已添加');
  await dialog.getByRole('button', { name: '关闭添加项目' }).tap();
  await page.route('**/api/rbac/me', route => route.fulfill({ json: { permissions: {} } }));
  await page.reload();
  await expect(firstAgent).toBeVisible();
  await expect(add).toHaveCount(0);

  await page.unroute('**/api/rbac/me');
  await page.route('**/api/codex/environments', route => route.fulfill({ json: {
    environments: [{ id: 'native', name: '测试账号', enabled: true, auth_mode: 'account', kind: 'account' }],
  } }));
  // The simulated session needs an idle native thread for the real cleanup path.
  const server=createServer();
  const {WebSocketServer}=createRequire(import.meta.url)('../server/node_modules/ws');
  const wss=new WebSocketServer({server});
  wss.on('connection',(socket:any)=>socket.on('message',(bytes:Buffer)=>{
    const {id,method,params}=JSON.parse(bytes.toString());
    if(method&&id)socket.send(JSON.stringify({id,result:method==='thread/read'
      ?{thread:{id:params.threadId,status:{type:'idle'}}}:{data:[]}}));
  }));
  await new Promise<void>(resolve=>server.listen(join(process.cwd(),'.test-data','e2e','codex.sock'),resolve));
  try {
  await page.route('**/api/sessions/prepare',route=>route.fulfill({json:{ready:true,count:1}}));
  const { user } = await auth.json();
  await page.route('**/api/sessions', async route => {
    if (route.request().method() !== 'POST') return route.fallback();
    const data = route.request().postDataJSON();
    expect(data).toMatchObject({ project_id: project.id, project_path: path, tab_name: '首次对话' });
    const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
    const db = new Database(join(process.cwd(), '.test-data', 'e2e', 'agentmanager.db'));
    try {
      db.prepare(`INSERT INTO sessions (id,project_id,task,status,mode,cli_type,created_by_user_id,created_at,updated_at,codex_session_id,agent_session_host)
        VALUES (?,?,'','running','session','codex',?,datetime('now'),datetime('now'),'019ff001-1234-7234-8234-123456789fc1','managed')`)
        .run('phone-first-agent', project.id, user.id);
      await page.request.put('/api/user-state/project%3A' + project.id, { data: { value: {
        terminalLabels: { 'phone-first-agent': data.tab_name },
      } } });
      const session = db.prepare("SELECT * FROM sessions WHERE id='phone-first-agent'").get();
      await route.fulfill({ json: { ok: true, session } });
    } finally { db.close(); }
  });
  await page.reload();
  await firstAgent.tap();
  const agentDialog = page.getByRole('dialog', { name: '新建 agent · 手机项目' });
  await agentDialog.getByLabel('类型').selectOption('codex');
  await agentDialog.getByLabel('agent 名称').fill('首次对话');
  await agentDialog.getByRole('button', { name: '新建 agent', exact: true }).tap();
  await expect(page.getByRole('button', { name: '项目导航', exact: true })).toContainText('手机项目');
  await expect(page.getByRole('button', { name: '切换 agent', exact: true })).toContainText('首次对话');
  const notice = page.getByRole('button', { name: /^渠道通知 · / });
  await expect(notice).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await notice.tap();
  const settings = page.getByRole('dialog', { name: /^渠道通知/ });
  await expect(settings.getByRole('region', { name: '聊天收发' })).toBeVisible();
  await settings.getByText('取消', { exact: true }).tap();
  await page.reload();
  await expect(group.locator('span')).toHaveText('1');
  expect(await layout()).toEqual(emptyLayout);
  const secondPath = join(path, 'sample');
  mkdirSync(secondPath, { recursive: true });
  await add.tap();
  await name.fill('测试');
  await location.fill(secondPath);
  await create.tap();
  const second = page.getByRole('button', { name: '测试', exact: true });
  await expect(second).toHaveText('测试0');
  await page.screenshot({ path: info.outputPath('project-rows.png') });
  await page.setViewportSize({ width: 320, height: 700 });
  await swipe(-95, second);
  const removeEmpty = page.getByRole('button', { name: '删除项目 测试' });
  await expect(removeEmpty).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: info.outputPath('project-swipe.png') });
  await removeEmpty.tap();
  await page.getByRole('button', { name: '确认删除' }).tap();
  await expect(second).toHaveCount(0);
  await expect(group).toHaveText('手机项目1');
  expect(deletes).toHaveLength(1);
  deletes.length = 0;
  await page.setViewportSize({ width: 390, height: 844 });
  await group.tap();
  await expect(page.getByRole('button', { name: '手机项目 · 首次对话' })).toBeVisible();
  await expect(firstAgent).toHaveCount(1);
  await swipe(-95);
  await expect(remove).toBeInViewport({ ratio: 1 });
  await expect(group).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('button', { name: '手机项目 · 首次对话' })).toBeVisible();
  await remove.tap();
  const confirm = page.getByRole('dialog', { name: '删除项目' });
  await expect(confirm).toContainText('手机项目');
  await expect(firstAgent).toBeInViewport({ ratio: 1 });
  await expect.poll(async () => (await firstAgent.boundingBox())!.x).toBe(emptyLayout[4].x);
  await page.screenshot({ path: info.outputPath('project-confirm.png') });
  await confirm.getByRole('button', { name: '取消' }).tap();
  expect(deletes).toEqual([]);
  const agent = page.getByRole('button', { name: '手机项目 · 首次对话' });
  await swipe(-95, agent);
  const deleteAgent = page.getByRole('button', { name: '删除 首次对话' });
  await expect(deleteAgent).toBeInViewport({ ratio: 1 });
  await expect(remove).toBeHidden();
  await deleteAgent.tap();
  await expect(agent).toHaveCount(0);
  await expect(group.locator('span')).toHaveText('0');
  await page.reload();
  await expect(group.locator('span')).toHaveText('0');
  await expect(second).toHaveCount(0);
  await page.screenshot({ path: info.outputPath('after-last-agent.png') });
  await firstAgent.tap();
  await expect(agentDialog).toBeVisible();
  await agentDialog.getByRole('button', { name: '关闭新建 agent · 手机项目' }).tap();
  const endpoint = '/api/projects/' + project.id;
  await page.route(endpoint, route => route.fulfill({ status: 403, json: { error: '无权删除项目' } }), { times: 1 });
  for (const failed of [true, false]) {
    await swipe(-95);
    await expect(remove).toBeInViewport({ ratio: 1 });
    await remove.tap();
    await confirm.getByRole('button', { name: '确认删除' }).tap();
    if (failed) {
      await expect(page.getByRole('alert')).toContainText('无权删除项目');
      await expect(group).toBeVisible();
    }
  }
  await expect(group).toHaveCount(0);
  expect(deletes).toEqual(['/api/sessions/phone-first-agent/record', endpoint, endpoint]);
  expect(existsSync(path)).toBe(true);
  await page.reload();
  await expect(add).toBeVisible();
  await expect(group).toHaveCount(0);
  } finally {
    for (const socket of wss.clients) socket.terminate();
    await new Promise<void>(resolve=>wss.close(()=>resolve()));
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});

test('phone directory toolbar keeps short paths inline and scrolls in whole rows', async ({ page }, info) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(auth.ok()).toBeTruthy();
  await page.request.put('/api/settings', { data: { settings: { app_theme: 'light', statusline_prompted: 'true' } } });
  const path = '/home/demo';
  const names = ['analysis', 'data', 'docs', 'models', 'projects', 'reports', 'scripts', 'tools', 'workspace'];
  await page.route('**/api/browse', route => route.fulfill({ json: {
    path, folderName: 'demo', parent: '/home',
    dirs: names.map(name => ({ name, path: path + '/' + name, hasChildren: true })),
  } }));
  await page.setViewportSize({ width: 393, height: 852 });
  await page.goto('/');
  await page.getByRole('button', { name: '添加项目', exact: true }).tap();
  const dialog = page.getByRole('dialog', { name: '添加项目' });
  await dialog.getByRole('button', { name: '浏览目录' }).tap();
  const current = dialog.getByTitle(path);
  const up = dialog.getByRole('button', { name: '返回上级目录' });
  const select = dialog.getByRole('button', { name: '选择此目录' });
  const first = dialog.getByRole('button', { name: names[0], exact: true });
  await expect(first).toBeVisible();
  for (const width of [393, 320]) {
    await page.setViewportSize({ width, height: 852 });
    await page.screenshot({ path: info.outputPath('folder-picker-' + width + '.png') });
    const [back, label, action] = await Promise.all([up, current, select].map(async item => (await item.boundingBox())!));
    expect.soft(label.x).toBeGreaterThanOrEqual(back.x + back.width);
    expect.soft(label.x + label.width).toBeLessThanOrEqual(action.x);
    expect.soft(Math.abs(label.y + label.height / 2 - action.y - action.height / 2)).toBeLessThan(2);
    expect.soft(back.height).toBeGreaterThanOrEqual(44);
    expect.soft(action.height).toBeGreaterThanOrEqual(44);
    const list = await first.evaluate(row => ({
      visible: row.parentElement!.clientHeight,
      total: row.parentElement!.scrollHeight,
      height: row.getBoundingClientRect().height,
    }));
    expect.soft(list.visible).toBeLessThan(list.total);
    expect.soft(list.visible % list.height).toBe(0);
  }
  const last = dialog.getByRole('button', { name: names.at(-1), exact: true });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
  await select.tap();
  await expect(dialog.getByLabel('项目路径')).toHaveValue(path);
});

test('standalone phone keeps the bottom tabs at the safe area when the viewport excludes the status bar', async ({ page }, info) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(auth.ok()).toBeTruthy();
  await page.setViewportSize({ width: 393, height: 852 });
  const device = await page.context().newCDPSession(page);
  try {
    await device.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34 } });
    await page.addInitScript(() => Object.defineProperty(navigator, 'standalone', { configurable: true, value: true }));
    await page.goto('/');
    const tabs = page.getByRole('navigation', { name: '手机主导航' });
    const filter = page.getByRole('searchbox', { name: '筛选消息或项目' });
    await expect(tabs).toBeVisible();
    const tabTop = async () => (await tabs.boundingBox())!.y;
    const setViewport = (height: number, offsetTop = 0) => page.evaluate(({ height, offsetTop }) => {
      const viewport = window.visualViewport!;
      Object.defineProperties(viewport, {
        height: { configurable: true, value: height },
        offsetTop: { configurable: true, value: offsetTop },
      });
      viewport.dispatchEvent(new Event('resize'));
    }, { height, offsetTop });

    // The 61px tab bar sits immediately above the 34px home indicator inset.
    expect(await tabTop()).toBe(852 - 34 - 61);
    const searchTop = (await filter.boundingBox())!.y;
    // Exercise the fullscreen display mode used by iOS Home Screen launches.
    await page.evaluate(() => document.documentElement.requestFullscreen());
    const visibleHeight = 852 - 59;
    async function checkTabs() {
      for (const name of ['Agent', 'Super Agent', '活跃', '我的']) {
        const button = tabs.getByRole('button', { name, exact: true });
        await expect(button).toHaveText(name);
        const box = (await button.boundingBox())!;
        expect(box.y + box.height).toBeLessThanOrEqual(visibleHeight);
      }
    }
    await setViewport(852 - 59);
    await page.screenshot({ path: info.outputPath('standalone-home.png') });
    await checkTabs();
    expect(await tabTop()).toBe(visibleHeight - 61);
    // The page must request the full height even while its fixed controls
    // are still confined to the initial, shorter visual viewport.
    await expect(page.locator('body')).toHaveCSS('height', '852px', { timeout: 1500 });
    await expect(page.locator('html')).toHaveCSS('height', '852px');
    await tabs.getByRole('button', { name: 'Super Agent' }).tap();
    await setViewport(852);
    expect(await tabTop()).toBe(757);
    await expect(tabs.getByRole('button', { name: 'Super Agent' })).toHaveAttribute('aria-current', 'page');
    await setViewport(visibleHeight);
    await tabs.getByRole('button', { name: '我的' }).tap();
    await expect(page.getByRole('button', { name: '刷新应用' })).toBeVisible();
    await checkTabs();
    await tabs.getByRole('button', { name: 'Agent', exact: true }).tap();
    expect((await filter.boundingBox())!.y).toBe(searchTop);

    const results = page.getByRole('list', { name: '我的项目' });
    const listBottom = () => results.evaluate(el => el.getBoundingClientRect().bottom);
    const restingTop = await tabTop();
    await filter.tap();
    expect(await listBottom()).toBe(restingTop); // Focus alone may mean a hardware keyboard.
    await setViewport(770);
    expect(await tabTop()).toBe(restingTop);
    expect(await listBottom()).toBe(restingTop);
    await setViewport(420);
    expect(await tabTop()).toBe(restingTop);
    await expect(tabs).not.toBeInViewport();
    expect(await listBottom()).toBe(420);
    await filter.fill('项目');
    await setViewport(390, 65);
    expect(await tabTop()).toBe(restingTop);
    expect(await listBottom()).toBe(65 + 390);
    await filter.blur();
    expect(await tabTop()).toBe(restingTop);
    await setViewport(770);
    expect(await tabTop()).toBe(restingTop);
    await setViewport(visibleHeight);
    await expect(filter).toHaveValue('项目');
    expect(await tabTop()).toBe(restingTop);
    expect(await listBottom()).toBe(restingTop);
    await checkTabs();
    await tabs.getByRole('button', { name: 'Super Agent' }).tap();
    await setViewport(852);
    await filter.tap();
    await setViewport(420);
    expect(await tabTop()).toBe(757);
    await expect(tabs).not.toBeInViewport();
    await setViewport(852);
    await expect(filter).toBeFocused();
    await expect(tabs).toBeInViewport({ ratio: 1 });
    await tabs.getByRole('button', { name: 'Agent', exact: true }).tap();
    await page.evaluate(() => document.exitFullscreen());
    await page.evaluate(() => Reflect.deleteProperty(navigator, 'standalone'));
    await setViewport(852 - 59);
    expect(await tabTop()).toBe(852 - 59 - 34 - 61);
  } finally {
    await device.detach();
  }
});

test('iPhone installation with a system status bar keeps Super Agent tabs aligned with full screen', async ({ page }) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(auth.ok()).toBeTruthy();
  // Here iOS owns the top 59 points. The page starts below them.
  await page.setViewportSize({ width: 393, height: 793 });
  const device = await page.context().newCDPSession(page);
  try {
    await device.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 0, bottom: 34 } });
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'standalone', { value: true });
      Object.defineProperty(screen, 'height', { value: 852 });
    });
    await page.goto('/iphone.html');
    await expect(page.locator('meta[name="apple-mobile-web-app-status-bar-style"]')).toHaveCount(0);
    const manifest = await page.locator('link[rel="manifest"]').getAttribute('href');
    expect(await (await page.request.get(manifest!)).json()).toMatchObject({
      display: 'standalone', start_url: '/iphone.html',
    });
    const nav = page.getByRole('navigation', { name: '手机主导航' });
    await nav.getByRole('button', { name: 'Super Agent' }).tap();
    expect((await nav.boundingBox())!.y + 59).toBe(757);
    await expect(page.getByRole('searchbox')).toBeInViewport({ ratio: 1 });
    await page.reload();
    await expect(nav).toBeVisible();
    expect((await nav.boundingBox())!.y + 59).toBe(757);
  } finally {
    await device.detach();
  }
});

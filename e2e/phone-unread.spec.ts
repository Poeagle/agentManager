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

test('a cold Super Agent list resolves each visible runtime without opening a chat', async ({page},info) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBeTruthy();
  const states = ['running','idle','waiting_for_input','failed','unknown'];
  const sessions = states.map((state,index)=>({
    id:'phone-'+state,mode:'session',status:'running',cli_type:index%2?'claude':'codex',
    native_session_id:'native-'+index,project_id:null,
  }));
  const requests:string[]=[];
  await page.route('**/api/platform-ai/channel-tabs',route=>route.fulfill({json:{tabs:[
    {id:'mobile-bot',name:'协作助手',enabled:true,channel_id:null,conversations:sessions.map((session,i)=>({
      id:'chat-'+i,title:['值班助手','日报汇总','上线确认','构建检查','备用会话'][i],session_id:session.id,kind:'web',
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
  for (const title of ['运行中','已完成','等待回答','执行失败']) {
    await expect(list.getByText(title,{exact:true})).toBeVisible({timeout:3500});
  }
  await expect(list.getByText('执行状态未知')).toHaveCount(0);
  expect(requests.sort()).toEqual(sessions.map(s=>s.id).sort());
  await page.screenshot({path:info.outputPath('phone-status.png')});
});

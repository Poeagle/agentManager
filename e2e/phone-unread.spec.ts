import { test, expect } from '@playwright/test';

test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });
test('phone unread opens the individual messages beyond the first page, even without a recent row', async ({
  page,
}, info) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(auth.ok()).toBeTruthy();
  await page.request.put('/api/settings', {
    data: { settings: { app_theme: 'light', statusline_prompted: 'true' } },
  });
  const read: number[] = [];
  const notes = [3, 2, 1].map((id) => ({
    id,
    session_id: 'older-session',
    native_id: 'old',
    source_id: 'result:' + id,
    message_id: 'msg-' + id,
    kind: 'result',
    state: 'info',
    title: '交付完成',
    body: '第' + id + '项检查已完成',
    read_at: null,
    created_at: new Date().toISOString(),
    project_id: null,
    project_name: '迭代计划',
    display_name: '测试',
    muted: false,
    current_binding: true,
  }));
  await page.route('**/api/notifications/read', async (route) => {
    read.push(...route.request().postDataJSON().ids);
    await route.fulfill({ json: { ok: true } });
  });
  await page.route(/\/api\/notifications(\?.*)?$/, async (route) => {
    const query = new URL(route.request().url()).searchParams;
    const unread = notes.filter((note) => !read.includes(note.id));
    const filtered =
      query.get('filter') === 'unread'
        ? unread.filter((note) => note.id < Number(query.get('before') || 4))
        : [];
    await route.fulfill({
      json: {
        unread: unread.length,
        notifications: filtered.slice(0, 2),
        has_more: !query.has('filter') || filtered.length > 2,
        unread_by_session: { 'older-session': unread.length },
        unread_by_project: {},
        pending: 0,
        preferences: { muted_project_ids: [] },
      },
    });
  });
  await page.goto('/');
  const messages = page
    .getByRole('navigation', { name: '手机主导航' })
    .getByRole('button', { name: 'Agent', exact: true });
  await expect(messages).toContainText('3', { timeout: 6500 });
  await messages.tap();
  const list = page.getByRole('list', { name: '未读消息' });
  await expect(list.getByText('第3项检查已完成')).toBeVisible();
  await list.getByRole('button', { name: '加载更早未读' }).tap();
  await expect(list.getByText('第1项检查已完成')).toBeVisible();
  expect(read).toEqual([]);
  await page.screenshot({ path: info.outputPath('unread.png') });
  await list.getByRole('button', { name: '标为已读' }).first().tap();
  await expect(messages).toContainText('2');
  await expect(list.getByText('第3项检查已完成')).toHaveCount(0);
  expect(read).toEqual([3]);
  await page.getByRole('button', { name: '全部消息' }).tap();
  await expect(page.getByRole('list', { name: '我的项目' })).toBeVisible();
});

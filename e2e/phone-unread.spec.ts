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
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
    await expect(tabs.locator('b')).toHaveCount(0, { timeout: 1000 });
    await expect(page.getByRole('button', { name: /未读|全部消息/ })).toHaveCount(0);
    await expect(page.getByRole('list', { name: '未读消息' })).toHaveCount(0);
  }
});

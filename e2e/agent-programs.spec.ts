import { expect, test } from '@playwright/test';

test('settings lists registered programs, keeps releases aligned and confirms installation after refresh', async ({ page }, info) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBe(true);
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true', app_theme: 'light' } } });
  const { agents } = await (await page.request.get('/api/agent/capabilities?view=agents')).json();
  let installed = false;
  await page.route('**/api/settings/agent-programs', route => route.fulfill({ json: {
    programs: agents.map((agent: {id: string}) => {
      const missing = agent.id === 'pi' && !installed;
      return { agent, status: missing ? 'missing' : 'installed', version: missing ? null : '0.4.0-rc.1',
        latestVersion: '0.4.0-rc.2', publishedAt: '2026-12-29T11:51:58.925Z' };
    }),
  } }));
  await page.route('**/api/settings/agent-programs/pi/install', route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({});
    installed = true;
    return route.fulfill({ json: { status: 'installed', version: '0.4.0-rc.1' } });
  });
  await page.goto('/');
  await page.getByTitle('My account', { exact: true }).click();
  const platform = page.getByRole('dialog', { name: '平台管理', exact: true });
  await platform.getByRole('button', { name: '平台设置', exact: true }).click();
  await platform.getByRole('button', { name: 'Agent 程序', exact: true }).click();
  const table = platform.getByRole('table', { name: 'Agent 程序版本' });
  await expect(table.getByRole('row')).toHaveCount(agents.length + 1);
  const pi = table.getByRole('row').filter({ has: page.getByRole('rowheader', { name: 'Pi', exact: true }) });
  await expect(pi).toContainText('未安装');
  await expect(pi).toContainText('2026-12-29 19:51');
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(pi.getByRole('button', { name: '安装 Pi' })).toBeInViewport();
    expect(await table.evaluate(el => el.scrollWidth <= el.parentElement!.clientWidth + 1)).toBe(true);
    await platform.screenshot({ path: info.outputPath(`programs-${width}.png`) });
  }
  await pi.getByRole('button', { name: '安装 Pi' }).press('Enter');
  await expect(pi).toContainText('已安装');
  await platform.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(table).toHaveAttribute('aria-busy', 'false');
  await expect(pi).toContainText('0.4.0-rc.1');
  await expect(table.getByRole('button')).toHaveCount(0);
});

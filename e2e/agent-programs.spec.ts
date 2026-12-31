import { expect, test } from '@playwright/test';

test('settings lists registered programs, checks usage and refreshes after installing, updating and confirming removal', async ({ page }, info) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBe(true);
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true', app_theme: 'light' } } });
  const { agents } = await (await page.request.get('/api/agent/capabilities?view=agents')).json();
  let version: string | null = null;
  await page.route('**/api/settings/agent-programs', route => route.fulfill({ json: {
    programs: agents.map((agent: {id: string}) => {
      const current = agent.id === 'pi' ? version : '0.4.0-rc.1';
      return { agent, status: current ? 'installed' : 'missing', version: current,
        scope: current ? 'managed' : null, inUse: agent.id === 'codex', canUpdate: current === '0.4.0-rc.1',
        latestVersion: '0.4.0-rc.2', publishedAt: '2026-12-29T11:51:58.925Z' };
    }),
  } }));
  const requests: string[] = [];
  await page.route('**/api/settings/agent-programs/pi/*', route => {
    const action = route.request().url().split('/').pop()!;
    requests.push(action);
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual(action === 'install' ? {} : { scope: 'managed' });
    version = action === 'install' ? '0.4.0-rc.1' : action === 'update' ? '0.4.0-rc.2' : null;
    return route.fulfill({ json: { status: version ? 'installed' : 'missing', version } });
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
  for (const width of [1280, 320, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(pi.getByRole('button', { name: '安装 Pi' })).toBeInViewport();
    const name = table.getByRole('rowheader', { name: 'openCode', exact: true });
    expect(await name.locator('span').first().evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el.lastChild!);
      return range.getClientRects().length;
    })).toBe(1);
    expect(await table.evaluate(el => el.scrollWidth <= el.parentElement!.clientWidth + 1)).toBe(true);
    await platform.screenshot({ path: info.outputPath(`programs-${width}.png`) });
  }
  await pi.getByRole('button', { name: '安装 Pi' }).press('Enter');
  await expect(pi).toContainText('已安装');
  await platform.getByRole('button', { name: '刷新', exact: true }).click();
  await expect(table).toHaveAttribute('aria-busy', 'false');
  await expect(pi).toContainText('0.4.0-rc.1');
  await expect(table.getByRole('columnheader', { name: '操作' })).toHaveCount(1);
  await expect(table.getByRole('button', { name: '卸载 Codex' })).toBeDisabled();
  const update = pi.getByRole('button', { name: '更新 Pi' });
  const remove = pi.getByRole('button', { name: '卸载 Pi' });
  await expect(update).toBeInViewport();
  await expect(remove).toBeInViewport();
  await update.click();
  await expect(update).toHaveCount(0);
  await expect(pi).not.toContainText('0.4.0-rc.1');
  page.once('dialog', dialog => dialog.dismiss());
  await remove.click();
  expect(requests).toEqual(['install', 'update']);
  page.once('dialog', dialog => dialog.accept());
  await remove.click();
  await expect(pi.getByRole('button', { name: '安装 Pi' })).toBeEnabled();
  expect(requests).toEqual(['install', 'update', 'uninstall']);
});

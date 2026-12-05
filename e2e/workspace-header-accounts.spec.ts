import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

test('pins account and machine resources while provider cards load after a refresh', async ({ page }) => {
  await page.setViewportSize({ width: 900, height: 900 });
  const status = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBeTruthy();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  const path = join(process.cwd(), '.test-data', 'e2e', 'header-accounts');
  mkdirSync(path, { recursive: true });
  const created = await page.request.post('/api/projects', { data: { name: 'Header accounts', path } });
  expect(created.ok()).toBeTruthy();
  const { project } = await created.json();
  await page.request.put('/api/user-state/app', {
    data: { value: { projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}` } },
  });

  const names = ['xindu', 'ds', 'luna', 'Codex account in a separate workspace', '超长账号名'.repeat(18)];
  let releaseAccounts!: () => void;
  const pendingAccounts = new Promise<void>(resolve => { releaseAccounts = resolve; });
  let holdAccounts = false;
  await page.route('**/api/codex/environments', async route => {
    if (holdAccounts) await pendingAccounts;
    await route.fulfill({ json: { environments: names.map((name, index) => ({
      id: `provider:${index}`, name, kind: 'provider', enabled: true, auth_mode: 'api', allowed_user_ids: null,
    })).concat({ id: 'account:fixture', name: '测试订阅账号', kind: 'account', enabled: true, auth_mode: 'account', allowed_user_ids: null }) } });
  });
  await page.route('**/api/codex/environments/*/balance', route => route.fulfill({
    json: { auth_mode: 'api', status: 'available', amount: 63.17, currency: 'USD' },
  }));
  await page.route('**/api/codex/environments/*/quota', route => route.fulfill({
    json: { quota: { remainingPercent: 75, usedPercent: 25, checkedAt: '2026-01-01T00:00:00.000Z' } },
  }));
  await page.route('**/api/agent-management/claude', route => route.fulfill({
    json: { state: { authentication: { status: 'authenticated', method: 'oauth_token' } } },
  }));

  const header = page.locator('.workspace-header');
  const account = header.getByTitle('My account');
  const providers = header.getByRole('region', { name: 'Agent Provider 状态' });
  const resources = header.getByLabel('部署服务器资源');
  const balances = providers.getByRole('button', { name: /API 余额详情$/ });
  await page.goto('/');
  await expect(balances).toHaveCount(names.length);
  holdAccounts = true;
  let initialAccountRight: number;
  try {
    await page.reload();
    await expect(account).toBeInViewport({ ratio: 1 });
    await expect(resources).toBeInViewport({ ratio: 1 });
    await expect(balances).toHaveCount(0);
    initialAccountRight = await account.evaluate(button => button.getBoundingClientRect().right);
  } finally {
    releaseAccounts();
  }
  await expect(balances).toHaveCount(names.length);
  await expect(balances.first()).toContainText('63.17');
  expect(await account.evaluate(button => button.getBoundingClientRect().right)).toBe(initialAccountRight);
  await expect(providers.getByTitle('Claude Code 原生账号已登录，周额度暂无可用记录')).toBeAttached();
  await expect(providers.getByLabel('codex · 测试订阅账号 周额度剩余 75%')).toBeAttached();

  for (const width of [900, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const control of [account, resources]) {
      await expect(control).toBeInViewport({ ratio: 1 });
    }
    await expect(header).toHaveCSS('height', '32px');
    const rail = (await providers.boundingBox())!;
    const metrics = (await resources.boundingBox())!;
    expect(rail.width).toBeGreaterThan(0);
    expect(rail.x + rail.width).toBeLessThan(metrics.x);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }

  await balances.last().focus();
  await expect.poll(() => providers.evaluate(rail => rail.scrollLeft)).toBeGreaterThan(0);
  await expect(balances.last()).toBeInViewport();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog', { name: `${names.at(-1)} API 详情` })).toBeVisible();
});

test('redeems one Codex reset and refreshes the account dialog and header quota', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 850 });
  const status = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBeTruthy();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  const path = join(process.cwd(), '.test-data', 'e2e', 'header-codex-reset');
  mkdirSync(path, { recursive: true });
  const created = await page.request.post('/api/projects', { data: { name: 'Codex reset fixture', path } });
  expect(created.ok()).toBeTruthy();
  const { project } = await created.json();
  await page.request.put('/api/user-state/app', {
    data: { value: { projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}` } },
  });

  const email = 'reset-fixture@example.invalid';
  let redemptions = 0;
  const accountStatus = () => ({
    account: { email, plan: 'pro' },
    windows: [{ usedPercent: redemptions ? 0 : 100, windowDurationMins: 10080, resetsAt: redemptions ? 1900000000 : 1899000000 }],
    resets: { availableCount: 2 - redemptions, credits: null },
  });
  await page.route('**/api/codex/environments', route => route.fulfill({ json: {
    environments: [{ id: 'account:fixture-reset', name: 'Reset fixture', kind: 'account', enabled: true, auth_mode: 'account' }],
  } }));
  await page.route('**/api/codex/environments/*/insights', route => route.fulfill({ json: { usage: { rows: [], timezone: 'UTC' } } }));
  await page.route('**/api/codex/environments/*/quota', route => route.fulfill({ json: {
    quota: { remainingPercent: redemptions ? 100 : 0, checkedAt: '2026-01-01T00:00:00.000Z' },
  } }));
  await page.route('**/api/codex/environments/*/reset-credits', route => route.fulfill({ json: accountStatus() }));
  await page.route('**/api/codex/environments/*/reset-credits/redeem', async route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({ expected_email: email, request_id: expect.any(String) });
    redemptions++;
    await route.fulfill({ json: { outcome: 'reset', refreshed: true, status: accountStatus() } });
  });

  await page.goto('/');
  const header = page.locator('.workspace-header');
  await header.getByLabel('codex · Reset fixture 周额度剩余 0%').click();
  const dialog = page.getByRole('dialog', { name: 'Reset fixture 账号详情' });
  await dialog.getByRole('button', { name: '重置卡 (2)' }).click();
  const reset = dialog.getByRole('button', { name: '重置额度' });
  await expect(reset).toBeInViewport();
  page.once('dialog', async confirmation => {
    expect(confirmation.message()).toContain(email);
    await confirmation.accept();
  });
  await reset.click();
  await expect(dialog.getByText('剩余 100%', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: '重置卡 (1)' })).toBeVisible();
  await expect(header.getByLabel('codex · Reset fixture 周额度剩余 100%')).toBeAttached();
  expect(redemptions).toBe(1);
});

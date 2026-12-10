import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

test('keeps a single Codex entry and switches Provider pages on narrow screens', async ({ page }) => {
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
  let listRequests = 0;
  const balanceRequests: string[] = [];
  await page.route('**/api/codex/environments', async route => {
    listRequests++;
    await pendingAccounts;
    await route.fulfill({ json: { environments: names.map((name, index) => ({
      id: `provider:${index}`, name, kind: 'provider', enabled: true, auth_mode: 'api', allowed_user_ids: null,
    })).concat({ id: 'account:fixture', name: '测试订阅账号', kind: 'account', enabled: true, auth_mode: 'account', allowed_user_ids: null }) } });
  });
  await page.route('**/api/codex/environments/*/balance', route => {
    const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').at(-2)!);
    balanceRequests.push(id);
    return route.fulfill({json: {auth_mode: 'api', status: 'available',
      amount: id === 'provider:0' ? 63.17 : 24.68, currency: 'USD'}});
  });
  await page.route('**/api/codex/environments/*/insights', route => route.fulfill({
    json: {usage: {rows: [], timezone: 'UTC'}},
  }));
  await page.route('**/api/codex/environments/*/reset-credits', route => route.fulfill({
    json: {account: {email: null, plan: null}, resets: null},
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
  const codex = providers.getByRole('button', { name: 'Codex', exact: true });
  const claude = providers.getByRole('button', { name: 'Claude', exact: true });
  await page.goto('/');
  await expect(codex).toHaveCount(1);
  await expect(claude).toBeVisible();
  await claude.click();
  await expect(page.getByRole('dialog', { name: 'Claude' })).toContainText('Claude Code 原生账号已登录');
  await page.keyboard.press('Escape');
  await expect(claude).toBeFocused();
  expect(listRequests).toBe(0);

  const initialAccountRight = await account.evaluate(button => button.getBoundingClientRect().right);
  const initialRailWidth = (await providers.boundingBox())!.width;
  await codex.click();
  const dialog = page.getByRole('dialog', { name: 'Codex' });
  try {
    await expect(dialog).toContainText('正在读取 Provider');
    await expect.poll(() => listRequests).toBe(1);
  } finally {
    releaseAccounts();
  }
  await expect(dialog.getByRole('tab')).toHaveCount(names.length + 1);
  await expect(dialog.getByRole('tabpanel', { name: names[0], exact: true })).toContainText('63.17');
  expect(balanceRequests).toEqual(['provider:0']);
  expect(await account.evaluate(button => button.getBoundingClientRect().right)).toBe(initialAccountRight);
  expect((await providers.boundingBox())!.width).toBe(initialRailWidth);
  await expect(codex).toHaveCount(1);

  for (const width of [900, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    for (const control of [account, resources]) {
      await expect(control).toBeInViewport({ ratio: 1 });
    }
    await expect(header).toHaveCSS('height', '32px');
    await expect(dialog).toBeInViewport({ratio: 1});
    const rail = (await providers.boundingBox())!;
    const metrics = (await resources.boundingBox())!;
    expect(rail.width).toBeGreaterThan(0);
    expect(rail.x + rail.width).toBeLessThan(metrics.x);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }

  const first = dialog.getByRole('tab', {name: names[0], exact: true});
  await first.focus();
  await page.keyboard.press('End');
  const subscription = dialog.getByRole('tab', {name: '测试订阅账号'});
  await expect(subscription).toBeFocused();
  await expect(dialog.getByRole('tabpanel', {name: '测试订阅账号'}).getByLabel('测试订阅账号 周额度剩余 75%')).toBeVisible();
  await page.keyboard.press('ArrowLeft');
  const longProvider = dialog.getByRole('tab', {name: names.at(-1), exact: true});
  await expect(longProvider).toBeFocused();
  await expect(longProvider).toBeInViewport();
  await expect(dialog.getByRole('tabpanel', {name: names.at(-1), exact: true})).toContainText('24.68');
  await expect(page.getByRole('dialog')).toHaveCount(1);
  expect(balanceRequests).toEqual(['provider:0', 'provider:4']);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(codex).toBeFocused();
});

test('redeems one Codex reset and refreshes quota in the Provider page', async ({ page }) => {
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
    quota: { remainingPercent: redemptions ? 100 : 0, usedPercent: redemptions ? 0 : 100, checkedAt: '2026-01-01T00:00:00.000Z' },
  } }));
  await page.route('**/api/codex/environments/*/reset-credits', route => route.fulfill({ json: accountStatus() }));
  await page.route('**/api/codex/environments/*/reset-credits/redeem', async route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({ expected_email: email, request_id: expect.any(String) });
    redemptions++;
    await route.fulfill({ json: { outcome: 'reset', refreshed: true, status: accountStatus() } });
  });

  await page.goto('/');
  await page.locator('.workspace-header').getByRole('button', {name: 'Codex', exact: true}).click();
  const dialog = page.getByRole('dialog', {name: 'Codex'});
  await expect(dialog.getByRole('tabpanel', {name: 'Reset fixture'}).getByLabel('Reset fixture 周额度剩余 0%')).toBeVisible();
  await dialog.getByRole('button', { name: '重置卡 (2)' }).click();
  const reset = dialog.getByRole('button', { name: '重置额度' });
  await expect(reset).toBeInViewport();
  page.once('dialog', async confirmation => {
    expect(confirmation.message()).toContain(email);
    await confirmation.accept();
  });
  await reset.click();
  await expect(dialog.getByRole('region', {name: '账号额度与用量'}).getByText('剩余 100.00%', {exact: true})).toBeVisible();
  await expect(dialog.getByRole('button', { name: '重置卡 (1)' })).toBeVisible();
  await expect(dialog.getByLabel('Reset fixture 周额度剩余 100%')).toBeVisible();
  expect(redemptions).toBe(1);
});

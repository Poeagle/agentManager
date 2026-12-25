import { expect, test, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

async function expectLoadFailure(page: Page, label: string, module: string) {
  await expect(page).toHaveTitle('Agents');
  await expect(page.getByRole('heading', { name: 'Agents · 页面加载失败', exact: true })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText(`暂时无法加载${label}，请刷新页面重试。`);
  await expect(page.getByRole('button', { name: '重试', exact: true })).toHaveCount(0);
  const detail = page.locator('details pre').filter({ hasText: module });
  await expect(detail).toHaveCount(1);
  await expect(detail).toBeHidden();
  expect(await page.locator('body').innerText()).not.toContain(module);
  await page.getByText('查看技术详情').click();
  await expect(detail).toBeVisible();
  await expect(page.getByRole('button', { name: '刷新重试' })).toBeInViewport();
  expect(await detail.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
}

async function signIn(page: Page) {
  const { needsSetup } = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(auth.ok()).toBe(true);
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true', app_theme: 'light' } } });
}

test('a failed project import identifies the project separately and reloads it on retry', async ({ page }, info) => {
  await signIn(page);
  const path = join(process.cwd(), '.test-data', 'e2e', 'page-errors');
  mkdirSync(path, { recursive: true });
  const created = await page.request.post('/api/projects', { data: { name: 'octoally-app', path } });
  expect(created.ok()).toBe(true);
  const { project } = await created.json();
  const state = { projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}` };
  expect((await page.request.put('/api/user-state/app', { data: { value: state } })).ok()).toBe(true);
  const module = '**/components/ProjectView.tsx*';
  await page.route(module, route => route.abort());
  await page.goto('/');
  await expectLoadFailure(page, '项目「octoally-app」', 'ProjectView.tsx');
  await page.getByText('查看技术详情').click();
  await page.screenshot({ path: info.outputPath('project-error.png') });
  await page.unroute(module);
  await page.getByRole('button', { name: '刷新重试' }).click();
  await expect(page.getByText(/暂无打开的 agent/)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Agents · 页面加载失败' })).toHaveCount(0);
});

test('the app boundary hides a failed account import and recovers on reload', async ({ page }, info) => {
  await signIn(page);
  const module = '**/components/PlatformCenter.tsx*';
  await page.route(module, route => route.abort());
  await page.goto('/');
  const account = page.getByTitle('My account');
  await account.click();
  await expectLoadFailure(page, '当前页面', 'PlatformCenter.tsx');
  await page.getByText('查看技术详情').click();
  await page.screenshot({ path: info.outputPath('app-error.png') });
  await page.unroute(module);
  await page.getByRole('button', { name: '刷新重试' }).click();
  await account.click();
  await expect(page.getByRole('dialog', { name: '平台管理' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Agents · 页面加载失败' })).toHaveCount(0);
});

test('shared page errors fit narrow screens and keep diagnostics collapsed', async ({ page }, info) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.route('**/components/SharedTabPage.tsx*', route => route.abort());
  await page.goto('/share');
  await expectLoadFailure(page, '共享对话', 'SharedTabPage.tsx');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  await page.screenshot({ path: info.outputPath('shared-error.png') });
});

import { expect, test } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

test('the existing Skills toolbar shows built-ins and account downloads across projects', async ({ page }) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(auth.ok()).toBeTruthy();
  const { user } = await auth.json();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.route('**/api/skills/marketplace/search?**', route => route.fulfill({
    json: { query: '', skills: [], providers: [] },
  }));
  const testRoot = join(process.cwd(), '.test-data', 'e2e');
  const fixture = join(testRoot, 'platform-skills', 'personal', user.id, '.claude', 'skills', 'fixture-skill');
  mkdirSync(join(fixture, 'references'), { recursive: true });
  writeFileSync(join(fixture, 'SKILL.md'), '---\nname: Fixture Skill\ndescription: Used by the browser test\n---\n# Fixture entry\n\n[Read the guide](references/guide.md)\n');
  writeFileSync(join(fixture, 'references', 'guide.md'), '# Fixture guide\n');
  const projectTabs = [];
  for (const name of ['Skills Project One', 'Skills Project Two']) {
    const path = join(testRoot, name);
    mkdirSync(path);
    const created = await page.request.post('/api/projects', { data: { name, path } });
    expect(created.ok()).toBeTruthy();
    const { project } = await created.json();
    projectTabs.push({ projectId: project.id, projectName: name });
  }
  await page.request.put('/api/user-state/app', {
    data: { value: { projectTabs, activeTab: `project-${projectTabs[0].projectId}` } },
  });
  await page.goto('/');
  await page.getByTitle('Skills', { exact: true }).click();
  await expect(page.getByRole('heading', { name: '平台内置' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '我的 Skills' })).toBeVisible();
  await expect(page.getByText('（空）', { exact: true })).toHaveCount(0);
  const divider = page.getByRole('separator', { name: '调整 Skills 目录宽度' });
  const before = Number(await divider.getAttribute('aria-valuenow'));
  const bounds = (await divider.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width / 2 + 72, bounds.y + bounds.height / 2, { steps: 5 });
  await page.mouse.up();
  await expect(divider).toHaveAttribute('aria-valuenow', String(before + 72));
  await divider.press('ArrowRight');
  await expect(divider).toHaveAttribute('aria-valuenow', String(before + 88));
  await page.getByRole('button', { name: 'project-workflow-bootstrap', exact: true }).click();
  await expect(page.getByRole('heading', { name: '项目工作流改造' })).toBeVisible();

  await page.getByRole('button', { name: 'Skills Project Two', exact: true }).first().click();
  await page.getByTitle('Skills', { exact: true }).click();
  await expect(divider).toHaveAttribute('aria-valuenow', String(before + 88));
  await page.getByRole('button', { name: 'Fixture Skill', exact: true }).click();
  await page.getByRole('button', { name: 'Read the guide' }).click();
  await expect(page.getByRole('heading', { name: 'Fixture guide' })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('heading', { name: 'Fixture guide' })).toBeVisible();
  expect(await page.locator('html').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);

  await page.getByRole('button', { name: '移除 Skill' }).click();
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Fixture Skill', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'project-workflow-bootstrap', exact: true })).toBeVisible();
});

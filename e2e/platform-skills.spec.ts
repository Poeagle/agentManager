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

  await page.getByRole('button', { name: '共享知识', exact: true }).click();
  const knowledge = page.getByRole('region', { name: '共享知识' });
  await knowledge.getByRole('button', { name: '新建提案' }).click();
  await knowledge.getByLabel('条目 ID').fill('keyboard-review');
  await knowledge.getByLabel('标题', { exact: true }).fill('键盘回归约定');
  await knowledge.getByLabel('用途', { exact: true }).fill('发布前验证标签切换。');
  await knowledge.getByLabel('关键词（逗号分隔）').fill('键盘, 回归');
  await knowledge.getByLabel('Markdown 正文').fill('确认键盘可以切换并恢复焦点。');
  await knowledge.getByLabel('变更原因与验证依据').fill('已完成项目内的键盘组合验证。');
  await knowledge.getByRole('button', { name: '提交审核' }).click();
  await expect(knowledge.getByText('暂无匹配条目')).toBeVisible();
  await knowledge.getByRole('button', { name: '键盘回归约定 · 记忆' }).click();
  await expect(knowledge.getByRole('heading', { name: '审核前' })).toBeVisible();
  await expect(knowledge.getByText('确认键盘可以切换并恢复焦点。')).toBeVisible();
  await knowledge.getByRole('button', { name: '发布提案' }).click();
  await expect(knowledge.getByText('已发布。', { exact: true })).toBeVisible();
  await knowledge.getByRole('button', { name: /键盘回归约定.*v1/ }).click();
  await expect(knowledge.getByRole('heading', { name: '键盘回归约定 · v1' })).toBeVisible();
  await knowledge.getByLabel('知识作用域').selectOption('platform');
  await expect(knowledge.getByText('暂无匹配条目')).toBeVisible();
});

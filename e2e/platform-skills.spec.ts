import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';

const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');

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
  await page.getByRole('button', { name: '折叠 Skills 目录' }).click();
  await expect(page.getByRole('complementary', { name: 'Skills 目录' })).toBeHidden();
  await page.getByRole('button', { name: '展开 Skills 目录' }).click();
  await expect(divider).toHaveAttribute('aria-valuenow', String(before + 88));
  await page.getByRole('button', { name: 'project-workflow-bootstrap', exact: true }).click();
  await expect(page.getByRole('heading', { name: '项目工作流改造' })).toBeVisible();
  await expect(page.getByLabel('文件路径')).toHaveText(/\/project-workflow-bootstrap\/SKILL\.md$/);

  await page.getByRole('button', { name: 'Skills Project Two', exact: true }).first().click();
  await page.getByTitle('Skills', { exact: true }).click();
  await expect(divider).toHaveAttribute('aria-valuenow', String(before + 88));
  await page.getByRole('button', { name: 'Fixture Skill', exact: true }).click();
  await page.getByRole('button', { name: 'Read the guide' }).click();
  await expect(page.getByRole('heading', { name: 'Fixture guide' })).toBeVisible();
  await expect(page.getByLabel('文件路径').filter({ hasText: /\/fixture-skill\/references\/guide\.md$/ })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('heading', { name: 'Fixture guide' })).toBeVisible();
  expect(await page.locator('html').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);

  await page.getByRole('button', { name: '移除 Skill' }).click();
  await page.getByRole('button', { name: '删除', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Fixture Skill', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'project-workflow-bootstrap', exact: true })).toBeVisible();

  await page.getByRole('button', { name: '共享知识', exact: true }).click();
  const knowledge = page.getByRole('region', { name: '共享知识' });
  await knowledge.getByRole('button', { name: '新建记忆' }).click();
  await knowledge.getByLabel('条目 ID').fill('keyboard-review');
  await knowledge.getByLabel('标题', { exact: true }).fill('键盘回归约定');
  await knowledge.getByLabel('用途', { exact: true }).fill('发布前验证标签切换。');
  await knowledge.getByLabel('关键词（逗号分隔）').fill('键盘, 回归');
  await knowledge.getByLabel('Markdown 正文').fill('确认键盘可以切换并恢复焦点。');
  await knowledge.getByLabel('变更原因与验证依据').fill('已完成项目内的键盘组合验证。');
  await knowledge.getByRole('button', { name: '保存', exact: true }).click();
  await expect(knowledge.getByText('已保存并生效。', { exact: true })).toBeVisible();
  await expect(knowledge.getByRole('heading', { name: '键盘回归约定 · v1' })).toBeVisible();
  const knowledgeDetail = knowledge.getByRole('region', { name: '知识详情' });
  const row = knowledge.getByRole('row', { name: /Skills Project Two.*键盘回归约定/ });
  await expect(row.getByRole('cell', { name: '确认键盘可以切换并恢复焦点。' })).toBeVisible();
  await expect(row.getByRole('cell', { name: 'v1', exact: true })).toBeVisible();
  await expect(knowledgeDetail.getByText('确认键盘可以切换并恢复焦点。')).toBeVisible();
  await knowledge.getByRole('button', { name: '放大知识详情' }).click();
  await expect(knowledge.getByRole('table', { name: '共享记忆' })).toBeHidden();
  await knowledge.getByRole('button', { name: '恢复列表与详情' }).click();
  await expect(row.getByRole('button', { name: '删除' })).toBeVisible();
  await knowledge.getByRole('button', { name: '编辑', exact: true }).click();
  await knowledge.getByLabel('Markdown 正文').fill('确认键盘切换并验证焦点顺序。');
  await knowledge.getByLabel('变更原因与验证依据').fill('补充焦点顺序回归。');
  await knowledge.getByRole('button', { name: '保存', exact: true }).click();
  await expect(knowledge.getByRole('heading', { name: '键盘回归约定 · v2' })).toBeVisible();
  const latestPath = knowledge.getByLabel('文件路径');
  await expect(latestPath).toHaveText(/\/MEMORY\.md$/);
  const v2Path = (await latestPath.textContent())!;
  await knowledge.getByLabel('历史版本').selectOption('1');
  await expect(latestPath).toHaveText(/\/MEMORY\.md$/);
  await expect(latestPath).not.toHaveText(v2Path);
  await expect(knowledgeDetail.getByText('确认键盘可以切换并恢复焦点。')).toBeVisible();
  await knowledge.getByLabel('知识作用域').selectOption('platform');
  await expect(knowledge.getByText('暂无匹配条目')).toBeVisible();
});

for (const client of ['claude', 'codex'] as const) {
  test(`${client} tab shows MCP knowledge notices and opens shared Skills and diffs`, ({ page }) => verifyKnowledgeCard(page, client));
}

async function verifyKnowledgeCard(page: Page, client: 'claude' | 'codex') {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(auth.ok()).toBeTruthy();
  const { user } = await auth.json();
  const root = join(process.cwd(), '.test-data', 'e2e');
  const nativeId = randomUUID();
  const tabId = 'knowledge-' + nativeId;
  const path = join(root, tabId);
  const dbPath = join(root, 'agentmanager.db');
  mkdirSync(path);
  const created = await page.request.post('/api/projects', { data: { name: '知识卡片验收', path } });
  expect(created.ok()).toBeTruthy();
  const { project } = await created.json();
  const db = new Database(dbPath);
  try {
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,claude_session_id,created_by_user_id)
      VALUES(?,?,?,'running','session',?,?,?,?)`).run(tabId, project.id, '知识卡片验收', client, nativeId,
        client === 'claude' ? nativeId : null, user.id);
  } finally { db.close(); }
  const fixtureCredential = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', `
    import { initDb, closeDb } from './src/db/index.ts';
    import { agentDocsLaunch } from './src/services/agent-docs.ts';
    import { getSession } from './src/services/session-manager.ts';
    initDb();
    const launch = agentDocsLaunch(getSession(process.argv[1]));
    if (!launch) throw Error('Isolated fixture cannot issue a tab credential');
    process.stdout.write(launch.environment.AGENT_MANAGER_COLLABORATION_SESSION + '\\n');
    closeDb();
  `, tabId], { cwd: join(process.cwd(), 'server'), env: { NODE_ENV: 'test', AGENTMANAGER_DB_PATH: dbPath,
    HOME: join(root, 'home'), PATH: process.env.PATH }, encoding: 'utf8' }).trim().split('\n').at(-1);

  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.request.put('/api/user-state/app', { data: { value: {
    projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}`,
  } } });
  await page.request.put('/api/user-state/' + encodeURIComponent(`project:${project.id}`), { data: { value: {
    terminalInstances: [{ id: tabId, label: '知识卡片' }], activeTerminalId: tabId, explorerInstances: [], hiddenSessionIds: [],
  } } });
  const changePath = `/api/knowledge/tabs/${tabId}/changes`;
  let detailRequests = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith(changePath + '/')) detailRequests++;
  });
  const queried = page.waitForResponse(response => new URL(response.url()).pathname === changePath);
  await page.goto('/');
  expect(await (await queried).json()).toEqual({ changes: [] });
  const cards = page.getByRole('region', { name: '知识更新' });
  await expect(cards).toHaveCount(0);
  if (client === 'codex') {
    // The live event can arrive while the list endpoint is briefly unavailable.
    let interrupted = false;
    await page.route(`**${changePath}`, async route => {
      if (interrupted) return route.continue();
      const actual = await route.fetch();
      if (!interrupted && (await actual.json()).changes.some((change: { id: string }) => change.id === 'focus-workflow')) {
        interrupted = true;
        await route.fulfill({ status: 503, json: { error: 'Temporary unavailability' } });
      } else await route.fulfill({ response: actual });
    });
  }

  const write = async (kind: 'skill' | 'memory', item_id: string, title: string, content: string, base_revision = 0, keywords: string[] = []) => {
    const response = await page.request.post('/api/agent-docs/mcp', {
      headers: { authorization: `Bearer ${fixtureCredential}`, accept: 'application/json, text/event-stream' },
      data: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: kind, arguments: {
        action: base_revision > 0 ? 'update' : kind === 'skill' ? 'create' : 'add',
        scope: 'project', request_id: randomUUID(), item_id, title, content, base_revision,
        description: 'Browser fixture', reason: '已验证设置。', keywords,
      } },
      },
    });
    expect(response.ok()).toBeTruthy();
    expect((await response.json()).result).toMatchObject({ structuredContent: { item: { id: item_id, revision: base_revision + 1 } } });
  };
  await write('skill', 'focus-workflow', '焦点回归流程', '使用键盘逐个验证操作控件。');
  const createdSkill = cards.getByRole('button', { name: '已创建 Skill · 焦点回归流程', exact: true });
  await expect(createdSkill).toBeVisible();
  const initialBody = ['记录原约定 390 px。', '保留操作列。', '旧视口。', '保留焦点检查。'].join('\n');
  const currentBody = ['更新窄屏集合 360 px 和 390 px。', '保留操作列。', '保留焦点检查。', '增加横向滚动检查。'].join('\n');
  await write('memory', 'viewport', '项目视口约定', initialBody);
  await write('memory', 'viewport', '项目视口约定', currentBody, 1, ['旧关键词', '视口']);
  const updated = cards.getByRole('button', { name: '已更新记忆 · 项目视口约定', exact: true }).last();
  await expect(updated).toBeVisible();
  expect(detailRequests).toBe(0);
  await updated.click();
  const detail = page.getByRole('dialog', { name: '项目视口约定' });
  await expect(detail.getByText(currentBody)).toBeVisible();
  await expect(detail.getByLabel('文件路径')).toBeHidden();
  await expect(detail.getByRole('region', { name: '条目信息' })).toBeHidden();
  const fullChange = detail.getByText('完整变更', { exact: true });
  await fullChange.click();
  await expect(detail.getByLabel('文件路径')).toHaveText(/\/MEMORY\.md$/);
  await expect(detail.getByText('项目 · v2', { exact: true })).toBeVisible();
  const body = detail.getByRole('region', { name: '正文', exact: true });
  const bodyText = body.locator('pre');
  await expect(bodyText).toHaveJSProperty('textContent', currentBody + '\n');
  await expect(body.getByText('记录原约定 390 px。')).toHaveCount(0);
  await expect(body.getByText('旧视口。')).toHaveCount(0);
  await expect(body.locator('[data-change=modified]').first()).toBeVisible();
  const removed = body.getByRole('img', { name: '此处有删除' }).first();
  await expect(removed).toBeVisible();
  expect(await removed.evaluate(marker => getComputedStyle(marker, '::before').content)).toBe('"−"');
  await expect(body.locator('[data-change=added]').filter({ hasText: '增加横向滚动检查。' })).toBeVisible();
  await expect(body.getByRole('button', { name: '显示上下文' })).toHaveCount(0);
  const diffColors = await body.locator('[data-change]').evaluateAll(parts =>
    new Set(parts.map(part => getComputedStyle(part).color)).size);
  expect(diffColors).toBe(3);
  expect(detailRequests).toBe(1);
  await detail.getByRole('button', { name: '关闭项目视口约定' }).click();

  await write('memory', 'viewport', '项目视口约定', currentBody, 2, ['视口', '怎么推送']);
  await expect(cards.getByRole('button', { name: '已更新记忆 · 项目视口约定', exact: true })).toHaveCount(2);
  const metadataOnly = updated;
  await metadataOnly.click();
  await expect(detail.getByLabel('文件路径')).toBeHidden();
  await fullChange.click();
  await expect(detail.getByText('项目 · v3', { exact: true })).toBeVisible();
  await expect(bodyText).toHaveJSProperty('textContent', currentBody + '\n');
  await expect(body.locator('[data-change]')).toHaveCount(0);
  const metadata = detail.getByRole('region', { name: '条目信息' });
  await expect(metadata.getByText('视口、怎么推送', { exact: true })).toBeVisible();
  await expect(metadata.getByText('旧关键词', { exact: true })).toHaveCount(0);
  await expect(metadata.getByRole('img', { name: '此处有删除' })).toBeVisible();
  await expect(metadata.locator('[data-change=added]').filter({ hasText: '怎么推送' })).toHaveText('怎么推送');
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await detail.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await detail.getByRole('button', { name: '关闭项目视口约定' }).click();
  await createdSkill.click();
  const skillDetail = page.getByRole('dialog', { name: '焦点回归流程' });
  await expect(skillDetail.getByText('使用键盘逐个验证操作控件。', { exact: true })).toBeVisible();
  await expect(skillDetail.getByLabel('文件路径')).toBeHidden();
  await skillDetail.getByText('完整变更', { exact: true }).click();
  await expect(skillDetail.getByLabel('文件路径')).toHaveText(/\/SKILL\.md$/);
  await expect(skillDetail.getByRole('region', { name: '正文', exact: true }).locator('[data-change=added]'))
    .toContainText('使用键盘逐个验证操作控件。');
  await page.reload();
  await expect(metadataOnly).toBeVisible();
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByTitle('Skills', { exact: true }).click();
  await expect(page.getByRole('heading', { name: '项目共享 Skills' })).toBeVisible();
  const skillRow = page.getByRole('table', { name: 'Skills', exact: true }).getByRole('row', { name: /项目共享 Skills.*焦点回归流程/ });
  await expect(skillRow.locator('time')).toBeVisible();
  await skillRow.getByRole('button', { name: '查看 焦点回归流程' }).click();
  const knowledge = page.getByRole('region', { name: '共享知识' });
  await expect(knowledge.getByRole('button', { name: 'Skills', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(knowledge.getByRole('heading', { name: '焦点回归流程 · v1' })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await knowledge.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
}

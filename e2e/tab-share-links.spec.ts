import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');
const root = join(process.cwd(), '.test-data/e2e');

test('creates, opens and revokes a tab share link without guest login', async ({ page, browser }) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBeTruthy();
  const { user } = await login.json();
  const id = randomUUID();
  const projectPath = join(root, id);
  mkdirSync(projectPath, { recursive: true });
  const { project } = await (await page.request.post('/api/projects', {
    data: { name: '共享验收项目', path: projectPath },
  })).json();
  const db = new Database(join(root, 'agentmanager.db'));
  try {
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id)
      VALUES(?,?,?,'completed','session','codex',?,?)`).run(id, project.id, '验收对话', id, user.id);
  } finally {
    db.close();
  }
  const directory = join(root, 'home/.codex/sessions');
  mkdirSync(directory, { recursive: true });
  const records = Array.from({ length: 44 }, (_, index) => JSON.stringify({
    timestamp: new Date(Date.UTC(2025, 2, 1, 0, 0, index)).toISOString(),
    type: 'response_item',
    payload: { type: 'message', id: `shared-item-${index}`, role: 'assistant', phase: 'final',
      content: [{ type: 'output_text', text: `共享对话正文 ${index}` }] },
  }));
  writeFileSync(join(directory, `rollout-${id}.jsonl`), records.join('\n') + '\n');
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true', app_theme: 'light' } } });
  await page.request.put('/api/user-state/app', {
    data: { value: { projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: 'project-' + project.id } },
  });
  await page.request.put('/api/user-state/' + encodeURIComponent('project:' + project.id), { data: { value: {
    terminalInstances: [{ id, label: '共享验收标签' }], activeTerminalId: id,
  } } });

  await page.goto('/');
  const readingTools = page.getByRole('region', { name: '会话对话' }).getByRole('group', { name: '对话阅读工具' });
  const shareButton = readingTools.getByRole('button', { name: '共享链接', exact: true });
  await expect(readingTools.getByRole('button').last()).toHaveAccessibleName('共享链接');
  await expect(shareButton).toBeVisible();
  await page.setViewportSize({ width:390, height:740 });
  await shareButton.click();
  const dialog = page.getByRole('dialog', { name: /共享链接/ });
  await expect(dialog).toHaveAccessibleName('共享链接 · 共享验收标签');
  const links = dialog.getByRole('table', { name:'有效链接' });
  await expect(links.getByText('暂无有效链接')).toBeVisible();
  await dialog.getByRole('button', { name:'新增链接' }).click();
  await expect(dialog.getByLabel('链接权限')).toHaveValue('read');
  await expect(dialog.getByRole('option', { name: '可提问' })).toHaveCount(1);
  const expiry = new Date(Date.now() + 90 * 60_000);
  const local = new Date(expiry.getTime() - expiry.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  await dialog.getByRole('form', { name:'新增链接' }).getByLabel('到期时间').fill(local);
  await dialog.getByRole('button', { name: '生成链接' }).click();
  const readRow = links.getByRole('row').filter({ has: page.getByRole('cell', { name:'只读', exact:true }) });
  const link = readRow.getByRole('textbox', { name:/生成的共享链接/ });
  await expect(link).toHaveValue(/\/share#asl_/);
  await dialog.getByRole('button', { name:'新增链接' }).click();
  await dialog.getByLabel('链接权限').selectOption('ask');
  await dialog.getByRole('button', { name:'生成链接' }).click();
  const askRow = links.getByRole('row').filter({ has: page.getByRole('cell', { name:'可提问', exact:true }) });
  const askLink = askRow.getByRole('textbox', { name:/生成的共享链接/ });
  await expect(askLink).toHaveValue(/\/share#asl_/);
  await expect(links.getByRole('row')).toHaveCount(3);
  const bounds = await dialog.boundingBox();
  expect(bounds).not.toBeNull();
  expect(Math.abs(bounds!.x + bounds!.width / 2 - 195)).toBeLessThan(2);
  expect(Math.abs(bounds!.y + bounds!.height / 2 - 370)).toBeLessThan(2);
  const guest = await browser.newContext({ viewport: { width: 390, height: 740 } });
  try {
    const guestPage = await guest.newPage();
    await guestPage.goto(await link.inputValue());
    await expect(guestPage.getByRole('heading', { name:'共享验收标签' })).toBeVisible();
    await expect(guestPage.getByText('共享对话正文 43', { exact:true })).toBeVisible();
    await expect(guestPage.getByLabel('向 Agent 提问')).toHaveCount(0);
    await guestPage.getByRole('button', { name:'较早消息' }).click();
    await expect(guestPage.getByText('共享对话正文 0', { exact:true })).toBeVisible();
    await guestPage.getByRole('button', { name:'返回最新' }).click();
    await expect(guestPage.getByText('共享对话正文 43', { exact:true })).toBeVisible();
    await dialog.getByRole('button', { name:/撤销 只读链接/ }).click();
    await dialog.getByRole('button', { name:'确认撤销' }).click();
    await expect(readRow).toHaveCount(0);
    await expect(askRow).toBeVisible();
    await expect(guestPage.getByRole('alert')).toHaveText('共享链接无效、已过期或已撤销');
    await guestPage.goto(await askLink.inputValue());
    await expect(guestPage.getByText('共享对话正文 43', { exact:true })).toBeVisible();
    await expect(guestPage.getByText('此对话当前无法接收提问。')).toBeVisible();
  } finally {
    await guest.close();
  }
});

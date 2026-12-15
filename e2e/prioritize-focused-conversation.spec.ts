import { expect, test } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const Database = require('../server/node_modules/better-sqlite3');

test('the focused conversation renders while workspace lists are still loading', async ({ page }) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  })).ok()).toBe(true);

  const root = join(process.cwd(), '.test-data', 'e2e');
  const projectPath = join(root, 'focused-conversation');
  const logs = join(root, 'home', '.codex', 'sessions');
  mkdirSync(projectPath, { recursive: true });
  mkdirSync(logs, { recursive: true });
  const { project } = await (await page.request.post('/api/projects', {
    data: { name: '刷新后优先显示焦点会话', path: projectPath },
  })).json();

  const db = new Database(join(root, 'agentmanager.db'));
  const tabs: { id: string; label: string; customLabel: string }[] = [];
  try {
    for (const [index, text] of ['背景会话的历史', '焦点会话的历史'].entries()) {
      const created = await page.request.post('/api/sessions', {
        data: { project_id: project.id, project_path: projectPath, mode: 'terminal' },
      });
      expect(created.ok()).toBe(true);
      const { session } = await created.json();
      const native = `019ff001-2828-7282-8282-28282828282${index}`;
      db.prepare("UPDATE sessions SET cli_type='codex', codex_session_id=? WHERE id=?").run(native, session.id);
      const records = Array.from({ length: 20 }, (_, turn) => [
        { type: 'user_message', message: '问题 ' + turn },
        { type: 'task_complete', last_agent_message: turn === 19 ? text : '回答 ' + turn },
      ]).flat().map((payload, i) => JSON.stringify({
        timestamp: new Date(Date.UTC(2026, 10, 30, 0, i)).toISOString(), type: 'event_msg', payload,
      }));
      writeFileSync(join(logs, `rollout-${native}.jsonl`), records.join('\n') + '\n');
      tabs.push({ id: session.id, label: text, customLabel: text });
    }
  } finally {
    db.close();
  }
  expect((await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } })).ok()).toBe(true);
  expect((await page.request.put('/api/user-state/app', { data: {
    value: { projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}` },
  } })).ok()).toBe(true);
  expect((await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`, { data: {
    value: { terminalInstances: tabs, activeTerminalId: tabs[1].id, explorerInstances: [] },
  } })).ok()).toBe(true);

  await page.addInitScript(() => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = new Proxy(getContext, {
      apply(target, canvas, args) {
        if (args[0] === 'webgl2') performance.mark('request-webgl');
        return Reflect.apply(target, canvas, args);
      },
    });
  });
  await page.goto('/');
  const chat = page.getByRole('region', { name: '会话对话' }).filter({ visible: true });
  await expect(chat.getByText('焦点会话的历史', { exact: true })).toBeVisible();
  const navigation = page.locator(`#project-session-branch-${project.id}`).getByRole('navigation', { name: 'agent 列表' });
  const activeTab = navigation.getByRole('button', { name: '焦点会话的历史', exact: true });
  await expect(activeTab).toHaveAttribute('aria-current', 'true');
  const gpuRequests = () => page.evaluate(() => performance.getEntriesByName('request-webgl').length);
  await expect(page.locator('.xterm').first()).toBeAttached();
  expect(await gpuRequests()).toBe(0);
  await page.getByRole('button', { name: '原始终端', exact: true }).click();
  await expect(page.locator('.xterm').first()).toBeVisible();
  await expect.poll(gpuRequests).toBeGreaterThan(0);
  await page.getByRole('button', { name: '对话', exact: true }).click();
  await expect(chat).toBeVisible();
  let releaseLists!: () => void;
  const lists = new Promise<void>(resolve => { releaseLists = resolve; });
  let releaseHistory!: () => void;
  const history = new Promise<void>(resolve => { releaseHistory = resolve; });
  let stateReads = 0;
  let holdState = true;
  const historyRequests: string[] = [];
  await page.route(url => url.pathname === '/api/user-state', async route => {
    if (++stateReads > 1 || holdState) await lists;
    await route.continue();
  });
  await page.route(url => ['/api/projects', '/api/sessions'].includes(url.pathname), async route => {
    await lists;
    await route.continue();
  });
  await page.route(url => url.pathname === `/api/sessions/${tabs[1].id}/conversation`, async route => {
    await history;
    await route.continue();
  });
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/sessions\/[^/]+\/conversation$/.test(path)) historyRequests.push(path);
  });
  try {
    await page.reload();
    await expect(page.getByRole('button', { name: `收起 ${project.name} 的 agent` }))
      .toHaveAttribute('aria-expanded', 'true');
    await expect(activeTab).toHaveAttribute('aria-current', 'true');
    await expect(navigation.getByRole('button', { name: '背景会话的历史', exact: true })).toBeVisible();
    await expect(chat.getByText('焦点会话的历史', { exact: true })).toHaveCount(0);
    releaseHistory();
    await expect(chat.getByText('焦点会话的历史', { exact: true })).toBeVisible();
    expect(stateReads).toBe(1);
    await page.evaluate(() => window.localStorage.clear());
    holdState = false;
    stateReads = 0;
    historyRequests.length = 0;
    await page.reload();
    await expect(activeTab).toHaveAttribute('aria-current', 'true');
    await expect(chat.getByText('焦点会话的历史', { exact: true })).toBeVisible();
    expect(stateReads).toBe(1);
    await expect(chat.getByText('回答 0', { exact: true })).toBeAttached();
    await expect(chat.getByText('焦点会话的历史', { exact: true })).toBeInViewport();
    expect(historyRequests[0]).toBe(`/api/sessions/${tabs[1].id}/conversation`);
    expect(historyRequests).not.toContain(`/api/sessions/${tabs[0].id}/conversation`);
  } finally {
    releaseHistory();
    releaseLists();
  }
});

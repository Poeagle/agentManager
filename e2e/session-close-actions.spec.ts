import { test, expect } from '@playwright/test';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');

test('closes a running or failed tab permanently with one click and shows status only on session rows', async ({ page }) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  })).ok()).toBeTruthy();
  const root = join(process.cwd(), '.test-data/e2e');
  const path = join(root, 'close-action-project');
  mkdirSync(path, { recursive: true });
  const { project } = await (await page.request.post('/api/projects', {
    data: { name: '关闭操作验证', path },
  })).json();
  async function create() {
    const response = await page.request.post('/api/sessions', { data: { project_id: project.id, project_path: path, mode: 'terminal' } });
    expect(response.ok()).toBeTruthy();
    return (await response.json()).session;
  }
  const running = await create(), failed = await create(), historical = await create();
  const db = new Database(join(root, 'agentmanager.db'));
  try {
    db.prepare("UPDATE sessions SET status='failed',completed_at=datetime('now') WHERE id IN (?,?)").run(failed.id, historical.id);
  } finally {
    db.close();
  }

  const scheduleResponse = await page.request.post('/api/scheduled-tasks', { data: {
    project_id: project.id, name: '关闭时取消', prompt: 'Fixture', target_type: 'existing',
    target_session_id: running.id, schedule_kind: 'interval', schedule_value: '60', timezone: 'UTC',
  } });
  expect(scheduleResponse.ok()).toBeTruthy();
  const { task } = await scheduleResponse.json();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.request.put('/api/user-state/app', { data: { value: {
    projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}`,
  } } });
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`, { data: { value: {
    terminalInstances: [{ id: running.id, label: '运行中 agent' }, { id: failed.id, label: '失败标签' }],
    activeTerminalId: running.id, explorerInstances: [], hiddenSessionIds: [],
  } } });

  await page.goto('/');
  const tabs = page.getByLabel('agent 列表', { exact: true });
  const projectRow = page.locator('.workspace-project-row').filter({ hasText: project.name });
  const failedSignal = tabs.getByRole('img', { name: '出错', exact: true });
  await expect(failedSignal).toBeVisible();
  await expect(projectRow.getByRole('img')).toHaveCount(0);

  for (const [session, label] of [[failed, '失败标签'], [running, '运行中 agent']] as const) {
    const close = tabs.getByRole('button', { name: `关闭并永久删除 ${label}` });
    const accepted = page.waitForResponse(response => response.request().method() === 'DELETE'
      && new URL(response.url()).pathname === `/api/sessions/${session.id}/record`);
    await tabs.getByRole('button', { name: label, exact: true }).hover();
    await close.click();
    expect((await accepted).status()).toBe(202);
    await expect(close).toHaveCount(0);
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(failedSignal).toHaveCount(0);
    await expect.poll(async () => (await page.request.get(`/api/sessions/${session.id}`)).status()).toBe(404);
  }

  expect((await page.request.get(`/api/scheduled-tasks/${task.id}/runs`)).status()).toBe(404);
  await page.reload();
  await expect(projectRow).toBeVisible();
  await expect(projectRow.getByRole('img')).toHaveCount(0);
  await expect(tabs.getByTitle('关闭并永久删除')).toHaveCount(0);
  await expect(failedSignal).toHaveCount(0);
  expect((await page.request.get(`/api/sessions/${historical.id}`)).ok()).toBeTruthy();
});

test('retries cleanup from the notification for a Codex agent using a shared Claude Provider', async ({ page }) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  const { user } = await login.json();
  const root = join(process.cwd(), '.test-data/e2e');
  const path = join(root, 'retry-close-project');
  mkdirSync(path, { recursive: true });
  const { project } = await (await page.request.post('/api/projects', { data: { name: '重试清理验证', path } })).json();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.request.put('/api/user-state/app', { data: { value: { projectTabs: [], activeTab: 'home' } } });
  const id = 'shared-cleanup';
  const native = '019ff001-9181-7181-8181-333333333333';
  const directory = join(root, 'home', '.codex-agentmanager', '_claude_cleanup', 'sessions');
  mkdirSync(directory, { recursive: true });
  const history = join(directory, `rollout-${native}.jsonl`);
  const header = JSON.stringify({ type: 'session_meta', payload: { id: native, cwd: path } }) + '\n';
  // An incomplete final record must block deletion until the writer finishes.
  writeFileSync(history, header + '{"type":"token_usage_record"');
  const db = new Database(join(root, 'agentmanager.db'));
  const key = 'agent_management_claude';
  const saved = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  try {
    const settings = saved ? JSON.parse(saved.value) : { defaults: {}, providers: [] };
    settings.providers.push({ id: 'cleanup', name: 'Fixture', kind: 'anthropic', enabled: true,
      fields: { baseUrl: 'http://127.0.0.1:1', models: ['fixture-model'] } });
    db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(key, JSON.stringify(settings));
    db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,agent_environment_id,created_by_user_id)
      VALUES(?,?,'Fixture','cancelled','session','codex',?,'provider:_claude_cleanup',?)`).run(id, project.id, native, user.id);
    const url = `/api/sessions/${id}`;
    expect((await page.request.delete(`${url}/record?close_tab=true`)).status()).toBe(202);
    await expect.poll(async () => (await (await page.request.get(url)).json()).session).toMatchObject({
      record_deletion: 'failed', tab_closed: true,
    });
    expect(existsSync(history)).toBe(true);
    await page.goto('/');
    const notice = page.getByRole('button', { name: 'agent 清理失败', exact: true });
    await notice.click();
    writeFileSync(history, header + JSON.stringify({ type: 'token_usage_record', timestamp: '2026-12-24T12:00:00Z',
      payload: { response_id: 'last', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }) + '\n');
    await page.getByRole('button', { name: '重试清理' }).click();
    await expect.poll(async () => (await page.request.get(url)).status()).toBe(404);
    expect(existsSync(history)).toBe(false);
    await page.reload();
    await expect(page.getByRole('button', { name: 'Projects', exact: true })).toBeVisible();
    await expect(notice).toHaveCount(0);
    expect(db.prepare('SELECT 1 FROM notifications WHERE session_id=?').get(id)).toBeUndefined();
  } finally {
    if (saved) db.prepare('UPDATE settings SET value=? WHERE key=?').run(saved.value, key);
    else db.prepare('DELETE FROM settings WHERE key=?').run(key);
    db.close();
  }
});

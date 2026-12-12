import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

test('the project row opens its history and cleans up a confirmed ended record', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1800, height: 1000 });
  await page.routeWebSocket((url) => url.port === (process.env.E2E_UI_PORT || '43111') && url.pathname === '/', () => {});
  const status = await (await page.request.get('/api/auth/status')).json();
  const { user } = await (await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  })).json();
  const path = join(process.cwd(), '.test-data', 'e2e', 'history-delete-project');
  mkdirSync(path, { recursive: true });
  const created = await page.request.post('/api/projects', { data: { name: 'Delete History Project', path } });
  expect(created.ok()).toBeTruthy();
  const { project } = await created.json();
  const session = { id: 'history-delete-fixture', project_id: project.id, task: '历史测试任务', status: 'cancelled', mode: 'session', cli_type: 'codex',
    created_by_user_id: user.id, pid: null, exit_code: null, started_at: null, completed_at: '2026-10-14T09:00:00Z', created_at: '2026-10-14T08:00:00Z' };
  const other = { ...session, id: 'history-keep-fixture', task: '保留的会话' };
  const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db = new Database(join(process.cwd(), '.test-data', 'e2e', 'agentmanager.db'));
  try {
    const insert = db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,created_at,completed_at)
      VALUES (@id,@project_id,@task,@status,@mode,@cli_type,@created_by_user_id,@created_at,@completed_at)`);
    insert.run(session);
    insert.run(other);
    db.prepare("UPDATE sessions SET agent_environment_id='provider:removed', native_session_id='019ff001-3434-7434-8434-343434343434' WHERE id=?").run(session.id);
  } finally { db.close(); }
  let deletes = 0;
  await page.route('**/api/sessions/records/ended', async (route) => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({ project_id: project.id, session_ids: [session.id], platform_only_ids: [session.id] });
    deletes++;
    if (deletes === 1) return route.fulfill({ status: 409, json: { error: '删除接口测试失败' } });
    return route.continue();
  });
  const snapshot = { activeMode: 'terminal', terminalInstances: [{ id: session.id, label: 'Session 1', customLabel: '历史测试会话' }],
    activeTerminalId: session.id, hiddenSessionIds: [], explorerInstances: [], activeExplorerId: null };
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true', app_theme: 'light' } } });
  await page.request.put('/api/user-state/app', { data: { value: { projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}` } } });
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`, { data: { value: snapshot } });
  await page.addInitScript(({ userId, projectId, state }) => {
    localStorage.setItem(`agentmanager-project-${userId}-${projectId}`, JSON.stringify(state));
  }, { userId: user.id, projectId: project.id, state: snapshot });
  await page.goto('/');
  const projects = page.getByRole('navigation', { name: '项目导航', exact: true });
  const history = projects.getByRole('button', { name: `${project.name} 的会话记录`, exact: true });
  const collapsed = projects.getByRole('button', { name: `展开 ${project.name} 的 agent` });
  const expanded = projects.getByRole('button', { name: `收起 ${project.name} 的 agent` });
  const table = page.getByRole('table', { name: '会话历史', exact: true });
  await expect(table).toHaveCount(0);
  await expect(history).toBeVisible();
  await expect(history.locator('+ button')).toHaveAccessibleName(`在 ${project.name} 新建 agent`);
  await expect(page.getByRole('complementary', { name: '会话列表', exact: true })
    .getByRole('button', { name: '会话记录', exact: true })).toHaveCount(0);
  await expanded.click();
  await history.click();
  await expect(collapsed).toHaveAttribute('aria-expanded', 'false');
  await expect(table.getByRole('columnheader').last()).toHaveText('操作');
  const remove = table.getByRole('button', { name: '删除会话 历史测试会话', exact: true });
  await expect(remove).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('session-history-actions.png') });
  await remove.click();
  const dialog = page.getByRole('dialog', { name: '删除记录', exact: true });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('仅永久删除平台记录和保存的输出，保留原始对话文件');
  await page.screenshot({path:testInfo.outputPath('removed-provider.png')});
  expect(deletes).toBe(0);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(remove).toBeVisible();
  await remove.click();
  await dialog.getByRole('button', { name: '删除记录', exact: true }).click();
  await expect(dialog.getByRole('alert')).toContainText('删除接口测试失败');
  await expect(remove).toBeVisible();
  const accepted = page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions/records/ended' && response.status() === 202);
  await dialog.getByRole('button', { name: '删除记录', exact: true }).click();
  await accepted;
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('已提交 1 条后台删除。', { exact: true })).toBeVisible();
  await expect(remove).toHaveCount(0);
  await expect(table.getByRole('button', { name: '删除会话 保留的会话' })).toBeVisible();
  expect(deletes).toBe(2);
  await expect.poll(async () => {
    const { state } = await (await page.request.get('/api/user-state')).json();
    return state[`project:${project.id}`]?.terminalInstances?.some((tab: { id: string }) => tab.id === session.id);
  }).toBe(false);
  await table.getByRole('button', { name: '保留的会话', exact: true }).click();
  await expect(table).toHaveCount(0);
  await collapsed.click();
  await expect(page.getByRole('navigation', { name: 'agent 列表' }).getByRole('button', { name: '保留的会话', exact: true }))
    .toHaveAttribute('aria-current', 'true');

  await page.setViewportSize({ width: 375, height: 812 });
  await page.getByRole('button', { name: '项目导航', exact: true }).click();
  await expect(history).toBeInViewport({ ratio: 1 });
  await history.click();
  const mobileRemove = table.getByRole('button', { name: '删除会话 保留的会话', exact: true });
  await mobileRemove.scrollIntoViewIfNeeded();
  await expect(mobileRemove).toBeInViewport({ ratio: 1 });
  await mobileRemove.click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  expect(deletes).toBe(2);
});

test('submits one selection containing 146 and 26 ended records from two projects', async ({ page }) => {
  const { needsSetup } = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBeTruthy();
  const { user } = await login.json();
  const projects: Array<{ id: string; name: string; selectedIds: string[] }> = [];
  for (const [suffix, count] of [['A', 146], ['B', 26]] as const) {
    const path = join(process.cwd(), '.test-data', 'e2e', `history-bulk-delete-${suffix}`);
    mkdirSync(path, { recursive: true });
    const name = `Bulk Delete Project ${suffix}`;
    const created = await page.request.post('/api/projects', { data: { name, path } });
    expect(created.ok()).toBeTruthy();
    const { project } = await created.json();
    projects.push({ id: project.id, name, selectedIds: Array.from({ length: count }, (_, index) => `bulk-${suffix}-${index + 1}`) });
  }

  const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db = new Database(join(process.cwd(), '.test-data', 'e2e', 'agentmanager.db'));
  try {
    const insert = db.prepare(`INSERT INTO sessions(id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES (?, ?, ?, 'completed', 'session', ?, ?)`);
    db.transaction(() => {
      for (const project of projects) {
        project.selectedIds.forEach((id, index) => insert.run(id, project.id, `批量测试 ${index + 1}`, index % 2 ? 'claude' : 'codex', user.id));
        insert.run(`keep-${project.id}`, project.id, '未勾选的会话', 'claude', user.id);
      }
    })();
  } finally {
    db.close();
  }

  const snapshots = projects.map(project => ({ projectId: project.id, state: {
    activeMode: 'history', terminalInstances: [{ id: project.selectedIds[0], label: '批量测试 1' }],
    activeTerminalId: project.selectedIds[0], hiddenSessionIds: [], explorerInstances: [], activeExplorerId: null,
  } }));
  for (const { projectId, state } of snapshots) {
    expect((await page.request.put(`/api/user-state/${encodeURIComponent(`project:${projectId}`)}`, { data: { value: state } })).ok()).toBeTruthy();
  }
  expect((await page.request.put('/api/user-state/app', { data: { value: {
    projectTabs: projects.map(project => ({ projectId: project.id, projectName: project.name })), activeTab: `project-${projects[0].id}`,
  } } })).ok()).toBeTruthy();
  await page.addInitScript(({ userId, snapshots }) => {
    for (const { projectId, state } of snapshots) {
      localStorage.setItem(`agentmanager-project-${userId}-${projectId}`, JSON.stringify(state));
    }
  }, { userId: user.id, snapshots });

  await page.goto('/');
  await page.getByRole('button', { name: 'Session 历史', exact: true }).click();
  const table = page.getByRole('table', { name: '会话历史', exact: true });
  const all = table.getByRole('checkbox', { name: '全选可删除会话' });
  const keep = table.getByRole('checkbox', { name: '选择会话 未勾选的会话' });
  for (const { name } of projects) await expect(table.getByRole('cell', { name, exact: true }).first()).toBeVisible();
  await table.getByRole('button', { name: '筛选所属项目' }).click();
  const projectFilter = page.getByRole('dialog', { name: '所属项目筛选' });
  for (const { name } of projects) await projectFilter.getByRole('checkbox', { name, exact: true }).check();
  await projectFilter.getByRole('button', { name: '筛选', exact: true }).click();
  await all.check();
  for (const checkbox of await keep.all()) await checkbox.uncheck();
  await page.getByRole('button', { name: '批量删除 (172)', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '批量删除会话记录' });
  const responses = projects.map(({ id }) => page.waitForResponse(result =>
    result.request().method() === 'POST' && new URL(result.url()).pathname === '/api/sessions/records/ended'
      && result.request().postDataJSON().project_id === id));
  await dialog.getByRole('button', { name: '确认批量删除' }).click();
  for (const [index, accepted] of (await Promise.all(responses)).entries()) {
    const { id, selectedIds } = projects[index];
    expect(accepted.status()).toBe(202);
    const requestBody = accepted.request().postDataJSON();
    const result = await accepted.json();
    expect(requestBody.project_id).toBe(id);
    expect([...requestBody.session_ids].sort()).toEqual([...selectedIds].sort());
    expect([...result.accepted_ids].sort()).toEqual([...selectedIds].sort());
    expect(result.rejected_ids).toEqual([]);
  }
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText('已提交 172 条后台删除。', { exact: true })).toBeVisible();
  await expect(table.getByRole('checkbox', { name: /选择会话 批量测试/ })).toHaveCount(0);
  await expect(keep).toHaveCount(2);
  await expect.poll(async () => {
    const { state } = await (await page.request.get('/api/user-state')).json();
    return projects.map(({ id }) => state[`project:${id}`]?.terminalInstances);
  }).toEqual([[], []]);
});

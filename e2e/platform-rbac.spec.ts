import { expect, test } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';

test('Platform management provides role configuration and enforces a monitoring-only account', async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const auth = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', { data: { username: 'e2e-admin', password: 'test-password' } })).ok()).toBeTruthy();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.goto('/');
  await page.getByTitle('My account').click();
  const dialog = page.getByRole('dialog', { name: '平台管理' });
  const nav = dialog.getByRole('navigation', { name: '平台管理分类' });
  await nav.getByRole('button', { name: 'agent-docs', exact: true }).click();
  const tree = dialog.getByRole('navigation', { name: 'agent-docs 文件目录' });
  const content = dialog.getByRole('region', { name: '文件内容' });
  await expect(content.getByRole('heading', { name: 'AgentManager 工具指引', exact: true })).toBeVisible();
  await expect(tree.getByText('references/', { exact: true })).toBeVisible();
  await expect(tree.getByText('scripts/', { exact: true })).toBeVisible();
  await tree.getByRole('button', { name: 'messages.md', exact: true }).click();
  await expect(content.getByRole('heading', { name: '发送消息与回传' })).toBeVisible();
  await expect(content.getByText(/agent-docs\/references\/messages\.md$/)).toBeVisible();
  await tree.getByRole('button', { name: 'platform_api.py', exact: true }).click();
  await expect(content.getByText(/agent-docs\/scripts\/platform_api\.py$/)).toBeVisible();
  await expect(content.locator('pre')).toContainText('call-transport');
  await expect(tree.getByRole('button', { name: 'platform_socket.mjs', exact: true })).toBeVisible();
  await tree.getByRole('button', { name: 'SKILL.md', exact: true }).click();
  await content.getByRole('button', { name: '查看源码' }).click();
  await expect(content.locator('pre')).toContainText('name: agent-docs');
  expect((await page.request.get('/api/integrations/agent-docs?file=../statusline.sh')).status()).toBe(404);
  await nav.getByRole('button', { name: '权限管理', exact: true }).click();
  await dialog.getByRole('button', { name: '角色', exact: true }).click();
  await dialog.getByRole('button', { name: '新建角色', exact: true }).click();
  const roleDialog = dialog.getByRole('region',{name:'角色定义',exact:true});
  await roleDialog.getByLabel('角色名称', { exact: true }).fill('测试观察员');
  await roleDialog.getByLabel('说明', { exact: true }).fill('仅查看用户监控与平台设置');
  await roleDialog.getByLabel('用户监控授权级别').selectOption('read');
  await roleDialog.getByLabel('平台设置授权级别').selectOption('read');
  await roleDialog.getByRole('button', { name: '保存角色', exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText('角色已保存');
  await page.screenshot({ path: testInfo.outputPath('platform-role-matrix.png') });
  await dialog.getByRole('button', { name: '用户', exact: true }).click();
  await dialog.getByRole('button', { name: '新建用户', exact: true }).click();
  const newUser = dialog.getByRole('region',{name:'新建用户'});
  await newUser.getByLabel('用户名', { exact: true }).fill('e2e-observer');
  await newUser.getByLabel('显示名称', { exact: true }).fill('测试监控用户');
  await newUser.getByLabel('初始密码', { exact: true }).fill('test-password');
  await newUser.getByRole('button', { name: '创建用户', exact: true }).click();
  const userDialog = dialog.getByRole('region',{name:'e2e-observer 权限'});
  await expect(dialog.getByRole('button', { name: 'e2e-observer', pressed:true })).toContainText('测试监控用户');
  await userDialog.getByRole('button',{name:'角色与额度'}).click();
  await userDialog.getByRole('button',{name:'编辑',exact:true}).click();
  await userDialog.getByRole('checkbox', { name: '普通成员', exact: true }).uncheck();
  await userDialog.getByRole('checkbox', { name: '测试观察员', exact: true }).check();
  await userDialog.getByRole('button', { name: '保存角色分配', exact: true }).click();
  const { users } = await (await page.request.get('/api/users')).json();
  const observer = users.find((user: { username: string }) => user.username === 'e2e-observer');
  const { roles } = await (await page.request.get('/api/rbac/roles')).json();
  const observerRole = roles.find((role: { name: string }) => role.name === '测试观察员');
  await expect.poll(async () => (await (await page.request.get('/api/users')).json()).users.find((user: { id: string }) => user.id === observer.id)?.role_ids).toEqual([observerRole.id]);
  await dialog.getByRole('button', { name: '关闭平台管理' }).click();
  await page.request.post('/api/auth/logout');
  expect((await page.request.post('/api/auth/login', { data: { username: 'e2e-observer', password: 'test-password' } })).ok()).toBeTruthy();
  await page.reload();
  await page.getByTitle('My account').click();
  await expect(nav.getByRole('button', { name: '用户监控', exact: true })).toBeVisible();
  for (const name of ['权限管理', 'Agent API', 'agent-docs']) await expect(nav.getByRole('button', { name, exact: true })).toBeHidden();
  await expect(dialog.getByRole('button', { name: /^重命名agent/ })).toBeHidden();
  await expect(dialog.getByRole('button', { name: /^删除agent/ })).toBeHidden();
  await nav.getByRole('button', { name: '平台设置', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeHidden();
  expect((await page.request.put('/api/settings', { data: { settings: { terminal_font_size: '20' } } })).status()).toBe(403);
  expect((await page.request.get('/api/users')).status()).toBe(403);
  expect((await page.request.get('/api/agent/capabilities')).status()).toBe(403);
  expect((await page.request.get('/api/integrations/agent-docs?file=SKILL.md')).status()).toBe(403);
  await page.setViewportSize({ width: 390, height: 844 });
  await nav.getByRole('button', { name: '我的账户', exact: true }).click();
  await expect(dialog.getByRole('button', { name: '修改密码', exact: true })).toBeVisible();
  await expect(dialog).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('platform-mobile-account.png') });
});

test('Project ownership, client selection and monitoring all use compact expandable tables', async ({ page }, testInfo) => {
  test.setTimeout(90_000);
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await (await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', { data: { username: 'e2e-admin', password: 'test-password' } })).json();
  const admin = auth.user;
  const { join } = await import('path');
  const projectPath = join(process.cwd(), '.test-data', 'e2e', 'platform-table-project');
  mkdirSync(projectPath, { recursive: true });
  const existing = (await (await page.request.get('/api/projects')).json()).projects.find((project: { path: string }) => project.path === projectPath);
  const project = existing ?? (await (await page.request.post('/api/projects', { data: { name: 'Table Review Project', path: projectPath } })).json()).project;
  const { user: member } = await (await page.request.post('/api/users', { data: { username: 'table-member', password: 'test-password', display_name: '表格测试用户' } })).json();
  const sessionIds: string[] = [];
  // Seed both agent rows for the monitoring screen without launching external engines.
  const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db = new Database(join(process.cwd(), '.test-data', 'e2e', 'agentmanager.db'));
  try {
    for (const cliType of ['claude', 'codex']) {
      const created = await page.request.post('/api/sessions', {
        data: { project_id: project.id, project_path: projectPath, mode: 'terminal' },
      });
      expect(created.ok()).toBe(true);
      const { session } = await created.json();
      sessionIds.push(session.id);
      db.prepare("UPDATE sessions SET cli_type=?, mode='session', task=? WHERE id=?")
        .run(cliType, `Table test ${cliType}`, session.id);
    }
    await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
    await page.request.put('/api/user-state/app', { data: { value: { activeTab: 'home', projectTabs: [{ projectId: project.id, projectName: project.name }] } } });
    await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`, { data: { value: { terminalInstances: sessionIds.map((id, index) => ({ id, label: `表格会话 ${index + 1}`, customLabel: `表格会话 ${index + 1}` })), activeTerminalId: null, hiddenSessionIds: [], explorerInstances: [], showLauncher: true } } });
    await page.goto('/');
    await page.getByRole('button', { name: '项目列表', exact: true }).click();
    const projectsTable = page.getByRole('table', { name: '项目列表' });
    await expect(projectsTable.getByRole('columnheader', { name: '所属用户' })).toBeVisible();
    const ownedProject = projectsTable.getByRole('row').filter({hasText:project.name});
    await expect(ownedProject.getByRole('cell', { name: admin.username, exact: true })).toBeVisible();
    await expect(projectsTable.getByRole('button', { name: /Agent/, exact: false })).toHaveCount(0);
    await page.screenshot({ path: testInfo.outputPath('compact-projects.png') });
    await page.getByTitle('My account').click();
    const dialog = page.getByRole('dialog', { name: '平台管理' });
    const nav = dialog.getByRole('navigation', { name: '平台管理分类' });
    await nav.getByRole('button', { name: '权限管理', exact: true }).click();
    await dialog.getByRole('button',{name:'table-member',exact:true}).click();
    const memberDialog = dialog.getByRole('region',{name:'table-member 权限'});
    await memberDialog.getByRole('button',{name:'项目与工具'}).click();
    await memberDialog.getByRole('button',{name:'编辑',exact:true}).click();
    const projectRow = memberDialog.getByRole('table',{name:'项目与工具权限'}).getByRole('row').filter({hasText:project.name});
    await projectRow.getByLabel('项目权限级别').selectOption('write');
    await projectRow.getByRole('checkbox',{name:'Codex',exact:true}).check();
    await projectRow.getByRole('checkbox',{name:'Terminal',exact:true}).check();
    await memberDialog.getByRole('button',{name:'保存项目权限'}).click();
    await expect.poll(async () => (await (await page.request.get(`/api/projects/${project.id}/access`)).json()).access.find((row: { user_id: string }) => row.user_id === member.id)?.session_clients).toEqual(['codex']);
    await page.screenshot({ path: testInfo.outputPath('session-client-permissions.png') });
    await nav.getByRole('button', { name: '用户监控', exact: true }).click();
    await expect(dialog.getByRole('button', { name: `展开用户 ${admin.username}` })).toBeVisible();
    await dialog.getByRole('button', { name: `展开用户 ${admin.username}` }).click();
    await dialog.getByRole('button', { name: `展开项目 ${project.name}` }).click();
    await expect(dialog.getByText('表格会话 1', { exact: true })).toBeVisible();
    const sessionTable = dialog.getByRole('table', { name: '会话监控' });
    for (const [index, id] of sessionIds.entries()) {
      expect((await page.request.delete(`/api/sessions/${id}`)).ok()).toBeTruthy();
      const savedTab = sessionTable.getByRole('row').filter({ hasText: `表格会话 ${index + 1}` });
      await expect(savedTab.getByText('已取消', { exact: true })).toBeVisible();
      await expect(savedTab.getByText('进程数未采样', { exact: true })).toBeVisible();
    }
    await expect(dialog.getByRole('switch', { name: '显示最近已结束会话' })).toHaveAttribute('aria-checked', 'false');

    const userRow = dialog.getByRole('table', { name: '用户监控', exact: true }).getByRole('row').filter({ has: page.getByRole('button', { name: `收起用户 ${admin.username}` }) }).first();
    const height = (await userRow.boundingBox())?.height ?? 0;
    expect(height).toBeGreaterThan(20); expect(height).toBeLessThan(50);
    await page.screenshot({ path: testInfo.outputPath('compact-monitor-expanded.png') });
    await nav.getByRole('button', { name: '平台设置', exact: true }).click();
    for (const name of ['Agent 会话', '重启服务器']) await expect(dialog.getByRole('button', { name, exact: true })).toBeHidden();
    await expect(dialog.getByText('服务端口', { exact: true })).toBeHidden();
  } finally {
    db.close();
    for (const id of sessionIds) await page.request.delete(`/api/sessions/${id}`,{timeout:3000}).catch(()=>{});
  }
});

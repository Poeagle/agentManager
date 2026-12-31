import { expect, test } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const toolNames = ['File Explorer', 'Source Control', 'Session 历史', '定时任务', 'Skills'];

test('workspace tools remain available from the project directory and include unopened projects', async ({ page, browser }) => {
  const { needsSetup } = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBe(true);
  const { user } = await login.json();
  const projects = [];
  for (const [suffix, name] of [['a', 'Workspace Alpha'], ['b', 'Workspace Beta']]) {
    const path = join(process.cwd(), '.test-data', 'e2e', `global-tool-${suffix}`);
    const skillPath = join(path, '.agents', 'skills', `${suffix}-tool`);
    mkdirSync(skillPath, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'workspace-test', path]);
    writeFileSync(join(path, `${suffix}-file.txt`), `Project ${suffix} file`);
    writeFileSync(join(skillPath, 'SKILL.md'), `---\nname: Workspace skill ${suffix}\ndescription: Workspace fixture\n---\n# Instructions`);
    const response = await page.request.post('/api/projects', { data: { name, path } });
    expect(response.ok()).toBe(true);
    const { project } = await response.json();
    projects.push(project);
    expect((await page.request.post('/api/scheduled-tasks', { data: {
      project_id: project.id, name: `Workspace task ${suffix}`, prompt: 'Fixture', schedule_kind: 'daily',
      schedule_value: '09:00', timezone: 'UTC', target_type: 'new', new_mode: 'session', enabled: false,
    } })).ok()).toBe(true);
    expect((await page.request.post(`/api/knowledge/revisions?scope=project&project_id=${project.id}`, { data: {
      kind: 'memory', operation: 'write', item_id: 'workspace-memory', request_id: `workspace-${suffix}`,
      base_revision: 0, title: `Workspace memory ${suffix}`, description: 'Fixture', content: `Body from ${name}`, reason: 'Fixture',
    } })).ok()).toBe(true);
  }
  const [alpha, beta] = projects;
  for (let index = 1; index <= 9; index++) {
    const path = join(process.cwd(), '.test-data', 'e2e', `picker-project-${index}`);
    mkdirSync(path, { recursive: true });
    expect((await page.request.post('/api/projects', { data: { name: 'Workspace example', path } })).ok()).toBe(true);
  }
  const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db = new Database(join(process.cwd(), '.test-data', 'e2e', 'agentmanager.db'));
  try {
    const insert = db.prepare(`INSERT INTO sessions(id, project_id, task, status, mode, cli_type, created_by_user_id)
      VALUES (?, ?, ?, 'completed', 'session', 'codex', ?)`);
    insert.run('global-tool-history-a', alpha.id, 'Workspace history a', user.id);
    insert.run('global-tool-history-b', beta.id, 'Workspace history b', user.id);
  } finally { db.close(); }
  const member = { username: 'global-tool-reader', password: 'test-password' };
  const createdMember = await page.request.post('/api/users', { data: { ...member, can_create_projects: true } });
  expect(createdMember.ok()).toBe(true);
  const { user: reader } = await createdMember.json();
  expect((await page.request.put(`/api/projects/${alpha.id}/access/${reader.id}`, {
    data: { access_level: 'read', can_session: false, can_terminal: false, session_clients: [] },
  })).ok()).toBe(true);
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.request.put('/api/user-state/app', { data: { value: {
    projectTabs: [{ projectId: alpha.id, projectName: alpha.name }], activeTab: `project-${alpha.id}`,
  } } });
  await page.goto('/');
  const header = page.getByRole('banner');
  await header.getByRole('button', { name: '项目列表', exact: true }).click();
  await expect(page.getByRole('table', { name: '项目列表', exact: true })).toBeVisible();
  for (const name of toolNames) await expect(header.getByRole('button', { name, exact: true })).toBeVisible({ timeout: 3500 });
  await header.getByRole('button', { name: 'Skills', exact: true }).click();
  const skills = page.getByRole('table', { name: 'Skills', exact: true });
  await expect(skills.getByRole('columnheader', { name: '所属项目' })).toBeVisible();
  await expect(skills.getByRole('row', { name: /Workspace skill a/ })).toContainText(alpha.name);
  await expect(skills.getByRole('row', { name: /Workspace skill b/ })).toContainText(beta.name);
  await page.getByRole('button', { name: '共享知识', exact: true }).click();
  const memories = page.getByRole('table', { name: '共享记忆' });
  await expect(memories.getByRole('row', { name: /Workspace memory a/ })).toContainText(alpha.name);
  const betaMemory = memories.getByRole('row', { name: /Workspace memory b/ });
  await expect(betaMemory).toContainText(beta.name);
  await betaMemory.getByRole('button', { name: '详情' }).click();
  await expect(page.getByRole('dialog', { name: 'Workspace memory b' })).toContainText(`Body from ${beta.name}`);
  await page.getByRole('button', { name: '关闭Workspace memory b' }).click();

  let releaseHistory!: () => void;
  const slowHistory = new Promise<void>(resolve => { releaseHistory = resolve; });
  const betaHistoryViews: Array<string | null> = [];
  const isBetaHistory = (url: URL) => url.pathname === '/api/sessions' && url.searchParams.get('project_id') === beta.id;
  await page.route(isBetaHistory, async route => {
    betaHistoryViews.push(new URL(route.request().url()).searchParams.get('view'));
    await slowHistory;
    await route.continue();
  });
  const history = page.getByRole('table', { name: '会话历史' });
  try {
    await header.getByRole('button', { name: 'Session 历史' }).click();
    await expect(history.getByRole('row', { name: /Workspace history a/ })).toContainText(alpha.name);
    await expect(page.getByText('正在加载其余项目…')).toBeVisible();
    await expect(history.getByRole('row', { name: /Workspace history b/ })).toHaveCount(0);
  } finally {
    releaseHistory();
  }
  await expect(history.getByRole('row', { name: /Workspace history b/ })).toContainText(beta.name);
  await expect(page.getByText('正在加载其余项目…')).toHaveCount(0);
  await page.getByRole('button', { name: '刷新', exact: true }).click();
  await expect.poll(() => betaHistoryViews.length).toBeGreaterThanOrEqual(2);
  expect(new Set(betaHistoryViews)).toEqual(new Set(['summary']));
  await page.unroute(isBetaHistory);
  await header.getByRole('button', { name: '定时任务' }).click();
  const schedules = page.getByRole('table', { name: '定时任务列表' });
  await expect(schedules.getByRole('row', { name: /Workspace task a/ })).toContainText(alpha.name);
  await expect(schedules.getByRole('row', { name: /Workspace task b/ })).toContainText(beta.name);
  await header.getByRole('button', { name: 'Source Control' }).click();
  const projectPicker = page.getByRole('button', { name: '切换项目', exact: true });
  const projectSearch = page.getByRole('combobox', { name: '搜索项目' });
  const projectOptions = page.getByRole('listbox', { name: '我创建的项目' });
  await expect(projectPicker).toHaveText(alpha.name);
  await projectPicker.click();
  await expect(projectSearch).toBeFocused();
  await expect(projectOptions.getByRole('option', { name: alpha.name })).toHaveAttribute('aria-selected', 'true');
  await projectSearch.fill('does-not-exist');
  await expect(page.getByRole('status').filter({ hasText: '没有匹配的项目' })).toBeVisible();
  await projectSearch.fill('GLOBAL-TOOL-B');
  await expect(projectOptions.getByRole('option')).toHaveCount(1);
  await projectSearch.press('ArrowDown');
  await projectSearch.press('Enter');
  await expect(projectPicker).toHaveText(beta.name);
  await expect(projectPicker).toBeFocused();
  await expect(projectSearch).toHaveCount(0);
  await expect(page.getByText('b-file.txt', { exact: true }).first()).toBeVisible();

  await header.getByRole('button', { name: 'File Explorer', exact: true }).click();
  const tree = page.getByRole('complementary', { name: '项目文件树' });
  await expect(projectPicker).toHaveText(beta.name);
  await expect(tree.getByRole('button', { name: 'b-file.txt', exact: true })).toBeVisible();
  const directoryPath = page.getByRole('textbox', { name: '当前目录路径' });
  const directorySort = page.getByRole('combobox', { name: '文件排序' });
  await expect(directoryPath).toHaveValue(beta.path);
  const [pickerBox, pathBox, sortBox] = await Promise.all([
    projectPicker.boundingBox(), directoryPath.boundingBox(), directorySort.boundingBox(),
  ]);
  expect(pickerBox!.x).toBeLessThan(pathBox!.x);
  for (const control of [pathBox!, sortBox!]) {
    expect(Math.abs(pickerBox!.y + pickerBox!.height / 2 - control.y - control.height / 2)).toBeLessThan(2);
  }
  await expect(page.getByRole('navigation', { name: '项目导航' }).getByRole('button', { name: beta.name, exact: true })).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 720 });
  await expect(directoryPath).toBeInViewport({ ratio: 1 });
  const moreActions = page.getByRole('button', { name: '更多文件操作' });
  await expect(moreActions).toBeInViewport({ ratio: 1 });
  await moreActions.click();
  await expect(directorySort).toBeVisible();
  await moreActions.press('Escape');
  await expect(directorySort).toBeHidden();
  await projectPicker.click();
  const exampleOptions = projectOptions.getByRole('option', { name: 'Workspace example', exact: true });
  await expect(exampleOptions).toHaveCount(9);
  await expect(exampleOptions.first()).toHaveAccessibleDescription(/picker-project-1$/);
  expect(await projectOptions.evaluate(list => list.scrollHeight > list.clientHeight)).toBe(true);
  await expect(projectOptions).toBeInViewport({ ratio: 1 });
  await projectSearch.fill('alpha');
  const option = projectOptions.getByRole('option', { name: alpha.name });
  await expect(option).toBeInViewport({ ratio: 1 });
  await projectSearch.press('Escape');
  await expect(projectPicker).toHaveText(beta.name);
  await expect(projectPicker).toBeFocused();
  await projectPicker.click();
  await expect(projectSearch).toHaveValue('');
  await option.click();
  await expect(projectPicker).toHaveText(alpha.name);
  await expect(tree.getByRole('button', { name: 'a-file.txt', exact: true })).toBeVisible();

  const context = await browser.newContext({ baseURL: new URL(page.url()).origin });
  try {
    const visitor = await context.newPage();
    await visitor.request.post('/api/auth/login', { data: member });
    await visitor.goto('/');
    await visitor.getByRole('banner').getByRole('button', { name: 'Skills' }).click();
    // Workspace tools list projects created by this user. The API separately honors explicit read grants.
    const granted = await visitor.request.get('/api/skills/workspace',{params:{project_ids:[alpha.id,beta.id].join(',')}});
    expect(granted.ok()).toBe(true);
    const catalog = await granted.json();
    expect(catalog.projects[0].project_id).toBe(alpha.id);
    expect(JSON.stringify(catalog.projects[0].data)).toContain('Workspace skill a');
    expect(catalog.projects[1]).toEqual({project_id:beta.id,error:404});
    const library = visitor.getByRole('table', { name: 'Skills' });
    await expect(library.getByRole('row', { name: /agent-docs/ })).toBeVisible();
    await expect(library.getByRole('row', { name: /Workspace skill a/ })).toHaveCount(0);
    await expect(visitor.getByText('Workspace skill b', { exact: true })).toHaveCount(0);
    await expect(visitor.getByRole('banner').getByRole('button', { name: '项目授权' })).toHaveCount(0);
    const visitorHeader = visitor.getByRole('banner');
    const visitorPicker = visitor.getByRole('button', { name: '切换项目', exact: true });
    await visitorHeader.getByRole('button', { name: 'File Explorer', exact: true }).click();
    await expect(visitor.getByText('你还没有创建项目')).toBeVisible();
    await expect(visitorPicker).toHaveCount(0);

    const memberPath = join(process.cwd(), '.test-data', 'e2e', 'member-project');
    mkdirSync(memberPath, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'workspace-test', memberPath]);
    writeFileSync(join(memberPath, 'member-file.txt'), 'Member file');
    const createdProject = await visitor.request.post('/api/projects', { data: { name: 'Member Project', path: memberPath } });
    expect(createdProject.ok()).toBe(true);
    const { project: memberProject } = await createdProject.json();
    await visitor.evaluate(userId => localStorage.removeItem(`agentmanager-app-state-v2:${userId}`), reader.id);
    await visitor.request.put('/api/user-state/app', { data: { value: {
      projectTabs: [{ projectId: alpha.id, projectName: alpha.name }], activeTab: 'tool-explorer', toolProjectId: alpha.id,
    } } });
    await visitor.reload();
    const ownedProjects = visitor.getByRole('listbox', { name: '我创建的项目' });
    for (const tool of ['File Explorer', 'Source Control']) {
      await visitorHeader.getByRole('button', { name: tool, exact: true }).click();
      await expect(visitorPicker).toHaveText(memberProject.name);
      await visitorPicker.click();
      await expect(ownedProjects.getByRole('option')).toHaveCount(1);
      await expect(ownedProjects.getByRole('option', { name: memberProject.name })).toBeVisible();
      await visitor.getByRole('combobox', { name: '搜索项目' }).press('Escape');
    }
    await page.reload();
    await header.getByRole('button', { name: '工作区工具', exact: true }).click();
    await header.getByRole('button', { name: 'File Explorer', exact: true }).click();
    await projectPicker.click();
    await projectSearch.fill(memberProject.name);
    await expect(projectOptions.getByRole('option')).toHaveCount(0);
  } finally { await context.close(); }
});

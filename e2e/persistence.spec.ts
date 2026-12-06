import { expect, test } from '@playwright/test';
import { join } from 'path';
import { mkdirSync } from 'node:fs';

test('restores project and terminal agents from server state after browser storage is lost', async ({ page }) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', display_name: 'E2E Admin', password: 'test-password' },
  });
  expect(auth.ok()).toBeTruthy();

  const projectPath = join(process.cwd(), '.test-data', 'e2e', 'persistence-project');
  const projectResponse = await page.request.post('/api/projects', {
    data: { name: 'Persistence Project', path: projectPath },
  });
  expect(projectResponse.ok()).toBeTruthy();
  const { project } = await projectResponse.json();

  const sessionResponse = await page.request.post('/api/sessions', {
    data: { project_path: projectPath, project_id: project.id, mode: 'terminal' },
  });
  expect(sessionResponse.ok()).toBeTruthy();
  const { session } = await sessionResponse.json();

  // Seed saved state before mounting the dashboard so its persistence cannot overwrite the fixture.
  expect((await page.request.put('/api/settings', {
    data: { settings: { statusline_prompted: 'true' } },
  })).ok()).toBeTruthy();

  expect((await page.request.put('/api/user-state/app', {
    data: {
      value: {
        projectTabs: [{ projectId: project.id, projectName: project.name, customName: 'Durable Project Agent' }],
        activeTab: `project-${project.id}`,
      },
    },
  })).ok()).toBeTruthy();
  expect((await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`, {
    data: {
      value: {
        terminalLabels: { [session.id]: 'persistent-test1' },
        terminalInstances: [{ id: session.id, label: 'Terminal 1', customLabel: 'persistent-test1' }],
        activeTerminalId: session.id,
        hiddenSessionIds: [],
        explorerInstances: [],
      },
    },
  })).ok()).toBeTruthy();

  await page.goto('/');
  await expect(page.getByText('Durable Project Agent', { exact: true })).toBeVisible();
  await expect(page.getByText('persistent-test1', { exact: true }).first()).toBeVisible();
  await page.evaluate(() => localStorage.clear());
  await page.reload();

  await expect(page.getByText('Durable Project Agent', { exact: true })).toBeVisible();
  await expect(page.getByText('persistent-test1', { exact: true }).first()).toBeVisible();

  // A second reload proves the first hydration was not a one-off local cache hit.
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(page.getByText('persistent-test1', { exact: true }).first()).toBeVisible();

  const stateResponse = await page.request.get('/api/user-state');
  const { state } = await stateResponse.json();
  expect(state.app.activeTab).toBe(`project-${project.id}`);
  expect(state[`project:${project.id}`].activeTerminalId).toBe(session.id);
});


test('reopening a project restores a agent name saved while that project was closed', async ({ page }) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  })).ok()).toBe(true);
  const path = join(process.cwd(), '.test-data', 'e2e', 'workspace-reopen');
  mkdirSync(path, { recursive: true });
  const { project } = await (await page.request.post('/api/projects', {
    data: { name: 'Workspace Reopen', path },
  })).json();
  const { session } = await (await page.request.post('/api/sessions', {
    data: { project_id: project.id, project_path: path, mode: 'terminal' },
  })).json();
  expect((await page.request.delete(`/api/sessions/${session.id}`)).ok()).toBe(true);

  const stateUrl = `/api/user-state/${encodeURIComponent(`project:${project.id}`)}`;
  const saveTabName = async (name: string) => {
    expect((await page.request.put(stateUrl, { data: { value: {
      terminalInstances: [{ id: session.id, label: 'Terminal', customLabel: name }],
      terminalLabels: { [session.id]: name },
      activeTerminalId: session.id,
      hiddenSessionIds: [],
    } } })).ok()).toBe(true);
  };
  await saveTabName('Original saved agent');
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.request.put('/api/user-state/app', { data: { value: {
    projectTabs: [{ projectId: project.id, projectName: project.name }],
    activeTab: `project-${project.id}`,
  } } });

  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Original saved agent', exact: true })).toBeVisible();
  await page.getByTitle('关闭项目').click();
  const projects = page.getByRole('table', { name: '项目列表' });
  await expect(page.getByRole('button', { name: 'Original saved agent', exact: true })).toBeHidden();
  await page.getByRole('button', { name: 'Projects', exact: true }).click();
  await expect(projects).toBeHidden();
  await expect(page.getByText('暂无打开的项目，点击顶部的「项目列表」选择项目。')).toBeVisible();
  await page.getByRole('button', { name: '项目列表', exact: true }).click();
  await expect(projects).toBeVisible();
  await saveTabName('Updated saved agent');
  await projects.getByRole('button', { name: project.name, exact: true }).click();
  await expect(page.getByRole('button', { name: 'Updated saved agent', exact: true })).toBeVisible();
});

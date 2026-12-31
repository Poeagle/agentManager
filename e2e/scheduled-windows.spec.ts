import { expect, test } from './settings-fixture';
import { mkdirSync } from 'node:fs';
import { join } from 'path';

test('aligns host telemetry and separates scheduled task display from daily window settings', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1800, height: 1000 });
  // Dependency warming or concurrent source edits must not reload the page
  // and discard the unsaved editor while checking its layout.
  await page.routeWebSocket((url) => url.port === (process.env.E2E_UI_PORT || '43111') && url.pathname === '/', () => {});
  const status = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  })).ok()).toBeTruthy();
  await page.route('**/api/agent-quota/codex', (route) => route.fulfill({ json: { quota: {
    usedPercent: 42, remainingPercent: 58, windowDurationMins: 10080,
    resetsAt: 1792202400, planType: 'pro', checkedAt: '2026-10-13T08:00:00Z',
  } } }));
  const projectPath = join(process.cwd(), '.test-data', 'e2e', 'scheduled-windows-project');
  mkdirSync(projectPath, { recursive: true });
  const created = await page.request.post('/api/projects', { data: {
    name: 'Scheduling Project', path: projectPath,
  } });
  expect(created.ok()).toBeTruthy();
  const { project } = await created.json();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true', app_theme: 'light' } } });
  await page.request.put('/api/user-state/app', { data: { value: {
    projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}`,
  } } });
  // A pending cleanup reminder previously covered the new-task action.
  await page.route('**/api/notifications',route=>route.fulfill({json:{
    notifications:[{id:1,session_id:'previous',source_id:'tab:deletion-failed',kind:'error',
      title:'agent 清理失败',state:'pending',read_at:null,muted:false}],
    unread:1,pending:1,through_id:1,unread_by_project:{},unread_by_session:{},preferences:{muted_project_ids:[]},
  }}));
  await page.goto('/');
  const resource = page.getByLabel('部署服务器资源', { exact: true });
  await expect(resource.getByText('CPU')).toBeVisible();
  const monitor = page.getByTitle('My account', { exact: true });
  const [left, right] = await Promise.all([resource.boundingBox(), monitor.boundingBox()]);
  expect(left!.height).toBe(24);
  expect(left!.y).toBe(right!.y);
  expect(left!.x + left!.width).toBeLessThan(right!.x);
  await page.getByTitle('定时任务', { exact: true }).click();
  await expect(page.getByLabel('定时任务展示', { exact: true })).toBeVisible();
  await expect(page.getByLabel('定时任务设置', { exact: true })).toHaveCount(0);
  await expect(page.getByRole('button',{name:'agent 清理失败'})).toBeVisible();
  await page.getByRole('button', { name: '新建任务', exact: true }).click();
  await expect(page.getByRole('dialog',{name:'新建定时任务'})).toBeVisible();
  await page.getByRole('dialog', { name: '新建定时任务' }).getByRole('combobox', { name: '所属项目', exact: true }).selectOption(project.id);
  await page.getByRole('textbox', { name:'任务名称', exact: true }).fill('定时 JIRA BUG 修复');
  await page.getByLabel('时区', { exact: true }).fill('Asia/Shanghai');
  await page.getByLabel('执行周期').selectOption('interval');
  await page.getByText('执行条件 · 无限制').click();
  await page.getByRole('button', {name:'仅在 09:00–18:00 执行'}).click();
  await page.getByLabel('每次开始条件 1时间', { exact: true }).fill('09:00');
  await page.getByLabel('每天停止条件 1时间', { exact: true }).fill('18:00');
  await page.getByLabel('执行间隔', { exact: true }).fill('30');
  await expect(page.getByRole('tab', { name: '执行记录' })).toHaveCount(0);
  await page.getByRole('button', { name: '创建任务', exact: true }).click();
  const prompt = page.getByRole('textbox', { name: '提示词' });
  await expect(prompt).toBeFocused();
  await prompt.fill('检查最新 JIRA BUG，继续当前修复工作。');
  await page.getByRole('button',{name:'应用',exact:true}).click();
  await expect(page.getByRole('button',{name:'编辑提示词'})).toBeVisible();
  await page.getByText('任务截止 · 无限制').click();
  await page.getByRole('button', { name: '添加停止条件' }).click();
  await page.getByLabel('停止条件 1', { exact: true }).selectOption({ label: '成功派发达到' });
  await page.getByLabel('成功派发次数', { exact: true }).fill('2');
  await page.getByLabel('启用', { exact: true }).uncheck();
  const editor = page.getByRole('dialog',{name:'新建定时任务'});
  const bounds = (await editor.boundingBox())!;
  expect(Math.abs(bounds.x + bounds.width / 2 - 900)).toBeLessThan(2);
  await page.screenshot({ path: testInfo.outputPath('schedule-settings.png') });
  await page.getByRole('button', { name: '创建任务', exact: true }).click();
  await expect(page.getByLabel('定时任务展示', { exact: true })).toBeVisible();
  await expect(page.getByRole('table', { name: '定时任务列表' }).getByText('每天 09:00–18:00 · 每 30 分钟')).toBeVisible();
  const taskList = page.getByLabel('定时任务展示', { exact: true });
  const tableBounds = await taskList.getByRole('table', { name: '定时任务列表' }).boundingBox();
  const listBounds = await taskList.boundingBox();
  expect(Math.abs(tableBounds!.width - listBounds!.width)).toBeLessThan(4);
  const { tasks } = await (await page.request.get(`/api/scheduled-tasks?view=full&project_id=${project.id}`)).json();
  expect(tasks[0]).toMatchObject({ daily_start_time: null, daily_end_time: null, schedule_value: '30', enabled: 0,
    start_conditions: { operator: 'and', conditions: [{ type: 'time_after', value: '09:00' }] },
    daily_stop_conditions: { operator: 'or', conditions: [{ type: 'time_after', value: '18:00' }] },
    condition_unmet_policy: 'skip', max_successful_runs: 2,
  });
  await page.screenshot({ path: testInfo.outputPath('schedule-list.png') });
  await expect(page.getByLabel('任务运行情况', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: '查看任务 定时 JIRA BUG 修复', exact: true }).click();
  await expect(page.getByLabel('每次开始条件 1时间', { exact: true })).toHaveValue('09:00');
  await expect(page.getByLabel('每天停止条件 1时间', { exact: true })).toHaveValue('18:00');
  await expect(page.getByLabel('执行间隔', { exact: true })).toHaveValue('30');
  const save = page.getByRole('button', { name: '保存更改', exact: true });
  await expect(save).toHaveCount(1);
  const dialog = page.getByRole('dialog', { name: '编辑定时任务' });
  await page.route(`**/api/scheduled-tasks/${tasks[0].id}/runs?view=full`, route => route.fulfill({ json: { runs: [
    { id: 'scheduled', trigger: 'scheduled', started_at: '2026-12-09T00:00:03Z', status: 'queued' },
    { id: 'manual', trigger: 'manual', started_at: '2026-12-08T00:00:00Z', status: 'skipped', error: '目标 agent 正在执行' },
  ] } }));
  const button = (name: string) => dialog.getByRole('button', { name, exact: true });
  await button('每次开始条件组合方式').click();
  for (let i = 2; i <= 4; i++) {
    await button('每次开始条件添加分组').click();
    await button(`每次开始条件 ${i}分组添加条件`).click();
    await dialog.getByLabel(`每次开始条件 ${i}分组 2`, { exact: true }).selectOption('weekday');
  }
  const group = dialog.getByRole('region', { name: '每次开始条件 2分组', exact: true });
  await expect(button('每次开始条件 2分组连接方式')).toHaveText('且');
  await expect(dialog.getByRole('button', { name: '每次开始条件连接方式' })).toHaveText(['或', '或', '或']);
  const fields = await group.getByRole('combobox').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
  expect(Math.max(...fields) - Math.min(...fields)).toBeLessThan(2);
  await dialog.screenshot({ path: testInfo.outputPath('settings.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await group.scrollIntoViewIfNeeded();
  expect(await group.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await dialog.screenshot({ path: testInfo.outputPath('mobile.png') });
  for (const name of ['基本设置', '执行记录']) {
    await dialog.getByRole('tab', { name }).click();
    expect(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  }
  await expect(dialog.getByLabel('任务运行情况')).toBeVisible();
  await page.setViewportSize({ width: 900, height: 600 });
  await expect(dialog.getByText('目标 agent 正在执行')).toBeVisible();
  await dialog.screenshot({ path: testInfo.outputPath('runs.png') });
  await dialog.getByRole('tab', { name: '基本设置' }).click();
  await dialog.getByRole('button',{name:'编辑提示词'}).click();
  await expect(prompt).toHaveValue('检查最新 JIRA BUG，继续当前修复工作。');
  await page.keyboard.press('Escape');
  await dialog.screenshot({ path: testInfo.outputPath('prompt.png') });
  await expect(save).toBeVisible();
  await page.setViewportSize({ width: 1800, height: 1000 });
  await page.getByRole('dialog',{name:'编辑定时任务'}).getByRole('button',{name:'关闭编辑定时任务'}).click();
  await page.getByRole('button', { name: '项目列表', exact: true }).click();
  const projectHeader = page.locator('.page-content.sticky').filter({ has: page.getByRole('heading', { name: '项目', exact: true }) });
  await expect(projectHeader).toBeVisible();
  const availableWidth = await projectHeader.locator('..').evaluate(node => node.clientWidth);
  expect(Math.abs((await projectHeader.boundingBox())!.width - availableWidth)).toBeLessThan(4);
  await page.getByTitle('My account', { exact: true }).click();
  const platform = page.getByRole('dialog', { name: '平台管理', exact: true });
  await expect(platform).toBeVisible();
  const platformBounds = (await platform.boundingBox())!;
  expect(platformBounds.width).toBeLessThanOrEqual(1752);
  expect(Math.abs(platformBounds.x + platformBounds.width / 2 - 900)).toBeLessThan(2);
  await platform.getByRole('button', { name: '平台设置', exact: true }).click();
  const settingsContent = platform.locator('.settings-panel-content');
  await expect(settingsContent).toBeVisible();
  expect((await settingsContent.boundingBox())!.width).toBeGreaterThan(900);
  await expect(platform.getByRole('button', { name: '服务器', exact: true })).toHaveCount(0);
  await expect(platform.getByLabel('内存使用率阈值（%）', { exact: true })).toHaveCount(0);
  await platform.getByRole('button', { name: '外观', exact: true }).click();
  await expect(platform.getByLabel('应用字体大小', { exact: true })).toBeVisible();
  expect(await settingsContent.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath('compact-settings.png') });
});

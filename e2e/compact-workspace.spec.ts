import {seedConversation} from './session-fixture';
import { backFromChat, touchScreen } from './phone-touch';
import { expect, test, type Locator } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

async function expectAgentOrder(row: Locator) {
  const signal = (await row.locator('.workspace-tab-signal').boundingBox())!;
  const title = (await row.locator('.workspace-tab-button > :is(.truncate, input)').boundingBox())!;
  const icon = (await row.locator('.workspace-tab-icon').boundingBox())!;
  expect(signal.x + signal.width).toBeLessThan(title.x);
  expect(title.width).toBeGreaterThan(0);
  expect(icon.x - title.x - title.width).toBeGreaterThanOrEqual(2);
  expect(icon.x - title.x - title.width).toBeLessThanOrEqual(5);
  return icon;
}

test('compact workspace preserves readable labels, activity details and keyboard controls', async ({page}, testInfo) => {
  await page.setViewportSize({width:1440,height:900});
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {data:{username:'e2e-admin',password:'test-password'}});
  expect(auth.ok()).toBeTruthy();
  const {user} = await auth.json();
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  const projects: Array<{id:string;name:string}> = [];
  const schedules:string[]=[];
  try {
  for (const name of ['dolphindb_manager','backuprestore','octoally-app','xeleQuote','modulepublish']) {
    const path = join(process.cwd(),'.test-data','e2e','compact',name);
    mkdirSync(path,{recursive:true});
    const response = await page.request.post('/api/projects',{data:{name,path}});
    expect(response.ok()).toBeTruthy(); projects.push((await response.json()).project);
  }
  const require = createRequire(import.meta.url);
  const Database = require('../server/node_modules/better-sqlite3');
  const db = new Database(join(process.cwd(),'.test-data','e2e','agentmanager.db'));
  const labels = ['jira','UI','数据运维','元数据问题修复与数据完整性回归验证','设计文档','日志','starfish','英文文档',
    ...Array.from({ length: 28 }, (_, index) => `并行任务 ${index + 1}`)];
  const now = new Date().toISOString();
  // Native CLI processes are unnecessary for checking saved workspace navigation.
  try {
    const environment = db.prepare('INSERT INTO agent_environments (id, agent_id, name, kind, config, allowed_user_ids) VALUES (?, ?, ?, ?, ?, ?)');
    environment.run('native', 'codex', '本机账号', 'native', '{}', null);
    environment.run('account:review', 'codex', '界面审查账号', 'account', JSON.stringify({
      username: 'review', port: 22, identityFile: '', codexCommand: 'codex', codexHome: '',
    }), JSON.stringify([user.id]));
    for (const [index,label] of labels.entries()) db.prepare(`INSERT INTO sessions
      (id,project_id,task,status,mode,cli_type,created_by_user_id,created_at,updated_at,completed_at)
      VALUES (?,? ,? ,?,'session',?,?,?, ?,?)`)
      .run(`compact-${index}`,projects[0].id,label,index===2?'failed':'completed',index%2?'claude':'codex',user.id,now,now,now);
    db.prepare('UPDATE sessions SET cli_type=?, agent_environment_id=? WHERE id=?')
      .run('codex', 'account:review', 'compact-23');
    db.prepare(`INSERT INTO sessions
      (id,project_id,task,status,mode,cli_type,created_by_user_id,created_at,updated_at,completed_at)
      VALUES (?, ?, ?, 'completed', 'session', 'claude', ?, ?, ?, ?)`)
      .run('compact-backup',projects[1].id,'备份验证',user.id,now,now,now);
  } finally {db.close();}
  const schedule = await page.request.post('/api/scheduled-tasks', { data: {
    project_id: projects[0].id, target_type: 'existing', target_session_id: 'compact-23',
    name: '会话绑定验证', prompt: 'fixture', schedule_kind: 'interval', schedule_value: '60', timezone: 'UTC', enabled: false,
  } });
  expect(schedule.ok()).toBeTruthy();
  schedules.push((await schedule.json()).task.id);
  const secondSchedule = await page.request.post('/api/scheduled-tasks', { data: {
    project_id: projects[0].id, target_type: 'existing', target_session_id: 'compact-23',
    name: '同一 agent 的停用任务', prompt: 'fixture', schedule_kind: 'interval', schedule_value: '60', timezone: 'UTC', enabled: false,
  } });
  expect(secondSchedule.ok()).toBeTruthy();
  schedules.push((await secondSchedule.json()).task.id);
  await page.request.put('/api/user-state/app',{data:{value:{projectTabs:projects.map(project=>({projectId:project.id,projectName:project.name})),activeTab:`project-${projects[0].id}`}}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${projects[0].id}`)}`,{data:{value:{
    activeMode:'terminal',terminalInstances:labels.map((label,index)=>({id:`compact-${index}`,label,customLabel:label})),
    terminalLabels:Object.fromEntries(labels.map((label,index)=>[`compact-${index}`,label])),activeTerminalId:'compact-0',explorerInstances:[],hiddenSessionIds:[],
  }}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${projects[1].id}`)}`,{data:{value:{
    activeMode:'terminal',terminalInstances:[{id:'compact-backup',label:'备份验证',customLabel:'备份验证'}],
    terminalLabels:{'compact-backup':'备份验证'},activeTerminalId:'compact-backup',explorerInstances:[],hiddenSessionIds:[],
  }}});
  const projectHistoryRequests = new Set<string>();
  page.on('request', request => {
    const url = new URL(request.url());
    const projectId = url.searchParams.get('project_id');
    if (request.method() === 'GET' && url.pathname === '/api/sessions' && projectId) {
      projectHistoryRequests.add(projectId);
    }
  });
  let holdSummary!: () => void;
  let holdEnrichment!: () => void;
  const summaryGate = new Promise<void>(resolve => { holdSummary = resolve; });
  const enrichmentGate = new Promise<void>(resolve => { holdEnrichment = resolve; });
  let requestedEnrichment = false;
  let hiddenHomeRequests = 0;
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/git/status' && url.searchParams.get('path')?.endsWith('/modulepublish')) hiddenHomeRequests++;
  });
  const isSessionList = (url: URL) => url.pathname === '/api/sessions';
  await page.route(isSessionList, async route => {
    const url = new URL(route.request().url());
    if (route.request().method() === 'GET') {
      if (url.searchParams.get('view') === 'summary') {
        await summaryGate;
      } else {
        requestedEnrichment = true;
        await enrichmentGate;
      }
    }
    await route.continue();
  });
  await page.route('**/api/notifications', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), unread: 13,
      unread_by_session: { 'compact-3': 12, 'compact-6': 1 } } });
  });
  await page.goto('/');
  await expect(page).toHaveTitle('Agents');
  await expect(page.getByRole('heading',{name:'Agents',exact:true})).toBeVisible();
  const header = page.locator('.workspace-header');
  const projectTabs = page.getByRole('navigation',{name:'项目导航'});
  const firstBranch = projectTabs.locator('.workspace-project-item').filter({has:page.getByRole('button',{name:/^dolphindb_manager(?: \d+ 条未读通知)?$/})});
  const sessions = firstBranch.getByRole('navigation',{name:'agent 列表'});
  await expect(sessions.getByRole('button',{name:'jira',exact:true})).toBeVisible();
  const inactiveCodexTab = sessions.locator('[data-session-id="compact-4"]');
  try {
    await expect(inactiveCodexTab).toBeVisible();
    await expect(inactiveCodexTab.locator('svg.workspace-tab-icon')).toHaveCount(0);
    holdSummary();
    await expect(inactiveCodexTab.locator('svg.workspace-tab-icon[clip-rule="evenodd"]')).toBeVisible();
    await expect.poll(() => requestedEnrichment).toBe(true);
    expect(hiddenHomeRequests).toBe(0);
  } finally {
    holdSummary();
    holdEnrichment();
  }
  expect((await header.boundingBox())!.height).toBe(32);
  const projectRows = projectTabs.locator('.workspace-project-row');
  const activeName = projectTabs.getByText('dolphindb_manager', { exact: true });
  const inactiveName = projectTabs.getByText('backuprestore', { exact: true });
  const lightProjectColor = 'rgb(166, 56, 29)';
  await expect(activeName).toHaveCSS('color', lightProjectColor);
  await expect(inactiveName).toHaveCSS('color', lightProjectColor);
  await expect(projectRows.getByRole('img')).toHaveCount(0);
  expect((await activeName.boundingBox())!.x).toBe((await inactiveName.boundingBox())!.x);
  // Fractional overflow can trigger ellipsis even when the integer scrollWidth fits.
  expect(await activeName.evaluate(label => {
    const text = document.createRange();
    text.selectNodeContents(label);
    return text.getBoundingClientRect().width <= label.getBoundingClientRect().width;
  })).toBe(true);
  const projectClip = { x: 0, y: 32, width: 232, height: 326 };
  await page.screenshot({ path: testInfo.outputPath('project-names.png'), clip: projectClip });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'midnight'; });
  await expect(activeName).toHaveCSS('color', 'rgb(244, 239, 229)');
  await expect(inactiveName).not.toHaveCSS('color', lightProjectColor);
  await page.screenshot({ path: testInfo.outputPath('project-names-dark.png'), clip: projectClip });
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  const searchToggle = projectTabs.getByRole('button', { name: '搜索 agent', exact: true });
  const desktopSearch = projectTabs.getByRole('searchbox', { name: '搜索 agent' });
  await expect(searchToggle).toHaveCount(1);
  const searchBounds = (await searchToggle.boundingBox())!;
  const superAgentView = projectTabs.getByRole('button', { name: 'SuperAgent', exact: true });
  await expect(superAgentView).toHaveAttribute('title', 'SuperAgent');
  await expect(superAgentView.locator('svg')).toHaveCSS('width', '14px');
  await expect(superAgentView.getByText('SuperAgent', { exact: true })).toBeVisible();
  const channelsBounds = (await superAgentView.boundingBox())!;
  expect(await superAgentView.evaluate(button => button.scrollWidth <= button.clientWidth)).toBe(true);
  expect(searchBounds.x).toBeGreaterThanOrEqual(channelsBounds.x + channelsBounds.width);
  expect(searchBounds.y + searchBounds.height / 2).toBe(channelsBounds.y + channelsBounds.height / 2);
  const firstProject = (await projectRows.nth(0).boundingBox())!;
  const secondProjectRow = (await projectRows.nth(1).boundingBox())!;
  expect(firstProject.x).toBe(secondProjectRow.x);
  expect(secondProjectRow.y).toBeGreaterThan(firstProject.y);
  const desktopCreate = firstBranch.getByRole('button', { name: '在 dolphindb_manager 新建 agent' });
  await expect(header.getByRole('button', { name: '新建 agent', exact: true })).toHaveCount(0);
  const createBounds = (await desktopCreate.boundingBox())!;
  const closeBounds = (await projectRows.nth(0).getByTitle('关闭项目').boundingBox())!;
  expect(closeBounds.x + closeBounds.width).toBeLessThanOrEqual(createBounds.x);
  expect(createBounds.y + createBounds.height / 2).toBe(firstProject.y + firstProject.height / 2);
  await desktopCreate.press('Enter');
  const desktopCreateDialog = page.getByRole('dialog', { name: '新建 agent · dolphindb_manager' });
  await expect(desktopCreateDialog).toBeVisible();
  const desktopMode = desktopCreateDialog.getByRole('combobox', { name: '选择打开方式' });
  await expect(desktopMode).toBeFocused();
  await expect(desktopCreateDialog.getByRole('radio')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(desktopCreateDialog).toHaveCount(0);
  await expect(desktopCreate).toBeFocused();
  const toolbar = page.getByRole('toolbar', { name: '项目工具栏' });
  const toolBounds = await Promise.all((await toolbar.getByRole('button').all()).map(button => button.boundingBox()));
  await expect(toolbar.getByRole('button', { name: '项目授权', exact: true })).toHaveCount(0);
  await expect(header.getByRole('button', { name: '恢复或接管会话' })).toHaveCount(0);
  expect(toolBounds).toHaveLength(6);
  expect(toolBounds.every(box => box?.y === toolBounds[0]?.y)).toBe(true);
  expect(toolBounds.at(-1)!.x).toBeGreaterThan(toolBounds[0]!.x);
  expect(toolBounds[0]!.y).toBeLessThan((await header.boundingBox())!.height);
  const sessionRows = sessions.locator('.workspace-tab');
  await expect(sessionRows).toHaveCount(5);
  expect((await sessionRows.first().boundingBox())!.x).toBeGreaterThan(firstProject.x);
  expect(secondProjectRow.y).toBeGreaterThan((await sessionRows.last().boundingBox())!.y);
  await firstBranch.getByRole('button',{name:'展开其余 31 个会话'}).click();
  await expect(sessionRows).toHaveCount(36);
  for (const [index, count] of [[3, 12], [6, 1]]) {
    const row = sessions.locator('[data-session-id="compact-' + index + '"]');
    const unread = row.locator('.notification-tab-count');
    await expect(unread).toHaveText(String(count));
    await expect(row.getByRole('button',{name:labels[index],exact:true})).toHaveAccessibleDescription(new RegExp(count + ' 条未读通知'));
    const icon = await expectAgentOrder(row);
    const badge = (await unread.boundingBox())!;
    expect(badge.x - icon.x - icon.width).toBeGreaterThanOrEqual(2);
    expect(badge.x - icon.x - icon.width).toBeLessThanOrEqual(5);
    const edge = await row.evaluate(node => node.querySelector('.workspace-session-badges')?.getBoundingClientRect().left
      ?? node.getBoundingClientRect().right);
    expect(badge.x + badge.width).toBeLessThan(edge);
    await row.hover();
    await expect(unread).toBeVisible();
    await expectAgentOrder(row);
    expect((await unread.boundingBox())!.x + badge.width).toBeLessThan((await row.locator('.workspace-tab-close').first().boundingBox())!.x);
    await page.mouse.move(700, 10);
  }
  await page.screenshot({path:testInfo.outputPath('session-unread.png'),clip:{x:0,y:0,width:232,height:268}});
  const scheduledRow = sessions.locator('[data-session-id="compact-23"]');
  const scheduledBadge = scheduledRow.getByRole('button', { name: /定时任务 · 并行任务 16/ });
  await expect(scheduledBadge).toHaveAccessibleName('启用全部定时任务 · 并行任务 16');
  const stoppedBackground = 'color(srgb 0.92451 0.822549 0.694118)';
  const enabledBackground = 'color(srgb 0.733333 0.865686 0.760784)';
  const projectRow = projectRows.first();
  const plus = projectRow.locator('.workspace-project-create svg');
  const right = (locator: Locator) => locator.evaluate(node => node.getBoundingClientRect().right);
  const plusEdge = await right(plus);
  expect(Math.abs(plusEdge - await right(scheduledBadge))).toBeLessThanOrEqual(1);
  await projectRow.hover();
  expect(await right(plus)).toBe(plusEdge);
  await page.mouse.move(700, 10);
  for (const label of [scheduledRow.locator('.workspace-session-account'), scheduledBadge]) {
    await expect(label).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  }
  const stoppedColor = 'rgb(155, 79, 8)';
  const enabledColor = 'rgb(21, 122, 69)';
  await expect(scheduledBadge).toHaveCSS('color', stoppedColor);
  await expect(scheduledRow.getByText('界面审查账号', { exact: true })).toBeVisible();
  await expect(scheduledRow.getByRole('button', { name: '并行任务 16', exact: true })).toHaveAccessibleDescription('账号：界面审查账号');
  const accountBounds = (await scheduledRow.getByText('界面审查账号', { exact: true }).boundingBox())!;
  const scheduledBounds = (await scheduledRow.getByText('定时', { exact: true }).boundingBox())!;
  expect(accountBounds.x + accountBounds.width).toBeLessThan(scheduledBounds.x);
  expect(accountBounds.y).toBe(scheduledBounds.y);
  await expect(sessions.getByRole('button', { name: 'jira', exact: true }).getByText('本机账号', { exact: true })).toBeVisible();
  await expect(sessions.getByText('定时', { exact: true })).toHaveCount(1);
  const scheduledTasksUrl = `/api/scheduled-tasks?view=full&project_id=${projects[0].id}`;
  const enabledStates = async () => {
    const { tasks } = await (await page.request.get(scheduledTasksUrl)).json();
    return tasks.map((task: { enabled: number }) => task.enabled).sort();
  };
  await scheduledRow.hover();
  const scheduledClose = (await scheduledRow.locator('.workspace-tab-close').last().boundingBox())!;
  expect(scheduledClose.x + scheduledClose.width).toBeLessThanOrEqual(scheduledBounds.x);
  await scheduledBadge.click();
  await expect(scheduledBadge).toHaveAccessibleName('停用全部定时任务 · 并行任务 16');
  await expect(scheduledBadge).toHaveCSS('color', enabledColor);
  expect(await enabledStates()).toEqual([1, 1]);
  await expect(sessions.getByRole('button', { name: 'jira', exact: true })).toHaveAttribute('aria-current', 'true');
  await expect(scheduledBadge).toBeEnabled();
  await scheduledBadge.press('Enter');
  await expect(scheduledBadge).toHaveCSS('color', stoppedColor);
  await expect(scheduledBadge).toBeFocused();
  expect(await enabledStates()).toEqual([0, 0]);
  await toolbar.getByRole('button', { name: '定时任务' }).click();
  const scheduleMenu = page.getByRole('button', { name: '会话绑定验证 的更多操作' });
  await scheduleMenu.click();
  await page.getByRole('menuitem', { name: '启用', exact: true }).click();
  await expect(scheduledBadge).toHaveAccessibleName('停用全部定时任务 · 并行任务 16');
  await expect(scheduledBadge).toHaveCSS('color', enabledColor);
  await scheduleMenu.click();
  await page.getByRole('menuitem', { name: '暂停', exact: true }).click();
  await expect(scheduledBadge).toHaveAccessibleName('启用全部定时任务 · 并行任务 16');
  await expect(scheduledBadge).toHaveCSS('color', stoppedColor);
  await toolbar.getByRole('button', { name: '对话', exact: true }).click();
  const firstRow = (await sessionRows.nth(0).boundingBox())!;
  const secondRow = (await sessionRows.nth(1).boundingBox())!;
  expect(firstRow.x).toBe(secondRow.x);
  expect(firstRow.height).toBe(24);
  expect(secondRow.y - firstRow.y - firstRow.height).toBe(1);
  const list = projectTabs.locator('.workspace-project-tabs');
  expect(await list.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
  await expect(list).toHaveCSS('scrollbar-width', 'none');
  const scrollStart = await list.evaluate(element => element.scrollTop);
  const direction = scrollStart > 0 ? -1 : 1;
  await list.hover();
  await page.mouse.wheel(0, direction * 100);
  await expect.poll(() => list.evaluate(element => element.scrollTop)).not.toBe(scrollStart);
  await list.evaluate((element, top) => { element.scrollTop = top; }, scrollStart);
  await expect(sessions.getByText('jira',{exact:true})).toHaveCSS('font-size','13px');
  await expect(activeName).toHaveCSS('font-size','13px');
  await expect(inactiveName).toHaveCSS('font-size','13px');
  await expect(activeName).toHaveCSS('font-weight','600');
  await expect(inactiveName).toHaveCSS('font-weight','600');
  for (const name of ['jira', 'UI', '并行任务 16']) {
    await expect(sessions.getByText(name, {exact:true})).toHaveCSS('font-weight', '500', {timeout:1500});
  }
  await expect(scheduledRow.locator('.workspace-session-account')).toHaveCSS('font-weight', '400');
  await expect(scheduledRow.getByText('界面审查账号',{exact:true})).toHaveCSS('font-size','11px');
  const rootSize = await page.evaluate(() => document.documentElement.style.getPropertyValue('--app-font-size'));
  await page.evaluate(() => document.documentElement.style.setProperty('--app-font-size', '20px'));
  await expect(activeName).toHaveCSS('font-size','16.25px');
  await expect(sessions.getByText('jira',{exact:true})).toHaveCSS('font-size','16.25px');
  await expect(scheduledRow.getByText('界面审查账号',{exact:true})).toHaveCSS('font-size','13.75px');
  await page.screenshot({path:testInfo.outputPath('workspace-large.png')});
  await page.evaluate(size => document.documentElement.style.setProperty('--app-font-size', size), rootSize);
  await expect(sessions.locator('.workspace-tab').first().locator('svg.workspace-tab-icon')).toBeVisible();
  await expect(sessions.getByText('jira',{exact:true})).toHaveAttribute('title',/最后活跃：/);
  await expect(activeName).toHaveAttribute('title',/最后活跃：/);
  await expect(sessions.locator('[data-session-id="compact-0"]').getByRole('img',{name:'已结束',exact:true})).toBeVisible();
  await expect(sessions.locator('[data-session-id="compact-2"]').getByRole('img',{name:'出错',exact:true})).toBeVisible();
  await expect(sessions.getByText(/· (刚刚|\d+[分时天])/)).toHaveCount(0);
  const tab = sessions.locator('.workspace-tab').first();
  const bounds = await tab.boundingBox();
  await expect(tab).toHaveCSS('background-color', 'rgb(234, 231, 223)');
  await sessionRows.nth(1).hover();
  await expect(sessionRows.nth(1)).toHaveCSS('background-color', 'rgb(242, 240, 234)');
  const badges = tab.locator('.workspace-session-badges');
  const badgeBounds = (await badges.boundingBox())!;
  expect(bounds!.x + bounds!.width - badgeBounds.x - badgeBounds.width).toBeLessThanOrEqual(6);
  const titleBounds = await tab.getByText('jira', {exact:true}).boundingBox();
  const tabIcon = await expectAgentOrder(tab);
  expect(tabIcon.x + tabIcon.width).toBeLessThan(badgeBounds.x);
  await tab.hover();
  expect(await tab.boundingBox()).toEqual(bounds);
  expect(await tab.getByText('jira', {exact:true}).boundingBox()).toEqual(titleBounds);
  await expect(badges).toBeHidden();
  const grant = tab.getByRole('button',{name:'授权 jira',exact:true});
  const close = tab.getByRole('button',{name:'关闭并永久删除 jira',exact:true});
  for (const action of [grant, close]) {
    await expect(action).toHaveCSS('opacity','1');
    await expect(action.locator('svg')).toHaveCSS('color','rgb(220, 38, 38)');
    await expect(action.locator('svg')).toHaveCSS('stroke-width','3px');
  }
  const grantBox = (await grant.boundingBox())!;
  expect(grantBox.x + grantBox.width).toBeLessThanOrEqual((await close.boundingBox())!.x);
  await page.mouse.move(700, 10);
  await expect(badges).toBeVisible();
  await expect(close).toHaveCSS('opacity','0');
  await tab.getByRole('button',{name:'jira',exact:true}).focus();
  await page.keyboard.press('Tab');
  await expect(grant).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(close).toBeFocused();
  await expect(close).toHaveCSS('opacity','1');
  await page.keyboard.press('Tab');
  await expect(sessions.getByRole('button',{name:'UI',exact:true})).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(sessions.getByRole('button',{name:'UI',exact:true}).locator('..')).toHaveAttribute('data-active','true');
  await sessions.getByRole('button',{name:'UI',exact:true}).dblclick();
  const rename = sessions.getByRole('textbox');
  await expect(rename).toBeVisible();
  await expectAgentOrder(sessions.locator('[data-session-id="compact-1"]'));
  const renamed = page.waitForResponse(response => {
    const request = response.request();
    return request.method() === 'PUT'
      && decodeURIComponent(new URL(response.url()).pathname) === `/api/user-state/project:${projects[0].id}`
      && request.postDataJSON().value?.terminalLabels?.['compact-1'] === '界面设计';
  });
  await rename.fill('界面设计'); await rename.press('Enter');
  await expect(sessions.getByRole('button',{name:'界面设计',exact:true})).toBeVisible();
  expect((await renamed).ok()).toBe(true);
  expect([...projectHistoryRequests]).toEqual([projects[0].id]);
  const secondHistory = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/api/sessions' && url.searchParams.get('project_id') === projects[1].id;
  });
  await searchToggle.click();
  await expect(desktopSearch).toBeFocused();
  await desktopSearch.fill('验证');
  expect((await secondHistory).ok()).toBe(true);
  await expect(projectRows.filter({visible:true})).toHaveCount(2);
  await expect(sessions.getByRole('button',{name:labels[3],exact:true})).toBeVisible();
  await expect(projectTabs.getByRole('button',{name:'备份验证',exact:true})).toBeVisible();
  await expect(projectTabs.getByText('没有匹配的 agent')).toBeHidden();
  expect(hiddenHomeRequests).toBe(0);
  await page.screenshot({ path: testInfo.outputPath('project-search.png'), clip: { ...projectClip, height: 180 } });
  await desktopSearch.fill('没有这个名称');
  await expect(projectTabs.getByText('没有匹配的 agent')).toBeVisible();
  await desktopSearch.press('Escape');
  await expect(searchToggle).toBeFocused();
  await expect(projectTabs.getByRole('button',{name:'展开 backuprestore 的 agent'})).toBeVisible();
  await expect(sessionRows).toHaveCount(36);
  const secondBranch = projectTabs.locator('.workspace-project-item').filter({has:page.getByRole('button',{name:/^backuprestore(?: \d+ 条未读通知)?$/})});
  const secondProjectButton = secondBranch.getByRole('button',{name:/^backuprestore(?: \d+ 条未读通知)?$/});
  await secondBranch.getByRole('button',{name:'展开 backuprestore 的 agent'}).click();
  await expect(secondBranch.getByRole('button',{name:'备份验证',exact:true})).toBeVisible();
  await secondBranch.getByRole('button',{name:'收起 backuprestore 的 agent'}).click();
  await searchToggle.click();
  await desktopSearch.fill('备份');
  await expect(secondProjectButton).not.toHaveAttribute('aria-current','page');
  const backupSession = secondBranch.getByRole('button',{name:'备份验证',exact:true});
  await backupSession.click();
  await expect(desktopSearch).toBeHidden();
  await expect(secondProjectButton).toHaveAttribute('aria-current','page');
  await expect(backupSession).toHaveAttribute('aria-current','true');
  await expect(firstBranch.getByRole('button',{name:'收起 dolphindb_manager 的 agent'})).toHaveAttribute('aria-expanded','true');
  await expect(sessionRows).toHaveCount(36);
  const projectsView = projectTabs.getByRole('button', { name: 'Projects', exact: true });
  const projectDirectoryButton = header.getByRole('button', { name: '项目列表', exact: true });
  const projectDirectory = page.getByRole('table', { name: '项目列表', exact: true });
  await projectsView.click();
  await expect(projectsView).toHaveAttribute('aria-current', 'page');
  await expect(backupSession).toHaveAttribute('aria-current','true');
  await projectDirectoryButton.click();
  await expect(projectDirectory).toBeVisible();
  await expect(projectDirectoryButton).toHaveAttribute('aria-pressed', 'true');
  await projectsView.click();
  await expect(projectsView).toHaveAttribute('aria-current', 'page');
  await expect(backupSession).toHaveAttribute('aria-current','true');

  await searchToggle.click();
  await desktopSearch.fill('备份');
  await superAgentView.click();
  await expect(page.getByRole('searchbox',{name:'搜索 agent'})).toHaveCount(0);
  await expect.poll(async () => {
    const { state } = await (await page.request.get('/api/user-state')).json();
    return state.app.activeTab;
  }).toMatch(/^channel-workspace(?:-|$)/);
  await page.evaluate(userId => localStorage.removeItem(`agentmanager-app-state-v2:${userId}`), user.id);
  await page.reload();
  await expect(page.getByRole('button', { name: 'SuperAgent', exact: true })).toHaveAttribute('aria-current', 'page');
  await page.getByRole('button', { name: 'Projects', exact: true }).click();
  await expect(backupSession).toHaveAttribute('aria-current','true');
  await expect(projectDirectory).toBeHidden();
  await page.reload();
  await expect(secondProjectButton).toHaveAttribute('aria-current','page');
  await expect(backupSession).toHaveAttribute('aria-current','true');
  await expect(sessionRows).toHaveCount(36);
  await secondBranch.getByRole('button',{name:'收起 backuprestore 的 agent'}).click();
  await expect(backupSession).toBeHidden();
  await projectTabs.getByRole('button', { name:/^dolphindb_manager(?: \d+ 条未读通知)?$/ }).click();
  await expect(sessions.getByRole('button', { name: '界面设计', exact: true })).toBeVisible();
  const secondProject = projectRows.filter({ hasText: 'backuprestore' });
  const closeProject = secondProject.getByTitle('关闭项目');
  let releaseCheck!: () => void;
  const pendingCheck = new Promise<void>(resolve => { releaseCheck = resolve; });
  await page.route(url => url.pathname === '/api/sessions' && url.searchParams.get('project_id') === projects[1].id
    && url.searchParams.get('view') === 'summary', async route => {
    await pendingCheck;
    await route.continue();
  });
  try {
    await secondProject.getByRole('button', { name: 'backuprestore', exact: true }).click();
    await expect(secondBranch.getByRole('button',{name:'展开 backuprestore 的 agent'})).toHaveAttribute('aria-expanded','false');
    await expect(backupSession).toBeHidden();
    await closeProject.click();
    await expect(closeProject).toHaveAttribute('aria-busy', 'true');
    await projectTabs.getByRole('button', { name:/^dolphindb_manager(?: \d+ 条未读通知)?$/ }).click();
  } finally {
    releaseCheck();
  }
  await expect(secondProject).toHaveCount(0);
  await expect(sessions.getByRole('button', { name: '界面设计', exact: true })).toBeVisible();
  const sidebar = firstBranch.getByRole('complementary', { name: '会话列表' });
  const workspaceNav = page.getByRole('complementary', { name: '工作区导航' });
  await expect(workspaceNav.getByRole('complementary', { name: '会话列表' })).toBeVisible();
  expect((await sidebar.boundingBox())!.y).toBeGreaterThan((await projectTabs.boundingBox())!.y);
  const separator = page.getByRole('separator', { name: '调整工作区导航宽度' });
  const beforeResize = Number(await separator.getAttribute('aria-valuenow'));
  const handle = (await separator.boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await expect(separator).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  expect(await separator.evaluate(node => getComputedStyle(node, '::after').content)).toBe('none');
  await page.mouse.down();
  await page.mouse.move(handle.x + 64, handle.y + handle.height / 2, { steps: 8 });
  await page.mouse.up();
  const draggedWidth = Number(await separator.getAttribute('aria-valuenow'));
  expect(draggedWidth).toBeGreaterThan(beforeResize + 55);
  await separator.press('ArrowRight');
  expect(await separator.evaluate(node => getComputedStyle(node, '::after').height)).toBe('32px');
  const savedWidth = draggedWidth + 16;
  await expect(separator).toHaveAttribute('aria-valuenow', String(savedWidth));
  await page.reload();
  await expect(separator).toHaveAttribute('aria-valuenow', String(savedWidth));
  await expect(sessionRows).toHaveCount(36);
  await expect(desktopSearch).toBeHidden();
  await searchToggle.click();
  await expect(desktopSearch).toBeFocused();
  await desktopSearch.fill('并行任务 28');
  await expect(sessionRows).toHaveCount(1);
  await desktopSearch.press('Enter');
  await expect(desktopSearch).toBeHidden();
  const destination = sessions.getByRole('button', { name: '并行任务 28', exact: true });
  await expect(destination.locator('..')).toHaveAttribute('data-active', 'true');
  await expect(destination).toBeInViewport();
  await firstBranch.getByRole('button', { name: '收起 dolphindb_manager 的 agent' }).click();
  await expect(sidebar).toBeHidden();
  await firstBranch.getByRole('button', { name: '展开 dolphindb_manager 的 agent' }).click();
  await expect(destination).toBeInViewport();
  const sidebarToggle = workspaceNav.getByRole('button', { name: /^(收起|展开)侧栏$/ });
  const main = page.getByRole('main');
  const expandedMain = await main.boundingBox();
  await expect(sidebarToggle).toHaveAttribute('aria-expanded', 'true');
  await sidebarToggle.press('Enter');
  await expect(sidebarToggle).toHaveAccessibleName('展开侧栏');
  await expect(sidebarToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(sidebarToggle).toBeFocused();
  await expect(projectTabs).toBeHidden();
  await expect(separator).toBeHidden();
  expect((await main.boundingBox())!.width).toBeGreaterThan(expandedMain!.width);
  await sidebarToggle.press('Space');
  await expect(separator).toHaveAttribute('aria-valuenow', String(savedWidth));
  await expect(destination).toHaveAttribute('aria-current', 'true');
  expect(await main.boundingBox()).toEqual(expandedMain);
  await page.mouse.move(1200,300);
  await page.screenshot({path:testInfo.outputPath('compact-workspace-desktop.png')});
  for (const width of [1024, 768, 700, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await expect(header).toHaveJSProperty('scrollLeft', 0);
  }
  await expect(sidebar).toBeHidden();
  await expect(projectTabs).toBeHidden();
  await header.getByRole('button', { name: '工作区工具' }).click();
  await expect(header.getByLabel('部署服务器资源')).toBeInViewport({ ratio: 1 });
  await expect(header.getByTitle('My account')).toBeInViewport({ ratio: 1 });
  await projectDirectoryButton.click();
  await expect(projectDirectory).toBeVisible();
  await expect(projectTabs).toBeHidden();
  const mobileProjects = page.getByRole('button', { name: '项目导航', exact: true });
  await mobileProjects.click();
  await expect(sidebarToggle).toBeHidden();
  await expect(mobileProjects).toHaveAttribute('aria-expanded', 'true');
  await expect(superAgentView.getByText('SuperAgent', { exact: true })).toBeInViewport();
  await mobileProjects.click();
  await expect(projectTabs).toBeHidden();
  await expect(mobileProjects).toHaveAttribute('aria-expanded', 'false');
  await mobileProjects.click();
  await projectsView.click();
  await expect(projectsView).toHaveAttribute('aria-current', 'page');
  await expect(projectTabs.getByRole('button', { name:/^dolphindb_manager(?: \d+ 条未读通知)?$/ })).toBeVisible();
  await expect(activeName).toHaveCSS('color', lightProjectColor);
  await expect(activeName).toHaveCSS('font-weight','600');
  await expect(activeName).toHaveCSS('font-size','15px');
  await expect(destination).toBeVisible();
  await expect(workspaceNav).toHaveCSS('background-color', 'rgb(251, 250, 247)');
  await expect(sidebar).toHaveCSS('background-color', 'rgb(251, 250, 247)');
  const drawerSearch = projectTabs.getByRole('searchbox', { name: '搜索项目和 agent' });
  await drawerSearch.fill('界面设计');
  await expect(sessionRows).toHaveCount(1);
  await drawerSearch.press('Escape');
  await expect(drawerSearch).toHaveValue('');
  await expect(mobileProjects).toHaveAttribute('aria-expanded', 'true');
  await expectAgentOrder(destination.locator('..'));
  await page.screenshot({path:testInfo.outputPath('compact-workspace-mobile.png')});
  await destination.click();
  await expect(projectTabs).toBeHidden();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);

  const switcher = page.getByRole('button', { name: '切换 agent', exact: true });
  await expect(switcher).toBeInViewport();
  await switcher.click();
  const dialog = page.getByRole('dialog', { name: '切换 agent', exact: true });
  const search = dialog.getByRole('searchbox', { name: '搜索 agent' });
  await expect(search).toBeFocused();
  await expect(dialog.getByRole('button', { name: '并行任务 28', exact: true })).toHaveAttribute('aria-current', 'true');
  await search.fill('并行任务 16');
  await search.press('Enter');
  await expect(dialog).toHaveCount(0);
  await expect(switcher).toBeInViewport();

  await switcher.click();
  const scheduledResult = dialog.getByRole('button', { name: '并行任务 16', exact: true });
  const switcherSchedule = dialog.getByRole('button', { name: /定时任务 · 并行任务 16/ });
  await expect(scheduledResult).toHaveAttribute('aria-current', 'true');
  await expect(switcherSchedule).toHaveCSS('background-color', stoppedBackground);
  await expect(scheduledResult.getByText('界面审查账号', { exact: true })).toBeVisible();
  const { task: secondTask } = await secondSchedule.json();
  let releaseSchedule!: () => void;
  const pendingSchedule = new Promise<void>(resolve => { releaseSchedule = resolve; });
  await page.route(`**/api/scheduled-tasks/${secondTask.id}`, async route => {
    await pendingSchedule;
    await route.fulfill({ status: 503, json: { error: '暂时无法更新任务' } });
  }, { times: 1 });
  try {
    await switcherSchedule.click();
    await expect(switcherSchedule).toHaveAttribute('aria-busy', 'true');
    await expect(switcherSchedule).toBeDisabled();
  } finally {
    releaseSchedule();
  }
  await expect(dialog.getByRole('alert')).toContainText('暂时无法更新任务');
  await expect(switcherSchedule).toHaveCSS('background-color', enabledBackground);
  expect(await enabledStates()).toEqual([0, 1]);
  await expect(scheduledResult).toHaveAttribute('aria-current', 'true');
  await switcherSchedule.click();
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await expect(switcherSchedule).toHaveCSS('background-color', stoppedBackground);
  expect(await enabledStates()).toEqual([0, 0]);
  await search.fill('missing-tab');
  await expect(dialog.getByText('没有匹配的 agent')).toBeVisible();
  await search.press('Escape');
  await expect(switcher).toBeFocused();

  await mobileProjects.click();
  const target = projectTabs.getByRole('button', { name: 'octoally-app', exact: true });
  // Check mobile navigation and the submitted request without starting a real engine.
  await page.route('**/api/sessions/prepare', route=>route.fulfill({json:{ready:true,count:1}}));
  await page.route(isSessionList, async route=>{
    if (route.request().method() !== 'POST') return route.fallback();
    const response = await seedConversation(page, route.request().postDataJSON().project_id);
    const {session} = await response.json();
    await route.fulfill({json:{ok:true,session:{...session,native_session_id:'compact-mobile-fixture'}}});
  });
  const targetCreate = projectTabs.getByRole('button', { name: '在 octoally-app 新建 agent' });
  await targetCreate.scrollIntoViewIfNeeded();
  await expect(targetCreate).toBeInViewport();
  await targetCreate.click();
  const targetDialog = page.getByRole('dialog', { name: '新建 agent · octoally-app' });
  await expect(targetDialog).toBeVisible();
  await expect(target).not.toHaveAttribute('aria-current', 'page');
  const targetMode = targetDialog.getByRole('combobox', { name: '选择打开方式' });
  await expect(targetMode).toBeInViewport();
  const modeBounds = (await targetMode.boundingBox())!;
  const modeLabelBounds = (await targetDialog.getByText('选择打开方式', { exact: true }).boundingBox())!;
  expect(modeLabelBounds.x + modeLabelBounds.width).toBeLessThan(modeBounds.x);
  expect(modeBounds.x + modeBounds.width).toBeLessThan(390);
  await expect(targetMode.locator('option[value=terminal]')).toHaveCount(0);
  await targetMode.selectOption('codex');
  const creation = page.waitForResponse(response =>
    new URL(response.url()).pathname === '/api/sessions' && response.request().method() === 'POST');
  await targetDialog.getByRole('button', { name: '新建 agent', exact: true }).click();
  const created = await creation;
  expect(created.ok()).toBe(true);
  expect(created.request().postDataJSON()).toMatchObject({ project_id: projects[2].id, mode: 'session' });
  const { session } = await created.json();
  try {
    await expect(targetDialog).toHaveCount(0);
    await expect(projectTabs).toBeHidden();
    await mobileProjects.click();
    await expect(target).toHaveAttribute('aria-current', 'page');
    await expect(projectTabs.locator(`[data-session-id="${session.id}"]`)).toHaveAttribute('data-active', 'true');
  } finally {
    await page.request.delete(`/api/sessions/${session.id}`);
  }

  } finally {
    for (const id of schedules) await page.request.delete('/api/scheduled-tasks/'+id);
    for (const project of projects) {
      const result=await page.request.get('/api/sessions?project_id='+project.id);
      const {sessions}=await result.json();
      for (const row of sessions) {
        if (row.project_id===project.id && row.id.startsWith('compact-'))
          expect((await page.request.delete('/api/sessions/'+row.id)).ok()).toBeTruthy();
      }
      expect((await page.request.delete('/api/projects/'+project.id)).ok()).toBeTruthy();
    }
  }
});

test('toggles nested agents after refresh and keeps children visible when the parent closes', async ({ page }) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBeTruthy();
  const { user } = await login.json();
  const root = join(process.cwd(), '.test-data', 'e2e');
  const projectPath = join(root, 'tab-lineage');
  mkdirSync(projectPath, { recursive: true });
  const childNativeId = '019ff001-4545-7454-8454-454545454545';
  const historyPath = join(root, 'home', '.codex', 'sessions');
  mkdirSync(historyPath, { recursive: true });
  writeFileSync(join(historyPath, `rollout-${childNativeId}.jsonl`), JSON.stringify({
    timestamp: '2026-01-01T00:00:00.000Z', type: 'event_msg', payload: {
      type: 'token_count', info: {
        total_token_usage: { input_tokens: 11000, cached_input_tokens: 10000, output_tokens: 1000, total_tokens: 12000 },
        last_token_usage: { input_tokens: 11000, cached_input_tokens: 10000, output_tokens: 1000, total_tokens: 12000 },
        model_context_window: 40000,
      },
    },
  }) + '\n');
  const { project } = await (await page.request.post('/api/projects', {
    data: { name: 'Agent lineage', path: projectPath },
  })).json();
  const flatPath = join(root, 'flat-tabs');
  mkdirSync(flatPath, {recursive:true});
  const {project: flatProject} = await (await page.request.post('/api/projects', {
    data:{name:'Flat tabs',path:flatPath},
  })).json();
  const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db = new Database(join(root, 'agentmanager.db'));
  const tabs = [
    { id: 'lineage-parent', label: '委派者', parent: null },
    { id: 'lineage-child', label: '验证子任务', parent: 'lineage-parent' },
    { id: 'lineage-grandchild', label: '回归子任务', parent: 'lineage-child' },
    { id: 'lineage-sibling', label: '文档子任务', parent: 'lineage-parent' },
    { id: 'lineage-peer', label: '独立会话', parent: null },
  ];
  try {
    const insert = db.prepare(`INSERT INTO sessions(id,project_id,created_by_user_id,task,status,cli_type,parent_session_id,updated_at)
      VALUES(?,?,?,?,'completed','codex',?,?)`);
    tabs.forEach(({ id, label, parent }, index) => {
      insert.run(id, project.id, user.id, label, parent, `2026-01-01T00:00:0${index}.000Z`);
    });
    insert.run('lineage-closed',project.id,user.id,'已关闭的清理任务',null,'2026-01-01T00:00:00.000Z');
    insert.run('lineage-flat',flatProject.id,user.id,'平级会话',null,'2026-01-01T00:00:00.000Z');
    db.prepare('UPDATE sessions SET codex_session_id=? WHERE id=?').run(childNativeId, 'lineage-child');
  } finally { db.close(); }
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.request.put('/api/user-state/app', {
    data: { value: { projectTabs: [project, flatProject].map(({id,name})=>({projectId:id,projectName:name})), activeTab: `project-${project.id}` } },
  });
  await page.request.put(`/api/user-state/project%3A${project.id}`, {
    data: { value: { terminalInstances: tabs.map(({ id, label }) => ({ id, label, customLabel: label })), activeTerminalId: 'lineage-child' } },
  });

  await page.request.put(`/api/user-state/project%3A${flatProject.id}`, {
    data:{value:{terminalInstances:[{id:'lineage-flat',label:'平级会话',customLabel:'平级会话'}]}},
  });
  // A result may remain unread after its agent has left the workspace.
  await page.route('**/api/notifications',async route=>{
    const response=await route.fetch();
    await route.fulfill({response,json:{...await response.json(),unread:3,
      unread_by_project:{[project.id]:3},unread_by_session:{'lineage-closed':1,'lineage-parent':2}}});
  });
  await page.goto('/');
  const flatToggle = page.getByRole('button',{name:/^(?:展开|收起) Flat tabs 的 agent$/});
  if (await flatToggle.getAttribute('aria-expanded') === 'false') await flatToggle.click();
  const nav = page.getByRole('navigation', { name: 'agent 列表' }).filter({ visible: true });
  const parent = nav.locator('[data-session-id="lineage-parent"]');
  const child = nav.locator('[data-session-id="lineage-child"]');
  const grandchild = nav.locator('[data-session-id="lineage-grandchild"]');
  const sibling = nav.locator('[data-session-id="lineage-sibling"]');
  const peer = nav.locator('[data-session-id="lineage-peer"]');
  const childConversation = page.getByRole('region', { name: '会话对话' }).and(page.locator('[data-session-id="lineage-child"]'));
  const usage = childConversation.getByLabel('Model and session status');
  async function expectCompactReadings() {
    const cache = usage.getByRole('button', { name: '会话详情', exact: true });
    const context = usage.getByRole('button', { name: 'View context token details' });
    await expect(cache.locator('i')).toBeVisible();
    await expect(context.locator('i')).toBeVisible();
    const centers = await usage.locator('.conversation-control-cache, .conversation-control-context').locator('i, [data-metric-value]').evaluateAll(nodes => nodes.map(node => {
      const rect = node.getBoundingClientRect();
      return rect.y + rect.height / 2;
    }));
    expect(centers).toHaveLength(4);
    expect(Math.max(...centers) - Math.min(...centers), 'rings and percentage share one line').toBeLessThan(2);
    await expect(cache).toHaveText('90.9%');
    await expect(context).toHaveText('40K | 30%');
  }
  await expectCompactReadings();
  await expect(childConversation.getByRole('combobox', { name: '选择模型' })).toBeVisible();
  await expect(childConversation.getByRole('combobox', { name: '选择 Codex 账号环境' })).toBeVisible();
  await expect(childConversation.getByRole('textbox', { name: '发送给当前 Agent 的消息' })).toBeVisible();
  await expect(childConversation.getByRole('button', { name: '发送消息' })).toBeDisabled();
  await expect(childConversation.getByText('请在协调 agent 发送')).toBeVisible();
  async function expectAligned(first: typeof parent, second: typeof parent) {
    for (const selector of ['.workspace-tab-signal', '.workspace-tab-button > .truncate']) {
      const firstBox = (await first.locator(selector).boundingBox())!;
      const secondBox = (await second.locator(selector).boundingBox())!;
      expect(Math.abs(firstBox.x - secondBox.x)).toBeLessThan(1);
    }
  }
  await expect(parent).toBeVisible();
  await expect(child).toHaveAttribute('data-parent-session-id', 'lineage-parent');
  await expect(grandchild).toHaveAttribute('data-parent-session-id', 'lineage-child');
  expect((await child.boundingBox())!.y).toBeGreaterThan((await parent.boundingBox())!.y);
  expect((await child.boundingBox())!.x).toBeGreaterThan((await parent.boundingBox())!.x);
  expect((await grandchild.boundingBox())!.x).toBeGreaterThan((await child.boundingBox())!.x);

  await expectAligned(parent, peer);
  const flat = nav.locator('[data-session-id="lineage-flat"]');
  await expect(flat).toBeVisible();
  await expectAligned(peer, flat);
  await expectAligned(child, sibling);
  await expectAgentOrder(child);

  const projectBadge=page.locator('.workspace-project-row').filter({hasText:'Agent lineage'}).locator('.notification-tab-count');
  await expect(parent.locator('.notification-tab-count')).toHaveText('2');
  await expect(projectBadge).toHaveText('2',{timeout:3000});
  const parentToggle = parent.getByRole('button', { name: /子会话/ });
  await expect(parentToggle).toHaveAttribute('aria-expanded', 'true');
  const toggleBounds = (await parentToggle.boundingBox())!;
  const signalBounds = (await parent.locator('.workspace-tab-signal').boundingBox())!;
  expect(toggleBounds.x + toggleBounds.width).toBeLessThanOrEqual(signalBounds.x);
  await parentToggle.click();
  await expect(parentToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(child).toHaveCount(0);
  await expect(grandchild).toHaveCount(0);
  await expect(peer).toBeVisible();
  await expectAligned(parent, peer);

  await page.reload();
  await expectCompactReadings();
  await expect(parentToggle).toHaveAttribute('aria-expanded', 'false');
  await expect(child).toHaveCount(0);
  await expect(projectBadge).toHaveText('2');
  await parentToggle.focus();
  await page.keyboard.press('Enter');
  await expect(child).toBeVisible();
  await expect(child.getByRole('button', { name: '验证子任务', exact: true })).toHaveAttribute('aria-current', 'true');
  expect((await child.boundingBox())!.x).toBeGreaterThan((await parent.boundingBox())!.x);

  const childToggle = child.getByRole('button', { name: /子会话/ });
  await childToggle.click();
  await expect(child).toBeVisible();
  await expect(grandchild).toHaveCount(0);
  await childToggle.click();
  await expect(grandchild).toBeVisible();

  await parentToggle.click();
  await parent.hover();
  await parent.getByRole('button', { name: '关闭并永久删除 委派者', exact: true }).click();
  await expect(parent).toHaveCount(0);
  await expect(projectBadge).toHaveCount(0);
  await expect(child.getByTitle('由其他 agent 创建，上级当前未打开')).toBeVisible();
  await expect(grandchild).toBeVisible();

  await page.setViewportSize({ width: 850, height: 844 });
  await expectCompactReadings();
  await expectAligned(child, peer);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole('button', {name:'发送选项'})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.getByRole('button', { name: '切换 agent', exact: true }).click();
  const mobile = page.getByRole('dialog', {name:'切换 agent'});
  for(const name of ['验证子任务','独立会话']) await expect(mobile.getByRole('button',{name,exact:true})).toBeVisible();
});

test('sidebar shows the latest activity first and batches parallel runtime updates each minute', async ({ page }) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const auth = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(auth.ok()).toBeTruthy();
  const { user } = await auth.json();
  const root = join(process.cwd(), '.test-data', 'e2e');
  const path = join(root, 'stable-sidebar');
  mkdirSync(path, { recursive: true });
  const { project } = await (await page.request.post('/api/projects', {
    data: { name: '并行会话位置', path },
  })).json();
  const tabs = Array.from({ length: 6 }, (_, i) => ({
    id: `sidebar-stable-${i}`, label: `并行会话 ${i + 1}`, native: `019ff111-8888-7888-8888-88888888888${i}`,
  }));
  const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db = new Database(join(root, 'agentmanager.db'));
  try {
    const insert = db.prepare(`INSERT INTO sessions(id,project_id,created_by_user_id,task,status,cli_type,native_session_id,mode)
      VALUES(?,?,?,?,'completed','codex',?,'session')`);
    for (const tab of tabs) insert.run(tab.id, project.id, user.id, tab.label, tab.native);
  } finally { db.close(); }
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.request.put('/api/user-state/app', { data: { value: {
    projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}`,
  } } });
  await page.request.put(`/api/user-state/project%3A${project.id}`, { data: { value: {
    terminalInstances: tabs.map(({ id, label }) => ({ id, label, customLabel: label })), activeTerminalId: tabs[0].id,
  } } });
  const baseTime = Date.parse('2026-10-01T10:00:00Z');
  const runtime = (tab: typeof tabs[number], tick: number) => {
    const at = new Date(baseTime + tick * 60_000).toISOString();
    return { source: 'codex_rollout', session_id: tab.native, state: 'running',
      observed_at: at, last_activity_at: at, reason: `实时事件 ${tick}` };
  };
  const latest = new Map(tabs.map((tab, index) => [tab.id, runtime(tab, [5, 4, 6, 3, 2, 1][index])]));
  await page.route(/\/api\/sessions(?:\?|$)/, async route => {
    const response = await route.fetch();
    if (!response.ok()) return route.fulfill({ response });
    const list = await response.json();
    if (list.view === 'summary') return route.fulfill({ response });
    await route.fulfill({ response, json: {
      ...list, sessions: list.sessions.map((session: { id: string }) => latest.has(session.id)
        ? { ...session, agent_runtime: latest.get(session.id) } : session),
    } });
  });
  let emit: ((tab: typeof tabs[number], tick: number) => void) | undefined;
  await page.routeWebSocket('**/api/stream', socket => {
    emit = (tab, tick) => {
      const observation = runtime(tab, tick);
      latest.set(tab.id, observation);
      socket.send(JSON.stringify({ type: 'session.runtime', session_id: tab.id, data: JSON.stringify({
        runtime: observation,
      }) }));
    };
  });
  await page.clock.install();
  await page.goto('/');
  const nav = page.getByRole('navigation', { name: 'agent 列表' }).filter({ visible: true });
  const rows = nav.locator('[data-session-id]');
  const order = () => rows.evaluateAll(nodes => nodes.map(node => node.getAttribute('data-session-id')));
  const preview = [2, 0, 1, 3, 4].map(index => tabs[index].id);
  await expect.poll(order).toEqual(preview);
  await expect.poll(() => !!emit).toBeTruthy();
  const plus = page.locator('.workspace-project-row .workspace-project-create svg').first();
  const age = nav.locator('.workspace-session-age').first();
  await expect(age).toHaveCSS('font-weight', '400');
  await expect(age).toBeVisible();
  const iconEdge = await plus.evaluate(node => node.getBoundingClientRect().right);
  const timeEdge = await age.evaluate(node => node.getBoundingClientRect().right);
  expect(Math.abs(iconEdge - timeEdge)).toBeLessThanOrEqual(1);
  const active = nav.getByRole('button', { name: tabs[0].label, exact: true });
  const box = await active.boundingBox();
  for (const [index, tick] of [[1, 7], [5, 10], [2, 8], [1, 9]]) {
    emit!(tabs[index], tick);
    if (preview.includes(tabs[index].id)) {
      await expect(nav.getByText(tabs[index].label, { exact: true })).toHaveAttribute('title', new RegExp(`实时事件 ${tick}`));
      expect(await order()).toEqual(preview);
    }
  }
  await expect(active).toHaveAttribute('aria-current', 'true');
  expect(await active.boundingBox()).toEqual(box);
  await page.clock.fastForward(60_000);
  const updatedPreview = [5, 1, 2, 0, 3].map(index => tabs[index].id);
  await expect.poll(order).toEqual(updatedPreview);
  await expect(active).toHaveAttribute('aria-current', 'true');
  await page.reload();
  await expect.poll(order).toEqual(updatedPreview);
  await expect(active).toHaveAttribute('aria-current', 'true');
});

test('shows only running and idle Codex native agents in the sidebar', async ({page}) => {
  await page.setViewportSize({width: 900, height: 650});
  const status = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: {username: 'e2e-admin', password: 'test-password'},
  });
  expect(login.ok()).toBeTruthy();
  const {user} = await login.json();
  const root = join(process.cwd(), '.test-data', 'e2e');
  const projectPath = join(root, 'native-child-sidebar');
  mkdirSync(projectPath, {recursive: true});
  const {project} = await (await page.request.post('/api/projects', {data: {name: 'Native sidebar', path: projectPath}})).json();
  const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db = new Database(join(root, 'agentmanager.db'));
  const nativeId = '019ff111-8888-7888-8888-888888888888';
  try {
    db.prepare(`INSERT INTO sessions(id,project_id,created_by_user_id,task,status,cli_type,native_session_id,mode)
      VALUES('native-sidebar-parent',?,?,'开发','completed','codex',?,'session')`).run(project.id, user.id, nativeId);
  } finally { db.close(); }
  await page.request.put('/api/settings', {data: {settings: {statusline_prompted: 'true'}}});
  await page.request.put('/api/user-state/app', {
    data: {value: {projectTabs: [{projectId: project.id, projectName: project.name}], activeTab: `project-${project.id}`}},
  });
  await page.request.put(`/api/user-state/project%3A${project.id}`, {data: {value: {
    terminalInstances: [{id: 'native-sidebar-parent', label: '开发', customLabel: '开发'}],
    activeTerminalId: 'native-sidebar-parent',
  }}});
  let childStatus = 'unknown';
  let sendEvent: (() => void) | undefined;
  await page.routeWebSocket('**/api/stream', socket => {
    sendEvent = () => socket.send(JSON.stringify({type: 'session.native-children', session_id: 'native-sidebar-parent'}));
  });
  await page.route('**/api/sessions/native-sidebar-parent/native-children**', async route => {
    const child = {id: 'native-sql', parent_id: null, name: 'SQL 统计', status: childStatus, role: 'worker', model: null, updated_at: null};
    const nested = {...child, id: 'native-child-running', parent_id: child.id, name: '数据校验', status: 'running'};
    const sibling = {...child, id: 'native-child-sibling', name: '整理结果', status: childStatus === 'running' ? 'running' : 'completed'};
    const failed = {...sibling, id: 'native-child-failed', name: '检查格式', status: childStatus === 'running' ? 'running' : 'failed'};
    const idle = {...child, id: 'native-child-idle', name: '待命', status: 'idle'};
    await route.fulfill({json: new URL(route.request().url()).searchParams.has('child_id')
      ? {replies: ['已核对统计结果。']} : {children: [child, nested, sibling, failed, idle]}});
  });

  await page.goto('/');
  const nav = page.getByRole('navigation', {name: 'agent 列表'}).filter({visible: true});
  const parent = nav.locator('[data-session-id="native-sidebar-parent"]');
  const child = nav.locator('[data-native-child-id="native-sql"]');
  const childButton = child.getByRole('button', {name: 'SQL 统计', exact: true});
  const nested = nav.locator('[data-native-child-id="native-child-running"]');
  await expect(nested).toHaveAttribute('data-parent-session-id', 'native-sidebar-parent');
  await expect(child).toHaveCount(0);
  await expect(nav.getByRole('button', {name: '待命', exact: true})).toHaveAccessibleDescription('空闲');
  await expect.poll(() => !!sendEvent).toBeTruthy();
  childStatus = 'running';
  sendEvent!();
  await expect(childButton.getByText('运行中', {exact: true})).toBeVisible();
  await expect(childButton).toHaveAccessibleDescription('运行中');
  await expectAgentOrder(child);
  await expect(child).toHaveAttribute('data-parent-session-id', 'native-sidebar-parent');
  const bounds = (await child.boundingBox())!;
  const parentBounds = (await parent.boundingBox())!;
  expect(bounds.y).toBeGreaterThan(parentBounds.y);
  expect(bounds.x).toBeGreaterThan(parentBounds.x);
  await expect(nested).toHaveAttribute('data-parent-session-id', 'native-child:native-sidebar-parent:native-sql');
  await childButton.click();
  const details = page.getByRole('dialog', {name: 'SQL 统计'});
  await expect(details.getByText('已核对统计结果。')).toBeVisible();
  const sibling = nav.locator('[data-native-child-id="native-child-sibling"]');
  await expect(sibling).toBeVisible();
  const failed = nav.locator('[data-native-child-id="native-child-failed"]');
  await expect(failed).toBeVisible();
  childStatus = 'interrupted';
  sendEvent!();
  await expect(child).toHaveCount(0);
  await expect(sibling).toHaveCount(0);
  await expect(failed).toHaveCount(0);
  await expect(nested).toHaveAttribute('data-parent-session-id', 'native-sidebar-parent');
  await expect(details.getByText(/已中断/)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);
  await parent.getByRole('button', {name: '收起 开发 的子会话'}).click();
  await expect(nested).toHaveCount(0);
  await page.reload();
  await parent.getByRole('button', {name: '展开 开发 的子会话'}).click();
  await expect(nested).toBeVisible();
  await expect(child).toHaveCount(0);
});

test.describe('mobile workspace', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test('switches projects, agents and superAgent by touch', async ({ page }, info) => {
    const status = await (await page.request.get('/api/auth/status')).json();
    const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
      data: { username: 'e2e-admin', password: 'test-password' },
    });
    const { user } = await login.json();
    await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true', app_theme: 'light' } } });
    const root = join(process.cwd(), '.test-data', 'e2e');
    const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
    const db = new Database(join(root, 'agentmanager.db'));
    const projectTabs = [];
    try {
      const insert = db.prepare(`INSERT INTO sessions
        (id,project_id,task,status,mode,cli_type,created_by_user_id,created_at,updated_at,completed_at)
        VALUES (?,?,?, 'running','session',?,?,datetime('now'),datetime('now'),NULL)`);
      for (const name of ['研发工作台', '数据平台与服务监控']) {
        const path = join(root, 'mobile', name);
        mkdirSync(path, { recursive: true });
        const { project } = await (await page.request.post('/api/projects', { data: { name, path } })).json();
        projectTabs.push({ projectId: project.id, projectName: name });
        const terminalInstances = ['版本计划', '日志分析', '数据质量检查与可用性评估'].map((label, index) => {
          const id = project.id + '-' + index;
          insert.run(id, project.id, label, index === 1 ? 'claude' : 'codex', user.id);
          return { id, label, customLabel: label };
        });
        const stopped = project.id+'-stopped';
        insert.run(stopped,project.id,'已停止','claude',user.id);
        db.prepare("UPDATE sessions SET status='completed' WHERE id=?").run(stopped);
        terminalInstances.push({id:stopped,label:'已停止',customLabel:'已停止'});
        await page.request.put('/api/user-state/project%3A' + project.id, { data: { value: {
          activeMode: 'terminal', terminalInstances, activeTerminalId: terminalInstances[0].id, explorerInstances: [],
        } } });
      }
    } finally { db.close(); }
    await page.request.put('/api/user-state/app', { data: { value: {
      projectTabs, activeTab: 'project-' + projectTabs[0].projectId,
    } } });
    const channel = await page.request.post('/api/platform-ai/channel-tabs', { data: { name: '日常协作' } });
    expect(channel.ok()).toBeTruthy();
    // Administrators can receive other owners' projects. The phone workspace
    // must not surface them or interpret missing ownership as the signed-in user.
    await page.route(/\/api\/projects(?:\?.*)?$/,async route=>{
      const response=await route.fetch();
      const body=await response.json();
      const sample=body.projects.find((item:{id:string})=>item.id===projectTabs[0].projectId);
      await route.fulfill({response,json:{...body,projects:[...body.projects,
        {...sample,id:'foreign',name:'其他账号项目',owner_id:'other-user'},
        {...sample,id:'unowned',name:'未归属项目',owner_id:null}]}});
    });
    await page.route('**/api/codex/environments', route => route.fulfill({json:{
      environments:[{id:'native',name:'测试账号',enabled:true,auth_mode:'account',kind:'account'}],
    }}));
    const resetsAt=Math.floor(Date.now()/1000)+4*86400;
    await page.route('**/api/codex/environments/native/quota', route => route.fulfill({json:{
      quota:{remainingPercent:59,usedPercent:41,resetsAt,checkedAt:new Date().toISOString()},
    }}));
    await page.route(url => url.pathname === '/api/sessions', async route => {
      const response = await route.fetch();
      const body = await response.json();
      for (const session of body.sessions) {
        if (session.id === 'phone-new') {
          session.agent_runtime={state:'idle',last_activity_at:new Date().toISOString(),observed_at:new Date().toISOString()};
        }
        if (session.id === projectTabs[0].projectId+'-2') session.my_access_level='write';
        if (session.id === projectTabs[0].projectId+'-0') session.agent_account_label='测试账号';
        if(session.status==='running' && /-[0-2]$/.test(session.id) && projectTabs.some(tab=>tab.projectId===session.project_id)){
          const index=Number(session.id.slice(-1));
          session.agent_runtime={state:index===1?'running':'idle',
            last_activity_at:new Date(Date.now()-index*45_000).toISOString(),observed_at:new Date().toISOString()};
        }
      }
      await route.fulfill({response,json:body});
    });
    const projectCost=(name:string,total_tokens:number,amount:number)=>({
      key:name,name,children:[],usage:{tokens:{total_tokens},requests:10,complete:true,costs:[{amount,unit:'USD',complete:true}]},
    });
    await page.route('**/api/codex/environments/native/insights?*',route=>{
      const params=new URL(route.request().url()).searchParams;
      const users=params.get('dimension')==='user';
      if(params.get('view')==='cycle'){
        const at=(days:number)=>new Date(Date.now()+days*86400000).toISOString();
        const cycle={start_at:at(-3),checked_at:at(0),reset_at:new Date(resetsAt*1000).toISOString(),quota_checked_at:at(0),used_percent:41,remaining_percent:59};
        const row=(name:string,actual_quota:number|null,estimated_usd=552.65)=>({name,requests:1623,estimated_usd,actual_quota,
          tokens:{total_tokens:892600000},usd_coverage:{covered:1623,total:1623}});
        if(params.get('limit')==='1')return route.fulfill({json:{usage:{cycle,rows:[row('研发工作台',23.72)]}}});
        if(users)return route.fulfill({json:{usage:{cycle,dimension:'user',rows:[row('测试成员',41)]}}});
        return route.fulfill({json:{usage:{cycle,dimension:'project',rows:[row('资料整理',null),row('研发工作台',21.26,438),row('数据平台与服务监控',19.27,470.56),
          ...Array.from({length:9},(_,i)=>row('示例项目'+(i+1),0))]}}});
      }
      const date=params.get('from');
      expect(date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(params.get('to')).toBe(date);
      if(params.get('view')==='periods')return route.fulfill({json:{usage:{view:'periods',timezone:'Asia/Shanghai',
        checked_at:date+'T07:15:00+08:00',rows:Array.from({length:8},(_,i)=>({
          date,hour:date+'T0'+i+':00:00+08:00',project_count:1,tokens:{total_tokens:(i+1)*1000},
          usd_coverage:{covered:i+1,total:i+1},estimated_usd:i+1,actual_quota:i/10,
        }))}}});
      if(users)return route.fulfill({json:{usage:{dimension:'user',checked_at:date+'T00:42:50+08:00',timezone:'Asia/Taipei',
        quota_segments:[{start:'00:00',end:'00:17',quota:1.5},{start:'00:17',end:'00:42',quota:2.5}],
        observed:4,partial:true,rows:[{name:'成员甲',requests:42,tokens:{total_tokens:145000000},estimated_usd:112,actual_quota:3.93,
        usd_coverage:{covered:42,total:42},children:[{name:'研发平台',requests:42,tokens:{total_tokens:145000000},
          estimated_usd:112,actual_quota:3.93,usd_coverage:{covered:42,total:42}}]},{name:'未归属',requests:1,unattributed:true,tokens:{total_tokens:600000},estimated_usd:2.01,
        actual_quota:0.07,usd_coverage:{covered:1,total:1}}]}}});
      const project=(name:string,actual_quota:number|null,estimated_usd:number,total_tokens:number)=>({
        name,actual_quota,estimated_usd,tokens:{total_tokens},requests:1,usd_coverage:{covered:1,total:1},
      });
      return route.fulfill({json:{usage:{dimension:'project',observed:4,checked_at:date+'T00:42:50+08:00',timezone:'Asia/Taipei',quota_basis:'period',
        quota_hours:[{hour:date+'T00:00:00+08:00',quota:4}],partial:true,rows:[
        project('项目一',4*35.65/114.01,35.65,58100000),project('研发工作台',4*53.85/114.01,53.85,51200000),
        project('资料整理',4*7.16/114.01,7.16,9100000),project('数据平台与服务监控',4*17.35/114.01,17.35,17100000),
      ]}}});
    });
    let dailyReads=0;
    await page.route(url => url.pathname === '/api/auth/me/daily-usage', route => {
      dailyReads++;
      return route.fulfill({json:{
      ...(new URL(route.request().url()).searchParams.get('group_by')==='project'&&{breakdown:{rows:[
        projectCost('研发工作台',185300000,78.29),projectCost('数据平台与服务监控',262000000,151.66),
      ]}}),
      usage:{requests:22,complete:true,tokens:{total_tokens:447300000,input_tokens:421400000,cached_input_tokens:388000000,output_tokens:25900000},costs:[{amount:229.95,unit:'USD',complete:true}]},
      estimated_quota_percent:null,
      quota_by_engine:[
        {environment_id:'native',name:'测试账号',estimated_quota_percent:10.61},
        {environment_id:'account:other',name:'备用账号',estimated_quota_percent:null},
      ],
      }});
    });
    let notify: () => void;
    let rename: (name:string) => void;
    let incoming = false;
    await page.routeWebSocket('**/api/stream', socket => {
      socket.connectToServer();
      rename = name => socket.send(JSON.stringify({type:'user.tab_state',data:JSON.stringify({
        action:'rename',name,sessionId:'phone-new',projectId:projectTabs[0].projectId,targetUserId:user.id,
      })}));
      notify = () => socket.send(JSON.stringify({type:'notification.changed',data:JSON.stringify({user_id:user.id})}));
    });
    await page.route('**/api/notifications', async route => {
      const response = await route.fetch();
      const rows = incoming ? [
        [0,1,'question','请确认要检查的日志范围'],
        [1,0,'result','已生成下周版本清单'],
        [0,2,'error','数据源连接失败'],
        [0,1,'result','已整理昨日的日志'],
        [0,0,'result','正在阅读的对话'],
      ] as const : [];
      const unread:Record<string, number> = {};
      const notifications = rows.map(([project,index,kind,body],i) => {
        const {projectId,projectName}=projectTabs[project];
        const session_id=projectId+'-'+index;
        unread[session_id]=(unread[session_id] ?? 0)+1;
        return {id:10-i,project_id:projectId,project_name:projectName,session_id,kind,body,
          state:kind==='result'?'info':'pending',current_binding:true,read_at:null,muted:false,
          display_name:['版本计划','日志分析','数据质量检查与可用性评估'][index],source_id:'fixture-'+i,native_id:'fixture'};
      });
      await route.fulfill({response,json:{...await response.json(),notifications,unread:rows.length,unread_by_session:unread}});
    });
    await page.context().clearCookies();
    await page.goto('/');
    const username = page.getByRole('textbox', {name: '用户名'});
    await expect(username).toBeInViewport({ratio: 1});
    await expect(username).not.toBeFocused();
    await expect(username).toHaveCSS('font-size', '16px');
    const submit = page.getByRole('button', {name: '登录', exact: true});
    await expect(submit).toBeInViewport({ratio: 1});
    await page.screenshot({path:info.outputPath('phone-login.png')});
    await username.fill('e2e-admin');
    await page.getByLabel('密码', {exact: true}).fill('test-password');
    await submit.tap();
    const tabs = page.getByRole('navigation',{name:'手机主导航'});
    await expect(tabs).toBeInViewport({ratio:1,timeout:5000});
    const agentTab=tabs.getByRole('button',{name:'Agent',exact:true});
    await expect(agentTab).toHaveAttribute('aria-current','page',{timeout:2500});
    await expect(tabs.getByRole('button',{name:'项目',exact:true})).toHaveCount(0);
    await expect.soft(page.getByRole('button',{name:'项目管理',exact:true})).toHaveCount(0,{timeout:500});
    await expect(page.getByRole('button',{name:'全局搜索',exact:true})).toBeVisible();
    const messages=page.getByRole('list',{name:'我的项目'});
    const group=messages.getByRole('button',{name:'研发工作台',exact:true});
    const children=messages.getByRole('list',{name:'研发工作台的 agent'});
    const firstChat=children.getByRole('button',{name:/版本计划/});
    await expect(group).toHaveAttribute('aria-expanded','false');
    await expect(messages.getByText(/其他账号项目|未归属项目/)).toHaveCount(0);
    await expect(messages.getByText('日常协作')).toHaveCount(0);
    await page.screenshot({path:info.outputPath('collapsed.png')});
    await group.tap();
    await expect(firstChat).toBeVisible();
    await expect(children.getByText('已停止')).toHaveCount(0);
    await expect(firstChat.locator('.phone-signal')).toBeVisible();
    await page.screenshot({path:info.outputPath('agents.png')});
    await group.tap();
    await expect(children).toBeHidden();
    async function drag(row:Locator, distance:number) {
      await row.scrollIntoViewIfNeeded();
      const box=(await row.boundingBox())!;
      const y=box.y+box.height/2;
      const swipe = touchScreen(page);
      try {
        await swipe.start([150,y]);
        await swipe.move([150+distance/2,y]);
        await swipe.move([150+distance,y]);
        await swipe.end();
      } finally { await swipe.detach(); }
    }
    const activeTab=tabs.getByRole('button',{name:'活跃',exact:true});
    await activeTab.tap();
    const running=page.getByRole('list',{name:'运行中',exact:true});
    await expect(running.getByRole('button')).toHaveCount(2);
    await expect(page.getByRole('list',{name:'近 5 分钟'})).toContainText('版本计划');
    await page.screenshot({path:info.outputPath('active-agents.png')});
    const activeLog = running.getByRole('button',{name:'研发工作台 · 日志分析'});
    const activeRemove = running.getByRole('button',{name:'删除 日志分析'});
    await drag(activeLog, -96);
    await expect(activeRemove).toBeInViewport({ratio:1,timeout:1800});
    expect((await activeLog.locator('strong').boundingBox())!.x).toBeGreaterThanOrEqual(6);
    await page.screenshot({path:info.outputPath('active-delete.png')});
    await drag(activeLog, 96);
    await expect(activeRemove).toBeHidden();
    await expect.poll(async () => (await activeLog.boundingBox())!.x).toBe(0);
    await activeLog.tap();
    await expect(page.getByRole('button',{name:'返回活跃'})).toBeAttached();
    await backFromChat(page);
    await expect(activeTab).toHaveAttribute('aria-current','page');
    await expect(running).toBeVisible();
    await tabs.getByRole('button',{name:'Super Agent',exact:true}).tap();
    await expect(messages).toBeHidden();
    const superList=page.getByRole('list',{name:'Super Agent 会话'});
    const chatRow=superList.getByRole('button',{name:/日常协作/}).first();
    await expect(chatRow).toBeVisible();
    await page.screenshot({path:info.outputPath('super.png')});
    await chatRow.tap();
    await expect(page.getByRole('region', { name: '日常协作 渠道工作区' })).toBeVisible();
    await backFromChat(page);
    await expect(chatRow).toBeVisible();
    await agentTab.tap();
    await group.tap();
    await page.setViewportSize({width:390,height:320});
    const filter = page.getByRole('searchbox',{name:'筛选消息或项目'});
    await filter.fill('研发工作台');
    await expect(children.getByRole('button')).toHaveCount(3);
    await filter.blur();
    await messages.evaluate(el=>el.scrollTop = el.scrollHeight);
    const visible=children.getByRole('button').last();
    await visible.scrollIntoViewIfNeeded();
    await expect(visible).toBeInViewport();
    const position = await messages.evaluate(el=>el.scrollTop);
    expect(position).toBeGreaterThan(0);
    await visible.tap();
    await backFromChat(page);
    await expect(visible).toBeVisible();
    expect(await messages.evaluate(el=>el.scrollTop)).toEqual(position);
    await expect(filter).toHaveValue('研发工作台');
    await filter.fill('');
    await filter.blur();
    await page.setViewportSize({width:390,height:844});
    await firstChat.tap({timeout:4500});
    await expect(tabs).toBeHidden();
    await backFromChat(page);
    await expect(firstChat).toBeVisible();
    await firstChat.tap({timeout:4500});
    const header = page.locator('.workspace-header');
    const projects = header.getByRole('button', { name: '项目导航', exact: true });
    const agents = header.getByRole('button', { name: '切换 agent', exact: true });
    const nav = page.getByRole('navigation', { name: '项目导航' });
    await expect(agents).toBeVisible();
    const more = header.getByRole('button', { name: '工作区工具' });
    const superAgent = header.getByRole('button', { name: '切换 superAgent' });
    const notices = header.getByRole('button',{name:/消息通知/});
    await expect(notices).toHaveText('');
    incoming = true;
    notify!();
    await expect(notices).toHaveText('3');
    const remaining = page.locator('.session-chat-composer:visible').getByText('59% (23.30)',{exact:true});
    for (const width of [320, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(superAgent).toBeHidden({timeout:1500});
      await expect(more).toBeHidden();
      await expect(header.locator('.phone-back')).toBeHidden();
      expect((await header.boundingBox())!.height).toBeLessThanOrEqual(45);
      await expect(projects.locator('strong')).toHaveCSS('font-size','14px');
      await expect(projects.getByRole('img',{name:'运行中 1'})).toBeVisible();
      await expect(projects.getByRole('img',{name:'已完成或就绪 2'})).toBeVisible();
      await expect(agents.getByRole('img')).toHaveCSS('background-color','rgb(34, 197, 94)');
      expect(await projects.locator('.phone-project-counts').evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
      await expect(header.getByText(/^(项目|agent)$/)).toHaveCount(0);
      for (const button of [projects, agents]) {
        await expect(button).toBeInViewport({ratio:1});
        expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      }
      const daily = header.getByRole('group',{name:'当前用户今日用量'});
      await expect(header).not.toContainText('59%');
      const tokens = daily.locator('.phone-token-counts');
      await expect(tokens).toHaveText('447.3M (92%)');
      await expect(tokens).toHaveCSS('font-size', '12px');
      expect((await daily.boundingBox())!.width).toBeLessThan(width * 0.4);
      const amount = daily.getByText('229.95',{exact:true});
      for (const name of [projects.locator('strong'),agents.locator('strong')]) {
        await expect(name).toHaveCSS('font-weight','400',{timeout:1800});
      }
      for (const value of [tokens,amount,daily.getByText('10.61%'),remaining]) {
        await expect(value).toHaveCSS('font-weight','400',{timeout:1800});
      }
      for (const value of [notices.locator('b'),projects.locator('.phone-project-counts > span').first()]) {
        await expect(value).toHaveCSS('font-weight','600',{timeout:1800});
      }
      await expect(daily.getByText('10.61%')).toBeInViewport({ratio:1});
      for (const field of [remaining,tokens,amount]) {
        await expect(field).toBeInViewport({ratio:1});
        expect(await field.evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
      }
      await expect(header.locator('.workspace-mobile-bar')).not.toContainText(/测试账号|备用账号|今日/);
      await header.screenshot({path:info.outputPath('phone-usage-'+width+'.png')});
      const input=(await page.locator('.session-chat-composer form:visible').boundingBox())!;
      expect((await remaining.boundingBox())!.y).toBeGreaterThanOrEqual(input.y+input.height);
      await page.locator('.session-chat-composer:visible').screenshot({path:info.outputPath('phone-balance-'+width+'.png')});
      expect((await tokens.boundingBox())!.y).toBeLessThan((await amount.boundingBox())!.y);
      expect(await header.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    }
    await remaining.tap();
    const accountRanking=page.getByRole('dialog',{name:'账号项目排名'});
    await expect(accountRanking.getByRole('rowheader')).toHaveText(['研发工作台','数据平台与服务监控',
      ...Array.from({length:9},(_,i)=>'示例项目'+(i+1)),'资料整理']);
    await expect(accountRanking).toHaveAccessibleName('账号项目排名（12）');
    await expect(accountRanking).toContainText('分摊差额 0.47%');
    const quotaHeader=accountRanking.getByRole('columnheader',{name:'耗用额度',exact:true});
    await expect(quotaHeader).toHaveAttribute('aria-sort','descending');
    const rankingRows=accountRanking.locator('tbody tr');
    await expect(rankingRows.nth(0)).toContainText(/438\.00.*21\.26%/);
    await expect(rankingRows.nth(1)).toContainText(/470\.56.*19\.27%/);
    await expect(quotaHeader.locator('svg')).toBeInViewport({ratio:1});
    const rankingInfo=accountRanking.getByRole('button',{name:'统计说明'});
    await rankingInfo.tap();
    await expect(accountRanking.getByText(/按耗用额度从高到低排名/)).toBeVisible();
    await accountRanking.screenshot({path:info.outputPath('quota-order-explanation.png')});
    await rankingInfo.tap();
    await expect(accountRanking.getByRole('columnheader',{name:'调用次数'})).toBeVisible();
    await expect(accountRanking.getByRole('cell',{name:'1,623'})).toHaveCount(12);
    await page.setViewportSize({width:320,height:844});
    expect(await accountRanking.locator('table').evaluate(el=>el.parentElement!.scrollWidth-el.parentElement!.clientWidth)).toBe(0);
    await accountRanking.screenshot({path:info.outputPath('cycle-320.png')});
    expect(await accountRanking.getByRole('heading').evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
    await page.setViewportSize({width:320,height:568});
    const scrollArea=accountRanking.locator('.table-wrap');
    const box=(await scrollArea.boundingBox())!;
    const vertical=touchScreen(page);
    try {
      await vertical.start([180,box.y+215]);
      await vertical.move([166,box.y+156]);
      await vertical.move([125,box.y+65]);
      await vertical.end();
    } finally { await vertical.detach(); }
    await expect.poll(()=>scrollArea.evaluate(el=>el.scrollTop)).toBeGreaterThan(0);
    await expect(accountRanking.getByRole('button',{name:'本轮'})).toHaveAttribute('aria-pressed','true');
    await drag(accountRanking.getByRole('rowheader').last(),-96);
    await expect(accountRanking.getByRole('button',{name:'今日'})).toHaveAttribute('aria-pressed','true');
    await expect(accountRanking).toHaveAccessibleName('账号项目排名（4）');
    await expect(accountRanking).toContainText(/00:00 至 00:42/);
    await expect(accountRanking).toContainText(/今日耗用\s*4 点/);
    await expect(remaining).toBeAttached();
    await expect(accountRanking.getByRole('rowheader')).toHaveText(['研发工作台','项目一','数据平台与服务监控','资料整理']);
    await expect(accountRanking.locator('tbody tr td:last-child')).toHaveText(['1.89%','1.25%','0.61%','0.25%']);
    await expect(rankingRows.nth(0)).toContainText(/53\.85.*1\.89%/);
    await expect(rankingRows.nth(1)).toContainText(/35\.65.*1\.25%/);
    await expect(quotaHeader.locator('svg')).toBeInViewport({ratio:1});
    await accountRanking.screenshot({path:info.outputPath('account-projects.png')});
    await page.setViewportSize({width:320,height:844});
    expect(await accountRanking.locator('table').evaluate(el=>el.parentElement!.scrollWidth-el.parentElement!.clientWidth)).toBe(0);
    await accountRanking.screenshot({path:info.outputPath('account-320.png')});
    await accountRanking.getByRole('button',{name:'每小时'}).tap();
    const hourly=page.getByRole('dialog',{name:'账号今日每小时用量'});
    const plot=hourly.getByRole('slider');
    await expect(plot).toBeInViewport({ratio:1});
    await drag(plot,96);
    await expect(hourly.getByRole('button',{name:'每小时',pressed:true})).toBeVisible();
    await expect(hourly.getByRole('button',{name:'清除选区'})).toBeVisible();
    await hourly.getByRole('button',{name:/分摊额度/}).tap();
    await expect(hourly.getByRole('button',{name:'清除选区'})).toBeVisible();
    await hourly.getByRole('button',{name:'用户',exact:true}).tap();
    await expect(hourly.getByRole('rowheader',{name:'成员甲'})).toBeVisible();
    await hourly.getByRole('button',{name:'项目',exact:true}).tap();
    await expect(hourly.getByRole('button',{name:'清除选区'})).toBeVisible();
    await hourly.getByRole('button',{name:'今日',exact:true}).tap();
    await drag(accountRanking.getByRole('rowheader').first(),96);
    await expect(accountRanking.getByRole('button',{name:'本轮'})).toHaveAttribute('aria-pressed','true');
    await expect(accountRanking).toHaveAccessibleName('账号项目排名（12）');
    await expect(accountRanking.getByRole('rowheader').first()).toBeInViewport({ratio:1});
    await page.setViewportSize({width:320,height:844});
    await accountRanking.getByRole('button',{name:'今日'}).tap();
    await expect(accountRanking).toHaveAccessibleName('账号项目排名（4）');
    const periods=accountRanking.getByRole('group',{name:'统计范围'});
    const motion=()=>periods.evaluate(el=>({
      slider:getComputedStyle(el,'::before').transitionDuration,
      report:getComputedStyle(el.closest('[role=dialog]')!.querySelector('.ranking-report')!).animationName,
    }));
    expect(await motion()).toMatchObject({slider:expect.not.stringMatching(/^0s$/),report:'ranking-enter'});
    for(const period of ['本轮','今日','本轮','今日']){
      await accountRanking.getByRole('button',{name:period}).tap();
      await expect(accountRanking.getByText(period==='今日'?'今日耗用':'分摊额度',{exact:true})).toHaveCount(1);
      await expect(accountRanking.getByRole('rowheader')).toHaveCount(period==='今日'?4:12);
    }
    await page.emulateMedia({reducedMotion:'reduce'});
    expect(await motion()).toEqual({slider:'0s',report:'none'});
    await page.emulateMedia({reducedMotion:'no-preference'});
    await accountRanking.getByRole('button',{name:'用户'}).tap();
    const users=page.getByRole('dialog',{name:'账号用户排名'});
    await expect(users.getByRole('rowheader')).toHaveText(['成员甲1 项目','未归属']);
    await expect(users.locator('header')).toContainText('00:00 至 00:42');
    await expect(users.locator('header')).toContainText('剩余 59%');
    await expect(users.locator('header')).toContainText('重置后 00:17–00:42 2.50%');
    await expect(users).not.toContainText('账号用户排名');
    expect(await users.locator('header').evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
    await users.getByRole('button',{name:'展开 成员甲'}).tap();
    await expect(users.getByRole('rowheader',{name:'研发平台'})).toBeVisible();
    await expect(users.getByRole('cell',{name:'42',exact:true})).toHaveCount(2);
    await expect(users.getByRole('cell',{name:'1',exact:true})).toBeVisible();
    expect(await users.locator('table').evaluate(el=>el.parentElement!.scrollWidth-el.parentElement!.clientWidth)).toBe(0);
    await users.screenshot({path:info.outputPath('users-320.png')});
    await page.setViewportSize({width:393,height:852});
    await users.screenshot({path:info.outputPath('users-393.png')});
    await page.setViewportSize({width:320,height:844});
    await users.getByRole('button',{name:'本轮'}).tap();
    await expect(users.getByRole('rowheader')).toHaveText('测试成员');
    await users.getByRole('button',{name:'项目'}).tap();
    await expect(accountRanking.getByRole('rowheader')).toHaveCount(12);
    await accountRanking.getByRole('button',{name:/关闭/}).tap();
    const beforeTap=dailyReads;
    const tapTime=performance.now();
    await header.getByText('447.3M').tap();
    const myRanking=page.getByRole('dialog',{name:'我的今日项目排名'});
    await expect(myRanking.getByRole('rowheader')).toHaveText(['数据平台与服务监控','研发工作台']);
    console.log('Phone ranking tap to visible rows (ms)', Math.round(performance.now()-tapTime));
    expect(dailyReads).toBe(beforeTap);
    for (const width of [320,390]){
      await page.setViewportSize({width,height:844});
      const bounds=(await myRanking.boundingBox())!;
      expect(bounds.x+bounds.width/2).toBeCloseTo(width/2,0);
      expect(bounds.y+bounds.height/2).toBeCloseTo(422,0);
      expect(await myRanking.locator('table').evaluate(el=>el.parentElement!.scrollWidth-el.parentElement!.clientWidth)).toBe(0);
    }
    await myRanking.screenshot({path:info.outputPath('my-projects.png')});
    await myRanking.getByRole('button',{name:'展开 数据平台与服务监控'}).tap();
    await expect(myRanking.getByRole('group',{name:'数据平台与服务监控用量明细'})).toBeVisible();
    await myRanking.getByRole('button',{name:/关闭/}).tap();
    await expect(myRanking).toBeHidden();
    await notices.tap();
    const alerts = page.getByRole('dialog',{name:'消息通知'});
    await expect(alerts.getByRole('listitem')).toHaveCount(3);
    await expect(alerts).not.toContainText('正在阅读的对话');
    const bounds = (await alerts.boundingBox())!;
    expect(bounds.x + bounds.width/2).toBeCloseTo(195,0);
    expect(bounds.y + bounds.height/2).toBeCloseTo(422,0);
    await alerts.screenshot({path:info.outputPath('phone-alerts.png')});
    await alerts.getByRole('button',{name:/版本计划.*已完成/}).tap();
    await expect(alerts).toBeHidden();
    await expect(projects).toContainText('数据平台与服务监控');
    await notices.tap();
    await alerts.getByRole('button',{name:/正在阅读的对话/}).tap();
    await expect(projects).toContainText('研发工作台');
    await expect(agents).toContainText('版本计划');
    incoming = false;
    notify!();
    await expect(notices).toHaveText('');
    // A standalone phone may clip painting below the reported visual viewport.
    const device = await page.context().newCDPSession(page);
    try {
      await device.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, bottom: 34 } });
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
        Object.defineProperty(window.visualViewport!, 'height', { configurable: true, value: screen.height - 59 });
        window.visualViewport!.dispatchEvent(new Event('resize'));
      });
      const composer = page.locator('.session-chat-composer:visible');
      await expect(composer.getByRole('button', { name: '发送消息' })).toBeVisible();
      const bounds = (await composer.boundingBox())!;
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(844 - 59);
    } finally {
      await device.send('Emulation.setSafeAreaInsetsOverride', { insets: {} });
      await device.detach();
      await page.evaluate(() => {
        Reflect.deleteProperty(navigator, 'standalone');
        Reflect.deleteProperty(window.visualViewport!, 'height');
        window.visualViewport!.dispatchEvent(new Event('resize'));
      });
    }
    // Mobile Safari can pan its visual viewport independently of layout when editing.
    await page.evaluate(() => {
      const viewport = window.visualViewport!;
      Object.defineProperties(viewport, { height: {configurable: true, value: 450}, offsetTop: {configurable: true, value: 85} });
      viewport.dispatchEvent(new Event('resize'));
      viewport.dispatchEvent(new Event('scroll'));
    });
    const workspace = page.locator('.workspace-root');
    await expect.soft.poll(async () => (await workspace.boundingBox())!.y, {timeout:1500}).toBe(85);
    await expect(workspace).toHaveCSS('height', '450px');
    await page.evaluate(() => {
      const viewport = window.visualViewport!;
      Reflect.deleteProperty(viewport, 'height');
      Reflect.deleteProperty(viewport, 'offsetTop');
      viewport.dispatchEvent(new Event('resize'));
    });
    await expect(workspace).toHaveCSS('height','844px');
    const finger = touchScreen(page);
    await finger.start([75,360]);
    await finger.move([158,361]);
    await expect.soft.poll(async()=>(await header.boundingBox())!.x,{timeout:800}).toBeCloseTo(83,0);
    await expect.soft(page.locator('.phone-home')).toBeInViewport({timeout:500});
    await expect(nav).toBeHidden({timeout:1500});
    await finger.cancel();
    await expect.poll(async()=>(await header.boundingBox())!.x).toBe(0);
    await expect(agents).toBeVisible();
    // On the right there may be less than a thumb's width of travel left.
    // Check both the interactive transition and the screen after release.
    for (const [start,end,y] of [[312,362,330],[193,251,350],[346,378,320],[373,388,360],[6,90,340],[205,270,26]]) {
      await finger.start([start,y]);
      await finger.move([end,y+2]);
      await expect.poll(async()=>(await header.boundingBox())!.x,{timeout:800}).toBeCloseTo(end-start,0);
      await finger.end();
      await expect(workspace).toHaveAttribute('data-home','true',{timeout:1600});
      await expect(firstChat).toBeInViewport();
      await firstChat.tap();
      await expect(agents).toBeVisible();
    }
    // A thumb can start at a diagonal, then straighten while the header refreshes.
    await finger.start([162,340]);
    await finger.move([184,357]);
    incoming = true;
    notify!();
    await expect(notices).not.toHaveText('');
    await finger.move([246,359]);
    await finger.end();
    await expect(workspace).toHaveAttribute('data-home','true',{timeout:1600});
    incoming = false;
    notify!();
    await expect(children.getByRole('button',{name:/定位未读消息 · 版本计划/})).toHaveCount(0);
    await firstChat.tap();
    await expect(agents).toBeVisible();

    // Left drags on the header and blank space must never preview or commit back.
    for (const [start,end,y] of [[220,160,340],[300,35,340],[210,45,26]]) {
      await finger.start([start,y]);
      await finger.move([end,y+2]);
      await expect(workspace).not.toHaveAttribute('data-swipe','',{timeout:500});
      expect((await header.boundingBox())!.x).toBe(0);
      await finger.end();
      await expect(workspace).toHaveAttribute('data-home','false');
      await expect(agents).toBeVisible();
    }
    // Retry immediately, before the first drag has finished snapping back.
    await finger.start([180,340]);
    await finger.move([202,342]);
    await finger.end();
    await finger.start([180,340]);
    await finger.move([260,342]);
    await finger.end();
    await expect(workspace).toHaveAttribute('data-home','true',{timeout:1600});
    await firstChat.tap();
    await expect(agents).toBeVisible();
    // A quick short flick in the middle should also work.
    await finger.start([188,340]);
    await finger.move([228,342]);
    await finger.end();
    await expect(workspace).toHaveAttribute('data-home','true',{timeout:1600});
    await firstChat.tap();
    await expect(agents).toBeVisible();
    // A small nudge or a swipe pulled back to the start must not leave the chat.
    await finger.start([295,350]);
    await finger.move([365,351]);
    await finger.move([301,351]);
    await finger.end();
    await expect.poll(async()=>(await header.boundingBox())!.x).toBe(0);
    await expect(agents).toBeVisible();
    for (const [start,end] of [[82,310],[62,310]]) {
      // A loading placeholder may disappear while the finger is down.
      if (start === 82) await workspace.locator('main.workspace-tool-main').evaluate(main => {
        const node = document.createElement('div');
        node.id = 'transient';
        node.style.cssText = 'position:fixed;inset:0;z-index:1000';
        main.append(node);
      });
      await finger.start([start,330]);
      await finger.move([180,331]);
      await expect.soft.poll(async()=>(await header.boundingBox())!.x,{timeout:800}).toBeCloseTo(180-start,0);
      await page.screenshot({path:info.outputPath('drag-'+start+'.png')});
      await expect(nav).toBeHidden();
      if (start === 82) await page.locator('#transient').evaluate(node => node.remove());
      await finger.move([end,333]);
      await finger.end();
      await expect(workspace).toHaveAttribute("data-home","true",{timeout:2500});
      await expect(messages).toBeVisible({timeout:2500});
      await firstChat.tap({timeout:4500});
      await expect(agents).toBeVisible();
    }
    await finger.start([70,350]);
    await finger.move([80,290]);
    await finger.move([200,180]);
    await finger.end();
    await expect(nav).toBeHidden();
    expect(await page.evaluate(() => [window.scrollX, window.scrollY])).toEqual([0,0]);
    // A nested code viewport owns the horizontal axis in both directions.
    await workspace.locator('main.workspace-tool-main').evaluate(main => {
      const code = document.createElement('pre');
      code.id = 'overflow-code';
      code.textContent = 'long_code_line'.repeat(100);
      code.style.cssText = 'position:absolute;top:180px;left:0;width:100%;height:100px;overflow:auto;white-space:pre;z-index:100';
      main.append(code);
    });
    await finger.start([310,275]);
    await finger.move([184,274]);
    await finger.move([70,274]);
    await finger.end();
    await expect(nav).toBeHidden();
    await expect.poll(()=>page.locator('#overflow-code').evaluate(el=>el.scrollLeft)).toBeGreaterThan(0);
    await page.locator('#overflow-code').evaluate(el=>el.remove());
    await finger.detach();
    await projects.tap();
    await expect(nav).toBeHidden();
    const picker=page.getByRole('dialog',{name:'切换项目'});
    await expect(picker).toBeVisible();
    await expect(picker.getByText(/其他账号项目|未归属项目/)).toHaveCount(0);
    const projectRow=picker.getByRole('button',{name:'研发工作台',exact:true});
    await expect(projectRow.getByRole('img',{name:'运行中 1'})).toBeVisible();
    await expect(projectRow.getByRole('img',{name:'已完成或就绪 2'})).toBeVisible();
    expect((await picker.boundingBox())!.y).toBeCloseTo((await header.boundingBox())!.height-1,0);
    await page.screenshot({path:info.outputPath('navigation.png')});
    const manifestLink = page.locator('link[rel=manifest]');
    const manifest = await (await page.request.get((await manifestLink.getAttribute('href'))!)).json();
    expect(manifest).toMatchObject({display: 'standalone', start_url: '/', name: 'Agents'});
    const icon = await page.request.get((await page.locator('link[rel=apple-touch-icon]').getAttribute('href'))!);
    expect(icon.headers()['content-type']).toContain('image/png');
    expect((await icon.body()).readUInt32BE(16)).toBe(1024);
    const search=picker.getByRole('searchbox',{name:'搜索项目'});
    await expect(search).not.toBeFocused();
    await search.fill('数据平台');
    await expect(picker.getByRole('button',{name:'研发工作台',exact:true})).toHaveCount(0);
    await picker.getByRole('button',{name:projectTabs[1].projectName,exact:true}).tap();
    await expect(projects).toContainText(projectTabs[1].projectName);
    const dialog = page.getByRole('dialog', { name: '切换 agent' });
    await expect(dialog.getByRole('searchbox')).not.toBeFocused();
    const sheet = (await dialog.boundingBox())!;
    expect(sheet.y).toBeCloseTo((await header.boundingBox())!.height-1,0);
    await expect(dialog.getByRole('button',{name:'日志分析',exact:true}).getByRole('img')).toHaveCSS('background-color','rgb(59, 130, 246)');
    await page.screenshot({ path: info.outputPath('switcher.png') });
    await dialog.getByRole('button', { name: '日志分析', exact: true }).tap();
    await expect(agents).toContainText('日志分析');
    await expect(agents.getByRole('img')).toHaveCSS('background-color','rgb(59, 130, 246)');
    await agents.tap();
    await expect(dialog).toBeVisible();
    expect((await dialog.boundingBox())!.y).toBeCloseTo((await header.boundingBox())!.height-1,0);
    await dialog.getByRole('button',{name:'日志分析',exact:true}).tap();
    await projects.tap();
    await picker.getByRole('button',{name:'研发工作台',exact:true}).tap();
    await dialog.getByRole('button',{name:'版本计划',exact:true}).tap();
    await expect(projects).toContainText('研发工作台');
    await expect(agents).toContainText('版本计划');
    await page.setViewportSize({width:844,height:390});
    await projects.tap();
    await expect(picker.getByRole('searchbox')).toBeInViewport({ratio:1});
    expect((await picker.boundingBox())!.y).toBeCloseTo((await header.boundingBox())!.height-1,0);
    await page.screenshot({path:info.outputPath('landscape.png')});
    await page.setViewportSize({width:320, height:640});
    await picker.getByRole('button', {name:'项目列表',exact:true}).tap();
    const directory = page.getByRole('table',{name:'项目列表',exact:true});
    await expect(directory).toBeVisible();
    await expect(directory.getByText(/其他账号项目|未归属项目/)).toHaveCount(0);
    await page.getByRole('textbox',{name:'筛选项目'}).fill('数据平台与服务监控');
    const project = directory.getByRole('button',{name:projectTabs[1].projectName,exact:true});
    await expect(project).toBeVisible();
    await page.screenshot({path:info.outputPath('directory.png')});
    expect(await directory.evaluate(table => table.clientWidth)).toBeLessThanOrEqual(320);
    await expect(directory.getByRole('button',{name:'打开项目 ' + projectTabs[1].projectName})).toBeInViewport({ratio:1});
    await page.setViewportSize({width:844, height:390});
    await expect(page.getByRole('button', {name:'全部列'})).toBeInViewport({ratio:1});
    await page.getByRole('button',{name:'全部列'}).tap();
    await expect(directory.getByRole('button',{name:'描述排序'})).toBeVisible();
    await page.getByRole('button',{name:'精简列'}).tap();
    await page.setViewportSize({width:320, height:640});
    await page.getByRole('button',{name:'全部列'}).tap();
    await expect(directory.getByRole('button',{name:'描述排序'})).toBeVisible();
    await page.getByRole('button',{name:'精简列'}).tap();
    await project.tap();
    await expect(agents).toContainText('日志分析');
    await expect(agents.getByRole('img')).toHaveCSS('background-color','rgb(59, 130, 246)');
    await expect(header.getByText('229.95 | 10.61%', {exact:true})).toBeVisible();

    await backFromChat(page);
    if (await group.getAttribute('aria-expanded') !== 'true') await group.tap();
    const target=children.getByRole('button',{name:'研发工作台 · 日志分析'});
    const remove=children.getByRole('button',{name:'删除 日志分析'});
    const id=projectTabs[0].projectId+'-1';
    const path='/api/sessions/'+id+'/record?close_tab=true';
    const attempts:string[]=[];
    page.on('request',req=>{if(req.method()==='DELETE') attempts.push(new URL(req.url()).pathname);});
    const swipe=touchScreen(page);
    try {
      await drag(children.getByRole('button',{name:/数据质量检查/}),-105);
      await expect(children.getByRole('button',{name:/^删除 /})).toHaveCount(0);
      await drag(target,100);
      await expect(remove).toBeHidden();
      await drag(target,-20);
      await expect(remove).toBeHidden();
      await drag(target,-105);
      await expect(remove).toBeInViewport({ratio:1,timeout:1800});
      expect((await target.locator('strong').boundingBox())!.x).toBeGreaterThanOrEqual(6);
      await page.screenshot({path:info.outputPath('phone-delete.png')});
      await target.tap();
      await expect(remove).toBeHidden();
      await expect(tabs).toBeVisible();
      await drag(target,-105);
      await expect(remove).toBeInViewport({ratio:1});
      await drag(target,100);
      await expect(remove).toBeHidden();
      await drag(firstChat,-100);
      await expect(children.getByRole('button',{name:'删除 版本计划'})).toBeVisible();
      await drag(target,-100);
      await expect(children.getByRole('button',{name:/^删除 /})).toHaveCount(1);
      await expect(remove).toBeInViewport({ratio:1});
      const action=(await remove.boundingBox())!;
      await swipe.start([action.x+30,action.y+24]);
      expect(action.x).toBeGreaterThan(200);
      await swipe.move([action.x-80,action.y+24]);
      await swipe.end();
      await expect(remove).toBeInViewport({ratio:1});
      expect(attempts).toEqual([]);
      await page.route(path,route=>route.fulfill({status:403,json:{error:'没有删除权限'}}),{times:1});
      await remove.tap();
      await expect(page.getByRole('alert').filter({hasText:'没有删除权限'})).toBeVisible();
      await expect(target).toBeVisible();
      await drag(target,-110);
      const accepted=page.waitForResponse(res=>res.url().endsWith(path)&&res.status()===202);
      await remove.tap();
      await accepted;
      await expect(target).toHaveCount(0);
      await expect(firstChat).toBeVisible();
      expect(attempts).toEqual(Array(2).fill('/api/sessions/'+id+'/record'));
      await page.reload();
      await group.tap();
      await expect(firstChat).toBeVisible();
      await expect(target).toHaveCount(0);
      await expect(children.getByRole('button')).toHaveCount(2);
    } finally { await swipe.detach(); }
    const add=messages.getByRole('button',{name:'在 研发工作台 新建 agent'});
    await expect(add).toBeInViewport();
    await page.route('**/api/sessions/prepare',route=>route.fulfill({json:{ready:true,count:1}}));
    await page.route('**/api/sessions/launch-models?*',route=>route.fulfill({json:{models:[{model_id:'sample-high',reasoning_efforts:[],service_tiers:[]}]}}));
    await page.evaluate(()=>{
      Object.defineProperty(navigator,'standalone',{configurable:true,value:true});
      document.documentElement.setAttribute('data-theme','midnight');
    });
    await add.tap();
    const create=page.getByRole('dialog',{name:'新建 agent · 研发工作台'});
    await expect(create).toBeVisible();
    await expect(group).toHaveAttribute('aria-expanded','true');
    await create.getByLabel('类型').selectOption('codex');
    const nameField=create.getByLabel('agent 名称');
    await nameField.tap();
    const ime=await page.context().newCDPSession(page);
    try {
      await ime.send('Input.imeSetComposition',{text:'xiao lian',selectionStart:9,selectionEnd:9});
      await page.evaluate(()=>{
        const viewport=window.visualViewport!;
        Object.defineProperties(viewport,{height:{configurable:true,value:350},offsetTop:{configurable:true,value:59}});
        viewport.dispatchEvent(new Event('resize'));
      });
      await expect(nameField).toBeFocused();
      await expect(nameField).toHaveValue('xiao lian');
      // CDP can test marked text and page focus, not the iOS candidate window.
      await expect(create.getByRole('group',{name:'拼音候选'})).toHaveCount(0);
      await expect(create.getByRole('button',{name:'新建 agent',exact:true})).toBeInViewport({ratio:1});
      await ime.send('Input.insertText',{text:'笑脸'});
      await expect(nameField).toHaveValue('笑脸');
      await nameField.fill('');
      await ime.send('Input.imeSetComposition',{text:'ben zhou',selectionStart:8,selectionEnd:8});
      await expect.poll(async()=>{const box=(await create.boundingBox())!;return box.y+box.height;},{timeout:1500}).toBeLessThanOrEqual(409);
      await ime.send('Input.insertText',{text:'本周'});
      await ime.send('Input.imeSetComposition',{text:'ji hua',selectionStart:6,selectionEnd:6});
      await ime.send('Input.insertText',{text:'计划'});
      await expect(nameField).toHaveValue('本周计划');
      await page.screenshot({path:info.outputPath('create-ime.png')});
      const dialogBox=(await create.boundingBox())!;
      const actionBox=(await create.getByRole('button',{name:'新建 agent',exact:true}).boundingBox())!;
      expect(dialogBox.height).toBeLessThanOrEqual(280);
      expect(actionBox.y-dialogBox.y).toBeLessThan(15);
      expect(actionBox.height).toBeGreaterThanOrEqual(42);
      expect(await create.locator('form').evaluate(el=>el.parentElement!.scrollHeight-el.parentElement!.clientHeight)).toBe(0);
      await page.evaluate(()=>document.documentElement.setAttribute('data-theme','light'));
      await page.setViewportSize({width:393,height:852});
      await page.screenshot({path:info.outputPath('create-light.png')});
      expect((await create.boundingBox())!.width).toBeLessThanOrEqual(336);
      await nameField.press('Enter');
      await expect(create).toBeVisible();
      await expect(nameField).toHaveValue('本周计划');
    } finally {
      await ime.detach();
      await page.evaluate(()=>{
        const viewport=window.visualViewport!;
        Reflect.deleteProperty(viewport,'height');
        Reflect.deleteProperty(viewport,'offsetTop');
        viewport.dispatchEvent(new Event('resize'));
      });
    }
    const memory=create.getByRole('checkbox',{name:'使用个人记忆与 Skill'});
    await expect(memory).toBeChecked();
    await memory.tap();
    await expect(memory).not.toBeChecked();
    await memory.tap();
    await expect(memory).toBeChecked();
    await create.getByLabel('模型').selectOption('sample-high');
    const confirm=create.getByRole('button',{name:'新建 agent',exact:true});
    await expect(confirm).toBeInViewport({ratio:1});
    expect(await create.locator('form').evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
    await create.screenshot({path:info.outputPath('create-agent.png')});
    const writes:Record<string,unknown>[]=[];
    await page.route('**/api/sessions',async route=>{
      if(route.request().method()!=='POST')return route.fallback();
      const data=route.request().postDataJSON();
      writes.push(data);
      if(writes.length===1)return route.fulfill({status:409,json:{error:'所选模型不可用'}});
      const fixture = new Database(join(root,'agentmanager.db'));
      try{
        fixture.prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id,created_at,updated_at) VALUES (?,?,?,'running','session','codex','phone-new-native',?,datetime('now'),datetime('now'))")
          .run('phone-new',data.project_id,'',user.id);
        const session=fixture.prepare("SELECT * FROM sessions WHERE id='phone-new'").get();
        await route.fulfill({json:{ok:true,session}});
      } finally {fixture.close();}
    });
    await confirm.tap();
    await expect(create.getByRole('alert')).toContainText('所选模型不可用');
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({project_id:projectTabs[0].projectId,tab_name:'本周计划',
      cli_type:'codex',environment_id:'native',launch_preference:{model_id:'sample-high'}});
    expect(writes[0]).not.toHaveProperty('task');
    await create.getByLabel('模型').selectOption('');
    await nameField.tap();
    await nameField.dispatchEvent('compositionstart');
    await nameField.fill('闲聊');
    // A keyboard may disappear without a matching compositionend.
    await nameField.blur();
    await confirm.tap();
    await expect(create).toBeHidden();
    expect(writes).toHaveLength(2);
    expect(writes[1]).toMatchObject({tab_name:'闲聊',environment_id:'native'});
    expect(writes[1]).not.toHaveProperty('launch_preference');
    // The launch receipt has no name and task is empty. Even before a rename
    // event reaches this device, all three views should use the submitted name.
    await expect(agents).toContainText('闲聊',{timeout:1600});
    rename!('闲聊');
    await expect(agents).toContainText('闲聊');
    await backFromChat(page);
    await expect(messages).toBeVisible();
    const named=(name:string)=>page.getByRole('button',{name:'研发工作台 · '+name,exact:true});
    await expect(named('闲聊')).toBeVisible({timeout:2500});
    await page.screenshot({path:info.outputPath('name-agents.png')});
    await activeTab.tap();
    await expect(named('闲聊')).toBeVisible();
    await page.screenshot({path:info.outputPath('name-active.png')});
    rename!('闲聊改名');
    await expect(named('闲聊改名')).toBeVisible();
    await agentTab.tap();
    await expect(named('闲聊改名')).toBeVisible();
    await named('闲聊改名').tap();
    await expect(agents).toContainText('闲聊改名');
    await expect.poll(async()=>{
      const {state}=await (await page.request.get('/api/user-state')).json();
      return state['project:'+projectTabs[0].projectId]?.terminalLabels?.['phone-new'];
    }).toBe('闲聊改名');
    await page.reload();
    await group.tap();
    await expect(named('闲聊改名')).toBeVisible();
    await activeTab.tap();
    await expect(named('闲聊改名')).toBeVisible();
  });
});

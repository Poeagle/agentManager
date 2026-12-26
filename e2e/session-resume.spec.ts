import { expect, test } from '@playwright/test';
import { join } from 'path';
import { mkdirSync } from 'node:fs';

test('Close session releases server resources, removes the agent, and persists the closure', async ({ page }, testInfo) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  })).ok()).toBeTruthy();
  const projectPath = join(process.cwd(), '.test-data', 'e2e', 'persistence-project');
  const existing = (await (await page.request.get('/api/projects')).json()).projects.find((project: { path: string }) => project.path === projectPath);
  const project = existing ?? (await (await page.request.post('/api/projects', { data: { name: 'Close Session Project', path: projectPath } })).json()).project;
  const { session } = await (await page.request.post('/api/sessions', { data: { project_path: projectPath, project_id: project.id, mode: 'terminal' } })).json();
  expect((await page.request.delete(`/api/sessions/${session.id}`)).ok()).toBeTruthy();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.request.put('/api/user-state/app', { data: { value: { projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}` } } });
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`, { data: { value: {
    terminalInstances: [{ id: session.id, label: 'Close test' }], activeTerminalId: session.id,
    hiddenSessionIds: [], explorerInstances: [],
  } } });
  let closes = 0;
  await page.route(url => url.pathname === `/api/sessions/${session.id}/record`, async (route) => {
    if (route.request().method() !== 'DELETE') return route.continue();
    closes++;
    if (closes === 1) await route.fulfill({ status: 500, json: { error: 'Test cleanup failure' } });
    else await route.continue();
  });
  await page.goto('/');
  const actions = page.getByRole('group', { name: '会话操作' });
  await expect(actions).toBeVisible();
  const parentBox = await actions.locator('..').boundingBox();
  const actionBox = await actions.boundingBox();
  expect(parentBox).not.toBeNull(); expect(actionBox).not.toBeNull();
  expect(Math.abs(actionBox!.x + actionBox!.width / 2 - parentBox!.x - parentBox!.width / 2)).toBeLessThan(2);
  expect(Math.abs(actionBox!.y + actionBox!.height / 2 - parentBox!.y - parentBox!.height / 2)).toBeLessThan(2);
  await page.screenshot({ path: testInfo.outputPath('ended-session-centered.png') });
  await page.getByRole('button', { name: '关闭并永久删除', exact: true }).click();
  await expect(actions.getByRole('alert')).toHaveText('Test cleanup failure');
  await expect(actions).toBeVisible();
  await page.getByRole('button', { name: '关闭并永久删除', exact: true }).click();
  await expect(actions).toBeHidden();
  await expect(page.getByText('Close test', { exact: true })).toBeHidden();
  expect(closes).toBe(2);
  await expect.poll(async () => {
    const state = await (await page.request.get('/api/user-state')).json();
    return state.state[`project:${project.id}`]?.terminalInstances?.some((tab: { id: string }) => tab.id === session.id);
  }).toBe(false);
  await page.reload();
  await expect(page.getByRole('group', { name: '会话操作' })).toBeHidden();
  await expect.poll(async () => (await page.request.get(`/api/sessions/${session.id}`)).status()).toBe(404);
});

test('Resume shows failure, immediate retry feedback, and progress until terminal readiness', async ({ page }, testInfo) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  })).ok()).toBeTruthy();
  const projectPath = join(process.cwd(), '.test-data', 'e2e', 'persistence-project');
  const existing = (await (await page.request.get('/api/projects')).json()).projects.find((project: { path: string }) => project.path === projectPath);
  const project = existing ?? (await (await page.request.post('/api/projects', {
    data: { name: 'Resume Feedback Project', path: projectPath },
  })).json()).project;
  const { session } = await (await page.request.post('/api/sessions', {
    data: { project_path: projectPath, project_id: project.id, mode: 'terminal' },
  })).json();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.request.put('/api/user-state/app', { data: { value: {
    projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}`,
  } } });
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`, { data: { value: {
    terminalInstances: [{ id: session.id, label: 'Resume test' }], activeTerminalId: session.id,
    hiddenSessionIds: [], explorerInstances: [],
  } } });

  // Simulate a native CLI's delayed restore without launching Claude/Codex or
  // touching the user's real sessions. The full UI and xterm handshake run.
  const {agents}=await(await page.request.get('/api/agent/capabilities?view=agents')).json();
  let row = { ...session, status: 'cancelled', stop_reason: 'memory_pressure' as string | null, cli_type: 'codex', agent_id:'codex',native_session_id:'test-conversation',agent:agents.find((agent:{id:string})=>agent.id==='codex'),codex_session_id: 'test-conversation',claude_session_id:null };
  row.agent_runtime = { session_id: 'test-conversation', state: 'idle', observed_at: new Date().toISOString() };
  let requests = 0;
  let connections = 0;
  let handshakes = 0;
  let extraSessions = 0;
  let releaseResume!: () => void;
  let terminalReady!: () => void;
  let terminalError!: () => void;
  let publish!: (event: Record<string, unknown>) => void;
  const resumeGate = new Promise<void>((resolve) => { releaseResume = resolve; });
  await page.route('**/api/sessions**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === `/api/sessions/${session.id}/resume`) {
      requests++;
      if (requests === 1) {
        await route.fulfill({ status: 400, json: { error: 'Test restore failure' } });
      } else {
        await resumeGate;
        row = { ...row, status: 'running', stop_reason: null };
        await route.fulfill({ json: { ok: true, session: row } });
      }
    } else if (url.pathname === '/api/sessions') {
      if (route.request().method() === 'POST') extraSessions++;
      await route.fulfill({ json: { sessions: [row] } });
    } else if (url.pathname === `/api/sessions/${session.id}/rendered-output`) {
      await route.fulfill({ json: { rendered: 'Previously saved conversation\r\n' } });
    } else {
      await route.continue();
    }
  });
  await page.routeWebSocket(`**/api/terminal/${session.id}?**`, (socket) => {
    connections++;
    terminalError = () => socket.send(JSON.stringify({ type: 'error', message: 'Test connection failure' }));
    terminalReady = () => {
      socket.send(JSON.stringify({ type: 'output', data: 'Restored conversation\r\n' }));
      socket.send(JSON.stringify({ type: 'ready' }));
    };
    socket.onMessage((message) => {
      const type = JSON.parse(String(message)).type;
      if (type === 'resize') handshakes++;
      if (type === 'ping') socket.send(JSON.stringify({ type: 'pong' }));
    });
  });
  await page.routeWebSocket('**/api/stream', socket => {
    publish = event => socket.send(JSON.stringify({ session_id: session.id, project_id: project.id, ...event }));
  });

  await page.goto('/');
  const pauseStatus = page.getByRole('status').filter({ hasText: '内存压力过高，会话已暂停' });
  const tab = page.locator(`.workspace-tab[data-session-id="${session.id}"]`);
  await expect(pauseStatus).toBeVisible();
  await expect(tab.getByTitle('内存压力过高 · 会话已暂停')).toHaveCSS('background-color', 'rgb(107, 114, 128)');
  await page.getByRole('button', { name: '原始终端', exact: true }).click();
  await expect(page.getByRole('group', { name: '会话操作' })).toContainText('内存压力过高，会话已暂停');
  await page.getByRole('button', { name: '对话', exact: true }).click();
  await expect(pauseStatus).toBeVisible();
  expect(requests).toBe(0);
  await page.getByRole('button', { name: '恢复会话', exact: true }).click();
  await expect(page.getByRole('alert').filter({hasText:'Test restore failure'})).toBeVisible();
  await page.getByRole('button', { name: '重试恢复会话', exact: true }).click();
  await expect(page.getByRole('button', { name: '正在恢复…' })).toBeDisabled();
  await expect(page.getByRole('status').filter({ hasText: /Resuming|Session resumed/ })).toContainText('starting session');
  expect(requests).toBe(2);
  await page.screenshot({ path: testInfo.outputPath('resume-starting.png') });

  releaseResume();
  await expect(page.getByRole('status').filter({ hasText: /Resuming|Session resumed/ })).toContainText('connecting terminal');
  await expect(tab.getByTitle('正在恢复会话')).toHaveCSS('background-color', 'rgb(107, 114, 128)');
  await expect(page.getByRole('button', { name: '恢复会话', exact: true })).toBeHidden();
  await expect(page.getByRole('button', { name: 'Reconnect', exact: true })).toBeHidden();
  await expect.poll(() => typeof terminalReady).toBe('function');
  await page.screenshot({ path: testInfo.outputPath('resume-connecting.png') });
  // Recovery starts in the conversation view; inspect and reconnect the
  // same native transport through its raw view when its handshake fails.
  await page.getByRole('button', { name: '原始终端', exact: true }).click();
  const connectionsBeforeRetry = connections;
  const handshakesBeforeRetry = handshakes;
  terminalError();
  await expect(page.getByRole('alert').filter({hasText:'Test connection failure'})).toBeVisible();
  await page.getByRole('button', { name: 'Reconnect', exact: true }).click();
  await expect.poll(() => connections).toBeGreaterThan(connectionsBeforeRetry);
  await expect.poll(() => handshakes).toBeGreaterThan(handshakesBeforeRetry);
  terminalReady();
  await expect(page.getByRole('status').filter({ hasText: /Resuming|Session resumed/ })).toHaveText('Session resumed');
  await expect(tab.getByTitle('Codex 本轮已结束 · 等待输入')).toHaveCSS('background-color', 'rgb(34, 197, 94)');
  await expect(page.getByRole('status').filter({ hasText: /Resuming|Session resumed/ })).toBeHidden();
  expect(requests).toBe(2);
  expect(extraSessions).toBe(0);

  await page.getByRole('button', { name: '对话', exact: true }).click();
  row.agent_runtime = { ...row.agent_runtime, state: 'running', observed_at: new Date(Date.now() + 1000).toISOString() };
  publish({ type: 'session.runtime', data: JSON.stringify({ runtime: row.agent_runtime }) });
  await expect(tab.getByTitle('Codex 运行中 · 原生执行记录')).toHaveCSS('background-color', 'rgb(59, 130, 246)');
  row.agent_runtime = { ...row.agent_runtime, state: 'waiting_for_input', observed_at: new Date(Date.now() + 1000).toISOString() };
  publish({ type: 'session.runtime', data: JSON.stringify({ runtime: row.agent_runtime }) });
  await expect(tab.getByTitle('Codex 等待用户输入')).toHaveCSS('background-color', 'rgb(234, 179, 8)');
  row = { ...row, status: 'completed', agent_runtime: { ...row.agent_runtime, state: 'idle' } };
  publish({ type: 'session_end' });
  await expect(page.getByRole('button', { name: '恢复会话', exact: true })).toBeVisible();
  await expect(tab.getByTitle('会话已停止 · 可恢复')).toHaveCSS('background-color', 'rgb(107, 114, 128)');
});

test('Opening a recoverable ended Codex tab retries a temporary outage and reconnects the same thread', async ({page}) => {
  const auth=await(await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{
    data:{username:'e2e-admin',password:'test-password'},
  })).ok()).toBe(true);
  const projectPath=join(process.cwd(),'.test-data','e2e','automatic-account-recovery');
  mkdirSync(projectPath,{recursive:true});
  const {project}=await(await page.request.post('/api/projects',{data:{name:'Automatic account recovery',path:projectPath}})).json();
  const {session}=await(await page.request.post('/api/sessions',{data:{
    project_path:projectPath,project_id:project.id,mode:'terminal',
  }})).json();
  const {agents}=await(await page.request.get('/api/agent/capabilities?view=agents')).json();
  const agent=agents.find((item:{id:string})=>item.id==='codex');
  const native='019ff001-3434-7434-8434-343434343434';
  const ended={...session,status:'completed',agent_id:'codex',cli_type:'codex',agent,can_recover_on_open:true,
    native_session_id:native,codex_session_id:native,agent_environment_id:'account:fixture'};
  const running={...ended,status:'running',can_recover_on_open:false,agent:{...agent,sessionHost:'managed',terminal:{...agent.terminal,onDemand:true}}};
  let row=ended;
  const recoveryRequests:unknown[]=[];
  await page.route('**/api/sessions**',async route=>{
    const path=new URL(route.request().url()).pathname;
    if (path===`/api/sessions/${session.id}/resume`) {
      recoveryRequests.push(route.request().postDataJSON());
      if(recoveryRequests.length===1)return route.fulfill({status:503,json:{error:'Engine temporarily unavailable'}});
      row=running;
      return route.fulfill({json:{ok:true,session:row}});
    }
    if(path==='/api/sessions')return route.fulfill({json:{sessions:[row]}});
    if(path===`/api/sessions/${session.id}`)return route.fulfill({json:{session:row}});
    return route.continue();
  });
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true'}}});
  await page.request.put('/api/user-state/app',{data:{value:{
    projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:'project-'+project.id,
  }}});
  await page.request.put('/api/user-state/'+encodeURIComponent('project:'+project.id),{data:{value:{
    terminalInstances:[{id:session.id,label:'自动重连'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[],
  }}});
  const terminalConnections:string[]=[];
  page.on('websocket',socket=>{
    if(new URL(socket.url()).pathname===`/api/terminal/${session.id}`)terminalConnections.push(socket.url());
  });
  await page.goto('/');
  await expect(page.getByRole('status').filter({hasText:'Session resumed'})).toBeVisible();
  expect(recoveryRequests).toEqual([
    {automatic:true,expected_native_id:native},{automatic:true,expected_native_id:native},
  ]);
  await expect(page.getByRole('button',{name:'恢复会话',exact:true})).toBeHidden();
  await expect(page.locator(`.workspace-tab[data-session-id="${session.id}"]`)).toHaveCount(1);
  expect(terminalConnections).toEqual([]);
  await page.reload();
  await expect(page.locator(`.workspace-tab[data-session-id="${session.id}"]`)).toHaveCount(1);
  expect(recoveryRequests).toHaveLength(2);
});

test('keeps opened Codex and Claude tabs when the saved workspace is temporarily unavailable', async ({ page }) => {
  const { needsSetup } = await (await page.request.get('/api/auth/status')).json();
  const { user } = await (await page.request.post(needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  })).json();
  const projectPath = join(process.cwd(), '.test-data', 'e2e', 'interrupted-workspace');
  mkdirSync(projectPath, { recursive: true });
  const created = await page.request.post('/api/projects', {
    data: { name: '中断会话测试', path: projectPath },
  });
  expect(created.ok()).toBeTruthy();
  const { project } = await created.json();
  const key = `project:${project.id}`;
  const app = { projectTabs: [{ projectId: project.id, projectName: project.name }], activeTab: `project-${project.id}` };
  const codex = { id: 'interrupted-codex', label: '重启前 Codex' };
  const claude = { id: 'interrupted-claude', label: '重启前 Claude' };
  const closed = { id: 'interrupted-closed', label: '已关闭历史' };
  const discovered = { id: 'interrupted-discovered', label: '自动发现会话' };
  const foreign = { id: 'interrupted-other-project', label: '其他项目 agent' };
  const snapshot = { terminalInstances: [codex, claude, foreign], activeTerminalId: codex.id, hiddenSessionIds: [closed.id], explorerInstances: [] };
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.request.put('/api/user-state/app', { data: { value: app } });
  await page.request.put(`/api/user-state/${encodeURIComponent(key)}`, { data: { value: snapshot } });
  await page.addInitScript(({ userId, projectId, app, state }) => {
    localStorage.setItem(`agentmanager-app-state-v2:${userId}`, JSON.stringify(app));
    localStorage.setItem(`agentmanager-project-${userId}-${projectId}`, JSON.stringify(state));
  }, { userId: user.id, projectId: project.id, app, state: { ...snapshot, activeMode: 'terminal', terminalInstances: [...snapshot.terminalInstances, closed] } });

  let discoveredStatus = 'running';
  await page.route(url => url.pathname === '/api/sessions', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    await route.fulfill({ json: { sessions: [
      { ...codex, status: 'failed', cli_type: 'codex' },
      { ...claude, status: 'failed', cli_type: 'claude' },
      { ...closed, status: 'cancelled', cli_type: 'codex' },
      { ...discovered, status: discoveredStatus, cli_type: 'claude' },
      { ...foreign, status: 'failed', cli_type: 'codex' },
    ].map(tab => ({ ...tab, project_id: tab.id === foreign.id ? 'another-project' : project.id, task: tab.label, mode: 'session', created_by_user_id: user.id })) } });
  });
  let lifecycle: (() => void) | undefined;
  await page.routeWebSocket('**/api/stream', socket => {
    lifecycle = () => socket.send(JSON.stringify({ type: 'session.ended', session_id: discovered.id }));
  });
  let stateAvailable = false;
  let failedReads = 0;
  const writes: string[][] = [];
  await page.route('**/api/user-state**', async route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === '/api/user-state' && !stateAvailable) {
      failedReads++;
      return route.fulfill({ status: 503, json: { error: 'Service restarting' } });
    }
    if (decodeURIComponent(pathname) === `/api/user-state/${key}`) {
      writes.push(route.request().postDataJSON().value.terminalInstances.map((tab: { id: string }) => tab.id));
    }
    return route.continue();
  });

  await page.goto('/');
  const list = page.getByRole('complementary', { name: '会话列表' });
  await expect.poll(() => failedReads).toBeGreaterThanOrEqual(2);
  await expect(list.getByText(codex.label, { exact: true })).toBeVisible();
  await expect(list.getByText(claude.label, { exact: true })).toBeVisible();
  await expect.poll(() => failedReads).toBeGreaterThanOrEqual(3);
  expect(writes).toEqual([]);
  stateAvailable = true;
  await expect(list.getByText(discovered.label, { exact: true })).toBeVisible();
  await expect(list.getByText(closed.label, { exact: true })).toHaveCount(0);
  await expect(list.getByText(foreign.label, { exact: true })).toHaveCount(0);
  await expect.poll(() => writes.at(-1)).toEqual([codex.id, claude.id, discovered.id]);

  discoveredStatus = 'failed';
  await expect.poll(() => !!lifecycle).toBe(true);
  const refreshed = page.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === '/api/sessions' && url.searchParams.get('project_id') === project.id;
  });
  lifecycle!();
  await refreshed;
  await expect(list.getByText(discovered.label, { exact: true })).toBeVisible();
  await page.reload();
  for (const tab of [codex, claude, discovered]) {
    await expect(list.getByText(tab.label, { exact: true })).toBeVisible();
  }
  await expect(list.getByText(closed.label, { exact: true })).toHaveCount(0);
  expect(writes.every(ids => ids.includes(codex.id) && ids.includes(claude.id))).toBe(true);
});

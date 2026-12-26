import {test,expect} from '@playwright/test';
import {mkdirSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createRequire} from 'node:module';

test('a detached chat reconnects independently of the raw terminal and preserves its draft',async({page},testInfo)=>{
 const auth=await(await page.request.get('/api/auth/status')).json();
 expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
 const root=join(process.cwd(),'.test-data/e2e'),path=join(root,'reconnect-project');mkdirSync(path,{recursive:true});
 const {project}=await(await page.request.post('/api/projects',{data:{name:'会话重连验证',path}})).json();
 const {session}=await(await page.request.post('/api/sessions',{data:{project_id:project.id,project_path:path,mode:'terminal'}})).json();
 const native='019ff001-dead-7bee-8bee-deadbeef1237',dir=join(root,'home/.codex/sessions');mkdirSync(dir,{recursive:true});
 writeFileSync(join(dir,`rollout-${native}.jsonl`),JSON.stringify({type:'event_msg',timestamp:new Date().toISOString(),payload:{type:'task_complete',last_agent_message:'原会话历史保持不变。'}})+'\n');
 const require=createRequire(import.meta.url),Database=require('../server/node_modules/better-sqlite3'),db=new Database(join(root,'agentmanager.db'));
 try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,session.id);}finally{db.close();}
 await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
 await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});
 await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'可视化友好'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
 let disconnected=true,reconnects=0,preflights=0;const sent:Array<{input:string}>=[];
 await page.route(`**/api/sessions/${session.id}/input-check`,route=>{preflights++;return route.fulfill({json:{needs_confirmation:false,enabled:false}});});
 await page.route(`**/api/sessions/${session.id}/input`,async route=>{sent.push(route.request().postDataJSON());await route.fulfill({status:202,json:{status:'submitted'}});});
 await page.route(`**/api/sessions/${session.id}/conversation?*`,async route=>{const response=await route.fetch();const data=await response.json();await route.fulfill({response,json:disconnected?{...data,session_active:false,session_status:'detached'}:data});});
 await page.routeWebSocket('**/conversation/stream*',socket=>socket.send(JSON.stringify({type:'snapshot',messages:[],busy:false,stage:'idle'})));
 await page.route(`**/api/sessions/${session.id}/reconnect`,async route=>{reconnects++;if(reconnects===1){await route.fulfill({status:409,json:{error:'现有终端连接暂不可用，请重新连接。'}});return;}const response=await route.fetch();if(response.ok())disconnected=false;await route.fulfill({response});});
 try {
  await page.goto('/');const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
  await expect(chat.getByText('原会话历史保持不变。')).toBeVisible();await expect(chat.getByRole('alert')).toContainText('请重新连接');
  const input=chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'});await input.fill('继续处理，不丢草稿');
  await expect(chat.getByRole('button',{name:'发送消息'})).toBeDisabled();expect(reconnects).toBe(1);
  await expect.poll(async()=>{const response=await page.request.get(`/api/sessions/${session.id}/conversation`);return (await response.json()).session_active;}).toBe(true);
  await chat.getByRole('button',{name:'重新连接',exact:true}).click();
  await expect(chat.getByRole('button',{name:'发送消息'})).toBeEnabled();await expect(input).toHaveText('继续处理，不丢草稿');expect(reconnects).toBe(2);
  await expect(page.getByRole('button',{name:'对话',exact:true})).toHaveAttribute('aria-pressed','true');
  await page.screenshot({path:testInfo.outputPath('chat-reconnected.png')});
  await chat.getByRole('button',{name:'发送消息'}).click();await expect(input).toHaveText('');expect(sent).toHaveLength(1);expect(preflights).toBe(0);expect(sent[0].input).toBe('继续处理，不丢草稿');
 }finally{
  await page.unrouteAll({behavior:'wait'});
  await page.request.delete(`/api/sessions/${session.id}`).catch(()=>{});
 }
});

test('a sidebar question is actionable before conversation history catches up', async ({page}) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  const signIn = await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: {username: 'e2e-admin', password: 'test-password'},
  });
  expect(signIn.ok()).toBeTruthy();
  const {user} = await signIn.json();
  const path = join(process.cwd(), '.test-data/e2e/pending-question-project');
  mkdirSync(path, {recursive: true});
  const {project} = await (await page.request.post('/api/projects', {data: {name: '待答事项', path}})).json();
  const {session} = await (await page.request.post('/api/sessions', {
    data: {project_id: project.id, project_path: path, mode: 'terminal'},
  })).json();
  const native = '019ff001-dead-7bee-8bee-deadbeef1242';
  const require = createRequire(import.meta.url);
  const Database = require('../server/node_modules/better-sqlite3');
  const db = new Database(join(process.cwd(), '.test-data/e2e/agentmanager.db'));
  try {
    db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex', native, session.id);
  } finally { db.close(); }
  await page.request.put('/api/settings', {data: {settings: {statusline_prompted: 'true'}}});
  await page.request.put('/api/user-state/app', {data: {value: {
    projectTabs: [{projectId: project.id, projectName: project.name}], activeTab: `project-${project.id}`,
  }}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`, {data: {value: {
    terminalInstances: [{id: session.id, label: '开发'}], activeTerminalId: session.id,
  }}});

  const earlier = {
    source: 'codex_stream', session_id: native, state: 'idle', last_activity_at: null,
    observed_at: '2026-11-03T00:00:00Z', pending_question_count: 0, pending_questions: [],
  };
  const question = {id: JSON.stringify(['request_user_input_async', 'old-question', 0]), title: '故障发生在哪台机器？', options: null};
  const pendingRuntime = {...earlier, observed_at: new Date().toISOString(), pending_question_count: 1,
    pending_questions: [{id: 'old-question', timestamp: '2026-11-02T00:00:00Z', questions: [question]}]};
  let restored = false;
  let publish: ((runtime: unknown) => void) | undefined;
  let releaseHistory!: () => void;
  const initialHistory = new Promise<void>(resolve => { releaseHistory = resolve; });
  await page.routeWebSocket('**/api/stream', socket => {
    publish = runtime => socket.send(JSON.stringify({
      type: 'session.runtime', session_id: session.id, data: JSON.stringify({runtime}),
    }));
  });
  await page.routeWebSocket(`**/api/sessions/${session.id}/conversation/stream?*`, socket =>
    socket.send(JSON.stringify({type: 'snapshot', messages: [], busy: false, stage: 'idle'})));
  await page.route(`**/api/sessions/${session.id}/conversation?*`, async route => {
    const response = await route.fetch();
    await initialHistory;
    const messages = restored ? [
      {id: '1'.repeat(32), role: 'user', text: '先处理另一件事', timestamp: '2026-11-04T00:00:00Z', sequence: 3},
      {id: '2'.repeat(32), role: 'assistant', phase: 'final', text: '另一件事已处理。', timestamp: '2026-11-04T00:00:01Z', sequence: 4},
    ] : [];
    await route.fulfill({response, json: {...await response.json(),
      runtime: restored ? {...pendingRuntime, observed_at: new Date().toISOString()} : earlier, messages, has_more: true}});
  });

  try {
    await page.goto('/');
    const row = page.locator(`[data-session-id="${session.id}"]`).filter({hasText: '开发'});
    const chat = page.getByRole('region', {name: '会话对话'}).filter({visible: true});
    await expect(chat.getByText('Loading conversation…')).toBeVisible();
    await expect(row.getByRole('img', {name: 'Codex 原生状态未知'})).toBeVisible();
    await expect.poll(() => !!publish).toBe(true);
    publish!({...pendingRuntime, observed_at: new Date().toISOString()});
    await expect(row.getByRole('img', {name: '有 1 个问题待回答 · 本轮已结束'})).toBeVisible();
    releaseHistory();
    await expect(page.getByRole('dialog', {name: 'codex 向你提问'})).toContainText(question.title);
    await expect(page.getByRole('dialog', {name: /向你提问/}).getByRole('button', {name: '全部忽略'})).toBeVisible();
    await page.setViewportSize({width: 390, height: 844});
    await expect(page.getByRole('dialog', {name: /向你提问/}).getByRole('button', {name: '提交回答'})).toBeVisible();

    await page.evaluate(({key, question}) => sessionStorage.setItem(key, JSON.stringify([{
      id: 'unconfirmed-answer', client_id: 'unconfirmed-answer', role: 'user', text: '此前尝试的回答',
      timestamp: '2026-11-03T00:00:00Z', optimistic: {afterSequence: 1, uncertain: true},
      question_replies: [{question_id: question.id, question: question.title, answer: '此前尝试的回答'}],
    }])), {key: `agentmanager-waiting-inputs:${JSON.stringify([user.id, session.id, native])}`, question});
    restored = true;
    await page.reload();
    await expect(chat.getByText('另一件事已处理。', {exact: true})).toBeVisible();
    await expect(page.getByRole('dialog', {name: 'codex 向你提问'})).toContainText(question.title);
    await expect(page.getByRole('dialog', {name: /向你提问/}).getByRole('button', {name: '提交回答'})).toBeVisible();
  } finally {
    releaseHistory();
    await page.unrouteAll({behavior: 'wait'});
    await page.request.delete(`/api/sessions/${session.id}`).catch(() => {});
  }
});

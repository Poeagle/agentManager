import {backFromChat} from './phone-touch';
import {test,expect} from '@playwright/test';
import {createServer} from 'node:http';
import {appendFileSync,mkdirSync,writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
const require=createRequire(import.meta.url),{WebSocketServer}=require('../server/node_modules/ws'),Database=require('../server/node_modules/better-sqlite3');

test('keeps right-side reminders actionable across closed projects without a bell',async({page,browser},testInfo)=>{
  const root=join(process.cwd(),'.test-data/e2e'),native='019ff001-3535-7353-8353-353535353535';
  const logDir=join(root,'home/.codex/sessions');mkdirSync(logDir,{recursive:true});const log=join(logDir,`rollout-notification-${native}.jsonl`);
  const record=(type:string,payload:unknown)=>JSON.stringify({type,timestamp:new Date().toISOString(),payload})+'\n';
  writeFileSync(log,record('session_meta',{id:native})+record('event_msg',{type:'task_started',turn_id:'work'})+record('event_msg',{type:'user_message',message:'检查兼容性'}));
  const server=createServer(),wss=new WebSocketServer({server}),inputs:Array<{text:string;clientId:string}>=[];
  let active=true;
  const send=(method:string,params:unknown)=>{for(const client of wss.clients)client.send(JSON.stringify({method,params}));};
  wss.on('connection',(socket:any)=>socket.on('message',(bytes:Buffer)=>{
    const frame=JSON.parse(bytes.toString());if(!frame.id||!frame.method)return;
    let result:any=frame.method==='thread/read'?{thread:{id:native,status:{type:active?'active':'idle'}}}:frame.method==='thread/resume'?{thread:{id:native,status:{type:active?'active':'idle'}}}:frame.method==='thread/turns/list'?{data:[]}:{};
    if(frame.method==='turn/start'){
      const text=frame.params.input.find((part:any)=>part.type==='text').text;
      inputs.push({text,clientId:frame.params.clientUserMessageId});
      const turnId=`reply-turn-${inputs.length}`,itemId=`answer-user-${inputs.length}`;
      active=true;send('turn/started',{threadId:native,turn:{id:turnId,status:'inProgress'}});
      appendFileSync(log,record('response_item',{type:'message',id:itemId,role:'user',internal_chat_message_metadata_passthrough:{turn_id:turnId},content:[{type:'input_text',text}]}));
      send('item/completed',{threadId:native,turnId,item:{type:'userMessage',id:itemId,clientId:frame.params.clientUserMessageId,content:[{type:'text',text}]}});
      result={turn:{id:turnId}};
    }
    socket.send(JSON.stringify({id:frame.id,result}));
  }));
  await new Promise<void>(resolve=>server.listen(join(root,'codex.sock'),resolve));
  let projectId:string|undefined,fixtureUserId:string|undefined;
  try {
    const status=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
    const username=`notice-e2e-${Date.now()}`;
    const created=await page.request.post('/api/users',{data:{username,password:'test-password',display_name:'通知体验',role:'admin'}});
    expect(created.status()).toBe(200);fixtureUserId=(await created.json()).user.id;
    expect((await page.request.post('/api/auth/login',{data:{username,password:'test-password'}})).ok()).toBeTruthy();
    const auth=await(await page.request.get('/api/auth/status')).json(),userId=auth.user.id;
    const path=join(root,'notifications-project');mkdirSync(path,{recursive:true});
    const {project}=await(await page.request.post('/api/projects',{data:{name:'通知验证项目',path}})).json();projectId=project.id;
    const db=new Database(join(root,'agentmanager.db'));
    try{
      db.prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id) VALUES('notification-work',?,'兼容性修复','running','session','codex',?,?)").run(project.id,native,userId);
      db.prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('notification-quiet',?,'安静的 agent','running','terminal','claude',?)").run(project.id,userId);
    }finally{db.close();}
    // Direct fixture inserts skip lifecycle events. Refresh permissions so the observer discovers both sessions.
    await expect(await page.request.put(`/api/rbac/users/${userId}/roles`,{data:{role_ids:['admin']}})).toBeOK();
    await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
    await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[],activeTab:'home'}}});
    await page.goto('/');
    await expect(page.getByRole('button',{name:'Projects',exact:true})).toBeVisible();
    await expect(page.getByRole('button',{name:/^消息通知/})).toHaveCount(0);
    await expect.poll(()=>wss.clients.size).toBeGreaterThan(0);
    expect((await(await page.request.get('/api/notifications')).json()).notifications).toHaveLength(0);
    // The stream reports both as final, but durable history identifies the first as a step.
    send('item/completed',{threadId:native,turnId:'work',item:{type:'agentMessage',id:'draft',phase:'final_answer',text:'第一版检查结果'}});
    appendFileSync(log,record('response_item',{type:'message',id:'draft',role:'assistant',phase:'final_answer',internal_chat_message_metadata_passthrough:{turn_id:'work'},content:[{type:'output_text',text:'第一版检查结果'}]})+
      record('response_item',{type:'message',role:'developer',content:[{type:'input_text',text:'<octoally_knowledge_update>updated</octoally_knowledge_update>'}]})+
      record('response_item',{type:'message',id:'work-result',role:'assistant',phase:'final_answer',internal_chat_message_metadata_passthrough:{turn_id:'work'},content:[{type:'output_text',text:'兼容性检查完成，现有接口保持兼容。'}]})+record('event_msg',{type:'task_complete',turn_id:'work'}));
    send('item/completed',{threadId:native,turnId:'work',item:{type:'agentMessage',id:'work-result',phase:'final_answer',text:'兼容性检查完成，现有接口保持兼容。'}});
    active=false;send('turn/completed',{threadId:native,turn:{id:'work',status:'completed',completedAt:Date.now()/1000}});
    const notices=async()=>await(await page.request.get('/api/notifications')).json();
    await expect.poll(notices).toMatchObject({unread:1,unread_by_project:{[project.id]:1},unread_by_session:{'notification-work':1},
      notifications:[{kind:'result',body:'兼容性检查完成，现有接口保持兼容。'}]});
    const toast=page.getByRole('complementary',{name:'新消息通知'});
    await expect(toast).toHaveCount(0);
    expect(inputs).toHaveLength(0);
    // The phone lists only projects opened in the workspace.

    const phone=await browser.newContext({storageState:{cookies:await page.context().cookies(),origins:[]},
      baseURL:testInfo.project.use.baseURL,hasTouch:true,isMobile:true,viewport:{width:390,height:844}});
    try {
      const mobile=await phone.newPage();
      // Keep the desktop's intentionally closed project independent of the
      // phone's open tabs, even if a desktop autosave lands during navigation.
      await mobile.route('**/api/user-state', async route=>{
        const response=await route.fetch();
        const data=await response.json();
        data.state.app={projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:'home'};
        await route.fulfill({response,json:data});
      });
      await mobile.goto('/');
      const badge=mobile.getByRole('navigation',{name:'手机主导航'}).getByRole('button',{name:'Agent',exact:true});
      await expect(badge).toHaveText('Agent');
      const result='兼容性检查完成，现有接口保持兼容。';
      const projectRow=mobile.getByRole('list',{name:'我的项目'}).getByRole('button',{name:project.name,exact:true});
      await expect(projectRow.locator('b')).toHaveCount(0);
      await expect(projectRow).toBeVisible({timeout:5000});
      await projectRow.tap();
      const item=mobile.getByRole('list',{name:project.name+'的 agent'}).getByRole('button').first();
      await expect(item).toContainText(result);
      await expect(item.locator('.phone-avatar b')).toHaveText('1');
      await mobile.screenshot({path:testInfo.outputPath('badge.png')});
      const unreadResult=await notices();
      expect(unreadResult.unread).toBe(1);
      await mobile.getByRole('list',{name:project.name+'的 agent'}).getByRole('button').last().tap();
      const alerts=mobile.getByRole('button',{name:/消息通知，1 个 agent 未读/});
      await alerts.tap();
      const list=mobile.getByRole('dialog',{name:'消息通知'});
      await expect(list).toContainText(result);
      await expect(list).toContainText('已完成');
      expect((await notices()).unread).toBe(1);
      await list.getByRole('button',{name:'关闭消息通知'}).tap();
      await backFromChat(mobile);
      await mobile.getByRole('button',{name:'定位未读消息 · 兼容性修复'}).tap();
      const target=mobile.locator('[data-notification-focus]').filter({hasText:result});
      await expect(target.first()).toBeInViewport({timeout:7000});
      await expect.poll(notices).toMatchObject({unread:0});
      await backFromChat(mobile);
      await expect(badge).toBeVisible();
      await expect(item.locator('b')).toHaveCount(0);
      await expect(badge).toHaveText('Agent');
      // The same unread target can be a system notice with no message to focus.
      const noticesDb=new Database(join(root,'agentmanager.db'));
      try {
        noticesDb.prepare("INSERT INTO notifications(user_id,session_id,native_id,source_id,kind,state,title,body,created_at,updated_at) VALUES(?,'notification-work',?,'compaction:phone','error','info','压缩后未完成会话切换','请核对会话状态。',datetime('now'),datetime('now'))")
          .run(userId,native);
      } finally { noticesDb.close(); }
      await mobile.reload();
      await projectRow.tap();
      await expect(item.locator('.phone-avatar b')).toHaveText('1');
      await mobile.getByRole('button',{name:'定位未读消息 · 兼容性修复'}).tap();
      await expect(mobile.getByRole('alert')).toHaveText('压缩后未完成会话切换 · 请核对会话状态。');
      await expect.poll(notices).toMatchObject({unread:0});
      await mobile.getByRole('button',{name:'关闭系统通知'}).tap();
      await expect(mobile.getByText('请核对会话状态。',{exact:false})).toHaveCount(0);
      await backFromChat(mobile);
      await expect(item.locator('.phone-avatar b')).toHaveCount(0);
      // A cached notification can outlive the referenced history message.
      unreadResult.notifications[0].message_id='missing-result';
      await mobile.route('**/api/notifications',route=>route.fulfill({json:unreadResult}));
      await mobile.reload();
      await projectRow.tap();
      await mobile.getByRole('button',{name:'定位未读消息 · 兼容性修复'}).tap();
      const warning=mobile.getByText(/通知对应的消息/);
      await expect(warning).toBeInViewport();
      const close=mobile.getByRole('button',{name:'关闭提示',exact:true});
      await expect(close).toBeInViewport();
      await close.tap();
      await expect(warning).toHaveCount(0);
      expect(inputs).toHaveLength(0);
    } finally { await phone.close(); await page.bringToFront(); }
    // Keep the old toast on screen until the click, as on a delayed connection.
    for(const socket of wss.clients)socket.send(JSON.stringify({id:91,method:'item/commandExecution/requestApproval',
      params:{threadId:native,turnId:'old-turn',command:'echo fixture',cwd:path}}));
    const approval=toast.locator('button[data-kind="approval"]');
    await expect(approval).toBeVisible();
    const stale=await notices();
    expect(stale).toMatchObject({pending:1,unread:1,notifications:[{kind:'approval'}]});
    const freeze='**/api/notifications';
    await page.route(freeze,route=>route.fulfill({json:stale}));
    send('serverRequest/resolved',{threadId:native,requestId:91});
    await expect.poll(notices).toMatchObject({pending:0,unread:0,notifications:[]});
    await page.unroute(freeze);
    await approval.click();
    const conversation=page.locator('.session-chat[data-session-id="notification-work"]').filter({visible:true});
    await expect(conversation).toBeVisible();
    await expect(approval).toHaveCount(0);
    await expect(page.locator('.notification-tab-count')).toHaveCount(0);
    await expect(conversation.getByText(/通知对应的消息/)).toHaveCount(0);
    expect(inputs).toHaveLength(0);
    await page.getByRole('button',{name:'项目列表',exact:true}).click();
    await expect(conversation).not.toBeVisible();
    const questionId=JSON.stringify(['request_user_input_async','notify-question',0]);
    const question={type:'AgentMessage',id:'notify-question',delivery:'async',questions:[{title:'需要继续兼容旧版接口吗？',options:['兼容旧版','只支持新版']}],content:[{type:'Text',text:'需要继续兼容旧版接口吗？'}]};
    appendFileSync(log,record('event_msg',{type:'task_started',turn_id:'question-turn'})+record('event_msg',{type:'item_completed',thread_id:native,turn_id:'question-turn',item:question}));
    await expect.poll(async()=>{const data=await(await page.request.get('/api/notifications')).json();return data.pending;}).toBe(1);
    await expect(toast.locator('[data-kind="question"] .notification-toast-dot')).toHaveCSS('background-color','rgb(217, 119, 6)');
    // The fixture has a native stream but no PTY. Simulate its ready flag only while answering.
    const history='**/api/sessions/notification-work/conversation?*';
    await page.route(history,async route=>{
      const response=await route.fetch();
      await route.fulfill({response,json:{...await response.json(),session_active:true}});
    });
    await toast.getByRole('button',{name:'通知验证项目｜兼容性修复'}).click();
    const original=page.locator('.session-chat[data-session-id="notification-work"]').filter({visible:true});
    await expect(original).toBeVisible();
    const card=page.getByRole('dialog',{name:'Codex 向你提问'});
    await expect(card).toContainText('需要继续兼容旧版接口吗？');
    await expect.poll(notices).toMatchObject({unread:0,notifications:[]});
    await expect(page.locator('.notification-tab-count')).toHaveCount(0);
    await page.screenshot({path:testInfo.outputPath('notification-question-desktop.png')});
    await page.setViewportSize({width:390,height:844});
    await expect(card).toBeVisible();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
    await card.getByRole('radio',{name:/兼容旧版/}).check();
    await card.getByRole('button',{name:'提交回答'}).click();
    await expect.poll(()=>inputs.length).toBe(1);
    const reply=JSON.parse(inputs[0].text.replace('<send_user_message_question_reply>','').replace('</send_user_message_question_reply>',''));
    expect(reply).toEqual([{questionItemId:questionId,question:'需要继续兼容旧版接口吗？',answer:'兼容旧版'}]);
    await expect.poll(async()=>{const data=await(await page.request.get('/api/notifications')).json();return data.pending;}).toBe(0);
    await page.unrouteAll({behavior:'wait'});
    expect((await(await page.request.get('/api/sessions')).json()).sessions).toHaveLength(2);
    await page.setViewportSize({width:1280,height:860});
    await page.getByRole('button',{name:'项目列表',exact:true}).click();
    await expect(original).not.toBeVisible();
    await page.setViewportSize({width:320,height:780});

    send('turn/started',{threadId:native,turn:{id:'toast-failure',status:'inProgress'}});
    send('error',{threadId:native,turnId:'toast-failure',error:{message:'验证右侧报错提醒。'},willRetry:false});
    const errorToast=toast.locator('button[data-kind="error"]');
    await expect(errorToast.locator('.notification-toast-dot')).toHaveCSS('background-color','rgb(220, 38, 38)');
    const toastLabel=errorToast.getByText('通知验证项目｜兼容性修复');
    await expect(toastLabel).toHaveCSS('white-space','nowrap');
    await expect(toastLabel).toHaveCSS('text-overflow','ellipsis');
    const toastBox=await toast.boundingBox();
    expect(toastBox!.height).toBeLessThan(40);
    expect(toastBox!.x+toastBox!.width).toBeLessThanOrEqual(320);
    await errorToast.click();
    await expect(original).toBeVisible();
    const failure = original.locator('[data-notification-focus] .session-chat-error-original');
    await expect(failure).toHaveText('验证右侧报错提醒。');
    await expect(failure).toBeInViewport();
    await expect(errorToast).toHaveCount(0);
    await page.setViewportSize({width:1280,height:860});
    await expect(failure).toBeInViewport();
    expect((await(await page.request.get('/api/sessions')).json()).sessions).toHaveLength(2);
  }finally{
    try {
      if(projectId||fixtureUserId){const db=new Database(join(root,'agentmanager.db'));try{
        db.pragma('foreign_keys=ON');
        db.prepare('DELETE FROM notifications WHERE session_id IN (?,?)').run('notification-work','notification-quiet');
        db.prepare('DELETE FROM sessions WHERE id IN (?,?)').run('notification-work','notification-quiet');
        if(projectId)db.prepare('DELETE FROM projects WHERE id=?').run(projectId);
        if(fixtureUserId){db.prepare('DELETE FROM auth_sessions WHERE user_id=?').run(fixtureUserId);db.prepare('DELETE FROM users WHERE id=?').run(fixtureUserId);}
      }finally{db.close();}}
    }finally{
      for(const client of wss.clients)client.terminate();await new Promise<void>(resolve=>wss.close(()=>resolve()));await new Promise<void>(resolve=>server.close(()=>resolve()));
    }
  }
});

test('excludes child results from right-side reminders and unread counts', async ({ page }) => {
  const status = await (await page.request.get('/api/auth/status')).json();
  const login = await page.request.post(status.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(login.ok()).toBeTruthy();
  const { user } = await login.json();
  const directory = join(process.cwd(), '.test-data/e2e');
  const path = join(directory, 'notification-lineage');
  mkdirSync(path, { recursive: true });
  const { project } = await (await page.request.post('/api/projects', {
    data: { name: '子 agent 通知验证', path },
  })).json();
  await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });
  await page.request.put('/api/user-state/app', { data: { value: { projectTabs: [], activeTab: 'home' } } });

  const db = new Database(join(directory, 'agentmanager.db'));
  try {
    const addSession = db.prepare(`INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id,parent_session_id)
      VALUES(?,?,?,'completed','session',?,?,?,?)`);
    const addNotification = db.prepare(`INSERT INTO notifications(user_id,session_id,native_id,source_id,kind,state,title,body,created_at,updated_at)
      VALUES(?,?,?,'fixture-final','result','info','完成','验证',datetime('now'),datetime('now'))`);
    for (const [id, name, agent, native, parent] of [
      ['notice-root', '通知主标签', 'codex', '019ff001-9181-7181-8181-111111111111', null],
      ['notice-child', '通知子 agent', 'claude', '019ff001-9181-7181-8181-222222222222', 'notice-root'],
    ] as const) {
      addSession.run(id, project.id, name, agent, native, user.id, parent);
      addNotification.run(user.id, id, native);
    }
  } finally {
    db.close();
  }

  await page.goto('/');
  const toast = page.getByRole('complementary', { name: '新消息通知' });
  await expect(toast).toHaveCount(0);

  await expect(page.getByRole('button',{name:'Projects',exact:true})).toBeVisible();
  const summary = await (await page.request.get('/api/notifications', { params: { project_id: project.id } })).json();
  expect(summary.unread).toBe(1);
  expect(summary.notifications.map((row: {session_id:string}) => row.session_id)).toEqual(['notice-root']);
  await expect(page.getByRole('button',{name:/^消息通知/})).toHaveCount(0);
});

test('clears a compaction warning without a message only after the matching agent is visible',async({page})=>{
  const status=await (await page.request.get('/api/auth/status')).json();
  const login=await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{
    data:{username:'e2e-admin',password:'test-password'},
  });
  expect(login.ok()).toBeTruthy();
  const {user}=await login.json();
  const root=join(process.cwd(),'.test-data/e2e');
  const path=join(root,'compaction-notice');
  mkdirSync(path,{recursive:true});
  const {project}=await (await page.request.post('/api/projects',{data:{name:'压缩提醒验证',path}})).json();
  const agents=[{id:'notice-bug',label:'BUG'},{id:'notice-ui',label:'UI'}];
  const db=new Database(join(root,'agentmanager.db'));
  try {
    const native='019ff001-9181-7181-8181-444444444444';
    for(const {id,label} of agents){
      db.prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,native_session_id,created_by_user_id) VALUES(?,?,?,'completed','session','codex',?,?)")
        .run(id,project.id,label,id==='notice-ui'?native:null,user.id);
    }
    const insert=db.prepare("INSERT INTO notifications(user_id,session_id,native_id,source_id,kind,state,title,body,created_at,updated_at) VALUES(?,'notice-ui',?,?,'error','info',?,?,datetime('now'),datetime('now'))");
    insert.run(user.id,native,'compaction:fixture','压缩后未完成会话切换','请核对当前任务和会话状态。');
    await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true'}}});
    await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:'project-'+project.id}}});
    await page.request.put('/api/user-state/'+encodeURIComponent('project:'+project.id),{data:{value:{
      activeMode:'terminal',terminalInstances:agents,activeTerminalId:agents[0].id,hiddenSessionIds:[],
    }}});
    const unread=async()=> (await (await page.request.get('/api/notifications')).json()).unread_by_session['notice-ui']??0;
    await page.goto('/');
    const tab=page.getByRole('navigation',{name:'agent 列表'}).locator('[data-session-id="notice-ui"]');
    await expect(tab.locator('.notification-tab-count')).toHaveText('1');
    expect(await unread()).toBe(1);
    await tab.click();
    const warning=page.getByRole('alert').filter({hasText:'压缩后未完成会话切换'});
    await expect(warning).toBeInViewport({timeout:5000});
    await expect(warning).toContainText('请核对当前任务和会话状态。');
    await expect.poll(unread).toBe(0);
    await expect(tab.locator('.notification-tab-count')).toHaveCount(0);
    await expect(page.locator('.workspace-project-row').filter({hasText:project.name}).locator('.notification-tab-count')).toHaveCount(0);
    await page.reload();
    await expect(tab).toBeVisible();
    await expect(warning).toHaveCount(0);
    expect(await unread()).toBe(0);
  } finally {
    db.pragma('foreign_keys=ON');
    db.prepare("DELETE FROM notifications WHERE session_id='notice-ui'").run();
    db.prepare('DELETE FROM sessions WHERE project_id=?').run(project.id);
    db.prepare('DELETE FROM projects WHERE id=?').run(project.id);
    db.close();
  }
});

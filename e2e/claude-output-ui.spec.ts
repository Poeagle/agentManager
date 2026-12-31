import {expect,test,type Locator} from '@playwright/test';

async function expectCentered(dialog: Locator) {
  await expect(dialog).toBeVisible();
  const rect = await dialog.boundingBox();
  const viewport = dialog.page().viewportSize()!;
  expect(Math.abs(rect!.x + rect!.width / 2 - viewport.width / 2)).toBeLessThan(1);
  expect(Math.abs(rect!.y + rect!.height / 2 - viewport.height / 2)).toBeLessThan(1);
  expect(rect!.x).toBeGreaterThan(0);
  expect(rect!.y).toBeGreaterThan(0);
}

for(const agent of ['claude','codex'] as const)test(`renders ${agent} streaming thinking and tool output in the transcript`,async({page},testInfo)=>{
  const agentLabel=agent==='claude'?'Claude':'codex';
  const sessionId=`${agent}-output-ui`;
  const status=await(await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{
    data:{username:'e2e-admin',password:'test-password'},
  })).ok()).toBeTruthy();
  const projectPath=`${process.cwd()}/.test-data/e2e/${sessionId}`;
  const {mkdirSync}=await import('node:fs');
  mkdirSync(projectPath,{recursive:true});
  const {project}=await(await page.request.post('/api/projects',{
    data:{name:`${agentLabel} output UI`,path:projectPath},
  })).json();
  const session={
    id:sessionId,project_id:project.id,task:'',status:'running',mode:'session',
    agent:{id:agent,label:agent==='claude'?'Claude':'Codex',sessionHost:'managed',
      capabilities:{runtime:true,stream:true,input:true,history:true,controls:true,model:true,usage:true,statistics:true},
      presentation:{icon:agent,color:'#60a5fa'}},
    cli_type:agent,agent_id:agent,native_session_id:'019ff001-7777-7777-8777-777777777777',
    agent_environment_id:agent==='claude'?'claude-provider:anthropic':'native',pid:null,created_at:new Date().toISOString(),
  };
  let socket:import('@playwright/test').WebSocketRoute|null=null,push:any;
  let runtime!: (state:string,tick:number)=>void;
  await page.routeWebSocket('**/api/stream',route=>{
    runtime=(state,tick)=>route.send(JSON.stringify({type:'session.runtime',session_id:sessionId,
      data:JSON.stringify({runtime:{session_id:session.native_session_id,source:agent,state,
        observed_at:new Date(Date.parse(session.created_at)+tick*1000).toISOString(),last_activity_at:session.created_at}})}));
  });
  await page.routeWebSocket('**/conversation/stream*',route=>{
    socket=route;
    push=value=>route.send(JSON.stringify(value));
    push({type:'snapshot',messages:[],busy:true,turn_id:'turn',started_at:new Date().toISOString(),stage:'answering',activities:[]});
  });
  await page.route('**/api/sessions**',route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/api/sessions'&&route.request().method()==='GET')return route.fulfill({json:{sessions:[session]}});
    if(url.pathname===`/api/sessions/${session.id}`&&route.request().method()==='GET')return route.fulfill({json:{session}});
    return route.continue();
  });
  const catalog={id:'catalog',role:'user',timestamp:session.created_at,
    text:'<octoally_platform_skills>\n## Available platform skills\n- agent-docs\n- project-design\n</octoally_platform_skills>'};
  await page.route(`**/api/sessions/${sessionId}/conversation**`,route=>route.fulfill({json:{
    startup_context:[
      ...(agent==='claude'?[{...catalog,id:'base',startup_kind:'system',text:'Native startup instructions.'}]:[]),
      {...catalog,text:catalog.text+'\n\n<octoally_tab_identity>\n沉淀。稳定事实写短记忆。\n</octoally_tab_identity>'}],
    ...(agent==='claude'?{managed_knowledge_context:catalog}:{}),
    messages:[
      {id:'u',role:'user',text:'Inspect the project',timestamp:new Date().toISOString()},
      {id:'a',role:'assistant',text:'Inspection complete.',timestamp:new Date().toISOString(),
       turn_id:'turn',phase:'final',content_blocks:[
        {type:'thinking',index:0,text:'I should read the README before changing anything.\n\n  \nThen verify the project.'},
        {type:'tool_use',index:1,id:'tool-1',name:'Read',input:{file_path:'README.md'},status:'completed',result:'# Project'},
        {type:'text',index:2,text:'Inspection complete.'},
       ]},
    ],
    statistics:[],has_more:false,reset:false,available:true,generation:'g',
    native_id:session.native_session_id,session_active:true,session_status:'running',
    runtime:{state:'idle'},interaction:null,
  }}));
  await page.route(`**/api/sessions/${sessionId}/controls**`,route=>route.fulfill({json:{
    supports_fresh_model:true,model:'claude-fable-5',effort:'',provider:'anthropic',cwd:projectPath,
    state:'idle',permission:'bypassPermissions',usage:{total:{total_tokens:150,input_tokens:120,cached_input_tokens:80,output_tokens:30},last:{total_tokens:150,input_tokens:120,cached_input_tokens:80,output_tokens:30},window:200000},limits:[],
    models:[{model:'claude-fable-5',name:'claude-fable-5',description:'Anthropic · Provider 模型',context_window:200000,max_output_tokens:64000,input_modalities:['text','image'],efforts:[{value:'',description:'由原生客户端决定'}],defaultEffort:''}],loaded:true,
    native_id:session.native_session_id,checked_at:new Date().toISOString(),can_edit:true,
  }}));
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.request.put('/api/user-state/app',{data:{value:{
    projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`,
  }}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{
    terminalInstances:[{id:session.id,label:`${agentLabel} output`}],activeTerminalId:session.id,
    explorerInstances:[],hiddenSessionIds:[],
  }}});
  await page.setViewportSize({width:1100,height:900});
  await page.goto('/');
  await expect(page.getByText('Event stream connected')).toBeVisible();
  expect(socket).not.toBeNull();
  const row=page.getByRole('navigation',{name:'agent 列表'}).locator(`[data-session-id="${sessionId}"]`);
  runtime('running',1);
  await expect(row.getByRole('img',{name:/运行中 · 原生执行记录/})).toBeVisible();
  const stamp=new Date().toISOString();
  if (agent === 'claude') {
    push({type:'snapshot',messages:[{id:'u',role:'user',text:'Inspect the project',timestamp:stamp}],
      activities:[],busy:true,turn_id:'turn',started_at:stamp,stage:'answering',progress_label:'正在生成工具参数'});
    await expect(page.getByText('正在生成工具参数')).toBeVisible();
  }
  push({type:'snapshot',messages:[
    {id:'u',role:'user',text:'Inspect the project',timestamp:stamp},
    {id:'live-thinking',role:'assistant',turn_id:'turn',phase:'commentary',text:'',timestamp:stamp,content_blocks:[
      {type:'thinking',index:0,text:'I am checking the current files.'},
    ]},
    {id:'live-tool',role:'assistant',turn_id:'turn',phase:'commentary',text:'',timestamp:stamp,content_blocks:[
      {type:'tool_use',index:0,id:'tool-live',name:'Read',input:{file_path:'README.md'},status:'running',result:''},
    ]},
  ],activities:[],busy:true,turn_id:'turn',started_at:stamp,stage:'tools'});
  const live=page.getByLabel(`${agentLabel} 进展`).last();
  await expect(live.getByLabel(`${agentLabel} 的思考过程`)).toBeVisible();
  await expect(live.locator('.session-chat-thinking-preview')).toHaveText('I am checking the current files.');
  await expect(live.getByText('Read',{exact:true})).toBeVisible();
  await expect(page.getByText('正在生成工具参数')).toHaveCount(0);
  await expect(live.locator('.session-chat-progress-entry').filter({hasText:'Read'}).locator('.session-chat-progress-marker svg'))
    .toHaveCSS('color', 'rgb(166, 56, 29)');
  push({type:'snapshot',messages:[
    {id:'u',role:'user',text:'Inspect the project',timestamp:new Date(Date.now()-5000).toISOString()},
    {id:'a',role:'assistant',text:'Inspection complete.',timestamp:new Date().toISOString(),
     turn_id:'turn',phase:'final',usage:{input_tokens:120,cached_input_tokens:80,output_tokens:30,total_tokens:150},content_blocks:[
      {type:'thinking',index:0,text:'I should read the README before changing anything.\n\n  \nThen verify the project.'},
      {type:'tool_use',index:1,id:'tool-1',name:'Read',input:{file_path:'README.md'},status:'completed',result:'# Project'},
      {type:'text',index:2,text:'Inspection complete.'},
     ]},
  ],busy:false,turn_id:'turn',completed_at:new Date().toISOString(),stage:'idle'});
  await expect(page.getByText('Ready for your next message')).toBeVisible();
  runtime('idle',3);
  runtime('running',2);
  await expect(row.getByRole('img',{name:/本轮已结束 · 等待输入/})).toBeVisible();
  const contextPanel=page.locator('.session-chat-context-panel').filter({visible:true}).first();
  await contextPanel.locator('summary').click();
  if (agent==='claude') {
    await contextPanel.getByRole('button',{name:/^agent 自带/}).click();
    const native=page.getByRole('dialog',{name:'系统提示词 · agent 自带'});
    await expect(native).toContainText('Native startup instructions.');
    await expect(native).not.toContainText('agent-docs');
    await page.keyboard.press('Escape');
  }
  await contextPanel.getByRole('button',{name:/^平台/}).click();
  const skills=page.getByRole('dialog',{name:'系统提示词 · 平台'});
  await expect(skills).toContainText('agent-docs');
  await expect(skills).toContainText('project-design');
  await expect(skills).toContainText('沉淀。稳定事实写短记忆。');
  await skills.getByRole('button',{name:'本组原文'}).click();
  await expect(skills.locator('pre')).toContainText('<octoally_tab_identity>');
  await page.keyboard.press('Escape');
  await contextPanel.locator('summary').click();
  await expect(page.getByRole('button',{name:'停止当前执行'})).toHaveCount(0);
  await expect(page.getByText(/esc to interrupt/)).toHaveCount(0);
  const final=page.locator('.session-chat-message.assistant[data-phase="final"]');
  await expect(final.getByLabel(`${agentLabel} 的思考过程`)).toBeAttached();
  await expect(page.getByLabel(`${agentLabel} 正在思考`)).toHaveCount(0);
  await expect(page.locator('.session-chat-tool button').last()).toContainText('Read');
  await expect(page.getByRole('img',{name:'Final answer'})).toBeVisible();
  await expect(page.locator('.session-chat-tool-compact')).toHaveCount(0);
  await expect(page.locator('.session-chat-message[data-phase="final"] .session-chat-tool button').last()).toContainText('Read完成');
  await expect(page.getByText('Inspection complete.',{exact:true}).last()).toBeVisible();
  await expect(page.locator('.claudian-message')).toHaveCount(0);
  await expect(final).toBeVisible();
  await expect(page.getByRole('img',{name:'Final answer'})).toBeVisible();
  await expect(page.getByText('# Project')).not.toBeVisible();
  const summary=final.getByLabel(`${agentLabel} 的思考过程`);
  const answer=final.getByText('Inspection complete.',{exact:true});
  expect((await summary.boundingBox())!.y).toBeLessThan((await answer.boundingBox())!.y);
  await expect(summary).toHaveCSS('color','rgb(101, 95, 86)');
  const dialog=page.getByRole('dialog',{name:`${agentLabel} 的思考过程`});
  const reasoningBody=dialog.locator('.session-chat-thinking-body');
  await expect(reasoningBody).not.toBeVisible();
  await summary.focus();
  const originalPosition=await answer.boundingBox();
  await summary.press('Enter');
  await expectCentered(dialog);
  expect(await answer.boundingBox()).toEqual(originalPosition);
  await page.screenshot({path:testInfo.outputPath('thinking-dialog.png')});
  await expect(reasoningBody).toBeVisible();
  expect(await reasoningBody.textContent()).toBe('I should read the README before changing anything.\nThen verify the project.');
  await expect(reasoningBody).toHaveCSS('color',await dialog.evaluate(el=>getComputedStyle(el).color));
  await page.mouse.move(0,0);
  await page.evaluate(()=>{document.documentElement.dataset.theme='midnight';});
  await expect(summary).toHaveCSS('color','rgb(195, 187, 176)');
  await expect(reasoningBody).toHaveCSS('color',await dialog.evaluate(el=>getComputedStyle(el).color));
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(summary).toBeFocused();
  await expect(answer).not.toHaveCSS('color','rgb(195, 187, 176)');
  await final.locator('.session-chat-tool button').click();
  const toolDetails=page.getByRole('dialog',{name:'工具调用详情'});
  await expect(toolDetails.locator('header').getByText('Read',{exact:true})).toBeVisible();
  await expect(toolDetails.locator('header').getByText('完成',{exact:true})).toBeVisible();
  await expect(toolDetails.getByRole('region',{name:'传入参数'})).toContainText('README.md');
  await expect(toolDetails.getByRole('region',{name:'输出结果'})).toContainText('# Project');
  await page.screenshot({path:testInfo.outputPath(`${agent}-output.png`),fullPage:true});
  await page.keyboard.press('Escape');
  if(agent==='claude'){
    const started_at=new Date().toISOString();
    const input={id:'retry-user',role:'user',text:'Check the provider',timestamp:started_at,turn_id:'retry-turn'};
    const error={id:'retry-error',role:'assistant',phase:'error',timestamp:started_at,turn_id:'retry-turn',
      error:{code:'provider_connection_failed',will_retry:true}};
    const snapshot={type:'snapshot',turn_id:'retry-turn',started_at,activities:[]};
    push({...snapshot,busy:true,stage:'waiting',messages:[input,{...error,text:'无法连接 Provider，Claude 正在重试（1/3）。'}]});
    const retryCard=page.getByRole('alert').filter({hasText:'执行遇到错误，正在自动重试'});
    await expect(retryCard).toBeVisible();
    await expect(retryCard).toContainText('1/3');
    push({...snapshot,busy:true,stage:'waiting',messages:[input,{...error,text:'无法连接 Provider，Claude 正在重试（2/3）。'}]});
    await expect(retryCard).toHaveCount(1);
    await expect(retryCard).toContainText('2/3');
    push({...snapshot,busy:false,stage:'idle',completed_at:new Date().toISOString(),messages:[input,
      {...error,text:'无法连接 Provider，Claude 正在重试（2/3）。'},
      {...error,id:'retry-exhausted',text:"Can't reach the API server (ENOTFOUND)",error:{...error.error,will_retry:false}},
    ]});
    const failure=page.getByRole('alert').filter({hasText:'本轮执行出错'});
    await expect(failure).toContainText('ENOTFOUND');
    await expect(failure).toContainText('请检查网络、代理和 Provider 地址');
    await expect(retryCard).toHaveCount(0);
  }
});

test('collapses Claude progress across native records and shows its recorded usage',async({page},testInfo)=>{
  const status=await(await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{
    data:{username:'e2e-admin',password:'test-password'},
  })).ok()).toBeTruthy();
  const projectPath=`${process.cwd()}/.test-data/e2e/claude-progress-statistics`;
  const {mkdirSync}=await import('node:fs');
  mkdirSync(projectPath,{recursive:true});
  const {project}=await(await page.request.post('/api/projects',{
    data:{name:'Claude progress statistics',path:projectPath},
  })).json();
  const session={
    id:'claude-progress-statistics',project_id:project.id,task:'',status:'running',mode:'session',
    cli_type:'claude',agent_id:'claude',native_session_id:'019ff001-8888-8888-8888-888888888888',
    agent_environment_id:'claude-provider:anthropic',pid:null,created_at:new Date().toISOString(),
  };
  let socket:import('@playwright/test').WebSocketRoute|null=null,push:any;
  await page.routeWebSocket('**/conversation/stream*',route=>{
    socket=route;push=value=>route.send(JSON.stringify(value));
    push({type:'snapshot',messages:[],busy:true,turn_id:'turn',started_at:new Date().toISOString(),stage:'answering',activities:[]});
  });
  await page.route('**/api/sessions**',route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/api/sessions'&&route.request().method()==='GET')return route.fulfill({json:{sessions:[session]}});
    if(url.pathname===`/api/sessions/${session.id}`&&route.request().method()==='GET')return route.fulfill({json:{session}});
    return route.continue();
  });
  const messages=[
    {id:'user',role:'user',text:'Run the full check',timestamp:'2026-11-19T23:45:45.000Z'},
    {id:'read',role:'assistant',turn_id:'record-read',phase:'commentary',text:'Read the implementation.',timestamp:'2026-11-19T23:45:46.000Z',
     content_blocks:[{type:'tool_use',index:0,id:'tool-read',name:'Read',input:{file_path:'README.md'},status:'completed',result:'# Project'}]},
    {id:'test',role:'assistant',turn_id:'record-test',phase:'commentary',text:'Run the tests.',timestamp:'2026-11-19T23:45:47.000Z',
     content_blocks:[{type:'tool_use',index:0,id:'tool-test',name:'Bash',input:{command:'npm test'},status:'completed',result:'passed'}]},
    {id:'build',role:'assistant',turn_id:'record-build',phase:'commentary',text:'Build the dashboard.',timestamp:'2026-11-19T23:45:48.000Z'},
  ];
  const statistics=[
    {sequence:2,message_id:'read',turn_id:'user-record',tokens:{total_tokens:12000,input_tokens:10000,cached_input_tokens:8000,output_tokens:2000},requests:1,tool_calls:1,tool_rounds:1,complete:true},
    {sequence:3,message_id:'test',turn_id:'user-record',tokens:{total_tokens:30000,input_tokens:26000,cached_input_tokens:20000,output_tokens:4000},requests:2,tool_calls:3,tool_rounds:2,complete:true},
    {sequence:4,message_id:'build',turn_id:'user-record',tokens:{total_tokens:48000,input_tokens:40000,cached_input_tokens:32000,output_tokens:8000},requests:3,tool_calls:4,tool_rounds:3,complete:true},
  ];
  await page.route('**/api/sessions/claude-progress-statistics/conversation**',route=>route.fulfill({json:{
    messages,statistics,has_more:false,reset:false,available:true,generation:'g',
    native_id:session.native_session_id,session_active:true,session_status:'running',
    runtime:{state:'idle'},interaction:null,
  }}));
  await page.route('**/api/sessions/claude-progress-statistics/controls**',route=>route.fulfill({json:{
    supports_fresh_model:true,model:'claude-fable-5',effort:'',provider:'anthropic',cwd:projectPath,
    state:'idle',permission:'bypassPermissions',usage:{total:{total_tokens:150,input_tokens:120,cached_input_tokens:80,output_tokens:30},last:{total_tokens:150,input_tokens:120,cached_input_tokens:80,output_tokens:30},window:200000},limits:[],
    models:[{model:'claude-fable-5',name:'claude-fable-5',description:'Anthropic · Provider 模型',context_window:200000,max_output_tokens:64000,input_modalities:['text','image'],efforts:[{value:'',description:'由原生客户端决定'}],defaultEffort:''}],loaded:true,
    native_id:session.native_session_id,checked_at:new Date().toISOString(),can_edit:true,
  }}));
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.request.put('/api/user-state/app',{data:{value:{
    projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`,
  }}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{
    terminalInstances:[{id:session.id,label:'Claude progress'}],activeTerminalId:session.id,
    explorerInstances:[],hiddenSessionIds:[],
  }}});
  await page.setViewportSize({width:1100,height:900});
  await page.goto('/');
  await expect(page.getByText('Event stream connected')).toBeVisible();
  expect(socket).not.toBeNull();
  push({type:'snapshot',messages:[...messages,{id:'final',role:'assistant',turn_id:'record-final',phase:'final',text:'Everything passed.',timestamp:'2026-11-19T23:45:50.000Z'}],statistics,busy:false,turn_id:'turn',completed_at:new Date().toISOString(),stage:'idle'});
  const progressView=page.getByLabel('Claude 进展').last();
  const summary=progressView.locator(':scope > details > summary');
  await summary.click();
  await expect(progressView.getByText('Read',{exact:true})).toBeVisible();
  await expect(progressView.getByText('Bash',{exact:true})).toBeVisible();
  await expect(progressView).toContainText('Build the dashboard.');
  await expect(summary).toContainText('4 steps');
  const footer=progressView.locator('footer.session-chat-final-meta');
  await expect(footer).toContainText('5s');
  await expect(progressView.locator('.session-chat-agent-icon')).toHaveCount(1);
  await expect(progressView.locator('[data-phase=final]')).toContainText('Everything passed.');
  await expect(footer).toContainText('48K');
  await expect(footer).toContainText('3 rounds | 4 calls');
  await expect(footer).not.toContainText('— rounds | — calls');
  await expect(page.getByText('Everything passed.',{exact:true})).toBeVisible();
  await page.screenshot({path:testInfo.outputPath('claude-progress-statistics.png'),fullPage:true});
});

test('refreshes the active Claude thinking row within its request item',async({page},testInfo)=>{
  const status=await(await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{
    data:{username:'e2e-admin',password:'test-password'},
  })).ok()).toBeTruthy();
  const projectPath=`${process.cwd()}/.test-data/e2e/claude-thinking-live-row`;
  const {mkdirSync}=await import('node:fs');
  mkdirSync(projectPath,{recursive:true});
  const {project}=await(await page.request.post('/api/projects',{
    data:{name:'Claude live thinking',path:projectPath},
  })).json();
  const session={
    id:'claude-thinking-live-row',project_id:project.id,task:'',status:'running',mode:'session',
    cli_type:'claude',agent_id:'claude',native_session_id:'019ff001-9999-9999-8999-999999999999',
    agent_environment_id:'claude-provider:anthropic',pid:null,created_at:new Date().toISOString(),
  };
  let push:((value:unknown)=>void)|null=null;
  await page.routeWebSocket('**/conversation/stream*',route=>{
    push=value=>route.send(JSON.stringify(value));
    route.send(JSON.stringify({type:'snapshot',messages:[],busy:true,turn_id:'turn',started_at:new Date().toISOString(),stage:'tools',activities:[]}));
  });
  await page.route('**/api/sessions**',route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/api/sessions'&&route.request().method()==='GET')return route.fulfill({json:{sessions:[session]}});
    if(url.pathname===`/api/sessions/${session.id}`&&route.request().method()==='GET')return route.fulfill({json:{session}});
    return route.continue();
  });
  await page.route('**/api/sessions/claude-thinking-live-row/conversation**',route=>route.fulfill({json:{
    messages:[],statistics:[],has_more:false,reset:false,available:true,generation:'g',
    native_id:session.native_session_id,session_active:true,session_status:'running',
    runtime:{state:'running'},interaction:null,
  }}));
  await page.route('**/api/sessions/claude-thinking-live-row/controls**',route=>route.fulfill({json:{
    supports_fresh_model:true,model:'claude-fable-5',effort:'',provider:'anthropic',cwd:projectPath,
    state:'running',permission:'bypassPermissions',usage:null,limits:[],
    models:[{model:'claude-fable-5',name:'claude-fable-5',description:'Anthropic · Provider 模型',context_window:200000,max_output_tokens:64000,input_modalities:['text','image'],efforts:[{value:'',description:'由原生客户端决定'}],defaultEffort:''}],loaded:true,
    native_id:session.native_session_id,checked_at:new Date().toISOString(),can_edit:true,
  }}));
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.request.put('/api/user-state/app',{data:{value:{
    projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`,
  }}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{
    terminalInstances:[{id:session.id,label:'Claude thinking'}],activeTerminalId:session.id,
    explorerInstances:[],hiddenSessionIds:[],
  }}});
  await page.setViewportSize({width:390,height:844});
  await page.goto('/');
  await expect(page.getByText('Event stream connected')).toBeVisible();
  expect(push).not.toBeNull();
  const stamp=new Date(Date.now()-5000).toISOString();
  const rounds=(thinking:string, answer='')=>[
    {id:'user',role:'user',text:'Inspect the project',timestamp:stamp},
    {id:'round-one',role:'assistant',turn_id:'turn',phase:'commentary',text:'',timestamp:stamp,content_blocks:[
      {type:'thinking',index:0,text:'Reading the first files.'},
      {type:'tool_use',index:1,id:'read-first',name:'Read',input:{file_path:'/p/first'},status:'completed',result:'ok'},
    ]},
    {id:'round-two',role:'assistant',turn_id:'turn',phase:'commentary',text:answer,streaming:true,timestamp:stamp,content_blocks:[
      {type:'thinking',index:0,text:thinking},
      ...(answer?[{type:'text',index:1,text:answer}]:[]),
    ]},
  ];
  const send=(thinking:string,answer?:string)=>push!({type:'snapshot',messages:rounds(thinking,answer),activities:[],busy:true,turn_id:'turn',started_at:stamp,stage:'answering'});
  send('First paragraph.\n\nRunning');
  const progress=page.getByLabel('Claude 进展').last();
  const steps=progress.locator('.session-chat-progress-entry');
  await expect(steps.first().locator('.session-chat-thinking-preview')).toHaveText('Reading the first files.');
  const row=steps.nth(1).locator('.session-chat-thinking-block');
  const preview=row.locator('.session-chat-thinking-preview');
  await expect(progress.locator('.session-chat-thinking-block')).toHaveCount(2);
  await expect(progress.getByLabel('Claude 正在思考')).toBeVisible();
  await expect(preview).toHaveText('Running');
  await expect(preview).toHaveCSS('white-space','nowrap');
  const height=(await preview.boundingBox())!.height;
  const summary='Running the final checks. '+ '检查进展'.repeat(60)+' 已完成。';
  send('First paragraph.\n\n'+summary);
  await expect(preview).toHaveText(summary);
  expect((await preview.boundingBox())!.height).toBe(height);
  expect(await preview.evaluate(el=>el.scrollLeft)).toBeGreaterThan(0);
  expect(await row.evaluate(el=>el.previousElementSibling?.classList.contains('session-chat-metadata-row'))).toBe(true);
  await expect(row.locator('.session-chat-thinking-caret')).toBeVisible();
  await progress.getByLabel('Claude 正在思考').click();
  const dialog=page.getByRole('dialog',{name:'Claude 正在思考'});
  await expectCentered(dialog);
  const longText='First paragraph.\n\n'+summary+'\n'+'继续检查输出。'.repeat(500)+'完成核对。';
  send(longText);
  const body=dialog.locator('.session-chat-thinking-body');
  await expect(body).toContainText('完成核对。');
  await expectCentered(dialog);
  const header=dialog.locator('header');
  const headerPosition=await header.boundingBox();
  await page.screenshot({path:testInfo.outputPath('thinking-dialog-narrow.png')});
  const scrollArea=body.locator('..');
  await scrollArea.evaluate(el=>{el.scrollTop=el.scrollHeight;});
  expect(await scrollArea.evaluate(el=>el.scrollTop)).toBeGreaterThan(0);
  expect(await scrollArea.evaluate(el=>el.scrollWidth)).toBe(await scrollArea.evaluate(el=>el.clientWidth));
  expect(await header.boundingBox()).toEqual(headerPosition);
  await header.getByRole('button',{name:'关闭Claude 正在思考'}).click();
  await expect(dialog).toBeHidden();
  send(longText,'The checks passed.');
  await expect(row).toHaveAccessibleName('Claude 的思考过程');
  await expect(steps.nth(1).getByText('The checks passed.')).toBeVisible();
  await expect(row.locator('.session-chat-thinking-caret')).toHaveCount(0);
  await page.screenshot({path:testInfo.outputPath('claude-thinking-live-row.png'),fullPage:true});
});

test('does not show empty numbers for Claude thinking-only request items',async({page},testInfo)=>{
  const status=await(await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(status.needsSetup?'/api/auth/setup':'/api/auth/login',{
    data:{username:'e2e-admin',password:'test-password'},
  })).ok()).toBeTruthy();
  const projectPath=`${process.cwd()}/.test-data/e2e/claude-thinking-compact-items`;
  const {mkdirSync}=await import('node:fs');
  mkdirSync(projectPath,{recursive:true});
  const {project}=await(await page.request.post('/api/projects',{
    data:{name:'Claude compact thinking items',path:projectPath},
  })).json();
  const session={
    id:'claude-thinking-compact-items',project_id:project.id,task:'',status:'running',mode:'session',
    cli_type:'claude',agent_id:'claude',native_session_id:'019ff001-aaaa-aaaa-8aaa-aaaaaaaaaaaa',
    agent_environment_id:'claude-provider:anthropic',pid:null,created_at:new Date().toISOString(),
  };
  let push:((value:unknown)=>void)|null=null;
  await page.routeWebSocket('**/conversation/stream*',route=>{
    push=value=>route.send(JSON.stringify(value));
    route.send(JSON.stringify({type:'snapshot',messages:[],busy:true,turn_id:'turn',started_at:new Date().toISOString(),stage:'tools',activities:[]}));
  });
  await page.route('**/api/sessions**',route=>{
    const url=new URL(route.request().url());
    if(url.pathname==='/api/sessions'&&route.request().method()==='GET')return route.fulfill({json:{sessions:[session]}});
    if(url.pathname===`/api/sessions/${session.id}`&&route.request().method()==='GET')return route.fulfill({json:{session}});
    return route.continue();
  });
  await page.route('**/api/sessions/claude-thinking-compact-items/conversation**',route=>route.fulfill({json:{
    messages:[],statistics:[],has_more:false,reset:false,available:true,generation:'g',
    native_id:session.native_session_id,session_active:true,session_status:'running',runtime:{state:'running'},interaction:null,
  }}));
  await page.route('**/api/sessions/claude-thinking-compact-items/controls**',route=>route.fulfill({json:{
    supports_fresh_model:true,model:'claude-fable-5',effort:'',provider:'anthropic',cwd:projectPath,state:'running',permission:'bypassPermissions',
    usage:null,limits:[],models:[],loaded:true,native_id:session.native_session_id,checked_at:new Date().toISOString(),can_edit:true,
  }}));
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{
    terminalInstances:[{id:session.id,label:'Claude compact thinking'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[],
  }}});
  await page.setViewportSize({width:1100,height:900});
  await page.goto('/');
  await expect(page.getByText('Event stream connected')).toBeVisible();
  const stamp=new Date(Date.now()-5000).toISOString();
  const message=(id:string,content_blocks:unknown[])=>({id,role:'assistant',turn_id:'turn',phase:'commentary',text:'',timestamp:stamp,content_blocks});
  push!({type:'snapshot',busy:true,turn_id:'turn',started_at:stamp,stage:'tools',activities:[],messages:[
    {id:'user',role:'user',text:'Inspect the project',timestamp:stamp},
    message('thought-one',[{type:'thinking',index:0,text:'Private reasoning one.'}]),
    {id:'commentary',role:'assistant',turn_id:'turn',phase:'commentary',text:'I found the relevant files.',timestamp:stamp},
    message('thought-two',[{type:'thinking',index:0,text:'Private reasoning two.'}]),
    message('tool',[{type:'tool_use',index:0,id:'read',name:'Read',input:{file_path:'README.md'},status:'completed',result:'README'}]),
  ]});
  const progress=page.getByLabel('Claude 进展').last();
  await expect(progress.locator('.session-chat-progress-entry:not(.session-chat-progress-pending)')).toHaveCount(2);
  const markers = progress.locator('.session-chat-progress-entry:not(.session-chat-progress-pending) .session-chat-progress-marker');
  await expect(markers).toHaveText(['','']);
  await expect(markers.locator('svg')).toHaveCount(2);
  for (const marker of await markers.all()) await expect(marker).toHaveCSS('color', 'rgb(22, 163, 74)');
  await expect(progress.locator('.session-chat-thinking-preview')).toHaveText(['Private reasoning one.','Private reasoning two.']);
  await expect(progress.locator(':scope > details > summary')).toContainText('2 steps');
  await page.screenshot({path:testInfo.outputPath('claude-thinking-compact-items.png'),fullPage:true});
});

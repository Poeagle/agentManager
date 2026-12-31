import {seedConversation} from './session-fixture';
import {test,expect,type Locator} from '@playwright/test';
import {createServer} from 'http';
import {createRequire} from 'module';
import {appendFileSync,mkdirSync,writeFileSync} from 'fs';
import {join} from 'path';
const require=createRequire(import.meta.url),{WebSocketServer}=require('../server/node_modules/ws'),Database=require('../server/node_modules/better-sqlite3');
const themes = ['light', 'midnight', 'slate', 'nord', 'dracula', 'solarized'];

async function expectReadableAction(button: Locator, fontSize: number, height: number) {
 const style = await button.evaluate(element => {
  const css = getComputedStyle(element);
  const pixel = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
  const color = (value: string) => {
   pixel.clearRect(0, 0, 1, 1);
   pixel.fillStyle = value;
   pixel.fillRect(0, 0, 1, 1);
   return Array.from(pixel.getImageData(0, 0, 1, 1).data);
  };
  const luminance = (rgb: number[]) => rgb.slice(0, 3).reduce((total, channel, index) => {
   const value = channel / 255;
   return total + [0.2126, 0.7152, 0.0722][index] * (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4);
  }, 0);
  const foreground = color(css.color);
  const background = color(css.backgroundColor);
  const values = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  return { foreground, background, font: parseFloat(css.fontSize), height: element.getBoundingClientRect().height, contrast: (values[0] + 0.05) / (values[1] + 0.05) };
 });
 expect.soft(style.font, 'action font size').toBeGreaterThanOrEqual(fontSize);
 expect.soft(style.height, 'action height').toBeGreaterThanOrEqual(height);
 expect.soft(style.background[3], 'action has a visible fill').toBe(255);
 expect.soft(style.contrast, 'action text contrast').toBeGreaterThanOrEqual(4.5);
 return style;
}

test('model controls use native capabilities and a docked file stays readable while feedback is sent',async({page},testInfo)=>{
 test.slow(); // Exercise the phone and desktop against the same live controls and compaction.
 const root=join(process.cwd(),'.test-data/e2e'),native='019ff001-1212-7212-8212-121212121212',path=join(root,'conversation-controls');mkdirSync(path,{recursive:true});const directory=join(root,'home/.codex/sessions');mkdirSync(directory,{recursive:true});const log=join(directory,`rollout-${native}.jsonl`);
 const record=(type:string,payload:unknown)=>JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n';
 writeFileSync(join(path,'REPORT.md'),'# 审查报告\n\n```mermaid\nflowchart TD\n A[接收数据] --> B[事务提交]\n```\n\n'+Array.from({length:100},(_,i)=>`第 ${i+1} 条检查结果：文件可以在右侧阅读。\n\n`).join(''));
 writeFileSync(log,record('event_msg',{type:'user_message',message:'查看审查报告'})+[1,2,3].map(i=>record('event_msg',{type:'agent_message',message:`第 ${i} 条进展，正在核对文件。`,phase:'commentary'})).join('')+record('event_msg',{type:'task_complete',last_agent_message:'报告已完成：[查看审查报告](REPORT.md)'})+record('turn_context',{model:'model-a',effort:'high',approval_policy:'never',sandbox_policy:{type:'workspace-write'}})+record('event_msg',{type:'token_count',info:{total_token_usage:{total_tokens:500000},last_token_usage:{input_tokens:11000,cached_input_tokens:10000,output_tokens:1000,total_tokens:12000},model_context_window:40000}}));
 const modelKey=(name:string)=>JSON.stringify(['openai',name]);
 let working=false, workTurn='work';const steered:any[]=[];
 let tier='default',model='model-a',effort='high',compacting=false,broadcastSettings=true;let queued:any[]=[];const methods:string[]=[];const inputs:any[]=[],server=createServer(),wss=new WebSocketServer({server});
 wss.on('connection',(socket:any)=>socket.on('message',(bytes:any)=>{const f=JSON.parse(bytes.toString());if(!f.id||!f.method)return;methods.push(f.method);let result:any={};
  if(f.method==='config/read')result={config:{model_provider:'openai',model:'model-a'}};
  if(f.method==='thread/resume')result={serviceTier:tier};
  if(f.method==='thread/read')result={thread:{id:native,status:{type:compacting||working?'active':'idle'},model,reasoningEffort:effort,modelProvider:'openai',cwd:path,cliVersion:'0.test'}};
  if(f.method==='model/list')result={data:[{model:'model-a',displayName:'Model A',contextWindow:1050000,supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high',serviceTiers:[{id:'priority',name:'Fast',description:'Faster requests'}]},{model:'model-b',displayName:'Model B',supportedReasoningEfforts:[{reasoningEffort:'low'},{reasoningEffort:'medium'}],defaultReasoningEffort:'low'}]};
  if(f.method==='account/rateLimits/read')result={rateLimits:{primary:{usedPercent:25,windowDurationMins:10080,resetsAt:1900000000}}};
  if(f.method==='turn/steer'){if(compacting){socket.send(JSON.stringify({id:f.id,error:{message:'cannot steer a compact turn',code:-32600}}));return;}steered.push(f.params);result={turnId:workTurn};}
  if(f.method==='thread/turns/list')result={data:working?[{id:workTurn,status:'inProgress',itemsView:'summary',items:[]}]:compacting?[{id:'compact-turn',status:'inProgress',items:[{id:'compact-item',type:'contextCompaction'}]}]:[]};
  if(f.method==='turn/interrupt' && working && f.params.turnId === workTurn){
   working=false;
   appendFileSync(log,record('event_msg',{type:'turn_aborted',turn_id:workTurn}));
   for(const client of wss.clients)client.send(JSON.stringify({method:'turn/completed',params:{threadId:native,turn:{id:workTurn,status:'interrupted'}}}));
  }
  if(f.method==='thread/queue/list')result={data:queued};
  if(f.method==='thread/queue/add'){const item={id:`q-${queued.length}`,clientUserMessageId:f.params.clientUserMessageId,input:f.params.input};queued.push(item);result={queuedSubmission:item};for(const client of wss.clients)client.send(JSON.stringify({method:'thread/queue/changed',params:{threadId:native}}));}
  if(f.method==='thread/queue/delete'){const before=queued.length;queued=queued.filter(q=>q.id!==f.params.queuedSubmissionId);result={deleted:queued.length<before};for(const client of wss.clients)client.send(JSON.stringify({method:'thread/queue/changed',params:{threadId:native}}));}
  if(f.method==='thread/settings/update'){model=f.params.model;effort=f.params.effort;if(f.params.serviceTier!==undefined)tier=f.params.serviceTier;if(broadcastSettings)for(const client of wss.clients)client.send(JSON.stringify({method:'thread/settings/updated',params:{threadId:native,threadSettings:{model,effort,serviceTier:tier}}}));}
  if(f.method==='thread/compact/start'){compacting=true;for(const client of wss.clients){client.send(JSON.stringify({method:'turn/started',params:{threadId:native,turn:{id:'compact-turn',status:'inProgress'}}}));client.send(JSON.stringify({method:'item/started',params:{threadId:native,turnId:'compact-turn',item:{id:'compact-item',type:'contextCompaction'}}}));}}
  if(f.method==='turn/start'){inputs.push(f.params);model=f.params.model||model;effort=f.params.effort||effort;appendFileSync(log,record('event_msg',{type:'user_message',message:f.params.input[0].text})+record('event_msg',{type:'task_complete',last_agent_message:'已收到文件反馈。'}));}
  socket.send(JSON.stringify({id:f.id,result}));
 }));await new Promise<void>(r=>server.listen(join(root,'codex.sock'),r));let sessionId:string|undefined;
 try {
  const auth=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
  const {project}=await(await page.request.post('/api/projects',{data:{name:'会话控制与侧边预览',path}})).json();const {session}=await(await seedConversation(page, project.id)).json();sessionId=session.id;
  const db=new Database(join(root,'agentmanager.db'));try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=?,status=? WHERE id=?').run('codex',native,'running',session.id);}finally{db.close();}
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'控制验证'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
  await page.route(`**/api/sessions/${session.id}/environments`, route => route.fulfill({ json: {
   current: 'native', environments: [
    { id: 'native', name: '当前账号', kind: 'native', enabled: true, can_control: true },
    { id: 'account:review', name: 'Review Account', kind: 'account', enabled: true, can_control: true },
   ],
  } }));
  await page.route(`**/api/sessions/${session.id}/environments/*/models`, route => route.fulfill({ json: {
   state: 'ready', default_model: 'model-a', checked_at: null,
   models: [{ model: 'model-a', name: 'Model A', efforts: [{ value: 'high' }], defaultEffort: 'high' }],
  } }));
  const attachmentPath='/fixture/private/attachments/'+ 'a'.repeat(160)+'/pastes/paste.png';
  await page.route(`**/api/sessions/${session.id}/environment`,route=>route.fulfill({status:409,json:{error:[
   '目标系统用户无法访问历史附件。','历史附件：'+attachmentPath,'原会话已保留。',
  ].join('\n')}}));
  // Exercise the same live session on a phone first. The desktop must see the restored choices.
  const openPhone = async () => {
    const phone = await page.context().browser()!.newPage({
      storageState: await page.context().storageState(), isMobile: true, hasTouch: true, viewport: {width:390,height:844},
    });
    let current = 'native';
    await phone.route(`**/api/sessions/${session.id}/environments`,route=>route.fulfill({json:{current,environments:[
      {id:'native',name:'当前账号',kind:'native',enabled:true,can_control:true},
      {id:'account:review',name:'备用账号名称很长很长很长',kind:'account',enabled:true,can_control:true},
    ]}}));
    await phone.route(`**/api/sessions/${session.id}/environments/*/models`,route=>route.fulfill({json:{
      state:'pending',models:[],default_model:null,checked_at:null,
    }}));
    await phone.route(`**/api/sessions/${session.id}/environments/*/preflight`,route=>route.fulfill({json:{
      ok:true,checks:[],models:[{model:'model-a',name:'Model A',efforts:[{value:'high'}],defaultEffort:'high'}],
    }}));
    await phone.route(`**/api/sessions/${session.id}/environment`,route=>{
      current=route.request().postDataJSON().environment_id;
      return route.fulfill({json:{ok:true}});
    });
    await phone.goto(testInfo.project.use.baseURL!);
    await phone.getByRole('button',{name:project.name,exact:true}).tap();
    await phone.getByRole('button',{name:/会话控制与侧边预览 · 控制验证/}).tap();
    return phone;
  };
  const phone = await openPhone();
  try {
    const bar = phone.locator('.session-chat-input-tools:visible');
    const choose = bar.getByRole('combobox',{name:'选择模型'});
    const level = bar.getByRole('combobox',{name:'选择推理强度'});
    const fast = bar.getByRole('button',{name:/Fast/});
    await expect(choose).toHaveValue(modelKey('model-a'),{timeout:5000});
    const contextUsage = phone.getByLabel('当前会话上下文窗口');
    await expect(contextUsage).toHaveText('40K (30%)');
    await contextUsage.click();
    const contextDialog=phone.getByRole('dialog',{name:'上下文 Token 详情'});
    await expect(contextDialog).toContainText('12,000 / 40,000');
    await expect(contextDialog.getByRole('table')).toBeVisible();
    await phone.keyboard.press('Escape');
    await expect(contextDialog).toBeHidden();
    await expect(bar.getByRole('combobox',{name:/环境|发送模式/})).toHaveCount(0);
    const progress = phone.getByRole('region',{name:/进展/}).filter({hasText:'第 1 条进展'});
    const toggle = progress.locator('summary').first();
    if (await toggle.getAttribute('aria-expanded') === 'false') await toggle.tap();
    const steps = progress.locator('.session-chat-progress-entry');
    await expect(steps).toHaveCount(3);
    await expect(steps.first().getByRole('img',{name:'进展序号 1'})).toBeVisible({timeout:1200});
    const line = await steps.first().evaluate(el => getComputedStyle(el, '::before').height);
    expect(parseFloat(line)).toBeGreaterThan(10);
    await phone.screenshot({path:testInfo.outputPath('phone-progress.png')});
    const draft = phone.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
    await draft.fill('保留此草稿');
    const account = phone.getByRole('combobox',{name:'选择 Codex 账号环境'});
    await expect(account).toHaveValue('native');
    const probes:string[]=[];
    phone.on('request', req=>{
      const path=decodeURIComponent(new URL(req.url()).pathname);
      if(path.endsWith('/preflight'))probes.push(`${req.method()} ${path}`);
    });
    await account.selectOption('account:review');
    await expect(account).toHaveValue('account:review');
    expect(probes).toEqual([`POST /api/sessions/${session.id}/environments/account:review/preflight`]);
    await expect(draft).toHaveText('保留此草稿');
    for (const control of [account.locator('..'),choose.locator('..'),level.locator('..'),fast]) {
      await expect(control).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
      await expect(control.locator('svg')).toHaveCount(0);
    }
    await phone.route(`**/api/sessions/${session.id}/controls`,route=>route.request().method()==='PUT'
      ? route.fulfill({status:409,json:{error:'当前模型暂不可用'}}) : route.continue());
    await fast.tap();
    const failure = phone.getByRole('alert').filter({hasText:'当前模型暂不可用'});
    await expect(failure).toBeInViewport({ratio:1,timeout:2500});
    await failure.getByRole('button',{name:'关闭'}).tap();
    await phone.unroute(`**/api/sessions/${session.id}/controls`);
    await expect(fast).toHaveAttribute('aria-pressed','false');
    await fast.tap();
    await expect(fast).toHaveAttribute('aria-pressed','true');
    expect(tier).toBe('priority');
    for (const width of [320,390]) {
      await phone.setViewportSize({width,height:844});
      const buttons = [bar.locator('.session-chat-attach'), choose, fast, level, bar.getByRole('button',{name:'发送消息'})];
      let right = 0;
      for (const button of buttons) {
        await expect(button).toBeInViewport({ratio:1});
        const box = (await button.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(right-1);
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.height).toBeGreaterThanOrEqual(44);
        right = box.x + box.width;
      }
      expect(await bar.evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
      await expect(contextUsage).toBeInViewport({ratio:1});
      await expect(account).toBeInViewport({ratio:1});
      await expect(account).toBeEnabled();
      const footer=phone.locator('.phone-usage-footer:visible');
      expect(await footer.evaluate(el=>el.scrollWidth-el.clientWidth)).toBe(0);
      await phone.locator('.session-chat-composer:visible').screenshot({path:testInfo.outputPath('phone-controls-'+width+'.png')});
    }
    await fast.tap();
    await expect(fast).toHaveAttribute('aria-pressed','false');
    await choose.selectOption(modelKey('model-b'));
    await expect(level).toHaveValue('low');
    await expect(fast).toHaveCount(0);
    await level.selectOption('medium');
    await expect.poll(()=>[model,effort,tier]).toEqual(['model-b','medium','default']);
    await expect(draft).toHaveText('保留此草稿');
    await choose.selectOption(modelKey('model-a'));
    await expect(level).toHaveValue('high');
    expect(inputs).toHaveLength(0);
  } finally { await phone.close(); }
  await page.goto('/');const modelSelect=page.getByRole('combobox',{name:'选择模型'}),strength=page.getByRole('combobox',{name:'选择推理强度'}),input=page.getByRole('textbox',{name:'发送给当前 Agent 的消息'});await expect(modelSelect).toHaveValue(modelKey('model-a'));await expect(page.getByText('Context 40K | 30%',{exact:true})).toBeVisible();await expect(page.getByLabel('Weekly remaining 75%')).toHaveCount(0);
  await expect(modelSelect.locator('option:checked')).toHaveText('Model A');
  await modelSelect.hover();
  await expect(page.getByRole('tooltip').locator('strong').first()).toHaveText('Model A');
  await expect(page.getByRole('tooltip')).toContainText('当前可用上下文40,000 tokens');
  await expect(page.getByRole('tooltip')).toContainText('模型目录窗口1,050,000 tokens');
  await page.getByRole('button',{name:'开启 Fast 模式'}).click();await expect(page.getByRole('button',{name:'关闭 Fast 模式'})).toHaveAttribute('aria-pressed','true');expect(tier).toBe('priority');
  await page.getByRole('button',{name:'关闭 Fast 模式'}).click();await expect(page.getByRole('button',{name:'开启 Fast 模式'})).toHaveAttribute('aria-pressed','false');expect(tier).toBe('default');expect(inputs).toHaveLength(0);
  // A remote settings edit must refresh the open tab even without an Engine settings frame.
  broadcastSettings=false;
  const updated=await page.request.put(`/api/sessions/${session.id}/controls`,{data:{
   execution:{service_tier:'priority'},expected_native_id:native,expected_environment_id:'native',
  }});
  expect(updated.ok()).toBe(true);
  await expect(page.getByRole('button',{name:'关闭 Fast 模式'})).toHaveAttribute('aria-pressed','true');
  expect(tier).toBe('priority');
  expect(inputs).toHaveLength(0);
  broadcastSettings=true;
  await page.getByRole('button',{name:'关闭 Fast 模式'}).click();
  await expect(page.getByRole('button',{name:'开启 Fast 模式'})).toHaveAttribute('aria-pressed','false');
  const selector = page.getByRole('combobox', { name: '选择 Codex 账号环境' });
  const preflightRequests: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/preflight')) preflightRequests.push(request.url());
  });
  const switchRequest = page.waitForRequest(request => new URL(request.url()).pathname === `/api/sessions/${session.id}/environment`
    && request.method() === 'POST');
  workTurn='account-work';working=true;
  appendFileSync(log,record('event_msg',{type:'task_started',turn_id:workTurn}));
  for(const client of wss.clients)client.send(JSON.stringify({method:'turn/started',params:{threadId:native,turn:{id:workTurn,status:'inProgress'}}}));
  await expect(page.getByRole('button',{name:'停止当前执行',exact:true})).toBeEnabled();
  await selector.selectOption('account:review');
  expect((await switchRequest).postDataJSON()).toMatchObject({
   environment_id:'account:review',model:'model-a',effort:'high',expected_native_id:native,
  });
  await expect(page.getByRole('dialog', { name: '保留上下文切换 Codex 环境' })).toHaveCount(0);
  await expect(page.getByRole('alert').filter({hasText:attachmentPath})).toBeVisible();
  await expect(page.getByRole('button',{name:'复制诊断与命令'})).toBeVisible();
  await expect(selector).toHaveValue('native');
  expect(preflightRequests).toEqual([]);
  expect(methods.filter(method=>method==='turn/interrupt')).toHaveLength(1);
  const settings=(await (await page.request.get('/api/settings')).json()).settings;
  const warningPolicy={enabled:true,conditions:{operator:'and',conditions:[{type:'context_percent',value:30}]}};
  expect((await page.request.put('/api/settings',{data:{settings:{conversation_send_guard:JSON.stringify(warningPolicy)}}})).ok()).toBe(true);
  try{
   await input.fill('检查原样发送的消耗');
   await page.getByRole('button',{name:'发送消息',exact:true}).click();
   const guard=page.getByRole('dialog',{name:'发送前检查'});
   const warning=guard.getByText(/^原样发送时/);
   await expect(warning).toContainText('10,000 个输入 Token');
   await expect(warning).toContainText('金额暂无法估算');
   expect(await warning.evaluate(el=>{
    const [red,green,blue]=getComputedStyle(el).color.match(/[0-9.]+/g)!.map(Number);
    return red>green&&red>blue;
   })).toBe(true);
   await page.setViewportSize({width:390,height:844});
   await expect(warning).toBeVisible();
   expect(await guard.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
   await guard.getByRole('button',{name:'取消',exact:true}).click();
   await expect(input).toHaveText('检查原样发送的消耗');
   expect(inputs).toHaveLength(0);
  }finally{
   await page.setViewportSize({width:1280,height:720});
   await page.request.put('/api/settings',{data:{settings:{conversation_send_guard:settings.conversation_send_guard}}});
  }
  workTurn='work';working=true;appendFileSync(log,record('event_msg',{type:'task_started',turn_id:workTurn}));for(const client of wss.clients)client.send(JSON.stringify({method:'turn/started',params:{threadId:native,turn:{id:'work',status:'inProgress'}}}));
  await input.fill('运行中实时插入');await page.getByRole('button',{name:'发送消息',exact:true}).click();await expect.poll(()=>steered.length).toBe(1);expect(steered[0].expectedTurnId).toBe('work');
  const inserted=page.locator('.session-chat-message.user').filter({hasText:'运行中实时插入'});
  await expect(inserted.getByRole('status',{name:'等待 Agent 接收'})).toBeVisible();
  await expect(inserted.getByRole('status',{name:'已发送'})).toHaveCount(0);
  for(const client of wss.clients)client.send(JSON.stringify({method:'item/completed',params:{threadId:native,turnId:'work',item:{type:'userMessage',id:'steered-message',clientId:steered[0].clientUserMessageId,content:steered[0].input}}}));
  await expect(inserted.getByRole('status',{name:'已发送'})).toBeVisible();
  await expect(page.getByText('运行中实时插入',{exact:true})).toHaveCount(1);await expect(input).toHaveText('');expect(queued).toHaveLength(0);
  await expect(page.getByRole('button',{name:'压缩',exact:true})).toBeEnabled();
  await page.getByRole('button',{name:'压缩',exact:true}).click();
  await expect.poll(()=>methods.includes('thread/compact/start')).toBe(true);
  expect(methods.filter(method=>method==='turn/interrupt')).toHaveLength(2);
  expect(methods.lastIndexOf('turn/interrupt')).toBeLessThan(methods.indexOf('thread/compact/start'));
  expect(inputs).toHaveLength(0);
  await expect(page.getByRole('separator',{name:'正在压缩…'})).toBeVisible();
  await expect(page.getByText('Compacting context',{exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'压缩中…',exact:true})).toBeDisabled();await expect(page.getByText('已开始压缩，进度会在当前会话中显示。',{exact:true})).toHaveCount(0);await page.screenshot({path:testInfo.outputPath('compaction-running.png')});
  await input.fill('排队消息一');await page.getByRole('button',{name:'发送消息',exact:true}).click();await expect(input).toHaveText('');await input.fill('排队消息二');await page.getByRole('button',{name:'发送消息',exact:true}).click();await expect(page.getByText('排队中',{exact:true})).toHaveCount(2);expect(inputs).toHaveLength(0);expect(queued.map(q=>q.input[0].text)).toEqual(['排队消息一','排队消息二']);
  await input.fill('撤回这条消息');await page.getByRole('button',{name:'发送消息',exact:true}).click();await expect(page.getByText('排队中',{exact:true})).toHaveCount(3);
  const queuedMessage = page.locator('article').filter({ hasText: '撤回这条消息' });
  const cancelQueue = queuedMessage.getByRole('button', { name: '取消排队', exact: true });
  await page.setViewportSize({ width: 360, height: 740 });
  for (const theme of themes) {
   await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, theme);
   const style = await expectReadableAction(cancelQueue, 12, 26);
   expect.soft(style.foreground[0]).toBeGreaterThan(style.foreground[2]);
  }
  const actionBounds = (await cancelQueue.boundingBox())!;
  const statusBounds = (await queuedMessage.getByText('排队中', { exact: true }).boundingBox())!;
  expect.soft(Math.abs(actionBounds.y + actionBounds.height / 2 - statusBounds.y - statusBounds.height / 2)).toBeLessThan(2);
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await page.setViewportSize({ width: 1280, height: 720 });
  await cancelQueue.click();await expect(page.getByText('撤回这条消息',{exact:true})).toHaveCount(0);expect(queued.map(q=>q.input[0].text)).toEqual(['排队消息一','排队消息二']);
  await page.reload();await expect(page.getByText('排队中',{exact:true})).toHaveCount(2);await expect(page.getByText('Compacting context',{exact:true})).toBeVisible();await page.screenshot({path:testInfo.outputPath('messages-queued-during-compaction.png')});
  const monitor = await openPhone();
  const compressing = monitor.getByText('正在压缩上下文',{exact:true});
  await expect(compressing).toBeVisible({timeout:5000});
  await monitor.screenshot({path:testInfo.outputPath('phone-compact.png')});
  await monitor.setViewportSize({width:320,height:640});
  const compactBar=monitor.locator('.session-chat-input-tools:visible');
  await expect(compactBar.getByRole('button',{name:'发送消息'})).toBeInViewport({ratio:1});
  const strengthBox=(await compactBar.getByRole('combobox',{name:'选择推理强度'}).boundingBox())!;
  const stopBox=(await compactBar.getByRole('button',{name:'停止当前执行'}).boundingBox())!;
  expect(strengthBox.x+strengthBox.width).toBeLessThanOrEqual(stopBox.x+1);
  compacting=false;
  const compactUsage={total_tokens:2400,input_tokens:2000,cached_input_tokens:1900,output_tokens:400,reasoning_output_tokens:200};
  appendFileSync(log,record('compacted',{message:'COMPACTION_PRIVATE_SUMMARY'})+
    record('token_usage_record',{turn_id:'compact-turn',response_id:'compact-response',usage:compactUsage})+
    record('event_msg',{type:'token_count',info:{total_token_usage:{total_tokens:500000},last_token_usage:compactUsage,model_context_window:40000}}));
  for(const client of wss.clients){client.send(JSON.stringify({method:'thread/tokenUsage/updated',params:{threadId:native,turnId:'compact-turn',tokenUsage:{last:{totalTokens:2400,inputTokens:2000,cachedInputTokens:1900,outputTokens:400,reasoningOutputTokens:200},total:{totalTokens:500000},modelContextWindow:40000}}}));client.send(JSON.stringify({method:'item/completed',params:{threadId:native,turnId:'compact-turn',item:{id:'compact-item',type:'contextCompaction'}}}));client.send(JSON.stringify({method:'thread/status/changed',params:{threadId:native,status:{type:'idle'}}}));}
  await expect(page.getByText('Context compaction complete',{exact:true})).toBeVisible();await expect(page.getByText('Context 40K | 6%',{exact:true})).toBeVisible();await page.screenshot({path:testInfo.outputPath('compaction-completed.png')});
  await expect(compressing).toBeHidden();
  await expect(monitor.getByText('Context compaction complete',{exact:true})).toBeHidden();
  await monitor.close();
  const drain=[...queued];queued=[];for(const [index,q] of drain.entries()){inputs.push(q);for(const client of wss.clients){client.send(JSON.stringify({method:'turn/started',params:{threadId:native,turn:{id:`queue-turn-${index}`,status:'inProgress'}}}));client.send(JSON.stringify({method:'item/completed',params:{threadId:native,turnId:`queue-turn-${index}`,item:{id:`queue-user-${index}`,type:'userMessage',clientId:q.clientUserMessageId,content:q.input}}}));client.send(JSON.stringify({method:'turn/completed',params:{threadId:native,turn:{id:`queue-turn-${index}`,status:'completed'}}}));client.send(JSON.stringify({method:'thread/queue/changed',params:{threadId:native}}));}}await expect(page.getByText('排队中',{exact:true})).toHaveCount(0);for(const text of ['排队消息一','排队消息二'])await expect(page.getByText(text,{exact:true})).toHaveCount(1);


  const progress=page.getByRole('region',{name:'codex 进展'});await expect(progress.locator('.session-chat-progress-entry')).toHaveCount(3);expect((await progress.boundingBox())!.height).toBeLessThan(210);await page.screenshot({path:testInfo.outputPath('compact-progress-controls.png')});
  await modelSelect.selectOption(modelKey('model-b'));await expect(strength).toHaveValue('low');await strength.selectOption('medium');await expect(page.getByText('已应用',{exact:true})).toBeVisible();expect(model).toBe('model-b');expect(effort).toBe('medium');expect(inputs).toHaveLength(2);
  await expect(page.getByRole('button',{name:'Details',exact:true})).toBeInViewport({ratio:1});
  await expect(page.getByRole('button',{name:'Refresh session status'})).toBeInViewport({ratio:1});
  await page.getByRole('button',{name:'Details',exact:true}).click();const details=page.getByRole('dialog',{name:'会话详情'});await expect(details.getByRole('rowheader',{name:'当前模型'}).locator('..')).toContainText('model-b');await expect(details.getByRole('rowheader',{name:'总量 Token',exact:true}).locator('..')).toContainText('14,400');await details.getByRole('tab',{name:'会话详情'}).click();await details.getByRole('combobox',{name:'agent 用量统计维度'}).selectOption('model');await expect(details.getByRole('table',{name:'agent 用量'})).toContainText('model-a');await details.getByRole('tab',{name:'概览'}).click();await page.screenshot({path:testInfo.outputPath('session-details.png')});await page.keyboard.press('Escape');
  await expect(page.getByRole('button',{name:'压缩',exact:true})).toBeEnabled();expect(methods.filter(method=>method==='account/rateLimits/read')).toHaveLength(0);
  await page.getByRole('button',{name:'Details',exact:true}).click();await expect(details.getByRole('row',{name:/缓存命中率/})).toContainText('95.0%');await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:testInfo.outputPath('session-details-mobile.png')});await page.keyboard.press('Escape');await page.setViewportSize({width:1280,height:720});await page.request.put('/api/settings',{data:{settings:{app_theme:'dark'}}});await page.reload();await page.getByRole('button',{name:'Details',exact:true}).click();await expect(details.getByRole('row',{name:/缓存命中率/})).toContainText('95.0%');await page.screenshot({path:testInfo.outputPath('session-details-dark.png')});await page.keyboard.press('Escape');await page.request.put('/api/settings',{data:{settings:{app_theme:'light'}}});await page.reload();
  for(const client of wss.clients){client.send(JSON.stringify({method:'turn/started',params:{threadId:native,turn:{id:'report-turn',status:'inProgress'}}}));client.send(JSON.stringify({method:'item/completed',params:{threadId:native,turnId:'report-turn',item:{id:'report-answer',type:'agentMessage',phase:'final_answer',text:'报告已完成：[查看审查报告](REPORT.md)'}}}));client.send(JSON.stringify({method:'turn/completed',params:{threadId:native,turn:{id:'report-turn',status:'completed'}}}));}
  await input.fill('这里的检查结果需要补充依据。');await page.getByRole('link',{name:'查看审查报告'}).click();const modal=page.getByRole('dialog',{name:'文件预览 · REPORT.md'});await expect(modal.getByRole('heading',{name:'审查报告',exact:true})).toBeVisible();
  await expect(modal.getByRole('img',{name:'Mermaid 图表'})).toBeVisible();expect(await modal.getByRole('img',{name:'Mermaid 图表'}).evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBeGreaterThan(50);
  const reader=modal.locator('.markdown-preview').locator('..');await reader.evaluate(node=>{node.scrollTop=240;});const before=await reader.evaluate(node=>node.scrollTop);await modal.getByRole('button',{name:'显示到侧边'}).click();const side=page.getByRole('complementary',{name:'文件预览 · REPORT.md'});await expect(side).toBeVisible();await expect(page.getByRole('dialog')).toHaveCount(0);await expect(input).toHaveText('这里的检查结果需要补充依据。');expect((await input.boundingBox())!.x+(await input.boundingBox())!.width).toBeLessThanOrEqual((await side.boundingBox())!.x);expect(await side.locator('.markdown-preview').locator('..').evaluate(node=>node.scrollTop)).toBe(before);
  await input.fill('边看文件边反馈：这里的检查结果需要补充依据。');await page.screenshot({path:testInfo.outputPath('file-docked-feedback.png')});await page.getByRole('button',{name:'发送消息',exact:true}).click();await expect.poll(()=>inputs.length).toBe(3);expect(inputs[2]).not.toHaveProperty('model');expect(inputs[2]).not.toHaveProperty('effort');await expect(page.getByRole('region',{name:'会话对话'}).getByText('已收到文件反馈。',{exact:true})).toBeVisible();await expect(side).toBeVisible();
  await side.getByRole('button',{name:'居中显示'}).click();await expect(modal).toBeVisible();expect(await modal.locator('.markdown-preview').locator('..').evaluate(node=>node.scrollTop)).toBe(before);await page.keyboard.press('Escape');await expect(modal).toHaveCount(0);await expect(modelSelect).toHaveValue(modelKey('model-b'));
  const batch=page.getByRole('complementary',{name:'批量待发内容'}),mode=page.getByRole('combobox',{name:'发送模式'});
  await mode.selectOption('batch');await expect(batch).toHaveCount(0);
  await input.fill('按需显示的批量内容');await input.press('Enter');await expect(batch).toBeVisible();
  const divider=batch.getByRole('separator',{name:'调整批量待发区宽度'});const original=Number(await divider.getAttribute('aria-valuenow')),box=await divider.boundingBox();
  await page.mouse.move(box!.x+box!.width/2,box!.y+box!.height/2);await page.mouse.down();await page.mouse.move(box!.x+box!.width/2-100,box!.y+box!.height/2,{steps:10});await page.mouse.up();
  const wider=Number(await divider.getAttribute('aria-valuenow'));expect(wider).toBeGreaterThan(original+90);expect(Math.abs((await batch.boundingBox())!.width-wider)).toBeLessThan(2);
  await page.reload();await expect(divider).toHaveAttribute('aria-valuenow',String(wider));
  await page.setViewportSize({width:390,height:844});await expect(divider).not.toBeVisible();await expect(batch).toBeVisible();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('batch-mobile.png')});
  await page.setViewportSize({width:1280,height:720});await expect(divider).toHaveAttribute('aria-valuenow',String(wider));
  await page.screenshot({path:testInfo.outputPath('batch-resized.png')});
  await batch.getByRole('button',{name:'删除第 1 条消息'}).click();await expect(batch).toHaveCount(0);
  await input.fill('请确认');await input.press('Enter');await expect(divider).toHaveAttribute('aria-valuenow',String(wider));
  await batch.getByRole('button',{name:'发送批量内容',exact:true}).click();await expect.poll(()=>inputs.length).toBe(4);await expect(batch).toHaveCount(0);await expect(mode).toHaveValue('batch');
  const sentBatch=page.getByRole('button',{name:/批量消息.*请确认/});
  const longBatchText='长批量消息摘要需要使用时间戳前的全部可用空间。'.repeat(24);
  await input.fill(longBatchText);await input.press('Enter');
  await input.fill('补充第二条');await input.press('Enter');
  await batch.getByRole('button',{name:'发送批量内容',exact:true}).click();
  await expect.poll(()=>inputs.length).toBe(5);
  const longBatch=page.getByRole('button',{name:/^批量消息.*长批量消息摘要/});
  for(const width of [1920,1280,390]){
   await page.setViewportSize({width,height:844});
   await expect(sentBatch).toBeVisible();
   await expect(longBatch).toBeVisible();
   const shortRow=(await sentBatch.locator('xpath=ancestor::article').boundingBox())!;
   const longRow=longBatch.locator('xpath=ancestor::article');
   const longBounds=(await longRow.boundingBox())!;
   expect(Math.abs(shortRow.width-longBounds.width)).toBeLessThan(1);
   expect(Math.abs(shortRow.x-longBounds.x)).toBeLessThan(1);
   const {contentWidth, overflow} = await longRow.evaluate(row => {
    const parent = row.closest<HTMLElement>('.session-chat-feed')!;
    const style = getComputedStyle(parent);
    return {
     contentWidth: parent.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
     overflow: row.scrollWidth - row.clientWidth,
    };
   });
   if(width > 390) {
    // Desktop cards have a 35rem minimum within the 85% user bubble cap.
    const rem = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize));
    const expectedWidth = Math.min(contentWidth * .85, Math.max(contentWidth / 2, 35 * rem));
    expect(Math.abs(longBounds.width - expectedWidth)).toBeLessThan(1);
   }
   expect(overflow).toBeLessThanOrEqual(1);
   for(const card of [sentBatch,longBatch]){
    const article=card.locator('xpath=ancestor::article');
    const timestamp=article.locator('.session-chat-message-meta time');
    const rightGap=await article.evaluate(row=>{
     const feed=row.closest('.session-chat-feed')!;
     return feed.getBoundingClientRect().right-row.querySelector('.session-chat-message-meta')!.getBoundingClientRect().right;
    });
    expect(Math.abs(rightGap)).toBeLessThan(1);
    await expect(timestamp).toHaveCount(0);
    if(width>390){
     const button=(await card.boundingBox())!;
     const metadata=(await article.locator('.session-chat-message-meta').boundingBox())!;
     const gap=metadata.x-button.x-button.width;
     expect(gap).toBeGreaterThanOrEqual(0);
     expect(gap).toBeLessThanOrEqual(12);
     expect(Math.abs(metadata.y+metadata.height/2-button.y-button.height/2)).toBeLessThan(2);
    }
   }
   const title=(await sentBatch.getByText('批量消息',{exact:false}).boundingBox())!;
   const preview=(await sentBatch.getByText('请确认',{exact:true}).boundingBox())!;
   expect(Math.abs(title.y + title.height/2 - preview.y - preview.height/2)).toBeLessThan(2);
   expect(preview.width).toBeGreaterThan(20);
   await longRow.scrollIntoViewIfNeeded();
   const first=(await sentBatch.locator('xpath=ancestor::article').boundingBox())!;
   const last=(await longRow.boundingBox())!;
   if(first.y>=0&&last.y+last.height<=844){
    await page.screenshot({path:testInfo.outputPath(`batch-equal-width-${width}.png`),clip:{
     x:first.x-6,y:first.y-6,width:first.width+12,height:last.y+last.height-first.y+12,
    }});
   }
  }
  await sentBatch.click();
  const sentDetails=page.getByRole('dialog',{name:'批量消息 · 1 条'});
  await expect(sentDetails).toContainText('请确认');
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:1280,height:720});
  await mode.selectOption('immediate');
  await page.route(`**/api/sessions/${session.id}/input-check`,route=>route.fulfill({json:{enabled:true,needs_confirmation:false,matched:false,native_id:native,can_new:true,can_compact:true,token:'fixture',context_tokens:1000,context_window:40000,context_percent:2.5,idle_minutes:0,observed_at:null}}));
  let releaseBrief!:()=>void;
  const preparingBrief=new Promise<void>(resolve=>{releaseBrief=resolve;});
  await page.route(`**/api/sessions/${session.id}/conversation/brief?*`,async route=>{
    await preparingBrief;
    await route.fulfill({json:{prefix:''}});
  });
  try{
    workTurn='brief-work';working=true;
    appendFileSync(log,record('event_msg',{type:'task_started',turn_id:workTurn}));
    for(const client of wss.clients)client.send(JSON.stringify({method:'turn/started',params:{threadId:native,turn:{id:workTurn,status:'inProgress'}}}));
    await expect(page.getByRole('button',{name:'停止当前执行',exact:true})).toBeEnabled();
    await input.fill('尚未发送的草稿');await page.getByRole('button',{name:'简要压缩',exact:true}).click();
    await expect.poll(()=>methods.filter(method=>method==='turn/interrupt').length).toBe(3);
    await expect(page.getByText('正在整理已有对话记录…')).toBeVisible();
    await expect(page.getByRole('separator',{name:'正在简要压缩…'})).toBeVisible();
    await expect(page.getByRole('dialog',{name:'简要压缩设置'})).toHaveCount(0);
    await page.getByRole('button',{name:'取消后续发送'}).click();
    await expect(input).toHaveText('尚未发送的草稿');
  }finally{releaseBrief();}
  await page.unroute(`**/api/sessions/${session.id}/input-check`);
  // Browser replacement contract; runtime preparation/rollback is exercised by
  // conversation-new.test.ts against the real manager lifecycle.
  const nextNative='019ff001-5656-7565-8565-565656565656';writeFileSync(join(directory,`rollout-${nextNative}.jsonl`),record('session_meta',{id:nextNative}));
  const editorTop=(await input.boundingBox())!.y;
  const area=await page.locator('.session-chat-scroll:visible').elementHandle();
  let releaseArchive!:()=>void;
  const archiveGate=new Promise<void>(resolve=>{releaseArchive=resolve;});
  await page.route(`**/api/sessions/${session.id}/conversation/archive?expected_native_id=${nextNative}`,async route=>{
    await archiveGate;
    await route.fulfill({json:{state:'ready',before:null,rows:[
      {kind:'final',id:'answer',text:'已收到文件反馈。',timestamp:null},
      {kind:'new',id:'end-1',duration_ms:1234,timestamp:'2026-11-20T09:01:00Z',usage:{
        before_tokens:120000,after_tokens:null,total_tokens:320000,complete:true,
        tokens:{total_tokens:320000,input_tokens:300000,cached_input_tokens:255000,output_tokens:20000,reasoning_output_tokens:5000},
        requests:77,tool_calls:76,costs:[{amount:50,unit:'credits',complete:true,breakdown:{input:20,cache:10,output:20,reasoning:5}}],
        estimated_quota_percent:0.12}},
    ]}});
  });
  const archiveRequest=page.waitForRequest(req=>req.url().includes('conversation/archive?expected_native_id='+nextNative));
  let finishNewSession!:()=>void;
  const creating=new Promise<void>(resolve=>{finishNewSession=resolve;});
  await page.route(`**/api/sessions/${session.id}/new-conversation`,async route=>{
    await creating;
    const db=new Database(join(root,'agentmanager.db'));
    try{
      db.prepare("UPDATE sessions SET codex_session_id=?,task='新会话' WHERE id=?").run(nextNative,session.id);
      const row=db.prepare('SELECT * FROM sessions WHERE id=?').get(session.id);
      await route.fulfill({json:{ok:true,session:row,previous_conversation_deletion:'pending'}});
    }finally{db.close();}
  });
  try{
    await input.fill('新会话中的未发送草稿');
    await page.getByRole('button',{name:'新开',exact:true}).click();
    await expect(page.getByRole('dialog',{name:'在当前 agent 新开会话'})).toHaveCount(0);
    await expect(page.getByText('正在新开会话…',{exact:true})).toBeVisible();
    await expect(input).toHaveText('新会话中的未发送草稿');
    await expect(page.getByRole('button',{name:'发送消息',exact:true})).toBeDisabled();
  }finally{finishNewSession();}
  try{
    await archiveRequest;
    await expect(page.locator('.session-chat-feed a').filter({hasText:'查看审查报告'})).toBeVisible();
    await expect(page.getByText(/Loading conversation|还没有对话记录/)).toHaveCount(0);
    expect(await area!.evaluate(el=>el.isConnected)).toBe(true);
    expect((await input.boundingBox())!.y).toBeCloseTo(editorTop,0);
  }finally{releaseArchive();}
  const boundary=page.getByRole('separator',{name:'新开会话'});
  await expect(boundary).toContainText('120,000 → — Token');
  const nextLog=join(directory,`rollout-${nextNative}.jsonl`);
  const receipt=(id:string,input:number)=>record('token_usage_record',{thread_id:nextNative,turn_id:'fresh',response_id:id,
    usage:{input_tokens:input,cached_input_tokens:0,output_tokens:20,reasoning_output_tokens:0,total_tokens:input+20}});
  appendFileSync(nextLog,record('event_msg',{type:'task_started',turn_id:'fresh'})+receipt('first',4200));
  await expect(boundary).toContainText('120,000 → 4,200 Token');
  appendFileSync(nextLog,receipt('second',8600));
  await expect.poll(async()=>{
    const response=await page.request.get(`/api/sessions/${session.id}/conversation/metadata`);
    return (await response.json()).metadata?.summary?.totals?.requests;
  }).toBe(2);
  await expect(boundary).toContainText('120,000 → 4,200 Token');
  await expect(boundary).toContainText('1.23 秒');
  await expect(boundary).toContainText('0.12%');
  await expect(page.getByRole('link',{name:'查看审查报告'})).toHaveCount(0);
  for(const width of [1280,390]){
    await page.setViewportSize({width,height:800});
    await expect(boundary).toBeVisible();
    expect(await boundary.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    const before=await boundary.boundingBox();
    const trigger=boundary.getByRole('button',{name:'查看本段用量明细'});
    if(width===390)await trigger.click();
    else await trigger.hover();
    const tooltip=page.getByRole('tooltip').filter({hasText:'本段用量'});
    await expect(tooltip).toContainText('85%');
    await expect(tooltip).toContainText('77 轮请求');
    await expect(tooltip.getByRole('row').filter({hasText:'未缓存输入'})).toContainText('0.80');
    const bounds=(await tooltip.boundingBox())!;
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x+bounds.width).toBeLessThanOrEqual(width);
    expect(await tooltip.evaluate(node=>node.scrollWidth<=node.clientWidth)).toBe(true);
    expect(await boundary.boundingBox()).toEqual(before);
    await page.locator('.session-chat:visible').screenshot({path:testInfo.outputPath('segment-'+width+'.png')});
    await page.keyboard.press('Escape');
    await expect(tooltip).toHaveCount(0);
    await page.locator('.session-chat:visible').screenshot({path:testInfo.outputPath('switch-'+width+'.png')});
  }
  await expect(input).toHaveText('新会话中的未发送草稿');
  await page.getByRole('button',{name:'发送选项',exact:true}).click();
  await expect(page.getByRole('button',{name:'新开',exact:true})).toBeVisible();
  expect(inputs).toHaveLength(5);
 }finally {try{if(sessionId)await page.request.delete(`/api/sessions/${sessionId}`,{timeout:5000}).catch(()=>{});}finally{for(const client of wss.clients)client.terminate();await new Promise<void>(r=>wss.close(()=>r()));await new Promise<void>(r=>server.close(()=>r()));}}
});

import {seedConversation} from './session-fixture';
import { backFromChat, touchScreen } from './phone-touch';
import {expect,test} from '@playwright/test';
import {createServer} from 'node:http';
import {createRequire} from 'node:module';
import {mkdirSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
import {crc32} from 'node:zlib';

test.use({hasTouch:true});

test('renders each native delta before the item completes and keeps one progress bubble',async({page},info)=>{
 const root=join(process.cwd(),'.test-data/e2e'),require=createRequire(import.meta.url),{WebSocketServer}=require('../server/node_modules/ws'),Database=require('../server/node_modules/better-sqlite3'),server=createServer(),wss=new WebSocketServer({server});
 const native=`019ff001-1234-7234-8234-123456789ab${info.retry}`,submitted:any[]=[];let nativeActive=false,nativeItems:any[]=[],queue:any[]=[];
 const emit=(method:string,params:unknown)=>{if(method==='turn/started')nativeActive=true;if(method==='turn/completed')nativeActive=false;for(const client of wss.clients)if(client.readyState===1)client.send(JSON.stringify({method,params}));};
 wss.on('connection',(socket:any)=>socket.on('message',(bytes:any)=>{
  const f=JSON.parse(bytes);if(!f.id||!f.method)return;
  if(f.method==='turn/start')submitted.push(f.params);
  if(f.method==='turn/steer'){socket.send(JSON.stringify({id:f.id,error:{code:-32600,message:'cannot steer a compact turn'}}));return;}
  if(f.method==='thread/queue/add'){queue.push({clientUserMessageId:f.params.clientUserMessageId,input:f.params.input});emit('thread/queue/changed',{threadId:native});}
  socket.send(JSON.stringify({id:f.id,result:f.method==='thread/read'?{thread:{status:{type:nativeActive?'active':'idle'}}}:f.method==='thread/turns/list'?{data:nativeActive?[{id:'question-turn',status:'inProgress',items:nativeItems}]:[]}:f.method==='thread/queue/list'?{data:queue}: {}}));
 }));
 await new Promise<void>(resolve=>server.listen(join(root,'codex.sock'),resolve));let sessionId:string|undefined;
 try{
  const auth=await(await page.request.get('/api/auth/status')).json();expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
  const path=join(root,`streaming-project-${info.retry}`),logs=join(root,'home/.codex/sessions');mkdirSync(path,{recursive:true});mkdirSync(logs,{recursive:true});writeFileSync(join(logs,`rollout-${native}.jsonl`),JSON.stringify({type:'event_msg',timestamp:new Date(Date.now()-10000).toISOString(),payload:{type:'task_complete',turn_id:'prior',last_agent_message:'等待开始。'}})+'\n');
  const {project}=await(await page.request.post('/api/projects',{data:{name:'逐段流式回归',path}})).json(),{session}=await(await seedConversation(page, project.id)).json();sessionId=session.id;const db=new Database(join(root,'agentmanager.db'));try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,session.id);}finally{db.close();}
  await page.request.put('/api/settings',{data:{settings:{app_theme:'light',statusline_prompted:'true'}}});await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'逐段流式回归'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
  await page.route(`**/api/sessions/${session.id}/controls`,async route=>{
    const response=await route.fetch();
    await route.fulfill({response,json:{...await response.json(),
      usage:{window:258400,last:{total_tokens:129200},total:{total_tokens:1850000}}}});
  });
  await page.route('**/api/sessions/*/conversation/usage-report?*',route=>{
    const query=JSON.parse(new URL(route.request().url()).searchParams.get('query')!);
    if(query.view!=='total'||query.timezone!=='Asia/Shanghai'||!query.from||query.to!==query.from)return route.continue();
    return route.fulfill({json:{report:{rows:[{usage:{requests:58,complete:true,tokens:{total_tokens:3850000},
      costs:[{amount:162.5,unit:'credits',complete:true}]}}],next_offset:null}}});
  });
  const accounts=[
    {id:'account:other',name:'无关账号',enabled:true,auth_mode:'account',kind:'account'},
    {id:'native',name:'研发账号',enabled:true,auth_mode:'account',kind:'account'},
  ];
  await page.route('**/api/codex/environments',route=>route.fulfill({json:{environments:accounts}}));
  await page.route(`**/api/sessions/${session.id}/environments`,route=>route.fulfill({json:{current:'native',environments:accounts}}));
  const resetsAt=Math.floor(Date.now()/1000)+86400;
  await page.route('**/api/codex/environments/*/quota',route=>route.fulfill({json:{quota:{
    ...(route.request().url().includes('native')?{remainingPercent:73,usedPercent:27,resetsAt}:{remainingPercent:45}),
    checkedAt:new Date().toISOString(),
  }}}));
  await page.route('**/api/codex/environments/native/insights?view=cycle&limit=1',route=>route.fulfill({json:{usage:{
    cycle:{reset_at:new Date(resetsAt*1000).toISOString(),used_percent:27},
    rows:[{estimated_usd:609.12,actual_quota:27}],
  }}}));
  let connections=0;
  page.on('websocket',socket=>{
    if(new URL(socket.url()).pathname.endsWith('/conversation/stream')) connections++;
  });
  await page.route('**/conversation/archive?*',route=>route.fulfill({json:{state:'ready',before:null,rows:[
    {id:'old-handoff',kind:'user',timestamp:'2026-11-01T05:35:00Z',text:'[Agent Manager handoff · source_tab_id=dev-1 · message_id=98765432-abcd-4567-8123-123456789abc]\n已完成部署，仅通知。'},
    {id:'old-input',kind:'user',timestamp:null,text:'归档前的提问'},
    {id:'old-reply',kind:'final',timestamp:null,text:'归档前的答复'},
    {id:'old-end',kind:'brief',timestamp:null},
  ]}}));
  const desktop = page.viewportSize()!;
  await page.setViewportSize({width:390, height:844});
  await page.addInitScript(()=>Object.defineProperty(navigator,'standalone',{configurable:true,value:true}));
  await page.goto('/');
  const groups=page.getByRole('list',{name:'我的项目'});
  await groups.getByRole('button',{name:project.name,exact:true}).tap();
  await groups.getByRole('list',{name:project.name+'的 agent'}).getByRole('button',{name:/逐段流式回归/}).first().tap();
  const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});await expect(chat.getByText('等待开始。',{exact:true})).toBeVisible();await expect(chat.locator('.session-chat-live-label[data-state=connected]')).toBeAttached();const editor = chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
  await expect(chat.locator('.session-chat-message-statistics:visible,.session-chat-boundary:visible,.conversation-brief-context:visible,.conversation-status-metrics:visible')).toHaveCount(0,{timeout:2000});
  await expect.soft(chat.locator('.session-chat-quote-action svg:visible')).toHaveCount(0,{timeout:700});
  await expect(chat.getByRole('button',{name:'复制Agent 回复'}).first()).toBeVisible();
  const today=chat.getByLabel('当前 agent 今日用量');
  const context=chat.getByLabel('当前会话上下文窗口');
  await expect(context).toHaveText('258.4K (50%)');
  await expect(today).toContainText('3.9M');
  await expect(today).not.toContainText(/今日|Token|预估/);
  await expect(today).toContainText('6.50');
  await expect(today).toContainText('58 次');
  await page.screenshot({path:info.outputPath('agent-daily.png')});
  const ime=await page.context().newCDPSession(page);
  try {
    await page.evaluate(()=>document.documentElement.setAttribute('data-theme','midnight'));
    await editor.tap();
    await page.keyboard.insertText('保留草稿');
    await ime.send('Input.imeSetComposition',{text:'xiao lian',selectionStart:9,selectionEnd:9});
    await expect(editor).toHaveText('保留草稿xiao lian');
    await expect(editor).toBeFocused();
    await expect(chat.getByRole('group',{name:'拼音候选'})).toHaveCount(0);
    await ime.send('Input.insertText',{text:'小莲'});
    await expect(editor).toHaveText('保留草稿小莲');
    expect(submitted).toHaveLength(0);
    await editor.fill('');
    await editor.blur();
    await page.evaluate(()=>document.documentElement.setAttribute('data-theme','light'));
  } finally {await ime.detach();}
  const replyTarget=chat.getByText('等待开始。',{exact:true});
  const finger=touchScreen(page);
  const rect=(await replyTarget.boundingBox())!;
  const y=rect.y+rect.height/2;
  const x=rect.x+rect.width-4;
  await finger.start([x,y]);
  await finger.move([x-35,y]);
  const indicator=page.locator('.phone-quote-indicator');
  await expect(indicator.locator('svg')).toBeVisible();
  await expect(page.locator('.workspace-app-layout')).toHaveAttribute('data-quoting','drag');
  await page.screenshot({path:info.outputPath('quote-drag.png')});
  await finger.move([x-86,y]);
  await expect(page.locator('.workspace-app-layout')).toHaveAttribute('data-quoting','ready');
  await expect(page.locator('.workspace-root')).not.toHaveAttribute('data-swipe','');
  await page.screenshot({path:info.outputPath('quote-ready.png')});
  await finger.end();
  await expect(indicator).toBeHidden();
  await finger.detach();
  const quote=chat.getByRole('group',{name:'待发送引用'});
  await expect(quote).toContainText('等待开始。',{timeout:1800});
  await expect(editor).toBeFocused();
  // A Home Screen keyboard can zoom and pan the page while resizing.
  await page.evaluate(()=>{
    document.documentElement.style.setProperty('--app-font-size','14px');
    const v=window.visualViewport!;
    for(const [key,value] of Object.entries({height:333,width:365,offsetTop:118,offsetLeft:14,scale:1.067})){
      Object.defineProperty(v,key,{configurable:true,value});
    }
    v.dispatchEvent(new Event('resize'));
    v.dispatchEvent(new Event('scroll'));
  });
  await expect.soft.poll(()=>editor.evaluate(el=>parseFloat(getComputedStyle(el).fontSize)),{timeout:600}).toBeGreaterThanOrEqual(16);
  const compose=editor.locator('xpath=ancestor::form[1]');
  await expect.soft.poll(async()=>{
    const box=(await compose.boundingBox())!;
    return box.y+box.height;
  },{timeout:900}).toBeLessThanOrEqual(451);
  await expect.soft.poll(async()=>(await page.locator('.workspace-header').boundingBox())!.y,{timeout:600}).toBeGreaterThanOrEqual(118);
  const send=chat.getByRole('button',{name:'发送消息',exact:true});
  const sendBox=(await send.boundingBox())!;
  expect.soft(sendBox.x+sendBox.width).toBeLessThanOrEqual(379);
  await editor.fill('保留这条草稿');
  await page.screenshot({path:info.outputPath('keyboard.png'),clip:{x:14,y:118,width:365,height:333}});
  await page.evaluate(()=>{
    const v=window.visualViewport!;
    for(const key of ['height','width','offsetTop','offsetLeft','scale'])Reflect.deleteProperty(v,key);
    document.documentElement.style.removeProperty('--app-font-size');
    v.dispatchEvent(new Event('resize'));
  });

  await page.screenshot({path:info.outputPath('phone-quote.png')});
  await quote.getByRole('button',{name:'移除引用'}).tap();
  await expect(editor).toHaveText('保留这条草稿');
  await expect(quote).toHaveCount(0);
  const handoff=chat.getByRole('button',{name:'交接消息',exact:true});
  await expect(handoff).toBeInViewport();
  await expect(chat).not.toContainText(/source_tab_id|message_id|已完成部署/);
  await page.screenshot({path:info.outputPath('phone-handoff.png')});
  await handoff.tap();
  const detail=page.getByRole('dialog',{name:'交接消息'});
  await expect(detail).toContainText('已完成部署，仅通知。');
  await expect(detail).not.toContainText(/Agent Manager handoff|source_tab_id|message_id/);
  await detail.getByRole('button',{name:/关闭/}).tap();
  await expect(detail).not.toBeVisible();
  const archiveTouch=touchScreen(page);
  try {
    for (const text of ['归档前的提问','归档前的答复']) {
      const target=chat.getByText(text,{exact:true});
      await expect(target).toBeInViewport();
      const box=(await target.boundingBox())!;
      const x=box.x+box.width*0.8, y=box.y+box.height/2;
      await archiveTouch.start([x,y]);
      await archiveTouch.move([x-75,y]);
      await expect(page.locator('.workspace-app-layout')).toHaveAttribute('data-quoting','ready',{timeout:1800});
      await archiveTouch.end();
      await expect(quote).toContainText(text);
      await expect(editor).toBeFocused();
      await quote.getByRole('button',{name:'移除引用'}).tap();
      await expect(editor).toHaveText('保留这条草稿');
    }
  } finally { await archiveTouch.detach(); }
  // A manual Web app update must not send or discard an unsent draft.
  await editor.blur();
  await backFromChat(page);
  await page.getByRole('navigation',{name:'手机主导航'}).getByRole('button',{name:'我的'}).tap();
  await page.getByRole('button',{name:'刷新应用',exact:true}).tap({timeout:2000});
  await groups.getByRole('button',{name:project.name,exact:true}).tap();
  await groups.getByRole('list',{name:project.name+'的 agent'}).getByRole('button',{name:/逐段流式回归/}).first().tap();
  await expect(editor).toHaveText('保留这条草稿');
  await expect(chat.locator('.session-chat-live-label[data-state=connected]')).toBeAttached();
  expect(submitted).toHaveLength(0);
  await editor.fill('');
  const form=editor.locator('xpath=ancestor::form[1]');
  expect.soft((await form.boundingBox())!.height).toBeLessThanOrEqual(80);
  expect.soft((await editor.boundingBox())!.width).toBeGreaterThan(330);
  await expect(chat.getByRole('button',{name:/语音输入|麦克风/})).toHaveCount(0);
  expect(submitted).toHaveLength(0);
  await editor.fill('');
  expect((await editor.boundingBox())!.height).toBeLessThanOrEqual(27);
  await expect(chat.getByText('账号用量',{exact:true})).toBeHidden();
  await expect(chat.locator('.conversation-reading-toolbar')).toBeHidden({timeout:1500});
  const bar=page.locator('.workspace-mobile-bar');
  await expect(bar).not.toContainText('本机默认 Codex');
  await expect(bar).not.toContainText('73%');
  const remaining=chat.getByRole('button',{name:/当前会话剩余额度或余额 73%/});
  await expect(remaining).toBeInViewport({ratio:1});
  const accountName = chat.locator('.phone-account-choice > span');
  await expect(accountName).toHaveText('研发账号');
  await expect(accountName).toBeVisible();
  await expect(remaining).toHaveText('73% (22.56)');
  await expect(chat.locator('.phone-account-choice select')).toHaveValue('native');
  await expect(bar).not.toContainText('研发账号');
  await expect(remaining).not.toContainText('无关账号');
  await expect(remaining).toHaveCSS('font-weight', '600');
  await expect(context).toHaveCSS('font-weight', '600');
  await expect(accountName).toHaveCSS('font-weight', '400');
  expect(await today.locator('strong,b,em').evaluateAll(items => items.map(el => getComputedStyle(el).fontWeight))).toEqual(['600','600','600']);
  await page.setViewportSize({ width: 320, height: 844 });
  await expect(remaining.getByText('73% (22.56)')).toBeInViewport({ratio:1});
  expect(await today.evaluate(el=>el.parentElement!.scrollWidth-el.parentElement!.clientWidth)).toBe(0);
  await expect(context).toBeInViewport({ratio:1});
  expect((await today.boundingBox())!.height).toBeLessThanOrEqual(20);
  await chat.locator('.session-chat-composer').screenshot({path:info.outputPath('balance-320.png')});
  await page.setViewportSize({ width: 390, height: 844 });
  const quotaBox=(await remaining.boundingBox())!,usageBox=(await today.boundingBox())!;
  expect(Math.abs(quotaBox.y+quotaBox.height/2-usageBox.y-usageBox.height/2)).toBeLessThan(3);
  expect(quotaBox.x+quotaBox.width).toBeLessThanOrEqual(usageBox.x);
  expect(await today.locator('strong,b,em').evaluateAll(items=>new Set(items.map(el=>getComputedStyle(el).color)).size)).toBe(3);
  await chat.locator('.session-chat-composer').screenshot({path:info.outputPath('balance-footer.png')});
  await expect(bar).not.toContainText('无关账号');
  await page.screenshot({path:info.outputPath('phone-compose.png')});
  const photo = chat.getByRole('button',{name:'添加图片', exact:true});
  await expect(photo).toBeInViewport({ratio:1});
  for (const button of [photo, send]) {
    const metrics=await button.evaluate(el=>{
      const style=getComputedStyle(el);
      const box=el.getBoundingClientRect();
      return {
        width:box.width, height:box.height,
        circle:box.width - (style.backgroundClip==='padding-box'
          ? parseFloat(style.borderLeftWidth)+parseFloat(style.borderRightWidth) : 0),
        icon:el.querySelector('svg')!.getBoundingClientRect().width,
      };
    });
    expect(metrics.width).toBeGreaterThanOrEqual(44);
    expect(metrics.height).toBeGreaterThanOrEqual(44);
    expect.soft(metrics.circle).toBeLessThanOrEqual(34);
    expect.soft(metrics.icon).toBeLessThanOrEqual(button===photo ? 18 : 16);
  }
  const choosing = page.waitForEvent('filechooser');
  expect((await photo.boundingBox())!.y).toBeGreaterThan((await editor.boundingBox())!.y);
  await expect(chat.getByRole('button',{name:/发送选项|批量发送|优化当前输入/})).toHaveCount(0);
  await expect(chat.locator('.conversation-controls-wrap, .session-chat-controls-slot')).toHaveCount(0);
  // The clear margin around the visible circle is also a tap target.
  await photo.tap({position:{x:3,y:22}});
  const imageData=await page.evaluate(()=>{
    const canvas=document.createElement('canvas');
    canvas.width=240;
    canvas.height=240;
    const ctx=canvas.getContext('2d')!;
    ctx.fillStyle='#a2d4fa';
    ctx.fillRect(0,0,240,240);
    ctx.fillStyle='#ffdf94';
    ctx.beginPath();
    ctx.arc(168,62,32,0,2*Math.PI);
    ctx.fill();
    ctx.fillStyle='#287873';
    ctx.beginPath();
    ctx.moveTo(0,155);
    ctx.lineTo(76,84);
    ctx.lineTo(158,164);
    ctx.lineTo(212,120);
    ctx.lineTo(240,148);
    ctx.lineTo(240,240);
    ctx.lineTo(0,240);
    ctx.fill();
    return canvas.toDataURL().split(',')[1];
  });
  await (await choosing).setFiles({name:'preview.png', mimeType:'image/png',buffer:Buffer.from(imageData,'base64')});
  const thumb = editor.getByRole('button',{name:'预览待发送图片 preview.png'});
  await expect(thumb).toHaveAttribute('data-status','ready');
  await expect(thumb).toHaveAttribute('data-thumbnail','true');
  await expect(thumb).toHaveText('',{timeout:700});
  await expect.poll(()=>thumb.evaluate(el=>getComputedStyle(el,'::before').backgroundImage)).toContain('blob:');
  expect((await thumb.boundingBox())!.width).toBeLessThanOrEqual(52);
  await page.screenshot({path:info.outputPath('draft-image.png')});
  await thumb.tap();
  const draftPhoto=page.getByRole('dialog',{name:'图片预览 · preview.png',exact:true});
  await draftPhoto.getByRole('img').tap({timeout:3000});
  await expect(draftPhoto).toBeHidden({timeout:1500});
  await expect(thumb).toBeVisible();
  await editor.getByRole('button',{name:'移除附件 preview.png'}).tap();
  await expect(thumb).toHaveCount(0);
  await editor.fill('检查逐段流式输出');
  const beforeReconnect=connections;
  const draft=await editor.elementHandle();
  await page.context().setOffline(true);
  await page.evaluate(()=>{
    Object.defineProperty(document,'visibilityState',{configurable:true,value:'hidden'});
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.context().setOffline(false);
  await page.evaluate(()=>{
    Reflect.deleteProperty(document,'visibilityState');
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(()=>connections).toBeGreaterThan(beforeReconnect);
  await expect(chat.locator('.session-chat-live-label[data-state=connected]')).toBeAttached();
  expect(await draft!.evaluate(el=>el.isConnected)).toBe(true);
  await expect(editor).toHaveText('检查逐段流式输出');
  await expect(bar).toContainText('逐段流式回归');
  expect(submitted).toHaveLength(0);
  await editor.press('Enter');
  await expect(editor).toHaveText(/检查逐段流式输出\n/,{timeout:2000});
  expect(submitted).toHaveLength(0);
  await page.keyboard.insertText('请继续');
  await chat.getByRole('button',{name:'发送消息',exact:true}).click();
  // This fake engine has no threshold evidence. The input can dispatch
  // directly, and the live native events below drive the rest of the test.
  await expect.poll(()=>submitted.length).toBe(1);
  const threadId=native,turnId='work',itemId='stream-step';emit('turn/started',{threadId,turn:{id:turnId,startedAt:Date.now()/1000}});emit('item/started',{threadId,turnId,startedAtMs:Date.now(),item:{type:'agentMessage',id:itemId,phase:'commentary',text:''}});emit('item/agentMessage/delta',{threadId,turnId,itemId,delta:'第一段已经到达。'});
  const first=chat.getByText('第一段已经到达。',{exact:true});await expect(first).toBeVisible({timeout:1000});const bubble=chat.getByRole('region',{name:'codex 进展'}).locator('article');await expect(bubble).toHaveAttribute('data-streaming','true');await expect(bubble.locator('time')).toHaveCount(0);await expect(chat.getByText('第二段继续到达。',{exact:true})).toHaveCount(0);await page.screenshot({path:info.outputPath('first-delta-before-completion.png')});
  const liveSwipe = touchScreen(page);
  const textBox = (await first.boundingBox())!;
  const lineY = textBox.y + textBox.height / 2;
  try {
    await liveSwipe.start([textBox.x + 95, lineY]);
    await liveSwipe.move([textBox.x + 8, lineY]);
    await expect(page.locator('.workspace-root')).not.toHaveAttribute('data-swipe','');
    await expect(indicator).toBeHidden();
    await liveSwipe.end();
    await expect(first).toBeVisible();
    await liveSwipe.start([textBox.x + 8, lineY]);
    await liveSwipe.move([textBox.x + 60, lineY + 2]);
    await expect(page.locator('.workspace-root')).toHaveAttribute('data-swipe','',{timeout:1000});
    emit('item/agentMessage/delta',{threadId,turnId,itemId,delta:'第二段继续到达。'});await expect(chat.getByText('第一段已经到达。第二段继续到达。',{exact:true})).toBeVisible({timeout:1000});await expect(chat.getByRole('region',{name:'codex 进展'}).locator('article')).toHaveCount(1);
    await liveSwipe.move([textBox.x + 112, lineY + 3]);
    await expect.poll(async () => (await page.locator('.workspace-header').boundingBox())!.x).toBeCloseTo(104, 0);
    await liveSwipe.move([textBox.x + 9, lineY]);
    await liveSwipe.end();
    await expect(page.locator('.workspace-root')).not.toHaveAttribute('data-swipe', '');
  } finally {
    await liveSwipe.detach();
  }
  await expect(chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toBeInViewport({ratio:1});
  await page.screenshot({path:info.outputPath('phone-reply.png')});
  await page.setViewportSize(desktop);
  await expect(chat.getByRole('button',{name:'引用这条消息'}).first()).toBeVisible();
  emit('item/completed',{threadId,turnId,completedAtMs:Date.now(),item:{type:'agentMessage',id:itemId,phase:'commentary',text:'第一段已经到达。第二段继续到达。'}});await expect(bubble).toHaveAttribute('data-streaming','false');await expect(bubble.getByLabel('进展完成时间')).toBeVisible();const toolRow=chat.locator('.session-chat-live-tool');
  let dispatched=performance.now();emit('item/started',{threadId,turnId,item:{type:'commandExecution',id:'live-command',command:'npm run live-check',source:'unifiedExecStartup'}});
  await expect(toolRow).toContainText('npm run live-check',{timeout:1000});expect(performance.now()-dispatched).toBeLessThan(1000);
  // Keep RPC connected while durable statistics arrive after their text. Both
  // the completed row and active row must update without another text message.
  const metricsLog=join(logs,`rollout-${native}.jsonl`),metricRecord=(type:string,payload:unknown)=>JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n';
  const metricUsage=(total:number)=>metricRecord('event_msg',{type:'token_count',info:{total_token_usage:{total_tokens:total},last_token_usage:{input_tokens:10000,cached_input_tokens:9999,output_tokens:200,reasoning_output_tokens:50,total_tokens:10200}}});
  appendFileSync(metricsLog,metricRecord('turn_context',{turn_id:turnId,model:'gpt-6.1-sol',service_tier:'default'})+metricRecord('event_msg',{type:'task_started',turn_id:turnId})+metricRecord('response_item',{type:'message',id:itemId,role:'assistant',phase:'commentary',content:[{type:'output_text',text:'第一段已经到达。第二段继续到达。'}]})+metricUsage(10200)+metricRecord('response_item',{type:'function_call',call_id:'live-command'}));
  await expect(bubble.locator('.session-chat-message-statistics')).toContainText('10.2K (<0.01)',{timeout:1000});
  const currentStats=chat.locator('.session-chat-progress-pending .session-chat-message-statistics');
  await expect(currentStats).toContainText('— rounds | 1 call',{timeout:1000});
  dispatched=performance.now();appendFileSync(metricsLog,metricUsage(20400));
  await expect(currentStats).toContainText('10.2K (<0.01)',{timeout:1000});expect(performance.now()-dispatched).toBeLessThan(1000);
  await expect(currentStats).toContainText('1 round | 1 call');
  await expect(currentStats).not.toContainText('step ·');
  const totalCost=currentStats.getByLabel('Estimated total (USD)',{exact:true});
  const inputCost=currentStats.getByLabel('Estimated uncached input (USD)',{exact:true});
  await expect(totalCost).toHaveCSS('font-weight','700');
  await expect(totalCost).toHaveCSS('color','rgb(220, 38, 38)');
  await expect(inputCost).toHaveCSS('color','rgb(126, 34, 206)');
  await expect(currentStats.locator('.session-chat-tool-counts')).toHaveCSS('color','rgb(29, 78, 216)');
  const healthy=await currentStats.locator('.session-chat-cache-hit').evaluate(node=>getComputedStyle(node).color);const channels=healthy.match(/[\d.]+/g)!.map(Number);expect(channels[1]).toBeGreaterThan(channels[0]);
  await page.evaluate(()=>document.documentElement.setAttribute('data-theme','midnight'));
  await expect(totalCost).toHaveCSS('color','rgb(255, 128, 120)');
  await expect(inputCost).toHaveCSS('color','rgb(196, 161, 255)');
  await expect(currentStats.locator('.session-chat-tool-counts')).toHaveCSS('color','rgb(121, 180, 255)');
  const dark=await currentStats.locator('.session-chat-cache-hit').evaluate(node=>getComputedStyle(node).color);expect(dark.match(/[\d.]+/g)!.map(Number)[1]).toBeGreaterThan(channels[1]);
  await page.evaluate(()=>document.documentElement.setAttribute('data-theme','light'));
  await expect(bubble.locator('.session-chat-message-statistics')).toContainText('10.2K (<0.01)');

  dispatched=performance.now();emit('item/completed',{threadId,turnId,item:{type:'commandExecution',id:'live-command',command:'npm run live-check',status:'completed',aggregatedOutput:'check passed'}});
  await expect(toolRow).toContainText('完成',{timeout:1000});expect(performance.now()-dispatched).toBeLessThan(1000);
  await expect(toolRow).toContainText('npm run live-check');
  await toolRow.click();
  const toolDetails=page.getByRole('dialog',{name:'工具调用详情'});
  await expect(toolDetails.locator('header').getByText('exec_command',{exact:true})).toBeVisible();
  await expect(toolDetails.locator('header').getByText('完成',{exact:true})).toBeVisible();
  await expect(toolDetails.getByRole('region',{name:'传入参数'})).toContainText('npm run live-check');
  await expect(toolDetails.getByRole('region',{name:'输出结果'})).toContainText('check passed');
  const output=toolDetails.getByRole('region',{name:'输出结果'});
  await output.tap();
  await expect(toolDetails).toBeVisible(); // Desktop keeps explicit dismissal.
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:390,height:844});
  await toolRow.tap();
  await expect(output).toBeVisible();
  const rowPosition=await toolRow.evaluate(el=>el.getBoundingClientRect().top);
  await output.getByRole('button',{name:'复制输出结果'}).tap();
  await expect(toolDetails).toBeVisible();
  const bounds=(await output.boundingBox())!;
  const drag=touchScreen(page);
  await drag.start([bounds.x+55,bounds.y+50]);
  await drag.move([bounds.x+55,bounds.y+10]);
  await drag.end();
  await drag.detach();
  await expect(toolDetails).toBeVisible();
  await page.screenshot({path:info.outputPath('tool-detail.png')});
  await output.getByText('check passed',{exact:true}).tap();
  await expect(toolDetails).toBeHidden({timeout:1500});
  await expect(toolRow).toBeInViewport();
  await expect.poll(async()=>Math.abs((await toolRow.boundingBox())!.y-rowPosition)).toBeLessThan(3);
  await page.setViewportSize(desktop);
  emit('turn/completed',{threadId,turn:{id:turnId,status:'completed',completedAt:Date.now()/1000}});
await expect(chat.getByText('Ready for your next message',{exact:true})).toBeVisible();expect(submitted).toHaveLength(1);appendFileSync(metricsLog,metricRecord('event_msg',{type:'task_complete',turn_id:turnId}));
  // Keep the rollout unchanged while a reply waits through compaction. The
  // existing RPC stream must drive the tab state and distinguish queueing.
  const log=join(logs,`rollout-${native}.jsonl`),call='async-question',question='使用哪个测试邮箱？';
  await chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'}).fill('保留主输入框草稿');
  const questionItemId=JSON.stringify(['request_user_input_async',call,0]);
  const record=(payload:unknown,type='event_msg')=>JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n';
  appendFileSync(log,record({type:'task_started',turn_id:'question-turn'})+record({type:'item_completed',turn_id:'question-turn',item:{type:'AgentMessage',id:call,delivery:'async',questions:[{title:question,options:null}]}}));
  emit('turn/started',{threadId,turn:{id:'question-turn'}});
  await expect(page.getByTitle('有 1 个问题待回答 · Agent 仍在执行').first()).toBeVisible({timeout:1500});
  nativeItems=[{id:'compact',type:'contextCompaction',status:'inProgress'}];emit('item/started',{threadId,turnId:'question-turn',item:nativeItems[0]});
  const pending=page.getByRole('dialog',{name:/向你提问/});
  const answer=pending.getByRole('textbox',{name:question,exact:true});await answer.fill('复用现有测试邮箱');
  await answer.evaluate(element=>{
   const transfer=new DataTransfer(),png=Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9hZsEAAAAASUVORK5CYII='),value=>value.charCodeAt(0));
   transfer.items.add(new File([png],'answer-shot.png',{type:'image/png'}));transfer.items.add(new File(['answer evidence'],'answer-log.txt',{type:'text/plain'}));
   element.dispatchEvent(new ClipboardEvent('paste',{bubbles:true,cancelable:true,clipboardData:transfer}));
  });
  const ready=pending.locator('[data-attachment-id][data-status="ready"]');await expect(ready).toHaveCount(2);
  await pending.getByRole('button',{name:'稍后回答',exact:true}).click();await expect(chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toHaveText('保留主输入框草稿');await chat.getByRole('button',{name:/^待回答.*回答问题/}).click();await expect(ready).toHaveCount(2);
  await page.screenshot({path:info.outputPath('question-attachments-desktop.png')});await page.setViewportSize({width:390,height:844});expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);await page.screenshot({path:info.outputPath('question-attachments-mobile.png')});await page.setViewportSize({width:1280,height:720});
  await expect(answer).toContainText('复用现有测试邮箱');
  await expect(ready).toHaveCount(2);
  await pending.getByRole('button',{name:'提交回答',exact:true}).click();
  await expect(chat.getByText('回答已排队',{exact:true})).toBeVisible({timeout:1500});
  const queuedDot=page.getByTitle('Codex 运行中 · 回答已排队，等待接收').first();await expect(queuedDot).toBeVisible({timeout:1500});await expect(queuedDot).toHaveCSS('background-color','rgb(59, 130, 246)');
  expect(queue).toHaveLength(1);expect(queue[0].input.some((item:any)=>item.type==='localImage')).toBe(true);expect(queue[0].input[0].text).toContain('answer-log.txt');await expect(chat.getByText('已回答',{exact:true})).toHaveCount(0);
  await page.reload();await expect(chat.getByText('回答已排队',{exact:true})).toBeVisible();
  const queued=queue[0];
  queue=[];appendFileSync(log,record({type:'message',role:'user',content:[{type:'input_text',text:queued.input[0].text},...queued.input.slice(1)],internal_chat_message_metadata_passthrough:{turn_id:'question-turn'}},'response_item'));
  emit('item/completed',{threadId,turnId:'question-turn',item:{type:'userMessage',id:'reply',clientId:queued.clientUserMessageId,content:queued.input}});emit('thread/queue/changed',{threadId});
  await expect(chat.getByText('已回答',{exact:true})).toBeVisible({timeout:1500});
  emit('turn/completed',{threadId,turn:{id:'question-turn',status:'completed'}});
  await expect(page.getByTitle('Codex 本轮已结束 · 等待输入').first()).toBeVisible({timeout:1500});expect(submitted).toHaveLength(1);
 }finally{if(sessionId)await page.request.delete(`/api/sessions/${sessionId}`).catch(()=>{});for(const client of wss.clients)client.terminate();await new Promise<void>(resolve=>wss.close(()=>resolve()));await new Promise<void>(resolve=>server.close(()=>resolve()));}
});


test('shows ten consecutive Codex image views and recovers the waiting timer after reload', async ({page},testInfo) => {
  const root = join(process.cwd(), '.test-data/e2e');
  const require = createRequire(import.meta.url);
  const {WebSocketServer} = require('../server/node_modules/ws') as typeof import('../server/node_modules/ws');
  const Database = require('../server/node_modules/better-sqlite3');
  const threadId = '019ff001-7234-7234-8234-123456789abc';
  const server = createServer();
  const wss = new WebSocketServer({server});
  let activeTurn: {id:string;status:'inProgress';itemsView:'summary'} | undefined;
  const items: {item:{id:string;type:string;path:string};startedAtMs:number;completedAtMs?:number}[] = [];
  function emit(method:string,params:object) {
    for (const client of wss.clients)
      if (client.readyState===1) client.send(JSON.stringify({method,params}));
  }
  function startTurn(id:string) {
    activeTurn = {id,status:'inProgress',itemsView:'summary'};
    items.length = 0;
    emit('turn/started',{threadId,turn:{id,startedAt:Date.now()/1000}});
  }
  wss.on('connection',socket=>socket.on('message',bytes=>{
    const request = JSON.parse(String(bytes));
    if (!request.id || !request.method) return;
    const result = request.method==='thread/read' ? {thread:{status:{type:activeTurn?'active':'idle'}}}
      : request.method==='thread/turns/list' ? {data:activeTurn ? [{...activeTurn,items:[]}] : []}
      : request.method==='thread/items/list' ? {data:items.slice().reverse()}
      : request.method==='thread/queue/list' ? {data:[]} : {};
    socket.send(JSON.stringify({id:request.id,result}));
  }));
  await new Promise<void>(resolve=>server.listen(join(root,'codex.sock'),resolve));
  let sessionId:string|undefined;
  try {
    const auth = await (await page.request.get('/api/auth/status')).json();
    expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{
      data:{username:'e2e-admin',password:'test-password'},
    })).ok()).toBeTruthy();
    const path = join(root,'image-views-project');
    const logs = join(root,'home/.codex/sessions');
    mkdirSync(path,{recursive:true});
    mkdirSync(logs,{recursive:true});
    const log = join(logs,'rollout-'+threadId+'.jsonl');
    const record = (payload:object,at=Date.now()) =>
      JSON.stringify({timestamp:new Date(at).toISOString(),type:'event_msg',payload})+'\n';
    writeFileSync(log,record({type:'user_message',message:'继续吧'},Date.now()-60_000));
    const {project} = await (await page.request.post('/api/projects',{data:{name:'连续看图验收',path}})).json();
    const {session} = await (await seedConversation(page,project.id)).json();
    sessionId = session.id;
    const db = new Database(join(root,'agentmanager.db'));
    try {
      db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',threadId,sessionId);
    } finally { db.close(); }
    await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true'}}});
    await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:'project-'+project.id}}});
    await page.request.put('/api/user-state/'+encodeURIComponent('project:'+project.id),{
      data:{value:{terminalInstances:[{id:sessionId,label:'连续看图验收'}],activeTerminalId:sessionId,explorerInstances:[],hiddenSessionIds:[]}},
    });
    await page.goto('/');
    const chat = page.getByRole('region',{name:'会话对话'}).filter({visible:true});
    const waiting = chat.locator('.session-chat-live-tool');
    const connection = chat.getByText('Event stream connected',{exact:true});
    await expect(chat.getByText('继续吧',{exact:true})).toBeVisible();
    await expect(connection).toBeVisible();
    const imageTurn = 'image-views';
    appendFileSync(log,record({type:'task_started',turn_id:imageTurn}));
    startTurn(imageTurn);
    for (let index=1;index<=10;index++) {
      const name = 'scene-'+index+'.png';
      const item = {id:'view-'+index,type:'imageView',path:'/project/'+name};
      const startedAtMs = Date.now()-(index===10 ? 14_000 : 0);
      emit('item/started',{threadId,turnId:imageTurn,item,startedAtMs});
      await expect(waiting).toContainText(name);
      if (index===10) await chat.screenshot({path:testInfo.outputPath('view-image-running.png')});
      const completedAtMs = index===10 ? Date.now()-3_500 : Date.now();
      items.push({item,startedAtMs,completedAtMs});
      emit('item/completed',{threadId,turnId:imageTurn,item,completedAtMs});
      await expect(waiting).toContainText('完成');
      await expect(chat.getByText(/Waiting for codex|Waiting for update/)).toHaveCount(0);
    }
    const completedAt = items.at(-1)!.completedAtMs!;
    const readWait = async()=>{
      const match=(await waiting.textContent())?.match(/等待下一步 (?:(\d+)m )?(\d+)s/);
      return match ? Number(match[1] ?? 0)*60+Number(match[2]) : NaN;
    };
    const timerError=async()=>Math.abs(await readWait()-Math.floor((Date.now()-completedAt)/1000));
    await expect.poll(timerError).toBeLessThanOrEqual(2);
    const beforeReload = await readWait();
    await expect.poll(readWait).toBeGreaterThan(beforeReload);
    await chat.screenshot({path:testInfo.outputPath('view-image-completed.png')});
    const previousWait = await readWait();
    await page.reload();
    await expect(connection).toBeVisible();
    await expect(waiting).toContainText('scene-10.png');
    await expect.poll(readWait).toBeGreaterThanOrEqual(previousWait);
    await expect.poll(timerError).toBeLessThanOrEqual(2);
    await chat.screenshot({path:testInfo.outputPath('view-image-reloaded.png')});

    function finish(id:string,text:string) {
      emit('item/completed',{threadId,turnId:id,item:{type:'agentMessage',id:id+'-final',phase:'final',text}});
      appendFileSync(log,record({type:'task_complete',turn_id:id,last_agent_message:text}));
      activeTurn = undefined;
      emit('turn/completed',{threadId,turn:{id,status:'completed'}});
    }
    finish(imageTurn,'十张图检查完毕。');
    await expect(chat.getByText('十张图检查完毕。',{exact:true})).toBeVisible();
    await expect(waiting).toHaveCount(0);
    const textTurn = 'text-only';
    appendFileSync(log,record({type:'task_started',turn_id:textTurn})+
      record({type:'user_message',turn_id:textTurn,message:'只回复文字'}));
    startTurn(textTurn);
    emit('item/completed',{threadId,turnId:textTurn,
      item:{id:'text-only-input',type:'userMessage',content:[{type:'text',text:'只回复文字'}]}});
    await expect(chat.getByText('Waiting for codex',{exact:true})).toBeVisible();
    await expect(waiting).toHaveCount(0);
    finish(textTurn,'这是纯文字回复。');
    await expect(chat.getByText('这是纯文字回复。',{exact:true})).toBeVisible();
    await expect(waiting).toHaveCount(0);
    await chat.screenshot({path:testInfo.outputPath('view-image-text-only.png')});
  } finally {
    if (sessionId) await page.request.delete('/api/sessions/'+sessionId).catch(()=>{});
    for (const client of wss.clients) client.terminate();
    await new Promise<void>(resolve=>wss.close(()=>resolve()));
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});

test('publishes generated Codex images during an active stream and after reload', async ({page}) => {
 const root=join(process.cwd(),'.test-data/e2e'),require=createRequire(import.meta.url);
 const {WebSocketServer}=require('../server/node_modules/ws'),Database=require('../server/node_modules/better-sqlite3');
 const native='019ff001-2345-7345-8345-123456789abc',threadId=native;
 const server=createServer(),wss=new WebSocketServer({server});
 const emit=(method:string,params:unknown)=>{
  for(const client of wss.clients)if(client.readyState===1)client.send(JSON.stringify({method,params}));
 };
 wss.on('connection',(socket:any)=>socket.on('message',(bytes:any)=>{
  const request=JSON.parse(bytes);
  if(!request.id||!request.method)return;
  const result=request.method==='thread/read'?{thread:{status:{type:'idle'}}}
   :request.method==='thread/turns/list'||request.method==='thread/queue/list'?{data:[]}:{};
  socket.send(JSON.stringify({id:request.id,result}));
 }));
 await new Promise<void>(resolve=>server.listen(join(root,'codex.sock'),resolve));
 let sessionId:string|undefined;
 try {
  const auth=await(await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
  const path=join(root,'generated-images-project'),logs=join(root,'home/.codex/sessions');
  mkdirSync(path,{recursive:true});mkdirSync(logs,{recursive:true});
  const log=join(logs,`rollout-${native}.jsonl`);
  const record=(payload:unknown,type='event_msg')=>JSON.stringify({timestamp:new Date().toISOString(),type,payload})+'\n';
  writeFileSync(log,record({type:'user_message',message:'生成图片'}));
  const {project}=await(await page.request.post('/api/projects',{data:{name:'生图回归',path}})).json();
  const {session}=await(await seedConversation(page, project.id)).json();
  sessionId=session.id;
  const db=new Database(join(root,'agentmanager.db'));
  try{db.prepare('UPDATE sessions SET cli_type=?,codex_session_id=? WHERE id=?').run('codex',native,session.id);}finally{db.close();}
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true'}}});
  await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:`project-${project.id}`}}});
  await page.request.put(`/api/user-state/${encodeURIComponent(`project:${project.id}`)}`,{data:{value:{terminalInstances:[{id:session.id,label:'生图回归'}],activeTerminalId:session.id,explorerInstances:[],hiddenSessionIds:[]}}});
  await page.goto('/');
  const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
  await expect(chat.getByText('生成图片',{exact:true})).toBeVisible();
  await expect(chat.getByText('Event stream connected',{exact:true})).toBeVisible();
  const imageTurn='image-turn', imageName='studio-preview.png';
  const sourcePath=`/native/.codex/generated_images/thread/${imageName}`;
  const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9hZsEAAAAASUVORK5CYII=';
  emit('turn/started',{threadId,turn:{id:imageTurn}});
  const progress=chat.locator('.session-chat-live-tool');
  for(const name of ['first.png','second.png']){
   const item={id:'view-'+name,type:'imageView',path:'/project/'+name};
   emit('item/started',{threadId,turnId:imageTurn,item,startedAtMs:Date.now()});
   await expect(progress).toContainText(name);
   emit('item/completed',{threadId,turnId:imageTurn,item,completedAtMs:Date.now()});
   await expect(progress).toContainText('完成');
   await expect(chat.getByText('Waiting for codex',{exact:true})).toHaveCount(0);
  }
  await expect(progress).toContainText('等待下一步');
  await expect(progress).not.toContainText('first.png');
  appendFileSync(log,record({type:'task_started',turn_id:imageTurn})+
   record({type:'item_completed',turn_id:imageTurn,item:{type:'Extension',kind:'image_gen.generation',id:'generated-image',status:'completed',savedPath:sourcePath,result:png}}));
  const generated=chat.getByRole('img',{name:imageName,exact:true});
  await expect(generated).toBeVisible();
  await expect.poll(()=>generated.evaluate((img:HTMLImageElement)=>img.naturalWidth)).toBe(1);
  const portrait=await page.evaluate(()=>{
    const canvas=document.createElement('canvas');
    canvas.width=1280;
    canvas.height=1920;
    const context=canvas.getContext('2d')!;
    context.fillStyle='#3184bf';
    context.fillRect(0,0,1280,960);
    context.fillStyle='#fba143';
    context.fillRect(0,960,1280,960);
    return canvas.toDataURL().split(',')[1];
  });
  const landscape = await page.evaluate(()=>{
    const canvas = document.createElement('canvas');
    canvas.width = 1920;
    canvas.height = 960;
    const ctx = canvas.getContext('2d')!;
    ctx.fillStyle = '#238a69';
    ctx.fillRect(0,0,1920,960);
    return canvas.toDataURL().split(',')[1];
  });
  const original=Buffer.from(png,'base64');
  function distinctImage(index:number){
   const data=Buffer.from(`tEXtPreview\0${index}`);
   const size=Buffer.alloc(4),checksum=Buffer.alloc(4);
   size.writeUInt32BE(data.length-4);checksum.writeUInt32BE(crc32(data));
   return Buffer.concat([original.subarray(0,-12),size,data,checksum,original.subarray(-12)]).toString('base64');
  }
  appendFileSync(log, Array.from({length:15},(_,index)=>record({
   type:'item_completed',turn_id:imageTurn,item:{
    type:'Extension',kind:'image_gen.generation',id:`generated-image-${index+2}`,status:'completed',
    savedPath:`/native/.codex/generated_images/thread/studio-preview-${index+2}.png`,result:index===0?portrait:index===1?landscape:distinctImage(index+2),
   },
  })).join(''));
  const copyPath=join(path,'download.png');
  writeFileSync(copyPath,original);
  writeFileSync(join(path,'different.png'),Buffer.from(distinctImage(99),'base64'));
  const imageAnswer=`图片已生成。\n\n![重复预览](${sourcePath})\n\n[打开原图](${sourcePath}) · [下载高清原图](${copyPath}) · [另一张](./different.png)`;
  emit('item/completed',{threadId,turnId:imageTurn,item:{type:'agentMessage',id:'image-answer',phase:'final',text:imageAnswer}});
  emit('turn/completed',{threadId,turn:{id:imageTurn,status:'completed'}});
  appendFileSync(log,record({type:'message',role:'assistant',id:'image-answer',phase:'final_answer',content:[{type:'output_text',text:imageAnswer}]},'response_item')+
   record({type:'task_complete',turn_id:imageTurn,last_agent_message:imageAnswer}));
  for (const replay of [false,true]) {
    if (replay) await page.reload();
    await expect(progress).toHaveCount(0);
    await expect(chat.getByText('图片已生成。',{exact:true})).toBeVisible();
    await expect(generated).toHaveCount(1);
    const gallery=chat.getByRole('group',{name:'图片缩略图'});
    await expect(gallery.getByRole('img')).toHaveCount(16);
    const rows=await gallery.getByRole('button').evaluateAll(buttons=>{
     const tops=new Map<number,number>();
     for(const button of buttons){
      const top=Math.round(button.getBoundingClientRect().top);
      tops.set(top,(tops.get(top)??0)+1);
     }
     return [...tops.values()];
    });
    expect(rows).toEqual([4,4,4,4]);
    await expect(chat.getByRole('img',{name:'重复预览'})).toHaveCount(0);
    await expect(chat.getByRole('link',{name:'打开原图'})).toHaveAttribute('href',/generated-image-[a-f0-9]+\.png$/);
    await expect(chat.getByRole('img',{name:'different.png'})).toBeVisible();
    await expect(chat.getByRole('link',{name:'下载高清原图'})).toHaveAttribute('href',copyPath);
    await expect(chat.locator('.conversation-inline-image img')).toHaveCount(17);
    await page.setViewportSize({width:390,height:844});
    await expect(chat.getByRole('link',{name:'下载高清原图'})).toBeVisible();
    await expect(chat.locator('.conversation-inline-image img')).toHaveCount(17);
    await page.setViewportSize({width:1280,height:690});
  }
  await galleryPreview(page,chat);
 } finally {
  if(sessionId)await page.request.delete(`/api/sessions/${sessionId}`).catch(()=>{});
  for(const client of wss.clients)client.terminate();
  await new Promise<void>(resolve=>wss.close(()=>resolve()));
  await new Promise<void>(resolve=>server.close(()=>resolve()));
 }
});

async function galleryPreview(page:import('@playwright/test').Page,chat:import('@playwright/test').Locator){
 const gallery=chat.getByRole('group',{name:'图片缩略图'});
 // Chromium has no system share sheet in CI. Check the actual File handoff.
 await page.evaluate(()=>{
   Object.defineProperties(navigator,{
     canShare:{configurable:true,value:({files}:ShareData)=>files?.length===1 && files[0] instanceof File},
     share:{configurable:true,value:async({files}:ShareData)=>{
       const file=files![0];
       const bytes=new Uint8Array(await file.slice(0,8).arrayBuffer());
       document.body.dataset.imageShare=JSON.stringify([file.name,file.type,...bytes]);
       document.body.dataset.shares=String(Number(document.body.dataset.shares??0)+1);
       throw new DOMException('cancel','AbortError');
     }},
   });
 });
 await page.setViewportSize({width:1280,height:690});
 const trigger=gallery.getByRole('button',{name:'预览图片 studio-preview-2.png'});
 await trigger.click();
 const dialog=page.getByRole('dialog',{name:'studio-preview-2.png'});
 const stage=dialog.getByLabel('图片预览区域');
 const zoomIn=dialog.getByRole('button',{name:'放大图片'});
 const zoomOut=dialog.getByRole('button',{name:'缩小图片'});
 await expect(dialog.getByText('1280 × 1920')).toBeVisible();
 const picture=dialog.getByRole('img');
 const toolbar=dialog.getByRole('group',{name:'图片缩放'});
 const picker=dialog.getByRole('combobox',{name:'图片下载格式'});
 const menu=dialog.getByRole('listbox');
 await expect(dialog.getByLabel('图片缩放比例')).toHaveText('22%');
 await picker.click();
 await expect(menu).toBeVisible();
 const bounds=await menu.boundingBox();
 await page.screenshot({path:test.info().outputPath('portrait-format.png')});
 expect(bounds!.y+bounds!.height).toBeLessThanOrEqual((await picker.boundingBox())!.y);
 expect(await menu.evaluate(el=>el.scrollHeight-el.clientHeight)).toBe(0);
 await menu.getByRole('option',{name:'原图'}).click();
 await expect(picker).toHaveText('原图');
 await expect(menu).toBeHidden();
 await page.evaluate(()=>Reflect.deleteProperty(window,'showSaveFilePicker'));
 const download=page.waitForEvent('download',{timeout:5000});
 await dialog.getByRole('button',{name:'下载图片'}).click();
 expect((await download).suggestedFilename()).toBe('studio-preview-2.png');
 for(let i=0;i<4;i++)await zoomIn.click();
 const scrollToBottom=async()=>{
   await stage.hover();
   await page.mouse.wheel(0,3500);
   await expect.poll(()=>stage.evaluate(el=>el.scrollHeight-el.clientHeight-el.scrollTop)).toBe(0);
   const box=(await stage.boundingBox())!;
   const img=(await picture.boundingBox())!;
   expect(Math.abs(img.y+img.height-box.y-box.height)).toBeLessThan(1);
   expect(Math.abs(img.width-box.width)).toBeLessThan(1);
   expect((await toolbar.boundingBox())!.y).toBeGreaterThan(box.y+box.height);
 };
 await scrollToBottom();
 expect(await stage.evaluate(el=>el.scrollTop)).toBeGreaterThan(0);
 await dialog.getByRole('button',{name:'适应窗口'}).click();
 await zoomOut.click();
 await scrollToBottom();
 expect(await stage.evaluate(el=>el.scrollTop)).toBe(0);
 const box=(await stage.boundingBox())!;
 await page.mouse.click(box.x-15,box.y+40);
 await expect(dialog).toBeHidden();
 await trigger.click();
 await page.setViewportSize({width:390,height:844});
 await expect.soft.poll(async () => (await trigger.boundingBox())!.width,{timeout:700}).toBeLessThanOrEqual(112);
 await expect.soft.poll(async () => (await picture.boundingBox())!.width,{timeout:2000}).toBeGreaterThan(365);
 await expect(dialog.getByRole('button',{name:/关闭图片预览/})).toBeInViewport({ratio:1});
 await expect(dialog.getByText('2 / 16')).toBeVisible();
 await expect(picker).toBeHidden({timeout:1000});
 await expect(dialog.getByRole('button',{name:'复制图片'})).toBeHidden();
 await expect(dialog.getByRole('button',{name:'下载图片'})).toBeInViewport();
 await page.screenshot({path:test.info().outputPath('phone-picture.png')});
 const unexpected:string[]=[];
 page.on('download',item=>unexpected.push(item.suggestedFilename()));
 const shared=(name:string)=>JSON.stringify([name,'image/png',137,80,78,71,13,10,26,10]);
 await dialog.getByRole('button',{name:'下载图片'}).tap();
 await expect(page.locator('body')).toHaveAttribute('data-image-share',shared('studio-preview-2.png'));
 await expect(dialog.getByRole('alert')).toHaveCount(0);
 const fingers=touchScreen(page);
 await fingers.start([155,380],[235,380]);
 await fingers.move([95,380],[295,380]);
 await fingers.end();
 await expect.poll(async () => (await picture.boundingBox())!.width,{timeout:3000}).toBeGreaterThan(600);
 await fingers.start([210,410]);
 await fingers.move([120,320]);
 await fingers.end();
 await expect.poll(()=>stage.evaluate(el=>el.scrollTop)).toBeGreaterThan(0);
 await dialog.getByRole('button',{name:'适应窗口'}).tap();
 await expect.poll(async ()=>(await picture.boundingBox())!.width,{timeout:3000}).toBeLessThanOrEqual(390);
 await fingers.start([280,350]);
 await fingers.move([60,345]);
 await fingers.end();
 const third=page.getByRole('dialog',{name:'studio-preview-3.png'});
 await expect(third.getByText('3 / 16')).toBeVisible();
 await expect.poll(async ()=>(await third.getByRole('img').boundingBox())?.width).toBe(390);
 await expect.poll(async ()=>(await third.getByRole('img').boundingBox())?.height).toBe(195);
 await third.getByRole('button',{name:'下载图片'}).tap();
 await expect(page.locator('body')).toHaveAttribute('data-image-share',shared('studio-preview-3.png'));
 await expect(page.locator('body')).toHaveAttribute('data-shares','2');
 expect(unexpected).toEqual([]);
 await page.evaluate(()=>Reflect.deleteProperty(navigator,'share'));
 await third.getByRole('button',{name:'下载图片'}).tap();
 await expect(third.getByRole('alert')).toContainText('长按图片');
 await expect(third.getByRole('button',{name:'下载文件'})).toBeInViewport();
 await fingers.start([75,320]);
 await fingers.move([270,322]);
 await fingers.end();
 await expect(dialog.getByText('2 / 16')).toBeVisible();
 await expect(page.getByRole('navigation',{name:'项目导航'})).toBeHidden();
 await fingers.detach();
 await page.setViewportSize({width:980,height:210});
 await picker.click();
 await expect(menu).toBeInViewport({ratio:1});
 await picker.press('Home');
 await expect(menu.getByRole('option',{name:'PNG'})).toBeInViewport({ratio:1});
 expect(await menu.evaluate(el=>el.scrollHeight>el.clientHeight)).toBe(true);
 await page.screenshot({path:test.info().outputPath('short-window-format.png')});
 await menu.hover();
 await page.mouse.wheel(0,500);
 await expect.poll(()=>menu.evaluate(el=>el.scrollTop)).toBeGreaterThan(0);
 await menu.getByRole('option',{name:'draw.io（整图）'}).click();
 await expect(picker).toHaveText('draw.io（整图）');
 await picker.click();
 await picker.press('Home');
 await picker.press('Enter');
 await expect(picker).toHaveText('PNG');
 await page.keyboard.press('Escape');
 await expect(dialog).toHaveCount(0);
 await page.setViewportSize({width:390,height:844});
 await trigger.scrollIntoViewIfNeeded();
 const feed = chat.locator('.session-chat-scroll');
 const before = await feed.evaluate(node=>node.scrollTop);
 await trigger.tap();
 await expect(dialog.getByText('2 / 16')).toBeVisible();
 const hand = touchScreen(page);
 await expect.poll(async ()=>(await picture.boundingBox())?.width).toBe(390);
 for (let i=0; i<2; i++) {
   await hand.start([194,356]);
   await hand.end();
 }
 await expect.poll(async ()=>(await picture.boundingBox())!.width).toBeGreaterThan(700);
 await dialog.getByRole('button',{name:'适应窗口'}).tap();
 await expect.poll(async ()=>(await picture.boundingBox())?.width).toBe(390);
 await hand.start([170,300]);
 await hand.move([170,490]);
 await hand.end();
 await expect(dialog).toBeHidden();
 await expect.poll(()=>feed.evaluate(node=>node.scrollTop)).toBeCloseTo(before,0);
 await hand.detach();
 await page.setViewportSize({width:540,height:850});
 await expect.poll(()=>gallery.getByRole('button').evaluateAll(buttons=>
  new Set(buttons.map(button=>Math.round(button.getBoundingClientRect().top))).size,
 )).toBeGreaterThan(4);
}

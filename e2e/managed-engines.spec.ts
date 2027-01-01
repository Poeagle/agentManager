import { expect, test, type Page } from '@playwright/test';
import { once } from 'node:events';
import { mkdir, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';

const projectName = 'Managed Engines';

async function prepareProjects(page: Page) {
  const { needsSetup } = await (await page.request.get('/api/auth/status')).json();
  const response = await page.request.post(needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: { username: 'e2e-admin', password: 'test-password' },
  });
  expect(response.ok()).toBeTruthy();
  const settings = await page.request.put('/api/settings', {
    data: { settings: { statusline_prompted: 'true' } },
  });
  expect(settings.ok()).toBeTruthy();
  const directory = join(process.cwd(), '.test-data', 'e2e', projectName);
  await mkdir(directory, { recursive: true });
  const path = await realpath(directory);
  const created = await page.request.post('/api/projects', { data: { name: projectName, path } });
  expect(created.ok() || created.status() === 409).toBeTruthy();
  const { projects } = await (await page.request.get('/api/projects')).json();
  const projectId = projects.find((project: { path: string }) => project.path === path).id;
  expect((await page.request.put('/api/user-state/app', {
    data: { value: { activeTab: 'home', projectTabs: [{ projectId, projectName }] } },
  })).ok()).toBeTruthy();
}

async function showProviderSettings(page: Page) {
  await page.getByTitle('My account').click();
  await page.getByRole('button', { name: 'Agent 配置', exact: true }).click();
}

for (const phone of [false, true]) {
  test.describe(phone ? 'managed phone' : 'managed desktop', () => {
    if (phone) test.use({hasTouch:true,isMobile:true,viewport:{width:375,height:812},
      userAgent:'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148'});
    test('shows authorized managed engines and preserves the form on refusal', async ({page}) => {
      await prepareProjects(page);
      await page.route('**/api/projects', async route => {
        const response=await route.fetch();
        const body=await response.json();
        for(const agent of body.agents)if(agent.launch_providers)agent.launch_providers=[
          {id:'provider:mock',name:'Codex · Fixture Pro',defaultModel:'default',models:['default','alternative'],reasoning_efforts:{alternative:['high']}}];
        await route.fulfill({response,json:body});
      });
      await page.route('**/api/sessions/prepare',route=>route.fulfill({json:{ready:true,count:1}}));
      await page.route('**/api/sessions',async route=>{
        if(route.request().method()!=='POST')return route.fallback();
        await route.fulfill({status:403,json:{error:'测试环境已停用'}});
      });
      await page.goto('/');
      if(phone)await page.getByRole('button',{name:'在 '+projectName+' 新建 agent'}).tap();
      else{
        await page.getByRole('button',{name:'项目列表',exact:true}).click();
        await page.getByRole('button',{name:'打开项目 '+projectName}).click();
      }
      const dialog=page.getByRole('dialog').last();
      await expect(dialog.locator('option[value="deepseek-harness"]')).toHaveCount(0);
      for(const cli_type of ['opencode','deepseek','pi','freehand']){
        await dialog.getByLabel(phone?'类型':'选择打开方式').selectOption(cli_type);
        await expect(dialog.getByLabel(phone?'账号':'账号 / API Key',{exact:true})).toHaveValue('provider:mock');
        await dialog.getByLabel('模型',{exact:true}).selectOption('alternative');
        await dialog.getByLabel('推理强度',{exact:true}).selectOption('high');
        expect(await dialog.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
        const pending=page.waitForRequest(req=>req.method()==='POST'&&req.url().endsWith('/api/sessions'));
        await dialog.getByRole('button',{name:'新建 agent',exact:true}).click();
        expect((await pending).postDataJSON()).toMatchObject({cli_type,require_prepared:true,environment_id:'provider:mock',launch_preference:{model_id:'alternative',reasoning_effort:'high'}});
        await expect(dialog.getByRole('alert')).toContainText('测试环境已停用');
      }
    });
  });
}

test('creates one upstream and selects its API key across managed project dialogs',async({page})=>{
  await prepareProjects(page);
  await page.goto('/');
  await showProviderSettings(page);
  const path='/api/agent-management/upstreams';
  await page.route('**'+path+'/detect',route=>route.fulfill({json:{protocol:'responses',models:[
    {model:'fixture-gpt',name:'Test GPT',context_window:1050000},{model:'fixture-mini',name:'Mini'}]}}));
  await page.getByRole('button',{name:'新增上游'}).click();
  const form=page.getByRole('dialog',{name:'新增上游'});
  await form.getByLabel('上游名称').fill('Test gateway');
  await form.getByLabel('API 地址').fill('https://gateway.invalid/v1');
  await expect(form.getByText('提前初始化')).toHaveCount(0);
  await expect(form.getByRole('checkbox')).toHaveCount(0);
  await form.getByRole('button',{name:'保存并添加 Key'}).click();
  const dialog=page.getByRole('dialog',{name:'添加 Key · Test gateway'});
  await expect(dialog.getByText('提前初始化')).toHaveCount(0);
  await expect(dialog.getByLabel(/批量操作/)).toHaveCount(0);
  await dialog.getByLabel('Key 名称').fill('daily');
  await dialog.getByLabel('API Key',{exact:true}).fill('fixture-only');
  await dialog.getByLabel('分组').fill('A');
  await dialog.getByRole('button',{name:'探测模型'}).click();
  await dialog.getByLabel('fixture-gpt 上下文长度').fill('250000');
  await dialog.getByLabel('批量操作（2 个模型）').selectOption('images-on');
  await dialog.getByText('各引擎默认模型').click();
  await dialog.getByLabel('Pi 默认模型').selectOption('fixture-mini');
  const pending=page.waitForResponse(r=>r.url().endsWith(path)&&r.request().method()==='PUT');
  await dialog.getByRole('button',{name:'保存 Key'}).click();
  const result=await (await pending).json();
  expect(JSON.stringify(result)).not.toContain('fixture-only');
  expect(result.initialization.map((item:{agent:string})=>item.agent).sort()).toEqual(['claude','codex','deepseek','freehand','opencode','pi']);
  const id=result.keyId;
  await page.getByRole('button',{name:'编辑 Key daily'}).click();
  const edit=page.getByRole('dialog',{name:/编辑 Key/});
  await expect(edit.getByLabel('API Key',{exact:true})).toHaveValue('');
  await expect(edit.getByLabel('fixture-gpt 图片输入')).toBeChecked();
  await expect(edit.getByLabel('fixture-mini 图片输入')).toBeChecked();
  const windowField=edit.getByLabel('fixture-gpt 上下文长度');
  await expect(windowField).toHaveValue('250000');
  await edit.getByRole('button',{name:'探测模型'}).click();
  await expect(windowField).toBeEnabled();
  await expect(windowField).toHaveValue('250000');
  await windowField.fill('');
  await edit.getByLabel('Key 名称').fill('review');
  await edit.getByRole('button',{name:'保存 Key'}).click();
  const review=page.getByRole('button',{name:'编辑 Key review'});
  await expect(review).toBeVisible();
  await review.click();
  await expect(windowField).toHaveValue('1050000');
  await page.keyboard.press('Escape');
  await expect(edit).toHaveCount(0);
  await page.getByRole('row').filter({has:page.getByRole('button',{name:'编辑上游 Test gateway'})}).getByRole('button',{name:'添加 Key'}).click();
  await dialog.getByLabel('Key 名称').fill('nightly');
  await dialog.getByLabel('API Key',{exact:true}).fill('second-fixture-only');
  await dialog.getByLabel('分组',{exact:true}).fill('B');
  await dialog.getByRole('button',{name:'探测模型'}).click();
  await dialog.getByRole('button',{name:'保存 Key'}).click();
  const group=page.getByLabel('Key 分组');
  await group.selectOption('B');
  await expect(review).toHaveCount(0);
  const remove=page.getByRole('button',{name:'删除 Key nightly'});
  const nightly=page.getByRole('dialog',{name:'删除 Key'});
  await remove.click();
  await expect(nightly).toContainText('nightly');
  await page.keyboard.press('Escape');
  await expect(nightly).toHaveCount(0);
  await remove.click();
  await nightly.getByRole('button',{name:'确认删除'}).click();
  await expect(review).toBeVisible();
  await expect(page.getByRole('button',{name:'编辑 Key nightly'})).toHaveCount(0);
  await page.getByRole('button',{name:'关闭平台管理'}).click();
  await page.getByRole('button',{name:'项目列表',exact:true}).click();
  await page.getByRole('button',{name:'打开项目 '+projectName}).click();
  const project=page.getByRole('dialog').last();
  for(const cli of ['opencode','deepseek','pi','freehand','claude','codex']){
    await project.getByLabel('选择打开方式').selectOption(cli);
    const provider=project.getByLabel(/^(账号 \/ API Key|新会话 Claude Provider|新 agent Codex 环境)$/);
    if(cli==='opencode')await provider.selectOption({label:'Test gateway · review · A'});
    await expect(provider).toHaveValue((cli==='claude'?'claude-provider:_codex_':'provider:')+id);
    if(cli==='pi')await expect(project.getByLabel('模型',{exact:true})).toHaveValue('fixture-mini');
  }
});

for (const cli of ['opencode', 'deepseek', 'pi', 'freehand']) test(cli + ' pastes and sends an image and restores it on reload', async ({page}, info) => {
  await prepareProjects(page);
  const id = 'attach' + cli + info.retry;
  const created = await page.request.post('/api/agent-management/' + cli + '/providers', {data:{
    id, name:id, kind:'api', apiKey:'fixture-only-' + id,
    fields:{baseUrl:'http://127.0.0.1:1/v1', models:['fixture'], protocol:'responses'},
  }});
  expect(created.ok()).toBeTruthy();
  await page.goto('/');
  await page.getByRole('button', {name:'项目列表', exact:true}).click();
  await page.getByRole('button', {name:'打开项目 ' + projectName}).click();
  const dialog = page.getByRole('dialog').last();
  await dialog.getByLabel('选择打开方式').selectOption(cli);
  await dialog.getByLabel('账号 / API Key', {exact:true}).selectOption({label:'127.0.0.1:1 · ' + id});
  await dialog.getByRole('button', {name:'新建 agent', exact:true}).click();
  const chat = page.getByRole('region', {name:'会话对话'}).filter({visible:true});
  const editor = chat.getByRole('textbox', {name:'发送给当前 Agent 的消息'});
  await expect(editor).toBeEditable();
  if (cli === 'freehand') {
    await expect(chat.getByText('Event stream connected')).toBeVisible();
    await editor.fill('partial');
    const first = page.waitForResponse(r => r.url().endsWith('/input') && r.request().method() === 'POST');
    await chat.getByRole('button', {name:'发送消息', exact:true}).click();
    expect((await first).status()).toBe(202);
    await expect(chat.getByText('working', {exact:true})).toBeVisible();
  }
  await editor.evaluate(node => {
    const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='), c => c.charCodeAt(0));
    const clipboardData = new DataTransfer();
    clipboardData.items.add(new File([bytes], '截图.png', {type:'image/png'}));
    node.dispatchEvent(new ClipboardEvent('paste', {bubbles:true, cancelable:true, clipboardData}));
  });
  await expect(chat.getByRole('button', {name:'预览待发送图片 截图.png'})).toHaveAttribute('data-status', 'ready');
  await chat.getByRole('button', {name:'发送消息', exact:true}).click();
  await expect(chat.getByText('image received', {exact:true})).toBeVisible();
  const attachment = chat.getByRole('button', {name:'打开附件 截图.png'});
  await expect(attachment).toHaveCount(1);
  // A restored managed session can have a receipt without indexed metadata.
  if (cli === 'freehand') {
    await page.route('**/api/sessions/*/controls*',async route=>{
      const response=await route.fetch();
      const controls=await response.json();
      await route.fulfill({response,json:{...controls,usage:{
        total:{total_tokens:14744368},last:{total_tokens:120},window:256000,
        costs:[{unit:'USD',basis:'api',amount:0.705417824,complete:false}],
      }}});
    });
  }
  await page.reload();
  await expect(attachment).toHaveCount(1);
  if (cli === 'freehand') {
    await expect(chat.getByText('本会话预估 0.71* USD',{exact:true})).toBeVisible();
    await chat.locator('.conversation-controls-wrap').screenshot({path:info.outputPath('freehand-session-cost.png')});
    await expect(chat.getByText('working', {exact:true})).toHaveCount(1);
    await expect(chat.getByText('image received', {exact:true})).toHaveCount(1);
  }
  await attachment.click();
  await expect(page.getByRole('dialog', {name:'图片预览 · 截图.png'})).toBeVisible();
});

test('freehand streams before completion and applies a resized window on the next turn', async ({page}, info) => {
  await prepareProjects(page);
  const windows: number[] = [];
  let proceed: (() => void) | undefined;
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request=JSON.parse(body);
    windows.push(request.fixtureWindow);
    if(request.test==='shell-meter') {
      res.writeHead(200, {'Content-Type':'text/event-stream'});
      if(windows.length===4) await new Promise<void>(resolve=>{proceed=resolve;res.once('close',resolve);});
      const usage={input_tokens:40000,input_tokens_details:{cached_tokens:30000},output_tokens:8000,total_tokens:48000};
      res.end('data: '+JSON.stringify({type:'response.completed',response:{usage}})+'\n\ndata: [DONE]\n\n');
      return;
    }
    res.writeHead(200, {'Content-Type':'text/event-stream'});
    const delta = (delta:string) => res.write('data: '+JSON.stringify({type:'response.output_text.delta',delta})+'\n\n');
    delta('首段' + windows.length);
    await new Promise<void>(resolve => { proceed = resolve; res.once('close', resolve); });
    delta('结束');
    res.end('data: {"type":"response.completed","response":{"usage":{"input_tokens":5,"output_tokens":3}}}\n\ndata: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  try {
    const id = 'window' + info.retry;
    const host = '127.0.0.1:' + (server.address() as AddressInfo).port;
    const path = '/api/agent-management/freehand/providers';
    const fields = (size:number) => ({baseUrl:'http://'+host+'/v1', models:['fixture'], protocol:'responses',
      modelContextOverrides:JSON.stringify({fixture:{context_window:size}})});
    expect((await page.request.post(path, {data:{id,name:id,kind:'api',apiKey:'fixture-only',fields:fields(256000)}})).ok()).toBeTruthy();
    await page.goto('/');
    await page.getByRole('button',{name:'项目列表',exact:true}).click();
    await page.getByRole('button',{name:'打开项目 '+projectName}).click();
    const dialog = page.getByRole('dialog').last();
    await dialog.getByLabel('选择打开方式').selectOption('freehand');
    await dialog.getByLabel('账号 / API Key',{exact:true}).selectOption({label:host+' · '+id});
    await dialog.getByRole('button',{name:'新建 agent',exact:true}).click();
    const chat = page.getByRole('region',{name:'会话对话'}).filter({visible:true});
    const editor = chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
    for (const n of [1,2]) {
      await expect(chat.getByText('Event stream connected')).toBeVisible();
      await editor.fill('stream');
      await editor.press('Enter');
      await expect(chat.getByText('首段'+n,{exact:true})).toBeVisible();
      if (n === 1) {
        await expect(chat.locator('.conversation-status-metrics')).toContainText('Context 256K | —');
        await page.reload();
        await expect(chat.locator('.conversation-status-metrics')).toContainText('Context 256K | —');
        expect((await page.request.put(path+'/'+id, {data:{fields:fields(192000)}})).ok()).toBeTruthy();
      }
      proceed!();
      await expect(chat.getByText('首段'+n+'结束',{exact:true})).toBeVisible();
      await expect(chat.getByRole('button',{name:'新开',exact:true})).toBeEnabled();
    }
    expect(windows).toEqual([256000,192000]);
    await page.reload();
    for (const n of [1,2]) await expect(chat.getByText('首段'+n+'结束',{exact:true})).toHaveCount(1);
    await chat.getByRole('button',{name:'新开',exact:true}).click();
    await expect(chat.getByRole('separator',{name:'新开会话'})).toBeVisible();
    await editor.fill('shell-meter');
    await editor.press('Enter');
    await expect.poll(()=>windows.length).toBe(4);
    const footer=chat.locator('.conversation-status-metrics');
    for(const reload of [false,true]) {
      if(reload) await page.reload();
      await expect(footer).toContainText('本轮 Tokens');
      await expect(footer).toContainText('Cache 75%');
      await expect(footer).toContainText('Context 192K | 25%');
    }
    proceed!();
    await expect(chat.getByText('measured',{exact:true})).toBeVisible();
    await expect(footer.getByLabel('Cumulative token usage')).toContainText('96K');
    await expect(footer).toContainText('Context 192K | 25%');
    await expect(footer).not.toContainText('本轮 Tokens');
  } finally {
    proceed?.();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

for(const cli of ['opencode','deepseek','pi'])test(cli+' reconciles live sends, tool receipts, history and reload',async({page},info)=>{
  test.setTimeout(90_000);
  await prepareProjects(page);
  let advance: (() => void) | undefined;
  const requested:string[]=[];
  const efforts:(string|undefined)[]=[];
  let meterRequests=0;
  const server=createServer(async(req,res)=>{
    let body='';
    for await(const chunk of req)body+=chunk;
    const input=JSON.parse(body);
    requested.push(input.model);
    efforts.push(input.reasoning?.effort);
    if(input.test==='reject'){ res.writeHead(429).end('private upstream'); return; }
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    if((input.test==='meter'||input.test==='shell-meter')&&++meterRequests<=4){
      if(meterRequests===2||meterRequests===3){
        res.write('data: {"type":"response.output_item.added","item":{"type":"function_call","name":"write"}}\n\n');
        const args=(delta:string)=>res.write('data: '+JSON.stringify({type:'response.function_call_arguments.delta',delta})+'\n\n');
        args('{"path":"demo.html","content":"<main>正在绘制\\n');
        await new Promise<void>(resolve=>{advance=resolve;res.once('close',resolve);});
        args('x'.repeat(5006)+'骑车</main> token=demo-private"}');
      }
      await new Promise<void>(resolve=>{advance=resolve;res.once('close',resolve);});
    }
    if(input.test==='stream'){
      const delta=(text:string)=>res.write('data: '+JSON.stringify({type:'response.output_text.delta',delta:text})+'\n\n');
      const pause=()=>new Promise<void>(resolve=>{advance=resolve;res.once('close',resolve);});
      res.flushHeaders();
      await pause();
      res.write('event: ping\n\n: PING\n\ndata: {"type":"response.created"}\n\n');
      await pause();
      res.write('data: {"type":"response.reasoning_summary_text.delta","delta":"可见思考摘要"}\n\n');
      await pause();
      delta('首段');
      await pause();
      delta('追加');
      await pause();
      res.write('data: {"type":"response.output_text.done"}\n\n');
      await pause();
      res.write(': PING\n\n');
      await pause();
      const args=(delta:string)=>res.write('data: '+JSON.stringify({type:'response.function_call_arguments.delta',delta})+'\n\n');
      res.write('data: {"type":"response.output_item.added","item":{"type":"function_call","name":"read"}}\n\n');
      args('私密😀');
      await pause();
      args('HTML');
      res.write('data: {"type":"response.function_call_arguments.done"}\n\n');
      await pause();
      delta('完毕');
      await pause();
    }
    const data=JSON.stringify({type:'response.completed',response:{usage:{input_tokens:100,output_tokens:20,total_tokens:120,input_tokens_details:{cached_tokens:60},output_tokens_details:{reasoning_tokens:4}}}});
    res.write('data: '+data.slice(0,25));
    res.end(data.slice(25)+'\n\ndata: [DONE]\n\n');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const id='test'+cli+info.retry;
  const label='127.0.0.1:'+(server.address() as AddressInfo).port+' · '+id;
  const path='/api/agent-management/'+cli+'/providers';
  const errors:string[]=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('response',r=>{if(r.status()>=400&&r.url().includes('/conversation?'))errors.push(String(r.status()));});
  try{
    const result=await page.request.post(path,{data:{id,name:id,kind:'api',apiKey:'test-only',fields:{
      baseUrl:'http://127.0.0.1:'+(server.address() as AddressInfo).port+'/v1',models:['model1','gpt-6.2-sol'],protocol:'responses'}}});
    expect(result.ok()).toBeTruthy();
    const catalog=await (await page.request.get('/api/projects')).json();
    const source=catalog.agents.find((agent:{id:string})=>agent.id===cli)
      .launch_providers.find((choice:{name:string})=>choice.name===label);
    expect(source.api_key_id).toBeTruthy();
    await page.route('**/api/codex/environments',route=>route.fulfill({json:{environments:[
      {id:'account:fixture',api_key_id:source.api_key_id,kind:'account',name:'Shared',auth_mode:'account',enabled:true,subscription_plan:'pro'}
    ]}}));
    await page.route('**/api/codex/environments/*/quota',route=>route.fulfill({json:{
      quota:{remainingPercent:92,usedPercent:8,checkedAt:'2026-12-29T01:37:01Z'}
    }}));
    await page.route('**/api/codex/environments/*/reset-credits',route=>route.fulfill({json:{usageCredits:{balance:'19724.88'}}}));
    await page.goto('/');
    await page.getByRole('button',{name:'项目列表',exact:true}).click();
    await page.getByRole('button',{name:'打开项目 '+projectName}).click();
    const dialog=page.getByRole('dialog').last();
    await dialog.getByLabel('选择打开方式').selectOption(cli);
    await dialog.getByLabel('账号 / API Key',{exact:true}).selectOption({label});
    await dialog.getByLabel('模型',{exact:true}).selectOption('gpt-6.2-sol');
    await dialog.getByRole('button',{name:'新建 agent',exact:true}).click();
    const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
    const send=async(value:string)=>{
      const editor=chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
      await expect(chat.getByText('Event stream connected')).toBeVisible();
      await editor.fill(value);
      await expect(chat.getByRole('button',{name:/^(发送消息|加入批量)$/})).toBeEnabled();
      await editor.press('Enter');
    };
    const rows=()=>chat.locator('.session-chat-user-text,.session-chat-message.assistant .conversation-markdown').allTextContents();
    const assertSettled=async()=>{
      await expect(chat.getByText(/等待 Agent 接收|分页标识无效|恢复或重载时应用/)).toHaveCount(0);
      expect(errors).toEqual([]);
    };
    await expect(chat.getByRole('button',{name:'新开',exact:true})).toBeEnabled();
    await send('1');
    await expect(chat.getByText('first reply',{exact:true})).toBeVisible();
    const account=chat.locator('.conversation-active-account');
    await expect(account).toContainText('19724.88 Credits');
    await expect(account).toContainText('(92%)');
    await expect(account.locator('time')).toHaveAttribute('datetime','2026-12-29T01:37:01Z');
    await send('在不在啊');
    await expect(chat.getByText('second reply',{exact:true})).toBeVisible();
    const assertStartup=async()=>{
      const toggle=page.getByText('会话上下文',{exact:true});
      await toggle.click();
      const panel=page.locator('.session-chat-context-panel[open]');
      await expect(panel.getByRole('button',{name:/^平台/})).toContainText('tokens');
      await expect(panel.getByRole('button',{name:/^agent 自带/})).toContainText('tokens');
      await panel.getByRole('button',{name:'启动原文'}).click();
      const raw=page.getByRole('dialog',{name:'启动原文'});
      await expect(raw).toContainText('native instructions 1 token=[隐藏]');
      await expect(raw).not.toContainText('hide-me');
      await expect(raw).not.toContainText('not a system instruction');
      await page.keyboard.press('Escape');
      await toggle.click();
    };
    await assertStartup();
    const first=['1','first reply','在不在啊','second reply'];
    await expect.poll(rows).toEqual(first);
    await expect(chat.locator('article[data-phase="final"] .session-chat-message-statistics').filter({hasText:/1 round.*0 calls/})).toHaveCount(2);
    const footer=chat.getByLabel('Cumulative token usage');
    await expect(footer).toContainText('240');
    const settledCost=chat.getByText(/^本会话预估 .* USD$/);
    await expect(settledCost).toBeVisible();
    await expect(chat.getByLabel('Cache hit rate 60%')).toBeVisible();
    await expect(chat.getByLabel('View context token details')).toHaveAttribute('title',/latest request: 120 tokens/);
    await chat.getByLabel('View context token details').click();
    const details=page.getByRole('dialog',{name:'上下文 Token 详情'});
    await expect(details).toContainText('最近有回执的主请求');
    await expect(details.getByRole('rowheader',{name:'用户消息'})).toBeVisible();
    await expect(details).not.toContainText('hide-me');
    await page.keyboard.press('Escape');
    await expect(details).toBeHidden();
    await page.screenshot({path:info.outputPath(cli+'-ordinary.png')});
    await assertSettled();
    const models=chat.getByLabel('选择模型',{exact:true});
    await expect(chat.getByLabel('选择账号 / API Key',{exact:true}).locator('option:checked')).toHaveText(label);
    await expect(models).toBeEnabled();
    await models.hover();
    const tooltip=page.getByRole('tooltip');
    await expect(tooltip).toContainText('2026-11-17');
    await expect(tooltip).toContainText('官方 API 参考价');
    await expect(tooltip).toContainText('text、image');
    await expect(tooltip).toContainText('官方上下文');
    await expect(tooltip).toContainText('1,050,000 tokens');
    if(cli!=='opencode'){
      await expect(tooltip).toContainText('128,000 tokens');
      await expect(chat.getByLabel('View context token details')).toHaveAttribute('title',/window: 128,000 tokens/);
    }
    await expect(tooltip).not.toContainText('从下一轮消息开始使用');
    await expect(tooltip).not.toContainText('服务档位');
    await chat.getByText('second reply',{exact:true}).hover();
    const effort=chat.getByLabel('选择推理强度',{exact:true});
    await expect(effort).toHaveValue('default');
    expect(efforts.at(-1)).toBeUndefined();
    await models.selectOption('model1');
    await expect(effort).toHaveCount(0);
    await expect(models).toHaveValue('model1');
    await send('stream');
    await expect(chat.getByText('已连接模型服务，等待正文',{exact:true})).toBeVisible();
    await expect(chat.getByText('首段',{exact:true})).toHaveCount(0);
    advance!();
    await expect(chat.getByText('模型已响应，等待正文',{exact:true})).toBeVisible();
    expect(requested.at(-1)).toBe('model1');
    advance!();
    const summary = chat.locator('.session-chat-thinking-preview').filter({hasText:'可见思考摘要'});
    await expect(summary).toBeVisible();
    advance!();
    await expect(chat.getByText('首段',{exact:true})).toBeVisible();
    advance!();
    await expect(chat.getByText('首段追加',{exact:true})).toBeVisible();
    advance!();
    await expect(chat.getByText('等待模型继续输出',{exact:true})).toBeVisible();
    advance!();
    await expect(chat.getByText('等待模型继续输出 · 上游心跳 1 次',{exact:true})).toBeVisible();
    advance!();
    await expect(chat.getByText('正在生成 read 的调用参数 · 已接收 3 个字符',{exact:true})).toBeVisible();
    advance!();
    const toolProgress=chat.getByText('正在生成 read 的调用参数 · 已接收 7 个字符',{exact:true});
    await expect(toolProgress).toBeVisible();
    await expect(chat.locator('.session-chat-caret')).toHaveCount(0);
    await expect(chat).not.toContainText('私密');
    await page.reload();
    await expect(toolProgress).toBeVisible();
    await expect(summary).toBeVisible();
    await expect(chat.getByText('首段追加',{exact:true})).toBeVisible();
    await expect(models).toHaveValue('model1');
    await models.selectOption('gpt-6.2-sol');
    await expect(models).toHaveValue('gpt-6.2-sol');
    await effort.selectOption('low');
    await expect(effort).toHaveValue('low');
    advance!();
    await expect(chat.getByText('首段追加完毕',{exact:true})).toBeVisible();
    await expect(toolProgress).toHaveCount(0);
    await expect(chat.locator('.session-chat-caret')).toBeVisible();
    advance!();
    await expect(chat.locator('.session-chat-caret')).toHaveCount(0);
    await send('reject');
    await expect(chat.getByText(/HTTP 429/).first()).toBeVisible();
    await expect(chat.getByText('private upstream')).toHaveCount(0);
    expect(requested.at(-1)).toBe('gpt-6.2-sol');
    expect(efforts.at(-1)).toBe('low');
    await send('approve');
    await expect(chat.getByText('approved',{exact:true})).toBeVisible();
    await send('meter');
    await expect.poll(()=>meterRequests).toBe(1);
    await effort.selectOption('medium');
    await expect(effort).toHaveValue('medium');
    advance!();
    await expect.poll(()=>meterRequests).toBe(2);
    const draft=chat.getByLabel('正在生成的文件内容');
    const inspectDraft=async()=>{
      await expect(draft).toContainText('<main>正在绘制');
      await expect(draft.locator('main')).toHaveCount(0);
      advance!();
      await expect(draft).toContainText('骑车</main> token=[隐藏]');
      await expect(draft).not.toContainText('demo-private');
      expect(await draft.evaluate(el=>el.scrollWidth<=el.clientWidth+1 && el.scrollHeight-el.scrollTop<=el.clientHeight+2)).toBe(true);
    };
    await inspectDraft();
    const tool=chat.getByRole('button',{name:/agent_manager_agents.*失败/});
    for(const reload of [false,true]){
      if(reload)await page.reload();
      await expect(draft).toContainText('骑车</main> token=[隐藏]');
      await expect(chat.locator('.session-chat-progress-pending .session-chat-message-statistics').first()).toHaveAttribute('title', /Total 120.*Cache 60/);
      await expect(chat.locator('.session-chat-thinking')).toHaveCount(0);
      await expect(chat.locator('.session-chat-agent-icon [data-agent-icon="'+cli+'"]').first()).toBeVisible();
      await tool.click();
      const details=page.getByRole('dialog',{name:'工具调用详情'});
      await expect(details.locator('header')).toContainText('agent_manager_agents');
      await expect(details.locator('header')).toContainText('失败');
      await expect(details.getByRole('region',{name:'传入参数'})).toContainText('list');
      await expect(details.getByRole('region',{name:'输出结果'})).toContainText('Permission denied');
      await expect(details).not.toContainText('hidden-input');
      await page.keyboard.press('Escape');
    }
    advance!();
    const stats=chat.locator('article[data-phase="final"] .session-chat-message-statistics').filter({hasText:/2 rounds.*1 call/});
    await expect(stats.first()).toHaveAttribute('title',/Total 240.*Cache 120.*Output 40[\s\S]*Estimated USD: (?!unknown)/);
    await expect(draft).toHaveCount(0);
    expect(efforts.slice(-2)).toEqual(['low','low']);
    await page.reload();
    await expect.poll(rows).toEqual([...first,'stream','首段追加完毕','reject','approve','approved','meter','measured']);
    await expect(summary).toBeVisible();
    await expect(stats.first()).toHaveAttribute('title',/Total 240[\s\S]*Estimated USD: (?!unknown)/);
    await assertSettled();
    const signal=(state:string)=>page.getByRole('img',{name:({opencode:'openCode',deepseek:'dsh',pi:'Pi'}[cli]+' '+state),exact:true}).first();
    await expect(signal('本轮已结束 · 等待输入')).toBeVisible();
    await expect(footer).toContainText('600');
    await expect(settledCost).toBeVisible();
    await assertStartup();
    await expect(chat.getByLabel('View context token details')).toHaveAttribute('title',/latest request: 120 tokens/);
    await page.screenshot({path:info.outputPath(cli+'-receipts.png')});
    await send('ask');
    await page.getByRole('textbox',{name:'Which?',exact:true}).fill('chosen');
    await page.getByRole('button',{name:'提交回答',exact:true}).click();
    await expect(chat.getByText('chosen',{exact:true}).last()).toBeVisible();
    if(cli==='pi'){
      await send('wait');
      await expect(signal('运行中 · 原生执行记录')).toBeVisible();
      await send('不能上网？');
      await expect(chat.getByText('received 不能上网？',{exact:true})).toBeVisible();
      await page.reload();
      await expect(chat.getByText('不能上网？',{exact:true})).toHaveCount(1);
      await expect(chat.getByText('received 不能上网？',{exact:true})).toHaveCount(1);
      await assertSettled();
    }
    await send('wait');
    await expect(signal('运行中 · 原生执行记录')).toBeVisible();
    await chat.getByRole('button',{name:'停止当前执行'}).click();
    await expect(chat.getByText('任务已停止',{exact:true}).first()).toBeVisible();
    await expect(signal('本轮已中断')).toBeVisible();
    await send('1');
    await expect(chat.getByText('first reply',{exact:true})).toHaveCount(2);
    expect(efforts.at(-1)).toBe('medium');
    await expect(effort).toHaveValue('medium');
    await effort.selectOption('default');
    await expect(effort).toHaveValue('default');
    await expect(chat.getByRole('button',{name:'开启 Fast 模式'})).toHaveCount(0);
    await expect(chat.getByRole('button',{name:'压缩',exact:true})).toHaveCount(0);
    await expect(chat.getByRole('button',{name:'添加附件'})).toHaveCount(0);
    const latest=chat.locator('.session-chat-message.assistant').last();
    await page.context().grantPermissions(['clipboard-read','clipboard-write']);
    await latest.getByRole('button',{name:'复制Agent 回复'}).click();
    await expect.poll(()=>page.evaluate(()=>navigator.clipboard.readText())).toContain('first reply');
    await latest.getByRole('button',{name:'引用这条消息'}).click();
    await expect(chat.getByRole('group',{name:'待发送引用'})).toBeVisible();
    await send('quoted');
    await expect(chat.getByRole('button',{name:/跳到引用原消息/})).toBeVisible();
    await expect(chat.getByText('done',{exact:true}).last()).toBeVisible();
    await chat.getByRole('combobox',{name:'发送模式'}).selectOption('batch');
    await send('batched-one');
    await send('batched-two');
    await page.getByRole('button',{name:'发送批量内容',exact:true}).click();
    await expect(chat.getByText('done',{exact:true})).toHaveCount(2);
    await chat.getByRole('combobox',{name:'发送模式'}).selectOption('immediate');
    await chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'}).fill('brief check');
    await chat.getByRole('button',{name:'简要压缩',exact:true}).click();
    await expect(chat.getByRole('separator',{name:'简要压缩'})).toBeVisible();
    await expect(chat.getByText('brief check',{exact:true}).last()).toBeVisible();
    await expect(chat.getByText('brief answer',{exact:true})).toBeVisible();
    const checkArchivedUsage=async()=>{
      await expect(chat.getByRole('separator',{name:'简要压缩'})).toContainText(/120.*→ 100 Token/);
      await expect(chat.getByText('measured',{exact:true})).toHaveCount(1);
      await expect(stats).toHaveCount(1);
      await expect(stats).toHaveAttribute('title',/Total 240.*Cache 120.*Output 40[\s\S]*Estimated USD: (?!unknown)/);
    };
    await checkArchivedUsage();
    await page.reload();
    await checkArchivedUsage();
    await chat.getByRole('button',{name:'新开',exact:true}).click();
    await expect(chat.getByRole('separator',{name:'新开会话'})).toBeVisible();
    await checkArchivedUsage();
    await send('post-reset');
    // The optimistic bubble can precede the POST. Reload only after the agent's receipt.
    const resetInput=chat.getByRole('article').filter({has:page.getByText('post-reset',{exact:true})});
    await expect(resetInput.getByRole('status',{name:'已发送'})).toBeVisible();
    await page.reload();
    await expect(chat.getByText('post-reset',{exact:true})).toHaveCount(1);
    await checkArchivedUsage();
    await expect(chat.getByText('fresh answer',{exact:true})).toHaveCount(1);
    await expect(chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toHaveText('');
    await page.setViewportSize({width:390,height:844});
    await expect(chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toBeInViewport();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    await expect(chat.getByText('fresh answer',{exact:true})).toBeInViewport();
    await send('shell-meter');
    await expect.poll(()=>meterRequests).toBe(3);
    await inspectDraft();
    await expect(draft).toBeInViewport();
    advance!();
    await expect.poll(()=>meterRequests).toBe(4);
    const progress=chat.locator('.session-chat-progress').filter({hasText:'正在检查文件'});
    const header=progress.locator('summary .session-chat-message-statistics');
    const step=progress.locator('.session-chat-progress-entry').filter({hasText:'正在检查文件'}).locator('.session-chat-message-statistics');
    for(const reload of [false,true]){
      if(reload)await page.reload();
      await expect(header).toHaveAttribute('title',/Total 120.*Cache 60.*Estimated USD: (?!unknown)/);
      await expect(header).toContainText('1 round | 1 call');
      await expect(step).toHaveAttribute('title',/Total 120.*Cache 60/);
      await expect(progress.locator('.session-chat-progress-pending .session-chat-message-statistics')).toHaveText('等待用量回执');
    }
    const shell = chat.locator('.session-chat-live-tool').filter({hasText:'printf start'});
    await expect(shell).toBeVisible();
    await expect(chat.getByText('等待模型响应',{exact:true})).toHaveCount(0);
    await expect(shell).not.toContainText('hidden-input');
    const status = shell.locator('.conversation-card-meta');
    await expect(status).toHaveText('失败');
    expect(await status.evaluate(el=>el.scrollWidth <= el.clientWidth)).toBe(true);
    await chat.locator('.session-chat-progress-pending').last().screenshot({path:info.outputPath(cli+'-tool.png')});
    await shell.click();
    const detail = page.getByRole('dialog',{name:'工具调用详情'});
    await detail.getByRole('button',{name:'加载完整命令'}).click();
    await expect(detail).toContainText('verify-full-command');
    await expect(detail).not.toContainText('hidden-input');
    await detail.getByRole('button',{name:'关闭工具调用详情'}).click();
    await expect(detail).toHaveCount(0);
    advance!();
    await expect(chat.getByText('measured',{exact:true})).toHaveCount(2);
    await expect(progress.locator('.session-chat-final-meta .session-chat-message-statistics')).toHaveAttribute('title',/Total 240.*Cache 120/);
    await expect(progress.locator('.session-chat-final-step .session-chat-message-statistics')).toHaveAttribute('title',/Total 120.*Cache 60/);
    await expect(step).toHaveAttribute('title',/Total 120.*Cache 60/);
    await expect(footer).toContainText('360');
    await assertSettled();
    await page.screenshot({path:info.outputPath(cli+'-narrow.png')});
    await page.setViewportSize({width:1280,height:720});
    await assertSettled();
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});

test.describe('managed mobile conversation',()=>{
  test.use({hasTouch:true,isMobile:true,viewport:{width:375,height:812},
    userAgent:'Mozilla/5.0 (iPhone) AppleWebKit/605.1.15 Mobile/15E148'});
  for(const cli of ['opencode','deepseek','pi'])test(cli+' sends twice on a phone without duplicate or pending rows',async({page}, info)=>{
    await prepareProjects(page);
    // Different mobile scenarios must not collapse into one credential in the shared catalog.
    const id='mobile'+cli+info.retry;
    const label='127.0.0.1:1 · '+id;
    const created=await page.request.post('/api/agent-management/'+cli+'/providers',{data:{
      id,name:id,kind:'api',apiKey:'fixture-only-'+id,fields:{baseUrl:'http://127.0.0.1:1/v1',models:['fixture','other'],defaultModel:'other',protocol:'responses'}
    }});
    expect(created.ok()).toBeTruthy();
    await page.goto('/');
    await page.getByRole('button',{name:'在 '+projectName+' 新建 agent'}).tap();
    const dialog=page.getByRole('dialog').last();
    await dialog.getByLabel('类型').selectOption(cli);
    await dialog.getByLabel('账号',{exact:true}).selectOption({label});
    await dialog.getByRole('button',{name:'新建 agent',exact:true}).tap();
    const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
    const models=chat.getByLabel('选择模型',{exact:true});
    await expect(chat.getByLabel('选择账号 / API Key',{exact:true}).locator('option:checked')).toHaveText(label);
    await expect(models).toBeEnabled();
    await models.selectOption('fixture');
    await expect(models).toHaveValue('fixture');
    for(const [text,reply] of [['1','first reply'],['在不在啊','second reply']]){
      await chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'}).fill(text);
      await chat.getByRole('button',{name:'发送消息',exact:true}).tap();
      await expect(chat.getByText(reply,{exact:true})).toBeVisible();
    }
    await expect(chat.locator('.session-chat-user-text')).toHaveText(['1','在不在啊']);
    await expect(chat.getByText(/等待 Agent 接收|分页标识无效|恢复或重载时应用/)).toHaveCount(0);
    await expect(chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'})).toBeInViewport();
    expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
    await page.screenshot({path:info.outputPath(cli+'-phone.png')});
  });
});

test('switches managed engines in place and sends after reload', async ({page}, info) => {
  await prepareProjects(page);
  const id = 'transfer' + info.retry;
  const label='127.0.0.1:1 · '+id;
  for (const cli of ['pi','deepseek','opencode']) {
    const created = await page.request.post('/api/agent-management/'+cli+'/providers', {data:{
      id,name:id,kind:'api',apiKey:'fixture-only-'+id,fields:{baseUrl:'http://127.0.0.1:1/v1',models:['fixture','other'],protocol:'responses'}
    }});
    expect(created.ok()).toBeTruthy();
  }
  await page.goto('/');
  await page.getByRole('button',{name:'项目列表',exact:true}).click();
  await page.getByRole('button',{name:'打开项目 '+projectName}).click();
  const dialog=page.getByRole('dialog').last();
  await dialog.getByLabel('选择打开方式').selectOption('opencode');
  await dialog.getByLabel('账号 / API Key',{exact:true}).selectOption({label});
  await dialog.getByRole('button',{name:'新建 agent',exact:true}).click();
  const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
  const select=chat.getByLabel('选择 Engine',{exact:true});
  const editor=chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
  const matchingAccounts = chat.getByLabel('选择账号 / API Key',{exact:true})
    .getByRole('option',{name:label,exact:true});
  await expect(select).toBeEnabled();
  await expect(matchingAccounts).toHaveCount(1);
  await editor.fill('source-question');
  await editor.press('Enter');
  await expect(chat.getByText('done',{exact:true})).toBeVisible();
  for (const target of ['pi','deepseek']) {
    await select.selectOption(target);
    const transfer=page.getByRole('dialog').last();
    await expect(transfer.getByLabel('目标账号').getByRole('option',{name:label,exact:true})).toHaveCount(1);
    await transfer.getByLabel('目标账号').selectOption({label});
    await transfer.getByLabel('目标模型').selectOption('other');
    await transfer.getByRole('radio',{name:'完整迁移'}).check();
    await transfer.getByRole('button',{name:'切换 Engine',exact:true}).click();
    await expect(select).toHaveValue(target);
    await page.reload();
    await expect(matchingAccounts).toHaveCount(1);
    await expect(select).toHaveValue(target);
    await expect(chat.getByLabel('选择模型',{exact:true})).toHaveValue('other');
    await editor.fill('check-import');
    await editor.press('Enter');
    await expect(chat.getByText('imported',{exact:true}).last()).toBeVisible();
  }
});

test('selects a different account inside dsh and persists that binding after reload',async({page},info)=>{
  await prepareProjects(page);
  for(const id of ['source','target']){
    const response=await page.request.post('/api/agent-management/deepseek/providers',{data:{
      id:'account-'+id,name:'Account '+id,kind:'api',apiKey:'fixture-only-account-'+id,
      fields:{baseUrl:'http://127.0.0.1:1/v1',models:id==='source'?['original']:['first','preferred'],
        defaultModel:id==='source'?'original':'preferred',protocol:'responses'},
    }});
    expect(response.ok()).toBeTruthy();
  }
  await page.goto('/');
  await page.getByRole('button',{name:'项目列表',exact:true}).click();
  await page.getByRole('button',{name:'打开项目 '+projectName}).click();
  const create=page.getByRole('dialog').last();
  await create.getByLabel('选择打开方式').selectOption('deepseek');
  await create.getByLabel('账号 / API Key',{exact:true}).selectOption({label:'127.0.0.1:1 · Account source'});
  await create.getByRole('button',{name:'新建 agent',exact:true}).click();
  const chat=page.getByRole('region',{name:'会话对话'}).filter({visible:true});
  const account=chat.getByLabel('选择账号 / API Key',{exact:true});
  const editor=chat.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
  await expect(account).toBeEnabled();
  await expect(account.locator('option:checked')).toHaveText('127.0.0.1:1 · Account source');
  await editor.fill('source-question');
  await editor.press('Enter');
  await expect(chat.getByText('done',{exact:true})).toBeVisible();
  await editor.fill('unsent draft');
  const dialog=page.getByRole('dialog',{name:'切换账号 / API Key'});
  for(const action of ['取消','切换账号']){
    await expect(account).toBeEnabled();
    await account.selectOption({label:'127.0.0.1:1 · Account target'});
    await expect(dialog.getByLabel('目标模型')).toHaveValue('preferred');
    await expect(dialog.getByRole('radio',{name:'完整迁移'})).toBeChecked();
    await dialog.getByRole('button',{name:action,exact:true}).click();
    await expect(dialog).toHaveCount(0);
    await expect(account.locator('option:checked')).toHaveText(action==='取消'?'127.0.0.1:1 · Account source':'127.0.0.1:1 · Account target');
    await expect(editor).toHaveText('unsent draft');
  }
  await page.reload();
  await expect(account.locator('option:checked')).toHaveText('127.0.0.1:1 · Account target');
  await expect(chat.getByLabel('选择模型',{exact:true})).toHaveValue('preferred');
  await expect(chat.getByLabel('选择 Engine',{exact:true})).toHaveValue('deepseek');
  await page.screenshot({path:info.outputPath('account.png')});
  await editor.fill('check-import');
  await editor.press('Enter');
  await expect(chat.getByText('imported',{exact:true}).last()).toBeVisible();
});

test('shows a migrated native and two local bindings as one ordinary editable Key', async ({page}) => {
  await prepareProjects(page);
  const {execFileSync} = await import('node:child_process');
  const {createRequire} = await import('node:module');
  const {readFile, writeFile, rm} = await import('node:fs/promises');
  const root = join(process.cwd(),'.test-data','e2e');
  const path = join(root,'agentmanager.db');
  const home = join(root,'home','.codex');
  const config = join(home,'config.toml');
  const original = await readFile(config).catch(()=>null);
  const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
  const db = new Database(path,{fileMustExist:true});
  const keys = ['codex','opencode','deepseek','api-library','api-upstreams','codex_provider_secret:native',
    'opencode_provider_secret:old-open','deepseek_provider_secret:old-dsh'].map(key=>'agent_management_'+key);
  const {createHash} = await import('node:crypto');
  const alias = createHash('sha256').update(JSON.stringify(['opencode','old-open'])).digest('hex').slice(0,24);
  keys.push('agent_management_api-library_provider_secret:_key_'+alias);
  const filter = `key IN (${keys.map(()=>'?').join(',')})`;
  const snapshot = db.prepare(`SELECT key,value FROM settings WHERE ${filter}`).all(...keys);
  try {
    await mkdir(home,{recursive:true});
    await writeFile(config,'model_provider = "fixture"\nmodel = "sol"\n[model_providers.fixture]\nbase_url = "https://migration.invalid/v1"\nenv_key = "FIXTURE_ONLY"\n');
    execFileSync(process.execPath,['--import','tsx','--input-type=module','-e',`
      import './src/services/agents/index.ts';
      import {openWorkerDatabase, getDb, closeDb} from './src/db/index.ts';
      import {sealAgentSecret, writeAgentManagement} from './src/services/agents/management-store.ts';
      import {migrateNativeApiKey} from './src/services/agents/api-upstreams.ts';
      openWorkerDatabase(process.env.AGENTMANAGER_DB_PATH,false);
      const baseUrl='https://migration.invalid/v1';
      for (const [agent,id] of [['codex','native'],['opencode','old-open'],['deepseek','old-dsh']]) {
        const native=id==='native';
        const fields={baseUrl,models:['astra','sol'],defaultModel:native?'sol':'astra',providerRateMultiplier:'0.04',
          modelContextOverrides:JSON.stringify({astra:{context_window:250000},sol:{context_window:250000}})};
        writeAgentManagement(agent,{defaults:{},providers:[{id,enabled:true,kind:native?'native':'api',name:native?'single-key':id,fields}]});
        getDb().prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run('agent_management_'+agent+'_provider_secret:'+id,sealAgentSecret('fixture-only',agent+'-provider:'+id));
      }
      migrateNativeApiKey({baseUrl,name:'single-key',opencode:'old-open',deepseek:'old-dsh'});
      closeDb();
    `],{cwd:join(process.cwd(),'server'),env:{...process.env,AGENTMANAGER_DB_PATH:path,CODEX_HOME:home}});
    const checkLaunchDefaults = async (name:string) => {
      const {agents} = await (await page.request.get('/api/projects')).json();
      for (const [id,defaultModel] of Object.entries({pi:'sol',freehand:'sol',opencode:'astra',deepseek:'astra'})) {
        const engine = agents.find((agent:{id:string}) => agent.id===id);
        const matches = engine.launch_providers.filter((provider:{name:string}) => provider.name.includes(name));
        expect(matches,id).toMatchObject([{defaultModel}]);
      }
    };
    await checkLaunchDefaults('single-key');
    await page.goto('/');
    await showProviderSettings(page);
    const group = page.getByRole('table',{name:'上游与 Key'});
    await expect(group.getByRole('button',{name:'收起上游 migration.invalid'})).toBeVisible();
    await expect(group.getByRole('button',{name:'编辑 Key single-key'})).toBeVisible();
    await expect(group.getByRole('button',{name:'删除 Key single-key'})).toBeDisabled();
    await expect(group.locator('tbody > tr').filter({hasText:/single-key|old-open|old-dsh/})).toHaveCount(1);
    await group.getByRole('button',{name:'编辑 Key single-key'}).click();
    const dialog = page.getByRole('dialog',{name:/编辑 Key/});
    await dialog.getByText('各引擎默认模型').click();
    await expect(dialog.getByLabel('Codex 默认模型')).toHaveValue('sol');
    await expect(dialog.getByLabel('openCode 默认模型')).toHaveValue('astra');
    await expect(dialog.getByLabel('sol 上下文长度')).toHaveValue('250000');
    await dialog.getByLabel('Key 名称').fill('updated-fixture');
    await dialog.getByRole('button',{name:'保存 Key'}).click();
    await expect(group.getByRole('button',{name:'编辑 Key updated-fixture'})).toBeVisible();
    await page.reload();
    await showProviderSettings(page);
    await expect(group.getByRole('button',{name:'编辑 Key updated-fixture'})).toHaveCount(1);
    await checkLaunchDefaults('updated-fixture');
    await expect(group.locator('tbody > tr').filter({hasText:/updated-fixture|single-key|old-open|old-dsh/})).toHaveCount(1);
  } finally {
    db.transaction(()=>{
      db.prepare(`DELETE FROM settings WHERE ${filter}`).run(...keys);
      for (const row of snapshot) db.prepare('INSERT INTO settings(key,value) VALUES(@key,@value)').run(row);
    })();
    db.close();
    if (original) await writeFile(config,original);
    else await rm(config,{force:true});
  }
});

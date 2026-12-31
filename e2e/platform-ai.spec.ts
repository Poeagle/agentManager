import { expect, test } from './settings-fixture';
import { createServer } from 'node:http';
import { createHmac, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import {configureTransferTarget, expectSharedProvider, selectSharedProvider} from './engine-transfer';

async function fixtureNativeChannelEngine() {
  const root = join(process.cwd(), '.test-data/e2e');
  const history = join(root, 'home/.codex/sessions');
  mkdirSync(history, {recursive:true});
  const engine = createServer();
  const {WebSocketServer} = createRequire(import.meta.url)('../server/node_modules/ws') as typeof import('../server/node_modules/ws');
  const sockets = new WebSocketServer({server:engine});
  const directories = new Map<string,string>();
  const turns: Array<{threadId:string;clientUserMessageId:string;input:Array<{type:string;text?:string}>}> = [];
  const queued = new Map<string, any[]>();
  const record = (id: string, type: string, payload: unknown) => appendFileSync(join(history, 'rollout-'+id+'.jsonl'),
    JSON.stringify({type, timestamp:new Date().toISOString(), payload})+'\n');
  const finish = (params: any) => {
    turns.push(params);
    const turn = randomUUID();
    const workflow=params.input[0].text.includes('编写本次发布报告');
    const answer = workflow?'## 本次交付完成\n\n| 类别 | 更新内容 |\n| --- | --- |\n| 新功能 | 支持按日期导出 |\n| 修复 | 修复跨日统计 |\n\nWindows 累积日志已更新。':'原生会话已接收';
    if(workflow){
      const send=(method:string,body:object)=>{
        for(const client of sockets.clients)client.send(JSON.stringify({method,params:{threadId:params.threadId,...body}}));
      };
      send('turn/started',{turn:{id:turn}});
      send('item/completed',{turnId:turn,item:{id:randomUUID(),type:'userMessage',clientId:params.clientUserMessageId,content:params.input}});
      send('item/completed',{turnId:turn,item:{id:randomUUID(),type:'agentMessage',phase:'final_answer',text:answer}});
      send('turn/completed',{turn:{id:turn,status:'completed'}});
    }
    record(params.threadId,'event_msg',{type:'task_started',turn_id:turn});
    record(params.threadId,'event_msg',{type:'user_message',turn_id:turn,message:params.input[0].text,client_user_message_id:params.clientUserMessageId});
    record(params.threadId,'response_item',{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:answer}]});
    record(params.threadId,'event_msg',{type:'task_complete',turn_id:turn,last_agent_message:answer});
    return {id:turn,status:'completed'};
  };
  sockets.on('connection', socket => socket.on('message', data => {
    const {id,method,params} = JSON.parse(data.toString());
    if (!id) return;
    let threadId = params?.threadId;
    let result: unknown = {};
    if (method==='thread/start') {
      threadId = randomUUID();
      directories.set(threadId,params.cwd);
      writeFileSync(join(history,'rollout-'+threadId+'.jsonl'),'');
      record(threadId,'session_meta',{id:threadId,cwd:params.cwd,model_provider:'openai'});
    }
    if (['thread/start','thread/resume','thread/read'].includes(method)) {
      result = {thread:{id:threadId,cwd:directories.get(threadId),model:'model-a',modelProvider:'openai',status:{type:'idle'}},sandbox:{type:'dangerFullAccess'},approvalPolicy:'never'};
    }
    if (method==='initialize') result={userAgent:'codex/0.166.0'};
    if (method==='config/read') result={config:{model:'model-a',model_provider:'openai'}};
    if (method==='model/list') result={data:[{model:'model-a',displayName:'Fixture',supportedReasoningEfforts:[{reasoningEffort:'high'}],defaultReasoningEffort:'high'}]};
    if (method==='thread/inject_items') for (const item of params.items) record(threadId,'response_item',item);
    if (method==='thread/list' || method==='thread/turns/list') result={data:[],nextCursor:null};
    if (method==='thread/queue/list') result={data:queued.get(threadId) ?? []};
    if (method==='thread/queue/add') queued.set(threadId,[{...params,id:randomUUID()}]);
    if (method==='thread/queue/start') {
      const next = queued.get(threadId)?.shift();
      if (next) result={turn:finish(next),clientUserMessageId:next.clientUserMessageId};
    }
    if (method==='turn/start') result={turn:finish(params)};
    socket.send(JSON.stringify({id,result}));
  }));
  await new Promise<void>(resolveListen => engine.listen(join(root,'codex.sock'),resolveListen));
  return {turns, record, directories, close:async () => {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>(resolveClose => sockets.close(() => resolveClose()));
    await new Promise<void>(resolveClose => engine.close(() => resolveClose()));
  }};
}

test('retires web dispatch, preserves records and runs a signed channel without an auxiliary model', async ({page},testInfo) => {
  test.setTimeout(90000);
  const engine = await fixtureNativeChannelEngine();
  const deliveries: Array<{body: string; headers: Record<string, unknown>}> = [];
  const modelRequests: any[] = [];
  const probeRequests: any[] = [];
  const server=createServer(async (request,response) => {
    let body='';for await (const chunk of request) body+=chunk;
    response.setHeader('Content-Type','application/json');
    if (request.url==='/delivery') {
      deliveries.push({body,headers:request.headers});response.end('{}');return;
    }
    if (request.url==='/v1/models' && request.method==='GET') {
      expect(request.headers.authorization).toBe('Bearer e2e-platform-ai-secret');
      response.end(JSON.stringify({data:[{id:'e2e-text-model'},{id:'e2e-tools-model'}]}));return;
    }
    const payload=JSON.parse(body);
    if (payload.messages[0]?.content==='This is a connectivity test. Reply with OK.') {
      probeRequests.push(payload);response.end(JSON.stringify({choices:[{message:{content:'OK'}}]}));return;
    }
    modelRequests.push(payload);
    response.end(JSON.stringify({choices:[{message:{content:'unexpected'}}]}));
  });
  await new Promise<void>(resolveListen => server.listen(0,'127.0.0.1',resolveListen));
  const address=server.address();
  if (!address || typeof address==='string') throw new Error('Cannot start test provider');
  const provider=`http://127.0.0.1:${address.port}`;
  let previousGuard:string|undefined;
  try {
    const auth=await (await page.request.get('/api/auth/status')).json();
    expect((await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}})).ok()).toBeTruthy();
    expect((await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true'}}})).ok()).toBe(true);
    // The default policy is disabled. This scenario explicitly exercises
    // a channel reminder at 90% occupancy and the resulting brief handoff.
    previousGuard=(await (await page.request.get('/api/settings')).json()).settings.conversation_send_guard;
    const policy={enabled:true,rules:[{action:'remind',conditions:{operator:'or',conditions:[{type:'context_percent',value:80}]}}]};
    expect((await page.request.put('/api/settings',{data:{settings:{conversation_send_guard:JSON.stringify(policy)}}})).ok()).toBe(true);
    await page.goto('/');
    await page.getByTitle('My account').click();
    const navigation=page.getByRole('navigation',{name:'平台管理分类'});
    await expect(navigation.getByRole('button',{name:'平台 AI',exact:true})).toHaveCount(0);
    expect((await page.request.post('/api/platform-ai/messages',{data:{content:'test',request_id:'removed'}})).status()).toBe(404);
    await navigation.getByRole('button',{name:'Agent API',exact:true}).click();
    await expect(page.getByText('平台能力目录',{exact:true})).toBeVisible();
    await page.getByText('平台能力目录',{exact:true}).click();
    await page.getByLabel('搜索平台能力').fill('platform-ai/deliveries');
    await expect(page.getByText('GET /api/platform-ai/deliveries',{exact:true})).toBeVisible();
    await navigation.getByRole('button',{name:'平台设置',exact:true}).click();
    const dialog=page.getByRole('dialog',{name:'平台管理'});
    await dialog.getByRole('button',{name:'辅助模型',exact:true}).click();
    await dialog.getByRole('radio',{name:/外部 API/}).check();
    const beforeProbe=await (await page.request.get('/api/platform-ai/config')).json();
    await dialog.getByLabel('模型 API 地址',{exact:true}).fill(provider+'/v1');
    await dialog.getByRole('form',{name:'辅助模型配置'}).getByLabel('API Key',{exact:true}).fill('e2e-platform-ai-secret');
    await dialog.getByRole('button',{name:'获取模型列表',exact:true}).click();
    await expect(dialog.getByLabel('选择探测到的模型')).toBeVisible();
    await dialog.getByLabel('选择探测到的模型').selectOption('e2e-tools-model');
    await expect(dialog.getByLabel('模型名称',{exact:true})).toHaveValue('e2e-tools-model');
    await dialog.getByRole('button',{name:'测试连通性',exact:true}).click();
    await expect(dialog.getByRole('status')).toContainText('测试通过，可用于辅助模型');
    expect(probeRequests).toHaveLength(1);
    expect(await (await page.request.get('/api/platform-ai/config')).json()).toEqual(beforeProbe);
    await page.screenshot({path:testInfo.outputPath('platform-ai-model-probes.png')});
    await dialog.getByLabel('启用辅助模型',{exact:true}).check();
    await dialog.getByRole('button',{name:'保存模型配置',exact:true}).click();
    await expect(dialog.getByRole('status')).toHaveText('配置已保存');
    await dialog.getByLabel('启用辅助模型',{exact:true}).uncheck();
    await dialog.getByRole('button',{name:'保存模型配置',exact:true}).click();
    await expect(dialog.getByRole('status')).toHaveText('配置已保存');
    await expect(dialog.getByRole('button',{name:'渠道与用户映射',exact:true})).toHaveCount(0);
    await expect(dialog.getByRole('button',{name:'项目通知',exact:true})).toHaveCount(0);
    await page.getByRole('button',{name:'关闭平台管理'}).click();
    await page.getByRole('button',{name:'SuperAgent',exact:true}).click();
    await page.getByRole('button',{name:'添加渠道目录'}).click();
    const directory = page.getByRole('dialog',{name:'添加渠道目录'});
    await directory.getByRole('combobox',{name:'渠道目录'}).selectOption('webhook');
    await directory.getByRole('button',{name:'添加目录'}).click();
    await page.getByRole('button',{name:'添加Webhook渠道'}).click();
    const connections=page.getByRole('dialog',{name:'添加Webhook渠道'});
    await connections.getByLabel('渠道名称',{exact:true}).fill('E2E 外部网关');
    await expect(connections.getByText('通用 Webhook / 外部网关',{exact:true})).toBeVisible();
    await expect(connections.getByRole('combobox',{name:'渠道类型'})).toHaveCount(0);
    await connections.getByLabel('回复接收地址',{exact:true}).fill(provider+'/delivery');
    const secret='e2e-gateway-signing-secret-'.repeat(2);
    await connections.getByLabel('HMAC 签名密钥（至少 32 字符）',{exact:true}).fill(secret);
    await connections.getByLabel('启用此渠道',{exact:true}).check();
    await connections.getByRole('button',{name:'保存渠道',exact:true}).click();
    await expect(connections).toHaveCount(0);
    const channels=await (await page.request.get('/api/platform-ai/channels')).json();
    const channel=channels.channels.find((item: any) => item.name==='E2E 外部网关');
    await expect(page.getByRole('group',{name:'Webhook渠道目录'}).getByRole('button',{name:'E2E 外部网关',exact:true})).toBeVisible();
    const channelMessage = async (message_id: string, content: string) => {
      const raw = JSON.stringify({message_id,user_id:'external-admin',chat_id:'external-chat',content});
      const timestamp = String(Math.floor(Date.now()/1000));
      const signature = createHmac('sha256',secret).update(timestamp+'.'+raw).digest('hex');
      return page.request.post(channel.callback_path,{data:raw,
        headers:{'Content-Type':'application/json','X-Platform-Timestamp':timestamp,'X-Platform-Signature':signature}});
    };
    expect((await channelMessage('binding-source','从目标群发出的消息')).status()).toBe(403);
    await page.getByRole('button',{name:'添加用户绑定：E2E 外部网关'}).click();
    const binding = page.getByRole('dialog',{name:'添加用户绑定'});
    const users=await (await page.request.get('/api/users')).json();
    const admin=users.users.find((user: any) => user.username==='e2e-admin');
    await binding.getByRole('combobox',{name:'最近消息来源'}).selectOption({label:'external-admin · 群聊'});
    await binding.getByLabel('绑定平台用户').selectOption(admin.id);
    await binding.getByRole('button',{name:'保存用户绑定',exact:true}).click();
    await expect(binding).toHaveCount(0);
    const chatList = page.getByRole('group',{name:'E2E 外部网关的会话'});
    await expect(chatList.getByRole('button',{name:'聊天',exact:true})).toHaveAttribute('aria-current','page');
    const listChats = async () => {
      const {tabs} = await (await page.request.get('/api/platform-ai/channel-tabs')).json();
      return tabs.find((tab: {channel_id:string}) => tab.channel_id === channel.id).conversations;
    };
    const initialChats = await listChats();
    expect(initialChats).toEqual([expect.objectContaining({id:expect.any(String),address:'external-chat',kind:'chat'})]);
    const [chat] = initialChats;
    const sendChannelMessage = async (messageId: string, content: string) => {
      const response = await channelMessage(messageId,content);
      expect(response.ok()).toBe(true);
      expect(await response.json()).toMatchObject({accepted:true});
    };
    await sendChannelMessage('external-message-1','外部渠道：列出我的项目');
    await sendChannelMessage('external-message-1','外部渠道：列出我的项目');
    await expect.poll(() => deliveries.length, {timeout:15000}).toBe(1);
    const delivered=deliveries[0];
    const sentTimestamp = String(delivered.headers['x-platform-timestamp']);
    expect(delivered.headers['x-platform-signature']).toBe(createHmac('sha256',secret).update(sentTimestamp+'.'+delivered.body).digest('hex'));
    expect(delivered.headers['idempotency-key']).toBe(JSON.parse(delivered.body).delivery_id);
    expect(JSON.parse(delivered.body)).toMatchObject({user_id:'external-admin',chat_id:'external-chat',content:'原生会话已接收'});
    expect(engine.turns).toHaveLength(1);
    const originalThread = engine.turns[0].threadId;
    const context = readFileSync(join(process.cwd(),'.test-data/e2e/home/.codex/sessions','rollout-'+originalThread+'.jsonl'),'utf8');
    expect(context).toContain('<agents_channel_role>');
    expect(context).not.toContain('<octoally_');
    expect(context).toContain('平台已有信息或 API 能解决的事');
    expect(context).toContain('自主判断');
    expect(context).not.toMatch(/能马上派工就先派|最后问一个具体问题/);
    const usage = {input_tokens:850,output_tokens:50,total_tokens:900};
    engine.record(originalThread,'event_msg',{type:'token_count',info:{
      total_token_usage:usage,last_token_usage:usage,model_context_window:1000,
    }});
    const followup = '外部渠道：继续上一条';
    await sendChannelMessage('external-message-2',followup);
    await sendChannelMessage('external-message-2',followup);
    expect(await listChats()).toEqual([expect.objectContaining({id:chat.id,address:'external-chat',kind:'chat'})]);
    const readFollowup = async () => {
      const archive = await (await page.request.get('/api/platform-ai/conversations/'+chat.id)).json();
      return archive.messages.filter((message: {content:string}) => message.content === followup);
    };
    await expect.poll(readFollowup).toEqual([expect.objectContaining({status:'done',error:null,native_client_id:expect.any(String)})]);
    await expect.poll(() => deliveries.length).toBe(2);
    expect(engine.turns).toHaveLength(2);
    const next = engine.turns[1];
    expect(next.threadId).not.toBe(originalThread);
    const content = next.input[0].text;
    expect(content).toContain('<agentmanager_brief_context>');
    expect(content).toContain('外部渠道：列出我的项目');
    expect(content).toContain(followup);
    expect(await readFollowup()).toEqual([expect.objectContaining({id:next.clientUserMessageId,native_client_id:next.clientUserMessageId})]);
    await expect(page.getByRole('dialog',{name:'发送前检查'})).toHaveCount(0);
    expect(modelRequests).toHaveLength(0);
    const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
    const db = new Database(join(process.cwd(), '.test-data/e2e/agentmanager.db'));
    try {
      db.prepare("INSERT INTO platform_ai_conversations(id,user_id,external_chat_id,external_user_id,title) VALUES ('legacy-chat',?,'web:archived',?,'上次巡检')").run(admin.id,admin.id);
      db.exec("INSERT INTO platform_ai_messages(id,conversation_id,external_id,role,content,status) VALUES ('old-result','legacy-chat','result','assistant','历史巡检已完成','done')");
    } finally {db.close();}
    await page.getByRole('button',{name:'通知记录',exact:true}).click();
    const records=page.getByRole('dialog',{name:'我的记录'});
    await expect(records.getByText(/E2E 外部网关 · 已投递/).first()).toBeVisible();
    await page.screenshot({path:testInfo.outputPath('deliveries.png')});
    await page.setViewportSize({width:390,height:844});
    await records.getByRole('button',{name:'历史对话'}).click();
    await expect(records.getByText('历史巡检已完成')).toBeVisible();
    await expect(records.getByRole('textbox')).toHaveCount(0);
    expect(await records.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
    await page.screenshot({path:testInfo.outputPath('archive-mobile.png')});
    await records.getByRole('button',{name:'历史任务'}).click();
    await expect(records.getByText(/仅供查阅/)).toBeVisible();
  } finally {
    if(previousGuard)await page.request.put('/api/settings',{data:{settings:{conversation_send_guard:previousGuard}}}).catch(()=>{});
    await page.request.put('/api/platform-ai/config',{data:{enabled:false}}).catch(()=>{});
    await new Promise<void>(resolveClose=>server.close(()=>resolveClose()));
    await engine.close();
  }
});

test('Channels lets members pin directories and grants personal connection setup through a custom role', async ({page,playwright,baseURL}) => {
  const admin = await playwright.request.newContext({baseURL});
  try {
    const {needsSetup} = await (await admin.get('/api/auth/status')).json();
    await expect(await admin.post(needsSetup?'/api/auth/setup':'/api/auth/login',{
      data:{username:'e2e-admin',password:'test-password'},
    })).toBeOK();
    const login = {username:'channel-role-member',password:'test-member-password'};
    const userResponse = await admin.post('/api/users',{data:{...login,role:'member',can_create_projects:true}});
    await expect(userResponse).toBeOK();
    const {user} = await userResponse.json();
    await expect(await page.request.post('/api/auth/login',{data:login})).toBeOK();
    await page.goto('/');
    const sidebar = page.getByRole('complementary',{name:'工作区导航'});
    await sidebar.getByRole('button',{name:'SuperAgent',exact:true}).click();
    const pinDirectory = async (id:string) => {
      await sidebar.getByRole('button',{name:'添加渠道目录'}).click();
      const dialog = page.getByRole('dialog',{name:'添加渠道目录'});
      await dialog.getByRole('combobox',{name:'渠道目录'}).selectOption(id);
      await dialog.getByRole('button',{name:'添加目录'}).click();
      await expect(dialog).toBeHidden();
    };
    await pinDirectory('wecom');
    const wecomDirectory = sidebar.getByRole('group',{name:'企微渠道目录'});
    await expect(wecomDirectory.getByText('暂无可用连接')).toBeVisible();
    await expect(sidebar.getByRole('button',{name:'添加企微渠道'})).toHaveCount(0);
    const rolesResponse = await admin.get('/api/rbac/roles');
    await expect(rolesResponse).toBeOK();
    expect((await rolesResponse.json()).catalog).toContainEqual({key:'channels',label:'管理自己的渠道连接',levels:['write']});
    const roleResponse = await admin.post('/api/rbac/roles',{data:{
      name:'个人渠道操作员',permissions:{channels:'write'},
    }});
    await expect(roleResponse).toBeOK();
    const {role} = await roleResponse.json();
    await expect(await admin.put('/api/rbac/users/'+user.id+'/roles',{data:{role_ids:['member',role.id]}})).toBeOK();
    await page.reload();
    await sidebar.getByRole('button',{name:'SuperAgent',exact:true}).click();
    await expect(sidebar.getByRole('button',{name:'企微',exact:true})).toBeVisible();
    await sidebar.getByRole('button',{name:'添加企微渠道'}).click();
    const form = page.getByRole('dialog',{name:'添加企微渠道'});
    await form.getByRole('textbox',{name:'渠道名称'}).fill('我的企微机器人');
    await form.getByRole('button',{name:'保存渠道'}).click();
    await expect(wecomDirectory.getByRole('button',{name:'我的企微机器人',exact:true})).toBeVisible();
    await sidebar.getByRole('button',{name:'添加用户绑定：我的企微机器人'}).click();
    const binding = page.getByRole('dialog',{name:'添加用户绑定'});
    await expect(binding.getByText('绑定到当前平台账号')).toBeVisible();
    await expect(binding.getByRole('combobox',{name:'绑定平台用户'})).toHaveCount(0);
    await binding.getByRole('textbox',{name:'外部用户 ID'}).fill('fixture-identity');
    await binding.getByRole('button',{name:'保存用户绑定'}).click();
    await expect(binding).toBeHidden();
    const {tabs} = await (await page.request.get('/api/platform-ai/channel-tabs')).json();
    const bot = tabs.find((tab: {name:string}) => tab.name === '我的企微机器人');
    expect(bot.conversations).toEqual([]);
    const saved = await (await page.request.get('/api/platform-ai/channels?channel_id='+bot.channel_id)).json();
    expect(saved.bindings).toEqual([expect.objectContaining({external_user_id:'fixture-identity',user_id:user.id})]);
    await expect(wecomDirectory.getByRole('button',{name:'私聊',exact:true})).toHaveCount(0);
    await pinDirectory('qq');
    await expect(sidebar.getByRole('button',{name:'添加QQ渠道'})).toBeVisible();
  } finally {
    await admin.dispose();
  }
});

test('Channels guides QQ robot setup and shows its saved callback on a narrow screen', async ({page}) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: {username:'e2e-admin', password:'test-password'},
  })).ok()).toBeTruthy();
  await page.goto('/');
  await page.getByRole('button',{name:'SuperAgent',exact:true}).click();
  const addQQ = page.getByRole('button',{name:'添加QQ渠道'});
  const addDirectory = page.getByRole('button',{name:'添加渠道目录'});
  await expect(addQQ.or(addDirectory).first()).toBeVisible();
  // A QQ connection seeded by an earlier spec already supplies its directory.
  if (!await addQQ.isVisible()) {
    await addDirectory.click();
    const directory = page.getByRole('dialog',{name:'添加渠道目录'});
    await directory.getByRole('combobox',{name:'渠道目录'}).selectOption('qq');
    await directory.getByRole('button',{name:'添加目录'}).click();
  }
  await addQQ.click();
  await page.setViewportSize({width:390,height:720});
  const add = page.getByRole('dialog',{name:'添加QQ渠道'});
  await expect(add.getByText('QQ 官方机器人',{exact:true})).toBeVisible();
  await expect(add.getByRole('combobox',{name:'渠道类型'})).toHaveCount(0);
  await expect(add.getByRole('link',{name:'QQ 机器人管理后台'})).toBeVisible();
  await expect(add.getByRole('combobox',{name:'接入方式'})).toHaveValue('websocket');
  await expect(add.getByText(/Agents 会主动连接 QQ/)).toBeVisible();
  await add.getByRole('combobox',{name:'接入方式'}).selectOption('webhook');
  await add.getByLabel('渠道名称').fill('E2E QQ 机器人');
  await add.getByLabel('App ID').fill('fixture-qq-app');
  await add.getByLabel('App Secret').fill('fixture-qq-secret');
  await add.getByLabel('启用此渠道').check();
  await add.getByRole('button',{name:'保存渠道'}).click();
  await expect(add).toHaveCount(0);
  await page.setViewportSize({width:1280,height:720});
  await page.getByRole('button',{name:'机器人设置：E2E QQ 机器人'}).click();
  await page.setViewportSize({width:390,height:720});
  const settings = page.getByRole('dialog',{name:'机器人设置'});
  await expect(settings.getByText('Webhook 回调路径',{exact:true})).toBeVisible();
  await expect(settings.getByText(/^\/api\/platform-ai\/callbacks\//)).toBeVisible();
  await expect(settings.getByText(/C2C_MESSAGE_CREATE.*GROUP_AT_MESSAGE_CREATE/)).toBeVisible();
  expect(await settings.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await settings.getByRole('combobox',{name:'接入方式'}).selectOption('websocket');
  // Store the new mode without starting a real QQ gateway session in this test.
  await settings.getByLabel('启用此渠道').uncheck();
  await settings.getByRole('button',{name:'保存渠道'}).click();
  await expect(settings.getByText('Webhook 回调路径',{exact:true})).toHaveCount(0);
  await expect(settings.getByRole('button',{name:'重新连接'})).toBeDisabled();
  await expect(settings.getByText(/连接状态：渠道已停用/)).toBeVisible();
});

test('Channels keeps an older QQ share with its follow-up across reload and narrow layout', async ({page},testInfo) => {
  const engine = await fixtureNativeChannelEngine();
  try {
    const {needsSetup} = await (await page.request.get('/api/auth/status')).json();
    const login = await page.request.post(needsSetup ? '/api/auth/setup' : '/api/auth/login', {
      data:{username:'e2e-admin',password:'test-password'},
    });
    expect(login.ok()).toBe(true);
    const {users} = await (await page.request.get('/api/users')).json();
    const user = users.find((item:{username:string}) => item.username==='e2e-admin');
    const {channel} = await (await page.request.post('/api/platform-ai/channels',{data:{
      name:'QQ 分享记录',kind:'qq',enabled:true,config:{app_id:'fixture-qq',transport:'webhook'},secrets:{app_secret:'fixture-secret'},
    }})).json();
    const {conversation_id} = await (await page.request.post('/api/platform-ai/bindings',{data:{
      channel_id:channel.id,external_user_id:'qq-sender',user_id:user.id,open_conversation:true,
    }})).json();
    const opened = await page.request.post(`/api/platform-ai/channel-tabs/conversations/${conversation_id}/session`);
    expect(opened.ok()).toBe(true);
    const {session_id} = await opened.json();
    const share = '[卡片消息] 图文H5\n摘要: [分享]分层记忆与推荐系统\njump_url: https://example.org/article';
    const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
    const db = new Database(join(process.cwd(), '.test-data/e2e/agentmanager.db'));
    try {
      const thread = db.prepare('SELECT native_session_id FROM sessions WHERE id=?').get(session_id).native_session_id;
      const insert = db.prepare(`INSERT INTO platform_ai_messages(id,conversation_id,external_id,role,content,status,reply_context)
        VALUES(?,?,?,'user',?,'done',?)`);
      const now = Date.now(), cardId = randomUUID();
      for (const [id,text,received] of [[randomUUID(),'调研一下',now-27082],[cardId,share,now-27000]] as const) {
        insert.run(id,conversation_id,id,text,JSON.stringify({msg_id:id,received_at:received,
          ...id===cardId ? {quoted_text:'请核对实际投递的通知\n第一条\n第二条\n最后一条验收信息'} : {quote_unavailable:true},
          native_submission:{client_id:id,native_id:thread}}));
      }
      engine.record(thread,'response_item',{type:'message',role:'assistant',phase:'commentary',content:[{type:'output_text',text:'正在读取分享内容'}]});
      engine.record(thread,'response_item',{type:'message',role:'assistant',phase:'final_answer',content:[{type:'output_text',text:'更早一轮的答复'}]});
      engine.record(thread,'event_msg',{type:'item_completed',turn_id:'second-turn',item:{
        type:'UserMessage',id:'native-share',client_id:cardId,content:[{type:'text',text:share}],
      }});
    } finally {db.close();}
    await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[],activeTab:'channel-workspace-channel:'+channel.id}}});
    await page.goto('/');
    const chat = page.getByRole('region',{name:'QQ 分享记录 渠道工作区'});
    await expect(chat.getByText('更早一轮的答复',{exact:true})).toHaveCount(1);
    await expect(chat.locator('article.session-chat-message')).toContainText(['调研一下','分层记忆与推荐系统','更早一轮的答复']);
    const checkQuotes=async()=>{
      const cards=chat.getByRole('group',{name:'QQ 引用'});
      await expect(cards).toHaveCount(2);
      await expect(cards.first()).toContainText('引用原文不可用');
      await expect(cards.last()).toContainText('请核对实际投递的通知');
      await expect(chat.getByText(/请核对实际投递的通知/)).toHaveCount(1);
      await expect(chat.getByRole('group',{name:'企微引用'})).toHaveCount(0);
    };
    await checkQuotes();
    const reply=chat.locator('.session-chat-progress').filter({hasText:'正在读取分享内容'});
    const checkReply=async()=>{
      await expect(reply.locator('.session-chat-agent-icon')).toHaveCount(1);
      await expect(reply.locator('summary.session-chat-progress-toggle')).toContainText('2 steps');
      await expect(reply.locator('.session-chat-progress-entry')).toBeHidden();
      await expect(reply.locator('[data-phase=final]').getByText('更早一轮的答复', { exact: true })).toBeVisible();
    };
    await checkReply();
    let release!:()=>void;
    const gate=new Promise<void>(resolve=>{release=resolve;});
    await page.route(`**/api/sessions/${session_id}/new-conversation`,async route=>{
      await gate;
      await route.continue();
    });
    const area=await chat.locator('.session-chat-scroll').elementHandle();
    const previous=await chat.getByText('更早一轮的答复',{exact:true}).elementHandle();
    const editor=chat.locator('.session-chat-editor');
    const top=(await editor.boundingBox())!.y;
    await chat.getByRole('button',{name:'简要压缩',exact:true}).click();
    try {
      await expect(chat.getByRole('separator',{name:'正在简要压缩…'})).toBeVisible();
      await expect(chat.getByText('更早一轮的答复',{exact:true})).toBeVisible();
      expect(await previous!.evaluate(el=>el.isConnected)).toBe(true);
      expect((await editor.boundingBox())!.y).toBeCloseTo(top,0);
    } finally {release();}

    await expect.poll(()=>engine.turns.length).toBe(1);
    expect(engine.turns[0].input[0].text).toContain('<agentmanager_brief_context>');
    await expect(chat.getByRole('separator',{name:'简要压缩'})).toBeVisible();
    await expect(chat.getByText('正在归档旧对话…')).toHaveCount(0);
    expect(await area!.evaluate(el=>el.isConnected)).toBe(true);
    expect((await editor.boundingBox())!.y).toBeCloseTo(top,0);
    await expect(chat.getByRole('separator',{name:'简要压缩'})).toContainText('秒');

    for (const width of [1280,390]) {
      await page.setViewportSize({width,height:850});
      if (width===390) await page.reload();
      const rows = chat.locator('article.session-chat-message');
      await expect(rows).toContainText(['调研一下','分层记忆与推荐系统','更早一轮的答复']);
      const card = rows.filter({hasText:'分层记忆与推荐系统'});
      await expect(card).toHaveCount(1);
      await expect(chat.getByRole('separator',{name:'简要压缩'})).toHaveCount(1);
      await expect(chat.getByText('更早一轮的答复',{exact:true})).toHaveCount(1);
      await checkReply();
      await checkQuotes();
      await page.screenshot({path:testInfo.outputPath('continuous-channel-'+width+'.png')});
      await card.getByRole('button',{name:'查看消息全文'}).click();
      await expect(page.getByRole('dialog',{name:'消息详情'})).toContainText('https://example.org/article');
      await expect(page.getByRole('dialog',{name:'消息详情'}).getByRole('group',{name:'QQ 引用'})).toContainText('最后一条验收信息');
      await page.keyboard.press('Escape');
    }
  } finally {await engine.close();}
});

test('Native Channels displays persisted channel images through the authenticated attachment endpoint', async ({page}, testInfo) => {
  const auth = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {data: {username: 'e2e-admin', password: 'test-password'}})).ok()).toBeTruthy();
  const users = await (await page.request.get('/api/users')).json();
  const user = users.users.find((user: any) => user.username === 'e2e-admin');
  // Seed only the isolated test DB; SDK/decryption is covered by transport tests.
  const require = createRequire(import.meta.url);
  const Database = require('../server/node_modules/better-sqlite3');
  const db = new Database(join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), '.test-data', 'e2e', 'agentmanager.db'));
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6CsAAAAAASUVORK5CYII=', 'base64');
  try {
    db.pragma('foreign_keys = ON');
    db.prepare("INSERT INTO platform_ai_channels(id,name,kind,enabled) VALUES('image-channel','图片机器人','wecom_bot',0)").run();
    db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES('image-binding','image-channel','image-sender',?)").run(user.id);
    db.prepare("INSERT INTO platform_ai_conversations (id,user_id,channel_id,external_chat_id,external_user_id,title) VALUES ('image-conversation',?,'image-channel','image-chat','image-sender','机器人截图需求')").run(user.id);
    db.prepare("INSERT INTO platform_ai_messages (id,conversation_id,external_id,role,content,status) VALUES ('image-message','image-conversation','image-source','user','请按截图修复这个问题','done')").run();
    db.prepare("INSERT INTO platform_ai_messages (id,conversation_id,external_id,role,content,status,error,reply_context) VALUES ('old-protected-input','image-conversation','protected-source','user',?,'failed',?,?)")
      .run('还有一个问题', '当前会话需要确认发送提醒，请在网页处理。消息尚未投递。',
        JSON.stringify({bot_message_id:'protected-source',quoted_text:'群里同事发来的排查现场',quoted_image_count:1}));
    const quotedImage = readFileSync(new URL('../docs/screenshots/source.png',import.meta.url));
    db.prepare("INSERT INTO platform_ai_attachments (id,message_id,status,mime,bytes,data) VALUES ('quote-image-fixture','old-protected-input','ready','image/png',?,?)")
      .run(quotedImage.length, quotedImage);
    db.prepare("INSERT INTO platform_ai_attachments (id,message_id,status,mime,bytes,data) VALUES ('image-fixture','image-message','ready','image/png',?,?)").run(png.length, png);
  } finally {db.close();}
  let releaseConnection!: () => void;
  const connection = new Promise<void>(resolve => { releaseConnection = resolve; });
  await page.route('**/api/platform-ai/channel-tabs/conversations/image-conversation/session', async route => {
    await connection;
    await route.continue();
  });
  await page.goto('/');
  const sidebar = page.getByRole('complementary',{name:'工作区导航'});
  await sidebar.getByRole('button',{name:'SuperAgent',exact:true}).click();
  try {
    await sidebar.getByRole('button',{name:'机器人截图需求',exact:true}).click();
    await expect(page.getByLabel('渠道消息历史').getByText('请按截图修复这个问题')).toBeVisible();
    await expect(page.getByText('正在连接 Agent…', {exact:true})).toBeVisible();
  } finally {
    releaseConnection();
  }
  await sidebar.getByRole('button',{name:'添加企微渠道'}).click();
  const addWecom = page.getByRole('dialog',{name:'添加企微渠道'});
  const types = addWecom.getByRole('combobox',{name:'渠道类型'});
  await expect(types).toHaveValue('wecom_bot');
  await expect(types.getByRole('option')).toHaveCount(3);
  await expect(addWecom.getByRole('textbox',{name:'Bot ID',exact:true})).toHaveAccessibleDescription(/企业微信智能机器人 API 配置/);
  await expect(addWecom.getByLabel('Bot Secret')).toHaveAttribute('type','password');
  await expect(addWecom.getByLabel('Bot Secret')).toHaveAccessibleDescription(/留空会保留/);
  await addWecom.getByRole('button',{name:'关闭添加企微渠道'}).click();
  const channelEntry = sidebar.getByRole('group',{name:'企微渠道目录'}).getByRole('button',{name:'图片机器人',exact:true});
  await channelEntry.dblclick();
  const channelName = sidebar.getByRole('textbox',{name:'编辑渠道名称'});
  await expect(channelName).toHaveValue('图片机器人');
  await channelName.fill('取消的渠道名');
  await channelName.press('Escape');
  await expect(channelEntry).toBeVisible();
  const dialog = page.getByRole('region', {name:'图片机器人 渠道工作区'});
  const chats = sidebar.getByRole('group',{name:'图片机器人的会话'});
  const otherChat = chats.getByRole('button',{name:'机器人截图需求',exact:true});
  await expect(otherChat).toHaveAttribute('aria-current','page');
  await sidebar.getByRole('button',{name:'机器人设置：图片机器人'}).click();
  const botSettings = page.getByRole('dialog',{name:'机器人设置'});
  await expect(botSettings.getByLabel('Bot Secret')).toHaveAttribute('type','password');
  await expect(botSettings.getByRole('textbox',{name:'渠道名称'})).toHaveCount(0);
  await expect(botSettings.getByRole('textbox',{name:'外部用户 ID'})).toHaveCount(0);
  await botSettings.screenshot({path:testInfo.outputPath('bot-settings.png')});
  await botSettings.getByRole('button',{name:'关闭机器人设置'}).click();
  await sidebar.getByRole('button',{name:'添加用户绑定：图片机器人'}).click();
  const binding = page.getByRole('dialog',{name:'添加用户绑定'});
  const externalUser = binding.getByRole('textbox',{name:'外部用户 ID',exact:true});
  await expect(externalUser).toHaveAccessibleDescription(/企业微信的用户 ID/);
  await expect(binding.getByRole('combobox',{name:'绑定平台用户'})).toHaveValue(user.id);
  await externalUser.fill('another-wecom-user');
  await binding.getByRole('button',{name:'保存用户绑定'}).click();
  await expect(binding).toHaveCount(0);
  await expect(chats.getByRole('button',{name:'私聊',exact:true})).toHaveCount(0);
  await expect(otherChat).toHaveAttribute('aria-current','page');
  await dialog.getByRole('button',{name:'会话设置'}).click();
  const chatSettings = page.getByRole('dialog',{name:'会话设置'});
  await expect(chatSettings.getByRole('textbox',{name:'外部用户 ID',exact:true})).toHaveValue('image-sender');
  await expect(chatSettings.getByRole('combobox',{name:'绑定平台用户'})).toHaveValue(user.id);
  await expect(chatSettings.getByLabel('Bot Secret')).toHaveCount(0);
  await expect(chatSettings.getByRole('textbox',{name:/名称/})).toHaveCount(0);
  await chatSettings.screenshot({path:testInfo.outputPath('bot-chat-binding.png')});
  await chatSettings.getByRole('button',{name:'关闭会话设置'}).click();
  await sidebar.screenshot({path:testInfo.outputPath('bot-conversation-tree.png')});
  const image = dialog.getByRole('img', {name: '用户发送的图片 1'});
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await image.click();
  const imagePreview = page.getByRole('dialog', {name: '图片预览 · 用户发送的图片 1'});
  await imagePreview.press('f');
  await expect(imagePreview).toHaveClass(/maximized/);
  await expect(imagePreview.getByRole('img')).toBeInViewport({ratio: 1});
  await page.keyboard.press('Escape');
  await expect(imagePreview).toHaveCount(0);
  const failed = dialog.locator('article').filter({hasText:'还有一个问题'});
  await expect(failed.getByRole('status',{name:'未投递'})).toBeVisible();
  const quote = failed.getByRole('group',{name:'企微引用'});
  await expect(quote.getByText('群里同事发来的排查现场')).toBeVisible();
  await expect.poll(() => quote.getByRole('img',{name:'企微引用图片 1'}).evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  await failed.screenshot({path:testInfo.outputPath('wecom-group-quote.png')});
  await expect(failed.getByTitle('Agent 已接收')).toHaveCount(0);
  const original = await page.request.get('/api/platform-ai/attachments/image-fixture');
  expect(original.ok()).toBe(true); expect((await original.body()).equals(png)).toBe(true);
  await page.setViewportSize({width: 390, height: 844});
  await expect(image).toBeVisible();
  await quote.getByRole('link', {name:'查看原图 1'}).press('Enter');
  const quotePreview = page.getByRole('dialog', {name: '图片预览 · 企微引用图片 1'});
  await quotePreview.press('f');
  await expect(quotePreview).toHaveClass(/maximized/);
  await expect(quotePreview.getByRole('button', {name: /关闭图片预览/})).toBeInViewport({ratio: 1});
  await page.keyboard.press('Escape');
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await page.screenshot({path: testInfo.outputPath('platform-ai-received-image.png')});

  await page.setViewportSize({width:1280,height:800});
  const removeChat = chats.getByRole('button',{name:'删除会话：机器人截图需求'});
  await removeChat.click();
  const confirm = page.getByRole('dialog',{name:'删除「机器人截图需求」？'});
  await expect(confirm.getByRole('button',{name:'取消'})).toBeFocused();
  await confirm.getByRole('button',{name:'取消'}).click();
  await expect(otherChat).toBeVisible();
  await removeChat.click();
  await confirm.getByRole('button',{name:'删除会话',exact:true}).click();
  await expect(confirm).toBeHidden();
  await expect(otherChat).toHaveCount(0);
  await expect(channelEntry).toBeVisible();
  expect((await page.request.get('/api/platform-ai/conversations/image-conversation')).status()).toBe(404);
});

test('Channels has one persistent workspace per bot and can switch chats and add a manager', async ({page}, testInfo) => {
  const engine = await fixtureNativeChannelEngine();
  try {
  const auth = await (await page.request.get('/api/auth/status')).json();
  expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
    data: {username: 'e2e-admin', password: 'test-password'},
  })).ok()).toBeTruthy();
  const users = await (await page.request.get('/api/users')).json();
  const user = users.users.find((item: {username: string}) => item.username === 'e2e-admin');
  const saved = await page.request.post('/api/platform-ai/channels', {data: {
    name: '验收企微', kind: 'webhook', enabled: true, config: {outbound_url:'http://127.0.0.1:1/delivery'}, secrets: {signing_secret:'fixture-key-for-native-channel-workspace'},
  }});
  expect(saved.ok()).toBe(true);
  const {channel} = await saved.json();
  const channelId = channel.id as string;
  await configureTransferTarget(page,'channel-transfer');
  expect((await page.request.post('/api/platform-ai/bindings', {data: {
    channel_id: channelId, external_user_id: 'fixture-owner', user_id: user.id,
  }})).ok()).toBe(true);
  const require = createRequire(import.meta.url);
  const Database = require('../server/node_modules/better-sqlite3');
  const db = new Database(join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), '.test-data', 'e2e', 'agentmanager.db'));
  try {
    for (const [chat, title, text] of [['red','研发群', '仅研发群可见的消息'], ['blue','交付群', '仅交付群可见的消息']]) {
      const context = [{role:'user',content:'上下文中独有的'+title,runtime_context:'本轮的运行信息'}];
      db.prepare('INSERT INTO platform_ai_conversations (id,user_id,channel_id,external_chat_id,external_user_id,title,context) VALUES (?,?,?,?,?,?,?)')
        .run('test-chat-'+chat,user.id,channelId,chat,'fixture-owner',chat === 'red' ? '?' : title,JSON.stringify(context));
      db.prepare("INSERT INTO platform_ai_messages (id,conversation_id,external_id,role,content,status) VALUES (?,?,'fixture','user',?,'done')")
        .run('test-msg-'+chat,'test-chat-'+chat,text);
      const insertResult = db.prepare("INSERT INTO platform_ai_messages (id,conversation_id,external_id,role,content,status) VALUES (?,?,?,'notice',?,'done')");
      insertResult.run('test-report-'+chat,'test-chat-'+chat,'report-'+chat,'**fixture\\_project | 研发交付**\n\n'+'长报告段落。\n\n'.repeat(60));
      const insertDelivery = db.prepare("INSERT INTO platform_ai_outbox (id,conversation_id,dedupe_key,content,reply_context,status) VALUES (?,?,?,?,?,?)");
      insertDelivery.run('reported-'+chat,'test-chat-'+chat,'report-'+chat,'完整报告',JSON.stringify({
        manager_report:{content:'截取前的汇报草稿'}, delivered_content:'**fixture\\_project | 研发交付**\n\n已汇报交付结果。\n\n- 这是实际投递的正文',
      }), 'sent');
      insertResult.run('test-held-'+chat,'test-chat-'+chat,'held-'+chat,'**fixture\\_project / 仅网页**\n\n留在网页的完整结果');
      insertDelivery.run('held-'+chat,'test-chat-'+chat,'held-'+chat,'完整报告','{}','cancelled');
      insertResult.run('test-legacy-'+chat,'test-chat-'+chat,'legacy-'+chat,'**fixture\\_project / 旧记录**\n\n旧项目结果');
      insertDelivery.run('legacy-'+chat,'test-chat-'+chat,'legacy-'+chat,'旧项目结果',JSON.stringify({
        manager_report:{content:'旧汇报草稿'}, wecom_quote_text:'企微已发送的历史原文', wecom_sent_at:1234,
      }), 'sent');
      insertResult.run('test-unrecorded-'+chat,'test-chat-'+chat,'unrecorded-'+chat,'**fixture\\_project / 早期记录**\n\n早期项目结果');
      insertDelivery.run('unrecorded-'+chat,'test-chat-'+chat,'unrecorded-'+chat,'早期项目结果',JSON.stringify({
        manager_report:{content:'早期保留的汇报正文'},
      }), 'sent');
      for (let index=0;index<30;index++) insertResult.run(`notice-${chat}-${index}`,'test-chat-'+chat,'notice-'+index,
        `**fixture\\_project / 工作 agent ${index+1}**\n\n最新结果 ${index+1}`);
    }
  } finally {db.close();}
  await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
  const fixtureProjectPath = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), '.test-data', 'e2e', 'channel-switcher-project');
  mkdirSync(fixtureProjectPath, {recursive:true});
  const projectResponse = await page.request.post('/api/projects',{data:{name:'视图切换项目',path:fixtureProjectPath}});
  expect(projectResponse.ok()).toBe(true);
  const {project} = await projectResponse.json();
  await page.request.put('/api/user-state/app', {data:{value:{projectTabs:[{projectId:project.id,projectName:project.name}],activeTab:'home'}}});
  let blockHistory = true;
  await page.route(url => /^\/api\/sessions\/[^/]+\/conversation$/.test(url.pathname) && url.searchParams.get('include_context') === 'true', route => blockHistory
    ? route.fulfill({status:503,json:{error:'模拟会话历史暂时不可用'}})
    : route.fetch().then(async response=>{
        const body=await response.json();
        body.startup_context=[
          {id:'project',role:'user',timestamp:null,text:'# AGENTS.md instructions\n<INSTRUCTIONS>\n遵守工作目录约定\n</INSTRUCTIONS>'},
          {id:'startup',role:'user',timestamp:null,text:'<agents_tab_identity>\n## 平台操作\n查询进度\n</agents_tab_identity>\n\n<agents_channel_role>\n## 职责\n直接查办平台事项\n</agents_channel_role>\n\n<environment_context>linux</environment_context>'},
        ];
        return route.fulfill({response,json:body});
      }));
  await page.route('**/api/auth/me/daily-usage?*', route => route.fulfill({json:{
    estimated_credits:1260.23, estimated_credits_complete:true,
    usage:{
      complete:true, requests:2144, tool_calls:1965,
      tokens:{total_tokens:320_200_000,input_tokens:319_100_000,cached_input_tokens:313_300_000,
        reasoning_output_tokens:350_700,output_tokens:1_100_000},
      cost:{unit:'USD',amount:50.41,complete:true,breakdown:{input:10.49,cache:30.02,reasoning:2.81,output:9.90}},
    },
  }}));
  await page.goto('/');
  const sidebar = page.getByRole('complementary',{name:'工作区导航'});
  const projects = sidebar.getByRole('button',{name:'Projects',exact:true});
  const channels = sidebar.getByRole('button',{name:'SuperAgent',exact:true});
  const nav = sidebar.getByRole('navigation',{name:'渠道导航'});
  await expect(projects).toBeVisible();
  await expect(channels).toBeVisible();
  const [projectButton, channelButton] = await Promise.all([projects.boundingBox(), channels.boundingBox()]);
  expect(channelButton!.y).toBe(projectButton!.y);
  expect(channelButton!.x).toBeGreaterThan(projectButton!.x);
  await expect(sidebar.getByRole('button',{name:'验收企微',exact:true})).toHaveCount(0);
  const pinnedProject = sidebar.getByRole('button',{name:'视图切换项目',exact:true});
  await expect(pinnedProject).toBeVisible();
  const separator = page.getByRole('separator',{name:'调整工作区导航宽度'});
  await separator.press('Home');
  const sidebarBounds = await sidebar.boundingBox();
  await channels.click();
  await expect(pinnedProject).toHaveCount(0);
  await expect(channels).toHaveAttribute('aria-current','page');
  await expect(nav.getByRole('button',{name:'验收企微',exact:true})).toHaveCount(1);
  const directory = nav.getByRole('button',{name:'Webhook',exact:true});
  const channelRoot = nav.getByRole('group',{name:'Webhook渠道目录'}).getByRole('button',{name:'验收企微',exact:true});
  await directory.click();
  await expect(channelRoot).toBeHidden();
  await directory.press('Enter');
  await channelRoot.click();
  const workspace = page.getByRole('region',{name:'验收企微 渠道工作区'});
  const chatBranch = nav.getByRole('group',{name:'验收企微的会话'});
  const expandChats = nav.getByRole('button',{name:'验收企微的会话'});
  await expect(expandChats).toHaveAttribute('aria-expanded','true');
  await expandChats.click();
  await expect(chatBranch).toBeHidden();
  await expandChats.press('Enter');
  const blueChat = chatBranch.getByRole('button',{name:'交付群',exact:true});
  const redChat = chatBranch.getByRole('button',{name:'聊天',exact:true});
  const channelBounds = await channelRoot.boundingBox();
  expect(channelBounds!.x + channelBounds!.width).toBeLessThanOrEqual(sidebarBounds!.x + sidebarBounds!.width);
  await redChat.click();
  await expect(redChat).toHaveAttribute('aria-current','page');
  await workspace.getByRole('button',{name:'会话设置'}).click();
  const channelSettings = page.getByRole('dialog',{name:'会话设置'});
  await expect(channelSettings.getByRole('textbox',{name:'外部用户 ID',exact:true})).toHaveValue('fixture-owner');
  await expect(channelSettings.getByRole('combobox',{name:'接收会话'})).toHaveCount(0);
  await channelSettings.getByRole('button',{name:'关闭会话设置'}).click();
  await redChat.dblclick();
  const chatName = chatBranch.getByRole('textbox',{name:'编辑会话名称'});
  await expect(chatName).toHaveValue('聊天');
  await chatName.fill('研发企微群');
  await chatName.press('Enter');
  const renamedChat = chatBranch.getByRole('button',{name:'研发企微群',exact:true});
  await expect(renamedChat).toHaveAttribute('aria-current','page');
  const displayMode = page.locator('.workspace-header').getByRole('group',{name:'会话显示方式'});
  await expect(displayMode).toHaveCount(0);
  await expect(workspace.getByRole('group',{name:'会话显示方式'})).toHaveCount(0);
  const channelHeader = workspace.locator('.session-chat').filter({visible:true}).first();
  await expect(channelHeader).toHaveCSS('background-color', 'rgb(251, 250, 247)');
  const currentMessage = workspace.getByText('仅研发群可见的消息',{exact:true});
  await expect(currentMessage).toBeVisible();
  const sidebarToggle = sidebar.getByRole('button', {name:/^(收起|展开)侧栏$/});
  const addDirectory = sidebar.getByRole('button', {name:'添加渠道目录'});
  const [minimumSidebar, addDirectoryButton] = await Promise.all([sidebar.boundingBox(), addDirectory.boundingBox()]);
  expect(addDirectoryButton!.x + addDirectoryButton!.width).toBeLessThanOrEqual(minimumSidebar!.x + minimumSidebar!.width);
  await sidebarToggle.click();
  await expect(nav).toBeHidden();
  await expect(currentMessage).toBeVisible();
  await sidebarToggle.click();
  await expect(renamedChat).toHaveAttribute('aria-current','page');
  await expect(channels).toHaveAttribute('aria-current','page');
  const contextSummary = workspace.locator('.session-chat-context-panel > summary');
  await expect(contextSummary).toBeVisible();
  await contextSummary.click();
  const retryContext = workspace.getByRole('button',{name:'重新读取会话上下文'});
  await expect(retryContext).toBeVisible();
  blockHistory = false;
  await retryContext.click();
  const promptList=workspace.getByRole('list',{name:'已注入的上下文'});
  await expect(promptList.getByRole('button',{name:/^平台/})).toBeVisible();
  await expect(promptList.getByRole('button',{name:/^AGENTS/})).toBeVisible();
  await page.screenshot({path:testInfo.outputPath('context-desktop.png')});
  await promptList.getByRole('button',{name:/^superAgent 提示词/}).click();
  const roleDialog=page.getByRole('dialog',{name:'系统提示词 · superAgent 提示词'});
  await expect(roleDialog).toContainText('直接查办平台事项');
  await expect(roleDialog).not.toContainText('查询进度');
  await roleDialog.getByRole('button',{name:'本组原文'}).click();
  await expect(roleDialog).toContainText('<agents_channel_role>');
  await page.keyboard.press('Escape');
  const composer = workspace.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
  await composer.click();
  await expect(workspace.getByRole('list',{name:'已注入的上下文'})).toBeHidden();
  const engineSelect = workspace.getByRole('combobox',{name:'选择 Engine'});
  await engineSelect.selectOption('claude');
  const transferDialog = page.getByRole('dialog',{name:/Codex → Claude/});
  await expect(transferDialog.getByLabel('简要迁移')).toBeChecked();
  await expect(transferDialog.getByLabel('目标模型')).toBeEnabled();
  await page.screenshot({path:testInfo.outputPath('channel-engine-desktop.png')});
  await transferDialog.getByRole('button',{name:'取消'}).click();
  const userCard = workspace.locator('.session-chat-message.user .session-chat-body');
  await expect(userCard).toHaveCSS('background-color','rgba(0, 0, 0, 0)');
  await expect(userCard.getByRole('button',{name:'查看消息全文'})).toBeVisible();
  const icons = workspace.getByRole('group',{name:'对话阅读工具'});
  const iconOrder = ['搜索对话','交付物索引','固定章节目录','任务跟踪','定时任务','会话设置','通知记录'];
  const checkToolbar = async () => {
    await expect(displayMode).toHaveCount(0);
    const tools = iconOrder.map(name=>icons.getByRole('button',{name,exact:true}));
    const positions = [];
    for (const tool of tools) {
      await expect(tool).toBeInViewport();
      await expect(tool).toHaveText('');
      positions.push((await tool.boundingBox())!.x);
    }
    expect(positions).toEqual([...positions].sort((a,b)=>a-b));
    await expect(icons).toBeInViewport();
  };
  await checkToolbar();
  await icons.getByRole('button',{name:'通知记录'}).click();
  await page.getByRole('button',{name:'关闭我的记录'}).click();
  const daily = workspace.getByRole('group',{name:'当前用户今日用量'});
  const estimatedCost = daily.getByText('50.41',{exact:true});
  const rounds = daily.getByText('2144 rounds | 1965 calls');
  await expect(estimatedCost).toBeVisible();
  await expect(daily.getByText(/预计消耗额度/)).toHaveCount(0);
  const viewport = page.viewportSize()!;
  for (const width of [1800, 1060]) {
    await page.setViewportSize({width,height:viewport.height});
    const row = await Promise.all([
      workspace.getByRole('button',{name:'会话设置'}), workspace.getByRole('button',{name:'搜索对话'}),
      daily, contextSummary, workspace.getByRole('button',{name:/研发企微群/}),
    ].map(control => control.boundingBox()));
    const centers = row.map(box => box!.y + box!.height / 2);
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(3);
    expect((await estimatedCost.boundingBox())!.x + (await estimatedCost.boundingBox())!.width)
      .toBeLessThanOrEqual(row[3]!.x);
    expect(await daily.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
    if (width === 1800) {
      await expect(rounds).toBeInViewport({ratio:1});
      await page.screenshot({path:testInfo.outputPath('toolbar-desktop.png'),clip:{x:0,y:0,width,height:128}});
    }
    else await expect(rounds).not.toBeInViewport({ratio:1});
  }
  await page.setViewportSize(viewport);
  await expect(workspace.locator('.session-chat-composer form')).toBeVisible();
  const delivered = workspace.locator('article.session-chat-message.assistant').filter({hasText:'已汇报交付结果。'});
  await expect(delivered).toBeVisible();
  await expect(delivered.getByText('已投递',{exact:true})).toHaveCount(0, {timeout:1000});
  await expect(delivered.getByText('fixture_project | 研发交付',{exact:true})).toBeVisible();
  await expect(delivered.getByText('这是实际投递的正文',{exact:true})).toBeVisible();
  await delivered.scrollIntoViewIfNeeded();
  await delivered.screenshot({path:testInfo.outputPath('delivered-report.png')});
  const [deliveredRect, feedRect] = await Promise.all([delivered.boundingBox(),workspace.locator('.session-chat-feed').boundingBox()]);
  await expect(workspace.getByRole('separator',{name:/阅读宽度/})).toHaveCount(0);
  const availableWidth = await workspace.locator('.session-chat-scroll').evaluate(node => node.clientWidth);
  expect(availableWidth - feedRect!.width).toBeLessThanOrEqual(92);
  expect(Math.abs(deliveredRect!.x-feedRect!.x)).toBeLessThan(4);
  const original = workspace.getByRole('button',{name:'fixture_project | 研发交付',exact:true});
  await expect(original).toBeVisible();
  const originalRect = await original.boundingBox();
  expect(Math.abs(originalRect!.x+originalRect!.width-feedRect!.x-feedRect!.width)).toBeLessThan(4);
  await expect(workspace.getByText('长报告段落。')).toHaveCount(0);
  await original.click();
  const originalDialog = page.getByRole('dialog',{name:'fixture_project | 研发交付',exact:true});
  await expect(originalDialog.getByText('长报告段落。',{exact:true})).toHaveCount(60);
  await expect(originalDialog.getByText('已投递',{exact:true})).toHaveCount(0);
  await expect(originalDialog.getByText('superAgent 汇报',{exact:true})).toHaveCount(0);
  await originalDialog.getByRole('button',{name:'关闭fixture_project | 研发交付'}).click();
  await expect(delivered.getByText('这是实际投递的正文',{exact:true})).toBeVisible();
  const legacy = workspace.locator('article.session-chat-message.assistant').filter({hasText:'企微已发送的历史原文'});
  await expect(legacy).toBeVisible();
  await expect(legacy.getByText('已投递',{exact:true})).toHaveCount(0);
  await expect(workspace.getByRole('button',{name:'fixture_project | 旧记录',exact:true})).toBeVisible();
  await expect(workspace.getByText('旧汇报草稿',{exact:true})).toHaveCount(0);
  const early = workspace.locator('article.session-chat-message.assistant').filter({hasText:'早期保留的汇报正文'});
  await expect(early.getByText('历史仅留汇报正文',{exact:true})).toBeVisible();
  const held = workspace.getByRole('button',{name:'fixture_project | 仅网页 已跳过',exact:true});
  await held.click();
  const result = page.getByRole('dialog',{name:'fixture_project | 仅网页'});
  await expect(result.getByText('留在网页的完整结果',{exact:true})).toBeVisible();
  await result.getByRole('button',{name:'关闭fixture_project | 仅网页'}).click();
  await workspace.locator('.session-chat-context-panel > summary').click();
  await workspace.getByRole('list',{name:'已注入的上下文'}).getByRole('button',{name:/^平台/}).click();
  const history = page.getByRole('dialog',{name:'系统提示词 · 平台'});
  await expect(history.getByText(/仅研发群可见的消息/)).toHaveCount(0);
  await expect(history.getByText('迁移的渠道历史',{exact:true})).toHaveCount(0);
  await expect(history.getByText(/仅交付群可见的消息/)).toHaveCount(0);
  await history.getByRole('button',{name:'关闭系统提示词 · 平台'}).click();
  await blueChat.click();
  await expect(blueChat).toHaveAttribute('aria-current','page');
  await expect(page.getByText('仅交付群可见的消息',{exact:true})).toBeVisible();
  await expect(page.getByText('仅研发群可见的消息',{exact:true})).toHaveCount(0);
  await workspace.locator('.session-chat-context-panel > summary').click();
  await workspace.getByRole('list',{name:'已注入的上下文'}).getByRole('button',{name:/^平台/}).click();
  await expect(history.getByText(/仅交付群可见的消息/)).toHaveCount(0);
  await expect(history.getByText(/仅研发群可见的消息/)).toHaveCount(0);
  await history.getByRole('button',{name:'关闭系统提示词 · 平台'}).click();
  await projects.click();
  await expect(projects).toHaveAttribute('aria-current','page');
  await expect(pinnedProject).toBeVisible();
  await expect(pinnedProject).toHaveAttribute('aria-current','page');
  await expect(page.getByRole('table',{name:'项目列表',exact:true})).toBeHidden();
  await expect(nav).toHaveCount(0);
  await channels.click();
  await expect(blueChat).toHaveAttribute('aria-current','page');
  await page.reload();
  await expect(blueChat).toHaveAttribute('aria-current','page');
  await expect(renamedChat).toBeVisible();
  await expect(original).toBeVisible();
  await expect(delivered.getByText('这是实际投递的正文',{exact:true})).toBeVisible();
  await sidebar.screenshot({path:testInfo.outputPath('channel-sidebar.png')});
  await page.setViewportSize({width:390,height:844});
  await page.getByRole('button',{name:'项目导航',exact:true}).click();
  await projects.click();
  await expect(projects).toBeVisible();
  await expect(pinnedProject).toBeVisible();
  await channels.click();
  await expect(channels).toBeVisible();
  await expect(nav.getByRole('button',{name:'验收企微',exact:true})).toBeVisible();
  await renamedChat.click();
  await expect(sidebar).toBeHidden();
  await expect(channelHeader).toHaveCSS('background-color', 'rgb(251, 250, 247)');
  const more = page.getByRole('button',{name:'工作区工具'});
  const toolsToggle = workspace.getByRole('button',{name:'对话工具',exact:true});
  await toolsToggle.click();
  await more.click();
  await checkToolbar();
  await more.click();
  await page.screenshot({path:testInfo.outputPath('toolbar-mobile.png')});
  await toolsToggle.click();
  const mobileScroll = workspace.locator('.session-chat-scroll');
  await expect(mobileScroll).toBeVisible();
  expect(await mobileScroll.evaluate(node => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await expect(workspace.getByText('仅研发群可见的消息',{exact:true})).toBeVisible();
  await expect(original).toBeVisible();
  await expect(delivered.getByText('这是实际投递的正文',{exact:true})).toBeVisible();
  const scroll = workspace.locator('.session-chat-scroll');
  await expect(composer).toBeInViewport();
  await contextSummary.click();
  await expect(promptList).toBeVisible();
  await expect(promptList.getByRole('button',{name:/^superAgent 提示词/})).toBeInViewport({ratio:1});
  expect(await promptList.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('context-mobile.png')});
  await composer.click();
  await expect(workspace.getByRole('list',{name:'已注入的上下文'})).toBeHidden();
  await expect(composer).toBeFocused();
  await workspace.getByRole('button',{name:'发送选项',exact:true}).click();
  await engineSelect.selectOption('claude');
  await expect(transferDialog).toBeInViewport({ratio:1});
  await page.screenshot({path:testInfo.outputPath('channel-engine-mobile.png')});
  await page.keyboard.press('Escape');
  await expect(engineSelect).toHaveValue('codex');
  await expect.poll(() => scroll.evaluate(node => node.scrollTop)).toBeGreaterThan(0);
  await scroll.hover();
  await page.mouse.wheel(0,-650);
  await expect.poll(() => scroll.evaluate(node => node.scrollHeight-node.clientHeight-node.scrollTop)).toBeGreaterThan(100);
  await expect(composer).toBeInViewport();
  await page.setViewportSize({width:1280,height:720});
  await channelRoot.dblclick();
  const channelName = sidebar.getByRole('textbox',{name:'编辑渠道名称'});
  await expect(channelName).toHaveValue('验收企微');
  await channelName.fill('研发汇报渠道');
  await channelName.press('Enter');
  await expect(nav.getByRole('group',{name:'研发汇报渠道的会话'}).getByRole('button',{name:'研发企微群',exact:true})).toHaveAttribute('aria-current','page');
  const createManager = sidebar.getByRole('button',{name:'新建 superAgent'});
  if (!await createManager.isVisible()) {
    await addDirectory.click();
    const directories = page.getByRole('dialog',{name:'添加渠道目录'});
    await directories.getByRole('combobox',{name:'渠道目录'}).selectOption('platform');
    await directories.getByRole('button',{name:'添加目录'}).click();
    await expect(createManager).toBeVisible();
  }
  await page.reload();
  await createManager.click();
  const createSettings = page.getByRole('dialog',{name:'新建 superAgent'});
  await createSettings.getByLabel('显示名称').fill('研发协调');
  await createSettings.getByText('独立提示词',{exact:true}).click();
  await createSettings.getByLabel('独立提示词').fill('只汇报已交付的结论');
  await createSettings.getByRole('button',{name:'保存设置',exact:true}).click();
  const manager = page.getByRole('region',{name:'研发协调 渠道工作区'});
  await expect(manager).toBeVisible();
  await expect(nav.getByRole('button',{name:'研发协调',exact:true})).toHaveAttribute('aria-current','page');
  await expect(nav.getByRole('button',{name:/研发协调 的会话/})).toHaveCount(0);
  const settingsButton = manager.getByRole('button',{name:'渠道设置'});
  await expect(manager.getByRole('group',{name:'对话阅读工具'}).getByRole('button',{name:'渠道设置'})).toBeVisible();
  await expect(displayMode).toHaveCount(0);
  await expect(manager.getByText(/Luna Max Fast · 优先|使用 Codex Engine 默认模型/)).toHaveCount(0);
  await settingsButton.click();
  const settings = page.getByRole('dialog',{name:'渠道设置'});
  await settings.getByText('独立提示词',{exact:true}).click();
  await expect(settings.getByLabel('独立提示词')).toHaveValue('只汇报已交付的结论');
  await settings.getByRole('button',{name:'关闭渠道设置'}).click();

  const editor = manager.getByRole('textbox',{name:'发送给当前 Agent 的消息'});
  await editor.fill('你好，检查运行状态');
  await manager.getByRole('button',{name:'发送消息',exact:true}).click();
  await expect.poll(() => engine.turns).toMatchObject([{input:[{type:'text',text:'你好，检查运行状态'}]}]);
  await expect(manager.getByText('原生会话已接收',{exact:true})).toBeVisible();
  const tabs = await (await page.request.get('/api/platform-ai/channel-tabs')).json();
  const sessionId = tabs.tabs.find((tab:{name:string}) => tab.name === '研发协调').conversations[0].session_id;
  const native = await (await page.request.get(`/api/sessions/${sessionId}/conversation?include_context=true`)).json();
  expect(native.native_id).toBe(engine.turns[0].threadId);
  expect(JSON.stringify(native.startup_context)).toContain('只汇报已交付的结论');
  const managerEngine = manager.getByRole('combobox',{name:'选择 Engine'});
  await managerEngine.selectOption('claude');
  await selectSharedProvider(transferDialog);
  const changed = page.waitForResponse(response=>response.url().endsWith(`/sessions/${sessionId}/engine`));
  await transferDialog.getByRole('button',{name:'切换 Engine',exact:true}).click();
  const transferReceipt = await changed;
  expect(transferReceipt.status(),await transferReceipt.text()).toBe(200);
  await expect(managerEngine).toHaveValue('claude');
  await expectSharedProvider(manager);
  await page.reload();
  await expect(managerEngine).toHaveValue('claude');
  await expectSharedProvider(manager);
  const controls = await (await page.request.get(`/api/sessions/${sessionId}/controls`)).json();
  expect(controls.engine_transfer).toMatchObject({mode:'brief',source_label:'Codex'});
  expect(controls.engine_transfer.history_bytes).toBeGreaterThan(0);
  expect(controls).toMatchObject({provider:'_codex_transfer-grok',model:'grok-4.7'});
  await nav.getByRole('button',{name:'研发企微群',exact:true}).click();
  const renamedWorkspace=page.getByRole('region',{name:'研发汇报渠道 渠道工作区'});
  await expect(renamedWorkspace.getByRole('combobox',{name:'选择 Engine'})).toHaveValue('codex');
  await nav.getByRole('button',{name:'研发协调',exact:true}).click();
  await page.setViewportSize({width:390,height:844});
  await manager.getByRole('button',{name:'发送选项',exact:true}).click();
  await expectSharedProvider(manager);
  expect(engine.turns).toHaveLength(1);
  } finally {await engine.close();}
});

test('composes a timed program with a task-defined JSON result and a rendered AI report',async({page})=>{
  const engine=await fixtureNativeChannelEngine();
  try{
    const auth=await (await page.request.get('/api/auth/status')).json();
    await page.request.post(auth.needsSetup?'/api/auth/setup':'/api/auth/login',{data:{username:'e2e-admin',password:'test-password'}});
    await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true'}}});
    const root=join(process.cwd(), '.test-data/e2e/workflow');
    mkdirSync(root,{recursive:true});
    const {project}=await (await page.request.post('/api/projects',{data:{name:'发布项目',path:root}})).json();
    const {id}=await (await page.request.post('/api/platform-ai/channel-tabs',{data:{name:'发布'}})).json();
    const {session_id}=await (await page.request.post('/api/platform-ai/channel-tabs/conversations/'+id+'/session')).json();
    await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[],activeTab:'channel-workspace-'+id}}});
    await page.setViewportSize({width:1440,height:1000});
    await page.goto('/');
    const chat=page.getByRole('region',{name:'发布 渠道工作区'});
    await chat.getByRole('group',{name:'对话阅读工具'}).getByRole('button',{name:'定时任务',exact:true}).click();
    await page.getByRole('button',{name:'新建定时任务',exact:true}).click();
    const form=page.getByRole('dialog',{name:'新建定时任务'});
    await form.getByLabel('任务名称').fill('DolphinDB Manager 版本交付');
    await form.getByLabel('执行方式').selectOption('workflow');
    await form.getByRole('tab',{name:'任务编排'}).click();
    await expect(form.getByRole('tab',{name:'任务编排'})).toHaveAttribute('aria-selected','true');
    await expect(form.getByRole('tab',{name:'执行记录'})).toHaveCount(0);
    await form.getByLabel('执行项目').selectOption(project.id);
    await form.getByLabel('阶段名称').fill('发布与交付');
    await form.getByLabel('程序来源').selectOption('source');
    await form.getByRole('button',{name:'编辑代码'}).click();
    await page.getByLabel('程序代码').fill(`print('{"published":true,"from":"1.0","to":"1.1"}')`);
    await page.getByRole('button',{name:'应用',exact:true}).click();
    await form.getByRole('button',{name:/2 · 生成报告/}).click();
    await form.getByLabel('阶段名称').fill('更新日志与汇报');
    const promptEditor=page.getByRole('dialog',{name:'编辑 AI 提示词'});
    await form.getByRole('button',{name:'编辑 AI 提示词'}).click();
    await promptEditor.getByRole('textbox',{name:'AI 提示词',exact:true}).fill('编写本次发布报告。成功交付时更新 Windows 累积日志。\n执行状态 ');
    await promptEditor.getByRole('button',{name:'上一步状态'}).click();
    await promptEditor.getByRole('button',{name:'结构化结果'}).click();
    await expect(promptEditor.getByRole('textbox',{name:'AI 提示词',exact:true})).toHaveValue(/previous.status.*previous.result/);
    await promptEditor.getByRole('textbox',{name:'AI 提示词',exact:true}).fill('编写本次发布报告。仅在交付成功时更新 Windows 累积日志。\n执行状态 {{previous.status}}\n版本范围 {{previous.result.from}} → {{previous.result.to}}\n已交付 {{previous.result.published}}');
    await promptEditor.getByRole('button',{name:'应用'}).click();
    await form.getByLabel('阶段执行条件',{exact:true}).selectOption('always');
    await form.getByLabel('阶段超时（秒）').fill('15');
    await form.getByRole('tab',{name:'基本设置'}).click();
    await expect(form.getByLabel('任务名称')).toHaveValue('DolphinDB Manager 版本交付');
    await expect(promptEditor.getByRole('textbox',{name:'AI 提示词',exact:true})).toBeHidden();
    await form.screenshot({path:test.info().outputPath('settings.png')});
    await form.getByRole('tab',{name:'任务编排'}).click();
    await expect(form.getByText(/previous.result.from/)).toBeVisible();
    for(const width of [1440,390]){
      await page.setViewportSize({width,height:1000});
      await form.getByRole('button',{name:'编辑 AI 提示词'}).scrollIntoViewIfNeeded();
      expect(await form.locator(':scope > .overflow-y-auto').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
      await form.screenshot({path:test.info().outputPath('workflow-'+width+'.png')});
    }
    await form.getByRole('button',{name:/添加程序/}).click();
    await form.getByLabel('阶段名称').fill('核对清单');
    await form.getByRole('button',{name:'独立启动',exact:true}).click();
    await form.getByRole('button',{name:/添加 AI/}).click();
    await form.getByLabel('阶段名称').fill('汇总');
    await form.getByRole('button',{name:'编辑 AI 提示词'}).click();
    await promptEditor.getByRole('textbox',{name:'AI 提示词',exact:true}).fill('根据 {{previous.result}} 汇总交付结果与清单核验情况。');
    await promptEditor.getByRole('button',{name:'应用'}).click();
    await form.getByRole('group',{name:'选择上游阶段'}).getByRole('button',{name:/2 · 更新日志与汇报/}).click();
    for(const width of [1440,390]){
      await page.setViewportSize({width,height:1050});
      await expect(form.locator('.workflow-graph path[marker-end]')).toHaveCount(3);
      await form.screenshot({path:test.info().outputPath('graph-'+width+'.png')});
    }
    await form.getByRole('button',{name:'删除阶段'}).click();
    await form.getByRole('button',{name:'删除阶段'}).click();
    await form.getByRole('button',{name:'创建任务'}).click();
    await expect(form).toHaveCount(0);
    await page.keyboard.press('Escape');
    const task=(await (await page.request.get('/api/scheduled-tasks?view=full')).json()).tasks.find((t:any)=>t.target_session_id===session_id);
    const base='/api/scheduled-tasks/'+task.id;
    await page.request.patch(base,{data:{enabled:false}});
    const receipt=await page.request.post(base+'/run');
    const run=(await receipt.json()).run;
    expect(run,JSON.stringify(run)).toMatchObject({status:'success'});
    expect(engine.turns.at(-1)?.input[0].text).toContain('版本范围 1.0 → 1.1');
    await page.reload();
    const card=chat.getByRole('article',{name:'程序结果 DolphinDB Manager 版本交付'});
    await expect(card).toHaveCount(1);
    for(const width of [1440,390]){
      await page.setViewportSize({width,height:880});
      await page.mouse.move(0,0);
      await card.scrollIntoViewIfNeeded();
      const meta = card.locator('.conversation-card-meta');
      expect(await meta.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await expect(card.getByTitle('执行成功')).toBeInViewport({ratio:1});
      const left = (await chat.locator('.session-chat-feed').boundingBox())!.x;
      expect(Math.abs((await card.boundingBox())!.x - left)).toBeLessThan(2);
      const aiStage = chat.locator('[data-input-source="scheduled"]').filter({hasText:'DolphinDB Manager 版本交付'});
      await expect(aiStage).toBeVisible();
      expect(Math.abs((await aiStage.boundingBox())!.x - left)).toBeLessThan(2);
      await chat.locator('.session-chat-scroll').screenshot({path:test.info().outputPath('workflow-'+width+'.png')});
      await card.screenshot({path:test.info().outputPath('card-'+width+'.png')});
      await expect(card).not.toContainText('本次交付完成');
      await expect(card).not.toContainText('发布与交付');
      await expect(card.getByRole('button')).toHaveCount(1);
      expect((await card.boundingBox())!.height).toBeLessThan(34);
      await card.getByRole('button').click();
      const log=page.getByRole('dialog',{name:/执行日志/});
      await expect(log.getByRole('cell',{name:'新功能'})).toBeVisible();
      await expect(log.getByText('本次交付完成',{exact:true})).toHaveCount(1);
      const frame = await log.boundingBox();
      expect((await log.locator('header').boundingBox())!.height).toBeLessThan(55);
      await expect(log.getByText(/运行 ID/)).toHaveCount(0);
      await log.screenshot({path:test.info().outputPath('report-'+width+'.png')});
      await log.getByRole('button',{name:'阶段输入'}).click();
      await expect(log.getByLabel('阶段输入内容')).toContainText('版本范围 1.0 → 1.1');
      await log.screenshot({path:test.info().outputPath('input-'+width+'.png')});
      await log.getByRole('group',{name:'执行阶段'}).getByRole('button',{name:/1 · 发布与交付/}).click();
      await expect(log.getByRole('cell',{name:'published'})).toBeVisible();
      expect(await log.boundingBox()).toEqual(frame);
      await log.getByRole('button',{name:'运行信息'}).click();
      await expect(log.getByText('退出码 0')).toBeVisible();
      expect(await log.boundingBox()).toEqual(frame);
      await page.keyboard.press('Escape');
    }
    await chat.getByRole('button',{name:'对话工具',exact:true}).click();
    await chat.getByRole('group',{name:'对话阅读工具'}).getByRole('button',{name:'定时任务',exact:true}).click();
    await page.getByRole('button',{name:'编辑 DolphinDB Manager 版本交付'}).click();
    const edit=page.getByRole('dialog',{name:'编辑定时任务'});
    for(const width of [1440,390]){
      await page.setViewportSize({width,height:900});
      await edit.getByRole('tab',{name:'任务编排'}).click();
      await edit.getByRole('button',{name:/2 · 更新日志与汇报/}).click();
      const frame = await edit.boundingBox();
      await edit.getByRole('button',{name:'编辑 AI 提示词'}).click();
      await expect(promptEditor.getByRole('textbox',{name:'AI 提示词',exact:true})).toHaveValue(/previous.result.from/);
      expect(await promptEditor.boundingBox()).toEqual(frame);
      await promptEditor.screenshot({path:test.info().outputPath('editor-'+width+'.png')});
      await promptEditor.getByRole('button',{name:'最大化预览窗口'}).click();
      const enlarged = await promptEditor.boundingBox();
      await page.keyboard.press('Escape');
      expect(await edit.boundingBox()).toEqual(enlarged);
      await edit.getByRole('button',{name:'编辑 AI 提示词'}).click();
      expect(await promptEditor.boundingBox()).toEqual(enlarged);
      await promptEditor.getByRole('button',{name:'还原预览窗口'}).click();
      await page.keyboard.press('Escape');
      expect(await edit.boundingBox()).toEqual(frame);
      await edit.screenshot({path:test.info().outputPath('tabs-'+width+'.png')});
      await edit.getByRole('tab',{name:'执行记录'}).click();
      const runs=edit.getByRole('table',{name:'定时任务执行记录'});
      await expect(runs.getByRole('cell',{name:'执行成功'})).toBeVisible();
      expect(await edit.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
      expect(await edit.boundingBox()).toEqual(frame);
      await edit.screenshot({path:test.info().outputPath('runs-'+width+'.png')});
      await runs.getByRole('button',{name:/查看/}).click();
      await expect(page.getByRole('dialog',{name:/执行日志/}).getByRole('cell',{name:'新功能'})).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(runs).toBeVisible();
    }
    await page.request.delete(base);
    await page.request.delete('/api/projects/'+project.id);
  }finally{await engine.close();}
});

test('manages only the current Channels session schedules from its conversation toolbar', async ({ page }) => {
  const engine = await fixtureNativeChannelEngine();
  try {
    const auth = await (await page.request.get('/api/auth/status')).json();
    expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
      data: { username: 'e2e-admin', password: 'test-password' },
    })).ok()).toBeTruthy();
    await page.request.put('/api/settings', { data: { settings: { statusline_prompted: 'true' } } });

    const names = ['定时计划总控', '独立渠道总控'];
    const tabs = [];
    for (const name of names) {
      const created = await page.request.post('/api/platform-ai/channel-tabs', { data: { name } });
      expect(created.ok()).toBeTruthy();
      const { id } = await created.json();
      const opened = await page.request.post(`/api/platform-ai/channel-tabs/conversations/${id}/session`);
      expect(opened.ok()).toBeTruthy();
      const { session_id } = await opened.json();
      tabs.push({ id, session_id });
    }
    await page.request.put('/api/user-state/app', { data: { value: { projectTabs: [], activeTab: 'channel-workspace-' + tabs[0].id } } });
    await page.goto('/');
    const chat = page.getByRole('region', { name: names[0] + ' 渠道工作区' });
    const composer = chat.getByRole('textbox', { name: '发送给当前 Agent 的消息' });
    await expect(composer).toBeInViewport();

    const tools = chat.getByRole('group', { name: '对话阅读工具' });
    const scheduleButton = tools.getByRole('button', { name: '定时任务', exact: true });
    const expectToolbarAligned = async () => {
      const settings = chat.getByRole('button', { name: '渠道设置' });
      const settingsBox = (await settings.boundingBox())!;
      for (const name of ['搜索对话', '交付物索引', '固定章节目录', '定时任务']) {
        const button = tools.getByRole('button', { name, exact: true });
        await expect(button).toBeInViewport();
        const box = (await button.boundingBox())!;
        expect(Math.abs(settingsBox.y - box.y)).toBeLessThan(3);
      }
    };
    await expectToolbarAligned();
    await scheduleButton.click();
    const dialog = page.getByRole('dialog', { name: '当前 agent 定时任务' });
    const table = dialog.getByRole('table', { name: '当前 agent 定时任务列表' });
    await expect(table.getByText('此 agent 暂无定时任务')).toBeVisible();
    const desktop = (await dialog.boundingBox())!;
    expect(desktop.width).toBeGreaterThan(900);
    expect(Math.abs(desktop.x + desktop.width / 2 - page.viewportSize()!.width / 2)).toBeLessThan(2);

    const createTask = async (name: string, sessionId: string) => {
      const result = await page.request.post('/api/scheduled-tasks', { data: {
        name, prompt: '检查渠道反馈并汇报结果', target_type: 'existing', target_session_id: sessionId,
        schedule_kind: 'daily', schedule_value: '09:00', timezone: 'Asia/Taipei',
      } });
      expect(result.ok()).toBeTruthy();
      return (await result.json()).task.id as string;
    };
    await createTask('其他会话的任务', tabs[1].session_id);
    const taskId = await createTask('每日渠道检查', tabs[0].session_id);
    await createTask('第二项渠道检查', tabs[0].session_id);
    const first = table.getByRole('row').filter({ hasText: '每日渠道检查' });
    const second = table.getByRole('row').filter({ hasText: '第二项渠道检查' });
    await expect(first).toBeVisible();
    await expect(second).toBeVisible();
    await expect(table.getByText('其他会话的任务')).toHaveCount(0);
    await expect(table.locator('tbody tr')).toHaveCount(2);
    const sidebar = page.getByRole('navigation', { name: '渠道导航' });
    const sidebarPause = sidebar.getByRole('button', { name: '停用全部定时任务 · ' + names[0] });
    const sidebarResume = sidebar.getByRole('button', { name: '启用全部定时任务 · ' + names[0] });
    await expect(sidebarPause).toBeVisible();
    await expect(sidebar.getByRole('button', { name: '停用定时任务 · ' + names[1] })).toBeVisible();
    await expect(chat.getByText('每日渠道检查', { exact: true })).toHaveCount(0);
    expect(engine.turns).toHaveLength(0);

    await expect(first.getByRole('button', { name: '查看 每日渠道检查' })).toHaveCount(0);
    await expect(first.getByRole('button', { name: '复制 每日渠道检查' })).toBeVisible();
    await expect(first).toBeVisible();
    await page.keyboard.press('Escape');
    await sidebarPause.click();
    await expect(sidebarResume).toBeVisible();
    await scheduleButton.click();
    await expect(first.getByText('已暂停')).toBeVisible();
    await expect(second.getByText('已暂停')).toBeVisible();
    await page.keyboard.press('Escape');
    await sidebarResume.click();
    await expect(sidebarPause).toBeVisible();

    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await chat.getByRole('button',{name:'对话工具',exact:true}).click();
    await expectToolbarAligned();
    await tools.getByRole('button', { name: '搜索对话', exact: true }).click();
    await expect(page.getByRole('searchbox', { name: '对话关键词' })).toBeVisible();
    await page.getByRole('button', { name: '关闭搜索对话' }).click();
    await expect(composer).toBeInViewport();
    await expect(chat.getByText('每日渠道检查', { exact: true })).toHaveCount(0);
    await scheduleButton.click();
    await expect(first).toBeVisible();
    await first.getByRole('button', { name: '编辑 每日渠道检查' }).click();
    const edit = page.getByRole('dialog', { name: '编辑定时任务' });
    await expect(edit).toBeVisible();
    expect(await edit.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await expect(edit.getByLabel('任务名称')).toHaveValue('每日渠道检查');
    await expect(edit.getByLabel('执行时间')).toHaveValue('09:00');
    await edit.getByLabel('执行时间').fill('10:15');
    await edit.getByRole('button',{name:'添加时间'}).click();
    await edit.getByLabel('执行时间 2').fill('13:30');
    await expect(edit.getByText('接下来 3 次计划')).toBeVisible();
    await edit.getByRole('button',{name:'编辑提示词'}).click();
    await expect(page.getByRole('textbox', { name: '提示词' })).toHaveValue('检查渠道反馈并汇报结果');
    await page.getByRole('textbox', { name: '提示词' }).fill('检查渠道反馈并汇报修复结果');
    await page.getByRole('button',{name:'应用',exact:true}).click();
    await edit.getByRole('button', { name: '保存更改' }).click();
    await expect(first).toContainText('每天 10:15、13:30');
    await expect(second).toContainText('每天 09:00');

    await first.getByRole('button', { name: '停用 每日渠道检查' }).click();
    await expect(first.getByText('已暂停')).toBeVisible();
    await expect(second.getByText('已启用')).toBeVisible();
    await first.getByRole('button', { name: '启用 每日渠道检查' }).click();
    await expect(first.getByText('已启用')).toBeVisible();
    await page.keyboard.press('Escape');

    expect((await page.request.post(`/api/scheduled-tasks/${taskId}/run`)).ok()).toBeTruthy();
    const inputCard = chat.getByRole('button', { name: /定时任务 每日渠道检查/ });
    await expect(inputCard).toBeVisible();
    expect(engine.turns.at(-1)?.input).toEqual(expect.arrayContaining([
      expect.objectContaining({ text: expect.stringContaining('检查渠道反馈并汇报修复结果') }),
    ]));
    await scheduleButton.click();
    await first.getByRole('button', { name: '删除 每日渠道检查' }).click();
    const confirmation = page.getByRole('dialog', { name: '删除定时任务' });
    await confirmation.getByRole('button', { name: '确认删除' }).click();
    await expect(first).toHaveCount(0);
    await expect(second).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(inputCard).toBeVisible();
    await page.reload();
    await expect(inputCard).toBeVisible();

    const programPath = join(process.cwd(), '.test-data/e2e/sender-check');
    mkdirSync(programPath,{recursive:true});
    const projectResponse = await page.request.post('/api/projects',{data:{name:'计划执行目录',path:programPath}});
    expect(projectResponse.ok()).toBeTruthy();
    const {project} = await projectResponse.json();
    const turns = engine.turns.length;
    await page.reload();
    await chat.getByRole('button',{name:'对话工具',exact:true}).click();
    await scheduleButton.click();
    await dialog.getByRole('button',{name:'新建定时任务',exact:true}).click();
    const form = page.getByRole('dialog',{name:'新建定时任务'});
    await form.getByLabel('任务名称').fill('渠道程序检查');
    await form.getByLabel('时区', {exact:true}).fill('Asia/Taipei');
    for (const [i,time] of ['13:30','17:00'].entries()) {
      await form.getByRole('button',{name:'添加时间'}).click();
      await form.getByLabel('执行时间 ' + (i + 2)).fill(time);
    }
    await form.getByLabel('执行方式').selectOption('program');
    await form.getByLabel('执行项目').selectOption(project.id);
    await form.getByLabel('程序来源').selectOption('source');
    await form.getByRole('button',{name:'编辑代码'}).click();
    await page.getByLabel('程序代码').fill("print('保留在线草稿')");
    await page.getByRole('button',{name:'应用',exact:true}).click();
    await form.getByLabel('程序来源').selectOption('script');
    writeFileSync(join(programPath,'check.py'), "print('channel-only-result')");
    await form.getByLabel('脚本文件').fill('check.py');
    await form.getByRole('button',{name:/查看脚本/}).click();
    await expect(page.getByRole('dialog',{name:'脚本 · check.py'}).locator('pre')).toContainText('channel-only-result');
    await page.keyboard.press('Escape');
    await form.getByLabel('程序来源').selectOption('source');
    await form.getByRole('button',{name:'编辑代码'}).click();
    await expect(page.getByLabel('程序代码')).toHaveValue("print('保留在线草稿')");
    await page.keyboard.press('Escape');
    await form.getByLabel('程序来源').selectOption('script');
    await expect(form.getByLabel('脚本文件')).toHaveValue('check.py');
    for (const width of [1440,390]) {
      await page.setViewportSize({width,height:900});
      await form.locator(':scope > .overflow-y-auto').evaluate(el => {el.scrollTop=0;});
      expect(await form.locator(':scope > .overflow-y-auto').evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
      await form.screenshot({path:test.info().outputPath('schedule-form-'+width+'.png')});
      if (width === 1440) {
        await page.evaluate(() => document.documentElement.dataset.theme = 'dark');
        await expect(form.getByLabel('执行时间 2')).toHaveValue('13:30');
        await form.screenshot({path:test.info().outputPath('schedule-dark.png')});
        await page.evaluate(() => document.documentElement.dataset.theme = 'light');
      }
    }
    await form.getByRole('button',{name:/查看脚本/}).click();
    await expect(page.getByRole('dialog',{name:'脚本 · check.py'}).locator('pre')).toContainText('channel-only-result');
    await page.keyboard.press('Escape');
    await form.getByRole('button',{name:'创建任务'}).click();
    await expect(table).toContainText('渠道程序检查');
    await page.keyboard.press('Escape');
    const schedules = await (await page.request.get('/api/scheduled-tasks?view=full')).json();
    const saved = schedules.tasks.find((t:{name:string}) => t.name === '渠道程序检查');
    expect(saved).toMatchObject({project_id:null,target_session_id:tabs[0].session_id,program:{execution_project_id:project.id},
      schedule_kind:'daily',schedule_value:'09:00,13:30,17:00',start_conditions:null,daily_stop_conditions:null});
    const path = '/api/scheduled-tasks/'+saved.id;
    expect((await page.request.patch(path,{data:{enabled:false,start_conditions:null,daily_stop_conditions:null}})).ok()).toBeTruthy();
    await scheduleButton.click();
    await table.getByRole('button',{name:'立即执行 渠道程序检查'}).click();
    await expect(table.getByRole('status')).toContainText('执行成功');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    const card = chat.getByRole('article',{name:'程序结果 渠道程序检查'});
    await expect(card.getByTitle('执行成功')).toBeVisible();
    await expect(card).not.toContainText('channel-only-result');
    await card.getByRole('button').click();
    await expect(page.getByRole('dialog',{name:/执行日志/})).toContainText('channel-only-result');
    await page.keyboard.press('Escape');
    await page.reload();
    await expect(card).toHaveCount(1);
    for (const width of [390,1440]) {
      await page.setViewportSize({width,height:800});
      await card.scrollIntoViewIfNeeded();
      expect(await card.evaluate(el=>el.scrollWidth<=el.clientWidth)).toBe(true);
      if (width === 390) await chat.getByRole('button', {name: '对话工具', exact: true}).click();
      await scheduleButton.click();
      await expect(table.getByText('渠道程序检查')).toBeVisible();
      await expect(table.getByText('每天 09:00、13:30、17:00')).toBeVisible();
      await dialog.screenshot({path:test.info().outputPath('schedule-list-'+width+'.png')});
      await expect(table.getByRole('button',{name:/查看脚本/})).toHaveCount(0);
      await expect(dialog.locator('header').getByRole('button',{name:'新建定时任务'})).toBeVisible();
      await table.getByRole('button',{name:'编辑 渠道程序检查'}).click();
      await page.getByRole('button',{name:/查看脚本.*check.py/}).click();
      const reader = page.getByRole('dialog',{name:'脚本 · check.py'});
      await expect(reader.locator('pre')).toContainText('channel-only-result');
      await reader.screenshot({path:test.info().outputPath('script-'+width+'.png')});
      await reader.getByRole('button',{name:'关闭脚本 · check.py'}).click();
      await page.keyboard.press('Escape');
      await expect(table).toBeVisible();
      await expect(table.getByText('其他会话的任务')).toHaveCount(0);
      await page.keyboard.press('Escape');
    }
    expect(engine.turns).toHaveLength(turns);
    await page.request.delete(path);
    await page.request.delete('/api/projects/'+project.id);

    // Older account switches retained the schedule only in the generated brief.
    const resumedClient = 'quota-handoff-scheduled-browser';
    const resumedThread = engine.turns.at(-1)!.threadId;
    const originalThread = randomUUID();
    const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
    const db = new Database(join(process.cwd(), '.test-data/e2e/agentmanager.db'));
    try {
      db.prepare('INSERT INTO conversation_retries(session_id,native_id,root_turn_id,data) VALUES(?,?,?,?)')
        .run(tabs[0].session_id, originalThread, 'failed-scheduled', JSON.stringify({
          action: 'quota_handoff', client_id: resumedClient, status: 'succeeded',
        }));
      db.prepare('INSERT INTO conversation_input_links(session_id,native_id,client_id,input_hash,after_offset,handoff_accounts) VALUES(?,?,?,?,?,?)')
        .run(tabs[0].session_id, resumedThread, resumedClient, '', Number.MAX_SAFE_INTEGER, '["account:old","native"]');
    } finally { db.close(); }
    const brief = {version:1, turns:[{input:'原定时提示词',scheduled_task:'历史接续巡检'}], truncated:false, older_omitted:false, omitted_turns:0};
    const continuation = '以下是上一会话的记录节选，可能不完整，仅供当前需求参考：\n<agentmanager_brief_context>\n'
      + JSON.stringify(brief) + '\n</agentmanager_brief_context>\n\n当前需求：\n请接续原轮次。';
    engine.record(resumedThread, 'event_msg', {
      type:'item_completed', turn_id:'scheduled-continuation',
      item:{type:'UserMessage', id:'scheduled-continuation-input', client_id:resumedClient, content:[{type:'text', text:continuation}]},
    });
    await page.reload();
    const resumedCard = chat.getByRole('button', { name: /定时任务 历史接续巡检/ });
    await expect(resumedCard).toBeVisible();
    await resumedCard.click();
    await expect(page.getByRole('dialog', { name: '定时任务 · 历史接续巡检' })).toContainText('请接续原轮次。');
  } finally { await engine.close(); }
});

test('SuperAgent opens each chat’s relative report after switching and refreshing', async ({page}, info) => {
  const engine = await fixtureNativeChannelEngine();
  try {
    const auth = await (await page.request.get('/api/auth/status')).json();
    expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
      data: {username: 'e2e-admin', password: 'test-password'},
    })).ok()).toBeTruthy();
    await page.request.put('/api/settings', {data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
    const file = '报告.md';
    const chats = [];
    for (const name of ['验收甲', '验收乙']) {
      const {id} = await (await page.request.post('/api/platform-ai/channel-tabs', {data:{name}})).json();
      const {session_id} = await (await page.request.post('/api/platform-ai/channel-tabs/conversations/' + id + '/session')).json();
      const history = await page.request.get('/api/sessions/' + session_id + '/conversation');
      expect(history.ok()).toBeTruthy();
      const {native_id,artifact_directory} = await history.json();
      const workspace = join(process.cwd(), '.test-data/e2e/workspaces',session_id);
      expect(engine.directories.get(native_id)).toBe(workspace);
      writeFileSync(join(workspace,'private.txt'),'private');
      expect((await page.request.get('/api/files/read',{params:{path:join(workspace,'private.txt')}})).status()).toBe(403);
      expect(artifact_directory).toMatch(new RegExp('/tabs/' + session_id + '/artifacts$'));
      writeFileSync(join(artifact_directory,file), '# ' + name + '检查结果');
      engine.record(native_id,'response_item',{type:'message',role:'assistant',phase:'final_answer',
        content:[{type:'output_text',text:'[最新验收报告](./' + file + ') · [缺失文件](./missing.md) · [越界文件](../outside.md)'}]});
      chats.push({id,name});
    }
    await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[],activeTab:'channel-workspace-' + chats[0].id}}});
    await page.goto('/');
    const preview = page.getByRole('dialog',{name:'文件预览 · ' + file});
    const checkReport = async (name:string) => {
      const chat = page.getByRole('region',{name:name + ' 渠道工作区'});
      await expect(chat.getByText('最新验收报告',{exact:false})).toBeVisible();
      const report = chat.getByRole('link',{name:'最新验收报告'});
      await expect(report).toBeVisible({timeout:5000});
      await expect(chat.getByRole('link',{name:'越界文件'})).toHaveCount(0);
      const missing = chat.getByRole('link',{name:'缺失文件'});
      await expect(missing).toHaveAttribute('href','#');
      await expect(missing).not.toHaveAttribute('data-chat-artifact');
      await missing.click();
      const error = page.getByRole('dialog',{name:'文件预览 · missing.md'}).getByRole('alert');
      await expect(error).toContainText('路径不存在或已被删除');
      await expect(error).toContainText('./missing.md');
      await page.keyboard.press('Escape');
      await expect(error).toBeHidden();
      await report.click();
      await expect(preview.getByRole('heading',{name:name + '检查结果'})).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(preview).toBeHidden();
    };
    await checkReport(chats[0].name);
    await page.screenshot({path:info.outputPath('superagent.png'),clip:{x:0,y:0,width:232,height:62}});
    await page.getByRole('navigation',{name:'渠道导航'}).getByRole('button',{name:chats[1].name,exact:true}).click();
    await checkReport(chats[1].name);
    await page.reload();
    await checkReport(chats[1].name);
    await page.getByRole('button',{name:'交付物索引',exact:true}).click();
    const index=page.getByRole('dialog',{name:'交付物索引'});
    const indexed = index.getByRole('button',{name:file,exact:true});
    for(const width of [1440,390]){
      await page.setViewportSize({width,height:850});
      await expect(indexed).toBeVisible();
      await expect(index.getByRole('button',{name:/^(missing|outside)\.md$/})).toHaveCount(0);
      await indexed.click();
      await expect(preview.getByRole('heading',{name:chats[1].name + '检查结果'})).toBeInViewport();
      await page.keyboard.press('Escape');
      await expect(indexed).toBeFocused();
    }
  } finally {await engine.close();}
});

test('deletes a platform web agent from the sidebar without deleting its neighbor', async ({page}, info) => {
  const engine = await fixtureNativeChannelEngine();
  try {
    const auth = await (await page.request.get('/api/auth/status')).json();
    expect((await page.request.post(auth.needsSetup ? '/api/auth/setup' : '/api/auth/login', {
      data:{username:'e2e-admin',password:'test-password'},
    })).ok()).toBeTruthy();
    await page.request.put('/api/settings',{data:{settings:{statusline_prompted:'true',app_theme:'light'}}});
    const path = '/api/platform-ai/channel-tabs';
    const create = async (name:string) => (await (await page.request.post(path,{data:{name}})).json()).id;
    const kept = await create('保留的工作');
    const id = await create('用量');
    const {session_id} = await (await page.request.post(path+'/conversations/'+id+'/session')).json();
    expect((await page.request.post('/api/scheduled-tasks',{data:{
      name:'统计用量',prompt:'检查用量',target_type:'existing',target_session_id:session_id,
      schedule_kind:'daily',schedule_value:'09:00',timezone:'Asia/Taipei',
    }})).ok()).toBeTruthy();
    await page.request.put('/api/user-state/app',{data:{value:{projectTabs:[],activeTab:'channel-workspace-'+id}}});
    await page.goto('/');
    const nav = page.getByRole('navigation',{name:'渠道导航'});
    const remove = nav.getByRole('button',{name:'删除 agent：用量'});
    const schedule = nav.getByRole('button',{name:'停用定时任务 · 用量'});
    const dialog = page.getByRole('dialog',{name:'删除「用量」？'});
    await expect(nav.getByRole('button',{name:'用量',exact:true})).toHaveAttribute('aria-current','page');
    for (const width of [1280,390]) {
      await page.setViewportSize({width,height:844});
      if (width===390) await page.getByRole('button',{name:'切换 superAgent',exact:true}).click();
      await remove.scrollIntoViewIfNeeded();
      await expect(remove).toBeInViewport();
      await expect(schedule).toBeInViewport();
      const a = (await schedule.boundingBox())!;
      const b = (await remove.boundingBox())!;
      expect(Math.abs(a.y+a.height/2-b.y-b.height/2)).toBeLessThan(2);
      expect(a.x+a.width).toBeLessThanOrEqual(b.x);
      await nav.screenshot({path:info.outputPath('web-agent-'+width+'.png')});
      await remove.click();
      await expect(dialog).toContainText('定时任务');
      if (width===1280) {
        await dialog.getByRole('button',{name:'取消'}).click();
        await expect(schedule).toBeVisible();
      }
    }
    await dialog.screenshot({path:info.outputPath('delete-confirm.png')});
    const confirm = dialog.getByRole('button',{name:'删除 agent',exact:true});
    await page.route('**/api/platform-ai/conversations/'+id, route => route.fulfill({
      status:503,json:{error:'删除请求较多，请稍后重试'},
    }),{times:1});
    await confirm.click();
    await expect(dialog.getByRole('alert')).toContainText('请稍后重试');
    await expect(remove).toHaveCount(1);
    await confirm.click();
    await expect(dialog).toBeHidden();
    await expect(remove).toHaveCount(0);
    await expect(nav.getByRole('button',{name:'保留的工作',exact:true})).toBeVisible();
    await page.reload();
    await page.getByRole('button',{name:'切换 superAgent',exact:true}).click();
    await expect(nav.getByRole('button',{name:'保留的工作',exact:true})).toBeVisible();
    await expect(remove).toHaveCount(0);
    const ids = (await (await page.request.get(path)).json()).tabs.map((tab:{id:string})=>tab.id);
    expect(ids).toContain(kept);
    expect(ids).not.toContain(id);
    // The UI closes before background history cleanup. Keep the fixture engine up
    // until the server has verified the empty child list and deleted the session.
    const Database = createRequire(import.meta.url)('../server/node_modules/better-sqlite3');
    const db = new Database(join(process.cwd(), '.test-data/e2e/agentmanager.db'),{readonly:true});
    try {
      const session = db.prepare('SELECT 1 FROM sessions WHERE id=?');
      await expect.poll(()=>session.get(session_id)).toBeUndefined();
    } finally { db.close(); }
  } finally { await engine.close(); }
});

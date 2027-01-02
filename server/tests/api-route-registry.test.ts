import {registerStartupRoutes} from '../src/startup-routes.js';
import Fastify from 'fastify';
import {once} from 'node:events';
import WebSocket from 'ws';
import {readFile,readdir} from 'fs/promises';
import {expect,it} from 'vitest';
import {authHook,createSession,createUser} from '../src/auth.js';
import {apiRoutePlugins,registerApiRoutes,registerApiWebsocket} from '../src/routes/index.js';
import {installApiFallback} from '../src/http-fallback.js';
import {installPlatformApiRegistry,platformApiExtras} from '../src/services/platform-ai/api-registry.js';
import {getAgentApiContract} from '../src/routes/agent.js';
import {buildAgentDocsApiSearch} from '../src/services/agent-docs-api-search.js';
import {dashboardOperations} from '../src/services/agent-docs-operations.js';
import {createTestDatabase} from './helpers/database.js';

it('registers every exported route plugin and keeps hooks/API errors reachable through startup and shutdown',async()=>{
 const dir=new URL('../src/routes/',import.meta.url);
 const exports=(await Promise.all((await readdir(dir)).filter(n=>n.endsWith('.ts')&&n!=='index.ts').map(async n=>[... (await readFile(new URL(n,dir),'utf8')).matchAll(/export const (\w+Routes)\s*:/g)].map(m=>m[1])))).flat();
 expect(Object.keys(apiRoutePlugins).sort()).toEqual(exports.sort());
 const database=createTestDatabase(),app=Fastify();
 try {
  await registerApiWebsocket(app);app.addHook('onRequest',authHook);installApiFallback(app);await registerApiRoutes(app);
  app.get('/*',async(_,reply)=>reply.type('text/html').send('SPA'));
  expect((await app.inject('/api/hooks/events-status')).statusCode).toBe(401);
  const user=createUser({username:'routes-admin',password:'password1',role:'admin'});
  const headers={cookie:`agentmanager_session=${createSession(user.id)}`};
  const status=await app.inject({url:'/api/hooks/events-status',headers});expect(status.statusCode).toBe(400);expect(status.json()).toEqual({error:'path is required'});
  const wrong=await app.inject({method:'POST',url:'/api/files/write',headers,payload:{}});expect(wrong.statusCode).toBe(405);expect(wrong.headers.allow).toContain('PUT');
  const missing=await app.inject({url:'/api/sessions/no-such-session/state',headers});expect(missing.statusCode).toBe(404);expect(missing.json()).toEqual({error:'Session not found or not running'});
 }finally{
  try{await app.close();}finally{database.cleanup();}
 }
});

it('classifies every registered API route and rejects obsolete dashboard operation definitions', async () => {
  const database = createTestDatabase(), app = Fastify();
  try {
    installPlatformApiRegistry(app);
    app.addHook('onRequest',authHook);
    registerStartupRoutes(app, async () => { throw new Error('unexpected restart'); });
    await registerApiWebsocket(app);
    await registerApiRoutes(app);
    await app.ready();
    const catalog = buildAgentDocsApiSearch(app);
    const registered = app.platformAiApiRegistry!;
    const grants={agent_api:'write'} as const;
    const visible = catalog.list(grants);
    const names: string[] = [];
    for (let offset = 0; ; offset += 10) {
      const page = catalog.discover({offset,limit:10},grants);
      names.push(...page.resources!);
      if (page.next_offset === null) break;
      expect(page.next_offset).toBe(offset+10);
    }
    expect(names).toEqual([...new Set(visible.map(row=>row.resource))].sort());
    for (const resource of names) {
      expect(resource).toMatch(/^[a-z][a-z0-9_]*$/);
      const ids: string[] = [];
      for (let offset = 0; ; offset += 10) {
        const page = catalog.discover({resource,offset,limit:10},grants);
        ids.push(...page.endpoints!.map(row=>row.endpoint_id));
        if (page.next_offset === null) break;
        expect(page.next_offset).toBe(offset+10);
      }
      expect(ids.sort()).toEqual(visible.filter(row=>row.resource===resource).map(row=>row.endpoint_id).sort());
    }
    for (const {resource, operations, endpoint_id} of visible) {
      expect(operations.length).toBeGreaterThan(0);
      for (const operation of operations) {
        expect(operation).toMatch(/^[a-z][a-z0-9_]*$/);
        const selector = {resource,operation,offset:0,limit:1};
        expect(catalog.discover(selector, grants)).toMatchObject({endpoints:[{endpoint_id}],next_offset:null});
        expect(catalog.discover(selector, grants, {}, () => false)).toEqual({endpoints:[],next_offset:null});
      }
    }
    expect(catalog.discover({offset:0,limit:1},grants,{},()=>false)).toEqual({resources:[],next_offset:null});
    for (const id of ['GET /api/version-check','GET /api/update-command']) {
      expect.soft(catalog.describe(id,grants)).toMatchObject({invoke:true,transport:'json'});
    }
    for (const id of ['POST /api/restart','GET /api/network-info']) {
      expect(registered.has(id)).toBe(true);
      expect(catalog.search(id,grants,1)).toEqual([]);
      expect(catalog.list(grants).some(row=>row.endpoint_id===id)).toBe(false);
      expect(catalog.describe(id,grants)).toBeUndefined();
    }
    const member=createUser({username:'ordinary-reader',password:'fixture-password'});
    const headers={cookie:'agentmanager_session='+createSession(member.id)};
    expect((await app.inject({method:'POST',url:'/api/restart',headers})).statusCode).toBe(403);
    expect((await app.inject({url:'/api/update-command',headers})).json().command).toBeTruthy();
    expect((await app.inject({url:'/api/version-check?channel=invalid',headers})).statusCode).toBe(400);
    for (const endpoint of ['GET /api/agent/providers/:agent/quota', 'GET /api/codex-quota', 'GET /api/scheduled-tasks/codex-quota']) {
      expect(registered.has(endpoint)).toBe(false);
      expect(catalog.describe(endpoint, { agent_api: 'write' })).toBeUndefined();
    }
    for (const [query, endpoint_id] of [
      ['查看程序执行结果','GET /api/scheduled-tasks/program-results'],
      ['查看阶段日志','GET /api/scheduled-tasks/:id/runs'],
      ['定时程序重启中断','GET /api/scheduled-tasks/:id/runs'],
      ['查看 Codex 周额度', 'GET /api/agent-quota/:agent'],
      ['查询定时任务 Codex 额度', 'GET /api/scheduled-tasks/agent-quota'],
      ['查看已投递正文', 'GET /api/platform-ai/conversations/:id'],
      ['渠道消息投递状态', 'GET /api/platform-ai/conversations/:id'],
      ['查看企微群聊引用图文', 'GET /api/platform-ai/conversations/:id'],
    ]) {
      expect(catalog.search(query, { agent_api: 'read' }, 1, 'GET')).toMatchObject([{ endpoint_id, invoke: true }]);
    }
    expect(catalog.search('定时任务阶段超时', { agent_api: 'write' }, 3, 'POST').map(row => row.endpoint_id))
      .toContain('POST /api/scheduled-tasks');
    expect(catalog.search('修改定时任务阶段超时', { agent_api: 'write' }, 1, 'PATCH'))
      .toMatchObject([{ endpoint_id: 'PATCH /api/scheduled-tasks/:id' }]);
    expect(catalog.search('定时任务编排',{agent_api:'write'},3,'POST').map(row=>row.endpoint_id))
      .toContain('POST /api/scheduled-tasks');
    expect(catalog.search('Channels agent 多选项目绑定', {agent_api:'write'}, 1, 'PUT'))
      .toMatchObject([{endpoint_id:'PUT /api/platform-ai/channel-tabs/:id',transport:'user'}]);
    expect(catalog.describe('PUT /api/platform-ai/channel-tabs/:id', {agent_api:'write'}))
      .toMatchObject({transport:'user',parameters:expect.stringContaining('project_ids')});
    expect(catalog.describe('PUT /api/platform-ai/channel-tabs/:id', {agent_api:'write'})?.parameters)
      .toContain('conversation?: {id, title}');
    expect(catalog.search('全文检索对话',{agent_api:'read'},1,'POST'))
      .toMatchObject([{endpoint_id:'POST /api/sessions/:id/conversation/search',transport:'user'}]);
    expect(catalog.describe('POST /api/sessions/:id/conversation/history-access',{agent_api:'write'}))
      .toBeFalsy();
    expect(catalog.search('连续对话', {agent_api:'read'}, 1, 'GET'))
      .toMatchObject([{endpoint_id:'GET /api/sessions/:id/conversation/archive',transport:'user'}]);
    expect(catalog.search('归档回答用量', {agent_api:'read'}, 1, 'GET'))
      .toMatchObject([{endpoint_id:'GET /api/sessions/:id/conversation/archive',transport:'user'}]);
    expect(catalog.describe('GET /api/sessions/:id/conversation/archive', {agent_api:'read'})?.parameters)
      .toContain('statistics.conclusion');
    expect(catalog.search('编辑客户 API Key 每日 Token 上限和金额上限',{settings:'write'},1,'PATCH')).toMatchObject([
      {endpoint_id:'PATCH /api/agent-management/customer-keys/:id',invoke:true}]);
    expect(catalog.search('删除已作废的客户 API Key',{settings:'write'},1,'DELETE')).toMatchObject([
      {endpoint_id:'DELETE /api/agent-management/customer-keys/:id/record',invoke:true}]);
    expect(catalog.search('缓存会话',{settings:'write'},1,'GET')).toMatchObject([
      {endpoint_id:'GET /api/agent-management/customer-keys/:id/calls',invoke:true}]);
    expect(catalog.search('Codex SDK 常驻预热',{settings:'write'},1,'PATCH')[0]?.endpoint_id)
      .toBe('PATCH /api/agent-management/customer-keys/:id');
    expect(catalog.search('Codex SDK 转发方式',{settings:'write'},1,'PATCH')).toMatchObject([
      {endpoint_id:'PATCH /api/agent-management/customer-keys/:id',invoke:true}]);
    expect(catalog.describe('PATCH /api/agent-management/customer-keys/:id',{settings:'write'})?.parameters)
      .toContain('idle_seconds');
    expect(catalog.search('旧版函数调用',{settings:'write'},1,'POST')).toMatchObject([
      {endpoint_id:'POST /api/v1/responses'}]);
    expect(catalog.describe('POST /api/v1/responses',{settings:'write'})?.parameters)
      .toContain('max_output_tokens');
    expect(catalog.search('Codex 回合状态',{settings:'write'},1,'POST')).toMatchObject([
      {endpoint_id:'POST /api/v1/responses'}]);
    expect(catalog.describe('POST /api/v1/responses',{settings:'write'})).toMatchObject({transport:'user'});
    expect(catalog.describe('POST /api/v1/responses',{settings:'write'})?.parameters)
      .toContain('x-codex-turn-state');
    expect(catalog.search('首字分段耗时',{settings:'write'},1,'GET')).toMatchObject([
      {endpoint_id:'GET /api/agent-management/customer-keys/:id/calls',invoke:true}]);
    expect(catalog.describe('GET /api/agent-management/customer-keys/:id/calls',{settings:'write'})?.parameters)
      .toContain('upstream_headers_ms');
    expect(catalog.describe('GET /api/agent-management/customer-keys/:id/calls',{settings:'write'})?.parameters)
      .toContain('pool_wait_ms');
    expect(catalog.search('客户 Key 逐次调用记录',{settings:'write'},1,'GET')).toMatchObject([
      {endpoint_id:'GET /api/agent-management/customer-keys/:id/calls',invoke:true}]);
    const content = 'GET /api/agent-management/customer-keys/:id/calls/:call';
    expect(catalog.describe(content,{settings:'write'})).toMatchObject({
      resource:'customer_key',operations:['call_content'],transport:'json',invoke:true,
      call:{path_params:['id','call']},
    });
    for (const query of ['查看调用正文','查看模型请求原文','查看单次调用的请求和模型回复','查看原始请求和转发内容','查看上游请求头和 Payload'])
      expect(catalog.search(query,{settings:'write'},1,'GET'),query).toMatchObject([{endpoint_id:content,invoke:true}]);
    expect(catalog.search('客户 Key 调用 IP 次数',{settings:'write'},1,'GET')).toMatchObject([
      {endpoint_id:'GET /api/agent-management/customer-keys/:id/clients',invoke:true}]);
    expect(catalog.describe('POST /api/agent-management/customer-keys/:id/reveal',{settings:'write'}))
      .toMatchObject({transport:'secret'});
    expect(catalog.search('创建客户 API Key', {settings:'write'}, 1, 'POST')).toMatchObject([
      {endpoint_id:'POST /api/agent-management/customer-keys',transport:'secret'}]);
    expect(catalog.describe('GET /api/agent-management/customer-keys',{settings:'write'})).toMatchObject({invoke:true,parameters:expect.stringContaining('internal_keys')});
    expect(catalog.search('内部共享 Key',{settings:'write'},1,'GET')).toMatchObject([
      {endpoint_id:'GET /api/agent-management/customer-keys'}]);
    expect(catalog.describe('POST /api/agent-management/customer-keys',{settings:'write'})?.parameters)
      .toContain('concurrency_limit');
    expect(catalog.describe('POST /api/agent-management/customer-keys',{settings:'write'})?.parameters)
      .not.toContain('authorized');
    expect(catalog.describe('PUT /api/agent-management/customer-keys/subscriptions/:account',{settings:'write'}))
      .toBeUndefined();
    const responses = catalog.describe('POST /api/v1/responses',grants);
    expect(responses).toMatchObject({transport:'user',parameters:expect.stringContaining('client tool_search')});
    expect(responses?.parameters).toContain('response.failed');
    expect(responses?.parameters).toContain('service_tier (fast maps to priority');
    expect(catalog.search('Codex 订阅直连服务档位',grants,1,'POST')).toMatchObject([
      {endpoint_id:'POST /api/v1/responses',transport:'user'}]);
    expect(responses?.invoke).toBeUndefined();
    expect(catalog.search('客户调用 Responses 模型',grants,1,'POST')).toMatchObject([
      {endpoint_id:'POST /api/v1/responses',transport:'user'}]);
    for (const query of ['客户调用 Chat Completions 模型', 'Chat Completions 转 Responses', 'OpenAI 兼容调用', '图片能力检测'])
      expect(catalog.search(query,grants,1,'POST'),query).toMatchObject([
        {endpoint_id:'POST /api/v1/chat/completions',transport:'user'}]);
    const resetId = 'POST /api/codex/environments/:id/reset-credits/redeem';
    const resetGrants = {agent_api:'write',settings:'write'} as const;
    expect(catalog.search('使用 Codex 重置卡', resetGrants, 1, 'POST'))
      .toMatchObject([{endpoint_id:resetId,transport:'user'}]);
    const reset = catalog.describe(resetId, resetGrants);
    expect(reset).toMatchObject({transport:'user',response:{refreshed:expect.any(String)}});
    expect(reset?.invoke).toBeUndefined();
    const deleteChat = 'DELETE /api/platform-ai/conversations/:id';
    expect(catalog.search('删除外部渠道会话', {agent_api:'write'}, 1, 'DELETE'))
      .toMatchObject([{endpoint_id:deleteChat,transport:'user'}]);
    expect(catalog.search('删除平台 agent', {agent_api:'write'}, 1, 'DELETE'))
      .toMatchObject([{endpoint_id:deleteChat,transport:'user'}]);
    expect(catalog.describe(deleteChat, {agent_api:'write'})?.parameters).toContain('web agent');
    expect(catalog.describe(deleteChat, {agent_api:'write'})?.invoke).toBeUndefined();
    const bindingGrants = {settings:'write',roles:'write'} as const;
    expect(catalog.search('绑定机器人会话与平台用户', bindingGrants, 1, 'POST'))
      .toMatchObject([{endpoint_id:'POST /api/platform-ai/bindings',transport:'user'}]);
    expect(catalog.search('绑定企微群聊消息来源', bindingGrants, 1, 'POST'))
      .toMatchObject([{endpoint_id:'POST /api/platform-ai/bindings',transport:'user'}]);
    expect(catalog.describe('POST /api/platform-ai/bindings', bindingGrants)?.parameters).toContain('chat_id');
    expect(catalog.search('重新连接 QQ WebSocket', bindingGrants, 1, 'POST'))
      .toMatchObject([{endpoint_id:'POST /api/platform-ai/channels/:id/reconnect',transport:'user'}]);
    expect(catalog.describe('PUT /api/platform-ai/channels/:id', bindingGrants))
      .toMatchObject({transport:'user',parameters:expect.stringContaining('config.transport')});
    const personalGrants = {agent_api:'write',channels:'write'} as const;
    expect(catalog.search('创建自己的渠道连接', personalGrants, 1, 'POST'))
      .toMatchObject([{endpoint_id:'POST /api/platform-ai/channels',transport:'user'}]);
    expect(catalog.describe('GET /api/platform-ai/channels',personalGrants))
      .toMatchObject({transport:'json',parameters:expect.stringContaining('channels:write')});
    const callbackId = 'POST /api/platform-ai/callbacks/:id';
    expect(catalog.search('查看渠道语音转写失败', {agent_api:'read'}, 1, 'GET'))
      .toMatchObject([{endpoint_id:'GET /api/platform-ai/conversations/:id'}]);
    expect(catalog.search('查看 QQ 分享卡片消息顺序', {agent_api:'read'}, 1, 'GET'))
      .toMatchObject([{endpoint_id:'GET /api/platform-ai/conversations/:id'}]);
    expect(catalog.describe('GET /api/platform-ai/conversations/:id', {agent_api:'read'})?.parameters).toContain('channel_time_ms');
    expect(catalog.search('查看 QQ 引用原文', {agent_api:'read'}, 1, 'GET'))
      .toMatchObject([{endpoint_id:'GET /api/platform-ai/conversations/:id'}]);
    expect(catalog.describe('GET /api/platform-ai/conversations/:id', {agent_api:'read'})?.parameters).toContain('quote_unavailable');
    const callback = catalog.describe(callbackId, bindingGrants);
    expect(callback).toMatchObject({access:'internal',parameters:expect.stringContaining('asr_refer_text')});
    expect(callback?.invoke).toBeUndefined();
    const secret = catalog.describe('POST /api/platform-ai/channels/:id/bot-secret', {settings:'write',roles:'write'});
    expect(secret).toMatchObject({transport:'secret'});
    expect(secret?.invoke).toBeUndefined();
    expect([...registered.keys()].filter(id => !catalog.endpointIds.has(id))).toEqual([]);
    const published = [
      ...dashboardOperations.keys(),
      ...[...getAgentApiContract().endpoints, ...platformApiExtras].map(({ method, path }) => `${method} ${path.split('?')[0]}`),
    ];
    expect(published.filter(id => !registered.has(id.replace(/^WS /, 'GET ')))).toEqual([]);
  } finally {
    await app.close();
    database.cleanup();
  }
});

it('closes active sockets and removes the API upgrade listener on shutdown',async()=>{
 const app=Fastify();
 await registerApiWebsocket(app);
 app.get('/fixture',{websocket:true},()=>{});
 const address=await app.listen({host:'127.0.0.1',port:0});
 const socket=new WebSocket(address.replace(/^http:/,'ws:')+'/fixture');
 try{
  await once(socket,'open');
  await Promise.all([once(socket,'close'),app.close()]);
  expect(app.websocketServer.clients.size).toBe(0);
  expect(app.server.listenerCount('upgrade')).toBe(0);
 }finally{
  socket.terminate();
  await app.close();
 }
});

it('finishes shutdown even when a connected peer never answers the close handshake',async()=>{
  const app=Fastify();
  await registerApiWebsocket(app);
  app.get('/fixture',{websocket:true},()=>{});
  const address=await app.listen({host:'127.0.0.1',port:0});
  const url=address.replace(/^http:/,'ws:')+'/fixture';
  const stalled=new WebSocket(url), active=new WebSocket(url);
  let timeout:NodeJS.Timeout|undefined;
  let closing:Promise<void>|undefined;
  try {
    await Promise.all([once(stalled,'open'),once(active,'open')]);
    stalled.pause();
    const normal=once(active,'close');
    closing=app.close();
    await Promise.race([
      Promise.all([closing,normal]),
      new Promise<never>((_,reject)=>{
        timeout=setTimeout(()=>reject(Error('Unresponsive peer prevented shutdown')),2000);
      }),
    ]);
    expect((await normal)[0]).not.toBe(1006);
    expect(app.websocketServer.clients.size).toBe(0);
    expect(app.server.listenerCount('upgrade')).toBe(0);
  } finally {
    clearTimeout(timeout);
    stalled.resume();
    stalled.terminate();
    active.terminate();
    await (closing??app.close());
  }
});

import {seedUsageLedger} from './helpers/usage-ledger.js';
import {apiKeyProbe} from '../src/services/agents/provider-probe.js';
import {registerStartupRoutes} from '../src/startup-routes.js';
import Fastify from 'fastify';
import { execFile, execFileSync } from 'node:child_process';
import { mkdir, stat, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import WebSocket from 'ws';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as conversationReader from '../src/services/conversation-reader.js';
import { authHook, createSession, createUser, setProjectToolAccess } from '../src/auth.js';
import { config } from '../src/config.js';
import { getDb } from '../src/db/index.js';
import { registerApiRoutes, registerApiWebsocket } from '../src/routes/index.js';
import {agentDescriptors} from '../src/services/agents/index.js';
import { agentDocsLaunch } from '../src/services/agent-docs.js';
import {saveFeatureLimits} from '../src/services/feature-permissions.js';
import {setUserRoles} from '../src/services/rbac.js';
import { broadcastEphemeral } from '../src/services/event-store.js';
import { installPlatformApiRegistry } from '../src/services/platform-ai/api-registry.js';
import { receiveMessage } from '../src/services/platform-ai/store.js';
import { revalidateUserConnections } from '../src/services/user-connections.js';
import { createTestDatabase } from './helpers/database.js';
import { getSession } from '../src/services/session-manager.js';
import { usageDay, usageTimezone } from '../src/services/agents/codex/usage-time.js';
import { refreshUsageReports, stopUsageReports } from '../src/services/agents/codex/usage-reports.js';
import { factId } from '../src/services/agents/session-fact-values.js';
import { initModelPricing } from '../src/services/agents/model-pricing.js';

let app: ReturnType<typeof Fastify>;
let fixture: ReturnType<typeof createTestDatabase>;
let base: string;
let member: ReturnType<typeof createUser>;
let other: ReturnType<typeof createUser>;
let memberToken: string;
let probeDispatch = false;

beforeEach(async () => {
  fixture = createTestDatabase();
  member = createUser({ username: 'managed-member', password: 'fixture-password' });
  other = createUser({ username: 'different-member', password: 'different-fixture-password' });
  const project = join(fixture.dir, 'project');
  await mkdir(project);
  getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('fixture','Fixture project',?,?)").run(project, member.id);
  setProjectToolAccess({ projectId: 'fixture', userId: member.id, canSession: true, canTerminal: true,
    sessionClients: ['claude'], grantedBy: member.id });
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('tab','fixture','Fixture','running','session','claude',?)").run(member.id);
  memberToken = agentDocsLaunch(getSession('tab')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
  app = Fastify();
  installPlatformApiRegistry(app);
  await registerApiWebsocket(app);
  app.addHook('onRequest', authHook);
  // Exercise real route matching and identity without executing arbitrary business
  // handlers (e.g. provider setup, process control or file mutations).
  app.addHook('onRequest', async (req, reply) => {
    if (probeDispatch && !req.url.startsWith('/api/agent-docs/'))
      return reply.send({route:req.method+' '+req.routeOptions.url,actor:req.user?.id});
  });
  await registerApiRoutes(app);
  registerStartupRoutes(app,async()=>{ throw new Error('Unexpected restart'); });
  base = await app.listen({ host: '127.0.0.1', port: 0 });
});

afterEach(async () => {
  await app.close();
  await stopUsageReports();
  fixture.cleanup();
});

function invocation(payload: object) {
  return app.inject({ method: 'POST', url: '/api/agent-docs/invoke', payload, headers: { authorization: 'Bearer ' + memberToken } });
}

it('finds live tool details through the authorized conversation socket', async () => {
  const endpoint_id = 'WS /api/sessions/:id/conversation/stream';
  const headers = {authorization:'Bearer '+memberToken};
  const catalog = await app.inject({url:'/api/agent-docs/apis',query:{q:'查看工具调用详情',method:'WS'},headers});
  expect(catalog.json().endpoints[0]).toMatchObject({endpoint_id, transport:'socket'});
  const detail = await app.inject({url:'/api/agent-docs/apis',query:{endpoint_id},headers});
  expect(JSON.stringify(detail.json().endpoint)).toContain('arguments_preview');
  const commands=await app.inject({url:'/api/agent-docs/apis',query:{q:'加载完整命令',method:'WS'},headers});
  expect(commands.json().endpoints[0]).toMatchObject({endpoint_id,transport:'socket'});
  expect(JSON.stringify(detail.json().endpoint)).toContain('tool_command_result');
  const preview=await app.inject({url:'/api/agent-docs/apis',query:{q:'实时预览文件写入',method:'WS'},headers});
  expect(preview.json().endpoints[0]).toMatchObject({endpoint_id,transport:'socket'});
  expect(JSON.stringify(detail.json().endpoint)).toContain('write_preview');
  const hint=await app.inject({url:'/api/agent-docs/apis',query:{q:'新开预热',method:'WS'},headers});
  expect(hint.json().endpoints[0]).toMatchObject({endpoint_id,transport:'socket'});
  expect(JSON.stringify(detail.json().endpoint)).toContain('fresh_interest');
  const url = base.replace(/^http/, 'ws') + '/api/sessions/tab/conversation/stream?protocol=2';
  const allowed = new WebSocket(url, {headers:{...headers,'x-agent-docs-endpoint':endpoint_id}});
  const denied = new WebSocket(url, {headers:{cookie:'agentmanager_session='+createSession(other.id)}});
  try {
    const [message] = await Promise.all([
      once(allowed, 'message'),
      expect(once(denied, 'open')).rejects.toThrow('Unexpected server response: 404'),
    ]);
    // This authorized agent has no bound native session in the fixture.
    expect(JSON.parse(String(message[0]))).toMatchObject({type:'unavailable'});
  } finally {
    allowed.terminate();
    denied.terminate();
  }
});

it('keeps manual cross-agent searches while blocking agent reads through ordinary APIs and sockets',async()=>{
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('peer','fixture','Other','running','session','claude',?)").run(member.id);
  const cookie='agentmanager_session='+createSession(member.id);
  const history=vi.spyOn(conversationReader,'readConversation').mockResolvedValue({
    available:true,generation:'one',reset:false,has_more:false,statistics:[],metadata:null,cache_drops:[],
    messages:[{id:'a'.repeat(32),role:'user',timestamp:null,text:'检索范围验收'}],
  });
  try{
    const manual=await app.inject({url:'/api/sessions/peer/conversation/search',method:'POST',headers:{cookie},payload:{query:'范围验收'}});
    expect(manual.json()).toMatchObject({rows:[{text:'检索范围验收'}]});
    history.mockClear();
    for(const suffix of ['conversation','conversation/brief','agent-messages','completed-turn','display','output','rendered-output']){
      const endpoint_id='GET /api/sessions/:id/'+suffix;
      const result=await invocation({endpoint_id,path_params:{id:'peer'}});
      expect(result.statusCode,endpoint_id).toBe(404);
      expect(result.body).not.toContain('检索范围验收');
    }
    expect(history).not.toHaveBeenCalled();
    const chat=receiveMessage({userId:member.id,externalUserId:member.id,chatId:'peer-chat',messageId:'one',content:'unrelated'});
    getDb().prepare("UPDATE platform_ai_conversations SET session_id='peer' WHERE id=?").run(chat.conversation_id);
    const channel={endpoint_id:'GET /api/platform-ai/conversations/:id',path_params:{id:chat.conversation_id}};
    expect((await invocation(channel)).statusCode).toBe(404);
    expect((await app.inject({url:'/api/platform-ai/conversations/'+chat.conversation_id,headers:{cookie}})).statusCode).toBe(200);
    const socket=new WebSocket(base.replace(/^http/,'ws')+'/api/sessions/peer/conversation/stream?protocol=2',
      {headers:{authorization:'Bearer '+memberToken,'x-agent-docs-endpoint':'WS /api/sessions/:id/conversation/stream'}});
    try {await expect(once(socket,'open')).rejects.toThrow('Unexpected server response: 404');}
    finally {socket.terminate();}
  }finally{history.mockRestore();}
});

it('finds direct dispatch and creation without a cleanup prerequisite', async () => {
  const headers = { authorization: 'Bearer ' + memberToken };
  for (const [q, path] of [['直接派工', 'messages'], ['直接创建 agent', 'tabs']]) {
    const endpoint_id = 'POST /api/agent-docs/' + path;
    const search = await app.inject({ url: '/api/agent-docs/apis', query: { q, method: 'POST', limit: '1' }, headers });
    expect(search.json().endpoints[0].endpoint_id).toBe(endpoint_id);
    const detail = await app.inject({ url: '/api/agent-docs/apis', query: { endpoint_id }, headers });
    expect(detail.json().endpoint.description).toContain('No prior child cleanup is required');
  }
});

it('discovers injected context and applies session access to startup and continuation requests', async () => {
  const endpoint_id = 'GET /api/sessions/:id/conversation';
  const catalog = await app.inject({url:'/api/agent-docs/apis',query:{q:'会话上下文'},headers:{authorization:'Bearer '+memberToken}});
  expect(catalog.json().endpoints[0].endpoint_id).toBe(endpoint_id);
  const usage = await app.inject({url:'/api/agent-docs/apis',query:{q:'实时额度耗用'},headers:{authorization:'Bearer '+memberToken}});
  expect(usage.json().endpoints[0]).toMatchObject({endpoint_id,invoke:true});
  const brief = await app.inject({url:'/api/agent-docs/apis',query:{q:'简要压缩前后 Token'},headers:{authorization:'Bearer '+memberToken}});
  expect(brief.json().endpoints).toContainEqual(expect.objectContaining({endpoint_id,invoke:true}));
  const occupancy = await app.inject({url:'/api/agent-docs/apis',query:{q:'上下文窗口占用率'},headers:{authorization:'Bearer '+memberToken}});
  expect(occupancy.json().endpoints).toContainEqual(expect.objectContaining({endpoint_id,invoke:true}));
  const native = await app.inject({url:'/api/agent-docs/apis',query:{q:'Claude Code 系统提示词'},headers:{authorization:'Bearer '+memberToken}});
  expect(native.json().endpoints[0].endpoint_id).toBe(endpoint_id);
  const detail = await app.inject({url:'/api/agent-docs/apis',query:{endpoint_id},headers:{authorization:'Bearer '+memberToken}});
  expect(detail.json().endpoint.description).toContain('before_window and after_window');
  expect(detail.json().endpoint.response.startup_context).toContain('startup_kind');
  const query = {include_context:'true',include_runtime:'false'};
  expect((await invocation({endpoint_id,path_params:{id:'tab'},query})).statusCode).toBe(200);
  const headers = {cookie:'agentmanager_session='+createSession(other.id)};
  for (const params of [query,{context_before:'1:2:3000000'}]) {
    expect((await app.inject({url:'/api/sessions/tab/conversation',query:params,headers})).statusCode).toBe(404);
  }
});

it('discovers context occupancy and enforces access to the bound session',async()=>{
  const endpoint_id='GET /api/sessions/:id/controls';
  const headers={authorization:'Bearer '+memberToken};
  const catalog=await app.inject({url:'/api/agent-docs/apis',query:{q:'上下文占用'},headers});
  expect(catalog.json().endpoints[0]).toMatchObject({endpoint_id,invoke:true});
  getDb().prepare("UPDATE sessions SET claude_session_id='original' WHERE id='tab'").run();
  const result=await invocation({endpoint_id,path_params:{id:'tab'}});
  expect(result.statusCode).toBe(200);
  expect(result.body).toContain('"usage":null');
  const details=await app.inject({url:'/api/agent-docs/apis',query:{q:'上下文 Token 详情'},headers});
  expect(details.json().endpoints[0]).toMatchObject({endpoint_id:'GET /api/sessions/:id/context-breakdown',invoke:true});
  expect(result.body).toContain('"contextBreakdown":true');
  const noAccess=await app.inject({url:'/api/sessions/tab/context-breakdown',headers:{cookie:'agentmanager_session='+createSession(other.id)}});
  expect(noAccess.statusCode).toBe(404);
  const denied=await app.inject({url:'/api/sessions/tab/controls',headers:{cookie:'agentmanager_session='+createSession(other.id)}});
  expect(denied.statusCode).toBe(404);
});

it('dispatches one authorized move under the agent owner and replays its receipt',async()=>{
  const owner=createUser({username:'move-admin',password:'fixture-password',role:'admin'});
  const db=getDb();
  const target=join(fixture.dir,'destination');
  await mkdir(target);
  db.prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('target','Target',?,?)").run(target,owner.id);
  db.prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('caller','fixture','caller','running','session','claude',?)").run(owner.id);
  db.prepare("UPDATE sessions SET created_by_user_id=?,claude_session_id='source' WHERE id='tab'").run(owner.id);
  const token=agentDocsLaunch(getSession('caller')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
  const catalog=await app.inject({url:'/api/agent-docs/apis',query:{q:'跨项目移动 agent',method:'POST'},headers:{authorization:'Bearer '+token}});
  expect(catalog.json().endpoints[0]).toMatchObject({endpoint_id:'POST /api/sessions/:id/move-project',invoke:true});
  const invoke=()=>app.inject({method:'POST',url:'/api/agent-docs/invoke',headers:{authorization:'Bearer '+token},
    payload:{endpoint_id:'POST /api/sessions/:id/move-project',request_id:'move-once',path_params:{id:'tab'},
      body:{source_project_id:'fixture',target_project_id:'target',expected_native_id:'source'}}});
  const manager=await import('../src/services/session-manager.js');
  const replace=vi.spyOn(manager,'newSessionConversation').mockResolvedValue({ok:true});
  try {
    for(let i=0;i<2;i++){
      const response=(await invoke()).json();
      expect(response,response.result?.error).toMatchObject({result:{status:'responded',data:{ok:true}}});
    }
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace.mock.calls[0][5]).toMatchObject({move:{userId:owner.id,target:'target',path:target},brief:true});
  }finally{replace.mockRestore();}
});

it('discovers project moves and rejects an unauthorized caller',async()=>{
  const endpoint_id='POST /api/sessions/:id/move-project';
  const catalog=await app.inject({url:'/api/agent-docs/apis',query:{q:'跨项目移动 agent',method:'POST'},headers:{authorization:'Bearer '+memberToken}});
  expect(catalog.json().endpoints[0]).toMatchObject({endpoint_id,invoke:true});
  const move=await invocation({endpoint_id,path_params:{id:'tab'},request_id:'move-denied',body:{
    source_project_id:'source',target_project_id:'target',expected_native_id:'original',
  }});
  expect(move.json()).toMatchObject({result:{status:'rejected',status_code:403}});
});

it('discovers visible reasoning summaries through authorized conversation history', async () => {
  const catalog = await app.inject({url:'/api/agent-docs/apis',query:{q:'查看思考摘要',method:'GET'},
    headers:{authorization:'Bearer '+memberToken}});
  expect(catalog.json().endpoints[0]).toMatchObject({endpoint_id:'GET /api/sessions/:id/conversation',invoke:true});
});

it('finds the manual Chat bridge without granting model access to the agent credential',async()=>{
  const headers={authorization:'Bearer '+memberToken};
  const endpoint_id='POST /api/v1/chat/completions';
  const catalog=await app.inject({url:'/api/agent-docs/apis',query:{q:'OpenAI 兼容调用',method:'POST'},headers});
  expect(catalog.json().endpoints[0]).toMatchObject({endpoint_id,transport:'user'});
  const detail=await app.inject({url:'/api/agent-docs/apis',query:{endpoint_id},headers});
  expect(JSON.stringify(detail.json().endpoint)).toContain('stream_options.include_usage');
  expect(detail.json().endpoint.parameters).toContain('max_tokens=16');
  expect((await invocation({endpoint_id})).statusCode).toBe(422);
});

it('discovers shared Key bindings and checks user Engine permissions as the calling agent', async () => {
  const headers = {authorization:'Bearer '+memberToken};
  const endpoint_id = 'GET /api/users/:id/codex-environments';
  const read = () => invocation({endpoint_id,path_params:{id:other.id}});
  expect((await read()).statusCode).toBe(403);
  setUserRoles(member.id,['admin']);
  const catalog = await app.inject({url:'/api/agent-docs/apis',query:{q:'共享 Key 绑定与来源',method:'GET'},headers});
  expect(catalog.json().endpoints[0]).toMatchObject({endpoint_id,invoke:true});
  const detail = await app.inject({url:'/api/agent-docs/apis',query:{endpoint_id},headers});
  expect(JSON.stringify(detail.json().endpoint)).toContain('key_group_id');
  expect((await read()).json().data.environments).toContainEqual(expect.objectContaining({id:'native',access:'inherit'}));
});

it('finds internal forwarding history and subscription SDK settings by task', async () => {
  const headers = {authorization:'Bearer '+memberToken};
  for (const q of ['内部转发用量', '官方账号 SDK 设置']) {
    const catalog = await app.inject({url:'/api/agent-docs/apis',query:{q,method:'GET'},headers});
    expect(catalog.json().endpoints[0]?.endpoint_id, q).toBe('GET /api/agent-management/customer-keys');
  }
});

it('finds external gateway keys separately from agent creation and personal platform keys', async () => {
  const headers = {authorization:'Bearer '+memberToken};
  for (const q of ['创建外部 API Key', '创建客户 Key', '签发模型 Key', '新建 Freehand']) {
    const catalog = await app.inject({url:'/api/agent-docs/apis',query:{q,method:'POST'},headers});
    const path = q === '新建 Freehand' ? '/api/sessions' : '/api/agent-management/customer-keys';
    expect(catalog.json().endpoints[0]?.endpoint_id, q).toBe('POST ' + path);
  }
});

it.each(['Freehand QQ 私聊读取桌面','Freehand 默认授权','Freehand 免审批'])('finds the browser boundary for %s', async (q) => {
  const headers = {authorization:'Bearer '+memberToken};
  const endpoint_id = 'POST /api/sessions/:id/input';
  const catalog = await app.inject({url:'/api/agent-docs/apis',query:{q,method:'POST'},headers});
  expect(catalog.json().endpoints[0]?.endpoint_id).toBe(endpoint_id);
  const detail = await app.inject({url:'/api/agent-docs/apis',query:{endpoint_id},headers});
  expect(JSON.stringify(detail.json().endpoint)).toContain('direct browser session of the owning admin');
  expect(JSON.stringify(detail.json().endpoint)).toContain('automatic command approval');
});

it('discovers engine switching and applies the invoking user’s agent permissions', async()=>{
  const headers = {authorization:'Bearer '+memberToken};
  const endpoint_id = 'POST /api/sessions/:id/engine';
  for (const q of ['切换 Engine','同引擎切换账号','dsh 切换账号','Claude 共享 Codex Provider','Grok 订阅切换 Engine','切换到 Pi','切换到 Freehand','切换到 dsh','切换到 OpenCode']) {
    const catalog = await app.inject({url:'/api/agent-docs/apis',query:{q,method:'POST'},headers});
    expect(catalog.json().endpoints[0]).toMatchObject({endpoint_id,invoke:true});
  }
  getDb().prepare("UPDATE sessions SET claude_session_id='original' WHERE id='tab'").run();
  const query = {agent_id:'codex',environment_id:'native'};
  const path_params = {id:'tab'};
  const models = await invocation({endpoint_id:'GET /api/sessions/:id/engine-models',path_params,query});
  expect(models.statusCode).toBe(403);
  const warm = await app.inject({method:'POST',url:'/api/sessions/tab/engine/prepare',headers,payload:{}});
  expect(warm.statusCode).toBe(401);
  const deniedWarm = await app.inject({method:'POST',url:'/api/sessions/tab/engine/prepare',
    headers:{cookie:'agentmanager_session='+createSession(member.id)},
    payload:{...query,expected_native_id:'original',expected_agent_id:'claude',model_id:'sample',mode:'empty'}});
  expect(deniedWarm.statusCode).toBe(403);
  const transfer = await invocation({endpoint_id,path_params,request_id:'transfer-denied',body:{
    ...query,expected_native_id:'original',expected_agent_id:'claude',model_id:'sample',mode:'empty',
  }});
  expect(transfer.json()).toMatchObject({result:{status:'rejected',status_code:403}});
  expect(getSession('tab')?.claude_session_id).toBe('original');
});

it('discovers personal feature limits only with the required grants and honors the current policy', async()=>{
  const endpoint_id = 'GET /api/rbac/users/:id/features';
  const headers = {authorization:'Bearer '+memberToken};
  const search = async()=> (await app.inject({url:'/api/agent-docs/apis?'+new URLSearchParams({q:endpoint_id}),headers})).json();
  expect((await search()).endpoints).toHaveLength(0);
  expect((await invocation({endpoint_id,path_params:{id:other.id}})).statusCode).toBe(404);
  setUserRoles(member.id,['admin']);
  expect((await search()).endpoints[0].endpoint_id).toBe(endpoint_id);
  expect((await invocation({endpoint_id,path_params:{id:other.id}})).statusCode).toBe(200);
  setUserRoles(member.id,['member']);
  saveFeatureLimits('user_id',member.id,{tasks:'none'});
  expect((await invocation({endpoint_id:'GET /api/tasks'})).statusCode).toBe(404);
});

it('discovers and updates an existing project task through the published MCP workflow', async () => {
  getDb().prepare("INSERT INTO projects (id, name, path, owner_id) VALUES ('another-project', 'Another project', ?, ?)").run(join(fixture.dir, 'another-project'), member.id);
  getDb().prepare("INSERT INTO tasks (id, project_id, title, status) VALUES ('another-task', 'another-project', 'Other work', 'completed')").run();
  const client = new Client({ name: 'project-task-fixture', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/api/agent-docs/mcp'),
      { requestInit: { headers: { authorization: 'Bearer ' + memberToken } } }));
    const call = (args: object) => client.callTool({ name: 'platform_api', arguments: { ...args } });
    const endpoint_id = 'GET /api/tasks';
    for (const [operation, id] of [['list', endpoint_id], ['create', 'POST /api/tasks'], ['update', 'PATCH /api/tasks/:id']]) {
      expect((await call({action:'discover',resource:'project_task',operation})).structuredContent)
        .toMatchObject({endpoints:[{endpoint_id:id, resource:'project_task', operations:[operation], invoke:true}],next_offset:null});
    }
    expect((await call({ action: 'search', query_text: '查询项目任务状态', limit: 1 })).structuredContent)
      .toMatchObject({ endpoints: [{ endpoint_id, invoke: true }] });
    expect((await call({ action: 'describe', endpoint_id })).structuredContent)
      .toMatchObject({ endpoint: { request: { project_id: { required: false }, status: { required: false } } } });

    const created = (await invocation({ endpoint_id: 'POST /api/tasks', request_id: 'create-project-task',
      body: { project_id: 'fixture', title: 'Check the build', priority: 2 } })).json();
    expect(created).toMatchObject({ result: { status: 'responded', data: {
      ok: true, task: { project_id: 'fixture', status: 'queued', priority: 2 },
    } } });
    const id = created.result.data.task.id;
    expect((await invocation({ endpoint_id: 'PATCH /api/tasks/:id', request_id: 'complete-project-task',
      path_params: { id }, body: { status: 'completed' } })).json()).toMatchObject({ result: {
      status: 'responded', data: { ok: true },
    } });
    expect((await call({ action: 'call', endpoint_id, query: { project_id: 'fixture', status: 'completed' } })).structuredContent)
      .toMatchObject({ data: { tasks: [{ id, status: 'completed' }] } });
    expect((await call({ action: 'call', endpoint_id, query: { project_id: 'fixture', status: 'queued' } })).structuredContent)
      .toMatchObject({ data: { tasks: [] } });
    const fallback = JSON.parse(await python(['call-api'], { endpoint_id, query: { project_id: 'fixture', status: 'completed' } }));
    expect(fallback).toMatchObject({ data: { tasks: [{ id, status: 'completed' }] } });
  } finally {
    await client.close();
  }
});

it('discovers the monitoring overview for authorized users only',async()=>{
  const endpoint_id='GET /api/admin/monitor';
  const payload={endpoint_id,query:{details:'none'},select:['users.active_sessions']};
  expect([403,404]).toContain((await invocation(payload)).statusCode);
  setUserRoles(member.id,['admin']);
  const headers={authorization:'Bearer '+memberToken};
  const search=await app.inject({url:'/api/agent-docs/apis',query:{q:'用户与会话监控',method:'GET'},headers});
  expect(search.json().endpoints[0]?.endpoint_id).toBe(endpoint_id);
  const result=await invocation(payload);
  expect(result.statusCode).toBe(200);
  expect(result.json().data.users).toContainEqual({active_sessions:1});
});

it('finds Agent programs and limits program changes to the settings page', async () => {
  const headers = { authorization: 'Bearer ' + memberToken };
  const endpoint_id = 'GET /api/settings/agent-programs';
  const list = await app.inject({ url: '/api/agent-docs/apis', headers, query: { q: '检查 Agent 安装状态', method: 'GET' } });
  expect(list.json().endpoints[0]).toMatchObject({ endpoint_id, resource: 'agent_program', invoke: true });
  const progress = await app.inject({ url: '/api/agent-docs/apis', headers, query: { q: '查看 Agent 程序更新进度', method: 'GET' } });
  expect(progress.json().endpoints[0]).toMatchObject({ resource: 'agent_program', operations: ['progress'], invoke: true });
  expect((await invocation({ endpoint_id: `${endpoint_id}/progress` })).json().data).toEqual({ jobs: [] });
  setUserRoles(member.id, ['admin']);
  for (const [action, q] of [['install', '一键安装 Agent 程序'], ['update', '更新 Agent 程序'], ['uninstall', '卸载无人使用的 Agent 程序']]) {
    const result = await app.inject({ url: '/api/agent-docs/apis', headers, query: { q, method: 'POST' } });
    expect(result.json().endpoints[0]).toMatchObject({ transport: 'user', resource: 'agent_program', operations: [action] });
    const body = action === 'install' ? {} : { scope: 'managed' };
    const denied = await invocation({ endpoint_id: `POST /api/settings/agent-programs/:agentId/${action}`, path_params: { agentId: 'pi' }, body });
    expect(denied.statusCode).toBe(422);
  }
  probeDispatch = true;
  try {
    const result = await invocation({ endpoint_id });
    expect(result.json().data).toMatchObject({ route: endpoint_id, actor: member.id });
  } finally {
    probeDispatch = false;
  }
});

it('discovers public settings, ignores retired keys and rejects unauthorized updates', async () => {
  const admin = createUser({username:'settings-admin', password:'fixture-test', role:'admin'});
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('settings-tab','fixture','Settings','running','session','claude',?)").run(admin.id);
  const headers = {authorization:'Bearer '+agentDocsLaunch(getSession('settings-tab')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION};
  const endpoint_id = 'PUT /api/settings';
  const search = await app.inject({url:'/api/agent-docs/apis?'+new URLSearchParams({q:'修改平台设置',method:'PUT',limit:'1'}),headers});
  expect(search.json().endpoints[0]?.endpoint_id).toBe(endpoint_id);
  for (const method of ['GET', 'PUT']) {
    const query = new URLSearchParams({q:'设置界面字体', method, limit:'1'});
    const found = await app.inject({url:'/api/agent-docs/apis?' + query, headers});
    expect(found.json().endpoints[0]).toMatchObject({
      endpoint_id: method + ' /api/settings',
      description: expect.stringMatching(/app_font_family.*app_font_size.*legacy.*browser/i),
    });
  }
  const command = await app.inject({url:'/api/agent-docs/apis',headers,query:{q:'编辑普通会话启动命令',method:'PUT'}});
  expect(command.json().endpoints[0].endpoint_id).toBe(endpoint_id);
  const detail = await app.inject({url:'/api/agent-docs/apis',headers,query:{endpoint_id}});
  expect(detail.json().endpoint.description).toContain('browser administrators');
  const denied = await app.inject({method:'POST',url:'/api/agent-docs/invoke',headers,payload:{
    endpoint_id,request_id:'executable-write',body:{settings:{session_pi_command:''}},
  }});
  expect(denied.json().result.status_code).toBe(403);
  const payload = {endpoint_id, request_id:'settings-write', body:{settings:{app_font_size:'18', deepseek_harness_url:'https://old.example/'}}};
  const result = await app.inject({method:'POST',url:'/api/agent-docs/invoke',headers,payload});
  expect(result.json().result.data.settings).toMatchObject({app_font_size:'18'});
  expect(result.json().result.data.settings).not.toHaveProperty('deepseek_harness_url');
  expect((await invocation({...payload,request_id:'settings-denied'})).json().result.status_code).toBe(403);
});

it('discovers the upstream settings and restricts writes to settings managers',async()=>{
  const admin=createUser({username:'upstream-admin',password:'fixture-test',role:'admin'});
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('up-tab','fixture','Settings','running','session','claude',?)").run(admin.id);
  const headers={authorization:'Bearer '+agentDocsLaunch(getSession('up-tab')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION};
  const endpoint_id='PUT /api/agent-management/upstreams';
  const search=await app.inject({url:'/api/agent-docs/apis?'+new URLSearchParams({q:'上游 Provider',method:'PUT',limit:'1'}),headers});
  expect(search.json().endpoints[0]?.endpoint_id).toBe(endpoint_id);
  const protocols=await app.inject({url:'/api/agent-docs/apis?'+new URLSearchParams({q:'同一 Key 多协议',method:'PUT',limit:'1'}),headers});
  expect(protocols.json().endpoints[0]?.endpoint_id).toBe(endpoint_id);
  const detail=await app.inject({url:'/api/agent-docs/apis?resource=upstream&operation=update',headers});
  expect(detail.body).toContain('/anthropic/v1/messages');
  const payload={endpoint_id,request_id:'up-add',body:{action:'save_upstream',name:'Test',baseUrl:'https://test.invalid/v1'}};
  const result=await app.inject({method:'POST',url:'/api/agent-docs/invoke',headers,payload});
  expect(result.json().result.data.upstreams[0].name).toBe('Test');
  const limits = await app.inject({url:'/api/agent-docs/apis?'+new URLSearchParams({q:'重置跨引擎模型上下文窗口',method:'PUT',limit:'1'}),headers});
  expect(limits.json().endpoints[0]?.endpoint_id).toBe(endpoint_id);
  const override = JSON.stringify({fixture:{context_window:250000}});
  const key = {endpoint_id,request_id:'up-window',body:{action:'save_key',name:'limited',apiKey:'fixture-only',
    upstreamId:result.json().result.data.upstreams[0].id,fields:{protocol:'responses',models:['fixture'],modelContextOverrides:override}}};
  const saved = await app.inject({method:'POST',url:'/api/agent-docs/invoke',headers,payload:key});
  expect(saved.json().result.data.upstreams[0].keys[0].fields).toContainEqual(expect.objectContaining({key:'modelContextOverrides',value:override}));
  const detectId='POST /api/agent-management/upstreams/detect';
  const found=await app.inject({url:'/api/agent-docs/apis?resource=upstream&operation=detect',headers});
  expect(found.json().endpoints.find((item:{endpoint_id:string})=>item.endpoint_id===detectId)).toBeDefined();
  expect(found.body).toContain('chat_completions');
  expect(found.body).toContain('probeModel');
  const retry=await app.inject({url:'/api/agent-docs/apis?'+new URLSearchParams({q:'生成验证失败后指定模型重试',method:'POST',limit:'1'}),headers});
  expect(retry.json().endpoints[0]?.endpoint_id).toBe(detectId);
  const probe={endpoint_id:detectId,request_id:'up-probe',body:{upstreamId:key.body.upstreamId,providerId:saved.json().result.data.keyId,protocol:'chat_completions',probeModel:'fixture'}};
  const detect=vi.spyOn(apiKeyProbe,'detect').mockResolvedValue({protocol:'chat_completions',models:[{model:'fixture',name:'fixture'}]});
  try {
    expect((await invocation({...probe,request_id:'up-probe-denied'})).json().result.status_code).toBe(403);
    expect(detect).not.toHaveBeenCalled();
    const answer=await app.inject({method:'POST',url:'/api/agent-docs/invoke',headers,payload:probe});
    expect(answer.json().result.data.protocol).toBe('chat_completions');
    expect(detect.mock.calls[0][3]).toBe('fixture');
    expect(answer.body).not.toContain('fixture-only');
  } finally {detect.mockRestore();}
  const fetch=vi.spyOn(globalThis,'fetch').mockResolvedValueOnce(Response.json({data:[{id:'fixture'}]}))
    .mockResolvedValueOnce(Response.json({error:{message:'fixture-only'}},{status:403}));
  try {
    const failure=await app.inject({method:'POST',url:'/api/agent-docs/invoke',headers,payload:{...probe,request_id:'up-probe-failed'}});
    expect(failure.json().result).toMatchObject({status_code:400,code:'generation_failed',modelIds:['fixture']});
    expect(failure.body).not.toContain('fixture-only');
  } finally {fetch.mockRestore();}
  expect(saved.body).not.toContain('fixture-only');
  expect((await invocation({...key,request_id:'up-window-denied'})).json().result.status_code).toBe(403);
  expect((await invocation({...payload,request_id:'up-denied'})).json().result.status_code).toBe(403);
});

it('discovers and updates a Provider multiplier with settings write only', async () => {
  const admin = createUser({ username: 'billing-admin', password: 'fixture-password', role: 'admin' });
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('rate-tab','fixture','Rate','running','session','claude',?)").run(admin.id);
  const launch = agentDocsLaunch(getSession('rate-tab')!)!;
  const headers = { authorization: 'Bearer ' + launch.environment.AGENT_MANAGER_COLLABORATION_SESSION };
  const endpoint_id = 'PUT /api/agent-management/upstreams';
  const q = '设置 Provider 计费倍率';
  const search = await app.inject({ url: '/api/agent-docs/apis?' + new URLSearchParams({q,method:'PUT',limit:'1'}), headers });
  expect(search.json().endpoints[0]?.endpoint_id).toBe(endpoint_id);
  const body={action:'save_key',name:'rate',baseUrl:'https://xindu.xyz/v1',fields:{protocol:'responses',models:['deepseek-v4.1-flash','unknown']}};
  const invoke=(payload:object)=>app.inject({method:'POST',url:'/api/agent-docs/invoke',headers,payload});
  const created=await invoke({endpoint_id,body:{...body,apiKey:'fixture'},request_id:'rate-add'});
  const id=created.json().result.data.keyId;
  const payload={endpoint_id,body:{...body,id,fields:{...body.fields,providerRateMultiplier:'0.09'}},request_id:'rate-change'};
  const saved=await invoke(payload);
  const rate=expect.objectContaining({key:'providerRateMultiplier',value:'0.09'});
  expect(saved.json().result.data.upstreams[0].keys[0].fields).toContainEqual(rate);
  const denied=await invocation({...payload,request_id:'rate-denied',body:{...payload.body,fields:{...body.fields,providerRateMultiplier:'2'}}});
  expect(denied.json()).toMatchObject({result:{status:'rejected',status_code:403}});
  const read=await invoke({endpoint_id:'GET /api/agent-management',query:{view:'upstreams'}});
  expect(read.json().data.upstreams[0].keys[0].fields).toContainEqual(rate);
  expect(read.json().data.agents[0]).not.toHaveProperty('state');
  const prices=await app.inject({url:'/api/agent-docs/apis?'+new URLSearchParams({q:'上游 Key 模型单价',method:'GET',limit:'1'}),headers});
  expect(prices.json().endpoints[0]?.endpoint_id).toBe('GET /api/agent-management');
  const expected=[{model:'deepseek-v4.1-flash',pricing:{provider_multiplier:0.09,bands:[{rates:{input:2,cached:0.04,output:8}}]}}];
  expect(read.json().data.upstreams[0].keys[0].modelPricing).toMatchObject(expected);
  expect(saved.json().result.data.upstreams[0].keys[0].modelPricing).toMatchObject(expected);
  saveFeatureLimits('user_id',member.id,{agent_config:'none'});
  // The catalog hides endpoints when the corresponding feature is disabled.
  const hidden=await invocation({endpoint_id:'GET /api/agent-management',query:{view:'upstreams'}});
  expect(hidden.statusCode).toBe(404);
  expect(hidden.body).not.toContain('modelPricing');
});

it('discovers and invokes Claude Provider reports with the caller’s permissions', async () => {
  const {createClaudeProvider}=await import('../src/services/agents/claude/providers.js');
  createClaudeProvider({id:'gateway',name:'Team',apiKey:'fixture',fields:{models:['test-model'],baseUrl:'https://example.invalid'}});
  const admin=createUser({username:'provider-admin',password:'fixture-password',role:'admin'});
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('report-tab','fixture','Usage','running','session','claude',?)").run(admin.id);
  const launch=agentDocsLaunch(getSession('report-tab')!)!;
  const headers={authorization:'Bearer '+launch.environment.AGENT_MANAGER_COLLABORATION_SESSION};
  for(const [q,action] of [['查询 Claude Provider 用量报表','insights'],['Claude 采集异常和估价覆盖率','insights'],['查询 Claude Provider 钱包余额','balance']]) {
    const endpoint_id=`GET /api/claude/environments/:id/${action}`;
    const payload={endpoint_id,path_params:{id:'claude-provider:gateway'},query:action==='insights'?{dimension:'day',page:'0'}:{refresh:'1'}};
    const search=await app.inject({url:'/api/agent-docs/apis?'+new URLSearchParams({q,limit:'1'}),headers});
    expect(search.json().endpoints[0].endpoint_id).toBe(endpoint_id);
    const response=await app.inject({method:'POST',url:'/api/agent-docs/invoke',headers,payload});
    expect(response.statusCode,response.body).toBe(200);
    expect(response.json().data).toMatchObject(action==='balance'?{status:'unsupported'}:{usage:{groups:[],sources:{total:0}}});
    expect((await invocation(payload)).statusCode).toBe(403);
  }
});

it('discovers personal daily usage with a browser-only calling boundary', async () => {
  const endpoint = 'GET /api/auth/me/daily-usage';
  const headers = {authorization:'Bearer ' + memberToken};
  const search = await app.inject({url:'/api/agent-docs/apis?' + new URLSearchParams({q:'我的今日用量 按模型 项目 Engine',limit:'1'}),headers});
  expect(search.json()).toMatchObject({endpoints:[{endpoint_id:endpoint,access:'user',transport:'user'}]});
  const detail = await app.inject({url:'/api/agent-docs/apis?' + new URLSearchParams({endpoint_id:endpoint}),headers});
  expect(detail.json().endpoint).toMatchObject({transport:'user',parameters:expect.stringContaining('include_engines')});
  expect(detail.json().endpoint.parameters).toContain('claude-provider:');
  expect(detail.json().endpoint.parameters).toContain('estimated_quota_percent');
  expect(detail.json().endpoint.parameters).toContain('daily account points');
  expect(detail.json().endpoint.parameters).toContain('verified native children');
  expect(detail.json().endpoint.parameters).toContain('Same-turn follow-ups');
  expect(detail.json().endpoint.parameters).toContain('quota_by_engine');
  expect(detail.json().endpoint.parameters).toContain('reconciliation.projects');
  expect(detail.json().endpoint.parameters).toContain('view=personal');
  expect(detail.json().endpoint.parameters).toContain('external_usage');
  const external=await app.inject({url:'/api/agent-docs/apis?'+new URLSearchParams({q:'我的今日用量 平台外用量',limit:'1'}),headers});
  expect(external.json().endpoints[0].endpoint_id).toBe(endpoint);
  expect(detail.json().endpoint.parameters).toContain('Project ownership never overrides the sender');
  expect(detail.json().endpoint.parameters).toContain('virtual:superAgent');
  expect(detail.json().endpoint.parameters).toContain('channels');
  expect(detail.json().endpoint.parameters).toContain('agents');
  const names=await app.inject({url:'/api/agent-docs/apis?'+new URLSearchParams({q:'我的今日用量 superAgent 平台 agent 名称',limit:'1'}),headers});
  expect(names.json().endpoints[0].endpoint_id).toBe(endpoint);
  const channels=await app.inject({url:'/api/agent-docs/apis?'+new URLSearchParams({q:'我的今日用量 superAgent 项目各渠道用量',limit:'1'}),headers});
  expect(channels.json().endpoints[0].endpoint_id).toBe(endpoint);
  expect(detail.json().endpoint.parameters).toContain('group_by');
  expect((await invocation({endpoint_id:endpoint,query:{timezone:'UTC',group_by:'model'}})).statusCode).toBe(422);
  const browser = await app.inject({url:'/api/auth/me/daily-usage?timezone=UTC&group_by=model&include_engines=true',headers:{cookie:'agentmanager_session='+createSession(member.id)}});
  expect(browser.json()).toMatchObject({usage:{requests:0},estimated_credits:null,breakdown:{dimensions:['model','project','engine'],rows:[]},engines:[{
    environment_id:'native',usage:{requests:0},estimated_api_costs:[],estimated_quota_percent:null,
  }]});
});

it('locates bulk deletion of ended project records and directs the agent to the browser', async () => {
  const endpoint = 'POST /api/sessions/records/ended';
  const headers = { authorization: 'Bearer ' + memberToken };
  const search = await app.inject({
    url: '/api/agent-docs/apis?' + new URLSearchParams({ q: '项目会话记录 批量删除',method:'POST', limit: '1' }), headers,
  });
  expect(search.json()).toMatchObject({ endpoints: [{ endpoint_id: endpoint, access: 'user', transport: 'user' }] });
  const detail = await app.inject({ url: '/api/agent-docs/apis?' + new URLSearchParams({ endpoint_id: endpoint }), headers });
  expect(detail.json().endpoint).toMatchObject({ transport: 'user', parameters: expect.stringContaining('1,000') });
  expect(detail.json().endpoint.parameters).toContain('platform_only_ids');
  expect(detail.json().endpoint).not.toHaveProperty('invoke');
  expect((await invocation({ endpoint_id: endpoint, request_id: 'batch-delete-ended',
    body: { project_id: 'fixture', session_ids: ['tab'] },
  })).statusCode).toBe(422);
});

it('discovers permanent agent closure and requires a browser session for that mode', async () => {
  const deletion = 'DELETE /api/sessions/:id/record';
  const stop = 'POST /api/sessions/:id/conversation/stop';
  const search = async (query: string,method:string) => JSON.parse(await python(['search-api', query, '--method',method,'--limit', '1'], {}));
  expect(await search('清理已移除 Provider 的会话记录','DELETE')).toMatchObject({endpoints:[{endpoint_id:deletion}]});
  expect(await search('一键关闭并永久删除 agent','DELETE')).toMatchObject({endpoints:[{endpoint_id:deletion}]});
  expect(await search('停止当前执行后压缩','POST')).toMatchObject({endpoints:[{endpoint_id:stop}]});
  const describe = async (endpoint: string) => JSON.parse(await python(['describe-api', endpoint], {}));
  expect(await describe(deletion)).toMatchObject({endpoint:{request:{close_tab:{description:expect.stringContaining('browser login')}}}});
  expect(await describe(stop)).toMatchObject({endpoint:{request:{wait_for_idle:{type:'boolean'}}}});

  const url = '/api/sessions/tab/record?close_tab=true';
  const unauthorized = await invocation({
    endpoint_id:deletion, request_id:'browser-only-close', path_params:{id:'tab'}, query:{close_tab:'true'},
  });
  expect(unauthorized.json()).toMatchObject({result:{status:'rejected',status_code:403}});
  expect(getSession('tab')).not.toBeNull();
  const browser = {cookie:'agentmanager_session=' + createSession(member.id)};
  expect((await app.inject({method:'DELETE',url,headers:browser})).statusCode).toBe(202);
  await vi.waitFor(() => expect(getSession('tab')).toBeNull());
});

it('allows project members to read tasks and requires project write access to change them', async () => {
  const cookie = 'agentmanager_session=' + createSession(other.id);
  const headers = { cookie };
  getDb().prepare("INSERT INTO tasks (id, project_id, title) VALUES ('visible-task', 'fixture', 'Check'), ('detached-task', NULL, 'Old task')").run();
  setProjectToolAccess({ projectId: 'fixture', userId: other.id, accessLevel: 'read',
    canSession: false, canTerminal: false, grantedBy: member.id });
  expect((await app.inject({ url: '/api/tasks?project_id=fixture', headers })).json())
    .toMatchObject({ tasks: [{ id: 'visible-task', status: 'queued' }] });
  expect((await app.inject({ url: '/api/tasks?status=queued&status=running', headers })).statusCode).toBe(400);
  const create = (payload: object) => app.inject({ method: 'POST', url: '/api/tasks', headers, payload });
  const patch = (id: string, status?: string) => app.inject({
    method: 'PATCH', url: '/api/tasks/' + id, headers, payload: status === undefined ? {} : { status },
  });
  expect((await create({ project_id: 'fixture', title: 'Unauthorized write' })).statusCode).toBe(403);
  expect((await patch('visible-task', 'completed')).statusCode).toBe(403);
  expect((await patch('detached-task', 'completed')).statusCode).toBe(404);

  setProjectToolAccess({ projectId: 'fixture', userId: other.id, accessLevel: 'write',
    canSession: false, canTerminal: false, grantedBy: member.id });
  expect((await create({ title: 'Task with no project' })).statusCode).toBe(400);
  expect((await create({ project_id: 'fixture', title: '   ' })).statusCode).toBe(400);
  expect((await patch('visible-task')).statusCode).toBe(400);
  expect((await patch('visible-task', 'unknown-status')).statusCode).toBe(400);
  expect((await patch('visible-task', 'running')).statusCode).toBe(200);
  expect((await patch('visible-task', 'running')).statusCode).toBe(200);
  expect((await app.inject({ url: '/api/tasks?status=running', headers })).json())
    .toMatchObject({ tasks: [{ id: 'visible-task', status: 'running' }] });
  setProjectToolAccess({ projectId: 'fixture', userId: other.id, accessLevel: null,
    canSession: false, canTerminal: false, grantedBy: member.id });
  expect((await app.inject({ url: '/api/tasks?project_id=fixture', headers })).json()).toEqual({ tasks: [] });
  expect((await patch('visible-task', 'completed')).statusCode).toBe(404);
});

function python(args: string[], value: object, token = memberToken) {
  const client = fileURLToPath(new URL('../src/data/agent-skills/agent-docs/scripts/platform_api.py', import.meta.url));
  return new Promise<string>((resolve, reject) => {
    const proc = execFile('python3', [client, ...args], {
      env: { ...process.env, AGENT_MANAGER_COLLABORATION_URL: base + '/api/agent-docs', AGENT_MANAGER_COLLABORATION_SESSION: token },
      timeout: 10000,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    proc.stdin!.end(JSON.stringify(value));
  });
}

it('uses the dashboard user and permissions for previously browser-only reads and writes', async () => {
  const otherCookie = 'agentmanager_session=' + createSession(other.id);
  const before = await app.inject({ method: 'PUT', url: '/api/user-state/app', headers: { cookie: otherCookie }, payload: { value: 'other' } });
  expect(before.statusCode).toBe(200);
  const { count } = getDb().prepare('SELECT count(*) AS count FROM auth_sessions').get() as { count: number };
  const call = await invocation({ endpoint_id: 'PUT /api/user-state/:key', path_params: { key: 'app' },
    request_id: 'set-own-layout', body: { value: 'owner' } });
  expect(call.json()).toMatchObject({ result: { status: 'responded', data: { ok: true } } });
  expect((await invocation({ endpoint_id: 'GET /api/user-state' })).json()).toMatchObject({ data: { state: { app: 'owner' } } });
  expect(getDb().prepare('SELECT count(*) AS count FROM auth_sessions').get()).toEqual({ count });
  expect((await app.inject({ url: '/api/user-state', headers: { cookie: otherCookie } })).json()).toMatchObject({ state: { app: 'other' } });
  expect((await invocation({ endpoint_id: 'POST /api/users', request_id: 'not-admin',
    body: { username: 'unauthorized', password: 'fixture-password' } })).json()).toMatchObject({ result: { status: 'rejected', status_code: 403 } });
  expect((await invocation({ endpoint_id: 'POST /api/events', request_id: 'internal', body: {} })).statusCode).toBe(422);

  const client = new Client({ name: 'platform-fixture', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/api/agent-docs/mcp'),
      { requestInit: { headers: { authorization: 'Bearer ' + memberToken } } }));
    const search = await client.callTool({ name: 'platform_api', arguments: {
      action: 'search', query_text: '读取自己的网页工作区布局状态', limit: 1,
    } });
    expect(search.structuredContent).toMatchObject({ endpoints: [{ endpoint_id: 'GET /api/user-state', invoke: true }] });
    const read = await client.callTool({ name: 'platform_api', arguments: { action: 'call', endpoint_id: 'GET /api/user-state' } });
    expect(read.structuredContent).toMatchObject({ data: { state: { app: 'owner' } } });
  } finally {
    await client.close();
  }
});

it('finds and invokes the lightweight session list using the source agent identity', async () => {
  getDb().prepare("INSERT INTO sessions(id,task,status,created_by_user_id) VALUES('other-tab','private','completed',?)").run(other.id);
  const native = 'recorded-native';
  getDb().prepare("UPDATE sessions SET native_session_id=? WHERE id='tab'").run(native);
  getDb().prepare(`INSERT INTO session_statistics_sources
    VALUES(?,'claude',?,'native',0,'fixture',0,0,'','','',0,1,1,'{}','{}',?)`)
    .run(factId('claude', 'native', native), native, JSON.stringify({
      status:'complete',reasons:[],totals:{tokens:{total_tokens:900},requests:2,tool_calls:3,tool_rounds:1,cost:null},
    }));
  const client = new Client({ name: 'session-list-fixture', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/api/agent-docs/mcp'),
      { requestInit: { headers: { authorization: 'Bearer ' + memberToken } } }));
    const invoke = (arguments_: object) => client.callTool({ name: 'platform_api', arguments: { ...arguments_ } });
    const endpoint_id = 'GET /api/sessions';
    expect((await invoke({ action: 'search', query_text: '各标签页 Token 用量', limit: 3 })).structuredContent)
      .toMatchObject({ endpoints: expect.arrayContaining([expect.objectContaining({ endpoint_id })]) });
    expect((await invoke({ action: 'describe', endpoint_id })).structuredContent)
      .toMatchObject({ endpoint: { request: { view: { default: 'full' }, session_id: { required: false } } } });
    const result = (await invoke({ action: 'call', endpoint_id, query: { view: 'summary' } })).structuredContent;
    expect(result).toMatchObject({ data: { view: 'summary', sessions: [{ id: 'tab' }] } });
    expect(result?.data).toMatchObject({ sessions: [expect.not.objectContaining({ recorded_usage: expect.anything() })] });
    const withUsage = (await invoke({ action: 'call', endpoint_id, query: { view:'summary', project_id:'fixture', include_usage:'1' } })).structuredContent;
    expect(withUsage).toMatchObject({ data: { sessions: [{ id:'tab',
      recorded_usage:{tokens:{total_tokens:900},requests:2,tool_calls:3,complete:true},
    }] } });
    const authorized = (await invoke({ action: 'call', endpoint_id, query: { session_id: 'tab' } })).structuredContent;
    expect(authorized).toMatchObject({ data: { sessions: [{ id: 'tab' }] } });
    const unauthorized = (await invoke({ action: 'call', endpoint_id, query: { view:'summary', session_id:'other-tab', include_usage:'1' } })).structuredContent;
    expect(unauthorized).toMatchObject({ data: { sessions: [] } });
  } finally {
    await client.close();
  }
});

it('uses the same authenticated batch API from the Agent Docs fallback client', async () => {
  const calls = [
    {tool:'projects',arguments:{action:'list'}},
    {tool:'platform_api',arguments:{action:'call',endpoint_id:'GET /api/sessions',query:{view:'summary'}}},
    {tool:'agents',arguments:{action:'read',tab_id:'inaccessible'}},
    {tool:'platform_api',arguments:{action:'batch',calls:[]}},
  ];
  const output = JSON.parse(await python(['call-batch'], {calls}));
  expect(output.results).toMatchObject([
    {index:0,status:'returned',result:{projects:[{id:'fixture'}]}},
    {index:1,status:'returned',result:{data:{view:'summary',sessions:[{id:'tab'}]}}},
    {index:2,status:'rejected',result:{status_code:404}},
    {index:3,status:'rejected',error:'批量调用不能嵌套'},
  ]);
});

it('discovers artifact link checks and distinguishes a missing file from a denied path', async () => {
  const endpoint_id='GET /api/files/stat';
  const catalog=await app.inject({url:'/api/agent-docs/apis',query:{q:'产物链接',limit:'5'},headers:{authorization:'Bearer '+memberToken}});
  expect(catalog.json().endpoints.map((item:any)=>item.endpoint_id)).toContain(endpoint_id);
  const versions=await app.inject({url:'/api/agent-docs/apis',query:{q:'文件版本',limit:'5'},headers:{authorization:'Bearer '+memberToken}});
  expect(versions.json().endpoints.map((item:any)=>item.endpoint_id)).toContain(endpoint_id);
  const check=(path:string)=>invocation({endpoint_id,query:{path,project_id:'fixture'}});
  const file=join(fixture.dir,'project','artifacts','report.pdf');
  expect((await check(file)).statusCode).toBe(404);
  expect((await check(join(fixture.dir,'other','report.pdf'))).statusCode).toBe(403);
  await mkdir(join(fixture.dir,'project','artifacts'));
  await writeFile(file,'fixture');
  expect((await check(file)).json()).toMatchObject({data:{path:file,type:'file',version:expect.any(String)}});
});

it('discovers and reads a large project log by line under the current agent identity', async () => {
  const path = join(fixture.dir, 'project', 'server.log');
  const logLines = Array.from({ length: 1100 }, (_, i) => `entry ${i + 1}`);
  await writeFile(path, [...logLines, 'x'.repeat(5 * 1024 * 1024)].join('\n'));
  const client = new Client({ name: 'log-preview-fixture', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/api/agent-docs/mcp'),
      { requestInit: { headers: { authorization: 'Bearer ' + memberToken } } }));
    const call = (args: object) => client.callTool({ name: 'platform_api', arguments: { ...args } });
    const endpoint_id = 'GET /api/files/read';
    expect((await call({ action: 'search', query_text: '按行号预览大日志', limit: 1 })).structuredContent)
      .toMatchObject({ endpoints: [{ endpoint_id, invoke: true }] });
    expect((await call({ action: 'describe', endpoint_id })).structuredContent)
      .toMatchObject({ endpoint: { parameters: expect.stringContaining('lineWindow') } });
    const query = { path, project_id: 'fixture', line: '10' };
    expect((await call({ action: 'call', endpoint_id, query })).structuredContent).toMatchObject({
      data: { content: logLines.slice(0, 1010).join('\n'), lineWindow: { firstLine: 1, lastLine: 1010, targetLine: 10 } },
    });
    const denied = await invocation({ endpoint_id, query: { ...query, path: join(fixture.dir, 'not-allowed.log') } });
    expect(denied.statusCode).toBe(403);
  } finally {
    await client.close();
  }
});

it('discovers reviewed sharing and denies personal knowledge in the recipient runtime',async()=>{
  setProjectToolAccess({projectId:'fixture',userId:other.id,canSession:true,canTerminal:false,sessionClients:['claude'],grantedBy:member.id});
  getDb().prepare("UPDATE sessions SET private_knowledge_state='used' WHERE id='tab'").run();
  const endpoint_id='PUT /api/sessions/:id/access/:userId';
  const path_params={id:'tab',userId:other.id};
  const catalog=await app.inject({url:'/api/agent-docs/apis',query:{q:'分享有个人记忆的 agent',method:'PUT',limit:'5'},headers:{authorization:'Bearer '+memberToken}});
  expect(catalog.json().endpoints.map((item:any)=>item.endpoint_id)).toContain(endpoint_id);
  const shared=await invocation({endpoint_id,path_params,request_id:'review-share',body:{level:'write',shared_history:'Approved'}});
  expect(shared.statusCode,shared.body).toBe(200);
  const grant=getDb().prepare('SELECT session_id FROM session_user_access WHERE source_session_id=? AND user_id=?').get('tab',other.id) as {session_id:string};
  getDb().prepare("UPDATE sessions SET status='running' WHERE id=?").run(grant.session_id);
  const headers={authorization:'Bearer '+agentDocsLaunch(getSession(grant.session_id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION};
  expect((await app.inject({url:'/api/agent-docs/tabs/tab',headers})).statusCode).toBe(404);
  for (const kind of ['memory','skill']) {
    const payload={operation:'write',kind,item_id:'fixture-note',base_revision:0,request_id:'share-'+kind,title:'Test',description:'Test',reason:'Test isolation',content:'Fixture'};
    const denied=await app.inject({method:'POST',url:'/api/agent-docs/knowledge/private-platform/revisions',headers,payload});
    expect(denied.statusCode,denied.body).toBe(403);
  }
  const downgrade=await invocation({endpoint_id,path_params,request_id:'review-downgrade',body:{level:'read'}});
  expect(downgrade.statusCode,downgrade.body).toBe(200);
  expect((await app.inject({url:'/api/agent-docs/tabs',headers})).statusCode).toBe(401);
});

it('lists a directly shared tab for the current tab user and removes it on revoke', async () => {
  setProjectToolAccess({projectId:'fixture',userId:other.id,canSession:true,canTerminal:false,
    sessionClients:['claude'],grantedBy:member.id});
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,claude_session_id) VALUES('shared-tab','fixture','Shared','running','session','claude',?,'11111111-1111-4111-8111-111111111111')").run(other.id);
  const ownerCookie='agentmanager_session='+createSession(other.id);
  expect((await app.inject({method:'PUT',url:`/api/sessions/shared-tab/access/${member.id}`,
    headers:{cookie:ownerCookie},payload:{level:'read'}})).statusCode).toBe(200);
  const headers={authorization:'Bearer '+memberToken};
  const list=await app.inject({url:'/api/agent-docs/tabs',headers});
  expect(list.statusCode).toBe(200);
  expect(list.json().tabs).toEqual(expect.arrayContaining([expect.objectContaining({tab_id:'shared-tab',can_receive:false,can_delete:false})]));
  const catalog=await app.inject({url:'/api/agent-docs/apis?q='+encodeURIComponent('agent 授权')+'&method=PUT&limit=10',headers});
  expect(catalog.statusCode).toBe(200);
  expect(catalog.json().endpoints).toEqual(expect.arrayContaining([expect.objectContaining({endpoint_id:'PUT /api/sessions/:id/access/:userId'})]));
  const taskSearch=await app.inject({url:'/api/agent-docs/apis?q='+encodeURIComponent('agent 授权 只读 可编辑 删除')+'&method=PUT&limit=3',headers});
  expect(taskSearch.statusCode).toBe(200);
  expect(taskSearch.json().endpoints).toEqual(expect.arrayContaining([expect.objectContaining({endpoint_id:'PUT /api/sessions/:id/access/:userId'})]));
  const directRead=await app.inject({url:'/api/sessions/shared-tab/conversation',headers:{cookie:'agentmanager_session='+createSession(member.id)}});
  expect(directRead.statusCode,directRead.body).toBe(200);
  const readShared=await app.inject({url:'/api/agent-docs/tabs/shared-tab',headers});
  expect(readShared.statusCode,readShared.body).toBe(200);
  expect((await app.inject({method:'DELETE',url:`/api/sessions/shared-tab/access/${member.id}`,headers:{cookie:ownerCookie}})).statusCode).toBe(200);
  expect((await app.inject({url:'/api/agent-docs/tabs/shared-tab',headers})).statusCode).toBe(404);
});

it('prepares a bounded brief in one Agent call without changing the session', async () => {
  const native = '021ff001-1234-7123-8123-123456789123';
  const messages = [
    { id: 'a'.repeat(32), role: 'user', text: '上轮需求', timestamp: null },
    { id: 'b'.repeat(32), role: 'assistant', text: '上轮结论', phase: 'final', timestamp: null },
  ] as const;
  const read = vi.spyOn(conversationReader, 'readConversation').mockImplementation(async (_session, query) => ({
    messages: [query?.before ? messages[0] : messages[1]],
    has_more: !query?.before, available: true, generation: 'fixture', reset: false,
  }) as Awaited<ReturnType<typeof conversationReader.readConversation>>);
  getDb().prepare("UPDATE sessions SET claude_session_id=? WHERE id='tab'").run(native);
  const args = { endpoint_id: 'GET /api/sessions/:id/conversation/brief', path_params: { id: 'tab' },
    query: { expected_native_id: native, draft_bytes: '12' } };
  try {
    const response = await invocation(args);
    expect(response.statusCode).toBe(200);
    expect(response.json().data.prefix).toContain('上轮结论');
    expect(response.json().data.prefix).toContain('上轮需求');
    expect(read).toHaveBeenCalledTimes(2);
    expect(getSession('tab')).toMatchObject({ claude_session_id: native, status: 'running' });
    expect((await invocation({ ...args, query: { ...args.query, expected_native_id: 'stale' } })).statusCode).toBe(409);
    expect((await invocation({ ...args, query: { ...args.query, draft_bytes: '-1' } })).statusCode).toBe(400);
    expect((await invocation({ ...args, path_params: { id: 'missing' } })).statusCode).toBe(404);
    const anotherUser = await app.inject({
      url: '/api/sessions/tab/conversation/brief?draft_bytes=12&expected_native_id=' + native,
      headers: { cookie: 'agentmanager_session=' + createSession(other.id) },
    });
    expect(anotherUser.statusCode).toBe(404);
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    read.mockRestore();
  }
});

it('finds and pages account usage for a date range through MCP when full history exceeds the response limit', async () => {
  const admin = createUser({ username: 'usage-admin', password: 'fixture-password', role: 'admin' });
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('usage-tab','fixture','Usage','running','session','claude',?)").run(admin.id);
  const launch = agentDocsLaunch(getSession('usage-tab')!)!;
  const checkpoint = '2026-11-30T15:00:00.000Z';
  const timezone = usageTimezone();
  const at = '2026-11-30T08:00:00.000Z';
  const day = usageDay(Date.parse(at), timezone);
  const hourParts = new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone, hour: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset',
  }).formatToParts(new Date(at));
  const hour = hourParts.find(part => part.type === 'hour')!.value;
  const offset = hourParts.find(part => part.type === 'timeZoneName')!.value.replace('GMT', '') || '+00:00';
  const earlier = '2026-11-01';
  const earlierAt = '2026-11-01T12:00:00.000Z';
  const tokens = { input_tokens: 120, cached_input_tokens: 20, output_tokens: 30, reasoning_output_tokens: 5, total_tokens: 150 };
  const row = (date: string, timestamp: string, cwd: string) => [date, timestamp, cwd, 'gpt-6.2-sol', null, tokens, 1];
  getDb().prepare("INSERT INTO codex_usage_status VALUES('native',?,NULL,0)").run(checkpoint);
  getDb().prepare("INSERT INTO codex_usage_snapshots VALUES('native',1)").run();
  getDb().prepare("INSERT INTO codex_usage_dedup_status(account,ready) VALUES('native',1)").run();
  getDb().prepare("INSERT INTO codex_usage_ledger(account,last_day,timezone) VALUES('native',?,?)").run(day, timezone);
  seedUsageLedger('native', {
    day, timezone, checkpoint, quota: [],
    observed: [[`${earlier}T12:00:00+00:00`, 2], [`${day}T${hour}:00:00${offset}`, 4]],
    history: Array.from({ length: 5100 }, (_, i) => row(earlier, earlierAt, `/fixture/old-project-${i}`)),
    current: [row(day, at, '/fixture/project-b'), row(day, at, '/fixture/project-a')],
  });

  const endpoint_id = 'GET /api/codex/environments/:id/insights';
  const query = { granularity: 'hour', from: day, to: day, limit: '1' };
  const args = { action: 'call', endpoint_id, path_params: { id: 'native' } };
  const client = new Client({ name: 'usage-fixture', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/api/agent-docs/mcp'),
      { requestInit: { headers: { authorization: 'Bearer ' + launch.environment.AGENT_MANAGER_COLLABORATION_SESSION } } }));
    const call = (arguments_: object) => client.callTool({ name: 'platform_api', arguments: { ...arguments_ } });
    expect((await call({...args,query:{view:'cycle'}})).structuredContent)
      .toMatchObject({data:{usage:{view:'cycle',cycle:null,rows:[]}}});
    const cold = await call({ ...args, query });
    expect(cold.structuredContent).toMatchObject({ data: { usage: { report_pending: true, rows: [] } } });
    const periods = { ...args, query: { ...query, view: 'periods' },
      select: ['usage.rows.date', 'usage.rows.tokens.total_tokens', 'usage.rows.actual_quota', 'usage.view', 'usage.version', 'usage.partial'] };
    expect((await call(periods)).structuredContent).toMatchObject({ data: { usage: {
      view: 'periods', version: null, partial: true, rows: [],
    } } });
    initModelPricing();
    await refreshUsageReports();
    expect((await call({ ...args, query: { granularity: 'hour' } })).structuredContent).toMatchObject({ truncated: true });
    const compact = await call({...args,query:{granularity:'hour'},select:['usage.total_rows','usage.partial']});
    expect(compact.structuredContent).toEqual({data:{usage:{total_rows:5102,partial:expect.any(Boolean),next_offset:5000}}});
    const url = '/api/codex/environments/native/insights?granularity=hour';
    const cookie = 'agentmanager_session=' + createSession(admin.id);
    const plain = await app.inject({ url, headers: { cookie, 'accept-encoding': 'gzip;q=0, *' } });
    const encoded = await app.inject({ url, headers: { cookie, 'accept-encoding': 'gzip, br' } });
    expect(plain.statusCode).toBe(200);
    expect(plain.headers['content-encoding']).toBeUndefined();
    expect(encoded.statusCode).toBe(200);
    expect(encoded.headers['vary']).toMatch(/accept-encoding/i);
    expect(encoded.headers['content-encoding']).toBe('gzip');
    expect(Number(encoded.headers['content-length'])).toBe(encoded.rawPayload.length);
    expect(encoded.rawPayload.length).toBeLessThan(plain.rawPayload.length / 4);
    expect(JSON.parse(gunzipSync(encoded.rawPayload).toString())).toEqual(plain.json());
    const unauthorized = await app.inject({ url, headers: { 'accept-encoding': 'gzip' } });
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.headers['content-encoding']).toBeUndefined();
    const calendar = await call(periods);
    expect(calendar.structuredContent).toMatchObject({ data: { usage: {
      view: 'periods', rows: [{ date: day, tokens: { total_tokens: 300 }, actual_quota: null }],
    } } });
    const rankings = {...args,query:{granularity:'day',view:'rankings',from:day,to:day},
      select:['usage.view','usage.rows.kind','usage.rows.tokens','usage.rows.quota','usage.rows.path']};
    expect((await call(rankings)).structuredContent).toMatchObject({data:{usage:{view:'rankings',
      rows:expect.arrayContaining([expect.objectContaining({kind:'project',path:'/fixture/project-a',quota:null})])}}});
    const embedded=await app.inject({url:url+'&view=periods&include_rankings=true',headers:{cookie}});
    const since=embedded.json().usage.version;
    const incremental=await call({...args,query:{granularity:'hour',view:'periods',include_rankings:true,since},
      select:['usage.base_version','usage.replace_dates','usage.rows','usage.full_rows']});
    expect(incremental.structuredContent).toMatchObject({data:{usage:{
      base_version:since,replace_dates:[],rows:[],full_rows:embedded.json().usage.total_rows,
    }}});
    const refresh=url+'&view=periods&since='+since;
    expect((await app.inject({url:refresh})).statusCode).toBe(401);
    for(const extra of ['&limit=1','&offset=0','&from='+day,'&version='+since,'invalid']){
      expect((await app.inject({url:refresh+extra,headers:{cookie}})).statusCode).toBe(400);
    }
    // 5,102 distinct directories exceed the embedded byte budget.
    expect(embedded.statusCode).toBe(200);
    expect(embedded.json().usage).not.toHaveProperty('rankings');
    const fallback=await app.inject({url:url+'&view=rankings',headers:{cookie}});
    expect(fallback.json().usage.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({kind:'project',path:'/fixture/project-a',tokens:150}),
    ]));
    expect(fallback.json().usage.rows.every((row:{kind:string})=>row.kind==='project')).toBe(true);
    const stamp=Date.parse(day+'T'+hour+':00:00'+offset);
    const brush=await call({...rankings,query:{granularity:'hour',view:'rankings',start_ms:String(stamp),end_ms:String(stamp)}});
    expect(brush.structuredContent).toMatchObject({data:{usage:{rows:expect.arrayContaining([
      expect.objectContaining({kind:'project',tokens:150}),
    ])}}});
    expect((await app.inject({url:url+'&view=rankings'})).statusCode).toBe(401);
    const member=createUser({username:'rank-member',password:'fixture-password',role:'member'});
    expect([403,404]).toContain((await app.inject({url:refresh,headers:{cookie:'agentmanager_session='+createSession(member.id)}})).statusCode);
    const deniedRanking=await app.inject({url:url+'&view=rankings',headers:{cookie:'agentmanager_session='+createSession(member.id)}});
    expect([403,404]).toContain(deniedRanking.statusCode);
    expect(deniedRanking.body).not.toContain('project-a');
    expect((await app.inject({url:url+'&view=rankings&start_ms=8&end_ms=2',headers:{cookie}})).statusCode).toBe(400);
    const first = await call({ ...args, query });
    expect(first.structuredContent).toMatchObject({ data: { usage: {
      rows: [expect.objectContaining({ date: day, cwd: '/fixture/project-a', models: [expect.objectContaining({ actual_quota: null })] })],
      quota_hours: [{ quota: 4 }],
      next_offset: 1,
    } } });
    const version=(first.structuredContent as any).data.usage.version;
    expect(version).toMatch(/^[a-f0-9]{24}$/);
    expect((await app.inject({url:url+'&version='+'0'.repeat(24),headers:{cookie}})).statusCode).toBe(409);
    const second = await call({ ...args, query: { ...query, version, offset: '1' } });
    expect(second.structuredContent).toMatchObject({ data: { usage: {
      rows: [expect.objectContaining({ date: day, cwd: '/fixture/project-b', models: [expect.objectContaining({ actual_quota: null })] })],
      quota_hours: [{ quota: 4 }],
      next_offset: null,
    } } });
    const daily = await call({ ...args, query: { from: day, to: day } });
    expect(daily.structuredContent).toMatchObject({ data: { usage: {
      rows: [expect.objectContaining({ cwd: '/fixture/project-a' }), expect.objectContaining({ cwd: '/fixture/project-b' })],
      quota_hours: [{ quota: 4 }],
    } } });
    // Run the same report from an isolated Python program without dispatching a model turn.
    const source = `import json, os, subprocess, sys
payload = {"endpoint_id": "${endpoint_id}", "path_params": {"id": "native"}, "query": ${JSON.stringify(query)}}
for denied in [{"endpoint_id":"POST /api/tasks","request_id":"blocked","body":{}},{"endpoint_id":"GET /api/settings"}]:
    attempt = subprocess.run([sys.executable, os.environ["AGENT_MANAGER_PLATFORM_API"], "call-api"],
                             input=json.dumps(denied), text=True, capture_output=True, timeout=5)
    assert attempt.returncode != 0 and "403" in attempt.stderr, attempt.stderr
total = 0
while True:
    raw = subprocess.check_output([sys.executable, os.environ["AGENT_MANAGER_PLATFORM_API"], "call-api"],
                                  input=json.dumps(payload), text=True, timeout=5)
    usage = json.loads(raw)["data"]["usage"]
    total += sum(row["tokens"]["total_tokens"] for row in usage["rows"])
    if usage["next_offset"] is None:
        break
    payload["query"]["version"] = usage["version"]
    payload["query"]["offset"] = str(usage["next_offset"])
quota = sum(sample["quota"] for sample in usage["quota_hours"])
print(f"Daily usage: {total} tokens, {quota}% quota")`;
    const created = await app.inject({method:'POST',url:'/api/scheduled-tasks',headers:{cookie},payload:{
      name:'Daily usage', project_id:'fixture', target_type:'existing', target_session_id:'usage-tab',
      enabled:false, program:{runtime:'python',platform_api:'read',timeout:15,source},
    }});
    expect(created.statusCode,created.body).toBe(200);
    const task = '/api/scheduled-tasks/' + created.json().task.id;
    const previous = config.port;
    try {
      config.port = Number(new URL(base).port);
      const run = await app.inject({method:'POST',url:task+'/run',headers:{cookie}});
      const history = await app.inject({url:task+'/runs?run_id='+run.json().run.id,headers:{cookie}});
      const report = history.json().runs[0];
      expect(report.status,report.stderr).toBe('success');
      expect(report.result.summary).toBe('Daily usage: 300 tokens, 4% quota');
      const logs = {resource:'scheduled_task',operation:'logs',
        path_params:{id:created.json().task.id,runId:run.json().run.id},query:{after:0}};
      expect((await invocation(logs)).statusCode).toBe(404);
      // A single print can emit the trailing newline in a separate pipe read.
      const output = (await call({action:'call',...logs})).structuredContent as {data:{entries:{stream:string;text:string}[]}};
      expect(output.data.entries.every(entry => entry.stream === 'stdout')).toBe(true);
      expect(output.data.entries.map(entry => entry.text).join('').trimEnd()).toBe(report.result.summary);
    } finally { config.port = previous; }

    // A newly published disk generation is only visible after a background rebuild.
    seedUsageLedger('native', { day, timezone, checkpoint, quota: [], observed: [],
      history: [], current: [row(day, at, '/fixture/next-project')] });
    const unchanged = await call({ ...args, query });
    expect(unchanged.structuredContent).toEqual(first.structuredContent);
    await refreshUsageReports();
    const updated = await call({ ...args, query });
    expect(updated.structuredContent).toMatchObject({ data: { usage: {
      rows: [expect.objectContaining({ cwd: '/fixture/next-project' })], next_offset: null,
    } } });
    for (const invalidQuery of [{ view: 'typo' }, { from: '2026-02-30' }, { from: day, to: earlier }, { limit: '101' }]) {
      const invalid = await call({ ...args, query: invalidQuery });
      expect(invalid.structuredContent).toMatchObject({ status_code: 400 });
    }
    const search = await call({ action: 'search', query_text: '按日期查 Codex 账号额度消耗项目', limit: 1 });
    expect(search.structuredContent).toMatchObject({ endpoints: [{ endpoint_id, invoke: true }] });
    const description = await call({ action: 'describe', endpoint_id });
    expect(description.structuredContent).toMatchObject({ endpoint: { request: { from: { required: false }, offset: { required: false } } } });
    expect((await invocation({ endpoint_id, path_params: { id: 'native' }, query })).statusCode).toBe(404);
  } finally {
    await client.close();
  }
}, 20000);

it('discovers agent share management and saves its one-time link using the private transport', async () => {
  const headers = { authorization: 'Bearer ' + memberToken };
  const endpoint_id = 'POST /api/sessions/:id/share-links';
  const catalog = await app.inject({ url:'/api/agent-docs/apis?q=' + encodeURIComponent('生成 agent 共享链接') + '&method=POST&limit=1', headers });
  expect(catalog.json().endpoints).toEqual([expect.objectContaining({ endpoint_id, transport:'secret' })]);
  const guide = await readFile(new URL('../src/data/agent-skills/agent-docs/references/access.md', import.meta.url), 'utf8');
  const generator = guide.match(/<<'PY' \| python3 scripts\/platform_api\.py call-transport .*\n([\s\S]*?)\nPY\b/);
  expect(generator, 'share link example should generate a fresh expiry').toBeTruthy();
  const start = Date.now();
  const input = JSON.parse(execFileSync('python3', ['-I', '-B', '-', 'tab'], {
    input: generator![1], encoding: 'utf8', timeout: 5000, cwd: fixture.dir, env: {PATH: process.env.PATH},
  }));
  expect(input).toMatchObject({endpoint_id, path_params:{id:'tab'}, body:{permission:'read'}});
  expect(input.body.expires_at).toBeGreaterThanOrEqual(start + 86_400_000);
  expect(input.body.expires_at).toBeLessThanOrEqual(Date.now() + 86_400_000);
  expect((await invocation({ ...input, request_id:'no-share-secret' })).statusCode).toBe(422);
  const output = join(fixture.dir, 'tab-share.json');
  const receipt = await python(['call-transport','--output',output], input);
  expect(receipt).not.toContain('asl_');
  expect((await stat(output)).mode & 0o777).toBe(0o600);
  const { link } = JSON.parse(await readFile(output, 'utf8'));
  expect(link.share_path).toMatch(/^\/share#asl_/);
  const guest = { authorization:'Bearer ' + link.share_path.split('#')[1] };
  expect((await app.inject({url:'/api/tab-share',headers:guest})).statusCode).toBe(200);
  const result = await invocation({ endpoint_id:'DELETE /api/sessions/:id/share-links/:linkId',
    path_params:{id:'tab',linkId:link.id},request_id:'revoke-tab-share' });
  expect(result.json()).toMatchObject({result:{status:'responded',data:{ok:true}}});
  expect((await app.inject({url:'/api/tab-share',headers:guest})).statusCode).toBe(404);
});

it('discovers and reads cached Codex consumption credits through MCP with the account permissions', async () => {
  const admin = createUser({username:'credit-admin',password:'fixture-password',role:'admin'});
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('credit-tab','fixture','Credits','running','session','claude',?)").run(admin.id);
  const adminToken = agentDocsLaunch(getSession('credit-tab')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
  const id = 'account:credit-fixture';
  const connection = {username:'credit_fixture',codexHome:fixture.dir};
  const usageCredits = {balance:'125.50',unlimited:false};
  getDb().prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES(?,'codex','Credit fixture','account',1,?,?)")
    .run(id,JSON.stringify(connection),JSON.stringify([member.id]));
  getDb().prepare('INSERT INTO codex_account_status(account,identity,data,checked_at) VALUES(?,?,?,?)')
    .run(id,JSON.stringify([connection.username,connection.codexHome]),
      JSON.stringify({account:{email:'credit@example.invalid',plan:'pro'},usageCredits,resets:null,windows:[]}),new Date().toISOString());
  const endpoint_id = 'GET /api/codex/environments/:id/reset-credits';
  const client = new Client({name:'credit-fixture',version:'1'});
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/api/agent-docs/mcp'),
      {requestInit:{headers:{authorization:'Bearer ' + adminToken}}}));
    const search = await client.callTool({name:'platform_api',arguments:{
      action:'search',query_text:'查询 Codex 消费 Credits 余额',limit:1,
    }});
    expect(search.structuredContent).toMatchObject({endpoints:[{endpoint_id,invoke:true}]});
    const describe = await client.callTool({name:'platform_api',arguments:{action:'describe',endpoint_id}});
    expect(describe.structuredContent).toMatchObject({endpoint:{response:{usageCredits:expect.stringContaining('defaults to "0"')}}});
    const query = {endpoint_id,path_params:{id}};
    const result = await client.callTool({name:'platform_api',arguments:{action:'call',...query}});
    expect(result.structuredContent).toMatchObject({data:{usageCredits}});
    const denied = await invocation(query);
    expect(denied.statusCode).toBe(403);
    expect(denied.body).not.toContain(usageCredits.balance);
  } finally {
    await client.close();
  }
});

it('streams attachments using the normal file scope and saves secret responses privately', async () => {
  const file = join(fixture.dir, 'source.txt');
  await writeFile(file, 'streamed attachment');
  const output = join(fixture.dir, 'receipt.json');
  await python(['call-transport', '--upload', file, '--output', output], {
    endpoint_id: 'POST /api/sessions/:id/paste-file', path_params: { id: 'tab' }, query: { filename: 'source.txt' },
  });
  const receipt = JSON.parse(await readFile(output, 'utf8'));
  expect(receipt).toMatchObject({ ok: true, path: expect.any(String) });
  const download = join(fixture.dir, 'download.txt');
  await python(['call-transport', '--output', download], {
    endpoint_id: 'GET /api/files/export', query: { path: receipt.path, project_id: 'fixture' },
  });
  expect(await readFile(download, 'utf8')).toBe('streamed attachment');
  expect((await stat(download)).mode & 0o777).toBe(0o600);
  const target = {
    endpoint_id: 'POST /api/auth/api-keys',
    body: { name: 'fixture key', expires_at: new Date(Date.now() + 3600000).toISOString(), grants: { agent_api: 'read' } },
  };
  expect((await invocation({ ...target, request_id: 'no-secret-receipt' })).statusCode).toBe(422);
  const keyOutput = join(fixture.dir, 'key.json');
  const result = await python(['call-transport', '--output', keyOutput], target);
  expect(result).not.toContain('amk_');
  expect(JSON.parse(await readFile(keyOutput, 'utf8')).key).toMatch(/^amk_/);
  expect((await stat(keyOutput)).mode & 0o777).toBe(0o600);

  const headers = { authorization: 'Bearer ' + memberToken, 'x-agent-docs-endpoint': 'GET /api/files/export' };
  expect((await app.inject({ url: '/api/files/export', headers: { ...headers, origin: 'https://invalid.example' } })).statusCode).toBe(403);
  expect((await app.inject({ url: '/api/files/export', headers, remoteAddress: '192.0.2.1' })).statusCode).toBe(403);
  expect((await app.inject({ url: '/api/user-state', headers })).statusCode).toBe(403);
  expect((await app.inject({ url: '/api/auth/api-keys', headers: { cookie: 'agentmanager_session=' + memberToken } })).statusCode).toBe(401);
});

it('streams an owned AI conversation through the normal SSE handler', async () => {
  const owned = receiveMessage({ userId: member.id, externalUserId: member.id, chatId: 'fixture-sse', messageId: 'one', content: 'Fixture' });
  getDb().prepare("UPDATE platform_ai_conversations SET session_id='tab' WHERE id=?").run(owned.conversation_id);
  const output = join(fixture.dir, 'events.txt');
  await python(['call-transport', '--output', output, '--lines', '2'], {
    endpoint_id: 'GET /api/platform-ai/conversations/:id/events', path_params: { id: owned.conversation_id },
  });
  expect(await readFile(output, 'utf8')).toBe('data: {"type":"refresh"}\n\n');
  const foreign = receiveMessage({ userId: other.id, externalUserId: other.id, chatId: 'foreign-sse', messageId: 'two', content: 'Foreign' });
  const denied = await app.inject({ url: '/api/platform-ai/conversations/' + foreign.conversation_id + '/events',
    headers: { authorization: 'Bearer ' + memberToken, 'x-agent-docs-endpoint': 'GET /api/platform-ai/conversations/:id/events' } });
  expect(denied.statusCode).toBe(404);
});

it('delivers socket events under the same user and closes when the source agent loses authority', async () => {
  const url = base.replace(/^http/, 'ws') + '/api/stream';
  const socket = new WebSocket(url, { headers: {
    authorization: 'Bearer ' + memberToken, 'x-agent-docs-endpoint': 'WS /api/stream',
  } });
  try {
    const connected = once(socket, 'message');
    await once(socket, 'open');
    expect(JSON.parse(String((await connected)[0]))).toMatchObject({type:'connected'});
    const message = once(socket, 'message');
    broadcastEphemeral({ type: 'codex.account-status.updated' });
    broadcastEphemeral({ type: 'codex.insights.updated' });
    broadcastEphemeral({ type: 'fixture.event', session_id: 'tab', project_id: 'fixture' });
    expect(JSON.parse(String((await message)[0]))).toMatchObject({ type: 'fixture.event' });

    const client = python(['call-socket'], { endpoint_id: 'WS /api/stream', until_type: 'fixture.socket-client', timeout_ms: 3500 });
    const timer = setInterval(() => broadcastEphemeral({ type: 'fixture.socket-client', session_id: 'tab', project_id: 'fixture' }), 50);
    try {
      expect((await client).split('\n').filter(Boolean).map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({ type: 'fixture.socket-client' }));
    } finally {
      clearInterval(timer);
    }
    getDb().prepare("UPDATE sessions SET status='completed' WHERE id='tab'").run();
    const closed = once(socket, 'close');
    expect(revalidateUserConnections()).toBe(1);
    expect((await closed)[0]).toBe(1008);
  } finally {
    socket.terminate();
  }
});

it.each(agentDescriptors().map(agent=>agent.id))('exposes live tool help and validates memory arguments for %s', async agent => {
  setProjectToolAccess({projectId:'fixture',userId:member.id,canSession:true,canTerminal:true,sessionClients:[agent],grantedBy:member.id});
  getDb().prepare("UPDATE sessions SET agent_id=?,cli_type=? WHERE id='tab'").run(agent,agent);
  const launch = agentDocsLaunch(getSession('tab')!)!;
  expect(launch.instructions).toContain('platform_api.describe_tool');
  memberToken = launch.environment.AGENT_MANAGER_COLLABORATION_SESSION;
  const client = new Client({name:'action-help',version:'1'});
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(base + '/api/agent-docs/mcp'),
      {requestInit:{headers:{authorization:'Bearer '+memberToken}}}));
    const tools = (await client.listTools()).tools;
    expect(tools.find(t=>t.name==='memory')?.description).toContain('request_id, item_id');
    expect(tools.find(t=>t.name==='platform_api')?.description).toContain('describe_tool');
    const search = await client.callTool({name:'platform_api',arguments:{
      action:'search',query_text:'查询 memory.add 必填参数',method:'POST',limit:1,
    }});
    expect(search.structuredContent).toMatchObject({endpoints:[{endpoint_id:'POST /api/agent-docs/mcp'}]});
    const full = JSON.parse(await python(['describe-tool','memory'],{}));
    expect(full.inputSchema.dependencies.action.oneOf).toEqual(expect.arrayContaining([
      expect.objectContaining({properties:expect.objectContaining({action:{const:'add'}})}),
    ]));
    const help = JSON.parse(await python(['describe-tool','memory','add'],{}));
    expect(help.via).toBe('direct');
    const {request_id,item_id,...incomplete} = help.example;
    const failed = await client.callTool({name:'memory',arguments:incomplete});
    expect(failed.structuredContent).toMatchObject({status_code:400, fields:['request_id','item_id'],usage:{example:help.example}});
    const denied = await client.callTool({name:'memory',arguments:{...incomplete,scope:'platform',request_id,item_id}});
    expect(denied.structuredContent).toMatchObject({status_code:403});
    expect(denied.structuredContent).not.toHaveProperty('usage');
  } finally { await client.close(); }
});

it.each(agentDescriptors().map(agent=>agent.id))('discovers diagram rendering and enforces ownership and live transfer permissions for %s', async agent => {
  setProjectToolAccess({projectId:'fixture',userId:member.id,canSession:true,canTerminal:true,sessionClients:[agent],grantedBy:member.id});
  getDb().prepare("UPDATE sessions SET agent_id=?,cli_type=? WHERE id='tab'").run(agent,agent);
  memberToken = agentDocsLaunch(getSession('tab')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
  const endpoint_id = 'POST /api/diagrams/render';
  const headers = {authorization:'Bearer '+memberToken};
  for (const q of ['图表渲染', 'Markdown 表格转图片', 'Mermaid 高清 PNG']) {
    const search = await app.inject({url:'/api/agent-docs/apis',query:{q,method:'POST',limit:'1'},headers});
    expect(search.json().endpoints[0]).toMatchObject({endpoint_id,invoke:true});
  }
  const body = {type:'table',content:'|A|\n|---|\n|1|'};
  expect((await app.inject({url:'/api/diagrams/render',method:'POST',payload:body})).statusCode).toBe(401);
  const invalid = await invocation({endpoint_id,request_id:'invalid-chart',body:{...body,scale:9}});
  expect(invalid.json().result).toMatchObject({status:'rejected',status_code:400});
  const renderer = await import('../src/services/diagram-renderer.js');
  const render = vi.spyOn(renderer,'renderDiagram').mockResolvedValue({png:Buffer.from('fixture'),width:640,height:200});
  try {
    const input = {endpoint_id,request_id:'fixture-chart',body};
    const receipt = JSON.parse(await python(['call-api'],input)).result;
    expect(receipt).toMatchObject({status:'responded',data:{items:[{type:'table',index:0,width:640,height:200}]}});
    const {png,svg} = receipt.data.items[0];
    expect(svg).toBeUndefined();
    expect((await invocation(input)).json().result).toEqual(receipt);
    expect(render).toHaveBeenCalledOnce();
    const file = join(fixture.dir,'diagram.png');
    await python(['call-transport','--output',file],png);
    expect(await readFile(file,'utf8')).toBe('fixture');
    const url='/api/diagrams/render/'+png.path_params.id+'/png';
    const cookie='agentmanager_session='+createSession(member.id);
    expect((await app.inject({url,headers:{cookie:'agentmanager_session='+createSession(other.id)}})).statusCode).toBe(404);
    expect((await app.inject({url,headers:{cookie}})).headers['cache-control']).toContain('no-store');
    expect((await app.inject({url:url.replace('/png','/svg'),headers:{cookie}})).statusCode).toBe(404);
    const clock = vi.spyOn(Date,'now').mockReturnValue(receipt.data.expires_at+1);
    try {expect((await app.inject({url,headers:{cookie}})).statusCode).toBe(404);}
    finally {clock.mockRestore();}
    render.mockRejectedValueOnce(new Error('private process detail'));
    const failed = (await invocation({...input,request_id:'missing-worker'})).json().result;
    expect(failed).toMatchObject({status:'rejected',status_code:503,error:expect.stringContaining('table[0]')});
    expect(failed.error).not.toContain('private process detail');
    saveFeatureLimits('user_id',member.id,{file_transfer:'none'});
    expect((await app.inject({url,headers:{cookie}})).statusCode).toBe(403);
    expect((await invocation({...input,request_id:'revoked-chart'})).statusCode).toBe(404);
  } finally {render.mockRestore();}
});

it('discovers visible program acknowledgements and limits them to the owner',async()=>{
  const endpoint_id='POST /api/notifications/read-visible';
  const headers={authorization:'Bearer '+memberToken};
  const search=await app.inject({url:'/api/agent-docs/apis',query:{q:'程序结果已读',method:'POST'},headers});
  expect(search.json().endpoints[0]).toMatchObject({endpoint_id,invoke:true});
  const detail=await app.inject({url:'/api/agent-docs/apis',query:{endpoint_id},headers});
  expect(detail.json().endpoint.parameters).toContain('program_run_ids');
  const body={session_id:'tab',native_id:null,message_ids:[],question_ids:[],program_run_ids:['run']};
  const allowed=await invocation({endpoint_id,request_id:'read-program',body});
  expect(allowed.json()).toMatchObject({result:{status:'responded',data:{ok:true}}});
  const denied=await app.inject({method:'POST',url:'/api/notifications/read-visible',payload:body,
    headers:{cookie:'agentmanager_session='+createSession(other.id)}});
  expect(denied.statusCode).toBe(404);
});

it('discovers dream scheduling and enforces project and feature permissions',async()=>{
  const headers={authorization:'Bearer '+memberToken};
  const url='/api/agent-docs/knowledge/dreams';
  const query={scope:'project'};
  const catalog=await app.inject({url:'/api/agent-docs/apis',query:{q:'设置梦境时间',method:'POST'},headers});
  expect(catalog.json().endpoints[0]).toMatchObject({endpoint_id:'POST '+url,access:'tab'});
  const detail=await app.inject({url:'/api/agent-docs/apis',query:{endpoint_id:'POST '+url},headers});
  for(const [q,endpoint_id] of [['跨项目查询梦境','GET '+url],['跨项目整理记忆','POST '+url],['梦境自主整理','POST '+url],['梦境账号模型','POST '+url],
      ['跨项目更新记忆和 Skill','POST /api/agent-docs/knowledge/:scope/revisions']]) {
    const results=await app.inject({url:'/api/agent-docs/apis',query:{q,method:endpoint_id.split(' ')[0]},headers});
    expect(results.json().endpoints[0]).toMatchObject({endpoint_id,access:'tab'});
    const described=await app.inject({url:'/api/agent-docs/apis',query:{endpoint_id},headers});
    expect(described.json().endpoint.request.project_id).toMatchObject({required:false,type:'string'});
  }
  expect(detail.json().endpoint.request.command.description).toContain('without approval');
  const modelSearch=await app.inject({url:'/api/agent-docs/apis',query:{q:'设置梦境整理模型',method:'POST'},headers});
  expect(modelSearch.json().endpoints[0].endpoint_id).toBe('POST '+url);
  expect(detail.json().endpoint.request.command.description).toContain('availableModels');
  expect(detail.json().endpoint.request.command.description).toContain('authorized default account model');
  const append=await app.inject({url:'/api/agent-docs/apis',query:{q:'防止整段追加记忆',method:'POST'},headers});
  expect(append.json().endpoints[0].endpoint_id).toBe('POST /api/agent-docs/knowledge/:scope/revisions');
  const history=await app.inject({url:'/api/agent-docs/apis',query:{q:'按版本分批整理旧记忆',method:'POST'},headers});
  expect(history.json().endpoints[0].endpoint_id).toBe('POST '+url);
  expect(detail.json().endpoint.request.command.description).toContain('items:[{id,revision}]');
  const edit=await app.inject({url:'/api/agent-docs/apis',query:{q:'逐条精简记忆',method:'POST'},headers});
  expect(edit.json().endpoints[0]).toMatchObject({endpoint_id:'POST '+url,access:'tab'});
  expect(detail.json().endpoint.request.command.description).toContain('all pending versions in one run');
  expect(detail.json().endpoint.request.command.description).toContain('pendingOnly=true');
  for (const action of ['apply','dismiss']) {
    const payload={version:0,command:{action,run:'00000000-0000-4000-a000-000000000000',index:0}};
    expect((await app.inject({method:'POST',url,query,payload,headers})).statusCode).toBe(400);
  }
  const read=await app.inject({url,headers,query});
  expect(read.json()).toMatchObject({version:0,settings:{enabled:true,time:'03:00'}});
  const {getAgent}=await import('../src/services/agents/registry.js');
  const choices=vi.spyOn(getAgent('codex'),'backgroundModels').mockResolvedValue(['fixture-model']);
  const model={agentId:'codex',modelId:'fixture-model'};
  const payload={version:0,command:{action:'settings',settings:{...read.json().settings,time:'01:08',model}}};
  try {
    expect((await app.inject({url,headers,query})).json().availableModels).toContainEqual(model);
    const denied={version:0,command:{action:'settings',settings:{...read.json().settings,model:{...model,modelId:'other'}}}};
    expect((await app.inject({method:'POST',url,query,payload:denied,headers})).statusCode).toBe(403);
    expect((await app.inject({method:'POST',url,query,payload,headers})).json()).toMatchObject({version:1,settings:{time:'01:08',model}});
    expect((await app.inject({method:'POST',url,query,payload,headers})).statusCode).toBe(409);
  } finally { choices.mockRestore(); }
  expect((await app.inject({url,query:{...query,project_id:'other'},headers})).statusCode).toBe(404);
  const list=await app.inject({url:'/api/agent-docs/apis',query:{q:'项目梦境总表',method:'GET'},headers});
  expect(list.json().endpoints[0]).toMatchObject({endpoint_id:'GET /api/knowledge/dreams',access:'user'});
  const summary='/api/knowledge/dreams?scope=project&project_id=fixture&view=summary';
  const owner={cookie:'agentmanager_session='+createSession(member.id)};
  const result=await app.inject({url:summary,headers:owner});
  expect(result.json()).toMatchObject({inventory:{memories:0,pending:0},settings:{time:'01:08'}});
  expect(result.json()).not.toHaveProperty('runs');
  expect((await app.inject({url,query:{...query,view:'summary'},headers})).statusCode).toBe(400);
  const web={cookie:'agentmanager_session='+createSession(other.id)};
  expect((await app.inject({url:'/api/knowledge/dreams?scope=project&project_id=fixture',headers:web})).statusCode).toBe(404);
  expect((await app.inject({url:summary,headers:web})).statusCode).toBe(404);
  saveFeatureLimits('user_id',member.id,{knowledge:'read'});
  expect((await app.inject({url:summary,headers:owner})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url,query,payload,headers})).statusCode).toBe(403);
});

it('keeps session feedback cards browser-only and exposes the dedicated feedback tool',async()=>{
  const endpoint_id='GET /api/sessions/:id/feedback';
  const headers={authorization:'Bearer '+memberToken};
  const url='/api/agent-docs/apis';
  const selector={resource:'session',operation:'feedback'};
  const {endpoint}= (await app.inject({url,query:{endpoint_id},headers})).json();
  expect(endpoint).toMatchObject({transport:'user',access:'user'});
  expect(endpoint).not.toHaveProperty('invoke');
  expect((await app.inject({url,query:selector,headers})).json().endpoints).toEqual([endpoint]);
  for (const target of [{endpoint_id},selector])
    expect((await invocation({...target,path_params:{id:'tab'}})).statusCode).toBe(422);
  const feedback=await app.inject({url:'/api/agent-docs/feedback',headers});
  expect(feedback.statusCode).toBe(200);
});

it('discovers the browser-only Grok model preview', async () => {
  const endpoint_id = 'POST /api/agent-management/:agentId/grok-subscription/models';
  const headers = {authorization:'Bearer ' + memberToken};
  const search = await app.inject({url:'/api/agent-docs/apis?' + new URLSearchParams({q:'Grok 授权后预览可用模型',method:'POST',limit:'1'}),headers});
  expect(search.json()).toMatchObject({endpoints:[{endpoint_id,access:'user',transport:'user'}]});
  expect((await invocation({endpoint_id,path_params:{agentId:'codex'},body:{sessionId:'example'}})).statusCode).toBe(422);
});

it('discovers the browser-only Gemini subscription model preview', async () => {
  const endpoint_id = 'POST /api/agent-management/:agentId/gemini-subscription/models';
  const headers = {authorization:'Bearer ' + memberToken};
  const search = await app.inject({url:'/api/agent-docs/apis?' + new URLSearchParams({q:'Gemini 授权后预览可用模型',method:'POST',limit:'1'}),headers});
  expect(search.json()).toMatchObject({endpoints:[{endpoint_id,access:'user',transport:'user'}]});
  expect((await invocation({endpoint_id,path_params:{agentId:'codex'},body:{sessionId:'example'}})).statusCode).toBe(422);
});

it('describes Claude Code system messages while restricting the bridge to local runtimes', async () => {
  const endpoint_id = 'POST /api/claude-providers/:providerId/v1/messages';
  const headers = { authorization: 'Bearer ' + memberToken };
  const url = '/api/agent-docs/apis';
  const search = await app.inject({ url, query: { q: endpoint_id }, headers });
  expect(search.json().endpoints).toEqual([]);
  const detail = await app.inject({ url, query: { endpoint_id }, headers });
  expect(detail.json().endpoint).toMatchObject({ access: 'internal', parameters: expect.stringContaining('inline system messages') });
  expect(detail.json().endpoint.parameters).toContain('prompt_cache_key');
  expect(detail.json().endpoint.parameters).toContain('response.output_item.done');
  expect(detail.json().endpoint.parameters).toContain('Claude bridge timing');
  expect((await invocation({ endpoint_id, path_params: { providerId: 'fixture' }, body: {} })).statusCode).toBe(422);
});

it('discovers and checks a schedule in the sending agent without creating a run', async () => {
  const endpoint_id = 'POST /api/scheduled-tasks/check';
  const headers = {authorization:'Bearer '+memberToken};
  const catalog = await app.inject({url:'/api/agent-docs/apis', query:{q:'检查定时任务配置',method:'POST'}, headers});
  expect(catalog.json().endpoints[0].endpoint_id).toBe(endpoint_id);
  const body = {name:'Preview', prompt:'check',schedule_kind:'once',schedule_value:'2099-02-03T08:15',timezone:'Asia/Taipei'};
  const check = await invocation({endpoint_id, request_id:'preview-id',body});
  expect(check.json()).toMatchObject({result:{status:'responded',data:{times:['2099-02-03T00:15:00.000Z']}}});
  saveFeatureLimits('user_id',member.id,{scheduled_run:'read'});
  const denied = await invocation({endpoint_id, request_id:'preview-denied',body});
  expect([denied.statusCode,denied.json().result?.status_code]).toContain(403);
  expect(getDb().prepare('SELECT id FROM scheduled_tasks').all()).toEqual([]);
});

it('discovers agent channel preferences, applies the signed-in selection and rejects a new restriction', async () => {
  const endpoint_id = 'PUT /api/platform-ai/project-notifications';
  const headers = {authorization:'Bearer '+memberToken};
  const catalog = await app.inject({url:'/api/agent-docs/apis',query:{q:'标签页通知设置',method:'PUT'},headers});
  expect(catalog.json().endpoints.map((e:{endpoint_id:string})=>e.endpoint_id)).toContain(endpoint_id);
  const body = {scope:'agents',project_id:'fixture',session_ids:['tab'],mode:'off'};
  const saved = await invocation({endpoint_id,request_id:'preferences-save',body});
  expect(saved.json()).toMatchObject({result:{status:'responded',data:{ok:true}}});
  saveFeatureLimits('user_id',member.id,{channel_notifications:'read'});
  const denied = await invocation({endpoint_id,request_id:'preferences-denied',body:{...body,mode:'inherit'}});
  expect(denied.statusCode).toBe(404); // Restricted endpoints are hidden by the agent catalog.
  expect(getDb().prepare("SELECT mode FROM platform_ai_notice_preferences WHERE session_id='tab'").get()).toEqual({mode:'off'});
});

it('lists only an owned artifact catalog using the caller identity',async()=>{
  const endpoint_id='GET /api/files/artifacts';
  const headers={authorization:'Bearer '+memberToken};
  const catalog=await app.inject({url:'/api/agent-docs/apis',query:{q:'整个 agent 的交付物'},headers});
  expect(catalog.json().endpoints.map((item:{endpoint_id:string})=>item.endpoint_id)).toContain(endpoint_id);
  const list=(session_id:string)=>invocation({endpoint_id,query:{session_id}});
  const owned=await list('tab');
  expect(owned.json()).toMatchObject({data:{files:[],directories:[]}});
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('foreign','fixture','Private','completed','session','claude',?)").run(other.id);
  const denied=await list('foreign');
  expect([denied.statusCode,denied.json().result?.status_code]).toContain(403);
});

it('serves only the two read-only startup operations to agents, including administrators',async()=>{
  const headers={authorization:'Bearer '+memberToken};
  for (const role of ['member','admin']) {
    setUserRoles(member.id,[role]);
    for (const endpoint_id of ['GET /api/network-info','POST /api/restart']) {
      const detail=await app.inject({url:'/api/agent-docs/apis',headers,query:{endpoint_id}});
      expect(detail.statusCode).toBe(404);
      expect((await invocation({endpoint_id})).statusCode).toBe(404);
    }
    expect((await invocation({endpoint_id:'GET /api/update-command'})).json().data.command).toBeTruthy();
    expect((await invocation({endpoint_id:'GET /api/version-check',query:{channel:'unknown'}})).statusCode).toBe(400);
  }
});

it('ranks read, write and destructive intents without suggesting deletion for lookup', async () => {
  const search = async (q:string, method?:string) => (await app.inject({url:'/api/agent-docs/apis',
    headers:{authorization:'Bearer '+memberToken},query:{q,...(method && {method})}})).json().endpoints.map((item:{endpoint_id:string})=>item.endpoint_id);
  for (const [q,id] of [
    ['Skill 下载','GET /api/skills/tab/:source/:id'],['下载 Skill','GET /api/skills/tab/:source/:id'],
    ['查项目待办','GET /api/tasks'],['查看项目待办列表','GET /api/tasks'],['list project tasks','GET /api/tasks'],
    ['创建项目待办','POST /api/tasks'],['更新项目待办状态','PATCH /api/tasks/:id'],
    ['移除已下载的个人 Skill','DELETE /api/skills/library/personal/:id'],
  ]) expect.soft((await search(q,id.split(' ')[0]))[0],q).toBe(id);
  for (const q of ['Skill 下载','Skill','定时任务','不要删除 Skill，只查看','不要关闭会话','list project tasks']) {
    expect.soft((await search(q)).some((id:string)=>/^DELETE |\/delete$/.test(id)),q).toBe(false);
  }
  expect(await search('Skill','DELETE')).toContain('DELETE /api/skills/library/personal/:id');
  expect(await search('GET /api/tasks','POST')).toEqual([]);
});

it('discovers session launch models and enforces the requesting agent project grants', async () => {
  const endpoint_id='GET /api/sessions/launch-models';
  const headers={authorization:'Bearer '+memberToken};
  const search=await app.inject({url:'/api/agent-docs/apis',headers,query:{q:'定时新建模型和推理强度',method:'GET'}});
  expect(search.json().endpoints[0].endpoint_id).toBe(endpoint_id);
  const query={project_id:'fixture',agent_id:'codex',environment_id:'native'};
  expect((await invocation({endpoint_id,query})).statusCode).toBe(403);
  setProjectToolAccess({projectId:'fixture',userId:member.id,canSession:true,canTerminal:true,sessionClients:['claude','codex'],grantedBy:member.id});
  const result=await invocation({resource:'session',operation:'launch_models',query});
  expect(result.statusCode, result.body.slice(0,220)).toBe(200);
  expect(result.json().data.models).toEqual([]);
});

it('aligns the schedule discovery contract, malformed queries and project access errors', async () => {
  for (const [path,field] of [['codex-models','environment_id'],['agent-quota','agent_id']]) {
    const endpoint_id='GET /api/scheduled-tasks/'+path;
    const headers={authorization:'Bearer '+memberToken};
    const detail=(await app.inject({url:'/api/agent-docs/apis',headers,query:{endpoint_id}})).json().endpoint;
    for(const key of ['project_id',field]) expect.soft(detail.request?.[key]).toMatchObject({required:true});
    const result=await invocation({endpoint_id});
    expect.soft(result.statusCode).toBe(400);
    expect.soft(result.json()).toMatchObject({fields:['project_id',field]});
    const lookup=(project_id:string)=>invocation({endpoint_id,query:{project_id,[field]:field==='agent_id'?'codex':'unused'}});
    expect.soft((await lookup('missing')).statusCode).toBe(404);
    expect.soft((await lookup('fixture')).statusCode).toBe(403);
  }
});

it('filters the channel directory by the same live feature limits as agent lookup', async () => {
  const headers={cookie:'agentmanager_session='+createSession(member.id)};
  const ids=async()=> (await app.inject({url:'/api/platform-ai/tools',headers})).json().endpoints.map((e:{endpoint_id:string})=>e.endpoint_id);
  expect(await ids()).toContain('GET /api/tasks');
  saveFeatureLimits('user_id',member.id,{tasks:'none',scheduled:'read'});
  const restricted=await ids();
  expect.soft(restricted).not.toContain('GET /api/tasks');
  expect.soft(restricted).not.toContain('POST /api/scheduled-tasks');
  expect(restricted).toContain('GET /api/scheduled-tasks');
  expect((await app.inject({url:'/api/tasks',headers})).statusCode).toBe(403);
  expect((await invocation({endpoint_id:'GET /api/tasks'})).statusCode).toBe(404);
  saveFeatureLimits('user_id',member.id,{});
  expect(await ids()).toContain('GET /api/tasks');
});

it('continues tied project tasks after inserts and rejects stale or out-of-filter anchors',async()=>{
  const add=getDb().prepare("INSERT INTO tasks(id,project_id,title,status,created_at) VALUES(?,'fixture','Task','queued','2026-01-01')");
  for(let i=0;i<53;i++)add.run('item-'+i);
  const page=async(query:Record<string,string>)=>invocation({endpoint_id:'GET /api/tasks',query:{project_id:'fixture',...query}});
  const first=(await page({})).json().data;
  expect(first.tasks).toHaveLength(50);
  expect(first.next_before).toBe('item-3');
  add.run('newer');
  const tail=(await page({before:first.next_before,limit:'3'})).json().data;
  expect(tail.tasks.map((t:{id:string})=>t.id)).toEqual(['item-2','item-1','item-0']);
  expect(tail.next_before).toBeUndefined();
  expect((await page({before:first.next_before,status:'completed'})).statusCode).toBe(409);
  expect((await page({limit:'0'})).statusCode).toBe(400);
  getDb().prepare("DELETE FROM tasks WHERE id='item-3'").run();
  expect((await page({before:first.next_before})).statusCode).toBe(409);
});

it('pages both schedule views and defaults to summaries for every caller',async()=>{
  const add=getDb().prepare("INSERT INTO scheduled_tasks(id,user_id,project_id,name,prompt,schedule_kind,schedule_value,target_type,target_session_id) VALUES(?,?,'fixture','test',?,'daily','10:00','existing','tab')");
  for(let i=0;i<21;i++)add.run('job-'+i,member.id,'x'.repeat(2048));
  const read=async(query:Record<string,string>)=>(await invocation({endpoint_id:'GET /api/scheduled-tasks',query})).json().data;
  const page=await read({});
  expect(page.tasks).toHaveLength(20);
  expect(page.next_offset).toBe(20);
  expect(JSON.stringify(page)).not.toMatch(/"prompt"|"program"/);
  const last=await read({offset:'20'});
  expect(last.next_offset).toBeNull();
  expect(last.tasks).toHaveLength(1);
  const direct=(await app.inject({url:'/api/scheduled-tasks',headers:{cookie:'agentmanager_session='+createSession(member.id)}})).json();
  expect(direct).toEqual(page);
  const full=await read({view:'full'});
  expect(full.tasks).toHaveLength(20);
  expect(full.next_offset).toBe(20);
  expect(full.tasks[0].prompt).toHaveLength(2048);
  expect((await read({view:'full',limit:'100'})).tasks).toHaveLength(21);
  expect((await invocation({endpoint_id:'GET /api/scheduled-tasks',query:{limit:101}})).statusCode).toBe(400);
  expect((await read({view:'full',limit:'1'})).tasks).toEqual(full.tasks.slice(0,1));
  expect((await read({view:'full',offset:'20'})).tasks).toHaveLength(1);
});

it('shares the batch byte budget across differently sized descriptions',async()=>{
  const ids=['GET /api/agent-docs/scheduled-tasks/:id/runs',...Array(11).fill('GET /api/agent-docs/projects/:id')];
  const calls=ids.map(endpoint_id=>({tool:'platform_api',arguments:{action:'describe',endpoint_id}}));
  const batch=await app.inject({method:'POST',url:'/api/agent-docs/invoke-batch',headers:{authorization:'Bearer '+memberToken},payload:{calls}});
  expect(batch.json().results).toMatchObject(ids.map((endpoint_id,index)=>({index,status:'returned',result:{endpoint:{endpoint_id}}})));
  const oversized=await app.inject({method:'POST',url:'/api/agent-docs/invoke-batch',headers:{authorization:'Bearer '+memberToken},
    payload:{calls:Array(32).fill(calls[0])}});
  const receipts=oversized.json().results;
  expect(receipts).toHaveLength(32);
  expect(receipts[0].result.endpoint.endpoint_id).toBe(ids[0]);
  expect(receipts.at(-1)).toMatchObject({index:31,status:'returned',truncated:true,result:{endpoint_id:ids[0],retry:'describe'}});
});

it('rejects conflicting run detail options before resource lookup and returns precise fields',async()=>{
  const endpoint_id='GET /api/scheduled-tasks/:id/runs';
  const path_params={id:'missing'};
  for (const [query,fields] of [
    [{run_id:'r',offset:'1'},['offset']],
    [{before:'a',offset:'0'},['offset']],
    [{run_id:''},['run_id']],
    [{view:'detail'},['view']],
  ] as const) {
    const result=await invocation({endpoint_id,path_params,query});
    expect.soft(result.statusCode).toBe(400);
    expect.soft(result.json().fields).toEqual(fields);
  }
  expect((await invocation({endpoint_id,path_params,query:{run_id:'r'}})).statusCode).toBe(404);
});

it('checks project existence even for an administrator during schedule discovery',async()=>{
  setUserRoles(member.id,['admin']);
  const result=await invocation({endpoint_id:'GET /api/scheduled-tasks',query:{project_id:'missing'}});
  expect(result.statusCode).toBe(404);
});

it('separates unknown engines and agents from denied access to a registered agent',async()=>{
  setUserRoles(member.id,['admin']);
  const project_id='fixture';
  const models=await invocation({endpoint_id:'GET /api/scheduled-tasks/codex-models',query:{project_id,environment_id:'missing-engine'}});
  const quota=await invocation({endpoint_id:'GET /api/scheduled-tasks/agent-quota',query:{project_id,agent_id:'missing-agent'}});
  expect.soft(models.statusCode).toBe(404);
  expect.soft(quota.statusCode).toBe(404);
});

it('keeps the requested object and only returns reads when writes are negated', async () => {
  const search = async (q: string, method?: string) => (await app.inject({
    url: '/api/agent-docs/apis', headers: { authorization: 'Bearer ' + memberToken },
    query: { q, limit: '10', ...(method && { method }) },
  })).json().endpoints.map((item: {endpoint_id: string}) => item.endpoint_id) as string[];
  for (const q of ['请勿删除已下载的个人 Skill，只查看', '不删除已下载的个人 Skill，只查看', '不要再删除 Skill，只查看',
    '不要删除 Skill，只查看', '查看 Skill 列表', '列出已下载 Skill', '只查看 Skill，别删除',
    '不要删除 Skill，只查看文件', '不要创建项目待办，只查看', '不要更新项目待办状态，只查看']) {
    const ids = await search(q);
    expect.soft(ids[0], q).toBe(q.includes('待办') ? 'GET /api/tasks'
      : q.includes('文件') ? 'GET /api/knowledge/items/skill/:id/files' : 'GET /api/skills/tab');
    expect.soft(ids.every(id => id.startsWith('GET ')), q).toBe(true);
  }
  expect.soft((await search('不要删除 Skill，只查看', 'GET'))[0]).toBe('GET /api/skills/tab');
  expect.soft(await search('GET /api/skills/tab', 'DELETE')).toEqual([]);
  expect.soft((await search('不要再删除已下载的个人 Skill')).some(id => id.startsWith('DELETE '))).toBe(false);
  for (const [q, expected] of [
    ['删除已下载的个人 Skill', 'DELETE /api/skills/library/personal/:id'],
    ['不要删除项目待办，创建项目待办', 'POST /api/tasks'],
    ['不要创建项目待办，更新项目待办状态', 'PATCH /api/tasks/:id'],
  ]) {
    const operation = expected.startsWith('POST') ? 'create' : expected.startsWith('PATCH') ? 'update' : 'delete';
    const response = await app.inject({url:'/api/agent-docs/apis',headers:{authorization:'Bearer '+memberToken},
      query:{resource:q.includes('Skill')?'skill':'project_task',operation}});
    const ids = response.json().endpoints.map((entry:{endpoint_id:string})=>entry.endpoint_id) as string[];
    expect.soft(ids,q).toEqual([expected]);
    if (q.includes('不要创建')) expect(ids.some(id => id.startsWith('POST '))).toBe(false);
  }
});

it('removes revoked project schedules before paging summaries and full settings', async () => {
  const db = getDb();
  db.prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('second','Second',?,?)")
    .run(join(fixture.dir, 'second'), other.id);
  const grant = (level: 'write' | null) => setProjectToolAccess({
    projectId:'second', userId:member.id, accessLevel:level, canSession:level !== null,
    canTerminal:false, sessionClients:['claude'], grantedBy:other.id,
  });
  grant('write');
  const insert = db.prepare(`INSERT INTO scheduled_tasks
    (id,user_id,project_id,name,prompt,schedule_kind,schedule_value,target_type,target_session_id)
    VALUES(?,?,?,?,'fixture config','daily','10:00','existing','tab')`);
  insert.run('hidden',member.id,'second','A');
  insert.run('own',member.id,'fixture','B');
  insert.run('foreign',other.id,'second','C');
  const headers = {authorization:'Bearer '+memberToken};
  const cookie = {cookie:'agentmanager_session='+createSession(member.id)};
  const endpoint_id = 'GET /api/scheduled-tasks';
  const list = async (query: Record<string,string>) => (await invocation({endpoint_id, query})).json().data;
  const ids = (page: {tasks:{id:string}[]}) => page.tasks.map(t=>t.id).sort();
  const dedicated = async () => (await app.inject({url:'/api/agent-docs/scheduled-tasks',headers})).json();
  expect(ids(await dedicated())).toEqual(['hidden','own']);
  expect((await invocation({endpoint_id,query:{limit:1}})).json()).toMatchObject({data:{next_offset:1}});
  expect((await invocation({endpoint_id,query:{limit:[]}})).statusCode).toBe(400);
  expect((await invocation({endpoint_id,query:{projectId:'second'}})).json()).toMatchObject({fields:['projectId']});
  expect(ids(await list({view:'full'}))).toEqual(['hidden','own']);
  grant(null);
  expect(ids(await dedicated())).toEqual(['own']);
  expect((await invocation({endpoint_id, query:{project_id:'second'}})).statusCode).toBe(404);
  for (const view of ['summary','full']) {
    const page = await list({view,limit:'1'});
    expect.soft(ids(page)).toEqual(['own']);
    expect.soft(page.next_offset).toBeNull();
    expect.soft(ids(await list({view}))).toEqual(['own']);
  }
  expect.soft(ids((await app.inject({url:'/api/scheduled-tasks',headers:cookie})).json())).toEqual(['own']);
  expect.soft((await invocation({endpoint_id:'GET /api/scheduled-tasks/:id/runs',path_params:{id:'hidden'}})).statusCode).toBe(404);
  grant('write');
  expect(ids(await list({view:'full'}))).toEqual(['hidden','own']);
});

it('discovers exact operations before paging and never substitutes a forbidden or unknown action',async()=>{
  const lookup = (query: Record<string,string>) => app.inject({url:'/api/agent-docs/apis',query,
    headers:{authorization:'Bearer '+memberToken}});
  const resource='scheduled_task';
  const logs='GET /api/scheduled-tasks/:id/logs/:runId';
  for(const query of [{resource,operation:'logs'},{q:'定时程序实时日志'}]){
    expect((await lookup(query)).json().endpoints).toContainEqual(expect.objectContaining({endpoint_id:logs}));
  }
  expect((await invocation({endpoint_id:logs,path_params:{id:'missing',runId:'missing'},query:{stage:1,after:0}})).statusCode).toBe(404);
  for(const [operation,id] of [['pause','PATCH /api/scheduled-tasks/:id'],['resume','PATCH /api/scheduled-tasks/:id'],
    ['stop','POST /api/scheduled-tasks/:id/stop'],['delete','DELETE /api/scheduled-tasks/:id']]){
    const result = (await lookup({resource,operation})).json();
    expect(result).toMatchObject({endpoints:[{endpoint_id:id,call:{path_params:['id'],request_id_required:true}}],next_offset:null});
    if (operation === 'pause' || operation === 'resume') {
      if (operation === 'pause') getDb().prepare(`INSERT INTO scheduled_tasks
        (id,user_id,project_id,name,prompt,schedule_kind,schedule_value,target_type,target_session_id)
        VALUES('mine',?,'fixture','timer','check','daily','10:00','existing','tab')`).run(member.id);
      const {call,endpoint_id} = result.endpoints[0];
      expect(call.body).toEqual({enabled:operation === 'resume'});
      const changed = await invocation({endpoint_id,request_id:'schedule-'+operation,path_params:{id:'mine'},body:call.body});
      expect(changed.json()).toMatchObject({result:{status:'responded',data:{ok:true}}});
      expect(getDb().prepare("SELECT enabled FROM scheduled_tasks WHERE id='mine'").get()).toEqual({enabled:Number(call.body.enabled)});
    } else expect(result.endpoints[0].call.body).toBeUndefined();
  }
  for (const query of [{resource,operation:'missing'}, {resource,operation:'pause',method:'GET'}, {resource:'unknown_resource'}]) {
    expect.soft((await lookup(query)).json()).toMatchObject({endpoints:[],next_offset:null});
  }
  for (const query of [{operation:'pause'},{resource,q:'pause'},{resource,endpoint_id:'GET /api/tasks'},
    {resource:'A B'},{resource,limit:'11'},{resource,offset:'-1'}]) {
    const response = await lookup(query);
    expect(response.statusCode).toBe(400);
    expect(response.json().fields).toEqual([expect.any(String)]);
  }
  const first=(await lookup({resource,limit:'1'})).json();
  expect(first).toMatchObject({next_offset:1});
  const second=(await lookup({resource,limit:'1',offset:'1'})).json();
  expect(second.endpoints[0].endpoint_id).not.toBe(first.endpoints[0].endpoint_id);
  expect((await lookup({limit:'1'})).json()).toMatchObject({resources:[expect.any(String)],next_offset:1});
  saveFeatureLimits('user_id',member.id,{tasks:'none'});
  expect((await invocation({resource:'project_task',operation:'list'})).statusCode).toBe(404);
  expect((await lookup({resource:'project_task'})).json()).toMatchObject({endpoints:[],next_offset:null});
});

it('uses read-only keyword lookup unless a method is specified',async()=>{
  for(const [q,id] of [
    ['不需要删除已下载的个人 Skill，查看即可','GET /api/skills/tab'],
    ...['不需要创建项目待办','不需要更新项目待办状态','只列出项目待办','只浏览项目待办','只想查看项目待办','only list project tasks']
      .map(q=>[q,'GET /api/tasks']),
  ]){
    const {endpoints}= (await app.inject({url:'/api/agent-docs/apis',query:{q,limit:'10'},
      headers:{authorization:'Bearer '+memberToken}})).json();
    expect.soft(endpoints[0]?.endpoint_id,q).toBe(id);
    expect.soft(endpoints.every((e:{endpoint_id:string})=>e.endpoint_id.startsWith('GET ')),q).toBe(true);
  }
});

it('executes one exact operation with canonical receipts and never guesses a write',async()=>{
  const headers={authorization:'Bearer '+memberToken};
  const directory=(await app.inject({url:'/api/agent-docs/apis',headers})).json();
  expect.soft(directory.resources).toContain('project_task');
  expect.soft(directory.next_offset).toBeNull();
  const mcp=async(args:object)=>(await app.inject({method:'POST',url:'/api/agent-docs/mcp',
    headers:{...headers,accept:'application/json, text/event-stream'},
    payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'platform_api',arguments:{action:'call',...args}}}})).json().result;
  const list={resource:'project_task',operation:'list'};
  expect.soft((await mcp({...list,query:{limit:1}})).structuredContent).toMatchObject({data:{tasks:[]}});
  for (const input of [{...list,endpoint_id:'GET /api/tasks'}, {resource:'project_task'}, {...list,body:{}},
    {...list,request_id:'no'}, {resource:'project_task',operation:'create'}])
    expect((await invocation(input)).statusCode).toBe(400);
  expect((await invocation({...list,operation:'not_real'})).statusCode).toBe(404);
  expect((await invocation({resource:'skill',operation:'list'})).statusCode).toBe(422);
  getDb().prepare(`INSERT INTO scheduled_tasks
    (id,user_id,project_id,name,prompt,schedule_kind,schedule_value,target_type,target_session_id)
    VALUES('mine',?,'fixture','timer','check','daily','10:00','existing','tab')`).run(member.id);
  const pause={resource:'scheduled_task',operation:'pause',request_id:'pause-once',path_params:{id:'mine'}};
  for(const body of [{enabled:true},{name:'unexpected'}])
    expect((await invocation({...pause,body})).statusCode).toBe(400);
  const receipt=(await mcp(pause)).structuredContent;
  expect(receipt).toMatchObject({result:{status:'responded',data:{ok:true}}});
  expect((await invocation({endpoint_id:'PATCH /api/scheduled-tasks/:id',request_id:pause.request_id,
    path_params:pause.path_params,body:{enabled:false}})).json()).toEqual(receipt);
  expect(getDb().prepare("SELECT enabled FROM scheduled_tasks WHERE id='mine'").get()).toEqual({enabled:0});
});

it('sets the Git index state on literal paths and rejects guessed actions',async()=>{
  const path=join(fixture.dir,'project');
  const git=(...args:string[])=>execFileSync('git',args,{cwd:path,encoding:'utf8'});
  git('init','-q');git('-c','user.name=Fixture','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','init');
  await writeFile(join(path,'file'),'one');
  const index=(staged:unknown,request_id:string)=>invocation({resource:'git',operation:'set_staged',request_id,body:{path,files:['file'],staged}});
  expect((await index(true,'stage')).json()).toMatchObject({result:{status:'responded',data:{staged:true}}});
  expect(git('diff','--cached','--name-only').trim()).toBe('file');
  expect((await index(false,'unstage')).json()).toMatchObject({result:{status:'responded',data:{staged:false}}});
  expect(git('diff','--cached','--name-only')).toBe('');
  expect((await index('yes','guess')).json()).toMatchObject({result:{status:'rejected',status_code:400}});
});

it('publishes explicit input locations for every JSON action, including parameterless reads',async()=>{
  const admin=createUser({username:'inputs-owner',role:'admin',password:'fixture-password'}).id;
  getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='tab'").run(admin);
  const headers={authorization:'Bearer '+agentDocsLaunch(getSession('tab')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION};
  const api=async (q:string)=>(await app.inject({url:'/api/agent-docs/apis?'+q,headers})).json();
  const ids=new Set<string>();
  for(const resource of (await api('')).resources){
    let offset=0;
    do{
      const list=await api('resource='+resource+'&limit=10&offset='+offset);
      for(const r of list.endpoints){
        if(!r.invoke)continue;
        const {endpoint}=await api('endpoint_id='+encodeURIComponent(r.endpoint_id));
        ids.add(endpoint.endpoint_id);
        expect(endpoint.output.path).toBe(endpoint.method==='GET'?'data':'result.data');
        expect(endpoint.output.fields.length,r.endpoint_id).toBeGreaterThan(0);
        expect(endpoint.request,r.endpoint_id).toBeDefined();
        for (const field of Object.values(endpoint.request) as any[]) {
          expect(field,r.endpoint_id).toMatchObject({type:expect.any(String),required:expect.any(Boolean)});
          expect(['query','path_params',...(endpoint.method==='GET'?[]:['body'])]).toContain(field.in);
        }
      }
      offset=list.next_offset;
    }while(offset);
  }
  expect(ids.size).toBeGreaterThan(210);
  const chat=receiveMessage({ userId: admin, externalUserId: admin, chatId: 'dispatch', messageId: 'one', content: 'dispatch' });
  getDb().prepare("UPDATE platform_ai_conversations SET session_id='tab' WHERE id=?").run(chat.conversation_id);
  probeDispatch=true;
  try {
    for (const endpoint_id of ids) {
      const {endpoint:e}=await api('endpoint_id='+encodeURIComponent(endpoint_id));
      const path_params=Object.fromEntries(e.call.path_params.map((key:string)=>[key,'fixture']));
      if(endpoint_id.startsWith('GET /api/sessions/:id/'))path_params.id='tab';
      if(endpoint_id==='GET /api/platform-ai/conversations/:id')path_params.id=chat.conversation_id;
      const anonymous=await app.inject({method:'POST',url:'/api/agent-docs/invoke',payload:{endpoint_id,path_params}});
      expect(anonymous.statusCode,endpoint_id).toBe(401);
      for(const selector of [{endpoint_id},{resource:e.resource,operation:e.operations[0]}]) {
        const write=e.call.request_id_required;
        const response=await app.inject({method:'POST',url:'/api/agent-docs/invoke',headers,
          payload:{...selector,path_params,...(write?{request_id:crypto.randomUUID()}:{})}});
        const payload=response.json();
        expect((write?payload.result:payload)?.data,endpoint_id+' '+response.body.slice(0,140))
          .toEqual({route:endpoint_id,actor:admin});
      }
    }
  }finally{probeDispatch=false;}
  const input=async (resource:string,operation:string)=>(await api('resource='+resource+'&operation='+operation)).endpoints[0].request;
  expect(await input('session','check_input')).toMatchObject({input:{type:'string',in:'body',required:true},batch:{type:'array'}});
  expect(await input('project','update')).toMatchObject({color:{required:false},id:{in:'path_params'}});
  expect(await input('file','move')).toMatchObject({project_id:{in:'query'},src:{required:true,in:'body'},new_name:{required:false}});
  expect(await input('scheduled_task','pause')).toEqual({id:{in:'path_params',type:'string',required:true}});
  expect((await input('scheduled_task','check')).name.required).toBe(true);
});

it('projects only requested JSON data, preserves pagination and rejects invalid or write selectors',async()=>{
  const db=getDb();
  for(let i=0;i<3;i++)db.prepare("INSERT INTO tasks(id,project_id,title,status,description) VALUES(?,'fixture',?,'queued','not requested')").run('task'+i,'Work '+i);
  const args={resource:'project_task',operation:'list',query:{limit:1},select:['tasks.title']};
  const miss=await invocation({resource:'project',operation:'read',path_params:{id:'fixture'},query:{limti:5}});
  expect.soft(miss.json()).toMatchObject({fields:['limti']});
  const first=await invocation(args);
  expect(first.statusCode).toBe(200);
  expect(first.json()).toEqual({data:{tasks:[{title:'Work 2'}],next_before:expect.any(String)}});
  const next=await invocation({...args,query:{limit:1,before:first.json().data.next_before}});
  expect(next.json().data.tasks).toEqual([{title:'Work 1'}]);
  for(const select of [[],['tasks.__proto__'],['tasks.constructor'],['tasks..id'],['tasks.title','tasks.title'],['tasks','tasks.id'],['missing'],['tasks.bad'],Array(17).fill('id')])
    expect((await invocation({...args,select})).statusCode).toBe(400);
  const bad=await invocation({...args,operation:'create',request_id:'unsafe-write',body:{project_id:'fixture',title:'do not write'},query:undefined});
  expect(bad.statusCode).toBe(400);
  expect(db.prepare("SELECT count(*) n FROM tasks").get()).toEqual({n:3});
  const batch=await app.inject({method:'POST',url:'/api/agent-docs/invoke-batch',headers:{authorization:'Bearer '+memberToken},
    payload:{calls:[{tool:'platform_api',arguments:{action:'call',...args}},{tool:'platform_api',arguments:{action:'call',...args,select:['tasks.id']}}]}});
  expect(batch.json().results.map((row:any)=>row.result.data.tasks)).toEqual([[{title:'Work 2'}],[{id:'task2'}]]);
});

it('bounds SQL preparation for bulk preferences and user roles and rejects a mixed unauthorized set',async()=>{
  const db=getDb();
  const ids=Array.from({length:80},(_,i)=>'allow-'+i);
  const project=db.prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)');
  for (const id of ids) project.run(id,id,join(fixture.dir,id),member.id);
  project.run('deny','deny',join(fixture.dir,'deny'),other.id);
  const update=(muted_project_ids:string[],request_id:string)=>invocation({resource:'notification',operation:'update_preferences',request_id,body:{muted_project_ids}});
  const prepared=vi.spyOn(db,'prepare');
  try {
    await update(['fixture'],'warm-preference');
    prepared.mockClear();
    expect((await update(['fixture'],'one-preference')).json().result.data).toMatchObject({ok:true});
    const single=prepared.mock.calls.length;
    prepared.mockClear();
    expect((await update(ids,'many-preferences')).json().result.data).toMatchObject({ok:true});
    expect.soft(prepared.mock.calls.length).toBeLessThan(single+10);
    expect((await update([...ids,'deny'],'denied-preferences')).json().result.status).toBe('rejected');
    expect((await invocation({resource:'notification',operation:'preferences'})).json().data.muted_project_ids.sort()).toEqual(ids.sort());
    setUserRoles(member.id,['admin']);
    prepared.mockClear();
    const result=await invocation({resource:'user',operation:'list'});
    expect(result.json().data.users).toContainEqual(expect.objectContaining({id:member.id,role_ids:['admin']}));
    expect(prepared.mock.calls.filter(([sql])=>String(sql).includes('SELECT role_id FROM rbac_user_roles WHERE user_id'))).toHaveLength(0);
  } finally {prepared.mockRestore();}
});

it('applies the same selection to dedicated read tools and batches without hiding errors or permitting writes',async()=>{
 const headers={authorization:'Bearer '+memberToken};
 const client=new Client({name:'field-selection',version:'1'});
 try {
  await client.connect(new StreamableHTTPClientTransport(new URL(base+'/api/agent-docs/mcp'),{requestInit:{headers}}));
  const args={action:'list',select:['projects.name']};
  const direct=await client.callTool({name:'projects',arguments:args});
  expect(direct.isError).not.toBe(true);
  expect(direct.structuredContent).toEqual({projects:[{name:'Fixture project'}],next_offset:null});
  const calls=[{tool:'projects',arguments:args},{tool:'projects',arguments:{action:'running',select:['projects.name']}},
    {tool:'agents',arguments:{action:'create',name:'blocked',request_id:'no-side-effect',select:['tab_id']}},
    {tool:'projects',arguments:{action:'read',project_id:'missing',select:['project.id']}}];
  const reply=await client.callTool({name:'platform_api',arguments:{action:'batch',calls}});
  expect(reply.structuredContent).toMatchObject({results:[
    {status:'returned',result:direct.structuredContent},
    {status:'returned',result:{checked_count:expect.any(Number),unknown_count:expect.any(Number),running_count:expect.any(Number)}},
    {status:'rejected',result:{fields:['select']}},
    {status:'rejected',result:{status_code:404}}
  ]});
  expect(getDb().prepare('SELECT count(*) n FROM sessions').get()).toEqual({n:1});
 }finally{await client.close();}
});

it('keeps directory access in sync with the same browser user including project managers and revocation',async()=>{
  const db=getDb();
  db.prepare("INSERT INTO rbac_roles(id,name) VALUES('project-manager','Project manager')").run();
  db.prepare("INSERT INTO rbac_role_permissions(role_id,permission,level) VALUES('project-manager','project_access','read')").run();
  const headers={cookie:'agentmanager_session='+createSession(member.id)};
  const endpoint_id='GET /api/users';
  const browser=()=>app.inject({url:'/api/users',headers});
  const describe=()=>app.inject({url:'/api/agent-docs/apis',headers:{authorization:'Bearer '+memberToken},query:{endpoint_id}});
  const read=()=>invocation({endpoint_id,select:['users.id']});
  expect((await browser()).statusCode).toBe(403);
  expect((await describe()).statusCode).toBe(404);
  setUserRoles(member.id,['member','project-manager']);
  const dashboard=await browser();
  expect(dashboard.statusCode).toBe(200);
  expect((await describe()).json().endpoint.description).toContain('project_access');
  expect((await read()).json().data.users).toEqual(dashboard.json().users.map(({id}:any)=>({id})));
  setUserRoles(member.id,['member']);
  expect((await browser()).statusCode).toBe(403);
  expect((await read()).statusCode).toBe(404);
});

it('publishes browser account switching as user-only and rejects delegated use',async()=>{
  const headers={authorization:'Bearer '+memberToken};
  for(const endpoint_id of ['GET /api/auth/accounts','POST /api/auth/accounts/switch','POST /api/auth/accounts/logout']){
    const detail=await app.inject({url:'/api/agent-docs/apis',query:{endpoint_id},headers});
    expect(detail.json().endpoint).toMatchObject({transport:'user',access:'user'});
    expect((await invocation({endpoint_id})).statusCode).toBe(422);
  }
  const cookie='agentmanager_session='+createSession(member.id);
  const read=await app.inject({url:'/api/auth/accounts',headers:{cookie}});
  expect(read.json()).toEqual({accounts:[]});
  const denied=await app.inject({method:'POST',url:'/api/auth/accounts/switch',headers:{cookie},payload:{user_id:other.id}});
  expect(denied.statusCode).toBe(403);
});

it('batches workspace listings with per-project access and no automation route',async()=>{
  const owner={cookie:'agentmanager_session='+createSession(member.id)};
  const stranger={cookie:'agentmanager_session='+createSession(other.id)};
  for(const family of ['knowledge','skills']){
    const url='/api/'+family+'/workspace';
    const query={project_ids:'fixture,missing',...(family==='knowledge'?{scope:'project',view:'memory'}:{})};
    const response=await app.inject({url,headers:owner,query});
    expect(response.statusCode).toBe(200);
    expect(response.json().projects).toMatchObject([{project_id:'fixture',data:family==='skills'?{groups:expect.any(Array)}:{items:[]}},{project_id:'missing',error:404}]);
    expect(response.json().projects[1]).not.toHaveProperty('data');
    expect((await app.inject({url,query,headers:stranger})).json().projects).toEqual([{project_id:'fixture',error:404},{project_id:'missing',error:404}]);
    for(const project_ids of ['fixture,fixture','fixture,','a,b,c,d,e,f,g,h,i','../x']){
      expect((await app.inject({url,headers:owner,query:{...query,project_ids}})).statusCode).toBe(400);
    }
    const headers={authorization:'Bearer '+memberToken};
    const endpoint_id='GET '+url;
    const detail=await app.inject({url:'/api/agent-docs/apis',query:{endpoint_id},headers});
    expect(detail.json().endpoint).toMatchObject({endpoint_id,access:'user'});
    expect((await app.inject({method:'POST',url:'/api/agent-docs/invoke',headers,payload:{endpoint_id,query}})).statusCode).toBeGreaterThanOrEqual(400);
  }
  const url='/api/knowledge/workspace';
  for(const scope of ['project','private-project']){
    for(const view of ['skill','memory','dreams']){
      const batch=await app.inject({url,headers:owner,query:{project_ids:'fixture',view,scope}});
      const single=await app.inject({url:view==='dreams'?'/api/knowledge/dreams':'/api/knowledge',headers:owner,
        query:{scope,project_id:'fixture',...(view==='dreams'?{view:'summary'}:{kind:view,limit:'50',...(view==='memory'?{preview:'1'}:{})})}});
      expect(batch.json().projects[0].data).toEqual(single.json());
    }
  }
  const drafts=await app.inject({url,headers:owner,query:{project_ids:'fixture',view:'drafts',scope:'project'}});
  expect(drafts.json().projects).toEqual([{project_id:'fixture',data:{drafts:[]}}]);
  saveFeatureLimits('user_id',member.id,{knowledge:'read'});
  const blocked=await app.inject({url,headers:owner,query:{project_ids:'fixture',view:'dreams',scope:'project'}});
  expect(blocked.json().projects).toEqual([{project_id:'fixture',error:403}]);
  // Draft listing follows the single-project recovery rules. A collaborator
  // with project write access is not automatically a recovery manager.
  setProjectToolAccess({projectId:'fixture',userId:other.id,accessLevel:'write',
    canSession:true,canTerminal:false,sessionClients:['claude'],grantedBy:member.id});
  const denied=await app.inject({url,headers:stranger,query:{project_ids:'fixture',view:'drafts',scope:'project'}});
  expect(denied.json().projects).toEqual([{project_id:'fixture',error:403}]);
  const single=await app.inject({url:'/api/knowledge/drafts',headers:stranger,query:{project_id:'fixture',scope:'project'}});
  expect(single.statusCode).toBe(403);
});

it.each(agentDescriptors().map(agent=>agent.id))('reads retained customer call content only as the issuing admin via %s', async agent => {
  const db = getDb();
  const admin = createUser({username:'issuer',password:'fixture-only',role:'admin'});
  const peer = createUser({username:'other-admin',password:'fixture-only',role:'admin'});
  function asAdmin(id:string,user:string) {
    db.prepare("INSERT INTO sessions(id,project_id,task,status,mode,agent_id,cli_type,created_by_user_id) VALUES(?,'fixture','Calls','running','session',?,?,?)")
      .run(id,agent,agent,user);
    return agentDocsLaunch(getSession(id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
  }
  const token = asAdmin('issuer-tab',admin.id);
  const peerToken = asAdmin('other-tab',peer.id);
  db.prepare(`INSERT INTO customer_model_keys(id,issuer,account,binding,token_hash,name,models,created_at,expires_at,daily_limit)
    VALUES('fixture-key',?,'test','test','fixture','test','[]',0,1,10)`).run(admin.id);
  db.prepare(`INSERT INTO customer_model_calls(id,key_id,started_at,ip,model,protocol,stream)
    VALUES(128,'fixture-key',0,'127.0.0.1','fixture','responses',0)`).run();
  const {captureCustomerCall} = await import('../src/services/agents/customer-calls.js');
  const capture = captureCustomerCall('fixture-key',128,{
    instructions:'You are Codex, an agent. Fixture instructions',tools:[{type:'function',name:'fixture_tool'}],authorization:'omit-this-value',
  },performance.now());
  capture.timing.sending({method:'POST',url:'https://example.invalid/v1/responses',headers:{authorization:'omit-this-value'},payload:'{"store":false}'});
  capture.observe({output_text:'Fixture reply'});
  capture.finish('success',200);
  const input = {resource:'customer_key',operation:'call_content',path_params:{id:'fixture-key',call:'128'}};
  const read = (credential:string, call='128') => app.inject({method:'POST',url:'/api/agent-docs/invoke',
    headers:{authorization:'Bearer '+credential},payload:{...input,path_params:{...input.path_params,call}}});
  const client = new Client({name:'customer-call-fixture',version:'1'});
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(base+'/api/agent-docs/mcp'),
      {requestInit:{headers:{authorization:'Bearer '+token}}}));
    const call = (args:object)=>client.callTool({name:'platform_api',arguments:{action:'call',...args}});
    const list = await call({resource:'customer_key',operation:'calls',path_params:{id:'fixture-key'}});
    expect(list.structuredContent).toMatchObject({data:{can_view_content:true,calls:[{id:128,client_agent:'Codex',has_content:true}]}});
    expect(JSON.stringify(list)).not.toContain('Fixture instructions');
    const detail = await call(input);
    expect(detail.structuredContent).toMatchObject({data:{request:expect.stringContaining('fixture_tool'),
      response:expect.stringContaining('Fixture reply'),truncated:false}});
    expect(JSON.stringify(detail)).not.toContain('omit-this-value');
    const forwarded = await call({...input,select:['forwarded']});
    expect(forwarded.structuredContent).toMatchObject({data:{forwarded:{
      method:'POST',headers:[['authorization','[REDACTED]']],payload:'{"store":false}'},truncated:false}});
    const selected = await call({...input,select:['request']});
    expect(selected.structuredContent).toEqual({data:{request:expect.stringContaining('Fixture instructions'),truncated:false}});
    expect(JSON.parse(await python(['call-api'],{...input,select:['response']},token)))
      .toEqual({data:{response:expect.stringContaining('Fixture reply'),truncated:false}});
    const wrongKey = await call({...input,path_params:{id:'other-key',call:'128'}});
    expect(wrongKey.structuredContent).toMatchObject({status_code:404});
    expect(JSON.stringify(wrongKey)).not.toContain('Fixture instructions');
    for (const actor of [memberToken,peerToken]) {
      const rejected = await read(actor);
      expect(rejected.statusCode).toBe(403);
      expect(rejected.body).not.toContain('Fixture');
    }
    expect((await read(token,'invalid')).statusCode).toBe(400);
    db.prepare(`INSERT INTO customer_model_calls(id,key_id,started_at,ip,model,protocol,stream)
      VALUES(129,'fixture-key',0,'127.0.0.1','fixture','responses',0)`).run();
    captureCustomerCall('fixture-key',129,{input:'x'.repeat(70000)},performance.now()).finish('success',200);
    const complete = await call({...input,path_params:{id:'fixture-key',call:'129'},select:['request']});
    expect(complete.structuredContent).toEqual({data:{request:expect.any(String),truncated:false}});
    expect(JSON.parse((complete.structuredContent!.data as {request:string}).request).input).toHaveLength(70000);
    db.prepare("UPDATE customer_call_content SET sealed='invalid' WHERE call_id=128").run();
    expect((await read(token)).statusCode).toBe(409);
    db.prepare('DELETE FROM customer_call_content WHERE call_id=128').run();
    expect((await read(token)).statusCode).toBe(404);
  } finally { await client.close(); }
});

it('issues a customer key only over private transport and revokes it as the current admin', async () => {
  const admin = createUser({username:'customer-admin',password:'fixture-test',role:'admin'});
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('customer-tab','fixture','Keys','running','session','claude',?)").run(admin.id);
  const token = agentDocsLaunch(getSession('customer-tab')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
  const headers = {authorization:'Bearer '+token};
  const invoke = (payload:object)=>app.inject({url:'/api/agent-docs/invoke',method:'POST',headers,payload});
  const {changeUpstreams}=await import('../src/services/agents/api-upstreams.js');
  await changeUpstreams({action:'save_key',name:'fixture',apiKey:'fixture',baseUrl:'https://gateway.invalid/v1',
    fields:{protocol:'responses',models:['fixture']}},admin.id);
  const list = {endpoint_id:'GET /api/agent-management/customer-keys'};
  const inventory = (await invoke(list)).json().data;
  const account = inventory.accounts[0].id;
  expect(inventory.internal_keys).toEqual([]);
  expect(inventory.internal_usage).toEqual([]);
  expect(inventory.keys).toEqual([]);
  expect((await invocation(list)).statusCode).toBe(403);
  const payload = {endpoint_id:'POST /api/agent-management/customer-keys',
    body:{account,name:'customer',models:['fixture'],days:7,daily_limit:10,concurrency_limit:2}};
  expect((await invoke({...payload,request_id:'not-public'})).statusCode).toBe(422);
  const output = join(fixture.dir,'customer.json');
  const receipt = await python(['call-transport','--output',output],payload,token);
  expect(receipt).not.toContain('sk-octo-');
  expect((await stat(output)).mode & 0o777).toBe(0o600);
  const {id,secret} = JSON.parse(await readFile(output,'utf8'));
  expect(secret.startsWith('sk-octo-')).toBe(true);
  const edit={endpoint_id:'PATCH /api/agent-management/customer-keys/:id',path_params:{id},body:{daily_limit:null,daily_token_limit:20000}};
  expect((await invocation({...edit,request_id:'no-edit'})).json().result.status_code).toBe(403);
  expect((await invoke({...edit,request_id:'yes-edit'})).json().result.data).toEqual({ok:true});
  expect((await invoke(list)).json().data.keys[0]).toMatchObject({daily_limit:null,daily_token_limit:20000});
  const calls={endpoint_id:'GET /api/agent-management/customer-keys/:id/calls',path_params:{id},query:{limit:5}};
  expect((await invoke(calls)).json().data).toEqual({calls:[],next_cursor:null,can_view_content:true});
  expect((await invocation(calls)).statusCode).toBe(403);
  const table={...calls,query:{view:'table'}};
  expect((await invoke(table)).json().data).toEqual({calls:[],next_cursor:null,can_view_content:true});
  expect((await invocation(table)).statusCode).toBe(403);
  const clients={endpoint_id:'GET /api/agent-management/customer-keys/:id/clients',path_params:{id}};
  expect((await invoke(clients)).json().data).toEqual({clients:[],unattributed:0});
  expect((await invocation(clients)).statusCode).toBe(403);
  const reveal={endpoint_id:'POST /api/agent-management/customer-keys/:id/reveal',path_params:{id}};
  expect((await invoke({...reveal,request_id:'no-secret'})).statusCode).toBe(422);
  const privateFile=join(fixture.dir,'revealed.json');
  expect((await python(['call-transport','--output',privateFile],reveal,token)).includes(secret)).toBe(false);
  expect(JSON.parse(await readFile(privateFile,'utf8')).secret===secret).toBe(true);
  const remove={endpoint_id:'DELETE /api/agent-management/customer-keys/:id/record',path_params:{id}};
  expect((await invoke({...remove,request_id:'active-key'})).json().result.status_code).toBe(409);
  const revoke = {endpoint_id:'DELETE /api/agent-management/customer-keys/:id',path_params:{id}};
  expect((await invocation({...revoke,request_id:'denied'})).json().result.status_code).toBe(403);
  expect((await invoke({...revoke,request_id:'revoke-key'})).json().result.data.ok).toBe(true);
  const after = (await invoke(list)).json().data;
  expect(after.keys[0].revoked_at).toBeGreaterThan(0);
  expect(after.keys[0].concurrency_limit).toBe(2);
  expect(after.internal_keys).toEqual(inventory.internal_keys);
  expect((await invocation({...remove,request_id:'delete-denied'})).json().result.status_code).toBe(403);
  expect((await invoke({...remove,request_id:'delete-revoked'})).json().result.data.ok).toBe(true);
  expect((await invoke(list)).json().data).toMatchObject({keys:[],internal_keys:inventory.internal_keys});
});

it('discovers unread notifications as the current user and excludes closed agents',async()=>{
  const {putNotification,notificationSession}=await import('../src/services/notifications.js');
  const {removeSessionTabs}=await import('../src/services/session-tabs.js');
  const headers={authorization:'Bearer '+memberToken};
  const search=await app.inject({url:'/api/agent-docs/apis',query:{q:'未读消息',method:'GET'},headers});
  expect(search.json().endpoints[0]).toMatchObject({endpoint_id:'GET /api/notifications',invoke:true});
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES('ended','fixture','Retained','completed','session','claude',?)").run(member.id);
  putNotification(notificationSession('ended')!,{kind:'result',state:'info',source_id:'program:done',title:'完成',body:'运行结果'});
  const list=async()=>(await invocation({resource:'notification',operation:'list',query:{filter:'unread',project_id:'fixture'}})).json().data;
  expect(await list()).toMatchObject({unread:1,notifications:[{session_id:'ended'}]});
  const otherList=await app.inject({url:'/api/notifications?filter=unread',headers:{cookie:'agentmanager_session='+createSession(other.id)}});
  expect(otherList.json()).toMatchObject({unread:0,notifications:[]});
  removeSessionTabs('ended',{userId:member.id,projectId:'fixture'});
  expect(await list()).toMatchObject({unread:0,notifications:[],unread_by_project:{}});
});

it('discovers personal analytics via platform_api without inheriting the upstream administrator scope',async()=>{
 const client=new Client({name:'usage-fixture',version:'1'});
 try{
  await client.connect(new StreamableHTTPClientTransport(new URL(base+'/api/agent-docs/mcp'),{requestInit:{headers:{authorization:'Bearer '+memberToken}}}));
  const call=(args:Record<string,unknown>)=>client.callTool({name:'platform_api',arguments:args});
  for (const query_text of ['Provider 模型组合筛选','agent 全周期','跨币种费用','用量多选','时间点分组','未归属轮次','预估周额度','按来源筛选用量','Agent 引擎归因']) {
    const found=await call({action:'search',query_text,limit:1});
    expect(found.structuredContent).toMatchObject({endpoints:[{endpoint_id:'GET /api/agent-management/upstreams/insights',invoke:true}]});
  }
  const timeline=await call({action:'search',query_text:'agent 轨迹',limit:1});
  expect(timeline.structuredContent).toMatchObject({endpoints:[{endpoint_id:'GET /api/agent-management/upstreams/insights',invoke:true}]});
  const counts=await call({action:'search',query_text:'模型请求次数',limit:1});
  expect(counts.structuredContent).toMatchObject({endpoints:[{endpoint_id:'GET /api/agent-management/upstreams/insights',invoke:true}]});
  const search=await call({action:'search',query_text:'个人用量分析',limit:1});
  expect(search.structuredContent).toMatchObject({endpoints:[{endpoint_id:'GET /api/agent-management/upstreams/insights',invoke:true}]});
  const query={action:'call',resource:'upstream',operation:'insights'};
  const personal=await call({...query,query:{scope:'mine',group:'project',multi:JSON.stringify({model:['a','b']})}});
  expect(personal.structuredContent).toMatchObject({data:{summary:{requests:0},keys:[],groups:[]}});
  expect((await call({...query,query:{scope:'mine',group:'origin',engine:'codex'}})).structuredContent).toMatchObject({data:{groups:[]}});
  expect((await call({...query,query:{scope:'platform',origin:'平台外'}})).isError).toBe(true);
 }finally{await client.close();}
});

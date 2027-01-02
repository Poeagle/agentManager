import {engineAccessRoutes} from '../src/routes/engine-access.js';
import {sessionEnvironmentRoutes} from '../src/routes/session-environments.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import Fastify, { type FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import { mkdir, readFile, readdir, symlink, truncate, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { Client as McpClient } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { authHook, hashApiKey, createSession, createUser, sessionCookieName, setProjectToolAccess } from '../src/auth.js';
import { closeDb, getDb, initDb } from '../src/db/index.js';
import { agentDocsRoutes } from '../src/routes/agent-docs.js';
import { agentRoutes } from '../src/routes/agent.js';
import { codexEnvironmentRoutes } from '../src/routes/codex-environments.js';
import { saveCodexEnvironment } from '../src/services/agents/codex/environments.js';
import { AgentAccountHandoffError, AgentSubmissionError } from '../src/services/agents/submission.js';
import * as environmentTransfer from '../src/services/agents/codex/environment-transfer.js';
import { sessionRoutes } from '../src/routes/sessions.js';
import { workTrackingRoutes } from '../src/routes/work-tracking.js';
import { notificationRoutes } from '../src/routes/notifications.js';
import { settingsRoutes } from '../src/routes/settings.js';
import { skillsRoutes } from '../src/routes/skills.js';
import { sharedKnowledgeRoutes } from '../src/routes/shared-knowledge.js';
import { config } from '../src/config.js';
import { projectRoutes } from '../src/routes/projects.js';
import { scheduledTaskRoutes } from '../src/routes/scheduled-tasks.js';
import { userRoutes } from '../src/routes/users.js';
import * as knowledge from '../src/services/shared-knowledge.js';
import * as channelSession from '../src/services/platform-ai/channel-session.js';
import { receiveMessage } from '../src/services/platform-ai/store.js';
import { installPlatformApiRegistry } from '../src/services/platform-ai/api-registry.js';
import { platformRecordGuidance, platformTurnNotices } from '../src/shared/conversation-context.js';
import { agentDocsLaunch } from '../src/services/agent-docs.js';
import { saveManagedKnowledgeContext, sessionAgentContext, sessionPlatformTools } from '../src/services/agents/session.js';
import { claudeRuntime, ensureClaudeRuntime, releaseClaudeRuntime } from '../src/services/agents/claude/sdk-runtime.js';
import { sealAgentSecret, writeAgentManagement } from '../src/services/agents/management-store.js';
import { createClaudeProvider } from '../src/services/agents/claude/providers.js';
import * as engineBalance from '../src/services/agents/codex/engine-balance.js';
import * as codexControls from '../src/services/agents/codex/controls.js';
import { agentDescriptors, getAgent } from '../src/services/agents/index.js';
import { attachManagedAgent, detachManagedAgent } from '../src/services/agents/host.js';
import { linkConversationInputs } from '../src/services/conversation-input-links.js';
import { broadcastEphemeral, subscribe } from '../src/services/event-store.js';
import type { AgentStreamFrame } from '../src/services/agents/events.js';
import * as history from '../src/services/conversation-reader.js';
import { SEND_GUARD_KEY } from '../src/services/send-guard-policy.js';
import { parseBriefContext } from '../src/shared/conversation-brief.js';
import * as manager from '../src/services/session-manager.js';
import * as scheduler from '../src/services/scheduled-task-runner.js';
import { saveFeatureLimits } from '../src/services/feature-permissions.js';
import { setRoleGrants, setUserRoles } from '../src/services/rbac.js';
import { changeManagedPersonalKnowledgeGrant, getKnowledge } from '../src/services/shared-knowledge.js';
import { createTestDatabase } from './helpers/database.js';

const base = '/api/agent-docs';

it('drops stale execution index signals and respects an external commit during a missing probe',async()=>{
  const {setLiveCodexRuntime,clearLiveCodexRuntime}=await import('../src/services/agents/codex/runtime-signals.js');
  const {default:Database}=await import('better-sqlite3');
  const external=new Database(config.dbPath);
  const headers=header('dev-one');
  const read=async()=> (await app.inject({url:base+'/tabs?view=running&project_id=p',headers})).json();
  let revoke=false;
  vi.spyOn(getAgent('claude').runtime,'read').mockImplementation(async context=>{
    if(context.session.id==='test'){
      if(revoke)external.prepare("UPDATE sessions SET created_by_user_id=? WHERE id='dev-two'").run(other);
      else clearLiveCodexRuntime(native,'index');
    }
    return {state:'idle',source:'fixture',session_id:context.nativeId,observed_at:'2026-12-01T00:00:00Z',last_activity_at:null,reason:''};
  });
  try{
    setLiveCodexRuntime(native,'index','running');
    expect(await read()).toMatchObject({checked_count:3,running_count:0,unknown_count:1});
    revoke=true;
    setLiveCodexRuntime(native,'index','running');
    expect(await read()).toMatchObject({checked_count:2,running_count:0,unknown_count:0});
  } finally {external.close();clearLiveCodexRuntime(native,'index');}
});

it('reads the execution index of both adapters and discards signals on detach',async()=>{
  const {setLiveCodexRuntime,clearLiveCodexRuntime}=await import('../src/services/agents/codex/runtime-signals.js');
  const headers=header('dev-one');
  const read=async()=> (await app.inject({url:base+'/tabs?view=running&project_id=p',headers})).json();
  const probes=['claude','codex'].map(agent=>vi.spyOn(getAgent(agent).runtime,'read').mockRejectedValue(Error('detached')));
  ensureClaudeRuntime(native,process.cwd());
  try {
    setLiveCodexRuntime(native,'index','running');
    expect(await read()).toMatchObject({checked_count:3,unknown_count:0,running_count:1,projects:[{agents:[{tab_id:'dev-two'}]}]});
    setLiveCodexRuntime(native,'index','waiting_for_input');
    expect(await read()).toMatchObject({checked_count:3,unknown_count:0,running_count:0});
    for(const probe of probes)expect(probe).not.toHaveBeenCalled();
  } finally {
    clearLiveCodexRuntime(native,'index');
    releaseClaudeRuntime(native);
  }
  expect(await read()).toMatchObject({checked_count:3,unknown_count:3,running_count:0});
});
const native = '019ff001-8888-7888-8888-888888888888';
let app: FastifyInstance;
let cleanup: () => void;
let owner: string;
let other: string;

function tab(id: string, actor: string, project: string | null = 'p', agent = 'claude') {
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id,native_session_id) VALUES(?,?,?,'running','session',?,?,?)")
    .run(id, project, id, agent, actor, native);
}

function header(id: string) {
  const launch = agentDocsLaunch(manager.getSession(id)!);
  expect(launch?.instructions).toContain('agent-docs');
  const secret = launch!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
  expect(launch!.instructions).not.toContain(secret);
  return { authorization: 'Bearer ' + secret };
}

beforeEach(async () => {
  const db = createTestDatabase();
  cleanup = db.cleanup;
  owner = createUser({ username: 'owner', display_name: 'Owner', password: 'isolated-password', role: 'admin' }).id;
  other = createUser({ username: 'other', password: 'isolated-password', role: 'admin' }).id;
  for (const [id, path] of [['p', db.dir], ['q', db.dir + '/other']]) {
    getDb().prepare('INSERT INTO projects(id,name,path,owner_id) VALUES(?,?,?,?)').run(id, id, path, owner);
  }
  tab('dev-one', owner);
  tab('dev-two', owner, 'p', 'codex');
  tab('test', owner);
  tab('different-owner', other);
  tab('different-project', owner, 'q');
  app = await testApp();
});

async function testApp() {
  const app = Fastify();
  installPlatformApiRegistry(app);
  await app.register(websocket);
  app.addHook('onRequest', authHook);
  await app.register(agentRoutes, { prefix: '/api' });
  await app.register(sessionEnvironmentRoutes,{prefix:'/api'});
  await app.register(sessionRoutes, { prefix: '/api' });
  await app.register(engineAccessRoutes,{prefix:'/api'});await app.register(codexEnvironmentRoutes, { prefix: '/api' });
  await app.register(agentDocsRoutes, { prefix: '/api' });
  await app.register(skillsRoutes, { prefix: '/api' });
  await app.register(sharedKnowledgeRoutes, { prefix: '/api' });
  await app.register(workTrackingRoutes, { prefix: '/api' });
  await app.register(projectRoutes, { prefix: '/api' });
  await app.register(scheduledTaskRoutes, { prefix: '/api' });
  await app.register(userRoutes, { prefix: '/api' });
  await app.register(settingsRoutes, { prefix: '/api' });
  app.get('/api/projects/static-fixture', async () => ({ private_fixture: true }));
  return app.ready();
}

const scheduledClient = `import json, os, sys, urllib.request, urllib.error
base = os.environ["AGENT_MANAGER_COLLABORATION_URL"]
auth = os.environ["AGENT_MANAGER_COLLABORATION_SESSION"]
def request(path, payload=None):
    req = urllib.request.Request(base + path, None if payload is None else json.dumps(payload).encode(),
        {"Authorization": "Bearer " + auth, "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=5) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as error:
        return error.code, {}
`;

async function createApiProgram(program: object, session: string) {
  const parent = dirname(config.dbPath);
  const root = join(parent, 'workspace');
  await mkdir(root, {recursive:true});
  await symlink(root, join(parent,'project-link'), 'dir');
  getDb().prepare('UPDATE projects SET path=? WHERE id=?').run(join(parent,'project-link'),'p');
  const headers = {cookie: sessionCookieName() + '=' + createSession(owner)};
  const created = await app.inject({method:'POST',url:'/api/scheduled-tasks',headers,payload:{
    name:'Usage report', schedule_kind:'daily', schedule_value:'09:00', timezone:'UTC', enabled:false,
    project_id:'p', target_type:'existing', target_session_id:session, program,
  }});
  expect(created.statusCode,created.body).toBe(200);
  return {url:'/api/scheduled-tasks/' + created.json().task.id, headers};
}

async function runApiProgram(program: object, session: string) {
  const {url,headers} = await createApiProgram(program, session);
  const run = await app.inject({method:'POST',url:url+'/run',headers});
  const detail = (await app.inject({url:url+'/runs?run_id='+run.json().run.id,headers})).json().runs[0];
  expect(run.statusCode, detail.stderr || run.body).toBe(200);
  return detail;
}

it.each(['dev-one','dev-two'])('delegates only live scheduled program API requests for %s', async session => {
  const address = await app.listen({host:'127.0.0.1',port:0});
  const previous = config.port;
  config.port = Number(new URL(address).port);
  let credential: string | undefined;
  app.server.prependListener('request',req=>{
    if (req.url === base+'/invoke') credential = req.headers.authorization;
  });
  try {
    const detail = await runApiProgram({runtime:'python',platform_api:true,source:scheduledClient+`
assert request("/projects")[0] == 401
assert request("/apis?q=usage")[0] == 200
assert request("/invoke", {"endpoint_id":"GET /api/codex/environments/:id/config-files"})[0] == 422
status, result = request("/invoke", {"endpoint_id":"GET /api/codex/environments/:id/insights",
    "path_params":{"id":"native"}, "query":{"granularity":"hour","from":"2026-12-01","to":"2026-12-01"}})
assert status == 200 and "rows" in result["data"]["usage"], status
print(auth, file=sys.stderr)
print("Usage report")`},session);
    expect(detail.result.summary).toBe('Usage report');
    expect(detail.stderr.trim()).toBe('[redacted]');
    expect(!!credential).toBe(true);
    expect(JSON.stringify(detail).includes(credential!.slice(7))).toBe(false);
    expect((await app.inject({url:base+'/apis?q=usage',headers:{authorization:credential!}})).statusCode).toBe(401);
  } finally { config.port = previous; }
});

it('revokes the program credential immediately when stopped', async () => {
  const {url,headers} = await createApiProgram({runtime:'python',platform_api:true,timeout:10,
    source:scheduledClient+'\nimport time\nassert request("/apis?q=usage")[0] == 200\ntime.sleep(9)'},'dev-one');
  const address = await app.listen({host:'127.0.0.1',port:0});
  const previous = config.port;
  config.port = Number(new URL(address).port);
  let authorization: string | undefined;
  app.server.prependListener('request',(req,res)=>{
    if (req.url === base+'/apis?q=usage') res.on('finish',()=>{
      if (res.statusCode === 200) authorization = req.headers.authorization;
    });
  });
  try {
    const launched = await app.inject({method:'POST',url:url+'/run?background=true',headers});
    const run_id = launched.json().run.id;
    try {
      await vi.waitFor(()=>expect(!!authorization).toBe(true),{timeout:4000});
    } finally {
      await app.inject({method:'POST',url:url+'/stop',headers,payload:{run_id}});
      await vi.waitFor(async()=>{
        const result = await app.inject({url:url+'/runs?run_id='+run_id,headers});
        expect(result.json().runs[0].status).toBe('stopped');
      },{timeout:4000});
    }
    expect((await app.inject({url:base+'/apis?q=usage',headers:{authorization:authorization!}})).statusCode).toBe(401);
  } finally { config.port = previous; }
});

it('limits delegated writes to the current role and reuses the original receipt', async () => {
  const address = await app.listen({host:'127.0.0.1',port:0});
  const previous = config.port;
  config.port = Number(new URL(address).port);
  getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(owner);
  getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('scheduled-member','Scheduled member')").run();
  setRoleGrants('scheduled-member', {agent_api:'write',settings:'write'});
  setUserRoles(owner, ['scheduled-member']);
  app.server.prependListener('request',(req,res)=>{
    if (req.url === base+'/apis?q=settings') res.on('finish',()=>{
      setRoleGrants('scheduled-member',{agent_api:'write',settings:'read'});
    });
  });
  try {
    const detail = await runApiProgram({runtime:'python',platform_api:true,source:scheduledClient+`
put = {"endpoint_id":"PUT /api/settings","body":{"settings":{"app_font_family":"Scheduled font"}}}
assert request("/invoke", put)[0] == 400
put["request_id"] = "scheduled-font"
first = request("/invoke", put)[1]
assert first["result"]["status"] == "responded"
assert request("/invoke", put)[1] == first
assert request("/apis?q=settings")[0] == 200
put["request_id"] = "scheduled-revoked"
put["body"]["settings"]["app_font_family"] = "Denied font"
assert request("/invoke", put)[1]["result"]["status_code"] == 403
assert request("/invoke", {"endpoint_id":"GET /api/users"})[0] == 404
print(request("/invoke", {"endpoint_id":"GET /api/settings"})[1]["data"]["settings"]["app_font_family"])`},'dev-one');
    expect(detail.result.summary).toBe('Scheduled font');
  } finally { config.port = previous; }
});

it('prevents external API keys from turning their grants into the full owner identity', async () => {
  const key='amk_'+Buffer.alloc(32,7).toString('base64url');
  getDb().prepare('INSERT INTO api_keys(id,user_id,name,token_hash,grants,created_at,expires_at) VALUES(?,?,?,?,?,?,?)')
    .run('key',owner,'fixture',hashApiKey(key),JSON.stringify({agent_api:'write'}),new Date().toISOString(),new Date(Date.now()+3600000).toISOString());
  const headers = {authorization:'Bearer '+key};
  const program = {runtime:'workflow',steps:[{runtime:'python',name:'Check',source:'print(1)',platform_api:true}]};
  const payload = {name:'Test',project_id:'p',target_type:'existing',target_session_id:'dev-one',enabled:false,program};
  const url = '/api/scheduled-tasks';
  expect((await app.inject({method:'POST',url,headers,payload})).statusCode).toBe(403);
  const saved = await app.inject({method:'POST',url,headers:{cookie:sessionCookieName()+'='+createSession(owner)},payload});
  expect(saved.statusCode,saved.body).toBe(200);
  const path = url+'/'+saved.json().task.id;
  expect((await app.inject({method:'PATCH',url:path,headers,payload:{enabled:true}})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url:path+'/run',headers})).statusCode).toBe(403);
});

it('rechecks the owner during a workflow and does not pass authorization to the next program', async () => {
  const address = await app.listen({host:'127.0.0.1',port:0});
  const previous = config.port;
  config.port = Number(new URL(address).port);
  app.server.prependListener('request',(req,res)=>{
    if (req.url === base+'/invoke') res.on('finish',()=>{
      getDb().prepare('UPDATE users SET disabled=0 WHERE id=?').run(owner);
    });
    if (req.url === base+'/apis?q=usage') res.on('finish',()=>{
      getDb().prepare('UPDATE users SET disabled=1 WHERE id=?').run(owner);
    });
  });
  try {
    const detail = await runApiProgram({runtime:'workflow',steps:[
      {runtime:'python',name:'Collect',platform_api:true,source:scheduledClient+`
print(json.dumps([request("/apis?q=usage")[0], request("/invoke", {"endpoint_id":"GET /api/projects"})[0]]))`},
      {runtime:'python',name:'Check',source:'import os,sys; assert "AGENT_MANAGER_COLLABORATION_SESSION" not in os.environ; print(sys.stdin.read())'},
    ]},'dev-one');
    expect(JSON.parse(detail.result.steps[1].output.stdout)).toEqual([200,403]);
  } finally { config.port = previous; }
});

function mcpClients(address: string) {
  const clients: McpClient[] = [];
  return {
    async connect(id: string) {
      const client = new McpClient({ name: 'tab-mcp-fixture', version: '1' });
      clients.push(client);
      await client.connect(new StreamableHTTPClientTransport(new URL(`${address}${base}/mcp`), { requestInit: { headers: header(id) } }));
      return client;
    },
    async close() { await Promise.all(clients.map(client => client.close())); },
  };
}

const feedbackEntry = {
  title: 'Validation instructions omitted the fixture',
  category: 'skill',
  impact: 'The delivery gate stopped the release until the fixture was restored.',
  trigger: 'guidance_mismatch',
  task: 'Check the documented behavior',
  reference: 'Fixture Skill, validation step',
  expected: 'The documented check succeeds',
  observed: 'Isolated error marker',
  attempts: 'Followed the steps, then installed the missing fixture',
  outcome: 'resolved',
  verification: 'The same check passed with the fixture installed',
  improvement: 'Document the fixture requirement',
};

const scrollbarClue = {
  happened: '用户反复提醒 Skill 弹窗外层不应滚动，随后已补回归。',
  impact: '同一要求要重复提出，布局多次返工。',
  evidence: '2026-12-17 提交 2cfe6fa6，三个入口外层溢出均为 0 px。',
};

it('discovers feedback over MCP and reviews resolved and repeated clues with the original ownership and revision', async () => {
  const member = createUser({ username: 'limited-feedback', password: 'isolated-password' }).id;
  setProjectToolAccess({ projectId: 'p', userId: member, canSession: true, canTerminal: false,
    sessionClients: ['claude'], grantedBy: owner });
  saveFeatureLimits('user_id', member, { feedback: 'read' });
  tab('feedback-limited', member);
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const [codex, claude, otherUser, limited] = await Promise.all(
      ['dev-two', 'dev-one', 'different-owner', 'feedback-limited'].map(clients.connect));
    const definition = (await codex.listTools()).tools.find(tool => tool.name === 'feedback');
    expect(definition?.inputSchema.properties).toMatchObject({
      happened: { type: 'string' }, impact: { type: 'string' }, evidence: { type: 'string' },
    });
    expect((await claude.listTools()).tools).toContainEqual(definition);
    const instructions = agentDocsLaunch(manager.getSession('feedback-limited')!)!.instructions;
    expect(instructions).toContain('用户授权');
    expect(instructions).not.toContain('superAgent');
    expect(instructions).not.toContain('feedback.record');
    expect(platformTurnNotices(instructions).join('\n')).toContain('mermaid');
    const call = (client: McpClient, action: string, args: object) =>
      client.callTool({ name: 'feedback', arguments: { action, ...args } });
    const { evidence: _evidence, ...withoutEvidence } = scrollbarClue;
    expect(await call(codex, 'record', withoutEvidence)).toMatchObject({
      isError: true, structuredContent: { status_code: 400, fields: ['evidence'] },
    });
    expect(await call(codex, 'record', { ...scrollbarClue, evidence: '  ' })).toMatchObject({
      isError: true, structuredContent: { status_code: 400, fields: ['evidence'] },
    });
    expect(await call(limited, 'record', scrollbarClue)).toMatchObject({ isError: true, structuredContent: { status_code: 403 } });
    expect((await call(codex, 'list', {})).structuredContent).toEqual({ records: [], next_before: null });

    const receipt = await call(codex, 'record', scrollbarClue);
    expect(receipt).toMatchObject({ structuredContent: { record: {
      title: scrollbarClue.happened, project_id: 'p', user_id: owner, tab_id: 'dev-two',
    } } });
    const { id, revision } = (receipt.structuredContent!.record as { id: string; revision: string });
    expect(await call(codex, 'record', scrollbarClue)).toEqual(receipt);
    expect(await codex.callTool({name:'platform_api',arguments:{action:'invoke_tool',tool:'feedback',arguments:{action:'list'}}}))
      .toMatchObject({isError:true,structuredContent:{status_code:400,fields:['tool']}});
    const repeated = await call(codex, 'record', { ...scrollbarClue, request_id: 'another-occurrence' });
    expect(repeated).toMatchObject({ structuredContent: { record: { id: expect.not.stringMatching(id) } } });
    const toolGap = await call(claude, 'record', {
      happened: '首次发现交付工具在摘要包含两个附件时只返回第一个链接。',
      impact: '已生成的接入指南无法通过工具返回的回执打开。',
      evidence: '隔离回放中两个文件均存在，双附件回执只有一个链接。',
    });
    expect(toolGap).toMatchObject({ structuredContent: { record: { tab_id: 'dev-one' } } });
    const page = await call(claude, 'list', {});
    expect(page.structuredContent?.records).toHaveLength(3);
    const detail = await call(claude, 'read', { record_id: id });
    const markdown = String(detail.structuredContent?.content);
    for (const field of Object.values(scrollbarClue)) expect(markdown).toContain(field);
    expect(markdown).not.toMatch(/改进范围|改进线索|预期与实际/);
    const card = await app.inject({ url: '/api/sessions/dev-two/feedback',
      headers: { cookie: sessionCookieName() + '=' + createSession(owner) }, query: { record_id: id } });
    expect(card.json()).toEqual(detail.structuredContent);
    expect(await call(otherUser, 'read', { record_id: id })).toMatchObject({
      isError: true, structuredContent: { status_code: 404 },
    });

    const entry = {
      ...feedbackEntry, title: 'Skill 弹窗外层滚动验收', category: 'workflow',
      expected: '三个入口的外层溢出均为 0 px', observed: scrollbarClue.evidence,
    };
    const upgrade = { record_id: id, base_revision: revision, entry };
    expect(await call(otherUser, 'record', upgrade)).toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    const amended = await call(claude, 'record', upgrade);
    expect(amended).toMatchObject({ structuredContent: { record: {
      id, tab_id: 'dev-two', user_id: owner, category: 'workflow', revision: expect.not.stringMatching(revision),
    } } });
    expect((await call(codex, 'read', { record_id: id })).structuredContent?.content).toContain(entry.expected);
    expect(await call(claude, 'record', { ...upgrade, entry: { ...entry, expected: 'stale' } }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 409 } });
    expect(await call(claude, 'delete', { record_id: id, base_revision: revision }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 409 } });
  } finally { await clients.close(); }
});

it('records, retries and revises a flat Markdown file, then supports an explicit MCP or Python review', async () => {
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const clients = mcpClients(address);
  vi.setSystemTime(new Date('2026-12-04T09:32:15.000Z'));
  try {
    const client = await clients.connect('dev-two');
    const call = (action: string, args: object) => client.callTool({name:'feedback',arguments:{action,...args}});
    const listed = (await client.listTools()).tools.find(tool=>tool.name==='feedback')!;
    expect(listed.description).toContain('Delete only with authorization');
    const feedbackTool = (await client.callTool({ name:'platform_api', arguments:{
      action:'describe_tool', tool:'feedback', tool_action:'record',
    }})).structuredContent as unknown as typeof listed;
    expect(listed.inputSchema.properties?.limit).toMatchObject({ description: expect.stringContaining('1–20') });
    expect(feedbackTool?.description).toContain('Fix within scope and verify now');
    expect(feedbackTool?.description).toContain('A verified fix rarely needs a duplicate report');
    expect(feedbackTool?.inputSchema.properties?.review).toMatchObject({properties:{status:{enum:['passed','recurred','pending']}}});
    expect(await call('list', { limit: 21 })).toMatchObject({
      isError: true, structuredContent: { status_code: 400, fields: ['limit'] },
    });
    const input = { request_id: 'fixture-feedback', entry: feedbackEntry };
    const [first, retry] = await Promise.all([call('record', input), call('record', input)]);
    expect(first).toEqual(retry);
    const record = (first.structuredContent as {record: { id: string; filename: string; revision: string }}).record;
    expect(record).toMatchObject({ project_id: 'p', user_id: owner, tab_id: 'dev-two',
      filename: expect.stringMatching(new RegExp('^p_' + owner + '_dev-two_\\d{8}T\\d{6}Z\\.md$')) });
    const folder = join(dirname(config.dbPath), 'agent-feedback');
    expect(await readdir(folder)).toEqual([record.filename]);
    const markdown = await readFile(join(folder, record.filename), 'utf8');
    expect(markdown).toContain(feedbackEntry.observed);
    expect(markdown).toContain('## 尝试与结果');

    const update = { ...input, base_revision: record.revision, entry: { ...feedbackEntry, verification: 'Fresh worktree now verified' } };
    const amended = await call('record', update);
    expect(amended.structuredContent).toMatchObject({ record: { id: record.id, filename: record.filename,
      revision: expect.not.stringMatching(record.revision) } });
    expect(await call('record', update)).toEqual(amended);
    expect(await call('record', { ...update, entry: { ...feedbackEntry, verification: 'Stale writer' } }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 409 } });
    expect(await readdir(folder)).toEqual([record.filename]);

    // Previously recorded content does not appear in launch context or the published knowledge search.
    for (const [agentId, instructions] of [
      ['dev-one', 'platformToolInstructions'],
      ['dev-two', 'platformSkillInstructions'],
    ] as const) {
      const context = await sessionPlatformTools(manager.getSession(agentId)!);
      expect(context[instructions]).toContain('feedback.record');
      expect(context[instructions]).toContain('删除须经用户授权');
      expect(context[instructions]).toContain('仅在用户明确要求或用户配置的整理任务中按授权读取反馈');
      expect(context[instructions]).not.toMatch(/每日整理|前一天的反馈|立即报告确实无法排除的外部阻塞/);
      expect(context[instructions]).not.toContain(feedbackEntry.observed);
    }
    expect((await app.inject({ url: base + '/knowledge', headers: header('dev-two') })).json().items).toEqual([]);

    const second = await call('record', { ...input, request_id: 'independent-issue' });
    expect(second.structuredContent).toMatchObject({ record: { filename: record.filename.replace(/\.md$/, '_02.md') } });
    const page = await call('list', { project_id: 'p', tab_id: 'dev-two', user_id: owner, limit: 1 });
    expect(page.structuredContent).toMatchObject({ records: [expect.objectContaining({ title: feedbackEntry.title })],
      next_before: expect.any(Number) });
    expect((await call('list', { project_id: 'p', before: page.structuredContent!.next_before, limit: 1 })).structuredContent)
      .toMatchObject({ records: [expect.objectContaining({ id: record.id })], next_before: null });
    expect((await call('list', { to: '2000-01-01' })).structuredContent).toMatchObject({ records: [] });
    expect((await call('read', { record_id: record.id })).structuredContent).toMatchObject({ content: expect.stringContaining('Fresh worktree now verified') });

    const script = fileURLToPath(new URL('../src/data/agent-skills/agent-docs/scripts/platform_api.py', import.meta.url));
    const env = { ...process.env, AGENT_MANAGER_COLLABORATION_URL: address + base,
      AGENT_MANAGER_COLLABORATION_SESSION: header('dev-two').authorization.slice('Bearer '.length) };
    const python = async (...args: string[]) => JSON.parse((await promisify(execFile)('python3', [script, ...args], { env, timeout: 5000 })).stdout);
    expect(await python('list-feedback', '--project-id', 'p', '--limit', '1')).toEqual(page.structuredContent);
    expect(await python('list-feedback', '--state', 'resolved', '--limit', '1')).toEqual(page.structuredContent);
    expect(await python('list-feedback', '--project-id', 'p', '--time-field', 'updated_at', '--limit', '1')).toEqual(page.structuredContent);
    expect(await python('read-feedback', record.id)).toMatchObject({ content: expect.stringContaining('Fresh worktree now verified') });
    const pythonWrite = (args: object) => new Promise<string>((resolve, reject) => {
      const child = execFile('python3', [script, 'record-feedback'], { env, timeout: 5000 },
        (error, output) => error ? reject(error) : resolve(output));
      child.stdin!.end(JSON.stringify(args));
    });
    expect(JSON.parse(await pythonWrite(update))).toEqual(amended.structuredContent);

    expect(await call('delete', { record_id: record.id, base_revision: record.revision }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 409 } });
    const current = (amended.structuredContent as { record: { revision: string } }).record.revision;
    expect(await python('delete-feedback', record.id, '--base-revision', current)).toEqual({ deleted: true, record_id: record.id });
    expect(await call('read', { record_id: record.id })).toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    expect(await readdir(folder)).toEqual([record.filename.replace(/\.md$/, '_02.md')]);
    expect(getDb().prepare('SELECT id FROM agent_feedback WHERE id=?').get(record.id)).toBeUndefined();
    const afterDeletion = await call('record', { ...input, request_id: 'after-deletion' });
    expect(afterDeletion.structuredContent).toMatchObject({ record: { filename: record.filename } });
    expect((await call('list', { project_id: 'p' })).structuredContent).toMatchObject({ records: [
      expect.objectContaining({ filename: record.filename }), expect.objectContaining({ filename: record.filename.replace(/\.md$/, '_02.md') }),
    ] });
    const secondRecord = (second.structuredContent as { record: { id: string; revision: string } }).record;
    expect(await call('delete', { record_id: secondRecord.id })).toMatchObject({
      isError: true, structuredContent: { status_code: 400, fields: ['base_revision'] },
    });
    // Resume the same delete after the pending marker committed and cleanup was interrupted.
    getDb().prepare('UPDATE agent_feedback SET published=-1 WHERE id=?').run(secondRecord.id);
    expect((await call('delete', { record_id: secondRecord.id, base_revision: secondRecord.revision })).structuredContent)
      .toEqual({ deleted: true, record_id: secondRecord.id });
    expect(await readdir(folder)).toEqual([record.filename]);

    for (const q of ['反馈交付卡点', '反馈流程缺口', '对照产品缺陷与流程缺口 反馈交付返工']) {
      const recordCatalog = await app.inject({ url: base + '/apis', headers: header('dev-two'), query: { q, method:'POST' } });
      expect(recordCatalog.json().endpoints[0], q).toMatchObject({endpoint_id: 'POST ' + base + '/feedback'});
    }
    const dispatcher = await app.inject({ url: base + '/apis', headers: header('dev-two'),
      query: { endpoint_id: 'POST ' + base + '/mcp' } });
    expect(dispatcher.json().endpoint.description).toContain('Call feedback directly with the record action and happened, impact and evidence');
    expect(dispatcher.json().endpoint.description).toContain('invoke_tool');
    const catalog = await app.inject({ url: base + '/apis', headers: header('dev-two'), query: { q: '整理失败经验' } });
    expect(catalog.json().endpoints).toEqual(expect.arrayContaining([expect.objectContaining({ endpoint_id: 'GET ' + base + '/feedback' })]));
    const deleteCatalog = await app.inject({ url: base + '/apis', headers: header('dev-two'), query: { q: '删除失败记录',method:'POST' } });
    expect(deleteCatalog.json().endpoints).toEqual(expect.arrayContaining([expect.objectContaining({
      endpoint_id: 'POST ' + base + '/feedback/:id/delete', access: 'tab',
    })]));
    const playbook = await client.callTool({ name: 'skill', arguments: { action: 'read', source: 'builtin', skill_id: 'agent-docs',
      file: 'references/agent-feedback.md' } });
    expect(playbook.structuredContent?.content).toContain('feedback.list');
    expect(playbook.structuredContent?.content).toContain('两份链接并完成交付。没有其他改进证据时省略反馈');
    expect(playbook.structuredContent?.content).toContain('首次发现交付工具输入两份已生成的附件');
    expect(playbook.structuredContent?.content).toContain('已解决且验证充分时通常无需另报');
    expect(playbook.structuredContent?.content).toContain('创建时间');
    expect(playbook.structuredContent?.content).toContain('next_before');
    expect(playbook.structuredContent?.content).not.toMatch(/每日整理|日常定时整理|前一个自然日|不可抗力，立即提出/);
    expect(playbook.structuredContent?.content).toContain('{"action":"read","record_id":"RECORD_ID","scope":"mine"}');
    expect(playbook.structuredContent?.content).toContain('{"action":"delete","record_id":"RECORD_ID","base_revision":"REVISION"}');
    const clue = JSON.parse(await pythonWrite(scrollbarClue)).record;
    expect((await call('record', scrollbarClue)).structuredContent).toEqual({ record: clue });
    expect(await python('read-feedback', clue.id)).toMatchObject({ content: expect.stringContaining(scrollbarClue.evidence) });
  } finally { vi.useRealTimers(); await clients.close(); }
});

it('requires material impact, updates the original card across tasks and filters by the scheduled local day', async () => {
  const write = (source: string, payload: object) => app.inject({ method: 'POST', url: base + '/feedback', headers: header(source), payload });
  const browser = (id: string, user: string, query = {}) => app.inject({ url: '/api/sessions/' + id + '/feedback',
    headers: { cookie: sessionCookieName() + '=' + createSession(user) }, query });
  const { category, impact, ...oldEntry } = feedbackEntry;
  expect((await write('dev-one', { request_id: 'small-issue', entry: oldEntry })).statusCode).toBe(400);
  expect((await write('dev-one', { request_id: 'unsupported-category', entry: { ...feedbackEntry, category: 'product' } })).statusCode).toBe(400);

  vi.useFakeTimers({ toFake: ['Date'] });
  let record: { id: string; revision: string };
  try {
    vi.setSystemTime(new Date('2026-12-09T16:00:00.000Z'));
    const response = await write('dev-one', { request_id: 'same-cause', entry: { ...feedbackEntry, source_message_id: 'first-source' } });
    expect(response.statusCode, response.body).toBe(200);
    record = response.json().record;
    vi.setSystemTime(new Date('2026-12-10T16:00:00.000Z'));
    expect((await write('dev-one', { request_id: 'next-day', entry: feedbackEntry })).statusCode).toBe(200);
    const day = await app.inject({ url: base + '/feedback', headers: header('dev-two'),
      query: { from: '2026-12-10T00:00:00+08:00', to: '2026-12-11T00:00:00+08:00' } });
    expect(day.json().records).toEqual([expect.objectContaining({ id: record.id, category })]);
  } finally {
    vi.useRealTimers();
  }

  const update = { record_id: record.id, base_revision: record.revision,
    entry: { ...feedbackEntry, improvement: 'Add a clean install gate', source_message_id: 'later-source' } };
  expect((await write('different-owner', update)).statusCode).toBe(404);
  const amended = await write('dev-two', update);
  expect(amended.json()).toMatchObject({ record: { id: record.id, tab_id: 'dev-one', revision: expect.not.stringMatching(record.revision) } });
  expect((await write('dev-two', update)).json()).toEqual(amended.json());
  expect((await write('dev-two', { ...update, entry: feedbackEntry })).statusCode).toBe(409);

  const cards = await browser('dev-one', owner);
  expect(cards.json().records).toEqual([expect.objectContaining({ title: feedbackEntry.title }), expect.objectContaining({ id: record.id })]);
  const detail = await browser('dev-one', owner, { record_id: record.id });
  expect(detail.json().content).toContain(impact);
  expect(detail.json().content).toContain('Add a clean install gate');
  expect(detail.json().content).toContain('first-source');
  expect(detail.json().content).not.toContain('later-source');
  expect((await browser('dev-one', other, { record_id: record.id })).statusCode).toBe(404);
  expect((await browser('dev-one', owner, { native_id: 'stale-native' })).statusCode).toBe(404);
  expect((await browser('dev-two', owner)).json().records).toEqual([]);
  const removed = await app.inject({ method: 'POST', url: base + '/feedback/' + record.id + '/delete', headers: header('dev-two'),
    payload: { base_revision: amended.json().record.revision } });
  expect(removed.json().deleted).toBe(true);
  expect((await browser('dev-one', owner, { record_id: record.id })).statusCode).toBe(404);
  getDb().prepare("UPDATE sessions SET native_session_id='replacement' WHERE id='dev-one'").run();
  expect((await browser('dev-one', owner)).json().records).toEqual([]);
});

it('filters feedback by last change across days without moving retries or the creation window', async () => {
  const url = base + '/feedback';
  const write = async (tabId: string, payload: object) => {
    const response = await app.inject({ method: 'POST', url, headers: header(tabId), payload });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().record;
  };
  vi.setSystemTime(new Date('2026-12-10T02:00:00Z'));
  const first = await write('dev-one', { request_id: 'old-feedback', entry: feedbackEntry });
  vi.setSystemTime(new Date('2026-12-11T16:00:00Z'));
  const update = { record_id: first.id, base_revision: first.revision, entry: { ...feedbackEntry, observed: 'New evidence' } };
  const changed = await write('dev-two', update);
  vi.setSystemTime(new Date('2026-12-12T16:00:00Z'));
  expect(await write('dev-two', update)).toEqual(changed);
  await write('dev-two', { request_id: 'end', entry: feedbackEntry });
  const window = { from: '2026-12-12T00:00:00+08:00', to: '2026-12-13T00:00:00+08:00' };
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const client = await clients.connect('dev-two');
    const list = (fields: object) => client.callTool({name:'feedback',arguments:{action:'list',...window,...fields}});
    expect((await list({})).structuredContent).toMatchObject({ records: [] });
    expect((await list({ time_field: 'updated_at' })).structuredContent).toMatchObject({ records: [{
      id: first.id, created_at: first.created_at, updated_at: '2026-12-11T16:00:00.000Z', revision: changed.revision }] });
    expect((await list({ time_field: 'invalid' })).isError).toBe(true);
  } finally { await clients.close(); }
});

it('enforces profile, project, shared-context and write permissions when reviewing Agent feedback', async () => {
  const reader = createUser({ username: 'feedback-reader', password: 'isolated-password' }).id;
  const allow = (canSession: boolean) => setProjectToolAccess({ projectId: 'p', userId: reader, canSession, canTerminal: false,
    sessionClients: ['claude'], grantedBy: owner });
  allow(true);
  tab('feedback-member', reader);
  const write = (id: string, request_id: string, extra = {}) => app.inject({ method: 'POST', url: base + '/feedback',
    headers: header(id), payload: { request_id, entry: feedbackEntry, ...extra } });
  const read = (id: string, path = '', query = {}) => app.inject({ url: base + '/feedback' + path, headers: header(id), query });
  const own = (await write('feedback-member', 'own')).json().record;
  const admin = (await write('dev-one', 'admin')).json().record;
  expect(own).toMatchObject({ user_id: reader, project_id: 'p' });
  expect(admin).toMatchObject({ user_id: owner, project_id: 'p' });
  expect((await read('feedback-member')).json().records.map((r: { id: string }) => r.id)).toEqual([own.id]);
  expect((await read('feedback-member', '/' + admin.id)).statusCode).toBe(404);
  const remove = (id: string, record: {id: string; revision: string}) => app.inject({ method: 'POST',
    url: base + '/feedback/' + record.id + '/delete', headers: header(id), payload: {base_revision: record.revision} });
  expect((await remove('feedback-member', admin)).statusCode).toBe(404);
  expect((await remove('dev-two', own)).statusCode).toBe(404);

  expect((await read('feedback-member', '', { scope: 'platform' })).statusCode).toBe(403);
  expect((await read('dev-two', '', { scope: 'platform', user_id: reader })).json().records).toMatchObject([{ id: own.id }]);
  expect((await write('feedback-member', 'spoof', { project_id: 'q' })).statusCode).toBe(400);
  expect((await app.inject({ url: base + '/feedback/' + admin.id })).statusCode).toBe(401);

  getDb().prepare("INSERT INTO session_user_access(session_id,user_id,level) VALUES('test',?,'read')").run(reader);
  expect((await read('test')).statusCode).toBe(403);
  expect((await remove('test', admin)).statusCode).toBe(403);
  getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('feedback-reader','Feedback reader')").run();
  setRoleGrants('feedback-reader', { agent_api: 'read' });
  setUserRoles(reader, ['feedback-reader']);
  const readOnly = await sessionPlatformTools(manager.getSession('feedback-member')!);
  const instructions = readOnly.platformToolInstructions ?? readOnly.platformSkillInstructions;
  expect(instructions).toContain('target_session_id');
  expect(instructions).not.toMatch(/agents\.send|feedback\.record|memory\.purge/);
  expect((await write('feedback-member', 'read-only')).statusCode).toBe(403);
  expect((await remove('feedback-member', own)).statusCode).toBe(403);
  const revokedCredential = header('feedback-member');
  allow(false);
  expect((await app.inject({ url: base + '/feedback/' + own.id, headers: revokedCredential })).statusCode).toBe(401);
});

it('upgrades v38 feedback and preserves Channels review, ownership and revision checks', async () => {
  for (const [id, actor] of [['manager-feedback', owner], ['other-manager-feedback', other]]) {
    tab(id, actor, null, 'codex');
    const received = receiveMessage({ userId: actor, channelId: null, chatId: 'manager:' + id,
      messageId: 'fixture-feedback', externalUserId: actor, content: '核对反馈删除' });
    getDb().prepare('UPDATE platform_ai_conversations SET session_id=? WHERE id=?').run(id, received.conversation_id);
  }
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const clients = mcpClients(address);
  try {
    const ownerClient = await clients.connect('manager-feedback');
    const otherClient = await clients.connect('other-manager-feedback');
    const feedback = (client: McpClient, action: string, args: object) =>
      client.callTool({ name: 'feedback', arguments: { action, ...args } });
    const input = { request_id: 'manager-feedback-audit', entry: feedbackEntry };
    const created = await feedback(ownerClient, 'record', input);
    const { id, revision, filename } = (created.structuredContent as {
      record: { id: string; revision: string; filename: string };
    }).record;
    expect(created.structuredContent).toMatchObject({ record: { project_id: null, user_id: owner, tab_id: 'manager-feedback' } });
    const updated = await feedback(ownerClient, 'record', {
      ...input, base_revision: revision, entry: { ...feedbackEntry, verification: 'Latest manager evidence' },
    });
    const current = (updated.structuredContent as { record: { revision: string } }).record.revision;
    expect(current).not.toEqual(revision);
    const scope = { scope: 'mine', project_id: 'none', tab_id: 'manager-feedback' };
    const day = { scope: 'mine', from: '2026-12-11T00:00:00+08:00', to: '2026-12-12T00:00:00+08:00', limit: 1 };
    const folder = join(dirname(config.dbPath), 'agent-feedback');
    const createRecord = async (client: McpClient, request_id: string) => {
      const result = await feedback(client, 'record', { ...input, request_id });
      expect(result.isError).toBeFalsy();
      return (result.structuredContent as { record: { id: string; filename: string } }).record;
    };
    const start = await createRecord(ownerClient, 'inclusive-start');
    const end = await createRecord(ownerClient, 'exclusive-end');
    const foreign = await createRecord(otherClient, 'foreign-record');
    const db = getDb();
    const date = db.prepare('UPDATE agent_feedback SET created_at=? WHERE id=?');
    date.run('2026-12-10T16:00:00.000Z', start.id);
    date.run('2026-12-11T16:00:00.000Z', end.id);
    date.run('2026-12-11T01:00:00.000Z', id);
    date.run('2026-12-11T01:00:00.000Z', foreign.id);

    // Affected v38 installations already had the feedback table and bodies.
    db.exec(`DROP INDEX IF EXISTS idx_agent_feedback_conversation;
      ALTER TABLE agent_feedback DROP COLUMN native_id;
      ALTER TABLE agent_feedback DROP COLUMN updated_at;
      PRAGMA user_version=38;`);
    closeDb();
    await initDb();
    const page = await feedback(ownerClient, 'list', day);
    expect(page).toMatchObject({ structuredContent: { records: [{ id: start.id, user_id: owner, updated_at: '2026-12-10T16:00:00.000Z' }], next_before: expect.any(Number) } });
    expect(await feedback(ownerClient, 'list', { ...day, before: page.structuredContent!.next_before }))
      .toMatchObject({ structuredContent: { records: [{ id, revision: current }], next_before: null } });
    expect(await feedback(otherClient, 'read', { scope: 'mine', record_id: id }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    expect(await feedback(otherClient, 'list', day))
      .toMatchObject({ structuredContent: { records: [{ id: foreign.id, user_id: other }], next_before: null } });
    expect(await feedback(ownerClient, 'read', { scope: 'mine', record_id: foreign.id }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    expect(getDb().prepare('SELECT native_id FROM agent_feedback WHERE id=?').get(id)).toEqual({ native_id: null });
    expect(await feedback(otherClient, 'delete', { record_id: id, base_revision: current }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    expect(await feedback(ownerClient, 'delete', { record_id: id, base_revision: revision }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 409 } });
    expect(await feedback(ownerClient, 'delete', { record_id: id, base_revision: current, scope: 'mine' }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 400, fields: ['scope'] } });
    expect(await feedback(ownerClient, 'read', { scope: 'mine', record_id: id }))
      .toMatchObject({ structuredContent: { record: { id, revision: current } } });
    expect(await feedback(ownerClient, 'list', { ...scope, limit: 20 })).toMatchObject({
      structuredContent: { records: [{ id: end.id }, { id: start.id }, { id, revision: current }] },
    });
    expect(await readFile(join(folder, filename), 'utf8')).toContain('Latest manager evidence');

    expect((await feedback(ownerClient, 'delete', { record_id: id, base_revision: current })).structuredContent)
      .toEqual({ deleted: true, record_id: id });
    expect(await feedback(ownerClient, 'list', day)).toMatchObject({
      structuredContent: { records: [{ id: start.id }], next_before: null },
    });
    expect(await feedback(ownerClient, 'read', { scope: 'mine', record_id: id }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    expect((await readdir(folder)).sort()).toEqual([start.filename, end.filename, foreign.filename].sort());
    expect(getDb().prepare('SELECT id FROM agent_feedback WHERE id=?').get(id)).toBeUndefined();
  } finally { await clients.close(); }
});

it('shares only the selected personal item with approved users across Claude, Codex and browser reads', async () => {
  const recipient = createUser({ username: 'knowledge-recipient', password: 'isolated-password' }).id;
  const outsider = createUser({ username: 'knowledge-outsider', password: 'isolated-password' }).id;
  const allowProject = (userId: string) => setProjectToolAccess({ projectId: 'p', userId, canSession: true,
    canTerminal: false, sessionClients: ['claude', 'codex'], grantedBy: owner });
  allowProject(recipient);
  tab('granted-claude', recipient);
  tab('granted-codex', recipient, 'p', 'codex');
  tab('disabled-knowledge', recipient);
  getDb().prepare("UPDATE sessions SET private_knowledge_state='disabled' WHERE id='disabled-knowledge'").run();
  const write = async (scope: string, kind: 'skill' | 'memory', title: string, id = 'dev-one') => {
    const response = await app.inject({ method: 'POST', url: `${base}/knowledge/${scope}/revisions`, headers: header(id),
      payload: { operation: 'write', kind, item_id: 'handoff', request_id: title.replaceAll(' ', '-'), base_revision: 0,
        title, description: 'Handoff fixture', reason: 'Verified fixture', content: `${title} body` } });
    expect(response.statusCode, response.body).toBe(200);
  };
  await write('private-platform', 'memory', 'Personal handoff');
  await write('private-platform', 'memory', 'Recipient handoff', 'granted-claude');
  await write('private-platform', 'skill', 'Unshared same ID');
  await write('private-project', 'skill', 'Project handoff');
  const market = join(dirname(config.dbPath), 'platform-skills', 'personal', owner, '.claude', 'skills', 'downloaded-handoff');
  await mkdir(join(market, 'references'), { recursive: true });
  await writeFile(join(market, 'SKILL.md'), '---\nname: Downloaded handoff\ndescription: Test package\n---\n# Downloaded handoff');
  await writeFile(join(market, 'references', 'fixture.md'), 'A package reference');
  getDb().prepare("UPDATE sessions SET private_knowledge_state='disabled' WHERE id='test'").run();

  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const clients = mcpClients(address);
  const browserHeaders = (userId: string) => ({ cookie: `${sessionCookieName()}=${createSession(userId)}` });
  const allowed = browserHeaders(recipient);
  const denied = browserHeaders(outsider);
  const privateMemory = { scope: 'private-platform', item_id: 'handoff' };
  const projectSkill = { scope: 'private-project', item_id: 'handoff' };
  const marketSkill = { source: 'personal', skill_id: 'downloaded-handoff' };
  const call = (actor: McpClient, name: string, action: string, fields = {}) => actor.callTool({ name, arguments: { action, ...fields } });
  try {
    const ownerClient = await clients.connect('dev-one');
    const claude = await clients.connect('granted-claude');
    const codex = await clients.connect('granted-codex');
    const disabled = await clients.connect('disabled-knowledge');
    const catalog = await app.inject({ url: `${base}/apis?method=PUT&q=${encodeURIComponent('个人 Skill 授权')}`, headers: header('dev-one') });
    expect(catalog.json().endpoints).toContainEqual(expect.objectContaining({ endpoint_id: `PUT ${base}/knowledge/access` }));
    expect(await call(ownerClient, 'skill', 'access', projectSkill)).toMatchObject({ structuredContent: { users: [
      expect.objectContaining({ id: recipient }), expect.objectContaining({ id: other }),
    ] } });
    expect(await call(ownerClient, 'skill', 'grant', { ...projectSkill, recipient_id: outsider }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    expect(await call(ownerClient, 'memory', 'grant', { ...privateMemory, recipient_id: recipient }))
      .toMatchObject({ structuredContent: { grants: [expect.objectContaining({ id: recipient, active: true })] } });
    expect(await call(ownerClient, 'skill', 'grant', { ...projectSkill, recipient_id: recipient })).not.toHaveProperty('isError', true);
    expect(await call(ownerClient, 'skill', 'grant', { ...marketSkill, recipient_id: recipient })).not.toHaveProperty('isError', true);

    const memoryUrl = `/api/knowledge/items/memory/handoff?scope=private-platform&owner_id=${owner}`;
    const contents = await app.inject({ url: memoryUrl, headers: allowed });
    expect(contents.json()).toMatchObject({ content: 'Personal handoff body\n' });
    expect(contents.json()).not.toHaveProperty('body_path');
    expect((await app.inject({ url: memoryUrl, headers: denied })).statusCode).toBe(404);
    expect((await app.inject({ url: `${memoryUrl}&revision=1`, headers: allowed })).statusCode).toBe(403);
    const browsed = (await app.inject({ url: '/api/knowledge?scope=private-platform&limit=1', headers: allowed })).json().items;
    expect(browsed).toMatchObject([{ id: 'handoff', owner_id: owner, kind: 'memory' }]);
    const pageTwo = (await app.inject({ url: '/api/knowledge?scope=private-platform&limit=1&offset=1', headers: allowed })).json().items;
    expect(pageTwo).toMatchObject([{ id: 'handoff', title: 'Recipient handoff' }]);
    const packageUrl = `/api/skills/library/personal/downloaded-handoff?owner_id=${owner}&file=references%2Ffixture.md`;
    expect((await app.inject({ url: packageUrl + '&download=1', headers: allowed })).body).toBe('A package reference');
    expect((await app.inject({ url: packageUrl, headers: denied })).statusCode).toBe(404);
    expect((await app.inject({ method: 'PUT', url: '/api/knowledge/access?scope=personal&kind=skill&item_id=downloaded-handoff',
      headers: allowed, payload: { user_id: outsider, allowed: true } })).statusCode).toBe(404);

    for (const [client, tabId] of [[claude, 'granted-claude'], [codex, 'granted-codex']] as const) {
      expect(await call(client, 'memory', 'search', { scope: 'private-platform', query: 'Personal handoff' }))
        .toMatchObject({ structuredContent: { items: [{ owner_id: owner, id: 'handoff' }] } });
      expect(await call(client, 'memory', 'read', { ...privateMemory, owner_id: owner }))
        .toMatchObject({ structuredContent: { content: 'Personal handoff body\n' } });
      expect(await call(client, 'skill', 'read', { source: 'private-project', skill_id: 'handoff', owner_id: owner, file: 'SKILL.md' }))
        .toMatchObject({ structuredContent: { content: expect.stringContaining('Project handoff body') } });
      expect(await call(client, 'skill', 'search', { scope: 'private-platform', query: 'Unshared same ID' }))
        .toMatchObject({ structuredContent: { items: [] } });
      const context = await sessionPlatformTools(manager.getSession(tabId)!);
      const injected = [context.platformToolInstructions, context.platformSkillInstructions].join('\n');
      expect(injected).toContain('Personal handoff');
      expect(injected).toContain('Downloaded handoff');
      expect(injected).not.toContain('Personal handoff body');
      expect(injected).not.toContain(market);
    }
    expect(await call(disabled, 'memory', 'read', { ...privateMemory, owner_id: owner }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    expect(await call(disabled, 'skill', 'read', { ...marketSkill, owner_id: owner, file: 'SKILL.md' }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    expect((await app.inject({ url: '/api/skills/tab/personal/downloaded-handoff?file=SKILL.md', headers: header('test') })).statusCode).toBe(404);
    expect((await app.inject({ url: '/api/skills/tab', headers: header('test') })).json().skills)
      .not.toContainEqual(expect.objectContaining({ id: 'downloaded-handoff' }));
    expect((await sessionPlatformTools(manager.getSession('test')!)).platformSkillDirectories).toHaveLength(1);
    const python = async (tabId: string, file: string, ...args: string[]) => {
      const env = { ...process.env, AGENT_MANAGER_COLLABORATION_URL: address + base, AGENT_MANAGER_SKILLS_URL: address + '/api/skills/tab',
        AGENT_MANAGER_COLLABORATION_SESSION: header(tabId).authorization.slice('Bearer '.length) };
      const script = fileURLToPath(new URL('../src/data/agent-skills/' + file, import.meta.url));
      return JSON.parse((await promisify(execFile)('python3', [script, ...args], { env, timeout: 5000 })).stdout);
    };
    expect(await python('granted-claude', 'agent-docs/scripts/platform_api.py','find-knowledge','Personal handoff',
      '--kind','memory','--scope','private-platform','--read-match'))
      .toMatchObject({items:[{owner_id:owner,content:'Personal handoff body\n'}]});
    expect(await python('granted-claude', 'platform_skills.py', 'read', 'personal', 'downloaded-handoff', '--owner-id=' + owner))
      .toMatchObject({ content: expect.stringContaining('Downloaded handoff') });
    expect(await call(ownerClient, 'memory', 'grant', { ...privateMemory, recipient_id: outsider }))
      .toMatchObject({ structuredContent: { grants: [
        { id: outsider, active: true }, { id: recipient, active: true },
      ] } });
    expect(await python('dev-one', 'agent-docs/scripts/platform_api.py', 'set-knowledge-access', '--revoke', '--', 'private-platform', 'memory', 'handoff', recipient))
      .toMatchObject({ grants: [{ id: outsider }] });
    expect((await app.inject({ url: memoryUrl, headers: allowed })).statusCode).toBe(404);
    expect((await app.inject({ url: memoryUrl, headers: denied })).statusCode).toBe(200);
    expect(await call(claude, 'memory', 'read', { ...privateMemory, owner_id: owner }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    expect(await call(ownerClient, 'skill', 'revoke', { ...marketSkill, recipient_id: recipient })).not.toHaveProperty('isError', true);
    expect((await app.inject({ url: packageUrl, headers: allowed })).statusCode).toBe(404);
    getDb().prepare("DELETE FROM project_user_access WHERE project_id = 'p' AND user_id = ?").run(recipient);
    const projectFilesUrl = `/api/knowledge/items/skill/handoff/files?scope=private-project&project_id=p&owner_id=${owner}&file=SKILL.md`;
    expect((await app.inject({ url: projectFilesUrl, headers: allowed })).statusCode).toBe(404);
  } finally {
    await clients.close();
  }
});

it('guides managed agents from a private Skill DOCX preview to its authorized original bytes', async () => {
  const reader = createUser({ username: 'resource-reader', password: 'isolated-password' }).id;
  setProjectToolAccess({ projectId: 'p', userId: reader, canSession: true, canTerminal: false,
    sessionClients: ['codex', 'claude'], grantedBy: owner });
  tab('resource-codex', reader, 'p', 'codex');
  tab('resource-claude', reader);
  tab('resource-disabled', reader);
  getDb().prepare("UPDATE sessions SET private_knowledge_state='disabled' WHERE id='resource-disabled'").run();

  const source = 'private-project';
  const id = 'word-template';
  const file = 'assets/技术文档样式.docx';
  const created = await app.inject({ method: 'POST', url: `${base}/knowledge/${source}/revisions`, headers: header('dev-one'),
    payload: { operation: 'write', kind: 'skill', item_id: id, request_id: 'publish-fixture', base_revision: 0,
      title: 'Word template', description: 'Binary fixture', reason: 'Test original file retrieval', content: 'Use the Word template.' } });
  expect(created.statusCode, created.body).toBe(200);
  const item = await getKnowledge({ scope: source, userId: owner, projectId: 'p' }, 'skill', id, { includeBodyPath: true });
  const root = dirname(item!.body_path!);
  const original = join(root, file);
  const document = '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Template</w:t></w:r></w:p></w:body></w:document>';
  const bytes = Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'),
    '_rels/.rels': strToU8('<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'),
    'word/document.xml': strToU8(document),
  }));
  await mkdir(dirname(original));
  await writeFile(original, bytes);

  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const clients = mcpClients(address);
  try {
    const publisher = await clients.connect('dev-one');
    const codex = await clients.connect('resource-codex');
    const claude = await clients.connect('resource-claude');
    const selection = { source, skill_id: id, owner_id: owner, project_id: 'p' };
    const choose = (client: McpClient, fields: Record<string, unknown>) =>
      client.callTool({ name: 'skill', arguments: fields });
    expect(await choose(publisher, { action: 'grant', scope: source, item_id: id, recipient_id: reader })).not.toHaveProperty('isError', true);
    const read = (client: McpClient, path?: string) =>
      choose(client, { action: 'read', ...selection, ...(path && { file: path }) });
    expect((await read(codex)).structuredContent).toEqual({ root: 'Word template', files: ['SKILL.md', file] });
    const text = (await read(codex, 'SKILL.md')).structuredContent;
    expect(text).toMatchObject({ content: expect.stringContaining('Use the Word template.'), agent_read_count: 1 });
    expect(text).not.toHaveProperty('download');

    const path = `/api/skills/tab/${source}/${id}`;
    const query = new URLSearchParams({ file, download: '1', project_id: 'p', owner_id: owner });
    const downloadUrl = `${path}?${query}`;
    const fetchFile = (tabId: string, url = downloadUrl) => app.inject({ url, headers: header(tabId) });
    const attachment = await fetchFile('resource-codex');
    expect(attachment.statusCode).toBe(200);
    expect(attachment.headers).toMatchObject({
      'content-type': 'application/octet-stream',
      'content-disposition': expect.stringContaining('attachment;'),
      'cache-control': 'private, no-store',
    });
    expect(attachment.rawPayload).toEqual(bytes);

    const receipt = (await read(codex, file)).structuredContent;
    expect(receipt).toEqual({ file, content: null, download: {
      path: downloadUrl, max_bytes: 16 * 1024 * 1024, copy_command: expect.any(String),
    } });
    expect((await read(claude, file)).structuredContent).toEqual(receipt);
    expect((await codex.listTools()).tools.find(tool => tool.name === 'skill')?.description).toContain('download');
    const endpoint = 'GET /api/skills/tab/:source/:id';
    const platformApi = (args: Record<string, unknown>) => codex.callTool({ name: 'platform_api', arguments: args });
    expect((await platformApi({ action: 'search', query_text: 'Skill DOCX 模板下载' })).structuredContent)
      .toMatchObject({ endpoints: expect.arrayContaining([expect.objectContaining({ endpoint_id: endpoint, access: 'tab' })]) });
    expect((await platformApi({ action: 'describe', endpoint_id: endpoint })).structuredContent)
      .toMatchObject({ endpoint: { transport: 'tab', response: { download: expect.stringContaining('copy_command') } } });
    const command = (receipt!.download as { copy_command: string }).copy_command;
    const env = { ...process.env, AGENT_MANAGER_SKILLS_URL: address + '/api/skills/tab',
      AGENT_MANAGER_COLLABORATION_SESSION: header('resource-codex').authorization.slice('Bearer '.length) };
    const result = await promisify(execFile)('sh', ['-c', command], { cwd: dirname(config.dbPath), env, timeout: 5000 });
    const copied = await readFile(join(JSON.parse(result.stdout).path, file));
    expect(copied).toEqual(bytes);
    expect(strFromU8(unzipSync(copied)['word/document.xml'])).toBe(document);

    expect((await app.inject({ url: downloadUrl })).statusCode).toBe(401);
    expect((await fetchFile('different-owner')).statusCode).toBe(404);
    expect((await fetchFile('resource-disabled')).statusCode).toBe(404);
    for (const invalid of ['../SKILL.md', '/SKILL.md', 'assets/escape.docx']) {
      if (invalid === 'assets/escape.docx') await symlink(original, join(root, invalid));
      query.set('file', invalid);
      expect((await fetchFile('resource-codex', `${path}?${query}`)).statusCode).toBe(404);
    }
    await truncate(original, 16 * 1024 * 1024 + 1);
    expect((await fetchFile('resource-codex')).statusCode).toBe(413);
    expect(await choose(publisher, { action: 'revoke', scope: source, item_id: id, recipient_id: reader })).not.toHaveProperty('isError', true);
    expect((await fetchFile('resource-codex')).statusCode).toBe(404);
    expect(await read(codex, file)).toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
  } finally { await clients.close(); }
});

it('finds projects without agents and reads another accessible project’s published knowledge through MCP and Python', async () => {
  const member = createUser({ username: 'workspace-reader', password: 'isolated-password' }).id;
  const allow = (projectId: string, canSession: boolean) => setProjectToolAccess({ projectId, userId: member,
    canSession, canTerminal: false, sessionClients: ['claude'], grantedBy: owner });
  const path = (getDb().prepare("SELECT path FROM projects WHERE id='p'").get() as { path: string }).path;
  getDb().prepare("INSERT INTO projects(id,name,path,description,owner_id) VALUES('no-tab','No active tab',?,'Available workspace',?)")
    .run(join(path, 'no-tab'), owner);
  for (const id of ['p', 'q', 'no-tab']) allow(id, true);
  tab('workspace-reader-tab', member);
  for (const kind of ['memory', 'skill']) {
    const response = await app.inject({ method: 'POST', url: base + '/knowledge/project/revisions', headers: header('different-project'),
      payload: { kind, operation: 'write', request_id: kind, item_id: 'remote-entry', base_revision: 0, title: 'Remote entry',
        description: 'Fixture', reason: 'Verified', content: 'Published in the selected project.' } });
    expect(response.statusCode).toBe(200);
  }
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const clients = mcpClients(address);
  try {
    const client = await clients.connect('workspace-reader-tab');
    const call = (name: string, action: string, fields: Record<string, unknown> = {}) => client.callTool({ name, arguments: { action, ...fields } });
    expect(await call('projects', 'list', { query: 'NO ACTIVE' })).toMatchObject({ structuredContent: {
      projects: [{ id: 'no-tab', name: 'No active tab' }], next_offset: null, accessible_count: expect.any(Number),
    } });
    expect(await call('projects', 'list', { limit: 1 })).toMatchObject({ structuredContent: { next_offset: 1 } });
    expect(await call('projects', 'read', { project_id: 'no-tab' })).toMatchObject({ structuredContent: { project: { id: 'no-tab', description:'Available workspace' } } });
    for (const kind of ['memory', 'skill']) {
      expect(await call(kind, 'search', { scope: 'project' })).toMatchObject({ structuredContent: { items: [] } });
      expect(await call(kind, 'search', { project_id: 'q' })).toMatchObject({ structuredContent: { items: [{ id: 'remote-entry', kind }] } });
      expect(await call(kind, 'read', { project_id: 'q', item_id: 'remote-entry' })).toMatchObject({
        structuredContent: { content: expect.stringContaining('Published in the selected project.') },
      });
      expect(await call(kind, 'read', { project_id: 'q', item_id: 'remote-entry', history: true }))
        .toMatchObject({structuredContent:{history:expect.any(Array)}});
    }
    const skill = { source: 'project', skill_id: 'remote-entry', project_id: 'q', file: 'SKILL.md' };
    expect(await call('skill', 'read', skill)).toMatchObject({ structuredContent: { content: expect.stringContaining('Published in the selected project.') } });
    const env = { ...process.env, AGENT_MANAGER_COLLABORATION_URL: address + base, AGENT_MANAGER_SKILLS_URL: address + '/api/skills/tab',
      AGENT_MANAGER_COLLABORATION_SESSION: header('workspace-reader-tab').authorization.slice('Bearer '.length) };
    const script = (file: string) => fileURLToPath(new URL('../src/data/agent-skills/' + file, import.meta.url));
    const python = async (file: string, ...args: string[]) =>
      JSON.parse((await promisify(execFile)('python3', [script(file), ...args], { env, timeout: 5000 })).stdout);
    expect(await python('agent-docs/scripts/platform_api.py', 'describe-tool', 'memory', 'add'))
      .toMatchObject({via:'direct',example:{action:'add'}, inputSchema:{required:expect.arrayContaining(['request_id','item_id'])}});
    expect(await python('agent-docs/scripts/platform_api.py','find-history','--query','Remote entry'))
      .toMatchObject({scanned:1,results:[]});
    expect(await python('agent-docs/scripts/platform_api.py','read-tab-memory','--literal','--query','Remote entry'))
      .toMatchObject({messages:[]});
    expect(await python('agent-docs/scripts/platform_api.py','global-search','--query','Remote entry','--category','memory','--project-id','q'))
      .toMatchObject({results:[{id:'remote-entry',project_id:'q'}]});
    expect(await python('agent-docs/scripts/platform_api.py', 'read-project', 'no-tab')).toMatchObject({ project: { id: 'no-tab' } });
    expect(await python('agent-docs/scripts/platform_api.py', 'find-knowledge', '--project-id', 'q', '--kind', 'memory'))
      .toMatchObject({ items: [{ id: 'remote-entry' }] });
    expect(await python('agent-docs/scripts/platform_api.py', 'find-knowledge', '--project-id', 'q', '--kind', 'memory', '--offset', '1'))
      .toEqual({ items: [] });
    expect(await python('agent-docs/scripts/platform_api.py', 'read-knowledge', 'project', 'memory', 'remote-entry', '--project-id', 'q'))
      .toMatchObject({ content: expect.stringContaining('Published in the selected project.') });
    expect(await python('platform_skills.py', 'read', 'project', 'remote-entry', '--project-id', 'q'))
      .toMatchObject({ content: expect.stringContaining('Published in the selected project.') });
    expect(await python('agent-docs/scripts/platform_api.py','dream','project','--project-id=q')).toMatchObject({version:0,inventory:{memories:1}});
    for(const kind of ['memory','skill']) {
      expect(await call(kind,'delete',{project_id:'q',item_id:'remote-entry',request_id:kind,base_revision:1,reason:'fixture'}))
        .toMatchObject({structuredContent:{item:{revision:2}}});
    }
    allow('q', false);
    expect(await call('projects', 'read', { project_id: 'q' })).toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    expect(await call('memory', 'search', { project_id: 'q' })).toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    expect(await call('skill', 'read', skill)).toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
  } finally { await clients.close(); }
});

it('manages several schedules on the current Channels session through the managed agent and channel tool', async () => {
  tab('channel-scheduler', owner, null, 'codex');
  const received = receiveMessage({ userId: owner, channelId: null, chatId: 'manager:schedules',
    messageId: 'schedule-request', externalUserId: owner, content: '在当前会话创建定时任务' });
  getDb().prepare('UPDATE platform_ai_conversations SET session_id=? WHERE id=?')
    .run('channel-scheduler', received.conversation_id);
  const headers = header('channel-scheduler');
  const tabCall = async (payload: object) => {
    const response = await app.inject({ method: 'POST', url: base + '/scheduled-tasks', headers, payload });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  const channelCall = async (payload: object) => {
    const response = await app.inject({ method:'POST',url:base+'/scheduled-tasks',headers,payload });
    return response.statusCode===200 ? response.json() : {status_code:response.statusCode};
  };
  const search = await app.inject({ url: base + '/apis?' + new URLSearchParams({
    q: '渠道会话 定时任务', method: 'POST',
  }), headers });
  expect(search.json().endpoints[0]).toMatchObject({ endpoint_id: 'POST /api/agent-docs/scheduled-tasks' });
  const multi = await app.inject({ url: base + '/apis?' + new URLSearchParams({
    q: '一个定时任务多个时间点', method: 'POST',
  }), headers });
  expect(multi.json().endpoints[0].endpoint_id).toBe('POST /api/agent-docs/scheduled-tasks');
  const task = { name: 'Daily review', prompt: 'Review progress', schedule_kind: 'daily',
    schedule_value: '09:00,13:30,17:00', timezone: 'Asia/Taipei' };
  const create = { action: 'create', request_id: 'manager-schedule-one', task };
  const first = await tabCall(create);
  const second = await channelCall({ ...create, request_id: 'manager-schedule-two', task: { ...task, name: 'Second review' } });
  const explicit = await tabCall({ ...create, request_id: 'manager-schedule-explicit',
    task: { ...task, name: 'Explicit review', target_type: 'existing', target_session_id: 'channel-scheduler' } });
  const ids = [first, second, explicit].map(receipt => {
    expect(receipt).toMatchObject({ state: 'settled', result: {
      status: 'saved', task: { project_id: null, target_session_id: 'channel-scheduler', schedule_value: '09:00,13:30,17:00', timezone: 'Asia/Taipei' },
    } });
    return receipt.result.task.id;
  });
  expect(new Set(ids).size).toBe(3);
  expect((await app.inject({ url: base + '/scheduled-tasks/' + ids[2], headers })).json().task)
    .toMatchObject({ project_id: null, target_session_id: 'channel-scheduler', enabled: 1 });
  expect(await tabCall(create)).toEqual(first);
  expect((await app.inject({ url: base + '/scheduled-tasks', headers })).json().tasks.map((item: { id: string }) => item.id))
    .toEqual(expect.arrayContaining(ids));
  const listed = (await app.inject({url:base+'/scheduled-tasks',headers})).json().tasks;
  expect(listed).toContainEqual(expect.objectContaining({id:ids[0],missed_policy:'latest',latest_run:null}));
  expect((await app.inject({ url: base + '/scheduled-tasks?project_id=p', headers })).json().tasks).toEqual([]);
  expect((await app.inject({ url: base + '/scheduled-tasks/' + ids[0], headers: header('different-owner') })).statusCode).toBe(404);
  expect(await channelCall({ ...create, request_id: 'foreign-target', task: { ...task, target_session_id: 'different-owner' } }))
    .toMatchObject({ status_code: 400 });
  expect(await tabCall({ action: 'update', request_id: 'pause-channel-schedule', task_id: ids[0], task: { enabled: false } }))
    .toMatchObject({ result: { status: 'saved', task: { enabled: false } } });
  expect((await app.inject({ url: base + '/scheduled-tasks/' + ids[0] + '/runs', headers })).json()).toEqual({ runs: [] });
  expect(await tabCall({...create,request_id:'channel-with-project',task:{...task,project_id:'p'}}))
    .toMatchObject({result:{status:'saved',task:{project_id:null,target_session_id:'channel-scheduler'}}});
  const address = await app.listen({host:'127.0.0.1',port:0});
  const script = { runtime:'shell', platform_api:true, source:`set -e
python3 "$AGENT_MANAGER_PLATFORM_API" call-api <<'JSON' >/dev/null
{"endpoint_id":"GET /api/projects/:id","path_params":{"id":"p"}}
JSON
echo sender-result` };
  const spec = { ...task, enabled:false, prompt:'', program:script, project_id:'p' };
  const local = await tabCall({ ...create, request_id:'channel-script', task:spec });
  expect(local.result).toMatchObject({status:'saved',task:{project_id:null,target_session_id:'channel-scheduler'}});
  const task_id = local.result.task.id;
  const read = await app.inject({url:base+'/scheduled-tasks/'+task_id, headers});
  expect(read.json().task.program.execution_project_id).toBe('p');
  expect(await channelCall({ ...create, request_id:'channel-script-tool', task:{
    ...task, enabled:false, program:{...script, execution_project_id:'p'},
  }})).toMatchObject({result:{status:'saved',task:{project_id:null,target_session_id:'channel-scheduler'}}});
  expect(await tabCall({ ...create, request_id:'channel-explicit-project-agent', task:{...spec,target_session_id:'dev-one'} }))
    .toMatchObject({result:{status:'saved',task:{project_id:'p',target_session_id:'dev-one'}}});
  expect(await tabCall({ ...create, request_id:'channel-no-project', task:{...spec,project_id:null} }))
    .toMatchObject({result:{status:'rejected',error:expect.stringContaining('执行项目')}});
  const originalPort = config.port;
  config.port = Number(new URL(address).port);
  try {
    await tabCall({ action:'run', request_id:'channel-script-start', task_id });
    await vi.waitFor(async () => {
      const runs = await app.inject({url:base+'/scheduled-tasks/'+task_id+'/runs?view=full',headers});
      expect(runs.json().runs).toMatchObject([{status:'success',session_id:'channel-scheduler',summary:'sender-result'}]);
    },{timeout:4000});
  } finally { config.port = originalPort; }
});

it.each([['claude', 'dev-one'], ['codex', 'dev-two']])('manages %s scheduled tasks through the bound agent with durable receipts', async (_agent, sourceTab) => {
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const clients = mcpClients(address);
  try {
    const [client, outsider] = await Promise.all([clients.connect(sourceTab), clients.connect('different-owner')]);
    const call = (action: string, fields: Record<string, unknown> = {}, actor = client) =>
      actor.callTool({ name: 'scheduled_tasks', arguments: { action, ...fields } });
    const task = { name: 'Periodic review', prompt: 'Check the fixture.', schedule_kind: 'interval', schedule_value: '5',
      timezone: 'Asia/Taipei', enabled: false, start_conditions: { operator: 'and', conditions: [
        { operator: 'or', conditions: [{ type: 'target_idle', value: false }] },
      ] } };
    const group = (conditions: unknown[]) => ({ operator: 'and', conditions });
    let tooDeep = group([{ type: 'target_idle', value: true }]);
    for (let depth = 0; depth < 4; depth++) tooDeep = group([tooDeep]);
    for (const [field, value] of [
      ['start_conditions', tooDeep],
      ['daily_stop_conditions', group([{ type: 'quota_below', value: 101 }])],
    ] as const) {
      const invalid = { action: 'create', request_id: 'invalid-' + field, task: { ...task, [field]: value } };
      const result = await client.callTool({ name: 'scheduled_tasks', arguments: invalid });
      expect(result).toMatchObject({ isError: true, structuredContent: { status_code: 400, fields: [expect.stringContaining('task.' + field)] } });
      const direct = await app.inject({ method: 'POST', url: base + '/scheduled-tasks', headers: header(sourceTab), payload: invalid });
      expect(direct.statusCode).toBe(400);
      expect(direct.json()).toMatchObject({ fields: [expect.stringContaining('task.' + field)] });
    }
    const args = { request_id: 'create-review', task };
    const [created, duplicate] = await Promise.all([call('create', args), call('create', args)]);
    const confirmed = created.structuredContent?.state === 'settled' ? created : duplicate;
    expect(confirmed).toMatchObject({ structuredContent: { state: 'settled', result: {
      status: 'saved', task: { id: expect.any(String), project_id: 'p', target_session_id: sourceTab, enabled: false, next_run_at: null },
    } } });
    const { task: { id: task_id } } = confirmed.structuredContent!.result as { task: { id: string } };
    expect(await call('create', args)).toEqual(confirmed);
    expect(await call('create', { ...args, task: { ...task, name: 'Changed request' } })).toMatchObject({ isError: true, structuredContent: { status_code: 409 } });
    expect(await call('list', { project_id: 'p' })).toMatchObject({ structuredContent: { tasks: [{ id: task_id }], next_offset: null } });
    expect(await call('read', { task_id })).toMatchObject({ structuredContent: { task: { prompt: task.prompt, start_conditions: task.start_conditions } } });
    for (const action of ['read', 'runs', 'run']) {
      expect(await call(action, { task_id, ...(action === 'run' ? { request_id: 'denied' } : {}) }, outsider))
        .toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    }
    const script = fileURLToPath(new URL('../src/data/agent-skills/agent-docs/scripts/platform_api.py', import.meta.url));
    const env = { ...process.env, AGENT_MANAGER_COLLABORATION_URL: address + base,
      AGENT_MANAGER_COLLABORATION_SESSION: header(sourceTab).authorization.slice('Bearer '.length) };
    const enabled = await new Promise<unknown>((resolve, reject) => {
      const process = execFile('python3', [script, 'write-scheduled-task'], { env, timeout: 5000 },
        (error, stdout) => error ? reject(error) : resolve(JSON.parse(stdout)));
      process.stdin!.end(JSON.stringify({ action: 'update', task_id, request_id: 'enable-review', task: { enabled: true } }));
    });
    expect(enabled).toMatchObject({ result: { status: 'saved', task: { enabled: true, next_run_at: expect.any(String) } } });
    expect((await call('update', { task_id, request_id: 'enable-review', task: { enabled: true } })).structuredContent).toEqual(enabled);
    expect(await call('update', { task_id, request_id: 'pause-review', task: { enabled: false } })).toMatchObject({
      structuredContent: { result: { status: 'saved', task: { enabled: false, next_run_at: null } } },
    });
    const run = await call('run', { task_id, request_id: 'manual-review' });
    expect(run).toMatchObject({ structuredContent: { state: 'settled', result: { status: 'skipped', run: { id: expect.any(String) } } } });
    expect(await call('operation', { request_id: 'manual-review' })).toEqual(run);
    expect(await call('run', { task_id, request_id: 'manual-review' })).toEqual(run);
    expect(await call('runs', { task_id, view:'full' })).toMatchObject({ structuredContent: { runs: [{ status: 'skipped', trigger: 'manual' }] } });
    const manual = vi.spyOn(scheduler, 'runScheduledTask')
      .mockResolvedValueOnce({ status: 'queued', runId: 'queued-run', sessionId: sourceTab })
      .mockResolvedValueOnce({ status: 'unknown', runId: 'unknown-run', sessionId: sourceTab });
    expect(await call('run', { task_id, request_id: 'queue-review' })).toMatchObject({
      structuredContent: { result: { status: 'queued', run: { id: 'queued-run' } } },
    });
    const uncertain = await call('run', { task_id, request_id: 'uncertain-review' });
    expect(uncertain).toMatchObject({ structuredContent: { result: { status: 'unknown', run: { id: 'unknown-run' } } } });
    expect(await call('run', { task_id, request_id: 'uncertain-review' })).toEqual(uncertain);
    expect(manual).toHaveBeenCalledTimes(2);
  } finally { await clients.close(); }
});

it('restricts workflow timeout to steps in both published schedule contracts and write receipts', async () => {
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const client = await clients.connect('dev-one');
    const invoke = (input: object) => client.callTool({ name: 'platform_api', arguments: {
      action: 'invoke_tool', tool: 'scheduled_tasks', arguments: input,
    } });
    const task = { name: 'Report', schedule_kind: 'daily', schedule_value: '09:00', timezone: 'UTC', enabled: false };
    const steps = [
      { name: 'Collect', runtime: 'python', source: 'print(42)', timeout: 30 },
      { name: 'Report', runtime: 'ai', prompt: 'Summarize {{previous.result}}', timeout: 120 },
    ];
    let task_id = '';
    for (const action of ['create', 'update']) {
      const described = await client.callTool({ name: 'platform_api', arguments: {
        action: 'describe_tool', tool: 'scheduled_tasks', tool_action: action,
      } });
      const schema = described.structuredContent!.inputSchema as object;
      expect(JSON.stringify(schema)).toContain('program.steps[].timeout');
      const validate = new AjvJsonSchemaValidator().getValidator(schema);
      const program = { runtime: 'workflow', steps };
      const write = (config: object, suffix: string) => ({
        action, request_id: action + suffix, ...(action === 'update' && { task_id }),
        task: { ...(action === 'create' && task), program: config },
      });
      const scheduled = write(program, '-new');
      const newAgent = (new_mode:string) => ({...scheduled,task:{...scheduled.task,target_type:'new',new_mode}});
      expect(validate(newAgent('session')).valid).toBe(true);
      expect(validate(newAgent('terminal')).valid).toBe(false);
      const bad = write({ ...program, timeout: 400 }, '-bad');
      expect(validate(write({ runtime: 'python', source: 'print(42)', timeout: 400 }, '-script')).valid).toBe(true);
      expect.soft(validate(bad).valid).toBe(false);
      expect.soft(await invoke(bad)).toMatchObject({ structuredContent: { result: {
        status: 'rejected', status_code: 400, error: expect.stringMatching(/program\.timeout.*program\.steps\[\]\.timeout/),
      } } });
      if (task_id) {
        expect(await invoke({ action: 'read', task_id })).toMatchObject({ structuredContent: { task: { program } } });
        steps[1].timeout = 180;
      } else {
        expect((await invoke({ action: 'list' })).structuredContent?.tasks).toHaveLength(0);
      }
      const good = write(program, '-steps');
      expect(validate(good).valid).toBe(true);
      const saved = await invoke(good);
      expect(saved).toMatchObject({ structuredContent: { result: { status: 'saved' } } });
      task_id = (saved.structuredContent!.result as { task: { id: string } }).task.id;
      expect(await invoke({ action: 'read', task_id })).toMatchObject({ structuredContent: { task: { program } } });
    }
  } finally { await clients.close(); }
});

it.each(['dev-one', 'dev-two'])('runs the published schedule example and checks its original receipt for %s', async sourceTab => {
  // The program sandbox must not include the database or private log archives.
  const workspace = join(dirname(config.dbPath), 'program-workspace');
  await mkdir(workspace);
  getDb().prepare("UPDATE projects SET path=? WHERE id='p'").run(workspace);
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const client = await clients.connect(sourceTab);
    const guide = await client.callTool({ name: 'skill', arguments: {
      action: 'read', source: 'builtin', skill_id: 'agent-docs', file: 'references/scheduled-tasks.md',
    } });
    const example = String(guide.structuredContent?.content).match(/```json\n([\s\S]*?)\n```/);
    expect(example).not.toBeNull();
    const args = JSON.parse(example![1]);
    expect(args.task.target_session_id).toBeUndefined();
    const invoke = (input: object) => client.callTool({ name: 'platform_api', arguments: {
      action: 'invoke_tool', tool: 'scheduled_tasks', arguments: input,
    } });
    const created = await invoke(args);
    expect(created).toMatchObject({ structuredContent: { state: 'settled', result: {
      status: 'saved', task: { target_session_id: sourceTab, timezone: 'Asia/Taipei', next_run_at: expect.any(String) },
    } } });
    const receipt = await invoke({ action: 'operation', request_id: args.request_id });
    expect(receipt.structuredContent).toEqual(created.structuredContent);
    expect((await invoke({ action: 'list' })).structuredContent?.tasks).toHaveLength(1);
    const delayed = String(guide.structuredContent?.content).match(/```json\n([^\n]*"follow_up"[^\n]*)\n```/);
    expect(delayed).not.toBeNull();
    expect(await invoke(JSON.parse(delayed![1]))).toMatchObject({structuredContent:{result:{status:'saved',
      task:{target_session_id:sourceTab,timezone:'UTC',schedule_kind:'once'}}}});
    expect(String(guide.structuredContent?.content)).toContain('workflow.md');
    const flowGuide = await client.callTool({name:'skill',arguments:{
      action:'read',source:'builtin',skill_id:'agent-docs',file:'references/workflow.md',
    }});
    const workflowExample=String(flowGuide.structuredContent?.content).match(/\x60{3}json\n([^\n]*"workflow-example"[^\n]*)\n\x60{3}/);
    expect(workflowExample).not.toBeNull();
    const workflow = JSON.parse(workflowExample![1]);
    expect(workflow.task.program).not.toHaveProperty('timeout');
    expect(workflow.task.program.steps).toMatchObject([{ timeout: 30 }, { timeout: 120 }]);
    const flow = await invoke(workflow);
    expect(flow).toMatchObject({structuredContent:{result:{status:'saved'}}});
    const program=await invoke({action:'create',request_id:'script-check',task:{name:'Script',program:{runtime:'python',source:'print(42)',timeout:400},schedule_kind:'daily',schedule_value:'09:00',timezone:'UTC',enabled:false}});
    expect(program).toMatchObject({structuredContent:{result:{status:'saved',task:{target_session_id:sourceTab}}}});
    const task_id=(program.structuredContent!.result as {task:{id:string}}).task.id;
    expect(await invoke({ action: 'update', request_id: 'update-script', task_id,
      task: { program: { runtime: 'python', source: 'print(42)', timeout: 60 } } }))
      .toMatchObject({ structuredContent: { result: { status: 'saved' } } });
    expect(await invoke({ action: 'read', task_id })).toMatchObject({ structuredContent: { task: { program: { timeout: 60 } } } });
    const started=await invoke({action:'run',request_id:'run-script',task_id});
    expect(started).toMatchObject({structuredContent:{result:{status:'running'}}});
    await vi.waitFor(async()=>expect(await invoke({action:'runs',task_id,view:'full'})).toMatchObject({structuredContent:{runs:[{status:'success',summary:'42'}]}}),{timeout:3000});
    const run_id=(started.structuredContent!.result as {run:{id:string}}).run.id;
    expect(await invoke({action:'runs',task_id,run_id})).toMatchObject({structuredContent:{runs:[{id:run_id,stdout:'42\n'}]}});
    expect(await invoke({action:'runs',task_id,run_id:'other'})).toMatchObject({structuredContent:{runs:[]}});
    expect(await invoke({ ...args, request_id: 'outside', task: { ...args.task, target_session_id: 'different-owner' } }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 400 } });
  } finally {
    await clients.close();
  }
});

it.each(['memory', 'skill'])('preserves omitted %s keywords and clears only an explicit empty list', async name => {
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const client = await clients.connect('dev-one');
    const keywords = Array.from({ length: 12 }, (_, i) => '检索词' + i);
    const args = { item_id: 'keyword-rule', scope: 'private-project', title: '关键词规则',
      description: 'Test keywords', reason: 'Check keyword edits', content: 'Initial text' };
    const write = async (revision: number, tags?: string[]) => client.callTool({ name, arguments: {
      ...args, action: revision ? 'update' : name === 'memory' ? 'add' : 'create',
      request_id: 'tag-edit-' + revision, base_revision: revision, content: 'Body ' + revision,
      ...(tags !== undefined && { keywords: tags }),
    } });
    expect((await write(0, keywords)).structuredContent).toMatchObject({ item: { revision: 1, keywords } });
    expect((await write(1)).structuredContent).toMatchObject({ item: { revision: 2, keywords } });
    expect((await write(2, [...keywords, '13', '14'])).structuredContent).toMatchObject({
      status_code: 400, fields: ['keywords'], error: expect.stringMatching(/最多 12/),
    });
    expect((await write(2, ['x'.repeat(81)])).structuredContent).toMatchObject({
      status_code: 400, error: expect.stringContaining('80'),
    });
    expect((await write(2, [])).structuredContent).toMatchObject({ item: { revision: 3, keywords: [] } });
    expect((await write(3, ['新词'])).structuredContent).toMatchObject({ item: { revision: 4, keywords: ['新词'] } });
    const tool = (await client.listTools()).tools.find(tool => tool.name === name)!;
    if (name === 'memory') {
      const help = await client.callTool({name:'platform_api',arguments:{action:'describe_tool',tool:name,tool_action:'add'}});
      expect(help.structuredContent!.description).toMatch(/12.*80.*omit.*keep.*\[\].*clear/i);
    }
    expect(tool.inputSchema.properties?.keywords).toMatchObject({
      maxItems: 12, description: expect.stringMatching(/12.*80.*omit.*keep.*\[\].*clear/i),
    });
  } finally { await clients.close(); }
});

it('uses the same search results and live project permissions through MCP', async () => {
  const reader = createUser({ username: 'mcp-reader', password: 'isolated-password' }).id;
  setProjectToolAccess({ projectId: 'p', userId: reader, canSession: true, canTerminal: false,
    sessionClients: ['claude'], grantedBy: owner });
  getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('mcp-reader','MCP reader')").run();
  setRoleGrants('mcp-reader', { agent_api: 'read' });
  setUserRoles(reader, ['mcp-reader']);
  tab('mcp-reader-tab', reader);
  const payload = { operation: 'write', item_id: 'fixture-rule', kind: 'memory', base_revision: 0,
    request_id: 'memory-fixture', reason: 'isolated fixture', title: '检索项目约定',
    description: 'Scoped memory fixture.', keywords: ['推送'], content: 'Use the project account.' };
  for (const id of ['dev-one', 'different-project']) {
    const written = await app.inject({ method: 'POST', url: `${base}/knowledge/project/revisions`,
      headers: header(id), payload: id === 'dev-one' ? payload : { ...payload, item_id: 'other-project-rule' } });
    expect(written.statusCode).toBe(200);
  }
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  const search = { name: 'memory', arguments: { action: 'search', query: '推送', scope: 'project' } };
  try {
    const [first, second] = await Promise.all([clients.connect('mcp-reader-tab'), clients.connect('different-project')]);
    const tools = (await first.listTools()).tools;
    expect(tools.map(tool => tool.name)).toEqual(['agents', 'memory', 'skill', 'feedback', 'platform_api', 'projects']);
    const memoryTool = tools.find(tool => tool.name === 'memory')!;
    expect(memoryTool.description).toContain('read the selected item_id');
    expect(memoryTool.description).toContain('reusable decisions');
    expect(memoryTool.inputSchema.properties?.action).toMatchObject({description:expect.stringContaining('search uses query')});
    expect(memoryTool.inputSchema.properties?.keywords).toMatchObject({description:expect.stringContaining('add, update and merge')});
    expect(await first.callTool({name:'memory',arguments:{action:'search',scope:'project',keywords:['推送']}}))
      .toMatchObject({isError:true,structuredContent:{status_code:400,fields:['keywords']}});
    expect(memoryTool.inputSchema.properties?.content).not.toHaveProperty('description');
    const help = await first.callTool({name:'platform_api',arguments:{action:'describe_tool',tool:'memory',tool_action:'add'}});
    expect((help.structuredContent!.inputSchema as typeof memoryTool.inputSchema).properties?.content).toMatchObject({
      description: expect.stringMatching(/Lead with the conclusion.*verified solutions.*revise the existing text in place.*redundant or outdated text/),
    });
    const overview = await first.callTool({ name: 'memory', arguments: { action: 'search', scope: 'project' } });
    expect(overview.structuredContent).toMatchObject({ items: [expect.objectContaining({ id: 'fixture-rule' })] });
    for (const query of ['', '  ']) {
      expect(await first.callTool({ name: 'memory', arguments: { action: 'search', scope: 'project', query } })).toEqual(overview);
    }
    expect((await first.callTool({ name: 'memory', arguments: { action: 'search', scope: 'project', query: 'important' } })).structuredContent)
      .toEqual({ items: [] });
    expect((await app.inject({ url: `${base}/knowledge`, headers: header('mcp-reader-tab'),
      query: { kind: 'memory', scope: 'project', q: '' } })).json()).toMatchObject(overview.structuredContent!);
    expect(overview.structuredContent?.items).toEqual([{scope:'project',kind:'memory',id:'fixture-rule',title:expect.any(String),revision:1,agent_read_count:0}]);
    // Check the executable schema rather than duplicating its rules in prose.
    for(const [name,action,required] of [
      ['agents','switch_environment',['tab_id','request_id','environment_id','expected_native_id']],
      ['memory','read',['item_id']],['platform_api','search',['query_text']],['projects','read',['project_id']],
    ] as const) {
      const detail = await first.callTool({name:'platform_api',arguments:{action:'describe_tool',tool:name,tool_action:action}});
      expect(detail.structuredContent!.inputSchema).toMatchObject({required:['action',...required]});
    }
    expect(tools.find(t=>t.name==='skill')!.inputSchema.properties?.action).toMatchObject({description:expect.stringContaining('catalog Skill with source and skill_id')});
    expect(tools.find(t=>t.name==='feedback')!.inputSchema.properties?.action).toMatchObject({description:expect.stringContaining('happened, impact and evidence')});
    const expected = await app.inject({ url: `${base}/knowledge`, headers: header('mcp-reader-tab'),
      query: { kind: 'memory', scope: 'project', q: '推送' } });
    expect(expected.statusCode).toBe(200);
    expect(expected.json().items).toEqual([expect.objectContaining({ id: 'fixture-rule' })]);
    expect((await first.callTool(search)).structuredContent).toMatchObject(overview.structuredContent!);
    expect((await first.callTool(search)).structuredContent).toMatchObject({items:[{match:{terms:['推送']}}]});
    expect((await first.callTool({...search,arguments:{...search.arguments,limit:5}})).structuredContent).toEqual(expected.json());
    expect((await first.callTool({...search,arguments:{...search.arguments,select:['items.description']}})).structuredContent)
      .toEqual({items:[{description:expected.json().items[0].description}]});
    expect((await second.callTool(search)).structuredContent).toEqual({ items: [expect.objectContaining({ id: 'other-project-rule' })] });
    expect((await first.callTool({ ...search, arguments: { ...search.arguments, project_id: 'q' } })).isError).toBe(true);
    const denied = await first.callTool({ name: 'memory', arguments: { action: 'add', item_id: 'new-fact', request_id: 'try-add',
      title: 'New fact', description: 'Reusable fact', reason: 'Fixture', content: 'Observed fact' } });
    expect(denied).toMatchObject({ isError: true, structuredContent: { status_code: 403 } });
    expect(await first.callTool({ name: 'agents', arguments: { action: 'create', name: 'Unauthorized', request_id: 'try-create' } }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 403 } });
    expect(await first.callTool({ name: 'scheduled_tasks', arguments: { action: 'create', request_id: 'denied-schedule',
      task: { name: 'Denied', prompt: 'fixture', schedule_kind: 'daily', schedule_value: '12:00', timezone: 'UTC' } } }))
      .toMatchObject({ isError: true, structuredContent: { status_code: 403 } });
    expect(await first.callTool({ name: 'platform_api', arguments: { action: 'invoke_tool', tool: 'scheduled_tasks', arguments: {
      action: 'create', request_id: 'denied-deferred-schedule',
      task: { name: 'Denied', prompt: 'fixture', schedule_kind: 'daily', schedule_value: '12:00', timezone: 'UTC' },
    } } })).toMatchObject({ isError: true, structuredContent: { status_code: 403 } });
    expect(await first.callTool({ name: 'history', arguments: { action: 'search', tab_id: 'dev-one' } })).toMatchObject({ isError: true });
    expect((await app.inject({ url: `${base}/apis`, headers: header('mcp-reader-tab'),
      query: { endpoint_id: `POST ${base}/mcp` } })).statusCode).toBe(200);
    const readBatch = await first.callTool({ name: 'platform_api', arguments: { action: 'describe', endpoint_id: `POST ${base}/invoke-batch` } });
    expect(readBatch.structuredContent).toMatchObject({ endpoint: { access: 'tab', transport: 'tab' } });
    const batch = await app.inject({ method: 'POST', url: base + '/invoke-batch', headers: header('mcp-reader-tab'), payload: { calls: [
      { tool: 'misspelled', arguments: { action: 'list' } },
      { tool: 'projects', arguments: { action: 'read', project_id: 'p' } },
      { tool: 'agents', arguments: { action: 'create', name: 'Unauthorized', request_id: 'deny-batch' } },
    ] } });
    expect(batch.json()).toMatchObject({ results: [
      { index: 0, status: 'rejected', result: { fields: ['tool'] } },
      { index: 1, status: 'returned', result: { project: { id: 'p' } } },
      { index: 2, status: 'rejected', result: { status_code: 403 } },
    ] });
    expect((await app.inject({ method: 'POST', url: `${base}/mcp`, payload: {} })).statusCode).toBe(401);
    expect((await app.inject({ method: 'POST', url: `${base}/mcp`, payload: {},
      headers: { ...header('dev-one'), origin: 'https://example.invalid' } })).statusCode).toBe(403);
    setRoleGrants('mcp-reader', {});
    await expect(first.callTool(search)).rejects.toMatchObject({ code: 401 });
  } finally {
    await clients.close();
  }
});

it('publishes action-specific dispatch, settings and pagination guidance over MCP', async () => {
  const clients = mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client = await clients.connect('dev-one');
    const {tools} = await client.listTools();
    const deferred = await Promise.all(['history','scheduled_tasks'].map(async tool => {
      const described = await client.callTool({name:'platform_api',arguments:{action:'describe_tool',tool}});
      expect(described.isError).not.toBe(true);
      return described.structuredContent as unknown as typeof tools[number];
    }));
    tools.push(...deferred);
    const schema = (name: string) => tools.find(tool => tool.name === name)?.inputSchema.properties;
    expect(schema('agents')?.action).toMatchObject({description:expect.stringContaining('blocker')});
    expect(schema('agents')?.action).toMatchObject({enum:expect.arrayContaining(['channel_update','channel_targets','channel_send','remote_list','remote_send'])});
    const targets=await client.callTool({name:'agents',arguments:{action:'channel_targets'}});
    expect(targets.structuredContent).toMatchObject({targets:[]});
    const forbidden=await client.callTool({name:'agents',arguments:{action:'channel_send',conversation_id:'private',request_id:'blocked',text:'test'}});
    expect(forbidden.structuredContent).toMatchObject({status_code:403});
    const denied = await client.callTool({name:'agents',arguments:{action:'channel_update',request_id:'outside-channel',message_id:'foreign',text:'进度'}});
    expect(denied.structuredContent).toMatchObject({status_code:409});
    expect(schema('agents')).not.toHaveProperty('after_current_turn');
    expect(schema('scheduled_tasks')?.action).toMatchObject({description:expect.stringContaining('runs requires task_id')});
    const guide=await readFile(new URL('../src/data/agent-skills/agent-docs/references/mcp.md',import.meta.url),'utf8');
    const example=[...guide.matchAll(/^```json\n([\s\S]*?)^```/gm)].map(match=>JSON.parse(match[1]))
      .find(input=>input.action==='batch' && input.calls.some((c:{tool:string})=>c.tool==='scheduled_tasks'));
    expect(example).toBeDefined();
    const mixed=await client.callTool({name:'platform_api',arguments:example});
    expect(mixed.structuredContent).toMatchObject({results:[
      {index:0,status:'returned',result:{projects:expect.any(Array),checked_count:expect.any(Number)}},
      {index:1,status:'returned',result:{tasks:expect.any(Array)}},
    ]});
    expect(schema('feedback')?.action).toMatchObject({description:expect.stringContaining('Delete with record_id and base_revision')});
    expect(schema('feedback')?.scope).toMatchObject({description:expect.stringContaining('list and read only')});
    for (const name of ['history','feedback']) {
      expect(schema(name)?.limit).toMatchObject({maximum:20,description:expect.stringContaining('1–20')});
      const page = await client.callTool({name,arguments:{action:name === 'history' ? 'search' : 'list',limit:20}});
      expect(page.isError).not.toBe(true);
    }
  } finally { await clients.close(); }
});

it.each([8, 32])('keeps the current service tier visible in %i truncated controls receipts', async count => {
  const agent = getAgent('codex');
  const models = Array.from({length:80}, (_, index) => ({
    model: 'fixture-model-' + index, name: 'Fixture', description: '', provider: 'openai',
    efforts: [{value:'high',description:''}], defaultEffort: 'high',
    service_tiers: [{id:'priority',name:'Fast',description:''}],
  }));
  vi.spyOn(agent.controls, 'read').mockResolvedValue({
    model: models[0].model, provider:'openai', effort:'high', service_tier:'priority', loaded:true, can_edit:true, models,
    pending:null, pending_status:null,
  } as Awaited<ReturnType<typeof agent.controls.read>>);
  const clients = mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client = await clients.connect('dev-one');
    const argumentsFor = {action:'controls',tab_id:'dev-two'};
    const batch = await client.callTool({name:'platform_api',arguments:{action:'batch',calls:
      Array.from({length:count}, () => ({tool:'agents',arguments:argumentsFor}))}});
    const rows = batch.structuredContent?.results as Array<unknown>;
    expect(rows).toHaveLength(count);
    for (const row of rows) expect(row).toMatchObject({tab_id:'dev-two',status:'returned',truncated:true,
      result:{loaded:true,execution:{service_tier:'priority'}}});
    const single = await client.callTool({name:'agents',arguments:argumentsFor});
    expect(single.structuredContent).toMatchObject({execution:{service_tier:'priority'},models:expect.arrayContaining([{model_id:models[0].model,reasoning_efforts:['high'],default_reasoning_effort:'high',service_tiers:['default','priority']}])});
  } finally { await clients.close(); }
});

it('returns actionable fields for invalid actions through MCP and the shared batch entry', async () => {
  const cases = [
    {tool:'agents',arguments:{action:'create',request_id:'missing-name'},fields:['name']},
    {tool:'agents',arguments:{action:'send',tab_id:'dev-two',request_id:'wrong-target',text:'test'},fields:['tab_id','target_tab_ids']},
    {tool:'agents',arguments:{action:'send',target_tab_ids:['dev-two'],request_id:'wrong-intent',text:'test',intent:'blocker'},fields:['intent']},
    {tool:'agents',arguments:{action:'send',target_tab_ids:['dev-two'],request_id:'wrong-queue',text:'test',after_current_turn:true},fields:['after_current_turn']},
    {tool:'history',arguments:{action:'search',limit:21},fields:['limit']},
    {tool:'feedback',arguments:{action:'list',limit:21},fields:['limit']},
    {tool:'agents',arguments:{action:'list',include_latest:'true'},fields:['include_latest']},
    {tool:'agents',arguments:{action:'reply',reply_to:'fixture',text:'result',request_id:'reply-extra',batch_id:'ignored'},fields:['batch_id']},
    {tool:'agents',arguments:{action:'update_controls',tab_id:'dev-one',request_id:'wrong-execution',execution:{agent_id:'claude'}},fields:['execution.agent_id']},
    {tool:'agents',arguments:{action:'list',project_id:'p',project_name:'q'},fields:['project_id','project_name']},
    {tool:'platform_api',arguments:{action:'describe',endpoint_id:'GET /api/settings',limit:2},fields:['limit']},
    {tool:'projects',arguments:{action:'list',project_id:'p'},fields:['project_id']},
    {tool:'scheduled_tasks',arguments:{action:'runs',task_id:'fixture',limit:51},fields:['limit']},
    {tool:'memory',arguments:{action:'search',history:true},fields:['history']},
    {tool:'skill',arguments:{action:'read',source:'builtin',skill_id:'agent-docs',item_id:'other'},fields:['item_id']},
    {tool:'agents',arguments:{action:'send',request_id:'missing-text',target_tab_ids:['dev-two']},fields:['text']},
    {tool:'memory',arguments:{action:'add',item_id:'fixture',title:'Test',content:'Content'},fields:['request_id','reason','description']},
    {tool:'skill',arguments:{action:'read',source:'builtin',file:'SKILL.md'},fields:['skill_id']},
    {tool:'platform_api',arguments:{action:'search',query:{q:'fixture'}},fields:['query_text']},
    {tool:'history',arguments:{action:'search',query:'fixture',regex:'fixture'},fields:['query','regex']},
    {tool:'projects',arguments:{action:'read'},fields:['project_id']},
    {tool:'scheduled_tasks',arguments:{action:'create',request_id:'missing-task-fields',task:{name:'Fixture'}},fields:['task.prompt','task.schedule_kind','task.schedule_value','task.timezone']},
  ];
  const clients = mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client = await clients.connect('dev-one');
    const calls = cases.map(({tool,arguments:args}) => ({tool,arguments:args}));
    for (const {tool,fields,arguments:args} of cases) {
      const result = await client.callTool({name:tool,arguments:args});
      expect(result).toMatchObject({isError:true,structuredContent:{status_code:400,fields:expect.arrayContaining(fields),
        usage:{tool,example:{action:args.action}}}});
    }
    const badControl = { request_id: 'bad-control', execution: { unrelated: 1 } };
    const reply = await app.inject({ method: 'POST', url: base + '/tabs/dev-one/controls', headers: header('dev-one'), payload: badControl });
    expect(reply.json()).toMatchObject({ fields: expect.arrayContaining(['execution.unrelated']) });
    const batch = await app.inject({method:'POST',url:`${base}/invoke-batch`,headers:header('dev-one'),payload:{calls}});
    expect(batch.json()).toMatchObject({results:cases.map(({fields},index) => ({index,status:'rejected',result:{status_code:400,fields:expect.arrayContaining(fields)}}))});
  } finally { await clients.close(); }
});

it('continues a WeCom notice using its binding IDs through MCP and the Python fallback', async () => {
  const continuation = vi.spyOn(channelSession,'continueChannelNotice').mockResolvedValue('Continued fixture.');
  const address = await app.listen({host:'127.0.0.1',port:0});
  const clients = mcpClients(address);
  try {
    const client = await clients.connect('dev-one');
    const args = {action:'continue_channel_notice',message_id:'fixture-message',route_id:'fixture-route'};
    continuation.mockRejectedValueOnce(new Error('Fixture upstream interruption'));
    const unknown = await client.callTool({name:'agents',arguments:args});
    expect(unknown.structuredContent).toMatchObject({ status_code: 500, error: expect.stringContaining('channel_notices') });
    continuation.mockClear();
    expect(await client.callTool({name:'agents',arguments:{...args,request_id:'unused'}}))
      .toMatchObject({isError:true,structuredContent:{fields:['request_id']}});
    const result = await client.callTool({name:'agents',arguments:args});
    expect(result.structuredContent).toEqual({content:'Continued fixture.'});
    const script = fileURLToPath(new URL('../src/data/agent-skills/agent-docs/scripts/platform_api.py',import.meta.url));
    const env = {...process.env,AGENT_MANAGER_COLLABORATION_URL:address+base,
      AGENT_MANAGER_COLLABORATION_SESSION:header('dev-one').authorization.slice('Bearer '.length)};
    const fallback = () => promisify(execFile)('python3',[script,'continue-channel-notice','--message-id',args.message_id,'--route-id',args.route_id],{env,timeout:5000});
    expect(JSON.parse((await fallback()).stdout)).toEqual(result.structuredContent);
    expect(continuation.mock.calls.map(([,tabId,userId,messageId,routeId])=>[tabId,userId,messageId,routeId])).toEqual([
      ['dev-one',owner,args.message_id,args.route_id],['dev-one',owner,args.message_id,args.route_id],
    ]);
    continuation.mockRejectedValueOnce(new Error('Fixture upstream interruption'));
    await expect(fallback()).rejects.toMatchObject({ stderr: expect.stringContaining('channel-notices') });
  } finally { await clients.close(); }
});

it('advertises the actual collaboration limits and rejects the same oversized inputs over HTTP and MCP', async () => {
  const headers = header('dev-one');
  const caps = (await app.inject({ url: `${base}/capabilities`, headers })).json();
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const client = await clients.connect('dev-one');
    const tools = (await client.listTools()).tools;
    expect(tools.find(tool => tool.name === 'agents')?.inputSchema.properties).toMatchObject({
      timeout_seconds: { maximum: caps.limits.batch_timeout_max },
      text: { maxLength: caps.limits.message_bytes },
    });
    const archive = (await client.callTool({name:'platform_api',arguments:{action:'describe_tool',tool:'history',tool_action:'search'}})).structuredContent;
    expect(archive?.inputSchema).toMatchObject({properties:{
      limit: { maximum: caps.limits.tab_memory.page_size },
      mode:expect.any(Object),
    }});
    expect(archive?.inputSchema).not.toHaveProperty('properties.target_tab_id');
    const lookup=(target_tab_id?:string)=>client.callTool({name:'platform_api',arguments:{action:'invoke_tool',tool:'history',arguments:{action:'search',mode:'fulltext',query:'闲聊 活跃',target_tab_id}}});
    expect((await lookup()).structuredContent).toMatchObject({messages:[]});
    expect((await lookup('dev-two')).structuredContent).toMatchObject({status_code:400});
    const foreignRead=await client.callTool({name:'platform_api',arguments:{action:'invoke_tool',tool:'history',
      arguments:{action:'read',message_id:'1-'+'a'.repeat(32),target_tab_id:'dev-two'}}});
    expect(foreignRead.structuredContent).toMatchObject({status_code:400});
    const timeout = { request_id: 'invalid-timeout', timeout_seconds: caps.limits.batch_timeout_max + 1 };
    const message = { request_id: 'invalid-text', target_tab_ids: ['dev-two'], text: '字'.repeat(Math.floor(caps.limits.message_bytes / 3) + 1) };
    for (const [path, action, payload] of [['/batches', 'open_batch', timeout], ['/messages', 'send', message]] as const) {
      expect((await app.inject({ method: 'POST', url: base + path, headers, payload })).statusCode).toBe(400);
      expect(await client.callTool({ name: 'agents', arguments: { action, ...payload } })).toMatchObject({ isError: true });
      expect((await app.inject({ url: `${base}/operations/${payload.request_id}`, headers })).statusCode).toBe(404);
    }
  } finally { await clients.close(); }
});

it('discovers recovery, pagination, revised feedback and duplicate result handling by task', async () => {
  for (const [q, endpoint] of [['恢复合并前记忆', 'POST /knowledge/:scope/revisions'], ['分页检索技能', 'GET /knowledge'],
    ['记录技能使用效果','POST /knowledge/:scope/revisions'], ['复验反馈','POST /feedback'], ['延时复查','POST /scheduled-tasks'], ['按更新时间查询反馈', 'GET /feedback'], ['提交反馈线索', 'POST /feedback'], ['重复回传结果', 'POST /messages'],
    ['向运行中的 agent 即时发送消息', 'POST /messages'], ['待回传任务补充通知', 'POST /messages'], ['批次唤醒被拒绝', 'GET /batches/:id']]) {
    const response = await app.inject({ url: base + '/apis', headers: header('dev-one'), query: { q, method:endpoint.split(' ')[0] } });
    expect(response.json().endpoints).toContainEqual(expect.objectContaining({ endpoint_id: endpoint.replace(' /', ` ${base}/`) }));
  }
});

it.each(['memory', 'skill'])('ranks exact %s matches across scopes and pages all visible identities', async kind => {
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const client = await clients.connect('dev-one');
    const title = 'Release verification';
    const add = async (scope: string, item_id: string, label: string) => {
      const saved = await client.callTool({ name: kind, arguments: { action: kind === 'memory' ? 'add' : 'create', scope,
        item_id, title: label, request_id: scope + item_id, description: 'Release steps', content: 'Use the release gate.', reason: 'Verified' } });
      expect(saved.isError).toBeFalsy();
    };
    await add('platform', 'exact', title);
    await add('private-project', 'exact', title + ' secondary');
    const count = kind === 'memory' ? 51 : 6;
    for (let i = 0; i < count; i++) await add('project', 'step-' + i, title + ' step ' + i);
    const search = async (offset?: number) => {
      const page = await client.callTool({ name: kind, arguments: { action: 'search', query: title, offset } });
      expect(page.isError).toBeFalsy();
      return page.structuredContent as {items: { scope: string; id: string }[]; next_offset?: number};
    };
    const first = await search();
    expect(first.items[0]).toMatchObject({ scope: 'platform', id: 'exact' });
    expect(first.next_offset).toBe(3);
    const all = [...first.items];
    let page = first;
    while (page.next_offset !== undefined) {
      expect(page.next_offset).toBe(all.length);
      expect(page.next_offset).toBeLessThan(count + 2);
      page = await search(page.next_offset);
      all.push(...page.items);
    }
    expect(all).toHaveLength(count + 2);
    expect(new Set(all.map(item => item.scope + item.id)).size).toBe(count + 2);
    const invalid = await app.inject({ url: base + '/knowledge?offset=-1', headers: header('dev-one') });
    expect(invalid.statusCode).toBe(400);
  } finally { await clients.close(); }
});

it('creates, revises, archives and restores shared memory and Skills through MCP', async () => {
  const member = createUser({ username: 'mcp-writer', password: 'isolated-password' }).id;
  setProjectToolAccess({ projectId: 'p', userId: member, canSession: true, canTerminal: false,
    sessionClients: ['claude'], grantedBy: owner });
  tab('mcp-writer-tab', member);
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const [client, outsider] = await Promise.all([clients.connect('mcp-writer-tab'), clients.connect('different-project')]);
    const call = (name: string, action: string, args: Record<string, unknown>) => client.callTool({ name, arguments: { action, ...args } });
    for (const [name, action] of [['memory', 'add'], ['skill', 'create']]) {
      const item_id = `mcp-test-${name}`;
      const change = { item_id, request_id: `${name}-create`, reason: 'Verified in fixture', title: 'Reusable test',
        description: 'Test routine', content: 'Use the project account.' };
      const created = await call(name, action, change);
      expect(created).toMatchObject({ structuredContent: { item: { id: item_id, scope: 'project', revision: 1, kind: name } } });
      if (name === 'memory') {
        const context = await sessionPlatformTools(manager.getSession('mcp-writer-tab')!);
        expect(context.platformToolInstructions).toContain(JSON.stringify({ platform: [], project: [change.title] }));
        expect(context.platformToolInstructions).toContain('read_match=true');
        expect(context.platformToolInstructions).not.toContain(change.content);
        const matches = await call('memory', 'search', { scope: 'project', query: change.title });
        expect(matches.structuredContent).toMatchObject({ items: [{ id: item_id, title: change.title, agent_read_count: 0 }] });
        expect(await call('memory', 'read', { scope: 'project', item_id }))
          .toMatchObject({ structuredContent: { content: change.content + '\n', item: { agent_read_count: 1 } } });
      }
      expect(await call(name, action, change)).toEqual(created);
      expect(await outsider.callTool({ name, arguments: { action: 'read', item_id } })).toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
      expect(await call(name, action, { ...change, scope: 'platform', request_id: `${name}-platform` }))
        .toMatchObject({ isError: true, structuredContent: { status_code: 403 } });
      const update = { ...change, content: 'Review the fixture output.', request_id: `${name}-edit`, base_revision: 1 };
      expect(await call(name, 'update', update)).toMatchObject({ structuredContent: { item: { revision: 2 } } });
      expect(await call(name, 'update', { ...update, request_id: `${name}-outdated` })).toMatchObject({ isError: true, structuredContent: { status_code: 409 } });
      expect(await call(name, 'read', { item_id, history: true })).toMatchObject({ structuredContent: { content: expect.stringContaining('Review the fixture') } });
      if (name === 'skill') {
        const search = await call('skill', 'search', { scope: 'project', query: ' ' });
        expect(search.structuredContent).toMatchObject({ items: [expect.objectContaining({ id: item_id })] });
        expect(search).toEqual(await call('skill', 'search', { scope: 'project' }));
        expect(await call('skill', 'list', {})).toMatchObject({ structuredContent: { skills: expect.arrayContaining([expect.objectContaining({ id: item_id, source: 'project' })]) } });
        expect(await call('skill', 'read', { source: 'project', skill_id: item_id })).toMatchObject({ structuredContent: { files: ['SKILL.md'] } });
        expect(await call('skill', 'read', { source: 'project', skill_id: item_id, file: 'SKILL.md' }))
          .toMatchObject({ structuredContent: { content: expect.stringContaining('Review the fixture'), agent_read_count: 2 } });
        expect(await call('skill', 'search', { query: change.title, scope: 'project' }))
          .toMatchObject({ structuredContent: { items: [{ id: item_id, agent_read_count: 2 }] } });
      }
      expect(await call(name, 'delete', { item_id, base_revision: 2, request_id: `${name}-archive`, reason: 'Archived in fixture' }))
        .toMatchObject({ structuredContent: { item: { revision: 3, archived: true } } });
      expect(await call(name, 'search', { query: 'Reusable test', scope: 'project' })).toMatchObject({ structuredContent: { items: [] } });
      if (name === 'memory') {
        const context = await sessionPlatformTools(manager.getSession('mcp-writer-tab')!);
        expect(context.platformToolInstructions).not.toContain(change.title);
      }
      expect(await call(name, 'restore', { item_id, revision: 1, base_revision: 3, request_id: `${name}-old`, reason: 'Try superseded content' }))
        .toMatchObject({ isError: true, structuredContent: { status_code: 400 } });
      expect(await call(name, 'restore', { item_id, revision: 3, base_revision: 3, request_id: `${name}-restore`, reason: 'Recover archived fixture' }))
        .toMatchObject({ structuredContent: { item: { revision: 4, archived: false } } });
      expect(await call(name, 'read', { item_id })).toMatchObject({ structuredContent: { content: expect.stringContaining('Review the fixture') } });
    }
  } finally { await clients.close(); }
});

it('creates, reuses, collects results from and closes a child via the agents MCP tool', async () => {
  const adapter = getAgent('claude');
  const spawn = vi.spyOn(manager, 'spawnSession').mockImplementation(async id => {
    getDb().prepare("UPDATE sessions SET status='running',native_session_id=? WHERE id=?").run(native, id);
  });
  vi.spyOn(adapter.input, 'submit').mockResolvedValue(true);
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const [parent, outsider] = await Promise.all([clients.connect('dev-one'), clients.connect('different-project')]);
    const agentsTool = (await parent.listTools()).tools.find(tool => tool.name === 'agents');
    expect(agentsTool?.description).toContain('include_latest=true');
    expect(agentsTool?.inputSchema.properties).toMatchObject({
      reply_to: { description: expect.stringContaining('original task handoff message ID') },
      reviewed_result_id: { description: expect.stringContaining('result message ID') },
    });
    expect(agentsTool?.inputSchema.properties?.reply_to).toMatchObject({description:expect.stringContaining('intent=note')});
    const call = async (client: McpClient, action: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name: 'agents', arguments: { action, ...args } });
    const create = { request_id: 'child-create', name: 'Review work', initial_message: 'Check the fixture.' };
    const created = await call(parent, 'create', create);
    expect(created).toMatchObject({ structuredContent: { result: { launch_status: 'ready', parent_tab_id: 'dev-one', initial_message_status: 'submitted' } } });
    const { tab_id, initial_message_id } = created.structuredContent!.result as { tab_id: string; initial_message_id: string };
    const child = await clients.connect(tab_id);
    expect(await call(parent, 'create', create)).toEqual(created);
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(await call(parent, 'list', { children: true })).toMatchObject({ structuredContent: { tabs: [expect.objectContaining({ tab_id })] } });
    expect(await call(outsider, 'read', { tab_id })).toMatchObject({ structuredContent: { tab_id, parent_tab_id: 'dev-one' } });
    expect(await call(child, 'read_message', { message_id: initial_message_id })).toMatchObject({ structuredContent: { message: { content: 'Check the fixture.' } } });
    expect(await call(child, 'reply', { request_id: 'first-result', reply_to: initial_message_id, text: 'First check passed.', intent: 'result' }))
      .toMatchObject({ structuredContent: { result: { results: [expect.objectContaining({ status: 'submitted' })] } } });
    const open = await call(parent, 'open_batch', { request_id: 'open-review' });
    const { batch_id } = open.structuredContent!.result as { batch_id: string };
    expect(await call(outsider, 'read_batch', { batch_id })).toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    const sent = await call(parent, 'send', { request_id: 'follow-up', intent: 'task', text: 'Check it again.', target_tab_ids: [tab_id], batch_id });
    const { message_id } = (sent.structuredContent!.result as { results: Array<{ message_id: string }> }).results[0];
    expect(await call(parent, 'operation', { request_id: 'follow-up' })).toEqual(sent);
    const returned = await call(child, 'reply', { request_id: 'child-result', reply_to: message_id, text: 'The check passed.', intent: 'result' });
    const resultId = (returned.structuredContent!.result as { results: Array<{ message_id: string }> }).results[0].message_id;
    expect(await call(parent, 'inbox')).toMatchObject({ structuredContent: { messages: expect.arrayContaining([expect.objectContaining({ message_id: resultId })]) } });
    expect(await call(parent, 'read_message', { message_id: resultId })).toMatchObject({ structuredContent: { message: { content: 'The check passed.' } } });
    expect(await call(parent, 'seal_batch', { batch_id, request_id: 'seal-review' })).toMatchObject({ structuredContent: { result: { sealed: true } } });
    expect(await call(parent, 'read_batch', { batch_id })).toMatchObject({ structuredContent: { batch_id, sealed: true } });
    getDb().prepare("UPDATE sessions SET status='completed' WHERE id=?").run(tab_id);
    getDb().prepare("INSERT INTO user_ui_state(user_id,key,value) VALUES(?,'project:p',?) ON CONFLICT(user_id,key) DO UPDATE SET value=excluded.value")
      .run(owner, JSON.stringify({ terminalInstances: [{ id: tab_id }] }));
    expect(await call(parent, 'close', { tab_id, request_id: 'close-child', reviewed_result_id: resultId }))
      .toMatchObject({ structuredContent: { result: { status: 'closed', history_status: 'retained' } } });
    expect(manager.getSession(tab_id)).toBeTruthy();
  } finally { await clients.close(); }
});

it('returns only the originating tab’s changes while other eligible tabs can read current knowledge', async () => {
  const member = createUser({ username: 'card-reader', password: 'isolated-password' }).id;
  setProjectToolAccess({ projectId: 'p', userId: member, canSession: true, canTerminal: false,
    sessionClients: ['claude'], grantedBy: owner });
  tab('card-reader-tab', member);
  const cookieFor = (userId: string) => ({ cookie: `${sessionCookieName()}=${createSession(userId)}` });
  const ownerCookie = cookieFor(owner);
  const memberCookie = cookieFor(member);
  const cards = (tabId: string, headers = ownerCookie) => app.inject({ url: `/api/knowledge/tabs/${tabId}/changes`, headers });
  const writer = header('dev-one');
  const note = { operation: 'write', item_id: 'card-fixture', kind: 'memory', base_revision: 0,
    request_id: 'card-create', reason: 'Fixture', title: '跨 agent 记忆', description: 'Fixture', content: 'Body' };
  const write = (scope: string) => app.inject({ method: 'POST', url: `${base}/knowledge/${scope}/revisions`, headers: writer, payload: note });
  expect((await write('project')).statusCode).toBe(200);
  expect((await write('platform')).statusCode).toBe(200);
  expect((await write('private-project')).statusCode).toBe(200);
  const sourceCards = (await cards('dev-one')).json().changes;
  expect(sourceCards.map((change: { scope: string }) => change.scope).sort()).toEqual(['platform', 'private-project', 'project']);
  expect((await cards('dev-two')).json()).toEqual({ changes: [] });
  expect((await cards('different-project')).json()).toEqual({ changes: [] });
  expect((await cards('card-reader-tab', memberCookie)).json()).toEqual({ changes: [] });
  expect((await cards('dev-one', memberCookie)).statusCode).toBe(404);

  const read = (tabId: string, scope: string) => app.inject({
    url: `${base}/knowledge/${scope}/memory/${note.item_id}`, headers: header(tabId),
  });
  expect((await read('card-reader-tab', 'project')).json()).toMatchObject({ content: 'Body\n' });
  expect((await read('different-project', 'platform')).json()).toMatchObject({ content: 'Body\n' });
  expect((await read('card-reader-tab', 'private-project')).statusCode).toBe(404);
});

it('writes project and platform knowledge immediately and exposes the source agent’s saved diffs', async () => {
  const member = createUser({ username: 'learner', password: 'isolated-password' }).id;
  setProjectToolAccess({ projectId: 'p', userId: member, canSession: true, canTerminal: false,
    sessionClients: ['claude'], grantedBy: owner });
  tab('learner-tab', member);
  const ownerCookie = `${sessionCookieName()}=${createSession(owner)}`;
  const memberCookie = `${sessionCookieName()}=${createSession(member)}`;
  const browse = (tabId: string, q: string) => app.inject({ url: `${base}/knowledge?q=${encodeURIComponent(q)}`, headers: header(tabId) });
  const write = (scope: string, payload: object, id = 'learner-tab') => app.inject({ method: 'POST',
    url: `${base}/knowledge/${scope}/revisions`, payload, headers: header(id) });
  const item = { operation: 'write', item_id: 'verify-table', kind: 'skill', base_revision: 0,
    request_id: 'skill-first', reason: 'Confirmed by isolated keyboard test', title: 'Keyboard table workflow',
    description: 'Verify keyboard interaction before release.', keywords: ['表格', '回归'], content: 'Use the fixture keyboard harness.' };
  const cardPath = '/api/knowledge/tabs/learner-tab/changes';
  const cards = (path = cardPath, cookie = memberCookie) => app.inject({ url: path, headers: { cookie } });
  const signals: string[] = [];
  const off = subscribe(event => {
    if (event.type === 'knowledge.changed' && event.session_id) signals.push(event.session_id);
  });
  try {
    const created = await write('project', item);
    expect(created.statusCode).toBe(200);
    expect(created.json().item).toMatchObject({ id: 'verify-table', revision: 1 });
    expect(signals).toEqual(['learner-tab']);
  } finally { off(); }
  expect((await write('project', item)).json().item.revision).toBe(1);
  expect((await write('project', { ...item, content: 'Changed request' })).statusCode).toBe(409);
  expect((await write('platform', item)).statusCode).toBe(403);
  expect((await app.inject({ method: 'POST', url: '/api/knowledge/revisions?project_id=q', payload: item,
    headers: { cookie: memberCookie } })).statusCode).toBe(404);
  expect((await browse('dev-two', '表格 回归')).json().items).toEqual([expect.objectContaining({ id: 'verify-table', revision: 1 })]);
  expect((await browse('different-project', '表格')).json().items).toEqual([]);
  expect((await browse('dev-two', 'keyboard harness')).json().items).toEqual([]);
  expect((await app.inject({ url: `${base}/knowledge?scope=project&project_id=q`, headers: header('learner-tab') })).statusCode).toBe(404);
  const skillUrl = '/api/skills/tab/project/verify-table?file=SKILL.md';
  const skillForTab = (await app.inject({ url: skillUrl, headers: header('dev-two') })).json();
  expect(skillForTab.content).toContain(item.content);
  expect(skillForTab.agent_read_count).toBe(1);
  expect(skillForTab).not.toHaveProperty('file_path');
  expect((await app.inject({ url: skillUrl, headers: header('different-project') })).statusCode).toBe(404);
  const skillDirectory = join(dirname(config.dbPath), 'knowledge', 'projects', 'p', 'skills', 'verify-table');
  const skillFile = join(skillDirectory, 'SKILL.md');
  expect(await readFile(skillFile, 'utf8')).toContain('name: verify-table');
  await mkdir(join(skillDirectory, 'references'));
  await writeFile(join(skillDirectory, 'references', 'checklist.md'), 'Keyboard checklist\n');
  expect((await cards()).json().changes).toEqual([expect.objectContaining({ id: 'verify-table', revision: 1, operation: 'write' })]);
  expect((await cards(cardPath, ownerCookie)).statusCode).toBe(404);
  const builtin = (await cards('/api/skills/library/builtin/agent-docs?file=SKILL.md')).json();
  expect(builtin.file_path).toMatch(/\/agent-docs\/SKILL\.md$/);
  expect(await readFile(builtin.file_path, 'utf8')).toBe(builtin.content);
  expect((await cards(cardPath + '/project/skill/verify-table/1')).json()).toMatchObject({
    is_current: true, after: expect.stringContaining(item.content), reason: item.reason,
    keywords: item.keywords, marks: { body: [expect.objectContaining({ kind: 'added' })] }, body_path: skillFile,
  });

  const directoryUrl = '/api/knowledge/items/skill/verify-table/files';
  const filePath = join(skillDirectory, 'references', 'guide.md');
  await writeFile(filePath, 'Project Skill fixture guide.');
  expect((await cards(directoryUrl + '?project_id=p')).json()).toEqual({
    root: item.title, files: ['SKILL.md', 'references/checklist.md', 'references/guide.md'],
  });
  expect((await cards(`${directoryUrl}?project_id=p&file=references%2Fguide.md`)).json()).toMatchObject({
    file_path: filePath, content: 'Project Skill fixture guide.',
  });
  const attachment = await cards(`${directoryUrl}?project_id=p&file=references%2Fguide.md&download=1`);
  expect(attachment.headers['content-disposition']).toContain('attachment;');
  expect(attachment.body).toBe('Project Skill fixture guide.');
  expect((await cards(directoryUrl + '?project_id=q')).statusCode).toBe(404);
  expect((await cards(directoryUrl + '?project_id=p&file=..%2Findex.json')).statusCode).toBe(404);
  expect((await cards(directoryUrl + '?scope=platform&revision=1')).statusCode).toBe(403);
  expect((await cards(directoryUrl + '?project_id=p&revision=1', ownerCookie)).statusCode).toBe(200);

  const memory = { ...item, item_id: 'table-defaults', kind: 'memory', request_id: 'pinned-note',
    title: 'Project table convention', content: 'Pinned fixture project convention.' };
  expect((await write('project', {...memory, startup:true})).statusCode).toBe(400);
  expect((await write('project', memory)).json().item).toMatchObject({ revision: 1, startup: false });
  for (const id of ['dev-one', 'dev-two']) {
    const details = await sessionPlatformTools(manager.getSession(id)!);
    const instructions = details.platformSkillInstructions ?? details.platformToolInstructions;
    expect(instructions).toContain('<agents_platform_skills>');
    expect(instructions).toContain('id: agent-docs)');
    expect(instructions).toContain('id: project-design)');
    expect(instructions).not.toContain('id: visualization-design)');
    expect(instructions).toContain('流程图');
    expect(instructions).toContain('id: ui-design)');
    expect(instructions).toContain('id: verify-table)');
    expect(instructions).toContain(JSON.stringify({ platform: [], project: [memory.title] }));
    expect(instructions).not.toContain(memory.content);
    expect(instructions).not.toContain(item.content);
  }
  const claude = manager.getSession('dev-one')!;
  const launchTools = await sessionPlatformTools(claude);
  saveManagedKnowledgeContext(sessionAgentContext(claude, launchTools), native);
  const platformInfo = await cards('/api/sessions/dev-one/conversation?include_context=true', ownerCookie);
  expect(platformInfo.statusCode).toBe(200);
  expect(platformInfo.json().startup_context).toContainEqual(expect.objectContaining({text: launchTools.platformToolInstructions}));
  expect(platformInfo.json().managed_knowledge_context.text).toContain(memory.title);
  expect(platformInfo.json().managed_knowledge_context.text).toContain('id: agent-docs)');
  expect(platformInfo.json().managed_knowledge_context.text).toContain(item.title);
  expect(platformInfo.body).not.toContain(memory.content);
  expect((await sessionPlatformTools(manager.getSession('different-project')!)).platformToolInstructions).not.toContain(memory.title);
  const twoPages = await Promise.all([0, 1].map(offset => cards(`/api/knowledge?project_id=p&limit=1&offset=${offset}&preview=1`)));
  expect(twoPages.map(page => page.json().items[0])).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: 'table-defaults', preview: memory.content }),
    expect.objectContaining({ id: 'verify-table', preview: item.content }),
  ]));
  const discovery = await app.inject({ url: base + '/apis', query: { q: '保留记忆关键词', method: 'POST' }, headers: header('dev-one') });
  expect(discovery.json().endpoints[0].endpoint_id).toBe('POST ' + base + '/knowledge/:scope/revisions');
  const invalid = await write('project', { ...memory, keywords: Array(14).fill('超限') });
  expect(invalid.statusCode).toBe(400);
  expect(invalid.json()).toMatchObject({ fields: ['keywords'], error: expect.stringMatching(/最多 12.*80/) });
  const revised = { ...memory, keywords: undefined, base_revision: 1, request_id: 'pinned-note-update', content: 'Updated fixture project convention.' };
  expect((await write('project', revised)).json().item.revision).toBe(2);
  const memoryDirectory = join(dirname(config.dbPath), 'knowledge', 'projects', 'p', 'memory');
  expect(await readdir(memoryDirectory)).toEqual(['table-defaults.md']);
  expect(await readFile(join(memoryDirectory, 'table-defaults.md'), 'utf8')).toBe(revised.content + '\n');
  expect((await cards(cardPath + '/project/memory/table-defaults/2')).json()).toMatchObject({
    is_current: true, after: revised.content + '\n', change: { revision: 2 }, keywords: memory.keywords,
    marks: { keywords: [], body: expect.arrayContaining([expect.objectContaining({ kind: 'modified' })]) },
  });
  const metadataOnly = { ...revised, base_revision: 2, request_id: 'pinned-note-keywords', keywords: ['推送', '怎么推送'] };
  expect((await write('project', metadataOnly)).json().item.revision).toBe(3);
  const metadataDiff = await cards(cardPath + '/project/memory/table-defaults/3');
  expect(metadataDiff.json()).toMatchObject({
    after: revised.content + '\n', marks: { body: [], keywords: expect.any(Array) }, keywords: metadataOnly.keywords,
  });
  expect(metadataDiff.json()).not.toHaveProperty('before');
  expect((await cards(cardPath + '/project/memory/table-defaults/2')).json()).toMatchObject({ is_current: false, after: null });
  const historical = await cards('/api/knowledge/items/memory/table-defaults?project_id=p&revision=2');
  expect(historical.statusCode).toBe(200);
  expect(historical.json()).toMatchObject({item:{revision:2},content:revised.content+'\n'});
  const currentMemory = await cards('/api/knowledge/items/memory/table-defaults?project_id=p');
  expect(currentMemory.json()).toMatchObject({ content: revised.content + '\n', body_path: join(memoryDirectory, 'table-defaults.md'),
    item: { agent_read_count: 0 } });
  expect((await cards('/api/knowledge?project_id=p&kind=memory&preview=1')).json().items)
    .toMatchObject([{ id: memory.item_id, agent_read_count: 0 }]);
  expect((await cards('/api/knowledge?project_id=p&kind=skill&preview=1')).json().items)
    .toMatchObject([{ id: item.item_id, agent_read_count: 1 }]);
  const disk = await readFile(join(dirname(memoryDirectory), 'index.json'), 'utf8');
  expect(disk).not.toContain(memory.content);
  expect(disk).not.toContain(revised.content);
  expect((await cards(cardPath + '/project/memory/table-defaults/3', ownerCookie)).statusCode).toBe(404);
  expect((await cards(cardPath + '/platform/memory/table-defaults/2')).statusCode).toBe(404);

  const global = { ...memory, title: 'Shared platform convention', content: 'Generalized platform convention.', request_id: 'platform-write' };
  expect((await write('platform', global, 'dev-one')).json().item).toMatchObject({ scope: 'platform', revision: 1 });
  expect((await browse('different-project', 'table-defaults')).json().items).toEqual([expect.objectContaining({ scope: 'platform' })]);
  const globalContext = (await sessionPlatformTools(manager.getSession('different-project')!)).platformToolInstructions;
  expect(globalContext).toContain(JSON.stringify({ platform: [global.title], project: [] }));
  expect(globalContext).not.toContain(global.content);
  const promote = (cookie: string) => app.inject({ method: 'POST', url: '/api/knowledge/promote', headers: { cookie }, payload: {
    project_id: 'p', source_kind: 'skill', source_id: item.item_id, source_revision: 1,
    change: { ...item, content: 'Generic cross-project keyboard workflow.', request_id: 'platform-promotion' },
  } });
  expect((await promote(memberCookie)).statusCode).toBe(403);
  expect((await promote(ownerCookie)).json().item).toMatchObject({ scope: 'platform', revision: 1 });
  const outside = (await browse('different-project', '表格')).json().items;
  expect(outside.every((entry: { scope: string }) => entry.scope === 'platform')).toBe(true);
  expect(outside).toContainEqual(expect.objectContaining({ scope: 'platform', id: 'verify-table' }));

  const updates = await Promise.all(['Revised instructions.', 'Competing instructions.'].map((content, i) => write('project', {
    ...item, request_id: `update-${i}`, content, base_revision: 1,
  })));
  expect(updates.map(response => response.statusCode).sort()).toEqual([200, 409]);
  const lifecycle = async (operation: 'archive' | 'restore', base_revision: number, revision?: number) => {
    const change = await write('project', { item_id: 'verify-table', kind: 'skill', operation, base_revision,
      request_id: `skill-${operation}`, reason: 'Verified package lifecycle', ...(revision ? { revision } : {}) });
    expect(change.statusCode).toBe(200);
    expect(change.json().item.revision).toBe(base_revision + 1);
  };
  await lifecycle('archive', 2);
  expect((await app.inject({ url: skillUrl, headers: header('dev-two') })).statusCode).toBe(404);
  expect((await cards(directoryUrl + '?project_id=p')).statusCode).toBe(404);
  expect((await cards(directoryUrl + '?project_id=p&revision=1', ownerCookie)).statusCode).toBe(404);
  const historyUrl = `${base}/knowledge/project/skill/verify-table`;
  const history = (await app.inject({ url: historyUrl + '?history=1', headers: header('learner-tab') })).json();
  expect(history).toMatchObject({ item: { archived: true }, history: [{ revision: 3 }] });
  expect((await app.inject({ url: historyUrl + '?revision=1', headers: header('learner-tab') })).statusCode).toBe(404);
  expect((await cards(cardPath + '/project/skill/verify-table/1/files')).statusCode).toBe(404);
  await lifecycle('restore', 3, 3);
  const latestSkill = (await app.inject({ url: skillUrl, headers: header('dev-two') })).json().content;
  expect(latestSkill).toMatch(/(?:Revised|Competing) instructions/);
  expect(await readFile(skillFile, 'utf8')).toBe(latestSkill);
  expect(await readdir(dirname(skillDirectory))).toEqual(['verify-table']);
  expect((await app.inject({ url: '/api/skills/tab/project/verify-table?file=references/checklist.md', headers: header('dev-two') })).json())
    .toMatchObject({ content: 'Keyboard checklist\n' });
  expect(await readFile(join(dirname(memoryDirectory), '.pending-write.json'), 'utf8').catch(error => error.code)).toBe('ENOENT');
  const fileEndpoint = 'GET /api/knowledge/items/skill/:id/files';
  const browseEndpoint = 'GET /api/knowledge';
  const catalogLookup = (query: string) => app.inject({ url: `${base}/apis?${query}`, headers: header('dev-two') });
  const byKeyword = await catalogLookup(new URLSearchParams({ q: '查看共享 Skill 文件', method: 'GET' }).toString());
  expect(byKeyword.json().endpoints).toContainEqual(expect.objectContaining({ endpoint_id: fileEndpoint, access: 'platform', transport: 'http' }));
  for (const endpoint_id of [fileEndpoint, browseEndpoint]) {
    const details = await catalogLookup(new URLSearchParams({ endpoint_id }).toString());
    expect(details.json().endpoint).toMatchObject({ endpoint_id, access: 'platform' });
  }
  expect((await app.inject({ url: directoryUrl + '?project_id=p', headers: header('dev-two') })).statusCode).toBe(403);

  const apiSearch = await app.inject({ url: `${base}/apis?method=POST&q=${encodeURIComponent('学习 已验证')}`, headers: header('dev-two') });
  expect(apiSearch.json().endpoints).toEqual(expect.arrayContaining([
    expect.objectContaining({ endpoint_id: `POST ${base}/knowledge/:scope/revisions` }),
  ]));
});

it('ranks frequently read entries in the bounded project memory and shared Skill catalogs', async () => {
  const headers = header('dev-two');
  const publish = async (kind: 'memory' | 'skill', count: number) => {
    for (let i = 0; i < count; i++) {
      const item_id = `${kind}-${i}`;
      const response = await app.inject({ method: 'POST', url: `${base}/knowledge/project/revisions`, headers, payload: {
        kind, item_id, title: `Catalog ${item_id}`, description: 'Test startup capacity', content: 'Fixture content',
        reason: 'Test startup capacity', operation: 'write', request_id: item_id, base_revision: 0,
      } });
      expect(response.statusCode).toBe(200);
      if (i === 0) {
        const path = `${base}/knowledge/project/${kind}/${item_id}`;
        await Promise.all([app.inject({ url: path, headers }), app.inject({ url: path, headers })]);
      }
    }
  };
  await publish('memory', 21);
  await publish('skill', 9);
  const context = await sessionPlatformTools(manager.getSession('dev-two')!);
  const prompt=context.platformSkillInstructions!;
  const memory=prompt.match(/<agents_knowledge>\n[\s\S]*?\n<\/agents_knowledge>/)![0];
  const skills=prompt.match(/<agents_platform_skills>\n[\s\S]*?\n<\/agents_platform_skills>/)![0];
  expect(JSON.parse(memory.split('\n').at(-2)!).project).toHaveLength(20);
  for (const {id} of agentDescriptors()) {
    const {launch}=getAgent(id);
    if (!launch.supportsPlatformTools) continue;
    const tabId='catalog-'+id;
    tab(tabId,owner,'p',id);
    const tools=await sessionPlatformTools(manager.getSession(tabId)!);
    const text=tools.platformSkillInstructions ?? tools.platformToolInstructions!;
    expect(text,id).toContain(memory);
    expect(text,id).toContain('"Catalog skill-0"');
    expect(text,id).not.toContain('Fixture content');
    expect(text.includes('Builtin entry'),id).toBe(!launch.mcpOnlySkills);
  }
  expect(context.platformSkillInstructions).toContain('"project":["Catalog memory-0",');
  expect(context.platformSkillInstructions).toContain('"Catalog skill-0"');
  expect(context.platformSkillInstructions).toContain('skill.search');
  expect(context.platformSkillInstructions).toContain('目录已节选');
  expect(context.platformSkillInstructions).not.toContain('"Catalog skill-1"');
  const omitted=await app.inject({url:base+'/knowledge',query:{kind:'skill',q:'Catalog skill-1'},headers});
  expect(omitted.json().items[0]).toMatchObject({id:'skill-1'});
  expect(skills.match(/\.claude[\\/]skills[\\/]/g)).toHaveLength(1);
  expect(context.platformSkillInstructions).not.toContain('Fixture content');
  const search = await app.inject({ url: `${base}/knowledge`, query: { kind: 'memory', q: 'Catalog memory-1' }, headers });
  expect(search.json().items[0]).toMatchObject({ id: 'memory-1', agent_read_count: 0 });
  const popular = await app.inject({ url: `${base}/knowledge`, query: { kind: 'memory', q: 'Catalog memory-0' }, headers });
  expect(popular.json().items[0]).toMatchObject({ id: 'memory-0', agent_read_count: 2 });
});

it('notifies authorized online agents with changed entry metadata and skips retried revisions', async () => {
  let signalCodex!: (busy:boolean) => void;
  const refresh = ['claude', 'codex'].map(id => {
    const adapter = getAgent(id);
    vi.spyOn(adapter.stream, 'observe').mockImplementation((_context, emit) => {
      const state = (busy:boolean) => emit({type:'snapshot', busy, connected:true, stage:busy?'finishing':'idle',
        turn_id:'turn', started_at:null, completed_at:null, compaction:null, messages:[], activities:[], interactions:[]});
      if (id === 'codex') signalCodex = state;
      state(true);
      return Object.assign(() => {}, { respond: () => false });
    });
    vi.spyOn(adapter.runtime, 'read').mockResolvedValue({
      source: 'fixture', state: 'idle', session_id: native, last_activity_at: null,
      observed_at: new Date().toISOString(), reason: 'Isolated runtime',
    });
    return vi.spyOn(adapter.launch, 'notifyPlatformKnowledge').mockResolvedValue(undefined);
  });
  const ids = ['dev-one', 'dev-two', 'different-project', 'different-owner'];
  const headers = header('dev-one');
  try {
    for (const id of ids) {
      getDb().prepare("UPDATE sessions SET agent_session_host = 'managed' WHERE id = ?").run(id);
      attachManagedAgent(manager.getSession(id)!);
    }
    const payload = { operation: 'write', kind: 'memory', item_id: 'recent-rule', request_id: 'recent-rule', base_revision: 0,
      title: 'Project publication rule', description: 'Fixture', content: 'Private fixture body', reason: 'Fixture' };
    const write = (scope: string, data: object) => app.inject({ method: 'POST', url: `${base}/knowledge/${scope}/revisions`, headers, payload: data });
    expect((await write('project', payload)).statusCode).toBe(200);
    await vi.waitFor(() => expect(refresh[0]).toHaveBeenCalledTimes(2));
    expect(refresh[1]).not.toHaveBeenCalled();
    signalCodex(false);
    signalCodex(false);
    await vi.waitFor(() => {
      expect(refresh[0]).toHaveBeenCalledTimes(2);
      expect(refresh[1]).toHaveBeenCalledTimes(1);
    });
    for (const [index, call] of refresh.entries()) {
      const [context, update] = call.mock.calls.find(([entry]) => entry.session.id === ids[index])!;
      expect(update).toEqual({ changes: [{ scope: 'project', kind: 'memory', id: 'recent-rule', title: payload.title, revision: 1, operation: 'write' }] });
      expect(context.platformToolInstructions).toBeUndefined();
    }
    expect((await write('project', payload)).statusCode).toBe(200);
    expect((await write('platform', { ...payload, kind: 'skill', request_id: 'global-rule' })).statusCode).toBe(200);
    await vi.waitFor(() => {
      expect(refresh[0]).toHaveBeenCalledTimes(5);
      expect(refresh[1]).toHaveBeenCalledTimes(2);
    });
    expect(refresh[0].mock.calls.slice(2).map(([context]) => context.session.id).sort())
      .toEqual(['dev-one', 'different-owner', 'different-project']);
    expect((await write('private-platform', { ...payload, item_id: 'personal-update', request_id: 'personal-update',
      title: 'Personal online publication' })).statusCode).toBe(200);
    await vi.waitFor(() => {
      expect(refresh[0]).toHaveBeenCalledTimes(7);
      expect(refresh[1]).toHaveBeenCalledTimes(3);
    });
    expect(refresh[0].mock.calls.slice(5).map(([context]) => context.session.id).sort()).toEqual(['dev-one', 'different-project']);
    for (const [context, update] of [...refresh[0].mock.calls.slice(5), ...refresh[1].mock.calls.slice(2)]) {
      expect(context.platformToolInstructions).toBeUndefined();
      expect(update.changes).toEqual([expect.objectContaining({ scope: 'private-platform', id: 'personal-update', title: 'Personal online publication' })]);
    }
    const grant = (allowed: boolean) => app.inject({ method: 'PUT', url: `${base}/knowledge/access`, headers,
      query: { scope: 'private-platform', kind: 'memory', item_id: 'personal-update' }, payload: { user_id: other, allowed } });
    expect((await grant(true)).statusCode).toBe(200);
    await vi.waitFor(() => expect(refresh[0].mock.lastCall).toMatchObject([
      { session: { id: 'different-owner' } }, { changes: [{ id: 'personal-update', operation: 'grant', owner_id: owner }] },
    ]));
    expect((await write('project', { ...payload, content: 'Revised content only', base_revision: 1, request_id: 'recent-rule-update' })).statusCode).toBe(200);
    await vi.waitFor(() => expect(refresh[1].mock.lastCall?.[1].changes).toEqual([
      expect.objectContaining({ id: 'recent-rule', title: payload.title, revision: 2 }),
    ]));
    expect((await grant(false)).statusCode).toBe(200);
    await vi.waitFor(() => expect(refresh[0].mock.lastCall).toMatchObject([
      { session: { id: 'different-owner' } }, { changes: [{ id: 'personal-update', operation: 'revoke', owner_id: owner }] },
    ]));
  } finally { for (const id of ids) detachManagedAgent(id); }
});

it('limits personal memory and Skill files to their owner across projects and managed adapters', async () => {
  const member = createUser({ username: 'private-writer', password: 'isolated-password' }).id;
  for (const projectId of ['p', 'q']) {
    setProjectToolAccess({ projectId, userId: member, canSession: true, canTerminal: false,
      sessionClients: ['claude', 'codex'], grantedBy: owner });
  }
  tab('private-writer', member);
  tab('private-writer-codex', member, 'q', 'codex');
  tab('already-shared', member);
  getDb().prepare("INSERT INTO session_user_access(session_id,user_id,level) VALUES('already-shared',?,'read')").run(other);
  const cookie = `${sessionCookieName()}=${createSession(member)}`;
  const otherCookie = `${sessionCookieName()}=${createSession(other)}`;
  const authenticated = (id: string, url: string) => app.inject({ url, headers: header(id) });
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const agent = await clients.connect('private-writer');
    for (const [scope, title] of [['private-platform', 'Personal cross-project'], ['private-project', 'Personal project only']]) {
      for (const [name, action] of [['memory', 'add'], ['skill', 'create']]) {
        const result = await agent.callTool({ name, arguments: { action, scope, item_id: 'personal-note',
          request_id: scope + '-' + name, title: title + ' ' + name, description: 'Fixture only',
          reason: 'Test owner isolation', content: 'Only the owner can read this fixture' } });
        expect(result).toMatchObject({ structuredContent: { item: { scope, kind: name, revision: 1 } } });
      }
    }
    const browserUrl = '/api/knowledge/items/memory/personal-note?scope=private-platform';
    const memory = await app.inject({ url: browserUrl, headers: { cookie } });
    expect(memory.json()).toMatchObject({ content: 'Only the owner can read this fixture\n',
      body_path: join(dirname(config.dbPath), 'knowledge', 'platform', member, 'memory', 'personal-note.md') });
    expect((await app.inject({ url: browserUrl, headers: { cookie: otherCookie } })).statusCode).toBe(404);
    const projectMemory = await app.inject({ url: '/api/knowledge/items/memory/personal-note?scope=private-project&project_id=p',
      headers: { cookie } });
    expect(projectMemory.json().body_path).toBe(join(dirname(config.dbPath), 'knowledge', 'projects', 'p', member, 'memory', 'personal-note.md'));
    const sharedPayload = { operation: 'write', kind: 'memory', item_id: 'personal-note', request_id: 'same-id-shared', base_revision: 0,
      title: 'Existing shared documentation', description: 'Fixture only', content: 'Shared fixture body', reason: 'Test separate catalogs' };
    const shared = await app.inject({ method: 'POST', url: '/api/knowledge/revisions?scope=platform', headers: { cookie: otherCookie },
      payload: sharedPayload });
    expect(shared.statusCode).toBe(200);
    const sharedMemory = await app.inject({ url: '/api/knowledge/items/memory/personal-note?scope=platform', headers: { cookie } });
    expect(sharedMemory.json()).toMatchObject({ content: 'Shared fixture body\n',
      body_path: join(dirname(config.dbPath), 'knowledge', 'platform', 'memory', 'personal-note.md') });
    const fileUrl = '/api/knowledge/items/skill/personal-note/files?scope=private-platform&file=SKILL.md';
    expect((await app.inject({ url: fileUrl, headers: { cookie } })).json().content).toContain('Only the owner');
    expect((await app.inject({ url: fileUrl, headers: { cookie: otherCookie } })).statusCode).toBe(404);

    const search = await authenticated('private-writer-codex', base + '/knowledge?q=Personal');
    expect(search.json().items.map((item: { scope: string }) => item.scope)).toEqual(['private-platform', 'private-platform', 'platform']);
    const outsider = await authenticated('different-owner', base + '/knowledge?q=Personal');
    expect(outsider.json().items).toMatchObject([{ scope: 'platform', title: 'Existing shared documentation' }]);
    for (const endpoint of [base + '/knowledge/private-platform/memory/personal-note',
      '/api/skills/tab/private-platform/personal-note?file=SKILL.md']) {
      expect((await authenticated('private-writer-codex', endpoint)).statusCode).toBe(200);
      expect((await authenticated('different-owner', endpoint)).statusCode).toBe(404);
      expect((await authenticated('already-shared', endpoint)).statusCode).toBe(404);
    }

    const contextFor = async (id: string) => {
      const context = await sessionPlatformTools(manager.getSession(id)!);
      return context.platformSkillInstructions ?? context.platformToolInstructions;
    };
    const claude = await contextFor('private-writer');
    expect(claude).toContain('Personal cross-project memory');
    expect(claude).toContain('Personal project only skill');
    const codex = await contextFor('private-writer-codex');
    expect(codex).toContain('Personal cross-project memory');
    expect(codex).toContain('Personal cross-project skill');
    expect(codex).not.toContain('Personal project only');
    for (const id of ['different-owner', 'already-shared']) {
      expect(await contextFor(id)).not.toContain('Personal cross-project');
    }
    getDb().prepare("UPDATE sessions SET claude_session_id=? WHERE id='private-writer'").run(native);
    const restorePrivate = await app.inject({ method: 'POST', url: '/api/sessions/resume-claude', headers: { cookie: otherCookie },
      payload: { project_id: 'p', claude_session_id: native } });
    expect(restorePrivate.statusCode).toBe(404);
    getDb().prepare("INSERT INTO platform_ai_channels(id,name,kind,enabled) VALUES('private-group','Fixture','webhook',1)").run();
    getDb().prepare("INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES('private-binding','private-group','fixture-account',?)").run(member);
    const groupChat = receiveMessage({ userId: member, channelId: 'private-group', chatId: 'fixture-group',
      messageId: 'private-group-message', externalUserId: 'fixture-account', content: 'Read platform memory' });
    tab('group-private-read',member,null,'codex');
    getDb().prepare("UPDATE platform_ai_conversations SET session_id='group-private-read' WHERE id=?").run(groupChat.conversation_id);
    const deniedGroup = await app.inject({url:base+'/knowledge/private-platform/memory/personal-note',headers:header('group-private-read')});
    expect(deniedGroup.statusCode).toBe(404);
    expect((await app.inject({ url: '/api/sessions/private-writer-codex', headers: { cookie: otherCookie } })).statusCode).toBe(404);
    const link = (id: string) => app.inject({ method: 'POST', url: '/api/sessions/' + id + '/share-links', headers: { cookie },
      payload: { permission: 'read', expires_at: Date.now() + 10_000 } });
    expect((await link('private-writer')).statusCode).toBe(409);
    vi.spyOn(manager, 'spawnSession').mockImplementation(async id => {
      getDb().prepare("UPDATE sessions SET status='running',native_session_id=? WHERE id=?").run(native, id);
    });
    const create = await app.inject({ method: 'POST', url: '/api/sessions', headers: { cookie },
      payload: { project_id: 'p', project_path: dirname(config.dbPath), cli_type: 'claude', mode: 'session', allow_private_knowledge: false } });
    expect(create.statusCode).toBe(200);
    const shareable = create.json().session.id;
    getDb().prepare("UPDATE sessions SET status='running' WHERE id=?").run(shareable);
    expect(await contextFor(shareable)).not.toContain('Personal cross-project');
    expect((await link(shareable)).statusCode).toBe(201);
  } finally { await clients.close(); }
});

it('migrates old memory and Skills to readable paths and retains current Skill assets', async () => {
  const root = join(dirname(config.dbPath), 'knowledge', 'projects', 'p');
  const oldMemory = 'a'.repeat(32);
  const newMemory = 'b'.repeat(32);
  const oldSkill = 'c'.repeat(32);
  const version = (revision: number, reference: string, title: string) => ({ revision, reference, title,
    archived: false, description: 'Fixture', keywords: [], startup: false, reason: 'Fixture',
    source: { user_id: owner, tab_id: 'dev-one' }, published_by: owner, published_at: '2026-11-29T11:00:00.000Z' });
  const data = { items: [
    { id: 'saved-note', kind: 'memory', versions: [version(1, oldMemory, 'Note'), version(2, newMemory, 'Note')] },
    { id: 'saved-skill', kind: 'skill', versions: [version(1, oldSkill, 'Skill')] },
  ] };
  for (const [id, content] of [[oldMemory, 'Previous note'], [newMemory, 'Current note']]) {
    await mkdir(join(root, 'memory', id), { recursive: true });
    await writeFile(join(root, 'memory', id, 'MEMORY.md'), content + '\n');
  }
  await mkdir(join(root, 'skills', oldSkill, 'scripts'), { recursive: true });
  await writeFile(join(root, 'skills', oldSkill, 'SKILL.md'), 'Original Skill\n');
  await writeFile(join(root, 'skills', oldSkill, 'scripts', 'guide.sh'), 'exit 0\n');
  await writeFile(join(root, 'index.json'), JSON.stringify(data));
  const cookie = `${sessionCookieName()}=${createSession(owner)}`;
  const result = await app.inject({ url: '/api/knowledge/items/memory/saved-note?project_id=p', headers: { cookie } });
  expect(result.json()).toMatchObject({ content: 'Current note\n', body_path: join(root, 'memory', 'saved-note.md') });
  expect(await readdir(join(root, 'memory'))).toEqual(['saved-note.md']);
  expect(await readdir(join(root, 'skills'))).toEqual(['saved-skill']);
  expect(await readFile(join(root, '.legacy', 'memory', oldMemory, 'MEMORY.md'), 'utf8')).toBe('Previous note\n');
  const script = await app.inject({ url: '/api/skills/tab/project/saved-skill?file=scripts/guide.sh', headers: header('dev-two') });
  expect(script.json()).toMatchObject({ content: 'exit 0\n' });
  expect((await app.inject({ url: '/api/knowledge/items/memory/saved-note?project_id=p&revision=1', headers: { cookie } })).statusCode).toBe(404);
});

it('finishes an interrupted file and index update before exposing the entry', async () => {
  const root = join(dirname(config.dbPath), 'knowledge', 'projects', 'p');
  const body = { id: 'recovered', kind: 'memory', content: 'Recovered text\n' };
  const version = { revision: 2, title: 'Recovered note', description: 'Journal test', keywords: [], startup: false, archived: false,
    reason: 'Fixture', source: { user_id: owner }, published_by: owner, published_at: '2026-11-29T11:00:00.000Z' };
  await mkdir(root, { recursive: true });
  const journal = join(root, '.pending-write.json');
  await writeFile(journal, JSON.stringify({ body, data: { layout: 2, items: [{ id: body.id, kind: body.kind, versions: [version] }] } }));
  const result = await app.inject({ url: `${base}/knowledge/project/memory/recovered`, headers: header('dev-two') });
  expect(result.json()).toMatchObject({ content: body.content, item: { revision: 2 } });
  expect(await readFile(join(root, 'memory', 'recovered.md'), 'utf8')).toBe(body.content);
  await expect(readFile(journal)).rejects.toMatchObject({ code: 'ENOENT' });

  await writeFile(journal, JSON.stringify({ removeMemory: { itemId: body.id, references: [] }, data: { layout: 2, items: [] } }));
  const removed = await app.inject({ url: `${base}/knowledge/project/memory/recovered`, headers: header('dev-two') });
  expect(removed.statusCode).toBe(404);
  await expect(readFile(join(root, 'memory', 'recovered.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  await expect(readFile(journal)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('preserves old drafts and their exact versions until a user saves them explicitly', async () => {
  const root = join(dirname(config.dbPath), 'knowledge', 'projects', 'p');
  const id = '1'.repeat(32);
  const draft = { id, reference: id, fingerprint: 'legacy', item_id: 'old-draft', kind: 'memory', operation: 'write',
    base_revision: 0, reason: 'Old draft evidence', source: { user_id: owner, project_id: 'p', tab_id: 'dev-one' },
    title: 'Old draft', description: 'Legacy fixture', keywords: [], startup: false,
    created_at: '2026-11-29T10:00:00.000Z', status: 'pending' };
  const directory = join(root, 'memory', id);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, 'MEMORY.md'), 'Still available\n');
  await writeFile(join(root, 'index.json'), JSON.stringify({ items: [], proposals: [draft] }));
  const cookie = `${sessionCookieName()}=${createSession(owner)}`;
  const read = (url: string) => app.inject({ url, headers: { cookie } });
  const draftPath = `/api/knowledge/drafts/${id}`;
  expect((await read('/api/knowledge?project_id=p')).json().items).toEqual([]);
  expect((await read(`${draftPath}?project_id=p`)).json()).toMatchObject({ draft: { id }, after: 'Still available\n' });
  const save = await app.inject({ method: 'POST', url: `${draftPath}/save?project_id=p`, headers: { cookie }, payload: {} });
  expect(save.json().item).toMatchObject({ id: 'old-draft', revision: 1 });
  expect((await read('/api/knowledge/drafts?project_id=p')).json().drafts).toEqual([]);
  expect((await read('/api/knowledge/items/memory/old-draft?project_id=p')).json()).toMatchObject({
    item: { source: draft.source }, content: 'Still available\n',
  });
});

it.each(['claude', 'codex'])('routes %s child questions and errors to the parent inbox once', async agent => {
  await app.close();
  const parent = 'dev-one', child = 'observed-child';
  tab(child, owner, 'p', agent);
  getDb().prepare('UPDATE sessions SET parent_session_id=? WHERE id=?').run(parent, child);
  const submit = vi.spyOn(getAgent('claude').input, 'submit').mockResolvedValue(true);
  let emit: ((frame: AgentStreamFrame) => void) | undefined;
  // The notification observer subscribes to all active tabs, including the parent.
  for (const id of ['claude', 'codex']) {
    vi.spyOn(getAgent(id).stream, 'observe').mockImplementation((context, observe) => {
      if (id === agent && context.session.id === child) emit = observe;
      return Object.assign(() => {}, { respond: vi.fn() });
    });
  }
  const isolated = Fastify();
  await isolated.register(websocket);
  isolated.addHook('onRequest', authHook);
  await isolated.register(agentRoutes, { prefix: '/api' });
  await isolated.register(agentDocsRoutes, { prefix: '/api' });
  await isolated.register(notificationRoutes, { prefix: '/api' });
  app = await isolated.ready();
  await expect.poll(() => !!emit).toBe(true);
  const failure = { id: 'child-error', role: 'assistant' as const, phase: 'error' as const, text: '执行失败：缺少配置', timestamp: new Date().toISOString(), turn_id: 'error-turn' };
  const prompt = { source: 'fixture', session_id: native, state: 'idle', pending_questions: [
    { id: 'group', turn_id: 'question-turn', questions: [{ id: 'ask-parent', title: '是否保留兼容路径？', options: ['保留', '移除'] }] },
  ] };
  const snapshot = { type: 'snapshot' as const, messages: [failure], interactions: [], activities: [], compaction: null,
    busy: false, connected: true as const, turn_id: 'error-turn', started_at: null, completed_at: null, stage: 'idle' as const };
  const approval = { id: 'file-approval', kind: 'file' as const, turn_id: 'approval-turn', blocking: true,
    submitted: false, title: '确认修改文件', detail: '修改受保护的文件' };
  for (let i = 0; i < 2; i++) {
    emit!({ ...snapshot, interactions: [approval] });
    broadcastEphemeral({ type: 'session.runtime', session_id: child, data: { runtime: prompt } });
  }
  const inbox = async () => (await app.inject({ url: base + '/inbox', headers: header(parent) })).json().messages;
  await expect.poll(inbox).toEqual(expect.arrayContaining([
    expect.objectContaining({ source_tab_id: child, intent: 'blocker', preview: expect.stringContaining('缺少配置') }),
    expect.objectContaining({ source_tab_id: child, intent: 'blocker', preview: expect.stringContaining('是否保留兼容路径') }),
    expect.objectContaining({ source_tab_id: child, intent: 'blocker', preview: expect.stringContaining('修改受保护的文件') }),
  ]));
  await expect.poll(() => submit.mock.calls.length).toBe(3);
  expect(await inbox()).toHaveLength(3);
  const cookie = `${sessionCookieName()}=${createSession(owner)}`;
  expect((await app.inject({ url: '/api/notifications', headers: { cookie } })).json().notifications).toEqual([]);
  expect(claudeRuntime(native)).toBeUndefined();
});

it.each(['claude', 'codex'])('requires internal handoffs for direct input to a %s child', async agent => {
  const child = 'child-input';
  tab(child, owner, 'p', agent);
  getDb().prepare("UPDATE sessions SET parent_session_id='dev-one' WHERE id=?").run(child);
  const submit = vi.spyOn(getAgent(agent).input, 'submit').mockResolvedValue(true);
  const cookie = `${sessionCookieName()}=${createSession(owner)}`;
  const direct = await app.inject({ method: 'POST', url: `/api/sessions/${child}/input`, headers: { cookie },
    payload: { input: '用户直接发送', source: 'conversation' } });
  expect(direct.statusCode).toBe(403);
  expect(direct.json()).toMatchObject({ submission: 'rejected' });
  const handoff = await app.inject({ method: 'POST', url: base + '/messages', headers: header('dev-one'),
    payload: { request_id: 'internal-only', target_tab_ids: [child], text: '请先核对范围' } });
  expect(handoff.json().result.results[0].status).toBe('submitted');
  expect(submit).toHaveBeenCalledTimes(1);
  expect(agentDocsLaunch(manager.getSession(child)!)?.instructions).toContain('通过协作协议向父 agent 提问或请求批准');
  const handoffText = submit.mock.calls[0][1];
  expect(handoffText).toContain('Use agents.reply with intent=result, the original message_id as reply_to');
  expect(handoffText).toContain('intent=blocker for urgent blockers');
  const handed = handoff.json().result.results[0];
  const visible = linkConversationInputs(child, native, [{ id: 'echo', role: 'user', text: submit.mock.calls[0][1],
    timestamp: null, client_id: handed.message_id }]);
  expect(visible[0].text).toBe('请先核对范围');
});

it.each(['claude', 'codex'])('lets only the parent stop a confirmed %s child turn through collaboration', async agent => {
  const child = 'child-turn';
  tab(child, owner, 'p', agent);
  getDb().prepare("UPDATE sessions SET parent_session_id='dev-one' WHERE id=?").run(child);
  const stop = vi.spyOn(getAgent(agent).lifecycle, 'stopTurn').mockResolvedValue(true);
  const call = (source: string, request_id: string, native_id = native) => app.inject({ method: 'POST',
    url: `${base}/tabs/${child}/stop`, headers: header(source), payload: { request_id, native_id, turn_id: 'blocked-turn' } });
  expect((await call('dev-two', 'foreign-stop')).json().result.status).toBe('rejected');
  expect((await call('dev-one', 'stale-stop', 'stale-native')).json().result.status).toBe('rejected');
  expect(stop).not.toHaveBeenCalled();
  const accepted = (await call('dev-one', 'parent-stop')).json();
  expect(accepted.result).toMatchObject({ status: 'accepted', turn_id: 'blocked-turn' });
  expect((await call('dev-one', 'parent-stop')).json()).toEqual(accepted);
  expect(stop).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ nativeId: native }), 'blocked-turn');
});

afterEach(async () => {
  await app.close();
  releaseClaudeRuntime(native);
  vi.useRealTimers();
  vi.restoreAllMocks();
  cleanup();
});

it('routes platform tasks to a focused guide with evidence and recovery steps', async () => {
  const cookie = `${sessionCookieName()}=${createSession(owner)}`;
  const read = async (file: string) => {
    const response = await app.inject({ url: '/api/integrations/agent-docs', query: { file }, headers: { cookie } });
    expect(response.statusCode, file).toBe(200);
    return response.json<{ content: string }>().content;
  };
  const entry = await read('SKILL.md');
  const tasks = [
    ['Agent 程序', 'engine', '占用状态', 'canUpdate'],
    ['汇总进展', 'tabs', '待验收', 'state_observed_at'],
    ['切换 Codex 账号', 'allocation', '历史连续性', 'expected_native_id'],
    ['定时任务', 'scheduled-tasks', '最终答复', 'input_source'],
    ['程序调用平台 API', 'program-api', '程序结果', 'AGENT_MANAGER_PLATFORM_API'],
    ['派工', 'messages', '交付物', 'unknown'],
    ['QQ 私聊', 'channels', '投递回执', 'GET /api/platform-ai/deliveries'],
    ['权限与分享', 'access', '有效权限', 'requires_review'],
    ['余额', 'credits', '采集状态', 'usageCredits.balance'],
    ['磁盘使用率', 'monitor', '部分结果', 'progressive'],
    ['平台配置', 'api', '生效状态', 'request_id'],
    ['记忆和 Skill', 'knowledge', '读者权限', 'memory.defer'],
  ];
  for (const [task, topic, evidence, field] of tasks) {
    const row = entry.split('\n').find(line => line.startsWith('| ') && line.split('|')[1].includes(task));
    const file = `references/${topic}.md`;
    expect(row, task).toContain(file);
    expect(row, task).toContain(evidence);
    const guide = await read(file);
    expect(guide, task).toContain(field);
    expect(Buffer.byteLength(guide), task).toBeLessThan(12 * 1024);
    if (topic === 'channels') {
      expect(guide).toMatch(/channel_targets.*send=true.*channel_send/);
      expect(guide).toContain('delivery_id');
      expect(guide).toMatch(/禁止.*本机脚本.*出站队列/);
      expect(guide).toMatch(/项目通知独立.*回复.*原聊天/);
      expect(guide).toMatch(/sent.*未确认.*不得声称送达/);
    }
  }
});

it('serves a task-writing example from the dispatch link in the built-in skill', async () => {
  const cookie = `${sessionCookieName()}=${createSession(owner)}`;
  const endpoint = '/api/integrations/agent-docs';
  const entry = await app.inject({ url: endpoint, query: { file: 'SKILL.md' }, headers: { cookie } });
  expect(entry.statusCode).toBe(200);
  const reference = entry.json().content.match(/\]\((references\/collaboration\.md)#(派工与验收)\)/);
  expect(reference).not.toBeNull();
  const [, file, heading] = reference!;
  const playbook = await app.inject({ url: endpoint, query: { file }, headers: { cookie } });
  expect(playbook.statusCode).toBe(200);
  const sections = (playbook.json().content as string).split(/^## /m);
  const guidance = sections.find(section => section.startsWith(heading + '\n'));
  expect(guidance).toBeDefined();
  expect(guidance).toMatch(/^> .+/m);
});

it('prompts every authorized engine to capture reusable knowledge and review it at task completion', async () => {
  for (const { id } of agentDescriptors()) {
    if (!getAgent(id).launch.supportsPlatformTools) continue;
    const tabId = 'autonomy-' + id;
    tab(tabId, owner, 'p', id);
    const context = await sessionPlatformTools(manager.getSession(tabId)!);
    const prompt = context.platformSkillInstructions ?? context.platformToolInstructions ?? '';
    const guidance = platformRecordGuidance(prompt);
    expect.soft(prompt, id).not.toMatch(/复杂任务先复述|任务结束前主动反思|before proceeding/);
    expect.soft(guidance, id).toContain('自主决定');
    expect.soft(platformTurnNotices(prompt), id).toContain(guidance);
    expect.soft(guidance, id).toMatch(/主动记录.*长期偏好.*纠正.*项目约定.*设计决策.*权限边界.*关键例外.*排障经验.*解决方案/);
    expect.soft(guidance, id).toMatch(/任务结束前.*复盘.*无需等待用户/);
    expect.soft(guidance, id).toMatch(/memory\.search.*memory\.update.*memory\.add/);
    expect.soft(guidance, id).toMatch(/无新价值.*不重复写/);
    expect.soft(guidance, id).toContain('产品需求不推断为偏好');
    expect.soft(prompt, id).toContain('agents.send');
    expect.soft(guidance, id).toContain('skill.use');
    expect.soft(guidance, id).toContain('feedback.verify');
  }
});

it.each([
  ['dev-one', 'p', 'platformToolInstructions'],
  ['dev-two', 'p', 'platformSkillInstructions'],
  ['different-project', 'q', 'platformToolInstructions'],
] as const)('injects the authorized platform identity for %s', async (tabId, projectId, instructions) => {
  // Agent storage must be outside every project for the delivery prompt.
  getDb().prepare("UPDATE projects SET path=path || '/workspace' WHERE id='p'").run();
  const session = manager.getSession(tabId)!;
  const context = await sessionPlatformTools(session);
  const identity = context[instructions]?.match(/^Platform agent identity: (.+)$/m)?.[1];
  const capabilities = await app.inject({ url: base + '/capabilities', headers: header(tabId) });
  expect(capabilities.statusCode).toBe(200);
  expect(capabilities.json()).toMatchObject({ source_tab_id: tabId, project_id: projectId });
  expect(identity && JSON.parse(identity)).toEqual({ source_tab_id: tabId, project_id: projectId });
  expect(context[instructions]).toContain('target_session_id');
  expect(capabilities.json().operations).toContain('describe-tool');
  expect(context[instructions]).toContain('feedback.record');
  expect(context[instructions]).toContain('仅在用户明确要求或用户配置的整理任务中');
  expect(capabilities.json().operations).toEqual(expect.arrayContaining(['record-feedback', 'list-feedback', 'read-feedback']));
  expect(context[instructions]).not.toContain(context.platformToolEnvironment!.AGENT_MANAGER_COLLABORATION_SESSION);
  expect(context[instructions === 'platformSkillInstructions' ? 'platformToolInstructions' : 'platformSkillInstructions']).toBeUndefined();
  const prompt = context[instructions]!;
  const identityBlock = prompt.match(/<agents_tab_identity>[\s\S]*?<\/agents_tab_identity>/)?.[0] ?? '';
  // “梳理系统架构” and “用 Markdown 画时序图” should be readable in chat.
  // “导出 HTML” still needs the designated directory and a working link.
  const guidance = platformRecordGuidance(prompt);
  expect(guidance).toMatch(/对话正文.*Markdown.*架构图.*流程图.*时序图.*`mermaid` 代码块/);
  expect(guidance).toMatch(/未要求.*文件.*网页.*不另建.*\.md.*HTML/);
  expect(guidance).toContain('用户指定格式时按要求交付');
  expect(prompt.match(/`mermaid` 代码块/g)).toHaveLength(1);
  expect(platformTurnNotices(prompt)).toContain(guidance);
  expect(identityBlock).toMatch(/需要交付文件时.*绝对路径链接/);
  expect(prompt.match(/<agents_record_guidance>/g)).toHaveLength(1);
  expect(identityBlock.match(/^- \*\*记忆\*\* /gm)).toHaveLength(1);
  expect(guidance).toMatch(/适用条件.*关键依据.*流水账.*临时状态/);
  expect(guidance).toMatch(/核对写入回执.*无法保存时说明原因/);
  expect(guidance).toMatch(/retention=requested.*memory\.search.*原地更新.*个人.*私有/);
  expect(guidance).toContain('knowledge-write.md');
  expect(guidance).toMatch(/memory\.working.*replace_working.*未完成事项.*约束.*回执 ID/);
  expect(guidance).toContain('权限内可当场改进并复验');
  expect(guidance).toMatch(/可复用改进.*feedback\.record.*agent-feedback\.md/);
  expect(guidance).toContain('Skill');
  expect(identityBlock).toMatch(/MCP.*history.*scheduled_tasks.*platform_api\.invoke_tool.*describe_tool.*agent-docs/);
  const memoryNotice = prompt.match(/<agents_knowledge>\nLatest published shared memory titles[\s\S]*?<\/agents_knowledge>/)?.[0];
  expect(memoryNotice).toMatch(/按需.*memory\.search.*read_match=true.*memory\.read.*scope.*item_id.*owner_id/);
  expect(identityBlock).toContain('memory.purge');
  expect(await sessionPlatformTools({ ...session, mode: 'terminal' })).toEqual({});
});

it('discovers agent-docs from the platform Skill catalog without a second launch notice', async () => {
  const context = await sessionPlatformTools(manager.getSession('dev-two')!);
  expect(context.platformToolInstructions).toBeUndefined();
  const catalog = context.platformSkillInstructions!;
  expect(catalog).toMatch(/^<agents_platform_skills>/);
  expect(catalog).toContain('Available platform skills');
  expect(catalog).toMatch(/source: builtin, id: agent-docs\)/);
  expect(catalog).toMatch(/"agent-docs": "[^"\n]*Codex accounts[^"\n]*定时任务/);
  expect(catalog).toMatch(/"project-design": "[^"\n]*项目工作流/);
  expect(catalog).toMatch(/"ui-design": "[^"\n]*信息可视化/);
  const template = catalog.match(/^Builtin entry .*?: (".*")$/m)?.[1];
  expect(template).toBeDefined();
  const path = JSON.parse(template!).replace('{id}', 'project-design');
  const skill = await readFile(path, 'utf8');
  expect(skill).toMatch(/^name: project-design$/m);
  expect(catalog).not.toContain('scripts/workflow.py');
  expect(catalog.match(/<agents_tab_identity>/g)).toHaveLength(1);
  expect(catalog.match(/id: agent-docs\)/g)).toHaveLength(1);
  expect(catalog).not.toContain(context.platformToolEnvironment!.AGENT_MANAGER_COLLABORATION_SESSION);
});

it('bounds Codex and Claude startup memory titles while keeping all entries searchable and maintenance visible', async () => {
  const guide = await readFile(join(import.meta.dirname, '../src/data/agent-skills/agent-docs/references/knowledge-use.md'), 'utf8');
  expect(guide).not.toContain('全部有效的共享记忆标题');
  expect(guide).toContain('最多 20 个记忆标题');
  const headers = { cookie: `${sessionCookieName()}=${createSession(owner)}` };
  const url = '/api/knowledge/revisions?project_id=p';
  const titles = Array.from({ length: 43 }, (_, i) => `项目约定 ${i + 1} ${'可复用的项目规则'.repeat(8)}`);
  for (const [i, title] of titles.entries()) {
    const saved = await app.inject({ method: 'POST', url, headers, payload: {
      operation: 'write', kind: 'memory', item_id: `project-rule-${i}`, base_revision: 0, request_id: `browser-write-${i}`,
      title, description: 'A published project rule', content: 'Fixture body stays off the startup catalog.', reason: 'Fixture',
    } });
    expect(saved.statusCode).toBe(200);
  }
  const archived = await app.inject({ method: 'POST', url, headers, payload: {
    operation: 'archive', kind: 'memory', item_id: 'project-rule-42', base_revision: 1, request_id: 'archive-project-rule', reason: 'Fixture',
  } });
  expect(archived.statusCode).toBe(200);

  const check = async (tabId: string, instructions: 'platformSkillInstructions' | 'platformToolInstructions',
    expectedTitles: string[], maintenance?: { active_count: number; threshold: number }) => {
    const context = await sessionPlatformTools(manager.getSession(tabId)!);
    const notice = context[instructions]?.match(/<agents_knowledge>\nLatest published shared memory titles[\s\S]*?<\/agents_knowledge>/)?.[0];
    expect(notice).toBeDefined();
    const catalog = JSON.parse(notice!.split('\n').at(-2)!);
    expect(catalog.project.length).toBeLessThanOrEqual(20);
    expect(JSON.stringify(catalog.project).length).toBeLessThanOrEqual(1202);
    if (expectedTitles.length) {
      expect(catalog.project.length).toBeGreaterThan(0);
      expect(expectedTitles).toEqual(expect.arrayContaining(catalog.project));
    } else expect(catalog.project).toEqual([]);
    expect(notice).not.toContain('Fixture body stays off the startup catalog.');
    if (maintenance) {
      expect(notice).toContain(`${maintenance.active_count} 条有效记忆，已达到整理阈值 ${maintenance.threshold} 条`);
      expect(notice).toContain('memory.defer');
    } else expect(notice).not.toContain('已达到整理阈值');
    return { notice, catalog };
  };

  const active = titles.slice(0, -1);
  const preview = await check('dev-one', 'platformToolInstructions', active, { active_count: 42, threshold: 40 });
  const missing = active.find(title => !preview?.catalog.project.includes(title))!;
  const search = await app.inject({url:base+'/knowledge',headers:header('dev-one'),query:{kind:'memory',scope:'project',q:missing}});
  expect(search.json().items).toEqual(expect.arrayContaining([expect.objectContaining({title:missing})]));
  await check('dev-two', 'platformSkillInstructions', active, { active_count: 42, threshold: 40 });
  await check('different-project', 'platformToolInstructions', []);

  setProjectToolAccess({ projectId: 'p', userId: other, canSession: true, canTerminal: false, sessionClients: ['claude'], grantedBy: owner });
  getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(other);
  getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('memory-reader','Memory reader')").run();
  setRoleGrants('memory-reader', { agent_api: 'read' });
  setUserRoles(other, ['memory-reader']);
  await check('different-owner', 'platformToolInstructions', active);
  const reader = await sessionPlatformTools(manager.getSession('different-owner')!);
  const guidance = platformRecordGuidance(reader.platformToolInstructions!);
  expect(guidance).toContain('自主决定');
  expect(guidance).not.toMatch(/主动记录|memory\.(add|update)|retention=requested/);

  const payload = {
    operation: 'defer', threshold: 40, request_id: 'project-review', reason: 'The entries have distinct uses in this fixture.',
  };
  const maintenanceUrl = base + '/knowledge/project/revisions';
  const blocked = await app.inject({ method: 'POST', url: maintenanceUrl, headers: header('different-owner'), payload });
  expect(blocked.statusCode).toBe(403);
  const defer = await app.inject({ method: 'POST', url: maintenanceUrl, headers: header('dev-two'), payload });
  expect(defer.json()).toEqual({ threshold_change: { active_count: 42, previous_threshold: 40, threshold: 52 } });
  await check('dev-two', 'platformSkillInstructions', active);
});

it('publishes independent completion, escalation and immediate delivery in the built-in skill', async () => {
  const cookie = `${sessionCookieName()}=${createSession(owner)}`;
  const read = async (file: string) => {
    const response = await app.inject({ url: '/api/integrations/agent-docs', query: { file }, headers: { cookie } });
    expect(response.statusCode).toBe(200);
    return response.json<{ content: string }>().content;
  };

  const entry = await read('SKILL.md');
  expect(entry).toMatch(/核对身份.*`agents\.whoami`.*`capabilities`/);
  expect(entry).toContain('references/mcp.md');
  expect(entry).toContain('主动记录');
  const writing = await read('references/knowledge-write.md');
  expect(writing).toMatch(/任务结束前.*复盘/);
  expect(writing).toContain('memory.use');
  expect(entry).toMatch(/汇总进展.*include_latest/);
  expect(entry).toMatch(/查项目.*`projects\.list`/);
  expect(entry).toMatch(/定时任务.*scheduled_tasks.*references\/scheduled-tasks\.md/);
  expect(entry).toMatch(/`python3 scripts\/platform_api.py --help`.*`discover-api project_task list/);
  expect(entry).toMatch(/`agents\.switch_environment`.*references\/allocation\.md/);
  const allocation = await read('references/allocation.md');
  expect(allocation).toMatch(/`agents\.switch_environment`.*`expected_native_id`.*原模型和推理强度/);

  const collaboration = await read('references/collaboration.md');
  expect(collaboration).toMatch(/自主完成.*一次回传/);
  expect(collaboration).toMatch(/无法自行解除阻塞.*向父 Agent/);
  expect(collaboration).toMatch(/按实际依赖直接联系其他 agent.*证据.*同步/);
  expect(collaboration).toMatch(/先继续.*独立完成/);

  const messages = await read('references/messages.md');
  const batches = await read('references/batches.md');
  const tabs = await read('references/tabs.md');
  expect(messages).toMatch(/即时投递.*运行中/);
  expect(messages).toContain('rejected');
  expect(tabs).toContain('can_receive');
  for (const guide of [entry, messages, batches, tabs, collaboration, await read('references/mcp.md'), await read('references/lifecycle.md')])
    expect(guide).not.toMatch(/after_current_turn|can_queue_follow_up|轮后/);
  expect(batches).toMatch(/完成并验证整项委派后.*一次 `result` 回传/);

  const mcp = await read('references/mcp.md');
  const lifecycle = await read('references/lifecycle.md');
  expect(lifecycle).toContain('默认关闭 agent 并保留会话历史');
  expect(mcp).toMatch(/## history\s+`search` 查当前 agent 归档/);
});

it('publishes optional execution choices without mandatory lookups or model rankings', async () => {
  const cookie = `${sessionCookieName()}=${createSession(owner)}`;
  const url = '/api/integrations/agent-docs';
  const collaboration = await app.inject({ url, query: { file: 'references/collaboration.md' }, headers: { cookie } });
  expect(collaboration.statusCode).toBe(200);
  expect(collaboration.json().content).toContain('(allocation.md#资源分配)');
  const reference = await app.inject({ url, query: { file: 'references/allocation.md' }, headers: { cookie } });
  expect(reference.statusCode).toBe(200);
  const guidance = reference.json().content;
  expect(guidance).toContain('省略 `execution`');
  expect(guidance).toContain('直接调用 `agents.update_controls`');
  expect(guidance).toMatch(/Freehand.*仅传.*reasoning_effort/);
  expect(guidance).toMatch(/Codex.*model_id/);
  const lifecycle = await app.inject({ url, query: { file: 'references/lifecycle.md' }, headers: { cookie } });
  expect(lifecycle.statusCode).toBe(200);
  for (const content of [guidance, lifecycle.json().content])
    expect(content).not.toMatch(/gpt-6|下调模型|显式填写按预算|会拒绝跨 Provider|先调用 `agents.execution_options`/);
});

it('finds the intended API from a task and reads only the selected definition', async () => {
  const url = base + '/apis';
  const headers = header('dev-one');
  const request = (query: Record<string, string>) => app.inject({ url, query, headers });
  for (const [q, method, path] of [
    ['派工默认模型和推理强度', 'GET', '/execution-options'],
    ['只指定推理强度创建 agent', 'POST', '/tabs'],
  ]) {
    const found = await request({ q, method, limit: '1' });
    expect(found.json().endpoints[0].endpoint_id).toBe(method + ' ' + base + path);
  }
  const runs = 'GET /api/agent-docs/scheduled-tasks/:id/runs';
  for (const q of ['定时任务重启恢复', '查看定时任务最近运行记录', '定时任务 运行历史', '计划任务执行记录', 'scheduled task run history']) {
    const response = await request({ q, method: 'GET' });
    expect(response.statusCode).toBe(200);
    expect(response.json().endpoints.length).toBeLessThanOrEqual(5);
    expect(response.json().endpoints[0]).toEqual({ endpoint_id: runs, resource:'scheduled_task',operations:['history'],
      access: 'tab', description: expect.any(String) });
  }
  expect((await request({ q: runs })).json().endpoints).toHaveLength(1);
  expect((await request({ q: '调整直属子 agent 推理强度', method:'POST', limit: '1' })).json().endpoints).toMatchObject([
    { endpoint_id: 'POST /api/agent-docs/tabs/:id/controls', access: 'tab' },
  ]);
  expect((await request({ q: '查看平台用户列表', limit: '1' })).json().endpoints[0].endpoint_id).toBe('GET /api/users');
  expect((await request({ q: '查看其他项目 agent 在做什么', method: 'GET', limit: '1' })).json().endpoints)
    .toMatchObject([{ endpoint_id: 'GET /api/agent-docs/tabs/:id', access: 'tab' }]);
  expect((await request({ q: '按名称找项目', method: 'GET', limit: '1' })).json().endpoints)
    .toMatchObject([{ endpoint_id: 'GET /api/agent-docs/projects', access: 'tab' }]);
  expect((await request({ q: '定时程序调用平台 API', method: 'POST' })).json().endpoints)
    .toContainEqual(expect.objectContaining({endpoint_id:'POST /api/scheduled-tasks'}));
  expect((await request({ q: '创建定时任务', method: 'POST', limit: '1' })).json().endpoints)
    .toMatchObject([{ endpoint_id: 'POST /api/agent-docs/scheduled-tasks', access: 'tab' }]);
  const imageHistory = 'GET /api/sessions/:id/conversation';
  expect((await request({ q: '查看会话中生成的图片', method: 'GET' })).json().endpoints[0].endpoint_id).toBe(imageHistory);
  expect((await request({ endpoint_id: imageHistory })).json().endpoint.description).toContain('generated_image');
  expect((await request({ q: 'zzunknown654' })).json().endpoints).toEqual([]);
  expect((await request({ q: '定时任务', limit: '11' })).statusCode).toBe(400);
  expect((await request({ q: ' ', endpoint_id: runs })).statusCode).toBe(400);
  expect((await request({ endpoint_id: runs })).json()).toMatchObject({ endpoint: { endpoint_id: runs, response: { runs: expect.any(String) } } });
  expect((await request({ endpoint_id: 'GET /api/no-such-endpoint' })).statusCode).toBe(404);
  expect((await request({ endpoint_id: 'GET /api/health' })).statusCode).toBe(404);
  expect((await app.inject({ url, query: { q: 'projects' } })).statusCode).toBe(401);
  expect((await app.inject({ url: '/api/projects', headers })).statusCode).toBe(401);
});

it('discovers committed project warnings and checks creation permission on agent calls', async () => {
  const headers = header('dev-one');
  const path = join(dirname(config.dbPath), 'registered');
  await mkdir(path);
  await mkdir(join(dirname(config.dbPath), 'projects.json'));
  const query = {endpoint_id:'POST /api/projects'};
  const found = await app.inject({url:base+'/apis', headers, query});
  expect(found.json()).toMatchObject({endpoint:{invoke:true, response:{snapshot_warning:expect.any(String)}}});
  const create = (request_id:string) => app.inject({method:'POST', url:base+'/invoke', headers,
    payload:{...query, request_id, body:{path,name:'Registered'}}});
  const result = (await create('register-project')).json();
  expect(result).toMatchObject({result:{status:'responded', data:{ok:true, project:{name:'Registered'}, snapshot_warning:expect.any(String)}}});
  expect((await create('register-project')).json()).toEqual(result);
  setProjectToolAccess({projectId:'p', userId:owner, canSession:true, canTerminal:false, sessionClients:['claude'], grantedBy:owner});
  getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(owner);
  getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('project-reader','Project reader')").run();
  setRoleGrants('project-reader',{agent_api:'read'});
  setUserRoles(owner,['project-reader']);
  expect((await create('denied-registration')).json()).toMatchObject({result:{status:'rejected', status_code:403}});
});

it('calls published JSON routes as the agent owner and applies the same role and route checks', async () => {
  const headers = header('dev-one');
  const invoke = (payload: object) => app.inject({ method: 'POST', url: base + '/invoke', headers, payload });
  const get = { endpoint_id: 'GET /api/settings' };
  const put = { endpoint_id: 'PUT /api/settings', request_id: 'change-font', body: { settings: { app_font_family: 'Fixture Font' } } };
  expect((await app.inject({ url: base + '/apis', headers, query: { endpoint_id: put.endpoint_id } })).json())
    .toMatchObject({ endpoint: { invoke: true } });
  const applied = await invoke(put);
  expect(applied.json()).toMatchObject({ state: 'settled', result: { status: 'responded' } });
  expect((await invoke(put)).json()).toEqual(applied.json());
  expect((await invoke({ ...put, body: { settings: { app_font_family: 'Another Font' } } })).statusCode).toBe(409);
  expect((await invoke(get)).json()).toMatchObject({ data: { settings: { app_font_family: 'Fixture Font' } } });
  expect((await invoke({ endpoint_id: 'GET /api/projects/:id', path_params: { id: 'p' } })).json())
    .toMatchObject({ data: { project: { id: 'p' } } });
  expect((await invoke({ endpoint_id: 'GET /api/projects/:id', path_params: { tab_id: 'p' } })).json())
    .toMatchObject({ fields: ['path_params'], expected_path_params: ['id'] });
  expect((await invoke({ ...get, request_id: 'unused-read', body: null })).json()).toMatchObject({ fields: ['request_id', 'body'] });
  expect((await invoke({ endpoint_id: 'GET /api/projects/:id', path_params: { id: '..' } })).statusCode).toBe(400);
  expect((await invoke({ endpoint_id: 'GET /api/projects/:id', path_params: { id: 'static-fixture' } })).statusCode).toBe(404);
  expect((await invoke({ endpoint_id: 'POST /api/agent-docs/invoke' })).statusCode).toBe(422);
  expect((await invoke({ endpoint_id: 'POST /api/auth/api-keys' })).statusCode).toBe(404);

  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = fileURLToPath(new URL('../src/data/agent-skills/agent-docs/scripts/platform_api.py', import.meta.url));
  const env = { ...process.env, AGENT_MANAGER_COLLABORATION_URL: address + base,
    AGENT_MANAGER_COLLABORATION_SESSION: headers.authorization.slice('Bearer '.length) };
  const fromPython = await new Promise<string>((resolve, reject) => {
    const call = execFile('python3', [client, 'call-api'], { env, timeout: 5000 }, (error, stdout) => error ? reject(error) : resolve(stdout));
    call.stdin?.end(JSON.stringify(get));
  });
  expect(JSON.parse(fromPython)).toMatchObject({ data: { settings: { app_font_family: 'Fixture Font' } } });

  setProjectToolAccess({ projectId: 'p', userId: owner, canSession: true, canTerminal: false, sessionClients: ['claude'], grantedBy: owner });
  getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(owner);
  getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('delegated-reader','Delegated reader')").run();
  setRoleGrants('delegated-reader', { agent_api: 'read', settings: 'write' });
  setUserRoles(owner, ['delegated-reader']);
  expect((await invoke(get)).statusCode).toBe(200);
  expect((await invoke({ ...put, request_id: 'settings-write' })).json()).toMatchObject({ result: { status: 'responded' } });
  setRoleGrants('delegated-reader', { agent_api: 'read', settings: 'read' });
  expect((await invoke({ ...put, request_id: 'denied' })).json()).toMatchObject({ result: { status: 'rejected', status_code: 403 } });
  expect((await invoke({ endpoint_id: 'GET /api/users' })).statusCode).toBe(404);
});

it('filters search and details by current role grants, including changes after launch', async () => {
  const url = base + '/apis';
  const headers = header('dev-one');
  const request = (query: Record<string, string>) => app.inject({ url, query, headers });
  const users = 'GET /api/users';
  const edit = 'POST /api/agent-docs/tabs/:id/controls';
  expect((await request({ endpoint_id: users })).statusCode).toBe(200);
  setProjectToolAccess({ projectId: 'p', userId: owner, canSession: true, canTerminal: false, sessionClients: ['claude'], grantedBy: owner });
  getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(owner);
  getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('docs-reader','Docs reader')").run();
  setRoleGrants('docs-reader', { agent_api: 'read' });
  setUserRoles(owner, ['docs-reader']);
  for (const endpoint_id of [users, edit]) {
    expect((await request({ endpoint_id })).statusCode).toBe(404);
    expect((await request({ q: endpoint_id })).json().endpoints).toEqual([]);
  }
  expect((await request({ endpoint_id: 'GET /api/agent-docs/tabs/:id/controls' })).statusCode).toBe(200);
  setRoleGrants('docs-reader', {});
  expect((await request({ q: '项目' })).statusCode).toBe(401);
});

it('runs search and exact lookup through the bundled agent client', async () => {
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = fileURLToPath(new URL('../src/data/agent-skills/agent-docs/scripts/platform_api.py', import.meta.url));
  const env = { ...process.env, AGENT_MANAGER_COLLABORATION_URL: address + base,
    AGENT_MANAGER_COLLABORATION_SESSION: header('dev-two').authorization.slice('Bearer '.length) };
  const run = async (...args: string[]) => JSON.parse((await promisify(execFile)('python3', [client, ...args], { env, timeout: 5000 })).stdout);
  const search = await run('search-api', '查看定时任务最近运行记录', '--method', 'get', '--limit', '1');
  expect(search.endpoints).toMatchObject([{ endpoint_id: 'GET /api/agent-docs/scheduled-tasks/:id/runs' }]);
  expect(await run('describe-api', search.endpoints[0].endpoint_id)).toMatchObject({ endpoint: { response: { runs: expect.any(String) } } });
  const intervals = await run('search-api', 'agent 完整生命周期 逐区间用量', '--method', 'get', '--limit', '1');
  expect(intervals.endpoints).toMatchObject([{endpoint_id:'GET /api/sessions/:id/conversation/usage-intervals'}]);
  expect(await run('describe-api', intervals.endpoints[0].endpoint_id)).toMatchObject({
    endpoint:{request:{scope:{description:expect.stringContaining('previous native bindings')}}},
  });
  const report = await run('search-api', 'agent 累计按模型用量 多维度用量统计', '--method', 'get', '--limit', '1');
  expect(report.endpoints).toMatchObject([{endpoint_id:'GET /api/sessions/:id/conversation/usage-report'}]);
  expect(await run('describe-api', report.endpoints[0].endpoint_id)).toMatchObject({
    endpoint:{request:{query:{description:expect.stringContaining('next_offset')}}},
  });
});

it('lets the bundled archive reader wait for a restarting local API without replaying writes', async () => {
  const client = fileURLToPath(new URL('../src/data/agent-skills/agent-docs/scripts/platform_api.py', import.meta.url));
  const result = await promisify(execFile)('python3', ['-c', `
import runpy, sys
from unittest.mock import patch
from urllib.error import URLError
from urllib.request import Request

open_request = runpy.run_path(sys.argv[1])['open_request']

class RestartingOpener:
    def __init__(self): self.calls = 0
    def open(self, request, timeout):
        self.calls += 1
        if self.calls == 1: raise URLError(ConnectionRefusedError())
        return 'archive available'

with patch('time.sleep') as sleep:
    with patch.object(RestartingOpener, 'open') as run:
        open_request(RestartingOpener(), Request('http://127.0.0.1:1/api/agent-docs/knowledge/dreams?scope=project', data=b'{}'))
        assert run.call_count == 1 and run.call_args.kwargs['timeout'] > 900
    opener = RestartingOpener()
    assert open_request(opener, Request('http://127.0.0.1:1/api/agent-docs/memory')) == 'archive available'
    assert opener.calls == 2 and sleep.call_count == 1
    for request in (Request('http://127.0.0.1:1/api/agent-docs/messages', data=b'{}'),
                    Request('https://example.invalid/api/agent-docs/memory')):
        opener = RestartingOpener()
        try:
            open_request(opener, request)
            raise AssertionError('unexpected retry')
        except URLError:
            assert opener.calls == 1
print('verified')
`, client], { timeout: 5000 });
  expect(result.stdout.trim()).toBe('verified');
});

it('reports native agent execution and lifecycle consistently even without excerpts', async () => {
  const sampleAt = '2026-12-02T13:03:00.000Z';
  const readClaude = vi.spyOn(getAgent('claude').runtime, 'read').mockImplementation(async context => {
    if (context.session.id === 'test') throw new Error('native status temporarily unavailable');
    return {state:'idle', source:'fixture', session_id:context.nativeId, observed_at:sampleAt, last_activity_at:null, reason:''};
  });
  const readCodex = vi.spyOn(getAgent('codex').runtime, 'read').mockResolvedValue({
    state:'waiting_for_input', source:'fixture', session_id:native, observed_at:sampleAt, last_activity_at:null, reason:'',
  });
  const headers = header('dev-one');
  const states = [
    {tab_id:'dev-one', state:'idle', session_status:'running', state_source:'agent_runtime', state_observed_at:sampleAt},
    {tab_id:'dev-two', state:'waiting_for_input', session_status:'running', state_source:'agent_runtime', state_observed_at:sampleAt},
    {tab_id:'test', state:'unknown', session_status:'running', state_source:'unavailable', state_observed_at:null},
  ];
  const list = await app.inject({url:base + '/tabs?project_id=p',headers});
  expect(list.json().tabs).toMatchObject(states);
  expect((await app.inject({url:base + '/tabs?project_id=p&include_latest=true',headers})).json().tabs).toMatchObject(states);
  for (const expected of states) {
    expect((await app.inject({url:base + '/tabs/' + expected.tab_id,headers})).json()).toMatchObject(expected);
  }
  const running=()=>app.inject({url:base+'/tabs?view=running&project_id=p',headers});
  expect((await running()).json()).toEqual({projects:[],running_count:0,unknown_count:1,checked_count:3,next_cursor:null});
  readCodex.mockResolvedValue({state:'running',source:'fixture',session_id:native,observed_at:sampleAt,last_activity_at:null,reason:''});
  const result=(await running()).json();
  expect(result).toMatchObject({projects:[{id:'p',agents:[{tab_id:'dev-two',state_observed_at:sampleAt}]}],running_count:1,unknown_count:1});
  expect(JSON.stringify(result)).not.toMatch(/agent_messages|cleanup_review|different-owner/);
  expect((await app.inject({url:base+'/tabs?view=running&include_latest=true',headers})).statusCode).toBe(400);
  expect(readClaude).toHaveBeenCalledWith(expect.objectContaining({verifyProcess:true}));
  expect(readCodex).toHaveBeenCalledWith(expect.objectContaining({verifyProcess:true}));
  expect((await app.inject({url:base + '/tabs/different-owner',headers})).statusCode).toBe(404);
});

it('returns bounded recent progress for the authorized tabs of a named project in one list call', async () => {
  const read = vi.spyOn(history, 'readConversation').mockImplementation(async session => ({
    messages: session.id === 'test' ? [] : [
      {id:'question',role:'user',text:'修复报告生成',timestamp:'2026-12-02T13:00:00Z'},
      {id:'result',role:'assistant',phase:'final',text:'报告已交付。'+ 'x'.repeat(900),timestamp:'2026-12-02T13:01:00Z'},
      {id:'progress',role:'assistant',phase:'commentary',text:'正在检查后续问题',timestamp:'2026-12-02T13:02:00Z'},
    ],
    metadata:null, cache_drops:[], statistics:[], available:session.id !== 'test', reset:false, has_more:false, generation:'test',
  }));
  const clients = mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
  const client = await clients.connect('dev-one');
  const invoke = async (args: Record<string, unknown>) => (await client.callTool({name:'agents',arguments:args})).structuredContent as {tabs:any[]};
  const summary = await invoke({action:'list',project_name:'P',include_latest:true});
  expect(summary.tabs.map((entry: {tab_id:string}) => entry.tab_id)).toEqual(['dev-one','dev-two','test']);
  expect(summary.tabs[0]).toMatchObject({
    latest_user_message:{text:'修复报告生成'},latest_agent_message:{text:'正在检查后续问题',phase:'commentary'},
    latest_final_message:{phase:'final',text_truncated:true,timestamp:'2026-12-02T13:01:00Z'},
  });
  expect(summary.tabs[0].latest_final_message.text.length).toBeLessThanOrEqual(360);
  expect(summary.tabs[1]).toMatchObject({latest_user_message:{text:'修复报告生成'},latest_agent_message:{text:'正在检查后续问题'}});
  expect(summary.tabs[1].latest_final_message.text.length).toBeLessThanOrEqual(360);
  expect(summary.tabs[2]).toMatchObject({agent_messages_available:false,latest_agent_message:null});
  expect(read.mock.calls.map(([session]) => session.id).sort()).toEqual(['dev-one','dev-two','test']);
  read.mockClear();
  expect((await invoke({action:'list',project_id:'p'})).tabs[0]).not.toHaveProperty('latest_agent_message');
  expect(read).not.toHaveBeenCalled();
  getDb().prepare(`WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM rows WHERE n<55)
    INSERT INTO sessions(id,project_id,task,status,mode,cli_type,created_by_user_id)
    SELECT 'retired-'||n,'p','Ended fixture','completed','session','claude',? FROM rows`).run(owner);
  tab('new-active',owner);
  const active = await invoke({action:'list',project_id:'p'});
  expect(active).toMatchObject({next_cursor:null});
  expect(active.tabs.map(entry=>entry.tab_id)).toEqual(['dev-one','dev-two','test','new-active']);
  expect(await invoke({action:'list',project_id:'p',include_ended:true})).toMatchObject({next_cursor:expect.any(String)});
  } finally { await clients.close(); }
});

it('inherits the creator and limits the credential to Agent Docs and entitled agents', async () => {
  const headers = header('dev-one');
  const endpoint = base + '/capabilities';
  expect((await app.inject(endpoint)).statusCode).toBe(401);
  const cookie = `${sessionCookieName()}=${createSession(owner)}`;
  expect((await app.inject({ url: endpoint, headers: { cookie } })).statusCode).toBe(401);
  const result = await app.inject({ url: endpoint, headers });
  expect(result.statusCode).toBe(200);
  expect(result.json()).toMatchObject({ user: { id: owner, display_name: 'Owner' }, project_id: 'p', source_tab_id: 'dev-one' });
  expect((await app.inject({ url: '/api/projects', headers })).statusCode).toBe(401);
  const tabs = await app.inject({ url: base + '/tabs', headers });
  expect(tabs.json().tabs.map((item: { tab_id: string }) => item.tab_id)).toEqual(['dev-one', 'dev-two', 'test', 'different-project']);
  expect((await app.inject({ url: base + '/tabs/different-owner', headers })).statusCode).toBe(404);
  expect((await app.inject({ url: base + '/tabs/different-project', headers })).json()).toMatchObject({ tab_id: 'different-project' });
  getDb().prepare("UPDATE sessions SET status='cancelled' WHERE id='dev-one'").run();
  expect((await app.inject({ url: endpoint, headers })).statusCode).toBe(401);
});

it.each(['claude', 'codex'])('reads %s tab progress across entitled projects and rechecks target access', async agent => {
  const member = createUser({ username: 'cross-project-reader', password: 'isolated-password' }).id;
  const grant = (projectId: string, access: boolean) => setProjectToolAccess({ projectId, userId: member,
    canSession: access, canTerminal: false, sessionClients: ['claude', 'codex'], grantedBy: owner });
  grant('p', true);
  grant('q', true);
  tab('read-source', member);
  tab('read-target', member, 'q', agent);
  const runtime = {source:'fixture', session_id:native, state:'idle' as const,
    observed_at:'2026-12-02T13:10:00.000Z', last_activity_at:null, reason:''};
  const nativeRead = vi.spyOn(getAgent(agent).runtime, 'read').mockResolvedValue(runtime);
  const readConversation = vi.spyOn(history, 'readConversation').mockResolvedValue({
    available: true, generation: 'fixture', has_more: false, reset: false, statistics: [], metadata: null, cache_drops: [],
    messages: [
      { id: 'question', role: 'user', text: '以下是上一会话的记录节选\n<agentmanager_brief_context>旧归档正文</agentmanager_brief_context>\n当前需求：检查项目 UI 的进展', timestamp: null },
      { id: 'private-context', role: 'user', text: '<agents_platform_skills>\ninternal\n</agents_platform_skills>', timestamp: null },
      { id: 'progress', role: 'assistant', phase:'commentary', text: '正在验证列表和详情', timestamp: '2026-12-02T13:06:00.000Z' },
    ],
  });
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const client = await clients.connect('read-source');
    const call = (action: string, args: Record<string, unknown>) =>
      client.callTool({ name: 'agents', arguments: { action, ...args } });
    const list = await call('list', { project_id: 'q' });
    const tabs = list.structuredContent?.tabs as { tab_id: string }[];
    expect(tabs).toEqual([expect.objectContaining({ tab_id: 'read-target', agent_id: agent, state: 'idle', session_status:'running' })]);
    expect(await call('read', { tab_id: tabs[0].tab_id })).toMatchObject({ structuredContent: {
      tab_id: 'read-target', state: 'idle', state_source:'agent_runtime', session_status:'running', messages: [
        { role: 'user', text: '检查项目 UI 的进展', timestamp:null },
        { role: 'assistant', text: '正在验证列表和详情', phase:'commentary', timestamp:'2026-12-02T13:06:00.000Z' },
      ],
    } });
    readConversation.mockResolvedValueOnce({
      available:true,generation:'fixture',has_more:false,reset:false,statistics:[],metadata:null,cache_drops:[],
      messages:[{id:'long',role:'assistant',phase:'final',text:'前'.repeat(400)+'历史正文'+'后'.repeat(400),timestamp:null}],
    });
    const recent=await call('read',{tab_id:'read-target'});
    const excerpt=(recent.structuredContent?.messages as {text:string;text_truncated:boolean}[])[0];
    expect(excerpt.text_truncated).toBe(true);
    expect(excerpt.text.length).toBeLessThanOrEqual(360);
    expect(excerpt.text).not.toContain('历史正文');
    expect(await call('read', { tab_id: 'different-project' })).toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    nativeRead.mockImplementationOnce(async () => {
      grant('q', false);
      return runtime;
    });
    expect(await call('read', { tab_id: 'read-target' })).toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    expect((await call('list', {project_id:'q'})).structuredContent?.tabs).toEqual([]);
    expect(readConversation).toHaveBeenCalledTimes(3);
  } finally { await clients.close(); }
});

it('discovers, dispatches and replies across entitled projects and rechecks target access', async () => {
  const member = createUser({ username: 'cross-project', password: 'isolated-password' }).id;
  const grant = (projectId: string, access: boolean) => setProjectToolAccess({ projectId, userId: member,
    canSession: access, canTerminal: false, sessionClients: ['claude'], grantedBy: owner });
  grant('p', true);
  grant('q', true);
  const path = (getDb().prepare("SELECT path FROM projects WHERE id='p'").get() as { path: string }).path;
  getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('r','Restricted',?,?)").run(path + '/restricted', owner);
  tab('cross-source', member);
  tab('cross-target', member, 'q');
  tab('cross-restricted', member, 'r');
  const submit = vi.spyOn(getAgent('claude').input, 'submit').mockResolvedValue(true);
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const [source, target] = await Promise.all([clients.connect('cross-source'), clients.connect('cross-target')]);
    const call = (client: McpClient, action: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name: 'agents', arguments: { action, ...args } });
    expect((await call(source, 'list')).structuredContent).toMatchObject({ tabs: [
      expect.objectContaining({ tab_id: 'cross-source', project_id: 'p', project_name: 'p' }),
      expect.objectContaining({ tab_id: 'cross-target', project_id: 'q', project_name: 'q', can_delete: false }),
    ], next_cursor: null });
    expect((await call(source, 'list', { project_id: 'q' })).structuredContent).toMatchObject({ tabs: [expect.objectContaining({ tab_id: 'cross-target' })] });
    expect((await call(source, 'list', { project_id: 'r' })).structuredContent).toMatchObject({ tabs: [] });
    expect((await call(source,'create',{project_id:'r',request_id:'restricted-project',name:'Forbidden'})).structuredContent)
      .toMatchObject({result:{launch_status:'rejected'}});
    expect((await call(source,'create',{project_id:'q',execution:{agent_id:'codex'},request_id:'restricted-engine',name:'Forbidden'})).structuredContent)
      .toMatchObject({result:{launch_status:'rejected'}});
    const opened = await call(source, 'open_batch', { request_id: 'open-cross' });
    const { batch_id } = opened.structuredContent!.result as { batch_id: string };
    const delivery = { request_id: 'cross-send', target_tab_ids: ['cross-target', 'cross-restricted', 'different-project'],
      batch_id, intent: 'task', text: 'Cross-project task' };
    const sent = await call(source, 'send', delivery);
    expect(sent.structuredContent).toMatchObject({ result: { results: [
      { tab_id: 'cross-target', status: 'submitted', message_id: expect.any(String) },
      { tab_id: 'cross-restricted', status: 'rejected' }, { tab_id: 'different-project', status: 'rejected' },
    ] } });
    const { message_id } = (sent.structuredContent!.result as { results: Array<{ message_id: string }> }).results[0];
    expect(await call(source, 'send', delivery)).toEqual(sent);
    expect(submit).toHaveBeenCalledTimes(1);
    expect((await call(target, 'read_message', { message_id })).structuredContent).toMatchObject({ message: { content: 'Cross-project task' } });
    const returned = await call(target, 'reply', { request_id: 'cross-result', reply_to: message_id, intent: 'result', text: 'Done' });
    expect(returned.structuredContent).toMatchObject({ result: { results: [{ tab_id: 'cross-source', status: 'stored' }] } });
    expect((await call(source, 'read_batch', { batch_id })).structuredContent).toMatchObject({ tasks: expect.arrayContaining([
      expect.objectContaining({ state: 'result' }),
    ]) });
    grant('q', false);
    expect((await call(source, 'list', { project_id: 'q' })).structuredContent).toMatchObject({ tabs: [] });
    expect((await call(source, 'send', { request_id: 'revoked-send', target_tab_ids: ['cross-target'], text: 'Should be rejected' })).structuredContent)
      .toMatchObject({ result: { results: [{ status: 'rejected' }] } });
    expect(submit).toHaveBeenCalledTimes(1);
  } finally { await clients.close(); }
});

it('lists only direct children and denies controls for another owner', async () => {
  getDb().prepare("UPDATE sessions SET parent_session_id='dev-one' WHERE id IN ('test','different-owner','different-project')").run();
  const headers = header('dev-one');
  const children = (await app.inject({ url: base + '/tabs?children=true', headers })).json();
  expect(children.tabs).toMatchObject([{ tab_id: 'test', parent_tab_id: 'dev-one' }]);
  expect(children.tabs).toHaveLength(1);
  const update = (id: string, payload: object, auth = headers) =>
    app.inject({ method: 'POST', url: base + '/tabs/' + id + '/controls', headers: auth, payload });
  const controls = vi.spyOn(getAgent('claude').controls, 'apply');
  expect((await update('different-owner', { request_id: 'other-owner', execution: { model_id: 'haiku' } })).json())
    .toMatchObject({ result: { status: 'rejected' } });
  const read = await app.inject({ url: base + '/tabs/test/controls', headers });
  expect(read.json()).toMatchObject({
    supported: { model: true, reasoning_effort: false, service_tier: false },
    models: expect.arrayContaining([{ model_id: 'haiku', reasoning_efforts: [], default_reasoning_effort: null, service_tiers: [] }]),
  });
  expect((await update('test', { request_id: 'unsupported', execution: { service_tier: 'priority' } })).json())
    .toMatchObject({ result: { status: 'unsupported' } });
  expect((await update('test', { request_id: 'provider-switch', execution: { model_id: 'haiku', environment_id: 'other' } })).statusCode).toBe(400);
  expect(controls).not.toHaveBeenCalled();
});

it.each([['dev-one','dev-one'], ['dev-one','test'], ['dev-one','different-project']])('changes a Claude model from %s to %s using the existing native session', async (source, target) => {
  const fixture = manager.getSession(target)!;
  const project = getDb().prepare('SELECT path FROM projects WHERE id=?').get(fixture.project_id) as {path: string};
  const runtime = ensureClaudeRuntime(native, project.path, undefined, {model:'opus',effort:''});
  const headers = header(source), url = base + '/tabs/' + target + '/controls';
  expect((await app.inject({url,headers})).json()).toMatchObject({can_update:true});
  const update = await app.inject({method:'POST',url,headers,payload:{request_id:'claude-model',execution:{model_id:'haiku'}}});
  expect(update.json()).toMatchObject({result:{tab_id:target,status:'applied',execution:{
    model_id:'haiku',reasoning_effort:null,service_tier:null,
  }}});
  expect((await app.inject({url,headers})).json()).toMatchObject({loaded:true,execution:{model_id:'haiku'}});
  expect(runtime.selectedModel()).toBe('haiku');
  expect(manager.getSession(target)).toMatchObject({native_session_id:native,status:'running'});
});

it('discovers and switches an owned Codex agent through Python and MCP without a platform API key', async () => {
  tab('codex-other-owner', other, 'p', 'codex');
  const target = await saveCodexEnvironment({ name: 'Target account', allowed_user_ids: [owner],
    connection: { username: 'fixture', port: 22, codexCommand: 'codex' } });
  const models = [{ model: 'test-model', name: 'Test model', description: 'Fixture', provider: 'openai',
    efforts: [{ value: 'high', description: 'High' }], defaultEffort: 'high' }];
  const readModels = vi.spyOn(engineBalance, 'cachedEngineModelCatalog').mockReturnValue({models, state:'ready', default_model:'test-model',checked_at:'2026-12-01T00:00:00Z'});
  const transfer = vi.spyOn(environmentTransfer, 'transferCodexEnvironment').mockImplementation(async (id, userId, envId) => {
    expect(userId).toBe(owner);
    getDb().prepare('UPDATE sessions SET agent_environment_id=?,native_session_id=? WHERE id=?').run(envId, 'new-native', id);
    return { ok: true, history_id: 'copied-history' };
  });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const clients = mcpClients(address);
  try {
    const headers = header('dev-one');
    const client = fileURLToPath(new URL('../src/data/agent-skills/agent-docs/scripts/platform_api.py', import.meta.url));
    const env = { ...process.env, AGENT_MANAGER_COLLABORATION_URL: address + base,
      AGENT_MANAGER_COLLABORATION_SESSION: headers.authorization.slice('Bearer '.length) };
    const run = async (...args: string[]) => JSON.parse((await promisify(execFile)('python3', [client, ...args], { env, timeout: 5000 })).stdout);
    const discovery = await run('search-api', '切换 Codex 账号', '--method', 'POST', '--limit', '1');
    expect(discovery.endpoints).toMatchObject([{ endpoint_id: 'POST /api/agent-docs/tabs/:id/environments', access: 'tab' }]);
    const options = await run('tab-environments', '--environment-id=' + target.id, '--', 'dev-two');
    expect(options).toMatchObject({ current: 'native', native_id: native, can_switch: true, history_mode:'copy', preserve_settings:true, state:'ready',default_model:'test-model',models,
      environments: expect.arrayContaining([{ id: target.id, name: target.name, kind: 'account', enabled: true, can_control: true, system_username: 'fixture' }]) });
    expect(options.environments.find((environment: {id: string}) => environment.id === target.id)).not.toHaveProperty('connection');
    expect(readModels).toHaveBeenCalledWith(target.id);

    const payload = { request_id: 'transfer', environment_id: target.id, expected_native_id: native, model: 'test-model', effort: 'high' };
    const attempt = (id: string, body: object) => app.inject({ method: 'POST', url: base + '/tabs/' + id + '/environments', headers, payload: body });
    expect((await attempt('codex-other-owner', { ...payload, request_id: 'foreign' })).json()).toMatchObject({ result: { status: 'rejected' } });
    expect((await attempt('dev-two', { ...payload, request_id: 'stale', expected_native_id: 'stale' })).json()).toMatchObject({ result: { status: 'rejected' } });
    transfer.mockResolvedValueOnce({ ok: false, error: '原会话尚未结束' });
    expect((await attempt('dev-two', { ...payload, request_id: 'busy' })).json()).toMatchObject({ result: { status: 'rejected', reason: expect.stringContaining('原会话尚未结束') } });
    expect(manager.getSession('dev-two')?.native_session_id).toBe(native);

    const {model: _model, effort: _effort, ...preserveSettings} = payload;
    const receipt = await run('switch-tab-environment', '--request-id=transfer', '--environment-id=' + target.id,
      '--expected-native-id=' + native, '--', 'dev-two');
    expect(receipt).toMatchObject({ state: 'settled', result: { status: 'applied', environment_id: target.id, native_id: 'new-native', history_id: 'copied-history' } });
    expect((await attempt('dev-two', preserveSettings)).json()).toEqual(receipt);
    expect(transfer).toHaveBeenCalledTimes(2);
    expect(transfer).toHaveBeenLastCalledWith('dev-two', owner, target.id, undefined, native);

    const mcp = await clients.connect('dev-one');
    const call = (action: string, fields: Record<string, unknown>) => mcp.callTool({ name: 'agents', arguments: { action, ...fields } });
    expect((await call('environments', { tab_id: 'dev-two' })).structuredContent)
      .toMatchObject({ current: target.id, native_id: 'new-native' });
    expect((await call('switch_environment', { ...preserveSettings, tab_id: 'dev-two' })).structuredContent).toEqual(receipt);
    expect(transfer).toHaveBeenCalledTimes(2);
  } finally { await clients.close(); }
});

it('runs independent account switches concurrently and serializes operations on the same agent', async () => {
  tab('batch-first',owner,'p','codex');
  tab('batch-second',owner,'q','codex');
  tab('batch-foreign',other,'p','codex');
  const target = await saveCodexEnvironment({name:'Batch account',allowed_user_ids:[owner],
    connection:{username:'fixture',port:22,codexCommand:'codex'}});
  let release!: () => void;
  const gate = new Promise<void>(resolve => {release=resolve;});
  const entered: string[] = [];
  const transfer = vi.spyOn(environmentTransfer,'transferCodexEnvironment').mockImplementation(async (tabId, userId, envId) => {
    expect(userId).toBe(owner);
    entered.push(tabId);
    await gate;
    getDb().prepare('UPDATE sessions SET agent_environment_id=?,native_session_id=? WHERE id=?').run(envId,'migrated-'+tabId,tabId);
    return {ok:true,history_id:'history-'+tabId};
  });
  const swap = (tab_id: string, request_id: string) => ({tool:'agents',arguments:{
    action:'switch_environment',tab_id,request_id,environment_id:target.id,expected_native_id:native,model:'test-model',effort:'high',
  }});
    const {model: _model, effort, ...accountOnly} = swap('batch-first','first').arguments;
    const calls = [
      {tool:'agents',arguments:{...accountOnly,request_id:'incomplete',effort}},
      {tool:'agents',arguments:accountOnly},
      swap('batch-first','stale-same-tab'),swap('batch-second','second'),swap('batch-foreign','forbidden'),
    ];
  const address = await app.listen({host:'127.0.0.1',port:0});
  const clients = mcpClients(address);
  try {
    const mcp = await clients.connect('dev-one');
    const run = () => mcp.callTool({name:'platform_api',arguments:{action:'batch',calls}});
    const pending = run();
    try {await expect.poll(() => [...entered].sort(),{timeout:2000}).toEqual(['batch-first','batch-second']);}
    finally {release();}
    const result = await pending;
    expect(result.structuredContent).toMatchObject({results:[
      {request_id:'incomplete',status:'rejected',result:{status_code:400,fields:['model']}},
      {request_id:'first',result:{result:{status:'applied'}}},
      {request_id:'stale-same-tab',result:{result:{status:'rejected'}}},
      {request_id:'second',result:{result:{status:'applied'}}},
      {request_id:'forbidden',result:{result:{status:'rejected'}}},
    ]});
    expect((await run()).structuredContent).toEqual(result.structuredContent);
    expect(transfer).toHaveBeenCalledTimes(2);
    expect(transfer).toHaveBeenCalledWith('batch-first',owner,target.id,undefined,native);
    tab('channel-batch-first',owner,'p','codex');
    tab('channel-batch-second',owner,'q','codex');
    const inbox = receiveMessage({userId:owner,externalUserId:owner,chatId:'batch-channel',messageId:'batch-msg',content:'批量换号'});
    tab('batch-source',owner,null,'codex');
    getDb().prepare("UPDATE platform_ai_conversations SET session_id='batch-source' WHERE id=?").run(inbox.conversation_id);
    const channelBatch = async (calls:object[]) => (await app.inject({method:'POST',url:base+'/invoke-batch',headers:header('batch-source'),payload:{calls}})).json();
    const inspection = await channelBatch(['channel-batch-first','channel-batch-second'].map(tab_id => ({
      tool:'agents',arguments:{action:'environments',tab_id},
    })));
    expect(inspection.results).toMatchObject([
      {result:{tab_id:'channel-batch-first',native_id:native,can_switch:true}},
      {result:{tab_id:'channel-batch-second',native_id:native,can_switch:true}},
    ]);
    const channelResult = await channelBatch([swap('channel-batch-first','channel-first'),swap('channel-batch-second','channel-second'),
      swap('batch-foreign','channel-forbidden')]);
    expect(channelResult.results).toMatchObject([
      {result:{result:{status:'applied'}}},
      {result:{result:{status:'applied'}}},
      {result:{result:{status:'rejected'}}},
    ]);
    expect(transfer).toHaveBeenCalledTimes(4);
    const unauthenticated = await app.inject({method:'POST',url:base+'/invoke-batch',payload:{calls}});
    expect(unauthenticated.statusCode).toBe(401);
  } finally {release(); await clients.close();}
});

it('requires collaboration write permission to edit an owned child', async () => {
  getDb().prepare("UPDATE sessions SET parent_session_id='dev-one' WHERE id='test'").run();
  setProjectToolAccess({projectId:'p',userId:owner,canSession:true,canTerminal:false,sessionClients:['claude'],grantedBy:owner});
  getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(owner);
  getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('docs-reader','Docs reader')").run();
  setRoleGrants('docs-reader', { agent_api: 'read' });
  setUserRoles(owner, ['docs-reader']);
  const headers = header('dev-one');
  const capabilities = (await app.inject({url:base + '/capabilities',headers})).json();
  expect(capabilities.operations).toContain('tab-controls');
  expect(capabilities.operations).not.toContain('update-tab-controls');
  const url = base + '/tabs/test/controls';
  expect((await app.inject({url,headers})).json()).toMatchObject({can_update:false});
  expect((await app.inject({method:'POST',url,headers,payload:{request_id:'read-only',execution:{model_id:'haiku'}}})).statusCode).toBe(403);
});

it.each([['test','claude'],['dev-two','codex']])('rejects obsolete queue options and sends once to %s with its source intact', async (target, agent) => {
  const submit = vi.spyOn(getAgent(agent).input, 'submit').mockResolvedValue(true);
  const headers = header('dev-one');
  const tabs = (await app.inject({url:base + '/tabs',headers})).json().tabs;
  const recipient = tabs.find((item:{tab_id:string}) => item.tab_id === target);
  expect(recipient).toMatchObject({can_receive:true});
  expect(recipient).not.toHaveProperty('can_queue_follow_up');
  const payload = { request_id:'direct-task', target_tab_ids:[target], intent:'task', text:'请复验' };
  const request = (extra = {}) => app.inject({method:'POST',url:base + '/messages',headers,payload:{...payload,...extra}});
  for (const after_current_turn of [true, false]) {
    const rejected = await request({after_current_turn});
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().fields).toContain('after_current_turn');
    expect(submit).not.toHaveBeenCalled();
  }
  const response = await request();
  const receipt = response.json().result.results[0];
  expect(receipt).toMatchObject({tab_id:target,status:'submitted',message_id:expect.any(String)});
  expect((await request()).json()).toEqual(response.json());
  expect(submit.mock.calls).toHaveLength(1);
  expect(submit.mock.calls[0][4]).toEqual({immediate:true});
  expect((await app.inject({url:base + '/inbox/' + receipt.message_id,headers:header(target)})).json())
    .toMatchObject({message:{source_tab_id:'dev-one',content:payload.text}});
  expect((await app.inject({method:'POST',url:base + '/messages',headers:header(target),
    payload:{request_id:'bad-reply',reply_to:receipt.message_id,after_current_turn:true,text:'不排队回传'}})).statusCode).toBe(400);
});

const handoffAgents = agentDescriptors().map(({id})=>id);
const idleOnly = handoffAgents.filter(id=>{
  const input=getAgent(id).input;
  return input.supportsIdleHandoff && !input.supportsImmediate;
});
function mockHandoffState(agent:string, state:'idle'|'running'|'waiting_for_input'|'unknown') {
  return vi.spyOn(getAgent(agent).runtime,'read').mockImplementation(async context=>({
    state, source:'fixture', session_id:context.nativeId, observed_at:new Date().toISOString(), last_activity_at:null, reason:'',
  }));
}

it.each(handoffAgents)('allows only authorized chats and cross-project creation from %s',async agent=>{
  const {setNoticeSelection}=await import('../src/services/platform-ai/project-notifications.js');
  const db=getDb();
  tab('requester',owner,'p',agent);
  const headers=header('requester');
  const spawn=vi.spyOn(manager,'spawnSession').mockImplementation(async id=>{
    db.prepare("UPDATE sessions SET status='running',native_session_id=? WHERE id=?").run(native,id);
  });
  const result=await app.inject({url:base+'/tabs',method:'POST',headers,
    payload:{name:'Review',request_id:'review',project_id:'q',execution:{agent_id:'claude'}}});
  expect(result.json()).toMatchObject({result:{project_id:'q',launch_status:'ready',applied_execution:{agent_id:'claude'}}});
  expect(spawn).toHaveBeenCalledTimes(1);
  db.prepare("INSERT INTO platform_ai_channels(id,name,kind,enabled) VALUES('qq','QA','qq',1)").run();
  db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES('qa','qq','qa',?)").run(owner);
  db.prepare("INSERT INTO platform_ai_conversations(id,user_id,channel_id,external_user_id,external_chat_id) VALUES('room',?,'qq','qa','group')").run(owner);
  const chats=[{conversation_id:'room',receive:true,reply:true,send:true}];
  setNoticeSelection(owner,{scope:'agents',project_id:'p',session_ids:['requester'],mode:'inherit',chats});
  const targets=async()=> (await app.inject({url:base+'/channel-targets',headers})).json().targets;
  expect(await targets()).toMatchObject(chats);
  const send=async()=>app.inject({method:'POST',url:base+'/channel-send',headers,
    payload:{conversation_id:'room',request_id:'update',text:'测试进展'}});
  expect((await send()).json()).toMatchObject({result:{status:'queued'}});
  db.prepare("UPDATE sessions SET project_id='q' WHERE id='requester'").run();
  expect(db.prepare('SELECT id FROM platform_ai_agent_chats').all()).toEqual([]);
  expect((await send()).statusCode).not.toBe(200);
});

it.each(handoffAgents)('delivers one reply per request to idle %s and exposes it in the inbox', async agent => {
  const source = 'source-' + agent;
  tab(source,owner,'q',agent);
  mockHandoffState(agent,'idle');
  vi.spyOn(getAgent('claude').input,'submit').mockResolvedValue(true);
  const send = async (id: string, payload: Record<string, unknown>) =>
    (await app.inject({method:'POST', url:base + '/messages', headers:header(id), payload})).json();
  const task = await send(source, {request_id:'idle-task',target_tab_ids:['test'],intent:'task',text:'检查画面'});
  const reply_to = task.result.results[0].message_id;
  const submit = vi.spyOn(getAgent(agent).input,'submit').mockClear().mockResolvedValue(true);
  for (const intent of ['note','result']) {
    const payload = {request_id:'idle-' + intent, reply_to, intent, text:'画面检查反馈'};
    const receipt = await send('test',payload);
    expect(receipt).toMatchObject({result:{results:[{tab_id:source,status:'submitted'}]}});
    expect(await send('test',payload)).toEqual(receipt);
    const id=receipt.result.results[0].message_id;
    expect((await app.inject({url:base+'/inbox/'+id,headers:header(source)})).json().message)
      .toMatchObject({content:payload.text,reply_to,intent});
  }
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls.every(call=>call[4]?.immediate)).toBe(true);
});

it.each(handoffAgents)('handles busy %s replies without queueing, duplicating or losing receipts',async agent=>{
  const source='busy-'+agent;
  tab(source,owner,'p',agent);
  vi.spyOn(getAgent('claude').input,'submit').mockResolvedValue(true);
  const send=async(id:string,payload:object)=>(await app.inject({method:'POST',url:base+'/messages',headers:header(id),payload})).json().result.results[0];
  const task=await send(source,{request_id:'busy-task',target_tab_ids:['test'],intent:'task',text:'验收'});
  const input=getAgent(agent).input;
  const submit=vi.spyOn(input,'submit').mockClear().mockResolvedValue(true);
  mockHandoffState(agent,'running');
  const payload={request_id:'busy-reply',reply_to:task.message_id,intent:'result',text:'已验收'};
  const receipt=await send('test',payload);
  expect(receipt).toMatchObject(input.supportsImmediate?{status:'submitted'}:{status:'stored',wake_status:'not_attempted'});
  expect(await send('test',payload)).toEqual(receipt);
  expect(await send('test',{...payload,request_id:'other'})).toMatchObject({code:'result_already_reported'});
  expect((await app.inject({url:base+'/inbox/'+receipt.message_id,headers:header(source)})).json().message)
    .toMatchObject({content:'已验收',reply_to:task.message_id});
  expect((await app.inject({url:base+'/inbox/'+receipt.message_id,headers:header('dev-two')})).statusCode).toBe(404);
  if(!input.supportsImmediate){
    expect(await send('test',{request_id:'new',target_tab_ids:[source],intent:'task',text:'新任务'})).toMatchObject({status:'rejected'});
  }
  expect(submit).toHaveBeenCalledTimes(input.supportsImmediate?1:0);
});

it.each(idleOnly)('discovers task replies via MCP and verifies the original assignment before storing for %s',async agent=>{
  tab('requester',owner,'p',agent);
  const submit=vi.spyOn(getAgent(agent).input,'submit').mockResolvedValue(true);
  mockHandoffState(agent,'waiting_for_input');
  vi.spyOn(getAgent('claude').input,'submit').mockResolvedValue(true);
  const clients=mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const source=await clients.connect('requester'), peer=await clients.connect('test'), stranger=await clients.connect('dev-two');
    const catalog=await peer.callTool({name:'platform_api',arguments:{action:'search',method:'POST',query_text:'Freehand 回传'}});
    expect(catalog.structuredContent?.endpoints).toContainEqual(expect.objectContaining({endpoint_id:'POST '+base+'/messages'}));
    const call=async(client:typeof peer,args:Record<string,unknown>)=>
      (await client.callTool({name:'agents',arguments:args})).structuredContent as any;
    const task=await call(source,{action:'send',request_id:'assignment',target_tab_ids:['test'],intent:'task',text:'查接口'});
    const reply_to=task.result.results[0].message_id;
    const reply={action:'reply',request_id:'receipt',reply_to,intent:'result',text:'查验完成'};
    expect((await call(stranger,reply)).result).toMatchObject({status:'rejected'});
    const receipt=(await call(peer,reply)).result.results[0];
    expect(receipt).toMatchObject({status:'stored',wake_status:'not_attempted'});
    expect((await call(source,{action:'read_message',message_id:receipt.message_id})).message)
      .toMatchObject({content:'查验完成',intent:'result',reply_to});
    expect((await call(peer,{action:'inbox'})).messages).toContainEqual(expect.objectContaining({message_id:reply_to,result_replied:true}));
    expect(submit).not.toHaveBeenCalled();
  } finally {await clients.close();}
});

it.each(['unknown','changed','revoked'])('fails closed during idle-only handoff preflight when target is %s',async scenario=>{
  const agent=idleOnly[0];
  tab('requester',owner,'p',agent);
  const submit=vi.spyOn(getAgent(agent).input,'submit').mockResolvedValue(true);
  vi.spyOn(getAgent('claude').input,'submit').mockResolvedValue(true);
  const task=await app.inject({method:'POST',url:base+'/messages',headers:header('requester'),
    payload:{request_id:'create',target_tab_ids:['test'],intent:'task',text:'请验收'}});
  const reply_to=task.json().result.results[0].message_id;
  vi.spyOn(getAgent(agent).runtime,'read').mockImplementation(async context=>{
    if(scenario==='changed')getDb().prepare("UPDATE sessions SET native_session_id='other' WHERE id='requester'").run();
    if(scenario==='revoked')getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='requester'").run(other);
    return {source:'fixture',session_id:context.nativeId,state:scenario==='unknown'?'unknown':'running',
      observed_at:new Date().toISOString(),last_activity_at:null,reason:''};
  });
  const response=await app.inject({method:'POST',url:base+'/messages',headers:header('test'),
    payload:{request_id:'reply',reply_to,intent:'result',text:'已完成'}});
  expect(response.json().result.results[0]).toMatchObject({status:'rejected'});
  expect(getDb().prepare('SELECT 1 FROM agent_docs_handoffs WHERE reply_to=?').get(reply_to)).toBeUndefined();
  expect(submit).not.toHaveBeenCalled();
});

it('never falls back to queued input when an engine cannot confirm immediate delivery', async () => {
  const headers = header('dev-one');
  for (const { id } of agentDescriptors()) {
    const target = 'handoff-' + id;
    tab(target, owner, 'p', id);
    const input = getAgent(id).input;
    mockHandoffState(id,'idle');
    const submit = vi.spyOn(input, 'submit');
    const tabs = (await app.inject({url:base + '/tabs',headers})).json().tabs;
    expect(tabs).toContainEqual(expect.objectContaining({tab_id:target,can_receive:true}));
    for (const status of ['rejected', 'unknown'] as const) {
      submit.mockReset().mockRejectedValue(new AgentSubmissionError('fixture', status));
      const payload = { request_id: target + '-' + status, target_tab_ids:[target], text:'补充验收要求' };
      const send = async () => (await app.inject({method:'POST',url:base + '/messages',headers,payload})).json();
      const receipt = await send();
      expect(receipt, id).toMatchObject({result:{results:[{tab_id:target,status}]}});
      expect(await send()).toEqual(receipt);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit.mock.calls[0][4]).toEqual({
        immediate: true,
        ...(input.supportsProjectAutomation && { projectAutomation: { userId: owner, projectId: 'p' } }),
      });
    }
  }
});

it('bounds delivery across simultaneous dispatches and retains each target receipt', async () => {
  const targets = Array.from({ length: 8 }, (_, index) => {
    const id = `batch-child-${index}`;
    tab(id, owner, 'p', index % 2 ? 'claude' : 'codex');
    return id;
  });
  let active = 0, peak = 0, started = 0;
  const gate = Promise.withResolvers<void>();
  const submit = async () => {
    peak = Math.max(peak, ++active);
    started++;
    try { await gate.promise; return true; }
    finally { active--; }
  };
  const codex = vi.spyOn(getAgent('codex').input, 'submit').mockImplementation(submit);
  const claude = vi.spyOn(getAgent('claude').input, 'submit').mockImplementation(submit);
  const send = (sender: string, ids: string[]) => app.inject({
    method: 'POST', url: base + '/messages', headers: header(sender),
    payload: { request_id: 'parallel-delivery', target_tab_ids: ids, text: '核对变更', intent: 'task' },
  });
  const first = send('dev-one', targets.slice(0, 4));
  const second = send('dev-two', targets.slice(4));
  try {
    await vi.waitFor(() => expect(started).toBeGreaterThanOrEqual(4));
    for (const sender of ['dev-one', 'dev-two']) {
      const receipt = await app.inject({ url: base + '/operations/parallel-delivery', headers: header(sender) });
      expect(receipt.json()).toMatchObject({ state: 'pending' });
    }
    const durable = getDb().prepare("SELECT count(*) AS total FROM agent_docs_handoffs WHERE request_id='parallel-delivery'").get();
    expect(durable).toEqual({ total: 4 });
  } finally {
    gate.resolve();
    await Promise.allSettled([first, second]);
  }
  expect(peak).toBe(4);
  const results = (await Promise.all([first, second])).flatMap(response => response.json().result.results);
  expect(results).toMatchObject(targets.map(tab_id => ({ tab_id, status: 'submitted', message_id: expect.any(String) })));
  expect((await send('dev-one', targets.slice(0, 4))).json()).toEqual((await first).json());
  expect(codex).toHaveBeenCalledTimes(4);
  expect(claude).toHaveBeenCalledTimes(4);
});

it('delivers several sources immediately in receipt order and routes each reply to its original sender', async () => {
  const claude = vi.spyOn(getAgent('claude').input, 'submit').mockResolvedValue(true);
  const codex = vi.spyOn(getAgent('codex').input, 'submit').mockResolvedValue(true);
  const post = async (id: string, data: Record<string, unknown>) =>
    (await app.inject({ method: 'POST', url: base + '/messages', headers: header(id), payload: data })).json();
  const list = async () => (await app.inject({ url: base + '/inbox', headers: header('test') })).json().messages;

  const first = { request_id: 'request-a', target_tab_ids: ['test', 'different-owner'], text: '验收功能 A' };
  const dispatch = await post('dev-one', first);
  expect(dispatch).toMatchObject({ request_id: 'request-a', state: 'settled', result: { results: [
    { tab_id: 'test', status: 'submitted', message_id: expect.any(String) },
    { tab_id: 'different-owner', status: 'rejected' },
  ] } });
  expect(await post('dev-one', first)).toEqual(dispatch);
  await post('dev-two', { request_id: 'request-b', target_tab_ids: ['test'], text: '验收功能 B' });
  expect(claude).toHaveBeenCalledTimes(2);
  expect(claude.mock.calls.every(call => call[4]?.immediate && !call[4].afterCurrentTurn)).toBe(true);
  const received = await list();
  expect(received).toMatchObject([{ source_tab_id: 'dev-one', preview: '验收功能 A' }, { source_tab_id: 'dev-two', preview: '验收功能 B' }]);
  const [a, b] = received.map((row: { message_id: string }) => row.message_id);
  expect((await app.inject({ url: base + '/inbox/' + b, headers: header('test') })).json()).toMatchObject({ message: { content: '验收功能 B', source_tab_id: 'dev-two' } });
  expect((await app.inject({ url: base + '/inbox/' + b, headers: header('dev-one') })).statusCode).toBe(404);
  const firstNative = claude.mock.calls[0][1];
  expect(firstNative).toContain(`source_tab_id=dev-one · message_id=${a}`);
  expect(linkConversationInputs('test', native, [{ id: 'native-echo', role: 'user', text: firstNative, timestamp: null, client_id: a }])).toMatchObject([
    { text: '验收功能 A', input_source: { kind: 'agent_handoff', label: 'dev-one' } },
  ]);

  expect(await post('dev-one', { request_id: 'wrong-recipient', reply_to: b, text: '偷换结果' }))
    .toMatchObject({ result: { status: 'rejected' } });
  const replyB = await post('test', { request_id: 'result-b', reply_to: b, text: 'B 通过', intent: 'result' });
  expect(replyB).toMatchObject({ result: { results: [{ tab_id: 'dev-two', status: 'submitted' }] } });
  expect(await list()).toMatchObject([{ result_replied: false }, { result_replied: true }]);
  expect(codex).toHaveBeenCalledTimes(1);
  expect(codex.mock.calls[0][4]).toEqual({ immediate: true });
  expect(codex.mock.calls[0][1]).toContain(`reply_to=${b}`);
  expect(await post('test', { request_id: 'result-a', reply_to: a, text: 'A 发现问题' }))
    .toMatchObject({ result: { results: [{ tab_id: 'dev-one', status: 'submitted' }] } });
  expect((await app.inject({ url: base + '/operations/request-a', headers: header('dev-one') })).json()).toEqual(dispatch);
});

it.each(handoffAgents)('lets %s dispatch and create without first reviewing completed children', async parentAgent => {
  const parent = 'dispatch-parent', child = 'test', otherTarget = 'dev-two';
  tab(parent, owner, 'p', parentAgent);
  if (getAgent(parentAgent).environment?.choices) {
    writeAgentManagement('codex', { defaults: {}, providers: [{
      id: 'fixture', name: 'Fixture', enabled: true, kind: 'responses',
      fields: { models: ['model1'], defaultModel: 'model1', protocol: 'responses', baseUrl: 'http://127.0.0.1:1/v1' },
    }] });
    getDb().prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)')
      .run('agent_management_codex_provider_secret:fixture', sealAgentSecret(randomUUID(), 'codex-provider:fixture'));
    getDb().prepare("UPDATE sessions SET agent_environment_id='provider:fixture' WHERE id=?").run(parent);
  }
  getDb().prepare('UPDATE sessions SET parent_session_id=? WHERE id=?').run(parent, child);
  const submissions = [...new Set(['claude', 'codex', parentAgent])].map(agent => {
    mockHandoffState(agent, 'idle');
    return vi.spyOn(getAgent(agent).input, 'submit').mockResolvedValue(true);
  });
  const spawn = vi.spyOn(manager, 'spawnSession').mockImplementation(async id => {
    getDb().prepare("UPDATE sessions SET status='running',native_session_id=? WHERE id=?").run(native, id);
  });
  const kill = vi.spyOn(manager, 'killSession').mockImplementation(async id => {
    getDb().prepare("UPDATE sessions SET status='cancelled' WHERE id=?").run(id);
    return true;
  });
  const post = (id: string, path: string, payload: object) =>
    app.inject({ method: 'POST', url: base + path, headers: header(id), payload });
  const assign = { request_id: 'first-task', target_tab_ids: [child], text: '验收候选版本', intent: 'task' };
  const sent = (await post(parent, '/messages', assign)).json();
  const taskId = sent.result.results[0].message_id;
  const returned = (await post(child, '/messages', { request_id: 'first-result', reply_to: taskId, text: '验收完成', intent: 'result' })).json();
  const review = { task_message_id: taskId, result_message_id: returned.result.results[0].message_id };

  expect((await post(parent, '/messages', assign)).json()).toEqual(sent);
  const supportsBatch = getAgent(parentAgent).input.supportsImmediate;
  const batchId = supportsBatch
    ? (await post(parent, '/batches', { request_id: 'second-batch' })).json().result.batch_id
    : undefined;
  if (supportsBatch) expect(batchId).toEqual(expect.any(String));
  const task = { request_id: 'second-task', target_tab_ids: [otherTarget], batch_id: batchId, text: '核对回归', intent: 'task' };
  const create = { request_id: 'new-child', name: '独立验收', initial_message: '检查窄屏', batch_id: batchId };
  const sentAgain = await post(parent, '/messages', task);
  expect(sentAgain.statusCode).toBe(200);
  expect(sentAgain.json().result.results[0].status).toBe('submitted');
  const created = await post(parent, '/tabs', create);
  expect(created.statusCode).toBe(200);
  expect(created.json(), created.json().result.reason).toMatchObject({ result: { launch_status: 'ready', initial_message_status: 'submitted' } });
  expect(manager.getSession(created.json().result.tab_id)?.cli_type).toBe(parentAgent);

  const replay = await post(parent, '/invoke-batch', { calls: [
    { tool: 'agents', arguments: { action: 'send', ...task } },
    { tool: 'agents', arguments: { action: 'create', ...create } },
  ] });
  expect(replay.json().results).toMatchObject([{ result: sentAgain.json() }, { result: created.json() }]);
  if (supportsBatch) {
    const batch = await app.inject({ url: base + '/batches/' + batchId, headers: header(parent) });
    expect(batch.json().task_count).toBe(2);
  }
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(kill).not.toHaveBeenCalled();
  expect(submissions.flatMap(submit => submit.mock.calls)).toHaveLength(4);
  expect(manager.getSession(child)?.status).toBe('running');
  const children = (await app.inject({ url: base + '/tabs?children=true', headers: header(parent) })).json();
  expect(children.tabs).toContainEqual(expect.objectContaining({ tab_id: child, state:'idle', session_status:'running', cleanup_review: review }));

  const legacy = { ...task, request_id: 'legacy-task', retain_child_tab_ids: [child] };
  const retained = await post(parent, '/messages', legacy);
  expect(retained.json().result.results[0].status).toBe('submitted');
  expect((await post(parent, '/messages', legacy)).json()).toEqual(retained.json());
  const closed = await post(parent, '/tabs/' + child + '/delete', { request_id: 'close-returned', reviewed_result_id: review.result_message_id });
  expect(closed.json()).toMatchObject({ result: { status: 'closed', history_status: 'retained' } });
  expect(manager.getSession(child)?.native_session_id).toBe(native);
});

it.each([['dev-one', 'claude'], ['dev-two', 'codex']])('lets %s optionally close a reviewed idle child and preserves its history', async (parent, agent) => {
  const child = 'closeout-child';
  tab(child, owner, 'p', agent);
  getDb().prepare('UPDATE sessions SET parent_session_id=? WHERE id=?').run(parent, child);
  const adapter = getAgent(agent);
  const submit = vi.spyOn(adapter.input, 'submit').mockResolvedValue(true);
  const runtime = vi.spyOn(adapter.runtime, 'read').mockResolvedValue({
    source: 'fixture', session_id: native, state: 'running', last_activity_at: null, observed_at: '', reason: '',
  });
  const queued = vi.spyOn(adapter.input, 'hasQueuedFollowUp').mockResolvedValue(false);
  const kill = vi.spyOn(manager, 'killSession').mockImplementation(async id => {
    getDb().prepare("UPDATE sessions SET status='cancelled' WHERE id=?").run(id);
    return true;
  });
  const post = (source: string, path: string, payload: object) =>
    app.inject({ method: 'POST', url: base + path, headers: header(source), payload });
  const assign = async (request_id: string) => (await post(parent, '/messages',
    { request_id, target_tab_ids: [child], intent: 'task', text: '验收窄屏布局' })).json().result.results[0].message_id;
  const result = async (request_id: string, reply_to: string) => (await post(child, '/messages',
    { request_id, reply_to, intent: 'result', text: '窄屏布局通过。' })).json().result.results[0].message_id;
  const close = (source: string, request_id: string, reviewed_result_id: string) =>
    post(source, '/tabs/' + child + '/delete', { request_id, reviewed_result_id });

  const initial = await assign('task-before-close');
  const reviewed = await result('first-review', initial);
  const direct = submit.mock.calls.at(-1)![1];
  expect(direct).not.toContain('closeout=');
  expect(direct).toContain(`reply_to=${initial}`);
  for (const text of [direct, direct.replace(']\n', ' · closeout=旧版收尾提示]\n')]) {
    expect(linkConversationInputs(parent, native, [{ id: 'return-echo', role: 'user', text,
      timestamp: null, client_id: reviewed }])[0].text).toBe('窄屏布局通过。');
  }

  const sibling = parent === 'dev-one' ? 'dev-two' : 'dev-one';
  expect((await close(sibling, 'foreign-close', reviewed)).json().result.status).toBe('rejected');
  expect((await close(parent, 'still-busy', reviewed)).json().result.status).toBe('rejected');
  runtime.mockResolvedValue({ source: 'fixture', session_id: native, state: 'idle', last_activity_at: null, observed_at: '', reason: '' });
  queued.mockResolvedValue(true);
  expect((await close(parent, 'still-queued', reviewed)).json().result.status).toBe('rejected');
  queued.mockResolvedValue(false);
  const followup = await assign('task-follow-up');
  expect((await close(parent, 'has-follow-up', reviewed)).json().result.status).toBe('rejected');
  const final = await result('final-review', followup);
  expect((await close(parent, 'obsolete-review', reviewed)).json().result.status).toBe('rejected');
  expect(kill).not.toHaveBeenCalled();
  expect((await close(parent, 'accepted-close', final)).json().result)
    .toMatchObject({ status: 'closed', history_status: 'retained' });
  expect((await close(parent, 'accepted-close', final)).json().result.status).toBe('closed');
  expect(kill).toHaveBeenCalledTimes(1);
  expect(manager.getSession(child)?.native_session_id).toBe(native);
});

it('keeps the current batch moving and leaves children with unresolved work out of cleanup', async () => {
  const db = getDb(), parent = 'dev-one', child = 'test';
  db.prepare('UPDATE sessions SET parent_session_id=? WHERE id=?').run(parent, child);
  vi.spyOn(getAgent('claude').input, 'submit').mockResolvedValue(true);
  vi.spyOn(getAgent('codex').input, 'submit').mockResolvedValue(true);
  const post = (id: string, path: string, payload: object) =>
    app.inject({ method: 'POST', url: base + path, headers: header(id), payload });
  const batch = (await post(parent, '/batches', {request_id: 'open-review-batch'})).json().result.batch_id;
  const send = (request_id: string, target: string, batch_id?: string) => post(parent, '/messages', {
    request_id, batch_id, target_tab_ids: [target], intent: 'task', text: request_id,
  });
  const first = (await send('first-child-task', child, batch)).json().result.results[0].message_id;
  await post(child, '/messages', {request_id: 'done', reply_to: first, intent: 'result', text: '通过'});
  expect((await send('another-same-batch', 'dev-two', batch)).statusCode).toBe(200);
  expect((await send('outside-batch', 'dev-two')).json()).toMatchObject({ result: { results: [{ status: 'submitted' }] } });

  // Explicitly reusing the child makes it ineligible for cleanup until this
  // new task returns a result, even though an older task already has one.
  expect((await send('reuse-child', child)).statusCode).toBe(200);
  const children = (await app.inject({url: base + '/tabs?children=true', headers: header(parent)})).json().tabs;
  expect(children).toHaveLength(1);
  expect(children[0]).not.toHaveProperty('cleanup_review');
  expect((await send('independent-work', 'dev-two')).statusCode).toBe(200);
});

it('reviews a returned child whose ended agent is still visible and excludes it after closing', async () => {
  const db = getDb(), child = 'test';
  db.prepare("UPDATE sessions SET parent_session_id='dev-one' WHERE id=?").run(child);
  vi.spyOn(getAgent('claude').input, 'submit').mockResolvedValue(true);
  const send = (tabId: string, payload: object) =>
    app.inject({method: 'POST', url: base + '/messages', headers: header(tabId), payload});
  const original = await send('dev-one', {request_id: 'old', target_tab_ids: [child], intent: 'task', text: '验收'});
  await send(child, {request_id: 'returned', reply_to: original.json().result.results[0].message_id, intent: 'result', text: '已完成'});
  db.prepare("UPDATE sessions SET status='completed' WHERE id=?").run(child);
  db.prepare("INSERT INTO user_ui_state(user_id,key,value) VALUES(?,'project:p',?)")
    .run(owner, JSON.stringify({terminalInstances: [{ id: child }]}));
  const list = async () => (await app.inject({url: base + '/tabs?children=true&include_ended=true', headers: header('dev-one')})).json().tabs;
  expect(await list()).toMatchObject([{tab_id: child, cleanup_review: {result_message_id: expect.any(String)}}]);
  const close = await app.inject({
    method: 'POST', url: base + '/tabs/' + child + '/delete', headers: header('dev-one'), payload: {request_id: 'cleanup'},
  });
  expect(close.json()).toMatchObject({result: {status: 'closed', history_status: 'retained'}});
  expect((await list())[0]).not.toHaveProperty('cleanup_review');
  expect(manager.getSession(child)?.status).toBe('completed');
});

it.each(['claude', 'codex'].flatMap(agent => ([
  [agent, 'remind', 'child'], [agent, 'remind', 'peer'], [agent, 'remind', 'reply'], [agent, 'brief', 'continuation'],
  [agent, 'brief', 'child'], [agent, 'new', 'child'], [agent, 'compact', 'child'],
] as const)))('automatically carries brief history for a %s %s rule (%s)', async (agent, action, relation) => {
  const parent = agent === 'codex' ? 'dev-two' : 'dev-one';
  const target = 'guarded-child';
  const oldId = '019ff003-8888-7888-8888-888888888888';
  const freshId = '019ff002-8888-7888-8888-888888888888';
  const child = relation === 'child';
  tab(target, owner, 'p', agent);
  getDb().prepare('UPDATE sessions SET parent_session_id=?,native_session_id=? WHERE id=?').run(child ? parent : null, oldId, target);
  const adapter = getAgent(agent);
  const submit = vi.spyOn(adapter.input, 'submit').mockResolvedValue(true);
  const post = (source: string, payload: object) => app.inject({
    method: 'POST', url: base + '/messages', headers: header(source), payload,
  });
  let replyTo: string | undefined;
  let pendingId: string | undefined;
  if (relation === 'continuation') {
    const send = async (source:string, payload:object) => (await post(source, payload)).json().result.results[0].message_id;
    pendingId = await send(parent, {request_id:'prepare', intent:'task', target_tab_ids:[target], text:'准备并等待上线'});
    const inquiry = await send(parent, {request_id:'check', intent:'note', target_tab_ids:[target], text:'确认准备进展'});
    replyTo = await send(target, {request_id:'ready', intent:'note', reply_to:inquiry, text:'已准备，等待通知'});
    expect(replyTo).toBeTruthy();
    submit.mockClear();
  }
  if (relation === 'reply') {
    const first = (await post(target, { request_id: 'first', intent: 'task', target_tab_ids: [parent], text: '复验结果如何？' })).json();
    expect(first.result.results[0]).toMatchObject({ status: 'submitted', message_id: expect.any(String) });
    replyTo = first.result.results[0].message_id;
    submit.mockClear();
  }
  getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY, JSON.stringify({
    enabled: true, rules: [{ action, conditions: { operator: 'and', conditions: [{ type: 'context_percent', value: 70 }] } }],
  }));
  vi.spyOn(adapter.telemetry, 'read').mockImplementation(async context => ({
    usage: { total: {}, last: { total_tokens: context.nativeId === oldId ? 800 : 0 }, window: 1000 }, observed_at: null,
  }));
  vi.spyOn(adapter.runtime, 'read').mockImplementation(async context => ({
    source: 'fixture', session_id: context.nativeId, state: 'idle', observed_at: new Date().toISOString(),
    last_activity_at: null, reason: '',
  }));
  const read = vi.spyOn(history, 'readConversation').mockResolvedValue({
    available: true, generation: 'fixture', has_more: false, reset: false, statistics: [], metadata: null, cache_drops: [],
    messages: [
      { id: 'earlier-input', role: 'user', text: '检查候选版本', timestamp: null },
      { id: 'earlier-result', role: 'assistant', phase: 'final', text: '已有验收证据', timestamp: null },
    ],
  });
  const replace = vi.spyOn(manager, 'newSessionConversation').mockImplementation(async (id, _preference, _replacement, expected) => {
    expect(expected).toBe(oldId);
    getDb().prepare('UPDATE sessions SET native_session_id=? WHERE id=?').run(freshId, id);
    return { ok: true, history_id: 'retained-history' };
  });
  const request = () => post(parent, {
    request_id: 'guarded-task', text: '复验窄屏',
    ...(replyTo ? { intent: pendingId ? 'note' : 'result', reply_to: replyTo } : { intent: child ? 'task' : 'note', target_tab_ids: [target] }),
  });
  expect(manager.getSession(target)).toMatchObject({ agent_id: agent, native_session_id: oldId, parent_session_id: child ? parent : null, status: 'running' });
  const result = await request();
  const receipt = result.json().result.results[0];
  expect(receipt, JSON.stringify(receipt)).toMatchObject({ tab_id: target, status: 'submitted', guard_action: 'brief', message_id: expect.any(String) });
  expect(replace).toHaveBeenCalledExactlyOnceWith(target,undefined,undefined,oldId,undefined,
    expect.objectContaining({automated:true,autoHandoffUserId:owner}));
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0][0].nativeId).toBe(freshId);
  const text = submit.mock.calls[0][1];
  expect(text).toContain(`source_tab_id=${parent} · message_id=${receipt.message_id}`);
  if (replyTo) {
    expect((await app.inject({ url: base + '/inbox/' + receipt.message_id, headers: header(target) })).json())
      .toMatchObject({ message: { reply_to: replyTo, source_tab_id: parent, content: '复验窄屏' } });
  }
  const visible = linkConversationInputs(target, freshId, [{id: 'guard-echo', role: 'user', text, timestamp: null, client_id: receipt.message_id}])[0];
  expect(visible.input_source).toEqual({ kind: 'agent_handoff', label: parent });
  if (pendingId) {
    expect(text).toContain(pendingId);
    const status = async () => (await app.inject({url:base+'/tabs/'+target,headers:header(parent)})).json().has_unreturned_task;
    expect(await status()).toBe(true);
    expect((await request()).json()).toEqual(result.json());
    expect(submit).toHaveBeenCalledOnce();
    const finish = (request_id:string) => post(target,{request_id,intent:'result',reply_to:pendingId,text:'完成复验'});
    expect((await finish('finish')).json().result.results[0].status).toBe('submitted');
    expect(await status()).toBe(false);
    expect((await finish('duplicate')).json().result.results[0].code).toBe('result_already_reported');
    expect(submit).toHaveBeenCalledTimes(2);
    return;
  }
  expect(parseBriefContext(visible.text)).toMatchObject({ input: '复验窄屏', context: { turns: [{ input: '检查候选版本', conclusion: '已有验收证据' }] } });
  expect(read.mock.calls.map(([session])=>session.id)).toEqual(child ? [parent,target] : [target]);
  expect((await request()).json()).toEqual(result.json());
  expect(submit).toHaveBeenCalledTimes(1);
});

it('keeps the old child conversation when protected dispatch encounters outstanding work', async () => {
  const db = getDb(), child = 'test';
  db.prepare("UPDATE sessions SET parent_session_id='dev-one' WHERE id=?").run(child);
  const adapter = getAgent('claude');
  const submit = vi.spyOn(adapter.input, 'submit').mockResolvedValue(true);
  const post = (request_id: string, intent: 'task' | 'note' = 'task') => app.inject({
    method: 'POST', url: base + '/messages', headers: header('dev-one'),
    payload: { request_id, intent, target_tab_ids: [child], text: request_id },
  });
  const read = (tabId: string) => app.inject({url:base + '/tabs/' + tabId,headers:header('dev-one')});
  expect((await read(child)).json()).toMatchObject({has_unreturned_task:false});
  expect((await read('different-owner')).statusCode).toBe(404);
  const original = (await post('outstanding')).json().result.results[0];
  expect(original.status).toBe('submitted');
  const reply = async (reply_to:string,request_id:string) => (await app.inject({
    method:'POST',url:base+'/messages',headers:header('dev-one'),payload:{request_id,reply_to,intent:'note',text:'上线通知'},
  })).json().result.results[0];
  const incoming = (await app.inject({method:'POST',url:base+'/messages',headers:header(child),
    payload:{request_id:'waiting',reply_to:original.message_id,intent:'note',text:'等待上线'}})).json().result.results[0];
  expect(incoming.status).toBe('submitted');
  submit.mockClear();
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY, JSON.stringify({
    enabled: true, rules: [{ action: 'new', conditions: { operator: 'and', conditions: [{ type: 'context_percent', value: 50 }] } }],
  }));
  vi.spyOn(adapter.telemetry, 'read').mockResolvedValue({
    usage: { total: {}, last: {total_tokens: 80}, window: 100 }, observed_at: null,
  });
  vi.spyOn(adapter.runtime, 'read').mockResolvedValue({
    source: 'fixture', session_id: native, state: 'idle', observed_at: new Date().toISOString(), last_activity_at: null, reason: '',
  });
  expect((await read(child)).json()).toMatchObject({state:'idle',has_unreturned_task:true});
  const replace = vi.spyOn(manager, 'newSessionConversation');
  const receipt = (await post('another')).json().result.results[0];
  expect(receipt).toMatchObject({status: 'rejected', reason: expect.stringContaining('已有任务待回传')});
  expect((await post('note-while-awaiting','note')).json().result.results[0])
    .toMatchObject({status:'rejected',reason:expect.stringContaining('已有任务待回传')});
  db.prepare("UPDATE agent_docs_handoffs SET status='unknown' WHERE id=?").run(original.message_id);
  expect(await reply(incoming.message_id,'unconfirmed')).toMatchObject({status:'rejected',reason:expect.stringContaining('待回传')});
  db.prepare("UPDATE agent_docs_handoffs SET status='submitted' WHERE id=?").run(original.message_id);
  db.prepare(`INSERT INTO agent_docs_handoffs(id,target_tab_id,source_tab_id,source_label,request_id,status,content,intent)
    VALUES ('other-task',?,'dev-two','peer','other','submitted','other','task')`).run(child);
  expect(await reply(incoming.message_id,'ambiguous')).toMatchObject({status:'rejected',reason:expect.stringContaining('待回传')});
  expect(replace).not.toHaveBeenCalled();
  expect(submit).not.toHaveBeenCalled();
  expect(manager.getSession(child)?.native_session_id).toBe(native);
  db.prepare("UPDATE users SET role='member' WHERE id=?").run(owner);
  db.prepare("INSERT INTO rbac_roles(id,name) VALUES ('handoff-reader','Fixture Reader')").run();
  setRoleGrants('handoff-reader', {agent_api:'read'});
  setUserRoles(owner, ['handoff-reader']);
  const allowedRead = await read(child);
  expect(allowedRead.statusCode).toBe(200);
  expect(allowedRead.json()).not.toHaveProperty('has_unreturned_task');
});

it.each(['quota_exhausted','model_unsupported'] as const)('switches a collaboration target after %s using the same message identity', async reason=>{
  const target='dev-two',agent=getAgent('codex'),environment='account:backup',freshId='quota-fresh';
  const db=getDb();
  db.prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids) VALUES (?,'codex','Backup','account',1,?,?)")
    .run(environment,JSON.stringify({username:'backup'}),JSON.stringify([owner]));
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify({enabled:true,rules:[]}));
  vi.spyOn(agent.runtime,'read').mockResolvedValue({source:'fixture',session_id:native,state:'idle',
    observed_at:new Date().toISOString(),last_activity_at:null,reason:''});
  vi.spyOn(agent.quota,'handoffReason').mockImplementation((_context,error)=>error instanceof AgentAccountHandoffError?error.reason:undefined);
  vi.spyOn(agent.quota,'verifyHandoffAccount').mockResolvedValue(undefined);
  const alternate=vi.spyOn(agent.quota,'handoffAccounts').mockReturnValue([{id:environment,label:'Backup'}]);
  vi.spyOn(history,'readConversation').mockResolvedValue({available:true,generation:'fixture',has_more:false,reset:false,
    statistics:[],metadata:null,cache_drops:[],messages:[{id:'prior',role:'user',text:'核对旧版本',timestamp:null}]});
  const replace=vi.spyOn(manager,'newSessionConversation').mockImplementation(async(id,_model,_replacement,_native,account)=>{
    db.prepare('UPDATE sessions SET native_session_id=?,agent_environment_id=? WHERE id=?').run(freshId,account,id);
    return {ok:true};
  });
  const submit=vi.spyOn(agent.input,'submit').mockResolvedValue(true).mockImplementationOnce(async()=>{
    expect(alternate).not.toHaveBeenCalled();
    throw new AgentAccountHandoffError(reason);
  });
  const send=()=>app.inject({method:'POST',url:base+'/messages',headers:header('dev-one'),
    payload:{request_id:'quota-handoff',target_tab_ids:[target],text:'复核新版本'}});
  const result=(await send()).json();
  const receipt=result.result.results[0];
  expect(receipt).toMatchObject({status:'submitted',guard_action:'brief',message_id:expect.any(String)});
  expect((await send()).json()).toEqual(result);
  expect(replace).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledTimes(2);
  expect(submit.mock.calls[0][2]).toBe(receipt.message_id);
  const [context,text,clientId]=submit.mock.calls[1];
  expect(context.nativeId).toBe(freshId);
  expect(clientId).toBe(receipt.message_id);
  const headerEnd=text.indexOf('\n');
  expect(text.slice(0,headerEnd)).toContain('source_tab_id=dev-one');
  expect(parseBriefContext(text.slice(headerEnd+1))).toMatchObject({input:'复核新版本',context:{turns:[{input:'核对旧版本'}]}});
});

it.each(['claude', 'codex'].flatMap(agent => [
  [agent, 'task', true, 'remind', 'submitted'],
  [agent, 'note', false, 'remind', 'submitted'],
  [agent, 'task', true, 'brief', 'rejected'],
  [agent, 'note', false, 'brief', 'rejected'],
] as const))('handles busy %s %s handoff (browser queue=%s, rule=%s) as %s', async (agent, intent, after_current_turn, action, status) => {
  const source = agent === 'codex' ? 'dev-one' : 'dev-two';
  const target = agent === 'codex' ? 'dev-two' : 'dev-one';
  const adapter = getAgent(agent);
  getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY, JSON.stringify({
    enabled: true, rules: [{ action, conditions: { operator: 'and', conditions: [{ type: 'context_percent', value: 80 }] } }],
  }));
  vi.spyOn(adapter.telemetry, 'read').mockResolvedValue({
    usage: { total: {}, last: { total_tokens: 85, input_tokens: 80, cached_input_tokens: 72 }, window: 100 }, observed_at: null,
  });
  vi.spyOn(adapter.runtime, 'read').mockResolvedValue({
    source: 'fixture', session_id: native, state: 'running', observed_at: new Date().toISOString(),
    last_activity_at: null, reason: '',
  });
  const replace = vi.spyOn(manager, 'newSessionConversation');
  const submit = vi.spyOn(adapter.input, 'submit').mockResolvedValue(true);
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const clients = mcpClients(address);
  try {
    const client = await clients.connect(source);
    const call = async (args: Record<string, unknown>) =>
      (await client.callTool({ name: 'agents', arguments: args })).structuredContent;
    const request = { action: 'send', request_id: 'busy-handoff',
      target_tab_ids: [target], text: '复验后回传结果', intent };
    const result = await call(request);
    const { results: [receipt] } = result?.result as { results: Array<{ message_id: string }> };
    expect(receipt, JSON.stringify(receipt)).toMatchObject({ status, message_id: expect.any(String) });
    expect(await call({ action: 'operation', request_id: request.request_id }))
      .toMatchObject({ state: 'settled', result: { results: [receipt] } });
    expect(await call(request)).toEqual(result);
    expect(await call({ ...request, request_id: 'outside-owner', target_tab_ids: ['different-owner'] }))
      .toMatchObject({ result: { results: [{ status: 'rejected' }] } });
    expect(replace).not.toHaveBeenCalled();
    expect(manager.getSession(target)?.native_session_id).toBe(native);
    if (status === 'rejected') {
      expect(submit).not.toHaveBeenCalled();
    } else {
      expect(receipt).not.toHaveProperty('guard_action');
      expect(submit).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ nativeId: native }), expect.stringContaining('复验后回传结果'), receipt.message_id, [],
        { immediate: true },
      );
    }
  } finally { await clients.close(); }

  const browser = createSession(owner);
  const headers = { cookie: sessionCookieName() + '=' + browser };
  const path = '/api/sessions/' + target;
  submit.mockClear().mockResolvedValue(after_current_turn ? 'queued' : true);
  const payload = { input: '从网页发送', source: 'conversation', after_current_turn, client_id: 'fixture-direct-input' };
  const check = await app.inject({ method: 'POST', url: path + '/input-check', headers, payload: { input: payload.input } });
  expect(check.statusCode).toBe(200);
  expect(check.json()).toMatchObject({
    native_id: native, context_percent: 85, needs_confirmation: false,
    required_action: null, cache_miss_estimate: null,
  });
  const direct = await app.inject({ method: 'POST', url: path + '/input', headers,
    payload: { ...payload, expected_native_id: native } });
  if (after_current_turn && action === 'brief') {
    expect(direct.statusCode).toBe(409);
    expect(direct.json()).toMatchObject({ submission: 'rejected', send_guard: { native_id: native, required_action: 'brief' } });
    expect(submit).not.toHaveBeenCalled();
  } else {
    expect(direct.statusCode).toBe(202);
    expect(submit.mock.lastCall?.[4]).toEqual(after_current_turn ? {afterCurrentTurn:true} : undefined);
    expect(direct.json()).toMatchObject({ status: after_current_turn ? 'queued' : 'submitted' });
    expect(submit.mock.lastCall?.slice(0,3)).toEqual([expect.objectContaining({nativeId:native}), payload.input, payload.client_id]);
    const page = { cache_drops:[], statistics:[], metadata:null, available:true, has_more:false, reset:false, generation:'fixture' };
    const read = vi.spyOn(history, 'readConversation').mockResolvedValue({...page, messages:[]});
    expect((await app.inject({url:path + '/conversation',headers})).json()).toMatchObject({native_id:native,messages:[]});
    const received = {id:'native-receipt',role:'user' as const,text:payload.input,timestamp:null,client_id:payload.client_id,turn_id:'fixture-turn'};
    read.mockResolvedValue({...page,messages:[received]});
    expect((await app.inject({url:path + '/conversation',headers})).json()).toMatchObject({native_id:native,messages:[received]});
  }
});

it.each(['waiting_for_input', 'unknown', 'unreadable', 'still-matches'])('bounds protected handoff when the target is %s', async situation => {
  const target = 'dev-two', adapter = getAgent('codex'), freshId = 'guarded-fresh-id';
  getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY, JSON.stringify({
    enabled: true, rules: [{ action: 'remind', conditions: { operator: 'and', conditions: [{ type: 'context_percent', value: 50 }] } }],
  }));
  vi.spyOn(adapter.telemetry, 'read').mockResolvedValue({
    usage: { total: {}, last: {total_tokens: 80}, window: 100 }, observed_at: null,
  });
  vi.spyOn(adapter.runtime, 'read').mockResolvedValue({
    source: 'fixture', session_id: native, state: situation === 'waiting_for_input' || situation === 'unknown' ? situation : 'idle',
    observed_at: new Date().toISOString(), last_activity_at: null, reason: '',
  });
  const read = vi.spyOn(history, 'readConversation').mockResolvedValue({
    available: situation !== 'unreadable', generation: 'fixture', has_more: false, reset: false,
    statistics: [], metadata: null, cache_drops: [],
    messages: [{ id: 'earlier-input', role: 'user', text: '检查候选版本', timestamp: null }],
  });
  const replace = vi.spyOn(manager, 'newSessionConversation').mockImplementation(async id => {
    getDb().prepare('UPDATE sessions SET native_session_id=? WHERE id=?').run(freshId, id);
    return { ok: true };
  });
  const submit = vi.spyOn(adapter.input, 'submit').mockResolvedValue(true);
  const request = () => app.inject({ method: 'POST', url: base + '/messages', headers: header('dev-one'),
    payload: { request_id: 'bounded', target_tab_ids: [target], text: '继续检查' } });
  const response = await request();
  expect(response.json().result.results[0]).toMatchObject({ status: 'rejected', reason: expect.any(String) });
  expect((await request()).json()).toEqual(response.json());
  expect(submit).not.toHaveBeenCalled();
  expect(read).toHaveBeenCalledTimes(situation === 'unreadable' || situation === 'still-matches' ? 1 : 0);
  expect(replace).toHaveBeenCalledTimes(situation === 'still-matches' ? 1 : 0);
  expect(manager.getSession(target)?.native_session_id).toBe(situation === 'still-matches' ? freshId : native);
});

it('creates a named tab as its creator and sends the first handoff only after launch', async () => {
  vi.spyOn(manager, 'spawnSession').mockImplementation(async id => {
    getDb().prepare("UPDATE sessions SET status='running',native_session_id=? WHERE id=?").run(native, id);
  });
  vi.spyOn(getAgent('claude').input, 'submit').mockResolvedValue(true);
  const headers = header('dev-one');
  const request = { request_id: 'create-one', name: 'DBM-1234 排查', execution: { agent_id: 'claude' }, initial_message: '排查并回传' };
  const response = await app.inject({ method: 'POST', url: base + '/tabs', headers, payload: request });
  expect(response.json()).toMatchObject({ result: { tab_id: expect.any(String), launch_status: 'ready', initial_message_status: 'submitted', initial_message_id: expect.any(String) } });
  const id = response.json().result.tab_id;
  expect(manager.getSession(id)).toMatchObject({ created_by_user_id: owner, project_id: 'p', parent_session_id: 'dev-one' });
  expect((await app.inject({ url: base + '/tabs', headers })).json().tabs).toContainEqual(expect.objectContaining({ tab_id: id, name: 'DBM-1234 排查', parent_tab_id: 'dev-one' }));
  expect((await app.inject({ method: 'POST', url: base + '/tabs', headers, payload: request })).json()).toEqual(response.json());
  expect(manager.spawnSession).toHaveBeenCalledTimes(1);
});

it.each([['dev-one', 'claude'], ['dev-two', 'codex']].flatMap(([parent, agent]) =>
  ['ordinary', 'blocker', 'summary'].map(guard => [parent, agent, guard])))('wakes %s (%s) once for a completed batch with %s delivery', async (parent, parentAgent, guard) => {
  const adapter = getAgent(parentAgent);
  const submit = vi.spyOn(adapter.input, 'submit').mockResolvedValue(true);
  vi.spyOn(getAgent(parentAgent === 'claude' ? 'codex' : 'claude').input, 'submit').mockResolvedValue(true);
  const child = 'test';
  const post = async (tabId: string, path: string, payload: Record<string, unknown>) =>
    app.inject({ method: 'POST', url: base + path, headers: header(tabId), payload });
  const opened = await post(parent, '/batches', { request_id: 'open' });
  expect(opened.statusCode).toBe(200);
  const batchId = opened.json().result.batch_id;
  expect((await post(parent, '/batches', { request_id: 'open' })).json()).toEqual(opened.json());
  expect((await app.inject({ url: base + '/batches/' + batchId, headers: header(child) })).statusCode).toBe(404);
  expect((await post(child, '/batches/' + batchId + '/seal', { request_id: 'foreign-seal' })).statusCode).toBe(404);
  expect((await post(child, '/messages', {
    request_id: 'foreign-assign', target_tab_ids: [parent], batch_id: batchId, intent: 'task', text: 'foreign',
  })).statusCode).toBe(409);
  const assign = async (request_id: string) => (await post(parent, '/messages', {
    request_id, target_tab_ids: [child], batch_id: batchId, intent: 'task', text: request_id,
  })).json().result.results[0].message_id;
  const first = await assign('first');
  const second = await assign('second');
  submit.mockClear();
  const reply = (request_id: string, reply_to: string, intent: string) =>
    post(child, '/messages', { request_id, reply_to, intent, text: request_id });

  const progress = await reply('progress', first, 'progress');
  const result = await reply('result-first', first, 'result');
  const { message_id } = result.json().result.results[0];
  expect(progress.json().result.results[0].status).toBe('stored');
  expect(result.json().result.results[0].status).toBe('stored');
  expect((await app.inject({ url: base + '/inbox/' + message_id, headers: header(parent) })).json()).toMatchObject({
    message: { content: 'result-first', reply_to: first, source_tab_id: child, batch_id: batchId },
  });
  expect(submit).toHaveBeenCalledTimes(0);

  const freshId = '019ff002-8888-7888-8888-888888888888';
  const protectParent = () => {
    getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY, JSON.stringify({
      enabled: true, rules: [{ action: 'remind', conditions: { operator: 'and', conditions: [{ type: 'context_percent', value: 70 }] } }],
    }));
    vi.spyOn(adapter.telemetry, 'read').mockImplementation(async context => ({
      usage: { total: {}, last: { total_tokens: context.session.id === parent && context.nativeId === native ? 80 : 0 }, window: 100 }, observed_at: null,
    }));
    vi.spyOn(adapter.runtime, 'read').mockImplementation(async context => ({
      source: 'fixture', session_id: context.nativeId, state: 'idle', observed_at: new Date().toISOString(), last_activity_at: null, reason: '',
    }));
    vi.spyOn(history, 'readConversation').mockResolvedValue({
      available: true, generation: 'fixture', has_more: false, reset: false, statistics: [], metadata: null, cache_drops: [],
      messages: [{ id: 'earlier-input', role: 'user', text: '验收两个事项', timestamp: null }],
    });
    return vi.spyOn(manager, 'newSessionConversation').mockImplementation(async id => {
      expect(id).toBe(parent);
      getDb().prepare('UPDATE sessions SET native_session_id=? WHERE id=?').run(freshId, id);
      return { ok: true };
    });
  };
  const replacedForBlocker = guard === 'blocker' ? protectParent() : undefined;
  const blocker = await reply('blocker', second, 'blocker');
  expect(blocker.json().result.results[0]).toMatchObject({ status: 'stored', wake_status: 'submitted' });
  expect(submit).toHaveBeenCalledTimes(1);
  if (replacedForBlocker) {
    expect(submit.mock.calls[0][0].nativeId).toBe(freshId);
    expect(submit.mock.calls[0][1]).toContain('验收两个事项');
  }
  const secondResult = await reply('result-second', second, 'result');
  expect(submit).toHaveBeenCalledTimes(1);
  const replacedForSummary = guard === 'summary' ? protectParent() : undefined;
  const seal = { request_id: 'seal' };
  expect((await post(parent, '/batches/' + batchId + '/seal', seal)).statusCode).toBe(200);
  expect((await post(parent, '/batches/' + batchId + '/seal', seal)).statusCode).toBe(200);
  expect((await post(parent, '/messages', {
    request_id: 'too-late', target_tab_ids: [child], batch_id: batchId, intent: 'task', text: 'later',
  })).statusCode).toBe(409);
  const duplicate = await reply('result-repeat', second, 'result');
  expect(duplicate.json().result.results[0]).toMatchObject({ status: 'rejected', code: 'result_already_reported' });
  const repeated = await reply('result-first', first, 'result');
  expect(repeated.json()).toEqual(result.json());
  expect(submit).toHaveBeenCalledTimes(2);
  const wakeNative = guard === 'ordinary' ? native : freshId;
  expect(submit.mock.calls[1][0].nativeId).toBe(wakeNative);
  if (replacedForBlocker || replacedForSummary) expect(replacedForBlocker ?? replacedForSummary).toHaveBeenCalledTimes(1);
  const wake = submit.mock.calls[1][1];
  expect(wake).toContain(batchId);
  expect(wake).not.toContain('关闭');
  if (guard === 'summary') expect(parseBriefContext(wake)).toMatchObject({ context: { turns: [{input: '验收两个事项'}] } });
  expect(linkConversationInputs(parent, wakeNative, [{ id: 'batch-echo', role: 'user', text: wake, timestamp: null, client_id: batchId }]))
    .toMatchObject([{ text: wake, input_source: { kind: 'agent_handoff', label: '协作结果' } }]);
  expect((await app.inject({ url: base + '/batches/' + batchId, headers: header(parent) })).json()).toMatchObject({
    batch_id: batchId, wake_reason: 'complete', wake_status: 'submitted',
    tasks: [{ message_id: first, state: 'result' },
      { message_id: second, state: 'result', result_message_id: secondResult.json().result.results[0].message_id }],
  });
  if (guard === 'ordinary') {
    const correction = await reply('correction', second, 'blocker');
    expect(correction.json().result.results[0]).toMatchObject({ status: 'stored', wake_status: 'submitted' });
    expect(submit).toHaveBeenCalledTimes(3);
    expect(submit.mock.calls[2][1]).toContain('correction');
    const batch = await app.inject({ url: base + '/batches/' + batchId, headers: header(parent) });
    expect(batch.json().tasks[1].result_message_id).toBe(secondResult.json().result.results[0].message_id);
  }
});

it.each(['dev-one', 'dev-two'])('accepts a single concurrent final reply per task from %s', async child => {
  const submit = vi.spyOn(getAgent('claude').input, 'submit').mockResolvedValue(true);
  vi.spyOn(getAgent('codex').input, 'submit').mockResolvedValue(true);
  const post = async (id: string, payload: object) => (await app.inject({ method: 'POST', url: base + '/messages',
    headers: header(id), payload })).json().result.results[0];
  const task = await post('test', { request_id: 'assign', target_tab_ids: [child], intent: 'task', text: 'Verify' });
  submit.mockClear();
  const report = (text: string) => post(child, { request_id: text, reply_to: task.message_id, intent: 'result', text });
  const results = await Promise.all([report('passed'), report('failed')]);
  expect(results.map(item => item.status).sort()).toEqual(['rejected', 'submitted']);
  expect(submit).toHaveBeenCalledTimes(1);
  const inbox = await app.inject({ url: base + '/inbox', headers: header('test') });
  expect(inbox.json().messages).toHaveLength(1);
});

it.each(['unknown', 'rejected'])('handles a new result after a persisted %s delivery', async status => {
  const submit = vi.spyOn(getAgent('claude').input, 'submit').mockResolvedValue(true);
  const post = async (id: string, payload: object) => (await app.inject({ method: 'POST', url: base + '/messages',
    headers: header(id), payload })).json().result.results[0];
  const task = await post('test', { request_id: 'assign', target_tab_ids: ['dev-one'], intent: 'task', text: 'Verify' });
  getDb().prepare(`INSERT INTO agent_docs_handoffs
    (id, target_tab_id, source_tab_id, source_label, request_id, reply_to, status, content, intent)
    VALUES ('first', 'test', 'dev-one', 'Child', 'previous', ?, ?, 'First result', 'result')`).run(task.message_id, status);
  submit.mockClear();
  const reply = await post('dev-one', { request_id: 'new', reply_to: task.message_id, intent: 'result', text: 'Retry' });
  if (status === 'unknown') {
    expect(reply).toMatchObject({ status: 'rejected', code: 'result_already_reported' });
    expect(submit).not.toHaveBeenCalled();
  } else {
    expect(reply.status).toBe('submitted');
    expect(submit).toHaveBeenCalledTimes(1);
  }
});

it('wakes on the deadline after restart, keeps late results in the inbox, and leaves child agents open', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  vi.spyOn(getAgent('claude').input, 'submit').mockResolvedValue(true);
  const submit = vi.spyOn(getAgent('codex').input, 'submit').mockResolvedValue(true);
  vi.spyOn(manager, 'spawnSession').mockImplementation(async id => {
    getDb().prepare("UPDATE sessions SET status='running',native_session_id=? WHERE id=?").run(native, id);
  });
  const parent = 'dev-two';
  const post = async (tabId: string, path: string, payload: Record<string, unknown>) =>
    (await app.inject({ method: 'POST', url: base + path, headers: header(tabId), payload })).json();
  const { result: { batch_id: batchId } } = await post(parent, '/batches', { request_id: 'open', timeout_seconds: 10 });
  const { result: created } = await post(parent, '/tabs', { request_id: 'new', batch_id: batchId, name: 'A', initial_message: 'First' });
  expect(created).toMatchObject({ launch_status: 'ready', initial_message_status: 'submitted' });
  await post(parent, '/messages', {
    request_id: 'assign', target_tab_ids: ['test', 'different-owner'], batch_id: batchId, intent: 'task', text: 'Second',
  });
  await post(parent, '/batches/' + batchId + '/seal', { request_id: 'seal' });
  getDb().prepare("UPDATE agent_docs_operations SET state='pending' WHERE tab_id=? AND request_id='assign'").run(parent);
  submit.mockClear();
  await app.close();
  app = await testApp();
  await vi.advanceTimersByTimeAsync(10_000);
  vi.useRealTimers();
  const view = async () => (await app.inject({ url: base + '/batches/' + batchId, headers: header(parent) })).json();
  await expect.poll(async () => (await view()).wake_status).toBe('submitted');
  expect(await view()).toMatchObject({ wake_reason: 'deadline', wake_status: 'submitted', tasks: [
    { state: 'pending', tab_id: created.tab_id }, { state: 'pending', tab_id: 'test' }, { state: 'unavailable' },
  ] });
  expect(submit).toHaveBeenCalledTimes(1);
  expect(submit.mock.calls[0][1]).toContain('待回传 2 项，未能投递 1 项');
  getDb().exec("UPDATE agent_docs_handoffs SET created_at=datetime('now','-8 days') WHERE intent='task'; UPDATE agent_docs_batches SET deadline=deadline-8*86400000; UPDATE agent_docs_operations SET created_at=datetime('now','-8 days') WHERE batch_id IS NOT NULL");
  await post(created.tab_id, '/messages', {
    request_id: 'late-result', reply_to: created.initial_message_id, intent: 'result', text: '迟到的结果',
  });
  expect((await view()).tasks[0]).toMatchObject({ state: 'result', source_tab_id: created.tab_id });
  expect((await view()).dispatching).toBe(false);
  expect(getDb().prepare('SELECT content FROM agent_docs_handoffs WHERE id=?').get(created.initial_message_id)).toEqual({content:''});
  expect(submit).toHaveBeenCalledTimes(1);
  expect(manager.getSession(created.tab_id)).toMatchObject({ status: 'running', parent_session_id: parent });
});

it('keeps the results when the parent changes its native conversation before the batch completes', async () => {
  const submit = vi.spyOn(getAgent('claude').input, 'submit').mockResolvedValue(true);
  const post = async (tabId: string, path: string, payload: Record<string, unknown>) =>
    (await app.inject({ method: 'POST', url: base + path, headers: header(tabId), payload })).json();
  const { result: { batch_id: batchId } } = await post('dev-one', '/batches', { request_id: 'open' });
  const { result: { results: [{ message_id: taskId }] } } = await post('dev-one', '/messages', {
    request_id: 'assign', target_tab_ids: ['test'], batch_id: batchId, intent: 'task', text: 'First',
  });
  await post('dev-one', '/batches/' + batchId + '/seal', { request_id: 'seal' });
  getDb().prepare("UPDATE sessions SET native_session_id='changed-native' WHERE id='dev-one'").run();
  submit.mockClear();
  const result = await post('test', '/messages', { request_id: 'result', reply_to: taskId, intent: 'result', text: 'Result' });
  expect(result.result.results[0]).toMatchObject({ status: 'stored' });
  expect(submit).toHaveBeenCalledTimes(0);
  expect((await app.inject({ url: base + '/batches/' + batchId, headers: header('dev-one') })).json()).toMatchObject({
    wake_reason: 'complete', wake_status: 'rejected', tasks: [{ state: 'result' }],
  });
});

it('does not retry a batch wake with an uncertain native receipt', async () => {
  const submit = vi.spyOn(getAgent('claude').input, 'submit').mockResolvedValue(true);
  const post = async (tabId: string, path: string, payload: Record<string, unknown>) =>
    (await app.inject({ method: 'POST', url: base + path, headers: header(tabId), payload })).json();
  const { result: { batch_id: batchId } } = await post('dev-one', '/batches', { request_id: 'open' });
  const assign = (request_id: string) => post('dev-one', '/messages', {
    request_id, target_tab_ids: ['test'], batch_id: batchId, intent: 'task', text: request_id,
  });
  const [a, b] = await Promise.all([assign('A'), assign('B')]);
  await post('dev-one', '/batches/' + batchId + '/seal', { request_id: 'seal' });
  submit.mockClear();
  submit.mockRejectedValue(new Error('mock transport closed'));
  const report = (request_id: string, assignment: typeof a) => post('test', '/messages', {
    request_id, reply_to: assignment.result.results[0].message_id, intent: 'result', text: request_id,
  });
  await Promise.all([report('reply-a', a), report('reply-b', b)]);
  expect(submit).toHaveBeenCalledTimes(1);
  await app.close();
  app = await testApp();
  await report('reply-b', b);
  expect(submit).toHaveBeenCalledTimes(1);
  expect((await app.inject({ url: base + '/batches/' + batchId, headers: header('dev-one') })).json()).toMatchObject({
    wake_reason: 'complete', wake_status: 'unknown', tasks: [{ state: 'result' }, { state: 'result' }],
  });
});

it.each([
  { agent: 'codex', source: 'dev-two', environment: 'account:parent', otherEnvironment: 'account:other' },
  { agent: 'claude', source: 'dev-one', environment: 'claude-provider:parent', otherEnvironment: 'claude-provider:other' },
])('inherits by default and accepts authorized alternatives to the source $agent Provider', async ({ agent, source, environment, otherEnvironment }) => {
  for (const id of ['parent', 'other']) {
    if (agent === 'claude') {
      createClaudeProvider({
        id, name: id, apiKey: 'test-key',
        fields: { baseUrl: 'https://example.invalid', models: [id + '-model'] },
      });
    } else {
      getDb().prepare(`INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config,allowed_user_ids)
        VALUES(?,'codex',?,'account',1,?,'[]')`)
        .run('account:' + id, id, JSON.stringify({ username: id, port: 22, identityFile: '', codexCommand: 'codex', codexHome: '' }));
    }
  }
  getDb().prepare('UPDATE sessions SET agent_environment_id=? WHERE id=?').run(environment, source);
  const readModels = vi.spyOn(codexControls, 'readEngineModelsForEnvironment').mockResolvedValue([]);
  const spawn = vi.spyOn(manager, 'spawnSession').mockImplementation(async id => {
    getDb().prepare("UPDATE sessions SET status='running',native_session_id=? WHERE id=?").run(native, id);
  });
  const headers = header(source);
  const post = async (requestId: string, execution?: object, sourceHeaders = headers) => (
    await app.inject({
      method: 'POST', url: base + '/tabs', headers: sourceHeaders,
      payload: { request_id: requestId, name: requestId, ...(execution && { execution }) },
    })
  ).json();

  const options = (await app.inject({ url: base + '/execution-options', headers })).json();
  expect(options).toMatchObject({
    source_execution: { agent_id: agent, environment_id: environment },
    environments: [{ agent_id: agent, environment_id: environment }],
  });
  expect(readModels.mock.calls.map(([id]) => id)).toEqual(agent === 'codex' ? [environment] : []);

  const child = await post('inherit-provider');
  expect(child).toMatchObject({ result: { launch_status: 'ready', applied_execution: { agent_id: agent, environment_id: environment } } });
  expect(manager.getSession(child.result.tab_id)).toMatchObject({ parent_session_id: source, agent_environment_id: environment });
  expect(await post('inherit-provider')).toEqual(child);

  const grandchild = await post('same-provider', { agent_id: agent, environment_id: environment }, header(child.result.tab_id));
  expect(grandchild).toMatchObject({ result: { launch_status: 'ready', applied_execution: { agent_id: agent, environment_id: environment } } });
  expect(manager.getSession(grandchild.result.tab_id)).toMatchObject({ parent_session_id: child.result.tab_id, agent_environment_id: environment });
  expect(await post('inaccessible-provider', {agent_id:agent,environment_id:'missing-provider'}))
    .toMatchObject({result:{launch_status:'rejected'}});
  expect(await post('other-provider', { agent_id: agent, environment_id: otherEnvironment }))
    .toMatchObject({ result: { launch_status: 'ready', applied_execution:{agent_id:agent,environment_id:otherEnvironment} } });
  const alternate = agent === 'codex' ? 'claude' : 'codex';
  const cross = (project_id:string) => app.inject({method:'POST',url:base+'/tabs',headers,
    payload:{request_id:'cross-'+project_id,project_id,name:'Inspect',execution:{agent_id:alternate,
      ...(alternate==='codex'?{environment_id:'native'}:{})}}});
  expect((await cross('missing')).json()).toMatchObject({result:{launch_status:'rejected'}});
  const created=(await cross('q')).json().result;
  expect(created,JSON.stringify(created)).toMatchObject({project_id:'q',launch_status:'ready',parent_tab_id:null,applied_execution:{agent_id:alternate}});
  expect(manager.getSession(created.tab_id)).toMatchObject({project_id:'q',parent_session_id:null});
  expect(spawn).toHaveBeenCalledTimes(4);

});

it('closes only accessible tabs in the same project and reuses the receipt without restarting cleanup', async () => {
  const headers = header('dev-one');
  const search = await app.inject({
    url: base + '/apis', headers, query: { q: '关闭前停用定时任务', method: 'POST' },
  });
  expect(search.json().endpoints).toContainEqual(expect.objectContaining({ endpoint_id: `POST ${base}/tabs/:id/delete` }));
  const post = (id: string, requestId: string, deleteHistory = false) => app.inject({
    method: 'POST', url: base + '/tabs/' + id + '/delete', headers,
    payload: { request_id: requestId, delete_history: deleteHistory },
  });
  expect((await app.inject({ url: base + '/capabilities', headers })).json().operations).toContain('delete-tab');
  for (const id of ['different-owner', 'different-project', 'dev-one']) {
    expect((await post(id, id)).json()).toMatchObject({ result: { status: 'rejected' } });
    expect(manager.getSession(id)?.status).toBe('running');
  }
  getDb().prepare("UPDATE sessions SET parent_session_id='test' WHERE id='dev-two'").run();
  const kill = vi.spyOn(manager, 'killSession').mockImplementation(async id => {
    getDb().prepare("UPDATE sessions SET status='cancelled' WHERE id=?").run(id);
    return true;
  });
  getDb().prepare(`INSERT INTO scheduled_tasks(id,user_id,project_id,name,prompt,schedule_kind,schedule_value,
    target_type,target_session_id) VALUES('close-blocker',?,'p','Fixture','Fixture','daily','09:00','existing','test')`).run(owner);
  const blocked = await post('test', 'close-blocked');
  expect(blocked.json()).toMatchObject({ state: 'settled', result: { status: 'rejected', code: 'scheduled_tasks_enabled' } });
  expect((await post('test', 'purge-blocked', true)).json()).toMatchObject({ result: { status: 'rejected', code: 'scheduled_tasks_enabled' } });
  expect(kill).not.toHaveBeenCalled();
  const paused = await app.inject({
    method: 'POST', url: base + '/scheduled-tasks', headers,
    payload: { action: 'update', task_id: 'close-blocker', request_id: 'pause-before-close', task: { enabled: false } },
  });
  expect(paused.json()).toMatchObject({ result: { status: 'saved', task: { enabled: false } } });
  expect((await post('test', 'close-blocked')).json()).toEqual(blocked.json());
  const response = await post('test', 'close-test');
  expect(response.json()).toMatchObject({ state: 'settled', result: { tab_id: 'test', status: 'closed', history_status: 'retained' } });
  expect((await post('test', 'close-test')).json()).toEqual(response.json());
  expect(kill).toHaveBeenCalledTimes(1);
  expect((await post('dev-two', 'close-test')).statusCode).toBe(409);
  expect(manager.getSession('dev-two')).toMatchObject({ status: 'running', parent_session_id: 'test' });
  const stored = getDb().prepare("SELECT value FROM user_ui_state WHERE user_id=? AND key='project:p'").get(owner) as {value: string};
  expect(JSON.parse(stored.value).hiddenSessionIds).toContain('test');
  expect(manager.getSession('test')).toMatchObject({ status: 'cancelled', native_session_id: native });
  expect((await app.inject({ url: base + '/tabs', headers })).json().tabs).not.toContainEqual(expect.objectContaining({ tab_id: 'test' }));
  expect((await app.inject({ url: base + '/tabs?include_ended=true', headers })).json().tabs)
    .toContainEqual(expect.objectContaining({ tab_id: 'test', can_receive: false, can_delete: true }));
});

it('uses background deletion for explicit history removal and exposes its outcome by request ID', async () => {
  const headers = header('dev-one');
  vi.spyOn(manager, 'killSession').mockImplementation(async id => {
    getDb().prepare("UPDATE sessions SET status='cancelled' WHERE id=?").run(id);
    return true;
  });
  const purge = vi.spyOn(manager, 'purgeSessionRecord').mockResolvedValue({ ok: false, error: 'isolated failure' });
  const create = await app.inject({
    method: 'POST', url: base + '/tabs/test/delete', headers,
    payload: { request_id: 'purge-test', delete_history: true },
  });
  expect(create.json()).toMatchObject({ result: { tab_id: 'test', status: 'closed', history_status: 'pending' } });
  await vi.waitFor(() => expect(purge).toHaveBeenCalledWith('test', { background: true }));
  const operation = () => app.inject({ url: base + '/operations/purge-test', headers });
  expect((await operation()).json()).toMatchObject({ result: { history_status: 'failed' } });
});

it('recovers persisted creation receipts only within the original user and project', async () => {
  const addReceipt = getDb().prepare("INSERT INTO agent_docs_operations(tab_id,request_id,fingerprint,state,result) VALUES(?,?,?,'settled',?)");
  for (const [parent, child] of [['dev-one', 'test'], ['dev-one', 'different-project'], ['dev-one', 'different-owner']]) {
    addReceipt.run(parent, child, child, JSON.stringify({ tab_id: child, launch_status: 'ready' }));
  }
  await app.close();
  app = await testApp();
  expect(manager.getSession('test')?.parent_session_id).toBe('dev-one');
  expect(manager.getSession('different-project')?.parent_session_id).toBeNull();
  expect(manager.getSession('different-owner')?.parent_session_id).toBeNull();
});

it('recovers the primary before a merge and purges its retained body with the memory', async () => {
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const client = await clients.connect('dev-two');
    const scope = 'private-project';
    const call = (action: string, fields: object) => client.callTool({ name: 'memory', arguments: { action, scope, ...fields } });
    const primary = { item_id: 'initial', title: 'Initial conditions', description: 'Release rules', keywords: ['initial'],
      content: 'Keep the special initial condition.', reason: 'Fixture', request_id: 'save-primary' };
    await call('add', primary);
    await call('add', { ...primary, request_id: 'save-other', item_id: 'other', content: 'Keep the other condition.' });
    const merge = { ...primary, title: 'Merged', request_id: 'merge', base_revision: 1, content: 'Keep both.',
      merge_sources: [{ item_id: 'other', revision: 1 }] };
    expect((await call('merge', merge)).structuredContent).toMatchObject({ item: { revision: 2 } });
    const read = { item_id: primary.item_id, history: true };
    expect((await call('read', read)).structuredContent).toMatchObject({ history: [{ revision: 2 }, { revision: 1 }] });
    expect((await call('read', { ...read, revision: 1 })).structuredContent).toMatchObject({ content: primary.content + '\n' });
    const restore = { item_id: primary.item_id, request_id: 'restore', base_revision: 2, revision: 1, reason: 'Recover exception' };
    const grant = { item_id: primary.item_id, recipient_id: other };
    expect((await call('grant', grant)).isError).toBeFalsy();
    const browser = (user: string, query: Record<string, string>) => app.inject({
      url: '/api/knowledge/items/memory/' + primary.item_id, query: { scope, project_id: 'p', ...query },
      headers: { cookie: `${sessionCookieName()}=${createSession(user)}` },
    });
    const old = await browser(owner, { revision: '1' });
    expect(old.json()).toMatchObject({ content: primary.content + '\n', item: { revision: 1 } });
    expect(old.json()).not.toHaveProperty('body_path');
    expect((await browser(other, { owner_id: owner, revision: '1' })).statusCode).toBe(403);
    const granted = await browser(other, { owner_id: owner });
    expect(granted.json().content).toBe(merge.content + '\n');
    expect(granted.json()).not.toHaveProperty('history');
    const recipient = await clients.connect('different-owner');
    const denied = await recipient.callTool({ name: 'memory', arguments: { action: 'read', scope, owner_id: owner, ...read, revision: 1 } });
    expect(denied.structuredContent).toMatchObject({ status_code: 403 });
    expect((await call('restore', restore)).structuredContent).toMatchObject({ status_code: 409 });
    expect((await call('revoke', grant)).isError).toBeFalsy();
    const restored = await call('restore', restore);
    expect(restored.structuredContent).toMatchObject({ item: { revision: 3, title: primary.title, keywords: primary.keywords } });
    expect(await call('restore', restore)).toEqual(restored);
    expect((await call('read', read)).structuredContent).toMatchObject({ content: primary.content + '\n' });
    expect((await call('restore', { ...restore, request_id: 'stale' })).structuredContent).toMatchObject({ status_code: 409 });
    expect((await call('restore', { ...restore, item_id: 'other', request_id: 'restore-other', revision: 2 })).isError).toBeFalsy();
    expect((await call('read', { item_id: 'other' })).structuredContent).toMatchObject({ content: 'Keep the other condition.\n' });
    expect((await call('merge', { ...merge, base_revision: 3, request_id: 'merge-again',
      merge_sources: [{ item_id: 'other', revision: 3 }] })).isError).toBeFalsy();
    expect((await call('read', read)).structuredContent).toMatchObject({ history: [{ revision: 4 }, { revision: 3 }] });
    expect((await call('read', { ...read, revision: 1 })).structuredContent).toMatchObject({ status_code: 404 });
    expect((await call('read', { ...read, revision: 3 })).structuredContent).toMatchObject({ content: primary.content + '\n' });
    expect((await call('purge', { item_id: primary.item_id, request_id: 'purge', base_revision: 4, reason: 'Test purge' })).structuredContent)
      .toMatchObject({ deleted: true });
    const index = join(dirname(config.dbPath), 'knowledge', 'projects', 'p', owner, 'index.json');
    expect(await readFile(index, 'utf8')).not.toContain(primary.content);
    expect((await call('read', { ...read, revision: 3 })).structuredContent).toMatchObject({ status_code: 404 });
  } finally { await clients.close(); }
});

it('signals memory maintenance at the threshold and completes a same-topic merge through MCP', async () => {
  const headers = header('dev-two');
  const url = base + '/knowledge/project/revisions';
  const write = (id: string, extra: Record<string, unknown> = {}) => app.inject({ method: 'POST', url, headers, payload: {
    operation: 'write', kind: 'memory', item_id: id, base_revision: 0, request_id: 'add-' + id,
    title: 'Fixture ' + id, description: 'Run the documented verification.',
    content: 'Read the project documentation before running the documented verification.',
    reason: 'Verified with isolated fixtures.', ...extra,
  } });
  for (let n = 0; n < 39; n++) {
    const response = await write('r-' + n);
    expect(response.statusCode).toBe(200);
    expect(response.json()).not.toHaveProperty('memory_maintenance');
  }
  const threshold = await write('r-39');
  expect(threshold.json().memory_maintenance).toEqual({ scope: 'project', active_count: 40, threshold: 40 });
  expect((await write('r-39')).json()).toEqual(threshold.json());

  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const client = await clients.connect('dev-two');
    const call = (action: string, fields: object) => client.callTool({ name: 'memory', arguments: { action, scope: 'project', ...fields } });
    const result = await call('search', { query: 'r-39' });
    expect(result.structuredContent).toMatchObject({ items: [expect.objectContaining({ id: 'r-39', revision: 1 })] });
    const merge = { item_id: 'r-0', base_revision: 1, request_id: 'merge-related',
      title: 'Project verification prerequisites', description: 'Before running verification.',
      content: 'Read the project documentation before verification.', reason: 'Both entries describe the same prerequisite.',
      merge_sources: [{ item_id: 'r-39', revision: 1 }] };
    const stale = await call('merge', { ...merge, merge_sources: [{ item_id: 'r-39', revision: 2 }] });
    expect(stale).toMatchObject({ isError: true, structuredContent: { status_code: 409 } });
    const tooLong = await call('merge', { ...merge, content: merge.content.repeat(4) });
    expect(tooLong).toMatchObject({ isError: true, structuredContent: { status_code: 400 } });
    expect((await call('read', { item_id: 'r-0' })).structuredContent).toMatchObject({ item: { revision: 1 } });
    const merged = await call('merge', merge);
    expect(merged.structuredContent).toMatchObject({ item: {
      id: 'r-0', revision: 2, title: merge.title, merged_sources: [{ item_id: 'r-39', revision: 1 }],
    } });
    expect(merged.structuredContent).not.toHaveProperty('memory_maintenance');
    expect(await call('merge', merge)).toEqual(merged);
    expect((await call('read', { item_id: 'r-0' })).structuredContent).toMatchObject({ content: merge.content + '\n' });
    expect(await call('read', { item_id: 'r-39' })).toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    expect((await call('read', { item_id: 'r-39', history: true })).structuredContent).toMatchObject({ item: { archived: true, revision: 2 } });
    expect((await call('restore', { item_id: 'r-39', base_revision: 2, revision: 2, request_id: 'restore-related', reason: 'Verify recovery' }))
      .structuredContent).toMatchObject({ item: { id: 'r-39', archived: false }, memory_maintenance: { active_count: 40, threshold: 40 } });

    const skill = (action: string, fields: object) => client.callTool({ name: 'skill', arguments: { action, scope: 'project', ...fields } });
    const created = await skill('create', { item_id: 'verified-workflow', request_id: 'publish-verified-workflow',
      title: 'Verify the project workflow', description: 'Check prerequisites and verify the project.',
      content: 'Read the project documentation before verification. Run the documented checks and confirm their exit status.',
      reason: 'The recurring verification has a reproducible completion check. Incorporates memory r-0 revision 2.',
    });
    expect(created.structuredContent).toMatchObject({ item: { id: 'verified-workflow', kind: 'skill', revision: 1 } });
    expect((await skill('read', { item_id: 'verified-workflow' })).structuredContent)
      .toMatchObject({ content: expect.stringContaining(merge.content) });
    expect((await call('delete', { item_id: 'r-0', request_id: 'retire-covered-rule', base_revision: 2, reason: 'Covered by verified-workflow.' }))
      .structuredContent).toMatchObject({ item: { id: 'r-0', archived: true } });
    expect((await skill('read', { item_id: 'verified-workflow' })).structuredContent)
      .toMatchObject({ item: { archived: false } });
    expect((await call('read', { item_id: 'r-39' })).structuredContent).toMatchObject({ item: { archived: false } });

    const catalog = await app.inject({ url: base + '/apis', headers, query: { q: '自动合并记忆',method:'POST' } });
    expect(catalog.json().endpoints).toEqual(expect.arrayContaining([expect.objectContaining({ endpoint_id: 'POST ' + base + '/knowledge/:scope/revisions' })]));
  } finally { await clients.close(); }
});

it('defers a verified no-merge review once and keeps the higher threshold isolated to its scope', async () => {
  const headers = header('dev-one');
  const write = (n: number, scope = 'private-project', auth = headers) => app.inject({
    method: 'POST', url: base + '/knowledge/' + scope + '/revisions', headers: auth,
    payload: { kind: 'memory', operation: 'write', request_id: 'rule-' + n, item_id: 'rule-' + n, base_revision: 0,
      title: 'Independent rule ' + n, description: 'Distinct verified fixture ' + n,
      content: 'Apply this distinct verified rule to scenario ' + n, reason: 'Verified with isolated data' },
  });
  for (let n = 0; n < 40; n++) expect((await write(n)).statusCode).toBe(200);
  const request = { operation: 'defer', request_id: 'after-review', threshold: 40,
    reason: 'Reviewed the related titles and compared the applicable rules. Each has a distinct use.' };
  const url = base + '/knowledge/private-project/revisions';
  const invoke = (payload: object, auth = headers) => app.inject({ method: 'POST', url, headers: auth, payload });
  expect((await invoke(request, header('different-owner'))).statusCode).toBe(409);
  expect((await invoke({ ...request, threshold: 41 })).statusCode).toBe(409);
  const pair = await Promise.all([invoke(request), invoke({ ...request, request_id: 'parallel-review' })]);
  expect(pair.map(response => response.statusCode).sort()).toEqual([200, 409]);
  const accepted = pair[0].statusCode === 200 ? request : { ...request, request_id: 'parallel-review' };
  const expected = { threshold_change: { active_count: 40, previous_threshold: 40, threshold: 50 } };
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  const script = fileURLToPath(new URL('../src/data/agent-skills/agent-docs/scripts/platform_api.py', import.meta.url));
  const output = await new Promise<string>((resolve, reject) => {
    const child = execFile('python3', [script, 'write-knowledge', '--scope', 'private-project'], {
      env: { ...process.env, AGENT_MANAGER_COLLABORATION_URL: address + base,
        AGENT_MANAGER_COLLABORATION_SESSION: headers.authorization.slice('Bearer '.length) },
      timeout: 5000,
    }, (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin!.end(JSON.stringify(accepted));
  });
  expect(JSON.parse(output)).toEqual(expected);
  expect((await write(40)).json()).not.toHaveProperty('memory_maintenance');
  expect((await invoke({ ...request, request_id: 'premature', threshold: 50 })).statusCode).toBe(409);
  for (let n = 41; n < 49; n++) expect((await write(n)).json()).not.toHaveProperty('memory_maintenance');
  expect((await write(49)).json().memory_maintenance)
    .toEqual({ scope: 'private-project', active_count: 50, threshold: 50 });
  // The threshold is independent for another project and another user.
  for (const auth of [header('different-owner'), header('different-project')]) {
    for (let n = 0; n < 39; n++) expect((await write(n, 'private-project', auth)).statusCode).toBe(200);
    expect((await write(39, 'private-project', auth)).json().memory_maintenance)
      .toEqual({ scope: 'private-project', active_count: 40, threshold: 40 });
  }
}, 15_000);

it('keeps differently granted personal memory separate and preserves equal grants after a merge', async () => {
  const headers = header('dev-one');
  const root = base + '/knowledge';
  const scope = 'private-platform';
  const change = (payload: object, auth = headers) => app.inject({ method: 'POST', url: root + '/' + scope + '/revisions', headers: auth, payload });
  const write = (id: string, auth = headers) => change({ operation: 'write', kind: 'memory', item_id: id, base_revision: 0,
    request_id: 'write-' + id, title: 'Check ' + id, description: 'Evidence for one procedure',
    content: 'Run and verify the same documented processing before delivery.', reason: 'Fixture' }, auth);
  const read = (id: string, auth = headers, query = {}) => app.inject({ url: root + '/' + scope + '/memory/' + id, headers: auth, query });
  const grant = (id: string) => app.inject({ method: 'PUT', url: root + '/access', headers,
    query: { scope, kind: 'memory', item_id: id }, payload: { user_id: other, allowed: true } });
  for (const id of ['retain', 'related']) expect((await write(id)).statusCode).toBe(200);
  const receiver = header('different-owner');
  expect((await write('foreign-source', receiver)).statusCode).toBe(200);
  expect((await grant('retain')).statusCode).toBe(200);
  const merge = { operation: 'merge', kind: 'memory', item_id: 'retain', base_revision: 1, request_id: 'merge-private',
    title: 'Verified procedure', description: 'For the same procedure', content: 'Verify the documented procedure.',
    reason: 'Both entries cover the same verification.', merge_sources: [{ item_id: 'related', revision: 1 }] };
  expect((await change(merge)).statusCode).toBe(409);
  expect((await change({ ...merge, merge_sources: [{ item_id: 'foreign-source', revision: 1 }] })).statusCode).toBe(409);
  expect((await read('related')).json()).toMatchObject({ item: { revision: 1, archived: false } });
  expect((await read('related', receiver, { owner_id: owner })).statusCode).toBe(404);
  expect((await grant('related')).statusCode).toBe(200);
  expect((await change(merge)).statusCode).toBe(200);
  await expect(changeManagedPersonalKnowledgeGrant({ scope, userId: owner }, 'memory', 'retain', other, true, 1))
    .rejects.toMatchObject({ statusCode: 409 });
  expect((await read('retain', receiver, { owner_id: owner })).json()).toMatchObject({ content: merge.content + '\n' });
  expect((await read('related', receiver, { owner_id: owner })).statusCode).toBe(404);
  expect((await read('foreign-source', receiver)).statusCode).toBe(200);
});

it('permanently deletes an explicitly selected memory, while archiving remains recoverable', async () => {
  const scope = 'private-project', id = 'removal-fixture';
  const headers = header('dev-one');
  const catalog = await app.inject({ url: base + '/apis', headers, query: { q: '永久删除记忆',method:'POST' } });
  expect(catalog.json().endpoints).toContainEqual(expect.objectContaining({ endpoint_id: `POST ${base}/knowledge/:scope/revisions` }));
  const url = base + '/knowledge/' + scope + '/revisions';
  const change = (payload: object) => app.inject({ method: 'POST', url, headers, payload });
  const write = { kind: 'memory', item_id: id, operation: 'write', base_revision: 0, request_id: 'create-purge-fixture',
    title: 'Memory removal fixture', description: 'An isolated memory', keywords: ['delete'], reason: 'Fixture',
    content: 'Sensitive isolated fixture' };
  expect((await change(write)).statusCode).toBe(200);
  const read = (auth = headers, query = {}) => app.inject({ url: base + '/knowledge/' + scope + '/memory/' + id, headers: auth, query });
  expect((await read()).json().item.agent_read_count).toBe(1);
  expect((await app.inject({ method: 'PUT', url: base + '/knowledge/access', headers,
    query: { scope, kind: 'memory', item_id: id }, payload: { user_id: other, allowed: true } })).statusCode).toBe(200);
  const recipient = header('different-owner');
  expect((await read(recipient, { owner_id: owner })).statusCode).toBe(200);

  const archive = { kind: 'memory', item_id: id, operation: 'archive', request_id: 'archive-before-purge', base_revision: 1, reason: 'Check recoverable archive' };
  expect((await change(archive)).json().item).toMatchObject({ revision: 2, archived: true });
  const path = join(dirname(config.dbPath), 'knowledge', 'projects', 'p', owner);
  const file = join(path, 'memory', id + '.md');
  expect(await readFile(file, 'utf8')).toContain(write.content);
  expect((await read(headers, { history: '1' })).json().item).toMatchObject({ revision: 2, archived: true });

  const oldReference = 'a'.repeat(32), retainedReference = 'b'.repeat(32);
  const legacy = join(path, '.legacy');
  for (const ref of [oldReference, retainedReference]) {
    const folder = join(legacy, 'memory', ref);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'MEMORY.md'), 'legacy body ' + ref);
  }
  const oldIndex = join(legacy, 'index.json');
  await writeFile(oldIndex, JSON.stringify({ items: [
    { kind: 'memory', id, versions: [{ reference: oldReference, title: write.title }] },
    { kind: 'memory', id: 'retained', versions: [{ reference: retainedReference, title: 'Keep this' }] },
  ] }));

  const request = { action: 'purge', scope, item_id: id, base_revision: 2, request_id: 'explicit-purge-fixture', reason: 'Explicit user request to permanently delete this memory' };
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const [client, viewer] = await Promise.all([clients.connect('dev-one'), clients.connect('different-owner')]);
    const invoke = (args: object, target = client) => target.callTool({ name: 'memory', arguments: args });
    expect(await invoke(request, viewer)).toMatchObject({ isError: true, structuredContent: { status_code: 404 } });
    expect(await invoke({ ...request, base_revision: 1 })).toMatchObject({ isError: true, structuredContent: { status_code: 409 } });
    expect(await readFile(file, 'utf8')).toContain(write.content);

    const deleted = await invoke(request);
    expect(deleted.structuredContent).toEqual({ id, deleted: true });
    expect(await invoke(request)).toEqual(deleted);
    expect(await invoke({ ...request, reason: 'changed args' })).toMatchObject({ isError: true, structuredContent: { status_code: 409 } });
    expect((await read(headers, { history: '1' })).statusCode).toBe(404);
    expect((await read(recipient, { owner_id: owner })).statusCode).toBe(404);
    expect((await change({ ...archive, operation: 'restore', revision: 2, base_revision: 2, request_id: 'restore-purged' })).statusCode).toBe(409);
    expect((await change({ ...write, request_id: 'reuse-id' })).statusCode).toBe(409);
    await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(legacy, 'memory', oldReference, 'MEMORY.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(legacy, 'memory', retainedReference, 'MEMORY.md'), 'utf8')).toContain(retainedReference);
    expect(await readFile(oldIndex, 'utf8')).not.toContain(write.title);
    expect(await readFile(join(path, 'index.json'), 'utf8')).not.toContain(write.title);
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM personal_knowledge_access WHERE item_id=?').get(id)).toEqual({ count: 0 });
    expect(getDb().prepare('SELECT COUNT(*) AS count FROM knowledge_read_counts WHERE item_id=?').get(id)).toEqual({ count: 0 });
  } finally { await clients.close(); }
});

it('requires project delete access and rejects permanent removal of Skills', async () => {
  const actor = createUser({ username: 'project-editor', password: 'isolated-password' }).id;
  setProjectToolAccess({ projectId: 'p', userId: actor, canSession: true, canTerminal: false,
    sessionClients: ['claude'], accessLevel: 'write', grantedBy: owner });
  tab('project-editor', actor);
  const editor = { cookie: `${sessionCookieName()}=${createSession(actor)}` };
  const admin = { cookie: `${sessionCookieName()}=${createSession(owner)}` };
  const scope = 'scope=project&project_id=p';
  const url = '/api/knowledge/revisions?' + scope;
  const call = (payload: object, headers = editor, endpoint = url) => app.inject({ method: 'POST', url: endpoint, headers, payload });
  const change = { operation: 'write', item_id: 'permission-fixture', kind: 'memory', title: 'Purge access fixture',
    description: 'Fixture', content: 'Test ownership', reason: 'Test fixture', base_revision: 0, request_id: 'editor-purge-create' };
  expect((await call(change)).statusCode).toBe(200);
  expect((await app.inject({ url: '/api/knowledge?' + scope, headers: editor })).json()).toMatchObject({ can_write: true, can_purge_memory: false });
  expect((await app.inject({ url: '/api/knowledge?' + scope, headers: admin })).json()).toMatchObject({ can_purge_memory: true });
  const purge = { operation: 'purge', kind: 'memory', item_id: change.item_id, base_revision: 1, reason: 'User requested permanent removal', request_id: 'purge-access' };
  expect((await call(purge)).statusCode).toBe(403);
  expect((await call(purge, header('project-editor'), base + '/knowledge/project/revisions')).statusCode).toBe(403);
  expect((await call({ ...purge, kind: 'skill' }, admin)).statusCode).toBe(400);
  expect((await call(purge, admin)).json()).toEqual({ id: change.item_id, deleted: true });
});

it.each([['dev-one','platformToolInstructions'],['dev-two','platformSkillInstructions']] as const)(
  'discovers and corrects private preference summaries on %s without crossing session access', async (id, field) => {
    const headers = header(id);
    const search = await app.inject({url:base+'/apis',query:{q:'纠正长期偏好',method:'POST'},headers});
    expect(search.json().endpoints[0].endpoint_id).toBe('POST '+base+'/knowledge/:scope/revisions');
    const clients = mcpClients(await app.listen({host:'127.0.0.1',port:0}));
    try {
      const client = await clients.connect(id);
      const scope = 'private-project';
      const data = {action:'add',scope,preference_signal:'explicit',title:'报告使用简短列表',content:'private fixture body',
        item_id:'reports',description:'写报告时',request_id:'save-pref',reason:'用户明确选择'};
      const run = (fields:object) => client.callTool({name:'memory',arguments:fields});
      const launch = async (tabId:string) => JSON.stringify(await sessionPlatformTools(manager.getSession(tabId)!));
      expect((await run({...data,scope:'project'})).structuredContent).toMatchObject({status_code:400});
      const inferred = {...data,item_id:'style',title:'默认用简体',description:'文档用字',request_id:'infer-style',preference_signal:'support'};
      expect((await run(inferred)).structuredContent).toMatchObject({item:{preference:{status:'candidate'}}});
      const evidence = {action:'observe',item_id:'style',scope,request_id:'style-next',base_revision:1,
        preference_signal:'support',reason:'独立的新依据'};
      const promoted = await run(evidence);
      expect(promoted.structuredContent).toMatchObject({item:{revision:2,preference:{status:'stable',support:2}}});
      expect(await run(evidence)).toEqual(promoted);
      expect(await launch(id)).toContain(inferred.title);
      expect((await run({...evidence,base_revision:2,request_id:'style-conflict',preference_signal:'conflict',
        reason:'与推断冲突'})).structuredContent).toMatchObject({item:{revision:3,preference:{status:'disputed'}}});
      expect(await launch(id)).not.toContain(inferred.title);
      expect((await run({action:'read',scope,item_id:'style'})).structuredContent).toMatchObject({content:inferred.content+'\n'});
      const saved = await run(data);
      expect(saved.structuredContent).toMatchObject({item:{preference:{status:'explicit'}}});
      expect(await run(data)).toEqual(saved);
      const direct = {action:'search',scope,read_match:true,query:data.title};
      expect((await run(direct)).structuredContent).toMatchObject({items:[{content:data.content+'\n',agent_read_count:1}]});
      expect((await run({...direct,query:'报告'})).structuredContent).toMatchObject({items:[{agent_read_count:1}]});
      expect(JSON.stringify((await run({...direct,query:'报告'})).structuredContent)).not.toContain(data.content);
      expect((await run({...direct,offset:1})).structuredContent).toMatchObject({status_code:400});
      const prompt = (await sessionPlatformTools(manager.getSession(id)!))[field]!;
      expect(prompt).toContain('"preferences":{"private-project":[{"id":"reports","summary":"报告使用简短列表"}]}');
      expect(prompt).not.toContain('private fixture body');
      expect(await launch('different-project')).not.toContain(data.title);
      expect(await launch('different-owner')).not.toContain(data.title);
      const update = {...data,action:'update',base_revision:1,title:'报告使用长表格',request_id:'new-default'};
      const schema = (await client.listTools()).tools.find(tool => tool.name === 'memory')!.inputSchema;
      expect(schema.properties?.request_id).toMatchObject({type:'string'});
      expect(new AjvJsonSchemaValidator().getValidator(schema)(update).valid).toBe(true);
      expect((await run({...update,request_id:undefined,title:undefined,description:undefined})).structuredContent)
        .toMatchObject({status_code:400,fields:['request_id','title','description']});
      expect((await run(update)).structuredContent).toMatchObject({item:{revision:2,preference:{status:'explicit'}}});
      expect((await run({...update,request_id:'old-update'})).structuredContent).toMatchObject({status_code:409});
      expect(await launch(id)).not.toContain(data.title);
      expect(await launch(id)).toContain(update.title);
      await run({...data,item_id:'format',title:'本项目格式',request_id:'local-report'});
      await run({...data,item_id:'format',scope:'private-platform',title:'全局冲突偏好',request_id:'global-report'});
      for(let i=0;i<21;i++)await run({...data,item_id:'alt'+i,title:'主题'+i,request_id:'alt'+i});
      const defaults=await launch(id);
      expect(defaults).not.toContain('全局冲突偏好');

      tab('shared-pref',owner);
      getDb().prepare("INSERT INTO session_user_access(session_id,user_id,level) VALUES('shared-pref',?,'read')").run(other);
      expect(await launch('shared-pref')).not.toContain(update.title);
      const denied = await clients.connect('shared-pref');
      expect((await denied.callTool({name:'memory', arguments:{...direct,query:update.title}})).structuredContent)
        .toMatchObject({items:[]});
      expect((await denied.callTool({name:'memory', arguments:update})).structuredContent).toMatchObject({status_code:403});
      expect((await run({action:'read',scope,item_id:'reports'})).structuredContent)
        .toMatchObject({item:{revision:2,title:update.title,preference:{support:1}}});
    } finally { await clients.close(); }
  });

it('declines to auto-read ambiguous titles even when the result page holds only one memory', async () => {
  const headers = header('dev-one');
  for(const item_id of ['first','second']){
    const saved = await app.inject({method:'POST',url:base+'/knowledge/project/revisions',headers,payload:{
      operation:'write',kind:'memory',base_revision:0,item_id,request_id:item_id,title:'同一标题',
      description:'查看条件',content:'body-'+item_id,reason:'independent items',
    }});
    expect(saved.statusCode).toBe(200);
  }
  const result = await app.inject({url:base+'/knowledge',headers,query:{
    scope:'project',kind:'memory',read_match:'1',q:'同一标题',limit:1,
  }});
  expect(result.json()).toMatchObject({items:[{agent_read_count:0}],next_offset:1});
  expect(result.json().items[0]).not.toHaveProperty('content');
});

it.each(['project-agent','superAgent'])('targets only the authorized project for knowledge and dreams from %s',async origin=>{
  const userId=createUser({username:'knowledge-editor',password:'isolated-password'}).id;
  for (const projectId of ['p','q']) setProjectToolAccess({projectId,userId,accessLevel:'write',
    canSession:projectId==='p',canTerminal:false,sessionClients:projectId==='p'?['claude']:[],grantedBy:owner});
  tab(origin,userId,origin==='superAgent'?null:'p');
  if (origin==='superAgent') {
    const chat=receiveMessage({userId,channelId:null,chatId:'manager:knowledge',messageId:'request',externalUserId:userId,content:'整理项目记忆'});
    getDb().prepare('UPDATE platform_ai_conversations SET session_id=? WHERE id=?').run(origin,chat.conversation_id);
  }
  const clients=mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client=await clients.connect(origin);
    const call=(action:string,args:object={},name='memory')=>client.callTool({name,arguments:{action,scope:'project',project_id:'q',...args}});
    const dream=(base_revision:number,dream_command:object)=>call('dream',{base_revision,dream_command});
    expect(await call('dream')).toMatchObject({structuredContent:{version:0,inventory:{memories:0}}});
    expect(await call('dream',{scope:'private-project',owner_id:owner})).toMatchObject({isError:true});
    expect(await call('dream',{scope:'platform'})).toMatchObject({isError:true});
    expect(await call('dream',{project_id:'missing'})).toMatchObject({isError:true,structuredContent:{status_code:404}});
    const entry={item_id:'remote-note',title:'测试',description:'跨项目验证',content:'原文\n\n原文',reason:'fixture'};
    expect(await call('add',{...entry,request_id:'add'})).toMatchObject({structuredContent:{item:{revision:1}}});
    expect(await call('create',{...entry,request_id:'create'},'skill')).toMatchObject({structuredContent:{item:{revision:1}}});
    expect(await call('add',{...entry,request_id:'private',scope:'private-project'})).toMatchObject({structuredContent:{item:{revision:1}}});
    expect(await call('dream',{scope:'private-project'})).toMatchObject({structuredContent:{version:0,inventory:{memories:1}}});
    expect(await call('purge',{item_id:entry.item_id,request_id:'no-delete',base_revision:1,reason:'fixture'})).toMatchObject({isError:true,structuredContent:{status_code:403}});
    const settings={enabled:false,time:'07:12',mode:'auto',ai:false,onChanges:false};
    expect(await dream(0,{action:'settings',settings})).toMatchObject({structuredContent:{version:1}});
    const run={action:'run',items:[{id:entry.item_id,revision:1}]};
    expect(await dream(0,run)).toMatchObject({isError:true,structuredContent:{status_code:409}});
    const result=await dream(1,run);
    expect(result).toMatchObject({structuredContent:{version:2,runs:[{proposals:[{status:'applied'}]}]}});
    const id=(result.structuredContent!.runs as {id:string}[])[0].id;
    expect(await call('read',{item_id:entry.item_id})).toMatchObject({structuredContent:{content:'原文\n'}});
    expect(await dream(2,{action:'undo',run:id})).toMatchObject({structuredContent:{version:3}});
    expect(await call('read',{item_id:entry.item_id})).toMatchObject({structuredContent:{content:'原文\n\n原文\n'}});
    expect(await call('dream',{project_id:'p'})).toMatchObject({structuredContent:{version:0,inventory:{memories:0}}});
    expect(await call('search',{project_id:'p'},'skill')).toMatchObject({structuredContent:{items:[]}});
    expect(await call('dream',{project_id:undefined})).toMatchObject(origin==='superAgent'?{isError:true}:{structuredContent:{version:0}});
  } finally {await clients.close();}
});

it('denies knowledge writes to read-only projects and rejects ambiguous targets',async()=>{
  const userId=createUser({username:'knowledge-reader',password:'isolated-password'}).id;
  for (const projectId of ['p','q']) setProjectToolAccess({projectId,userId,accessLevel:projectId==='q'?'read':'write',
    canSession:true,canTerminal:false,sessionClients:['claude'],grantedBy:owner});
  tab('reader',userId);
  const headers=header('reader');
  const cookie=`${sessionCookieName()}=${createSession(userId)}`;
  const payload={kind:'memory',operation:'write',request_id:'read-only',base_revision:0,item_id:'note',title:'Test',description:'Target',content:'test',reason:'fixture'};
  const write=(scope:string,query:string)=>app.inject({method:'POST',url:`${base}/knowledge/${scope}/revisions?${query}`,headers,payload});
  expect((await app.inject({url:'/api/knowledge/dreams?scope=project&project_id=q',headers:{cookie}})).statusCode).toBe(403);
  expect((await app.inject({url:base+'/knowledge/dreams?scope=project&project_id=q',headers})).statusCode).toBe(403);
  expect((await app.inject({method:'POST',url:`${base}/knowledge/project/revisions?project_id=q`,headers,
    payload:{kind:'skill',item_id:'note',operation:'use',outcome:'passed',request_id:'read-only',base_revision:1,reason:'test'}})).statusCode).toBe(403);
  expect((await write('project','project_id=q')).statusCode).toBe(403);
  expect((await write('private-project','project_id=q')).statusCode).toBe(403);
  expect((await write('project','project_id=missing')).statusCode).toBe(404);
  expect((await write('project','project_id=p&project_id=q')).statusCode).toBe(400);
  expect((await write('private-platform','project_id=q')).statusCode).toBe(400);
  expect((await app.inject({url:base+'/knowledge?scope=project',headers})).json().items).toEqual([]);
});

it.each(['target','source'])('rejects %s revocation during a dream without committing changes',async revoked=>{
  const userId=createUser({username:'dream-editor',password:'isolated-password'}).id;
  const allow=(projectId:string,allowed:boolean)=>setProjectToolAccess({projectId,userId,accessLevel:allowed?'write':null,
    canSession:allowed,canTerminal:false,sessionClients:['claude'],grantedBy:owner});
  allow('p',true);allow('q',true);
  tab('dream-editor',userId);
  const headers=header('dream-editor');
  const url=base+'/knowledge/dreams?scope=project&project_id=q';
  const revokedProject=revoked==='source'?'p':'q';
  const snapshot=knowledge.dreamSnapshot;
  vi.spyOn(knowledge,'dreamSnapshot').mockImplementationOnce(async scope=>{
    const result=await snapshot(scope);
    allow(revokedProject,false);
    return result;
  });
  expect((await app.inject({method:'POST',url,headers,payload:{version:0,command:{action:'run'}}})).statusCode).toBeOneOf([403,404]);
  expect((await app.inject({url,headers})).statusCode).toBeOneOf([401,403,404]);
  allow(revokedProject,true);
  expect((await app.inject({url,headers})).json()).toMatchObject({version:0,runs:[]});
});

it('reads and changes the dream schedule through the scoped memory tool',async()=>{
  const clients=mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client=await clients.connect('dev-two');
    const call=(args:object)=>client.callTool({name:'memory',arguments:{action:'dream',scope:'private-project',...args}});
    const tools=await client.listTools();
    const schema=JSON.stringify(tools.tools.find(t=>t.name==='memory')!.inputSchema.properties!.dream_command);
    expect(schema).toContain('undo');
    expect(schema).toContain('pendingOnly');
    expect(schema).toContain('modelId');
    expect(schema).not.toMatch(/verification|apply|dismiss/);
    expect((await call({base_revision:0})).isError).toBe(true);
    expect((await call({dream_command:{action:'run'}})).isError).toBe(true);
    const first=await call({});
    expect(first.structuredContent).toMatchObject({version:0,settings:{time:'03:00'}});
    const command={action:'settings',settings:{enabled:false,time:'07:12',mode:'suggest',ai:false,onChanges:false}};
    expect((await call({base_revision:0,dream_command:command})).structuredContent).toMatchObject({version:1,next:null});
    expect((await call({})).structuredContent).toMatchObject({settings:{time:'07:12'}});
    const resume={action:'run',pendingOnly:true};
    expect((await call({base_revision:1,dream_command:resume})).structuredContent).toMatchObject({version:2,runs:[]});
    expect((await call({base_revision:1,dream_command:resume})).isError).toBe(true);
  } finally {await clients.close();}
});

it('publishes independently usable action schemas for schedule receipts and lookup', async () => {
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const client = await clients.connect('dev-one');
    for (const action of ['list','read','runs','run','operation']) {
      const detail = await client.callTool({ name:'platform_api', arguments:{
        action:'describe_tool',tool:'scheduled_tasks',tool_action:action,
      } });
      const description = detail.structuredContent!.description;
      if (action==='runs') {
        expect(description).toContain('runs[].id');
        expect(description).toContain('next_before');
        expect(description).toContain('execution.state');
        expect(description).not.toContain('program.runtime');
      }
      if (action==='list') expect(description).toContain('tasks[].id');
      if (action==='operation') expect(description).toContain('request_id');
      const validate = new AjvJsonSchemaValidator().getValidator(detail.structuredContent!.inputSchema as object);
      expect(validate({action, ...(['read','runs','run'].includes(action) && {task_id:'example'}),
        ...(['run','operation'].includes(action) && {request_id:'example'})}).valid).toBe(true);
      expect(validate({action,extra:true}).valid).toBe(false);
    }
  } finally { await clients.close(); }
});

it('keeps schedule discovery on the requested object across Chinese word order', async () => {
  const search = async (q:string,method:string) => {
    const response = await app.inject({url:base+'/apis',query:{q,method,limit:'10'},headers:header('dev-one')});
    expect(response.statusCode).toBe(200);
    const endpoints = response.json().endpoints;
    if (q === '定时任务暂停') expect(endpoints[0].description).toContain('enabled=false');
    return endpoints.map((e:{endpoint_id:string})=>e.endpoint_id) as string[];
  };
  const pause = ['定时任务暂停','暂停定时任务','停用定时任务','禁用定时任务','暂停计划任务','计划任务暂停','暂停定时程序','停用计划任务'];
  const stop = ['停止正在运行的定时程序','定时程序停止','停止定时程序','终止正在执行的定时程序',
    '停止正在运行的定时任务','中止定时程序','停止计划任务'];
  for (const q of [...pause,...stop]) {
    const ids = await search(q,pause.includes(q)?'PATCH':'POST');
    expect.soft(ids[0],q).toBe(pause.includes(q) ? 'PATCH /api/scheduled-tasks/:id' : 'POST /api/scheduled-tasks/:id/stop');
    expect.soft(ids.filter(id=>id.startsWith('DELETE ') || id.endsWith('/delete')),q).toEqual([]);
  }
  for (const [q,expected] of [
    ['删除定时任务','DELETE /api/scheduled-tasks/:id'],['删除计划任务','DELETE /api/scheduled-tasks/:id'],
    ['定时任务列表','GET /api/scheduled-tasks'],['账号用量','GET /api/codex/environments/:id/insights'],
    ['按小时查询项目和用户用量','GET /api/codex/environments/:id/insights'],
    ['项目用户交叉用量','GET /api/codex/environments/:id/insights'],
    ['项目加速请求占比','GET /api/codex/environments/:id/insights'],
    ['项目占比活跃时间','GET /api/codex/environments/:id/insights'],
    ['项目最后活跃时间','GET /api/codex/environments/:id/insights'],
    ['用户最后活跃时间','GET /api/codex/environments/:id/insights'],
    ['按工作目录统计非平台用户','GET /api/codex/environments/:id/insights'],
    ['账号用户排名','GET /api/codex/environments/:id/insights'],
    ['今日重置前后分段排名','GET /api/codex/environments/:id/insights'],
    ['账号本轮重置后项目排名','GET /api/codex/environments/:id/insights'],
    ['Codex 渠道用量归属','GET /api/codex/environments/:id/insights'],
    ['DELETE /api/sessions/:id/record','DELETE /api/sessions/:id/record'],
  ]) expect.soft((await search(q,expected.split(' ')[0]))[0],q).toBe(expected);
});

it('gives scheduled programs usable recovery guidance on an uncertain write', async () => {
  const script = fileURLToPath(new URL('../src/data/agent-skills/agent-docs/scripts/platform_api.py', import.meta.url));
  const {stderr} = await promisify(execFile)('python3',['-c',`
import runpy,sys
runpy.run_path(sys.argv[1])["report_unconfirmed"]("call-api", '{"endpoint_id":"POST /api/tasks","request_id":"example-42"}')
`,script],{env:{...process.env,AGENT_MANAGER_COLLABORATION_SESSION:'sp1.test'}});
  expect(stderr).toContain('example-42');
  expect(stderr).toContain('目标 agent');
  expect(stderr).not.toContain('请用 operation');
});

it('separates delivery and personal acceptance and conceals expired bodies and foreign agents', async () => {
  const headers={cookie:sessionCookieName()+'='+createSession(owner)};
  const url='/api/notifications/tracking/dev-one';
  const db=getDb();
  db.exec(`INSERT INTO agent_docs_handoffs(id,source_tab_id,target_tab_id,source_label,request_id,reply_to,status,content,intent)
    VALUES ('task1','dev-one','dev-two','','send',NULL,'queued','request','task'),
      ('answer','dev-two','dev-one','','respond','task1','stored','evidence','result'),
      ('foreign','dev-one','different-owner','','else',NULL,'queued','foreign body','task');
    UPDATE agent_docs_handoffs SET created_at=datetime('now','-8 days') WHERE id='task1'`);
  const list=async()=> (await app.inject({url,headers})).json();
  expect((await list()).tasks).toMatchObject([{id:'task1',body:null,result:'evidence',reviewed_at:null}]);
  expect((await app.inject({url,headers:{cookie:sessionCookieName()+'='+createSession(other)}})).statusCode).toBe(404);
  const accept=(id:string)=>app.inject({method:'POST',url,headers,payload:{task_id:'task1',result_id:id}});
  expect((await accept('wrong')).statusCode).toBe(409);
  expect((await accept('answer')).statusCode).toBe(200);
  const first=(await list()).tasks[0];
  expect(first.reviewed_at).toBeTruthy();
  expect(first.reviewed_by).toBe(owner);
  expect((await accept('answer')).statusCode).toBe(200);
  expect((await list()).tasks[0]).toEqual(first);
});

it('pages authorized names before loading schedule details or latest evidence', async () => {
  const db = getDb();
  const reader = createUser({username:'directory-reader',password:'isolated-password'}).id;
  setProjectToolAccess({projectId:'p',userId:reader,canSession:true,canTerminal:false,sessionClients:['claude'],grantedBy:owner});
  db.exec("INSERT INTO rbac_roles(id,name) VALUES ('directory-role','Directory reader')");
  setRoleGrants('directory-role',{agent_api:'read'});
  setUserRoles(reader,['directory-role']);
  tab('directory-tab',reader);
  const headers = header('directory-tab');
  const list = (suffix:string) => app.inject({url:base+'/scheduled-tasks'+suffix,headers});
  const insert = db.prepare("INSERT INTO scheduled_tasks(id,user_id,project_id,name,prompt,schedule_kind,schedule_value,target_type,target_session_id,next_run_at) VALUES(?,?,?,?,'private','daily','10:00','existing','directory-tab',?)");
  insert.run('wrong-owner',owner,'p','daily 0','00');
  insert.run('not-granted',reader,'q','daily 0','01');
  insert.run('first',reader,'p','ＤＡＩＬＹ 1','02');
  insert.run('second',reader,'p','Daily 2','02');
  insert.run('unrelated',reader,'p','Other','03');
  db.exec("UPDATE scheduled_tasks SET notification='invalid' WHERE id='unrelated'");
  db.exec("INSERT INTO scheduled_task_runs(id,task_id,trigger,scheduled_for,status,execution) VALUES ('done','first','scheduled','now','queued','{\"state\":\"completed\"}'),('broken','second','scheduled','now','queued','invalid')");
  const first=await list('?limit=1&q=daily');
  expect(first.statusCode).toBe(200);
  expect(first.json()).toMatchObject({tasks:[{id:'first',latest_run:{id:'done',state:'completed'}}],next_offset:1});
  expect(first.json().tasks[0]).not.toHaveProperty('prompt');
  expect((await list('?limit=1&q=daily&offset=1')).json()).toMatchObject({
    tasks:[{id:'second',latest_run:{id:'broken',status:'queued',state:null}}],next_offset:null,
  });
  for (const suffix of ['?view=summary','?run_id=broken']) {
    const page = await list('/second/runs'+suffix);
    expect(page.statusCode).toBe(200);
    expect(page.json().runs[0]).toMatchObject({id:'broken',status:'queued'});
    expect(page.json().runs[0]).not.toHaveProperty('execution');
  }
  expect((await list('?project_id=q')).statusCode).toBe(404);
  expect((await list('?offset=50')).json()).toEqual({tasks:[],next_offset:null});
  const projects=await app.inject({url:base+'/projects',query:{q:'Ｐ',limit:'1'},headers});
  expect(projects.json()).toEqual({projects:[{id:'p',name:'p'}],accessible_count:1,next_offset:null});
  expect((await app.inject({url:base+'/projects/q',headers})).statusCode).toBe(404);
});

it.each(['claude','codex'])('pages live work and discards earlier %s observations on revocation before returning', async agent=>{
  const reader=createUser({username:'runtime-reader',password:'isolated-password'}).id;
  const grant=(projectId:string,allowed:boolean)=>setProjectToolAccess({
    projectId,userId:reader,canSession:allowed,canTerminal:false,sessionClients:[agent],grantedBy:owner,
  });
  grant('p',true);
  grant('q',true);
  tab('reading',reader,'p',agent);
  for(let i=0;i<101;i++)tab('running-'+i,reader,'q',agent);
  if(agent==='codex')getDb().prepare("UPDATE sessions SET agent_environment_id='native' WHERE created_by_user_id=? AND project_id='q'").run(reader);
  let revoke=false;
  vi.spyOn(getAgent(agent).runtime,'read').mockImplementation(async context=>{
    if(revoke && context.session.id==='running-99')grant('q',false);
    return {state:'running',source:'fixture',session_id:context.nativeId,observed_at:'2026-12-01T00:00:00Z',last_activity_at:null,reason:''};
  });
  const clients=mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client=await clients.connect('reading');
    const read=async (cursor?:string)=>(await client.callTool({name:'projects',arguments:{action:'running',project_id:'q',cursor}})).structuredContent!;
    const sql=vi.spyOn(getDb(),'prepare');
    const first=await read();
    const scans=sql.mock.calls.filter(([query])=>String(query).includes('SELECT s.*,p.path AS project_path FROM sessions s LEFT JOIN projects'));
    const environments=sql.mock.calls.filter(([query])=>String(query).includes('SELECT * FROM agent_environments WHERE id=?'));
    sql.mockRestore();
    expect(environments.length).toBeLessThan(20);
    expect(scans.length).toBeLessThanOrEqual(2);
    expect(first).toMatchObject({running_count:100,checked_count:100,next_cursor:expect.any(String)});
    expect(await read(String(first.next_cursor))).toMatchObject({running_count:1,next_cursor:null,projects:[{id:'q',agents:[{tab_id:'running-100'}]}]});
    revoke=true;
    expect(await read()).toMatchObject({projects:[],checked_count:0,running_count:0,unknown_count:0});
  } finally { await clients.close(); }
});

it.each(['claude','codex'])('rechecks a %s target after asynchronous directory reads', async agent=>{
  const reader=createUser({username:'directory-owner',password:'isolated-password'}).id;
  const grant=(projectId:string,allowed:boolean)=>setProjectToolAccess({
    projectId,userId:reader,canSession:allowed,canTerminal:false,sessionClients:[agent],grantedBy:owner,
  });
  grant('p',true);
  grant('q',true);
  tab('reading',reader,'p',agent);
  tab('revoked',reader,'q',agent);
  const read=vi.spyOn(getAgent(agent).runtime,'read').mockImplementation(async context=>{
    if(context.session.id==='revoked')grant('q',false);
    return {state:'idle',source:'fixture',session_id:context.nativeId,observed_at:'2026-12-01T00:00:00Z',last_activity_at:null,reason:''};
  });
  const headers=header('reading');
  const result=await app.inject({url:base+'/tabs?project_id=q',headers});
  expect(read).toHaveBeenCalled();
  expect(result.json()).toEqual({tabs:[],next_cursor:null});
  expect((await app.inject({url:base+'/scheduled-tasks?project_id=q',headers})).statusCode).toBe(404);
});

it('validates action-specific requirements in published schemas and on deferred calls',async()=>{
  const clients=mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client=await clients.connect('dev-one');
    const validate=(schema:object)=>new AjvJsonSchemaValidator().getValidator(schema);
    const describe=async(tool:string,tool_action?:string)=>validate((await client.callTool({name:'platform_api',arguments:{action:'describe_tool',tool,tool_action}})).structuredContent!.inputSchema as object);
    const agents=await describe('agents');
    expect.soft(agents({action:'read'}).valid).toBe(false);
    expect(agents({action:'read',tab_id:'dev-one',project_id:'p'}).valid).toBe(false);
    expect(agents({action:'read',tab_id:'dev-one'}).valid).toBe(true);
    for (const check of [await describe('history'),await describe('history','search')]) {
      expect.soft(check({action:'search',query:'word',regex:'word'}).valid).toBe(false);
      expect(check({action:'search',query:'  ',regex:'word'}).valid).toBe(true);
    }
    const scheduled=await describe('scheduled_tasks');
    const platform=await describe('platform_api');
    for(const file of ['mcp','run-results']){
      const source=await readFile(new URL('../src/data/agent-skills/agent-docs/references/'+file+'.md',import.meta.url),'utf8');
      const examples=[...source.matchAll(/^```jsonl\n([\s\S]*?)^```/gm)].flatMap(match=>match[1].trim().split('\n'));
      expect(examples.length).toBeGreaterThan(0);
      for(const line of examples){
        const sample=JSON.parse(line);
        if(file==='mcp') expect(platform(sample).valid,line).toBe(true);
        if(file==='run-results' || sample.action==='invoke_tool') expect(scheduled(sample.arguments??sample).valid,line).toBe(true);
      }
    }
    const task={name:'Test',schedule_kind:'daily',schedule_value:'09:00',timezone:'UTC'};
    for(const check of [scheduled,await describe('scheduled_tasks','create')]){
      const valid=(task:object)=>check({action:'create',request_id:'test-1',task}).valid;
      for(const bad of [{},task,{...task,prompt:' '},{...task,program:null}])expect.soft(valid(bad)).toBe(false);
      expect(valid({...task,prompt:'go'})).toBe(true);
    }
    expect(scheduled({action:'update',request_id:'test-2',task_id:'test',task:{enabled:false}}).valid).toBe(true);
    expect.soft(scheduled({action:'runs',task_id:'test',run_id:'r',limit:2}).valid).toBe(false);
    for(const [tool,args,fields] of [
      ['history',{action:'read'},['message_id']],
      ['history',{},['action']],
      ['scheduled_tasks',{action:'runs',view:'detail'},['task_id','view']],
      ['scheduled_tasks',{action:'runs',run_id:'r'},['task_id']],
      ['scheduled_tasks',{action:'runs',task_id:'test',run_id:'r',limit:2},['run_id','limit']],
      ['scheduled_tasks',{action:'create',request_id:'invalid',task:{}},['task.name','task.schedule_kind','task.schedule_value','task.timezone','task.prompt']],
    ] as const){
      const result=await client.callTool({name:'platform_api',arguments:{action:'invoke_tool',tool,arguments:args}});
      expect.soft(result).toMatchObject({isError:true,structuredContent:{status_code:400,fields:expect.arrayContaining([...fields]),error:expect.stringContaining(fields[0])}});
    }
  } finally { await clients.close(); }
});

it('matches conditional selectors, read/write arguments and blank strings in published tool schemas',async()=>{
  const clients=mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client=await clients.connect('dev-one');
    for(const [name,bad,good] of [
      ['memory',[{action:'access',scope:'project',item_id:'example'},
        {action:'grant',scope:'private-platform',project_id:'p',item_id:'example',recipient_id:'me'}],
        [{action:'access',scope:'private-project',item_id:'example',project_id:'p'}]],
      ['platform_api',[{action:'discover',operation:'pause'},{action:'discover',resource:'bad value'}],
        [{action:'discover'},{action:'discover',resource:'scheduled_task',operation:'pause'}]],
      ['skill',[
        {action:'read'}, {action:'read',source:'builtin'}, {action:'read',skill_id:'agent-docs'},
        {action:'read',source:'builtin',skill_id:'agent-docs',scope:'project'}, {action:'access'},
        {action:'access',source:'builtin',skill_id:'agent-docs'}, {action:'grant',recipient_id:'me'},
        {action:'read',item_id:'example',file:'SKILL.md'},
      ],[
        {action:'read',source:'builtin',skill_id:'agent-docs',file:'SKILL.md'},
        {action:'read',item_id:'example'}, {action:'access',scope:'private-project',item_id:'example'},
        {action:'revoke',source:'personal',skill_id:'example',recipient_id:'me'},
      ]],
      ['agents',[
        {action:'list',project_id:'p',project_name:'Project'},
        {action:'create',name:'Worker',request_id:'create',batch_id:'b'},
        {action:'create',name:'Worker',request_id:'create',direct_reply:true},
        {action:'channel_update',request_id:'update',message_id:'m',text:'x'.repeat(601)},
        {action:'send',request_id:'send',target_tab_ids:['t'],text:'check',direct_reply:true},
        {action:'send',request_id:'send',target_tab_ids:['t'],text:'check',batch_id:'b'},
        {action:'send',request_id:'send',target_tab_ids:['t'],text:'check',intent:'blocker'},
        {action:'switch_environment',request_id:'swap',tab_id:'t',environment_id:'a',expected_native_id:'session',effort:'high'},
      ],[
        {action:'list',project_id:'p'},
        {action:'create',name:'Worker',request_id:'create',batch_id:'b',initial_message:'Check'},
        {action:'send',request_id:'send',target_tab_ids:['t'],text:'check',batch_id:'b',intent:'task'},
        {action:'switch_environment',request_id:'swap',tab_id:'t',environment_id:'a',expected_native_id:'session'},
      ]],
      ['feedback',[
        {action:'record'}, {action:'record',happened:'h',impact:'i'},
        {action:'record',happened:'h',impact:'i',evidence:'e',base_revision:'0'.repeat(64)},
        {action:'record',entry:feedbackEntry},
      ],[{action:'record',happened:'h',impact:'i',evidence:'e'},{action:'record',entry:feedbackEntry,request_id:'report'}]],
      ['platform_api',[
        {action:'call',endpoint_id:'GET /api/scheduled-tasks',request_id:'read'},
        {action:'call',endpoint_id:'GET /api/scheduled-tasks',body:{}},
        {action:'call',endpoint_id:'PATCH /api/scheduled-tasks/:id'},
      ],[{action:'call',endpoint_id:'get /api/scheduled-tasks'}, {action:'call',endpoint_id:'PATCH /api/scheduled-tasks/:id',request_id:'write'}]],
    ] as const) {
      {
        const schema=(await client.callTool({name:'platform_api',arguments:{action:'describe_tool',tool:name}})).structuredContent!.inputSchema as object;
        const check=new AjvJsonSchemaValidator().getValidator(schema);
        for(const sample of bad) expect.soft(check(sample).valid,JSON.stringify(sample)).toBe(false);
        for(const sample of good) expect.soft(check(sample).valid,JSON.stringify(sample)).toBe(true);
      }
      for(const sample of bad) {
        const result=await client.callTool({name,arguments:sample});
        expect.soft(result.structuredContent,JSON.stringify(sample)).toMatchObject({status_code:400,fields:expect.any(Array)});
      }
    }
    const describe=async(tool_action?:string)=>(await client.callTool({name:'platform_api',
      arguments:{action:'describe_tool',tool:'scheduled_tasks',tool_action}})).structuredContent!;
    expect.soft((await describe('run')).description).toContain('result.run.id');
    for(const schema of [await describe(),await describe('create')]){
      const check=new AjvJsonSchemaValidator().getValidator(schema.inputSchema as object);
      for (const field of ['name','schedule_value']) {
        const args={action:'create',request_id:'blank',task:{name:'Job',schedule_kind:'daily',schedule_value:'09:00',timezone:'UTC',prompt:'check',[field]:'  '}};
        expect.soft(check(args).valid,field).toBe(false);
        const result=await client.callTool({name:'platform_api',arguments:{action:'invoke_tool',tool:'scheduled_tasks',arguments:args}});
        expect(result.structuredContent).toMatchObject({status_code:400,fields:['task.'+field]});
      }
    }
  } finally { await clients.close(); }
});

it('lists authorized tab identities without probing either runtime and keeps status reads live', async () => {
  const clients = mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  const probes = ['claude','codex'].map(agent =>
    vi.spyOn(getAgent(agent).runtime,'read').mockRejectedValue(Error('offline')));
  try {
    const client = await clients.connect('dev-one');
    const list = async (select:string[]) => (await client.callTool({
      name:'agents',arguments:{action:'list',project_id:'p',select},
    })).structuredContent;
    const identities = ['dev-one','dev-two','test'].map(tab_id => ({tab_id}));
    expect(await list(['tabs.tab_id'])).toEqual({tabs:identities,next_cursor:null});
    for (const probe of probes) expect(probe).not.toHaveBeenCalled();
    expect(await list(['tabs.tab_id','tabs.state'])).toEqual({
      tabs:identities.map(row => ({...row,state:'unknown'})),next_cursor:null,
    });
    for (const probe of probes) expect(probe).toHaveBeenCalled();
    getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='dev-two'").run(other);
    expect(await list(['tabs.tab_id'])).toEqual({tabs:[identities[0],identities[2]],next_cursor:null});
  } finally { await clients.close(); }
});

it('discovers and runs the official model catalog refresh with the calling agent permissions',async()=>{
  const {initModelPricing,pricingSources}=await import('../src/services/agents/model-pricing.js');
  initModelPricing();
  const headers=header('dev-one');
  const discovery=await app.inject({url:base+'/apis',headers,query:{q:'联网更新模型资料',method:'POST'}});
  expect(discovery.json().endpoints[0].endpoint_id).toBe('POST /api/agent-management/model-catalog/refresh');
  const fetcher=vi.spyOn(globalThis,'fetch').mockImplementation(async url=>String(url)===pricingSources.glm
    ?new Response('| GLM-new | $2 | $0.1 | - | $6 |'):new Response(null,{status:503}));
  try{
    const invoke=(id:string)=>app.inject({url:base+'/invoke',method:'POST',headers:header(id),
      payload:{resource:'agent_config',operation:'refresh_catalog',request_id:'sync-'+id}});
    const member=createUser({username:'catalog-reader',password:'isolated-password'}).id;
    setProjectToolAccess({projectId:'p',userId:member,canSession:true,canTerminal:false,sessionClients:['claude'],grantedBy:owner});
    tab('catalog-reader',member);
    const denied=await invoke('catalog-reader');
    expect(denied.json().result).toMatchObject({status:'rejected',status_code:403});
    expect(fetcher).not.toHaveBeenCalled();
    const result=await invoke('dev-one');
    expect(result.statusCode,result.body).toBe(200);
    expect(result.json().result.data.sources).toContainEqual(expect.objectContaining({vendor:'Z.ai',error:null}));
    const read=await app.inject({url:base+'/invoke',method:'POST',headers,
      payload:{resource:'agent_config',operation:'catalog',select:['models.model']}});
    expect(read.json().data.models).toContainEqual({model:'glm-new'});
  }finally{fetcher.mockRestore();}
});

it('projects only authorized identities without reading configuration, account runtime or conversation data', async () => {
  const usage=await import('../src/services/agents/codex/environment-usage.js');
  const inspect=['claude','codex'].map(id=>vi.spyOn(getAgent(id).management,'inspect').mockRejectedValue(Error('offline')));
  const runtime=vi.spyOn(usage,'environmentUsage').mockResolvedValue({tabs:[],verified:false,busy:false});
  const call=async(resource:string,operation:string,select:string[],params={})=>app.inject({
    method:'POST',url:base+'/invoke',headers:header('dev-one'),
    payload:{resource,operation,select,...params},
  });
  const selected=await call('agent_config','list',['agents.agent.id']);
  expect(selected.statusCode).toBe(200);
  expect(selected.json().data.agents).toEqual(expect.arrayContaining([{agent:{id:'claude'}},{agent:{id:'codex'}}]));
  for (const probe of inspect) expect(probe).not.toHaveBeenCalled();
  const params={path_params:{id:'native'}};
  const balance = await import('../src/services/agents/codex/engine-balance.js');
  vi.spyOn(balance, 'cachedEngineBalance').mockReturnValue({ auth_mode: 'account', status: 'unsupported' });
  const ranking=await call('codex_account','insights',['usage.dimension','usage.rows'],{
    ...params,query:{view:'cycle',dimension:'user',secondary:'project'},
  });
  expect(ranking.json()).toEqual({data:{usage:{dimension:'user',rows:[],next_offset:null}}});
  const hourly=()=>call('codex_account','insights',['usage.dimension','usage.rows'],{
    ...params,query:{from:'2026-12-31',to:'2026-12-31',granularity:'hour',dimension:'project',start_ms:1798675200000,end_ms:1798675200000},
  });
  expect((await hourly()).json()).toMatchObject({data:{usage:{dimension:'project',rows:[]}}});
  const tabs=await call('codex_account','usage',['tabs.id'],params);
  expect(tabs.json()).toEqual({data:{tabs:[{id:'dev-two'}]}});
  expect(runtime).not.toHaveBeenCalled();
  expect((await call('codex_account','usage',['tabs.id','verified'],params)).json().data.verified).toBe(false);
  expect(runtime).toHaveBeenCalledOnce();
  const sessions=await call('session','list',['sessions.id'],{query:{project_id:'p'}});
  expect(sessions.json().data.sessions.map((s:{id:string})=>s.id).sort()).toEqual(['dev-one','dev-two','test']);
  await call('agent_config','list',['agents.state']);
  for (const probe of inspect) expect(probe).toHaveBeenCalledOnce();
  getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(owner);
  getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('limited-reader','Reader')").run();
  setRoleGrants('limited-reader',{agent_api:'read'});
  setUserRoles(owner,['limited-reader']);
  // The capability catalog hides administrator-only resources from members.
  expect((await hourly()).statusCode).toBe(404);
  expect((await call('agent_config','list',['agents.agent.id'])).statusCode).toBeGreaterThanOrEqual(400);
});

it('discovers disk directory scans and checks monitor grants for each request',async()=>{
  const root=join(dirname(config.dbPath),'test-disk-root');
  await mkdir(join(root,'example'),{recursive:true});
  const sampler=(await import('../src/services/server-resources.js')).serverResourceSampler;
  const {stopDirectoryScan}=await import('../src/services/resource-breakdown.js');
  const {realpath}=await import('node:fs/promises');
  const mount=await realpath(root);
  vi.spyOn(sampler,'read').mockResolvedValue({disk:{mount,used_bytes:50,volume_used_bytes:44}} as never);
  const headers=header('dev-one');
  const find=await app.inject({url:base+'/apis',headers,query:{q:'磁盘占用明细'}});
  expect(find.json().endpoints).toContainEqual(expect.objectContaining({endpoint_id:'GET /api/admin/resource-breakdown'}));
  const call=(operation:string,query={})=>app.inject({method:'POST',url:base+'/invoke',headers,payload:{resource:'monitor',operation,query}});
  try{
    expect((await call('resources')).json().data.server_resources.disk).toMatchObject({used_bytes:50,volume_used_bytes:44});
    const guide=await app.inject({url:'/api/integrations/agent-docs',query:{file:'references/monitor.md'},
      headers:{cookie:`${sessionCookieName()}=${createSession(owner)}`}});
    const line=guide.json<{content:string}>().content.split('\n').find(row=>row.includes('"operation":"breakdown"'))!;
    const example=JSON.parse(line);
    expect(example.action).toBe('call');
    delete example.action;
    const poll=()=>app.inject({method:'POST',url:base+'/invoke',headers,payload:example});
    expect((await poll()).json()).toMatchObject({data:{scanning:true,partial:true}});
    expect((await call('breakdown',{kind:'disk'})).json().data.rows).toMatchObject([{path:join(mount,'example')}]);
    expect((await poll()).json()).toMatchObject({data:{partial:false,rows:[{path:join(mount,'example')}]}});
    getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(owner);
    getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('disk-reader','Reader')").run();
    setRoleGrants('disk-reader',{agent_api:'read'});
    setUserRoles(owner,['disk-reader']);
    expect([403,404]).toContain((await call('breakdown',{kind:'disk',progressive:true})).statusCode);
  }finally{await stopDirectoryScan();}
});

it('reads monitor counts without collecting unrelated process or conversation details',async()=>{
  const sampler=(await import('../src/services/server-resources.js')).serverResourceSampler;
  const probe=vi.spyOn(sampler,'read');
  const read=async()=>app.inject({method:'POST',url:base+'/invoke',headers:header('dev-one'),
    payload:{resource:'monitor',operation:'read',select:['active_sessions','active_users']}});
  expect((await read()).json()).toEqual({data:{active_sessions:5,active_users:2}});
  expect(probe).not.toHaveBeenCalled();
  getDb().prepare("UPDATE sessions SET private_knowledge_state='used' WHERE created_by_user_id=?").run(other);
  expect((await read()).json()).toEqual({data:{active_sessions:4,active_users:1}});
});

it('rejects misleading revision, preference and execution examples in action help', async () => {
  const clients = mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client = await clients.connect('dev-one');
    const validator = new AjvJsonSchemaValidator();
    for (const [tool,tool_action,changes] of [
      ['memory','add',{base_revision:1}], ['skill','create',{base_revision:1}],
      ['memory','update',{base_revision:0}], ['skill','restore',{base_revision:0}],
      ['memory','observe',{preference_signal:'clear'}],
      ['agents','update_controls',{execution:{agent_id:'wrong'}}],
      ['agents','update_controls',{execution:{}}],
    ] as const) {
      const detail = await client.callTool({name:'platform_api',arguments:{action:'describe_tool',tool,tool_action}});
      const {inputSchema,example} = detail.structuredContent!;
      const check = validator.getValidator(inputSchema as object);
      expect.soft(check({...example as object,...changes}).valid,tool+'.'+tool_action).toBe(false);
    }
  } finally { await clients.close(); }
});

it('guides memory.add recovery without echoing user values or executing the example', async () => {
  const clients = mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client = await clients.connect('dev-one');
    const args = {action:'add', scope:'project', title:'Preview', description:'Reading', content:'private-fixture-body', reason:'Verified'};
    const response = await client.callTool({name:'memory', arguments:args});
    expect(response).toMatchObject({isError:true, structuredContent:{
      status_code:400, fields:['request_id','item_id'], usage:{
        tool:'memory', example:{action:'add', item_id:expect.any(String), request_id:expect.any(String)},
        hints:{item_id:expect.any(String),request_id:expect.any(String)},
      },
    }});
    expect(JSON.stringify(response)).not.toContain(args.content);
    const batch = await client.callTool({name:'platform_api',arguments:{action:'batch',calls:[{tool:'memory',arguments:args}]}});
    expect(batch.structuredContent).toMatchObject({results:[{status:'rejected',result:response.structuredContent}]});
    const brief = await client.callTool({name:'platform_api',arguments:{
      action:'describe_tool',tool:'memory',tool_action:'add',select:['example','via'],
    }});
    expect(brief.structuredContent).toEqual({example:(response.structuredContent!.usage as {example:object}).example,via:'direct'});
    const usage = response.structuredContent!.usage as {example:Record<string,unknown>};
    const corrected = {...usage.example,...args, item_id:'preview-rule', request_id:'preview-add'};
    const saved = await client.callTool({name:'memory',arguments:corrected});
    expect(saved.structuredContent).toMatchObject({item:{revision:1}});
    const bad = await client.callTool({name:'memory',arguments:{...corrected,item_id:'Bad ID'}});
    expect(bad.structuredContent).toMatchObject({fields:['item_id'],usage:{hints:{item_id:expect.stringContaining('a-z')}}});
    const nested = await client.callTool({name:'platform_api',arguments:{action:'invoke_tool',tool:'history',arguments:{action:'read'}}});
    expect(nested.structuredContent).toMatchObject({usage:{tool:'history',example:{action:'read',message_id:expect.any(String)}}});
    const unknown = await client.callTool({name:'memory',arguments:{action:'__proto__'}});
    expect(unknown.structuredContent).toMatchObject({usage:{actions:expect.arrayContaining(['add'])}});
  } finally { await clients.close(); }
});

it('checks the default context policy through the published skill without submitting input',async()=>{
  const clients=mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client=await clients.connect('dev-one');
    const source=await readFile(new URL('../src/data/agent-skills/agent-docs/references/sessions.md',import.meta.url),'utf8');
    const example=JSON.parse(source.split('\n').find(line=>line.includes('"operation":"check_input"'))!);
    const check=(id:string)=>client.callTool({name:'platform_api',arguments:{...example,path_params:{id},request_id:'check-'+id}});
    const submit=vi.spyOn(getAgent('codex').input,'submit');
    expect((await check('dev-two')).structuredContent).toMatchObject({result:{data:{
      enabled:false,needs_confirmation:false,required_action:null,context_tokens:null,
    }}});
    const member=createUser({username:'guard-member',password:'isolated-password'}).id;
    setProjectToolAccess({projectId:'p',userId:member,canSession:true,canTerminal:false,sessionClients:['claude'],grantedBy:owner});
    tab('guard-source',member);
    const restricted=await clients.connect('guard-source');
    const denied=await restricted.callTool({name:'platform_api',arguments:{...example,path_params:{id:'different-project'},request_id:'guard-denied'}});
    expect(denied.structuredContent).toMatchObject({result:{status:'rejected',status_code:404}});
    expect(submit).not.toHaveBeenCalled();
  } finally {await clients.close();}
});

it('publishes MCP tools without regex lookaround and keeps environment IDs path-safe', async () => {
  const clients = mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client = await clients.connect('dev-one');
    const {tools} = await client.listTools();
    // A single unsupported pattern rejects the whole Responses request before any tool is called.
    function checkPatterns(value: unknown, path: string) {
      if (!value || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value)) {
        if (key === 'pattern' && typeof child === 'string') expect(child, path).not.toMatch(/\(\?<?[!=]/);
        else checkPatterns(child, path + '.' + key);
      }
    }
    for (const tool of tools) checkPatterns(tool.inputSchema, tool.name);
    const listed = tools.find(tool => tool.name === 'agents')!.inputSchema;
    const detail = await client.callTool({name:'platform_api', arguments:{
      action:'describe_tool', tool:'agents', tool_action:'switch_environment',
    }});
    const full = detail.structuredContent!.inputSchema as typeof listed;
    const validator = new AjvJsonSchemaValidator();
    const validators = [listed, full].map(schema => validator.getValidator(schema));
    const args = {action:'switch_environment', tab_id:'dev-two', request_id:'validate', expected_native_id:'native'};
    for (const environment_id of ['a', '.a', '..a', '...', 'provider:key.one', 'a'.repeat(256)]) {
      for (const check of validators) expect(check({...args, environment_id}).valid, environment_id).toBe(true);
    }
    for (const environment_id of ['', '.', '..', 'a/b', 'a\\b', 'a?b', 'a#b', '%2e', 'a b', 'a\n', '\x00', '\x7f', 'a'.repeat(257)]) {
      const input = {...args, environment_id};
      for (const check of validators) expect(check(input).valid, environment_id).toBe(false);
      expect(await client.callTool({name:'agents', arguments:input})).toMatchObject({
        isError:true, structuredContent:{status_code:400, fields:['environment_id']},
      });
    }
  } finally { await clients.close(); }
});

it('lists compact signatures and defers action rules without weakening direct calls', async () => {
  const clients = mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client = await clients.connect('dev-one');
    const {tools} = await client.listTools();
    const validator = new AjvJsonSchemaValidator();
    const api = (args:Record<string,unknown>) => client.callTool({name:'platform_api', arguments:args});
    let detailedBytes = 0;
    for (const {name:tool,inputSchema} of tools) {
      const full = (await api({action:'describe_tool',tool})).structuredContent!;
      const schema = full.inputSchema as typeof inputSchema;
      detailedBytes += Buffer.byteLength(JSON.stringify(schema));
      expect(schema.dependencies,tool).toHaveProperty('action.oneOf');
      expect.soft(inputSchema,tool).not.toHaveProperty('dependencies');
      expect(inputSchema.required,tool).toEqual(schema.required);
      expect(Object.keys(inputSchema.properties!),tool).toEqual(Object.keys(schema.properties!));
      const check = validator.getValidator(inputSchema);
      const actions = (schema.properties!.action as {enum:string[]}).enum;
      for (const tool_action of actions) {
        const detail = (await api({action:'describe_tool',tool,tool_action,select:['example','via']})).structuredContent!;
        expect(check(detail.example).valid,tool+'.'+tool_action).toBe(true);
        expect(detail.via).toBe('direct');
      }
    }
    const bytes = Buffer.byteLength(JSON.stringify(tools));
    expect(bytes).toBeLessThan(detailedBytes * 0.55);
    expect((await client.listTools()).tools).toEqual(tools);
    const missing = await client.callTool({name:'agents',arguments:{action:'read'}});
    expect(missing).toMatchObject({isError:true,structuredContent:{status_code:400,fields:['tab_id'],usage:{example:{action:'read',tab_id:expect.any(String)}}}});
    const direct = await client.callTool({name:'agents',arguments:{action:'read',tab_id:'dev-two'}});
    expect(direct.isError).not.toBe(true);
  } finally { await clients.close(); }
});

it('describes every platform tool action with a schema-valid example and keeps invocation restricted', async () => {
  const clients = mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client = await clients.connect('dev-one');
    const api = (args:Record<string,unknown>) => client.callTool({name:'platform_api',arguments:args});
    const tools = (await client.listTools()).tools;
    const validator = new AjvJsonSchemaValidator();
    for (const tool of [...tools.map(t=>t.name),'history','scheduled_tasks']) {
      const full = await api({action:'describe_tool',tool});
      expect(full.isError,tool).not.toBe(true);
      const schema = full.structuredContent!.inputSchema as {properties:{action:{enum:string[]}}};
      const check = validator.getValidator(schema);
      for (const tool_action of schema.properties.action.enum) {
        const detail = await api({action:'describe_tool',tool,tool_action});
        const {example,inputSchema} = detail.structuredContent!;
        const label = tool+'.'+tool_action;
        expect(example,label).toMatchObject({action:tool_action});
        expect(check(example).valid,label).toBe(true);
        expect(validator.getValidator(inputSchema as object)(example).valid,label).toBe(true);
        expect(detail.structuredContent!.via).toBe(['history','scheduled_tasks'].includes(tool) ? 'platform_api.invoke_tool' : 'direct');
        expect((inputSchema as {properties:{action:object}}).properties.action).toEqual({type:'string',const:tool_action});
      }
    }
    for (const {name:tool} of tools) {
      expect((await api({action:'invoke_tool',tool,arguments:{action:'list'}})).isError,tool).toBe(true);
    }
    expect((await api({action:'describe_tool',tool:'memory',tool_action:'__proto__'})).isError).toBe(true);
  } finally { await clients.close(); }
}, 30000);

it('discovers and searches owned agents, archives, notes and nested artifacts across projects via MCP',async()=>{
  const {captureTabConversationMemory}=await import('../src/services/tab-conversation-memory.js');
  const {tabArtifactDirectory}=await import('../src/services/tab-storage.js');
  getDb().prepare("UPDATE projects SET path=path||'/repo'").run();
  const tab_id='different-project';
  const target=manager.getSession(tab_id)!;
  const dir=tabArtifactDirectory(tab_id,true)!;
  await mkdir(join(dir,'reports'));
  await writeFile(join(dir,'reports','atlas.bin'),Buffer.from([0,255]));
  await symlink(config.dbPath,join(dir,'link'));
  const dialogue=vi.spyOn(history,'readConversation').mockImplementation(async session=>({
    available:true,generation:'fixture',has_more:false,reset:false,statistics:[],metadata:null,cache_drops:[],
    messages:[{id:'a'.repeat(32),role:'user',text:`atlas ${session.id}`,timestamp:null}],
  }));
  await captureTabConversationMemory(sessionAgentContext(target));
  getDb().prepare("UPDATE sessions SET native_session_id='new-conversation' WHERE id=?").run(tab_id);
  const clients=mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const source=await clients.connect('dev-two');
    const peer=await clients.connect(tab_id);
    const request=async(args:object)=>(await source.callTool({name:'platform_api',arguments:{action:'invoke_tool',tool:'history',arguments:args}})).structuredContent as any;
    const describe=await source.callTool({name:'platform_api',arguments:{action:'describe_tool',tool:'history',tool_action:'global'}});
    expect(describe.structuredContent?.example).toMatchObject({action:'global',query:expect.any(String)});
    const replace=async(request_id:string,base_revision:number,notes:string)=>(await peer.callTool({name:'memory',arguments:{action:'replace_working',request_id,base_revision,notes}})).structuredContent;
    const catalog=await app.inject({url:base+'/apis',headers:header('dev-two'),query:{q:'全局搜索'}});
    expect(catalog.json().endpoints).toContainEqual(expect.objectContaining({endpoint_id:'GET '+base+'/memory/global'}));
    for (const [action,q] of [['find','查找之前上传的截图'],['file','读取历史附件']]) {
      const task=await app.inject({url:base+'/apis',headers:header('dev-two'),query:{q}});
      expect(task.json().endpoints).toContainEqual(expect.objectContaining({endpoint_id:'GET '+base+'/memory/'+action}));
      const described=await source.callTool({name:'platform_api',arguments:{action:'describe_tool',tool:'history',tool_action:action}});
      expect(described.structuredContent?.example).toMatchObject({action});
    }
    const instructions=async()=>JSON.stringify(await sessionPlatformTools(manager.getSession(tab_id)!));
    const saved=await replace('save',0,'atlas notes');
    expect(await instructions()).toContain('atlas notes');
    expect(saved).toMatchObject({result:{revision:1,status:'saved'}});
    expect(await replace('save',0,'atlas notes')).toEqual(saved);
    expect(await replace('stale',0,'outdated')).toMatchObject({result:{status:'rejected'}});
    expect((await source.callTool({name:'memory',arguments:{action:'working',tab_id}})).structuredContent).toEqual({revision:1,notes:'atlas notes'});
    const added=await peer.callTool({name:'memory',arguments:{action:'add',scope:'private-project',request_id:'atlas',item_id:'atlas',title:'atlas',description:'test',content:'atlas content',reason:'test'}});
    expect(added.isError).toBeFalsy();
    const result=await request({action:'global',query:'atlas'});
    expect(result.results).toEqual(expect.arrayContaining(['user','working','artifact'].map(kind=>expect.objectContaining({kind,tab_id}))));
    expect(result.results).toContainEqual(expect.objectContaining({scope:'private-project',project_id:'q',id:'atlas'}));
    expect(JSON.stringify(result)).not.toContain('different-owner');
    expect(dialogue.mock.calls.map(([s])=>s.id)).not.toContain('different-owner');
    const hit=result.results.find((r:any)=>r.tab_id===tab_id && r.kind==='user').hit;
    expect(await request({action:'context',hit})).toMatchObject({rows:[{text:'atlas different-project'}]});
    const archive=await request({action:'search',query:'atlas',tab_id});
    expect(await request({action:'read',tab_id,message_id:archive.messages[0].id})).toMatchObject({text:'atlas different-project'});
    expect(await request({action:'artifacts',tab_id,directory:'reports'})).toMatchObject({files:[{path:'reports/atlas.bin'}]});
    expect(await request({action:'artifact',tab_id,path:'reports/atlas.bin',encoding:'base64'})).toMatchObject({content:'AP8=',next_offset:null});
    expect(await request({action:'artifact',tab_id,path:'../link'})).toMatchObject({status_code:400});
    expect(await request({action:'artifact',tab_id,path:'link'})).toMatchObject({status_code:404});
    for (const args of [{action:'artifacts'},{action:'search'},{action:'global',query:'atlas'}])
      expect(await request({...args,tab_id:'different-owner'})).toMatchObject({status_code:404});
    dialogue.mockRejectedValueOnce(new Error('native unavailable'));
    expect(await request({action:'global',query:'atlas',category:'dialogue',tab_id})).toMatchObject({
      results:[{kind:'archive',message_id:archive.messages[0].id}],more:[{partial:expect.any(String)}]});
    expect(await replace('clear',1,'')).toMatchObject({result:{revision:2}});
    expect(await instructions()).not.toContain('atlas notes');
    getDb().prepare("UPDATE sessions SET private_knowledge_state='isolated' WHERE id='dev-two'").run();
    await expect(request({action:'global',query:'atlas'})).rejects.toThrow(/凭据无效/);
    expect(agentDocsLaunch(manager.getSession('dev-two')!)).toBeUndefined();
  } finally {await clients.close();}
});

it('wakes on structured progress and a chosen dependency, then records a single final wake and review',async()=>{
  const submit=vi.spyOn(getAgent('claude').input,'submit').mockResolvedValue(true);
  vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
  const post=async(id:string,path:string,payload:object)=>(await app.inject({method:'POST',url:base+path,headers:header(id),payload})).json().result;
  vi.spyOn(history,'readConversation').mockResolvedValue({available:true,generation:'fixture',has_more:false,reset:false,
    statistics:[],metadata:null,cache_drops:[],messages:[{id:'b'.repeat(32),role:'user',text:'Please validate',timestamp:null}]});
  const {batch_id}=await post('test','/batches',{request_id:'open'});
  const path='/batches/'+batch_id;
  const read=async()=>(await app.inject({url:base+path,headers:header('test')})).json();
  const {results}=await post('test','/messages',{batch_id,request_id:'assign',target_tab_ids:['dev-one','dev-two'],intent:'task',text:'Verify'});
  submit.mockClear();
  const seal=(request_id:string,wake_when:object)=>post('test',path+'/seal',{request_id,wake_when});
  expect(await seal('invalid',{event:'dependencies',message_ids:['foreign']})).toMatchObject({status:'rejected'});
  await seal('partial',{event:'evidence'});
  const delivery={status:'ready',version:'v2',evidence:'42 passed'};
  const reply=(i:number,intent:string)=>post(results[i].tab_id,'/messages',{request_id:intent+i,reply_to:results[i].message_id,intent,text:'verified',delivery});
  await reply(0,'progress');
  expect(await read()).toMatchObject({milestone_status:'submitted',wake_status:'waiting',tasks:[{progress:{delivery}},{}]});
  await seal('same-evidence',{event:'evidence'});
  expect(submit).toHaveBeenCalledTimes(1);
  await seal('deps',{event:'dependencies',message_ids:[results[0].message_id]});
  const first=await reply(0,'result');
  await reply(0,'result');
  expect(submit).toHaveBeenCalledTimes(2);
  await reply(1,'result');
  expect(submit).toHaveBeenCalledTimes(3);
  const review={request_id:'review',message_id:first.results[0].message_id,verdict:'accepted',evidence:'independent check'};
  expect(await post('test',path+'/review',review)).toMatchObject({status:'saved'});
  expect(await post('test',path+'/review',{...review,request_id:'again'})).toMatchObject({status:'rejected'});
  expect(await read()).toMatchObject({wake_reason:'complete',tasks:[{delivery,acceptance:'accepted',meter:{elapsed_ms:expect.any(Number)}},{}]});
  expect((await app.inject({url:base+'/meter',headers:header('test')})).json()).toMatchObject({recent:[{verdict:'accepted'}]});
  const clients=mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client=await clients.connect('test');
    const feedback=(args:object)=>client.callTool({name:'memory',arguments:{scope:'project',item_id:'rule',reason:'checked',...args}});
    expect((await feedback({action:'add',title:'check',description:'verification',content:'verify',request_id:'write'})).isError).toBeFalsy();
    const use={action:'use',outcome:'passed',base_revision:1,request_id:'parent'};
    expect((await feedback(use)).structuredContent).toMatchObject({feedback:{independent_passes:1}});
    const result={...use,request_id:'child',result_message_id:review.message_id};
    expect((await feedback(result)).structuredContent).toMatchObject({feedback:{independent_passes:1}});
    expect((await feedback({...result,request_id:'bad',outcome:'failed'})).structuredContent).toMatchObject({status_code:409});
  } finally {await clients.close();}
});

it('continues a global scan across empty pages and opens public matches on every registered session engine',async()=>{
  const engines=agentDescriptors().map(({id})=>id);
  for (const agent of engines) tab('lookup-'+agent,owner,'q',agent);
  for (let i=0;i<25;i++) tab('empty-'+i,owner,'q');
  const headers=header('dev-one');
  const get=async(path:string,query:Record<string,string>)=>app.inject({url:base+'/memory/'+path,headers,query});
  const named={q:'lookup',category:'agents',project_id:'q'};
  const first=(await get('global',named)).json();
  expect(first).toMatchObject({results:[],next_cursor:expect.any(String)});
  const next=(await get('global',{...named,cursor:first.next_cursor})).json();
  expect(next.results.map((r:{tab_id:string})=>r.tab_id).sort()).toEqual(engines.map(id=>'lookup-'+id).sort());
  expect((await get('global',{...named,q:'changed',cursor:first.next_cursor})).statusCode).toBe(400);
  vi.spyOn(history,'readConversation').mockResolvedValue({available:true,generation:'fixture',has_more:false,reset:false,
    statistics:[],metadata:null,cache_drops:[],messages:Array.from({length:8},(_,i)=>({id:String(i).repeat(32),role:'user' as const,text:`lookup ${i}`,timestamp:null}))});
  for (const engine of engines) {
    const args={q:'lookup',category:'dialogue',tab_id:'lookup-'+engine};
    const part=(await get('global',args)).json();
    expect(part.results,engine).toHaveLength(6);
    const rest=(await get('global',{...args,cursor:part.more[0].cursor})).json();
    const rows=[...part.results,...rest.results];
    expect(new Set(rows.map(row=>row.text)).size,engine).toBe(8);
    expect((await get('context',{hit:rows[7].hit})).json().rows,engine).toContainEqual(expect.objectContaining({text:rows[7].text}));
  }
});

it('blocks files and meter independently and discards results after ownership changes during retrieval',async()=>{
  const member=createUser({username:'limited-meter',password:'isolated-password'}).id;
  setProjectToolAccess({projectId:'p',userId:member,canSession:true,canTerminal:false,sessionClients:['claude'],grantedBy:owner});
  tab('limited',member);
  getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='test'").run(member);
  const headers=header('limited');
  const get=(path:string)=>app.inject({url:base+path,headers});
  saveFeatureLimits('user_id',member,{usage:'none',files:'none'});
  expect((await get('/meter')).statusCode).toBe(403);
  expect((await get('/memory/artifacts?tab_id=test')).statusCode).toBe(403);
  expect((await get('/memory/file?hit=invalid')).statusCode).toBe(403);
  expect((await get('/memory/find?category=attachments&q=fixture')).statusCode).toBe(403);
  vi.spyOn(history,'readConversation').mockImplementation(async()=>{
    getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='test'").run(other);
    return {available:true,generation:'fixture',has_more:false,reset:false,statistics:[],metadata:null,cache_drops:[],
      messages:[{id:'c'.repeat(32),role:'user',text:'fixture contents',timestamp:null}]};
  });
  const response=await get('/memory/global?tab_id=test&q=fixture&category=dialogue');
  expect(response.statusCode).toBe(403);
  expect(response.body).not.toContain('fixture contents');
});

it('recovers budget notifications after restart without replaying an uncertain delivery',async()=>{
  const submit=vi.spyOn(getAgent('claude').input,'submit').mockResolvedValue(true);
  vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
  const post=async(path:string,payload:object)=>(await app.inject({method:'POST',url:base+path,headers:header('test'),payload})).json().result;
  const {batch_id}=await post('/batches',{request_id:'open',timeout_seconds:120});
  const path='/batches/'+batch_id;
  const read=async()=>(await app.inject({url:base+path,headers:header('test')})).json();
  await post('/messages',{batch_id,request_id:'assign',target_tab_ids:['dev-two'],intent:'task',text:'Verify'});
  await post(path+'/seal',{request_id:'seal',wake_when:{event:'budget',remaining_seconds:20}});
  expect(await read()).toMatchObject({milestone_status:'waiting'});
  submit.mockClear();
  await app.close();
  getDb().prepare('UPDATE agent_docs_batches SET milestone_at=? WHERE id=?').run(Date.now()-10,batch_id);
  app=await testApp();
  await expect.poll(async()=>(await read()).milestone_status).toBe('submitted');
  expect(submit).toHaveBeenCalledTimes(1);
  await app.close();
  getDb().prepare("UPDATE agent_docs_batches SET milestone_status='submitting' WHERE id=?").run(batch_id);
  app=await testApp();
  expect(await read()).toMatchObject({milestone_status:'unknown',wake_status:'waiting'});
  await post(path+'/seal',{request_id:'recheck',wake_when:{event:'budget',remaining_seconds:20}});
  expect(await read()).toMatchObject({milestone_status:'unknown'});
  expect(submit).toHaveBeenCalledTimes(1);
});

it('skips transient add and update, protects explicit requests from dreams',async()=>{
  const url=base+'/knowledge/project/revisions';
  const post=(base_revision:number,retention:string)=>app.inject({method:'POST',url,headers:header('dev-one'),payload:{
    operation:'write',kind:'memory',item_id:'decision',title:'用例',description:'用例',content:'单次检查',reason:'fixture',
    request_id:retention+base_revision,base_revision,retention}});
  expect((await post(0,'skip')).json()).toEqual({skipped:true});
  expect((await post(0,'requested')).json()).toMatchObject({item:{revision:1}});
  expect((await post(1,'skip')).json()).toEqual({skipped:true});
  expect((await app.inject({url:base+'/knowledge/dreams?scope=project',headers:header('dev-one')})).json().inventory.memories).toBe(0);
});

it('finds current and earlier messages locally, ranks exact above fuzzy and only expands scope on request', async () => {
  const { captureTabConversationMemory } = await import('../src/services/tab-conversation-memory.js');
  const read = vi.spyOn(history, 'readConversation').mockImplementation(async (session) => ({
    available: true,
    generation: 'fixture',
    has_more: false,
    reset: false,
    statistics: [],
    metadata: null,
    cache_drops: [],
    messages: [{ id: 'a'.repeat(32), role: 'user', text: `缓存 命中 ${session.id}`, timestamp: null }],
  }));
  await captureTabConversationMemory(sessionAgentContext(manager.getSession('dev-one')!));
  getDb().prepare("UPDATE sessions SET native_session_id='new-conversation' WHERE id='dev-one'").run();
  const headers = header('dev-one');
  read.mockClear();
  read.mockResolvedValueOnce({
    available: true,
    generation: 'fixture',
    has_more: false,
    reset: false,
    statistics: [],
    metadata: null,
    cache_drops: [],
    messages: [{ id: 'b'.repeat(32), role: 'user', text: '缓慢存储 内容命中', timestamp: null }],
  });
  const get = async (query: Record<string, string>) => app.inject({ url: base + '/memory/find', headers, query });
  const res = await get({ q: '缓存 命中' });
  expect(res.statusCode).toBe(200);
  expect(res.json()).toMatchObject({
    scanned: 1,
    results: [{ text: '缓存 命中 dev-one' }, { text: '缓慢存储 内容命中' }],
    complete: true,
  });
  expect(read.mock.calls.map(([s]) => s.id)).toEqual(['dev-one']);
  expect((await get({ q: '缓存', tab_id: 'dev-two' })).statusCode).toBe(400);
  const global = await app.inject({
    url: base + '/memory/global',
    headers,
    query: { q: '缓存', category: 'dialogue' },
  });
  expect(global.json().results).toContainEqual(expect.objectContaining({ tab_id: 'different-project' }));
  expect(global.body).not.toContain('different-owner');
});

it('retrieves sent screenshots and generated pictures by name before and after switching, with file permissions', async () => {
  const { captureTabConversationMemory } = await import('../src/services/tab-conversation-memory.js');
  const { tabFileDirectory } = await import('../src/services/tab-storage.js');
  getDb().prepare("UPDATE projects SET path=path||'/repo'").run();
  const tabId = 'dev-two';
  const upload = join(tabFileDirectory(tabId, 'attachments', true), 'paste-uuid.png');
  const output = join(tabFileDirectory(tabId, 'artifacts', true), 'generated-image-digest.png');
  await writeFile(upload, 'input');
  await writeFile(output, 'output');
  const fixture = {
    available: true,
    generation: 'fixture',
    has_more: false,
    reset: false,
    statistics: [],
    metadata: null,
    cache_drops: [],
  };
  const read = vi.spyOn(history, 'readConversation').mockResolvedValue({
    ...fixture,
    messages: [
      {
        id: 'a'.repeat(32),
        role: 'user',
        text: '看看这张图',
        timestamp: null,
        attachments: [{ kind: 'image', name: '鲸鱼截图.png', path: upload }],
      },
      {
        id: 'b'.repeat(32),
        role: 'assistant',
        phase: 'commentary',
        text: '',
        timestamp: null,
        generated_image: { name: '鲸鱼海报.png', path: output },
      },
    ],
  });
  const clients = mcpClients(await app.listen({ host: '127.0.0.1', port: 0 }));
  try {
    const local = await clients.connect(tabId),
      peer = await clients.connect('dev-one');
    const invoke = async (args: object, client = local) =>
      (
        await client.callTool({
          name: 'platform_api',
          arguments: { action: 'invoke_tool', tool: 'history', arguments: args },
        })
      ).structuredContent as any;
    for (const archive of [false, true]) {
      if (archive) {
        await captureTabConversationMemory(sessionAgentContext(manager.getSession(tabId)!));
        read.mockResolvedValue({ ...fixture, messages: [] });
        // In-place compaction can leave only the archive with the original upload.
        expect(await invoke({ action: 'find', query: '鲸鱼截图' })).toMatchObject({
          results: [{ files: [{ name: '鲸鱼截图.png' }] }],
        });
        getDb().prepare("UPDATE sessions SET native_session_id='next' WHERE id=?").run(tabId);
      }
      const result = await invoke({ action: 'find', query: '鲸鱼截图' });
      expect(result).toMatchObject({ results: [{ tab_id: tabId, files: [{ name: '鲸鱼截图.png', kind: 'image' }] }] });
      const hit = result.results[0].hit;
      expect(await invoke({ action: 'file', hit, encoding: 'base64' }, peer)).toMatchObject({
        content: Buffer.from('input').toString('base64'),
      });
      expect(await invoke({ action: 'file', hit, index: 3 })).toMatchObject({ status_code: 404 });
      expect(await invoke({ action: 'file', hit, path: '../private' })).toMatchObject({ status_code: 400 });
      if (archive) {
        read.mockRejectedValueOnce(Error('unavailable'));
        expect(await invoke({ action: 'find', category: 'attachments', query: '鲸鱼截图' })).toMatchObject({
          complete: false,
          results: [{ files: [{ name: '鲸鱼截图.png' }], hit: expect.any(String) }],
        });
      }
      const image = await invoke({ action: 'global', query: '鲸鱼海报', tab_id: tabId }, peer);
      expect(image.results[0].files[0].name).toBe('鲸鱼海报.png');
      expect(await invoke({ action: 'file', hit: image.results[0].hit, encoding: 'base64' })).toMatchObject({
        content: Buffer.from('output').toString('base64'),
      });
      expect(
        (await invoke({ action: 'context', hit })).rows.some((r: any) => r.files?.[0]?.name === '鲸鱼截图.png'),
      ).toBe(true);
      if (archive) {
        getDb().prepare('UPDATE sessions SET created_by_user_id=? WHERE id=?').run(other, tabId);
        expect(await invoke({ action: 'file', hit }, peer)).toMatchObject({ status_code: 404 });
      }
    }
  } finally {
    await clients.close();
  }
});

it('returns the question and final together from either side of a turn across native and archive pages', async () => {
  const { captureTabConversationMemory, warmTabHistory } = await import('../src/services/tab-conversation-memory.js');
  const tabId = 'dev-one',
    headers = header(tabId);
  const messages = Array.from({ length: 125 }, (_, i) => ({
    id: i.toString(16).padStart(32, '0'),
    timestamp: null,
    turn_id: i < 123 ? 'one' : 'two',
    role: i === 0 || i === 123 ? ('user' as const) : ('assistant' as const),
    phase: i === 122 || i === 124 ? ('final' as const) : ('commentary' as const),
    text:
      i === 0
        ? '共同词 询问山峰'
        : i === 122
          ? '共同词 结论海拔'
          : i === 123
            ? '另一个问题'
            : i === 124
              ? '另一条结果'
              : `进展 ${i}`,
  }));
  const fixture = {
    available: true,
    generation: 'fixture',
    has_more: false,
    reset: false,
    statistics: [],
    metadata: null,
    cache_drops: [],
  };
  const reader = vi
    .spyOn(history, 'readConversation')
    .mockImplementation(async (_session, options) =>
      options?.before
        ? { ...fixture, messages: messages.slice(0, 45) }
        : { ...fixture, messages: messages.slice(45), has_more: true },
    );
  const find = async (q: string) => (await app.inject({ url: base + '/memory/find', query: { q }, headers })).json();
  for (const stage of ['native', 'cold', 'warm']) {
    if (stage === 'cold') {
      await captureTabConversationMemory(sessionAgentContext(manager.getSession(tabId)!));
      // Both sources include this turn before in-place compaction removes it.
      expect(await find('共同词')).toMatchObject({ complete: true, results: [{ kind: 'final' }] });
      getDb().prepare("UPDATE sessions SET native_session_id='after-switch' WHERE id=?").run(tabId);
      reader.mockResolvedValue({
        ...fixture,
        messages: [{ id: 'f'.repeat(32), role: 'user', timestamp: null, text: '未答复请求' }],
      });
    }
    if (stage === 'warm') await warmTabHistory(tabId);
    for (const q of ['from:me 询问山峰', 'from:ai 结论海拔', '共同词', '"进展 65"']) {
      const result = await find(q);
      expect(result, stage + q).toMatchObject({
        complete: true,
        results: [{ turn: { question: { text: messages[0].text }, answer: { text: messages[122].text } } }],
      });
      const hit = result.results[0].turn.answer.hit;
      expect((await app.inject({ url: base + '/memory/context', query: { hit }, headers })).json().rows).toContainEqual(
        expect.objectContaining({ text: messages[122].text }),
      );
    }
  }
  expect((await find('未答复请求')).results[0].turn.answer).toBeNull();
});

it('keeps an older precise match ahead of a page of newer fuzzy hits and can resume without loss', async () => {
  const { captureTabConversationMemory } = await import('../src/services/tab-conversation-memory.js');
  const fixture = {
    available: true,
    generation: 'fixture',
    has_more: false,
    reset: false,
    statistics: [],
    metadata: null,
    cache_drops: [],
  };
  const reader = vi
    .spyOn(history, 'readConversation')
    .mockResolvedValue({
      ...fixture,
      messages: [{ id: 'a'.repeat(32), role: 'user', text: '缓存原话', timestamp: null }],
    });
  await captureTabConversationMemory(sessionAgentContext(manager.getSession('dev-one')!));
  getDb().prepare("UPDATE sessions SET native_session_id='newer' WHERE id='dev-one'").run();
  const headers = header('dev-one');
  reader.mockResolvedValue({
    ...fixture,
    messages: Array.from({ length: 16 }, (_, i) => ({
      id: i.toString(16).repeat(32),
      role: 'user' as const,
      text: '缓慢存储 ' + i,
      timestamp: null,
    })),
  });
  const find = async (cursor?: string) =>
    (await app.inject({ url: base + '/memory/find', query: { q: '缓存', ...(cursor && { cursor }) }, headers })).json();
  const first = await find();
  expect(first.results[0].text).toBe('缓存原话');
  const next = await find(first.more[0].cursor);
  expect(next.complete).toBe(true);
  expect(new Set([...first.results, ...next.results].map((item) => item.text)).size).toBe(17);
});

it('reuses authorized journal pages across searches and refreshes them after an append in WAL mode', async () => {
  const { Journal, homeFor } = await import('../src/services/agents/stdio/history.js');
  const engine = getAgent('freehand');
  const id = 'journal-search',
    native = '0e982382-6be3-4810-b135-9fc33826aea8';
  tab(id, owner, 'p', 'freehand');
  getDb().prepare("UPDATE sessions SET native_session_id=?,agent_environment_id='fixture' WHERE id=?").run(native, id);
  const log = new Journal(homeFor('freehand', native), true);
  try {
    log.bind({ owner, remote: 'fixture', model: 'fixture', environment: 'fixture' });
    log.save({ id: 'a'.repeat(32), text: '第一次查询', timestamp: null, role: 'user' });
    const read = vi.spyOn(engine.history, 'read');
    const { search } = await import('../src/routes/history-search.js');
    const session = manager.getSession(id)!;
    const find = (query: string) => search(session, false, { query }, (_id, _native, rows) => rows, true);
    expect(await find('第一次')).toMatchObject({ rows: [{ text: '第一次查询' }] });
    expect(await find('查询')).toMatchObject({ rows: [{ text: '第一次查询' }] });
    expect(read).toHaveBeenCalledTimes(1);
    log.save({ id: 'b'.repeat(32), text: '新答复', timestamp: null, role: 'assistant', phase: 'final',
      content_blocks:[{type:'thinking',index:0,text:'private reasoning'}] });
    expect((await find('private reasoning'))?.rows).toEqual([]);
    expect(await find('答复')).toMatchObject({ rows: [{ text: '新答复' }] });
    await expect(
      search({ ...session, created_by_user_id: other }, false, { query: '查询' }, (_id, _native, rows) => rows, true),
    ).rejects.toThrow(/归属/);
  } finally {
    log.close();
  }
});

it('starts the full authorized dialogue batch and its archives without waiting on slower native readers', async () => {
  const archives = await import('../src/services/tab-conversation-memory.js');
  const previous = vi.spyOn(archives, 'searchPrevious');
  for (let i = 0; i < 24; i++) tab('parallel-' + i, owner, 'q');
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const read = vi.spyOn(history, 'readConversation').mockImplementation(async () => {
    await gate;
    return {
      available: true,
      generation: 'fixture',
      has_more: false,
      reset: false,
      statistics: [],
      metadata: null,
      cache_drops: [],
      messages: [],
    };
  });
  const request = app
    .inject({
      url: base + '/memory/global',
      headers: header('dev-one'),
      query: { project_id: 'q', q: '并行', category: 'dialogue' },
    })
    .then((r) => r.json());
  try {
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledTimes(4);
      expect(previous).toHaveBeenCalledTimes(24);
    });
    // Ordinary routes must still succeed while every search slot is held.
    expect((await app.inject({ url: base + '/projects', headers: header('dev-one') })).statusCode).toBe(200);
  } finally {
    resume();
    await request;
  }
  expect(read).toHaveBeenCalledTimes(24);
  expect(await request).toMatchObject({ scanned: 24, next_cursor: expect.any(String) });
});

it('rechecks every owner after concurrent reads before returning any result', async () => {
  tab('transfer-a', owner, 'q');
  tab('transfer-b', owner, 'q');
  vi.spyOn(history, 'readConversation').mockImplementation(async (session) => {
    if (session.id === 'transfer-a')
      getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='transfer-b'").run(other);
    return {
      available: true,
      generation: 'fixture',
      has_more: false,
      reset: false,
      statistics: [],
      metadata: null,
      cache_drops: [],
      messages: [{ id: 'a'.repeat(32), role: 'user', timestamp: null, text: 'restricted phrase' }],
    };
  });
  const response = await app.inject({
    url: base + '/memory/global',
    headers: header('dev-one'),
    query: { project_id: 'q', q: 'restricted', category: 'dialogue' },
  });
  expect(response.statusCode).toBe(403);
  expect(response.body).not.toContain('restricted phrase');
});

it('keeps the original revision on replay of a pre-upgrade report', async () => {
  const url = base + '/feedback';
  const headers = header('dev-one');
  const send = async () => (await app.inject({method:'POST',url,headers,payload:{request_id:'legacy',entry:feedbackEntry}})).json().record;
  const first = await send();
  const path = join(dirname(config.dbPath),'agent-feedback',first.filename);
  await writeFile(path,(await readFile(path,'utf8')).replace('\n> 原始结果 已解决',''));
  const legacy = (await app.inject({url:url+'/'+first.id,headers})).json().record;
  expect(legacy.state).toBe('resolved');
  expect(legacy.revision).not.toBe(first.revision);
  expect(await send()).toEqual(legacy);
});

it('uses the actual outcome even when the report quotes a previous verdict', async () => {
  for (const outcome of ['blocked','unverified','resolved']) {
    const entry = {...feedbackEntry, outcome, attempts:'Previous report\n\n**已解决**\n\nretrying',
      verification:'Quoted output\n\n**受阻**\n\nend'};
    const result = await app.inject({method:'POST',url:base+'/feedback',headers:header('dev-one'),payload:{request_id:outcome,entry}});
    expect(result.json().record.state).toBe(outcome === 'resolved' ? 'resolved' : 'open');
  }
});

it('keeps quoted verdicts separate, pages open records, and retries an expanded report with review', async () => {
  const url = base + '/feedback';
  const headers = header('dev-one');
  const write = async (payload: object) => (await app.inject({method:'POST',url,headers,payload})).json();
  const {record} = await write({...scrollbarClue,evidence:'## 改进复验\n\n**已解决**\n\n引用旧输出'});
  expect(record.state).toBe('open');
  expect((await write({request_id:'closed',entry:feedbackEntry})).record.state).toBe('resolved');
  const query = {state:'open',limit:'1'};
  const page = (await app.inject({url,headers,query})).json();
  expect(page).toEqual({records:[],next_before:expect.any(Number)});
  expect((await app.inject({url,headers,query:{...query,before:String(page.next_before)}})).json())
    .toMatchObject({records:[{id:record.id}],next_before:null});
  const edit = {record_id:record.id,base_revision:record.revision,entry:feedbackEntry,
    review:{change:'Added fixture',status:'pending',evidence:'Waiting for build'}};
  const result = await write(edit);
  expect(result.record).toMatchObject({state:'open',last_review:'pending'});
  expect(await write(edit)).toEqual(result);
  expect((await app.inject({method:'POST',url,headers,payload:{...edit,base_revision:'0'.repeat(64)}})).statusCode).toBe(409);
  const content = (await app.inject({url:url+'/'+record.id,headers})).json().content;
  expect(content.match(/Waiting for build/g)).toHaveLength(1);
  expect(content).not.toContain('引用旧输出');
});

it('records reusable tool outcomes by revision, verifies a clue and schedules a bounded follow-up over MCP', async () => {
  const clients = mcpClients(await app.listen({host:'127.0.0.1',port:0}));
  try {
    const client = await clients.connect('dev-one');
    const call = async (name:string, args:object) => (await client.callTool({name,arguments:{...args}})).structuredContent!;
    const knowledge = {scope:'project',item_id:'check-preview'};
    const tool = {...knowledge,title:'Check preview',description:'Preview regression',reason:'Verified locally',
      content:'Run in a fixture.\n```python\nprint(42)\n```\nExpect 42.'};
    expect(await call('skill',{action:'create',request_id:'create-tool',...tool})).toMatchObject({item:{revision:1}});
    const use = {action:'use',...knowledge,base_revision:1,request_id:'used-tool',reason:'missing platform flag',outcome:'failed'};
    for (let i=0;i<2;i++) expect(await call('skill',use)).toMatchObject({feedback:{revision:1,independent_passes:0}});
    expect(await call('skill',{...use,outcome:'passed'})).toMatchObject({status_code:409});
    const read = {action:'read',...knowledge};
    const results = {events:1,counts:{failed:1},disputed:true};
    expect(await call('skill',read)).toMatchObject({item:{effectiveness:results}});
    expect(JSON.stringify(await call('skill',read))).not.toContain(use.reason);
    expect(await call('skill',{action:'update',...tool,base_revision:1,request_id:'fix-tool',content:'Check platform flag first.\n'+tool.content})).toMatchObject({item:{revision:2}});
    expect(await call('skill',{...use,request_id:'stale-tool'})).toMatchObject({status_code:409});
    expect(await call('skill',{...read,history:true})).toMatchObject({history:[{revision:2},{revision:1,effectiveness:results,signals:[{reason:use.reason}]}]});
    expect(await call('skill',read)).not.toHaveProperty('item.effectiveness');
    expect(await call('memory',{...tool,action:'add',content:'Remember the flag.',request_id:'memory'})).toMatchObject({item:{revision:1}});
    expect(await call('memory',{...use,request_id:'try-memory',outcome:'adopted'})).toHaveProperty('feedback');
    expect(await call('memory',read)).toMatchObject({item:{effectiveness:{counts:{adopted:1},disputed:false}}});

    const resolved={action:'record',...scrollbarClue,review:{change:'preview-check v2',status:'passed',evidence:'3 views passed'}};
    const immediate=await call('feedback',resolved);
    expect(immediate).toMatchObject({record:{last_review:'passed'}});
    expect(await call('feedback',resolved)).toEqual(immediate);
    const clue = await call('feedback',{action:'record',...scrollbarClue,request_id:'new-case'});
    const record = clue.record as {id:string;revision:string};
    const review = {change:'check-preview v2',status:'passed',evidence:'fixture output 42'};
    const verify = {action:'verify',record_id:record.id,base_revision:record.revision,review};
    const checked = await call('feedback',verify);
    expect(checked).toMatchObject({record:{id:record.id,last_review:'passed'}});
    expect(await call('feedback',verify)).toEqual(checked);
    expect(await call('feedback',{action:'list',state:'open'})).toMatchObject({records:[]});
    expect(await call('feedback',{action:'list',state:'resolved'})).toMatchObject({records:[{id:record.id},{state:'resolved'}]});
    expect(await call('feedback',{...verify,review:{...review,status:'recurred'}})).toMatchObject({status_code:409});
    const newRevision=(checked.record as {revision:string}).revision;
    const retry = {...verify,base_revision:newRevision,review:{...review,status:'recurred',evidence:'narrow screen failed'}};
    const otherClient=await clients.connect('different-owner');
    expect((await otherClient.callTool({name:'feedback',arguments:retry})).structuredContent).toMatchObject({status_code:404});
    expect(await call('feedback',retry)).toMatchObject({record:{last_review:'recurred'}});
    expect(await call('feedback',{action:'list',state:'open'})).toMatchObject({records:[{id:record.id}]});
    const evidence = await call('feedback',{action:'read',record_id:record.id});
    for (const text of [scrollbarClue.evidence,review.evidence,retry.review.evidence]) expect(evidence.content).toContain(text);
    const follow = {action:'follow_up',request_id:'review-again',after_minutes:30,task:{name:'Check again',prompt:'Check narrow view once',missed_policy:'skip'}};
    const schedule = (args:object)=>call('platform_api',{action:'invoke_tool',tool:'scheduled_tasks',arguments:args});
    const start=Date.now();
    const saved=await schedule(follow);
    expect(saved).toMatchObject({state:'settled',result:{status:'saved',task:{schedule_kind:'once',target_session_id:'dev-one',missed_policy:'skip'}}});
    const task=(saved.result as {task:{id:string;next_run_at:string}}).task;
    expect(Date.parse(task.next_run_at)-start).toBeGreaterThanOrEqual(30*60000);
    expect(Date.parse(task.next_run_at)-start).toBeLessThan(32*60000);
    expect(await schedule(follow)).toMatchObject({result:{task}});
    expect(await schedule({...follow,after_minutes:120})).toMatchObject({status_code:409});
    for (const fields of [{after_minutes:0},{after_minutes:1e14},{task:{...follow.task,timezone:'UTC'}},{task:{target_session_id:'dev-two'}},{task_id:'other'}])
      expect(await schedule({...follow,...fields})).toMatchObject({status_code:400});
    expect((await app.inject({url:base+'/scheduled-tasks/'+task.id,headers:header('different-owner')})).statusCode).toBe(404);
    expect(getDb().prepare('SELECT count(*) AS n FROM scheduled_tasks').get()).toEqual({n:1});
    expect(await schedule({...follow,request_id:'later',after_minutes:45000,task:{...follow.task,missed_policy:'latest'}}))
      .toMatchObject({result:{task:{schedule_kind:'once',missed_policy:'latest'}}});
  } finally { await clients.close(); }
});

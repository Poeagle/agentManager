import { agentDocsRoutes } from '../src/routes/agent-docs.js';
import * as channelSession from '../src/services/platform-ai/channel-session.js';
import { installPlatformApiRegistry } from '../src/services/platform-ai/api-registry.js';
import Fastify, { type FastifyInstance } from 'fastify';
import Database from 'better-sqlite3';
import { createCipheriv, createHash, createPrivateKey, randomBytes, sign } from 'crypto';
import { mkdirSync, readFileSync, statSync } from 'fs';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authHook, createSession as createAuthSession, createUser, setProjectToolAccess, userCanUseSessionTool } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { platformAiRoutes } from '../src/routes/platform-ai.js';
import { authRoutes } from '../src/routes/auth.js';
import { getAgentApiContract } from '../src/routes/agent.js';
import { projectRoutes } from '../src/routes/projects.js';
import { sessionRoutes } from '../src/routes/sessions.js';
import { scheduledTaskRoutes } from '../src/routes/scheduled-tasks.js';
import * as manager from '../src/services/session-manager.js';
import * as conversationReader from '../src/services/conversation-reader.js';
import { readAiConfig, updateAiConfig } from '../src/services/platform-ai/config.js';
import { decodeCallback, decryptWechatMessage, getChannel, hmacSignature, saveChannel, xmlText } from '../src/services/platform-ai/channels.js';
import { enqueueNotice, getConversation, receiveMessage, trackTask} from '../src/services/platform-ai/store.js';
import {PlatformAiWorker} from '../src/services/platform-ai/worker.js';
import {scheduleForSender} from '../src/services/agents/scheduling.js';
import { createTestDatabase } from './helpers/database.js';
import * as agents from '../src/services/platform-ai/agents.js';
import { broadcastEphemeral } from '../src/services/event-store.js';
import { programProjectNotices, ProjectNotifications, saveProjectNotification } from '../src/services/platform-ai/project-notifications.js';
import { saveNativeSessionTitle } from '../src/services/native-session-titles.js';

import {capabilityWrites} from '../src/routes/agent-docs-mcp.js';

it('protects channel writes from replay and keeps read-only discovery parallel', () => {
  const mutation = (name:string, action:string, args:object={}) => capabilityWrites(name, {action,...args});
  for (const tool of ['memory','skill']) {
    for (const action of ['grant','revoke']) expect.soft(mutation(tool,action)).toBe(true);
    expect(mutation(tool,'access')).toBe(false);
  }
  expect.soft(mutation('agents','continue_channel_notice')).toBe(true);
  expect(mutation('agents','channel_update')).toBe(true);
  expect.soft(mutation('memory','observe')).toBe(true);
  expect.soft(mutation('memory','dream',{dream_command:{action:'run'}})).toBe(true);
  expect(mutation('memory','dream')).toBe(false);
  expect(mutation('platform_api','discover')).toBe(false);
  expect(mutation('platform_api','describe_tool',{tool:'memory',tool_action:'add'})).toBe(false);
  expect(mutation('platform_api','call',{endpoint_id:'GET /api/tasks'})).toBe(false);
  expect(mutation('platform_api','call',{endpoint_id:'PATCH /api/tasks/:id'})).toBe(true);
  for (const action of ['runs','create']) {
    expect(mutation('platform_api','invoke_tool',{tool:'scheduled_tasks',arguments:{action}})).toBe(action==='create');
  }
});

const providerResponse = (message: Record<string, unknown>) => new Response(JSON.stringify({choices: [{message}]}), {status: 200});
let app: FastifyInstance;
let cleanup: () => void;
let worker: PlatformAiWorker;
let admin: string;
let member: string;
let other: string;
let adminCookie: string;
let cookie: string;
let databaseDir: string;
let nativeTurns: Array<{user: string; assistant: string}>;
let nativeMessages: Array<{role: string; phase: string; text: string; timestamp: string; task_reference?:string}>;
let display: {cursor: number | null; output: string; processState: string; promptType: string | null; cursorReset?: boolean};
let displayRequests: string[];
let executeRequests: Array<{input: string}>;
let inputRequests: Array<{input:string}>;

beforeEach(async () => {
  vi.spyOn(agents, 'detectWorkAgent').mockImplementation(async cli => ({cli_type: cli, label: cli, status:'available',reason:'Test fixture'}));
  vi.spyOn(agents, 'detectWorkAgents').mockResolvedValue([{cli_type:'codex',label:'Codex',status:'available',reason:'Test fixture'},{cli_type:'claude',label:'Claude',status:'unavailable',reason:'Test fixture'}]);
  const database = createTestDatabase();
  cleanup = database.cleanup; databaseDir = database.dir; mkdirSync(join(databaseDir,'project'));
  admin = createUser({username: 'admin', password: 'password1', role: 'admin'}).id;
  member = createUser({username: 'member', password: 'password1'}).id;
  other = createUser({username: 'other', password: 'password1'}).id;
  adminCookie = `agentmanager_session=${createAuthSession(admin)}`;
  cookie = `agentmanager_session=${createAuthSession(member)}`;
  getDb().prepare("INSERT INTO projects (id,name,path,owner_id) VALUES ('p','Project',?,?)").run(join(databaseDir,'project'), member);
  setProjectToolAccess({projectId: 'p', userId: member, canSession: true, canTerminal: true, sessionClients: ['codex','claude'], grantedBy: admin});
  app = Fastify();
  installPlatformApiRegistry(app);
  app.addHook('onRequest', authHook);
  await app.register(agentDocsRoutes, {prefix:'/api'});
  await app.register(projectRoutes, {prefix: '/api'});
  await app.register(sessionRoutes, {prefix: '/api'});
  await app.register(scheduledTaskRoutes, {prefix: '/api'});
  await app.register(platformAiRoutes, {prefix: '/api', runWorker: false});
  display = {cursor: 0, output: '', processState: 'idle', promptType: null};
  nativeTurns = [];
  nativeMessages = [];
  displayRequests = [];
  executeRequests = [];
  inputRequests = [];
  app.get('/api/sessions/:id/completed-turn', async () => ({turns: nativeTurns}));
  app.get('/api/sessions/:id/agent-messages', async () => ({messages:nativeMessages,available:nativeMessages.length>0}));
  app.get<{Params:{id:string};Querystring:{limit?:string}}>('/api/sessions/:id/conversation', async (req, reply) => {
    if (!userCanUseSessionTool(req.user!.id, req.params.id, 'codex', 'session')) return reply.code(404).send({error:'Session not found'});
    const limit=Number(req.query.limit)||40;
    return {messages:nativeMessages.map((message,index)=>({...message,id:createHash('sha256').update(String(index)+JSON.stringify(message)).digest('hex').slice(0,32)})).slice(-limit),
      available:nativeMessages.length>0,generation:'test',has_more:nativeMessages.length>limit,
      interaction:{processState:display.processState,promptType:display.promptType},
      runtime:{state:display.processState==='busy'?'running':display.processState}};
  });
  app.get<{Params: {id: string}}>('/api/sessions/:id/state', async (req, reply) => {
    displayRequests.push(req.url);
    if (!userCanUseSessionTool(req.user!.id, req.params.id, 'codex', 'session')) return reply.code(404).send({error: 'Session not found'});
    return {...display};
  });
  app.post<{Body: {input: string}}>('/api/sessions/:id/execute', async req => {executeRequests.push(req.body);return {status:'completed'};});
  app.post<{Body:{input:string}}>('/api/sessions/:id/input',async req=>{inputRequests.push(req.body);return {status:'submitted'};});
  worker = new PlatformAiWorker(app);
  await app.ready();
});
afterEach(async () => {
  await worker.stop();
  await app.close();
  vi.useRealTimers();
  vi.restoreAllMocks(); vi.unstubAllGlobals();
  cleanup();
});

function configure() {
  updateAiConfig({enabled: true, endpoint: 'https://model.example/v1', model: 'test-model', api_key: 'model-secret-never-expose'});
}
function inbound(content = '检查项目情况', messageId = 'message-1', userId = member, chatId = 'web-test') {
  return receiveMessage({userId, externalUserId: userId, chatId, messageId, content});
}
function seedSession(id = 'session-1') {
  getDb().prepare("INSERT INTO sessions (id,project_id,task,status,mode,cli_type,created_by_user_id) VALUES (?,'p','Work','running','session','codex',?)").run(id, member);
}

describe('project-wide automatic notifications', () => {
  beforeEach(() => {
    // These assertions start at the transport boundary, after a verdict.
    vi.spyOn(channelSession, 'readOrQueueChannelReport').mockImplementation(item => ({action:'send',content:item.content}));
  });
  function subscription(userId = member) {
    const channel = saveChannel({name: '个人通知', kind: 'webhook', enabled: true, config: {outbound_url: 'https://notify.example/send'}, secrets: {signing_secret: 'a'.repeat(32)}});
    getDb().prepare('INSERT INTO platform_ai_bindings (id,channel_id,external_user_id,user_id) VALUES (?,?,?,?)').run('project-binding', channel.id, 'external-user', userId);
    const rule = saveProjectNotification(userId, {project_id: 'p', recipient_id: 'binding:project-binding', enabled: true, on_complete: true, on_input: true});
    return {rule, channel};
  }
  const finalMessage = (text = '功能已完成，12 项测试通过。', ref = 'native:manual') => ({role: 'assistant', phase: 'final', text, timestamp: new Date(Date.now() + 1000).toISOString(), task_reference: ref});
  function provider(kind = 'complete', evidence = '功能已完成') {
    const fetchMock = vi.fn().mockImplementation(async (url: string) => String(url).startsWith('https://model.example')
      ? providerResponse({content: JSON.stringify({kind, evidence})}) : new Response('{}', {status: 200}));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }
  async function deliverAfterGrace() {
    const clock=vi.spyOn(Date,'now').mockReturnValue(Date.now()+11_000);
    try{worker.tick();await worker.drain();}
    finally{clock.mockRestore();}
  }
  async function checkAndDeliver() { worker.tick(); await worker.drain(); await deliverAfterGrace(); }
  function notices() { return getDb().prepare("SELECT * FROM platform_ai_outbox WHERE dedupe_key LIKE 'project-notice:%'").all() as Array<{status: string; content: string; error: string}>; }

  it('keeps login status available during notification write contention and delivers once after release', async () => {
    configure(); seedSession(); subscription(); provider();
    const authApp = Fastify();
    authApp.addHook('onRequest', authHook);
    await authApp.register(authRoutes, {prefix: '/api'});
    await authApp.ready();
    const observer = new ProjectNotifications(app, new AbortController().signal);
    // Complete discovery before making the existing watch due under a real lock.
    getDb().prepare('UPDATE platform_ai_project_notification_watches SET next_check_at=?').run(Date.now() + 60_000);
    observer.tick();
    await observer.drain();
    getDb().prepare('UPDATE platform_ai_project_notification_watches SET next_check_at=0').run();
    nativeMessages = [finalMessage()];
    const db = getDb();
    const busyTimeout = db.pragma('busy_timeout', {simple: true});
    const writer = new Database(join(databaseDir, 'agentmanager.db'));
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      // Let route readiness jobs finish before introducing the observer lock.
      await new Promise<void>(resolve => setImmediate(resolve));
      writer.exec('BEGIN IMMEDIATE');
      const started = performance.now();
      observer.tick();
      expect(performance.now() - started).toBeLessThan(4_000);
      expect(db.pragma('busy_timeout', {simple: true})).toBe(busyTimeout);
      // Let the event loop process any unhandled rejection before draining.
      await new Promise<void>(resolve => setImmediate(resolve));
      const status = await authApp.inject('/api/auth/status');
      expect(status.statusCode).toBe(200);
      expect(status.json()).toEqual({needsSetup:false,authenticated:false,user:null});
      expect(notices()).toHaveLength(0);
      writer.exec('ROLLBACK');

      clock.mockReturnValue(Date.now() + 10_000);
      observer.tick();
      await observer.drain();
      await deliverAfterGrace();
      expect(notices()).toEqual([expect.objectContaining({status:'sent',content:expect.stringContaining(nativeMessages[0].text)})]);
    } finally {
      writer.close();
      clock.mockRestore();
      await observer.drain();
      await authApp.close();
    }
  });

  it('exposes only current-user projects and authorized recipients and rejects invalid or duplicate rules', async () => {
    const {rule} = subscription();
    getDb().prepare("INSERT INTO projects (id,name,path,owner_id) VALUES ('private','Private','/private',?)").run(other);
    const result = await app.inject({url:'/api/platform-ai/project-notifications', headers:{cookie}});
    expect(result.json()).toMatchObject({projects:[{id:'p',name:'Project'}],recipients:expect.arrayContaining([expect.objectContaining({id:'binding:project-binding'}),expect.objectContaining({id:'chat:'+rule.conversation_id})]),rules:[{id:rule.id}]});
    const hidden = await app.inject({url:'/api/platform-ai/project-notifications',headers:{cookie:`agentmanager_session=${createAuthSession(other)}`}});
    expect(hidden.json().rules).toEqual([]); expect(hidden.json().recipients).toEqual([]);
    const value = {project_id:'p',recipient_id:'binding:project-binding',enabled:true,on_complete:true,on_input:false};
    expect((await app.inject({method:'POST',url:'/api/platform-ai/project-notifications',headers:{cookie},payload:value})).statusCode).toBe(409);
    expect((await app.inject({method:'POST',url:'/api/platform-ai/project-notifications',headers:{cookie},payload:{...value,project_id:'private'}})).statusCode).toBe(404);
    expect((await app.inject({method:'POST',url:'/api/platform-ai/project-notifications',headers:{cookie},payload:{...value,recipient_id:'binding:other'}})).statusCode).toBe(400);
    expect((await app.inject({method:'PUT',url:`/api/platform-ai/project-notifications/${rule.id}`,headers:{cookie},payload:{...value,on_complete:false}})).statusCode).toBe(400);
    expect((await app.inject({method:'DELETE',url:`/api/platform-ai/project-notifications/${rule.id}`,headers:{cookie:`agentmanager_session=${createAuthSession(other)}`}})).statusCode).toBe(404);
  });

  it('notifies native manual work without registering a tracked task, even while the agent continues busy', async () => {
    configure(); subscription(); seedSession();
    nativeMessages = [finalMessage()]; display.processState = 'busy';
    display.output = 'private terminal tool output';
    const fetchMock = provider();
    await checkAndDeliver();
    expect(notices()).toEqual([expect.objectContaining({status:'sent',content:expect.stringContaining(nativeMessages[0].text)})]);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM platform_ai_tasks').get()).toEqual({n:0});
    const outbound = fetchMock.mock.calls.find(call => String(call[0]).startsWith('https://notify.example'))!;
    expect(JSON.parse(outbound[1].body)).toMatchObject({chat_id:'external-user',user_id:'external-user'});
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(display.output);
    getDb().prepare('UPDATE platform_ai_project_notification_watches SET next_check_at=0').run();
    await checkAndDeliver();
    expect(notices()).toHaveLength(1);
  });

  it('sends structured questions under the input switch without a model', async () => {
    configure(); const {rule}=subscription();seedSession();
    getDb().prepare("UPDATE sessions SET codex_session_id='native-question' WHERE id='session-1'").run();
    saveProjectNotification(member,{project_id:'p',recipient_id:rule.recipient_id,enabled:true,on_complete:false,on_input:true},rule.id);
    const now=new Date(Date.now()+1000).toISOString();
    getDb().prepare("INSERT INTO notifications(user_id,session_id,native_id,source_id,kind,state,title,body,created_at,updated_at) VALUES (?,'session-1','native-question','question:q','question','pending','问题','请提供 Jira 链接',?,?)").run(member,now,now);
    const fetchMock=provider(); await checkAndDeliver();
    expect(notices()).toEqual([expect.objectContaining({status:'sent',content:expect.stringContaining('请提供 Jira 链接')})]);
    expect(fetchMock.mock.calls.filter(call=>String(call[0]).startsWith('https://model.example'))).toHaveLength(0);
  });

  it('links a structured question to a proven native user turn for replies',async()=>{
    configure();subscription();seedSession();getDb().prepare("UPDATE sessions SET codex_session_id='native-question' WHERE id='session-1'").run();
    const now=new Date(Date.now()+1000).toISOString();
    nativeMessages=[{role:'user',phase:'user',text:'开始任务',timestamp:now,task_reference:'native:turn'}];
    getDb().prepare("INSERT INTO notifications(user_id,session_id,native_id,source_id,message_id,kind,state,title,body,created_at,updated_at) VALUES (?,'session-1','native-question','question:q','question-msg','question','pending','问题','请选择',?,?)").run(member,now,now);
    vi.spyOn(conversationReader,'readConversation').mockResolvedValue({messages:[{id:'user-msg',role:'user',text:'开始任务',timestamp:now},{id:'question-msg',role:'assistant',text:'请选择',timestamp:now}],statistics:[],has_more:false,reset:false,available:true,generation:'test'} as any);
    provider();worker.tick();await worker.drain();
    const row=getDb().prepare("SELECT json_extract(reply_context,'$.notification_target.turn_key') AS turn_key FROM platform_ai_outbox WHERE dedupe_key LIKE 'project-notice:%'").get();
    expect(row).toEqual({turn_key:'ref:native:turn'});
  });

  it('sends any final response without calling a model', async () => {
    configure();subscription();seedSession();nativeMessages=[finalMessage('这是操作说明。')];const fetchMock=provider();
    await checkAndDeliver();
    expect(notices()).toEqual([expect.objectContaining({status:'sent',content:expect.stringContaining('这是操作说明。')})]);
    expect(fetchMock.mock.calls.filter(call=>String(call[0]).startsWith('https://model.example'))).toHaveLength(0);
  });

  it('uses the saved project tab name when the new conversation still has automatic placeholder titles', async () => {
    configure(); subscription(); seedSession();
    getDb().prepare("UPDATE sessions SET task='新会话' WHERE id='session-1'").run();
    saveNativeSessionTitle('session-1','新会话');
    getDb().prepare('INSERT INTO user_ui_state(user_id,key,value) VALUES (?,?,?)').run(member,'project:p',
      JSON.stringify({terminalInstances:[{id:'session-1',label:'交互体验'}]}));
    nativeMessages = [finalMessage('验收通过')];
    vi.mocked(channelSession.readOrQueueChannelReport).mockReturnValue({action:'send',content:'验收通过'});
    const fetchMock = provider();
    await checkAndDeliver();
    expect(notices()).toEqual([expect.objectContaining({status:'sent',content:'**Project | 交互体验**\n\n验收通过'})]);
    const outbound = fetchMock.mock.calls.find(call=>String(call[0]).startsWith('https://notify.example'));
    expect(JSON.parse(outbound![1].body).content).toBe('**Project | 交互体验**\n\n验收通过');
  });

  it('lets the superAgent send a queued result read on the web before assessment', async () => {
    configure();subscription();seedSession();
    getDb().prepare("UPDATE sessions SET codex_session_id='native-read' WHERE id='session-1'").run();
    let time=Date.now();vi.spyOn(Date,'now').mockImplementation(()=>time);
    const message=finalMessage('本轮已完成');nativeMessages=[message];const now=new Date(time).toISOString();
    vi.spyOn(conversationReader,'readConversation').mockResolvedValue({messages:[{id:'msg-1',role:'assistant',phase:'final',text:message.text,timestamp:message.timestamp}],statistics:[],has_more:false,reset:false,available:true,generation:'test'} as any);
    const fetchMock=provider();worker.tick();await worker.drain();expect(notices()).toHaveLength(1);
    expect(notices()[0].status).toBe('pending');
    getDb().prepare("INSERT INTO notifications(user_id,session_id,native_id,source_id,message_id,kind,state,title,body,created_at,updated_at) VALUES (?,'session-1','native-read','msg-1','msg-1','result','info','完成',?,?,?)").run(member,message.text,now,now);
    getDb().prepare("UPDATE notifications SET read_at=? WHERE message_id='msg-1'").run(now);
    vi.mocked(channelSession.readOrQueueChannelReport).mockReturnValue({action:'send',content:'这项结果仍需要你决定'});
    worker.tick();await worker.drain();
    expect(channelSession.readOrQueueChannelReport).toHaveBeenCalledWith(expect.anything(),expect.anything(),undefined,true);
    expect(notices()[0].status).toBe('sent');
    const outbound=fetchMock.mock.calls.filter(call=>String(call[0]).startsWith('https://notify.example'));
    expect(outbound).toHaveLength(1);
    expect(String(outbound[0][1]?.body)).toContain('这项结果仍需要你决定');
  });

  it('sends a manual result once without an extra delay and skips the scheduled result above it',async()=>{
    configure();subscription();seedSession();
    getDb().prepare("UPDATE sessions SET codex_session_id='native-schedule' WHERE id='session-1'").run();
    getDb().prepare("INSERT INTO conversation_input_sources(session_id,client_id,kind,label,message_id) VALUES ('session-1','scheduled-client','scheduled','巡检','scheduled-input')").run();
    let time=Date.now();vi.spyOn(Date,'now').mockImplementation(()=>time);
    const scheduled=finalMessage('定时结果','scheduled'),manual=finalMessage('人工结果','manual');
    nativeMessages=[scheduled,manual];
    vi.spyOn(conversationReader,'readConversation').mockResolvedValue({messages:[
      {id:'scheduled-input',role:'user',text:'定时巡检',timestamp:scheduled.timestamp,client_id:'scheduled-client'},
      {...scheduled,id:'scheduled-final'},
      {id:'manual-input',role:'user',text:'核对结果',timestamp:manual.timestamp},
      {...manual,id:'manual-final'},
    ],statistics:[],has_more:false,reset:false,available:true,generation:'test'} as any);
    const fetchMock=provider();
    const sent=()=>fetchMock.mock.calls.filter(call=>String(call[0]).startsWith('https://notify.example'));
    worker.tick();await worker.drain();
    expect(notices()).toEqual([expect.objectContaining({status:'pending',content:expect.stringContaining('人工结果')})]);
    worker.tick();await worker.drain();expect(sent()).toHaveLength(1);
    getDb().prepare('UPDATE platform_ai_project_notification_watches SET next_check_at=0').run();
    worker.tick();await worker.drain();expect(sent()).toHaveLength(1);
  });

  it('records an already-read result and keeps it on the web when superAgent holds it', async () => {
    configure();subscription();seedSession();getDb().prepare("UPDATE sessions SET codex_session_id='native-read' WHERE id='session-1'").run();
    const message=finalMessage('已查看的答复');nativeMessages=[message];const now=new Date(Date.now()+1000).toISOString();
    getDb().prepare("INSERT INTO notifications(user_id,session_id,native_id,source_id,message_id,kind,state,title,body,read_at,created_at,updated_at) VALUES (?,'session-1','native-read','msg-1','msg-1','result','info','完成',?,?,?,?)").run(member,message.text,now,now,now);
    vi.spyOn(conversationReader,'readConversation').mockResolvedValue({messages:[{id:'msg-1',role:'assistant',phase:'final',text:message.text,timestamp:message.timestamp}],statistics:[],has_more:false,reset:false,available:true,generation:'test'} as any);
    vi.mocked(channelSession.readOrQueueChannelReport).mockReturnValue({action:'hold',content:''});
    const fetchMock=provider();await checkAndDeliver();
    expect(channelSession.readOrQueueChannelReport).toHaveBeenCalledWith(expect.anything(),expect.anything(),undefined,true);
    expect(notices()).toEqual([expect.objectContaining({status:'cancelled',error:'superAgent 已保留在网页'})]);
    expect(fetchMock.mock.calls.filter(call=>String(call[0]).startsWith('https://notify.example'))).toHaveLength(0);
  });

  it('lets superAgent hold a question already viewed in the web', async () => {
    configure();subscription();seedSession();getDb().prepare("UPDATE sessions SET codex_session_id='native-read' WHERE id='session-1'").run();
    const message=finalMessage('请选择环境');nativeMessages=[message];const now=new Date(Date.now()+1000).toISOString();
    getDb().prepare("INSERT INTO notifications(user_id,session_id,native_id,source_id,message_id,kind,state,title,body,read_at,created_at,updated_at) VALUES (?,'session-1','native-read','question:q','question-msg','question','pending','问题','选择环境',?,?,?)").run(member,now,now,now);
    vi.spyOn(conversationReader,'readConversation').mockResolvedValue({messages:[{id:'question-msg',role:'assistant',phase:'final',text:message.text,timestamp:message.timestamp}],statistics:[],has_more:false,reset:false,available:true,generation:'test'} as any);
    vi.mocked(channelSession.readOrQueueChannelReport).mockReturnValue({action:'hold',content:''});
    const fetchMock=provider();await checkAndDeliver();
    expect(notices()).toHaveLength(2);
    expect(notices().every(item=>item.status==='cancelled')).toBe(true);
    expect(channelSession.readOrQueueChannelReport).toHaveBeenCalledWith(expect.anything(),expect.anything(),undefined,true);
    expect(fetchMock.mock.calls.filter(call=>String(call[0]).startsWith('https://notify.example'))).toHaveLength(0);
  });

  it('does not suppress another turn with identical text and a different message id', async () => {
    configure();subscription();seedSession();getDb().prepare("UPDATE sessions SET codex_session_id='native-read' WHERE id='session-1'").run();
    const message=finalMessage('相同答复');nativeMessages=[message];const now=new Date(Date.now()+1000).toISOString();
    getDb().prepare("INSERT INTO notifications(user_id,session_id,native_id,source_id,message_id,kind,state,title,body,read_at,created_at,updated_at) VALUES (?,'session-1','native-read','old-id','old-id','result','info','完成',?,?,?,?)").run(member,message.text,now,now,now);
    vi.spyOn(conversationReader,'readConversation').mockResolvedValue({messages:[{id:'new-id',role:'assistant',phase:'final',text:message.text,timestamp:message.timestamp}],statistics:[],has_more:false,reset:false,available:true,generation:'test'} as any);
    provider();await checkAndDeliver();expect(notices()).toEqual([expect.objectContaining({status:'sent'})]);
  });

  it('does not enqueue child notices and cancels a result queued before lineage was known', async () => {
    configure();subscription();seedSession();
    nativeMessages=[finalMessage('子任务完成')];const fetchMock=provider();
    worker.tick();await worker.drain();
    expect(notices()).toHaveLength(1);
    getDb().prepare("UPDATE sessions SET parent_session_id='parent' WHERE id='session-1'").run();
    nativeMessages.push(finalMessage('另一个结果','native:next'));
    display={...display,processState:'waiting_for_input',promptType:'confirmation'};
    getDb().prepare('UPDATE platform_ai_project_notification_watches SET next_check_at=0').run();
    await checkAndDeliver();
    expect(notices()).toEqual([expect.objectContaining({status:'cancelled'})]);
    expect(fetchMock.mock.calls.filter(call=>String(call[0]).startsWith('https://notify.example'))).toHaveLength(0);
  });

  it('lets superAgent send a structured error and hold an already-read question', async () => {
    configure();subscription();seedSession();getDb().prepare("UPDATE sessions SET codex_session_id='native-events' WHERE id='session-1'").run();
    const now=new Date(Date.now()+1000).toISOString();
    const insert=getDb().prepare("INSERT INTO notifications(user_id,session_id,native_id,source_id,kind,state,title,body,read_at,created_at,updated_at) VALUES (?,'session-1','native-events',?,?, 'pending','提示',?,?,?,?)");
    insert.run(member,'question:q','question','已经看过的问题',now,now,now);insert.run(member,'error:e','error','执行失败',null,now,now);
    vi.mocked(channelSession.readOrQueueChannelReport).mockImplementation((item,_conversation,_stored,seen)=>
      seen ? {action:'hold',content:''} : {action:'send',content:item.content});
    const fetchMock=provider();await checkAndDeliver();
    expect(notices()).toEqual([expect.objectContaining({status:'cancelled',content:expect.stringContaining('已经看过的问题')}),
      expect.objectContaining({status:'sent',content:expect.stringContaining('执行失败')})]);
    expect(fetchMock.mock.calls.filter(call=>String(call[0]).startsWith('https://model.example'))).toHaveLength(0);
  });

  it('gives superAgent the handled state of an error after recovery', async () => {
    configure();subscription();seedSession();getDb().prepare("UPDATE sessions SET codex_session_id='native-recovery' WHERE id='session-1'").run();
    const now=new Date(Date.now()+1000).toISOString();
    getDb().prepare("INSERT INTO notifications(user_id,session_id,native_id,source_id,message_id,kind,state,title,body,created_at,updated_at) VALUES (?,'session-1','native-recovery','error:turn','failure-1','error','recovering','出错','失败',?,?)").run(member,now,now);
    const fetchMock=provider();await checkAndDeliver();expect(notices()).toHaveLength(0);
    getDb().prepare("UPDATE notifications SET state='pending' WHERE source_id='error:turn'").run();
    getDb().prepare('UPDATE platform_ai_project_notification_watches SET next_check_at=0').run();
    worker.tick();await worker.drain();expect(notices()).toHaveLength(1);
    getDb().prepare("UPDATE notifications SET state='resolved' WHERE source_id='error:turn'").run();
    vi.mocked(channelSession.readOrQueueChannelReport).mockReturnValue({action:'send',content:'仍有影响，需汇报'});
    worker.tick();await worker.drain();expect(notices()[0].status).toBe('sent');
    expect(channelSession.readOrQueueChannelReport).toHaveBeenCalledWith(expect.anything(),expect.anything(),undefined,true);
    expect(fetchMock.mock.calls.filter(call=>String(call[0]).startsWith('https://notify.example'))).toHaveLength(1);
  });

  it.each(['resolved', 'pending', 'superseded'] as const)('holds a queued error during recovery and rechecks the %s outcome', async (state) => {
    configure();subscription();seedSession();
    getDb().prepare("UPDATE sessions SET codex_session_id='native-recheck' WHERE id='session-1'").run();
    const now=new Date(Date.now()+1000).toISOString();
    getDb().prepare(`INSERT INTO notifications(user_id,session_id,native_id,source_id,message_id,kind,state,title,body,created_at,updated_at)
      VALUES (?,'session-1','native-recheck','error:turn','failure-1','error','pending','出错','等待恢复',?,?)`).run(member,now,now);
    const fetchMock=provider();
    worker.tick();await worker.drain();expect(notices()[0].status).toBe('pending');
    getDb().prepare("UPDATE notifications SET state='recovering' WHERE source_id='error:turn'").run();
    worker.tick();await worker.drain();
    expect(notices()[0].status).toBe('pending');
    expect(fetchMock).not.toHaveBeenCalled();

    getDb().prepare("UPDATE notifications SET state=?,message_id=? WHERE source_id='error:turn'")
      .run(state==='superseded'?'pending':state,state==='superseded'?'failure-2':'failure-1');
    vi.mocked(channelSession.readOrQueueChannelReport).mockImplementation((item,_conversation,_stored,seen)=>
      seen ? {action:'hold',content:''} : {action:'send',content:item.content});
    await deliverAfterGrace();
    expect(notices()).toEqual([expect.objectContaining({status:state==='pending'?'sent':'cancelled'})]);
    expect(fetchMock).toHaveBeenCalledTimes(state==='pending'?1:0);
  });

  it('cancels a queued completion after the original conversation has been replaced', async () => {
    configure();subscription();seedSession();
    getDb().prepare("UPDATE sessions SET codex_session_id='native-before' WHERE id='session-1'").run();
    nativeMessages=[finalMessage()];
    const fetchMock=provider();
    worker.tick();await worker.drain();expect(notices()[0].status).toBe('pending');

    getDb().prepare("UPDATE sessions SET codex_session_id='native-after' WHERE id='session-1'").run();
    await deliverAfterGrace();
    expect(notices()).toEqual([expect.objectContaining({status:'cancelled'})]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not duplicate a structured approval with the terminal prompt', async () => {
    configure();subscription();seedSession();getDb().prepare("UPDATE sessions SET codex_session_id='native-approval' WHERE id='session-1'").run();
    const now=new Date(Date.now()+1000).toISOString();
    getDb().prepare("INSERT INTO notifications(user_id,session_id,native_id,source_id,message_id,kind,state,title,body,created_at,updated_at) VALUES (?,'session-1','native-approval','approval:1','approval-1','approval','pending','授权','是否允许？',?,?)").run(member,now,now);
    display.processState='waiting_for_input';display.promptType='confirmation';provider();await checkAndDeliver();
    expect(notices()).toHaveLength(1);expect(notices()[0].content).toContain('是否允许？');
  });

  it('keeps input notices for a quoted follow-up and only forwards its own final once', async () => {
    const {rule}=subscription();
    seedSession();
    const ref='quoted_turn-one';
    trackTask(getConversation(rule.conversation_id)!,'session-1','回复',0,ref);
    nativeMessages=[{role:'user',phase:'user',text:'继续',timestamp:new Date().toISOString(),task_reference:ref}];
    display.processState='waiting_for_input';display.promptType='confirmation';
    const fetchMock=provider();
    worker.start();
    await checkAndDeliver();
    expect(notices()).toHaveLength(1);
    nativeMessages=[finalMessage('另一轮','other'),finalMessage('核对完成',ref)];
    display.processState='idle';
    for(let i=0;i<2;i++){
      broadcastEphemeral({type:'session.final',session_id:'session-1'});
      await checkAndDeliver();
    }
    const rows=getDb().prepare("SELECT status,content FROM platform_ai_outbox WHERE dedupe_key LIKE 'task:%'").all();
    expect(rows).toEqual([{status:'sent',content:expect.stringContaining('核对完成')}]);
    expect(fetchMock.mock.calls.filter(call=>String(call[0]).startsWith('https://model.example'))).toHaveLength(0);
  });

  it('detects interactive confirmation without a model, and deduplicates repeated state events', async () => {
    configure(); subscription(); seedSession();
    nativeMessages = [{role:'user',phase:'user',text:'修复问题',timestamp:new Date().toISOString(),task_reference:'native:question'}];
    display.processState = 'waiting_for_input'; display.promptType = 'confirmation';
    const fetchMock = provider();
    await checkAndDeliver();
    expect(notices()[0].content).toContain('**Project | Work**');
    expect(fetchMock.mock.calls.filter(call => String(call[0]).startsWith('https://model.example'))).toHaveLength(0);
    getDb().prepare('UPDATE platform_ai_project_notification_watches SET next_check_at=0').run();
    await checkAndDeliver(); expect(notices()).toHaveLength(1);
  });

  it('never treats an ordinary idle input box, old final, or commentary as completion', async () => {
    configure(); subscription(); seedSession();
    nativeMessages = [{...finalMessage(),timestamp:new Date(Date.now()-60000).toISOString()}, {...finalMessage(),phase:'commentary'}];
    display.processState='waiting_for_input'; display.promptType='text';
    const fetchMock=provider();
    await checkAndDeliver(); expect(notices()).toHaveLength(0); expect(fetchMock).not.toHaveBeenCalled();
  });

  it('automatically includes newly created agents through session events and recovers delayed native finals', async () => {
    configure(); subscription(); provider(); worker.start();
    worker.tick(); await worker.drain();
    seedSession('new-tab');
    broadcastEphemeral({type:'session.state',session_id:'new-tab',project_id:'p',data:{processState:'idle'}});
    expect(getDb().prepare('SELECT session_id,rechecks FROM platform_ai_project_notification_watches').get()).toEqual({session_id:'new-tab',rechecks:3});
    getDb().prepare('UPDATE platform_ai_project_notification_watches SET next_check_at=0').run();
    worker.tick(); await worker.drain(); expect(notices()).toHaveLength(0);
    expect(getDb().prepare('SELECT rechecks FROM platform_ai_project_notification_watches').get()).toEqual({rechecks:2});
    nativeMessages=[finalMessage()];
    getDb().prepare('UPDATE platform_ai_project_notification_watches SET next_check_at=0').run();
    await checkAndDeliver(); expect(notices()).toHaveLength(1);
  });

  it('wakes a project watch immediately when the shared native stream reports a final', async () => {
    configure(); subscription(); seedSession(); provider(); worker.start();
    getDb().prepare('UPDATE platform_ai_project_notification_watches SET next_check_at=?,rechecks=0').run(Date.now()+30000);
    nativeMessages=[finalMessage()];
    broadcastEphemeral({type:'session.final',session_id:'session-1',project_id:'p'});
    const watch=getDb().prepare('SELECT next_check_at,rechecks FROM platform_ai_project_notification_watches WHERE session_id=?').get('session-1') as {next_check_at:number;rechecks:number};
    expect(watch.rechecks).toBe(3);expect(watch.next_check_at).toBeLessThan(Date.now()+2000);
    getDb().prepare('UPDATE platform_ai_project_notification_watches SET next_check_at=0').run();
    await checkAndDeliver();expect(notices()).toHaveLength(1);
  });

  it('does not notify another users sessions in a shared project', async () => {
    configure(); subscription(); seedSession();
    getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='session-1'").run(other);
    nativeMessages=[finalMessage()]; const fetchMock=provider();
    await checkAndDeliver(); expect(notices()).toHaveLength(0); expect(fetchMock).not.toHaveBeenCalled();
  });

  it('revokes a queued notification when the rule is removed', async () => {
    configure(); const {rule}=subscription(); seedSession(); nativeMessages=[finalMessage()]; const fetchMock=provider();
    worker.tick(); await worker.drain(); expect(notices()).toHaveLength(1);
    getDb().prepare('DELETE FROM platform_ai_project_notifications WHERE id=?').run(rule.id);
    await checkAndDeliver(); expect(notices()[0].status).toBe('failed');
    expect(fetchMock.mock.calls.filter(call=>String(call[0]).startsWith('https://notify.example'))).toHaveLength(0);
  });

  it('rechecks project permission before delivering an already-queued notification', async () => {
    configure(); subscription(); seedSession(); nativeMessages=[finalMessage()]; const fetchMock=provider();
    worker.tick(); await worker.drain(); expect(notices()).toHaveLength(1);
    setProjectToolAccess({projectId:'p',userId:member,canSession:false,canTerminal:false,sessionClients:[],grantedBy:admin});
    await checkAndDeliver(); expect(notices()[0].status).toBe('failed');
    expect(fetchMock.mock.calls.filter(call=>String(call[0]).startsWith('https://notify.example'))).toHaveLength(0);
  });

  it('does not deliver notices from an earlier enabled window after pause and resume', async () => {
    configure(); const {rule}=subscription(); seedSession(); nativeMessages=[finalMessage()]; provider();
    worker.tick(); await worker.drain(); expect(notices()).toHaveLength(1);
    const value={project_id:'p',recipient_id:rule.recipient_id,enabled:false,on_complete:true,on_input:true};
    saveProjectNotification(member,value,rule.id);
    saveProjectNotification(member,{...value,enabled:true},rule.id);
    // Deliver the queued old notice directly; new observation is intentionally not run.
    getDb().prepare('UPDATE platform_ai_project_notification_watches SET next_check_at=?').run(Date.now()+60000);
    await deliverAfterGrace(); expect(notices()[0].status).toBe('failed');
  });

  it('preserves deduplication through worker recreation', async () => {
    configure(); subscription(); seedSession(); nativeMessages=[finalMessage()]; provider(); await checkAndDeliver();
    await worker.stop(); worker=new PlatformAiWorker(app);
    getDb().prepare('UPDATE platform_ai_project_notification_watches SET next_check_at=0').run();
    await checkAndDeliver(); expect(notices()).toHaveLength(1);
  });

  it('keeps a channel program on the sender when using a project and verifies the exact run for notification', async () => {
    configure();
    subscription();
    provider();
    const db = getDb();
    db.prepare(`INSERT INTO sessions(id,task,status,mode,cli_type,created_by_user_id)
      VALUES ('sender','Channel','running','session','codex',?)`).run(member);
    db.prepare(`INSERT INTO platform_ai_conversations(id,user_id,session_id,external_chat_id,external_user_id)
      VALUES ('channel-chat',?,'sender','manager:sender',?)`).run(member,member);
    const sender = getConversation('channel-chat')!;
    const created = await app.inject({method:'POST',url:'/api/scheduled-tasks',headers:{cookie},payload:scheduleForSender({
      name:'Check',project_id:'p',schedule_kind:'daily',schedule_value:'09:00',timezone:'UTC',enabled:false,
      program:{runtime:'python',source:'print("sender report")',notify:'always',channel_notify:true},
    },sender.session_id)});
    const result = created.json();
    expect(result.task).toMatchObject({target_session_id:'sender', project_id:null,program:{execution_project_id:'p'}});
    expect(programProjectNotices(member,'p','sender','other-run','ignored')).toBe(0);
    const run = await app.inject({method:'POST',url:'/api/scheduled-tasks/'+result.task.id+'/run',headers:{cookie}});
    expect(run.json().run.status,run.body).toBe('success');
    expect(notices()).toEqual([expect.objectContaining({content:expect.stringContaining('sender report')})]);
    db.prepare("UPDATE platform_ai_conversations SET session_id=NULL WHERE id=?").run(sender.id);
    await checkAndDeliver();
    expect(notices()[0].status).not.toBe('sent');
  });

  it('delivers only opted-in program summaries without invoking a model and honors revocation', async()=>{
    configure();seedSession();
    expect(programProjectNotices(member,'p','session-1','first','ignored')).toBe(0);
    const {rule}=subscription();
    const fetchMock=provider();
    for(let i=0;i<2;i++)programProjectNotices(member,'p','session-1','run-one','程序摘要');
    await checkAndDeliver();
    expect(notices()).toEqual([expect.objectContaining({status:'sent',content:expect.stringContaining('程序摘要')})]);
    expect(getDb().prepare("SELECT status FROM platform_ai_outbox WHERE schedule_run_id='run-one'").all()).toEqual([{status:'sent'}]);
    expect(channelSession.readOrQueueChannelReport).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls.filter(call=>String(call[0]).startsWith('https://model.example'))).toHaveLength(0);
    getDb().prepare('UPDATE platform_ai_project_notifications SET enabled=0 WHERE id=?').run(rule.id);
    expect(programProjectNotices(member,'p','session-1','run-two','revoked')).toBe(0);
  });

  it('sends manual results to a WeCom group while excluding scheduled outcomes', async () => {
    configure(); seedSession();
    getDb().prepare("UPDATE sessions SET codex_session_id='native-schedule' WHERE id='session-1'").run();
    getDb().prepare("INSERT INTO conversation_input_sources(session_id,client_id,kind,label,message_id) VALUES ('session-1','scheduled-client','scheduled','巡检','scheduled-input')").run();
    const channel=saveChannel({name:'团队通知',kind:'wecom_webhook',enabled:true,config:{},secrets:{webhook_url:'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=project-test'}});
    getDb().prepare('INSERT INTO platform_ai_notification_targets (id,channel_id,user_id) VALUES (?,?,?)').run('group-target',channel.id,member);
    saveProjectNotification(member,{project_id:'p',recipient_id:'target:group-target',enabled:true,on_complete:true,on_input:true});
    const scheduled=finalMessage('定时结果','scheduled'),manual=finalMessage('人工结果','manual');
    const input={id:'scheduled-input',role:'user',text:'定时巡检',timestamp:scheduled.timestamp,client_id:'scheduled-client'};
    nativeMessages=[scheduled,manual];
    const history={statistics:[],has_more:false,reset:false,available:true,generation:'test',metadata:null,cache_drops:[]};
    vi.spyOn(conversationReader,'readConversation').mockImplementation(async (_session,query)=>({...history,messages:query.before==='scheduled-error'?[input]:[
      input,{...scheduled,id:'scheduled-final'},{id:'manual-input',role:'user',text:'人工检查',timestamp:manual.timestamp},{...manual,id:'manual-final'},
    ]}) as Awaited<ReturnType<typeof conversationReader.readConversation>>);
    getDb().prepare("INSERT INTO notifications(user_id,session_id,native_id,source_id,message_id,kind,state,title,body,created_at,updated_at) VALUES (?,'session-1','native-schedule','legacy-error','scheduled-error','error','pending','失败','旧定时任务失败',?,?)").run(member,scheduled.timestamp,scheduled.timestamp);
    const fetchMock=provider();
    await checkAndDeliver();
    expect(notices()).toEqual([expect.objectContaining({status:'sent',content:expect.stringContaining('人工结果')})]);
    expect(fetchMock.mock.calls.filter(call=>String(call[0]).startsWith('https://qyapi.weixin.qq.com'))).toHaveLength(1);
  });

});

describe('platform AI configuration and access boundaries', () => {
  it('publishes the shared capability directory and keeps credential routes out of generic calls', async () => {
    const result = await app.inject({url:'/api/platform-ai/tools',headers:{cookie}});
    const { tools, endpoints, catalog_version } = result.json();
    expect(catalog_version).toBe(getAgentApiContract().version);
    expect(tools).toBeUndefined();
    expect(endpoints.map((item:any)=>item.endpoint_id)).not.toContain('POST /api/platform-ai/messages');
    expect(endpoints).toEqual(expect.arrayContaining([expect.objectContaining({ endpoint_id: 'GET /api/projects', invoke: true })]));
    expect(endpoints.find((item: any) => item.endpoint_id === 'GET /api/platform-ai/conversations/:id'))
      .toMatchObject({invoke:true});
    for (const id of ['GET /api/platform-ai/config', 'POST /api/platform-ai/config/models',
      'POST /api/platform-ai/config/test', 'POST /api/platform-ai/bindings']) {
      expect(endpoints.find((item: any) => item.endpoint_id === id)?.invoke).not.toBe(true);
    }
    expect(new Set(endpoints.map((item: any) => item.endpoint_id)).size).toBe(endpoints.length);
  });
  it('is disabled by default and requires login outside exact signed callback paths', async () => {
    expect(readAiConfig().enabled).toBe(false);
    for (const path of ['/api/platform-ai/config', '/api/platform-ai/tasks', '/api/platform-ai/callbacks/channel/extra']) {
      expect((await app.inject({url: path})).statusCode).toBe(401);
    }
    expect((await app.inject({url: '/api/platform-ai/callbacks/missing'})).statusCode).toBe(404);
    const send = await app.inject({method: 'POST', url: '/api/platform-ai/messages', headers: {cookie}, payload: {content: 'hello', request_id: 'one'}});
    expect(send.statusCode).toBe(404);
  });
  it('encrypts model and channel credentials and never returns them to the browser', async () => {
    configure();
    const channel = saveChannel({name: 'Gateway', kind: 'webhook', enabled: true, config: {outbound_url: 'https://gateway.example/reply'}, secrets: {signing_secret: 'a'.repeat(40)}});
    const stored = getDb().prepare('SELECT value FROM settings WHERE key=?').get('platform_ai_api_key');
    expect(JSON.stringify(stored)).not.toContain('model-secret');
    expect(readAiConfig().api_key).toBe('model-secret-never-expose');
    expect(getChannel(channel.id)?.secrets.signing_secret).toBe('a'.repeat(40));
    expect(statSync(join(databaseDir, '.platform-ai.key')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(databaseDir, '.platform-ai.key')).length).toBe(32);
    const response = await app.inject({url: '/api/platform-ai/config', headers: {cookie: adminCookie}});
    expect(response.json().config.api_key_configured).toBe(true);
    expect(response.body).not.toContain('model-secret');
    expect((await app.inject({url: '/api/platform-ai/config', headers: {cookie}})).statusCode).toBe(403);
    const channels = await app.inject({url: '/api/platform-ai/channels', headers: {cookie: adminCookie}});
    expect(channels.body).not.toContain('a'.repeat(40));
    expect(channels.json().channels[0].secret_fields_configured).toEqual(['signing_secret']);
  });
  it('preserves a configured secret on empty updates and validates readiness', async () => {
    expect(() => updateAiConfig({enabled: true})).toThrow('配置');
    configure();
    updateAiConfig({api_key: '', model: 'replacement'});
    expect(readAiConfig().api_key).toBe('model-secret-never-expose');
    expect(() => updateAiConfig({endpoint: 'file:///etc/passwd'})).toThrow('HTTP');
    expect(() => updateAiConfig({observation_interval_seconds: 0})).toThrow();
  });
  it('isolates conversations even for users sharing an external chat id', async () => {
    configure();
    const first = inbound();
    const second = inbound('other', 'second', other);
    expect(first.conversation_id).not.toBe(second.conversation_id);
    const forbidden = await app.inject({url: `/api/platform-ai/conversations/${second.conversation_id}`, headers: {cookie}});
    expect(forbidden.statusCode).toBe(404);
    const listed = await app.inject({url: '/api/platform-ai/conversations', headers: {cookie}});
    expect(listed.json().conversations.map((c: any) => c.id)).toEqual([first.conversation_id]);
  });

  it('keeps legacy web content read-only and never replays interrupted work on restart', async () => {
    configure();
    getDb().exec("UPDATE settings SET value=json_set(value,'$.max_tool_rounds',8,'$.assessment_interval_seconds',30) WHERE key='platform_ai_config'");
    expect(readAiConfig()).not.toHaveProperty('max_tool_rounds');
    expect(readAiConfig().api_key).toBe('model-secret-never-expose');
    const web=inbound('上次的工作','legacy',member,'web:archived');
    seedSession();
    trackTask(getConversation(web.conversation_id)!,'session-1','历史工作');
    worker.start();
    worker.tick();
    await worker.drain();
    const get = async (url:string)=>(await app.inject({url:'/api/platform-ai/'+url,headers:{cookie}})).json();
    expect((await get('conversations?scope=platform')).conversations).toMatchObject([{id:web.conversation_id}]);
    expect((await get('conversations/'+web.conversation_id)).messages).toMatchObject([{content:'上次的工作',status:'failed'}]);
    expect((await get('tasks')).tasks).toMatchObject([{requirement:'历史工作',status:'suspended'}]);
    getDb().prepare("UPDATE platform_ai_tasks SET source_ref='quoted_legacy', status='reported_complete' WHERE conversation_id=?").run(web.conversation_id);
    expect((await get('tasks')).tasks).toMatchObject([{requirement:'历史工作',status:'reported_complete'}]);
    expect(displayRequests).toEqual([]);
    expect(inputRequests).toEqual([]);
    expect((await app.inject({url:'/api/platform-ai/tasks/legacy/stop-tracking',method:'POST',headers:{cookie}})).statusCode).toBe(404);
  });
});

describe('signed external channel ingestion', () => {
  it('authenticates before mapping users, persists before acknowledging, and rejects replay/tampering', async () => {
    configure();
    const secret = 'webhook-secret-'.repeat(4);
    const channel = saveChannel({name: 'Webhook', kind: 'webhook', enabled: true, config: {outbound_url: 'https://gateway.example/reply'}, secrets: {signing_secret: secret}});
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({message_id: 'ext-1', user_id: 'external-member', chat_id: 'group', content: '列出项目'});
    const request = {method: 'POST' as const, url: channel.callback_path, payload: body, headers: {'content-type': 'application/json', 'x-platform-timestamp': timestamp, 'x-platform-signature': hmacSignature(secret, timestamp, body)}};
    expect((await app.inject(request)).statusCode).toBe(403);
    const binding = await app.inject({method: 'POST', url: '/api/platform-ai/bindings', headers: {cookie: adminCookie}, payload: {channel_id: channel.id, external_user_id: 'external-member', user_id: member}});
    expect(binding.statusCode).toBe(200);
    expect((await app.inject(request)).statusCode).toBe(200);
    expect((await app.inject(request)).statusCode).toBe(200);
    expect((getDb().prepare('SELECT COUNT(*) AS n FROM platform_ai_messages').get() as any).n).toBe(1);
    expect((await app.inject({...request, payload: body.replace('列出项目', '修改配置')})).statusCode).toBe(401);
    const old = String(Math.floor(Date.now() / 1000) - 600);
    expect((await app.inject({...request, headers: {...request.headers, 'x-platform-timestamp': old, 'x-platform-signature': hmacSignature(secret, old, body)}})).statusCode).toBe(401);
  });
  it('validates QQ challenges and signatures while keeping group senders isolated', () => {
    const secret = '0123456789abcdef0123456789abcdef';
    const saved = saveChannel({name: 'QQ', kind: 'qq', enabled: true, config: {app_id: '123'}, secrets: {app_secret: secret}});
    const channel = getChannel(saved.id)!;
    const challenge = decodeCallback(channel, 'POST', {}, {}, JSON.stringify({op: 13, d: {plain_token: 'challenge', event_ts: '1234'}}));
    expect(challenge.response).toMatchObject({plain_token: 'challenge', signature: expect.stringMatching(/^[a-f0-9]{128}$/)});
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({op: 0, t: 'GROUP_AT_MESSAGE_CREATE', d: {id: 'msg', group_openid: 'group-1', author: {member_openid: 'member-A'}, content: '<@123> hello'}});
    const key = createPrivateKey({key: Buffer.concat([Buffer.from('302e020100300506032b657004220420','hex'), Buffer.from(secret)]), format: 'der', type: 'pkcs8'});
    const headers = {'x-signature-timestamp': timestamp, 'x-signature-ed25519': sign(null, Buffer.from(timestamp + body), key).toString('hex')};
    expect(decodeCallback(channel, 'POST', {}, headers, body).message).toMatchObject({externalUserId: 'member-A', chatId: 'group-1', content: 'hello'});
    expect(() => decodeCallback(channel, 'POST', {}, headers, body + ' ')).toThrow('签名');
  });
  it('decrypts WeCom messages, binds the receiver and rejects XML entity expansion', () => {
    const aesKey = randomBytes(32);
    const saved = saveChannel({name: 'WeCom', kind: 'wecom', enabled: true, config: {corp_id: 'corp-1', agent_id: '1001'}, secrets: {app_secret: 'secret', token: 'token-1', aes_key: aesKey.toString('base64').replace(/=$/,'')}});
    const xml = '<xml><ToUserName><![CDATA[corp-1]]></ToUserName><FromUserName>member-1</FromUserName><AgentID>1001</AgentID><MsgType>text</MsgType><MsgId>999</MsgId><Content><![CDATA[检查 A & B]]></Content></xml>';
    const bytes = Buffer.from(xml); const length = Buffer.alloc(4); length.writeUInt32BE(bytes.length);
    const payload = Buffer.concat([randomBytes(16), length, bytes, Buffer.from('corp-1')]);
    const padding = 32 - payload.length % 32;
    const cipher = createCipheriv('aes-256-cbc', aesKey, aesKey.subarray(0,16)); cipher.setAutoPadding(false);
    const encrypted = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.alloc(padding,padding)])), cipher.final()]).toString('base64');
    const timestamp = String(Math.floor(Date.now() / 1000)); const nonce = 'nonce';
    const msg_signature = createHash('sha1').update(['token-1',timestamp,nonce,encrypted].sort().join('')).digest('hex');
    const decoded = decodeCallback(getChannel(saved.id)!, 'POST', {timestamp,nonce,msg_signature}, {}, `<xml><Encrypt><![CDATA[${encrypted}]]></Encrypt></xml>`);
    expect(decoded.message).toMatchObject({externalUserId: 'member-1', content: '检查 A & B'});
    expect(() => decryptWechatMessage(encrypted, aesKey.toString('base64').replace(/=$/,''), 'different-corp')).toThrow('接收方');
    expect(() => xmlText('<!DOCTYPE x [<!ENTITY file SYSTEM "file:///etc/passwd">]><xml/>','Content')).toThrow('entities');
    expect(xmlText('<Content>&lt;a&gt; &#x4e2d;</Content>', 'Content')).toBe('<a> 中');
  });
  it('receives signed plaintext WeChat public-account text messages', () => {
    const saved = saveChannel({name: 'WeChat', kind: 'wechat', enabled: true, config: {app_id: 'app-1'}, secrets: {app_secret: 'secret', token: 'callback-token'}});
    const timestamp = String(Math.floor(Date.now()/1000)); const nonce = 'nonce';
    const signature = createHash('sha1').update(['callback-token',timestamp,nonce].sort().join('')).digest('hex');
    const result = decodeCallback(getChannel(saved.id)!, 'POST', {timestamp,nonce,signature}, {}, '<xml><FromUserName>openid</FromUserName><MsgType>text</MsgType><MsgId>message</MsgId><Content>你好</Content></xml>');
    expect(result.message).toMatchObject({externalUserId: 'openid', content: '你好'});
  });
});

describe('channel delivery and archives',()=>{
  it('collapses identical historical notices in the conversation while retaining the audit rows', async () => {
    const received=inbound();
    for (let index=0;index<3;index++) enqueueNotice(received.conversation_id,`old:${index}`,'同一条历史通知');
    const result=await app.inject({url:`/api/platform-ai/conversations/${received.conversation_id}`,headers:{cookie}});
    expect(result.json().messages.filter((message: {role:string})=>message.role==='notice')).toHaveLength(1);
    expect(getDb().prepare("SELECT COUNT(*) AS n FROM platform_ai_messages WHERE role='notice'").get()).toEqual({n:3});
  });
  it('retries failed outbound delivery with a stable idempotency key', async () => {
    configure();
    const saved=saveChannel({name:'Gateway',kind:'webhook',enabled:true,config:{outbound_url:'https://gateway.example/reply'},secrets:{signing_secret:'s'.repeat(40)}});
    getDb().prepare('INSERT INTO platform_ai_bindings (id,channel_id,external_user_id,user_id) VALUES (?,?,?,?)').run('binding',saved.id,'external',member);
    const received=receiveMessage({userId:member,channelId:saved.id,externalUserId:'external',chatId:'chat',messageId:'msg',content:'hello'});
    getDb().prepare("UPDATE platform_ai_messages SET status='done'").run();
    const {enqueueNotice}=await import('../src/services/platform-ai/store.js');
    enqueueNotice(received.conversation_id,'test-notice','task finished');
    const fetchMock=vi.fn().mockResolvedValueOnce(new Response('',{status:503})).mockResolvedValueOnce(new Response('',{status:200}));vi.stubGlobal('fetch',fetchMock);
    worker.tick();await worker.drain();
    expect(getDb().prepare('SELECT status,attempts FROM platform_ai_outbox').get()).toEqual({status:'pending',attempts:1});
    getDb().prepare('UPDATE platform_ai_outbox SET available_at=0').run();
    worker.tick();await worker.drain();
    expect(getDb().prepare('SELECT status,attempts FROM platform_ai_outbox').get()).toEqual({status:'sent',attempts:2});
    expect(fetchMock.mock.calls[0][1].headers['Idempotency-Key']).toBe(fetchMock.mock.calls[1][1].headers['Idempotency-Key']);
  });
});

it.each(['qq','wecom_bot'] as const)('only lets the browser owner grant an agent %s sends and checks revocation at delivery',async kind=>{
 const {agentDocsLaunch}=await import('../src/services/agent-docs.js');
 const db=getDb();
 const channel=saveChannel({name:'Team',enabled:true,...(kind==='qq'
   ?{kind,config:{app_id:'112233',transport:'websocket'},secrets:{app_secret:'test-secret'}}
   :{kind,config:{bot_id:'bot'},secrets:{bot_secret:'test-secret'}})});
 db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES('chat-binding',?,'u',?)").run(channel.id,member);
 const {conversation_id}=receiveMessage({userId:member,channelId:channel.id,externalUserId:'u',chatId:'u',messageId:'hello',content:'test'});
 db.prepare("UPDATE platform_ai_messages SET status='done'").run();
 for(const id of ['sender','sibling'])db.prepare("INSERT INTO sessions(id,project_id,task,mode,status,cli_type,codex_session_id,created_by_user_id) VALUES(?,'p',?,'session','running','codex',?,?)").run(id,id,'native-'+id,member);
 const headers=(id='sender')=>({authorization:'Bearer '+agentDocsLaunch(manager.getSession(id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION});
 const url='/api/platform-ai/project-notifications';
 const chats=[{conversation_id,receive:false,send:true,reply:false}];
 const body={scope:'agents',project_id:'p',session_ids:['sender'],mode:'off',chats};
 const send=(id='sender',text='done')=>app.inject({method:'POST',url:'/api/agent-docs/channel-send',headers:headers(id),payload:{conversation_id,text,request_id:'once'}});
 expect((await send()).statusCode).toBe(403);
 expect((await app.inject({method:'POST',url:'/api/agent-docs/invoke',headers:headers(),payload:{endpoint_id:'PUT '+url,request_id:'self-grant',body}})).json()).toMatchObject({result:{status:'rejected',status_code:403}});
 const grant=await app.inject({method:'PUT',url,headers:{cookie},payload:body});
 expect(grant.statusCode,grant.body).toBe(200);
 expect((await app.inject({url:url+'?scope=owned&agents=true',headers:{cookie}})).json().chats.grants).toEqual([{session_id:'sender',...chats[0]}]);
 const discovery=await app.inject({url:'/api/agent-docs/apis',headers:headers(),query:{q:'主动发送 QQ 消息',method:'POST'}});
 expect(discovery.json().endpoints[0].endpoint_id).toBe('POST /api/agent-docs/channel-send');
 const list=await app.inject({url:'/api/agent-docs/channel-targets',headers:headers()});
 expect(list.json().targets).toMatchObject([{...chats[0],kind}]);
 expect((await send('sibling')).statusCode).toBe(403);
 const receipt=(await send()).json();
 expect(receipt).toMatchObject({result:{status:'queued',delivery_id:expect.any(String)}});
 expect((await send()).json()).toEqual(receipt);
 expect((await send('sender','changed')).statusCode).toBe(409);
 expect(db.prepare("SELECT id FROM platform_ai_outbox").all()).toEqual([{id:receipt.result.delivery_id}]);
 expect((await app.inject({method:'PUT',url,headers:{cookie},payload:{...body,chats:[]}})).statusCode).toBe(200);
 worker.tick();await worker.drain();
 expect(db.prepare('SELECT status FROM platform_ai_outbox').get()).toEqual({status:'failed'});
 expect((await send()).statusCode).toBe(403);
 expect((await app.inject({method:'PUT',url,headers:{cookie},payload:body})).statusCode).toBe(200);
 const {setBotTransport}=await import('../src/services/platform-ai/channel-runtime.js');
 const delivered:string[]=[];
 const fetch=vi.fn(async (url:string,init:RequestInit)=>{
   if(url.includes('getAppAccessToken'))return new Response(JSON.stringify({access_token:'mock',expires_in:300}));
   expect(url).toMatch(/users\/u\/messages$/);
   const message=JSON.parse(String(init.body));
   expect(message.msg_id).toBeUndefined();
   delivered.push(message.markdown.content);
   return new Response('{}');
 });
 vi.stubGlobal('fetch',fetch);
 if(kind==='wecom_bot')setBotTransport(channel.id,{status:{state:'connected',message:'fixture',updated_at:''},
   deliver:async (chat,text)=>{expect(chat).toBe('u');delivered.push(text);return text;}});
 try {
   const request=async()=>app.inject({method:'POST',url:'/api/agent-docs/channel-send',headers:headers(),
     payload:{conversation_id,text:'已完成',request_id:'second'}});
   const sent=(await request()).json();
   expect((await request()).json()).toEqual(sent);
   worker.tick();await worker.drain();
   expect(delivered).toEqual(['已完成']);
   expect(db.prepare('SELECT status FROM platform_ai_outbox WHERE id=?').get(sent.result.delivery_id)).toEqual({status:'sent'});
   db.prepare('DELETE FROM platform_ai_bindings WHERE id=?').run('chat-binding');
   expect(db.prepare('SELECT id FROM platform_ai_agent_chats').all()).toEqual([]);
 } finally {setBotTransport(channel.id);}
});

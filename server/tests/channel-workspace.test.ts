import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { authHook,createSession,createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { platformAiRoutes } from '../src/routes/platform-ai.js';
import { updateAiConfig } from '../src/services/platform-ai/config.js';
import { saveChannel } from '../src/services/platform-ai/channels.js';
import { acceptChannelMessage } from '../src/services/platform-ai/ingress.js';
import { authorizeProjectNotice, saveProjectNotification } from '../src/services/platform-ai/project-notifications.js';
import { installPlatformApiRegistry } from '../src/services/platform-ai/api-registry.js';
import { effectivePermissions } from '../src/services/rbac.js';
import { buildAgentDocsApiSearch } from '../src/services/agent-docs-api-search.js';
import { AiClientBusyError, AiClientUnavailableError } from '../src/services/ai-source.js';
import { PlatformAiWorker } from '../src/services/platform-ai/worker.js';
import * as codex from '../src/services/agents/codex/channel-model.js';
import { getConversation, enqueueNotice, trackTask } from '../src/services/platform-ai/store.js';
import { createTestDatabase } from './helpers/database.js';

let cleanup: () => void;
let app: FastifyInstance;
let worker: PlatformAiWorker;
let userId: string;
let cookie: string;
let otherCookie: string;
beforeEach(async () => {
  ({cleanup} = createTestDatabase());
  userId = createUser({username: 'channels-owner', password: 'test-password', role:'admin'}).id;
  const other = createUser({username: 'other-owner', password: 'test-password', role:'admin'}).id;
  cookie = 'agentmanager_session=' + createSession(userId);
  otherCookie = 'agentmanager_session=' + createSession(other);
  app = Fastify();
  installPlatformApiRegistry(app);
  app.addHook('onRequest', authHook);
  await app.register(platformAiRoutes, {prefix: '/api', runWorker: false});
  await app.ready();
  worker = new PlatformAiWorker(app);
  updateAiConfig({enabled:true, endpoint:'https://model.invalid/v1', api_key:'test-credential', model:'test'});
});
afterEach(async () => {
  await worker.stop();
  await app.close();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  cleanup();
});
const endpoint = '/api/platform-ai';
function boundChannel() {
  const channel = saveChannel({name:'企微', kind:'wecom_bot', enabled:true, config:{bot_id:'channels-test'}, secrets:{bot_secret:'test-secret'}});
  getDb().prepare('INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES(?,?,?,?)').run('binding1',channel.id,'external-owner',userId);
  return channel;
}
function incoming(channel: ReturnType<typeof boundChannel>, chatId: string, content: string) {
  const result=acceptChannelMessage({...channel,secrets:{}}, {chatId,externalUserId:'external-owner',messageId:'original-'+chatId,content,replyContext:{received_at:Date.now()}});
  getDb().prepare("UPDATE platform_ai_messages SET status='done' WHERE id=?").run(result.message_id);
  return result;
}
function createProject() {
  getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('p-channel','研发','/test/channel',?)").run(userId);
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id) VALUES('s-channel','p-channel','开发','running','session','codex','native-channel',?)").run(userId);
}

describe('persistent channel workspace', () => {
  it('shows one channel with multiple independently authorized chats, and keeps the project destination fixed', async () => {
    const channel = boundChannel();
    const first = incoming(channel, 'red-group', '群一只有这条消息');
    createProject();
    const rule = saveProjectNotification(userId, {project_id:'p-channel',recipient_id:'chat:'+first.conversation_id, enabled:true,on_complete:true,on_input:true});
    const second = incoming(channel, 'blue-group', '群二只有这条消息');
    const listed = await app.inject({url:endpoint + '/channel-tabs',headers:{cookie}});
    expect(listed.json().tabs).toHaveLength(1);
    expect(listed.json().tabs[0].conversations.map((item: {id:string}) => item.id).sort()).toEqual([first.conversation_id,second.conversation_id].sort());
    expect((await app.inject({url:endpoint + '/channel-tabs',headers:{cookie:otherCookie}})).json()).toEqual({tabs:[]});
    expect(authorizeProjectNotice(`project-notice:${rule.id}:s-channel:complete:${rule.since_ms}:event`, first.conversation_id).chat_id).toBe('red-group');
    const history = await app.inject({url:endpoint + '/conversations/' + second.conversation_id,headers:{cookie}});
    expect(history.json().messages.map((message: {content:string}) => message.content)).toEqual(['群二只有这条消息']);
    getDb().prepare("DELETE FROM platform_ai_bindings WHERE id='binding1'").run();
    expect((await app.inject({url:endpoint + '/channel-tabs',headers:{cookie}})).json()).toEqual({tabs:[]});
    expect((await app.inject({url:endpoint + '/conversations/' + second.conversation_id,headers:{cookie}})).statusCode).toBe(404);
    expect(() => authorizeProjectNotice(`project-notice:${rule.id}:s-channel:complete:${rule.since_ms}:event`, first.conversation_id)).toThrow();
  });

  it('answers bare greetings promptly and falls back to the configured model when Luna times out', async () => {
    const created = await app.inject({url:endpoint+'/channel-tabs',method:'POST',headers:{cookie},payload:{name:'协调'}});
    const {id} = created.json();
    const luna = vi.spyOn(codex,'runChannelModel').mockRejectedValue(new AiClientUnavailableError('本机 AI 请求超时'));
    const fallback = vi.fn().mockResolvedValue(new Response(JSON.stringify({choices:[{message:{content:'已收到项目查询。'}}]})));
    vi.stubGlobal('fetch', fallback);
    const send = (content: string, request_id: string) => app.inject({url:endpoint+'/messages',method:'POST',headers:{cookie},payload:{conversation_id:id,request_id,content}});
    await send('你好！','greeting');
    worker.tick(); await worker.drain();
    expect(luna).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    await send('你好，请总结项目进展','normal');
    worker.tick(); await worker.drain();
    expect(luna).toHaveBeenCalledTimes(1);
    expect(fallback).toHaveBeenCalledTimes(1);
    const history = (await app.inject({url:endpoint+'/conversations/'+id,headers:{cookie}})).json();
    expect(history.messages.map((message: {content:string;status:string}) => [message.content,message.status])).toEqual([
      ['你好！','done'], ['你好！有什么项目需要我帮你协调？','done'],
      ['你好，请总结项目进展','done'], ['已收到项目查询。','done'],
    ]);
  });

  it('processes inbox and delivers direct replies without waiting for the polling interval', async () => {
    vi.useFakeTimers({toFake:['setInterval','clearInterval']});
    try {
      const created = await app.inject({url:endpoint+'/channel-tabs',method:'POST',headers:{cookie},payload:{name:'即时响应'}});
      const {id} = created.json();
      worker.start();
      const request = {conversation_id:id,request_id:'immediate-greeting',content:'你好'};
      expect((await app.inject({url:endpoint+'/messages',method:'POST',headers:{cookie},payload:request})).statusCode).toBe(202);
      expect((await app.inject({url:endpoint+'/messages',method:'POST',headers:{cookie},payload:request})).json().duplicate).toBe(true);
      // The reconciliation interval is frozen while the real event loop drains the inbox.
      await new Promise<void>(resolve => setImmediate(resolve));
      await worker.drain();
      const answers = getDb().prepare("SELECT content FROM platform_ai_messages WHERE role='assistant' AND conversation_id=?").all(id);
      expect(answers).toEqual([{content:'你好！有什么项目需要我帮你协调？'}]);
      expect(getDb().prepare("SELECT status FROM platform_ai_outbox WHERE conversation_id=?").all(id)).toEqual([{status:'sent'}]);
    } finally {await worker.stop();vi.useRealTimers();}
  });

  it('shows the selected chat context with current binding and ownership checks', async () => {
    const channel = boundChannel();
    const first = incoming(channel, 'first', '我的问题');
    const second = incoming(channel, 'second', '另一段聊天');
    const checkpoint = [
      {role:'user',content:'我的问题',runtime_context:'平台运行信息',wecom_notices:[{route_id:'internal-route',project:'研发',tab:'交付',content:'上一份报告',delivered_at:'2026-12-02'}]},
      {role:'assistant',content:null,tool_calls:[{function:{name:'read_tab',arguments:'private-operation'}}]},
      {role:'tool',content:'private-result'},
    ];
    getDb().prepare("UPDATE platform_ai_messages SET status='processing',checkpoint=? WHERE id=?").run(JSON.stringify(checkpoint),first.message_id);
    const url = (id: string) => endpoint+'/conversations/'+id+'/context';
    const discovery = buildAgentDocsApiSearch(app).search('会话上下文',effectivePermissions(userId),5);
    expect(discovery).toContainEqual(expect.objectContaining({endpoint_id:'GET /api/platform-ai/conversations/:id/context',invoke:true}));
    const active = await app.inject({url:url(first.conversation_id),headers:{cookie}});
    expect(active.statusCode).toBe(200);
    expect(active.json()).toMatchObject({source:'active',prompt:expect.any(String),messages:[
      {role:'user',content:'我的问题',runtime_context:'平台运行信息',notices:[{project:'研发',tab:'交付',content:'上一份报告'}]},
      {role:'assistant',tools:['read_tab']},
    ]});
    expect(active.body).not.toMatch(/private-operation|private-result|internal-route|另一段聊天/);
    expect((await app.inject({url:url(second.conversation_id),headers:{cookie}})).json()).toMatchObject({source:'retained',messages:[]});
    expect((await app.inject({url:url(first.conversation_id),headers:{cookie:otherCookie}})).statusCode).toBe(404);
    getDb().prepare("DELETE FROM platform_ai_bindings WHERE id='binding1'").run();
    expect((await app.inject({url:url(first.conversation_id),headers:{cookie}})).statusCode).toBe(404);
  });

  it('creates an independent manager and uses its prompt while keeping report verdicts and source material', async () => {
    const req = {url:endpoint + '/channel-tabs',headers:{cookie}};
    expect(buildAgentDocsApiSearch(app).describe('GET /api/platform-ai/channel-tabs',effectivePermissions(userId))).toMatchObject({access:'platform'});
    const created = await app.inject({...req,method:'POST',payload:{name:'跨项目协调',prompt:'只汇报已交付的结论'}});
    expect(created.statusCode).toBe(201);
    const {id} = created.json();
    expect((await app.inject({...req,url:req.url+'/'+id,method:'PUT',headers:{cookie:otherCookie},payload:{name:'非所有者',prompt:''}})).statusCode).toBe(404);
    expect((await app.inject(req)).json().tabs[0]).toMatchObject({id,name:'跨项目协调',channel_id:null,conversations:[{id}]});
    const model = vi.spyOn(codex,'runChannelModel').mockResolvedValueOnce({reply:{role:'assistant',content:'这是独立标签页。'},account:'测试账号'});
    const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6CsAAAAAASUVORK5CYII=';
    const payload = {conversation_id:id,request_id:'manager-question',content:'汇总当前任务',images:[png]};
    const input = await app.inject({url:endpoint+'/messages',method:'POST',headers:{cookie},payload});
    const repeated = await app.inject({url:endpoint+'/messages',method:'POST',headers:{cookie},payload});
    expect(repeated.json().duplicate).toBe(true);
    expect(getDb().prepare('SELECT count(*) AS count FROM platform_ai_attachments').get()).toEqual({count:1});
    const invalid = await app.inject({url:endpoint+'/messages',method:'POST',headers:{cookie},payload:{...payload,request_id:'invalid',images:['c2NyaXB0']}});
    expect(invalid.statusCode).toBe(400);
    expect(input.statusCode).toBe(202);
    worker.tick(); await worker.drain();
    expect(JSON.stringify(model.mock.calls[0][1].messages[0])).toContain('只汇报已交付的结论');
    expect(JSON.stringify(model.mock.calls[0][1].messages.at(-1))).toContain('data:image/png;base64,' + png);
    createProject();
    const task = trackTask(getConversation(id)!,'s-channel','协调',0,'ref');
    getDb().prepare("UPDATE platform_ai_tasks SET status='reported_complete' WHERE id=?").run(task.id);
    enqueueNotice(id,`task:${task.id}:done`,'完整原文');
    model.mockRejectedValueOnce(new AiClientBusyError())
      .mockResolvedValueOnce({reply:{role:'assistant',content:JSON.stringify({action:'hold',content:''})},account:'测试账号'});
    worker.tick(); await worker.drain();
    const outbox = getDb().prepare('SELECT status, attempts, error FROM platform_ai_outbox WHERE dedupe_key=?');
    expect(outbox.get(`task:${task.id}:done`)).toEqual({status:'pending',attempts:0,error:null});
    getDb().prepare('UPDATE platform_ai_outbox SET available_at=0 WHERE dedupe_key=?').run(`task:${task.id}:done`);
    worker.tick(); await worker.drain();
    const history = (await app.inject({url:endpoint+'/conversations/'+id,headers:{cookie}})).json().messages;
    expect(history).toContainEqual(expect.objectContaining({role:'notice',content:'完整原文',report:{status:'cancelled',error:'项目经理已保留在网页',content:''}}));
    expect(JSON.stringify(model.mock.calls[1][1].messages[0])).toContain('只汇报已交付的结论');
    expect(model.mock.calls[1][1].tools).toBeUndefined();
    expect(model.mock.calls[1][4]?.background).toBe(true);
  });
});

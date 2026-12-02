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
    model.mockResolvedValueOnce({reply:{role:'assistant',content:JSON.stringify({action:'hold',content:''})},account:'测试账号'});
    worker.tick(); await worker.drain();
    const history = (await app.inject({url:endpoint+'/conversations/'+id,headers:{cookie}})).json().messages;
    expect(history).toContainEqual(expect.objectContaining({role:'notice',content:'完整原文',report:{status:'cancelled',error:'项目经理已保留在网页',content:''}}));
    expect(JSON.stringify(model.mock.calls[1][1].messages[0])).toContain('只汇报已交付的结论');
    expect(model.mock.calls[1][1].tools).toBeUndefined();
  });
});

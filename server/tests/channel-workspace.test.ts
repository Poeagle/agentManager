import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { authHook,createSession,createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { platformAiRoutes } from '../src/routes/platform-ai.js';
import { updateAiConfig } from '../src/services/platform-ai/config.js';
import { saveChannel } from '../src/services/platform-ai/channels.js';
import { acceptChannelMessage } from '../src/services/platform-ai/ingress.js';
import { authorizeProjectNotice, completionNotice, saveProjectNotification } from '../src/services/platform-ai/project-notifications.js';
import { installPlatformApiRegistry } from '../src/services/platform-ai/api-registry.js';
import websocket from '@fastify/websocket';
import { agentRoutes } from '../src/routes/agent.js';
import { skillsRoutes } from '../src/routes/skills.js';
import { agentDocsRoutes } from '../src/routes/agent-docs.js';
import { getAgent } from '../src/services/agents/index.js';
import { agentDocsLaunch } from '../src/services/agent-docs.js';
import * as manager from '../src/services/session-manager.js';
import * as reader from '../src/services/conversation-reader.js';
import { PlatformAiWorker } from '../src/services/platform-ai/worker.js';
import { reconcileChannelSession, wakeChannelSession } from '../src/services/platform-ai/channel-session.js';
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
  await app.register(websocket);
  installPlatformApiRegistry(app);
  app.addHook('onRequest', authHook);
  await app.register(agentRoutes, {prefix:'/api'});
  await app.register(agentDocsRoutes, {prefix:'/api'});
  await app.register(skillsRoutes, {prefix:'/api'});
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


  it('binds a durable native session, uses standard scope and injects the Super Agent role', async () => {
    const launch = vi.spyOn(manager,'spawnSession').mockImplementation(async id => {
      getDb().prepare("UPDATE sessions SET native_session_id='native-fixture',status='running' WHERE id=?").run(id);
    });
    const response = await app.inject({url:endpoint+'/channel-tabs',method:'POST',headers:{cookie},
      payload:{name:'研发协调',prompt:'只汇报已交付的结论'}});
    const {id} = response.json();
    const path = endpoint+'/channel-tabs/conversations/'+id+'/session';
    expect((await app.inject({url:path,method:'POST',headers:{cookie:otherCookie}})).statusCode).toBe(404);
    const [first,second] = await Promise.all([0,1].map(() => app.inject({url:path,method:'POST',headers:{cookie}})));
    expect(first.statusCode).toBe(200);
    expect(first.json()).toEqual(second.json());
    expect(launch).toHaveBeenCalledOnce();
    const session = manager.getSession(first.json().session_id)!;
    expect(session).toMatchObject({project_id:null,agent_id:'codex',agent_session_host:'managed',native_session_id:'native-fixture'});
    const authorization = 'Bearer '+agentDocsLaunch(session)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
    expect((await app.inject({url:'/api/agent-docs/capabilities',headers:{authorization}})).json()).toMatchObject({source_tab_id:session.id,project_id:null});
    expect((await app.inject({url:'/api/skills/tab',headers:{authorization}})).json().skills).toContainEqual(expect.objectContaining({id:'agent-docs'}));
    await expect((await import('../src/services/agents/session.js')).sessionPlatformTools(session).then(value => value.platformToolInstructions)).resolves.toContain('只汇报已交付的结论');
    const old = await app.inject({url:endpoint+'/messages',method:'POST',headers:{cookie},payload:{conversation_id:id,request_id:'removed-path',content:'你好'}});
    expect(old.statusCode).toBe(409);
  });

  it('deduplicates inbound delivery and reconciles only the associated native turn across ticks', async () => {
    const channel = boundChannel();
    const reply = {received_at:Date.now()};
    const submit = vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
    vi.spyOn(manager,'spawnSession').mockImplementation(async id => {
      getDb().prepare("UPDATE sessions SET native_session_id='native-inbound',status='running' WHERE id=?").run(id);
    });
    const {conversation_id,message_id} = acceptChannelMessage({...channel,secrets:{}},
      {chatId:'receiver',externalUserId:'external-owner',messageId:'provider-input',content:'你好',replyContext:reply});
    expect(acceptChannelMessage({...channel,secrets:{}},
      {chatId:'receiver',externalUserId:'external-owner',messageId:'provider-input',content:'你好',replyContext:reply}).duplicate).toBe(true);
    worker.tick(); await worker.drain();
    expect(submit).toHaveBeenCalledOnce();
    expect(submit.mock.calls[0].slice(1,3)).toEqual(['你好',message_id]);
    const sessionId = getConversation(conversation_id)!.session_id!;
    const messages = [
      {id:'other',role:'assistant' as const,phase:'final' as const,turn_id:'other-turn',text:'其他答案',timestamp:null},
      {id:'our-input',role:'user' as const,turn_id:'our-turn',client_id:message_id,text:'你好',timestamp:null},
      {id:'our-reply',role:'assistant' as const,phase:'final' as const,turn_id:'our-turn',text:'你好！',timestamp:null},
    ];
    vi.spyOn(reader,'readConversation').mockResolvedValue({messages,metadata:null,cache_drops:[],has_more:false,
      statistics:[],reset:false,generation:'test',available:true});
    expect(wakeChannelSession(sessionId)).toBe(1);
    await reconcileChannelSession(sessionId, Date.now());
    await reconcileChannelSession(sessionId, Date.now());
    expect(getDb().prepare('SELECT dedupe_key,content FROM platform_ai_outbox WHERE conversation_id=?').all(conversation_id))
      .toEqual([{dedupe_key:'reply:'+message_id, content:'你好！'}]);
    getDb().prepare("DELETE FROM platform_ai_bindings WHERE id='binding1'").run();
    expect((await app.inject({url:'/api/sessions/'+sessionId+'/conversation',headers:{cookie}})).statusCode).toBe(404);
  });

  it.each([
    {verdict:'{"action":"hold","content":""}', status:'cancelled', error:'项目经理已保留在网页'},
    {verdict:'格式无法识别', status:'failed', error:'Super Agent 的汇报格式无效'},
  ])('records $status from the native assessment of an already-read result', async ({verdict,status,error}) => {
    const response = await app.inject({url:endpoint+'/channel-tabs',method:'POST',headers:{cookie},payload:{name:'项目经理'}});
    const {id} = response.json();
    vi.spyOn(manager,'spawnSession').mockImplementation(async sessionId => {
      getDb().prepare("UPDATE sessions SET native_session_id='native-report',status='running' WHERE id=?").run(sessionId);
    });
    const submit = vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
    createProject();
    const task = trackTask(getConversation(id)!,'s-channel','协调',0,'ref');
    getDb().prepare("UPDATE platform_ai_tasks SET status='reported_complete' WHERE id=?").run(task.id);
    const key = `task:${task.id}:done`;
    const time = new Date(Date.now() - 11_000).toISOString();
    const {lastInsertRowid} = getDb().prepare(`INSERT INTO notifications
      (user_id,session_id,native_id,source_id,message_id,kind,state,title,body,read_at,created_at,updated_at)
      VALUES (?,'s-channel','native-channel','result-1','result-1','result','info','完成','完整原文',?,?,?)`)
      .run(userId,time,time,time);
    enqueueNotice(id,key,'**研发 / 开发**\n\n完整原文',{
      personal_notification_id:Number(lastInsertRowid),
      completion:completionNotice('s-channel','完整原文',time),
    });
    worker.tick(); await worker.drain();
    worker.tick(); await worker.drain();
    expect(submit).toHaveBeenCalledOnce();
    expect(submit.mock.calls[0][1]).toContain('完整原文');
    expect(submit.mock.calls[0][1]).toContain('"read_on_web":true');
    expect(submit.mock.calls[0][1]).toContain('主动判断这条项目结果是否值得打扰用户');
    const clientId = submit.mock.calls[0][2];
    const sessionId = getConversation(id)!.session_id!;
    vi.spyOn(reader,'readConversation').mockResolvedValue({messages:[
      {id:'report-input',role:'user',client_id:clientId,turn_id:'report-turn',text:submit.mock.calls[0][1],timestamp:null},
      {id:'report-output',role:'assistant',phase:'final',turn_id:'report-turn',text:verdict,timestamp:null},
    ],metadata:null,cache_drops:[],has_more:false,statistics:[],reset:false,generation:'test',available:true});
    wakeChannelSession(sessionId);
    await reconcileChannelSession(sessionId, Date.now());
    worker.tick(); await worker.drain();
    const history = (await app.inject({url:endpoint+'/conversations/'+id,headers:{cookie}})).json().messages;
    expect(history).toEqual([expect.objectContaining({role:'notice',content:expect.stringContaining('完整原文'),
      report:{status,error,content:''}})]);
  });
});

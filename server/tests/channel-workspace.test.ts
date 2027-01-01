import Fastify, { type FastifyInstance } from 'fastify';
import {mkdirSync, mkdtempSync, realpathSync, rmSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {SUPER_AGENT_PROMPT} from '../src/services/platform-ai/channel-tabs.js';
import {sessionWorkspacePath} from '../src/services/agents/session.js';
import {privateResourcePath} from '../src/services/shared-resources/path-guard.js';
import * as claudeArchive from '../src/services/agents/claude/archive.js';
import {ensureClaudeRuntime, releaseClaudeRuntime} from '../src/services/agents/claude/sdk-runtime.js';
import {saveEngineHistory} from '../src/services/engine-transfer.js';
import {engineHistoryBlock} from '../src/shared/conversation-context.js';
import { afterEach,beforeEach,describe,expect,it,vi } from 'vitest';
import { authHook,createSession,createUser,setProjectToolAccess } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { platformAiRoutes } from '../src/routes/platform-ai.js';
import { saveFeatureLimits } from '../src/services/feature-permissions.js';
import { setRoleGrants, setUserRoles } from '../src/services/rbac.js';
import { projectChannelInputs } from '../src/services/platform-ai/channel-inputs.js';
import { decodeQqMessage, saveChannel } from '../src/services/platform-ai/channels.js';
import { setBotTransport } from '../src/services/platform-ai/channel-runtime.js';
import { DEFAULT_SEND_GUARD, SEND_GUARD_KEY } from '../src/services/send-guard-policy.js';
import { acceptChannelMessage } from '../src/services/platform-ai/ingress.js';
import { authorizeProjectNotice, completionNotice, notificationRecipients, saveProjectNotification } from '../src/services/platform-ai/project-notifications.js';
import { installPlatformApiRegistry } from '../src/services/platform-ai/api-registry.js';
import websocket from '@fastify/websocket';
import { agentRoutes } from '../src/routes/agent.js';
import { sessionRoutes } from '../src/routes/sessions.js';
import { skillsRoutes } from '../src/routes/skills.js';
import { agentDocsRoutes } from '../src/routes/agent-docs.js';
import { agentDescriptors, getAgent } from '../src/services/agents/index.js';
import { freehand, workspaceMode } from '../src/services/agents/freehand/driver.js';
import { detachManagedAgent } from '../src/services/agents/host.js';
import { AgentAccountHandoffError, AgentSubmissionError } from '../src/services/agents/submission.js';
import * as dreams from '../src/services/knowledge-dreams.js';
import { agentDocsLaunch, agentDocsAllowed, channelRequestId, channelReportPending } from '../src/services/agent-docs.js';
import { getAgentDocsBatch, openAgentDocsBatch } from '../src/services/agent-docs-batches.js';
import { listTabConversationMemory } from '../src/services/tab-conversation-memory.js';
import * as manager from '../src/services/session-manager.js';
import * as reader from '../src/services/conversation-reader.js';
import { platformApi } from '../src/services/platform-ai/tools.js';
import { PlatformAiWorker } from '../src/services/platform-ai/worker.js';
import { ensureChannelSession, recordChannelContinuation, reconcileChannelSession, wakeChannelSession } from '../src/services/platform-ai/channel-session.js';
import { findOrCreateConversation, getConversation, enqueueNotice, trackTask } from '../src/services/platform-ai/store.js';
import { createTestDatabase } from './helpers/database.js';
import { displayablePlatformDeveloperContext } from '../src/shared/conversation-context.js';
import { parseBriefContext } from '../src/shared/conversation-brief.js';

let cleanup: () => void;
let directory: string;
let managedSession: string | undefined;
let app: FastifyInstance;
let worker: PlatformAiWorker;
let userId: string;
let otherUserId: string;
let cookie: string;
let otherCookie: string;
beforeEach(async () => {
  ({cleanup,dir:directory} = createTestDatabase());
  managedSession = undefined;
  userId = createUser({username: 'channels-owner', password: 'test-password', role:'admin'}).id;
  otherUserId = createUser({username: 'other-owner', password: 'test-password', role:'admin'}).id;
  cookie = 'agentmanager_session=' + createSession(userId);
  otherCookie = 'agentmanager_session=' + createSession(otherUserId);
  app = Fastify();
  await app.register(websocket);
  installPlatformApiRegistry(app);
  app.addHook('onRequest', authHook);
  await app.register(agentRoutes, {prefix:'/api'});
  await app.register(sessionRoutes, {prefix:'/api'});
  await app.register(agentDocsRoutes, {prefix:'/api'});
  await app.register(skillsRoutes, {prefix:'/api'});
  await app.register(platformAiRoutes, {prefix: '/api', runWorker: false});
  await app.ready();
  worker = new PlatformAiWorker(app);
});
afterEach(async () => {
  await worker.stop();
  if (managedSession) detachManagedAgent(managedSession);
  await app.close();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  cleanup();
});
const endpoint = '/api/platform-ai';
function boundChannel(kind: 'qq' | 'wecom_bot' = 'wecom_bot') {
  const channel = kind === 'qq'
    ? saveChannel({name:'QQ', kind, enabled:true, config:{app_id:'channels-test'}, secrets:{app_secret:'test-secret'}})
    : saveChannel({name:'企微', kind, enabled:true, config:{bot_id:'channels-test'}, secrets:{bot_secret:'test-secret'}});
  getDb().prepare('INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES(?,?,?,?)').run('binding1',channel.id,'external-owner',userId);
  return channel;
}
function incoming(channel: ReturnType<typeof boundChannel>, chatId: string, content: string) {
  const result=acceptChannelMessage({...channel,secrets:{}}, {chatId,externalUserId:'external-owner',messageId:'original-'+chatId,content,replyContext:{received_at:Date.now()}});
  getDb().prepare("UPDATE platform_ai_messages SET status='done' WHERE id=?").run(result.message_id);
  return result;
}
// incoming() represents an already answered input. Activate its transport
// receipt only for the duration of a simulated user-driven dispatch.
function activateUserInput(messageId:string,nativeId:string) {
  const db=getDb();
  db.prepare(`UPDATE platform_ai_messages SET status='native_pending',
    reply_context=json_set(reply_context,'$.native_submission',json(?)) WHERE id=?`)
    .run(JSON.stringify({native_id:nativeId,client_id:messageId,started_at:Date.now(),user_request:true}),messageId);
  return ()=>db.prepare("UPDATE platform_ai_messages SET status='done' WHERE id=?").run(messageId);
}

function mockIdleChannel() {
  const adapter = getAgent('codex');
  vi.spyOn(adapter.runtime,'read').mockImplementation(async context => ({
    source:'fixture',session_id:context.nativeId,state:'idle',observed_at:new Date().toISOString(),last_activity_at:null,reason:'',
  }));
  vi.spyOn(adapter.input,'hasQueuedFollowUp').mockResolvedValue(false);
}
function createProject() {
  getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('p-channel','研发','/test/channel',?)").run(userId);
  getDb().prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id) VALUES('s-channel','p-channel','开发','running','session','codex','native-channel',?)").run(userId);
}

// Exercise the actual examples with fixture IDs through the existing channel tests.
function coordinatorExample(action:'send'|'channel_update') {
  const guide = readFileSync(new URL('../src/data/agent-skills/agent-docs/references/messages.md', import.meta.url), 'utf8');
  const examples = guide.split('## 中途回复与派工')[1].split('\n## ')[0]
    .split('\n').filter(line=>line.startsWith('{')).map(line=>JSON.parse(line));
  const example = examples.find(item=>item.action===action);
  expect(example,action).toBeDefined();
  expect(example).toMatchObject({request_id:'<request_id>',text:expect.any(String)});
  const {action:_, ...payload}=example;
  return payload;
}

it('keeps channel controls without prescribing a script for each reply', () => {
  expect(SUPER_AGENT_PROMPT).not.toMatch(/最后问一个具体问题|能马上派工就先派|第一句就回答/);
  expect(SUPER_AGENT_PROMPT).toContain('自主判断');
  expect(SUPER_AGENT_PROMPT).toContain('messages.md');
  expect(SUPER_AGENT_PROMPT).not.toContain('<request_id>');
  expect(SUPER_AGENT_PROMPT).toContain('仅用户明确要求直发');
  expect(SUPER_AGENT_PROMPT).toContain('重试沿用原 ID 和参数');
});

describe('persistent channel workspace', () => {
  it('keeps a visible QQ private chat separate from web message submission', async () => {
    const {conversation_id} = incoming(boundChannel('qq'), 'external-owner', '查看设计稿');
    const tabs = await app.inject({url: endpoint + '/channel-tabs', headers: {cookie}});
    expect(tabs.json().tabs).toMatchObject([{kind: 'qq', conversations: [
      {id: conversation_id, kind: 'single', binding_id: 'binding1', can_send: true},
    ]}]);

    const submit = (actor: string) => app.inject({
      method: 'POST', url: endpoint + '/messages', headers: {cookie: actor},
      payload: {conversation_id, request_id: 'qq-direct', content: '指定的设计稿正文'},
    });
    expect((await submit(otherCookie)).statusCode).toBe(404);
    expect((await submit(cookie)).statusCode).toBe(404);
    const history = await app.inject({url: endpoint + '/conversations/' + conversation_id, headers: {cookie}});
    expect(history.json().messages).toMatchObject([{content: '查看设计稿'}]);
    const deliveries = await app.inject({url: endpoint + '/deliveries', headers: {cookie}});
    expect(deliveries.json().deliveries).toEqual([]);
  });

  it.each(['complete', 'interrupted', 'recovered'])('delivers long QQ text in order (%s)', async scenario => {
    const {conversation_id, message_id} = incoming(boundChannel('qq'), 'receiver', '设计稿');
    const content = '中'.repeat(420) + '\n\n' + '文'.repeat(419) + '第六节';
    const context = {kind:'c2c', msg_id:'original', received_at:Date.now(),
      qq_part_started: scenario === 'recovered' ? 1 : undefined};
    const db = getDb();
    db.prepare(`INSERT INTO platform_ai_outbox(id,conversation_id,dedupe_key,content,reply_context)
      VALUES('long',?,?,?,?)`).run(conversation_id,'reply:'+message_id,content,JSON.stringify(context));
    const parts: string[] = [];
    const sequences = new Set<number>();
    vi.stubGlobal('fetch', async (url:string, options:RequestInit) => {
      if (url.includes('getAppAccessToken')) return Response.json({access_token:'test-token'});
      const payload = JSON.parse(options.body as string);
      parts.push(payload.markdown.content);
      sequences.add(payload.msg_seq);
      if (scenario === 'interrupted' && parts.length === 2) throw new Error('connection lost');
      return Response.json({id:'sent'});
    });
    worker.tick(); await worker.drain();
    const row = db.prepare("SELECT status FROM platform_ai_outbox WHERE id='long'").get();
    expect(row).toEqual({status:scenario === 'complete' ? 'sent' : 'failed'});
    if (scenario === 'recovered') return expect(parts).toEqual([]);
    expect(parts).toEqual(['（1/2）\n' + content.slice(0,422), '（2/2）\n' + content.slice(422)]);
    expect(sequences.size).toBe(2);
  });

  it.each(['first','legacy','ambiguous'] as const)('returns the first Claude answer to QQ after an Engine switch (%s)', async scenario => {
    const channel = boundChannel('qq');
    const {conversation_id, message_id} = acceptChannelMessage(channel, {
      chatId:'receiver', externalUserId:'external-owner', messageId:'qq-after-switch', content:'hellohello',
      replyContext:{kind:'c2c',msg_id:'qq-after-switch',received_at:Date.now()},
    });
    const session = await ensureChannelSession(getConversation(conversation_id)!,userId,false);
    const native = '019ff001-1212-7212-8212-121212121212';
    const db = getDb();
    db.prepare(`UPDATE sessions SET agent_id='claude',cli_type='claude',native_session_id=?,claude_session_id=?,
      agent_environment_id=NULL,status='running' WHERE id=?`).run(native,native,session.id);
    saveEngineHistory(session.id,native,'previous context','Codex','full');
    vi.spyOn(claudeArchive,'resolveClaudeDir').mockReturnValue(directory);
    const runtime = ensureClaudeRuntime(native,directory);
    const submit = vi.spyOn(runtime,'submit').mockResolvedValue(true);
    const delivered = vi.fn();
    vi.stubGlobal('fetch',async (url:string, options:RequestInit)=>{
      if (url.includes('getAppAccessToken')) return Response.json({access_token:'test-token'});
      delivered(url,JSON.parse(options.body as string));
      return Response.json({id:'qq-reply'});
    });
    try {
      worker.tick(); await worker.drain();
      expect(submit).toHaveBeenCalledOnce();
      const [text,clientId,,userId,queued] = submit.mock.calls[0];
      expect([text,clientId]).toEqual(['hellohello',message_id]);
      expect(queued).not.toBe(true);
      if (scenario==='first') expect(userId).toEqual(expect.any(String));
      else db.prepare('DELETE FROM conversation_input_links WHERE session_id=?').run(session.id);
      const uuid = userId ?? 'old-user';
      const timestamp = new Date().toISOString();
      const user = {type:'user',uuid,timestamp,message:{role:'user',content:[
        {type:'text',text:engineHistoryBlock('previous context')},{type:'text',text},
      ]}};
      const rows = [user,
        {type:'attachment',uuid:'attached',parentUuid:uuid},
        {type:'assistant',uuid:'reason',parentUuid:'attached',timestamp,message:{role:'assistant',id:'reply',stop_reason:'end_turn',content:[{type:'thinking',thinking:'internal'}]}},
        {type:'assistant',uuid:'answer',parentUuid:'reason',timestamp,message:{role:'assistant',id:'reply',stop_reason:'end_turn',content:[{type:'text',text:'你好！'}]}},
      ];
      if (scenario==='ambiguous') rows.push({...user,uuid:'another-user'});
      writeFileSync(join(directory,native+'.jsonl'),rows.map(row=>JSON.stringify(row)+'\n').join(''));
      for (let attempt=0;attempt<2;attempt++) {
        wakeChannelSession(session.id);
        await reconcileChannelSession(session.id,Date.now());
        worker.tick(); await worker.drain();
      }
      expect(submit).toHaveBeenCalledOnce();
      expect(delivered).toHaveBeenCalledTimes(scenario==='ambiguous'?0:1);
      if (scenario!=='ambiguous') {
        expect(delivered).toHaveBeenCalledWith('https://api.sgroup.qq.com/v2/users/receiver/messages',
          expect.objectContaining({msg_id:'qq-after-switch',markdown:{content:'你好！'}}));
        expect(db.prepare('SELECT status FROM platform_ai_messages WHERE id=?').get(message_id)).toEqual({status:'done'});
      }
    } finally {releaseClaudeRuntime(native);}
  });

  async function createWebAgent(name:string) {
    const result = await app.inject({method:'POST',url:endpoint+'/channel-tabs',headers:{cookie},payload:{name}});
    expect(result.statusCode).toBe(201);
    return result.json().id as string;
  }

  const deleteChat = (id:string, auth=cookie) => app.inject({
    method:'DELETE',url:endpoint+'/conversations/'+id,headers:{cookie:auth},
  });

  it('deletes only a web agent owned by the signed-in browser user, even before first open', async () => {
    const id = await createWebAgent('用量');
    const other = await createWebAgent('用量');
    const unrelated = findOrCreateConversation({userId,externalUserId:userId,chatId:'web:other'},'普通对话');
    expect((await deleteChat(unrelated.id)).statusCode).toBe(404);
    expect((await deleteChat(id,otherCookie)).statusCode).toBe(404);
    const internal = createSession(userId,{kind:'internal',ip:null,userAgent:null});
    expect((await deleteChat(id,'agentmanager_session='+internal)).statusCode).toBe(403);
    expect((await deleteChat(id)).statusCode).toBe(200);
    expect((await deleteChat(id)).statusCode).toBe(404);
    expect(getConversation(id,true)).toBeUndefined();
    expect(getConversation(unrelated.id)).toBeDefined();
    expect((await app.inject({url:endpoint+'/channel-tabs',headers:{cookie}})).json().tabs).toMatchObject([{id:other}]);

    getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(userId);
    getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('reviewer','Reviewer')").run();
    setRoleGrants('reviewer',{agent_api:'read'});
    setUserRoles(userId,['reviewer']);
    expect((await deleteChat(other)).statusCode).toBe(403);
    setRoleGrants('reviewer',{agent_api:'write'});
    saveFeatureLimits('user_id',userId,{platform_ai:'write'});
    expect((await deleteChat(other)).json()).toMatchObject({permission:'platform_ai',required:'delete'});
    expect(getConversation(other)).toBeDefined();
    saveFeatureLimits('user_id',userId,{});
    expect((await deleteChat(other)).statusCode).toBe(200);
  });

  it('keeps a closed web agent hidden through failure and retry, removing only its tasks and subscriptions', async () => {
    const id = await createWebAgent('用量');
    const kept = await createWebAgent('JIRA');
    const open = (target:string) => app.inject({method:'POST',url:endpoint+'/channel-tabs/conversations/'+target+'/session',
      headers:{cookie},payload:{activate:false}});
    const session = (await open(id)).json().session_id;
    const retained = (await open(kept)).json().session_id;
    createProject();
    const subscribe = (target:string) => saveProjectNotification(userId,{
      project_id:'p-channel',recipient_id:'manager:'+target,enabled:true,on_complete:true,on_input:true,
    });
    subscribe(id);
    subscribe(kept);
    const db = getDb();
    for (const target of [session,retained]) db.prepare(`INSERT INTO scheduled_tasks(id,user_id,target_type,target_session_id,name,prompt,schedule_kind,schedule_value)
      VALUES(?,?,'existing',?,'定时任务','执行','interval','10')`).run(target,userId,target);
    const tabs = async () => (await app.inject({url:endpoint+'/channel-tabs',headers:{cookie}})).json().tabs;
    const recipients = () => notificationRecipients(userId).map(r=>r.id);
    expect(recipients()).toContain('manager:'+id);
    vi.spyOn(manager,'waitForStoppedSessionLifecycle').mockRejectedValueOnce(Object.assign(Error('stop failed'),{code:'EPERM'}));
    expect((await deleteChat(id)).statusCode).toBe(202);
    expect(await tabs()).toMatchObject([{id:kept}]);
    expect(recipients()).toEqual(['manager:'+kept]);
    expect(db.prepare('SELECT target_session_id FROM scheduled_tasks').all()).toEqual([{target_session_id:retained}]);
    await expect.poll(() => db.prepare("SELECT 1 FROM notifications WHERE session_id=? AND source_id='tab:deletion-failed'").get(session)).toBeDefined();
    expect((await open(id)).statusCode).toBe(404);
    expect(await tabs()).toMatchObject([{id:kept}]);
    const retry = (auth:string) => app.inject({method:'DELETE',url:'/api/sessions/'+session+'/record?close_tab=true',headers:{cookie:auth}});
    expect((await retry(otherCookie)).statusCode).toBe(404);
    expect((await retry(cookie)).statusCode).toBe(202);
    await expect.poll(() => manager.getSession(session)).toBeNull();
    expect(getConversation(id,true)).toBeUndefined();
    expect(db.prepare('SELECT id FROM platform_ai_channel_tabs').all()).toEqual([{id:kept}]);
    expect(db.prepare('SELECT conversation_id FROM platform_ai_project_notifications').all()).toEqual([{conversation_id:kept}]);
    expect(getConversation(kept)?.session_id).toBe(retained);
  });

  it('deletes one unopened channel chat without removing its binding or another chat', async () => {
    const channel = boundChannel();
    const removed = incoming(channel,'external-owner','待删除私聊');
    const retained = incoming(channel,'target-group','保留群聊');
    const remove = (auth:string) => app.inject({method:'DELETE',url:endpoint+'/conversations/'+removed.conversation_id,headers:{cookie:auth}});
    expect((await remove(otherCookie)).statusCode).toBe(404);
    const agentCookie = 'agentmanager_session='+createSession(userId,{kind:'internal',ip:null,userAgent:null});
    expect((await remove(agentCookie)).statusCode).toBe(403);
    expect((await remove(cookie)).statusCode).toBe(200);
    expect(getConversation(removed.conversation_id)).toBeUndefined();
    expect(getConversation(retained.conversation_id)).toBeDefined();
    expect(getDb().prepare('SELECT 1 FROM platform_ai_messages WHERE id=?').get(removed.message_id)).toBeUndefined();
    const next = incoming(channel,'external-owner','新的私聊消息');
    expect(next.conversation_id).not.toBe(removed.conversation_id);
  });

  it('closes a bound channel agent, hides its chat during cleanup and can retry a failed stop', async () => {
    const channel = boundChannel();
    const removed = incoming(channel,'external-owner','待清理的对话');
    const chatId = removed.conversation_id;
    const prepared = await app.inject({method:'POST',url:endpoint+'/channel-tabs/conversations/'+chatId+'/session',
      headers:{cookie},payload:{activate:false}});
    expect(prepared.statusCode).toBe(200);
    const {session_id} = prepared.json();
    createProject();
    const rule = saveProjectNotification(userId,{
      project_id:'p-channel',recipient_id:'chat:'+chatId,enabled:true,on_complete:true,on_input:true,
    });
    getDb().prepare(`INSERT INTO scheduled_tasks(id,user_id,target_type,target_session_id,name,prompt,schedule_kind,schedule_value)
      VALUES('chat-schedule',?,'existing',?,'定时任务','执行','interval','10')`).run(userId,session_id);
    let finishStop!: () => void;
    const stopping = new Promise<void>(resolve => {finishStop=resolve;});
    const stop = vi.spyOn(manager,'killSession');
    vi.spyOn(manager,'waitForStoppedSessionLifecycle').mockImplementationOnce(async () => {
      await stopping;
      throw Object.assign(Error('test stop did not finish'),{code:'EPERM'});
    });
    try {
      const remove = await app.inject({method:'DELETE',url:endpoint+'/conversations/'+chatId,headers:{cookie}});
      expect(remove.statusCode).toBe(202);
      expect(getDb().prepare("SELECT 1 FROM scheduled_tasks WHERE id='chat-schedule'").get()).toBeUndefined();
      expect(getConversation(chatId)).toBeUndefined();
      expect(getConversation(chatId,true)?.session_id).toBe(session_id);
      const snapshot = await app.inject({url:endpoint+'/channel-tabs',headers:{cookie}});
      expect(snapshot.json().tabs[0].conversations).toEqual([]);
      expect((await app.inject({url:endpoint+'/conversations/'+chatId,headers:{cookie}})).statusCode).toBe(404);
      expect(() => incoming(channel,'external-owner','清理期间的私聊消息')).toThrow('旧会话正在清理');
      const other = incoming(channel,'target-group','不受影响的群聊消息');
      expect(getConversation(other.conversation_id)).toBeDefined();
    } finally {finishStop();}
    await expect.poll(() => getDb().prepare('SELECT state FROM session_record_deletions WHERE session_id=?').get(session_id))
      .toEqual({state:'failed'});
    expect(stop).toHaveBeenCalledWith(session_id);
    expect(getDb().prepare('SELECT 1 FROM notifications WHERE session_id=? AND source_id=?').get(session_id,'tab:deletion-failed')).toBeDefined();
    const retryUrl = '/api/sessions/'+session_id+'/record?close_tab=true';
    expect((await app.inject({method:'DELETE',url:retryUrl,headers:{cookie:otherCookie}})).statusCode).toBe(404);
    expect((await app.inject({method:'DELETE',url:retryUrl,headers:{cookie}})).statusCode).toBe(202);
    await expect.poll(() => manager.getSession(session_id)).toBeNull();
    expect(getConversation(chatId,true)).toBeUndefined();
    expect(getDb().prepare('SELECT 1 FROM platform_ai_project_notifications WHERE id=?').get(rule.id)).toBeUndefined();
    expect(manager.getSession('s-channel')).not.toBeNull();
    const next = incoming(channel,'external-owner','清理后的新私聊消息');
    expect(next.conversation_id).not.toBe(chatId);
  });

  it('binds the observed group chat and reuses it for the sender’s next message', async () => {
    const channel = boundChannel();
    const external_user_id = 'observed-sender';
    const send = (messageId: string, chatId: string) => acceptChannelMessage(channel,{
      externalUserId:external_user_id,chatId,messageId,content:'群聊消息',replyContext:{},
    });
    const bind = (chat_id: string, auth = cookie) => app.inject({method:'POST',url:endpoint+'/bindings',
      headers:{cookie:auth},payload:{channel_id:channel.id,external_user_id,user_id:userId,chat_id}});
    const chats = async () => (await app.inject({url:endpoint+'/channel-tabs',headers:{cookie}})).json().tabs[0].conversations;

    expect(() => send('before-binding','older-group')).toThrow('外部用户尚未绑定');
    expect(() => send('latest-source','target-group')).toThrow('外部用户尚未绑定');
    expect(await chats()).toEqual([]);
    expect((await bind('older-group')).statusCode).toBe(409);
    expect(() => send('still-unbound','target-group')).toThrow('外部用户尚未绑定');

    const member = createUser({username:'cannot-bind-group',password:'test-password',role:'member'});
    expect((await bind('target-group','agentmanager_session='+createSession(member.id))).statusCode).toBe(403);
    const bound = await bind('target-group');
    expect(bound.statusCode).toBe(200);
    const {conversation_id} = bound.json();
    expect(await chats()).toEqual([expect.objectContaining({id:conversation_id,address:'target-group',kind:'chat'})]);
    expect((await bind('target-group')).json()).toEqual({ok:true,conversation_id});
    expect(send('group-followup','target-group').conversation_id).toBe(conversation_id);
    expect(await chats()).toHaveLength(1);
  });

  it('saves an identity binding and waits for a message before creating a chat for that user', async () => {
    const channel = boundChannel();
    const externalUserId = 'group-member';
    const bind = (user_id: string) => app.inject({method:'POST',url:endpoint+'/bindings',headers:{cookie},
      payload:{channel_id:channel.id,external_user_id:externalUserId,user_id}});
    const send = (messageId: string, chatId = 'wecom-group') => acceptChannelMessage(channel,{
      externalUserId,chatId,messageId,content:'本群的消息',replyContext:{},
    });
    const chats = (auth: string) => app.inject({url:endpoint+'/channel-tabs',headers:{cookie:auth}})
      .then(response => response.json().tabs[0].conversations);

    expect((await bind(userId)).json()).toEqual({ok:true});
    expect(await chats(cookie)).toEqual([]);
    const groupChat = send('group-message').conversation_id;
    expect(send('group-followup').conversation_id).toBe(groupChat);
    expect(await chats(cookie)).toEqual([expect.objectContaining({id:groupChat,kind:'chat'})]);

    const privateChat = send('first-private-message',externalUserId).conversation_id;
    expect(privateChat).not.toBe(groupChat);
    expect(await chats(cookie)).toContainEqual(expect.objectContaining({id:privateChat,kind:'single'}));

    expect((await bind(otherUserId)).json()).toEqual({ok:true});
    expect(await chats(otherCookie)).toEqual([]);
    const rebound = send('after-rebinding').conversation_id;
    expect(rebound).not.toBe(groupChat);
    expect(await chats(otherCookie)).toEqual([expect.objectContaining({id:rebound,kind:'chat'})]);
    expect(getConversation(groupChat)?.user_id).toBe(userId);
  });

  it('opens a private chat on binding creation and keeps each platform user’s chat separate', async () => {
    const channel = boundChannel();
    const bind = (external_user_id: string, user_id: string, auth = cookie) => app.inject({
      method:'POST', url:endpoint+'/bindings', headers:{cookie:auth},
      payload:{channel_id:channel.id, external_user_id, user_id, open_conversation:true},
    });
    const created = await bind('new-direct-user', userId);
    expect(created.statusCode).toBe(200);
    const id = created.json().conversation_id;
    expect(id).toEqual(expect.any(String));
    expect((await bind('new-direct-user', userId)).json().conversation_id).toBe(id);
    const inbox = acceptChannelMessage({...channel,secrets:{}}, {chatId:'new-direct-user',externalUserId:'new-direct-user',
      messageId:'direct-inbound',content:'第一条私聊消息'});
    expect(inbox.conversation_id).toBe(id);
    const boundOther = await bind('another-direct-user', otherUserId);
    expect(boundOther.statusCode).toBe(200);
    expect(boundOther.json()).toEqual({ok:true});
    const list = async (auth: string) => (await app.inject({url:endpoint+'/channel-tabs',headers:{cookie:auth}})).json().tabs[0].conversations;
    expect(await list(cookie)).toEqual([expect.objectContaining({id, kind:'single', binding_id:expect.any(String)})]);
    expect(await list(otherCookie)).toEqual([expect.objectContaining({address:'another-direct-user', kind:'single'})]);
    const member = createUser({username:'channel-binding-member',password:'test-password',role:'member'});
    expect((await bind('third-direct-user', member.id, 'agentmanager_session='+createSession(member.id))).statusCode).toBe(403);
    const rebound = await bind('new-direct-user', otherUserId);
    expect(rebound.statusCode).toBe(200);
    expect(await list(otherCookie)).toContainEqual(expect.objectContaining({id:expect.not.stringMatching(id),address:'new-direct-user'}));
    expect((await app.inject({url:endpoint+'/conversations/'+id,headers:{cookie:otherCookie}})).statusCode).toBe(404);
    expect((await app.inject({url:endpoint+'/conversations/'+id,headers:{cookie}})).statusCode).toBe(404);
    expect(getConversation(id)?.user_id).toBe(userId);
  });

  it('creates a recoverable personal channel tab before mapping and retrieves only its Bot Secret on demand', async () => {
    const botSecret = 'generated-test-bot-secret';
    const otherChannel = saveChannel({name:'另一条连接', kind:'wecom_bot', enabled:false});
    const created = await app.inject({method:'POST',url:endpoint+'/channels?create_tab=true',headers:{cookie},
      payload:{name:'新企微',kind:'wecom_bot',enabled:false,config:{bot_id:'fixture-bot'},secrets:{bot_secret:botSecret}}});
    expect(created.statusCode).toBe(200);
    const {channel} = created.json();
    expect(created.body).not.toContain(botSecret);
    const tabList = await app.inject({url:endpoint+'/channel-tabs',headers:{cookie}});
    expect(tabList.json().tabs).toMatchObject([{channel_id:channel.id,kind:'wecom_bot',conversations:[]}]);
    expect((await app.inject({url:endpoint+'/channel-tabs',headers:{cookie:otherCookie}})).json()).toEqual({tabs:[]});
    const settings = await app.inject({url:endpoint+'/channels?channel_id='+channel.id,headers:{cookie}});
    expect(settings.json()).toMatchObject({channels:[{id:channel.id,secret_fields_configured:['bot_secret']}],bindings:[]});
    expect(settings.body).not.toContain(botSecret);
    expect(settings.body).not.toContain(otherChannel.id);
    const url = endpoint+'/channels/'+channel.id+'/bot-secret';
    expect((await app.inject({method:'POST',url})).statusCode).toBe(401);
    expect((await app.inject({method:'POST',url,headers:{cookie:otherCookie}})).statusCode).toBe(404);
    const revealed = await app.inject({method:'POST',url,headers:{cookie}});
    expect(revealed.statusCode).toBe(200);
    expect(revealed.headers['cache-control']).toBe('no-store');
    expect(revealed.json()).toEqual({bot_secret:botSecret});
  });

  it('delegates management of personal channels across providers without granting administrator access', async () => {
    const owner = createUser({username:'personal-channel-owner',password:'test-password',role:'member'});
    const ownerHeaders = {cookie:'agentmanager_session='+createSession(owner.id)};
    const adminHeaders = {cookie};
    const request = (method:'GET'|'POST'|'PUT'|'DELETE', path:string, payload?:object, headers=ownerHeaders) =>
      app.inject({method, url:endpoint+path, headers, ...(payload && {payload})});
    const bot = {name:'Personal WeCom',kind:'wecom_bot',enabled:false,config:{bot_id:'personal'},secrets:{bot_secret:'fixture-secret'}};
    const foreign = (await request('POST','/channels?create_tab=true',{...bot,name:'Shared WeCom'},adminHeaders)).json().channel;
    expect((await request('POST','/channels',bot)).statusCode).toBe(403);
    getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('personal-channels','Personal channel operator')").run();
    setRoleGrants('personal-channels',{channels:'write'});
    setUserRoles(owner.id,['member','personal-channels']);

    const created = await request('POST','/channels',bot);
    expect(created.statusCode).toBe(200);
    expect(created.body).not.toContain('fixture-secret');
    const own = created.json().channel;
    const qq = (await request('POST','/channels?create_tab=true',{name:'Personal QQ',kind:'qq',enabled:false})).json().channel;
    expect(qq).toMatchObject({kind:'qq'});
    expect((await request('GET','/channel-tabs')).json().tabs).toEqual(expect.arrayContaining([
      expect.objectContaining({channel_id:own.id,can_manage_connection:true}),
      expect.objectContaining({channel_id:qq.id,can_manage_connection:true}),
    ]));
    expect((await request('GET','/channels')).json().channels.map((row:{id:string})=>row.id).sort()).toEqual([own.id,qq.id].sort());
    expect((await request('POST','/channels',{name:'Custom outbound gateway',kind:'webhook',enabled:false})).statusCode).toBe(403);
    expect((await request('GET','/channels?channel_id='+foreign.id)).statusCode).toBe(404);
    expect((await request('PUT','/channels/'+foreign.id,bot)).statusCode).toBe(404);
    expect((await request('POST','/channels/'+foreign.id+'/test',{})).statusCode).toBe(404);
    expect((await request('POST','/channels/'+foreign.id+'/reconnect',{})).statusCode).toBe(404);
    expect((await request('DELETE','/channels/'+foreign.id)).statusCode).toBe(404);
    expect((await request('PUT','/channels/'+own.id,{...bot,name:'Renamed'})).json().channel.name).toBe('Renamed');
    expect((await request('POST','/channels/'+own.id+'/bot-secret')).json()).toEqual({bot_secret:'fixture-secret'});
    expect((await request('DELETE','/channels/'+qq.id)).statusCode).toBe(200);

    const binding = {channel_id:own.id,user_id:owner.id,external_user_id:'own-external',open_conversation:true};
    expect((await request('POST','/bindings',{...binding,user_id:otherUserId})).statusCode).toBe(403);
    expect((await request('POST','/bindings',{...binding,channel_id:foreign.id})).statusCode).toBe(404);
    expect((await request('POST','/bindings',binding)).json().conversation_id).toEqual(expect.any(String));
    const target = (await request('POST','/channels',{name:'Personal group',kind:'wecom_webhook',enabled:false})).json().channel;
    expect((await request('POST','/notification-targets',{channel_id:target.id,user_id:otherUserId})).statusCode).toBe(403);
    expect((await request('POST','/notification-targets',{channel_id:target.id,user_id:owner.id})).statusCode).toBe(200);
    expect((await request('GET','/channels?channel_id='+target.id)).json().notification_targets).toMatchObject([{user_id:owner.id}]);

    await request('POST','/bindings',{...binding,user_id:otherUserId,external_user_id:'shared-external'},adminHeaders);
    expect((await request('PUT','/channels/'+own.id,bot)).statusCode).toBe(404);
    expect((await request('POST','/channels/'+own.id+'/bot-secret')).statusCode).toBe(404);
    expect((await request('POST','/bindings',{...binding,external_user_id:'shared-external'})).statusCode).toBe(404);
    expect((await request('GET','/channel-tabs')).json().tabs).toEqual(expect.arrayContaining([
      expect.objectContaining({channel_id:own.id,can_manage_connection:false}),
    ]));
    setRoleGrants('personal-channels',{});
    expect((await request('POST','/channels',bot)).statusCode).toBe(403);
    expect((await request('GET','/channels?channel_id='+target.id)).statusCode).toBe(403);
  });

  it('updates the display name and owned projects atomically while retaining legacy chat rules', async () => {
    const channel = boundChannel();
    const first = incoming(channel, 'settings-first', '第一条');
    createProject();
    getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('p-second','交付','/test/channel2',?)").run(userId);
    getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('p-foreign','其他人的项目','/test/foreign',?),('p-unassigned','未分配项目','/test/unassigned',NULL)").run(otherUserId);
    const legacy = saveProjectNotification(userId, {
      project_id:'p-channel', recipient_id:'binding:binding1', enabled:true, on_complete:false, on_input:true,
    });
    expect(legacy.conversation_id).toBe(first.conversation_id);
    const otherChat = incoming(channel, 'settings-second', '第二条');
    const other = saveProjectNotification(userId, {
      project_id:'p-channel', recipient_id:'chat:'+otherChat.conversation_id, enabled:true, on_complete:true, on_input:true,
    });
    const foreignRule = saveProjectNotification(userId, {
      project_id:'p-foreign', recipient_id:'chat:'+first.conversation_id, enabled:true, on_complete:true, on_input:true,
    });
    const payload = {channel_id:channel.id,name:'研发企微',projects:{
      recipient_id:'chat:'+first.conversation_id,project_ids:['p-channel','p-second'],
    }};
    const save = (body:object, auth = cookie, id?:string) => app.inject({
      method:id ? 'PUT' : 'POST', url:endpoint+'/channel-tabs'+(id ? '/'+encodeURIComponent(id) : ''), headers:{cookie:auth}, payload:body,
    });
    const rules = async () => (await app.inject({url:endpoint+'/project-notifications',headers:{cookie}})).json().rules;
    const owned = (await app.inject({url:endpoint+'/project-notifications?scope=owned',headers:{cookie}})).json();
    expect(owned.projects).toEqual(expect.arrayContaining([{id:'p-channel',name:'研发'},{id:'p-second',name:'交付'}]));
    expect(owned.projects).toHaveLength(2);
    expect(owned.rules.map((rule:{id:string}) => rule.id)).not.toContain(foreignRule.id);
    const list = async () => (await app.inject({url:endpoint+'/channel-tabs',headers:{cookie}})).json().tabs;
    expect((await save(payload,otherCookie)).statusCode).toBe(404);
    const reader = createUser({username:'channel-readonly',password:'test-password',role:'member'});
    getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('channel-settings-reader','Channel settings reader')").run();
    setRoleGrants('channel-settings-reader',{agent_api:'read'});
    setUserRoles(reader.id,['channel-settings-reader']);
    expect((await save(payload,'agentmanager_session='+createSession(reader.id))).statusCode).toBe(403);
    expect((await save({...payload,projects:{...payload.projects,recipient_id:'manager:other-channel'}})).statusCode).toBe(404);
    expect((await save({...payload,projects:{...payload.projects,project_ids:['p-second','missing']}})).statusCode).toBe(404);
    expect((await save({...payload,projects:{...payload.projects,project_ids:['p-second','p-foreign']}})).statusCode).toBe(404);
    expect((await save({...payload,projects:{...payload.projects,project_ids:['p-unassigned']}})).statusCode).toBe(404);
    expect(await list()).toMatchObject([{name:'企微'}]);
    expect(await rules()).toHaveLength(3);
    const response = await save(payload);
    expect(response.statusCode).toBe(201);
    expect(await list()).toMatchObject([{name:'研发企微',channel_name:'企微',channel_id:channel.id}]);
    expect(await rules()).toEqual(expect.arrayContaining([
      expect.objectContaining({id:legacy.id,on_complete:0,since_ms:legacy.since_ms}),
      expect.objectContaining({id:other.id}),
      expect.objectContaining({project_id:'p-second',recipient_id:payload.projects.recipient_id,on_complete:1,on_input:1}),
    ]));
    expect((await save({...payload,projects:{...payload.projects,project_ids:['p-second']}},cookie,response.json().id)).statusCode).toBe(200);
    expect((await rules()).map((rule:{id:string}) => rule.id)).toContain(other.id);
    expect((await rules()).map((rule:{id:string}) => rule.id)).toContain(foreignRule.id);
    expect((await rules()).map((rule:{id:string}) => rule.id)).not.toContain(legacy.id);
  });

  it('renames a channel chat while keeping its project destination and access fixed', async () => {
    const channel = boundChannel();
    const first = incoming(channel, 'red-group', '?');
    createProject();
    const rule = saveProjectNotification(userId, {project_id:'p-channel',recipient_id:'chat:'+first.conversation_id, enabled:true,on_complete:true,on_input:true});
    const second = incoming(channel, 'blue-group', '群二只有这条消息');
    const listed = await app.inject({url:endpoint + '/channel-tabs',headers:{cookie}});
    expect(listed.json().tabs).toHaveLength(1);
    expect(listed.json().tabs[0].conversations).toContainEqual(expect.objectContaining({id:first.conversation_id,title:'聊天'}));
    expect(listed.json().tabs[0].conversations.map((item: {id:string}) => item.id).sort()).toEqual([first.conversation_id,second.conversation_id].sort());
    expect((await app.inject({url:endpoint + '/channel-tabs',headers:{cookie:otherCookie}})).json()).toEqual({tabs:[]});
    const rename = (auth: string, title: string) => app.inject({method:'PUT', url:endpoint+'/channel-tabs/'+encodeURIComponent(listed.json().tabs[0].id),
      headers:{cookie:auth},payload:{conversation:{id:first.conversation_id,title}}});
    expect((await rename(otherCookie,'其他账号')).statusCode).toBe(404);
    expect((await rename(cookie,'   ')).statusCode).toBe(400);
    expect((await rename(cookie,' 研发群 ')).statusCode).toBe(200);
    const recipients = await app.inject({url:endpoint+'/project-notifications?scope=owned',headers:{cookie}});
    expect(recipients.json().recipients).toContainEqual(expect.objectContaining({id:'chat:'+first.conversation_id,name:'企微 · 研发群'}));
    expect(authorizeProjectNotice(`project-notice:${rule.id}:s-channel:complete:${rule.since_ms}:event`, first.conversation_id).chat_id).toBe('red-group');
    const history = await app.inject({url:endpoint + '/conversations/' + second.conversation_id,headers:{cookie}});
    expect(history.json().messages.map((message: {content:string}) => message.content)).toEqual(['群二只有这条消息']);
    getDb().prepare("DELETE FROM platform_ai_bindings WHERE id='binding1'").run();
    expect((await rename(cookie,'撤销后改名')).statusCode).toBe(404);
    expect((await app.inject({url:endpoint + '/channel-tabs',headers:{cookie}})).json()).toEqual({tabs:[]});
    expect((await app.inject({url:endpoint + '/conversations/' + second.conversation_id,headers:{cookie}})).statusCode).toBe(404);
    expect(() => authorizeProjectNotice(`project-notice:${rule.id}:s-channel:complete:${rule.since_ms}:event`, first.conversation_id)).toThrow();
  });


  it('reserves an empty workspace before opening and isolates it from files and other agents', async () => {
    const id=await createWebAgent('协调');
    const workspace=join(directory,'workspaces',id);
    expect(readdirSync(workspace)).toEqual([]);
    expect(privateResourcePath(join(workspace,'private.txt'))).toBe(true);
    const session=await ensureChannelSession(getConversation(id)!,userId,false);
    expect(session.id).toBe(id);
    writeFileSync(join(workspace,'keep'),'preserved');
    const rename=await app.inject({method:'PUT',url:endpoint+'/channel-tabs/'+id,headers:{cookie},payload:{name:'新名字'}});
    expect(rename.statusCode).toBe(200);
    for(const agent_id of ['codex','claude']){
      expect(sessionWorkspacePath({...session,agent_id,native_session_id:'replacement'})).toBe(workspace);
    }
    expect(readFileSync(join(workspace,'keep'),'utf8')).toBe('preserved');
    const other=await createWebAgent('新名字');
    expect(readdirSync(join(directory,'workspaces',other))).toEqual([]);
    const chat=incoming(boundChannel('qq'),'receiver','test');
    const qq=await ensureChannelSession(getConversation(chat.conversation_id)!,userId,false);
    expect(sessionWorkspacePath(qq)).toBe(join(directory,'workspaces',qq.id));
    expect(sessionWorkspacePath({project_path:'/project',project_id:'p',id:'p-agent'})).toBe('/project');
  });

  it('uses the coordinator adapter binding and leaves the account model defaults intact', async () => {
    const launch = getAgent('codex').launch;
    const previous = launch.preferredEnvironment;
    launch.preferredEnvironment = () => ({id:'native',name:'fixture'});
    try {
      const chat = incoming(boundChannel('qq'),'owner','check');
      const session = await ensureChannelSession(getConversation(chat.conversation_id)!,userId,false);
      expect(session.agent_environment_id).toBe('native');
      expect(getDb().prepare('SELECT 1 FROM user_ui_state WHERE user_id=? AND key=?')
        .get(userId, 'session-control:'+session.id)).toBeUndefined();
    } finally { launch.preferredEnvironment = previous; }
  });

  it('blocks an existing agent context when its workspace is redirected', async () => {
    const id=await createWebAgent('协调');
    const session=await ensureChannelSession(getConversation(id)!,userId,false);
    const path=join(directory,'workspaces',session.id);
    renameSync(path,path+'-old');
    symlinkSync(path+'-old',path,'dir');
    const {sessionAgentContext}=await import('../src/services/agents/session.js');
    expect(sessionWorkspacePath(session)).toBeNull();
    for(const agent_id of ['codex','claude']){
      expect(()=>sessionAgentContext({...session,agent_id})).toThrow('渠道会话目录不可用');
    }
  });

  it('rejects a redirected workspace root and rolls back web agent creation', async () => {
    const outside=join(directory,'outside');
    mkdirSync(outside);
    symlinkSync(outside,join(directory,'workspaces'),'dir');
    const response=await app.inject({url:endpoint+'/channel-tabs',method:'POST',headers:{cookie},payload:{name:'拒绝'}});
    expect(response.statusCode).toBe(503);
    expect(readdirSync(outside)).toEqual([]);
    expect(getDb().prepare('SELECT count(*) FROM platform_ai_channel_tabs').pluck().get()).toBe(0);
  });

  it.each(['qq','wecom_bot'] as const)('keeps %s coordinator queries scoped and separate from project execution',async kind=>{
    const chat = incoming(boundChannel(kind),'external-owner','查看项目进展');
    createProject();
    vi.spyOn(manager,'spawnSession').mockImplementation(async id=>{
      getDb().prepare("UPDATE sessions SET native_session_id='coordinator-test',status='running' WHERE id=?").run(id);
    });
    const session = await ensureChannelSession(getConversation(chat.conversation_id)!,userId,true);
    const {sessionPlatformSkills}=await import('../src/services/agents/session.js');
    const instructions=await sessionPlatformSkills(manager.getSession(session.id)!);
    expect(instructions).toContain('platform_api.discover');
    expect(instructions).toMatch(/platform_api\.describe_tool.*tool_action.*usage/);
    expect(instructions).toContain('agents.channel_update');
    expect(instructions).toMatch(/先说结论|结论先行/);
    expect(instructions).toMatch(/用户.*定时任务.*联系项目 agent/);
    expect(instructions).toContain('普通项目通知');
    expect(instructions).toContain('以平台标明的来源为准');
    expect(instructions).toContain('禁止联系任何 agent、追加验收或转派');
    expect(instructions).toContain('不得换工具');
    expect(instructions).toContain('只问进度');
    expect(instructions).toContain('派工和补充均即时投递');
    expect(instructions).not.toContain('after_current_turn');
    expect(instructions).toContain('NO_REPLY');
    for (const tool of ['agents.reply','agents.inbox','agents.read_message','agents.read_batch'])
      expect(instructions).toContain(tool);
    for (const receipt of ['submitted','accepted','queued','rejected','unknown'])
      expect(instructions).toContain(receipt);
    expect(instructions).toContain('自主决定');
    const project=await sessionPlatformSkills(manager.getSession('s-channel')!);
    expect(project).toContain('自主决定');
    expect(project).not.toMatch(/<(agents|octoally)_channel_role>/);
    const authorization='Bearer '+agentDocsLaunch(manager.getSession(session.id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
    const submit=vi.spyOn(getAgent('codex').input,'submit');
    const calls=[
      {tool:'projects',arguments:{action:'list',query:'研发'}},
      {tool:'agents',arguments:{action:'list',project_id:'p-channel'}},
      {tool:'scheduled_tasks',arguments:{action:'list',limit:5}},
      {tool:'platform_api',arguments:{action:'discover',resource:'channel',operation:'deliveries'}},
    ];
    const result=await app.inject({method:'POST',url:'/api/agent-docs/invoke-batch',headers:{authorization},payload:{calls}});
    expect(result.statusCode).toBe(200);
    expect(result.json().results).toMatchObject([
      {result:{projects:[{id:'p-channel'}]}},
      {result:{tabs:[{tab_id:'s-channel'}]}},
      {result:{tasks:[]}},
      {result:{endpoints:[{endpoint_id:'GET /api/platform-ai/deliveries'}]}},
    ]);
    expect(submit).not.toHaveBeenCalled();
  });

  it('binds a durable native session, uses standard scope and injects the superAgent role', async () => {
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
    expect(launch.mock.calls[0][1]).toBe(join(directory,'workspaces',session.id));
    const authorization = 'Bearer '+agentDocsLaunch(session)!.environment.AGENT_MANAGER_COLLABORATION_SESSION;
    expect((await app.inject({url:'/api/agent-docs/capabilities',headers:{authorization}})).json()).toMatchObject({source_tab_id:session.id,project_id:null});
    expect((await app.inject({url:'/api/skills/tab',headers:{authorization}})).json().skills).toContainEqual(expect.objectContaining({id:'agent-docs'}));
    getDb().prepare(`INSERT INTO platform_ai_messages (id,conversation_id,external_id,role,content,status)
      VALUES ('migrated-fixture',?,'archived','user','仅在旧渠道出现的内容','done')`).run(id);
    const instructions = (await (await import('../src/services/agents/session.js')).sessionPlatformTools(session)).platformSkillInstructions!;
    expect(instructions).toContain('只汇报已交付的结论');
    expect(instructions).toContain(join(directory,'tab-memory',session.id,'artifacts'));
    expect(instructions).toContain('你的角色是平台级 superAgent');
    expect(instructions).toContain('<agents_channel_role>');
    expect(instructions).toContain('<agents_tab_identity>');
    expect(instructions).toMatch(/对话正文.*Markdown.*架构图.*`mermaid` 代码块/);
    expect(instructions).toContain('<agents_platform_skills>');
    expect(instructions).not.toContain('<octoally_');
    expect(instructions).toContain('相应项目 agent')
    expect(instructions).toContain('结束当前轮');
    expect(instructions).toContain('平台已有信息或 API 能解决的事');
    expect(instructions).toContain('混合请求先答已知部分');
    expect(instructions).toContain('直接用 projects.running');
    expect(instructions).toContain('先发已确认的答案');
    for (const parameter of ['query_text','endpoint_id','target_tab_ids','initial_message','message_id','task_id','request_id'])
      expect(instructions).toContain(parameter);
    expect(instructions).toContain('channel_update');
    expect(instructions).toContain('platform_api.batch');
    expect(instructions).toContain('自主决定');
    expect(instructions).not.toContain('项目源码和配置在项目目录修改');
    expect(instructions).toContain('通知用户或保持静默');
    const {sessionPlatformSkills} = await import('../src/services/agents/session.js');
    expect(await sessionPlatformSkills(session)).toBe(instructions);
    const changed = await app.inject({url:endpoint+'/channel-tabs/'+id,method:'PUT',headers:{cookie},payload:{prompt:'只在阻塞时通知'}});
    expect(changed.statusCode).toBe(200);
    const fresh = await sessionPlatformSkills(session);
    expect(fresh).toContain('只在阻塞时通知');
    expect(fresh).not.toContain('只汇报已交付的结论');
    expect(instructions).not.toContain('仅在旧渠道出现的内容');
    const historical = '<octoally_channel_archive>\n旧正文\n</octoally_channel_archive>\n\n<octoally_channel_role>\n角色\n</octoally_channel_role>';
    expect(displayablePlatformDeveloperContext(historical)).toBe(historical);
    const old = await app.inject({url:endpoint+'/messages',method:'POST',headers:{cookie},payload:{conversation_id:id,request_id:'removed-path',content:'你好'}});
    expect(old.statusCode).toBe(404);
    const catalog = (query: string) => app.inject({url:'/api/agent-docs/apis',headers:{authorization},query:{q:query,method:'POST'}});
    expect((await catalog('网页平台 AI 输入')).json().endpoints).not.toContainEqual(
      expect.objectContaining({endpoint_id:'POST /api/platform-ai/messages'}));
    expect((await catalog('渠道跟进项目会话')).json().endpoints[0]).toMatchObject({endpoint_id:'POST /api/sessions/:id/input'});
    const details = await app.inject({url:'/api/agent-docs/apis',headers:{authorization},query:{endpoint_id:'POST /api/platform-ai/messages'}});
    expect(details.statusCode).toBe(404);
  });

  it.each(['complete','deadline','revoked','switched','lost-write'])('settles a Channels batch once through the %s path', async scenario => {
    const channel = boundChannel();
    mockIdleChannel();
    const chat = incoming(channel, 'batch-chat', '核对两项交付');
    createProject();
    vi.spyOn(manager,'spawnSession').mockImplementation(async id => {
      getDb().prepare("UPDATE sessions SET native_session_id='native-batch-manager',status='running' WHERE id=?").run(id);
    });
    const opened = await app.inject({url:endpoint+'/channel-tabs/conversations/'+chat.conversation_id+'/session',method:'POST',headers:{cookie}});
    const managerId = opened.json().session_id;
    const credentials = (id:string) => ({authorization:'Bearer '+agentDocsLaunch(manager.getSession(id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION});
    const post = (id:string, path:string, payload:object) => app.inject({method:'POST',url:'/api/agent-docs'+path,headers:credentials(id),payload});
    const submit = vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
    if (scenario === 'lost-write') vi.useFakeTimers({toFake:['setTimeout','clearTimeout','Date']});
    const finishUser=activateUserInput(chat.message_id,'native-batch-manager');
    const {batch_id} = (await post(managerId, '/batches', {request_id:'batch-open'})).json().result;
    const dispatch = async (request_id:string) => (await post(managerId, '/messages', {
      request_id, target_tab_ids:['s-channel'], batch_id, intent:'task', text:request_id,
    })).json().result.results[0].message_id;
    const first = await dispatch('task-one');
    const second = await dispatch('task-two');
    const extra = [];
    if (scenario === 'switched') {
      for (let i=0; i<4; i++) extra.push(await dispatch('extra-'+i));
    }
    const send = (reply_to:string, intent:string, text:string) => post('s-channel','/messages',{
      request_id:reply_to+'-'+intent, reply_to, intent, text,
    });
    const reports = () => getDb().prepare("SELECT * FROM platform_ai_outbox WHERE dedupe_key LIKE 'channel-handoff%'").all() as {dedupe_key:string;content:string}[];
    await post(managerId, '/batches/'+batch_id+'/seal', {request_id:'batch-seal'});
    finishUser();
    await send(first,'note','内部进展');
    const one = await send(first, 'result', '第一项已经验收');
    expect(one.json().result.results[0]).toMatchObject({status:'stored', batch_id});
    expect(reports()).toEqual([]);
    if (scenario === 'complete') {
      await send(second, 'blocker', '需要立即决定验收环境');
      expect(reports()).toMatchObject([{dedupe_key:expect.stringMatching(/^channel-handoff-blocker:/)}]);
    }
    if (scenario === 'deadline') {
      getDb().prepare('UPDATE agent_docs_batches SET deadline=? WHERE id=?').run(Date.now()-1, batch_id);
      await send(second, 'note', '等待最后一项');
      expect(reports()).toMatchObject([{dedupe_key:'channel-handoff-batch:'+batch_id,content:expect.stringContaining('待回传 1 项')}]);
    }
    if (scenario === 'switched' || scenario === 'lost-write') {
      if (scenario === 'switched') {
        for (const id of extra) expect((await send(id,'result','已验收')).json().result.results[0].status).toBe('stored');
        getDb().prepare("UPDATE sessions SET native_session_id='other' WHERE id=?").run(managerId);
        expect((await send(second,'result','第二项已经验收')).json().result.results[0].status).toBe('stored');
        const batch = (await app.inject({url:'/api/agent-docs/batches/'+batch_id,headers:credentials(managerId)})).json();
        expect(batch.tasks.map((task:{state:string}) => task.state)).toEqual(Array(6).fill('result'));
      } else {
        getDb().prepare("UPDATE users SET role='member' WHERE id=?").run(userId);
        getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('reviewer','Reviewer')").run();
        setRoleGrants('reviewer',{agent_api:'read'});
        setUserRoles(userId,['reviewer']);
        await vi.advanceTimersByTimeAsync(1800_001);
      }
      expect(getAgentDocsBatch(batch_id,managerId)).toMatchObject({wake_status:'rejected',
        wake_error:scenario==='switched'?'批次所属渠道原生会话已切换':'批次所属渠道访问权限已变化'});
      expect(reports()).toHaveLength(0);
      return;
    }
    const two = await send(second, 'result', '第二项已经验收');
    expect((await send(second, 'result', '第二项已经验收')).json()).toEqual(two.json());
    expect(reports()).toHaveLength(scenario === 'revoked' ? 1 : 2);
    expect(reports().find(report => report.dedupe_key === 'channel-handoff-batch:'+batch_id)).toBeDefined();
    const read = await app.inject({url:'/api/agent-docs/batches/'+batch_id,headers:credentials(managerId)});
    expect(read.json()).toMatchObject({wake_reason:scenario === 'deadline' ? 'deadline' : 'complete',wake_status:'queued',tasks:[
      {state:'result',result_message_id:one.json().result.results[0].message_id},
      {state:'result',result_message_id:two.json().result.results[0].message_id},
    ]});
    if (scenario === 'revoked') getDb().prepare("UPDATE sessions SET created_by_user_id=? WHERE id='s-channel'").run(otherUserId);
    const evaluations = () => submit.mock.calls.filter(call => call[0].nativeId === 'native-batch-manager');
    const settle = async (input: ReturnType<typeof evaluations>[number], content: string) => {
      vi.mocked(reader.readConversation).mockResolvedValue({messages:[
        {id:'report-input',role:'user',client_id:input[2],turn_id:'report',text:input[1],timestamp:null},
        {id:'report-output',role:'assistant',phase:'final',turn_id:'report',text:content,timestamp:null},
      ],metadata:null,cache_drops:[],statistics:[],available:true,has_more:false,reset:false,generation:'test'});
      wakeChannelSession(managerId);
      await reconcileChannelSession(managerId, Date.now());
    };
    const deliver = vi.fn(async (_chat: string, content: string) => content);
    setBotTransport(channel.id, {status:{state:'connected',message:'',updated_at:''},deliver});
    vi.spyOn(reader,'readConversation').mockResolvedValue({messages:[],metadata:null,cache_drops:[],statistics:[],available:true,has_more:false,reset:false,generation:'test'});
    try {
      worker.tick(); await worker.drain();
      worker.tick(); await worker.drain();
      if (scenario === 'revoked') {
        expect(evaluations()).toHaveLength(0);
        expect(deliver).not.toHaveBeenCalled();
        expect(reports()).toMatchObject([{status:'failed',error:expect.stringContaining('访问权限已失效')}]);
        return;
      }
      if (scenario === 'complete') {
        const [blocker] = evaluations();
        expect(blocker[1]).toContain('需要立即决定验收环境');
        await settle(blocker,'请选择验收环境。');
      }
      worker.tick(); await worker.drain();
      const reportsToModel = evaluations().filter(call => call[1].includes('第一项已经验收'));
      expect(reportsToModel).toHaveLength(1);
      const report = reportsToModel[0];
      if (scenario === 'complete') expect(report[1]).toContain('第二项已经验收');
      else expect(report[1]).not.toContain('第二项已经验收');
      expect(report[1]).not.toContain('普通进展');
      expect(report[1]).toContain('原委派');
      const caps=await app.inject({url:'/api/agent-docs/capabilities',headers:credentials(managerId)});
      expect(caps.json().operations).toContain('send-message');
      await settle(report,'本批验收汇总。');
      worker.tick(); await worker.drain();
      worker.tick(); await worker.drain();
      if (scenario==='deadline') {
        const late = evaluations().find(call=>call[1].includes('第二项已经验收'));
        expect(late).toBeDefined();
        await settle(late!,'迟到的第二项已完成');
        worker.tick(); await worker.drain();
      }
      expect(evaluations()).toHaveLength(2);
      expect(deliver.mock.calls.filter(call => call[1].includes('本批验收汇总'))).toHaveLength(1);
    } finally {
      setBotTransport(channel.id);
    }
  });

  it('briefly compacts a channel report after a reminder and keeps the normal web confirmation', async () => {
    getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify({...DEFAULT_SEND_GUARD,enabled:true}));
    const channel = boundChannel();
    const chat = incoming(channel,'delegate-chat','Jira 还有哪些待测试？');
    createProject();
    vi.spyOn(manager,'spawnSession').mockImplementation(async id => {
      getDb().prepare("UPDATE sessions SET native_session_id='native-super-agent',status='running' WHERE id=?").run(id);
    });
    const opened = await app.inject({url:endpoint+'/channel-tabs/conversations/'+chat.conversation_id+'/session',method:'POST',headers:{cookie}});
    expect(opened.statusCode).toBe(200);
    const sessionId = opened.json().session_id;
    const credentials = (id:string) => ({authorization:'Bearer '+agentDocsLaunch(manager.getSession(id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION});
    const post = (id:string,payload:object) => app.inject({method:'POST',url:'/api/agent-docs/messages',headers:credentials(id),payload});
    const submit = vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
    const finishUser=activateUserInput(chat.message_id,'native-super-agent');
    const dispatched = await post(sessionId,{request_id:'query-jira',target_tab_ids:['s-channel'],intent:'task',text:'读取实时 Jira 并回传待测试工单链接'});
    finishUser();
    expect(dispatched.json().result.results).toMatchObject([{status:'submitted',tab_id:'s-channel'}]);
    const taskId = dispatched.json().result.results[0].message_id;
    expect(submit.mock.calls[0][1]).toContain('intent=result');
    const response = (intent:string,text:string,replyTo = taskId) => post('s-channel',{request_id:'reply-'+intent,reply_to:replyTo,intent,text});
    await response('note','已开始检查 Jira');
    expect(getDb().prepare("SELECT id FROM platform_ai_outbox WHERE dedupe_key LIKE 'channel-handoff:%'").all()).toHaveLength(0);
    const result = await response('result','核对 Jira 后，待测试 2 项。');
    expect(result.json().result.results).toMatchObject([{tab_id:sessionId,status:'stored'}]);
    expect((await response('result','核对 Jira 后，待测试 2 项。')).json()).toEqual(result.json());
    const duplicate = await post('s-channel', { request_id: 'later-result', reply_to: taskId, intent: 'result', text: '不同结论' });
    expect(duplicate.json().result.results[0]).toMatchObject({ status: 'rejected', code: 'result_already_reported' });
    expect(getDb().prepare("SELECT id FROM platform_ai_outbox WHERE dedupe_key LIKE 'channel-handoff:%'").all()).toHaveLength(1);
    const resultId = result.json().result.results[0].message_id;
    const outbox = () => getDb().prepare('SELECT status,reply_context FROM platform_ai_outbox WHERE dedupe_key=?').get('channel-handoff:'+resultId) as {status:string;reply_context:string};
    expect(outbox().status).toBe('pending');
    const adapter = getAgent('codex');
    vi.spyOn(adapter.telemetry, 'read').mockImplementation(async context => ({
      usage:{total:{},last:{total_tokens:context.nativeId === 'native-super-agent' ? 800 : 0},window:1000},observed_at:null,
    }));
    vi.spyOn(adapter.runtime,'read').mockImplementation(async context => ({
      source:'fixture',session_id:context.nativeId,state:'idle',observed_at:null,last_activity_at:null,reason:'',
    }));
    vi.spyOn(adapter.input,'hasQueuedFollowUp').mockResolvedValue(false);
    vi.spyOn(adapter.lifecycle,'preflight').mockResolvedValue(null);
    vi.spyOn(adapter.lifecycle,'bind').mockImplementation(() => {});
    vi.spyOn(adapter.lifecycle,'release').mockResolvedValue(undefined);
    vi.spyOn(adapter.lifecycle,'interrupt').mockResolvedValue(undefined);
    vi.spyOn(adapter.launch,'prepare').mockResolvedValue({nativeId:'brief-super-agent',sessionHost:'managed'});
    vi.spyOn(adapter.stream,'observe').mockReturnValue(Object.assign(() => {}, {respond:() => {}}));
    vi.spyOn(adapter.history.file!,'locate').mockResolvedValue(null);
    vi.spyOn(adapter.lifecycle,'prepareFresh').mockResolvedValue('brief-super-agent');
    const read = vi.spyOn(reader,'readConversation').mockResolvedValue({messages:[
      {id:'earlier-input',role:'user',text:'Jira 还有哪些待测试？',timestamp:null},
      {id:'earlier-result',role:'assistant',phase:'final',text:'正在跟踪待测工单。',timestamp:null},
    ],metadata:null,cache_drops:[],statistics:[],available:true,has_more:false,reset:false,generation:'test'});
    const webInput = await app.inject({method:'POST',url:`/api/sessions/${sessionId}/input`,headers:{cookie},
      payload:{input:'普通网页输入',source:'conversation',client_id:'user-input'}});
    expect(webInput.statusCode).toBe(409);
    expect(webInput.json()).toMatchObject({submission:'rejected',send_guard:{needs_confirmation:true,required_action:null}});
    expect(submit).toHaveBeenCalledOnce();
    worker.tick(); await worker.drain();
    worker.tick(); await worker.drain();
    expect(submit).toHaveBeenCalledTimes(2);
    const report = submit.mock.calls[1];
    expect(report[1]).toContain('待测试 2 项');
    expect(report[1]).not.toContain('已开始检查 Jira');
    expect(report[0].nativeId).toBe('brief-super-agent');
    expect(parseBriefContext(report[1])?.context.turns).toMatchObject([{input:'Jira 还有哪些待测试？',conclusion:'正在跟踪待测工单。'}]);
    read.mockResolvedValue({messages:[
      {id:'report-in',role:'user',client_id:report[2],turn_id:'report',text:report[1],timestamp:null},
      {id:'report-out',role:'assistant',phase:'final',turn_id:'report',text:'Jira 待测试 2 项。',timestamp:null},
    ],metadata:null,cache_drops:[],statistics:[],available:true,has_more:false,reset:false,generation:'test'});
    wakeChannelSession(sessionId);
    await reconcileChannelSession(sessionId,Date.now());
    expect(JSON.parse(outbox().reply_context).manager_report).toMatchObject({action:'send',content:'Jira 待测试 2 项。'});
    const deliver = vi.fn(async (_chat: string, content: string, _context: object, _id: string) => content);
    setBotTransport(channel.id, {status:{state:'connected',message:'',updated_at:''},deliver});
    try {
      worker.tick(); await worker.drain();
      worker.tick(); await worker.drain();
      expect(outbox().status).toBe('sent');
      expect(deliver).toHaveBeenCalledExactlyOnceWith('delegate-chat',expect.stringContaining('Jira 待测试 2 项。'),{},expect.any(String));
      const path = endpoint+'/conversations/'+chat.conversation_id;
      const history = await app.inject({url:path, headers:{cookie}});
      expect(history.json().messages).toContainEqual(expect.objectContaining({
        report: expect.objectContaining({status:'sent',delivered_content:deliver.mock.calls[0][1]}),
      }));
      expect((await app.inject({url:path,headers:{cookie:otherCookie}})).statusCode).toBe(404);
    } finally {
      setBotTransport(channel.id);
    }
    const close = await app.inject({method:'POST',url:'/api/agent-docs/tabs/s-channel/delete',headers:credentials(sessionId),
      payload:{request_id:'keep-reused-tab',reviewed_result_id:resultId}});
    expect(close.json().result).toMatchObject({status:'rejected',code:'child_close_not_ready'});
    getDb().prepare(`INSERT INTO agent_docs_operations(tab_id,request_id,fingerprint,state,result) VALUES (?,?,'fixture','settled',?)`)
      .run(sessionId,'created-for-channel',JSON.stringify({tab_id:'s-channel',launch_status:'ready'}));
    getDb().prepare("UPDATE sessions SET status='completed' WHERE id='s-channel'").run();
    vi.spyOn(manager,'killSession').mockImplementation(async () => {});
    const reclaimed = await app.inject({method:'POST',url:'/api/agent-docs/tabs/s-channel/delete',headers:credentials(sessionId),
      payload:{request_id:'reclaim-channel-tab',reviewed_result_id:resultId}});
    expect(reclaimed.json().result).toMatchObject({status:'closed',history_status:'retained'});
  });

  it.each(['codex','claude'] as const)('steers a second inbound message and sends a scoped update before %s final', async agent => {
    const channel = boundChannel();
    const send = (messageId:string) => acceptChannelMessage(channel,{chatId:'receiver',externalUserId:'external-owner',
      messageId,content:messageId,replyContext:{received_at:Date.now(),bot_message_id:messageId}});
    const first = send('开始测试');
    if (agent === 'claude') {
      const session = await ensureChannelSession(getConversation(first.conversation_id)!,userId,false);
      getDb().prepare("UPDATE sessions SET agent_id='claude',cli_type='claude',native_session_id='native-claude-live',agent_environment_id=NULL,status='running' WHERE id=?").run(session.id);
    } else {
      vi.spyOn(manager,'spawnSession').mockImplementation(async id=>{
        getDb().prepare("UPDATE sessions SET native_session_id='native-inbound',status='running' WHERE id=?").run(id);
      });
    }
    const submit = vi.spyOn(getAgent(agent).input,'submit').mockResolvedValue(true);
    const tick = async () => {worker.tick(); await worker.drain();};
    await tick();
    const id = managedSession = getConversation(first.conversation_id)!.session_id!;
    const messages:reader.ConversationMessage[] = [{role:'user',id:'start',client_id:first.message_id,turn_id:'turn',timestamp:null,text:'开始测试'}];
    vi.spyOn(reader,'readConversation').mockResolvedValue({messages,metadata:null,cache_drops:[],has_more:false,statistics:[],reset:false,generation:'live',available:true});
    const second = send('现在什么进展');
    await tick();
    expect(submit.mock.calls.map(c=>c[2])).toEqual([first.message_id,second.message_id]);
    expect(submit.mock.calls[1][4]?.afterCurrentTurn).not.toBe(true);
    messages.push({role:'user',id:'next',client_id:second.message_id,turn_id:'turn',timestamp:null,text:'现在什么进展'});
    const headers = {authorization:'Bearer '+agentDocsLaunch(manager.getSession(id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION};
    const example = coordinatorExample('channel_update');
    expect(example.message_id).toBe('<message_id>');
    const payload = {...example,message_id:second.message_id,request_id:'progress-live'};
    const post = (body:object) => app.inject({method:'POST',url:'/api/agent-docs/channel-update',headers,payload:body});
    expect((await post({...payload,chat_id:'foreign'})).statusCode).toBe(400);
    expect((await post({...payload,message_id:first.message_id})).statusCode).toBe(409);
    const current = await app.inject({url:'/api/agent-docs/channel-notices',headers});
    expect(current.json().message_id).toBe(payload.message_id);
    const catalog = await app.inject({url:'/api/agent-docs/apis',headers,query:{resource:'channel_notice',operation:'send_update'}});
    expect(catalog.json().endpoints.map((e:{endpoint_id:string})=>e.endpoint_id)).toContain('POST /api/agent-docs/channel-update');
    createProject();
    const projectHeaders={authorization:'Bearer '+agentDocsLaunch(manager.getSession('s-channel')!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION};
    const denied=await app.inject({method:'POST',url:'/api/agent-docs/channel-update',headers:projectHeaders,payload});
    expect(denied.statusCode).toBe(409);
    const mcp = await app.inject({method:'POST',url:'/api/agent-docs/mcp',
      headers:{...headers,accept:'application/json, text/event-stream'},
      payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'agents',arguments:{action:'channel_update',...payload}}}});
    expect(mcp.statusCode).toBe(200);
    expect(mcp.body).toContain('delivery_id');
    const receipt = await post(payload);
    expect(receipt.json()).toMatchObject({result:{status:'queued',delivery_id:expect.any(String)}});
    expect((await post(payload)).json()).toEqual(receipt.json());
    expect((await post({...payload,text:'修改'})).statusCode).toBe(409);
    const deliver=vi.fn(async (_chat:string,text:string)=>text);
    setBotTransport(channel.id,{status:{state:'connected',message:'',updated_at:''},deliver});
    try {
      await tick();
      expect(deliver.mock.calls.map(([chat,text])=>[chat,text])).toEqual([['receiver',payload.text]]);
      messages.push({id:'final',role:'assistant',phase:'final',turn_id:'turn',text:'测试通过',timestamp:null});
      wakeChannelSession(id);
      await reconcileChannelSession(id,Date.now()); await tick();
      expect(deliver.mock.calls.map(c=>c[1])).toEqual([payload.text,'测试通过']);
      expect((await post({...payload,request_id:'late'})).statusCode).toBe(409);
    } finally {setBotTransport(channel.id);}
  });

  it.each(['qq','wecom_bot'] as const)('relays only public progress, lets the agent confirm dispatch and handles revoked routes for %s', async kind => {
    const channel = boundChannel(kind);
    vi.spyOn(manager,'spawnSession').mockImplementation(async id=>{
      getDb().prepare("UPDATE sessions SET native_session_id='native-coordinator',status='running' WHERE id=?").run(id);
    });
    const submit = vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
    const {conversation_id,message_id}=acceptChannelMessage(channel,{chatId:'receiver',externalUserId:'external-owner',messageId:'provider-id',
      content:'交给开发测试',replyContext:{kind:'c2c',msg_id:'provider-id',received_at:Date.now()}});
    const tick = async () => {worker.tick();await worker.drain();};
    await tick();
    const id=managedSession=getConversation(conversation_id)!.session_id!;
    const messages:reader.ConversationMessage[]=[
      {role:'user',id:'in',client_id:message_id,text:'交给开发测试',turn_id:'current',timestamp:null},
      {role:'assistant',id:'other',text:'别的任务',phase:'commentary',turn_id:'unrelated',timestamp:null},
      {role:'assistant',id:'partial',text:'不完整',phase:'commentary',turn_id:'current',streaming:true,timestamp:null},
      {role:'assistant',id:'visible',text:'正在核对负责人',phase:'commentary',turn_id:'current',timestamp:null},
    ];
    vi.spyOn(reader,'readConversation').mockResolvedValue({messages,metadata:null,cache_drops:[],has_more:false,statistics:[],reset:false,generation:'live',available:true});
    const db=getDb();
    const outbound:string[]=[];
    vi.stubGlobal('fetch',async (url:string,options:RequestInit)=>{
      if(url.includes('getAppAccessToken'))return Response.json({access_token:'mock'});
      outbound.push(JSON.parse(options.body as string).markdown.content);
      return Response.json({id:'qq-reply'});
    });
    setBotTransport(channel.id,{status:{state:'connected',message:'',updated_at:''},deliver:async (_chat,text)=>{outbound.push(text);return text;}});
    try {
      for(let n=0;n<2;n++){wakeChannelSession(id);await reconcileChannelSession(id,Date.now());await tick();}
      expect(db.prepare('SELECT progress FROM platform_ai_messages WHERE id=?').get(message_id)).toEqual({progress:'正在核对负责人'});
      expect(outbound).toEqual(kind==='qq'?['正在核对负责人']:[]);
      createProject();
      const headers={authorization:'Bearer '+agentDocsLaunch(manager.getSession(id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION};
      const example=coordinatorExample('send');
      expect(example).toMatchObject({target_tab_ids:['<tab_id>'],intent:'task'});
      const payload={...example,request_id:'confirm-test',target_tab_ids:['s-channel']};
      const dispatch=()=>app.inject({method:'POST',url:'/api/agent-docs/messages',headers,payload});
      expect((await dispatch()).json().result.results[0]).toMatchObject({status:'submitted',next_action:expect.stringContaining('结束当前轮')});
      await dispatch();
      expect(db.prepare("SELECT channel_request_id FROM agent_docs_handoffs WHERE source_tab_id=? AND intent='task'")
        .pluck().get(id)).toBe(message_id);
      expect(submit).toHaveBeenCalledTimes(2);
      db.prepare("UPDATE platform_ai_outbox SET available_at=0 WHERE status='pending'").run();
      await tick();
      expect(outbound.filter(t=>t.includes('已提交'))).toHaveLength(0);
      const update=await app.inject({method:'POST',url:'/api/agent-docs/channel-update',headers,
        payload:{message_id,request_id:'revoke',text:'撤权后不可见'}});
      expect(update.json().result.status).toBe('queued');
      db.prepare("DELETE FROM platform_ai_bindings WHERE id='binding1'").run();
      await tick();
      expect(outbound).not.toContain('撤权后不可见');
      expect(db.prepare('SELECT status FROM platform_ai_outbox WHERE id=?').get(update.json().result.delivery_id)).toEqual({status:'failed'});
    } finally {setBotTransport(channel.id);}
  });

  it.each(['follow_up','dispatch','ask','hold','send','direct','early','qq-direct','denied','scheduled','scheduled-dispatch','notice','notice-early','notice-qq','orphan','legacy'] as const)(
    'coordinates the next action through the original chat (%s)', async scenario => {
      const direct = scenario==='direct' || scenario==='qq-direct';
      const scheduled = scenario.startsWith('scheduled');
      const notice = scheduled || scenario.startsWith('notice');
      const channel=boundChannel(scenario==='qq-direct'||scenario==='notice-qq'?'qq':'wecom_bot');
      const chat=incoming(channel,'management','检查测试结果，缺项继续核实');
      if (scenario==='qq-direct') getDb().prepare("UPDATE platform_ai_conversations SET reply_context=? WHERE id=?")
        .run(JSON.stringify({kind:'group',msg_id:'old',received_at:Date.now()}),chat.conversation_id);
      createProject();
      mockIdleChannel();
      const db=getDb();
      vi.spyOn(manager,'spawnSession').mockImplementation(async id=>{
        db.prepare("UPDATE sessions SET native_session_id='coordinator',status='running' WHERE id=?").run(id);
      });
      const session=await ensureChannelSession(getConversation(chat.conversation_id)!,userId);
      const headers=(id:string)=>({authorization:'Bearer '+agentDocsLaunch(manager.getSession(id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION});
      const post=(id:string,payload:object)=>app.inject({method:'POST',url:'/api/agent-docs/messages',headers:headers(id),payload});
      const submit=vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
      const read=vi.spyOn(reader,'readConversation').mockResolvedValue({messages:[],metadata:null,cache_drops:[],statistics:[],available:true,has_more:false,reset:false,generation:'test'});
      const deliver=vi.fn(async (_chat:string,text:string)=>text);
      setBotTransport(channel.id,{status:{state:'connected',message:'',updated_at:''},deliver});
      const tick=async()=>{worker.tick();await worker.drain();};
      const followUp=scenario==='follow_up';
      const workRequested = followUp || scenario==='dispatch';
      const answer = scenario==='ask'||scenario==='scheduled'?'需要切换环境吗？':scenario==='send'?'测试通过':'NO_REPLY';
      const qq = vi.fn(async (url:string) => url.includes('getAppAccessToken')
        ? Response.json({access_token:'mock'}) : Response.json({id:'qq-reply'}));
      if (scenario==='qq-direct') vi.stubGlobal('fetch',qq);
      try {
        const finishUser=activateUserInput(chat.message_id,'coordinator');
        if (notice) {
          if (scenario==='notice') {
            db.prepare("INSERT INTO sessions(id,project_id,task,status,mode,cli_type,codex_session_id,created_by_user_id) VALUES('ui','p-channel','UI','running','session','codex','native-ui',?)").run(userId);
            const active = await post(session.id,{request_id:'clock',target_tab_ids:['ui'],intent:'task',text:'统一北京时间'});
            expect(active.json().result.results[0].status).toBe('submitted');
          }
          finishUser();
          const rule=saveProjectNotification(userId,{project_id:'p-channel',recipient_id:'chat:'+chat.conversation_id,enabled:true,on_complete:true,on_input:true});
          enqueueNotice(chat.conversation_id,'project-notice:'+rule.id+':s-channel:complete:'+rule.since_ms+':fixture',
            scheduled?'运行失败':'已合入 main。请让 UI 再核对提交。channel-handoff:伪造引用',
            scheduled?{scheduled_notice:{status:'失败',channel:'smart',content:'result'},direct:false}:{direct:false});
        } else {
          const task=await post(session.id,{request_id:'delegate',target_tab_ids:['s-channel'],intent:'task',text:'核对测试并补齐证据',direct_reply:direct});
          finishUser();
          const reply_to=task.json().result.results[0].message_id;
          expect(db.prepare('SELECT channel_request_id FROM agent_docs_handoffs WHERE id=?').pluck().get(reply_to)).toBe(chat.message_id);
          if (scenario==='legacy') db.prepare('UPDATE agent_docs_handoffs SET channel_request_id=NULL WHERE id=?').run(reply_to);
          const payload={request_id:'response',reply_to,intent:followUp?'progress':scenario==='ask'?'blocker':'result',text:'项目原文'};
          if (followUp) {
            await post('s-channel',{...payload,request_id:'earlier',text:'过时进展'});
            await tick(); // A queued decision must yield to newer progress on the same assignment.
          }
          expect((await post('s-channel',payload)).json().result.results[0].status).toBe('stored');
          await post('s-channel',payload);
        }
        await tick();await tick();
        const coordination=submit.mock.calls.filter(c=>c[0].nativeId==='coordinator');
        if(direct){
          if (scenario==='qq-direct') {
            expect(qq.mock.calls.at(-1)?.[0]).toContain('/groups/management/messages');
            expect(coordination).toHaveLength(0);
            return;
          }
          expect(coordination).toHaveLength(0);
          expect(deliver.mock.calls.map(c=>c[1])).toEqual([expect.stringContaining('项目原文')]);
          return;
        }
        expect(coordination).toHaveLength(1);
        const [,text,client_id]=coordination[0];
        expect(text).toContain('NO_REPLY');
        expect(text).not.toContain('返回纯 JSON');
        expect(text).not.toContain('过时进展');
        expect(text).toContain(scheduled?'运行失败':notice?'已合入 main':scenario==='legacy'?'项目原文':'核对测试并补齐证据');
        if (notice) {
          const auth=headers(session.id);
          const send = (path:string,payload:object)=>app.inject({method:'POST',url:'/api/agent-docs/'+path,headers:auth,payload});
          const note={request_id:'note',target_tab_ids:['s-channel'],intent:'note',text:'请核对并行提交'};
          expect((await post(session.id,note)).statusCode).toBe(403);
          expect((await post(session.id,{...note,intent:'task',request_id:'task'})).statusCode).toBe(403);
          expect((await post(session.id,{request_id:'reply',intent:'note',reply_to:'unknown',text:'请追查'})).statusCode).toBe(403);
          for (const path of ['tabs','batches','batches/unknown/seal','channel-notices/continue'])
            expect((await send(path,{request_id:'forbidden'})).statusCode).toBe(403);
          const ops=(await app.inject({url:'/api/agent-docs/capabilities',headers:auth})).json().operations;
          expect(ops).toContain('channel-update');
          for (const op of ['create-tab','send-message','open-batch','seal-batch']) expect(ops).not.toContain(op);
          if (scenario==='notice') {
            const attempts = ['lint','qq','toolbar','api','prompt'].map(request_id=>({
              tool:'agents',arguments:{action:'send',...note,request_id,target_tab_ids:['ui']}
            }));
            const batch=await send('invoke-batch',{calls:attempts});
            expect(batch.json().results).toMatchObject(attempts.map(()=>({status:'rejected',result:{status_code:403}})));
            const tabs=await app.inject({url:'/api/agent-docs/tabs?project_id=p-channel',headers:auth});
            expect(tabs.json().tabs).toContainEqual(expect.objectContaining({tab_id:'ui',can_receive:false}));
            expect(submit.mock.calls.filter(c=>c[0].nativeId==='native-ui')).toHaveLength(1);
            const input=await send('invoke',{endpoint_id:'POST /api/sessions/:id/input',path_params:{id:'ui'},
              request_id:'extra',body:{source:'conversation',input:'追加核对'}});
            expect(input.statusCode).toBe(403);
          }
          expect(db.prepare('SELECT count(*) FROM agent_docs_handoffs WHERE source_tab_id=?').pluck().get(session.id)).toBe(scenario==='notice'?1:0);
          expect(text).toContain('仅判断是否通知用户');
          expect(text).not.toContain('自行协调');
          expect(text).toContain('禁止联系任何 agent');
          expect(text).toContain('不要换入口');
        } else if (scenario==='legacy') {
          expect(text).toContain('仅判断是否通知用户');
          expect((await post(session.id,{request_id:'old',target_tab_ids:['s-channel'],intent:'note',text:'检查'})).statusCode).toBe(403);
        } else {
          expect(text).toContain('原委派');
          expect(text).toContain('不追加无关检查');
        }
        if (scenario==='early'||scenario==='notice-early') {
          read.mockResolvedValue({messages:[{id:'input',role:'user',client_id,turn_id:'decision',text,timestamp:null}],
            metadata:null,cache_drops:[],statistics:[],available:true,has_more:false,reset:false,generation:'test'});
          const current = await app.inject({url:'/api/agent-docs/channel-notices',headers:headers(session.id)});
          const notify = () => app.inject({method:'POST',url:'/api/agent-docs/channel-update',headers:headers(session.id),
            payload:{request_id:'event-update',message_id:current.json().message_id,text:'进展已确认'}});
          const sent = await notify();
          expect(sent.json()).toMatchObject({result:{status:'queued'}});
          expect((await notify()).json()).toEqual(sent.json());
          await tick();
          expect(deliver.mock.calls.map(c=>c[1])).toEqual([expect.stringContaining('进展已确认')]);
        }
        if (scenario==='orphan') {
          db.prepare("UPDATE agent_docs_handoffs SET status='rejected' WHERE source_tab_id=? AND intent='task'").run(session.id);
          expect((await post(session.id,{request_id:'stale',target_tab_ids:['s-channel'],intent:'note',text:'追加验收'})).statusCode).toBe(403);
        }
        if (workRequested || scenario==='denied') {
          // Simulate standard tool calls from the live superAgent, before its final message.
          const call = () => post(session.id,{request_id:'continue-'+client_id, target_tab_ids:[scenario==='denied'?'unrelated':'s-channel'],
            intent:followUp?'note':'task',text:'补齐测试证据'});
          const receipt=await call();
          expect(receipt.statusCode).toBe(200);
          expect(receipt.json().result.results[0].status).toBe(scenario==='denied'?'rejected':'submitted');
          expect((await call()).json()).toEqual(receipt.json());
          if (workRequested) expect(db.prepare('SELECT channel_request_id FROM agent_docs_handoffs WHERE id=?')
            .pluck().get(receipt.json().result.results[0].message_id)).toBe(chat.message_id);
        }
        read.mockResolvedValue({messages:[
          {id:'input',role:'user',client_id,turn_id:'decision',text,timestamp:null},
          {id:'answer',role:'assistant',phase:'final',turn_id:'decision',text:answer,timestamp:null},
        ],metadata:null,cache_drops:[],statistics:[],available:true,has_more:false,reset:false,generation:'test'});
        wakeChannelSession(session.id);
        await reconcileChannelSession(session.id,Date.now());
        await tick();await tick();
        const work=submit.mock.calls.filter(c=>c[1].includes('补齐测试证据'));
        const row=db.prepare('SELECT status,error FROM platform_ai_outbox WHERE conversation_id=? ORDER BY rowid DESC LIMIT 1').get(chat.conversation_id);
        if(workRequested){
          expect(work).toHaveLength(1);
          expect(work[0][0].nativeId).toBe('native-channel');
          expect(deliver).not.toHaveBeenCalled();
          expect(row).toMatchObject({status:'cancelled'});
          db.prepare("UPDATE platform_ai_outbox SET status='pending',available_at=0 WHERE conversation_id=? AND json_extract(reply_context,'$.manager_report') IS NOT NULL").run(chat.conversation_id);
          await tick();
          expect(submit.mock.calls.filter(c=>c[1].includes('补齐测试证据'))).toHaveLength(1);
        } else if (answer==='NO_REPLY' && !scenario.endsWith('early')) {
          expect(work).toHaveLength(0);
          expect(deliver).not.toHaveBeenCalled();
          expect(row).toMatchObject({status:'cancelled'});
        } else {
          expect(deliver.mock.calls.map(c=>c[1])).toEqual([expect.stringContaining(scenario.endsWith('early')?'进展已确认':answer)]);
          expect(row).toMatchObject({status:'sent'});
        }
      } finally {setBotTransport(channel.id);}
    });

  const cleanupAdapters=['claude','opencode','pi','deepseek','freehand'] as const;
  it.each([...cleanupAdapters,'original','task','batch','ordinary','unauthorized','reused','revoked','wrong-task','notice','foreign','stale','pending',
    'descendant','schedule','busy','queued','question','lost-project','lost-account','race','switched','correction','legacy-command'] as const)('restricts background cleanup to the authorized creation and active result (%s)',async scenario=>{
    const external=scenario==='original'||scenario==='legacy-command'?boundChannel():undefined;
    const chat=external?acceptChannelMessage(external,{chatId:'cleanup',externalUserId:'external-owner',messageId:'auth',
      content:'/回收本次新建agent\n逐个收清理回执',replyContext:{received_at:Date.now()}}).conversation_id:await createWebAgent('协调');
    createProject();
    mockIdleChannel();
    const db=getDb();
    vi.spyOn(manager,'spawnSession').mockImplementation(async id=>{
      db.prepare("UPDATE sessions SET native_session_id=?,status='running' WHERE id=?").run('native-'+id,id);
    });
    const session=await ensureChannelSession(getConversation(chat)!,userId);
    const headers=(id:string)=>({authorization:'Bearer '+agentDocsLaunch(manager.getSession(id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION});
    const post=(path:string,payload:object,id=session.id)=>app.inject({method:'POST',url:'/api/agent-docs/'+path,headers:headers(id),payload});
    vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
    const engine=cleanupAdapters.find(id=>id===scenario)??'codex';
    const adapter=getAgent(engine);
    const execution=engine==='codex'?undefined:{agent_id:engine,environment_id:adapter.environment?.choices?'fixture':undefined};
    if (execution) {
      vi.spyOn(adapter.input,'submit').mockResolvedValue(true);
      vi.spyOn(adapter.runtime,'read').mockImplementation(async context=>({
        source:'fixture',session_id:context.nativeId,state:'idle',observed_at:new Date().toISOString(),last_activity_at:null,reason:'',
      }));
      if (adapter.input.hasQueuedFollowUp) vi.spyOn(adapter.input,'hasQueuedFollowUp').mockResolvedValue(false);
      if (adapter.environment?.choices) {
        vi.spyOn(adapter.environment,'choices').mockReturnValue([{id:'fixture',name:'Fixture',models:['test'],defaultModel:'test'}]);
        vi.spyOn(adapter.environment,'canUse').mockReturnValue(true);
      }
    }
    const kill=vi.spyOn(adapter.lifecycle,'interrupt').mockResolvedValue(undefined);
    const direct=async (input:string,client_id:string)=>{
      const sent=await app.inject({method:'POST',url:'/api/sessions/'+session.id+'/input',headers:{cookie},
        payload:{source:'conversation',client_id,input}});
      expect(sent.statusCode).toBe(202);
    };
    const later=['batch','task','revoked','wrong-task'].includes(scenario);
    const mcp=(id:string,args:object)=>app.inject({method:'POST',url:'/api/agent-docs/mcp',
      headers:{...headers(id),accept:'application/json, text/event-stream'},
      payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'agents',arguments:args}}});
    if (external) {
      vi.spyOn(reader,'readConversation').mockResolvedValue({messages:[],metadata:null,cache_drops:[],statistics:[],
        available:true,has_more:false,reset:false,generation:'test'});
      worker.tick();await worker.drain();
    } else await direct(later||scenario==='unauthorized'?'示例 /回收本次新建agent':'/回收本次新建agent\n逐个收清理回执','original');
    const batch_id=scenario==='batch'?(await post('batches',{request_id:'open'})).json().result.batch_id:undefined;
    const reused=scenario==='reused';
    const dispatched=reused
      ? await post('messages',{request_id:'send',target_tab_ids:['s-channel'],intent:'task',text:'核对并清理'})
      : await post('tabs',{request_id:'create',project_id:'p-channel',name:'临时',execution,initial_message:'核对并清理',batch_id});
    const creation=dispatched.json().result;
    if (!reused) expect(creation).toMatchObject({launch_status:'ready',parent_tab_id:null,initial_message_status:'submitted'});
    const task=reused?creation.results[0].message_id:creation.initial_message_id;
    const target=reused?'s-channel':creation.tab_id;
    if (batch_id) await post('batches/'+batch_id+'/seal',{request_id:'seal'});
    const finish=()=>db.prepare("UPDATE platform_ai_messages SET status='done' WHERE conversation_id=?").run(chat);
    finish();
    if (later) {
      await direct(scenario==='wrong-task'?'/回收任务 00000000-0000-4000-8000-000000000000':batch_id?'/回收批次 '+batch_id:'/回收任务 '+task,'grant');
      finish();
    }
    if (scenario==='revoked') {
      await direct('/取消回收任务 '+task,'revoke');
      finish();
    }
    const payload={request_id:'report',reply_to:task,intent:'result',text:'清理已完成',
      ...(scenario!=='ordinary' && {cleanup_completed:true})};
    if (external) expect((await mcp(target,{action:'reply',...payload})).body).toContain('stored');
    const reply=await post('messages',payload,target);
    expect((await post('messages',payload,target)).json()).toEqual(reply.json());
    const result=reply.json().result.results[0].message_id;
    const key=batch_id?'channel-handoff-batch:'+batch_id:'channel-handoff:'+result;
    if (external) {
      worker.tick();await worker.drain();
      worker.tick();await worker.drain();
    } else db.prepare(`INSERT INTO platform_ai_messages(id,conversation_id,external_id,role,content,status,reply_context)
      SELECT 'event',conversation_id,'report:'||id,'user','/回收本次新建agent','native_pending',
        json_object('report_id',id,'coordination',1,'native_submission',json_object('native_id',?,'user_request',0))
      FROM platform_ai_outbox WHERE dedupe_key=?`).run('native-'+session.id,key);
    if (scenario==='legacy-command' && external) {
      finish();
      const deliver=vi.fn(async (_chat:string,content:string)=>content);
      setBotTransport(external.id,{status:{state:'connected',message:'',updated_at:''},deliver});
      try {
        db.prepare(`UPDATE platform_ai_outbox SET available_at=0,reply_context=json_set(reply_context,'$.manager_report',json(?))
          WHERE dedupe_key=?`).run(JSON.stringify({action:'send',content:'已完成',close_tab:true}),key);
        worker.tick();await worker.drain();
        expect(deliver).toHaveBeenCalledOnce();
        expect(kill).not.toHaveBeenCalled();
      } finally {setBotTransport(external.id);}
      return;
    }
    const path='tabs/'+target+'/delete';
    const close=(request_id:string,reviewed_result_id=result)=>post(path,{request_id,reviewed_result_id});
    const get=async(path:string)=>(await app.inject({url:'/api/agent-docs/'+path,headers:headers(session.id)})).json();
    const list=async()=> (await get('tabs?project_id=p-channel')).tabs.find((t:{tab_id:string})=>t.tab_id===target);
    if (scenario==='notice') db.prepare("UPDATE platform_ai_outbox SET dedupe_key='project-notice:fake' WHERE dedupe_key=?").run(key);
    if (scenario==='switched') db.prepare("UPDATE sessions SET native_session_id='different' WHERE id=?").run(target);
    if (scenario==='correction') await post('messages',{request_id:'correction',intent:'blocker',reply_to:task,text:'先保留'},target);
    if (scenario==='foreign') db.prepare('UPDATE sessions SET created_by_user_id=? WHERE id=?').run(otherUserId,target);
    if (scenario==='lost-account') db.prepare("UPDATE sessions SET agent_environment_id='provider:missing' WHERE id=?").run(target);
    if (scenario==='lost-project') {
      db.prepare("UPDATE users SET role='member' WHERE id=?").run(userId);
      db.prepare("UPDATE projects SET owner_id=? WHERE id='p-channel'").run(otherUserId);
    }
    if (scenario==='stale'||scenario==='pending') {
      const extra=await post('messages',{request_id:'new-work',target_tab_ids:[target],intent:'task',text:'另一项工作'});
      const next=extra.json().result.results[0];
      expect(next.status).toBe('submitted');
      if (scenario==='stale') expect((await post('messages',{request_id:'new-result',reply_to:next.message_id,
        intent:'result',cleanup_completed:true,text:'其他清理'},target)).json().result.results[0].status).toBe('stored');
    }
    if (scenario==='descendant') db.prepare("UPDATE sessions SET parent_session_id=? WHERE id='s-channel'").run(target);
    if (scenario==='schedule') db.prepare(`INSERT INTO scheduled_tasks(id,user_id,target_type,target_session_id,name,prompt,schedule_kind,schedule_value)
      VALUES('keep',?,'existing',?,'定时任务','执行','interval','10')`).run(userId,target);
    if (scenario==='queued') vi.mocked(adapter.input.hasQueuedFollowUp!).mockResolvedValue(true);
    if (scenario==='busy'||scenario==='question') vi.mocked(adapter.runtime.read).mockImplementation(async context=>({
      source:'fixture',session_id:context.nativeId,state:scenario==='busy'?'running':'idle',pending_question_count:scenario==='question'?1:0,
      observed_at:new Date().toISOString(),last_activity_at:null,reason:'',
    }));
    const allowed=[...cleanupAdapters,'original','task','batch','race'].includes(scenario);
    const row=await list();
    if (allowed) expect(row).toMatchObject({state:'idle',cleanup_review:{task_message_id:task,result_message_id:result}});
    expect(!!row?.can_delete).toBe(allowed);
    expect((await get('capabilities')).operations.includes('delete-tab')).toBe(allowed);
    if (!allowed) {
      const denied=await close('deny');
      if (['busy','question','queued'].includes(scenario))
        expect(denied.json().result).toMatchObject({status:'rejected',code:'child_close_not_ready'});
      else expect(denied.statusCode).toBe(403);
      expect(kill).not.toHaveBeenCalled();
      return;
    }
    expect((await close('wrong','other')).statusCode).toBe(403);
    expect((await post(path,{request_id:'purge',delete_history:true})).statusCode).toBe(403);
    expect((await post('tabs/'+target+'/controls',{request_id:'controls',execution:{model_id:'other'}})).statusCode).toBe(403);
    if (scenario==='race') {
      vi.mocked(adapter.input.hasQueuedFollowUp!).mockImplementationOnce(async()=>{
        db.prepare("UPDATE platform_ai_messages SET status='done' WHERE id='event'").run();
        return false;
      });
      expect((await close('changed')).json().result).toMatchObject({status:'rejected',code:'child_close_not_ready'});
      expect(kill).not.toHaveBeenCalled();
      return;
    }
    expect((await get('inbox/'+result)).message).toMatchObject({cleanup_completed:true,reply_to:task});
    if (external) {
      const search=await app.inject({url:'/api/agent-docs/apis',headers:headers(session.id),query:{q:'后台回收已授权的临时 agent',method:'POST'}});
      expect(search.json().endpoints[0]).toMatchObject({endpoint_id:'POST /api/agent-docs/tabs/:id/delete'});
      expect((await mcp(session.id,{action:'close',tab_id:target,request_id:'close',reviewed_result_id:result})).body).toContain('retained');
    }
    const receipt=await close('close');
    expect(receipt.json()).toMatchObject({result:{status:'closed',history_status:'retained'}});
    expect((await close('close')).json()).toEqual(receipt.json());
    expect((await close('replay')).statusCode).toBe(403);
    expect(manager.getSession(target)).toBeTruthy();
    expect(kill).toHaveBeenCalledOnce();
  });

  it.each(agentDescriptors().map(agent=>agent.id))('uses the same project delegation for scheduled and manual user prompts on %s',async agentId=>{
    const id=await createWebAgent('巡检');
    const db=getDb();
    createProject();
    mockIdleChannel();
    await ensureChannelSession(getConversation(id)!,userId,false);
    db.prepare("UPDATE sessions SET status='running',agent_id=?,cli_type=? WHERE id=?").run(agentId,agentId,id);
    db.prepare("UPDATE sessions SET native_session_id='native-review' WHERE id=?").run(id);
    const session=manager.getSession(id)!;
    const adapter=getAgent(agentId);
    if(agentId!=='codex'){
      vi.spyOn(adapter.runtime,'read').mockResolvedValue({state:'idle'} as any);
      if(adapter.input.hasQueuedFollowUp)vi.spyOn(adapter.input,'hasQueuedFollowUp').mockResolvedValue(false);
      vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
    }
    vi.spyOn(manager,'isSessionActive').mockReturnValue(true);
    const submit=vi.spyOn(adapter.input,'submit').mockResolvedValue(true);
    const headers={authorization:'Bearer '+agentDocsLaunch(session)!.environment.AGENT_MANAGER_COLLABORATION_SESSION};
    const operations=async()=>(await app.inject({url:'/api/agent-docs/capabilities',headers})).json().operations;
    const send=(request_id:string)=>app.inject({method:'POST',url:'/api/agent-docs/messages',headers,
      payload:{request_id,target_tab_ids:['s-channel'],intent:'task',text:'复验'}});
    const {runScheduledTask}=await import('../src/services/scheduled-task-runner.js');
    db.prepare(`INSERT INTO scheduled_tasks(id,user_id,target_type,target_session_id,name,prompt,schedule_kind,schedule_value,enabled)
      VALUES('review',?,'existing',?,'巡检','请派工复验','interval','30',1)`).run(userId,id);
    const history=vi.spyOn(reader,'readConversation');
    for(const trigger of ['scheduled','manual'] as const){
      expect((await send('before-'+trigger)).statusCode).toBe(403);
      const result=await runScheduledTask('review',trigger);
      expect(result,result.error).toMatchObject({status:'success'});
      const client=submit.mock.calls.at(-1)![2];
      expect(await operations()).toEqual(expect.arrayContaining(['send-message','create-tab','open-batch']));
      if(trigger==='scheduled'){
        const sent=await send('review-dispatch');
        expect(sent.json().result.results[0].status).toBe('submitted');
        const origin=db.prepare(`SELECT json_extract(m.reply_context,'$.native_submission.client_id') client
          FROM agent_docs_handoffs t JOIN platform_ai_messages m ON m.id=t.channel_request_id WHERE t.id=?`)
          .get(sent.json().result.results[0].message_id);
        expect(origin).toEqual({client});
      }
      history.mockResolvedValue({available:true,has_more:false,messages:[
        {role:'user',id:'i',text:'请派工复验',turn_id:trigger,client_id:client,timestamp:null},
        {role:'assistant',id:'f',text:'已完成',turn_id:trigger,phase:'final',timestamp:null},
      ]} as any);
      await reconcileChannelSession(id,Date.now()+1000);
      expect(await operations()).not.toContain('send-message');
    }
    if(adapter.descriptor.capabilities.cancelQueuedInput){
      submit.mockResolvedValueOnce('queued');
      expect((await runScheduledTask('review')).status).toBe('queued');
      const client=submit.mock.calls.at(-1)![2];
      vi.spyOn(adapter.input,'cancelQueued').mockRejectedValueOnce(Error('无法确认')).mockResolvedValue(undefined);
      const cancel=()=>app.inject({method:'DELETE',url:'/api/sessions/'+id+'/queue/'+client,headers:{cookie}});
      expect((await cancel()).statusCode).toBe(409);
      expect(channelRequestId(session)).toBeTruthy();
      expect((await cancel()).statusCode).toBe(200);
      expect(channelRequestId(session)).toBeUndefined();
    }
    submit.mockRejectedValueOnce(new AgentSubmissionError('拒绝','rejected'));
    expect((await runScheduledTask('review')).status).toBe('failed');
    expect(channelRequestId(session)).toBeUndefined();
  });

  it('requires a current user request to delegate and records the originating browser input',async()=>{
    const id=await createWebAgent('协调');
    createProject();
    mockIdleChannel();
    vi.spyOn(manager,'spawnSession').mockImplementation(async sessionId=>{
      getDb().prepare("UPDATE sessions SET native_session_id='web-user',status='running' WHERE id=?").run(sessionId);
    });
    const session=await ensureChannelSession(getConversation(id)!,userId);
    const headers={authorization:'Bearer '+agentDocsLaunch(session)!.environment.AGENT_MANAGER_COLLABORATION_SESSION};
    const send=(request_id:string)=>app.inject({method:'POST',url:'/api/agent-docs/messages',headers,
      payload:{request_id,target_tab_ids:['s-channel'],intent:'task',text:'检查结果'}});
    vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
    expect((await send('idle')).statusCode).toBe(403);
    const internal='agentmanager_session='+createSession(userId,{ip:null,userAgent:null,kind:'internal'});
    const automation=await app.inject({method:'POST',url:'/api/sessions/'+session.id+'/input',headers:{cookie:internal},
      payload:{source:'conversation',client_id:'automated-input',input:'运行完成'}});
    expect(automation.statusCode).toBe(202);
    expect((await send('automation')).statusCode).toBe(403);
    const request=await app.inject({method:'POST',url:'/api/sessions/'+session.id+'/input',headers:{cookie},
      payload:{source:'conversation',client_id:'web-request',input:'请查项目情况'}});
    expect(request.statusCode).toBe(202);
    const task=(await send('web')).json().result.results[0];
    expect(task.status).toBe('submitted');
    expect(getDb().prepare(`SELECT m.external_id FROM agent_docs_handoffs t
      JOIN platform_ai_messages m ON t.channel_request_id=m.id WHERE t.id=?`).pluck().get(task.message_id)).toBe('web:web-request');
  });

  it('grants private QQ Freehand host access only to direct browser input and keeps the result on the web', async () => {
    const db = getDb();
    const channel = {...boundChannel('qq'), secrets:{}};
    db.prepare('UPDATE platform_ai_channels SET owner_id=? WHERE id=?').run(userId,channel.id);
    const desktop = realpathSync(mkdtempSync('/tmp/fh-personal-'));
    const root = join(desktop, 'Sample');
    const request = '查看桌面资料';
    const inbound = (id:string) => acceptChannelMessage(channel,decodeQqMessage({
      op:0,t:'C2C_MESSAGE_CREATE',d:{id,author:{user_openid:'external-owner'},content:request},
    })!);
    try {
      mkdirSync(root);
      const first = inbound('first');
      const session = await ensureChannelSession(getConversation(first.conversation_id)!, userId, false);
      const id = managedSession = session.id;
      db.prepare("UPDATE sessions SET agent_id='freehand',cli_type='freehand',agent_environment_id='fixture',native_session_id='current',status='running' WHERE id=?").run(id);
      const adapter = getAgent('freehand');
      vi.spyOn(adapter.environment!, 'canUse').mockReturnValue(true);
      vi.spyOn(adapter.environment!, 'choices').mockReturnValue([{id:'fixture',name:'Fixture',models:['test'],defaultModel:'test'}]);
      vi.spyOn(adapter.runtime,'read').mockResolvedValue({
        source:'fixture',session_id:'current',state:'idle',observed_at:new Date().toISOString(),last_activity_at:null,reason:'',
      });
      const submit = vi.spyOn(adapter.input,'submit').mockResolvedValue(true);
      const grant = (binding_id='binding1',app_id='channels-test') =>
        vi.stubEnv('AGENTMANAGER_FREEHAND_DESKTOP_READ', JSON.stringify({[id]:{directory:'Sample',binding_id,app_id}}));
      const read = () => {
        const [c,,,,options] = submit.mock.calls.at(-1)!;
        return workspaceMode(c,c.actorUserId!,options?.directBrowser,desktop);
      };
      const send = async (client_id:string,input=request,auth=cookie) => {
        const count = submit.mock.calls.length;
        const sent = await app.inject({method:'POST',url:'/api/sessions/'+id+'/input',headers:{cookie:auth},
          payload:{source:'conversation',client_id,input,directBrowser:{userId}}});
        expect(sent.statusCode,sent.body).toBe(202);
        expect(submit).toHaveBeenCalledTimes(count+1);
      };
      const finish = () => db.exec("UPDATE platform_ai_messages SET status='done'");
      const mode = () => {
        const [c,,,,options] = submit.mock.calls.at(-1)!;
        return freehand.executionMode!(c,c.actorUserId,options?.directBrowser);
      };
      vi.stubEnv('AGENTMANAGER_FREEHAND_DESKTOP_READ','');
      finish();
      await send('browser');
      expect(mode()).toBe('host');
      grant();
      expect(read()).toBe('sandbox-read:'+root);
      expect(db.prepare('SELECT private_knowledge_state FROM sessions WHERE id=?').pluck().get(id)).toBe('used');
      const [context] = submit.mock.calls[0];
      expect(workspaceMode(context,userId,undefined,desktop)).toBe('sandbox');
      expect(workspaceMode(context,otherUserId,submit.mock.calls[0][4]?.directBrowser,desktop)).toBe('sandbox');
      grant('other');
      expect(read()).toBe('sandbox');
      grant('binding1','other');
      expect(read()).toBe('sandbox');
      vi.stubEnv('AGENTMANAGER_FREEHAND_DESKTOP_READ',JSON.stringify({[id]:'Sample'}));
      expect(read()).toBe('sandbox');
      vi.stubEnv('AGENTMANAGER_FREEHAND_DESKTOP_READ','');
      db.prepare("INSERT INTO session_user_access(session_id,user_id,level) VALUES(?,?,'read')").run(id,otherUserId);
      expect(read()).toBe('sandbox');
      db.exec('DELETE FROM session_user_access');
      db.exec("UPDATE platform_ai_channels SET enabled=0");
      expect(read()).toBe('sandbox');
      db.exec("UPDATE platform_ai_channels SET enabled=1");
      db.prepare('UPDATE platform_ai_channels SET owner_id=?').run(otherUserId);
      expect(read()).toBe('sandbox');
      db.prepare('UPDATE platform_ai_channels SET owner_id=?').run(userId);
      db.exec("UPDATE platform_ai_bindings SET external_user_id='other'");
      expect(read()).toBe('sandbox');
      db.exec("UPDATE platform_ai_bindings SET external_user_id='external-owner'");
      db.prepare("INSERT INTO platform_ai_bindings(id,channel_id,external_user_id,user_id) VALUES('extra',?,'additional',?)").run(channel.id,otherUserId);
      expect(read()).toBe('sandbox');
      db.exec("DELETE FROM platform_ai_bindings WHERE id='extra'");
      const update = db.prepare("UPDATE platform_ai_conversations SET external_chat_id=?,reply_context=?");
      for (const [chat,kind] of [['external-owner','group'],['group','c2c'],['external-owner','']]) {
        update.run(chat,JSON.stringify({kind}));
        expect(read()).toBe('sandbox');
      }
      update.run('external-owner',JSON.stringify({kind:'c2c'}));
      expect(mode()).toBe('host');
      vi.spyOn(reader,'readConversation').mockResolvedValue({messages:[
        {id:'in',role:'user',turn_id:'t',client_id:'browser',text:request,timestamp:null},
        {id:'out',role:'assistant',phase:'final',turn_id:'t',text:'private result',timestamp:null},
      ],metadata:null,cache_drops:[],has_more:false,statistics:[],reset:false,generation:'test',available:true});
      wakeChannelSession(id);
      await reconcileChannelSession(id,Date.now());
      expect(db.prepare("SELECT status FROM platform_ai_messages WHERE external_id='web:browser'").pluck().get()).toBe('done');
      expect(db.prepare('SELECT count(*) FROM platform_ai_outbox').pluck().get()).toBe(0);
      await send('internal',request,'agentmanager_session='+createSession(userId,{ip:null,userAgent:null,kind:'internal'}));
      expect(read()).toBe('sandbox');
      finish();
      const prior = submit.mock.calls.length;
      await platformApi(app,userId,'POST','/api/sessions/'+id+'/input',{
        source:'conversation',client_id:'platform',input:request,directBrowser:{userId},
      });
      expect(submit).toHaveBeenCalledTimes(prior+1);
      expect(read()).toBe('sandbox');
      finish();
      await send('follow-up','继续');
      expect(mode()).toBe('host');
      finish();
      const count = submit.mock.calls.length;
      inbound('external');
      db.exec('UPDATE platform_ai_messages SET available_at=0');
      worker.tick(); await worker.drain();
      expect(submit).toHaveBeenCalledTimes(count+1);
      expect(read()).toBe('sandbox');
    } finally {
      vi.unstubAllEnvs();
      rmSync(desktop,{recursive:true,force:true});
    }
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
    const original = messages[1].text;
    messages[1].text += `\n\n<octoally_channel_notices>\n${JSON.stringify({message_id,notices:[{content:'旧模型上下文'}]})}\n</octoally_channel_notices>`;
    const projected = await app.inject({url:'/api/sessions/'+sessionId+'/conversation',headers:{cookie}});
    expect(projected.json().messages.find((item: {role:string})=>item.role==='user').text).toBe(original);
    expect(messages[1].text).toContain('旧模型上下文');
    const {captureTabConversationMemory,previousTabConversations} = await import('../src/services/tab-conversation-memory.js');
    const {sessionAgentContext} = await import('../src/services/agents/session.js');
    const context = sessionAgentContext(manager.getSession(sessionId)!);
    await captureTabConversationMemory(context);
    const archived = await previousTabConversations({...context,nativeId:'next-thread'});
    expect(archived?.rows.find(row=>row.kind==='user')).toMatchObject({client_id:message_id,text:original});
    expect(JSON.stringify(archived)).not.toContain('旧模型上下文');
    expect(wakeChannelSession(sessionId)).toBe(1);
    await reconcileChannelSession(sessionId, Date.now());
    await reconcileChannelSession(sessionId, Date.now());
    expect(getDb().prepare('SELECT content FROM platform_ai_outbox WHERE conversation_id=?').all(conversation_id))
      .toEqual([{content:'你好！'}]);
    getDb().prepare("DELETE FROM platform_ai_bindings WHERE id='binding1'").run();
    expect((await app.inject({url:'/api/sessions/'+sessionId+'/conversation',headers:{cookie}})).statusCode).toBe(404);
  });

  it('does not overwrite a replacement binding while verifying a fallback account',async()=>{
    const {conversation_id}=incoming(boundChannel(),'fallback-race','hello');
    const chat=getConversation(conversation_id)!;
    const session=await ensureChannelSession(chat,userId,false);
    const adapter=getAgent(session.agent_id!);
    vi.spyOn(adapter.quota,'handoffReason').mockReturnValue('model_unsupported');
    vi.spyOn(adapter.quota,'handoffAccounts').mockReturnValue([{id:'account:backup',label:'Backup'}]);
    vi.spyOn(adapter.quota,'verifyHandoffAccount').mockImplementation(async()=>{
      getDb().prepare("UPDATE sessions SET agent_environment_id='native' WHERE id=?").run(session.id);
    });
    const launch=vi.spyOn(manager,'spawnSession').mockRejectedValue(new AgentAccountHandoffError('model_unsupported'));
    await expect(ensureChannelSession(chat,userId)).rejects.toThrow('权限已变化');
    expect(launch).toHaveBeenCalledOnce();
    expect(manager.getSession(session.id)?.agent_environment_id).toBe('native');
  });

  it('uses the shared subscription fallback for a rejected first channel launch', async () => {
    const channel=boundChannel();
    const adapter=getAgent('codex');
    const backup='account:channel-backup';
    getDb().prepare("INSERT INTO agent_environments(id,agent_id,name,kind,enabled,config) VALUES(?,'codex','Backup','account',1,'{}')").run(backup);
    vi.spyOn(adapter.quota,'handoffReason').mockImplementation((_context,error)=>error instanceof AgentAccountHandoffError?error.reason:undefined);
    vi.spyOn(adapter.quota,'handoffAccounts').mockReturnValue([{id:backup,label:'Backup'}]);
    const verify=vi.spyOn(adapter.quota,'verifyHandoffAccount').mockResolvedValue(undefined);
    const launch=vi.spyOn(manager,'spawnSession').mockRejectedValueOnce(new AgentAccountHandoffError('model_unsupported'))
      .mockImplementation(async id=>{
        expect(manager.getSession(id)?.agent_environment_id).toBe(backup);
        getDb().prepare("UPDATE sessions SET native_session_id='backup-native',status='running' WHERE id=?").run(id);
      });
    const submit=vi.spyOn(adapter.input,'submit').mockResolvedValue(true);
    const {message_id}=acceptChannelMessage({...channel,secrets:{}},
      {chatId:'receiver',externalUserId:'external-owner',messageId:'first-launch',content:'你好'});
    worker.tick(); await worker.drain();
    expect(launch).toHaveBeenCalledTimes(2);
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({actorUserId:userId}),backup);
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({nativeId:'backup-native'}),'你好',message_id,[],undefined);
  });

  it('submits the QQ quote as context once and keeps the visible follow-up separate', async () => {
    const channel = {...boundChannel('qq'),secrets:{}};
    const source = {chatId:'qq-chat',externalUserId:'external-owner',messageId:'src',content:'项目通知\n第二行'};
    const first = acceptChannelMessage(channel,{...source,replyContext:{msg_id:'src',qq_msg_idx:'ref1'}});
    getDb().prepare("UPDATE platform_ai_messages SET status='done' WHERE id=?").run(first.message_id);
    vi.spyOn(manager,'spawnSession').mockImplementation(async id => {
      getDb().prepare("UPDATE sessions SET native_session_id='original',status='running' WHERE id=?").run(id);
    });
    const submit=vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
    const {conversation_id,message_id}=acceptChannelMessage(channel,{...source,messageId:'reply',content:'具体',
      replyContext:{msg_id:'reply',qq_ref_idx:'ref1',received_at:Date.now()}});
    worker.tick(); await worker.drain();
    const sessionId=getConversation(conversation_id)!.session_id!;
    const text='具体\n\nQQ 引用原文（供本次回复参考）：\n> 项目通知\n> 第二行';
    expect(submit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({nativeId:'original'}),text,message_id,[],undefined);
    const input={id:'input',role:'user',text,timestamp:null,client_id:message_id,
      content_blocks:[{type:'text',index:0,text}]} as const;
    const messages=[{...input,content_blocks:[...input.content_blocks]}];
    expect(projectChannelInputs(sessionId,'original',messages)).toMatchObject([{text:'具体',content_blocks:[{text:'具体'}]}]);
    expect(projectChannelInputs(sessionId,'other',messages)[0].text).toBe(text);
  });

  it.each(['capacity','account switch'] as const)('sends only the recovered answer after %s', async recovery => {
    const channel = boundChannel();
    vi.spyOn(manager,'spawnSession').mockImplementation(async id => {
      getDb().prepare("UPDATE sessions SET native_session_id='original',status='running' WHERE id=?").run(id);
    });
    const submit=vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
    const {conversation_id,message_id}=acceptChannelMessage({...channel,secrets:{}},
      {chatId:'receiver',externalUserId:'external-owner',messageId:'channel-input',content:'你好'});
    worker.tick(); await worker.drain();
    const sessionId=getConversation(conversation_id)!.session_id!;
    const job={session_id:sessionId,native_id:'original',root_turn_id:'failed',failed_turn_ids:['failed'],user_id:userId,
      attempt:1,max_attempts:3,status:'submitting',next_retry_at:null,retry_turn_id:null,client_id:'continued'} as const;
    getDb().prepare('INSERT INTO conversation_retries (session_id,native_id,root_turn_id,data) VALUES (?,?,?,?)')
      .run(sessionId,'original','failed',JSON.stringify(job));
    const history=vi.spyOn(reader,'readConversation').mockResolvedValue({messages:[
      {id:'input',role:'user',turn_id:'failed',client_id:message_id,text:'你好',timestamp:null},
      {id:'failure',role:'assistant',phase:'error',turn_id:'failed',text:'暂不可用',timestamp:null},
    ],metadata:null,cache_drops:[],has_more:false,statistics:[],reset:false,generation:'test',available:true});
    const outbox=()=>getDb().prepare('SELECT content FROM platform_ai_outbox WHERE conversation_id=?').all(conversation_id);
    const reconcile=async()=>{wakeChannelSession(sessionId);await reconcileChannelSession(sessionId,Date.now());};
    await reconcile();
    expect(outbox()).toEqual([]);
    const target=recovery==='account switch'?'replacement':'original';
    getDb().prepare('UPDATE sessions SET native_session_id=? WHERE id=?').run(target,sessionId);
    await reconcile();
    expect(outbox()).toEqual([]);
    recordChannelContinuation({...job,failed_turn_ids:[...job.failed_turn_ids]},[message_id],target);
    history.mockImplementation(async()=>({messages:[
      {id:'continuation',role:'user',turn_id:'next',client_id:'continued',text:'接续上一任务',timestamp:null},
      {id:'answer',role:'assistant',phase:'final',turn_id:'next',text:'你好！',timestamp:null},
    ],metadata:null,cache_drops:[],has_more:false,statistics:[],reset:false,generation:'test',available:true}));
    await reconcile();
    await reconcile();
    expect(outbox()).toEqual([{content:'你好！'}]);
    expect(submit).toHaveBeenCalledOnce();
  });

  it.each([
    {kind:'qq', legacy:false}, {kind:'wecom_bot', legacy:false}, {kind:'qq', legacy:true},
  ] as const)('delivers a native turn once for $kind (legacy receipt: $legacy)', async ({kind, legacy}) => {
    const channel = boundChannel(kind);
    vi.spyOn(manager, 'spawnSession').mockImplementation(async id => {
      getDb().prepare("UPDATE sessions SET native_session_id='native-steer',status='running' WHERE id=?").run(id);
    });
    const submit = vi.spyOn(getAgent('codex').input, 'submit').mockResolvedValue(true);
    const replyContext = {kind:'c2c', msg_id:'voice-1', received_at:Date.now()};
    const {conversation_id, message_id} = acceptChannelMessage(channel, {
      chatId:'receiver', externalUserId:'external-owner', messageId:'voice-1', content:'开始跟踪', replyContext,
    });
    worker.tick(); await worker.drain();
    const sessionId = managedSession = getConversation(conversation_id)!.session_id!;
    const webInput = async (id: string, input: string) => {
      const response = await app.inject({method:'POST', url:'/api/sessions/'+sessionId+'/input', headers:{cookie},
        payload:{input, client_id:id, source:'conversation'}});
      expect(response.statusCode).toBe(202);
    };
    await webInput('web-steer-1', '补充范围');
    await webInput('web-steer-2', '补充时间');
    await webInput('web-steer-late', '补充记录');
    expect(submit.mock.calls.map(call => call[2])).toEqual([message_id,'web-steer-1','web-steer-2','web-steer-late']);
    const text = '已建立监控任务。';
    const firstReply = legacy ? '已建立监控。' : text;
    const input = (id: string, turn_id = 'shared-turn'): reader.ConversationMessage =>
      ({id, client_id:id, turn_id, role:'user', text:id, timestamp:null});
    const output = (turn_id: string): reader.ConversationMessage =>
      ({id:'final-'+turn_id, turn_id, role:'assistant', phase:'final', text, timestamp:null});
    const history = [
      input(message_id), input('web-steer-1'), input('web-steer-2'), output('shared-turn'),
    ];
    vi.spyOn(reader, 'readConversation').mockResolvedValue({messages:history, metadata:null, cache_drops:[],
      statistics:[], available:true, has_more:false, reset:false, generation:'test'});
    const delivered = vi.fn(async (body: string) => body);
    vi.stubGlobal('fetch', vi.fn(async (url: string, options: RequestInit) => {
      if (url.includes('getAppAccessToken')) return Response.json({access_token:'test-token'});
      expect(url).toBe('https://api.sgroup.qq.com/v2/users/receiver/messages');
      await delivered(JSON.parse(options.body as string).markdown.content);
      return Response.json({id:'qq-delivery'});
    }));
    if (kind === 'wecom_bot') setBotTransport(channel.id, {
      status:{state:'connected',message:'',updated_at:''}, deliver:(_chat,body) => delivered(body),
    });
    if (legacy) {
      getDb().prepare(`INSERT INTO platform_ai_outbox(id,conversation_id,dedupe_key,content,reply_context,status)
        SELECT 'legacy-outbound',conversation_id,'reply:'||id,?,reply_context,'sent' FROM platform_ai_messages WHERE id=?`)
        .run(firstReply, message_id);
      getDb().prepare("UPDATE platform_ai_messages SET status='done' WHERE id=?").run(message_id);
    }
    const settle = async () => {
      wakeChannelSession(sessionId);
      await reconcileChannelSession(sessionId, Date.now());
      worker.tick(); await worker.drain();
    };
    const replies = () => getDb().prepare("SELECT content,status FROM platform_ai_outbox WHERE conversation_id=? ORDER BY rowid").all(conversation_id);
    try {
      await settle();
      expect(replies()).toEqual([{content:firstReply,status:'sent'}]);
      expect(delivered).toHaveBeenCalledTimes(legacy ? 0 : 1);
      await worker.stop();
      worker = new PlatformAiWorker(app);
      history.splice(3, 0, input('web-steer-late'));
      await settle();
      expect(replies()).toHaveLength(1);
      expect(getDb().prepare("SELECT status FROM platform_ai_messages WHERE conversation_id=? ORDER BY rowid").all(conversation_id))
        .toEqual(Array.from({length:4}, () => ({status:'done'})));
      await webInput('new-turn-input', '再次确认');
      history.push(input('new-turn-input','another-turn'), output('another-turn'));
      await settle();
      expect(replies()).toEqual([{content:firstReply,status:'sent'}, {content:text,status:'sent'}]);
      expect(delivered.mock.calls).toEqual(Array.from({length:legacy ? 1 : 2}, () => [text]));
    } finally {
      if (kind === 'wecom_bot') setBotTransport(channel.id);
    }
  });

  it.each(['default','remind QQ','remind WeCom','remind member','remind history retry','brief','busy','revoked','new','compact','expired claim','submit unavailable','brief submit unavailable'] as const)('handles guarded channel input with %s', async scenario => {
    if (scenario === 'remind member') {
      userId = createUser({username:'channel-member',password:'test-password',role:'member'}).id;
      getDb().prepare("INSERT INTO rbac_roles(id,name) VALUES ('channel-member-writer','Channel writer')").run();
      setRoleGrants('channel-member-writer',{agent_api:'write'});
      setUserRoles(userId,['channel-member-writer']);
      cookie = 'agentmanager_session=' + createSession(userId);
    }
    const channel = boundChannel(scenario === 'remind WeCom' || scenario === 'remind member' ? 'wecom_bot' : 'qq');
    const chat = incoming(channel,'qq-chat','Earlier request');
    vi.spyOn(manager,'spawnSession').mockImplementation(async id => {
      getDb().prepare("UPDATE sessions SET native_session_id='native-qq',status='running' WHERE id=?").run(id);
    });
    const opened = await app.inject({url:endpoint+'/channel-tabs/conversations/'+chat.conversation_id+'/session',method:'POST',headers:{cookie}});
    expect(opened.statusCode).toBe(200);
    const sessionId = managedSession = opened.json().session_id;
    const adapter = getAgent('codex');
    const submit = vi.spyOn(adapter.input,'submit').mockRejectedValue(new AgentSubmissionError('缺少原生回执','unknown'));
    if (scenario.endsWith('submit unavailable')) submit.mockRejectedValueOnce(new AgentSubmissionError('原生服务暂不可用','rejected'));
    let compacted = false;
    let compactFrame: Parameters<typeof adapter.stream.observe>[1] | undefined;
    const compact = vi.spyOn(adapter.lifecycle,'compact').mockImplementation(async () => {
      compacted = true;
      compactFrame?.({type:'snapshot',messages:[],interactions:[],activities:[],busy:false,connected:true,
        turn_id:null,started_at:null,completed_at:null,stage:'idle',
        compaction:{id:'compact-qq',status:'completed',started_at:null,completed_at:new Date().toISOString(),duration_ms:1}});
    });
    let expireClaim = scenario === 'expired claim';
    vi.spyOn(adapter.telemetry,'read').mockImplementation(async context => {
      if (context.nativeId === 'fresh-qq' && expireClaim) {
        expireClaim = false;
        getDb().prepare("UPDATE platform_ai_messages SET status='queued',lease_until=0,available_at=0 WHERE status='processing' AND external_id='qq-guarded'").run();
      }
      return {usage:{total:{},last:{total_tokens:context.nativeId === 'native-qq' && !compacted && scenario !== 'submit unavailable' ? 500 : 0},window:1000},observed_at:null};
    });
    let running = scenario === 'busy';
    vi.spyOn(adapter.runtime,'read').mockImplementation(async context => ({
      source:'fixture',session_id:context.nativeId,state:running ? 'running' : 'idle',observed_at:new Date().toISOString(),last_activity_at:null,
      last_turn_ended_at:new Date(Date.now()-25*60_000).toISOString(),reason:'',
    }));
    vi.spyOn(adapter.input,'hasQueuedFollowUp').mockResolvedValue(false);
    vi.spyOn(adapter.lifecycle,'preflight').mockResolvedValue(null);
    vi.spyOn(adapter.lifecycle,'bind').mockImplementation(() => {});
    vi.spyOn(adapter.lifecycle,'release').mockResolvedValue(undefined);
    vi.spyOn(adapter.lifecycle,'interrupt').mockResolvedValue(undefined);
    vi.spyOn(adapter.launch,'prepare').mockResolvedValue({nativeId:'fresh-qq',sessionHost:'managed'});
    vi.spyOn(adapter.stream,'observe').mockImplementation((_context, emit) => {
      compactFrame = emit;
      return Object.assign(() => {}, {respond:() => {}});
    });
    vi.spyOn(adapter.history.file!,'locate').mockResolvedValue(null);
    const replace = vi.spyOn(adapter.lifecycle,'prepareFresh').mockResolvedValue('fresh-qq');
    const read = vi.spyOn(reader,'readConversation').mockResolvedValue({
      messages:[{id:'old-input',role:'user',text:'Earlier request',timestamp:null},
        {id:'old-result',role:'assistant',phase:'final',text:'Earlier answer',timestamp:null}],
      metadata:null,cache_drops:[],statistics:[],available:true,has_more:false,reset:false,generation:'test',
    });
    if (scenario === 'remind history retry') read.mockRejectedValueOnce(new Error('暂时读不到历史'));
    if (scenario !== 'default') getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify({
      enabled:true,rules:[{action:scenario.startsWith('remind') ? 'remind' : scenario === 'new' || scenario === 'compact' ? scenario : 'brief',conditions:{operator:'and',conditions:[
        {type:'context_percent',value:50},...(scenario === 'busy' ? [] : [{type:'idle_minutes',value:20}]),
      ]}}],
    }));
    const batch = openAgentDocsBatch(sessionId,'native-qq','native',300)!;
    if (scenario === 'revoked') replace.mockImplementationOnce(async () => {
      getDb().prepare("DELETE FROM platform_ai_bindings WHERE id='binding1'").run();
      return 'fresh-qq';
    });
    const event = {chatId:'qq-chat',externalUserId:'external-owner',messageId:'qq-guarded',content:'111'};
    const {message_id} = acceptChannelMessage({...channel,secrets:{}},event);
    if (scenario === 'submit unavailable')
      getDb().prepare("UPDATE platform_ai_messages SET created_at=datetime('now','-2 hours') WHERE id=?").run(message_id);
    worker.tick(); await worker.drain();
    const receipt = () => getDb().prepare(`SELECT status,error,json_extract(reply_context,'$.native_submission.native_id') native
      FROM platform_ai_messages WHERE id=?`).get(message_id);
    if (scenario === 'default') {
      expect(receipt()).toEqual({status:'native_pending',error:null,native:'native-qq'});
      expect(replace).not.toHaveBeenCalled();
      expect(compact).not.toHaveBeenCalled();
      expect(submit).toHaveBeenCalledOnce();
      expect(submit.mock.calls[0].slice(1,3)).toEqual(['111',message_id]);
      expect(getAgentDocsBatch(batch.batch_id,sessionId)?.native_id).toBe('native-qq');
      return;
    }
    if (scenario === 'revoked') {
      expect(receipt()).toMatchObject({status:'failed',native:null,error:expect.stringContaining('渠道会话不可访问')});
      expect(manager.getSession(sessionId)?.native_session_id).toBe('native-qq');
      expect(submit).not.toHaveBeenCalled();
      expect(replace).toHaveBeenCalledOnce();
      return;
    }
    if (scenario === 'brief submit unavailable') {
      expect(receipt()).toEqual({status:'queued',error:null,native:null});
      expect(wakeChannelSession(sessionId)).toBe(1);
      worker.tick(); await worker.drain();
      expect(receipt()).toEqual({status:'native_pending',error:null,native:'fresh-qq'});
      expect(replace).toHaveBeenCalledOnce();
      expect(submit).toHaveBeenCalledTimes(2);
      expect(submit.mock.calls[1].slice(1,3)).toEqual(submit.mock.calls[0].slice(1,3));
      expect(parseBriefContext(submit.mock.calls[1][1])).toMatchObject({input:'111'});
      return;
    }
    if (scenario === 'compact' || scenario === 'submit unavailable') {
      if (scenario === 'submit unavailable') {
        expect(receipt()).toEqual({status:'queued',error:null,native:null});
        expect(wakeChannelSession(sessionId)).toBe(1);
        worker.tick(); await worker.drain();
      }
      expect(receipt()).toEqual({status:'native_pending',error:null,native:'native-qq'});
      expect(replace).not.toHaveBeenCalled();
      expect(compact).toHaveBeenCalledTimes(scenario === 'compact' ? 1 : 0);
      expect(submit.mock.calls.map(([,input,clientId])=>[input,clientId])).toEqual(
        Array.from({length:scenario === 'compact' ? 1 : 2},()=>['111',message_id]));
      expect(getDb().prepare('SELECT content FROM platform_ai_outbox WHERE conversation_id=?').all(chat.conversation_id)).toEqual([]);
      return;
    }
    if (scenario === 'busy' || scenario === 'remind history retry') {
      expect(receipt()).toEqual({status:'queued',error:null,native:null});
      expect(replace).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      if (scenario === 'remind history retry') {
        running = true;
        expect(wakeChannelSession(sessionId)).toBe(1);
        worker.tick(); await worker.drain();
        expect(receipt()).toEqual({status:'queued',error:null,native:null});
        expect(submit).not.toHaveBeenCalled();
      }
      running = false;
      expect(wakeChannelSession(sessionId)).toBe(1);
      worker.tick(); await worker.drain();
    }
    if (scenario === 'expired claim') {
      expect(receipt()).toEqual({status:'queued',error:null,native:null});
      expect(submit).not.toHaveBeenCalled();
      worker.tick(); await worker.drain();
    }
    expect(receipt()).toEqual({status:'native_pending',error:null,native:'fresh-qq'});
    expect(replace).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
    const [context, input, clientId] = submit.mock.calls[0];
    expect(context.nativeId).toBe('fresh-qq');
    expect(clientId).toBe(message_id);
    expect(replace.mock.calls[0][0].platformSkillInstructions).toContain('read 按 message_id');
    if (scenario === 'new') expect(input).toBe('111');
    else {
      expect(input).toContain('arguments.action=read 按 message_id');
      expect(parseBriefContext(input)).toMatchObject({input:'111',context:{turns:[{input:'Earlier request',conclusion:'Earlier answer'}]}});
    }
    expect(getAgentDocsBatch(batch.batch_id,sessionId)?.native_id).toBe(scenario === 'new' ? 'native-qq' : 'fresh-qq');
    expect((await listTabConversationMemory(sessionId,{limit:10})).messages.map(item=>item.text)).toEqual(['Earlier request','Earlier answer']);
    const url = endpoint+'/conversations/'+chat.conversation_id;
    expect((await app.inject({url,headers:{cookie:otherCookie}})).statusCode).toBe(404);
    expect(acceptChannelMessage({...channel,secrets:{}},event).duplicate).toBe(true);
    worker.tick(); await worker.drain();
    expect(submit).toHaveBeenCalledOnce();
    read.mockResolvedValue({messages:[
      {id:'input',role:'user',client_id:message_id,turn_id:'reply',text:input,timestamp:null},
      {id:'output',role:'assistant',phase:'final',turn_id:'reply',text:'已收到',timestamp:null},
    ],metadata:null,cache_drops:[],statistics:[],available:true,has_more:false,reset:false,generation:'test'});
    wakeChannelSession(sessionId);
    await reconcileChannelSession(sessionId,Date.now());
    expect(receipt()).toEqual({status:'done',error:null,native:'fresh-qq'});
    expect(getDb().prepare('SELECT content FROM platform_ai_outbox WHERE conversation_id=?').all(chat.conversation_id))
      .toEqual([{content:'已收到'}]);
  });

  it.each([
    {action:'brief', result:'confirmed'},
    {action:'compact', result:'confirmed'},
    {action:'new', result:'confirmed'},
    {action:'brief', result:'unknown submission'},
    {action:'brief', result:'revoked subscription'},
  ])('keeps a $action report pending and handles $result when the channel is ready', async ({action,result}) => {
    const channel = boundChannel();
    const {conversation_id:id} = incoming(channel, 'receiver', '请核对交付证据');
    vi.spyOn(manager,'spawnSession').mockImplementation(async sessionId => {
      getDb().prepare("UPDATE sessions SET native_session_id='native-protected',status='running' WHERE id=?").run(sessionId);
    });
    const adapter = getAgent('codex');
    const submit = vi.spyOn(adapter.input,'submit').mockResolvedValue(true);
    vi.spyOn(adapter.telemetry, 'read').mockImplementation(async context => ({
      usage:{total:{},last:{total_tokens:context.nativeId === 'native-protected' ? 800 : 0},window:1000},observed_at:null,
    }));
    let state: 'running'|'idle' = 'running';
    vi.spyOn(adapter.runtime,'read').mockImplementation(async context => ({
      source:'fixture',session_id:context.nativeId,state,observed_at:new Date().toISOString(),last_activity_at:null,reason:'',
    }));
    vi.spyOn(adapter.input,'hasQueuedFollowUp').mockResolvedValue(false);
    vi.spyOn(adapter.lifecycle,'preflight').mockResolvedValue(null);
    vi.spyOn(adapter.lifecycle,'bind').mockImplementation(() => {});
    vi.spyOn(adapter.lifecycle,'release').mockResolvedValue(undefined);
    vi.spyOn(adapter.lifecycle,'interrupt').mockResolvedValue(undefined);
    vi.spyOn(adapter.launch,'prepare').mockResolvedValue({nativeId:'native-brief',sessionHost:'managed'});
    vi.spyOn(adapter.stream,'observe').mockReturnValue(Object.assign(() => {}, {respond:() => {}}));
    vi.spyOn(adapter.history.file!,'locate').mockResolvedValue(null);
    const replace = vi.spyOn(adapter.lifecycle,'prepareFresh').mockResolvedValue('native-brief');
    const read = vi.spyOn(reader,'readConversation').mockResolvedValue({
      messages:[
        {id:'prior-input',role:'user',text:'上次核对渠道',timestamp:null},
        {id:'prior-result',role:'assistant',phase:'final',text:'上次交付证据',timestamp:null},
      ],metadata:null,cache_drops:[],has_more:false,statistics:[],reset:false,generation:'test',available:true,
    });
    getDb().prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(SEND_GUARD_KEY,JSON.stringify({
      enabled:true,rules:[{action,conditions:{operator:'and',conditions:[{type:'context_percent',value:80}]}}],
    }));
    createProject();
    const rule = saveProjectNotification(userId,{project_id:'p-channel',recipient_id:'chat:'+id,
      enabled:true,on_complete:true,on_input:false});
    const key = `project-notice:${rule.id}:s-channel:complete:${rule.since_ms}:fixture`;
    enqueueNotice(id,key,'完整项目结果',{completion:completionNotice('s-channel','完整项目结果',null)});
    for (let turn = 0; turn < 3; turn++) {
      worker.tick(); await worker.drain();
    }
    expect(submit).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
    const history = async () => {
      const data = (await app.inject({url:endpoint+'/conversations/'+id,headers:{cookie}})).json();
      return data.messages.filter((item: {role:string}) => item.role === 'notice');
    };
    expect(await history()).toEqual([expect.objectContaining({role:'notice',content:'完整项目结果',report:expect.objectContaining({status:'pending'})})]);

    const sessionId = managedSession = getConversation(id)!.session_id!;
    state = 'idle';
    if (result === 'revoked subscription')
      getDb().prepare('UPDATE platform_ai_project_notifications SET enabled=0 WHERE id=?').run(rule.id);
    if (result === 'unknown submission') submit.mockRejectedValueOnce(new AgentSubmissionError('缺少原生回执','unknown'));
    expect(wakeChannelSession(sessionId)).toBe(1);
    worker.tick(); await worker.drain();
    if (result === 'revoked subscription') {
      worker.tick(); await worker.drain();
      expect(replace).not.toHaveBeenCalled();
      expect(submit).not.toHaveBeenCalled();
      expect(await history()).toEqual([expect.objectContaining({report:expect.objectContaining({
        status:'failed',error:expect.stringContaining('项目通知已停用'),delivered_content:null,
      })})]);
      return;
    }
    expect(replace).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
    const [context, input, clientId] = submit.mock.calls[0];
    expect(context.nativeId).toBe('native-brief');
    expect(getDb().prepare('SELECT id FROM platform_ai_messages WHERE conversation_id=? AND external_id LIKE ?').all(id,'report:%')).toEqual([{id:clientId}]);
    const brief = parseBriefContext(input);
    expect(brief?.context.turns).toMatchObject([{input:'上次核对渠道',conclusion:'上次交付证据'}]);
    expect(brief?.input).toContain('完整项目结果');
    expect((await listTabConversationMemory(sessionId,{limit:10})).messages.map(item => item.text)).toEqual(['上次核对渠道','上次交付证据']);
    if (result === 'unknown submission') {
      worker.tick(); await worker.drain();
      expect(submit).toHaveBeenCalledOnce();
      expect(await history()).toEqual([expect.objectContaining({report:expect.objectContaining({status:'pending'})})]);
    }

    read.mockResolvedValue({
      messages:[
        {id:'report-input',role:'user',client_id:clientId,turn_id:'report-turn',text:input,timestamp:null},
        {id:'report-output',role:'assistant',phase:'final',turn_id:'report-turn',
          text:result === 'unknown submission' ? '{"action":"send","content":"已验收"}' : '已验收',timestamp:null},
      ],metadata:null,cache_drops:[],has_more:false,statistics:[],reset:false,generation:'test',available:true,
    });
    wakeChannelSession(sessionId);
    await reconcileChannelSession(sessionId, Date.now());
    const delivered = '**研发 | 开发**\n\n已验收';
    const deliver = vi.fn(async () => delivered);
    setBotTransport(channel.id, {status:{state:'connected',message:'',updated_at:''}, deliver});
    try {
      for (let turn = 0; turn < 2; turn++) {
        worker.tick(); await worker.drain();
      }
      expect(deliver).toHaveBeenCalledExactlyOnceWith('receiver',delivered,{},expect.any(String));
      expect(submit).toHaveBeenCalledOnce();
      expect(await history()).toEqual([expect.objectContaining({report:{status:'sent',error:null,content:'已验收',delivered_content:delivered}})]);
      expect((await app.inject({url:endpoint+'/conversations/'+id,headers:{cookie:otherCookie}})).statusCode).toBe(404);
    } finally {
      setBotTransport(channel.id);
    }
  });

  it.each(['codex','claude'])('defers a coordination event behind %s work and isolates unrelated writes', async agent => {
    const {id} = (await app.inject({url:endpoint+'/channel-tabs',method:'POST',headers:{cookie},payload:{name:'superAgent'}})).json();
    vi.spyOn(manager,'spawnSession').mockImplementation(async sessionId => {
      getDb().prepare("UPDATE sessions SET native_session_id='native-report',status='running' WHERE id=?").run(sessionId);
    });
    const session = await ensureChannelSession(getConversation(id)!,userId);
    const db = getDb();
    db.prepare("UPDATE sessions SET agent_id=?,cli_type=? WHERE id=?")
      .run(agent,agent,session.id);
    vi.spyOn(reader,'readConversation').mockResolvedValue({messages:[],metadata:null,cache_drops:[],statistics:[],available:true,has_more:false,reset:false,generation:'test'});
    const adapter = getAgent(agent);
    let state:'running'|'idle' = 'running', queued = false;
    vi.spyOn(adapter.runtime,'read').mockImplementation(async context => ({
      source:'fixture',session_id:context.nativeId,state,observed_at:new Date().toISOString(),last_activity_at:null,reason:'',
    }));
    vi.spyOn(adapter.input,'hasQueuedFollowUp').mockImplementation(async () => queued);
    const submit = vi.spyOn(adapter.input,'submit').mockResolvedValue(true);
    const headers = {authorization:'Bearer '+agentDocsLaunch(manager.getSession(session.id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION};
    const write = (request_id:string) => app.inject({method:'POST',url:'/api/agent-docs/feedback',headers,
      payload:{request_id,happened:'隔离巡检',impact:'验证写权限',evidence:'隔离回执'}});
    const operations = async () => (await app.inject({url:'/api/agent-docs/capabilities',headers})).json().operations;
    createProject();
    const task = trackTask(getConversation(id)!,'s-channel','协调',0,'ref');
    db.prepare("UPDATE platform_ai_tasks SET status='reported_complete' WHERE id=?").run(task.id);
    enqueueNotice(id,'task:'+task.id+':done','项目结果',{completion:completionNotice('s-channel','项目结果',null)});
    const tick = async () => {worker.tick(); await worker.drain();};
    expect((await write('before')).statusCode).toBe(200);
    await tick(); await tick();
    expect((await write('during')).statusCode).toBe(200);
    expect(await operations()).toContain('delete-feedback');
    expect(submit).not.toHaveBeenCalled();
    state='idle'; queued=true;
    wakeChannelSession(session.id); await tick();
    expect(submit).not.toHaveBeenCalled();
    queued=false;
    wakeChannelSession(session.id); await tick();
    expect(submit).toHaveBeenCalledOnce();
    const readOnlyPrompt = agentDocsLaunch(manager.getSession(session.id)!)!.instructions;
    expect(readOnlyPrompt).toContain('`mermaid` 代码块');
    expect(readOnlyPrompt).not.toContain('memory.purge');
    expect(readOnlyPrompt).not.toContain('feedback.record');
    expect(await operations()).not.toContain('record-feedback');
    expect(await operations()).not.toContain('send-message');
    const peer = agentDocsLaunch(manager.getSession('s-channel')!)!;
    expect((await app.inject({method:'POST',url:'/api/agent-docs/feedback',
      headers:{authorization:'Bearer '+peer.environment.AGENT_MANAGER_COLLABORATION_SESSION},
      payload:{request_id:'peer',happened:'隔离',impact:'另一会话仍可写',evidence:'隔离回执'}})).statusCode).toBe(200);
    expect((await write('assessment')).statusCode).toBe(403);
    const [,,client_id] = submit.mock.calls[0];
    vi.mocked(reader.readConversation).mockResolvedValue({messages:[
      {id:'report-input',role:'user',client_id,turn_id:'review',text:'评估',timestamp:null},
      {id:'report-final',role:'assistant',phase:'final',turn_id:'review',text:'NO_REPLY',timestamp:null},
    ],metadata:null,cache_drops:[],statistics:[],available:true,has_more:false,reset:false,generation:'test'});
    await reconcileChannelSession(session.id, Date.now()+5000);
    expect((await write('after')).statusCode).toBe(200);
    expect(await operations()).not.toContain('send-message');
    expect(submit).toHaveBeenCalledOnce();
    db.prepare("UPDATE users SET role='member' WHERE id=?").run(userId);
    db.prepare("INSERT INTO rbac_roles(id,name) VALUES ('readonly','Read only')").run();
    setRoleGrants('readonly',{agent_api:'read'});
    setUserRoles(userId,['readonly']);
    expect((await write('revoked')).statusCode).toBe(403);
  });

  it.each([
    {verdict:'{"action":"hold","content":""}', status:'cancelled', error:'superAgent 已保留在网页'},
    {verdict:'格式无法识别', status:'failed', error:'superAgent 的汇报格式无效'},
  ])('records $status from the native assessment of an already-read result', async ({verdict,status,error}) => {
    mockIdleChannel();
    const response = await app.inject({url:endpoint+'/channel-tabs',method:'POST',headers:{cookie},payload:{name:'superAgent'}});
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
    expect(submit.mock.calls[0][1]).toContain('已读结果仅在仍有信息需提醒时发送');
    const clientId = submit.mock.calls[0][2];
    // A pre-upgrade receipt still requires the old structured output, even across restart.
    getDb().prepare("UPDATE platform_ai_messages SET reply_context=json_remove(reply_context,'$.coordination') WHERE id=?").run(clientId);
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
      report:{status,error,content:'',delivered_content:null}})]);
  });
});

describe('agent notification delivery',()=>{
  function setup(){
    createProject();
    const channel=boundChannel();
    const chats=['one','two'].map(chat=>incoming(channel,chat,'hi').conversation_id);
    const recipients=chats.map(id=>'chat:'+id);
    const save=(body:object,credentials=cookie)=>app.inject({method:'PUT',url:endpoint+'/project-notifications',headers:{cookie:credentials},payload:{project_id:'p-channel',...body}});
    const agent={scope:'agents',session_ids:['s-channel']};
    return {save,channel,chats,recipients,agent};
  }
  it('separates private targets from defaults, rejects foreign sessions atomically and revokes queued notices',async()=>{
    const {save,recipients,agent}=setup();
    const db=getDb();
    const defaults={scope:'project',recipient_ids:recipients};
    expect((await save(defaults)).statusCode).toBe(200);
    expect((await save({...agent,mode:'off'},otherCookie)).statusCode).toBe(403);
    expect((await save({...agent,session_ids:['s-channel','missing'],mode:'off'})).statusCode).toBe(403);
    expect(db.prepare('SELECT * FROM platform_ai_notice_preferences').all()).toHaveLength(0);
    expect((await save({...agent,mode:'custom',recipient_ids:[recipients[0]]})).statusCode).toBe(200);
    const {programProjectNotices}=await import('../src/services/platform-ai/project-notifications.js');
    const send=(run:string)=>programProjectNotices(userId,'p-channel','s-channel',run,'answer');
    expect(send('one')).toBe(1);
    expect((await save({...defaults,recipient_ids:[recipients[1]]})).statusCode).toBe(200);
    expect(send('two')).toBe(1);
    const settings=(await app.inject({url:endpoint+'/project-notifications?scope=owned&agents=true',headers:{cookie}})).json();
    expect(settings.rules).toMatchObject([{recipient_id:recipients[1]}]);
    expect(settings.agents).toMatchObject([{mode:'custom',recipient_ids:[recipients[0]]}]);
    const item=db.prepare('SELECT dedupe_key,conversation_id FROM platform_ai_outbox WHERE schedule_run_id=?').get('one') as any;
    expect((await save({...agent,mode:'off'})).statusCode).toBe(200);
    expect(()=>authorizeProjectNotice(item.dedupe_key,item.conversation_id)).toThrow();
    expect(send('three')).toBe(0);
    expect((await save({...agent,mode:'inherit'})).statusCode).toBe(200);
    expect(send('four')).toBe(1);
    db.prepare("UPDATE users SET role='member' WHERE id=?").run(userId);
    saveFeatureLimits('user_id',userId,{channel_notifications:'read'});
    expect((await save(defaults)).statusCode).toBe(403);
  });
  it.each([
    ['claude','always','send'],['codex','always','send'],['codex','custom','hold'],['claude','smart','send']
  ])('routes a confirmed %s final once with %s and a %s decision',async (agent,policy,decision)=>{
    const {save,channel,recipients}=setup();
    expect((await save({scope:'project',recipient_ids:recipients})).statusCode).toBe(200);
    const {rememberInputSource}=await import('../src/services/conversation-input-links.js');
    const {ScheduledOutcomes}=await import('../src/services/scheduled-outcomes.js');
    const db=getDb();
    db.prepare("UPDATE sessions SET cli_type=?,claude_session_id='native' WHERE id='s-channel'").run(agent);
    const notification=JSON.stringify({site:'never',channel:policy,...(policy==='custom'?{condition:'仅异常'}:{}),content:'result',recipient_ids:[recipients[1]]});
    db.prepare(`INSERT INTO scheduled_tasks(id,user_id,project_id,name,prompt,schedule_kind,schedule_value,timezone,target_type,target_session_id,notification)
      VALUES('task',?,'p-channel','日报','test','daily','10:00','UTC','existing','s-channel',?)`).run(userId,notification);
    db.prepare("INSERT INTO scheduled_task_runs(id,task_id,trigger,scheduled_for,status,session_id,notice_policy) VALUES('run','task','manual','now','queued','s-channel',?)").run(notification);
    rememberInputSource('s-channel','client',{kind:'scheduled',label:'日报'},'run');
    const observer=new ScheduledOutcomes();
    const input={role:'user' as const,client_id:'client',id:'i',turn_id:'t',text:'test',timestamp:null,input_source:{kind:'scheduled' as const,label:'日报'}};
    const final={role:'assistant' as const,id:'f',turn_id:'t',text:'今天完成验收',timestamp:null,phase:'final' as const};
    const notices=()=>db.prepare("SELECT status,content FROM platform_ai_outbox WHERE schedule_run_id='run'").all();
    observer.observe('s-channel','native',[input,{...final,streaming:true}],true);
    expect(notices()).toEqual([]);
    const deliver=vi.fn(async(_chat:string,body:string)=>body);
    setBotTransport(channel.id,{status:{state:'connected',message:'',updated_at:''},deliver});
    try{
      observer.observe('s-channel','native',[final],true);
      new ScheduledOutcomes().observe('s-channel','native',[input,final],true);
      expect(notices()).toMatchObject([{status:'pending',content:expect.stringContaining(final.text)}]);
      if(policy!=='always'){
        db.prepare(`UPDATE platform_ai_outbox SET reply_context=json_set(reply_context,'$.manager_report',json(?)) WHERE schedule_run_id='run'`)
          .run(JSON.stringify({action:decision,content:decision==='hold'?'':'简报'}));
      }
      worker.tick();await worker.drain();
      if(decision==='hold'){
        expect(deliver).not.toHaveBeenCalled();
        expect(notices()).toMatchObject([{status:'cancelled'}]);
        return;
      }
      expect(deliver.mock.calls[0]?.[1]).toContain(final.text);
      expect(deliver.mock.calls.map(call=>call[0])).toEqual(['two']);
      expect(notices()).toMatchObject([{status:'sent'}]);
    }finally{setBotTransport(channel.id)}
  });
});

it.each(['wecom_bot','qq'] as const)('dream turn gate for a projectless superAgent (%s)',async kind=>{
  const db=getDb();
  db.prepare("UPDATE users SET role='member' WHERE id=?").run(userId);
  setUserRoles(userId,['member']);
  const channel=boundChannel(kind);
  const incomingUser=(messageId:string)=>acceptChannelMessage(channel,{chatId:'handoff',externalUserId:'external-owner',messageId,
    content:'查看指定项目梦境，不执行整理',replyContext:{received_at:Date.now()}});
  const chat=incomingUser('request');
  createProject();
  db.prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('other','目标','/test/other',?)").run(otherUserId);
  const grant=(accessLevel:'write'|'read'|null)=>setProjectToolAccess({projectId:'other',userId,accessLevel,
    canSession:false,canTerminal:false,sessionClients:[],grantedBy:otherUserId});
  grant('write');
  mockIdleChannel();
  vi.spyOn(manager,'spawnSession').mockImplementation(async id=>{
    db.prepare("UPDATE sessions SET native_session_id='coordinator',status='running' WHERE id=?").run(id);
  });
  const session=await ensureChannelSession(getConversation(chat.conversation_id)!,userId);
  const live=()=>manager.getSession(session.id)!;
  expect(live().project_id).toBeNull();
  const headers=(id:string)=>({authorization:'Bearer '+agentDocsLaunch(manager.getSession(id)!)!.environment.AGENT_MANAGER_COLLABORATION_SESSION});
  const auth=headers(session.id);
  const call=async(name:string,args:object,actor=auth)=>{
    const res=await app.inject({method:'POST',url:'/api/agent-docs/mcp',headers:{...actor,accept:'application/json, text/event-stream'},
      payload:{jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}}});
    expect(res.statusCode).toBe(200);
    const body=JSON.parse(res.body.match(/^data: (.*)$/m)?.[1]??res.body);
    return body.result;
  };
  const dream=()=>call('memory',{action:'dream',scope:'project',project_id:'other'});
  const ok={structuredContent:{version:0,inventory:{memories:0}}};
  const submit=vi.spyOn(getAgent('codex').input,'submit').mockResolvedValue(true);
  const empty={messages:[],metadata:null,cache_drops:[],statistics:[],available:true,has_more:false,reset:false,generation:'test'};
  const read=vi.spyOn(reader,'readConversation').mockResolvedValue(empty);
  const readDream=dreams.readDream;
  const inspect=vi.spyOn(dreams,'readDream');
  const tick=async()=>{worker.tick();await worker.drain();};
  const settle=async(turn_id:string)=>{
    const [,text,client_id]=submit.mock.calls.filter(c=>c[0].nativeId==='coordinator').at(-1)!;
    read.mockResolvedValue({...empty,messages:[{id:'in'+turn_id,role:'user',client_id,turn_id,text,timestamp:null},
      {id:'out'+turn_id,role:'assistant',phase:'final',turn_id,text:turn_id==='report'?'NO_REPLY':'已收到',timestamp:null}]});
    wakeChannelSession(session.id);
    await reconcileChannelSession(session.id,Date.now());
    await tick();await tick();read.mockResolvedValue(empty);
  };
  setBotTransport(channel.id,{status:{state:'connected',message:'',updated_at:''},deliver:async(_chat,content)=>content});
  try {
    await tick();
    expect(channelRequestId(live())).toBe(chat.message_id);
    expect(agentDocsAllowed(live(),'write')).toBe(true);
    expect(await dream()).toMatchObject(ok);
    expect(inspect).toHaveBeenCalledOnce();
    const sent=await call('agents',{action:'send',request_id:'delegate',target_tab_ids:['s-channel'],intent:'task',text:'核对结果'});
    expect(sent).toMatchObject({structuredContent:{result:{results:[{status:'submitted'}]}}});
    const task=sent.structuredContent.result.results[0].message_id;
    await settle('user');
    const reply=await call('agents',{action:'reply',request_id:'return',intent:'result',reply_to:task,text:'核对完成'},headers('s-channel'));
    expect(reply).toMatchObject({structuredContent:{result:{results:[{status:'stored'}]}}});
    const result=reply.structuredContent.result.results[0].message_id;
    expect(db.prepare('SELECT id FROM platform_ai_outbox WHERE dedupe_key=?').get('channel-handoff:'+result)).toBeTruthy();
    await tick();await tick();
    expect(channelReportPending(live())).toBe(true);
    expect(channelRequestId(live())).toBe(chat.message_id);
    expect(agentDocsAllowed(live(),'collaborate')).toBe(true);
    expect(agentDocsAllowed(live(),'write')).toBe(false);
    const me=await call('agents',{action:'whoami'});
    expect(me.structuredContent.operations).toContain('dream');
    expect(me.structuredContent.operations).not.toContain('write-knowledge');
    expect((await call('projects',{action:'list'})).structuredContent.projects).toContainEqual(expect.objectContaining({id:'other'}));
    const refused=await dream();
    expect(refused).toMatchObject({isError:true,structuredContent:{status_code:403}});
    expect(JSON.stringify(refused)).toContain('agent 授权已变化');
    expect(inspect).toHaveBeenCalledOnce();
    await settle('report');
    expect(channelReportPending(live())).toBe(false);
    const next=incomingUser('again');await tick();
    expect(channelRequestId(live())).toBe(next.message_id);
    expect(await dream()).toMatchObject(ok);
    expect(inspect).toHaveBeenCalledTimes(2);
    // Revoke after the actual read but before the route returns its result.
    inspect.mockImplementationOnce(async (scope,actor)=>{
      const result=await readDream(scope,actor);
      grant('read');
      return result;
    });
    const revoked=await dream();
    expect(revoked).toMatchObject({isError:true,structuredContent:{status_code:403}});
    expect(JSON.stringify(revoked)).not.toContain('inventory');
    const denied=await dream();
    expect(denied).toMatchObject({isError:true,structuredContent:{status_code:403}});
    expect(JSON.stringify(denied)).toContain('缺少知识写权限');
    grant(null);
    expect(await dream()).toMatchObject({isError:true,structuredContent:{status_code:404}});
    expect(inspect).toHaveBeenCalledTimes(3);
  } finally {setBotTransport(channel.id);}
});

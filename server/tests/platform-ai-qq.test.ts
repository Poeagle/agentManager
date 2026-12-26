import { createPrivateKey, sign } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { authHook, createSession, createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { platformAiRoutes } from '../src/routes/platform-ai.js';
import * as channelSession from '../src/services/platform-ai/channel-session.js';
import * as channels from '../src/services/platform-ai/channels.js';
import {subscribeConversation} from '../src/services/platform-ai/live.js';
import {claimMessage, receiveMessage, enqueueChannelReply} from '../src/services/platform-ai/store.js';
import { createTestDatabase } from './helpers/database.js';

let app: FastifyInstance;
let gateway: WebSocketServer;
let cleanup: () => void;
let admin: {id: string; cookie: string};
let member: {cookie: string};
let connections: Array<{socket: WebSocket; frames: Array<{op: number; d: unknown}>}>;
const channelInput = {
  name: 'QQ 实验机器人', kind: 'qq', enabled: true, config: {app_id: 'fixture-app', transport: 'websocket'},
  secrets: {app_secret: 'fixture-app-secret'},
};

beforeEach(async () => {
  ({cleanup} = createTestDatabase());
  const user = createUser({username: 'qq-admin', password: 'password1', role: 'admin'});
  admin = {id: user.id, cookie: `agentmanager_session=${createSession(user.id)}`};
  member = {cookie: `agentmanager_session=${createSession(createUser({username: 'qq-member', password: 'password1'}).id)}`};
  vi.spyOn(channelSession, 'submitChannelIngress').mockImplementation(async (_app, _conversation, message) => {
    getDb().prepare("UPDATE platform_ai_messages SET status='done' WHERE id=?").run(message.id);
  });
  connections = [];
  gateway = new WebSocketServer({host: '127.0.0.1', port: 0});
  await once(gateway, 'listening');
  vi.spyOn(channels, 'qqGateway').mockResolvedValue({
    url: `ws://127.0.0.1:${(gateway.address() as AddressInfo).port}`, token: 'fixture-token',
  });
  gateway.on('connection', socket => {
    const frames: typeof connections[number]['frames'] = [];
    connections.push({socket, frames});
    socket.on('message', data => {
      const frame = JSON.parse(data.toString());
      frames.push(frame);
      if (frame.op === 2) emit(socket, {op: 0, t: 'READY', s: 1, d: {session_id: 'fixture-session'}});
      if (frame.op === 1) emit(socket, {op: 11});
    });
    emit(socket, {op: 10, d: {heartbeat_interval: 120}});
  });
  app = Fastify();
  app.addHook('onRequest', authHook);
  await app.register(platformAiRoutes, {prefix: '/api'});
  await app.ready();
});

afterEach(async () => {
  try {
    await app?.close();
    if (gateway) {
      for (const socket of gateway.clients) socket.terminate();
      await new Promise<void>(resolve => gateway.close(() => resolve()));
    }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    cleanup?.();
  }
});

function emit(socket: WebSocket, data: object) {
  socket.send(JSON.stringify(data));
}
function directMessage(id: string, s: number) {
  return {op: 0, t: 'C2C_MESSAGE_CREATE', s, d: {id, author: {user_openid: 'fixture-openid'}, content: '你好'}};
}
async function createChannel() {
  const res = await app.inject({method: 'POST', url: '/api/platform-ai/channels', headers: {cookie: admin.cookie}, payload: channelInput});
  expect(res.statusCode).toBe(200);
  return res.json().channel as ReturnType<typeof channels.safeChannel>;
}
async function checkConnection(channelId: string, cookie = admin.cookie) {
  return app.inject({method: 'POST', url: `/api/platform-ai/channels/${channelId}/test`, headers: {cookie}, payload: {}});
}
async function listChannel(channelId: string) {
  return (await app.inject({url: `/api/platform-ai/channels?channel_id=${channelId}`, headers: {cookie: admin.cookie}})).json();
}

it('authenticates one QQ socket, discovers and binds the sender, and resumes without duplicating a message', async () => {
  const channel = await createChannel();
  expect(channel.callback_path).toBeNull();
  expect(channel).not.toHaveProperty('secrets');
  expect((await checkConnection(channel.id, member.cookie)).statusCode).toBe(403);
  expect((await checkConnection(channel.id)).json()).toMatchObject({ok: true, message: expect.stringContaining('QQ WebSocket')});
  expect((await checkConnection(channel.id)).json().ok).toBe(true);
  expect(connections).toHaveLength(1);
  expect(connections[0].frames[0]).toEqual({op: 2, d: {token: 'QQBot fixture-token', intents: 33554432, shard: [0, 1]}});
  await expect.poll(() => connections[0].frames).toContainEqual({op: 1, d: 1});
  const first = connections[0].socket;

  emit(first, directMessage('first-unbound', 2));
  await expect.poll(async () => (await listChannel(channel.id)).senders).toMatchObject([{external_user_id: 'fixture-openid'}]);
  const inbound = () => getDb().prepare("SELECT external_id, content FROM platform_ai_messages WHERE role='user' ORDER BY rowid").all();
  expect(inbound()).toEqual([]);
  const binding = await app.inject({
    method: 'POST', url: '/api/platform-ai/bindings', headers: {cookie: admin.cookie},
    payload: {channel_id: channel.id, external_user_id: 'fixture-openid', user_id: admin.id},
  });
  expect(binding.statusCode).toBe(200);
  emit(first, directMessage('direct-1', 3));
  await expect.poll(inbound).toEqual([{external_id: 'direct-1', content: '你好'}]);

  emit(first, {op: 7});
  await expect.poll(() => connections[1]?.frames[0], {timeout: 3000})
    .toEqual({op: 6, d: {token: 'fixture-token', session_id: 'fixture-session', seq: 3}});
  const resumed = connections[1].socket;
  emit(resumed, directMessage('direct-1', 3));
  emit(resumed, {op: 0, t: 'GROUP_AT_MESSAGE_CREATE', s: 4, d: {
    id: 'group-1', author: {member_openid: 'fixture-openid'}, group_openid: 'fixture-group', content: '<@123> 群消息',
  }});
  emit(resumed, {op: 0, t: 'RESUMED', s: 5});
  expect((await checkConnection(channel.id)).json().ok).toBe(true);
  expect(inbound()).toEqual([{external_id: 'direct-1', content: '你好'}, {external_id: 'group-1', content: '群消息'}]);
  const group = getDb().prepare('SELECT reply_context FROM platform_ai_messages WHERE external_id=?').get('group-1') as {reply_context: string};
  expect(JSON.parse(group.reply_context)).toMatchObject({kind: 'group', msg_id: 'group-1'});

  const fetch = vi.fn().mockResolvedValueOnce(Response.json({access_token: 'rest-token'})).mockResolvedValueOnce(Response.json({id: 'qq-reply'}));
  vi.stubGlobal('fetch', fetch);
  const reply = '**已收到**';
  await expect(channels.deliverMessage(channels.getChannel(channel.id)!, 'fixture-group', 'fixture-openid', reply, JSON.parse(group.reply_context), 'delivery-id')).resolves.toBe(reply);
  expect(fetch).toHaveBeenLastCalledWith('https://api.sgroup.qq.com/v2/groups/fixture-group/messages', expect.any(Object));
  expect(JSON.parse(fetch.mock.lastCall![1].body)).toEqual({
    msg_type: 2, markdown: {content: reply}, msg_id: 'group-1', msg_seq: expect.any(Number),
  });
});

it('resolves QQ references only in the bound conversation, including a late original and a confirmed bot reply', async () => {
  const channel = await createChannel();
  expect((await checkConnection(channel.id)).json().ok).toBe(true);
  const binding = await app.inject({method:'POST',url:'/api/platform-ai/bindings',headers:{cookie:admin.cookie},
    payload:{channel_id:channel.id,external_user_id:'fixture-openid',user_id:admin.id,open_conversation:true}});
  expect(binding.statusCode).toBe(200);
  const send=(id:string, seq:number, content:string, ext:string[], fields:object={})=>{
    const event=directMessage(id,seq);
    emit(connections[0].socket,{...event,d:{...event.d,content,message_scene:{ext},...fields}});
  };
  const now=Date.now();
  const events:Record<string,unknown>[]=[];
  const chatId=binding.json().conversation_id;
  const unsubscribe=subscribeConversation(chatId,event=>{
    if (event.type==='message') events.push(event.message);
  });
  send('reply',2,'具体',['ref_msg_idx=REFIDX_src='],{timestamp:new Date(now-1000).toISOString()});
  send('original',3,'原始问题',['msg_idx=REFIDX_src='],{timestamp:new Date(now-3000).toISOString()});
  const inputs=vi.mocked(channelSession.submitChannelIngress);
  await expect.poll(()=>inputs.mock.calls.length).toBe(2);
  const [,conversation,reply]=inputs.mock.calls[1];
  unsubscribe();
  expect(JSON.parse(reply.reply_context).quoted_text).toBe('原始问题');
  expect(events.filter(event=>event.content==='具体').at(-1)).toMatchObject({quoted_text:'原始问题'});
  expect(JSON.stringify(events)).not.toContain('REFIDX_');
  const url='/api/platform-ai/conversations/'+conversation.id;
  const history=async()=> (await app.inject({url,headers:{cookie:admin.cookie}})).json().messages;
  expect(await history()).toMatchObject([{content:'原始问题',quoted_text:null},{content:'具体',quoted_text:'原始问题'}]);
  const fetchMock=vi.fn(async (url:string)=>Response.json(url.includes('getAppAccessToken')
    ? {access_token:'fixture-token'} : {id:'reply-id',ext_info:{ref_idx:'REFIDX_out'}}));
  vi.stubGlobal('fetch',fetchMock);
  enqueueChannelReply(conversation.id,reply.id,'**实际发到 QQ 的回复**',reply.reply_context);
  await expect.poll(()=>getDb().prepare('SELECT status FROM platform_ai_outbox WHERE conversation_id=?').get(conversation.id)).toEqual({status:'sent'});
  const fields={message_type:103,msg_elements:[{msg_idx:'REFIDX_out'}]};
  send('next',4,'展开',['ref_msg_idx=REFIDX_src='],fields);
  send('next',5,'展开',['ref_msg_idx=REFIDX_src='],fields);
  send('other',6,'普通消息',[]);
  await expect.poll(history).toMatchObject([{},{},{content:'展开',quoted_text:'**实际发到 QQ 的回复**'},{content:'普通消息',quoted_text:null}]);
  expect(JSON.stringify(await history())).not.toContain('REFIDX_');
  expect((await app.inject({url,headers:{cookie:member.cookie}})).statusCode).toBe(404);
  emit(connections[0].socket,{op:0,t:'GROUP_AT_MESSAGE_CREATE',s:7,d:{id:'cross',author:{member_openid:'fixture-openid'},
    group_openid:'fixture-group',content:'群内追问',message_scene:{ext:['ref_msg_idx=REFIDX_out']}}});
  await expect.poll(()=>inputs.mock.calls.length).toBe(5);
  const group=inputs.mock.calls.find(([, , m])=>m.external_id==='cross')![1];
  const result=await app.inject({url:'/api/platform-ai/conversations/'+group.id,headers:{cookie:admin.cookie}});
  expect(result.json().messages).toMatchObject([{content:'群内追问',quoted_text:null,quote_unavailable:true}]);
});

it('holds QQ inputs across separate queue wakes and breaks timestamp ties by arrival', () => {
  const {id} = channels.saveChannel({...channelInput,config:{app_id:'ordering'}});
  const now = Date.now();
  const clock = vi.spyOn(Date,'now').mockReturnValue(now);
  const enqueue = (key:string, timestamp?:string) => {
    const event = directMessage(key,2);
    const message = channels.decodeQqMessage({...event,d:{...event.d,timestamp}})!;
    receiveMessage({...message,channelId:id,userId:admin.id});
    return message.sentAt;
  };
  expect(enqueue('text','malformed')).toBe(now);
  expect(claimMessage(now+82,1000)).toBeUndefined();
  clock.mockReturnValue(now+82);
  const earlier = new Date(now-1000).toISOString();
  enqueue('share',earlier);
  enqueue('second-share',earlier);
  expect(enqueue('future',new Date(now+100000).toISOString())).toBe(now+82);
  expect(enqueue('old',new Date(now-600000).toISOString())).toBe(now+82);
  expect(enqueue('missing')).toBe(now+82);
  expect(claimMessage(now+250,1000)).toBeUndefined();
  for (const key of ['share','second-share','text','future','old','missing']) {
    const claimed = claimMessage(now+400,1000);
    expect(claimed?.external_id).toBe(key);
    getDb().prepare("UPDATE platform_ai_messages SET status='done' WHERE id=?").run(claimed!.id);
  }
});

it('delivers a delayed QQ share before its follow-up and retains both channel times exactly once', async () => {
  const channel = await createChannel();
  expect((await checkConnection(channel.id)).json().ok).toBe(true);
  const binding = await app.inject({method:'POST', url:'/api/platform-ai/bindings', headers:{cookie:admin.cookie},
    payload:{channel_id:channel.id,external_user_id:'fixture-openid',user_id:admin.id}});
  expect(binding.statusCode).toBe(200);
  const now = Date.now();
  const send = (id:string, seq:number, content:string, at:number) => {
    const event = directMessage(id, seq);
    emit(connections[0].socket, {...event,d:{...event.d,content,timestamp:new Date(at).toISOString()}});
  };
  const share = '[卡片消息] 图文H5\n摘要: [分享]推荐系统的记忆\njump_url: https://example.org/article';
  send('follow-up',2,'调研一下',now-1000);
  send('share',3,share,now-3000);
  send('share',4,share,now-3000);
  const inputs = vi.mocked(channelSession.submitChannelIngress);
  await expect.poll(() => inputs.mock.calls.map(([, , message]) => message.content), {timeout:3000})
    .toEqual([share,'调研一下']);
  const url = `/api/platform-ai/conversations/${inputs.mock.calls[0][1].id}`;
  const history = await app.inject({url,headers:{cookie:admin.cookie}});
  expect(history.json().messages).toMatchObject([
    {content:share,channel_time_ms:now-3000}, {content:'调研一下',channel_time_ms:now-1000},
  ]);
  expect((await app.inject({url,headers:{cookie:member.cookie}})).statusCode).toBe(404);
});

it.each(['websocket', 'webhook'] as const)('decodes QQ voice through %s and keeps rejections out of the Agent queue', async transport => {
  const channel = channels.saveChannel({...channelInput, config: {...channelInput.config, transport}});
  const fetchMock = vi.fn(async (url: string, _options?: RequestInit) => Response.json(url.includes('getAppAccessToken')
    ? {access_token: 'voice-test-token'} : {id: 'qq-voice-reply'}));
  vi.stubGlobal('fetch', fetchMock);
  if (transport === 'websocket') expect((await checkConnection(channel.id)).json().ok).toBe(true);
  const bind = (external_user_id: string) => app.inject({
    method: 'POST', url: '/api/platform-ai/bindings', headers: {cookie: admin.cookie},
    payload: {channel_id: channel.id, external_user_id, user_id: admin.id},
  });
  const dispatch = async (event: object, expectedHttp = 200, validSignature = true) => {
    if (transport === 'websocket') {
      emit(connections[0].socket, event);
      return;
    }
    const payload = JSON.stringify(event);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const seed = channelInput.secrets.app_secret.repeat(3).slice(0, 32);
    const key = createPrivateKey({key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed)]),
      format: 'der', type: 'pkcs8'});
    const signature = validSignature ? sign(null, Buffer.from(timestamp + payload), key).toString('hex') : '00'.repeat(64);
    const reply = await app.inject({method: 'POST', url: channel.callback_path!, payload, headers: {
      'content-type': 'application/json', 'x-signature-timestamp': timestamp, 'x-signature-ed25519': signature,
    }});
    expect(reply.statusCode).toBe(expectedHttp);
    if (expectedHttp === 200) expect(reply.json()).toEqual({op: 12, d: 0});
  };

  const audio = (text?: unknown) => ({content_type:'voice', asr_refer_text:text, url:'https://audio.invalid/raw',
    voice_wav_url:'https://audio.invalid/wav'});
  const pure = directMessage('voice-only', 3);
  const group = {op:0, t:'GROUP_AT_MESSAGE_CREATE', s:4, d:{
    id:'voice-mixed', group_openid:'fixture-group', author:{member_openid:'fixture-openid'},
    content:'<@123> 正文', attachments:[audio(' 第一段 '), {content_type:'image/png',asr_refer_text:'不应读取'}, audio('第二段')],
  }};
  const missing = {...group, s:5, d:{...group.d, id:'voice-missing', content:'不要执行这段正文', attachments:[audio('有效片段'), audio()]}};
  const oversized = {...pure, s:6, d:{...pure.d, id:'voice-oversized', content:'', attachments:[audio('长'.repeat(24001))]}};
  const unbound = {...missing, s:2, d:{...missing.d, id:'voice-unbound', author:{member_openid:'unbound-openid'}}};
  const voiceOnly = {...pure, d:{...pure.d, content:'', message_scene:{ext:['msg_idx=voice-idx']}, attachments:[audio('  测试项目 DolphinDB，编号二零四七  ')]}};
  if (transport === 'webhook') await dispatch(voiceOnly, 401, false);
  await dispatch(unbound, 403);
  await expect.poll(() => getDb().prepare("SELECT 1 FROM platform_ai_channel_senders WHERE external_user_id='unbound-openid'").get()).toBeTruthy();
  expect(getDb().prepare('SELECT id FROM platform_ai_messages').all()).toEqual([]);
  expect(fetchMock).not.toHaveBeenCalled();
  expect((await bind('fixture-openid')).statusCode).toBe(200);

  await dispatch(voiceOnly);
  await dispatch(voiceOnly);
  await dispatch(group);
  await dispatch(missing);
  await dispatch(missing);
  await dispatch(oversized);
  await dispatch({...group, t:'GROUP_MESSAGE_CREATE', s:7, d:{...group.d, id:'voice-all-group'}});
  const followUp=directMessage('voice-control-text',8);
  await dispatch({...followUp,d:{...followUp.d,message_scene:{ext:['ref_msg_idx=voice-idx']}}});

  const native = vi.mocked(channelSession.submitChannelIngress);
  await expect.poll(() => native.mock.calls.map(([, , message]) => [message.external_id, message.content]))
    .toEqual([['voice-only','测试项目 DolphinDB，编号二零四七'], ['voice-mixed','正文\n第一段\n第二段'], ['voice-control-text','你好']]);
  expect(JSON.parse(native.mock.calls[2][2].reply_context).quoted_text).toBe('测试项目 DolphinDB，编号二零四七');
  const rejected = getDb().prepare("SELECT external_id, status, error, content FROM platform_ai_messages WHERE status='failed' ORDER BY rowid").all();
  expect(rejected).toEqual([
    {external_id:'voice-missing', status:'failed', error:expect.stringContaining('QQ 未提供语音转写'), content:'语音消息'},
    {external_id:'voice-oversized', status:'failed', error:expect.stringContaining('24000'), content:'语音消息'},
  ]);
  const deliveries = () => fetchMock.mock.calls.filter(([url]) => url.includes('/messages'));
  await expect.poll(() => deliveries().length).toBe(2);
  expect(deliveries().map(([url, request]) => [url, JSON.parse(String(request?.body))])).toEqual(expect.arrayContaining([
    ['https://api.sgroup.qq.com/v2/groups/fixture-group/messages', expect.objectContaining({
      msg_id:'voice-missing', markdown:{content:expect.stringContaining('QQ 未提供语音转写')},
    })],
    ['https://api.sgroup.qq.com/v2/users/fixture-openid/messages', expect.objectContaining({msg_id:'voice-oversized'})],
  ]));
  await expect.poll(() => getDb().prepare("SELECT status, attempts FROM platform_ai_outbox ORDER BY rowid").all())
    .toEqual([{status:'sent',attempts:1},{status:'sent',attempts:1}]);
  expect(fetchMock.mock.calls.every(([url]) => !url.includes('audio.invalid'))).toBe(true);
});

it('sends QQ private notifications as Markdown for legacy Webhook channels', async () => {
  const {id} = channels.saveChannel({...channelInput, config: {app_id: 'legacy-direct-app'}});
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({access_token: 'rest-token'})).mockResolvedValueOnce(Response.json({id: 'qq-notice'}));
  vi.stubGlobal('fetch', fetch);

  const notice = '# 任务完成\n\n- **运行成功**';
  await expect(channels.deliverMessage(channels.getChannel(id)!, 'fixture-openid', 'fixture-openid', notice, {}, 'notice-id')).resolves.toBe(notice);
  expect(fetch).toHaveBeenLastCalledWith('https://api.sgroup.qq.com/v2/users/fixture-openid/messages', expect.any(Object));
  expect(JSON.parse(fetch.mock.lastCall![1].body)).toEqual({msg_type: 2, markdown: {content: notice}});
});

it('keeps old webhook channels intact, protects mode changes, and stops sockets when switching back', async () => {
  const legacy = channels.saveChannel({...channelInput, config: {app_id: 'legacy-app'}});
  expect(legacy.callback_path).toContain('/api/platform-ai/callbacks/');
  expect(connections).toHaveLength(0);

  const change = (transport: string, cookie = admin.cookie) => app.inject({
    method: 'PUT', url: `/api/platform-ai/channels/${legacy.id}`, headers: {cookie},
    payload: {...channelInput, config: {transport}, secrets: {}},
  });
  expect((await change('invalid')).statusCode).toBe(400);
  expect((await change('websocket', member.cookie)).statusCode).toBe(403);
  const updated = await change('websocket');
  expect(updated.statusCode).toBe(200);
  expect(updated.json().channel).toMatchObject({callback_path: null, config: {app_id: 'legacy-app', transport: 'websocket'}});
  expect((await checkConnection(legacy.id)).json().ok).toBe(true);
  const callback = await app.inject({method: 'POST', url: legacy.callback_path!, payload: {op: 13}});
  expect(callback.statusCode).toBe(405);
  const reconnect = (cookie: string) => app.inject({method: 'POST', url: `/api/platform-ai/channels/${legacy.id}/reconnect`, headers: {cookie}});
  expect((await reconnect(member.cookie)).statusCode).toBe(403);
  expect((await reconnect(admin.cookie)).statusCode).toBe(200);
  expect((await checkConnection(legacy.id)).json().ok).toBe(true);

  expect((await change('webhook')).json().channel.callback_path).toBe(legacy.callback_path);
  await expect.poll(() => gateway.clients.size).toBe(0);
  expect((await reconnect(admin.cookie)).statusCode).toBe(400);
  const verification = await app.inject({method: 'POST', url: legacy.callback_path!, payload: {op: 13, d: {plain_token: 'sample', event_ts: '123'}}});
  expect(verification.statusCode).toBe(200);
  expect(verification.json()).toMatchObject({plain_token: 'sample', signature: expect.stringMatching(/^[a-f0-9]{128}$/)});
});

it('uses only the official authenticated WSS endpoint returned by QQ', async () => {
  vi.mocked(channels.qqGateway).mockRestore();
  const channel = channels.getChannel(channels.saveChannel({...channelInput, enabled: false}).id)!;
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({access_token: 'fixture-rest-token'}))
    .mockResolvedValueOnce(Response.json({url: 'wss://api.bot.qq.com/websocket/'}))
    .mockResolvedValueOnce(Response.json({url: 'wss://other.example/gateway'}));
  vi.stubGlobal('fetch', fetch);
  const signal = new AbortController().signal;
  await expect(channels.qqGateway(channel, signal)).resolves.toEqual({url: 'wss://api.bot.qq.com/websocket/', token: 'fixture-rest-token'});
  expect(fetch).toHaveBeenNthCalledWith(2, 'https://api.sgroup.qq.com/gateway', expect.objectContaining({
    headers: {Authorization: 'QQBot fixture-rest-token', 'X-Union-Appid': 'fixture-app'},
  }));
  await expect(channels.qqGateway(channel, signal)).rejects.toThrow('官方 WSS 网关地址');
});

it('preserves QQ Unicode and exact byte boundaries even without line breaks', async () => {
  const channel = channels.getChannel(channels.saveChannel({...channelInput,config:{app_id:'unicode'}}).id)!;
  const parts:string[] = [];
  vi.stubGlobal('fetch', async (url:string, options:RequestInit) => {
    if (url.includes('getAppAccessToken')) return Response.json({access_token:'test-token'});
    parts.push(JSON.parse(options.body as string).markdown.content);
    return Response.json({id:'ok',ext_info:{ref_idx:'part-'+parts.length}});
  });
  for (const body of ['a'.repeat(1850), '中文😀'.repeat(2000)]) {
    parts.length = 0;
    const recorded=vi.fn();
    await expect(channels.deliverMessage(channel,'group','user',body,{kind:'group'},'test',undefined,undefined,recorded)).resolves.toBe(body);
    expect(recorded.mock.calls).toEqual(parts.map((part,i)=>['part-'+(i+1),part]));
    expect(parts.every(part => Buffer.byteLength(part) <= 1850)).toBe(true);
    if (body.length === 1850) expect(parts).toEqual([body]);
    else expect(parts.map(part => part.replace(/^（\d+\/\d+）\n/, '')).join('')).toBe(body);
  }
});

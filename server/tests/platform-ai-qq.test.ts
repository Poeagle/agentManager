import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import { authHook, createSession, createUser } from '../src/auth.js';
import { getDb } from '../src/db/index.js';
import { platformAiRoutes } from '../src/routes/platform-ai.js';
import * as channels from '../src/services/platform-ai/channels.js';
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

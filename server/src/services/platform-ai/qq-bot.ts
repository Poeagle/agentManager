import { createHash } from 'node:crypto';
import { WebSocket } from 'ws';
import { ZodError } from 'zod';
import { getDb } from '../../db/index.js';
import { setGatewayConnection, subscribeChannelChanges, type ChannelConnection } from './channel-runtime.js';
import { ChannelError, clearQqAccessToken, decodeQqMessage, getChannel, isQqWebSocket, qqGateway, type Channel } from './channels.js';
import { acceptChannelMessage } from './ingress.js';

const messageIntents = 1 << 25;
type ConnectionTest = {ok: boolean; message: string};
type QqGatewayPayload = {op: number; t?: string; s?: number; d?: {session_id?: string; heartbeat_interval?: number} | boolean | null};
type ConnectGateway = (channel: Channel, signal: AbortSignal) => Promise<{url: string; token: string}>;

class QqConnection {
  status: ChannelConnection = {state: 'connecting', message: '正在连接 QQ 网关', updated_at: new Date().toISOString()};
  private socket?: WebSocket;
  private readonly abort = new AbortController();
  private retryTimer?: ReturnType<typeof setTimeout>;
  private readyTimeout?: ReturnType<typeof setTimeout>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private heartbeatPending = false;
  private retryCount = 0;
  private sessionId?: string;
  private sequence: number | null = null;
  private probe?: {result: Promise<ConnectionTest>; settle: () => void};

  constructor(readonly channel: Channel, readonly fingerprint: string, private readonly gateway: ConnectGateway) {}

  private setStatus(state: ChannelConnection['state'], message: string): void {
    this.status = {state, message, updated_at: new Date().toISOString()};
    if (state === 'connected' || state === 'error' || state === 'disconnected') this.probe?.settle();
  }

  async connect(): Promise<void> {
    try {
      const {url, token} = await this.gateway(this.channel, this.abort.signal);
      if (this.abort.signal.aborted) return;
      const socket = new WebSocket(url, {handshakeTimeout: 10_000, maxPayload: 128 * 1024, perMessageDeflate: false});
      this.socket = socket;
      // ws emits 'error' before 'close' during handshake or I/O failure.
      socket.on('error', () => {});
      socket.once('close', code => {
        if (this.socket !== socket) return;
        if (code === 4004) clearQqAccessToken(this.channel.id);
        if (code === 4004 || code === 4007 || code === 4009) this.resetSession();
        if (code === 4013 || code === 4014) {
          this.closeSocket();
          this.setStatus('error', 'QQ 网关拒绝消息事件权限，请在 QQ 后台检查机器人权限后重新连接');
          return;
        }
        this.retry('QQ 网关连接断开，正在自动重连');
      });
      this.readyTimeout = setTimeout(() => this.retry('QQ 网关认证超时，正在自动重连'), 12_000);
      socket.on('message', (raw, binary) => {
        if (this.socket !== socket || binary) return;
        try {
          const frame: QqGatewayPayload | null = JSON.parse(raw.toString());
          if (frame && typeof frame.op === 'number') this.receive(frame, token);
        } catch (error) {
          if (error instanceof SyntaxError || error instanceof ZodError) return;
          this.retry('QQ 消息暂未处理，正在重连恢复');
        }
      });
    } catch (error) {
      if (!this.abort.signal.aborted) {
        this.retry(error instanceof ChannelError ? error.message : '无法连接 QQ 网关', 'error');
      }
    }
  }

  private receive(frame: QqGatewayPayload, token: string): void {
    if (frame.op === 10 && !this.heartbeatTimer) {
      const interval = typeof frame.d === 'object' ? frame.d?.heartbeat_interval : undefined;
      if (typeof interval !== 'number' || !Number.isSafeInteger(interval) || interval < 100 || interval > 300_000) {
        this.retry('QQ 网关返回无效心跳间隔');
        return;
      }
      this.setStatus('authenticating', '正在认证 QQ WebSocket');
      if (this.sessionId && this.sequence !== null) {
        this.send(6, {token, session_id: this.sessionId, seq: this.sequence});
      } else {
        this.send(2, {token: `QQBot ${token}`, intents: messageIntents, shard: [0, 1]});
      }
      this.heartbeatTimer = setInterval(() => {
        if (this.heartbeatPending) {
          this.retry('QQ 网关心跳超时，正在自动重连');
          return;
        }
        this.heartbeatPending = true;
        this.send(1, this.sequence);
      }, interval);
    } else if (frame.op === 11) {
      this.heartbeatPending = false;
    } else if (frame.op === 7 || frame.op === 9) {
      if (frame.op === 9 && frame.d !== true) this.resetSession();
      this.retry('QQ 网关要求重新连接');
    } else if (frame.op === 0 && this.heartbeatTimer) {
      if (frame.t === 'READY' && typeof frame.d === 'object' && typeof frame.d?.session_id === 'string') {
        this.sessionId = frame.d.session_id;
        this.sequence = null;
        this.connected();
      } else if (frame.t === 'RESUMED' && this.sessionId) {
        this.connected();
      } else if (this.sessionId) {
        // QQ can replay events between sending Resume and receiving RESUMED.
        try {
          const message = decodeQqMessage(frame);
          if (message) acceptChannelMessage(this.channel, message);
        } catch (error) {
          // Unbound senders were already recorded by the shared ingress.
          if (!(error instanceof ZodError) && !(error instanceof ChannelError && error.permanent)) throw error;
        }
      }
      if (this.sessionId && typeof frame.s === 'number' && Number.isSafeInteger(frame.s) && frame.s >= 0) {
        this.sequence = Math.max(this.sequence ?? 0, frame.s);
      }
    }
  }

  private connected(): void {
    clearTimeout(this.readyTimeout);
    this.retryCount = 0;
    this.setStatus('connected', '已连接 QQ WebSocket 并通过认证');
  }

  private send(op: number, d: unknown): void {
    const socket = this.socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify({op, d}), error => {
      if (error && this.socket === socket) this.retry('QQ 网关发送失败，正在自动重连');
    });
  }

  private resetSession(): void {
    this.sessionId = undefined;
    this.sequence = null;
  }

  private closeSocket(): void {
    clearTimeout(this.readyTimeout);
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    this.heartbeatPending = false;
    const socket = this.socket;
    this.socket = undefined;
    socket?.terminate();
  }

  private retry(message: string, state: ChannelConnection['state'] = 'reconnecting'): void {
    this.closeSocket();
    if (this.abort.signal.aborted) return;
    this.setStatus(state, message);
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(this.retryCount++, 6));
    this.retryTimer = setTimeout(() => void this.connect(), delay);
  }

  test(): Promise<ConnectionTest> {
    const result = () => ({ok: this.status.state === 'connected', message: this.status.message});
    if (['connected', 'error', 'disconnected'].includes(this.status.state)) return Promise.resolve(result());
    if (this.probe) return this.probe.result;
    let resolve!: (value: ConnectionTest) => void;
    const pending = new Promise<ConnectionTest>(done => { resolve = done; });
    const settle = () => {
      clearTimeout(timeout);
      this.probe = undefined;
      resolve(result());
    };
    const timeout = setTimeout(settle, 8000);
    this.probe = {result: pending, settle};
    return pending;
  }

  stop(): void {
    this.abort.abort();
    clearTimeout(this.retryTimer);
    this.closeSocket();
    this.setStatus('disconnected', 'QQ WebSocket 已断开');
  }
}

export class QqBotManager {
  private readonly connections = new Map<string, QqConnection>();
  private unsubscribe?: () => void;

  constructor(private readonly gateway: ConnectGateway = qqGateway) {}

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = subscribeChannelChanges(() => this.reconcile());
    this.reconcile();
  }

  private reconcile(): void {
    const rows = getDb().prepare(`SELECT id FROM platform_ai_channels WHERE kind='qq' AND enabled=1
      AND json_extract(config,'$.transport')='websocket'`).all() as {id: string}[];
    const active = new Set(rows.map(row => row.id));
    for (const id of this.connections.keys()) if (!active.has(id)) this.close(id);
    for (const {id} of rows) {
      const channel = getChannel(id);
      if (!channel || !isQqWebSocket(channel)) continue;
      const fingerprint = createHash('sha256').update(JSON.stringify([channel.config.app_id, channel.secrets.app_secret])).digest('hex');
      if (this.connections.get(id)?.fingerprint === fingerprint) continue;
      this.close(id);
      const connection = new QqConnection(channel, fingerprint, this.gateway);
      this.connections.set(id, connection);
      setGatewayConnection(id, connection);
      void connection.connect();
    }
  }

  test(id: string): Promise<ConnectionTest> {
    return this.connections.get(id)?.test() ?? Promise.resolve({ok: false, message: 'QQ WebSocket 尚未启动'});
  }

  reconnect(id: string): void {
    if (!this.unsubscribe) return;
    this.close(id);
    clearQqAccessToken(id);
    this.reconcile();
  }

  private close(id: string): void {
    this.connections.get(id)?.stop();
    setGatewayConnection(id);
    this.connections.delete(id);
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const id of this.connections.keys()) this.close(id);
  }
}

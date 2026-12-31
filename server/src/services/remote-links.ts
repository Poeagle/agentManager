import { addressHelp, inviteIssue, wireAddress } from '../shared/remote-pairing.js';
import type Database from 'better-sqlite3';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import { z } from 'zod';
import { openAgentSecret, sealAgentSecret } from './agents/management-store.js';

const key = () => randomBytes(32).toString('base64url');
const opaque = z.string().regex(/^[\w-]{43}$/);
const id = z.string().uuid();
const lifetime = 24 * 3600_000;
const maxBytes = 96 * 1024;
const text = z.string().trim().min(1).max(12000);
const packet = z.strictObject({
  message_id: id,
  intent: z.enum(['task', 'progress', 'result', 'blocker', 'note']),
  reply_to: id.optional(),
  text,
  created: z.number().int().positive(),
});
export const remoteSend = packet.omit({ message_id: true, created: true }).extend({
  link_id: id,
  request_id: z.string().regex(/^[\w-]{1,100}$/),
});
type Packet = z.infer<typeof packet>;
type Link = {
  id: string;
  owner: string;
  tab: string;
  label: string;
  url: string;
  secret: string;
  expires: number;
};
type Status = 'submitted' | 'rejected' | 'unknown' | 'inbox';
type Row = {
  link: string;
  outgoing: number;
  mid: string;
  state: string;
  body: string;
  created: number;
  request: string;
};
type Connection = {
  socket: WebSocket;
  remoteTab: string;
  remoteName: string;
  remoteEngine: string;
  sentAt?: number;
  send: (value: unknown) => void;
  pending?: string;
  alive: boolean;
};
type Options = {
  describe: (owner: string, tab: string) => { name: string; engine: string };
  allowed: (owner: string, tab: string) => boolean;
  deliver: (owner: string, tab: string, content: string, client: string) => Promise<Status>;
};
const reply = z.strictObject({ ack: id, state: z.enum(['submitted', 'rejected', 'unknown', 'inbox']) });
const schema = `
CREATE TABLE IF NOT EXISTS remote_links(
 id TEXT PRIMARY KEY,owner TEXT NOT NULL,tab TEXT NOT NULL,label TEXT NOT NULL,
 url TEXT NOT NULL,secret TEXT NOT NULL,expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS remote_messages(
 link TEXT NOT NULL REFERENCES remote_links(id) ON DELETE CASCADE,
 outgoing INTEGER NOT NULL,mid TEXT NOT NULL,request TEXT NOT NULL,
 body TEXT NOT NULL,created INTEGER NOT NULL,state TEXT NOT NULL,
 result_for TEXT, PRIMARY KEY(link,mid), UNIQUE(link,outgoing,request), UNIQUE(link,outgoing,result_for)
);
CREATE INDEX IF NOT EXISTS remote_queue ON remote_messages(link,outgoing,state,created);
`;

// Even on a private VPN the pairing code is never transmitted. A fresh server
// challenge, direction and monotone frame number bind each encrypted record.
function stream(socket: WebSocket, secret: string, challenge: string, client: boolean) {
  const bytes = Buffer.from(secret, 'base64url');
  let sent = 0,
    received = 0;
  const context = (fromClient: boolean, n: number) =>
    Buffer.from(JSON.stringify(['octo-1', challenge, fromClient, n]));
  return {
    send(value: unknown) {
      if (socket.readyState !== WebSocket.OPEN) return;
      if (socket.bufferedAmount > maxBytes * 2) return socket.terminate();
      const iv = randomBytes(12),
        cipher = createCipheriv('aes-256-gcm', bytes, iv);
      cipher.setAAD(context(client, sent++));
      const body = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
      socket.send(Buffer.concat([iv, cipher.getAuthTag(), body]));
    },
    read(data: Buffer) {
      if (data.length > maxBytes) throw Error();
      const decipher = createDecipheriv('aes-256-gcm', bytes, data.subarray(0, 12));
      decipher.setAAD(context(!client, received++));
      decipher.setAuthTag(data.subarray(12, 28));
      return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString());
    },
  };
}

export class PairingError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

export class RemoteLinks {
  private online = new Map<string, Connection>();
  private sockets = new Map<string, WebSocket>();
  private retries = new Map<string, NodeJS.Timeout>();
  private failures = new Map<string, number>();
  private heartbeat?: NodeJS.Timeout;
  private closed = false;
  constructor(
    private db: Database.Database,
    private options: Options,
  ) {
    db.exec(schema);
    db.prepare("UPDATE remote_messages SET state='unknown' WHERE state='delivering'").run();
    this.sweep();
  }
  private rows() {
    return this.db.prepare('SELECT * FROM remote_links').all() as Link[];
  }
  private link(link: string) {
    return this.db.prepare('SELECT * FROM remote_links WHERE id=?').get(link) as Link | undefined;
  }
  private allowed(l: Link) {
    return (
      !this.closed && !!l.secret && (!l.expires || l.expires > Date.now()) && this.options.allowed(l.owner, l.tab)
    );
  }
  private sweep() {
    const now = Date.now();
    this.db.prepare('DELETE FROM remote_messages WHERE created<?').run(now - 7 * lifetime);
    this.db
      .prepare("UPDATE remote_messages SET state='unknown' WHERE outgoing=1 AND state='queued' AND created<?")
      .run(now - lifetime);
    for (const l of this.rows()) {
      if (l.expires && l.expires <= now) this.revoke(l.owner, l.id);
    }
  }
  start() {
    if (this.closed || this.heartbeat) return;
    for (const l of this.rows())
      if (l.url && l.secret && !this.sockets.has(l.id) && !this.retries.has(l.id)) this.connect(l);
    if (!this.rows().length) return;
    this.heartbeat = setInterval(() => {
      this.sweep();
      for (const [key, conn] of this.online) {
        const l = this.link(key);
        if (!l || !this.allowed(l) || !conn.alive || (conn.sentAt && Date.now() - conn.sentAt > 120000)) {
          conn.socket.terminate();
          continue;
        }
        conn.alive = false;
        conn.socket.ping();
      }
    }, 20000).unref();
  }
  close() {
    this.closed = true;
    clearInterval(this.heartbeat);
    for (const timer of this.retries.values()) clearTimeout(timer);
    for (const socket of this.sockets.values()) socket.terminate();
    this.online.clear();
    this.sockets.clear();
    this.retries.clear();
  }
  list(owner: string, tab?: string) {
    return this.rows()
      .filter((l) => l.owner === owner && (!tab || (l.tab === tab && this.allowed(l))))
      .map((l) => ({
        link_id: l.id,
        tab_id: l.tab,
        remote_tab_id: this.online.get(l.id)?.remoteTab,
        remote_name: this.online.get(l.id)?.remoteName,
        remote_engine: this.online.get(l.id)?.remoteEngine,
        label: l.label,
        direction: l.url ? 'outbound' : 'inbound',
        expires: l.expires || null,
        status: !this.allowed(l)
          ? 'disabled'
          : this.online.has(l.id)
            ? 'online'
            : l.expires
              ? 'pairing'
              : 'offline',
      }));
  }
  create(owner: string, tab: string, label: string, join?: { code: string; address: string }) {
    this.sweep();
    if (!this.options.allowed(owner, tab))
      throw new PairingError('agent_unavailable', '本机 agent 已不可用，请刷新后重新选择。', 403);
    if (this.rows().length >= 64)
      throw new PairingError('link_limit', '本机已达到 64 条连接上限，请撤销不用的配对。', 409);
    let url = '';
    if (join) {
      const issue = inviteIssue(join.code);
      if (issue) throw new PairingError('invalid_invite', issue);
      try {
        url = wireAddress(join.address);
      } catch {
        throw new PairingError('invalid_address', addressHelp);
      }
    }
    const [link, token] = join ? z.tuple([id, opaque]).parse(join.code.split('.')) : [randomUUID(), key()];
    if (this.link(link))
      throw new PairingError('duplicate_link', '此配对已存在。请刷新状态，并确认在另一台设备上加入。', 409);
    const secret = sealAgentSecret(JSON.stringify({ invite: token, permanent: join ? key() : undefined }), link);
    this.db
      .prepare('INSERT INTO remote_links VALUES (?,?,?,?,?,?,?)')
      .run(link, owner, tab, label, url, secret, Date.now() + 600000);
    if (join) this.connect(this.link(link)!);
    this.start();
    return { link_id: link, ...(!join && { code: link + '.' + token }) };
  }
  revoke(owner: string, link: string) {
    if (this.link(link)?.owner !== owner) return false;
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM remote_messages WHERE link=?').run(link);
      this.db.prepare('DELETE FROM remote_links WHERE owner=? AND id=?').run(owner, link);
    })();
    const live = this.online.get(link);
    this.online.delete(link);
    const socket = this.sockets.get(link);
    this.sockets.delete(link);
    if (live) {
      live.send({ revoked: true });
      live.socket.close();
    } else socket?.terminate();
    if (!this.rows().length) {
      clearInterval(this.heartbeat);
      this.heartbeat = undefined;
    }
    clearTimeout(this.retries.get(link));
    this.retries.delete(link);
    this.failures.delete(link);
    return true;
  }
  private later(l: Link) {
    if (this.closed || !this.link(l.id)?.secret || this.retries.has(l.id)) return;
    const n = (this.failures.get(l.id) ?? 0) + 1;
    this.failures.set(l.id, n);
    this.retries.set(
      l.id,
      setTimeout(
        () => {
          this.retries.delete(l.id);
          const current = this.link(l.id);
          if (current) this.connect(current);
        },
        Math.min(60000, 1000 * 2 ** Math.min(n - 1, 6)),
      ).unref(),
    );
  }
  private connect(l: Link) {
    if (!this.allowed(l)) {
      this.later(l);
      return;
    }
    try {
      const socket = new WebSocket(l.url, {
        headers: { 'x-octo-link': l.id },
        maxPayload: maxBytes,
        perMessageDeflate: false,
        handshakeTimeout: 8000,
        followRedirects: false,
      });
      this.attach(l, socket);
    } catch {
      this.later(l);
    }
  }
  accept(link: string, socket: WebSocket) {
    const l = this.link(link);
    if (!l || l.url || !this.allowed(l) || this.sockets.has(link)) return socket.terminate();
    this.attach(l, socket);
  }
  private attach(l: Link, socket: WebSocket) {
    const client = !!l.url;
    this.sockets.set(l.id, socket);
    const timeout = setTimeout(() => socket.terminate(), 10000).unref();
    socket.on('error', () => socket.terminate());
    socket.once('close', () => {
      clearTimeout(timeout);
      if (this.sockets.get(l.id) !== socket) return;
      this.online.delete(l.id);
      this.sockets.delete(l.id);
      if (client) this.later(l);
    });
    let wire: ReturnType<typeof stream> | undefined;
    let ready = false,
      processing = false;
    const nonce = key();
    let greeting = '';
    const credentials = () =>
      JSON.parse(openAgentSecret(l.secret, l.id)) as { invite?: string; permanent?: string };
    if (!client) {
      try {
        const challenge = key();
        const { invite, permanent } = credentials();
        greeting = challenge;
        wire = stream(socket, (permanent || invite)!, challenge, false);
        socket.send(JSON.stringify({ challenge, paired: !!permanent }));
      } catch {
        socket.terminate();
        return;
      }
    }
    socket.on('pong', () => {
      const live = this.online.get(l.id);
      if (live) live.alive = true;
    });
    socket.on('message', async (data: Buffer) => {
      try {
        if (
          data.length > maxBytes ||
          this.sockets.get(l.id) !== socket ||
          !this.link(l.id)?.secret ||
          !this.allowed(l)
        )
          throw Error();
        if (!wire) {
          const { challenge, paired } = z
            .strictObject({ challenge: opaque, paired: z.boolean() })
            .parse(JSON.parse(data.toString()));
          const { invite, permanent } = credentials();
          if (!paired && !invite) throw Error();
          wire = stream(socket, paired ? permanent! : invite!, challenge, true);
          greeting = challenge;
          wire.send({ confirm: permanent, nonce, tab: l.tab, ...this.options.describe(l.owner, l.tab) });
          return;
        }
        const frame = wire.read(data);
        if (!ready) {
          const remoteTab = z
            .string()
            .regex(/^[\w-]{1,100}$/)
            .parse(frame?.tab);
          const remoteName = z.string().trim().min(1).max(120).parse(frame.name);
          const remoteEngine = z
            .string()
            .regex(/^[\w-]{1,64}$/)
            .parse(frame.engine);
          const saved = credentials();
          const permanent = client ? saved.permanent! : opaque.parse(frame?.confirm);
          const proof = client ? nonce : opaque.parse(frame?.nonce);
          if (client ? frame?.ready !== nonce : saved.permanent && saved.permanent !== permanent) throw Error();
          if (l.expires) {
            this.db
              .prepare('UPDATE remote_links SET expires=0,secret=? WHERE id=?')
              .run(sealAgentSecret(JSON.stringify({ permanent }), l.id), l.id);
            l.expires = 0;
          }
          if (!client) wire.send({ ready: proof, tab: l.tab, ...this.options.describe(l.owner, l.tab) });
          wire = stream(socket, permanent, greeting + proof, client);
          ready = true;
          clearTimeout(timeout);
          this.failures.delete(l.id);
          this.online.set(l.id, { socket, remoteTab, remoteName, remoteEngine, send: wire.send, alive: true });
          this.flush(l.id);
          return;
        }
        // A remote revocation may disable the local link, never erase its owner's records.
        if (frame.revoked === true) {
          this.db.prepare("UPDATE remote_links SET secret='' WHERE id=?").run(l.id);
          this.online.delete(l.id);
          socket.close();
          return;
        }
        if (frame.ack) {
          const { ack, state } = reply.parse(frame);
          const live = this.online.get(l.id);
          if (live?.pending !== ack) throw Error();
          this.db
            .prepare("UPDATE remote_messages SET state=? WHERE link=? AND mid=? AND outgoing=1 AND state='queued'")
            .run(state, l.id, ack);
          live.pending = undefined;
          live.sentAt = undefined;
          this.flush(l.id);
          return;
        }
        if (processing) throw Error();
        processing = true;
        const incoming = packet.parse(frame);
        const state = await this.receive(l, incoming);
        processing = false;
        wire.send({ ack: incoming.message_id, state });
      } catch {
        socket.terminate();
      }
    });
  }

  private get(link: string, mid: string) {
    return this.db.prepare('SELECT * FROM remote_messages WHERE link=? AND mid=?').get(link, mid) as
      Row | undefined;
  }
  private unpack(row: Row): Packet {
    return JSON.parse(openAgentSecret(row.body, row.link + row.mid));
  }
  private record(l: Link, msg: Packet, outgoing: number, state: string, request: string) {
    const count = this.db
      .prepare('SELECT count(*) FROM remote_messages WHERE link=? AND outgoing=?')
      .pluck()
      .get(l.id, outgoing) as number;
    if (count >= 500) return false;
    const inserted = this.db
      .prepare(
        'INSERT INTO remote_messages VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(link,outgoing,result_for) DO NOTHING',
      )
      .run(
        l.id,
        outgoing,
        msg.message_id,
        request,
        sealAgentSecret(JSON.stringify(msg), l.id + msg.message_id),
        msg.created,
        state,
        msg.intent === 'result' ? msg.reply_to : null,
      );
    return inserted.changes === 1;
  }
  private validReply(l: Link, msg: Packet, outgoing: number) {
    if (!msg.reply_to) return msg.intent === 'task' || msg.intent === 'note';
    const original = this.get(l.id, msg.reply_to);
    return (
      msg.intent !== 'task' &&
      original &&
      original.outgoing !== outgoing &&
      this.unpack(original).intent === 'task'
    );
  }
  messages(owner: string, tab: string, link: string, mid?: string) {
    const l = this.link(link);
    if (!l || l.owner !== owner || l.tab !== tab || !this.allowed(l)) return;
    const rows = this.db
      .prepare('SELECT * FROM remote_messages WHERE link=? AND (? IS NULL OR mid=?) ORDER BY rowid DESC LIMIT 20')
      .all(link, mid ?? null, mid ?? null) as Row[];
    return rows.map((row) => {
      const msg = this.unpack(row);
      return {
        ...msg,
        text: mid ? msg.text : msg.text.slice(0, 240),
        direction: row.outgoing ? 'out' : 'in',
        status: row.state === 'delivering' ? 'unknown' : row.state,
      };
    });
  }
  send(owner: string, tab: string, input: z.infer<typeof remoteSend>) {
    const { link_id, request_id, ...payload } = input;
    const l = this.link(link_id);
    if (!l || l.owner !== owner || l.tab !== tab || !this.allowed(l) || l.expires) return;
    const old = this.db
      .prepare('SELECT * FROM remote_messages WHERE link=? AND outgoing=1 AND request=?')
      .get(l.id, request_id) as Row | undefined;
    if (old) {
      const prev = this.unpack(old);
      if (prev.intent !== payload.intent || prev.text !== payload.text || prev.reply_to !== payload.reply_to)
        return;
      return { message_id: old.mid, status: old.state };
    }
    const msg = { ...payload, message_id: randomUUID(), created: Date.now() };
    if (!this.validReply(l, msg, 1) || !this.record(l, msg, 1, 'queued', request_id)) return;
    this.flush(l.id);
    return { message_id: msg.message_id, status: 'queued' };
  }
  private flush(link: string) {
    const live = this.online.get(link);
    const l = this.link(link);
    if (!live || live.pending || !l || !this.allowed(l)) return;
    this.db
      .prepare(
        "UPDATE remote_messages SET state='unknown' WHERE link=? AND outgoing=1 AND state='queued' AND created<?",
      )
      .run(link, Date.now() - lifetime);
    const row = this.db
      .prepare(
        "SELECT * FROM remote_messages WHERE link=? AND outgoing=1 AND state='queued' ORDER BY rowid LIMIT 1",
      )
      .get(link) as Row | undefined;
    if (!row) return;
    live.pending = row.mid;
    live.sentAt = Date.now();
    live.send(this.unpack(row));
  }
  private async receive(l: Link, msg: Packet): Promise<Status> {
    const old = this.get(l.id, msg.message_id);
    if (old) return old.outgoing ? 'rejected' : old.state === 'delivering' ? 'unknown' : (old.state as Status);
    if (msg.created < Date.now() - lifetime || msg.created > Date.now() + 300000 || !this.validReply(l, msg, 0))
      return 'rejected';
    // Commit before waking the runtime. A process crash is not proof it did not run.
    if (!this.record(l, msg, 0, 'delivering', msg.message_id)) return 'rejected';
    let state: Status = 'inbox';
    if (msg.intent !== 'progress') {
      const instruction =
        msg.intent === 'task'
          ? '请核对本机权限和任务范围，完成后用 agents.remote_send 回传脱敏结果，intent=result，reply_to=' +
            msg.message_id +
            '，使用新的 request_id。'
          : '仅作为远端回执或信息处理，不要自动回信。';
      const content =
        '[OctoAlly 远程实例 · ' +
        msg.intent +
        ' · link_id=' +
        l.id +
        ' · ' +
        l.label +
        (msg.reply_to ? ' · reply_to=' + msg.reply_to : '') +
        ']\n' +
        instruction +
        '\n' +
        msg.text;
      try {
        state = await this.options.deliver(l.owner, l.tab, content, 'remote-' + msg.message_id);
      } catch {
        state = 'unknown';
      }
    }
    if (!this.closed && this.link(l.id))
      this.db
        .prepare('UPDATE remote_messages SET state=? WHERE link=? AND mid=?')
        .run(state, l.id, msg.message_id);
    return state;
  }
}

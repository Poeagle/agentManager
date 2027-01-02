import { spawn } from 'node:child_process';
import { Duplex } from 'node:stream';
import type { PrivateChannel } from '../stdio/rpc.js';

// A process is a failure domain. Keep the number of simultaneous turns below
// the native open-session limit and allocate another worker on overflow.
const capacity = 8;
const hosts = new Set<Host>();

type Launch = {
  scope: string;
  python: string;
  entry: string;
  project: string;
  env: Record<string, string>;
};
type Client = { rpc: Duplex; control?: Duplex; timer?: NodeJS.Timeout };

class Host {
  readonly clients = new Map<number, Client>();
  private serial = 0;
  private readonly pipe: Duplex;
  private readonly child;
  private closing = false;
  private killTimer?: NodeJS.Timeout;

  readonly scope: string;
  constructor(launch: Launch) {
    this.scope = launch.scope;
    const child = (this.child = spawn(launch.python, ['-I', '-B', launch.entry, 'shared'], {
      cwd: launch.project,
      env: launch.env,
      stdio: ['ignore', 'ignore', 'ignore', 'pipe'],
      detached: true,
    }));
    child.on('error', () => this.shutdown());
    const pipe = (this.pipe = child.stdio[3] as Duplex);
    if (!pipe) throw Error('无法创建 Freehand 私有通道');
    let input = '';
    pipe.setEncoding('utf8').on('data', (chunk: string) => {
      input += chunk;
      let end;
      while ((end = input.indexOf('\n')) >= 0) {
        const line = input.slice(0, end);
        input = input.slice(end + 1);
        const sep = line.indexOf(':');
        const id = Number(line.slice(0, sep));
        const client = this.clients.get(id);
        // Late output cannot reach a replacement, even with identical ACP ids.
        if (!client) continue;
        const kind = line[sep + 1];
        if (kind === 'X') this.release(id, client);
        else if (kind === 'A') client.rpc.push(line.slice(sep + 2) + '\n');
        else if (kind === 'D') client.control?.push(line.slice(sep + 2) + '\n');
        else this.shutdown();
      }
      if (input.length > 17 * 1024 * 1024) this.shutdown();
    });
    pipe.on('error', () => this.shutdown());
    pipe.on('close', () => this.shutdown());
    child.once('close', () => {
      this.closing = true;
      hosts.delete(this);
      clearTimeout(this.killTimer);
      for (const client of this.clients.values()) this.finish(client);
      this.clients.clear();
    });
    hosts.add(this);
  }

  private shutdown() {
    if (this.closing) return;
    this.closing = true;
    hosts.delete(this);
    this.pipe?.end();
    this.killTimer = setTimeout(() => this.child.kill('SIGKILL'), 4000).unref();
  }
  private finish(client: Client) {
    clearTimeout(client.timer);
    client.control?.destroy();
    client.rpc.destroy();
  }
  private release(id: number, client: Client) {
    // On last release wait for the process to exit before reporting completion.
    if (this.clients.size === 1) return this.shutdown();
    this.clients.delete(id);
    this.finish(client);
  }
  open(settings: object, control?: PrivateChannel) {
    const id = ++this.serial;
    const send = (kind: string, data = '\n') => {
      if (this.closing || !this.pipe.writable || (kind !== 'X' && this.pipe.writableLength > 32 * 1024 * 1024))
        throw Error('Freehand 进程通道不可写');
      this.pipe.write(`${id}:${kind}${data}`);
    };
    // Only complete JSONL frames from Rpc and directChannel enter this pipe.
    // Model grants and receipts stay on the inherited descriptor, outside ACP.
    const channel = (kind: 'A' | 'D') =>
      new Duplex({
        read() {},
        write(data, _, done) {
          try {
            const line = data.toString();
            if (data.length > 16 * 1024 * 1024 || line.indexOf('\n') !== line.length - 1) throw Error();
            send(kind, line);
            done();
          } catch {
            done(Error('Freehand 进程通道已断开'));
          }
        },
      });
    const client: Client = { rpc: channel('A') };
    this.clients.set(id, client);
    const close = () => {
      if (client.timer || this.clients.get(id) !== client || this.closing) return;
      try {
        send('X');
      } catch {
        return this.shutdown();
      }
      client.timer = setTimeout(() => {
        // A stuck close must not kill another active session. Drain this host.
        hosts.delete(this);
        this.release(id, client);
      }, 12000).unref();
    };
    client.rpc.once('finish', close);
    client.rpc.once('close', close);
    try {
      send('O', JSON.stringify(settings) + '\n');
      if (control) control((client.control = channel('D')));
      return client.rpc;
    } catch (e) {
      client.rpc.end();
      throw e;
    }
  }
}

export function connectFreehand(launch: Launch, settings: object, control?: PrivateChannel) {
  const host = [...hosts].find((h) => h.scope === launch.scope && h.clients.size < capacity) ?? new Host(launch);
  return host.open(settings, control);
}

import { onEnvironmentChange } from '../environment-access.js';
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { lstatSync, unlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { observeModelCatalogs } from '../index.js';
import { config } from '../../../config.js';
import { durableProcessCommand } from '../durable-process.js';
import { AgentSubmissionError, AgentQueueOccupiedError } from '../submission.js';
import { endpoint, limit, send, type Call, type Reply, type RunnerTiming } from './protocol.js';

function dial({ path, key }: ReturnType<typeof endpoint>) {
  return new Promise<WebSocket>((resolve, reject) => {
    const socket = new WebSocket('ws://localhost/', {
      createConnection: () => connect(path),
      headers: { authorization: 'Bearer ' + key },
      maxPayload: limit,
      handshakeTimeout: 3000,
      perMessageDeflate: false,
    });
    socket.on('error', reject);
    socket.once('open', () => resolve(socket));
  });
}

async function launch() {
  // Do not inherit the dev watcher's IPC channel, signal forwarding or execArgv.
  const source = import.meta.url.endsWith('.ts');
  const entry = fileURLToPath(new URL(source ? 'main.ts' : 'main.js', import.meta.url));
  const args = source ? ['--import', import.meta.resolve('tsx'), entry] : [entry];
  const command = await durableProcessCommand(process.execPath, args);
  const env = { ...process.env, ...command.env, AGENTMANAGER_DB_PATH: config.dbPath, PORT: String(config.port) };
  const child = spawn(command.command, command.args, { env, detached: true, stdio: 'ignore', windowsHide: true });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
}

async function attach(start: () => Promise<void>) {
  const target = endpoint();
  const stale = () => process.platform !== 'win32' && lstatSync(target.path, { throwIfNoEntry: false });
  const before = stale();
  try {
    return await dial(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ECONNREFUSED' && before && before.isSocket()) {
      const current = stale();
      if (current && before.ino === current.ino && before.ctimeMs === current.ctimeMs) unlinkSync(target.path);
    } else if (code !== 'ENOENT') throw error;
  }
  await start();
  const until = Date.now() + 20_000;
  for (let wait = 25; ; wait = Math.min(500, wait * 2)) {
    await delay(wait);
    try {
      return await dial(target);
    } catch (error) {
      if (Date.now() >= until || !['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw error;
    }
  }
}

type Request = Omit<Call, 'id'>;
type Handler = { reply: (response: Reply) => void; lost: () => void };
export class RunnerTransport {
  private link?: Promise<WebSocket>;
  private serial = 0;
  private pending = new Map<number, Handler>();
  private closed = false;
  constructor(private start = launch, private logTiming?: (record: RunnerTiming) => void) {}

  private async open() {
    const socket = await attach(this.start);
    if (this.closed || socket.readyState !== WebSocket.OPEN) {
      socket.terminate();
      throw Error('Agent 宿主未连接');
    }
    socket.on('message', (data) => {
      let message: Reply;
      try {
        message = JSON.parse(data.toString());
      } catch {
        socket.terminate();
        return;
      }
      if (message.id === 0 && message.timing) this.logTiming?.(message.timing);
      else this.pending.get(message.id)?.reply(message);
    });
    const unwatch = onEnvironmentChange(remote => {
      if (!remote) send(socket, { agent: '', op: 'environmentChanged', args: [], id: 0 });
    });
    const unsubscribe = observeModelCatalogs((id, entry) => {
      send(socket, { agent: '', op: 'catalog', args: [id, entry], id: 0 });
    });
    socket.once('close', () => {
      unwatch();
      unsubscribe();
      this.link = undefined;
      const handlers = [...this.pending.values()];
      this.pending.clear();
      for (const call of handlers) call.lost();
    });
    return socket;
  }
  private connection() {
    if (this.closed) return Promise.reject(Error('平台正在关闭'));
    return (this.link ??= this.open().catch((error) => {
      this.link = undefined;
      throw error;
    }));
  }
  async call<T>(request: Request, checkInterest?: () => boolean | Promise<boolean>): Promise<T> {
    // performance.now() is process-relative. Keep the original Web clock intact.
    const timing = request.context?.inputTiming;
    if (timing && request.context) {
      request = { ...request, context: { ...request.context,
        inputTiming: { ...timing, receivedAt: timing.receivedAt + performance.timeOrigin },
      } };
    }
    const socket = await this.connection().catch(() => undefined);
    if (!socket || this.pending.size >= 16384)
      throw new AgentSubmissionError('Agent 宿主暂不可用，本次未发送', 'rejected');
    const id = ++this.serial;
    return new Promise<T>((resolve, reject) => {
      const clear = () => {
        clearTimeout(timer);
        this.pending.delete(id);
      };
      const lost = () => {
        clear();
        reject(new AgentSubmissionError('与 Agent 宿主的连接中断，结果未知，请先核对会话', 'unknown'));
      };
      const timer = setTimeout(lost, 180_000).unref();
      this.pending.set(id, {
        lost,
        reply: async (reply) => {
          if (reply.checkInterest) {
            let current = false;
            try { current = !!(await checkInterest?.()); } catch { /* Fail closed. */ }
            send(socket, { id: 0, agent: request.agent, op: 'interestResult', args: [id, current] });
            return;
          }
          const { value, error, inputTiming } = reply;
          clear();
          if (timing && inputTiming) Object.assign(timing, inputTiming);
          if (!error) return resolve(value as T);
          if (error.queue) return reject(new AgentQueueOccupiedError());
          reject(
            Object.assign(
              error.submission ? new AgentSubmissionError(error.message, error.submission) : Error(error.message),
              { statusCode: error.statusCode },
            ),
          );
        },
      });
      if (!send(socket, { ...request, id })) {
        clear();
        reject(new AgentSubmissionError('Agent 宿主通道不可用，本次未发送', 'rejected'));
      }
    });
  }
  watch(request: Request, receive: (response: Reply) => void, unavailable: () => void) {
    const id = ++this.serial;
    let stopped = false;
    let live: WebSocket | undefined;
    const lost = () => {
      this.pending.delete(id);
      live = undefined;
      if (!stopped && !this.closed) unavailable();
    };
    void this.connection().then((socket) => {
      if (stopped || this.closed) return;
      if (this.pending.size >= 16384 || !send(socket, { ...request, id })) return lost();
      live = socket;
      this.pending.set(id, { lost, reply: (message) => (message.error ? lost() : receive(message)) });
    }, lost);
    return Object.assign(
      () => {
        stopped = true;
        this.pending.delete(id);
        if (live) send(live, { id: 0, agent: request.agent, op: 'unsubscribe', args: [id] });
      },
      {
        respond: (key: string, answer: unknown) => {
          if (!live) throw Error('实时连接正在恢复');
          return this.call({ ...request, op: 'respond', args: [id, key, answer] });
        },
      },
    );
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    const socket = await this.link?.catch(() => undefined);
    if (!socket || socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      const force = setTimeout(() => socket.terminate(), 500).unref();
      socket.once('close', () => {
        clearTimeout(force);
        resolve();
      });
      socket.close(1000);
    });
  }
}

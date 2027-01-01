import { createServer } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { config } from '../../../config.js';
import { agentDescriptors, getAgent, receiveModelCatalog } from '../index.js';
import type { AgentConnection, AgentContext, IdleLaunch, IdleLaunchScope } from '../types.js';
import { canUseSessionEnvironment, environmentAccessChanged } from '../environment-access.js';
import { AgentQueueOccupiedError, AgentSubmissionError } from '../submission.js';
import { modelLinks } from '../model-gateway.js';
import { endpoint, limit, methods, send, type Call, type Method, type RunnerTiming } from './protocol.js';

function restore(c: AgentContext) {
  // Rebuild the live authorization callback for launches, reuse and proxy requests.
  // Functions never travel through IPC.
  if (c.inputTiming) c.inputTiming.receivedAt -= performance.timeOrigin;
  const actor = c.actorUserId || c.session.created_by_user_id;
  if (actor)
    c.environmentAccess = (id) => canUseSessionEnvironment({ ...c.session, agent_environment_id: id }, actor);
  if (c.platformToolEnvironment) {
    for (const key of ['AGENT_MANAGER_MCP_URL', 'AGENT_MANAGER_COLLABORATION_URL', 'AGENT_MANAGER_SKILLS_URL']) {
      const url = c.platformToolEnvironment[key];
      if (url) c.platformToolEnvironment[key] = 'http://127.0.0.1:' + config.port + new URL(url).pathname;
    }
  }
  return c;
}

function bind(socket: WebSocket, busy: (delta: number) => void) {
  const subscriptions = new Map<number, AgentConnection | (() => void)>();
  const leases = new Map<string, IdleLaunch>();
  // Browser credentials stay in the Web process. Recheck the binding after
  // asynchronous preparation on the host and before opening an SDK stream.
  const checks = new Map<number, (current: boolean) => void>();
  function checkInterest(id: number) {
    return new Promise<boolean>(resolve => {
      const finish = (current: boolean) => {
        clearTimeout(timer);
        checks.delete(id);
        resolve(current);
      };
      const timer = setTimeout(() => finish(false), 3000).unref();
      checks.set(id, finish);
      if (!send(socket, { id, checkInterest: true })) finish(false);
    });
  }
  function release(id: string) {
    leases.get(id)?.release();
    leases.delete(id);
  }
  socket.on('error', () => socket.terminate());
  socket.on('close', () => {
    for (const stop of subscriptions.values()) stop();
    subscriptions.clear();
    for (const finish of checks.values()) finish(false);
    for (const id of leases.keys()) release(id);
  });
  async function execute({ id, agent, op, args, context }: Call) {
    if (op === 'environmentChanged') return environmentAccessChanged(true);
    if (op === 'catalog') return receiveModelCatalog(...(args as Parameters<typeof receiveModelCatalog>));
    if (op === 'links') return modelLinks();
    const adapter = getAgent(agent);
    if (!adapter.lifecycle.hasActiveTurns) throw Error('引擎不支持独立宿主');
    if (op === 'interestResult') return checks.get(Number(args[0]))?.(args[1] === true);
    if (op === 'unsubscribe') {
      subscriptions.get(Number(args[0]))?.();
      subscriptions.delete(Number(args[0]));
      return;
    }
    const pool = adapter.launch.idlePool;
    if (op === 'warm') return pool?.warm(args[0] as IdleLaunchScope, Number(args[1]), String(args[2]));
    if (op === 'claim') {
      if (leases.size >= 64) return;
      const lease = await pool?.claim(args[0] as IdleLaunchScope);
      if (!lease) return;
      if (socket.readyState !== socket.OPEN) return lease.release();
      leases.set(lease.sessionId, lease);
      return lease.sessionId;
    }
    if (op === 'release') return release(String(args[0]));
    if (!context) throw Error('缺少会话身份');
    const c = restore(context);
    if (op === 'warmInput') return adapter.lifecycle.warmInput?.(c, () => checkInterest(id));
    if (op === 'activate') {
      const lease = leases.get(c.session.id!);
      if (!lease) throw Error('预备会话已释放');
      leases.delete(lease.sessionId);
      try {
        return await lease.activate(c);
      } catch (error) {
        lease.release();
        throw error;
      }
    }
    if (op === 'respond') {
      const sub = subscriptions.get(Number(args[0])) as AgentConnection | undefined;
      if (!sub?.respond) throw Error('会话未连接');
      return sub.respond(String(args[1]), args[2]);
    }
    if (op === 'observe' || op === 'runtime' || op === 'children') {
      if (subscriptions.size >= 16384 || subscriptions.has(id)) throw Error('Agent 订阅已满');
      const changed = () => {
        send(socket, { id, changed: true });
      };
      const stop =
        op === 'observe'
          ? adapter.stream.observe(c, (frame) => {
              send(socket, { id, frame });
            })
          : (op === 'runtime' ? adapter.runtime : adapter.nativeChildren!).subscribe(c, changed);
      subscriptions.set(id, stop);
      return;
    }
    if (!methods.includes(op as Method)) throw Error('不支持的宿主操作');
    const [group, key] = op.split('.');
    const port = adapter[group as keyof typeof adapter] as unknown as Record<
      string,
      (c: AgentContext, ...args: unknown[]) => unknown
    >;
    return port[key](c, ...args);
  }
  let inflight = 0;
  socket.on('message', async (data) => {
    let call: Call;
    try {
      call = JSON.parse(data.toString());
    } catch {
      return socket.terminate();
    }
    if (inflight >= 2048) return socket.terminate();
    busy(1);
    inflight++;
    try {
      const value = await execute(call);
      if (call.id && !['observe', 'runtime', 'children'].includes(call.op)) {
        const input = call.op === 'input.submit' && call.context?.inputTiming;
        const inputTiming = input ? { toolsMs: input.toolsMs, providerMs: input.providerMs } : undefined;
        send(socket, { id: call.id, value, inputTiming });
      }
    } catch (error) {
      send(socket, {
        id: call.id,
        error: {
          message: error instanceof Error ? error.message : 'Agent 宿主操作失败',
          submission: error instanceof AgentSubmissionError ? error.submission : undefined,
          statusCode: (error as { statusCode?: number })?.statusCode,
          queue: error instanceof AgentQueueOccupiedError,
        },
      });
    } finally {
      inflight--;
      busy(-1);
    }
  });
}

export async function serveRunner(dispose: () => Promise<void>) {
  const { path, key } = endpoint();
  const http = createServer((_, res) => res.writeHead(404).end());
  const ws = new WebSocketServer({
    server: http,
    maxPayload: limit,
    perMessageDeflate: false,
    verifyClient: ({ req }: { req: import('node:http').IncomingMessage }) =>
      !req.headers.origin && req.headers.authorization === 'Bearer ' + key,
  });
  const agents = agentDescriptors()
    .map(({ id }) => getAgent(id))
    .filter((a) => a.lifecycle.hasActiveTurns);
  let inflight = 0;
  let closing = false;
  let timer: NodeJS.Timeout;
  async function close() {
    if (closing) return;
    closing = true;
    clearTimeout(timer);
    http.close();
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    await Promise.all(
      agents.map(async (adapter) => {
        await adapter.lifecycle.drainForShutdown?.(AbortSignal.timeout(5000));
        await adapter.stream.shutdown?.();
      }),
    );
    await dispose();
  }
  // Keep ownership while disconnected, including an unanswered approval or an
  // accepted SDK follow-up. Once orphaned and idle there is no service to keep.
  function retire() {
    if (closing || ws.clients.size) return;
    if (inflight || agents.some((a) => a.lifecycle.hasActiveTurns!())) {
      timer = setTimeout(retire, 5000);
      return;
    }
    void close();
  }
  ws.on('connection', (socket) => {
    clearTimeout(timer);
    bind(socket, (delta) => {
      inflight += delta;
    });
    socket.once('close', (code) => {
      // A clean Web shutdown can pick up new adapter code promptly when
      // idle. A dropped transport gets a short reattachment window.
      if (!closing && !ws.clients.size) timer = setTimeout(retire, code === 1000 ? 1000 : 10_000);
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(path, resolve);
  });
  timer = setTimeout(retire, 30_000);
  return Object.assign(close, {
    reportTiming(timing: RunnerTiming) {
      for (const socket of ws.clients) {
        // Dropping telemetry must never disconnect a blocked subscriber.
        if (socket.bufferedAmount < limit / 2) send(socket, { id: 0, timing });
      }
    },
  });
}

import { spawn } from 'node:child_process';
import { mkdtemp, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareAiSandbox } from '../../ai-sandbox.js';
import type { SdkLimits } from '../model-source.js';

type Json = Record<string, any>;
type Paths = { workspace: string; sessions: string };
type Waiter = { resolve: (result: Json) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
const args = [
  'app-server',
  '--stdio',
  '-c',
  'cli_auth_credentials_store="file"',
  '-c',
  'web_search="disabled"',
  '-c',
  'analytics.enabled=false',
  '-c',
  'check_for_update_on_startup=false',
  ...['plugins', 'shell_tool', 'multi_agent', 'apps', 'hooks', 'image_generation', 'memories'].flatMap(
    (feature) => ['--disable', feature],
  ),
];

// Multiplex only inside one account. No inbound RPC or raw diagnostic is
// relayed to a caller. Registration precedes turn/start to catch early deltas.
export async function openSdk(paths: Paths, credentials: Json, email: string) {
  const directory = await mkdtemp(join(tmpdir(), 'octo-codex-sdk-'));
  let sandbox: Awaited<ReturnType<typeof prepareAiSandbox>> | undefined;
  const cleanup = async () => {
    sandbox?.close();
    await rm(directory, { recursive: true, force: true });
  };
  const pending = new Map<number, Waiter>();
  const streams = new Map<string, ReadableStreamDefaultController<Json>>();
  let next = 0;
  let closed = false;
  let dispose = cleanup;
  try {
    sandbox = await prepareAiSandbox(directory, 'codex', args, undefined, 'codex', credentials, paths);
    const child = spawn(sandbox.executable, sandbox.args, {
      cwd: directory,
      stdio: ['pipe', 'pipe', 'ignore'],
      env: sandbox.env,
    });
    const stopped = new Promise<void>((resolve) => child.once('close', () => resolve()));
    const stop = () => {
      if (closed) return;
      closed = true;
      child.kill('SIGKILL');
      const error = Error('SDK disconnected');
      for (const waiter of pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
      pending.clear();
      for (const stream of streams.values()) stream.error(error);
      streams.clear();
    };
    const cleaned = stopped.then(() => {
      stop();
      return cleanup();
    });
    dispose = () => {
      stop();
      return cleaned;
    };
    child.on('error', stop);
    child.stdin.on('error', stop);
    child.stdout.on('error', stop);
    const send = (frame: Json) => child.stdin.write(JSON.stringify(frame) + '\n');
    function request(method: string, params: Json) {
      return new Promise<Json>((resolve, reject) => {
        if (closed) return reject(Error('SDK unavailable'));
        const id = ++next;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Error('SDK timeout'));
        }, 20000).unref();
        pending.set(id, { resolve, reject, timer });
        send({ id, method, params });
      });
    }
    function accept(frame: Json) {
      if (!frame.method) {
        const waiter = pending.get(frame.id);
        if (!waiter) return;
        pending.delete(frame.id);
        clearTimeout(waiter.timer);
        if (frame.error || !frame.result) waiter.reject(Error('SDK rejected request'));
        else waiter.resolve(frame.result);
      } else if (frame.id != null) {
        send({ id: frame.id, error: { code: -32601, message: 'Unsupported operation' } });
      } else {
        const stream = streams.get(frame.params?.threadId);
        if (!stream) return;
        if ((stream.desiredSize ?? 0) <= 0) {
          streams.delete(frame.params.threadId);
          stream.error(Error('SDK consumer too slow'));
        } else stream.enqueue(frame);
      }
    }
    let buffer = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
      if (closed) return;
      try {
        buffer += chunk;
        if (buffer.length > 8 * 1024 * 1024) return stop();
        const lines = buffer.split('\n');
        buffer = lines.pop()!;
        for (const line of lines) if (line) accept(JSON.parse(line));
      } catch {
        stop();
      }
    });
    await request('initialize', {
      clientInfo: { name: 'octoally', version: '1.0.0' },
      capabilities: { experimentalApi: true },
    });
    await unlink(join(directory, 'run.json'));
    send({ method: 'initialized' });
    const auth = await request('getAuthStatus', { includeToken: true, refreshToken: false });
    const { account } = await request('account/read', {});
    if (
      auth.authToken !== credentials.tokens.access_token ||
      account?.type !== 'chatgpt' ||
      account.email !== email
    )
      throw Error('SDK account mismatch');
    return {
      request,
      dispose,
      get closed() {
        return closed;
      },
      subscribe(thread: string) {
        if (closed || streams.has(thread)) throw Error('SDK thread unavailable');
        return new ReadableStream<Json>(
          {
            start(controller) {
              streams.set(thread, controller);
            },
            cancel() {
              streams.delete(thread);
            },
          },
          { highWaterMark: 4 * 1024 * 1024, size: (event) => Buffer.byteLength(JSON.stringify(event)) + 128 },
        );
      },
      unsubscribe(thread: string) {
        const stream = streams.get(thread);
        streams.delete(thread);
        stream?.close();
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

type Runtime = Awaited<ReturnType<typeof openSdk>>;
type Slot = {
  account: string;
  fingerprint: string;
  active: number;
  ready: Promise<Runtime>;
  client?: Runtime;
  retained?: boolean;
  idleMs: number;
  threads: Map<string, NodeJS.Timeout>;
  expires: number;
  timer?: NodeJS.Timeout;
  closing?: Promise<void>;
};
const maxInstances = 16;
const slots = new Set<Slot>();
const busy = new Set<string>();
function close(slot: Slot) {
  if (!slot.closing) {
    clearTimeout(slot.timer);
    for (const timer of slot.threads.values()) clearTimeout(timer);
    slot.threads.clear();
    slot.closing = slot.ready
      .then(
        (client) => client.dispose(),
        () => {},
      )
      .finally(() => slots.delete(slot));
  }
  return slot.closing;
}
export async function stopSdkPool() {
  await Promise.all([...slots].map(close));
}

function spawnSlot(account: string, limits: SdkLimits, fingerprint: string, start: () => Promise<Runtime>) {
  const slot: Slot = {
    account,
    fingerprint,
    active: 0,
    threads: new Map(),
    expires: Date.now() + 15 * 60000,
    idleMs: limits.idle_seconds * 1000,
    ready: start().then((client) => (slot.client = client)),
  };
  slots.add(slot);
  return slot;
}

function scheduleClose(slot: Slot) {
  clearTimeout(slot.timer);
  if (slot.active || slot.closing) return;
  const remaining = slot.expires - Date.now();
  if (slot.client?.closed || remaining <= 0) return void close(slot);
  slot.timer = setTimeout(
    () => void close(slot),
    slot.retained ? remaining : Math.min(remaining, slot.idleMs),
  ).unref();
}

export function sdkState(account: string) {
  let starting = false;
  for (const s of slots) {
    if (s.account !== account || s.closing || s.expires <= Date.now()) continue;
    if (s.client?.closed) continue;
    if (s.client) return 'ready';
    starting = true;
  }
  return starting ? 'warming' : 'idle';
}

// Pin at most one process, never its conversations or any concurrency permits.
export function retainSdk(account: string, keep: boolean) {
  for (const s of slots) {
    if (s.account !== account || s.closing || s.expires <= Date.now()) continue;
    if (!!s.retained !== keep) {
      s.retained = keep;
      scheduleClose(s);
    }
    keep = false;
  }
}

export function retireSdk(account: string) {
  for (const s of slots) {
    if (s.account !== account) continue;
    s.expires = 0;
    scheduleClose(s);
  }
}

export async function prewarmSdk(
  account: string,
  limits: SdkLimits,
  fingerprint: string,
  start: () => Promise<Runtime>,
) {
  // A foreground lease can join the same promise even with concurrency=1.
  // Leave the last four global slots for requests, even during mass provisioning.
  for (const slot of slots) {
    if (slot.client?.closed && !slot.active) void close(slot);
  }
  if (slots.size >= maxInstances - 4 || [...slots].some((s) => s.account === account)) return;
  const slot = spawnSlot(account, limits, fingerprint, async () => {
    const client = await start();
    try {
      await client.request('model/list', { includeHidden: false, limit: 100 });
      return client;
    } catch (error) {
      await client.dispose();
      throw error;
    }
  });
  try {
    await slot.ready;
    scheduleClose(slot);
  } catch (error) {
    await close(slot);
    throw error;
  }
}

type Lease = { client: Runtime; warm: boolean; release(threadId?: string, retain?: boolean): void };
export async function leaseSdk(
  account: string,
  scope: string,
  thread: string | undefined,
  limits: SdkLimits,
  fingerprint: string,
  start: () => Promise<Runtime>,
  waitForRetirement = true,
): Promise<Lease | undefined> {
  const group = [...slots].filter((s) => s.account === account);
  if (busy.has(scope) || group.reduce((n, s) => n + s.active, 0) >= limits.concurrency) return;
  for (const s of group) {
    if (
      s.fingerprint !== fingerprint ||
      group.indexOf(s) >= limits.instances ||
      s.expires <= Date.now() ||
      s.client?.closed
    ) {
      s.expires = 0;
      if (!s.active) void close(s);
    }
  }
  // A credential rotation during idle time must not turn the next call into a 429.
  const draining = group.filter((s) => s.closing && !s.active);
  if (waitForRetirement && draining.length && draining.length === group.length) {
    await Promise.all(draining.map((s) => s.closing));
    return leaseSdk(account, scope, thread, limits, fingerprint, start, false);
  }
  const live = group.filter((s) => !s.closing && s.expires > Date.now()).sort((a, b) => a.active - b.active);
  const warm = thread && live.find((s) => s.threads.has(thread));
  let slot = warm || live[0];
  if ((!slot || (slot.active && !warm)) && group.length < limits.instances && slots.size < maxInstances) {
    slot = spawnSlot(account, limits, fingerprint, start);
  }
  if (!slot) return;
  slot.idleMs = limits.idle_seconds * 1000;
  busy.add(scope);
  slot.active++;
  clearTimeout(slot.timer);
  if (warm && thread) {
    clearTimeout(slot.threads.get(thread));
    slot.threads.delete(thread);
  }
  let client: Runtime;
  try {
    client = await slot.ready;
    if (client.closed) throw Error('SDK closed');
  } catch (error) {
    busy.delete(scope);
    slot.active--;
    await close(slot);
    throw error;
  }
  return {
    client,
    warm: !!warm,
    release(threadId?: string, retain = false) {
      if (!busy.delete(scope)) return;
      slot.active--;
      if (threadId && !slot.closing && !client.closed) {
        const unload = (id: string) => {
          clearTimeout(slot.threads.get(id));
          slot.threads.delete(id);
          void client.request('thread/unsubscribe', { threadId: id }).catch(() => {});
        };
        if (retain) {
          if (slot.threads.size >= limits.concurrency) unload(slot.threads.keys().next().value!);
          slot.threads.set(threadId, setTimeout(() => unload(threadId), limits.idle_seconds * 1000).unref());
        } else unload(threadId);
      }
      scheduleClose(slot);
    },
  };
}

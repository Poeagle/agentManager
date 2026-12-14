import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, join, resolve } from 'path';
import { spawn, spawnSync } from 'child_process';
import WebSocket from 'ws';
import { config } from '../../../config.js';
import { findExecutable } from '../management-cli.js';
import type { AgentOperationReporter } from '../types.js';
import { getDb } from '../../../db/index.js';
import { openAgentSecret } from '../management-store.js';
import { nativeEngineConfig } from './native-engine-config.js';
import { durableProcessCommand, resolveUnixSocketPath, terminateDetachedProcess } from './process-lifecycle.js';

export interface NativeCodexEngineState {
  socket: string;
  pid: number | null;
  startedAt: string | null;
  status: 'ready' | 'warning' | 'error' | 'unavailable';
  statusText: string;
  managed: boolean;
}

interface EngineMetadata {
  owner: 'agentmanager';
  pid: number;
  socket: string;
  startedAt: string;
  executable: string;
  isolatedModelCatalog?: true;
}

const modelCatalogFile = 'models_cache.json';
const bubblewrap = '/usr/bin/bwrap';
const legacyNativeLabel = 'com.ymchen.codex-engine';
const ENGINE_PROBE_TIMEOUT_MS = 2_000;
const ENGINE_CHECK_INTERVAL_MS = 5_000;
const ENGINE_MAX_RETRY_MS = 60_000;
let engineOperation: Promise<unknown> = Promise.resolve();
let recoveryPaused = false;

function serializeEngineOperation<T>(operation: () => Promise<T>): Promise<T> {
  const result = engineOperation.then(operation);
  engineOperation = result.catch(() => {});
  return result;
}
const shouldTakeOverLaunchAgents = () => !config.isDev && config.takeoverCodexLaunchAgents;

export function nativeCodexEngineSocket(): string {
  // Resolve from the *current* database location so a test run (isolated temp
  // DB) can never adopt or spawn the developer instance's Engine. config is a
  // startup snapshot, so using config.nativeCodexSocket here would pin the
  // production path even after tests swap config.dbPath.
  return process.env.AGENTMANAGER_CODEX_STREAM_SOCKET?.trim()
    || join(dirname(config.dbPath), 'codex-engine', 'codex.sock');
}

function engineDirectory(): string {
  return dirname(nativeCodexEngineSocket());
}

function metadataPath(): string {
  return join(engineDirectory(), 'engine.json');
}

function nativeCodexHome(): string {
  return resolve(homedir(), process.env.CODEX_HOME?.trim() || '.codex');
}

export function nativeCodexModelCachePath(): string {
  const metadata = readMetadata();
  return metadata?.socket === nativeCodexEngineSocket() && metadata.isolatedModelCatalog === true
    ? join(engineDirectory(), modelCatalogFile)
    : join(nativeCodexHome(), modelCatalogFile);
}

/** The catalog is the only file shadowed in the Engine's mount namespace.
 * Keep the same CODEX_HOME for credentials, settings, history and runtime sockets. */
function isolateModelCatalog(home: string): string[] | undefined {
  if (process.platform !== 'linux' || !existsSync(bubblewrap)) return;
  try {
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const shared = join(home, modelCatalogFile);
    const privateCache = join(engineDirectory(), modelCatalogFile);
    if (shared === privateCache || (existsSync(shared) && !lstatSync(shared).isFile())) return;
    try {
      writeFileSync(privateCache, '{"fetched_at":"1970-01-01T00:00:00Z","models":[]}\n', {
        flag: 'wx', mode: 0o600,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !lstatSync(privateCache).isFile()) throw error;
    }
    const args = ['--cap-drop', 'ALL', '--bind', '/', '/', '--bind', privateCache, shared, '--'];
    const probe = spawnSync(bubblewrap, [...args, '/bin/true'], {stdio: 'ignore', timeout: 2_000});
    if (probe.status === 0) return args;
  } catch {
    // Hosts that cannot provide a private mount can still run their existing Engine.
  }
}

function logPath(): string {
  return join(engineDirectory(), 'engine.log');
}

function nativeProviderApiKey(): string {
  try {
    const row=getDb().prepare('SELECT value FROM settings WHERE key=?')
      .get('agent_management_codex_provider_secret:native') as {value:string}|undefined;
    return row?.value?openAgentSecret(row.value,'codex-provider:native'):'';
  } catch {
    return '';
  }
}

/** The native Engine's CODEX_HOME config may name either variable: the native
 * connection editor writes AGENTMANAGER_CODEX_API_KEY, while Provider config
 * files write AGENTMANAGER_PROVIDER_API_KEY. Expose the same key under both so a
 * saved Provider form cannot leave the Engine unable to resolve its own key. */
export function nativeEngineApiKeyEnv(apiKey: string): NodeJS.ProcessEnv {
  return apiKey ? { AGENTMANAGER_CODEX_API_KEY: apiKey, AGENTMANAGER_PROVIDER_API_KEY: apiKey } : {};
}

function readMetadata(): EngineMetadata | null {
  try {
    const value = JSON.parse(readFileSync(metadataPath(), 'utf8')) as Partial<EngineMetadata>;
    return value.owner === 'agentmanager'
      && Number.isInteger(value.pid)
      && typeof value.socket === 'string'
      && typeof value.startedAt === 'string'
      && typeof value.executable === 'string'
      ? value as EngineMetadata
      : null;
  } catch {
    return null;
  }
}

function writeMetadata(value: EngineMetadata | null): void {
  if (!value) {
    try { unlinkSync(metadataPath()); } catch { /* metadata already absent */ }
    return;
  }
  mkdirSync(engineDirectory(), { recursive: true, mode: 0o700 });
  writeFileSync(metadataPath(), `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

function socketPid(socket: string): number | null {
  const resolved = resolveUnixSocketPath(socket);
  if (!resolved) return null;
  const result = spawnSync('lsof', ['-nP', '-Fp', resolved], { encoding: 'utf8' });
  const pid = Number(result.stdout?.match(/^p(\d+)$/m)?.[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function processPidForSocket(socket: string): number | null {
  const result = spawnSync('ps', ['-ax', '-o', 'uid=,pid=,command='], { encoding: 'utf8' });
  const listenArg = ` --listen unix://${socket}`;
  for (const line of (result.stdout || '').split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const [, uid, pid, command] = match;
    if (Number(uid) !== process.getuid?.() || command.includes('systemd-run ') || command.startsWith(bubblewrap + ' ') || !command.includes(' app-server ')) continue;
    if (command.endsWith(listenArg) || command.includes(listenArg + ' ')) return Number(pid);
  }
  return null;
}

type EngineProbe = 'ready' | 'unreachable' | 'unresponsive';

export function probeCodexEngineSocket(socket: string): Promise<EngineProbe> {
  return new Promise(resolve => {
    const ws = new WebSocket(`ws+unix://${socket}:/`, { maxPayload: 64 * 1024, handshakeTimeout: ENGINE_PROBE_TIMEOUT_MS });
    let settled = false;
    const finish = (state: EngineProbe) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(state);
      ws.terminate();
    };
    const timer = setTimeout(() => finish('unresponsive'), ENGINE_PROBE_TIMEOUT_MS);
    ws.once('open', () => ws.send(JSON.stringify({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'octoally-engine-health', version: '1.0.0' } },
    })));
    ws.on('message', raw => {
      try {
        const reply = JSON.parse(raw.toString());
        if (reply.id === 1) finish(reply.result && !reply.error ? 'ready' : 'unresponsive');
      } catch { finish('unresponsive'); }
    });
    ws.on('error', (error: NodeJS.ErrnoException) =>
      finish(error.code === 'ENOENT' || error.code === 'ECONNREFUSED' ? 'unreachable' : 'unresponsive'));
    ws.once('close', () => finish('unresponsive'));
  });
}

async function waitForSocket(socket: string, canWait: () => boolean, timeoutMs = 6_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (canWait() && Date.now() < deadline) {
    if (await probeCodexEngineSocket(socket) === 'ready') return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

function launchAgentLoaded(label: string): boolean {
  if (process.platform !== 'darwin') return false;
  const target = `gui/${process.getuid?.() ?? ''}/${label}`;
  return spawnSync('launchctl', ['print', target], { stdio: 'ignore' }).status === 0;
}

/** An AgentManager-owned Engine must never lose ownership to launchd KeepAlive. */
function disableLegacyLaunchAgent(label: string): void {
  if (process.platform !== 'darwin') return;
  const target = `gui/${process.getuid?.() ?? ''}/${label}`;
  spawnSync('launchctl', ['bootout', target], { stdio: 'ignore' });
  spawnSync('launchctl', ['disable', target], { stdio: 'ignore' });
}

export function disableLegacyCodexLaunchAgents(providerIds: string[] = []): void {
  const labels = new Set([
    legacyNativeLabel,
    ...providerIds.map(providerId => `com.ymchen.codex-engine-${providerId}`),
  ]);
  for (const label of labels) disableLegacyLaunchAgent(label);
}

function stateFromProcess(pid: number | null, metadata: EngineMetadata | null): NativeCodexEngineState {
  const managed = pid !== null && metadata?.pid === pid && metadata.socket === nativeCodexEngineSocket();
  const startedAt = managed ? metadata.startedAt : null;
  return {
    socket: nativeCodexEngineSocket(),
    pid,
    startedAt,
    status: 'ready',
    statusText: pid === null ? 'Engine 可连接 · 进程身份未知'
      : `Engine 运行中 · PID ${pid} · ${managed ? '由 AgentManager 管理' : '等待 AgentManager 接管'}`,
    managed,
  };
}

export async function inspectNativeCodexEngine(): Promise<NativeCodexEngineState> {
  const socket = nativeCodexEngineSocket();
  const probe = await probeCodexEngineSocket(socket);
  if (probe === 'ready') return stateFromProcess(processPidForSocket(socket) || socketPid(socket), readMetadata());
  const pid = processPidForSocket(socket);
  if (!config.isDev && config.takeoverCodexLaunchAgents && launchAgentLoaded(legacyNativeLabel)) {
    return {
      socket,
      pid,
      startedAt: null,
      status: 'warning',
      statusText: '检测到旧的 Codex LaunchAgent，AgentManager 启动时将接管 Engine',
      managed: false,
    };
  }
  const unavailable = !pid && probe === 'unreachable';
  return {
    socket,
    pid,
    startedAt: null,
    status: unavailable ? 'unavailable' : 'warning',
    statusText: unavailable ? 'Engine 尚未启动' : 'Engine 未通过 Codex 连接检查',
    managed: false,
  };
}

async function adoptRunningEngine(socket: string): Promise<NativeCodexEngineState> {
  const pid = processPidForSocket(socket);
  if (!pid) return stateFromProcess(socketPid(socket), null);
  const previous = readMetadata();
  if (previous?.pid !== pid || previous.socket !== socket) {
    const command = nativeEngineConfig().command;
    const executable = await findExecutable(command);
    if (!executable) throw Error(`Codex Engine 命令不可执行：${command}`);
    writeMetadata({
      owner: 'agentmanager',
      pid,
      socket,
      startedAt: new Date().toISOString(),
      executable,
    });
  }
  return stateFromProcess(pid, readMetadata());
}

function unlinkEngineSocket(socket: string): void {
  try {
    const entry = lstatSync(socket);
    if (!entry.isSocket() && !entry.isSymbolicLink()) throw Error('Codex Engine 路径不是 Socket');
    unlinkSync(socket);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function terminateEngine(pid: number | null): Promise<void> {
  const socket = nativeCodexEngineSocket();
  if (pid) await terminateDetachedProcess(pid, '原生 Codex Engine');
  else if (await probeCodexEngineSocket(socket) !== 'unreachable') {
    throw Object.assign(Error('无法确认原生 Codex Engine 进程归属'), { statusCode: 409 });
  }
  unlinkEngineSocket(socket);
  writeMetadata(null);
}

async function launchEngine(report?: AgentOperationReporter): Promise<NativeCodexEngineState> {
  const launch = nativeEngineConfig();
  report?.({ stage: 'command', message: `校验启动命令：${launch.command}`, progress: 15 });
  const executable = await findExecutable(launch.command);
  if (!executable) throw Object.assign(Error(`Codex Engine 命令不可执行：${launch.command}`), { statusCode: 409 });
  const socket = nativeCodexEngineSocket();
  const stalePid = processPidForSocket(socket);
  if (stalePid) report?.({ stage: 'cleanup', message: `清理未就绪的 Engine 进程 PID ${stalePid}`, progress: 25 });
  await terminateEngine(stalePid);
  report?.({ stage: 'prepare', message: '准备 socket、CODEX_HOME 与启动参数', progress: 30 });
  mkdirSync(engineDirectory(), { recursive: true, mode: 0o700 });
  const home = nativeCodexHome();
  const catalogMount = isolateModelCatalog(home);
  const log = openSync(logPath(), 'a', 0o600);
  const args = [
    'app-server',
    '--listen',
    `unix://${socket}`,
    '--disable',
    'plugins',
    '-c',
    'analytics.enabled=false',
    ...launch.extraArgs,
  ];
  report?.({ stage: 'spawn', message: '启动 Codex app-server', progress: 50 });
  const launchCommand = catalogMount
    ? durableProcessCommand(bubblewrap, [...catalogMount, executable, ...args])
    : durableProcessCommand(executable, args);
  const apiKey=nativeProviderApiKey();
  const child = (() => {
    try {
      return spawn(launchCommand.command, launchCommand.args, {
        cwd: homedir(),
        env: {
          ...process.env,
          ...launchCommand.env,
          CODEX_HOME: home,
          ...nativeEngineApiKeyEnv(apiKey),
        },
        detached: true,
        stdio: ['ignore', log, log],
      });
    } finally { closeSync(log); }
  })();
  let launchFailed = false;
  child.once('error', () => { launchFailed = true; });
  child.unref();
  if (!child.pid) throw Object.assign(Error('Codex Engine 启动失败'), { statusCode: 502 });
  report?.({ stage: 'socket', message: '等待 Engine socket 就绪', progress: 75 });
  const ready = await waitForSocket(socket, () => !launchFailed && child.exitCode === null && child.signalCode === null);
  if (!ready) {
    await terminateEngine(processPidForSocket(socket) || child.pid);
    throw Object.assign(Error(`Codex Engine 未创建可连接的 socket。启动日志：${logPath()}`), { statusCode: 502 });
  }
  const pid = processPidForSocket(socket) || socketPid(socket) || child.pid;
  report?.({ stage: 'confirm', message: '记录 PID 并确认 Engine 状态', progress: 95 });
  writeMetadata({
    owner: 'agentmanager',
    pid,
    socket,
    startedAt: new Date().toISOString(),
    executable,
    ...(catalogMount ? {isolatedModelCatalog: true} : {}),
  });
  child.once('exit', () => {
    const current = readMetadata();
    if (current?.pid === pid || current?.pid === child.pid) writeMetadata(null);
  });
  return stateFromProcess(pid, readMetadata());
}

async function ensureEngine(migrateLegacy: boolean, report?: AgentOperationReporter): Promise<NativeCodexEngineState> {
  report?.({ stage: 'inspect', message: '检查现有 Engine 进程与 socket', progress: 5 });
  if (migrateLegacy) {
    report?.({ stage: 'migrate', message: '解除旧的 Codex LaunchAgent', progress: 10 });
    disableLegacyCodexLaunchAgents();
  }
  const socket = nativeCodexEngineSocket();
  if (await probeCodexEngineSocket(socket) !== 'ready') return launchEngine(report);

  report?.({ stage: 'adopt', message: '接管仍在运行的 Engine', progress: 60 });
  const adopted = await adoptRunningEngine(socket);
  report?.({ stage: 'complete', message: 'Engine 已就绪', progress: 100 });
  return adopted;
}

export function ensureNativeCodexEngine(
  migrateLegacy = shouldTakeOverLaunchAgents(),
  report?: AgentOperationReporter,
): Promise<NativeCodexEngineState> {
  return serializeEngineOperation(() => {
    recoveryPaused = false;
    return ensureEngine(migrateLegacy, report);
  });
}

export function restartNativeCodexEngine(report?: AgentOperationReporter): Promise<NativeCodexEngineState> {
  return serializeEngineOperation(async () => {
    recoveryPaused = false;
    report?.({ stage: 'inspect', message: '检查当前 Engine 进程', progress: 5 });
    if (shouldTakeOverLaunchAgents()) disableLegacyCodexLaunchAgents();
    report?.({ stage: 'stop', message: '停止当前 Engine', progress: 20 });
    await terminateEngine(processPidForSocket(nativeCodexEngineSocket()));
    return launchEngine(progress => report?.({ ...progress, progress: 25 + progress.progress * 0.75 }));
  });
}

export function startNativeCodexEngineRecovery(
  callbacks: { onError: (error: unknown) => void; onRecovered: (state: NativeCodexEngineState) => void },
  intervalMs = ENGINE_CHECK_INTERVAL_MS,
): () => Promise<void> {
  let closed = false;
  let timer: ReturnType<typeof setTimeout>;
  let pending: Promise<void> | undefined;
  let missedChecks = 0;
  let nextCheckMs = intervalMs;

  function schedule() {
    if (closed) return;
    timer = setTimeout(() => {
      pending = serializeEngineOperation(async () => {
        if (closed || recoveryPaused) {
          missedChecks = 0;
          nextCheckMs = intervalMs;
          return;
        }
        const status = await probeCodexEngineSocket(nativeCodexEngineSocket());
        if (closed) return;
        if (status === 'ready') {
          missedChecks = 0;
          nextCheckMs = intervalMs;
          return;
        }
        // Give a reachable Engine one more check before interrupting existing sessions.
        if (status === 'unresponsive' && ++missedChecks < 2) return;
        const state = await ensureEngine(false);
        missedChecks = 0;
        nextCheckMs = intervalMs;
        callbacks.onRecovered(state);
      }).catch(error => {
        nextCheckMs = Math.min(nextCheckMs * 2, ENGINE_MAX_RETRY_MS);
        callbacks.onError(error);
      }).finally(schedule);
    }, nextCheckMs);
    timer.unref();
  }

  schedule();
  return async () => {
    closed = true;
    clearTimeout(timer);
    await pending;
  };
}

export function nativeEngineLaunchDescription(): { command: string; args: string[] } {
  const launch = nativeEngineConfig();
  const args = [
    'app-server',
    '--listen',
    `unix://${nativeCodexEngineSocket()}`,
    '--disable',
    'plugins',
    '-c',
    'analytics.enabled=false',
    ...launch.extraArgs,
  ];
  return { command: launch.command, args };
}

export function stopNativeCodexEngine(report?: AgentOperationReporter): Promise<NativeCodexEngineState> {
  return serializeEngineOperation(async () => {
    recoveryPaused = true;
    report?.({ stage: 'inspect', message: '检查当前 Engine 进程', progress: 10 });
    if (shouldTakeOverLaunchAgents()) disableLegacyLaunchAgent(legacyNativeLabel);
    report?.({ stage: 'stop', message: '停止 Codex app-server', progress: 35 });
    await terminateEngine(processPidForSocket(nativeCodexEngineSocket()));
    report?.({ stage: 'cleanup', message: '清理 socket 与进程元数据', progress: 85 });
    return inspectNativeCodexEngine();
  });
}

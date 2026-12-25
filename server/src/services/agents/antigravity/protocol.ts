import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { AgentSubmissionError } from '../submission.js';

export const ANTIGRAVITY_LOGIN_MESSAGE = 'Antigravity 尚未登录。请用运行 Agents 的同一系统用户执行一次 agy acp --login。如果改用 API Key，请只在该服务进程的环境中设置 GEMINI_API_KEY，并在 ~/.gemini/antigravity-cli/settings.json 里把 modelProvider 设为 gemini。';

export class AntigravityError extends AgentSubmissionError {
  readonly acpCode?: number;
  constructor(message: string, submission: 'rejected' | 'unknown', acpCode?: number) {
    super(message, submission);
    this.name = 'AntigravityError';
    this.acpCode = acpCode;
  }
}

export interface AcpLaunch {
  command: string;
  args: string[];
}

/** Production launches one ACP process per session. Tests replace the command. */
export function antigravityCommand(): AcpLaunch {
  const command = process.env.AGENTMANAGER_ANTIGRAVITY_ACP_COMMAND;
  if (command) {
    const raw = process.env.AGENTMANAGER_ANTIGRAVITY_ACP_ARGS ?? '';
    return { command, args: raw ? raw.split('\0') : [] };
  }
  return {
    command: process.env.AGENTMANAGER_ANTIGRAVITY_BIN || 'agy',
    args: ['acp', '--process-per-session', '--disable-telemetry'],
  };
}

export async function assertAntigravityCommand(command: string) {
  if (!command || command.includes('\0')) throw new AntigravityError('Antigravity 启动命令无效。', 'rejected');
  if (command.includes('/')) {
    try {
      await access(command, constants.X_OK);
      return;
    } catch {
      throw new AntigravityError('找不到 agy。请先安装 Antigravity CLI，并确认 agy acp --help 可用。', 'rejected');
    }
  }
  const directories = (process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const directory of directories) {
    try {
      await access(join(directory, command), constants.X_OK);
      return;
    } catch { /* Keep searching PATH. */ }
  }
  throw new AntigravityError('找不到 agy。请先安装 Antigravity CLI，并确认 agy acp --help 可用。', 'rejected');
}

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface AcpEnvelope {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

export function acpFailure(error: { code?: number; message?: string } | undefined, fallback: string) {
  if (error?.code === -32000) return new AntigravityError(ANTIGRAVITY_LOGIN_MESSAGE, 'rejected', -32000);
  if (error?.code === -32002) return new AntigravityError('找不到这个 Antigravity 会话。', 'rejected', -32002);
  if (error?.code === -32602) return new AntigravityError(error.message || 'Antigravity 拒绝了这次请求。', 'rejected', -32602);
  return new AntigravityError(error?.message || fallback, 'unknown', error?.code);
}

/** Newline-delimited JSON-RPC over the ACP process stdin and stdout. */
export class AcpProcess {
  readonly process: ChildProcessWithoutNullStreams;
  closed = false;
  private buffer = '';
  private nextId = 0;
  private readonly pending = new Map<number, PendingCall>();
  private stderr = '';
  onNotification: (method: string, params: unknown) => void = () => {};
  onRequest: (id: number | string, method: string, params: unknown) => void = () => {};
  onExit: (code: number | null, signal: NodeJS.Signals | null) => void = () => {};

  constructor(projectPath: string, launch: AcpLaunch = antigravityCommand()) {
    this.process = spawn(launch.command, launch.args, {
      cwd: projectPath,
      env: process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.process.stdout.setEncoding('utf8');
    this.process.stdout.on('data', (chunk: string) => this.push(chunk));
    this.process.stderr.setEncoding('utf8');
    this.process.stderr.on('data', (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-4000);
    });
    this.process.on('error', error => {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      this.failAll(new AntigravityError(
        missing ? '找不到 agy。请先安装 Antigravity CLI，并确认 agy acp --help 可用。' : `无法启动 Antigravity。${error.message}`,
        'rejected',
      ));
    });
    this.process.on('exit', (code, signal) => {
      this.failAll(new AntigravityError(this.exitMessage(code, signal), 'unknown'));
      this.onExit(code, signal);
    });
  }

  get alive() {
    return !this.closed && this.process.exitCode === null && this.process.signalCode === null;
  }

  startRequest(method: string, params: unknown, timeoutMs: number) {
    if (!this.alive) throw new AntigravityError('Antigravity 进程已经退出。', 'rejected');
    const id = ++this.nextId;
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AntigravityError(`${method} 没有在时限内返回。`, 'unknown'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
    });
    try { this.send({ jsonrpc: '2.0', id, method, params }); }
    catch (error) {
      const pending = this.pending.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
      }
      throw error;
    }
    return { id, promise };
  }

  request(method: string, params: unknown, timeoutMs: number) {
    return this.startRequest(method, params, timeoutMs).promise;
  }

  notify(method: string, params: unknown) {
    this.send({ jsonrpc: '2.0', method, params });
  }

  respond(id: number | string, result: unknown) {
    if (!this.alive) return;
    this.send({ jsonrpc: '2.0', id, result });
  }

  fail(id: number | string, code: number, message: string) {
    if (!this.alive) return;
    this.send({ jsonrpc: '2.0', id, error: { code, message } });
  }

  close() {
    const exited = new Promise<void>(resolve => {
      if (this.closed) { resolve(); return; }
      const timer = setTimeout(() => {
        if (!this.closed) this.process.kill('SIGKILL');
      }, 1500);
      timer.unref?.();
      this.process.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    if (!this.closed) {
      this.process.stdin.end();
      const term = setTimeout(() => { if (!this.closed) this.process.kill('SIGTERM'); }, 300);
      term.unref?.();
    }
    return exited;
  }

  private send(message: unknown) {
    if (!this.process.stdin.writable) throw new AntigravityError('Antigravity 进程无法接收消息。', 'unknown');
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private push(chunk: string) {
    this.buffer += chunk;
    if (this.buffer.length > 8_000_000) {
      this.buffer = '';
      this.failAll(new AntigravityError('Antigravity 返回的消息超过读取上限。', 'unknown'));
      this.process.kill('SIGKILL');
      return;
    }
    let index = this.buffer.indexOf('\n');
    while (index >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '');
      this.buffer = this.buffer.slice(index + 1);
      if (line.trim()) this.dispatch(line);
      index = this.buffer.indexOf('\n');
    }
  }

  private dispatch(line: string) {
    let message: AcpEnvelope;
    try { message = JSON.parse(line) as AcpEnvelope; }
    catch { return; }
    if (message.method && message.id !== undefined && message.id !== null) {
      this.onRequest(message.id, message.method, message.params);
      return;
    }
    if (message.id !== undefined && message.id !== null && !message.method) {
      const pending = this.pending.get(Number(message.id));
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pending.delete(Number(message.id));
      if (message.error) pending.reject(acpFailure(message.error, 'Antigravity 请求失败。'));
      else pending.resolve(message.result);
      return;
    }
    if (message.method) this.onNotification(message.method, message.params);
  }

  private failAll(error: Error) {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private exitMessage(code: number | null, signal: NodeJS.Signals | null) {
    const detail = redact(this.stderr).trim();
    const status = signal ? `信号 ${signal}` : `退出码 ${code ?? '未知'}`;
    if (/auth|login|credential/i.test(detail)) return `${ANTIGRAVITY_LOGIN_MESSAGE} 进程${status}。`;
    return detail ? `Antigravity 进程已结束（${status}）。${detail}` : `Antigravity 进程已结束（${status}）。`;
  }
}

export function redact(value: string, max = 500) {
  return value
    .replace(/\x1b\[[0-9;]*m/g, '')
    .replace(/(Bearer\s+)\S+/gi, '$1[隐藏]')
    .replace(/(api[_-]?key|token|password|secret|authorization)(["']?\s*[=:]\s*)("[^"\n]*"|'[^'\n]*'|\S+)/gi, '$1$2[隐藏]')
    .slice(0, max);
}

import { spawnSync } from 'child_process';
import { existsSync, realpathSync, readFileSync, statSync } from 'fs';
import WebSocket from 'ws';

// A detached process still belongs to its parent's systemd service cgroup.
// A transient user scope lets engines and terminal bridges survive a platform restart.
const userScopeArgs = ['--user', '--scope', '--quiet', '--'];
let scopeEnvironment: NodeJS.ProcessEnv | false | undefined;

export function durableProcessCommand(
  command: string,
  args: string[],
): {command: string; args: string[]; scoped: boolean; env?: NodeJS.ProcessEnv} {
  if (scopeEnvironment === undefined) {
    scopeEnvironment = false;
    if (process.platform === 'linux') {
      try {
        const cgroup = readFileSync('/proc/self/cgroup', 'utf8');
        if (/\.service(?:\/|$)/m.test(cgroup)) {
          // A system service with User= does not inherit the user's login environment.
          const env = process.env.XDG_RUNTIME_DIR || process.env.DBUS_SESSION_BUS_ADDRESS
            ? {} : {XDG_RUNTIME_DIR: `/run/user/${process.getuid!()}`};
          const probe = spawnSync('systemd-run', [...userScopeArgs, '/bin/true'], {
            stdio: 'ignore',
            timeout: 3000,
            env: {...process.env, ...env},
          });
          if (probe.status === 0) scopeEnvironment = env;
        }
      } catch { /* Hosts without a user manager keep the detached launcher. */ }
    }
  }
  return scopeEnvironment
    ? {command: 'systemd-run', args: [...userScopeArgs, command, ...args], scoped: true, env: scopeEnvironment}
    : {command, args, scoped: false};
}

export function resolveUnixSocketPath(path: string): string | null {
  if (!existsSync(path)) return null;
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** A hint for read-only inspection. Never use a remembered PID for
 * signalling or adoption. Reject stale PID reuse and other users' processes. */
export function matchesEngineProcess(pid:number|undefined,socket:string,provider?:string) {
  if(process.platform!=='linux'||!pid||!Number.isSafeInteger(pid)||pid<=0)return false;
  try{
    const path='/proc/'+pid;
    if(statSync(path).uid!==process.getuid?.())return false;
    const args=readFileSync(path+'/cmdline','utf8').split('\0');
    const listen=args.indexOf('--listen');
    if(!args.includes('app-server')||listen<0||args[listen+1]!=='unix://'+socket)return false;
    return !provider||args.some(arg=>arg.includes('model_providers.'+provider+'.')||arg==='model_provider="'+provider+'"');
  }catch{return false;}
}

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === 'EPERM';
  }
}

function processGroupId(pid: number): number | null {
  const result = spawnSync('ps', ['-p', String(pid), '-o', 'pgid='], { encoding: 'utf8' });
  const group = Number(result.stdout?.trim());
  return Number.isInteger(group) && group > 0 ? group : null;
}

function signalProcess(pid: number, signal: NodeJS.Signals): void {
  const group = processGroupId(pid);
  if (group === pid) {
    try { process.kill(-pid, signal); } catch { /* process group already exited */ }
  }
  try { process.kill(pid, signal); } catch { /* process already exited */ }
}

async function waitForExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (processAlive(pid) && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return !processAlive(pid);
}

/**
 * Codex app-server owns a managed-daemon control socket outside the requested
 * `--listen` path. Terminating only the PID can unlink the public socket while
 * leaving the process group and control socket alive. The next Engine then
 * fails to start with "control socket is already in use".
 */
export async function terminateDetachedProcess(
  pid: number,
  label: string,
  timeoutMs = 2_500,
): Promise<void> {
  if (!processAlive(pid)) return;
  signalProcess(pid, 'SIGTERM');
  if (await waitForExit(pid, timeoutMs)) return;
  signalProcess(pid, 'SIGKILL');
  if (await waitForExit(pid, 2_000)) return;
  throw Object.assign(
    Error(`${label} 进程 ${pid} 未能退出，已停止启动新 Engine`),
    { statusCode: 409 },
  );
}

function socketReady(socket: string): Promise<boolean> {
  return new Promise(resolve => {
    const ws = new WebSocket(`ws+unix://${socket}:/`, { handshakeTimeout: 1000 });
    ws.once('open', () => {
      ws.close();
      resolve(true);
    });
    ws.once('error', () => resolve(false));
  });
}

export async function waitForSocketReady(socket: string, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await socketReady(socket)) return true;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return false;
}

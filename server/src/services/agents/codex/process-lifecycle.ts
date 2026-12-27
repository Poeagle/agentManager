import { execFile } from 'child_process';
import { existsSync, realpathSync, readFileSync, statSync } from 'fs';
import WebSocket from 'ws';

// A detached process still belongs to its parent's systemd service cgroup.
// A transient user scope lets engines and terminal bridges survive a platform restart.
const userScopeArgs = ['--user', '--scope', '--quiet', '--'];
let scopeProbe: Promise<NodeJS.ProcessEnv | false> | undefined;

// Discard stderr and never log command output, which may contain process arguments.
export function inspectProcess(command:string, args:string[], env?:NodeJS.ProcessEnv):Promise<string|null> {
  return new Promise(resolve => {
    execFile(command,args,{encoding:'utf8',timeout:3000,maxBuffer:4*1024*1024,env},(error,out)=>{
      resolve(error ? null : out);
    });
  });
}

export async function socketPid(socket:string):Promise<number|null> {
  const resolved=resolveUnixSocketPath(socket);
  if(!resolved)return null;
  const output=await inspectProcess('lsof',['-nP','-Fp',resolved]);
  const pid=Number(output?.match(/^p(\d+)$/m)?.[1]);
  return Number.isSafeInteger(pid)&&pid>0?pid:null;
}

async function probeScope():Promise<NodeJS.ProcessEnv|false> {
  if(process.platform!=='linux')return false;
  try {
    if(!/\.service(?:\/|$)/m.test(readFileSync('/proc/self/cgroup','utf8')))return false;
    const env:NodeJS.ProcessEnv=process.env.XDG_RUNTIME_DIR||process.env.DBUS_SESSION_BUS_ADDRESS
      ? {} : {XDG_RUNTIME_DIR: `/run/user/${process.getuid!()}`};
    const output=await inspectProcess('systemd-run',[...userScopeArgs,'/bin/true'],{...process.env,...env});
    if(output!==null)return env;
  } catch { /* Detached launch on hosts without a user manager. */ }
  return false;
}

export async function durableProcessCommand(
  command: string,
  args: string[],
): Promise<{command: string; args: string[]; scoped: boolean; env?: NodeJS.ProcessEnv}> {
  const scopeEnvironment=await (scopeProbe??=probeScope());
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

async function processGroupId(pid: number): Promise<number | null> {
  const result = await inspectProcess('ps', ['-p', String(pid), '-o', 'pgid=']);
  const group = Number(result?.trim());
  return Number.isInteger(group) && group > 0 ? group : null;
}

async function signalProcess(pid: number, signal: NodeJS.Signals): Promise<void> {
  const group = await processGroupId(pid);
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
  await signalProcess(pid, 'SIGTERM');
  if (await waitForExit(pid, timeoutMs)) return;
  await signalProcess(pid, 'SIGKILL');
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

import { execFile } from 'child_process';
import { readFileSync } from 'fs';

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

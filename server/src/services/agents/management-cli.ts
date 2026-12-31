import { execFile } from 'child_process';
import { access, lstat, stat } from 'fs/promises';
import { constants } from 'fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'path';
import { config } from '../../config.js';

export const managedBin = () => resolve(dirname(config.dbPath), 'managed-tools', 'bin');

export function toolPath() {
  return [...new Set([managedBin(), ...(process.env.PATH || '').split(delimiter).filter(Boolean)])].join(delimiter);
}

export interface CliResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  code: number | null;
}

const REDACTIONS = [
  /(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi,
  /((?:api[_-]?key|token|secret|authorization|password)\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,}]+)/gi,
];

export function redactOutput(value: string): string {
  return REDACTIONS.reduce((text, pattern) => text.replace(pattern, '$1[REDACTED]'), value);
}

export async function findExecutable(command: string): Promise<string | null> {
  if (!/^[A-Za-z0-9._+-]+$/.test(command) && !isAbsolute(command)) return null;
  const candidates = isAbsolute(command)
    ? [command]
    : toolPath().split(delimiter).map(directory => join(directory, command));
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch { /* Try the next PATH entry. */ }
  }
  return null;
}

export async function pythonEnvironment(dir: string) {
  return (await lstat(join(dir, 'pyvenv.cfg')).catch(() => null))?.isFile() === true &&
    !!await findExecutable(join(dir, 'bin/python3'));
}

export function runCli(
  executable: string,
  args: string[],
  options: { timeout?: number; env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<CliResult> {
  return new Promise(resolve => {
    execFile(executable, args, {
      timeout: options.timeout ?? 8_000,
      maxBuffer: 1024 * 1024,
      env: options.env,
      cwd: options.cwd,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      const failure = error as NodeJS.ErrnoException & { code?: string | number } | null;
      resolve({
        ok: !error,
        stdout: redactOutput(String(stdout || '')).trim(),
        stderr: redactOutput(String(stderr || '')).trim(),
        code: typeof failure?.code === 'number' ? failure.code : error ? 1 : 0,
      });
    });
  });
}

type CliVersion={ok:boolean;version:string|null};
const versions=new Map<string,{until:number;result:Promise<CliVersion>}>();
/** Recheck binary identity on every inspection. Only cache successful
 * version probes, never authentication, diagnostics, or raw command output. */
export async function probeCliVersion(executable:string,args:string[],force=false):Promise<CliVersion>{
  const info=await stat(executable).catch(()=>null);
  const key=JSON.stringify([executable,args,info?.dev,info?.ino,info?.mtimeMs,info?.ctimeMs,info?.size]);
  const previous=versions.get(key);
  if(!force&&info&&previous&&previous.until>performance.now())return previous.result;
  const result=runCli(executable,args).then(({ok,stdout,stderr})=>({ok,version:firstVersion(stdout+'\n'+stderr)}));
  if(!info)return result;
  versions.set(key,{until:performance.now()+30_000,result});
  if(versions.size>32)versions.delete(versions.keys().next().value!);
  const value=await result;
  if((!value.ok||!value.version)&&versions.get(key)?.result===result)versions.delete(key);
  return value;
}

export function firstVersion(value: string): string | null {
  return value.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/)?.[0] ?? null;
}

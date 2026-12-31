import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { agentDescriptors, getAgent } from './registry.js';
import { findExecutable, managedBin, probeCliVersion } from './management-cli.js';
import { shellSingleQuote } from './shell.js';
import type { AgentDescriptor, AgentProgram } from './types.js';

type Release = { latestVersion: string | null; publishedAt: string | null };
type Installation = {
  status: 'installed' | 'missing' | 'error' | 'unsupported';
  version: string | null;
  detail?: string;
};
const unknownRelease: Release = { latestVersion: null, publishedAt: null };

async function registryData(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(6000), redirect: 'error' });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw Error('Registry unavailable');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > 1024 * 1024) throw Error('Registry response too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

async function release(program: AgentProgram): Promise<Release> {
  const name = encodeURIComponent(program.packageName);
  let version, date;
  if (program.registry === 'npm') {
    // The search projection includes the release timestamp without downloading every historical manifest.
    const data = await registryData(`https://registry.npmjs.org/-/v1/search?text=${name}&size=10`);
    const match = data.objects.find((item: { package?: { name?: string } }) => item.package?.name === program.packageName);
    version = match?.package.version;
    date = match?.package.date;
  } else {
    const data = await registryData(`https://pypi.org/pypi/${name}/json`);
    if (data.info?.name !== program.packageName) return unknownRelease;
    version = data.info.version;
    date = data.urls.map((file: { upload_time_iso_8601: string }) => file.upload_time_iso_8601).sort()[0];
  }
  if (typeof version !== 'string' || !/^[0-9][\w.+-]{0,79}$/.test(version)) return unknownRelease;
  const publishedAt = typeof date === 'string' && Number.isFinite(Date.parse(date)) ? new Date(date).toISOString() : null;
  return { latestVersion: version, publishedAt };
}

function installTarget(program: AgentProgram) {
  return program.registry === 'npm' ? join(managedBin(), program.binary) : program.environment();
}

async function inspect(program: AgentProgram): Promise<Installation> {
  const command = program.command();
  const executable = await findExecutable(command);
  if (executable) {
    const probe = await probeCliVersion(executable, ['--version'], true);
    if (!probe.ok) return { status: 'error', version: null, detail: '程序存在，版本检测失败' };
    return { status: 'installed', version: probe.version };
  }
  if (program.registry === 'npm' && command !== program.binary) {
    return { status: 'error', version: null, detail: '请检查自定义启动路径' };
  }
  const target = installTarget(program);
  const occupied = await lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (occupied) return { status: 'error', version: null, detail: '安装目录或入口已存在，请检查程序权限和完整性' };
  return { status: 'missing', version: null };
}

async function describe(agent: AgentDescriptor) {
  const program = getAgent(agent.id).management.program;
  if (!program) return { agent, status: 'unsupported', version: null, ...unknownRelease };
  const [local, latest] = await Promise.all([
    inspect(program).catch(() => ({ status: 'error', version: null, detail: '无法检测本机程序' })),
    release(program).catch(() => unknownRelease),
  ]);
  return { agent, ...local, ...latest, installVersion: program.registry === 'pypi' ? program.version : null };
}

let reading: Promise<Awaited<ReturnType<typeof describe>>[]> | undefined;
export function listAgentPrograms() {
  if (!reading) {
    const request = Promise.all(agentDescriptors().map(describe));
    reading = request.finally(() => { reading = undefined; });
  }
  return reading;
}

// Keep package lifecycle scripts away from the service's credentials and working directory.
function runInstaller(command: string, args: string[], cwd: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'HOME', 'LANG', 'TMPDIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy', 'NODE_EXTRA_CA_CERTS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise<void>((resolve, reject) => {
    const group = process.platform !== 'win32';
    const child = spawn(command, args, { cwd, env, detached: group, stdio: 'ignore' });
    const stop = () => {
      try {
        if (group && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch { /* Already exited. */ }
    };
    const timer = setTimeout(stop, 120_000);
    signal.addEventListener('abort', stop, { once: true });
    child.once('error', reject);
    child.once('close', code => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      if (code === 0) resolve();
      else reject(Error('Package installation failed'));
    });
  });
}

async function prepare(program: AgentProgram, dir: string, signal: AbortSignal) {
  const run = (command: string, args: string[]) => runInstaller(command, args, dir, signal);
  if (program.registry === 'pypi') {
    const spec = `${program.packageName}==${program.version}`;
    const python = join(dir, 'bin/python3');
    const uv = await findExecutable('uv');
    if (uv) {
      await run(uv, ['venv', '--python', '3.11', dir]);
      await run(uv, ['pip', 'install', '--python', python, spec]);
    } else {
      await run('python3', ['-m', 'venv', dir]);
      await run(python, ['-m', 'pip', 'install', '--no-input', spec]);
    }
    return join(dir, 'bin', basename(program.command()));
  }
  const packages = [`${program.packageName}@latest`];
  if (program.nodeMajor) packages.push(`node@${program.nodeMajor}`);
  await run('npm', ['install', '--prefix', dir, '--no-save', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org', ...packages]);
  const bin = join(dir, 'node_modules', '.bin');
  const entry = join(bin, program.binary);
  if (!program.nodeMajor) return entry;
  const wrapper = join(dir, program.binary);
  await writeFile(wrapper, `#!/bin/sh\nexec ${shellSingleQuote(join(bin, 'node'))} ${shellSingleQuote(entry)} "$@"\n`, { mode: 0o700 });
  return wrapper;
}

async function install(program: AgentProgram, signal: AbortSignal) {
  const current = await inspect(program);
  if (current.status === 'installed') return current;
  if (current.status !== 'missing') throw Object.assign(Error(current.detail), { statusCode: 409 });
  const target = installTarget(program);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const parent = program.registry === 'npm' ? dirname(managedBin()) : dirname(target);
  const dir = await mkdtemp(join(parent, 'program-'));
  try {
    const executable = await prepare(program, dir, signal);
    const result = await probeCliVersion(executable, ['--version'], true);
    if (!result.ok || !result.version) throw Error('Installed program failed verification');
    if (program.registry === 'pypi' && result.version !== program.version) throw Error('Unexpected package version');
    signal.throwIfAborted();
    // Publish only a verified entry. A concurrent external installation wins without being overwritten.
    await symlink(program.registry === 'npm' ? executable : dir, target);
    return { status: 'installed', version: result.version };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

const installing = new Map<string, ReturnType<typeof install>>();
export function installAgentProgram(id: string, signal: AbortSignal) {
  const pending = installing.get(id);
  if (pending) return pending;
  const program = getAgent(id).management.program;
  if (!program) throw Object.assign(Error('此 Agent 不支持安装'), { statusCode: 409 });
  const task = install(program, signal).finally(() => installing.delete(id));
  installing.set(id, task);
  return task;
}

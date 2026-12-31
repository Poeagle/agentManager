import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readlink, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { lt, valid } from 'semver';
import { programsInUse, withUnusedProgram } from './program-usage.js';
import { agentDescriptors, getAgent } from './registry.js';
import { findExecutable, managedBin, probeCliVersion, pythonEnvironment } from './management-cli.js';
import { shellSingleQuote } from './shell.js';
import type { AgentDescriptor, AgentProgram } from './types.js';

type Release = { latestVersion: string | null; publishedAt: string | null };
type Source =
  | { scope: 'managed'; dir: string; link: string }
  | { scope: 'global' | 'local' | 'environment'; dir: string };
export const programActions = { install: '安装', update: '更新', uninstall: '卸载' } as const;
type ProgramAction = keyof typeof programActions;
type ProgramJob = {
  id: string;
  agentId: string;
  action: ProgramAction;
  stage: 'queued' | 'checking' | 'applying' | 'verifying';
  state: 'running' | 'failed' | 'succeeded';
  startedAt: number;
  finishedAt?: number;
  version?: string | null;
  error?: string;
};
type Installation = {
  source?: Source;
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

function conflict(message: string): never {
  throw Object.assign(Error(message), { statusCode: 409 });
}

// Match the original installer layout exactly. Never derive a recursive deletion
// path from the resolved executable, which can point anywhere on the host.
async function managedSource(program: AgentProgram, target: string): Promise<Source | undefined> {
  const link = await readlink(target).catch(() => null);
  if (!link) return;
  const parent = program.registry === 'pypi' ? dirname(target) : dirname(managedBin());
  let dir = link;
  if (program.registry === 'npm') {
    const suffix = program.nodeMajor ? program.binary : join('node_modules', '.bin', program.binary);
    if (!link.endsWith('/' + suffix)) return;
    dir = link.slice(0, -suffix.length - 1);
  }
  if (dirname(dir) === parent && /^program-[a-zA-Z0-9]{6}$/.test(basename(dir)) &&
      (await lstat(dir)).isDirectory()) return { scope: 'managed', dir, link };
}

async function sourceOf(program: AgentProgram, executable: string): Promise<Source | undefined> {
  const target = installTarget(program);
  // A custom environment belongs to the user, never to the package installer.
  if (program.registry === 'pypi' && program.executable && executable !== program.executable.defaultCommand()) return;
  if (program.registry === 'pypi' || executable === target) {
    const managed = await managedSource(program, target);
    if (managed) return managed;
  }
  if (program.registry === 'pypi') {
    return await pythonEnvironment(target) ? { scope: 'environment', dir: target } : undefined;
  }
  if (program.command() !== program.binary || basename(dirname(executable)) !== 'bin') return;
  const local = executable === target;
  const dir = dirname(dirname(executable));
  const root = join(dir, local ? 'node_modules' : 'lib/node_modules', program.packageName);
  const manifest = join(root, 'package.json');
  if (!(await lstat(executable)).isSymbolicLink() || !(await lstat(root)).isDirectory() ||
      (await lstat(manifest)).size > 256 * 1024) return;
  const pkg = JSON.parse(await readFile(manifest, 'utf8'));
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.[program.binary];
  if (pkg.name !== program.packageName || typeof bin !== 'string' || !resolve(root, bin).startsWith(root + '/')) return;
  if (await realpath(executable) !== await realpath(join(root, bin))) return;
  return { scope: local ? 'local' : 'global', dir };
}

function newer(version: string | null, latest: string | null) {
  return !!(version && latest && valid(version) && valid(latest) && lt(version, latest));
}

async function inspect(program: AgentProgram): Promise<Installation> {
  const command = program.command();
  const executable = await findExecutable(command);
  if (executable) {
    const probe = await probeCliVersion(executable, ['--version'], true);
    if (!probe.ok) return { status: 'error', version: null, detail: '程序存在，版本检测失败' };
    const source = await sourceOf(program, executable).catch(() => undefined);
    return { status: 'installed', version: probe.version, source };
  }
  const defaultCommand = program.registry === 'npm' ? program.binary : program.executable?.defaultCommand();
  if (defaultCommand && command !== defaultCommand) {
    return { status: 'error', version: null, detail: '请检查自定义启动路径' };
  }
  const target = installTarget(program);
  const occupied = await lstat(target).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (occupied && program.registry === 'pypi' && await pythonEnvironment(target)) {
    return { status: 'missing', version: null, source: { scope: 'environment', dir: target } };
  }
  if (occupied) return { status: 'error', version: null, detail: '安装目录或入口已存在，请检查程序权限和完整性' };
  return { status: 'missing', version: null };
}

async function describe(agent: AgentDescriptor) {
  const program = getAgent(agent.id).management.program;
  if (!program) return { agent, status: 'unsupported', version: null, scope: null, canUpdate: false, ...unknownRelease };
  const [local, latest] = await Promise.all([
    inspect(program).catch((): Installation => ({ status: 'error', version: null, detail: '无法检测本机程序' })),
    release(program).catch(() => unknownRelease),
  ]);
  const { source, ...state } = local;
  const executable = program.executable && { defaultCommand: program.executable.defaultCommand(), hint: program.executable.hint };
  return { agent, executable, ...state, ...latest, scope: source?.scope ?? null,
    canUpdate: !!source && newer(state.version, latest.latestVersion),
    installVersion: program.registry === 'pypi' ? program.version : null };
}

let reading: Promise<Awaited<ReturnType<typeof describe>>[]> | undefined;
export async function listAgentPrograms() {
  if (!reading) {
    const request = Promise.all(agentDescriptors().map(describe)).finally(() => {
      if (reading === request) reading = undefined;
    });
    reading = request;
  }
  const rows = await reading;
  const inUse = programsInUse();
  return rows.map(row => ({ ...row, inUse: inUse.has(row.agent.id) }));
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

async function prepare(program: AgentProgram, dir: string, signal: AbortSignal, version: string | null) {
  const run = (command: string, args: string[]) => runInstaller(command, args, dir, signal);
  if (program.registry === 'pypi') {
    const spec = `${program.packageName}==${version}`;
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
  const packages = [`${program.packageName}@${version ?? 'latest'}`];
  if (program.nodeMajor) packages.push(`node@${program.nodeMajor}`);
  await run('npm', ['install', '--prefix', dir, '--no-save', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org', ...packages]);
  const bin = join(dir, 'node_modules', '.bin');
  const entry = join(bin, program.binary);
  if (!program.nodeMajor) return entry;
  const wrapper = join(dir, program.binary);
  await writeFile(wrapper, `#!/bin/sh\nexec ${shellSingleQuote(join(bin, 'node'))} ${shellSingleQuote(entry)} "$@"\n`, { mode: 0o700 });
  return wrapper;
}

async function publish(program: AgentProgram, job: ProgramJob, signal: AbortSignal, version: string | null,
  previous?: Extract<Source, { scope: 'managed' }>) {
  const target = installTarget(program);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const parent = program.registry === 'npm' ? dirname(managedBin()) : dirname(target);
  const dir = await mkdtemp(join(parent, 'program-'));
  let installedVersion: string;
  try {
    const executable = await prepare(program, dir, signal, version);
    job.stage = 'verifying';
    const result = await probeCliVersion(executable, ['--version'], true);
    if (!result.ok || !result.version || (version && result.version !== version)) throw Error('Unexpected package version');
    signal.throwIfAborted();
    const link = program.registry === 'npm' ? executable : dir;
    if (previous) {
      const replacement = join(dir, '.publish');
      await symlink(link, replacement);
      if (await readlink(target) !== previous.link) conflict('程序入口已变更，请刷新');
      await rename(replacement, target);
    } else {
      await symlink(link, target);
    }
    installedVersion = result.version;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  if (previous) await rm(previous.dir, { recursive: true, force: true });
  return { status: 'installed', version: installedVersion };
}

async function changePackage(program: AgentProgram, job: ProgramJob, source: Source, version: string | null, signal: AbortSignal) {
  if (source.scope === 'managed') {
    if (version) return publish(program, job, signal, version, source);
    const target = installTarget(program);
    if (await readlink(target) !== source.link) conflict('程序入口已变更，请刷新');
    await unlink(target);
    await rm(source.dir, { recursive: true, force: true });
  } else if (source.scope === 'environment') {
    const python = join(source.dir, 'bin/python3');
    const uv = await findExecutable('uv');
    const args = uv ? ['pip', version ? 'install' : 'uninstall', '--python', python]
      : ['-m', 'pip', ...(version ? ['install', '--no-input'] : ['uninstall', '-y'])];
    args.push(version ? `${program.packageName}==${version}` : program.packageName);
    await runInstaller(uv ?? python, args, source.dir, signal);
  } else {
    const args = [version ? 'install' : 'uninstall'];
    if (source.scope === 'global') args.push('--global');
    args.push('--prefix', source.dir, '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org',
      version ? `${program.packageName}@${version}` : program.packageName);
    await runInstaller('npm', args, source.dir, signal);
    if (!version && source.scope === 'local') {
      const target = installTarget(program);
      if (!await findExecutable(target)) await unlink(target);
    }
  }
  job.stage = 'verifying';
  const result = await inspect(program);
  const expectedStatus = version ? 'installed' : 'missing';
  if (result.status !== expectedStatus || result.version !== version) throw Error('Package verification failed');
  return { status: result.status, version: result.version };
}

async function change(job: ProgramJob, program: AgentProgram, scope: string | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  job.stage = 'checking';
  const { agentId, action } = job;
  const latest = action === 'update' ? await release(program).catch(() => unknownRelease) : null;
  const current = await inspect(program);
  signal.throwIfAborted();
  const source = current.source;
  if (action === 'install') {
    if (current.status === 'installed') return { status: current.status, version: current.version };
    if (current.status !== 'missing') conflict(current.detail ?? '安装路径冲突');
    job.stage = 'applying';
    const version = program.registry === 'pypi' ? program.version : null;
    return source ? changePackage(program, job, source, version, signal) : publish(program, job, signal, version);
  }
  if (current.status !== 'installed' || !source || scope !== source.scope) conflict('安装来源无法确认或已变更，请刷新');
  if (action === 'uninstall') {
    return withUnusedProgram(agentId, () => {
      job.stage = 'applying';
      return changePackage(program, job, source, null, signal);
    });
  }
  const latestVersion = latest?.latestVersion;
  if (!latestVersion || !newer(current.version, latestVersion)) conflict('没有可确认的更高版本，请刷新');
  job.stage = 'applying';
  return changePackage(program, job, source, latestVersion, signal);
}

function snapshot({ startedAt, finishedAt, ...job }: ProgramJob) {
  return { ...job, elapsedMs: Math.max(0, (finishedAt ?? Date.now()) - startedAt) };
}

export function programFailure(action: ProgramAction, error: unknown) {
  if ((error as { statusCode?: number })?.statusCode === 409) return (error as Error).message;
  return `${programActions[action]}或验证失败，请刷新并检查网络、安装工具和目录权限`;
}

export function createProgramOperations() {
  const closing = new AbortController();
  // One slot per registered program. A reconnect can recover the latest result for five minutes.
  const operations = new Map<string, { job: ProgramJob; scope?: string; task: ReturnType<typeof change> }>();

  function start(agentId: string, action: ProgramAction, scope?: string) {
    closing.signal.throwIfAborted();
    const existing = operations.get(agentId);
    if (existing?.job.state === 'running') {
      if (existing.job.action !== action || scope !== existing.scope) conflict('此程序正在执行其他操作，请稍后刷新');
      return { job: snapshot(existing.job), task: existing.task };
    }
    const program = getAgent(agentId).management.program;
    if (!program) conflict('此 Agent 不支持程序管理');
    const job: ProgramJob = { id: randomUUID(), agentId, action, state: 'running', stage: 'queued', startedAt: Date.now() };
    // npm mutates a shared dependency tree. Recheck versions and usage after earlier writes settle.
    const writers = scope === 'global' || scope === 'local'
      ? [...operations.values()].filter(item => item.scope === scope && item.job.state === 'running') : [];
    const execute = async () => {
      try {
        if (writers.length) await Promise.allSettled(writers.map(item => item.task));
        const result = await change(job, program, scope, closing.signal);
        job.state = 'succeeded';
        job.version = result.version;
        return result;
      } catch (error) {
        job.state = 'failed';
        job.error = programFailure(action, error);
        throw error;
      } finally {
        job.finishedAt = Date.now();
        reading = undefined;
      }
    };
    const task = execute();
    operations.set(agentId, { job, scope, task });
    return { job: snapshot(job), task };
  }

  function progress() {
    const cutoff = Date.now() - 300_000;
    return [...operations.values()].filter(({ job }) => !job.finishedAt || job.finishedAt > cutoff)
      .map(({ job }) => snapshot(job));
  }

  async function close() {
    closing.abort();
    await Promise.allSettled([...operations.values()].map(item => item.task));
  }
  function commandChanged() {
    reading = undefined;
  }
  return { start, progress, close, commandChanged };
}

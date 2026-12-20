import { spawn } from 'node:child_process';
import { constants, tmpdir } from 'node:os';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const playwright = 'node_modules/@playwright/test/cli.js';

function run(command, args, cwd, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: 'inherit' });
    let interrupted;
    const interrupt = signal => {
      if (interrupted) return;
      interrupted = signal;
      // Playwright uses SIGINT to stop the test and tear down its web servers.
      child.kill('SIGINT');
    };
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', interrupt);
    const dispose = () => {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    };
    child.once('error', error => {
      dispose();
      reject(error);
    });
    child.once('close', (status, signal) => {
      dispose();
      const termination = interrupted || signal;
      resolve(termination ? 128 + constants.signals[termination] : status);
    });
  });
}

export async function runE2e(args, { directory = root, execute = run } = {}) {
  const npm = process.env.npm_execpath;
  const install = cwd => npm
    ? execute(process.execPath, [npm, 'ci', '--include=dev'], cwd)
    : execute(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['ci', '--include=dev'], cwd);

  const listOnly = args.includes('--list') || args.includes('--help') || args.includes('-h');
  const dashboardModules = join(directory, 'dashboard', 'node_modules');
  if (!listOnly && existsSync(dashboardModules)) {
    const resolved = relative(realpathSync(directory), realpathSync(dashboardModules));
    if (resolved === '..' || resolved.startsWith('..' + sep) || isAbsolute(resolved)) {
      throw new Error('dashboard/node_modules resolves outside the worktree. '
        + 'If it is a symlink you created, remove only the link, then run '
        + 'npm --prefix dashboard ci --include=dev from this worktree. See docs/testing.md.');
    }
  }
  const required = [['', playwright]];
  if (!listOnly) required.push(['server','node_modules/tsx/dist/cli.mjs'], ['dashboard','node_modules/vite/bin/vite.js']);
  for (const [workspace, entry] of required) {
    const cwd = join(directory, workspace);
    if (existsSync(join(cwd, entry))) continue;
    const status = await install(cwd);
    if (status) return status;
    if (!existsSync(join(cwd, entry))) throw new Error(`Installation did not provide ${join(cwd, entry)}`);
  }

  const cli = join(directory, playwright);
  if (!listOnly) {
    const status = await execute(process.execPath, [cli, 'install', 'chromium'], directory);
    if (status) return status;
  }
  const testArgs = [cli, 'test', ...args];
  if (listOnly) return execute(process.execPath, testArgs, directory);
  const cleanupDir = mkdtempSync(join(tmpdir(), 'oa-e2e-cleanup-'));
  try {
    const status = await execute(process.execPath, testArgs, directory, {
      ...process.env, E2E_CLEANUP_DIR: cleanupDir,
    });
    const pending = readdirSync(cleanupDir);
    if (pending.length) {
      console.error('Incomplete E2E cleanup:', pending.join(', '));
      return status || 1;
    }
    return status;
  } finally {
    rmSync(cleanupDir, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.exitCode = await runE2e(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

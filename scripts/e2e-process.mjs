import { execFileSync, fork } from 'node:child_process';
import { unlinkSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';

function groupExists(pid) {
  const groups = execFileSync('ps', ['-A', '-o', 'pgid='], { encoding: 'utf8', timeout: 800 });
  return groups.trim().split(/\s+/).includes(String(pid));
}

export async function finishGroup(pid, kill = process.kill, exists = groupExists) {
  try {
    kill(-pid, 'SIGKILL');
  } catch (error) {
    if (error.code === 'ESRCH') return;
    // Darwin can report EPERM after the last group member has exited.
    if (error.code !== 'EPERM') throw error;
    // An exiting helper may still be listed briefly after the worker closes.
    for (const wait of [0, 50, 150, 300]) {
      if (wait) await delay(wait);
      if (!exists(pid)) return;
    }
    throw error;
  }
}

export function superviseE2eProcess(entry, args) {
  const isolatedGroup = process.platform !== 'win32';
  // Playwright ignores webServer exit codes during teardown. Leave a receipt
  // pending until both the worker and the supervisor have exited cleanly.
  if (isolatedGroup && process.env.E2E_CLEANUP_DIR) {
    const pending = join(process.env.E2E_CLEANUP_DIR, `supervisor-${process.pid}`);
    writeFileSync(pending, entry);
    process.once('exit', code => {
      if (code === 0) unlinkSync(pending);
    });
  }
  // Playwright signals the full webServer group. Let Node shut down before
  // it loses any subprocesses it still needs, such as esbuild or a PTY worker.
  const worker = fork(entry, args, {
    detached: isolatedGroup,
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  });
  let deadline;
  async function cleanGroup() {
    try {
      await finishGroup(worker.pid);
    } catch (error) {
      console.error(`Unable to clean E2E group ${worker.pid}`, error);
      process.exitCode = 1;
    }
  }
  function stop() {
    if (deadline) return;
    worker.kill('SIGTERM');
    deadline = setTimeout(() => {
      if (isolatedGroup && worker.pid) void cleanGroup();
      else worker.kill('SIGKILL');
    }, 6_000);
    deadline.unref();
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  worker.once('error', error => {
    console.error(error);
    process.exitCode = 1;
  });
  worker.once('close', (status, signal) => {
    clearTimeout(deadline);
    if (isolatedGroup && worker.pid) void cleanGroup();
    process.exitCode ||= status ?? (signal ? 1 : 0);
  });
}

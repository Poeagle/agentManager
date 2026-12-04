import { fork } from 'node:child_process';

export function superviseE2eProcess(entry, args) {
  const isolatedGroup = process.platform !== 'win32';
  // Playwright signals the full webServer group. Let Node shut down before
  // it loses any subprocesses it still needs, such as esbuild or a PTY worker.
  const worker = fork(entry, args, {
    detached: isolatedGroup,
    stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
  });
  let deadline;
  function finishGroup() {
    if (!isolatedGroup || !worker.pid) return;
    try { process.kill(-worker.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  function stop() {
    if (deadline) return;
    worker.kill('SIGTERM');
    deadline = setTimeout(() => {
      if (isolatedGroup) finishGroup();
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
    finishGroup();
    process.exitCode = status ?? (signal ? 1 : process.exitCode);
  });
}

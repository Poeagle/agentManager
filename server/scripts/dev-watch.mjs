import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createSourceRevision } from './dev-source.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sourceRevision = createSourceRevision(root);
let child, launched, stopping, shuttingDown;
let previous = sourceRevision();
let scanFailed = false;

function launch(revision) {
  launched = revision;
  shuttingDown = false;
  const server = fork('src/index.ts', {
    cwd: root,
    execArgv: ['--import', 'tsx'],
    env: { ...process.env, AGENTMANAGER_DEV_REVISION: revision },
  });
  child = server;
  server.on('message', message => {
    if (message !== 'dev:draining') return;
    shuttingDown = true;
    console.log('[dev] Reload accepted by backend PID ' + server.pid);
  });
  server.on('error', error => console.error('[dev] Backend process error:', error.message));
  server.once('exit', (code, signal) => {
    child = undefined;
    if (shuttingDown) launched = undefined;
    console.log('[dev] Backend PID ' + server.pid + ' exited (' + (signal ?? code) + ')');
    if (stopping) process.exitCode = code ?? 0;
  });
  console.log('[dev] Starting backend PID ' + server.pid + ' at ' + revision.slice(0, 12));
}
function scan() {
  let current;
  try {
    current = sourceRevision();
    scanFailed = false;
  } catch (error) {
    // A checkout can remove a directory between readdir and stat. Scan it again.
    if (!scanFailed && error.code !== 'ENOENT') console.error('[dev] Cannot scan backend sources:', error.message);
    scanFailed = true;
    return;
  }
  // Require two consistent scans before launching a process from the checkout.
  const stable = current === previous;
  previous = current;
  if (!stable || current === launched || stopping) return;
  if (!child) launch(current);
  else if (!shuttingDown && child.connected) child.send('dev:reload', () => {});
}
function stop(signal) {
  if (stopping) return;
  stopping = true;
  clearInterval(timer);
  child?.kill(signal);
}

launch(previous);
const timer = setInterval(scan, 1_000);
process.once('SIGINT', () => stop('SIGINT'));
process.once('SIGTERM', () => stop('SIGTERM'));

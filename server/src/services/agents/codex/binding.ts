import { performance } from 'node:perf_hooks';
import { getDb } from '../../../db/index.js';
import { codexBindingFile, ingestCodexSessionBinding } from './identity.js';
import { createCodexWorker } from './worker.js';

export { codexBindingFile as codexBindingPath };

/** Pick up exact bindings written by SessionStart just before a crash/reboot. */
export function ingestAllCodexSessionBindings(): void {
  const unbound = getDb().prepare(`
    SELECT id FROM sessions WHERE cli_type = 'codex' AND codex_session_id IS NULL
      AND claude_session_id IS NULL AND native_session_id IS NULL
  `).all() as { id: string }[];
  for (const { id } of unbound) {
    if (/^[A-Za-z0-9_-]{6,64}$/.test(id)) ingestCodexSessionBinding(id);
  }
}

export async function recoverLegacyCodexBindings(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  const worker = createCodexWorker('legacy-binding-worker', {
    // Leave tabs created by this API process to normal identity capture.
    startedBefore: Math.floor(performance.timeOrigin / 1000),
  }, 128);
  await new Promise<void>((resolve, reject) => {
    const stop = () => { void worker.terminate(); };
    let failure: Error | undefined;
    signal.addEventListener('abort', stop, { once: true });
    worker.once('error', error => { failure = error; });
    worker.once('exit', code => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted || code === 0) resolve();
      else reject(failure ?? new Error(`Codex legacy binding worker exited with code ${code}`));
    });
  });
}

/** Poll briefly after launch so the mapping reaches SQLite immediately. */
export function watchCodexSessionBinding(sessionId: string, attempts = 150): void {
  if (ingestCodexSessionBinding(sessionId) || attempts <= 0) return;
  const timer = setTimeout(() => watchCodexSessionBinding(sessionId, attempts - 1), 200);
  timer.unref();
}

import { collectAccountStatus, initAccountStatus, stopAccountStatus } from './account-status.js';
import { initAccountUsage } from './account-usage.js';
import { allCodexEnvironments } from './environments.js';
import { runUsageJob, stopUsageJobs } from './usage-collection-jobs.js';

const interval = 300_000;
let timer: ReturnType<typeof setTimeout> | undefined;
let active: Promise<void> | undefined;
let controller: AbortController | undefined;

/** One clock owns both acquisitions. Quota handoffs share the main process
 * connection, while SQLite scans, CSV publication and archival run off-thread. */
export function startAccountUsage(afterCollection?: (signal: AbortSignal) => Promise<void>) {
  if (controller) return;
  initAccountUsage();
  initAccountStatus();
  const signal = (controller = new AbortController()).signal;
  const tick = () => {
    const started = Date.now();
    active = (async () => {
      try {
        const environments = allCodexEnvironments();
        for (const { id, enabled } of environments) {
          if (signal.aborted) return;
          if (!enabled) {
            await runUsageJob({ kind: 'publish-pending', account: id });
            continue;
          }
          const acquisitions = await Promise.allSettled([
            collectAccountStatus(id, new Date().toISOString()),
            runUsageJob({ kind: 'collect', account: id }),
          ]);
          if (acquisitions.some(result => result.status === 'rejected')) continue;
          if (signal.aborted) return;
          await runUsageJob({ kind: 'publish', account: id });
        }
        for (const { id, enabled } of environments) {
          if (signal.aborted) return;
          if (enabled) await runUsageJob({ kind: 'backfill', account: id });
        }
        if (!signal.aborted) await afterCollection?.(signal);
      } catch {
        // Retry on the next cycle without overlapping the current one.
      } finally {
        if (!signal.aborted) timer = setTimeout(tick, Math.max(1_000, interval - (Date.now() - started))).unref();
      }
    })();
  };
  timer = setTimeout(tick, 1_000).unref();
}

export async function stopAccountUsage(): Promise<void> {
  controller?.abort();
  clearTimeout(timer);
  await Promise.all([stopUsageJobs(), stopAccountStatus(), active]);
  controller = undefined;
  active = undefined;
}

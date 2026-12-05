import { collectAccountStatus, initAccountStatus, stopAccountStatus } from './account-status.js';
import { initAccountUsage } from './account-usage.js';
import { allCodexEnvironments } from './environments.js';
import { runUsageJob, stopUsageJobs } from './usage-collection-jobs.js';

const interval = 300_000;
let controller: AbortController | undefined;
let stopCollections: (() => Promise<void>) | undefined;

function scheduleCollection(signal: AbortSignal, collect: () => Promise<void>) {
  let active: Promise<void> | undefined;
  const tick = () => {
    const started = Date.now();
    active = collect().catch(() => {
      // Retry on the next cycle without overlapping the current one.
    }).finally(() => {
      if (!signal.aborted) timer = setTimeout(tick, Math.max(1_000, interval - (Date.now() - started))).unref();
    });
  };
  let timer = setTimeout(tick, 1_000).unref();
  return async () => {
    clearTimeout(timer);
    await active;
  };
}

export function startAccountUsage(afterCollection?: (signal: AbortSignal) => Promise<void>) {
  if (controller) return;
  initAccountUsage();
  initAccountStatus();
  const signal = (controller = new AbortController()).signal;
  // Large history scans and report generation must not delay quota samples.
  const stopQuota = scheduleCollection(signal, async () => {
    for (const { id, enabled, kind } of allCodexEnvironments()) {
      if (signal.aborted) return;
      if (enabled && kind !== 'provider') await collectAccountStatus(id).catch(() => {});
    }
  });
  const stopUsage = scheduleCollection(signal, async () => {
    const environments = allCodexEnvironments();
    for (const { id, enabled } of environments) {
      if (signal.aborted) return;
      if (!enabled) {
        await runUsageJob({ kind: 'publish-pending', account: id });
        continue;
      }
      try {
        await runUsageJob({ kind: 'collect', account: id });
      } catch {
        continue;
      }
      if (signal.aborted) return;
      await runUsageJob({ kind: 'publish', account: id });
    }
    for (const { id, enabled } of environments) {
      if (signal.aborted) return;
      if (enabled) await runUsageJob({ kind: 'backfill', account: id });
    }
    if (!signal.aborted) await afterCollection?.(signal);
  });
  stopCollections = async () => {
    await Promise.all([stopQuota(), stopUsage()]);
  };
}

export async function stopAccountUsage(): Promise<void> {
  controller?.abort();
  await Promise.all([stopCollections?.(), stopUsageJobs(), stopAccountStatus()]);
  controller = undefined;
  stopCollections = undefined;
}

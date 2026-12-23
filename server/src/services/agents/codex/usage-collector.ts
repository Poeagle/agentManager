import { collectAccountStatus, initAccountStatus, stopAccountStatus } from './account-status.js';
import { initAccountUsage } from './account-usage.js';
import { refreshCodexLaunchCatalogs } from './controls.js';
import { allCodexEnvironments } from './environments.js';
import { runUsageJob, stopUsageJobs } from './usage-collection-jobs.js';

const interval = 300_000;
let controller: AbortController | undefined;
let stopCollections: (() => Promise<void>) | undefined;

function scheduleCollection(signal: AbortSignal, collect: () => Promise<void | boolean>) {
  let active: Promise<void> | undefined;
  const tick = () => {
    const started = Date.now();
    let more = false;
    active = collect().then(result => { more = result === true; }).catch(() => {
      // Retry on the next cycle without overlapping the current one.
    }).finally(() => {
      if (!signal.aborted) timer = setTimeout(tick, more ? 1_000 : Math.max(1_000, interval - (Date.now() - started))).unref();
    });
  };
  let timer = setTimeout(tick, 1_000).unref();
  return async () => {
    clearTimeout(timer);
    await active;
  };
}

export function startAccountUsage(afterCollection?: (signal: AbortSignal) => Promise<void>, inventory?: (signal:AbortSignal)=>Promise<Record<string,{limited:boolean}>>) {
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
  const stopCatalog = scheduleCollection(signal, () => refreshCodexLaunchCatalogs(signal));
  // Finish a bounded inventory pass between collection ticks. Waiting a full
  // interval per page leaves unopened children hours behind on large histories.
  const stopInventory = inventory && scheduleCollection(signal, async () =>
    Object.values(await inventory(signal)).some(sweep => sweep.limited));
  const stopUsage = scheduleCollection(signal, async () => {
    const environments = allCodexEnvironments();
    for (const { id, enabled } of environments) {
      if (signal.aborted) return;
      if (!enabled) {
        await runUsageJob({ kind: 'publish-pending', account: id }).catch(() => {});
        continue;
      }
      try {
        await runUsageJob({ kind: 'collect', account: id });
      } catch {
        continue;
      }
      if (signal.aborted) return;
      await runUsageJob({ kind: 'publish', account: id }).catch(() => {});
    }
    for (const { id, enabled } of environments) {
      if (signal.aborted) return;
      if (enabled) await runUsageJob({ kind: 'backfill', account: id }).catch(() => {});
    }
    if (!signal.aborted) await afterCollection?.(signal);
  });
  stopCollections = async () => {
    await Promise.all([stopQuota(), stopUsage(), stopInventory?.(), stopCatalog()]);
  };
}

export async function stopAccountUsage(): Promise<void> {
  controller?.abort();
  await Promise.all([stopCollections?.(), stopUsageJobs(), stopAccountStatus()]);
  controller = undefined;
  stopCollections = undefined;
}

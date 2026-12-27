import {setTimeout as wait} from 'node:timers/promises';
import {restoreUsageArchive} from './usage-archive.js';
import { collectAccountStatus, notifyAccountStatus, initAccountStatus, stopAccountStatus } from './account-status.js';
import { initAccountUsage } from './account-usage.js';
import { refreshCodexLaunchCatalogs } from './controls.js';
import { allCodexEnvironments } from './environments.js';
import { runUsageJob, stopUsageJobs } from './usage-collection-jobs.js';

const maintenanceInterval = 300_000;
const collectionInterval = 60_000;
let controller: AbortController | undefined;
let stopCollections: (() => Promise<void>) | undefined;

function scheduleCollection(signal: AbortSignal, collect: () => Promise<void | boolean>, interval = maintenanceInterval, firstDelay = 1_000) {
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
  let timer = setTimeout(tick, firstDelay).unref();
  return async () => {
    clearTimeout(timer);
    await active;
  };
}

async function restoreBeforeScanning(signal:AbortSignal) {
  for(let attempt=1;!signal.aborted;attempt++){
    try {
      await restoreUsageArchive(signal);
      return !signal.aborted;
    } catch(error) {
      console.warn('Account usage index unavailable',{attempt,code:(error as NodeJS.ErrnoException).code??'RESTORE_FAILED'});
      if(attempt===4)return false;
      await wait(30_000,undefined,{signal,ref:false}).catch(()=>{});
    }
  }
  return false;
}

export function startAccountUsage(afterCollection?: (signal: AbortSignal) => Promise<void>, inventory?: (signal:AbortSignal)=>Promise<Record<string,{limited:boolean}>>) {
  if (controller) return Promise.resolve(false);
  initAccountUsage();
  initAccountStatus();
  const signal = (controller = new AbortController()).signal;
  // Large history scans and report generation must not delay quota samples.
  const stopQuota = scheduleCollection(signal, async () => {
    // The update invalidates every visible quota card. Notify once after
    // the batch instead of refetching all cards for every account.
    const accounts = allCodexEnvironments().filter(e => e.enabled && e.kind !== 'provider');
    let changed = false;
    const markChanged = () => { changed = true; };
    const queue = accounts.values();
    const consume = async () => {
      while (!signal.aborted) {
        const next = queue.next();
        if (next.done) return;
        await collectAccountStatus(next.value.id, undefined, markChanged).catch(() => {});
      }
    };
    await Promise.all([consume(), consume()]);
    if (changed && !signal.aborted) notifyAccountStatus();
  }, collectionInterval);
  const stopCatalog = scheduleCollection(signal, () => refreshCodexLaunchCatalogs(signal));
  // Finish a bounded inventory pass between collection ticks. Waiting a full
  // interval per page leaves unopened children hours behind on large histories.
  const stopInventory = inventory && scheduleCollection(signal, async () =>
    Object.values(await inventory(signal)).some(sweep => sweep.limited));
  let nextMaintenance = 0;
  // Leave four seconds for the independent quota query before opening
  // the scan boundary. Slow quota reads do not block the usage worker.
  const beginScans = () => scheduleCollection(signal, async () => {
    const environments = allCodexEnvironments();
    const started = Date.now();
    const maintenanceDue = started >= nextMaintenance;
    if (maintenanceDue) nextMaintenance = started + maintenanceInterval;
    for (const { id, enabled } of environments) {
      if (signal.aborted) return;
      if (!enabled) {
        if (maintenanceDue) await runUsageJob({ kind: 'publish-pending', account: id }).catch(() => {});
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
    // Publish current shares before potentially expensive legacy history work.
    try {
      if (!signal.aborted) await afterCollection?.(signal);
    } finally {
      if (maintenanceDue) {
        for (const { id, enabled } of environments) {
          if (signal.aborted) break;
          if (enabled) await runUsageJob({ kind: 'backfill', account: id }).catch(() => {});
        }
      }
    }
  }, collectionInterval, 5_000);
  let stopUsage: (()=>Promise<void>)|undefined;
  const ready=restoreBeforeScanning(signal).then(restored=>{
    if(!restored||signal.aborted)return false;
    stopUsage=beginScans();
    return true;
  });
  stopCollections = async () => {
    await Promise.all([stopQuota(), ready, stopUsage?.(), stopInventory?.(), stopCatalog()]);
  };
  return ready;
}

export async function stopAccountUsage(): Promise<void> {
  controller?.abort();
  await Promise.all([stopCollections?.(), stopUsageJobs(), stopAccountStatus()]);
  controller = undefined;
  stopCollections = undefined;
}

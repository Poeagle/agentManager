import {setTimeout as wait} from 'node:timers/promises';
import {restoreUsageArchive} from './usage-archive.js';
import { collectAccountStatus, isGrokSubscription, notifyAccountStatus, initAccountStatus, stopAccountStatus } from './account-status.js';
import { initAccountUsage } from './account-usage.js';
import { refreshCodexLaunchCatalogs } from './controls.js';
import { allCodexEnvironments } from './environments.js';
import { runUsageJob, stopUsageJobs } from './usage-collection-jobs.js';

const maintenanceInterval = 300_000;
const collectionInterval = 60_000;
let controller: AbortController | undefined;
let stopCollections: (() => Promise<void>) | undefined;

function scheduleCollection(signal: AbortSignal, collect: () => Promise<void | boolean>, minuteOffsetMs?: 0 | 1_000) {
  // Recompute from wall time after each batch. An overrun skips occupied
  // slots without overlapping jobs or shifting future minute boundaries.
  let due = 0;
  const delay = (started?: number, more = false) => {
    const now = Date.now();
    if (minuteOffsetMs !== undefined) {
      due = now - now % collectionInterval + minuteOffsetMs;
      if (due < now || (due === now && started !== undefined)) due += collectionInterval;
      return due - now;
    }
    if (started === undefined || more) return 1_000;
    return Math.max(1_000, maintenanceInterval - (now - started));
  };
  let active: Promise<void> | undefined;
  const tick = () => {
    const started = Date.now();
    // Node timers can fire slightly early. Do not scan the previous
    // minute twice or take a quota reading before the boundary.
    if (started < due) {
      timer = setTimeout(tick, due - started).unref();
      return;
    }
    let more = false;
    active = collect().then(result => { more = result === true; }).catch(() => {
      // Retry on the next cycle without overlapping the current one.
    }).finally(() => {
      if (!signal.aborted) timer = setTimeout(tick, delay(started, more)).unref();
    });
  };
  let timer = setTimeout(tick, delay()).unref();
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

export type PublishedAccount={account:string;remaining:Promise<void>;persist?:()=>Promise<void>};

export function startAccountUsage(afterCollection?: (signal: AbortSignal, first?:PublishedAccount) => Promise<void>, inventory?: (signal:AbortSignal)=>Promise<Record<string,{limited:boolean}>>) {
  if (controller) return Promise.resolve(false);
  initAccountUsage();
  initAccountStatus();
  const signal = (controller = new AbortController()).signal;
  // Large history scans and report generation must not delay quota samples.
  const stopQuota = scheduleCollection(signal, async () => {
    // The update invalidates every visible quota card. Notify once after
    // the batch instead of refetching all cards for every account.
    const accounts = allCodexEnvironments().filter(e => e.enabled && (e.kind !== 'provider' || isGrokSubscription(e)));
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
  }, 0);
  const stopCatalog = scheduleCollection(signal, () => refreshCodexLaunchCatalogs(signal));
  // Finish a bounded inventory pass between collection ticks. Waiting a full
  // interval per page leaves unopened children hours behind on large histories.
  const stopInventory = inventory && scheduleCollection(signal, async () =>
    Object.values(await inventory(signal)).some(sweep => sweep.limited));
  let nextMaintenance = 0;
  // Start scanning at :01, independently of the :00 quota batch. Late
  // samples are reconciled once a scan covers their actual timestamp.
  const beginScans = () => scheduleCollection(signal, async () => {
    const environments = allCodexEnvironments();
    const minute = Math.floor(Date.now() / collectionInterval) * collectionInterval;
    const maintenanceDue = minute >= nextMaintenance;
    if (maintenanceDue) nextMaintenance = minute + maintenanceInterval;
    const prepared:string[]=[];
    let drain:Promise<void>|undefined;
    const startedAt=performance.now();
    const persist=()=>drain??=(async()=>{
      const ready=performance.now();
      for(const account of prepared){
        for(let attempt=0;attempt<3&&!signal.aborted;attempt++){
          try{await runUsageJob({kind:'persist',account});break;}
          catch(error){
            console.warn('Usage persistence failed',{attempt:attempt+1,code:(error as NodeJS.ErrnoException).code??'WRITE_FAILED'});
            if(attempt<2)await wait(250*(attempt+1),undefined,{signal,ref:false}).catch(()=>{});
          }
        }
      }
      console.info('Usage collection batch (ms)',JSON.stringify({accounts:prepared.length,
        ready:Math.round(ready-startedAt),persist:Math.round(performance.now()-ready)}));
    })();
    let release:(()=>void)|undefined,started:Promise<void>|undefined;
    try {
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
        try {
          await runUsageJob({ kind: afterCollection?'prepare':'publish', account: id });
          if(afterCollection)prepared.push(id);
        } catch { continue; }
        if (!started && afterCollection && !signal.aborted) {
          // Only the prepared account can be read while the writer advances.
          const remaining=new Promise<void>(resolve=>{release=resolve;});
          started=afterCollection(signal,{account:id,remaining,persist}).catch(()=>{});
        }
      }
    } finally {
      release?.();
    }
    // Publish current shares before potentially expensive legacy history work.
    try {
      if (!signal.aborted) await (started??afterCollection?.(signal));
    } finally {
      if(prepared.length)await persist();
      if (maintenanceDue) {
        for (const { id, enabled } of environments) {
          if (signal.aborted) break;
          if (enabled) await runUsageJob({ kind: 'backfill', account: id }).catch(() => {});
        }
      }
    }
  }, 1_000);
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

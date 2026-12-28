import {accountIndexState} from '../../../db/account-index.js';
import type { Worker } from 'node:worker_threads';
import type { collectAccountUsage } from './account-usage.js';
import { getDb } from '../../../db/index.js';
import { needsUsageHourBackfill } from './usage-storage.js';
import { createCodexWorker } from './worker.js';

export type UsageJob =
  | { kind: 'collect'; account: string; options?: Parameters<typeof collectAccountUsage>[1] }
  | { kind: 'prepare' | 'persist' | 'publish' | 'publish-pending' | 'backfill'; account: string };
export type UsageJobResult = { ok: true } | { ok: false; message: string; statusCode?: number };

type CollectionWorker = {
  child: Worker;
  exited: Promise<void>;
  finish?: (result: UsageJobResult) => void;
};
let worker: CollectionWorker | undefined;
let tail = Promise.resolve();
let outstanding = 0;
let stopping = false;
const unavailable = { ok: false, message: 'Codex 用量处理暂不可用，请稍后重试' } as const;

function startWorker(): CollectionWorker {
  const child = createCodexWorker('usage-collection-worker', {}, 768);
  const handle: CollectionWorker = {
    child,
    exited: new Promise<void>(resolve => {
      child.once('exit', () => {
        if (worker === handle) worker = undefined;
        handle.finish?.(unavailable);
        resolve();
      });
    }),
  };
  child.on('error', () => {}); // The exit event settles the in-flight job.
  child.on('message', (result: UsageJobResult) => handle.finish?.(result));
  worker = handle;
  return handle;
}

export function runUsageJob(job: UsageJob): Promise<void> {
  return tryRunUsageJob(job) ?? Promise.reject(new Error(unavailable.message));
}

export function tryRunUsageJob(job: UsageJob): Promise<void> | undefined {
  if (accountIndexState !== 'ready' || stopping || outstanding >= 32) return;
  outstanding++;
  const task = tail.then(async () => {
    if (stopping) throw new Error(unavailable.message);
    // Check after prior queued writes. The worker rechecks before any history read.
    if (job.kind === 'backfill' && !needsUsageHourBackfill(getDb(), job.account)) return;
    const handle = worker ?? startWorker();
    handle.child.ref();
    const result = await new Promise<UsageJobResult>(resolve => {
      handle.finish = resolve;
      handle.child.postMessage(job);
    }).finally(() => {
      handle.finish = undefined;
      handle.child.unref();
    });
    if (!result.ok) throw Object.assign(new Error(result.message), { statusCode: result.statusCode });
  }).finally(() => { outstanding--; });
  tail = task.catch(() => {});
  return task;
}

export async function stopUsageJobs(): Promise<void> {
  stopping = true;
  try {
    const handle = worker;
    if (handle) {
      handle.child.ref();
      handle.child.postMessage({ kind: 'stop' });
      await handle.exited;
    }
    await tail;
  } finally {
    stopping = false;
  }
}

import { parentPort, workerData } from 'node:worker_threads';
import { closeDb, openWorkerDatabase } from '../../../db/index.js';
import { backfillUsageHours, collectAccountUsage, refreshUsageRules, stopUsageScans } from './account-usage.js';
import { exportUsageCsv, usageCsvPending } from './usage-csv-export.js';
import type { UsageJob, UsageJobResult } from './usage-collection-jobs.js';

const port = parentPort!;
openWorkerDatabase(workerData.path, false);

let stopping = false;

async function run(job: UsageJob) {
  switch (job.kind) {
    case 'collect':
      await collectAccountUsage(job.account, job.options);
      break;
    case 'publish':
      await refreshUsageRules(job.account);
      if (!stopping) exportUsageCsv(job.account);
      break;
    case 'publish-pending':
      if (usageCsvPending(job.account)) exportUsageCsv(job.account);
      break;
    case 'backfill':
      await backfillUsageHours(job.account);
      break;
  }
}

let current: Promise<void> | undefined;
port.on('message', (job: UsageJob | { kind: 'stop' }) => {
  if (job.kind === 'stop') {
    stopping = true;
    void (async () => {
      await stopUsageScans();
      await current;
      closeDb();
      port.close();
    })();
    return;
  }
  current = run(job).then(
    () => port.postMessage({ ok: true } satisfies UsageJobResult),
    (error: unknown) => {
      const statusCode = (error as { statusCode?: number } | null)?.statusCode;
      const message = (statusCode === 409 || (job.kind === 'collect' && job.options?.nativeId)) && error instanceof Error
        ? error.message : 'Codex 用量处理失败';
      port.postMessage({ ok: false, message, statusCode } satisfies UsageJobResult);
    },
  );
});

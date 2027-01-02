import {publishUsageIntervals,pendingIntervals} from './usage-intervals.js';
import {registerApiSource} from '../api-keys.js';
import {importSubscriptionUsage} from './subscription-usage.js';
import {stopResidentScans} from './usage-scan-process.js';
import { parentPort, workerData } from 'node:worker_threads';
import {refreshStoredPricing} from '../model-pricing.js';
import {refreshDailyStatistics} from '../../../db/statistics-daily.js';
import { getDb, closeDb, openWorkerDatabase } from '../../../db/index.js';
import { backfillUsageHours, collectAccountUsage, refreshUsageRules, stopUsageScans } from './account-usage.js';
import type { UsageJob, UsageJobResult } from './usage-collection-jobs.js';

const port = parentPort!;
for(const agent of workerData.apiSourceAgents??[])registerApiSource(agent);
openWorkerDatabase(workerData.path, false);
port.once('close',()=>void stopResidentScans());
let stopping = false;

async function run(job: UsageJob) {
  if(job.kind==='publish-pending'||job.kind==='collect'&&!job.options){
    for(let i=0;i<4&&!stopping&&refreshDailyStatistics(getDb())===16;i++)
      await new Promise<void>(resolve=>setImmediate(resolve));
    if(stopping)return;
  }
  if(job.kind!=='collect'||job.options){
    refreshStoredPricing('codex');
    refreshStoredPricing('openai');
    refreshStoredPricing('xai');
  }
  switch (job.kind) {
    case 'collect':
      importSubscriptionUsage(job.account);
      await collectAccountUsage(job.account, job.options ?? {deferIntervals:true,resident:true});
      break;
    case 'publish':
      await refreshUsageRules(job.account,true);
      if (!stopping) publishUsageIntervals(job.account);
      break;
    case 'publish-pending':
      if (pendingIntervals(job.account)) publishUsageIntervals(job.account);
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
      await stopResidentScans();
      await current;
      closeDb();
      port.close();
    })();
    return;
  }
  current = run(job).then(
    () => {
      port.postMessage({ ok: true } satisfies UsageJobResult);
    },
    (error: unknown) => {
      const statusCode = (error as { statusCode?: number } | null)?.statusCode;
      const message = (statusCode === 409 || (job.kind === 'collect' && job.options?.nativeId)) && error instanceof Error
        ? error.message : 'Codex 用量处理失败';
      port.postMessage({ ok: false, message, statusCode } satisfies UsageJobResult);
    },
  );
});

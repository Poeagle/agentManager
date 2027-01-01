import {registerApiSource} from '../api-keys.js';
import {importSubscriptionUsage} from './subscription-usage.js';
import {accountIndex} from '../../../db/account-index.js';
import {stopResidentScans} from './usage-scan-process.js';
import {usageCodec} from './usage-csv.js';
import {flushUsageArchive} from './usage-archive.js';
import { parentPort, workerData } from 'node:worker_threads';
import {refreshStoredPricing} from '../model-pricing.js';
import {refreshDailyStatistics} from '../../../db/statistics-daily.js';
import { getDb, closeDb, openWorkerDatabase } from '../../../db/index.js';
import { backfillUsageHours, collectAccountUsage, refreshUsageRules, stopUsageScans } from './account-usage.js';
import { drainPreparedUsage, exportUsageCsv, persistUsageCsv, usageCsvPending } from './usage-csv-export.js';
import type { UsageJob, UsageJobResult } from './usage-collection-jobs.js';

const port = parentPort!;
for(const agent of workerData.apiSourceAgents??[])registerApiSource(agent);
openWorkerDatabase(workerData.path, false);
// Prepared closures belong to one writer. After worker loss the RAM
// ledger is still dirty and the next flush reconstructs the generation.
if(accountIndex(workerData.path))getDb().exec('DELETE FROM account_ram.report_preview WHERE body IS NOT NULL');

port.once('close',()=>void stopResidentScans());
let stopping = false;

async function run(job: UsageJob) {
  persistUsageCsv(job.account);
  if(job.kind==='persist'){
    // Also repairs a failed/aborted generation from the retained RAM ledger.
    flushUsageArchive(job.account);
    return;
  }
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
      await collectAccountUsage(job.account, job.options ?? {deferExport:true,resident:true});
      break;
    case 'prepare':
    case 'publish':
      await refreshUsageRules(job.account,true);
      if (!stopping) exportUsageCsv(job.account,{scheduled:true,defer:job.kind==='prepare'});
      break;
    case 'publish-pending':
      if (usageCsvPending(job.account)) exportUsageCsv(job.account);
      break;
    case 'backfill':
      await backfillUsageHours(job.account);
      break;
  }
  if(job.kind==='backfill'||job.kind==='collect'&&job.options?.nativeId||job.kind==='publish')flushUsageArchive(job.account);
}

let current: Promise<void> | undefined;
port.on('message', (job: UsageJob | { kind: 'stop' }) => {
  if (job.kind === 'stop') {
    stopping = true;
    void (async () => {
      await stopUsageScans();
      await stopResidentScans();
      await current;
      drainPreparedUsage();
      closeDb();
      port.close();
    })();
    return;
  }
  const started=performance.now();
  current = run(job).then(
    () => {
      if(job.kind==='prepare'||job.kind==='persist'||job.kind==='publish'||job.kind==='collect'&&!job.options)
        console.info('Usage job timing (ms)',job.kind,usageCodec,Math.round(performance.now()-started));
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

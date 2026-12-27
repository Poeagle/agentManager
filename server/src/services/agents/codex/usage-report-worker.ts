import { withMinuteProjection } from './usage-csv.js';
import { parentPort, workerData } from 'node:worker_threads';
import { closeDb, getDb, openWorkerDatabase } from '../../../db/index.js';
import { loadModelPricing } from '../model-pricing.js';
import { buildAccountUsageReports, cachedGroupUsage } from './account-usage.js';
import { buildRankingIndex } from './account-cycle.js';
import { getCodexEnvironment } from './environments.js';
import { cachedEngineBalance } from './engine-balance.js';
import { reportRules, rankingDay, type ReportResult, expandReport, packReport, reportSnapshotRowLimit, usageReportTarget, type ReportTarget } from './usage-reports.js';
import { openUsageReportCache, restoreContext } from './usage-report-cache.js';

const { path, targets } = workerData as { path:string; targets:ReportTarget[] };
let cache: ReturnType<typeof openUsageReportCache> | undefined;
try { cache = openUsageReportCache(path, targets); } catch { /* Reports can still be generated. */ }
openWorkerDatabase(path, true);
try {
  loadModelPricing();
  for (const target of targets) {
    try {
      const started=performance.now();
      const previous=target.group?undefined:cache?.read(target.key);
      let restored=0,usage=0,packed=0,ranked=0;
      // The identity and all SQLite inputs belong to the same read snapshot.
      const report = getDb().transaction(() => withMinuteProjection(() => {
        if (usageReportTarget(target.ids, target.group).key !== target.key) return undefined;
        const context=target.group?undefined:restoreContext(target.ids[0],reportRules());
        if(previous?.packed)expandReport(previous);
        restored=performance.now();
        const next:Omit<ReportResult,'bytes'>={
          key: target.key,
          generatedAt: new Date().toISOString(),
          ...(target.group ? {
            day: cachedGroupUsage(target.ids, 'day', false, {}, reportSnapshotRowLimit),
            hour: cachedGroupUsage(target.ids, 'hour', false, {}, reportSnapshotRowLimit),
          } : buildAccountUsageReports(target.ids[0], reportSnapshotRowLimit,previous)),
        };
        if(context&&next.day.initialized&&next.hour.initialized&&next.day.storage.kind==='csv'&&
           next.day.checked_at===next.hour.checked_at&&next.day.checked_at===context.checkpoint)
          next.restoreContext=context.digest;
        usage=performance.now();
        packReport(next);
        packed=performance.now();
        const id=target.ids[0];
        if(!target.group&&getCodexEnvironment(id).kind!=='provider'&&cachedEngineBalance(id).auth_mode!=='api'){
          const days=(next.periods?.day??[]).map(row=>rankingDay(next,row.date)).filter(day=>day!==undefined);
          next.hierarchy=buildRankingIndex(id,days,previous?.hierarchy);
        }
        ranked=performance.now();
        return next;
      }))();
      if (!report) {
        parentPort!.postMessage({ key: target.key });
        continue;
      }
      const body = JSON.stringify(report);
      const bytes = Buffer.byteLength(body);
      parentPort!.postMessage({ ...report, bytes });
      try { if(!target.group)cache?.write(report, body, bytes); } catch { /* Keep serving the in-memory report. */ }
      const finished=performance.now();
      if(finished-started>=500)console.info('Usage report timings (ms)',JSON.stringify({
        restore:Math.round(restored-started),usage:Math.round(usage-restored),pack:Math.round(packed-usage),
        ranking:Math.round(ranked-packed),publish:Math.round(finished-ranked),total:Math.round(finished-started),
        days:report.periods?.day?.length,reused:!!previous?.revisions,
      }));
    } catch(error) {
      console.warn('Usage snapshot unavailable',(error as NodeJS.ErrnoException).code??'BUILD_FAILED');
      parentPort!.postMessage({ key: target.key });
    }
  }
} finally {
  closeDb();
}

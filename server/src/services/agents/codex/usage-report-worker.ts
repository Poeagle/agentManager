import { parentPort, workerData } from 'node:worker_threads';
import { closeDb, getDb, openWorkerDatabase } from '../../../db/index.js';
import { loadModelPricing } from '../model-pricing.js';
import { buildAccountUsageReports, cachedGroupUsage } from './account-usage.js';
import { expandReport, packReport, reportSnapshotRowLimit, usageReportTarget, type ReportTarget } from './usage-reports.js';
import { openUsageReportCache } from './usage-report-cache.js';

const { path, targets, restoreKeys = [] } = workerData as { path: string; targets: ReportTarget[]; restoreKeys?: string[] };
let cache: ReturnType<typeof openUsageReportCache> | undefined;
try { cache = openUsageReportCache(path, targets); } catch { /* Reports can still be generated. */ }
for (const key of restoreKeys) {
  const saved = cache?.read(key);
  if (saved) parentPort!.postMessage({ ...saved, fromDisk: true });
}
openWorkerDatabase(path, true);
try {
  loadModelPricing();
  for (const target of targets) {
    try {
      const previous=target.group?undefined:cache?.read(target.key);
      if(previous?.packed)expandReport(previous);
      // The identity and all SQLite inputs belong to the same read snapshot.
      const report = getDb().transaction(() => {
        if (usageReportTarget(target.ids, target.group).key !== target.key) return undefined;
        return {
          key: target.key,
          generatedAt: new Date().toISOString(),
          ...(target.group ? {
            day: cachedGroupUsage(target.ids, 'day', false, {}, reportSnapshotRowLimit),
            hour: cachedGroupUsage(target.ids, 'hour', false, {}, reportSnapshotRowLimit),
          } : buildAccountUsageReports(target.ids[0], reportSnapshotRowLimit,previous)),
        };
      })();
      if (!report) {
        parentPort!.postMessage({ key: target.key });
        continue;
      }
      packReport(report);
      const body = JSON.stringify(report);
      const bytes = Buffer.byteLength(body);
      parentPort!.postMessage({ ...report, bytes });
      try { cache?.write(report, body, bytes); } catch { /* Keep serving the in-memory report. */ }
    } catch {
      parentPort!.postMessage({ key: target.key });
    }
  }
} finally {
  closeDb();
}

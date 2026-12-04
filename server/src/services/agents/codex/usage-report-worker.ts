import { parentPort, workerData } from 'node:worker_threads';
import { closeDb, getDb, openWorkerDatabase } from '../../../db/index.js';
import { loadModelPricing } from '../model-pricing.js';
import { buildAccountUsageReports, cachedGroupUsage } from './account-usage.js';
import { reportSnapshotRowLimit, usageReportTarget, type ReportTarget } from './usage-reports.js';

const { path, targets } = workerData as { path: string; targets: ReportTarget[] };
openWorkerDatabase(path, true);
try {
  loadModelPricing();
  for (const target of targets) {
    try {
      // The identity and all SQLite inputs belong to the same read snapshot.
      const report = getDb().transaction(() => {
        if (usageReportTarget(target.ids, target.group).key !== target.key) return undefined;
        return {
          key: target.key,
          generatedAt: new Date().toISOString(),
          ...(target.group ? {
            day: cachedGroupUsage(target.ids, 'day', false, {}, reportSnapshotRowLimit),
            hour: cachedGroupUsage(target.ids, 'hour', false, {}, reportSnapshotRowLimit),
          } : buildAccountUsageReports(target.ids[0], reportSnapshotRowLimit)),
        };
      })();
      parentPort!.postMessage(report ? { ...report, bytes: Buffer.byteLength(JSON.stringify(report)) } : { key: target.key });
    } catch {
      parentPort!.postMessage({ key: target.key });
    }
  }
} finally {
  closeDb();
}

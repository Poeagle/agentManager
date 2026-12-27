import {createHash} from 'node:crypto';
import { withMinuteProjection, dailyManifest } from './usage-csv.js';
import { usageRateVersion } from './usage-credits.js';
import { usageDay, usageTimezone } from './usage-time.js';
import { parentPort, workerData } from 'node:worker_threads';
import { closeDb, getDb, openWorkerDatabase } from '../../../db/index.js';
import { loadModelPricing } from '../model-pricing.js';
import { buildAccountUsageReports, cachedGroupUsage } from './account-usage.js';
import { buildRankingIndex } from './account-cycle.js';
import { getCodexEnvironment } from './environments.js';
import { cachedEngineBalance } from './engine-balance.js';
import { rankingDay, type ReportResult, expandReport, packReport, reportSnapshotRowLimit, usageReportTarget, type ReportTarget } from './usage-reports.js';
import { openUsageReportCache } from './usage-report-cache.js';

const { path, targets, restoreKeys = [], restoreOnly=false } = workerData as { path: string; targets: ReportTarget[]; restoreKeys?: string[]; restoreOnly?:boolean };
let cache: ReturnType<typeof openUsageReportCache> | undefined;
try { cache = openUsageReportCache(path, targets); } catch { /* Reports can still be generated. */ }
openWorkerDatabase(path, true);
try {
  loadModelPricing();
  // Validate a restart snapshot before exposing it to readers.
  const restore = new Set(restoreKeys);
  for (const target of targets) {
    try {
      const started=performance.now();
      const previous=target.group?undefined:cache?.read(target.key);
      if(restoreOnly&&!previous)continue;
      let restored=0,usage=0,packed=0,ranked=0;
      // The identity and all SQLite inputs belong to the same read snapshot.
      const report = getDb().transaction(() => withMinuteProjection(() => {
        if (usageReportTarget(target.ids, target.group).key !== target.key) return undefined;
        const context=target.group?undefined:restoreContext(target.ids[0]);
        if(previous&&restore.has(target.key)&&context&&previous.restoreContext===context.digest){
          parentPort!.postMessage({...previous,fromDisk:true});
        }
        if(restoreOnly)return undefined;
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
      if(restoreOnly)continue;
      if (!report) {
        parentPort!.postMessage({ key: target.key });
        continue;
      }
      const body = JSON.stringify(report);
      const bytes = Buffer.byteLength(body);
      parentPort!.postMessage({ ...report, bytes });
      try { if(!target.group)cache?.write(report, body, bytes); } catch { /* Keep serving the in-memory report. */ }
      const finished=performance.now();
      if(finished-started>=500||restore.has(target.key))console.info('Usage report timings (ms)',JSON.stringify({
        restore:Math.round(restored-started),usage:Math.round(usage-restored),pack:Math.round(packed-usage),
        ranking:Math.round(ranked-packed),publish:Math.round(finished-ranked),total:Math.round(finished-started),
        days:report.periods?.day?.length,reused:!!previous?.revisions,
      }));
    } catch(error) {
      if(restoreOnly)continue;
      console.warn('Usage snapshot unavailable',(error as NodeJS.ErrnoException).code??'BUILD_FAILED');
      parentPort!.postMessage({ key: target.key });
    }
  }
} finally {
  closeDb();
}

// Bind early display to the verified publication and its presentation rules.
// A mismatch may still seed the normal per-day validation, never the UI.
function restoreContext(account:string){
  try{
    const manifest=dailyManifest(account),zone=usageTimezone();
    if(!manifest||manifest.timezone!==zone)return;
    const db=getDb();
    const digest=createHash('sha256').update(JSON.stringify([manifest.digest,usageDay(Date.now(),zone),usageRateVersion(),
      process.env.AGENTMANAGER_TAB_STORAGE_DIR,
      db.prepare('SELECT id,name,path FROM projects ORDER BY id').all(),
      db.prepare('SELECT id,username FROM users ORDER BY id').all(),
    ])).digest('hex');
    return {digest,checkpoint:manifest.checkpoint};
  }catch{return undefined;}
}

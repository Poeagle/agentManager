import { usageCodec, withMinuteProjection } from './usage-csv.js';
import { parentPort, workerData } from 'node:worker_threads';
import { closeDb, getDb, openWorkerDatabase } from '../../../db/index.js';
import { loadModelPricing } from '../model-pricing.js';
import { buildAccountUsageReports, cachedGroupUsage } from './account-usage.js';
import { buildRankingIndex } from './account-cycle.js';
import { getCodexEnvironment } from './environments.js';
import { cachedEngineBalance } from './engine-balance.js';
import { reportTransfer, reportRules, rankingDays, type ReportResult, expandReport, packReport, reportSnapshotRowLimit, usageReportTarget, type ReportTarget } from './usage-reports.js';
import { serializeReport, openUsageReportCache, restoreContext } from './usage-report-cache.js';

const { path, targets } = workerData as { path:string; targets:ReportTarget[] };
const port = parentPort!;
// Only keep the inputs of the next incremental merge, with a separate
// budget for expanded rows. Larger accounts still use the verified file.
const warm = new Map<string,ReportResult>();
const warmLimit = 48 * 1024 * 1024;
async function build(targets:ReportTarget[]) {
  let cache: ReturnType<typeof openUsageReportCache> | undefined;
  try { cache = openUsageReportCache(path, targets); } catch { /* Reports can still be generated. */ }
  const retained = new Set(targets.map(target=>target.key));
  for (const key of warm.keys()) if (!retained.has(key)) warm.delete(key);
  const budget={remaining:8*1024*1024};
  let retainedBytes=0;
  loadModelPricing();
  // Keep only the encoded bodies until the last report is readable. Bound
  // the extra memory and flush in order even on unusually large deployments.
  const pending:{key:string;body:string;size:number}[]=[];
  let queuedBytes=0;
  const flush=()=>{
    for(const {key,body,size} of pending){
      try { cache?.write(key,body,size); }
      catch { console.warn('Usage restart snapshot write failed'); }
    }
    pending.length=0;
    queuedBytes=0;
  };
  const batchStarted=performance.now();
  let released=false;
  for (const target of targets) {
    if(target.waitForCollection&&!released){
      await new Promise<void>((resolve,reject)=>port.once('message',message=>
        message==='committed'?resolve():reject(Error('Invalid collection boundary'))));
      released=true;
    }
    try {
      const started=performance.now();
      const prior=warm.get(target.key);
      warm.delete(target.key);
      const previous=target.group?undefined:prior??cache?.read(target.key);
      let expanded: Pick<ReportResult,'day'|'hour'> | undefined;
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
        if(next.revisions)expanded={day:{...next.day},hour:{...next.hour}};
        packReport(next,prior,budget);
        packed=performance.now();
        const id=target.ids[0];
        if(!target.group&&getCodexEnvironment(id).kind!=='provider'&&cachedEngineBalance(id).auth_mode!=='api'){
          const days=rankingDays(next);
          next.hierarchy=buildRankingIndex(id,days,previous?.hierarchy);
        }
        ranked=performance.now();
        return next;
      }))();
      if (!report) {
        parentPort!.postMessage({ key: target.key });
        continue;
      }
      const {body,bytes}=serializeReport(report);
      port.postMessage(reportTransfer({ ...report, bytes },prior?.generatedAt===target.previousGeneration?prior:undefined,expanded));
      const transferred=performance.now();
      if(expanded && bytes+retainedBytes <= warmLimit){
        const size=bytes+Object.values(report.packed??{}).reduce((sum,part)=>sum+(part?.rawBytes??0),0);
        if(size+retainedBytes <= warmLimit){
          warm.set(target.key,{...expanded,key:target.key,generatedAt:report.generatedAt,
            revisions:report.revisions,hierarchy:report.hierarchy,bytes});
          retainedBytes+=size;
        }
      }
      if(cache&&!target.group&&(report.day.initialized||report.hour.initialized)){
        const size=Buffer.byteLength(body);
        pending.push({key:report.key,body,size});
        queuedBytes+=size;
        if(queuedBytes>=16*1024*1024)flush();
      }
      const finished=performance.now();
      if(finished-started>=100)console.info('Usage report timings (ms)',JSON.stringify({
        restore:Math.round(restored-started),usage:Math.round(usage-restored),pack:Math.round(packed-usage),
        engine:usageCodec,ranking:Math.round(ranked-packed),publish:Math.round(transferred-ranked),
        inlineCache:Math.round(finished-transferred),total:Math.round(finished-started),
        days:report.periods?.day?.length,reused:!!previous?.revisions,warm:!!prior,
      }));
    } catch(error) {
      console.warn('Usage snapshot unavailable',(error as NodeJS.ErrnoException).code??'BUILD_FAILED');
      parentPort!.postMessage({ key: target.key });
    }
  }
  const published=performance.now();
  flush();
  if(published-batchStarted>=100)console.info('Usage report batch (ms)',JSON.stringify({
    ready:Math.round(published-batchStarted),restartCache:Math.round(performance.now()-published),
  }));
  port.once('message',build);
  port.postMessage({done:true});
}

openWorkerDatabase(path,true);
port.once('close', closeDb);
void build(targets);

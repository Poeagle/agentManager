import {appendApiUsage} from './api-usage-report.js';
import {registerApiSource} from '../api-keys.js';
import { parentPort, workerData } from 'node:worker_threads';
import { closeDb, getDb, openWorkerDatabase } from '../../../db/index.js';
import { loadModelPricing } from '../model-pricing.js';
import { subscriptionReport } from './subscription-report.js';
import { usageStoredTimezone } from './usage-time-migration.js';
import { isGrokSubscription } from './account-status.js';
import { applyReportQuota, buildAccountUsageReports, cachedGroupUsage, unavailableUsage, usageIdentity } from './account-usage.js';
import { type RankingReceipt, applyProjectActivity, buildRankingIndex } from './account-cycle.js';
import { getCodexEnvironment } from './environments.js';
import { cachedEngineBalance } from './engine-balance.js';
import { reportTransfer, rankingDays, type ReportResult, expandReport, packReport, reportSnapshotRowLimit, usageReportTarget, type ReportTarget } from './usage-reports.js';
import { reportBytes } from './usage-report-cache.js';

const { path, targets } = workerData as { path:string; targets:ReportTarget[] };
const port = parentPort!;
// Only keep the inputs of the next incremental merge, with a separate
// budget for expanded rows. Larger accounts are rebuilt from SQLite.
const warm = new Map<string,ReportResult>();
const warmLimit = 48 * 1024 * 1024;
async function build(targets:ReportTarget[]) {
  const setupStarted=performance.now();
  const retained = new Set(targets.map(target=>target.key));
  for (const key of warm.keys()) if (!retained.has(key)) warm.delete(key);
  const budget={remaining:8*1024*1024};
  let retainedBytes=0;
  const pricesStarted=performance.now();
  loadModelPricing(true);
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
      const combined=target.group||target.ids.length>1;
      const previous=combined?undefined:prior;
      let expanded: Pick<ReportResult,'day'|'hour'> | undefined;
      const timings={historyMs:0};
      let restored=0,usage=0,packed=0,ranked=0;
      // The identity and all SQLite inputs belong to the same read snapshot.
      const report = getDb().transaction(() => {
        if (usageReportTarget(target.ids, target.group).key !== target.key) return undefined;
        const id=target.ids[0];
        const identity=combined?undefined:usageIdentity(getCodexEnvironment(id));
        // A stale native projection cannot authorize reuse, but independent API
        // receipts still belong to this route. Never mix in previous native rows.
        const source=combined?undefined:getDb().prepare('SELECT identity FROM codex_usage_sources WHERE account=?').pluck().get(id);
        const apiOnly=source!==undefined&&source!==identity;
        if(apiOnly&&getCodexEnvironment(id).kind!=='provider')return undefined;
        if(!apiOnly&&previous?.packed)expandReport(previous);
        restored=performance.now();
        const shared=apiOnly||identity===undefined?undefined:subscriptionReport(id,identity,
          usageStoredTimezone(id),getDb().prepare('SELECT checked_at FROM codex_usage_status WHERE account=?').pluck().get(id) as string|null,previous?.revisions?.subscription);
        const next:Omit<ReportResult,'bytes'>={
          key: target.key,
          generatedAt: new Date().toISOString(),
          ...(apiOnly ? {day:unavailableUsage(),hour:unavailableUsage()} : combined ? {
            day: cachedGroupUsage(target.ids, 'day', !target.group, {}, reportSnapshotRowLimit),
            hour: cachedGroupUsage(target.ids, 'hour', !target.group, {}, reportSnapshotRowLimit),
          } : buildAccountUsageReports(target.ids[0], reportSnapshotRowLimit,previous,shared)),
        };
        const recovered:Record<string,number>={};
        const gateway=!combined&&isGrokSubscription(getCodexEnvironment(id))?new Map<string,RankingReceipt[]>():undefined;
        next.partialHours=appendApiUsage(target.ids,next.day,next.hour,reportSnapshotRowLimit,recovered,gateway);
        if(gateway){
          // Subscription usage can arrive entirely through the gateway. Allocate
          // each period only after all routes have contributed their receipts.
          for(const report of [next.day,next.hour])if('quota_hours' in report)
            applyReportQuota(report,report===next.hour,report.rows.length>=reportSnapshotRowLimit);
        }
        if(Object.keys(recovered).length)next.recovered=recovered;
        if(apiOnly&&!next.day.initialized)return undefined;
        usage=performance.now();
        if(gateway||!combined&&getCodexEnvironment(id).kind!=='provider'&&cachedEngineBalance(id).auth_mode!=='api'){
          const days=rankingDays(next);
          const receipts=gateway?{receipts:(date:string)=>gateway.get(date)??[]}:shared;
          next.hierarchy=buildRankingIndex(id,days,gateway?undefined:previous?.hierarchy,timings,receipts);
          applyProjectActivity(next.hierarchy,next.day.rows,next.hour.rows);
        }
        ranked=performance.now();
        if(next.revisions)expanded={day:{...next.day},hour:{...next.hour}};
        packReport(next,prior,budget);
        packed=performance.now();
        return next;
      })();
      if (!report) {
        parentPort!.postMessage({ key: target.key });
        continue;
      }
      const bytes=reportBytes(report);
      port.postMessage(reportTransfer({ ...report, bytes },prior?.generatedAt===target.previousGeneration?prior:undefined,expanded));
      const transferred=performance.now();
      if(expanded && bytes+retainedBytes <= warmLimit){
        const size=bytes+Object.values(report.packed??{}).reduce((sum,part)=>sum+(part?.rawBytes??0),0);
        if(size+retainedBytes <= warmLimit){
          warm.set(target.key,{...expanded,key:target.key,generatedAt:report.generatedAt,
            revisions:report.revisions,hierarchy:report.hierarchy,periods:report.periods,rankBuckets:report.rankBuckets,bytes});
          retainedBytes+=size;
        }
      }
      const finished=performance.now();
      if(finished-started>=100)console.info('Usage report timings (ms)',JSON.stringify({
        restore:Math.round(restored-started),usage:Math.round(usage-restored),pack:Math.round(packed-ranked),
        history:Math.round(timings.historyMs),ranking:Math.round(ranked-usage),
        inlineCache:Math.round(finished-transferred),total:Math.round(finished-started),
        days:report.periods?.day?.length,reused:!!previous?.revisions,warm:!!prior,
      }));
    } catch(error) {
      console.warn('Usage snapshot unavailable',(error as NodeJS.ErrnoException).code??'BUILD_FAILED');
      parentPort!.postMessage({ key: target.key });
    }
  }
  const published=performance.now();
  if(published-batchStarted>=100)console.info('Usage report batch (ms)',JSON.stringify({
    setup:Math.round(pricesStarted-setupStarted),pricing:Math.round(batchStarted-pricesStarted),
    ready:Math.round(published-batchStarted),
  }));
  port.once('message',build);
  port.postMessage({done:true});
}

for(const agent of workerData.apiSourceAgents??[])registerApiSource(agent);
openWorkerDatabase(path,true);
port.once('close', closeDb);
void build(targets);

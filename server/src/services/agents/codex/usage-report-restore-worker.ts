import {parentPort,workerData} from 'node:worker_threads';
import {config} from '../../../config.js';
import {openUsageReportCache,restoreContext,type ReportRules} from './usage-report-cache.js';
import type {ReportTarget,ReportResult} from './usage-reports.js';

const {path,targets,rules}=workerData as {path:string;targets:ReportTarget[];rules:ReportRules};
config.dbPath=path;

function matches(id:string,saved:ReportResult){
  const active=restoreContext(id,rules);
  const cutoff=saved.day.checked_at;
  if(!active||!saved.restoreContext||!cutoff||saved.hour.checked_at!==cutoff)return false;
  if(active.digest===saved.restoreContext)return active.checkpoint===cutoff;
  // A minute scan may finish before its report. Only the immediately
  // preceding verified publication can bridge that short startup gap.
  const previous=restoreContext(id,rules,true);
  if(!previous||previous.checkpoint!==cutoff||!active.checkpoint||
     previous.day!==active.day||previous.source!==active.source||
     previous.digest!==saved.restoreContext)return false;
  const delay=Date.parse(active.checkpoint)-Date.parse(previous.checkpoint);
  return delay>0&&delay<=120_000;
}

const cache=openUsageReportCache(path,targets);
for(const target of targets){
  if(target.group)continue;
  const saved=cache.read(target.key);
  if(saved&&matches(target.ids[0],saved))parentPort!.postMessage({...saved,fromDisk:true});
}

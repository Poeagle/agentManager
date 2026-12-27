import {parentPort,workerData} from 'node:worker_threads';
import {getDb,openWorkerDatabase} from '../db/index.js';
import {agentContext} from './agents/index.js';
import {readTabUsageReport} from './session-statistics.js';
import {loadModelPricing} from './agents/model-pricing.js';
import * as reports from './agents/codex/usage-reports.js';
import {dailyAccess,readDailySnapshot} from './user-daily-usage.js';
import {readTabUsage} from './session-tab-usage.js';
import type {UsageRequest,UsageReply} from './usage-queries.js';

openWorkerDatabase(workerData.path,true);
const db=getDb();
// Only this read-only connection owns the last expensive aggregate. Any
// commit on any writer invalidates it, even a correction to an old receipt.
const revision=db.prepare('PRAGMA data_version').pluck();
let lastReport:{version:number;key:string;data:ReturnType<typeof readTabUsageReport>}|undefined;
let priceVersion:string|undefined;
const read=db.transaction(({id,query}:UsageRequest):UsageReply=>{
  if(query.kind==='report'){
    const version=revision.get() as number;
    if(lastReport && lastReport.version!==version)lastReport=undefined;
    const key=JSON.stringify(query);
    if(lastReport?.key===key)return {id,result:{kind:'report',data:lastReport.data}};
    const start=performance.now();
    const data=readTabUsageReport(agentContext(query.tab),query.params);
    if(query.params.view!=='interval' && data && performance.now()-start>=10 &&
       Buffer.byteLength(JSON.stringify(data))<=64*1024) lastReport={key,version,data};
    return {id,result:{kind:'report',data}};
  }
  if(query.kind==='tab')return {id,result:{kind:'tab',data:readTabUsage(query.tab)}};
  const {owner,timezone,options,quota}=query;
  if(priceVersion!==quota.priceVersion){
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_model_pricing'").get())loadModelPricing();
    priceVersion=quota.priceVersion;
  }
  const access=dailyAccess(owner,options);
  const data=readDailySnapshot(owner,timezone,options,reports,quota);
  return {id,result:{kind:'daily',access,data}};
});

parentPort!.on('message',(request:UsageRequest)=>{
  try { parentPort!.postMessage(read(request)); }
  catch(error){
    console.error('Usage query failed',request.query.kind,(error as NodeJS.ErrnoException).code);
    parentPort!.postMessage({id:request.id});
  }
});

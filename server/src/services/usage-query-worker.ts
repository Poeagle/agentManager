import {nativeBlocks,insightLimit} from './insight-cache.js';
import {readInsights} from './request-insights.js';
import {parentPort,workerData} from 'node:worker_threads';
import {getDb,openWorkerDatabase} from '../db/index.js';
import {agentContext} from './agents/index.js';
import {type ListUsageCache,prepareListUsage,readSessionListUsage,readTabUsageReport,tabReportRevision} from './session-statistics.js';
import {loadModelPricing} from './agents/model-pricing.js';
import {dailyLedger} from './agents/index.js';
const reports=await dailyLedger.reports();
import {dailyAccess,prepareDailyUsage,readDailySnapshot} from './user-daily-usage.js';
import {prepareTabUsage,readTabUsage} from './session-tab-usage.js';
import type {UsageRequest,UsageReply} from './usage-queries.js';

openWorkerDatabase(workerData.path,true);
const db=getDb();
// Compile the hot statements for this connection, without reading
// user data. Optional schema dependencies can be retried on demand.
try {
  if(workerData.lane==='daily')prepareDailyUsage(db);
  if(workerData.lane==='tab')prepareTabUsage(db);
  if(workerData.lane==='list')prepareListUsage(db);
} catch(error){
  console.warn('Usage precompile failed',workerData.lane,(error as NodeJS.ErrnoException).code);
}
// Worker-local only. Recheck source membership and receipt revisions inside
// each read transaction. Session access is checked separately on return.
const listUsage:ListUsageCache=new Map();
const reportsByQuery=new Map<string,{revision:string;data:ReturnType<typeof readTabUsageReport>}>();
let priceVersion:string|undefined;
// Yield between batches and release the read transaction before accepting another
// UI request. Warm-up cannot extend a WAL snapshot across the whole month.
let warming=false;
function warm(now:number){
  if(warming)return;
  warming=true;
  const day=86400000, start=now-31*day;
  let days=0, batches=0, changed=0, pending=true;
  const began=performance.now();
  function step(){
    try{
      const again=db.transaction(()=>{
        if(pending){
          const batch=nativeBlocks(db,start,now,insightLimit,true);
          changed+=batch.changed;
          pending=batch.more;
        }
        if(days<31){
          const until=now-days*day;
          dailyLedger.warmReceipts(db,until-day,until,insightLimit);
          days++;
        }
        return pending||days<31;
      })();
      if(again&&++batches<128){setImmediate(step);return;}
      console.info('Usage analysis refresh (ms)',Math.round(performance.now()-began),'sources',changed);
    }catch(error){console.warn('Usage analysis refresh failed',(error as Error).name);}
    warming=false;
  }
  setImmediate(step);
}
const read=db.transaction(({id,query}:UsageRequest):UsageReply=>{
  if(query.kind==='warm'){warm(query.now);return {id,result:{kind:'warm'}};}
  const version=query.kind==='daily'||query.kind==='insights'?query.quota?.priceVersion:undefined;
  if(version!==undefined&&priceVersion!==version){
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_model_pricing'").get())loadModelPricing();
    priceVersion=version;
  }
  if(query.kind==='insights')return {id,result:{kind:'insights',data:readInsights(query.params,{viewer:query.viewer,quota:query.quota,context:query.tab&&agentContext(query.tab)})}};
  if(query.kind==='report'){
    const context=agentContext(query.tab);
    const revision=query.params.view==='interval'?null:tabReportRevision(context);
    const key=revision&&JSON.stringify(query);
    if(key){
      const hit=reportsByQuery.get(key);
      if(hit){
        reportsByQuery.delete(key);
        if(hit.revision===revision){
          reportsByQuery.set(key,hit);
          return {id,result:{kind:'report',data:hit.data}};
        }
      }
    }
    const data=readTabUsageReport(context,query.params);
    if(key&&revision&&data&&key.length+revision.length<=16384&&Buffer.byteLength(JSON.stringify(data))<=64*1024){
      if(reportsByQuery.size>=16)reportsByQuery.delete(reportsByQuery.keys().next().value!);
      reportsByQuery.set(key,{revision,data});
    }
    return {id,result:{kind:'report',data}};
  }
  if(query.kind==='list')return {id,result:{kind:'list',data:readSessionListUsage(query.tabs,listUsage)}};
  if(query.kind==='tab')return {id,result:{kind:'tab',data:readTabUsage(query.tab)}};
  const {owner,timezone,options,quota}=query;
  const access=dailyAccess(owner,options);
  const data=readDailySnapshot(owner,timezone,options,reports,quota);
  return {id,result:{kind:'daily',access,data}};
});

parentPort!.on('message',(request:UsageRequest)=>{
  try {
    const reply=read(request);
    // Release the SQLite snapshot before serializing. A large nested report
    // crosses the worker boundary once, without cloning thousands of JS objects.
    if(request.query.kind==='insights' && (request.query.params.breakdowns || request.query.params.timeline) && reply.result?.kind==='insights')
      reply.result.data=JSON.stringify(reply.result.data);
    parentPort!.postMessage(reply);
  }
  catch(error){
    console.error('Usage query failed',request.query.kind,(error as NodeJS.ErrnoException).code);
    parentPort!.postMessage({id:request.id});
  }
});

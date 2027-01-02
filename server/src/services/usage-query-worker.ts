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
const read=db.transaction(({id,query}:UsageRequest):UsageReply=>{
  if(query.kind==='insights')return {id,result:{kind:'insights',data:readInsights(query.params,{viewer:query.viewer,context:query.tab&&agentContext(query.tab)})}};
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
  const version=query.quota.priceVersion;
  if(priceVersion!==version){
    if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_model_pricing'").get())loadModelPricing();
    priceVersion=version;
  }
  const {owner,timezone,options,quota}=query;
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

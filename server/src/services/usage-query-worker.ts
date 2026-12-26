import {parentPort,workerData} from 'node:worker_threads';
import {getDb,openWorkerDatabase} from '../db/index.js';
import './agents/index.js';
import {loadModelPricing} from './agents/model-pricing.js';
import * as reports from './agents/codex/usage-reports.js';
import {dailyAccess,readDailySnapshot} from './user-daily-usage.js';
import {readTabUsage} from './session-tab-usage.js';
import type {UsageRequest,UsageReply} from './usage-queries.js';

openWorkerDatabase(workerData.path,true);
const db=getDb();
let priceVersion:string|undefined;
const read=db.transaction(({id,query}:UsageRequest):UsageReply=>{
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

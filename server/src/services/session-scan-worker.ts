import {setTimeout as delay} from 'node:timers/promises';
import {hasStatisticsDatabase} from '../db/statistics-database.js';
import {type ScannerQuery} from './session-scanner.js';
import {listClaudeSessions} from './claude-history.js';
import {parentPort,workerData} from 'node:worker_threads';
import {getDb,openWorkerDatabase} from '../db/index.js';
import {canUseSessionEnvironment} from './agents/environment-access.js';
import {loadModelPricing} from './agents/model-pricing.js';
import {scanStatisticsFile,type ScanRequest,type ScanResult} from './session-statistics.js';

openWorkerDatabase(workerData.path,false);
const db=getDb();
// Keep the worker responsive while another connection holds the writer.
db.pragma('busy_timeout = 100');
// The platform checks both WALs every second. Keep an independent safety
// threshold if the checkpointer is unavailable without syncing every 4 MiB.
db.pragma('wal_autocheckpoint = 16384');
let pricing:string|undefined;

async function run({session,nativeId,projectPath,path,actor}:ScanRequest):Promise<ScanResult> {
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_model_pricing'").get()){
    const version=db.prepare('SELECT group_concat(catalog||latest ORDER BY catalog) FROM (SELECT catalog,max(valid_from) latest FROM agent_model_pricing GROUP BY catalog)').pluck().get() as string|null;
    if((version??'')!==pricing){
      loadModelPricing();
      pricing=version??'';
    }
  }
  return scanStatisticsFile({
    session,nativeId,projectPath,
    environmentAccess:actor?environment=>canUseSessionEnvironment({...session,agent_environment_id:environment},actor):undefined,
  },path,scheduleSlice);
}

// Each source gets one short transaction, then rejoins the back of the
// queue. A long backfill cannot monopolize the writer or interactive lookups.
const sharedWriter=!hasStatisticsDatabase(db);
let queue=Promise.resolve();
let lastYield=0;
function schedule<T>(fn:()=>Promise<T>){
  const result=queue.then(async()=>{
    // Legacy single-file installations need a lock-free window for the
    // foreground writer's SQLite busy handler to wake up between bursts.
    if(sharedWriter&&performance.now()-lastYield>=3){
      await delay(1);
      lastYield=performance.now();
    }
    return fn();
  });
  queue=result.then(()=>{},()=>{});
  return result;
}

// Retry only the idempotent statistics slice. SQLite has rolled the
// transaction back on BUSY. Release the queue while waiting and read the
// durable source checkpoint again on the next attempt.
async function scheduleSlice<T>(fn:()=>Promise<T>){
  const deadline=performance.now()+5000;
  for(let attempt=0;;attempt++){
    // On dedicated databases overlap bounded file reads. Synchronous
    // transactions still execute serially on this shard's one worker.
    try{return await (sharedWriter?schedule(fn):fn());}
    catch(error){
      const code=(error as NodeJS.ErrnoException).code;
      const wait=Math.min(500,20*2**attempt);
      if(!code?.match(/^SQLITE_BUSY(_|$)/)||attempt>=14||performance.now()+wait>deadline)throw error;
      await delay(wait);
    }
  }
}

parentPort!.on('message',async({id,query}:{id:number;query:ScannerQuery})=>{
  try {
    const result='archive' in query?{archive:await schedule(async()=>listClaudeSessions(query.archive))}:await run(query);
    parentPort!.postMessage({id,result});
  } catch(error){
    const code=(error as NodeJS.ErrnoException).code;
    parentPort!.postMessage({id,result:{bytes:0,more:false,error:code||'SCAN_FAILED'}});
  }
});

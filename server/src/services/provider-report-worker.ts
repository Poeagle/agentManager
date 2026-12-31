import {parentPort,workerData} from 'node:worker_threads';
import {getDb,openWorkerDatabase} from '../db/index.js';
import {readProviderUsage} from './provider-usage.js';

openWorkerDatabase(workerData.path,false);
parentPort!.on('message',({key,agent,owner,environments,query,granularity})=>{
  try{
    const usage=readProviderUsage(getDb(),agent,environments,granularity,query,owner);
    parentPort!.postMessage({key,body:JSON.stringify({usage})});
  }catch{parentPort!.postMessage({key});}
});

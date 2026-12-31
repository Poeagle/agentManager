import type {Worker} from 'node:worker_threads';
import {createServiceWorker} from './service-worker.js';
import type {ProviderQuery} from './provider-usage.js';

export function providerReports(agent:string){
  let worker:Worker|undefined,timer:NodeJS.Timeout|undefined;
  const pending=new Map<string,{promise:Promise<string>;resolve:(body:string)=>void;reject:(error:Error)=>void}>();
  function stop(){
    clearTimeout(timer);
    const active=worker;
    worker=undefined;
    for(const job of pending.values())job.reject(Object.assign(Error('报表生成中断'),{statusCode:503}));
    pending.clear();
    return active?.terminate();
  }
  function start(){
    const active=createServiceWorker(import.meta.url,'provider-report-worker',{},256);
    active.on('message',({key,body})=>{
      if(active!==worker)return;
      const job=pending.get(key);
      pending.delete(key);
      if(body)job?.resolve(body);
      else job?.reject(Error('报表生成失败'));
      if(!pending.size)timer=setTimeout(stop,60_000).unref();
    });
    const failed=()=>{if(active===worker)void stop();};
    active.once('error',failed);
    active.once('exit',failed);
    return active;
  }
  function read(owner:string,environments:string[],granularity:'day'|'hour',query:ProviderQuery){
    const key=JSON.stringify([owner,environments,granularity,query]);
    const hit=pending.get(key);
    if(hit)return hit.promise;
    if(pending.size>=64)throw Object.assign(Error('报表队列已满'),{statusCode:503});
    clearTimeout(timer);
    worker??=start();
    let resolve!:(body:string)=>void,reject!:(error:Error)=>void;
    const promise=new Promise<string>((success,failure)=>{resolve=success;reject=failure;});
    pending.set(key,{promise,resolve,reject});
    worker.postMessage({agent,owner,key,environments,granularity,query});
    return promise;
  }
  return {read,stop};
}

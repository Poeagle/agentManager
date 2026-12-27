import type { Worker } from 'node:worker_threads';
import { createServiceWorker } from './service-worker.js';
const unavailable=()=>Object.assign(new Error('Read temporarily unavailable'),{statusCode:503});

export function createServiceReader<Query,Result>(module:string,limit:number,data:Record<string,unknown>={}) {
  let worker:Worker|undefined;
  let sequence=0;
  const terminating=new Set<Promise<number>>();
  function terminate(reader:Worker){
    const done=reader.terminate();
    terminating.add(done);
    void done.then(()=>terminating.delete(done),()=>terminating.delete(done));
  }
  const pending=new Map<number,{resolve:(value:Result)=>void;reject:(error:Error)=>void;timer:NodeJS.Timeout}>();
  const shared=new Map<string,Promise<Result>>();

  function reset(reader:Worker) {
    if(worker!==reader)return;
    worker=undefined;
    for(const request of pending.values()){
      clearTimeout(request.timer);
      request.reject(unavailable());
    }
    pending.clear();
    shared.clear();
  }
  function open(){
    const reader=createServiceWorker(import.meta.url,module,data,limit);
    reader.on('message',({id,result}:{id:number;result?:Result})=>{
      const request=pending.get(id);
      if(!request)return;
      pending.delete(id);
      clearTimeout(request.timer);
      if(result)request.resolve(result);
      else request.reject(unavailable());
    });
    reader.once('error',error=>{
      console.error('Background reader failed',module,error.name);
      reset(reader);
    });
    reader.once('exit',()=>reset(reader));
    reader.unref();
    return reader;
  }
  function run(key:string,query:Query){
    const existing=shared.get(key);
    if(existing)return existing;
    if(pending.size>=32)throw unavailable();
    const reader=worker??=open();
    const id=++sequence;
    const result=new Promise<Result>((resolve,reject)=>{
      const timer=setTimeout(()=>{
        reset(reader);
        terminate(reader);
      },15000).unref();
      pending.set(id,{resolve,reject,timer});
      try { reader.postMessage({id,query}); }
      catch { clearTimeout(timer);pending.delete(id);reject(unavailable()); }
    }).finally(()=>{if(shared.get(key)===result)shared.delete(key);});
    shared.set(key,result);
    return result;
  }
  worker=open();
  return {run,async stop(){
    const reader=worker;
    if(reader){
      reset(reader);
      terminate(reader);
    }
    await Promise.allSettled(terminating);
  }};
}

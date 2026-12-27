import {workerScanner} from './history-scan.js';
import {parentPort} from 'node:worker_threads';
import {decodeHistoryTail,historyKey,type HistoryQuery} from './prompt-context.js';

type Request={id:number;query:HistoryQuery};
type Result=Awaited<ReturnType<typeof decodeHistoryTail>>;
// Never cache raw logs. Bound both retained summaries and simultaneous 128 MiB windows.
const scanner=workerScanner();
// This worker serializes requests. Reuse only the small window and wipe it
// before handoff. Larger windows stay request-local.
const scratch=Buffer.alloc(4*1024*1024);
const recent=new Map<string,string>();
async function read(query:HistoryQuery){
  const key=await historyKey(query);
  const cached=recent.get(key);
  if(cached)return JSON.parse(cached) as Result;
  const result=await decodeHistoryTail(query,scanner(query.filePath),scratch);
  // A short slice can retain the backing string for an entire log record.
  const summary=JSON.stringify(result);
  if(Buffer.byteLength(summary)<=64*1024 && key===await historyKey(query)){
    if(recent.size>=64)recent.delete(recent.keys().next().value!);
    recent.set(key,summary);
  }
  return result;
}

let queue=Promise.resolve();
parentPort!.on('message',({id,query}:Request)=>{
  queue=queue.then(async()=>{
    try{parentPort!.postMessage({id,result:await read(query)});}
    catch{parentPort!.postMessage({id});}
  });
});

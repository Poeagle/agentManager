import {runIndexTask,type IndexTask} from './history-index.js';
import {parentPort} from 'node:worker_threads';
import {decodeHistoryTail,historyKey,type HistoryQuery} from './prompt-context.js';

type Request={id:number;query:HistoryQuery|{index:IndexTask}};
type Result=Awaited<ReturnType<typeof decodeHistoryTail>>;
// Never cache raw logs. Bound both retained summaries and simultaneous 128 MiB windows.
// This worker serializes requests. Reuse only the small window and wipe it
// before handoff. Larger windows stay request-local.
const scratch=Buffer.alloc(4*1024*1024);
const recent=new Map<string,string>();
function remember(key:string,result:Result){
  // A short slice can retain the backing string for an entire log record.
  const summary=JSON.stringify(result);
  if(Buffer.byteLength(summary)>64*1024)return;
  if(recent.size>=64)recent.delete(recent.keys().next().value!);
  recent.set(key,summary);
}

async function read(query:HistoryQuery){
  const file={...query,rounds:undefined};
  const revision=await historyKey(file);
  const key=revision+':'+(query.rounds??'messages');
  const cached=recent.get(key);
  if(cached)return JSON.parse(cached) as Result;
  const other=revision+':'+(query.rounds===undefined?1:'messages');
  let companion:Result|undefined;
  const result=await decodeHistoryTail(query,scratch,recent.has(other)?undefined:value=>{companion=value;});
  if(revision===await historyKey(file)){
    if(companion)remember(other,companion);
    remember(key,result);
  }
  return result;
}

let queue=Promise.resolve();
parentPort!.on('message',({id,query}:Request)=>{
  if('index' in query){
    try{parentPort!.postMessage({id,result:{flags:runIndexTask(query.index)}});}
    catch{parentPort!.postMessage({id});}
    return;
  }
  queue=queue.then(async()=>{
    try{parentPort!.postMessage({id,result:await read(query)});}
    catch{parentPort!.postMessage({id});}
  });
});

import {getDb} from '../db/index.js';
import {statisticsIndex,statisticsSchemas} from '../db/statistics-database.js';
import {createServiceReader} from './service-reader.js';
import {getAgent,type ProjectConversation} from './agents/index.js';
import type {ScanRequest,ScanResult} from './session-statistics.js';

export type ScannerQuery=ScanRequest|{archive:string;agent:string};
type Reply=ScanResult|{archive:ProjectConversation[]};
const openScanner=()=>createServiceReader<ScannerQuery,Reply>('session-scan-worker',384);
type Lane={reader?:ReturnType<typeof openScanner>;running:number;waiting:Array<()=>void>};
let lanes:Lane[]=[];
export function startSessionStatistics(){
  if(lanes.length)throw Error('Session scanner already running');
  lanes=statisticsSchemas(getDb()).map(()=>({running:0,waiting:[]}));
  lanes[0].reader=openScanner();
}
export async function closeScanner(){
  const workers=lanes;
  lanes=[];
  await Promise.all(workers.map(l=>l.reader?.stop()));
}

// Bound the total queue, but a busy shard cannot consume another shard's
// slots. Only dispatched work uses the reader's execution timeout.
const nativeWrites=new Map<string,Promise<Reply>>();
export async function scanFacts(key:string,source:string,query:ScanRequest,local:()=>Promise<ScanResult>){
  if(!lanes.length)return local();
  const lane=lanes[statisticsIndex(source,lanes.length)];
  if(lane.running>=16){
    if(lane.waiting.length>=2048/lanes.length)throw Object.assign(Error('Session scanner busy'),{statusCode:503});
    await new Promise<void>(resolve=>lane.waiting.push(resolve));
  }else lane.running++;
  // Provider transfers can expose the same native request in two files.
  // Serialize these scans across shards so the second sees the first receipt.
  const native=JSON.stringify([query.session.agent_id,query.nativeId]);
  const prior=nativeWrites.get(native);
  const run=async()=>{
    if(prior)await prior.catch(()=>{});
    return (lane.reader??=openScanner()).run('facts:'+key,query);
  };
  const work=run();
  nativeWrites.set(native,work);
  try{
    const result=await work;
    if(!('more' in result))throw Error('Statistics unavailable');
    return result;
  }finally{
    if(nativeWrites.get(native)===work)nativeWrites.delete(native);
    const next=lane.waiting.shift();
    if(next)next();
    else lane.running--;
  }
}

export function projectConversations(agent:string,path:string){
  const list=getAgent(agent).history.listProject;
  if(!list)throw Object.assign(Error('当前引擎不支持项目原生历史'),{statusCode:409});
  return list(path);
}

export async function scanProjectHistory(agent:string,archive:string){
  const reader=lanes[0]?.reader;
  if(!reader)return projectConversations(agent,archive);
  const result=await reader.run('archive:'+agent+':'+archive,{agent,archive});
  if(!('archive' in result))throw Error('History unavailable');
  return result.archive;
}

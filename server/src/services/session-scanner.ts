import {createServiceReader} from './service-reader.js';
import {listClaudeSessions,type ClaudeHistoryItem} from './claude-history.js';
import type {ScanRequest,ScanResult} from './session-statistics.js';

export type ScannerQuery=ScanRequest|{archive:string};
type Reply=ScanResult|{archive:ClaudeHistoryItem[]};

const openScanner=()=>createServiceReader<ScannerQuery,Reply>('session-scan-worker',384);
let scanner:ReturnType<typeof openScanner>|undefined;
export function startSessionStatistics(){
  if(scanner)throw Error('Session scanner already running');
  scanner=openScanner();
}
export async function closeScanner(){
  const reader=scanner;
  scanner=undefined;
  await reader?.stop();
}

// Bound the backlog separately from work already sent to the worker.
// Reserve half the worker slots for interactive lookups. A queued source
// cannot time out and tear down other sources before it even starts.
const waiting:Array<()=>void>=[];
let running=0;
export async function scanFacts(key:string,query:ScanRequest,local:()=>Promise<ScanResult>){
  const reader=scanner;
  if(!reader)return local();
  if(running>=16){
    if(waiting.length>=2048)throw Object.assign(Error('Session scanner busy'),{statusCode:503});
    await new Promise<void>(resolve=>waiting.push(resolve));
  } else running++;
  try {
    const result=await reader.run('facts:'+key,query);
    if(!('more' in result))throw Error('Statistics unavailable');
    return result;
  } finally {
    const next=waiting.shift();
    if(next)next();
    else running--;
  }
}

export async function scanClaudeHistory(archive:string){
  if(!scanner)return listClaudeSessions(archive);
  const result=await scanner.run('archive:'+archive,{archive});
  if(!('archive' in result))throw Error('History unavailable');
  return result.archive;
}

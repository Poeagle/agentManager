import {createServiceReader} from './service-reader.js';
import {cliTypeFromArgv} from './session-identity.js';
import {procArgs,procTree} from './agents/process.js';
import {agentContext,getAgent} from './agents/index.js';
import {listClaudeSessions,type ClaudeHistoryItem} from './claude-history.js';
import type {ScanRequest,ScanResult} from './session-statistics.js';

type TerminalQuery={rootPid:number;sessionId?:string;projectPath?:string;previous?:{pid:number;cliType:string}};
type TerminalMatch={pid:number;cliType:string;nativeId?:string|null};
export type ScannerQuery=ScanRequest|TerminalQuery|{archive:string};
type Reply=ScanResult|{terminal:TerminalMatch|null}|{archive:ClaudeHistoryItem[]};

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

// Inspect argv inside the scanner. Neither command lines nor the environment
// of a terminal process are sent back to the HTTP server.
export async function inspectTerminal({rootPid,sessionId,projectPath,previous}:TerminalQuery):Promise<TerminalMatch|null>{
  for(const pid of procTree(rootPid)){
    const args=procArgs(pid);
    const cliType=cliTypeFromArgv(args);
    if(!cliType)continue;
    if(!sessionId||!projectPath||(previous?.pid===pid&&previous.cliType===cliType))return {pid,cliType};
    const context=agentContext({id:sessionId,agent_id:cliType,cli_type:cliType},{projectPath});
    const nativeId=await getAgent(cliType).identity.discoverTerminal?.(context,pid,args);
    return {pid,cliType,nativeId};
  }
  return null;
}

export async function scanTerminal(query:TerminalQuery){
  if(!scanner)return inspectTerminal(query);
  const result=await scanner.run('terminal:'+JSON.stringify(query),query);
  if(!('terminal' in result))throw Error('Terminal inspection unavailable');
  return result.terminal;
}

export async function scanClaudeHistory(archive:string){
  if(!scanner)return listClaudeSessions(archive);
  const result=await scanner.run('archive:'+archive,{archive});
  if(!('archive' in result))throw Error('History unavailable');
  return result.archive;
}

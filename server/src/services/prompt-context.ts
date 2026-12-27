import {setIndexRunner,type IndexTask} from './history-index.js';
import {scanBytes} from './history-scan.js';
import {createServiceReader} from './service-reader.js';
import {getDb} from '../db/index.js';
import {clipped} from './agents/history-text.js';
import {getAgent,agentForSession,agentContext} from './agents/index.js';
import {access,open,readdir,stat} from 'fs/promises';
import {homedir} from 'os';
import {join} from 'path';
import {readAgentManagement} from './agents/management-store.js';


import {NATIVE_SESSION_ID_RE,type CliType} from './session-identity.js';

export interface PromptContextTurn {
  user: string;
  assistant: string;
}

export interface AgentTextMessage {
  role: 'user' | 'assistant';
  phase: 'user' | 'unknown' | 'commentary' | 'final';
  text: string;
  timestamp: string | null;
  task_reference?: string | null;
}

/** Compatibility wrapper. Native decoders live with their providers. */
export function decodeNativeAgentMessages(entries:Iterable<unknown>,kind:CliType,limit=8000){return getAgent(kind).history.file!.decode(entries,limit);}

export interface PromptContextSession {
  agent_environment_id?:string|null;
  agent_id?:string|null;native_session_id?:string|null;
  cli_type: CliType | null;
  claude_session_id: string | null;
  codex_session_id: string | null;
  project_path: string | null;
}

export const MAX_PROMPT_CONTEXT_ROUNDS = 10;
export const MAX_PROMPT_CONTEXT_CHARS = 16_000;
const MAX_CONTEXT_MESSAGE_CHARS = 8_000;
const MESSAGE_TAIL_PROBE=256*1024;
const CONTEXT_TAIL_BUDGETS = [4, 32, 128].map((megabytes) => megabytes * 1024 * 1024);
const codexRolloutCache = new Map<string, string>();
const scanRollouts = (root:string) => readdir(root, {recursive:true, withFileTypes:true});
const scans = new Map<string,ReturnType<typeof scanRollouts>>();
// Coalesce only concurrent cold lookups. Never retain an old directory
// listing after completion, including on failed or missing roots.
function rolloutEntries(root:string) {
  const pending=scans.get(root);
  if(pending)return pending;
  const work=scanRollouts(root).finally(()=>scans.delete(root));
  scans.set(root,work);
  return work;
}

function codexSessionRoots(): string[] {
  const roots = new Set<string>([process.env.CODEX_HOME || join(homedir(), '.codex')]);
  for (const provider of readAgentManagement('codex').providers) {
    const configured = provider.fields.codexHome;
    const home = typeof configured === 'string' && configured.trim()
      ? configured.trim()
      : join(homedir(), `.codex-${provider.id}`);
    roots.add(home === '~' ? homedir() : home.startsWith('~/') ? join(homedir(), home.slice(2)) : home);
  }
  return [...roots];
}

/** Keep newest complete turns within a fixed request budget. */
export function limitPromptContext(turns: PromptContextTurn[], rounds: number): PromptContextTurn[] {
  const wanted = Math.max(0, Math.min(MAX_PROMPT_CONTEXT_ROUNDS, Math.trunc(rounds)));
  if (wanted === 0) return [];

  const selected: PromptContextTurn[] = [];
  let used = 0;
  for (let index = turns.length - 1; index >= 0 && selected.length < wanted; index--) {
    const turn = {
      user: clipped(turns[index].user.trim()),
      assistant: clipped(turns[index].assistant.trim()),
    };
    if (!turn.user || !turn.assistant) continue;
    const size = turn.user.length + turn.assistant.length;
    if (selected.length > 0 && used + size > MAX_PROMPT_CONTEXT_CHARS) break;
    if (selected.length === 0 && size > MAX_PROMPT_CONTEXT_CHARS) {
      const half = Math.floor(MAX_PROMPT_CONTEXT_CHARS / 2);
      turn.user = clipped(turn.user, half);
      turn.assistant = clipped(turn.assistant, MAX_PROMPT_CONTEXT_CHARS - turn.user.length);
    }
    selected.push(turn);
    used += turn.user.length + turn.assistant.length;
  }
  return selected.reverse();
}

/**
 * Claude logs tool results as user-role records too. Only text-bearing human
 * prompts are accepted, and only assistant messages explicitly ending a turn
 * become context conclusions.
 */
export {extractClaudePromptContext} from './agents/claude/prompt-context.js';
export {extractCodexPromptContext} from './agents/codex/prompt-context.js';

type ParsedTail={revision:string;start:number;entries:unknown[];reachedStart:boolean};
async function relevantTailEntries(filePath:string,kind:CliType,maxBytes:number,scratch?:Buffer,tail?:ParsedTail):Promise<ParsedTail> {
  const entries: unknown[] = [];
  const info=await stat(filePath,{bigint:true});
  const revision=[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
  // Reuse complete lines only within this request and only on the same revision.
  const suffix=tail?.revision===revision?tail:undefined;
  const size=Number(info.size),offset=Math.max(0,size-maxBytes);
  const length=(suffix?.start??size)-offset;
  let start=size;
  const reusable=scratch && length<=scratch.length ? scratch.subarray(0,length) : undefined;
  const buffer=reusable ?? Buffer.allocUnsafe(length);
  const file = await open(filePath, 'r');
  try {
    let used=0;
    while(used<length){
      const {bytesRead}=await file.read(buffer,used,length-used,offset+used);
      if(!bytesRead)break;
      used+=bytesRead;
    }
    const first=offset?buffer.subarray(0,used).indexOf(10):-1;
    if(used===length)start=offset===0?0:first<0?size:offset+first+1;
    const codec=getAgent(kind).history.file!;
    const parse=(line:string)=>{
      if (!codec.relevant(line)) return;
      try { entries.push(JSON.parse(line)); } catch { /* partial line while CLI is writing */ }
    };
    if (codec.candidateTypes) {
      scanBytes(buffer.subarray(0,used),offset>0,codec.candidateTypes,(start,end)=>parse(buffer.toString('utf8',start,end)));
    } else {
      const lines=buffer.toString('utf8',0,used).split('\n');
      if (offset>0) lines.shift();
      for(const line of lines) parse(line);
    }
  } finally {
    reusable?.fill(0);
    await file.close();
  }
  return {revision,start,entries:suffix&&start<size?entries.concat(suffix.entries):entries,reachedStart:offset===0};
}

export type HistoryQuery = {filePath:string;kind:CliType;rounds?:number};
type HistoryResult = {messages:AgentTextMessage[]} | {turns:PromptContextTurn[]};
type HistoryWorkerQuery=HistoryQuery|{index:IndexTask};
type HistoryWorkerResult=HistoryResult|{flags:Uint8Array};
let historyReader:ReturnType<typeof createServiceReader<HistoryWorkerQuery,HistoryWorkerResult>>|undefined;

export function startHistoryReads(){
  if(historyReader)throw new Error('History reader already running');
  const reader=historyReader=createServiceReader<HistoryWorkerQuery,HistoryWorkerResult>('history-tail-worker',512);
  let sequence=0;
  setIndexRunner(async index=>{
    const reply=await reader.run('index:'+ ++sequence,{index});
    if(!('flags' in reply))throw Error('Invalid index response');
    return reply.flags;
  });
  return async()=>{
    if(historyReader===reader){historyReader=undefined;setIndexRunner();}
    await reader.stop();
  };
}

// Resolve the authorized native path before looking up any summary. Concurrent
// readers can only share the same file revision and the same decoding policy.
export async function historyKey(query:HistoryQuery) {
  const info=await stat(query.filePath,{bigint:true});
  return JSON.stringify([query.kind,query.filePath,query.rounds,
    String(info.dev),String(info.ino),String(info.size),String(info.mtimeNs),String(info.ctimeNs)]);
}

async function readHistory(query:HistoryQuery):Promise<HistoryResult>{
  const reader=historyReader;
  if(!reader)return decodeHistoryTail(query);
  const result=await reader.run(await historyKey(query),query);
  if('flags' in result)throw Error('Invalid history response');
  return result;
}

export async function loadPromptContextFromFile(filePath:string,kind:CliType,rounds:number):Promise<PromptContextTurn[]> {
  const result=await readHistory({filePath,kind,rounds});
  return 'turns' in result?result.turns:[];
}

export async function loadAgentMessagesFromFile(filePath:string,kind:CliType):Promise<AgentTextMessage[]> {
  const result=await readHistory({filePath,kind});
  return 'messages' in result?result.messages:[];
}

function recentMessages(entries:unknown[],kind:CliType,done:boolean) {
  const messages=extractAgentMessages(entries,kind);
  if(!done&&!messages.some(message=>message.role==='user'))return;
  const selected:AgentTextMessage[]=[];
  let remaining=MAX_PROMPT_CONTEXT_CHARS;
  for(const message of messages.reverse()){
    if(selected.length>=30||remaining<=0)break;
    const text=message.text.slice(-remaining);
    selected.push({...message,text});
    remaining-=text.length;
  }
  return {messages:selected.reverse()};
}

export async function decodeHistoryTail({filePath,kind,rounds}:HistoryQuery,scratch?:Buffer,
  companion?:(result:HistoryResult)=>void):Promise<HistoryResult> {
  let tail:ParsedTail|undefined;
  for(const budget of rounds===undefined?[MESSAGE_TAIL_PROBE,...CONTEXT_TAIL_BUDGETS]:CONTEXT_TAIL_BUDGETS){
    tail=await relevantTailEntries(filePath,kind,budget,scratch,tail);
    const {entries,reachedStart}=tail;
    const done=reachedStart||budget===CONTEXT_TAIL_BUDGETS.at(-1);
    // Each projection stops at its own earliest eligible window. A longer
    // prompt query must not enlarge the public message window.
    // A short suffix can only replace the original window if the public
    // result is already full. Sparse tails expand using the parsed suffix.
    if(budget===MESSAGE_TAIL_PROBE&&!done){
      const result=recentMessages(entries,kind,false);
      if(result?.messages.length===30)return result;
      continue;
    }
    if(rounds!==undefined){
      if(companion){
        const messages=recentMessages(entries,kind,done);
        if(messages){companion(messages);companion=undefined;}
      }
      const turns=getAgent(kind).history.file!.turns(entries,rounds);
      if(done||turns.length>=rounds)return {turns};
    }else{
      if(companion){
        const turns=getAgent(kind).history.file!.turns(entries,1);
        if(done||turns.length){companion({turns});companion=undefined;}
      }
      const messages=recentMessages(entries,kind,done);
      if(messages)return messages;
    }
  }
  return rounds===undefined?{messages:[]}:{turns:[]};
}

export async function findCodexRollout(sessionId: string): Promise<string | null> {
  // Explicit environment bindings must never fall back to another account's files.
  let environmentId:string|undefined;
  try {environmentId=(getDb().prepare("SELECT agent_environment_id AS id FROM sessions WHERE (codex_session_id=? OR native_session_id=?) AND agent_environment_id LIKE 'account:%' LIMIT 1").get(sessionId,sessionId) as {id:string}|undefined)?.id;}catch{/* File-only readers have no application database. */}
  if(environmentId)return (await import('./agents/codex/account-files.js')).environmentRollout({nativeId:sessionId,session:{agent_environment_id:environmentId}});
  if (!NATIVE_SESSION_ID_RE.test(sessionId)) return null;
  const homes = codexSessionRoots();
  const roots = ['sessions','archived_sessions'].flatMap(directory => homes.map(home => join(home,directory)));
  const cacheKey = `${roots.join('|')}:${sessionId}`;
  const cached = codexRolloutCache.get(cacheKey);
  if (cached) {
    try {
      await access(cached);
      return cached;
    } catch {
      codexRolloutCache.delete(cacheKey);
    }
  }
  const suffix = `${sessionId}.jsonl`;
  for (const root of roots) {
    let entries;
    try {
      entries = await rolloutEntries(root);
    } catch {
      continue;
    }
    const match = entries.find((entry) => entry.isFile() && entry.name.endsWith(suffix));
    if (!match) continue;
    const path = join(match.parentPath, match.name);
    codexRolloutCache.set(cacheKey, path);
    if(codexRolloutCache.size>512)codexRolloutCache.delete(codexRolloutCache.keys().next().value!);
    return path;
  }
  return null;
}

export async function loadRecentAgentMessages(session: PromptContextSession): Promise<AgentTextMessage[]> {
  try {
    const native=await nativeConversationFile(session);
    if(!native){const page=await agentForSession(session).history.read(agentContext(session),{limit:30});return (page?.messages||[]).map(message=>({role:message.role,phase:message.role==='user'?'user' as const:message.phase==='commentary'?'commentary' as const:'final' as const,text:message.text.slice(-MAX_PROMPT_CONTEXT_CHARS),timestamp:message.timestamp}));}
    return await loadAgentMessagesFromFile(native.path,native.kind);
  } catch(error) {
    if((error as {statusCode?:number})?.statusCode===503)throw error;
    return [];
  }
}

export async function nativeConversationFile(session:PromptContextSession):Promise<{path:string;kind:CliType}|null>{const adapter=agentForSession(session),context=agentContext(session);if(!context.nativeId)return null;const path=await adapter.history.file?.locate(context);return path?{path,kind:adapter.descriptor.id}:null;}

/** Resolve the tab's bound native history and return only completed user/final pairs. */
export async function loadRecentPromptContext(
  session: PromptContextSession,
  rounds: number,
): Promise<PromptContextTurn[]> {
  if (!Number.isInteger(rounds) || rounds <= 0) return [];
  try {
    const adapter=agentForSession(session),context=agentContext(session);if(adapter.history.context)return adapter.history.context(context,rounds);
    const native=await nativeConversationFile(session);if(native)return await loadPromptContextFromFile(native.path,native.kind,rounds);
    const page=await adapter.history.read(context,{limit:Math.min(80,rounds*6)}),turns:PromptContextTurn[]=[];let user='';
    for(const message of page?.messages||[]){if(message.role==='user')user=message.text;else if(message.phase==='final'&&user){turns.push({user,assistant:message.text});user='';}}
    return limitPromptContext(turns,rounds);
  } catch(error) {
    if((error as {statusCode?:number})?.statusCode===503)throw error;
    // Missing, rotated, or concurrently-written history must never prevent the
    // user from enhancing the current draft without context.
  }
  return [];
}

export function extractAgentMessages(entries:Iterable<unknown>,kind:CliType,messageLimit=8000):AgentTextMessage[]{return getAgent(kind).history.file!.decode(entries,messageLimit);}

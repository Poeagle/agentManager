import {open} from 'fs/promises';
import {stat,type Stats} from 'fs';
import {join,sep} from 'path';
import {homedir} from 'os';
import {boundCodexEnvironment} from './engine-context.js';
import {currentAccountRollout} from './account-files.js';
import {findCodexRollout} from '../../prompt-context.js';
import {readPendingQuestions,type PendingQuestionGroup} from './pending-questions.js';
import {projectCodexRuntime} from './runtime-signals.js';

export type CodexState = 'ready' | 'running' | 'idle' | 'waiting_for_input' | 'interrupted' | 'failed' | 'unknown';
export type CodexRuntime=import('../types.js').AgentRuntime;

interface RuntimeCursor {
  offset: number; inode: number; mtime: number; partial: Buffer;
  last: string | null; state: CodexState; activeTurns: Set<string>; waitingCall: string | null;
  questions?:PendingQuestionGroup[];
  completedTurn?:string;
  completedAt?:string;
}
// Only a hint to locate an existing cursor. Never treat the last stream
// signal as a file observation or retain permission decisions.
const paths=new Map<string,string>();
const MAX_READ = 4 * 1024 * 1024;
const cursors = new Map<string, RuntimeCursor>();
const inFlight = new Map<string,{work:Promise<CodexRuntime>;executionOnly:boolean}>();
const freshCursor = (): RuntimeCursor => ({offset:0,inode:0,mtime:0,partial:Buffer.alloc(0),last:null,state:'unknown',activeTurns:new Set(),waitingCall:null});

/** Skip engine discovery and reopening an idle rollout. Always recheck the
 * binding and file identity. Active states still require process verification. */
export async function unchangedCodexExecution(native:string, environment:string):Promise<CodexRuntime|undefined> {
  const path=paths.get(native);
  if(!path)return;
  const cursor=cursors.get(path);
  if(!cursor || !['idle','ready','interrupted','failed'].includes(cursor.state) || inFlight.has(path))return;
  const binding=boundCodexEnvironment(native);
  if((binding??'native')!==environment)return;
  if(environment==='native'){
    const home=process.env.CODEX_HOME||join(homedir(),'.codex');
    if(!['sessions','archived_sessions'].some(dir=>path.startsWith(join(home,dir)+sep)))return;
  }else{
    if(!binding || !environment.startsWith('account:') || currentAccountRollout(environment,native)!==path)return;
  }
  const state=cursor.state;
  const info=await new Promise<Stats|undefined>(resolve=>stat(path,(error,info)=>resolve(error?undefined:info)));
  if(!info||info.ino!==cursor.inode||info.mtimeMs!==cursor.mtime||info.size!==cursor.offset||
     cursors.get(path)!==cursor||cursor.state!==state||inFlight.has(path))return;
  return projectCodexRuntime({source:'codex_rollout',session_id:native,state:cursor.state,
    last_activity_at:cursor.last,observed_at:new Date().toISOString(),completed_turn_id:cursor.completedTurn,
    reason:'原生执行记录未变化'});
}

/** Only native execution records affect this clock. Reading/repainting a PTY cannot update it. */
function applyRecord(cursor: RuntimeCursor, entry: any, sessionId: string): void {
  const p = entry?.payload;
  if (!p || typeof p !== 'object' || (p.thread_id && p.thread_id !== sessionId)) return;
  if (entry.type === 'session_meta' && p.id === sessionId && cursor.state === 'unknown' && !cursor.last) cursor.state='ready';
  const event = entry.type === 'event_msg' ? p.type : '';
  const response = entry.type === 'response_item' ? p.type : '';
  if (response === 'message' && !['user','assistant'].includes(p.role)) return;
  if (response === 'message' && p.role === 'user' && Array.isArray(p.content)
    && p.content.some((item: any) => typeof item.text === 'string' && /^<(?:environment_context|codex_internal_context)\b/.test(item.text))) return;
  const activity = ['task_started','task_complete','turn_aborted','user_message','agent_message','agent_reasoning','exec_command_begin','exec_command_end','item_started','item_completed','request_user_input','exec_approval_request','apply_patch_approval_request','error'].includes(event)
    || ['message','reasoning','function_call','function_call_output','custom_tool_call','custom_tool_call_output','web_search_call','local_shell_call'].includes(response);
  const stamp = typeof entry.timestamp === 'string' ? Date.parse(entry.timestamp) : NaN;
  if (!activity || !Number.isFinite(stamp)) return;
  if (cursor.state === 'ready') cursor.state='unknown';
  if (!cursor.last || stamp > Date.parse(cursor.last)) cursor.last = new Date(stamp).toISOString();
  const turn = typeof p.turn_id === 'string' ? p.turn_id : 'current';
  if (event === 'task_started') { cursor.activeTurns.add(turn); cursor.state='running'; cursor.waitingCall=null; cursor.completedTurn=undefined;cursor.completedAt=undefined; }
  if (event === 'task_complete' || event === 'turn_aborted') {
    cursor.activeTurns.delete(turn);
    cursor.state = cursor.activeTurns.size ? 'running' : event === 'task_complete' ? p.error?'failed':'idle' : 'interrupted';
    if(!cursor.activeTurns.size){cursor.completedAt=new Date(stamp).toISOString();if(typeof p.turn_id==='string')cursor.completedTurn=p.turn_id;}
    cursor.waitingCall = null;
  }
  if (['request_user_input','exec_approval_request','apply_patch_approval_request'].includes(event)) cursor.state='waiting_for_input';
  if (response === 'function_call' || response === 'custom_tool_call') {
    if (/(?:^|[._])request_user_input$/.test(p.name || '')) {
      cursor.state='waiting_for_input'; cursor.waitingCall=p.call_id || null;
    } else { cursor.state='running'; }
  }
  if ((response === 'function_call_output' || response === 'custom_tool_call_output') && p.call_id === cursor.waitingCall) {
    cursor.waitingCall=null; cursor.state='running';
  }
  // A commentary/final message or token accounting is not a turn completion signal.
}

export async function readCodexRuntime(sessionId: string | null | undefined, {executionOnly=false}={}): Promise<CodexRuntime> {
  const unavailable = (reason: string): CodexRuntime => projectCodexRuntime({source:'codex_rollout',session_id:sessionId || null,state:'unknown',last_activity_at:null,observed_at:new Date().toISOString(),reason});
  if (!sessionId) return unavailable('尚未绑定 Codex 原生会话');
  const filePath = await findCodexRollout(sessionId);
  if (!filePath) return unavailable('未找到绑定的 Codex 原生记录');
  const pending = inFlight.get(filePath);
  if (pending) {
    if(executionOnly || !pending.executionOnly)return pending.work;
    // The status-only read did not populate the question index. Serialize
    // updates to the cursor and let full callers share the subsequent read.
    await pending.work;
    return readCodexRuntime(sessionId);
  }
  const work = (async () => {
    const file = await open(filePath,'r');
    try {
      const stats = await file.stat();
      let cursor = cursors.get(filePath);
      if (!cursor || cursor.inode !== stats.ino || stats.size < cursor.offset || (stats.size === cursor.offset && stats.mtimeMs !== cursor.mtime)) cursor=freshCursor();
      paths.set(sessionId,filePath);
      if(paths.size>256)paths.delete(paths.keys().next().value!);
      const changed=stats.size!==cursor.offset;
      if (changed) {
        const start = Math.max(cursor.offset,stats.size-MAX_READ);
        const buffer = Buffer.alloc(stats.size-start);
        const {bytesRead} = await file.read(buffer,0,buffer.length,start);
        let bytes = start === cursor.offset ? Buffer.concat([cursor.partial,buffer.subarray(0,bytesRead)]) : buffer.subarray(0,bytesRead);
        if (start > cursor.offset) { cursor=freshCursor(); bytes=bytes.subarray(bytes.indexOf(10)+1); }
        const end = bytes.lastIndexOf(10);
        const lines = end < 0 ? [] : bytes.subarray(0,end).toString('utf8').split('\n');
        cursor.partial = Buffer.from(bytes.subarray(end+1));
        for (const line of lines) {
          try { applyRecord(cursor,JSON.parse(line),sessionId); } catch { /* Concurrent writes/partial records are retried on append. */ }
        }
        if (cursor.partial.length > 256 * 1024) cursor.partial=Buffer.alloc(0);
        cursor.offset=start+bytesRead; cursor.inode=stats.ino; cursor.mtime=stats.mtimeMs;
        if (cursors.size >= 256 && !cursors.has(filePath)) cursors.delete(cursors.keys().next().value!);
        cursors.set(filePath,cursor);
      }
      if(changed)cursor.questions=undefined;
      if(executionOnly)return projectCodexRuntime({source:'codex_rollout',session_id:sessionId,state:cursor.state,
        last_activity_at:cursor.last,observed_at:new Date().toISOString(),completed_turn_id:cursor.completedTurn,
        reason:'依据 Codex 原生执行事件'});
      // Idle history is polled too. Reuse its metadata rather than reopening
      // the independent question index and churning its bounded LRU cache.
      const questions = !changed&&cursor.questions ? cursor.questions : await readPendingQuestions(filePath, sessionId);
      cursor.questions=questions;cursors.set(filePath,cursor);
      return projectCodexRuntime({source:'codex_rollout' as const,session_id:sessionId,state:cursor.state,last_activity_at:cursor.last,last_turn_ended_at:cursor.completedAt??null,observed_at:new Date().toISOString(),...(cursor.completedTurn?{completed_turn_id:cursor.completedTurn}:{}),pending_question_count:questions.reduce((sum,group)=>sum+group.questions.length,0),pending_questions:questions,
        reason:cursor.state==='ready' ? '原生会话已创建，尚未开始执行' : cursor.last ? '依据 Codex 原生执行事件；本轮结束不代表业务任务验收完成' : '原生记录尚无可识别的执行事件'});
    } finally {await file.close();}
  })().catch(()=>unavailable('Codex 原生记录暂时无法读取')).finally(()=>inFlight.delete(filePath));
  inFlight.set(filePath,{work,executionOnly});
  return work;
}

/** A native startup menu exists before any rollout/turn, so native history
 * alone cannot report that execution is blocked. No polling or terminal reads. */
export function codexStartupConflict(choices:string[]|null):boolean {
 return !!choices?.some(choice=>/run without (?:the )?(?:daemon|background server)/i.test(choice))
  && !!choices.some(choice=>/restart (?:the )?(?:daemon|background server)/i.test(choice));
}

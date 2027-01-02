import type {ConversationMessage,ConversationProgressSegment} from './api';
import {isEmptyProgress,isThinkingOnly,type ConversationGroup} from './conversation-progress';
import {automaticConversationContext} from './conversation-context';
import {isWaitingConversationInput} from './conversation-timeline';
import {displayTimeZone,eventTimeMs,formatDisplayTimestamp} from './display-clock';

export function formatConversationTimestamp(timestamp: string | null | undefined): string {
  return formatDisplayTimestamp(timestamp);
}

export function compactTimestamp(timestamp: string | null | undefined) {
  return formatConversationTimestamp(timestamp).replace(' ', ' · ');
}

export function elapsedBetween(start: string | null | undefined, end: string | number | null | undefined): number | null {
  if (!start || end == null) return null;
  const from=eventTimeMs(start),to=typeof end==='number'?end:eventTimeMs(end);
  return Number.isFinite(from) && Number.isFinite(to) && to>=from ? to-from : null;
}

export function formatElapsed(milliseconds: number): string {
  const seconds=Math.max(0,Math.floor(milliseconds/1000));
  if (seconds<60) return `${seconds}秒`;
  const minutes=Math.floor(seconds/60);
  if (minutes<60) return `${minutes}分${seconds%60}秒`;
  return `${Math.floor(minutes/60)}时${minutes%60}分${seconds%60}秒`;
}

export function formatElapsedEnglish(milliseconds:number):string {
  const seconds=Math.max(0,Math.floor(milliseconds/1000));
  if(seconds<60)return `${seconds}s`;
  const minutes=Math.floor(seconds/60);
  if(minutes<60)return `${minutes}m ${seconds%60}s`;
  return `${Math.floor(minutes/60)}h ${minutes%60}m ${seconds%60}s`;
}

/** The detail row and both adjacent durations must use the same boundary. */
export function completionTime(message:ConversationMessage) {
  return message.statistics?.item_at ??
    (message.phase==='final' ? message.statistics?.conclusion?.end_at : null) ?? message.timestamp;
}

// A visible group can span multiple usage receipts. A new receipt only changes
// the timestamp of the latest request, never the accepted input boundary.
export function progressTiming(groups:ConversationGroup[], index:number,
  part?:ConversationProgressSegment|null, live?:{now:number;startedAt:string|null}) {
  const group=groups[index];
  if(group?.kind!=='progress') return {};
  const previous=groups[index-1];
  const input=previous?.kind==='message' ? previous.message : undefined;
  const first=group.messages[0];
  const accepted=input?.role==='user' && !isWaitingConversationInput(input) && !automaticConversationContext(input.text)
    && (!first?.turn_id || !input.turn_id || first.turn_id===input.turn_id) ? input.timestamp : null;
  const last=[...group.messages].reverse().find(message=>!isThinkingOnly(message)) ?? group.messages.at(-1);
  const segment=part ?? last?.statistics?.segment;
  const recorded=first?.statistics?.segment?.start_at ?? segment?.start_at;
  // On a partial page a late receipt may only cover the tail of the group.
  const firstAt=first && completionTime(first);
  const coversFirst=!firstAt || !recorded || elapsedBetween(recorded,firstAt)!==null;
  const fallback=live?.startedAt;
  const start=accepted ?? (coversFirst ? recorded : null) ??
    (!firstAt || elapsedBetween(fallback,firstAt)!==null ? fallback : null);
  const timestamp=segment?.last_request_at ?? segment?.end_at ??
    (last && !last.streaming ? completionTime(last) : null) ?? segment?.start_at ?? live?.startedAt;
  const elapsed=elapsedBetween(start,live?.now ?? segment?.end_at);
  const savedDuration=!live && coversFirst && !start ? segment?.elapsed_ms : null;
  const timestampLabel=segment?.last_request_at ? '最近一次请求时间' : segment?.end_at ? '执行段结束时间'
    : last && !last.streaming && completionTime(last) ? '进展完成时间' : '进展开始时间';
  return {timestamp,timestampLabel,elapsedMs:elapsed ?? savedDuration};
}

export function conversationTimings(messages: ConversationMessage[]) {
  const result=new Map<string,{label:string;title:string}>();
  let userTime:string|null=null,previousCompletion:string|null=null;
  // The billing interval starts at the preceding answer. It includes idle time.
  let taskStart:string|null=null, lastAnswer:string|null=null;
  let userTurn:string|undefined,previousTurn:string|undefined;
  for(const message of messages) {
    if (isWaitingConversationInput(message) || (message.role==='user' && automaticConversationContext(message.text))) continue;
    if (message.role==='user') {
      if (userTurn && message.turn_id && message.turn_id!==userTurn) taskStart=null;
      taskStart ??= message.timestamp;
      userTime=message.timestamp;
      userTurn=message.turn_id;
      previousCompletion=null;
      previousTurn=undefined;
      continue;
    }
    if(message.async_questions?.length||message.streaming||isEmptyProgress(message)||isThinkingOnly(message))continue;
    const completed=completionTime(message);
    if (message.phase==='error') {
      if (!message.error?.will_retry) taskStart=null;
      previousCompletion=null;
      previousTurn=undefined;
      userTime=null;
      continue;
    }
    if(message.phase==='final') {
      const segment=message.statistics?.segment?.start_at;
      // A single native segment may span several answers. Never restart at
      // the beginning of that segment after one answer has already closed.
      const start=taskStart ?? (!lastAnswer || elapsedBetween(lastAnswer,segment)!==null ? segment : null);
      const elapsed=elapsedBetween(start,completed);
      lastAnswer=completed;
      if(elapsed!==null) result.set(message.id,{label:`本轮耗时 ${formatElapsed(elapsed)}`,title:'本次任务开始至结论完成的时间，包含工具执行和重试'});
      taskStart=null;
      userTime=null;
      previousCompletion=null;
      previousTurn=undefined;
    } else if(message.phase==='commentary') {
      const samePrevious=previousCompletion&&(!previousTurn||!message.turn_id||previousTurn===message.turn_id);
      const sameUser=!userTurn||!message.turn_id||userTurn===message.turn_id;
      const start=samePrevious ? previousCompletion : sameUser ? userTime : null;
      const elapsed=elapsedBetween(start,completed);
      if(elapsed!==null)result.set(message.id,{label:`耗时 ${formatElapsed(elapsed)}`,title:'上一条进展完成（或本轮用户消息）到本条进展完成的时间差，包含工具执行和等待；不是单独生成这段文字的耗时'});
      previousCompletion=completed;previousTurn=message.turn_id;
    }
  }
  return result;
}

export function englishMetadataDuration(label:string){return label.replace(/^(?:本轮耗时|耗时|距上次更新) /,'').replace(/(\d+)时/g,'$1h ').replace(/(\d+)分/g,'$1m ').replace(/(\d+)秒/g,'$1s').trim();}
export function metadataDurationTitle(phase:ConversationMessage['phase']) {return phase==='final'?'Time from this task’s input or recorded execution start to the answer, including tools and retries.':'Time between native progress updates, including tools and waits; not text-generation time.';}
export function metadataTimestampTitle(message:ConversationMessage,compact:boolean){return `${compact?'Progress completion time':'Native message time'}: ${formatConversationTimestamp(message.timestamp)} (Beijing time · ${displayTimeZone})`;}

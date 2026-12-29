import type {ReactNode} from 'react';
import type {AgentDescriptor} from '../lib/agents';
import {Circle,Loader2,SquareTerminal} from 'lucide-react';
import type {ConversationStatistics,ConversationUsageUpdate} from '../lib/api';
import {elapsedBetween,formatConversationTimestamp,formatElapsedEnglish} from '../lib/conversation-timing';
import {ConversationCardSummary} from './ConversationCard';
import {ConversationStatisticsLabel} from './ConversationStatisticsLabel';
import {englishActivity,type ConversationActivity} from './ConversationActivityLine';

type ProgressMarkerProps = {agent:AgentDescriptor;number:number};

export function ProgressMarker({agent,number}:ProgressMarkerProps) {
  return <span className="session-chat-progress-marker" role="img" aria-label={`进展序号 ${number}`} title={agent.label}>
    <Circle size={7} fill="currentColor" strokeWidth={0} aria-hidden="true"/>
  </span>;
}

export function ConversationProgressPending({agent,number,tool,onOpenTool,toolOpen=false,startedAt,statistics,liveUsage,now,connected,showStatistics=true,thinking}:ProgressMarkerProps & {tool?:ConversationActivity;onOpenTool?:(tool:ConversationActivity)=>void;toolOpen?:boolean;startedAt:string|null;statistics:ConversationStatistics|null;liveUsage?:ConversationUsageUpdate|null;now:number;connected:boolean;showStatistics?:boolean;thinking?:ReactNode}) {
  const elapsed=elapsedBetween(startedAt,now);
  const command=tool?(tool.input_preview||englishActivity(tool.label)).replace(/\s+/g,' ').trim():'';
  const characters=Array.from(command);
  const summary=characters.length>100?`${characters.slice(0,100).join('')}…`:command;
  const waiting=connected&&tool?.status==='completed' ? elapsedBetween(tool.completed_at,now) : null;
  const latest=liveUsage?.usage.last;
  const formatTokens=(value:number|null|undefined)=>typeof value==='number'&&Number.isFinite(value)
    ?new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:1}).format(value):'—';
  const hasLatestUsage=!(statistics?.interval??statistics)?.tokens&&!!latest&&Object.values(latest).some(value=>typeof value==='number'&&Number.isFinite(value));
  return <div className="session-chat-progress-entry session-chat-progress-pending" data-active="true" role="status" aria-label={`正在执行的进展 ${number}`}>
    <ProgressMarker agent={agent} number={number}/>
    <div className="session-chat-metadata-row"><span className="session-chat-message-meta">
      {startedAt&&Number.isFinite(Date.parse(startedAt))?<time dateTime={startedAt} title="Progress start time; this update is still running">{formatConversationTimestamp(startedAt)}</time>:<span>Time pending</span>}
      {showStatistics&&elapsed!==null&&<span className="session-chat-message-duration" data-hours={elapsed>=3600000} data-minutes={elapsed>=60000} title="Elapsed time since this progress update started">Elapsed: {formatElapsedEnglish(elapsed)}</span>}
      {showStatistics&&(!statistics?.tokens&&!statistics?.interval?.tokens&&!hasLatestUsage&&!statistics?.requests&&!statistics?.tool_calls
        ? <span className="session-chat-message-statistics">等待用量回执</span>
        : <ConversationStatisticsLabel statistics={statistics} interval/>)}
      {showStatistics&&hasLatestUsage&&<span className="session-chat-message-statistics" title={`Latest native request usage observed at ${formatConversationTimestamp(liveUsage!.observed_at)}`}>
        Latest request · {formatTokens(latest?.total_tokens)} tokens · input {formatTokens(latest?.input_tokens)} · cache {formatTokens(latest?.cached_input_tokens)} · output {formatTokens(latest?.output_tokens)}
      </span>}
    </span></div>
    {thinking}
    {tool?<button type="button" className="conversation-card-trigger session-chat-live-tool" aria-haspopup="dialog"
      aria-expanded={toolOpen} onClick={()=>onOpenTool?.(tool)}>
      <ConversationCardSummary icon={<SquareTerminal size={14}/>} title={summary} tooltip={command}
        meta={tool.status==='running'?<Loader2 size={12} className="animate-spin" aria-hidden="true"/>:tool.status==='failed'?'失败':
          waiting!==null&&waiting>=1000?<span aria-live="off">完成 · 等待下一步 {formatElapsedEnglish(waiting)}</span>:'完成'}/>
    </button>:<div className="session-chat-progress-execution"><Loader2 size={12} className={connected?'animate-spin':undefined}/><span>{connected?'Waiting for update…':'Reconnecting…'}</span></div>}
  </div>;
}

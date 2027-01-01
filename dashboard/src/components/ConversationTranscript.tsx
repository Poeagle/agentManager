import { useTouchPhone } from '../lib/phone-workspace';
import { createContext, memo, useContext, useState, type ComponentProps, type ReactNode } from 'react';
import { AlertTriangle, CalendarClock, Check, ChevronDown, ChevronRight, Clock3, Copy, FileText, Loader2, MessagesSquare, Monitor, Quote, RotateCw, UserRound } from 'lucide-react';
import type { QuotaHandoffProgress } from '../../../server/src/shared/quota-handoff-progress';
import type { AgentDescriptor } from '../lib/agents';
import type { ConversationMessage } from '../lib/api';
import { plain } from '../../../server/src/shared/history-search';
import { remoteMessage } from '../lib/conversation-remote';
import { parseConversationInput } from '../lib/conversation-attachments';
import { parseBriefContext } from '../lib/conversation-brief-context';
import { automaticConversationContext } from '../lib/conversation-context';
import {ProgressMarker} from './ConversationProgressPending';
import { groupConversationProgress, replyAfter, isThinkingOnly, progressThinking } from '../lib/conversation-progress';
import { questionReplyDisplayText } from '../lib/conversation-question-reply';
import { makeConversationQuote, parseConversationQuote, shiftInputOffsets, splitQuotedInput, type ConversationQuote as QuoteData } from '../lib/conversation-quote';
import { isWaitingConversationInput, type TimelineMessage } from '../lib/conversation-timeline';
import { englishMetadataDuration, metadataDurationTitle, metadataTimestampTitle, completionTime, progressTiming, conversationTimings, elapsedBetween, formatConversationTimestamp, formatElapsedEnglish } from '../lib/conversation-timing';
import { displayTimeZone } from '../lib/display-clock';
import { AgentIcon } from './AgentIcon';
import { AiMessageImages } from './AiMessageImages';
import { ConversationMessageAttachments } from './ConversationAttachments';
import { ConversationAutomaticContext } from './ConversationAutomaticContext';
import { ConversationBatchCard } from './ConversationBatchCard';
import { ConversationBriefContext } from './ConversationBriefContext';
import { MetadataTime } from './ConversationCacheDrop';
import { ConversationCard } from './ConversationCard';
import { ConversationDialogCard } from './ConversationDialogCard';
import { Dialog } from './Dialog';
import { useConversationPreviewActive } from './ConversationImagePreview';
import { ConversationMarkdown } from './ConversationMarkdown';
import { ConversationMessageFrame } from './ConversationMessageFrame';
import { ConversationQuote } from './ConversationQuote';
import { ConversationRetryStatus, type ConversationRetry, type ConversationRetryPresentation } from './ConversationRetryStatus';
import { ConversationStatisticsLabel } from './ConversationStatisticsLabel';
import { ConversationThinking } from './ConversationThinking';
import { ConversationToolCall } from './ConversationToolCall';

export const timeColor=(seconds:number)=>seconds>=60?'var(--error)':seconds>=30?'#e57b18':'var(--text-muted)';

interface ProgressSummaryProps {
  agent: AgentDescriptor; agentName: string; count: number; active: boolean; timestamp?: string | null; timestampLabel?:string;
  progress?: import('../lib/api').ConversationProgressStatistics | null;
  progressScope?: 'total'|'turn'|'segment'; completed?: boolean; interrupted?: boolean;
  elapsedMs?: number|null; showStatistics?:boolean;
}

export interface ReplySteps {
  progressCount: number;
  previousStep: ConversationMessage;
  children: ReactNode;
  cacheNotices?: ReactNode;
  usage?: ProgressSummaryProps['progress'];
}

function FinalStepMetadata({message,previousStep}: {message:ConversationMessage;previousStep:ConversationMessage}) {
  const stats=message.statistics;
  const completedAt=completionTime(message);
  const elapsed=elapsedBetween(completionTime(previousStep),completedAt);
  return <div className="session-chat-metadata-row session-chat-final-step">
    <span className="session-chat-message-meta">
      {completedAt && Number.isFinite(Date.parse(completedAt))
        ? <time dateTime={completedAt} aria-label="最终答复完成时间">{formatConversationTimestamp(completedAt)}</time>
        : <span className="session-chat-timestamp">Time pending</span>}
      <span className="session-chat-message-duration" data-hours={elapsed!=null && elapsed>=3600000}
        data-minutes={elapsed!=null && elapsed>=60000} title="Time from the last progress update to the final answer, including tools and waits.">
        Elapsed: {elapsed===null?'—':formatElapsedEnglish(elapsed)}
      </span>
      {/* Legacy snapshots contain only the total shown in the header. */}
      {stats?.interval ? <ConversationStatisticsLabel interval statistics={stats}/>
        : <span className="session-chat-message-statistics" title="Final step usage unavailable">—</span>}
    </span>
  </div>;
}

export function ConversationProgressSection({
  agent,
  agentName,
  count,
  active,
  timestamp,
  timestampLabel,
  progress,
  progressScope,
  completed,
  interrupted,
  elapsedMs,
  showStatistics=true,
  cacheNotices,
  children,
  reply,
}: ProgressSummaryProps & {
  cacheNotices?: ReactNode;
  children: ReactNode;
  reply?: {heading: ReactNode; body: ReactNode};
}) {
  const [preference, setPreference] = useState<boolean | null>(null);
  const open = preference ?? active;
  return (
    <section className="session-chat-progress" aria-label={`${agentName} 进展`}>
      <details
        className="session-chat-progress-disclosure"
        open={open}
        onToggle={(event) => {
          const next = event.currentTarget.open;
          if (next !== open) setPreference(next);
        }}
      >
        <summary
          className={`session-chat-agent session-chat-progress-toggle${reply ? " session-chat-final-heading" : ""}`}
          aria-label={`${open ? "收起" : "展开"}进展（${count} 条）`}
          aria-expanded={open}
          onMouseDown={event => {
            // Blurring expanded usage details can move the chevron before mouseup.
            // Keep focus through the click, then let the summary receive it.
            const focused = event.currentTarget.querySelector('.session-chat-message-statistics:focus');
            if (event.button === 0 && focused && !focused.contains(event.target as Node)) event.preventDefault();
          }}
          onClick={event => {
            const focused = event.currentTarget.querySelector('.session-chat-message-statistics:focus');
            if (focused && !focused.contains(event.target as Node)) event.currentTarget.focus({preventScroll:true});
          }}
        >
          {reply?.heading ?? <ProgressSummary agent={agent} agentName={agentName} count={count} active={active} timestamp={timestamp} timestampLabel={timestampLabel} progress={progress} progressScope={progressScope} completed={completed} interrupted={interrupted} elapsedMs={elapsedMs} showStatistics={showStatistics}/>}
          <ChevronDown size={14} className="session-chat-progress-chevron" />
        </summary>
        <div className="session-chat-progress-content">
          {open && cacheNotices}
          {children}
        </div>
      </details>
      {!open && cacheNotices}
      {reply?.body}
    </section>
  );
}

function MessageIdentity({agent,agentName}:Pick<ProgressSummaryProps,'agent'|'agentName'>) {
  return <span className="session-chat-agent-icon" role="img" title={agentName} aria-label={agentName}>
    <AgentIcon session={{agent}} className="h-[13px] w-[13px]"/>
  </span>;
}

function StepStatus({count,active,final}: {count?:number;active:boolean;final?:boolean}) {
  const label=final?'Final answer':active?'In progress':'Progress';
  return <span className="session-chat-step-status">
    {count!=null && <span className="session-chat-progress-count">{count} {count===1?'step':'steps'}</span>}
    <span className="session-chat-kind" role="img" title={label} aria-label={label}>
      {final?<Check size={13} aria-hidden="true"/>:<Loader2 size={13} aria-hidden="true" className={active?'motion-safe:animate-spin text-[var(--accent)]':undefined}/>}
    </span>
  </span>;
}

function ProgressSummary({agent,agentName,count,active,timestamp,timestampLabel,progress,progressScope='total',completed,interrupted,elapsedMs,showStatistics=true}:ProgressSummaryProps) {
  return <span className="session-chat-reply-info">
    <MessageIdentity agent={agent} agentName={agentName}/>
    {showStatistics&&timestamp&&<span className="session-chat-timestamp" aria-label="进展时间"><MetadataTime at={timestamp} label={timestampLabel}/></span>}
    {showStatistics&&(elapsedMs!=null
      ? <time className="session-chat-progress-time" data-hours={elapsedMs>=3600000} data-minutes={elapsedMs>=60000} title="Elapsed time for this progress segment">Elapsed: {formatElapsedEnglish(elapsedMs)}</time>
      : progressScope==='segment'&&<span className="session-chat-progress-time" title="Segment timing is unavailable">Elapsed: —</span>)}
    <span className="session-chat-progress-usage">
      {showStatistics&&(progress||progressScope==='segment')&&<ConversationStatisticsLabel progress interval={!!progress&&!('segment' in progress)} statistics={progress?{...progress,sequence:0}:null}/>}
      {!active && (interrupted||completed) && <span>{interrupted?'Interrupted':'Completed'}</span>}
      <StepStatus count={showStatistics ? count : undefined} active={active}/>
    </span>
  </span>;
}

function InputDeliveryStatus({message}:{message:TimelineMessage}) {
  const channel=message.channel_record;
  if (channel?.status==='failed'||channel?.error) return <span className="session-chat-input-delivery failed" role="status" aria-label="未投递" title="未投递"><AlertTriangle size={13} aria-hidden="true"/>未投递</span>;
  const pending=message.optimistic;
  let label='已发送';
  if (message.queued||channel?.status==='queued') label='排队中';
  else if (pending?.uncertain||channel?.status==='native_pending') label='发送结果待确认';
  else if (pending?.accepted) label='等待 Agent 接收';
  else if (pending||channel?.status==='processing') label='提交中';
  if (label==='已发送') return <span className="sr-only" role="status" aria-label={label}/>;
  return <span className="session-chat-input-delivery" role="status" aria-label={label} title={label}>
    <Clock3 size={13} aria-hidden="true"/>{label}
  </span>;
}

// Only the quote control depends on transient composer state. Keep existing
// messages memoized while checking or submitting a draft.
export const ConversationQuoteEnabled = createContext(true);
function ActiveQuote({children}: {children: ReactNode}) {
  const enabled=useContext(ConversationQuoteEnabled);
  return useConversationPreviewActive() && enabled ? children : null;
}

function UserMessageCard({sentAt, qqQuote, renderQuote, ...content}: ComponentProps<typeof ConversationMessageAttachments> & {sentAt?:string|null;qqQuote?:string|null;renderQuote:(close:()=>void)=>ReactNode}) {
  const active = useConversationPreviewActive();
  const [open,setOpen] = useState(false);
  if(!active && open)setOpen(false);
  if (useTouchPhone()) return <div className="session-chat-user-text"><ConversationMessageAttachments {...content} detail/></div>;
  return <>
    <div className="conversation-card-trigger conversation-user-card">
      <strong className="conversation-card-title session-chat-user-text"><ConversationMessageAttachments {...content}/></strong>
      {/* Keep the full-message action separate from inline attachment buttons. */}
      <button className="conversation-card-chevron" type="button" aria-label="查看消息全文" title="查看消息全文"
        aria-haspopup="dialog" aria-expanded={open} onClick={()=>setOpen(true)}><ChevronRight size={14} aria-hidden="true"/></button>
    </div>
    {open && <Dialog title="消息详情" size="lg" className="conversation-message-dialog" onClose={()=>setOpen(false)}
      actions={<>
        {sentAt && Number.isFinite(Date.parse(sentAt)) && <time dateTime={sentAt}>{formatConversationTimestamp(sentAt)}</time>}
        {renderQuote(()=>setOpen(false))}
      </>}>
      <div className="conversation-batch-details"><section className="conversation-text">
        {qqQuote && <div className="session-chat-quote session-chat-user-text" role="group" aria-label="QQ 引用">
          <div><strong>QQ 引用</strong>{'\n'}{qqQuote}</div>
        </div>}
        <ConversationMessageAttachments {...content} detail/>
      </section></div>
    </Dialog>}
  </>;
}

export const ConversationBubble = memo(function ConversationBubble({
  message,
  streaming,
  streamStatus,
  retrying = false,
  autoRetry,
  quotaHandoff,
  onCancelRetry,
  onRetryTurn,
  onCancelQueued,
  compact = false,
  showStatistics = true,
  agent,
  agentName,
  projectPath,
  projectId,
  onOpenFile,
  onNavigate,
  onQuote,
  onQuoteJump,
  durationLabel,
  answerNotices,
  generatedImages,
  steps,
}: {
  steps?: ReplySteps;
  answerNotices?: ReactNode;
  generatedImages?: ReadonlyMap<string,string>;
  durationLabel?: string;
  retrying?: boolean;
  autoRetry?: ConversationRetry;
  quotaHandoff?: QuotaHandoffProgress;
  onCancelRetry?: () => Promise<void>;
  onRetryTurn?: () => void;
  onCancelQueued?: () => Promise<void>;
  message: ConversationMessage;
  streaming: boolean;
  streamStatus?: ReactNode;
  compact?: boolean;
  showStatistics?:boolean;
  agent: AgentDescriptor;
  agentName: string;
  projectPath?: string;
  projectId: string | null;
  onOpenFile?: (path: string) => void;
  onNavigate: () => void;
  onQuote?: (quote: QuoteData) => void;
  onQuoteJump: (messageId: string) => void;
}) {
  const timeZone = displayTimeZone;
  const [copied, setCopied] = useState(false),
    [cancelling, setCancelling] = useState(false);
  const visibleText = questionReplyDisplayText(message);
  const waitingInput = isWaitingConversationInput(message);
  const observedAt = compact || message.phase==='final' ? completionTime(message) : message.timestamp;
  const rawParsed =
    message.role === "user"
      ? message.attachments
        ? { text: visibleText, attachments: message.attachments }
        : parseConversationInput(visibleText)
      : { text: message.text, attachments: [] };
  const brief = message.role === 'user' ? parseBriefContext(rawParsed.text) : null;
  const phone = useTouchPhone();
  const briefCard = !phone && brief && (
    <ConversationBriefContext context={brief.context} messageId={message.id}
      projectId={projectId} projectPath={projectPath} onNavigate={onNavigate} />
  );
  const currentInput = brief ? {text: brief.input, attachments: shiftInputOffsets(rawParsed.attachments, -brief.prefixLength)} : rawParsed;
  const split = message.role === 'user' && !message.batch?.length
    ? splitQuotedInput(currentInput.text,currentInput.attachments) : {...currentInput,quote:undefined};
  const remote = message.role === 'user' && !message.input_source && !message.batch?.length && !split.quote
    ? remoteMessage(split.text) : undefined;
  const parsed = remote ? {...split,text:remote.body} : split;
  const displayBatch = message.batch?.map((part,index) => brief && index === 0 ? {...part,
    text: part.text.slice(brief.prefixLength), attachments: shiftInputOffsets(part.attachments, -brief.prefixLength)} : part);
  const renderQuote = (close?:()=>void) => onQuote && !streaming && !message.streaming && !message.queued && !waitingInput &&
    message.phase !== 'error' && !message.presentation && !message.input_source &&
    (parsed.text.trim() || parsed.attachments.length || message.content_blocks?.some(block => block.type === 'text' && block.text.trim()))
    ? <ActiveQuote><button type="button" className="session-chat-quote-action" aria-label="引用这条消息" title="引用" onClick={() => {
        const source = displayBatch?.length ? displayBatch.map(part =>
          part.text.slice(parseConversationQuote(part.text)?.prefixLength ?? 0) || part.attachments.map(item => item.name).join('、'),
        ).join('\n\n') : parsed.text.trim() || parsed.attachments.map(item => item.name).join('、') ||
          message.content_blocks?.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
        const quote = source && makeConversationQuote(message.id, message.role, source);
        if (!quote) return;
        if (!close) return onQuote(quote);
        close();
        // Wait for the dialog to restore focus before focusing the composer.
        queueMicrotask(()=>onQuote(quote));
      }}>{close ? "引用" : <Quote size={13}/>}</button></ActiveQuote>
    : null;
  const quoteCard = parsed.quote && <ConversationQuote quote={parsed.quote} agentName={agentName} onJump={onQuoteJump}/>;
  async function copy() {
    const copyText =
      parsed.text +
      (parsed.attachments.length
        ? "\n" + parsed.attachments.map((item) => item.name).join("\n")
        : "");
    try {
      if (navigator.clipboard && window.isSecureContext)
        await navigator.clipboard.writeText(copyText);
      else {
        const area = document.createElement("textarea");
        area.value = copyText;
        area.style.position = "fixed";
        area.style.top = "-9999px";
        document.body.appendChild(area);
        area.select();
        const ok = document.execCommand("copy");
        area.remove();
        if (!ok) return;
      }
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }
  const channelReport = message.channel_record?.report;
  const deliveredReport = message.role === 'assistant' && channelReport?.status === 'sent' ? channelReport : undefined;
  const isFinal = message.role === "assistant" && !compact && message.phase === "final";
  const agentHeading = <>
    <MessageIdentity agent={agent} agentName={agentName}/>
    {isFinal && <StepStatus active={streaming} final={!streaming}/>}
    {streaming && !streamStatus && <span className="session-chat-writing">正在输出</span>}
  </>;
  // The final step stays outside the disclosure so collapsing never hides it.
  const stepCount = steps ? steps.progressCount + 1 : 0;
  // A conclusion already includes the intermediate requests. An older
  // snapshot may have only progress receipts, which remain labelled as such.
  const partial = !message.statistics && steps?.usage;
  const usage = streamStatus && !partial && !message.statistics ? null : showStatistics && partial ? (
    <ConversationStatisticsLabel progress statistics={{...partial,sequence:0}}/>
  ) : showStatistics && message.role === "assistant" && (message.statistics || compact || message.phase === "final") && (
    <ConversationStatisticsLabel
      statistics={message.statistics??null}
      interval={message.phase === "commentary"||!!message.streaming}
    />
  );
  // User messages keep their timestamp in the full-message dialog.
  const dateTime = message.role !== 'user' && observedAt && Number.isFinite(Date.parse(observedAt)) ? formatConversationTimestamp(observedAt) : null;
  const timestamp = observedAt && dateTime ? (
    <time className={isFinal?'session-chat-timestamp':undefined}
      aria-label={compact ? '进展完成时间' : undefined}
      dateTime={observedAt}
      title={message.channel_record?.channel_time_ms != null && !isFinal ? '渠道消息时间' : metadataTimestampTitle({...message,timestamp:observedAt},compact)}>
      {dateTime}
    </time>
  ) : compact ? <span className="session-chat-progress-time-unknown">Time pending</span> : null;
  const metadataFields = <>
    {deliveredReport?.delivered_content == null && deliveredReport?.content && (
      <span className="session-chat-kind">历史仅留汇报正文</span>
    )}
    {message.queued && onCancelQueued && (
      <button
        type="button"
        className="conversation-action-button conversation-action-button--compact conversation-action-button--danger"
        disabled={cancelling}
        aria-busy={cancelling}
        aria-label="取消排队"
        title="从原生队列撤回，尚未执行的消息将不会发送"
        onClick={() => {
          setCancelling(true);
          void onCancelQueued().finally(() => setCancelling(false));
        }}
      >
        {cancelling ? "正在取消…" : "取消排队"}
      </button>
    )}
    {!phone && timestamp}
    {showStatistics && durationLabel && (
      <span
        className="session-chat-message-duration" data-hours={/\d时/.test(durationLabel)} data-minutes={/\d分/.test(durationLabel)}
        title={metadataDurationTitle(message.phase)}
      >
        {englishMetadataDuration(isFinal ? durationLabel.replace(/^本轮耗时 /, "") : durationLabel)}
      </span>
    )}
    {message.role==='user'&&<InputDeliveryStatus message={message}/>}
    {usage}
  </>;
  const metadata =
    compact && streaming ? (
      <span className="session-chat-message-meta">
        <span className="session-chat-progress-updating">Streaming</span>
        {showStatistics&&<ConversationStatisticsLabel statistics={message.statistics??null} interval/>}
      </span>
    ) : (
      <span className="session-chat-message-meta">
        {isFinal ? <span className="session-chat-final-info">{metadataFields}</span> : metadataFields}
        {(message.role!=='user'||phone) && renderQuote()}
        {!compact && message.role==='assistant' && (
          <button
            type="button"
            onClick={() => void copy()}
            className={isFinal ? "session-chat-final-copy" : undefined}
            aria-label="复制Agent 回复"
            title={copied ? "Copied" : "Copy message"}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
        )}
      </span>
    );
  const automatic =
    message.role === "user" ? automaticConversationContext(message.text) : null;
  if (phone && (message.presentation === "compaction_summary" || (automatic && !message.input_source))) return null;
  if (message.presentation === "compaction_summary")
    return (
      <ConversationAutomaticContext
        message={message}
        context={{
          kind: "compaction_summary",
          label: "压缩",
          source: agent.label,
        }}
        copied={copied}
        onCopy={() => void copy()}
        projectPath={projectPath}
        projectId={projectId}
        onNavigate={onNavigate}
      />
    );
  const source = message.input_source ?? (remote && {kind:'remote',label:remote.alias});
  if (message.role === 'user' && source) {
    const scheduled = source.kind === 'scheduled';
    const projectResult = source.kind === 'project_result';
    const handoff = source.kind === 'agent_handoff';
    const report = projectResult ? channelReport : undefined;
    let reportStatus: string | undefined;
    switch (report?.status) {
      case 'pending': reportStatus = report.error ? '待重试' : report.content ? '待投递' : '等待评估'; break;
      case 'sending': reportStatus = '正在处理'; break;
      case 'failed': reportStatus = '汇报失败'; break;
      case 'cancelled':
        reportStatus = report.error === 'superAgent 已保留在网页' || report.error === '项目经理已保留在网页' ? '留在网页'
          : report.error === '已在网页查看或处理' ? '网页已查看或处理' : '已跳过';
        break;
    }
    const sourceLabel = remote?.label ?? (scheduled ? '定时任务' : '平台消息');
    const showTime = !phone && (scheduled || handoff || remote) && message.timestamp && Number.isFinite(Date.parse(message.timestamp));
    const meta = (reportStatus || showTime || message.queued) && <>
      {reportStatus && <span>{reportStatus}</span>}
      {showTime && <time dateTime={message.timestamp!} title="发送时间">{formatConversationTimestamp(message.timestamp)}</time>}
      {message.queued && <span>已排队</span>}
    </>;
    return <>
      {briefCard}
      <article className="session-chat-sourced" data-input-source={source.kind} data-chat-message-id={message.id}>
        <ConversationDialogCard
          title={handoff || projectResult ? source.label : `${sourceLabel} · ${source.label}`}
          summary={{
            icon:remote ? <Monitor size={14}/> : projectResult ? <FileText size={14}/> : handoff ? <MessagesSquare size={14}/> : <CalendarClock size={14}/>,
            label:handoff || projectResult ? undefined : sourceLabel,
            title:remote ? remote.alias + ' · ' + plain(remote.body.slice(0,160)) : source.label,
            meta,
          }}
        >
          <div className="session-chat-sourced-content">
            {quoteCard}
            {parsed.text && <ConversationMarkdown content={parsed.text} messageId={message.id}
              projectId={projectId} projectPath={projectPath} onOpenFile={onOpenFile} onNavigate={onNavigate} />}
            <ConversationMessageAttachments items={parsed.attachments} projectId={projectId} projectPath={projectPath} onOpenFile={onOpenFile} />
            {message.channel_record?.images && <AiMessageImages attachments={message.channel_record.images} />}
            {report?.status !== 'sent' && report?.content && <ConversationCard summary={{icon:<FileText size={14}/>,title:'superAgent 汇报'}}>
              <ConversationMarkdown content={report.content} messageId={message.id + '-report'} projectId={projectId} onNavigate={onNavigate} />
            </ConversationCard>}
            {reportStatus && <p className="session-chat-status">{report?.error || reportStatus}</p>}
            {remote && <details className="session-chat-remote-info">
              <summary>消息信息</summary>
              <div>连接编号 <code>{remote.link}</code></div>
              {remote.reply && <div>回复任务 <code>{remote.reply}</code></div>}
              {remote.task && <div>任务编号 <code>{remote.task}</code></div>}
            </details>}
            {metadata}
          </div>
        </ConversationDialogCard>
      </article>
    </>;
  }
  if (automatic)
    return (
      <ConversationAutomaticContext
        message={message}
        context={automatic}
        copied={copied}
        onCopy={() => void copy()}
        projectPath={projectPath}
        projectId={projectId}
        onNavigate={onNavigate}
      />
    );
  const thinking = progressThinking([message]);
  const contentBlocks = message.content_blocks?.filter(
    block => block.type !== "thinking" && (block.type === "tool_use" || block.text.length > 0),
  ) ?? [];
  const lastBlock = message.content_blocks?.at(-1);
  if (
    message.role === "assistant" &&
    !message.text &&
    !contentBlocks.length &&
    !thinking &&
    !streaming
  )
    return null;
  if (message.phase === "error") {
    const summary = message.text.trim().split(/\r?\n/, 1)[0];
    const reconnect = message.error?.will_retry && summary.match(/^Reconnecting(?:\.\.\.|…)\s+(\d+\/\d+)$/i);
    const capacityWait = message.error?.will_retry && message.error.code === "server_overloaded";
    const outcomeUnknown = message.error?.code === "submission_unknown";
    const attempt = reconnect ? ` ${reconnect[1]}` : "";
    const label = capacityWait
      ? retrying ? `模型服务繁忙 · 等待自动重试${attempt}` : `模型服务重试${attempt} 已结束`
      : reconnect
      ? `${retrying ? "正在重连" : "重连"} ${reconnect[1]}${retrying ? "" : " 已结束"}`
      : message.error?.will_retry
        ? retrying ? "执行遇到错误，正在自动重试" : "重试已结束"
        : outcomeUnknown ? "本轮执行结果未知" : "本轮执行出错";
    const hint = !autoRetry && !message.error?.will_retry && !outcomeUnknown && (
      /insufficient_balance|insufficient balance/i.test(message.text)
        ? "当前 Provider 余额不足，本轮已停止。请在 Agent 配置中充值或切换到其他 Provider，然后新开会话。"
        : message.error?.code === "rate_limit"
          ? "上游服务因额度或速率限制拒绝了请求。"
          : message.error?.code === "provider_connection_failed"
            ? "无法连接当前 Provider。请检查网络、代理和 Provider 地址，然后重试。"
          : message.error?.code === "provider_unavailable" ||
              /no available accounts|api error:\s*503/i.test(message.text)
          ? "当前 Provider 暂时不可用，请检查服务状态或切换模型后重试。"
        : message.error?.code === "server_overloaded" ||
              /at capacity/i.test(message.text)
          ? "当前模型繁忙，本轮已停止。可稍后重试，或切换模型。"
          : /selected model.*(?:does not exist|may not exist|access)/i.test(message.text)
            ? "当前模型不存在或该 Provider 无访问权限，请检查 Provider 模型配置。"
            : message.error?.code === "model_mismatch"
              ? "Provider 实际路由到了不同模型。该结果未被当作所选模型，请检查 Provider 的模型映射或上游路由。"
            : "本轮已停止。请根据错误信息处理后再试。"
    );
    const retryHint = retrying ? capacityWait
      ? "模型服务要求等待后再试。任务会自动继续，可能需要几分钟，无需再发消息。"
      : "任务正在自动重试，无需再次发送消息。" : undefined;
    const preview = hint && summary ? summary : undefined;
    const renderCard = ({ title = preview ?? label, pending, action, error }: ConversationRetryPresentation) => (
      <article
        className="session-chat-message session-chat-error-notice"
        role="alert"
        data-phase="error"
        data-streaming="false"
        data-chat-message-id={message.id}
      >
        <ConversationCard
          className="session-chat-error-card"
          status={autoRetry?.status === "succeeded" ? "recovered"
            : retrying || pending ? "retrying"
            : message.error?.will_retry ? "ended" : "failed"}
          summary={{
            icon: pending ? <Loader2 size={14} className="session-chat-retry-spinner" /> : <AlertTriangle size={14} />,
            label: preview ? label : undefined,
            title,
            tooltip: reconnect || preview ? message.text : undefined,
            meta: !phone && message.timestamp && (
              <time
                dateTime={message.timestamp}
                title={`原生消息记录时间：${formatConversationTimestamp(message.timestamp)}（北京时间 · ${timeZone}）；不代表阶段开始时间`}
              >
                {formatConversationTimestamp(message.timestamp)}
              </time>
            ),
          }}
        >
          <div className="session-chat-error-detail">
            {message.text && (retrying || !message.error?.will_retry) && <p className="session-chat-error-original">{message.text}</p>}
            {(retryHint || hint) && <p className="session-chat-error-hint">{retryHint || hint}</p>}
          </div>
        </ConversationCard>
        <div className="session-chat-error-actions">
          {action}
          {onRetryTurn && <button type="button" onClick={onRetryTurn} aria-label="重试本轮" title="重试本轮">
            <RotateCw size={14} aria-hidden="true" />
          </button>}
          <button type="button" onClick={() => void copy()} aria-label={copied ? "已复制" : "复制错误信息"} title={copied ? "已复制" : "复制错误信息"}>
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          </button>
        </div>
        {error && <p className="session-chat-error-control-error" role="alert">{error}</p>}
      </article>
    );
    return (
      <ConversationRetryStatus retry={autoRetry} quotaHandoff={quotaHandoff} onCancel={onCancelRetry}>
        {renderCard}
      </ConversationRetryStatus>
    );
  }
  const channelQuote = message.channel_record?.quote;
  const quoteLabel = message.channel_record?.channel_time_ms != null ? 'QQ 引用' : '企微引用';
  const userContent = message.role === 'user' && (
    <div className={displayBatch?.length ? 'session-chat-user-text' : 'session-chat-user-content'}>
      {quoteCard}
      {channelQuote && <div className="session-chat-quote" role="group" aria-label={quoteLabel}>
        <div className="session-chat-quote-text">
          <strong>{quoteLabel}</strong>
          {channelQuote.text && <span>{channelQuote.text}</span>}
          <AiMessageImages attachments={channelQuote.images} quoted/>
        </div>
      </div>}
      {displayBatch?.length ? <ConversationBatchCard renderQuote={renderQuote} sentAt={message.timestamp} parts={displayBatch} projectId={projectId}
        projectPath={projectPath} onOpenFile={onOpenFile} agentName={agentName} onQuoteJump={onQuoteJump}/> :
        <UserMessageCard renderQuote={renderQuote} sentAt={observedAt} qqQuote={message.channel_record?.channel_time_ms != null ? channelQuote?.text : undefined}
            text={parsed.attachments.length && !parsed.attachments.some(item=>item.offset!==undefined) ? parsed.text.trimEnd() : parsed.text}
            items={parsed.attachments} projectId={projectId} projectPath={projectPath} onOpenFile={onOpenFile}/>}
    </div>
  );
  const finalHeading = <>{agentHeading}<span className="session-chat-progress-count">{stepCount} steps</span></>;
  const frame=<ConversationMessageFrame id={message.id} role={message.role} phase={message.phase}
      streaming={streaming} final={isFinal}
      heading={message.role === "assistant" && !compact && !steps
        ? agentHeading
        : undefined}
      bodyClass={message.role==='user' && !phone ? 'session-chat-body session-chat-body--card' : undefined}>
        {phone && message.role === 'user' && (
          <span className="phone-message-avatar" role="img" aria-label="我"><UserRound size={20}/></span>
        )}
        {steps && <ProgressMarker agent={agent} number={stepCount}/>}
        {steps && showStatistics && !streaming && !message.streaming &&
          <FinalStepMetadata message={message} previousStep={steps.previousStep}/>}
        {message.role === "user" ? (
          <>{userContent}{metadata}</>
        ) : (
          <>
            {!isFinal && (
              <div className="session-chat-metadata-row">{metadata}</div>
            )}
            {thinking && <ConversationThinking agentName={agentName} text={thinking.body} previewText={thinking.text}
              streaming={streaming && !message.text && lastBlock?.type === 'thinking'}/>}
            {contentBlocks.length ? (
              contentBlocks.map((block, index) =>
                block.type === "tool_use" ? (
                  <ConversationToolCall
                    key={`${message.id}:tool:${block.id}`}
                    block={block}
                  />
                ) : (
                  <ConversationMarkdown
                    key={`${message.id}:text:${block.index}:${index}`}
                    content={block.text}
                    messageId={`${message.id}-block-${block.index}`}
                    streaming={streaming}
                    projectPath={projectPath}
                    projectId={projectId}
                    onOpenFile={onOpenFile}
                    onNavigate={onNavigate}
                    turnId={compact ? undefined : message.turn_id}
                    generatedImages={generatedImages}
                  />
                ),
              )
            ) : message.text ? (
              <ConversationMarkdown
                content={message.text}
                messageId={message.id}
                streaming={streaming}
                projectPath={projectPath}
                projectId={projectId}
                onOpenFile={onOpenFile}
                onNavigate={onNavigate}
                turnId={compact ? undefined : message.turn_id}
                generatedImages={generatedImages}
              />
            ) : null}
            {!!message.attachments?.length && <ConversationMessageAttachments items={message.attachments} projectId={projectId}
              projectPath={projectPath} onOpenFile={onOpenFile} />}
          </>
        )}
        {streamStatus || (streaming && !isThinkingOnly(message) && (
          <span className="session-chat-caret" aria-label="正在输出" />
        ))}
      {message.channel_record?.images && <AiMessageImages attachments={message.channel_record.images} />}
      {message.channel_record?.error && <p className="session-chat-error">{message.channel_record.error}</p>}
      {isFinal && <footer className="session-chat-metadata-row session-chat-final-meta">
        {metadata}
        {(steps?.cacheNotices || answerNotices) && <div className="session-chat-final-cache">
          {steps?.cacheNotices}
          {answerNotices}
        </div>}
      </footer>}
    </ConversationMessageFrame>;
  if (steps) {
    return <ConversationProgressSection agent={agent} agentName={agentName} count={stepCount}
      active={streaming} reply={{heading:finalHeading,body:frame}}>
      {steps.children}
    </ConversationProgressSection>;
  }
  return <>{briefCard}{frame}</>;
});

/** Shared links and archives have plain transcript rows, with no live tool slots. */
export function recordedConversationRows(messages:ConversationMessage[], {archived=false, ...props}: {
  archived?: boolean;
} & Pick<ComponentProps<typeof ConversationBubble>, 'agent'|'agentName'|'projectId'|'projectPath'|'onOpenFile'|'onNavigate'|'onQuote'|'onQuoteJump'>) {
  const groups=groupConversationProgress(messages);
  const timings=conversationTimings(messages);
  const bubble=(message:ConversationMessage,compact=false,steps?:ReplySteps) =>
    <ConversationBubble key={archived && !compact ? 'answer' : message.id} {...props} message={message} compact={compact} streaming={false}
      steps={steps} showStatistics={!archived || message.phase==='final'} durationLabel={timings.get(message.id)?.label}/>;

  const rows:{key:string;node:ReactNode;message:ConversationMessage}[]=[];
  groups.forEach((group,index) => {
    if (group.kind==='message') {
      if (replyAfter(groups[index-1],group)) return;
      rows.push({key:group.id,message:group.message,node:bubble(group.message)});
    } else {
      const reply=replyAfter(group,groups[index+1]);
      const count=group.messages.length;
      const entries=group.messages.map((message, step) => (
        <div key={message.id} className="session-chat-progress-entry">
          <ProgressMarker agent={props.agent} number={step+1}/>
          {bubble(message,true)}
        </div>
      ));
      const node=reply ? bubble(reply.message,false,{progressCount:count,previousStep:group.messages[count-1],children:entries}) : (
        <ConversationProgressSection key={group.id} agent={props.agent} agentName={props.agentName}
          count={count} active={false} {...progressTiming(groups,index)}>
          {entries}
        </ConversationProgressSection>
      );
      rows.push({key:reply?.id ?? group.id,message:reply?.message ?? group.messages[0],node});
    }
  });
  return rows;
}

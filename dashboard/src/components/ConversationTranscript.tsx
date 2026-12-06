import { memo, useState, type ReactNode } from 'react';
import { AlertTriangle, CalendarClock, Check, ChevronDown, CircleCheck, Clock3, Copy, MessagesSquare, Quote, TerminalSquare } from 'lucide-react';
import type { QuotaHandoffProgress } from '../../../server/src/shared/quota-handoff-progress';
import type { AgentDescriptor } from '../lib/agents';
import type { ConversationMessage } from '../lib/api';
import { parseConversationInput } from '../lib/conversation-attachments';
import { parseBriefContext } from '../lib/conversation-brief-context';
import { automaticConversationContext } from '../lib/conversation-context';
import { isThinkingOnly, progressThinking } from '../lib/conversation-progress';
import { questionReplyDisplayText } from '../lib/conversation-question-reply';
import { makeConversationQuote, parseConversationQuote, shiftInputOffsets, splitQuotedInput, type ConversationQuote as QuoteData } from '../lib/conversation-quote';
import { isWaitingConversationInput, type TimelineMessage } from '../lib/conversation-timeline';
import { formatConversationTimestamp, formatElapsedEnglish } from '../lib/conversation-timing';
import { useDisplayClock } from '../lib/display-clock';
import { AgentIcon } from './AgentIcon';
import { AiMessageImages } from './AiMessageImages';
import { ConversationMessageAttachments } from './ConversationAttachments';
import { ConversationAutomaticContext } from './ConversationAutomaticContext';
import { ConversationBatchCard } from './ConversationBatchCard';
import { ConversationBriefContext } from './ConversationBriefContext';
import { MetadataTime } from './ConversationCacheDrop';
import { ConversationCard } from './ConversationCard';
import { ConversationDialogCard } from './ConversationDialogCard';
import { ConversationMarkdown } from './ConversationMarkdown';
import { ConversationMessageFrame } from './ConversationMessageFrame';
import { ConversationQuote } from './ConversationQuote';
import { ConversationRetryStatus, type ConversationRetry } from './ConversationRetryStatus';
import { ConversationStatisticsLabel, englishMetadataDuration, metadataDurationTitle, metadataTimestampTitle } from './ConversationStatisticsLabel';
import { ConversationThinking } from './ConversationThinking';
import { ConversationToolCall } from './ConversationToolCall';

export const timeColor=(seconds:number)=>seconds>=60?'var(--error)':seconds>=30?'#e57b18':'var(--text-muted)';

interface ProgressSummaryProps {
  agent: AgentDescriptor; agentName: string; count: number; active: boolean; timestamp?: string | null;
  progress?: import('../lib/api').ConversationProgressStatistics | null;
  progressScope?: 'total'|'turn'|'segment'; completed?: boolean; interrupted?: boolean;
  stepDuration?: number|null; stepRunning?: boolean; phaseSeconds?: number|null;
  progressPhase: 'calling'|'waiting'|'unknown'; turnDuration?: number|null; showStatistics?:boolean;
}

export function ConversationProgressSection({
  agent,
  agentName,
  count,
  active,
  timestamp,
  progress,
  progressScope,
  completed,
  interrupted,
  stepDuration,
  stepRunning,
  phaseSeconds,
  progressPhase,
  turnDuration,
  showStatistics=true,
  cacheNotices,
  children,
}: ProgressSummaryProps & {cacheNotices?: ReactNode; children: ReactNode}) {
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
          className="session-chat-agent session-chat-progress-toggle"
          aria-label={`${open ? "收起" : "展开"}进展（${count} 条）`}
          aria-expanded={open}
        >
          <ProgressSummary agent={agent} agentName={agentName} count={count} active={active} timestamp={timestamp} progress={progress} progressScope={progressScope} completed={completed} interrupted={interrupted} stepDuration={stepDuration} stepRunning={stepRunning} phaseSeconds={phaseSeconds} progressPhase={progressPhase} turnDuration={turnDuration} showStatistics={showStatistics}/>
          <ChevronDown size={14} className="session-chat-progress-chevron" />
        </summary>
        <div className="session-chat-progress-content">
          {open && cacheNotices}
          {children}
        </div>
      </details>
      {!open && cacheNotices}
    </section>
  );
}

function ProgressSummary({agent,agentName,count,active,timestamp,progress,progressScope='total',completed,interrupted,stepDuration,stepRunning,phaseSeconds,progressPhase,turnDuration,showStatistics=true}:ProgressSummaryProps) {
  return <>
          <span aria-hidden="true"><AgentIcon session={{agent}} className="h-[13px] w-[13px]" /></span>
          <span>{agentName}</span>
          <span className="session-chat-kind">progress</span>
          {showStatistics&&<span className="session-chat-progress-count">{count} {count === 1 ? "item" : "items"}</span>}
          {showStatistics&&timestamp&&<span className="session-chat-progress-time" aria-label="进展时间"><MetadataTime at={timestamp}/></span>}
          {showStatistics&&(progress||progressScope==='segment')&&<ConversationStatisticsLabel progress interval={!!progress&&!('segment' in progress)} statistics={progress?{...progress,sequence:0}:null}/>}
          {showStatistics&&active&&stepDuration!=null&&<time className="session-chat-progress-time" title={stepRunning?'Elapsed time for the current tool step':'Duration of the most recently completed tool step'}>Step {formatElapsedEnglish(stepDuration)}</time>}
          {showStatistics&&active&&<span className="session-chat-progress-time">{progressPhase}: <time style={{color:phaseSeconds==null?undefined:timeColor(phaseSeconds)}}>{phaseSeconds==null?'—':`${phaseSeconds}s`}</time></span>}
          {showStatistics&&(turnDuration!=null?<time className="session-chat-progress-time" style={{color:timeColor(turnDuration/1000)}} title="Elapsed time for this progress segment">Elapsed {formatElapsedEnglish(turnDuration)}</time>:progressScope==='segment'?<span className="session-chat-progress-time" title="Segment timing is unavailable">Elapsed —</span>:null)}
          {active ? <span className="session-chat-progress-live">In progress</span> : interrupted ? <span className="session-chat-progress-time">Interrupted</span> : completed ? <span className="session-chat-progress-time">Completed</span> : null}
  </>;
}

function InputDeliveryStatus({message}:{message:TimelineMessage}) {
  const pending=message.optimistic;
  const label=message.queued?'排队中':pending?.uncertain?'发送结果待确认':pending?.accepted?'等待 Agent 接收':pending?'提交中':'已发送';
  const delivered=label==='已发送';
  return <span className={`session-chat-input-delivery${delivered?' delivered':''}`} role="status" aria-label={label}
    title={delivered?'Agent 已接收':label}>
    {delivered?<Check size={13} aria-hidden="true"/>:<><Clock3 size={13} aria-hidden="true"/>{label}</>}
  </span>;
}

export const ConversationBubble = memo(function ConversationBubble({
  message,
  streaming,
  allowRaw = true,
  retrying = false,
  autoRetry,
  quotaHandoff,
  onCancelRetry,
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
  onRaw,
  active,
  beforeAnswer,
  generatedImages,
}: {
  active: boolean;
  beforeAnswer?: ReactNode;
  generatedImages?: ReadonlyMap<string,string>;
  allowRaw?: boolean;
  durationLabel?: string;
  retrying?: boolean;
  autoRetry?: ConversationRetry;
  quotaHandoff?: QuotaHandoffProgress;
  onCancelRetry?: () => Promise<void>;
  onCancelQueued?: () => Promise<void>;
  onRaw?: () => void;
  message: ConversationMessage;
  streaming: boolean;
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
  const timeZone = useDisplayClock();
  const [copied, setCopied] = useState(false),
    [cancelling, setCancelling] = useState(false);
  const visibleText = questionReplyDisplayText(message);
  const waitingInput = isWaitingConversationInput(message);
  const observedAt = compact ? message.statistics?.item_at ?? message.timestamp : message.timestamp;
  const rawParsed =
    message.role === "user"
      ? message.attachments
        ? { text: visibleText, attachments: message.attachments }
        : parseConversationInput(visibleText)
      : { text: message.text, attachments: [] };
  const brief = message.role === 'user' ? parseBriefContext(rawParsed.text) : null;
  const briefCard = brief && (
    <ConversationBriefContext context={brief.context} messageId={message.id} active={active}
      projectId={projectId} projectPath={projectPath} onNavigate={onNavigate} />
  );
  const currentInput = brief ? {text: brief.input, attachments: shiftInputOffsets(rawParsed.attachments, -brief.prefixLength)} : rawParsed;
  const parsed = message.role === 'user' && !message.batch?.length
    ? splitQuotedInput(currentInput.text,currentInput.attachments) : {...currentInput,quote:undefined};
  const displayBatch = message.batch?.map((part,index) => brief && index === 0 ? {...part,
    text: part.text.slice(brief.prefixLength), attachments: shiftInputOffsets(part.attachments, -brief.prefixLength)} : part);
  const quoteButton = onQuote && !streaming && !message.streaming && !message.queued && !waitingInput &&
    message.phase !== 'error' && !message.presentation && !message.input_source &&
    (parsed.text.trim() || parsed.attachments.length || message.content_blocks?.some(block => block.type === 'text' && block.text.trim()))
    ? <button type="button" className="session-chat-quote-action" aria-label="引用这条消息" title="引用" onClick={() => {
        const source = displayBatch?.length ? displayBatch.map(part =>
          part.text.slice(parseConversationQuote(part.text)?.prefixLength ?? 0) || part.attachments.map(item => item.name).join('、'),
        ).join('\n\n') : parsed.text.trim() || parsed.attachments.map(item => item.name).join('、') ||
          message.content_blocks?.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n');
        const quote = source && makeConversationQuote(message.id, message.role, source);
        if (quote) onQuote(quote);
      }}><Quote size={13}/></button>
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
  const headerMetadata = message.role === "assistant" && !compact && message.phase === "final";
  const agentHeading = <>
    <span aria-hidden="true"><AgentIcon session={{agent}} className="h-[13px] w-[13px]" /></span>
    <span>{agentName}</span>
    {headerMetadata && <span className="session-chat-kind"><CircleCheck size={13} aria-hidden="true" />Final answer</span>}
    {streaming && <span className="session-chat-writing">正在输出</span>}
  </>;
  const usage = showStatistics && message.role === "assistant" && (message.statistics || compact || message.phase === "final") && (
    <ConversationStatisticsLabel
      statistics={message.statistics??null}
      interval={message.phase === "commentary"||!!message.streaming}
    />
  );
  const metadata =
    compact && streaming ? (
      <span className="session-chat-message-meta">
        <span className="session-chat-progress-updating">Streaming</span>
        {showStatistics&&<ConversationStatisticsLabel statistics={message.statistics??null} interval/>}
      </span>
    ) : (
      <span className="session-chat-message-meta">
        {headerMetadata && <span className="session-chat-final-identity">{agentHeading}</span>}
        {deliveredReport && <span className="session-chat-kind">
          已投递{deliveredReport.delivered_content == null && deliveredReport.content && ' · 历史仅留汇报正文'}
        </span>}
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
        {observedAt && Number.isFinite(Date.parse(observedAt)) ? (
          <time
            aria-label={compact ? "进展完成时间" : undefined}
            dateTime={observedAt}
            title={waitingInput?'提交时间':metadataTimestampTitle({...message,timestamp:observedAt}, compact)}
          >
            {formatConversationTimestamp(observedAt)}
          </time>
        ) : compact ? (
          <span className="session-chat-progress-time-unknown">
            Time pending
          </span>
        ) : null}
        {!headerMetadata && usage}
        {showStatistics && durationLabel && (
          <span
            className="session-chat-message-duration"
            title={metadataDurationTitle(message.phase)}
          >
            {englishMetadataDuration(durationLabel)}
          </span>
        )}
        {compact && streaming && (
          <span className="session-chat-progress-updating">Streaming</span>
        )}
        {message.role==='user'&&<InputDeliveryStatus message={message}/>}
        {quoteButton}
        {!compact && message.role==='assistant' && (
          <button
            type="button"
            onClick={() => void copy()}
            aria-label="复制Agent 回复"
            title={copied ? "Copied" : "Copy message"}
          >
            {copied ? <Check size={13} /> : <Copy size={13} />}
          </button>
        )}
        {headerMetadata && usage}
      </span>
    );
  const automatic =
    message.role === "user" ? automaticConversationContext(message.text) : null;
  if (message.presentation === "compaction_summary")
    return (
      <ConversationAutomaticContext
        message={message}
        context={{
          kind: "compaction_summary",
          label: "Compaction summary",
          source: agent.label,
        }}
        copied={copied}
        onCopy={() => void copy()}
        projectPath={projectPath}
        projectId={projectId}
        onNavigate={onNavigate}
        active={active}
      />
    );
  if (message.role === 'user' && message.input_source) {
    const scheduled = message.input_source.kind === 'scheduled';
    const projectResult = message.input_source.kind === 'project_result';
    const handoff = message.input_source.kind === 'agent_handoff';
    const report = projectResult ? channelReport : undefined;
    let reportStatus: string | undefined;
    switch (report?.status) {
      case 'pending': reportStatus = report.error ? '待重试' : report.content ? '待投递' : '等待评估'; break;
      case 'sending': reportStatus = '正在处理'; break;
      case 'sent': reportStatus = '已投递'; break;
      case 'failed': reportStatus = '汇报失败'; break;
      case 'cancelled':
        reportStatus = report.error === 'superAgent 已保留在网页' || report.error === '项目经理已保留在网页' ? '留在网页'
          : report.error === '已在网页查看或处理' ? '网页已查看或处理' : '已跳过';
        break;
    }
    const sourceLabel = scheduled ? '定时任务' : '平台消息';
    return <>
      {briefCard}
      <article className="session-chat-sourced" data-input-source={message.input_source.kind} data-chat-message-id={message.id}>
        <ConversationDialogCard
          active={active}
          title={handoff || projectResult ? message.input_source.label : `${sourceLabel} · ${message.input_source.label}`}
          summary={
            <>
              {!projectResult && (handoff ? <MessagesSquare size={14} /> : <CalendarClock size={14} />)}
              {!handoff && !projectResult && <span>{sourceLabel}</span>}
              <strong title={message.input_source.label}>{message.input_source.label}</strong>
              {reportStatus && <span className="conversation-project-result-state">{reportStatus}</span>}
              {(scheduled || handoff) && message.timestamp && Number.isFinite(Date.parse(message.timestamp)) && (
                <time dateTime={message.timestamp} title="发送时间">
                  {formatConversationTimestamp(message.timestamp)}
                </time>
              )}
              {message.queued && <span>已排队</span>}
              {!projectResult && <span className="conversation-question-expand">查看详情</span>}
            </>
          }
        >
          <div className="session-chat-sourced-content">
            {quoteCard}
            {parsed.text && <ConversationMarkdown content={parsed.text} messageId={message.id}
              projectId={projectId} projectPath={projectPath} onOpenFile={onOpenFile} onNavigate={onNavigate} />}
            <ConversationMessageAttachments items={parsed.attachments} projectId={projectId} projectPath={projectPath} onOpenFile={onOpenFile} />
            {message.channel_record?.images && <AiMessageImages attachments={message.channel_record.images} />}
            {report?.status !== 'sent' && report?.content && <ConversationCard summary="superAgent 汇报">
              <ConversationMarkdown content={report.content} messageId={message.id + '-report'} projectId={projectId} onNavigate={onNavigate} />
            </ConversationCard>}
            {reportStatus && <p className="session-chat-status">{report?.error || reportStatus}</p>}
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
        active={active}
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
    return (
      <article
        className="session-chat-message session-chat-error-notice"
        role="alert"
        data-phase="error"
        data-streaming="false"
        data-recovered={autoRetry?.status === "succeeded"}
        data-retrying={
          retrying ||
          (!!autoRetry &&
            ["waiting", "submitting", "running"].includes(autoRetry.status))
        }
        data-retry-ended={!!message.error?.will_retry && !retrying}
        data-chat-message-id={message.id}
      >
        <div className="session-chat-error-heading">
          <AlertTriangle size={16} />
          {autoRetry ? (
            <ConversationRetryStatus retry={autoRetry} quotaHandoff={quotaHandoff} onCancel={onCancelRetry} />
          ) : (
            <strong title={reconnect ? message.text : undefined}>
              {reconnect
                ? `${retrying ? "正在重连" : "重连"} ${reconnect[1]}${retrying ? "" : " 已结束"}`
                : message.error?.will_retry
                  ? retrying ? "执行遇到错误，正在自动重试" : "重试已结束"
                  : "本轮执行出错"}
            </strong>
          )}
          {message.timestamp && (
            <time
              dateTime={message.timestamp}
              title={`原生消息记录时间：${formatConversationTimestamp(message.timestamp)}（浏览器时间 · ${timeZone}）；不代表阶段开始时间`}
            >
              {formatConversationTimestamp(message.timestamp)}
            </time>
          )}
        </div>
        {!reconnect && summary && (
          <span className="session-chat-error-original" title={message.text}>{summary}</span>
        )}
        {!autoRetry && !message.error?.will_retry ? (
          <span className="session-chat-error-hint">
            {/insufficient_balance|insufficient balance/i.test(message.text)
              ? "当前 Provider 余额不足，本轮已停止。请在 Agent 配置中充值或切换到其他 Provider，然后新开会话。"
              : message.error?.code === "rate_limit"
                ? "上游服务因额度或速率限制拒绝了请求。"
                : message.error?.code === "provider_connection_failed"
                  ? "无法连接当前 Provider。请检查网络、代理和 Provider 地址，然后重试。"
                : message.error?.code === "provider_unavailable" ||
                    /no available accounts|api error:\s*503/i.test(message.text)
                ? "当前 Claude Provider 暂无可用账号，本轮未执行。请更新 Provider 凭据或切换到其他模型，然后重试。"
              : message.error?.code === "server_overloaded" ||
                    /at capacity/i.test(message.text)
                ? "当前模型繁忙，本轮已停止。可稍后重试，或在原始终端切换模型。"
                : /selected model.*(?:does not exist|may not exist|access)/i.test(message.text)
                  ? "当前模型不存在或该 Provider 无访问权限，请检查 Provider 模型配置。"
                  : message.error?.code === "model_mismatch"
                    ? "Provider 实际路由到了不同模型。该结果未被当作所选模型，请检查 Provider 的模型映射或上游路由。"
                  : "本轮已停止。请根据错误信息处理后再试。"}
          </span>
        ) : null}
        <div className="session-chat-error-actions">
          {allowRaw && onRaw && (
            <button type="button" onClick={onRaw} aria-label="查看原始终端" title="查看原始终端">
              <TerminalSquare size={14} aria-hidden="true" />
            </button>
          )}
          <button type="button" onClick={() => void copy()} aria-label={copied ? "已复制" : "复制错误信息"} title={copied ? "已复制" : "复制错误信息"}>
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
          </button>
        </div>
      </article>
    );
  }
  const userContent = message.role === 'user' && (
    <div className="session-chat-user-text">
      {quoteCard}
      {displayBatch?.length?<ConversationBatchCard sentAt={message.timestamp} parts={displayBatch} projectId={projectId} projectPath={projectPath} onOpenFile={onOpenFile} agentName={agentName} onQuoteJump={onQuoteJump}/>:<ConversationMessageAttachments
        text={
          parsed.attachments.length &&
          !parsed.attachments.some((item) => item.offset !== undefined)
            ? parsed.text.trimEnd()
            : parsed.text
        }
        items={parsed.attachments}
        projectId={projectId}
        projectPath={projectPath}
        onOpenFile={onOpenFile}
      />}
    </div>
  );
  return <>
    {briefCard}
    <ConversationMessageFrame id={message.id} role={message.role} phase={message.phase}
      streaming={streaming} final={headerMetadata}
      heading={message.role === "assistant" && !compact
        ? headerMetadata ? <div className="session-chat-metadata-row session-chat-final-meta">{metadata}</div> : agentHeading
        : undefined}
      bodyClass={displayBatch?.length ? "session-chat-body session-chat-body--batch" : undefined}>
        {message.role === "user" ? (
          <>{userContent}{metadata}</>
        ) : (
          <>
            {!headerMetadata && (
              <div className="session-chat-metadata-row">{metadata}</div>
            )}
            {thinking && <ConversationThinking agentName={agentName} text={thinking.body} previewText={thinking.text}
              streaming={streaming && !message.text && lastBlock?.type === 'thinking'}/>}
            {beforeAnswer}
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
                generatedImages={generatedImages}
              />
            ) : null}
            {!!message.attachments?.length && <ConversationMessageAttachments items={message.attachments} projectId={projectId}
              projectPath={projectPath} onOpenFile={onOpenFile} />}
          </>
        )}
        {streaming && !isThinkingOnly(message) && (
          <span className="session-chat-caret" aria-label="正在输出" />
        )}
      {message.channel_record?.images && <AiMessageImages attachments={message.channel_record.images} />}
      {message.channel_record?.error && <p className="session-chat-error">{message.channel_record.error}</p>}
    </ConversationMessageFrame>
  </>;
});

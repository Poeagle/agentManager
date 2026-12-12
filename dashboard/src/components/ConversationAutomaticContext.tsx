import {useDisplayClock} from '../lib/display-clock';
import {Copy,Check,Info,CodeXml,List} from 'lucide-react';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {api, type ConversationMessage} from '../lib/api';
import {formatConversationTimestamp,formatElapsedEnglish} from '../lib/conversation-timing';
import { copyConversationText } from '../lib/conversation-clipboard';
import {ConversationMarkdown} from './ConversationMarkdown';
import {ConversationDialogCard} from './ConversationDialogCard';
import {automaticContextMarkdown} from '../lib/conversation-context';
type RawContext = { sessionId: string; records: ConversationMessage[]; before?: string };
export type ContextEntry = ConversationMessage & { context: { kind: string; label: string; source: string; plainText?: boolean; raw?: RawContext } };
type ContextLocation = { projectPath?: string; projectId: string | null; onNavigate: () => void };

const environmentFields = [
  ['cwd', '当前工作目录'], ['shell', 'Shell'], ['current_date', '会话日期'], ['timezone', '时区'],
] as const;
const environmentLabels: Record<string, string> = {
  unrestricted: '不受文件沙箱限制', disabled: '已禁用', enabled: '已启用',
  'read-only': '只读', 'workspace-write': '工作区可写',
};

function EnvironmentDetails({ text, fallback }: { text: string; fallback: ReactNode }) {
  const parsed = new DOMParser().parseFromString(text.trim(), 'application/xml');
  const root = parsed.documentElement;
  if (root.localName !== 'environment_context') return fallback;
  const fields: Array<{ label: string; values: string[] }> = [];
  for (const [tag, label] of environmentFields) {
    const value = root.querySelector(`:scope > ${tag}`)?.textContent.trim();
    if (value) fields.push({ label, values: [value] });
  }

  const roots = [...root.querySelectorAll('filesystem > workspace_roots > root')]
    .map(node => node.textContent.trim()).filter(Boolean);
  if (roots.length) fields.push({ label: '工作区根目录', values: roots });
  for (const [selector, label] of [
    ['filesystem > permission_profile > file_system', '文件系统访问'],
    ['filesystem > permission_profile', '权限配置'],
    ['filesystem > permission_profile > network', '网络访问'],
  ]) {
    const entry = root.querySelector(selector);
    const value = entry?.getAttribute('type') || entry?.textContent.trim();
    if (value) {
      const display = Object.hasOwn(environmentLabels, value) ? environmentLabels[value] : value;
      fields.push({ label, values: [display] });
    }
  }
  if (!fields.length) return fallback;

  return <>
    <dl className="conversation-environment-fields">
      {fields.map(({ label, values }) => <div key={label}>
        <dt>{label}</dt>
        <dd>{values.map((value, index) => <span key={index}>{value}</span>)}</dd>
      </div>)}
    </dl>
    <details className="conversation-environment-raw">
      <summary>查看原始 XML</summary>
      <pre>{text}</pre>
    </details>
  </>;
}

export function ConversationAutomaticContext({message,context,copied,onCopy,projectPath,projectId,onNavigate,active=true,compact=false}:ContextLocation & {
  message: ConversationMessage;
  context: ContextEntry['context'];
  copied: boolean;
  onCopy: (text: string) => void;
  active?: boolean;
  compact?: boolean;
}) {
  useDisplayClock();
  const [showRaw, setShowRaw] = useState(false);
  const [history, setHistory] = useState<ConversationMessage[]>();
  const [failed, setFailed] = useState(false);
  const source = showRaw ? context.raw : undefined;
  const sessionId = source?.sessionId;
  const before = source?.before;
  useEffect(() => {
    if (!sessionId || !before || failed) return;
    const controller = new AbortController();
    async function load(id: string, cursor: string | undefined) {
      const items: ConversationMessage[] = [];
      while (cursor && !controller.signal.aborted) {
        const page = await api.agent.conversationContext(id, cursor, controller.signal);
        items.push(...page.startup_context);
        cursor = page.context_before;
      }
      if (!controller.signal.aborted) setHistory(items);
    }
    void load(sessionId, before).catch(() => { if (!controller.signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [sessionId, before, failed]);
  const raw = useMemo(() => {
    if (!source || (source.before && !history)) return;
    const unique = new Map([...source.records, ...history ?? []].map(record => [record.id, record]));
    return [...unique.values()].sort((a,b) => (a.sequence ?? Infinity) - (b.sequence ?? Infinity))
      .map(record => record.text).join('\n\n');
  }, [source, history]);
  function resetView() {
    setShowRaw(false);
    setHistory(undefined);
    setFailed(false);
  }
  const isSummary=context.kind==='compaction_summary';
  const heading=isSummary?'Conversation summary':`自动信息 · ${context.label}`;
  const metrics=message.compaction;
  const markdown = context.plainText ? <div className="whitespace-pre-wrap break-words">{message.text}</div> : <ConversationMarkdown content={isSummary?message.text:automaticContextMarkdown(message.text)}
    messageId={`${message.id}-details`} projectPath={projectPath} projectId={projectId} onNavigate={onNavigate}/>;
  const tokenCount=(value:number)=>new Intl.NumberFormat('zh-CN').format(value);
  const summaryMetrics=isSummary&&metrics?.before_tokens!=null&&metrics.after_tokens!=null
    ? `${tokenCount(metrics.before_tokens)} tokens → ${tokenCount(metrics.after_tokens)} tokens${metrics.duration_ms!=null?` · ${formatElapsedEnglish(metrics.duration_ms)}`:''}`
    : null;
  const showTimestamp=!compact&&!!message.timestamp;
  const meta=(summaryMetrics||context.source||showTimestamp)&&<>
    {summaryMetrics&&<span>{summaryMetrics}</span>}
    {context.source&&<span title={context.source}>{context.source}</span>}
    {showTimestamp&&<time dateTime={message.timestamp!}>{formatConversationTimestamp(message.timestamp)}</time>}
  </>;
  return <article className="conversation-auto-context" data-chat-message-id={message.id} data-context-kind={context.kind}>
    <ConversationDialogCard active={active} title={heading} dialogClassName="conversation-auto-context-dialog" onClose={resetView}
      summary={{icon:<Info size={14}/>,label:compact||isSummary?undefined:'自动信息',title:isSummary&&!compact?heading:context.label,meta}}
      actions={<>
      {context.raw && <button className="conversation-auto-dialog-copy" type="button" onClick={() => showRaw ? resetView() : setShowRaw(true)}>
        {source ? <><List size={14}/>分组查看</> : <><CodeXml size={14}/>全部原文</>}
      </button>}
      <button className="conversation-auto-dialog-copy disabled:opacity-50" type="button" disabled={!!source && !raw} onClick={() => onCopy(raw ?? message.text)}
        aria-label={isSummary?'Copy conversation summary':`复制${heading}`} title={copied?'Copied':'Copy'}>
        {copied?<Check size={14}/>:<Copy size={14}/>} {copied?'Copied':'Copy'}
      </button></>}>
      <div className="conversation-auto-context-body"><div className="conversation-auto-dialog-meta">{context.source&&<span>{context.source}</span>}{message.timestamp&&<time>{formatConversationTimestamp(message.timestamp)}</time>}</div>
        {source && failed && <div role="alert">上下文读取失败 <button type="button" onClick={() => setFailed(false)}>重试</button></div>}
        {source && !failed && raw === undefined && <span role="status">正在读取会话上下文…</span>}
        {source && raw !== undefined && <pre className="conversation-context-raw">{raw || '暂无已记录的上下文'}</pre>}
        {!source && (context.kind==='environment' ? <EnvironmentDetails text={message.text} fallback={markdown}/> : markdown)}
      </div>
    </ConversationDialogCard>
  </article>;
}

export function ConversationSessionContext({entries, onOpenChange, status, ...location}: ContextLocation & {
  entries: ContextEntry[]; onOpenChange?: (open: boolean) => void; status?: ReactNode;
}) {
  const [copiedId, setCopiedId] = useState<string>();
  return <details className="session-chat-context-panel" onToggle={event => onOpenChange?.(event.currentTarget.open)} onKeyDown={event => {
    if (event.key !== 'Escape' || !event.currentTarget.open
      || !(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    event.stopPropagation();
    event.currentTarget.open = false;
    event.currentTarget.querySelector('summary')?.focus();
  }}>
    <summary>会话上下文{entries.length > 0 && ` · ${entries.length}`}</summary>
    <ul className="session-chat-context-list" aria-label="已注入的上下文">
      {status && <li>{status}</li>}
      {entries.map(entry => <li key={entry.id}>
        <ConversationAutomaticContext {...location}
          message={entry}
          context={entry.context}
          copied={copiedId === entry.id}
          onCopy={text => void copyConversationText(text)
            .then(() => setCopiedId(entry.id))
            .catch(() => setCopiedId(undefined))}
          compact
        />
      </li>)}
    </ul>
  </details>;
}

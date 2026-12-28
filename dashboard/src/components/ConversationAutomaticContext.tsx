import {Copy,Check,Info,CodeXml,List,ChevronRight} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {ConversationMessage} from '../lib/api';
import {ConversationBoundary} from './ConversationBoundary';
import {formatConversationTimestamp} from '../lib/conversation-timing';
import { copyConversationText } from '../lib/conversation-clipboard';
import {ConversationMarkdown} from './ConversationMarkdown';
import {Dialog} from './Dialog';
import {ConversationDialogCard} from './ConversationDialogCard';
import {automaticContextMarkdown} from '../lib/conversation-context';
export type ContextEntry = ConversationMessage & { original?: string; context: { kind: string; label: string; source: string; plainText?: boolean } };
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
      <pre className="source-code">{text}</pre>
    </details>
  </>;
}

export function ConversationAutomaticContext({message,context,copied,onCopy,projectPath,projectId,onNavigate,active=true}:ContextLocation & {
  message: ConversationMessage;
  context: ContextEntry['context'];
  copied: boolean;
  onCopy: (text: string) => void;
  active?: boolean;
}) {
  const timestamp = message.timestamp ? formatConversationTimestamp(message.timestamp) : undefined;
  const isSummary=context.kind==='compaction_summary';
  const heading=isSummary?context.label:`自动信息 · ${context.label}`;
  const metrics=message.compaction;
  // A native boundary can arrive separately from its summary text.
  const divider=isSummary&&metrics&&<ConversationBoundary kind="compact" timestamp={message.timestamp}
    {...metrics}/>;
  if(divider&&!message.text.trim())return divider;
  const markdown = context.plainText ? <div className="conversation-text">{message.text}</div> : <ConversationMarkdown content={isSummary?message.text:automaticContextMarkdown(message.text)}
    messageId={`${message.id}-details`} projectPath={projectPath} projectId={projectId} onNavigate={onNavigate}/>;
  const meta=!divider&&(context.source||timestamp)&&<>
    {context.source&&<span title={context.source}>{context.source}</span>}
    {timestamp&&<time dateTime={message.timestamp!}>{timestamp}</time>}
  </>;
  return <>
    {divider}
    <article className="conversation-auto-context" data-chat-message-id={message.id} data-context-kind={context.kind}>
    <ConversationDialogCard active={active} title={heading} triggerLabel={isSummary?'查看压缩摘要':undefined}
      summary={{icon:<Info size={14}/>,label:isSummary?undefined:'自动信息',title:context.label,meta}}
      actions={<>
        <div className="conversation-auto-dialog-meta">
          {context.source && <span title={context.source}>{context.source}</span>}
          {timestamp && <time dateTime={message.timestamp!} title={timestamp}>{timestamp}</time>}
        </div>
        <button className="conversation-auto-dialog-copy" type="button" onClick={() => onCopy(message.text)}
          aria-label={isSummary?'复制压缩摘要':`复制${heading}`} title={copied?'已复制':'复制'}>
          {copied?<Check size={14}/>:<Copy size={14}/>} <span>{copied?'已复制':'复制'}</span>
        </button>
      </>}>
      <div className="conversation-auto-context-body">
        {context.kind==='environment' ? <EnvironmentDetails text={message.text} fallback={markdown}/> : markdown}
      </div>
    </ConversationDialogCard>
  </article></>;
}

const platformKinds = new Set([
  'platform_info', 'platform_skills', 'agent_docs', 'shared_resources', 'memory_titles',
  'shared_skill_catalog', 'knowledge',
]);
const nativeKinds = new Set(['system', 'skills', 'permissions', 'environment', 'agents', 'model', 'date', 'workspace']);
const groupNames = ['superAgent 提示词', '平台', 'agent 自带', 'AGENTS.md', '其他'] as const;
type GroupName = typeof groupNames[number];
type PromptSection = ContextEntry & { tokens: number };
const formatTokens = (tokens: number) => `约 ${tokens.toLocaleString('zh-CN')} tokens`;

function groupPrompts(entries: ContextEntry[]) {
  const groups = groupNames.map(name => ({name, sections: [] as PromptSection[], tokens: 0}));
  const [role, platform, native, agentsFile, other] = groups;
  let total = 0;
  for (const entry of entries) {
    const kind = entry.context.kind;
    const group = kind === 'channel_role' ? role
      : kind === 'project_rules' && entry.context.source.startsWith('AGENTS.md') ? agentsFile
      : platformKinds.has(kind) ? platform : nativeKinds.has(kind) ? native : other;
    // Match the context breakdown's character estimate. Display-only session metadata costs no prompt tokens.
    const tokens = entry.original ? Math.ceil(Array.from(entry.original).length / 3) : 0;
    group.sections.push({...entry, tokens});
    group.tokens += tokens;
    total += tokens;
  }
  return { groups: groups.filter(group => group.sections.length), total };
}

function PromptContent({entry, ...location}: ContextLocation & {entry: PromptSection}) {
  const {context, text, original, timestamp, tokens} = entry;
  const markdown = <ConversationMarkdown content={text} messageId={entry.id} {...location}/>;
  return <section className="prompt-section">
    <div className="prompt-section-heading">
      <h4>{context.label}</h4>
      {context.source && <span title={context.source}>{context.source}</span>}
      {timestamp && <time dateTime={timestamp}>{formatConversationTimestamp(timestamp)}</time>}
      <span>{tokens ? formatTokens(tokens) : '会话资料 · 未计入'}</span>
    </div>
    {context.kind === 'environment' ? <EnvironmentDetails text={original ?? text} fallback={markdown}/> : markdown}
  </section>;
}

function PromptDialog({title, sections, raw, close, ...location}: ContextLocation & {
  title: string; sections?: PromptSection[]; raw: string; close: () => void;
}) {
  const [showRaw, setShowRaw] = useState(false);
  const [copyStatus, setCopyStatus] = useState('复制原文');
  const toggle = showRaw ? '分段查看' : '本组原文';
  return <Dialog dismissOnTap title={title} size="image" width={1120} onClose={close} className="conversation-detail-dialog"
    actions={<>
      {sections && raw && <button type="button" className="conversation-auto-dialog-copy" aria-label={toggle} title={toggle}
        onClick={() => setShowRaw(!showRaw)}>
        {showRaw ? <List size={14}/> : <CodeXml size={14}/>}<span>{toggle}</span>
      </button>}
      {raw && <button type="button" className="conversation-auto-dialog-copy" aria-label={copyStatus} title={copyStatus}
        onClick={() => void copyConversationText(raw).then(() => setCopyStatus('已复制')).catch(() => setCopyStatus('复制失败'))}>
        {copyStatus === '已复制' ? <Check size={14}/> : <Copy size={14}/>}<span>{copyStatus}</span>
      </button>}
    </>}>
    <div className="conversation-auto-context-body">
      {showRaw || !sections ? <pre className="conversation-context-raw source-code">{raw}</pre> :
        sections.map(entry => <PromptContent key={entry.id} entry={entry} {...location}/>)}
    </div>
  </Dialog>;
}

export function ConversationSessionContext({entries, records, status, onOpenChange, ...location}: ContextLocation & {
  entries: ContextEntry[]; records?: ConversationMessage[]; status?: ReactNode; onOpenChange?: (open: boolean) => void;
}) {
  const [selected, setSelected] = useState<GroupName | '原文'>();
  const panel = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    const element = panel.current;
    // The prompt dialog is rendered in a portal outside the panel.
    if (!element || selected) return;
    const dismiss = (event: MouseEvent) => {
      if (element.open && !event.composedPath().includes(element)) element.open = false;
    };
    document.addEventListener('click', dismiss, true);
    return () => document.removeEventListener('click', dismiss, true);
  }, [selected]);
  const {groups, total} = useMemo(() => groupPrompts(entries), [entries]);
  const current = groups.find(group => group.name === selected);
  const raw = useMemo(() => {
    if (current) return current.sections.map(section => section.original).filter(Boolean).join('\n\n');
    if (selected === '原文') return records?.map(record => record.text).join('\n\n') ?? '';
    return '';
  }, [current, selected, records]);
  return <details ref={panel} className="session-chat-context-panel" onToggle={event => onOpenChange?.(event.currentTarget.open)} onKeyDown={event => {
    if (event.key !== 'Escape' || !event.currentTarget.open
      || !(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
    event.stopPropagation();
    event.currentTarget.open = false;
    event.currentTarget.querySelector('summary')?.focus();
  }}>
    <summary>会话上下文</summary>
    <div className="session-chat-context-list">
      {status}
      {entries.length > 0 && <>
        <div className="prompt-overview">
          <strong>首轮系统提示词</strong>
          <span>{total ? formatTokens(total) : '暂无首轮原文'}</span>
          {!!records?.length && <button type="button" aria-haspopup="dialog" onClick={() => setSelected('原文')}>启动原文</button>}
        </div>
        <ul aria-label="已注入的上下文">
          {groups.map(({name, sections, tokens}) => {
            const percentage = total ? tokens / total * 100 : 0;
            return <li key={name} className={name==='superAgent 提示词' ? 'prompt-role' : undefined}>
              <button type="button" disabled={!sections.length} aria-haspopup="dialog" onClick={() => setSelected(name)}>
                <strong>{name}</strong>
                {tokens ? <>
                  <span className="prompt-share" aria-hidden="true"><span style={{width: `${percentage}%`}}/></span>
                  <span>{formatTokens(tokens)}</span>
                  <span>{percentage.toFixed(1)}%</span>
                </> : <span className="prompt-unavailable">{sections.length ? '仅会话资料' : '暂无记录'}</span>}
                {sections.length > 0 && <ChevronRight size={14} aria-hidden="true"/>}
              </button>
            </li>;
          })}
        </ul>
        {total > 0 && <p>仅统计已记录的可见原文，每 3 个字符约 1 Token。</p>}
      </>}
    </div>
    {selected && <PromptDialog {...location} title={selected === '原文' ? '启动原文' : `系统提示词 · ${selected}`}
      close={() => setSelected(undefined)} sections={current?.sections}
      raw={raw}/>}
  </details>;
}

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link2 } from 'lucide-react';
import { ApiError, type ConversationMessage } from '../lib/api';
import { builtinAgentDescriptors, sessionAgent } from '../lib/agents';
import { groupConversationProgress } from '../lib/conversation-progress';
import { applyTheme } from '../lib/themes';
import { ConversationBubble, ConversationProgressSection } from './ConversationTranscript';
import { ConversationComposerEditor } from './ConversationComposerEditor';
import { ConversationImagePreviewRoot } from './ConversationImagePreview';
import { ConversationReadingWorkspace } from './ConversationReadingTools';
import { ConversationSendButton } from './ConversationSendButton';
import { sharedConversationMessage, tabShareApi, tabShareLabels } from '../lib/tab-share';
import './SessionConversation.css';

const invalidLink = '共享链接无效、已过期或已撤销';
const statuses: Record<string, string> = {
  pending: '等待启动', launching: '正在启动', running: '已连接', detached: '连接已分离',
  released: '待连接', completed: '已结束', failed: '运行失败', cancelled: '已停止',
};

type SharedTab = Awaited<ReturnType<typeof tabShareApi.read>>;
type SharedMessage = SharedTab['messages'][number];
const emptyMessages: SharedMessage[] = [];
const ignore = () => {};

function mergeMessages(older: SharedMessage[], newer: SharedMessage[]) {
  return [...new Map([...older, ...newer].map(message => [message.id, message])).values()];
}

function SharedConversation({ token }: { token: string }) {
  const [page, setPage] = useState<SharedTab | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [input, setInput] = useState('');
  const [guardToken, setGuardToken] = useState<string>();
  const [sending, setSending] = useState(false);
  const [expired, setExpired] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const readingRoot = useRef<HTMLElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const loadAttachment = useCallback((id: string, signal: AbortSignal) => tabShareApi.attachment(token, id, signal), [token]);
  const pinned = useRef(true);
  const prependHeight = useRef<number | undefined>(undefined);
  const latest = useQuery({
    queryKey: ['shared-tab', token], queryFn: ({ signal }) => tabShareApi.read(token, undefined, signal),
    retry: false, enabled: !expired, gcTime: 0, refetchOnWindowFocus: true,
    refetchInterval: query => query.state.error instanceof ApiError && query.state.error.status === 404 ? false : 4_000,
  });
  const data = latest.data;
  const history = page?.binding === data?.binding ? page : null;
  const messages = useMemo(() => (history && data
    ? mergeMessages(history.messages, data.messages) : data?.messages ?? emptyMessages).map(sharedConversationMessage), [data, history]);
  const groups = useMemo(() => groupConversationProgress(messages), [messages]);
  const before = (history ?? data)?.next_before;
  const theme = data?.theme;
  const invalid = expired || (latest.error instanceof ApiError && latest.error.status === 404);
  const binding = data?.binding;
  const expiresAt = data?.expires_at;

  useEffect(() => {
    if (expiresAt === undefined) return;
    const deadline = expiresAt;
    let timer: ReturnType<typeof setTimeout>;
    function schedule() {
      const remaining = deadline - Date.now();
      if (remaining <= 0) setExpired(true);
      else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647));
    }
    schedule();
    return () => clearTimeout(timer);
  }, [expiresAt]);
  useLayoutEffect(() => { applyTheme(theme); }, [theme]);
  useLayoutEffect(() => { pinned.current = true; }, [binding]);
  useEffect(() => {
    setGuardToken(undefined);
  }, [binding]);
  useEffect(() => {
    if (!data) return;
    setPage(previous => previous?.binding === data.binding
      ? { ...previous, messages: mergeMessages(previous.messages, data.messages) } : null);
  }, [data]);

  const lastMessage = messages.at(-1)?.id;
  useLayoutEffect(() => {
    const area = list.current;
    if (!area) return;
    if (prependHeight.current !== undefined) {
      area.scrollTop += area.scrollHeight - prependHeight.current;
      prependHeight.current = undefined;
    } else if (pinned.current) {
      area.scrollTop = area.scrollHeight;
    }
  }, [lastMessage, before, binding]);

  async function older() {
    if (!data || !before || loadingOlder) return false;
    setLoadingOlder(true);
    setError('');
    try {
      const previous = await tabShareApi.read(token, { before, binding: data.binding });
      prependHeight.current = list.current?.scrollHeight;
      setPage(current => ({ ...previous, messages: mergeMessages(previous.messages, (current ?? data).messages) }));
      return true;
    } catch (reason) {
      if (reason instanceof ApiError && (reason.status === 404 || reason.status === 409)) {
        setPage(null);
        await latest.refetch();
      } else {
        setError('读取较早消息失败，请重试。');
      }
    } finally {
      setLoadingOlder(false);
    }
  }

  async function ask() {
    if (sending || latest.isError || !data?.can_ask || !input.trim()) return;
    if (new TextEncoder().encode(input).length > 16 * 1024) {
      setError('请输入不超过 16 KiB 的普通文本问题');
      return;
    }
    setSending(true);
    setStatus('');
    setError('');
    try {
      const result = await tabShareApi.ask(token, input, data.binding, guardToken);
      setGuardToken(result.guard_token);
      if (result.ok) {
        setInput('');
        pinned.current = true;
        if (list.current) list.current.scrollTop = list.current.scrollHeight;
        setStatus('问题已送达');
      } else {
        setError(result.error || '暂时无法确认是否送达，请先查看对话记录。');
      }
      await latest.refetch();
    } catch {
      setGuardToken(undefined);
      setError('暂时无法确认是否送达，请先查看对话记录。');
    } finally {
      setSending(false);
    }
  }

  if (invalid) return <p role="alert" className="py-10 text-center text-sm">{invalidLink}</p>;
  if (!data) return <div className="py-10 text-center text-sm">
    {latest.isPending ? <p role="status">正在打开共享对话…</p> : <>
      <p role="alert">无法读取共享对话。</p>
      <button type="button" onClick={() => void latest.refetch()} className="mt-2 underline">重试</button>
    </>}
  </div>;

  const agent = builtinAgentDescriptors().find(agent => agent.label === data.agent)
    ?? sessionAgent({ agent_id: data.agent });
  const agentName = agent.id === 'codex' ? 'codex' : agent.label;
  function jumpToMessage(id: string) {
    const target = list.current?.querySelector<HTMLElement>(`[data-chat-message-id="${CSS.escape(id)}"]`);
    if (!target) return;
    const disclosure = target.closest('details');
    if (disclosure) disclosure.open = true;
    target.scrollIntoView({ block: 'center' });
  }
  function bubble(message: ConversationMessage, compact = false) {
    return <ConversationBubble key={message.id} message={message} compact={compact} streaming={false}
      active agent={agent} agentName={agentName} projectId={null} onNavigate={ignore} onQuoteJump={jumpToMessage} />;
  }

  return <main className="h-[100dvh]">
    <ConversationImagePreviewRoot key={binding} allowLocalFiles={false} loadAttachment={loadAttachment}>
      <div className="session-chat-container">
        <section ref={readingRoot} className="session-chat" aria-label="会话对话">
          <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[var(--border)] px-4 py-2">
            <h1 className="inline-flex items-center gap-2 break-all font-semibold"><Link2 size={16} aria-hidden="true" />{data.tab_name}</h1>
            <p className="text-xs text-[var(--text-secondary)]">
              {[data.project_name, data.agent, statuses[data.status], tabShareLabels[data.permission]].filter(Boolean).join(' · ')}
            </p>
            <time dateTime={new Date(data.expires_at).toISOString()} className="text-xs text-[var(--text-secondary)]">
              到期 {new Date(data.expires_at).toLocaleString()}
            </time>
          </header>
          <div className="session-chat-reading">
            <ConversationReadingWorkspace key={binding} active enabled messages={messages} scroll={list}
              width={{ root: readingRoot, storageKey: 'agentmanager-chat-width:shared', fillByDefault: true }}
              hasMore={!!before} loadingOlder={loadingOlder} onLoadOlder={older} onNavigate={ignore}>
              <div ref={list} className="session-chat-scroll" style={{ overflowAnchor: 'none' }} onScroll={() => {
                const area = list.current;
                if (area) pinned.current = area.scrollHeight - area.scrollTop - area.clientHeight < 80;
              }}>
                <div className="session-chat-feed">
                  {before && <button className="session-chat-older" type="button" disabled={loadingOlder}
                    onClick={() => void older()}>{loadingOlder ? '正在读取…' : '加载更早的对话'}</button>}
                  {groups.map(group => group.kind === 'message' ? bubble(group.message) : (
                    <ConversationProgressSection key={group.id} agent={agent} agentName={agentName}
                      count={group.messages.length} active={false} progressPhase="unknown"
                      timestamp={group.messages.at(-1)?.timestamp}>
                      {group.messages.map((message, index) => (
                        <div key={message.id} className="session-chat-progress-entry">
                          <span className="session-chat-progress-number">{index + 1}</span>
                          {bubble(message, true)}
                        </div>
                      ))}
                    </ConversationProgressSection>
                  ))}
                  {!messages.length && <p className="session-chat-empty">此页暂无可显示的消息。</p>}
                </div>
              </div>
            </ConversationReadingWorkspace>
          </div>
          <footer className="session-chat-composer">
            {latest.isError && <p role="status" className="session-chat-status">连接暂不可用，正在尝试刷新。</p>}
            {data.permission === 'ask' && (data.can_ask ? (
              <form onSubmit={event => { event.preventDefault(); void ask(); }} onDrop={event => {
                if (Array.from(event.dataTransfer.types).includes('Files')) event.preventDefault();
              }}>
                <ConversationComposerEditor label="向 Agent 提问" placeholder="输入消息，Enter 发送，Shift+Enter 换行"
                  value={input} items={[]} disabled={sending} projectId={null} onRemove={ignore} onFiles={ignore}
                  onChange={text => { setInput(text); setGuardToken(undefined); }} onSubmit={() => void ask()} />
                <div className="session-chat-input-tools">
                  {!sending && <span className="session-chat-send-hint">Enter 发送 · Shift+Enter 换行</span>}
                  <div className="session-chat-send-actions" data-pending={sending || undefined}>
                    {sending && <span className="session-chat-send-status" role="status">正在发送…</span>}
                    {guardToken && !sending && <span className="session-chat-send-status">确认发送</span>}
                    <ConversationSendButton label={guardToken ? '确认发送' : '发送消息'} pending={sending}
                      disabled={sending || !input.trim() || latest.isError} />
                  </div>
                </div>
              </form>
            ) : <p className="session-chat-status">此对话当前无法接收提问。</p>)}
            {status && <p role="status" className="session-chat-status">{status}</p>}
            {error && <p role="alert" className="session-chat-error">{error}</p>}
          </footer>
        </section>
      </div>
    </ConversationImagePreviewRoot>
  </main>;
}

export default function SharedTabPage() {
  const [token, setToken] = useState(() => window.location.hash.slice(1));
  useEffect(() => {
    const update = () => setToken(window.location.hash.slice(1));
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  return /^[a-zA-Z0-9_-]{47}$/.test(token) && token.startsWith('asl_')
    ? <SharedConversation key={token} token={token} />
    : <p role="alert" className="py-10 text-center text-sm">{invalidLink}</p>;
}

import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link2, Send } from 'lucide-react';
import { ApiError } from '../lib/api';
import { tabShareApi, tabShareLabels } from '../lib/tab-share';

const invalidLink = '共享链接无效、已过期或已撤销';
const statuses: Record<string, string> = {
  pending: '等待启动', launching: '正在启动', running: '已连接', detached: '连接已分离',
  released: '待连接', completed: '已结束', failed: '运行失败', cancelled: '已停止',
};

function SharedConversation({ token }: { token: string }) {
  const [page, setPage] = useState<Awaited<ReturnType<typeof tabShareApi.read>> | null>(null);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [input, setInput] = useState('');
  const [guardToken, setGuardToken] = useState<string>();
  const [sending, setSending] = useState(false);
  const [expired, setExpired] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const list = useRef<HTMLDivElement>(null);
  const latest = useQuery({
    queryKey: ['shared-tab', token], queryFn: ({ signal }) => tabShareApi.read(token, undefined, signal),
    retry: false, enabled: !expired, gcTime: 0, refetchOnWindowFocus: true,
    refetchInterval: query => query.state.error instanceof ApiError && query.state.error.status === 404 ? false : 4_000,
  });
  const data = latest.data;
  const visible = page && page.binding === data?.binding ? page : data;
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
  useEffect(() => {
    setGuardToken(undefined);
  }, [binding]);
  const lastMessage = visible?.messages.at(-1)?.id;
  useEffect(() => {
    if (list.current && !page) list.current.scrollTop = list.current.scrollHeight;
  }, [lastMessage, page]);

  async function older() {
    if (!visible?.next_before || loadingOlder) return;
    setLoadingOlder(true);
    setError('');
    try {
      const previous = await tabShareApi.read(token, { before: visible.next_before, binding: visible.binding });
      setPage(previous);
      list.current?.scrollTo(0, 0);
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
    if (sending || !data?.can_ask || !input.trim()) return;
    setSending(true);
    setStatus('');
    setError('');
    try {
      const result = await tabShareApi.ask(token, input, data.binding, guardToken);
      setGuardToken(result.guard_token);
      if (result.ok) {
        setInput('');
        setPage(null);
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
  if (!data || !visible) return <div className="py-10 text-center text-sm">
    {latest.isPending ? <p role="status">正在打开共享对话…</p> : <>
      <p role="alert">无法读取共享对话。</p>
      <button type="button" onClick={() => void latest.refetch()} className="mt-2 underline">重试</button>
    </>}
  </div>;

  return <main className="mx-auto flex h-[100dvh] w-full max-w-4xl flex-col gap-3 p-4 sm:p-6">
    <header className="border-b border-[var(--border)] pb-3">
      <div className="flex items-center gap-2">
        <Link2 size={18} aria-hidden="true" />
        <h1 className="min-w-0 break-words text-lg font-semibold">{data.tab_name}</h1>
      </div>
      <p className="mt-1 text-xs text-[var(--text-secondary)]">
        {[data.project_name, data.agent, statuses[data.status], tabShareLabels[data.permission]].filter(Boolean).join(' · ')}
      </p>
      <p className="mt-1 text-xs text-[var(--text-secondary)]">到期 {new Date(data.expires_at).toLocaleString()}</p>
    </header>
    <nav aria-label="对话分页" className="flex flex-wrap gap-3 text-xs">
      {visible.next_before && <button type="button" disabled={loadingOlder}
        onClick={() => void older()} className="rounded border border-[var(--border)] px-2 py-1">
        {loadingOlder ? '正在读取…' : '较早消息'}
      </button>}
      {page && visible === page && <button type="button" onClick={() => setPage(null)}
        className="rounded border border-[var(--border)] px-2 py-1">返回最新</button>}
    </nav>
    <div ref={list} aria-label="共享对话" className="min-h-0 flex-1 space-y-3 overflow-y-auto">
      {visible.messages.map(message => <article key={message.id}
        className={`max-w-[95%] rounded-lg border border-[var(--border)] p-3 sm:max-w-[88%] ${message.role === 'user' ? 'ml-auto bg-[var(--bg-secondary)]' : ''}`}>
        <h2 className="mb-1 text-xs text-[var(--text-secondary)]">
          {message.role === 'user' ? '提问' : message.phase === 'commentary' ? `${data.agent} · 进展` : data.agent}
        </h2>
        <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{message.text}</p>
      </article>)}
      {!visible.messages.length && <p className="py-4 text-sm text-[var(--text-secondary)]">此页暂无可显示的消息。</p>}
    </div>
    {latest.isError && <p role="status" className="text-xs text-[var(--text-secondary)]">连接暂不可用，正在尝试刷新。</p>}
    {data.permission === 'ask' && (data.can_ask ? <form className="flex flex-wrap items-end gap-2"
      onSubmit={event => { event.preventDefault(); void ask(); }}>
      <label className="min-w-48 flex-1 text-xs">向 Agent 提问<textarea rows={2} required disabled={sending}
        value={input} maxLength={16_384} onChange={event => { setInput(event.target.value); setGuardToken(undefined); }}
        className="mt-1 block w-full rounded border border-[var(--border)] bg-[var(--bg-primary)] p-2 text-sm" /></label>
      <button type="submit" disabled={sending || !input.trim() || latest.isError}
        className="flex items-center gap-1 rounded bg-[var(--accent)] px-3 py-2 text-sm text-white disabled:opacity-40">
        <Send size={14} aria-hidden="true" />{sending ? '正在发送…' : guardToken ? '确认发送' : '发送'}
      </button>
    </form> : <p className="text-xs text-[var(--text-secondary)]">此对话当前无法接收提问。</p>)}
    {status && <p role="status" className="text-xs">{status}</p>}
    {error && <p role="alert" className="text-xs text-[var(--error)]">{error}</p>}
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

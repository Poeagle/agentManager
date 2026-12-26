import { isLiveSessionStatus } from '../lib/project-session-state';
import { sessionActivityMs } from '../lib/session-activity-model';
import { signalForSession } from '../lib/session-signal-model';
import { useStreamStore } from '../lib/websocket';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useDailyUserUsage } from '../lib/use-daily-user-usage';
import { dailyQuotaText, compactUsageCosts, formatEstimatedTokenCost } from './estimated-token-cost';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { queueProjectAgentDeletion, readNavigation } from '../lib/workspace-session-list';
import { createPortal } from 'react-dom';
import { Dialog } from './Dialog';
import { Megaphone, Triangle, Bot, Radio, Search, UserRound, X } from 'lucide-react';
import { api, type Project, type Session } from '../lib/api';
import { agentNativeId } from '../lib/agents';
import { cacheSessionRuntimes } from '../lib/session-runtime-cache';
import { LiveSessionSignalDot } from '../lib/session-signal';
import { isUnread, tabDeletionNoticeSource, type Notification, type NotificationPage } from '../lib/notifications';
import type { ChannelTab } from '../lib/platform-ai';
import './PhoneHome.css';

export type PhonePage = 'agents' | 'super' | 'mine';
const byName = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const tabs = [
  { id: 'agents', name: 'Agent', icon: Bot },
  { id: 'super', name: 'Super Agent', icon: Radio },
  { id: 'mine', name: '我的', icon: UserRound },
] as const;
type Conversation = {
  key: string;
  name: string;
  group: string;
  summary: string;
  time: number;
  unread: number;
  signal?: Session;
  note?: Notification;
  session?: Session;
  channel?: string;
  chat?: string;
  channelSessionId?: string;
};
type Props = {
  userId: string;
  openNotification: (note: Notification) => void;
  visible: boolean;
  page: PhonePage;
  navigate: (page: PhonePage) => void;
  projects: Project[];
  sessions: Session[];
  channels?: ChannelTab[];
  channelLoading: boolean;
  channelError: boolean;
  state?: Record<string, unknown>;
  notices?: NotificationPage;
  noticeHost?: HTMLElement | null;
  activeSessionId?: string | null;
  retryNotices?: () => void;
  loading: boolean;
  error: boolean;
  projectPicker?: (projects: Project[]) => React.ReactNode;
  openSession: (session: Session) => void;
  openChannel: (id: string, chat?: string, note?: Notification) => void;
  search: () => void;
};
function when(value?: string | null) {
  return value ? Date.parse(value.replace(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)$/, '$1T$2Z')) || 0 : 0;
}
function projectColor(name: string) {
  return Array.from(name).reduce((value, char) => (value * 31 + char.charCodeAt(0)) % 4, 0);
}
function stamp(value: number) {
  const d = new Date(value);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    : d.toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
}

const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 });

export function PhoneDailyUsage({ userId }: { userId: string }) {
  const { data, isError } = useDailyUserUsage(userId);
  const usage = data?.usage;
  const tokens = usage?.tokens?.total_tokens ?? (usage?.requests === 0 ? 0 : null);
  const costs = compactUsageCosts(usage?.costs?.length ? usage.costs : usage?.cost ? [usage.cost] : []);
  const cost = costs.map(item => formatEstimatedTokenCost(item.amount, item.unit, !item.complete || !usage?.complete)).join(' / ');
  const percent = data?.quota_by_engine?.length
    ? data.quota_by_engine.map(account => dailyQuotaText(account.estimated_quota_percent)).filter(Boolean).join(' · ')
    : dailyQuotaText(data?.estimated_quota_percent);
  return (
    <div className="phone-daily" role="group" aria-label="当前用户今日用量"
      title={isError ? '今日用量读取失败' : '本人今日 Token、预估金额和预计消耗的周额度'}>
      <div><span>{tokens == null || tokens < 0 ? '—' : compactTokens.format(tokens)}</span></div>
      <div>{cost || '—'} | {percent || '—'}</div>
    </div>
  );
}

const noticeLabels = {result:'已完成',error:'报错',question:'待回答',approval:'等待授权'};

function PhoneNotifications({rows, activeSessionId, notices, retry, onOpen}: {
  rows: Conversation[];
  activeSessionId?: string | null;
  notices?: NotificationPage;
  retry?: () => void;
  onOpen: (row: Conversation) => void;
}) {
  const [open, setOpen] = useState(false);
  // The summary covers all sessions, even when a message is beyond the first page.
  const unread = new Map<string, Conversation>();
  for (const row of rows) {
    const id = row.session?.id ?? row.channelSessionId;
    if (!id || id === activeSessionId || !notices?.unread_by_session[id] || unread.has(id)) continue;
    unread.set(id, row);
  }
  const entries = [...unread.values()].sort((a,b) => (b.note?.id ?? 0) - (a.note?.id ?? 0));
  const count = entries.length;
  return <>
    <button type="button" className="phone-notice-trigger" aria-haspopup="dialog" aria-expanded={open}
      aria-label={count ? `消息通知，${count} 个 agent 未读` : '消息通知'} onClick={() => setOpen(true)}>
      <Megaphone size={19} aria-hidden />
      <span aria-live="polite" aria-atomic="true">
        {count > 0 && <b>{count > 99 ? '99+' : count}</b>}
      </span>
    </button>
    {open && <Dialog title="消息通知" onClose={() => setOpen(false)} className="phone-notices" maxHeight="min(75dvh, 540px)">
      {retry ? <div role="alert" className="phone-empty">通知读取失败<button onClick={retry}>重试</button></div>
        : !count ? <p role="status" className="phone-empty">{notices ? '暂无未读消息' : '正在读取通知…'}</p>
        : <ul aria-label="未读 agent">{entries.map(row => <li key={row.key}>
          <button type="button" data-kind={row.note?.kind} onClick={() => { setOpen(false); onOpen(row); }}>
            <strong className="truncate">{row.name}</strong>
            <span>{row.note ? noticeLabels[row.note.kind] : '新消息'}</span>
            <small className="truncate">{row.group}{row.summary && ' · ' + row.summary}</small>
          </button>
        </li>)}</ul>}
    </Dialog>}
  </>;
}

export function PhoneHome({
  userId,
  openNotification,
  visible,
  page,
  navigate,
  projects,
  sessions,
  channels,
  channelLoading,
  channelError,
  state,
  notices,
  noticeHost,
  activeSessionId,
  retryNotices,
  loading,
  error,
  projectPicker,
  openSession,
  openChannel,
  search,
}: Props) {
  const [revealed, setRevealed] = useState<string | null>(null);
  const client = useQueryClient();
  const deletion = useMutation({
    mutationFn: (session: Session) => queueProjectAgentDeletion(userId, session.id),
    retry: false,
    onSettled: async (_, _error, session) => {
      setRevealed(null);
      await Promise.all([
        client.invalidateQueries({ queryKey: ['sessions'] }),
        client.invalidateQueries({ queryKey: ['project-sessions', session.project_id] }),
      ]);
    },
  });
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const toggle = (id: string) =>
    setExpanded((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const [query, setQuery] = useState('');
  const term = query.trim().toLocaleLowerCase();
  const matches = (text: string) => text.toLocaleLowerCase().includes(term);
  const names = new Map<string, string>();
  const hidden = new Set<string>();
  for (const project of projects) {
    const saved = state?.['project:' + project.id] as
      | {
          terminalInstances?: { id: string; label?: string; customLabel?: string }[];
          hiddenSessionIds?: string[];
        }
      | undefined;
    if (Array.isArray(saved?.hiddenSessionIds)) for (const id of saved.hiddenSessionIds) hidden.add(id);
    if (!Array.isArray(saved?.terminalInstances)) continue;
    for (const tab of saved.terminalInstances) {
      if (!tab?.id || hidden.has(tab.id)) continue;
      const label = tab.customLabel || tab.label || '';
      names.set(tab.id, label);
    }
  }
  // The global workspace includes every live session. Its history limit applies
  // only to stopped sessions, which do not belong in the mobile directory.
  const activity = useStreamStore((store) => store.activityAt);
  const live = useStreamStore((store) => store.liveStates);
  const rows = (() => {
    const projectNames = new Map(projects.map((p) => [p.id, p.name]));
    const latest = new Map<string, NotificationPage['notifications'][number]>();
    for (const note of notices?.notifications ?? []) {
      if (
        (!note.project_id || projectNames.has(note.project_id)) &&
        !note.parent_session_id && note.source_id !== tabDeletionNoticeSource &&
        note.current_binding &&
        isUnread(note) &&
        !latest.has(note.session_id)
      )
        latest.set(note.session_id, note);
    }
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const list: Conversation[] = [];
    for (const session of sessions) {
      const group = session.project_id && projectNames.get(session.project_id);
      if (
        !group ||
        hidden.has(session.id) ||
        session.tab_closed ||
        session.parent_session_id ||
        session.record_deletion === 'pending'
      )
        continue;
      if (!isLiveSessionStatus(session.status)) continue;
      const note = latest.get(session.id);
      const preview = session.content_summary === '暂无对话内容' ? '' : session.content_summary;
      const name = names.get(session.id) || session.tab_name || session.native_title || preview || 'agent';
      const summary = note?.body || note?.title || (preview !== name && preview) || '';
      list.push({
        key: session.id,
        name,
        group,
        summary,
        session,
        signal: session,
        note,
        unread: notices?.unread_by_session[session.id] ?? 0,
        time:
          sessionActivityMs(session, activity[session.id]) ??
          when(session.last_activity_at || session.updated_at || session.created_at),
      });
    }
    for (const tab of channels ?? []) {
      const chats = tab.conversations.length ? tab.conversations : [undefined];
      for (const chat of chats) {
        list.push({
          key: 'channel:' + tab.id + ':' + chat?.id,
          name: chat?.title || tab.name,
          group: chat?.title && chat.title !== tab.name ? 'superAgent · ' + tab.name : 'superAgent',
          summary: '',
          note: chat?.session_id ? latest.get(chat.session_id) : undefined,
          signal: chat?.session_id ? byId.get(chat.session_id) : undefined,
          channel: tab.id,
          chat: chat?.id,
          channelSessionId: chat?.session_id ?? undefined,
          time: when(chat?.updated_at),
          unread: 0,
        });
      }
    }
    return list.sort((a, b) => Number(b.unread > 0) - Number(a.unread > 0) || b.time - a.time);
  })();
  const groups = new Map<string, Conversation[]>();
  const channelRows: Conversation[] = [];
  for (const row of rows) {
    if (row.channel) channelRows.push(row);
    else if (row.session?.project_id) {
      const id = row.session.project_id;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id)!.push(row);
    }
  }
  const superRows = channelRows.filter((row) => matches(row.group + ' ' + row.name + ' ' + row.summary));
  const projectGroups = projects
    .flatMap((project) => {
      const items = groups.get(project.id) ?? [];
      const filtered = matches(project.name)
        ? items
        : items.filter((row) => matches(row.name + ' ' + row.summary));
      if (!items.length) return [];
      const running = items.some(
        ({ session }) => session && signalForSession(session, live[session.id], true)?.pulse,
      );
      const latest = items.reduce((time, row) => Math.max(time, row.time), 0);
      return [{ project, items: filtered, running, latest }];
    })
    .sort(
      (a, b) =>
        Number(b.running) - Number(a.running) ||
        (!a.running ? b.latest - a.latest : 0) ||
        byName.compare(a.project.name, b.project.name),
    );
  const shown = projectGroups.filter(({ items }) => items.length);
  const renderRow = (row: Conversation) => (
    <PhoneRow key={row.key} row={row} open={revealed === row.key} reveal={setRevealed}
      pending={deletion.isPending} onDelete={session => deletion.mutate(session)}>
      <button
        aria-label={row.group + ' · ' + row.name + (row.unread ? '，' + row.unread + ' 条未读通知' : '')}
        onClick={() => {
          if (row.session) openSession(row.session);
          else openChannel(row.channel!, row.chat);
        }}
      >
        <span
          className="phone-avatar"
          data-channel={!!row.channel}
          data-color={row.session && projectColor(row.name)}
        >
          {row.channel ? <Radio size={23} /> : Array.from(row.name)[0]}
          {row.unread > 0 && <b aria-hidden>{row.unread > 99 ? '99+' : row.unread}</b>}
        </span>
        <span className="phone-row-text">
          <strong>{row.name}</strong>
          <span className="phone-row-detail">
            {row.signal && <LiveSessionSignalDot session={row.signal} size={9} phone />}
            {(row.summary || row.channel) && <span className="truncate">{row.summary || row.group}</span>}
          </span>
        </span>
        <span className="phone-trailing">{row.time > 0 && <time>{stamp(row.time)}</time>}</span>
      </button>
      {row.unread > 0 && row.note?.project_id && (
        <button
          className="phone-jump-unread"
          aria-label={'定位未读消息 · ' + row.name}
          onClick={() => openNotification(row.note!)}
        />
      )}
    </PhoneRow>
  );
  return (
    <>
      {noticeHost && createPortal(
        <PhoneNotifications rows={rows} activeSessionId={activeSessionId} notices={notices} retry={retryNotices}
          onOpen={row => {
            if (row.channel) openChannel(row.channel, row.chat, row.note);
            else if (row.note?.project_id) openNotification(row.note);
            else if (row.session) openSession(row.session);
          }}/>, noticeHost)}
      {projectPicker?.(projectGroups.map(({ project }) => project))}
      <div className="phone-home" inert={!visible}
        onPointerDownCapture={event => {
          if (revealed && !(event.target as Element).closest('[data-revealed="true"]')) setRevealed(null);
        }}
        onKeyDown={event => { if (event.key === 'Escape') setRevealed(null); }}>
        <div className="phone-main" hidden={page === 'mine'}>
          <div className="phone-search-row">
            <label className="phone-filter">
              <Search size={17} />
              <input
                type="search"
                aria-label="筛选消息或项目"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={page === 'super' ? '搜索渠道和会话' : '搜索项目和 agent'}
              />
              {query && (
                <button aria-label="清空筛选" onClick={() => setQuery('')}>
                  <X size={16} />
                </button>
              )}
            </label>
            <button type="button" onClick={search}>全局搜索</button>
          </div>
          {page === 'agents' && deletion.isError && (
            <div role="alert" className="phone-delete-error">
              <span>删除失败 · {deletion.error.message}</span>
              <button type="button" aria-label="关闭提示" onClick={() => deletion.reset()}><X size={16} /></button>
            </div>
          )}
          <ul hidden={page !== 'agents'} aria-label="我的项目" className="phone-directory">
            {shown.map(({ project, items }) => {
              const open = !!term || expanded.has(project.id);
              return (
                <li key={project.id}>
                  <button
                    className="phone-group"
                    aria-label={project.name}
                    aria-expanded={open}
                    onClick={() => {
                      if (term) {
                        setQuery('');
                        setExpanded((prev) => {
                          const next = new Set(prev);
                          next.delete(project.id);
                          return next;
                        });
                      } else toggle(project.id);
                    }}
                  >
                    <Triangle size={10} fill="currentColor" aria-hidden />
                    <strong>{project.name}</strong>
                    <span>{items.length || ''}</span>
                  </button>
                  {open && <ul aria-label={project.name + '的 agent'}>{items.map(renderRow)}</ul>}
                </li>
              );
            })}
            {!shown.length && (
              <li className="phone-empty" role="status">
                {loading
                  ? '正在加载项目…'
                  : error
                    ? '加载失败，请检查网络'
                    : term
                      ? '没有匹配的项目或 agent'
                      : '暂无可用的 agent'}
              </li>
            )}
          </ul>
          <ul hidden={page !== 'super'} aria-label="Super Agent 会话">
            {superRows.map(renderRow)}
            {!superRows.length && (
              <li className="phone-empty" role="status">
                {channelLoading
                  ? '正在加载…'
                  : channelError
                    ? '加载失败，请检查网络'
                    : term
                      ? '没有匹配的会话'
                      : '暂无可用会话'}
              </li>
            )}
          </ul>
        </div>
        <nav aria-label="手机主导航">
          {tabs.map(({ id, name, icon: Icon }) => {
            return (
              <button
                key={id}
                aria-label={name}
                aria-current={page === id ? 'page' : undefined}
                onClick={() => {
                  setQuery('');
                  navigate(id);
                }}
              >
                <Icon size={23} strokeWidth={page === id ? 2.3 : 1.8} />
                {name}
              </button>
            );
          })}
        </nav>
      </div>
    </>
  );
}

const deleteWidth = 76;

function PhoneRow({ row, open, reveal, pending, onDelete, children }: {
  row: Conversation;
  open: boolean;
  reveal: (id: string | null) => void;
  pending: boolean;
  onDelete: (session: Session) => void;
  children: ReactNode;
}) {
  const rowRef = useRef<HTMLLIElement>(null);
  const [inView, setInView] = useState(false);
  const signal = row.signal;
  const native = signal && agentNativeId(signal);
  const needsRuntime = !!native && signal.status === 'running' &&
    (!signal.agent_runtime || signal.agent_runtime.state === 'unknown');
  useEffect(() => {
    if (!needsRuntime || !rowRef.current) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting));
    observer.observe(rowRef.current);
    return () => observer.disconnect();
  }, [needsRuntime]);

  // The global workspace snapshot only carries previously observed runtimes.
  // A targeted session read seeds the existing event stream for a cold row.
  const client = useQueryClient();
  useQuery({
    queryKey: ['phone-runtime', signal?.id, native, signal?.agent_environment_id],
    enabled: needsRuntime && inView,
    staleTime: 30_000,
    retry: false,
    queryFn: ({ signal: abort }) => readNavigation(abort, async () => {
      const id = signal!.id;
      const { sessions } = await api.sessions.list(undefined, undefined, abort, undefined, id);
      const runtime = sessions.find(item => item.id === id)?.agent_runtime;
      if (!abort.aborted && runtime && runtime.session_id === native) {
        cacheSessionRuntimes(client, [{id, runtime}]);
      }
      return null;
    }),
  });

  const origin = useRef<{ x: number; y: number } | null>(null);
  const [offset, setOffset] = useState<number | null>(null);
  const session = row.session;
  if (session?.my_access_level !== 'delete') return <li ref={rowRef} className="phone-agent-row">{children}</li>;

  const rest = open ? deleteWidth : 0;
  function cancel() {
    origin.current = null;
    setOffset(null);
  }
  return (
    <li ref={rowRef} className="phone-agent-row phone-swipe-row" data-revealed={open} data-moving={offset !== null}
      style={{ '--reveal': (offset ?? rest) + 'px', '--action-width': deleteWidth + 'px' } as React.CSSProperties}
      onTouchStart={event => {
        if (event.touches.length !== 1 || pending) return cancel();
        const touch = event.touches[0];
        origin.current = { x: touch.clientX, y: touch.clientY };
      }}
      onTouchMove={event => {
        if (!origin.current || event.touches.length !== 1) return cancel();
        const dx = event.touches[0].clientX - origin.current.x;
        const dy = event.touches[0].clientY - origin.current.y;
        if (offset === null) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
          if (Math.abs(dx) < Math.abs(dy) * 1.4) return cancel();
        }
        setOffset(Math.max(0, Math.min(deleteWidth, rest + dx)));
      }}
      onTouchCancel={cancel}
      onTouchEnd={event => {
        const start = origin.current;
        const end = event.changedTouches[0];
        if (offset !== null) {
          if (event.cancelable) event.preventDefault();
          reveal(offset >= deleteWidth / 2 ? row.key : null);
        } else if (open && start && end && event.cancelable && !pending) {
          // Some browsers suppress the synthetic click right after a swipe. Only accept
          // a separate, stationary tap that starts and ends on the same exposed button.
          event.preventDefault();
          const action = (event.target as Element).closest('.phone-row-delete');
          if (Math.hypot(end.clientX - start.x, end.clientY - start.y) < 8) {
            if (!action) reveal(null);
            else if (action === document.elementFromPoint(end.clientX, end.clientY)) onDelete(session);
          }
        }
        cancel();
      }}
      onKeyDown={event => {
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
          event.preventDefault();
          reveal(event.key === 'ArrowRight' ? row.key : null);
        }
      }}
      onClickCapture={event => {
        if (open && !(event.target as Element).closest('.phone-row-delete')) {
          event.stopPropagation();
          reveal(null);
        }
      }}
    >
      {children}
      <button type="button" className="phone-row-delete" aria-label={'删除 ' + row.name}
        title="关闭并永久删除" aria-hidden={!open} disabled={!open || pending}
        onClick={() => onDelete(session)}>{pending && open ? '删除中…' : '删除'}</button>
    </li>
  );
}

import { useQueries } from '@tanstack/react-query';
import { api } from '../lib/api';
import { readNavigation } from '../lib/workspace-session-list';
import { mergeSessionSnapshots } from '../lib/session-runtime-cache';
import { useState } from 'react';
import { Triangle, FolderCog, Bot, Radio, Search, UserRound, X } from 'lucide-react';
import type { Project, Session } from '../lib/api';
import { PhoneUnread } from './PhoneUnread';
import { LiveSessionSignalDot } from '../lib/session-signal';
import { isUnread, type Notification, type NotificationPage } from '../lib/notifications';
import type { ChannelTab } from '../lib/platform-ai';
import './PhoneHome.css';

export type PhonePage = 'agents' | 'super' | 'mine';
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
  channelSession?: string | null;
  note?: Notification;
  session?: Session;
  channel?: string;
  chat?: string;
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
  loading: boolean;
  error: boolean;
  openProject: (id: string, name: string) => void;
  openSession: (session: Session) => void;
  openChannel: (id: string, chat?: string, note?: Notification) => void;
  directory: () => void;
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

export function PhoneHome({
  userId,
  openNotification,
  visible,
  page,
  navigate,
  projects,
  sessions: recent,
  channels,
  channelLoading,
  channelError,
  state,
  notices,
  loading,
  error,
  openProject,
  openSession,
  openChannel,
  directory,
  search,
}: Props) {
  const [onlyUnread, setOnlyUnread] = useState(false);
  const showingUnread = onlyUnread && !!notices;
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
  const matchesSaved = new Set<string>();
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
      if (term && matches(label)) matchesSaved.add(project.id);
    }
  }
  // The global list is capped. Only expand a project's lightweight session
  // snapshot on demand, without reading individual conversation histories.
  const opened = projects.filter(
    (p) => expanded.has(p.id) || (term && (matches(p.name) || matchesSaved.has(p.id))),
  );
  const snapshots = useQueries({
    queries: opened.map((project) => ({
      queryKey: ['project-sessions', project.id, 'phone'],
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        readNavigation(signal, () => api.sessions.list(undefined, project.id, signal, 'workspace')),
      enabled: visible && page === 'agents' && !showingUnread,
      staleTime: 10000,
    })),
  });
  const merged = new Map(recent.map((item) => [item.id, item]));
  for (const { data } of snapshots)
    for (const session of data?.sessions ?? [])
      merged.set(session.id, mergeSessionSnapshots(merged.get(session.id), session));
  const sessions = Array.from(merged.values());
  const rows = (() => {
    const projectNames = new Map(projects.map((p) => [p.id, p.name]));
    const latest = new Map<string, NotificationPage['notifications'][number]>();
    for (const note of notices?.notifications ?? []) {
      if (note.current_binding && isUnread(note) && !latest.has(note.session_id))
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
      if (!names.has(session.id) && ['completed', 'failed', 'cancelled'].includes(session.status)) continue;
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
        time: Math.max(
          when(note?.created_at),
          when(session.last_activity_at || session.updated_at || session.created_at),
        ),
      });
    }
    for (const tab of channels ?? []) {
      const chats = tab.conversations.length ? tab.conversations : [undefined];
      for (const chat of chats) {
        const note = chat?.session_id ? latest.get(chat.session_id) : undefined;
        list.push({
          key: 'channel:' + tab.id + ':' + chat?.id,
          name: chat?.title || tab.name,
          group: chat?.title && chat.title !== tab.name ? 'superAgent · ' + tab.name : 'superAgent',
          summary: note?.body || note?.title || '',
          channelSession: chat?.session_id,
          signal: chat?.session_id ? byId.get(chat.session_id) : undefined,
          note,
          channel: tab.id,
          chat: chat?.id,
          time: when(chat?.updated_at),
          unread: chat?.session_id ? (notices?.unread_by_session[chat.session_id] ?? 0) : 0,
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
  const channelIds = new Set(channelRows.flatMap((row) => (row.channelSession ? [row.channelSession] : [])));
  const superUnread = Array.from(channelIds).reduce(
    (sum, id) => sum + (notices?.unread_by_session[id] ?? 0),
    0,
  );
  const agentUnread = Math.max(0, (notices?.unread ?? 0) - superUnread);
  const unread = page === 'super' ? superUnread : agentUnread;
  const projectGroups = projects.flatMap((project) => {
    const items = groups.get(project.id) ?? [];
    const filtered = matches(project.name)
      ? items
      : items.filter((row) => matches(row.name + ' ' + row.summary));
    if (term && !matches(project.name) && !filtered.length && !matchesSaved.has(project.id)) return [];
    return [{ project, items: filtered, unread: notices?.unread_by_project[project.id] ?? 0 }];
  });
  const channelFor = (note: Notification) => rows.find((row) => row.channelSession === note.session_id);
  function showNote(note: Notification) {
    const channel = channelFor(note);
    if (channel?.channel) openChannel(channel.channel, channel.chat, note);
    else openNotification(note);
  }
  const renderRow = (row: Conversation) => (
    <li key={row.key}>
      <button
        aria-label={row.group + ' · ' + row.name + (row.unread ? '，' + row.unread + ' 条未读通知' : '')}
        onClick={() => {
          if (row.unread && row.note && (row.note.project_id || row.channel)) showNote(row.note);
          else if (row.unread) setOnlyUnread(true);
          else if (row.session) openSession(row.session);
          else openChannel(row.channel!, row.chat);
        }}
      >
        <span
          className="phone-avatar"
          data-channel={!!row.channel}
          data-color={row.session && projectColor(row.name)}
        >
          {row.channel ? <Radio size={23} /> : Array.from(row.name)[0]}
        </span>
        <span className="phone-row-text">
          <strong>{row.name}</strong>
          <span className="phone-row-detail">
            {row.signal && <LiveSessionSignalDot session={row.signal} size={9} phone />}
            {(row.summary || row.channel) && <span className="truncate">{row.summary || row.group}</span>}
          </span>
        </span>
        <span className="phone-trailing">
          {row.time > 0 && <time>{stamp(row.time)}</time>}
          {row.unread > 0 && <b>{row.unread > 99 ? '99+' : row.unread}</b>}
        </span>
      </button>
    </li>
  );
  return (
    <div className="phone-home" hidden={!visible}>
      <div className="phone-main" hidden={page === 'mine'}>
        <header>
          <h1>{showingUnread ? '未读消息' : page === 'super' ? 'Super Agent' : 'Agent'}</h1>
          {(unread > 0 || showingUnread) && (
            <button
              className="phone-unread-filter"
              onClick={() => {
                setOnlyUnread(!showingUnread);
                setQuery('');
              }}
            >
              {showingUnread ? '全部消息' : '未读 ' + unread}
            </button>
          )}
          <button onClick={search} aria-label="全局搜索">
            <Search size={21} />
          </button>
          {page === 'agents' && !showingUnread && (
            <button onClick={directory} aria-label="项目管理">
              <FolderCog size={21} />
            </button>
          )}
        </header>
        {showingUnread && visible && page !== 'mine' && (
          <PhoneUnread
            projects={projects}
            userId={userId}
            summary={{ ...notices, unread }}
            accepts={(note) => channelIds.has(note.session_id) === (page === 'super')}
            open={showNote}
            canOpen={(note) => !!note.project_id || !!channelFor(note)}
          />
        )}
        <label hidden={showingUnread} className="phone-filter">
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
        <ul hidden={page !== 'agents' || showingUnread} aria-label="我的项目" className="phone-directory">
          {projectGroups.map(({ project, items, unread: count }) => {
            const open = !!term || expanded.has(project.id);
            const snapshot = snapshots[opened.findIndex((p) => p.id === project.id)];
            return (
              <li key={project.id}>
                <button
                  className="phone-group"
                  aria-label={project.name}
                  aria-expanded={open}
                  aria-description={count ? count + ' 条未读通知' : undefined}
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
                  {count > 0 && <b>{count > 99 ? '99+' : count}</b>}
                  <span>{items.length || ''}</span>
                </button>
                {open && (
                  <ul aria-label={project.name + '的 agent'}>
                    {items.map(renderRow)}
                    {snapshot?.isError ? (
                      <li className="phone-empty" role="alert">
                        <button onClick={() => void snapshot.refetch()}>加载失败，重试</button>
                      </li>
                    ) : (
                      !items.length && (
                        <li className="phone-empty">
                          {snapshot?.isPending ? (
                            '正在读取…'
                          ) : (
                            <button onClick={() => openProject(project.id, project.name)}>打开项目</button>
                          )}
                        </li>
                      )
                    )}
                  </ul>
                )}
              </li>
            );
          })}
          {!projectGroups.length && (
            <li className="phone-empty" role="status">
              {loading
                ? '正在加载项目…'
                : error
                  ? '加载失败，请检查网络'
                  : term
                    ? '没有匹配的项目或 agent'
                    : '暂无自己的项目'}
            </li>
          )}
        </ul>
        <ul hidden={page !== 'super' || showingUnread} aria-label="Super Agent 会话">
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
          const count = id === 'agents' ? agentUnread : id === 'super' ? superUnread : 0;
          return (
            <button
              key={id}
              aria-label={name}
              aria-current={page === id ? 'page' : undefined}
              onClick={() => {
                setQuery('');
                setOnlyUnread(count > 0 && (!showingUnread || page !== id));
                navigate(id);
              }}
            >
              <Icon size={23} strokeWidth={page === id ? 2.3 : 1.8} />
              {name}
              {count > 0 && <b>{count > 99 ? '99+' : count}</b>}
            </button>
          );
        })}
      </nav>
    </div>
  );
}

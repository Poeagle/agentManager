import { isLiveSessionStatus } from '../lib/project-session-state';
import { sessionActivityMs } from '../lib/session-activity-model';
import { signalForSession } from '../lib/session-signal-model';
import { useStreamStore } from '../lib/websocket';
import { useState } from 'react';
import { Triangle, Bot, Radio, Search, UserRound, X } from 'lucide-react';
import type { Project, Session } from '../lib/api';
import { LiveSessionSignalDot } from '../lib/session-signal';
import { isUnread, type Notification, type NotificationPage } from '../lib/notifications';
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
};
type Props = {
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
  projectPicker?: (projects: Project[]) => React.ReactNode;
  openSession: (session: Session) => void;
  openChannel: (id: string, chat?: string) => void;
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
  loading,
  error,
  projectPicker,
  openSession,
  openChannel,
  search,
}: Props) {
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
        note.project_id &&
        projectNames.has(note.project_id) &&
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
          signal: chat?.session_id ? byId.get(chat.session_id) : undefined,
          channel: tab.id,
          chat: chat?.id,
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
    <li key={row.key} className="phone-agent-row">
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
    </li>
  );
  return (
    <>
      {projectPicker?.(projectGroups.map(({ project }) => project))}
      <div className="phone-home" inert={!visible}>
        <div className="phone-main" hidden={page === 'mine'}>
          <header>
            <h1>{page === 'super' ? 'Super Agent' : 'Agent'}</h1>
            <button onClick={search} aria-label="全局搜索">
              <Search size={21} />
            </button>
          </header>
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

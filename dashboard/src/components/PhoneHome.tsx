import { useMemo, useState } from 'react';
import { ChevronRight, Folder, Folders, MessageCircle, Radio, Search, UserRound, X } from 'lucide-react';
import type { Project, Session } from '../lib/api';
import type { NotificationPage } from '../lib/notifications';
import type { ChannelTab } from '../lib/platform-ai';
import './PhoneHome.css';

export type PhonePage = 'messages' | 'projects' | 'mine';
const tabs = [
  { id: 'messages', name: '消息', icon: MessageCircle },
  { id: 'projects', name: '项目', icon: Folders },
  { id: 'mine', name: '我的', icon: UserRound },
] as const;
type Conversation = {
  key: string;
  name: string;
  group: string;
  summary: string;
  time: number;
  unread: number;
  session?: Session;
  channel?: string;
  chat?: string;
};
type Props = {
  visible: boolean;
  page: PhonePage;
  navigate: (page: PhonePage) => void;
  projects: Project[];
  sessions: Session[];
  channels?: ChannelTab[];
  state?: Record<string, unknown>;
  notices?: NotificationPage;
  loading: boolean;
  error: boolean;
  openProject: (id: string, name: string) => void;
  openSession: (session: Session) => void;
  openChannel: (id: string, chat?: string) => void;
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
  visible,
  page,
  navigate,
  projects,
  sessions,
  channels,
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
  const [query, setQuery] = useState('');
  const term = query.trim().toLocaleLowerCase();
  const matches = (text: string) => text.toLocaleLowerCase().includes(term);
  // Reuse the authorized workspace snapshot. Never mount a chat or read a
  // transcript just to populate a row.
  const rows = useMemo(() => {
    const projectNames = new Map(projects.map((p) => [p.id, p.name]));
    const names = new Map<string, string>();
    for (const project of projects) {
      const saved = state?.['project:' + project.id] as
        { terminalInstances?: { id: string; label?: string; customLabel?: string }[] } | undefined;
      if (!Array.isArray(saved?.terminalInstances)) continue;
      for (const tab of saved.terminalInstances) names.set(tab.id, tab.customLabel || tab.label || '');
    }
    const latest = new Map<string, NotificationPage['notifications'][number]>();
    for (const note of notices?.notifications ?? []) {
      if (note.current_binding && !latest.has(note.session_id)) latest.set(note.session_id, note);
    }
    const list: Conversation[] = [];
    for (const session of sessions) {
      const group = session.project_id && projectNames.get(session.project_id);
      if (!group || session.tab_closed || session.parent_session_id || session.record_deletion === 'pending')
        continue;
      if (!names.has(session.id) && ['completed', 'failed', 'cancelled'].includes(session.status)) continue;
      const note = latest.get(session.id);
      const name =
        names.get(session.id) || session.tab_name || session.native_title || session.content_summary || 'agent';
      const summary =
        note?.body ||
        note?.title ||
        (session.content_summary !== name && session.content_summary) ||
        (session.processState === 'busy'
          ? '正在执行'
          : session.processState === 'waiting_for_input'
            ? '等待回复'
            : '');
      list.push({
        key: session.id,
        name,
        group,
        summary,
        session,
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
          channel: tab.id,
          chat: chat?.id,
          time: when(chat?.updated_at),
          unread: chat?.session_id ? (notices?.unread_by_session[chat.session_id] ?? 0) : 0,
        });
      }
    }
    return list.sort((a, b) => b.time - a.time);
  }, [projects, sessions, state, notices, channels]);
  const messages = rows.filter((row) => matches(row.name + ' ' + row.group + ' ' + row.summary));
  const filtered = projects.filter((p) => matches(p.name));
  const unread = rows.reduce((sum, row) => sum + row.unread, 0);
  return (
    <div className="phone-home" hidden={!visible}>
      <div className="phone-main" hidden={page === 'mine'}>
        <header>
          <h1>{page === 'messages' ? '消息' : '项目'}</h1>
          {page === 'messages' ? (
            <button onClick={search} aria-label="全局搜索">
              <Search size={22} />
            </button>
          ) : (
            <button onClick={directory}>项目管理</button>
          )}
        </header>
        <label className="phone-filter">
          <Search size={17} />
          <input
            type="search"
            aria-label="筛选消息或项目"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={page === 'messages' ? '搜索 agent、项目和消息摘要' : '搜索项目'}
          />
          {query && (
            <button aria-label="清空筛选" onClick={() => setQuery('')}>
              <X size={16} />
            </button>
          )}
        </label>
        <ul hidden={page !== 'messages'} aria-label="最近消息">
          {messages.map((row) => (
            <li key={row.key}>
              <button
                aria-label={
                  row.group + ' · ' + row.name + (row.unread ? '，' + row.unread + ' 条未读通知' : '')
                }
                onClick={() => (row.session ? openSession(row.session) : openChannel(row.channel!, row.chat))}
              >
                <span
                  className="phone-avatar"
                  data-channel={!!row.channel}
                  data-color={row.session && projectColor(row.group)}
                >
                  {row.channel ? <Radio size={23} /> : Array.from(row.name)[0]}
                </span>
                <span className="phone-row-text">
                  <strong>{row.name}</strong>
                  <span>
                    {row.group}
                    {row.summary && ' · ' + row.summary}
                  </span>
                </span>
                <span className="phone-trailing">
                  {row.time > 0 && <time>{stamp(row.time)}</time>}
                  {row.unread > 0 && <b>{row.unread > 99 ? '99+' : row.unread}</b>}
                </span>
              </button>
            </li>
          ))}
          {!messages.length && (
            <li className="phone-empty" role="status">
              {loading
                ? '正在加载消息…'
                : error
                  ? '消息加载失败，请检查网络'
                  : term
                    ? '没有匹配的消息'
                    : '暂无消息'}
              {!loading && (
                <button
                  onClick={() => {
                    setQuery('');
                    navigate('projects');
                  }}
                >
                  去选项目
                </button>
              )}
            </li>
          )}
        </ul>
        <ul hidden={page !== 'projects'} aria-label="我的项目">
          {filtered.map((project) => (
            <li key={project.id}>
              <button onClick={() => openProject(project.id, project.name)}>
                <span className="phone-avatar">
                  <Folder size={22} />
                </span>
                <span className="phone-row-text">
                  <strong>{project.name}</strong>
                  {project.description && <span>{project.description}</span>}
                </span>
                <ChevronRight size={18} />
              </button>
            </li>
          ))}
          {!filtered.length && (
            <li className="phone-empty">{loading ? '正在加载项目…' : term ? '没有匹配的项目' : '暂无项目'}</li>
          )}
        </ul>
      </div>
      <nav aria-label="手机主导航">
        {tabs.map(({ id, name, icon: Icon }) => (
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
            {id === 'messages' && unread > 0 && <b>{unread > 99 ? '99+' : unread}</b>}
          </button>
        ))}
      </nav>
    </div>
  );
}

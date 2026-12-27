import {projectOpenModes} from './project-open-modes';
import { estimatedServerNow, formatDisplayTimestamp } from '../lib/display-clock';
import { useBeijingDay } from '../lib/use-daily-user-usage';
import { isLiveSessionStatus } from '../lib/project-session-state';
import { sessionActivityMs } from '../lib/session-activity-model';
import { signalForSession } from '../lib/session-signal-model';
import { useStreamStore } from '../lib/websocket';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { queueProjectAgentDeletion, readNavigation } from '../lib/workspace-session-list';
import { createPortal } from 'react-dom';
import { Dialog } from './Dialog';
import { PhoneProjectDialog } from './PhoneProjectDialog';
import { Activity, Plus, Megaphone, Triangle, Bot, Radio, ListFilter, Search, UserRound, X } from 'lucide-react';
import { api, type Project, type Session } from '../lib/api';
import { agentNativeId } from '../lib/agents';
import { cacheSessionRuntimes } from '../lib/session-runtime-cache';
import { LiveSessionSignalDot } from '../lib/session-signal';
import { isUnread, tabDeletionNoticeSource, type Notification, type NotificationPage } from '../lib/notifications';
import type { ChannelTab } from '../lib/platform-ai';
import './PhoneHome.css';

export type PhonePage = 'agents' | 'super' | 'active' | 'mine';
const byName = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const tabs = [
  { id: 'agents', name: 'Agent', icon: Bot },
  { id: 'super', name: 'Super Agent', icon: Radio },
  { id: 'active', name: '活跃', icon: Activity },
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
  pendingProjects?: Project[];
  onProjectDeleted?: (id: string) => void;
  onProjectCreated?: (project: Project) => void;
  createAgent?: (projectId:string)=>void;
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
    const id = row.session?.id;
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
  pendingProjects = [],
  onProjectCreated,
  onProjectDeleted,
  createAgent,
  openSession,
  openChannel,
  search,
}: Props) {
  const [addingProject, setAddingProject] = useState(false);
  const directory = useRef<HTMLUListElement>(null);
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
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null);
  const projectDeletion = useMutation({
    mutationFn: api.projects.delete,
    retry: false,
    onSuccess: (_, id) => onProjectDeleted?.(id),
    onSettled: () => {
      setDeleteTarget(null);
      void client.invalidateQueries({ queryKey: ['projects'] });
      void client.invalidateQueries({ queryKey: ['sessions'] });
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
  const fallbackNames = new Map<string, string>();
  const hidden = new Set<string>();
  for (const project of projects) {
    const saved = state?.['project:' + project.id] as
      | {
          terminalInstances?: { id: string; label?: string; customLabel?: string }[];
          terminalLabels?: Record<string,string>;
          hiddenSessionIds?: string[];
        }
      | undefined;
    if (Array.isArray(saved?.hiddenSessionIds)) for (const id of saved.hiddenSessionIds) hidden.add(id);
    for(const [id,label] of Object.entries(saved?.terminalLabels??{})){
      if(typeof label==='string' && label.trim())names.set(id,label);
    }
    if (!Array.isArray(saved?.terminalInstances)) continue;
    for (const tab of saved.terminalInstances) {
      if (!tab?.id || hidden.has(tab.id)) continue;
      if (tab.customLabel?.trim()) names.set(tab.id, tab.customLabel);
      if (tab.label?.trim()) fallbackNames.set(tab.id, tab.label);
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
      const saved = fallbackNames.get(session.id);
      const name = names.get(session.id) || (session.tab_name === '工作会话' && saved) ||
        session.tab_name || saved || session.native_title || preview || 'agent';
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
    .map((project) => {
      const items = groups.get(project.id) ?? [];
      const filtered = matches(project.name)
        ? items
        : items.filter((row) => matches(row.name + ' ' + row.summary));
      const running = items.some(
        ({ session }) => session && signalForSession(session, live[session.id], true)?.pulse,
      );
      const latest = items.reduce((time, row) => Math.max(time, row.time), 0);
      return { project, items: filtered, running, latest };
    })
    .sort(
      (a, b) =>
        Number(b.running) - Number(a.running) ||
        (!a.running ? b.latest - a.latest : 0) ||
        byName.compare(a.project.name, b.project.name),
    );
  // Open projects stay in the directory even when their last agent is gone.
  const openIds = new Set(projects.map(project => project.id));
  const newProjects = pendingProjects.filter(project => !openIds.has(project.id) && matches(project.name));
  const shown = [
    ...newProjects.map(project => ({ project, items: [] as Conversation[] })),
    ...projectGroups.filter(({ project, items }) => items.length || matches(project.name)),
  ];
  const renderRow = (row: Conversation, activeRow=false) => (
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
            {(activeRow || row.summary || row.channel) && <span className="truncate">{activeRow ? row.group : row.summary || row.group}</span>}
          </span>
        </span>
        <span className="phone-trailing">{row.time > 0 && <time>{activeRow ? formatDisplayTimestamp(row.time).slice(11,16) : stamp(row.time)}</time>}</span>
      </button>
      {!activeRow && row.unread > 0 && row.note?.project_id && (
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
            if (row.note?.project_id) openNotification(row.note);
            else if (row.session) openSession(row.session);
          }}/>, noticeHost)}
      {projectPicker?.(projectGroups.filter(({ project }) => groups.has(project.id)).map(({ project }) => project))}
      <div className="phone-home" inert={!visible}
        onPointerDownCapture={event => {
          if (revealed && !(event.target as Element).closest('[data-revealed="true"]')) setRevealed(null);
        }}
        onKeyDown={event => { if (event.key === 'Escape') setRevealed(null); }}>
        <div className="phone-main" hidden={page === 'mine'}>
          <div className="phone-search-row">
            <label className="phone-filter">
              <ListFilter size={17} aria-hidden />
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
            <button type="button" aria-label="全局搜索" title="全局搜索" onClick={search}>
              <Search size={22} aria-hidden />
            </button>
            {page === 'agents' && onProjectCreated && (
              <button type="button" aria-label="添加项目" title="添加项目" aria-haspopup="dialog"
                onClick={() => setAddingProject(true)}>
                <Plus size={25} aria-hidden />
              </button>
            )}
          </div>
          {(page === 'agents' || page === 'active') && deletion.isError && (
            <div role="alert" className="phone-delete-error">
              <span>删除失败 · {deletion.error.message}</span>
              <button type="button" aria-label="关闭提示" onClick={() => deletion.reset()}><X size={16} /></button>
            </div>
          )}
          {page === 'agents' && projectDeletion.isError && (
            <div role="alert" className="phone-delete-error">
              <span>删除项目失败 · {projectDeletion.error.message}</span>
              <button type="button" aria-label="关闭提示" onClick={() => projectDeletion.reset()}><X size={16} /></button>
            </div>
          )}
          {deleteTarget && <Dialog title="删除项目" busy={projectDeletion.isPending} onClose={() => setDeleteTarget(null)}>
            <p className="text-[15px] [overflow-wrap:anywhere]">确定删除「{deleteTarget.name}」？项目内运行中的 agent 将停止，磁盘文件和会话历史会保留。</p>
            <div className="mt-4 flex justify-end gap-2">
              <button type="button" className="h-11 rounded-lg px-4" disabled={projectDeletion.isPending}
                onClick={() => setDeleteTarget(null)}>取消</button>
              <button type="button" className="h-11 rounded-lg bg-[#cf2d36] px-4 text-white disabled:opacity-60"
                disabled={projectDeletion.isPending} onClick={() => projectDeletion.mutate(deleteTarget.id)}>
                {projectDeletion.isPending ? '删除中…' : '确认删除'}
              </button>
            </div>
          </Dialog>}
          {addingProject && onProjectCreated && <PhoneProjectDialog onClose={() => setAddingProject(false)}
            onCreated={project => {
              onProjectCreated(project);
              setAddingProject(false);
              setQuery('');
              if (directory.current) directory.current.scrollTop = 0;
            }} />}
          <ul ref={directory} hidden={page !== 'agents'} aria-label="我的项目" className="phone-directory">
            {shown.map(({ project, items }) => {
              const open = !!term || expanded.has(project.id);
              const key = 'project:' + project.id;
              return (
                <li key={project.id}>
                  <SwipeRow className="phone-project" rowKey={key} open={revealed === key} reveal={setRevealed}
                    pending={projectDeletion.isPending} deleteLabel={'删除项目 ' + project.name}
                    onDelete={onProjectDeleted && project.owner_id === userId ? () => {
                      setRevealed(null);
                      projectDeletion.reset();
                      setDeleteTarget(project);
                    } : undefined}>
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
                      <span>{items.length}</span>
                    </button>
                    {createAgent && projectOpenModes(project).some(option=>option.mode==='session') &&
                      <button type="button" className="phone-create-agent" aria-label={`在 ${project.name} 新建 agent`}
                        aria-haspopup="dialog" onClick={()=>createAgent(project.id)}><Plus size={20} aria-hidden/></button>}
                  </SwipeRow>
                  {open && <ul aria-label={project.name + '的 agent'}>
                    {items.length ? items.map(row => renderRow(row)) : <li className="phone-empty">暂无 agent</li>}
                  </ul>}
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
                      : '暂无项目'}
              </li>
            )}
          </ul>
          {page === 'active' && <ActiveAgents rows={rows} term={term} visible={visible}
            loading={loading||channelLoading} error={error||channelError} renderRow={renderRow}/>}
          <ul hidden={page !== 'super'} aria-label="Super Agent 会话">
            {superRows.map(row=>renderRow(row))}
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

function needsObservation(signal?:Session) {
  return !!signal && !!agentNativeId(signal) && signal.status==='running' &&
    (!signal.agent_runtime || signal.agent_runtime.state==='unknown');
}

// A targeted read seeds the existing event stream for a cold row.
function phoneRuntime(client:QueryClient,signal?:Session) {
  const native=signal && agentNativeId(signal);
  return {
    queryKey: ['phone-runtime', signal?.id, native, signal?.agent_environment_id],
    staleTime: 30_000,
    retry: false,
    queryFn: ({ signal: abort }: {signal:AbortSignal}) => readNavigation(abort, async () => {
      const id = signal!.id;
      const { sessions } = await api.sessions.list(undefined, undefined, abort, undefined, id);
      const runtime = sessions.find(item => item.id === id)?.agent_runtime;
      if (!abort.aborted && runtime && runtime.session_id === native) {
        cacheSessionRuntimes(client, [{id, runtime}]);
      }
      return null;
    }),
  };
}

const recentWindow=5*60_000;
function ActiveAgents({rows,visible,term,loading,error,renderRow}:{
  rows:Conversation[];visible:boolean;term:string;loading:boolean;error:boolean;
  renderRow:(row:Conversation,activeRow:boolean)=>ReactNode;
}) {
  const day=useBeijingDay();
  const [,tick]=useState(0);
  const now=estimatedServerNow();
  const live=useStreamStore(state=>state.liveStates);
  const activity=useStreamStore(state=>state.activityAt);
  const client=useQueryClient();
  const unique=new Map<string,Conversation>();
  for(const row of rows){
    const id=row.session?.id ?? row.channelSessionId ?? row.key;
    if(row.session || !unique.has(id))unique.set(id,row);
  }
  // An unobserved running agent may otherwise never qualify for this list.
  const checks=useQueries({queries:visible ? Array.from(unique.values()).flatMap(row=>
    needsObservation(row.signal)?[phoneRuntime(client,row.signal)]:[]) : []});
  const groups=['运行中','近 5 分钟','今日更早'].map(label=>({label,items:[] as Conversation[]}));
  let expires=Infinity;
  for(const row of unique.values()){
    if(term && ![row.group,row.name,row.summary].join(' ').toLocaleLowerCase().includes(term))continue;
    const s=row.signal;
    const running=s && signalForSession(s,live[s.id],true)?.pulse;
    const runtime=s?.agent_runtime;
    // A workspace timestamp alone can be a rename or a configuration change.
    const observed=when(s?.last_activity_at);
    const fallback=!runtime && (s?.processState || observed!==when(s?.updated_at)) ? observed : 0;
    const time=Math.max(s ? activity[s.id] ?? 0 : 0, fallback,
      when(runtime?.last_activity_at),when(runtime?.last_turn_ended_at),row.channel && !s ? row.time : 0);
    if(!running && (!time || (time<day && time+recentWindow<=now)))continue;
    const index=running?0:time+recentWindow>now?1:2;
    if(index===1)expires=Math.min(expires,time+recentWindow);
    groups[index].items.push({...row,time});
  }
  useEffect(()=>{
    if(!visible)return;
    const update=()=>tick(n=>n+1);
    const timer=Number.isFinite(expires)?setTimeout(update,Math.max(1,expires-estimatedServerNow()+1)):undefined;
    document.addEventListener('visibilitychange',update);
    return ()=>{clearTimeout(timer);document.removeEventListener('visibilitychange',update);};
  },[visible,expires]);
  const pending=loading || checks.some(check=>check.isFetching);
  const failed=error || checks.some(check=>check.isError);
  const empty=groups.every(group=>!group.items.length);
  return <ul className="phone-directory phone-active" aria-label="活跃 agent">
    {groups.filter(group=>group.items.length).map(({label,items})=><li key={label}>
      <h3>{label}<span>{items.length}</span></h3>
      <ul aria-label={label}>{items.sort((a,b)=>b.time-a.time||byName.compare(a.name,b.name)).map(row=>renderRow(row,true))}</ul>
    </li>)}
    {(pending||failed||empty) && <li className="phone-empty" role="status">
      {pending?'正在确认执行状态…':failed?'部分状态读取失败':term?'没有匹配的活跃 agent':'今天暂无活跃 agent'}
    </li>}
  </ul>;
}

const deleteWidth = 60;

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
  const needsRuntime = needsObservation(signal);
  useEffect(() => {
    if (!needsRuntime || !rowRef.current) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting));
    observer.observe(rowRef.current);
    return () => observer.disconnect();
  }, [needsRuntime]);

  const client = useQueryClient();
  useQuery({...phoneRuntime(client,signal), enabled:needsRuntime && inView});

  const session = row.session;
  return <li ref={rowRef}>
    <SwipeRow className="phone-agent-row" rowKey={row.key} open={open} reveal={reveal} pending={pending}
      deleteLabel={'删除 ' + row.name} title="关闭并永久删除"
      onDelete={session?.my_access_level === 'delete' ? () => onDelete(session) : undefined}>
      {children}
    </SwipeRow>
  </li>;
}

function SwipeRow({ className, rowKey, open, reveal, pending, deleteLabel, title, onDelete, children }: {
  className: string;
  rowKey: string;
  open: boolean;
  reveal: (id: string | null) => void;
  pending: boolean;
  deleteLabel: string;
  title?: string;
  onDelete?: () => void;
  children: ReactNode;
}) {
  const origin = useRef<{ x: number; y: number; dragging: boolean } | null>(null);
  const [offset, setOffset] = useState<number | null>(null);
  if (!onDelete) return <div className={className}>{children}</div>;
  const rest = open ? deleteWidth : 0;
  function cancel() {
    origin.current = null;
    setOffset(null);
  }
  return (
    <div className={className + ' phone-swipe-row'} data-revealed={open} data-moving={offset !== null}
      style={{ '--reveal': (offset ?? rest) + 'px', '--action-width': deleteWidth + 'px' } as React.CSSProperties}
      onTouchStart={event => {
        if (event.touches.length !== 1 || pending) return cancel();
        const touch = event.touches[0];
        origin.current = { x: touch.clientX, y: touch.clientY, dragging: false };
      }}
      onTouchMove={event => {
        if (!origin.current || event.touches.length !== 1) return cancel();
        const dx = event.touches[0].clientX - origin.current.x;
        const dy = event.touches[0].clientY - origin.current.y;
        if (!origin.current.dragging) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) < 8) return;
          if (Math.abs(dy) > Math.abs(dx) * 1.2) return cancel();
          if (Math.abs(dx) < Math.abs(dy) * 1.2) return;
          origin.current.dragging = true;
        }
        setOffset(Math.max(0, Math.min(deleteWidth, rest - dx)));
      }}
      onTouchCancel={cancel}
      onTouchEnd={event => {
        const start = origin.current;
        const end = event.changedTouches[0];
        if (start?.dragging && end) {
          if (event.cancelable) event.preventDefault();
          reveal(rest + start.x - end.clientX >= deleteWidth / 2 ? rowKey : null);
        } else if (start && end && event.cancelable && !pending) {
          // Some browsers suppress the synthetic click right after a swipe. Only accept
          // a separate, stationary tap that starts and ends on the same exposed button.
          event.preventDefault();
          const button = (event.target as Element).closest('button');
          if (button && Math.hypot(end.clientX - start.x, end.clientY - start.y) < 8 &&
              button === document.elementFromPoint(end.clientX, end.clientY)?.closest('button')) {
            if (!open || button.classList.contains('phone-row-delete')) button.click();
            else reveal(null);
          }
        }
        cancel();
      }}
      onKeyDown={event => {
        if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
          event.preventDefault();
          reveal(event.key === 'ArrowLeft' ? rowKey : null);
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
      <button type="button" className="phone-row-delete" aria-label={deleteLabel}
        title={title} aria-hidden={!open} disabled={!open || pending}
        onClick={onDelete}>{pending && open ? '删除中…' : '删除'}</button>
    </div>
  );
}

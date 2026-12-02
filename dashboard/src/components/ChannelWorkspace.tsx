import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, Settings2 } from 'lucide-react';
import { channelTabsKey, platformAiApi, type ChannelTab } from '../lib/platform-ai';
import { api, type ConversationMessage } from '../lib/api';
import { agentNativeId } from '../lib/agents';
import { isSessionEnded } from '../lib/session-signal-model';
import { useSessionResume } from '../lib/use-session-resume';
import { SessionResumeFeedback } from './SessionResumeFeedback';
import { SessionWorkspacePane } from './SessionWorkspacePane';
import { Terminal } from './Terminal';
import { ProjectNotificationsPanel } from './ProjectNotificationsPanel';
import { Dialog } from './Dialog';

const field = 'min-w-0 rounded-md border px-2 py-1.5 text-sm disabled:opacity-40';
const style = {background: 'var(--bg-primary)', borderColor: 'var(--border)'};

export function ChannelTabDialog({tab, onClose, onSaved}: {
  tab?: ChannelTab; onClose: () => void; onSaved: (id: string) => void;
}) {
  const client = useQueryClient();
  const [name, setName] = useState(tab?.name ?? '');
  const [prompt, setPrompt] = useState(tab?.prompt ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit() {
    setBusy(true);
    setError('');
    try {
      const {id} = await platformAiApi.saveChannelTab(tab?.channel_id ? {prompt} : {name: name.trim(), prompt}, tab?.id);
      await client.invalidateQueries({queryKey: channelTabsKey});
      await client.invalidateQueries({queryKey: ['platform-ai-project-notifications']});
      onSaved(id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败');
      setBusy(false);
    }
  }
  return <Dialog title={tab ? '项目经理设置' : '新建项目经理标签页'} onClose={onClose} busy={busy}>
    <form className="space-y-4" onSubmit={event => {event.preventDefault(); if (!busy) void submit();}}>
      {!tab?.channel_id && <label className="flex flex-col gap-1.5 text-sm">标签页名称
        <input className={field} style={style} value={name} onChange={event => setName(event.target.value)} maxLength={100} required disabled={busy} />
      </label>}
      <label className="flex flex-col gap-1.5 text-sm">独立提示词
        <textarea className={field + ' min-h-28 resize-y'} style={style} value={prompt} onChange={event => setPrompt(event.target.value)}
          maxLength={8000} disabled={busy} placeholder="补充这个项目经理负责的工作、调度规则和汇报偏好" />
      </label>
      {error && <p role="alert" className="text-sm text-red-400">{error}</p>}
      <button className={field} style={style} disabled={busy || (!tab?.channel_id && !name.trim())}>{busy ? '保存中…' : '保存'}</button>
    </form>
  </Dialog>;
}

export function ChannelWorkspace({tab, canWrite, onEdit, userId}: {
  tab: ChannelTab; canWrite: boolean; onEdit: () => void; userId: string;
}) {
  const [selectedId, setSelectedId] = useState<string | undefined>(() => {
    try {return sessionStorage.getItem('channel-conversation:' + tab.id) || undefined;}
    catch {return undefined;}
  });
  const [notifications, setNotifications] = useState(false);
  const [controlsHost,setControlsHost] = useState<HTMLDivElement|null>(null);
  const selected = tab.conversations.find(item => item.id === selectedId) ?? tab.conversations[0];
  const chatLabel = (chat: ChannelTab['conversations'][number]) => {
    const type = {web: '', single: '私聊', chat: '聊天', notification: '群通知'}[chat.kind];
    return [...new Set([type, chat.title, chat.address].filter(Boolean))].join(' · ');
  };
  const recipientId = !tab.channel_id ? 'manager:' + tab.id
    : selected?.kind === 'single' || selected?.kind === 'chat' ? 'chat:' + selected.id : undefined;

  return <section className="flex h-full min-h-0 min-w-0 flex-col" aria-label={tab.name + ' 渠道工作区'}>
    <header className="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2" style={{borderColor:'var(--border)'}}>
      <h1 className="min-w-0 truncate text-sm font-medium">{tab.name}</h1>
      {tab.channel_id && tab.conversations.length > 0 && <select aria-label="切换渠道会话" className={field + ' max-w-[min(100%,30rem)]'} style={style}
        value={selected?.id || ''} onChange={event => {
          setSelectedId(event.target.value);
          try {sessionStorage.setItem('channel-conversation:' + tab.id, event.target.value);} catch {/* Browser storage is optional. */}
        }}>{tab.conversations.map(chat => <option key={chat.id} value={chat.id}>{chatLabel(chat)}</option>)}</select>}
      <span className="text-xs" style={{color:'var(--text-secondary)'}}>{!tab.enabled ? '渠道已停用' : tab.preferred_account ? `Luna Max Fast · 优先 ${tab.preferred_account}` : '使用 Codex Engine 默认模型'}</span>
      <div className="ml-auto flex gap-1">
        <div ref={setControlsHost} />
        <button type="button" className={field + ' flex items-center gap-1.5'} style={style} aria-pressed={notifications} onClick={() => setNotifications(value => !value)}>
          <Bell size={14} aria-hidden="true" />项目通知
        </button>
        {canWrite && <button type="button" className={field + ' flex items-center gap-1.5'} style={style} onClick={onEdit}>
          <Settings2 size={14} aria-hidden="true" />提示词
        </button>}
      </div>
    </header>
    <div className="min-h-0 flex-1 overflow-hidden">
      {notifications ? <div className="h-full overflow-auto">
        <ProjectNotificationsPanel key={recipientId || tab.id} canWrite={canWrite} enabled={tab.enabled} initialRecipient={recipientId} />
      </div> : selected ? <ChannelSession key={selected.id} chat={selected} userId={userId} controlsHost={controlsHost} canWrite={canWrite && selected.can_send && tab.enabled} />
        : <p className="p-4 text-sm" style={{color:'var(--text-secondary)'}}>此渠道还没有会话。收到第一条渠道消息后，可以在这里查看。</p>}
    </div>
  </section>;
}

function ChannelSession({chat, userId, canWrite, controlsHost}: {chat: ChannelTab['conversations'][number]; userId: string; canWrite: boolean; controlsHost: HTMLElement|null}) {
  const queryClient = useQueryClient();
  const archiveKey = useMemo(() => ['platform-ai-conversation', chat.id], [chat.id]);
  const archive = useQuery({queryKey:archiveKey, queryFn:({signal}) => platformAiApi.conversation(chat.id, signal)});
  const history = useMemo((): ConversationMessage[] => archive.data?.messages.map(message => {
    const heading = message.role === 'notice' ? /^\*\*([^\r\n]+)\*\*\r?\n\r?\n/.exec(message.content) : null;
    const title = heading?.[1].replace(/\\([\\`*_\[\]<>])/g,'$1').replace(' / ', ' | ');
    const card = title && title.includes(' | ');
    return {id:message.id, role:message.role === 'user' || card ? 'user' : 'assistant',
      text:card && heading ? message.content.slice(heading[0].length) : message.content, timestamp:message.created_at.includes('T') ? message.created_at : message.created_at.replace(' ','T') + 'Z',
      ...(message.native_client_id ? {client_id:message.native_client_id} : {}),
      ...(message.role === 'assistant' ? {phase:'final'} : {}),
      ...(card ? {input_source:{kind:'project_result', label:title}} : {}),
      channel_record:{images:message.attachments, error:message.error, report:message.report}};
  }) ?? [], [archive.data]);
  useEffect(() => {
    const events = new EventSource(`/api/platform-ai/conversations/${encodeURIComponent(chat.id)}/events`);
    events.onmessage = () => {void queryClient.invalidateQueries({queryKey:archiveKey});};
    return () => events.close();
  }, [queryClient, archiveKey, chat.id]);
  const existingId = archive.data?.conversation.session_id || chat.session_id;
  const current = useQuery({queryKey:['channel-session', existingId], queryFn:() => api.sessions.get(existingId!), enabled:!!existingId});
  const open = useQuery({
    queryKey:['open-channel-session', chat.id, canWrite],
    queryFn:async() => {
      const result = await platformAiApi.openChannelSession(chat.id, canWrite);
      const session = await api.sessions.get(result.session_id);
      queryClient.setQueryData(['channel-session', result.session_id], session);
      void queryClient.invalidateQueries({queryKey:archiveKey});
      return session;
    },
    enabled:!existingId || canWrite && !!current.data && !agentNativeId(current.data.session),
    retry:false,
    refetchOnWindowFocus:false,
    staleTime:Infinity,
  });
  const session = current.data?.session ?? open.data?.session;
  const resume = useSessionResume('channel:' + chat.id);
  const state = session && resume.states[session.id];
  const resuming = state?.phase === 'starting' || state?.phase === 'connecting';
  const refresh = async () => {
    if (session) await queryClient.invalidateQueries({queryKey:['channel-session', session.id]});
  };
  const error = open.error ?? current.error ?? archive.error;
  useEffect(() => { if (open.error) void queryClient.invalidateQueries({queryKey:archiveKey}); }, [open.error, queryClient, archiveKey]);
  return <div className="flex h-full min-h-0 flex-col">
    {error && <div className="flex items-center gap-2 px-4 py-2 text-sm">
      <p role="alert" className="session-chat-error">{error.message}</p>
      {canWrite && <button type="button" className={field} style={style} onClick={() => void open.refetch()}>重试连接</button>}
    </div>}
    {!session && !error && <p role="status" className="p-4 text-sm">正在读取对话…</p>}
    {session && <div className="relative min-h-0 flex-1">
      <SessionWorkspacePane
        session={canWrite ? session : {...session, my_access_level:'read'}}
        userId={userId} active channelMessages={history} controlsHost={controlsHost}
        renderTerminal={(visible,suspended,onReady) => <Terminal sessionId={session.id} visible={visible} suspended={suspended}
          passiveResize={!canWrite} cliType={session.cli_type ?? undefined} agent={session.agent} onReady={onReady}
          onExit={() => {resume.terminalExited(session.id); void refresh();}} />}
        onResume={canWrite && isSessionEnded(session.status) && agentNativeId(session) ? () => {void resume.resume(session.id).finally(refresh);} : undefined}
        onReload={canWrite && agentNativeId(session) ? async () => {await resume.reload(session.id); await refresh();} : undefined}
        onNewConversation={canWrite && agentNativeId(session) ? async (preference,nativeId,environmentId) => {
          const next = await resume.newConversation(session.id, preference, nativeId, environmentId);
          await refresh();
          return next;
        } : undefined}
        resuming={resuming} resumeFailed={state?.phase === 'error'}
      />
      {state && <SessionResumeFeedback state={state} onDismiss={() => resume.forget(session.id)} />}
    </div>}
  </div>;
}

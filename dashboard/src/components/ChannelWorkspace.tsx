import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, Settings2 } from 'lucide-react';
import { platformAiApi, type ChannelTab, type ChannelTabConversation } from '../lib/platform-ai';
import { api, type ConversationMessage } from '../lib/api';
import { agentNativeId } from '../lib/agents';
import { isSessionEnded } from '../lib/session-signal-model';
import { useSessionResume } from '../lib/use-session-resume';
import { SessionResumeFeedback } from './SessionResumeFeedback';
import { SessionWorkspacePane } from './SessionWorkspacePane';
import { Terminal } from './Terminal';
import { ChannelInlineName } from './ChannelInlineName';

const field = 'min-w-0 rounded-md border px-2 py-1.5 text-sm disabled:opacity-40';
const style = {background: 'var(--bg-primary)', borderColor: 'var(--border)'};

export function ChannelWorkspace({tab, selected, canWrite, onEdit, onSelectChat, onRenameChat, userId}: {
  tab: ChannelTab; selected?: ChannelTabConversation; canWrite: boolean; onEdit?: () => void;
  onSelectChat: (id: string) => void; onRenameChat?: (id: string, name: string) => Promise<void>; userId: string;
}) {
  const [controlsHost,setControlsHost] = useState<HTMLDivElement|null>(null);
  const canRenameChat = selected?.kind === 'single' || selected?.kind === 'chat';
  return <section className="flex h-full min-h-0 min-w-0 flex-col" aria-label={tab.name + ' 渠道工作区'}>
    <header className="flex shrink-0 flex-wrap items-center gap-2 border-b px-2 py-1" style={{borderColor:'var(--border)'}}>
      {onEdit && <button type="button" className="workspace-header-button border" style={style} onClick={onEdit}>
        <Settings2 size={14} aria-hidden="true" />渠道设置
      </button>}
      {tab.channel_id && selected && (canRenameChat || tab.conversations.length > 1) &&
        <div className="flex h-6 min-w-0 max-w-full items-center rounded border focus-within:outline focus-within:outline-[var(--accent)]" style={style}>
          <ChannelInlineName key={selected.id} name={selected.title} editLabel="编辑会话名称"
            className="workspace-header-button min-w-0 max-w-64"
            onRename={canRenameChat && onRenameChat ? name => onRenameChat(selected.id, name) : undefined} />
          {tab.conversations.length > 1 && <div className="relative grid h-full w-6 shrink-0 place-items-center">
            <ChevronDown size={13} aria-hidden="true" />
            <select aria-label="切换聊天" title="切换聊天"
              className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
              value={selected.id} onChange={event => onSelectChat(event.target.value)}>
              {tab.conversations.map(chat => <option key={chat.id} value={chat.id}>{chat.title}</option>)}
            </select>
          </div>}
        </div>}
      <div ref={setControlsHost} className="ml-auto" />
    </header>
    <div className="min-h-0 flex-1 overflow-hidden">
      {selected ? <ChannelSession key={selected.id} chat={selected} userId={userId} controlsHost={controlsHost} canWrite={canWrite && selected.can_send && tab.enabled} />
        : <p className="p-4 text-sm" style={{color:'var(--text-secondary)'}}>此渠道还没有会话。收到第一条渠道消息后，可以在这里查看。</p>}
    </div>
  </section>;
}

function ChannelSession({chat, userId, canWrite, controlsHost}: {chat: ChannelTabConversation; userId: string; canWrite: boolean; controlsHost: HTMLElement|null}) {
  const queryClient = useQueryClient();
  const archiveKey = useMemo(() => ['platform-ai-conversation', chat.id], [chat.id]);
  const archive = useQuery({queryKey:archiveKey, queryFn:({signal}) => platformAiApi.conversation(chat.id, signal)});
  const history = useMemo((): ConversationMessage[] => archive.data?.messages.flatMap(message => {
    const heading = message.role === 'notice' ? /^\*\*([^\r\n]+)\*\*\r?\n\r?\n/.exec(message.content) : null;
    const label = heading?.[1].replace(/\\([\\`*_\[\]<>])/g,'$1');
    const title = label?.includes(' | ') ? label : label?.replace(' / ', ' | ');
    const card = heading && title?.includes(' | ') ? {label:title, text:message.content.slice(heading[0].length)} : null;
    const timestamp = message.created_at.includes('T') ? message.created_at : message.created_at.replace(' ','T') + 'Z';
    const original: ConversationMessage = {
      id:message.id, role:message.role === 'user' || card ? 'user' : 'assistant', text:card?.text ?? message.content, timestamp,
      ...(message.native_client_id ? {client_id:message.native_client_id} : {}),
      ...(message.role === 'assistant' ? {phase:'final'} : {}),
      ...(card ? {input_source:{kind:'project_result', label:card.label}} : {}),
      channel_record:{images:message.attachments, error:message.error, report:message.report},
    };
    const report = message.report;
    if (message.role !== 'notice' || report?.status !== 'sent') return [original];

    const delivery: ConversationMessage = {
      id:card ? message.id + ':delivery' : message.id,
      role:'assistant', timestamp,
      text:report.delivered_content ?? (report.content || [heading?.[1], '投递原文未留存'].filter(Boolean).join('\n\n')),
      channel_record:card ? {report} : original.channel_record,
    };
    return card ? [original, delivery] : [delivery];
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

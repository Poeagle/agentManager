import { phoneTimeSeparators } from '../lib/phone-time';
import {useTouchPhone} from '../lib/phone-workspace';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChannelRecords } from './ChannelRecords';
import { ReadingToolButton } from './ReadingToolButton';
import { Settings2 } from 'lucide-react';
import { channelTabsKey, platformAiApi, type ChannelTab, type ChannelTabConversation } from '../lib/platform-ai';
import { api, ApiError, type ConversationMessage } from '../lib/api';
import { agentNativeId, sessionAgent } from '../lib/agents';
import { isSessionEnded } from '../lib/session-signal-model';
import { useSessionResume } from '../lib/use-session-resume';
import { SessionResumeFeedback } from './SessionResumeFeedback';
import { SessionWorkspacePane } from './SessionWorkspacePane';
import { ChannelInlineName } from './ChannelInlineName';
import { ConversationBubble } from './ConversationTranscript';
import './SessionConversation.css';

// Archived transport messages may predate any engine binding.
const channelAgent = {...sessionAgent({agent_id:'channel'}),label:'Agent'};
const noNavigation = () => {};

type SearchTarget={active:boolean;target?:{sessionId:string;focus:import('../lib/notifications').ConversationFocus}|null};
export function ChannelWorkspace({active,target,tab, selected, canWrite, onEdit, onRenameChat, userId}: SearchTarget&{
  controlsHost: HTMLElement | null; tab: ChannelTab; selected?: ChannelTabConversation; canWrite: boolean; onEdit?: () => void;
  onRenameChat?: (id: string, name: string) => Promise<void>; userId: string;
}) {
  const phone = useTouchPhone();
  const tools = <>
    {onEdit && <ReadingToolButton aria-label={tab.channel_id ? '会话设置' : '渠道设置'} aria-haspopup="dialog" onClick={onEdit}>
      <Settings2 size={14} aria-hidden="true" />
    </ReadingToolButton>}
    <ChannelRecords compact />
    {tab.channel_id && selected && <ChannelInlineName key={selected.id} name={selected.title} editLabel="编辑会话名称"
      className="channel-chat-name" detail={selected.address} compact={phone}
      onRename={onRenameChat ? name => onRenameChat(selected.id,name) : undefined} />}
  </>;
  return <section className="flex h-full min-h-0 min-w-0 flex-col" aria-label={tab.name + ' 渠道工作区'}>
    {selected ? <ChannelSession active={active} target={target} key={selected.id} chat={selected} userId={userId}
       tools={tools} canWrite={canWrite && selected.can_send && tab.enabled} />
      : <>
        {!phone && <div className="conversation-reading-actions px-4 py-1">{tools}</div>}
        <p className="p-4 text-sm" style={{color:'var(--text-secondary)'}}>{phone ? '此渠道暂无会话' : '此机器人暂无会话。可在左侧添加用户绑定，选择消息来源或等绑定用户发来消息。'}</p>
      </>}
  </section>;
}

function ChannelSession({active,target,chat,userId,canWrite,tools}: SearchTarget & {
  chat: ChannelTabConversation; userId: string; canWrite: boolean;  tools: ReactNode;
}) {
  const queryClient = useQueryClient();
  const archiveKey = useMemo(() => ['platform-ai-conversation', chat.id], [chat.id]);
  const archive = useQuery({
    queryKey:archiveKey, queryFn:({signal}) => platformAiApi.conversation(chat.id, signal),
    retry:(attempt, error) => !(error instanceof ApiError && error.status < 500) && attempt < 3,
  });
  const archiveDenied = archive.error instanceof ApiError && [401,403,404].includes(archive.error.status);
  const records = archiveDenied ? undefined : archive.data?.messages;
  const history = useMemo((): ConversationMessage[] => records?.flatMap(message => {
    const heading = message.role === 'notice' ? /^\*\*([^\r\n]+)\*\*\r?\n\r?\n/.exec(message.content) : null;
    const label = heading?.[1].replace(/\\([\\`*_[\]<>])/g,'$1');
    const title = label?.includes(' | ') ? label : label?.replace(' / ', ' | ');
    const card = heading && title?.includes(' | ') ? {label:title, text:message.content.slice(heading[0].length)} : null;
    const timestamp = message.channel_time_ms != null ? new Date(message.channel_time_ms).toISOString()
      : message.created_at.includes('T') ? message.created_at : message.created_at.replace(' ','T') + 'Z';
    const clientId = message.native_client_id ?? (message.channel_time_ms != null ? message.id : undefined);
    const quotedImageCount = message.quoted_image_count || 0;
    const quote = message.quoted_text || quotedImageCount || message.quote_unavailable ? {
      text:message.quote_unavailable ? '引用原文不可用' : message.quoted_text,
      images:quotedImageCount ? message.attachments?.slice(-quotedImageCount) : undefined,
    } : undefined;
    const images = quotedImageCount ? message.attachments?.slice(0, -quotedImageCount) : message.attachments;
    const original: ConversationMessage = {
      id:message.id, role:message.role === 'user' || card ? 'user' : 'assistant', text:card?.text ?? message.content, timestamp,
      ...(clientId ? {client_id:clientId} : {}),
      ...(message.role === 'assistant' ? {phase:'final'} : {}),
      ...(card ? {input_source:{kind:'project_result', label:card.label}} : {}),
      channel_record:{images, quote, status:message.status, error:message.error, report:message.report, channel_time_ms:message.channel_time_ms},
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
  }) ?? [], [records]);
  useEffect(() => {
    const events = new EventSource(`/api/platform-ai/conversations/${encodeURIComponent(chat.id)}/events`);
    events.onmessage = () => {void queryClient.invalidateQueries({queryKey:archiveKey});};
    return () => events.close();
  }, [queryClient, archiveKey, chat.id]);
  const existingId = archive.data?.conversation.session_id || chat.session_id;
  const current = useQuery({
    queryKey:['channel-session', existingId], queryFn:() => api.sessions.get(existingId!),
    enabled:active && !!existingId, retry:false,
  });
  const needsOpen = !existingId || (canWrite && current.isSuccess && !agentNativeId(current.data.session));
  const open = useQuery({
    queryKey:['open-channel-session', chat.id, canWrite, existingId],
    queryFn:async() => {
      const result = await platformAiApi.openChannelSession(chat.id, canWrite);
      const session = await api.sessions.get(result.session_id);
      queryClient.setQueryData(['channel-session', result.session_id], session);
      void queryClient.invalidateQueries({queryKey:archiveKey});
      if (!existingId) void queryClient.invalidateQueries({queryKey:channelTabsKey});
      return session;
    },
    enabled:active && !archiveDenied && needsOpen,
    retry:false,
    refetchOnWindowFocus:false,
    staleTime:Infinity,
  });
  // A failed permission check must take precedence over any previously opened session.
  const opened = open.isSuccess && (!existingId || open.data.session.id === existingId) ? open.data.session : undefined;
  const session = archiveDenied || current.isError ? undefined : needsOpen ? opened : current.data?.session;
  const resume = useSessionResume('channel:' + chat.id);
  const state = session && resume.states[session.id];
  const resuming = state?.phase === 'starting';
  const refresh = () => {
    if (session) void queryClient.invalidateQueries({queryKey:['channel-session', session.id]});
  };
  const failed = archiveDenied ? archive : current.isError ? current
    : needsOpen && open.isError ? open : archive.isError ? archive : null;
  const phone = useTouchPhone();
  const historyArea = useRef<HTMLDivElement>(null);
  const showHistory = !session && !!archive.data && !archiveDenied;
  const separator = phone && showHistory ? phoneTimeSeparators() : null;
  const tail = history.at(-1);
  useLayoutEffect(() => {
    const area = historyArea.current;
    if (phone && active && showHistory && area && !target) area.scrollTop = area.scrollHeight;
  }, [active, phone, showHistory, target, tail?.id, tail?.text]);
  useEffect(() => { if (open.error) void queryClient.invalidateQueries({queryKey:archiveKey}); }, [open.error, queryClient, archiveKey]);
  return <div className="flex h-full min-h-0 min-w-0 flex-col">
    {showHistory && <div className="session-chat min-w-0 flex-1">
      <div ref={historyArea} className="session-chat-scroll" aria-label="渠道消息历史">
        <div className="session-chat-feed">
          {history.map(message => <Fragment key={message.id}>
            {separator?.(message)}
            <ConversationBubble message={message} streaming={false}
              agent={channelAgent} agentName={channelAgent.label} showStatistics={false}
              projectId={null} onNavigate={noNavigation} onQuoteJump={id => document.getElementById(id)?.scrollIntoView()} />
          </Fragment>)}
        </div>
      </div>
    </div>}
    {(!session || failed) && <div className="channel-connection">
      {!session && <div className="conversation-reading-actions">{tools}</div>}
      {failed ? <>
        <p role="alert">{failed.error?.message}{showHistory && <span className="block">仅可查看历史</span>}</p>
        {(canWrite || failed !== open) && <button type="button" disabled={failed.isFetching}
          onClick={() => void failed.refetch()}>重试连接</button>}
      </> : <p role="status">{archive.data ? '正在连接 Agent…' : '正在读取对话…'}</p>}
    </div>}
    {session && <div className="relative min-h-0 flex-1">
      <SessionWorkspacePane focusTarget={target?.sessionId===session.id?target.focus:null}
        session={canWrite ? session : {...session, my_access_level:'read'}}
        userId={userId} active={active} channelMessages={history}  sessionTools={tools}
        onResume={canWrite && isSessionEnded(session.status) && agentNativeId(session) ? () => {void resume.resume(session.id).finally(refresh);} : undefined}
        onNewConversation={canWrite && agentNativeId(session) ? async (preference,nativeId,environmentId,brief,preparationMs,briefCheck) => {
          const next = await resume.newConversation(session.id, preference, nativeId, environmentId, brief, preparationMs, briefCheck);
          refresh();
          return next;
        } : undefined}
        resuming={resuming} resumeFailed={state?.phase === 'error'}
      />
      {state && <SessionResumeFeedback state={state} onDismiss={() => resume.forget(session.id)} />}
    </div>}
  </div>;
}

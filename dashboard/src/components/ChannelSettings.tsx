import { useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';
import { channelTabsKey, platformAiApi, type ChannelTab, type ChannelTabConversation, type ProjectNotificationSettings } from '../lib/platform-ai';
import { ChannelConnections } from './ChannelConnections';
import { channelAddLabel, type ChannelDirectory, type ChannelDirectoryId } from '../lib/channel-directories';
import { Dialog } from './Dialog';

const field = 'min-w-0 rounded-md border px-2 py-1.5 text-sm disabled:opacity-40';
const style = {background: 'var(--bg-primary)', borderColor: 'var(--border)'};
const muted = {color: 'var(--text-secondary)'};
const notificationSettingsKey = ['platform-ai-project-notifications'] as const;

export function ChannelDirectoryDialog({directories, onClose, onSave}: {
  directories: readonly ChannelDirectory[];
  onClose: () => void;
  onSave: (id: ChannelDirectoryId) => Promise<void>;
}) {
  const [selectedId, setSelectedId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const selected = directories.find(directory => directory.id === selectedId);
  async function save() {
    if (!selected || busy) return;
    setBusy(true);
    setError('');
    try { await onSave(selected.id); }
    catch (failure) { setError(failure instanceof Error ? failure.message : '目录添加失败'); }
    finally { setBusy(false); }
  }
  return <Dialog title="添加渠道目录" busy={busy} onClose={onClose}>
    <form className="space-y-4" onSubmit={event => {event.preventDefault(); void save();}}>
      <label className="flex flex-col gap-1.5 text-sm">渠道目录
        <select className={field} style={style} value={selectedId} disabled={busy} required
          onChange={event => setSelectedId(event.target.value)}>
          <option value="">选择渠道目录</option>
          {directories.map(directory => <option key={directory.id} value={directory.id}>{directory.name}</option>)}
        </select>
      </label>
      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      <button className={primaryButton} disabled={busy || !selected}>{busy ? '正在添加…' : '添加目录'}</button>
    </form>
  </Dialog>;
}

const primaryButton = field + ' border-[var(--accent)] bg-[var(--accent)] font-medium text-white';
const sections = [
  {id:'profile', name:'基本设置'},
  {id:'connection', name:'连接参数'},
  {id:'access', name:'用户映射'},
] as const;

export function ChannelSettings({tab, directory, tabs, chat, userId, canWriteTab, canManageConnections, onClose, onSaved}: {
  tab?: ChannelTab;
  directory?: ChannelDirectory;
  tabs: ChannelTab[];
  chat?: ChannelTabConversation;
  userId: string;
  canWriteTab: boolean;
  canManageConnections: boolean;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const [createdId, setCreatedId] = useState<string>();
  const [section, setSection] = useState<(typeof sections)[number]['id']>(
    tab ? (canWriteTab ? 'profile' : 'connection') : directory?.id === 'platform' ? 'profile' : 'connection',
  );
  const [busy, setBusy] = useState(false);
  const channelId = tab?.channel_id ?? createdId;
  const selectedTab = tab ?? tabs.find(item => item.channel_id === channelId);
  const editableProfile = canWriteTab && (!!selectedTab || directory?.id === 'platform');
  const editableConnection = canManageConnections && (!!channelId || !!directory?.kinds.length);
  const available = sections.filter(item => item.id === 'profile' ? editableProfile : editableConnection && (item.id !== 'access' || !!channelId));
  const current = available.find(item => item.id === section) ?? available[0];
  const title = tab ? '渠道设置' : directory ? channelAddLabel(directory) : '渠道设置';

  return <Dialog title={title} busy={busy} size="image" width={576} onClose={onClose}>
    {available.length > 1 && <div role="group" aria-label="设置分区" className="mb-4 flex flex-wrap gap-1 border-b pb-2"
      style={{borderColor:'var(--border)'}}>
      {available.map(item => <button key={item.id} type="button" className="workspace-header-button"
        aria-pressed={item.id === current?.id} disabled={busy}
        style={item.id === current?.id ? {background:'var(--bg-tertiary)', color:'var(--text-primary)'} : muted}
        onClick={() => setSection(item.id)}>{item.name}</button>)}
    </div>}
    {current?.id === 'profile' && <ChannelProfileForm tab={selectedTab} chat={chat} userId={userId}
      busy={busy} onBusyChange={setBusy} onSaved={onSaved} />}
    {current && current.id !== 'profile' && <ChannelConnections channelId={channelId} kinds={directory?.kinds ?? []}
      section={current.id} userId={userId} canRevealStored={!!selectedTab} onCreated={id => {
        setCreatedId(id);
        setSection('access');
      }} />}
  </Dialog>;
}

function ChannelProfileForm({tab, chat, userId, busy, onBusyChange, onSaved}: {
  tab?: ChannelTab;
  chat?: ChannelTabConversation;
  userId: string;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onSaved: (id: string) => void;
}) {
  const client = useQueryClient();
  const settings = useQuery({queryKey: [...notificationSettingsKey, userId], queryFn: platformAiApi.projectNotifications});
  const [name, setName] = useState(tab?.name ?? '');
  const [prompt, setPrompt] = useState(tab?.prompt ?? '');
  const [recipientSelection, setRecipientSelection] = useState<string>();
  const [conversationTitle, setConversationTitle] = useState<{id: string; title: string}>();
  const [projectSelection, setProjectSelection] = useState<Set<string>>();
  const [error, setError] = useState('');
  const channelId = tab?.channel_id ?? null;
  const candidates = settings.data?.recipients.filter(item => channelId
    ? item.channel_id === channelId
    : item.id === 'manager:' + tab?.id) ?? [];
  const chatDestinations = new Set(candidates.filter(item => item.id.startsWith('chat:'))
    .map(item => JSON.stringify([item.external_user_id, item.chat_id])));
  const recipients = candidates.filter(item => !item.id.startsWith('binding:')
    || !chatDestinations.has(JSON.stringify([item.external_user_id, item.chat_id])));
  const rulesFor = (id: string) => settings.data?.rules.filter(rule => rule.recipient_id === id
    || (id.startsWith('chat:') && rule.recipient_id.startsWith('binding:') && rule.conversation_id === id.slice(5))) ?? [];
  const recipient = recipients.find(item => item.id === recipientSelection)
    ?? recipients.find(item => item.id === 'chat:' + chat?.id)
    ?? recipients.find(item => rulesFor(item.id).length > 0)
    ?? recipients[0];
  const conversationId = recipient?.id.startsWith('chat:') ? recipient.id.slice(5) : !recipient ? chat?.id : undefined;
  const renameChat = tab?.channel_id ? tab.conversations.find(item =>
    item.id === conversationId && (item.kind === 'chat' || item.kind === 'single')) : undefined;
  const savedRules = recipient ? rulesFor(recipient.id) : [];
  const selected = projectSelection ?? new Set(savedRules.map(rule => rule.project_id));
  const pausedProjects = new Set(savedRules.filter(rule => !rule.enabled).map(rule => rule.project_id));
  const canSelectProjects = !settings.isPending && !settings.isError && (!channelId || !!recipient);

  async function save() {
    onBusyChange(true);
    setError('');
    try {
      const {id} = await platformAiApi.saveChannelTab({
        channel_id: channelId,
        name: name.trim(),
        prompt,
        ...(conversationTitle?.id === renameChat?.id && conversationTitle ? {conversation: conversationTitle} : {}),
        ...(projectSelection && canSelectProjects ? {projects: {recipient_id: recipient?.id, project_ids: [...selected]}} : {}),
      }, tab?.id);
      await Promise.all([
        client.invalidateQueries({queryKey: channelTabsKey}),
        client.invalidateQueries({queryKey: notificationSettingsKey}),
      ]);
      onSaved(id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败');
    } finally {
      onBusyChange(false);
    }
  }

  return <form className="space-y-4" onSubmit={event => {event.preventDefault(); if (!busy) void save();}}>
    {tab?.channel_name && <p className="text-xs" style={muted}>绑定渠道 · {tab.channel_name}</p>}
    <label className="flex flex-col gap-1.5 text-sm">显示名称
      <input className={field} style={style} value={name} onChange={event => setName(event.target.value)} maxLength={100} required disabled={busy} />
    </label>
    {channelId && recipients.length > 1 && <label className="flex flex-col gap-1.5 text-sm">接收会话
      <select className={field} style={style} value={recipient?.id} disabled={busy} onChange={event => {
        setRecipientSelection(event.target.value);
        setConversationTitle(undefined);
        setProjectSelection(undefined);
      }}>
        {recipients.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>}
    {renameChat && <label className="flex flex-col gap-1.5 text-sm">接收会话名称
      <input className={field} style={style} value={conversationTitle?.id === renameChat.id ? conversationTitle.title : renameChat.title}
        maxLength={100} required disabled={busy} onChange={event => setConversationTitle({id:renameChat.id, title:event.target.value})} />
    </label>}
    <fieldset disabled={busy}>
      <legend className="mb-1.5 text-sm font-medium" id="channel-projects-label">绑定项目</legend>
      {settings.isPending && <p role="status" className="text-sm" style={muted}>正在读取项目…</p>}
      {settings.error && <p role="alert" className="text-sm text-red-500">{settings.error.message} <button type="button" className="underline" onClick={() => void settings.refetch()}>重试</button></p>}
      {!settings.isPending && !settings.isError && !canSelectProjects && <p className="text-sm" style={muted}>此渠道暂无可用的接收会话。</p>}
      {canSelectProjects && <ChannelProjectPicker key={recipient?.id} projects={settings.data?.projects ?? []}
        selected={selected} paused={pausedProjects} onChange={setProjectSelection} />}
    </fieldset>
    <details>
      <summary className="cursor-pointer text-sm">独立提示词</summary>
      <textarea aria-label="独立提示词" className={field + ' mt-2 min-h-24 w-full resize-y'} style={style} value={prompt}
        onChange={event => setPrompt(event.target.value)} maxLength={8000} disabled={busy} />
    </details>
    {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
    <button className={primaryButton}
      disabled={busy || !name.trim()}>{busy ? '保存中…' : '保存设置'}</button>
  </form>;
}

function ChannelProjectPicker({projects, selected, paused, onChange}: {
  projects: ProjectNotificationSettings['projects'];
  selected: Set<string>;
  paused: Set<string>;
  onChange: (value: Set<string>) => void;
}) {
  const [open, setOpen] = useState(false);
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const id = useId();
  const checked = projects.filter(project => selected.has(project.id));
  const names = checked.map(project => project.name);
  useEffect(() => {
    if (!open) return;
    const closeOutside = (event: MouseEvent) => {
      if (!picker.current?.contains(event.target as Node)) setOpen(false);
    };
    // Close after the outside click so a button below the list receives its action.
    document.addEventListener('click', closeOutside);
    return () => document.removeEventListener('click', closeOutside);
  }, [open]);
  return <div ref={picker} onKeyDown={event => {
    if (event.key === 'Escape' && open) {
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
    }
  }}>
    <button type="button" ref={trigger} className={field + ' flex w-full items-center gap-2 text-left'}
      style={style} aria-labelledby="channel-projects-label" aria-describedby={id + '-selection'}
      aria-expanded={open} aria-controls={id} disabled={!projects.length} onClick={() => setOpen(value => !value)}>
      <span className="min-w-0 flex-1 truncate" id={id + '-selection'} title={names.join('、')}>
        {names.length ? names.join('、') : projects.length ? '选择项目，可多选' : '暂无可绑定的项目'}
      </span>
      {names.length > 1 && <span className="shrink-0 text-xs" style={muted}>{names.length} 个</span>}
      <ChevronDown size={14} aria-hidden="true" className={open ? 'shrink-0 rotate-180' : 'shrink-0'} />
    </button>
    <div id={id} hidden={!open} className="mt-1 max-h-44 overflow-y-auto rounded-md border p-1" style={style}>
      {open && projects.map(project => <label key={project.id}
        className="flex min-w-0 items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-[var(--bg-tertiary)]">
        <input type="checkbox" className="shrink-0" checked={selected.has(project.id)} onChange={event => {
          const next = new Set(selected);
          if (event.target.checked) next.add(project.id);
          else next.delete(project.id);
          onChange(next);
        }} />
        <span className="truncate" title={project.name}>{project.name}</span>
        {paused.has(project.id) && <small className="shrink-0" style={muted}>已暂停</small>}
      </label>)}
    </div>
  </div>;
}

import { useEffect, useId, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown } from 'lucide-react';
import { channelTabsKey, platformAiApi, type ChannelTab, type ChannelTabConversation, type ProjectNotificationSettings } from '../lib/platform-ai';
import { ChannelConnections, ChannelUserBinding } from './ChannelConnections';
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
export type ChannelSettingsMode = 'add' | 'bot' | 'binding' | 'conversation';

export function ChannelSettings({mode, tab, directory, chat, userId, canWriteTab, canManageConnections, canBindOtherUsers, onClose, onSaved}: {
  mode: ChannelSettingsMode;
  tab?: ChannelTab;
  directory?: ChannelDirectory;
  chat?: ChannelTabConversation;
  userId: string;
  canWriteTab: boolean;
  canManageConnections: boolean;
  canBindOtherUsers: boolean;
  onClose: () => void;
  onSaved: (id: string, chatId?: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const channelId = tab?.channel_id ?? undefined;
  const addPlatform = directory?.id === 'platform';
  const title = mode === 'add' && directory ? channelAddLabel(directory)
    : mode === 'bot' ? '机器人设置'
    : mode === 'binding' ? tab?.kind === 'wecom_webhook' ? '添加通知订阅' : '添加会话绑定'
    : channelId ? '会话设置' : '渠道设置';
  const showConnection = canManageConnections && (mode === 'bot' || mode === 'add' && !addPlatform);
  const showBinding = canManageConnections && (mode === 'binding' || mode === 'conversation' && !!chat?.binding_id);
  const showProfile = canWriteTab && (mode === 'conversation' || mode === 'add' && addPlatform);

  return <Dialog title={title} busy={busy} size="image" width={576} onClose={onClose}>
    <div className="space-y-4">
      {mode !== 'add' && tab && <p className="break-all text-xs" style={muted}>
        {mode === 'conversation' && chat && channelId ? tab.name + ' / ' + chat.title : tab.name}
      </p>}
      {showConnection && <ChannelConnections channelId={channelId} kinds={directory?.kinds ?? []}
        userId={userId} onCreated={id => onSaved('channel:' + id)} />}
      {showBinding && channelId && tab && <ChannelUserBinding channelId={channelId} userId={userId} bindingId={chat?.binding_id} canBindOtherUsers={canBindOtherUsers}
        busy={busy} onBusyChange={setBusy} onSaved={id => onSaved(tab.id,id)} />}
      {mode === 'conversation' && chat?.binding_id && !showBinding && <p className="text-sm">此会话绑定到你的平台用户。</p>}
      {showProfile && <div className={showBinding ? 'border-t pt-4' : ''} style={{borderColor:'var(--border)'}}>
        <ChannelProfileForm tab={tab} chat={chat} userId={userId} busy={busy} onBusyChange={setBusy} onSaved={onSaved} />
      </div>}
      {mode === 'bot' && tab && canWriteTab && <div className={showConnection ? 'border-t pt-4' : ''} style={{borderColor:'var(--border)'}}>
        <ChannelPromptForm tab={tab} onBusyChange={setBusy} busy={busy} />
      </div>}
    </div>
  </Dialog>;
}

function ChannelPromptForm({tab, busy, onBusyChange}: {tab: ChannelTab; busy: boolean; onBusyChange: (busy: boolean) => void}) {
  const client = useQueryClient();
  const [prompt, setPrompt] = useState(tab.prompt);
  const [error, setError] = useState('');
  async function save() {
    onBusyChange(true);
    setError('');
    try {
      await platformAiApi.saveChannelTab({prompt}, tab.id);
      await client.invalidateQueries({queryKey:channelTabsKey});
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存提示词失败');
    } finally {
      onBusyChange(false);
    }
  }
  return <form onSubmit={event => {event.preventDefault(); if (!busy) void save();}}>
    <details>
      <summary className="cursor-pointer text-sm">独立提示词</summary>
      <p id="channel-bot-prompt-help" className="mt-2 text-xs" style={muted}>用于你在这个机器人下的所有会话。</p>
      <textarea aria-label="独立提示词" aria-describedby="channel-bot-prompt-help" className={field + ' mt-2 min-h-24 w-full resize-y'} style={style}
        value={prompt} onChange={event => setPrompt(event.target.value)} maxLength={8000} disabled={busy} />
      {error && <p role="alert" className="mb-2 text-sm text-red-500">{error}</p>}
      <button className={primaryButton} disabled={busy || prompt === tab.prompt}>{busy ? '保存中…' : '保存提示词'}</button>
    </details>
  </form>;
}

function ChannelProfileForm({tab, chat, userId, busy, onBusyChange, onSaved}: {
  tab?: ChannelTab;
  chat?: ChannelTabConversation;
  userId: string;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onSaved: (id: string, chatId?: string) => void;
}) {
  const client = useQueryClient();
  const settings = useQuery({queryKey:[...notificationSettingsKey, userId], queryFn:platformAiApi.projectNotifications});
  const [name, setName] = useState('');
  const [prompt, setPrompt] = useState(tab?.prompt ?? '');
  const [projectSelection, setProjectSelection] = useState<Set<string>>();
  const [error, setError] = useState('');
  const channelId = tab?.channel_id ?? null;
  const recipient = settings.data?.recipients.find(item => {
    if (!channelId) return item.id === 'manager:' + tab?.id;
    if (item.channel_id !== channelId) return false;
    return tab?.kind === 'wecom_webhook' ? item.id.startsWith('target:') : item.id === 'chat:' + chat?.id;
  });
  const savedRules = settings.data?.rules.filter(rule => recipient && (rule.recipient_id === recipient.id
    || (recipient.id.startsWith('chat:') && rule.recipient_id.startsWith('binding:') && rule.conversation_id === chat?.id))) ?? [];
  const selected = projectSelection ?? new Set(savedRules.map(rule => rule.project_id));
  const pausedProjects = new Set(savedRules.filter(rule => !rule.enabled).map(rule => rule.project_id));
  const canSelectProjects = !settings.isPending && !settings.isError && (!channelId || !!recipient);

  async function save() {
    onBusyChange(true);
    setError('');
    try {
      const {id} = await platformAiApi.saveChannelTab({
        ...(!tab ? {name:name.trim()} : {}),
        ...(!channelId ? {prompt} : {}),
        ...(projectSelection && canSelectProjects ? {projects:{recipient_id:recipient?.id, project_ids:[...selected]}} : {}),
      }, tab?.id);
      await Promise.all([
        client.invalidateQueries({queryKey:channelTabsKey}),
        client.invalidateQueries({queryKey:notificationSettingsKey}),
      ]);
      onSaved(id, chat?.id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败');
    } finally {
      onBusyChange(false);
    }
  }

  return <form className="space-y-4" onSubmit={event => {event.preventDefault(); if (!busy) void save();}}>
    {!tab && <label className="flex flex-col gap-1.5 text-sm">显示名称
      <input className={field} style={style} value={name} onChange={event => setName(event.target.value)} maxLength={100} required disabled={busy} />
    </label>}
    <fieldset disabled={busy}>
      <legend className="mb-1.5 text-sm font-medium" id="channel-projects-label">绑定项目</legend>
      <p className="mb-2 text-xs" style={muted}>选中的项目会把任务完成和需要输入的通知送到此会话。</p>
      {settings.isPending && <p role="status" className="text-sm" style={muted}>正在读取项目…</p>}
      {settings.error && <p role="alert" className="text-sm text-red-500">{settings.error.message} <button type="button" className="underline" onClick={() => void settings.refetch()}>重试</button></p>}
      {!settings.isPending && !settings.isError && !canSelectProjects && <p className="text-sm" style={muted}>
        {tab?.enabled ? '请先添加通知订阅。' : '启用机器人后可绑定项目。'}
      </p>}
      {canSelectProjects && <ChannelProjectPicker key={recipient?.id} projects={settings.data?.projects ?? []}
        selected={selected} paused={pausedProjects} onChange={setProjectSelection} />}
    </fieldset>
    {!channelId && <details>
      <summary className="cursor-pointer text-sm">独立提示词</summary>
      <textarea aria-label="独立提示词" className={field + ' mt-2 min-h-24 w-full resize-y'} style={style} value={prompt}
        onChange={event => setPrompt(event.target.value)} maxLength={8000} disabled={busy} />
    </details>}
    {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
    <button className={primaryButton} disabled={busy || (!tab ? !name.trim() : !!channelId && !projectSelection)}>
      {busy ? '保存中…' : '保存设置'}
    </button>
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

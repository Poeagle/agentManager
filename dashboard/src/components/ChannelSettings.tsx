import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Settings2 } from 'lucide-react';
import { channelTabsKey, platformAiApi, type ChannelTab, type ChannelTabConversation } from '../lib/platform-ai';
import { ChannelConnections } from './ChannelConnections';

const field = 'min-w-0 rounded-md border px-2 py-1.5 text-sm disabled:opacity-40';
const style = {background: 'var(--bg-primary)', borderColor: 'var(--border)'};
const muted = {color: 'var(--text-secondary)'};
const notificationSettingsKey = ['platform-ai-project-notifications'] as const;
const PLATFORM = 'platform';

export function ChannelSettings({tab, tabs, chat, userId, canWriteTab, canManageConnections, onClose, onSaved}: {
  tab?: ChannelTab;
  tabs: ChannelTab[];
  chat?: ChannelTabConversation;
  userId: string;
  canWriteTab: boolean;
  canManageConnections: boolean;
  onClose: () => void;
  onSaved: (id: string) => void;
}) {
  const [channelId, setChannelId] = useState(tab ? tab.channel_id ?? PLATFORM : '');
  const [showConnections, setShowConnections] = useState(false);
  const connections = canManageConnections && (!canWriteTab || showConnections);
  const externalTabs = tabs.filter(item => item.channel_id);
  const selectedTab = tab || externalTabs.find(item => item.channel_id === channelId);
  const heading = connections ? '渠道连接' : tab ? '渠道设置' : '新建渠道标签页';

  return <section aria-label={heading} className="h-full overflow-auto">
    <div className="mx-auto w-full max-w-2xl px-4 py-5 sm:px-6">
      <header className="mb-5 flex flex-wrap items-center gap-2">
        <button type="button" aria-label={connections && canWriteTab ? '返回标签页设置' : '返回渠道工作区'}
          className="rounded p-1.5 hover:bg-[var(--bg-tertiary)]" onClick={connections && canWriteTab ? () => setShowConnections(false) : onClose}>
          <ArrowLeft size={16} aria-hidden="true" />
        </button>
        <h1 className="mr-auto text-base font-semibold">{heading}</h1>
        {canManageConnections && !connections && <button type="button" className={field + ' flex items-center gap-1.5'}
          style={style} onClick={() => setShowConnections(true)}><Settings2 size={14} aria-hidden="true" />管理渠道连接</button>}
      </header>
      {connections ? <ChannelConnections channelId={selectedTab?.channel_id} userId={userId} /> : <>
        <label className="mb-4 flex flex-col gap-1.5 text-sm">绑定渠道
          <select className={field} style={style} value={channelId} disabled={!!tab} onChange={event => setChannelId(event.target.value)}>
            {!tab && <option value="">选择渠道</option>}
            <option value={PLATFORM}>平台会话</option>
            {externalTabs.map(item => <option key={item.id} value={item.channel_id!}>{item.channel_name || item.name}</option>)}
          </select>
        </label>
        {channelId && <ChannelProfileForm key={channelId} tab={selectedTab} chat={chat} userId={userId} onSaved={onSaved} />}
      </>}
    </div>
  </section>;
}

function ChannelProfileForm({tab, chat, userId, onSaved}: {
  tab?: ChannelTab;
  chat?: ChannelTabConversation;
  userId: string;
  onSaved: (id: string) => void;
}) {
  const client = useQueryClient();
  const settings = useQuery({queryKey: [...notificationSettingsKey, userId], queryFn: platformAiApi.projectNotifications});
  const [name, setName] = useState(tab?.name ?? '');
  const [prompt, setPrompt] = useState(tab?.prompt ?? '');
  const [recipientSelection, setRecipientSelection] = useState<string>();
  const [projectSelection, setProjectSelection] = useState<Set<string>>();
  const [busy, setBusy] = useState(false);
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
  const savedRules = recipient ? rulesFor(recipient.id) : [];
  const selected = projectSelection ?? new Set(savedRules.map(rule => rule.project_id));
  const canSelectProjects = !settings.isPending && !settings.isError && (!channelId || !!recipient);

  async function save() {
    setBusy(true);
    setError('');
    try {
      const {id} = await platformAiApi.saveChannelTab({
        channel_id: channelId,
        name: name.trim(),
        prompt,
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
      setBusy(false);
    }
  }

  return <form className="space-y-4" onSubmit={event => {event.preventDefault(); if (!busy) void save();}}>
    <label className="flex flex-col gap-1.5 text-sm">显示名称
      <input className={field} style={style} value={name} onChange={event => setName(event.target.value)} maxLength={100} required disabled={busy} />
    </label>
    {channelId && recipients.length > 1 && <label className="flex flex-col gap-1.5 text-sm">接收会话
      <select className={field} style={style} value={recipient?.id} disabled={busy} onChange={event => {
        setRecipientSelection(event.target.value);
        setProjectSelection(undefined);
      }}>
        {recipients.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select>
    </label>}
    <fieldset disabled={busy || !canSelectProjects}>
      <legend className="mb-2 text-sm font-medium">绑定项目</legend>
      {settings.isPending && <p role="status" className="text-sm" style={muted}>正在读取项目…</p>}
      {settings.error && <p role="alert" className="text-sm text-red-500">{settings.error.message} <button type="button" className="underline" onClick={() => void settings.refetch()}>重试</button></p>}
      {!settings.isPending && !settings.isError && !canSelectProjects && <p className="text-sm" style={muted}>此渠道暂无可用的接收会话。</p>}
      {canSelectProjects && !settings.data?.projects.length && <p className="text-sm" style={muted}>暂无可绑定的项目。</p>}
      {canSelectProjects && !!settings.data?.projects.length && <div className="grid max-h-64 gap-1 overflow-y-auto rounded-md border p-1 sm:grid-cols-2" style={style}>
        {settings.data.projects.map(project => <label className="flex min-w-0 items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-[var(--bg-tertiary)]" key={project.id}>
          <input type="checkbox" className="shrink-0" checked={selected.has(project.id)} onChange={event => {
            const next = new Set(selected);
            if (event.target.checked) next.add(project.id);
            else next.delete(project.id);
            setProjectSelection(next);
          }} />
          <span className="truncate" title={project.name}>{project.name}</span>
          {savedRules.some(rule => rule.project_id === project.id && !rule.enabled) && <small className="shrink-0" style={muted}>已暂停</small>}
        </label>)}
      </div>}
    </fieldset>
    <details>
      <summary className="cursor-pointer text-sm">独立提示词</summary>
      <textarea aria-label="独立提示词" className={field + ' mt-2 min-h-24 w-full resize-y'} style={style} value={prompt}
        onChange={event => setPrompt(event.target.value)} maxLength={8000} disabled={busy} />
    </details>
    {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
    <button className={field + ' font-medium'} style={{background: 'var(--accent)', borderColor: 'var(--accent)', color: 'white'}}
      disabled={busy || !name.trim()}>{busy ? '保存中…' : '保存设置'}</button>
  </form>;
}

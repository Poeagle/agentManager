import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bell, Loader2, Settings2 } from 'lucide-react';
import { channelTabsKey, platformAiApi, type ChannelTab } from '../lib/platform-ai';
import { AiChat } from './PlatformAiPanel';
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
  const status = useQuery({queryKey: ['platform-ai-status'], queryFn: platformAiApi.status, refetchInterval: 15000});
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
      <span className="text-xs" style={{color:'var(--text-secondary)'}}>{!tab.enabled ? '渠道已停用' : tab.preferred_account ? `Luna Max Fast · 优先 ${tab.preferred_account}` : '使用平台模型配置'}</span>
      <div className="ml-auto flex gap-1">
        <button type="button" className={field + ' flex items-center gap-1.5'} style={style} aria-pressed={notifications} onClick={() => setNotifications(value => !value)}>
          <Bell size={14} aria-hidden="true" />项目通知
        </button>
        {canWrite && <button type="button" className={field + ' flex items-center gap-1.5'} style={style} onClick={onEdit}>
          <Settings2 size={14} aria-hidden="true" />提示词
        </button>}
      </div>
    </header>
    {status.error && <p role="alert" className="px-3 py-2 text-sm text-red-400">{status.error.message}</p>}
    <div className="min-h-0 flex-1 overflow-hidden">
      {notifications ? <div className="h-full overflow-auto">
        <ProjectNotificationsPanel key={recipientId || tab.id} canWrite={canWrite} enabled={!!status.data?.enabled} initialRecipient={recipientId} />
      </div> : selected ? <AiChat key={selected.id} conversationId={selected.id} channelName={tab.name} userId={userId}
        enabled={!!status.data?.enabled && tab.enabled} canSend={canWrite && selected.can_send} />
        : status.isPending ? <p role="status" className="flex items-center gap-1 p-4 text-sm"><Loader2 size={14} className="animate-spin" />正在加载</p>
        : <p className="p-4 text-sm" style={{color:'var(--text-secondary)'}}>此渠道还没有会话。收到第一条渠道消息后，可以在这里查看。</p>}
    </div>
  </section>;
}

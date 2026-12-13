import {StatusToggle} from './StatusToggle';
import { useId, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type AuthUser } from '../lib/api';
import { channelTabsKey, platformAiApi, type AiBinding, type AiChannel, type ChannelInput, type ChannelKind } from '../lib/platform-ai';

const fieldStyle = {background: 'var(--bg-primary)', borderColor: 'var(--border)', color: 'var(--text-primary)'};
const muted = {color: 'var(--text-secondary)'};
const fieldClass = 'w-full rounded-md border px-3 py-2 text-sm outline-none focus:ring-1';
const buttonClass = 'rounded-md border px-3 py-2 text-sm disabled:opacity-40';
const channelFields: Record<ChannelKind, {name: string; config: Array<[string, string]>; secrets: Array<[string, string]>; hint: string}> = {
  wecom_bot: {name: '企业微信智能机器人（长连接）', config: [['bot_id', 'Bot ID']], secrets: [['bot_secret', '机器人 Secret']], hint: '选择智能机器人的 API 长连接模式。平台主动连接企业微信，无需公网回调；支持文本指令、流式回复和任务主动通知。'},
  wecom_webhook: {name: '企业微信群机器人（通知）', config: [], secrets: [['webhook_url', '群机器人 Webhook 地址']], hint: '在企业微信群中添加 Webhook 机器人并复制地址。保存后添加任务通知订阅；仅推送通知，群里发送的指令不会传入平台。'},
  wecom: {name: '企业微信自建应用', config: [['corp_id', '企业 ID'], ['agent_id', 'Agent ID']], secrets: [['app_secret', '应用 Secret'], ['token', '回调 Token'], ['aes_key', 'EncodingAESKey']], hint: '使用应用的“接收消息”API 回调，支持成员单聊和应用主动通知。需公网回调地址，并按企业微信要求配置企业可信 IP。'},
  qq: {name: 'QQ 官方机器人', config: [['app_id', 'App ID']], secrets: [['app_secret', 'App Secret']], hint: '支持 QQ 单聊和群内 @。主动通知受 QQ 平台权限与额度限制。'},
  wechat: {name: '微信公众号', config: [['app_id', 'App ID']], secrets: [['app_secret', 'App Secret'], ['token', '回调 Token'], ['aes_key', 'EncodingAESKey（加密模式填写）']], hint: '使用公众号消息回调与客服消息接口。客服回复受微信互动时限和账号权限限制。'},
  webhook: {name: '通用 Webhook / 外部网关', config: [['outbound_url', '回复接收地址']], secrets: [['signing_secret', 'HMAC 签名密钥（至少 32 字符）']], hint: '用于自有渠道适配器或外部消息网关；收发消息均使用时间戳和 HMAC 签名。'},
};

function BotSecretField({channel, value, onChange, canReveal}: {
  channel?: AiChannel;
  value: string;
  onChange: (value: string) => void;
  canReveal: boolean;
}) {
  const [shown, setShown] = useState(false);
  const [stored, setStored] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const inputId = useId();
  const configured = !!channel?.secret_fields_configured.includes('bot_secret');
  const canToggle = shown || Boolean(value) || (configured && canReveal);
  const toggleLabel = loading ? '正在读取 Bot Secret' : shown ? '隐藏 Bot Secret' : '显示 Bot Secret';
  async function toggle() {
    setError('');
    if (shown) {
      setShown(false);
      setStored('');
      return;
    }
    if (value || !configured || !canReveal || !channel) {
      setShown(true);
      return;
    }
    setLoading(true);
    try {
      const result = await platformAiApi.revealBotSecret(channel.id);
      setStored(result.bot_secret);
      setShown(true);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Bot Secret 读取失败');
    } finally {
      setLoading(false);
    }
  }
  return <div className="min-w-0">
    <label htmlFor={inputId} className="text-sm">Bot Secret</label>
    <div className="relative mt-2">
      <input id={inputId} type={shown ? 'text' : 'password'} autoComplete="new-password" spellCheck={false}
        aria-describedby={inputId + '-help'}
        className={fieldClass + (canToggle ? ' pr-9' : '')} style={fieldStyle}
        value={value || stored} placeholder={configured ? '已配置，留空保留' : '输入 Bot Secret'}
        onChange={event => {setStored(''); onChange(event.target.value);}} />
      {canToggle && <button type="button" className="absolute inset-y-0 right-1 grid w-8 place-items-center rounded"
        style={muted} title={toggleLabel} aria-label={toggleLabel} aria-pressed={shown} disabled={loading}
        onClick={() => void toggle()}>
        {shown ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
      </button>}
    </div>
    <p id={inputId + '-help'} className="mt-1 text-xs leading-5" style={muted}>
      从企业微信智能机器人的 API 配置复制。已有 Secret 时，留空会保留当前值。
    </p>
    {error && <p role="alert" className="mt-1 text-xs text-red-500">{error}</p>}
  </div>;
}

function ChannelForm({channel, kinds, canRevealStored, onSaved}: {
  channel?: AiChannel;
  kinds: readonly ChannelKind[];
  canRevealStored: boolean;
  onSaved: (id: string) => Promise<void>;
}) {
  const [value, setValue] = useState<ChannelInput>({name: channel?.name ?? '', kind: channel?.kind ?? kinds[0],
    enabled: !!channel?.enabled, config: channel?.config ?? {}, secrets: {}});
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const helpId = useId();
  const fields = channelFields[value.kind];
  const transport = value.config.transport ?? (channel ? 'webhook' : 'websocket');
  async function save() {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const input = value.kind === 'qq' ? {...value, config: {...value.config, transport}} : value;
      const saved = await platformAiApi.saveChannel(input, channel?.id);
      await onSaved(saved.channel.id);
      setValue(current => ({...current, secrets: {}}));
      setNotice('连接参数已保存');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存失败');
    } finally {
      setBusy(false);
    }
  }
  return <form aria-label="渠道配置" onSubmit={event => {event.preventDefault(); void save();}}>
    <fieldset disabled={busy} className="min-w-0 space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        {!channel && <label className="min-w-0 text-sm">渠道名称
          <input required maxLength={100} aria-label="渠道名称" aria-describedby={helpId + '-name'} className={fieldClass + ' mt-2'} style={fieldStyle} value={value.name}
            onChange={event => setValue({...value, name: event.target.value})} />
          <span id={helpId + '-name'} className="mt-1 block text-xs" style={muted}>显示在侧栏。创建后双击名称即可修改显示名。</span>
        </label>}
        {!channel && kinds.length > 1
          ? <label className="min-w-0 text-sm">渠道类型
            <select aria-describedby={helpId + '-kind'} className={fieldClass + ' mt-2'} style={fieldStyle} value={value.kind}
              onChange={event => setValue({...value, kind: event.target.value as ChannelKind, config: {}, secrets: {}})}>
              {kinds.map(kind => <option key={kind} value={kind}>{channelFields[kind].name}</option>)}
            </select>
          </label>
          : <div className="min-w-0 text-sm">
            <p>渠道类型</p>
            <p className="mt-2 py-2">{fields.name}</p>
          </div>}
      </div>
      <p id={helpId + '-kind'} className="text-xs leading-5" style={muted}>{fields.hint}</p>
      {!channel && value.kind === 'qq' && <p className="text-xs leading-5" style={muted}>
        在 <a className="underline" href="https://q.qq.com/qqbot/" target="_blank" rel="noreferrer">QQ 机器人管理后台</a>创建机器人并获取 App ID 和 App Secret。
      </p>}
      {value.kind === 'qq' && <div className="min-w-0 text-sm">
        <label htmlFor={helpId + '-transport-field'}>接入方式</label>
        <select id={helpId + '-transport-field'} className={fieldClass + ' mt-2'} style={fieldStyle} value={transport} aria-describedby={helpId + '-transport'}
          onChange={event => setValue({...value, config: {...value.config, transport: event.target.value}})}>
          <option value="websocket">WebSocket 长连接（无需公网回调）</option>
          <option value="webhook">Webhook（公网 HTTPS 回调）</option>
        </select>
        <span id={helpId + '-transport'} className="mt-1 block text-xs leading-5" style={muted}>
          {transport === 'websocket'
            ? '在 QQ 后台的「开发设置 → 事件订阅与回调」选择 WebSocket。保存并启用后，AgentManager 会主动连接 QQ。'
            : '在 QQ 后台选择 Webhook。保存后，在机器人设置中查看回调路径，用公网 HTTPS 地址配置事件订阅。'}
        </span>
      </div>}
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.config.map(([key, label]) => <label key={key} className="min-w-0 text-sm">{label}
          <input required={value.enabled} aria-label={label} aria-describedby={key === 'bot_id' ? helpId + '-bot-id' : undefined}
            className={fieldClass + ' mt-2'} style={fieldStyle} value={value.config[key] || ''}
            onChange={event => setValue({...value, config: {...value.config, [key]: event.target.value}})} />
          {key === 'bot_id' && <span id={helpId + '-bot-id'} className="mt-1 block text-xs leading-5" style={muted}>
            企业微信智能机器人 API 配置中的机器人 ID。
          </span>}
        </label>)}
        {fields.secrets.map(([key, label]) => key === 'bot_secret'
          ? <BotSecretField key={key} channel={channel} value={value.secrets[key] ?? ''} canReveal={canRevealStored}
            onChange={secret => setValue({...value, secrets: {...value.secrets, [key]: secret}})} />
          : <label key={key} className="min-w-0 text-sm">{label}
            <input type="password" autoComplete="new-password" className={fieldClass + ' mt-2'} style={fieldStyle}
              value={value.secrets[key] || ''} placeholder={channel?.secret_fields_configured.includes(key) ? '已配置，留空保留' : '输入凭据'}
              onChange={event => setValue({...value, secrets: {...value.secrets, [key]: event.target.value}})} />
          </label>)}
      </div>
      <label className="flex items-center gap-2 text-sm">
        渠道<StatusToggle aria-label="启用此渠道" aria-describedby={helpId + '-enabled'} checked={value.enabled}
          onChange={event => setValue({...value, enabled: event.target.checked})} /></label>
      <p id={helpId + '-enabled'} className="text-xs" style={muted}>停用后暂停收发消息，已绑定用户和聊天历史保留。</p>
      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button className={buttonClass} style={fieldStyle}>{busy ? '保存中…' : '保存渠道'}</button>
        {notice && <p role="status" className="text-sm" style={{color:'var(--success)'}}>{notice}</p>}
      </div>
    </fieldset>
  </form>;
}

function useChannelConfiguration(userId: string, channelId?: string) {
  return useQuery({queryKey:['platform-ai-channels', userId, channelId], queryFn:() => platformAiApi.channels(channelId!),
    enabled:!!channelId, refetchInterval:5000});
}

function useRefreshChannelConfiguration(userId: string, channelId?: string) {
  const client = useQueryClient();
  return async () => {
    await Promise.all([
      client.invalidateQueries({queryKey:['platform-ai-channels', userId, channelId]}),
      client.invalidateQueries({queryKey:['platform-ai-project-notifications', userId]}),
      client.invalidateQueries({queryKey:channelTabsKey}),
    ]);
  };
}

export function ChannelConnections({channelId, kinds, userId, onCreated}: {
  channelId?: string;
  kinds: readonly ChannelKind[];
  userId: string;
  onCreated: (id: string) => void;
}) {
  const query = useChannelConfiguration(userId, channelId);
  const channel = query.data?.channels.find(item => item.id === channelId);
  const refresh = useRefreshChannelConfiguration(userId, channelId);
  if (channelId && query.isPending) return <p role="status" className="text-sm">正在加载渠道…</p>;
  if (channelId && (query.error || !channel)) return <p role="alert" className="text-sm text-red-500">
    {query.error?.message || '渠道不存在'} <button type="button" className="underline" onClick={() => void query.refetch()}>重试</button>
  </p>;
  return <div key={channelId ?? 'new'} className="space-y-4">
    <ChannelForm channel={channel} kinds={kinds} canRevealStored={!!channel}
      onSaved={async savedId => {
        await refresh();
        if (!channelId) onCreated(savedId);
      }} />
    {channel && <ChannelConnectionStatus key={channel.config.transport} channel={channel} refresh={refresh} />}
  </div>;
}

function ChannelConnectionStatus({channel, refresh}: {channel: AiChannel; refresh: () => Promise<void>}) {
  const qqSocket = channel.kind === 'qq' && channel.config.transport === 'websocket';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  async function action(work: () => Promise<string>) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const message = await work();
      await refresh();
      setNotice(message);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '操作失败');
    } finally {
      setBusy(false);
    }
  }

  return <section aria-label="渠道连接状态" className="space-y-3 border-t pt-4" style={{borderColor: 'var(--border)'}}>
    <div className="flex flex-wrap items-center gap-2 text-sm">
      {channel.connection && <span style={muted}>连接状态：{channel.connection.message}</span>}
      <button type="button" disabled={busy || !channel.enabled} className={buttonClass} style={fieldStyle} onClick={() => {
        void action(async () => {
          const result = await platformAiApi.testChannel(channel.id);
          if (!result.ok) throw new Error(result.message);
          return result.message;
        });
      }}>{channel.kind === 'wecom_webhook' || channel.kind === 'webhook' ? '发送测试通知' : '测试连接'}</button>
      {(channel.kind === 'wecom_bot' || qqSocket) && <button type="button" disabled={busy || !channel.enabled} className={buttonClass} style={fieldStyle}
        onClick={() => void action(async () => {
          await platformAiApi.reconnectChannel(channel.id);
          return '已开始重新连接';
        })}>重新连接</button>}
    </div>
    {channel.callback_path && <div className="space-y-1 text-xs leading-5" style={muted}>
      <p>Webhook 回调路径</p>
      <code className="block break-all">{channel.callback_path}</code>
      {channel.kind === 'qq' && <p>
        将公网 HTTPS 地址与此路径拼接，填入 QQ 的事件订阅与回调。订阅单聊消息（C2C_MESSAGE_CREATE）或群内 @ 消息（GROUP_AT_MESSAGE_CREATE）。
      </p>}
    </div>}
    {channel.kind === 'qq' && <p className="text-xs leading-5" style={muted}>
      {qqSocket ? '连接成功后，' : '回调配置完成后，'}在 QQ 发一条文字，从机器人旁的「＋」选择最近发消息的用户并绑定平台账号。
    </p>}
    {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
    {notice && <p role="status" className="text-sm">{notice}</p>}
  </section>;
}

export function ChannelUserBinding({channelId, userId, bindingId, canBindOtherUsers, busy, onBusyChange, onSaved}: {
  channelId: string;
  userId: string;
  bindingId?: string;
  canBindOtherUsers: boolean;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  onSaved: (conversationId?: string) => void;
}) {
  const query = useChannelConfiguration(userId, channelId);
  const users = useQuery({queryKey:['users'], queryFn:api.users.list, enabled:canBindOtherUsers});
  const refresh = useRefreshChannelConfiguration(userId, channelId);
  const [editing, setEditing] = useState<string | undefined>(bindingId);
  if (query.isPending || canBindOtherUsers && users.isPending) return <p role="status" className="text-sm">正在加载用户绑定…</p>;
  const data = query.data;
  const channel = data?.channels.find(item => item.id === channelId);
  if (query.error || canBindOtherUsers && users.error || !data || !channel) return <p role="alert" className="text-sm text-red-500">
    {query.error?.message || (canBindOtherUsers && users.error?.message) || '渠道不存在'}{' '}
    <button type="button" className="underline" onClick={() => void Promise.all([query.refetch(), ...(canBindOtherUsers ? [users.refetch()] : [])])}>重试</button>
  </p>;
  const binding = data.bindings.find(item => item.channel_id === channelId && item.id === editing);
  if (editing && !binding) return <p role="status" className="text-sm" style={muted}>此用户绑定已解除。</p>;
  const group = channel.kind === 'wecom_webhook';
  const targets = data.notification_targets?.filter(item => item.channel_id === channelId) ?? [];
  return <section aria-label={group ? '群通知订阅' : '用户绑定'} className="space-y-3">
    <ChannelUserBindingForm key={binding?.id ?? 'new'} channel={channel} userId={userId} binding={binding}
      users={canBindOtherUsers ? users.data?.users : undefined} senders={data.senders ?? []} busy={busy} onBusyChange={onBusyChange}
      refresh={refresh} onSaved={onSaved} />
    {!bindingId && data.bindings.length > 0 && <details open={editing ? true : undefined} className="text-sm">
      <summary className="cursor-pointer">已绑定用户</summary>
      {data.bindings.map(item => <div key={item.id} className="mt-2 flex items-center justify-between gap-2 text-xs">
        <span className="break-all">{item.external_user_id} → {item.display_name || item.username}</span>
        <button type="button" disabled={busy} className="shrink-0 underline"
          onClick={() => setEditing(item.id === editing ? undefined : item.id)}>{item.id === editing ? '返回添加' : '编辑绑定'}</button>
      </div>)}
    </details>}
    {targets.length > 0 && <div className="space-y-2 border-t pt-2" style={fieldStyle}>
      {targets.map(target => <ChannelNotificationTarget key={target.id} target={target} refresh={refresh} />)}
    </div>}
  </section>;
}

function ChannelUserBindingForm({channel, userId, binding, users, senders, busy, onBusyChange, refresh, onSaved}: {
  channel: AiChannel;
  userId: string;
  binding?: AiBinding;
  users?: AuthUser[];
  senders: NonNullable<Awaited<ReturnType<typeof platformAiApi.channels>>['senders']>;
  busy: boolean;
  onBusyChange: (busy: boolean) => void;
  refresh: () => Promise<void>;
  onSaved: (conversationId?: string) => void;
}) {
  const [externalId, setExternalId] = useState(binding?.external_user_id ?? '');
  const [source, setSource] = useState<(typeof senders)[number]>();
  const [targetUser, setTargetUser] = useState(binding?.user_id ?? userId);
  const [error, setError] = useState('');
  const helpId = useId();
  const group = channel.kind === 'wecom_webhook';
  const wecom = channel.kind === 'wecom_bot' || channel.kind === 'wecom';
  async function save(remove = false) {
    onBusyChange(true);
    setError('');
    try {
      let conversationId: string | undefined;
      if (remove && binding) {
        await platformAiApi.deleteBinding(binding.id);
      } else if (group) {
        await platformAiApi.saveNotificationTarget({channel_id:channel.id, user_id:targetUser});
      } else {
        const result = await platformAiApi.saveBinding({channel_id:channel.id, external_user_id:externalId.trim(),
          user_id:targetUser, ...(source && {chat_id:source.last_chat_id})});
        conversationId = result.conversation_id;
      }
      await refresh();
      onSaved(conversationId);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '保存绑定失败');
    } finally {
      onBusyChange(false);
    }
  }
  return <form className="space-y-3" onSubmit={event => {event.preventDefault(); if (!busy) void save();}}>
    <div className="grid gap-3 sm:grid-cols-2">
      {!group && <label className="min-w-0 text-sm">外部用户 ID
        <input required maxLength={256} readOnly={!!binding} disabled={busy} aria-label="外部用户 ID" aria-describedby={helpId + '-external'} className={fieldClass + ' mt-2'}
          style={fieldStyle} value={externalId} onChange={event => {setExternalId(event.target.value);setSource(undefined);}} />
        <span id={helpId + '-external'} className="mt-1 block text-xs leading-5" style={muted}>
          {binding ? '此会话的外部发送者身份。' : `填写${wecom ? '企业微信' : '该渠道'}的用户 ID，或从下方选择消息来源。`}
        </span>
      </label>}
      {users ? <label className="min-w-0 text-sm">{group ? '订阅用户' : '绑定平台用户'}
        <select required disabled={busy} aria-label={group ? '订阅用户' : '绑定平台用户'} aria-describedby={helpId + '-user'} className={fieldClass + ' mt-2'} style={fieldStyle} value={targetUser}
          onChange={event => setTargetUser(event.target.value)}>
          <option value="">选择用户</option>
          {users.filter(user => !user.disabled).map(user => <option key={user.id} value={user.id}>{user.display_name} (@{user.username})</option>)}
        </select>
        <span id={helpId + '-user'} className="mt-1 block text-xs leading-5" style={muted}>
          {group ? '选择可以使用此群机器人配置项目通知的用户。' : '该平台用户可打开对应会话，并为它绑定自己的项目。'}
        </span>
      </label> : <p className="self-center text-sm">绑定到当前平台账号</p>}
    </div>
    {!group && !binding && senders.length > 0 && <label className="block text-sm">最近消息来源
      <select className={fieldClass + ' mt-2'} style={fieldStyle} disabled={busy} aria-label="最近消息来源" aria-describedby={helpId + '-source'}
        value={source?.external_user_id ?? ''}
        onChange={event => {
          const selected = senders.find(sender => sender.external_user_id === event.target.value);
          setSource(selected);
          if (selected) setExternalId(selected.external_user_id);
        }}>
        <option value="">仅绑定用户</option>
        {senders.map(sender => <option key={sender.external_user_id} value={sender.external_user_id}>
          {sender.external_user_id} · {sender.last_chat_id === sender.external_user_id ? '私聊' : '群聊'}
        </option>)}
      </select>
      <span id={helpId + '-source'} className="mt-1 block text-xs leading-5" style={muted}>
        选择来源会打开对应会话，后续来自同一聊天的消息会进入该会话。
      </span>
    </label>}
    {binding && targetUser !== binding.user_id && <p className="text-xs" style={muted}>新消息将进入新绑定用户的独立会话，原聊天记录仍属于原用户。</p>}
    {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
    <div className="flex flex-wrap items-center gap-2">
      <button disabled={busy || !targetUser || (!group && !externalId.trim())} className={buttonClass} style={fieldStyle}>
        {group ? '添加通知订阅' : '保存用户绑定'}
      </button>
      {binding && <button type="button" disabled={busy} className="text-xs underline" style={muted}
        onClick={() => void save(true)}>解除绑定</button>}
    </div>
  </form>;
}

function ChannelNotificationTarget({target, refresh}: {
  target: NonNullable<Awaited<ReturnType<typeof platformAiApi.channels>>['notification_targets']>[number];
  refresh: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function remove() {
    setBusy(true);
    setError('');
    try {
      await platformAiApi.deleteNotificationTarget(target.id);
      await refresh();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '取消订阅失败');
    } finally {
      setBusy(false);
    }
  }
  return <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
    <span>{target.display_name || target.username}</span>
    <button type="button" disabled={busy} className="underline" onClick={() => void remove()}>取消订阅</button>
    {error && <span role="alert" className="w-full text-red-500">{error}</span>}
  </div>;
}

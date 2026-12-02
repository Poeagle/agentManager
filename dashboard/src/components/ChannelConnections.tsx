import { useId, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type AuthUser } from '../lib/api';
import { channelTabsKey, platformAiApi, type AiChannel, type ChannelInput, type ChannelKind } from '../lib/platform-ai';

const fieldStyle = {background: 'var(--bg-primary)', borderColor: 'var(--border)', color: 'var(--text-primary)'};
const muted = {color: 'var(--text-secondary)'};
const fieldClass = 'w-full rounded-md border px-3 py-2 text-sm outline-none focus:ring-1';
const buttonClass = 'rounded-md border px-3 py-2 text-sm disabled:opacity-40';
const channelFields: Record<ChannelKind, {name: string; config: Array<[string, string]>; secrets: Array<[string, string]>; hint: string}> = {
  wecom_bot: {name: '企业微信智能机器人（长连接）', config: [['bot_id', 'Bot ID']], secrets: [['bot_secret', '机器人 Secret']], hint: '选择智能机器人的 API 长连接模式。平台主动连接企业微信，无需公网回调；支持文本指令、流式回复和任务主动通知。'},
  wecom_webhook: {name: '企业微信群机器人（通知）', config: [], secrets: [['webhook_url', '群机器人 Webhook 地址']], hint: '在企业微信群中添加 Webhook 机器人并复制地址。保存后添加任务通知订阅；仅推送通知，群里发送的指令不会传入平台。'},
  wecom: {name: '企业微信自建应用', config: [['corp_id', '企业 ID'], ['agent_id', 'Agent ID']], secrets: [['app_secret', '应用 Secret'], ['token', '回调 Token'], ['aes_key', 'EncodingAESKey']], hint: '使用应用的“接收消息”API 回调，支持成员单聊和应用主动通知。需公网回调地址，并按企业微信要求配置企业可信 IP。'},
  qq: {name: 'QQ 官方机器人', config: [['app_id', 'App ID']], secrets: [['app_secret', 'App Secret']], hint: '使用官方 Webhook 回调，支持单聊和群内 @。主动通知受 QQ 平台权限与额度限制。'},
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
        className={fieldClass + (canToggle ? ' pr-9' : '')} style={fieldStyle}
        value={value || stored} placeholder={configured ? '已配置，留空保留' : '输入 Bot Secret'}
        onChange={event => {setStored(''); onChange(event.target.value);}} />
      {canToggle && <button type="button" className="absolute inset-y-0 right-1 grid w-8 place-items-center rounded"
        style={muted} title={toggleLabel} aria-label={toggleLabel} aria-pressed={shown} disabled={loading}
        onClick={() => void toggle()}>
        {shown ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
      </button>}
    </div>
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
  const fields = channelFields[value.kind];
  async function save() {
    if (busy) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const saved = await platformAiApi.saveChannel(value, channel?.id);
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
        <label className="min-w-0 text-sm">渠道名称
          <input required maxLength={100} className={fieldClass + ' mt-2'} style={fieldStyle} value={value.name}
            onChange={event => setValue({...value, name: event.target.value})} />
        </label>
        <label className="min-w-0 text-sm">渠道类型
          <select aria-label="渠道类型" disabled={!!channel || kinds.length === 1} className={fieldClass + ' mt-2'} style={fieldStyle} value={value.kind}
            onChange={event => setValue({...value, kind: event.target.value as ChannelKind, config: {}, secrets: {}})}>
            {(channel ? [channel.kind] : kinds).map(kind => <option key={kind} value={kind}>{channelFields[kind].name}</option>)}
          </select>
        </label>
      </div>
      <p className="text-xs leading-5" style={muted}>{fields.hint}</p>
      <div className="grid gap-3 sm:grid-cols-2">
        {fields.config.map(([key, label]) => <label key={key} className="min-w-0 text-sm">{label}
          <input required={value.enabled} className={fieldClass + ' mt-2'} style={fieldStyle} value={value.config[key] || ''}
            onChange={event => setValue({...value, config: {...value.config, [key]: event.target.value}})} />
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
        <input type="checkbox" checked={value.enabled} onChange={event => setValue({...value, enabled: event.target.checked})} />启用此渠道
      </label>
      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button className={buttonClass} style={fieldStyle}>{busy ? '保存中…' : '保存渠道'}</button>
        {notice && <p role="status" className="text-sm" style={{color:'var(--success)'}}>{notice}</p>}
      </div>
    </fieldset>
  </form>;
}

export function ChannelConnections({channelId, kinds, section, userId, canRevealStored, onCreated}: {
  channelId?: string | null;
  kinds: readonly ChannelKind[];
  section: 'connection' | 'access';
  userId: string;
  canRevealStored: boolean;
  onCreated: (id: string) => void;
}) {
  const client = useQueryClient();
  const query = useQuery({queryKey: ['platform-ai-channels', userId, channelId], queryFn: () => platformAiApi.channels(channelId!),
    enabled: !!channelId, refetchInterval: 5000});
  const users = useQuery({queryKey: ['users'], queryFn: api.users.list, enabled: section === 'access'});
  const channel = query.data?.channels.find(item => item.id === channelId);
  async function refresh() {
    await Promise.all([
      client.invalidateQueries({queryKey: ['platform-ai-channels', userId]}),
      client.invalidateQueries({queryKey: ['platform-ai-project-notifications', userId]}),
      client.invalidateQueries({queryKey: channelTabsKey}),
    ]);
  }
  if (channelId && query.isPending) return <p role="status" className="text-sm">正在加载渠道…</p>;
  if (channelId && (query.error || !channel)) return <p role="alert" className="text-sm text-red-500">
    {query.error?.message || '渠道不存在'} <button type="button" className="underline" onClick={() => void query.refetch()}>重试</button>
  </p>;
  return <div className="space-y-4">
    {section === 'connection' && <ChannelForm key={channelId ?? 'new'} channel={channel} kinds={kinds}
      canRevealStored={canRevealStored} onSaved={async savedId => {
        await refresh();
        if (!channelId) onCreated(savedId);
      }} />}
    {channel && query.data && <ChannelAccess key={channel.id + section} channel={channel} userId={userId} data={query.data}
      section={section} users={users.data?.users ?? []} usersError={users.error?.message} refresh={refresh} />}
  </div>;
}

function ChannelAccess({channel, userId, section, data, users, usersError, refresh}: {
  channel: AiChannel;
  userId: string;
  section: 'connection' | 'access';
  data: Awaited<ReturnType<typeof platformAiApi.channels>>;
  users: AuthUser[];
  usersError?: string;
  refresh: () => Promise<void>;
}) {
  const [externalId, setExternalId] = useState('');
  const [targetUser, setTargetUser] = useState(userId);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const group = channel.kind === 'wecom_webhook';
  const senders = data.senders?.filter(sender => sender.channel_id === channel.id) ?? [];
  async function action(work: () => Promise<unknown>, message?: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await work();
      await refresh();
      setNotice(message ?? (typeof result === 'string' ? result : ''));
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '操作失败');
    } finally {
      setBusy(false);
    }
  }

  if (section === 'connection') return <section aria-label="渠道连接状态" className="space-y-3 border-t pt-4" style={{borderColor: 'var(--border)'}}>
    <div className="flex flex-wrap items-center gap-2 text-sm">
      {channel.connection && <span style={muted}>连接状态：{channel.connection.message}</span>}
      <button type="button" disabled={busy || !channel.enabled} className={buttonClass} style={fieldStyle} onClick={() => {
        void action(async () => {
          const result = await platformAiApi.testChannel(channel.id);
          if (!result.ok) throw new Error(result.message);
          return result.message;
        });
      }}>{group || channel.kind === 'webhook' ? '发送测试通知' : '测试连接'}</button>
      {channel.kind === 'wecom_bot' && <button type="button" disabled={busy || !channel.enabled} className={buttonClass} style={fieldStyle}
        onClick={() => void action(() => platformAiApi.reconnectChannel(channel.id), '已开始重新连接')}>重新连接</button>}
    </div>
    {channel.callback_path && <p className="break-all text-xs" style={muted}>{channel.callback_path}</p>}
    {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
    {notice && <p role="status" className="text-sm">{notice}</p>}
  </section>;

  return <section aria-label="渠道访问" className="space-y-3">
    <h2 className="text-sm font-medium">{group ? '群通知订阅' : '外部用户映射'}</h2>
    {usersError && <p role="alert" className="text-sm text-red-500">{usersError}</p>}
    <form className="flex flex-wrap items-end gap-2" onSubmit={event => {
      event.preventDefault();
      if (busy) return;
      void action(async () => {
        if (group) await platformAiApi.saveNotificationTarget({channel_id: channel.id, user_id: targetUser});
        else {
          await platformAiApi.saveBinding({channel_id: channel.id, external_user_id: externalId.trim(), user_id: targetUser});
          setExternalId('');
        }
      }, group ? '已添加通知订阅' : '已保存用户映射');
    }}>
      {!group && <label className="min-w-32 flex-1 text-sm">外部用户 ID
        <input required maxLength={256} className={fieldClass + ' mt-2'} style={fieldStyle} value={externalId} onChange={event => setExternalId(event.target.value)} />
      </label>}
      <label className="min-w-32 flex-1 text-sm">{group ? '订阅用户' : '映射平台用户'}
        <select required className={fieldClass + ' mt-2'} style={fieldStyle} value={targetUser} onChange={event => setTargetUser(event.target.value)}>
          <option value="">选择用户</option>
          {users.filter(user => !user.disabled).map(user => <option key={user.id} value={user.id}>{user.display_name} (@{user.username})</option>)}
        </select>
      </label>
      <button disabled={busy || !targetUser || (!group && !externalId.trim())} className={buttonClass} style={fieldStyle}>
        {group ? '添加通知订阅' : '保存用户映射'}
      </button>
    </form>
    {senders.map(sender => <div key={sender.external_user_id} className="flex items-center justify-between gap-2 text-xs">
      <span className="break-all">{sender.external_user_id}</span>
      <button type="button" className="shrink-0 underline" onClick={() => setExternalId(sender.external_user_id)}>填入映射</button>
    </div>)}
    {data.bindings.filter(binding => binding.channel_id === channel.id).map(binding => <div key={binding.id} className="flex items-center justify-between gap-2 text-xs">
      <span className="break-all">{binding.external_user_id} → {binding.display_name || binding.username}</span>
      <button type="button" disabled={busy} className="shrink-0 underline"
        onClick={() => void action(() => platformAiApi.deleteBinding(binding.id), '已解除映射')}>解除映射</button>
    </div>)}
    {data.notification_targets?.filter(target => target.channel_id === channel.id).map(target => <div key={target.id} className="flex items-center justify-between gap-2 text-xs">
      <span>{target.display_name || target.username}</span>
      <button type="button" disabled={busy} className="shrink-0 underline"
        onClick={() => void action(() => platformAiApi.deleteNotificationTarget(target.id), '已取消订阅')}>取消订阅</button>
    </div>)}
    {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
    {notice && <p role="status" className="text-sm">{notice}</p>}
  </section>;
}

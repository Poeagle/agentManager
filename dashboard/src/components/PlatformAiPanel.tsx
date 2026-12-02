import {AiSourceFields} from './AiSourceFields';
import './PlatformAiConfiguration.css';
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, Loader2, MessageSquare, Paperclip, Plus, Send, X } from 'lucide-react';
import { AiReply } from './AiReply';
import { copyConversationText } from '../lib/conversation-clipboard';
import { ConversationMarkdown } from './ConversationMarkdown';
import { ConversationImagePreviewRoot } from './ConversationImagePreview';
import { AiMessageImages } from './AiMessageImages';
import { PlatformAiChannels } from './PlatformAiChannels';
import { ProjectNotificationsPanel } from './ProjectNotificationsPanel';
import { type MyPermissions } from '../lib/api';
import { hasPermission } from '../lib/permissions';
import { platformAiApi, type AiMessage, type ModelProbeResult, type PlatformAiConfig } from '../lib/platform-ai';

const fieldStyle = { background: 'var(--bg-primary)', borderColor: 'var(--border)', color: 'var(--text-primary)' };
const noop = () => {};
const muted = { color: 'var(--text-secondary)' };
const fieldClass = 'w-full rounded-md border px-3 py-2 text-sm outline-none focus:ring-1';
const buttonClass = 'rounded-md border px-3 py-2 text-sm disabled:opacity-40';
const statusLabels: Record<string, string> = {
  running: '执行中', blocked: '等待处理', uncertain: '结果待核对', reported_complete: 'Agent 已回复',
  superseded: '已由后续指令替代', failed: '失败', cancelled: '已停止跟踪', suspended: '跟踪已暂停', pending: '待投递', sending: '投递中', sent: '已投递',
  queued: '排队中', processing: '处理中', done: '已处理',
};

export function PlatformAiPanel({ permissions, onOpenSession }: {permissions: MyPermissions; onOpenSession: (projectId: string, sessionId: string) => void}) {
  const [tab, setTab] = useState('chat');
  const canConfigure = hasPermission(permissions, 'settings', 'write');
  const canSend = hasPermission(permissions, 'agent_api', 'write');
  const status = useQuery({ queryKey: ['platform-ai-status'], queryFn: platformAiApi.status, refetchInterval: 15000 });
  const tabs = [{id: 'chat', label: '对话'}, {id: 'tasks', label: '任务跟踪'}, {id: 'notifications', label: '项目通知'}, {id: 'deliveries', label: '通知记录'}, {id: 'tools', label: '平台能力'}, ...(canConfigure ? [{id: 'config', label: '模型配置'}] : []), ...(canConfigure && hasPermission(permissions, 'roles', 'write') ? [{id: 'channels', label: '渠道与用户映射'}] : [])];
  return <div className="flex h-full min-h-0 flex-col">
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b px-5 py-3" style={{borderColor: 'var(--border)'}}>
      <div className="flex items-center gap-2 text-sm"><Bot className="h-4 w-4" style={{color: 'var(--accent)'}} /><span>平台 AI</span><span className="text-xs" style={muted}>{status.data?.enabled ? '已启用' : '尚未启用'}</span></div>
      <nav aria-label="平台 AI 功能" className="flex flex-wrap gap-1">{tabs.map(item => <button key={item.id} onClick={() => setTab(item.id)} className="rounded px-3 py-1.5 text-xs" aria-current={tab === item.id ? 'page' : undefined} style={{color: tab === item.id ? 'var(--accent)' : 'var(--text-secondary)', background: tab === item.id ? 'var(--bg-tertiary)' : 'transparent'}}>{item.label}</button>)}</nav>
    </div>
    {status.error && <p role="alert" className="px-5 pt-3 text-sm text-red-400">{status.error.message}</p>}
    <div className={'min-h-0 flex-1 '+(tab==='config'?'overflow-hidden':'overflow-auto')}>
      {tab === 'chat' && <AiChat enabled={!!status.data?.enabled} canSend={canSend} />}
      {tab === 'tasks' && <AiTasks onOpenSession={onOpenSession} canWrite={canSend} />}
      {tab === 'notifications' && <ProjectNotificationsPanel canWrite={canSend} enabled={!!status.data?.enabled} />}
      {tab === 'deliveries' && <AiDeliveries />}
      {tab === 'tools' && <AiTools />}
      {tab === 'config' && canConfigure && <AiConfiguration />}
      {tab === 'channels' && canConfigure && <PlatformAiChannels />}
    </div>
  </div>;
}

const channelImageTypes = new Set(['image/png','image/jpeg','image/gif','image/webp']);
function encodeChannelImage(file: File): Promise<string> {
  return new Promise((resolve,reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',', 2)[1]);
    reader.onerror = () => reject(new Error('无法读取图片'));
    reader.readAsDataURL(file);
  });
}

export function AiChat({enabled, canSend, conversationId, channelName}: {
  enabled: boolean; canSend: boolean; conversationId?: string; channelName?: string;
}) {
  const isChannelTab = conversationId !== undefined;
  const reply = (content: string, messageId: string, streaming = false) => isChannelTab
    ? <ConversationMarkdown content={content} messageId={messageId} streaming={streaming} projectId={null} onNavigate={noop} />
    : <AiReply content={content} />;
  const client = useQueryClient();
  const conversations = useQuery({queryKey: ['platform-ai-conversations'], queryFn: platformAiApi.conversations, enabled: !isChannelTab, refetchInterval: 5000});
  const agents = useQuery({queryKey: ['platform-ai-agents'], queryFn: platformAiApi.agents, enabled: !isChannelTab, refetchInterval: 15000});
  const [selected, setSelected] = useState<string | null>(conversationId ?? null);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [live, setLive] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [copiedMessage, setCopiedMessage] = useState<string | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const pendingRequest = useRef<{content: string; conversation: string | null; id: string; files: File[]} | null>(null);
  function addImages(images: File[]) {
    setError('');
    const next = [...files, ...images];
    if (next.length > 4 || next.reduce((total,file) => total + file.size, 0) > 8 * 1024 * 1024) {
      setError('最多选择四张图片，总大小不超过 8 MB。');
      return;
    }
    if (next.some(file => !channelImageTypes.has(file.type))) {
      setError('请选择 PNG、JPEG、GIF 或 WebP 图片。');
      return;
    }
    setFiles(next);
  }
  const messages = useQuery({queryKey: ['platform-ai-conversation', selected], queryFn: () => platformAiApi.conversation(selected!), enabled: !!selected, refetchInterval: 2000});
  const bottom = useRef<HTMLDivElement>(null);
  useEffect(() => { bottom.current?.scrollIntoView?.({block: 'nearest'}); }, [messages.data]);
  useEffect(() => {
    if (!selected || typeof EventSource === 'undefined') return;
    const source = new EventSource(`/api/platform-ai/conversations/${encodeURIComponent(selected)}/events`);
    const refresh = () => {
      void client.invalidateQueries({queryKey: ['platform-ai-conversation', selected]});
      void client.invalidateQueries({queryKey: ['platform-ai-conversations']});
    };
    source.onopen = () => setLive(true);
    source.onerror = () => setLive(false);
    source.onmessage = event => {
      try {
        const update = JSON.parse(event.data) as {type: string; message?: AiMessage};
        if (update.type === 'refresh') {refresh(); return;}
        const message = update.message;
        if (update.type !== 'message' || !message?.id) return;
        client.setQueryData<Awaited<ReturnType<typeof platformAiApi.conversation>>>(['platform-ai-conversation', selected], previous => {
          if (!previous) return previous;
          const exists = previous.messages.some(item => item.id === message.id);
          return {...previous, messages: exists ? previous.messages.map(item => item.id === message.id ? message : item) : [...previous.messages, message].slice(-100)};
        });
        if (message.status === 'done' || message.status === 'failed') refresh();
      } catch { /* A reconnect plus the REST snapshot recovers malformed/interrupted events. */ }
    };
    return () => source.close();
  }, [selected, client]);
  async function send() {
    const content = draft.trim();
    if ((!content && !files.length) || busy || !enabled || !canSend) return;
    setBusy(true); setError('');
    try {
      const previous = pendingRequest.current;
      // getRandomValues is also available on LAN HTTP origins, unlike randomUUID.
      const request = previous?.content === content && previous.conversation === selected && previous.files === files ? previous : {
        content, conversation: selected, files,
        id: Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join(''),
      };
      pendingRequest.current = request;
      const images = files.length ? await Promise.all(files.map(encodeChannelImage)) : undefined;
      const result = await platformAiApi.send({content, request_id: request.id, ...(selected ? {conversation_id: selected} : {}), ...(images ? {images} : {})});
      setSelected(result.conversation_id); setDraft(''); setFiles([]); pendingRequest.current = null;
      await client.invalidateQueries({queryKey: ['platform-ai-conversations']});
      await client.invalidateQueries({queryKey: ['platform-ai-conversation']});
    } catch (failure) { setError(failure instanceof Error ? failure.message : '发送失败'); }
    finally { setBusy(false); }
  }
  const queryError = conversations.error || messages.error;
  return <ConversationImagePreviewRoot><div className={'manager-ui-original flex h-full flex-col sm:flex-row ' + (isChannelTab ? 'min-h-0' : 'min-h-[400px]')}>
    {!isChannelTab && <aside className="flex w-full shrink-0 flex-col border-b p-3 sm:w-56 sm:border-r sm:border-b-0" style={{borderColor: 'var(--border)'}}>
      <button className={buttonClass + ' mb-3 flex items-center justify-center gap-2'} style={fieldStyle} onClick={() => { setSelected(null); setError(''); }}><Plus className="h-4 w-4" />新对话</button>
      <div className="flex gap-2 overflow-auto sm:flex-col">{conversations.data?.conversations.map(conversation => <button key={conversation.id} onClick={() => {setSelected(conversation.id); setError('');}} className="shrink-0 rounded-md p-2 text-left text-xs sm:shrink" style={{background: selected === conversation.id ? 'var(--bg-tertiary)' : 'transparent'}}><span className="block truncate">{conversation.title || '新对话'}</span><span style={muted}>{conversation.channel_name || '平台网页'}</span></button>)}</div>
    </aside>}
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      {!isChannelTab && <div className="flex shrink-0 flex-wrap items-center gap-3 border-b px-5 py-2 text-xs" style={{...muted, borderColor:'var(--border)'}}><span>工作 Agent</span>{agents.data?.agents.map(agent => <span key={agent.cli_type} title={agent.reason} style={{color: agent.status === 'available' ? 'var(--success)' : 'var(--text-secondary)'}}>{agent.label} · {({available:'命令可用',unavailable:'未找到',unknown:'待验证'})[agent.status]}</span>)}{agents.isPending && <span>正在探测…</span>}{agents.error && <span>探测暂不可用</span>}{selected && <span className="ml-auto">{live ? '实时更新中' : '连接恢复中，暂用定时更新'}</span>}</div>}
      <div aria-live="polite" className="min-h-0 flex-1 space-y-4 overflow-auto p-5">
        {!selected && <div className="mx-auto mt-12 max-w-xl text-center"><MessageSquare className="mx-auto mb-4 h-8 w-8" style={{color: 'var(--accent)'}} /><p className="text-base">直接告诉平台 AI 你想做什么</p><p className="mt-3 text-sm leading-7" style={muted}>例如：列出我能访问的项目；让某个项目的 Codex 实现一个功能；查询执行进展；创建每天运行的定时任务。</p></div>}
        {messages.data?.messages.map(message => <article key={message.id} className={'min-w-0 max-w-3xl rounded-lg border p-4 ' + (message.role === 'user' ? 'ml-auto' : '')} style={{borderColor: 'var(--border)', background: message.role === 'user' ? 'var(--bg-tertiary)' : 'var(--bg-primary)'}}><div className="mb-2 flex items-center justify-between gap-4 text-xs" style={muted}><span>{message.role === 'user' ? '你' : message.role === 'notice' ? '项目结果' : isChannelTab ? '项目经理' : '平台 AI'}</span><span>{message.status !== 'done' ? statusLabels[message.status] || message.status : ''}</span></div><div className="text-sm leading-7">{message.role === 'user' ? <div className="whitespace-pre-wrap break-words">{message.content}</div> : reply(message.content, message.id)}</div><AiMessageImages attachments={message.attachments} />
          {isChannelTab && message.report?.content && <details className="mt-2 text-xs"><summary className="cursor-pointer">项目经理汇报</summary>{reply(message.report.content, message.id + '-report')}</details>}
          {isChannelTab && message.report && <p className="mt-2 text-xs" style={muted}>{
            message.report.error || (message.report.status === 'sent' && messages.data?.conversation.channel_id ? '已投递' :
              ['pending','sending'].includes(message.report.status) ? '等待项目经理处理' : '')
          }</p>}
          {message.error && <p role="alert" className="mt-2 text-xs text-red-400">{message.error}</p>}
          {isChannelTab && message.content && <button type="button" className="mt-2 text-xs underline" onClick={() => {
            void copyConversationText(message.content).then(() => setCopiedMessage(message.id)).catch(() => setError('复制失败'));
          }}>{copiedMessage === message.id ? '已复制' : '复制文本'}</button>}</article>)}
        {messages.data?.messages.filter(message => message.role === 'user' && ['queued','processing'].includes(message.status)).map(message => <article key={`live-${message.id}`} aria-label="平台 AI 处理进度" className="min-w-0 max-w-3xl space-y-3 rounded-lg border p-4" style={{borderColor:'var(--border)',background:'var(--bg-primary)'}}><div className="flex items-center gap-2 text-xs" style={muted}><Loader2 className="h-3 w-3 animate-spin" /><span>{message.progress || (message.status === 'queued' ? '消息已接收，等待处理…' : '正在处理…')}</span></div>{message.partial_content && reply(message.partial_content, message.id, true)}</article>)}
        <div ref={bottom} />
      </div>
      <div className="shrink-0 border-t p-4" style={{borderColor: 'var(--border)'}}>
        {(error || queryError) && <p role="alert" className="mb-2 text-sm text-red-400">{error || queryError?.message}</p>}
        {!enabled && <p className="mb-2 text-xs" style={muted}>管理员配置并启用模型后，即可使用平台 AI。</p>}
        {messages.data?.conversation.channel_id && <p className="mb-2 text-xs" style={muted}>{isChannelTab ? `项目经理的回复会发到「${channelName ?? '外部渠道'}」当前选中的聊天。` : '此对话关联外部渠道，回复和任务通知会发送到原渠道。'}</p>}
        {isChannelTab && files.length > 0 && <div className="mb-2 flex flex-wrap gap-2">{files.map((file, index) => (
          <span key={index} className="flex items-center gap-1 rounded border px-2 py-1 text-xs" style={fieldStyle}>
            {file.name}<button type="button" aria-label={`移除 ${file.name}`} disabled={busy}
              onClick={() => setFiles(files.filter((_, i) => i !== index))}><X size={13} /></button>
          </span>))}</div>}
        <div className="flex items-end gap-2">
          {isChannelTab && <>
            <input ref={picker} type="file" accept={[...channelImageTypes].join(',')} multiple hidden onChange={event => {
              addImages(Array.from(event.currentTarget.files || [])); event.currentTarget.value = '';
            }} />
            <button type="button" aria-label="添加图片" title="添加图片" disabled={!enabled || !canSend || busy}
              className={buttonClass + ' h-10'} style={fieldStyle} onClick={() => picker.current?.click()}><Paperclip size={16} /></button>
          </>}
          <textarea aria-label="发送给平台 AI 的消息" className={fieldClass + ' min-h-20 min-w-0 flex-1 resize-none'} style={fieldStyle} value={draft} onChange={event => setDraft(event.target.value)} placeholder="输入需求，Enter 发送，Shift+Enter 换行" maxLength={24000} disabled={!canSend || busy} onPaste={event => {
            if (!isChannelTab || !event.clipboardData.files.length) return;
            event.preventDefault(); addImages(Array.from(event.clipboardData.files));
          }} onKeyDown={event => {if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {event.preventDefault(); void send();}}} /><button aria-label="发送消息" disabled={!enabled || !canSend || busy || (!draft.trim() && !files.length)} onClick={() => void send()} className={buttonClass + ' flex h-10 shrink-0 items-center gap-2 whitespace-nowrap'} style={fieldStyle}>{busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}发送</button></div>
      </div>
    </div>
  </div></ConversationImagePreviewRoot>;
}

function AiTasks({onOpenSession, canWrite}: {onOpenSession: (projectId: string, sessionId: string) => void; canWrite: boolean}) {
  const client = useQueryClient();
  const query = useQuery({queryKey: ['platform-ai-tasks'], queryFn: platformAiApi.tasks, refetchInterval: 5000});
  const [error, setError] = useState('');
  return <div className="space-y-3 p-5"><p className="text-xs" style={muted}>平台主动读取会话状态与输出。“Agent 已回复”表示收到本轮答复，验证情况以答复为准。</p>{(error || query.error) && <p role="alert" className="text-sm text-red-400">{error || query.error?.message}</p>}{query.data?.tasks.length === 0 && <p className="py-8 text-sm" style={muted}>暂无跟踪任务。向平台 AI 下发开发需求后，任务会显示在这里。</p>}{query.data?.tasks.map(task => <article key={task.id} className="rounded-lg border p-4" style={{borderColor: 'var(--border)'}}><div className="flex flex-wrap items-center justify-between gap-2"><span className="text-xs" style={muted}>{task.id} · {statusLabels[task.status] || task.status}</span><div className="flex gap-2">{task.project_id && <button className="text-xs underline" onClick={() => onOpenSession(task.project_id!, task.session_id)}>打开会话</button>}{canWrite && ['running','blocked','uncertain','suspended'].includes(task.status) && <button className="text-xs underline" onClick={() => {void platformAiApi.stopTracking(task.id).then(() => client.invalidateQueries({queryKey: ['platform-ai-tasks']})).catch(failure => setError(failure.message));}}>停止跟踪</button>}</div></div><p className="mt-3 whitespace-pre-wrap text-sm">{task.requirement}</p><p className="mt-3 whitespace-pre-wrap text-sm" style={muted}>{task.summary || '等待首次状态更新…'}</p>{task.evidence && <details className="mt-3 text-xs"><summary className="cursor-pointer">查看判断依据</summary><pre className="mt-2 whitespace-pre-wrap break-words rounded p-3" style={fieldStyle}>{task.evidence}</pre></details>}</article>)}</div>;
}

function AiDeliveries() {
  const query = useQuery({queryKey: ['platform-ai-deliveries'], queryFn: platformAiApi.deliveries, refetchInterval: 10000});
  return <div className="space-y-3 p-5"><p className="text-xs" style={muted}>外部通知失败后会自动重试；网页对话的回复直接保留在对话记录中。</p>{query.error && <p role="alert" className="text-red-400">{query.error.message}</p>}{query.data?.deliveries.length === 0 && <p className="py-8 text-sm" style={muted}>暂无通知记录。</p>}{query.data?.deliveries.map(item => <div key={item.id} className="rounded border p-3 text-sm" style={{borderColor: 'var(--border)'}}><div className="flex flex-wrap justify-between gap-2"><span>{item.channel_name || '平台网页'} · {item.status === 'cancelled' ? '已取消投递' : statusLabels[item.status] || item.status} · 尝试 {item.attempts} 次</span><span className="text-xs" style={muted}>{item.created_at}</span></div>{item.error && <p className="mt-2 text-xs text-red-400">{item.error}</p>}</div>)}</div>;
}

function AiTools() {
  const query = useQuery({queryKey: ['platform-ai-tools'], queryFn: platformAiApi.tools, staleTime: 60000});
  return <div className="space-y-3 p-5"><p className="text-sm" style={muted}>平台 AI 根据当前能力目录调用接口。每次操作均使用发起用户的身份，并经过平台原有权限检查。</p>{query.error && <p role="alert" className="text-red-400">{query.error.message}</p>}{query.data?.endpoints.map(item => <div key={item.endpoint_id} className="rounded border p-3" style={{borderColor: 'var(--border)'}}><code className="break-all text-xs">{item.endpoint_id}</code><p className="mt-1 text-xs" style={muted}>{item.description}</p></div>)}</div>;
}

function AiConfiguration() {
  const query = useQuery({queryKey: ['platform-ai-config'], queryFn: platformAiApi.config});
  if (query.error) return <p role="alert" className="p-5 text-red-400">{query.error.message}</p>;
  if (!query.data) return <p className="p-5 text-sm">正在加载配置…</p>;
  return <AiConfigForm initial={query.data.config} />;
}

function AiConfigForm({initial}: {initial: PlatformAiConfig}) {
  const client = useQueryClient();
  const [config, setConfig] = useState(initial);
  const [savedConfig,setSavedConfig]=useState(initial);
  const native=config.source?.kind==='codex'||config.source?.kind==='claude';
  const local=!!config.source&&config.source.kind!=='api';
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState<'models' | 'test' | 'save' | null>(null);
  const [models, setModels] = useState<string[] | null>(null);
  const [probe, setProbe] = useState<ModelProbeResult | null>(null);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  function updateConnection(patch: Partial<PlatformAiConfig>) {
    setConfig({...config, ...patch}); setProbe(null); setNotice(''); setError('');
    if ('endpoint' in patch) setModels(null);
  }
  async function check(action: 'models' | 'test') {
    if (busy) return;
    setBusy(action); setError(''); setNotice(''); setProbe(null);
    if (action === 'models') setModels(null);
    const draft = {source:config.source,endpoint: config.endpoint.trim(), model: config.model.trim(), timeout_ms: config.timeout_ms, ...(key ? {api_key: key} : {})};
    try {
      if (action === 'models') setModels((await platformAiApi.discoverModels(draft)).models);
      else setProbe(await platformAiApi.testConnection(draft));
    } catch (failure) {
      setError((failure instanceof Error ? failure.message : '请求失败') + (action === 'models' ? '。可手动填写模型名称，再测试连通性。' : ''));
    } finally {setBusy(null);}
  }
  async function save() {
    if (busy) return;
    setBusy('save'); setNotice(''); setError(''); setProbe(null);
    try {
      const values: Partial<PlatformAiConfig> = {...config};
      delete values.api_key_configured;
      const result = await platformAiApi.saveConfig({...values, ...(key ? {api_key: key} : {})});
      setConfig(result.config);setSavedConfig(result.config); setKey(''); setNotice('配置已保存');
      await client.invalidateQueries({queryKey: ['platform-ai-status']});
    } catch (failure) {setError(failure instanceof Error ? failure.message : '保存失败');}
    finally {setBusy(null);}
  }
  const dirty=!!key||JSON.stringify(config)!==JSON.stringify(savedConfig);
  return <form className="platform-ai-config" onSubmit={event=>{event.preventDefault();void save();}}>
    <header className="ai-config-heading"><div><h3>模型与连接</h3><p>选择来源和模型，测试后保存即可使用。</p></div><label className="ai-config-enable"><input type="checkbox" checked={config.enabled} disabled={!!busy} onChange={event=>{setConfig({...config,enabled:event.target.checked});setNotice('');}}/>启用平台 AI</label></header>
    <fieldset disabled={!!busy} className="ai-config-body"><section className="ai-config-card">
    <AiSourceFields value={config.source} model={config.model} onModelChange={model=>updateConnection({model})} onChange={(source,defaultModel)=>{setModels(null);updateConnection({source,...(source.kind!==(config.source?.kind||'api')?{model:defaultModel||''}:{})});}}/>
    {!local&&<><label className="block text-sm">模型 API 地址<input className={fieldClass + ' mt-2'} style={fieldStyle} value={config.endpoint} onChange={event => updateConnection({endpoint: event.target.value})} placeholder="https://provider.example/v1" /></label>
    <label className="block text-sm">API Key<input type="password" autoComplete="new-password" className={fieldClass + ' mt-2'} style={fieldStyle} value={key} onChange={event => {setKey(event.target.value); setModels(null); setProbe(null); setNotice(''); setError('');}} placeholder={config.api_key_configured ? '已配置，留空保留' : '输入 API Key'} /></label>
    <div className="space-y-3">
      <button type="button" disabled={!config.endpoint.trim() || (!key && !config.api_key_configured)} className={buttonClass} style={fieldStyle} onClick={() => void check('models')}>{busy === 'models' ? '正在获取模型…' : '获取模型列表'}</button>
      <p className="text-xs leading-6" style={muted}>填写地址和 Key 后即可探测，无需先保存或启用。使用兼容接口的 /models 列表；列表中的模型仍需测试是否支持工具调用。</p>
      {models !== null && (models.length ? <label className="block text-sm">选择探测到的模型<select className={fieldClass + ' mt-2'} style={fieldStyle} value={models.includes(config.model) ? config.model : ''} onChange={event => {if (event.target.value) updateConnection({model: event.target.value});}}><option value="">已发现 {models.length} 个模型，请选择</option>{models.map(model => <option key={model} value={model}>{model}</option>)}</select></label> : <p className="text-xs" style={muted}>接口返回的模型列表为空，可手动填写模型名称。</p>)}
    </div>
    </>}
    {!native&&<label className="block text-sm">模型名称<input className={fieldClass + ' mt-2'} style={fieldStyle} value={config.model} onChange={event => updateConnection({model: event.target.value})} placeholder={local?'留空使用客户端默认模型':'从上方列表选择，也可手动输入'} /></label>}
    </section>
    {probe && <section aria-label="模型连通性测试结果" className="ai-config-card ai-config-test" style={{borderColor: 'var(--border)'}}><p role="status" style={{color: probe.ok ? 'var(--success)' : 'var(--text-primary)'}}>{probe.ok ? '测试通过，可用于平台 AI' : '测试未全部通过'} · {probe.model} · {(probe.elapsed_ms / 1000).toFixed(1)} 秒</p>{([['connection','接口连接'],['response','模型响应'],['tools','工具调用']] as const).map(([id,label]) => <div key={id}><span>{label}：{({passed: '通过', failed: '失败', skipped: '未测试'})[probe.checks[id].status]}</span><p className="mt-1 text-xs leading-6" style={muted}>{probe.checks[id].message}</p></div>)}</section>}
    <details className="ai-config-card ai-config-runtime"><summary>运行参数 <small>超时 {config.timeout_ms/1000} 秒 · 工具最多 {config.max_tool_rounds} 轮</small></summary><div className="grid gap-4 sm:grid-cols-2">{([
      ['timeout_ms', '单次模型超时（毫秒）', 1000, 120000], ['max_tool_rounds', '每轮最多工具调用轮数', 1, 16],
      ['observation_interval_seconds', '活跃输出读取最小间隔（秒）', 5, 300], ['assessment_interval_seconds', 'AI 进度分析最小间隔（秒）', 30, 1800],
      ['notification_interval_seconds', '忙碌时观察间隔（秒）', 60, 3600],
    ] as const).map(([name,label,min,max]) => <label key={name} className="block text-sm">{label}<input type="number" min={min} max={max} required className={fieldClass + ' mt-2'} style={fieldStyle} value={config[name]} onChange={event => updateConnection({[name]: Number(event.target.value)})} /></label>)}</div></details>
    </fieldset>
    <footer className="ai-config-actions"><div className="ai-config-save-state">{error?<p role="alert" className="ai-config-error">{error}</p>:notice?<p role="status" className="ai-config-success">{notice}</p>:<p>{dirty?'有未保存的修改':'当前配置已保存'}</p>}<small>测试会使用所选模型额度；保存后配置生效。</small></div><div className="ai-config-action-buttons"><button type="button" className="ai-config-button" disabled={!!busy||(!local&&(!config.endpoint.trim()||!config.model.trim()||(!key&&!config.api_key_configured)))} onClick={()=>void check('test')}>{busy==='test'&&<Loader2 size={14} className="animate-spin"/>}{busy==='test'?'正在测试…':'测试连通性'}</button><button type="submit" className="ai-config-button ai-config-primary" disabled={!!busy}>{busy==='save'&&<Loader2 size={14} className="animate-spin"/>}{busy==='save'?'保存中…':'保存模型配置'}</button></div></footer>
  </form>;
}

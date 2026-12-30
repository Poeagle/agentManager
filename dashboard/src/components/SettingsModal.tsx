import {useTouchPhone} from '../lib/phone-workspace';
import {AuxiliaryModel} from './AuxiliaryModel';
import {StatusToggle} from './StatusToggle';
import {SendGuardSettings} from './SendGuardSettings';
import {AiSourceFields} from './AiSourceFields';
import type {AiSource} from '../lib/ai-source';
import { useEffect, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { api, type PromptEnhancerMode } from '../lib/api';
import { X, Settings, Check, Loader2, Zap, Type, Palette, Sparkles, PlugZap, Search, LockKeyhole } from 'lucide-react';
import { ClaudeIcon, CodexIcon } from './CliIcons';
import { THEMES, applyTheme, DEFAULT_THEME } from '../lib/themes';
import {FontPreview} from './FontPreview';
import {bundledFonts,FONT_GROUPS,APP_FONT_OPTIONS,applyAppFont,applyAppFontSize,clientFont,saveClientFont,validAppFont,type ClientFont} from '../lib/app-font';
import './SettingsPanel.css';

interface SettingsModalProps {
  userId: string;
  auxiliary?: boolean;
  onClose: () => void;
  embedded?: boolean;
  administrator?:boolean;
  readOnly?: boolean;
}

function CommandInput({
  label,
  icon,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  icon: React.ReactNode;
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  return (
    <label className="settings-panel-field">
      <span className="flex items-center gap-1.5">{icon}{label}</span>
      <input
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="settings-panel-control"
        onFocus={(e) => (e.target.style.borderColor = 'var(--accent)')}
        onBlur={(e) => (e.target.style.borderColor = 'var(--border)')}
      />
    </label>
  );
}

function SettingsSection({
  title,
  description,
  children,
  className = '',
}: {
  title: string;
  description: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={`settings-panel-section ${className}`}>
      <div className="settings-panel-section-heading">
        <div>
          <h4 className="text-sm font-semibold tracking-[-0.01em]" style={{ color: 'var(--text-primary)' }}>{title}</h4>
          <p className="mt-1 text-xs leading-5" style={{ color: 'var(--text-secondary)' }}>{description}</p>
        </div>
      </div>
      <div>
        {children}
      </div>
    </section>
  );
}

export function SettingsModal({ userId, onClose, readOnly = false, embedded = false, administrator=false, auxiliary=false }: SettingsModalProps) {
  const handset=useTouchPhone();
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ['settings'],
    queryFn: () => api.settings.get(),
  });

  const [sessionClaudeCmd, setSessionClaudeCmd] = useState('');
  const [sessionCodexCmd, setSessionCodexCmd] = useState('');
  const [appFontSize, setAppFontSize] = useState('16');
  const [appFont,setAppFont]=useState('system');
  const [customFont,setCustomFont]=useState('');
  const [theme, setTheme] = useState(DEFAULT_THEME);
  const [saved, setSaved] = useState(false);
  const [activePage, setActivePage] = useState<'session' | 'appearance' | 'enhancer' | 'guard' | 'auxiliary'>('session');

  // Appearance previews revert to the last successfully persisted settings.
  const persistedThemeRef = useRef(DEFAULT_THEME);
  const persistedFontRef=useRef('');
  const persistedSizeRef=useRef('16');

  useEffect(() => {
    if (data?.settings) {
      const s = data.settings;
      // Query data is the external source that hydrates this editable form.
      setSessionClaudeCmd(s.session_claude_command || '');
      setSessionCodexCmd(s.session_codex_command || '');
      const font = clientFont(userId, s);
      persistedSizeRef.current = font.size;
      persistedFontRef.current = font.family;
      setAppFontSize(font.size);
      setAppFont(APP_FONT_OPTIONS.find(option=>option.family===font.family)?.id||'custom');
      setCustomFont(font.family);
      setTheme(s.app_theme || DEFAULT_THEME);
      persistedThemeRef.current = s.app_theme || DEFAULT_THEME;
    }
  }, [data, userId]);

  // On unmount, undo unsaved previews, including after a failed save.
  useEffect(() => {
    return () => {
      if (!document.querySelector('.workspace-root[data-handset=true]')) applyTheme(persistedThemeRef.current);
      applyAppFont(persistedFontRef.current);
      applyAppFontSize(persistedSizeRef.current);
    };
  }, []);

  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKey);
    return () => {
      window.removeEventListener('keydown', handleKey);
    };
  }, [onClose]);

  const mutation = useMutation({
    mutationFn: async ({changes, font}: {changes: Record<string, string>; font: ClientFont}) => {
      const result = Object.keys(changes).length ? await api.settings.update(changes) : null;
      if (result) persistedThemeRef.current = result.settings.app_theme || DEFAULT_THEME;
      try {
        if (font.family !== persistedFontRef.current || font.size !== persistedSizeRef.current) {
          saveClientFont(userId, font);
          persistedFontRef.current = font.family;
          persistedSizeRef.current = font.size;
        }
      } finally {
        if (result) queryClient.setQueryData(['settings'],{settings:result.settings});
      }
    },
    onSuccess: () => {
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    },
  });

  function previewFont(id: string) {
    setSaved(false);
    setAppFont(id);
    applyAppFont(id === 'custom' ? customFont : APP_FONT_OPTIONS.find(option => option.id === id)?.family);
  }

  const appFontFamily=appFont==='custom'?customFont.trim():APP_FONT_OPTIONS.find(option=>option.id===appFont)?.family||'';
  const appFontError=appFont==='custom'&&!appFontFamily?'请输入字体名称。':!validAppFont(appFontFamily)?'字体名称最多 100 字符，可包含中英文、数字、空格、点、横线和下划线。':null;

  function handleSave() {
    if (appFontError || !data) return;
    const changes: Record<string, string> = {};
    if (!readOnly) {
      if (sessionClaudeCmd !== (data.settings.session_claude_command || '')) changes.session_claude_command = sessionClaudeCmd;
      if (sessionCodexCmd !== (data.settings.session_codex_command || '')) changes.session_codex_command = sessionCodexCmd;
      if (theme !== persistedThemeRef.current) changes.app_theme = theme;
    }
    mutation.mutate({changes, font: {family: appFontFamily, size: appFontSize}});
  }

  const navigation = [
    { id: 'session' as const, label: '普通会话', icon: Zap },
    { id: 'appearance' as const, label: '外观', icon: Type },
    ...(auxiliary && !readOnly ? [{id:'auxiliary' as const,label:'辅助模型',icon:PlugZap}] : []),
    { id: 'enhancer' as const, label: '提示词增强', icon: Sparkles },
    { id:'guard' as const,label:'发送保护',icon:LockKeyhole },
  ];

  return (
    <div
      className={embedded ? 'h-full min-h-0 flex' : 'fixed inset-0 z-50 flex items-center justify-center p-4 sm:p-6'}
      style={{ background: embedded ? 'transparent' : 'rgba(0,0,0,0.58)' }}
      onClick={embedded ? undefined : onClose}
    >
      <div
        className={`settings-panel-shell ${embedded ? 'flex min-h-0 w-full flex-col overflow-hidden' : 'flex min-h-[560px] w-full flex-col overflow-hidden rounded-xl shadow-2xl'}`}
        style={{
          width: '100%',
          maxHeight: embedded ? undefined : 'calc(100vh - 48px)',
          background: 'var(--bg-secondary)',
          border: embedded ? undefined : '1px solid var(--border)',
        }}
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        {!embedded && <div
          className="flex shrink-0 items-center justify-between px-5 py-4 sm:px-6"
          style={{ borderBottom: '1px solid var(--border)' }}
        >
          <div className="flex items-center gap-3">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg" style={{ background: 'var(--bg-tertiary)', color: 'var(--accent)', border: '1px solid var(--border)' }}>
              <Settings className="h-4 w-4" />
            </span>
            <div>
              <h3 className="text-base font-semibold tracking-[-0.01em]" style={{ color: 'var(--text-primary)' }}>设置</h3>
              <p className="mt-0.5 text-xs" style={{ color: 'var(--text-secondary)' }}>工作区与连接配置</p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="rounded-md p-2 transition-colors hover:opacity-75"
            style={{ color: 'var(--text-secondary)' }}
            aria-label="关闭设置"
          >
            <X className="w-5 h-5" />
          </button>
        </div>}

        <div className="settings-panel-workbench">
          <aside className="settings-panel-navigation" aria-label="设置分类">
            <nav className="space-y-1">
              {navigation.map((item) => {
                const Icon = item.icon;
                const active = activePage === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setActivePage(item.id)}
                    aria-current={active ? 'page' : undefined}
                    className="flex w-full items-center gap-2 rounded-md text-left font-medium transition-colors"
                    style={{
                      color: active ? 'var(--accent)' : 'var(--text-secondary)',
                      background: active ? 'var(--bg-secondary)' : 'transparent',
                      boxShadow: active ? 'inset 0 0 0 1px var(--border)' : 'none',
                    }}
                  >
                    <Icon className="h-3.5 w-3.5 shrink-0" />
                    <span className="truncate">{item.label}</span>
                  </button>
                );
              })}
            </nav>
          </aside>
          <div className="settings-panel-content">
          {readOnly && (
            <div className="settings-panel-readonly">
              <LockKeyhole className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              平台设置只读，仍可在外观中调整本机字体。
            </div>
          )}
          {activePage==='auxiliary' && auxiliary && !readOnly && <AuxiliaryModel />}
          {activePage==='guard'&&data?.settings&&<SendGuardSettings value={data.settings.conversation_send_guard} canEdit={administrator&&!readOnly}/>}
          <fieldset disabled={mutation.isPending || (readOnly && activePage !== 'appearance')} className="block" onChange={()=>setSaved(false)}>
          {isLoading ? (
            <div className="flex items-center justify-center py-8">
              <Loader2 className="w-5 h-5 animate-spin" style={{ color: 'var(--text-secondary)' }} />
            </div>
          ) : (
            <div className="w-full">
              {/* ── LEFT COLUMN ── */}
              <div className={activePage === 'session' ? 'space-y-3' : 'hidden'}>
                {/* Session Commands */}
                <SettingsSection title="普通会话" description="启动普通会话时使用的 CLI 命令。" className={activePage === 'session' ? '' : 'hidden'}>
                  <div className="settings-panel-commands">
                    <CommandInput
                      label="Claude"
                      icon={<ClaudeIcon className="w-3.5 h-3.5" style={{ color: '#60a5fa' }} />}
                      value={sessionClaudeCmd}
                      onChange={setSessionClaudeCmd}
                      placeholder="claude --dangerously-skip-permissions"
                    />
                    <CommandInput
                      label="Codex"
                      icon={<CodexIcon className="w-3.5 h-3.5" style={{ color: '#60a5fa' }} />}
                      value={sessionCodexCmd}
                      onChange={setSessionCodexCmd}
                      placeholder="codex --dangerously-bypass-approvals-and-sandbox"
                    />
                  </div>
                </SettingsSection>

              </div>

              {/* ── RIGHT COLUMN ── */}
              <div className={activePage === 'appearance' || activePage === 'enhancer' ? 'space-y-3' : 'hidden'}>
                {/* Appearance */}
                <SettingsSection title="外观" description={handset ? "字体只在本机生效。正文字号在「我的」中调整。" : "字体和字号按账号保存在当前浏览器。已打开的其他标签页保持原样。主题仍为平台设置。"} className={activePage === 'appearance' ? '' : 'hidden'}>
                  <div className="space-y-6">
                    {/* Phone appearance is device-local and lives under My. */}
                    {!handset && <div className="space-y-2">
                      <label className="flex items-center gap-1.5 text-xs font-medium" style={{ color: 'var(--text-primary)' }}>
                        <Palette className="w-3.5 h-3.5" style={{ color: 'var(--accent-ink)' }} />
                        主题
                      </label>
                      <select disabled={readOnly} aria-label="界面主题" value={theme} onChange={(event) => { setTheme(event.target.value); applyTheme(event.target.value); }} className="settings-panel-control">
                        {THEMES.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
                      </select>
                    </div>}

                    <div className="space-y-2">
                      <label htmlFor="app-font-family" className="text-xs font-medium">平台字体</label>
                      <select id="app-font-family" value={appFont} onChange={event=>previewFont(event.target.value)} className="settings-panel-control">
                        {FONT_GROUPS.map(group => <optgroup key={group.title} label={group.title}>
                          {group.options.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
                        </optgroup>)}
                        <option value="custom">自定义字体</option>
                      </select>
                      <details className="font-comparison">
                        <summary>对比内置字体</summary>
                        <div>
                          {bundledFonts.map(option => (
                            <button key={option.id} type="button" aria-pressed={appFont===option.id}
                              onClick={()=>previewFont(option.id)}>
                              <span>{option.label}</span>
                              <span style={{fontFamily: option.id==='system' ? 'var(--default-prose-font)' : option.stack}}>
                                阅读与排版 · OctoAlly 123
                              </span>
                              {appFont===option.id && <Check size={15} aria-hidden="true"/>}
                            </button>
                          ))}
                        </div>
                      </details>
                      {appFont==='custom'&&<label className="settings-panel-field"><span>自定义字体名称</span><input className="settings-panel-control" value={customFont} maxLength={100} placeholder="例如：LXGW WenKai 或 思源宋体" onChange={event=>{setCustomFont(event.target.value);if(validAppFont(event.target.value))applyAppFont(event.target.value);}}/></label>}
                      <p className="text-xs leading-5" style={{color:'var(--text-secondary)'}}>阅读默认用宋体显示回答，界面用黑体。其他字体同时用于界面和对话，代码保留等宽。本机字体需在当前设备安装。</p>
                      {appFontError&&<p role="alert" className="text-xs" style={{color:'var(--error)'}}>{appFontError}</p>}
                      <FontPreview family={appFontError ? '' : appFontFamily} key={appFontFamily}/>
                    </div>

                    {/* The handset size control lives under My. */}
                    {!handset && <div className="space-y-2">
                      <label className="flex items-center justify-between text-xs font-medium" style={{ color: 'var(--text-primary)' }}>
                        <span>应用字体大小</span>
                        <span
                          className="px-2 py-0.5 rounded text-xs tabular-nums"
                          style={{ background: 'var(--bg-primary)', color: 'var(--text-secondary)' }}
                        >
                          {appFontSize}px
                        </span>
                      </label>
                      <input
                        type="range"
                        aria-label="应用字体大小"
                        min="10"
                        max="32"
                        step="1"
                        value={appFontSize}
                        onChange={(e) => {
                          setAppFontSize(e.target.value);
                          applyAppFontSize(e.target.value);
                        }}
                        className="w-full accent-[var(--accent)]"
                        style={{ height: '4px' }}
                      />
                      <div className="flex justify-between text-xs" style={{ color: 'var(--text-secondary)', opacity: 0.5 }}>
                        <span>10</span>
                        <span>32</span>
                      </div>
                    </div>}

                  </div>
                </SettingsSection>

                {/* Prompt enhancement */}
                <div className={activePage === 'enhancer' ? '' : 'hidden'}><PromptEnhancerSettings readOnly={readOnly} /></div>
              </div>
            </div>
          )}

          </fieldset>
          </div>
        </div>

        {/* Footer */}
        {activePage !== 'auxiliary' && activePage !== 'enhancer' && activePage!=='guard' && (!embedded || !readOnly || activePage==='appearance') && <div className="settings-panel-footer">
          {mutation.isError && <p role="alert" className="mr-auto text-xs" style={{ color: 'var(--error)' }}>{mutation.error.message}</p>}
          {!embedded && <button
            onClick={onClose}
            className="settings-panel-button"
            style={{
              background: 'var(--bg-tertiary)',
              color: 'var(--text-secondary)',
              border: '1px solid var(--border)',
            }}
          >
            取消
          </button>}
          {(!readOnly || activePage==='appearance') && <button
            onClick={handleSave}
            disabled={!data || mutation.isPending || !!appFontError}
            className="settings-panel-button settings-panel-button--primary"
            style={{
              background: saved ? 'var(--success, #22c55e)' : 'var(--accent)',
              color: '#fff',
              opacity: mutation.isPending ? 0.7 : 1,
            }}
          >
            {mutation.isPending ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : saved ? (
              <Check className="w-3.5 h-3.5" />
            ) : null}
            {saved ? '已保存' : '保存设置'}
          </button>}
        </div>}
      </div>
    </div>
  );
}

const ENHANCER_MODE_OPTIONS: Array<{ value: PromptEnhancerMode; label: string; description: string }> = [
  { value: 'base', label: '基础', description: '只梳理表达，不补充假设' },
  { value: 'lite', label: '轻量', description: '压缩成清晰、直接的任务' },
  { value: 'standard', label: '标准', description: '补齐目标、约束和验证方式' },
  { value: 'expert', label: '专家', description: '组织为严格的执行简报' },
  { value: 'publish', label: '发布', description: '生成完整开发规格' },
];

function PromptEnhancerSettings({ readOnly }: { readOnly: boolean }) {
  const queryClient = useQueryClient();
  const { data, isLoading } = useQuery({
    queryKey: ['prompt-enhancer-config'],
    queryFn: () => api.promptEnhancer.config(),
  });
  const [enabled, setEnabled] = useState(false);
  const [endpoint, setEndpoint] = useState('');
  const [source,setSource]=useState<AiSource>({kind:'api'});
  const local=source.kind!=='api';
  const native=source.kind==='codex'||source.kind==='claude';
  const [model, setModel] = useState('');
  const [mode, setMode] = useState<PromptEnhancerMode>('standard');
  const [contextRounds, setContextRounds] = useState('3');
  const [timeoutMs, setTimeoutMs] = useState('30000');
  const [apiKey, setApiKey] = useState('');
  const [saved, setSaved] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [modelsResult, setModelsResult] = useState<string | null>(null);

  useEffect(() => {
    if (!data?.config) return;
    const config = data.config;
    // Query data is the source of truth when this settings section opens.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setSource(config.source||{kind:'api'});
    setEnabled(config.enabled);
    setEndpoint(config.endpoint);
    setModel(config.model);
    setMode(config.mode);
    setContextRounds(String(config.context_rounds));
    setTimeoutMs(String(config.timeout_ms));
  }, [data]);

  const saveMutation = useMutation({
    mutationFn: () => api.promptEnhancer.updateConfig({
      source,
      enabled,
      endpoint,
      model,
      mode,
      context_rounds: Number(contextRounds),
      timeout_ms: Number(timeoutMs),
      ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
    }),
    onSuccess: () => {
      setApiKey('');
      setSaved(true);
      setTestResult(null);
      void queryClient.invalidateQueries({ queryKey: ['prompt-enhancer-config'] });
      setTimeout(() => setSaved(false), 2000);
    },
  });
  const testMutation = useMutation({
    mutationFn: () => api.promptEnhancer.test(),
    onSuccess: () => setTestResult('连接成功，模型可以响应。'),
    onError: (error) => setTestResult(error instanceof Error ? error.message : '连接测试失败'),
  });
  const detectModelsMutation = useMutation({
    mutationFn: () => api.promptEnhancer.models({
      endpoint,
      ...(apiKey.trim() ? { api_key: apiKey.trim() } : {}),
    }),
    onSuccess: (result) => {
      setModels(result.models);
      setModelsResult(`已发现 ${result.models.length} 个模型`);
    },
    onError: (error) => {
      setModels([]);
      setModelsResult(error instanceof Error ? error.message : '模型探测失败');
    },
  });

  const keyConfigured = data?.config.api_key_configured;
  const modeDescription = ENHANCER_MODE_OPTIONS.find((option) => option.value === mode)?.description;

  return (
    <section className="settings-panel-section">
      <div className="settings-panel-section-heading">
        <div>
          <h4>提示词增强</h4>
          <p>选择服务器已有 AI 客户端、通用适配器或外部 API。</p>
        </div>
        <label className="settings-panel-toggle">
          <StatusToggle aria-label="启用" checked={enabled} onChange={(event) => setEnabled(event.target.checked)} /></label>
      </div>

      {isLoading ? (
        <div className="flex items-center gap-2 py-3 text-xs" style={{ color: 'var(--text-secondary)' }}><Loader2 className="h-3.5 w-3.5 animate-spin" />加载配置…</div>
      ) : (
        <>
          <AiSourceFields value={source} model={model} onModelChange={value=>{setModel(value);setSaved(false);setTestResult(null);}} onChange={(next,defaultModel)=>{if(next.kind!==source.kind){setModel(defaultModel||'');setModels([]);setModelsResult(null);setTestResult(null);}setSaved(false);setSource(next);}} disabled={readOnly}/>
          <div className="settings-panel-form-grid">
            {!local&&<><div className="settings-panel-field">
              <label htmlFor="enhancer-endpoint">LLM URL</label>
              <input id="enhancer-endpoint" value={endpoint} onChange={(event) => setEndpoint(event.target.value)}
                placeholder="https://api.openai.com/v1" className="settings-panel-control" />
            </div>
            <div className="settings-panel-field">
              <label htmlFor="enhancer-key">API Key {keyConfigured && <span className="text-xs" style={{ color: 'var(--success)' }}>已配置</span>}</label>
              <input id="enhancer-key" type="password" autoComplete="new-password" value={apiKey}
                onChange={(event) => setApiKey(event.target.value)} placeholder={keyConfigured ? '留空保留已保存的密钥' : '输入 API Key'}
                className="settings-panel-control" />
            </div>
            </>}{!native&&<div className="settings-panel-field">
              <label htmlFor="enhancer-model">模型</label>
              <div className="settings-panel-input-action">
                <input id="enhancer-model" list="prompt-enhancer-models" value={model} onChange={(event) => setModel(event.target.value)}
                  placeholder={local?'留空使用客户端默认模型':'填写模型名称'} className="settings-panel-control" />
                {!readOnly && !local && <button type="button"
                  onClick={() => { setModelsResult(null); detectModelsMutation.mutate(); }}
                  disabled={detectModelsMutation.isPending || !endpoint.trim()}
                  className="settings-panel-button" title="从当前 LLM URL 探测可用模型">
                  {detectModelsMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
                  探测模型
                </button>}
              </div>
              <datalist id="prompt-enhancer-models">
                {models.map((item) => <option key={item} value={item} />)}
              </datalist>
              {modelsResult && <span role="status" className="settings-panel-help" style={{ color: modelsResult.startsWith('已发现') ? 'var(--success)' : 'var(--error)' }}>{modelsResult}</span>}
            </div>}
            <div className="settings-panel-field">
              <label htmlFor="enhancer-mode">优化模式</label>
              <select id="enhancer-mode" value={mode} onChange={(event) => setMode(event.target.value as PromptEnhancerMode)} className="settings-panel-control">
                {ENHANCER_MODE_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
              <span className="settings-panel-help">{modeDescription}</span>
            </div>
            <div className="settings-panel-field">
              <label htmlFor="enhancer-context">最近上下文轮数</label>
              <input id="enhancer-context" type="number" min="0" max="10" step="1" value={contextRounds}
                onChange={(event) => setContextRounds(event.target.value)} className="settings-panel-control" />
              <span className="settings-panel-help">0 表示关闭；仅传入用户输入和模型最终回答。</span>
            </div>
            <div className="settings-panel-field">
              <label htmlFor="enhancer-timeout">超时（毫秒）</label>
              <input id="enhancer-timeout" type="number" min="1000" max="120000" step="1000" value={timeoutMs}
                onChange={(event) => setTimeoutMs(event.target.value)} className="settings-panel-control" />
            </div>
          </div>
          {!readOnly && <div className="settings-panel-actions">
            <button type="button" onClick={() => saveMutation.mutate()} disabled={saveMutation.isPending}
              className="settings-panel-button settings-panel-button--primary">
              {saveMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : saved ? <Check className="h-3.5 w-3.5" /> : null}
              {saved ? '已保存' : '保存增强设置'}
            </button>
            <button type="button" onClick={() => { setTestResult(null); testMutation.mutate(); }}
              disabled={testMutation.isPending || !enabled} className="settings-panel-button">
              {testMutation.isPending ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <PlugZap className="h-3.5 w-3.5" />}
              测试连接
            </button>
            {(saveMutation.error || testResult) && <span role="status" className="settings-panel-help"
              style={{ color: saveMutation.error || (testResult && !testResult.includes('成功')) ? 'var(--error)' : 'var(--success)' }}>
              {saveMutation.error instanceof Error ? saveMutation.error.message : testResult}
            </span>}
          </div>}
        </>
      )}
    </section>
  );
}

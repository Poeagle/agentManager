import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Loader2 } from 'lucide-react';
import { ModelCatalogTable, ProviderModelActions } from './ModelCatalogTable';
import { api, type AgentModelMetadata } from '../lib/api';

function openAuthorization({ authUrl }: { authUrl: string }) {
  // noopener can return null even when the new tab opens successfully.
  window.open(authUrl, '_blank', 'noopener,noreferrer');
}

export function GeminiSubscriptionLogin({
  agentId,
  providerId,
  readOnly,
  onConnected,
  onBusyChange,
}: {
  agentId: string;
  providerId?: string;
  readOnly?: boolean;
  onConnected?: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const [hint, setHint] = useState('');
  const current = useRef('');
  const [models, setModels] = useState<string[]>([]);
  const [metadata, setMetadata] = useState<AgentModelMetadata[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [defaultModel, setDefaultModel] = useState('');
  const [loading, setLoading] = useState(false);
  const cancel = useCallback(() => {
    const sessionId = current.current;
    current.current = '';
    if (sessionId) void api.agentManagement.previewGeminiModels(agentId, {sessionId, cancel:true}).catch(() => {});
  }, [agentId]);
  const preview = useCallback(async (sessionId: string, callback?: string) => {
    setLoading(true);
    try {
      while (sessionId === current.current) {
        const result = await api.agentManagement.previewGeminiModels(agentId, {sessionId, callback});
        if (sessionId !== current.current) return;
        if (result.pending) continue;
        if (!result.models?.length) throw Error('未获取到模型，请重新授权');
        setMetadata(result.metadata ?? []);
        setModels(result.models);
        setSelected(result.models);
        setDefaultModel(result.models[0]);
        return;
      }
    } catch (error) {
      if (sessionId === current.current) setHint(error instanceof Error ? error.message : '获取模型失败');
    } finally {
      if (sessionId === current.current) setLoading(false);
    }
  }, [agentId]);
  const [login, setLogin] = useState<Awaited<ReturnType<typeof api.agentManagement.startGeminiSubscription>>>();
  const [startError, setStartError] = useState('');
  const [opening, setOpening] = useState(false);
  const active = useRef(false);
  const begin = useCallback(async () => {
    cancel();
    setLoading(false);
    setModels([]);
    setOpening(true);
    setLogin(undefined);
    setStartError('');
    try {
      const result = await api.agentManagement.startGeminiSubscription(agentId);
      if (!active.current) {
        void api.agentManagement.previewGeminiModels(agentId, {sessionId:result.sessionId, cancel:true}).catch(() => {});
        return;
      }
      current.current = result.sessionId;
      setLogin(result);
      openAuthorization(result);
      if (result.automatic) void preview(result.sessionId);
    } catch (error) {
      if (active.current) setStartError(error instanceof Error ? error.message : '无法打开登录页');
    } finally {
      if (active.current) setOpening(false);
    }
  }, [agentId, cancel, preview]);
  const complete = useMutation({
    gcTime: 0,
    mutationFn: () =>
      api.agentManagement.completeGeminiSubscription(agentId, {
        sessionId: current.current, models: selected, defaultModel,
        ...(providerId ? { providerId } : {}),
      }),
    onSuccess: async result => {
      current.current = '';
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['agent-management', agentId] }),
        queryClient.invalidateQueries({ queryKey: ['agent-management-list'] }),
        queryClient.invalidateQueries({ queryKey: ['conversation-controls'] }),
      ]);
      setLogin(undefined);
      setModels([]);
      if (!result.warning) onConnected?.();
    },
  });
  const openLogin = () => {
    if (complete.isPending) return;
    complete.reset();
    setHint('');
    void begin();
  };
  const autoStarted = useRef(false);
  useEffect(() => {
    active.current = !readOnly;
    if (!providerId && !readOnly && !autoStarted.current) {
      autoStarted.current = true;
      void begin();
    }
    return () => { active.current = false; cancel(); };
  }, [providerId, readOnly, begin, cancel]);
  useEffect(() => { onBusyChange?.(complete.isPending); }, [complete.isPending, onBusyChange]);
  const acceptAddress = (value: string) => {
    if (!login || readOnly || loading) return;
    setHint('');
    complete.reset();
    const callback = value.trim();
    if (!callback) return;
    let url: URL;
    try {
      url = new URL(callback);
    } catch {
      setHint('请复制授权后浏览器地址栏里的完整地址。');
      return;
    }
    if (url.origin !== 'http://127.0.0.1:56122' || url.pathname !== '/oauth2callback') {
      setHint('请在登录页完成 Google 授权，等地址变成 127.0.0.1 开头后再复制。');
      return;
    }
    if (url.searchParams.has('error')) {
      setHint('授权未完成，请打开登录页并确认授权。');
      return;
    }
    if (!url.searchParams.get('code') || !url.searchParams.get('state')) {
      setHint('地址不完整，请选中地址栏里的全部内容再复制。');
      return;
    }
    if (url.searchParams.get('state') !== login.state) {
      setHint('这个地址来自其他登录，请使用本次登录页授权后的地址。');
      return;
    }
    void preview(login.sessionId, callback);
  };
  const error = startError || complete.error?.message;
  const result = complete.data;
  return (
    <section className="grok-subscription-login" aria-label="Gemini 订阅登录">
      {(!models.length || complete.isError) && <div className="grok-subscription-login-row">
        {login && !readOnly && !complete.isPending && (
          <a className="agent-management-button" href={login.authUrl} target="_blank" rel="noopener noreferrer">
            <ExternalLink size={13} />打开登录页
          </a>
        )}
        <button type="button" className="agent-management-button" disabled={readOnly || opening || complete.isPending} onClick={openLogin}>
          {opening ? <Loader2 size={13} className="animate-spin" /> : !login && <ExternalLink size={13} />}
          {opening ? '正在打开…' : login ? '重新开始' : '打开登录页'}
        </button>
      </div>}
      {login && login.automatic && loading && <p role="status">请在新标签页确认授权，完成后这里会自动列出模型。</p>}
      {login && !login.automatic && loading && <p role="status">正在获取模型…</p>}
      {login && !login.automatic && !models.length && !readOnly && !loading && (
        <label className="agent-management-field grok-subscription-callback">
          <span>在新标签页登录 Google 并授权。跳转到 127.0.0.1 后，即使页面打不开，也请复制地址栏里的完整地址。</span>
          <input aria-label="Gemini 回调地址" autoComplete="off" spellCheck={false} value=""
            onChange={event => acceptAddress(event.target.value)} placeholder="在这里粘贴地址，自动获取模型" />
        </label>
      )}
      {!!models.length && <section className="provider-models" aria-label="Gemini 模型配置">
        <ProviderModelActions selected={selected.length} total={models.length}>
          <label className="agent-management-field">默认模型
            <select value={defaultModel} disabled={readOnly || !selected.length || complete.isPending}
              onChange={event => setDefaultModel(event.target.value)}>
              {selected.map(model => <option key={model}>{model}</option>)}
            </select>
          </label>
        </ProviderModelActions>
        <ModelCatalogTable rows={models.map((model, index) => ({model, name:model, metadata:metadata[index], context:metadata[index]?.context_window}))} selected={selected} locked={readOnly || complete.isPending}
          onSelectedChange={next => {
            setSelected(next);
            if (!next.includes(defaultModel)) setDefaultModel(next[0] || '');
          }} />
        <div className="agent-management-actions">
          <button type="button" className="agent-management-button agent-management-button-primary"
            disabled={readOnly || complete.isPending || !defaultModel} onClick={() => complete.mutate()}>
            {providerId ? '保存模型' : '添加 Provider'}
          </button>
        </div>
      </section>}
      {complete.isPending && <p role="status">正在接入 Gemini 订阅…</p>}
      {result && <p role="status">{result.warning || (result.email ? `已接入 ${result.email}` : 'Gemini 订阅已接入')}</p>}
      {hint && <p role="alert">{hint}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Loader2 } from 'lucide-react';
import { api } from '../lib/api';

function openAuthorization({ authUrl }: { authUrl: string }) {
  // noopener can return null even when the new tab opens successfully.
  window.open(authUrl, '_blank', 'noopener,noreferrer');
}

export function GrokSubscriptionLogin({
  agentId,
  providerId,
  readOnly,
  onConnected,
}: {
  agentId: string;
  providerId?: string;
  readOnly?: boolean;
  onConnected?: () => void;
}) {
  const queryClient = useQueryClient();
  const [hint, setHint] = useState('');
  const submitting = useRef(false);
  const [login, setLogin] = useState<Awaited<ReturnType<typeof api.agentManagement.startGrokSubscription>>>();
  const [startError, setStartError] = useState('');
  const [opening, setOpening] = useState(false);
  const active = useRef(false);
  const begin = useCallback(async () => {
    setOpening(true);
    setLogin(undefined);
    setStartError('');
    try {
      const result = await api.agentManagement.startGrokSubscription(agentId);
      if (!active.current) return;
      setLogin(result);
      openAuthorization(result);
    } catch (error) {
      if (active.current) setStartError(error instanceof Error ? error.message : '无法打开登录页');
    } finally {
      if (active.current) setOpening(false);
    }
  }, [agentId]);
  const complete = useMutation({
    gcTime: 0,
    mutationFn: (input: { sessionId: string; callback: string }) =>
      api.agentManagement.completeGrokSubscription(agentId, {
        ...input,
        ...(providerId ? { providerId } : {}),
      }),
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['agent-management', agentId] }),
        queryClient.invalidateQueries({ queryKey: ['agent-management-list'] }),
        queryClient.invalidateQueries({ queryKey: ['conversation-controls'] }),
      ]);
      setLogin(undefined);
      onConnected?.();
    },
    onSettled: () => { submitting.current = false; },
  });
  const openLogin = () => {
    if (submitting.current) return;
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
    return () => { active.current = false; };
  }, [providerId, readOnly, begin]);
  const acceptAddress = (value: string) => {
    if (!login || readOnly || submitting.current) return;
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
    if (url.origin !== 'http://127.0.0.1:56121' || url.pathname !== '/callback') {
      setHint('请在登录页完成授权，等地址变成 127.0.0.1 开头后再复制。');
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
    submitting.current = true;
    complete.mutate({ sessionId: login.sessionId, callback });
  };
  const error = startError || complete.error?.message;
  const result = complete.data;
  return (
    <section className="grok-subscription-login" aria-label="Grok 订阅登录">
      <div className="grok-subscription-login-row">
        {login && !readOnly && !complete.isPending && (
          <a className="agent-management-button" href={login.authUrl} target="_blank" rel="noopener noreferrer">
            <ExternalLink size={13} />打开登录页
          </a>
        )}
        <button type="button" className="agent-management-button" disabled={readOnly || opening || complete.isPending} onClick={openLogin}>
          {opening ? <Loader2 size={13} className="animate-spin" /> : !login && <ExternalLink size={13} />}
          {opening ? '正在打开…' : login ? '重新开始' : '打开登录页'}
        </button>
      </div>
      {login && !readOnly && !complete.isPending && (
        <label className="agent-management-field grok-subscription-callback">
          <span>在新标签页登录并授权。跳转到 127.0.0.1 后，即使页面打不开，也请复制地址栏里的完整地址。</span>
          <input aria-label="Grok 回调地址" autoComplete="off" spellCheck={false} value=""
            onChange={event => acceptAddress(event.target.value)} placeholder="在这里粘贴地址，自动完成登录" />
        </label>
      )}
      {complete.isPending && <p role="status">正在接入 Grok 订阅…</p>}
      {result && <p role="status">{result.warning || (result.email ? `已接入 ${result.email}` : 'Grok 订阅已接入')}</p>}
      {hint && <p role="alert">{hint}</p>}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}

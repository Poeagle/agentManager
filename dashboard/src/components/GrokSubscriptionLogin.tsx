import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Loader2 } from 'lucide-react';
import { api } from '../lib/api';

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
  const [sessionId, setSessionId] = useState('');
  const [authUrl, setAuthUrl] = useState('');
  const [callback, setCallback] = useState('');
  const [message, setMessage] = useState('');
  const start = useMutation({
    mutationFn: () => api.agentManagement.startGrokSubscription(agentId),
    onSuccess: result => {
      setSessionId(result.sessionId);
      setAuthUrl(result.authUrl);
      setMessage('');
    },
  });
  const complete = useMutation({
    mutationFn: () => api.agentManagement.completeGrokSubscription(agentId, {
      sessionId,
      callback,
      ...(providerId ? { providerId } : {}),
    }),
    onSuccess: async result => {
      await queryClient.invalidateQueries({ queryKey: ['agent-management', agentId] });
      await queryClient.invalidateQueries({ queryKey: ['agent-management-list'] });
      await queryClient.invalidateQueries({ queryKey: ['conversation-controls'] });
      setMessage(result.warning || (result.email ? `已接入 ${result.email}` : 'Grok 订阅已接入'));
      onConnected?.();
    },
  });
  const error = start.error || complete.error;
  const openLogin = () => {
    start.mutate(undefined, {
      onSuccess: result => {
        const opened = window.open(result.authUrl, '_blank', 'noopener,noreferrer');
        if (!opened) setMessage('浏览器拦截了新窗口，请点登录页');
      },
    });
  };
  return (
    <section className="grok-subscription-login" aria-label="Grok 订阅登录">
      <div className="grok-subscription-login-row">
        <button type="button" className="agent-management-button" disabled={readOnly || start.isPending} onClick={openLogin}>
          {start.isPending ? <Loader2 size={13} className="animate-spin" /> : <ExternalLink size={13} />}
          {authUrl ? '重新打开登录页' : '打开登录页'}
        </button>
        {authUrl && <a className="agent-management-button" href={authUrl} target="_blank" rel="noopener noreferrer">登录页<ExternalLink size={13} /></a>}
        <label className="agent-management-field grok-subscription-callback">
          <span>浏览器地址栏</span>
          <textarea aria-label="Grok 回调地址" rows={1} value={callback} disabled={readOnly || complete.isPending || !sessionId} onChange={event => setCallback(event.target.value)} placeholder="登录后页面打不开，把地址栏整段地址贴到这里" />
        </label>
        <button type="button" className="agent-management-button agent-management-button-primary" disabled={readOnly || complete.isPending || !callback.trim() || !sessionId} onClick={() => complete.mutate()}>
          {complete.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
          完成登录
        </button>
      </div>
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error instanceof Error ? error.message : 'Grok 订阅登录失败'}</p>}
    </section>
  );
}

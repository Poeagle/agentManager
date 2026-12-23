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
  const [open, setOpen] = useState(false);
  const [id, setId] = useState(providerId || 'grok');
  const [name, setName] = useState(providerId ? '' : 'Grok');
  const [sessionId, setSessionId] = useState('');
  const [authUrl, setAuthUrl] = useState('');
  const [callback, setCallback] = useState('');
  const [message, setMessage] = useState('');
  const locked = readOnly || !!providerId;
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
      providerId: providerId || id.trim(),
      ...(name.trim() ? { name: name.trim() } : {}),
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
  if (!open) {
    return (
      <div className="grok-subscription-login">
        <button type="button" className="agent-management-button" disabled={readOnly} onClick={() => setOpen(true)}>
          {providerId ? '重新登录 Grok 订阅' : '用 Grok 订阅登录'}
        </button>
      </div>
    );
  }
  return (
    <section className="grok-subscription-login" aria-label="Grok 订阅登录">
      <div className="grok-subscription-login-head">
        <strong>{providerId ? '重新登录 Grok 订阅' : '用 Grok 订阅登录'}</strong>
        <span>浏览器确认后会跳到本机 56121 并打不开。把地址栏整段地址贴回这里。</span>
        <button type="button" className="agent-management-button" onClick={() => setOpen(false)}>收起</button>
      </div>
      <div className="grok-subscription-login-row">
        {!providerId && (
          <>
            <label className="agent-management-field"><span>Provider ID</span>
              <input aria-label="Grok Provider ID" value={id} disabled={locked || complete.isPending} onChange={event => setId(event.target.value)} />
            </label>
            <label className="agent-management-field"><span>名称</span>
              <input aria-label="Grok Provider 名称" value={name} disabled={readOnly || complete.isPending} onChange={event => setName(event.target.value)} />
            </label>
          </>
        )}
        <div className="grok-subscription-login-actions">
          <button type="button" className="agent-management-button" disabled={readOnly || start.isPending} onClick={() => start.mutate()}>
            {start.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
            生成登录链接
          </button>
          {authUrl && <a className="agent-management-button" href={authUrl} target="_blank" rel="noopener noreferrer">打开登录页<ExternalLink size={13} /></a>}
        </div>
        {authUrl && (
          <label className="agent-management-field grok-subscription-callback">
            <span>回调地址</span>
            <textarea aria-label="Grok 回调地址" rows={1} value={callback} disabled={readOnly || complete.isPending} onChange={event => setCallback(event.target.value)} placeholder="http://127.0.0.1:56121/callback?code=...&state=..." />
          </label>
        )}
        {authUrl && (
          <button type="button" className="agent-management-button agent-management-button-primary" disabled={readOnly || complete.isPending || !callback.trim() || !sessionId} onClick={() => complete.mutate()}>
            {complete.isPending ? <Loader2 size={13} className="animate-spin" /> : null}
            完成登录
          </button>
        )}
      </div>
      {message && <p role="status">{message}</p>}
      {error && <p role="alert">{error instanceof Error ? error.message : 'Grok 订阅登录失败'}</p>}
    </section>
  );
}

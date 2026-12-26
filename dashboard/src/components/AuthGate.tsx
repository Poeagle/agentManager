import {reloadAfterLogin} from '../lib/browser-login';
import {ServerLink} from './ServerLink';
import { PageError } from './ErrorBoundary';
import { useState, useCallback, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type AuthUser, type AuthStatus } from '../lib/api';
import { confirmDiscardAllEditors } from '../lib/unsaved-files';

/**
 * Gates the whole app behind login. While loading, shows a spinner; if the
 * server has no users yet, shows first-run admin setup; if not logged in,
 * shows login; once authenticated, renders the app via the children render-prop.
 */
export function AuthGate({ children }: { children: (user: AuthUser, logout: () => void) => React.ReactNode }) {
  const { data, isFetching, isError, refetch } = useQuery<AuthStatus>({
    queryKey: ['auth-status'],
    queryFn: ({ signal }) => api.auth.status(signal),
    retry: false,
    staleTime: 30_000,
    refetchInterval: ({ state }) => state.data === undefined && state.status === 'error'
      ? Math.min(5_000, 500 * 2 ** Math.min(4, state.errorUpdateCount - 1))
      : false,
  });

  useEffect(()=>{
    function changed(event:StorageEvent){
      if(event.key==='browser-login-change')window.location.reload();
    }
    window.addEventListener('storage',changed);
    return ()=>window.removeEventListener('storage',changed);
  },[]);
  const logout = useCallback(async () => {
    if (!confirmDiscardAllEditors()) return;
    try { await api.auth.logout(); } catch { /* ignore */ }
    // Full reload so no in-memory state from the previous user (React Query
    // cache, open tabs, WebSocket) can leak into the next session.
    reloadAfterLogin();
  }, []);

  if (!data && isError) {
    return <PageError message="无法读取登录状态，正在自动重试。" pending={isFetching} retry={() => void refetch()} />;
  }

  if (!data) {
    return (
      <div className="h-screen flex items-center justify-center" style={{ background: 'var(--bg-secondary)' }}>
        <div className="w-6 h-6 rounded-full border-2 border-t-transparent animate-spin" style={{ borderColor: 'var(--accent)', borderTopColor: 'transparent' }} />
      </div>
    );
  }

  if (data.authenticated && data.user) {
    return <>{children(data.user, logout)}</>;
  }

  // Reload after login/setup so the app mounts fresh for the new user (no stale
  // cache/state from a previous session in the same tab).
  return <AuthForm mode={data.needsSetup ? 'setup' : 'login'} onSuccess={reloadAfterLogin} />;
}

function AuthForm({ mode, onSuccess }: { mode: 'setup' | 'login'; onSuccess: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const isSetup = mode === 'setup';

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (isSetup) {
        await api.auth.setup({ username: username.trim(), password, display_name: displayName.trim() || undefined });
      } else {
        await api.auth.login({ username: username.trim(), password });
      }
      onSuccess();
    } catch (err) {
      setError(err instanceof Error ? err.message : '操作失败，请重试。');
      setBusy(false);
    }
  };

  return (
    <div className="workspace-login h-screen flex items-center justify-center px-4" style={{ background: 'var(--bg-secondary)' }}>
      <form
        onSubmit={submit}
        className="w-full max-w-sm rounded-3xl p-8 shadow-lg flex flex-col gap-4"
        style={{ background: 'var(--bg-primary)', border: '1px solid var(--border)' }}
      >
        <div className="flex flex-col gap-1">
          <h1 className="text-lg font-semibold tracking-tight" style={{ color: 'var(--text-primary)' }}>
            {isSetup ? '创建管理员账户' : '登录 Agents'}
          </h1>
          <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
            {isSetup ? '这是首次启动,第一个账户即管理员。' : '请输入你的账号密码。'}
          </p>
        </div>

        <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
          用户名
          <input
            autoFocus={!window.matchMedia?.('(pointer: coarse)').matches}
            autoCapitalize="none"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            autoComplete="username"
            className="px-3 py-2.5 rounded-xl text-sm"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text-primary)', border: '1px solid var(--border)' }}
          />
        </label>

        {isSetup && (
          <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
            显示名(可选)
            <input
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className="px-3 py-2.5 rounded-xl text-sm"
              style={{ background: 'var(--bg-secondary)', color: 'var(--text-primary)', border: '1px solid var(--border)' }}
            />
          </label>
        )}

        <label className="flex flex-col gap-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
          密码
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete={isSetup ? 'new-password' : 'current-password'}
            className="px-3 py-2.5 rounded-xl text-sm"
            style={{ background: 'var(--bg-secondary)', color: 'var(--text-primary)', border: '1px solid var(--border)' }}
          />
        </label>

        {error && (
          <div className="text-xs px-3 py-2 rounded-md" style={{ background: 'rgba(239,68,68,0.1)', color: 'var(--error)' }}>
            {error}
          </div>
        )}

        <button
          type="submit"
          disabled={busy || !username || !password}
          className="px-3 py-2 rounded-md text-sm font-medium transition-opacity disabled:opacity-50"
          style={{ background: 'var(--accent)', color: 'white' }}
        >
          {busy ? '请稍候…' : isSetup ? '创建并进入' : '登录'}
        </button>
        <ServerLink />
      </form>
    </div>
  );
}

import {estimatedServerNow} from '../lib/display-clock';
import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2, X } from 'lucide-react';
import type { SessionResumeState } from '../lib/use-session-resume';

export function SessionResumeFeedback({ state, onDismiss }: { state: SessionResumeState; onDismiss: () => void }) {
  const [now, setNow] = useState(estimatedServerNow);
  const busy = state.action !== 'new' && (state.phase === 'starting' || state.phase === 'connecting');
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => setNow(estimatedServerNow()), 1000);
    return () => clearInterval(timer);
  }, [busy, state.startedAt]);
  if(state.action==='new' && state.phase!=='error' && !state.warning)return null;
  const elapsed = Math.max(0, Math.floor((now - state.startedAt) / 1000));
  const failed = state.phase === 'error';
  const color = failed ? 'var(--error)' : busy ? 'var(--accent)' : 'var(--success)';
  const Icon = failed ? AlertCircle : busy ? Loader2 : CheckCircle2;

  return (
    <div
      className={`pointer-events-none absolute left-1/2 -translate-x-1/2 z-[60] max-w-[calc(100%-32px)] rounded-md border px-4 py-3 text-xs shadow-lg ${state.action==='new'?'top-3':'bottom-4'}`}
      style={{ background: 'var(--bg-secondary)', borderColor: color, color: 'var(--text-primary)' }}
      role={failed ? 'alert' : 'status'}
      aria-live={failed ? 'assertive' : 'polite'}
      aria-atomic="true"
    >
      <div className="flex items-center gap-2">
        <Icon className={`h-4 w-4 shrink-0 ${busy ? 'animate-spin motion-reduce:animate-none' : ''}`} style={{ color }} />
        <span className="font-medium">
          {state.action==='new'?(state.phase==='starting'?'正在新开会话…':state.phase==='connecting'?'正在连接新会话…':failed?'新开失败':'新会话已打开'):state.action==='reload'?(state.phase==='starting'?'正在重载 agent…':state.phase==='connecting'?'重载中，正在连接终端…':failed?'重载失败':state.scheduled?'已安排重载':'agent 已重载'):state.phase === 'starting' ? 'Resuming — starting session…'
            : state.phase === 'connecting' ? 'Resuming — connecting terminal…'
              : failed ? 'Resume failed' : 'Session resumed'}
        </span>
        {busy && <span aria-live="off" style={{ color: 'var(--text-muted)' }}>{elapsed}s</span>}
        {(failed||state.warning)&&!busy && <button type="button" onClick={onDismiss} className="pointer-events-auto ml-2 rounded p-0.5 hover:bg-black/5 dark:hover:bg-white/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2" aria-label={failed?'关闭错误提示':'关闭提示'}><X className="h-3.5 w-3.5" /></button>}
      </div>
      {state.deletionQueued&&!busy&&!failed&&<p className="mt-1.5">旧会话将在后台归档和清理</p>}
      {state.warning&&<p className="mt-1.5 max-w-md break-words">{state.warning}</p>}
      {failed && <p className="mt-1.5 max-w-md break-words">{state.error}</p>}
      {busy && elapsed >= 15 && (
        <p className="mt-1.5" style={{ color: 'var(--text-secondary)' }}>This is taking longer than usual. Still waiting for the session to connect.</p>
      )}
    </div>
  );
}

import { useRef, useState } from 'react';
import { Power } from 'lucide-react';
import { Dialog } from './Dialog';

interface CloseTabModalProps {
  label: string;
  sessionCount: number;
  onStop: () => Promise<void>;
  onCancel: () => void;
}

export function CloseTabModal({ label, sessionCount, onStop, onCancel }: CloseTabModalProps) {
  const cancel = useRef<HTMLButtonElement>(null);
  const lock = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function stop() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      await onStop();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '操作失败，请重试');
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return <Dialog title={`关闭“${label}”`} onClose={onCancel} busy={busy} initialFocus={cancel}>
    <p className="text-sm leading-relaxed">此项目有 {sessionCount} 个会话正在运行。停止并关闭会结束这些会话的运行，保留会话历史。</p>
    {error && <p role="alert" className="mt-3 text-sm text-[var(--error)]">{error}</p>}
    <footer className="mt-5 flex flex-wrap justify-end gap-2 text-xs">
      <button ref={cancel} type="button" disabled={busy} onClick={onCancel} className="rounded-md border px-3 py-2 disabled:opacity-50" style={{borderColor:'var(--border)'}}>取消</button>
      <button type="button" disabled={busy} onClick={() => void stop()} className="flex items-center gap-1.5 rounded-md border px-3 py-2 disabled:opacity-50" style={{borderColor:'var(--border)',background:'var(--bg-secondary)'}}><Power size={13}/>{busy?'正在停止…':'停止并关闭'}</button>
    </footer>
  </Dialog>;
}

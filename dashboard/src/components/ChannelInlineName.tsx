import { Pencil } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';

export function ChannelInlineName({name, editLabel, className, icon, current, detail, onOpen, onRename, compact}: {
  name: string;
  editLabel: string;
  className: string;
  icon?: ReactNode;
  compact?: boolean;
  current?: boolean;
  detail?: string;
  onOpen?: () => void;
  onRename?: (name: string) => Promise<void>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const saving = useRef(false);
  const cancelled = useRef(false);
  const button = useRef<HTMLButtonElement>(null);
  const title = [name, detail, onRename && '双击或按 F2 改名'].filter(Boolean).join(' · ');

  function start() {
    if (!onRename) return;
    cancelled.current = false;
    setError('');
    setDraft(name);
  }

  function finish(restoreFocus: boolean) {
    cancelled.current = true;
    setDraft(null);
    if (restoreFocus) requestAnimationFrame(() => button.current?.focus());
  }

  async function commit(restoreFocus: boolean) {
    if (cancelled.current || saving.current || draft === null || !onRename) return;
    const value = draft.trim();
    if (!value || value === name) {
      finish(restoreFocus);
      return;
    }
    saving.current = true;
    setPending(true);
    setError('');
    try {
      await onRename(value);
      finish(restoreFocus);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '改名失败，请重试');
    } finally {
      saving.current = false;
      setPending(false);
    }
  }

  if (draft !== null) return <div className={className + ' relative'}>
    {icon}
    <input autoFocus aria-label={editLabel} aria-invalid={!!error} disabled={pending} maxLength={100}
      className="w-full min-w-0 border-b bg-transparent text-xs font-medium outline-none disabled:opacity-60"
      style={{fontSize: compact ? 'max(16px, 1rem)' : undefined, borderColor: error ? 'var(--error)' : 'var(--accent)'}}
      value={draft} title={error || undefined} onFocus={event => event.currentTarget.select()}
      onChange={event => setDraft(event.target.value)} onBlur={() => void commit(false)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          void commit(true);
        } else if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          finish(true);
        }
      }} />
    {error && <span role="alert" className="absolute inset-x-0 top-full z-10 mt-0.5 rounded border px-1 py-0.5 text-xs"
      style={{background:'var(--bg-primary)',borderColor:'var(--border)',color:'var(--error)'}}>{error}</span>}
  </div>;

  if (compact) return onRename ? <button type="button" ref={button} aria-label={editLabel} onClick={start}>
    <Pencil size={14} aria-hidden="true" />
  </button> : null;

  const label = <>{icon}<span className="truncate">{name}</span></>;
  if (!onOpen && !onRename) return <span title={name} className={className}>{label}</span>;
  return <button type="button" ref={button} className={className}
    aria-current={current ? 'page' : undefined} title={title}
    onClick={event => { if (event.detail < 2) onOpen?.(); }}
    onDoubleClick={start} onKeyDown={event => {
      if (event.key !== 'F2' || !onRename) return;
      event.preventDefault();
      start();
    }}>{label}</button>;
}

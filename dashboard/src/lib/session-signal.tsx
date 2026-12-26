import { Lock } from 'lucide-react';
import type { Session } from './api';
import { useStreamStore } from './websocket';
import { signalForSession, type Signal } from './session-signal-model';

/**
 * A session signal dot that subscribes to ONLY its own session's live state.
 * Rendering this as a leaf (instead of reading the whole `liveStates` map in a
 * big parent) keeps a session.state tick from re-rendering entire ProjectViews —
 * the zustand selector returns the same reference for unrelated sessions, so
 * only the dot whose session actually changed re-renders.
 */
export function LiveSessionSignalDot({
  session, active, size, resuming, phone,
}: {
  session: Session;
  active?: boolean;
  size?: number;
  resuming?: boolean;
  phone?: boolean;
}) {
  const live = useStreamStore((s) => s.liveStates[session.id]);
  const signal = resuming
    ? { color: '#6b7280', pulse: true, attention: false, lock: false, title: '正在恢复会话' }
    : signalForSession(session, live, phone);
  if (phone && signal) return <span className="phone-signal">
    <SessionSignalDot signal={signal} size={size} />
    {!signal.unknown && <span aria-hidden="true">{signal.title}</span>}
  </span>;
  return <SessionSignalDot signal={signal} active={active} size={size} />;
}

export function SessionSignalDot({
  signal,
  active,
  size = 7,
}: {
  signal: Signal | null;
  active?: boolean;
  size?: number;
}) {
  if (!signal) return null;
  const animate = signal.pulse || (signal.attention && !active);
  if (signal.lock) {
    return (
      <span
        role="img" aria-label={signal.title} title={signal.title}
        className={`shrink-0 inline-flex ${animate ? 'animate-pulse' : ''}`}
        style={{ color: signal.color }}
      >
        <Lock style={{ width: size + 2, height: size + 2 }} />
      </span>
    );
  }
  return (
    <span
      role="img" aria-label={signal.title} title={signal.title}
      className={`shrink-0 rounded-full ${animate ? 'animate-pulse' : ''}`}
      style={{
        width: size,
        height: size,
        background: signal.color,
        boxShadow: animate ? `0 0 6px ${signal.color}` : 'none',
      }}
    />
  );
}

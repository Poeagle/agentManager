import { useSyncExternalStore } from 'react';
import { Lock } from 'lucide-react';
import type { Session } from './api';
import { useStreamStore } from './websocket';
import {
  isSessionEnded,
  rollupSignal,
  signalForSession,
  type Signal,
} from './session-signal-model';

let clockSnapshot = Date.now();
let clockTimer: ReturnType<typeof setInterval> | null = null;
const clockListeners = new Set<() => void>();

export function subscribeSessionClock(listener: () => void): () => void {
  clockListeners.add(listener);
  if (!clockTimer) {
    clockSnapshot = Date.now();
    clockTimer = setInterval(() => {
      clockSnapshot = Date.now();
      for (const notify of clockListeners) notify();
    }, 30_000);
  }
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
  };
}

export function sessionClockSnapshot(): number {
  return clockSnapshot;
}

/**
 * A session signal dot that subscribes to ONLY its own session's live state.
 * Rendering this as a leaf (instead of reading the whole `liveStates` map in a
 * big parent) keeps a session.state tick from re-rendering entire ProjectViews —
 * the zustand selector returns the same reference for unrelated sessions, so
 * only the dot whose session actually changed re-renders.
 */
export function LiveSessionSignalDot({
  session, active, size, resuming,
}: {
  session: Session;
  active?: boolean;
  size?: number;
  resuming?: boolean;
}) {
  const live = useStreamStore((s) => s.liveStates[session.id]);
  const signal = resuming
    ? { color: '#6b7280', pulse: true, attention: false, lock: false, title: '正在恢复会话' }
    : signalForSession(session, live);
  return <SessionSignalDot signal={signal} active={active} size={size} />;
}

/**
 * Aggregate signal dot for a project tab. Subscribes to the live-state map
 * itself (a cheap leaf) so it updates in real time without re-rendering the
 * whole Dashboard / its mounted ProjectViews. Renders nothing when no session
 * currently warrants attention.
 */
export function ProjectRollupDot({
  sessions, active, size = 6,
}: {
  sessions: Session[];
  active?: boolean;
  size?: number;
}) {
  const liveStates = useStreamStore((s) => s.liveStates);
  const now = useSyncExternalStore(subscribeSessionClock, sessionClockSnapshot, sessionClockSnapshot);
  const rollup = rollupSignal(
    sessions
      .filter((s) => {
        if (!isSessionEnded(s.status)) return true;
        if (s.status === 'failed' && s.completed_at) {
          const t = Date.parse(s.completed_at + (s.completed_at.endsWith('Z') ? '' : 'Z'));
          if (!Number.isNaN(t) && now - t < 10 * 60 * 1000) return true;
        }
        return false;
      })
      .map((s) => signalForSession(s, liveStates[s.id]))
  );
  if (!rollup) return null;
  return (
    <span className="workspace-tab-signal">
      <SessionSignalDot signal={rollup} active={active} size={size} />
    </span>
  );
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

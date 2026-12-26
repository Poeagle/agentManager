import {eventTimeMs,estimatedServerNow} from './display-clock';
import {agentSupports} from './agents';
import type { Session } from './api';

export function timestampMs(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (!value) return null;
  const parsed = eventTimeMs(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function latestActivityMs(durable: number | null, liveAt?: number) {
  const live = timestampMs(liveAt);
  return live === null ? durable : Math.max(durable ?? -Infinity, live);
}

export function sessionActivityMs(session: Session, liveAt?: number): number | null {
  if (agentSupports(session,'runtime')) return timestampMs(session.agent_runtime?.last_activity_at);
  const durable = timestampMs(
    session.last_activity_at
      ?? session.updated_at
      ?? session.completed_at
      ?? session.started_at
      ?? session.created_at,
  );
  return latestActivityMs(durable, liveAt);
}

export function formatActivityAge(activityAt: number, now = estimatedServerNow()): string {
  const elapsedSeconds = Math.max(0, Math.floor((now - activityAt) / 1000));
  if (elapsedSeconds < 60) return '刚刚';
  const minutes = Math.floor(elapsedSeconds / 60);
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}时`;
  return `${Math.floor(hours / 24)}天`;
}

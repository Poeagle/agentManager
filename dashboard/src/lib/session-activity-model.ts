import {agentSupports} from './agents';
import type { Session } from './api';

export function timestampMs(value: string | number | null | undefined): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (!value) return null;
  const parsed = Date.parse(value);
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

/** The sidebar only subscribes to changes in row order or draggable state. */
export function createSessionActivityOrder<T extends { id: string }>(tabs: readonly T[], sessions: ReadonlyMap<string, Session>) {
  const entries = tabs.map((tab, index) => {
    const session = sessions.get(tab.id);
    const baseline = session ? sessionActivityMs(session) : null;
    return {
      tab, index, baseline, activityAt: baseline,
      followsLive: !!session && !agentSupports(session, 'runtime'),
    };
  });
  const liveEntries = entries.filter(entry => entry.followsLive);
  const ordered = entries.slice();
  function compare(a: typeof entries[number], b: typeof entries[number]) {
    return a.activityAt === b.activityAt ? a.index - b.index : (b.activityAt ?? -Infinity) - (a.activityAt ?? -Infinity);
  }
  ordered.sort(compare);
  const rows = () => ordered.map(({ tab, index, activityAt }) => ({ tab, index, hasActivity: activityAt !== null }));
  let result = rows();
  let lastLive: Readonly<Record<string, number>> | undefined;

  return (live: Readonly<Record<string, number>>) => {
    if (live === lastLive) return result;
    lastLive = live;
    let changed = false;
    let dragChanged = false;
    for (const entry of liveEntries) {
      const next = latestActivityMs(entry.baseline, live[entry.tab.id]);
      if (entry.activityAt === next) continue;
      dragChanged ||= (entry.activityAt === null) !== (next === null);
      entry.activityAt = next;
      changed = true;
    }
    if (!changed) return result;
    const needsSort = ordered.some((entry, index) => index > 0 && compare(ordered[index - 1], entry) > 0);
    if (needsSort) ordered.sort(compare);
    if (needsSort || dragChanged) result = rows();
    return result;
  };
}

export function formatActivityAge(activityAt: number, now = Date.now()): string {
  const elapsedSeconds = Math.max(0, Math.floor((now - activityAt) / 1000));
  if (elapsedSeconds < 60) return '刚刚';
  const minutes = Math.floor(elapsedSeconds / 60);
  if (minutes < 60) return `${minutes}分`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}时`;
  return `${Math.floor(hours / 24)}天`;
}

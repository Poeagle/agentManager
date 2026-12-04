import { replaceEqualDeep, type QueryClient } from '@tanstack/react-query';
import { agentNativeId, sessionAgent } from './agents';
import type { Session } from './api';

type SessionList = { sessions: Session[] };

function observationTime(runtime: Session['agent_runtime']): number {
  const time = Date.parse(runtime?.observed_at ?? '');
  return Number.isFinite(time) ? time : -Infinity;
}

/** Keep the latest lifecycle record and its latest observation for the same binding. */
export function mergeSessionSnapshots(previous: Session | undefined, incoming: Session): Session {
  if (!previous) return incoming;
  const olderRow = Date.parse(previous.updated_at ?? '') > Date.parse(incoming.updated_at ?? '');
  const [older, current] = olderRow ? [incoming, previous] : [previous, incoming];
  if (older.status !== current.status || older.started_at !== current.started_at ||
      older.agent_environment_id !== current.agent_environment_id ||
      sessionAgent(older).id !== sessionAgent(current).id || agentNativeId(older) !== agentNativeId(current) ||
      observationTime(older.agent_runtime) <= observationTime(current.agent_runtime)) return current;
  return { ...current, agent_runtime: older.agent_runtime, last_activity_at: older.last_activity_at };
}

export function mergeSessionRuntimeLists(previous: unknown, incoming: unknown): unknown {
  const old = previous as SessionList | undefined;
  const next = incoming as SessionList | undefined;
  if (!Array.isArray(old?.sessions) || !Array.isArray(next?.sessions)) return replaceEqualDeep(previous, incoming);
  const byId = new Map(old.sessions.map(session => [session.id, session]));
  return replaceEqualDeep(previous, { ...next, sessions: next.sessions.map(session => mergeSessionSnapshots(byId.get(session.id), session)) });
}

export function cacheSessionRuntime(client: QueryClient, id: string, runtime: NonNullable<Session['agent_runtime']>) {
  const observedAt = observationTime(runtime);
  if (!Number.isFinite(observedAt)) return;
  for (const prefix of ['sessions', 'project-sessions']) {
    for (const [key, list] of client.getQueriesData<SessionList>({ queryKey: [prefix] })) {
      if (prefix === 'project-sessions' && key[2] === 'summary') continue;
      const index = list?.sessions.findIndex(session => session.id === id) ?? -1;
      if (!list || index < 0) continue;
      const session = list.sessions[index];
      if (agentNativeId(session) !== runtime.session_id || observedAt <= observationTime(session.agent_runtime)) continue;
      const sessions = [...list.sessions];
      sessions[index] = { ...session, agent_runtime: runtime, last_activity_at: runtime.last_activity_at };
      // An observation for one tab does not make the lifecycle snapshot newer.
      client.setQueryData(key, { ...list, sessions }, { updatedAt: client.getQueryState(key)?.dataUpdatedAt });
    }
  }
}

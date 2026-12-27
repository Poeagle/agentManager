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
  if (!previous || previous === incoming) return incoming;
  const olderRow = Date.parse(previous.updated_at ?? '') > Date.parse(incoming.updated_at ?? '');
  const [older, current] = olderRow ? [incoming, previous] : [previous, incoming];
  // A first attach can fill started_at after a live question arrived but
  // before its history was available. A real restart still resets runtime.
  const firstAttach = older.started_at == null && !!current.started_at && current.status === 'running' &&
    !current.agent_runtime && !!older.agent_runtime?.pending_questions?.length &&
    !!older.agent_runtime.session_id && older.agent_runtime.session_id === agentNativeId(current);
  if (older.status !== current.status || (older.started_at !== current.started_at && !firstAttach) ||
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

export type RuntimeUpdate = {id: string; runtime: NonNullable<Session['agent_runtime']>};

export function cacheSessionRuntimes(client: QueryClient, updates: readonly RuntimeUpdate[]) {
  const byId = new Map<string, RuntimeUpdate['runtime'][]>();
  for (const {id, runtime} of updates) {
    if (!Number.isFinite(observationTime(runtime))) continue;
    const entries = byId.get(id);
    if (entries) entries.push(runtime);
    else byId.set(id, [runtime]);
  }
  if (!byId.size) return;
  for (const prefix of ['sessions', 'project-sessions']) {
    for (const [key, list] of client.getQueriesData<SessionList>({ queryKey: [prefix] })) {
      if (!list || (prefix === 'project-sessions' && key[2] === 'summary')) continue;
      let sessions: Session[] | undefined;
      for (let i = 0; i < list.sessions.length; i++) {
        const session = list.sessions[i];
        const entries = byId.get(session.id);
        if (!entries) continue;
        const native = agentNativeId(session);
        let latest = session.agent_runtime;
        for (const runtime of entries) {
          if (runtime.session_id === native && observationTime(runtime) > observationTime(latest)) latest = runtime;
        }
        if (!latest || latest === session.agent_runtime) continue;
        sessions ??= list.sessions.slice();
        sessions[i] = { ...session, agent_runtime: latest, last_activity_at: latest.last_activity_at };
      }
      // Observations never make the lifecycle snapshot newer.
      if (sessions) client.setQueryData(key, { ...list, sessions }, { updatedAt: client.getQueryState(key)?.dataUpdatedAt });
    }
  }
}

// A local switch writes the final row from its receipt, or reloads both lists
// on failure. Its intermediate lifecycle events can otherwise restore old rows.
const switches = new WeakMap<QueryClient, Map<string, number>>();

export function beginLocalSwitch(client: QueryClient, id: string) {
  let pending = switches.get(client);
  if (!pending) switches.set(client, pending = new Map());
  pending.set(id, (pending.get(id) ?? 0) + 1);
  return () => {
    const count = pending.get(id) ?? 0;
    if (count > 1) pending.set(id, count - 1);
    else pending.delete(id);
  };
}

export function switchingLocally(client: QueryClient, id: string) {
  return switches.get(client)?.has(id) ?? false;
}

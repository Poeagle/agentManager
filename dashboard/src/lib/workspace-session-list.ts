import { queryOptions, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { composerKey } from './batch-composer';
import { api } from './api';
import { useStreamStore } from './websocket';
import { createLimitedRead } from './limited-read';

// One search may include every open project and their native child agents.
export const readNavigation = createLimitedRead(6);

/** Restore identities before enriching the list with native runtime and preview data. */
function workspaceSessionListOptions(
  client: QueryClient, connected: boolean, projectId?: string,
  { background = false, active = true, previews = false, runtime = false }: { background?: boolean; active?: boolean; previews?: boolean; runtime?: boolean } = {},
) {
  const queryKey = projectId ? ['project-sessions', projectId, ...(previews ? ['previews'] : [])] : runtime ? ['sessions','phone'] : ['sessions'];
  return queryOptions({
    queryKey,
    queryFn: ({ signal }) => {
      const previous = client.getQueryData<Awaited<ReturnType<typeof api.sessions.list>>>(queryKey);
      if (!projectId && runtime) return api.sessions.list(undefined, undefined, signal, 'workspace');
      if (projectId && !active) return readNavigation(signal, () => api.sessions.list(undefined, projectId, signal, 'summary'));
      if (!projectId || !previous) return api.sessions.list(undefined, projectId, signal, 'summary');
      if (previews || !connected && previous.view !== 'summary') return api.sessions.list(undefined, projectId, signal);
      return api.sessions.list(undefined, projectId, signal, 'workspace');
    },
    staleTime: 1000,
    refetchOnMount: query => !connected || query.state.isInvalidated,
    refetchInterval: query => {
      if (!background || !active) return false;
      if (projectId && query.state.data?.view === 'summary' && query.state.status !== 'error') return 1000;
      return connected ? false : 15000;
    },
  });
}

export function projectSessionSummaryOptions(connected: boolean, projectId: string) {
  return queryOptions({
    queryKey: ['project-sessions', projectId, 'summary'],
    queryFn: ({ signal }) => api.sessions.list(undefined, projectId, signal, 'summary', undefined, true),
    staleTime: 1000,
    refetchOnMount: query => !connected || query.state.isInvalidated,
    refetchInterval: connected ? false : 15000,
  });
}

export function useWorkspaceSessionList(projectId?: string, options?: { background?: boolean; active?: boolean; previews?: boolean; runtime?: boolean }) {
  const client = useQueryClient();
  const connected = useStreamStore(state => state.connected);
  return useQuery(workspaceSessionListOptions(client, connected, projectId, options));
}

// A rejected close must leave both drafts intact, including the notification reply.
export async function queueProjectAgentDeletion(userId: string | undefined, id: string) {
  await api.sessions.queueRecordDeletion(id);
  try {
    localStorage.removeItem(composerKey(userId, id));
    localStorage.removeItem(composerKey(`${userId}:notifications`, id));
  } catch { /* Browser storage may be unavailable. */ }
}

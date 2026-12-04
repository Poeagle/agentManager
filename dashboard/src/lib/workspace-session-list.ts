import { queryOptions, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api } from './api';
import { useStreamStore } from './websocket';

/** Restore identities before enriching the list with native runtime and preview data. */
function workspaceSessionListOptions(
  client: QueryClient, connected: boolean, projectId?: string,
  { background = false, active = true }: { background?: boolean; active?: boolean } = {},
) {
  const queryKey = projectId ? ['project-sessions', projectId] : ['sessions'];
  return queryOptions({
    queryKey,
    queryFn: ({ signal }) => {
      const previous = client.getQueryData<Awaited<ReturnType<typeof api.sessions.list>>>(queryKey);
      return !previous || (!active && previous.view === 'summary')
        ? api.sessions.list(undefined, projectId, signal, 'summary')
        : api.sessions.list(undefined, projectId, signal);
    },
    staleTime: 1000,
    refetchOnMount: query => !connected || query.state.isInvalidated,
    refetchInterval: query => {
      if (!background || !active) return false;
      if (query.state.data?.view === 'summary' && query.state.status !== 'error') return 1000;
      return connected ? false : 15000;
    },
  });
}

export function projectSessionSummaryOptions(connected: boolean, projectId: string) {
  return queryOptions({
    queryKey: ['project-sessions', projectId, 'summary'],
    queryFn: ({ signal }) => api.sessions.list(undefined, projectId, signal, 'summary'),
    staleTime: 1000,
    refetchOnMount: query => !connected || query.state.isInvalidated,
    refetchInterval: connected ? false : 15000,
  });
}

export function useWorkspaceSessionList(projectId?: string, options?: { background?: boolean; active?: boolean }) {
  const client = useQueryClient();
  const connected = useStreamStore(state => state.connected);
  return useQuery(workspaceSessionListOptions(client, connected, projectId, options));
}

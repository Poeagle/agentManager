import { queryOptions, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { api } from './api';
import { useStreamStore } from './websocket';

/** Restore identities before enriching the list with native runtime and preview data. */
function workspaceSessionListOptions(
  client: QueryClient, connected: boolean, projectId?: string,
  { background = false, active = true, previews = false }: { background?: boolean; active?: boolean; previews?: boolean } = {},
) {
  const queryKey = projectId ? ['project-sessions', projectId, ...(previews ? ['previews'] : [])] : ['sessions'];
  return queryOptions({
    queryKey,
    queryFn: ({ signal }) => {
      const previous = client.getQueryData<Awaited<ReturnType<typeof api.sessions.list>>>(queryKey);
      if (!projectId || !active || !previous) return api.sessions.list(undefined, projectId, signal, 'summary');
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

export function useWorkspaceSessionList(projectId?: string, options?: { background?: boolean; active?: boolean; previews?: boolean }) {
  const client = useQueryClient();
  const connected = useStreamStore(state => state.connected);
  return useQuery(workspaceSessionListOptions(client, connected, projectId, options));
}

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './api';
import { useStreamStore } from './websocket';

/** Restore identities before enriching the list with native runtime and preview data. */
export function useWorkspaceSessionList(projectId?: string, options: { background?: boolean; active?: boolean } = {}) {
  const client = useQueryClient();
  const active = options.active ?? true;
  const connected = useStreamStore(state => state.connected);
  const queryKey = projectId ? ['project-sessions', projectId] : ['sessions'];
  return useQuery({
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
      if (!options.background || !active) return false;
      if (query.state.data?.view === 'summary') return 1000;
      return connected ? false : 15000;
    },
  });
}

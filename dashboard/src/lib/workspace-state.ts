import { useQuery } from '@tanstack/react-query';
import { api } from './api';

export const WORKSPACE_STATE_QUERY_KEY = ['workspace-state'];

/** The response contains both the active project and each project's open tabs. */
export function useWorkspaceState(userId: string) {
  return useQuery({
    queryKey: [...WORKSPACE_STATE_QUERY_KEY, userId],
    queryFn: () => api.userState.getAll(),
    staleTime: Infinity,
    retry: 3,
  });
}

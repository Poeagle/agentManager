import { useQuery, type QueryClient } from '@tanstack/react-query';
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

type ProjectState = {
  terminalLabels?: Record<string, string>;
  terminalInstances?: { id: string; customLabel?: string }[];
};

/** Keep the phone directory and already mounted project tabs on the same name.
 * The launch receipt can arrive before or after the server's rename event. */
export function applyWorkspaceTabState(client: QueryClient | null, detail: Record<string, unknown>) {
  const {action, targetUserId, projectId, sessionId, name, automatic} = detail;
  if (client && (action === 'rename' || action === 'move') && typeof name === 'string' && name.trim() &&
      typeof targetUserId === 'string' && typeof projectId === 'string' && typeof sessionId === 'string') {
    const key = 'project:' + projectId;
    client.setQueryData<Awaited<ReturnType<typeof api.userState.getAll>>>(
      [...WORKSPACE_STATE_QUERY_KEY, targetUserId], current => {
        // Do not manufacture an incomplete workspace before the initial read.
        if (!current) return;
        const project = current.state[key] as ProjectState | undefined;
        const tabs = project?.terminalInstances;
        const tab = Array.isArray(tabs) ? tabs.find(item => item?.id === sessionId) : undefined;
        const saved = project?.terminalLabels?.[sessionId];
        if (automatic && (tab?.customLabel || saved)) return current;
        if (saved === name && (!tab || tab.customLabel === name)) return current;
        const updated = {...project, terminalLabels: {...project?.terminalLabels, [sessionId]: name}};
        if (tab && tabs) updated.terminalInstances = tabs.map(item => item === tab ? {...item, customLabel: name} : item);
        return {...current, state: {...current.state, [key]: updated}};
      },
    );
  }
  window.dispatchEvent(new CustomEvent('agentmanager:user-tab-state', {detail}));
}

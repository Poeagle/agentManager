import {useQuery} from '@tanstack/react-query';
import {api} from '../lib/api';
import type {AgentDescriptor} from '../lib/agents';

// Share keys and response shapes between project and scheduled creation.
export function useLaunchModels(project: string | null | undefined, engine: string | undefined, account: string, enabled: boolean) {
  return useQuery({
    queryKey: ['launch-models',project,engine,account],
    queryFn: ({signal}) => api.sessions.launchModels(project!,engine!,account,signal),
    enabled: enabled && !!project && !!engine && !!account,
    staleTime: 30_000, retry: false,
  });
}

export function useLaunchEnvironments(selector: AgentDescriptor['environmentSelector']) {
  return useQuery({
    queryKey: selector==='account' ? ['codex-environments'] : ['claude-environments'],
    queryFn: async () => selector==='account' ? api.codexEnvironments.list() : api.claudeEnvironments.list(),
    enabled: !!selector, retry: false,
  });
}

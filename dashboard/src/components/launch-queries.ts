import {skipToken,useQuery} from '@tanstack/react-query';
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

export const accountCatalog={queryKey:['codex-environments'],queryFn:()=>api.codexEnvironments.list()};
export const messagesCatalog={queryKey:['claude-environments'],queryFn:()=>api.claudeEnvironments.list()};

// Native setup widgets are opt-in extensions. A new engine's selector
// describes an existing session and must never select another engine's API.
const catalogs=new Map([['codex',accountCatalog],['claude',messagesCatalog]]);
export function launchCatalog(agent?:AgentDescriptor){
  return agent && !agent.launch_providers ? catalogs.get(agent.id) : undefined;
}
export function useLaunchEnvironments(catalog?:typeof accountCatalog) {
  return useQuery({
    queryKey:catalog?.queryKey??['no-launch-catalog'],
    queryFn:catalog?.queryFn??skipToken,enabled:!!catalog,retry:false,
  });
}

import {useQuery} from '@tanstack/react-query';
import {api} from '../lib/api';

export function boundEnvironment<T extends {id:string;binding_aliases?:string[]}>(choices:T[] | undefined, id:string) {
  const matches = choices?.filter(item => item.id === id || item.binding_aliases?.includes(id));
  return matches?.length === 1 ? matches[0] : undefined;
}

export function useCodexProviderList(active: boolean, poll = false) {
  const query = useQuery({
    queryKey: ['codex-environments'],
    queryFn: api.codexEnvironments.list,
    staleTime: 30_000,
    refetchInterval: entry => {
      if (!poll) return false;
      return entry.state.data?.environments.some(provider => provider.enabled && !provider.auth_mode)
        ? 10_000 : 300_000;
    },
    retry: false,
    enabled: active,
  });
  return {query, enabled: query.data?.environments.filter(provider => provider.enabled) ?? []};
}

export function useClaudeEnvironments(enabled: boolean, staleTime = 0) {
  return useQuery({queryKey:['claude-environments'], queryFn:api.claudeEnvironments.list, enabled, staleTime, retry:false});
}

export function useClaudeProviderList(canReadAgents: boolean, canReadSettings: boolean) {
  const management = useQuery({
    queryKey:['agent-management','claude'], queryFn:()=>api.agentManagement.get('claude'),
    enabled:canReadSettings, staleTime:30_000, retry:false,
  });
  const environments = useClaudeEnvironments(canReadAgents, 30_000);
  const state = canReadSettings && !management.isError ? management.data?.state : undefined;
  // Settings can include an unconfigured native placeholder which the environment list omits.
  const providers = state?.providers?.filter(item=>item.enabled && (item.id!=='anthropic' || item.status==='ready')) ?? [];
  const rows = canReadAgents ? (environments.isError ? [] : environments.data?.environments ?? [])
    .filter(item=>item.enabled && item.can_control)
    .map(item=>({id:item.id,name:item.name,keyId:item.api_key_id,provider:providers.find(p=>p.id===item.provider)}))
    : providers.map(provider=>({id:provider.id,name:provider.name,keyId:undefined,provider}));
  return {rows, state, management, environments};
}

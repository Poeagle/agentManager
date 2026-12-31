import type {AgentDescriptor} from '../lib/agents';
import {AgentQuotaIndicator} from './AgentQuotaIndicator';
import {useMessagePages} from './claude-provider-status';
import {useAccountPages} from './codex-provider-status';
import {useClaudeProviderList, useCodexProviderList} from './provider-lists';
import type {ProviderPage} from './ProviderDialog';

export type UsageAccess = {
  canReadAgents: boolean;
  canReadSettings: boolean;
};

export function useUsageSources(agents: AgentDescriptor[], access: UsageAccess, open: boolean) {
  const account = agents.find(agent => agent.id === 'codex' && agent.capabilities.quota && access.canReadAgents);
  const messages = agents.find(agent => agent.id === 'claude');
  const other = agents.filter(agent => agent.id !== 'codex' && agent.id !== 'claude' &&
    access.canReadAgents && agent.capabilities.quota && agent.launch_providers?.length);
  const accounts = useCodexProviderList(!!account, open);
  const readAgents = !!messages && access.canReadAgents;
  const readSettings = !!messages && access.canReadSettings && (!readAgents || open);
  const list = useClaudeProviderList(readAgents, readSettings);
  const enabled = account ? accounts.enabled : [];
  // Only a shared Key route proves identity across sources. Labels and amounts can coincide.
  const keys = new Set(enabled.filter(item => item.auth_mode === 'api').map(item => item.api_key_id));
  const rows = list.rows.filter(row => !row.keyId || !keys.has(row.keyId));
  const errors = [account && accounts.query, readAgents ? list.environments : readSettings && list.management]
    .flatMap(query => query && query.isError ? [query] : []);
  return {enabled, list:{...list, rows}, readAgents, readSettings, other, errors, account, messages,
    available: !!(enabled.length || rows.length || other.length)};
}

export function useUsagePages(sources: ReturnType<typeof useUsageSources>, isAdmin: boolean) {
  const {enabled, list, readAgents, readSettings, other, account, messages} = sources;
  const accounts = useAccountPages(enabled, isAdmin);
  const shared = useMessagePages(list, isAdmin, readAgents, readSettings);
  const pages: (ProviderPage & {source: AgentDescriptor})[] = [
    ...accounts.map(page => ({...page, source:account!})),
    ...shared.map(page => ({...page, source:messages!})),
    ...other.map(agent => ({id:agent.id, name:agent.label, source:agent, content:<AgentQuotaIndicator agent={agent}/> })),
  ];
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const page of pages) {
    if (names.has(page.name)) duplicates.add(page.name);
    names.add(page.name);
  }
  return pages.map(({source, ...page}) => ({
    ...page, id:source.id + ':' + page.id,
    name:duplicates.has(page.name) ? page.name + ' · ' + source.label : page.name,
  }));
}

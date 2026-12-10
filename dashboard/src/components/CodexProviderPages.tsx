import {useId, useState, type KeyboardEvent} from 'react';
import {useQuery} from '@tanstack/react-query';
import {api, type CodexEnvironment} from '../lib/api';
import type {AgentDescriptor} from '../lib/agents';
import {AgentQuotaIndicator} from './AgentQuotaIndicator';
import {CodexAccountInsights} from './CodexAccountInsights';
import {CodexEngineBalanceGroupPage, CodexEngineBalancePage} from './CodexEngineBalance';

function CodexProviderPage({agent, provider, providers, isAdmin}: {
  agent: AgentDescriptor;
  provider: CodexEnvironment;
  providers: CodexEnvironment[];
  isAdmin: boolean;
}) {
  if (provider.auth_mode === 'account') {
    return <>
      <div className="mb-2 flex">
        <AgentQuotaIndicator agent={agent} label={provider.name}
          queryKey={['agent-weekly-quota', agent.id, provider.id]}
          read={() => api.codexEnvironments.quota(provider.id)} canRefresh={isAdmin} />
      </div>
      {isAdmin && <CodexAccountInsights id={provider.id} name={provider.name} canRebuild />}
    </>;
  }
  if (provider.auth_mode !== 'api') return <p role="status">等待确认认证方式。</p>;
  if (!isAdmin) return <p>API 余额与用量仅管理员可查看。</p>;

  const group = provider.balance_group;
  if (!group) return <CodexEngineBalancePage id={provider.id} name={provider.name} />;

  const members = providers.filter(option => option.auth_mode === 'api' && option.balance_group === group);
  return <CodexEngineBalanceGroupPage group={group} provider={provider} members={members} />;
}

export function CodexProviderPages({agent, isAdmin}: {agent: AgentDescriptor; isAdmin: boolean}) {
  const tabId = useId();
  const [selectedId, setSelectedId] = useState<string>();
  const query = useQuery({
    queryKey: ['codex-environments'],
    queryFn: api.codexEnvironments.list,
    staleTime: 30_000,
    refetchInterval: entry => entry.state.data?.environments.some(provider => provider.enabled && !provider.auth_mode)
      ? 10_000 : 300_000,
    retry: false,
  });
  const providers = query.data?.environments.filter(provider => provider.enabled) ?? [];
  const selected = providers.find(provider => provider.id === selectedId) ?? providers[0];

  if (query.isPending) return <p role="status" className="text-xs">正在读取 Provider…</p>;
  if (!selected && !query.isError) return <p className="text-xs">暂无可用 Provider。</p>;

  function navigate(event: KeyboardEvent<HTMLDivElement>) {
    const current = providers.findIndex(provider => provider === selected);
    const count = providers.length;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
      : event.key === 'ArrowRight' ? (current + 1) % count
      : event.key === 'ArrowLeft' ? (current + count - 1) % count : -1;
    if (next < 0) return;
    event.preventDefault();
    setSelectedId(providers[next].id);
    event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  }

  return <>
    {query.isError && <p role="status" className="mb-2 flex items-center gap-2 text-xs">
      Provider 列表读取失败。
      <button type="button" className="ci-button" disabled={query.isFetching}
        onClick={() => void query.refetch()}>重试</button>
    </p>}
    {selected && <>
      <div className="ci-tabs ci-provider-tabs" role="tablist" aria-label="Provider" onKeyDown={navigate}>
        {providers.map(provider => {
          const active = provider.id === selected.id;
          return <button type="button" role="tab" key={provider.id} id={tabId + '-tab-' + encodeURIComponent(provider.id)}
            aria-controls={tabId + '-panel-' + encodeURIComponent(provider.id)} aria-selected={active} tabIndex={active ? 0 : -1}
            title={provider.name} onClick={() => setSelectedId(provider.id)}>
            {provider.name}
          </button>;
        })}
      </div>
      {providers.map(provider => {
        const active = provider.id === selected.id;
        return <section key={provider.id} role="tabpanel" hidden={!active} tabIndex={0}
          id={tabId + '-panel-' + encodeURIComponent(provider.id)} aria-labelledby={tabId + '-tab-' + encodeURIComponent(provider.id)}>
          {active && <CodexProviderPage provider={provider} providers={providers} agent={agent} isAdmin={isAdmin} />}
        </section>;
      })}
    </>}
  </>;
}

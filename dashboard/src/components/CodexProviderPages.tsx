import {useQueries, useQuery, type UseQueryResult} from '@tanstack/react-query';
import {api, type AgentQuotaResponse, type CodexEngineBalance, type CodexEnvironment} from '../lib/api';
import type {AgentDescriptor} from '../lib/agents';
import {formatDisplayTimestamp} from '../lib/display-clock';
import {quotaColor} from '../lib/quota-color';
import {formatQuotaResetTime, weeklyQuotaOptions, weeklyQuotaTitle} from './AgentQuotaIndicator';
import {CodexAccountInsights} from './CodexAccountInsights';
import {CodexEngineBalanceGroupPage, CodexEngineBalancePage, engineBalanceOptions, formatWalletBalance, preferredWallet} from './CodexEngineBalance';
import {ProviderDialog} from './ProviderDialog';

export function codexProviderStatus(name: string, quotaQuery?: UseQueryResult<AgentQuotaResponse>, balanceQuery?: UseQueryResult<CodexEngineBalance>) {
  const quota = quotaQuery?.data?.quota;
  if (quota) {
    return {
      value: quota.remainingPercent + '%',
      color: quotaColor(quota.remainingPercent),
      checkedAt: quota.checkedAt,
      title: weeklyQuotaTitle(name, quota, quota.stale || quotaQuery?.isError),
    };
  }
  if (quotaQuery) return {title: name + ' · ' + quotaStatusMessage(quotaQuery)};

  const balance = balanceQuery?.data;
  if (balance?.amount != null) {
    const status = balance.status === 'stale' || balanceQuery?.isError ? ' · 显示上次成功读取的余额' : '';
    return {value: formatWalletBalance(balance.amount, balance.currency), checkedAt: balance.checkedAt, title: name + ' · API 余额' + status};
  }
  return {title: balanceQuery ? name + (balanceQuery.isPending ? ' · 正在读取余额' : ' · API 余额暂不可用') : name};
}

export function codexProviderPlan(provider: CodexEnvironment, quota?: AgentQuotaResponse['quota']) {
  if (provider.auth_mode === 'api') return 'API';
  const plan = provider.subscription_plan ?? quota?.planType;
  if (plan && !/^unknown$/i.test(plan)) {
    return plan.replace(/[_-]+/g, ' ').replace(/\b[a-z]/g, char => char.toUpperCase());
  }
  return provider.auth_mode === 'account' ? '订阅' : undefined;
}

export function AccountQuotaTime({checkedAt}: {checkedAt?:string|null}) {
  if (!checkedAt || !Number.isFinite(Date.parse(checkedAt))) return null;
  const timestamp = formatDisplayTimestamp(checkedAt);
  return <time className="whitespace-nowrap text-[var(--text-secondary)]" dateTime={checkedAt}
    title={'额度采集完成时间 · ' + timestamp}>{timestamp.slice(5, 16)}</time>;
}

function quotaStatusMessage(query?: UseQueryResult<AgentQuotaResponse>) {
  if (query?.data?.reason === 'not_applicable') return query.data.message ?? '当前认证方式不提供订阅额度';
  return query?.isPending ? '正在读取周额度…' : '周额度暂不可用';
}

function CodexProviderPage({provider, providers, isAdmin, quotaQuery}: {
  provider: CodexEnvironment;
  providers: CodexEnvironment[];
  isAdmin: boolean;
  quotaQuery?: UseQueryResult<AgentQuotaResponse>;
}) {
  if (provider.auth_mode === 'account') {
    if (isAdmin) return <CodexAccountInsights id={provider.id} name={provider.name} quotaQuery={quotaQuery} canRebuild />;

    const quota = quotaQuery?.data?.quota;
    return <p className="ci-observation" role="status">
      {quota ? formatQuotaResetTime(quota.resetsAt) ?? '周额度重置时间未知' : quotaStatusMessage(quotaQuery)}
    </p>;
  }
  if (provider.auth_mode !== 'api') return <p role="status">等待确认认证方式。</p>;
  if (!isAdmin) return <p>API 余额与用量仅管理员可查看。</p>;

  const group = provider.balance_group;
  if (!group) return <CodexEngineBalancePage id={provider.id} name={provider.name} />;

  const members = providers.filter(option => option.auth_mode === 'api' && option.balance_group === group);
  return <CodexEngineBalanceGroupPage group={group} provider={provider} members={members} />;
}

export function useCodexProviderStatuses(isAdmin: boolean, engineIds?: ReadonlySet<string>) {
  const query = useQuery({
    queryKey: ['codex-environments'],
    queryFn: api.codexEnvironments.list,
    staleTime: 30_000,
    refetchInterval: entry => entry.state.data?.environments.some(provider => provider.enabled && !provider.auth_mode)
      ? 10_000 : 300_000,
    retry: false,
    enabled: !engineIds || engineIds.size > 0,
  });
  const enabled = query.data?.environments.filter(provider => provider.enabled) ?? [];
  const providers = engineIds ? enabled.filter(provider => engineIds.has(provider.id)) : enabled;
  const accounts = providers.filter(provider => provider.auth_mode === 'account');
  const groups = new Set(providers.filter(provider => provider.auth_mode === 'api').map(provider => provider.balance_group));
  const apiProviders = isAdmin ? enabled.filter(provider => provider.auth_mode === 'api' &&
    (!engineIds || engineIds.has(provider.id) || (provider.balance_group && groups.has(provider.balance_group)))) : [];
  const quotaQueries = useQueries({queries: accounts.map(({id}) =>
    weeklyQuotaOptions(['agent-weekly-quota', 'codex', id], () => api.codexEnvironments.quota(id)),
  )});
  const balanceQueries = useQueries({queries: apiProviders.map(({id}) => engineBalanceOptions(id))});
  const quotas = new Map(accounts.map(({id}, index) => [id, quotaQueries[index]] as const));
  const wallets = new Map<string, UseQueryResult<CodexEngineBalance>>();
  apiProviders.forEach(({balance_group}, index) => {
    if (!balance_group) return;
    const previous = wallets.get(balance_group);
    const current = balanceQueries[index];
    wallets.set(balance_group, previous ? preferredWallet(previous, current) : current);
  });
  const balances = new Map(apiProviders.map(({id, balance_group}, index) =>
    [id, wallets.get(balance_group ?? '') ?? balanceQueries[index]] as const));
  return {query, providers, quotas, balances};
}

export function CodexProviderDialog({agent, isAdmin, onClose}: {
  agent: AgentDescriptor;
  isAdmin: boolean;
  onClose: () => void;
}) {
  const {query, providers, quotas, balances} = useCodexProviderStatuses(isAdmin);
  return <ProviderDialog agent={agent} providers={providers} query={query} onClose={onClose}
    statusFor={provider => codexProviderStatus(provider.name, quotas.get(provider.id), balances.get(provider.id))}
    renderPage={provider => <CodexProviderPage provider={provider} providers={providers} isAdmin={isAdmin} quotaQuery={quotas.get(provider.id)} />} />;
}

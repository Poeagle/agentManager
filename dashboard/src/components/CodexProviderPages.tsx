import {useQueries, type UseQueryResult} from '@tanstack/react-query';
import {api, type AgentQuotaResponse, type CodexEngineBalance, type CodexEnvironment, type GrokAllowanceResponse} from '../lib/api';
import type {AgentDescriptor} from '../lib/agents';
import {formatDisplayTimestamp, estimatedServerNow} from '../lib/display-clock';
import {quotaColor} from '../lib/quota-color';
import {formatQuotaResetTime, weeklyQuotaOptions, weeklyQuotaTitle} from './AgentQuotaIndicator';
import {CodexAccountInsights} from './CodexAccountInsights';
import {CodexEngineBalanceGroupPage, CodexEngineBalancePage, engineBalanceOptions, formatWalletBalance, preferredWallet} from './CodexEngineBalance';
import {boundEnvironment, useCodexProviderList} from './provider-lists';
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
    const stale = balance.status === 'stale' || balanceQuery?.isError;
    const value = formatWalletBalance(balance.amount, balance.currency) + (stale ? ' · 过期' : '');
    const title = name + ' · API 余额' + (stale ? ' · 显示上次成功读取的余额' : '');
    return {value, checkedAt: balance.checkedAt, title};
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
    title={'额度采集完成时间 · ' + timestamp}>{timestamp.slice(5)}</time>;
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
  if (provider.auth_mode === 'grok') return <GrokAllowancePage provider={provider} providers={providers} isAdmin={isAdmin} />;
  if (provider.auth_mode === 'gemini') return <p role="status">Gemini 订阅已登录。额度由 Google 账号决定，这里不显示钱包余额。</p>;
  if (provider.auth_mode !== 'api') return <p role="status">等待确认认证方式。</p>;
  if (!isAdmin) return <p>API 余额与用量仅管理员可查看。</p>;

  const group = provider.balance_group;
  if (!group) return <CodexEngineBalancePage id={provider.id} name={provider.name} />;

  const members = providers.filter(option => option.auth_mode === 'api' && option.balance_group === group);
  return <CodexEngineBalanceGroupPage group={group} provider={provider} members={members} />;
}

function grokAllowanceOptions(id: string) {
  return {
    queryKey: ['grok-allowance', id],
    queryFn: () => api.codexEnvironments.grokAllowance(id),
    retry: false,
    staleTime: 300_000,
    refetchInterval: 300_000,
  };
}

function GrokAllowancePage({provider, providers, isAdmin}: {
  provider: CodexEnvironment; providers: CodexEnvironment[]; isAdmin: boolean;
}) {
  const members = providers.filter(item => item.auth_mode === 'grok' && provider.balance_group && item.balance_group === provider.balance_group);
  const selected = members.length ? members : [provider];
  const queries = useQueries({queries: selected.map(item => grokAllowanceOptions(item.id))});
  const value = (query: UseQueryResult<GrokAllowanceResponse>) => {
    const allowance = query.data?.allowance;
    if (!allowance) return query.isPending ? '读取中…' : '暂不可用';
    const stale = query.isError || allowance.resetsAt * 1000 <= estimatedServerNow();
    return allowance.remainingPercent + '%' + (stale ? ' · 已过期' : '');
  };
  if (!isAdmin) return <p role="status">{selected.map(entry => entry.name).join('、')} · 每周剩余 {value(queries[0])}</p>;
  return <CodexEngineBalanceGroupPage group={provider.balance_group ?? provider.id} provider={provider} members={selected}
    allowance={selected.map((_, index) => value(queries[index])).join('、')} />;
}

export function useCodexProviderStatuses(isAdmin: boolean, binding?: string) {
  const {query, enabled} = useCodexProviderList(true, true);
  const bound = binding === undefined ? undefined : boundEnvironment(enabled, binding);
  const visible = binding === undefined ? enabled : enabled.filter(provider => provider === bound);
  const accounts = visible.filter(provider => provider.auth_mode === 'account');
  const grokProviders = visible.filter(provider => provider.auth_mode === 'grok');
  const grokQueries = useQueries({queries: grokProviders.map(({id}) => grokAllowanceOptions(id))});
  const grokAllowances = new Map(grokProviders.map(({id}, index) => [id, grokQueries[index]] as const));
  const groups = new Set(visible.filter(provider => provider.auth_mode === 'api').map(provider => provider.balance_group));
  const apiProviders = isAdmin ? enabled.filter(provider => provider.auth_mode === 'api' &&
    (binding === undefined || provider === bound || (provider.balance_group && groups.has(provider.balance_group)))) : [];
  const quotaQueries = useQueries({queries: accounts.map(({id}) =>
    weeklyQuotaOptions(['agent-weekly-quota', 'codex', id], () => api.codexEnvironments.quota(id)),
  )});
  const balanceQueries = useQueries({queries: apiProviders.map(({id}) => engineBalanceOptions(id))});
  const quotas = new Map(accounts.map(({id}, index) => [id, quotaQueries[index]] as const));
  const balances = new Map(apiProviders.map(({id}, index) => [id, balanceQueries[index]] as const));
  // A refreshed balance can arrive before the environment list after an account change.
  const providers = visible.map(provider => {
    const group = balances.get(provider.id)?.data?.groupKey;
    return group && group !== provider.balance_group ? {...provider, balance_group: group} : provider;
  });
  const wallets = new Map<string, UseQueryResult<CodexEngineBalance>>();
  for (const provider of apiProviders) {
    const current = balances.get(provider.id)!;
    const group = current.data?.groupKey ?? provider.balance_group;
    if (!group || !current.data?.accountName) continue;
    const previous = wallets.get(group);
    wallets.set(group, previous ? preferredWallet(previous, current) : current);
  }
  // Balances can be shared, but daily usage always belongs to the individual Key.
  const keyBalances = new Map(balances);
  for (const provider of providers) {
    const wallet = provider.auth_mode === 'api' && provider.balance_group && wallets.get(provider.balance_group);
    if (wallet) balances.set(provider.id, wallet);
  }
  return {query, providers, quotas, balances, keyBalances, grokAllowances};
}


export function grokStatus(name: string, query?: UseQueryResult<GrokAllowanceResponse>) {
  const allowance = query?.data?.allowance;
  if (!allowance) return {title: name + (query?.isPending ? ' · 正在读取每周额度' : ' · 每周额度暂不可用')};
  const stale = query?.isError || allowance.resetsAt * 1000 <= estimatedServerNow();
  return {
    value: allowance.remainingPercent + '%',
    color: quotaColor(allowance.remainingPercent),
    checkedAt: allowance.checkedAt,
    title: name + ' · 每周剩余 ' + allowance.remainingPercent + '% · 已用 ' + allowance.usedPercent + '%' + (stale ? ' · 已过期' : ''),
  };
}

export function CodexProviderDialog({agent, isAdmin, onClose}: {
  agent: AgentDescriptor;
  isAdmin: boolean;
  onClose: () => void;
}) {
  const {query, providers, quotas, balances, grokAllowances} = useCodexProviderStatuses(isAdmin);
  const groups = new Map<string, CodexEnvironment[]>();
  for (const provider of providers) {
    const group = provider.auth_mode === 'api' && provider.balance_group;
    const id = group ? 'wallet:' + group : provider.id;
    const members = groups.get(id) ?? [];
    if (group && provider.wallet_key_id && members.some(item => item.wallet_key_id === provider.wallet_key_id)) continue;
    members.push(provider);
    groups.set(id, members);
  }
  const entries = Array.from(groups, ([id, members]) => {
    const provider = members[0];
    const wallet = balances.get(provider.id)?.data;
    const upstream = members.map(item => balances.get(item.id)?.data?.origin).find(Boolean);
    const unassigned = members.length > 1 && !wallet?.accountName;
    const name = [upstream?.replace(/^https?:\/\//, ''), wallet?.accountName].filter(Boolean).join(' · ') || provider.name;
    return {id, name, provider, unassigned, members};
  });
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const {name} of entries) {
    if (names.has(name)) duplicates.add(name);
    names.add(name);
  }
  const tabs = entries.map(entry => duplicates.has(entry.name) ? {...entry, name:entry.provider.name} : entry);
  return <ProviderDialog agent={agent} providers={tabs} query={query} onClose={onClose}
    statusFor={({provider, name, unassigned}) => unassigned
      ? {title: name + ' · 按上游汇总，选择 Key 查看余额'}
      : provider.auth_mode === 'grok'
      ? grokStatus(provider.name, grokAllowances.get(provider.id))
      : provider.auth_mode === 'gemini'
        ? {title: provider.name + ' · Gemini 订阅', value: '订阅'}
        : codexProviderStatus(name, quotas.get(provider.id), balances.get(provider.id))}
    renderPage={({provider,members}) => <CodexProviderPage provider={provider} providers={provider.auth_mode === 'api' ? members : providers} isAdmin={isAdmin} quotaQuery={quotas.get(provider.id)} />} />;
}

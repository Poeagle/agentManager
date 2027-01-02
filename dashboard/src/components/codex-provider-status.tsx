import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import {useQueries, type UseQueryResult} from '@tanstack/react-query';
import {api, type AgentQuotaResponse, type CodexEngineBalance, type CodexEnvironment, type GrokAllowanceResponse} from '../lib/api';
import {codexAccountStatusOptions, creditBalanceText, creditBalanceColor, type AccountStatus} from './codex-account-status';
import {estimatedServerNow, formatDisplayTimestamp} from '../lib/display-clock';
import {quotaColor} from '../lib/quota-color';
import {weeklyQuotaOptions, weeklyQuotaTitle} from './AgentQuotaIndicator';
import {CodexProviderPage} from './CodexProviderPages';
import {engineBalanceOptions, formatWalletBalance, preferredWallet} from './CodexEngineBalance';
import {boundEnvironment, useCodexProviderList} from './provider-lists';
import type {ProviderPage} from './ProviderDialog';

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
    return {value, color:metricColor('balance',balance.amount), checkedAt: balance.checkedAt, title};
  }
  if (balance?.status==='available' && !balanceQuery?.isError) return {value:'未提供',title:name+' · 上游未提供余额'};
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

function quotaStatusMessage(query?: UseQueryResult<AgentQuotaResponse>) {
  if (query?.data?.reason === 'not_applicable') return query.data.message ?? '当前认证方式不提供订阅额度';
  return query?.isPending ? '正在读取周额度…' : '周额度暂不可用';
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

export function useCodexProviderStatuses(isAdmin: boolean, binding?: string) {
  const {query, enabled} = useCodexProviderList(true, true);
  return {query, ...useAccountReadings(enabled, isAdmin, binding)};
}

function useAccountReadings(enabled: CodexEnvironment[], isAdmin: boolean, binding?: string) {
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
  return {providers, quotas, balances, keyBalances, grokAllowances};
}


export function grokStatus(name: string, query?: UseQueryResult<GrokAllowanceResponse>) {
  const allowance = query?.data?.allowance;
  if (!allowance) return {title: name + (query?.isPending ? ' · 正在读取每周额度' : ' · 每周额度暂不可用')};
  const stale = allowance.stale || query?.isError || allowance.resetsAt * 1000 <= estimatedServerNow();
  return {
    stale,
    value: allowance.remainingPercent + '%',
    color: quotaColor(allowance.remainingPercent),
    checkedAt: allowance.checkedAt,
    title: name + ' · 每周剩余 ' + allowance.remainingPercent + '% · 已用 ' + allowance.usedPercent + '%' + (stale ? ' · 已过期' : ''),
  };
}

function accountOverview(group: string, provider: CodexEnvironment, status: UseQueryResult<AccountStatus>,
  weekly?: UseQueryResult<AgentQuotaResponse>): ProviderPage['overview'] {
  const data = status.data;
  const quota = weekly?.data?.quota;
  const week = data?.windows?.find(window => window.windowDurationMins === 10080);
  const remaining = quota?.remainingPercent ?? (week && Math.max(0, 100 - week.usedPercent));
  const reset = quota?.resetsAt ?? week?.resetsAt;
  const stale = quota ? quota.stale || weekly?.isError : data?.stale || status.isError;
  const plan = data?.account.plan || provider.subscription_plan || quota?.planType;
  const fallback = status.isPending ? '读取中…' : '—';
  const cells: Record<string, React.ReactNode> = {
    '邮箱': data?.account.email ?? fallback,
    '会员级别': plan && !/^unknown$/i.test(plan) ? plan[0].toUpperCase() + plan.slice(1) : fallback,
    '周额度剩余': <span title={quota ? weeklyQuotaTitle(provider.name, quota, stale) : undefined}
     >
      {metricText(remaining == null ? weekly?.isPending || status.isPending ? '读取中…' : quotaStatusMessage(weekly)
        : (quota ? remaining : remaining.toFixed(2)) + '%' + (stale ? '（上次）' : ''), remaining == null ? undefined : quotaColor(remaining))}
    </span>,
    '重置时间': reset == null || reset <= 0 ? fallback : formatDisplayTimestamp(reset * 1000),
    'Credits 余额': <span>{metricText(creditBalanceText(status), creditBalanceColor(data))}</span>,
  };
  for (const window of data?.windows ?? []) {
    if (window === week) continue;
    const label = window.windowDurationMins ? window.windowDurationMins / 60 + ' 小时' : '其他额度';
    const left = Math.max(0, 100 - window.usedPercent);
    cells[label + '剩余'] = <span>{metricText(left.toFixed(2), quotaColor(left))}%</span>;
    cells[label + '重置'] = window.resetsAt == null || window.resetsAt <= 0 ? '—' : formatDisplayTimestamp(window.resetsAt * 1000);
  }
  return {group, tabLabel: group.toLowerCase(), cells};
}

export function useAccountPages(enabled: CodexEnvironment[], label = 'Codex'): ProviderPage[] {
  const {providers, quotas, balances, grokAllowances} = useAccountReadings(enabled, true);
  const accounts = providers.filter(provider => provider.auth_mode === 'account');
  const statuses = useQueries({queries: accounts.map(({id}) => codexAccountStatusOptions(id))});
  const overviews = new Map(accounts.map((provider, index) =>
    [provider.id, accountOverview(label, provider, statuses[index], quotas.get(provider.id))] as const));
  for (const [id, query] of grokAllowances) {
    const allowance = query.data?.allowance;
    const status = grokStatus('Grok', query);
    overviews.set(id, {group:'Grok', cells:{
      '周额度剩余': <span title={status.title}>{metricText(status.value ?? (query.isPending ? '读取中…' : '暂不可用'),status.color)}{status.stale && '（上次）'}</span>,
      '重置时间': allowance ? formatDisplayTimestamp(allowance.resetsAt * 1000) : '—',
    }});
  }
  const groups = new Map<string, CodexEnvironment[]>();
  for (const provider of providers) {
    const group = provider.auth_mode === 'api' && provider.balance_group;
    const id = group ? 'wallet:' + group : provider.id;
    const members = groups.get(id) ?? [];
    if (group && provider.wallet_key_id && members.some(item => item.wallet_key_id === provider.wallet_key_id)) continue;
    members.push(provider);
    groups.set(id, members);
  }
  return Array.from(groups, ([id,members]) => {
    const provider=members[0];
    const wallet=balances.get(provider.id)?.data;
    const origin=members.map(item=>balances.get(item.id)?.data?.origin).find(Boolean);
    const unassigned=members.length>1&&!wallet?.accountName;
    const name=provider.name;
    return {
    id, name, upstreamName: provider.upstream_name, keyName: provider.key_name, origin, account:wallet?.accountName, overview:overviews.get(provider.id),
    status: unassigned
      ? {title: name + ' · 按上游汇总，选择 Key 查看余额'}
      : provider.auth_mode === 'grok'
      ? grokStatus(provider.name, grokAllowances.get(provider.id))
      : provider.auth_mode === 'gemini'
        ? {title: provider.name + ' · Gemini 订阅', value: '订阅'}
        : codexProviderStatus(name, quotas.get(provider.id), balances.get(provider.id)),
    content: <CodexProviderPage provider={provider} providers={provider.auth_mode === 'api' ? members : providers}
      quotaQuery={quotas.get(provider.id)} allowance={grokAllowances.get(provider.id)} />,
    };
  });
}

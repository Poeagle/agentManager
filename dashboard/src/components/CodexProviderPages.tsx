import type {UseQueryResult} from '@tanstack/react-query';
import type {AgentQuotaResponse, CodexEnvironment, GrokAllowanceResponse} from '../lib/api';
import {formatDisplayTimestamp, estimatedServerNow} from '../lib/display-clock';
import {formatQuotaResetTime} from './AgentQuotaIndicator';
import {CodexAccountInsights} from './CodexAccountInsights';
import {CodexEngineBalanceGroupPage, CodexEngineBalancePage} from './CodexEngineBalance';

export function AccountQuotaTime({checkedAt}: {checkedAt?:string|null}) {
  if (!checkedAt || !Number.isFinite(Date.parse(checkedAt))) return null;
  const timestamp = formatDisplayTimestamp(checkedAt);
  return <time className="whitespace-nowrap text-[var(--text-secondary)]" dateTime={checkedAt}
    title={'额度采集完成时间 · ' + timestamp}>{timestamp.slice(5)}</time>;
}

export function CodexProviderPage({provider, providers, isAdmin, quotaQuery, quotaMessage, allowances}: {
  provider: CodexEnvironment;
  providers: CodexEnvironment[];
  isAdmin: boolean;
  quotaMessage: string;
  allowances: Map<string, UseQueryResult<GrokAllowanceResponse>>;
  quotaQuery?: UseQueryResult<AgentQuotaResponse>;
}) {
  if (provider.auth_mode === 'account') {
    if (isAdmin) return <CodexAccountInsights id={provider.id} name={provider.name} quotaQuery={quotaQuery} canRebuild />;

    const quota = quotaQuery?.data?.quota;
    return <p className="ci-observation" role="status">
      {quota ? formatQuotaResetTime(quota.resetsAt) ?? '周额度重置时间未知' : quotaMessage}
    </p>;
  }
  if (provider.auth_mode === 'grok') return <GrokAllowancePage allowances={allowances} provider={provider} providers={providers} isAdmin={isAdmin} />;
  if (provider.auth_mode === 'gemini') return <p role="status">Gemini 订阅已登录。额度由 Google 账号决定，这里不显示钱包余额。</p>;
  if (provider.auth_mode !== 'api') return <p role="status">等待确认认证方式。</p>;
  if (!isAdmin) return <p>API 余额与用量仅管理员可查看。</p>;

  const group = provider.balance_group;
  if (!group) return <CodexEngineBalancePage id={provider.id} name={provider.name} />;

  const members = providers.filter(option => option.auth_mode === 'api' && option.balance_group === group);
  return <CodexEngineBalanceGroupPage group={group} provider={provider} members={members} />;
}

function GrokAllowancePage({provider, providers, isAdmin, allowances}: {
  allowances: Map<string, UseQueryResult<GrokAllowanceResponse>>;
  provider: CodexEnvironment; providers: CodexEnvironment[]; isAdmin: boolean;
}) {
  const members = providers.filter(item => item.auth_mode === 'grok' && provider.balance_group && item.balance_group === provider.balance_group);
  const selected = members.length ? members : [provider];
  const queries = selected.map(item => allowances.get(item.id));
  const value = (query: UseQueryResult<GrokAllowanceResponse> | undefined) => {
    const allowance = query?.data?.allowance;
    if (!allowance) return query?.isPending ? '读取中…' : '暂不可用';
    const stale = query.isError || allowance.resetsAt * 1000 <= estimatedServerNow();
    return allowance.remainingPercent + '%' + (stale ? ' · 已过期' : '');
  };
  if (!isAdmin) return <p role="status">{selected.map(entry => entry.name).join('、')} · 每周剩余 {value(queries[0])}</p>;
  return <CodexEngineBalanceGroupPage group={provider.balance_group ?? provider.id} provider={provider} members={selected}
    allowance={selected.map((_, index) => value(queries[index])).join('、')} />;
}

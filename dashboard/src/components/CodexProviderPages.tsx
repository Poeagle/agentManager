import type {UseQueryResult} from '@tanstack/react-query';
import type {AgentQuotaResponse, CodexEnvironment, GrokAllowanceResponse} from '../lib/api';
import {formatDisplayTimestamp} from '../lib/display-clock';
import {AnalysisButton} from './RequestInsights';
import {SubscriptionManagement} from './SubscriptionManagement';
import {CodexEngineBalanceGroupPage, CodexEngineBalancePage} from './CodexEngineBalance';

export function AccountQuotaTime({checkedAt}: {checkedAt?:string|null}) {
  if (!checkedAt || !Number.isFinite(Date.parse(checkedAt))) return null;
  const timestamp = formatDisplayTimestamp(checkedAt);
  return <time className="whitespace-nowrap text-[var(--text-secondary)]" dateTime={checkedAt}
    title={'额度采集完成时间 · ' + timestamp}>{timestamp.slice(5)}</time>;
}

export function CodexProviderPage({provider, providers, quotaQuery, allowance}: {
  provider: CodexEnvironment;
  providers: CodexEnvironment[];
  allowance?: UseQueryResult<GrokAllowanceResponse>;
  quotaQuery?: UseQueryResult<AgentQuotaResponse>;
}) {
  if (provider.auth_mode === 'account') {
    return <SubscriptionManagement id={provider.id} name={provider.name} quotaQuery={quotaQuery} />;
  }
  if (provider.auth_mode === 'grok') return <SubscriptionManagement id={provider.id} name={provider.name} supportsResetCards={false} quotaQuery={allowance} />;
  if (provider.auth_mode === 'gemini') return <div className="ci-toolbar"><AnalysisButton scope="platform" account={provider.id} name={provider.name}/><p role="status">Gemini 订阅已登录。额度由 Google 账号决定，这里不显示钱包余额。</p></div>;
  if (provider.auth_mode !== 'api') return <p role="status">等待确认认证方式。</p>;

  const group = provider.balance_group;
  if (!group) return <CodexEngineBalancePage id={provider.id} name={provider.name} upstream_name={provider.upstream_name} />;

  const members = providers.filter(option => option.auth_mode === 'api' && option.balance_group === group);
  return <CodexEngineBalanceGroupPage group={group} provider={provider} members={members} />;
}

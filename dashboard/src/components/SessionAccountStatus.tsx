import { useQueryClient } from '@tanstack/react-query';
import { agentNativeId, sessionAgent } from '../lib/agents';
import type { AuthStatus, Session } from '../lib/api';
import { AccountQuotaTime, codexProviderPlan, codexProviderStatus, useCodexProviderStatuses } from './CodexProviderPages';

function engineId(session: Session) {
  if (sessionAgent(session).id !== 'codex') return undefined;
  if (!session.agent_environment_id && !session.agent_account_label && !agentNativeId(session)) return undefined;
  return session.agent_environment_id || 'native';
}

export function useSessionAccountStatuses(sessions: readonly Session[]) {
  const ids = new Set(sessions.map(engineId).filter(id => id !== undefined));
  const isAdmin = useQueryClient().getQueryData<AuthStatus>(['auth-status'])?.user?.role === 'admin';
  const {providers, quotas, balances} = useCodexProviderStatuses(isAdmin, ids);
  return new Map(providers.map(provider => {
    const quota = quotas.get(provider.id);
    const balance = balances.get(provider.id);
    const status = codexProviderStatus(provider.name, quota, balance);
    const currency = balance?.data?.currency;
    const unit = currency === 'USD' || currency === 'CNY' ? ' ' + currency : '';
    const value = balance && status.value ? '余额 ' + status.value + unit : status.value;
    return [provider.id, {
      ...status, value, name:provider.name, plan:codexProviderPlan(provider, quota?.data?.quota),
    }] as const;
  }));
}

export function SessionAccountStatus({session, statuses}: {
  session: Session;
  statuses: ReturnType<typeof useSessionAccountStatuses>;
}) {
  const status = statuses.get(engineId(session) ?? '');
  const name = session.agent_account_label ?? status?.name;
  if (!name) return null;
  return <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 text-[11px] tabular-nums"
    title={status?.title ?? name}>
    <span className="truncate font-medium">{name}</span>
    {status?.plan && <span className="daily-usage-account-type">{status.plan}</span>}
    {status?.value && <span className="whitespace-nowrap font-medium" style={{color:status.color}}>({status.value})</span>}
    <AccountQuotaTime checkedAt={status?.checkedAt} />
  </span>;
}

export function ActiveSessionAccountStatus({session}: {session:Session}) {
  const statuses = useSessionAccountStatuses([session]);
  return <SessionAccountStatus session={session} statuses={statuses} />;
}

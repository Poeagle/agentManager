import {PhoneAccountButton, type PhoneAccountReport} from './PhoneUsage';
import {useContext} from 'react';
import {createPortal} from 'react-dom';
import {PhoneAccountHost} from '../lib/phone-workspace';
import { skipToken, useQuery } from '@tanstack/react-query';
import { agentNativeId, sessionAgent } from '../lib/agents';
import type { AuthStatus, MyPermissions, Session } from '../lib/api';
import { hasPermission } from '../lib/permissions';
import { codexAccountStatusOptions } from './codex-account-status';
import { useClaudeSessionStatus } from './ClaudeProviderDialog';
import { AccountQuotaTime, codexProviderPlan, codexProviderStatus, grokStatus, useCodexProviderStatuses } from './CodexProviderPages';

type AccountStatus = {
  name: string;
  title: string;
  plan?: string;
  value?: string;
  color?: string;
  checkedAt?: string | null;
};

function SubscriptionCredits({id}: {id:string}) {
  const permissions = useQuery<MyPermissions>({queryKey:['rbac-me'], queryFn:skipToken});
  const allowed = !permissions.isError && hasPermission(permissions.data, 'agent_api');
  const {data, isError} = useQuery({...codexAccountStatusOptions(id), enabled:allowed});
  if (!allowed || isError || data?.stale || data?.pending || data?.error || data?.usageCredits?.unlimited) return null;
  const balance = Number(data?.usageCredits?.balance);
  if (!Number.isFinite(balance) || balance <= 0) return null;
  return <span className="whitespace-nowrap" title="剩余 Credits">{balance < 0.01 ? '<0.01' : balance.toFixed(2)} Credits</span>;
}

function CodexAccount({session, isAdmin}: {session:Session; isAdmin:boolean}) {
  const id = session.agent_environment_id || 'native';
  const {query, providers, quotas, balances, grokAllowances} = useCodexProviderStatuses(isAdmin, new Set([id]));
  const provider = providers[0];
  if (!provider) return <SessionAccountStatus session={session} />;
  const quota = quotas.get(id);
  const balance = balances.get(id);
  const allowance = grokAllowances.get(id);
  const status = provider.auth_mode === 'grok'
    ? grokStatus(provider.name, allowance)
    : provider.auth_mode === 'gemini'
      ? {title: provider.name + ' · Gemini 订阅', value: '订阅'}
      : codexProviderStatus(provider.name, quota, balance);
  const value = provider.auth_mode === 'grok'
    ? (status.value ?? (allowance?.isPending ? '…' : '暂不可用'))
    : provider.auth_mode === 'gemini'
      ? '订阅'
      : balance ? '余额 ' + (status.value ?? (balance.isPending ? '…' : '暂不可用')) : status.value;
  return <SessionAccountStatus session={session} report={{
    id,mode:provider.auth_mode==='account'?'quota':'balance',path:'/codex/environments/'+encodeURIComponent(id)+'/insights',
  }} status={{
    ...status, value, name:provider.name, plan:codexProviderPlan(provider, quota?.data?.quota),
  }}>
    {isAdmin && !query.isError && provider.auth_mode === 'account' && provider.kind !== 'provider' &&
      <SubscriptionCredits id={id} />}
  </SessionAccountStatus>;
}

function ClaudeAccount({session, id}: {session:Session; id:string}) {
  const status = useClaudeSessionStatus(id);
  return <SessionAccountStatus session={session} status={status} report={{
    id,mode:'provider',path:'/claude/environments/'+encodeURIComponent(id)+'/insights',
  }} />;
}

function SessionAccountStatus({session, status, report, children}: {session:Session; report?:PhoneAccountReport; status?:AccountStatus; children?:React.ReactNode}) {
  const host = useContext(PhoneAccountHost);
  const auth=useQuery<AuthStatus>({queryKey:['auth-status'],queryFn:skipToken});
  if (host) {
    const amount = status?.value?.replace(/^余额 /, '');
    const user=auth.data?.user;
    if (!amount || amount === '订阅' || !user || !report) return null;
    return createPortal(<PhoneAccountButton key={report.path} amount={amount} color={status?.color}
      account={report} userId={user.id} isAdmin={user.role==='admin'} />,host);
  }
  const name = session.agent_account_label || status?.name;
  if (!name) return null;
  return <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 text-[11px] tabular-nums"
    title={status?.title ?? name}>
    <span className="truncate font-medium">{name}</span>
    {status?.plan && <span className="daily-usage-account-type">{status.plan}</span>}
    {status?.value && <span className="whitespace-nowrap font-medium" style={{color:status.color}}>({status.value})</span>}
    {children}
    <AccountQuotaTime checkedAt={status?.checkedAt} />
  </span>;
}

export function ActiveSessionAccountStatus({session}: {session:Session}) {
  const auth = useQuery<AuthStatus>({queryKey:['auth-status'], queryFn:skipToken});
  const isAdmin = auth.data?.user?.role === 'admin';
  const agent = sessionAgent(session);
  const id = session.agent_environment_id;
  if (agent.id === 'claude' && isAdmin && id) return <ClaudeAccount session={session} id={id} />;
  if (agent.id === 'codex' && (id || session.agent_account_label || agentNativeId(session))) {
    return <CodexAccount session={session} isAdmin={isAdmin} />;
  }
  return <SessionAccountStatus session={session} />;
}

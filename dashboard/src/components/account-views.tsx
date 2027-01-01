import {metricText} from './metric-text';
import {metricColor} from '../lib/usage-color';
import {createElement} from 'react';
import {AccountRankingButton, type AccountReport} from './PhoneUsage';
import { skipToken, useQuery } from '@tanstack/react-query';
import { agentNativeId, sessionAgent, type AgentDescriptor } from '../lib/agents';
import type { AuthStatus, MyPermissions, Session } from '../lib/api';
import { hasPermission } from '../lib/permissions';
import { creditBalanceColor, codexAccountStatusOptions, useCyclePointAmount } from './codex-account-status';
import { useClaudeSessionStatus } from './claude-provider-status';
import { boundEnvironment, useCodexProviderList } from './provider-lists';
import { AccountQuotaTime } from './CodexProviderPages';
import { codexProviderPlan, codexProviderStatus, grokStatus, useCodexProviderStatuses } from './codex-provider-status';

type AccountStatus = {
  name: string;
  title: string;
  plan?: string;
  value?: string;
  color?: string;
  checkedAt?: string | null;
  pointAmount?: string;
};

function SubscriptionCredits({id}: {id:string}) {
  const {data, isError} = useQuery(codexAccountStatusOptions(id));
  if (isError || data?.stale || data?.pending || data?.error || data?.usageCredits?.unlimited) return null;
  const balance = Number(data?.usageCredits?.balance);
  if (!Number.isFinite(balance) || balance <= 0) return null;
  return <span className="whitespace-nowrap" title="剩余 Credits">{metricText(balance < 0.01 ? '<0.01' : balance.toFixed(2), creditBalanceColor(data))} Credits</span>;
}

function CodexAccount({session, phone, user, id:binding}: {id:string; session:Session; phone?:boolean; user:AuthStatus['user']}) {
  const isAdmin = user?.role === 'admin';
  const permissions = useQuery<MyPermissions>({queryKey:['rbac-me'], queryFn:skipToken});
  const {query, providers, quotas, balances, keyBalances, grokAllowances} = useCodexProviderStatuses(isAdmin, binding);
  const provider = providers[0];
  const id = provider?.id ?? binding;
  const quota = quotas.get(id);
  const allowance = grokAllowances.get(id);
  const weekly = allowance?.data?.allowance;
  const reading = weekly ? {...weekly, windowDurationMins:10080, planType:null} : quota?.data?.quota;
  const subscription = provider?.auth_mode === 'grok' || provider?.auth_mode === 'account' && provider.kind !== 'provider';
  const details = isAdmin && !permissions.isError && hasPermission(permissions.data, 'agent_api') &&
    !query.isError && subscription;
  const pointAmount = useCyclePointAmount(id, details && !quota?.isError && !allowance?.isError ? user.id : undefined, reading);
  if (!provider) return <SessionAccountStatus session={session} phone={phone} />;
  const balance = balances.get(id);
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
  return <SessionAccountStatus session={session} phone={phone} report={{
    walletFailed:keyBalances.get(id)?.isError,
    wallet:keyBalances.get(id)?.isError ? undefined : keyBalances.get(id)?.data,
    id,quota:reading,mode:subscription?'quota':'balance',path:'/codex/environments/'+encodeURIComponent(id)+'/insights',
  }} status={{
    ...status, value, pointAmount, name:provider.name, plan:codexProviderPlan(provider, quota?.data?.quota),
  }}>
    {!phone && details && provider.auth_mode === 'account' && <SubscriptionCredits id={id} />}
  </SessionAccountStatus>;
}

function ClaudeAccount({session, phone, id, user}: {session:Session; phone?:boolean; id:string; user:AuthStatus['user']}) {
  const status = useClaudeSessionStatus(id);
  const {query,enabled}=useCodexProviderList(!!status?.apiKeyId);
  const matches=status?.apiKeyId&&!query.isError
    ? enabled.filter(item=>item.api_key_id===status.apiKeyId && (status.reference || item.auth_mode==='api')) : [];
  const shared=matches.length===1?matches[0]:undefined;
  if (status?.reference) {
    return shared ? <CodexAccount id={shared.id} session={session} phone={phone} user={user}/>
      : <SessionAccountStatus session={session} phone={phone}/>;
  }
  return <SessionAccountStatus session={session} phone={phone} status={status} report={status?.apiKeyId&&query.isPending?undefined:shared?{
    walletFailed:status?.walletFailed,wallet:status?.keyWallet,id:shared.id,mode:'balance',path:'/codex/environments/'+encodeURIComponent(shared.id)+'/insights',
  }:{
    walletFailed:status?.walletFailed,wallet:status?.keyWallet,id,mode:'provider',path:'/claude/environments/'+encodeURIComponent(id)+'/insights',
  }} />;
}

function SessionAccountStatus({session, phone, status, report, children}: {session:Session; phone?:boolean; report?:AccountReport; status?:AccountStatus; children?:React.ReactNode}) {
  const auth=useQuery<AuthStatus>({queryKey:['auth-status'],queryFn:skipToken});
  const user=auth.data?.user;
  const access=useQuery<MyPermissions>({queryKey:['rbac-me'],queryFn:skipToken});
  const restricted=user?.role==='admin' && (access.isError || !hasPermission(access.data,'agent_api'));
  const name = phone ? status?.name || session.agent_account_label : session.agent_account_label || status?.name;
  const amount = status?.value?.replace(/^余额 /, '') ?? (report?.mode==='quota'?'—':undefined);
  const pointLabel = status?.pointAmount && '本轮每点额度预估 ' + status.pointAmount + ' USD';
  const point = status?.pointAmount && <span>{metricText(status.pointAmount, metricColor('amount',Number(status.pointAmount)))}</span>;
  const desktop = <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 text-ui-11 tabular-nums"
    title={[status?.title ?? name, pointLabel].filter(Boolean).join('\n')}>
    <span className="truncate font-medium">{name}</span>
    {status?.plan && <span className="daily-usage-account-type">{status.plan}</span>}
    {status?.value && <span className="whitespace-nowrap font-normal">({metricText(status.value, status.color)}{point && <> | {point}</>})</span>}
    {children}
    <AccountQuotaTime checkedAt={status?.checkedAt} />
  </span>;
  if (restricted || !name || !report || !user || !amount || amount==='订阅') return !phone && name ? desktop : null;
  return <AccountRankingButton key={JSON.stringify([report.path,report.mode,user.id,user.role])} name={name}
    amount={<>{metricText(amount==='暂不可用'?'—':amount,status?.color)}{point && <> ({point})</>}</>}
    amountLabel={pointLabel ? amount+'，'+pointLabel : amount}
    account={report} userId={user.id} isAdmin={user.role==='admin'}>{!phone && desktop}</AccountRankingButton>;
}

// Launch bindings are opaque and can differ from the account used for billing.
// Join the two authorized lists only by the shared source identifier.
function SharedAccount({session,phone,user}: {session:Session;phone?:boolean;user:AuthStatus['user']}) {
  const permissions=useQuery<MyPermissions>({queryKey:['rbac-me'],queryFn:skipToken});
  const projects=useQuery<{agents?:AgentDescriptor[]}>({queryKey:['projects'],queryFn:skipToken});
  const agent=sessionAgent(session);
  const binding=session.agent_environment_id;
  const choices=projects.data?.agents?.find(item=>item.id===agent.id)?.launch_providers;
  const choice=binding ? boundEnvironment(choices,binding) : undefined;
  const key=!permissions.isError && hasPermission(permissions.data,'agent_api') && !projects.isError && choice?.api_key_id;
  const {query,enabled}=useCodexProviderList(!!key);
  const matches=key && !query.isError ? enabled.filter(item=>item.api_key_id===key) : [];
  if (matches.length!==1) return <SessionAccountStatus session={session} phone={phone}/>;
  return <CodexAccount id={matches[0].id} session={session} phone={phone} user={user}/>;
}

type Props={session:Session;phone?:boolean;user:AuthStatus['user']};
function SharedStatus({session,phone,user}:Props){
  return session.agent_environment_id && user ? <SharedAccount session={session} phone={phone} user={user}/> : <SessionAccountStatus session={session} phone={phone}/>;
}
const views=new Map<string,React.ComponentType<Props>>([
  ['claude',props=>props.user?.role==='admin'&&props.session.agent_environment_id
    ? <ClaudeAccount {...props} id={props.session.agent_environment_id}/> : <SharedStatus {...props}/>],
  ['codex',props=>props.session.agent_environment_id||props.session.agent_account_label||agentNativeId(props.session)
    ? <CodexAccount {...props} id={props.session.agent_environment_id||'native'}/> : <SharedStatus {...props}/>],
]);
export function AccountView(props:Props){
  const View=views.get(sessionAgent(props.session).id)??SharedStatus;
  return createElement(View,props);
}

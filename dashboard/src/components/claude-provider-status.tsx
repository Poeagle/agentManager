import {metricColor} from '../lib/usage-color';
import {queryOptions, skipToken, useIsFetching, useQueries, useQuery, useQueryClient, type UseQueryResult} from '@tanstack/react-query';
import {RefreshCw} from 'lucide-react';
import {useEffect} from 'react';
import {fetchJSON, type CodexEngineBalance, type MyPermissions} from '../lib/api';
import {hasPermission} from '../lib/permissions';
import {formatWalletBalance} from './CodexEngineBalance';
import {boundEnvironment, useClaudeEnvironments, useClaudeProviderList} from './provider-lists';
import type {ProviderPage} from './ProviderDialog';
import {ClaudeReport} from './ClaudeReport';

const base = (id:string) => '/claude/environments/' + encodeURIComponent(id);
export type Wallet = Omit<CodexEngineBalance,'auth_mode'>&{stale?:boolean;lastSuccessAt?:string};

function walletOptions(id: string, refresh = false) {
  return queryOptions({
    queryKey: ['claude-balance', id],
    queryFn: ({signal}) => fetchJSON<Wallet>(base(id) + '/balance' + (refresh ? '?refresh=1' : ''), {signal}),
    retry: false,
    staleTime: refresh ? 0 : 30_000,
    refetchInterval: 30_000,
  });
}

function walletAmount(wallet?: UseQueryResult<Wallet>) {
  const data = wallet?.isError ? undefined : wallet?.data;
  if (data?.amount == null) return undefined;
  return formatWalletBalance(data.amount, undefined) + (data.stale ? ' · 过期' : '');
}

export function useClaudeSessionStatus(id: string) {
  const permissions = useQuery<MyPermissions>({queryKey:['rbac-me'], queryFn:skipToken});
  const allowed = !permissions.isError && hasPermission(permissions.data, 'agent_api');
  const environments = useClaudeEnvironments(allowed);
  const provider = allowed && !environments.isError ? boundEnvironment(environments.data?.environments.filter(item => item.enabled), id) : undefined;
  const direct = provider?.id === id && provider.can_control && provider.kind === 'provider';
  const wallet = useQuery({...walletOptions(id), enabled: !!direct});
  if (!provider) return undefined;
  if (!direct || wallet.data?.status === 'unsupported') {
    return {reference: true, apiKeyId: provider.api_key_id} as const;
  }
  const amount = walletAmount(wallet);
  return {
    name: provider.name,
    apiKeyId: provider.api_key_id,
    walletFailed:wallet.isError,
    keyWallet: wallet.isError ? undefined : wallet.data,
    plan: 'API',
    value: '余额 ' + (amount ?? (wallet.isPending ? '…' : !wallet.isError && wallet.data?.status==='available' ? '未提供' : '暂不可用')),
    color: amount ? metricColor('balance',wallet.data?.amount) : undefined,
    checkedAt: amount ? wallet.data?.checkedAt : undefined,
    title: provider.name + ' · API 余额',
  };
}

export function useMessagePages(list: ReturnType<typeof useClaudeProviderList>, isAdmin: boolean,
  canReadAgents: boolean, canReadSettings: boolean): ProviderPage[] {
  const client = useQueryClient();
  const {rows, state, management, environments} = list;
  const auth = state?.authentication;
  const reports = isAdmin && canReadAgents;
  useEffect(()=>{
    if(!reports||environments.isError){
      client.removeQueries({queryKey:['claude-balance']});
      client.removeQueries({queryKey:['claude-insights']});
    }
  },[reports,environments.isError,client]);
  const balances = useQueries({queries: reports ? rows.map(({id}) => walletOptions(id)) : []});
  const wallets = new Map(rows.map(({id},index)=>[id,balances[index]]));
  const readingUsage = useIsFetching({queryKey:['claude-insights']});
  const loading = management.isFetching || environments.isFetching || readingUsage>0;
  function refresh(id?:string) {
    if (canReadSettings) void management.refetch();
    if (canReadAgents) void environments.refetch();
    if (reports&&id) {
      void client.prefetchQuery(walletOptions(id, true));
      void client.invalidateQueries({queryKey:['claude-insights',id]});
    }
  }
  const refreshButton=(id?:string)=><button type="button" className="ml-auto p-1" title="刷新 Claude 状态" aria-label="刷新 Claude 状态" disabled={loading||!!wallets.get(id??'')?.isFetching} onClick={()=>refresh(id)}>
    <RefreshCw size={15} className={loading?'animate-spin':''}/>
  </button>;
  const summary = (selected:typeof rows[number]|undefined) => <div className="ci-observation ci-provider-summary">
    {selected?.provider?.defaultModel && <span>默认模型 {selected.provider.defaultModel}</span>}
    {selected?.provider && <span>{selected.provider.status==='ready'?'已配置':selected.provider.statusText}</span>}
    {state?.installation && <span>CLI {state.installation.version || (state.installation.status==='unavailable'?'未安装':'版本未知')}</span>}
    {auth && <span>{auth.status==='authenticated'
      ? auth.method==='oauth_token'?'Claude Code 原生账号已登录 · 周额度未知':'原生认证已配置'
      : auth.status==='missing'?'原生账号未登录':'原生认证状态未知'}</span>}
    {canReadAgents && canReadSettings && management.isError && <span role="alert">读取 Claude Code 配置失败</span>}
    {(!reports||!selected)&&refreshButton(selected?.id)}
  </div>;
  return rows.map(row => {
    const {id,name} = row;
    const environment = environments.data?.environments.find(item => item.id === id);
    const displayName = name;
    const wallet = wallets.get(id);
    const url=row.provider?.fields?.find(field=>field.key==='baseUrl')?.value;
    return {id, name, upstreamName:environment?.upstream_name, keyName:environment?.key_name, origin:wallet?.data?.origin??(typeof url==='string'?url:undefined), account:wallet?.data?.accountName, summary:summary(row), status:{title:displayName, value:walletAmount(wallet),color:wallet?.isError?undefined:metricColor('balance',wallet?.data?.amount)},
      content: wallet ? <ClaudeReport id={id} url={base(id)+'/insights'} name={displayName} wallet={wallet} actions={refreshButton(id)}/>
        : <p className="ci-observation">余额与用量仅管理员可查看。</p>};
  });
}

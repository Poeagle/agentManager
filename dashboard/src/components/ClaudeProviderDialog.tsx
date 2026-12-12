import {useIsFetching, useQueries, useQuery, useQueryClient, type UseQueryResult} from '@tanstack/react-query';
import {RefreshCw} from 'lucide-react';
import {api, fetchJSON, type CodexEngineBalance} from '../lib/api';
import type {AgentDescriptor} from '../lib/agents';
import {balanceError, formatWalletBalance, ProviderUrl} from './CodexEngineBalance';
import {ProviderDialog} from './ProviderDialog';
import {useProviderUsage} from './ProviderUsageReport';
import {TableFrame} from './table/DataTable';

const base = (id:string) => '/claude/environments/' + encodeURIComponent(id);
type Wallet = Omit<CodexEngineBalance,'auth_mode'>;

function ClaudeReport({id,name,wallet}: {id:string;name:string;wallet:UseQueryResult<Wallet>}) {
  const report = useProviderUsage(['claude-insights',id], base(id)+'/insights', true, {numericOnly:true, live:true});
  const data = wallet.isError ? undefined : wallet.data;
  const status = wallet.isPending ? '读取中…' : wallet.isError ? '读取失败'
    : data?.error ? balanceError(data.error) : data?.status==='available' ? '有效' : '未确认';
  return <div className="codex-insights">
    <section className="ci-section ci-api-overview">
      <TableFrame label="Provider 钱包与实际扣费" className="ci-table-scroll" tableClassName="ci-table"
        style={{minWidth:850}} header={<><th>Provider</th><th>URL</th><th>钱包余额</th><th>今日实际扣费</th><th>今日预估费用</th><th>Key 状态</th><th>读取时间</th></>}>
        <tr>
          <td>{name}</td><td><ProviderUrl value={data?.origin}/></td>
          <td>{wallet.isPending ? '读取中…' : formatWalletBalance(data?.amount,undefined)}</td>
          <td>{formatWalletBalance(data?.todayActualCost,undefined)}</td>
          <td>{report.estimate}</td>
          <td>{status}</td>
          <td>{data?.checkedAt ? new Date(data.checkedAt).toLocaleString() : '未提供'}</td>
        </tr>
      </TableFrame>
    </section>
    {report.tableContent()}
  </div>;
}

export function ClaudeProviderDialog({agent,isAdmin,canReadAgents,canReadSettings,onClose}: {
  agent:AgentDescriptor; isAdmin:boolean; canReadAgents:boolean; canReadSettings:boolean; onClose:()=>void;
}) {
  const client = useQueryClient();
  const management = useQuery({
    queryKey:['agent-management','claude'], queryFn:()=>api.agentManagement.get('claude'),
    enabled:canReadSettings, retry:false,
  });
  const environments = useQuery({
    queryKey:['claude-environments'], queryFn:api.claudeEnvironments.list,
    enabled:canReadAgents, retry:false,
  });
  const state = canReadSettings && !management.isError ? management.data?.state : undefined;
  const auth = state?.authentication;
  const providers = state?.providers?.filter(item=>item.enabled) ?? [];
  const rows = canReadAgents ? (environments.isError ? [] : environments.data?.environments ?? [])
    .filter(item=>item.enabled && item.can_control)
    .map(item=>({id:item.id,name:item.name,provider:providers.find(p=>p.id===item.provider)}))
    : providers.map(provider=>({id:provider.id,name:provider.name,provider}));
  const reports = isAdmin && canReadAgents;
  const balances = useQueries({queries: reports ? rows.map(({id})=>({
    queryKey:['claude-balance',id],queryFn:({signal}:{signal:AbortSignal})=>fetchJSON<Wallet>(base(id)+'/balance',{signal}),
    retry:false,staleTime:300_000,refetchInterval:300_000,
  })) : []});
  const wallets = new Map(rows.map(({id},index)=>[id,balances[index]]));
  const readingUsage = useIsFetching({queryKey:['claude-insights']});
  const loading = management.isFetching || environments.isFetching || balances.some(wallet=>wallet.isFetching) || readingUsage>0;
  function refresh() {
    if (canReadSettings) void management.refetch();
    if (canReadAgents) void environments.refetch();
    if (reports) {
      void client.invalidateQueries({queryKey:['claude-balance']});
      void client.invalidateQueries({queryKey:['claude-insights']});
    }
  }
  const summary = (selected:typeof rows[number]|undefined) => <div className="ci-observation ci-provider-summary">
    {selected?.provider?.defaultModel && <span>默认模型 {selected.provider.defaultModel}</span>}
    {selected?.provider && <span>{selected.provider.status==='ready'?'已配置':selected.provider.statusText}</span>}
    {state?.installation && <span>CLI {state.installation.version || (state.installation.status==='unavailable'?'未安装':'版本未知')}</span>}
    {auth && <span>{auth.status==='authenticated'
      ? auth.method==='oauth_token'?'Claude Code 原生账号已登录 · 周额度未知':'原生认证已配置'
      : auth.status==='missing'?'原生账号未登录':'原生认证状态未知'}</span>}
    {canReadAgents && canReadSettings && management.isError && <span role="alert">读取 Claude Code 配置失败</span>}
    <button type="button" className="ml-auto p-1" title="刷新 Claude 状态" aria-label="刷新 Claude 状态" disabled={loading} onClick={refresh}>
      <RefreshCw size={15} className={loading?'animate-spin':''}/>
    </button>
  </div>;
  return <ProviderDialog agent={agent} providers={rows} query={canReadAgents ? environments : management}
    onClose={onClose} summary={summary} statusFor={({id,name})=>{
      const wallet = wallets.get(id);
      const amount = wallet?.isError ? undefined : wallet?.data?.amount;
      return {title:name, value:amount == null ? undefined : formatWalletBalance(amount,undefined)};
    }} renderPage={({id,name})=>{
      const wallet = wallets.get(id);
      return wallet ? <ClaudeReport id={id} name={name} wallet={wallet}/> : <p className="ci-observation">余额与用量仅管理员可查看。</p>;
    }}/>;
}

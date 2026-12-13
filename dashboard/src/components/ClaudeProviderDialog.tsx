import {useIsFetching, useQueries, useQuery, useQueryClient, type UseQueryResult} from '@tanstack/react-query';
import {RefreshCw} from 'lucide-react';
import {useEffect,useRef,type ReactNode} from 'react';
import {api, fetchJSON, type CodexEngineBalance} from '../lib/api';
import type {AgentDescriptor} from '../lib/agents';
import {balanceError, formatWalletBalance, ProviderUrl} from './CodexEngineBalance';
import {ProviderDialog} from './ProviderDialog';
import {useProviderUsage} from './ProviderUsageReport';
import {TableFrame} from './table/DataTable';

const base = (id:string) => '/claude/environments/' + encodeURIComponent(id);
type Wallet = Omit<CodexEngineBalance,'auth_mode'>&{stale?:boolean;lastSuccessAt?:string};

function ClaudeReport({id,name,wallet,actions}: {id:string;name:string;wallet:UseQueryResult<Wallet>;actions:ReactNode}) {
  const report = useProviderUsage(['claude-insights',id], base(id)+'/insights', true, {numericOnly:true, live:true});
  const data = wallet.isError ? undefined : wallet.data;
  const status = wallet.isPending ? '读取中…' : wallet.isError ? '读取失败'
    : data?.stale ? '过期 · 上次成功值' : data?.error ? balanceError(data.error) : data?.status==='available' ? '有效' : '未确认';
  return <div className="codex-insights ci-claude-report">
    <section className="ci-section ci-api-overview">
      <TableFrame label="Provider 钱包与实际扣费" className="ci-table-scroll" tableClassName="ci-table"
        style={{minWidth:750}} header={<><th>钱包余额</th><th>今日实际扣费</th><th>今日预估费用</th><th>Key 状态</th><th>读取时间</th><th>URL</th><th>Provider</th></>}>
        <tr>
          <td>{wallet.isPending ? '读取中…' : formatWalletBalance(data?.amount,undefined)}</td>
          <td>{formatWalletBalance(data?.todayActualCost,undefined)}</td>
          <td>{report.estimate}</td>
          <td>{status}</td>
          <td>{data?.checkedAt ? new Date(data.checkedAt).toLocaleString() : '未提供'}</td>
          <td><ProviderUrl value={data?.origin}/></td><td>{name}</td>
        </tr>
      </TableFrame>
    </section>
    {report.tableContent({actions})}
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
  const manual=useRef('');
  useEffect(()=>{
    if(!reports||environments.isError){
      client.removeQueries({queryKey:['claude-balance']});
      client.removeQueries({queryKey:['claude-insights']});
    }
  },[reports,environments.isError,client]);
  const balances = useQueries({queries: reports ? rows.map(({id})=>({
    queryKey:['claude-balance',id],queryFn:({signal}:{signal:AbortSignal})=>{
      const refresh=manual.current===id;
      if(refresh)manual.current='';
      return fetchJSON<Wallet>(base(id)+'/balance'+(refresh?'?refresh=1':''),{signal});
    },retry:false,staleTime:60_000,refetchInterval:300_000,
  })) : []});
  const wallets = new Map(rows.map(({id},index)=>[id,balances[index]]));
  const readingUsage = useIsFetching({queryKey:['claude-insights']});
  const loading = management.isFetching || environments.isFetching || readingUsage>0;
  function refresh(id?:string) {
    if (canReadSettings) void management.refetch();
    if (canReadAgents) void environments.refetch();
    if (reports&&id) {
      manual.current=id;
      void client.invalidateQueries({queryKey:['claude-balance',id]});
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
  return <ProviderDialog agent={agent} providers={rows} query={canReadAgents ? environments : management}
    onClose={onClose} summary={summary} statusFor={({id,name})=>{
      const wallet = wallets.get(id);
      const amount = wallet?.isError ? undefined : wallet?.data?.amount;
      return {title:name, value:amount == null ? undefined : formatWalletBalance(amount,undefined)+(wallet?.data?.stale?' · 过期':'')};
    }} renderPage={({id,name})=>{
      const wallet = wallets.get(id);
      return wallet ? <ClaudeReport id={id} name={name} wallet={wallet} actions={refreshButton(id)}/> : <p className="ci-observation">余额与用量仅管理员可查看。</p>;
    }}/>;
}

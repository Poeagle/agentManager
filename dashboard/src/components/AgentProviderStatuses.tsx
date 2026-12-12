import {useState, type ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import {ChevronDown, RefreshCw} from 'lucide-react';
import {api} from '../lib/api';
import {builtinAgentDescriptors, type AgentDescriptor} from '../lib/agents';
import {AgentQuotaIndicator} from './AgentQuotaIndicator';
import {CodexProviderDialog} from './CodexProviderPages';
import {Dialog} from './Dialog';

function AgentStatusEntry({label, children, showChevron = true}: {
  label: string;
  children: ReactNode | ((onClose: () => void) => ReactNode);
  showChevron?: boolean;
}) {
  const [open, setOpen] = useState(false);

  const close = () => setOpen(false);

  return <>
    <button type="button" className={`workspace-header-button workspace-header-chip border font-medium${showChevron ? "" : " workspace-codex-status"}`}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      {label}{showChevron && <ChevronDown size={12} aria-hidden="true"/>}
    </button>
    {open && (typeof children === 'function' ? children(close)
      : <Dialog title={label} appearance="manager" onClose={close}>{children}</Dialog>)}
  </>;
}

function ClaudeStatus({canReadAgents, canReadSettings}: {canReadAgents:boolean; canReadSettings:boolean}) {
  const management = useQuery({
    queryKey: ['agent-management', 'claude'], queryFn: () => api.agentManagement.get('claude'),
    enabled:canReadSettings, retry:false,
  });
  const environments = useQuery({
    queryKey:['claude-environments'], queryFn:()=>api.claudeEnvironments.list(),
    enabled:canReadAgents, retry:false,
  });
  const state = canReadSettings && !management.isError ? management.data?.state : undefined;
  const auth = state?.authentication;
  const providers = state?.providers?.filter(item=>item.enabled) ?? [];
  const rows = canReadAgents ? environments.data?.environments.filter(item=>item.enabled && item.can_control).map(item=>{
    const provider = providers.find(p=>p.id===item.provider);
    return {id:item.id,name:item.name,provider};
  }) : providers.map(provider=>({id:provider.id,name:provider.name,provider}));
  const loading = management.isFetching || environments.isFetching;
  function refresh() {
    if (canReadSettings) void management.refetch();
    if (canReadAgents) void environments.refetch();
  }
  return <div className="space-y-3 text-sm">
    <div className="flex items-center gap-2">
      <strong>Claude Code</strong>
      {state?.installation && <span>CLI {state.installation.version || (state.installation.status==='unavailable'?'未安装':'版本未知')}</span>}
      <button type="button" className="ml-auto p-1" title="刷新 Claude 状态" aria-label="刷新 Claude 状态" disabled={loading} onClick={refresh}>
        <RefreshCw size={15} className={loading?'animate-spin':''}/>
      </button>
    </div>
    {auth && <p className="text-xs">{auth.status==='authenticated'
      ? auth.method==='oauth_token'?'Claude Code 原生账号已登录 · 周额度未知':'原生认证已配置'
      : auth.status==='missing'?'原生账号未登录':'原生认证状态未知'}</p>}
    {canReadSettings && management.isError && <p role="alert">读取 Claude Code 配置失败</p>}
    {canReadAgents && environments.isError ? <p role="alert">读取 Claude 运行环境失败</p> :
      !rows && loading ? <p role="status">正在读取运行环境…</p> :
      rows?.length ? <ul aria-label="Claude Code 运行环境" className="divide-y divide-[var(--border)]">
        {rows.map(({id,name,provider})=><li key={id} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2 [overflow-wrap:anywhere]">
          <strong className="min-w-0">{name}</strong>
          {provider?.defaultModel && <span className="min-w-0 text-xs text-[var(--text-muted)]">{provider.defaultModel}</span>}
          <span className="ml-auto text-xs">{provider ? provider.status==='ready'?'已配置':provider.statusText : '已启用'}</span>
        </li>)}
      </ul> : !management.isError && <p>暂无可用运行环境</p>}
  </div>;
}

export function AgentProviderStatuses({agents, isAdmin = false, canReadSettings = false, canReadAgents = false}: {
  agents?: AgentDescriptor[];
  isAdmin?: boolean;
  canReadSettings?: boolean;
  canReadAgents?: boolean;
}) {
  return <>{(agents ?? builtinAgentDescriptors()).map(agent => {
    if (agent.capabilities.quota) {
      return agent.id === 'codex'
        ? <AgentStatusEntry key={agent.id} label={agent.label} showChevron={false}>
            {onClose => <CodexProviderDialog agent={agent} isAdmin={isAdmin} onClose={onClose} />}
          </AgentStatusEntry>
        : <AgentStatusEntry key={agent.id} label={agent.label}>
            <AgentQuotaIndicator agent={agent} />
          </AgentStatusEntry>;
    }
    if (agent.id === 'claude' && (canReadSettings || canReadAgents)) return <AgentStatusEntry key={agent.id} label={agent.label}>
      <ClaudeStatus canReadSettings={canReadSettings} canReadAgents={canReadAgents}/>
    </AgentStatusEntry>;
    return null;
  })}</>;
}

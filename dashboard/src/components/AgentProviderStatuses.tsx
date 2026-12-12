import {useState, type ReactNode} from 'react';
import {useQuery} from '@tanstack/react-query';
import {ChevronDown} from 'lucide-react';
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

function ClaudeStatusEntry({agent}: {agent: AgentDescriptor}) {
  const query = useQuery({
    queryKey: ['agent-management', agent.id],
    queryFn: () => api.agentManagement.get(agent.id),
    select: result => result.state.authentication,
    refetchInterval: 300_000,
    staleTime: 300_000,
    retry: false,
  });
  if (query.data?.status !== 'authenticated' || query.data.method !== 'oauth_token') return null;

  return <AgentStatusEntry label={agent.label}>
    <p className="text-xs">Claude Code 原生账号已登录，周额度暂无可用记录。</p>
  </AgentStatusEntry>;
}

export function AgentProviderStatuses({agents, isAdmin = false, canReadSettings = false}: {
  agents?: AgentDescriptor[];
  isAdmin?: boolean;
  canReadSettings?: boolean;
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
    if (agent.id === 'claude' && canReadSettings) return <ClaudeStatusEntry key={agent.id} agent={agent} />;
    return null;
  })}</>;
}

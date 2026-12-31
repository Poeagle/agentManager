import {ChevronRight} from 'lucide-react';
import {useState, type ReactNode} from 'react';
import {environmentSelector,builtinAgentDescriptors, type AgentDescriptor} from '../lib/agents';
import {AgentQuotaIndicator} from './AgentQuotaIndicator';
import {AgentIcon} from './AgentIcon';
import {ClaudeProviderDialog} from './ClaudeProviderDialog';
import {CodexProviderDialog} from './CodexProviderPages';
import {useClaudeProviderList, useCodexProviderList} from './provider-lists';
import {Dialog} from './Dialog';

function AgentStatusEntry({agent, children, phone}: {
  agent: AgentDescriptor;
  phone?: boolean;
  children: (onClose: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className={phone ? undefined : "workspace-header-button workspace-header-chip workspace-provider-status font-medium"}
      aria-label={phone ? agent.label + ' 用量' : agent.label} title={agent.label} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <AgentIcon session={{agent}} className={phone ? "h-5 w-5" : "h-3 w-3"}/>{phone && <>{agent.label} 用量<ChevronRight size={16}/></>}
    </button>
    {open && children(() => setOpen(false))}
  </>;
}

export function AgentProviderStatuses({agents, phone, isAdmin = false, canReadSettings = false, canReadAgents = false}: {
  agents?: AgentDescriptor[];
  phone?: boolean;
  isAdmin?: boolean;
  canReadSettings?: boolean;
  canReadAgents?: boolean;
}) {
  const catalog = agents ?? builtinAgentDescriptors();
  const hasClaude = catalog.some(agent => environmentSelector(agent) === 'provider');
  const codex = useCodexProviderList(canReadAgents && catalog.some(agent => environmentSelector(agent) === 'account' && agent.capabilities.quota));
  // Defer management details unless settings are the only source of visible providers.
  const claude = useClaudeProviderList(hasClaude && canReadAgents, hasClaude && !canReadAgents && canReadSettings);
  return <>{catalog.map(agent => {
    if (environmentSelector(agent) === 'provider') {
      if (!claude.rows.length) return null;
      return <AgentStatusEntry phone={phone} key={agent.id} agent={agent}>
        {onClose => <ClaudeProviderDialog {...{agent,isAdmin,canReadSettings,canReadAgents,onClose}} />}
      </AgentStatusEntry>;
    }
    if (!canReadAgents || !agent.capabilities.quota) return null;
    if (environmentSelector(agent) === 'account' ? !codex.enabled.length : !agent.launch_providers?.length) return null;
    return <AgentStatusEntry phone={phone} key={agent.id} agent={agent}>
      {onClose => environmentSelector(agent) === 'account'
        ? <CodexProviderDialog agent={agent} isAdmin={isAdmin} onClose={onClose} />
        : <Dialog title={agent.label} appearance="manager" onClose={onClose}><AgentQuotaIndicator agent={agent} /></Dialog>}
    </AgentStatusEntry>;
  })}</>;
}

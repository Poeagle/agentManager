import {useState, type ReactNode} from 'react';
import {builtinAgentDescriptors, type AgentDescriptor} from '../lib/agents';
import {AgentQuotaIndicator} from './AgentQuotaIndicator';
import {AgentIcon} from './AgentIcon';
import {ClaudeProviderDialog} from './ClaudeProviderDialog';
import {CodexProviderDialog} from './CodexProviderPages';
import {Dialog} from './Dialog';

function AgentStatusEntry({agent, children}: {
  agent: AgentDescriptor;
  children: (onClose: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="workspace-header-button workspace-header-chip workspace-provider-status font-medium"
      aria-label={agent.label} title={agent.label} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>
      <AgentIcon session={{agent}} className="h-3 w-3"/>
    </button>
    {open && children(() => setOpen(false))}
  </>;
}

export function AgentProviderStatuses({agents, isAdmin = false, canReadSettings = false, canReadAgents = false}: {
  agents?: AgentDescriptor[];
  isAdmin?: boolean;
  canReadSettings?: boolean;
  canReadAgents?: boolean;
}) {
  return <>{(agents ?? builtinAgentDescriptors()).map(agent => {
    if (agent.id === 'claude' && (canReadSettings || canReadAgents)) return <AgentStatusEntry key={agent.id} agent={agent}>
      {onClose => <ClaudeProviderDialog {...{agent,isAdmin,canReadSettings,canReadAgents,onClose}} />}
    </AgentStatusEntry>;
    if (!agent.capabilities.quota) return null;
    return <AgentStatusEntry key={agent.id} agent={agent}>
      {onClose => agent.id === 'codex'
        ? <CodexProviderDialog agent={agent} isAdmin={isAdmin} onClose={onClose} />
        : <Dialog title={agent.label} appearance="manager" onClose={onClose}><AgentQuotaIndicator agent={agent} /></Dialog>}
    </AgentStatusEntry>;
  })}</>;
}

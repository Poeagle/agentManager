import {useState, type ReactNode} from 'react';
import {builtinAgentDescriptors, type AgentDescriptor} from '../lib/agents';
import {AgentQuotaIndicator} from './AgentQuotaIndicator';
import {ClaudeProviderDialog} from './ClaudeProviderDialog';
import {CodexProviderDialog} from './CodexProviderPages';
import {Dialog} from './Dialog';

function AgentStatusEntry({label, children}: {
  label: string;
  children: (onClose: () => void) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="workspace-header-button workspace-header-chip workspace-provider-status font-medium"
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>{label}</button>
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
    if (agent.id === 'claude' && (canReadSettings || canReadAgents)) return <AgentStatusEntry key={agent.id} label={agent.label}>
      {onClose => <ClaudeProviderDialog {...{agent,isAdmin,canReadSettings,canReadAgents,onClose}} />}
    </AgentStatusEntry>;
    if (!agent.capabilities.quota) return null;
    return <AgentStatusEntry key={agent.id} label={agent.label}>
      {onClose => agent.id === 'codex'
        ? <CodexProviderDialog agent={agent} isAdmin={isAdmin} onClose={onClose} />
        : <Dialog title={agent.label} appearance="manager" onClose={onClose}><AgentQuotaIndicator agent={agent} /></Dialog>}
    </AgentStatusEntry>;
  })}</>;
}

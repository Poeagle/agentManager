import {useState} from 'react';
import {builtinAgentDescriptors, type AgentDescriptor} from '../lib/agents';
import {ProviderDialog} from './ProviderDialog';
import {useUsagePages, useUsageSources, type UsageAccess} from './provider-status-views';

export function AgentProviderStatuses({agents, phone, isAdmin = false, canReadSettings = false, canReadAgents = false}:
  Partial<UsageAccess> & {agents?: AgentDescriptor[]; phone?: boolean; isAdmin?: boolean}) {
  const [open, setOpen] = useState(false);
  const sources = useUsageSources(agents ?? builtinAgentDescriptors(), {canReadAgents, canReadSettings}, open);
  if (!sources.available) {
    if (open) setOpen(false);
    return null;
  }
  return <>
    <button type="button" className={phone ? 'phone-provider-usage' : 'workspace-header-button workspace-header-chip workspace-provider-status font-medium'}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>Usage</button>
    {open && <UsageDialog sources={sources} isAdmin={isAdmin} onClose={() => setOpen(false)}/>}
  </>;
}

function UsageDialog({sources, isAdmin, onClose}: {
  sources: ReturnType<typeof useUsageSources>;
  isAdmin: boolean;
  onClose: () => void;
}) {
  const providers = useUsagePages(sources, isAdmin);
  return <ProviderDialog providers={providers} errors={sources.errors} onClose={onClose}/>;
}

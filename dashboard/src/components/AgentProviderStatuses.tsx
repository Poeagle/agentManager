import {useState} from 'react';
import {builtinAgentDescriptors, type AgentDescriptor} from '../lib/agents';
import {ProviderDialog} from './ProviderDialog';
import {useUsagePages, useUsageSources, type UsageAccess} from './provider-status-views';

type UsageProps = Partial<UsageAccess> & {agents?: AgentDescriptor[]; phone?: boolean};

export function AgentProviderStatuses({isAdmin, ...props}: UsageProps & {isAdmin?: boolean}) {
  return isAdmin ? <AdminUsage {...props}/> : null;
}

function AdminUsage({agents, phone, canReadSettings = false, canReadAgents = false}: UsageProps) {
  const [open, setOpen] = useState(false);
  const sources = useUsageSources(agents ?? builtinAgentDescriptors(), {canReadAgents, canReadSettings}, open);
  if (!sources.available) {
    if (open) setOpen(false);
    return null;
  }
  return <>
    <button type="button" className={phone ? 'phone-provider-usage' : 'workspace-header-button workspace-header-chip workspace-provider-status font-medium'}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>Usage</button>
    {open && <UsageDialog sources={sources} onClose={() => setOpen(false)}/>}
  </>;
}

function UsageDialog({sources, onClose}: {
  sources: ReturnType<typeof useUsageSources>;
  onClose: () => void;
}) {
  const providers = useUsagePages(sources);
  return <ProviderDialog providers={providers} errors={sources.errors} onClose={onClose}/>;
}

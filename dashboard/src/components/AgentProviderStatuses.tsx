import { RequestInsights } from './RequestInsights';
import {lazy, Suspense, useState} from 'react';
import {builtinAgentDescriptors, type AgentDescriptor} from '../lib/agents';
import {ProviderDialog} from './ProviderDialog';
import {useUsagePages, useUsageSources, type UsageAccess} from './provider-status-views';

const InternalForwardingUsage = lazy(() => import('./InternalForwardingUsage').then(module => ({default: module.InternalForwardingUsage})));

type UsageProps = Partial<UsageAccess> & {agents?: AgentDescriptor[]; phone?: boolean};

export function AgentProviderStatuses({isAdmin, ...props}: UsageProps & {isAdmin?: boolean}) {
  return isAdmin ? <AdminUsage {...props}/> : null;
}

function AdminUsage({agents, phone, canReadSettings = false, canReadAgents = false}: UsageProps) {
  const [open, setOpen] = useState(false);
  const [manage, setManage] = useState(false);
  const sources = useUsageSources(agents ?? builtinAgentDescriptors(), {canReadAgents, canReadSettings}, manage);
  if (!sources.available) {
    if (open) setOpen(false);
    if (manage) setManage(false);
    return null;
  }
  return <>
    <button type="button" className={phone ? 'phone-provider-usage' : 'workspace-header-button workspace-header-chip workspace-provider-status font-medium'}
      aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(true)}>Usage</button>
    {open && <RequestInsights key={String(canReadSettings)} scope={canReadSettings?'platform':'mine'}
      onManage={()=>setManage(true)} onClose={()=>{setManage(false);setOpen(false);}}/>}
    {open && manage && <UsageDialog canReadSettings={canReadSettings} sources={sources} onClose={() => setManage(false)}/>}
  </>;
}

function UsageDialog({sources, onClose, canReadSettings}: {
  canReadSettings: boolean;
  sources: ReturnType<typeof useUsageSources>;
  onClose: () => void;
}) {
  const providers: import('./ProviderDialog').ProviderPage[] = useUsagePages(sources);
  if (canReadSettings) providers.push({
    id: 'internal-forwarding', name: '内部转发',
    content: <Suspense fallback={<p role="status">正在加载…</p>}><InternalForwardingUsage/></Suspense>,
  });
  return <ProviderDialog providers={providers} errors={sources.errors} onClose={onClose}/>;
}

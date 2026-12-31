import {ChevronRight} from 'lucide-react';
import {useState, type ReactNode} from 'react';
import {type AgentDescriptor} from '../lib/agents';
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

type Props={agent:AgentDescriptor;phone?:boolean;isAdmin:boolean;canReadAgents:boolean;canReadSettings:boolean};
function MessagesStatus(props:Props){
  const {agent,phone,canReadAgents,canReadSettings}=props;
  const providers=useClaudeProviderList(canReadAgents,!canReadAgents&&canReadSettings);
  if(!providers.rows.length)return null;
  return <AgentStatusEntry agent={agent} phone={phone}>
    {onClose=><ClaudeProviderDialog {...props} onClose={onClose}/>}
  </AgentStatusEntry>;
}
function AccountStatus({agent,phone,canReadAgents,isAdmin}:Props){
  const enabled=canReadAgents&&agent.capabilities.quota;
  const providers=useCodexProviderList(enabled);
  if(!enabled||!providers.enabled.length)return null;
  return <AgentStatusEntry agent={agent} phone={phone}>
    {onClose=><CodexProviderDialog agent={agent} isAdmin={isAdmin} onClose={onClose}/>}
  </AgentStatusEntry>;
}
function QuotaStatus({agent,phone,canReadAgents}:Props){
  if(!canReadAgents||!agent.capabilities.quota||!agent.launch_providers?.length)return null;
  return <AgentStatusEntry phone={phone} agent={agent}>
    {onClose=><Dialog title={agent.label} appearance="manager" onClose={onClose}><AgentQuotaIndicator agent={agent}/></Dialog>}
  </AgentStatusEntry>;
}
const views=new Map([['codex',AccountStatus],['claude',MessagesStatus]]);
export function providerStatusView(agent:AgentDescriptor){
  return views.get(agent.id)??QuotaStatus;
}

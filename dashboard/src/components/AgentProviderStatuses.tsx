import {builtinAgentDescriptors,type AgentDescriptor} from '../lib/agents';
import {providerStatusView} from './provider-status-views';

export function AgentProviderStatuses({agents, phone, isAdmin = false, canReadSettings = false, canReadAgents = false}: {
  agents?: AgentDescriptor[];
  phone?: boolean;
  isAdmin?: boolean;
  canReadSettings?: boolean;
  canReadAgents?: boolean;
}) {
  const catalog = agents ?? builtinAgentDescriptors();
  return <>{catalog.map(agent=>{
    const View=providerStatusView(agent);
    return <View key={agent.id} {...{agent,phone,isAdmin,canReadSettings,canReadAgents}}/>;
  })}</>;
}

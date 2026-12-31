import {builtinAgentDescriptors} from '../lib/agents';
import type { Project, Session } from '../lib/api';

export function projectOpenModes(project: Project) {
  const access = project.tool_access === null || project.tool_access?.access_level === 'read' ? { can_session: false, can_terminal: false, session_clients: [] }
    : project.tool_access ?? { can_session: true, can_terminal: true, session_clients: (project.agent_catalog ?? builtinAgentDescriptors()).map(agent=>agent.id) };
  if (!access.can_session) return [];
  return (project.agent_catalog ?? builtinAgentDescriptors())
    .filter(agent => agent.capabilities.launch && access.session_clients.includes(agent.id))
    .map(agent => ({id: agent.id, label: agent.label, cli: agent.id}));
}

export function foregroundDefault(project?:Project) {
  if (!project) return;
  const allowed=projectOpenModes(project);
  const agent=(project.agent_catalog ?? builtinAgentDescriptors()).find(candidate=>
    candidate.idle_prepare && candidate.idle_default_environment && allowed.some(mode=>mode.id===candidate.id));
  if (agent?.idle_default_environment) return {engine:agent.id,environment:agent.idle_default_environment};
}

// Keep at most one provider CLI warm for a project, matching the default
// that the dialog will select. Other engines start only on explicit selection.
export function foregroundProvider(project: Project | undefined, owner: string, sessions: Session[]) {
  if (!project?.agent_catalog) return;
  let latest: Session | undefined;
  for (const session of sessions) {
    if (session.project_id !== project.id || session.created_by_user_id !== owner ||
        session.mode !== 'session' || session.parent_session_id || session.tab_closed || session.record_deletion) continue;
    if (!latest || session.created_at > latest.created_at) latest = session;
  }
  const engine = latest?.agent_id || latest?.cli_type;
  if (!engine || !projectOpenModes(project).some(option => option.cli === engine)) return;
  const descriptor = project.agent_catalog.find(agent => agent.id === engine);
  const provider = descriptor?.idle_prepare && descriptor.launch_providers?.[0];
  if (provider) return {engine, environment:provider.id, model:provider.defaultModel};
}

export function standbyKey(project?:string, engine?:string, environment?:string, model?:string, effort?:string) {
  return ['agent-standby',project,environment,model ?? '',engine,...(effort?[effort]:[])];
}

import type { Project, Session } from '../lib/api';
import type { ChannelTab } from '../lib/platform-ai';
import type { TerminalInstance } from '../lib/project-session-state';
import type { WorkspaceTool } from '../lib/workspace-tools';
export { prepareSkills } from './ProjectSkillsPanel';
import { ProjectSkillsPanel } from './ProjectSkillsPanel';
import { ScheduledTasksPanel } from './ScheduledTasksPanel';
import { SessionHistoryPanel } from './SessionHistoryPanel';

export function WorkspaceToolsPanel({ tool, projects, userId, workspaceState, channelTabs, onOpenSession }: {
  tool: WorkspaceTool;
  projects: readonly Project[];
  userId: string;
  workspaceState?: Record<string, unknown>;
  channelTabs?: readonly ChannelTab[];
  onOpenSession: (session: Session) => void;
}) {
  const sessionTabs = projects.flatMap(({ id }) => {
    const value = workspaceState?.[`project:${id}`] as { terminalInstances?: TerminalInstance[] } | undefined;
    return Array.isArray(value?.terminalInstances) ? value.terminalInstances : [];
  });
  if (tool === 'skills') return <ProjectSkillsPanel projects={projects} currentUserId={userId} />;
  if (tool === 'scheduled') return <ScheduledTasksPanel projects={projects} sessionTabs={sessionTabs} channelTabs={channelTabs} />;
  if (tool === 'history') return <SessionHistoryPanel projects={projects} onOpen={onOpenSession}
    openTabIds={new Set(sessionTabs.map(tab => tab.id))}
    displayNames={Object.fromEntries(sessionTabs.map(tab => [tab.id, tab.customLabel?.trim() || tab.label]))} />;
  return null;
}
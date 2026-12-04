import { useState } from 'react';
import { useQueries } from '@tanstack/react-query';
import { api, type Project, type Session } from '../lib/api';
import type { ChannelTab } from '../lib/platform-ai';
import type { TerminalInstance } from '../lib/project-session-state';
import type { WorkspaceTool } from '../lib/workspace-tools';
import { ProjectAccessDialog } from './ProjectAccessDialog';
import { ProjectSkillsPanel } from './ProjectSkillsPanel';
import { ScheduledTasksPanel } from './ScheduledTasksPanel';
import { SessionHistoryPanel } from './SessionHistoryPanel';
import { DataTable } from './table/DataTable';
import { TableActionButton } from './table/TableActions';
import { useTableModel } from './table/use-table-model';

export function WorkspaceToolsPanel({ tool, projects, userId, canManageProjectAccess, workspaceState, channelTabs, onOpenSession }: {
  tool: WorkspaceTool;
  projects: readonly Project[];
  userId: string;
  canManageProjectAccess: boolean;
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
  if (tool === 'access') return <WorkspaceProjectAccess projects={projects} userId={userId} canManageAll={canManageProjectAccess} />;
  return null;
}

function WorkspaceProjectAccess({ projects, userId, canManageAll }: {
  projects: readonly Project[]; userId: string; canManageAll: boolean;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const manageable = projects.filter(project => canManageAll || project.owner_id === userId);
  const queries = useQueries({ queries: manageable.map(project => ({
    queryKey: ['project-access', project.id], queryFn: () => api.projects.access(project.id), retry: false,
  })) });
  const rows = manageable.map((project, index) => {
    const query = queries[index];
    const users = new Map(query.data?.users.map(user => [user.id, user.display_name || user.username]));
    const grants = query.data?.access.flatMap(access => {
      const name = users.get(access.user_id);
      return access.access_level && name ? [name] : [];
    }) ?? [];
    return { project, owner: project.owner?.display_name || project.owner?.username || '—', grants,
      displayGrants: query.isError ? '读取失败' : query.isPending ? '读取中…' : grants.join('、') || '—' };
  });
  const selected = manageable.find(project => project.id === selectedId);
  const table = useTableModel(rows, [
    { key: 'name', title: '项目', value: row => row.project.name },
    { key: 'owner', title: '所有者', value: row => row.owner },
    { key: 'grants', title: '已授权用户', value: row => row.grants.join('、'), filterMode: 'text' },
  ], { key: 'name', direction: 'asc' });
  return <section aria-label="项目授权" className="h-full overflow-auto p-3">
    <DataTable model={table} label="项目授权" minWidth={580} actions columnWidths={['w-40', 'w-32', '']}
      empty={!rows.length} emptyMessage="暂无可管理授权的项目">
      {table.rows.map(({ project, owner, displayGrants }) => <tr key={project.id}>
        <td>{project.name}</td><td>{owner}</td><td><span className="block truncate" title={displayGrants}>{displayGrants}</span></td>
        <td><TableActionButton aria-label={`管理 ${project.name} 的授权`} onClick={() => setSelectedId(project.id)}>管理授权</TableActionButton></td>
      </tr>)}
    </DataTable>
    {selected && <ProjectAccessDialog key={selected.id} projectId={selected.id} name={selected.name}
      ownerId={selected.owner_id ?? null} onClose={() => setSelectedId(undefined)} />}
  </section>;
}

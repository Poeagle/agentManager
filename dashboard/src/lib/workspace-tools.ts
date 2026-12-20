import { CalendarClock, FolderTree, GitBranch, History, Sparkles } from 'lucide-react';

export const workspaceTools = [
  { id: 'explorer', title: 'File Explorer', icon: FolderTree },
  { id: 'git', title: 'Source Control', icon: GitBranch },
  { id: 'history', title: 'Session 历史', icon: History },
  { id: 'scheduled', title: '定时任务', icon: CalendarClock },
  { id: 'skills', title: 'Skills', icon: Sparkles },
] as const;

export type WorkspaceTool = typeof workspaceTools[number]['id'];

export function workspaceToolFor(tab: string) {
  return workspaceTools.find(tool => tab === `tool-${tool.id}`)?.id;
}

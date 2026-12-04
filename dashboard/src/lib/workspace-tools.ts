import { CalendarClock, FolderTree, GitBranch, History, Sparkles, Users } from 'lucide-react';

export const workspaceTools = [
  { id: 'explorer', title: 'File Explorer', icon: FolderTree },
  { id: 'git', title: 'Source Control', icon: GitBranch },
  { id: 'history', title: 'Session 历史', icon: History },
  { id: 'scheduled', title: '定时任务', icon: CalendarClock },
  { id: 'skills', title: 'Skills', icon: Sparkles },
  { id: 'access', title: '项目授权', icon: Users },
] as const;

export type WorkspaceTool = typeof workspaceTools[number]['id'];

export function workspaceToolFor(tab: string) {
  return workspaceTools.find(tool => tab === `tool-${tool.id}`)?.id;
}

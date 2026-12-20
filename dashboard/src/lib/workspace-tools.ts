import { CalendarClock, FolderTree, GitBranch, History, Sparkles } from 'lucide-react';

export const workspaceTools = [
  { id: 'explorer', label: '文件', title: 'File Explorer', icon: FolderTree },
  { id: 'git', label: '版本', title: 'Source Control', icon: GitBranch },
  { id: 'history', label: '历史', title: 'Session 历史', icon: History },
  { id: 'scheduled', label: '定时任务', title: '定时任务', icon: CalendarClock },
  { id: 'skills', label: 'Skills', title: 'Skills', icon: Sparkles },
] as const;

export type WorkspaceTool = typeof workspaceTools[number]['id'];

export function workspaceToolFor(tab: string) {
  return workspaceTools.find(tool => tab === `tool-${tool.id}`)?.id;
}

import { useMemo } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type ScheduledTask } from './api';
import type { SessionScheduleAction } from './session-activity';

export function useSessionSchedules(projectId: string | undefined, shouldLoad: boolean) {
  const queryClient = useQueryClient();
  const scheduledTasksKey = ['scheduled-tasks', projectId];
  const { data: scheduledData } = useQuery({
    queryKey: scheduledTasksKey,
    queryFn: ({ signal }) => api.scheduledTasks.list(projectId, signal),
    enabled: shouldLoad,
    retry: false,
  });
  const scheduledTasksBySession = useMemo(() => {
    const bySession = new Map<string, ScheduledTask[]>();
    for (const task of scheduledData?.tasks ?? []) {
      const sessionId = task.target_session_id;
      if (task.target_type !== 'existing' || !sessionId) continue;
      const tasks = bySession.get(sessionId);
      if (tasks) tasks.push(task);
      else bySession.set(sessionId, [task]);
    }
    return bySession;
  }, [scheduledData]);
  const scheduleToggle = useMutation({
    mutationFn: async ({ tasks, enabled }: {
      sessionId: string;
      label: string;
      tasks: ScheduledTask[];
      enabled: boolean;
    }) => {
      const updated = new Map<string, ScheduledTask>();
      const failures: string[] = [];
      for (const task of tasks) {
        if (Boolean(task.enabled) === enabled) continue;
        try {
          const { task: saved } = await api.scheduledTasks.update(task.id, { enabled });
          updated.set(saved.id, saved);
        } catch (error) {
          failures.push(error instanceof Error ? error.message : '请重试');
        }
      }
      if (updated.size) {
        queryClient.setQueryData<{ tasks: ScheduledTask[] }>(scheduledTasksKey, current =>
          current && { tasks: current.tasks.map(task => updated.get(task.id) ?? task) },
        );
      }
      if (failures.length) {
        const action = enabled ? '启用' : '停用';
        const summary = updated.size ? `${action}未完成（${failures.length} 项失败）` : `${action}定时任务失败`;
        throw new Error(`${summary} · ${failures[0]}`);
      }
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['scheduled-tasks'] }),
  });
  const scheduledToggleError = scheduleToggle.error && `${scheduleToggle.variables?.label} · ${scheduleToggle.error.message}`;
  const scheduleForSession = (sessionId: string | null | undefined, label: string, canToggle = true): SessionScheduleAction | undefined => {
    if (!sessionId) return;
    const tasks = scheduledTasksBySession.get(sessionId);
    if (!tasks) return;
    const enabled = tasks.some(task => task.enabled);
    return {
      label,
      enabled,
      multiple: tasks.length > 1,
      busy: scheduleToggle.isPending && scheduleToggle.variables?.sessionId === sessionId,
      disabled: !canToggle || scheduleToggle.isPending,
      onToggle: () => {
        if (canToggle && !scheduleToggle.isPending) scheduleToggle.mutate({ sessionId, label, tasks, enabled: !enabled });
      },
    };
  };

  return { scheduleForSession, scheduledToggleError };
}

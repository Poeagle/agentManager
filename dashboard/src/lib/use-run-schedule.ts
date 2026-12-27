import { useCallback, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, type ScheduledTask } from './api';

export function useRunSchedule(setFormError: (message: string) => void) {
  const queryClient = useQueryClient();
  const [submitting, setSubmitting] = useState<ReadonlySet<string>>(new Set());
  const [manualRuns, setManualRuns] = useState<Record<string, string>>({});
  const runNow = useCallback(async (task: ScheduledTask) => {
    setSubmitting((previous) => new Set(previous).add(task.id));
    setFormError('');
    try {
      const { run } = await api.scheduledTasks.run(task.id, true);
      setManualRuns((previous) => ({ ...previous, [task.id]: run.id }));
      void queryClient.invalidateQueries({ queryKey: ['scheduled-task-runs', task.id] });
    } catch (error) {
      setFormError(error instanceof Error ? error.message : '执行失败');
    } finally {
      setSubmitting((previous) => new Set([...previous].filter((id) => id !== task.id)));
      void queryClient.invalidateQueries({ queryKey: ['scheduled-tasks'] });
    }
  }, [queryClient, setFormError]);

  return { runNow, submitting, runs: manualRuns };
}

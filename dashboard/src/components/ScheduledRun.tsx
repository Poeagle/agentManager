import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type ScheduledTask } from '../lib/api';
import { formatScheduledDate } from '../lib/scheduled-tasks';
import { programLabels } from './ProgramResults';

export function useRunSchedule(setFormError: (message: string) => void) {
  const queryClient = useQueryClient();
  const [submitting, setSubmitting] = useState<ReadonlySet<string>>(new Set());
  const [manualRuns, setManualRuns] = useState<Record<string, string>>({});
  const runNow = async (task: ScheduledTask) => {
    setSubmitting((previous) => new Set(previous).add(task.id));
    setFormError('');
    try {
      const { run } = await api.scheduledTasks.run(task.id, true);
      setManualRuns((previous) => ({ ...previous, [task.id]: run.runId }));
      void queryClient.invalidateQueries({ queryKey: ['scheduled-task-runs', task.id] });
    } catch (error) {
      setFormError(error instanceof Error ? error.message : '执行失败');
    } finally {
      setSubmitting((previous) => new Set([...previous].filter((id) => id !== task.id)));
      void queryClient.invalidateQueries({ queryKey: ['scheduled-tasks'] });
    }
  };

  return { runNow, submitting, runs: manualRuns };
}

export function LastRun({ task, runId }: { task: ScheduledTask; runId?: string }) {
  if (runId) return <ScheduledRunReceipt taskId={task.id} runId={runId} program={!!task.program} />;
  if (!task.last_status || !task.last_run_at) return null;
  const label = task.program
    ? programLabels[task.last_status]
    : {
        success: '已发送',
        queued: '已排队',
        unknown: '待确认',
        failed: '派发失败',
        skipped: '已跳过',
        stopped: '已停止',
      }[task.last_status];
  return (
    <p className="text-xs text-[var(--text-secondary)]">
      上次 {formatScheduledDate(task.last_run_at, task.timezone)} · {label}
    </p>
  );
}

function ScheduledRunReceipt({ taskId, runId, program }: { taskId: string; runId: string; program: boolean }) {
  const result = useQuery({
    queryKey: ['scheduled-task-runs', taskId],
    queryFn: () => api.scheduledTasks.runs(taskId),
    refetchInterval: (query) => {
      const run = query.state.data?.runs.find((row) => row.id === runId);
      return query.state.status !== 'error' &&
        ((!run && query.state.dataUpdateCount < 5) || run?.status === 'running')
        ? 3000
        : false;
    },
  });
  const run = result.data?.runs.find((row) => row.id === runId);
  const status = result.error
    ? '暂时无法核对派发结果'
    : result.data && !run
      ? '回执待确认，请查看执行记录'
      : program
        ? programLabels[run?.status ?? 'running']
        : !run || run.status === 'running'
          ? '已受理 · 派发中'
          : {
              success: '已派发',
              queued: '已排队',
              unknown: '派发结果待确认',
              failed: '派发失败',
              skipped: '已跳过',
              stopped: '已停止',
            }[run.status];
  return (
    <p role="status" className="mt-1 text-xs" title={run?.error ?? undefined}>
      {status}
      {run?.error && ` · ${run.error}`}
      {result.error && (
        <button type="button" className="ml-2 underline" onClick={() => void result.refetch()}>
          重试查询
        </button>
      )}
    </p>
  );
}

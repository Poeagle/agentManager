import { useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock } from 'lucide-react';
import { api, type ScheduledTask } from '../lib/api';
import { formatScheduledDate, scheduleDescription, scheduledTaskStatus } from '../lib/scheduled-tasks';
import { ConversationMarkdown } from './ConversationMarkdown';
import { Dialog } from './Dialog';
import { DataTable } from './table/DataTable';
import { TableActionButton, TableActions } from './table/TableActions';
import { useTableModel } from './table/use-table-model';

type Props = {
  sessionId: string;
  projectId?: string | null;
  projectPath?: string;
  canManage: boolean;
  onNavigate: () => void;
};

export function SessionScheduledTasks(props: Props) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="conversation-scheduled-action" title="定时任务" aria-label="定时任务"
      aria-haspopup="dialog" onClick={() => setOpen(true)}><CalendarClock size={14} aria-hidden="true" /></button>
    {open && <SessionScheduledTasksDialog {...props} onClose={() => setOpen(false)} />}
  </>;
}

type TaskView = { taskId: string; kind: 'detail' | 'delete' };
type TaskChange = { task: ScheduledTask; action: 'toggle' | 'delete' };

function SessionScheduledTasksDialog({ sessionId, projectId, projectPath, canManage, onNavigate, onClose }: Props & {
  onClose: () => void;
}) {
  const client = useQueryClient();
  const [view, setView] = useState<TaskView | null>(null);
  const back = useRef<HTMLButtonElement>(null);
  const list = useQuery({
    queryKey: ['scheduled-tasks', projectId ?? undefined],
    queryFn: ({ signal }) => api.scheduledTasks.list(projectId ?? undefined, signal),
    select: ({ tasks }) => tasks.filter(task => task.target_type === 'existing' && task.target_session_id === sessionId),
  });
  const tasks = list.data ?? [];
  const selected = view && tasks.find(task => task.id === view.taskId);
  const mutation = useMutation({
    mutationFn: async ({ task, action }: TaskChange) => {
      if (action === 'delete') await api.scheduledTasks.delete(task.id);
      else await api.scheduledTasks.update(task.id, { enabled: !task.enabled });
    },
    onSuccess: async (_result, { action }) => {
      if (action === 'delete') setView(null);
      await client.invalidateQueries({ queryKey: ['scheduled-tasks'] });
    },
  });
  const table = useTableModel(tasks, [
    { key: 'name', title: '任务名称', value: task => task.name },
    { key: 'schedule', title: '执行计划', value: task => `${scheduleDescription(task)} ${task.timezone}` },
    { key: 'state', title: '状态', value: scheduledTaskStatus },
  ]);
  const isDeleting = view?.kind === 'delete' && !!selected;
  const backToList = () => { mutation.reset(); setView(null); };
  const title = selected
    ? isDeleting ? '删除定时任务' : `定时任务 · ${selected.name}`
    : '当前标签页定时任务';

  return <Dialog title={title} size="lg" width={720} appearance="manager" onClose={onClose}
    initialFocus={selected ? back : undefined} busy={mutation.isPending}>
    {selected ? isDeleting
      ? <div>
        <p className="text-sm leading-relaxed">删除「{selected.name}」也会移除该任务的运行记录。</p>
        <footer className="mt-4 flex justify-end gap-3">
          <button type="button" ref={back} className="table-button" disabled={mutation.isPending} onClick={backToList}>取消</button>
          <TableActionButton disabled={mutation.isPending || !canManage} style={{ color: 'var(--error)' }}
            onClick={() => mutation.mutate({ task: selected, action: 'delete' })}>确认删除</TableActionButton>
        </footer>
      </div>
      : <>
        <button type="button" ref={back} className="table-button mb-3" onClick={backToList}>返回任务列表</button>
        <ScheduledTaskDetails task={selected} projectPath={projectPath} onNavigate={onNavigate} />
      </>
      : <DataTable label="当前标签页定时任务列表" model={table} fitWidth actions className="session-scheduled-tasks-table"
        columnWidths={['w-[33%]', '', 'w-[16%]']}
        loading={list.isPending} error={list.error?.message} onRetry={() => void list.refetch()}
        empty={!table.rows.length} emptyMessage={tasks.length ? '没有匹配的任务' : '此标签页暂无定时任务'}>
        {table.rows.map(task => <tr key={task.id}>
          <td className="break-words" title={task.name}>{task.name}</td>
          <td className="break-words">
            <div>{scheduleDescription(task)}</div>
            <div className="text-xs text-[var(--text-secondary)]">{task.timezone}</div>
            {task.next_run_at && <div className="text-xs text-[var(--text-secondary)]">
              下次 {formatScheduledDate(task.next_run_at, task.timezone)}
            </div>}
          </td>
          <td>{scheduledTaskStatus(task)}</td>
          <td><TableActions>
            <TableActionButton aria-label={`查看 ${task.name}`} disabled={mutation.isPending}
              onClick={() => { mutation.reset(); setView({ taskId: task.id, kind: 'detail' }); }}>查看</TableActionButton>
            {canManage && <>
              <TableActionButton aria-label={`${task.enabled ? '停用' : '启用'} ${task.name}`} disabled={mutation.isPending}
                onClick={() => mutation.mutate({ task, action: 'toggle' })}>{task.enabled ? '停用' : '启用'}</TableActionButton>
              <TableActionButton aria-label={`删除 ${task.name}`} disabled={mutation.isPending} style={{ color: 'var(--error)' }}
                onClick={() => { mutation.reset(); setView({ taskId: task.id, kind: 'delete' }); }}>删除</TableActionButton>
            </>}
          </TableActions></td>
        </tr>)}
      </DataTable>}
    {mutation.error && <p role="alert" className="mt-2 text-xs text-[var(--error)]">{mutation.error.message}</p>}
  </Dialog>;
}

function ScheduledTaskDetails({ task, projectPath, onNavigate }: {
  task: ScheduledTask; projectPath?: string; onNavigate: () => void;
}) {
  const reason = task.stop_reason || task.waiting_reason || task.daily_pause_reason || task.last_error;
  return <>
    <dl className="mb-4 flex flex-wrap gap-x-6 gap-y-2 text-sm">
      <div><dt className="text-xs text-[var(--text-secondary)]">执行计划</dt><dd>{scheduleDescription(task)}</dd></div>
      <div><dt className="text-xs text-[var(--text-secondary)]">时区</dt><dd>{task.timezone}</dd></div>
      <div><dt className="text-xs text-[var(--text-secondary)]">状态</dt><dd>{scheduledTaskStatus(task)}</dd></div>
      <div><dt className="text-xs text-[var(--text-secondary)]">下次执行</dt><dd>{formatScheduledDate(task.next_run_at, task.timezone)}</dd></div>
      <div><dt className="text-xs text-[var(--text-secondary)]">上次执行</dt>
        <dd>{task.last_run_at ? formatScheduledDate(task.last_run_at, task.timezone) : '尚未执行'}</dd></div>
    </dl>
    {reason && <p className="mb-3 text-sm text-[var(--text-secondary)]">{reason}</p>}
    <div className="border-t border-[var(--border)] pt-3">
      <h3 className="mb-2 text-sm font-medium">提示词</h3>
      <ConversationMarkdown content={task.prompt} messageId={`scheduled-plan:${task.id}`}
        projectId={task.project_id} projectPath={projectPath} onNavigate={onNavigate} />
    </div>
  </>;
}

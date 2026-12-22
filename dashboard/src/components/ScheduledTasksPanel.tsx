import {programLabels} from './ProgramResults';
import { useWorkspaceSessionList } from '../lib/workspace-session-list';
import { TableActions, TableActionButton } from './table/TableActions';
import { useTableModel } from './table/use-table-model';
import { DataTable } from './table/DataTable';
import { RowActionsMenu } from './table/RowActionsMenu';
import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, Pause, Pencil, Play, Plus, Trash2 } from 'lucide-react';
import { api, type Project, type ScheduledTask } from '../lib/api';
import type { ChannelTab } from '../lib/platform-ai';
import { formatScheduledDate, scheduleDescription, scheduledTaskStatus } from '../lib/scheduled-tasks';
import { ScheduledTaskEditor } from './ScheduledTaskEditor';
import './ScheduledTasksPanel.css';

function ScheduledRunReceipt({taskId, runId,program}: {taskId:string; runId:string;program:boolean}) {
  const result = useQuery({
    queryKey:['scheduled-task-runs',taskId], queryFn:() => api.scheduledTasks.runs(taskId),
    refetchInterval:query => {
      const run = query.state.data?.runs.find(row => row.id === runId);
      return query.state.status !== 'error' && (!run || run.status === 'running') ? 3000 : false;
    },
  });
  const run = result.data?.runs.find(row => row.id === runId);
  const status = result.error ? '暂时无法核对派发结果'
    : program ? programLabels[run?.status??'running'] : !run || run.status === 'running' ? '已受理 · 派发中'
    : {success:'已派发',queued:'已排队',unknown:'派发结果待确认',failed:'派发失败',skipped:'已跳过',stopped:'已停止'}[run.status];
  return <p role="status" className="mt-1 text-[10px]" title={run?.error ?? undefined}>
    {status}{run?.error && ` · ${run.error}`}
    {result.error && <button type="button" className="ml-2 underline" onClick={() => void result.refetch()}>重试查询</button>}
  </p>;
}

export function ScheduledTasksPanel({
  projectId: scopedProjectId,
  projects,
  sessionTabs = [],
  channelTabs,
}: {
  projectId?: string;
  channelTabs?: readonly ChannelTab[];
  projects?: readonly Project[];
  sessionTabs?: readonly { id: string; label: string; customLabel?: string }[];
}) {
  const queryClient = useQueryClient();
  const [editor, setEditor] = useState<{ task?: ScheduledTask } | null>(null);
  const [formError, setFormError] = useState('');
  const [submitting, setSubmitting] = useState<ReadonlySet<string>>(new Set());
  const [manualRuns, setManualRuns] = useState<Record<string,string>>({});
  const projectMap = new Map(projects?.map(project => [project.id, project]));
  const writableProjects = projects?.filter(project => project.tool_access?.access_level !== 'read' && project.tool_access !== null) ?? [];

  const tasksQuery = useQuery({
    queryKey: ['scheduled-tasks', scopedProjectId],
    queryFn: () => api.scheduledTasks.list(scopedProjectId),
    refetchInterval: 15_000,
  });
  const sessionsQuery = useWorkspaceSessionList();
  const tasks = (tasksQuery.data?.tasks ?? []).filter(task => !projects || task.project_id === null || projectMap.has(task.project_id));
  const channelSessions = useMemo(() => (channelTabs ?? []).flatMap(tab =>
    tab.conversations.flatMap(chat => chat.session_id ? [{
      id: chat.session_id, label: tab.channel_id ? `${tab.name} / ${chat.title}` : chat.title, canSend: chat.can_send,
    }] : [])), [channelTabs]);
  const hasChannelTargets = channelSessions.some(session => session.canSend);
  const tabNames = useMemo(() => new Map([
    ...sessionTabs.map((tab) => [tab.id, tab.customLabel?.trim() || tab.label] as const),
    ...channelSessions.map((session) => [session.id, session.label] as const),
  ]), [sessionTabs, channelSessions]);
  const scopeLabel = (task: ScheduledTask) => task.project_id === null ? '渠道会话' : projectMap.get(task.project_id)?.name;
  const reconcile = () => { void queryClient.invalidateQueries({queryKey:['scheduled-tasks']}); };
  const updateTaskRow = (id: string, update: (task:ScheduledTask) => ScheduledTask | null) => {
    queryClient.setQueriesData<{tasks:ScheduledTask[]}>({queryKey:['scheduled-tasks']}, old =>
      old && {tasks:old.tasks.flatMap(task => task.id === id ? update(task) ?? [] : [task])});
    reconcile();
  };

  const toggleTask = async (task: ScheduledTask) => {
    try {
      setFormError('');
      const result = await api.scheduledTasks.update(task.id, {enabled:!task.enabled});
      updateTaskRow(task.id, () => result.task);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : '更新失败');
    }
  };

  const runNow = async (task: ScheduledTask) => {
    setSubmitting(previous => new Set(previous).add(task.id));
    setFormError('');
    try {
      const {run} = await api.scheduledTasks.run(task.id, true);
      setManualRuns(previous => ({...previous,[task.id]:run.runId}));
      void queryClient.invalidateQueries({queryKey:['scheduled-task-runs',task.id],exact:true});
    } catch (error) {
      setFormError(error instanceof Error ? error.message : '执行失败');
    } finally {
      setSubmitting(previous => new Set([...previous].filter(id => id !== task.id)));
      reconcile();
    }
  };

  const deleteTask = async (task: ScheduledTask) => {
    if (!window.confirm(`删除定时任务“${task.name}”？执行历史也会一并删除。`)) return;
    try {
      await api.scheduledTasks.delete(task.id);
      updateTaskRow(task.id, () => null);
      void queryClient.removeQueries({queryKey:['scheduled-task-runs',task.id],exact:true});
    } catch (error) {
      setFormError(error instanceof Error ? error.message : '删除失败');
    }
  };

  const openEditor = (task?: ScheduledTask) => {
    setFormError('');
    setEditor({ task });
  };

  const taskTable = useTableModel(tasks, [
    ...(projects ? [{ key: 'project', title: '所属项目', filterMode: 'enum' as const, value: scopeLabel }] : []),
    { key: 'name', title: '任务名称', value: (task) => task.name },
    { key: 'schedule', title: '执行计划', value: (task) => `${scheduleDescription(task)} ${task.timezone}` },
    { key: 'target', title: '目标 agent', value: (task) => task.target_type === 'existing' ? tabNames.get(task.target_session_id ?? '') ?? '现有 agent' : `新建 ${task.new_mode === 'terminal' ? 'Terminal' : 'Session'}` },
    { key: 'state', title: '状态', value: scheduledTaskStatus },
    { key: 'next', title: '下次执行', value: (task) => task.next_run_at, kind: 'date', format: (value) => formatScheduledDate(value == null ? null : String(value), Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC') },
  ]);
  return (
    <div className="h-full overflow-y-auto" style={{ background: 'var(--bg-primary)', color: 'var(--text-primary)' }}>
      <div className="page-content py-3" aria-hidden={!!editor} inert={!!editor}>
        <header className="schedule-page-header mb-3 flex flex-wrap items-center justify-between gap-2 border-b py-2" style={{ borderColor: 'var(--border)' }}>
          <div>
            <h1 className="workspace-page-title text-base">定时任务</h1>
            <p className="mt-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
              服务端按任务时区执行，浏览器关闭后仍生效。
            </p>
          </div>
          <button
            onClick={() => openEditor()}
            disabled={!!projects && !writableProjects.length && !hasChannelTargets}
            className="flex items-center gap-1.5 rounded border px-3 py-1.5 text-xs font-medium"
            style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
          >
            <Plus className="h-3.5 w-3.5" /> 新建任务
          </button>
        </header>

        {formError && !editor && (
          <div role="alert" className="mb-4 rounded-lg border px-3 py-2 text-xs" style={{ borderColor: 'color-mix(in srgb, var(--error) 35%, var(--border))', color: 'var(--error)', background: 'color-mix(in srgb, var(--error) 8%, transparent)' }}>
            {formError}
          </div>
        )}

        <div className="space-y-3">
          <section className="min-w-0" aria-label="定时任务展示">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-xs font-semibold" style={{ color: 'var(--text-secondary)' }}>任务列表</h2>
              <span className="text-[10px] tabular-nums" style={{ color: 'var(--text-muted)' }}>{tasks.length} 个任务</span>
            </div>
              <DataTable label="定时任务列表" model={taskTable} minWidth={850} actions columnWidths={[...(projects ? ['w-36'] : []), 'w-[22%]', '', 'w-[14%]', 'w-28', 'w-44']}
                loading={tasksQuery.isLoading} error={tasksQuery.error?.message} onRetry={() => { void tasksQuery.refetch(); }}
                empty={taskTable.rows.length === 0} emptyMessage={tasks.length ? '没有匹配的任务' : '还没有定时任务'}>
                {taskTable.rows.map((task) => {
                  const failed = task.last_status === 'failed';
                  const stopped = !!task.stop_reason;
                  const dailyPaused = !!task.daily_paused_until && Date.parse(task.daily_paused_until) > Date.now();
                  const targetLabel = task.target_type === 'existing'
                    ? tabNames.get(task.target_session_id ?? '') ?? '现有 agent'
                    : `新建 ${task.new_mode === 'terminal' ? 'Terminal' : 'Session'}`;
                  return (
                    <tr key={task.id}>
                      {projects && <td>{scopeLabel(task)}</td>}
                      <td >
                        <button onClick={() => openEditor(task)} className="block max-w-full truncate text-left font-medium hover:underline" style={{ color: 'var(--accent)' }} title={task.name} aria-label={`查看任务 ${task.name}`}>{task.program?'程序 · ':''}{task.name}</button>
                        {manualRuns[task.id] && <ScheduledRunReceipt program={!!task.program} taskId={task.id} runId={manualRuns[task.id]} />}
                        {(task.stop_reason || task.last_error || task.waiting_reason || dailyPaused) && <p className="mt-1 truncate text-[10px]" title={task.stop_reason || task.last_error || task.waiting_reason || task.daily_pause_reason || ''} style={{ color: stopped || dailyPaused ? '#f59e0b' : task.last_error ? 'var(--error)' : 'var(--text-muted)' }}>{task.stop_reason || task.last_error || task.waiting_reason || task.daily_pause_reason}</p>}
                      </td>
                      <td ><div className="text-[11px] leading-relaxed">{scheduleDescription(task)}</div><div className="mt-0.5 text-[10px]" style={{ color: 'var(--text-muted)' }}>{task.timezone}</div></td>
                      <td ><div className="truncate text-[11px]" title={targetLabel}>{targetLabel}</div></td>
                      <td >
                          <span className="shrink-0 rounded px-1.5 py-0.5 text-[9px] font-medium" style={{ color: task.enabled ? failed ? 'var(--error)' : 'var(--success)' : stopped ? '#f59e0b' : 'var(--text-muted)', background: 'var(--bg-tertiary)' }}>
                            {scheduledTaskStatus(task)}
                          </span>
                      </td>
                      <td ><time className="whitespace-nowrap font-mono text-[11px] tabular-nums" style={{ color: task.enabled ? 'var(--accent)' : 'var(--text-muted)' }}>
                            {formatScheduledDate(task.next_run_at, task.timezone)}
                      </time></td>
                      <td ><TableActions>
                        <TableActionButton onClick={() => void runNow(task)} disabled={submitting.has(task.id) || stopped}  title={stopped ? '请先重新启用任务' : '立即执行'} style={{ color: 'var(--accent)' }}>
                          {submitting.has(task.id) ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
                        </TableActionButton>
                        <RowActionsMenu label={`${task.name} 的更多操作`} actions={[
                          { label: task.enabled ? '暂停' : stopped ? '重新启用' : '启用', icon: task.enabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />, onClick: () => { void toggleTask(task); } },
                          { label: '编辑', icon: <Pencil className="h-3.5 w-3.5" />, onClick: () => openEditor(task) },
                          { label: '删除', icon: <Trash2 className="h-3.5 w-3.5" />, danger: true, onClick: () => { void deleteTask(task); } },
                        ]} />
                      </TableActions></td>
                    </tr>
                  );
                })}
                  </DataTable>

          </section>

        </div>
      </div>

      {editor && <ScheduledTaskEditor task={editor.task} scopedProjectId={scopedProjectId} projects={projects}
        channelSessions={channelSessions} tabNames={tabNames} sessions={sessionsQuery.data?.sessions}
        onClose={() => setEditor(null)} />}
    </div>
  );
}

import {GroupedRows} from './table/GroupedRows';
import {groupRows} from './table/group-rows';
import { LastRun } from './ScheduledRun';
import { useRunSchedule } from '../lib/use-run-schedule';
import { useWorkspaceSessionList } from '../lib/workspace-session-list';
import { TableActions, TableActionButton } from './table/TableActions';
import { useTableModel } from './table/use-table-model';
import { DataTable } from './table/DataTable';
import { RowActionsMenu } from './table/RowActionsMenu';
import { memo, useCallback, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, History, Loader2, Pause, Pencil, Play, Plus, Trash2 } from 'lucide-react';
import { api, type Project, type ScheduledTask } from '../lib/api';
import type { ChannelTab } from '../lib/platform-ai';
import { formatScheduledDate, scheduleDescription, scheduledTaskStatus } from '../lib/scheduled-tasks';
import { ScheduledTaskEditor } from './ScheduledTaskEditor';
import './ScheduledTasksPanel.css';

type Editor = { task?: ScheduledTask; copyFrom?: ScheduledTask; showRuns?: boolean };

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
  const [editor, setEditor] = useState<Editor | null>(null);
  const [formError, setFormError] = useState('');
  const manual = useRunSchedule(setFormError);
  const [search, setSearch] = useState('');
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
  const updateTaskRow = useCallback((id: string, update: (task:ScheduledTask) => ScheduledTask | null) => {
    queryClient.setQueriesData<{tasks:ScheduledTask[]}>({queryKey:['scheduled-tasks']}, old =>
      old && {tasks:old.tasks.flatMap(task => task.id === id ? update(task) ?? [] : [task])});
    void queryClient.invalidateQueries({queryKey:['scheduled-tasks']});
  }, [queryClient]);

  const toggleTask = useCallback(async (task: ScheduledTask) => {
    try {
      setFormError('');
      const result = await api.scheduledTasks.update(task.id, {enabled:!task.enabled});
      updateTaskRow(task.id, () => result.task);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : '更新失败');
    }
  }, [updateTaskRow]);

  const deleteTask = useCallback(async (task: ScheduledTask) => {
    if (!window.confirm(`删除定时任务“${task.name}”？执行历史也会一并删除。`)) return;
    try {
      await api.scheduledTasks.delete(task.id);
      updateTaskRow(task.id, () => null);
      void queryClient.removeQueries({queryKey:['scheduled-task-runs',task.id],exact:true});
    } catch (error) {
      setFormError(error instanceof Error ? error.message : '删除失败');
    }
  }, [queryClient, updateTaskRow]);

  const openEditor = useCallback((task?: ScheduledTask) => {
    setFormError('');
    setEditor({ task });
  }, []);

  const targetName = (task: ScheduledTask) => task.target_type === 'existing'
    ? tabNames.get(task.target_session_id ?? '') ?? '现有 agent'
    : task.new_mode === 'terminal' ? '旧终端任务（不再支持）' : '新建 agent';
  const term = search.trim().toLowerCase();
  const visible = !term ? tasks : tasks.filter(task => [task.name, scopeLabel(task), tabNames.get(task.target_session_id ?? ''), task.program?.script,
    ...(task.program?.steps??[]).flatMap(s=>[s.name,s.runtime==='ai'?'':s.script]),scheduleDescription(task), scheduledTaskStatus(task)].some(value => value?.toLowerCase().includes(term)));
  const taskTable = useTableModel(visible, [
    ...(projects ? [{ key: 'project', title: '所属项目', filterMode: 'enum' as const, value: scopeLabel }] : []),
    { key: 'name', title: '任务名称', value: (task) => task.name },
    { key: 'schedule', title: '执行计划', value: (task) => `${scheduleDescription(task)} ${task.timezone}` },
    { key: 'target', title: '目标 agent', value: targetName },
    { key: 'state', title: '状态', value: scheduledTaskStatus },
    { key: 'next', title: '下次执行（北京时间）', value: (task) => task.next_run_at, kind: 'date', format: (value) => formatScheduledDate(value == null ? null : String(value)) },
  ]);
  return (
    <div className="h-full overflow-y-auto" style={{ background: 'var(--bg-primary)', color: 'var(--text-primary)' }}>
      <div className="page-content py-3" aria-hidden={!!editor} inert={!!editor}>
        <header className="schedule-page-header mb-3 flex flex-wrap items-center justify-between gap-2 border-b py-2" style={{ borderColor: 'var(--border)' }}>
          <div>
            <div className="flex flex-wrap items-center gap-3">
              <h1 className="workspace-page-title text-base">定时任务</h1>
              <button
                onClick={() => openEditor()}
                disabled={!!projects && !writableProjects.length && !hasChannelTargets}
                className="flex items-center gap-1.5 rounded border px-3 py-1.5 text-xs font-medium"
                style={{ borderColor: 'var(--border)', color: 'var(--text-primary)' }}
              >
                <Plus className="h-3.5 w-3.5" /> 新建任务
              </button>
            </div>
            <p className="mt-1 text-xs" style={{ color: 'var(--text-secondary)' }}>
              服务端按任务时区执行，浏览器关闭后仍生效。暂停期间点「立即执行」也会真实运行并计数。
            </p>
          </div>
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
              <input type="search" className="schedule-search" value={search} placeholder="搜索任务、agent 或脚本" aria-label="搜索定时任务"
                onChange={e => setSearch(e.target.value)}/>
              <span className="text-ui-10 tabular-nums" style={{ color: 'var(--text-muted)' }}>{visible.length} 个任务</span>
            </div>
              <DataTable label="定时任务列表" model={taskTable} resetPageKey={search} className="schedule-main-table" minWidth={850} actions columnWidths={[...(projects ? ['w-36'] : []), 'w-[22%]', '', 'w-[14%]', 'w-28', 'w-44']}
                loading={tasksQuery.isLoading} error={tasksQuery.error?.message} onRetry={() => { void tasksQuery.refetch(); }}
                empty={taskTable.rows.length === 0} emptyMessage={tasks.length ? '没有匹配的任务' : '还没有定时任务'}>
                {groupRows(taskTable.rows,task=>projects?task.project_id??'':task.id).map(([id,items])=>
                <GroupedRows key={id} items={items} columns={taskTable.columns.length+1} label={'项目 '+scopeLabel(items[0])}
                  render={(task,child)=><TaskRow key={task.id} task={task}
                  project={projects ? child?'↳':scopeLabel(task) ?? '' : null} targetLabel={targetName(task)}
                  state={scheduledTaskStatus(task)} runId={manual.runs[task.id]} submitting={manual.submitting.has(task.id)}
                  runNow={manual.runNow} openEditor={openEditor} setEditor={setEditor} toggleTask={toggleTask} deleteTask={deleteTask}
                />}/>) }
                  </DataTable>

          </section>

        </div>
      </div>

      {editor && <ScheduledTaskEditor {...editor} scopedProjectId={scopedProjectId} projects={projects}
        channelSessions={channelSessions} tabNames={tabNames} sessions={sessionsQuery.data?.sessions}
        onClose={() => setEditor(null)} />}
    </div>
  );
}

// Time-dependent status and labels are evaluated on every parent update.
// Unchanged rows keep their controls while other tasks are edited or run.
const TaskRow = memo(function TaskRow({
  task, project, targetLabel, state, runId, submitting, runNow, openEditor, setEditor, toggleTask, deleteTask,
}: {
  task: ScheduledTask; project: string | null; targetLabel: string; state: string;
  runId?: string; submitting: boolean; setEditor: (editor: Editor) => void;
  runNow: (task: ScheduledTask) => void; openEditor: (task: ScheduledTask) => void;
  toggleTask: (task: ScheduledTask) => void; deleteTask: (task: ScheduledTask) => void;
}) {
  const failed = task.last_status === 'failed';
  const stopped = !!task.stop_reason;
  const dailyPaused = state === '今日暂停';
  return (
    <tr className="schedule-row">
      {project !== null && <td>{project}</td>}
      <td >
        <button onClick={() => openEditor(task)} className="block max-w-full truncate text-left font-medium hover:underline" style={{ color: 'var(--accent)' }} title={task.name} aria-label={`查看任务 ${task.name}`}>{task.program?'程序 · ':''}{task.name}</button>
      </td>
      <td title={scheduleDescription(task)+' · '+task.timezone}><div className="text-ui-11 leading-relaxed">{scheduleDescription(task)}</div><div className="mt-0.5 text-ui-10" style={{ color: 'var(--text-muted)' }}>{task.timezone}</div></td>
      <td ><div className="truncate text-ui-11" title={targetLabel}>{targetLabel}</div></td>
      <td >
          <span className="shrink-0 rounded px-1.5 py-0.5 text-ui-9 font-medium" style={{ color: task.enabled ? failed ? 'var(--error)' : 'var(--success)' : stopped ? '#f59e0b' : 'var(--text-muted)', background: 'var(--bg-tertiary)' }}>
            {state}
          </span>
        <LastRun task={task} runId={runId} />
        {(task.stop_reason || task.last_error || task.waiting_reason || dailyPaused) && <p className="mt-1 truncate text-ui-10" title={task.stop_reason || task.last_error || task.waiting_reason || task.daily_pause_reason || ''} style={{ color: stopped || dailyPaused ? '#f59e0b' : task.last_error ? 'var(--error)' : 'var(--text-muted)' }}>{task.stop_reason || task.last_error || task.waiting_reason || task.daily_pause_reason}</p>}

      </td>
      <td ><time className="whitespace-nowrap font-mono text-ui-11 tabular-nums" style={{ color: task.enabled ? 'var(--accent)' : 'var(--text-muted)' }}>
            {formatScheduledDate(task.next_run_at)}
      </time></td>
      <td ><TableActions>
        <TableActionButton onClick={() => void runNow(task)} disabled={submitting || stopped}  title={stopped ? '请先重新启用任务' : '立即执行'} style={{ color: 'var(--accent)' }}>
          {submitting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
        </TableActionButton>
        <RowActionsMenu label={`${task.name} 的更多操作`} actions={[
          { label: task.enabled ? '暂停' : stopped ? '重新启用' : '启用', icon: task.enabled ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />, onClick: () => { void toggleTask(task); } },
          { label: '执行记录', icon: <History size={14}/>, onClick: () => setEditor({task, showRuns:true}) },
          { label: '复制任务', icon: <Copy size={14}/>, onClick: () => setEditor({copyFrom: task}) },
          { label: '编辑', icon: <Pencil className="h-3.5 w-3.5" />, onClick: () => openEditor(task) },
          { label: '删除', icon: <Trash2 className="h-3.5 w-3.5" />, danger: true, onClick: () => { void deleteTask(task); } },
        ]} />
      </TableActions></td>
    </tr>
  );
});

import { LastRun } from './ScheduledRun';
import { useRunSchedule } from '../lib/use-run-schedule';
import { ScriptPreview } from './ScriptPreview';
import { ReadingToolButton } from './ReadingToolButton';
import { useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CalendarClock } from 'lucide-react';
import { api, type ScheduledTask, type Session } from '../lib/api';
import { formatScheduledDate, scheduleDescription, scheduledTaskStatus } from '../lib/scheduled-tasks';
import { ConversationMarkdown } from './ConversationMarkdown';
import { Dialog } from './Dialog';
import { ScheduleDialog, ScheduleWindows } from './ScheduleDialog';
import { ScheduledTaskEditor, ScheduleTabs, ScheduleHistory } from './ScheduledTaskEditor';
import { DataTable } from './table/DataTable';
import { TableActionButton, TableActions } from './table/TableActions';
import { useTableModel } from './table/use-table-model';

type Props = {
  session: Session;
  projectPath?: string;
  canManage: boolean;
  onNavigate: () => void;
};

export function SessionScheduledTasks(props: Props) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <>
    <ReadingToolButton ref={trigger} className="conversation-scheduled-action" aria-label="定时任务"
      aria-haspopup="dialog" onClick={() => setOpen(true)}><CalendarClock size={14} aria-hidden="true" /></ReadingToolButton>
    {open && <ScheduleWindows><SessionScheduledTasksDialog {...props} onClose={() => { setOpen(false); trigger.current?.focus(); }} /></ScheduleWindows>}
  </>;
}

type TaskView =
  | { kind: 'detail' | 'delete'; taskId: string }
  | { kind: 'edit'; task?: ScheduledTask; copyFrom?: ScheduledTask };
type TaskChange = { task: ScheduledTask; action: 'toggle' | 'delete' };

function SessionScheduledTasksDialog({ session, projectPath, canManage, onNavigate, onClose }: Props & {
  onClose: () => void;
}) {
  const client = useQueryClient();
  const projectId = session.project_id ?? undefined;
  const [view, setView] = useState<TaskView | null>(null);
  const [runError, setRunError] = useState('');
  const manual = useRunSchedule(setRunError);
  const [search, setSearch] = useState('');
  const back = useRef<HTMLButtonElement>(null);
  const returnedEdit = useRef<HTMLButtonElement>(null);
  const [lastEdited,setLastEdited] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ['scheduled-tasks', projectId],
    queryFn: ({ signal }) => api.scheduledTasks.list(projectId, signal),
    select: ({ tasks }) => tasks.filter(task => task.target_type === 'existing' && task.target_session_id === session.id),
  });
  const tasks = list.data ?? [];
  const selected = view && view.kind !== 'edit' && tasks.find(task => task.id === view.taskId);
  const mutation = useMutation({
    mutationFn: async ({ task, action }: TaskChange) => {
      if (action === 'delete') {
        await api.scheduledTasks.delete(task.id);
        return null;
      }
      return (await api.scheduledTasks.update(task.id, {enabled:!task.enabled})).task;
    },
    onSuccess: (result, {action, task}) => {
      client.setQueriesData<{tasks:ScheduledTask[]}>({queryKey:['scheduled-tasks']}, old =>
        old && {tasks:old.tasks.flatMap(row => row.id === task.id ? result ?? [] : [row])});
      if (action === 'delete') setView(null);
      void client.invalidateQueries({queryKey:['scheduled-tasks']});
    },
  });
  const visible = tasks.filter(task => [task.name, task.program?.script, ...(task.program?.steps??[]).flatMap(s=>[s.name,s.runtime==='ai'?'':s.script]), scheduleDescription(task), scheduledTaskStatus(task)]
    .some(value => value?.toLowerCase().includes(search.trim().toLowerCase())));
  const table = useTableModel(visible, [
    { key: 'name', title: '任务名称', value: task => task.name },
    { key: 'schedule', title: '执行计划', value: task => `${scheduleDescription(task)} ${task.timezone}` },
    { key: 'state', title: '状态', value: scheduledTaskStatus },
  ]);
  const isDeleting = view?.kind === 'delete' && !!selected;
  const backToList = () => { mutation.reset(); setView(null); };
  const title = selected
    ? isDeleting ? '删除定时任务' : `定时任务 · ${selected.name}`
    : '当前 agent 定时任务';

  if (view?.kind === 'edit' && canManage) {
    return <ScheduledTaskEditor task={view.task} copyFrom={view.copyFrom} boundSession={session} projectPath={projectPath} onClose={backToList} />;
  }

  const Frame = isDeleting ? Dialog : ScheduleDialog;
  return <Frame title={title} appearance="manager" onClose={onClose}
    className="session-schedule-list"
    actions={!view && <>
      {(tasks.length>1 || !!search) && <input type="search" aria-label="搜索定时任务" className="schedule-search"
        placeholder="搜索任务或脚本" value={search} onChange={e => setSearch(e.target.value)}/>}
      {canManage && session.mode !== 'terminal' &&
        <button type="button" className="h-7 shrink-0 rounded-md bg-[var(--accent)] px-2.5 text-xs font-medium text-white hover:opacity-90" onClick={()=>setView({kind:'edit'})}>新建定时任务</button>}
    </>}
    initialFocus={selected ? back : returnedEdit} busy={mutation.isPending}>
    {selected ? isDeleting
      ? <div>
        <p className="text-sm leading-relaxed">删除「{selected.name}」也会移除该任务的运行记录。</p>
        <footer className="mt-4 flex justify-end gap-3">
          <TableActionButton ref={back} disabled={mutation.isPending} onClick={backToList}>取消</TableActionButton>
          <TableActionButton disabled={mutation.isPending || !canManage} style={{ color: 'var(--error)' }}
            onClick={() => mutation.mutate({ task: selected, action: 'delete' })}>确认删除</TableActionButton>
        </footer>
      </div>
      : <>
        <div className="mb-3 flex flex-wrap gap-2">
          <TableActionButton ref={back} onClick={backToList}>返回任务列表</TableActionButton>
        </div>
        <ScheduledTaskDetails task={selected} manage={canManage} projectPath={projectPath} onNavigate={onNavigate} />
      </>
      : <DataTable label="当前 agent 定时任务列表" model={table} resetPageKey={search} fitWidth actions className="session-scheduled-tasks-table"
        columnWidths={['w-[30%]', '', 'w-[18%]']}
        loading={list.isPending} error={list.error?.message} onRetry={() => void list.refetch()}
        empty={!table.rows.length} emptyMessage={tasks.length ? '没有匹配的任务' : '此 agent 暂无定时任务'}>
        {table.rows.map(task => <tr className="schedule-row" key={task.id}>
          <td className="break-words" title={task.name}>
            <div className="font-medium">{task.name}</div>
          </td>
          <td className="break-words">
            <div>{scheduleDescription(task)}</div>
            <div className="text-xs text-[var(--text-secondary)]">{task.timezone}</div>
            {task.next_run_at && <div className="text-xs text-[var(--text-secondary)]">
              下次（北京时间）{formatScheduledDate(task.next_run_at)}
            </div>}
          </td>
          <td>
            <div>{scheduledTaskStatus(task)}</div>
            <LastRun task={task} runId={manual.runs[task.id]}/>
            {(task.last_error || task.stop_reason || task.waiting_reason || task.daily_pause_reason) &&
              <p className="line-clamp-2 text-xs text-[var(--text-secondary)]">{task.stop_reason || task.last_error || task.waiting_reason || task.daily_pause_reason}</p>}
          </td>
          <td><TableActions>
            {!canManage && <TableActionButton aria-label={`查看 ${task.name}`} disabled={mutation.isPending}
              onClick={() => { mutation.reset(); setView({ taskId: task.id, kind: 'detail' }); }}>查看</TableActionButton>}
            {canManage && <>
              <TableActionButton ref={lastEdited === task.id ? returnedEdit : undefined}
                aria-label={`编辑 ${task.name}`} disabled={mutation.isPending}
                onClick={() => {
                  setLastEdited(task.id);
                  mutation.reset();
                  setView({ task, kind: 'edit' });
                }}>编辑</TableActionButton>
              {/* Keep keyboard focus in the dialog while the run request is pending. */}
              <TableActionButton title="按已保存的设置真实运行并计数，可能写入数据或通知" aria-label={`立即执行 ${task.name}`} disabled={!!task.stop_reason || mutation.isPending}
                aria-disabled={manual.submitting.has(task.id)}
                onClick={() => { if (!manual.submitting.has(task.id)) void manual.runNow(task); }}>
                {manual.submitting.has(task.id) ? '提交中' : '立即执行'}
              </TableActionButton>
              <TableActionButton aria-label={`复制 ${task.name}`} disabled={mutation.isPending}
                onClick={() => { setLastEdited(task.id); mutation.reset(); setView({kind:'edit',copyFrom:task}); }}>复制</TableActionButton>
              <TableActionButton aria-label={`${task.enabled ? '停用' : '启用'} ${task.name}`} disabled={mutation.isPending}
                onClick={() => mutation.mutate({ task, action: 'toggle' })}>{task.enabled ? '停用' : '启用'}</TableActionButton>
              <TableActionButton aria-label={`删除 ${task.name}`} disabled={mutation.isPending} style={{ color: 'var(--error)' }}
                onClick={() => { mutation.reset(); setView({ taskId: task.id, kind: 'delete' }); }}>删除</TableActionButton>
            </>}
          </TableActions></td>
        </tr>)}
      </DataTable>}
    {runError && !view && <p role="alert" className="text-xs text-[var(--error)]">{runError}</p>}
    {mutation.error && <p role="alert" className="mt-2 text-xs text-[var(--error)]">{mutation.error.message}</p>}
  </Frame>;
}

function ScheduledTaskDetails({
  task,
  projectPath,
  onNavigate,
  manage,
}: {
  task: ScheduledTask;
  manage: boolean;
  projectPath?: string;
  onNavigate: () => void;
}) {
  const formId = useId();
  const [tab, setTab] = useState('settings');
  const reason = task.stop_reason || task.waiting_reason || task.daily_pause_reason || task.last_error;
  return (
    <>
      <ScheduleTabs formId={formId} tab={tab} setTab={setTab} />
      <div
        role="tabpanel"
        id={`${formId}-settings`}
        aria-labelledby={`${formId}-settings-tab`}
        hidden={tab !== 'settings'}
      >
        <dl className="mb-4 flex flex-wrap gap-x-6 gap-y-2 text-sm">
          <div>
            <dt className="text-xs text-[var(--text-secondary)]">执行计划</dt>
            <dd>{scheduleDescription(task)}</dd>
          </div>
          <div>
            <dt className="text-xs text-[var(--text-secondary)]">时区</dt>
            <dd>{task.timezone}</dd>
          </div>
          <div>
            <dt className="text-xs text-[var(--text-secondary)]">状态</dt>
            <dd>{scheduledTaskStatus(task)}</dd>
          </div>
          <div>
            <dt className="text-xs text-[var(--text-secondary)]">下次执行（北京时间）</dt>
            <dd>{formatScheduledDate(task.next_run_at)}</dd>
          </div>
          <div>
            <dt className="text-xs text-[var(--text-secondary)]">上次执行（北京时间）</dt>
            <dd>{task.last_run_at ? formatScheduledDate(task.last_run_at) : '尚未执行'}</dd>
          </div>
        </dl>
        {reason && <p className="mb-3 text-sm text-[var(--text-secondary)]">{reason}</p>}
      </div>
      <div
        role="tabpanel"
        id={`${formId}-workflow`}
        aria-labelledby={`${formId}-workflow-tab`}
        hidden={tab !== 'workflow'}
      >
        {task.program && (
          <div className="program-result">
            <strong>
              {task.program.steps
                ? '任务编排 · ' + task.program.steps.length + ' 个阶段'
                : '程序执行 · ' + task.program.runtime}
            </strong>
            <ScriptPreview
              program={task.program}
              projectId={task.program.execution_project_id ?? task.project_id ?? undefined}
              root={task.project_id ? projectPath : undefined}
            />
          </div>
        )}
        {task.prompt && <h3 className="mb-2 text-sm font-medium">提示词</h3>}
        <ConversationMarkdown
          content={task.prompt}
          messageId={`scheduled-plan:${task.id}`}
          projectId={task.project_id}
          projectPath={projectPath}
          onNavigate={onNavigate}
        />
      </div>
      <div role="tabpanel" id={`${formId}-runs`} aria-labelledby={`${formId}-runs-tab`} hidden={tab !== 'runs'}>
        {tab === 'runs' && <ScheduleHistory task={task} manage={manage} />}
      </div>
    </>
  );
}

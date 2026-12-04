import { useWorkspaceSessionList } from '../lib/workspace-session-list';
import {agentSupports,builtinAgentDescriptors} from '../lib/agents';
import { TableActions, TableActionButton } from './table/TableActions';
import { useTableModel } from './table/use-table-model';
import { DataTable } from './table/DataTable';
import { RowActionsMenu } from './table/RowActionsMenu';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Gauge,
  History,
  Loader2,
  Pause,
  Pencil,
  Play,
  Plus,
  Trash2,
  XCircle,
} from 'lucide-react';
import {
  ApiError,
  api,
  type Project,
  type ScheduleKind,
  type ScheduledNewMode,
  type ScheduledTask,
  type ScheduledTaskInput,
  type ScheduledTaskRun,
  type ScheduledConditionGroup,
  type Session,
} from '../lib/api';
import { ScheduleConditionsEditor } from './ScheduleConditionsEditor';
import type { ChannelTab } from '../lib/platform-ai';
import { Dialog } from './Dialog';
import './ScheduledTasksPanel.css';

const DAYS = [
  { value: 1, label: '一' },
  { value: 2, label: '二' },
  { value: 3, label: '三' },
  { value: 4, label: '四' },
  { value: 5, label: '五' },
  { value: 6, label: '六' },
  { value: 0, label: '日' },
];

// The manual-run endpoint returns these skips as 409 with the same message saved in run history.
const BUSY_SKIP_MESSAGES = new Set([
  '目标标签页正在执行或等待交互，跳过本次发送',
  '目标标签页已有未完成的工作或正在忙碌，跳过本次发送',
  '目标标签页已有排队消息，跳过本次发送',
]);

const RUN_STATUS_LABEL: Record<ScheduledTaskRun['status'], string> = {
  running: '执行中', success: '已发送', queued: '已排队', unknown: '提交待确认',
  failed: '失败', stopped: '已停止', skipped: '已跳过',
};

type StopConditionType = 'absolute_time' | 'success_count' | 'quota_floor' | 'failure_count' | 'target_unavailable';

interface StopCondition {
  id: string;
  type: StopConditionType;
  value: string;
}

const STOP_CONDITION_OPTIONS: Array<{ value: StopConditionType; label: string }> = [
  { value: 'absolute_time', label: '到指定日期时间' },
  { value: 'success_count', label: '成功执行达到' },
  { value: 'failure_count', label: '连续失败达到' },
  { value: 'quota_floor', label: 'Codex 周额度低于' },
  { value: 'target_unavailable', label: '目标标签页不可用' },
];

let stopConditionSequence = 0;

function newStopCondition(type: StopConditionType): StopCondition {
  const defaults: Record<StopConditionType, string> = {
    absolute_time: '',
    success_count: '1',
    failure_count: '3',
    quota_floor: '20',
    target_unavailable: 'stop',
  };
  stopConditionSequence += 1;
  return { id: `stop-condition-${stopConditionSequence}`, type, value: defaults[type] };
}

interface EditorState {
  id: string | null;
  name: string;
  prompt: string;
  scheduleKind: ScheduleKind;
  scheduleValue: string;
  weeklyDays: number[];
  weeklyTime: string;
  timezone: string;
  startConditions: ScheduledConditionGroup;
  dailyStopConditions: ScheduledConditionGroup;
  conditionUnmetPolicy: 'wait' | 'skip';
  targetType: 'existing' | 'new';
  targetSessionId: string;
  newMode: ScheduledNewMode;
  newCliType: string;
  newEnvironmentId: string;
  newModel: string;
  newProvider: string;
  newEffort: string;
  newTier: string;
  inactivePolicy: 'resume' | 'fail';
  stopConditions: StopCondition[];
  enabled: boolean;
}

function localTimezone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function emptyEditor(): EditorState {
  return {
    id: null,
    name: '',
    prompt: '',
    scheduleKind: 'interval',
    scheduleValue: '60',
    weeklyDays: [1, 2, 3, 4, 5],
    weeklyTime: '09:00',
    timezone: localTimezone(),
    startConditions: { operator: 'and', conditions: [{ type: 'time_after', value: '09:00' }] },
    dailyStopConditions: { operator: 'or', conditions: [{ type: 'time_after', value: '18:00' }] },
    conditionUnmetPolicy: 'skip',
    targetType: 'new',
    targetSessionId: '',
    newMode: 'session',
    newCliType: 'claude',
    newEnvironmentId: '', newModel: '', newProvider: '', newEffort: '', newTier: '',
    inactivePolicy: 'resume',
    stopConditions: [],
    enabled: true,
  };
}

function isoToLocalInput(value: string | null | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function editorFromTask(task: ScheduledTask): EditorState {
  const weekly = task.schedule_kind === 'weekly'
    ? /^([0-6](?:,[0-6])*)@(\d{2}:\d{2})$/.exec(task.schedule_value)
    : null;
  const stopConditions: StopCondition[] = [];
  if (task.stop_at) stopConditions.push({ ...newStopCondition('absolute_time'), value: isoToLocalInput(task.stop_at) });
  if (task.max_successful_runs) stopConditions.push({ ...newStopCondition('success_count'), value: task.max_successful_runs.toString() });
  if (task.max_consecutive_failures) stopConditions.push({ ...newStopCondition('failure_count'), value: task.max_consecutive_failures.toString() });
  if (task.quota_remaining_below) stopConditions.push({ ...newStopCondition('quota_floor'), value: task.quota_remaining_below.toString() });
  if (task.stop_on_target_unavailable) stopConditions.push(newStopCondition('target_unavailable'));
  return {
    id: task.id,
    name: task.name,
    prompt: task.prompt,
    scheduleKind: task.schedule_kind,
    scheduleValue: task.schedule_value,
    weeklyDays: weekly ? weekly[1].split(',').map(Number) : [1, 2, 3, 4, 5],
    weeklyTime: weekly?.[2] ?? '09:00',
    timezone: task.timezone,
    startConditions: task.start_conditions ?? { operator: 'and', conditions: task.daily_start_time && task.daily_end_time ? [{ type: 'time_range', value: { start: task.daily_start_time, end: task.daily_end_time } }] : [] },
    dailyStopConditions: task.daily_stop_conditions ?? { operator: 'or', conditions: task.daily_stop_time ? [{ type: 'time_after', value: task.daily_stop_time }] : [] },
    conditionUnmetPolicy: 'skip',
    targetType: task.target_type,
    targetSessionId: task.target_session_id ?? '',
    newMode: task.new_mode ?? 'session',
    newCliType: task.new_cli_type ?? 'claude',
    newEnvironmentId: task.new_environment_id ?? '', newModel: task.new_model_preference?.model ?? '', newProvider: task.new_model_preference?.provider ?? '', newEffort: task.new_model_preference?.effort ?? '', newTier: task.new_model_preference?.service_tier ?? '',
    inactivePolicy: task.inactive_policy ?? 'resume',
    stopConditions,
    enabled: !!task.enabled,
  };
}

function scheduleDescription(task: Pick<ScheduledTask, 'schedule_kind' | 'schedule_value' | 'timezone' | 'daily_start_time' | 'daily_end_time' | 'start_conditions' | 'daily_stop_conditions'>): string {
  if (task.schedule_kind === 'interval' && (task.start_conditions || task.daily_stop_conditions)) return `每 ${task.schedule_value} 分钟 · 按条件执行`;
  if (task.schedule_kind === 'interval') return task.daily_start_time && task.daily_end_time
    ? `每天 ${task.daily_start_time}–${task.daily_end_time}${task.daily_end_time < task.daily_start_time ? '（次日）' : ''} · 每 ${task.schedule_value} 分钟`
    : `每 ${task.schedule_value} 分钟 · 全天`;
  if (task.schedule_kind === 'daily') return `每天 ${task.schedule_value}`;
  if (task.schedule_kind === 'weekly') {
    const match = /^([0-6](?:,[0-6])*)@(\d{2}:\d{2})$/.exec(task.schedule_value);
    if (!match) return task.schedule_value;
    const labels = match[1].split(',').map((value) => DAYS.find((day) => day.value === Number(value))?.label).filter(Boolean);
    return `每周${labels.join('、')} ${match[2]}`;
  }
  return `Cron · ${task.schedule_value}`;
}

function formatDate(value: string | null, timezone: string, precise = false): string {
  if (!value) return '未安排';
  const normalized = value.includes('T') ? value : `${value.replace(' ', 'T')}Z`;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone,
    ...(precise ? { year: 'numeric' as const, second: '2-digit' as const } : {}),
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function formatEpochSeconds(value: number | null): string {
  if (!value) return '未知';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(value * 1000));
}

function sessionDateLabel(value: string | null | undefined): string {
  if (!value) return '未知时间';
  const normalized = /Z$|[+-]\d\d:\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return '未知时间';
  return new Intl.DateTimeFormat('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

function sessionLabel(session: Session, tabName?: string): string {
  const kind = session.mode === 'terminal' || session.task === 'Terminal' ? 'Terminal' : 'Session';
  const name = tabName?.trim();
  if (name) return `${name} · ${kind} · ${session.status}`;
  const description = session.task && session.task !== 'Terminal' ? session.task : kind;
  return `${description} · ${sessionDateLabel(session.created_at)} · #${session.id.slice(-6)} · ${session.status}`;
}

const channelScope = ':channels';
const fieldClass = 'w-full min-w-0 rounded-md border px-2.5 py-1.5 text-[13px] outline-none focus:ring-1';
const fieldStyle = { background: 'var(--bg-primary)', borderColor: 'var(--border)', color: 'var(--text-primary)' };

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
  const [editor, setEditor] = useState<EditorState>(() => emptyEditor());
  const [page, setPage] = useState<'list' | 'edit'>('list');
  const [formError, setFormError] = useState('');
  const [runningId, setRunningId] = useState<string | null>(null);
  const [editorProjectId, setEditorProjectId] = useState<string | null>('');
  const projectId = scopedProjectId ?? editorProjectId;
  const channelTarget = projectId === null;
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
  const projectSessions = useMemo(() => (
    (sessionsQuery.data?.sessions ?? [])
      .filter((session) => session.project_id === projectId && sessionTabs.some(tab => tab.id === session.id))
      .sort((a, b) => {
        const aIndex = sessionTabs.findIndex((tab) => tab.id === a.id);
        const bIndex = sessionTabs.findIndex((tab) => tab.id === b.id);
        return aIndex - bIndex;
      })
  ), [projectId, sessionTabs, sessionsQuery.data?.sessions]);
  const selectedTargetSession = sessionsQuery.data?.sessions.find(session => session.id === editor.targetSessionId);
  const project=queryClient.getQueryData<{projects:import('../lib/api').Project[]}>(['projects'])?.projects.find(project=>project.id===projectId);
  const providers=(project?.agent_catalog??builtinAgentDescriptors()).filter(agent=>agent.capabilities.launch&&(!project?.tool_access||project.tool_access.session_clients.includes(agent.id)));
  const showCodexSettings = page === 'edit' && editor.targetType === 'new' && editor.newMode === 'session' && editor.newCliType === 'codex';
  const environmentsQuery = useQuery({queryKey:['codex-environments'], queryFn:()=>api.codexEnvironments.list(), enabled:showCodexSettings, retry:false});
  const modelsQuery = useQuery({queryKey:['scheduled-codex-models',projectId,editor.newEnvironmentId], queryFn:()=>api.codexEnvironments.scheduledModels(projectId ?? '',editor.newEnvironmentId), enabled:showCodexSettings && !!projectId && !!editor.newEnvironmentId, retry:false});
  const selectedModel = modelsQuery.data?.models.find(m=>m.model===editor.newModel && (m.provider||'')===editor.newProvider);
  const quotaProvider=editor.targetType==='new'?providers.find(agent=>agent.id===editor.newCliType):selectedTargetSession?.agent;
  const usesAgentQuota=editor.targetType==='new'?editor.newMode!=='terminal'&&!!quotaProvider?.capabilities.quota:!!selectedTargetSession&&selectedTargetSession.mode!=='terminal'&&agentSupports(selectedTargetSession,'quota');
  const quotaAgentId = editor.targetType === 'new' ? editor.newCliType : selectedTargetSession?.agent_id || selectedTargetSession?.cli_type || '';
  const quotaQuery = useQuery({
    queryKey: ['agent-weekly-quota', projectId, quotaAgentId],
    queryFn: () => projectId ? api.scheduledTasks.agentQuota(projectId, quotaAgentId) : api.agentQuota.read(quotaAgentId),
    enabled: page === 'edit' && !!quotaAgentId && usesAgentQuota,
    refetchInterval: usesAgentQuota ? 60_000 : false,
    staleTime: 30_000,
    retry: false,
  });
  const selectedTask = editor.id ? tasks.find((task) => task.id === editor.id) : undefined;
  const runsQuery = useQuery({
    queryKey: ['scheduled-task-runs', editor.id],
    queryFn: () => api.scheduledTasks.runs(editor.id!),
    enabled: page === 'edit' && !!editor.id,
    refetchInterval: page === 'edit' && editor.id ? 15_000 : false,
  });

  const availableTargets = channelTarget
    ? channelSessions.filter(session => session.canSend || session.id === editor.targetSessionId)
    : projectSessions.map(session => ({ id: session.id, label: sessionLabel(session, tabNames.get(session.id)), canSend: true }));
  const defaultTargetId = availableTargets.find(session => session.canSend)?.id;
  useEffect(() => {
    if (!editor.id && editor.targetType === 'existing' && !editor.targetSessionId && defaultTargetId) {
      setEditor(current => ({ ...current, targetSessionId: defaultTargetId }));
    }
  }, [editor.id, editor.targetSessionId, editor.targetType, defaultTargetId]);

  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ['scheduled-tasks'] }),
      queryClient.invalidateQueries({ queryKey: ['scheduled-task-runs'] }),
      queryClient.invalidateQueries({ queryKey: ['sessions'] }),
    ]);
  };

  const saveMutation = useMutation({
    mutationFn: async () => {
      if (!channelTarget && (!projectId || projects && !projectMap.has(projectId))) throw new Error('请选择有权操作的项目');
      if (!editor.name.trim()) throw new Error('请输入任务名称');
      if (!editor.prompt.trim()) throw new Error('请输入提示词');
      if (editor.targetType === 'existing' && !editor.targetSessionId) throw new Error('请选择目标标签页');
      if (editor.scheduleKind === 'weekly' && editor.weeklyDays.length === 0) throw new Error('请至少选择一天');
      const parseOptionalInteger = (value: string, label: string, max: number) => {
        if (!value.trim()) throw new Error(`请输入${label}`);
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > max) throw new Error(`${label}必须为 1–${max} 的整数`);
        return parsed;
      };
      const conditions = new Map(editor.stopConditions.map((condition) => [condition.type, condition.value]));
      if (conditions.size !== editor.stopConditions.length) throw new Error('同一种停止条件只能添加一次');
      const maxSuccessfulRuns = conditions.has('success_count')
        ? parseOptionalInteger(conditions.get('success_count')!, '成功执行次数', 1_000_000)
        : null;
      const maxConsecutiveFailures = conditions.has('failure_count')
        ? parseOptionalInteger(conditions.get('failure_count')!, '连续失败次数', 1_000_000)
        : null;
      let quotaRemainingBelow: number | null = null;
      if (conditions.has('quota_floor')) {
        if (!usesAgentQuota) throw new Error('Codex 周额度条件只能用于 Codex Session');
        quotaRemainingBelow = parseOptionalInteger(conditions.get('quota_floor')!, 'Codex 周额度下限', 100);
      }
      let stopAt: string | null = null;
      if (conditions.has('absolute_time')) {
        const date = new Date(conditions.get('absolute_time')!);
        if (Number.isNaN(date.getTime())) throw new Error('截止时间无效');
        stopAt = date.toISOString();
      }
      const stopOnTargetUnavailable = conditions.has('target_unavailable');
      if (stopOnTargetUnavailable && editor.targetType !== 'existing') throw new Error('目标不可用条件只能用于现有标签页');
      const scheduleValue = editor.scheduleKind === 'weekly'
        ? `${[...editor.weeklyDays].sort((a, b) => a - b).join(',')}@${editor.weeklyTime}`
        : editor.scheduleValue;
      if (showCodexSettings && (!editor.newEnvironmentId || !selectedModel || !selectedModel.efforts.some(e=>e.value===editor.newEffort))) throw new Error('请选择可用的 Engine、模型和推理强度');
      const payload: ScheduledTaskInput = {
        project_id: projectId,
        name: editor.name.trim(),
        prompt: editor.prompt,
        schedule_kind: editor.scheduleKind,
        schedule_value: scheduleValue,
        timezone: editor.timezone,
        target_type: editor.targetType,
        target_session_id: editor.targetType === 'existing' ? editor.targetSessionId : null,
        new_mode: editor.targetType === 'new' ? editor.newMode : null,
        new_cli_type: editor.targetType === 'new' ? editor.newCliType : null,
        new_environment_id: showCodexSettings ? editor.newEnvironmentId : null,
        new_model_preference: showCodexSettings ? {model:editor.newModel,effort:editor.newEffort,...editor.newProvider?{provider:editor.newProvider}:{},...editor.newTier?{service_tier:editor.newTier}:{}} : null,
        inactive_policy: editor.inactivePolicy,
        stop_at: stopAt,
        daily_stop_time: null,
        daily_start_time: null,
        daily_end_time: null,
        start_conditions: editor.startConditions,
        daily_stop_conditions: editor.dailyStopConditions,
        condition_unmet_policy: editor.conditionUnmetPolicy,
        max_successful_runs: maxSuccessfulRuns,
        quota_remaining_below: quotaRemainingBelow,
        max_consecutive_failures: maxConsecutiveFailures,
        stop_on_target_unavailable: stopOnTargetUnavailable,
        enabled: editor.enabled,
      };
      return editor.id
        ? api.scheduledTasks.update(editor.id, payload)
        : api.scheduledTasks.create(payload);
    },
    onSuccess: async (data) => {
      setFormError('');
      await refresh();
      setEditor(editorFromTask(data.task));
      setPage('list');
    },
    onError: (error) => setFormError(error instanceof Error ? error.message : '保存失败'),
  });

  const toggleTask = async (task: ScheduledTask) => {
    try {
      await api.scheduledTasks.update(task.id, { enabled: !task.enabled });
      await refresh();
      if (editor.id === task.id) setEditor((current) => ({ ...current, enabled: !task.enabled }));
    } catch (error) {
      setFormError(error instanceof Error ? error.message : '更新失败');
    }
  };

  const runNow = async (task: ScheduledTask) => {
    setRunningId(task.id);
    setFormError('');
    try {
      await api.scheduledTasks.run(task.id);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409 && BUSY_SKIP_MESSAGES.has(error.message)) return;
      setFormError(error instanceof Error ? error.message : '执行失败');
    } finally {
      setRunningId(null);
      await refresh();
    }
  };

  const deleteTask = async (task: ScheduledTask) => {
    if (!window.confirm(`删除定时任务“${task.name}”？执行历史也会一并删除。`)) return;
    try {
      await api.scheduledTasks.delete(task.id);
      if (editor.id === task.id) setEditor(emptyEditor());
      await refresh();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : '删除失败');
    }
  };

  const addStopCondition = () => {
    const used = new Set(editor.stopConditions.map((condition) => condition.type));
    const available = STOP_CONDITION_OPTIONS.find((option) => !used.has(option.value)
      && (option.value !== 'quota_floor' || usesAgentQuota)
      && (option.value !== 'target_unavailable' || editor.targetType === 'existing'));
    if (!available) return;
    setEditor((current) => ({ ...current, stopConditions: [...current.stopConditions, newStopCondition(available.value)] }));
  };

  const updateStopCondition = (id: string, update: Partial<Pick<StopCondition, 'type' | 'value'>>) => {
    setEditor((current) => ({
      ...current,
      stopConditions: current.stopConditions.map((condition) => {
        if (condition.id !== id) return condition;
        if (update.type && update.type !== condition.type) return newStopCondition(update.type);
        return { ...condition, ...update };
      }),
    }));
  };

  const removeStopCondition = (id: string) => {
    setEditor((current) => ({
      ...current,
      stopConditions: current.stopConditions.filter((condition) => condition.id !== id),
    }));
  };

  const openEditor = (task?: ScheduledTask) => {
    const channelOnly = !scopedProjectId && !writableProjects.length && hasChannelTargets;
    setEditorProjectId(task ? task.project_id : channelOnly ? null : writableProjects.length === 1 ? writableProjects[0].id : '');
    setEditor(task ? editorFromTask(task) : { ...emptyEditor(), targetType: channelOnly ? 'existing' : 'new' });
    setFormError('');
    setPage('edit');
  };
  const closeEditor = useCallback(() => {
    if (saveMutation.isPending) return;
    setPage('list');
    setFormError('');
  }, [saveMutation.isPending]);

  const taskTable = useTableModel(tasks, [
    ...(projects ? [{ key: 'project', title: '所属项目', filterMode: 'enum' as const, value: scopeLabel }] : []),
    { key: 'name', title: '任务名称', value: (task) => task.name },
    { key: 'schedule', title: '执行计划', value: (task) => `${scheduleDescription(task)} ${task.timezone}` },
    { key: 'target', title: '目标标签页', value: (task) => task.target_type === 'existing' ? tabNames.get(task.target_session_id ?? '') ?? '现有标签页' : `新建 ${task.new_mode === 'terminal' ? 'Terminal' : 'Session'}` },
    { key: 'state', title: '状态', value: (task) => task.enabled ? task.daily_paused_until && Date.parse(task.daily_paused_until) > Date.now() ? '今日暂停' : task.waiting_reason ? '等待条件' : task.last_status === 'failed' ? '执行失败' : '已启用' : task.stop_reason ? '已停止' : '已暂停' },
    { key: 'next', title: '下次执行', value: (task) => task.next_run_at, kind: 'date', format: (value) => formatDate(value == null ? null : String(value), editor.timezone) },
  ]);
  const runTable = useTableModel(runsQuery.data?.runs ?? [], [
    { key: 'started', title: '执行时间', value: (run) => run.started_at, kind: 'date', format: (value) => formatDate(value == null ? null : String(value), selectedTask?.timezone ?? editor.timezone) },
    { key: 'trigger', title: '触发方式', value: (run) => run.trigger === 'manual' ? '手动执行' : '计划执行' },
    { key: 'status', title: '执行状态', value: (run) => RUN_STATUS_LABEL[run.status] },
    { key: 'session', title: '目标标签页', value: (run) => run.session_id ? tabNames.get(run.session_id) || (sessionsQuery.data?.sessions ?? []).find((session) => session.id === run.session_id)?.task || '会话标签页' : null },
    { key: 'content', title: '执行情况', value: (run) => run.error || (run.status === 'success' ? '提示词已成功发送' : run.status === 'running' ? '正在发送提示词' : '未发送提示词') },
  ]);

  return (
    <div className="h-full overflow-y-auto" style={{ background: 'var(--bg-primary)', color: 'var(--text-primary)' }}>
      <div className="page-content py-3" aria-hidden={page === 'edit'} inert={page === 'edit'}>
        <header className="schedule-page-header mb-3 flex flex-wrap items-center justify-between gap-2 border-b py-2" style={{ borderColor: 'var(--border)' }}>
          <div>
            <h1 className="text-base font-semibold">定时任务</h1>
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

        {formError && page === 'list' && (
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
                    ? tabNames.get(task.target_session_id ?? '') ?? '现有标签页'
                    : `新建 ${task.new_mode === 'terminal' ? 'Terminal' : 'Session'}`;
                  return (
                    <tr key={task.id}>
                      {projects && <td>{scopeLabel(task)}</td>}
                      <td >
                        <button onClick={() => openEditor(task)} className="block max-w-full truncate text-left font-medium hover:underline" style={{ color: 'var(--accent)' }} title={task.name} aria-label={`查看任务 ${task.name}`}>{task.name}</button>
                        {(task.stop_reason || task.last_error || task.waiting_reason || dailyPaused) && <p className="mt-1 truncate text-[10px]" title={task.stop_reason || task.last_error || task.waiting_reason || task.daily_pause_reason || ''} style={{ color: stopped || dailyPaused ? '#f59e0b' : task.last_error ? 'var(--error)' : 'var(--text-muted)' }}>{task.stop_reason || task.last_error || task.waiting_reason || task.daily_pause_reason}</p>}
                      </td>
                      <td ><div className="text-[11px] leading-relaxed">{scheduleDescription(task)}</div><div className="mt-0.5 text-[10px]" style={{ color: 'var(--text-muted)' }}>{task.timezone}</div></td>
                      <td ><div className="truncate text-[11px]" title={targetLabel}>{targetLabel}</div></td>
                      <td >
                          <span className="shrink-0 rounded px-1.5 py-0.5 text-[9px] font-medium" style={{ color: task.enabled ? failed ? 'var(--error)' : 'var(--success)' : stopped ? '#f59e0b' : 'var(--text-muted)', background: 'var(--bg-tertiary)' }}>
                            {task.enabled ? dailyPaused ? '今日暂停' : task.waiting_reason ? '条件未满足' : failed ? '执行失败' : '已启用' : stopped ? '已停止' : '已暂停'}
                          </span>
                      </td>
                      <td ><time className="whitespace-nowrap font-mono text-[11px] tabular-nums" style={{ color: task.enabled ? 'var(--accent)' : 'var(--text-muted)' }}>
                            {formatDate(task.next_run_at, task.timezone)}
                      </time></td>
                      <td ><TableActions>
                        <TableActionButton onClick={() => void runNow(task)} disabled={runningId === task.id || stopped}  title={stopped ? '请先重新启用任务' : '立即执行'} style={{ color: 'var(--accent)' }}>
                          {runningId === task.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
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

      {page === 'edit' && <Dialog
        appearance="manager"
        size="image"
        width={1180}
        title={editor.id ? '编辑定时任务' : '新建定时任务'}
        onClose={closeEditor}
        busy={saveMutation.isPending}
        actions={<div className="flex shrink-0 items-center gap-3">
          <label className="flex items-center gap-1.5 whitespace-nowrap text-xs"><input type="checkbox" checked={editor.enabled} onChange={(event) => setEditor({ ...editor, enabled: event.target.checked })} className="accent-[var(--accent)]" />启用</label>
          <button type="button" onClick={() => saveMutation.mutate()} disabled={saveMutation.isPending} className="flex h-8 items-center gap-1.5 rounded border px-3 text-xs font-medium disabled:opacity-50" style={{ background: 'var(--accent)', borderColor: 'var(--accent)', color: 'white' }}>
            {saveMutation.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {editor.id ? '保存更改' : '创建任务'}
          </button>
        </div>}
      >
        {formError && <div role="alert" className="mb-3 rounded border px-3 py-2 text-xs" style={{ borderColor: 'color-mix(in srgb, var(--error) 35%, var(--border))', color: 'var(--error)', background: 'color-mix(in srgb, var(--error) 8%, transparent)' }}>{formError}</div>}
        <div className="schedule-editor">
          <section aria-label="定时任务设置" className="min-w-0">
            <div className="compact-form space-y-3 p-3">
              <div className="min-w-0 space-y-3">
              <div className="flex flex-wrap items-end gap-3">
                <label className="w-[360px] max-w-full space-y-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>任务名称</span>
                  <input value={editor.name} onChange={(event) => setEditor({ ...editor, name: event.target.value })} maxLength={120} placeholder="例如：每日代码巡检" className={fieldClass} style={fieldStyle} />
                </label>
                {projects && <label className="w-44 space-y-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>所属项目</span>
                  <select className={fieldClass} style={fieldStyle} value={projectId ?? channelScope} disabled={!!editor.id} onChange={event => {
                    const channel = event.target.value === channelScope;
                    setEditorProjectId(channel ? null : event.target.value);
                    setEditor(current => ({ ...current, targetType: channel ? 'existing' : current.targetType,
                      targetSessionId: '', newEnvironmentId: '', newModel: '', newProvider: '' }));
                  }}>
                    <option value="">选择项目</option>
                    {(hasChannelTargets || channelTarget) && <option value={channelScope}>渠道会话</option>}
                    {(editor.id ? projects : writableProjects).map(project => <option value={project.id} key={project.id}>{project.name}</option>)}
                  </select>
                </label>}
                <label className="w-56 max-w-full space-y-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>时区</span>
                  <input value={editor.timezone} onChange={(event) => setEditor({ ...editor, timezone: event.target.value })} list="schedule-timezones" className={fieldClass} style={fieldStyle} />
                  <datalist id="schedule-timezones"><option value="Asia/Taipei" /><option value="Asia/Shanghai" /><option value="UTC" /><option value="America/Los_Angeles" /><option value="Europe/London" /></datalist>
                </label>

                  <label className="block w-40 space-y-1 text-xs"><span style={{ color: 'var(--text-secondary)' }}>执行周期</span>
                    <select aria-label="执行周期" value={editor.scheduleKind} onChange={(event) => {
                      const kind = event.target.value as ScheduleKind;
                      setEditor({ ...editor, scheduleKind: kind, scheduleValue: kind === 'interval' ? '60' : kind === 'cron' ? '0 9 * * 1-5' : '09:00' });
                    }} className={fieldClass} style={fieldStyle}><option value="interval">按间隔</option><option value="daily">每天</option><option value="weekly">每周</option><option value="cron">Cron</option></select>
                  </label>
                  {editor.scheduleKind === 'interval' && <label className="block space-y-1 text-xs"><span style={{ color: 'var(--text-secondary)' }}>执行间隔</span><div className="flex items-center gap-2"><input aria-label="执行间隔" type="number" min={1} max={525600} value={editor.scheduleValue} onChange={(event) => setEditor({ ...editor, scheduleValue: event.target.value })} className={`${fieldClass} !w-24`} style={fieldStyle} /><span>分钟</span></div></label>}
                  {editor.scheduleKind === 'daily' && <label className="block w-36 space-y-1 text-xs"><span>执行时间</span><input aria-label="执行时间" type="time" value={editor.scheduleValue} onChange={(event) => setEditor({ ...editor, scheduleValue: event.target.value })} className={fieldClass} style={fieldStyle} /></label>}
                  {editor.scheduleKind === 'weekly' && (
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <div className="flex flex-wrap gap-1">
                        {DAYS.map((day) => {
                          const active = editor.weeklyDays.includes(day.value);
                          return <button type="button" key={day.value} aria-label={`星期${day.label}`} aria-pressed={active} onClick={() => setEditor({ ...editor, weeklyDays: active ? editor.weeklyDays.filter((value) => value !== day.value) : [...editor.weeklyDays, day.value] })} className="h-8 w-8 rounded border text-xs" style={{ borderColor: active ? 'var(--accent)' : 'var(--border)', background: active ? 'var(--accent)' : 'transparent', color: active ? 'white' : 'var(--text-secondary)' }}>{day.label}</button>;
                        })}
                      </div>
                      <input aria-label="每周执行时间" type="time" value={editor.weeklyTime} onChange={(event) => setEditor({ ...editor, weeklyTime: event.target.value })} className={`${fieldClass} sm:w-36`} style={fieldStyle} />
                    </div>
                  )}
                  {editor.scheduleKind === 'cron' && <label className="block w-64 space-y-1 text-xs"><span>Cron 表达式</span><input value={editor.scheduleValue} onChange={(event) => setEditor({ ...editor, scheduleValue: event.target.value })} placeholder="0 9 * * 1-5" className={`${fieldClass} font-mono`} style={fieldStyle} /></label>}
              </div>

              <div className="schedule-target">
                <label className="block w-56 space-y-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>发送到</span>
                  <select aria-label="发送到" value={editor.targetType} onChange={(event) => setEditor({ ...editor, targetType: event.target.value as 'existing' | 'new' })} className={fieldClass} style={fieldStyle}>
                    <option value="existing">{channelTarget ? '现有渠道会话' : '现有标签页'}</option>{!channelTarget && <option value="new">新建标签页</option>}
                  </select>
                </label>

                {editor.targetType === 'existing' ? (
                  <div className="field-grid mt-2">
                    <label className="space-y-1.5 text-xs"><span style={{ color: 'var(--text-secondary)' }}>目标标签页</span><select value={editor.targetSessionId} onChange={(event) => setEditor({ ...editor, targetSessionId: event.target.value })} className={fieldClass} style={fieldStyle}><option value="">选择标签页</option>{availableTargets.map(session => <option key={session.id} value={session.id} disabled={!session.canSend}>{session.label}</option>)}</select></label>
                    <label className="space-y-1.5 text-xs"><span style={{ color: 'var(--text-secondary)' }}>标签页未运行时</span><select value={editor.inactivePolicy} onChange={(event) => setEditor({ ...editor, inactivePolicy: event.target.value as 'resume' | 'fail' })} className={fieldClass} style={fieldStyle}><option value="resume">自动恢复后发送</option><option value="fail">本次执行失败</option></select></label>
                  </div>
                ) : (
                  <div className="mt-2 flex flex-wrap items-start gap-3">
                    <label className="block w-44 space-y-1 text-xs"><span style={{ color: 'var(--text-secondary)' }}>标签页类型</span><select aria-label="新建标签页类型" value={editor.newMode} onChange={(event) => setEditor({ ...editor, newMode: event.target.value as ScheduledNewMode })} className={fieldClass} style={fieldStyle}><option value="session">Session</option><option value="terminal">Terminal</option></select></label>
                    {editor.newMode!=='terminal'&&<label className="block w-56 space-y-1 text-xs"><span style={{ color: 'var(--text-secondary)' }}>Agent</span><select aria-label="Agent 类型" value={editor.newCliType} onChange={(event) => setEditor({...editor,newCliType:event.target.value})} className={fieldClass} style={fieldStyle}>{providers.map(agent=><option key={agent.id} value={agent.id}>{agent.label}</option>)}</select></label>}
                    {showCodexSettings && <>
                      <label className="block w-56 space-y-1 text-xs"><span style={{color:'var(--text-secondary)'}}>Engine</span><select aria-label="Engine" className={fieldClass} style={fieldStyle} value={editor.newEnvironmentId} onChange={e=>setEditor({...editor,newEnvironmentId:e.target.value,newModel:'',newProvider:'',newEffort:'',newTier:''})}><option value="">{environmentsQuery.isPending?'读取中…':'请选择 Engine'}</option>{environmentsQuery.data?.environments.map(e=><option key={e.id} value={e.id} disabled={!e.enabled}>{e.name}</option>)}</select></label>
                      <label className="block w-56 space-y-1 text-xs"><span style={{color:'var(--text-secondary)'}}>模型</span><select aria-label="模型" className={fieldClass} style={fieldStyle} disabled={!editor.newEnvironmentId || modelsQuery.isPending} value={editor.newModel?JSON.stringify([editor.newModel,editor.newProvider]):''} onChange={e=>{if(!e.target.value){setEditor({...editor,newModel:'',newProvider:'',newEffort:'',newTier:''});return;}const [model,provider]=JSON.parse(e.target.value) as string[];const m=modelsQuery.data?.models.find(x=>x.model===model&&(x.provider||'')===provider);setEditor({...editor,newModel:model,newProvider:provider,newEffort:m?.defaultEffort||m?.efforts[0]?.value||'',newTier:''});}}><option value="">{modelsQuery.isPending?'读取中…':'请选择模型'}</option>{modelsQuery.data?.models.map(m=><option key={JSON.stringify([m.model,m.provider||''])} value={JSON.stringify([m.model,m.provider||''])}>{m.name}</option>)}</select></label>
                      <label className="block w-40 space-y-1 text-xs"><span style={{color:'var(--text-secondary)'}}>推理强度</span><select aria-label="推理强度" className={fieldClass} style={fieldStyle} value={editor.newEffort} disabled={!selectedModel} onChange={e=>setEditor({...editor,newEffort:e.target.value})}>{!selectedModel&&<option value="">请选择模型</option>}{selectedModel?.efforts.map(e=><option key={e.value} value={e.value}>{e.value||'默认'}</option>)}</select></label>
                      {!!selectedModel?.service_tiers?.length && <label className="block w-40 space-y-1 text-xs"><span style={{color:'var(--text-secondary)'}}>服务档位</span><select aria-label="服务档位" className={fieldClass} style={fieldStyle} value={editor.newTier} onChange={e=>setEditor({...editor,newTier:e.target.value})}><option value="">默认</option>{selectedModel.service_tiers.map(t=><option key={t.id} value={t.id}>{t.name}</option>)}</select></label>}
                      {(environmentsQuery.isError || modelsQuery.isError) && <span role="alert" className="text-xs" style={{color:'var(--error)'}}>读取 Engine 或模型失败，请重新选择或稍后重试。</span>}
                    </>}
                    {editor.newMode === 'terminal' && <p className="rounded-lg px-3 py-2 text-[10px] leading-relaxed" style={{ background: 'color-mix(in srgb, #f59e0b 9%, transparent)', color: '#f59e0b' }}>Terminal 会把提示词作为终端输入提交；如果标签页处于 Shell，这段文字会被当作命令执行。</p>}
                  </div>
                )}
              </div>

              <label className="block space-y-1.5 text-xs">
                <span className="text-[13px] font-semibold" style={{ color: 'var(--text-primary)' }}>发送内容</span>
                <textarea aria-label="提示词" value={editor.prompt} onChange={(event) => setEditor({ ...editor, prompt: event.target.value })} rows={7} maxLength={100000} placeholder="到时间后发送给标签页的完整指令…" className={`${fieldClass} min-h-36 resize-y leading-relaxed`} style={fieldStyle} />
              </label>

              <section aria-label="执行配置" className="space-y-2">
                <div className="condition-workspace">
                  <ScheduleConditionsEditor phase="start" group={editor.startConditions} onChange={(startConditions) => setEditor({ ...editor, startConditions })} existingTarget={editor.targetType === 'existing'} usesCodex={usesAgentQuota} />
                  <ScheduleConditionsEditor phase="stop" group={editor.dailyStopConditions} onChange={(dailyStopConditions) => setEditor({ ...editor, dailyStopConditions })} existingTarget={editor.targetType === 'existing'} usesCodex={usesAgentQuota} />
                </div>
              </section>

              <details className="schedule-cutoffs" style={{ borderColor: 'var(--border)' }}>
                <summary className="cursor-pointer text-xs" style={{ color: 'var(--text-secondary)' }}>任务截止限制（可选，到期后需手动重新启用）</summary>
              <section className="mt-2" style={{ borderColor: 'var(--border)' }}>
                <div className="mb-3 flex items-center justify-between gap-3">
                  <div>
                    <h3 className="text-xs font-semibold">停止条件</h3>
                    <p className="mt-0.5 text-[10px]" style={{ color: 'var(--text-muted)' }}>满足任意一条即永久停止任务，不会关闭标签页。</p>
                  </div>
                  <button type="button" onClick={addStopCondition} disabled={editor.stopConditions.length >= STOP_CONDITION_OPTIONS.length} className="flex shrink-0 items-center gap-1 rounded-md border px-2.5 py-1.5 text-[11px] font-medium disabled:cursor-not-allowed disabled:opacity-40" style={{ borderColor: 'color-mix(in srgb, var(--accent) 45%, var(--border))', color: 'var(--accent)', background: 'color-mix(in srgb, var(--accent) 7%, transparent)' }}>
                    <Plus className="h-3.5 w-3.5" />添加停止条件
                  </button>
                </div>

                {editor.stopConditions.length === 0 ? (
                  <button type="button" onClick={addStopCondition} className="flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed py-3 text-[11px] transition-colors hover:border-orange-500/50" style={{ borderColor: 'var(--border)', color: 'var(--text-muted)' }}>
                    <Plus className="h-3.5 w-3.5" />未设置停止条件
                  </button>
                ) : (
                  <div className="space-y-2">
                    {editor.stopConditions.map((condition, index) => {
                      const usedTypes = new Set(editor.stopConditions.filter((item) => item.id !== condition.id).map((item) => item.type));
                      const numeric = condition.type === 'success_count' || condition.type === 'failure_count' || condition.type === 'quota_floor';
                      return (
                        <div key={condition.id} className="grid grid-cols-[minmax(138px,0.9fr)_minmax(150px,1.1fr)_32px] items-center gap-2 rounded-lg border p-2" style={{ borderColor: 'var(--border)', background: 'var(--bg-primary)' }}>
                          <select aria-label={`停止条件 ${index + 1}`} value={condition.type} onChange={(event) => updateStopCondition(condition.id, { type: event.target.value as StopConditionType })} className={fieldClass} style={fieldStyle}>
                            {STOP_CONDITION_OPTIONS.map((option) => (
                              <option key={option.value} value={option.value} disabled={usedTypes.has(option.value) || (option.value === 'quota_floor' && !usesAgentQuota) || (option.value === 'target_unavailable' && editor.targetType !== 'existing')}>
                                {option.label}
                              </option>
                            ))}
                          </select>

                          {condition.type === 'absolute_time' && <input aria-label="指定停止日期时间" type="datetime-local" value={condition.value} onChange={(event) => updateStopCondition(condition.id, { value: event.target.value })} className={fieldClass} style={fieldStyle} />}
                          {numeric && <div className="flex items-center gap-2"><input aria-label={condition.type === 'quota_floor' ? 'Codex 周额度下限' : condition.type === 'success_count' ? '成功执行次数' : '连续失败次数'} type="number" min={1} max={condition.type === 'quota_floor' ? 100 : 1000000} value={condition.value} onChange={(event) => updateStopCondition(condition.id, { value: event.target.value })} className={fieldClass} style={fieldStyle} /><span className="w-5 shrink-0 text-[11px]" style={{ color: 'var(--text-muted)' }}>{condition.type === 'quota_floor' ? '%' : '次'}</span></div>}
                          {condition.type === 'target_unavailable' && <div className="rounded-lg border px-3 py-2 text-xs" style={{ borderColor: 'var(--border)', background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}>立即停止任务</div>}

                          <button type="button" aria-label={`删除停止条件 ${index + 1}`} onClick={() => removeStopCondition(condition.id)} className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-red-500/10" style={{ color: 'var(--text-muted)' }}><XCircle className="h-4 w-4" /></button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {editor.stopConditions.some((condition) => condition.type === 'quota_floor') && usesAgentQuota && (
                  <div className="mt-2 flex items-center gap-3 rounded-lg border px-3 py-2" style={{ borderColor: 'color-mix(in srgb, var(--accent) 25%, var(--border))', background: 'color-mix(in srgb, var(--accent) 5%, transparent)' }}>
                    <Gauge className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                    {quotaQuery.isLoading ? <span className="text-[10px]" style={{ color: 'var(--text-muted)' }}>正在读取 Codex 周额度…</span> : quotaQuery.data?.quota ? <><span className="text-[10px]" style={{ color: 'var(--text-secondary)' }}>当前剩余</span><strong className="font-mono text-xs tabular-nums" style={{ color: quotaQuery.data.quota.remainingPercent < 20 ? 'var(--error)' : 'var(--accent)' }}>{quotaQuery.data.quota.remainingPercent}%</strong><span className="ml-auto text-[9px]" style={{ color: 'var(--text-muted)' }}>重置 {formatEpochSeconds(quotaQuery.data.quota.resetsAt)}</span></> : <span className="text-[10px]" style={{ color: 'var(--error)' }}>{quotaQuery.data?.reason === 'not_applicable' ? '当前认证方式不提供账号额度' : quotaQuery.error instanceof Error ? quotaQuery.error.message : '无法读取额度'}</span>}
                  </div>
                )}

                {selectedTask && (selectedTask.successful_runs > 0 || selectedTask.consecutive_failures > 0) && <p className="mt-2 font-mono text-[9px] tabular-nums" style={{ color: 'var(--text-muted)' }}>累计成功 {selectedTask.successful_runs} 次 · 当前连续失败 {selectedTask.consecutive_failures} 次</p>}
              </section>
              </details>
              </div>
            </div>

          </section>

            {selectedTask && (
              <section aria-label="任务运行情况" className="rounded-xl border" style={{ borderColor: 'var(--border)', background: 'var(--bg-secondary)' }}>
                <div className="space-y-1 px-3 py-2">
                  <h2 className="text-sm font-semibold">运行情况</h2>
                  <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>下次触发：{formatDate(selectedTask.next_run_at, selectedTask.timezone)} · 上次执行：{selectedTask.last_run_at ? formatDate(selectedTask.last_run_at, selectedTask.timezone) : '尚未执行'} · 已发送 {selectedTask.successful_runs} 次 · 连续失败 {selectedTask.consecutive_failures} 次</p>
                  {(selectedTask.stop_reason || selectedTask.last_error || selectedTask.daily_pause_reason || selectedTask.waiting_reason) && <p className="text-xs" style={{ color: selectedTask.last_error ? 'var(--error)' : 'var(--text-secondary)' }}>{selectedTask.stop_reason || selectedTask.last_error || selectedTask.daily_pause_reason || selectedTask.waiting_reason}</p>}
                </div>
              <div className="border-t px-4 py-3" style={{ borderColor: 'var(--border)' }}>
                <div className="mb-2 flex items-center gap-2"><History className="h-3.5 w-3.5" style={{ color: 'var(--text-secondary)' }} /><h3 className="text-xs font-semibold">最近执行</h3></div>
                <DataTable label="定时任务执行记录" model={runTable} minWidth={760} columnWidths={['w-[20%]', 'w-[13%]', 'w-[13%]', 'w-[18%]', 'w-[36%]']} className="max-h-80" loading={runsQuery.isLoading} error={runsQuery.isError ? '执行记录加载失败' : undefined}
                  onRetry={() => { void runsQuery.refetch(); }} empty={runTable.rows.length === 0} emptyMessage={runTable.active ? '没有匹配的执行记录' : '还没有执行记录'}>
                      {runTable.rows.map((run) => <tr key={run.id}  >
                          <td className="font-mono tabular-nums">{formatDate(run.started_at, selectedTask.timezone, true)}</td>
                          <td >{run.trigger === 'manual' ? '手动执行' : '计划执行'}</td>
                          <td style={{ color: run.status === 'success' ? 'var(--success)' : run.status === 'failed' ? 'var(--error)' : 'var(--text-secondary)' }}>{RUN_STATUS_LABEL[run.status]}</td>
                          <td className="truncate">{run.session_id ? tabNames.get(run.session_id) || (sessionsQuery.data?.sessions ?? []).find((session) => session.id === run.session_id)?.task || '会话标签页' : '—'}</td>
                          <td className="break-words leading-relaxed">{run.error || (run.status === 'queued' ? '提交时已加入后续消息队列' : run.status === 'success' ? '提示词已成功发送' : run.status === 'running' ? '正在发送提示词' : '未发送提示词')}</td>
                        </tr>)}
                    </DataTable>
              </div>
              </section>
            )}
        </div>
      </Dialog>}
    </div>
  );
}

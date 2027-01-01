import {metricText} from './metric-text';
import {quotaColor} from '../lib/quota-color';
import {useLaunchModels,useLaunchEnvironments,launchCatalog} from './launch-queries';
import {localScheduleTime, scheduleInstant} from '../../../server/src/shared/schedule';
import {outcomeText,scheduleDescription} from '../lib/scheduled-tasks';
import { ScheduleTiming, scheduleValue, timingError, timingFromTask, type Timing } from './ScheduleTiming';
import {ScheduleNotices,DeliveryDetails} from './ScheduleNotices';
import {initialNotice} from './useNotices';
import {ProgramEditor} from './ProgramEditor';
import {ProgramHistory} from './ProgramResults';
import type {ScheduledProgram} from '../lib/api';
import {StatusToggle} from './StatusToggle';
import { flushSync } from 'react-dom';
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { type UseMutationOptions, type UseMutationResult, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Gauge, Loader2, Plus, XCircle } from 'lucide-react';
import { agentSupports, builtinAgentDescriptors } from '../lib/agents';
import { api, type Project, type ScheduledNewMode, type ScheduledTask, type ScheduledTaskInput, type ScheduledTaskRun, type ScheduledConditionGroup, type Session } from '../lib/api';
import { formatScheduledDate, scheduleTimeFormatter } from '../lib/scheduled-tasks';
import { ScheduleDialog } from './ScheduleDialog';
import { ScheduleText } from './ScheduleText';
import { ScheduleConditionsEditor } from './ScheduleConditionsEditor';
import { DataTable } from './table/DataTable';
import { TableActionButton } from './table/TableActions';
import { useTableModel } from './table/use-table-model';
import './ScheduledTasksPanel.css';

class MissingStageError extends Error {
  readonly index: number;
  constructor(index:number, message:string) { super(message); this.index=index; }
}

const scheduledTaskRunLabels: Record<ScheduledTaskRun['status'], string> = {
  running: '派发中', success: '已发送', queued: '已排队', unknown: '提交待确认',
  failed: '派发失败', stopped: '已停止', skipped: '已跳过',
};

function scheduledRunDetails(run: ScheduledTaskRun): string {
  if (run.error) return run.error;
  switch (run.status) {
    case 'queued': return '提交时已加入后续消息队列';
    case 'success': return '提示词已成功发送';
    case 'running': return '正在发送提示词';
    case 'unknown': return '派发结果待确认';
    default: return '未发送提示词';
  }
}

type StopConditionType = 'absolute_time' | 'success_count' | 'quota_floor' | 'failure_count' | 'target_unavailable';

interface StopCondition {
  id: string;
  type: StopConditionType;
  value: string;
}

const STOP_CONDITION_OPTIONS: Array<{ value: StopConditionType; label: string }> = [
  { value: 'absolute_time', label: '到指定日期时间' },
  { value: 'success_count', label: '成功派发达到' },
  { value: 'failure_count', label: '连续失败达到' },
  { value: 'quota_floor', label: '周额度低于' },
  { value: 'target_unavailable', label: '目标 agent 不可用' },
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

interface EditorState extends Timing {
  id: string | null;
  name: string;
  prompt: string;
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

function emptyEditor(): EditorState {
  return {
    id: null,
    name: '',
    prompt: '',
    ...timingFromTask(),
    startConditions: { operator: 'and', conditions: [] },
    dailyStopConditions: { operator: 'or', conditions: [] },
    conditionUnmetPolicy: 'skip',
    targetType: 'new',
    targetSessionId: '',
    newMode: 'session',
    newCliType: '',
    newEnvironmentId: '', newModel: '', newProvider: '', newEffort: '', newTier: '',
    inactivePolicy: 'resume',
    stopConditions: [],
    enabled: true,
  };
}

function singleTimeBoundary(group: ScheduledConditionGroup) {
  const [item] = group.conditions;
  return group.conditions.length === 1 && 'type' in item && item.type === 'time_after' ? item.value : null;
}

function editorFromTask(task: ScheduledTask): EditorState {
  const stopConditions: StopCondition[] = [];
  if (task.stop_at) stopConditions.push({ ...newStopCondition('absolute_time'), value: localScheduleTime(task.stop_at,task.timezone) });
  if (task.max_successful_runs) stopConditions.push({ ...newStopCondition('success_count'), value: task.max_successful_runs.toString() });
  if (task.max_consecutive_failures) stopConditions.push({ ...newStopCondition('failure_count'), value: task.max_consecutive_failures.toString() });
  if (task.quota_remaining_below) stopConditions.push({ ...newStopCondition('quota_floor'), value: task.quota_remaining_below.toString() });
  if (task.stop_on_target_unavailable) stopConditions.push(newStopCondition('target_unavailable'));
  return {
    id: task.id,
    name: task.name,
    prompt: task.prompt,
    ...timingFromTask(task),
    startConditions: task.start_conditions ?? { operator: 'and', conditions: task.daily_start_time && task.daily_end_time ? [{ type: 'time_range', value: { start: task.daily_start_time, end: task.daily_end_time } }] : [] },
    dailyStopConditions: task.daily_stop_conditions ?? { operator: 'or', conditions: task.daily_stop_time ? [{ type: 'time_after', value: task.daily_stop_time }] : [] },
    conditionUnmetPolicy: task.condition_unmet_policy ?? 'skip',
    targetType: task.target_type,
    targetSessionId: task.target_session_id ?? '',
    newMode: task.new_mode ?? 'session',
    newCliType: task.new_cli_type ?? '',
    newEnvironmentId: task.new_environment_id ?? '', newModel: task.new_model_preference?.model ?? '', newProvider: task.new_model_preference?.provider ?? '', newEffort: task.new_model_preference?.effort ?? '', newTier: task.new_model_preference?.service_tier ?? '',
    inactivePolicy: task.inactive_policy ?? 'resume',
    stopConditions,
    enabled: !!task.enabled,
  };
}

function formatEpochSeconds(value: number | null): string {
  if (!value) return '未知';
  return scheduleTimeFormatter.format(new Date(value * 1000));
}

function sessionDateLabel(value: string | null | undefined): string {
  if (!value) return '未知时间';
  const normalized = /Z$|[+-]\d\d:\d\d$/.test(value) ? value : `${value.replace(' ', 'T')}Z`;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return '未知时间';
  return scheduleTimeFormatter.format(date);
}

function sessionLabel(session: Session, tabName?: string): string {
  const kind = session.mode === 'terminal' || session.task === 'Terminal' ? 'Terminal' : 'Session';
  const name = tabName?.trim();
  if (name) return `${name} · ${kind} · ${session.status}`;
  const description = session.task && session.task !== 'Terminal' ? session.task : kind;
  return `${description} · ${sessionDateLabel(session.created_at)} · #${session.id.slice(-6)} · ${session.status}`;
}

const channelScope = ':channels';
const fieldClass = 'w-full min-w-0 rounded-md border px-2.5 py-1.5 text-ui-13 outline-none focus:ring-1';
const fieldStyle = { background: 'var(--bg-primary)', borderColor: 'var(--border)', color: 'var(--text-primary)' };

type TargetTab = { id: string; label: string; canSend: boolean };

type SaveResult = Awaited<ReturnType<typeof api.scheduledTasks.create>> | undefined;
type SaveOptions = UseMutationOptions<SaveResult, Error, boolean>;

// Keep pending/error updates local to the dialog. The unchanged editor fields
// retain their React element identity while the request is in flight.
function ScheduleSubmission({ options, children }: {
  options: SaveOptions;
  children: (save: UseMutationResult<SaveResult, Error, boolean>) => ReactNode;
}) {
  const save = useMutation(options);
  return children(save);
}

export function ScheduledTaskEditor({
  task: selectedTask, copyFrom, showRuns, scopedProjectId, projects, sessions = [], channelSessions = [],
  tabNames = new Map<string, string>(), boundSession, projectPath, onClose,
}: {
  task?: ScheduledTask;
  copyFrom?: ScheduledTask;
  showRuns?: boolean;
  scopedProjectId?: string;
  projects?: readonly Project[];
  sessions?: readonly Session[];
  channelSessions?: readonly TargetTab[];
  tabNames?: ReadonlyMap<string, string>;
  boundSession?: Session;
  projectPath?:string;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const formId = useId();
  const timezoneListId = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const source = selectedTask ?? copyFrom;
  const projectMap = new Map(projects?.map(project => [project.id, project]));
  const writableProjects = projects?.filter(project => project.tool_access?.access_level !== 'read' && project.tool_access !== null) ?? [];
  const hasChannelTargets = channelSessions.some(session => session.canSend);
  const channelOnly = !scopedProjectId && !writableProjects.length && hasChannelTargets;
  const [editorProjectId, setEditorProjectId] = useState(() => source ? source.project_id
    : channelOnly ? null : writableProjects.length === 1 ? writableProjects[0].id : '');
  const projectId = boundSession ? boundSession.project_id ?? null : scopedProjectId ?? editorProjectId;
  const channelTarget = projectId === null;
  const [initialEditor] = useState<EditorState>(() => selectedTask ? editorFromTask(selectedTask)
    : copyFrom ? { ...editorFromTask(copyFrom), id: null, name: copyFrom.name.slice(0, 115) + ' · 副本', enabled: false }
    : { ...emptyEditor(), targetSessionId:boundSession?.id??'',targetType: boundSession||channelOnly ? 'existing' : 'new' });
  const [editor, setEditor] = useState(initialEditor);
  const [tab, setTab] = useState(showRuns ? 'runs' : 'settings');
  const error = timingError(editor);
  const conditionCount = editor.startConditions.conditions.length + editor.dailyStopConditions.conditions.length;
  const after = singleTimeBoundary(editor.startConditions);
  const before = singleTimeBoundary(editor.dailyStopConditions);
  const blockedTimes = !error && (editor.scheduleKind === 'daily' || editor.scheduleKind === 'weekly')
    ? editor.times.filter(time => time.length === 5 && ((after && time < after) || (before && time >= before)))
    : [];
  const savedScripts = useRef<ScheduledProgram | undefined>(undefined);
  const savedWorkflow = useRef<ScheduledProgram | undefined>(undefined);
  const savedProgram = useRef<ScheduledProgram | undefined>(undefined);
  const promptButton = useRef<HTMLButtonElement>(null);
  const [notice,setNotice]=useState(()=>initialNotice(source));
  const [noticeEdited,setNoticeEdited]=useState(false);
  const [program,setProgram]=useState<ScheduledProgram|undefined>(source?.program??undefined);
  const executionProjects = useQuery({
    queryKey: ['projects'], queryFn: api.projects.list, enabled: channelTarget && !!program && !projects,
  });
  const candidates = (projects ?? executionProjects.data?.projects ?? []).filter(item =>
    item.tool_access !== null && item.tool_access?.access_level !== 'read' && item.tool_access?.can_terminal !== false);
  const executionId = channelTarget ? program?.execution_project_id : projectId;
  const executionRoot = channelTarget ? candidates.find(item => item.id === executionId)?.path
    : projectPath ?? projectMap.get(projectId ?? '')?.path;
  const usesAgent=!program||program.steps?.some(s=>s.runtime==='ai')||!!program.analyze&&program.analyze!=='never';
  const stages = program?.steps ?? (program ? [program] : []);
  const access = stages.map(stage=>stage.runtime==='ai'?undefined:stage.platform_api);
  const label = program?.steps ? program.steps.length+' 步编排' : program ? {python:'Python',node:'Node.js',shell:'Bash',workflow:'编排'}[program.runtime] : 'Agent';
  const summary = [
    !error && scheduleDescription({schedule_kind:editor.scheduleKind,schedule_value:scheduleValue(editor),timezone:editor.timezone}),
    editor.timezone,label,access.includes(true)?'平台读写':access.includes('read')?'平台只读':null,
    program && (usesAgent ? program.steps ? '含 AI 阶段' : program.analyze==='always'?'每次 AI 分析':'按条件调用 AI' : '不调用 AI'),
    editor.targetType==='new'?'每次新建 agent':boundSession?'当前 agent':tabNames.get(editor.targetSessionId),
    editor.stopConditions.some(c=>c.type==='success_count') && '成功计数上限 '+editor.stopConditions.find(c=>c.type==='success_count')?.value,
    notice.channel!=='never'?'渠道通知已开启':null,
  ].filter(Boolean).join(' · ');
  const [activeStage,selectStage]=useState(0);
  const selectedTargetSession = boundSession ?? sessions.find(session => session.id === editor.targetSessionId);
  const project=projectMap.get(projectId ?? '') ?? queryClient.getQueryData<{projects:import('../lib/api').Project[]}>(['projects'])?.projects.find(project=>project.id===projectId);
  const providers=(project?.agent_catalog??builtinAgentDescriptors()).filter(agent=>agent.capabilities.launch&&(!project?.tool_access||project.tool_access.session_clients.includes(agent.id)));
  const newAgent = providers.find(agent=>agent.id===editor.newCliType) ?? (!editor.newCliType ? providers.find(agent=>agent.project_default) ?? providers[0] : undefined);
  const selector = launchCatalog(newAgent);
  const showSettings = editor.targetType === 'new' && editor.newMode === 'session' && !!(selector || newAgent?.launch_providers);
  const environments = useLaunchEnvironments(showSettings ? selector : undefined);
  const choices = newAgent?.launch_providers?.map(p=>({...p,enabled:true})) ?? environments.data?.environments;
  const provider = newAgent?.launch_providers?.find(p=>p.id===editor.newEnvironmentId);
  const modelQuery = useLaunchModels(projectId,newAgent?.id,editor.newEnvironmentId,showSettings && !newAgent?.launch_providers);
  type Model = Awaited<ReturnType<typeof api.sessions.launchModels>>['models'][number];
  const models: Model[] = provider ? provider.models.map(model_id=>({
    model_id, reasoning_efforts:provider.reasoning_efforts?.[model_id] ?? [], service_tiers:[],
  })) : modelQuery.data?.models ?? [];
  const selectedModel = models.find(m=>m.model_id===editor.newModel && (m.provider||'')===editor.newProvider);
  const quotaProvider=editor.targetType==='new'?newAgent:selectedTargetSession?.agent;
  const usesAgentQuota=!program&&(editor.targetType==='new'?editor.newMode!=='terminal'&&!!quotaProvider?.capabilities.quota:!!selectedTargetSession&&selectedTargetSession.mode!=='terminal'&&agentSupports(selectedTargetSession,'quota'));
  const quotaAgentId = editor.targetType === 'new' ? newAgent?.id ?? '' : selectedTargetSession?.agent_id || selectedTargetSession?.cli_type || '';
  const quotaQuery = useQuery({
    queryKey: ['agent-weekly-quota', projectId, quotaAgentId],
    queryFn: () => projectId ? api.scheduledTasks.agentQuota(projectId, quotaAgentId) : api.agentQuota.read(quotaAgentId),
    enabled: !!quotaAgentId && usesAgentQuota && editor.stopConditions.some(condition => condition.type === 'quota_floor'),
    refetchInterval: usesAgentQuota ? 60_000 : false,
    staleTime: 30_000,
    retry: false,
  });
  const hasProgram = !!program;
  const availableTargets = useMemo(() => {
    if (channelTarget) return channelSessions.filter(session => session.canSend || session.id === editor.targetSessionId);
    const byId = new Map(sessions.filter(session => session.project_id === projectId).map(session => [session.id, session]));
    return [...tabNames].flatMap(([id, label]) => {
      const target = byId.get(id);
      return target && (!hasProgram || target.mode !== 'terminal') ? [{ id, label: sessionLabel(target, label), canSend: true }] : [];
    });
  }, [channelTarget, channelSessions, editor.targetSessionId, sessions, projectId, tabNames, hasProgram]);
  const defaultTargetId = availableTargets.find(session => session.canSend)?.id;
  useEffect(() => {
    if (!editor.id && editor.targetType === 'existing' && !editor.targetSessionId && defaultTargetId) {
      setEditor(current => ({ ...current, targetSessionId: defaultTargetId }));
    }
  }, [editor.id, editor.targetSessionId, editor.targetType, defaultTargetId]);

  const refresh = () => {
    void queryClient.cancelQueries({queryKey:['scheduled-tasks']});
    void queryClient.invalidateQueries({queryKey:['scheduled-tasks']});
    if (editor.id) void queryClient.invalidateQueries({queryKey:['scheduled-task-runs',editor.id],exact:true});
  };

  // Preserve the absolute deadline, including seconds, until the user edits the local time.
  const lastValidZone = useRef(initialEditor.timezone);
  function changeTimezone(timezone:string) {
    let stopConditions = editor.stopConditions;
    try {
      if (selectedTask?.stop_at) {
        const previous = localScheduleTime(selectedTask.stop_at,lastValidZone.current);
        const value = localScheduleTime(selectedTask.stop_at,timezone);
        stopConditions = stopConditions.map(c => c.type === 'absolute_time' && c.value === previous ? {...c,value} : c);
      }
      lastValidZone.current = timezone;
    } catch { /* The user may still be typing the zone name. */ }
    setEditor({...editor, timezone, stopConditions});
  }
  const [checked,setChecked] = useState('');
  useEffect(()=>setChecked(''),[editor,program,projectId,notice]);
  const saveOptions: SaveOptions = {
    mutationKey: ['scheduled-task-save'],
    onSettled: (_data, _error, check) => { if (!check) refresh(); },
    mutationFn: async (check: boolean) => {
      setChecked('');
      if (!channelTarget && (!projectId || projects && !projectMap.has(projectId))) throw new Error('请选择有权操作的项目');
      if (!editor.name.trim()) throw new Error('请输入任务名称');
      if (editor.targetType === 'existing' && !editor.targetSessionId) throw new Error('请选择目标 agent');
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
        ? parseOptionalInteger(conditions.get('success_count')!, '成功派发次数', 1_000_000)
        : null;
      const maxConsecutiveFailures = conditions.has('failure_count')
        ? parseOptionalInteger(conditions.get('failure_count')!, '连续失败次数', 1_000_000)
        : null;
      let quotaRemainingBelow: number | null = null;
      if (conditions.has('quota_floor')) {
        quotaRemainingBelow = parseOptionalInteger(conditions.get('quota_floor')!, '周额度下限', 100);
        if (!usesAgentQuota && quotaRemainingBelow !== selectedTask?.quota_remaining_below) throw new Error('所选 Agent 不支持额度条件');
      }
      let stopAt: string | null = null;
      if (conditions.has('absolute_time')) {
        const local = conditions.get('absolute_time')!;
        stopAt = selectedTask?.stop_at && localScheduleTime(selectedTask.stop_at,editor.timezone) === local
          ? selectedTask.stop_at : scheduleInstant(local, editor.timezone);
      }
      const stopOnTargetUnavailable = conditions.has('target_unavailable');
      if (stopOnTargetUnavailable && editor.targetType !== 'existing') throw new Error('目标不可用条件只能用于现有 agent');
      if (editor.targetType==='new' && !newAgent) throw new Error('请选择有权使用的 Agent');
      if (showSettings && newAgent?.launch_providers && !provider) throw new Error('请选择可用的账号或 API Key');
      if (showSettings && editor.newModel && (!selectedModel ||
          editor.newEffort && !selectedModel.reasoning_efforts.includes(editor.newEffort) ||
          editor.newTier && !selectedModel.service_tiers.includes(editor.newTier))) throw new Error('所选模型或参数不可用，请重新选择');
      for (const [i,stage] of (program?.steps??[]).entries()){
        if(!stage.name.trim() || !(stage.runtime==='ai'?stage.prompt:stage.script||stage.source)?.trim())
          throw new MissingStageError(i,'请补全第 '+(i+1)+' 阶段的名称和'+(stage.runtime==='ai'?'提示词':'程序'));
      }
      if(notice.channel==='custom'&&!notice.condition?.trim())throw new Error('请填写通知条件');
      if(notice.recipient_ids&&!notice.recipient_ids.length)throw new Error('请至少选择一个接收会话');
      const settings = {
        ...((noticeEdited||source?.notification||!source&&channelTarget&&!program)&&{notification:notice}),
        name: editor.name.trim(),
        ...(program?{program}:{}),
        prompt: usesAgent&&!program?.steps?editor.prompt:'',
        schedule_kind: editor.scheduleKind,
        missed_policy:editor.missedPolicy,
        schedule_value: scheduleValue(editor),
        timezone: editor.timezone,
        inactive_policy: editor.inactivePolicy,
        stop_at: stopAt,
        max_successful_runs: maxSuccessfulRuns,
        quota_remaining_below: quotaRemainingBelow,
        max_consecutive_failures: maxConsecutiveFailures,
        stop_on_target_unavailable: stopOnTargetUnavailable,
      };
      const conditionsChanged = {
        start: editor.startConditions !== initialEditor.startConditions,
        stop: editor.dailyStopConditions !== initialEditor.dailyStopConditions,
      };
      const start = editor.startConditions.conditions.length ? editor.startConditions : null;
      const stop = editor.dailyStopConditions.conditions.length ? editor.dailyStopConditions : null;
      const preserveWindow = source && !conditionsChanged.start && editor.scheduleKind === 'interval';
      const preserveStop = source && !conditionsChanged.stop;
      if (!check && boundSession && selectedTask) {
        return api.scheduledTasks.update(selectedTask.id, {
          ...settings,
          ...((conditionsChanged.start || (selectedTask.daily_start_time && !preserveWindow)) && { start_conditions: start, daily_start_time: null, daily_end_time: null }),
          ...(conditionsChanged.stop && { daily_stop_conditions: stop, daily_stop_time: null }),
          ...(editor.enabled !== initialEditor.enabled && { enabled: editor.enabled }),
        });
      }
      const payload: ScheduledTaskInput = {
        ...settings,
        project_id: projectId,
        target_type: editor.targetType,
        target_session_id: editor.targetType === 'existing' ? editor.targetSessionId : null,
        new_mode: editor.targetType === 'new' ? editor.newMode : null,
        new_cli_type: editor.targetType === 'new' ? newAgent?.id : null,
        new_environment_id: showSettings ? editor.newEnvironmentId || null : null,
        new_model_preference: showSettings && selectedModel ? {model:editor.newModel,effort:editor.newEffort,...editor.newProvider?{provider:editor.newProvider}:{},...editor.newTier?{service_tier:editor.newTier}:{}} : null,
        daily_stop_time: preserveStop ? source.daily_stop_time ?? null : null,
        daily_start_time: preserveWindow ? source.daily_start_time ?? null : null,
        daily_end_time: preserveWindow ? source.daily_end_time ?? null : null,
        start_conditions: preserveWindow ? source.start_conditions ?? null : start,
        daily_stop_conditions: preserveStop ? source.daily_stop_conditions ?? null : stop,
        condition_unmet_policy: editor.conditionUnmetPolicy,
        enabled: editor.enabled,
      };
      if (check) {
        const {checks,times} = await api.scheduledTasks.check(payload);
        const preview = times.map(t=>formatScheduledDate(t,true));
        if(preview.length) preview.unshift('北京时间');
        setChecked([...checks, ...preview].join(' · '));
        return;
      }
      return editor.id
        ? api.scheduledTasks.update(editor.id, payload)
        : api.scheduledTasks.create(payload);
    },
    onError: (error) => {
      if (error instanceof MissingStageError) {
        setTab('workflow');
        selectStage(error.index);
      }
      requestAnimationFrame(() => document.getElementById(formId + '-error')?.focus());
    },
    onSuccess: result => {
      if (!result) return;
      const {task}=result;
      // A push may have published this task before the POST returned.
      // Update only lists which can contain it, preserving unrelated scopes.
      queryClient.setQueriesData<{tasks:ScheduledTask[]}>({
        predicate: ({queryKey}) => queryKey[0]==='scheduled-tasks' &&
          (queryKey[1]===undefined || queryKey[1]===task.project_id),
      }, old => {
        if (!old) return old;
        const exists = old.tasks.some(row => row.id === task.id);
        if (!exists && editor.id) return old;
        return {...old,tasks:exists ? old.tasks.map(row => row.id===task.id ? task : row) : [task,...old.tasks]};
      });
      onClose();
    },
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

  const inactivePolicyField = <label className="block w-56 max-w-full space-y-1 text-xs">
    <span className="text-[var(--text-secondary)]">agent 未运行时</span>
    <select value={editor.inactivePolicy}
      onChange={event => setEditor({ ...editor, inactivePolicy: event.target.value as 'resume' | 'fail' })}
      className={fieldClass} style={fieldStyle}>
      <option value="resume">自动恢复后发送</option>
      <option value="fail">本次执行失败</option>
    </select>
  </label>;

  const fields = <>
          {tab !== 'runs' && <div className="schedule-summary">
            <span>{summary}</span>
            <button type="submit" value="check" className="shrink-0 text-[var(--accent)]" title="仅检查配置，不执行或计数">检查配置</button>
            {checked && <p role="status" className="w-full">{checked}</p>}
          </div>}
          <div role={selectedTask||program?.steps?'tabpanel':undefined} id={`${formId}-settings`} aria-labelledby={selectedTask||program?.steps?`${formId}-settings-tab`:undefined} hidden={tab !== 'settings'}>
          <section aria-label="定时任务设置" className="min-w-0">
            <div className="compact-form">
              <div className="min-w-0 space-y-3">
                  <datalist id={timezoneListId}><option value="Asia/Taipei" /><option value="Asia/Shanghai" /><option value="UTC" /><option value="America/Los_Angeles" /><option value="Europe/London" /></datalist>
              <div className="schedule-timing flex flex-wrap items-end gap-3">
                <label className="w-[360px] max-w-full space-y-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>任务名称</span>
                  <input required ref={nameInput} value={editor.name} onChange={(event) => setEditor({ ...editor, name: event.target.value })} maxLength={120} placeholder="例如：每日代码巡检" className={fieldClass} style={fieldStyle} />
                </label>
                {boundSession?.mode!=='terminal' && <label className="w-40 space-y-1 text-xs">执行方式
                  <select aria-label="执行方式" disabled={!!editor.id && (!source?.program || !!source.program.steps)} className={fieldClass} style={fieldStyle} value={program?.steps?(usesAgent?'workflow':'scripts'):program?'program':'agent'}
                    onChange={event=>{
                      const enabled=event.target.value!=='agent';
                      selectStage(0);
                      if (program?.steps) (usesAgent ? savedWorkflow : savedScripts).current = program;
                      else if (program) savedProgram.current = program;
                      setProgram(event.target.value==='scripts'?savedScripts.current ?? initialWorkflow(savedProgram.current,true):event.target.value==='workflow'?savedWorkflow.current ?? initialWorkflow(savedProgram.current):enabled ? savedProgram.current ?? {runtime:'python',script:'',timeout:300} : undefined);
                      if(enabled)setEditor({...editor,targetType:'existing',targetSessionId:boundSession?.id??editor.targetSessionId,stopConditions:editor.stopConditions.filter(c=>c.type!=='quota_floor')});
                    }}><option value="agent" disabled={!!editor.id}>Agent 执行</option><option value="program" disabled={(projectMap.get(projectId??'')??project)?.tool_access?.can_terminal===false}>程序执行</option><option value="workflow" disabled={(projectMap.get(projectId??'')??project)?.tool_access?.can_terminal===false}>程序 + AI 编排</option><option value="scripts" disabled={!!editor.id || (projectMap.get(projectId??'')??project)?.tool_access?.can_terminal===false}>纯程序编排</option></select>
                </label>}
                {projects && <label className="w-44 space-y-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>所属项目</span>
                  <select className={fieldClass} style={fieldStyle} value={projectId ?? channelScope} disabled={!!editor.id} onChange={event => {
                    const channel = event.target.value === channelScope;
                    if (program) {
                      setProgram({ ...program, execution_project_id:undefined, script: program.source === undefined && !program.steps ? '' : undefined, cwd: undefined, interpreter: undefined });
                    }
                    savedProgram.current = savedWorkflow.current = savedScripts.current = undefined;
                    setEditorProjectId(channel ? null : event.target.value);
                    setEditor(current => ({ ...current, targetType: channel ? 'existing' : current.targetType,
                      targetSessionId: '', newCliType:'', newEnvironmentId: '', newModel: '', newProvider: '', newEffort:'', newTier:'' }));
                  }}>
                    <option value="">选择项目</option>
                    {(hasChannelTargets || channelTarget) && <option value={channelScope}>渠道会话</option>}
                    {(editor.id ? projects : writableProjects).map(project => <option value={project.id} key={project.id}>{project.name}</option>)}
                  </select>
                </label>}
                <label className="w-56 max-w-full space-y-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>时区</span>
                  <input value={editor.timezone} onChange={event=>changeTimezone(event.target.value)} list={timezoneListId} className={fieldClass} style={fieldStyle} />
                </label>

                {boundSession && program && usesAgent && inactivePolicyField}
              </div>
              <ScheduleTiming timing={editor} error={error} guarded={!!conditionCount || !!editor.stopConditions.length}
                change={patch => setEditor(current => ({...current, ...patch}))}/>
              {!!blockedTimes.length && <p role="status" className="text-xs text-[var(--error)]">
                {blockedTimes.join('、')} 不在执行条件允许的时段内，请检查下方执行条件。
              </p>}
              {(!boundSession || !program) && <div className="schedule-target">
                {boundSession && !program && <p className="schedule-destination">发送到 · 当前 agent</p>}
                {boundSession ? (usesAgent?inactivePolicyField:null) : <>
                {!program&&<>
                <label className="block w-56 space-y-1 text-xs">
                  <span style={{ color: 'var(--text-secondary)' }}>发送到</span>
                  <select aria-label="发送到" value={editor.targetType} onChange={(event) => setEditor({ ...editor, targetType: event.target.value as 'existing' | 'new' })} className={fieldClass} style={fieldStyle}>
                    <option value="existing">{channelTarget ? '现有渠道会话' : '现有 agent'}</option>{!channelTarget && <option value="new">新建 agent</option>}
                  </select>
                </label>

                </>}
                {editor.targetType === 'existing' ? (
                  <div className="field-grid mt-2">
                    <label className="space-y-1.5 text-xs"><span style={{ color: 'var(--text-secondary)' }}>目标 agent</span><select disabled={!!program&&!!editor.id} value={editor.targetSessionId} onChange={(event) => setEditor({ ...editor, targetSessionId: event.target.value })} className={fieldClass} style={fieldStyle}><option value="">选择 agent</option>{availableTargets.map(session => <option key={session.id} value={session.id} disabled={!session.canSend}>{session.label}</option>)}</select></label>
                    {(usesAgent)&&inactivePolicyField}
                  </div>
                ) : (
                  <div className="schedule-agent mt-2 flex flex-wrap items-start gap-3">
                    {editor.newMode!=='terminal'&&<label className="block w-56 space-y-1 text-xs"><span style={{ color: 'var(--text-secondary)' }}>Agent</span><select aria-label="Agent 类型" value={newAgent?.id ?? ''} onChange={(event) => setEditor({...editor,newCliType:event.target.value,newEnvironmentId:'',newModel:'',newProvider:'',newEffort:'',newTier:''})} className={fieldClass} style={fieldStyle}>{providers.map(agent=><option key={agent.id} value={agent.id}>{agent.label}</option>)}</select></label>}
                    {showSettings && <>
                      <label className="block w-56 max-w-full space-y-1 text-xs">账号 / API Key
                        <select aria-label="Engine" className={fieldClass} style={fieldStyle} value={editor.newEnvironmentId}
                          onChange={e=>setEditor({...editor,newEnvironmentId:e.target.value,newModel:'',newProvider:'',newEffort:'',newTier:''})}>
                          <option value="">{selector && environments.isFetching?'读取中…':newAgent?.launch_providers?'请选择账号':'默认账号'}</option>
                          {choices?.map(e=><option key={e.id} value={e.id} disabled={!e.enabled}>{e.name}</option>)}
                        </select>
                      </label>
                      <label className="block w-56 max-w-full space-y-1 text-xs">模型
                        <select aria-label="模型" className={fieldClass} style={fieldStyle} disabled={!editor.newEnvironmentId || modelQuery.isFetching}
                          value={editor.newModel?JSON.stringify([editor.newModel,editor.newProvider]):''}
                          onChange={e=>{
                            const [model,provider] = e.target.value ? JSON.parse(e.target.value) as string[] : ['',''];
                            const m=models.find(x=>x.model_id===model && (x.provider||'')===provider);
                            setEditor({...editor,newModel:model,newProvider:provider,newEffort:m?.default_reasoning_effort||'',newTier:''});
                          }}>
                          <option value="">{modelQuery.isFetching?'读取中…':'账号默认'}</option>
                          {models.map(m=><option key={JSON.stringify([m.model_id,m.provider||''])} value={JSON.stringify([m.model_id,m.provider||''])}>{m.model_id}</option>)}
                        </select>
                      </label>
                      {!!selectedModel?.reasoning_efforts.length && <label className="block w-40 space-y-1 text-xs">推理强度
                        <select aria-label="推理强度" className={fieldClass} style={fieldStyle} value={editor.newEffort} onChange={e=>setEditor({...editor,newEffort:e.target.value})}>
                          <option value="">默认</option>
                          {selectedModel.reasoning_efforts.filter(level=>level!=='default'||level===editor.newEffort).map(level=><option key={level} value={level}>{level}</option>)}
                        </select>
                      </label>}
                      {!!selectedModel?.service_tiers.length && <label className="block w-40 space-y-1 text-xs">服务档位
                        <select aria-label="服务档位" className={fieldClass} style={fieldStyle} value={editor.newTier} onChange={e=>setEditor({...editor,newTier:e.target.value})}>
                          <option value="">默认</option>
                          {selectedModel.service_tiers.filter(t=>t!=='default'||t===editor.newTier).map(t=><option key={t} value={t}>{t}</option>)}
                        </select>
                      </label>}
                      {(selector && environments.isError || modelQuery.isError) && <span role="alert" className="text-xs" style={{color:'var(--error)'}}>读取账号或模型失败，请重新选择或稍后重试。</span>}
                    </>}
                  </div>
                )}
                </>}
              </div>}

              <details className="schedule-cutoffs schedule-conditions" open={!!(initialEditor.startConditions.conditions.length || initialEditor.dailyStopConditions.conditions.length)}>
                <summary>执行条件 · {conditionCount ? '已设置' : '无限制'}</summary>
              <section aria-label="执行配置" className="space-y-2">
                {!conditionCount && <button type="button" className="mt-2 text-xs text-[var(--accent)]" onClick={() => setEditor({
                  ...editor,
                  startConditions: { operator: 'and', conditions: [{ type:'time_after', value:'09:00' }] },
                  dailyStopConditions: { operator: 'or', conditions: [{ type:'time_after', value:'18:00' }] },
                })}>仅在 09:00–18:00 执行</button>}
                <div className="condition-workspace">
                  <ScheduleConditionsEditor phase="start" group={editor.startConditions} onChange={(startConditions) => setEditor({ ...editor, startConditions })} existingTarget={editor.targetType === 'existing'} usesAgentQuota={usesAgentQuota} />
                  <ScheduleConditionsEditor program={!!program} phase="stop" group={editor.dailyStopConditions} onChange={(dailyStopConditions) => setEditor({ ...editor, dailyStopConditions })} existingTarget={editor.targetType === 'existing'} usesAgentQuota={usesAgentQuota} />
                </div>
              </section>
              </details>

              <details className="schedule-cutoffs" open={initialEditor.stopConditions.length > 0} style={{ borderColor: 'var(--border)' }}>
                <summary className="cursor-pointer text-xs" style={{ color: 'var(--text-secondary)' }}>任务截止 · {editor.stopConditions.length ? editor.stopConditions.length + ' 项限制' : '无限制'}</summary>
              <section className="mt-2" style={{ borderColor: 'var(--border)' }}>
                <div className="mb-3 flex items-center justify-between gap-3">
                  <div>
                    <h3 className="text-xs font-semibold">停止条件</h3>
                    <p className="mt-0.5 text-ui-10" style={{ color: 'var(--text-muted)' }}>满足任意一条即停止任务，需手动重新启用。日期时间按任务时区 {editor.timezone} 填写。</p>
                  </div>
                  <button type="button" onClick={addStopCondition} disabled={editor.stopConditions.length >= STOP_CONDITION_OPTIONS.length} className="flex shrink-0 items-center gap-1 rounded-md border px-2.5 py-1.5 text-ui-11 font-medium disabled:cursor-not-allowed disabled:opacity-40" style={{ borderColor: 'color-mix(in srgb, var(--accent) 45%, var(--border))', color: 'var(--accent)', background: 'var(--bg-secondary)' }}>
                    <Plus className="h-3.5 w-3.5" />添加停止条件
                  </button>
                </div>

                {editor.stopConditions.length > 0 && (
                  <div className="space-y-2">
                    {editor.stopConditions.map((condition, index) => {
                      const usedTypes = new Set(editor.stopConditions.filter((item) => item.id !== condition.id).map((item) => item.type));
                      const numeric = condition.type === 'success_count' || condition.type === 'failure_count' || condition.type === 'quota_floor';
                      return (
                        <div key={condition.id} className="grid grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)_32px] items-center gap-2 rounded-lg border p-2" style={{ borderColor: 'var(--border)', background: 'var(--bg-primary)' }}>
                          <select aria-label={`停止条件 ${index + 1}`} value={condition.type} onChange={(event) => updateStopCondition(condition.id, { type: event.target.value as StopConditionType })} className={fieldClass} style={fieldStyle}>
                            {STOP_CONDITION_OPTIONS.map((option) => (
                              <option key={option.value} value={option.value} disabled={usedTypes.has(option.value) || (option.value === 'quota_floor' && !usesAgentQuota) || (option.value === 'target_unavailable' && editor.targetType !== 'existing')}>
                                {program&&option.value==='success_count'?'成功执行达到':option.label}
                              </option>
                            ))}
                          </select>

                          {condition.type === 'absolute_time' && <input aria-label="指定停止日期时间" type="datetime-local" value={condition.value} onChange={(event) => updateStopCondition(condition.id, { value: event.target.value })} className={fieldClass} style={fieldStyle} />}
                          {numeric && <div className="flex items-center gap-2"><input aria-label={condition.type === 'quota_floor' ? '周额度下限' : condition.type === 'success_count' ? '成功派发次数' : '连续失败次数'} type="number" min={1} max={condition.type === 'quota_floor' ? 100 : 1000000} value={condition.value} onChange={(event) => updateStopCondition(condition.id, { value: event.target.value })} className={fieldClass} style={fieldStyle} /><span className="w-5 shrink-0 text-ui-11" style={{ color: 'var(--text-muted)' }}>{condition.type === 'quota_floor' ? '%' : '次'}</span></div>}
                          {condition.type === 'target_unavailable' && <div className="rounded-lg border px-3 py-2 text-xs" style={{ borderColor: 'var(--border)', background: 'var(--bg-tertiary)', color: 'var(--text-secondary)' }}>立即停止任务</div>}

                          <button type="button" aria-label={`删除停止条件 ${index + 1}`} onClick={() => removeStopCondition(condition.id)} className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-red-500/10" style={{ color: 'var(--text-muted)' }}><XCircle className="h-4 w-4" /></button>
                        </div>
                      );
                    })}
                  </div>
                )}

                {editor.stopConditions.some((condition) => condition.type === 'quota_floor') && usesAgentQuota && (
                  <div className="mt-2 flex items-center gap-3 rounded-lg border px-3 py-2" style={{ borderColor: 'color-mix(in srgb, var(--accent) 25%, var(--border))', background: 'var(--bg-secondary)' }}>
                    <Gauge className="h-3.5 w-3.5 shrink-0" style={{ color: 'var(--accent)' }} />
                    {quotaQuery.isLoading ? <span className="text-ui-10" style={{ color: 'var(--text-muted)' }}>正在读取周额度…</span> : quotaQuery.data?.quota ? <><span className="text-ui-10" style={{ color: 'var(--text-secondary)' }}>当前剩余</span><span className="font-mono text-xs tabular-nums">{metricText(quotaQuery.data.quota.remainingPercent, quotaColor(quotaQuery.data.quota.remainingPercent))}%</span><span className="ml-auto text-ui-9" style={{ color: 'var(--text-muted)' }}>重置 {formatEpochSeconds(quotaQuery.data.quota.resetsAt)}</span></> : <span className="text-ui-10" style={{ color: 'var(--error)' }}>{quotaQuery.data?.reason === 'not_applicable' ? '当前认证方式不提供账号额度' : quotaQuery.error instanceof Error ? quotaQuery.error.message : '无法读取额度'}</span>}
                  </div>
                )}

                {selectedTask && (selectedTask.successful_runs > 0 || selectedTask.consecutive_failures > 0) && <p className="mt-2 font-mono text-ui-9 tabular-nums" style={{ color: 'var(--text-muted)' }}>{program?"执行成功":"成功派发"} {selectedTask.successful_runs} 次 · {program?"连续执行失败":"连续派发失败"} {selectedTask.consecutive_failures} 次</p>}
              </section>
              </details>
              </div>
            </div>

            <ScheduleNotices project={executionId} agent={!channelTarget&&editor.targetType==='existing'?editor.targetSessionId:undefined}
              program={!!program} value={notice} change={value=>{setNotice(value);setNoticeEdited(true)}}
              legacyChat={!!source&&channelTarget&&!program&&!source.notification&&!noticeEdited}/>
          </section>
          </div>
          <div className="mt-3" role={program?.steps?'tabpanel':undefined} id={program?.steps?`${formId}-workflow`:undefined} aria-labelledby={program?.steps?`${formId}-workflow-tab`:undefined} hidden={tab !== (program?.steps?'workflow':'settings')}>
            <div className="compact-form space-y-3">
            {program?.steps && source?.program?.analyze && source.program.analyze!=='never' && (
              <p className="text-xs text-[var(--text-secondary)]">保存后由 AI 阶段接替原来的自动分析。请在阶段中确认触发条件和提示词。</p>
            )}
            {program && <ProgramEditor active={activeStage} select={selectStage} key={executionId} config={program} change={setProgram}
              projectId={executionId ?? ''} root={executionRoot ?? (!channelTarget ? project?.path : undefined)}
              projects={channelTarget ? candidates : undefined} fixed={!!editor.id}
              projectStatus={executionProjects.isError ? '读取执行项目失败' : executionProjects.isFetching ? '正在加载项目' : undefined}/>}
            {usesAgent && !program?.steps && <ScheduleText
              buttonRef={promptButton}
              label={program ? '分析提示词' : '提示词'}
              value={editor.prompt}
              change={prompt => setEditor({ ...editor, prompt })}
              maxLength={100000}
              placeholder={program ? '分析提示词（可选）' : '到时间后发送给 agent 的完整指令…'}
            />}

            </div>
          </div>
  </>;

  return <ScheduleSubmission options={saveOptions}>
    {saveMutation => <ScheduleDialog
        className="schedule-dialog"
        title={editor.id ? '编辑定时任务' : '新建定时任务'}
        onClose={onClose}
        initialFocus={showRuns ? undefined : nameInput}
        busy={saveMutation.isPending}
        actions={<div className="flex shrink-0 items-center gap-3">
          <label className="flex items-center gap-1.5 whitespace-nowrap text-xs"><StatusToggle disabled={saveMutation.isPending} aria-label="启用" checked={editor.enabled} onChange={(event) => setEditor({ ...editor, enabled: event.target.checked })} /></label>
          {boundSession && <TableActionButton disabled={saveMutation.isPending} onClick={onClose}>取消</TableActionButton>}
          <button type="submit" form={formId} disabled={saveMutation.isPending} className="flex h-8 items-center gap-1.5 rounded border px-3 text-xs font-medium disabled:opacity-50">
            {saveMutation.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            {editor.id ? '保存更改' : '创建任务'}
          </button>
        </div>}
      >
        {(selectedTask || program?.steps) && <ScheduleTabs formId={formId} tab={tab} setTab={setTab} hasRuns={!!selectedTask} workflow={!!program?.steps}/>}
        {saveMutation.error && <p id={formId + '-error'} tabIndex={-1} role="alert" className="mb-3 text-xs text-[var(--error)]">{saveMutation.error.message}</p>}
        <form id={formId} className="schedule-editor" onInvalid={event => {
          const field=event.target as HTMLElement;
          if (field!==event.currentTarget.querySelector('input:invalid,select:invalid,textarea:invalid')) return;
          const page=field.closest('[role=tabpanel]')?.id===formId+'-workflow'?'workflow':'settings';
          if(tab!==page)flushSync(()=>setTab(page));
          field.closest('details')?.setAttribute('open','');
        }} onSubmit={event => {
          event.preventDefault();
          if (saveMutation.isPending) return;
          if (error) {
            if(tab!=='settings')flushSync(()=>setTab('settings'));
            event.currentTarget.querySelector<HTMLElement>('.schedule-cycle [role=alert]')?.focus();
            return;
          }
          if ((!program && !editor.prompt.trim()) || (program?.source !== undefined && !program.source.trim())) {
            if(tab!=='settings')flushSync(()=>setTab('settings'));
            const button = program ? event.currentTarget.querySelector<HTMLButtonElement>('[data-code-editor]') : promptButton.current;
            button?.focus();
            button?.click();
            return;
          }
          saveMutation.mutate((event.nativeEvent as SubmitEvent).submitter?.getAttribute('value')==='check');
        }}>
          <fieldset disabled={saveMutation.isPending} className="min-w-0">
            {fields}
          </fieldset>
          </form>

          {selectedTask && (
            <div role="tabpanel" id={`${formId}-runs`} aria-labelledby={`${formId}-runs-tab`} hidden={tab !== 'runs'}>
              {tab==='runs'&&<ScheduleHistory task={selectedTask} sessions={sessions} tabNames={tabNames}/>}
            </div>
          )}
    </ScheduleDialog>}
  </ScheduleSubmission>;
}

function initialWorkflow(program?:ScheduledProgram, scriptsOnly=false):ScheduledProgram {
  const {runtime,script,source,timeout,args,cwd,interpreter,platform_api,execution_project_id,notify,channel_notify} = program ?? {runtime:'python',script:''};
  return {runtime:'workflow',execution_project_id,notify,channel_notify,steps:[
    {name:'执行程序',runtime:runtime==='workflow'?'python':runtime,script,source,timeout,args,cwd,interpreter,platform_api},
    scriptsOnly?{name:'处理结果',runtime:'python',source:'import sys\nprint(sys.stdin.read())'}:{name:'生成报告',runtime:'ai',prompt:'根据上一步状态 {{previous.status}} 和结果 {{previous.result}}，用 Markdown 汇报执行结论、关键数据及未完成事项。'}
  ]};
}

export function ScheduleTabs({
  formId,
  tab,
  setTab,
  hasRuns = true,
  workflow = true,
}: {
  formId: string;
  tab: string;
  setTab: (tab: string) => void;
  hasRuns?: boolean;
  workflow?: boolean;
}) {
  const tabs = [
    { id: 'settings', label: '基本设置' },
    ...(workflow ? [{ id: 'workflow', label: '任务编排' }] : []),
    ...(hasRuns ? [{ id: 'runs', label: '执行记录' }] : []),
  ];
  return (
    <div
      className="schedule-tabs"
      role="tablist"
      aria-label="定时任务"
      onKeyDown={(event) => {
        const index = tabs.findIndex((item) => item.id === tab);
        const next =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? tabs.length - 1
              : event.key === 'ArrowRight'
                ? (index + 1) % tabs.length
                : event.key === 'ArrowLeft'
                  ? (index + tabs.length - 1) % tabs.length
                  : -1;
        if (next < 0) return;
        event.preventDefault();
        setTab(tabs[next].id);
        event.currentTarget.querySelectorAll('button')[next].focus();
      }}
    >
      {tabs.map(({ id, label }) => (
        <button
          key={id}
          type="button"
          role="tab"
          id={`${formId}-${id}-tab`}
          aria-selected={tab === id}
          aria-controls={`${formId}-${id}`}
          tabIndex={tab === id ? 0 : -1}
          onClick={() => setTab(id)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export function ScheduleHistory({
  task,
  manage = true,
  sessions = [],
  tabNames = new Map<string, string>(),
}: {
  task: ScheduledTask;
  manage?: boolean;
  sessions?: readonly Session[];
  tabNames?: ReadonlyMap<string, string>;
}) {
  if (task.program) return <ProgramHistory taskId={task.id} name={task.name} manage={manage} />;
  return <DispatchHistory manage={manage} task={task} sessions={sessions} tabNames={tabNames} />;
}

function DispatchHistory({
  manage,
  task: selectedTask,
  sessions,
  tabNames,
}: {
  task: ScheduledTask;
  manage:boolean;
  sessions: readonly Session[];
  tabNames: ReadonlyMap<string, string>;
}) {
  const runsQuery = useQuery({
    queryKey: ['scheduled-task-runs', selectedTask.id],
    queryFn: () => api.scheduledTasks.runs(selectedTask.id),
    refetchInterval: 15_000,
  });

  const runTable = useTableModel(runsQuery.data?.runs ?? [], [
    {
      key: 'started',
      title: '执行时间',
      value: (run) => run.started_at,
      kind: 'date',
      format: (value) => formatScheduledDate(value == null ? null : String(value)),
    },
    { key: 'trigger', title: '触发方式', value: (run) => (run.trigger === 'manual' ? '手动执行' : '计划执行') },
    { key: 'status', title: '派发状态', value: (run) => scheduledTaskRunLabels[run.status] },
    {
      key: 'session',
      title: '目标 agent',
      value: (run) =>
        run.session_id
          ? tabNames.get(run.session_id) || sessions.find((session) => session.id === run.session_id)?.task || 'agent'
          : null,
    },
    { key: 'content', title: '派发详情', value: scheduledRunDetails },
  ]);

  return (
    <section aria-label="任务运行情况">
      <div className="mb-2 space-y-1">
        <p className="text-xs" style={{ color: 'var(--text-secondary)' }}>
          北京时间 · 下次触发：{formatScheduledDate(selectedTask.next_run_at)} · 上次派发：
          {selectedTask.last_run_at ? formatScheduledDate(selectedTask.last_run_at) : '尚未派发'}{' '}
          · 成功派发 {selectedTask.successful_runs} 次 · 连续派发失败 {selectedTask.consecutive_failures} 次
        </p>
        {(selectedTask.stop_reason ||
          selectedTask.last_error ||
          selectedTask.daily_pause_reason ||
          selectedTask.waiting_reason) && (
          <p className="text-xs" style={{ color: selectedTask.last_error ? 'var(--error)' : 'var(--text-secondary)' }}>
            {selectedTask.stop_reason ||
              selectedTask.last_error ||
              selectedTask.daily_pause_reason ||
              selectedTask.waiting_reason}
          </p>
        )}
      </div>
      <DataTable
        label="定时任务执行记录"
        model={runTable}
        minWidth={800}
        columnWidths={['w-[172px]', 'w-[124px]', 'w-[124px]', 'w-[140px]', 'auto']}
        className="max-h-[calc(100dvh-210px)]"
        loading={runsQuery.isLoading}
        error={runsQuery.isError ? '执行记录加载失败' : undefined}
        onRetry={() => {
          void runsQuery.refetch();
        }}
        empty={runTable.rows.length === 0}
        emptyMessage={runTable.active ? '没有匹配的执行记录' : '还没有执行记录'}
      >
        {runTable.rows.map((run) => (
          <tr key={run.id}>
            <td className="font-mono tabular-nums">
              {formatScheduledDate(run.started_at, true)}
            </td>
            <td>{run.trigger === 'manual' ? '手动执行' : '计划执行'}</td>
            <td
              style={{
                color:
                  run.status === 'success'
                    ? 'var(--success)'
                    : run.status === 'failed'
                      ? 'var(--error)'
                      : 'var(--text-secondary)',
              }}
            >
              {scheduledTaskRunLabels[run.status]}
              {outcomeText(run) && <div className="text-xs text-[var(--text-secondary)]">{outcomeText(run)}</div>}
            </td>
            <td className="truncate">
              {run.session_id
                ? tabNames.get(run.session_id) ||
                  sessions.find((session) => session.id === run.session_id)?.task ||
                  'agent'
                : '—'}
            </td>
            <td className="break-words leading-relaxed">{scheduledRunDetails(run)}<DeliveryDetails run={run} manage={manage}/>
              <details><summary className="cursor-pointer">运行信息</summary>
                <div>运行 ID · {run.id}</div>
                {run.execution?.turn_id && <div>轮次 · {run.execution.turn_id}</div>}
                {run.execution?.message_id && <div>结果消息 · {run.execution.message_id}</div>}
              </details></td>
          </tr>
        ))}
      </DataTable>
    </section>
  );
}

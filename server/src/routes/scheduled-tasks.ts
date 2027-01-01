import {handoffStopMessages} from '../shared/quota-handoff-progress.js';
import { z } from 'zod';
import { inputErrorFields, scheduledRunsQuery, runDetailConflict } from './agent-docs-inputs.js';
import {scheduleNotification,type ScheduleNotification} from '../shared/schedule-notification.js';
import {validateNotice} from '../services/scheduled-notices.js';
import {deniedFeature,featureLimits} from '../services/feature-permissions.js';
import {userHasPermission} from '../services/rbac.js';
import {executionProject,programRoot,programSchema,validateProgram,stopProgram,type Program} from '../services/program-execution.js';
import {programLogPage, removeProgramLogs, restoreProgramOutput} from '../services/program-logs.js';
import {programFeed} from '../services/program-results.js';
import {canExecuteSchedule,scheduleBusy} from '../services/scheduled-task-runner.js';
import {resolveScheduledLaunch} from '../services/agent-launch.js';
import type {ModelPreference} from '../services/agents/types.js';
import {sendAgentQuota} from '../services/agents/quota-response.js';
import {agentDescriptors,getAgent,defaultProjectAgent} from '../services/agents/index.js';
import {canScheduleChannelSession,targetSupportsQuota} from '../services/agents/scheduling.js';
import {FastifyPluginAsync} from 'fastify';
import {nanoid} from 'nanoid';
import {getDb} from '../db/index.js';
import {userCanUseSessionTool,userCanUseToolForProject,userOwnsProject,userProjectIds} from '../auth.js';
import {nextScheduledAt,parseClock,validateSchedule,validateDailyWindow,type ScheduleKind} from '../shared/schedule.js';
import {flattenTaskConditions,parseTaskConditions,validateTaskConditions,type TaskConditionGroup} from '../services/scheduled-task-conditions.js';
import {runScheduledTask,scheduledTasksChanged,type ScheduledInactivePolicy,type ScheduledNewMode,type ScheduledTargetType,type ScheduledTaskRow,} from '../services/scheduled-task-runner.js';

import {isSessionRecordDeleting} from '../services/session-manager.js';
import {isSessionTabHidden} from '../services/session-tabs.js';

interface ScheduledTaskInput {
  notification?:ScheduleNotification|null;
  program?: Program|null;
  project_id: string | null;
  name: string;
  prompt: string;
  schedule_kind: ScheduleKind;
  missed_policy?: 'latest' | 'skip';
  schedule_value: string;
  timezone: string;
  target_type: ScheduledTargetType;
  target_session_id?: string | null;
  new_mode?: ScheduledNewMode | null;
  new_cli_type?: string | null;
  new_environment_id?: string | null;
  new_model_preference?: ModelPreference | null;
  inactive_policy?: ScheduledInactivePolicy;
  stop_at?: string | null;
  daily_stop_time?: string | null;
  daily_start_time?: string | null;
  daily_end_time?: string | null;
  start_conditions?: TaskConditionGroup | null;
  daily_stop_conditions?: TaskConditionGroup | null;
  condition_unmet_policy?: 'wait' | 'skip';
  max_successful_runs?: number | null;
  quota_remaining_below?: number | null;
  max_consecutive_failures?: number | null;
  stop_on_target_unavailable?: boolean;
  enabled?: boolean;
}

const scheduleKinds = new Set(['interval', 'daily', 'weekly', 'cron', 'once']);
const targetTypes = new Set(['existing', 'new']);


function validateRawInput(raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return '请求内容必须是对象';
  const value = raw as Record<string, unknown>;
  if (value.missed_policy !== undefined && value.missed_policy !== 'latest' && value.missed_policy !== 'skip') return '错过计划策略无效';
  for (const key of ['name', 'prompt', 'schedule_kind', 'schedule_value', 'timezone', 'target_type', 'inactive_policy', 'condition_unmet_policy']) {
    if (value[key] !== undefined && typeof value[key] !== 'string') return `${key} 必须是字符串`;
  }
  for (const key of ['project_id', 'target_session_id', 'new_mode', 'new_cli_type', 'new_environment_id', 'stop_at', 'daily_stop_time', 'daily_start_time', 'daily_end_time']) {
    if (value[key] !== undefined && value[key] !== null && typeof value[key] !== 'string') return `${key} 必须是字符串或 null`;
  }
  for (const key of ['max_successful_runs', 'quota_remaining_below', 'max_consecutive_failures']) {
    if (value[key] !== undefined && value[key] !== null && typeof value[key] !== 'number') return `${key} 必须是数字或 null`;
  }
  for (const key of ['enabled', 'stop_on_target_unavailable']) {
    if (value[key] !== undefined && typeof value[key] !== 'boolean') return `${key} 必须是布尔值`;
  }
  if(value.notification!=null&&!scheduleNotification.safeParse(value.notification).success)return '通知设置无效，请检查通知策略、判断条件和接收范围';
  if(value.program!=null&&!programSchema.safeParse(value.program).success)return '程序参数无效，请检查语言、路径、参数及超时时间';
  const pref = value.new_model_preference;
  if (pref !== undefined && pref !== null) {
    if (typeof pref !== 'object' || Array.isArray(pref)) return '模型参数无效';
    const p = pref as Record<string, unknown>;
    if (typeof p.model !== 'string' || !p.model.trim() || p.model.length > 200 || typeof p.effort !== 'string' || p.effort.length > 100 || (p.provider !== undefined && (typeof p.provider !== 'string' || p.provider.length > 200)) || (p.service_tier !== undefined && (typeof p.service_tier !== 'string' || p.service_tier.length > 100))) return '模型参数无效';
  }
  return null;
}

// Both the dashboard and agent directory must pick the same run, including
// ties. Only fetch execution evidence after selecting the agent's page.
export const scheduledDirectoryOrder = 'enabled DESC, next_run_at ASC, created_at DESC, rowid ASC';
const latestRunSql = `(SELECT json_object('id',r.id,'status',r.status,'started_at',r.started_at,
        'state',CASE WHEN json_valid(r.execution) THEN json_extract(r.execution,'$.state') END,
        'business_level',CASE WHEN json_valid(p.result) THEN json_extract(p.result,'$.level') END,
        'deliveries',(SELECT json_group_array(o.status) FROM platform_ai_outbox o WHERE o.schedule_run_id=r.id))
        FROM scheduled_task_runs r LEFT JOIN program_results p ON p.run_id=r.id WHERE r.task_id=scheduled_tasks.id
        ORDER BY r.started_at DESC,r.rowid DESC LIMIT 1)`;

function visibleLatestRun(userId:string, task:Pick<ScheduledTaskRow,'program'|'project_id'|'target_session_id'>, latest:string|null) {
  const run = latest ? JSON.parse(latest) : null;
  if (task.program && run) {
    try { programRoot(userId,task); }
    catch {
      // A task owner can lose access to the execution project after a run.
      delete run.business_level;
      delete run.deliveries;
    }
  }
  return run;
}

type DirectoryTask = Pick<ScheduledTaskRow, 'id'|'project_id'|'name'|'enabled'|'schedule_kind'|'schedule_value'|
  'timezone'|'target_type'|'target_session_id'|'next_run_at'|'last_run_at'|'last_status'|'missed_policy'>;

export function scheduledSummary({ id, project_id, name, enabled, schedule_kind, schedule_value, timezone, target_type,
  target_session_id, next_run_at, last_run_at, last_status, missed_policy, latest_run }: DirectoryTask & {latest_run?:unknown}) {
  return { id, project_id, name, enabled: !!enabled, schedule_kind, schedule_value, timezone, target_type,
    target_session_id, next_run_at, last_run_at, last_status, missed_policy, latest_run };
}

// Keep the sort/limit on narrow columns. Only fetch settings or latest runs for the selected page.
export function scheduledSummaryPage(userId:string, scope:ReturnType<typeof scheduleDirectoryScope>, limit:number, offset:number) {
  const ids=getDb().prepare(`SELECT id FROM scheduled_tasks WHERE ${scope.where}
    ORDER BY ${scheduledDirectoryOrder} LIMIT ? OFFSET ?`).pluck().all(...scope.args,limit+1,offset) as string[];
  return {tasks:scheduledPageDetails(userId,ids.slice(0,limit)),next_offset:ids.length>limit?offset+limit:null};
}

export function scheduledPageDetails(userId:string, ids:string[]) {
  if (!ids.length) return [];
  const rows = getDb().prepare(`
    SELECT id,project_id,name,enabled,schedule_kind,schedule_value,timezone,target_type,
           target_session_id,next_run_at,last_run_at,last_status,missed_policy,program,${latestRunSql} AS latest
    FROM scheduled_tasks WHERE user_id=? AND id IN (SELECT value FROM json_each(?))
    ORDER BY ${scheduledDirectoryOrder}
  `).all(userId,JSON.stringify(ids)) as Array<DirectoryTask & {program:string|null;latest:string|null}>;
  return rows.map(({latest,...task}) => scheduledSummary({...task,latest_run:visibleLatestRun(userId,task,latest)}));
}

export function taskForUser(id: string, userId: string): ScheduledTaskRow | undefined {
  return getDb().prepare('SELECT * FROM scheduled_tasks WHERE id = ? AND user_id = ?').get(id, userId) as ScheduledTaskRow | undefined;
}

// An unreadable execution receipt cannot establish an answer state. Preserve
// the dispatch result and omit the unavailable evidence on both read paths.
function executionEvidence(value: string | null) {
  if (!value) return undefined;
  try {
    const data = JSON.parse(value);
    if (!data || typeof data.state !== 'string') return undefined;
    delete data.failure_session_id;
    return data;
  } catch { return undefined; }
}

function dispatchReason(reason: string | null): string | null {
  return reason?.replace(/^已完成 (\d+) 次成功执行$/, '已成功派发 $1 次')
    .replaceAll('标签页', ' agent ')
    .replace(/ agent (?=[，。！？：；、）]|$)/g, ' agent') ?? null;
}

function usesPlatformApi(program?: Program | null) {
  return program?.platform_api || program?.steps?.some(step => step.runtime !== 'ai' && step.platform_api);
}

function perRunProgram(program: Program): Program {
  const {period, ...config} = program;
  return { ...config, display: 'each' };
}

export function taskResponse(task: ScheduledTaskRow | undefined) {
  return task && { ...task, notification:task.notification?JSON.parse(task.notification):null,program:task.program?perRunProgram(JSON.parse(task.program)):null, stop_reason: dispatchReason(task.stop_reason),
    last_error: dispatchReason(task.last_error), waiting_reason: dispatchReason(task.waiting_reason), daily_pause_reason: dispatchReason(task.daily_pause_reason),
    new_model_preference: task.new_model_preference ? JSON.parse(task.new_model_preference) : null,
    start_conditions: parseTaskConditions(task.start_conditions), daily_stop_conditions: parseTaskConditions(task.daily_stop_conditions) };
}

async function validateTarget(userId: string, input: ScheduledTaskInput): Promise<string | null> {
  if (input.project_id !== null && !userOwnsProject(userId, input.project_id)) return '项目不存在或无权访问';
  if (!targetTypes.has(input.target_type)) return '目标类型无效';

  if (input.target_type === 'existing') {
    if (!input.target_session_id) return '请选择目标 agent';
    const session = getDb().prepare(`
      SELECT project_id, created_by_user_id, mode, COALESCE(native_session_id,codex_session_id,claude_session_id) AS native_id FROM sessions WHERE id = ?
    `).get(input.target_session_id) as { project_id: string | null; created_by_user_id: string | null; mode:string; native_id:string|null } | undefined;
    if (!session || session.project_id !== input.project_id || session.created_by_user_id !== userId) {
      return '目标 agent 不存在或不属于当前用户';
    }
    if(session.mode==='terminal'&&!session.native_id)return '目标记录没有关联的对话';
    if (input.project_id === null && !canScheduleChannelSession(input.target_session_id, userId)) {
      return '渠道会话不存在或无权发送';
    }
    if (isSessionRecordDeleting(input.target_session_id) || (input.enabled &&
      input.project_id !== null && isSessionTabHidden(input.target_session_id, userId, input.project_id))) {
      return '目标 agent 已关闭或正在删除，请重新选择目标 agent';
    }
    return null;
  }

  if (input.project_id === null) return '新建 agent 需要指定项目';
  const mode = input.new_mode ?? 'session';
  if (mode !== 'session') return '新 agent 类型无效';
  try {
    await resolveScheduledLaunch(userId,input.project_id,input);
  } catch (error) {
    return error instanceof Error ? error.message : '启动配置不可用';
  }
  return null;
}


function normalizeInput(raw: Partial<ScheduledTaskInput>, base?: ScheduledTaskRow): ScheduledTaskInput {
  return {
    notification:raw.notification!==undefined?raw.notification:base?.notification?JSON.parse(base.notification):null,
    program:raw.program!==undefined?(raw.program?perRunProgram(raw.program):null):base?.program?perRunProgram(JSON.parse(base.program)):null,
    project_id: raw.project_id !== undefined ? raw.project_id : base?.project_id ?? null,
    name: raw.name ?? base?.name ?? '',
    prompt: raw.prompt ?? base?.prompt ?? '',
    missed_policy: raw.missed_policy ?? base?.missed_policy ?? 'latest',
    schedule_kind: raw.schedule_kind ?? base?.schedule_kind ?? 'daily',
    schedule_value: raw.schedule_value ?? base?.schedule_value ?? '09:00',
    timezone: raw.timezone ?? base?.timezone ?? 'UTC',
    target_type: raw.target_type ?? base?.target_type ?? 'new',
    target_session_id: raw.target_session_id !== undefined ? raw.target_session_id : base?.target_session_id,
    new_mode: raw.new_mode !== undefined ? raw.new_mode : base?.new_mode,
    new_cli_type: raw.new_cli_type !== undefined ? raw.new_cli_type : base?.new_cli_type,
    new_environment_id: raw.new_environment_id !== undefined ? raw.new_environment_id : base?.new_environment_id,
    new_model_preference: raw.new_model_preference !== undefined ? raw.new_model_preference : base?.new_model_preference ? JSON.parse(base.new_model_preference) : null,
    inactive_policy: raw.inactive_policy ?? base?.inactive_policy ?? 'resume',
    stop_at: raw.stop_at !== undefined ? raw.stop_at : base?.stop_at,
    daily_stop_time: raw.daily_stop_time !== undefined ? raw.daily_stop_time : base?.daily_stop_time,
    daily_start_time: raw.daily_start_time !== undefined ? raw.daily_start_time : base?.daily_start_time,
    daily_end_time: raw.daily_end_time !== undefined ? raw.daily_end_time : base?.daily_end_time,
    start_conditions: raw.start_conditions !== undefined ? raw.start_conditions : parseTaskConditions(base?.start_conditions),
    daily_stop_conditions: raw.daily_stop_conditions !== undefined ? raw.daily_stop_conditions : parseTaskConditions(base?.daily_stop_conditions),
    condition_unmet_policy: raw.condition_unmet_policy ?? base?.condition_unmet_policy ?? 'skip',
    max_successful_runs: raw.max_successful_runs !== undefined ? raw.max_successful_runs : base?.max_successful_runs,
    quota_remaining_below: raw.quota_remaining_below !== undefined ? raw.quota_remaining_below : base?.quota_remaining_below,
    max_consecutive_failures: raw.max_consecutive_failures !== undefined ? raw.max_consecutive_failures : base?.max_consecutive_failures,
    stop_on_target_unavailable: raw.stop_on_target_unavailable !== undefined
      ? raw.stop_on_target_unavailable
      : base ? !!base.stop_on_target_unavailable : false,
    enabled: raw.enabled !== undefined ? raw.enabled : base ? !!base.enabled : true,
  };
}

async function validateInput(userId: string, input: ScheduledTaskInput): Promise<string | null> {
  if (!input.name.trim() || input.name.trim().length > 120) return '任务名称必须为 1–120 个字符';
  if(input.program) {
    if(input.target_type!=='existing')return '程序结果须绑定现有 agent 或渠道会话';
    if(input.quota_remaining_below)return '程序任务不使用模型额度条件';
    try {validateProgram(programRoot(userId,input),input.program);} catch(e){return e instanceof Error?e.message:'程序设置无效';}
  }
  if ((!input.program&&!input.prompt.trim()) || input.prompt.length > 100_000) return '提示词必须为 1–100000 个字符';
  if (!scheduleKinds.has(input.schedule_kind)) return '周期类型无效';
  if (input.inactive_policy !== 'resume' && input.inactive_policy !== 'fail') return 'agent 失效策略无效';
  try {
    input.schedule_value = validateSchedule(input.schedule_kind, input.schedule_value, input.timezone);
    validateDailyWindow(input.schedule_kind, input);
    if (input.enabled && input.schedule_kind === 'once') {
      const at = nextScheduledAt('once', input.schedule_value, input.timezone);
      if (input.stop_at && Date.parse(input.stop_at) <= Date.parse(at)) return '截止时间必须晚于单次执行时间';
    }
    validateTaskConditions(input.start_conditions, input.timezone, 'start', input.target_type === 'existing');
    if(input.program && flattenTaskConditions(input.daily_stop_conditions ?? null).some(c=>['completed_today','execution_failures_today'].includes(c.type)))return '回答完成和失败条件仅适用于提示词任务';
    validateTaskConditions(input.daily_stop_conditions, input.timezone, 'stop', input.target_type === 'existing');
    if (!['wait', 'skip'].includes(input.condition_unmet_policy ?? 'wait')) throw new Error('请选择等待条件满足或跳过本次执行');
  } catch (error) {
    return error instanceof Error ? error.message : '周期设置无效';
  }
  const targetError = await validateTarget(userId, input);
  if (targetError) return targetError;
  const noticeError=validateNotice(userId,input);
  if(noticeError)return noticeError;
  if (flattenTaskConditions(input.daily_stop_conditions ?? null).some((condition) => condition.type === 'quota_below') && (input.program||!targetSupportsQuota(input))) return '所选 Agent 不支持额度条件';
  if (input.stop_at != null) {
    const stopAt = Date.parse(input.stop_at);
    if (!Number.isFinite(stopAt)) return '截止时间无效';
    if (input.enabled && stopAt <= Date.now()) return '启用任务时，截止时间必须晚于当前时间';
  }
  if (input.daily_stop_time != null) {
    try {
      parseClock(input.daily_stop_time);
    } catch {
      return '每日停止时间必须是有效的 HH:mm 时间';
    }
  }
  for (const [value, label] of [
    [input.max_successful_runs, '成功派发次数'],
    [input.max_consecutive_failures, '连续失败次数'],
  ] as const) {
    if (value != null && (!Number.isInteger(value) || value < 1 || value > 1_000_000)) return `${label}必须为 1–1000000 的整数`;
  }
  if (input.quota_remaining_below != null) {
    if (!Number.isInteger(input.quota_remaining_below) || input.quota_remaining_below < 1 || input.quota_remaining_below > 100) {
      return '周额度下限必须为 1–100 的整数';
    }
    if (!targetSupportsQuota(input)) return '所选 Agent 不支持额度条件';
  }
  if (input.stop_on_target_unavailable && input.target_type !== 'existing') {
    return '目标 agent 不可用停止条件仅适用于现有 agent';
  }
  return null;
}

// A single project lookup must check existence as well as authorization:
// administrators may have tool access even if the project no longer exists.
export function visibleScheduleProject(userId:string, projectId:string) {
  return !!getDb().prepare('SELECT 1 FROM projects WHERE id=?').get(projectId) && userOwnsProject(userId,projectId);
}

const projectQuery = z.strictObject({project_id:z.string().trim().min(1)});
const quotaQuery = projectQuery.extend({agent_id:z.string().trim().min(1)});
// Filter before counting or paging, for both summaries and full settings.
export function scheduleDirectoryScope(userId: string, projectId?: string) {
  return {
    where: projectId ? 'user_id=? AND project_id=?'
      : 'user_id=? AND (project_id IS NULL OR project_id IN (SELECT value FROM json_each(?)))',
    args: [userId, projectId ?? JSON.stringify([...userProjectIds(userId)])],
  };
}

const listQuery = projectQuery.partial().extend({
  view:z.enum(['summary','full']).optional(),
  limit:z.string().regex(/^(?:[1-9][0-9]?|100)$/).transform(Number).optional(),
  offset:z.string().regex(/^\d{1,9}$/).transform(Number).optional(),
});
const logNumber = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative());
const programLogQuery = z.strictObject({ stage: logNumber.optional(), after: logNumber.optional() });

function queryError(error:z.ZodError) {
  const fields=inputErrorFields(error);
  return {error:'缺少或无效的查询参数 '+fields.join(', '),fields};
}

export const scheduledTaskRoutes: FastifyPluginAsync = async (app) => {
  app.get<{Params:{agent:string};Querystring:{refresh?:string}}>('/agent-quota/:agent',async(req,reply)=>sendAgentQuota(reply,()=>getAgent(req.params.agent).quota.read(req.query.refresh==='true')));
  app.get<{Querystring:{project_id?:string;agent_id?:string}}>('/scheduled-tasks/agent-quota',async(req,reply)=>{
    const input=quotaQuery.safeParse(req.query);
    if (!input.success) return reply.code(400).send(queryError(input.error));
    const {project_id:project,agent_id:agent}=input.data;
    if(!visibleScheduleProject(req.user!.id,project))return reply.code(404).send({error:'找不到可访问的项目'});
    if (!agentDescriptors().some(({id})=>id===agent)) return reply.code(404).send({error:'找不到该 Agent'});
    if(!userCanUseToolForProject(req.user!.id,project,'session',agent))return reply.code(403).send({error:'当前项目未授权使用此 Agent'});
    return sendAgentQuota(reply,()=>getAgent(agent).quota.read());
  });
  app.get('/scheduled-tasks', async (req, reply) => {
    const input=listQuery.safeParse(req.query);
    if (!input.success) return reply.code(400).send(queryError(input.error));
    const {project_id,view='summary',offset=0,limit=20}=input.data;
    const userId=req.user!.id;
    if (project_id && !visibleScheduleProject(userId,project_id)) return reply.status(404).send({error:'找不到可访问的项目'});
    const scope = scheduleDirectoryScope(userId, project_id);
    const params = [...scope.args,limit+1,offset];
    const range=`FROM scheduled_tasks WHERE ${scope.where} ORDER BY ${scheduledDirectoryOrder} LIMIT ? OFFSET ?`;
    if(view==='summary') return scheduledSummaryPage(userId,scope,limit,offset);
    const rows=getDb().prepare(`SELECT *, ${latestRunSql} AS latest ${range}`).all(...params) as (ScheduledTaskRow & {latest:string|null})[];
    const tasks=rows.slice(0,limit).map(({latest,...task})=>({
      ...taskResponse(task),latest_run:visibleLatestRun(userId,task,latest),
    }));
    return {tasks,next_offset:rows.length>limit?offset+limit:null};
  });

  app.get<{ Querystring: { session_id: string; before?: string } }>(
    '/scheduled-tasks/program-results',
    async (req, reply) => {
      const user = req.user!.id,
        id = req.query.session_id,
        before = Number(req.query.before ?? Number.MAX_SAFE_INTEGER);
      if (!id || typeof id !== 'string' || !Number.isSafeInteger(before) || before < 1)
        return reply.code(400).send({ error: '结果查询参数无效' });
      // A channel can receive programs from several projects. Authorize each project before paging.
      const projects = getDb().prepare(`
        SELECT DISTINCT project_id, coalesce(json_extract(program,'$.execution_project_id'),project_id) execution_project_id
        FROM scheduled_tasks WHERE user_id=? AND program IS NOT NULL AND target_session_id=?
      `).all(user,id) as {project_id:string|null; execution_project_id:string}[];
      if (!projects.length) return { messages: [], before: null };
      const allowed = projects.flatMap(({project_id,execution_project_id}) => {
        try {
          programRoot(user,{project_id,target_session_id:id,program:{execution_project_id}});
          return [execution_project_id];
        } catch { return []; }
      });
      if (!allowed.length) return reply.code(403).send({ error: '无权读取程序结果' });
      return programFeed(user, id, before, allowed);
    },
  );

  app.post<{ Params: { id: string }; Body: { run_id: string } }>('/scheduled-tasks/:id/stop', async (req, reply) => {
    const task = taskForUser(req.params.id, req.user!.id);
    if (!task?.program) return reply.code(404).send({ error: '程序任务不存在' });
    const id = req.body?.run_id;
    if (!id || typeof id !== 'string') return reply.code(400).send({ error: '请指定运行记录' });
    if (
      !getDb()
        .prepare("SELECT 1 FROM scheduled_task_runs WHERE task_id=? AND id=? AND status='running'")
        .get(task.id, id) ||
      !stopProgram(id)
    )
      return reply.code(409).send({ error: '该程序当前未运行' });
    return { ok: true };
  });

  app.get<{ Params: { id: string; runId: string; index: string } }>(
    '/scheduled-tasks/:id/files/:runId/:index',
    async (req, reply) => {
      const task = taskForUser(req.params.id, req.user!.id);
      if (!task?.program) return reply.code(404).send({ error: '程序任务不存在' });
      try {
        programRoot(req.user!.id, task);
      } catch {
        return reply.code(403).send({ error: '无权读取附件' });
      }
      const file = getDb()
        .prepare(
          `SELECT f.name,f.mime,f.data FROM program_files f JOIN program_results p ON f.run_id=p.run_id
        WHERE p.task_id=? AND f.run_id=? AND f.idx=?`,
        )
        .get(task.id, req.params.runId, req.params.index) as { name: string; mime: string; data: Buffer } | undefined;
      if (!file) return reply.code(404).send({ error: '文件不存在或已过期' });
      const disposition = file.mime.startsWith('image/') ? 'inline' : 'attachment';
      return reply
        .header('Cache-Control', 'private, no-store')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Disposition', disposition + "; filename*=UTF-8''" + encodeURIComponent(file.name))
        .type(file.mime)
        .send(file.data);
    },
  );

  app.get<{ Params: { id: string; runId: string } }>('/scheduled-tasks/:id/logs/:runId', async (req, reply) => {
    const parsed = programLogQuery.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send(queryError(parsed.error));
    const task = taskForUser(req.params.id, req.user!.id);
    if (!task?.program) return reply.code(404).send({error:'程序任务不存在'});
    try { programRoot(req.user!.id, task); }
    catch { return reply.code(403).send({error:'无权读取程序日志'}); }
    const run = req.params.runId;
    const receipt = getDb().prepare('SELECT finished FROM program_results WHERE run_id=? AND task_id=?')
      .get(run,task.id) as {finished:string} | undefined;
    if (!receipt) return reply.code(404).send({error:'运行记录不存在或已过期'});
    const page = await programLogPage(run, parsed.data.stage ?? 0, parsed.data.after ?? 0, !receipt.finished);
    if (!page) return reply.code(404).send({error:'没有可用的阶段日志'});
    return reply.header('Cache-Control','private, no-store').send(page);
  });

  app.get<{ Params: { id: string } }>(
    '/scheduled-tasks/:id/runs',
    async (req, reply) => {
      const parsed=scheduledRunsQuery.safeParse(req.query);
      if (!parsed.success) return reply.code(400).send(queryError(parsed.error));
      const query=parsed.data;
      const conflict=runDetailConflict(query);
      if (conflict) return reply.code(400).send(conflict);
      const task = getDb().prepare(`
        SELECT id,project_id,target_session_id,program FROM scheduled_tasks WHERE id=? AND user_id=?
      `).get(req.params.id,req.user!.id) as Pick<ScheduledTaskRow,'id'|'project_id'|'target_session_id'|'program'> | undefined;
      if (!task || (task.project_id !== null && !visibleScheduleProject(req.user!.id, task.project_id)))
        return reply.status(404).send({ error: '定时任务不存在' });
      if (task.program) {
        try {
          programRoot(req.user!.id, task);
        } catch {
          return reply.code(403).send({ error: '无权读取程序结果' });
        }
      }
      const summary=!query.run_id && query.view!=='full';
      const limit=Number(query.limit ?? (summary?10:50));
      const before=query.before ?? null, id=query.run_id ?? null;
      const anchor=before===null ? undefined : getDb().prepare('SELECT started_at,rowid FROM scheduled_task_runs WHERE task_id=? AND id=?').get(task.id,before) as {started_at:string;rowid:number}|undefined;
      if(before!==null && !anchor)return reply.code(409).send({error:'运行记录已变化，请重新查询'});
      // Use separate indexable predicates for direct ID reads and keyset paging.
      // ORs with nullable parameters force a scan of every newer occurrence.
      const range=`FROM scheduled_task_runs r LEFT JOIN program_results p ON p.run_id=r.id
        WHERE r.task_id=@task ${id!==null?'AND r.id=@id':''}
        ${anchor?'AND (r.started_at,r.rowid)<(@time,@position)':''}
        ORDER BY r.started_at DESC,r.rowid DESC LIMIT @count`;
      const args={id,task:task.id,owner:req.user!.id,target:task.target_session_id,count:limit+1,time:anchor?.started_at??null,position:anchor?.rowid??null};
      // A queued receipt may fail later. Match only the exact failed turn,
      // including ownership, before returning an allowlisted explanation.
      // Legacy failures lack the original retry key. Use the task target
      // only if deleting the archived session also cleared the run FK.
      const retryTable=getDb().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_retries'").get();
      const stop=retryTable?`CASE WHEN json_valid(r.execution) THEN CASE WHEN json_extract(r.execution,'$.state')='failed' AND r.error IS NULL THEN
        (SELECT json_extract(c.data,'$.stop_reason') FROM conversation_retries c
         WHERE c.session_id=COALESCE(json_extract(r.execution,'$.failure_session_id'),r.session_id,@target) AND c.native_id=json_extract(r.execution,'$.native_id')
           AND c.root_turn_id=json_extract(r.execution,'$.turn_id') AND json_valid(c.data)
           AND json_extract(c.data,'$.user_id')=@owner AND json_extract(c.data,'$.action')='quota_handoff'
           AND json_extract(c.data,'$.status')='cancelled') END END`:'NULL';
      const runError=(reason:string|null,code:string|null)=>dispatchReason(reason) ??
        (code && Object.hasOwn(handoffStopMessages,code) ? handoffStopMessages[code as keyof typeof handoffStopMessages] : null);
      if(summary){
        const rows=getDb().prepare(`SELECT r.id,r.started_at,r.status,r.error,${stop} handoff_stop,
          CASE WHEN json_valid(r.execution) THEN json_extract(r.execution,'$.state') END execution,
          json_extract(p.result,'$.level') business_level,
          (SELECT json_group_array(DISTINCT o.status) FROM platform_ai_outbox o WHERE o.schedule_run_id=r.id) deliveries
          ${range}`).all(args) as Array<{id:string;started_at:string;status:string;error:string|null;handoff_stop:string|null;execution:string|null;business_level:string|null;deliveries:string}>;
        return {runs:rows.slice(0,limit).map(row=>({
          id:row.id,started_at:row.started_at,status:row.status,
          execution: row.execution ? {state:row.execution} : undefined,
          error:runError(row.error,row.handoff_stop)?.slice(0,240),
          ...(row.business_level && {business_level:row.business_level}),
          ...(row.deliveries!=='[]' && {deliveries:JSON.parse(row.deliveries)}),
        })),...(rows.length>limit && {next_before:rows[limit-1].id})};
      }
      const runs = getDb()
        .prepare(
          `SELECT r.*,p.name,p.finished,p.analysis,${stop} handoff_stop,
        json_extract(p.result,'$.level') business_level,
        (SELECT json_group_array(o.status) FROM platform_ai_outbox o WHERE o.schedule_run_id=r.id) deliveries,
        (SELECT json_group_array(json_object('id',o.id,'name',json_extract(o.reply_context,'$.recipient_name'),'status',o.status,
          'error',o.error,'sent_at',json_extract(o.reply_context,'$.sent_at'))) FROM platform_ai_outbox o WHERE o.schedule_run_id=r.id) delivery_details,
        (SELECT a.status FROM platform_ai_schedule_receipts x JOIN platform_ai_tasks a ON a.id=x.task_id WHERE x.run_id=r.id) observation,
        CASE WHEN @id IS NULL THEN json_extract(p.result,'$.summary') END summary,
        CASE WHEN @id IS NOT NULL THEN p.result END result,
        CASE WHEN @id IS NOT NULL THEN p.stdout END stdout,
        CASE WHEN @id IS NOT NULL THEN p.stderr END stderr ${range}`,
        )
        .all(args) as Array<{ id:string; error: string | null; handoff_stop:string|null; result: string | null; execution:string|null; deliveries:string;delivery_details:string;notice_policy:string|null }>;
      const records = runs.slice(0,limit).map(({notice_policy,handoff_stop,...run}) => ({
          ...run,
          delivery_details:JSON.parse(run.delivery_details),
          execution: executionEvidence(run.execution),
          deliveries: JSON.parse(run.deliveries),
          result: run.result ? JSON.parse(run.result) : undefined,
          error: runError(run.error,handoff_stop),
        }));
      if (id && records[0]?.result) await restoreProgramOutput(id, records[0]);
      return { ...(runs.length>limit && {next_before:runs[limit-1].id}), runs: records };
    },
  );

  app.post<{Params:{id:string;delivery:string}}>('/scheduled-tasks/:id/deliveries/:delivery/retry',async(req,reply)=>{
    const user=req.user!.id;
    if(!userHasPermission(user,'agent_api','write')||deniedFeature(featureLimits(user),['channel_notifications','platform_ai'],'write'))
      return reply.code(403).send({error:'无权重试通知'});
    const updated=getDb().prepare(`UPDATE platform_ai_outbox SET status='pending',attempts=0,error=NULL,available_at=0
      WHERE id=? AND status='failed' AND json_extract(reply_context,'$.qq_part_started') IS NULL
      AND (dedupe_key LIKE 'project-notice:%' OR dedupe_key LIKE 'scheduled-result:%')
      AND schedule_run_id IN (SELECT r.id FROM scheduled_task_runs r JOIN scheduled_tasks t ON t.id=r.task_id WHERE t.id=? AND t.user_id=?)`)
      .run(req.params.delivery,req.params.id,user);
    if(!updated.changes)return reply.code(409).send({error:'记录不可重试或投递结果待确认'});
    scheduledTasksChanged(user);
    return {ok:true};
  });

  app.post<{ Body: ScheduledTaskInput }>('/scheduled-tasks/check', async (req,reply) => {
    const invalid = validateRawInput(req.body);
    if (invalid) return reply.code(400).send({error: invalid});
    const draft = normalizeInput(req.body);
    if (req.apiKeyGrants && usesPlatformApi(draft.program))
      return reply.code(403).send({error:'API Key 不能为程序委托用户身份'});
    const error = await validateInput(req.user!.id, draft);
    if (error) return reply.code(400).send({error});
    if (!canExecuteSchedule(req.user!.id) || (draft.project_id && draft.target_type === 'existing' &&
        !userCanUseSessionTool(req.user!.id,draft.target_session_id!,'','session','write')))
      return reply.code(403).send({error:'当前用户没有执行定时任务的权限'});
    const times: string[] = [];
    let cursor = Date.now();
    try {
      for (let i = 0; i < (draft.schedule_kind === 'once' ? 1 : 3); i++) {
        const time = nextScheduledAt(draft.schedule_kind, draft.schedule_value, draft.timezone, cursor, draft);
        cursor = Date.parse(time);
        if (draft.stop_at && cursor >= Date.parse(draft.stop_at)) break;
        times.push(time);
      }
    } catch (e) { return reply.code(400).send({error:(e as Error).message}); }
    const checks = [draft.program ? '已检查目标、程序路径、参数与阶段依赖' : '已检查目标权限和指令'];
    if (draft.program) {
      const grants = (draft.program.steps ?? [draft.program]).map(s => s.runtime === 'ai' ? undefined : s.platform_api);
      checks.push(grants.includes(true) ? '平台 API 可按本人权限读写' : grants.includes('read') ? '平台 API 只读' : '平台 API 关闭');
    }
    const count = flattenTaskConditions(draft.start_conditions ?? null).length + flattenTaskConditions(draft.daily_stop_conditions ?? null).length;
    if (count) checks.push('已校验 '+count+' 项触发与每日停止条件');
    checks.push(draft.target_type === 'new' ? '每次新建 agent' : '结果保留在目标会话');
    checks.push('未执行，实时权限、运行条件和结果需在触发时确认');
    if (!times.length) checks.push('截止前没有计划时间');
    return {ok:true, times, checks};
  });

  app.post<{ Body: ScheduledTaskInput }>('/scheduled-tasks', async (req, reply) => {
    const rawError = validateRawInput(req.body);
    if (rawError) return reply.status(400).send({ error: rawError });
    const input = normalizeInput(req.body || {});
    if (req.apiKeyGrants && usesPlatformApi(input.program))
      return reply.code(403).send({error:'API Key 不能为程序委托用户身份'});
    const error = await validateInput(req.user!.id, input);
    if (error) return reply.status(400).send({ error });
    const id = nanoid(12);
    const nextRun = input.enabled
      ? nextScheduledAt(input.schedule_kind, input.schedule_value, input.timezone, Date.now(), input)
      : null;
    const dailyStopAt = input.enabled && input.daily_stop_time
      ? nextScheduledAt('daily', input.daily_stop_time, input.timezone)
      : null;
    getDb().prepare(`
      INSERT INTO scheduled_tasks (
        id, user_id, project_id, name, prompt, schedule_kind, schedule_value, timezone,
        target_type, target_session_id, new_mode, new_cli_type, new_environment_id, new_model_preference,
        inactive_policy, stop_at, daily_stop_time, daily_stop_at, daily_start_time, daily_end_time, start_conditions, daily_stop_conditions, condition_unmet_policy, max_successful_runs, quota_remaining_below,
        max_consecutive_failures, stop_on_target_unavailable, enabled, next_run_at, program, missed_policy,notification
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      req.user!.id,
      input.project_id,
      input.name.trim(),
      input.prompt,
      input.schedule_kind,
      input.schedule_value,
      input.timezone,
      input.target_type,
      input.target_type === 'existing' ? input.target_session_id : null,
      input.target_type === 'new' ? (input.new_mode ?? 'session') : null,
      input.target_type === 'new' ? (input.new_cli_type ?? defaultProjectAgent) : null,
      input.target_type === 'new' ? input.new_environment_id ?? null : null,
      input.target_type === 'new' && input.new_model_preference ? JSON.stringify(input.new_model_preference) : null,
      input.inactive_policy ?? 'resume',
      input.stop_at ?? null,
      input.daily_stop_time ?? null,
      dailyStopAt,
      input.daily_start_time ?? null,
      input.daily_end_time ?? null,
      input.start_conditions ? JSON.stringify(input.start_conditions) : null,
      input.daily_stop_conditions ? JSON.stringify(input.daily_stop_conditions) : null,
      input.condition_unmet_policy ?? 'skip',
      input.max_successful_runs ?? null,
      input.quota_remaining_below ?? null,
      input.max_consecutive_failures ?? null,
      input.target_type === 'existing' && input.stop_on_target_unavailable ? 1 : 0,
      input.enabled ? 1 : 0,
      nextRun, input.program?JSON.stringify(input.program):null, input.missed_policy,input.notification?JSON.stringify(input.notification):null,
    );
    scheduledTasksChanged(req.user!.id);
    return { ok: true, task: taskResponse(taskForUser(id, req.user!.id)) };
  });

  app.patch<{ Params: { id: string }; Body: Partial<ScheduledTaskInput> }>('/scheduled-tasks/:id', async (req, reply) => {
    const current = taskForUser(req.params.id, req.user!.id);
    if (!current) return reply.status(404).send({ error: '定时任务不存在' });
    const rawError = validateRawInput(req.body);
    if (rawError) return reply.status(400).send({ error: rawError });
    const input = normalizeInput(req.body || {}, current);
    if (req.apiKeyGrants && usesPlatformApi(input.program))
      return reply.code(403).send({error:'API Key 不能为程序委托用户身份'});
    if (!!current.program!==!!input.program || current.program&&(executionProject(current)!==executionProject(input)||current.project_id!==input.project_id||current.target_session_id!==input.target_session_id))
      return reply.code(400).send({error:'如需更改执行方式或程序结果归属，请新建任务'});
    const pausing = req.body.enabled === false && Object.keys(req.body).length === 1;
    if((!current.program||!pausing)&&scheduleBusy(current.id))return reply.code(409).send({error:'任务正在派发或执行，请等待结束'});
    const error = pausing ? null : await validateInput(req.user!.id, input);
    if (error) return reply.status(400).send({ error });
    // Model discovery can yield while another request starts or changes this schedule.
    if (!pausing && (scheduleBusy(current.id) || JSON.stringify(taskForUser(current.id, req.user!.id)) !== JSON.stringify(current)))
      return reply.code(409).send({error:'任务状态已变化，请刷新后重试'});
    const scheduleChanged = input.schedule_kind !== current.schedule_kind
      || input.schedule_value !== current.schedule_value
      || input.timezone !== current.timezone
      || (input.daily_start_time ?? null) !== current.daily_start_time
      || (input.daily_end_time ?? null) !== current.daily_end_time
      || JSON.stringify(input.start_conditions ?? null) !== (current.start_conditions ?? 'null')
      || JSON.stringify(input.daily_stop_conditions ?? null) !== (current.daily_stop_conditions ?? 'null')
      || input.condition_unmet_policy !== current.condition_unmet_policy
      || (!!input.enabled !== !!current.enabled);
    const nextRun = !input.enabled
      ? null
      : scheduleChanged || !current.next_run_at
        ? nextScheduledAt(input.schedule_kind, input.schedule_value, input.timezone, Date.now(), input)
        : current.next_run_at;
    const dailyStopChanged = input.daily_stop_time !== current.daily_stop_time
      || input.timezone !== current.timezone
      || (!!input.enabled !== !!current.enabled);
    const dailyStopAt = !input.enabled || !input.daily_stop_time
      ? null
      : dailyStopChanged || !current.daily_stop_at
        ? nextScheduledAt('daily', input.daily_stop_time, input.timezone)
        : current.daily_stop_at;
    const restartingStoppedTask = !!input.enabled && !current.enabled && !!current.stopped_at;
    getDb().prepare(`
      UPDATE scheduled_tasks SET
        notification=?,missed_policy = ?, program = ?, project_id = ?, name = ?, prompt = ?, schedule_kind = ?, schedule_value = ?, timezone = ?,
        target_type = ?, target_session_id = ?, new_mode = ?, new_cli_type = ?, new_environment_id = ?, new_model_preference = ?,
        inactive_policy = ?, stop_at = ?, daily_stop_time = ?, daily_stop_at = ?, daily_start_time = ?, daily_end_time = ?,
        start_conditions = ?, daily_stop_conditions = ?, condition_unmet_policy = ?,
        max_successful_runs = ?, quota_remaining_below = ?,
        max_consecutive_failures = ?, stop_on_target_unavailable = ?, enabled = ?, next_run_at = ?,
        successful_runs = ?, consecutive_failures = ?, stopped_at = ?, stop_reason = ?,
        daily_paused_until = ?, daily_pause_reason = ?, waiting_reason = ?,
        updated_at = datetime('now')
      WHERE id = ? AND user_id = ?
    `).run(
      input.notification?JSON.stringify(input.notification):null,input.missed_policy, input.program?JSON.stringify(input.program):null, input.project_id,
      input.name.trim(),
      input.prompt,
      input.schedule_kind,
      input.schedule_value,
      input.timezone,
      input.target_type,
      input.target_type === 'existing' ? input.target_session_id : null,
      input.target_type === 'new' ? (input.new_mode ?? 'session') : null,
      input.target_type === 'new' ? (input.new_cli_type ?? defaultProjectAgent) : null,
      input.target_type === 'new' ? input.new_environment_id ?? null : null,
      input.target_type === 'new' && input.new_model_preference ? JSON.stringify(input.new_model_preference) : null,
      input.inactive_policy ?? 'resume',
      input.stop_at ?? null,
      input.daily_stop_time ?? null,
      dailyStopAt,
      input.daily_start_time ?? null,
      input.daily_end_time ?? null,
      input.start_conditions ? JSON.stringify(input.start_conditions) : null,
      input.daily_stop_conditions ? JSON.stringify(input.daily_stop_conditions) : null,
      input.condition_unmet_policy ?? 'skip',
      input.max_successful_runs ?? null,
      input.quota_remaining_below ?? null,
      input.max_consecutive_failures ?? null,
      input.target_type === 'existing' && input.stop_on_target_unavailable ? 1 : 0,
      input.enabled ? 1 : 0,
      nextRun,
      restartingStoppedTask ? 0 : current.successful_runs,
      restartingStoppedTask ? 0 : current.consecutive_failures,
      input.enabled ? null : current.stopped_at,
      input.enabled ? null : current.stop_reason,
      scheduleChanged ? null : current.daily_paused_until,
      scheduleChanged ? null : current.daily_pause_reason,
      scheduleChanged ? null : current.waiting_reason,
      req.params.id,
      req.user!.id,
    );
    scheduledTasksChanged(req.user!.id);
    return { ok: true, task: taskResponse(taskForUser(req.params.id, req.user!.id)) };
  });

  app.delete<{ Params: { id: string } }>('/scheduled-tasks/:id', async (req, reply) => {
    const task = taskForUser(req.params.id, req.user!.id);
    if (!task) return reply.status(404).send({error:'定时任务不存在'});
    if (scheduleBusy(task.id)) return reply.code(409).send({error:'任务正在派发或执行，请等待结束'});
    const archives = getDb().prepare('SELECT run_id FROM program_results WHERE task_id=?').all(task.id) as {run_id:string}[];
    const result = getDb().prepare('DELETE FROM scheduled_tasks WHERE id = ? AND user_id = ?')
      .run(req.params.id, req.user!.id);
    if (!result.changes) return reply.status(404).send({ error: '定时任务不存在' });
    for (const row of archives) await removeProgramLogs(row.run_id);
    scheduledTasksChanged(req.user!.id);
    return { ok: true };
  });

  app.post<{ Params: { id: string }; Querystring: { background?: string } }>('/scheduled-tasks/:id/run', async (req, reply) => {
    const task = taskForUser(req.params.id, req.user!.id);
    if (!task) return reply.status(404).send({ error: '定时任务不存在' });
    if (req.apiKeyGrants && task.program && usesPlatformApi(JSON.parse(task.program)))
      return reply.code(403).send({error:'API Key 不能以用户身份启动程序'});
    if (req.query.background !== undefined && !['true','false'].includes(req.query.background)) {
      return reply.code(400).send({error:'background must be true or false'});
    }
    let acceptedId: string | undefined;
    const completion = runScheduledTask(req.params.id, 'manual', undefined, req.query.background === 'true'
      ? runId => { acceptedId = runId; } : undefined);
    if (acceptedId) {
      void completion.catch(error => app.log.error({err:error,run_id:acceptedId},'Record manual scheduled dispatch'));
      return reply.code(202).send({ok:true,run:{id:acceptedId,status:'running',session_id:null}});
    }
    const {runId, sessionId, ...receipt} = await completion;
    const run = {...receipt, id:runId, session_id:sessionId};
    if (run.status === 'unknown') return reply.status(503).send({ error: run.error, run });
    if (run.status !== 'success' && run.status !== 'queued') return reply.status(409).send({ error: run.error, run });
    return { ok: true, run };
  });
};

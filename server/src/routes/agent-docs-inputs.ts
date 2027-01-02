import { programTimeoutHelp, scheduleValueHelp } from '../shared/schedule.js';
import {scheduleNotification} from '../shared/schedule-notification.js';
import {programSchema} from '../services/program-execution.js';
import { preferenceSignals } from '../shared/preference.js';
import { knowledgeScopes } from '../services/shared-knowledge.js';
import { z } from 'zod';
import { agentDocsBatchLimits } from '../services/agent-docs-batches.js';
import { executionSettingsPatch } from '../services/agents/model-preferences.js';
import { sharedKnowledgeMaxBodyBytes } from '../services/shared-knowledge.js';
import { taskConditionLimits, type TaskConditionGroup } from '../services/scheduled-task-conditions.js';
import { tabMemoryLimits } from '../services/tab-conversation-memory.js';

export const LIMITS = { page_size: 50, targets: 8, pending_submissions: 20, message_bytes: 48 * 1024,
  operation_retention_seconds: 7 * 24 * 60 * 60, retained_children: 500, ...agentDocsBatchLimits };
export const tabId = z.string().regex(/^[\w-]{1,100}$/);
export const workspaceProjects = z.string().max(807).transform(value=>value.split(','))
  .pipe(z.array(tabId).min(1).max(8).refine(ids=>new Set(ids).size===ids.length));
export function inputErrorFields(error: z.ZodError): string[] {
  const fields = error.issues.flatMap(issue => {
    const path = issue.path.map(String);
    if (issue.code === 'unrecognized_keys') return issue.keys.map(key => [...path, key].join('.'));
    return path.length ? [path.join('.')] : [];
  });
  return [...new Set(fields.map(field => field.slice(0, 160)))].slice(0, 8);
}
const retainedChildren = z.array(tabId).max(LIMITS.retained_children).optional();
const message = z.string().trim().min(1).max(LIMITS.message_bytes).refine(text => Buffer.byteLength(text) <= LIMITS.message_bytes);
const absent = z.never().optional();
export const batchCreation = z.union([
  z.looseObject({batch_id:absent,direct_reply:z.literal(false).optional()}),
  z.looseObject({initial_message:z.string()}),
]);
export const dispatchIntent = z.union([
  z.looseObject({intent:z.literal('task')}),
  z.looseObject({batch_id:absent,direct_reply:z.literal(false).optional(),intent:z.enum(['progress','result','note']).optional()}),
]);
export const environmentSelection = z.union([
  z.looseObject({model:absent,effort:absent,provider:absent}),
  z.looseObject({model:z.string(),effort:z.string()}),
]);
export const missingEnvironmentFields = (input:Record<string,unknown>) =>
  ['model','effort'].filter(key => input[key] === undefined);

const create = z.object({
  request_id: tabId,
  project_id:tabId.optional(),
  name: z.string().trim().min(1).max(120),
  execution: z.object({
    agent_id: tabId.optional(),
    environment_id: z.string().min(1).max(160).optional(),
    model_id: z.string().min(1).max(160).optional(),
    reasoning_effort: z.string().max(50).optional(),
    service_tier: z.string().max(50).optional(),
  }).strict().optional(),
  initial_message: message.optional(),
  direct_reply: z.boolean().optional(),
  retain_child_tab_ids: retainedChildren,
  batch_id: tabId.optional(),
}).strict().refine(input => batchCreation.safeParse(input).success, {path:['initial_message']});
const updateTabControls = z.object({
  request_id: tabId,
  execution: executionSettingsPatch,
}).strict();
// Responses validates every tool pattern and rejects lookaround. An ID must
// have a non-dot among the first three characters or start with three dots.
export const environmentId = z.string().min(1).max(256)
  .regex(/^(?:\.{0,2}[^.\s\x00-\x1f\x7f/\\?#%]|\.{3})[^\s\x00-\x1f\x7f/\\?#%]*$/);
const switchTabEnvironment = z.strictObject({
  request_id: tabId,
  environment_id: environmentId,
  expected_native_id: z.string().min(1).max(2048),
  model: z.string().min(1).max(200).optional(),
  effort: z.string().max(30).optional(),
  provider: z.string().min(1).max(160).optional(),
}).superRefine((input, context) => {
  if (!environmentSelection.safeParse(input).success) {
    for (const field of missingEnvironmentFields(input))
      context.addIssue({code:'custom', path:[field], message:'Provide model and effort together.'});
  }
});
const deleteTab = z.object({
  request_id: tabId,
  delete_history: z.boolean().default(false),
  reviewed_result_id: tabId.optional(),
}).strict().refine(input => !input.reviewed_result_id || !input.delete_history, {path:['delete_history']});
const stopChildTurn = z.object({
  request_id: tabId,
  native_id: z.string().min(1).max(2048),
  turn_id: z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/),
}).strict();
const channelUpdate = z.strictObject({request_id:tabId, message_id:tabId, text:z.string().trim().min(1).max(600)});
const detail=z.string().trim().min(1).max(400);
const delivery=z.strictObject({
  status:z.enum(['ready','partial','completed','blocked','failed']),
  evidence:detail,version:detail.optional(),gaps:detail.optional(),dependency:detail.optional(),
});
const send = z.object({
  delivery:delivery.optional(),
  request_id: tabId,
  target_tab_ids: z.array(tabId).min(1).max(LIMITS.targets).refine(items => new Set(items).size === items.length).optional(),
  reply_to: tabId.optional(),
  cleanup_completed: z.literal(true).optional(),
  intent: z.enum(['task', 'progress', 'result', 'note', 'blocker']).optional(),
  batch_id: tabId.optional(),
  text: message,
  direct_reply: z.boolean().optional(),
  retain_child_tab_ids: retainedChildren,
}).strict()
  .refine(input=>!input.delivery || !!input.reply_to && (input.intent==='progress' || input.intent==='result'),{path:['delivery']})
  .refine(input => !input.cleanup_completed || !!input.reply_to && input.intent==='result', {path:['cleanup_completed']})
  .refine(input => !!input.target_tab_ids !== !!input.reply_to, {path:['target_tab_ids']})
  .refine(input => input.reply_to ? !input.batch_id && !input.direct_reply : dispatchIntent.safeParse(input).success, {path:['intent']});
const batchTimeout = z.number().int().min(1).max(LIMITS.batch_timeout_max);
const openBatch = z.object({
  request_id: tabId,
  timeout_seconds: batchTimeout.default(LIMITS.batch_timeout_default),
}).strict();
const wakeWhen=z.strictObject({
  event:z.enum(['any','dependencies','evidence','budget']),
  message_ids:z.array(tabId).min(1).max(LIMITS.batch_tasks).refine(ids=>new Set(ids).size===ids.length).optional(),
  remaining_seconds:batchTimeout.optional(),
}).refine(rule=>(rule.event==='dependencies')===!!rule.message_ids && (rule.event==='budget')===!!rule.remaining_seconds);
const sealBatch = z.object({ request_id: tabId,wake_when:wakeWhen.optional() }).strict();
const reviewBatch = z.strictObject({request_id:tabId,message_id:tabId,verdict:z.enum(['accepted','rework','rejected']),evidence:detail});

const channelSend = z.strictObject({request_id:tabId,conversation_id:tabId,text:z.string().trim().min(1).max(4000)});
export const collaborationInputs = { channelSend, channelUpdate, create, updateTabControls, switchTabEnvironment, deleteTab, stopChildTurn, send, openBatch, sealBatch, reviewBatch, batchTimeout };

export const apiMethod = z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'WS']);
export const apiName = z.string().max(64).regex(/^[a-z][a-z0-9_]*$/);
export const apiLimit = z.number().int().min(1).max(10);
export const apiOffset = z.number().int().min(0).max(999999999);

// Use the same selectors for input validation and published JSON Schema.
export const discoverySelector = z.union([
  z.looseObject({resource: apiName, operation: apiName.optional()}),
  z.looseObject({resource: z.never().optional(), operation: z.never().optional()}),
]);

export const selection = z.array(z.string().max(160).regex(/^[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*){0,5}$/))
  .min(1).max(16).refine(paths => paths.every((path,i) =>
    !path.split('.').some(key => ['constructor','__proto__','prototype'].includes(key)) &&
    !paths.some((other,j) => i !== j && (path === other || path.startsWith(other+'.')))));

export const platformInvocation = z.strictObject({
  select: selection.optional().describe('GET only. Choose up to 16 data paths, e.g. ["tasks.id","tasks.title"]. Arrays keep order and page cursors are retained. Request live fields explicitly to probe runtime state.'),
  endpoint_id: z.string().min(1).max(160).optional(),
  resource: apiName.optional(),
  operation: apiName.optional(),
  request_id: tabId.optional(),
  path_params: z.record(z.string(), z.string().min(1).max(512)).optional(),
  query: z.record(z.string(), z.union([z.string().max(4096), z.number(), z.boolean()]).transform(String))
    .optional().describe('Query values may be strings, numbers or booleans. Arrays and objects are invalid.'),
  body: z.record(z.string(), z.unknown()).nullable().optional(),
});

export const searchTextOrEmpty = z.string().trim().max(160);
export const searchText = searchTextOrEmpty.min(1);
export const memoryId = z.string().regex(/^[1-9]\d{0,9}-[a-f0-9]{32}$/);
export const positiveDecimal = /^[1-9]\d{0,8}$/;
export const workspacePageFields = {
  q: searchTextOrEmpty.optional(),
  limit: z.string().regex(positiveDecimal).transform(Number).pipe(z.number().max(50)).default(20),
  offset: z.string().regex(/^\d{1,9}$/).transform(Number).default(0),
};

// The scheduled-task routes validate business rules against the persisted task.
const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const conditionLeaf = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('time_after'), value: clock }),
  z.strictObject({ type: z.literal('time_range'), value: z.strictObject({ start: clock, end: clock }) }),
  z.strictObject({ type: z.literal('weekday'), value: z.enum(['workday', 'weekend']) }),
  z.strictObject({ type: z.literal('target_idle'), value: z.boolean() }),
  z.strictObject({ type: z.literal('quota_below'), value: z.number().int().min(1).max(taskConditionLimits.quota) }),
  z.strictObject({ type: z.enum(['successes_today', 'failures_today', 'completed_today', 'execution_failures_today']), value: z.number().int().min(1).max(taskConditionLimits.dailyRuns) }),
]);
function scheduledConditionGroup(depth: number): z.ZodType<TaskConditionGroup> {
  const node = depth < taskConditionLimits.depth ? z.union([conditionLeaf, scheduledConditionGroup(depth + 1)]) : conditionLeaf;
  return z.strictObject({
    operator: z.enum(['and', 'or']),
    conditions: z.array(node).min(depth === 1 ? 0 : 1).max(taskConditionLimits.perGroup),
  });
}
const conditionGroup = scheduledConditionGroup(1);
export const scheduledTaskFields = z.strictObject({
  project_id: tabId.nullable().describe('Project scope. Use null for an existing Channels session. On create, defaults to the target or current agent project.'),
  name: z.string().trim().min(1).max(120).regex(/\S/),
  notification:scheduleNotification.nullable(),
  program:programSchema.nullable().describe(programTimeoutHelp + ' Run a sandboxed program. In Channels set execution_project_id for files and keep the current agent as target. Use runtime=workflow with steps. depends_on lists earlier stage numbers (1-based), defaults to the previous step, [] starts independently. Join waits for all and keys inputs by stage number. Intermediate AI final answers and program stdout are JSON with task-defined fields. Programs read stdin. Final output may be Markdown. Diagnostics go to stderr. AI prompts accept {{previous.result.key}} (nested paths, missing fields fail), {{previous.status}}, {{previous.result}}, {{previous.summary}}, {{previous.output}}, {{task_id}}, {{run_id}}. No AI unless explicitly configured.'),
  prompt: z.string().max(100_000).describe('Agent task instructions, or optional instructions for a program analysis.'),
  schedule_kind: z.enum(['interval', 'daily', 'weekly', 'cron', 'once']),
  missed_policy: z.enum(['skip','latest']).describe('Skip triggers at least one minute late or catch up once (default latest).'),
  schedule_value: z.string().trim().min(1).max(256).regex(/\S/).describe(scheduleValueHelp),
  timezone: z.string().min(1).max(100).describe('IANA time zone, such as Asia/Taipei.'),
  target_type: z.enum(['existing', 'new']).describe('Existing uses an agent ID. New creates an agent per run. Defaults to existing on create.'),
  target_session_id: tabId.nullable().describe('Defaults to the current agent or bound Channels session on create.'),
  new_mode: z.literal('session').nullable(),
  new_cli_type: tabId.nullable(),
  new_environment_id: z.string().min(1).max(160).nullable().describe('Authorized account for a new agent. Required for launch_providers. Clear with null.'),
  new_model_preference: z.strictObject({ model: z.string().min(1).max(200), effort: z.string().max(100),
    provider: z.string().max(200).optional(), service_tier: z.string().max(100).optional() }).nullable()
      .describe('Choose values from session.launch_models. Empty effort uses the default. Clear with null.'),
  inactive_policy: z.enum(['resume', 'fail']),
  stop_at: z.iso.datetime({ offset: true }).nullable(),
  daily_stop_time: clock.nullable(),
  daily_start_time: clock.nullable(),
  daily_end_time: clock.nullable(),
  start_conditions: conditionGroup.nullable(),
  daily_stop_conditions: conditionGroup.nullable(),
  condition_unmet_policy: z.enum(['skip', 'wait']),
  max_successful_runs: z.number().int().min(1).max(1_000_000).nullable(),
  quota_remaining_below: z.number().int().min(1).max(100).nullable(),
  max_consecutive_failures: z.number().int().min(1).max(1_000_000).nullable(),
  stop_on_target_unavailable: z.boolean(),
  enabled: z.boolean().describe('Set false to pause and true to resume.'),
}).partial();
export const requiredScheduleFields = {name:true,schedule_kind:true,schedule_value:true,timezone:true} as const;
export const scheduledRunsQuery = z.strictObject({
  before: z.string().min(1).max(256).optional(),
  run_id: z.string().min(1).max(256).optional(),
  limit: z.string().regex(/^(?:[1-9]|[1-4][0-9]|50)$/).optional(),
  view: z.enum(['summary','full']).optional(),
});

export const runListOptions = ['before','limit','view'] as const;
export function runDetailConflict(input:Record<string,unknown>) {
  const options=runListOptions.filter(key=>input[key]!==undefined);
  if (input.run_id!==undefined && options.length) return {
    fields:['run_id',...options], error:'单次详情只传 task_id 和 run_id，移除 '+options.join(', '),
  };
}
// The once schedule uses a four-digit UTC year. Leave timing policies to the normal scheduler.
export const followUpDelay = z.number().int().positive().refine(minutes =>
  (Math.ceil(Date.now() / 60000) + minutes) * 60000 < Date.UTC(10000, 0, 1), 'Delay exceeds year 9999')
  .describe('Delay in minutes. Execution time rounds up to the next UTC minute.');
const taskContent = {
  path: ['prompt'], when: () => true,
};
const hasTaskContent = (task: {program?: unknown; prompt?: string}) => !!task?.program || (typeof task?.prompt === 'string' && !!task.prompt.trim());
export const scheduledWrite = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('follow_up'), request_id: tabId, after_minutes: followUpDelay,
    task: scheduledTaskFields.omit({schedule_kind:true, schedule_value:true, timezone:true})
      .required({name:true}).refine(hasTaskContent, taskContent) }),
  z.strictObject({ action: z.literal('create'), request_id: tabId,
    task: scheduledTaskFields.required(requiredScheduleFields).refine(hasTaskContent, taskContent) }),
  z.strictObject({ action: z.literal('update'), request_id: tabId, task_id: tabId,
    task: scheduledTaskFields.refine(task => Object.keys(task).length > 0) }),
  z.strictObject({ action: z.literal('run'), request_id: tabId, task_id: tabId }),
]);

export const positiveRevision = z.number().int().min(1).max(999999999);
export const archiveEntryNumber = z.number().int().min(1).max(999999999);
export const archivePageSize = z.number().int().min(1).max(tabMemoryLimits.page_size);
export const archiveOffset = z.number().int().min(0).max(999999999);
const archiveDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
export const archiveSearchFields = {
  mode: z.enum(['fulltext','literal']).optional(),
  before: memoryId.optional(),
  q: searchTextOrEmpty.optional(),
  regex: z.string().min(1).max(160).optional(),
  from: archiveDate.optional(),
  to: archiveDate.optional(),
  from_entry: archiveEntryNumber.optional(),
  to_entry: archiveEntryNumber.optional(),
  limit: archivePageSize.optional(),
};
export const archiveSelector = z.union([
  z.looseObject({regex:z.never().optional()}),
  z.looseObject({query:z.string().regex(/^\s*$/).optional()}),
]);
export function archiveSearchConflict(query: z.infer<z.ZodObject<typeof archiveSearchFields>>) {
  if (query.mode && !query.q?.trim()) return {error:'全文检索需要 query',fields:['query']};
  if (!archiveSelector.safeParse({query:query.q,regex:query.regex}).success) return {error:'query 和 regex 只能提供一个', fields:['query','regex']};
  if (query.from && query.to && Date.parse(query.from) >= Date.parse(query.to)) return {error:'from 必须早于 to', fields:['from','to']};
  if (query.from_entry && query.to_entry && query.from_entry > query.to_entry)
    return {error:'from_entry 不能大于 to_entry', fields:['from_entry','to_entry']};
}

export const knowledgeScope = z.enum(knowledgeScopes);
export const knowledgeKind = z.enum(['memory', 'skill']);
export const knowledgePageSize = z.number().int().min(1).max(50);
export const knowledgeChangeFields = {
  item_id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
  base_revision: z.number().int().min(0).max(999999999),
  request_id: tabId,
  reason: z.string().trim().min(1).max(600),
  message_id: memoryId.optional(),
};
export const useOutcome=z.enum(['adopted','passed','failed','obsolete','corrected','irrelevant','missed']);
export const workingNotes=z.string().trim().max(4000);
export const preferenceSignal = z.enum(preferenceSignals);
export const observationSignal = preferenceSignal.extract(['support','conflict']);
export const memoryMergeSources = z.array(z.strictObject({
  item_id: knowledgeChangeFields.item_id, revision: positiveRevision,
})).min(1).max(7);
export const memoryDeferFields = {
  request_id: knowledgeChangeFields.request_id,
  reason: knowledgeChangeFields.reason,
  threshold: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
};
const keywordCount = 12;
const keywordLength = 80;
export const knowledgeKeywordHelp = `Up to ${keywordCount} tags, 1–${keywordLength} trimmed characters each. Omit to keep, [] to clear, list to replace.`;
export function knowledgeKeywordHint(error: z.ZodError) {
  return error.issues.some(issue => issue.path.includes('keywords'))
    ? `。keywords 最多 ${keywordCount} 个关键词，每个去除首尾空白后为 1 至 ${keywordLength} 个字符` : '';
}
export const knowledgeWriteFields = {
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(300),
  keywords: z.array(z.string().trim().min(1).max(keywordLength)).max(keywordCount).optional(),
  content: z.string().trim().min(1).max(sharedKnowledgeMaxBodyBytes),
};

import { AsyncLocalStorage } from 'node:async_hooks';
import { selectResult } from '../services/agent-docs-selection.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import { dreamCommand } from './dream-inputs.js';
import { feedbackSelection, feedbackSelectionErrors, feedbackClueFields, feedbackFilters, feedbackId, feedbackWriteFields } from './agent-feedback-inputs.js';
import { isProjectKnowledge } from '../services/shared-knowledge.js';
import type { FastifyInstance } from 'fastify';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema, type CallToolResult, type Tool, type ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { agentDocsApiPath } from '../services/agent-docs-mcp.js';
import { tabMemoryLimits } from '../services/tab-conversation-memory.js';
import { isValidSkillName, platformSkillSources } from '../services/platform-skills.js';
import { MEMORY_BODY_GUIDANCE, SKILL_BODY_GUIDANCE } from '../shared/conversation-context.js';
import { batchCreation, dispatchIntent, environmentSelection, missingEnvironmentFields, apiLimit, apiMethod, apiName, apiOffset, archiveSelector, discoverySelector, archiveOffset, archiveSearchConflict, archiveSearchFields, collaborationInputs, inputErrorFields, knowledgeChangeFields, knowledgePageSize,
  knowledgeScope, knowledgeKeywordHelp, knowledgeKeywordHint, knowledgeWriteFields, preferenceSignal, searchText, memoryDeferFields, memoryMergeSources, memoryId, platformInvocation, selection, positiveRevision, requiredScheduleFields, runDetailConflict, runListOptions, scheduledTaskFields, scheduledWrite, searchTextOrEmpty, tabId } from './agent-docs-inputs.js';


// Keep a flat input object per tool for both MCP and channel function calling.
// The action contracts supply discovery hints and validate which fields are used.
const listFields = {
  query: searchTextOrEmpty.optional().describe('Case-insensitive name substring. Use a distinctive term and a small limit.'),
  limit: knowledgePageSize.optional().describe('List page size 1–50. Start with 5 for lookup. Defaults to 20.'),
  offset: archiveOffset.optional().describe('Pass next_offset from the previous list page.'),
};
type Condition = {
  schema: z.ZodType;
  fields: string[] | ((input: Fields) => string[]);
  message: string;
};
type ActionFields = {
  required: readonly string[]; optional: readonly string[]; condition?: Condition;
  writes: boolean | ((args: Fields) => boolean);
};

function actionFields(writes: ActionFields['writes']) {
  return (required: readonly string[] = [], optional: readonly string[] = [], condition?: Condition): ActionFields =>
    ({required, optional, condition, writes});
}
const readSelection = selection.optional().describe('Read paths, e.g. projects.name. Keeps cursors.');
const readAction = (required:readonly string[]=[], optional:readonly string[]=[], condition?:Condition) =>
  actionFields(false)(required,required.includes('request_id') ? optional : [...new Set([...optional,'select'])],condition);
const writeAction = actionFields(true);

const knowledgeSearch = readAction([], ['query', 'scope', 'project_id', 'limit', 'offset']);
const knowledgeRead = ['scope', 'project_id', 'owner_id', 'revision', 'history'];
const knowledgeWrite = ['request_id', 'item_id', 'reason'];
const knowledgeBody = ['title', 'description', 'content'];
const knowledgeWriteOptions = ['scope', 'message_id', 'keywords'];
const knowledgeExisting = [...knowledgeWrite, 'base_revision'];
const memoryAccess = ['scope', 'project_id'];
const skillAccess = [...memoryAccess, 'source', 'skill_id', 'item_id'];

const absent = z.never().optional();
const personalScopes = ['private-platform','private-project'] as const;
const memoryPermission: Condition = {
  schema: z.union([
    z.looseObject({scope:z.literal('private-project')}),
    z.looseObject({scope:z.literal('private-platform'),project_id:absent}),
  ]),
  fields:['scope','project_id'], message:'按人授权需要个人作用域，project_id 仅用于 private-project',
};

const actionContracts = {
  agents: {
    whoami: readAction(),
    list: readAction([], ['cursor', 'children', 'include_ended', 'include_latest', 'project_id', 'project_name'], {
      schema:z.union([z.looseObject({project_id:absent}),z.looseObject({project_name:absent})]),
      fields:['project_id','project_name'],message:'project_id 和 project_name 只能提供一个',
    }),
    read: readAction(['tab_id']),
    execution_options: readAction([], ['agent_id', 'include_quota']),
    controls: readAction(['tab_id']),
    update_controls: writeAction(['tab_id', 'request_id', 'execution']),
    environments: readAction(['tab_id'], ['environment_id']),
    switch_environment: writeAction(['tab_id', 'request_id', 'environment_id', 'expected_native_id'], ['model', 'effort', 'provider'], {
      schema:environmentSelection, fields:missingEnvironmentFields, message:'Provide model and effort together.',
    }),
    create: writeAction(['request_id', 'name'], ['project_id', 'initial_message', 'direct_reply', 'execution', 'batch_id', 'retain_child_tab_ids'], {
      schema:batchCreation, fields:['initial_message'], message:'Batch creation or direct reply requires an initial message.',
    }),
    send: writeAction(['request_id', 'target_tab_ids', 'text'], ['intent', 'batch_id', 'direct_reply', 'after_current_turn', 'retain_child_tab_ids'], {
      schema:dispatchIntent, fields:['intent'], message:'Batch dispatch or direct reply requires task. For a blocker use reply.',
    }),
    reply: writeAction(['request_id', 'reply_to', 'text'], ['intent']),
    channel_notices: readAction(),
    channel_update: writeAction(['request_id','message_id','text'], [], {
      schema:z.looseObject({text:collaborationInputs.channelUpdate.shape.text}), fields:['text'],
      message:'Channel updates require 1–600 characters.',
    }),
    continue_channel_notice: writeAction(['message_id', 'route_id']),
    inbox: readAction([], ['cursor']),
    read_message: readAction(['message_id']),
    stop: writeAction(['tab_id', 'request_id', 'native_id', 'turn_id']),
    close: writeAction(['tab_id', 'request_id'], ['reviewed_result_id']),
    operation: readAction(['request_id']),
    open_batch: writeAction(['request_id'], ['timeout_seconds']),
    read_batch: readAction(['batch_id']),
    seal_batch: writeAction(['batch_id', 'request_id']),
  },
  memory: {
    dream: actionFields(args => args.dream_command !== undefined)(['scope'], ['dream_command','base_revision'], {
      schema:z.union([
        z.looseObject({dream_command:absent,base_revision:absent}),
        z.looseObject({dream_command:z.object({}),base_revision:z.number()}),
      ]), fields:['dream_command','base_revision'], message:'修改梦境时同时提供 dream_command 和 base_revision，读取时省略两者',
    }),
    search: readAction([], [...knowledgeSearch.optional, 'read_match']),
    read: readAction(['item_id'], knowledgeRead),
    add: writeAction([...knowledgeWrite, ...knowledgeBody], [...knowledgeWriteOptions, 'base_revision', 'preference_signal']),
    update: writeAction([...knowledgeExisting, ...knowledgeBody], [...knowledgeWriteOptions, 'preference_signal']),
    observe: writeAction([...knowledgeExisting, 'scope', 'preference_signal'], ['message_id']),
    delete: writeAction(knowledgeExisting, ['scope', 'message_id']),
    purge: writeAction([...knowledgeExisting, 'scope']),
    restore: writeAction([...knowledgeExisting, 'revision'], ['scope', 'message_id']),
    merge: writeAction([...knowledgeExisting, ...knowledgeBody, 'scope', 'merge_sources'], knowledgeWriteOptions),
    defer: writeAction(['scope', 'threshold', 'request_id', 'reason']),
    access: readAction(['scope', 'item_id'], ['project_id'], memoryPermission),
    grant: writeAction(['scope', 'item_id', 'recipient_id'], ['project_id'], memoryPermission),
    revoke: writeAction(['scope', 'item_id', 'recipient_id'], ['project_id'], memoryPermission),
  },
  skill: {
    list: readAction(),
    search: knowledgeSearch,
    read: readAction([], [...knowledgeRead, 'source', 'skill_id', 'file', 'item_id']),
    create: writeAction([...knowledgeWrite, ...knowledgeBody], [...knowledgeWriteOptions, 'base_revision']),
    update: writeAction([...knowledgeExisting, ...knowledgeBody], knowledgeWriteOptions),
    delete: writeAction(knowledgeExisting, ['scope', 'message_id']),
    restore: writeAction([...knowledgeExisting, 'revision'], ['scope', 'message_id']),
    access: readAction([], skillAccess),
    grant: writeAction(['recipient_id'], skillAccess),
    revoke: writeAction(['recipient_id'], skillAccess),
  },
  history: {
    search: readAction([], ['mode','query', 'regex', 'before', 'limit', 'from', 'to', 'from_entry', 'to_entry'], {
      schema:archiveSelector, fields:['query','regex'], message:'query 和 regex 只能提供一个',
    }),
    read: readAction(['message_id'], ['offset']),
  },
  feedback: {
    record: writeAction([], ['happened', 'impact', 'evidence', 'request_id', 'entry', 'record_id', 'base_revision'], {
      schema:feedbackSelection, fields:feedbackSelectionErrors,
      message:'Supply happened, impact and evidence, or entry with request_id or record_id and base_revision.',
    }),
    list: readAction([], Object.keys(feedbackFilters)),
    read: readAction(['record_id'], ['scope']),
    delete: writeAction(['record_id', 'base_revision']),
  },
  projects: {
    running: readAction([], ['project_id','cursor']),
    list: readAction([], Object.keys(listFields)),
    read: readAction(['project_id']),
  },
  scheduled_tasks: {
    list: readAction([], ['project_id', ...Object.keys(listFields)]),
    read: readAction(['task_id']),
    runs: readAction(['task_id'], ['run_id','before','limit','view']),
    create: writeAction(['request_id', 'task']),
    update: writeAction(['request_id', 'task_id', 'task']),
    run: writeAction(['request_id', 'task_id']),
    operation: readAction(['request_id']),
  },
  platform_api: {
    discover: readAction([], ['resource','operation','method','limit','offset'], {
      schema:discoverySelector, fields:['resource','operation'], message:'Specify resource with operation.',
    }),
    search: readAction(['query_text'], ['method', 'limit']),
    describe: readAction(['endpoint_id']),
    call: actionFields(args => args.endpoint_id === undefined ? args.request_id !== undefined :
      !/^GET\s/i.test(String(args.endpoint_id).trim()))([], ['endpoint_id', 'resource', 'operation', 'path_params', 'query', 'body', 'request_id', 'select']),
    batch: writeAction(['calls']),
    describe_tool: readAction(['tool'], ['tool_action']),
    invoke_tool: actionFields(args => args.tool === 'scheduled_tasks' &&
      capabilityWrites('scheduled_tasks', args.arguments as Fields))(['tool', 'arguments']),
  },
} satisfies Record<string, Record<string, ActionFields>>;

function actionSchema<K extends keyof typeof actionContracts>(tool: K, description: string) {
  const actions = Object.keys(actionContracts[tool]) as Extract<keyof (typeof actionContracts)[K], string>[];
  return z.enum(actions).describe(description);
}

const metadata = {
  query: searchTextOrEmpty.optional().describe('Search keyword. Omit to list recent items.'),
  scope: knowledgeScope.optional().describe('Shared or private scope. Search defaults to all accessible scopes. Platform writes require settings write access.'),
  project_id: tabId.optional().describe('Accessible project ID for search or read.'),
  owner_id: tabId.optional().describe('For granted items, read with owner_id from search or list.'),
  recipient_id: tabId.optional().describe('For grant or revoke, use a user ID returned by access.'),
  limit: knowledgePageSize.optional().describe('Defaults to 3 compact hits (scope, id, title, revision, owner_id if granted). Set limit for full summaries or select fields.'),
  offset: z.number().int().nonnegative().optional().describe('Continue search with next_offset and unchanged filters.'),
  item_id: knowledgeChangeFields.item_id.optional().describe('ID from search or a new ID for creation.'),
  revision: positiveRevision.optional().describe('Restore the current archive or a retained edit. Use history=true to read past revisions.'),
  history: z.boolean().optional().describe('Include current metadata and retained edits. Requires write permission in the scope.'),
  request_id: knowledgeChangeFields.request_id.optional().describe('Reuse ID and arguments for uncertain writes.'),
  base_revision: knowledgeChangeFields.base_revision.optional().describe('Current change number for update, delete or restore. Create starts at zero.'),
  reason: knowledgeChangeFields.reason.optional().describe('Required for writes. Explain what changed and the evidence.'),
  message_id: knowledgeChangeFields.message_id.describe('Optional evidence from this agent’s archived conversation.'),
  title: knowledgeWriteFields.title.optional().describe('Required for add, create and update.'),
  description: knowledgeWriteFields.description.optional().describe('Short summary. Required for add, create and update.'),
  keywords: knowledgeWriteFields.keywords.describe(knowledgeKeywordHelp),
  content: knowledgeWriteFields.content.optional().describe('Full Markdown body for add, create or update.'),
};
const memory = z.strictObject({
  select: readSelection,
  dream_command: dreamCommand.optional().describe('For dream, omit to read. To change, pass base_revision from version and settings, run or undo. For run, set pendingOnly=true to resume changed or unfinished versions. Runs complete automatically. AI checks each memory, verifies edits separately and leaves unanswered items pending, using an authorized account if the platform model is disabled. suggest is preview only.'),
  action: actionSchema('memory', 'search uses query, indexed bodies and up to 48 unindexed bodies per scope. body_search_limited means partial coverage. delete archives, purge requires explicit user approval for permanent deletion. restore uses archive or retained edit or pre-merge revision. defer uses maintenance receipt. access lists eligible recipients.'),
  ...metadata,
  revision: positiveRevision.optional().describe('Restore archive or retained edit or pre-merge revision. Read retained revision with history=true.'),
  history: z.boolean().optional().describe('Return current metadata and retained edits and pre-merge revision when available. Requires write permission in this scope.'),
  keywords: metadata.keywords.describe('For add, update and merge. ' + knowledgeKeywordHelp + ' For search, pass query.'),
  read_match: z.boolean().optional().describe('Search a full memory title in one scope. Return content only for a unique exact match.'),
  preference_signal: preferenceSignal.optional().describe('Private add/update. Title is default. observe adds support/conflict without body. explicit sets/corrects it, support adds evidence, conflict suspends inference, clear unsets. Skip temporary requests.'),
  merge_sources: memoryMergeSources.optional().describe('For merge, provide the other current memory IDs and revisions from the same scope.'),
  threshold: memoryDeferFields.threshold.optional().describe('For defer, use the threshold returned in memory_maintenance.'),
  description: metadata.description.describe('One sentence describing when the memory applies. Required for add and update.'),
  content: metadata.content.describe(`Complete Markdown body for add or update. ${MEMORY_BODY_GUIDANCE}`),
  reason: metadata.reason.describe('Required for writes. Briefly record what changed and its source or evidence.'),
});
const skill = z.strictObject({
  select: readSelection,
  action: actionSchema('skill', 'list shows the agent catalog; search finds published Skills. read, access, grant and revoke identify a catalog Skill with source and skill_id or a published item with scope and item_id. Only read accepts file. Restore uses the archived revision or a retained edit.'),
  ...metadata,
  content: metadata.content.describe(`Full Markdown body for create or update. ${SKILL_BODY_GUIDANCE} Promote memory only if the task matters, has concrete repeatable steps, and gains more value from a Skill.`),
  source: z.enum(platformSkillSources).optional().describe('Use with read and skill_id for a file in the agent’s Skill catalog.'),
  skill_id: z.string().refine(isValidSkillName).optional().describe('id returned by list. Use with source for a catalog read.'),
  file: z.string().optional().describe('Relative Skill file such as SKILL.md. Omit for the list of files. Binary or oversized previews return download instructions.'),
});
const { q: archiveQuery, ...archiveFields } = archiveSearchFields;
const history = z.strictObject({
  select: readSelection,
  action: actionSchema('history', 'search returns previews for the current conversation. read returns the selected message in chunks.'),
  ...archiveFields,
  mode: archiveFields.mode.describe('Search only. fulltext enables multi-word search, quoted phrases, from:me, from:ai and after:YYYY-MM-DD.'),
  query: archiveQuery.describe('Search only. Literal keyword. Omit or leave blank to browse recent entries.'),
  regex: archiveFields.regex.describe('Search only. Use instead of a literal query.'),
  from: archiveFields.from.describe('Inclusive start date or ISO timestamp. A date uses UTC.'),
  to: archiveFields.to.describe('Exclusive end date or ISO timestamp. A date uses UTC.'),
  from_entry: archiveFields.from_entry.describe('First archive entry number to include, starting at 1.'),
  to_entry: archiveFields.to_entry.describe('Last archive entry number to include.'),
  before: archiveFields.before.describe('Pass next_before from the previous page.'),
  limit: archiveFields.limit.describe(`Search only. Previews per page, 1–${tabMemoryLimits.page_size}. Defaults to 3 compact hits. Set limit for full metadata.`),
  message_id: memoryId.optional().describe('Required for read. Use the ID returned by search.'),
  offset: archiveOffset.optional().describe('Pass next_offset from a partial message read.'),
});

const feedback = z.strictObject({
  select: readSelection,
  action: actionSchema('feedback', 'Record happened, impact and evidence or supply entry. Update with entry, record_id and base_revision. Delete with record_id and base_revision.'),
  happened: feedbackClueFields.happened.optional(),
  impact: feedbackClueFields.impact.optional(),
  evidence: feedbackClueFields.evidence.optional(),
  request_id: feedbackWriteFields.request_id.describe('Optional for a clue. The platform handles identical retries when omitted. Use a fresh ID for a distinct occurrence with identical text. Required when creating a full entry.'),
  base_revision: feedbackWriteFields.base_revision,
  entry: feedbackWriteFields.entry.optional().describe('Use only for full records or to expand an existing clue. Include category, impact, observations, improvement and verification. For a new clue use happened, impact and evidence instead.'),
  record_id: feedbackId.optional().describe('Use the saved ID to update, read or delete a record.'),
  ...feedbackFilters,
  limit: feedbackFilters.limit.describe('List only. Records per page, 1–20. Defaults to 12. Pass next_before for the next page.'),
});

const projects = z.strictObject({
  select: readSelection,
  action: actionSchema('projects', 'running checks live execution across projects. list filters names. read returns details.'),
  cursor: z.string().regex(/^\d{1,16}$/).optional().describe('running only: follow next_cursor even for an empty page.'),
  project_id: tabId.optional().describe('Required for read. Use the id returned by list.'),
  ...listFields,
});
const scheduledTasks = z.strictObject({
  select: readSelection,
  action: actionSchema('scheduled_tasks', 'list filters and paginates schedules. read returns full settings. runs requires task_id. Add run_id to inspect one execution including step results and logs. For unknown after restart, verify external effects before retrying. Create defaults to the current agent or bound Channels session. New agents require a project.'),
  view:z.enum(['summary','full']).optional().describe('Summary is the default (10 rows). Omit view and limit with run_id.'),
  before: z.string().min(1).max(256).optional().describe('For runs, pass next_before to continue browsing older records.'),
  run_id: z.string().min(1).max(256).optional().describe('Use result.run.id from run or runs[].id from a runs list. Omit for recent summaries.'),
  task_id: tabId.optional().describe('Task id from list, required for read, runs, update and run.'),
  project_id: tabId.optional().describe('Project filter for list. Use task.project_id when creating or updating.'),
  ...listFields,
  limit:knowledgePageSize.optional().describe('List or runs page size 1–50. Defaults: list 20, runs 10, full runs 50.'),
  request_id: tabId.optional().describe('Required for writes and operation. Keep the same ID on retries.'),
  task: scheduledTaskFields.optional().describe('For create, supply name, prompt or program, schedule_kind, schedule_value and timezone. For update, supply only changes, including enabled to pause or resume.'),
});

const { create, deleteTab, send, stopChildTurn, switchTabEnvironment, batchTimeout } = collaborationInputs;
const agents = z.strictObject({
  select: readSelection,
  action: actionSchema('agents', 'Use reply with reply_to for blockers. Get switch IDs from environments and channel_update message_id from channel_notices.'),
  route_id: tabId.optional().describe('Delivered notice route_id from the current channel input. Use with continue_channel_notice and message_id.'),
  request_id: create.shape.request_id.optional().describe('Required for operation and writes except continue_channel_notice. Choose a unique ID per write; reuse it with the same arguments for a retry.'),
  cursor: z.string().optional().describe('Pass next_cursor from the last list or inbox page.'),
  children: z.boolean().optional().describe('List only this agent’s direct children. Use before dispatching work.'),
  include_ended: z.boolean().optional().describe('Include ended agents in list.'),
  include_latest: z.boolean().optional().describe('Only for a project-wide progress overview. Adds bounded user, progress and final excerpts per agent.'),
  project_id: tabId.optional().describe('Project ID from projects.list. Filter list or choose the destination project for create.'),
  project_name: searchText.optional().describe('Exact project name for list, as an alternative to project_id.'),
  tab_id: tabId.optional().describe('Target agent ID from list, or source_tab_id for this agent. Required for read, controls, update_controls, environments, switch_environment, stop and close.'),
  agent_id: create.shape.execution.unwrap().shape.agent_id.describe('Agent filter for execution_options.'),
  include_quota: z.boolean().optional().describe('Include available quota in execution_options.'),
  execution: create.shape.execution.describe('Optional on create. update_controls requires at least one of model_id, reasoning_effort or service_tier and accepts only those fields.'),
  environment_id: switchTabEnvironment.shape.environment_id.optional().describe('For switch_environment, use an enabled target ID with can_control=true from environments. To read target models with environments, supply that same ID.'),
  expected_native_id: switchTabEnvironment.shape.expected_native_id.optional().describe('Native ID returned by environments. Required for switch_environment.'),
  model: switchTabEnvironment.shape.model.describe('For switch_environment, omit to keep the current model and effort, or provide both model and effort from the target catalog.'),
  effort: switchTabEnvironment.shape.effort.describe('For switch_environment, provide only together with model to override the current model and effort.'),
  provider: switchTabEnvironment.shape.provider.describe('Optional target model Provider when overriding both model and effort in switch_environment.'),
  name: create.shape.name.optional().describe('Required name for a new child agent.'),
  initial_message: create.shape.initial_message.describe('Optional first task for create. Required to create in a batch.'),
  target_tab_ids: send.shape.target_tab_ids.describe('Required for send. One to eight distinct agent IDs from list.'),
  reply_to: send.shape.reply_to.describe('Required for reply. Use the original task handoff message ID for a result. To continue a single outstanding assignment, reply with intent=note to the target’s later note, progress or blocker.'),
  intent: send.shape.intent.describe('Use task for dispatch, note for information and result, blocker or progress for a reply. A batch dispatch requires task. Send one result per task. On result_already_reported check the original receipt. Use blocker for urgent corrections.'),
  direct_reply: z.boolean().optional().describe('Channel tasks only. Set true only when the user explicitly wants the project agent to reply directly. Default: superAgent chooses the next action.'),
  text: send.shape.text.optional().describe('Required nonempty message body for send or reply.'),
  after_current_turn: send.shape.after_current_turn.describe('Use with send only to queue after the target’s active turn when supported. Advisory context reminders allow queueing while the target is running. Automatic send rules still apply.'),
  retain_child_tab_ids: send.shape.retain_child_tab_ids.describe('Reviewed children to keep when create or task dispatch requests cleanup.'),
  message_id: tabId.optional().describe('For read_message, use the inbox ID. For channel_update or continue_channel_notice, use message_id returned by channel_notices.'),
  native_id: stopChildTurn.shape.native_id.optional().describe('For stop, use the native conversation ID from the blocker.'),
  turn_id: stopChildTurn.shape.turn_id.optional().describe('For stop, use the turn ID from the blocker.'),
  reviewed_result_id: deleteTab.shape.reviewed_result_id.describe('For close, use the result message ID already reviewed by the parent. Enabled schedules targeting the agent block closing.'),
  batch_id: create.shape.batch_id.describe('ID returned by open_batch. Use for task dispatch, read_batch or seal_batch.'),
  timeout_seconds: batchTimeout.optional().describe('Deadline in seconds for open_batch. Defaults to 1800.'),
});

type Fields = Record<string, unknown>;
type Query = Record<string, string | number | boolean | undefined>;
type TabApi = (method: 'GET' | 'POST' | 'PUT', path: string, query?: Query, body?: Fields) => Promise<CallToolResult>;

function toolResult(data: Fields, isError = false, text?:string): CallToolResult {
  return { structuredContent: data, content: [{ type: 'text', text: text ?? JSON.stringify(data) }], ...(isError && { isError }) };
}

function invalid(error: string, fields: string[] = []) {
  return toolResult({ status_code: 400, error, ...(fields.length ? {fields} : {}) }, true);
}

function invalidSchema(error: string, details: z.ZodError) {
  const fields=inputErrorFields(details);
  return invalid(fields.length ? error+'：'+fields.join(', ') : error, fields);
}

/** Dispatch only fixed tab routes with the original credential, so every action goes through its usual authorization. */
function tabApi(app: FastifyInstance, authorization?: string): TabApi {
  return async (method, path, query, body) => {
    const entries = Object.entries(query ?? {}).flatMap(([key, value]) => value === undefined ? [] : [[key, String(value)]]);
    const send = () => app.inject({ method, url: path, query: Object.fromEntries(entries),
      ...(authorization && { headers: { authorization } }), ...(body && { payload: body }) });
    const response = await send();
    if (response.statusCode >= 500) {
      const recovery = method === 'GET' || path === agentDocsApiPath + '/invoke' && !body?.request_id
        ? '读取未完成，请重试读取。'
        : path === agentDocsApiPath + '/feedback' ? '请沿用同一来源和原参数重试。'
        : path.startsWith(agentDocsApiPath + '/knowledge/') && path.endsWith('/revisions') ? '请用原 request_id 和相同参数重试。'
        : /^\/api\/agent-docs\/feedback\/[\w-]+\/delete$/.test(path) ? '请用同一条记录 ID 和版本重试删除，再核对列表。'
        : path === agentDocsApiPath + '/knowledge/access' ? '请用 access 核对当前授权名单。'
        : path === agentDocsApiPath + '/channel-notices/continue' ? '请用 channel_notices 核对原消息和通知路由。'
        : body?.request_id ? '请用原 request_id 查询操作回执。' : '请核对目标状态。';
      return toolResult({ status_code: response.statusCode, error: '平台结果待核对。' + recovery }, true);
    }
    const data = response.json<Fields>();
    return response.statusCode >= 400 ? toolResult({ ...data, status_code: response.statusCode }, true) : toolResult(data,false,response.body);
  };
}

function knowledgeAction(call: TabApi, kind: 'memory' | 'skill', input: z.infer<typeof memory> | z.infer<typeof skill>) {
  const { action, item_id, project_id, owner_id, request_id, base_revision, revision, reason, message_id, title, description, content, keywords } = input;
  const root = `${agentDocsApiPath}/knowledge`;
  if (action === 'dream' && 'dream_command' in input && input.dream_command) {
    if (base_revision === undefined) return invalid('请提供梦境版本',['base_revision']);
    return call('POST',root+'/dreams',{scope:input.scope},{version:base_revision,command:input.dream_command});
  }
  if (action === 'dream') return call('GET',root+'/dreams',{scope:input.scope});
  const selectedScope = input.scope ?? 'project';
  if (owner_id && action !== 'read') return invalid('owner_id 仅用于读取获授权的条目', ['owner_id']);
  if (action === 'access' || action === 'grant' || action === 'revoke') return personalKnowledgeAction(call, kind, input);
  if (project_id && (!isProjectKnowledge(selectedScope) || (action !== 'search' && action !== 'read'))) {
    return invalid('project_id 只用于读取或搜索项目共享知识', ['project_id', 'scope']);
  }
  const path = `${root}/${selectedScope}/revisions`;
  const mergeSources = 'merge_sources' in input ? input.merge_sources : undefined;
  const threshold = 'threshold' in input ? input.threshold : undefined;
  if (mergeSources && action !== 'merge') return invalid('merge_sources 仅用于合并', ['merge_sources']);
  if (threshold !== undefined && action !== 'defer') return invalid('threshold 仅用于调整阈值', ['threshold']);
  if (action === 'defer') {
    const missing = Object.entries({ scope: input.scope, threshold, request_id, reason })
      .flatMap(([field, value]) => value === undefined ? [field] : []);
    if (missing.length) return invalid('调整阈值需要原回执 scope、threshold、request_id 和 reason', missing);
    return call('POST', path, undefined, { operation: 'defer', request_id, reason, threshold });
  }
  if (action === 'purge' && !input.scope) return invalid('永久删除需要显式 scope', ['scope']);
  if (action === 'merge' && (!mergeSources || !input.scope)) return invalid('合并需要同一 scope 的 merge_sources', ['scope', 'merge_sources']);
  if (action === 'search') return call('GET', root, { kind, scope: input.scope, project_id, q: input.query, limit: input.limit ?? 3, offset: input.offset,
    read_match: 'read_match' in input && input.read_match ? 1 : undefined });
  if (!item_id) return invalid('需要 item_id', ['item_id']);
  if (action === 'read') return call('GET', `${root}/${selectedScope}/${kind}/${item_id}`, {
    project_id, owner_id, revision, history: input.history ? 1 : undefined,
  });
  const creating = action === 'add' || action === 'create';
  if (creating ? (base_revision ?? 0) !== 0 : !base_revision) {
    return invalid(creating ? '新建条目的 base_revision 必须为 0' : '需要当前条目的 base_revision', ['base_revision']);
  }
  if (action === 'observe' && 'preference_signal' in input) {
    return call('POST', path, undefined, { request_id, item_id, kind, base_revision, reason, message_id,
      operation:'observe', preference_signal:input.preference_signal });
  }
  const required = action === 'restore' ? {request_id, reason, revision} : action === 'delete' || action === 'purge' ? {request_id, reason}
    : {request_id, reason, title, description, content};
  const missing = Object.entries(required).flatMap(([key, value]) => value === undefined ? [key] : []);
  if (missing.length) return invalid('缺少共享知识操作的必填参数', missing);
  const base = { request_id, item_id, kind, base_revision: base_revision ?? 0, reason, message_id };
  if (action === 'delete') return call('POST', path, undefined, { ...base, operation: 'archive' });
  if (action === 'purge') return message_id ? invalid('永久删除不接受 message_id', ['message_id'])
    : call('POST', path, undefined, { ...base, operation: 'purge' });
  if (action === 'restore') return call('POST', path, undefined, { ...base, operation: 'restore', revision });
  return call('POST', path, undefined, {
    ...base, operation: action === 'merge' ? 'merge' : 'write', title, description, content, keywords,
    ...('preference_signal' in input && { preference_signal: input.preference_signal }),
    ...(mergeSources && { merge_sources: mergeSources }),
  });
}

function personalKnowledgeAction(call: TabApi, kind: 'memory' | 'skill', input: z.infer<typeof memory> | z.infer<typeof skill>) {
  const source = 'source' in input ? input.source : undefined;
  const scope = source ?? input.scope;
  const itemId = 'skill_id' in input && input.skill_id ? input.skill_id : input.item_id;
  if (source && input.scope) return invalid('source 和 scope 只能提供一个', ['source', 'scope']);
  if (source && input.item_id || 'skill_id' in input && input.skill_id && !source)
    return invalid('使用 source 和 skill_id，或使用 scope 和 item_id', ['source', 'skill_id', 'item_id']);
  if (input.project_id && scope !== 'private-project') return invalid('project_id 仅用于 private-project', ['project_id']);
  if (scope !== 'personal' && scope !== 'private-platform' && scope !== 'private-project') {
    return invalid('按人授权需要个人条目的 scope 或 Skill source', ['scope', ...(kind === 'skill' ? ['source'] : [])]);
  }
  if (!itemId) return invalid('需要条目 ID', [source ? 'skill_id' : 'item_id']);
  const query = { scope, kind, item_id: itemId, project_id: scope === 'private-project' ? input.project_id : undefined };
  const path = `${agentDocsApiPath}/knowledge/access`;
  if (input.action === 'access') return call('GET', path, query);
  if (!input.recipient_id) return invalid('请用 access 查找接收者，并传 recipient_id', ['recipient_id']);
  return call('PUT', path, query, { user_id: input.recipient_id, allowed: input.action === 'grant' });
}

function skillAction(call: TabApi, input: z.infer<typeof skill>) {
  if (input.action === 'access' || input.action === 'grant' || input.action === 'revoke') return knowledgeAction(call, 'skill', input);
  if (input.action === 'list') {
    return call('GET', '/api/skills/tab');
  }
  if (input.action === 'read' && input.source) {
    const unused = supplied(input, ['scope', 'item_id', 'revision', 'history']);
    if (unused.length) return invalid('Skill 文件读取使用 source 和 skill_id', unused);
    if (!input.skill_id) return invalid('从 Skill 清单读取需要 skill_id', ['skill_id']);
    return call('GET', `/api/skills/tab/${input.source}/${encodeURIComponent(input.skill_id)}`, {
      file: input.file, project_id: input.project_id, owner_id: input.owner_id,
    });
  }
  if (input.source || input.skill_id || input.file) return invalid('从 Skill 清单读取需要 source 和 skill_id，file 可选', ['source', 'skill_id']);
  return knowledgeAction(call, 'skill', input);
}

function historyAction(call: TabApi, input: z.infer<typeof history>) {
  const { action, query, message_id, offset, regex, before, limit, from, to, from_entry, to_entry } = input;
  const path = `${agentDocsApiPath}/memory`;
  if (action === 'search') {
    const search = {mode:input.mode,q: query, regex, before, limit, from, to, from_entry, to_entry};
    const conflict = archiveSearchConflict(search);
    return conflict ? invalid(conflict.error, conflict.fields) : call('GET', path, {...search,limit:limit ?? 3});
  }
  if (!message_id) return invalid('需要 message_id', ['message_id']);
  return call('GET', `${path}/${message_id}`, { offset });
}

function agentsAction(call: TabApi, input: z.infer<typeof agents>) {
  const root = agentDocsApiPath;
  const { action, request_id, batch_id, tab_id, retain_child_tab_ids, execution, cursor } = input;
  const read = (path: string, query?: Query) => call('GET', root + path, query);
  const write = (path: string, schema: z.ZodType<Fields>, fields: Fields = {}) => {
    const parsed = schema.safeParse({ request_id, ...fields });
    return parsed.success ? call('POST', root + path, undefined, parsed.data) : invalidSchema('agent 操作参数无效', parsed.error);
  };
  const tabRequired = () => invalid('需要 tab_id', ['tab_id']);
  switch (action) {
    case 'whoami': return read('/capabilities');
    case 'list':
      return read('/tabs', { cursor, children: input.children, include_ended: input.include_ended, include_latest: input.include_latest,
      project_id: input.project_id, project_name: input.project_name });
    case 'read': return tab_id ? read(`/tabs/${tab_id}`) : tabRequired();
    case 'execution_options': return read('/execution-options', { agent_id: input.agent_id, include_quota: input.include_quota });
    case 'controls': return tab_id ? read(`/tabs/${tab_id}/controls`) : tabRequired();
    case 'update_controls': return tab_id ? write(`/tabs/${tab_id}/controls`, collaborationInputs.updateTabControls, { execution }) : tabRequired();
    case 'environments': return tab_id ? read(`/tabs/${tab_id}/environments`, { environment_id: input.environment_id }) : tabRequired();
    case 'switch_environment':
      return tab_id ? write(`/tabs/${tab_id}/environments`, switchTabEnvironment, { environment_id: input.environment_id,
        expected_native_id: input.expected_native_id, model: input.model, effort: input.effort, provider: input.provider }) : tabRequired();
    case 'create': return write('/tabs', create, { project_id: input.project_id, name: input.name, initial_message: input.initial_message, direct_reply:input.direct_reply, execution, batch_id, retain_child_tab_ids });
    case 'send':
      if (input.reply_to || !input.target_tab_ids) return invalid('派工需要 target_tab_ids，回传请用 reply',
        [...(!input.target_tab_ids ? ['target_tab_ids'] : []), ...(input.reply_to ? ['reply_to'] : [])]);
      return write('/messages', send, { target_tab_ids: input.target_tab_ids, text: input.text, intent: input.intent, batch_id,
        after_current_turn: input.after_current_turn, direct_reply:input.direct_reply, retain_child_tab_ids });
    case 'channel_notices': return read('/channel-notices');
    case 'channel_update': return write('/channel-update', collaborationInputs.channelUpdate, {message_id:input.message_id,text:input.text});
    case 'continue_channel_notice':
      return input.route_id && input.message_id ? call('POST', `${root}/channel-notices/continue`, undefined,
        {route_id:input.route_id, message_id:input.message_id}) : invalid('需要 route_id 和 message_id', ['route_id', 'message_id']);
    case 'reply':
      if (!input.reply_to || input.target_tab_ids) return invalid('回传需要原始 reply_to',
        [...(!input.reply_to ? ['reply_to'] : []), ...(input.target_tab_ids ? ['target_tab_ids'] : [])]);
      return write('/messages', send, { reply_to: input.reply_to, text: input.text, intent: input.intent });
    case 'inbox': return read('/inbox', { cursor });
    case 'read_message': return input.message_id ? read(`/inbox/${input.message_id}`) : invalid('需要 message_id', ['message_id']);
    case 'stop': return tab_id ? write(`/tabs/${tab_id}/stop`, stopChildTurn, { native_id: input.native_id, turn_id: input.turn_id }) : tabRequired();
    case 'close': return tab_id ? write(`/tabs/${tab_id}/delete`, deleteTab, { reviewed_result_id: input.reviewed_result_id }) : tabRequired();
    case 'operation': return request_id ? read(`/operations/${request_id}`) : invalid('需要 request_id', ['request_id']);
    case 'open_batch': return write('/batches', collaborationInputs.openBatch, { timeout_seconds: input.timeout_seconds });
    case 'read_batch': return batch_id ? read(`/batches/${batch_id}`) : invalid('需要 batch_id', ['batch_id']);
    case 'seal_batch': return batch_id ? write(`/batches/${batch_id}/seal`, collaborationInputs.sealBatch) : invalid('需要 batch_id', ['batch_id']);
  }
}

const platformBatch = z.strictObject({
  calls: z.array(z.strictObject({
    tool: z.string().min(1).max(100).describe(`Existing tool name: ${Object.keys(actionContracts).join(', ')}.`),
    arguments: z.record(z.string(), z.unknown()),
    sequence: tabId.optional().describe('Use the same sequence for calls that must run in input order.'),
  })).min(1).max(32),
});
// An action lookup accompanies a narrow schema. Explain how to use the
// returned IDs and evidence without loading unrelated write instructions.
const scheduleLookups = {
  list: 'Use query and limit=5 for lookup. Check latest_run first. Missing state is unknown. Use tasks[].id as task_id for read or runs. Pass next_offset as offset with unchanged filters.',
  read: 'Get full settings in task by task_id from list. Use runs for execution evidence.',
  runs: 'For status use view=summary. Check runs[].status separately from execution.state, business_level and deliveries. Missing evidence is unknown. Pass next_before as before. For full evidence send task_id and runs[].id as run_id, without list options.',
  run: 'Trigger one run. Pass result.run.id as run_id for runs. A runs list instead returns runs[].id. On timeout check operation with the original request_id before retrying.',
  operation: 'Check the original request_id. Inspect state and result separately. If interrupted or unknown, verify effects before retrying. Never change the ID to retry.',
} satisfies Partial<Record<keyof typeof actionContracts.scheduled_tasks,string>>;

const invocablePlatformTool = z.enum(['history', 'scheduled_tasks']);
const platformToolInvocationHint = 'On-demand tools: history (conversation archive) and scheduled_tasks (schedules and run receipts). Use describe_tool with tool_action for one action schema and invoke_tool to call it. For run status request view=summary with a small limit.';
const platform = platformInvocation.partial().extend({
  action: actionSchema('platform_api', 'call: resource + operation OR endpoint_id. Writes require request_id. discover: browse names or get one contract.'),
  calls: platformBatch.shape.calls.optional().describe('Batch only: up to 32 existing tool calls. Independent targets run concurrently; preserve a request_id per write.'),
  query_text: z.string().trim().min(1).max(160).optional().describe('Task words for search. The query object is for call.'),
  resource: apiName.optional().describe('Resource name. Omit both selectors in discover to list names.'),
  operation: apiName.optional().describe('Exact operation. scheduled_task pause/resume supply enabled automatically. stop ends a run.'),
  offset: apiOffset.optional().describe('Continue discovery with next_offset and unchanged filters.'),
  method: apiMethod.optional().describe('Optional discovery filter. Keyword search defaults to GET.'),
  limit: apiLimit.optional(),
  tool: invocablePlatformTool.optional(),
  tool_action: tabId.optional().describe('Optional specific action for describe_tool.'),
  arguments: z.record(z.string(), z.unknown()).optional().describe('For invoke_tool, include action and its arguments.'),
});

function supplied(input: Fields, keys: readonly string[]) {
  return keys.filter(key => input[key] !== undefined);
}

function validateAction(contract: Record<string, ActionFields>, input: Fields) {
  const { action, ...args } = input;
  const { required, optional, condition } = contract[String(action)];
  const missing = required.filter(field => args[field] === undefined);
  const unused = supplied(args, Object.keys(args)).filter(field => !required.includes(field) && !optional.includes(field));
  if (missing.length || unused.length) {
    const details = [missing.length && `缺少必填字段 ${missing.join(', ')}`, unused.length && `该动作不接受 ${unused.join(', ')}`].filter(Boolean);
    return invalid(details.join('。'), [...missing, ...unused]);
  }
  if (condition && !condition.schema.safeParse(args).success) {
    return invalid(condition.message, typeof condition.fields === 'function' ? condition.fields(args) : condition.fields);
  }
}

function invokeCapability(tool: AgentCapability, raw: unknown) {
  const parsed = tool.inputSchema.safeParse(raw);
  if (parsed.success) return tool.invoke(parsed.data);
  const input = raw as Fields | null;
  const action = typeof input?.action==='string' ? input.action : '';
  const missing = Object.hasOwn(tool.contract,action)
    ? tool.contract[action].required.filter(key=>input?.[key]===undefined) : [];
  const fields = [...new Set([...missing,...inputErrorFields(parsed.error)])];
  const hint = tool.inputSchema===scheduledTasks && action==='runs' && fields.includes('view')
    ? '。查详情只传 task_id 和 run_id，列表 view 可选 summary 或 full' : '';
  return invalid('平台工具参数缺失或无效：'+fields.join(', ')+hint+knowledgeKeywordHint(parsed.error),fields);
}

// An internal hint, scoped to this one validated list call, including in a batch.
// Only omit derived fields. The final projection still checks the requested paths.
const tabIdentityReads = new AsyncLocalStorage<boolean>();
export const readingTabIdentities = () => tabIdentityReads.getStore() === true;
const tabIdentityFields = new Set(['tabs.tab_id','tabs.project_id','tabs.agent_id','tabs.parent_tab_id','tabs.session_status','next_cursor']);

function agentCapabilityRegistry(call: TabApi) {
  const tools = new Map<string, AgentCapability>();
  const register = <Schema extends z.ZodObject>(name: keyof typeof actionContracts, config: {
    description: string; inputSchema: Schema; annotations: ToolAnnotations;
  }, invoke: (input: z.output<Schema>) => Promise<CallToolResult> | CallToolResult) => {
    const contract: Record<string, ActionFields> = actionContracts[name];
    tools.set(name, { ...config, contract, invoke: async input => {
      const invalidAction = validateAction(contract,input as Fields);
      if (invalidAction) return invalidAction;
      // Generic calls project inside the authorized route, before the size cap.
      const {select,...args} = input as Fields;
      if (!select && args.limit===undefined && args.action==='search' && !args.read_match
        && (name==='memory' || name==='skill' || name==='history')) {
        const response=await invoke(input as z.output<Schema>);
        if (response.isError || !response.structuredContent) return response;
        const data=response.structuredContent;
        const field=name==='history'?'messages':'items';
        const rows=data[field];
        if (!Array.isArray(rows))return response;
        const fields=name==='history'?['id','role','text','text_offset','next_offset']
          :['scope','kind','id','title','revision','agent_read_count','owner_id','owner_name','preference'];
        return toolResult({...data,[field]:rows.map(row=>Object.fromEntries(
          fields.filter(key=>Object.hasOwn(row,key)).map(key=>[key,row[key]])))});
      }
      if (!select || (name==='platform_api' && args.action==='call')) return invoke(input as z.output<Schema>);
      const read = () => invoke(args as z.output<Schema>);
      const identities = name==='agents' && args.action==='list' &&
        (select as string[]).every(path => tabIdentityFields.has(path));
      const response = await (identities ? tabIdentityReads.run(true,read) : read());
      if (response.isError || !response.structuredContent) return response;
      const projected = selectResult(response.structuredContent,select as string[]);
      return projected ? toolResult(projected.data as Fields)
        : invalid('select 路径未匹配结果，请按工具返回字段填写',['select']);
    }});
  };
  register('agents', {
    description: 'Use projects.running for live work. List authorized agents (include_latest=true only for excerpts), dispatch, reply or manage controls. Check has_unreturned_task before dispatch. Project notices and scheduled results allow user notification only. For uncertain writes use operation with the original request_id before retrying.',
    inputSchema: agents,
    annotations: { openWorldHint: false },
  }, input => agentsAction(call, input));
  register('memory', {
    description: 'Search before adding. Use read_match or read the selected item_id. Update matches in place. history=true previews revisions. For maintenance merge equivalents or defer. Keywords: ' + knowledgeKeywordHelp,
    inputSchema: memory,
    annotations: { openWorldHint: false },
  }, input => knowledgeAction(call, 'memory', input));
  register('skill', {
    description: 'List Skills then read by source and skill_id, or search published Skills then read by scope and item_id. Use history=true for revisions. If content is null use the download receipt or download.copy_command.',
    inputSchema: skill,
    annotations: { openWorldHint: false },
  }, input => skillAction(call, input));
  register('feedback', {
    description: 'Complete and check the current delivery first. Record recurring impact, verified reusable improvements or a concrete workflow, prompt, tool or Skill defect even on its first occurrence. Resolved cases qualify under the same criteria. Skip one-off omissions fixed after one reminder. Review only on request. Delete only with authorization.',
    inputSchema: feedback,
    annotations: { openWorldHint: false },
  }, input => {
    const path = `${agentDocsApiPath}/feedback`;
    const { action, request_id, base_revision, entry, record_id, scope, happened, impact, evidence, select: _select, ...filters } = input;
    if (action === 'record') return call('POST', path, undefined,
      { request_id, record_id, base_revision, entry, happened, impact, evidence });
    if (action === 'list') return call('GET', path, { ...filters, scope });
    if (action === 'delete') return call('POST', `${path}/${record_id}/delete`, undefined, { base_revision });
    return call('GET', path + '/' + record_id, { scope });
  });
  register('platform_api', {
    description: 'Call known JSON operations directly (resource=project_task, operation=list). For unknowns discover or search (GET by default). Batch independent calls. Check receipts before retrying writes. ' + platformToolInvocationHint,
    inputSchema: platform,
    annotations: { openWorldHint: false },
  }, input => {
    const root = agentDocsApiPath;
    if (input.action === 'batch') return input.calls ? runToolBatch(tools, {calls:input.calls}) : invalid('批量调用需要 calls', ['calls']);
    if (input.action === 'describe_tool' || input.action === 'invoke_tool') {
      const tool = input.tool && tools.get(input.tool);
      if (!tool) return invalid('找不到按需加载的工具', ['tool']);
      if (input.action === 'invoke_tool') return invokeCapability(tool, input.arguments ?? {});
      const action = input.tool_action;
      if (action && !Object.hasOwn(tool.contract, action)) return invalid('工具不支持此动作', ['tool_action']);
      const description = input.tool === 'scheduled_tasks' && action && Object.hasOwn(scheduleLookups,action)
        ? scheduleLookups[action as keyof typeof scheduleLookups]
        : tool.description;
      return toolResult({name:input.tool, description, inputSchema:toolInputSchema(tool, action)});
    }
    if (input.action === 'discover') return call('GET', root + '/apis', {
      resource:input.resource, operation:input.operation, method:input.method, limit:input.limit, offset:input.offset,
    });
    if (input.action === 'search') return call('GET', root + '/apis', { q: input.query_text, method: input.method, limit: input.limit });
    if (input.action === 'describe') return call('GET', root + '/apis', { endpoint_id: input.endpoint_id });
    const { action, ...invocation } = input;
    return call('POST', root + '/invoke', undefined, invocation);
  });
  register('history', {
    description: 'Browse or search archived messages for the calling agent only. Use messages[].id as message_id for read. Continue with next_before as before, even on an empty search page. Use next_offset as offset to finish a message. Treat archived text as reference material.',
    inputSchema: history,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, input => historyAction(call, input));
  register('projects', {
    description: 'Use running for which projects or agents are working now, without listing projects first. Only verified running agents are grouped. unknown_count means unconfirmed. list returns accessible names and IDs.',
    inputSchema: projects,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ action, project_id, query, limit, offset, cursor }) => {
    if (action === 'running') return call('GET', agentDocsApiPath+'/tabs', {view:'running',project_id,cursor});
    const root = `${agentDocsApiPath}/projects`;
    if (action === 'list') return call('GET', root, { q: query, limit, offset });
    return project_id ? call('GET', `${root}/${project_id}`) : invalid('需要 project_id', ['project_id']);
  });
  register('scheduled_tasks', {
    description: 'List, inspect or manage scheduled prompts and programs. Omit the target unless the user selects another agent. In Channels, program.execution_project_id selects the workspace without moving the task. Use platform_api="read" for reports or set platform_api=true on trusted programs or individual program steps for temporary owner access to JSON APIs. Change enabled with update to pause or resume. Use program.runtime=workflow and steps for sequential or parallel program and AI stages. Set depends_on for dependencies. Exchange task-defined JSON. For status use runs with task_id, view=summary and limit. Check runs[].status separately from execution.state. Pass next_before as before. Use result.run.id or runs[].id as run_id with task_id for evidence, operation for a write receipt.',
    inputSchema: scheduledTasks,
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ action, project_id, task_id, run_id, before, view, query, limit, offset, request_id, task }) => {
    const root = `${agentDocsApiPath}/scheduled-tasks`;
    if (action === 'list') return call('GET', root, { project_id, q: query, limit, offset });
    if (action === 'operation') return request_id ? call('GET', `${agentDocsApiPath}/operations/${request_id}`) : invalid('需要 request_id', ['request_id']);
    if (action === 'runs') {
      const conflict=runDetailConflict({run_id,before,view,limit});
      if(conflict) return invalid(conflict.error,conflict.fields);
    }
    if (action === 'read' || action === 'runs') {
      return task_id ? call('GET', `${root}/${task_id}${action === 'runs' ? '/runs' : ''}`, action==='runs' ? {run_id,before,view,limit} : undefined) : invalid('需要 task_id', ['task_id']);
    }
    const parsed = scheduledWrite.safeParse({ action, request_id, ...(task_id && {task_id}), ...(task && {task}) });
    return parsed.success ? call('POST', root, undefined, parsed.data) : invalidSchema('定时任务操作参数无效', parsed.error);
  });
  return tools;
}

interface AgentCapability {
  description: string;
  inputSchema: z.ZodObject;
  annotations: ToolAnnotations;
  contract: Record<string, ActionFields>;
  invoke: (input: unknown) => CallToolResult | Promise<CallToolResult>;
}

const batchConcurrency = 8;
let activeBatchCalls = 0;
let activeBatches = 0;
const waitingBatchCalls: Array<() => void> = [];
async function withBatchSlot<T>(run: () => Promise<T>): Promise<T> {
  if (activeBatchCalls >= batchConcurrency) await new Promise<void>(resolve => waitingBatchCalls.push(resolve));
  else activeBatchCalls++;
  try {return await run();}
  finally {
    const next = waitingBatchCalls.shift();
    if (next) next();
    else activeBatchCalls--;
  }
}

function batchTargets({tool, arguments: input, sequence}: z.infer<typeof platformBatch>['calls'][number]): string[] {
  const targets = sequence ? [`sequence:${sequence}`] : [];
  const add = (namespace: string, value: unknown) => {
    if (typeof value === 'string' && value) targets.push(`${namespace}:${value}`);
  };
  if (tool === 'agents') {
    add('tab', input.tab_id);
    if (Array.isArray(input.target_tab_ids)) for (const id of input.target_tab_ids) add('tab', id);
  }
  if (tool === 'scheduled_tasks') add('schedule', input.task_id);
  if (tool === 'platform_api' && input.action === 'call') {
    const path = typeof input.endpoint_id === 'string' ? input.endpoint_id.trim().split(/\s+/)[1] ?? '' : '';
    const params = input.path_params as Record<string, unknown> | undefined;
    const id = params?.id;
    // Match calls using either selector, including dedicated agent and schedule tools.
    add('target', id);
    if (input.resource === 'session' || path.startsWith('/api/sessions/')) add('tab', id);
    if (input.resource === 'scheduled_task' || path.startsWith('/api/scheduled-tasks/')) add('schedule', id);
  }
  return targets;
}

async function runToolBatch(tools: Map<string, AgentCapability>, input: z.infer<typeof platformBatch>): Promise<CallToolResult> {
  if (activeBatches >= 16) return toolResult({status_code:503,error:'批量队列已满，请稍后重试'},true);
  activeBatches++;
  try {return await runBatchCalls(tools,input);}
  finally {activeBatches--;}
}

async function runBatchCalls(tools: Map<string, AgentCapability>, input: z.infer<typeof platformBatch>): Promise<CallToolResult> {
  const tails = new Map<string, Promise<unknown>>();
  const budget = 10500;
  // Bound retained candidates per item. Allocate after completion, independent of timing.
  const candidates: {index:number;bytes:number;result:Fields}[] = [];
  const calls = input.calls.map((call, index) => {
    const {tool, arguments: args} = call;
    const capability = tools.get(tool);
    const targets = batchTargets(call);
    const execute = async () => {
      const requestId = tabId.safeParse(args.request_id).data;
      const targetTab = tabId.safeParse(args.tab_id).data;
      const receipt = {index, ...(requestId && {request_id:requestId}), ...(targetTab && {tab_id:targetTab})};
      if (!capability) return {...receipt,status:'rejected',result:invalid('未知的平台工具', ['tool']).structuredContent};
      if (tool === 'platform_api' && args.action === 'batch') return {...receipt,status:'rejected',error:'批量调用不能嵌套'};
      if (tool === 'platform_api' && args.action === 'invoke_tool')
        return {...receipt,status:'rejected',error:'批量调用请直接填写原工具名和参数'};
      try {
        const response = await invokeCapability(capability, args);
        const result = response.structuredContent ?? {};
        const status = response.isError ? Number(result.status_code) >= 500 ? 'unknown' : 'rejected' : 'returned';
        const bytes=Buffer.byteLength(JSON.stringify(result));
        if(bytes<=budget) candidates.push({index,bytes,result});
        const details = result.result && typeof result.result === 'object' ? result.result as Fields : result;
        const reason = details.reason ?? details.error ?? result.error;
        const isControls = tool === 'agents' && args.action === 'controls';
        const execution = isControls ? result.execution as Fields | null | undefined : null;
        const serviceTier = execution?.service_tier;
        return {...receipt,status, truncated:true, result:{
          ...(tool==='platform_api' && args.action==='describe' && typeof args.endpoint_id==='string'
            && {endpoint_id:args.endpoint_id.slice(0,160),retry:'describe'}),
          ...(['pending', 'settled', 'not_started'].includes(String(result.state)) ? {state:result.state} : {}),
          ...(typeof result.code === 'string' && {code:result.code.slice(0,80)}),
          ...(typeof details.launch_status === 'string' && {launch_status:details.launch_status}),
          ...(typeof details.initial_message_status === 'string' && {initial_message_status:details.initial_message_status}),
          ...(typeof details.status === 'string' && {status:details.status.slice(0,40)}),
          ...(typeof reason === 'string' && {reason:reason.slice(0,80)}),
          ...(Array.isArray(result.fields) && {fields:result.fields.slice(0,4)}),
          ...(typeof result.status_code === 'number' && {status_code:result.status_code}),
          ...(typeof details.environment_id === 'string' && {environment_id:details.environment_id}),
          ...(isControls && typeof result.loaded === 'boolean' && {loaded:result.loaded}),
          ...(serviceTier === null || typeof serviceTier === 'string' && serviceTier.length <= 50
            ? {execution:{service_tier:serviceTier}} : {}),
        }};
      } catch {
        return {...receipt,status:'unknown',error:requestId?'操作结果待核对，请沿用原 request_id，按该动作的恢复方式核对':'操作结果待核对，请检查目标状态'};
      }
    };
    const promise = Promise.all(targets.map(key => tails.get(key))).then(() => withBatchSlot(execute));
    for (const key of targets) tails.set(key, promise);
    return promise;
  });
  const results = await Promise.all(calls);
  let remaining=budget;
  for (const {index,bytes,result} of candidates.sort((a,b)=>a.bytes-b.bytes || a.index-b.index)) {
    if (bytes>remaining) break;
    remaining-=bytes;
    const row=results[index];
    if ('truncated' in row) {
      const {truncated:_, ...receipt}=row;
      results[index]={...receipt,result};
    }
  }
  return toolResult({results});
}


// Only static tool definitions are reusable. The registry, authorization
// closures, requests and results remain local to the caller.
const schemas = new WeakMap<AgentCapability['inputSchema'], Map<string,Tool['inputSchema']>>();
function toolInputSchema(tool: AgentCapability, action?: string): Tool['inputSchema'] {
  let cached=schemas.get(tool.inputSchema);
  if(!cached)schemas.set(tool.inputSchema,cached=new Map());
  const key=action??'';
  let schema=cached.get(key);
  if(!schema){
    schema=buildInputSchema(tool,action);
    cached.set(key,schema);
  }
  return schema;
}

function buildInputSchema(tool: AgentCapability, action?: string): Tool['inputSchema'] {
  const schema = tool.inputSchema;
  const { $schema: _schema, ...parameters } = z.toJSONSchema(schema, {
    io: 'input', target: 'draft-7', unrepresentable: 'any',
    // Keep field constraints inline for clients except recursive schedule conditions.
    reused: schema === scheduledTasks ? 'ref' : 'inline',
  });
  const properties = parameters.properties as Record<string, { description?: string }>;
  // Draft 7 dependencies keep the root object flat for function-calling clients.
  // The same action table drives runtime validation and discoverable requirements.
  function constraints(name:string): Record<string, unknown> & {properties?: Record<string,unknown>} {
    const exclude = (...keys: string[]) => ({not:{anyOf:keys.map(key => ({required:[key]}))}});
    const condition = tool.contract[name].condition;
    if (condition) {
      const { $schema, ...rule } = z.toJSONSchema(condition.schema, {io:'input',target:'draft-7'});
      return rule;
    }
    if (tool.inputSchema === platform && name === 'call') return {
      oneOf:[
        {required:['resource','operation'], ...exclude('endpoint_id'), dependencies:{body:['request_id'],select:exclude('body','request_id')}},
        {required:['endpoint_id'], ...exclude('resource','operation'),
          if:{properties:{endpoint_id:{pattern:'^\\s*[Gg][Ee][Tt]\\s'}}},
          then:exclude('request_id','body'), else:{required:['request_id'],...exclude('select')}},
      ],
    };
    if (tool.inputSchema === skill && name === 'read') return {
      oneOf:[
        {required:['source','skill_id'], ...exclude('scope','item_id','revision','history')},
        {required:['item_id'], ...exclude('source','skill_id','file')},
      ],
    };
    if (tool.inputSchema === skill && ['access','grant','revoke'].includes(name)) {
      const personal = personalScopes;
      return {
        oneOf:[
          {required:['source','skill_id'],properties:{source:{enum:['personal',...personal]}},...exclude('scope','item_id')},
          {required:['scope','item_id'],properties:{scope:{enum:personal}},...exclude('source','skill_id')},
        ],
        dependencies:{project_id:{properties:{source:{const:'private-project'},scope:{const:'private-project'}}}},
      };
    }
    if (tool.inputSchema !== scheduledTasks) return {};
    if (name==='create') return {properties:{task:{type:'object',required:Object.keys(requiredScheduleFields),
      anyOf:[{required:['prompt'],properties:{prompt:{type:'string',pattern:'\\S'}}},
        {required:['program'],properties:{program:{type:'object'}}}]}}};
    if (name==='update') return {properties:{task:{type:'object',minProperties:1}}};
    if (name==='runs') return {not:{required:['run_id'],anyOf:runListOptions.map(key=>({required:[key]}))}};
    return {};
  }
  if (action) {
    const fields = tool.contract[action];
    const selected = Object.fromEntries([...fields.required, ...fields.optional].map(field => [field, properties[field]]));
    // Keep the transitive closure of local draft-7 references, including shared IDs.
    const { definitions, ...schemaBase } = parameters;
    if (definitions) {
      const needed: Record<string, unknown> = {};
      function visit(value: unknown) {
        if (!value || typeof value !== 'object') return;
        const ref = (value as { $ref?: string }).$ref;
        if (ref?.startsWith('#/definitions/')) {
          const key = ref.slice('#/definitions/'.length);
          if (!Object.hasOwn(needed, key)) {
            needed[key] = (definitions as Record<string, unknown>)[key];
            visit(needed[key]);
          }
        }
        Object.values(value).forEach(visit);
      }
      visit(selected);
      if (Object.keys(needed).length) Object.assign(schemaBase, { definitions: needed });
    }
    const extra = constraints(action);
    return { ...schemaBase, type:'object', required:['action', ...fields.required],
      properties:{action:{type:'string', const:action}, ...selected},
      ...(Object.keys(extra).length && {allOf:[extra]}) };
  }
  const rules=Object.entries(tool.contract).map(([name,fields])=>{
    const extra = constraints(name);
    return {
      ...extra,
      properties:{action:{const:name},...extra.properties},
      ...(fields.required.length && {required:fields.required}),
      propertyNames:{enum:['action',...new Set([...fields.required,...fields.optional])]},
    };
  });
  return { ...parameters, type: 'object', properties, dependencies:{action:{oneOf:rules}} };
}

// Nested calls use the same write classification as the public action contract.
export function capabilityWrites(name: string, args: Fields): boolean {
  const contract: Record<string,ActionFields> | undefined = Object.hasOwn(actionContracts,name)
    ? actionContracts[name as keyof typeof actionContracts] : undefined;
  const action = String(args?.action);
  if (!contract || !Object.hasOwn(contract, action)) return true;
  const {writes} = contract[action];
  return typeof writes === 'function' ? writes(args) : writes;
}

function visibleTools(tools: Map<string, AgentCapability>) {
  return [...tools].filter(([name]) => name !== 'history' && name !== 'scheduled_tasks');
}

export function registerAgentDocsMcp(app: FastifyInstance) {
  // Only the schema compiler is shared. Transport, credentials and handlers remain request-local.
  const jsonSchemaValidator = new AjvJsonSchemaValidator();
  app.post('/invoke-batch', {bodyLimit:384 * 1024}, async (req, reply) => {
    const input = platformBatch.safeParse(req.body);
    if (!input.success) return reply.code(400).send(invalidSchema('批量调用参数无效', input.error).structuredContent);
    const batch = await runToolBatch(agentCapabilityRegistry(tabApi(app, req.headers.authorization)), input.data);
    return batch.isError ? reply.code(503).send(batch.structuredContent) : batch.structuredContent;
  });
  app.route({ method: ['POST', 'GET', 'DELETE'], url: '/mcp', bodyLimit: 384 * 1024, handler: async (req, reply) => {
    const localPeer = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
    if (!localPeer || req.headers.origin || !['localhost', '127.0.0.1', '::1', '[::1]'].includes(req.hostname)) {
      return reply.code(403).send({ error: '此 MCP 入口仅供本机受管 Agent 使用' });
    }
    if (req.method !== 'POST') return reply.code(405).header('Allow', 'POST').send();

    const server = new Server({ name: 'AgentManager', version: '2.0.0' }, { jsonSchemaValidator, capabilities: { tools: {} } });
    const tools = agentCapabilityRegistry(tabApi(app, req.headers.authorization!));
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: visibleTools(tools).map(([name, tool]) => ({
        name, description: tool.description, annotations: tool.annotations, inputSchema: toolInputSchema(tool),
      })),
    }));
    server.setRequestHandler(CallToolRequestSchema, ({ params: { name, arguments: args } }) => {
      const tool = tools.get(name);
      return tool ? invokeCapability(tool, args ?? {}) : invalid('未知的平台工具', ['name']);
    });

    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      const headers = new Headers();
      for (const name of ['accept', 'content-type', 'mcp-protocol-version', 'mcp-session-id']) {
        const value = req.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
      const request = new Request('http://localhost/mcp', { method: 'POST', headers });
      const response = await transport.handleRequest(request, { parsedBody: req.body });
      return reply.code(response.status).headers(Object.fromEntries(response.headers)).send(await response.text());
    } finally {
      await server.close();
    }
  } });
}

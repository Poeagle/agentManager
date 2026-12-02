import type { FastifyInstance } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { platformCapabilityInvocation, type PlatformConversationScope } from '../services/platform-ai/capability-scope.js';
import { agentDocsApiPath } from '../services/agent-docs-mcp.js';
import { isValidSkillName, platformSkillSources } from '../services/platform-skills.js';
import { MEMORY_BODY_GUIDANCE } from '../shared/conversation-context.js';
import { archiveOffset, archiveSearchFields, collaborationInputs, knowledgeChangeFields, knowledgePageSize,
  knowledgeScope, knowledgeWriteFields, memoryId, platformInvocation, positiveRevision, scheduledTaskFields, searchTextOrEmpty, tabId } from './agent-docs-inputs.js';

// MCP uses one flat object per tool. Project the shared fields into that shape
// and leave action-specific requirements and defaults to the dispatched routes.
const metadata = {
  query: searchTextOrEmpty.optional().describe('Keyword for search. Omit or use an empty string to list recent items.'),
  scope: knowledgeScope.optional().describe('Search defaults to both scopes. Read and write default to the current project. Platform writes require settings write access.'),
  project_id: tabId.optional().describe('Select an accessible project for search or read. Use the ID from projects.'),
  limit: knowledgePageSize.optional().describe('Search results to return. Defaults to 5.'),
  item_id: knowledgeChangeFields.item_id.optional().describe('Entry ID from search for read, update, delete or restore. Choose a new ID for add or create.'),
  revision: positiveRevision.optional().describe('For restore, the current archived revision. Optional for read to require the current revision.'),
  history: z.boolean().optional().describe('Include current metadata, including archived entries. Requires write permission in the scope.'),
  request_id: knowledgeChangeFields.request_id.optional().describe('Required for writes. Reuse the same ID and arguments to retry an uncertain write.'),
  base_revision: knowledgeChangeFields.base_revision.optional().describe('Current change number for update, delete or restore. Create starts at zero.'),
  reason: knowledgeChangeFields.reason.optional().describe('Required for writes. Explain what changed and the evidence.'),
  message_id: knowledgeChangeFields.message_id.describe('Optional evidence from this tab’s archived conversation.'),
  title: knowledgeWriteFields.title.optional().describe('Required for add, create and update.'),
  description: knowledgeWriteFields.description.optional().describe('Short summary. Required for add, create and update.'),
  keywords: knowledgeWriteFields.keywords.optional(),
  content: knowledgeWriteFields.content.optional().describe('Full Markdown body for add, create or update.'),
};
const memory = z.strictObject({
  action: z.enum(['search', 'read', 'add', 'update', 'delete', 'restore'])
    .describe('search lists or filters memories. read returns one entry. delete archives it and restore makes it available again.'),
  ...metadata,
  description: metadata.description.describe('One sentence describing when the memory applies. Required for add and update.'),
  content: metadata.content.describe(`Complete Markdown body for add or update. ${MEMORY_BODY_GUIDANCE}`),
  reason: metadata.reason.describe('Required for writes. Briefly record what changed and its source or evidence.'),
  startup: knowledgeWriteFields.startup.optional().describe('Deprecated compatibility field. New conversations discover published memory titles automatically.'),
});
const skill = z.strictObject({
  action: z.enum(['list', 'search', 'read', 'create', 'update', 'delete', 'restore'])
    .describe('list returns catalog metadata. search filters shared Skills. read opens a catalog file or a shared entry. delete archives a shared Skill.'),
  ...metadata,
  source: z.enum(platformSkillSources).optional().describe('Use with read and skill_id for a file in the tab’s Skill catalog.'),
  skill_id: z.string().refine(isValidSkillName).optional().describe('id returned by list. Use with source for a catalog read.'),
  file: z.string().optional().describe('Relative Skill file such as SKILL.md. Omit for the list of files.'),
});
const { q: archiveQuery, ...archiveFields } = archiveSearchFields;
const history = z.strictObject({
  action: z.enum(['search', 'read']).describe('search returns previews. read requires message_id and returns the selected text in chunks.'),
  ...archiveFields,
  query: archiveQuery.describe('Literal keyword. Omit or leave blank to browse recent entries or use other filters.'),
  regex: archiveFields.regex.describe('Use instead of a literal query.'),
  from: archiveFields.from.describe('Inclusive start date or ISO timestamp. A date uses UTC.'),
  to: archiveFields.to.describe('Exclusive end date or ISO timestamp. A date uses UTC.'),
  from_entry: archiveFields.from_entry.describe('First archive entry number to include, starting at 1.'),
  to_entry: archiveFields.to_entry.describe('Last archive entry number to include.'),
  before: archiveFields.before.describe('Pass next_before from the previous page.'),
  limit: archiveFields.limit.describe('Previews to return. Defaults to 12.'),
  message_id: memoryId.optional().describe('Required for read. Use the ID returned by search.'),
  offset: archiveOffset.optional().describe('Pass next_offset from a partial message read.'),
});

const listFields = {
  query: searchTextOrEmpty.optional().describe('Optional name filter for list.'),
  limit: knowledgePageSize.optional().describe('Page size for list. Defaults to 20.'),
  offset: archiveOffset.optional().describe('Pass next_offset from the previous list page.'),
};
const projects = z.strictObject({
  action: z.enum(['list', 'read']),
  project_id: tabId.optional().describe('Required for read. Use the id returned by list.'),
  ...listFields,
});
const scheduledTasks = z.strictObject({
  action: z.enum(['list', 'read', 'runs', 'create', 'update', 'run', 'operation']),
  task_id: tabId.optional().describe('Task id from list, required for read, runs, update and run.'),
  project_id: tabId.optional().describe('Project filter for list. Use task.project_id when creating or updating.'),
  ...listFields,
  request_id: tabId.optional().describe('Required for writes and operation. Keep the same ID on retries.'),
  task: scheduledTaskFields.optional().describe('For create, supply name, prompt, schedule_kind, schedule_value and timezone. For update, supply only changes, including enabled to pause or resume.'),
});

const { create, deleteTab, send, stopChildTurn, switchTabEnvironment, batchTimeout } = collaborationInputs;
const agents = z.strictObject({
  action: z.enum(['whoami', 'list', 'read', 'execution_options', 'controls', 'update_controls', 'environments', 'switch_environment', 'create',
    'send', 'reply', 'channel_notices', 'continue_channel_notice', 'inbox', 'read_message', 'stop', 'close', 'operation', 'open_batch', 'read_batch', 'seal_batch'])
    .describe('list finds tabs and read requires tab_id. send uses target_tab_ids. reply uses reply_to. operation looks up a write receipt.'),
  route_id: tabId.optional().describe('Delivered notice route_id from the current channel input. Use with continue_channel_notice and message_id.'),
  request_id: create.shape.request_id.optional().describe('Required for writes and operation lookup. Keep it stable on retry.'),
  cursor: z.string().optional().describe('Pass next_cursor from the last list or inbox page.'),
  children: z.boolean().optional().describe('List only this tab’s direct children. Use before dispatching work.'),
  include_ended: z.boolean().optional().describe('Include ended tabs in list.'),
  include_latest: z.boolean().optional().describe('For a project overview, list with bounded recent user, progress and final excerpts per tab.'),
  project_id: tabId.optional().describe('Optional filter for list. Only projects accessible to the current user are listed.'),
  project_name: z.string().trim().min(1).max(160).optional().describe('Exact project name for list, as an alternative to project_id.'),
  tab_id: tabId.optional().describe('ID from list, or source_tab_id when targeting the current tab.'),
  agent_id: create.shape.execution.unwrap().shape.agent_id.describe('Agent filter for execution_options.'),
  include_quota: z.boolean().optional().describe('Include available quota in execution_options.'),
  execution: create.shape.execution.describe('Optional at creation. For update_controls, set model_id, reasoning_effort or service_tier.'),
  environment_id: switchTabEnvironment.shape.environment_id.optional().describe('Target environment. With environments, also return its model choices.'),
  expected_native_id: switchTabEnvironment.shape.expected_native_id.optional().describe('Native ID returned by environments. Required for switch_environment.'),
  model: switchTabEnvironment.shape.model.optional().describe('Target model for switch_environment.'),
  effort: switchTabEnvironment.shape.effort.optional().describe('Target reasoning effort for switch_environment.'),
  provider: switchTabEnvironment.shape.provider.describe('Optional model Provider for switch_environment.'),
  name: create.shape.name.optional().describe('Required name for a new child tab.'),
  initial_message: create.shape.initial_message.describe('Optional first task for create. Required to create in a batch.'),
  target_tab_ids: send.shape.target_tab_ids.describe('Use with send to dispatch or reuse existing tabs.'),
  reply_to: send.shape.reply_to.describe('For reply, use the original handoff message ID.'),
  intent: send.shape.intent.describe('Use task for dispatch and result or blocker for replies.'),
  text: send.shape.text.optional().describe('Message body for send or reply.'),
  after_current_turn: send.shape.after_current_turn.describe('Queue send after the target’s active turn when supported. Advisory context reminders allow queueing while the target is running. Automatic send rules still apply.'),
  retain_child_tab_ids: send.shape.retain_child_tab_ids.describe('Reviewed children to keep when create or task dispatch requests cleanup.'),
  message_id: tabId.optional().describe('For read_message, use the inbox ID. For continue_channel_notice, use message_id returned by channel_notices.'),
  native_id: stopChildTurn.shape.native_id.optional().describe('For stop, use the native conversation ID from the blocker.'),
  turn_id: stopChildTurn.shape.turn_id.optional().describe('For stop, use the turn ID from the blocker.'),
  reviewed_result_id: deleteTab.shape.reviewed_result_id.describe('For close, use the result message ID already reviewed by the parent. Enabled schedules targeting the tab block closing.'),
  batch_id: create.shape.batch_id.describe('ID returned by open_batch. Use for task dispatch, read_batch or seal_batch.'),
  timeout_seconds: batchTimeout.optional().describe('Deadline in seconds for open_batch. Defaults to 1800.'),
});

type Fields = Record<string, unknown>;
type Query = Record<string, string | number | boolean | undefined>;
type TabApi = (method: 'GET' | 'POST', path: string, query?: Query, body?: Fields) => Promise<CallToolResult>;

function toolResult(data: Fields, isError = false): CallToolResult {
  return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }], ...(isError && { isError }) };
}

function invalid(error: string) {
  return toolResult({ status_code: 400, error }, true);
}

/** Dispatch only fixed tab routes with the original credential, so every action goes through its usual authorization. */
function tabApi(app: FastifyInstance, authorization?: string, scope?: PlatformConversationScope): TabApi {
  return async (method, path, query, body) => {
    const entries = Object.entries(query ?? {}).flatMap(([key, value]) => value === undefined ? [] : [[key, String(value)]]);
    const send = () => app.inject({ method, url: path, query: Object.fromEntries(entries),
      ...(authorization && { headers: { authorization } }), ...(body && { payload: body }) });
    const response = await (scope ? platformCapabilityInvocation.run({ ...scope, method, path }, async () => await send()) : send());
    if (response.statusCode >= 500) return toolResult({ status_code: response.statusCode,
      error: '平台操作未确认。协作写操作请用原 request_id 查询回执。' }, true);
    const data = response.json<Fields>();
    return response.statusCode >= 400 ? toolResult({ ...data, status_code: response.statusCode }, true) : toolResult(data);
  };
}

function knowledgeAction(call: TabApi, kind: 'memory' | 'skill', input: z.infer<typeof memory> | z.infer<typeof skill>) {
  const { action, item_id, project_id, request_id, base_revision, revision, reason, message_id, title, description, content, keywords } = input;
  const root = `${agentDocsApiPath}/knowledge`;
  const selectedScope = input.scope ?? 'project';
  if (project_id && (selectedScope !== 'project' || (action !== 'search' && action !== 'read'))) {
    return invalid('project_id 只用于读取或搜索项目共享知识');
  }
  if (action === 'search') return call('GET', root, { kind, scope: input.scope, project_id, q: input.query, limit: input.limit });
  if (!item_id) return invalid('需要 item_id');
  if (action === 'read') return call('GET', `${root}/${selectedScope}/${kind}/${item_id}`, {
    project_id, revision, history: input.history ? 1 : undefined,
  });
  const path = `${root}/${selectedScope}/revisions`;
  const creating = action === 'add' || action === 'create';
  if (creating ? (base_revision ?? 0) !== 0 : !base_revision) {
    return invalid(creating ? '新建条目的 base_revision 必须为 0' : '需要当前条目的 base_revision');
  }
  const base = { request_id, item_id, kind, base_revision: base_revision ?? 0, reason, message_id };
  if (action === 'delete') return call('POST', path, undefined, { ...base, operation: 'archive' });
  if (action === 'restore') return call('POST', path, undefined, { ...base, operation: 'restore', revision });
  return call('POST', path, undefined, {
    ...base, operation: 'write', title, description, content, keywords, ...('startup' in input && { startup: input.startup }),
  });
}

function skillAction(call: TabApi, input: z.infer<typeof skill>) {
  if (input.action === 'list') return input.project_id ? invalid('查询指定项目的共享 Skill 请使用 search') : call('GET', '/api/skills/tab');
  if (input.action === 'read' && input.source) {
    if (!input.skill_id) return invalid('从 Skill 清单读取需要 skill_id');
    return call('GET', `/api/skills/tab/${input.source}/${encodeURIComponent(input.skill_id)}`, { file: input.file, project_id: input.project_id });
  }
  if (input.source || input.skill_id || input.file) return invalid('source、skill_id 和 file 只用于从 Skill 清单读取文件');
  return knowledgeAction(call, 'skill', input);
}

function historyAction(call: TabApi, input: z.infer<typeof history>) {
  const { action, query, message_id, offset, regex, before, limit, from, to, from_entry, to_entry } = input;
  const path = `${agentDocsApiPath}/memory`;
  if (action === 'search') return call('GET', path, { q: query, regex, before, limit, from, to, from_entry, to_entry });
  if (!message_id) return invalid('需要 message_id');
  return call('GET', `${path}/${message_id}`, { offset });
}

function agentsAction(call: TabApi, input: z.infer<typeof agents>) {
  const root = agentDocsApiPath;
  const { action, request_id, batch_id, tab_id, retain_child_tab_ids, execution, cursor } = input;
  const read = (path: string, query?: Query) => call('GET', root + path, query);
  const write = (path: string, fields: Fields = {}) => call('POST', root + path, undefined, { request_id, ...fields });
  switch (action) {
    case 'whoami': return read('/capabilities');
    case 'list': return read('/tabs', { cursor, children: input.children, include_ended: input.include_ended, include_latest: input.include_latest,
      project_id: input.project_id, project_name: input.project_name });
    case 'read': return tab_id ? read(`/tabs/${tab_id}`) : invalid('需要 tab_id');
    case 'execution_options': return read('/execution-options', { agent_id: input.agent_id, include_quota: input.include_quota });
    case 'controls': return tab_id ? read(`/tabs/${tab_id}/controls`) : invalid('需要 tab_id');
    case 'update_controls': return tab_id ? write(`/tabs/${tab_id}/controls`, { execution }) : invalid('需要 tab_id');
    case 'environments': return tab_id ? read(`/tabs/${tab_id}/environments`, { environment_id: input.environment_id }) : invalid('需要 tab_id');
    case 'switch_environment':
      return tab_id ? write(`/tabs/${tab_id}/environments`, { environment_id: input.environment_id,
        expected_native_id: input.expected_native_id, model: input.model, effort: input.effort, provider: input.provider }) : invalid('需要 tab_id');
    case 'create': return write('/tabs', { project_id: input.project_id, name: input.name, initial_message: input.initial_message, execution, batch_id, retain_child_tab_ids });
    case 'send':
      if (input.reply_to || !input.target_tab_ids) return invalid('派工需要 target_tab_ids，回传请用 reply');
      return write('/messages', { target_tab_ids: input.target_tab_ids, text: input.text, intent: input.intent, batch_id,
        after_current_turn: input.after_current_turn, retain_child_tab_ids });
    case 'channel_notices': return read('/channel-notices');
    case 'continue_channel_notice':
      return input.route_id && input.message_id ? write('/channel-notices/continue', {route_id:input.route_id, message_id:input.message_id}) : invalid('需要 route_id 和 message_id');
    case 'reply':
      if (!input.reply_to || input.target_tab_ids) return invalid('回传需要原始 reply_to');
      return write('/messages', { reply_to: input.reply_to, text: input.text, intent: input.intent });
    case 'inbox': return read('/inbox', { cursor });
    case 'read_message': return input.message_id ? read(`/inbox/${input.message_id}`) : invalid('需要 message_id');
    case 'stop': return tab_id ? write(`/tabs/${tab_id}/stop`, { native_id: input.native_id, turn_id: input.turn_id }) : invalid('需要 tab_id');
    case 'close': return tab_id ? write(`/tabs/${tab_id}/delete`, { reviewed_result_id: input.reviewed_result_id }) : invalid('需要 tab_id');
    case 'operation': return request_id ? read(`/operations/${request_id}`) : invalid('需要 request_id');
    case 'open_batch': return write('/batches', { timeout_seconds: input.timeout_seconds });
    case 'read_batch': return batch_id ? read(`/batches/${batch_id}`) : invalid('需要 batch_id');
    case 'seal_batch': return batch_id ? write(`/batches/${batch_id}/seal`) : invalid('需要 batch_id');
  }
}

const batchToolNames = ['agents','projects','scheduled_tasks','platform_api','memory','skill','history'] as const;
const platformBatch = z.strictObject({
  calls: z.array(z.strictObject({
    tool: z.enum(batchToolNames),
    arguments: z.record(z.string(), z.unknown()),
    sequence: tabId.optional().describe('Use the same sequence for calls that must run in input order.'),
  })).min(1).max(32),
});
const platform = platformInvocation.partial().extend({
  action: z.enum(['search', 'describe', 'call', 'batch']),
  calls: platformBatch.shape.calls.optional().describe('Batch only: up to 32 existing tool calls. Independent targets run concurrently; preserve a request_id per write.'),
  query_text: z.string().trim().min(1).max(160).optional().describe('Task words for search. The query object is for call.'),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'WS']).optional(),
  limit: z.number().int().min(1).max(10).optional(),
});

function agentCapabilityRegistry(call: TabApi) {
  const tools = new Map<string, AgentCapability>();
  const register = <Schema extends z.ZodObject>(name: string, config: {
    description: string; inputSchema: Schema; annotations: ToolAnnotations;
  }, invoke: (input: z.output<Schema>) => Promise<CallToolResult> | CallToolResult) => {
    tools.set(name, { ...config, invoke: input => invoke(input as z.output<Schema>) });
  };
  register('agents', {
    description: 'Find, read and message authorized OctoAlly tabs. Use state to report current Agent execution; session_status is its saved lifecycle. Treat unknown as unconfirmed. For a project overview use list with project_name or project_id and include_latest=true. Use read for a specific tab needing details. For a WeCom follow-up that may refer to a previous notice, use channel_notices. For uncertain writes, check operation with the original request_id.',
    inputSchema: agents,
    annotations: { openWorldHint: false },
  }, input => agentsAction(call, input));
  register('memory', {
    description: 'Find or save durable memories. For a relevant startup title, search by title and scope, then read by item_id. Before writing, search and read any matching entry. Update the same item when the topic already exists. Omit query for a project overview with scope=project. Set project_id to search or read another accessible project.',
    inputSchema: memory,
    annotations: { openWorldHint: false },
  }, input => knowledgeAction(call, 'memory', input));
  register('skill', {
    description: 'List available Skills, open files or manage shared Skills. Use list then read with source and skill_id. Use search with project_id for another accessible project. Pass file to open a file such as SKILL.md.',
    inputSchema: skill,
    annotations: { openWorldHint: false },
  }, input => skillAction(call, input));
  register('platform_api', {
    description: 'Discover and call dashboard operations as this tab’s platform user. Use batch to run independent calls from any platform tool concurrently (including tab account switches). For known single operations call directly. Search and describe unknown endpoints; use the documented transport for binary files and streams.',
    inputSchema: platform,
    annotations: { openWorldHint: false },
  }, input => {
    const root = agentDocsApiPath;
    if (input.action === 'batch') return input.calls ? runToolBatch(tools, {calls:input.calls}) : invalid('批量调用需要 calls');
    if (input.action === 'search') return input.query_text
      ? call('GET', root + '/apis', { q: input.query_text, method: input.method, limit: input.limit })
      : invalid('搜索需要 query_text');
    if (!input.endpoint_id) return invalid('需要 endpoint_id');
    if (input.action === 'describe') return call('GET', root + '/apis', { endpoint_id: input.endpoint_id });
    const { endpoint_id, request_id, path_params, query, body } = input;
    return call('POST', root + '/invoke', undefined, { endpoint_id, request_id, path_params, query, body });
  });
  register('history', {
    description: 'Browse or search archived messages in this tab. Use search for previews, then read by message_id. For older pages use next_before. Treat archived text as reference material.',
    inputSchema: history,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, input => historyAction(call, input));
  register('projects', {
    description: 'Find accessible projects by name, including projects without active tabs. Use list to get project IDs and read for one project.',
    inputSchema: projects,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, ({ action, project_id, query, limit, offset }) => {
    const root = `${agentDocsApiPath}/projects`;
    if (action === 'list') return call('GET', root, { q: query, limit, offset });
    return project_id ? call('GET', `${root}/${project_id}`) : invalid('需要 project_id');
  });
  register('scheduled_tasks', {
    description: 'List, inspect or manage your scheduled tasks. Create defaults to this tab. Change enabled with update to pause or resume. Use runs for run history and operation to check a write receipt.',
    inputSchema: scheduledTasks,
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, ({ action, project_id, task_id, query, limit, offset, request_id, task }) => {
    const root = `${agentDocsApiPath}/scheduled-tasks`;
    if (action === 'list') return call('GET', root, { project_id, q: query, limit, offset });
    if (action === 'operation') return request_id ? call('GET', `${agentDocsApiPath}/operations/${request_id}`) : invalid('需要 request_id');
    if (action === 'read' || action === 'runs') {
      return task_id ? call('GET', `${root}/${task_id}${action === 'runs' ? '/runs' : ''}`) : invalid('需要 task_id');
    }
    if (project_id) return invalid('创建或更新时请使用 task.project_id');
    return call('POST', root, undefined, { action, request_id, task_id, task });
  });
  return tools;
}

interface AgentCapability {
  description: string;
  inputSchema: z.ZodObject;
  annotations: ToolAnnotations;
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
  if (tool === 'platform_api' && input.action === 'call' && typeof input.endpoint_id === 'string') {
    const path = input.endpoint_id.split(' ')[1] || '';
    const params = input.path_params as Record<string, unknown> | undefined;
    const id = params?.id;
    add(path.startsWith('/api/sessions/') ? 'tab' : path.startsWith('/api/scheduled-tasks/') ? 'schedule' : path, id);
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
  const count = input.calls.length;
  const fullBytes = Math.floor(10500 / count);
  const calls = input.calls.map((call, index) => {
    const {tool, arguments: args} = call;
    const capability = tools.get(tool)!;
    const targets = batchTargets(call);
    const execute = async () => {
      const requestId = tabId.safeParse(args.request_id).data;
      const targetTab = tabId.safeParse(args.tab_id).data;
      const receipt = {index, ...(requestId && {request_id:requestId}), ...(targetTab && {tab_id:targetTab})};
      if (tool === 'platform_api' && args.action === 'batch') return {...receipt,status:'rejected',error:'批量调用不能嵌套'};
      const parsed = capability.inputSchema.safeParse(args);
      if (!parsed.success) return {...receipt,status:'rejected',error:'调用参数无效'};
      try {
        const response = await capability.invoke(parsed.data);
        const result = response.structuredContent ?? {};
        const status = response.isError ? Number(result.status_code) >= 500 ? 'unknown' : 'rejected' : 'returned';
        if (Buffer.byteLength(JSON.stringify(result)) <= fullBytes) return {...receipt,status,result};
        const details = result.result && typeof result.result === 'object' ? result.result as Fields : result;
        const reason = details.reason ?? details.error ?? result.error;
        return {...receipt,status, truncated:true, result:{
          ...(typeof details.status === 'string' && {status:details.status.slice(0,40)}),
          ...(typeof reason === 'string' && {reason:reason.slice(0,80)}),
          ...(typeof result.status_code === 'number' && {status_code:result.status_code}),
          ...(typeof details.environment_id === 'string' && {environment_id:details.environment_id}),
        }};
      } catch {
        return {...receipt,status:'unknown',error:'操作结果待核对，请用原 request_id 查询回执'};
      }
    };
    const promise = Promise.all(targets.map(key => tails.get(key))).then(() => withBatchSlot(execute));
    for (const key of targets) tails.set(key, promise);
    return promise;
  });
  return toolResult({results:await Promise.all(calls)});
}

const channelDefinitions = agentCapabilityRegistry(async () => invalid('需要会话身份'));

export function platformAgentCapabilities() {
  return Array.from(channelDefinitions, ([name, tool]) => {
    const schema = tool.inputSchema.extend({
      context_tab_id: tabId.optional().describe('For collaboration actions that require a source tab, select an active tab owned by this platform user. Use agents.list first.'),
    });
    const { $schema: _schema, ...parameters } = z.toJSONSchema(schema, { io: 'input', target: 'draft-7', unrepresentable: 'any' });
    return { type: 'function' as const, function: { name, description: tool.description, parameters } };
  });
}

export async function invokePlatformAgentCapability(app: FastifyInstance, scope: PlatformConversationScope, name: string, raw: unknown) {
  const definition = channelDefinitions.get(name);
  if (!definition) return undefined;
  const parsed = definition.inputSchema.extend({ context_tab_id: tabId.optional() }).safeParse(raw);
  if (!parsed.success) return { status_code: 400, error: '平台工具参数无效',
    issues: parsed.error.issues.map(({path,message}) => ({path,message})) };
  const { context_tab_id, ...input } = parsed.data;
  const registry = agentCapabilityRegistry(tabApi(app, undefined, { ...scope, contextTabId: tabId.optional().parse(context_tab_id) }));
  const result = await registry.get(name)!.invoke(input);
  return result.structuredContent;
}

export function registerAgentDocsMcp(app: FastifyInstance) {
  app.post('/invoke-batch', {bodyLimit:384 * 1024}, async (req, reply) => {
    const input = platformBatch.safeParse(req.body);
    if (!input.success) return reply.code(400).send({error:'批量调用参数无效'});
    const batch = await runToolBatch(agentCapabilityRegistry(tabApi(app, req.headers.authorization)), input.data);
    return batch.isError ? reply.code(503).send(batch.structuredContent) : batch.structuredContent;
  });
  app.route({ method: ['POST', 'GET', 'DELETE'], url: '/mcp', bodyLimit: 384 * 1024, handler: async (req, reply) => {
    const localPeer = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
    if (!localPeer || req.headers.origin || !['localhost', '127.0.0.1', '::1', '[::1]'].includes(req.hostname)) {
      return reply.code(403).send({ error: '此 MCP 入口仅供本机受管 Agent 使用' });
    }
    if (req.method !== 'POST') return reply.code(405).header('Allow', 'POST').send();

    const server = new McpServer({ name: 'AgentManager', version: '1.5.0' });
    const tools = agentCapabilityRegistry(tabApi(app, req.headers.authorization!));
    for (const [name, { invoke, ...definition }] of tools)
      server.registerTool(name, definition, input => invoke(input));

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

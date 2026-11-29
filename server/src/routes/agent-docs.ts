import { createHash, randomUUID } from 'node:crypto';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { findUserById, userCanUseToolForProject } from '../auth.js';
import { getDb } from '../db/index.js';
import { agentDocsAllowed, agentDocsTabAccessible, childAgentInstructions, authenticatedPlatformTab, withAgentDocsCreation, withAgentDocsHandoff } from '../services/agent-docs.js';
import { agentDocsMcpPath } from '../services/agent-docs-mcp.js';
import type { NotificationInput, NotificationSession } from '../services/notifications.js';
import { agentDocsBatchLimits, agentDocsBatchScheduler, agentDocsBatchSnapshot, getAgentDocsBatch,
  initAgentDocsBatches, openAgentDocsBatch, rebindActiveAgentDocsBatches, reserveAgentDocsBatch, sealAgentDocsBatch, type AgentDocsBatch } from '../services/agent-docs-batches.js';
import { agentForSession, getAgent } from '../services/agents/index.js';
import { readAgentRuntime, sessionAgentContext } from '../services/agents/session.js';
import { canUseSessionEnvironment } from '../services/agents/environment-access.js';
import { executionSettingsPatch, inPlaceModelChoices } from '../services/agents/model-preferences.js';
import type { AgentControls, ModelPreference } from '../services/agents/types.js';
import { nativeConversationId } from '../services/session-identity.js';
import { sessionPresenter } from '../services/session-labels.js';
import { inspectSendGuard, sendGuardPolicy } from '../services/conversation-send-guard.js';
import { prepareBriefSend } from '../shared/conversation-brief.js';
import { automaticConversationContext } from '../shared/conversation-context.js';
import { broadcastEphemeral } from '../services/event-store.js';
import { getTracker } from '../services/session-state.js';
import { canQueueSessionRecordDeletion, consumePendingSpawn, getSession, killSession, newSessionConversation, spawnSession, waitForSessionLifecycle, waitForStoppedSessionLifecycle, type Session } from '../services/session-manager.js';
import { platformApi, PlatformApiError } from '../services/platform-ai/tools.js';
import { removeSessionTabs } from '../services/session-tabs.js';
import { sessionRecordDeletionState } from '../services/session-record-deletion.js';
import { buildAgentDocsApiSearch } from '../services/agent-docs-api-search.js';
import { effectivePermissions } from '../services/rbac.js';
import { listTabConversationMemory, readTabConversationMemory, tabMemoryLimits, TabMemoryRegexError } from '../services/tab-conversation-memory.js';
import { registerAgentKnowledgeRoutes } from './shared-knowledge.js';
import { registerAgentDocsMcp } from './agent-docs-mcp.js';

const LIMITS = { page_size: 50, targets: 8, pending_submissions: 20, message_bytes: 48 * 1024,
  operation_retention_seconds: 7 * 24 * 60 * 60, retained_children: 500, ...agentDocsBatchLimits };
const tabId = z.string().regex(/^[\w-]{1,100}$/);
const retainedChildren = z.array(tabId).max(LIMITS.retained_children).optional();
const message = z.string().trim().min(1).refine(text => Buffer.byteLength(text) <= LIMITS.message_bytes);
const create = z.object({
  request_id: tabId,
  name: z.string().trim().min(1).max(120),
  execution: z.object({
    agent_id: tabId.optional(),
    environment_id: z.string().min(1).max(160).optional(),
    model_id: z.string().min(1).max(160).optional(),
    reasoning_effort: z.string().max(50).optional(),
    service_tier: z.string().max(50).optional(),
  }).strict().optional(),
  initial_message: message.optional(),
  retain_child_tab_ids: retainedChildren,
  batch_id: tabId.optional(),
}).strict().refine(input => !input.batch_id || !!input.initial_message);
const updateTabControls = z.object({
  request_id: tabId,
  execution: executionSettingsPatch,
}).strict();
const deleteTab = z.object({
  request_id: tabId,
  delete_history: z.boolean().default(false),
  reviewed_result_id: tabId.optional(),
}).strict().refine(input => !input.reviewed_result_id || !input.delete_history);
const stopChildTurn = z.object({
  request_id: tabId,
  native_id: z.string().min(1).max(2048),
  turn_id: z.string().min(1).max(512).regex(/^[^\x00-\x1f\x7f]+$/),
}).strict();
const send = z.object({
  request_id: tabId,
  target_tab_ids: z.array(tabId).min(1).max(LIMITS.targets).refine(items => new Set(items).size === items.length).optional(),
  reply_to: tabId.optional(),
  intent: z.enum(['task', 'progress', 'result', 'note', 'blocker']).optional(),
  batch_id: tabId.optional(),
  text: message,
  after_current_turn: z.boolean().optional(),
  retain_child_tab_ids: retainedChildren,
}).strict().refine(input => (!input.after_current_turn || !!input.target_tab_ids) && !!input.target_tab_ids !== !!input.reply_to &&
  (!input.batch_id || (!!input.target_tab_ids && input.intent === 'task')) &&
  (input.intent !== 'blocker' || !!input.reply_to));
const openBatch = z.object({
  request_id: tabId,
  timeout_seconds: z.number().int().min(1).max(LIMITS.batch_timeout_max).default(LIMITS.batch_timeout_default),
}).strict();
const sealBatch = z.object({ request_id: tabId }).strict();
const apiLookup = z.union([
  z.object({ q: z.string().trim().min(1).max(160), method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'WS']).optional(),
    limit: z.string().regex(/^(?:[1-9]|10)$/).transform(Number).optional().default(5) }).strict(),
  z.object({ endpoint_id: z.string().trim().min(1).max(160) }).strict(),
]);
const memoryId = z.string().regex(/^[1-9]\d{0,9}-[a-f0-9]{32}$/);
const memoryDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const memoryEntry = z.string().regex(/^[1-9]\d{0,8}$/).transform(Number);
const memoryQuery = z.object({
  before: memoryId.optional(), q: z.string().trim().min(1).max(160).optional(),
  regex: z.string().min(1).max(160).optional(),
  from: memoryDate.optional(), to: memoryDate.optional(),
  from_entry: memoryEntry.optional(), to_entry: memoryEntry.optional(),
  limit: z.string().regex(/^(?:[1-9]|1\d|20)$/).transform(Number).optional().default(12),
}).strict().refine(query => !(query.q && query.regex)
  && (!query.from || !query.to || Date.parse(query.from) < Date.parse(query.to))
  && (!query.from_entry || !query.to_entry || query.from_entry <= query.to_entry));
const memoryOffset = z.object({ offset: z.string().regex(/^\d{1,9}$/).transform(Number).optional().default(0) }).strict();

interface Scope { source: Session; userId: string; projectId: string }
interface Handoff { id: string; target_tab_id: string; source_tab_id: string; source_label: string; request_id: string; reply_to: string | null; batch_id: string | null; status: string; preview: string; intent: string; result_replied: number; created_at: string; cursor: number }
interface Operation { fingerprint: string; state: 'pending' | 'settled'; result: string | null }
type Json = Record<string, unknown>;

function scopeFor(req: FastifyRequest): Scope | undefined {
  const source = authenticatedPlatformTab(req.headers.authorization, getSession);
  if (source) return { source, userId: source.created_by_user_id!, projectId: source.project_id! };
}

function sourceExecution(session: Session) {
  const adapter = agentForSession(session);
  return {
    agent_id: adapter.descriptor.id,
    environment_id: adapter.launch.collaborationEnvironmentId?.(session) ?? session.agent_environment_id ?? null,
  };
}

function ownedTab(scope: Scope, id: string, includeEnded = false) {
  const target = getSession(id);
  const accessible = includeEnded ? agentDocsTabAccessible : agentDocsAllowed;
  return target?.created_by_user_id === scope.userId && target.project_id === scope.projectId && accessible(target) ? target : undefined;
}

interface ChildCleanupOptions {
  onlyIds?: string[];
  excludeIds?: string[];
  batchId?: string;
  lockedTabId?: string;
}

const matchingTaskResult = `
  SELECT result.id FROM agent_docs_handoffs result
  WHERE result.reply_to=task.id AND result.source_tab_id=task.target_tab_id
    AND result.target_tab_id=task.source_tab_id AND result.intent='result'
    AND result.status IN ('stored','submitted','queued')
    AND result.created_at>=datetime('now','-7 days')
  ORDER BY result.rowid DESC LIMIT 1
`;
const trackedTask = `task.target_tab_id=? AND task.intent='task' AND task.reply_to IS NULL
  AND task.status<>'rejected' AND task.created_at>=datetime('now','-7 days')`;

function childCleanupCandidates(scope: Scope, options: ChildCleanupOptions = {}) {
  const db = getDb();
  const saved = db.prepare(`
    SELECT CASE WHEN json_valid(value)
      AND json_type(CASE WHEN json_valid(value) THEN value END, '$.terminalInstances')='array'
      THEN json_extract(value, '$.terminalInstances') END AS tabs
    FROM user_ui_state WHERE user_id=? AND key=?
  `).get(scope.userId, `project:${scope.projectId}`) as { tabs: string | null } | undefined;
  const children = db.prepare(`
    SELECT child.* FROM sessions child
    WHERE parent_session_id=? AND created_by_user_id=? AND project_id=? AND mode='session'
    AND (status IN ('running','detached') OR (
      status IN ('completed','failed','cancelled') AND id IN (
        SELECT json_extract(value, '$.id') FROM json_each(?) WHERE type='object'
      )
    ))
    AND NOT EXISTS (
      SELECT 1 FROM sessions descendant WHERE descendant.parent_session_id=child.id
        AND descendant.status IN ('running','detached','released','pending','launching')
    )
    ORDER BY child.rowid
  `).all(scope.source.id, scope.userId, scope.projectId, saved?.tabs ?? '[]') as Session[];
  const completedTask = db.prepare(`
    WITH tasks AS MATERIALIZED (
      SELECT task.id AS task_message_id, task.source_tab_id, task.batch_id, task.rowid AS task_order,
        (${matchingTaskResult}) AS result_message_id
      FROM agent_docs_handoffs task WHERE ${trackedTask}
    )
    SELECT task_message_id, result_message_id, batch_id FROM tasks
    WHERE source_tab_id=? AND NOT EXISTS (SELECT 1 FROM tasks WHERE result_message_id IS NULL)
    ORDER BY task_order DESC LIMIT 1
  `);
  const only = options.onlyIds && new Set(options.onlyIds), excluded = new Set(options.excludeIds);
  const present = sessionPresenter(scope.userId);
  const candidates: Array<{tab_id: string; name: string; state: string; can_delete: boolean;
    cleanup_review: {task_message_id: string; result_message_id: string}}> = [];
  for (const child of children) {
    const deliveryDepth = deliveryTails.get(child.id)?.depth ?? 0;
    const ownClose = options.lockedTabId === child.id ? 1 : 0;
    if (excluded.has(child.id) || only && !only.has(child.id) || !agentDocsTabAccessible(child)
      || sessionRecordDeletionState(child.id) === 'pending' || deliveryDepth > ownClose) continue;
    const tracker = getTracker(child.id);
    if (tracker && (tracker.hasPendingExecute || tracker.state.processState !== 'idle' || tracker.state.isPermission
      || tracker.state.promptType === 'choice' || tracker.state.promptType === 'confirmation')) continue;
    const completed = completedTask.get(child.id, scope.source.id) as
      { task_message_id: string; result_message_id: string; batch_id: string | null } | undefined;
    if (!completed || options.batchId && completed.batch_id === options.batchId) continue;
    candidates.push({
      tab_id: child.id, name: present(child).tab_name, state: tracker?.state.processState ?? child.status,
      can_delete: agentDocsAllowed(scope.source, 'write') && agentDocsTabAccessible(child, 'write'),
      cleanup_review: { task_message_id: completed.task_message_id, result_message_id: completed.result_message_id },
    });
    if (candidates.length > LIMITS.page_size) break;
  }
  return candidates;
}

function canUpdateControls(scope: Scope, target: Session) {
  return target.parent_session_id === scope.source.id && agentDocsAllowed(scope.source, 'write') &&
    agentDocsAllowed(target, 'write') && ['running', 'detached', 'released'].includes(target.status);
}

function executionSelection(value: {model?: string | null; effort?: string | null; service_tier?: string | null}) {
  return { model_id: value.model ?? null, reasoning_effort: value.effort || null, service_tier: value.service_tier ?? null };
}

type SessionControls = AgentControls & {can_edit: boolean; pending: ModelPreference | null; pending_status: string | null};
type SessionControlUpdate = Partial<ModelPreference> & {pending: ModelPreference | null; pending_status: 'saved' | 'submitted' | null};

function operation(scope: Scope, requestId: string): Operation | undefined {
  return getDb().prepare("SELECT fingerprint,state,result FROM agent_docs_operations WHERE tab_id=? AND request_id=? AND created_at>=datetime('now','-7 days')")
    .get(scope.source.id, requestId) as Operation | undefined;
}

function operationView(requestId: string, row: Operation) {
  const result = row.result ? JSON.parse(row.result) : null;
  if (result?.history_status === 'pending') {
    const state = sessionRecordDeletionState(result.tab_id);
    result.history_status = state ?? (getSession(result.tab_id) ? 'unknown' : 'deleted');
  }
  return { request_id: requestId, state: row.state, result };
}

function recordResult(scope: Scope, requestId: string, result: Json, settled = false) {
  getDb().prepare('UPDATE agent_docs_operations SET state=?,result=? WHERE tab_id=? AND request_id=?')
    .run(settled ? 'settled' : 'pending', JSON.stringify(result), scope.source.id, requestId);
}

async function mutate(scope: Scope, kind: string, input: { request_id: string }, work: () => Promise<Json>,
  options?: { dispatch?: { batchId: string; size: number }; childReview?: ChildCleanupOptions }) {
  const db = getDb(), dispatch = options?.dispatch;
  const requestId = input.request_id;
  const fingerprint = createHash('sha256').update(JSON.stringify([kind, input])).digest('hex');
  db.prepare("DELETE FROM agent_docs_operations WHERE created_at < datetime('now', '-7 days')").run();
  db.prepare("DELETE FROM agent_docs_handoffs WHERE created_at < datetime('now', '-7 days')").run();
  db.prepare("DELETE FROM agent_docs_batches WHERE wake_status<>'waiting' AND deadline < ?").run(Date.now() - LIMITS.operation_retention_seconds * 1000);
  const previous = operation(scope, requestId);
  if (previous) {
    if (previous.fingerprint !== fingerprint) throw Object.assign(Error('同一 request_id 对应了不同请求'), { statusCode: 409 });
    return operationView(requestId, previous);
  }
  const blocked = db.transaction(() => {
    if (options?.childReview) {
      const candidates = childCleanupCandidates(scope, options.childReview);
      if (candidates.length) return {
        request_id: requestId, state: 'not_started', code: 'child_cleanup_required',
        error: '派工前请复核已有子标签，优先沿用匹配的标签，关闭已验收的标签或明确保留待命',
        cleanup_candidates: candidates.slice(0, LIMITS.page_size),
        more_cleanup_candidates: candidates.length > LIMITS.page_size,
      };
    }
    if (dispatch && !reserveAgentDocsBatch(dispatch.batchId, scope.source.id, dispatch.size))
      throw Object.assign(Error('批次不可登记任务：不存在、已封批、已到期或任务数已达上限'), { statusCode: 409 });
    db.prepare("INSERT INTO agent_docs_operations(tab_id,request_id,fingerprint,state,batch_id,batch_size) VALUES(?,?,?,'pending',?,?)")
      .run(scope.source.id, requestId, fingerprint, dispatch?.batchId ?? null, dispatch?.size ?? null);
  })();
  if (blocked) return blocked;
  let result: Json;
  try { result = await work(); }
  catch {
    const partial = operation(scope, requestId)?.result;
    result = { ...(partial ? JSON.parse(partial) : {}), status: 'unknown', error: '操作结果待确认' };
  }
  recordResult(scope, requestId, result, true);
  return { request_id: requestId, state: 'settled', result };
}

const deliveryTails = new Map<string, { tail: Promise<unknown>; depth: number }>();

async function withOrderedDelivery<T>(id: string, deliver: () => Promise<T>) {
  const queue = deliveryTails.get(id) || { tail: Promise.resolve(), depth: 0 };
  if (queue.depth >= LIMITS.pending_submissions) return { tab_id: id, status: 'rejected', reason: '目标会话当前有太多待投递消息' };
  queue.depth++;
  const next = queue.tail.catch(() => {}).then(deliver);
  queue.tail = next;
  deliveryTails.set(id, queue);
  try { return await next; }
  finally {
    queue.depth--;
    if (queue.depth === 0) deliveryTails.delete(id);
  }
}

function deliver(app: Parameters<typeof platformApi>[0], scope: Scope, id: string, text: string, requestId: string, replyTo?: string, intent?: string, batchId?: string, afterCurrentTurn?: boolean) {
  return withOrderedDelivery(id, () => deliverOrdered(app, scope, id, text, requestId, replyTo, intent, batchId, afterCurrentTurn));
}

function deliveryBlocked(target: Session | undefined, id: string) {
  const tracker = getTracker(id)?.state;
  if (!target || !nativeConversationId(target) || !['running', 'detached', 'released'].includes(target.status)) return '目标标签不可投递';
  if (tracker?.isPermission || tracker?.promptType === 'choice' || tracker?.promptType === 'confirmation') return '目标正在等待用户交互';
}

function handoffText(sourceId: string, messageId: string, text: string, replyTo?: string, child = false, closeout = false) {
  const fields = [`source_tab_id=${sourceId}`, `message_id=${messageId}`];
  if (replyTo) fields.push(`reply_to=${replyTo}`);
  if (child) fields.push(`child_tab=${childAgentInstructions()}`);
  if (closeout) fields.push('closeout=验收后用 agent-docs 的 delete-tab --reviewed-result-id 立即关闭已空闲且无后续工作的子标签。');
  return `[Agent Manager handoff · ${fields.join(' · ')}]\n${text}`;
}

interface HandoffSubmission {
  targetId: string;
  userId: string;
  clientId: string;
  label: string;
  text: string;
  native: string;
  environment: string;
  afterCurrentTurn?: boolean;
}

const rejectHandoff = (reason: string) => new PlatformApiError(reason, 409, 'rejected');

async function prepareGuardedHandoff(app: Parameters<typeof platformApi>[0], input: HandoffSubmission, scope?: Scope) {
  const assertTarget = (expectedNative?: string) => {
    const source = scope && ownedTab(scope, scope.source.id);
    const target = getSession(input.targetId);
    if (!target || target.created_by_user_id !== input.userId || !agentDocsAllowed(target, 'write')
      || (scope && (!source || !agentDocsAllowed(source, 'write') || target.project_id !== scope.projectId))
      || (target.agent_environment_id || 'native') !== input.environment || !canUseSessionEnvironment(target, input.userId)
      || (expectedNative && nativeConversationId(target) !== expectedNative) || deliveryBlocked(target, target.id))
      throw rejectHandoff('消息来源、目标会话或账号已变化，消息尚未发送');
    return target;
  };
  const target = assertTarget(input.native);
  const agent = agentForSession(target);
  if (!(input.afterCurrentTurn ? agent.input.supportsFollowUp : agent.input.supportsImmediate))
    throw rejectHandoff('目标 Agent 不支持本次投递方式，消息尚未发送');
  const unfinished = getDb().prepare(`
    SELECT 1 FROM agent_docs_handoffs task
    WHERE ${trackedTask} AND task.id<>? AND NOT EXISTS (${matchingTaskResult}) LIMIT 1
  `);
  const assertNoOtherTasks = () => {
    if (unfinished.get(target.id, input.clientId)) throw rejectHandoff('目标已有任务待回传，暂缓简要压缩，消息尚未发送');
  };
  assertNoOtherTasks();
  const policy = sendGuardPolicy();
  const path = `/api/sessions/${encodeURIComponent(target.id)}`;
  let text = input.text;
  try {
    const prepared = await prepareBriefSend(target.id, input.native, { input: text }, query =>
      platformApi(app, input.userId, 'GET', `${path}/conversation?${new URLSearchParams(query)}`));
    // History projection strips the trusted header and reveals the brief card.
    if (text.startsWith('[Agent Manager handoff · ')) {
      const headerLength = text.indexOf('\n') + 1;
      text = text.slice(0, headerLength) + prepared.input.slice(0, -text.length) + text.slice(headerLength);
    } else text = prepared.input;
  } catch (error) {
    throw rejectHandoff(error instanceof Error ? error.message : '简要压缩失败，消息尚未发送');
  }

  const check = await inspectSendGuard(assertTarget(input.native), input.userId, { input: input.text, attachments: [], batch: null }, policy);
  if (!check.needs_confirmation || !check.can_new || check.switch_account || JSON.stringify(policy) !== JSON.stringify(sendGuardPolicy()))
    throw rejectHandoff('发送保护规则或会话状态已变化，消息尚未发送');
  assertTarget(input.native);
  assertNoOtherTasks();
  const fresh = await newSessionConversation(target.id, undefined, undefined, input.native, undefined, { preserveHistory: true });
  if (!fresh.ok) throw rejectHandoff(fresh.error || '无法完成简要压缩，消息尚未发送');
  const next = assertTarget();
  const native = nativeConversationId(next);
  if (!native || native === input.native || agentForSession(next) !== agent)
    throw rejectHandoff('新会话身份未确认，消息尚未发送');
  rebindActiveAgentDocsBatches(target.id, input.native, native, input.environment);
  broadcastEphemeral({ type: 'session.started', session_id: target.id, project_id: target.project_id! });
  return { text, native };
}

async function submitHandoff(app: Parameters<typeof platformApi>[0], input: HandoffSubmission, scope?: Scope) {
  const submit = (text: string, native: string) => withAgentDocsHandoff(input, () =>
    platformApi(app, input.userId, 'POST', `/api/sessions/${encodeURIComponent(input.targetId)}/input`, {
      input: text, source: 'conversation', client_id: input.clientId, expected_native_id: native,
      expected_environment_id: input.environment, ...(input.afterCurrentTurn && { after_current_turn: true }),
    }));
  try {
    let response, guardAction: 'brief' | undefined;
    try {
      response = await submit(input.text, input.native);
    } catch (error) {
      const guard = error instanceof PlatformApiError ? error.sendGuard : undefined;
      if (!(error instanceof PlatformApiError) || error.statusCode !== 409 || error.submission !== 'rejected'
        || guard?.native_id !== input.native || !guard.needs_confirmation) throw error;
      if (guard.switch_account) throw rejectHandoff('目标账号额度已用尽，消息尚未发送');
      if (!guard.can_new) throw rejectHandoff('目标会话当前无法简要压缩，请核对会话状态和权限，消息尚未发送');
      const prepared = await prepareGuardedHandoff(app, input, scope);
      guardAction = 'brief';
      response = await submit(prepared.text, prepared.native);
    }
    return { status: response.status === 'queued' ? 'queued' : 'submitted',
      ...((guardAction || response.guard_action==='brief') && {guard_action: 'brief' as const}) };
  } catch (error) {
    if (error instanceof PlatformApiError && error.statusCode < 500 && error.submission !== 'unknown')
      return { status: 'rejected', reason: error.message };
    return { status: 'unknown' };
  }
}

async function deliverOrdered(app: Parameters<typeof platformApi>[0], scope: Scope, id: string, text: string, requestId: string, replyTo?: string, intent?: string, batchId?: string, afterCurrentTurn?: boolean) {
  const rejected = (reason: string) => ({ tab_id: id, status: 'rejected', reason });
  const source = ownedTab(scope, scope.source.id);
  const target = ownedTab(scope, id);
  if (!source || !agentDocsAllowed(source, 'write')) return rejected('来源标签权限已变化');
  const blocked = id === source.id ? '目标标签不可投递' : deliveryBlocked(target, id);
  if (blocked || !target) return rejected(blocked || '目标标签不可投递');
  const messageId = randomUUID(), db = getDb();
  const label = sessionPresenter(scope.userId)(source).tab_name;
  db.prepare(`INSERT INTO agent_docs_handoffs(id,target_tab_id,source_tab_id,source_label,request_id,reply_to,status,content,intent,batch_id)
    VALUES(?,?,?,?,?,?, 'unknown', ?,?,?)`).run(messageId, id, source.id, label, requestId, replyTo || null, text, intent || 'note', batchId ?? null);
  const closesChildTask = intent === 'result' && !!replyTo && source.parent_session_id === id
    && !!db.prepare(`SELECT 1 FROM agent_docs_handoffs task WHERE ${trackedTask} AND task.id=? AND task.source_tab_id=?`)
      .get(source.id, replyTo, id);
  const receipt = await submitHandoff(app, { targetId: id, userId: scope.userId, clientId: messageId, label,
    text: handoffText(source.id, messageId, text, replyTo, !!target.parent_session_id, closesChildTask),
    native: nativeConversationId(target)!, afterCurrentTurn,
    environment: target.agent_environment_id || 'native' }, scope);
  db.prepare('UPDATE agent_docs_handoffs SET status=? WHERE id=?').run(receipt.status, messageId);
  return { tab_id: id, message_id: messageId, ...receipt };
}

/** Native issues are durable internal messages before any wake-up is attempted. */
export async function relayChildAgentAttention(app: Parameters<typeof platformApi>[0], observed: NotificationSession, notice: NotificationInput) {
  const child = getSession(observed.id);
  const native = child && nativeConversationId(child);
  if (!child?.parent_session_id || !native || native !== nativeConversationId(observed) || !child.created_by_user_id || !child.project_id
    || !agentDocsTabAccessible(child)) return;
  const scope = { source: child, userId: child.created_by_user_id, projectId: child.project_id };
  const parent = ownedTab(scope, child.parent_session_id, true);
  if (!parent || parent.id === child.id || !agentDocsTabAccessible(parent, 'write')) return;
  const label = sessionPresenter(scope.userId)(child).tab_name;
  const id = 'child-' + createHash('sha256').update(JSON.stringify([child.id, native, parent.id, notice.kind, notice.source_id])).digest('hex');
  const db = getDb();
  const tasks = db.prepare(`SELECT task.id,task.batch_id FROM agent_docs_handoffs task
    WHERE ${trackedTask} AND task.source_tab_id=? AND NOT EXISTS (${matchingTaskResult}) LIMIT 2`)
    .all(child.id, parent.id) as { id: string; batch_id: string | null }[];
  const task = tasks.length === 1 ? tasks[0] : undefined;
  const guidance = notice.kind === 'approval' ? '原生工具权限仍需遵守平台授权。请协调已授权的替代做法，必要时在你自己的会话向用户请示。'
    : '请先核查并协调。确需用户决定时，在你的会话集中提问，再通过 agent-docs 把结论回传给子 Agent。';
  const text = `${notice.title}\n\n${notice.body.slice(0, 10000)}\n\n来源子标签页 ID：${child.id}${notice.turn_id ? `\n原生会话 ID：${native}\n执行轮次 ID：${notice.turn_id}` : ''}\n${guidance}`;
  const stored = db.prepare(`INSERT OR IGNORE INTO agent_docs_handoffs(id,target_tab_id,source_tab_id,source_label,request_id,reply_to,status,content,intent,batch_id)
    VALUES(?,?,?,?,?,?,'stored',?,'blocker',?)`).run(id, parent.id, child.id, label, id, task?.id ?? null, text, task?.batch_id ?? null);
  if (!stored.changes) return;
  await withOrderedDelivery(parent.id, async () => {
    const target = ownedTab(scope, parent.id), targetNative = target && nativeConversationId(target);
    if (!target || !targetNative || !agentDocsAllowed(target, 'write') || deliveryBlocked(target, target.id)) return;
    const wake = `子 Agent 有待协调事项。用 agents 的 read_message 读取 message_id=${id}，按协作协议处理。MCP 未加载时用 agent-docs 的 read-message。`;
    const receipt = await submitHandoff(app, { targetId: target.id, userId: scope.userId, clientId: id, label, native: targetNative,
      text: handoffText(child.id, id, wake, task?.id, !!target.parent_session_id), environment: target.agent_environment_id || 'native' });
    if (receipt.status === 'submitted' || receipt.status === 'queued')
      db.prepare('UPDATE agent_docs_handoffs SET status=? WHERE id=?').run(receipt.status, id);
  });
}

async function deliverBatchReply(app: Parameters<typeof platformApi>[0], scope: Scope, batch: AgentDocsBatch,
  replyTo: string, input: z.infer<typeof send>) {
  const source = ownedTab(scope, scope.source.id);
  const target = ownedTab(scope, batch.tab_id, true);
  if (!source || !agentDocsAllowed(source, 'write') || !target)
    return { tab_id: batch.tab_id, status: 'rejected', reason: '来源或目标标签权限已变化' };
  const messageId = randomUUID(), label = sessionPresenter(scope.userId)(source).tab_name;
  getDb().prepare(`INSERT INTO agent_docs_handoffs(id,target_tab_id,source_tab_id,source_label,request_id,reply_to,status,content,intent,batch_id)
    VALUES(?,?,?,?,?,?,'stored',?,?,?)`).run(messageId, batch.tab_id, source.id, label, input.request_id,
    replyTo, input.text, input.intent || 'note', batch.id);
  const stored = { tab_id: batch.tab_id, message_id: messageId, status: 'stored', batch_id: batch.id };
  if (input.intent !== 'blocker') return stored;

  const receipt = await wakeBatchParent(app, batch, messageId, label, handoffText(source.id, messageId,
    `本批有需立即协调的阻塞。\n${input.text}`, replyTo, !!target.parent_session_id), scope);
  return { ...stored, wake_status: receipt.status, wake_error: receipt.reason };
}

function wakeBatchParent(app: Parameters<typeof platformApi>[0], batch: AgentDocsBatch, clientId: string, label: string, text: string, scope?: Scope) {
  return withOrderedDelivery(batch.tab_id, async () => {
    const current = getAgentDocsBatch(batch.id, batch.tab_id);
    const target = getSession(batch.tab_id);
    const source = scope && ownedTab(scope, scope.source.id);
    if (!current || !target?.created_by_user_id || !agentDocsAllowed(target, 'write')
      || (scope && (!source || !agentDocsAllowed(source, 'write') || target.created_by_user_id !== scope.userId || target.project_id !== scope.projectId)))
      return { status: 'rejected', reason: '来源或父标签权限已变化' };
    const blocked = deliveryBlocked(target, target.id);
    if (blocked) return { status: 'rejected', reason: blocked };
    return submitHandoff(app, { targetId: target.id, userId: target.created_by_user_id, clientId, label,
      text: !scope && target.parent_session_id ? `${childAgentInstructions()}\n\n${text}` : text,
      native: current.native_id, environment: current.environment_id }, scope);
  });
}

export const agentDocsRoutes: FastifyPluginAsync = async app => {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS agent_docs_operations (
      tab_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL,
      result TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY(tab_id,request_id)
    );
    CREATE INDEX IF NOT EXISTS agent_docs_operation_expiry ON agent_docs_operations(created_at);
    CREATE TABLE IF NOT EXISTS agent_docs_handoffs (
      id TEXT PRIMARY KEY, target_tab_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      source_tab_id TEXT NOT NULL, source_label TEXT NOT NULL, request_id TEXT NOT NULL,
      reply_to TEXT, status TEXT NOT NULL, content TEXT NOT NULL, intent TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS agent_docs_inbox_target ON agent_docs_handoffs(target_tab_id,created_at);
    CREATE INDEX IF NOT EXISTS agent_docs_inbox_expiry ON agent_docs_handoffs(created_at);
    CREATE INDEX IF NOT EXISTS agent_docs_inbox_reply ON agent_docs_handoffs(reply_to);
    CREATE INDEX IF NOT EXISTS agent_docs_child_tabs ON sessions(parent_session_id,created_by_user_id,project_id);
  `);
  initAgentDocsBatches();
  const batches = agentDocsBatchScheduler(
    (batch, text) => wakeBatchParent(app, batch, batch.id, '协作结果', text),
    error => app.log.warn({ err: error }, 'Agent Docs batch wake could not be confirmed'),
  );
  app.addHook('onReady', async () => batches.start());
  app.addHook('onClose', async () => batches.close());
  // Recover relationships for earlier creations whose receipts still identify both tabs.
  getDb().exec(`
    WITH creation AS MATERIALIZED (
      SELECT tab_id AS parent_id, json_extract(result, '$.tab_id') AS child_id
      FROM agent_docs_operations
      WHERE CASE WHEN json_valid(result) THEN json_type(result, '$.launch_status') = 'text' ELSE 0 END
        AND created_at >= datetime('now', '-7 days')
    )
    UPDATE sessions AS child SET parent_session_id = parent.id
    FROM creation JOIN sessions AS parent ON parent.id = creation.parent_id
    WHERE child.id = creation.child_id AND child.id <> parent.id AND child.parent_session_id IS NULL
      AND child.project_id = parent.project_id AND child.created_by_user_id = parent.created_by_user_id
      AND child.mode = 'session' AND parent.mode = 'session'
  `);
  app.register(async scoped => {
    scoped.addHook('onRequest', async (req, reply) => {
      const scope = scopeFor(req);
      if (!scope) return reply.code(401).send({ error: 'Agent 协作凭据无效' });
      if (req.method === 'POST' && req.routeOptions.url !== agentDocsMcpPath && !agentDocsAllowed(scope.source, 'write')) {
        return reply.code(403).send({ error: 'Agent 协作写权限不足' });
      }
      reply.header('Cache-Control', 'private, no-store');
      scopes.set(req, scope);
    });
    const scopes = new WeakMap<FastifyRequest, Scope>();
    const readScope = (req: FastifyRequest) => scopes.get(req)!;
    registerAgentKnowledgeRoutes(scoped, readScope);
    registerAgentDocsMcp(scoped);
    let apiSearch: ReturnType<typeof buildAgentDocsApiSearch>;
    scoped.addHook('onReady', async () => { apiSearch = buildAgentDocsApiSearch(scoped); });

    scoped.get('/apis', async (req, reply) => {
      const query = apiLookup.safeParse(req.query);
      if (!query.success) return reply.code(400).send({ error: '提供关键词或接口 ID，搜索最多返回 10 项' });
      const grants = effectivePermissions(readScope(req).userId);
      const catalog_version = apiSearch.version;
      if ('q' in query.data) {
        const { q, limit, method } = query.data;
        return { catalog_version, endpoints: apiSearch.search(q, grants, limit, method) };
      }
      const endpoint = apiSearch.describe(query.data.endpoint_id, grants);
      return endpoint ? { catalog_version, endpoint } : reply.code(404).send({ error: '当前身份下找不到该接口' });
    });

    scoped.get('/memory', async (req, reply) => {
      const query = memoryQuery.safeParse(req.query);
      if (!query.success) return reply.code(400).send({ error: '无效的标签页记忆筛选条件' });
      try {
        const result = await listTabConversationMemory(readScope(req).source.id, query.data);
        return result ?? reply.code(404).send({ error: '找不到归档分页位置' });
      } catch (error) {
        if (error instanceof TabMemoryRegexError) return reply.code(422).send({ error: error.message });
        throw error;
      }
    });

    scoped.get<{ Params: { id: string } }>('/memory/:id', async (req, reply) => {
      const id = memoryId.safeParse(req.params.id);
      const query = memoryOffset.safeParse(req.query);
      if (!id.success || !query.success) return reply.code(400).send({ error: '无效的归档消息参数' });
      const result = await readTabConversationMemory(readScope(req).source.id, id.data, query.data.offset);
      return result ?? reply.code(404).send({ error: '找不到归档消息' });
    });

    scoped.get('/capabilities', async req => {
      const scope = readScope(req);
      const user = findUserById(scope.userId);
      const operations = ['list-tabs', 'read-tab', 'tab-controls', 'inbox', 'read-message', 'execution-options', 'operation', 'read-batch', 'search-api', 'describe-api', 'read-tab-memory', 'find-knowledge', 'read-knowledge'];
      if (agentDocsAllowed(scope.source, 'write')) operations.push('create-tab', 'update-tab-controls', 'send-message', 'delete-tab', 'stop-child-turn', 'open-batch', 'seal-batch', 'write-knowledge');
      return { version: '1.13.0', source_tab_id: scope.source.id, parent_tab_id: scope.source.parent_session_id ?? null, project_id: scope.projectId,
        user: { id: user?.id, display_name: user?.display_name || user?.username }, operations, limits: { ...LIMITS, tab_memory: tabMemoryLimits } };
    });

    scoped.post('/batches', async (req, reply) => {
      const parsed = openBatch.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: '无效的协作批次请求' });
      const input = parsed.data, scope = readScope(req);
      const result = await mutate(scope, 'open-batch', input, async () => {
        const native = nativeConversationId(scope.source);
        if (!native || !agentForSession(scope.source).input.supportsImmediate)
          return { status: 'rejected', reason: '当前标签不支持协作唤醒' };
        return openAgentDocsBatch(scope.source.id, native, scope.source.agent_environment_id || 'native', input.timeout_seconds)
          ?? { status: 'rejected', reason: '当前标签的协作批次已达上限' };
      });
      batches.schedule();
      return result;
    });

    scoped.get<{ Params: { id: string } }>('/batches/:id', async (req, reply) => {
      const batch = getAgentDocsBatch(req.params.id, readScope(req).source.id);
      return batch ? agentDocsBatchSnapshot(batch) : reply.code(404).send({ error: '找不到协作批次' });
    });

    scoped.post<{ Params: { id: string } }>('/batches/:id/seal', async (req, reply) => {
      const parsed = sealBatch.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: '无效的封批请求' });
      const scope = readScope(req), id = req.params.id;
      if (!getAgentDocsBatch(id, scope.source.id)) return reply.code(404).send({ error: '找不到协作批次' });
      const input = { ...parsed.data, batch_id: id };
      const result = await mutate(scope, 'seal-batch', input, async () => {
        sealAgentDocsBatch(id, scope.source.id);
        return { batch_id: id, sealed: !!getAgentDocsBatch(id, scope.source.id)?.sealed };
      });
      await batches.check(id, scope.source.id);
      return result;
    });

    scoped.get<{ Querystring: { cursor?: string; include_ended?: string; children?: string } }>('/tabs', async (req, reply) => {
      const scope = readScope(req);
      const cursor = Number(req.query.cursor || 0);
      if (!Number.isSafeInteger(cursor) || cursor < 0) return reply.code(400).send({ error: '分页游标无效' });
      const parent = req.query.children === 'true' ? scope.source.id : null;
      const rows = getDb().prepare(`SELECT id,rowid AS cursor FROM sessions
        WHERE created_by_user_id=? AND project_id=? AND mode='session' AND rowid>?
        ${parent ? 'AND parent_session_id=?' : ''} ORDER BY rowid LIMIT ?`)
        .all(scope.userId, scope.projectId, cursor, ...(parent ? [parent] : []), LIMITS.page_size + 1) as Array<{ id: string; cursor: number }>;
      const present = sessionPresenter(scope.userId);
      const includeEnded = req.query.include_ended === 'true';
      const mayDelete = agentDocsAllowed(scope.source, 'write');
      const page = rows.slice(0, LIMITS.page_size);
      const reviews = new Map(parent ? childCleanupCandidates(scope, {onlyIds: page.map(row => row.id)})
        .map(child => [child.tab_id, child.cleanup_review]) : []);
      const tabs = page.flatMap(row => {
        const target = ownedTab(scope, row.id, includeEnded);
        if (!target) return [];
        return [{ tab_id: row.id, parent_tab_id: target.parent_session_id ?? null, name: present(target).tab_name, agent_id: agentForSession(target).descriptor.id,
          state: getTracker(row.id)?.state.processState || target.status,
          ...(reviews.has(row.id) ? {cleanup_review: reviews.get(row.id)} : {}),
          can_delete: mayDelete && target.id !== scope.source.id && agentDocsTabAccessible(target, 'write'),
          can_receive: !!nativeConversationId(target) && !!agentForSession(target).input.supportsImmediate && target.id !== scope.source.id && ['running','detached','released'].includes(target.status),
          can_queue_follow_up: !!nativeConversationId(target) && !!agentForSession(target).input.supportsFollowUp && target.id !== scope.source.id && ['running','detached','released'].includes(target.status) }];
      });
      return { tabs, next_cursor: rows.length > LIMITS.page_size ? String(rows[LIMITS.page_size - 1].cursor) : null };
    });

    scoped.get<{ Params: { id: string } }>('/tabs/:id', async (req, reply) => {
      const scope = readScope(req);
      const target = ownedTab(scope, req.params.id, true);
      if (!target) return reply.code(404).send({ error: '找不到标签页' });
      const page = await platformApi(app, scope.userId, 'GET', `/api/sessions/${encodeURIComponent(target.id)}/conversation?limit=4`);
      const messages = Array.isArray(page.messages) ? page.messages.filter((item: { role: unknown; text: string; presentation?: string }) =>
        (item.role === 'user' || item.role === 'assistant') && typeof item.text === 'string' && !item.presentation && !automaticConversationContext(item.text))
        .map((item: { role: string; text: string }) => ({ role: item.role, text: item.text.slice(0, 2400) })) : [];
      return { tab_id: target.id, parent_tab_id: target.parent_session_id ?? null, state: getTracker(target.id)?.state.processState || target.status, messages };
    });

    scoped.get<{ Params: { id: string } }>('/tabs/:id/controls', async (req, reply) => {
      const scope = readScope(req), target = ownedTab(scope, req.params.id, true);
      if (!target) return reply.code(404).send({ error: '找不到标签页' });
      const capabilities = agentForSession(target).descriptor.capabilities;
      const binding = { tab_id: target.id, parent_tab_id: target.parent_session_id ?? null, ...sourceExecution(target) };
      const supported = { model: !!capabilities.model, reasoning_effort: !!capabilities.effort, service_tier: !!capabilities.serviceTier };
      const native = nativeConversationId(target);
      if (!native || !supported.model) return { ...binding, supported, can_update: false, loaded: false,
        execution: null, pending_execution: null, pending_status: null, models: [] };
      const data: SessionControls = await platformApi(app, scope.userId, 'GET', `/api/sessions/${encodeURIComponent(target.id)}/controls`);
      const current = ownedTab(scope, target.id, true);
      if (!current || nativeConversationId(current) !== native || current.agent_environment_id !== target.agent_environment_id)
        return reply.code(409).send({ error: '标签页已切换对话或账号，请重新读取' });
      const models = inPlaceModelChoices(data);
      return { ...binding, supported, loaded: data.loaded, execution: executionSelection(data),
        can_update: canUpdateControls(scope, current) && data.can_edit && models.length > 0,
        pending_execution: data.pending ? executionSelection(data.pending) : null, pending_status: data.pending_status,
        models: models.map(model => ({
          model_id: model.model, reasoning_efforts: supported.reasoning_effort ? model.efforts.map(effort => effort.value) : [],
          default_reasoning_effort: supported.reasoning_effort ? model.defaultEffort : null,
          service_tiers: supported.service_tier ? [...new Set(['default', ...(model.service_tiers ?? []).map(tier => tier.id)])] : [],
        })),
      };
    });

    scoped.post<{ Params: { id: string } }>('/tabs/:id/controls', async (req, reply) => {
      const parsed = updateTabControls.safeParse(req.body);
      if (!parsed.success || !tabId.safeParse(req.params.id).success)
        return reply.code(400).send({ error: '无效的标签页设置请求' });
      const scope = readScope(req), id = req.params.id, input = { ...parsed.data, tab_id: id };
      return mutate(scope, 'update-tab-controls', input, async () => {
        const target = ownedTab(scope, id);
        const rejected = (reason: string) => ({ tab_id: id, status: 'rejected', reason });
        if (!target || !canUpdateControls(scope, target)) return rejected('仅可修改当前标签页创建且有权控制的活动子标签页');
        const native = nativeConversationId(target);
        if (!native) return rejected('子标签页尚未连接原生会话');
        recordResult(scope, input.request_id, { tab_id: id });
        try {
          const data: SessionControlUpdate = await platformApi(app, scope.userId, 'PUT', `/api/sessions/${encodeURIComponent(id)}/controls`, {
            execution: input.execution, expected_native_id: native, expected_environment_id: target.agent_environment_id || 'native',
          });
          return { tab_id: id, status: data.pending_status ?? 'applied',
            execution: executionSelection(data.pending ?? data) };
        } catch (error) {
          if (error instanceof PlatformApiError && error.statusCode === 422)
            return { tab_id: id, status: 'unsupported', reason: error.message };
          if (error instanceof PlatformApiError && error.statusCode < 500) return rejected(error.message);
          throw error;
        }
      });
    });

    scoped.get<{ Querystring: { cursor?: string } }>('/inbox', async (req, reply) => {
      const cursor = Number(req.query.cursor || 0);
      if (!Number.isSafeInteger(cursor) || cursor < 0) return reply.code(400).send({ error: '分页游标无效' });
      const scope = readScope(req);
      const rows = getDb().prepare(`SELECT h.id,h.target_tab_id,h.source_tab_id,h.source_label,h.request_id,h.reply_to,h.batch_id,h.status,
        substr(h.content,1,400) AS preview,h.intent,h.created_at,h.rowid AS cursor,
        EXISTS(SELECT 1 FROM agent_docs_handoffs r WHERE r.reply_to=h.id AND r.source_tab_id=h.target_tab_id
          AND r.intent='result' AND r.status IN ('queued','submitted','stored')) AS result_replied
        FROM agent_docs_handoffs h WHERE h.target_tab_id=? AND h.rowid>?
        AND h.status<>'rejected' AND h.created_at>=datetime('now','-7 days') ORDER BY h.rowid LIMIT ?`)
        .all(scope.source.id, cursor, LIMITS.page_size + 1) as Handoff[];
      return { messages: rows.slice(0, LIMITS.page_size).map(({ id, target_tab_id, cursor, result_replied, ...row }) => ({
        message_id: id, ...row, result_replied: !!result_replied,
      })), next_cursor: rows.length > LIMITS.page_size ? String(rows[LIMITS.page_size - 1].cursor) : null };
    });

    scoped.get<{ Params: { id: string } }>('/inbox/:id', async (req, reply) => {
      const scope = readScope(req);
      const row = getDb().prepare(`SELECT id AS message_id,source_tab_id,source_label,reply_to,batch_id,status,intent,content,created_at
        FROM agent_docs_handoffs WHERE id=? AND target_tab_id=? AND status IN ('queued','submitted','stored')
        AND created_at>=datetime('now','-7 days')`).get(req.params.id, scope.source.id);
      return row ? { message: row } : reply.code(404).send({ error: '找不到已接收的消息' });
    });

    scoped.get<{ Querystring: { agent_id?: string; include_quota?: string } }>('/execution-options', async req => {
      const scope = readScope(req);
      const source_execution = sourceExecution(scope.source);
      const { agent_id, environment_id } = source_execution;
      const agent = getAgent(agent_id);
      const allowed = environment_id && agent.descriptor.capabilities.launch &&
        (!req.query.agent_id || req.query.agent_id === agent_id) &&
        userCanUseToolForProject(scope.userId, scope.projectId, 'session', agent_id);
      const environments = allowed && environment_id ? await agent.launch.collaborationOptions?.(
        scope.userId, scope.projectId, req.query.include_quota === 'true', environment_id,
      ) ?? [] : [];
      return { source_execution, environments };
    });

    scoped.get<{ Params: { id: string } }>('/operations/:id', async (req, reply) => {
      const row = operation(readScope(req), req.params.id);
      return row ? operationView(req.params.id, row) : reply.code(404).send({ error: '找不到操作记录' });
    });

    scoped.post<{ Params: { id: string } }>('/tabs/:id/stop', async (req, reply) => {
      const parsed = stopChildTurn.safeParse(req.body);
      if (!parsed.success || !tabId.safeParse(req.params.id).success) return reply.code(400).send({ error: '无效的子 Agent 停止请求' });
      const scope = readScope(req), id = req.params.id, input = { ...parsed.data, tab_id: id };
      return mutate(scope, 'stop-child-turn', input, async () => {
        const target = ownedTab(scope, id);
        if (!target || target.parent_session_id !== scope.source.id || !agentDocsAllowed(target, 'write'))
          return { status: 'rejected', reason: '只能停止直属子 Agent 的对应轮次' };
        try {
          await platformApi(app, scope.userId, 'POST', `/api/sessions/${encodeURIComponent(id)}/conversation/stop`, {
            turn_id: input.turn_id, expected_native_id: input.native_id,
          });
          return { status: 'accepted', tab_id: id, turn_id: input.turn_id };
        } catch (error) {
          if (error instanceof PlatformApiError && error.statusCode < 500) return { status: 'rejected', reason: error.message };
          throw error;
        }
      });
    });

    scoped.post('/messages', async (req, reply) => {
      const parsed = send.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: '无效的消息请求' });
      const input = parsed.data, scope = readScope(req);
      let receivedBatch: AgentDocsBatch | undefined;
      const dispatch = input.batch_id && input.target_tab_ids ? { batchId: input.batch_id, size: input.target_tab_ids.length } : undefined;
      const action = await mutate(scope, 'send', input, async () => {
        // Persist per-target progress so a process restart never replays an uncertain delivery.
        let targets = input.target_tab_ids || [];
        if (input.reply_to) {
          const original = getDb().prepare(`SELECT source_tab_id, CASE WHEN intent='task' AND reply_to IS NULL THEN batch_id END AS batch_id
            FROM agent_docs_handoffs WHERE id=? AND target_tab_id=? AND status<>'rejected'
            AND created_at>=datetime('now','-7 days')`).get(input.reply_to, scope.source.id) as
            { source_tab_id: string; batch_id: string | null } | undefined;
          if (!original) return { results: [], status: 'rejected', reason: '找不到可回传的原消息' };
          if (original.batch_id) {
            receivedBatch = getAgentDocsBatch(original.batch_id, original.source_tab_id);
            if (!receivedBatch) return { results: [], status: 'rejected', reason: '找不到原任务的协作批次' };
            return { results: [await deliverBatchReply(app, scope, receivedBatch, input.reply_to, input)] };
          }
          targets = [original.source_tab_id];
        }
        const results: Array<{ tab_id: string; status: string; message_id?: string; reason?: string }> = targets.map(id => ({ tab_id: id, status: 'unknown' }));
        recordResult(scope, input.request_id, { results });
        await Promise.allSettled(targets.map(async (id, index) => {
          results[index] = await deliver(app, scope, id, input.text, input.request_id, input.reply_to, input.intent, input.batch_id, input.after_current_turn);
          recordResult(scope, input.request_id, { results });
        }));
        return { results };
      }, { dispatch, childReview: input.intent === 'task' && input.target_tab_ids
        ? { excludeIds: [...input.target_tab_ids, ...(input.retain_child_tab_ids ?? [])], batchId: input.batch_id } : undefined });
      if ('cleanup_candidates' in action) return reply.code(409).send(action);
      if (receivedBatch) await batches.check(receivedBatch.id, receivedBatch.tab_id);
      if (dispatch) await batches.check(dispatch.batchId, scope.source.id);
      return action;
    });

    scoped.post<{ Params: { id: string } }>('/tabs/:id/delete', async (req, reply) => {
      const parsed = deleteTab.safeParse(req.body);
      if (!parsed.success || !tabId.safeParse(req.params.id).success) {
        return reply.code(400).send({ error: '无效的标签页删除请求' });
      }
      const scope = readScope(req), id = req.params.id;
      const input = { ...parsed.data, tab_id: id };
      const close = async () => {
        const result = { tab_id: id, status: 'rejected' };
        const target = ownedTab(scope, id, true);
        if (!target || target.id === scope.source.id || !agentDocsTabAccessible(target, 'write')) {
          return { ...result, reason: '目标标签不可删除' };
        }
        if (input.reviewed_result_id) {
          const reviewed = () => {
            const current = ownedTab(scope, id, true);
            return current && current.status === target.status && nativeConversationId(current) === nativeConversationId(target)
              && current.agent_environment_id === target.agent_environment_id && agentDocsTabAccessible(current, 'write')
              && childCleanupCandidates(scope, { onlyIds: [id], lockedTabId: id })[0]?.cleanup_review.result_message_id === input.reviewed_result_id;
          };
          const deferred = { ...result, code: 'child_close_not_ready', reason: '子标签有后续工作、状态未确认或验收结果已变化，请核对后再关闭' };
          if (!reviewed()) return deferred;
          if (['running', 'detached'].includes(target.status)) {
            const idle = await readAgentRuntime(target).then(async runtime => runtime.state === 'idle'
              && !runtime.compaction && !runtime.pending_question_count && !runtime.pending_questions?.length && !runtime.queued_answer_count
              && !await agentForSession(target).input.hasQueuedFollowUp?.(sessionAgentContext(target))).catch(() => false);
            if (!idle || !reviewed()) return deferred;
          }
        }
        if (input.delete_history) {
          try {
            await platformApi(app, scope.userId, 'DELETE', `/api/sessions/${encodeURIComponent(id)}/record?stop=true&background=true`);
          } catch (error) {
            if (error instanceof PlatformApiError && error.statusCode < 500) return { ...result, reason: error.message };
            throw error;
          }
          return { tab_id: id, status: 'closed', history_status: 'pending' };
        }
        await killSession(id);
        await waitForStoppedSessionLifecycle(id);
        const historyState = sessionRecordDeletionState(id);
        if (!getSession(id)) return { tab_id: id, status: 'closed', history_status: 'deleted' };
        if (historyState === 'pending') return { tab_id: id, status: 'closed', history_status: historyState };
        if (!canQueueSessionRecordDeletion(id)) throw Error('标签页关闭状态待确认');
        removeSessionTabs(id, { userId: scope.userId, projectId: scope.projectId });
        return { tab_id: id, status: 'closed', history_status: 'retained' };
      };
      return mutate(scope, 'delete', input, () => input.reviewed_result_id ? withOrderedDelivery(id, close) : close());
    });

    scoped.post('/tabs', async (req, reply) => {
      const parsed = create.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: '无效的标签页创建请求' });
      const input = parsed.data, scope = readScope(req);
      const action = await mutate(scope, 'create', input, async () => {
        const rejected = (reason: string) => ({ launch_status: 'rejected', initial_message_status: input.initial_message ? 'rejected' : null, reason });
        const { agent_id, environment_id } = sourceExecution(scope.source);
        const agent = getAgent(agent_id);
        const { agent_id: requestedAgent, environment_id: requestedEnvironment, model_id, reasoning_effort, service_tier } = input.execution ?? {};
        if (requestedAgent && requestedAgent !== agent_id) return rejected('子标签页必须使用创建者的 Agent');
        if (requestedEnvironment && (agent.environment?.storageId?.(requestedEnvironment) ?? requestedEnvironment) !== environment_id)
          return rejected('子标签页必须使用创建者绑定的 Provider 或账号');
        if (!agent.descriptor.capabilities.launch || !userCanUseToolForProject(scope.userId, scope.projectId, 'session', agent_id))
          return rejected('项目未授权此 Agent');
        const launchPreference = model_id || reasoning_effort || service_tier ? { model_id, reasoning_effort, service_tier } : undefined;
        const project = getDb().prepare('SELECT path FROM projects WHERE id=?').get(scope.projectId) as { path: string } | undefined;
        if (!project) return rejected('项目不可用');
        let existing;
        try {
          const source = { id: scope.source.id, userId: scope.userId, projectId: scope.projectId };
          existing = await withAgentDocsCreation(source, () => platformApi(app, scope.userId, 'POST', '/api/sessions', {
            project_id: scope.projectId, project_path: project.path, mode: 'session', cli_type: agent_id,
            environment_id: scope.source.agent_environment_id || undefined,
            launch_preference: launchPreference, tab_name: input.name,
          }));
        } catch (error) {
          if (error instanceof PlatformApiError && error.statusCode < 500) return rejected(error.message);
          throw error;
        }
        const id = existing.session.id as string;
        const state = { tab_id: id, parent_tab_id: scope.source.id, launch_status: 'starting', applied_execution: null as Json | null,
          initial_message_status: input.initial_message ? 'unknown' : null };
        recordResult(scope, input.request_id, state);
        const pending = consumePendingSpawn(id);
        if (pending) await spawnSession(id, project.path, '', 120, 40, agent_id);
        else await waitForSessionLifecycle(id);
        const current = getSession(id);
        if (!current || current.status !== 'running') return state;
        state.launch_status = 'ready';
        broadcastEphemeral({ type: 'session.started', session_id: id, project_id: scope.projectId });
        const runtime = await platformApi(app, scope.userId, 'GET', `/api/sessions/${encodeURIComponent(id)}/controls`).catch(() => null);
        state.applied_execution = { ...sourceExecution(current), model_id: runtime?.model ?? null,
          reasoning_effort: runtime?.effort ?? null, service_tier: runtime?.service_tier ?? null };
        if (launchPreference && (!runtime || runtime.model !== model_id ||
            reasoning_effort && runtime.effort !== reasoning_effort ||
            service_tier && (runtime.service_tier || 'default') !== service_tier)) {
          return { ...state, initial_message_status: input.initial_message ? 'rejected' : null, reason: '启动配置尚未确认' };
        }
        if (input.initial_message) {
          const result = await deliver(app, scope, id, input.initial_message, input.request_id, undefined, 'task', input.batch_id);
          state.initial_message_status = result.status;
          return { ...state, initial_message_id: 'message_id' in result ? result.message_id : undefined, initial_message_reason: 'reason' in result ? result.reason : undefined };
        }
        return state;
      }, { dispatch: input.batch_id ? { batchId: input.batch_id, size: 1 } : undefined,
        childReview: { excludeIds: input.retain_child_tab_ids, batchId: input.batch_id } });
      if ('cleanup_candidates' in action) return reply.code(409).send(action);
      if (input.batch_id) await batches.check(input.batch_id, scope.source.id);
      return action;
    });
  }, { prefix: '/agent-docs' });
};

import {remoteLinks} from './remote-instances.js';
import {remoteSend} from '../services/remote-links.js';
import {resourceMeter,batchMeter,captureBatchMeter,canMeasure,recentReviews} from '../services/agent-resource-meter.js';
import {registerAgentRetrieval,retrievalTarget,stillReadable} from './agent-retrieval.js';
import {initWorkingMemory,workingMemory,replaceWorkingMemory,taskKey} from '../services/agent-working-memory.js';
import {workingNotes,knowledgeChangeFields} from './agent-docs-inputs.js';
import {claimPrivateKnowledgeTab} from '../services/shared-knowledge.js';
import {hasPendingConversationInput} from '../services/conversation-input-queue.js';
import {observedSessionRuntime} from '../services/session-runtime-watch.js';
import { privateKnowledgeAllowedForTab } from '../services/platform-ai/channel-tabs.js';
import { chatTargets, requireChat } from '../services/platform-ai/agent-chats.js';
import { enqueueChannelUpdate, channelNoticesForInput, continueChannelNotice } from '../services/platform-ai/channel-session.js';
import { readConversation, type ConversationMessage } from '../services/conversation-reader.js';
import { searchInput } from '../shared/history-search.js';
import { progressExcerpt } from '../services/platform-ai/tab-progress.js';
import { canReadChannelConversation, channelConversationForSession } from '../services/platform-ai/channel-tabs.js';
import { enqueueNotice, formatTaskNotification} from '../services/platform-ai/store.js';
import { getChannel } from '../services/platform-ai/channels.js';
import { refreshConversation } from '../services/platform-ai/live.js';
import { sessionRecordArchiveState } from '../services/session-record-deletion.js';
import { createHash, randomUUID } from 'node:crypto';
import type { FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { findUserById, sessionToolAccessLookup, userCanUseSessionTool, userCanUseToolForProject, userProjectIds, type SessionAccessLevel } from '../auth.js';
import { getDb } from '../db/index.js';
import { agentHistoryAllowed, agentDocsAllowed, agentDocsLiveStates, channelCleanupGrants, channelReportPending, channelRequestId, agentDocsTabAccessible, preparingProjectTab, standbyHandshakeOwner, childAgentInstructions, authenticatedPlatformTab, withAgentDocsCreation, withAgentDocsHandoff } from '../services/agent-docs.js';
import { agentDocsApiPath, agentDocsMcpPath, agentDocsInvokePath, agentDocsDispatcherPaths } from '../services/agent-docs-mcp.js';
import type { NotificationInput, NotificationSession } from '../services/notifications.js';
import { agentDocsBatchScheduler, agentDocsBatchSnapshot, getAgentDocsBatch,
  initAgentDocsBatches, openAgentDocsBatch, rebindActiveAgentDocsBatches, reserveAgentDocsBatch, sealAgentDocsBatch, type AgentDocsBatch } from '../services/agent-docs-batches.js';
import { canScheduleChannelSession, scheduleForSender } from '../services/agents/scheduling.js';
import { agentForSession, getAgent } from '../services/agents/index.js';
import { canReplaceAgentConversation, readAgentRuntime, sessionAgentContext, sessionWorkspacePath, presentAgentSession } from '../services/agents/session.js';
import { canUseSessionEnvironment } from '../services/agents/environment-access.js';
import { inPlaceModelChoices } from '../services/agents/model-preferences.js';
import type { AgentControls, ModelPreference } from '../services/agents/types.js';
import { nativeConversationId } from '../services/session-identity.js';
import { sessionPresenter } from '../services/session-labels.js';
import { inspectSendGuard, sendGuardPolicy } from '../services/conversation-send-guard.js';
import { prepareBriefSend } from '../shared/conversation-brief.js';
import { automaticConversationContext } from '../shared/conversation-context.js';
import { broadcastEphemeral } from '../services/event-store.js';
import { liveSessionExecution, indexedSessionExecution, probeSessionExecution, readSessionExecutionState, sessionExecutionState, unknownSessionExecutionState } from '../services/session-execution-state.js';
import { canQueueSessionRecordDeletion, getSession, killSession, newSessionConversation, waitForSessionLifecycle, waitForStoppedSessionLifecycle, type Session } from '../services/session-manager.js';
import { scheduledProgramActor } from '../services/program-execution.js';
import { selectResult } from '../services/agent-docs-selection.js';
import { platformApi, PlatformApiError } from '../services/platform-ai/tools.js';
import { hasEnabledScheduledTasks, removeSessionTabs, scheduledTabCloseConflict } from '../services/session-tabs.js';
import { sessionRecordDeletionState } from '../services/session-record-deletion.js';
import { apiPathParameters, buildAgentDocsApiSearch } from '../services/agent-docs-api-search.js';
import { effectivePermissions, userHasPermission } from '../services/rbac.js';
import { featureLimits, routeDenial } from '../services/feature-permissions.js';
import { listTabConversationMemory, readTabConversationMemory, tabMemoryLimits, TabMemoryRegexError } from '../services/tab-conversation-memory.js';
import { registerAgentKnowledgeRoutes } from './shared-knowledge.js';
import { readingTabIdentities, registerAgentDocsMcp } from './agent-docs-mcp.js';
import { registerAgentFeedbackRoutes } from './agent-feedback.js';
import { scheduleDirectoryScope, visibleScheduleProject, scheduledDirectoryOrder, scheduledPageDetails, scheduledSummaryPage, scheduledSummary, taskForUser, taskResponse } from './scheduled-tasks.js';
import type { Project } from './projects.js';
import { apiMethod, apiLimit, apiOffset, apiName, discoverySelector, archiveEntryNumber, archiveOffset, archivePageSize, archiveSearchConflict, archiveSearchFields, collaborationInputs, environmentId, inputErrorFields, LIMITS, memoryId, platformInvocation, positiveDecimal,
  scheduledRunsQuery, runDetailConflict, scheduledWrite, searchText, tabId, workspacePageFields } from './agent-docs-inputs.js';

const { create, updateTabControls, switchTabEnvironment, deleteTab, stopChildTurn, send, openBatch, sealBatch } = collaborationInputs;

const lookupPage = {
  method: apiMethod.optional(),
  limit: z.string().regex(positiveDecimal).transform(Number).pipe(apiLimit).default(5),
};
const keywordLookup = z.strictObject({ q: searchText, ...lookupPage });
const endpointLookup = z.strictObject({ endpoint_id: searchText });
const operationLookup = z.strictObject({
  resource: apiName.optional(), operation: apiName.optional(), ...lookupPage,
  offset: z.string().regex(/^\d{1,9}$/).transform(Number).pipe(apiOffset).default(0),
}).refine(input => discoverySelector.safeParse(input).success, {path:['resource']});
const memoryQuery = z.strictObject({
  tab_id:tabId.optional(),
  ...archiveSearchFields,
  from_entry: z.string().regex(positiveDecimal).transform(Number).pipe(archiveEntryNumber).optional(),
  to_entry: z.string().regex(positiveDecimal).transform(Number).pipe(archiveEntryNumber).optional(),
  limit: z.string().regex(positiveDecimal).transform(Number).pipe(archivePageSize).default(12),
});
const memoryOffset = z.strictObject({ tab_id:tabId.optional(),offset: z.string().regex(/^\d{1,9}$/).transform(Number).pipe(archiveOffset).default(0) });
const projectDirectoryQuery = z.strictObject(workspacePageFields);
const scheduledDirectoryQuery = projectDirectoryQuery.extend({ project_id: tabId.optional() });

interface Scope { rootTask?:Promise<string|undefined>; delivery?:z.infer<typeof send>['delivery']; cleanupCompleted?:boolean; backgroundClose?:boolean; channelRequestId?:string; programReadOnly?:boolean; source: Session; userId: string; projectId: string | null; privateKnowledgeAllowed?: boolean }
interface Handoff { id: string; target_tab_id: string; source_tab_id: string; source_label: string; request_id: string; reply_to: string | null; batch_id: string | null; status: string; preview: string; intent: string; result_replied: number; created_at: string; cursor: number }
interface Operation { fingerprint: string; state: 'pending' | 'settled'; result: string | null }
type Json = Record<string, unknown>;

// Keep Unicode search identical to the browser-facing directory. Stop after
// one extra match so filtered pages don't materialize every matching object.
function directoryPage<T extends { name: string }>(items: Iterable<T>, { q, limit, offset }: z.output<typeof projectDirectoryQuery>) {
  const key = q?.normalize('NFKC').toLowerCase();
  const page: T[] = [];
  let skipped = 0;
  for (const item of items) {
    if (key && !item.name.normalize('NFKC').toLowerCase().includes(key)) continue;
    if (skipped < offset) { skipped++; continue; }
    if (page.length === limit) return { page, next_offset: offset + limit };
    page.push(item);
  }
  return { page, next_offset: null };
}

function projectSummary({ id, name, description }: Project) {
  return { id, name, description };
}

function accessibleTask(scope: Pick<Scope, 'userId'>, id: string) {
  const task = taskForUser(id, scope.userId);
  return task && (task.project_id === null || userProjectIds(scope.userId).has(task.project_id)) ? task : undefined;
}

function canScheduleInTab(userId: string, projectId: string | null, target: Session | null | undefined) {
  if (!target || target.project_id !== projectId || target.created_by_user_id !== userId) return false;
  if (projectId === null) return canScheduleChannelSession(target.id, userId);
  return userCanUseSessionTool(userId, target.id, agentForSession(target).descriptor.id, target.mode === 'terminal' ? 'terminal' : 'session', 'write');
}

// Explicitly opt in side-effect-free JSON reads. Some GET routes can restart services or refresh external state.
const programReports = new Set([
  'GET /api/codex/environments/:id/insights', 'GET /api/codex/balance-groups/:group/insights',
  'GET /api/claude/environments/:id/insights',
  'GET /api/projects', 'GET /api/projects/:id', 'GET /api/tasks',
  'GET /api/sessions/:id/tab-usage', 'GET /api/sessions/:id/conversation/usage-report',
  'GET /api/scheduled-tasks', 'GET /api/scheduled-tasks/:id/runs',
]);

function scopeFor(req: FastifyRequest): Scope | undefined {
  if (req.headers.authorization?.startsWith('Bearer sp1.')) {
    const route = req.routeOptions.url;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') ||
        !['127.0.0.1', 'localhost', '::1', '[::1]'].includes(req.hostname) || req.headers.origin ||
        !(route === agentDocsApiPath + '/apis' || route === agentDocsInvokePath)) return;
    const actor = scheduledProgramActor(req.headers.authorization);
    if (!actor) return;
    const source = getSession(actor.sessionId);
    if (!source || source.created_by_user_id !== actor.userId) return;
    return {source, programReadOnly:actor.readOnly, userId: actor.userId, projectId: source.project_id, privateKnowledgeAllowed: false};
  }
  const source = authenticatedPlatformTab(req.headers.authorization, getSession);
  if (source) return { source, userId: source.created_by_user_id!, projectId: source.project_id, privateKnowledgeAllowed: privateKnowledgeAllowedForTab(source) };
}

function collaborationStillAllowed(scope: Scope, source: Session) {
  return agentDocsAllowed(source,'collaborate') &&
    (!!source.project_id || !!scope.channelRequestId && scope.channelRequestId === channelRequestId(source));
}

function sourceExecution(session: Session) {
  const adapter = agentForSession(session);
  return {
    agent_id: adapter.descriptor.id,
    environment_id: adapter.launch.collaborationEnvironmentId?.(session) ?? session.agent_environment_id ?? null,
  };
}

function ownedTab(scope: Scope, id: string, includeEnded = false) {
  const target = accessibleOwnedTab(scope.userId, id, includeEnded);
  return target?.created_by_user_id === scope.userId && target.project_id === scope.projectId ? target : undefined;
}

function accessibleOwnedTab(userId: string, id: string, includeEnded = false, level: SessionAccessLevel = 'read', canUse: typeof userCanUseSessionTool & {session?:(id:string)=>Session|undefined}=userCanUseSessionTool) {
  const row = canUse.session?.(id);
  const target = canUse.session ? row && {...row,...presentAgentSession(row)} : getSession(id);
  if (!target) return;
  const owner = target.created_by_user_id === userId;
  if (!owner && !getDb().prepare('SELECT 1 FROM session_user_access WHERE session_id=? AND user_id=?').get(id,userId)) return;
  const accessible = includeEnded ? agentDocsTabAccessible : agentDocsAllowed;
  if (!accessible(target,'read',canUse)) return;
  // The owner read was checked by accessible(). Shared callers still need
  // their own grant, and write/delete always require the requested level.
  if (owner && level === 'read') return target;
  return canUse(userId,id,agentForSession(target).descriptor.id,'session',level) ? target : undefined;
}

function sameTabBinding(a: Session, b: Session): boolean {
  return a.project_id === b.project_id && a.created_by_user_id === b.created_by_user_id &&
    a.agent_environment_id === b.agent_environment_id && nativeConversationId(a) === nativeConversationId(b) &&
    agentForSession(a).descriptor.id === agentForSession(b).descriptor.id;
}

function collaborationExcerpt(item: ConversationMessage) {
  const text = item.role === 'user' ? searchInput(item.text) : item.text;
  const limit = item.role === 'user' ? 240 : 360;
  return { text: progressExcerpt(text, limit), text_truncated: text.length > limit };
}

async function tabProgress(target: Session) {
  const unavailable = {agent_messages_available:false,latest_user_message:null,latest_agent_message:null,latest_final_message:null};
  const nativeId = nativeConversationId(target);
  if (!nativeId) return unavailable;
  const page = await readConversation({...target,cli_type:target.cli_type || 'claude',project_path:sessionWorkspacePath(target)},
    {limit:6,plainText:true}).catch(() => null);
  if (!page?.available) return unavailable;
  const recent = page.messages.filter(item => !item.presentation && item.text.trim() &&
    (item.role === 'user' && !automaticConversationContext(item.text) || item.role === 'assistant')).reverse();
  const userIndex = recent.findIndex(item => item.role === 'user');
  const latestUser = recent[userIndex];
  const latestAgent = (userIndex < 0 ? recent : recent.slice(0,userIndex)).find(item => item.role === 'assistant');
  const latestFinal = recent.find(item => item.role === 'assistant' && item.phase === 'final' && !item.streaming);
  const excerpt = (item: ConversationMessage | undefined) => item ? {
    ...collaborationExcerpt(item),phase:item.phase,timestamp:item.timestamp,
  } : null;
  return {agent_messages_available:true,latest_user_message:excerpt(latestUser),
    latest_agent_message:excerpt(latestAgent),latest_final_message:latestFinal === latestAgent ? null : excerpt(latestFinal)};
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
    AND (result.status IN ('stored','submitted','queued') OR result.reviewed_at IS NOT NULL)
    AND result.created_at>=datetime('now','-90 days')
  ORDER BY result.rowid DESC LIMIT 1
`;
const trackedTask = `task.target_tab_id=? AND task.intent='task' AND task.reply_to IS NULL
  AND task.status<>'rejected' AND task.created_at>=datetime('now','-90 days')`;

function hasUnreturnedTask(tabId: string, exceptMessageId: string | null = null): boolean {
  return !!getDb().prepare(`
    SELECT 1 FROM agent_docs_handoffs task
    WHERE ${trackedTask} AND task.id IS NOT ? AND NOT EXISTS (${matchingTaskResult}) LIMIT 1
  `).get(tabId, exceptMessageId);
}

// A reply to a progress check can be a separate note thread. Only carry a
// unique, accepted assignment from the same sender across a guarded brief.
function continuationTask(targetId:string, senderId:string, messageId:string) {
  const db = getDb();
  const tasks = db.prepare(`SELECT task.id,task.rowid AS position,task.source_tab_id,task.status
    FROM agent_docs_handoffs task WHERE ${trackedTask} AND NOT EXISTS (${matchingTaskResult}) LIMIT 2`)
    .all(targetId) as {id:string;position:number;source_tab_id:string;status:string}[];
  const [task] = tasks;
  if (tasks.length !== 1 || task.source_tab_id !== senderId || !['submitted','queued'].includes(task.status)) return;
  const reply = db.prepare(`SELECT 1 FROM agent_docs_handoffs outgoing
    JOIN agent_docs_handoffs incoming ON incoming.id=outgoing.reply_to
    WHERE outgoing.id=? AND outgoing.intent='note' AND outgoing.source_tab_id=? AND outgoing.target_tab_id=?
      AND incoming.source_tab_id=outgoing.target_tab_id AND incoming.target_tab_id=outgoing.source_tab_id
      AND incoming.intent IN ('note','progress','blocker') AND incoming.status IN ('submitted','queued','stored')
      AND incoming.rowid>? AND NOT EXISTS (
        SELECT 1 FROM agent_docs_handoffs WHERE reply_to=? AND intent='result' AND status='unknown'
      )`).get(messageId,senderId,targetId,task.position,task.id);
  return reply ? task.id : undefined;
}

function channelCleanupReview(scope: Scope, tab: Session, locked = false) {
  const db = getDb();
  if (tab.created_by_user_id !== scope.userId || !tab.project_id ||
      !['running','detached','completed','failed','cancelled'].includes(tab.status) ||
      (deliveryTails.get(tab.id)?.depth ?? 0) > Number(locked) ||
      db.prepare(`SELECT 1 FROM sessions WHERE parent_session_id=? AND status IN ('running','detached','released','pending','launching')`).get(tab.id))
    return;
  // Only tabs created from this channel may be reclaimed. Reused project tabs
  // and unrelated conversations can both have completed handoffs.
  if (!db.prepare(`SELECT 1 FROM agent_docs_operations WHERE tab_id=? AND state='settled'
    AND CASE WHEN json_valid(result) THEN json_extract(result,'$.tab_id')=? AND json_extract(result,'$.launch_status')='ready' END`)
    .get(scope.source.id,tab.id)) return;
  return db.prepare(`WITH tasks AS MATERIALIZED (
    SELECT task.id AS task_message_id, task.source_tab_id, task.rowid AS task_order, (${matchingTaskResult}) AS result_message_id
    FROM agent_docs_handoffs task WHERE ${trackedTask}
  )
  SELECT task_message_id,result_message_id FROM tasks
  WHERE source_tab_id=? AND NOT EXISTS (SELECT 1 FROM tasks WHERE result_message_id IS NULL)
  ORDER BY task_order DESC LIMIT 1`).get(tab.id,scope.source.id) as {task_message_id:string;result_message_id:string}|undefined;
}

async function idleForClose(target:Session, verifyIdentity=false) {
  try {
    const input=agentForSession(target).input;
    if (verifyIdentity && input.supportsFollowUp && !input.hasQueuedFollowUp) return false;
    const runtime=await readAgentRuntime(target,true);
    return runtime.state==='idle' && (!verifyIdentity || !!runtime.session_id && runtime.session_id===nativeConversationId(target))
      && !runtime.compaction && !runtime.pending_question_count && !runtime.pending_questions?.length && !runtime.queued_answer_count
      && !await input.hasQueuedFollowUp?.(sessionAgentContext(target));
  } catch { return false; }
}

function backgroundCloseAllowed(scope:Scope, target:Session, resultId:string, locked=false,
  grants?:ReturnType<typeof channelCleanupGrants>) {
  const source=getSession(scope.source.id);
  if (!source || !sameTabBinding(source,scope.source) || source.created_by_user_id!==scope.userId ||
      !['running','detached'].includes(target.status) || target.parent_session_id || target.created_by_user_id!==scope.userId ||
      !userHasPermission(scope.userId,'agent_api','write') || findUserById(scope.userId)?.disabled ||
      routeDenial('POST',agentDocsApiPath+'/tabs/:id/delete',scope.userId,true) ||
      !agentDocsAllowed(target,'write') || !accessibleOwnedTab(scope.userId,target.id,false,'delete') ||
      sessionRecordDeletionState(target.id)==='pending' || hasPendingConversationInput(target.id) || hasEnabledScheduledTasks(target.id)) return false;
  const grant=(grants ?? channelCleanupGrants(source)).find(g=>g.result===resultId && g.target===target.id && g.project===target.project_id);
  if (!grant || !grant.native || grant.native!==nativeConversationId(target)) return false;
  const execution=sourceExecution(target);
  if (execution.agent_id!==grant.agent || execution.environment_id!==grant.environment) return false;
  const review=channelCleanupReview(scope,target,locked);
  if (review?.task_message_id!==grant.task || review.result_message_id!==grant.result) return false;
  // A completed assignment is not reusable after the tab starts other work.
  return !getDb().prepare(`
    WITH RECURSIVE descendants(id) AS (
      SELECT id FROM sessions WHERE parent_session_id=@id
      UNION SELECT s.id FROM sessions s JOIN descendants d ON s.parent_session_id=d.id
    )
    SELECT 1 FROM sessions WHERE id IN descendants AND status IN ('running','detached','released','pending','launching')
    UNION ALL SELECT 1 FROM agent_docs_handoffs task WHERE task.intent='task' AND task.reply_to IS NULL
      AND task.status<>'rejected' AND ((task.target_tab_id=@id AND task.rowid>(SELECT rowid FROM agent_docs_handoffs WHERE id=@task))
        OR (task.source_tab_id=@id AND NOT EXISTS (${matchingTaskResult})))
    UNION ALL SELECT 1 FROM agent_docs_handoffs h WHERE h.rowid>(SELECT rowid FROM agent_docs_handoffs WHERE id=@result)
      AND h.status<>'rejected' AND (h.target_tab_id=@id OR (h.reply_to=@task AND h.intent='blocker'))
    UNION ALL SELECT 1 FROM conversation_retries WHERE session_id=@id AND json_extract(data,'$.status') IN ('waiting','submitting','running')
    UNION ALL SELECT 1 FROM scheduled_task_runs WHERE session_id=@id AND status='running'
    LIMIT 1`).get({id:target.id,task:grant.task,result:grant.result});
}

async function availableBackgroundCloses(scope:Scope, ids?:Set<string>) {
  const ready=new Map<string,string>();
  const grants=channelCleanupGrants(scope.source);
  for (const grant of grants) {
    if (ids && !ids.has(grant.target)) continue;
    const target=getSession(grant.target);
    if (!target || !backgroundCloseAllowed(scope,target,grant.result,false,grants) || !await idleForClose(target,true)) continue;
    const current=getSession(target.id);
    if (!current || !sameTabBinding(current,target)) continue;
    // The list checks all grants again in a single synchronous pass after the probes.
    if (ids) ready.set(current.id,grant.result);
    else if (backgroundCloseAllowed(scope,current,grant.result)) {
      ready.set(current.id,grant.result);
      break;
    }
  }
  return ready;
}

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
  const candidates: Array<{tab_id: string; name: string; can_delete: boolean;
    cleanup_review: {task_message_id: string; result_message_id: string}}> = [];
  for (const child of children) {
    const deliveryDepth = deliveryTails.get(child.id)?.depth ?? 0;
    const ownClose = options.lockedTabId === child.id ? 1 : 0;
    if (excluded.has(child.id) || only && !only.has(child.id) || !agentDocsTabAccessible(child)
      || sessionRecordDeletionState(child.id) === 'pending' || deliveryDepth > ownClose) continue;
    const completed = completedTask.get(child.id, scope.source.id) as
      { task_message_id: string; result_message_id: string; batch_id: string | null } | undefined;
    if (!completed || options.batchId && completed.batch_id === options.batchId) continue;
    candidates.push({
      tab_id: child.id, name: present(child).tab_name,
      can_delete: agentDocsAllowed(scope.source, 'write') && agentDocsTabAccessible(child, 'write'),
      cleanup_review: { task_message_id: completed.task_message_id, result_message_id: completed.result_message_id },
    });
    if (candidates.length > LIMITS.page_size) break;
  }
  return candidates;
}

function canControlTab(scope: Scope, target: Session) {
  const canWrite = agentDocsAllowed(scope.source,'write');
  return canWrite && agentDocsAllowed(target, 'write') && !!accessibleOwnedTab(scope.userId,target.id,false,'write') &&
    ['running', 'detached', 'released'].includes(target.status);
}

function executionSelection(value: {model?: string | null; effort?: string | null; service_tier?: string | null}) {
  return { model_id: value.model ?? null, reasoning_effort: value.effort || null, service_tier: value.service_tier ?? null };
}

type SessionControls = AgentControls & {can_edit: boolean; pending: ModelPreference | null; pending_status: string | null};
type SessionControlUpdate = Partial<ModelPreference> & {pending: ModelPreference | null; pending_status: 'saved' | 'submitted' | null};

function operation(scope: Scope, requestId: string): Operation | undefined {
  return getDb().prepare(`SELECT fingerprint,state,result FROM agent_docs_operations AS o WHERE tab_id=? AND request_id=? AND
    (created_at>=datetime('now','-7 days') OR (created_at>=datetime('now','-90 days') AND (batch_id IS NOT NULL OR EXISTS
    (SELECT 1 FROM agent_docs_handoffs h WHERE h.source_tab_id=o.tab_id AND h.request_id=o.request_id AND h.intent IN ('task','result')))))`)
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
  // Expire text separately. Retain only correlation data for long-running work.
  db.transaction(()=>{
    db.prepare(`DELETE FROM agent_docs_handoffs WHERE created_at<datetime('now','-7 days')
      AND (intent NOT IN ('task','result') OR created_at<datetime('now','-90 days'))`).run();
    db.prepare("UPDATE agent_docs_handoffs SET content='',source_label='',delivery=NULL,review_evidence=NULL WHERE created_at<datetime('now','-7 days') AND (content<>'' OR source_label<>'')").run();
    db.prepare(`DELETE FROM agent_docs_operations AS o WHERE created_at<datetime('now','-7 days')
      AND (created_at<datetime('now','-90 days') OR (batch_id IS NULL AND NOT EXISTS
        (SELECT 1 FROM agent_docs_handoffs h WHERE h.source_tab_id=o.tab_id AND h.request_id=o.request_id AND h.intent IN ('task','result'))))`).run();
    db.prepare("DELETE FROM agent_docs_batches WHERE wake_status<>'waiting' AND deadline < ?").run(Date.now()-90*86400000);
  })();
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
        error: '派工前请复核已有子 agent，优先沿用匹配的 agent，关闭已验收的 agent 或明确保留待命',
        cleanup_candidates: candidates.slice(0, LIMITS.page_size),
        more_cleanup_candidates: candidates.length > LIMITS.page_size,
      };
    }
    if (dispatch && !reserveAgentDocsBatch(dispatch.batchId, scope.source.id, dispatch.size))
      throw Object.assign(Error('批次不可登记任务：不存在、已封批、已到期或任务数已达上限'), { statusCode: 409 });
    db.prepare("INSERT INTO agent_docs_operations(tab_id,request_id,fingerprint,state,batch_id,batch_size) VALUES(?,?,?,'pending',?,?)")
      .run(scope.source.id, requestId, fingerprint, dispatch?.batchId ?? null, dispatch?.size ?? null);
  })();
  if (blocked) {
    // Resolve runtime after the write transaction. This is advisory evidence for review.
    const cleanupCandidates = [];
    for (let offset = 0; offset < blocked.cleanup_candidates.length; offset += 6) {
      const batch = await Promise.all(blocked.cleanup_candidates.slice(offset, offset + 6).map(async candidate => {
        const target = accessibleOwnedTab(scope.userId, candidate.tab_id, true);
        if (!target) return null;
        const execution = await readSessionExecutionState(target);
        const current = accessibleOwnedTab(scope.userId, candidate.tab_id, true);
        if (!current || !sameTabBinding(current, target)) return null;
        return {...candidate, session_status:current.status,
          ...(current.status === target.status ? execution : unknownSessionExecutionState)};
      }));
      cleanupCandidates.push(...batch.filter(candidate => candidate !== null));
    }
    return {...blocked, cleanup_candidates:cleanupCandidates};
  }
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
const maxActiveDeliveries = 4;
const maxPendingDeliveries = 32;
const waitingDeliveries: Array<() => void> = [];
let activeDeliveries = 0;
let pendingDeliveries = 0;

async function withOrderedDelivery<T>(id: string, deliver: () => Promise<T>, throttle = false) {
  const queue = deliveryTails.get(id) || { tail: Promise.resolve(), depth: 0 };
  if (queue.depth >= LIMITS.pending_submissions) return { tab_id: id, status: 'rejected', reason: '目标会话当前有太多待投递消息' };
  if (throttle && pendingDeliveries >= maxPendingDeliveries)
    return { tab_id: id, status: 'rejected', reason: '平台投递队列已满，本条消息尚未发送' };
  queue.depth++;
  if (throttle) pendingDeliveries++;
  const next = queue.tail.catch(() => {}).then(throttle ? async () => {
    // Wait for the previous send to this tab before taking a global slot.
    if (activeDeliveries >= maxActiveDeliveries) await new Promise<void>(resolve => waitingDeliveries.push(resolve));
    else activeDeliveries++;
    try { return await deliver(); }
    finally {
      const waiting = waitingDeliveries.shift();
      if (waiting) waiting();
      else activeDeliveries--;
    }
  } : deliver);
  queue.tail = next;
  deliveryTails.set(id, queue);
  try { return await next; }
  finally {
    if (throttle) pendingDeliveries--;
    queue.depth--;
    if (queue.depth === 0) deliveryTails.delete(id);
  }
}

function deliver(app: Parameters<typeof platformApi>[0], scope: Scope, id: string, text: string, requestId: string, replyTo?: string, intent?: string, batchId?: string, directReply = false) {
  return withOrderedDelivery(id, () => deliverOrdered(app, scope, id, text, requestId, replyTo, intent, batchId, directReply), true);
}

function deliveryBlocked(target: Session | undefined, id: string) {
  if (!target || !nativeConversationId(target) || !['running', 'detached', 'released'].includes(target.status)) return '目标 agent 不可投递';
  if (observedSessionRuntime(target)?.state==='waiting_for_input') return '目标正在等待用户交互';
}

function handoffText(sourceId: string, messageId: string, text: string, replyTo?: string, child = false, closeout = false) {
  const fields = [`source_tab_id=${sourceId}`, `message_id=${messageId}`];
  if (replyTo) fields.push(`reply_to=${replyTo}`);
  if (child) fields.push(`child_tab=${childAgentInstructions()}`);
  if (closeout) fields.push('closeout=验收后用 agents 的 close 立即关闭已空闲且无后续工作的子 agent。tab_id 用 source_tab_id，reviewed_result_id 用 message_id，并传 request_id。MCP 未加载时用 agent-docs 的 delete-tab --reviewed-result-id。');
  return `[Agent Manager handoff · ${fields.join(' · ')}]\n${text}`;
}

function insertHandoff(sourceId: string, label: string, targetId: string, requestId: string,
  status: 'stored' | 'unknown', text: string, intent = 'note', replyTo?: string, batchId?: string,delivery?:Scope['delivery']) {
  const messageId = randomUUID();
  // Reserve a result in the insert itself, including while native delivery is uncertain.
  const inserted = getDb().prepare(`INSERT INTO agent_docs_handoffs
    (id,target_tab_id,source_tab_id,source_label,request_id,reply_to,status,content,intent,batch_id,delivery)
    SELECT @messageId,@targetId,@sourceId,@label,@requestId,@replyTo,@status,@text,@intent,@batchId,@delivery
    WHERE @intent <> 'result' OR @replyTo IS NULL OR NOT EXISTS (
      SELECT 1 FROM agent_docs_handoffs WHERE reply_to=@replyTo AND source_tab_id=@sourceId
        AND target_tab_id=@targetId AND intent='result' AND status<>'rejected'
    )`).run({ messageId, targetId, sourceId, label, requestId, replyTo: replyTo ?? null,
      status, text, intent, batchId: batchId ?? null,delivery:delivery?JSON.stringify(delivery):null });
  return inserted.changes ? messageId : undefined;
}

function duplicateResult(tab_id: string) {
  return { tab_id, status: 'rejected', code: 'result_already_reported',
    reason: '原委派已有结果或投递待确认，请核对原请求回执。更正请引用原委派发送 blocker。' };
}

function deliverChannelHandoff(source: Session, channel: NonNullable<ReturnType<typeof channelConversationForSession>>,
  id: string, replyTo: string, requestId: string, intent: string | undefined, text: string, batchId?: string, cleanupCompleted = false,delivery?:Scope['delivery']) {
  const db = getDb();
  const original = db.prepare(`SELECT intent,channel_direct FROM agent_docs_handoffs WHERE id=? AND source_tab_id=? AND target_tab_id=?
    AND reply_to IS NULL AND status<>'rejected'`).get(replyTo, id, source.id) as {intent:string;channel_direct:number}|undefined;
  if (!source.project_id || channel.user_id !== source.created_by_user_id ||
      !canReadChannelConversation(channel, channel.user_id) || original?.intent !== 'task')
    return {tab_id:id,status:'rejected',reason:'原渠道任务不可回传'};
  const label = sessionPresenter(channel.user_id)(source);
  const batch = batchId ? getAgentDocsBatch(batchId,id) : undefined;
  const late = batch?.wake_reason === 'deadline' && batch.wake_status === 'queued';
  const notice = intent === 'blocker' ? 'channel-handoff-blocker' : intent === 'progress' ? 'channel-handoff-progress'
    : intent === 'result' && (!batchId || late) ? 'channel-handoff' : null;
  const messageId = db.transaction(() => {
    const messageId = insertHandoff(source.id, label.tab_name, id, requestId, 'stored', text, intent, replyTo, batchId,delivery);
    if (!messageId) return;
    if (cleanupCompleted && intent==='result')
      db.prepare("UPDATE agent_docs_handoffs SET cleanup_state='reported',cleanup_native_id=? WHERE id=?")
        .run(nativeConversationId(source),messageId);
    if (notice && !original.channel_direct) {
      // Keep every original handoff. Only supersede decisions which have not
      // started yet, or whose outcome is still pending delivery.
      const stale = db.prepare(`UPDATE platform_ai_outbox SET status='cancelled',error='已有更新的任务回执'
        WHERE conversation_id=? AND status='pending' AND dedupe_key LIKE 'channel-handoff-progress:%'
          AND json_extract(reply_context,'$.assignment_id')=? RETURNING id`).all(channel.id,replyTo) as {id:string}[];
      for (const row of stale) db.prepare(`DELETE FROM platform_ai_messages WHERE conversation_id=? AND external_id=?
        AND role='user' AND status='queued'`).run(channel.id,'report:'+row.id);
    }
    if (notice) enqueueNotice(channel.id, notice + ':' + messageId,
      formatTaskNotification([label.project_name,label.tab_name].join(' | '),text), {handoff_session_id:source.id,assignment_id:replyTo,direct:!!original.channel_direct});
    return messageId;
  })();
  if (!messageId) return duplicateResult(id);
  if (notice) refreshConversation(channel.id);
  return {tab_id:id,message_id:messageId,status:'stored',...(batchId && {batch_id:batchId})};
}

function queueChannelBatchReport(batch: AgentDocsBatch, snapshot: ReturnType<typeof agentDocsBatchSnapshot>, reason: 'complete' | 'deadline' | 'milestone') {
  const channel = channelConversationForSession(batch.tab_id);
  if (!channel) return;
  const target = getSession(batch.tab_id);
  if (!target || !agentDocsTabAccessible(target, 'write') || !canReadChannelConversation(channel, channel.user_id)
      || channel.user_id !== target.created_by_user_id)
    return { status:'rejected' as const, reason:'批次所属渠道访问权限已变化' };
  if ((target.agent_environment_id || 'native') !== batch.environment_id)
    return { status:'rejected' as const, reason:'批次所属渠道账号环境已切换' };
  if (nativeConversationId(target) !== batch.native_id)
    return { status:'rejected' as const, reason:'批次所属渠道原生会话已切换' };
  const results = snapshot.tasks.flatMap(task => task.result_message_id ? [task.result_message_id] : []);
  const pending = snapshot.tasks.filter(task => task.state === 'pending').length;
  const unavailable = snapshot.task_count - results.length - pending;
  const text = `协作批次 ${batch.id}${reason==='milestone' ? '已满足提前通知条件' : reason === 'complete' ? '已收齐' : '已到等待时限'}。结果 ${results.length} 项，待回传 ${pending} 项，未能投递 ${unavailable} 项。`;
  const direct = !!results.length && !getDb().prepare(`SELECT 1 FROM agent_docs_handoffs WHERE batch_id=?
    AND source_tab_id=? AND intent='task' AND channel_direct=0 LIMIT 1`).get(batch.id,batch.tab_id);
  if (reason==='milestone') enqueueNotice(channel.id,'channel-handoff-progress:'+batch.milestone_id,text,{direct:false});
  else enqueueNotice(channel.id, 'channel-handoff-batch:' + batch.id, text, {batch_result_ids:results,direct});
  return { status:'queued' as const };
}

interface HandoffSubmission {
  targetId: string;
  userId: string;
  clientId: string;
  label: string;
  text: string;
  native: string;
  environment: string;
}

const rejectHandoff = (reason: string) => new PlatformApiError(reason, 409, 'rejected');

async function prepareGuardedHandoff(app: Parameters<typeof platformApi>[0], input: HandoffSubmission, scope?: Scope) {
  const assertTarget = (expectedNative?: string,expectedEnvironment=input.environment) => {
    const source = scope && ownedTab(scope, scope.source.id);
    const target = getSession(input.targetId);
    if (!target || !accessibleOwnedTab(input.userId,target.id,false,'write') || !agentDocsAllowed(target, 'write')
      || (scope && (!source || !collaborationStillAllowed(scope,source)))
      || (target.agent_environment_id || 'native') !== expectedEnvironment || !canUseSessionEnvironment(target, input.userId)
      || (expectedNative && nativeConversationId(target) !== expectedNative) || deliveryBlocked(target, target.id))
      throw rejectHandoff('消息来源、目标会话或账号已变化，消息尚未发送');
    return target;
  };
  const target = assertTarget(input.native);
  const agent = agentForSession(target);
  if (!agent.input.supportsImmediate && !agent.input.supportsIdleHandoff)
    throw rejectHandoff('目标 Agent 不支持本次投递方式，消息尚未发送');
  const continuation = scope && continuationTask(target.id, scope.source.id, input.clientId);
  const assertNoOtherTasks = () => {
    if (continuation && scope) {
      if (continuationTask(target.id, scope.source.id, input.clientId) !== continuation)
        throw rejectHandoff('原委派状态已变化，消息尚未发送');
    } else if (hasUnreturnedTask(target.id, input.clientId)) {
      throw rejectHandoff('目标已有任务待回传，暂缓简要压缩，消息尚未发送');
    }
  };
  assertNoOtherTasks();
  const policy = sendGuardPolicy();
  const path = `/api/sessions/${encodeURIComponent(target.id)}`;
  let text = continuation
    ? input.text + '\n\n原委派仍待回传。用 agents.read_message 核对原任务，完成后以 reply_to=' + continuation + ' 回传一次 result。'
    : input.text;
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
  if (!check.needs_confirmation || !check.can_new || JSON.stringify(policy) !== JSON.stringify(sendGuardPolicy()))
    throw rejectHandoff('发送保护规则或会话状态已变化，消息尚未发送');
  assertTarget(input.native);
  assertNoOtherTasks();
  const fresh = await newSessionConversation(target.id,undefined,undefined,input.native,undefined,{
    automated:true,brief:true,autoHandoffUserId:input.userId,verifySource:async()=>{assertTarget(input.native);assertNoOtherTasks();},
  });
  if (!fresh.ok) throw rejectHandoff(fresh.error || '无法完成简要压缩，消息尚未发送');
  const environment=fresh.account_handoff?.environment_id??input.environment;
  const next=assertTarget(fresh.account_handoff?.native_id,environment);
  const native = nativeConversationId(next);
  if (!native || native === input.native || agentForSession(next) !== agent)
    throw rejectHandoff('新会话身份未确认，消息尚未发送');
  rebindActiveAgentDocsBatches(target.id,input.native,native,input.environment,environment);
  broadcastEphemeral({ type: 'session.started', session_id: target.id, project_id: target.project_id! });
  return {text,native,environment};
}

async function submitHandoff(app: Parameters<typeof platformApi>[0], input: HandoffSubmission, scope?: Scope) {
  const submit = (text:string,native:string,environment=input.environment) => withAgentDocsHandoff(input, () =>
    platformApi(app, input.userId, 'POST', `/api/sessions/${encodeURIComponent(input.targetId)}/input`, {
      input: text, source: 'conversation', client_id: input.clientId, expected_native_id: native,
      expected_environment_id:environment,
    }));
  try {
    let response, guardAction: 'brief' | undefined;
    try {
      response = await submit(input.text, input.native);
    } catch (error) {
      const guard = error instanceof PlatformApiError ? error.sendGuard : undefined;
      if (!(error instanceof PlatformApiError) || error.statusCode !== 409 || error.submission !== 'rejected'
        || guard?.native_id !== input.native || !guard.needs_confirmation) throw error;
      if (!guard.can_new) throw rejectHandoff('目标会话当前无法简要压缩，请核对会话状态和权限，消息尚未发送');
      const prepared = await prepareGuardedHandoff(app, input, scope);
      guardAction = 'brief';
      response=await submit(prepared.text,prepared.native,prepared.environment);
    }
    return { status: response.status === 'queued' ? 'queued' : 'submitted',
      ...((guardAction || response.guard_action==='brief') && {guard_action: 'brief' as const}) };
  } catch (error) {
    if (error instanceof PlatformApiError && error.statusCode < 500 && error.submission !== 'unknown')
      return { status: 'rejected', reason: error.message };
    return { status: 'unknown' };
  }
}

async function deliverOrdered(app: Parameters<typeof platformApi>[0], scope: Scope, id: string, text: string, requestId: string, replyTo?: string, intent?: string, batchId?: string, directReply = false) {
  const rejected = (reason: string) => ({ tab_id: id, status: 'rejected', reason });
  const source = ownedTab(scope, scope.source.id);
  const target = accessibleOwnedTab(scope.userId, id, false, 'write');
  if (!source || !collaborationStillAllowed(scope,source)) return rejected('来源 agent 权限或原渠道请求已变化');
  const channel = channelConversationForSession(id);
  if (channel && replyTo) return deliverChannelHandoff(source,channel,id,replyTo,requestId,intent,text,batchId,scope.cleanupCompleted,scope.delivery);
  if (!target || id === source.id) return rejected('目标 agent 不可投递');
  const input = agentForSession(target).input;
  if (!input.supportsImmediate && input.supportsIdleHandoff) {
    const execution = await readSessionExecutionState(target);
    // The observation may outlive a project move, a grant or a native binding.
    const current = accessibleOwnedTab(scope.userId, id, false, 'write');
    const sender = ownedTab(scope, scope.source.id);
    if (!current || !sameTabBinding(current,target) || current.status !== target.status ||
        !agentDocsAllowed(current,'write') || !canUseSessionEnvironment(current,scope.userId) ||
        !sender || !sameTabBinding(sender,source) || !collaborationStillAllowed(scope,sender))
      return rejected('来源或目标会话已变化，消息尚未发送');
    if (execution.state === 'running' || execution.state === 'waiting_for_input') {
      // Store replies only. No synthetic input, automatic wake-up or delayed task.
      const task = replyTo && intent !== 'task' && getDb().prepare(
        'SELECT 1 FROM agent_docs_handoffs task WHERE ' + trackedTask + ' AND task.id=? AND task.source_tab_id=?'
      ).get(source.id,replyTo,id);
      if (!task) return rejected('目标正在执行且不支持插话，消息尚未发送');
      const messageId = insertHandoff(source.id,sessionPresenter(scope.userId)(source).tab_name,
        id,requestId,'stored',text,intent,replyTo,undefined,scope.delivery);
      return messageId ? {tab_id:id,message_id:messageId,status:'stored',wake_status:'not_attempted'} : duplicateResult(id);
    }
    if (!canReplaceAgentConversation(execution)) return rejected('无法确认目标空闲，消息尚未发送');
  }
  const blocked = deliveryBlocked(target,id);
  if (blocked) return rejected(blocked);
  const db = getDb();
  const label = sessionPresenter(scope.userId)(source).tab_name;
  const rootTask=intent==='task' ? await (scope.rootTask ??= taskKey(source.id).catch(()=>undefined)) : undefined;
  const messageId = insertHandoff(source.id, label, id, requestId, 'unknown', text, intent, replyTo, batchId,scope.delivery);
  if (!messageId) return duplicateResult(id);
  if (batchId && intent==='task') await captureBatchMeter(messageId,target,scope.userId).catch(()=>undefined);
  if (rootTask) db.prepare('UPDATE agent_docs_handoffs SET task_key=? WHERE id=?').run(rootTask,messageId);
  const closesChildTask = intent === 'result' && !!replyTo && source.parent_session_id === id
    && !!db.prepare(`SELECT 1 FROM agent_docs_handoffs task WHERE ${trackedTask} AND task.id=? AND task.source_tab_id=?`)
      .get(source.id, replyTo, id);
  const channelTask = intent === 'task' && channelConversationForSession(source.id);
  if (scope.channelRequestId) db.prepare('UPDATE agent_docs_handoffs SET channel_request_id=?,channel_direct=? WHERE id=?')
    .run(scope.channelRequestId,channelTask && directReply ? 1 : 0,messageId);
  const routedText = channelTask ? `${text}\n\n拿到有证据的结论后，通过 agents 的 reply 动作回传，使用 reply_to=${messageId}、intent=result 和独立 request_id。${directReply?'用户指定原聊天直发，正文写给用户看。':'superAgent 根据任务和回传决定下一步。仅确认已完成临时 agent 清理时在 result 加 cleanup_completed=true。'}避免敏感信息。关键进展用 intent=progress，需要立即决定用 intent=blocker，内部协调才用 intent=note。无需等待 superAgent 询问。` : text;
  const receipt = await submitHandoff(app, { targetId: id, userId: scope.userId, clientId: messageId, label,
    text: handoffText(source.id, messageId, routedText, replyTo, !!target.parent_session_id, closesChildTask),
    native: nativeConversationId(target)!,
    environment: target.agent_environment_id || 'native' }, scope);
  db.prepare('UPDATE agent_docs_handoffs SET status=? WHERE id=?').run(receipt.status, messageId);
  return { tab_id: id, message_id: messageId, ...receipt,
    ...(channelTask && !batchId && ['submitted','queued','accepted'].includes(receipt.status) &&
      {next_action:'任务异步执行，按需回复用户并结束当前轮。进展和结果会自动回传。'}) };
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
    : '请先核查并协调。确需用户决定时，在你的会话集中提问，再用 agents 的 send 将结论发给子 Agent。';
  const text = `${notice.title}\n\n${notice.body.slice(0, 10000)}\n\n来源子 agent ID：${child.id}${notice.turn_id ? `\n原生会话 ID：${native}\n执行轮次 ID：${notice.turn_id}` : ''}\n${guidance}`;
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
  const target = accessibleOwnedTab(scope.userId, batch.tab_id, true);
  if (!source || !collaborationStillAllowed(scope,source) || !target)
    return { tab_id: batch.tab_id, status: 'rejected', reason: '来源或目标 agent 权限已变化' };
  const channel = channelConversationForSession(batch.tab_id);
  if (channel) return deliverChannelHandoff(source,channel,batch.tab_id,replyTo,input.request_id,input.intent,input.text,batch.id,input.cleanup_completed,input.delivery);
  const label = sessionPresenter(scope.userId)(source).tab_name;
  const messageId = insertHandoff(source.id, label, batch.tab_id, input.request_id, 'stored', input.text, input.intent, replyTo, batch.id,input.delivery);
  if (!messageId) return duplicateResult(batch.tab_id);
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
      || (scope && (!source || !collaborationStillAllowed(scope,source) || target.created_by_user_id !== scope.userId)))
      return { status: 'rejected', reason: '来源或父 agent 权限已变化' };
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
  initWorkingMemory();
  const batches = agentDocsBatchScheduler(
    (batch, text,eventId) => wakeBatchParent(app, batch, eventId, '协作结果', text),
    error => app.log.warn({ err: error }, 'Agent Docs batch wake could not be confirmed'),
    queueChannelBatchReport,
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
    const collaborationRoutes = new Set(['/messages','/tabs','/batches','/batches/:id/seal','/batches/:id/review']
      .map(path => agentDocsApiPath + path));
    const scopes = new WeakMap<FastifyRequest, Scope>();
    const preparing = new WeakSet<FastifyRequest>();
    scoped.addHook('preHandler', async (req,reply)=>{
      if (!preparing.has(req)) return;
      const method=(req.body as {method?:unknown}|undefined)?.method;
      if (typeof method!=='string' || !['initialize','notifications/initialized','tools/list','ping'].includes(method))
        return reply.code(401).send({error:'请等待会话绑定完成'});
    });
    scoped.addHook('onRequest', async (req, reply) => {
      let scope: Scope | undefined = scopeFor(req);
      if (!scope && req.method==='POST' && req.routeOptions.url===agentDocsMcpPath) {
        const owner=standbyHandshakeOwner(req.headers.authorization);
        if(owner){
          const denial=routeDenial(req.method,agentDocsMcpPath,owner,true);
          if(denial)return reply.code(403).send(denial);
          preparing.add(req);
          reply.header('Cache-Control','private, no-store');
          return;
        }
        const target=preparingProjectTab(req.headers.authorization);
        if (target?.created_by_user_id) {
          preparing.add(req);
          scope={source:target,userId:target.created_by_user_id,projectId:target.project_id,privateKnowledgeAllowed:false};
        }
      }
      if (!scope) return reply.code(401).send({ error: 'Agent 协作凭据无效' });
      const denial=routeDenial(req.method,req.routeOptions.url ?? '',scope.userId,true);
      if (denial) return reply.code(403).send(denial);
      const route = req.routeOptions.url ?? '';
      if (req.method === 'POST' && !agentDocsDispatcherPaths.has(route)) {
        const access = route === agentDocsApiPath+'/channel-update' ? 'notify' : collaborationRoutes.has(route) ? 'collaborate' : 'write';
        if (access === 'collaborate' && !scope.projectId) {
          scope.channelRequestId = channelRequestId(scope.source);
          if (!scope.channelRequestId)
            return reply.code(403).send({error:'未关联当前渠道用户请求。仅可按通知要求回复用户或保持静默。'});
        }
        // Defer this one route's decision until the validated body identifies
        // the reviewed result. Never grant general write access to a report.
        if (route===agentDocsApiPath+'/tabs/:id/delete' && channelReportPending(scope.source)) {
          if (!agentDocsAllowed(scope.source,'collaborate')) return reply.code(403).send({error:'Agent 协作写权限不足'});
          scope.backgroundClose=true;
        } else if (!agentDocsAllowed(scope.source, access)) return reply.code(403).send({ error: 'Agent 协作写权限不足' });
      }
      reply.header('Cache-Control', 'private, no-store');
      scopes.set(req, scope);
    });
    const readActor = (req: FastifyRequest) => scopes.get(req)!;
    const readScope = readActor;
    registerAgentKnowledgeRoutes(scoped, readActor, req => {
      const live = scopeFor(req);
      if (!live || !agentDocsAllowed(live.source,'write') ||
        routeDenial(req.method,req.routeOptions.url ?? '',live.userId,true)) return;
      return live;
    });
    registerAgentRetrieval(scoped,readActor);
    scoped.get('/remote',async(req,reply)=>{
      const {userId,source}=readScope(req);
      const q=z.strictObject({link_id:z.string().uuid().optional(),message_id:z.string().uuid().optional()}).safeParse(req.query);
      if(!q.success||q.data.message_id&&!q.data.link_id)return reply.code(400).send({error:'请提供有效的配对和消息 ID'});
      const service=remoteLinks(app);
      if(!q.data.link_id)return {links:service?.list(userId,source.id)??[]};
      const messages=service?.messages(userId,source.id,q.data.link_id,q.data.message_id);
      if(!messages)return reply.code(403).send({error:'无权访问该远程实例'});
      return {messages};
    });
    scoped.post('/remote',async(req,reply)=>{
      const {userId,source}=readScope(req);
      const data=remoteSend.safeParse(req.body);
      if(!data.success)return reply.code(400).send({error:'远程消息参数无效',fields:inputErrorFields(data.error)});
      if(!source.project_id&&!data.data.reply_to&&!channelRequestId(source))return reply.code(403).send({error:'需要当前用户请求'});
      const service=remoteLinks(app);
      if(!service?.list(userId,source.id).some(link=>link.link_id===data.data.link_id))
        return reply.code(403).send({error:'无权访问该远程实例'});
      const receipt=service.send(userId,source.id,data.data);
      if(!receipt)return reply.code(409).send({error:'未完成配对、回传目标无效、已回传结果、请求 ID 冲突或队列已满'});
      return receipt;
    });
    scoped.get('/knowledge/working',async (req,reply)=>{
      const actor=readScope(req);
      const query=z.strictObject({tab_id:tabId.optional()}).safeParse(req.query);
      if (!query.success) return reply.code(400).send({error:'工作记忆参数无效'});
      const {source,userId,privateKnowledgeAllowed}=actor;
      const target=query.data.tab_id ? retrievalTarget(actor,query.data.tab_id) : source;
      if (!target) return reply.code(404).send({error:'找不到 agent'});
      if (privateKnowledgeAllowed===false) return reply.code(403).send({error:'当前 agent 无权使用工作记忆'});
      const current=workingMemory(target.id,userId,target.project_id);
      if (current?.notes && !claimPrivateKnowledgeTab(source.id,userId)) return reply.code(403).send({error:'共享会话无法读取工作记忆'});
      return current ?? {revision:0,notes:''};
    });
    scoped.post('/knowledge/working',async (req,reply)=>{
      const scope=readScope(req);
      const parsed=z.strictObject({request_id:tabId,base_revision:knowledgeChangeFields.base_revision,notes:workingNotes}).safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({error:'工作记忆参数无效',fields:inputErrorFields(parsed.error)});
      if (scope.privateKnowledgeAllowed===false || !claimPrivateKnowledgeTab(scope.source.id,scope.userId))
        return reply.code(403).send({error:'共享会话无法写入工作记忆'});
      const input=parsed.data;
      return mutate(scope,'working',input,async ()=>replaceWorkingMemory(scope.source.id,scope.userId,scope.projectId ?? null,input.base_revision,input.notes));
    });
    registerAgentFeedbackRoutes(scoped, readActor);
    registerAgentDocsMcp(scoped);
    let apiSearch: ReturnType<typeof buildAgentDocsApiSearch>;
    scoped.addHook('onReady', async () => { apiSearch = buildAgentDocsApiSearch(scoped); });

    scoped.get('/channel-targets', async req => {
      const {userId,source}=readScope(req);
      return {targets:chatTargets(userId,source.id)};
    });
    scoped.post('/channel-send', async (req,reply) => {
      const parsed=collaborationInputs.channelSend.safeParse(req.body);
      if(!parsed.success)return reply.code(400).send({error:'需要聊天、请求标识和 1 至 4000 字正文',fields:inputErrorFields(parsed.error)});
      const scope=readScope(req), input=parsed.data, db=getDb();
      const grant=db.prepare('SELECT id FROM platform_ai_agent_chats WHERE session_id=? AND conversation_id=? AND send=1')
        .pluck().get(scope.source.id,input.conversation_id) as string|undefined;
      if(!grant)return reply.code(403).send({error:'当前 agent 未获此聊天发送授权'});
      requireChat(scope.userId,input.conversation_id,grant,'send');
      return mutate(scope,'channel-send',input,async ()=>{
        const key='agent-send:'+scope.source.id+':'+input.request_id;
        const delivery_id=db.transaction(()=>{
          enqueueNotice(input.conversation_id,key,input.text,{chat_grant:grant});
          return db.prepare('SELECT id FROM platform_ai_outbox WHERE conversation_id=? AND dedupe_key=?')
            .pluck().get(input.conversation_id,key) as string;
        })();
        refreshConversation(input.conversation_id);
        return {status:'queued',delivery_id};
      });
    });

    scoped.get('/channel-notices', async req => {
      const scope = readScope(req);
      return channelNoticesForInput(scope.source.id, scope.userId);
    });

    scoped.post('/channel-update', async (req,reply) => {
      const scope = readScope(req);
      const parsed = collaborationInputs.channelUpdate.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({error:'需要消息标识、请求标识和 1 至 600 字的进展',fields:inputErrorFields(parsed.error)});
      const input = parsed.data;
      const channel = channelConversationForSession(scope.source.id);
      if (!channel?.channel_id || !canReadChannelConversation(channel,scope.userId))
        return reply.code(409).send({error:'仅当前渠道 agent 可回复原聊天'});
      const destination = getChannel(channel.channel_id);
      if (!destination?.enabled || (destination.kind !== 'qq' && destination.kind !== 'wecom_bot')) return reply.code(409).send({error:'仅支持已启用的 QQ 和企微机器人'});
      if (!operation(scope,input.request_id)) {
        const current = await channelNoticesForInput(scope.source.id,scope.userId);
        if (current.message_id !== input.message_id)
          return reply.code(409).send({error:'原消息不再是当前渠道输入'});
      }
      return mutate(scope,'channel-update',input,async () =>
        enqueueChannelUpdate(scope.source.id,scope.userId,input.message_id,input.text,input.request_id));
    });

    scoped.post('/channel-notices/continue', async (req, reply) => {
      const scope = readScope(req);
      const parsed = z.object({message_id:tabId, route_id:tabId}).strict().safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({error:'需要当前消息和已送达通知的标识', fields:inputErrorFields(parsed.error)});
      const content = await continueChannelNotice(app, scope.source.id, scope.userId, parsed.data.message_id, parsed.data.route_id);
      return {content};
    });

    scoped.get('/projects', async (req, reply) => {
      const query = projectDirectoryQuery.safeParse(req.query);
      if (!query.success) return reply.code(400).send({ error: '项目查询参数无效', fields: inputErrorFields(query.error) });
      const { userId } = readActor(req);
      const allowed = userProjectIds(userId);
      const projects = getDb().prepare(`
        SELECT id,name FROM projects WHERE id IN (SELECT value FROM json_each(?))
        ORDER BY name COLLATE NOCASE,rowid
      `).iterate(JSON.stringify([...allowed])) as Iterable<Pick<Project,'id'|'name'>>;
      const { page, next_offset } = directoryPage(projects, query.data);
      return { projects: page, next_offset, accessible_count: allowed.size };
    });

    scoped.get<{ Params: { id: string } }>('/projects/:id', async (req, reply) => {
      if (!tabId.safeParse(req.params.id).success) return reply.code(400).send({ error: '项目标识无效' });
      const { project } = await platformApi(app, readActor(req).userId, 'GET', `/api/projects/${req.params.id}`,undefined,'GET /api/projects/:id') as { project: Project };
      return { project: projectSummary(project) };
    });

    scoped.get('/scheduled-tasks', async (req, reply) => {
      const query = scheduledDirectoryQuery.safeParse(req.query);
      if (!query.success) return reply.code(400).send({ error: '定时任务查询参数无效', fields: inputErrorFields(query.error) });
      const scope = readActor(req);
      const { project_id } = query.data;
      if (project_id && !visibleScheduleProject(scope.userId,project_id)) return reply.code(404).send({ error: '找不到项目' });
      if (!userHasPermission(scope.userId,'agent_api')) return reply.code(403).send({ error:'无权读取定时任务' });
      const filter = scheduleDirectoryScope(scope.userId, project_id);
      if (!query.data.q) return scheduledSummaryPage(scope.userId,filter,query.data.limit,query.data.offset);
      const rows = getDb().prepare(`
        SELECT id,name FROM scheduled_tasks WHERE ${filter.where}
        ORDER BY ${scheduledDirectoryOrder}
      `).iterate(...filter.args) as Iterable<{id:string;name:string}>;
      const { page, next_offset } = directoryPage(rows,query.data);
      const tasks = scheduledPageDetails(scope.userId,page.map(task=>task.id));
      return { tasks, next_offset };
    });

    scoped.get<{ Params: { id: string } }>('/scheduled-tasks/:id', async (req, reply) => {
      const task = accessibleTask(readActor(req), req.params.id);
      if (!task) return reply.code(404).send({ error: '找不到定时任务' });
      return { task: taskResponse(task) };
    });

    scoped.get<{ Params: { id: string } }>('/scheduled-tasks/:id/runs', async (req, reply) => {
      const scope = readActor(req);
      const query = scheduledRunsQuery.safeParse(req.query);
      if (!query.success) return reply.code(400).send({error:'运行记录查询参数无效',fields:inputErrorFields(query.error)});
      const conflict = runDetailConflict(query.data);
      if (conflict) return reply.code(400).send(conflict);
      // The delegated route rechecks ownership and validates any program
      // root. This lookup only needs the project, never prompts or sources.
      const task = getDb().prepare('SELECT project_id FROM scheduled_tasks WHERE id=? AND user_id=?')
        .get(req.params.id,scope.userId) as {project_id:string|null}|undefined;
      if (!task || (task.project_id !== null && !visibleScheduleProject(scope.userId,task.project_id)))
        return reply.code(404).send({ error: '找不到定时任务' });
      const suffix=new URLSearchParams(query.data).toString();
      return platformApi(app, scope.userId, 'GET', `/api/scheduled-tasks/${encodeURIComponent(req.params.id)}/runs?${suffix}`,
        undefined,'GET /api/scheduled-tasks/:id/runs');
    });

    scoped.post('/scheduled-tasks', async (req, reply) => {
      const parsed = scheduledWrite.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: '定时任务操作参数无效', fields: inputErrorFields(parsed.error), issues: parsed.error.issues.map(({ path, message }) => ({ path, message })) });
      const input = parsed.data, scope = readActor(req);
      const current = input.action === 'create' ? undefined : accessibleTask(scope, input.task_id);
      if (input.action !== 'create' && !current) return reply.code(404).send({ error: '找不到定时任务' });
      const changes = input.action === 'run' ? undefined : input.task;
      const targetType = changes?.target_type ?? current?.target_type ?? 'existing';
      const source = scope.source;
      const binding = input.action === 'create' ? scheduleForSender(input.task, source?.id) as typeof input.task : changes;
      const targetId = binding?.target_session_id !== undefined ? binding.target_session_id : current?.target_session_id;
      const target = targetId ? getSession(targetId) : undefined;
      const projectId = binding?.project_id !== undefined ? binding.project_id
        : current ? current.project_id : source?.project_id ?? scope.projectId ?? null;
      const pausing = current?.project_id === null && changes?.enabled === false && Object.keys(changes).length === 1;
      if (projectId !== null && !userProjectIds(scope.userId).has(projectId)) return reply.code(404).send({ error: '找不到项目' });
      if (targetType === 'new' && projectId === null) {
        return reply.code(400).send({ error: '新建 agent 需要指定项目', fields: ['task.project_id'] });
      }
      if (targetType === 'existing' && input.action !== 'run' && !pausing && !canScheduleInTab(scope.userId, projectId, target)) {
        return reply.code(400).send({ error: '请指定有权发送的本人项目 agent 或渠道会话', fields: ['task.target_session_id'] });
      }
      const receipt = await mutate(scope, 'scheduled-task', input, async () => {
        const path = '/api/scheduled-tasks' + (current ? `/${encodeURIComponent(current.id)}` : '');
        try {
          if (input.action === 'run') {
            const { run } = await platformApi(app, scope.userId, 'POST', path + (current?.program?'/run?background=true':'/run'));
            return { status: run.status, run };
          }
          const body = input.action === 'create' ? { ...binding, project_id: projectId, target_type: targetType,
            ...(targetType === 'existing' ? { target_session_id: targetId } : {}) } : input.task;
          const { task } = await platformApi(app, scope.userId, input.action === 'create' ? 'POST' : 'PATCH', path, body);
          return { status: 'saved', task: scheduledSummary(task) };
        } catch (error) {
          if (!(error instanceof PlatformApiError)) throw error;
          const run = input.action === 'run' ? error.response?.run : undefined;
          if (run && typeof run === 'object' && 'status' in run) return { status: run.status, run };
          if (error.statusCode >= 500) throw error;
          return { status: 'rejected', status_code: error.statusCode, error: error.response?.error || error.message,
              ...(error.response?.fields && {fields:error.response.fields}), ...(error.response?.code && {code:error.response.code}) };
        }
      });
      return receipt;
    });

    scoped.get('/apis', async (req, reply) => {
      const raw = req.query as Record<string,unknown>;
      const lookup = Object.hasOwn(raw,'endpoint_id') ? endpointLookup : Object.hasOwn(raw,'q') ? keywordLookup : operationLookup;
      const query = lookup.safeParse(raw);
      if (!query.success) return reply.code(400).send({
        error: '查动作需 resource。q、endpoint_id 和结构化查询互斥，limit 为 1–10', fields: inputErrorFields(query.error),
      });
      const grants = effectivePermissions(readActor(req).userId);
      const limits = featureLimits(readActor(req).userId);
      const catalog_version = apiSearch.version;
      const actor = readActor(req);
      const allowed = (item:{endpoint_id:string}) =>
        !('programReadOnly' in actor && actor.programReadOnly) || programReports.has(item.endpoint_id);
      if ('q' in query.data) {
        const { q, limit, method } = query.data;
        return { catalog_version, endpoints: apiSearch.search(q, grants, limit, method, limits, allowed) };
      }
      if (!('endpoint_id' in query.data)) {
        // Names are short. Browsing without a selector returns up to 64 in one trip.
        const selector = query.data;
        if (!selector.resource && raw.limit === undefined) selector.limit = 64;
        return {catalog_version, ...apiSearch.discover(selector, grants, limits, allowed)};
      }
      const endpoint = apiSearch.describe(query.data.endpoint_id, grants, limits);
      return endpoint && allowed(endpoint) ? { catalog_version, endpoint } : reply.code(404).send({ error: '当前身份下找不到该接口' });
    });

    scoped.post('/invoke', { bodyLimit: 384 * 1024 }, async (req, reply) => {
      // Do not honor a request body that arrived after the program stopped or lost access.
      const token = req.headers.authorization;
      const program = token?.startsWith('Bearer sp1.') ? scopeFor(req) : undefined;
      if (token?.startsWith('Bearer sp1.') && !program)
        return reply.code(401).send({error:'定时程序身份已失效'});
      const parsed = platformInvocation.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: '接口调用参数无效', fields: inputErrorFields(parsed.error) });
      const input = parsed.data, scope = readActor(req);
      const {endpoint_id,resource,operation,...paramsInput} = input;
      const byId = endpoint_id !== undefined;
      if (byId ? resource !== undefined || operation !== undefined : !resource || !operation)
        return reply.code(400).send({error:'传 resource 和 operation，或单独传 endpoint_id',fields:['resource','operation','endpoint_id']});
      const grants = effectivePermissions(scope.userId), limits = featureLimits(scope.userId);
      const endpoint = byId ? apiSearch.describe(endpoint_id, grants, limits)
        : apiSearch.resolve(resource!, operation!, grants, limits);
      if (!endpoint) return reply.code(404).send({ error: '当前身份下找不到该接口' });
      if (!endpoint.invoke) return reply.code(422).send({ error: '此接口使用其专用入口' });
      if (program?.programReadOnly && !programReports.has(endpoint.endpoint_id))
        return reply.code(403).send({ error: '程序仅获准查询只读报表，当前接口不在授权范围内' });
      const writes = endpoint.method !== 'GET';
      if (writes && scope.source && (channelReportPending(scope.source) ||
          !scope.projectId && endpoint.path==='/api/sessions/:id/input' && !channelRequestId(scope.source)))
        return reply.code(403).send({error:'Agent 协作写权限不足'});
      if (writes && input.select) return reply.code(400).send({error:'select 仅适用于 GET',fields:['select']});
      if (writes && !input.request_id) return reply.code(400).send({ error: '写入需要 request_id', fields: ['request_id'] });
      if (!writes && (input.request_id !== undefined || input.body !== undefined)) {
        const fields = [...(input.request_id !== undefined ? ['request_id'] : []), ...(input.body !== undefined ? ['body'] : [])];
        return reply.code(400).send({ error: '读取只接受路径与查询参数', fields });
      }

      // Operation presets are closed: pause cannot resume or silently edit another field.
      const preset = endpoint.call?.body;
      if (preset && input.body !== undefined)
        return reply.code(400).send({error:'该操作已固定请求正文，请省略 body',fields:['body']});
      if (preset) paramsInput.body = preset;
      const names = apiPathParameters(endpoint.path);
      const params = input.path_params ?? {};
      if (Object.keys(params).length !== names.length || names.some(name => {
        const value = Object.hasOwn(params, name) ? params[name] : '';
        return !value || value === '.' || value === '..' || /[\/\\\x00-\x1f\x7f]/.test(value);
      })) return reply.code(400).send({ error: '缺少或无效的接口路径参数', fields: ['path_params'], expected_path_params: names });
      if (!agentHistoryAllowed(scope.source.id, endpoint.endpoint_id, params))
        return reply.code(404).send({error:'只能读取当前 agent 的对话'});
      const path = endpoint.path.replace(/:([A-Za-z_][A-Za-z_0-9]*)/g, (_, name: string) => encodeURIComponent(params[name]));
      // Never let a typo silently broaden an agent's query. The business
      // route remains authoritative for value and conditional constraints.
      const invalidQuery = Object.keys(input.query ?? {}).filter(key =>
        !Object.hasOwn(endpoint.request,key) || endpoint.request[key].in !== 'query');
      if (invalidQuery.length) return reply.code(400).send({
        error:'未声明的查询参数，请按 request 中的 in 填写', fields:invalidQuery.slice(0,8).map(key=>key.slice(0,160)),
      });
      const paramsQuery = new URLSearchParams(input.query);
      const query = paramsQuery.toString();
      if (query.length > 16384) return reply.code(400).send({ error: '接口查询参数过长', fields: ['query'] });
      const url = query ? `${path}?${query}` : path;
      const body = endpoint.method === 'POST' && ['/api/scheduled-tasks','/api/scheduled-tasks/check'].includes(path) && input.body
        ? scheduleForSender(input.body, scope.source.id)
        : paramsInput.body;
      const call = () => platformApi(app, scope.userId, endpoint.method, url, body, endpoint.endpoint_id, input.select);
      const result = (data: unknown) => Buffer.byteLength(JSON.stringify(data)) <= 960 * 1024
        ? { data } : { truncated: true, guidance: '缩小查询范围或使用接口的分页参数' };

      if (!writes) {
        try {
          const data = await call();
          if (!input.select) return result(data);
          const selected = selectResult(data,input.select);
          if (!selected) return reply.code(400).send({error:'select 路径未匹配结果，请按 data 内的字段填写',fields:['select']});
          return result(selected.data);
        }
        catch (error) {
          if (error instanceof PlatformApiError && error.statusCode < 500)
            return reply.code(error.statusCode).send({ error: error.response?.error || error.message,
              ...(error.response?.fields && {fields:error.response.fields}) });
          throw error;
        }
      }
      const invocation = { ...paramsInput, request_id: input.request_id!, endpoint_id: endpoint.endpoint_id };
      return mutate(scope, 'invoke', invocation, async () => {
        try { return { status: 'responded', ...result(await call()) }; }
        catch (error) {
          if (error instanceof PlatformApiError && (error.statusCode < 500 || error.submission === 'rejected'))
            return { status: 'rejected', status_code: error.statusCode, error: error.response?.error || error.message };
          throw error;
        }
      });
    });

    scoped.get('/memory', async (req, reply) => {
      const query = memoryQuery.safeParse(req.query);
      if (!query.success) return reply.code(400).send({ error: '无效的 agent 记忆筛选条件', fields: inputErrorFields(query.error) });
      const conflict = archiveSearchConflict(query.data);
      if (conflict) return reply.code(400).send(conflict);
      try {
        const actor = readActor(req);
        const target=query.data.tab_id ? retrievalTarget(actor,query.data.tab_id) : actor.source;
        if (!target) return reply.code(404).send({error:'找不到 agent'});
        const result = await listTabConversationMemory(target.id, query.data);
        if (query.data.tab_id && !stillReadable(actor,target)) return reply.code(404).send({error:'找不到 agent'});
        const archiveState = sessionRecordArchiveState(target.id);
        if (!result) return reply.code(404).send({ error: '找不到归档分页位置' });
        return archiveState ? { ...result, archive_state: archiveState } : result;
      } catch (error) {
        if (error instanceof TabMemoryRegexError) return reply.code(422).send({ error: error.message });
        throw error;
      }
    });

    scoped.get<{ Params: { id: string } }>('/memory/:id', async (req, reply) => {
      const id = memoryId.safeParse(req.params.id);
      const query = memoryOffset.safeParse(req.query);
      if (!id.success || !query.success) return reply.code(400).send({ error: '无效的归档消息参数',
        fields:[...(!id.success?['message_id']:[]),...(!query.success?inputErrorFields(query.error):[])] });
      const actor = readActor(req);
      const target=query.data.tab_id ? retrievalTarget(actor,query.data.tab_id) : actor.source;
      if (!target) return reply.code(404).send({error:'找不到 agent'});
      const result = await readTabConversationMemory(target.id, id.data, query.data.offset);
      if (query.data.tab_id && !stillReadable(actor,target)) return reply.code(404).send({error:'找不到 agent'});
      return result ?? reply.code(404).send({ error: '找不到归档消息' });
    });

    scoped.get('/capabilities', async req => {
      const scope = readActor(req);
      const user = findUserById(scope.userId);
      const operations = ['list-tabs', 'read-tab', 'tab-controls', 'tab-environments', 'inbox', 'read-message', 'execution-options', 'operation', 'read-batch', 'search-api', 'describe-api', 'describe-tool', 'call-api', 'call-batch', 'call-transport', 'call-socket', 'channel-notices', 'read-tab-memory', 'find-knowledge', 'read-knowledge', 'dream', 'list-feedback', 'read-feedback', 'list-projects', 'running-projects', 'read-project', 'list-scheduled-tasks', 'read-scheduled-task', 'scheduled-task-runs'];
      if (scope.privateKnowledgeAllowed && !routeDenial('GET',agentDocsApiPath+'/memory/global',scope.userId,true)) {
        operations.push('global-search','read-context','read-working');
        if (!routeDenial('GET',agentDocsApiPath+'/memory/artifacts',scope.userId,true)) operations.push('list-artifacts','read-artifact');
        if (agentDocsAllowed(scope.source,'write') && !routeDenial('POST',agentDocsApiPath+'/knowledge/working',scope.userId,true)) operations.push('replace-working');
      }
      if (canMeasure(scope.userId)) operations.push('meter');
      if(remoteLinks(app)){
        operations.push('remote-list');
        if(agentDocsAllowed(scope.source,'write')&&remoteLinks(app)?.list(scope.userId,scope.source.id).length)
          operations.push('remote-send');
      }
      if (agentDocsAllowed(scope.source, 'write')) operations.push('update-tab-controls', 'switch-tab-environment', 'delete-tab', 'stop-child-turn', 'continue-channel-notice', 'write-knowledge', 'write-scheduled-task', 'record-feedback', 'delete-feedback');
      else if ((await availableBackgroundCloses(scope)).size) operations.push('delete-tab');
      if (agentDocsAllowed(scope.source,'collaborate')) operations.push('create-tab','send-message','open-batch','seal-batch','review-batch');
      if (scope.projectId && agentDocsAllowed(scope.source,'write')) {
        operations.push('channel-targets');
        if(chatTargets(scope.userId,scope.source.id).some(t=>t.send))operations.push('channel-send');
      }
      if (channelConversationForSession(scope.source.id)?.channel_id && agentDocsAllowed(scope.source,'notify'))
        operations.push('channel-update');
      if (userHasPermission(scope.userId, 'agent_api', 'write') && scope.privateKnowledgeAllowed !== false)
        operations.push('list-knowledge-access', 'set-knowledge-access');
      return { version: apiSearch.version, source_tab_id: scope.source.id, parent_tab_id: scope.source.parent_session_id ?? null, project_id: scope.projectId,
        user: { id: user?.id, display_name: user?.display_name || user?.username }, operations, limits: { ...LIMITS, tab_memory: tabMemoryLimits } };
    });

    scoped.get('/meter',async (req,reply)=>{
      const {source,userId}=readScope(req);
      if (!canMeasure(userId)) return reply.code(403).send({error:'无权读取用量'});
      const meter=await resourceMeter(source);
      const current=getSession(source.id);
      if (!current || !sameTabBinding(source,current) || !agentDocsTabAccessible(current) || !canMeasure(userId))
        return reply.code(403).send({error:'会话或权限已变化'});
      const recent=recentReviews(source,userId,id=>accessibleOwnedTab(userId,id,true));
      return {...meter,recent};
    });
    scoped.post('/batches', async (req, reply) => {
      const parsed = openBatch.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: '无效的协作批次请求', fields: inputErrorFields(parsed.error) });
      const input = parsed.data, scope = readScope(req);
      const result = await mutate(scope, 'open-batch', input, async () => {
        const native = nativeConversationId(scope.source);
        if (!native || !agentForSession(scope.source).input.supportsImmediate)
          return { status: 'rejected', reason: '当前 agent 不支持协作唤醒' };
        return openAgentDocsBatch(scope.source.id, native, scope.source.agent_environment_id || 'native', input.timeout_seconds)
          ?? { status: 'rejected', reason: '当前 agent 的协作批次已达上限' };
      });
      batches.schedule();
      return result;
    });

    scoped.get<{ Params: { id: string } }>('/batches/:id', async (req, reply) => {
      const {source,userId}=readScope(req);
      const batch = getAgentDocsBatch(req.params.id, source.id);
      if (!batch) return reply.code(404).send({error:'找不到协作批次'});
      const measurements=await batchMeter(batch,userId,id=>accessibleOwnedTab(userId,id,true));
      const current=getAgentDocsBatch(req.params.id,source.id);
      if (!current || !scopeFor(req)) return reply.code(404).send({error:'找不到协作批次'});
      const snapshot=agentDocsBatchSnapshot(current);
      return {...snapshot,tasks:snapshot.tasks.map(t=>({...t,meter:t.message_id && measurements?.[t.message_id] || null}))};
    });

    scoped.post<{Params:{id:string}}>('/batches/:id/review',async(req,reply)=>{
      const parsed=collaborationInputs.reviewBatch.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({error:'验收参数无效',fields:inputErrorFields(parsed.error)});
      const scope=readScope(req),input={...parsed.data,batch_id:req.params.id};
      if (!getAgentDocsBatch(input.batch_id,scope.source.id)) return reply.code(404).send({error:'找不到协作批次'});
      return mutate(scope,'review-batch',input,async()=>{
        const result=getDb().prepare(`UPDATE agent_docs_handoffs SET verdict=?,review_evidence=?
          WHERE id=? AND target_tab_id=? AND batch_id=? AND intent='result' AND status='stored'
          AND created_at>=datetime('now','-7 days') AND verdict IS NULL`)
          .run(input.verdict,input.evidence,input.message_id,scope.source.id,input.batch_id);
        return result.changes ? {status:'saved',verdict:input.verdict} : {status:'rejected',reason:'结果不可用或已经验收'};
      });
    });

    scoped.post<{ Params: { id: string } }>('/batches/:id/seal', async (req, reply) => {
      const parsed = sealBatch.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: '无效的封批请求', fields: inputErrorFields(parsed.error) });
      const scope = readScope(req), id = req.params.id;
      if (!getAgentDocsBatch(id, scope.source.id)) return reply.code(404).send({ error: '找不到协作批次' });
      const input = { ...parsed.data, batch_id: id };
      const result = await mutate(scope, 'seal-batch', input, async () => {
        if (!sealAgentDocsBatch(id,scope.source.id,input.wake_when)) return {status:'rejected',reason:'批次已结束、正在通知或依赖无效'};
        return { batch_id: id, sealed: !!getAgentDocsBatch(id, scope.source.id)?.sealed };
      });
      await batches.check(id, scope.source.id);
      return result;
    });

    scoped.get<{ Querystring: { view?: string; cursor?: string; include_ended?: string; include_latest?: string; children?: string; project_id?: string; project_name?: string } }>('/tabs', async (req, reply) => {
      const scope = readActor(req);
      const cursor = Number(req.query.cursor || 0);
      if (!Number.isSafeInteger(cursor) || cursor < 0) return reply.code(400).send({ error: '分页游标无效', fields: ['cursor'] });
      const running = req.query.view === 'running';
      if (req.query.view !== undefined && (!running || Object.keys(req.query).some(k=>!['view','cursor','project_id'].includes(k))))
        return reply.code(400).send({error:'运行概览只接受 project_id 和 cursor',fields:['view']});
      const pageSize = running ? 100 : LIMITS.page_size;
      const parent = req.query.children === 'true' ? scope.source?.id : null;
      let requestedProject = req.query.project_id;
      if (requestedProject !== undefined && !tabId.safeParse(requestedProject).success) return reply.code(400).send({ error: '项目标识无效' });
      // total_changes tracks local writes, data_version covers external commits.
      const version=getDb().prepare("SELECT total_changes() || '/' || data_version FROM pragma_data_version").pluck();
      const stamp=version.get();
      const accessibleProjects = [...userProjectIds(scope.userId)];
      if (req.query.project_name !== undefined) {
        const name = searchText.safeParse(req.query.project_name);
        if (requestedProject || !name.success) return reply.code(400).send({error:'请提供一个有效的项目名称或 ID', fields: requestedProject ? ['project_id', 'project_name'] : ['project_name']});
        const matches = (getDb().prepare('SELECT id,name FROM projects WHERE id IN (SELECT value FROM json_each(?))')
          .all(JSON.stringify(accessibleProjects)) as Array<{id:string;name:string}>)
          .filter(project => project.name.normalize('NFKC').toLowerCase() === name.data.normalize('NFKC').toLowerCase());
        if (!matches.length) return reply.code(404).send({error:'找不到可访问的同名项目'});
        if (matches.length > 1) return reply.code(409).send({error:'项目名称不唯一，请按项目 ID 选择',projects:matches});
        requestedProject = matches[0].id;
      }
      const allowedProjects = accessibleProjects.filter(id => (!requestedProject || id === requestedProject) && (!parent || id === scope.projectId));
      const includeEnded = req.query.include_ended === 'true';
      const rows = getDb().prepare(`SELECT s.id,s.rowid AS cursor FROM sessions s JOIN projects p ON p.id=s.project_id
        WHERE (s.created_by_user_id=? OR EXISTS (SELECT 1 FROM session_user_access a WHERE a.session_id=s.id AND a.user_id=?))
          AND p.id IN (SELECT value FROM json_each(?)) AND s.mode='session' AND s.rowid>?
          ${includeEnded ? '' : 'AND s.status IN (SELECT value FROM json_each(?))'}
        ${parent ? 'AND s.parent_session_id=?' : ''} ORDER BY s.rowid LIMIT ?`)
        .all(scope.userId,scope.userId, JSON.stringify(allowedProjects), cursor,
          ...(includeEnded ? [] : [JSON.stringify(agentDocsLiveStates)]), ...(parent ? [parent] : []), pageSize + 1) as
          Array<{ id: string; cursor: number }>;
      const page = rows.slice(0, pageSize);
      // A late revocation must also remove observations from earlier groups.
      const includeLatest = req.query.include_latest === 'true';
      const width = running ? 8 : 6;
      const initial=sessionToolAccessLookup(page.map(row=>row.id));
      const targets = page.map(row => accessibleOwnedTab(scope.userId,row.id,includeEnded,'read',initial))
        .filter((tab): tab is Session => !!tab);
      if (!running && readingTabIdentities() && stamp === version.get()) {
        const tabs = targets.map(target => ({
          tab_id:target.id, project_id:target.project_id, agent_id:target.agent_id,
          parent_tab_id:target.parent_session_id ?? null, session_status:target.status,
        }));
        return {tabs,next_cursor:rows.length>pageSize ? String(page[pageSize-1].cursor) : null};
      }
      // Index reads are bounded by the page size. No engine/SSH probes here.
      // Coalesce file metadata checks into one wave instead of serial groups.
      const live = targets.map(target=>liveSessionExecution(target,running));
      const states = live.every(Boolean) ? live :
        await Promise.all(targets.map((target,i)=>live[i]??indexedSessionExecution(target)));
      type Execution=Awaited<ReturnType<typeof readSessionExecutionState>>;
      type Observation={target:Session;execution:Execution;progress?:Awaited<ReturnType<typeof tabProgress>>};
      const observations:Observation[]=[];
      const missing:number[]=[];
      for(let i=0;i<targets.length;i++){
        const execution=states[i];
        if(execution && !includeLatest)observations[i]={target:targets[i],execution};
        else missing.push(i);
      }
      // Slow readers retain the existing concurrency limit. Recheck permissions
      // before starting a group whenever another operation changed the database.
      for(let offset=0;offset<missing.length;offset+=width){
        const group=missing.slice(offset,offset+width);
        const changed=stamp!==version.get();
        const fresh=changed?sessionToolAccessLookup(group.map(i=>targets[i].id)):undefined;
        await Promise.all(group.map(async i=>{
          const target=targets[i];
          if(fresh){
            const current=accessibleOwnedTab(scope.userId,target.id,includeEnded,'read',fresh);
            if(!current||!sameTabBinding(current,target))return;
          }
          const [execution,progress]=await Promise.all([
            states[i]??probeSessionExecution(target,{runningOnly:running}),
            includeLatest?tabProgress(target):undefined,
          ]);
          observations[i]={target,execution,progress};
        }));
      }
      const backgroundCloses = !running && scope.source && channelReportPending(scope.source)
        ? await availableBackgroundCloses(scope,new Set(targets.map(t=>t.id))) : undefined;
      // A matching revision proves that every grant and binding checked above
      // still holds. Never reuse that decision outside the current request.
      const unchanged=stamp===version.get();
      const check=unchanged?initial:sessionToolAccessLookup(targets.map(target=>target.id));
      const allowed=unchanged?new Set(accessibleProjects):userProjectIds(scope.userId);
      const visible = observations.flatMap(({target,execution,progress},i) => {
        const current = unchanged?target:accessibleOwnedTab(scope.userId,target.id,includeEnded,'read',check);
        if (!current?.project_id || !allowed.has(current.project_id) || (!unchanged&&!sameTabBinding(current,target))) return [];
        // A slow peer may have outlived another target's subscription.
        const latest=liveSessionExecution(current,running) ?? (live[i]?unknownSessionExecutionState:execution);
        return [{current,project_id:current.project_id,progress,
          execution:current.status===target.status ? latest : unknownSessionExecutionState}];
      });
      const present = sessionPresenter(scope.userId);
      const next_cursor = rows.length>pageSize && (!requestedProject || allowed.has(requestedProject))
        ? String(page[pageSize-1].cursor) : null;
      if (running) {
        const projects = new Map<string, {id:string;name:string;agents:Json[]}>();
        let unknown_count=0, running_count=0;
        for (const {current,project_id,execution} of visible) {
          if (execution.state==='unknown') {unknown_count++;continue;}
          if (execution.state!=='running') continue;
          const label=present(current);
          const group=projects.get(project_id) ?? {id:project_id,name:label.project_name,agents:[]};
          group.agents.push({tab_id:current.id,name:label.tab_name,...execution});
          projects.set(project_id,group);
          running_count++;
        }
        return {projects:[...projects.values()],running_count,checked_count:visible.length,unknown_count,next_cursor};
      }
      const activeGrants=backgroundCloses?.size ? channelCleanupGrants(scope.source) : [];
      const mayDelete = !!scope.source && !backgroundCloses && agentDocsAllowed(scope.source, 'write',check);
      const channelScope = scope.source && channelConversationForSession(scope.source.id) ? scope : undefined;
      const mayCollaborate = !channelScope || agentDocsAllowed(scope.source,'collaborate',check);
      const reviews = new Map(parent && scope.source ? childCleanupCandidates(scope, {onlyIds: visible.map(row => row.current.id)})
        .map(child => [child.tab_id, child.cleanup_review]) : []);
      const tabs = visible.map(({current,project_id,execution,progress}) => {
        const review = reviews.get(current.id) ?? (channelScope && channelCleanupReview(channelScope, current));
        const agent = agentForSession(current);
        const self = current.id === scope.source?.id;
        const maySend = mayCollaborate && !self && !!nativeConversationId(current) && ['running','detached','released'].includes(current.status);
        const mayRemove = !self && (mayDelete ? (channelScope ? !!review : project_id === scope.projectId)
          : !!review && execution.state==='idle' && backgroundCloses?.get(current.id)===review.result_message_id &&
            backgroundCloseAllowed(scope,current,review.result_message_id,false,activeGrants));
        const ownerSend = maySend && agentDocsAllowed(current,'write',check);
        const canWrite = ownerSend
          && (current.created_by_user_id === scope.userId || check(scope.userId,current.id,agent.descriptor.id,'session','write'));
        const canDelete = mayRemove && (ownerSend || agentDocsTabAccessible(current,'write',check))
          && check(scope.userId,current.id,agent.descriptor.id,'session','delete');
        const label = present(current);
        return {tab_id:current.id, project_id, project_name:label.project_name,
          parent_tab_id: current.parent_session_id ?? null, name:label.tab_name, agent_id:agent.descriptor.id,
          session_status:current.status, ...execution,
          ...(review ? {cleanup_review:review} : {}), ...progress,
          can_delete:canDelete,
          can_receive:canWrite && (!!agent.input.supportsImmediate ||
            (!!agent.input.supportsIdleHandoff && canReplaceAgentConversation(execution)))};
      });
      return { tabs, next_cursor };
    });

    scoped.get<{ Params: { id: string } }>('/tabs/:id', async (req, reply) => {
      const scope = readActor(req);
      const target = accessibleOwnedTab(scope.userId, req.params.id, true);
      if (!target) return reply.code(404).send({ error: '找不到 agent' });
      const page = await platformApi(app, scope.userId, 'GET', `/api/sessions/${encodeURIComponent(target.id)}/conversation?limit=4`);
      const execution = await sessionExecutionState(target, page.runtime);
      const current = accessibleOwnedTab(scope.userId, req.params.id, true);
      if (!current || !sameTabBinding(current, target)) return reply.code(404).send({ error: 'agent 已切换或不可访问' });
      const messages = Array.isArray(page.messages) ? (page.messages as ConversationMessage[]).filter(item =>
        (item.role === 'user' || item.role === 'assistant') && typeof item.text === 'string' && !item.presentation && !automaticConversationContext(item.text))
        .slice(-4).map(item => ({ role: item.role,
          ...(target.id === scope.source.id ? {text:item.text.slice(0,2400)} : collaborationExcerpt(item)),
          timestamp: item.timestamp, ...(item.phase ? {phase: item.phase} : {}) })) : [];
      return { tab_id: current.id, parent_tab_id: current.parent_session_id ?? null, session_status: current.status,
        ...(current.status === target.status ? execution : unknownSessionExecutionState),
        ...(canControlTab(scope, current) ? { has_unreturned_task: hasUnreturnedTask(current.id) } : {}),
        messages };
    });

    scoped.get<{ Params: { id: string } }>('/tabs/:id/controls', async (req, reply) => {
      const scope = readActor(req), target = accessibleOwnedTab(scope.userId, req.params.id, true);
      if (!target) return reply.code(404).send({ error: '找不到 agent' });
      const capabilities = agentForSession(target).descriptor.capabilities;
      const binding = { tab_id: target.id, parent_tab_id: target.parent_session_id ?? null, ...sourceExecution(target) };
      const supported = { model: !!capabilities.model, reasoning_effort: !!capabilities.effort, service_tier: !!capabilities.serviceTier };
      const native = nativeConversationId(target);
      if (!native || !supported.model) return { ...binding, supported, can_update: false, loaded: false,
        execution: null, pending_execution: null, pending_status: null, models: [] };
      const data: SessionControls = await platformApi(app, scope.userId, 'GET', `/api/sessions/${encodeURIComponent(target.id)}/controls`);
      const current = accessibleOwnedTab(scope.userId, target.id, true);
      if (!current || nativeConversationId(current) !== native || current.agent_environment_id !== target.agent_environment_id)
        return reply.code(409).send({ error: 'agent 已切换对话或账号，请重新读取' });
      const models = inPlaceModelChoices(data);
      supported.reasoning_effort &&= models.some(model => model.efforts.length > 0);
      return { ...binding, supported, loaded: data.loaded, execution: executionSelection(data),
        can_update: canControlTab(scope, current) && data.can_edit && models.length > 0,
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
        return reply.code(400).send({ error: '无效的 agent 设置请求', fields: parsed.success ? ['tab_id'] : inputErrorFields(parsed.error) });
      const scope = readActor(req), id = req.params.id, input = { ...parsed.data, tab_id: id };
      return mutate(scope, 'update-tab-controls', input, async () => {
        const target = accessibleOwnedTab(scope.userId, id);
        const rejected = (reason: string) => ({ tab_id: id, status: 'rejected', reason });
        if (!target || !canControlTab(scope, target)) return rejected('仅可修改自己有权控制的活动 agent');
        const native = nativeConversationId(target);
        if (!native) return rejected('子 agent 尚未连接原生会话');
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

    scoped.get<{ Params: { id: string } }>('/tabs/:id/environments', async (req, reply) => {
      const query = z.strictObject({ environment_id: environmentId.optional() }).safeParse(req.query);
      if (!query.success) return reply.code(400).send({ error: '无效的环境标识' });
      const scope = readActor(req), target = accessibleOwnedTab(scope.userId, req.params.id);
      if (!target || target.cli_type !== 'codex') return reply.code(404).send({ error: '找不到可访问的 Codex agent' });
      const path = `/api/sessions/${encodeURIComponent(target.id)}/environments`;
      const native = nativeConversationId(target);
      const binding = target.agent_environment_id;
      const read = async (url: string) => platformApi(app, scope.userId, 'GET', url);
      try {
        const { current, environments } = await read(path) as { current: string;
          environments: Array<{ id: string; name: string; kind: string; enabled: boolean; can_control: boolean; system_username?: string }> };
        const { environment_id } = query.data;
        if (environment_id && !environments.some(item => item.id === environment_id && item.enabled && item.can_control))
          return reply.code(403).send({ error: '无权控制目标账号或账号已停用' });
        const catalog = environment_id ? await read(`${path}/${encodeURIComponent(environment_id)}/models`) : undefined;
        const latest = accessibleOwnedTab(scope.userId, target.id);
        if (!latest || nativeConversationId(latest) !== native || latest.agent_environment_id !== binding)
          return reply.code(409).send({ error: 'agent 已切换对话或账号，请重新读取' });
        return { tab_id: target.id, current, native_id: native, can_switch: !!native && canControlTab(scope, latest),
          environments: environments.map(({ id, name, kind, enabled, can_control, system_username }) =>
            ({ id, name, kind, enabled, can_control, ...(system_username && {system_username}) })),
          ...(catalog ? { environment_id, models: catalog.models, default_model: catalog.default_model,
            state: catalog.state, checked_at: catalog.checked_at } : {}) };
      } catch (error) {
        if (error instanceof PlatformApiError && error.statusCode < 500)
          return reply.code(error.statusCode).send({ error: error.message });
        throw error;
      }
    });

    scoped.post<{ Params: { id: string } }>('/tabs/:id/environments', async (req, reply) => {
      const parsed = switchTabEnvironment.safeParse(req.body);
      if (!tabId.safeParse(req.params.id).success)
        return reply.code(400).send({ error: '无效的 Codex 换号请求', fields: ['tab_id'] });
      if (!parsed.success) {
        return reply.code(400).send({ error: '无效的 Codex 换号请求。覆盖设置时须同时提供 model 和 effort。', fields: inputErrorFields(parsed.error) });
      }
      const scope = readActor(req), id = req.params.id, input = { ...parsed.data, tab_id: id };
      return mutate(scope, 'switch-tab-environment', input, async () => {
        const target = accessibleOwnedTab(scope.userId, id);
        const rejected = (reason: string) => ({ tab_id: id, status: 'rejected', reason });
        if (!target || target.cli_type !== 'codex' || !canControlTab(scope, target))
          return rejected('仅可切换自己有权控制的活动 Codex agent');
        const { request_id, tab_id, ...selection } = input;
        const current = sourceExecution(target).environment_id;
        if (nativeConversationId(target) !== selection.expected_native_id)
          return rejected('原生会话已变化，请重新读取');
        if (current === selection.environment_id)
          return { tab_id, status: 'unchanged', environment_id: current };
        recordResult(scope, request_id, { tab_id });
        try {
          const result = await platformApi(app, scope.userId, 'POST', `/api/sessions/${encodeURIComponent(id)}/environment`, selection);
          return { tab_id, status: 'applied', ...sourceExecution(result.session),
            native_id: nativeConversationId(result.session), history_id: result.history_id };
        } catch (error) {
          if (error instanceof PlatformApiError && error.statusCode < 500) return rejected(error.message);
          throw error;
        }
      });
    });

    scoped.get<{ Querystring: { cursor?: string } }>('/inbox', async (req, reply) => {
      const cursor = Number(req.query.cursor || 0);
      if (!Number.isSafeInteger(cursor) || cursor < 0) return reply.code(400).send({ error: '分页游标无效', fields: ['cursor'] });
      const scope = readScope(req);
      const rows = getDb().prepare(`SELECT h.id,h.target_tab_id,h.source_tab_id,h.source_label,h.request_id,h.reply_to,h.batch_id,h.status,
        substr(h.content,1,400) AS preview,h.intent,h.created_at,h.rowid AS cursor,
        EXISTS(SELECT 1 FROM agent_docs_handoffs r WHERE r.reply_to=h.id AND r.source_tab_id=h.target_tab_id
          AND r.intent='result' AND (r.status IN ('queued','submitted','stored') OR r.reviewed_at IS NOT NULL)) AS result_replied
        FROM agent_docs_handoffs h WHERE h.target_tab_id=? AND h.rowid>?
        AND h.status<>'rejected' AND h.created_at>=datetime('now','-7 days') ORDER BY h.rowid LIMIT ?`)
        .all(scope.source.id, cursor, LIMITS.page_size + 1) as Handoff[];
      return { messages: rows.slice(0, LIMITS.page_size).map(({ id, target_tab_id, cursor, result_replied, ...row }) => ({
        message_id: id, ...row, result_replied: !!result_replied,
      })), next_cursor: rows.length > LIMITS.page_size ? String(rows[LIMITS.page_size - 1].cursor) : null };
    });

    scoped.get<{ Params: { id: string } }>('/inbox/:id', async (req, reply) => {
      const scope = readScope(req);
      const row = getDb().prepare(`SELECT id AS message_id,source_tab_id,source_label,reply_to,batch_id,status,intent,content,created_at,cleanup_state,delivery
        FROM agent_docs_handoffs WHERE id=? AND target_tab_id=? AND status IN ('queued','submitted','stored')
        AND created_at>=datetime('now','-7 days')`).get(req.params.id, scope.source.id);
      if (!row) return reply.code(404).send({error:'找不到已接收的消息'});
      const {cleanup_state,delivery,...message}=row as Record<string,unknown>;
      if (typeof delivery==='string') message.delivery=JSON.parse(delivery);
      return {message:cleanup_state ? {...message,cleanup_completed:true} : message};
    });

    scoped.get<{ Querystring: { agent_id?: string; include_quota?: string } }>('/execution-options', async req => {
      const scope = readScope(req);
      const source_execution = sourceExecution(scope.source);
      const { agent_id, environment_id } = source_execution;
      const agent = getAgent(agent_id);
      const allowed = environment_id && agent.descriptor.capabilities.launch &&
        (!req.query.agent_id || req.query.agent_id === agent_id) &&
        userCanUseToolForProject(scope.userId, scope.projectId, 'session', agent_id);
      const environments = allowed && environment_id && scope.projectId ? await agent.launch.collaborationOptions?.(
        scope.userId, scope.projectId, req.query.include_quota === 'true', environment_id,
      ) ?? [] : [];
      return { source_execution, environments };
    });

    scoped.get<{ Params: { id: string } }>('/operations/:id', async (req, reply) => {
      const row = operation(readActor(req), req.params.id);
      return row ? operationView(req.params.id, row) : reply.code(404).send({ error: '找不到操作记录' });
    });

    scoped.post<{ Params: { id: string } }>('/tabs/:id/stop', async (req, reply) => {
      const parsed = stopChildTurn.safeParse(req.body);
      if (!parsed.success || !tabId.safeParse(req.params.id).success) return reply.code(400).send({ error: '无效的子 Agent 停止请求', fields: parsed.success ? ['tab_id'] : inputErrorFields(parsed.error) });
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
      if (!parsed.success) return reply.code(400).send({ error: '无效的消息请求', fields: inputErrorFields(parsed.error) });
      const input = parsed.data, scope = readScope(req);
      if (input.direct_reply && !channelConversationForSession(scope.source.id)?.channel_id)
        return reply.code(400).send({error:'仅外部渠道派工可指定直发'});
      let receivedBatch: AgentDocsBatch | undefined;
      const dispatch = input.batch_id && input.target_tab_ids ? { batchId: input.batch_id, size: input.target_tab_ids.length } : undefined;
      const action = await mutate(scope, 'send', input, async () => {
        scope.cleanupCompleted=input.cleanup_completed;
        scope.delivery=input.delivery;
        // Persist per-target progress so a process restart never replays an uncertain delivery.
        let targets = input.target_tab_ids || [];
        if (input.reply_to) {
          const original = getDb().prepare(`SELECT source_tab_id, CASE WHEN intent='task' AND reply_to IS NULL THEN batch_id END AS batch_id
            FROM agent_docs_handoffs WHERE id=? AND target_tab_id=? AND status<>'rejected'
            AND (created_at>=datetime('now','-7 days') OR (intent='task' AND created_at>=datetime('now','-90 days')))`).get(input.reply_to, scope.source.id) as
            { source_tab_id: string; batch_id: string | null } | undefined;
          if (!original) return { results: [], status: 'rejected', reason: '找不到可回传的原消息' };
          if (input.cleanup_completed && !channelConversationForSession(original.source_tab_id))
            return {results:[],status:'rejected',reason:'仅渠道委派可提交清理回执'};
          if (original.batch_id) {
            receivedBatch = getAgentDocsBatch(original.batch_id, original.source_tab_id);
            if (!receivedBatch) return { results: [], status: 'rejected', reason: '找不到原任务的协作批次' };
            const receipt=await deliverBatchReply(app, scope, receivedBatch, input.reply_to, input);
            if (input.intent==='result' && 'message_id' in receipt && receipt.message_id)
              await captureBatchMeter(receipt.message_id,scope.source,scope.userId).catch(()=>undefined);
            return {results:[receipt]};
          }
          targets = [original.source_tab_id];
        }
        const results: Array<{ tab_id: string; status: string; message_id?: string; reason?: string }> = targets.map(id => ({ tab_id: id, status: 'unknown' }));
        recordResult(scope, input.request_id, { results });
        await Promise.allSettled(targets.map(async (id, index) => {
          results[index] = await deliver(app, scope, id, input.text, input.request_id, input.reply_to, input.intent, input.batch_id, input.direct_reply);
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
        return reply.code(400).send({ error: '无效的 agent 删除请求', fields: parsed.success ? ['tab_id'] : inputErrorFields(parsed.error) });
      }
      const scope = readScope(req), id = req.params.id;
      const input = { ...parsed.data, tab_id: id };
      if (scope.backgroundClose || channelReportPending(scope.source)) {
        scope.backgroundClose=true;
        const target=getSession(id);
        if (input.delete_history || !input.reviewed_result_id || !operation(scope,input.request_id) &&
            (!target || !backgroundCloseAllowed(scope,target,input.reviewed_result_id)))
          return reply.code(403).send({error:'未获当前清理回执的关闭授权'});
      }
      const close = async () => {
        const result = { tab_id: id, status: 'rejected' };
        const target = accessibleOwnedTab(scope.userId, id, true, 'delete');
        const channelClose = !scope.projectId && !!channelConversationForSession(scope.source.id) && !!input.reviewed_result_id && !input.delete_history;
        if (!target || !channelClose && (!scope.projectId || target.project_id !== scope.projectId) ||
          target.id === scope.source.id || !agentDocsTabAccessible(target, 'write')) {
          return { ...result, reason: '目标 agent 不可删除' };
        }
        const scheduledBlock = { ...result, code: scheduledTabCloseConflict.code, reason: scheduledTabCloseConflict.error };
        if (hasEnabledScheduledTasks(id)) return scheduledBlock;
        if (input.reviewed_result_id) {
          const reviewed = () => {
            const current = accessibleOwnedTab(scope.userId, id, true, 'delete');
            if (!current || current.status!==target.status || !sameTabBinding(current,target)) return false;
            if (scope.backgroundClose) return backgroundCloseAllowed(scope,current,input.reviewed_result_id!,true);
            return agentDocsTabAccessible(current,'write') && (!channelClose || agentDocsAllowed(scope.source,'write'))
              && (channelClose ? channelCleanupReview(scope,current,true)
                : childCleanupCandidates(scope, { onlyIds: [id], lockedTabId: id })[0]?.cleanup_review)?.result_message_id === input.reviewed_result_id;
          };
          const deferred = { ...result, code: 'child_close_not_ready', reason: '子 agent 有后续工作、状态未确认或验收结果已变化，请核对后再关闭' };
          if (!reviewed()) return deferred;
          if (['running', 'detached'].includes(target.status)) {
            const idle = await idleForClose(target,scope.backgroundClose);
            if (!idle || !reviewed()) return deferred;
          }
        }
        if (hasEnabledScheduledTasks(id)) return scheduledBlock;
        if (input.delete_history) {
          try {
            await platformApi(app, scope.userId, 'DELETE', `/api/sessions/${encodeURIComponent(id)}/record?stop=true&background=true`);
          } catch (error) {
            if (error instanceof PlatformApiError && error.statusCode < 500) {
              return error.response?.code === scheduledTabCloseConflict.code ? scheduledBlock : { ...result, reason: error.message };
            }
            throw error;
          }
          return { tab_id: id, status: 'closed', history_status: 'pending' };
        }
        // Reserve before the irreversible boundary. An uncertain stop must
        // never be repeated by a redelivery with another request ID.
        if (scope.backgroundClose && !getDb().prepare(`UPDATE agent_docs_handoffs SET cleanup_state='consumed'
          WHERE id=? AND cleanup_state='reported'`).run(input.reviewed_result_id).changes) return result;
        await killSession(id);
        await waitForStoppedSessionLifecycle(id);
        if (hasEnabledScheduledTasks(id)) return scheduledBlock;
        const historyState = sessionRecordDeletionState(id);
        if (!getSession(id)) return { tab_id: id, status: 'closed', history_status: 'deleted' };
        if (historyState === 'pending') return { tab_id: id, status: 'closed', history_status: historyState };
        if (!canQueueSessionRecordDeletion(id)) throw Error('agent 关闭状态待确认');
        removeSessionTabs(id, { userId: scope.userId, projectId: target.project_id! });
        return { tab_id: id, status: 'closed', history_status: 'retained' };
      };
      return mutate(scope, 'delete', input, () => input.reviewed_result_id ? withOrderedDelivery(id, close) : close());
    });

    scoped.post('/tabs', async (req, reply) => {
      const parsed = create.safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: '无效的 agent 创建请求', fields: inputErrorFields(parsed.error) });
      const input = parsed.data, scope = readScope(req);
      if (input.direct_reply && !channelConversationForSession(scope.source.id)?.channel_id)
        return reply.code(400).send({error:'仅外部渠道派工可指定直发'});
      const action = await mutate(scope, 'create', input, async () => {
        const rejected = (reason: string) => ({ launch_status: 'rejected', initial_message_status: input.initial_message ? 'rejected' : null, reason });
        const projectId = input.project_id ?? scope.projectId;
        if (!projectId) return rejected('请选择有权操作的目标项目');
        const sameProject = scope.projectId === projectId;
        const sourceExecutionSettings = sourceExecution(scope.source);
        const { agent_id: requestedAgent, environment_id: requestedEnvironment, model_id, reasoning_effort, service_tier } = input.execution ?? {};
        const agent_id = requestedAgent ?? sourceExecutionSettings.agent_id;
        let agent;
        try { agent=getAgent(agent_id); } catch { return rejected('未知引擎'); }
        const environment = requestedEnvironment ?? (scope.projectId && agent_id === sourceExecutionSettings.agent_id
          ? scope.source.agent_environment_id || undefined : undefined);
        if (!agent.descriptor.capabilities.launch || !userCanUseToolForProject(scope.userId, projectId, 'session', agent_id))
          return rejected('项目未授权此 Agent');
        const launchPreference = model_id || reasoning_effort || service_tier ? { model_id, reasoning_effort, service_tier } : undefined;
        const project = getDb().prepare('SELECT path FROM projects WHERE id=?').get(projectId) as { path: string } | undefined;
        if (!project) return rejected('项目不可用');
        let existing;
        try {
          const createProjectTab = () => platformApi(app, scope.userId, 'POST', '/api/sessions', {
            project_id: projectId, project_path: project.path, mode: 'session', cli_type: agent_id,
            environment_id: environment,
            launch_preference: launchPreference, tab_name: input.name,
          });
          existing = sameProject
            ? await withAgentDocsCreation({id:scope.source.id,userId:scope.userId,projectId}, createProjectTab)
            : await createProjectTab();
        } catch (error) {
          if (error instanceof PlatformApiError && error.statusCode < 500) return rejected(error.message);
          throw error;
        }
        const id = existing.session.id as string;
        const state = { tab_id: id, ...(!sameProject && {project_id:projectId}), parent_tab_id: sameProject ? scope.source.id : null, launch_status: 'starting', applied_execution: null as Json | null,
          initial_message_status: input.initial_message ? 'unknown' : null };
        recordResult(scope, input.request_id, state);
        await waitForSessionLifecycle(id);
        const current = getSession(id);
        if (!current || current.status !== 'running') return state;
        state.launch_status = 'ready';
        broadcastEphemeral({ type: 'session.started', session_id: id, project_id: projectId });
        const runtime = await platformApi(app, scope.userId, 'GET', `/api/sessions/${encodeURIComponent(id)}/controls`).catch(() => null);
        state.applied_execution = { ...sourceExecution(current), model_id: runtime?.model ?? null,
          reasoning_effort: runtime?.effort ?? null, service_tier: runtime?.service_tier ?? null };
        if (launchPreference && (!runtime || runtime.model !== model_id ||
            reasoning_effort && runtime.effort !== reasoning_effort ||
            service_tier && (runtime.service_tier || 'default') !== service_tier)) {
          return { ...state, initial_message_status: input.initial_message ? 'rejected' : null, reason: '启动配置尚未确认' };
        }
        if (input.initial_message) {
          const result = await deliver(app, scope, id, input.initial_message, input.request_id, undefined, 'task', input.batch_id, input.direct_reply);
          state.initial_message_status = result.status;
          return { ...state, ...('next_action' in result && {next_action:result.next_action}), initial_message_id: 'message_id' in result ? result.message_id : undefined, initial_message_reason: 'reason' in result ? result.reason : undefined };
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

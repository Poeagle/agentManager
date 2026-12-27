import { programTimeoutHelp, scheduleValueHelp } from '../shared/schedule.js';
import {registerHistorySearch} from './history-search.js';
import {registerDiagramRoutes} from './diagrams.js';
import { platformInvocationRoute } from '../services/platform-ai/api-registry.js';
import { projectChannelInputs } from '../services/platform-ai/channel-inputs.js';
import { assertChannelReportReady, isChannelReportInput, recordChannelContinuation, recordChannelSubmission } from '../services/platform-ai/channel-session.js';
import { prepareBriefPrefix } from '../shared/conversation-brief.js';
import { engineTargets, engineTransferInfo, pendingTransferBrief } from '../services/engine-transfer.js';
import {tabArtifactDirectory} from '../services/tab-storage.js';
import {agentDocsHandoff,CHILD_AGENT_INPUT_ERROR} from '../services/agent-docs.js';
import {inspectSendGuard,checkSendGuardSubmission} from '../services/conversation-send-guard.js';
import {validateBatch,rememberBatch} from '../services/conversation-batches.js';
import {conversationQuestionReply} from '../services/conversation-question-reply.js';
import {closeAccountTransports} from '../services/agents/codex/account-transport.js';
import {startNativeCodexEngineRecovery} from '../services/agents/codex/native-engine.js';
import {canControlEnvironment,assertEnvironmentUse,canUseSessionEnvironment,watchSessionEnvironment} from '../services/agents/environment-access.js';
import {AgentSubmissionError} from '../services/agents/submission.js';
import {withTerminalInput} from '../services/agents/terminal-input.js';
import {withConversationInput} from '../services/conversation-input-queue.js';
import {observeAgentConversation} from '../services/agents/host.js';
import {readModelPreference,saveModelPreference,modelPreferenceSubmittedAt,inPlaceControlUpdate,mergeExecutionSettings} from '../services/agents/model-preferences.js';
import { providerModelMetadata as grokModelMetadata } from '../services/agents/provider-pricing.js';
import { grokCliBaseUrl, connectGrokProvider, grokProviderName, nextGrokProviderId, beginGrokLogin, previewGrokModels } from '../services/agents/codex/grok-subscription.js';
import { geminiCodeAssistBase, connectGeminiProvider, geminiProviderName, nextGeminiProviderId, beginGeminiLogin, previewGeminiModels } from '../services/agents/codex/gemini-subscription.js';
import { readAgentManagement } from '../services/agents/management-store.js';
import {agentForSession,agentDescriptors,getAgent} from '../services/agents/index.js';
import {readAgentModelCatalog} from '../services/agents/model-catalog.js';
import {sessionWorkspacePath,sessionAgentContext,sessionAgentHost,canReplaceAgentConversation,readAgentRuntime,presentAgentSession,managedKnowledgeContext} from '../services/agents/session.js';
import {nativeConversationId,sessionReadBinding} from '../services/session-identity.js';
import {rememberConversationInput,linkConversationInputs,boundConversationInputs,rememberInputSource,bindInputSourceMessage,rememberInputHandoffAccounts,prepareScheduledInputContinuation} from '../services/conversation-input-links.js';
import {FastifyPluginAsync} from 'fastify';
import {createRequire} from 'module';
const require = createRequire(import.meta.url);
const { Terminal: HeadlessTerminal } = require('@xterm/headless') as { Terminal: any };
import {waitForSessionLifecycle,isSessionActive,writeToSession,querySessionOutputSince,getSession,getSessionSnapshot} from '../services/session-manager.js';
import {RESIZE_MARKER} from '../services/session-manager.js';
import {attachExistingSession} from '../services/session-attachment.js';
import {getTracker,getOrCreateTracker} from '../services/session-state.js';
import type {SessionState} from '../services/session-state.js';
import {selectsOnly,stillAuthorizedRead,managedTabTransport,requestSessionUser,readSessionCookie,sessionCookieName,userCanUseSessionTool,userCanAccessSession,userCanReadArchivedOwnedSession,watchSessionAccess,isAdmin} from '../auth.js';
import {registerRequestConnection} from '../services/user-connections.js';
import {requirePermission,userHasPermission} from '../services/rbac.js';
import {getDb} from '../db/index.js';
import {loadRecentAgentMessages,loadRecentPromptContext,nativeConversationFile,type PromptContextSession} from '../services/prompt-context.js';
import {sessionPresenter} from '../services/session-labels.js';
import {randomUUID} from 'crypto';
import {readConversation,readEarlierContext,type ConversationMessage} from '../services/conversation-reader.js';
import {broadcastEphemeral,subscribe} from '../services/event-store.js';
import {config} from '../config.js';

import {personalQuestionRuntime} from '../services/question-attention.js';
import {decorateConversationAttachments,rememberConversationAttachments,formatConversationInput,nativeConversationInput,validateConversationAttachments,validateConversationAnswerAttachments} from '../services/conversation-attachments.js';
import {observeConversationFile} from '../services/conversation-file-stream.js';
import {ConversationRetryManager,RetrySuperseded} from '../services/conversation-retry.js';
import type {AccountHandoffReason} from '../shared/quota-handoff-progress.js';
import {canTryAnotherHandoffAccount,matchesQuotaHandoff,quotaHandoffEvent,quotaHandoffFailureMessage,readQuotaHandoffProgress,resumeQuotaFailedTurn,switchExhaustedConversation} from '../services/conversation-quota-handoff.js';
import {readActivityCommand,type ConversationActivity} from '../services/conversation-activity.js';
import {ConversationProjection} from '../services/conversation-projection.js';

import {notificationInputBoundary,settleNotificationsForInput} from '../services/notifications.js';
import {beginSessionAction, readSessionMetadataDetails, readSessionUsageIntervals, readTabUsageIntervals, updateSessionFacts, type TabUsagePageQuery} from '../services/session-statistics.js';
import { tabUsageReportQuery } from '../services/session-usage-report.js';
import {previousTabConversations} from '../services/tab-conversation-memory.js';
import {sessionRecordArchiveState} from '../services/session-record-deletion.js';
import {queryTabUsage,queryUsageReport} from '../services/usage-queries.js';


function presentConversationMessages(id:string,nativeId:string|null,messages:ConversationMessage[]) {
  return projectChannelInputs(id,nativeId,decorateConversationAttachments(id,linkConversationInputs(id,nativeId,messages)));
}

function normalizeMode(mode: string | null | undefined): 'session' | 'terminal' {
  if (mode === 'terminal') return mode;
  return 'session';
}

function normalizeCliType(cliType: string | null | undefined): string {
  return getAgent(cliType||'claude').descriptor.id;
}

function canAccessAgentSession(userId: string, sessionId: string): boolean {
  const session = getSession(sessionId);
  if (!session) return false;
  return userCanUseSessionTool(userId, sessionId, normalizeCliType(session.cli_type), normalizeMode(session.mode));
}

function canReturnSessionRead(req:import('fastify').FastifyRequest,session:NonNullable<ReturnType<typeof getSession>>){
  const current=getSession(session.id);
  return !!current && stillAuthorizedRead(req) && sessionReadBinding(current)===sessionReadBinding(session)
    && userCanUseSessionTool(req.user!.id,current.id,normalizeCliType(current.cli_type),normalizeMode(current.mode));
}

const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_QUIESCENCE = 2000;
const MAX_EXECUTE_INPUT_BYTES = 64 * 1024;
const MAX_WAIT_FOR_LENGTH = 512;
const MAX_EXECUTE_TIMEOUT = 120_000;
const MAX_EXECUTE_QUIESCENCE = 30_000;
const MAX_AGENT_MESSAGE_BYTES = 128 * 1024;
const updatingControls = new Set<string>();

interface ValidatedExecuteRequest {
  input: string;
  waitFor?: string;
  timeout: number;
  quiescenceMs: number;
  stripAnsi: boolean;
}

export function validateExecuteRequest(value: unknown): { ok: true; request: ValidatedExecuteRequest } | { ok: false; error: string } {
  if (!value || typeof value !== 'object') return { ok: false, error: 'Request body must be an object' };
  const body = value as Record<string, unknown>;
  if (typeof body.input !== 'string') return { ok: false, error: 'input is required and must be a string' };
  if (Buffer.byteLength(body.input) > MAX_EXECUTE_INPUT_BYTES) return { ok: false, error: 'input is too large' };
  if (body.waitFor !== undefined && (typeof body.waitFor !== 'string' || body.waitFor.length > MAX_WAIT_FOR_LENGTH)) {
    return { ok: false, error: `waitFor must be a literal string of at most ${MAX_WAIT_FOR_LENGTH} characters` };
  }
  const timeout = body.timeout ?? DEFAULT_TIMEOUT;
  if (!Number.isInteger(timeout) || (timeout as number) < 100 || (timeout as number) > MAX_EXECUTE_TIMEOUT) {
    return { ok: false, error: `timeout must be an integer between 100 and ${MAX_EXECUTE_TIMEOUT}` };
  }
  const quiescenceMs = body.quiescenceMs ?? DEFAULT_QUIESCENCE;
  if (!Number.isInteger(quiescenceMs) || (quiescenceMs as number) < 100 || (quiescenceMs as number) > MAX_EXECUTE_QUIESCENCE) {
    return { ok: false, error: `quiescenceMs must be an integer between 100 and ${MAX_EXECUTE_QUIESCENCE}` };
  }
  if (body.stripAnsi !== undefined && typeof body.stripAnsi !== 'boolean') {
    return { ok: false, error: 'stripAnsi must be a boolean' };
  }
  return {
    ok: true,
    request: {
      input: body.input,
      waitFor: typeof body.waitFor === 'string' && body.waitFor ? body.waitFor : undefined,
      timeout: timeout as number,
      quiescenceMs: quiescenceMs as number,
      stripAnsi: body.stripAnsi !== false,
    },
  };
}

const programApiHelp = 'Prefer platform_api:"read" for read-only reporting GET endpoints. Set platform_api:true only on a trusted standalone program or individual program step (default off). Run python3 "$AGENT_MANAGER_PLATFORM_API" call-api with JSON on stdin. The sandbox receives AGENT_MANAGER_COLLABORATION_URL and AGENT_MANAGER_COLLABORATION_SESSION for GET /apis and POST /invoke (Bearer, invoke=true JSON only). Each call checks current task owner permissions. Writes require request_id. Expires on step exit or stop. External API keys cannot delegate owner identity. ';

/**
 * The single source of truth for the supported external Agent API surface.
 * The dashboard guide and its copyable prompt both render this response.
 */
export function getAgentApiContract() {
  const notification = {type:'object',required:false,description:'定时任务渠道通知策略与接收范围 {site:never|alerts|always,channel:never|alerts|always|smart|custom|signal,content:result|status|summary,condition?:string,recipient_ids?:string[]}. custom requires a condition. signal uses program notify:true. Only authorized agent targets. Overrides legacy program notifications.'};
  const personalItemSelector = {
    scope:{type:'personal | private-platform | private-project',required:true},kind:{type:'memory | skill',required:true},
    item_id:{type:'string',required:true},project_id:{type:'string',required:false,description:'For private-project. In an agent this defaults to the source project.'},
  };
  return {
    name: 'AgentManager Agent API',
    version:'6.2.5',
    updatedAt:'2026-12-27',
    scope: 'Supported external automation API for authentication, project discovery and management, project tasks, diagram rendering, session lifecycle/control, scheduled tasks, agent quota and account usage reads, and configured prompt enhancement. Other internal dashboard, administration, filesystem, Git, settings, and UI-state routes are outside this contract.',
    description: 'Authenticated automation API for permitted projects in Agents, project tasks, sessions, scheduled tasks, and configured prompt enhancement. Each independently managed project or Channels entry is an agent. A superAgent coordinates work. Published fields such as source_tab_id and tab_id identify these agents. This response supplies the dashboard guide and copyable prompt.',
    authentication: {
      type: 'HttpOnly session cookie or scoped API Key',
      cookieName: sessionCookieName(),
      loginEndpoint: '/api/auth/login',
      capabilitiesEndpoint: '/api/agent/capabilities',
      login: 'Use a platform API Key for supported HTTP routes, or POST /api/auth/login with { username, password } and store the returned cookie privately. Omit keep_user_id in automation. Only the browser account picker uses it to retain another login.',
      usage: 'For supported HTTP routes send Authorization: Bearer <API Key> or the session cookie. WebSocket handshakes require a browser session cookie; API Keys do not support WebSocket access.',
      tabCollaboration: 'Agent Docs routes require the agent credential delivered privately to a platform-launched Agent. The skill client applies it automatically. The platform resolves the agent creator and project on each request.',
      errors: { 401: 'Missing, expired, or invalid login session.' },
      security: 'Keep API Keys, passwords and cookies in a private credential store. API Key grants and the account’s current permissions are both checked for each request.',
    },
    authorization: {
      platform: 'Platform functions use RBAC role grants. Agent API reads require agent_api read; mutations require agent_api write. Project, agent and Agent environment permissions are checked separately.',
      channels: 'Agent API permissions cover channel conversations. The Channels browser connection settings use the separate channels write grant for personal provider connections. Shared connections and custom outbound gateways require platform settings and role-management write grants.',
      projects: 'GET /api/projects returns visible projects plus tool_access. Project instance levels are read, write and delete. The project level caps any direct agent grant; session and terminal creation remain separate flags.',
      sessions: 'An agent creator with project write access may also delete their own agent; project read access makes it read-only. A direct agent grant gives read, write or delete within the project ceiling. Unshared peer agents remain private. Agent grants do not confer account control or project-wide access. Administrators can monitor and interact with permitted sessions, but DELETE /api/sessions/:id may kill only their own session.',
      conversationArchive: 'Browser POST conversation/search returns excerpts or an archive window. Only the signed-in user can search across accessible agents and projects. GET /api/sessions/:id/conversation/archive is browser-only for the signed-in agent owner. A final row may include statistics.conclusion for that answer. Compact rows may include before_window and after_window in tokens. Boundary usage covers the whole segment. Agents can only query their own public archive through history.',
      scheduledTasks: 'Scheduled tasks, their run history, and existing-session targets are always restricted to the logged-in user.',
      promptEnhancer: 'Prompt enhancement can target only an agent created by the logged-in user. Its LLM configuration and API key require platform settings write permission and are never exposed by this API.',
      createSession: 'The project must already be registered. Supply project_id and its matching project_path; project_path alone is resolved only when it exactly matches a registered project. Codex Engine access is checked against the current user, including per-user overrides.',
    },
    critical: [
      'AUTHENTICATE before reading capabilities or calling any other protected endpoint.',
      'ALWAYS read GET /api/agent/capabilities after authentication before creating or controlling sessions.',
      'NEVER read PTY output directly, scrape temp files, or parse raw terminal data.',
      'Use GET /api/sessions/:id/display for read-only monitoring and POST /api/sessions/:id/execute only when sending input.',
      'The display and execute response "output" fields contain clean rendered text — trust them.',
      'Use the state embedded in GET /api/sessions/:id/display (or GET /state) to check prompt type and choices before responding.',
      'The state "choices" array gives you exact option text for choice prompts — use it.',
      'DELETE /api/sessions/:id can kill an agent shared with write access; administrators may kill only their own sessions through this endpoint.',
      'Scheduled tasks can target only the logged-in user\'s open agents or create a permitted new agent.',
      'Prompt enhancement operates only on a supplied draft and never reads native terminal input or another user\'s agent.',
    ],
    quickstart: [
      '1. Authenticate HTTP requests with a scoped API Key or POST /api/auth/login and persist the returned cookie securely',
      '2. GET /api/agent/capabilities — read this current contract',
      '3. GET /api/projects — select a visible project whose tool_access permits the desired mode and CLI',
      '4. POST /api/sessions — create a permitted session (returns session id)',
      '5. GET /api/sessions/:id/display — poll for rendered output + state (single call, cursor-based)',
      '6. POST /api/sessions/:id/execute — send input only when needed and receive clean rendered output',
      '7. Repeat 5-6 until done. Use ?since=cursor from the display response for incremental updates.',
    ],
    stateMachine: {
      states: {
        busy: 'Session is producing output. POST input can submit a follow-up immediately; the CLI controls how it handles the new message.',
        idle: 'No output for 2s and no prompt detected. Safe to send input.',
        waiting_for_input: 'A prompt was detected. Check promptType and choices for what is expected.',
      },
      transitions: [
        { from: 'busy', to: 'idle', trigger: 'No PTY output for quiescenceMs (default 2000ms) and no prompt pattern detected' },
        { from: 'busy', to: 'waiting_for_input', trigger: 'No PTY output for quiescenceMs and a prompt pattern was detected in output tail' },
        { from: 'idle', to: 'busy', trigger: 'New PTY output received' },
        { from: 'waiting_for_input', to: 'busy', trigger: 'New PTY output received (typically after input is sent)' },
      ],
    },
    promptTypes: {
      choice: 'Numbered option list (e.g. "1. Option A\\n2. Option B"). Respond with the number.',
      confirmation: 'Yes/No prompt (e.g. "(Y/n)"). Respond with y or n.',
      text: 'Free-form text prompt (trailing "> " or "? "). Respond with text.',
    },
    endpoints: [
      {
        category: 'Authentication',
        method: 'POST',
        path: '/api/auth/login', resource: 'account', operations: ['login'],
        public: true,
        description: `Authenticate and set the HttpOnly ${sessionCookieName()} cookie. Use a cookie-capable client and keep the returned cookie private.`,
        request: {
          username: { type: 'string', required: true },
          password: { type: 'string', required: true },
          keep_user_id: { type: 'string', required: false, description: 'Browser only. Explicitly retain the matching current user for account switching on this device.' },
        },
        response: { user: 'Authenticated user (password hash omitted)', setCookie: `${sessionCookieName()} (HttpOnly; SameSite=Lax)` },
        errors: { 400: 'Missing username/password', 401: 'Invalid username or password', 403: 'Current session changed', 409: 'Duplicate user or account limit' },
      },
      {
        category: 'Authentication',
        method: 'GET',
        path: '/api/agent/capabilities', resource: 'api', operations: ['contract'],
        description: 'Read the current contract or list registered agents with view=agents.',
        request:{view:{type:'agents',required:false,description:'Return only registered agent descriptors.'}},
        response: { contract: 'The JSON object represented by this response.' },
      },
      {
        category: 'Projects',
        method: 'GET',
        path: '/api/projects', resource: 'project', operations: ['list'],
        keywords: ['查找项目', '项目列表', '列出项目', '可访问项目'],
        description: 'List projects visible to the authenticated user. Each project includes tool_access flags: can_session, can_terminal, and session_clients.',
        response: { projects: 'Project[] with tool_access' },
      },
      {
        category: 'Projects',
        method: 'GET',
        path: '/api/projects/:id', resource: 'project', operations: ['read'],
        description: 'Read one visible registered project.',
        response: { project: 'Project' },
        errors: { 404: 'Project not found or not visible' },
      },
      {
        category: 'Projects',
        method: 'POST',
        path: '/api/projects', resource: 'project', operations: ['create'],
        keywords: ['添加项目', '注册项目', '创建项目'],
        description: 'Register an existing project directory. Requires the projects_create write role grant. Use project knowledge to save reusable project guidance.',
        request: {
          name: { type: 'string', required: true },
          path: { type: 'string', required: true, description: 'Existing directory path.' },
          description: { type: 'string', required: false },
        },
        errors: { 400: 'Invalid name/path or a retired project prompt field', 403: 'Administrator only', 409: 'Path is already registered' },
      },
      {
        category: 'Projects',
        method: 'PATCH',
        path: '/api/projects/:id', resource: 'project', operations: ['update'],
        description: 'Update name, description or color. Requires project write level. Use project knowledge to save reusable project guidance.',
        errors: { 400: 'No changes or a retired project prompt field', 404: 'Project not found or not writable' },
      },
      {
        category: 'Projects',
        method: 'DELETE',
        path: '/api/projects/:id', resource: 'project', operations: ['delete'],
        description: 'Stop its active sessions and remove the project registration. Requires project delete level; session history is retained.',
      },
      { category:'Projects',method:'GET',path:'/api/projects/:id/access', resource: 'project', operations: ['access'],description:'List project user grants and available Agent clients. Project owner, administrator or project_access reader only.' },
      { category:'Projects',method:'PUT',path:'/api/projects/:id/access/:userId', resource: 'project', operations: ['grant'],description:'Grant a user read, write or delete access to one project. Owner, administrator or project_access writer only. Read-only grants cannot create sessions or terminals.',
        request:{access_level:{type:'read | write | delete | null',required:false},can_session:{type:'boolean',required:true},can_terminal:{type:'boolean',required:true},session_clients:{type:'string[]',required:true}} },
      { category:'Projects',method:'DELETE',path:'/api/projects/:id/access/:userId', resource: 'project', operations: ['revoke'],description:'Revoke one project grant. Owner, administrator or project_access writer only.' },
      {
        category: 'Sessions',
        method: 'GET',
        path: '/api/sessions', resource: 'session', operations: ['list'],
        keywords: ['列出会话', '会话列表', '查找运行中的会话', '项目会话用量', '各标签页 Token 用量'],
        description: 'List visible sessions. status filters persisted lifecycle, and the default full view includes agent_runtime.state when available. Use that field for current Agent execution. Session records with a dashboard deletion request may include record_deletion: pending or failed. tab_closed=true means a permanent close was accepted and the record is only tracking cleanup. When known and visible to the caller, agent_account_label is the configured name of the bound Agent account or provider. stop_reason=memory_pressure identifies a session paused by automatic memory cleanup.',
        request: {
          status: { type: 'string', required: false, description: 'Filter by persisted session lifecycle status.' },
          project_id: { type: 'string', required: false, description: 'Filter by project.' },
          include_usage: { type: '1', required: false, description: 'Return each visible record’s saved Token totals, estimated cost, model requests and tool calls. Includes the agent’s current and retained native bindings, excluding inherited duplicate requests, consistent with the agent usage report.' },
          session_id: { type: 'string', required: false, description: 'Read at most one accessible session, including a directly shared agent. Intersects with status and project_id, and ignores the default recent-history limit.' },
          view: { type: 'summary | workspace | full', required: false, default: 'full', description: 'Summary returns stored identity, status and metadata. Use project_id with summary to include all visible older and shared agents in that project. Workspace adds an available runtime observation without waiting and starts runtime observation for a scoped project. Full reads live status and previews.' },
        },
        response: { sessions: 'Session[]. can_recover_on_open is true when the saved conversation supports automatic reconnect. With include_usage=1, platform_only_deletion=true marks an ended personal record whose provider was removed. Its native files are preserved on confirmed platform-only deletion. recorded_usage holds tokens, cost, optional costs for multiple currencies, requests, tool_calls, tool_rounds, complete, coverage and reasons, or null when no usage is recorded.', view: 'Present when a lightweight summary or workspace view is requested.' },
        errors: { 400: 'Invalid view, session ID or include_usage flag', 401: 'Authentication required' },
      },
      {
        category: 'Sessions',
        method: 'GET',
        path: '/api/sessions/:id', resource: 'session', operations: ['read'],
        description: 'Read one owned or directly shared session. my_access_level reports effective access. Reviewed recipient sessions include shared_history and can_manage_access=false. agent.sessionHost describes the effective host. Optional record_deletion, tab_closed, agent_account_label and stop_reason follow session list rules.',
        response: { session: 'Session' },
        errors: { 404: 'Session not found or not visible' },
      },
      {category:'Sessions',method:'GET',path:'/api/sessions/:id/share-links', resource: 'share_link', operations: ['list'],keywords:['查看有效共享链接','管理 agent 分享链接','list agent share links'],description:'List active links, creation and expiration times, and available share actions. Requires the agent creator or administrator and current agent read access. Link secrets are returned only at creation.',response:{links:'Array of {id, permission, created_at, expires_at}',can_create:'Current user may create links',can_revoke:'Current user may revoke links',can_ask:'Agent supports question links'}},
      {category:'Sessions',method:'POST',path:'/api/sessions/:id/share-links', resource: 'share_link', operations: ['create'],keywords:['生成 agent 共享链接','创建只读链接','创建可提问链接','create agent share link'],description:'Create a time-limited bearer link scoped to the current conversation agent. Requires the creator or administrator with agent write access. Private agents require reviewed per-user grants. Recipient copies cannot be reshared. Only the creation response includes the link. Save the response as a private file.',request:{permission:{type:'read | ask',required:true,description:'Read the conversation and its attachments, with optional text questions'},expires_at:{type:'number',required:true,description:'Future UTC Unix timestamp in milliseconds, within 30 days'}},response:{link:'{id, permission, created_at, expires_at, share_path}'}},
      {category:'Sessions',method:'DELETE',path:'/api/sessions/:id/share-links/:linkId', resource: 'share_link', operations: ['revoke'],keywords:['撤销共享链接','回收 agent 链接','revoke agent share link'],description:'Revoke a link by ID. Requires the creator or administrator with agent write access. Repeated revocation is safe.',response:{ok:'true'}},
      {category:'Sessions',method:'GET',path:'/api/sessions/:id/access', resource: 'agent', operations: ['access'],keywords:['查看 agent 授权','agent 共享成员','只读 可编辑 可删除'],description:'List direct grants, effective levels, grantors and eligible members. requires_review marks private agents. Each reviewed grant includes shared_session_id.',response:{grants:'Agent grants',users:'Eligible members',requires_review:'boolean'}},
      {category:'Sessions',method:'PUT',path:'/api/sessions/:id/access/:userId', resource: 'agent', operations: ['grant'],keywords:['agent 授权','分享 agent 给他人','给用户授权 agent','只读 可编辑 可删除','agent 权限级别','分享有个人记忆的 agent'],
        description:'Share with an eligible project member. Project access caps the grant. For requires_review only the creator can share approved text into a separate recipient-bound conversation. No original attachments, private knowledge or native context are included. Delete applies only to the recipient copy.',
        request:{level:{type:'read | write | delete',required:true},shared_history:{type:'string',required:false,description:'Creator-approved text (1–32000 characters). Required for the first reviewed grant. Omit for level changes. Revoke before replacing the text.'}},
        response:{ok:'true',shared_session_id:'Recipient session ID for reviewed grants'},errors:{409:'Review required or existing scope changed',403:'Missing project or Engine access'}},
      {category:'Sessions',method:'DELETE',path:'/api/sessions/:id/access/:userId', resource: 'agent', operations: ['revoke'],keywords:['撤销 agent 授权','取消分享 agent','收回用户 agent 权限'],description:'Revoke one direct agent grant. Requires the creator or administrator with agent write access. Active agent sockets close when access is lost.'},
      {
        category: 'Session control', method:'GET', path:'/api/sessions/:id/engine-models', resource: 'session', operations: ['models'],
        keywords:['跨 Engine 目标模型','引擎账号可用模型'],
        description:'List target models for an authorized engine_targets entry from session controls. Requires the administrator owner of a writable agent.',
        request:{agent_id:{type:'string',required:true},environment_id:{type:'string',required:true}},
        response:{models:'Array of model_id, reasoning_efforts and optional default_reasoning_effort'},
      },
      {
        category:'Session control', method:'POST', path:'/api/sessions/:id/move-project', resource: 'session', operations: ['move_project'],
        keywords:['跨项目移动 agent','移动到项目','迁移会话','批量移动 agent','move agent to another project'],
        description:'Move one idle project agent to another project with a brief handoff. Requires administrator owner, source write and target creation rights. Keeps agent ID, public archive and tab files. Changes workspace and project tools. Rejects shared, linked, scheduled or busy agents. Process batches sequentially with separate request IDs.',
        request:{source_project_id:{type:'string',required:true},target_project_id:{type:'string',required:true},expected_native_id:{type:'string',required:true}},
        response:{session:'Moved agent with target project and fresh native identity',history_id:'Source cleanup record',previous_conversation_deletion:'pending or failed',warning:'Optional cleanup warning'},
        errors:{400:'Missing or invalid parameters',403:'Access denied',404:'Session unavailable',409:'Busy, linked, stale or failed move',503:'Unknown result. Verify project and native binding before retrying.'},
      },
      {
        category:'Session control', method:'POST', path:'/api/sessions/:id/engine', resource: 'session', operations: ['switch_engine'],
        keywords:['切换 Engine','跨引擎切换','Codex 切换 Claude Code','Claude 共享 Codex Provider','Grok 订阅切换 Engine','完整迁移','简要迁移','空白切换'],
        description:'Switch an idle agent between Codex and Claude Code. Administrator owner, write access and target account usage authorization required. Read controls.engine_targets then engine-models. Claude targets include authorized shared Codex Providers. Verify the selected environment against session.agent_environment_id and check controls.provider and controls.model after switching. Keeps the tab and sends no draft. Full retains the source. Brief and empty archive and delete the old conversation. Full imports up to 256 KiB of public history, brief imports up to five turns, empty starts fresh.',
        request:{expected_agent_id:{type:'string',required:true},expected_native_id:{type:'string',required:true},agent_id:{type:'string',required:true},environment_id:{type:'string',required:true},model_id:{type:'string',required:true},reasoning_effort:{type:'string',required:false},mode:{type:'full | brief | empty',required:true}},
        response:{session:'Updated agent and native binding',history_id:'Source record ID',previous_conversation_deletion:'brief or empty: pending or failed. Retry failed cleanup by history_id.',warning:'Optional recovery warning'},
        errors:{400:'Invalid selection',403:'Access denied',404:'Session unavailable',409:'Busy, stale source or startup failed',503:'Unknown result. Read current controls before retrying.'},
      },
      {
        category: 'Sessions', method: 'GET', path: '/api/sessions/:id/controls', resource: 'session', operations: ['controls'],
        keywords: ['上下文占用', '上下文窗口', 'Claude Code 上下文', 'context usage'],
        description: 'Read the accessible session model, runtime controls and available models. Optional ?refresh=true refreshes native data. Model metadata can include release_date, context_window, official_context_window, input_modalities, reference_credits, official api_pricing and separately available provider_pricing. A manually configured provider_multiplier applies to the official tariff fallback.',
        response: {usage:'Nullable token counters. Divide last.total_tokens by window for context occupancy when both are known. Claude uses the configured Provider window or the selected model capacity.',
          provider:'Current Provider ID when known. Claude shared Codex Providers use _codex_<source-id>.',model:'Current model ID when known.',
          engine_targets:'Authorized alternative engines with id, label and environments[{id,name}]',engine_transfer:'Optional source_label, mode and history_bytes for the current binding',models: 'AgentModel[]; optional api_pricing and provider_pricing include currency, source, and prices per million Tokens for each documented band. api_pricing.reference_only identifies an official reference tariff for a subscription or gateway. api_pricing.provider_multiplier is the manual multiplier for the official tariff fallback.'},
        errors: { 400: 'Invalid refresh flag', 404: 'Session not found or not accessible', 409: 'Session has no native identity' },
      },
      {
        category: 'Sessions', method: 'PUT', path: '/api/sessions/:id/controls', resource: 'session', operations: ['update_controls'],
        description: 'Update model parameters for a session with tab write access using its current account or Provider engine catalog. An account catalog can advertise a Provider without a separately configured engine. Send a full preference, JSON null to clear a pending preference, or a partial execution object with both expected identities to change subsequent model requests in place. An unloaded supported session can save a preference for recovery.',
        request: { model: {type:'string',required:false,description:'Required with effort for a full preference.'}, effort: {type:'string',required:false,description:'Required with model for a full preference.'}, provider: {type:'string',required:false}, service_tier: {type:'string',required:false},
          execution: {type:'object',required:false,description:'Partial edit with model_id, reasoning_effort and/or service_tier.'},
          expected_native_id:{type:'string',required:false,description:'Required with execution.'},
          expected_environment_id:{type:'string',required:false,description:'Required with execution. Use native for an implicit binding.'} },
        errors: { 400: 'Unsupported model or parameters', 403: 'Session or Engine not permitted', 409: 'Session or model service cannot be changed', 422: 'Requested control is unsupported', 503: 'Native update not confirmed' },
      },
      {
        category: 'Sessions', method: 'GET', path: '/api/sessions/:id/tab-usage', resource: 'session', operations: ['usage'],
        keywords: ['子代理用量','原生子 Agent 用量','agent 累计用量'],
        description: 'Read recorded usage for this agent and its descendant agents across native conversations, including new requests from verified native children in the same Engine. Transferred historical receipts are counted once. Estimates preserve their original units and pricing basis.',
        response: {usage:'{total_tokens: number | null, costs: AgentCostEstimate[], complete: boolean} | null'},
        errors: {404:'Session not found or not accessible',503:'Usage query temporarily unavailable'},
      },
      {
        category: 'Sessions', method: 'GET', path: '/api/sessions/:id/conversation/brief', resource: 'conversation', operations: ['brief'],
        keywords: ['整理简要压缩上下文', '准备简要历史', 'prepare brief conversation history'],
        description: 'Agent credentials are limited to their own conversation. Prepare the recent conversation excerpt for brief compaction in a single read. Before the first linked input after an Engine switch, include transferred history even when only startup context is present. Does not send input or change the session.',
        request: {
          expected_native_id: { type: 'string', required: true, description: 'Current native conversation ID from session details.' },
          draft_bytes: { type: 'integer', required: true, description: 'UTF-8 length of the draft, from 0 to 65536 bytes. The server does not need the draft itself.' },
        },
        response: { prefix: 'The prepared brief context prefix. The caller can append the current draft and shift attachment offsets by the prefix length.' },
        errors: { 400: 'Invalid parameters', 404: 'Session not found or not accessible', 409: 'History unavailable or native binding changed' },
      },
      {
        category: 'Sessions', method: 'GET', path: '/api/sessions/:id/conversation/metadata', resource: 'conversation', operations: ['metadata'],
        description: 'Read verified session totals, model and speed totals, lifecycle records and decreases in recorded cached input tokens. Optional extra_cost gives the signed net change in uncached input, cache reads and cache writes, using the current request tariff. Pass event_before or cache_before from next_event or next_cache_drop for earlier records. The status and reasons report missing or pending evidence. Credits are request-based estimates.',
        response: {metadata:'SessionMetadataDetails | null'},
        errors: {400:'Invalid cursor',404:'Session not found or not accessible'},
      },
      {
        category: 'Sessions', method: 'GET', path: '/api/sessions/:id/conversation/usage-intervals', resource: 'conversation', operations: ['usage_intervals'],
        keywords: ['逐区间用量', 'agent 完整生命周期', '查看新开或简要压缩前的用量', 'agent lifetime interval usage'],
        description: 'Read recorded usage in newest-first order within each conversation. Set scope=tab for the current and retained conversations of this same agent, including after reload, starting fresh or brief compaction. The agent scope is limited to the accessible agent and uses its own persisted usage projections. The default scope is the current native conversation. A root row with kind=final is the round total between Final boundaries. Expanding that row returns the reply itself as kind=item with phase=final, alongside its Progress groups. Pass an expandable row id as parent and next_before as before for the next page at that level. Each row carries its own usage and coverage. Progress time uses its latest recorded request, falling back to a known segment boundary.',
        request: {
          scope:{type:'string',required:false,description:'Use scope=tab to include previous native bindings of this agent. Omit for the current conversation.'},
          parent:{type:'string',required:false,description:'Expandable row id from the same scope.'},
          before:{type:'string',required:false,description:'Opaque next_before from the same scope and level.'},
        },
        response: {intervals:'SessionUsageIntervalPage | null. A historical open row has historical=true and includes its last known timestamp if available.'},
        errors: {400:'Invalid scope, parent or cursor',404:'Session or interval source not found or not accessible'},
      },
      {
        category: 'Sessions', method: 'GET', path: '/api/sessions/:id/conversation/usage-report', resource: 'conversation', operations: ['usage_report'],
        keywords: ['agent 累计按模型用量', '多维度用量统计', '逐区间排序筛选', 'agent lifetime usage report'],
        description: 'Analyze stored usage across the current and retained conversations of one accessible agent. Access is checked again before returning. A 503 indicates temporary unavailability. Group native request receipts by local period, model or speed. The models view returns flat lifetime model and speed totals. Interval view sorts and filters Final or open rows across bindings and retains the Final, Progress and Item hierarchy. Copied request receipts marked inherited are excluded from request aggregates.',
        request: { query: {type:'JSON-encoded query parameter',required:true,description:
          'view: interval, hour, day, week, month, total, model, speed, or models. Optional timezone (IANA, default UTC), inclusive from/to (YYYY-MM-DD), sort {key,direction:asc|desc}, filters {column:{text?,min?,max?,missing?}}, and offset from next_offset. Columns: label, detail, input, cached, uncached, hit, reasoning, output, total, round, call, cost. Numeric filters apply to root rows. Group label text matches request dimensions before aggregation. Sort applies at each level. Expand using a row’s group array for aggregate views or parent=id for interval view.'} },
        response: {report:'{ rows: UsageReportRow[], next_offset: number | null } | null. Each row has usage coverage and an optional cost breakdown for uncached input, cached input, output, and reasoning. Credits including their breakdown are converted to USD equivalent in grouped views. Mixed currencies are listed separately with their own breakdowns.'},
        errors: {400:'Invalid usage report query',404:'Session or interval source not found or not accessible',503:'Report reader temporarily unavailable. Retry the same read later.'},
      },
      {
        category: 'Sessions',
        method: 'POST',
        path: '/api/sessions', resource: 'session', operations: ['create'],
        description: 'Create a session in a registered project using a mode and CLI permitted by the authenticated user. Managed conversations start on the server and return once their native thread is ready. Sessions that require a terminal wait for its connection.',
        request: {
          project_id: { type: 'string', required: false, recommended: true, description: 'ID returned by GET /api/projects.' },
          project_path: { type: 'string', required: true, description: 'Must match the registered project path.' },
          tab_name: {type:'string',required:false,description:'Initial visible name for an agent.'},
          allow_private_knowledge: {type:'boolean',required:false,default:true,description:'Set false for a shareable agent that skips personal memory and Skills.'},
          launch_preference: {type:'object',required:false,description:'Optional model_id, reasoning_effort and service_tier. Validated by the selected Agent and environment before launch.'},
          background_start: {type:'boolean',required:false,default:false,description:'For an empty Session, accept managed startup with HTTP 202 and a launching session. Follow up by session.id until running or failed. Leave false when sending initial input.'},
          task: { type: 'string', required: false, description: 'Optional initial message for Session mode. Omit or leave blank to open an idle session without sending input; ignored for terminal mode.' },
          mode: { type: 'session | terminal', required: false, default: 'session' },
          cli_type: { type:'registered Agent ID', required: false, default: 'claude', description: 'Used by Session mode.' },
          environment_id: { type:'string', required:false, description:'Authorized Codex Engine ID for a new Codex session. If omitted, the default native environment must be authorized.' },
        },
        response: { ok: 'true', session: 'Created session with its effective agent.sessionHost, native identity when ready, and optional agent_account_label. A managed host can declare terminal.onDemand for an optional browser client. Use session.id for control endpoints.' },
        errors: { 400: 'Missing required fields', 401: 'Not authenticated', 403: 'Project or requested tool combination is not permitted', 429: 'Active agent limit reached' },
      },
      {
        category: 'Sessions',
        method: 'DELETE',
        path: '/api/sessions/:id', resource: 'session', operations: ['delete'],
        description: 'Kill a running session with effective agent write access. Administrators cannot kill another user\'s session through this endpoint. Pass close_tab=true in the query to close the agent and keep its history. Closing requires pausing every enabled scheduled task targeting the agent.',
        keywords: ['停止并保留会话历史', '定时任务阻止保留历史的关闭', 'stop agent and retain history'],
        response: { ok: 'true' },
        errors: { 400: 'Invalid close_tab value', 404: 'Session is not writable by the logged-in user or is not running',
          409: 'scheduled_tasks_enabled: Pause all enabled tasks targeting the agent before closing it.' },
      },
      {
        category: 'Sessions',
        method: 'DELETE',
        path: '/api/sessions/:id/record', resource: 'session', operations: ['delete_record'],
        keywords: ['一键关闭并永久删除 agent', '永久关闭 agent', 'delete project agent'],
        description: 'With close_tab=true, a browser user with effective agent delete permission permanently closes a project agent. Acceptance immediately revokes its schedules and share links; background cleanup stops the session and preserves usage before deleting tab-owned data. Use stop and background for the existing history cleanup modes, which require pausing enabled schedules.',
        request: {
          close_tab: { type: 'boolean', required: false, description: 'Use true by itself to queue closure before stopping the session. Requires a browser login.' },
          stop: { type: 'boolean', required: false, description: 'Stop the session first during history cleanup.' },
          background: { type: 'boolean', required: false, description: 'Schedule history cleanup after the session stops. Requires stop=true.' },
        },
        response: { ok: 'true', accepted: 'true for HTTP 202; cleanup continues in the background' },
        errors: { 400:'Invalid query combination',403:'Browser login or agent permission required',404:'Session missing or inaccessible',409:'History cleanup blocked',503:'Queue full or session stop unavailable' },
      },
      {
        category: 'Sessions',
        method: 'POST',
        path: '/api/sessions/:id/resume', resource: 'session', operations: ['resume'],
        keywords: ['恢复会话', '启动共享对话', '重连原生线程', 'Codex 换号后恢复', 'resume saved conversation'],
        description: 'Requires agent write and permission to use its bound Engine. Reconnect to the exact saved conversation and preserve the agent id. If the thread is already running on that Engine, attach to it without interrupting or submitting a turn. Conflicting native writers are left alone.',
        request: {
          initial_input:{type:'string',required:false,description:'First message (1–32000 characters) for an isolated share without a native thread. Starts a fresh recipient-owned conversation with the reviewed excerpt. A second start returns 409.'},
          automatic: {type:'boolean',required:false,description:'Reconnect on open when the session advertises can_recover_on_open. A manually stopped session needs explicit resume.'},
          expected_native_id: {type:'string',required:false,description:'Required for automatic reconnect. Use the native session id from the current agent record.'},
        },
        response: { ok: 'true', session: 'Resumed Session with the same native identity' },
        errors: { 404:'Session missing or not visible',403:'Agent write or Engine use denied',409:'Recovery conflicted, failed or requires explicit resume',503:'Temporary Engine outage during automatic reconnect' },
      },
      {
        category: 'Sessions',
        method: 'POST',
        path: '/api/sessions/:id/reload', resource: 'session', operations: ['reload'],
        keywords: ['重载 agent', '旧终端切换为对话', '加载平台信息', 'reload agent'],
        description: 'Reload the current agent. For a bound legacy terminal, the owner with project conversation permission can convert the same agent to a conversation and load platform tools. History and attachments are retained. If a legacy turn is still running, conversion waits for it to finish.',
        request: { when_idle: {type:'boolean',required:false,description:'Schedule reload for an idle turn boundary.'} },
        response: { ok:'true',session:'Current Session',scheduled:'true on HTTP 202 when reload was deferred' },
        errors: { 403:'Missing write access or Engine permission',404:'Session missing or not accessible',409:'Reload could not be completed or scheduled' },
      },
      {
        category: 'Session control',
        method: 'GET',
        path: '/api/sessions/:id/agent-messages', resource: 'session', operations: ['messages'],
        description: 'Agent credentials are limited to their own conversation. Read recent public user/assistant messages, including progress commentary and final replies, from this exact agent native conversation. Excludes tool calls, tool results and reasoning; terminal agents with a bound agent are supported.',
        errors: {404:'Session inaccessible or binding changed',503:'History temporarily unavailable'},
        response: { messages: 'Array<{role,phase,text,timestamp}>; empty when native history is unavailable.', available: 'boolean', tab_name: 'Dashboard agent name', project_name: 'Project name' },
      },
      {
        category: 'Session control',
        method: 'GET',
        path: '/api/sessions/:id/completed-turn', resource: 'session', operations: ['completed_turn'],
        description: 'Agent credentials are limited to their own conversation. Read the latest completed native user/final-answer pair for this exact session. A completed turn is not independent proof that all business acceptance criteria passed.',
        errors: {404:'Session inaccessible or binding changed',503:'History temporarily unavailable'},
        response: { turns: 'Array<{user: string, assistant: string}>; empty when native history is unavailable or the turn has not completed.' },
      },
      {
        category: 'Session control',
        method: 'GET',
        path: '/api/sessions/:id/display', resource: 'session', operations: ['display'],
        description: 'Rendered terminal output + inline state for polling. Returns clean text (no ANSI), with cursor-based incremental fetching. No side effects — safe for periodic polling.',
        request: {
          lines: { type: 'number', required: false, default: 50, description: 'Max lines of rendered terminal text to return (from the end). Max 5000.' },
          since: { type: 'number', required: false, description: 'Cursor value from a previous response for incremental replay. Ended sessions may return their archived final snapshot; check outputSource and replace, rather than append, snapshot output.' },
          cols: { type: 'number', required: false, default: 120, description: 'Terminal column width for rendering.' },
          rows: { type: 'number', required: false, default: 40, description: 'Terminal row height for rendering.' },
        },
        response: {
          sessionId: 'string',
          tab_name: 'string — actual dashboard label when available',
          project_name: 'string',
          observed_at: 'ISO timestamp of this read',
          last_activity_at: 'ISO timestamp | null — activity is not proof of task progress',
          processState: 'busy | idle | waiting_for_input',
          promptType: 'choice | confirmation | text | null',
          choices: 'string[] | null',
          output: 'string — last N lines of clean rendered terminal text',
          outputSource: 'replay | snapshot — snapshot is the archived final screen after replay was removed; it may repeat even with since',
          cursor: 'number | null — pass back as ?since= for incremental polling',
          cursorReset: 'boolean — true only when retained replay proves the cursor moved backwards; resync without since. Empty polls preserve the supplied cursor.',
          truncated: 'boolean — true if output was trimmed or more data exists',
        },
      },
      {
        category:'Diagrams', method:'POST', path:'/api/diagrams/render', resource: 'diagram', operations: ['render'],
        keywords:['图表渲染','渲染图表','Markdown 表格转图片','柱状图 饼图','Mermaid 高清 PNG','SVG 导出','render diagram'],
        description:'Render one Mermaid diagram, safe SVG or Markdown table with the chat layout. Requires agent_api, files and file_transfer write. Submit sequentially. Download immediately with call-transport.',
        request:{
          type:{type:'mermaid | svg | table',required:true,description:'One item, without a code fence'},
          content:{type:'string',required:true,description:'Up to 12000 UTF-16 units for Mermaid, 65536 otherwise. No external resources, files or mixed documents.'},
          theme:{type:'light | dark',required:false,description:'Default light'},
          width:{type:'integer',required:false,description:'Container width in CSS pixels, 280–1600, default 860. Wide tables expand to fit.'},
          scale:{type:'integer',required:false,description:'PNG scale 1–3, default 2'},
        },
        response:{items:'[{index:0,type,width,height,png,svg?}] Actual PNG pixels, png and optional safe svg are call-transport requests with endpoint_id and path_params.',expires_at:'Unix milliseconds, five minutes in this server process',theme:'light | dark',container_width:'CSS pixels',scale:'number'},
        errors:{400:'Invalid field',422:'Invalid or unsafe content, size limit or 12s render timeout',429:'Busy or temporary storage full',503:'Renderer unavailable'},
      },
      {
        category:'Diagrams', method:'GET', path:'/api/diagrams/render/:id/:format', resource: 'diagram', operations: ['download'],
        keywords:['下载图表','下载渲染结果','download rendered diagram'],
        description:'Download temporary diagram bytes using the exact png or svg request from POST /api/diagrams/render. The same platform user needs agent_api, files and file_transfer read.',
        response:{body:'image/png or image/svg+xml attachment'},errors:{404:'Missing, expired, unavailable format or another owner'},
      },
      {
        category: 'Files', method: 'POST', path: '/api/files/upload-directory', resource: 'file', operations: ['upload_directory'],
        description: 'Create or resolve a central platform upload directory for an authorized project path. Never writes to the project or a Git working tree.',
        request: {path:{type:'string',required:true,description:'Authorized project directory or its central upload directory'},relative_path:{type:'string',required:false,description:'Safe relative subdirectory; defaults to empty'}},
        response: {ok:'boolean',path:'string — central platform directory; use with /api/files/upload'},
      },
      {
        category: 'Files', method: 'POST', path: '/api/files/upload', resource: 'file', operations: ['upload'],
        description: 'Upload raw application/octet-stream bytes (maximum 500 MiB). Query path selects an authorized project directory; the server maps it to central platform storage. Existing central files are never overwritten; project files are never changed.',
        response: {ok:'boolean',path:'string — actual central file path',size:'number — bytes'},
      },
      {
        category: 'Session control',
        method: 'POST',
        path: '/api/sessions/:id/cancel', resource: 'session', operations: ['cancel'],
        description: 'Cancel a pending execute wait. This does not interrupt the underlying CLI process or send Ctrl-C. Returns { ok: true } if one was cancelled, { ok: false } if none was pending.',
      },
      {
        category: 'Session control',
        method: 'GET',
        path: '/api/sessions/:id/state', resource: 'session', operations: ['state'],
        description: 'Get current session state without side effects.',
        response: {
          sessionId: 'string',
          processState: 'busy | idle | waiting_for_input',
          lastActivity: 'number (epoch ms)',
          promptType: 'choice | confirmation | text | null',
          choices: 'string[] | null',
        },
      },
      {
        category: 'Session control',
        method: 'POST',
        path: '/api/sessions/:id/input', resource: 'session', operations: ['input'],
        keywords: ['渠道跟进项目会话', '追问项目原会话', 'Codex 模型不支持自动换号', 'follow up in the original project conversation'],
        description: 'Submit a follow-up to an existing project conversation, including from a channel superAgent with target write access. Submit immediately, including while busy or another execute request is waiting. Terminal sessions support bracketed paste plus Enter. Managed sessions use the native conversation source. Does not cancel the current operation, reset output, or wait for an agent reply. Agent write access and project write access are required. Direct input to child agents is rejected with 403; use an authorized Agent Docs handoff. Advisory context reminders are skipped while the Agent is running. Explicit automatic send rules still apply. Conversation input first uses the current account, including at zero displayed quota. If Codex explicitly rejects submission because its subscription quota is exhausted or its ChatGPT account does not support the selected model, the platform tries authorized alternate subscriptions without checking quota snapshots, using the same input identity and brief history. Another explicit subscription quota or account model rejection advances to the next account. Other definite failures retry on the same account up to five times with exponential backoff. Uncertain delivery uses the same backoff to look for a receipt without submitting again. Successful switches return guard_action=brief and the resulting native_id.',
        request: {
          input: {type:'string',required:true,description:'Text, at most 64 KiB; may be empty when attachments are present.'},
          after_current_turn: {type:'boolean',required:false,description:'Use true with conversation source to dispatch through the native queue without falling back to terminal text. A busy target without queue capacity rejects the input.'},
          source: {type:'string',required:false,description:'Use conversation to submit directly to the bound native engine. Required for managed sessions. Before dispatch, a managed Codex input can restore its unloaded native thread on the bound engine, including for queued input. Codex may reconnect once before dispatch. A lost receipt after dispatch remains unknown without automatic replay.'},
          client_id: {type:'string',required:false,description:'Client correlation ID for matching the native user-message echo. IDs already reserved by platform submissions are rejected with 409.'},
          expected_environment_id:{type:'string',required:false,description:'Expected Agent environment ID; defaults on existing sessions are native. A changed environment is rejected with 409 submission=rejected.'},
          expected_native_id:{type:'string',required:false,description:'Opaque native conversation ID expected by the caller, including after input-check. A changed or missing binding is rejected before input submission with 409 submission=rejected.'},
          guard_token:{type:'string',required:false,description:'Short-lived confirmation token returned in send_guard on rejection or by input-check, bound to user, native session, exact input/attachments/batch and current policy. Valid tokens acknowledge reminders only. An unresolved automatic rule or a missing/mismatched reminder confirmation returns 409 with submission=rejected and send_guard before dispatch.'},
          batch: {type:'array',required:false,description:'Optional 1–100 {length,attachments} segments of the input (UTF-16 lengths, attachment counts), separated by two newlines. Requires source=conversation and client_id. Persisted as message.batch parts for history and streaming cards.'},
          attachments: {type:'array',required:false,description:'Up to 8 {kind: image|file, name, path} references returned by this session’s paste-image/paste-file endpoints. New uploads are stored outside project/Git directories; paths are opaque and tab-authorized. Owned legacy attachment references remain readable. Images total at most 10 MiB, each file and all attachments at most 500 MiB. Session file uploads above 100 MiB use application/octet-stream with the filename query parameter.'},
        },
        response: {id:'Session id',status:'submitted or queued. Confirm actual receipt with GET /api/sessions/:id/conversation by matching native_id and a user message client_id to the submitted binding and input identity',guard_action:'brief when automatic subscription account handoff occurred',native_id:'New native conversation ID when automatic subscription account handoff occurred'},
        errors: {409:'submission=rejected with send_guard indicates the target send policy blocked the input. required_action=brief selects brief history into a new native conversation. Other 409 replies can indicate a changed binding, an existing client_id or an unavailable queue. Read the error and verify the binding or receipt before retrying.'},
      },
      {
        category:'Session control',method:'POST',path:'/api/sessions/:id/conversation/stop', resource: 'conversation', operations: ['stop'],
        keywords:['运行中切换账号', '停止当前执行后压缩', '停止后简要压缩', 'wait for native turn to stop'],
        description:'Interrupt a specified active native turn with effective session write access. Set wait_for_idle=true with expected_native_id to confirm the binding is idle before continuing a user action such as changing accounts or compacting.',
        request:{turn_id:{type:'string',required:true,description:'Opaque turn identifier from the conversation stream.'},expected_native_id:{type:'string',required:false,description:'Expected native conversation identity.'},wait_for_idle:{type:'boolean',required:false,description:'Pass true with expected_native_id to wait briefly for the native execution to settle.'}},
        response:{status:'accepted (202) for an interruption request, or idle (200) for confirmed idle on the requested binding'},
        errors:{400:'Invalid turn or binding options',404:'Session missing or inaccessible',409:'Turn or binding changed',503:'Interruption or idle result unconfirmed'},
      },
      {
        category: 'Session control',
        method: 'POST',
        path: '/api/sessions/:id/execute', resource: 'session', operations: ['execute'],
        description: 'Send input and get clean rendered output. Output is processed through a virtual terminal that handles all TUI cursor movements, screen redraws, and ANSI codes — you get readable text, not raw terminal data. Only one execute per session at a time (409 if busy). Child agents accept input through Agent Docs handoffs.',
        request: {
          input: { type: 'string', required: true, description: 'Text to send (carriage return appended automatically). An empty string intentionally sends Enter.' },
          waitFor: { type: 'string', required: false, description: 'Literal text — resolve early when matched in output' },
          timeout: { type: 'number', required: false, default: 30000, description: 'Max ms to wait before returning with status "timeout"' },
          stripAnsi: { type: 'boolean', required: false, default: true, description: 'Render through virtual terminal for clean output (default true, always use true)' },
          quiescenceMs: { type: 'number', required: false, default: 2000, description: 'Ms of silence before considering output complete' },
        },
        response: {
          id: 'string (session id)',
          status: 'completed | timeout | pattern_matched',
          output: 'string — clean rendered text showing what changed on screen since input was sent',
          durationMs: 'number',
          state: '(current SessionState with promptType and choices)',
        },
        errors: {
          400: 'Missing or invalid input/waitFor',
          404: 'Session not found or not running',
          409: 'Session already processing an execute request',
        },
      },
      {
        category: 'Session control',
        method: 'GET',
        path: '/api/context', resource: 'agent', operations: ['context'],
        description: 'Return a concise, low-token summary of the logged-in user\'s active sessions.',
      },
      {category:'Session control',method:'POST',path:'/api/sessions/:id/input-check', resource: 'session', operations: ['check_input'],keywords:['发送提醒', '发送前检查', '缓存提醒'],description:'Optional read-only check of context and idle rules. Accepts input, attachments and batch. Rules apply to all Providers or the selected Provider identities for the session. Automatic rules take precedence over reminders. While the Agent is running, advisory context reminders and their cost estimates are suppressed. The check does not read account quota. Submit regular messages directly to /input. To bind a confirmed input to the checked conversation, pass its native_id as expected_native_id.',
        response:{needs_confirmation:'Whether a reminder or an automatic rule matched',required_action:'new | brief | compact | null. A non-null action requires resolving the matched rule before input can be sent.',token:'Short-lived confirmation token, or null when an automatic rule matches',cache_miss_estimate:'Reminder-only scenario for the next request. {tokens, cost: {amount, unit} | null} compares charging the previous cached input at the ordinary input rate with retaining its cache hits, using recorded rates. Null if no positive cache count can be estimated.',can_compact:'Whether native compaction is currently available',can_new:'Whether a fresh conversation can currently be created',context_percent:'Latest observed context occupancy or null',idle_minutes:'Minutes since the last completed turn or null'}},
      {category:'Session control',method:'POST',path:'/api/sessions/:id/compact', resource: 'session', operations: ['compact'],keywords:['原会话内压缩', '保留原生会话压缩'],description:'Request native compaction in the same conversation. Requires an administrator who owns the session and has agent write permission. Await native completion and check the target send policy again before sending new input.',
        request:{expected_native_id:{type:'string',required:false,description:'Native conversation identity from input-check. If it changed, the compaction request is rejected.'}}},
      {category:'Session control',method:'GET',path:'/api/sessions/:id/environments/:environment/models', resource: 'session', operations: ['environment_models'],
        keywords:['切号可用模型', '账号模型缓存', 'read destination model snapshot'],
        description:'Read the model catalog of an authorized target for the caller’s own session. Codex uses the background account snapshot. Claude uses its configured Provider catalog. This request does not contact the target engine or start a model probe.',
        response:{models:'Model catalog for the selected environment',default_model:'Configured default model or null',state:'pending | ready | stale | unavailable',checked_at:'Last successful Codex collection time or null'},
        errors:{403:'Environment or Agent API read permission denied',404:'Session or environment not found'}},
      {category:'Session control',method:'GET',path:'/api/sessions/:id/environments', resource: 'session', operations: ['environments'],description:'List available environments for the owned Codex or Claude session. Controllable Codex system accounts include system_username for matching an account given by its OS name.',
        response:{current:'Current environment ID',environments:'Available environment IDs, labels, control eligibility and system_username when authorized'}},
      {category:'Session control',method:'POST',path:'/api/sessions/:id/environment', resource: 'session', operations: ['switch_environment'],description:'Switch a session to an authorized environment through the dashboard session API. Read the target model snapshot first. If the user selected a switch during execution, request stop with wait_for_idle before transferring. For Codex, copy and verify native history before replacing the active binding. agents should use POST /api/agent-docs/tabs/:id/environments.',
        request:{environment_id:{type:'string',required:true},model:{type:'string',required:false,description:'Supply with effort for an explicit selection. Required for Claude and for Codex without expected_native_id.'},effort:{type:'string',required:false,description:'Supply with model. For Codex with expected_native_id, omit both to preserve the source settings.'},provider:{type:'string',required:false},expected_native_id:{type:'string',required:false,description:'Compare the current native binding for Codex or Claude and require an idle source. Codex requires this field when preserving model and effort.'}}},
      {category:'Session control',method:'POST',path:'/api/sessions/:id/new-conversation', resource: 'session', operations: ['new_conversation'],keywords:['新开自动切号','原模型当前不可用','新会话备用订阅账号','fresh conversation automatic account fallback'],description:'Create an empty native conversation in the same agent with guidance to look up earlier dialogue through the platform MCP history tool. Return once the new session is ready. Background cleanup writes the previous public dialogue to the agent archive before deleting old native and platform records. A failed archive leaves the previous history available in its project. During background work the history search can return archive_state=pending. The session owner must have agent write permission and be an administrator. On a confirmed Codex subscription rejection or unavailable model, an implicit environment can switch to an authorized subscription that can create the same model and effort. Optional environment_id selects an authorized target environment and requires expected_native_id to match an idle source conversation. Unsupported targets are rejected.',
        request:{preparation_ms:{type:'integer',required:false,description:'Optional client-measured preparation time in milliseconds (0–120000), only with brief=true. Added to the displayed handoff duration.'},brief:{type:'boolean',required:false,description:'Mark a prepared brief handoff in the browser timeline. This flag does not import or send messages.'},preference:{type:'object',required:false,description:'Optional model, effort, provider and service_tier preference; the current model is used when omitted.'},expected_native_id:{type:'string',required:false,description:'Expected source native conversation identity; required when environment_id is supplied.'},environment_id:{type:'string',required:false,description:'Authorized target Agent environment; omit to try the current environment first and allow account fallback.'}},
        response:{session:'Fresh platform session with a new native identity and its environment',account_handoff:'Present after automatic account fallback, with the verified native_id and environment_id',previous_conversation_deletion:'pending | failed — pending means durably queued for background cleanup',history_id:'Previous platform record ID for tracking the deletion',warning:'Optional warning when the new conversation is ready but deletion could not be scheduled'},
        errors:{409:'The operation was rejected. The original binding is retained when no eligible account can create the requested conversation.',503:'Native conversation creation could not be confirmed. Check the current binding before attempting again.'}},
      {category:'Sessions',method:'GET',path:'/api/sessions/:id/native-children', resource: 'session', operations: ['native_children'],
        keywords:['查看 Codex 原生子 Agent', '查看 Claude 原生子 Agent', '左侧子 Agent 状态', 'native subagent tree'],
        description:'List the native subagent tree of a readable parent agent in its current agent environment. Returns children with id, nullable parent_id, name, role, model, status and updated_at. Pass child_id to read recent assistant replies from a verified descendant. Requires agent_api read and session/environment access. Returns 404 for an inaccessible agent, a changed binding, or a child outside the tree, 409 for an unsupported or unbound session, and 503 if native history cannot be read.',
        request:{child_id:{type:'string',required:false,description:'Native descendant ID returned by a list for the same parent agent.'}},
        response:{children:'Native descendant rows, up to 100 for the current parent thread.',replies:'Up to 12 recent assistant excerpts when child_id is provided. Claude previews return 503 for local transcripts over 16 MiB or SDK histories over 4096 messages.'}},
      {category:'Session control',method:'GET',path:'/api/sessions/:id/conversation', resource: 'conversation', operations: ['read'],keywords:['读取会话历史','压缩耗时','压缩前后 Token','上下文窗口占用率','本段用量明细','压缩缓存率','分项金额','会话上下文','启动提示词','平台注入提示词','Claude Code 系统提示词','agent 自带提示词','查看会话中生成的图片','agent 产物目录','agent artifact directory','generated images conversation history'],description:'Read paginated conversation history. Agent credentials are limited to their own conversation. On a request without after or before, include_context=true adds startup_context with launch prompts only, from the initial history window and the managed launch snapshot. Native first-request sections may appear after the first user record. Use startup_kind when present and preserve text verbatim. For historical injections including later updates, follow context_before alone until absent, merging by id and ordering by sequence. A stale cursor returns 409. Managed SDK sessions also return their current configured knowledge catalog in managed_knowledge_context. Compaction summaries may carry compaction.before_tokens, after_tokens, optional before_window and after_window (context limits in tokens for each reading), duration_ms and usage (recorded total_tokens, tokens, requests, tool_calls, costs[].breakdown, complete, estimated_quota_percent, last total and next input token counts). tokens.input_tokens includes cached_input_tokens. The cache hit rate uses their ratio. costs[].breakdown.input excludes cache hits, cache covers hits and output includes reasoning. Missing readings are unknown. Compaction summary cards may identify an earlier internal assistant echo through compaction.replaces_message_id. User messages may carry verified project attachment references. artifact_directory, when present, is the absolute path for the current agent for deliverables. Store generated reports, PDFs and images there and return absolute file links. A generated image appears as an assistant item with generated_image {path, name, source_path?}. Its PNG is available through the authorized project file preview. source_path is an optional original-name alias. Claude assistant messages may carry visible thinking fragments under the same native message identity as the answer. Claude API errors carry phase=error, including error.code=rate_limit for an upstream 429. Set include_runtime=false for a history-only response with runtime=null.',
        request:{after:{type:'string',required:false},before:{type:'string',required:false},limit:{type:'integer',required:false,default:40},include_context:{type:'boolean',required:false},context_before:{type:'string',required:false,description:'Return only the next recorded context window using this cursor.'},include_runtime:{type:'boolean',required:false,default:true}},
        response:{artifact_directory:'Optional absolute directory for this agent. Return absolute file links for deliverables.',messages:'Authorized native history page. A user item may carry a separate injected_context notice.',startup_context:'Recorded context items with id, sequence, text and optional startup_kind (system, environment, model, agents, skills, project_rules, workspace, date). Untyped text uses the original context wrappers.',context_before:'Optional cursor for remaining context',native_id:'Current native conversation ID',runtime:'Native execution observation or null when omitted',has_more:'Earlier messages are available'}},
      {
        category: 'Session control',
        method: 'WS',
        path: '/api/sessions/:id/conversation/stream', resource: 'conversation', operations: ['stream'],
        keywords: ['新开预热', '简要压缩预热', '会话实时进展', '查看工具调用详情', '加载完整命令', '工具参数和结果', 'conversation tool call details'],
        response: {usage:'Usage frames carry native_id, observed_at and usage with the same last.total_tokens and window as session controls. Claude forwards transcript usage while the SDK stream is connected.'},
        description: 'Cookie-authenticated conversation stream. Managed agents can subscribe only to their own conversation. Browser-only optional fresh_interest frames with native_id hint at an upcoming new or brief conversation for the authorized administrator owner. They have no receipt, send no input, and never switch the binding. Stale or unauthorized hints are ignored. An optional native_retry in snapshot or patch.state identifies the current agent-managed retry notice by message_id and started_at. Null confirms the wait ended. The retry deadline is unavailable from the native event. No input is needed to let the native retry proceed. Optional UI-only activities carry turn_id, after_message_id, an optional request_message_id, and optional tool_name, input_preview, arguments_preview and result_preview. tool_name is the original tool name when it can be identified from native events. The previews are bounded, redacted display text. For clipped arguments, command_preview provides head, optional tail, cwd and ref. Browser-only tool_command {request_id, ref} on the same socket reads a redacted command from the current authorized session (last eight retained long commands, up to 128 KiB each). tool_command_result echoes request_id and returns command or error=unavailable for an expired or inaccessible reference. No command is executed or added to history. Missing fields indicate unavailable data. User messages may include batch and verified input_source. Statistics carry Item and Final intervals and optional progress segment and cost estimate. cost.breakdown reports uncached input, cache hits, output and nullable reasoning in cost.unit (credits or currency). Reasoning is included in output. The dashboard displays Round as requests and Call as tool_calls. Progress segments may carry last_request_at. Asynchronous assistant updates are commentary and do not close a Final interval. A history frame can deliver durable generated_image items and compaction summary cards during a live turn. Generated images use the same item IDs and project file references as paginated history. Its optional compaction.replaces_message_id supersedes the earlier assistant echo. Claude API errors carry phase=error, including error.code=rate_limit for an upstream 429. progress_statistics.step identifies the open Item interval through segment_id, after_message_id, after_sequence and start_at. session_metadata carries the persisted native_id, generation and revision with session totals and cache_drops. Cache drops can carry the public message_id of the owning item and an optional signed extra_cost with amount and unit. Coverage marks pending and partial intervals. input_reconciliation carries journal-verified durable user messages, with native_client_id when terminal and browser identities differ. For supported sessions, quota_handoff carries the owner’s current or recent automatic account switch progress. The quota_handoff field is null or contains stage (checking, preparing, switching, switched, no_account or failed), nullable source_account, target_account and failed_turn_id, and remaining_ms. Optional reason is quota_exhausted or model_unsupported. The account labels are configured display names. switched confirms the new binding.',
      },
      {
        category: 'Session control',
        method: 'WS',
        path: '/api/sessions/:id/agent', resource: 'session', operations: ['stream'],
        description: 'Real-time structured WebSocket. Receives state changes and clean output. Can send execute requests.',
        incomingMessages: [
          {
            type: 'execute',
            fields: { requestId: 'string', input: 'string', waitFor: 'string?', timeout: 'number?', quiescenceMs: 'number?', stripAnsi: 'boolean?' },
            description: 'Send input and receive execute_result when done.',
          },
          {
            type: 'get_state',
            fields: { requestId: 'string' },
            description: 'Request current state snapshot.',
          },
        ],
        outgoingMessages: [
          { type: 'connected', fields: { sessionId: 'string', state: 'SessionState' }, description: 'Sent on connection with current state.' },
          { type: 'state_change', fields: { sessionId: 'string', processState: 'string', promptType: 'string?', choices: 'string[]?' }, description: 'Sent when state transitions.' },
          { type: 'output', fields: { text: 'string' }, description: 'ANSI-stripped output chunks as they arrive.' },
          { type: 'execute_result', fields: { requestId: 'string', status: 'string', output: 'string', durationMs: 'number', state: 'SessionState' }, description: 'Result of an execute request.' },
          { type: 'state', fields: { requestId: 'string', '...': 'SessionState fields' }, description: 'Response to get_state.' },
        ],
      },
      {
        category: 'Prompt enhancement',
        method: 'POST',
        path: '/api/prompt-enhancer/enhance', resource: 'prompt', operations: ['enhance'],
        description: 'Enhance one supplied draft with the administrator-configured OpenAI-compatible LLM. The session_id must belong to the logged-in user; this endpoint never reads terminal input and does not expose the model API key.',
        request: {
          session_id: { type: 'string', required: true, description: 'A session created by the logged-in user.' },
          prompt: { type: 'string', required: true, description: 'Draft text to enhance. Maximum 24,000 characters.' },
          mode: { type: 'base | lite | standard | expert | publish', required: false, description: 'Optional one-call mode override; otherwise the configured default is used.' },
          attachments: { type:'Array<{kind: image | file, name: string, path: string}>', required:false, description:'Up to eight previously uploaded session-project attachments. Images are sent as image inputs; text files include a bounded excerpt. Binary files remain attached but their content is not read by the enhancer.' },
        },
        response: { prompt: 'string — enhanced draft text; review before sending.', warnings: 'string[]? — file contents omitted or truncated; original attachments remain in the draft.', context: 'Recent complete conversation rounds used by the enhancer.' },
        errors: { 400: 'Invalid draft/mode, unconfigured enhancer, or model request failure', 403: 'Session does not belong to the logged-in user' },
      },
      {
        category: 'Project tasks',
        method: 'GET',
        path: '/api/tasks', resource: 'project_task', operations: ['list'],
        keywords: ['项目待办', '列出项目待办', '查询项目任务状态', '查询项目任务列表', '按项目或状态筛选任务', 'list project tasks'],
        description: 'List 1–50 tasks in readable projects, newest first (default 50). Continue with next_before as before using the same filters. Requires Agent API read permission. Filters combine when both are supplied.',
        request: {
          project_id: { type: 'string', required: false, description: 'Filter by a registered project ID.' },
          status: { type: 'string', required: false, description: 'Filter by the stored status.' },
          before: { type: 'string', required: false, description: 'Last task ID from the preceding page.' },
          limit: { type: 'integer', required: false, default: 50, description: '1–50.' },
        },
        response: { tasks: 'Task records with id, project_id, title and status. An inaccessible project returns an empty list.', next_before:'Omitted at end. Newer insertions do not shift pages.' },
        errors: { 400: 'Invalid or repeated filter.', 409:'Stale cursor. Restart with the same filters.', 403: 'Agent API read permission required.' },
      },
      {
        category: 'Project tasks',
        method: 'POST',
        path: '/api/tasks', resource: 'project_task', operations: ['create'],
        keywords: ['创建项目任务', '登记项目待办', 'create project task'],
        description: 'Create a queued task. Requires both Agent API write permission and write access to the registered project.',
        request: {
          project_id: { type: 'string', required: true },
          title: { type: 'non-empty string', required: true },
          description: { type: 'string | null', required: false },
          priority: { type: 'integer | null', required: false, default: 0 },
        },
        response: { ok: 'true', task: 'Created task with its id and queued status. In platform_api.call read result.data.task.id after result.status=responded.' },
        errors: { 400: 'Invalid task input.', 403: 'Project missing or write access denied.' },
      },
      {
        category: 'Project tasks',
        method: 'PATCH',
        path: '/api/tasks/:id', resource: 'project_task', operations: ['update'],
        keywords: ['更新项目任务状态', '标记项目任务完成', 'update project task status'],
        description: 'Set a project task status using the id returned by creation or listing. Requires both Agent API write permission and project write access.',
        request: { status: { type: 'queued | running | completed | failed', required: true } },
        response: { ok: 'true' },
        errors: { 400: 'Invalid task status.', 403: 'Write access denied.', 404: 'Task unknown, detached from its project or in an inaccessible project.' },
      },
      {
        category: 'Scheduled tasks',
        method: 'GET',
        path: '/api/scheduled-tasks?project_id=:projectId', resource: 'scheduled_task', operations: ['list'],
        keywords: ['查看定时任务列表', '查找计划任务', '列出定时任务'],
        description: 'List owned Channels schedules and owned schedules in accessible projects. Defaults to 20 summaries. For full settings use scheduled_tasks.read by task_id or view=full.',
        request:{
          project_id:{type:'string',required:false,description:'Restrict to one project, excluding Channels.'},
          view:{type:'summary | full',required:false,description:'Summary excludes prompt and program. Both views are paged.'},
          limit:{type:'integer',required:false,description:'1–100, default 20. Use smaller pages for large programs.'},
          offset:{type:'integer',required:false,description:'Continue with next_offset and unchanged filters.'},
        },
        response:{tasks:'Summary includes schedule_kind, schedule_value, enabled, last_status and latest_run.state when available. In full rows successful_runs counts accepted dispatches, including queued prompts, or successful program exits.',
          next_offset:'Number or null at end.'},
      },
      {
        category: 'Scheduled tasks',
        method: 'GET',
        path: '/api/scheduled-tasks/program-results', resource: 'scheduled_task', operations: ['program_results'],
        keywords:['查看程序执行结果','渠道程序结果','程序结果消息','程序卡片'],
        description:'Read the program timeline for an owned project agent or Channels session. Requires target write access and terminal access to each execution project. Returns every invocation, updated in place. The conversation shows only the newest of consecutive runs of the same task. Read stage logs by run_id.',
        request:{session_id:{type:'string',required:true},before:{type:'integer',required:false,description:'Cursor from the previous page.'}},
        response:{messages:'Up to 30 program results with task_id, id (run ID), trigger, scheduled_for, started_at, status, name, published_at, result, analysis',before:'Earlier page cursor or null'},
      },
      {
        category:'Scheduled tasks',method:'POST',path:'/api/scheduled-tasks/:id/stop', resource: 'scheduled_task', operations: ['stop'],keywords:['停止定时程序','停止正在运行的定时程序','停止程序运行','终止定时脚本','停止定时任务','停止计划任务','终止定时程序','中止定时程序'],
        description:'Terminate the exact running program of an owned schedule. Does not pause future runs.',
        request:{run_id:{type:'string',required:true}},response:{ok:'Termination requested. Read the receipt until stopped.'},errors:{409:'No such active execution'},
      },
      {
        category:'Scheduled tasks',method:'GET',path:'/api/scheduled-tasks/:id/files/:runId/:index', resource: 'scheduled_task', operations: ['download'],keywords:['下载程序结果附件'],
        description:'Read a program attachment snapshot by task ID, run ID and zero-based content file index with file transfer permission.',
        response:{body:'Image or attachment binary. Expired snapshots return HTTP 404.'},
      },
      {
        category:'Scheduled tasks',method:'GET',
        path: '/api/scheduled-tasks/:id/runs', resource: 'scheduled_task', operations: ['runs'],
        keywords: ['查看阶段日志','定时程序重启中断','按运行 ID 查询结果','查看定时任务最近运行记录', '定时任务运行历史','翻页查更早的定时执行记录', '计划任务执行记录', 'scheduled task run history'],
        description: 'List 10 recent run summaries by default for one scheduled task owned by the logged-in user. For a program use run_id for structured result, stdout, stderr, analysis and exit code. Single program success means exit 0, independent of result.level. Workflow result.steps contains per-stage depends_on, status, timestamps, input (stdin or expanded prompt) and output with rendered blocks and logs. A failed stage fails the run even when a later report succeeds.',
        request:{view:{type:'summary | full',required:false,description:'Prefer summary for status checks. Summary is the default. Omit with run_id.'},
          limit:{type:'integer',required:false,description:'1–50. Default 10 for summary and 50 for full lists. Omit with run_id.'},
          before:{type:'string',required:false,description:'Pass next_before for older runs, without run_id.'},run_id:{type:'string',required:false,description:'Only for detail. Omit all paging and view fields.'}},
        response: {next_before:'Cursor for an older page. Missing at end. Stale cursors return 409.', runs: 'Summary rows contain id, started_at and status, plus available execution.state, business_level, deliveries and an error excerpt. For programs success means exit 0. A stopped program may indicate manual cancellation. On service restart only opted-in receipt collectors resume the same run. Unconfirmed program outcomes are unknown (result.interrupted=true), never automatically replayed. For Agent dispatch records, success means sent, queued means accepted for a later turn, and unknown means acceptance could not be confirmed. Use execution.state and matching turn and message IDs to confirm a final answer. Missing evidence is unconfirmed. Program business_level is separate from exit status. notice_reason and delivery_details show each channel decision, sent_at and errors. deliveries lists channel outbox states, sent does not confirm receipt by a person.' },
      },
      {
        category: 'Scheduled tasks',
        method: 'POST',
        path: '/api/scheduled-tasks', resource: 'scheduled_task', operations: ['create'],
        keywords: ['定时任务编排','定时任务阶段超时','定时程序调用平台 API','自动注入用户身份','Python 用量日报','并行依赖','多阶段任务','程序执行后交给 AI','创建定时任务', '添加计划任务', '设置定时运行','每天多个时间点','每周多时间点','定时执行程序','定时运行 Python 脚本'],
        description: 'Create a one-time or periodic task for an existing project agent, an existing Channels session, or a permitted new project agent.',
        request: {
          project_id: { type: 'string | null', required: false, description: 'Required for project targets. Omit or pass null for an existing Channels session.' },
          name: { type: 'string', required: true },
          prompt: { type: 'string', required: false,description:'Required unless program is specified. For programs only used as analysis instructions.' },
          notification,
          program:{type:'object',required:false,description:programApiHelp + programTimeoutHelp + ' Run Python, Node or Bash in a Linux bubblewrap or macOS sandbox-exec sandbox. Requires a writable owned project agent or Channels session and project terminal permission. For Channels, pass execution_project_id inside program. {runtime: python|node|shell, script?: project-relative path OR source?: inline code, cwd?, interpreter?, args?: string[], timeout?: 1..3600 seconds (300), display?: each (legacy settings ignored), notify?: never|alerts|always, channel_notify?: boolean (also enqueue summary for subscribed project channels), analyze?: never|alerts|signal|always}. Analysis off by default. For orchestration use {runtime:"workflow", steps:[{name:"Collect",runtime:"python",timeout:30,source:"import json; print(json.dumps({\\"count\\":42}))"},{name:"Report",runtime:"ai",timeout:120,prompt:"Summarize {{previous.result}}"}]}. Each step accepts timeout, when (success or always) and depends_on (earlier stage numbers starting at 1). Omit for previous, [] for independent, [1,2] to wait for both. Same-session AI turns are serialized. Intermediate program stdout and AI final answers must be JSON. A single input passes through unchanged. Joins key inputs by stage number. Scripts read stdin. A final step may report in Markdown. All keys and meanings are task-defined. Write diagnostics to stderr. AI accepts {{previous.status}} (success or failed), {{previous.result}} (whole JSON), {{previous.result.key}} (nested paths allowed, missing fields fail before dispatch), {{previous.summary}}, {{previous.output}}, {{task_id}} and {{run_id}}. Failure is retained across reporting steps.'},
          schedule_kind: { type: 'interval | daily | weekly | cron | once', required: true },
          missed_policy: { type:'latest | skip', required:false, description:'Catch up once (default) or skip when late by at least 60 seconds.' },
          schedule_value: { type: 'string', required: true, description: scheduleValueHelp },
          timezone: { type: 'IANA timezone string', required: true },
          target_type: { type: 'existing | new', required: true },
          target_session_id: { type: 'string | null', required: false, description: 'Required for an existing target. Use the user’s writable project agent or bound Channels session.' },
          new_mode: { type: 'session | terminal', required: false },
          new_cli_type: { type:'registered Agent ID', required: false },
          new_environment_id: { type:'string | null', required:false, description:'Authorized Codex Engine for a newly created Codex session.' },
          new_model_preference: { type:'{ model: string, effort: string, provider?: string, service_tier?: string } | null', required:false, description:'Selected model and parameters; checked against the Engine catalog again before each run.' },
          inactive_policy: { type: 'resume | fail', required: false, default: 'resume' },
          stop_at: { type: 'ISO timestamp | null', required: false },
          daily_stop_time: { type: 'HH:mm | null', required: false },
          daily_start_time: { type: 'HH:mm | null', required: false, description: 'Interval schedules only; set together with daily_end_time. The start is included and anchors each daily interval.' },
          daily_end_time: { type: 'HH:mm | null', required: false, description: 'Daily execution window end (exclusive); an earlier clock time means next day. Outside the window, sending pauses and automatically continues next window.' },
          start_conditions: { type: 'ConditionGroup | null', required: false, description: 'Recursive { operator: and|or, conditions: [Condition|ConditionGroup] }. Start leaves: time_after (HH:mm), time_range ({start,end}, end exclusive, overnight supported), weekday (workday=Mon–Fri or weekend=Sat/Sun), target_idle (boolean, existing target only). Managed targets use Agent runtime state. Unknown state cannot satisfy target_idle. Up to 4 levels, 20 children/group, 50 total nodes.' },
          daily_stop_conditions: { type: 'ConditionGroup | null', required: false, description: 'Same recursive groups; also supports quota_below (remaining percent from a quota-capable agent), successes_today (accepted dispatches including queued prompts) and failures_today (dispatch failures). For prompts completed_today and execution_failures_today count confirmed answers and final errors separately. Once true, pause sending until the next local day, then re-evaluate. Unknown state prevents dispatch; the session is not killed.' },
          condition_unmet_policy: { type: 'skip | wait', required: false, default: 'skip', description: 'skip: do not backfill when idle; check next fixed occurrence. wait is retained for API compatibility. Manual dispatch also obeys guards.' },
          max_successful_runs: { type: 'integer | null', required: false, description: 'Stop after this many accepted dispatches, including prompts accepted for a later turn.' },
          quota_remaining_below: { type: 'integer 1..100 | null', required: false, description: 'Requires an agent with quota capability.' },
          max_consecutive_failures: { type: 'integer | null', required: false },
          stop_on_target_unavailable: { type: 'boolean', required: false, description: 'Existing target only.' },
          enabled: { type: 'boolean', required: false, default: true },
        },
      },
      {
        category:'Scheduled tasks', method:'POST', path:'/api/scheduled-tasks/check', resource: 'scheduled_task', operations: ['check'],
        keywords:['检查定时任务配置','预检定时程序','定时任务试运行'],
        description:'Validate a full schedule draft using creation fields, including target, permissions and program dependencies. No dispatch, notifications, save or run counters. For agent calls omit target to use sender. Pass request_id for generic POST.',
        request:{body:{type:'ScheduledTaskInput',required:true,description:'Same JSON as POST /api/scheduled-tasks.'}},
        response:{times:'Up to three UTC planned times in ISO format',checks:'Static checks and runtime limitations'},
      },
      {
        category: 'Scheduled tasks',
        method: 'PATCH',
        path: '/api/scheduled-tasks/:id', resource: 'scheduled_task', operations: ['update', 'pause', 'resume'],
        operation_inputs: { pause: {body:{enabled:false}}, resume: {body:{enabled:true}} },
        request:{
          enabled:{type:'boolean', required:false, description:'Pause future runs with false or resume with true. Does not terminate a running program.'},
          notification,
        },
        keywords: ['修改定时任务通知','定时任务暂停','暂停定时任务','暂停计划任务','暂停定时程序','停用定时任务','禁用定时任务','恢复定时任务','修改定时任务阶段超时'],
        description: 'Set enabled=false to pause future runs without interrupting an active program. Prompt dispatch rejects changes with 409 until dispatch ends. Set enabled=true to resume. ' + programApiHelp + programTimeoutHelp + ' ' + scheduleValueHelp + ' Update an owned scheduled task. Accepts any subset of the creation fields. Replace program in full. Execution type, execution_project_id and program binding are immutable. Enabled tasks cannot target a closed tab or a tab whose record is being deleted.',
      },
      {
        category: 'Scheduled tasks',
        method: 'DELETE',
        path: '/api/scheduled-tasks/:id', resource: 'scheduled_task', operations: ['delete'],
        keywords: ['删除定时任务','删除计划任务'],
        description: 'Delete a scheduled task owned by the logged-in user. HTTP 409 while dispatch or execution is in progress.',
      },
      {
        category: 'Scheduled tasks',
        method: 'POST',
        path: '/api/scheduled-tasks/:id/run', resource: 'scheduled_task', operations: ['run'],
        description: 'Run an owned scheduled task and return its dispatch result. Programs report actual exit status and never start an AI turn unless configured. An idle project conversation with history receives brief context for up to five recent turns plus MCP history guidance in a fresh conversation in the same agent; the platform archives and deletes the previous conversation. Channels sessions retain their current native conversation. Concurrent submissions to the same agent are serialized. A busy Agent with an empty follow-up queue receives the prompt after its current turn. An occupied queue skips the run. Configured execution conditions still apply.',
        request:{background:{type:'boolean query parameter',required:false,default:false,description:'Return after creating the owned run record. Read the same run.id with the run history endpoint to confirm dispatch.'}},
        response: { run: '{id, status, session_id, error?}. HTTP 202 with status running when accepted in background. HTTP 200 for sent (success) or queued, 409 for rejected, skipped or stopped, 503 for unknown acceptance. Check the target conversation for the Agent result.' },
        errors: { '403': 'External API keys cannot run programs with platform_api enabled.', '409': 'Example for an occupied queue: run.status is skipped and run.error is 目标 agent 已有排队消息，跳过本次发送.' },
      },
      {
        category: 'Scheduled tasks', method: 'GET', path: '/api/scheduled-tasks/codex-models?project_id=:projectId&environment_id=:environmentId', resource: 'scheduled_task', operations: ['models'],
        description: 'Read the selected authorized Codex Engine model catalog for a permitted project.',
        keywords:['定时任务可用模型','项目 Codex 模型列表'],
        request:{project_id:{type:'string',required:true},environment_id:{type:'string',required:true}},
        response:{models:'Models from the selected environment.'},
        errors:{400:'Missing or invalid query fields.',403:'Project tool access denied.',404:'Project or environment not visible.',503:'Model lookup unavailable.'},
      },
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/capabilities', resource: 'agent', operations: ['capabilities'],description:'With a launch-issued agent credential, return the source agent, parent_tab_id, owner, project, callable operations and limits.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/mcp', resource: 'api', operations: ['mcp'],keywords:['模型工具 MCP', '按需加载工具', '子 Agent 协作', 'MCP 创建更新删除 Skill', '查找共享记忆', '搜索项目记忆', 'MCP 会话归档'],
        description:'Local Streamable HTTP MCP for managed agents. tools/list advertises agents, projects, memory, skill, feedback and platform_api. Call feedback directly with the record action and happened, impact and evidence. Use platform_api.describe_tool for a history or scheduled_tasks action schema and invoke_tool to call it. All calls use the current agent permissions and the same validation as existing direct calls.',
        request:{jsonrpc:{type:'2.0',required:true},method:{type:'string',required:true,description:'MCP method, including initialize, tools/list and tools/call'}},
        response:{result:'MCP protocol result. Tool calls preserve the agent API result and receipts. Invalid arguments return isError, status_code=400 and fields in structuredContent. HTTP errors preserve the status code and available recovery information.'},
        errors:{401:'Invalid agent credential or permission revoked',403:'Origin or peer outside the local runtime boundary',405:'Only POST is supported for this stateless endpoint',413:'MCP request exceeds 384 KiB'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/memory', resource: 'history', operations: ['search'],keywords:['回查 agent 对话记忆', '搜索历史对话', '简要压缩前的会话'],
        description:'List recent archived user, Progress, and Final message previews for the authenticated source agent only. Results are chronological within each page. Use the returned next_before token to read older matches.',
        request: {
          mode:{type:'fulltext',required:false,description:'Multi-term search with quoted phrases, from:me, from:ai and after:YYYY-MM-DD. Requires q.'},
          q:{type:'string',required:false,description:'Literal keyword, up to 160 characters. Omit or leave blank to browse.'},
          regex:{type:'string',required:false,description:'Unicode regular expression instead of q, up to 160 characters'},
          from:{type:'ISO date or datetime',required:false}, to:{type:'ISO date or datetime, exclusive',required:false},
          from_entry:{type:'integer',required:false}, to_entry:{type:'integer',required:false,description:'Inclusive 1-based message number'},
          before:{type:'string',required:false}, limit:{type:'integer',required:false,default:12,description:'At most 20 previews'} },
        response:{messages:'Archived dialogue previews with id, role, phase, timestamp, text_offset, text, and next_offset',next_before:'Cursor for older messages, or null',archive_state:'Optional pending or failed status of a previous conversation being archived to this agent'} },
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/memory/:id', resource: 'history', operations: ['read'],keywords:['读取旧对话正文', '查看归档消息'],
        description:'Read one archived message from the authenticated source agent only. Use offset to continue a long message in chunks.',
        request:{offset:{type:'integer',required:false,default:0}},
        response:{message:'Archived message identity, role, phase and timestamp',offset:'Start of the current chunk',text:'Markdown text for this chunk',next_offset:'Offset of the next chunk, or null'} },
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/feedback', resource: 'feedback', operations: ['record'],keywords:['任务结束前主动反思', '提交反馈线索', '发生了什么影响证据', '记录失败经验', '反馈交付卡点', '反馈工作流程', '反馈流程缺口', '对照产品缺陷与流程缺口', '反馈交付返工', '反馈 CI/CD 门禁', '反馈提示词偏差', '记录指引失效', '绕路复盘', 'Agent 失败报告'],
        description:'Use feedback.record with happened, impact and evidence for an improvement clue. For proactive feedback, complete and check the delivery first, then record recurring omissions with actual impact, a specific defect or a verified reusable solution. One-off corrections and routine changes need separate evidence of reusable improvement. Alternatively supply a full entry. Update an owned record by ID and revision to keep its original attribution.',
        request:{happened:{type:'string',required:false,description:'What occurred, required for a clue (up to 1,600 characters)'},
          impact:{type:'string',required:false,description:'Observed consequence or benefit, required for a clue (up to 1,000 characters)'},
          evidence:{type:'string',required:false,description:'Traceable evidence, required for a clue (up to 1,600 characters)'},
          request_id:{type:'string',required:false,description:'Optional for a clue. Identical retries use the same generated key. Required to create a full entry.'},
          record_id:{type:'uuid',required:false,description:'Use instead of request_id to update an owned record from another task'},
          base_revision:{type:'string',required:false,description:'Previous revision required for updates'},
          entry:{type:'object',required:false,description:'For full records, use in place of the three top-level clue fields. Supply category, impact, title, trigger, task, expected, observed, attempts, outcome, verification and improvement. See agent-docs.'}},
        response:{record:'Saved record ID, project_id, user_id, tab_id, filename, created_at, updated_at, title, category where available and revision'},
        errors:{400:'Invalid fields or record too large',401:'Invalid source credential',403:'Missing write permission',409:'Conflicting issue ID or stale revision'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/feedback', resource: 'feedback', operations: ['list'],keywords:['整理失败经验', '按项目复盘', '汇总 Agent 绕路', '列出失败记录', '按更新时间查询反馈', '增量反馈'],
        description:'Use feedback.list for a user-directed review or scheduled review. Filter by project, user, agent or date and time range and page through summaries.',
        request:{scope:{type:'mine | platform',required:false,default:'mine',description:'Platform scope requires settings write; both scopes check current project access and private context'},
          project_id:{type:'string',required:false},user_id:{type:'string',required:false},tab_id:{type:'string',required:false},
          time_field:{type:'created_at | updated_at',required:false,default:'created_at',description:'Use updated_at for new and revised feedback. Legacy rows start at creation time.'},
          from:{type:'UTC date or ISO timestamp, inclusive',required:false},to:{type:'UTC date or ISO timestamp, exclusive',required:false},before:{type:'integer',required:false},
          limit:{type:'integer',required:false,default:12,description:'Records per page, 1–20. Use next_before as before for the next page.'}},
        response:{records:'Matching summaries with id, filename, created_at, updated_at and revision',next_before:'Cursor for the next page, or null'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/feedback/:id', resource: 'feedback', operations: ['read'],keywords:['读取失败经验正文', 'Agent 失败记录证据'],
        description:'Use feedback.read to retrieve one authorized Markdown record selected for user-triggered review. Use scope=mine to verify the ID and revision of an owned record before deletion.',
        request:{scope:{type:'mine | platform',required:false,default:'mine'}},
        response:{record:'Record summary',content:'Markdown, up to 8 KiB'},
        errors:{403:'Scope or context cannot read feedback',404:'Record unavailable to the caller'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/feedback/:id/delete', resource: 'feedback', operations: ['delete'],keywords:['删除失败经验', '删除失败记录', '反馈清理', 'delete feedback'],
        description:'When the user authorizes deletion or cleanup of processed feedback, feedback.delete accepts only record_id and base_revision. Pass the ID in the path and the verified current revision in the body to permanently delete an owned record from an accessible project.',
        request:{base_revision:{type:'string',required:true,description:'Current revision verified with feedback.read and scope=mine'}},
        response:{deleted:'true when both the Markdown file and index entry are gone',record_id:'Deleted feedback record ID'},
        errors:{400:'Invalid ID or delete body fields',401:'Invalid source credential',403:'Write permission or private context required',404:'Record unavailable to the caller',409:'Record revision changed'}},
      {category:'Agent Docs',method:'GET',path:'/api/sessions/:id/feedback', resource: 'session', operations: ['feedback'],userPermission:['agent_api','read'] as const,
        description:'Browser-session endpoint for feedback cards in the owned agent’s current native conversation. Use record_id to open one card. Agents use feedback.list and feedback.read.',
        request:{native_id:{type:'string',required:false,description:'Expected native conversation identity'},record_id:{type:'uuid',required:false}},response:{records:'Up to 20 feedback summaries',record:'Selected summary',content:'Selected Markdown'},
        errors:{401:'Browser session required',403:'Missing read permission',404:'Conversation or record unavailable'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/knowledge/dreams', resource: 'knowledge', operations: ['dream_settings'],keywords:['查看梦境','记忆整理记录','梦境设置','梦境检查结果','相近记忆'],
        description:'Use memory.dream with scope to read the current authorized knowledge scope. Requires knowledge write access. Personal scopes exclude received grants.',
        request:{scope:{type:'project | platform | private-project | private-platform',required:true}},
        response:{version:'Pass as base_revision to memory.dream',settings:'enabled, time (HH:mm), mode, ai, onChanges',next:'ISO time or null',timezone:'Server timezone',checked:'Last check, even without a new run',inventory:'Eligible memories and skills, pending memory revisions and changedSkills',related:'Up to 12 related title pairs for comparison only',runs:'Results with snapshots and status applied, undone or preview. count is inventory before the run. New runs include reviewed, incremental, validated and optional modelSource/model. retained marks conflicts or incomplete synthesis, without a write.'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/knowledge/dreams', resource: 'knowledge', operations: ['dream'],keywords:['设置梦境时间','每天自动整理记忆','立即整理','梦境撤销','记忆升级 Skill','自动合并记忆','梦境自动整理'],
        description:'Use memory.dream with scope, base_revision and dream_command. Settings apply to this scope, default daily at 03:00 server time. Requires knowledge write permission. Re-read on 409 or uncertain outcome.',
        request:{scope:{type:'string',required:true},version:{type:'integer',required:true},command:{type:'object',required:true,description:'action=settings with settings {enabled,time,mode:suggest|smart|auto,ai,onChanges}, run, or undo with run and optional index. suggest previews only. smart and auto consolidate without approval. Unconfigured shared projects default to AI. AI uses the platform model when enabled, otherwise an authorized account model. AI groups complementary memories and archives obsolete entries after reviewing the sources. Conflicts stay unchanged. Skill promotion requires repeated validated reuse and concrete benefits.'}},
        response:{version:'New revision',runs:'Recent results, retained conflicts and undo snapshots'},errors:{400:'Unsupported command or invalid settings',403:'Write access required',409:'Knowledge or settings changed'}},
      {category:'Shared knowledge',method:'GET',path:'/api/knowledge/dreams', resource: 'knowledge', operations: ['read_dreams'],description:'Browser-session API for scoped dream settings and snapshots. Requires knowledge write access. Query scope and project_id for project scopes. Use view=summary for the project dream table without snapshots.',keywords:['项目梦境总表','所有项目梦境','梦境汇总'],request:{scope:{type:'string',required:true},project_id:{type:'string'},view:{type:'summary'}},response:{inventory:'Eligible and pending counts',latest:'Most recent result without content',lastApplied:'Latest retained effective change; full view returns settings, related pairs and runs'}},
      {category:'Shared knowledge',method:'POST',path:'/api/knowledge/dreams', resource: 'knowledge', operations: ['manage_dreams'],description:'Browser-session API for dream settings, automatic runs and rollback. Query scope and project_id for project scopes. Send version and command as for the agent-docs endpoint.'},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/knowledge', resource: 'knowledge', operations: ['search'],keywords:['查找项目记忆', '搜索平台 Skill', '共享知识', '个人记忆', '个人 Skill', 'Agent 读取次数', '分页检索记忆', '按标题直读记忆', '分页检索技能'],
        description:'Search visible memory and Skills by relevance across scopes, prioritizing exact titles. With kind=memory, q also checks up to 48 current bodies per scope. body_search_limited indicates incomplete body coverage. Project and personal priority break ties. Set project_id to search only an accessible project.',
        request:{scope:{type:'project | platform | private-project | private-platform',required:false},kind:{type:'memory | skill',required:false},
          project_id:{type:'string',required:false,description:'Limit search to this accessible project. Use with project or private-project scopes.'},
          read_match:{type:'1',required:false,description:'First page only. With scope, kind=memory and q, a unique exact title returns one item with content and counts a read. Otherwise returns normal search results.'},
          q:{type:'string',required:false,description:'Optional keyword. Omit or leave blank to list recent entries.'},limit:{type:'integer',required:false,default:5,description:'1 to 50 results per page'},
          offset:{type:'integer',required:false,default:0,description:'Use next_offset with the same filters.'}},
        response:{body_search_limited:'True only if current memory body checks were incomplete. Try a title or ID.',items:'Published item summaries with scope, kind, id, revision, description and agent_read_count. Optional preference reports status, support, conflicts and last_evidence_at. Unique scoped title with read_match includes content. Granted items include owner_id and owner_name.',next_offset:'Offset for the next page, omitted on the last page.'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/knowledge/:scope/:kind/:id', resource: 'knowledge', operations: ['read'],keywords:['读取项目经验', '读取共享 Skill'],
        description:'Read current shared or personal memory or Skill. Use owner_id from search for a personal item granted by another user. Grant recipients may read current contents. Set project_id to read a project item from another accessible project. Successful body reads increment agent_read_count.',
        request:{project_id:{type:'string',required:false},owner_id:{type:'string',required:false},history:{type:'1',required:false},revision:{type:'integer',required:false}},
        response:{item:'Selected entry metadata, optional preference (status, support, conflicts), change number and agent_read_count',content:'Selected Markdown or null for an archived entry',history:'With history=1, writers see current metadata followed by retained ordinary edits (up to three per item within a shared byte cap) and a pre-merge memory revision if available. Select it with history=1 and revision.'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/knowledge/:scope/revisions', resource: 'knowledge', operations: ['revise'],keywords:['学习已验证的经验', '更新项目记忆', '修订项目 Skill', '保存个人记忆', '纠正长期偏好', '补充偏好证据', '偏好证据', 'preference_signal', '创建个人 Skill', '发布共享知识', '恢复归档知识', '自动合并记忆', '恢复合并前记忆', '提高记忆阈值', '永久删除记忆'],
        description:'Create, replace, archive or restore a memory or Skill. Eligible agents receive changed entry metadata and read the current body on demand. Use memory.purge for user-requested permanent removal of one memory. Project shared removal requires project delete permission. Use memory.merge for one atomic consolidation or memory.defer to raise the threshold after reviewing for safe candidates. The scope path accepts project, platform, private-project or private-platform. Private scopes use the authenticated user and require Agent API write. Shared platform writes also require settings write. Project scopes require the source project.',
        request:{request_id:{type:'string',required:true},item_id:{type:'string',required:false,description:'Required except for defer'},kind:{type:'memory | skill',required:false,description:'Required except for defer. Merge and purge require memory.'},base_revision:{type:'integer',required:false,description:'Required except for defer. Current change number, zero for new items'},
          operation:{type:'write | observe | archive | restore | merge | defer | purge',required:true},reason:{type:'string',required:true,description:'Briefly state what changed and the evidence'},message_id:{type:'string',required:false,description:'Reference to an archived message in this agent. Omit for purge and defer.'},
          title:{type:'string',required:false,description:'Required for write or merge'},description:{type:'string',required:false,description:'Required for write or merge'},keywords:{type:'string[]',required:false},
          content:{type:'Markdown',required:false,description:'Complete Markdown required for write or merge. Keep memory entries focused on the reusable conclusion and revise matching entries in place.'},revision:{type:'integer',required:false,description:'For restore, the current archived revision or a retained edit or pre-merge memory revision. Use the current base_revision. Restoring a primary leaves source archives independent.'},
          preference_signal:{type:'support | conflict | explicit | clear',required:false,description:'Private memory only. observe requires an existing preference, support or conflict, with no title or body. On write, title is the brief default. Use support twice with independent evidence for a stable preference, conflict to suspend inferred use, explicit for a direct lasting instruction or correction, clear to remove the classification. Keep the statement unchanged when recording evidence.'},
          merge_sources:{type:'{item_id, revision}[]',required:false,description:'Required for merge. One to seven other published memories in the same writing scope, with identical recipient grants for personal items.'},
          threshold:{type:'integer',required:false,description:'Required for defer. Use the threshold from memory_maintenance after finding no safe merge.'},
        },
        response:{item:'Metadata and change number of the saved entry, optional preference (status, support, conflicts), with merged_sources for merge',memory_maintenance:'Except evidence-only updates, returned when a memory write leaves the active count at or above its scope threshold. Includes scope, active_count and threshold.',threshold_change:'Returned by defer with active_count, previous_threshold and the new threshold.',deleted:'Purge returns deleted=true and id. Retry with the original request_id and arguments.'},
        errors:{400:'Invalid operation or merged body is not shorter than the originals',401:'Invalid agent credential',403:'Insufficient rights',404:'Memory to delete not found',409:'Stale revision, threshold, conflicting grants, request ID, duplicate evidence or invalid preference transition'}},

      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/knowledge/access', resource: 'knowledge', operations: ['access'],userPermission:['agent_api','write'] as const,
        keywords:['个人记忆授权', '个人 Skill 授权', '按人授权', '可授权用户', '授权名单'],
        description:'Use memory.access or skill.access to list eligible users and current grants for a personal item you own. Project recipients must already have project access.',
        request:personalItemSelector,response:{users:'Eligible users with id, username and display_name',grants:'Current recipients with active eligibility'},
        errors:{403:'Missing Agent API write or personal context',404:'Item not owned or project unavailable'}},
      {category:'Agent Docs',method:'PUT',path:'/api/agent-docs/knowledge/access', resource: 'knowledge', operations: ['set_access'],userPermission:['agent_api','write'] as const,
        keywords:['授予个人记忆读取权限', '授权个人 Skill 给指定用户', '撤销个人知识授权'],
        description:'Use memory.grant/revoke or skill.grant/revoke to grant or revoke one user’s read access to your own personal item. Use the same query selector as GET. Send user_id and allowed in the body. Repeating an operation is safe.',
        request:{...personalItemSelector,user_id:{type:'string',required:true},allowed:{type:'boolean',required:true}},
        response:{users:'Eligible users',grants:'Updated recipient list'},errors:{403:'Missing Agent API write or personal context',404:'Item or eligible recipient unavailable'}},
      {category:'Shared knowledge',method:'GET',path:'/api/knowledge', resource: 'knowledge', operations: ['list'],userPermission:['agent_api','read'] as const,description:'Browser-session API to browse shared or personal knowledge. Personal scopes include owned and granted entries. Granted entries carry owner_id and owner_name. Filter by scope, project_id, kind and q. Page with limit and offset. Use preview=1 to include excerpts.'},
      {category:'Shared knowledge',method:'GET',path:'/api/knowledge/tabs/:tabId/changes', resource: 'knowledge', operations: ['changes'],
        description:'Browser-session endpoint for changes written in the owned agent’s current conversation. Opening a new conversation or briefly compacting it starts a new list. Agents discover and read current entries through memory and skill.',
        response:{changes:'Up to eight changes written by this agent'}},
      {category:'Shared knowledge',method:'GET',path:'/api/knowledge/tabs/:tabId/changes/:scope/:kind/:id/:revision', resource: 'knowledge', operations: ['change'],
        description:'Read a knowledge change from its originating agent. Only the latest change has a body and highlight offsets. Browser session of the originating agent owner with current project access is required.',
        response:{change:'Change summary',reason:'Change reason',is_current:'Whether this is the latest change',after:'Current Markdown or null for a superseded change',
          marks:'Optional added or modified ranges and deletion positions in the current body and keyword array',keywords:'Current keywords with marks',
          body_path:'Fixed absolute Markdown path for the entry'}},
      {category:'Shared knowledge',method:'GET',path:'/api/knowledge/items/:kind/:id', resource: 'knowledge', operations: ['item'],
        description:'Browser-session API to read an item by scope and project_id. Pass owner_id from the listing to read a granted item. Granted entries omit source paths and history. Writers may select the current revision or a retained edit or pre-merge memory revision.',
        response:{item:'Selected entry metadata and agent_read_count',content:'Selected Markdown or null for an archived entry',history:'Current metadata and retained edits and any pre-merge revision for writers',
          body_path:'Fixed absolute Markdown path for the current entry only'}},
      {category:'Shared knowledge',method:'GET',path:'/api/knowledge/items/skill/:id/files', resource: 'knowledge', operations: ['skill_files'],userPermission:['agent_api','read'] as const,
        keywords:['共享 Skill 目录', '查看 Skill 文件', 'Skill 参考文件'],
        description:'Browser-session API to browse the files of a shared or personal Skill. Requires Agent API read and access to project_id for project scope. Reads the current files. If revision is supplied, it must match the current change number and requires write permission.',
        request:{scope:{type:'project | platform | private-project | private-platform',required:false,description:'Defaults to project'},project_id:{type:'string',required:false,description:'Required for project scope'},
          owner_id:{type:'string',required:false,description:'For a Skill granted by another user'},revision:{type:'integer',required:false},file:{type:'string',required:false,description:'Relative path. Omit to list files.'},download:{type:'1',required:false,description:'Return attachment bytes for the selected file'}},
        response:{root:'Skill title when listing',files:'Relative file paths',content:'File text or null',file_path:'Actual server path of the selected file'},
        errors:{400:'Invalid parameters',403:'Insufficient rights',404:'Inaccessible project, unavailable Skill version, or invalid file path',413:'File exceeds download limit'}},
      {category:'Shared knowledge',method:'GET',path:'/api/knowledge/tabs/:tabId/changes/:scope/skill/:id/:revision/files', resource: 'knowledge', operations: ['change_files'],
        description:'Browse the current Skill package from its latest conversation card. A superseded card returns 404 for file requests. The originating agent owner must use a browser session with access to the agent’s project. Omit file for the file list, pass a relative file for a preview, or pass download=1 with file to retrieve bytes.',
        response:{root:'Skill title when listing',files:'Relative file paths',content:'File text or null',file_path:'Actual server path of the selected file'}},
      {category:'Platform Skills',method:'GET',path:'/api/skills', resource: 'skill', operations: ['installed'],
        description:'List directory-based project and global Skills for an accessible project_id. Each group identifies its source and whether it is read-only. Entries include updated_at from the SKILL.md modification time when available.'},
      {category:'Platform Skills',method:'GET',path:'/api/skills/library', resource: 'skill', operations: ['library'],
        description:'List bundled, downloaded and platform-wide published Skills visible to the signed-in user with Agent API read. Entries granted by another user include owner_id and owner_name.'},
      {category:'Platform Skills',method:'GET',path:'/api/skills/library/:source/:id', resource: 'skill', operations: ['library_item'],
        description:'Browser-session API to list or preview Skill files. Pass owner_id for a granted Skill. Granted Skill files omit absolute server paths. Requires Agent API read.',
        response:{root:'Skill name when listing files',files:'Relative paths when listing files',file:'Selected relative file path',content:'Preview text or null',file_path:'Absolute server path of the previewed file'}},
      {category:'Platform Skills',method:'GET',path:'/api/integrations/agent-docs', resource: 'skill', operations: ['agent_docs'],
        description:'Browser-session API to list the bundled agent-docs package or preview a file by its relative file query parameter. Requires Agent API read permission.',
        response:{root:'Skill name when listing files',files:'Relative paths when listing files',file:'Selected relative file path',content:'Preview text or null',file_path:'Absolute server path of the previewed file'}},
      {category:'Shared knowledge',method:'POST',path:'/api/knowledge/revisions', resource: 'knowledge', operations: ['write'],description:'Save an immediately effective revision from the browser. Use scope=private-platform for personal cross-project knowledge or scope=private-project with project_id for personal project knowledge. Existing read grants apply to the current revision. Browser writes support write, archive, restore and permanent memory removal with purge. Restore selects a current archive or a retained edit or pre-merge memory revision with a current base_revision. Project shared purge requires project delete permission. The knowledge list returns can_purge_memory.'},
      {category:'Shared knowledge',method:'GET',path:'/api/knowledge/drafts', resource: 'knowledge', operations: ['drafts'],description:'List only drafts left over from the previous workflow. Requires project management or platform settings write access. Provide scope and project_id for project drafts.'},
      {category:'Shared knowledge',method:'GET',path:'/api/knowledge/drafts/:id', resource: 'knowledge', operations: ['draft'],description:'Read the original and draft Markdown and provenance of a legacy draft in the browser.'},
      {category:'Shared knowledge',method:'POST',path:'/api/knowledge/drafts/:id/save', resource: 'knowledge', operations: ['restore_draft'],description:'Save an existing legacy draft as a revision in the browser. Requires legacy draft access and the original base revision to remain current.'},
      {category:'Shared knowledge',method:'POST',path:'/api/knowledge/promote', resource: 'knowledge', operations: ['promote'],description:'Save a project item as an immediately effective platform revision. Requires project management and platform settings write access. Body includes project_id, source_kind, source_id, source_revision, and a platform write revision as change.'},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/apis', resource: 'api', operations: ['discover'],keywords:['发现平台能力', '搜索接口', '读取接口详情'],
        description:'Discover authorized resources, browse operations for one resource or retrieve an exact contract with both. Alternatively supply q for keyword lookup or endpoint_id for a single definition.',
        request: {
          resource:{type:'string',required:false,description:'Omit to list resource names. Use an exact name such as scheduled_task.'},
          operation:{type:'string',required:false,description:'Requires resource. For example, pause changes future scheduling, stop terminates a running program.'},
          offset:{type:'integer',required:false,default:0,description:'Discovery only. Continue with next_offset and identical filters.'},
          q:{type:'string',required:false,description:'Keyword search only, 1–160 characters. Defaults to GET.'},
          endpoint_id:{type:'string',required:false,description:'Pass alone, in METHOD /api/path form.'},
          method:{type:'GET | POST | PUT | PATCH | DELETE | WS',required:false,description:'Optional filter for discovery or keyword search.'},
          limit:{type:'integer',required:false,description:'Explicit limit 1–10. Defaults to 64 resource names or 5 endpoints.'}},
        response:{catalog_version:'Contract version',resources:'Authorized names when browsing',next_offset:'Next discovery page or null',
          endpoints:'Summaries with resource, operations and access. Exact operation returns one definition or none. For invoke=true see call.path_params, call.request_id_required and any call.body preset.',
          endpoint:'Definition for endpoint_id, including required transport.'},
        errors: { 400:'Invalid lookup parameters', 401:'Invalid or expired credential', 403:'Permission denied', 404:'Endpoint unavailable to the current identity' } },
      {category:'Platform Skills',method:'GET',path:'/api/skills/tab', resource: 'skill', operations: ['list'],keywords:['Skill 列表', '查询可用技能', '技能列表', '查看 Skill', '查看 Skill 列表', '查看已下载 Skill', '查看已下载的个人 Skill', '列出已下载 Skill'],description:'List Skill metadata visible to the current agent. Skills granted by another user include owner_id and owner_name. Skill contents are read on demand.'},
      {category:'Platform Skills',method:'GET',path:'/api/skills/tab/:source/:id', resource: 'skill', operations: ['read', 'download'],
        keywords:['Skill 下载', '下载 Skill 二进制附件', 'Skill DOCX 模板下载', 'download Skill resource'],
        description:'List Skill files or preview one file from the agent catalog. Include owner_id from the catalog for a granted Skill. Set project_id with source=project or private-project to select an accessible project. Reading SKILL.md increments agent_read_count. Use GET on download.path with the managed agent bearer credential to save original bytes when a preview returns content:null.',
        request:{project_id:{type:'string',required:false},owner_id:{type:'string',required:false},file:{type:'string',required:false},download:{type:'1',required:false,description:'Return original attachment bytes with file, up to 16 MiB'}},
        response:{root:'Skill title when listing',files:'Relative paths when listing files',file:'Selected relative file path',content:'UTF-8 preview up to 256 KiB, or null if unavailable',
          download:'With content:null, provides path for an authenticated GET, max_bytes, and copy_command for the existing package client. With download=1, the response body contains the original attachment bytes.'},
        errors:{401:'Invalid managed agent credential',403:'Skill read permission denied',404:'Inaccessible Skill or unavailable file',413:'File exceeds the download limit'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/projects', resource: 'project', operations: ['search'],keywords:['查找项目', '项目列表', '按名称找项目'],
        description:'Use projects.list or this agent-scoped endpoint to find accessible projects by name, including projects without active agents. Filter by name and start with limit=5.',
        request:{q:{type:'string',required:false},limit:{type:'integer',required:false,default:20},offset:{type:'integer',required:false,default:0}},
        response:{projects:'Project id and name. Use projects.read for the description.',accessible_count:'All accessible projects before name filtering',next_offset:'Offset for the next page or null'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/projects/:id', resource: 'project', operations: ['inspect'],description:'Use projects.read or this agent-scoped endpoint to read an accessible project by ID.',
        response:{project:'Project id, name and description'},errors:{404:'Unknown or inaccessible project'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/scheduled-tasks', resource: 'scheduled_task', operations: ['search'],keywords:['查看定时任务列表', '定时任务 下次执行'],
        description:'Use scheduled_tasks.list or this agent-scoped endpoint to list owned Channels tasks and tasks in accessible projects. Filter by name and start with limit=5. Use latest_run for recent status. Missing execution state is unknown. Read runs for execution details.',
        request:{project_id:{type:'string',required:false},q:{type:'string',required:false},limit:{type:'integer',required:false,default:20},offset:{type:'integer',required:false,default:0}},
        response:{tasks:'Task summaries with id, enabled, schedule_kind, schedule_value, timezone, missed_policy, next_run_at, last_status and latest_run. Check latest_run.state for execution evidence. Channels tasks have project_id: null.',next_offset:'Offset for the next page or null'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/scheduled-tasks/:id', resource: 'scheduled_task', operations: ['read'],description:'Use scheduled_tasks.read or this agent-scoped endpoint to inspect an owned Channels or accessible project task.',
        response:{task:'Full task settings and status'},errors:{404:'Unknown, foreign or inaccessible task'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/scheduled-tasks/:id/runs', resource: 'scheduled_task', operations: ['history'],keywords:['定时任务重启恢复','查看定时任务最近运行记录', '定时任务运行历史','翻页查更早的定时执行记录', '计划任务执行记录', 'scheduled task run history'],
        description:'For a quick check pass view=summary, limit=5. Inspect runs[].status, optional execution.state, business_level and deliveries. For evidence read a specific run by id. Full rows include dispatch status, optional execution (state, client_id, turn_id, message_id), business_level and deliveries. Unknown stays unconfirmed. Use scheduled_tasks.runs with task_id for the recent run summaries of an owned task. Pass next_before as before for older runs. Include run_id for a single result with stage outputs and logs.',
        request:{view:{type:'summary | full',required:false,description:'Prefer summary for status checks. Summary is the default. Omit with run_id.'},
          limit:{type:'integer',required:false,description:'1–50. Default 10 for summary and 50 for full lists. Omit with run_id.'},
          before:{type:'string',required:false,description:'Pass next_before for older runs, without run_id.'},run_id:{type:'string',required:false}},
        response:{next_before:'Cursor for older runs, omitted at the end. A stale cursor returns 409.',runs:'discovered_at and dispatch_started_at are optional timestamps on new runs. Program success means exit 0. A stopped program may indicate manual cancellation. On service restart only opted-in receipt collectors resume the same run. Unconfirmed program outcomes are unknown (result.interrupted=true), never automatically replayed. Agent dispatch IDs, times and status. success means sent, queued means accepted for a later turn, and unknown means acceptance could not be confirmed.'},errors:{404:'Unknown, foreign or inaccessible task'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/scheduled-tasks', resource: 'scheduled_task', operations: ['manage'],keywords:['定时任务编排','定时任务阶段超时','定时程序调用平台 API','创建定时任务', '添加计划任务', '立即运行定时任务', '启停定时任务', '渠道会话 定时任务', '当前会话创建定时程序', 'macOS 定时程序', '渠道定时程序', '一个定时任务多个时间点', '每天执行多次', '每周多个时间点', 'Channels session schedule'],
        description:'Create, update or run an owned scheduled task. For both prompts and programs, omit the target to keep the task and results in the sending agent or Channels session. Use task.program.execution_project_id for Channels programs. Set task.target_session_id for another writable owned agent; use task.project_id: null for a Channels target. New targets require a project. Tasks sent to a Channels session use its native conversation and existing reply route. A project task created from a channel links results to the source channel. Use update with task.enabled to pause or resume.',
        request:{action:{type:'create | update | run',required:true},request_id:{type:'string',required:true},
          task_id:{type:'string',required:false,description:'Required for update and run.'},
          task:{type:'object',required:false,description:programApiHelp + programTimeoutHelp + ' ' + scheduleValueHelp + ' Create requires name, prompt or program (see POST /api/scheduled-tasks), schedule_kind, schedule_value and timezone. Update supplies changed fields and replaces program in full when provided. For Channels programs use project_id:null and program.execution_project_id. On create, supplying only task.project_id with a program in Channels also selects that execution project.'}},
        response:{request_id:'Use the same ID for retries and operation lookup',state:'pending or settled',result:'Save or run receipt. For a manual run pass result.run.id as run_id. Check status for queued, skipped, failed, stopped or unknown outcomes.'},
        errors:{400:'Invalid request or agent target',403:'Agent is read-only',404:'Unknown or inaccessible task or project',409:'Request ID reused with different arguments'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/tabs', resource: 'agent', operations: ['list'],keywords:['列出协作 agent', '查找直属子 agent', '查找子 Agent', '跨项目查找 agent', '项目概览', '汇总项目 agent 状态与近期结果', '哪些 agent 正在执行', 'Agent live execution state','目前有哪些项目在跑','运行中的项目'],
        description:'List owned or directly shared agents in accessible projects, with verified execution state for each agent. Set include_latest=true and project_name or project_id for a project overview with bounded recent progress in one request. Use children=true for direct children with cleanup_review evidence.',
        request:{view:{type:'running',required:false,description:'Use projects.running for live agents across accessible projects. Only project_id and cursor may accompany this view.'},project_id:{type:'string',required:false},project_name:{type:'string',required:false,description:'Exact accessible project name, alternative to project_id'},include_latest:{type:'boolean',required:false,default:false},include_ended:{type:'boolean',required:false,default:false},children:{type:'boolean',required:false,default:false},cursor:{type:'string',required:false}},
        response:{projects:'Running view groups confirmed working agents by project. Page counts: checked_count, running_count and unknown_count. Always follow next_cursor.',tabs:'Agent identity, execution state, state_source, state_observed_at, session_status (lifecycle) and permissions. state=unknown means execution could not be confirmed. include_latest adds availability and recent user, agent and earlier final excerpts.',next_cursor:'Next page cursor or null'},
        errors:{400:'Invalid filter',404:'Named project is inaccessible',409:'Accessible project name is ambiguous'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/channel-notices', resource: 'channel_notice', operations: ['list'],keywords:['QQ 当前消息','企微追问','查询近期已送达通知'],
        description:'Use agents.channel_notices for the current QQ or WeCom message or coordination event ID and relevant delivered WeCom notices. The source agent and current inbound message must match the same authorized chat and native thread.',
        response:{message_id:'The authorized current inbound message ID, or null',notices:'At most five eligible notices with route ID, source, delivery time and excerpt'},
        errors:{404:'The source channel is inaccessible',409:'The message binding changed'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/channel-update', resource: 'channel_notice', operations: ['send_update'],keywords:['渠道主动发消息','向当前 QQ 发送进度','企微即时回复','渠道回复','channel_update'],
        description:'Use agents.channel_update to post one short progress update to the active inbound QQ or WeCom chat before the final answer. Only the bound channel agent may write. A background event uses its original delivery and suppresses a duplicate final notification. No recipient override. Retry with the same request_id.',
        request:{message_id:{type:'string',required:true,description:'Current message_id from agents.channel_notices'},request_id:{type:'string',required:true},text:{type:'string',required:true,description:'1–600 characters'}},
        response:{result:'queued with delivery_id. Check GET /api/platform-ai/deliveries for channel acknowledgement.'},
        errors:{400:'Invalid request',403:'Write permission required',409:'Stale input, wrong source, or request ID conflict'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/channel-notices/continue', resource: 'channel_notice', operations: ['continue'],keywords:['续接企微任务通知', '继续已送达通知'],
        description:'Use agents.continue_channel_notice to continue one authorized notice from agents.channel_notices with the current user message.',
        request:{message_id:{type:'string',required:true},route_id:{type:'string',required:true}},
        response:{content:'Continuation result for the original project agent'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/tabs/:id', resource: 'agent', operations: ['read'],keywords:['查看子 agent 进展', 'agent 状态', '查看 Agent 进度', '查看其他项目 agent 在做什么', '跨项目读取 agent 进展'],
        description:'Read parent_tab_id, execution state and bounded collaboration excerpts of up to four recent public conversation entries for an owned or directly shared agent in an accessible project. Use the tab_id from the list response. Project, agent and Agent environment access are checked when reading.',
        response:{state:'Observed execution state or unknown',state_source:'agent_runtime | terminal | unavailable',state_observed_at:'ISO timestamp or null',session_status:'Persisted session lifecycle',has_unreturned_task:'Whether a tracked assignment awaits a result. Returned only for writable agents. This is dispatch context, not an acceptance guarantee.',messages:'Recent public entries with role, text, timestamp and phase when available. Other agents receive only excerpts (240 characters for a question, 360 for an answer, text_truncated when shortened), without history cursors.'},
        errors:{404:'The agent is missing or outside the current user’s access.'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/tabs/:id/controls', resource: 'agent', operations: ['controls'],description:'Read the current execution, pending selection, supported fields and model choices for the authorized target agent’s current binding. can_update reflects ownership, write access and editable controls.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/tabs/:id/controls', resource: 'agent', operations: ['update_controls'],keywords:['调整直属子 agent 推理强度', '切换子 agent 模型', '修改推理强度 Fast', '修改当前 agent 模型', '修改自己 agent 模型'],description:'Update an authorized tab with effective write access in place using its bound account or Provider engine catalog. The current model request continues. Result status is applied, saved for recovery, submitted pending confirmation, unsupported, rejected or unknown.',
        request:{request_id:{type:'string',required:true},execution:{type:'object',required:true,description:'At least one of model_id, reasoning_effort or service_tier. Use model and tier IDs returned by GET; default resets the speed tier.'}}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/tabs/:id/environments', resource: 'agent', operations: ['environments'],keywords:['列出可切换的 Codex 账号', '查询目标账号模型'],description:'List visible Codex environments for an accessible agent, its current binding and native ID. Optional environment_id returns the background model snapshot for a controllable target. can_switch reports write eligibility. Channels uses its bound platform user directly for target reads. The switch checks whether the native conversation is idle.',
        response:{tab_id:'Agent ID',current:'Current environment ID',native_id:'Current native conversation ID or null',can_switch:'Write eligibility',environments:'id, name, kind, enabled, can_control and optional system_username for controllable accounts',models:'AgentModel[] when environment_id is supplied',state:'Snapshot state when a target is supplied',default_model:'Configured target default or null',checked_at:'Last successful collection time or null'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/tabs/:id/environments', resource: 'agent', operations: ['switch_environment'],keywords:['切换 Codex 账号', '批量切换 agent 账号', '更换 Codex 账户', 'switch codex account'],description:'Switch an authorized idle Codex agent with effective write access using the existing history-preserving transfer. Channels uses its bound platform user directly for target writes. Running conversations and stale native identities are rejected. Check the operation receipt before retrying.',
        request:{request_id:{type:'string',required:true},environment_id:{type:'string',required:true},expected_native_id:{type:'string',required:true},model:{type:'string',required:false,description:'When omitted together with effort and provider, preserve the source model and reasoning effort.'},effort:{type:'string',required:false,description:'Provide together with model for an explicit target selection.'},provider:{type:'string',required:false,description:'Optional Provider for an explicit model and effort.'}},
        response:{request_id:'Operation ID',state:'pending or settled',result:'applied, unchanged, rejected or unknown. Applied includes the environment_id and native_id.'},
        errors:{400:'Invalid request. fields lists parameters that need correction.'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/invoke-batch', resource: 'api', operations: ['batch'],keywords:['批量并行操作', '批量切换 agent 账号', 'parallel batch operations'],
        description:'Run up to 32 regular Agent Docs tool calls as the current agent user. Independent targets run with bounded parallelism. Calls sharing an agent, schedule, or explicit sequence run in input order. Readable under the same Agent API permission as MCP. Each call checks its own read or write permissions and write identity.',
        request:{calls:{type:'array',required:true,description:'List of {tool, arguments, sequence?}. Unknown tools and nested batches are rejected per item.'}},
        response:{results:'Per-call entries in input order. Each includes index, status and a result or error. Complete results share a 10500-byte budget. Retry a truncated describe alone using its endpoint_id. Truncated receipts preserve the available state and error code, including not_started. For agents.controls they also retain the available loaded and execution.service_tier fields.'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/invoke', resource: 'api', operations: ['call'],keywords:['按目录调用平台接口', '执行平台 API'],description:'Call a published JSON endpoint marked invoke=true as the agent’s platform user or the local scheduled program owner. The actual dashboard handler checks permissions and resources. Reads accept optional select data paths and path and query parameters and return data. Writes require request_id for an operation receipt. The API catalog reports transport and parameter guidance for other endpoints.',
        request:{resource:{type:'string',required:false,description:'Pass with operation instead of endpoint_id.'},
          select:{type:'string[]',required:false,description:'GET only. Up to 16 non-overlapping data paths, max depth 6. Arrays keep order. Continuation fields are preserved. Unselected runtime probes may be skipped. Request busy and verified to check account availability.'},
          operation:{type:'string',required:false,description:'Exact action. Omit body for pause and resume.'},
          endpoint_id:{type:'string',required:false,description:'Exact METHOD /api/path. Use alone as the selector.'},path_params:{type:'object',required:false},query:{type:'object',required:false,description:'HTTP query fields accept string, number or boolean values.'},body:{type:'object or null',required:false,description:'Accepted for writes.'},request_id:{type:'string',required:false,description:'Required for writes only.'}},
        errors:{400:'Invalid arguments. fields identifies what to fix and expected_path_params lists template keys for a path error.',401:'Invalid or expired credential',403:'Permission denied',404:'Endpoint not visible',422:'Requires a dedicated client'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/inbox', resource: 'message', operations: ['inbox'],keywords:['查看协作收件箱', '收取子 agent 回传结果', '读取子任务阻塞'],description:'Read the current agent’s handoffs in receipt order with verified source, message id, reply reference, optional batch_id and next_cursor. Native child questions, approval requests and errors are stored as internal blockers for the parent agent.',
        request:{cursor:{type:'string',required:false,description:'Pass next_cursor to continue.'}},
        response:{messages:'Up to 50 received messages in receipt order.',next_cursor:'Next page cursor or null.'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/inbox/:id', resource: 'message', operations: ['read'],description:'Read one submitted, queued or stored handoff addressed to the source agent, including batch replies before the parent wakes.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/batches', resource: 'batch', operations: ['open'],keywords:['并行派工', '新建协作批次', '批量收取子任务结果'],description:'With a write-capable agent credential, open a result collection batch for the current agent. Notification-only events cannot open batches. Body: request_id and optional timeout_seconds (default 1800). Result: batch_id and deadline_at.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/batches/:id/seal', resource: 'batch', operations: ['seal'],keywords:['渠道批次汇报', '合并项目回传'],description:'Close batch registration. Notification-only events cannot seal batches. Body: request_id. On completion or deadline the parent receives one wake. Channels queues one consolidated report for the batch. Urgent blockers can be delivered separately. A read-only report waits for active work and queued follow-ups to finish before taking the channel write lock. Late results remain readable in the inbox.'},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/batches/:id', resource: 'batch', operations: ['read'],keywords:['批次唤醒被拒绝'],description:'Read an owned batch’s deadline, sealed state, wake_status, wake_reason and wake_error with per-task message_id, delivery and result_message_id. Channel wake rejection distinguishes revoked access, account change and native conversation change. Stored results remain readable.'},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/execution-options', resource: 'agent', operations: ['execution_options'],description:'Return source_execution and launch settings for the source agent’s bound Provider or account only. Optional agent_id filters results and include_quota=true adds available quota.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/tabs', resource: 'agent', operations: ['create'],keywords:['新建子 agent', '创建子 Agent', '启动子 agent'],description:'Create and launch one agent in the source project using the same Agent, Provider and account as the source agent. Notification-only events cannot create agents. Body: request_id, name, optional execution, initial_message, direct_reply (only for channel tasks when the user explicitly requests direct replies), batch_id (requires initial_message) and retain_child_tab_ids. A child_cleanup_required 409 includes cleanup_candidates and means the operation has not started. A different agent_id or environment_id is rejected before launch. The platform checks model settings before sending the first task.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/tabs/:id/delete', resource: 'agent', operations: ['close'],keywords:['关闭协作 agent', '删除子 agent', '关闭前停用定时任务', '回收渠道创建的空闲 agent'],description:'Close another authorized agent belonging to the same user and project. Body: request_id, optional delete_history (default false), or reviewed_result_id to close an idle direct child after reviewing its latest result. A Channel can also close an idle project agent it created with reviewed_result_id and retained history. A rejected child_close_not_ready means the result or current work must be checked again. A rejected scheduled_tasks_enabled result requires pausing all enabled tasks targeting the agent and retrying with a new request ID. Explicit history removal runs in the background and can be tracked via GET /api/agent-docs/operations/:id. No cascade to child agents.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/tabs/:id/stop', resource: 'agent', operations: ['stop'],description:'Stop a confirmed native turn in a direct child agent using request_id, native_id and turn_id. Use the identities from an internal blocker. Accepted means interruption requested; verify the current turn is finished before reassigning.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/messages', resource: 'message', operations: ['send'],keywords:['派发任务', '向子 agent 发送消息', '回传任务结果', '跨项目发消息', '渠道派工直发', '轮后投递', '重复回传结果', '待回传任务补充通知'],description:'Deliver text to target_tab_ids or to the original sender using reply_to. The instance processes up to four ordinary sends concurrently. A target rejected because the delivery queue is full has not been submitted. Both agents must belong to the same user and remain authorized for their respective project and session. Body: request_id, text, optional intent and batch_id (only with direct task dispatch), retain_child_tab_ids for reviewed children to keep, and after_current_turn=true to queue a direct delivery through the native follow-up API. Direct task dispatch can return child_cleanup_required before submission. Outstanding work blocks guarded brief compaction except for a note reply to a later accepted note, progress or blocker from the target with a single confirmed assignment from this sender. The original task remains open until its own result arrives. While the target is running, an advisory send reminder allows either delivery mode to proceed through native input. An explicit automatic rule still applies before submission. When a matched rule can be resolved, the platform attempts brief compaction of up to five recent turns with MCP history guidance in the target agent, archives and deletes the previous conversation, and retries with the same message ID. After a definitive Codex subscription quota or ChatGPT account model rejection, authorized alternate subscriptions are attempted without checking quota snapshots. Another explicit subscription quota or account model rejection advances to the next account. Other definite failures retry on the same account up to five times with exponential backoff. Uncertain delivery uses the same backoff for receipt lookup without resubmitting. Successful direct deliveries report guard_action=brief. Replies to a batched task are stored immediately. A second result for the same reply_to returns status=rejected and code=result_already_reported while the first delivery is accepted or uncertain. Retry with the original request_id. Send corrections as blocker replies. A blocker reply additionally attempts immediate input and reports wake_status. Channel tasks default to asynchronous superAgent coordination. Channels may dispatch only during user input or a verified reply to a task or batch linked to that chat’s original user message. Missing or legacy links never confer authority. Project notifications and scheduled results are notification-only (403 for collaboration). Use a user-facing final answer, channel_update or NO_REPLY for silence. Set direct_reply=true only for an explicit user request to send project progress, blockers and results directly to the originating chat. For batches set the same mode for every task. Notes stay internal. For other agents an ordinary reply outside a batch is delivered immediately.'},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/operations/:id', resource: 'operation', operations: ['read'],description:'Read settled or partial receipts for a request_id owned by the source agent.'},
      {
        category: 'Agents', method: 'GET', path: '/api/codex/environments', resource: 'codex_account', operations: ['list'],
        description: 'List Codex Engines available to the current account. API Key requests also require platform settings read permission.',
      },
      {
        category:'Agents', method:'GET', path:'/api/claude/environments/:id/insights', resource: 'claude_account', operations: ['insights'],
        keywords:['查询 Claude Provider 用量报表','Claude Code 按项目查询 Token 费用','Claude 采集异常和估价覆盖率','按日期分页查询 Claude 用量'],
        description:'Read local Claude Provider usage by project and model. Requires administrator, agent_api read and an enabled, visible environment. Excludes inherited requests. Local USD and CNY labels share one numeric display scale.',
        request:{id:{type:'string',required:true,description:'ID from GET /api/claude/environments.'},granularity:{type:'day | hour',default:'day'},
          dimension:{type:'hour | day | week | month | total | project | model',description:'Use paged groups. Week starts Monday. Month and week extend to calendar boundaries.'},
          from:{type:'YYYY-MM-DD',description:'Inclusive local start'},to:{type:'YYYY-MM-DD',description:'Inclusive local end'},
          project:{type:'project id'},model:{type:'model id'},search:{type:'project, path or model substring'},
          filters:{type:'JSON string',description:'label/cwd: text. input/cached/uncached/hit/reasoning/output/total: min/max strings after grouping.'},
          sort:{type:'filter column'},direction:{type:'asc | desc'},page:{type:'zero-based integer',default:0},limit:{type:'1..100',default:10},
          version:{type:'string',description:'Return the previous version on subsequent pages. Changed versions restart at the root page.'},parent:{type:'group key string',description:'Expand one group with its version.'}},
        response:{usage:'groups, page, total, version, range, summary for the whole selection, sources across history, agent inventory, checked_at, timezone, initialized, partial, api_pricing.today independent of selection. Legacy granularity returns flat rows. Unknown prices stay null.'},
        errors:{400:'Invalid report parameters',403:'Administrator and Agent API read required',404:'Provider unavailable',503:'Report worker unavailable'},
      },
      {
        category:'Agents', method:'GET', path:'/api/claude/environments/:id/balance', resource: 'claude_account', operations: ['balance'],
        keywords:['查询 Claude Provider 钱包余额','Claude Code 今日实际扣费'],
        description:'Read the wallet of a supported Claude Provider. Requires administrator, agent_api read and an enabled, visible environment.',
        request:{id:{type:'string',required:true,description:'ID from GET /api/claude/environments.'},refresh:{type:'1',description:'Bypass the 60 second success cache.'}},
        response:{status:'available, unsupported or unavailable. Optional origin, amount, currency, todayActualCost, checkedAt and error. stale and lastSuccessAt indicate a prior success after a transient failure. Missing amounts are unknown.'},
        errors:{400:'Invalid refresh',403:'Administrator and Agent API read required',404:'Provider unavailable',409:'Configuration changed',503:'Wallet queue full'},
      },
      {
        category: 'Agents', method: 'GET', path: '/api/codex/environments/:id/insights', resource: 'codex_account', operations: ['insights'],
        keywords: ['按日期查 Codex 账号额度消耗项目', 'Codex 账号用量明细', '每小时消耗金额', '参考估价', 'Codex 渠道用量归属', 'superAgent 用量统计', '平台内与待确认 Token', '未分摊额度', '周额度项目分摊', 'Codex subscription quota usage by project date'],
        description: 'Read an in-memory Codex account report by local date, project, and model. The collector generates reports in the background. Large direct HTTP responses support gzip negotiation. Requires an administrator with Agent API read access and access to the selected environment. Model actual_quota values estimate shares of observed account changes using reference costs.',
        request: {
          id: { type: 'string', required: true, description: 'Engine ID from GET /api/codex/environments.' },
          include_rankings:{type:'boolean',required:false,description:'For periods, include compact usage.rankings on the first unfiltered page when available. Otherwise request view=rankings.'},
          start_ms:{type:'integer',required:false,description:'For rankings only, inclusive period timestamp in milliseconds. Supply with end_ms. Daily labels use UTC midnight.'},
          end_ms:{type:'integer',required:false,description:'Inclusive last ranking period timestamp.'},
          view: { type:'periods | rankings', required:false, description:'Rankings return one row per project or model with kind, key, label, optional path, tokens, amount (USD), api_amount and quota. Periods return one total per day or hour with tokens, actual_quota (percentage points, null if unknown) and project_count. Omit for project/model details.' },
          granularity: { type: 'day | hour', required: false, default: 'day' },
          from: { type: 'YYYY-MM-DD', required: false, description: 'Inclusive start date in the reported usage timezone.' },
          to: { type: 'YYYY-MM-DD', required: false, description: 'Inclusive end date in the reported usage timezone.' },
          limit: { type: 'integer', required: false, description: 'Page size from 1 to 100. Any date or paging argument selects paginated mode with a default of 100 rows.' },
          offset: { type: 'integer', required: false, description: 'Start at 0. Continue from usage.next_offset using the same query.' },
          version: { type:'string',required:false,description:'Pass usage.version on subsequent pages to pin the date range, dimension and snapshot.' },
        },
        response: { usage: 'Period summaries omit cwd and models. Detail rows retain cwd. estimated_usd sums priced receipts even for partial coverage. Check usd_coverage.covered and total. Optional usd_references lists included proxy estimates by reason (spark or missing_model), reference model, requests and amount. Never add them again. Missing hours are not zero. OpenAI context bands and Fast prices apply per request before daily and hourly aggregation. A retained history state preserves prior totals when historical records cannot be fully reconciled. Group rows with optional super_agent {id, name} under the virtual project superAgent, then by stable agent id across current and legacy paths. Other rows group by cwd. Usage rows, timezone, checked_at, partial status, and quota_hours for the selected dates. report_generated_at identifies a completed snapshot. report_pending=true and empty rows indicate initial generation. Include each quota_hours sample once across pages. Includes summary.total_tokens across the full selected snapshot (null when unknown), total_rows, version and next_offset or null. Read until null even for the default selection. With quota_basis=interval sum model shares directly. Reset timestamps may differ by one second only before both deadlines. quota_range covers all intervals, with observed and unallocated points, seconds of coverage and gap count. unallocated_reasons breaks down points by no_receipt, unknown_weight, pending and identity. gap_reasons counts intervals by gap, window, zero_shift, rollback and identity. Unfiltered source_tokens reports platform and pending totals when available. external=null means insufficient evidence.' },
        errors: { 413:'Narrow the ranking range',503:'Ranking readers busy',409:'Snapshot expired. Discard prior pages and restart.',400: 'Invalid date range, granularity, or page parameters', 403: 'Administrator or Agent API read permission required', 404: 'Account unavailable or not visible' },
      },
      {
        category: 'Agents', method: 'GET', path: '/api/codex/balance-groups/:group/insights', resource: 'codex_account', operations: ['group_insights'],
        keywords: ['Codex 上游用量', 'Codex 余额分组报表', '余额分组渠道用量', 'Codex API provider group usage'],
        description: 'Read the background-generated usage report for Codex API engines sharing an upstream. Large direct HTTP responses support gzip negotiation. Requires an administrator with Agent API read access and access to the selected group.',
        request: {
          group: { type: 'string', required: true, description: 'Balance group identifier from the list of available Codex engines.' },
          from:{type:'YYYY-MM-DD',required:false},to:{type:'YYYY-MM-DD',required:false},
          version:{type:'string',required:false},offset:{type:'integer',required:false},limit:{type:'integer',required:false},
          include_rankings:{type:'boolean',required:false,description:'For periods, include compact usage.rankings on the first unfiltered page when available. Otherwise request view=rankings.'},
          start_ms:{type:'integer',required:false,description:'For rankings only, inclusive period timestamp in milliseconds. Supply with end_ms. Daily labels use UTC midnight.'},
          end_ms:{type:'integer',required:false,description:'Inclusive last ranking period timestamp.'},
          view: { type:'periods | rankings', required:false, description:'Rankings return one row per project or model with kind, key, label, optional path, tokens, amount (USD), api_amount and quota. Periods return one total per day or hour with tokens, actual_quota (percentage points, null if unknown) and project_count. Omit for project/model details.' },
          granularity: { type: 'day | hour', required: false, default: 'day' },
        },
        response: { usage: 'Period summaries omit cwd. Detail rows retain cwd. Group rows with optional super_agent {id, name} under the virtual project superAgent, then by stable agent id across current and legacy paths. Other rows group by cwd. Usage rows and coverage, summary.total_tokens, total_rows, version and next_offset. Continue with version and offset. report_generated_at identifies a completed snapshot. An initial report can return report_pending=true and empty rows.' },
        errors: { 413:'Narrow the ranking range',503:'Ranking readers busy',400:'Invalid range or page',409:'Restart pagination',403: 'Administrator or Agent API read permission required', 404: 'Unknown or inaccessible group' },
      },
      {
        category:'Agents',method:'GET',path:'/api/agent-quota/:agent', resource: 'agent', operations: ['quota'],
        keywords:['查看 Agent 额度','查看 Codex 周额度'],
        description:'Read account quota for a registered Agent. For Codex, read the persisted weekly quota snapshot and acquisition time. Background collection runs every five minutes. refresh=true only rereads this cache for Codex.',
      },
      {
        category:'Agents',method:'GET',path:'/api/codex/environments/:id/reset-credits', resource: 'codex_account', operations: ['reset_credits'],
        keywords:['查询 Codex 消费 Credits 余额','查看 Codex 账号重置卡和有效期'],
        description:'Read a Codex account’s cached credit balance, quota windows and earned reset cards.',
        request:{id:{type:'string',required:true,description:'Codex account environment ID'}},
        response:{
          usageCredits:'{balance: string | null, unlimited: boolean} | null. Null means no balance or unlimited status was reported. The balance string preserves upstream precision.',
          resets:'Earned reset card count and available expiry details, or null',
          account:'Account email and plan',windows:'Rate-limit windows',
          checked_at:'Last successful collection time or null',stale:'Whether the cache is stale',pending:'Whether the cache is empty',error:'Latest collection error or null',
        },
        errors:{403:'Administrator and Agent API read permission required',404:'Unknown or inaccessible account'},
      },
      {
        category:'Agents',method:'POST',path:'/api/codex/environments/:id/reset-credits/redeem', resource: 'codex_account', operations: ['redeem'],
        keywords:['Codex 重置额度','使用 Codex 重置卡'],
        description:'Redeem one earned reset card and collect the selected account’s updated quota. The administrator confirms in the dashboard.',
        request:{
          id:{type:'string',required:true,description:'Codex account environment ID'},
          expected_email:{type:'string',required:true,description:'Account displayed at confirmation'},
          request_id:{type:'string',required:true,description:'UUID; reuse it to check the same attempt'},
        },
        response:{
          outcome:'reset | alreadyRedeemed | nothingToReset | noCredit | unknown',
          refreshed:'Whether the account status was collected successfully after the attempt',
          status:'Account status snapshot, including the quota windows and earned reset cards',
        },
        errors:{400:'Invalid request',403:'Administrator browser session required',404:'Unknown or inaccessible account',409:'Account changed, unavailable for redemption, or busy',503:'Live account check failed before redemption'},
      },
      {
        category:'Agents',method:'GET',path:'/api/scheduled-tasks/agent-quota?project_id=:projectId&agent_id=:agentId', resource: 'scheduled_task', operations: ['quota'],
        keywords:['查询定时任务 Codex 额度','项目 Agent 额度'],
        description:'Read quota after checking project access and permission to use the selected agent. Supply agent_id=codex for Codex.',
        request:{project_id:{type:'string',required:true},agent_id:{type:'string',required:true}},
        response:{quota:'Quota snapshot or null with reason=not_applicable.'},
        errors:{400:'Missing or invalid query fields.',403:'Agent access denied.',404:'Project not visible or agent not registered.',503:'Quota unavailable.'},
      },
    ],
    tips: [
      'Reviewed sharing: GET /api/sessions/:id/access. For requires_review=true, confirm the excerpt with the creator, then PUT /api/sessions/:id/access/:userId with '+JSON.stringify({level:'read',shared_history:'Approved excerpt'})+'. The recipient opens shared_session_id.',
      'Agent Docs lookup: a launched agent can discover the exact contract with GET /api/agent-docs/apis?resource=scheduled_task&operation=runs. Use the credential stated for the selected operation.',
      'Read another project’s agent through the agents MCP tool. Use list with the target project_id, then read with the returned tab_id. The current user must own the target agent and have access to it.',
      'Knowledge: use scope=private-platform for personal knowledge across projects or scope=private-project for the current project. Owners can grant read access with memory.grant or skill.grant. Search GET /api/agent-docs/knowledge from a launched agent, then read the matching item with owner_id if returned. Search summaries include agent_read_count. Continue with offset=next_offset. For memory recovery read history=1, then restore the selected retained revision with the current base_revision. Save a verified change with write-knowledge and inspect it in Skills → Shared Knowledge.',
      'Agent Docs dispatch: GET /api/agent-docs/tabs?children=true&include_ended=true, review cleanup_review entries and reuse suitable agents. Close finished agents with history retained or name the children being retained in retain_child_tab_ids. Create a child only if no existing agent fits.',
      'Diagram export example: POST /api/diagrams/render with '+JSON.stringify({type:'mermaid',content:'pie showData\n "通过" : 570\n "待复核" : 30',theme:'light',width:860,scale:2})+'. Use items[0].png or items[0].svg with agent-docs call-transport within five minutes.',
      'Agent Docs send example: POST /api/agent-docs/messages with '+JSON.stringify({request_id:'send-review',target_tab_ids:['review-tab-id'],intent:'task',text:'Review the change and report the findings'})+'. A submitted receipt with guard_action=brief means the platform continued the target conversation with brief history and delivered the original message. Check the original request_id if the receipt is unknown. Report a single result per task.',
      'Feedback MCP example: call feedback with {"action":"record","happened":"The outer dialog scroll returned after switching views","impact":"The user repeated the same requirement","evidence":"Commit 2cfe6fa6 adds a regression test for outer overflow"}.',
      'Feedback: GET /api/agent-docs/feedback?time_field=updated_at&from=2026-12-01&to=2026-12-08 includes revisions to older records in the selected window.',
      'Channel example: a subscribed project reports a new commit. Notify the user if relevant or return NO_REPLY. Do not ask another agent to verify the commit.',
      'Agent Docs child question example: send a blocker referencing the original task message. The parent resolves it internally or consolidates questions in its own conversation, then answers through an internal handoff.',
      'Agent Docs child agent example: POST /api/agent-docs/tabs with '+JSON.stringify({request_id:'child-review',name:'Review',initial_message:'Review the change and report the findings'})+'. Omit execution to inherit the source Agent, Provider and account.',
      'Agent Docs in-place settings example: GET /api/agent-docs/tabs/:id/controls, then POST to the same path with '+JSON.stringify({request_id:'raise-review-effort',execution:{reasoning_effort:'high'}})+' if the target model supports that effort.',
      'Agent Docs batch example: open via POST /api/agent-docs/batches with '+JSON.stringify({request_id:'open-reviews',timeout_seconds:1800})+', reuse result.batch_id on each task dispatch, then POST /api/agent-docs/batches/:id/seal with an independent request_id.',
      'Batch input example: POST /api/sessions/:id/input with '+JSON.stringify({input:'one\n\ntwo',source:'conversation',client_id:'unique-batch-id',batch:[{length:3,attachments:0},{length:3,attachments:0}]}),
      'The output fields from display and execute are CLEAN TEXT — read them directly; do not strip ANSI or parse raw PTY data.',
      'Notification reply example: POST /api/sessions/:id/input with '+JSON.stringify({input:'Use the isolated environment',source:'conversation',client_id:'notification-reply-id',expected_native_id:'opaque-native-id',expected_environment_id:'native'}),
      'POST /api/sessions/:id/input submits a follow-up immediately, including while busy or execute is pending. It does not interrupt work. Use execute only when you need to wait for output.',
      'For interactive prompts, read promptType and choices from state to decide what to send.',
      'Prefer explicit input. An empty input string is valid and intentionally sends Enter, which may accept a prompt default.',
      'Use literal waitFor text for commands with known output to get faster responses.',
      'Increase quiescenceMs for slow commands (e.g. builds, installs) to avoid premature completion.',
      'Use GET /api/sessions/:id/display for read-only monitoring — it returns rendered output + state in one call with cursor-based incremental polling.',
      'The display endpoint cursor is opaque — save it from the response and pass it back as ?since= to get only new content.',
    ],
    operationalGuidance: {
      responsiveness: {
        description: 'Clients controlling sessions in Agents should run a periodic health check to avoid getting stuck on long-running commands or unresponsive sessions.',
        recommendation: 'Run a 30-second cron/interval that polls GET /api/sessions to check for stuck sessions and GET /api/sessions/:id/state for any session you are actively managing.',
        checkLogic: [
          'If an execute request has waited too long, POST /api/sessions/:id/cancel cancels that wait only; it does not interrupt the CLI process.',
          'If the underlying CLI process is intentionally running a long command, keep polling display. Use the normal terminal/session controls if a user-authorized interrupt is required.',
          'If a session you started is no longer in the sessions list or has status "failed", it crashed — check if it auto-resumed (status "running" with same id) or start a new one.',
          'Never let a single exec call block your main loop for more than 60 seconds. Use the timeout parameter (default 30s) and handle "timeout" status gracefully.',
        ],
      },
      execTimeouts: {
        description: 'Always set explicit timeouts on execute calls. Long-running shell commands can hang indefinitely.',
        defaults: { timeout: 30000, quiescenceMs: 2000 },
        forSlowCommands: { timeout: 120000, quiescenceMs: 5000 },
      },
      crashRecovery: {
        description: 'Agents automatically resumes crashed native sessions that have a captured native conversation ID.',
        agentAction: 'After a server restart, poll GET /api/sessions?status=running to discover auto-resumed sessions. Your session IDs remain stable.',
      },
    },
  } as const;
}

export const agentRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('onClose',async()=>{await closeAccountTransports();});
  app.addHook('onClose',async()=>{for(const descriptor of agentDescriptors())await getAgent(descriptor.id).stream.shutdown?.();});
  const retryAgent=(nativeId:string)=>{
    const rows=getDb().prepare('SELECT * FROM sessions WHERE native_session_id=? OR codex_session_id=? OR claude_session_id=?').all(nativeId,nativeId,nativeId) as import('../services/session-manager.js').Session[];
    const providers=new Set(rows.map(row=>agentForSession(row).descriptor.id));if(providers.size!==1||!rows.length)throw Error('重试目标不明确');
    const session=rows[0];return {adapter:agentForSession(session),context:sessionAgentContext(session)};
  };
  const retries=new ConversationRetryManager(getDb(),{quotaHandoff:{
    matches:(id,error)=>{const session=getSession(id);return !!session&&matchesQuotaHandoff(session,error);},
    run:(job,current)=>resumeQuotaFailedTurn(job,current,recordChannelContinuation),
  },inspect:native=>retryAgent(native).adapter.retry.inspect(native),start:async(native,failed,client,job,sourceClients)=>{
    const adapter=retryAgent(native).adapter;
    const rollback=recordChannelContinuation(job,sourceClients,native);
    const rollbackSchedule=prepareScheduledInputContinuation(job.session_id,sourceClients,client)?.();
    try{return await adapter.retry.start(native,failed,client);}
    catch(error){
      if(error instanceof RetrySuperseded||(error as {submission?:string}|null)?.submission==='rejected'){
        rollback?.();
        rollbackSchedule?.();
      }
      throw error;
    }
  },observe:(native,emit,onFailure)=>{const {adapter,context}=retryAgent(native);return adapter.stream.observe({...context,streamFormat:'state'},emit,onFailure);},allowed:(id,userId,nativeId)=>{
    const session=getSession(id);
    return !!session&&agentForSession(session).descriptor.capabilities.retry&&nativeConversationId(session)===nativeId&&session.status==='running'&&canAccessAgentSession(userId,id)&&userHasPermission(userId,'agent_api','write');
  }});
  const monitorBinding=(session: ReturnType<typeof getSession>)=>{
    if(!session?.created_by_user_id||!agentForSession(session).descriptor.capabilities.retry)return;
    const native=nativeConversationId(session);
    if(native)return {sessionId:session.id,userId:session.created_by_user_id,nativeId:native};
  };
  const monitorSession=(session: ReturnType<typeof getSession>)=>{
    const binding=monitorBinding(session);
    if(binding)retries.monitor(binding.sessionId,binding.userId,binding.nativeId);
  };
  const stopMonitoringChanges=subscribe(event=>{
    if(!event.session_id)return;
    if(event.type==='session_end'){
      if(getSession(event.session_id)?.status!=='running')retries.unmonitor(event.session_id);
    }else if(['session.identity','session_start','session_resume','session_reconnect','conversation_new'].includes(event.type)){
      monitorSession(getSession(event.session_id));
    }
  });
  app.addHook('onClose',async()=>{stopMonitoringChanges();retries.close();});
  app.addHook('onListen',async()=>{
    const rows=getDb().prepare(`SELECT id,created_by_user_id,agent_id,cli_type,native_session_id,codex_session_id,claude_session_id
      FROM sessions WHERE status='running' AND created_by_user_id IS NOT NULL ORDER BY updated_at DESC`).all();
    const bindings=[];
    for(const session of rows){
      const binding=monitorBinding(session as NonNullable<ReturnType<typeof getSession>>);
      if(binding)bindings.push(binding);
    }
    retries.restoreMonitors(bindings);
  });
  let stopNativeEngineRecovery: (() => Promise<void>) | undefined;
  app.addHook('onClose', async () => { await stopNativeEngineRecovery?.(); });
  app.addHook('onListen',async()=>{
    void import('../services/agents/codex/environments.js').then(({restoreActiveTerminalTransports})=>restoreActiveTerminalTransports()).catch(()=>{});
    if(!config.manageCodexEngines)return;
    stopNativeEngineRecovery = startNativeCodexEngineRecovery({
      onError: err => app.log.warn({err}, '原生 Codex Engine 自动恢复失败，将重试'),
      onRecovered: ({pid}) => app.log.info({pid}, '原生 Codex Engine 已自动恢复'),
    });
    try{
      const {initializeManagedCodexEngines}=await import('../services/agents/codex/management.js');
      let providerFailures = 0;
      await initializeManagedCodexEngines((providerId, message) => {
        providerFailures++;
        app.log.warn({providerId, detail: message}, '独立 Codex Provider Engine 启动失败');
      });
      if (providerFailures) app.log.warn({providerFailures}, '部分 Codex Provider Engine 未就绪，原生 Engine 自动恢复已启用');
      else app.log.info('Codex Engine 启动检查通过，原生 Engine 自动恢复已启用');
    }catch(error){
      app.log.error({err:error},'Codex Engine 初始化失败');
    }
  });
  app.addHook('preHandler', async (req, reply) => {
    const required=(req.method === 'GET' && !req.routeOptions.url?.endsWith('/agent')) || req.routeOptions.url?.endsWith('/conversation/search') ? 'read' : 'write';
    if(!requirePermission(req, reply, 'agent_api', required))return;
    const id=(req.params as {id?:unknown}|undefined)?.id;
    if(typeof id==='string'&&req.routeOptions.url?.includes('/sessions/:id')&&getSession(id)&&!userCanAccessSession(req.user!.id,id,required)){
      const visible=userCanAccessSession(req.user!.id,id,'read');
      reply.code(visible?403:404).send({error:visible?'agent 权限不足':'Session not found',...visible?{required}:{}});
    }
  });
  registerDiagramRoutes(app);
  registerHistorySearch(app,presentConversationMessages);
  app.get<{Querystring:{view?:string}}>('/agent/capabilities',async(req,reply)=>{
    if (req.query.view==='agents') return {agents:agentDescriptors()};
    if (req.query.view!==undefined) return reply.code(400).send({error:'Unknown view',fields:['view']});
    return {...getAgentApiContract(),agents:agentDescriptors()};
  });
  app.get('/agent-management',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','read'))return;
    const agents=agentDescriptors();
    if (selectsOnly(req,'agents.agent.id')) return {agents:agents.map(agent=>({agent}))};
    const management=await Promise.all(agents.map(async agent=>({
      agent,
      state:await getAgent(agent.id).management.inspect(false).catch(error=>({error:error instanceof Error?error.message:'无法读取 Agent 配置'})),
    })));
    return {agents:management};
  });
  app.get('/agent-management/model-catalog',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','read'))return;
    try{return {models:await readAgentModelCatalog()};}
    catch(error){return reply.code(500).send({error:error instanceof Error?error.message:'读取模型资料失败'});}
  });
  app.get<{Params:{agentId:string}}>('/agent-management/:agentId',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','read'))return;
    try{return {state:await getAgent(req.params.agentId).management.inspect(false)};}
    catch(error){return reply.code(error instanceof Error&&(error as any).statusCode||400).send({error:error instanceof Error?error.message:'无法读取 Agent 配置'});}
  });
  app.post<{Params:{agentId:string};Body:{refresh?:boolean;all?:boolean;providerId?:string;endpoint?:string;apiKey?:string}}>('/agent-management/:agentId/detect-models',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{
      const agent=getAgent(req.params.agentId);
      if(agent.management.detectModels) return {models:await agent.management.detectModels(req.body)};
      if(agent.descriptor.id==='codex'){
        const {readCodexModels}=await import('../services/agents/codex/controls.js');
        return {models:await readCodexModels(req.body?.refresh===true)};
      }
      return reply.code(409).send({error:'当前 Agent 不支持独立模型探测'});
    }catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'模型探测失败'});}
  });
  app.post<{Params:{agentId:string};Body:{providerId?:string;endpoint?:string;apiKey?:string}}>('/agent-management/:agentId/detect-provider',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{
      const management=getAgent(req.params.agentId).management;
      if(!management.detectProvider)return reply.code(409).send({error:'当前 Agent 不支持协议探测'});
      return await management.detectProvider(req.body||{});
    }catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'Provider 探测失败'});}
  });
  app.get<{Params:{agentId:string}}>('/agent-management/:agentId/model-configs',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','read'))return;
    try{
      const management=getAgent(req.params.agentId).management;
      return {models:management.readModelConfigs?await management.readModelConfigs():[]};
    }catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'读取模型配置失败'});}
  });
  app.put<{Params:{agentId:string};Body:{models:Array<{provider?:string;model:string;contextWindow?:number|null;maxContextWindow?:number|null;effectiveContextWindowPercent?:number|null;supportsImages?:boolean}>}}>('/agent-management/:agentId/model-configs',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{
      const management=getAgent(req.params.agentId).management;
      if(!management.updateModelConfigs)return reply.code(409).send({error:'当前 Agent 不支持模型参数配置'});
      return {models:await management.updateModelConfigs(req.body?.models||[])};
    }catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'保存模型配置失败'});}
  });
  app.put<{Params:{agentId:string};Body:{values?:Record<string,string>;clear?:string[];restart?:boolean}}>('/agent-management/:agentId/environment',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{
      const management=getAgent(req.params.agentId).management;
      if(!management.updateEnvironment)return reply.code(409).send({error:'当前 Agent 不支持环境变量配置'});
      const environment=await management.updateEnvironment(req.body||{});
      if(req.body?.restart===true){const {restartAgentManagerForEnvironment}=await import('../services/agents/environment-store.js');restartAgentManagerForEnvironment();}
      return {environment};
    }catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'保存环境变量失败'});}
  });
  app.put<{Params:{agentId:string};Body:{models?:string[];defaultModel?:string|null;restart?:boolean}}>('/agent-management/:agentId/selected-models',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{
      const management=getAgent(req.params.agentId).management;
      if(!management.saveSelectedModels)return reply.code(409).send({error:'当前 Agent 不支持保存模型选择'});
      const environment=await management.saveSelectedModels(req.body?.models||[],req.body?.defaultModel||null);
      if(req.body?.restart===true){const {restartAgentManagerForEnvironment}=await import('../services/agents/environment-store.js');restartAgentManagerForEnvironment();}
      return {environment};
    }catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'保存模型选择失败'});}
  });
  app.put<{Params:{agentId:string};Body:{defaults?:Record<string,string|boolean|string[]|null>}}>('/agent-management/:agentId',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{return {state:await getAgent(req.params.agentId).management.update({defaults:req.body?.defaults})};}
    catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'保存 Agent 设置失败'});}
  });
  app.post<{Params:{agentId:string};Body:{action:string}}>('/agent-management/:agentId/action',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{return {state:await getAgent(req.params.agentId).management.action(req.body?.action)};}
    catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'Agent 操作失败'});}
  });

  app.post<{Params:{agentId:string};Body:{automatic?:boolean}}>('/agent-management/:agentId/grok-subscription/start', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    if (req.params.agentId !== 'codex') return reply.code(409).send({ error: '只有 Codex Provider 支持 Grok 订阅登录' });
    const local = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.raw.socket.remoteAddress ?? '');
    const { authUrl, sessionId, state, automatic } = await beginGrokLogin(req.user!.id, local && req.body?.automatic === true);
    return { authUrl, sessionId, state, automatic };
  });
  app.post<{Params:{agentId:string};Body:{sessionId:string;callback?:string;cancel?:boolean}}>('/agent-management/:agentId/grok-subscription/models', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    if (req.params.agentId !== 'codex') return reply.code(409).send({ error: '只有 Codex Provider 支持 Grok 订阅登录' });
    if (typeof req.body?.sessionId !== 'string' || (req.body.callback !== undefined && typeof req.body.callback !== 'string')) {
      return reply.code(400).send({error:'登录参数无效'});
    }
    const result = await previewGrokModels({owner:req.user!.id, sessionId:req.body.sessionId, callback:req.body.callback, cancel:req.body.cancel === true});
    if (!result.models) return result;
    const metadata = result.models.map(model => grokModelMetadata(model, grokCliBaseUrl));
    return { ...result, metadata };
  });
  app.post<{Params:{agentId:string};Body:{sessionId?:string;callback?:string;providerId?:string;name?:string;models?:string[];defaultModel?:string}}>('/agent-management/:agentId/grok-subscription/complete', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    if (req.params.agentId !== 'codex') return reply.code(409).send({ error: '只有 Codex Provider 支持 Grok 订阅登录' });
    const requestedId = req.body?.providerId?.trim() || '';
    const providerId = requestedId || nextGrokProviderId(readAgentManagement('codex').providers.map(item => item.id));
    const management = getAgent('codex').management;
    try {
      const result = await connectGrokProvider({
        owner: req.user!.id,
        models: req.body?.models,
        defaultModel: req.body?.defaultModel,
        sessionId: req.body?.sessionId ?? '',
        callback: req.body?.callback ?? '',
        providerId,
        name: req.body?.name?.trim() || (requestedId ? undefined : grokProviderName(providerId)),
        writer: {
          exists: readAgentManagement('codex').providers.some(item => item.id === providerId),
          persisted: () => readAgentManagement('codex').providers.some(item => item.id === providerId),
          createProvider: input => management.createProvider(input),
          updateProvider: (id, input) => management.updateProvider(id, input),
        },
      });
      const provider = (await management.inspect(false)).providers.find(item => item.id === providerId) ?? null;
      return { ...result, provider };
    } catch (error) {
      return reply.code((error as { statusCode?: number })?.statusCode || 400).send({ error: error instanceof Error ? error.message : 'Grok 订阅登录失败' });
    }
  });
  app.post<{Params:{agentId:string};Body:{automatic?:boolean}}>('/agent-management/:agentId/gemini-subscription/start', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    if (req.params.agentId !== 'codex') return reply.code(409).send({ error: '只有 Codex Provider 支持 Gemini 订阅登录' });
    const local = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.raw.socket.remoteAddress ?? '');
    const { authUrl, sessionId, state, automatic } = await beginGeminiLogin(req.user!.id, local && req.body?.automatic === true);
    return { authUrl, sessionId, state, automatic };
  });
  app.post<{Params:{agentId:string};Body:{sessionId:string;callback?:string;cancel?:boolean}}>('/agent-management/:agentId/gemini-subscription/models', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    if (req.params.agentId !== 'codex') return reply.code(409).send({ error: '只有 Codex Provider 支持 Gemini 订阅登录' });
    if (typeof req.body?.sessionId !== 'string' || (req.body.callback !== undefined && typeof req.body.callback !== 'string')) {
      return reply.code(400).send({error:'登录参数无效'});
    }
    try {
      const result = await previewGeminiModels({owner:req.user!.id, sessionId:req.body.sessionId, callback:req.body.callback, cancel:req.body.cancel === true});
      if (!result.models) return result;
      const metadata = result.models.map(model => grokModelMetadata(model, geminiCodeAssistBase));
      return { ...result, metadata };
    } catch (error) {
      return reply.code((error as { statusCode?: number })?.statusCode || 400).send({ error: error instanceof Error ? error.message : 'Gemini 订阅登录失败' });
    }
  });
  app.post<{Params:{agentId:string};Body:{sessionId?:string;callback?:string;providerId?:string;name?:string;models?:string[];defaultModel?:string}}>('/agent-management/:agentId/gemini-subscription/complete', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    if (req.params.agentId !== 'codex') return reply.code(409).send({ error: '只有 Codex Provider 支持 Gemini 订阅登录' });
    const requestedId = req.body?.providerId?.trim() || '';
    const providerId = requestedId || nextGeminiProviderId(readAgentManagement('codex').providers.map(item => item.id));
    const management = getAgent('codex').management;
    try {
      const result = await connectGeminiProvider({
        owner: req.user!.id,
        models: req.body?.models,
        defaultModel: req.body?.defaultModel,
        sessionId: req.body?.sessionId ?? '',
        callback: req.body?.callback ?? '',
        providerId,
        name: req.body?.name?.trim() || (requestedId ? undefined : geminiProviderName(providerId)),
        writer: {
          exists: readAgentManagement('codex').providers.some(item => item.id === providerId),
          persisted: () => readAgentManagement('codex').providers.some(item => item.id === providerId),
          createProvider: input => management.createProvider(input),
          updateProvider: (id, input) => management.updateProvider(id, input),
        },
      });
      const provider = (await management.inspect(false)).providers.find(item => item.id === providerId) ?? null;
      return { ...result, provider };
    } catch (error) {
      return reply.code((error as { statusCode?: number })?.statusCode || 400).send({ error: error instanceof Error ? error.message : 'Gemini 订阅登录失败' });
    }
  });
  app.post<{Params:{agentId:string};Body:{id?:string;name?:string;kind?:string;enabled?:boolean;apiKey?:string;fields?:Record<string,string|boolean|string[]|null>}}>('/agent-management/:agentId/providers',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{return {state:await getAgent(req.params.agentId).management.createProvider(req.body||{})};}
    catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'添加 Provider 失败'});}
  });
  app.put<{Params:{agentId:string;providerId:string};Body:{name?:string;kind?:string;enabled?:boolean;apiKey?:string;fields?:Record<string,string|boolean|string[]|null>}}>('/agent-management/:agentId/providers/:providerId',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{return {state:await getAgent(req.params.agentId).management.updateProvider(req.params.providerId,req.body||{})};}
    catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'保存 Provider 失败'});}
  });
  app.get<{Params:{agentId:string;providerId:string}}>('/agent-management/:agentId/providers/:providerId',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','read'))return;
    try{
      const management=getAgent(req.params.agentId).management;
      const provider=management.inspectProvider
        ? await management.inspectProvider(req.params.providerId)
        : (await management.inspect(false)).providers.find(item=>item.id===req.params.providerId)||null;
      return provider?{provider}:reply.code(404).send({error:'Provider 不存在'});
    }catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'读取 Provider 状态失败'});}
  });
  app.put<{Params:{agentId:string;providerId:string};Body:{name?:string;kind?:string;enabled?:boolean;apiKey?:string;fields?:Record<string,string|boolean|string[]|null>}}>('/agent-management/:agentId/providers/:providerId/update-stream',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    reply.hijack();
    reply.raw.writeHead(200,{
      'Content-Type':'application/x-ndjson; charset=utf-8',
      'Cache-Control':'no-store, no-transform',
      'X-Accel-Buffering':'no',
    });
    let closed=false;
    reply.raw.once('close',()=>{closed=true;});
    const send=(event:Record<string,unknown>)=>{if(!closed)reply.raw.write(`${JSON.stringify(event)}\n`);};
    send({type:'progress',stage:'start',message:'开始保存 Provider 配置',progress:0});
    try{
      const management=getAgent(req.params.agentId).management;
      await management.updateProvider(req.params.providerId,req.body||{},progress=>send({type:'progress',...progress}));
      const provider=management.inspectProvider
        ? await management.inspectProvider(req.params.providerId)
        : (await management.inspect(false)).providers.find(item=>item.id===req.params.providerId)||null;
      if(!provider)throw Object.assign(Error('Provider 状态在保存后不可用'),{statusCode:404});
      send({type:'complete',provider});
    }catch(error){
      send({type:'error',error:error instanceof Error?error.message:'保存 Provider 失败',status:(error as any)?.statusCode||400});
    }finally{
      closed=true;
      reply.raw.end();
    }
  });
  app.delete<{Params:{agentId:string;providerId:string}}>('/agent-management/:agentId/providers/:providerId',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{return {state:await getAgent(req.params.agentId).management.deleteProvider(req.params.providerId)};}
    catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'删除 Provider 失败'});}
  });
  app.post<{Params:{agentId:string;providerId:string};Body:{action:string}}>('/agent-management/:agentId/providers/:providerId/action',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{return {state:await getAgent(req.params.agentId).management.providerAction(req.params.providerId,req.body?.action)};}
    catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'Provider 操作失败'});}
  });
  app.post<{Params:{agentId:string;providerId:string};Body:{action:string}}>('/agent-management/:agentId/providers/:providerId/action-stream',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    const action=req.body?.action;
    if(!['start','stop','restart','enable','disable','test'].includes(action))return reply.code(400).send({error:'不支持的 Engine 操作'});
    reply.hijack();
    reply.raw.writeHead(200,{
      'Content-Type':'application/x-ndjson; charset=utf-8',
      'Cache-Control':'no-store, no-transform',
      'X-Accel-Buffering':'no',
    });
    let closed=false;
    reply.raw.once('close',()=>{closed=true;});
    const send=(event:Record<string,unknown>)=>{if(!closed)reply.raw.write(`${JSON.stringify(event)}\n`);};
    send({type:'progress',stage:'start',message:'开始执行 Engine 操作',progress:0});
    try{
      const management=getAgent(req.params.agentId).management;
      await management.providerAction(req.params.providerId,action,progress=>send({type:'progress',...progress}));
      const provider=management.inspectProvider
        ? await management.inspectProvider(req.params.providerId)
        : (await management.inspect(false)).providers.find(item=>item.id===req.params.providerId)||null;
      if(!provider)throw Object.assign(Error('Engine 状态在操作后不可用'),{statusCode:404});
      send({type:'complete',provider});
    }catch(error){
      send({type:'error',error:error instanceof Error?error.message:'Engine 操作失败',status:(error as any)?.statusCode||400});
    }finally{
      closed=true;
      reply.raw.end();
    }
  });
  app.post<{Params:{agentId:string};Body:{path:string;revealSensitive?:boolean}}>('/agent-management/:agentId/config-file',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','read'))return;
    try{
      const management=getAgent(req.params.agentId).management;
      if(!management.readConfigFile)return reply.code(409).send({error:'当前 Agent 不支持配置文件编辑'});
      return {file:await management.readConfigFile({path:req.body.path,content:'',revealSensitive:req.body.revealSensitive===true})};
    }
    catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'读取配置文件失败'});}
  });
  app.put<{Params:{agentId:string};Body:{path:string;content:string;expectedContent?:string|null}}>('/agent-management/:agentId/config-file',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{
      const management=getAgent(req.params.agentId).management;
      if(!management.writeConfigFile)return reply.code(409).send({error:'当前 Agent 不支持配置文件编辑'});
      return {file:await management.writeConfigFile(req.body)};
    }
    catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'保存配置文件失败'});}
  });

  app.get<{Params:{id:string};Querystring:{refresh?:string}}>('/sessions/:id/context-breakdown',async(req,reply)=>{
    const session=getSession(req.params.id);
    if(!session||!canAccessAgentSession(req.user!.id,session.id))return reply.code(404).send({error:'Session not found'});
    if(!requirePermission(req,reply,'agent_api','read'))return;
    if(req.query.refresh!==undefined&&req.query.refresh!=='true')return reply.code(400).send({error:'Invalid refresh flag'});
    const adapter=agentForSession(session),context=sessionAgentContext(session,{actorUserId:req.user!.id,force:req.query.refresh==='true'});
    if(!context.nativeId||!adapter.telemetry.contextBreakdown)return reply.code(409).send({error:'当前会话不支持上下文分类统计'});
    reply.header('Cache-Control','private, no-store');
    try{return {context:await adapter.telemetry.contextBreakdown(context)};}
    catch(error){return reply.code(Number((error as {statusCode?:number}).statusCode)||503).send({error:error instanceof Error?error.message:'上下文分类暂不可用'});}
  });
  app.get<{Params:{id:string}}>('/sessions/:id/tab-usage',async(req,reply)=>{
    const session=getSession(req.params.id);
    if(!session||!canAccessAgentSession(req.user!.id,session.id)||!canUseSessionEnvironment(session,req.user!.id))
      return reply.code(404).send({error:'Session not found'});
    const usage=await queryTabUsage(session);
    if(!canReturnSessionRead(req,session))
      return reply.code(404).send({error:'Session not found'});
    return reply.header('Cache-Control','private, no-store').send({usage});
  });
  app.get<{Params:{id:string};Querystring:{refresh?:string}}>('/sessions/:id/controls',async(req,reply)=>{
    const session=getSession(req.params.id);
    if(!session||!canAccessAgentSession(req.user!.id,session.id))return reply.code(404).send({error:'Session not found'});
    const adapter=agentForSession(session),context=sessionAgentContext(session);if(!context.nativeId)return reply.code(409).send({error:'当前会话尚未绑定原生会话'});
    const shared=userCanAccessSession(req.user!.id,session.id,'write');
    if(req.query.refresh!==undefined&&req.query.refresh!=='true')return reply.code(400).send({error:'Invalid refresh flag'});
    const data=await adapter.controls.read({...context,actorUserId:req.user!.id,sharedAccess:shared,force:req.query.refresh==='true'});
    let pending=readModelPreference(req.user!.id,session.id);const submittedAt=modelPreferenceSubmittedAt(req.user!.id,session.id);
    if(pending&&adapter.controls.confirmed?.(context,pending,data,submittedAt||'')){saveModelPreference(req.user!.id,session.id,null);pending=null;}
    const userId=req.user!.id;
    const canEdit=shared&&userHasPermission(userId,'agent_api','write');
    const canSelectModel=data.models.length>0&&(data.supports_model_recovery||data.loaded);
    const canNew=session.private_knowledge_state!=='isolated'&&session.created_by_user_id===userId&&isAdmin(userId)&&(data.loaded||data.supports_model_recovery&&!!data.model);
    const canEditFeature=(feature:string)=>{
      if(feature==='newConversation')return canNew;
      if(feature==='model'||feature==='effort')return canSelectModel;
      return data.loaded;
    };
    return reply.header('Cache-Control','private, no-store').send({...data,agent:adapter.descriptor,
      engine_targets:canEdit && canNew ? engineTargets(session,userId) : [],
      engine_transfer:engineTransferInfo(session.id,context.nativeId),
      can_edit_features:Object.fromEntries(Object.entries(adapter.descriptor.capabilities)
        .map(([feature,supported])=>[feature,supported&&canEdit&&canEditFeature(feature)])),
      pending,pending_status:pending?(submittedAt?'submitted':'saved'):null,
      can_edit:adapter.descriptor.capabilities.model&&canEdit&&canSelectModel});

  });
  app.put<{Params:{id:string};Body:unknown}>('/sessions/:id/controls',async(req,reply)=>{
    const id=req.params.id, userId=req.user!.id, session=getSession(id);
    if(!session||!canAccessAgentSession(userId,id))return reply.code(404).send({error:'Session not found'});
    if(!requirePermission(req,reply,'agent_api','write'))return;
    const adapter=agentForSession(session),context=sessionAgentContext(session,{actorUserId:userId,sharedAccess:true});
    const canControl=(target:typeof session)=>userCanAccessSession(userId,target.id,'write');
    if(!canControl(session))return reply.code(403).send({error:'只能修改自己的会话设置'});
    if(!context.nativeId)return reply.code(409).send({error:'当前会话不可修改，请先恢复会话'});
    const isPatch=!!req.body&&typeof req.body==='object'&&'execution' in req.body;
    const parsed=isPatch?inPlaceControlUpdate.safeParse(req.body):undefined;
    if(parsed&&!parsed.success)return reply.code(400).send({error:'无效的会话设置请求'});
    const patch=parsed?.data;
    const capabilities=adapter.descriptor.capabilities;
    if(!capabilities.model || patch?.execution.reasoning_effort!==undefined&&!capabilities.effort ||
      patch?.execution.service_tier!==undefined&&!capabilities.serviceTier){
      return reply.code(patch?422:409).send({error:'此 Agent 不支持修改所请求的模型参数'});
    }
    const stillCurrent=()=>{
      const current=getSession(id);
      return !!current&&nativeConversationId(current)===context.nativeId&&current.agent_environment_id===session.agent_environment_id
        &&current.project_id===session.project_id&&agentForSession(current).descriptor.id===adapter.descriptor.id
        &&canControl(current)&&canAccessAgentSession(userId,id)&&userHasPermission(userId,'agent_api','write')
        &&(!patch||(['running','detached','released'].includes(current.status)&&
          patch.expected_native_id===context.nativeId&&patch.expected_environment_id===(current.agent_environment_id||'native')));
    };
    const notify=()=>broadcastEphemeral({type:'session.controls',session_id:id,project_id:session.project_id??undefined});
    if(updatingControls.has(id))return reply.code(409).send({error:'此 agent 正在更新设置，请重新读取后再修改'});
    updatingControls.add(id);
    try {
      if(!stillCurrent())return reply.code(409).send({error:'agent 已切换对话、账号或运行状态，请重新读取'});
      if(req.body===null){saveModelPreference(userId,id,null);notify();return {ok:true,pending:null};}
      const data=await adapter.controls.read(context);
      const merged=patch?mergeExecutionSettings(data,capabilities,patch.execution,readModelPreference(userId,id)):req.body;
      const value=await adapter.controls.validate(context,merged);
      if(adapter.descriptor.id==='codex'&&value.provider&&value.provider!==data.provider)assertEnvironmentUse('codex','provider:'+value.provider,userId);
      if(value.provider&&(data.provider||patch)&&value.provider!==data.provider)return reply.code(409).send({error:'目标模型不属于当前 Provider'});
      if(!stillCurrent())return reply.code(409).send({error:'agent 已切换对话、账号或运行状态，请重新读取'});
      if(!data.loaded&&!data.supports_model_recovery)return reply.code(409).send({error:'当前 Agent 尚不支持保存恢复模型，请先恢复会话'});
      const settingAction=beginSessionAction(context,value.service_tier!==undefined&&value.model===data.model?'speed':'model',{
        dimensions:{model:value.model,speed:value.service_tier??null,environment:session.agent_environment_id??null,account:null},
      });
      if(!data.loaded){saveModelPreference(userId,id,value);notify();return {ok:true,pending:value,pending_status:'saved'};}
      try {
        const applied=await adapter.controls.apply(context,value,patch?{nextTurn:true}:undefined);
        if(!stillCurrent())throw Error('设置提交后目标会话已变化，请重新读取');
        const pending=applied.pending===true?value:null;
        saveModelPreference(userId,id,pending,pending?new Date().toISOString():undefined);
        settingAction('accepted');notify();
        return {ok:true,...applied,pending,pending_status:pending?'submitted':null,
          ...(patch?{service_tier:applied.service_tier??data.service_tier}:{})};
      }
      catch(error){settingAction('unknown');notify();return reply.code(503).send({error:error instanceof Error?error.message:'设置失败，请刷新确认'});}
    }catch(error){return reply.code(400).send({error:error instanceof Error?error.message:'设置失败，请重试'});}
    finally{updatingControls.delete(id);}
  });

  app.delete<{Params:{id:string;client:string}}>('/sessions/:id/queue/:client',async(req,reply)=>{
    const session=getSession(req.params.id);
    if(!session||!canAccessAgentSession(req.user!.id,session.id))return reply.code(404).send({error:'Session not found'});
    if(!userCanAccessSession(req.user!.id,session.id,'write'))return reply.code(403).send({error:'无权取消排队输入'});
    const adapter=agentForSession(session),context=sessionAgentContext(session);
    if(!context.nativeId||!adapter.descriptor.capabilities.cancelQueuedInput||!adapter.input.cancelQueued)return reply.code(409).send({error:'此 Agent 不支持取消排队输入'});
    if(!req.params.client||req.params.client.length>200)return reply.code(400).send({error:'Invalid queued input identity'});
    const cancel=beginSessionAction(context,'cancel_queue',{message_id:adapter.input.messageId?.(req.params.client)});
    try{await adapter.input.cancelQueued(context,req.params.client);cancel('accepted');return {ok:true};}
    catch(error){cancel('unknown');return reply.code(409).send({error:error instanceof Error?error.message:'取消排队失败，请刷新队列'});}
  });

  app.post<{Params:{id:string};Body:{input?:unknown;attachments?:unknown;batch?:unknown}}>('/sessions/:id/input-check',async(req,reply)=>{
    const session=getSession(req.params.id);if(!session||!canAccessAgentSession(req.user!.id,session.id))return reply.code(404).send({error:'Session not found'});
    if(session.parent_session_id)return reply.code(403).send({error:CHILD_AGENT_INPUT_ERROR});
    if(!requirePermission(req,reply,'agent_api','write'))return;
    if(typeof req.body?.input!=='string'||Buffer.byteLength(req.body.input)>MAX_EXECUTE_INPUT_BYTES)return reply.code(400).send({error:'Invalid input'});
    try{const attachments=await validateConversationAttachments(session.id,req.body.attachments);validateBatch(req.body.batch,req.body.input,attachments);return reply.header('Cache-Control','private, no-store').send(await inspectSendGuard(session,req.user!.id,{input:req.body.input,attachments,batch:req.body.batch??null}));}
    catch(error){return reply.code(400).send({error:error instanceof Error?error.message:'发送检查失败'});}
  });

  app.post<{Params:{id:string};Body:{input?:unknown;source?:unknown;client_id?:unknown;expected_native_id?:unknown;expected_environment_id?:unknown;attachments?:unknown;batch?:unknown;guard_token?:unknown;after_current_turn?:unknown}}>('/sessions/:id/input', async (req, reply) => {
    const {id} = req.params;
    if (!canAccessAgentSession(req.user!.id,id)) return reply.code(404).send({error:'Session not found'});
    const clientId=req.body?.client_id;
    const handoff=agentDocsHandoff(id,req.user!.id,clientId);
    if(getSession(id)?.parent_session_id&&!handoff)return reply.code(403).send({error:CHILD_AGENT_INPUT_ERROR,submission:'rejected'});
    const input = req.body?.input;
    if (typeof input !== 'string' || (!input.trim() && !(Array.isArray(req.body?.attachments) && req.body.attachments.length)) || Buffer.byteLength(input) > MAX_EXECUTE_INPUT_BYTES) return reply.code(400).send({error:'input must be text of at most 64 KiB, with text or at least one attachment'});
    const afterCurrentTurn=req.body?.after_current_turn===true;
    if((req.body?.after_current_turn!==undefined && typeof req.body.after_current_turn!=='boolean')
      ||(afterCurrentTurn&&req.body?.source!=='conversation'))
      return reply.code(400).send({error:'after_current_turn requires conversation source',submission:'rejected'});
    const expectedNative=req.body?.expected_native_id,expectedEnvironment=req.body?.expected_environment_id;
    if(expectedEnvironment!==undefined&&(typeof expectedEnvironment!=='string'||!expectedEnvironment||expectedEnvironment.length>2048))return reply.code(400).send({error:'Invalid expected_environment_id',submission:'rejected'});
    if(typeof expectedEnvironment==='string'&&(getSession(id)?.agent_environment_id||'native')!==expectedEnvironment)return reply.code(409).send({error:'agent 已更换账号，请引用最新通知',submission:'rejected'});
    if(expectedNative!==undefined&&(typeof expectedNative!=='string'||!expectedNative||expectedNative.length>2048))return reply.code(400).send({error:'Invalid expected_native_id',submission:'rejected'});
    if(typeof expectedNative==='string'&&nativeConversationId(getSession(id)!)!==expectedNative)return reply.code(409).send({error:'agent 已更换对话，请引用最新通知',submission:'rejected'});
    if(clientId!==undefined && (typeof clientId!=='string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(clientId))) return reply.code(400).send({error:'Invalid client_id'});
    if(typeof clientId==='string'&&getDb().prepare('SELECT 1 FROM conversation_input_sources WHERE session_id=? AND client_id=?').get(id,clientId))return reply.code(409).send({error:'该输入标识已用于平台消息',submission:'rejected'});
    let attachments;try{attachments=await validateConversationAttachments(id,req.body?.attachments);}catch(error){return reply.code(400).send({error:error instanceof Error?error.message:'附件不可用'});}
    let batch;
    try{batch=validateBatch(req.body?.batch,input,attachments);if(batch&&(typeof clientId!=='string'||req.body?.source!=='conversation'))throw Error('Batch requires conversation source and client_id');}
    catch(error){return reply.code(400).send({error:error instanceof Error?error.message:'Invalid batch',submission:'rejected'});}
    const target=getSession(id);
    if(target&&sessionAgentHost(target)==='managed'&&req.body?.source!=='conversation')
      return reply.code(409).send({error:'受管会话请使用对话输入 source=conversation',submission:'rejected'});
    const guarded=req.body?.source==='conversation'&&!conversationQuestionReply(input);
    const guardPayload={input,attachments,batch:req.body?.batch??null};
    const guardToken=req.body?.guard_token;
    if(target&&guarded){
      const check=await checkSendGuardSubmission(target,req.user!.id,guardPayload,guardToken);
      if(check)
        return reply.code(409).send({error:check.required_action?'当前会话命中发送保护自动规则，处理后才能发送':'请确认当前会话上下文用量后再发送',submission:'rejected',send_guard:check});
    }
    if(req.body?.source==='conversation'&&attachments.length&&target&&!agentForSession(target).descriptor.capabilities.attachments)return reply.code(409).send({error:'此 Agent 不支持附件',submission:'rejected'});
    // The server can restart after the browser's last ready snapshot. Reattach
    // the existing wrapper before submission; never replay an ambiguous send.
    // Native input has its own connection and must not wait for a terminal
    // client attachment. PTY reattachment is only needed by the fallback below.
    const nativeCandidate=req.body?.source==='conversation'&&!!target&&!!nativeConversationId(target);
    if(!nativeCandidate&&!await attachExistingSession(id))return reply.code(409).send({error:'会话连接尚未就绪，请重新连接；进程已退出时需恢复会话。',submission:'rejected'});
    const current=getSession(id);
    if((typeof expectedNative==='string'&&(!current||nativeConversationId(current)!==expectedNative))||(typeof expectedEnvironment==='string'&&(!current||(current.agent_environment_id||'native')!==expectedEnvironment)))return reply.code(409).send({error:'agent 已更换对话或账号，请引用最新通知',submission:'rejected'});
    const report = isChannelReportInput(clientId);
    if(!report&&current&&nativeConversationId(current))retries.cancel(id,nativeConversationId(current)!,'new_input');
    const preparedInput=formatConversationInput(input,attachments,true);
    const attachmentClientId=typeof clientId==='string'?clientId:randomUUID();
    let notificationBoundary:ReturnType<typeof notificationInputBoundary>=[];
    try{if(target)notificationBoundary=notificationInputBoundary(target,req.user!.id);}catch{req.log.warn({session_id:id},'Could not read notification input boundary');}
    // Serialize only the brief paste/Enter pair, never the agent's execution.
    // A second caller must not paste its text before the first caller's Enter.
    if(!report)getTracker(id)?.recordInput();
    let recordInput: ReturnType<typeof beginSessionAction> | undefined;
    let switchedAccount=false;
    let switchedNativeId:string|null=null;
    const submission = withConversationInput(id, async () => {
      let session=getSession(id);
      if(session?.parent_session_id&&!handoff)throw new AgentSubmissionError(CHILD_AGENT_INPUT_ERROR,'rejected');
      if(typeof expectedEnvironment==='string'&&(!session||(session.agent_environment_id||'native')!==expectedEnvironment))throw Object.assign(Error('agent 已更换账号，请引用最新通知'),{submission:'rejected'});
      if(typeof expectedNative==='string'&&(!session||nativeConversationId(session)!==expectedNative))throw Object.assign(Error('agent 已更换对话，请引用最新通知'),{submission:'rejected'});
      let text=input,files=attachments,parts=batch;
      const visitedAccounts=new Set<string>();
      const switchAccount=async(trigger:AccountHandoffReason)=>{
        if(!session)throw new AgentSubmissionError('目标会话已变化，消息尚未发送','rejected');
        try{
          const next=await switchExhaustedConversation(session,req.user!.id,
            {input:text,attachments:files,batch:parts?.map(part=>({length:part.text.length,attachments:part.attachments.length}))},
            {reason:trigger,visited:visitedAccounts});
          session=next.session;
          switchedAccount=true;
          const prefix=next.payload.input.slice(0,next.payload.input.length-text.length);
          const headerLength=handoff&&text.startsWith('[Agent Manager handoff · ')?text.indexOf('\n')+1:0;
          text=headerLength?text.slice(0,headerLength)+prefix+text.slice(headerLength):next.payload.input;
          files=next.payload.attachments??files;
          parts=validateBatch(next.payload.batch,text,files);
        }catch(error){
          if(error instanceof AgentSubmissionError)throw error;
          const reason=error instanceof RetrySuperseded&&['quota_no_account','quota_accounts_failed'].includes(error.reason)
            ?quotaHandoffFailureMessage(error.reason,trigger)
              :error instanceof Error&&!(error instanceof RetrySuperseded)?error.message:'会话已变化，无法自动换号';
          throw new AgentSubmissionError(reason+'，消息尚未发送','rejected');
        }
      };
      if(session&&guarded){
        const check=await checkSendGuardSubmission(session,req.user!.id,guardPayload,guardToken,true);
        const nativeId=nativeConversationId(session);
        const latest=getSession(id);
        if(check||
          !latest||nativeConversationId(latest)!==nativeId||latest.agent_environment_id!==session.agent_environment_id
          ||target&&(nativeConversationId(target)!==nativeId||target.agent_environment_id!==session.agent_environment_id))
          throw Object.assign(Error(check?.required_action?'当前会话命中发送保护自动规则，处理后才能发送':'会话或规则已变化，请重新检查后发送'),{submission:'rejected',send_guard:check});
      }
      if(req.body?.source==='conversation'&&session&&nativeConversationId(session)) {
        let handoffSourceRecorded=false;
        const submitNative=async(bound:NonNullable<typeof session>)=>{
          const adapter=agentForSession(bound),context=sessionAgentContext(bound,{actorUserId:req.user!.id});
          if(afterCurrentTurn&&!adapter.input.supportsFollowUp)
            throw new AgentSubmissionError('目标 Agent 未提供排队接口','rejected');
          if(handoff&&!afterCurrentTurn&&!adapter.input.supportsImmediate)
            throw new AgentSubmissionError('目标 Agent 不支持即时协作消息','rejected');
          if(report)await assertChannelReportReady(bound);
          if(parts)rememberBatch(id,clientId as string,parts);
          if(files.length)rememberConversationAttachments(id,attachmentClientId,text,files,true);
          if(typeof clientId==='string'){
            const raw=nativeConversationInput(text,files)[0].text,visible=conversationQuestionReply(raw)?.text??raw;
            await rememberConversationInput(id,{...bound,cli_type:bound.cli_type||'claude',codex_session_id:bound.codex_session_id||null,claude_session_id:bound.claude_session_id||null,project_path:context.projectPath||null},clientId,visible).catch(()=>{});
          }
          const identity=typeof clientId==='string'?clientId:!bound.project_id||files.length||switchedAccount||adapter.statistics.facts?.inputAttribution?attachmentClientId:undefined;
          if(switchedAccount)rememberInputHandoffAccounts(id,nativeConversationId(bound)!,identity!,visitedAccounts);
          const message_id=identity?adapter.input.messageId?.(identity):undefined;
          recordInput=beginSessionAction(context,'input',{message_id,client_id:identity});
          if(handoff){
            if(!handoffSourceRecorded){
              rememberInputSource(id,handoff.clientId,{kind:'agent_handoff',label:handoff.label});
              handoffSourceRecorded=true;
            }
            if(message_id)bindInputSourceMessage(id,handoff.clientId,message_id);
          }
          const browserInput = !bound.project_id && !handoff && !platformInvocationRoute.getStore() &&
            !req.headers.authorization && !!getDb().prepare("SELECT 1 FROM auth_sessions WHERE token=? AND session_kind='browser' AND user_id=?")
              .get(readSessionCookie(req),req.user!.id);
          const channelReceipt = identity && !handoff ? recordChannelSubmission(bound, identity, input, browserInput) : undefined;
          let native;
          try {
            native=await adapter.input.submit(context,text,identity,files,afterCurrentTurn?{afterCurrentTurn}:handoff?{immediate:true}:undefined);
            if (!native) channelReceipt?.(true);
          } catch (error) {
            channelReceipt?.((error as {submission?:string})?.submission==='rejected');
            throw error;
          }
          if(native==='queued')beginSessionAction(context,'queue',{message_id,client_id:identity})('accepted');
          return native;
        };
        let native;
        for(;;){
          try{
            native=await submitNative(session);
            if(!native&&switchedAccount)throw new AgentSubmissionError('备用账号未接受输入','rejected');
            break;
          }catch(error){
            if(!guarded||!canTryAnotherHandoffAccount(session,error,switchedAccount))throw error;
            recordInput?.('failed');
            recordInput=undefined;
            await switchAccount(error.reason);
          }
        }
        if(native){
          if(switchedAccount)switchedNativeId=nativeConversationId(session);
          return native==='queued'?'queued':'submitted';
        }
        if(switchedAccount||sessionAgentHost(session)==='managed')
          throw new AgentSubmissionError('Agent 服务未接受输入，消息尚未提交','rejected');
      }
      if(afterCurrentTurn)throw new AgentSubmissionError('原生队列不可用，消息尚未提交','rejected');
      if(handoff)throw new AgentSubmissionError('目标会话的即时输入尚未就绪，消息未发送','rejected');
      if(nativeCandidate&&!await attachExistingSession(id))throw new AgentSubmissionError('消息尚未发送：终端连接未就绪，请重连后重试','rejected');
      if(batch&&!nativeCandidate)rememberBatch(id,clientId as string,batch);
      if(attachments.length)rememberConversationAttachments(id,attachmentClientId,input,attachments,false);
      if(req.body?.source==='conversation'&&typeof clientId==='string'&&session){
        const project=session.project_id?getDb().prepare('SELECT path FROM projects WHERE id=?').get(session.project_id) as {path:string}|undefined:undefined;
        const raw=nativeConversationInput(input,attachments)[0].text,visible=conversationQuestionReply(raw)?.text??raw;
        await rememberConversationInput(id,{...session,cli_type:session.cli_type||'claude',codex_session_id:session.codex_session_id||null,claude_session_id:session.claude_session_id||null,project_path:project?.path||null},clientId,preparedInput,visible).catch(()=>{});
      }
      await withTerminalInput(id,async()=>{
      if (!writeToSession(id,preparedInput,true)) throw new AgentSubmissionError('消息尚未发送：终端未接收输入，请重连后重试','rejected');
      await new Promise(resolve => setTimeout(resolve,50));
      if (!writeToSession(id,'\r',false)) throw new Error('Input was pasted but submission could not be confirmed');
      });
      if(req.body?.source==='conversation'&&session)void agentForSession(session).input.afterTerminalSubmit(sessionAgentContext(session)).catch(()=>{});
    });
    try {
      const status=await submission;
      recordInput?.(status==='queued'?'requested':'accepted');
      try{if(target&&notificationBoundary.length)settleNotificationsForInput(target,req.user!.id,notificationBoundary);}catch{req.log.warn({session_id:id},'Could not settle notifications after accepted input');}
      return reply.code(202).send({id,status:status==='queued'?'queued':'submitted',...(switchedNativeId?{guard_action:'brief',native_id:switchedNativeId}:{})});
    } catch(error) {
      recordInput?.((error as {submission?:string})?.submission==='rejected'?'failed':'unknown');
      if(handoff&&(error as {submission?:string})?.submission==='rejected')
        getDb().prepare('DELETE FROM conversation_input_sources WHERE session_id=? AND client_id=?').run(id,handoff.clientId);
      if(error instanceof Error&&(error as Error&{submission?:string}).submission==='rejected')return reply.code(409).send({error:error.message,submission:'rejected',...(error as Error&{send_guard?:unknown}).send_guard?{send_guard:(error as Error&{send_guard?:unknown}).send_guard}:{}});
      req.log.warn({session_id:id,submission:'unknown'},'Agent input dispatched without a confirmed receipt');
      return reply.code(503).send({error:'消息接收结果暂未确认，连接恢复后会自动核对；请勿重复提交',submission:'unknown'});
    }
  });

  app.post<{Params:{id:string}}>('/sessions/:id/streaming/enable',async(req,reply)=>{
    const session=getSession(req.params.id);
    if(!session||!userCanAccessSession(req.user!.id,session.id,'write')||!canAccessAgentSession(req.user!.id,session.id))return reply.code(404).send({error:'Session not found'});
    if(!requirePermission(req,reply,'agent_api','write'))return reply;
    if(!await agentForSession(session).stream.enable?.(sessionAgentContext(session)))return reply.code(409).send({error:'此会话暂不支持接入实时输出'});
    return {ok:true,scheduled:true};
  });

  /* ----------------------------------------------------------------
     POST /sessions/:id/execute — Send input and wait for response
     ---------------------------------------------------------------- */
  app.post<{
    Params: { id: string };
    Body: {
      input: string;
      waitFor?: string;
      timeout?: number;
      stripAnsi?: boolean;
      quiescenceMs?: number;
    };
  }>('/sessions/:id/execute', async (req, reply) => {
    const { id } = req.params;
    const body = req.body;

    if (!canAccessAgentSession(req.user!.id, id)) {
      return reply.status(404).send({ error: 'Session not found or not running' });
    }
    const session=getSession(id);
    if (session?.parent_session_id) return reply.code(403).send({error:CHILD_AGENT_INPUT_ERROR});
    if (session&&sessionAgentHost(session)==='managed')
      return reply.code(409).send({error:'受管会话请使用 /input 的 conversation 来源，并读取对话结果'});
    if (!isSessionActive(id)) {
      return reply.status(404).send({ error: 'Session not found or not running' });
    }

    const tracker = getTracker(id);
    if (!tracker) {
      return reply.status(404).send({ error: 'Session tracker not found' });
    }

    if (tracker.hasPendingExecute) {
      return reply.status(409).send({ error: 'Session already processing an execute request' });
    }

    const validated = validateExecuteRequest(body);
    if (!validated.ok) return reply.status(400).send({ error: validated.error });
    const executeRequest = validated.request;

    // Set up execute listener before writing input
    const execution = tracker.execute({
      ...executeRequest,
    });
    await execution.ready;

    // Reset output buffer and write input to PTY
    tracker.resetOutputBuffer();
    writeToSession(id, executeRequest.input);
    setTimeout(() => writeToSession(id, '\r'), 50);

    const result = await execution.result;

    return {
      id,
      status: result.status,
      output: result.output,
      durationMs: result.durationMs,
      state: result.state,
    };
  });

  /* ----------------------------------------------------------------
     POST /sessions/:id/cancel — Cancel a stuck execute request
     ---------------------------------------------------------------- */
  app.post<{
    Params: { id: string };
  }>('/sessions/:id/cancel', async (req, reply) => {
    const { id } = req.params;

    if (!canAccessAgentSession(req.user!.id, id)) {
      return reply.status(404).send({ error: 'Session tracker not found' });
    }

    const tracker = getTracker(id);
    if (!tracker) {
      return reply.status(404).send({ error: 'Session tracker not found' });
    }
    const cancelled = tracker.cancelExecute();
    return { ok: cancelled };
  });

  /* ----------------------------------------------------------------
     GET /sessions/:id/state — Current session state
     ---------------------------------------------------------------- */
  app.get<{
    Params: { id: string };
  }>('/sessions/:id/state', async (req, reply) => {
    const { id } = req.params;

    if (!canAccessAgentSession(req.user!.id, id)) {
      return reply.status(404).send({ error: 'Session not found or not running' });
    }
    if (!isSessionActive(id)) {
      return reply.status(404).send({ error: 'Session not found or not running' });
    }

    const tracker = getTracker(id);
    if (!tracker) {
      return reply.status(404).send({ error: 'Session tracker not found' });
    }

    return tracker.state;
  });

  app.post<{Params:{id:string};Body:{turn_id?:unknown;expected_native_id?:unknown;wait_for_idle?:unknown}}>('/sessions/:id/conversation/stop',async(req,reply)=>{
    const session=getSession(req.params.id);
    if(!session||!userCanAccessSession(req.user!.id,session.id,'write')||!canAccessAgentSession(req.user!.id,session.id))return reply.code(404).send({error:'Session not found'});
    if(!['running','detached'].includes(session.status))return reply.code(409).send({error:'会话当前未运行'});
    const turnId=req.body?.turn_id;
    if(typeof turnId!=='string'||!turnId.trim()||turnId.length>512||/[\x00-\x1f\x7f]/.test(turnId))return reply.code(400).send({error:'Invalid turn_id'});
    const expectedNative=req.body?.expected_native_id;
    const wait=req.body?.wait_for_idle;
    if (wait !== undefined && (wait !== true || expectedNative === undefined)) {
      return reply.code(400).send({error:'wait_for_idle requires expected_native_id'});
    }
    if(expectedNative!==undefined){
      if(typeof expectedNative!=='string'||!expectedNative||expectedNative.length>2048)return reply.code(400).send({error:'Invalid expected_native_id'});
      if(nativeConversationId(session)!==expectedNative)return reply.code(409).send({error:'原生会话已变化，停止请求未提交'});
    }
    const adapter=agentForSession(session);
    if(!adapter.descriptor.capabilities.stopTurn)return reply.code(409).send({error:'此 Agent 不支持停止当前执行'});
    if(!nativeConversationId(session))return reply.code(409).send({error:'当前会话尚未绑定原生会话'});
    const stopAction=beginSessionAction(sessionAgentContext(session),'stop',{turn_id:turnId});
    const requestedAt = Date.now();
    try {
      const accepted=await adapter.lifecycle.stopTurn(sessionAgentContext(session,{actorUserId:req.user!.id}),turnId);
      stopAction(accepted ? 'accepted' : 'failed');
      if (accepted) retries.cancel(session.id,nativeConversationId(session)!,'interrupted');
      if (!wait) {
        return accepted ? reply.code(202).send({status:'accepted'})
          : reply.code(409).send({error:'该执行已结束或已切换，请刷新状态'});
      }
      const deadline = Date.now() + 5000;
      do {
        const current = getSession(session.id);
        if (!current || nativeConversationId(current) !== expectedNative ||
            current.agent_environment_id !== session.agent_environment_id ||
            !userCanAccessSession(req.user!.id, current.id, 'write') || !canAccessAgentSession(req.user!.id, current.id)) {
          return reply.code(409).send({error:'原生会话已变化，后续操作未执行'});
        }
        const runtime = await readAgentRuntime(current, true);
        if (canReplaceAgentConversation(runtime) && runtime?.session_id === expectedNative) {
          if (runtime.completed_turn_id === turnId || (accepted && !runtime.completed_turn_id)) {
            return reply.code(200).send({status:'idle'});
          }
          if (Date.parse(runtime.last_turn_ended_at ?? '') >= requestedAt) {
            return reply.code(409).send({error:'期间已执行其他轮次，后续操作未执行'});
          }
        }
        if (!accepted) return reply.code(409).send({error:'当前执行已切换，后续操作未执行'});
        await new Promise(resolve => setTimeout(resolve, 150));
      } while (Date.now() < deadline);
      return reply.code(503).send({error:'停止结果暂未确认，后续操作未执行'});
    } catch (error) {
      if(error instanceof Error&&(error as Error&{statusCode?:number}).statusCode===409){stopAction('failed');return reply.code(409).send({error:error.message});}
      stopAction('unknown');
      return reply.code(503).send({error:'停止结果暂未确认，请等待会话状态更新'});
    }
  });

  app.post<{Params:{id:string}}>('/sessions/:id/conversation/retry/cancel',async(req,reply)=>{
    const session=getSession(req.params.id);
    if(!session||!canAccessAgentSession(req.user!.id,session.id))return reply.code(404).send({error:'Session not found'});
    if(nativeConversationId(session))retries.cancel(session.id,nativeConversationId(session)!);
    return {ok:true};
  });

  app.get<{Params:{id:string};Querystring:{protocol?:string}}>('/sessions/:id/conversation/stream',{websocket:true},(socket,req)=>{
    const id=req.params.id;
    if(!req.user || !canAccessAgentSession(req.user.id,id)) {socket.close(1008,'Session not found');return;}
    if(!registerRequestConnection(req,socket)) return;
    const stopAccessWatch=watchSessionAccess(id,req.user.id,'read',()=>socket.close(1008,'Session access changed'));socket.once('close',stopAccessWatch);
    const stopEnvironmentWatch=watchSessionEnvironment(id,req.user.id,()=>socket.close(1008,'Codex environment access changed'));socket.once('close',stopEnvironmentWatch);
    const session=getSession(id);
    if(!session||!nativeConversationId(session)||!agentForSession(session).descriptor.capabilities.stream) {
      socket.send(JSON.stringify({type:'unavailable',reason:'等待原生实时会话连接'}));socket.close(1000);return;
    }
    const adapter=agentForSession(session),context=sessionAgentContext(session),nativeId=nativeConversationId(session)!;
    const projection=new ConversationProjection();
    let commandActivities:ConversationActivity[]=[];
    let stopFile:(()=>void)|undefined;
    const startFileFallback=()=>{if(!stopFile)stopFile=observeConversationFile({...session,cli_type:adapter.descriptor.id,project_path:context.projectPath},frame=>{
      if(frame.type==='history'||frame.type==='usage')send(frame);
    });};
    const stopFileFallback=()=>{stopFile?.();stopFile=undefined;};
    let lastUsageFingerprint:string|undefined;
    const send=(frame:any)=>{
      if(!canAccessAgentSession(req.user!.id,id)) {socket.close(1008);return;}
      if(frame.type==='snapshot'||frame.type==='patch')stopFileFallback();
      else if(frame.type==='unavailable')startFileFallback();
      if(frame.type==='history'||frame.type==='snapshot'||frame.type==='patch'){
        frame=projection.accept(frame);
        if(!frame)return;
      }
      const activities=frame.type==='snapshot'?frame.activities:frame.type==='patch'?frame.state?.activities:undefined;
      if(Array.isArray(activities))commandActivities=activities.filter(item=>item.command_preview?.ref).slice(-8);
      if(frame.type==='unavailable')commandActivities=[];
      // File observers share native state; reminder preferences belong to the
      // connected user and must be projected on every replay/reconnect too.
      if(frame.type==='history'&&frame.runtime)frame={...frame,runtime:personalQuestionRuntime(frame.runtime,req.user!.id)};
      if(frame.type==='usage') {
        const fingerprint=JSON.stringify([frame.native_id,frame.usage]);
        // Tagged events form a contiguous delivery sequence. Dropping a native
        // duplicate here makes the browser reconnect as if text had been lost.
        if(fingerprint===lastUsageFingerprint&&!frame.stream_id)return;
        lastUsageFingerprint=fingerprint;
      }
      if(socket.readyState===1 && socket.bufferedAmount<1024*1024) socket.send(JSON.stringify(frame.type==='patch'?{...frame,upserts:presentConversationMessages(id,nativeId,frame.upserts)}:['snapshot','history','queue'].includes(frame.type)?{...frame,messages:presentConversationMessages(id,nativeId,frame.messages)}:frame));
      else if(socket.readyState===1) socket.close(1013,'Slow conversation client');
    };
    monitorSession(session);
    const stopRetry=adapter.descriptor.capabilities.retry?retries.subscribe(id,nativeId,send):()=>{};
    const publishQuotaHandoff=()=>{
      const latest=getSession(id);
      send({type:'quota_handoff',quota_handoff:latest?readQuotaHandoffProgress(latest,req.user!.id):null});
    };
    const stopQuotaHandoff=adapter.quota.handoffAccounts&&session.created_by_user_id===req.user.id
      ? subscribe(event=>{if(event.type===quotaHandoffEvent&&event.session_id===id)publishQuotaHandoff();})
      : undefined;
    if(stopQuotaHandoff)publishQuotaHandoff();
    const stopProgress=adapter.history.file?observeConversationFile({...session,cli_type:adapter.descriptor.id,project_path:context.projectPath},frame=>{
      if(frame.type==='progress_statistics'||frame.type==='statistics'||frame.type==='session_metadata'||
        (frame.type==='usage'&&adapter.telemetry.liveUsageFromFile))send(frame);
      else if(frame.type==='history'){
        if(!stopFile) {
          const durable=frame.messages.filter(message=>message.compaction?.replaces_message_id||message.generated_image);
          if(durable.length)send({...frame,reset:false,messages:durable});
        }
        const messages=boundConversationInputs(id,nativeId,frame.messages);
        if(messages.length)send({type:'input_reconciliation',native_id:nativeId,messages:decorateConversationAttachments(id,messages)});
      }
    }):()=>{};
    const stop=observeAgentConversation(session,frame=>{
      send(frame);
      if(frame.type==='unavailable'&&frame.reconnect&&socket.readyState===1)socket.close(1012,'Native connection lost');
    },(turnId,error,willRetry)=>retries.failure(id,session.created_by_user_id||req.user!.id,nativeId,turnId,error,willRetry),req.query.protocol==='2'?'incremental':'snapshot');
    let lastInterest=-Infinity;
    socket.on('message',async bytes=>{
      let frame:any;try{const raw=bytes.toString();if(Buffer.byteLength(raw)>64*1024){socket.close(1009,'Interaction response too large');return;}frame=JSON.parse(raw);}catch{return;}
      if(frame?.type==='tool_command'){
        if(typeof frame.request_id!=='string'||!frame.request_id||frame.request_id.length>128||
           typeof frame.ref!=='string'||!frame.ref||frame.ref.length>128)return;
        const current=getSession(id);
        const authorized=current&&!req.apiKeyGrants&&!managedTabTransport(req)&&
          requestSessionUser(req)?.id===req.user!.id&&canAccessAgentSession(req.user!.id,id)&&
          current.project_id===session.project_id&&current.agent_environment_id===session.agent_environment_id&&
          nativeConversationId(current)===nativeId&&agentForSession(current)===adapter&&
          getDb().prepare("SELECT 1 FROM auth_sessions WHERE token=? AND session_kind='browser' AND user_id=?")
            .get(readSessionCookie(req),req.user!.id);
        const preview=authorized?commandActivities.find(item=>item.command_preview?.ref===frame.ref)?.command_preview:undefined;
        const command=readActivityCommand(preview);
        send({type:'tool_command_result',request_id:frame.request_id,...(command===undefined?{error:'unavailable'}:{command})});
        return;
      }
      if(frame?.type==='fresh_interest'){
        if(!adapter.lifecycle.warmFresh||frame.native_id!==nativeId||performance.now()-lastInterest<5000||
           req.apiKeyGrants||managedTabTransport(req)||!req.user||req.user.id!==session.created_by_user_id)return;
        lastInterest=performance.now();
        const user=requestSessionUser(req);
        if(!getDb().prepare("SELECT 1 FROM auth_sessions WHERE token=? AND session_kind='browser' AND user_id=?")
          .get(readSessionCookie(req),req.user.id))return;
        if(user?.id!==req.user.id||user.role!=='admin'||!userHasPermission(user.id,'agent_api','write')||
           !userCanAccessSession(user.id,id,'write')||!canAccessAgentSession(user.id,id))return;
        const current=getSession(id);
        if(!current||current.created_by_user_id!==user.id||current.parent_session_id||current.mode!=='session'||
           current.private_knowledge_state==='isolated'||current.agent_session_host!=='managed'||
           !['running','detached'].includes(current.status)||!canUseSessionEnvironment(current,user.id)||
           nativeConversationId(current)!==nativeId||session.agent_environment_id!==current.agent_environment_id||
           current.project_id!==session.project_id||agentForSession(current)!==adapter)return;
        void adapter.lifecycle.warmFresh(sessionAgentContext(current,{actorUserId:user.id}),'active').catch(()=>{});
        return;
      }
      if(frame?.type!=='interaction_response'||typeof frame.request_id!=='string')return;
      let error:string|undefined;
      try {
        const authorize=()=>{
          if(requestSessionUser(req)?.id!==req.user!.id||!userCanAccessSession(req.user!.id,id,'write')||!canAccessAgentSession(req.user!.id,id))throw new Error('当前账号没有处理该会话交互的权限');
          if(getSession(id)?.parent_session_id)throw new Error(CHILD_AGENT_INPUT_ERROR);
        };
        authorize();let answer=frame.answer;
        if(frame.attachments!==undefined){
          if(!adapter.descriptor.capabilities.attachments)throw Error('此 Agent 不支持附件');
          const attachments=await validateConversationAnswerAttachments(id,frame.attachments);authorize();
          if(!answer||typeof answer!=='object'||Array.isArray(answer))throw Error('回答格式无效');answer={...answer,attachments};
        }
        await stop.respond(frame.request_id,answer);
      }catch(failure){error=failure instanceof Error?failure.message:'交互提交失败';}
      if(socket.readyState===1)socket.send(JSON.stringify({type:'interaction_result',request_id:frame.request_id,ok:!error,...(error?{error}:{})}));
    });
    let alive=true;socket.on('pong',()=>{alive=true;});
    const heartbeat=setInterval(()=>{if(socket.readyState!==1)return;if(!alive){socket.terminate();return;}alive=false;socket.ping();socket.send(JSON.stringify({type:'heartbeat'}));},25000);
    socket.once('close',()=>{clearInterval(heartbeat);stopFileFallback();stopProgress();stop();stopRetry();stopQuotaHandoff?.();});
  });

  async function refreshBoundStatistics(session:NonNullable<ReturnType<typeof getSession>>, userId:string) {
    const context=sessionAgentContext(session);
    const binding={...session,cli_type:agentForSession(session).descriptor.id,project_path:context.projectPath} as PromptContextSession;
    const file=context.nativeId?await nativeConversationFile(binding).catch(()=>null):null;
    const available=!!file&&await updateSessionFacts(context,file.path).catch(()=>false);
    const latest=getSession(session.id);
    if(!latest||nativeConversationId(latest)!==context.nativeId||latest.agent_environment_id!==session.agent_environment_id||!canAccessAgentSession(userId,session.id))
      return null;
    return {context, available};
  }
  const validCursor=(value:unknown)=>value===undefined||typeof value==='string'&&value.length>0&&value.length<=256;

  app.get<{Params:{id:string};Querystring:{event_before?:string;cache_before?:string}}>('/sessions/:id/conversation/metadata',async(req,reply)=>{
    const session=getSession(req.params.id);
    if(!session||!canAccessAgentSession(req.user!.id,session.id))return reply.code(404).send({error:'Session not found'});
    if(![req.query.event_before,req.query.cache_before].every(validCursor))
      return reply.code(400).send({error:'Invalid metadata cursor'});
    const binding=await refreshBoundStatistics(session,req.user!.id);
    if(!binding)return reply.code(404).send({error:'Session not found'});
    return reply.header('Cache-Control','private, no-store').send({metadata:
      readSessionMetadataDetails(binding.context,binding.available,{event:req.query.event_before,cache:req.query.cache_before})});
  });

  app.get<{Params:{id:string};Querystring:{scope?:string;parent?:string;before?:string}}>('/sessions/:id/conversation/usage-intervals',async(req,reply)=>{
    const session=getSession(req.params.id);
    if(!session||!canAccessAgentSession(req.user!.id,session.id))return reply.code(404).send({error:'Session not found'});
    const {scope,parent,before}=req.query;
    if((scope!==undefined&&scope!=='tab')||![parent,before].every(validCursor))
      return reply.code(400).send({error:'Invalid interval query'});
    const query:TabUsagePageQuery={};
    const validParent=/^(?:open|final:[a-f0-9]{32}|progress:(?:open|[a-f0-9]{32}):\d+)$/;
    const sourcePattern=/^[a-f0-9]{32}$/;
    if(parent){
      if(scope==='tab'){
        query.source=parent.slice(0,32);
        query.parent=parent.slice(33);
        if(!sourcePattern.test(query.source)||parent[32]!==':')
          return reply.code(400).send({error:'Invalid interval parent'});
      } else query.parent=parent;
      if(!validParent.test(query.parent))return reply.code(400).send({error:'Invalid interval parent'});
    }
    if(before){
      let parts:unknown;
      try{parts=JSON.parse(before);}catch{return reply.code(400).send({error:'Invalid interval cursor'});}
      if(scope==='tab'){
        if(!Array.isArray(parts)||parts.length!==2||typeof parts[0]!=='string'||!sourcePattern.test(parts[0])
          ||query.source&&query.source!==parts[0]||parent&&parts[1]===null)
          return reply.code(400).send({error:'Invalid interval cursor'});
        query.source=parts[0];
        parts=parts[1];
      }
      if(parts!==null||scope!=='tab'){
        if(!Array.isArray(parts)||parts.length!==3||!Number.isSafeInteger(parts[0])||parts[0]<0||
          typeof parts[1]!=='string'||!parts[1].length||parts[1].length>128||!['final','progress','item'].includes(parts[2]))
          return reply.code(400).send({error:'Invalid interval cursor'});
        query.before=parts as TabUsagePageQuery['before'];
      }
    }
    const binding=await refreshBoundStatistics(session,req.user!.id);
    if(!binding)return reply.code(404).send({error:'Session not found'});
    const intervals=scope==='tab' ? readTabUsageIntervals(binding.context,query) : readSessionUsageIntervals(binding.context,query);
    if(query.source&&!intervals)return reply.code(404).send({error:'Interval source not found'});
    return reply.header('Cache-Control','private, no-store').send({intervals});
  });

  app.get<{Params:{id:string};Querystring:{query?:string}}>('/sessions/:id/conversation/usage-report',async(req,reply)=>{
    const session=getSession(req.params.id);
    if (!session||!canAccessAgentSession(req.user!.id,session.id)) return reply.code(404).send({error:'Session not found'});
    const input=req.query.query;
    if (typeof input!=='string'||input.length>4096) return reply.code(400).send({error:'Invalid usage report query'});
    let decoded:unknown;
    try { decoded=JSON.parse(input); } catch { return reply.code(400).send({error:'Invalid usage report query'}); }
    const query=tabUsageReportQuery.safeParse(decoded);
    if (!query.success) return reply.code(400).send({error:'Invalid usage report query'});
    const binding=await refreshBoundStatistics(session,req.user!.id);
    if (!binding) return reply.code(404).send({error:'Session not found'});
    const report=await queryUsageReport(session,query.data);
    if (!canReturnSessionRead(req,session)) return reply.code(404).send({error:'Session not found'});
    if (!report&&query.data.parent) return reply.code(404).send({error:'Interval source not found'});
    return reply.header('Cache-Control','private, no-store').send({report});
  });

  app.get<{Params:{id:string};Querystring:{after?:string;before?:string;limit?:string;include_context?:string;include_runtime?:string;context_before?:string}}>('/sessions/:id/conversation',async(req,reply)=>{
    const id=req.params.id;
    if(!canAccessAgentSession(req.user!.id,id)&&!userCanReadArchivedOwnedSession(req.user!.id,id)) return reply.code(404).send({error:'Session not found'});
    if(req.query.include_runtime!==undefined&&!['true','false'].includes(req.query.include_runtime)) return reply.code(400).send({error:'include_runtime must be true or false'});
    if(req.query.after && req.query.before) return reply.code(400).send({error:'只能选择一种分页方向'});
    if([req.query.after,req.query.before].some(cursor=>cursor && !/^[a-f0-9]{32}$/.test(cursor))) return reply.code(400).send({error:'分页标识无效'});
    const session=getSession(id);
    if(!session) return reply.code(404).send({error:'Session not found'});
    const workspace=sessionWorkspacePath(session);
    const binding = {...session,cli_type:session.cli_type||'claude',project_path:workspace};
    if (req.query.context_before !== undefined) {
      const cursor = req.query.context_before;
      if (Object.keys(req.query).length !== 1 || typeof cursor !== 'string' || !/^\d{1,20}:\d{1,16}(?:\.\d{1,10})?:\d{1,16}$/.test(cursor))
        return reply.code(400).send({error:'无效的上下文游标'});
      const window = await readEarlierContext(binding, cursor);
      if (!window) return reply.code(409).send({error:'会话历史已变化，请重新读取上下文'});
      return reply.header('Cache-Control','private, no-store').send(window);
    }
    const page=await readConversation(binding,
      {after:req.query.after,before:req.query.before,limit:Number(req.query.limit)||40,includeContext:req.query.include_context==='true'});
    const state=getTracker(id)?.state;
    const nativeId=nativeConversationId(session);
    const runtime=req.query.include_runtime==='false' ? null : personalQuestionRuntime(
      await readAgentRuntime(session,true).catch(() => null) ?? {source:'unavailable',session_id:nativeId,state:'unknown',
        last_activity_at:null,observed_at:new Date().toISOString(),reason:'原生执行状态暂不可用'},req.user!.id);

    const includeStartup = req.query.include_context === 'true' && !req.query.after && !req.query.before;
    const managed = agentForSession(session).launch.platformSkillDiscovery === 'directories'
      ? managedKnowledgeContext(id,nativeId,includeStartup) : undefined;
    const { startup, ...knowledgeContext } = managed ?? {};
    return reply.header('Cache-Control','private, no-store').send({...page,...presentAgentSession(session),messages:presentConversationMessages(id,nativeConversationId(session),page.messages),session_id:id,session_status:session.status,session_active:isSessionActive(id),
      native_id:nativeConversationId(session),runtime,
      ...(startup ? {startup_context: [startup, ...('startup_context' in page ? page.startup_context ?? [] : [])]} : {}),
      ...(managed ? { managed_knowledge_context: knowledgeContext } : {}),
      ...(session.mode==='session'&&workspace?{artifact_directory:tabArtifactDirectory(id)}:{}),
      interaction:state ? {processState:state.processState,promptType:state.promptType,isPermission:state.isPermission,choices:state.choices} : null});
  });

  app.get<{Params:{id:string};Querystring:{expected_native_id?:string;before?:string}}>('/sessions/:id/conversation/archive', async (req, reply) => {
    const {id} = req.params;
    const {expected_native_id:expected, before} = req.query;
    if (req.headers.authorization || req.apiKeyGrants) return reply.code(403).send({error:'需要网页登录'});
    const owned = () => {
      const session = getSession(id);
      return session?.created_by_user_id === req.user!.id && canAccessAgentSession(req.user!.id,id) ? session : null;
    };
    const session = owned();
    if (!session) return reply.code(404).send({error:'Session not found'});
    if (typeof expected !== 'string' || !expected || expected.length > 2048 ||
        (before !== undefined && (typeof before !== 'string' || !/^(?:end-\d+|\d+-[a-f0-9]{32})$/.test(before))))
      return reply.code(400).send({error:'无效的会话或归档游标'});
    if (nativeConversationId(session) !== expected) return reply.code(409).send({error:'会话已切换'});
    // The new binding can be observed before its cleanup job is committed.
    await waitForSessionLifecycle(id);
    // Read state first. A cleanup completing during the read must still trigger a refresh.
    const state = sessionRecordArchiveState(id) ?? 'ready';
    const page = await previousTabConversations(sessionAgentContext(session), before);
    const current = owned();
    if (!current) return reply.code(404).send({error:'Session not found'});
    if (!page || nativeConversationId(current) !== expected) return reply.code(409).send({error:'对话归档已变化，请刷新'});
    return reply.header('Cache-Control','private, no-store').send({...page,state});
  });

  app.get<{Params:{id:string};Querystring:{expected_native_id?:string;draft_bytes?:string}}>('/sessions/:id/conversation/brief', async (req, reply) => {
    const { id } = req.params;
    const session = getSession(id);
    if (!session || !canAccessAgentSession(req.user!.id, id)) return reply.code(404).send({ error: 'Session not found' });
    const { expected_native_id: expected, draft_bytes: size } = req.query;
    if (!expected || typeof expected !== 'string' || expected.length > 2048 ||
      typeof size !== 'string' || !/^\d{1,5}$/.test(size) || Number(size) > MAX_EXECUTE_INPUT_BYTES) {
      return reply.code(400).send({ error: '无效的原生会话标识或草稿字节数' });
    }
    const native = nativeConversationId(session);
    if (!native || native !== expected) return reply.code(409).send({ error: '原生会话已变化，请重新读取' });
    const context = sessionAgentContext(session);
    const binding = { ...session, cli_type: session.cli_type ?? null, project_path: context.projectPath ?? null };
    try {
      const prefix = await prepareBriefPrefix(id, native, Number(size), async ({ before, limit }) => {
        if (req.raw.aborted || reply.raw.destroyed) throw Error('简要历史读取已取消');
        const page = await readConversation(binding, { before, limit: Number(limit), plainText: true, includeGeneratedImages: true });
        const transferred = page.has_more ? [] : pendingTransferBrief(id, native);
        const messages = presentConversationMessages(id, native, page.messages);
        return { ...page, session_id: id, native_id: native, available: page.available || (!before && transferred.length > 0),
          messages: [...transferred, ...messages] };
      });
      const current = getSession(id);
      if (!current || !canAccessAgentSession(req.user!.id, id)) return reply.code(404).send({ error: 'Session not found' });
      if (nativeConversationId(current) !== native || current.agent_environment_id !== session.agent_environment_id ||
        current.project_id !== session.project_id || current.agent_id !== session.agent_id) {
        return reply.code(409).send({ error: '原生会话已变化，请重新读取' });
      }
      return reply.header('Cache-Control', 'private, no-store').send({ prefix });
    } catch (error) {
      return reply.code(409).send({ error: error instanceof Error ? error.message : '简要历史暂不可用' });
    }
  });

  app.get<{Params: {id: string}}>('/sessions/:id/agent-messages', async (req, reply) => {
    if (!canAccessAgentSession(req.user!.id, req.params.id)) return reply.status(404).send({error: 'Session not found'});
    const session = getSession(req.params.id);
    if (!session) return reply.status(404).send({error: 'Session not found'});
    const project = session.project_id ? getDb().prepare('SELECT path FROM projects WHERE id=?').get(session.project_id) as {path: string} | undefined : undefined;
    const messages = await loadRecentAgentMessages({...session,cli_type: session.cli_type || 'claude', codex_session_id: session.codex_session_id || null,
      claude_session_id: session.claude_session_id || null, project_path: project?.path || null});
    if(!canReturnSessionRead(req,session))return reply.status(404).send({error:'Session not found'});
    return {session_id: session.id, ...sessionPresenter(req.user!.id)(session), messages, available: messages.length > 0};
  });

  app.get<{Params: {id: string}}>('/sessions/:id/completed-turn', async (req, reply) => {
    if (!canAccessAgentSession(req.user!.id, req.params.id)) return reply.status(404).send({ error: 'Session not found' });
    const session = getSession(req.params.id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });
    const project = session.project_id ? getDb().prepare('SELECT path FROM projects WHERE id=?').get(session.project_id) as {path: string} | undefined : undefined;
    const turns = await loadRecentPromptContext({
      ...session,cli_type: session.cli_type || 'claude',
      codex_session_id: session.codex_session_id || null,
      claude_session_id: session.claude_session_id || null,
      project_path: project?.path || null,
    }, 1);
    if(!canReturnSessionRead(req,session))return reply.status(404).send({error:'Session not found'});
    return { turns };
  });

  /* ----------------------------------------------------------------
     GET /sessions/:id/display — Rendered output + state for polling
     Returns clean terminal text (last N lines or incremental via cursor),
     plus inline session state so bots don't need two round-trips.
     ---------------------------------------------------------------- */
  app.get<{
    Params: { id: string };
    Querystring: { lines?: string; since?: string; cols?: string; rows?: string };
  }>('/sessions/:id/display', async (req, reply) => {
    const { id } = req.params;

    if (!canAccessAgentSession(req.user!.id, id) && !userCanReadArchivedOwnedSession(req.user!.id,id)) {
      return reply.status(404).send({ error: 'Session not found' });
    }
    const session = getSession(id);
    if (!session) return reply.status(404).send({ error: 'Session not found' });

    const lines = Math.min(parseInt(req.query.lines || '50', 10) || 50, 5000);
    const since = req.query.since ? parseInt(req.query.since, 10) : undefined;
    const cols = Math.min(parseInt(req.query.cols || '120', 10) || 120, 300);
    const rows = Math.min(parseInt(req.query.rows || '40', 10) || 40, 200);

    // Fetch chunks — either incremental (since cursor) or tail (last N * ~10 chunks)
    // We over-fetch chunks then trim the rendered output to `lines` lines
    const chunkLimit = since != null ? 50000 : lines * 10;
    const result = querySessionOutputSince(id, { since, limit: chunkLimit });
    // Replay is archived and deleted when a session exits. Keep final failures
    // observable through the same authorized, clean-text monitoring endpoint.
    const snapshot = result.chunks.length === 0 && ['completed', 'failed', 'cancelled'].includes(session.status)
      ? getSessionSnapshot(id) : null;
    const chunks = snapshot ? [{seq: result.latestSeq, data: snapshot.rendered}] : result.chunks;

    // Determine initial terminal dimensions from first resize marker or defaults
    let initCols = snapshot?.cols || cols;
    let initRows = snapshot?.rows || rows;
    for (const chunk of chunks) {
      if (chunk.data.startsWith(RESIZE_MARKER)) {
        const parts = chunk.data.slice(RESIZE_MARKER.length).split(',');
        initCols = parseInt(parts[0], 10) || cols;
        initRows = parseInt(parts[1], 10) || rows;
        break;
      }
    }

    // Render through headless terminal for clean output
    const term = new HeadlessTerminal({
      cols: initCols, rows: initRows, scrollback: 200000, allowProposedApi: true,
    });

    const rendered = await new Promise<string>((resolve) => {
      let idx = 0;
      const MAX_BATCH = 512 * 1024;

      function processNext() {
        let batchData = '';
        while (idx < chunks.length) {
          const chunk = chunks[idx];
          if (chunk.data.startsWith(RESIZE_MARKER)) {
            if (batchData) { term.write(batchData); batchData = ''; }
            const parts = chunk.data.slice(RESIZE_MARKER.length).split(',');
            const newCols = parseInt(parts[0], 10);
            const newRows = parseInt(parts[1], 10);
            if (newCols > 0 && newRows > 0) term.resize(newCols, newRows);
            idx++;
            continue;
          }
          batchData += chunk.data;
          idx++;
          if (batchData.length >= MAX_BATCH) {
            term.write(batchData, () => processNext());
            return;
          }
        }
        term.write(batchData, () => finalize());
      }

      function finalize() {
        // SerializeAddon emits an ANSI replay stream, not clean text. Read the
        // rendered terminal cells so automation does not receive cursor codes.
        const buffer = term.buffer.active;
        const screenLines: string[] = [];
        for (let index = 0; index < buffer.length; index++) screenLines.push(buffer.getLine(index)?.translateToString(true) || '');
        const raw = screenLines.join('\n');
        term.dispose();

        // Clean up: collapse blank lines, strip ANSI remnants from line content check
        const isBlank = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, '').trim() === '';
        const allLines = raw.split('\n');
        const collapsed: string[] = [];
        let blankRun = 0;
        for (const line of allLines) {
          if (isBlank(line)) {
            blankRun++;
            if (blankRun <= 1) collapsed.push('');
          } else {
            blankRun = 0;
            collapsed.push(line);
          }
        }
        while (collapsed.length > 0 && collapsed[0] === '') collapsed.shift();
        while (collapsed.length > 0 && collapsed[collapsed.length - 1] === '') collapsed.pop();

        // Trim to requested line count (from the end)
        const trimmed = collapsed.length > lines ? collapsed.slice(-lines) : collapsed;
        resolve(trimmed.join('\n'));
      }

      processNext();
    });

    // Get state from tracker if session is active, otherwise infer from DB
    const tracker = getTracker(id);
    const processState = tracker ? tracker.state.processState
      : (session.status === 'running' ? 'busy' : 'idle');
    const promptType = tracker?.state.promptType ?? null;
    const choices = tracker?.state.choices ?? null;

    return {
      sessionId: id,
      ...sessionPresenter(req.user!.id)(session),
      observed_at: new Date().toISOString(),
      last_activity_at: tracker?.state.lastActivity ? new Date(tracker.state.lastActivity).toISOString() : null,
      processState,
      promptType,
      choices,
      output: rendered,
      outputSource: snapshot ? 'snapshot' : 'replay',
      cursor: result.latestSeq,
      cursorReset: result.cursorReset || false,
      truncated: result.hasMore || rendered.split('\n').length < (result.chunks.length > 0 ? lines : 0),
    };
  });

  /* ----------------------------------------------------------------
     WS /sessions/:id/agent — Structured agent WebSocket
     ---------------------------------------------------------------- */
  app.get<{
    Params: { id: string };
  }>('/sessions/:id/agent', { websocket: true, preValidation: async (req,reply) => {
    if(req.headers.upgrade?.toLowerCase() !== 'websocket') {
      if(!requirePermission(req,reply,'agent_api','write'))return reply;
      return canAccessAgentSession(req.user!.id,req.params.id)
      ? reply.code(426).header('Upgrade','websocket').send({error:'WebSocket upgrade required'})
      : reply.code(404).send({error:'Session not found'});
    }
  } }, (socket, req) => {
    const { id } = req.params;

    if (!registerRequestConnection(req, socket)) return;

    if (!canAccessAgentSession(req.user!.id, id)) {
      socket.send(JSON.stringify({ type: 'error', message: 'Session not found or not running' }));
      socket.close();
      return;
    }
    if (!isSessionActive(id)) {
      socket.send(JSON.stringify({ type: 'error', message: 'Session not found or not running' }));
      socket.close();
      return;
    }

    const tracker = getOrCreateTracker(id);

    // Send current state on connect
    socket.send(JSON.stringify({
      type: 'connected',
      sessionId: id,
      state: tracker.state,
    }));

    // Subscribe to state changes
    const unsubState = tracker.onStateChange((state: SessionState) => {
      try {
        socket.send(JSON.stringify({ type: 'state_change', ...state }));
      } catch { /* ignore */ }
    });

    // Subscribe to clean output
    const unsubOutput = tracker.onCleanOutput((text: string) => {
      try {
        socket.send(JSON.stringify({ type: 'output', text }));
      } catch { /* ignore */ }
    });

    // Handle incoming messages
    socket.on('message', async (raw: Buffer | string) => {
      const delegate = managedTabTransport(req);
      if (delegate && delegate()?.id !== req.user!.id) { socket.close(1008, 'Authentication revoked'); return; }
      if (Buffer.byteLength(raw) > MAX_AGENT_MESSAGE_BYTES) {
        try { socket.close(1009, 'Agent message is too large'); } catch { /* already closed */ }
        return;
      }
      try {
        const msg = JSON.parse(raw.toString());

        switch (msg.type) {
          case 'execute': {
            const session=getSession(id);
            if (session?.parent_session_id) {
              socket.send(JSON.stringify({ type: 'execute_result', requestId: msg.requestId, error: CHILD_AGENT_INPUT_ERROR }));
              return;
            }
            if (session&&sessionAgentHost(session)==='managed') {
              socket.send(JSON.stringify({type:'execute_result',requestId:msg.requestId,error:'受管会话请使用对话输入'}));
              return;
            }
            if (tracker.hasPendingExecute) {
              socket.send(JSON.stringify({
                type: 'execute_result',
                requestId: msg.requestId,
                error: 'Session already processing an execute request',
              }));
              return;
            }

            const validated = validateExecuteRequest(msg);
            if (!validated.ok) {
              socket.send(JSON.stringify({
                type: 'execute_result',
                requestId: typeof msg.requestId === 'string' ? msg.requestId.slice(0, 128) : undefined,
                error: validated.error,
              }));
              return;
            }
            const requestId = typeof msg.requestId === 'string' ? msg.requestId.slice(0, 128) : undefined;

            const execution = tracker.execute({
              ...validated.request,
            });

            try {
              await execution.ready;
              tracker.resetOutputBuffer();
              writeToSession(id, validated.request.input);
              setTimeout(() => writeToSession(id, '\r'), 50);
              const result = await execution.result;
              socket.send(JSON.stringify({
                type: 'execute_result',
                requestId,
                ...result,
              }));
            } catch (err: any) {
              socket.send(JSON.stringify({
                type: 'execute_result',
                requestId,
                error: err.message,
              }));
            }
            break;
          }

          case 'get_state': {
            socket.send(JSON.stringify({
              type: 'state',
              requestId: msg.requestId,
              ...tracker.state,
            }));
            break;
          }
        }
      } catch {
        // Ignore unparseable messages
      }
    });

    // Cleanup on close
    socket.on('close', () => {
      unsubState();
      unsubOutput();
    });
  });
};

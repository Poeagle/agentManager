import { compressUsageReport } from './usage-compression.js';
import {registerManagedEngines,registerSubscriptionRoutes} from './codex-management.js';
import {sessionAgentId} from '../services/agents/registry.js';
import { keyInventory } from '../services/agents/api-keys.js';
import { knowledgeKeywordHelp } from './agent-docs-inputs.js';
import { programTimeoutHelp, scheduleValueHelp } from '../shared/schedule.js';
import {registerHistorySearch,warmConversationSearch} from './history-search.js';
import {registerDiagramRoutes} from './diagrams.js';
import { projectChannelInputs } from '../services/platform-ai/channel-inputs.js';
import { cancelChannelSubmission } from '../services/platform-ai/store.js';
import { assertChannelReportReady, isChannelReportInput, recordChannelContinuation, recordChannelSubmission } from '../services/platform-ai/channel-session.js';
import { prepareBriefPrefix } from '../shared/conversation-brief.js';
import { engineTargets, engineTransferInfo, pendingTransferBrief } from '../services/engine-transfer.js';
import {tabArtifactDirectory} from '../services/tab-storage.js';
import {agentDocsHandoff,CHILD_AGENT_INPUT_ERROR} from '../services/agent-docs.js';
import {inspectSendGuard,checkSendGuardSubmission} from '../services/conversation-send-guard.js';
import {validateBatch,rememberBatch} from '../services/conversation-batches.js';
import {conversationQuestionReply} from '../services/conversation-question-reply.js';
import {canControlEnvironment,canUseSessionEnvironment,watchSessionEnvironment} from '../services/agents/environment-access.js';
import {AgentSubmissionError} from '../services/agents/submission.js';
import {withConversationInput} from '../services/conversation-input-queue.js';
import {observeAgentConversation} from '../services/agents/host.js';
import {readModelPreference,saveModelPreference,modelPreferenceSubmittedAt,inPlaceControlUpdate,mergeExecutionSettings} from '../services/agents/model-preferences.js';
import { GenerationProbeError } from '../services/agents/provider-probe.js';
import {parseInsights} from '../services/request-insights.js';
import {dailyAccess} from '../services/user-daily-usage.js';
import {queryInsights} from '../services/usage-queries.js';
import {listUpstreams,detectUpstream,changeUpstreams} from '../services/agents/api-upstreams.js';
import {agentForSession,agentDescriptors,getAgent,defaultProjectAgent} from '../services/agents/index.js';
import {modelCatalogSources,readAgentModelCatalog} from '../services/agents/model-catalog.js';
import {syncModelCatalog} from '../services/agents/model-pricing.js';
import {sessionWorkspacePath,sessionAgentContext,sessionAgentHost,canReplaceAgentConversation,readAgentRuntime,presentAgentSession,managedKnowledgeContext} from '../services/agents/session.js';
import {sessionBindingId,nativeConversationId,sessionReadBinding} from '../services/session-identity.js';
import {rememberConversationInput,linkConversationInputs,boundConversationInputs,rememberInputSource,bindInputSourceMessage,rememberInputHandoffAccounts,prepareScheduledInputContinuation} from '../services/conversation-input-links.js';
import {FastifyPluginAsync} from 'fastify';
import {createRequire} from 'module';
const require = createRequire(import.meta.url);
import {waitForSessionLifecycle,isSessionActive,getSession} from '../services/session-manager.js';
import {attachExistingSession} from '../services/session-attachment.js';
import {selectsOnly,stillAuthorizedRead,managedTabTransport,isBrowserInput,requestSessionUser,readSessionCookie,sessionCookieName,userCanUseSessionTool,userCanAccessSession,userCanReadArchivedOwnedSession,watchSessionAccess,isAdmin} from '../auth.js';
import {registerRequestConnection} from '../services/user-connections.js';
import {requirePermission,userHasPermission} from '../services/rbac.js';
import {getDb} from '../db/index.js';
import {loadRecentAgentMessages,loadRecentPromptContext,nativeConversationFile,type PromptContextSession} from '../services/prompt-context.js';
import {sessionPresenter} from '../services/session-labels.js';
import {randomUUID} from 'crypto';
import {readConversation,readEarlierContext,type ConversationMessage} from '../services/conversation-reader.js';
import {broadcastEphemeral,subscribe} from '../services/event-store.js';

import {personalQuestionRuntime} from '../services/question-attention.js';
import {decorateConversationAttachments,rememberConversationAttachments,formatConversationInput,nativeConversationInput,validateConversationAttachments,validateConversationAnswerAttachments} from '../services/conversation-attachments.js';
import {observeConversationFile} from '../services/conversation-file-stream.js';
import {ConversationRetryManager,retryTarget,RetrySuperseded} from '../services/conversation-retry.js';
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


export function presentConversationMessages(id:string,nativeId:string|null,messages:ConversationMessage[]) {
  return projectChannelInputs(id,nativeId,decorateConversationAttachments(id,linkConversationInputs(id,nativeId,messages)));
}

function normalizeMode(mode: string | null | undefined): 'session' | 'terminal' {
  if (mode === 'terminal') return mode;
  return 'session';
}

function canAccessAgentSession(userId: string, target: string | ReturnType<typeof getSession>): boolean {
  const session = typeof target==='string' ? getSession(target) : target;
  if (!session) return false;
  return userCanUseSessionTool(userId, session.id, sessionAgentId(session), normalizeMode(session.mode));
}

function canReturnSessionRead(req:import('fastify').FastifyRequest,session:NonNullable<ReturnType<typeof getSession>>){
  const current=getSession(session.id);
  return !!current && stillAuthorizedRead(req) && sessionReadBinding(current)===sessionReadBinding(session)
    && userCanUseSessionTool(req.user!.id,current.id,sessionAgentId(current),normalizeMode(current.mode));
}

const MAX_INPUT_BYTES = 64 * 1024;
const updatingControls = new Set<string>();


const scheduledInputHelp = "Scheduled prompts and manual runs carry the owner's current permissions for the same agent, including project delegation. Result notifications grant no delegation. ";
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
    version:'7.125.0',
    updatedAt:'2027-01-02',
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
      upstreamProtocols: 'Use upstream.update save_key with fields.modelProtocols for one credential with multiple native protocols. Duplicate credentials across DeepSeek root, /v1 and /anthropic, or xindu.xyz root and /v1, return 409. Other origins and tenant paths remain separate.',
      upstreamPricing: 'With settings read, agent_config.list (view=upstreams) returns upstreams[].keys[].modelPricing[] for configured models, including on variants. Each {model,pricing} uses the Key endpoint, provider tariff first, otherwise API pricing. Rates per million tokens before any provider_multiplier. Missing entries have no confirmed price. upstream.update returns the same structure after authorized writes.',
      customerModels: 'Admins use customer_key.list to match accounts[].sdk.agent_id and environment_id to an official account. Pass sdk.settings_id to customer_key.update. Match internal_keys (active connections) and internal_usage (cumulative receipts) by account to accounts[].id. Use a separate customer Bearer key at /api/v1. GET /models lists authorized models and their native protocol. POST /chat/completions accepts Chat requests for both Chat and Responses models. For a direct Codex subscription Chat ping or image probe, use max_tokens=16. Legacy non-streaming one-token pings use 16 upstream. POST /responses requires a Responses model. For direct Codex subscriptions only, POST /responses accepts service_tier (fast maps to priority, also priority, flex, ultrafast, auto, default or scale). Invalid non-null tiers return 400 before admission. A separate prompt_cache_key is isolated within the selected session. Direct Codex subscriptions accept Accept-Language, x-codex-beta-features and x-codex-turn-metadata (positive integer turn_started_at_unix_ms is retained, identity fields are scoped by the gateway). The gateway owns x-codex-routing-hint.',
      security: 'Keep API Keys, passwords and cookies in a private credential store. API Key grants and the account’s current permissions are both checked for each request.',
    },
    authorization: {
      platform: 'Platform functions use RBAC role grants. Agent API reads require agent_api read; mutations require agent_api write. Project, agent and Agent environment permissions are checked separately.',
      channels: 'Agent API permissions cover channel conversations. The Channels browser connection settings use the separate channels write grant for personal provider connections. Shared connections and custom outbound gateways require platform settings and role-management write grants.',
      projects: 'GET /api/projects returns visible projects plus tool_access. Project instance levels are read, write and delete. The project level caps any direct agent grant; conversation creation and program execution remain separate flags.',
      sessions: 'An agent creator with project write access may also delete their own agent; project read access makes it read-only. A direct agent grant gives read, write or delete within the project ceiling. Unshared peer agents remain private. Agent grants do not confer account control or project-wide access. Administrators can monitor and interact with permitted sessions, but DELETE /api/sessions/:id may kill only their own session.',
      conversationArchive: 'Browser POST conversation/search returns excerpts or an archive window. The browser uses signed-in user access. GET /api/sessions/:id/conversation/archive is browser-only for the signed-in agent owner. A final row may include statistics.conclusion for that answer. Compact rows may include before_window and after_window in tokens. Boundary usage covers the whole segment. Agents start with history.find, use history.global only when requested or needed for same-user cross-project retrieval and history.search/read for individual public archives.',
      scheduledTasks: 'Scheduled tasks, their run history, and existing-session targets are always restricted to the logged-in user.',
      promptEnhancer: 'Prompt enhancement can target only an agent created by the logged-in user. Its LLM configuration and API key require platform settings write permission and are never exposed by this API.',
      createSession: 'The project must already be registered. Supply project_id and its matching project_path; project_path alone is resolved only when it exactly matches a registered project. Codex Engine access is checked against the current user, including per-user overrides.',
    },
    critical: [
      'AUTHENTICATE before reading capabilities or calling any other protected endpoint.',
      'ALWAYS read GET /api/agent/capabilities after authentication before creating or controlling sessions.',
      'DELETE /api/sessions/:id can kill an agent shared with write access; administrators may kill only their own sessions through this endpoint.',
      'Scheduled tasks can target only the logged-in user\'s open agents or create a permitted new agent.',
      'Prompt enhancement operates only on a supplied draft and never reads another user\'s agent.',
    ],
    quickstart: [
      '1. Authenticate HTTP requests with a scoped API Key or POST /api/auth/login and persist the returned cookie securely',
      '2. GET /api/agent/capabilities — read this current contract',
      '3. GET /api/projects — select a visible project whose tool_access permits the desired mode and CLI',
      '4. POST /api/sessions — create a permitted session (returns session id)',
      '5. GET /api/sessions/:id/conversation — read public conversation history',
      '6. POST /api/sessions/:id/input — submit a follow-up through the managed agent',
    ],
    stateMachine: {
      states: {
        busy: 'The managed agent is working.',
        idle: 'The native runtime reports no active turn.',
        waiting_for_input: 'The agent is waiting for a response. Inspect pending questions on the conversation.',
        unknown: 'No current observation is available.',
      },
    },
    promptTypes: {
      choice: 'Options in a pending question.',
      confirmation: 'The agent is waiting for input without a list of options.',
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
        keywords: ['查找项目', '项目列表', '列出项目', '可访问项目', 'OpenCode ACP', 'DeepSeek Harness SDK', 'dsh', 'Pi Coding Agent', 'launch_providers', '跨引擎订阅账号', 'Pi 使用 Codex 账号','Freehand 使用 Codex 账号', 'Grok 订阅', 'Gemini 订阅'],
        description: 'List projects visible to the authenticated user. Each project includes tool_access flags: can_session, can_terminal, and session_clients.',
        response: { projects: 'Project[] with tool_access', agents:'Registered engines with optional idle_prepare for browser prewarming and launch_providers (authorized id, name, models, defaultModel, optional api_key_id for matching sources across engines, optional binding_aliases listing authorized historical environment IDs for the same credential (match only; launch with id) and optional reasoning_efforts keyed by model. Includes compatible shared API keys and verified subscription accounts). Intersect with project session_clients.' },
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
        response: { ok: 'boolean', project: 'Project', snapshot_warning: 'Optional string. The database change is committed. Backup will retry automatically. Do not resubmit.' },
        keywords: ['添加项目', '注册项目', '创建项目'],
        description: 'Register an existing project directory. Requires the projects_create write role grant. Use project knowledge to save reusable project guidance.',
        request: {
          name: { type: 'string', required: true },
          path: { type: 'string', required: true, description: 'Existing directory path.' },
          description: { type: 'string', required: false },
        },
        errors: { 400: 'Invalid name/path or a retired project prompt field', 403: 'Project creation permission required', 409: 'Path is already registered' },
      },
      {
        category: 'Projects',
        method: 'PATCH',
        path: '/api/projects/:id', resource: 'project', operations: ['update'],
        response: { ok: 'boolean', project: 'Project', snapshot_warning: 'Optional string. The database change is committed. Backup will retry automatically. Do not resubmit.' },
        description: 'Update name, description or color. Requires project write level. Use project knowledge to save reusable project guidance.',
        errors: { 400: 'No changes or a retired project prompt field', 404: 'Project not found or not writable' },
      },
      {
        category: 'Projects',
        method: 'DELETE',
        path: '/api/projects/:id', resource: 'project', operations: ['delete'],
        response: { ok: 'boolean', snapshot_warning: 'Optional string. The database change is committed. Backup will retry automatically. Do not resubmit.' },
        description: 'Stop its active sessions and remove the project registration. Requires project delete level; session history is retained.',
      },
      { category:'Projects',method:'GET',path:'/api/projects/:id/access', resource: 'project', operations: ['access'],description:'List project user grants and available Agent clients. Project owner, administrator or project_access reader only.' },
      { category:'Projects',method:'PUT',path:'/api/projects/:id/access/:userId', resource: 'project', operations: ['grant'],description:'Grant a user read, write or delete access to one project. Owner, administrator or project_access writer only. Read-only grants cannot create sessions or run programs.',
        request:{access_level:{type:'read | write | delete | null',required:false},can_session:{type:'boolean',required:true},can_terminal:{type:'boolean',required:true},session_clients:{type:'string[]',required:true}} },
      { category:'Projects',method:'DELETE',path:'/api/projects/:id/access/:userId', resource: 'project', operations: ['revoke'],description:'Revoke one project grant. Owner, administrator or project_access writer only.' },
      {
        category: 'Sessions',
        method: 'GET',
        path: '/api/sessions', resource: 'session', operations: ['list'],
        keywords: ['列出会话', '会话列表', '查找运行中的会话', '项目会话用量', '各标签页 Token 用量'],
        description: 'List visible sessions. status filters persisted lifecycle, and the default full view includes agent_runtime.state when available. Use that field for current Agent execution. Cleanup jobs expose record_deletion (pending or failed) and optional record_deletion_error with a safe failure stage and code. tab_closed=true means a permanent close was accepted and the record is only tracking cleanup. When known and visible to the caller, agent_account_label is the configured name of the bound Agent account or provider, without the source prefix added by the subscription picker. stop_reason=memory_pressure identifies a session paused by automatic memory cleanup.',
        request: {
          status: { type: 'string', required: false, description: 'Filter by persisted session lifecycle status.' },
          project_id: { type: 'string', required: false, description: 'Filter by project.' },
          include_usage: { type: '1', required: false, description: 'Return each visible record’s saved Token totals, estimated cost, model requests and tool calls. Includes the agent’s current and retained native bindings, excluding inherited duplicate requests, consistent with the agent usage report.' },
          session_id: { type: 'string', required: false, description: 'Read at most one accessible session, including a directly shared agent. Intersects with status and project_id, and ignores the default recent-history limit.' },
          view: { type: 'summary | workspace | full', required: false, default: 'full', description: 'Summary returns stored identity, status and metadata. Use project_id with summary to include all visible older and shared agents in that project. Workspace adds an available runtime observation without waiting and starts runtime observation for a scoped project. Full reads live status and previews.' },
        },
        response: { sessions: 'Session[]. can_recover_on_open is true when the saved conversation supports automatic reconnect. With include_usage=1, platform_only_deletion=true marks an ended personal record whose provider was removed. Its native files are preserved on confirmed platform-only deletion. recorded_usage holds tokens, cost, optional costs for multiple currencies, requests, tool_calls, tool_rounds, complete, coverage and reasons, or null when no usage is recorded.', view: 'Present when a lightweight summary or workspace view is requested.' },
        errors: { 400: 'Invalid view, session ID or include_usage flag', 401: 'Authentication required', 403: 'Usage access changed', 409: 'Session binding changed during usage lookup', 503: 'Usage reader temporarily unavailable' },
      },
      {
        category: 'Sessions',
        method: 'GET',
        path: '/api/sessions/:id', resource: 'session', operations: ['read'],
        description: 'Read one owned or directly shared session. my_access_level reports effective access. Reviewed recipient sessions include shared_history and can_manage_access=false. agent.sessionHost describes the effective host. Optional record_deletion, record_deletion_error, tab_closed, agent_account_label and stop_reason follow session list rules.',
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
        description:'List target models for an authorized engine_targets or account_target entry from session controls. Requires the administrator owner of a writable agent.',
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
        category:'Session control', method:'POST', path:'/api/sessions/:id/engine/prepare', resource:'session',operations:['prepare_engine'],
        keywords:['引擎切换预热','预备目标引擎'],
        description:'Browser only. Optionally warm a blank target for the administrator owner of a writable project agent. Same checks and input as switch_engine. Does not import history, submit a task or change the active binding. Agents should invoke switch_engine directly.',
        request:{expected_agent_id:{type:'string',required:true},expected_native_id:{type:'string',required:true},agent_id:{type:'string',required:true},environment_id:{type:'string',required:true},model_id:{type:'string',required:true},reasoning_effort:{type:'string',required:false},mode:{type:'full | brief | empty',required:true}},
        response:{ready:'Whether a matching blank is ready. False is nonfatal, including unsupported targets.'},
        errors:{400:'Invalid selection',403:'Browser session or access required',404:'Session unavailable',409:'Stale source or invalid model'},
      },
      {
        category:'Session control', method:'POST', path:'/api/sessions/:id/engine', resource: 'session', operations: ['switch_engine'],
        keywords:['切换 Engine','同引擎切换账号','dsh 切换账号','Pi 切换账号','Freehand 切换账号','OpenCode 切换账号','跨引擎切换','Codex 切换 Claude Code','Claude 共享 Codex Provider','Grok 订阅切换 Engine','切换到 Pi','切换到 Freehand','切换到 dsh','切换到 OpenCode','完整迁移','简要迁移','空白切换'],
        description:'Switch an idle agent between Codex, Claude Code, OpenCode, dsh (deepseek), Pi and Freehand. Only enabled, authorized Providers appear. Administrator owner, write access and target account usage authorization required. Read controls.engine_targets then engine-models. To change accounts within Pi, Freehand, OpenCode or dsh, keep agent_id unchanged and select another environment from controls.account_target.environments. Claude targets include authorized shared Codex Providers. Verify the selected environment against session.agent_environment_id and check controls.provider and controls.model after switching. Keeps the tab and sends no draft. Full, brief and empty return when ready. Background cleanup archives before deletion and retains the source on archive failure. Full imports up to 256 KiB of public history, brief imports up to five turns, empty starts fresh.',
        request:{expected_agent_id:{type:'string',required:true},expected_native_id:{type:'string',required:true},agent_id:{type:'string',required:true},environment_id:{type:'string',required:true},model_id:{type:'string',required:true},reasoning_effort:{type:'string',required:false},mode:{type:'full | brief | empty',required:true}},
        response:{session:'Updated agent and native binding',history_id:'Source record ID',previous_conversation_deletion:'All modes: pending or failed. Retry failed cleanup by history_id.',warning:'Optional recovery warning'},
        errors:{400:'Invalid selection',403:'Access denied',404:'Session unavailable',409:'Busy, stale source or startup failed',503:'Unknown result. Read current controls before retrying.'},
      },
      {
        category:'Sessions', method:'GET', path:'/api/sessions/:id/context-breakdown', resource:'session', operations:['context'],
        keywords:['查看对话上下文用量明细','上下文 Token 详情','上下文分类统计','Freehand 上下文分类','context breakdown'],
        description:'Read visible category counts only if controls.agent.capabilities.contextBreakdown is true and native_id is bound. Never starts a turn. Use usage.last for native occupancy, not category totals or journal history.',
        request:{refresh:{type:'true',required:false}},
        response:{context:'source=jsonl (visible log), model_request (latest receipted input) or journal (partial public history only). Check exact, method, partial, warnings, checked_at, observed_at and nullable usage. categories[] exposes counts and nullable tokens, never message bodies. Empty categories mean no sample.'},
        errors:{400:'Invalid refresh',403:'Read denied',404:'Session missing or no longer accessible',409:'unbound or unsupported',429:'Busy',503:'Read failed'},
      },
      {
        category: 'Sessions', method: 'GET', path: '/api/sessions/:id/controls', resource: 'session', operations: ['controls'],
        keywords: ['运行中能否插话', '查询排队能力', '上下文占用', '上下文窗口', 'Claude Code 上下文', 'Pi 上下文','Freehand 上下文', 'dsh 底栏用量', 'openCode 上下文', '会话累计用量', '本会话预估金额', 'session cost', 'context usage'],
        description: 'Read the accessible session model, runtime controls and available models. While the shared subscription catalog warms, authorized existing sessions remain visible with empty models, a warning and can_edit=false. Optional ?refresh=true refreshes native data. Model metadata can include release_date, context_window, official_context_window, input_modalities, reference_credits, official api_pricing and separately available provider_pricing. For API Providers including openCode, dsh, Pi and Freehand, provider.update accepts fields.providerRateMultiplier as a positive decimal string or an empty string to clear. It applies to the official tariff fallback for subsequent requests without restarting the engine.',
        response: {agent:'Descriptor with capabilities.immediateInput for active-turn submission, followUpInput for after_current_turn and cancelQueuedInput for cancellation. Capability is not permission or a delivery receipt. Only open session.context when capabilities.contextBreakdown is true and native_id is bound.',
          usage:'Nullable token counters. Optional usage.costs is the current native session estimate by unit and basis, not wallet charges or agent totals. Entries have amount, unit, optional basis and complete; false marks partial coverage. Empty or absent means unknown. Divide last.total_tokens by window for context occupancy when both are known. Claude uses the configured Provider window or the selected model capacity. For openCode, dsh, Pi and Freehand, total counts recorded usage in the current native session and last is the latest request, including in multi-request turns. Unknown counters remain null. Optional window_source=catalog identifies a provider or catalog capacity capped by the configured engine profile. API keys use modelContextOverrides before discovery and catalog values. Only Codex applies its native reserve. Models retain official_context_window separately and can report max_output_tokens.',
          provider:'For Pi, Freehand, OpenCode and dsh the bound account name, with its ID in account_target.current. Otherwise the current Provider ID when known. Claude shared Codex Providers use _codex_<source-id>.',model:'Current model ID when known.',
          effort:'For openCode, dsh, Pi and Freehand with selectable efforts, default preserves native reasoning. A matching model with omitted launch effort has no pending change.',
          account_target:'When supported, current environment ID, display name (source · account for subscriptions, upstream · optional account · key · optional group for API sources) and authorized alternative environments[{id,name,default_model?}] for this engine, excluding aliases of the current key',engine_targets:'Authorized alternative engines with id, label and environments[{id,name}], with duplicate API Key bindings collapsed',engine_transfer:'Optional source_label, mode and history_bytes for the current binding',models: 'AgentModel[]; optional api_pricing and provider_pricing include currency, source, and prices per million Tokens for each documented band. api_pricing.reference_only identifies an official reference tariff for a subscription or gateway. api_pricing.provider_multiplier is the manual or automatically synced multiplier for the official tariff fallback.'},
        errors: { 400: 'Invalid refresh flag', 404: 'Session not found or not accessible', 409: 'Session has no native identity' },
      },
      {
        category: 'Sessions', method: 'PUT', path: '/api/sessions/:id/controls', resource: 'session', operations: ['update_controls'],
        description: 'Update model parameters for a session with tab write access using its current account or Provider engine catalog. An account catalog can advertise a Provider without a separately configured engine. Send a full preference, JSON null to clear a pending preference, or a partial execution object with both expected identities to change subsequent model requests in place. An unloaded supported session can save a preference for recovery. For openCode, dsh, Pi and Freehand use an effort advertised by the selected model, or empty effort to retain native defaults. Changes take effect next turn.',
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
        response: { prefix: 'Append the draft verbatim and shift attachment offsets by the prefix length. The JSON includes history_hint. Native compaction summaries are excluded from public progress. The fixed boundary after the JSON is independent of the hint wording.' },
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
        description: 'Analyze stored usage across the current and retained conversations of one accessible agent. Access is checked again before returning. A 503 indicates temporary unavailability. Non-interval reports include settled turns from the current managed journal by closing time, not live progress. Group native request receipts by local period, model or speed. The models view returns flat lifetime model and speed totals. Interval view sorts and filters Final or open rows across bindings and retains the Final, Progress and Item hierarchy. Copied request receipts marked inherited are excluded from request aggregates.',
        request: { query: {type:'JSON-encoded query parameter',required:true,description:
          'view: interval, hour, day, week, month, total, model, speed, or models. Optional timezone (IANA, default UTC), inclusive from/to (YYYY-MM-DD), sort {key,direction:asc|desc}, filters {column:{text?,min?,max?,missing?}}, and offset from next_offset. Columns: label, detail, input, cached, uncached, hit, reasoning, output, total, round, call, cost. Numeric filters apply to root rows. Group label text matches request dimensions before aggregation. Sort applies at each level. Expand using a row’s group array for aggregate views or parent=id for interval view.'} },
        response: {report:'{ rows: UsageReportRow[], next_offset: number | null } | null. Each row has usage coverage and an optional cost breakdown for uncached input, cached input, output, and reasoning. Credits including their breakdown are converted to USD equivalent in grouped views. Mixed currencies are listed separately with their own breakdowns.'},
        errors: {400:'Invalid usage report query',404:'Session or interval source not found or not accessible',503:'Report reader temporarily unavailable. Retry the same read later.'},
      },
      {
        category:'Sessions',method:'POST',path:'/api/sessions/prepare',resource:'session',operations:['prepare'],keywords:['创建 agent 前预热','批量准备备用线程','prepare standby threads','Pi 新建预热','Freehand 新建预热','OpenCode 新建预热','dsh 新建预热'],
        description:'Browser only. Prepare unbound blanks for new idle agents advertising idle_prepare (Codex, OpenCode, dsh, Pi and Freehand). Requires the same project, environment and model permissions as creation. Does not submit input or create an agent.',
        request:{count:{type:'integer',required:false,default:1,description:'Codex accepts 1 to 50 standby threads. OpenCode, dsh, Pi and Freehand accept one blank per request.'},project_id:{type:'string',required:true},project_path:{type:'string',required:true},cli_type:{type:'string',required:true},environment_id:{type:'string',required:true},launch_preference:{type:'object',required:false,description:'Same model_id, reasoning_effort and service_tier as creation.'}},
        response:{count:'Number requested',ready:'true when every requested standby is ready. Creation must still claim it with require_prepared.'},
        errors:{403:'Browser session or access required',503:'No standby available'},
      },
      {
        category: 'Sessions',
        method: 'POST',
        path: '/api/sessions', resource: 'session', operations: ['create'],
        keywords: ['OpenCode', 'ACP', 'DeepSeek Harness SDK', 'dsh', 'Pi Coding Agent', 'Freehand ACP', 'Freehand 宿主机', 'Freehand 沙箱', '新建 Freehand', '新建托管 agent'],
        description: 'Create a session in a registered project using a mode and CLI permitted by the authenticated user. Managed conversations start on the server and return once their native thread is ready. A rejected synchronous launch without a native identity rolls back the new record. For submission=unknown check session_id before retrying.',
        request: {
          project_id: { type: 'string', required: false, recommended: true, description: 'ID returned by GET /api/projects.' },
          project_path: { type: 'string', required: true, description: 'Must match the registered project path.' },
          tab_name: {type:'string',required:false,description:'Initial visible name for an agent.'},
          allow_private_knowledge: {type:'boolean',required:false,default:true,description:'Set false for a shareable agent that skips personal memory and Skills.'},
          launch_preference: {type:'object',required:false,description:'Optional model_id, reasoning_effort and service_tier. Validated by the selected Agent and environment before launch.'},
          require_prepared:{type:'boolean',required:false,description:'Browser only. Require an existing matching idle thread. No inline launch on a miss (409).'},
          background_start: {type:'boolean',required:false,default:false,description:'For an empty Session, accept managed startup with HTTP 202 and a launching session. Follow up by session.id until running or failed. Leave false when sending initial input.'},
          task: { type: 'string', required: false, description: 'Optional initial message for Session mode. Omit or leave blank to open an idle session without sending input.' },
          mode: { type: 'session', required: false, default: 'session' },
          cli_type: { type:'registered Agent ID', required: false, default: defaultProjectAgent, description: 'Used by Session mode. On Linux and macOS, Freehand runs on the host as the service OS user for direct browser input and verified project automation when the submitting administrator owns both the project and the agent in its registered workspace. Other senders run in a sandbox without direct network access. The server selects the mode on each input.' },
          environment_id: { type:'string', required:false, description:'For agents with launch_providers (opencode, deepseek, pi, freehand), required. Choose its id from GET /api/projects, optionally set launch_preference.model_id and a reasoning_effort advertised for that model. Pass only the chosen environment_id, never a separate Provider or login. Missing binding returns 400, denied 403, invalid model 409. For Codex the default native environment requires authorization.' },
        },
        response: { ok: 'true', session: 'Created session with its effective agent.sessionHost, native identity when ready, and optional agent_account_label. Use session.id for control endpoints.' },
        errors: { 400: 'Missing required fields', 401: 'Not authenticated', 403: 'Project, engine or account access denied', 409: 'Launch unavailable. With submission=unknown, check session_id before retrying to avoid duplicate input.', 429: 'Active agent limit reached' },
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
        keywords: ['一键关闭并永久删除 agent', '永久关闭 agent', '清理已移除 Provider 的会话记录', 'delete project agent'],
        description: 'With close_tab=true, a browser user with effective agent delete permission permanently closes a project agent. Acceptance immediately revokes its schedules and share links; background cleanup stops the session and preserves usage before deleting tab-owned data. Use stop and background for the existing history cleanup modes, which require pausing enabled schedules.',
        request: {
          platform_only: { type:'boolean',required:false,description:'Use true alone for an owned ended project record marked platform_only_deletion. Queues platform data cleanup only after the Provider was removed. Requires project ownership, delete access and completed archiving.' },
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
        method: 'GET',
        path: '/api/sessions/:id/state', resource: 'session', operations: ['state'],
        description: 'Get current session state without side effects.',
        response: {
          sessionId: 'string',
          processState: 'busy | idle | waiting_for_input | ready | interrupted | failed | unknown',
          lastActivity: 'number (epoch ms) | null',
          promptType: 'choice | confirmation | null',
          choices: 'string[] | null',
        },
      },
      {
        category: 'Session control',
        method: 'POST',
        path: '/api/sessions/:id/input', resource: 'session', operations: ['input'],
        keywords: ['Codex 共享引擎重连', '发送结果待确认', '会话发送附件', 'dsh 粘贴截图', 'Pi 图片附件', 'OpenCode 图片附件', 'Freehand 图片附件', 'Freehand 粘贴截图', 'Freehand 运行中插话', 'Freehand QQ 私聊读取桌面', 'Freehand 默认授权', 'Freehand 免审批', 'Freehand 子 agent 回报', 'Freehand 定时任务授权', 'Freehand 配对任务', 'Mac 桌面只读授权', 'Freehand 立即发送追问', 'Pi 运行中插话', 'Pi 立即发送追问', '渠道跟进项目会话', '追问项目原会话', 'Codex 模型不支持自动换号', 'follow up in the original project conversation'],
        description: 'Submit a follow-up to an existing project conversation, including from a channel superAgent with target write access. For a busy session, check agent.capabilities.immediateInput in session.controls before submitting. Without this capability, wait until idle. Only request after_current_turn when followUpInput is true. Pi accepts same-writer steering before the next model call after current tools finish. Freehand accepts same-writer text and image steering only for the active prompt. On Linux and macOS Freehand defaults to host execution with automatic command approval for a direct browser session of the owning admin in their own registered project, private web superAgent or exclusively owned bound QQ private chat. QQ results stay on the web for these inputs. Explicit desktop restrictions remain read-only. No per-turn directive or client flag is needed. In owned projects this also applies to verified handoffs from the same admin’s projects, paired deliveries and project schedules. Ordinary API calls and inbound channel messages cannot grant desktop access or automatic command approval. A submitted receipt confirms acceptance only. Pending interactions and stopping runs reject steering. Sessions use the native conversation source. Does not cancel the current operation, reset output, or wait for an agent reply. Agent write access and project write access are required. Direct input to child agents is rejected with 403; use an authorized Agent Docs handoff. Advisory context reminders are skipped while the Agent is running. Immediate browser input during a running turn continues that turn without automatic transformations. Queued follow-ups and agent API calls still enforce automatic rules. The runtime is checked again at dispatch. Conversation input first uses the current account, including at zero displayed quota. If Codex explicitly rejects submission because its subscription quota is exhausted or its ChatGPT account does not support the selected model, the platform tries authorized alternate subscriptions without checking quota snapshots, using the same input identity and brief history. Another explicit subscription quota or account model rejection advances to the next account. Other definite failures retry on the same account up to five times with exponential backoff. Uncertain delivery uses the same backoff to look for a receipt without submitting again. Successful switches return guard_action=brief and the resulting native_id.',
        request: {
          input: {type:'string',required:true,description:'Text, at most 64 KiB; may be empty when attachments are present.'},
          after_current_turn: {type:'boolean',required:false,description:'Use true with conversation source to dispatch through the native queue. A busy target without queue capacity rejects the input.'},
          source: {type:'string',required:false,description:'Use conversation to submit directly to the bound native engine. Required for managed sessions. Before dispatch, a managed Codex input can restore its unloaded native thread on the bound engine, including for queued input. Codex may reconnect once before dispatch. A lost receipt after dispatch remains unknown without automatic replay.'},
          client_id: {type:'string',required:false,description:'Client correlation ID for matching the native user-message echo. IDs already reserved by platform submissions are rejected with 409.'},
          expected_environment_id:{type:'string',required:false,description:'Expected Agent environment ID; defaults on existing sessions are native. A changed environment is rejected with 409 submission=rejected.'},
          expected_native_id:{type:'string',required:false,description:'Opaque native conversation ID expected by the caller, including after input-check. A changed or missing binding is rejected before input submission with 409 submission=rejected.'},
          guard_token:{type:'string',required:false,description:'Short-lived confirmation token returned in send_guard on rejection or by input-check, bound to user, native session, exact input/attachments/batch and current policy. Valid tokens acknowledge reminders only. An unresolved automatic rule or a missing/mismatched reminder confirmation returns 409 with submission=rejected and send_guard before dispatch.'},
          batch: {type:'array',required:false,description:'Optional 1–100 {length,attachments} segments of the input (UTF-16 lengths, attachment counts), separated by two newlines. Requires source=conversation and client_id. Persisted as message.batch parts for history and streaming cards.'},
          attachments: {type:'array',required:false,description:'Up to 8 {kind: image|file, name, path, offset?} references returned by this session’s paste-image/paste-file endpoints. New uploads are stored outside project/Git directories; paths are opaque and tab-authorized. Owned legacy attachment references remain readable. Images total at most 10 MiB, each file and all attachments at most 500 MiB. Session file uploads above 100 MiB use application/octet-stream with the filename query parameter. Check agent.capabilities.attachments. OpenCode, dsh, Pi and Freehand send native images and file references. Known text-only models reject images with 409. Use a new client_id when changing attachments.'},
        },
        response: {id:'Session id',status:'submitted or queued. Confirm actual receipt with GET /api/sessions/:id/conversation by matching native_id and a user message client_id to the submitted binding and input identity',guard_action:'brief when automatic subscription account handoff occurred',native_id:'New native conversation ID when automatic subscription account handoff occurred'},
        errors: {409:'submission=rejected with send_guard indicates the target send policy blocked the input. required_action=brief selects brief history into a new native conversation. Codex shared Engine preparation failures also return submission=rejected before dispatch. Other 409 replies can indicate a changed binding, an existing client_id or an unavailable queue. Read the error and verify the binding or receipt before retrying.',503:'submission=unknown means receipt is uncertain. Check native history by client_id before retrying.'},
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
        method: 'GET',
        path: '/api/context', resource: 'agent', operations: ['context'],
        description: 'Return a concise, low-token summary of the logged-in user\'s active sessions.',
      },
      {category:'Session control',method:'POST',path:'/api/sessions/:id/input-check', resource: 'session', operations: ['check_input'],keywords:['发送提醒', '发送前检查', '缓存提醒', '发送保护默认关闭', '原生上下文管理'],description:'Optional read-only check of context and idle rules. Platform send protection is off by default. Saved policies still apply. Without an active rule for this Provider, the check skips native telemetry and leaves context and idle values null. Accepts input, attachments and batch. Rules apply to all Providers or the selected Provider identities for the session. Automatic rules take precedence over reminders. While the Agent is running, advisory context reminders and their cost estimates are suppressed. For immediate browser input only, running turns also skip automatic actions. The next idle send evaluates all rules again. The check does not read account quota. Submit regular messages directly to /input. To bind a confirmed input to the checked conversation, pass its native_id as expected_native_id.',
        response:{enabled:'Platform send protection switch, independent of Provider scope',needs_confirmation:'Whether a reminder or an automatic rule matched',required_action:'new | brief | compact | null. A non-null action requires resolving the matched rule before input can be sent.',token:'Short-lived confirmation token, or null when an automatic rule matches',cache_miss_estimate:'Reminder-only scenario for the next request. {tokens, cost: {amount, unit} | null} compares charging the previous cached input at the ordinary input rate with retaining its cache hits, using recorded rates. Null if no positive cache count can be estimated.',can_compact:'Native compaction available for this check. False when runtime was not checked.',can_new:'Fresh conversation available for this check. False when runtime was not checked.',context_percent:'Latest observed context occupancy or null',idle_minutes:'Minutes since the last completed turn or null'}},
      {category:'Session control',method:'POST',path:'/api/sessions/:id/compact', resource: 'session', operations: ['compact'],keywords:['原生压缩', '压缩后切换会话', '压缩后清理旧会话'],description:'Request native compaction. Requires an administrator who owns the session and has agent write permission. Acceptance does not confirm completion or deletion. Engines supporting checkpoint handoff can automatically switch to a new native ID within the same agent once idle and queue cleanup of the previous record. Await native completion, refresh the binding and recheck the target send policy before submitting input.',
        request:{before_send:{type:'boolean',required:false,description:'Set true only when sending a pending draft immediately after compaction. Allows the send to precede automatic checkpoint handoff. Does not submit input.'},expected_native_id:{type:'string',required:false,description:'Native conversation identity from input-check. If it changed, the compaction request is rejected.'}}},
      {category:'Session control',method:'GET',path:'/api/sessions/:id/environments/:environment/models', resource: 'session', operations: ['environment_models'],
        keywords:['切号可用模型', '共享 Key 切号', '账号模型缓存', 'read destination model snapshot'],
        description:'Read the model catalog of an authorized target for the caller’s own session. Codex uses the background account snapshot. Claude uses its configured Provider catalog. Account migrations use the authorized launch model catalog. This request does not contact the target engine or start a model probe.',
        response:{models:'Model catalog for the selected environment',default_model:'Configured default model or null',state:'pending | ready | stale | unavailable',checked_at:'Last successful Codex collection time or null'},
        errors:{403:'Environment or Agent API read permission denied',404:'Session or environment not found'}},
      {category:'Session control',method:'GET',path:'/api/sessions/:id/environments', resource: 'session', operations: ['environments'],description:'List available environments for the owned session with environment switching support. Controllable Codex system accounts include system_username for matching an account given by its OS name.',
        response:{current:'Current environment ID',history_mode:'copy, fresh or full',preserve_settings:'Whether model and effort may both be omitted',environments:'Available environment IDs, labels, control eligibility and system_username when authorized. Equivalent API Key bindings appear once, preserving the current ID'}},
      {category:'Session control',method:'POST',path:'/api/sessions/:id/environment', resource: 'session', operations: ['switch_environment'],description:'Switch a session to an authorized environment through the dashboard session API. Pass the environment ID unchanged from the session list, including shared Key routes. Read the target model snapshot first. When the snapshot has no models and is not ready, use session.preflight once for the chosen target before stopping or switching. If the user selected a switch during execution, request stop with wait_for_idle before transferring. For Codex, copy and verify native history before replacing the active binding. After verification, queue source cleanup. Agents should use POST /api/agent-docs/tabs/:id/environments.',
        response:{history_id:'Source cleanup record',previous_conversation_deletion:'pending or failed',warning:'Optional recovery warning',session:'Updated agent'},
        request:{environment_id:{type:'string',required:true},model:{type:'string',required:false,description:'Supply with effort for an explicit selection. Required unless preserve_settings is true and expected_native_id is supplied.'},effort:{type:'string',required:false,description:'Supply with model. For Codex with expected_native_id, omit both to preserve the source settings.'},provider:{type:'string',required:false,description:'Pass the selected catalog model provider unchanged when present, regardless of selector type.'},expected_native_id:{type:'string',required:false,description:'Compare the current native binding and require an idle source. Required for full history migration. Codex requires this field when preserving model and effort.'}}},
      {category:'Session control',method:'POST',path:'/api/sessions/:id/new-conversation', resource: 'session', operations: ['new_conversation'],keywords:['新开自动切号','原模型当前不可用','新会话备用订阅账号','fresh conversation automatic account fallback'],description:'Create an empty native conversation in the same agent with guidance to look up earlier dialogue through the platform MCP history tool. Return once the new session is ready. Background cleanup writes the previous public dialogue to the agent archive before deleting old native and platform records. A failed archive leaves the previous history available in its project. During background work the history search can return archive_state=pending. The session owner must have agent write permission and be an administrator. On a confirmed Codex subscription rejection or unavailable model, an implicit environment can switch to an authorized subscription that can create the same model and effort. Optional environment_id selects an authorized target environment and requires expected_native_id to match an idle source conversation. Unsupported targets are rejected.',
        request:{brief_check_input:{type:'string',required:false,description:'Browser cookie only. With brief=true and expected_native_id, check the exact prepared text (up to 64 KiB) on the fresh session. No attachments, batches or submission.'},preparation_ms:{type:'integer',required:false,description:'Optional client-measured preparation time in milliseconds (0–120000), only with brief=true. Added to the displayed handoff duration.'},brief:{type:'boolean',required:false,description:'Mark a prepared brief handoff in the browser timeline. This flag does not import or send messages.'},preference:{type:'object',required:false,description:'Optional model, effort, provider and service_tier preference; the current model is used when omitted.'},expected_native_id:{type:'string',required:false,description:'Expected source native conversation identity; required when environment_id is supplied.'},environment_id:{type:'string',required:false,description:'Authorized target Agent environment; omit to try the current environment first and allow account fallback.'}},
        response:{send_guard:'Optional fresh input-check for brief_check_input. When absent, call input-check separately. Never repeat a successful switch.',session:'Fresh platform session with a new native identity and its environment',account_handoff:'Present after automatic account fallback, with the verified native_id and environment_id',previous_conversation_deletion:'pending | failed — pending means durably queued for background cleanup',history_id:'Previous platform record ID for tracking the deletion',warning:'Optional warning when the new conversation is ready but deletion could not be scheduled'},
        errors:{409:'The operation was rejected. The original binding is retained when no eligible account can create the requested conversation.',503:'Native conversation creation could not be confirmed. Check the current binding before attempting again.'}},
      {category:'Sessions',method:'GET',path:'/api/sessions/:id/native-children', resource: 'session', operations: ['native_children'],
        keywords:['查看 Codex 原生子 Agent', '查看 Claude 原生子 Agent', '左侧子 Agent 状态', 'native subagent tree'],
        description:'List the native subagent tree of a readable parent agent in its current agent environment. Returns children with id, nullable parent_id, name, role, model, status and updated_at. Pass child_id to read recent assistant replies from a verified descendant. Requires agent_api read and session/environment access. Returns 404 for an inaccessible agent, a changed binding, or a child outside the tree, 409 for an unsupported or unbound session, and 503 if native history cannot be read.',
        request:{child_id:{type:'string',required:false,description:'Native descendant ID returned by a list for the same parent agent.'}},
        response:{children:'Native descendant rows, up to 100 for the current parent thread.',replies:'Up to 12 recent assistant excerpts when child_id is provided. Claude previews return 503 for local transcripts over 16 MiB or SDK histories over 4096 messages.'}},
      {category:'Session control',method:'GET',path:'/api/sessions/:id/conversation', resource: 'conversation', operations: ['read'],keywords:['读取会话历史','查看思考摘要','openCode 对话用量','dsh 对话用量','Pi 对话用量','Freehand 对话用量','实时额度耗用','逐步用量','压缩耗时','压缩前后 Token','简要压缩前后 Token','上下文窗口占用率','本段用量明细','压缩缓存率','分项金额','回答分项模型单价和倍率','会话上下文','启动提示词','平台注入提示词','Pi 首轮系统提示词','Freehand 首轮系统提示词','dsh 首轮提示词','openCode 首轮提示词','Claude Code 系统提示词','agent 自带提示词','查看会话中生成的图片','agent 产物目录','agent artifact directory','generated images conversation history'],description:'Read paginated conversation history. Agent credentials are limited to their own conversation. On a request without after or before, include_context=true adds startup_context with launch prompts only, from the initial history window and the managed launch snapshot. Native first-request sections may appear after the first user record. Use startup_kind when present and preserve text verbatim. For historical injections including later updates, follow context_before alone until absent, merging by id and ordering by sequence. A stale cursor returns 409. Managed SDK sessions also return their current configured knowledge catalog in managed_knowledge_context. For openCode, dsh, Pi and Freehand, turn statistics may include first_input_tokens (first request input) and last_total_tokens (last request total). Missing receipts stay unknown. Compaction summaries may carry compaction.before_tokens, after_tokens, optional before_window and after_window (context limits in tokens for each reading), duration_ms and usage (recorded total_tokens, tokens, requests, tool_calls, costs[].breakdown, complete, estimated_quota_percent, last total and next input token counts). tokens.input_tokens includes cached_input_tokens. The cache hit rate uses their ratio. costs[].breakdown.input excludes cache hits, cache covers hits and output includes reasoning. Missing readings are unknown. Compaction summary cards may identify an earlier internal assistant echo through compaction.replaces_message_id. User messages may carry verified project attachment references. artifact_directory, when present, is the absolute path for the current agent for deliverables. Store generated reports, PDFs and images there and return absolute file links. A generated image appears as an assistant item with generated_image {path, name, source_path?}. Its PNG is available through the authorized project file preview. source_path is an optional original-name alias. Claude assistant messages may carry visible thinking fragments under the same native message identity as the answer. Claude API errors carry phase=error, including error.code=rate_limit for an upstream 429. Set include_runtime=false for a history-only response with runtime=null.',
        request:{after:{type:'string',required:false},before:{type:'string',required:false},limit:{type:'integer',required:false,default:40},include_context:{type:'boolean',required:false},context_before:{type:'string',required:false,description:'Return only the next recorded context window using this cursor.'},include_runtime:{type:'boolean',required:false,default:true}},
        response:{artifact_directory:'Optional absolute directory for this agent. Return absolute file links for deliverables.',messages:'Authorized native history page. Optional thinking content blocks are provider-visible summaries, separate from answer text. Missing usage details are unknown. A user item may carry a separate injected_context notice. Use the returned message id as a cursor. Match a submitted user item by client_id, order by sequence. For openCode, dsh, Pi and Freehand, statistics.interval covers the individual item, statistics.segment is a running progress snapshot and statistics.conclusion covers the whole answer including earlier steps. Use the conclusion once for turn totals (requests, tool_calls, tokens, complete and optional cost). Optional cost.tariffs[] groups priced requests by model, rates (cost.unit per million tokens) and multiplier. tokens.input excludes cache and writes; tokens.output includes reasoning. Use cost.amount and cost.breakdown for final estimates. Missing rates are unknown.',startup_context:'Recorded context items with id, sequence, text and optional startup_kind (system, environment, model, agents, skills, project_rules, workspace, date). Untyped text uses the original context wrappers. For openCode, dsh, Pi and Freehand, include_context=true on the initial page returns the recorded, redacted first main request instructions and platform catalog if available. Earlier unrecorded sessions may return an empty array.',context_before:'Optional cursor for remaining context',native_id:'Current native conversation ID',runtime:'Native execution observation or null when omitted',has_more:'Earlier messages are available'}},
      {
        category: 'Session control',
        method: 'WS',
        path: '/api/sessions/:id/conversation/stream', resource: 'conversation', operations: ['stream'],
        keywords: ['新开预热', '简要压缩预热', '会话实时进展', '查看工具调用详情', '加载完整命令', '工具参数和结果', '实时预览文件写入', 'conversation tool call details'],
        response: {statistics:'Message statistics may carry cost.tariffs as in conversation.read.',write_preview:'Optional redacted draft in snapshot or patch.state. Replace on each state, clear when absent.',usage:'Usage frames carry native_id, observed_at and usage with optional usage.costs (settled session estimates as in session.controls) and the same last.total_tokens and window as session controls. Claude forwards transcript usage while the SDK stream is connected. For openCode, dsh, Pi and Freehand the current native session totals and latest request are replayed on reconnect. window_source=catalog indicates configured or catalog capacity capped by known engine limits.'},
        description: 'Cookie-authenticated conversation stream. OpenCode, dsh, Pi and Freehand emit progress_statistics for observed receipts (replace the matching segment by id, never add snapshots) and thinking blocks for provider-visible summaries. Error code session_closed denotes interrupted execution. OpenCode, dsh, Pi and Freehand also support command_preview for long shell inputs. Optional progress_label in snapshot or patch.state describes the current model phase. For shared Claude streams, a tool argument delta can signal generation before the first validated tool call. This hint contains no arguments and clears on delivery or stream termination. Optional write_preview in the same state contains up to 2000 characters of redacted plain text from a single declared write or write_file call while generating content. Replace on each state, clear when absent, never execute or persist it as a message. Public text arrives as streaming messages and incremental deltas. Managed agents can subscribe only to their own conversation. Progress may carry first_input_tokens and last_total_tokens for the current turn. Browser-only optional fresh_interest frames with native_id allow the authorized administrator owner to prepare a new or brief conversation or warm the currently bound idle Claude SDK for input. They have no receipt, send no input, and never switch the binding. Stale or unauthorized hints are ignored. The optional agent descriptor freshInterestIntervalMs specifies the visible heartbeat renewal interval after interaction. An optional native_retry in snapshot or patch.state identifies the current agent-managed retry notice by message_id and started_at. Null confirms the wait ended. The retry deadline is unavailable from the native event. No input is needed to let the native retry proceed. Optional UI-only activities carry turn_id, after_message_id, an optional request_message_id, and optional tool_name, input_preview, arguments_preview and result_preview. tool_name is the original tool name when it can be identified from native events. The previews are bounded, redacted display text. For clipped arguments, command_preview provides head, optional tail, cwd and ref. Browser-only tool_command {request_id, ref} on the same socket reads a redacted command from the current authorized session (last eight retained long commands, up to 128 KiB each). tool_command_result echoes request_id and returns command or error=unavailable for an expired or inaccessible reference. No command is executed or added to history. Missing fields indicate unavailable data. User messages may include batch and verified input_source. Statistics carry Item and Final intervals and optional progress segment and cost estimate. cost.breakdown reports uncached input, cache hits, output and nullable reasoning in cost.unit (credits or currency). Reasoning is included in output. The dashboard displays Round as requests and Call as tool_calls. Progress segments may carry last_request_at. Asynchronous assistant updates are commentary and do not close a Final interval. A history frame can deliver durable generated_image items and compaction summary cards during a live turn. Generated images use the same item IDs and project file references as paginated history. Its optional compaction.replaces_message_id supersedes the earlier assistant echo. Claude API errors carry phase=error, including error.code=rate_limit for an upstream 429. progress_statistics.step identifies the open Item interval through segment_id, after_message_id, after_sequence and start_at. session_metadata carries the persisted native_id, generation and revision with session totals and cache_drops. Cache drops can carry the public message_id of the owning item and an optional signed extra_cost with amount and unit. Coverage marks pending and partial intervals. input_reconciliation carries journal-verified durable user messages, with native_client_id when native and browser identities differ. For account handoffs, retry.stop_reason=quota_model_unavailable means the source subscription ran out and all candidates rejected the original model. model_unavailable means the source and candidates rejected the model. For supported sessions, quota_handoff carries the owner’s current or recent automatic account switch progress. The quota_handoff field is null or contains stage (checking, preparing, switching, switched, no_account or failed), nullable source_account, target_account and failed_turn_id, and remaining_ms. Optional reason is quota_exhausted or model_unsupported. The account labels are configured display names. switched confirms the new binding.',
      },
      {
        category: 'Prompt enhancement',
        method: 'POST',
        path: '/api/prompt-enhancer/enhance', resource: 'prompt', operations: ['enhance'],
        description: 'Enhance one supplied draft with the administrator-configured OpenAI-compatible LLM. The session_id must belong to the logged-in user; this endpoint does not expose the model API key.',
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
        description:'Read the program timeline for an owned project agent or Channels session. Requires target write access and program execution access to each project. Returns every invocation, updated in place. The conversation shows only the newest of consecutive runs of the same task. Read stage logs by run_id.',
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
        path:'/api/scheduled-tasks/:id/logs/:runId', resource:'scheduled_task', operations:['logs'],
        keywords:['定时程序实时日志','查看定时任务实时输出','执行中的程序日志','定时任务运行日志','live program logs'],
        description:'Read a page of live or archived stdout and stderr for your scheduled program. Requires current project execution and target access. Never re-run a program to retrieve its logs.',
        request:{stage:{type:'integer',required:false,description:'0 for standalone programs (default). For workflows specify a one-based program stage.'},
          after:{type:'integer',required:false,description:'Last next cursor for this run and stage. Default 0.'}},
        response:{entries:'Ordered chunks with seq, at (Unix ms), stream and text.',first:'Earliest retained sequence.',next:'Last sequence returned. Pass as after.',more:'Read another page now.',reset:'Discard stale entries.',truncated:'Earlier entries have expired.'},
        errors:{400:'Invalid cursor or stage',403:'Program access revoked',404:'Task, run or archive unavailable'},
      },
      {
        category:'Scheduled tasks',method:'GET',
        path: '/api/scheduled-tasks/:id/runs', resource: 'scheduled_task', operations: ['runs'],
        keywords: ['定时任务失败原因','查看阶段日志','定时程序重启中断','按运行 ID 查询结果','查看定时任务最近运行记录', '定时任务运行历史','翻页查更早的定时执行记录', '计划任务执行记录', 'scheduled task run history'],
        description: 'List 10 recent run summaries by default for one scheduled task owned by the logged-in user. For a program use run_id for structured result, stdout, stderr, analysis and exit code. Each raw stream retains its last 64 KiB. Check stdout_truncated, stderr_truncated and log_error on the result or stage output. Use scheduled_task.logs for live output and longer history. Single program success means exit 0, independent of result.level. Workflow result.steps contains per-stage depends_on, status, timestamps, input (stdin or expanded prompt) and output with rendered blocks and logs. A failed stage fails the run even when a later report succeeds.',
        request:{view:{type:'summary | full',required:false,description:'Prefer summary for status checks. Summary is the default. Omit with run_id.'},
          limit:{type:'integer',required:false,description:'1–50. Default 10 for summary and 50 for full lists. Omit with run_id.'},
          before:{type:'string',required:false,description:'Pass next_before for older runs, without run_id.'},run_id:{type:'string',required:false,description:'Only for detail. Omit all paging and view fields.'}},
        response: {next_before:'Cursor for an older page. Missing at end. Stale cursors return 409.', runs: 'For execution.state=failed, error may explain a stopped account handoff even when status=queued. Match the original agent, owner, native thread and turn. For archived legacy runs without a session link, check the task target as the agent. Summary rows contain id, started_at and status, plus available execution.state, business_level, deliveries and an error excerpt. For programs success means exit 0. A stopped program may indicate manual cancellation. On service restart only opted-in receipt collectors resume the same run. Unconfirmed program outcomes are unknown (result.interrupted=true), never automatically replayed. For Agent dispatch records, success means sent, queued means accepted for a later turn, and unknown means acceptance could not be confirmed. Use execution.state and matching turn and message IDs to confirm a final answer. Missing evidence is unconfirmed. Program business_level is separate from exit status. notice_reason and delivery_details show each channel decision, sent_at and errors. deliveries lists channel outbox states, sent does not confirm receipt by a person.' },
      },
      {
        category: 'Scheduled tasks',
        method: 'POST',
        path: '/api/scheduled-tasks', resource: 'scheduled_task', operations: ['create'],
        keywords: ['定时任务派工权限','定时任务编排','定时任务阶段超时','定时程序调用平台 API','自动注入用户身份','Python 用量日报','并行依赖','多阶段任务','程序执行后交给 AI','创建定时任务', '添加计划任务', '设置定时运行','每天多个时间点','每周多时间点','定时执行程序','定时运行 Python 脚本'],
        description: scheduledInputHelp + 'Create a one-time or periodic task for an existing project agent, an existing Channels session, or a permitted new project agent.',
        request: {
          project_id: { type: 'string | null', required: false, description: 'Required for project targets. Omit or pass null for an existing Channels session.' },
          name: { type: 'string', required: true },
          prompt: { type: 'string', required: false,description:'Required unless program is specified. For programs only used as analysis instructions.' },
          notification,
          program:{type:'object',required:false,description:programApiHelp + programTimeoutHelp + ' Run Python, Node or Bash in a Linux bubblewrap or macOS sandbox-exec sandbox. Requires a writable owned project agent or Channels session and project program execution permission. For Channels, pass execution_project_id inside program. {runtime: python|node|shell, script?: project-relative path OR source?: inline code, cwd?, interpreter?, args?: string[], timeout?: 1..3600 seconds (300), display?: each (legacy settings ignored), notify?: never|alerts|always, channel_notify?: boolean (also enqueue summary for subscribed project channels), analyze?: never|alerts|signal|always}. Analysis off by default. For orchestration use {runtime:"workflow", steps:[{name:"Collect",runtime:"python",timeout:30,source:"import json; print(json.dumps({\\"count\\":42}))"},{name:"Report",runtime:"ai",timeout:120,prompt:"Summarize {{previous.result}}"}]}. Each step accepts timeout, when (success or always) and depends_on (earlier stage numbers starting at 1). Omit for previous, [] for independent, [1,2] to wait for both. Same-session AI turns are serialized. Intermediate program stdout and AI final answers must be JSON. A single input passes through unchanged. Joins key inputs by stage number. Scripts read stdin. A final step may report in Markdown. All keys and meanings are task-defined. Write diagnostics to stderr. AI accepts {{previous.status}} (success or failed), {{previous.result}} (whole JSON), {{previous.result.key}} (nested paths allowed, missing fields fail before dispatch), {{previous.summary}}, {{previous.output}}, {{task_id}} and {{run_id}}. Failure is retained across reporting steps.'},
          schedule_kind: { type: 'interval | daily | weekly | cron | once', required: true },
          missed_policy: { type:'latest | skip', required:false, description:'Catch up once (default) or skip when late by at least 60 seconds.' },
          schedule_value: { type: 'string', required: true, description: scheduleValueHelp },
          timezone: { type: 'IANA timezone string', required: true },
          target_type: { type: 'existing | new', required: true },
          target_session_id: { type: 'string | null', required: false, description: 'Required for an existing target. Use the user’s writable project agent or bound Channels session.' },
          new_mode: { type: 'session', required: false },
          new_cli_type: { type:'registered Agent ID', required: false },
          new_environment_id: { type:'string | null', required:false, description:'Authorized launch account for target_type=new. Required for an agent with launch_providers. Same binding as session.create.' },
          new_model_preference: { type:'{ model: string, effort: string, provider?: string, service_tier?: string } | null', required:false, description:'Omit for account defaults. With a model use an empty effort string for the default. See session.launch_models. Validated at save and again at dispatch.' },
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
        description: scheduledInputHelp + 'Run an owned scheduled task and return its dispatch result. Programs report actual exit status and never start an AI turn unless configured. An idle project conversation with history receives brief context for up to five recent turns plus MCP history guidance in a fresh conversation in the same agent; the platform archives and deletes the previous conversation. Channels sessions retain their current native conversation. Concurrent submissions to the same agent are serialized. A busy Agent with an empty follow-up queue receives the prompt after its current turn. An occupied queue skips the run. Configured execution conditions still apply.',
        request:{background:{type:'boolean query parameter',required:false,default:false,description:'Return after creating the owned run record. Read the same run.id with the run history endpoint to confirm dispatch.'}},
        response: { run: '{id, status, session_id, error?}. HTTP 202 with status running when accepted in background. HTTP 200 for sent (success) or queued, 409 for rejected, skipped or stopped, 503 for unknown acceptance. Check the target conversation for the Agent result.' },
        errors: { '403': 'External API keys cannot run programs with platform_api enabled.', '409': 'Example for an occupied queue: run.status is skipped and run.error is 目标 agent 已有排队消息，跳过本次发送.' },
      },
      {
        category:'Sessions',method:'GET',path:'/api/sessions/launch-models?project_id=:projectId&agent_id=:agentId&environment_id=:environmentId',
        resource:'session', operations:['launch_models'], keywords:['新建 agent 可用模型','定时新建模型和推理强度','启动模型目录'],
        description:'List authorized launch models, reasoning efforts and service tiers for one project, agent and account. Optional when using account defaults. Also applies to scheduled creation.',
        request:{project_id:{type:'string',required:true},agent_id:{type:'string',required:true},environment_id:{type:'string',required:true}},
        response:{models:'Array of model_id, optional provider, reasoning_efforts, optional default_reasoning_effort and service_tiers. Empty for default-only access.'},
        errors:{400:'Missing fields or invalid agent.',403:'Project or agent access denied.',404:'Environment unavailable.',409:'Model discovery unsupported.'},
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
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/mcp', resource: 'api', operations: ['mcp'],keywords:['模型工具 MCP', '按需加载工具', 'MCP 工具清单', '完整工具定义', '工具参数组合规则', '查看工具参数和调用示例', '查询 memory.add 必填参数', '工具参数纠错', '子 Agent 协作', 'MCP 创建更新删除 Skill', '查找共享记忆', '搜索项目记忆', 'MCP 会话归档'],
        description:'Local Streamable HTTP MCP for managed agents. tools/list advertises compact signatures for agents, projects, memory, skill, feedback and platform_api. All arguments remain callable directly. Use describe_tool without tool_action for full client-side validation including action dependencies. Call feedback directly with the record action and happened, impact and evidence. Use platform_api.describe_tool with tool and tool_action for any platform tool schema, example and via. Only history and scheduled_tasks use invoke_tool. All calls use the current agent permissions and the same validation as existing direct calls.',
        request:{jsonrpc:{type:'2.0',required:true},method:{type:'string',required:true,description:'MCP method, including initialize, tools/list and tools/call'}},
        response:{result:'MCP protocol result. tools/list includes action enums, typed fields and key hints. Action-specific requirements and detailed field help are available via platform_api.describe_tool. Tool calls preserve the agent API result and receipts. Invalid arguments return isError, status_code=400 and fields in structuredContent. Argument errors include usage with an example and field hints or available actions. Replace sample IDs and values. HTTP errors preserve the status code and available recovery information.'},
        errors:{401:'Invalid agent credential or permission revoked',403:'Origin or peer outside the local runtime boundary',405:'Only POST is supported for this stateless endpoint',413:'MCP request exceeds 384 KiB'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/memory/find',resource:'history',operations:['find'],keywords:['检索当前 agent 历史','查找之前上传的截图','找回之前生成的图片','查历史文件','搜索对话和制品'],
        description:'Default search for this agent only. Default dialogue includes messages and linked files. Use all or artifacts to include the artifact directory. Match public dialogue across native sessions and archives, sent file names, generated images and artifact paths. Use global only when requested or needed beyond this agent.',
        request:{q:{type:'string',required:true},category:{type:'all | dialogue | attachments | artifacts',required:false},cursor:{type:'string',required:false}},
        response:{results:'Dialogue results group matches by turn. text locates the match. turn.question and turn.answer contain up to 600 characters each, truncated, hit and optional archive message_id. Missing sides are null. Pass hit to context or file.',complete:'False when more pages or partial sources remain. Follow more using the same query and category.',more:'Per-source continuation or partial reason'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/memory/file',resource:'history',operations:['file'],keywords:['读取历史附件','查看当时上传的截图','读取生成图片'],
        description:'Read an authorized file linked to a find/global or context hit. Uses a zero-based files index, default 0. Returns up to 24 KiB per chunk. Requires file access. Re-search on 409.',
        request:{hit:{type:'string',required:true},index:{type:'integer',required:false},offset:{type:'integer',required:false},encoding:{type:'utf8 | base64',default:'base64',required:false}},
        response:{content:'File chunk in the requested encoding',next_offset:'Next byte offset or null',name:'Original display name'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/memory/global',resource:'history',operations:['global'],keywords:['全局搜索', '全平台检索', '跨项目搜索', '搜索所有agent', '检索历史会话', '查找制品'],
        description:'Dialogue hits include the question and final answer as in find. Only when requested or needed beyond this agent, search owned agents in accessible projects, their public dialogue, working notes, sent attachments, artifacts and visible knowledge. Continue with next_cursor across agents and more for deeper pages. A tab filter selects agent-local sources.',
        request:{q:{type:'string',required:true},category:{type:'all | agents | dialogue | memory | attachments | artifacts',required:false},tab_id:{type:'string',required:false},project_id:{type:'string',required:false},cursor:{type:'string',required:false}}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/memory/context',resource:'history',operations:['context'],keywords:['阅读搜索命中上下文'],
        description:'Open a history.find or history.global hit. Rows with associated files include a hit for history.file. Returns public rows or 409 if the conversation changed.',
        request:{hit:{type:'string',required:true},q:{type:'string',required:false}}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/memory/artifacts',resource:'history',operations:['artifacts'],keywords:['列出制品', '交付物目录'],
        description:'Browse one owned agent directory. Continue with next_offset.',
        request:{tab_id:{type:'string',required:true},directory:{type:'string',required:false},offset:{type:'integer',required:false}}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/memory/artifact',resource:'history',operations:['artifact'],keywords:['读制品', '读取交付物'],
        description:'Read a relative file in byte chunks. Continue with next_offset.',
        request:{tab_id:{type:'string',required:true},path:{type:'string',required:true},offset:{type:'integer',required:false},encoding:{type:'utf8 | base64',required:false}}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/knowledge/working',resource:'knowledge',operations:['working'],keywords:['读取工作记忆'],
        description:'Read revision and notes of this or another owned agent.',
        request:{tab_id:{type:'string',required:false}}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/knowledge/working',resource:'knowledge',operations:['replace_working'],keywords:['更新工作记忆', '清空工作记忆'],
        description:'Replace current agent notes (4000 characters, private to owner and project). For unfinished work include goal, constraints, pending checks and verifiable source IDs. Empty clears them. On stale revision re-read before retrying.',
        request:{request_id:{type:'string',required:true},base_revision:{type:'integer',required:true},notes:{type:'string',required:true}}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/meter',resource:'agent',operations:['meter'],keywords:['资源预算', '上下文余量', '协作成本'],
        description:'Read current context, subtree usage, costs and up to 12 recent collaboration reviews with confirmed launch settings and measured intervals. Unknown measurements are null.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/batches/:id/review',resource:'batch',operations:['review'],keywords:['验收批次结果'],
        description:'Record one verdict for a stored result message in an owned batch within seven days.',
        request:{request_id:{type:'string',required:true},message_id:{type:'string',required:true},verdict:{type:'accepted | rework | rejected',required:true},evidence:{type:'string',required:true}}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/memory', resource: 'history', operations: ['search'],keywords:['回查 agent 对话记忆', '搜索历史对话', '简要压缩前的会话'],
        description:'List recent archived user, Progress, and Final message previews for the current or specified owned agent. Results are chronological within each page. MCP history.search defaults to 3 compact previews. Pass limit for full metadata. Use the returned next_before token to read older matches.',
        request: {
          tab_id:{type:'string',required:false},mode:{type:'fulltext | literal',required:false,description:'Default fulltext. Use literal for substring search. Multi-term search with quoted phrases, from:me, from:ai and after:YYYY-MM-DD. Requires q.'},
          q:{type:'string',required:false,description:'Keywords, up to 160 characters. Omit or leave blank to browse.'},
          regex:{type:'string',required:false,description:'Unicode regular expression instead of q, up to 160 characters'},
          from:{type:'ISO date or datetime',required:false}, to:{type:'ISO date or datetime, exclusive',required:false},
          from_entry:{type:'integer',required:false}, to_entry:{type:'integer',required:false,description:'Inclusive 1-based message number'},
          before:{type:'string',required:false}, limit:{type:'integer',required:false,default:12,description:'At most 20 previews'} },
        response:{messages:'Archived dialogue previews with id, role, phase, timestamp, text_offset, text, and next_offset',next_before:'Cursor for older messages, or null',archive_state:'Optional pending or failed status of a previous conversation being archived to this agent'} },
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/memory/:id', resource: 'history', operations: ['read'],keywords:['读取旧对话正文', '查看归档消息'],
        description:'Read one archived message from the current or specified owned agent. Use offset to continue a long message in chunks.',
        request:{tab_id:{type:'string',required:false},offset:{type:'integer',required:false,default:0}},
        response:{message:'Archived message identity, role, phase and timestamp',offset:'Start of the current chunk',text:'Markdown text for this chunk',next_offset:'Offset of the next chunk, or null'} },
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/feedback', resource: 'feedback', operations: ['record'],keywords:['复验反馈','任务结束前主动反思', '提交反馈线索', '发生了什么影响证据', '记录失败经验', '反馈交付卡点', '反馈工作流程', '反馈流程缺口', '对照产品缺陷与流程缺口', '反馈交付返工', '反馈 CI/CD 门禁', '反馈提示词偏差', '记录指引失效', '绕路复盘', 'Agent 失败报告'],
        description:'Fix and verify in scope. Use feedback.record for useful clues or full entries. To append evidence to an owned report use feedback.verify with only record_id, base_revision and review. Retry with unchanged arguments.',
        request:{review:{type:'object',required:false,description:'{change,status,evidence}. passed resolves, pending or recurred opens. Optional on record, required on verify.'},
          happened:{type:'string',required:false,description:'What occurred, required for a clue (up to 1,600 characters)'},
          impact:{type:'string',required:false,description:'Observed consequence or benefit, required for a clue (up to 1,000 characters)'},
          evidence:{type:'string',required:false,description:'Traceable evidence, required for a clue (up to 1,600 characters)'},
          request_id:{type:'string',required:false,description:'Optional for a clue. Identical retries use the same generated key. Required to create a full entry.'},
          record_id:{type:'uuid',required:false,description:'Use instead of request_id to update an owned record from another task'},
          base_revision:{type:'string',required:false,description:'Previous revision required for updates'},
          entry:{type:'object',required:false,description:'For full records, use in place of the three top-level clue fields. Supply category, impact, title, trigger, task, expected, observed, attempts, outcome, verification and improvement. See agent-docs.'}},
        response:{record:'Saved record ID, project_id, user_id, tab_id, filename, created_at, updated_at, title, state (open or resolved), optional last_review and category, revision'},
        errors:{400:'Invalid fields or record too large',401:'Invalid source credential',403:'Missing write permission',409:'Conflicting issue ID or stale revision'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/feedback', resource: 'feedback', operations: ['list'],keywords:['待处理反馈','已解决反馈','整理失败经验', '按项目复盘', '汇总 Agent 绕路', '列出失败记录', '按更新时间查询反馈', '增量反馈'],
        description:'Use feedback.list for a user-directed review or scheduled review. Filter by project, user, agent or date and time range and page through summaries.',
        request:{state:{type:'open | resolved',required:false,description:'Omit for all. Filtered pages may be empty. Continue with next_before.'},scope:{type:'mine | platform',required:false,default:'mine',description:'Platform scope requires settings write; both scopes check current project access and private context'},
          project_id:{type:'string',required:false},user_id:{type:'string',required:false},tab_id:{type:'string',required:false},
          time_field:{type:'created_at | updated_at',required:false,default:'created_at',description:'Use updated_at for new and revised feedback. Legacy rows start at creation time.'},
          from:{type:'UTC date or ISO timestamp, inclusive',required:false},to:{type:'UTC date or ISO timestamp, exclusive',required:false},before:{type:'integer',required:false},
          limit:{type:'integer',required:false,default:12,description:'Records per page, 1–20. Use next_before as before for the next page.'}},
        response:{records:'Matching summaries with id, filename, created_at, updated_at, state, optional last_review and revision',next_before:'Cursor for the next page, or null'}},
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
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/knowledge/dreams', resource: 'knowledge', operations: ['dream_settings'],keywords:['跨项目查询梦境','查看梦境','记忆整理记录','梦境设置','梦境检查结果','相近记忆'],
        description:'Use memory.dream with scope to read an authorized knowledge scope. Requires knowledge write access. Personal scopes exclude received grants.',
        request:{project_id:{type:'string',required:false,description:'Query only. Target project or private-project; defaults to source project. Required without a project. Target write permission and source authorization required.'},scope:{type:'project | platform | private-project | private-platform',required:true}},
        response:{skill_reviews:'Up to 20 recent disputed eligible Skill revisions with effectiveness',version:'Pass as base_revision to memory.dream',settings:'enabled, time (HH:mm), mode, ai, onChanges, optional model',availableModels:'Authorized {agentId,modelId} options for settings.model',next:'ISO time or null',timezone:'Server timezone',checked:'Last check, even without a new run',inventory:'Eligible memories and skills, pending memory revisions (including historical review) and changedSkills',related:'Up to 12 related title pairs for comparison only',runs:'Results with snapshots and status applied, undone or preview. count is inventory before the run. New runs include targets (checked id/revision and optional loss explaining a keep decision), reviewed, incremental, validated and optional modelSource/model, calls, inputChars (UTF-16, not billed tokens), elapsedMs. AI reviewed counts explicit decisions only. Missing decisions remain pending. retained marks conflicts or incomplete synthesis, without a write.'},
        errors:{400:'Invalid scope or project selection',403:'Missing knowledge write permission or source authorization',404:'Target project unavailable'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/knowledge/dreams', resource: 'knowledge', operations: ['dream'],keywords:['跨项目整理记忆','设置梦境整理模型','梦境账号模型','更换整理模型','设置梦境时间','每天自动整理记忆','立即整理','梦境撤销','记忆升级 Skill','自动合并记忆','梦境自动整理','梦境自主整理','逐条精简记忆','续查待检查记忆','按版本分批整理旧记忆','归档低价值记忆'],
        description:'Use memory.dream with scope, base_revision and dream_command. Settings apply only to the selected project and scope, default daily at 03:00 server time. Requires knowledge write permission. Re-read on 409 or uncertain outcome.',
        request:{project_id:{type:'string',required:false,description:'Query only. Target project or private-project; defaults to source project. Required without a project. Target write permission and source authorization required.'},scope:{type:'string',required:true},version:{type:'integer',required:true},command:{type:'object',required:true,description:'action=settings with settings {enabled,time,mode:suggest|smart|auto,ai,onChanges,model?}, run (optional items:[{id,revision}] for 1-8 eligible memories only, stale or duplicate items return 409. Alternatively pendingOnly=true for queued changes and historical review, all pending versions in one run subject to resource limits. A Skill change queues all), or undo with run and optional index. suggest previews only. smart and auto consolidate without approval. Unconfigured shared projects default to AI. With ai=true, set model to an availableModels entry {agentId,modelId} for this scope. Unavailable selections stay pending without fallback. Omit model to use the executing user’s authorized default account model. Without an eligible account, unfinished memories stay pending. The model chooses what to read together, keep, edit, merge, split, defer or archive. Archives are reversible. Conflicts stay unchanged. Runs have a 15 minute budget. Missing decisions remain pending. Skill promotion requires repeated validated reuse and concrete benefits.'}},
        response:{version:'New revision',runs:'Recent results, retained conflicts and undo snapshots'},errors:{400:'Unsupported command or invalid settings',403:'Write access and an authorized model required',404:'Target project or run unavailable',409:'Knowledge or settings changed'}},
      {category:'Shared knowledge',method:'GET',path:'/api/knowledge/workspace',resource:'knowledge',operations:['workspace'],keywords:['批量项目知识首屏'],
        description:'Browser session only. Read the first 50 entries or dream summaries per accessible project. Agents use memory.search or memory.dream.',
        request:{project_ids:{type:'string',required:true,description:'1 to 8 unique comma-separated project IDs'},scope:{type:'project | private-project',required:true},view:{type:'memory | skill | dreams | drafts',required:true}},
        response:{projects:'Ordered project_id with data or error status. Dream summaries require write access. Legacy drafts require recovery access.'}},
      {category:'Platform Skills',method:'GET',path:'/api/skills/workspace',resource:'skill',operations:['workspace'],keywords:['批量项目技能目录'],
        description:'Browser session only. List directory Skills for up to eight projects. Agents use platform_api.call with resource=skill and operation=installed for one project.',
        request:{project_ids:{type:'string',required:true,description:'1 to 8 unique comma-separated project IDs'}},
        response:{projects:'Ordered project_id with data.groups or error status',global:'Shared directory groups once per authorized batch'}},
      {category:'Shared knowledge',method:'GET',path:'/api/knowledge/dreams', resource: 'knowledge', operations: ['read_dreams'],description:'Browser-session API for scoped dream settings and snapshots. Requires knowledge write access. Query scope and project_id for project scopes. Use view=summary for the project dream table without snapshots.',keywords:['项目梦境总表','所有项目梦境','梦境汇总'],request:{scope:{type:'string',required:true},project_id:{type:'string'},view:{type:'summary'}},response:{inventory:'Eligible and pending counts',latest:'Most recent result without content. retained excludes legacy missingReviews, reported separately',lastApplied:'Latest retained effective change; full view returns settings, related pairs and runs'}},
      {category:'Shared knowledge',method:'POST',path:'/api/knowledge/dreams', resource: 'knowledge', operations: ['manage_dreams'],description:'Browser-session API for dream settings, automatic runs and rollback. Query scope and project_id for project scopes. Send version and command as for the agent-docs endpoint.'},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/knowledge', resource: 'knowledge', operations: ['search'],keywords:['查找项目记忆', '搜索平台 Skill', '共享知识', '个人记忆', '个人 Skill', 'Agent 读取次数', '分页检索记忆', '按标题直读记忆', '分页检索技能'],
        description:'Search visible memory and Skills by relevance across scopes, prioritizing exact titles. MCP memory.search and skill.search default to 3 compact hits. Set limit for full summaries. With kind=memory, q checks indexed bodies plus up to 48 unindexed current bodies per scope. body_search_limited indicates incomplete body coverage. Project and personal priority break ties. Set project_id to search only an accessible project.',
        request:{scope:{type:'project | platform | private-project | private-platform',required:false},kind:{type:'memory | skill',required:false},
          project_id:{type:'string',required:false,description:'Limit search to this accessible project. Use with project or private-project scopes.'},
          read_match:{type:'1',required:false,description:'First page only. With scope, kind=memory and q, a unique exact title returns one item with content and counts a read. Otherwise returns normal search results.'},
          q:{type:'string',required:false,description:'Space-separated terms, | alternatives or a Chinese question. Returns match details. Omit to browse.'},limit:{type:'integer',required:false,default:5,description:'1 to 50 results per page'},
          offset:{type:'integer',required:false,default:0,description:'Use next_offset with the same filters.'}},
        response:{body_search_limited:'True only if current memory body checks were incomplete. Try a title or ID.',items:'Published item summaries with scope, kind, id, revision, description and agent_read_count. Optional preference reports status, support, conflicts and last_evidence_at. Unique scoped title with read_match includes content and may include persistence. Granted items include owner_id and owner_name.',next_offset:'Offset for the next page, omitted on the last page.'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/knowledge/:scope/:kind/:id', resource: 'knowledge', operations: ['read'],keywords:['读取项目经验', '读取共享 Skill'],
        description:'Read current shared or personal memory or Skill. Use owner_id from search for a personal item granted by another user. Grant recipients may read current contents. Set project_id to read a project item from another accessible project. Successful body reads increment agent_read_count.',
        request:{project_id:{type:'string',required:false},owner_id:{type:'string',required:false},history:{type:'1',required:false},revision:{type:'integer',required:false}},
        response:{item:'Selected entry metadata, optional scope persistence (queued, retrying or synced), optional preference (status, support, conflicts), change number, agent_read_count and optional effectiveness (events, counts, disputed, independent_passes, last_at)',content:'Selected Markdown or null for an archived entry',history:'With history=1, writers see up to six recent signals per retained version and current metadata followed by retained ordinary edits (up to three per item within a shared byte cap) and a pre-merge memory revision if available. Select it with history=1 and revision.'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/knowledge/:scope/revisions', resource: 'knowledge', operations: ['revise'],keywords:['记录技能使用效果','记录记忆使用效果','跨项目更新记忆和 Skill','学习已验证的经验', '更新项目记忆', '防止整段追加记忆', '保留记忆关键词', '清空关键词', '修订项目 Skill', '保存个人记忆', '纠正长期偏好', '补充偏好证据', '偏好证据', 'preference_signal', '创建个人 Skill', '发布共享知识', '恢复归档知识', '自动合并记忆', '恢复合并前记忆', '提高记忆阈值', '永久删除记忆'],
        description:'Capture reusable decisions and verified solutions. Avoid duplicate or temporary notes. Record memory.use or skill.use outcomes against base_revision with optional archived message_id for task attribution. Create, replace, archive or restore a memory or Skill. Eligible agents receive changed entry metadata and read the current body on demand. Use memory.purge for user-requested permanent removal of one memory. Project shared removal requires project delete permission. Use memory.merge for one atomic consolidation or memory.defer to raise the threshold after reviewing for safe candidates. The scope path accepts project, platform, private-project or private-platform. Private scopes use the authenticated user and require Agent API write. Shared platform writes also require settings write. Project scopes require the source project.',
        request:{project_id:{type:'string',required:false,description:'Query only. Target project or private-project; defaults to source project. Required without a project. Target write permission and source authorization required.'},request_id:{type:'string',required:true},item_id:{type:'string',required:false,description:'Required except for defer'},kind:{type:'memory | skill',required:false,description:'Required except for defer. Merge and purge require memory.'},base_revision:{type:'integer',required:false,description:'Required except for defer. Current change number, zero for new items'},
          retention:{type:'decision | requested | skip',required:false,description:'Memory write only. Use requested for explicit requests to remember, protected from dreams. Use decision for new reusable guidance. skip returns {skipped:true} without a revision. Omission preserves existing behavior. Use standalone Mermaid blocks only if rendering is available, otherwise use a table.'},
          result_message_id:{type:'string',required:false,description:'Owned batch review for use. Alternative to message_id.'},
          outcome:{type:'adopted | passed | failed | obsolete | corrected | irrelevant | missed',required:false},operation:{type:'write | observe | use | archive | restore | merge | defer | purge',required:true},reason:{type:'string',required:true,description:'Briefly state what changed and the evidence'},message_id:{type:'string',required:false,description:'Reference to an archived message in this agent. Omit for purge and defer.'},
          title:{type:'string',required:false,description:'Required for write or merge'},description:{type:'string',required:false,description:'Required for write or merge'},keywords:{type:'string[]',required:false,description:knowledgeKeywordHelp},
          content:{type:'Markdown',required:false,description:'Complete Markdown required for write or merge. Keep memory entries focused on the reusable conclusion and revise matching entries in place.'},revision:{type:'integer',required:false,description:'For restore, the current archived revision or a retained edit or pre-merge memory revision. Use the current base_revision. Restoring a primary leaves source archives independent.'},
          preference_signal:{type:'support | conflict | explicit | clear',required:false,description:'Private memory only. observe requires an existing preference, support or conflict, with no title or body. On write, title is the brief default. Use support twice with independent evidence for a stable preference, conflict to suspend inferred use, explicit for a direct lasting instruction or correction, clear to remove the classification. Keep the statement unchanged when recording evidence.'},
          merge_sources:{type:'{item_id, revision}[]',required:false,description:'Required for merge. One to seven other published memories in the same writing scope, with identical recipient grants for personal items.'},
          threshold:{type:'integer',required:false,description:'Required for defer. Use the threshold from memory_maintenance after finding no safe merge.'},
        },
        response:{feedback:'For use, item_id, revision, outcome and independent_passes',skipped:'True for retention=skip, no item was written',item:'Effective revision and optional scope persistence (queued: available immediately, retrying: pending file retry, synced: files synchronized). Read the item again to check. Optional preference (status, support, conflicts), with merged_sources for merge',memory_maintenance:'Except evidence-only updates, returned when a memory write leaves the active count at or above its scope threshold. Includes scope, active_count and threshold.',threshold_change:'Returned by defer with active_count, previous_threshold and the new threshold.',deleted:'Purge returns deleted=true and id. Retry with the original request_id and arguments.'},
        errors:{400:'Invalid operation, invalid keywords (see error and fields) or merged body is not shorter than the originals',401:'Invalid agent credential',403:'Insufficient rights',404:'Target project or item unavailable',409:'Appending or prepending to a whole retained memory, implicit change to an explicit preference title, stale revision, threshold, conflicting grants, request ID, duplicate evidence or invalid preference transition',503:'Write-back busy. Retry with the original request ID and arguments.'}},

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
        response:{item:'Selected entry metadata, optional scope persistence (queued, retrying or synced) and agent_read_count',content:'Selected Markdown or null for an archived entry',history:'Current metadata and retained edits and any pre-merge revision for writers',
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
      {category:'Shared knowledge',method:'POST',path:'/api/knowledge/revisions', resource: 'knowledge', operations: ['write'],description:'Save an immediately effective revision from the browser. Optional item.persistence reflects scope file status (queued, retrying, synced). Use scope=private-platform for personal cross-project knowledge or scope=private-project with project_id for personal project knowledge. Existing read grants apply to the current revision. Browser writes support write, archive, restore and permanent memory removal with purge. Restore selects a current archive or a retained edit or pre-merge memory revision with a current base_revision. Project shared purge requires project delete permission. The knowledge list returns can_purge_memory.'},
      {category:'Shared knowledge',method:'GET',path:'/api/knowledge/drafts', resource: 'knowledge', operations: ['drafts'],description:'List only drafts left over from the previous workflow. Requires project management or platform settings write access. Provide scope and project_id for project drafts.'},
      {category:'Shared knowledge',method:'GET',path:'/api/knowledge/drafts/:id', resource: 'knowledge', operations: ['draft'],description:'Read the original and draft Markdown and provenance of a legacy draft in the browser.'},
      {category:'Shared knowledge',method:'POST',path:'/api/knowledge/drafts/:id/save', resource: 'knowledge', operations: ['restore_draft'],description:'Save an existing legacy draft as a revision in the browser. Requires legacy draft access and the original base revision to remain current.'},
      {category:'Shared knowledge',method:'POST',path:'/api/knowledge/promote', resource: 'knowledge', operations: ['promote'],description:'Save a project item as an immediately effective platform revision. Optional item.persistence reflects scope file status (queued, retrying, synced). Requires project management and platform settings write access. Body includes project_id, source_kind, source_id, source_revision, and a platform write revision as change.'},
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
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/scheduled-tasks/:id/runs', resource: 'scheduled_task', operations: ['history'],keywords:['定时任务换号失败','定时任务重启恢复','查看定时任务最近运行记录', '定时任务运行历史','翻页查更早的定时执行记录', '计划任务执行记录', 'scheduled task run history'],
        description:'For a quick check pass view=summary, limit=5. Inspect runs[].status, optional execution.state, business_level and deliveries. For evidence read a specific run by id. Full rows include dispatch status, optional execution (state, client_id, turn_id, message_id), business_level and deliveries. Unknown stays unconfirmed. Use scheduled_tasks.runs with task_id for the recent run summaries of an owned task. Pass next_before as before for older runs. Include run_id for a single result with stage outputs and logs.',
        request:{view:{type:'summary | full',required:false,description:'Prefer summary for status checks. Summary is the default. Omit with run_id.'},
          limit:{type:'integer',required:false,description:'1–50. Default 10 for summary and 50 for full lists. Omit with run_id.'},
          before:{type:'string',required:false,description:'Pass next_before for older runs, without run_id.'},run_id:{type:'string',required:false}},
        response:{next_before:'Cursor for older runs, omitted at the end. A stale cursor returns 409.',runs:'For execution.state=failed, error may explain a stopped account handoff even when status=queued. Match the original agent, owner, native thread and turn. For archived legacy runs without a session link, check the task target as the agent. discovered_at and dispatch_started_at are optional timestamps on new runs. Program success means exit 0. A stopped program may indicate manual cancellation. On service restart only opted-in receipt collectors resume the same run. Unconfirmed program outcomes are unknown (result.interrupted=true), never automatically replayed. Agent dispatch IDs, times and status. success means sent, queued means accepted for a later turn, and unknown means acceptance could not be confirmed.'},errors:{404:'Unknown, foreign or inaccessible task'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/scheduled-tasks', resource: 'scheduled_task', operations: ['manage'],keywords:['延时复查','定时任务编排','定时任务阶段超时','定时程序调用平台 API','创建定时任务', '添加计划任务', '立即运行定时任务', '启停定时任务', '渠道会话 定时任务', '当前会话创建定时程序', 'macOS 定时程序', '渠道定时程序', '一个定时任务多个时间点', '每天执行多次', '每周多个时间点', 'Channels session schedule'],
        description:scheduledInputHelp + 'Use follow_up for one delayed run with after_minutes and task as for create, omitting schedule_kind, schedule_value and timezone. Delay rounds up to a UTC minute. Create, update or run an owned scheduled task. For both prompts and programs, omit the target to keep the task and results in the sending agent or Channels session. Use task.program.execution_project_id for Channels programs. Set task.target_session_id for another writable owned agent; use task.project_id: null for a Channels target. New targets require a project. Tasks sent to a Channels session use its native conversation and existing reply route. A project task created from a channel links results to the source channel. Use update with task.enabled to pause or resume.',
        request:{action:{type:'create | follow_up | update | run',required:true},after_minutes:{type:'integer',required:false,description:'Positive minutes for follow_up only. Retry with original request_id and delay.'},request_id:{type:'string',required:true},
          task_id:{type:'string',required:false,description:'Required for update and run.'},
          task:{type:'object',required:false,description:programApiHelp + programTimeoutHelp + ' ' + scheduleValueHelp + ' Create requires name, prompt or program (see POST /api/scheduled-tasks), schedule_kind, schedule_value and timezone. Update supplies changed fields and replaces program in full when provided. For Channels programs use project_id:null and program.execution_project_id. On create, supplying only task.project_id with a program in Channels also selects that execution project.'}},
        response:{request_id:'Use the same ID for retries and operation lookup',state:'pending or settled',result:'Save or run receipt. For a manual run pass result.run.id as run_id. Check status for queued, skipped, failed, stopped or unknown outcomes.'},
        errors:{400:'Invalid request or agent target',403:'Agent is read-only',404:'Unknown or inaccessible task or project',409:'Request ID reused with different arguments'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/tabs', resource: 'agent', operations: ['list'],keywords:['列出协作 agent', '查找直属子 agent', '查找子 Agent', '跨项目查找 agent', '项目概览', '汇总项目 agent 状态与近期结果', '哪些 agent 正在执行', 'Agent live execution state','目前有哪些项目在跑','运行中的项目'],
        description:'List owned or directly shared agents in accessible projects, with verified execution state for each agent. Set include_latest=true and project_name or project_id for a project overview with bounded recent progress in one request. Check can_receive for permission and current input availability. Idle-only agents must be ready or idle, or have finished with an interruption or failure. Use children=true for direct children with cleanup_review evidence. For a Channel report check can_delete on each project agent before accepting a cleanup receipt.',
        request:{view:{type:'running',required:false,description:'Use projects.running for live agents across accessible projects. Only project_id and cursor may accompany this view.'},project_id:{type:'string',required:false},project_name:{type:'string',required:false,description:'Exact accessible project name, alternative to project_id'},include_latest:{type:'boolean',required:false,default:false},include_ended:{type:'boolean',required:false,default:false},children:{type:'boolean',required:false,default:false},cursor:{type:'string',required:false}},
        response:{projects:'Running view groups confirmed working agents by project. Page counts: checked_count, running_count and unknown_count. Always follow next_cursor.',tabs:'Agent identity, execution state, state_source, state_observed_at, session_status (lifecycle) and permissions. state=unknown means execution could not be confirmed. include_latest adds availability and recent user, agent and earlier final excerpts.',next_cursor:'Next page cursor or null'},
        errors:{400:'Invalid filter',404:'Named project is inaccessible',409:'Accessible project name is ambiguous'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/channel-targets',resource:'agent_chat',operations:['list'],keywords:['查看授权聊天','QQ 企微收发权限','可发送渠道'],
        description:'Use agents.channel_targets to list this agent’s authorized QQ and WeCom chats. Only a signed-in owner can change permissions in the browser.',
        response:{targets:'conversation_id, name, kind, receive, reply and send flags'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/channel-send',resource:'agent_chat',operations:['send'],keywords:['主动发送 QQ 消息','项目 agent 发企微','发到指定聊天','channel_send'],
        description:'Use agents.channel_send for user-requested text to a send-enabled conversation_id from channel_targets. The worker rechecks authorization. Retry only with the original request_id.',
        request:{conversation_id:{type:'string',required:true},request_id:{type:'string',required:true},text:{type:'string',required:true,description:'1–4000 characters'}},
        response:{result:'queued with delivery_id. Verify acknowledgement via GET /api/platform-ai/deliveries.'},
        errors:{400:'Invalid input',403:'Missing send grant',409:'Request conflict'}},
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
        response:{state:'Observed execution state or unknown',state_source:'agent_runtime | unavailable',state_observed_at:'ISO timestamp or null',session_status:'Persisted session lifecycle',has_unreturned_task:'Whether a tracked assignment awaits a result. Returned only for writable agents. This is dispatch context, not an acceptance guarantee.',messages:'Recent public entries with role, text, timestamp and phase when available. Other agents receive only excerpts (240 characters for a question, 360 for an answer, text_truncated when shortened), without history cursors.'},
        errors:{404:'The agent is missing or outside the current user’s access.'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/tabs/:id/controls', resource: 'agent', operations: ['controls'],description:'Read the current execution, pending selection, supported fields and model choices for the authorized target agent’s current binding. Use reasoning_efforts to discover options when needed. For openCode, dsh, Pi and Freehand, default retains native reasoning when offered. can_update reflects ownership, write access and editable controls.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/tabs/:id/controls', resource: 'agent', operations: ['update_controls'],keywords:['调整直属子 agent 推理强度', '切换子 agent 模型', '修改推理强度 Fast', '修改当前 agent 模型', '修改自己 agent 模型', 'openCode 切换模型', 'dsh 切换模型','Pi 切换模型','Freehand 切换模型', '降低首字延迟', '调整推理强度'],description:'Update an authorized tab with effective write access in place using its bound account or Provider engine catalog. The current model request continues. For openCode, dsh, Pi and Freehand send model_id or an advertised reasoning_effort. Send known choices directly. Use default to restore native behavior when listed. The selection applies from the next turn, including after resume. Result status is applied, saved for recovery, submitted pending confirmation, unsupported, rejected or unknown.',
        request:{request_id:{type:'string',required:true},execution:{type:'object',required:true,description:'At least one of model_id, reasoning_effort or service_tier. Use model and tier IDs returned by GET; default resets the speed tier.'}}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/tabs/:id/environments', resource: 'agent', operations: ['environments'],keywords:['列出可切换的 Codex 账号', '查询 agent 可切换账号', '查询目标账号模型'],description:'List visible environments for an accessible agent supporting account switching, its current binding and native ID. Optional environment_id returns the background model snapshot for a controllable target. can_switch reports write eligibility. Channels uses its bound platform user directly for target reads. The switch checks whether the native conversation is idle.',
        response:{tab_id:'Agent ID',current:'Current environment ID',native_id:'Current native conversation ID or null',history_mode:'copy verifies a native copy, fresh archives the source and starts empty, full imports public history',preserve_settings:'Whether the model and effort may both be omitted',can_switch:'Write eligibility',environments:'id, name, kind, enabled, can_control and optional system_username for controllable accounts',models:'AgentModel[] when environment_id is supplied',state:'Snapshot state when a target is supplied',default_model:'Configured target default or null',checked_at:'Last successful collection time or null'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/tabs/:id/environments', resource: 'agent', operations: ['switch_environment'],keywords:['切换 Codex 账号', '切换 Claude Provider', '批量切换 agent 账号', '更换 Codex 账户', 'switch codex account'],description:'Switch an authorized idle agent with effective write access. Codex copies history. Claude opens a fresh conversation and archives the previous one. Full migration requires administrator ownership and imports public history. Supply model and effort unless preserve_settings is true. Channels uses its bound platform user directly for target writes. Running conversations and stale native identities are rejected. Check the operation receipt before retrying.',
        request:{request_id:{type:'string',required:true},environment_id:{type:'string',required:true,description:'Use the exact enabled ID returned by agents.environments with can_control=true. Single and double dots are invalid.'},expected_native_id:{type:'string',required:true},model:{type:'string',required:false,description:'When preserve_settings is true, omit together with effort and provider to preserve the source settings.'},effort:{type:'string',required:false,description:'Provide together with model for an explicit target selection.'},provider:{type:'string',required:false,description:'Optional Provider for an explicit model and effort.'}},
        response:{request_id:'Operation ID',state:'pending or settled',result:'applied, unchanged, rejected or unknown. Applied includes environment_id, native_id and, when replacing a binding, history_id and previous_conversation_deletion (pending or failed).'},
        errors:{400:'Invalid request. fields lists parameters that need correction.'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/invoke-batch', resource: 'api', operations: ['batch'],keywords:['批量并行操作', '批量切换 agent 账号', 'parallel batch operations'],
        description:'Run up to 32 regular Agent Docs tool calls as the current agent user. Independent targets run with bounded parallelism. Calls sharing an agent, schedule, or explicit sequence run in input order. Readable under the same Agent API permission as MCP. Each call checks its own read or write permissions and write identity.',
        request:{calls:{type:'array',required:true,description:'List of {tool, arguments, sequence?}. Unknown tools and nested batches are rejected per item.'}},
        response:{results:'Per-call entries in input order. Each includes index, status and a result or error. Complete results share a 10500-byte budget. Retry a truncated describe alone using its endpoint_id. For truncated describe_tool use tool and tool_action outside the batch. Truncated receipts preserve the available state and error code, including not_started. For agents.controls they also retain the available loaded and execution.service_tier fields.'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/invoke', resource: 'api', operations: ['call'],keywords:['按目录调用平台接口', '执行平台 API'],description:'Call a published JSON endpoint marked invoke=true as the agent’s platform user or the local scheduled program owner. The actual dashboard handler checks permissions and resources. Reads accept optional select data paths and path and query parameters and return data. Writes require request_id for an operation receipt. The API catalog reports transport and parameter guidance for other endpoints.',
        request:{resource:{type:'string',required:false,description:'Pass with operation instead of endpoint_id.'},
          select:{type:'string[]',required:false,description:'GET only. Up to 16 non-overlapping data paths, max depth 6. Arrays keep order. Continuation fields are preserved. Unselected runtime probes may be skipped. Request busy and verified to check account availability.'},
          operation:{type:'string',required:false,description:'Exact action. Omit body for pause and resume.'},
          endpoint_id:{type:'string',required:false,description:'Exact METHOD /api/path. Use alone as the selector.'},path_params:{type:'object',required:false},query:{type:'object',required:false,description:'HTTP query fields accept string, number or boolean values.'},body:{type:'object or null',required:false,description:'Accepted for writes.'},request_id:{type:'string',required:false,description:'Required for writes only.'}},
        errors:{400:'Invalid arguments. fields identifies what to fix and expected_path_params lists template keys for a path error.',401:'Invalid or expired credential',403:'Permission denied',404:'Endpoint not visible',422:'Requires a dedicated client'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/remote',resource:'remote',operations:['list'],keywords:['远程实例','跨机器协作','查询远程回执'],description:'List paired agents for the calling agent, including remote_tab_id, remote_name and remote_engine when online. Optional link_id returns 20 recent messages, with message_id returns one full message. Other agents receive 403.',
        request:{link_id:{type:'string',required:false,description:'Paired link UUID. Omit for discovery.'},message_id:{type:'string',required:false,description:'Message UUID, requires link_id.'}},
        response:{links:'Paired endpoints, agent identity when online.',messages:'Up to 20 messages or a single full message with its status.'}},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/remote',resource:'remote',operations:['send'],keywords:['跨实例派工','远程实例回传'],description:'Use agents.remote_send with link_id, request_id, intent, text (1–12000 chars). For progress, blocker or result include reply_to from the incoming task. Paired delivery to an owning admin’s Freehand project agent allows host commands without approval. Queued is not execution. Check remote_list by link_id and message_id. 403 unauthorized, 409 conflict. Reuse the identical request ID on uncertain submission.',
        request:{link_id:{type:'string',required:true,description:'UUID from remote_list.'},request_id:{type:'string',required:true,description:'Unique per link, 1–100 letters, digits, underscores or hyphens.'},intent:{type:'string',required:true,description:'task, note, progress, blocker or result.'},text:{type:'string',required:true},reply_to:{type:'string',required:false,description:'Original incoming task UUID, at most one final result.'}},
        response:{message_id:'Stable message UUID.',status:'queued, submitted, inbox, unknown or rejected.'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/inbox', resource: 'message', operations: ['inbox'],keywords:['查看协作收件箱', '收取子 agent 回传结果', '读取子任务阻塞'],description:'Read the current agent’s handoffs in receipt order with verified source, message id, reply reference, optional batch_id and next_cursor. Native child questions, approval requests and errors are stored as internal blockers for the parent agent.',
        request:{cursor:{type:'string',required:false,description:'Pass next_cursor to continue.'}},
        response:{messages:'Up to 50 received messages in receipt order.',next_cursor:'Next page cursor or null.'}},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/inbox/:id', resource: 'message', operations: ['read'],description:'Read one submitted or stored handoff addressed to the source agent, including legacy queued messages and batch replies before the parent wakes. A structured cleanup result includes cleanup_completed=true.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/batches', resource: 'batch', operations: ['open'],keywords:['并行派工', '新建协作批次', '批量收取子任务结果'],description:'With a write-capable agent credential, open a result collection batch for the current agent. Notification-only events cannot open batches. Body: request_id and optional timeout_seconds (default 1800). Result: batch_id and deadline_at.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/batches/:id/seal', resource: 'batch', operations: ['seal'],keywords:['渠道批次汇报', '合并项目回传'],description:'Close batch registration. Notification-only events cannot seal batches. Body: request_id and optional wake_when with event any, dependencies (message_ids), evidence or budget (remaining_seconds). Reseal to revise one early wake. On completion or deadline the parent receives one wake. Channels queues one consolidated report for the batch. Urgent blockers can be delivered separately. A read-only report waits for active work and queued follow-ups to finish before taking the channel write lock. Late results remain readable in the inbox.'},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/batches/:id', resource: 'batch', operations: ['read'],keywords:['批次唤醒被拒绝'],description:'Read an owned batch’s deadline, sealed state, wake_status, wake_reason and wake_error with per-task message_id, delivery, result_message_id, structured evidence, review and usage interval. Channel wake rejection distinguishes revoked access, account change and native conversation change. Stored results remain readable.'},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/execution-options', resource: 'agent', operations: ['execution_options'],keywords:['查询派工可用模型','派工默认模型和推理强度'],description:'Return source_execution and launch settings for the source agent’s bound Provider or account only. When available, environments[].default_model_id is the launch default. See models[].reasoning_efforts for each model. Optional agent_id filters results and include_quota=true adds available quota.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/tabs', resource: 'agent', operations: ['create'],keywords:['新建子 agent', '创建子 Agent', '启动子 agent','跨项目创建 agent','选择引擎和账号派工','直接创建 agent','只指定推理强度创建 agent'],description:scheduledInputHelp + 'Create an agent in an authorized project. Optional project_id defaults to the source project. Same-project agents are children, cross-project agents are independent. Pass execution.agent_id and environment_id to select an authorized engine and account. Omission inherits the project agent’s engine and matching account. Notification-only events cannot create agents. Body: request_id, name, optional execution, initial_message, direct_reply (only for channel tasks when the user explicitly requests direct replies), batch_id (requires initial_message) and optional legacy retain_child_tab_ids for replay. No prior child cleanup is required. Omit execution to use launch defaults. For openCode, dsh, Pi and Freehand, execution.reasoning_effort alone selects an advertised effort on the Provider default model. Codex requires model_id with effort or service_tier. Check result.applied_execution and initial_message_status separately. An unconfirmed requested setting prevents first delivery. Channel creation records project_id and initial_message_id for scoped cleanup.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/tabs/:id/delete', resource: 'agent', operations: ['close'],keywords:['关闭协作 agent', '删除子 agent', '关闭前停用定时任务', '回收渠道创建的空闲 agent','后台回收已授权的临时 agent','验收清理回执后关闭'],description:'Close another authorized agent belonging to the same user and project. Body: request_id, optional delete_history (default false), or reviewed_result_id to close an idle direct child after reviewing its latest result. A Channel can also close an idle project agent it created with reviewed_result_id and retained history. During a verified handoff report the user must have authorized cleanup via /回收本次新建agent or a subsequent /回收任务 <task_id> or /回收批次 <batch_id> in the same chat. Only the current cleanup_completed result for the initial assignment can be accepted. Check can_delete. Missing authority returns 403. History deletion is forbidden during reports. A rejected child_close_not_ready means the result or current work must be checked again. A rejected scheduled_tasks_enabled result requires pausing all enabled tasks targeting the agent and retrying with a new request ID. Explicit history removal runs in the background and can be tracked via GET /api/agent-docs/operations/:id. No cascade to child agents.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/tabs/:id/stop', resource: 'agent', operations: ['stop'],description:'Stop a confirmed native turn in a direct child agent using request_id, native_id and turn_id. Use the identities from an internal blocker. Accepted means interruption requested; verify the current turn is finished before reassigning.'},
      {category:'Agent Docs',method:'POST',path:'/api/agent-docs/messages', resource: 'message', operations: ['send'],keywords:['派发任务', '向子 agent 发送消息', '回传任务结果', '忙碌时保存回执', 'Freehand 回传', '跨项目发消息', '渠道派工直发', '向运行中的 agent 即时发送消息', '重复回传结果', '待回传任务补充通知','提交清理回执','直接派工','定时巡检派工'],description:scheduledInputHelp + 'Progress and result replies accept delivery with status, evidence and optional version, gaps, dependency. Deliver text to target_tab_ids or to the original sender using reply_to. The instance processes up to four ordinary sends concurrently. A target rejected because the delivery queue is full has not been submitted. Both agents must belong to the same user and remain authorized for their respective project and session. Body: request_id, text, optional intent and batch_id (only with direct task dispatch), and optional legacy retain_child_tab_ids for replay. Idle agents accept direct input. Busy agents with steering accept immediate input. For busy agents without steering, replies to an original task return stored with wake_status=not_attempted. Read them via agents.inbox and agents.read_message. No automatic wake or queue. Other busy sends to these agents are rejected. Check the original receipt for unknown outcomes. No prior child cleanup is required. Outstanding work blocks guarded brief compaction except for a note reply to a later accepted note, progress or blocker from the target with a single confirmed assignment from this sender. The original task remains open until its own result arrives. While the target is running, an advisory send reminder allows immediate delivery. An explicit automatic rule still applies before submission. When a matched rule can be resolved, the platform attempts brief compaction of up to five recent turns with MCP history guidance in the target agent, archives and deletes the previous conversation, and retries with the same message ID. After a definitive Codex subscription quota or ChatGPT account model rejection, authorized alternate subscriptions are attempted without checking quota snapshots. Another explicit subscription quota or account model rejection advances to the next account. Other definite failures retry on the same account up to five times with exponential backoff. Uncertain delivery uses the same backoff for receipt lookup without resubmitting. Successful direct deliveries report guard_action=brief. Replies to a batched task are stored immediately. A second result for the same reply_to returns status=rejected and code=result_already_reported while the first delivery is accepted or uncertain. Retry with the original request_id. Send corrections as blocker replies. A blocker reply additionally attempts immediate input and reports wake_status. Channel tasks default to asynchronous superAgent coordination. Only for a Channel task result, use cleanup_completed=true with reply_to and intent=result to attest completed cleanup. This alone never authorizes closure. Channels may dispatch only during user input or a verified reply to a task or batch linked to that chat’s original user message. Missing or legacy links never confer authority. Project notifications and scheduled results are notification-only (403 for collaboration). Use a user-facing final answer, channel_update or NO_REPLY for silence. Set direct_reply=true only for an explicit user request to send project progress, blockers and results directly to the originating chat. For batches set the same mode for every task. Notes stay internal.'},
      {category:'Agent Docs',method:'GET',path:'/api/agent-docs/operations/:id', resource: 'operation', operations: ['read'],description:'Read settled or partial receipts for a request_id owned by the source agent.'},
      {
        category: 'Agents', method: 'GET', path: '/api/codex/environments', resource: 'codex_account', operations: ['list'],
        description: 'List Codex Engines available to the current account. Optional binding_aliases match authorized historical session IDs for the same key. Query the wallet using the listed environment id. For API keys, use the current opaque balance_group for group_insights. Multiple keys can share a report. Admins can compare wallet_key_id across authorized API bindings to count distinct keys per group. can_control indicates model configuration rights. Match api_key_id with other engines including subscription accounts without treating it as a credential. Shared upstream keys also return upstream_name and key_name for display; identity remains the environment id. API Key requests also require platform settings read permission.',
      },
      {
        category:'Agents', method:'GET', path:'/api/claude/environments/:id/insights', resource: 'claude_account', operations: ['insights'],
        keywords:['查询 Claude Provider 用量报表','Claude Code 按项目查询 Token 费用','Claude 采集异常和估价覆盖率','按日期分页查询 Claude 用量'],
        description:'Read local Claude Provider usage by date and project. Requires administrator, agent_api read and an enabled, visible environment. Excludes inherited requests. Local USD and CNY labels share one numeric display scale.',
        request:{id:{type:'string',required:true,description:'ID from GET /api/claude/environments.'},granularity:{type:'day | hour',default:'day'},
          dimension:{type:'hour | day | week | month | total | project',description:'Use paged groups. Week starts Monday. Month and week extend to calendar boundaries.'},
          from:{type:'YYYY-MM-DD',description:'Inclusive local start'},to:{type:'YYYY-MM-DD',description:'Inclusive local end'},
          project:{type:'project id'},model:{type:'model id'},search:{type:'project, path or model substring'},
          filters:{type:'JSON string',description:'label/cwd: text. input/cached/uncached/hit/reasoning/output/total: min/max strings after grouping.'},
          sort:{type:'filter column'},direction:{type:'asc | desc'},page:{type:'zero-based integer',default:0},limit:{type:'1..100',default:10},
          version:{type:'string',description:'Return the previous version on subsequent pages. Changed versions restart at the root page.'},parent:{type:'group key string',description:'Expand one group with its version.'}},
        response:{usage:'groups, page, total, version, range, summary for the whole selection, sources across history, agent inventory, checked_at, timezone, initialized, partial, api_pricing.today independent of selection. Legacy granularity returns flat rows. Unknown prices stay null.'},
        errors:{400:'Invalid report parameters',403:'Administrator and Agent API read required',404:'Provider unavailable',503:'Report worker unavailable'},
      },
      {
        category:'Agents', method:'GET', path:'/api/codex/environments/:id/balance', resource:'codex_account', operations:['balance'],
        keywords:['上游 Key 余额','滚动额度','余额读取与调用状态','Sub2API 自动倍率','按模型用量','每日实际扣费'],
        description:'Read the authorized wallet snapshot. Enabled managed keys share a 30-second sample per upstream and credential. Usage is per Key. Requires administrator, agent_api read and control of native when selected.',
        request:{id:{type:'string',required:true,description:'Enabled environment ID from codex_account.list.'},refresh:{type:'1',description:'Request an immediate sample for a managed API key, including native.'}},
        response:{rateLimits:'Optional 5h, 1d and 7d windows with window, limit, used, remaining and optional resetAt. A window-only response can omit amount.',
          upstreamStatus:'Reported Key state. Neither valid nor a successful usage read verifies model access.',
          status:'available, unavailable, unsupported or stale. Check checkedAt and error for a prior success.',
          amount:'Optional wallet balance in currency. Account labels do not guarantee shared balances.',
          upstreamRate:'Effective multiplier, when supplied. Optional groupRate, groupDescription, resolvedRate, peakRateEnabled, peakMultiplier, peakStart, peakEnd, timeZone and rateObservedAt. Group multiplier, name, description and peak rules are captured with the key and versioned on group change. Changes apply to subsequent requests.',
          dailyUsage:'Optional daily aggregates keyed by date. Only periods supplied by the upstream are available.',
          modelStats:'Optional per-model aggregates including requests, tokens and costs. No individual calls.'},
        errors:{400:'Invalid refresh',403:'Administrator and Agent API read required',404:'Environment unavailable'},
      },
      {
        category:'Agents', method:'GET', path:'/api/claude/environments/:id/balance', resource: 'claude_account', operations: ['balance'],
        keywords:['查询 Claude Provider 钱包余额','滚动额度','余额读取与调用状态','Claude Code 今日实际扣费'],
        description:'Read the wallet of a supported Claude Provider. Requires administrator, agent_api read and an enabled, visible environment.',
        request:{id:{type:'string',required:true,description:'ID from GET /api/claude/environments.'},refresh:{type:'1',description:'Force a shared per-key refresh between the 30-second samples.'}},
        response:{rateLimits:'Optional 5h, 1d and 7d windows with window, limit, used, remaining and optional resetAt. A window-only response can omit amount.',
          upstreamStatus:'Reported Key state. Neither valid nor a successful usage read verifies model access.',
          status:'available, unsupported or unavailable. Optional origin, amount, currency, todayActualCost, upstreamRate, groupRate, groupDescription, resolvedRate, peakRateEnabled, dailyUsage, modelStats, checkedAt and error. stale and lastSuccessAt indicate a prior success after a transient failure. Missing amounts are unknown.'},
        errors:{400:'Invalid refresh',403:'Administrator and Agent API read required',404:'Provider unavailable',409:'Configuration changed',503:'Wallet queue full'},
      },
      {
        category: 'Agents', method: 'GET', path: '/api/codex/environments/:id/insights', resource: 'codex_account', operations: ['insights'],
        keywords: ['项目占比活跃时间','API Key 换绑历史用量对账','共享 API Key 全引擎项目用量','Grok 订阅今日项目用量','Grok 每日额度和每点美元估值','Gemini 订阅每小时项目用量','API Key 今日项目排名','按小时查询项目和用户用量','共享订阅跨引擎用量','30 天额度','项目加速请求占比','项目最后活跃时间','用户最后活跃时间','账号本轮重置后项目排名','账号用户排名','按工作目录统计非平台用户','账号按用户排名','项目用户交叉用量','按日期查 Codex 账号额度消耗项目', 'Codex 账号用量明细', '每小时消耗金额', '参考估价', 'Codex 渠道用量归属', 'superAgent 用量统计', '平台内与待确认 Token', '未分摊额度', '周额度项目分摊', 'Codex subscription quota usage by project date'],
        description: 'Read Codex account reports by local date, project or user. Includes shared subscription gateway receipts for Claude Code, OpenCode, dsh, Pi and Freehand. API Key reports combine recorded project usage from all engines and deduplicate Codex receipts across authorized historical bindings of the same credential. Use from and to without dimension for API and Gemini project rows. Grok subscriptions support daily and hourly quota, project and user rankings and view=cycle. Divide estimated_usd by positive actual_quota for USD per percentage point. Native subscription totals exclude identified native API receipts. Managed Grok and Gemini gateway receipts use request start times. Recovered historical turns use the turn start or settlement time. Amounts are estimates. Receipt gaps affect usage.partial only within the selected range. Incomplete collection affects all ranges. Empty partial results cannot confirm zero usage. The upstream wallet may include requests without local receipts. The collector generates reports in the background. Large direct HTTP responses support gzip negotiation. Requires an administrator with Agent API read access and access to the selected environment. Detail actual_quota values estimate shares of observed account changes using reference costs.',
        request: {
          id: { type: 'string', required: true, description: 'Engine ID from GET /api/codex/environments.' },
          since:{type:'string',required:false,description:'For an unfiltered view=periods refresh only. Send the 24-hex usage.version of a complete result for the same account, granularity and include_rankings. Omit pagination and version. A missing or stale base returns the normal snapshot.'},
          secondary:{type:'project | user',required:false,description:'Optional explicit second level. Must be the other dimension.'},
          dimension:{type:'project | user',required:false,description:'Group one subscription by project or user (including directory users). Use view=cycle or supply the same date for from and to without view. For a range within that date add granularity=hour and both start_ms and end_ms. Optionally include secondary and pagination.'},
          include_rankings:{type:'boolean',required:false,description:'For periods, include compact usage.rankings on the first unfiltered page when available. Otherwise request view=rankings.'},
          start_ms:{type:'integer',required:false,description:'For view=rankings or hourly dimension queries, inclusive period timestamp in milliseconds. Supply with end_ms. Use the hour start from usage.rows.hour or UTC midnight for daily labels.'},
          end_ms:{type:'integer',required:false,description:'Inclusive start of the last period. For one hour use the same timestamp as start_ms.'},
          view: { type:'periods | rankings | cycle', required:false, description:'Use view=cycle for current subscription project rankings since reset. May include dimension, secondary, limit, offset and version. Rankings return one row per project with kind=project, key, label, optional path, optional last_active_ms, tokens, amount (USD), api_amount and quota. Periods return one total per day or hour with tokens, actual_quota (percentage points, null if unknown) and project_count. Omit for project/model details.' },
          granularity: { type: 'day | hour', required: false, default: 'day' },
          from: { type: 'YYYY-MM-DD', required: false, description: 'Inclusive start date in the reported usage timezone.' },
          to: { type: 'YYYY-MM-DD', required: false, description: 'Inclusive end date in the reported usage timezone.' },
          limit: { type: 'integer', required: false, description: 'Page size from 1 to 100. Any date or paging argument selects paginated mode with a default of 100 rows.' },
          offset: { type: 'integer', required: false, description: 'Start at 0. Continue from usage.next_offset using the same query.' },
          version: { type:'string',required:false,description:'Pass usage.version on subsequent pages to pin the date range, dimension and snapshot.' },
        },
        response: { usage: 'Optional recovered_requests counts retired API binding receipts already included across the selected local dates before pagination (detail and periods). It excludes upstream-only differences. For period deltas, base_version matches since. Remove all replace_dates from the previous rows, insert returned rows and verify full_rows. Empty replacements delete dates. total_rows counts patch rows. Without base_version read the full paged response. Subscription rankings use the latest published memory snapshot. While report_pending is true, retry after publication. For view=cycle, cycle has start_at (next reset minus the selected quota window duration, e.g. 7 or 30 days), reset_at, checked_at (receipt cutoff), quota_checked_at, used_percent, remaining_percent and stale. Null cycle with view=cycle means unavailable or ambiguous. With dimension, expand rows.children for the other dimension. Group projects by name across directories. In cycle and single-day rankings, project and user rows may include last_active_ms, the latest known receipt time in Unix milliseconds for the selected period, reset segment and parent group if present. Missing means unknown. Optional accelerated_requests counts receipts marked fast, priority or ultrafast. Divide by requests in the same row to get the accelerated share. Omitted when none are marked. Single-day project rows return cwd for one directory or directory_count for several. Combine platform senders with external users by name. User rows may include directory_requests, the number inferred from /data/<user> or /home/<user> when platform evidence is absent. /home/xlli/<project> belongs to xlli. /home/xlli/<user>/<project> uses the nested user. The /home/xlli/ymchen root uses ymchen for both. This grants no platform identity or access. Each receipt contributes once per level, with the same account USD denominator. Unresolved receipts form one unattributed=true row and remain in the USD denominator. A single date returns view=day with observed points or null and checked_at. With granularity=hour and dimension, start_ms and end_ms echo the selected hour starts on that local date. Allocate by the full selected USD total, skipping undated requests and omitting quota_segments. On reset days quota_segments lists local start and end (HH:mm), observed quota or null and optional partial for each part of the cutoff day. For daily dimension rankings, quota_segments[].rows are separate trees sorted and allocated by segment USD. Each reset start_ms is inclusive in Unix milliseconds. A return to the prior deadline cancels a transient split. Append rows per segment across the same pages as usage.rows. Only usage.rows counts toward day totals, including undated requests. Both rankings can include usd_breakdown (uncached input, cache, output and optional reasoning within output). Rows contain name, requests, tokens, estimated_usd, usd_coverage and actual_quota (allocated percentage points or null). Check partial and next_offset. Project shares (view=rankings or usage.rankings) and detail rows include last_active_ms when known, the latest request time in Unix milliseconds within the selected range for that project or directory. Period summaries omit cwd and models. Detail rows retain cwd. estimated_usd sums priced receipts even for partial coverage. Check usd_coverage.covered and total. Optional usd_references lists included proxy estimates by reason (spark or missing_model), reference model, requests and amount. Never add them again. Missing hours are not zero. OpenAI context bands and Fast prices apply per request before daily and hourly aggregation. A retained history state preserves prior totals when historical records cannot be fully reconciled. Group rows with optional super_agent {id, name} under the virtual project superAgent, then by stable agent id across current and legacy paths. Other rows group by cwd. Usage rows, timezone, checked_at, partial status, and quota_hours for the selected dates. report_generated_at identifies a completed snapshot. report_pending=true and empty rows indicate initial generation. Include each quota_hours sample once across pages. Includes summary.total_tokens across the full selected snapshot (null when unknown), total_rows, version and next_offset or null. Read until null even for the default selection. With quota_basis=period, actual_quota = period account points times the estimated USD fraction across priced requests before pagination. Use the full day or hour for detail, the entire selection for rankings and used_percent since reset for cycle. Never add project shares across periods to estimate a longer period. Skip legacy hours and pending observations. Missing prices yield null shares when no amount is known. Reset timestamps may differ by one second only before both deadlines. quota_range covers all intervals, with observed and initially unallocated sampling points, seconds of coverage and gap count. unallocated_reasons breaks down points by no_receipt, unknown_weight, pending and identity. gap_reasons counts intervals by gap, window, zero_shift, rollback and identity. Unfiltered source_tokens reports platform and pending totals when available. external=null means insufficient evidence.' },
        errors: { 413:'Narrow the ranking range',503:'Ranking readers busy',409:'Snapshot expired. Discard prior pages and restart.',400: 'Invalid date range, granularity, or page parameters', 403: 'Administrator or Agent API read permission required', 404: 'Account unavailable or not visible' },
      },
      {
        category: 'Agents', method: 'GET', path: '/api/codex/balance-groups/:group/insights', resource: 'codex_account', operations: ['group_insights'],
        keywords: ['上游账号跨引擎项目用量','Codex 上游用量', '按上游账号查询用量', 'Codex 余额分组报表', '余额分组渠道用量', 'Codex API provider group usage'],
        description: 'Read the background-generated usage report for Codex API engines sharing an upstream and account. Includes cross-engine API receipts once per shared Key. Receipt gaps affect usage.partial only within the selected range. Incomplete collection affects all ranges. Configured account labels take precedence over reported names. Unlabeled keys have a separate upstream report, which does not imply a shared wallet. Large direct HTTP responses support gzip negotiation. Requires an administrator with Agent API read access and access to the selected group.',
        request: {
          group: { type: 'string', required: true, description: 'Current balance_group from codex_account.list. Refresh the list after changes or a 404.' },
          from:{type:'YYYY-MM-DD',required:false},to:{type:'YYYY-MM-DD',required:false},
          version:{type:'string',required:false},offset:{type:'integer',required:false},limit:{type:'integer',required:false},
          include_rankings:{type:'boolean',required:false,description:'For periods, include compact usage.rankings on the first unfiltered page when available. Otherwise request view=rankings.'},
          start_ms:{type:'integer',required:false,description:'For rankings only, inclusive period timestamp in milliseconds. Supply with end_ms. Daily labels use UTC midnight.'},
          end_ms:{type:'integer',required:false,description:'Inclusive last ranking period timestamp.'},
          view: { type:'periods | rankings', required:false, description:'Rankings return one row per project with kind=project, key, label, optional path, optional last_active_ms, tokens, amount (USD), api_amount and quota. Periods return one total per day or hour with tokens, actual_quota (percentage points, null if unknown) and project_count. Omit for project/model details.' },
          granularity: { type: 'day | hour', required: false, default: 'day' },
        },
        response: { usage: 'Optional recovered_requests counts retired API binding receipts already included across the selected local dates before pagination (detail and periods). It excludes upstream-only differences. Project shares (view=rankings or usage.rankings) and detail rows include last_active_ms when known, the latest request time in Unix milliseconds within the selected range for that project or directory. Period summaries omit cwd. Detail rows retain cwd. Group rows with optional super_agent {id, name} under the virtual project superAgent, then by stable agent id across current and legacy paths. Other rows group by cwd. Usage rows and coverage, summary.total_tokens, total_rows, version and next_offset. Continue with version and offset. report_generated_at identifies a completed snapshot. An initial report can return report_pending=true and empty rows.' },
        errors: { 413:'Narrow the ranking range',503:'Ranking readers busy',400:'Invalid range or page',409:'Restart pagination',403: 'Administrator or Agent API read permission required', 404: 'Unknown or inaccessible group' },
      },
      {
        category:'Agents',method:'GET',path:'/api/agent-quota/:agent', resource: 'agent', operations: ['quota'],
        keywords:['查看 Agent 额度','查看 Codex 周额度'],
        description:'Read account quota for a registered Agent. For Codex, read the selected quota window snapshot and acquisition time. Background collection runs every minute. refresh=true only rereads this cache for Codex.',
      },
      {
        category:'Agents',method:'GET',path:'/api/codex/environments/:id/reset-credits', resource: 'codex_account', operations: ['reset_credits'],
        keywords:['查询 Codex 消费 Credits 余额','Codex 账号还有积分可用吗','查看 Codex 账号重置卡和有效期'],
        description:'Read a Codex account’s cached credit balance, quota windows and earned reset cards.',
        request:{id:{type:'string',required:true,description:'Codex account environment ID'}},
        response:{
          usageCredits:'{balance: string | null, unlimited: boolean} | null. A subscription snapshot with no balance defaults to "0" unless unlimited or explicitly marked as having credits. Reported amounts retain their precision. Null indicates unavailable or invalid data.',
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
      'Engine permissions: use user.codex_accounts with path_params.id for all registered grant targets. Read agent_id from each entry. Display shared API Keys once per key_group_id. Edit each binding by grant_id when present, otherwise id. Forwarded IDs are rejected with 400.',
      'Reviewed sharing: GET /api/sessions/:id/access. For requires_review=true, confirm the excerpt with the creator, then PUT /api/sessions/:id/access/:userId with '+JSON.stringify({level:'read',shared_history:'Approved excerpt'})+'. The recipient opens shared_session_id.',
      'Agent Docs lookup: a launched agent can discover the exact contract with GET /api/agent-docs/apis?resource=scheduled_task&operation=runs. Use the credential stated for the selected operation.',
      'Read another project’s agent through the agents MCP tool. Use list with the target project_id, then read with the returned tab_id. The current user must own the target agent and have access to it.',
      'Knowledge: use scope=private-platform for personal knowledge across projects or scope=private-project for personal knowledge in one project. For example memory({"action":"dream","scope":"project","project_id":"TARGET"}) selects an authorized project. Keep the same project_id on reads, revisions, run, settings and undo; omit it for platform scopes. Owners can grant read access with memory.grant or skill.grant. Search GET /api/agent-docs/knowledge from a launched agent, then read the matching item with owner_id if returned. Search summaries include agent_read_count. Continue with offset=next_offset. For memory recovery read history=1, then restore the selected retained revision with the current base_revision. Save a verified change with write-knowledge and inspect it in Skills → Shared Knowledge.',
      'Agent Docs dispatch: send a task to a known target with agents.send or start a new agent with agents.create and initial_message. Optionally list children to reuse or close. Existing children stay open.',
      'Agent programs: platform_api.call with {"resource":"agent_program","operation":"list"} returns scope, inUse, canUpdate and versions. Read session_<agent.id>_command with platform.settings. Edit launch commands under Platform Settings → Agent Programs → Actions → Edit. Administrators can set executable overrides, install, update and uninstall in the browser.',
      'Diagram export example: POST /api/diagrams/render with '+JSON.stringify({type:'mermaid',content:'pie showData\n "通过" : 570\n "待复核" : 30',theme:'light',width:860,scale:2})+'. Use items[0].png or items[0].svg with agent-docs call-transport within five minutes.',
      'Channel cleanup with explicit user authorization uses agents.reply '+JSON.stringify({reply_to:'<initial_message_id>',intent:'result',cleanup_completed:true,text:'Cleanup verified',request_id:'report-01'})+'. Review the receipt and check can_delete before agents.close '+JSON.stringify({tab_id:'<tab_id>',reviewed_result_id:'<result_message_id>',request_id:'close-01'})+'.',
      'Agent Docs send example: POST /api/agent-docs/messages with '+JSON.stringify({request_id:'send-review',target_tab_ids:['review-tab-id'],intent:'task',text:'Review the change and report the findings'})+'. A submitted receipt with guard_action=brief means the platform continued the target conversation with brief history and delivered the original message. Check the original request_id if the receipt is unknown. Report a single result per task.',
      'MCP tool details: call platform_api with {"action":"describe_tool","tool":"memory","tool_action":"add","select":["example","via"]} for just the calling example. Omit select for the action schema, or omit both select and tool_action for the full tool.',
      'Feedback MCP example: call feedback with {"action":"record","happened":"The outer dialog scroll returned after switching views","impact":"The user repeated the same requirement","evidence":"Commit 2cfe6fa6 adds a regression test for outer overflow"}.',
      'Skill use: POST /api/agent-docs/knowledge/project/revisions {"operation":"use","kind":"skill","item_id":"preview","base_revision":2,"request_id":"use-1","outcome":"passed","reason":"Preview passed"}',
      'Recheck: POST /api/agent-docs/feedback {"record_id":"RECORD_ID","base_revision":"REVISION","review":{"status":"passed","change":"preview v2","evidence":"Preview passed"}}',
      'Follow-up: POST /api/agent-docs/scheduled-tasks {"action":"follow_up","request_id":"check-1","after_minutes":30,"task":{"name":"Check preview","prompt":"Verify the published page."}}',
      'Feedback: GET /api/agent-docs/feedback?time_field=updated_at&from=2026-12-01&to=2026-12-08 includes revisions to older records in the selected window.',
      'Channel example: a subscribed project reports a new commit. Notify the user if relevant or return NO_REPLY. Do not ask another agent to verify the commit.',
      'Agent Docs child question example: send a blocker referencing the original task message. The parent resolves it internally or consolidates questions in its own conversation, then answers through an internal handoff.',
      'Agent chat example: use agents.channel_targets, then agents.channel_send with '+JSON.stringify({conversation_id:'CHAT_ID',request_id:'report-01',text:'已完成'})+' only for a requested, send-enabled chat.',
      'Agent Docs child agent example: POST /api/agent-docs/tabs with '+JSON.stringify({request_id:'child-review',name:'Review',initial_message:'Review the change and report the findings'})+'. Omit execution to inherit the source Agent, Provider and account.',
      'Agent Docs in-place settings example: POST /api/agent-docs/tabs/:id/controls with '+JSON.stringify({request_id:'set-effort',execution:{reasoning_effort:'EFFORT_ID'}})+'. Use GET on the same path if you need the available effort IDs.',
      'Agent Docs batch example: open via POST /api/agent-docs/batches with '+JSON.stringify({request_id:'open-reviews',timeout_seconds:1800})+', reuse result.batch_id on each task dispatch, then POST /api/agent-docs/batches/:id/seal with an independent request_id.',
      'Batch input example: POST /api/sessions/:id/input with '+JSON.stringify({input:'one\n\ntwo',source:'conversation',client_id:'unique-batch-id',batch:[{length:3,attachments:0},{length:3,attachments:0}]}),
      'GET /api/notifications?filter=unread excludes notices from explicitly closed agents. A failed deletion still offers cleanup retry.',
      'Notification reply example: POST /api/sessions/:id/input with '+JSON.stringify({input:'Use the isolated environment',source:'conversation',client_id:'notification-reply-id',expected_native_id:'opaque-native-id',expected_environment_id:'native'}),
      'Freehand host access requires the owning admin’s web input or verified project automation (owned project handoffs, paired deliveries or project schedules). Never impersonate browser input. See agent-docs references/sessions.md.',
      'POST /api/sessions/:id/input submits managed input. Check the receipt before retrying.',
    ],
    operationalGuidance: {
      crashRecovery: {
        description: 'Agents automatically resumes crashed native sessions that have a captured native conversation ID.',
        agentAction: 'After a server restart, poll GET /api/sessions?status=running to discover auto-resumed sessions. Your session IDs remain stable.',
      },
    },
  } as const;
}

export const agentRoutes: FastifyPluginAsync = async (app) => {
  const stopStandbys = registerManagedEngines(app);
  app.addHook('onClose',async()=>{
    await stopStandbys();
    for(const descriptor of agentDescriptors())await getAgent(descriptor.id).stream.shutdown?.();
  });
  const retries=new ConversationRetryManager(getDb(),{quotaHandoff:{
    matches:(id,error)=>{const session=getSession(id);return !!session&&matchesQuotaHandoff(session,error);},
    run:(job,current)=>resumeQuotaFailedTurn(job,current,recordChannelContinuation),
  },start:async(native,failed,client,job,sourceClients)=>{
    const {adapter,context}=retryTarget(getDb(),job.session_id,native);
    const rollback=recordChannelContinuation(job,sourceClients,native);
    const rollbackSchedule=prepareScheduledInputContinuation(job.session_id,sourceClients,client)?.();
    try{return await adapter.retry.start(context,failed,client);}
    catch(error){
      if(error instanceof RetrySuperseded||(error as {submission?:string}|null)?.submission==='rejected'){
        rollback?.();
        rollbackSchedule?.();
      }
      throw error;
    }
  },allowed:(id,userId,nativeId)=>{
    const session=getSession(id);
    if(!session||session.status!=='running')return false;
    try {
      return agentForSession(session).descriptor.capabilities.retry&&nativeConversationId(session)===nativeId
        &&userCanUseSessionTool(userId,id,sessionAgentId(session),normalizeMode(session.mode),'write')
        &&userHasPermission(userId,'agent_api','write');
    } catch { return false; }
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
  app.get<{Querystring:{view?:string}}>('/agent-management',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','read'))return;
    const agents=agentDescriptors();
    if(req.query.view!==undefined && req.query.view!=='upstreams')return reply.code(400).send({error:'Unknown view',fields:['view']});
    if(req.query.view==='upstreams'){
      const engines=agents.filter(a=>getAgent(a.id).management.initializeApiKey);
      return {agents:engines.map(agent=>({agent})),apiEngines:engines.map(a=>a.id),upstreams:listUpstreams()};
    }
    if (selectsOnly(req,'agents.agent.id')) return {agents:agents.map(agent=>({agent}))};
    const management=await Promise.all(agents.map(async agent=>{
      const port=getAgent(agent.id).management;
      const state=await port.inspect(false,req.user!.id).catch(error=>({error:error instanceof Error?error.message:'无法读取 Agent 配置'}));
      return {agent,state};
    }));
    return {agents:management,upstreams:listUpstreams(),apiEngines:agents.filter(a=>getAgent(a.id).management.initializeApiKey).map(a=>a.id)};
  });
  app.get<{Querystring:Record<string,unknown>}>('/agent-management/upstreams/insights',{onSend:compressUsageReport},async(req,reply)=>{
    const query=parseInsights(req.query);
    if(!query)return reply.code(400).send({error:'Invalid insights query'});
    const viewer=req.user!.id;
    const restricted=query.scope==='mine'||query.scope==='tab';
    const session=query.scope==='tab'&&query.agent?getSession(query.agent):undefined;
    if(query.scope==='tab'&&(!session||!canAccessAgentSession(viewer,session)))return reply.code(404).send({error:'Session not found'});
    if(restricted){
      if(query.user||query.key||query.upstream||query.group==='user'||query.group==='upstream'||query.group==='key')return reply.code(403).send({error:'Private usage scope'});
    }else{
      if(!requirePermission(req,reply,'settings','read'))return;
      if(!isAdmin(viewer))return reply.code(403).send({error:'Administrator required'});
    }
    const snapshot=()=>restricted?dailyAccess(viewer,{groupBy:'project'}):isAdmin(viewer);
    const access=snapshot();
    if(!access)return reply.code(403).send({error:'Permission denied'});
    const data=await queryInsights(query,viewer,session??undefined);
    if(!stillAuthorizedRead(req)||snapshot()!==access||session&&!canReturnSessionRead(req,session))return reply.code(403).send({error:'Permission changed'});
    if(!restricted&&!requirePermission(req,reply,'settings','read'))return;
    return reply.header('Cache-Control','private, no-store').type('application/json; charset=utf-8').send(data);
  });
  app.put('/agent-management/upstreams',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{return await changeUpstreams(req.body,req.user!.id);}
    catch(error:any){return reply.code(error.statusCode||400).send({error:error.statusCode?error.message:'上游配置保存失败'});}
  });
  app.post('/agent-management/upstreams/detect',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    const supplied=(req.body as {apiKey?:unknown}|null)?.apiKey;
    if(typeof supplied==='string'){
      const key=supplied.trim();
      if(/^Bearer\s/i.test(key))return reply.code(400).send({error:'API Key 只填写密钥本身，请去掉 Bearer 前缀。'});
      if(key.includes('••••')||(key.startsWith('sk-octo-')&&!/^sk-octo-[A-Za-z0-9_-]{43}$/.test(key)))
        return reply.code(400).send({error:'请使用完整的 API Key。在「Key 详情」点击密钥旁的复制按钮，不要复制遮挡文本或 Key ID。'});
    }
    try{return await detectUpstream(req.body);}
    catch(error){
      if(error instanceof GenerationProbeError)
        return reply.code(400).send({error:error.hint,code:'generation_failed',modelIds:error.modelIds});
      if(error instanceof Error && ['验证模型不在当前模型列表中','指定验证模型仅支持 Responses 和 Chat Completions'].includes(error.message))
        return reply.code(400).send({error:error.message});
      const cause=error instanceof Error?error.cause:undefined;
      const code=cause&&typeof cause==='object'&&'code' in cause?cause.code:undefined;
      const message=error instanceof Error?error.message:'';
      const hint=code==='ECONNREFUSED'?'无法连接上游，端口拒绝连接。请核对服务监听地址和端口，跨机器请使用局域网或 HTTPS 地址。'
        :code==='UND_ERR_SOCKET'?'探测时连接中断，请检查上游服务、环境代理和 NO_PROXY 设置。若需直连局域网网关，请确认 NO_PROXY 包含网关主机名或 IP。'
        :code==='ENOTFOUND'?'无法解析上游域名，请核对地址。'
        :code==='ETIMEDOUT'||code==='UND_ERR_CONNECT_TIMEOUT'||(error instanceof Error&&error.name==='TimeoutError')?'连接上游超时，请检查网络和端口。'
        :message.startsWith('模型探测失败 (401')?'模型列表认证失败（401），请核对 API Key、所属地址和有效期。'
        :message.startsWith('模型探测失败 (403')?'模型列表访问被拒绝（403），请检查来源限制和账号权限。'
        :message.startsWith('模型探测失败 (404')?'找不到模型列表（404），请核对完整 Base URL。'
        :message.startsWith('模型列表格式无效')?'上游返回的模型列表格式无效，请核对 Base URL 和协议。'
        :message.startsWith('模型请求被上游拒绝 (')||message.includes('已列出，但 Responses 与 Chat Completions')?'已读取模型列表，但生成验证失败，请核对模型调用权限、协议和额度。'
        :message.startsWith('Provider 未返回可用模型')?'上游未返回可用模型，请检查模型授权。'
        :'探测失败，请检查上游地址和 API Key';
      return reply.code(400).send({error:hint});
    }
  });
  app.get('/agent-management/model-catalog',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','read'))return;
    try{return {models:await readAgentModelCatalog(),sources:modelCatalogSources()};}
    catch{return reply.code(500).send({error:'读取模型资料失败'});}
  });
  app.post('/agent-management/model-catalog/refresh',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{
      await syncModelCatalog();
      return {sources:modelCatalogSources()};
    }catch{return reply.code(500).send({error:'更新模型资料失败'});}
  });
  app.get<{Params:{agentId:string}}>('/agent-management/:agentId',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','read'))return;
    try{return {state:await getAgent(req.params.agentId).management.inspect(false,req.user!.id)};}
    catch(error){return reply.code(error instanceof Error&&(error as any).statusCode||400).send({error:error instanceof Error?error.message:'无法读取 Agent 配置'});}
  });
  app.post<{Params:{agentId:string};Body:{refresh?:boolean;all?:boolean;providerId?:string;endpoint?:string;apiKey?:string}}>('/agent-management/:agentId/detect-models',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    try{
      const agent=getAgent(req.params.agentId);
      if(req.body?.endpoint!==undefined||req.body?.apiKey!==undefined)return reply.code(409).send({error:'请在 API 上游探测 Key'});
      if(agent.management.detectModels) return {models:await agent.management.detectModels(req.body)};
      return reply.code(409).send({error:'当前 Agent 不支持独立模型探测'});
    }catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'模型探测失败'});}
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

  registerSubscriptionRoutes(app);
  app.put<{Params:{agentId:string;providerId:string};Body:{name?:string;fields?:Record<string,string|boolean|string[]|null>}}>('/agent-management/:agentId/providers/:providerId',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    const port=getAgent(req.params.agentId).management;
    if(!port.canEditAccount?.(req.params.providerId,req.body))
      return reply.code(409).send({error:'API 配置由上游管理'});
    try{return {state:await getAgent(req.params.agentId).management.updateProvider(req.params.providerId,req.body||{},undefined,req.user!.id)};}
    catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'保存 Provider 失败'});}
  });
  app.get<{Params:{agentId:string;providerId:string}}>('/agent-management/:agentId/providers/:providerId',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','read'))return;
    try{
      const management=getAgent(req.params.agentId).management;
      const provider=management.inspectProvider
        ? await management.inspectProvider(req.params.providerId)
        : (await management.inspect(false,req.user!.id)).providers.find(item=>item.id===req.params.providerId)||null;
      return provider?{provider}:reply.code(404).send({error:'Provider 不存在'});
    }catch(error){return reply.code((error as any)?.statusCode||400).send({error:error instanceof Error?error.message:'读取 Provider 状态失败'});}
  });
  app.put<{Params:{agentId:string;providerId:string};Body:{name?:string;fields?:Record<string,string|boolean|string[]|null>}}>('/agent-management/:agentId/providers/:providerId/update-stream',async(req,reply)=>{
    if(!requirePermission(req,reply,'settings','write'))return;
    const port=getAgent(req.params.agentId).management;
    if(!port.canEditAccount?.(req.params.providerId,req.body))
      return reply.code(409).send({error:'API 配置由上游管理'});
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
      await management.updateProvider(req.params.providerId,req.body||{},progress=>send({type:'progress',...progress}),req.user!.id);
      const provider=management.inspectProvider
        ? await management.inspectProvider(req.params.providerId)
        : (await management.inspect(false,req.user!.id)).providers.find(item=>item.id===req.params.providerId)||null;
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
    const port=getAgent(req.params.agentId).management;
    if(!port.canEditAccount?.(req.params.providerId,req.body))
      return reply.code(409).send({error:'API 配置由上游管理'});
    try{return {state:await getAgent(req.params.agentId).management.deleteProvider(req.params.providerId,req.user!.id)};}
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
    if(!session||!canAccessAgentSession(req.user!.id,session))return reply.code(404).send({error:'Session not found'});
    if(!requirePermission(req,reply,'agent_api','read'))return;
    if(req.query.refresh!==undefined&&req.query.refresh!=='true')return reply.code(400).send({error:'Invalid refresh flag'});
    const adapter=agentForSession(session),context=sessionAgentContext(session,{actorUserId:req.user!.id,force:req.query.refresh==='true'});
    if(!context.nativeId)return reply.code(409).send({code:'unbound',error:'当前会话尚未绑定原生会话'});
    if(!adapter.descriptor.capabilities.contextBreakdown||!adapter.telemetry.contextBreakdown)
      return reply.code(409).send({code:'unsupported',error:'当前会话不支持上下文分类统计'});
    reply.header('Cache-Control','private, no-store');
    try{
      const result=await adapter.telemetry.contextBreakdown(context);
      if(!canReturnSessionRead(req,session))return reply.code(404).send({error:'Session not found'});
      return {context:result};
    } catch(error) {
      if ((error as {statusCode?:number})?.statusCode===429)
        return reply.code(429).send({error:'上下文分析繁忙，请稍后重试'});
      return reply.code(503).send({error:'上下文分类读取失败，请稍后重试'});
    }
  });
  app.get<{Params:{id:string}}>('/sessions/:id/tab-usage',async(req,reply)=>{
    const session=getSession(req.params.id);
    if(!session||!canAccessAgentSession(req.user!.id,session)||!canUseSessionEnvironment(session,req.user!.id))
      return reply.code(404).send({error:'Session not found'});
    const usage=await queryTabUsage(session);
    if(!canReturnSessionRead(req,session))
      return reply.code(404).send({error:'Session not found'});
    return reply.header('Cache-Control','private, no-store').send({usage});
  });
  app.get<{Params:{id:string};Querystring:{refresh?:string}}>('/sessions/:id/controls',async(req,reply)=>{
    const session=getSession(req.params.id);
    if(!session||!canAccessAgentSession(req.user!.id,session))return reply.code(404).send({error:'Session not found'});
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
    const inventory = keyInventory();
    return reply.header('Cache-Control','private, no-store').send({...data,agent:adapter.descriptor,
      engine_targets:canEdit && canNew ? engineTargets(session,userId,'other',inventory) : [],
      ...(adapter.launch.supportsAccountTransfer && session.agent_environment_id && {account_target:{
        current:session.agent_environment_id,
        name:inventory.labels.get(session.agent_environment_id) ?? data.provider,
        environments:canEdit && canNew ? engineTargets(session,userId,'current',inventory)[0]?.environments ?? [] : [],
      }}),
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
          patch.expected_native_id===context.nativeId&&patch.expected_environment_id===(sessionBindingId(current))));
    };
    const notify=()=>broadcastEphemeral({type:'session.controls',session_id:id,project_id:session.project_id??undefined});
    if(updatingControls.has(id))return reply.code(409).send({error:'此 agent 正在更新设置，请重新读取后再修改'});
    updatingControls.add(id);
    try {
      if(!stillCurrent())return reply.code(409).send({error:'agent 已切换对话、账号或运行状态，请重新读取'});
      if(req.body===null){
        saveModelPreference(userId,id,null);
        void adapter.lifecycle.warmFresh?.(context,'settings').catch(()=>{});
        notify();
        return {ok:true,pending:null};
      }
      const data=await adapter.controls.read(context);
      if(patch?.execution.reasoning_effort && data.models.some(model =>
        model.model === (patch.execution.model_id ?? data.model) && !model.efforts.length))
        return reply.code(422).send({error:'该模型不支持修改推理强度'});
      const merged=patch?mergeExecutionSettings(data,capabilities,patch.execution,readModelPreference(userId,id)):req.body;
      const value=await adapter.controls.validate(context,merged);
      if(value.provider && value.provider!==data.provider) adapter.controls.assertProviderUse?.(value.provider,userId);
      if(value.provider&&(data.provider||patch)&&value.provider!==data.provider)return reply.code(409).send({error:'目标模型不属于当前 Provider'});
      if(!stillCurrent())return reply.code(409).send({error:'agent 已切换对话、账号或运行状态，请重新读取'});
      if(!data.loaded&&!data.supports_model_recovery)return reply.code(409).send({error:'当前 Agent 尚不支持保存恢复模型，请先恢复会话'});
      const settingAction=beginSessionAction(context,value.service_tier!==undefined&&value.model===data.model?'speed':'model',{
        dimensions:{model:value.model,speed:value.service_tier??null,environment:session.agent_environment_id??null,account:null},
      });
      if(!data.loaded){
        saveModelPreference(userId,id,value);
        void adapter.lifecycle.warmFresh?.(context,'settings').catch(()=>{});
        notify();
        return {ok:true,pending:value,pending_status:'saved'};
      }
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
    try{
      await adapter.input.cancelQueued(context,req.params.client);
      if(!session.project_id)cancelChannelSubmission(session.id,context.nativeId,req.params.client);
      cancel('accepted');
      return {ok:true};
    }
    catch(error){cancel('unknown');return reply.code(409).send({error:error instanceof Error?error.message:'取消排队失败，请刷新队列'});}
  });

  app.post<{Params:{id:string};Body:{input?:unknown;attachments?:unknown;batch?:unknown}}>('/sessions/:id/input-check',async(req,reply)=>{
    const session=getSession(req.params.id);if(!session||!canAccessAgentSession(req.user!.id,session))return reply.code(404).send({error:'Session not found'});
    if(session.parent_session_id)return reply.code(403).send({error:CHILD_AGENT_INPUT_ERROR});
    if(!requirePermission(req,reply,'agent_api','write'))return;
    if(typeof req.body?.input!=='string'||Buffer.byteLength(req.body.input)>MAX_INPUT_BYTES)return reply.code(400).send({error:'Invalid input'});
    try{const attachments=await validateConversationAttachments(session.id,req.body.attachments);validateBatch(req.body.batch,req.body.input,attachments);return reply.header('Cache-Control','private, no-store').send(await inspectSendGuard(session,req.user!.id,{input:req.body.input,attachments,batch:req.body.batch??null},undefined,isBrowserInput(req)));}
    catch(error){return reply.code(400).send({error:error instanceof Error?error.message:'发送检查失败'});}
  });

  app.post<{Params:{id:string};Body:{input?:unknown;source?:unknown;client_id?:unknown;expected_native_id?:unknown;expected_environment_id?:unknown;attachments?:unknown;batch?:unknown;guard_token?:unknown;after_current_turn?:unknown}}>('/sessions/:id/input', async (req, reply) => {
    const {id} = req.params;
    const receivedAt = performance.now() - reply.elapsedTime;
    const timing: Record<string, number> = {};
    let directProtocol: string | undefined;
    const initial=getSession(id);
    if (!initial||!canAccessAgentSession(req.user!.id,initial)) return reply.code(404).send({error:'Session not found'});
    const clientId=req.body?.client_id;
    const delivery=agentDocsHandoff(id,req.user!.id,clientId);
    const handoff=delivery?.paired ? undefined : delivery;
    if(initial.parent_session_id&&!handoff)return reply.code(403).send({error:CHILD_AGENT_INPUT_ERROR,submission:'rejected'});
    const input = req.body?.input;
    if (typeof input !== 'string' || (!input.trim() && !(Array.isArray(req.body?.attachments) && req.body.attachments.length)) || Buffer.byteLength(input) > MAX_INPUT_BYTES) return reply.code(400).send({error:'input must be text of at most 64 KiB, with text or at least one attachment'});
    const afterCurrentTurn=req.body?.after_current_turn===true;
    if(handoff && req.body?.after_current_turn!==undefined)
      return reply.code(400).send({error:'Agent handoffs require immediate delivery',submission:'rejected'});
    if((req.body?.after_current_turn!==undefined && typeof req.body.after_current_turn!=='boolean')
      ||(afterCurrentTurn&&req.body?.source!=='conversation'))
      return reply.code(400).send({error:'after_current_turn requires conversation source',submission:'rejected'});
    const expectedNative=req.body?.expected_native_id,expectedEnvironment=req.body?.expected_environment_id;
    if(expectedEnvironment!==undefined&&(typeof expectedEnvironment!=='string'||!expectedEnvironment||expectedEnvironment.length>2048))return reply.code(400).send({error:'Invalid expected_environment_id',submission:'rejected'});
    if(typeof expectedEnvironment==='string'&&sessionBindingId(initial)!==expectedEnvironment)return reply.code(409).send({error:'agent 已更换账号，请引用最新通知',submission:'rejected'});
    if(expectedNative!==undefined&&(typeof expectedNative!=='string'||!expectedNative||expectedNative.length>2048))return reply.code(400).send({error:'Invalid expected_native_id',submission:'rejected'});
    if(typeof expectedNative==='string'&&nativeConversationId(initial)!==expectedNative)return reply.code(409).send({error:'agent 已更换对话，请引用最新通知',submission:'rejected'});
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
    const browserInput=!delivery&&isBrowserInput(req);
    const guardOptions={browserInput:browserInput&&!afterCurrentTurn};
    if(target&&guarded){
      const checkAt = performance.now();
      const check=await checkSendGuardSubmission(target,req.user!.id,guardPayload,guardToken,guardOptions);
      timing.guardMs = performance.now() - checkAt;
      if(check)
        return reply.code(409).send({error:check.required_action?'当前会话命中发送保护自动规则，处理后才能发送':'请确认当前会话上下文用量后再发送',submission:'rejected',send_guard:check});
    }
    if(req.body?.source==='conversation'&&attachments.length&&target&&!agentForSession(target).descriptor.capabilities.attachments)return reply.code(409).send({error:'此 Agent 不支持附件',submission:'rejected'});
    // A bound conversation can receive native input after a browser disconnect.
    const nativeCandidate=req.body?.source==='conversation'&&!!target&&!!nativeConversationId(target);
    if(!nativeCandidate&&!await attachExistingSession(id))return reply.code(409).send({error:'会话连接尚未就绪，请重新连接；进程已退出时需恢复会话。',submission:'rejected'});
    const current=getSession(id);
    if((typeof expectedNative==='string'&&(!current||nativeConversationId(current)!==expectedNative))||(typeof expectedEnvironment==='string'&&(!current||sessionBindingId(current)!==expectedEnvironment)))return reply.code(409).send({error:'agent 已更换对话或账号，请引用最新通知',submission:'rejected'});
    const report = isChannelReportInput(clientId);
    if(!report&&current&&nativeConversationId(current))retries.cancel(id,nativeConversationId(current)!,'new_input');
    const preparedInput=formatConversationInput(input,attachments,true);
    const attachmentClientId=typeof clientId==='string'?clientId:randomUUID();
    let notificationBoundary:ReturnType<typeof notificationInputBoundary>=[];
    try{if(target)notificationBoundary=notificationInputBoundary(target,req.user!.id);}catch{req.log.warn({session_id:id},'Could not read notification input boundary');}
    // Serialize only the brief paste/Enter pair, never the agent's execution.
    // A second caller must not paste its text before the first caller's Enter.
    let recordInput: ReturnType<typeof beginSessionAction> | undefined;
    let switchedAccount=false;
    let switchedNativeId:string|null=null;
    const queuedAt = performance.now();
    timing.preflightMs = queuedAt - receivedAt;
    const submission = withConversationInput(id, async () => {
      timing.queueMs = performance.now() - queuedAt;
      let session=getSession(id);
      if(session?.parent_session_id&&!handoff)throw new AgentSubmissionError(CHILD_AGENT_INPUT_ERROR,'rejected');
      if(typeof expectedEnvironment==='string'&&(!session||sessionBindingId(session)!==expectedEnvironment))throw Object.assign(Error('agent 已更换账号，请引用最新通知'),{submission:'rejected'});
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
          const reason=quotaHandoffFailureMessage(error,trigger) ??
            (error instanceof Error&&!(error instanceof RetrySuperseded)?error.message:'会话已变化，无法自动换号');
          throw new AgentSubmissionError(reason+'，消息尚未发送','rejected');
        }
      };
      if(session&&guarded){
        const checkAt = performance.now();
        const check=await checkSendGuardSubmission(session,req.user!.id,guardPayload,guardToken,{...guardOptions,queued:true});
        timing.queuedGuardMs = performance.now() - checkAt;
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
          const prepareAt = performance.now();
          const adapter=agentForSession(bound),context=sessionAgentContext(bound,{
            actorUserId:req.user!.id, inputTiming: { requestId: req.id, receivedAt },
          });
          if(afterCurrentTurn&&!adapter.input.supportsFollowUp)
            throw new AgentSubmissionError('目标 Agent 未提供排队接口','rejected');
          if(handoff&&!adapter.input.supportsImmediate&&!adapter.input.supportsIdleHandoff)
            throw new AgentSubmissionError('目标 Agent 不支持即时协作消息','rejected');
          if(report)await assertChannelReportReady(bound);
          if(parts)rememberBatch(id,clientId as string,parts);
          if(files.length)rememberConversationAttachments(id,attachmentClientId,text,files,true);
          if(typeof clientId==='string'){
            const raw=nativeConversationInput(text,files)[0].text,visible=conversationQuestionReply(raw)?.text??raw;
            await rememberConversationInput(id,{...bound,cli_type:sessionAgentId(bound),codex_session_id:bound.codex_session_id||null,claude_session_id:bound.claude_session_id||null,project_path:context.projectPath||null},clientId,visible).catch(()=>{});
          }
          const identity=typeof clientId==='string'?clientId:!bound.project_id||files.length||switchedAccount||adapter.statistics.facts?.inputAttribution?attachmentClientId:undefined;
          if(switchedAccount)rememberInputHandoffAccounts(id,nativeConversationId(bound)!,identity!,visitedAccounts);
          const message_id=identity?adapter.input.messageId?.(identity):undefined;
          timing.prepareMs = performance.now() - prepareAt;
          recordInput=beginSessionAction(context,'input',{message_id,client_id:identity});
          if(handoff){
            if(!handoffSourceRecorded){
              rememberInputSource(id,handoff.clientId,{kind:'agent_handoff',label:handoff.label});
              handoffSourceRecorded=true;
            }
            if(message_id)bindInputSourceMessage(id,handoff.clientId,message_id);
          }
          // Only server-side delivery context can authorize a project handoff.
          // Channel tabs have no owned source project. Never infer trust from text or client IDs.
          const projectAutomation = adapter.input.supportsProjectAutomation && bound.project_id && delivery &&
            (delivery.paired || (delivery.projectSourceId && getDb().prepare(`
              SELECT 1 FROM sessions s JOIN projects p ON p.id=s.project_id
              WHERE s.id=? AND s.created_by_user_id=? AND p.owner_id=? AND s.private_knowledge_state IS NOT 'isolated'
            `).get(delivery.projectSourceId,req.user!.id,req.user!.id)))
            ? {userId:req.user!.id,projectId:bound.project_id} : undefined;
          const directBrowser = browserInput && !report && !afterCurrentTurn &&
            (bound.project_id || (guarded && !batch && !switchedAccount)) && adapter.input.browserInput && isBrowserInput(req)
            ? adapter.input.browserInput(context) : undefined;
          const channelReceipt = identity && !handoff ? recordChannelSubmission(bound, identity, input,
            {userInput:!bound.project_id && !!browserInput,webOnly:!!directBrowser}) : undefined;
          let native;
          try {
            const submitAt = performance.now();
            timing.beforeAdapterMs = submitAt - receivedAt;
            native=await adapter.input.submit(context,text,identity,files,
              projectAutomation ? {projectAutomation,immediate:true} :
              handoff ? {immediate:true} : afterCurrentTurn ? {afterCurrentTurn} : directBrowser ? {directBrowser} : undefined);
            timing.adapterMs = performance.now() - submitAt;
            directProtocol = context.inputTiming?.directProtocol;
            if (context.inputTiming?.toolsMs != null) timing.toolsMs = context.inputTiming.toolsMs;
            if (context.inputTiming?.providerMs != null) timing.providerMs = context.inputTiming.providerMs;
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
      throw new AgentSubmissionError('托管引擎未接受输入，消息未发送','rejected');
    });
    try {
      const status=await submission;
      recordInput?.(status==='queued'?'requested':'accepted');
      try{if(target&&notificationBoundary.length)settleNotificationsForInput(target,req.user!.id,notificationBoundary);}catch{req.log.warn({session_id:id},'Could not settle notifications after accepted input');}
      timing.totalMs = performance.now() - receivedAt;
      for (const key in timing) timing[key] = Math.round(timing[key] * 1000) / 1000;
      req.log.info({ ...timing, status, directProtocol }, 'Agent input timing');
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
     GET /sessions/:id/state — Current session state
     ---------------------------------------------------------------- */
  app.get<{
    Params: { id: string };
  }>('/sessions/:id/state', async (req, reply) => {
    const { id } = req.params;

    if (!canAccessAgentSession(req.user!.id, id)) {
      return reply.status(404).send({ error: 'Session not found or not running' });
    }
    const session=getSession(id);
    if(!session || !['running','detached'].includes(session.status))return reply.code(404).send({error:'Session not found or not running'});
    const runtime=personalQuestionRuntime(await readAgentRuntime(session,true),req.user!.id);
    const choices=runtime.pending_questions?.[0]?.questions[0]?.options ?? null;
    return {sessionId:id,processState:runtime.state==='running'?'busy':runtime.state,
      lastActivity:runtime.last_activity_at?Date.parse(runtime.last_activity_at):null,
      promptType:choices?.length?'choice':runtime.state==='waiting_for_input'?'confirmation':null,choices};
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
    if (req.user.id===session.created_by_user_id && !managedTabTransport(req) && !req.apiKeyGrants)
      warmConversationSearch(session,presentConversationMessages);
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
        if((!adapter.lifecycle.warmFresh&&!adapter.lifecycle.warmInput)||frame.native_id!==nativeId||performance.now()-lastInterest<5000||
           req.apiKeyGrants||managedTabTransport(req)||!req.user||req.user.id!==session.created_by_user_id)return;
        lastInterest=performance.now();
        const ownerId = req.user.id;
        const authorizedSession = () => {
          const user = requestSessionUser(req);
          if (socket.readyState !== 1 || user?.id !== ownerId || user.role !== 'admin' ||
              !getDb().prepare("SELECT 1 FROM auth_sessions WHERE token=? AND session_kind='browser' AND user_id=?")
                .get(readSessionCookie(req), ownerId) || !userHasPermission(ownerId, 'agent_api', 'write') ||
              !userCanAccessSession(ownerId, id, 'write')) return;
          const current = getSession(id);
          if (!current || current.created_by_user_id !== ownerId || current.parent_session_id || current.mode !== 'session' ||
              current.private_knowledge_state === 'isolated' || sessionAgentHost(current, adapter) !== 'managed' ||
              !['running', 'detached'].includes(current.status) || !canAccessAgentSession(ownerId, current) ||
              !canUseSessionEnvironment(current, ownerId) || nativeConversationId(current) !== nativeId ||
              session.agent_environment_id !== current.agent_environment_id || current.project_id !== session.project_id ||
              agentForSession(current) !== adapter) return;
          return current;
        };
        const current = authorizedSession();
        if (!current) return;
        const interest = sessionAgentContext(current, {actorUserId:ownerId});
        void adapter.lifecycle.warmInput?.(interest, () => !!authorizedSession()).catch(() => {});
        // Only an outstanding probe on this exact reservation can be joined.
        adapter.lifecycle.probeFresh?.(interest);
        void adapter.lifecycle.warmFresh?.(interest,'active').catch(()=>{});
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
    const binding = {...session,cli_type:sessionAgentId(session),project_path:workspace};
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
      interaction:null});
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
    if (!session || !canAccessAgentSession(req.user!.id, session)) return reply.code(404).send({ error: 'Session not found' });
    const { expected_native_id: expected, draft_bytes: size } = req.query;
    if (!expected || typeof expected !== 'string' || expected.length > 2048 ||
      typeof size !== 'string' || !/^\d{1,5}$/.test(size) || Number(size) > MAX_INPUT_BYTES) {
      return reply.code(400).send({ error: '无效的原生会话标识或草稿字节数' });
    }
    const native = nativeConversationId(session);
    if (!native || native !== expected) return reply.code(409).send({ error: '原生会话已变化，请重新读取' });
    const context = sessionAgentContext(session);
    if(req.user!.role==='admin' && session.created_by_user_id===req.user!.id && !req.apiKeyGrants &&
       userHasPermission(req.user!.id,'agent_api','write'))agentForSession(session).lifecycle.probeFresh?.(context);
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
      if (!current || !canAccessAgentSession(req.user!.id, current)) return reply.code(404).send({ error: 'Session not found' });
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
    const session = getSession(req.params.id);
    if (!session || !canAccessAgentSession(req.user!.id,session)) return reply.status(404).send({error: 'Session not found'});
    const project = session.project_id ? getDb().prepare('SELECT path FROM projects WHERE id=?').get(session.project_id) as {path: string} | undefined : undefined;
    const messages = await loadRecentAgentMessages({...session,cli_type: sessionAgentId(session), codex_session_id: session.codex_session_id || null,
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
      ...session,cli_type: sessionAgentId(session),
      codex_session_id: session.codex_session_id || null,
      claude_session_id: session.claude_session_id || null,
      project_path: project?.path || null,
    }, 1);
    if(!canReturnSessionRead(req,session))return reply.status(404).send({error:'Session not found'});
    return { turns };
  });

};

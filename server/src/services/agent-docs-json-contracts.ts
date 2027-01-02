// JSON inputs that are not already declared by getAgentApiContract.
// Every no-argument action is explicit. A new route must declare its arguments.
type Location = 'query' | 'body' | 'path_params';
type Field = {in: Location; type: string; required: boolean};
type Fields = Record<string,Field>;
const query = (type='string', required=false): Field => ({in:'query',type,required});
const body = (type='string', required=false): Field => ({in:'body',type,required});
const pathParam: Field = {in:'path_params',type:'string',required:true};

const walletFields = ['status', 'rateLimits', 'amount', 'currency', 'mode', 'todayActualCost', 'todayRequests', 'totalActualCost', 'keyName', 'groupName', 'accountName', 'planName', 'expiresAt', 'valid', 'todayInputTokens', 'todayOutputTokens', 'todayCacheReadTokens', 'totalInputTokens', 'totalOutputTokens', 'totalCacheReadTokens', 'rpm', 'tpm', 'upstreamStatus', 'todayTokens', 'totalTokens', 'totalRequests', 'quotaLimit', 'quotaUsed', 'concurrency', 'upstreamRate', 'origin', 'checkedAt',
  'error', 'averageDurationMs', 'todayCost', 'totalCost', 'todayCacheWriteTokens', 'totalCacheWriteTokens',
  'dailyUsage', 'modelStats', 'grantedBalance', 'toppedUpBalance', 'groupRate', 'groupDescription', 'resolvedRate', 'peakRateEnabled', 'peakMultiplier', 'peakStart', 'peakEnd', 'timeZone', 'rateObservedAt'];

// These are supported result keys, not a promise that optional fields are
// present on every variant. A missing input block uses the rich route schema.
const shapes: Readonly<Record<string, {input?:Fields; fields:string[]}>> = {
  'GET /api/admin/monitor': {
    input: {details:query()},
    fields: ['generated_at', 'login_session_policy', 'server_resources', 'active_users', 'active_sessions', 'memory_sampled_sessions', 'total_memory_bytes', 'users'],
  },
  'DELETE /api/admin/monitor/users/:userId/projects/:projectId/tabs/:sessionId': {
    input: {},
    fields: ['ok', 'session_continues'],
  },
  'PATCH /api/admin/monitor/users/:userId/projects/:projectId/tabs/:sessionId': {
    input: {name: body('string',true)},
    fields: ['ok', 'tab'],
  },
  'GET /api/admin/resource-breakdown': {
    input: {kind: query('cpu|memory|disk',true), path: query(), refresh: query('boolean'), progressive: query('boolean')},
    fields: ['rows', 'partial', 'scanning', 'mount', 'path', 'sampled_at', 'kind', 'cached', 'cpu_method'],
  },
  'GET /api/admin/server-resources': {
    input: {},
    fields: ['server_resources'],
  },
  'GET /api/agent-management/customer-keys': {input:{},fields:['accounts','keys','internal_keys','internal_usage','local_only','network']},
  'GET /api/agent-management/customer-keys/:id/calls': {input:{id:pathParam,view:query(),before:query('number'),limit:query('number')},fields:['calls','next_cursor','can_view_content']},
  'GET /api/agent-management/customer-keys/:id/calls/:call': {input:{id:pathParam,call:pathParam},fields:['request','incoming','forwarded','response','truncated']},
  'GET /api/agent-management/customer-keys/:id/clients': {input:{id:pathParam},fields:['clients','unattributed']},
  'PATCH /api/agent-management/customer-keys/:id': {input:{id:pathParam,forwarding:body('direct|sdk'),concurrency:body('number'),instances:body('number'),idle_seconds:body('number'),prewarm:body('boolean'),name:body(),models:body('string[]'),daily_limit:body('number|null'),daily_token_limit:body('number|null'),daily_usd_limit:body('number|null'),concurrency_limit:body('number'),expires_at:body('number')},fields:['ok']},
  'DELETE /api/agent-management/customer-keys/:id/record': {input:{id:pathParam},fields:['ok']},
  'DELETE /api/agent-management/customer-keys/:id': {input:{id:pathParam},fields:['ok']},
  'GET /api/agent-management': {
    input: {view:query('upstreams')},
    fields: ['agents','upstreams','apiEngines'],
  },
  'GET /api/agent-management/upstreams/insights': {input:{scope:query(),timeline:query(),interactive:query(),provider:query(),breakdowns:query(),origin:query(),multi:query(),group:query(),account:query(),from:query('number'),until:query('number'),interval:query(),key:query(),upstream:query(),model:query(),engine:query(),session:query(),project:query(),agent:query(),user:query(),effort:query(),turn:query(),status:query(),context:query(),cacheState:query(),page:query('number'),limit:query('number')},fields:['choices','breakdowns','requestSeries','accessibleAgents','omittedRequests','unplaced','timeline','timezone','interval','summary','points','groups','names','moreGroups','truncated','settled','comparison','keys','options','rows','count','page','partial','limited']},
  'PUT /api/agent-management/upstreams': {
    input:{action:body('string',true),id:body(),name:body(),baseUrl:body(),upstreamId:body(),
      group:body(),account:body(),apiKey:body(),enabled:body('boolean'),initialize:body('string[]'),defaults:body('object'),fields:body('object')},
    fields:['upstreams','initialization','keyId'],
  },
  'POST /api/agent-management/upstreams/detect': {
    input:{upstreamId:body(),baseUrl:body(),providerId:body(),apiKey:body(),protocol:body(),probeModel:body()},
    fields:['protocol','models','error','code','modelIds'],
  },
  'GET /api/agent-management/:agentId': {
    input: {},
    fields: ['state'],
  },
  'PUT /api/agent-management/:agentId': {
    input: {defaults: body('object')},
    fields: ['state'],
  },
  'POST /api/agent-management/:agentId/action': {
    input: {action: body('string',true)},
    fields: ['state'],
  },
  'POST /api/agent-management/:agentId/detect-models': {
    input: {refresh: body('boolean'), all: body('boolean'), providerId: body()},
    fields: ['models'],
  },
  'PUT /api/agent-management/:agentId/environment': {
    input: {values: body('object'), clear: body('string[]'), restart: body('boolean')},
    fields: ['environment'],
  },
  'GET /api/agent-management/:agentId/model-configs': {
    input: {},
    fields: ['models'],
  },
  'PUT /api/agent-management/:agentId/model-configs': {
    input: {models: body('array',true)},
    fields: ['models'],
  },
  'DELETE /api/agent-management/:agentId/providers/:providerId': {
    input: {},
    fields: ['state'],
  },
  'GET /api/agent-management/:agentId/providers/:providerId': {
    input: {},
    fields: ['provider'],
  },
  'PUT /api/agent-management/:agentId/providers/:providerId': {
    input: {name: body(), fields: body('object')},
    fields: ['state'],
  },
  'POST /api/agent-management/:agentId/providers/:providerId/action': {
    input: {action: body('string',true)},
    fields: ['state'],
  },
  'PUT /api/agent-management/:agentId/selected-models': {
    input: {models: body('array'), defaultModel: body(), restart: body('boolean')},
    fields: ['environment'],
  },
  'GET /api/agent-management/model-catalog': {
    input: {},
    fields: ['models','sources'],
  },
  'POST /api/agent-management/model-catalog/refresh': {
    input: {},
    fields: ['sources'],
  },
  'GET /api/agent-quota/:agent': {
    input: {refresh: query('boolean')},
    fields: ['quota', 'reason', 'message'],
  },
  'GET /api/agent/capabilities': {
    fields: ['agents', 'name', 'version', 'updatedAt', 'scope', 'description', 'authentication', 'authorization', 'critical', 'quickstart', 'stateMachine', 'promptTypes', 'endpoints', 'tips', 'operationalGuidance'],
  },
  'GET /api/ai-sources': {
    input: {refresh: query('boolean')},
    fields: ['clients'],
  },
  'GET /api/auth/api-keys': {
    input: {},
    fields: ['keys'],
  },
  'DELETE /api/auth/api-keys/:id': {
    input: {},
    fields: ['ok'],
  },
  'GET /api/auth/me': {
    input: {},
    fields: ['user'],
  },
  'GET /api/auth/status': {
    input: {},
    fields: ['needsSetup', 'authenticated', 'user'],
  },
  'GET /api/browse': {
    input: {path: query()},
    fields: ['path', 'parent', 'folderName', 'dirs'],
  },
  'GET /api/claude/environments': {
    input: {},
    fields: ['current', 'environments'],
  },
  'GET /api/claude/environments/:id/balance': {
    fields: [...walletFields, 'lastSuccessAt', 'stale'],
  },
  'GET /api/claude/environments/:id/insights': {
    fields: ['usage'],
  },
  'GET /api/codex/balance-groups/:group/insights': {
    fields: ['sources', 'usage'],
  },
  'GET /api/codex/environments': {
    input: {management: query('boolean')},
    fields: ['environments', 'users'],
  },
  'POST /api/codex/environments': {
    input: {name: body('string',true), enabled: body('boolean'), allowed_user_ids: body('string[]'), connection: body('object')},
    fields: ['environment'],
  },
  'DELETE /api/codex/environments/:id': {
    input: {},
    fields: ['ok'],
  },
  'PUT /api/codex/environments/:id': {
    input: {name: body('string',true), enabled: body('boolean'), allowed_user_ids: body('string[]'), connection: body('object')},
    fields: ['environment'],
  },
  'GET /api/codex/environments/:id/balance': {
    fields: ['auth_mode', 'providerId', 'groupKey', ...walletFields],
  },
  'POST /api/codex/environments/:id/close-tabs': {
    input: {session_ids: body('string[]',true),delete_own_history:body('boolean')},
    fields: ['results'],
  },
  'GET /api/codex/environments/:id/details': {
    input: {refresh:query('boolean')},
    fields: ['details'],
  },
  'GET /api/codex/environments/:id/grok-allowance': {
    input: {},
    fields: ['allowance'],
  },
  'GET /api/codex/environments/:id/insights': {
    fields: ['sources', 'usage', 'rebuild'],
  },
  'POST /api/codex/environments/:id/insights/rebuild': {
    input: {background: query('boolean')},
    fields: ['ok', 'rebuild'],
  },
  'POST /api/codex/environments/:id/preflight': {
    input: {project_id: body()},
    fields: ['ok', 'checks'],
  },
  'GET /api/codex/environments/:id/quota': {
    input: {},
    fields: ['quota', 'reason', 'message'],
  },
  'GET /api/codex/environments/:id/reset-credits': {
    fields: ['usageCredits', 'resets', 'account', 'windows', 'checked_at', 'stale', 'pending', 'error'],
  },
  'GET /api/codex/environments/:id/usage': {
    input: {},
    fields: ['tabs', 'busy', 'verified'],
  },
  'POST /api/codex/environments/check-connection': {
    input: {username: body('string',true), port: body('integer'), authMethod: body('key|password'), password: body(), identityFile: body(), codexHome: body(), codexCommand: body(), environment_id: body(), project_id: body()},
    fields: ['ok', 'models', 'checks'],
  },
  'GET /api/context': {
    input: {},
    fields: ['active', 'summary', 'count', 'sessions'],
  },
  'POST /api/diagrams/render': {
    fields: ['theme', 'container_width', 'scale', 'expires_at', 'items'],
  },
  'GET /api/events': {
    input: {session_id: query(), project_id: query(), project_path: query(), type: query(), limit: query('integer'), since: query()},
    fields: ['events'],
  },
  'GET /api/files': {
    input: {path: query('string',true), project_id: query(), showHidden: query('boolean')},
    fields: ['path', 'files'],
  },
  'GET /api/files/artifacts': {
    input: {session_id: query('string',true), directory: query(), offset: query('integer')},
    fields: ['files', 'directories', 'next_offset'],
  },
  'POST /api/files/copy': {
    input: {project_id: query(), src: body('string',true), dest_dir: body('string',true)},
    fields: ['ok', 'path'],
  },
  'POST /api/files/delete': {
    input: {project_id: query(), path: body('string',true)},
    fields: ['ok'],
  },
  'POST /api/files/diff': {
    input: {project_id: query(), pathA: body('string',true), pathB: body('string',true)},
    fields: ['diff'],
  },
  'POST /api/files/directory': {
    input: {project_id: query(), path: body('string',true)},
    fields: ['ok', 'created'],
  },
  'POST /api/files/move': {
    input: {project_id: query(), src: body('string',true), dest_dir: body(), new_name: body()},
    fields: ['ok', 'path'],
  },
  'GET /api/files/read': {
    input: {path: query('string',true), project_id: query(), line: query('integer')},
    fields: ['content', 'previewType', 'path', 'extension', 'size', 'version', 'lineWindow'],
  },
  'GET /api/files/stat': {
    input: {path: query('string',true), project_id: query()},
    fields: ['path', 'type', 'version'],
  },
  'POST /api/files/upload-directory': {
    fields: ['ok', 'path'],
  },
  'GET /api/git/branches': {
    input: {path: query('string',true)},
    fields: ['branches', 'current'],
  },
  'POST /api/git/checkout': {
    input: {path: body('string',true), branch: body('string',true), isRemote: body('boolean')},
    fields: ['ok'],
  },
  'POST /api/git/commit': {
    input: {path: body('string',true), message: body('string',true)},
    fields: ['ok', 'output'],
  },
  'POST /api/git/create-repo': {
    input: {path: body('string',true), name: body(), owner: body(), private: body('boolean'), defaultBranch: body()},
    fields: ['ok', 'output'],
  },
  'GET /api/git/diff': {
    input: {path: query('string',true), file: query(), staged: query('boolean'), ignoreWhitespace: query('boolean'), fullFile: query('boolean')},
    fields: ['diff'],
  },
  'POST /api/git/discard': {
    input: {path: body('string',true), files: body('string[]',true)},
    fields: ['ok'],
  },
  'POST /api/git/fetch': {
    input: {path: body('string',true)},
    fields: ['ok', 'output'],
  },
  'GET /api/git/gh-accounts': {
    input: {},
    fields: ['accounts'],
  },
  'PUT /api/git/index': {
    input: {path: body('string',true), files: body('string[]',true), staged: body('boolean',true)},
    fields: ['ok', 'staged'],
  },
  'GET /api/git/log': {
    input: {path: query('string',true), limit: query('integer')},
    fields: ['commits'],
  },
  'POST /api/git/pull': {
    input: {path: body('string',true)},
    fields: ['ok', 'output'],
  },
  'POST /api/git/push': {
    input: {path: body('string',true)},
    fields: ['ok', 'output'],
  },
  'GET /api/git/show': {
    input: {path: query('string',true), hash: query('string',true), ignoreWhitespace: query('boolean'), fullFile: query('boolean')},
    fields: ['files', 'diff'],
  },
  'GET /api/git/status': {
    input: {path: query('string',true)},
    fields: ['branch', 'ahead', 'behind', 'files', 'remoteUrl'],
  },
  'POST /api/hooks/events': {
    input: {path: body('string',true), action: body('install|uninstall',true)},
    fields: ['ok', 'installed'],
  },
  'GET /api/hooks/events-status': {
    input: {path: query('string',true)},
    fields: ['installed'],
  },
  'GET /api/integrations/agent-docs': {
    input: {file: query()},
    fields: ['content', 'file_path', 'file', 'root', 'files', 'agent_read_count', 'download'],
  },
  'GET /api/knowledge/workspace': {
    input:{project_ids:query('string',true),scope:query('project|private-project',true),view:query('memory|skill|dreams|drafts',true)},fields:['projects'],
  },
  'GET /api/skills/workspace': {
    input:{project_ids:query('string',true)},fields:['projects','global'],
  },
  'GET /api/knowledge': {
    input: {scope: query(), project_id: query(), kind: query(), q: query(), preview: query('1'), offset: query('integer'), limit: query('integer')},
    fields: ['items', 'can_write', 'can_recover_drafts', 'can_promote', 'can_purge_memory'],
  },
  'GET /api/knowledge/drafts': {
    input: {scope: query(), project_id: query()},
    fields: ['drafts'],
  },
  'GET /api/knowledge/drafts/:id': {
    input: {scope: query(), project_id: query()},
    fields: ['draft', 'before', 'after'],
  },
  'POST /api/knowledge/drafts/:id/save': {
    input: {scope: query(), project_id: query()},
    fields: ['item'],
  },
  'GET /api/knowledge/items/:kind/:id': {
    input: {scope: query(), project_id: query(), owner_id: query(), revision: query('integer')},
    fields: ['item', 'history', 'content', 'body_path'],
  },
  'POST /api/knowledge/promote': {
    input: {project_id: body('string',true), source_kind: body('memory|skill',true), source_id: body('string',true), source_revision: body('integer',true), change: body('object',true)},
    fields: ['item'],
  },
  'POST /api/knowledge/revisions': {
    input: {scope: query(), project_id: query(), request_id: body('string',true), kind: body('memory|skill',true), item_id: body('string',true), operation: body('write|archive|restore|purge',true), base_revision: body('integer',true), reason: body('string',true), message_id: body(), revision: body('integer'), title: body(), description: body(), keywords: body('string[]'), content: body(), preference_signal: body()},
    fields: ['id', 'deleted', 'item'],
  },
  'GET /api/knowledge/tabs/:tabId/changes': {
    input: {},
    fields: ['changes'],
  },
  'GET /api/knowledge/tabs/:tabId/changes/:scope/:kind/:id/:revision': {
    input: {},
    fields: ['marks', 'keywords', 'change', 'reason', 'is_current', 'after', 'body_path'],
  },
  'GET /api/notifications': {
    input: {filter: query('pending|unread|all'), project_id: query(), before: query('integer')},
    fields: ['monitoring_limited', 'notifications', 'has_more', 'unread', 'pending', 'through_id', 'unread_by_project', 'unread_by_session', 'preferences'],
  },
  'POST /api/notifications/dismiss': {
    input: {ids: body('integer[]'), through_id: body('integer'), project_id: body()},
    fields: ['ok'],
  },
  'GET /api/notifications/preferences': {
    input: {},
    fields: ['muted_project_ids'],
  },
  'PUT /api/notifications/preferences': {
    input: {muted_project_ids: body('string[]',true)},
    fields: ['ok'],
  },
  'POST /api/notifications/read': {
    input: {ids: body('integer[]'), through_id: body('integer'), project_id: body()},
    fields: ['ok'],
  },
  'POST /api/notifications/read-visible': {
    input: {session_id: body('string',true), native_id: body('string|null',true), message_ids: body('string[]',true), question_ids: body('string[]',true), program_run_ids: body('string[]')},
    fields: ['ok'],
  },
  'GET /api/platform-ai/channel-tabs': {
    input: {},
    fields: ['tabs'],
  },
  'GET /api/platform-ai/channels': {
    input: {channel_id: query()},
    fields: ['channels', 'bindings', 'senders', 'notification_targets'],
  },
  'GET /api/platform-ai/conversations': {
    input: {scope: query()},
    fields: ['conversations'],
  },
  'GET /api/platform-ai/conversations/:id': {
    input: {},
    fields: ['conversation', 'messages'],
  },
  'GET /api/platform-ai/deliveries': {
    input: {},
    fields: ['deliveries'],
  },
  'POST /api/platform-ai/notification-targets': {
    input: {channel_id: body('string',true), user_id: body('string',true)},
    fields: ['ok'],
  },
  'DELETE /api/platform-ai/notification-targets/:id': {
    input: {},
    fields: ['ok'],
  },
  'GET /api/platform-ai/project-notifications': {
    input: {scope: query('owned|accessible'), agents: query('boolean')},
    fields: ['agents', 'custom_rules', 'projects', 'recipients', 'rules', 'chats'],
  },
  'POST /api/platform-ai/project-notifications': {
    input: {project_id: body('string',true), recipient_id: body('string',true), enabled: body('boolean',true), on_complete: body('boolean',true), on_input: body('boolean',true)},
    fields: ['rule'],
  },
  'PUT /api/platform-ai/project-notifications': {
    input: {scope: body('project|agents',true), project_id: body('string',true), recipient_ids: body('string[]'), session_ids: body('string[]'), mode: body('inherit|custom|off'), policy: body('smart|always|alerts'), chats: body('browser only: {conversation_id,receive,reply,send}[]')},
    fields: ['ok'],
  },
  'DELETE /api/platform-ai/project-notifications/:id': {
    input: {},
    fields: ['ok'],
  },
  'PUT /api/platform-ai/project-notifications/:id': {
    input: {project_id: body('string',true), recipient_id: body('string',true), enabled: body('boolean',true), on_complete: body('boolean',true), on_input: body('boolean',true)},
    fields: ['rule'],
  },
  'GET /api/platform-ai/tasks': {
    input: {},
    fields: ['tasks'],
  },
  'GET /api/platform-ai/tools': {
    input: {},
    fields: ['catalog_version', 'endpoints'],
  },
  'GET /api/projects': {
    input: {},
    fields: ['projects', 'agents'],
  },
  'POST /api/projects': {
    input: {color: body()},
    fields: ['ok', 'project', 'snapshot_warning'],
  },
  'DELETE /api/projects/:id': {
    input: {},
    fields: ['ok', 'snapshot_warning'],
  },
  'GET /api/projects/:id': {
    input: {},
    fields: ['project'],
  },
  'PATCH /api/projects/:id': {
    input: {name: body(), description: body(), color: body()},
    fields: ['ok', 'project', 'snapshot_warning'],
  },
  'GET /api/projects/:id/access': {
    input: {},
    fields: ['access', 'clients', 'users'],
  },
  'DELETE /api/projects/:id/access/:userId': {
    input: {},
    fields: ['ok'],
  },
  'PUT /api/projects/:id/access/:userId': {
    fields: ['ok', 'access'],
  },
  'GET /api/prompt-enhancer/config': {
    input: {},
    fields: ['config'],
  },
  'PUT /api/prompt-enhancer/config': {
    input: {source: body('object'), enabled: body('boolean'), endpoint: body(), model: body(), mode: body(), context_rounds: body('integer'), timeout_ms: body('integer'), api_key: body(), clear_api_key: body('boolean')},
    fields: ['ok', 'config'],
  },
  'POST /api/prompt-enhancer/enhance': {
    fields: ['context', 'warnings', 'prompt'],
  },
  'POST /api/prompt-enhancer/models': {
    input: {endpoint: body(), api_key: body()},
    fields: ['models'],
  },
  'POST /api/prompt-enhancer/test': {
    input: {},
    fields: ['ok'],
  },
  'GET /api/rbac/assignable-roles': {
    input: {},
    fields: ['roles'],
  },
  'GET /api/rbac/me': {
    input: {},
    fields: ['features', 'feature_limits', 'permissions', 'roles', 'catalog'],
  },
  'GET /api/rbac/roles': {
    input: {},
    fields: ['roles', 'catalog', 'features'],
  },
  'POST /api/rbac/roles': {
    input: {name: body('string',true), description: body(), permissions: body('object',true), feature_limits: body('object')},
    fields: ['role'],
  },
  'DELETE /api/rbac/roles/:id': {
    input: {},
    fields: ['ok'],
  },
  'PUT /api/rbac/roles/:id': {
    input: {name: body('string',true), description: body(), permissions: body('object',true), feature_limits: body('object')},
    fields: ['role'],
  },
  'GET /api/rbac/users/:id/features': {
    input: {},
    fields: ['permissions', 'effective_limits', 'feature_limits', 'role_limits'],
  },
  'PUT /api/rbac/users/:id/features': {
    input: {feature_limits: body('object',true)},
    fields: ['permissions', 'feature_limits', 'role_limits', 'effective_limits'],
  },
  'PUT /api/rbac/users/:id/roles': {
    input: {role_ids: body('string[]',true)},
    fields: ['ok', 'role_ids'],
  },
  'GET /api/scheduled-tasks': {
    fields: ['tasks', 'next_offset'],
  },
  'POST /api/scheduled-tasks': {
    fields: ['ok', 'task'],
  },
  'DELETE /api/scheduled-tasks/:id': {
    input: {},
    fields: ['ok'],
  },
  'PATCH /api/scheduled-tasks/:id': {
    fields: ['ok', 'task'],
  },
  'POST /api/scheduled-tasks/:id/deliveries/:delivery/retry': {
    input: {},
    fields: ['ok'],
  },
  'POST /api/scheduled-tasks/:id/run': {
    fields: ['ok', 'run'],
  },
  'GET /api/scheduled-tasks/:id/logs/:runId': {
    fields: ['entries','first','next','more','reset','truncated'],
  },
  'GET /api/scheduled-tasks/:id/runs': {
    fields: ['next_before', 'runs'],
  },
  'POST /api/scheduled-tasks/:id/stop': {
    fields: ['ok'],
  },
  'GET /api/scheduled-tasks/agent-quota': {
    fields: ['quota', 'reason', 'message'],
  },
  'POST /api/scheduled-tasks/check': {
    fields: ['ok', 'times', 'checks'],
  },
  'GET /api/sessions/launch-models': {fields: ['models']},
  'GET /api/scheduled-tasks/codex-models': {
    fields: ['models'],
  },
  'GET /api/scheduled-tasks/program-results': {
    fields: ['messages', 'before'],
  },
  'GET /api/sessions': {
    fields: ['view', 'sessions'],
  },
  'POST /api/sessions/prepare': {fields:['ready','count']},
  'POST /api/sessions': {
    fields: ['ok', 'session'],
  },
  'DELETE /api/sessions/:id': {
    input: {close_tab: query('boolean')},
    fields: ['ok'],
  },
  'GET /api/sessions/:id': {
    input: {},
    fields: ['session'],
  },
  'GET /api/sessions/:id/access': {
    input: {},
    fields: ['grants', 'users', 'requires_review'],
  },
  'DELETE /api/sessions/:id/access/:userId': {
    input: {},
    fields: ['ok'],
  },
  'PUT /api/sessions/:id/access/:userId': {
    fields: ['ok', 'shared_session_id'],
  },
  'GET /api/sessions/:id/agent-messages': {
    input: {},
    fields: ['messages', 'available', 'native_title', 'display_name', 'tab_name', 'project_name', 'is_open_tab', 'session_id'],
  },
  'POST /api/sessions/:id/compact': {
    fields: ['ok', 'session'],
  },
  'GET /api/sessions/:id/completed-turn': {
    input: {},
    fields: ['turns'],
  },
  'GET /api/sessions/:id/context-breakdown': {
    input: {refresh: query('true')},
    fields: ['context'],
  },
  'GET /api/sessions/:id/controls': {
    input: {refresh: query('true')},
    fields: ['agent', 'engine_targets', 'account_target', 'engine_transfer', 'can_edit_features', 'pending', 'pending_status', 'can_edit', 'supports_model_recovery', 'supports_fresh_model', 'model_observed_at', 'model', 'effort', 'provider', 'cwd', 'cli_version', 'engine_version', 'installed_cli_version', 'git', 'state', 'permission', 'approval', 'service_tier', 'usage', 'limits', 'usage_observed_at', 'models', 'loaded', 'warning', 'native_id', 'checked_at'],
  },
  'PUT /api/sessions/:id/controls': {
    fields: ['ok', 'pending', 'pending_status', 'service_tier', 'provider', 'model', 'effort'],
  },
  'GET /api/sessions/:id/conversation': {
    fields: ['context_before', 'startup_context', 'interaction', 'artifact_directory', 'managed_knowledge_context', 'messages', 'session_id', 'session_status', 'session_active', 'native_id', 'runtime', 'can_recover_on_open', 'agent', 'agent_id', 'native_session_id', 'statistics', 'has_more', 'reset', 'available', 'generation', 'metadata', 'cache_drops'],
  },
  'GET /api/sessions/:id/conversation/brief': {
    fields: ['prefix'],
  },
  'GET /api/sessions/:id/conversation/metadata': {
    input: {event_before: query(), cache_before: query()},
    fields: ['metadata'],
  },
  'POST /api/sessions/:id/conversation/retry/cancel': {
    input: {},
    fields: ['ok'],
  },
  'POST /api/sessions/:id/conversation/stop': {
    fields: ['status'],
  },
  'GET /api/sessions/:id/conversation/usage-intervals': {
    fields: ['intervals'],
  },
  'GET /api/sessions/:id/conversation/usage-report': {
    fields: ['report'],
  },
  'POST /api/sessions/:id/engine/prepare': {fields:['ready']},
  'POST /api/sessions/:id/engine': {
    fields: ['ok', 'session', 'history_id', 'previous_conversation_deletion', 'warning'],
  },
  'GET /api/sessions/:id/engine-models': {
    fields: ['models'],
  },
  'POST /api/sessions/:id/environment': {
    fields: ['ok', 'session', 'history_id', 'previous_conversation_deletion', 'warning'],
  },
  'GET /api/sessions/:id/environments': {
    input: {},
    fields: ['current', 'environments', 'history_mode', 'preserve_settings'],
  },
  'GET /api/sessions/:id/environments/:environment/models': {
    input: {},
    fields: ['models', 'state', 'default_model', 'checked_at'],
  },
  'POST /api/sessions/:id/environments/:environment/preflight': {
    input: {model: body()},
    fields: ['ok', 'checks', 'models'],
  },
  'POST /api/sessions/:id/input': {
    fields: ['guard_action', 'native_id', 'id', 'status'],
  },
  'POST /api/sessions/:id/input-check': {
    input: {input: body('string',true), attachments: body('array'), batch: body('array')},
    fields: ['needs_confirmation', 'required_action', 'cache_miss_estimate', 'matched', 'enabled', 'context_tokens', 'context_window', 'context_percent', 'idle_minutes', 'last_completed_at', 'observed_at', 'native_id', 'checked_at', 'can_compact', 'can_new', 'token'],
  },
  'POST /api/sessions/:id/move-project': {
    fields: ['ok', 'session'],
  },
  'GET /api/sessions/:id/native-children': {
    fields: ['replies', 'children'],
  },
  'POST /api/sessions/:id/new-conversation': {
    fields: ['ok', 'session', 'send_guard'],
  },
  'POST /api/sessions/:id/questions/ignore': {
    input: {question_ids: body('string[]',true), ignored: body('boolean')},
    fields: ['ok', 'ignored_question_ids'],
  },
  'DELETE /api/sessions/:id/queue/:client': {
    input: {},
    fields: ['ok'],
  },
  'POST /api/sessions/:id/reconnect': {
    input: {},
    fields: ['ok', 'session'],
  },
  'DELETE /api/sessions/:id/record': {
    fields: ['ok', 'accepted'],
  },
  'POST /api/sessions/:id/reload': {
    fields: ['ok', 'session', 'scheduled', 'client_version'],
  },
  'POST /api/sessions/:id/resume': {
    fields: ['ok', 'session'],
  },
  'GET /api/sessions/:id/share-links': {
    input: {},
    fields: ['links', 'can_create', 'can_revoke', 'can_ask'],
  },
  'DELETE /api/sessions/:id/share-links/:linkId': {
    input: {},
    fields: ['ok'],
  },
  'GET /api/sessions/:id/state': {
    input: {},
    fields: ['sessionId', 'processState', 'lastActivity', 'promptType', 'choices', 'isPermission'],
  },
  'POST /api/sessions/:id/streaming/enable': {
    input: {},
    fields: ['ok', 'scheduled'],
  },
  'GET /api/sessions/:id/tab-usage': {
    input: {},
    fields: ['usage'],
  },
  'GET /api/sessions/claude-history': {
    input: {project_id: query(), project_path: query()},
    fields: ['projectId', 'sessions'],
  },
  'DELETE /api/sessions/claude-history/:uuid': {
    input: {project_id: query(), project_path: query()},
    fields: ['ok'],
  },
  'DELETE /api/sessions/records/ended': {
    input: {project_id: query('string',true)},
    fields: ['ok', 'deleted', 'failed'],
  },
  'POST /api/sessions/resume-claude': {
    input: {project_id: body(), project_path: body(), claude_session_id: body('string',true), title: body()},
    fields: ['ok', 'session'],
  },
  'GET /api/settings': {
    input: {},
    fields: ['settings', 'server_time'],
  },
  'PUT /api/settings': {
    input: {settings: body('object',true)},
    fields: ['ok', 'settings'],
  },
  'GET /api/settings/agent-programs/progress': {
    input: {},
    fields: ['jobs'],
  },
  'GET /api/settings/agent-programs': {
    input: {},
    fields: ['programs'],
  },
  'GET /api/settings/statusline': {
    input: {},
    fields: ['installed'],
  },
  'PUT /api/settings/statusline': {
    input: {installed: body('boolean',true)},
    fields: ['ok', 'installed'],
  },
  'GET /api/skills': {
    input: {project_id: query('string',true)},
    fields: ['groups'],
  },
  'POST /api/skills/:tool/:scope': {
    input: {project_id: body('string',true), name: body('string',true), description: body(), content: body()},
    fields: ['ok', 'tool', 'scope', 'dirName', 'path'],
  },
  'DELETE /api/skills/:tool/:scope/:name': {
    input: {project_id: query('string',true)},
    fields: ['ok'],
  },
  'GET /api/skills/library': {
    input: {},
    fields: ['skills'],
  },
  'DELETE /api/skills/library/personal/:id': {
    input: {},
    fields: ['ok'],
  },
  'POST /api/skills/marketplace/install': {
    input: {project_id: body('string',true), provider: body('string',true), slug: body('string',true), ownerHandle: body(), skillId: body()},
    fields: ['ok', 'skill'],
  },
  'GET /api/skills/marketplace/search': {
    input: {project_id: query('string',true), q: query()},
    fields: ['query', 'skills', 'providers'],
  },
  'GET /api/tasks': {
    fields: ['tasks', 'next_before'],
  },
  'POST /api/tasks': {
    fields: ['ok', 'task'],
  },
  'PATCH /api/tasks/:id': {
    fields: ['ok'],
  },
  'GET /api/update-command': {
    input: {},
    fields: ['command'],
  },
  'GET /api/user-state': {
    input: {},
    fields: ['state'],
  },
  'DELETE /api/user-state/:key': {
    input: {},
    fields: ['ok'],
  },
  'PUT /api/user-state/:key': {
    input: {value: body('json',true)},
    fields: ['ok'],
  },
  'GET /api/users': {
    input: {},
    fields: ['users'],
  },
  'POST /api/users': {
    input: {username: body('string',true), password: body('string',true), display_name: body(), role: body(), max_tabs: body('integer'), can_create_projects: body('boolean')},
    fields: ['user'],
  },
  'DELETE /api/users/:id': {
    input: {},
    fields: ['ok', 'closed_sessions'],
  },
  'PATCH /api/users/:id': {
    input: {role: body(), password: body(), disabled: body('boolean'), max_tabs: body('integer'), can_create_projects: body('boolean')},
    fields: ['user'],
  },
  'GET /api/users/:id/codex-environments': {
    input: {},
    fields: ['environments', 'administrator'],
  },
  'PUT /api/users/:id/codex-environments': {
    input: {entries: body('array',true)},
    fields: ['ok'],
  },
  'GET /api/version-check': {
    input: {channel: query()},
    fields: ['current', 'latest', 'name', 'url', 'prerelease', 'channel', 'updateAvailable', 'unavailable'],
  },
};

export function jsonOutput(id:string) {
  const shape=shapes[id];
  if (!shape?.fields.length) throw Error('Missing JSON output declaration for '+id);
  return {path:id.startsWith('GET ') ? 'data' : 'result.data', fields:shape.fields};
}

type Declared = Record<string,{type?:string;required?:boolean}>;
export function jsonInputs(id:string, paths:string[], request:unknown, schedule:unknown) {
  const declared = request as Declared | undefined;
  if (!declared && !shapes[id]?.input) throw Error('Missing JSON input declaration for '+id);
  const location = id.startsWith('GET ') || id.startsWith('DELETE ') ||
    id==='POST /api/scheduled-tasks/:id/run' ? 'query' : 'body';
  const fields: Fields = {...shapes[id]?.input};
  // The check accepts the creation body directly. Update accepts a partial
  // creation body. Fixed pause/resume bodies are handled by the selector.
  const check = id==='POST /api/scheduled-tasks/check';
  const edit = id==='PATCH /api/scheduled-tasks/:id';
  const source = (check || edit ? schedule : declared) as Declared | undefined;
  for (const [key,field] of Object.entries(source ?? {})) {
    fields[key] = {...field, in:location, type:field.type ?? 'string', required:!edit && !!field.required};
  }
  for (const name of paths) fields[name] = {...fields[name],...pathParam};
  return fields;
}

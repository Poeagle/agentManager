import { getDb } from '../db/index.js';
import { effectivePermissions, grantsAllow, type PermissionGrants, type PermissionLevel } from './rbac.js';

// These are ceilings on existing grants. Omitting a feature preserves the
// underlying role, resource and ownership checks, including for legacy users.
export const FEATURES = [
  ['projects', '项目目录', '项目与工具', 'delete'],
  ['files', '文件浏览与编辑', '项目与工具', 'delete'],
  ['file_transfer', '文件上传与导出', '项目与工具', 'write'],
  ['git', 'Git 版本管理', '项目与工具', 'write'],
  ['git_push', 'Git 推送与创建远程仓库', '项目与工具', 'execute'],
  ['terminal', '项目程序执行', '项目与工具', 'execute'],
  ['sessions', 'agent 会话', '会话与协作', 'delete'],
  ['session_create', '新建与恢复 agent', '会话与协作', 'execute'],
  ['session_controls', '模型与运行环境切换', '会话与协作', 'write'],
  ['session_access', 'agent 成员授权', '会话与协作', 'write'],
  ['share_links', '外部分享链接', '会话与协作', 'delete'],
  ['collaboration', 'agent 协作与消息', '会话与协作', 'write'],
  ['feedback', '反馈记录', '会话与协作', 'delete'],
  ['tasks', '项目待办', '自动化', 'write'],
  ['scheduled', '定时任务与运行记录', '自动化', 'delete'],
  ['scheduled_run', '手动与自动执行任务', '自动化', 'execute'],
  ['notifications', '通知与偏好', '自动化', 'write'],
  ['skills', 'Skills 与市场', '知识与集成', 'delete'],
  ['knowledge', '共享知识与记忆', '知识与集成', 'write'],
  ['knowledge_access', '知识与 Skill 授权', '知识与集成', 'write'],
  ['agent_docs', 'agent-docs 与 MCP', '知识与集成', 'write'],
  ['api_keys', '个人 API Key 管理', '知识与集成', 'delete'],
  ['platform_ai', 'superAgent 与辅助模型', 'AI 与渠道', 'delete'],
  ['channel_config', '渠道连接与绑定', 'AI 与渠道', 'delete'],
  ['channel_notifications', '项目通知与接收目标', 'AI 与渠道', 'delete'],
  ['prompt_enhance', '提示词增强', 'AI 与渠道', 'execute'],
  ['ai_sources', '模型来源与服务配置', 'AI 与渠道', 'delete'],
  ['agent_config', 'Agent 与 Provider 配置', '平台与用量', 'delete'],
  ['engine_control', 'Engine 启停与测试', '平台与用量', 'execute'],
  ['engine_access', 'Engine 用户授权', '平台与用量', 'write'],
  ['usage', '用量与额度查询', '平台与用量', 'read'],
  ['events', '事件与 Hooks', '平台与用量', 'write'],
  ['statusline', '状态栏集成', '平台与用量', 'write'],
] as const;

export type Feature = typeof FEATURES[number][0];
type Limit = 'none' | PermissionLevel;
export type FeatureLimits = Partial<Record<Feature, Limit>>;
const rank = {none:0, read:1, write:2, delete:3};
export const featureCatalog = FEATURES.map(([key,label,group,max]) => ({
  key, label, group, levels: max === 'execute' ? ['none'] : Object.keys(rank).slice(0,rank[max]),
}));

export function validLimits(input: unknown): input is FeatureLimits {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  return Object.entries(input).every(([key,value]) => typeof value === 'string' &&
    featureCatalog.some(item => item.key === key && item.levels.includes(value)));
}

export function restrictFeatures(...sources: FeatureLimits[]): FeatureLimits {
  const result: FeatureLimits = {};
  for (const limits of sources) {
    for (const key of Object.keys(limits) as Feature[]) {
      const limit = limits[key];
      if (limit && rank[limit] < rank[result[key] ?? 'delete']) result[key] = limit;
    }
  }
  return result;
}

export function userFeaturePolicy(userId: string) {
  const rows = getDb().prepare(`SELECT user_id, limits FROM rbac_feature_limits WHERE user_id = ? OR
    role_id IN (SELECT role_id FROM rbac_user_roles WHERE user_id = ?)`)
    .all(userId,userId) as {user_id:string|null; limits:string}[];
  const feature_limits: FeatureLimits = JSON.parse(rows.find(row => row.user_id)?.limits ?? '{}');
  const role_limits = restrictFeatures(...rows.filter(row => !row.user_id).map(row => JSON.parse(row.limits)));
  return {feature_limits, role_limits, effective_limits: restrictFeatures(role_limits, feature_limits)};
}

export function featureLimits(userId: string): FeatureLimits {
  const row = getDb().prepare('SELECT role FROM users WHERE id=?').get(userId) as {role:string}|undefined;
  if (row?.role === 'admin') return {};
  return userFeaturePolicy(userId).effective_limits;
}

export function saveFeatureLimits(owner: 'user_id'|'role_id', id: string, limits: FeatureLimits) {
  const db = getDb();
  if (!Object.keys(limits).length) db.prepare(`DELETE FROM rbac_feature_limits WHERE ${owner}=?`).run(id);
  else db.prepare(`INSERT INTO rbac_feature_limits(${owner},limits) VALUES(?,?)
    ON CONFLICT(${owner}) DO UPDATE SET limits=excluded.limits`).run(id,JSON.stringify(limits));
}

const families: Record<string, Feature> = {
  projects:'projects', files:'files', browse:'files', path:'files', git:'git',
  sessions:'sessions', context:'sessions', tasks:'tasks', 'scheduled-tasks':'scheduled', notifications:'notifications',
  skills:'skills', knowledge:'knowledge', integrations:'agent_docs', 'agent-docs':'agent_docs',
  'platform-ai':'platform_ai', 'prompt-enhancer':'ai_sources', 'ai-sources':'ai_sources',
  'agent-management':'agent_config', 'agent-quota':'usage', events:'events', hooks:'events',
};

/** Match registered templates, including delegated HTTP requests and upgrades. */
export function featureRequirement(method: string, path: string) {
  const [, , family, action, sub, detail] = path.split('/');
  const features: Feature[] = [];
  const familyFeature = Object.hasOwn(families,family) ? families[family] : undefined;
  if (familyFeature) features.push(familyFeature);
  let level: PermissionLevel = ['GET','HEAD','WS'].includes(method) ? 'read' : method === 'DELETE' ? 'delete' : 'write';
  if (family === 'projects' && sub === 'access') features.pop();
  if(family==='scheduled-tasks'&&sub==='files') features.push('files','file_transfer');
  if (family === 'auth' && action === 'api-keys') features.push('api_keys');
  if (family === 'auth' && sub === 'daily-usage') features.push('usage');
  if (family === 'settings' && action === 'statusline') features.push('statusline');
  if (family === 'users' && sub === 'codex-environments') features.push('engine_access');
  if (family === 'diagrams') features.push('files','file_transfer');
  if (family === 'files') {
    if (action === 'diff') level = 'read';
    if (action === 'delete') level = 'delete';
    if (['upload','upload-directory','export'].includes(action)) features.push('file_transfer');
  }
  if (family === 'git' && ['push','create-repo'].includes(action)) features.push('git_push');
  if (family === 'sessions') {
    if ((!action && method === 'POST') || action==='resume-claude' ||
      ['resume','new-conversation','reload','engine','move-project'].includes(sub)) features.push('session_create');
    if (['controls','environments','environment','engine-models','engine'].includes(sub)) features.push('session_controls');
    if (sub === 'access') {
      features.push('session_access');
      if (level === 'delete') level = 'write';
    }
    if (['paste-file','paste-image'].includes(sub)) features.push('file_transfer');
    if (sub === 'share-links') features.push('share_links');
    if (sub === 'feedback') features.push('feedback');
    if (sub === 'tab-usage' || detail?.startsWith('usage-')) features.push('usage');
    if (action === 'records' && sub === 'ended') level = 'delete';
  }
  if (family === 'scheduled-tasks' && (sub === 'run'||sub==='stop')) features.push('scheduled_run');
  if (family === 'knowledge' && action === 'access') features.push('knowledge_access');
  if (family === 'prompt-enhancer' && action === 'enhance') features.splice(0,1,'prompt_enhance');
  if (family === 'platform-ai') {
    if (['channels','bindings'].includes(action)) features.push('channel_config');
    if (['project-notifications','notification-targets'].includes(action)) features.push('channel_notifications');
    if (action === 'config') features.push('ai_sources');
  }
  if (family === 'agent-management' && /\/(action|action-stream|detect-models|detect-provider)$/.test(path)) features.push('engine_control');
  if (family === 'agent-management' && sub === 'config-file' && method === 'POST') level='read';
  if (family === 'codex') {
    if (detail === 'preflight') features.push('session_controls');
    else if (['balance','insights','quota','reset-credits'].includes(detail)) features.push('usage');
    else if (level !== 'read' || ['config-files','details','usage'].includes(detail)) features.push('agent_config');
  }
  if (family === 'agent' && detail === 'quota') features.push('usage');
  if (family === 'agent-docs') {
    if (['mcp','invoke','invoke-batch'].includes(action)) level = 'read';
    if (['channel-send','channel-targets'].includes(action)) features.push('platform_ai','channel_notifications','collaboration','sessions');
    if (action === 'channel-update') features.push('platform_ai','collaboration','sessions');
    if (action === 'scheduled-tasks') features.push('scheduled');
    if (action === 'feedback') features.push('feedback');
    if (action === 'knowledge' || action === 'memory') features.push('knowledge');
    if (action === 'knowledge' && sub === 'access') features.push('knowledge_access');
    if (action === 'memory' || action === 'knowledge' && sub === 'working') features.push('sessions');
    if (action === 'meter') features.push('usage','sessions');
    if (action === 'memory' && ['artifacts','artifact'].includes(sub)) features.push('files');
    if (action === 'projects') features.push('projects');
    if (['tabs','messages','remote','batches','inbox','channel-notices','execution-options'].includes(action)) features.push('collaboration','sessions');
    if (action === 'tabs' && !sub && method === 'POST') features.push('session_create');
    if (action === 'tabs' && ['controls','environments'].includes(detail)) features.push('session_controls');
    if (detail === 'delete' || sub === 'delete') level = 'delete';
  }
  return {features,level};
}

export function deniedFeature(limits: FeatureLimits, features: Feature[], level: PermissionLevel) {
  return features.find(key => rank[limits[key] ?? 'delete'] < rank[level]);
}

/** The same operation is evaluated for discovery and execution. Callers
 * provide a per-pass snapshot for the catalog, or the live actor for dispatch.
 * Object ownership and conditional grants remain in the resource handlers. */
export function routeDenial(method:string, path:string, actor:string | {grants:PermissionGrants;limits:FeatureLimits}, agent=false) {
  const {features,level} = featureRequirement(method,path);
  if (agent && !features.includes('agent_docs')) features.push('agent_docs');
  if (features.length) {
    const denied=deniedFeature(typeof actor==='string'?featureLimits(actor):actor.limits,features,level);
    if (denied) return {error:'功能权限不足',permission:denied,required:level};
  }
  if (method!=='GET' && method!=='HEAD') return;
  // Project managers can resolve the people and projects they administer.
  const users=path==='/api/users';
  if (!users && !['/api/projects','/api/projects/:id','/api/agent-docs/projects'].includes(path)) return;
  const grants=typeof actor==='string'?effectivePermissions(actor):actor.grants;
  const permission=users?'users':'agent_api';
  if (!grantsAllow(grants,permission,'read') && !grantsAllow(grants,'project_access','read'))
    return {error:'权限不足',permission,required:'read'};
}

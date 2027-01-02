import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyInstance } from 'fastify';

const fontScope = 'app_font_family and app_font_size are legacy. Browser fonts are local per user. Use Appearance in the current browser. ';

export const platformApiExtras = [
  { method: 'GET', path: '/api/settings', resource: 'platform', operations: ['settings'], category: 'Platform settings', description: fontScope + 'Read public platform settings for appearance, session commands (session_<agent.id>_command, empty uses agent_program.list executable.defaultCommand), status line and send protection.', keywords: ['查看普通会话启动命令', '查看平台设置', '系统配置', '设置界面字体', '字号'] },
  { method: 'PUT', path: '/api/settings', resource: 'platform', operations: ['update_settings'], category: 'Platform settings', description: fontScope + 'Update supported platform settings; settings write permission required. Send a settings object with string values for keys returned by platform.settings. Unknown keys are ignored. Edit session_<agent.id>_command under Agent Programs. For entries with executable in agent_program.list, only browser administrators can set an executable name or absolute path (empty resets, 400 invalid, 403 forbidden, 409 program busy).', keywords: ['编辑普通会话启动命令', '修改平台设置', '更新系统配置', '设置界面字体', '字号'] },
  { method: 'GET', path: '/api/admin/server-resources', resource: 'monitor', operations: ['resources'], category: 'Monitoring', description: 'Read server resource snapshot. On macOS disk.used_bytes includes shared capacity in use and disk.volume_used_bytes is volume-local. Monitor permission required.', keywords: ['查看服务器资源', '系统监控', '内存 CPU', '磁盘使用率', '磁盘可用空间'] },
  { method: 'GET', path: '/api/health', resource: 'platform', operations: ['health'], category: 'Monitoring', description: 'Read platform health and uptime. Supervised development servers include dev_revision, the backend source digest at launch.', keywords: ['服务健康检查', '运行状态'] },
  { method: 'GET', path: '/api/rbac/me', resource: 'role', operations: ['permissions'], category: 'Access control', description: 'Read current permissions, roles, feature catalog (features) and effective feature_limits.', keywords: ['查看当前用户权限', '我的角色', '功能权限目录'] },
  { method: 'GET', path: '/api/users', resource: 'user', operations: ['list'], category: 'Access control', description: 'List platform users. Requires read access to users or project_access.', keywords: ['查看平台用户列表', '用户管理'] },
  { method: 'GET', path: '/api/rbac/roles', resource: 'role', operations: ['list'], category: 'Access control', description: 'List platform roles; roles read permission required.', keywords: ['查看角色列表', '角色与权限'] },
];

// Catalog dispatch must match the registered template. Internal tool calls
// already know the concrete URL and are valid for one request to that URL.
type Invocation = { userId:string; consumed?:boolean; select?:readonly string[] } & (
  {endpoint:string; internalUrl?:never} | {endpoint?:never; internalUrl:string}
);
export const platformInvocationRoute = new AsyncLocalStorage<Invocation | undefined>();

// Independently authenticated callbacks may run in the same async chain.
// They must neither inherit nor be rejected by an already consumed identity.
export function pendingInvocation() {
  const target = platformInvocationRoute.getStore();
  return target?.consumed ? undefined : target;
}

export function matchesInvocation(target:Invocation, request:import('fastify').FastifyRequest) {
  return target.endpoint !== undefined
    ? target.endpoint === request.method+' '+request.routeOptions.url
    : target.internalUrl === request.method+' '+request.url;
}

declare module 'fastify' {
  interface FastifySchema { description?: string }
  interface FastifyInstance { platformAiApiRegistry?: Set<string> }
}

/** Inventory all actual API routes instead of giving the AI a second, stale API list. */
export function installPlatformApiRegistry(app: FastifyInstance): void {
  const registry = new Set<string>();
  app.decorate('platformAiApiRegistry', registry);
  app.addHook('onRequest', async (request, reply) => {
    const expected = pendingInvocation();
    if (expected && !matchesInvocation(expected,request))
      return reply.code(404).send({ error: '请求没有匹配目录接口' });
  });
  app.addHook('onRoute', route => {
    if (!route.url.startsWith('/api/')) return;
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      registry.add(method+' '+route.url);
    }
  });
}

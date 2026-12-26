import { dashboardOperations } from '../agent-docs-operations.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyInstance } from 'fastify';

export const platformApiExtras = [
  { method: 'GET', path: '/api/settings', category: 'Platform settings', description: 'Read public platform settings; secrets are excluded.', keywords: ['查看平台设置', '系统配置'] },
  { method: 'PUT', path: '/api/settings', category: 'Platform settings', description: 'Update supported platform settings; settings write permission required. Body: {settings: {key: string value}}.', keywords: ['修改平台设置', '更新系统配置'] },
  { method: 'GET', path: '/api/admin/server-resources', category: 'Monitoring', description: 'Read server resource snapshot; monitor permission required.', keywords: ['查看服务器资源', '系统监控', '内存 CPU'] },
  { method: 'GET', path: '/api/health', category: 'Monitoring', description: 'Read platform health and uptime.', keywords: ['服务健康检查', '运行状态'] },
  { method: 'GET', path: '/api/rbac/me', category: 'Access control', description: 'Read current permissions, roles, feature catalog (features) and effective feature_limits.', keywords: ['查看当前用户权限', '我的角色', '功能权限目录'] },
  { method: 'GET', path: '/api/users', category: 'Access control', description: 'List platform users; users read permission required.', keywords: ['查看平台用户列表', '用户管理'] },
  { method: 'GET', path: '/api/rbac/roles', category: 'Access control', description: 'List platform roles; roles read permission required.', keywords: ['查看角色列表', '角色与权限'] },
];

export const documentedCommandRestriction = 'Requires a documented command tool; query the endpoint definition';

export const platformInvocationRoute = new AsyncLocalStorage<{ endpoint: string; userId: string; consumed?: boolean } | undefined>();

export interface RegisteredPlatformApi {
  endpoint_id: string; method: string; path: string; description: string;
  schema?: unknown; callable: boolean; restriction?: string;
}

declare module 'fastify' {
  interface FastifySchema { description?: string }
  interface FastifyInstance { platformAiApiRegistry?: Map<string, RegisteredPlatformApi> }
}

/** Inventory all actual API routes instead of giving the AI a second, stale API list. */
export function installPlatformApiRegistry(app: FastifyInstance): void {
  const registry = new Map<string, RegisteredPlatformApi>();
  app.decorate('platformAiApiRegistry', registry);
  app.addHook('onRequest', async (request, reply) => {
    const expected = platformInvocationRoute.getStore();
    if (expected && (expected.consumed || expected.endpoint !== `${request.method} ${request.routeOptions.url}`))
      return reply.code(404).send({ error: '请求没有匹配目录接口' });
  });
  app.addHook('onRoute', route => {
    if (!route.url.startsWith('/api/')) return;
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      if (method === 'HEAD' || method === 'OPTIONS') continue;
      const path = route.url;
      let restriction: string | undefined;
      if (dashboardOperations.get(`${method} ${path}`)?.transport === 'internal') restriction = 'Internal platform endpoint';
      else if (route.websocket || /\/(?:stream|terminal)$/.test(path)) restriction = 'WebSocket protocol; use session tools for agent control';
      else if (/\/sessions\/:id\/(?:output|rendered-output)$/.test(path)) restriction = 'Use the clean session display or completed-turn API instead of terminal replay data';
      else if (/^\/api\/(?:agent-docs\/|skills\/tab(?:\/|$))/.test(path)) restriction = 'Requires the scoped credential of a launched agent';
      else if (/^\/api\/knowledge(?:\/|$)/.test(path)) restriction = 'Browser-session API. Agents use the scoped agent-docs knowledge API';
      else if (/^\/api\/auth\//.test(path)) restriction = 'Login and credential management require direct user interaction';
      else if (/^\/api\/platform-ai\/(?:config|channels|channel-tabs|bindings|notification-targets|callbacks|messages|attachments)/.test(path)) restriction = 'AI/channel credentials, identity bindings and ingress are managed directly in the platform';
      else if (/^\/api\/platform-ai\/(?:conversations|tools)/.test(path)) restriction = 'Use conversation context or platform_api.search to avoid recursive requests';
      else if (path.includes('/scheduled-tasks/:id/files/') || path.startsWith('/api/diagrams/render/') || /\/files\/(?:upload|preview|export)$/.test(path) || /\/sessions\/.*\/(?:paste-image|paste-file)$/.test(path)) restriction = 'Binary transfer or preview endpoint requires a dedicated client';
      else if (method !== 'GET') restriction = documentedCommandRestriction;
      registry.set(`${method} ${path}`, {
        endpoint_id: `${method} ${path}`, method, path,
        description: route.schema?.description || `Platform API: ${method} ${path}`,
        ...(route.schema ? { schema: route.schema } : {}),
        callable: !restriction, ...(restriction ? { restriction } : {}),
      });
    }
  });
}

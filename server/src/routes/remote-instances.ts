import type { FastifyInstance, FastifyPluginAsync, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import { findUserById, managedTabTransport, readSessionCookie } from '../auth.js';
import { agentDocsAllowed, withAgentDocsHandoff } from '../services/agent-docs.js';
import { canUseSessionEnvironment } from '../services/agents/environment-access.js';
import { getSession } from '../services/session-manager.js';
import { isSessionTabPermanentlyClosed, savedSessionTabName } from '../services/session-tabs.js';
import { platformApi, PlatformApiError } from '../services/platform-ai/tools.js';
import { platformInvocationRoute } from '../services/platform-ai/api-registry.js';
import {sessionBindingId,nativeConversationId } from '../services/session-identity.js';
import { PairingError, RemoteLinks } from '../services/remote-links.js';
import { userHasPermission } from '../services/rbac.js';

const links = new WeakMap<FastifyInstance['server'], RemoteLinks>();
export function remoteLinks(app: FastifyInstance) {
  return links.get(app.server);
}
function allowed(owner: string, tab: string) {
  const user = findUserById(owner);
  const s = getSession(tab);
  if (
    !user ||
    user.disabled ||
    user.role !== 'admin' ||
    !userHasPermission(owner, 'agent_api', 'write') ||
    !s ||
    s.created_by_user_id !== owner ||
    s.parent_session_id ||
    s.private_knowledge_state === 'isolated' ||
    !agentDocsAllowed(s, 'write') ||
    !canUseSessionEnvironment(s, owner) ||
    isSessionTabPermanentlyClosed(tab)
  )
    return false;
  const db = getDb();
  if (
    db.prepare('SELECT 1 FROM session_user_access WHERE session_id=? LIMIT 1').get(tab) ||
    db
      .prepare('SELECT 1 FROM session_share_links WHERE session_id=? AND expires_at>? LIMIT 1')
      .get(tab, Date.now())
  )
    return false;
  if (s.project_id)
    return !!db.prepare('SELECT 1 FROM projects WHERE id=? AND owner_id=?').get(s.project_id, owner);
  return !!db
    .prepare(
      `SELECT 1 FROM platform_ai_channel_tabs t JOIN platform_ai_conversations c ON c.id=t.conversation_id
   WHERE c.session_id=? AND t.user_id=? AND c.user_id=t.user_id AND t.channel_id IS NULL AND c.channel_id IS NULL`,
    )
    .get(tab, owner);
}
function describe(owner: string, tab: string) {
  const session = getSession(tab)!;
  const engine = session.agent_id || session.cli_type || 'agent';
  const title = session.project_id
    ? savedSessionTabName(tab, owner, session.project_id)
    : getDb().prepare('SELECT title FROM platform_ai_conversations WHERE session_id=?').pluck().get(tab);
  const name = typeof title === 'string' ? title.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  return { name: name || engine, engine };
}
function admin(req: FastifyRequest) {
  return (
    req.user?.role === 'admin' &&
    !req.headers.authorization &&
    !req.apiKeyGrants &&
    !managedTabTransport(req) &&
    !!getDb()
      .prepare("SELECT 1 FROM auth_sessions WHERE token=? AND session_kind='browser' AND user_id=?")
      .get(readSessionCookie(req), req.user.id) &&
    !platformInvocationRoute.getStore() &&
    userHasPermission(req.user.id, 'settings', 'write')
  );
}
const pair = z.strictObject({
  tab_id: z.string().regex(/^[\w-]{1,100}$/),
  label: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[^\x00-\x1f]+$/),
  trust: z.literal(true),
  join: z.strictObject({ address: z.string().trim().max(500), code: z.string().trim() }).optional(),
});
export const remoteInstanceRoutes: FastifyPluginAsync = async (app) => {
  const service = new RemoteLinks(getDb(), {
    allowed,
    describe,
    async deliver(owner, tab, input, client_id) {
      const session = getSession(tab);
      if (!session || !allowed(owner, tab)) return 'rejected';
      try {
        const receipt = await withAgentDocsHandoff({
          targetId: tab, userId: owner, clientId: client_id, label: '远程实例', paired: true,
        }, () => platformApi(
          app,
          owner,
          'POST',
          '/api/sessions/' + encodeURIComponent(tab) + '/input',
          {
            input,
            client_id,
            source: 'conversation',
            expected_native_id: nativeConversationId(session) || undefined,
            expected_environment_id: sessionBindingId(session),
          },
        ));
        return receipt?.status === 'submitted' || receipt?.status === 'queued' ? 'submitted' : 'unknown';
      } catch (e) {
        if (e instanceof PlatformApiError) {
          if (e.statusCode === 403 || e.statusCode === 404) return 'rejected';
          if (e.submission === 'rejected') return 'inbox';
        }
        return 'unknown';
      }
    },
  });
  links.set(app.server, service);
  app.addHook('onListen', async () => service.start());
  app.addHook('preClose', async () => {
    service.close();
    links.delete(app.server);
  });
  app.get(
    '/remote-instances/socket',
    {
      websocket: true,
      preValidation: async (req, reply) => {
        if (
          req.headers.origin ||
          req.headers.upgrade?.toLowerCase() !== 'websocket' ||
          !z.string().uuid().safeParse(req.headers['x-octo-link']).success
        )
          return reply.code(403).send({ error: '需要配对连接' });
      },
    },
    (socket, req) => service.accept(String(req.headers['x-octo-link']), socket),
  );
  app.get('/remote-instances', async (req, reply) => {
    if (!admin(req)) return reply.code(403).send({ error: '需要管理员网页登录' });
    const owner = req.user!.id;
    reply.header('Cache-Control', 'private, no-store');
    const rows = getDb()
      .prepare(
        `SELECT s.id,s.project_id,s.agent_id,p.name AS project FROM sessions s LEFT JOIN projects p ON p.id=s.project_id
    WHERE s.created_by_user_id=? AND s.mode='session' AND s.parent_session_id IS NULL AND s.status IN ('running','detached','released','pending','launching')
    ORDER BY s.rowid DESC LIMIT 300`,
      )
      .all(owner) as { id: string; project_id: string | null; agent_id: string; project: string | null }[];
    const agents = rows
      .filter((row) => allowed(owner, row.id))
      .map((row) => ({
        id: row.id,
        project: row.project ?? 'superAgent',
        ...describe(owner, row.id),
      }));
    return { agents, links: service.list(owner) };
  });
  app.post('/remote-instances', { bodyLimit: 4096 }, async (req, reply) => {
    if (!admin(req)) return reply.code(403).send({ error: '需要管理员网页登录' });
    const data = pair.safeParse(req.body);
    if (!data.success) return reply.code(400).send({ error: '需确认信任并选择本机 agent' });
    reply.header('Cache-Control', 'private, no-store');
    try {
      return service.create(req.user!.id, data.data.tab_id, data.data.label, data.data.join);
    } catch (e) {
      if (e instanceof PairingError) return reply.code(e.status).send({ code: e.code, error: e.message });
      return reply.code(500).send({ code: 'pairing_failed', error: '未能确认配对是否保存，请刷新状态后再试。' });
    }
  });
  app.delete<{ Params: { id: string } }>('/remote-instances/:id', async (req, reply) => {
    if (!admin(req)) return reply.code(403).send({ error: '需要管理员网页登录' });
    if (!service.revoke(req.user!.id, req.params.id)) return reply.code(404).send({ error: '找不到该配对' });
    return { ok: true };
  });
};

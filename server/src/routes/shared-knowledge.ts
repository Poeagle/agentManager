import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { isAdmin, userOwnsProject } from '../auth.js';
import { getDb } from '../db/index.js';
import { getKnowledge, getLegacyKnowledgeDraft, KnowledgeError, listKnowledge, listLegacyKnowledgeDrafts,
  listTabKnowledgeChanges, readTabKnowledgeChange, saveLegacyKnowledgeDraft, writeKnowledge, type KnowledgeChange, type KnowledgeScope } from '../services/shared-knowledge.js';
import { userHasPermission } from '../services/rbac.js';
import { readTabConversationMemory } from '../services/tab-conversation-memory.js';
import { broadcastEphemeral } from '../services/event-store.js';
import { agentDocsTabAccessible } from '../services/agent-docs.js';
import { getSession } from '../services/session-manager.js';

const safeId = z.string().regex(/^[\w-]{1,100}$/);
const itemId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const draftId = z.string().regex(/^[a-f0-9]{32}$/);
const memoryId = z.string().regex(/^[1-9]\d{0,9}-[a-f0-9]{32}$/);
const kind = z.enum(['memory', 'skill']);
const revision = z.number().int().min(1).max(999999999);
const selector = { scope: z.enum(['platform', 'project']).default('project'), project_id: safeId.optional() };
const browse = { kind: kind.optional(), q: z.string().trim().min(1).max(160).optional(),
  limit: z.string().regex(/^[1-9]\d?$/).transform(Number).pipe(z.number().max(50)).default(20) };
const projectQuery = z.object(selector).strict();
const browserList = z.object({ ...selector, ...browse }).strict();
const itemParams = z.object({ kind, id: itemId });
const draftParams = z.object({ id: draftId });
const revisionQuery = z.string().regex(/^[1-9]\d{0,8}$/).transform(Number).optional();
const detailQuery = z.object({ ...selector, revision: revisionQuery }).strict();
const agentDetail = z.object({ revision: revisionQuery, history: z.literal('1').optional() }).strict();
const changeParams = itemParams.extend({ tabId: safeId, scope: selector.scope, revision: revisionQuery });
const abilityQuery = z.object({ scope: z.enum(['platform', 'project']).optional(), ...browse,
  limit: browse.limit.default(5) }).strict();
const changeBase = {
  item_id: itemId, kind, base_revision: z.number().int().min(0).max(999999999), request_id: safeId,
  reason: z.string().trim().min(1).max(600), message_id: memoryId.optional(),
};
const writeFields = { title: z.string().trim().min(1).max(120), description: z.string().trim().min(1).max(300),
  keywords: z.array(z.string().trim().min(1).max(80)).max(12).default([]), startup: z.boolean().default(false),
  content: z.string().trim().min(1).max(48 * 1024) };
const change = z.discriminatedUnion('operation', [
  z.object({ ...changeBase, operation: z.literal('write'), ...writeFields }).strict(),
  z.object({ ...changeBase, operation: z.literal('archive') }).strict(),
  z.object({ ...changeBase, operation: z.literal('restore'), revision }).strict(),
]);
const promotion = z.object({
  project_id: safeId, source_kind: kind, source_id: itemId, source_revision: revision,
  change: z.object({ ...changeBase, operation: z.literal('write'), ...writeFields }).strict(),
}).strict();

async function respond<T>(reply: FastifyReply, task: () => Promise<T>) {
  reply.header('Cache-Control', 'private, no-store');
  try { return await task(); } catch (error) {
    if (error instanceof KnowledgeError) return reply.code(error.statusCode).send({ error: error.message });
    throw error;
  }
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new KnowledgeError(400, '共享知识请求参数无效');
  return result.data;
}

function browserAccess(userId: string, query: z.output<typeof projectQuery>) {
  if (!userHasPermission(userId, 'agent_api', 'read')) throw new KnowledgeError(403, '缺少共享知识读取权限');
  const platformWrite = userHasPermission(userId, 'settings', 'write');
  if (query.scope === 'platform') {
    return { scope: { scope: 'platform' } as KnowledgeScope, canWrite: platformWrite, canRecover: platformWrite, canPromote: false };
  }
  if (!query.project_id) throw new KnowledgeError(400, '请指定项目');
  const project = getDb().prepare('SELECT owner_id FROM projects WHERE id=?').get(query.project_id) as { owner_id: string | null } | undefined;
  if (!project || !userOwnsProject(userId, query.project_id)) throw new KnowledgeError(404, '项目不可访问');
  const canWrite = userHasPermission(userId, 'agent_api', 'write');
  const managesProject = project.owner_id === userId || isAdmin(userId);
  return { scope: { scope: 'project', projectId: query.project_id } as KnowledgeScope, canWrite,
    canRecover: canWrite && managesProject, canPromote: canWrite && managesProject && platformWrite };
}

export const sharedKnowledgeRoutes: FastifyPluginAsync = async app => {
  function sourceTab(req: FastifyRequest, tabId: string) {
    const session = getSession(tabId);
    if (!session?.project_id || session.created_by_user_id !== req.user!.id || !agentDocsTabAccessible(session)) {
      throw new KnowledgeError(404, '标签页不可访问');
    }
    return { id: session.id, projectId: session.project_id };
  }

  app.get('/knowledge/tabs/:tabId/changes', (req, reply) => respond(reply, async () => {
    const { tabId } = parse(z.object({ tabId: safeId }), req.params);
    const tab = sourceTab(req, tabId);
    return { changes: await listTabKnowledgeChanges(tab.id, tab.projectId) };
  }));

  app.get('/knowledge/tabs/:tabId/changes/:scope/:kind/:id/:revision', (req, reply) => respond(reply, async () => {
    const { tabId, scope, kind, id, revision } = parse(changeParams, req.params);
    const tab = sourceTab(req, tabId);
    const target: KnowledgeScope = scope === 'project' ? { scope, projectId: tab.projectId } : { scope };
    const data = revision && await readTabKnowledgeChange(target, tab.id, kind, id, revision);
    if (!data) throw new KnowledgeError(404, '找不到该标签页的变更记录');
    return data;
  }));

  app.get('/knowledge', (req, reply) => respond(reply, async () => {
    const query = parse(browserList, req.query);
    const access = browserAccess(req.user!.id, query);
    return { items: await listKnowledge(access.scope, query, access.canWrite), can_write: access.canWrite,
      can_recover_drafts: access.canRecover, can_promote: access.canPromote };
  }));

  app.get('/knowledge/items/:kind/:id', (req, reply) => respond(reply, async () => {
    const params = parse(itemParams, req.params);
    const query = parse(detailQuery, req.query);
    const access = browserAccess(req.user!.id, query);
    if (query.revision !== undefined && !access.canWrite) throw new KnowledgeError(403, '缺少查看历史版本的权限');
    const result = await getKnowledge(access.scope, params.kind, params.id, { history: access.canWrite, revision: query.revision, includeBodyPath: true });
    if (!result) throw new KnowledgeError(404, '找不到共享知识条目');
    return result;
  }));

  app.post('/knowledge/revisions', (req, reply) => respond(reply, async () => {
    const access = browserAccess(req.user!.id, parse(projectQuery, req.query));
    if (!access.canWrite) throw new KnowledgeError(403, '缺少共享知识写权限');
    const { message_id, ...input } = parse(change, req.body);
    if (message_id) throw new KnowledgeError(400, '归档消息引用必须由所属标签页提交');
    return { item: await writeKnowledge(access.scope, input, { user_id: req.user!.id }) };
  }));

  app.get('/knowledge/drafts', (req, reply) => respond(reply, async () => {
    const access = browserAccess(req.user!.id, parse(projectQuery, req.query));
    if (!access.canRecover) throw new KnowledgeError(403, '缺少读取旧版草稿的权限');
    return { drafts: await listLegacyKnowledgeDrafts(access.scope) };
  }));

  app.get('/knowledge/drafts/:id', (req, reply) => respond(reply, async () => {
    const access = browserAccess(req.user!.id, parse(projectQuery, req.query));
    if (!access.canRecover) throw new KnowledgeError(403, '缺少读取旧版草稿的权限');
    const data = await getLegacyKnowledgeDraft(access.scope, parse(draftParams, req.params).id);
    if (!data) throw new KnowledgeError(404, '找不到旧版草稿');
    return data;
  }));

  app.post('/knowledge/drafts/:id/save', (req, reply) => respond(reply, async () => {
    const access = browserAccess(req.user!.id, parse(projectQuery, req.query));
    if (!access.canRecover) throw new KnowledgeError(403, '缺少保存旧版草稿的权限');
    return { item: await saveLegacyKnowledgeDraft(access.scope, parse(draftParams, req.params).id, req.user!.id) };
  }));

  app.post('/knowledge/promote', (req, reply) => respond(reply, async () => {
    const input = parse(promotion, req.body);
    const author = req.user!.id;
    const access = browserAccess(author, { scope: 'project', project_id: input.project_id });
    if (!access.canPromote) throw new KnowledgeError(403, '推广需要项目管理权限和平台设置写权限');
    const original = await getKnowledge(access.scope, input.source_kind, input.source_id);
    if (!original || original.item.revision !== input.source_revision) throw new KnowledgeError(409, '项目条目已变化，请复查来源后推广');
    if (input.change.kind !== input.source_kind || input.change.message_id) throw new KnowledgeError(400, '推广条目类型或来源无效');
    const source = { user_id: author, project_id: input.project_id, item_id: input.source_id, item_revision: input.source_revision };
    return { item: await writeKnowledge({ scope: 'platform' }, input.change, source) };
  }));
};

type SourceScope = { userId: string; projectId: string; source: { id: string } };

export function registerAgentKnowledgeRoutes(app: FastifyInstance, scopeFor: (req: FastifyRequest) => SourceScope) {
  app.get('/knowledge', (req, reply) => respond(reply, async () => {
    const query = parse(abilityQuery, req.query);
    const project: KnowledgeScope = { scope: 'project', projectId: scopeFor(req).projectId };
    const platform: KnowledgeScope = { scope: 'platform' };
    const items = (await Promise.all([
      query.scope !== 'platform' ? listKnowledge(project, query) : [],
      query.scope !== 'project' ? listKnowledge(platform, query) : [],
    ])).flat().slice(0, query.limit);
    return { items };
  }));

  app.get('/knowledge/:scope/:kind/:id', (req, reply) => respond(reply, async () => {
    const params = parse(itemParams.extend({ scope: selector.scope }), req.params);
    const query = parse(agentDetail, req.query);
    const { userId, projectId } = scopeFor(req);
    const history = query.history === '1';
    if ((history || query.revision !== undefined) && !userHasPermission(userId, params.scope === 'platform' ? 'settings' : 'agent_api', 'write')) {
      throw new KnowledgeError(403, '缺少查看历史版本的权限');
    }
    const result = await getKnowledge(params.scope === 'project'
      ? { scope: 'project', projectId } : { scope: 'platform' }, params.kind, params.id, { history, revision: query.revision });
    if (!result) throw new KnowledgeError(404, '找不到共享知识条目或版本');
    return result;
  }));

  app.post('/knowledge/:scope/revisions', (req, reply) => respond(reply, async () => {
    const { scope } = parse(z.object({ scope: selector.scope }), req.params);
    const { userId, projectId, source } = scopeFor(req);
    if (scope === 'platform' && !userHasPermission(userId, 'settings', 'write')) throw new KnowledgeError(403, '缺少平台共享知识写权限');
    const { message_id, ...input } = parse(change, req.body);
    if (message_id && !await readTabConversationMemory(source.id, message_id, 0)) throw new KnowledgeError(400, '找不到本标签页的归档消息');
    const target: KnowledgeScope = scope === 'project' ? { scope, projectId } : { scope };
    const item = await writeKnowledge(target, input satisfies KnowledgeChange, {
      user_id: userId, project_id: projectId, tab_id: source.id, ...(message_id ? { message_id } : {}),
    });
    broadcastEphemeral({ type: 'knowledge.changed', session_id: source.id, project_id: projectId, data: { user_id: userId } });
    return { item };
  }));
}

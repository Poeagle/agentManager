import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { isAdmin, userOwnsProject } from '../auth.js';
import { getDb } from '../db/index.js';
import { getKnowledge, getKnowledgeProposal, KnowledgeError, listKnowledge, listKnowledgeProposals, proposeKnowledge,
  reviewKnowledge, type KnowledgeChange, type KnowledgeScope } from '../services/shared-knowledge.js';
import { userHasPermission } from '../services/rbac.js';
import { readTabConversationMemory } from '../services/tab-conversation-memory.js';

const safeId = z.string().regex(/^[\w-]{1,100}$/);
const itemId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const proposalId = z.string().regex(/^[a-f0-9]{32}$/);
const memoryId = z.string().regex(/^[1-9]\d{0,9}-[a-f0-9]{32}$/);
const kind = z.enum(['memory', 'skill']);
const revision = z.number().int().min(1).max(999999999);
const selector = { scope: z.enum(['platform', 'project']).default('project'), project_id: safeId.optional() };
const browse = { kind: kind.optional(), q: z.string().trim().min(1).max(160).optional(),
  limit: z.string().regex(/^[1-9]\d?$/).transform(Number).pipe(z.number().max(50)).default(20) };
const projectQuery = z.object(selector).strict();
const browserList = z.object({ ...selector, ...browse }).strict();
const itemParams = z.object({ kind, id: itemId });
const proposalParams = z.object({ id: proposalId });
const detailQuery = z.object({ ...selector, revision: z.string().regex(/^[1-9]\d{0,8}$/).transform(Number).optional() }).strict();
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
const publish = z.object({ decision: z.enum(['publish', 'reject']), note: z.string().trim().max(600).optional() }).strict();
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
  if (query.scope === 'platform') {
    const canPublish = userHasPermission(userId, 'settings', 'write');
    return { scope: { scope: 'platform' } as KnowledgeScope, canPublish, canPropose: canPublish };
  }
  if (!query.project_id) throw new KnowledgeError(400, '请指定项目');
  const project = getDb().prepare('SELECT owner_id FROM projects WHERE id=?').get(query.project_id) as { owner_id: string | null } | undefined;
  if (!project || !userOwnsProject(userId, query.project_id)) throw new KnowledgeError(404, '项目不可访问');
  const canPublish = project.owner_id === userId || isAdmin(userId);
  return { scope: { scope: 'project', projectId: query.project_id } as KnowledgeScope, canPublish,
    canPropose: userHasPermission(userId, 'agent_api', 'write') };
}

export const sharedKnowledgeRoutes: FastifyPluginAsync = async app => {
  app.get('/knowledge', (req, reply) => respond(reply, async () => {
    const query = parse(browserList, req.query);
    const access = browserAccess(req.user!.id, query);
    return { items: await listKnowledge(access.scope, query, access.canPublish), can_publish: access.canPublish, can_propose: access.canPropose };
  }));

  app.get('/knowledge/items/:kind/:id', (req, reply) => respond(reply, async () => {
    const params = parse(itemParams, req.params);
    const query = parse(detailQuery, req.query);
    const access = browserAccess(req.user!.id, query);
    if (query.revision !== undefined && !access.canPublish) throw new KnowledgeError(403, '仅发布者可查看历史版本');
    const result = await getKnowledge(access.scope, params.kind, params.id, access.canPublish, query.revision);
    if (!result) throw new KnowledgeError(404, '找不到共享知识条目');
    return result;
  }));

  app.post('/knowledge/proposals', (req, reply) => respond(reply, async () => {
    const access = browserAccess(req.user!.id, parse(projectQuery, req.query));
    if (!access.canPropose) throw new KnowledgeError(403, '缺少提交共享知识提案的权限');
    const { message_id, ...input } = parse(change, req.body);
    if (message_id) throw new KnowledgeError(400, '归档消息引用必须由所属标签页提交');
    return { proposal: await proposeKnowledge(access.scope, input, { user_id: req.user!.id }) };
  }));

  app.get('/knowledge/proposals', (req, reply) => respond(reply, async () => {
    const access = browserAccess(req.user!.id, parse(projectQuery, req.query));
    if (!access.canPublish) throw new KnowledgeError(403, '缺少审核权限');
    return { proposals: await listKnowledgeProposals(access.scope) };
  }));

  app.get('/knowledge/proposals/:id', (req, reply) => respond(reply, async () => {
    const access = browserAccess(req.user!.id, parse(projectQuery, req.query));
    if (!access.canPublish) throw new KnowledgeError(403, '缺少审核权限');
    const data = await getKnowledgeProposal(access.scope, parse(proposalParams, req.params).id);
    if (!data) throw new KnowledgeError(404, '找不到提案');
    return data;
  }));

  app.post('/knowledge/proposals/:id/review', (req, reply) => respond(reply, async () => {
    const access = browserAccess(req.user!.id, parse(projectQuery, req.query));
    if (!access.canPublish) throw new KnowledgeError(403, '缺少审核权限');
    const { decision, note } = parse(publish, req.body);
    return { proposal: await reviewKnowledge(access.scope, parse(proposalParams, req.params).id, decision, req.user!.id, note) };
  }));

  app.post('/knowledge/promote', (req, reply) => respond(reply, async () => {
    const input = parse(promotion, req.body);
    const author = req.user!.id;
    const access = browserAccess(author, { scope: 'project', project_id: input.project_id });
    if (!access.canPublish) throw new KnowledgeError(403, '仅项目管理者可为平台提交推广提案');
    const original = await getKnowledge(access.scope, input.source_kind, input.source_id);
    if (!original || original.item.revision !== input.source_revision) throw new KnowledgeError(409, '项目条目已变化，请复查来源后推广');
    if (input.change.kind !== input.source_kind || input.change.message_id) throw new KnowledgeError(400, '推广条目类型或来源无效');
    const source = { user_id: author, project_id: input.project_id, item_id: input.source_id, item_revision: input.source_revision };
    return { proposal: await proposeKnowledge({ scope: 'platform' }, input.change, source) };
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
    const result = await getKnowledge(params.scope === 'project'
      ? { scope: 'project', projectId: scopeFor(req).projectId } : { scope: 'platform' }, params.kind, params.id);
    if (!result) throw new KnowledgeError(404, '找不到已发布的共享知识条目');
    return result;
  }));

  app.post('/knowledge/:scope/proposals', (req, reply) => respond(reply, async () => {
    const { scope } = parse(z.object({ scope: selector.scope }), req.params);
    const { userId, projectId, source } = scopeFor(req);
    if (scope === 'platform' && !userHasPermission(userId, 'settings', 'write')) throw new KnowledgeError(403, '缺少提交平台级提案的权限');
    const { message_id, ...input } = parse(change, req.body);
    if (message_id && !await readTabConversationMemory(source.id, message_id, 0)) throw new KnowledgeError(400, '找不到本标签页的归档消息');
    const target: KnowledgeScope = scope === 'project' ? { scope, projectId } : { scope };
    return { proposal: await proposeKnowledge(target, input satisfies KnowledgeChange, {
      user_id: userId, project_id: projectId, tab_id: source.id, ...(message_id ? { message_id } : {}),
    }) };
  }));
}

import {recordMemoryUse} from '../services/shared-knowledge.js';
import {taskKey,reviewedTask} from '../services/agent-working-memory.js';
import {useOutcome,tabId} from './agent-docs-inputs.js';
import { verifyMemoryDiagram } from '../services/memory-diagrams.js';
import { changeDream, readDream, readDreamSummary } from '../services/knowledge-dreams.js';
import { dreamCommand } from './dream-inputs.js';
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { stillAuthorizedRead, isAdmin, userHasProjectLevel, userOwnsProject, userProjectIds } from '../auth.js';
import { getDb } from '../db/index.js';
import { knowledgeTitleKey, getKnowledge, getLegacyKnowledgeDraft, KnowledgeError, listGrantedKnowledge, listKnowledge, listLegacyKnowledgeDrafts,
  listTabKnowledgeChanges, withTabKnowledgeChange, readTabKnowledgeChange, saveLegacyKnowledgeDraft, searchTabKnowledge, writeKnowledge,
  changeManagedPersonalKnowledgeGrant, canUsePrivateKnowledgeTab, claimPrivateKnowledgeTab, deferMemoryMaintenance, isPrivateKnowledge, isProjectKnowledge, readableKnowledgeScope, resolveKnowledgeScope, permanentlyDeleteMemory, type KnowledgeChange, type KnowledgeScopeName } from '../services/shared-knowledge.js';
import { requirePermission, userHasPermission } from '../services/rbac.js';
import { archivedRequestId } from '../services/tab-conversation-memory.js';
import { broadcastEphemeral } from '../services/event-store.js';
import { agentDocsTabAccessible } from '../services/agent-docs.js';
import { getSession, type Session } from '../services/session-manager.js';
import { isValidSkillName, readPlatformSkill, readSharedSkillPackage } from '../services/platform-skills.js';
import { canReceivePersonalKnowledge, personalKnowledgeRecipients, personalKnowledgeScopes, setPersonalKnowledgeAccess } from '../services/personal-knowledge-access.js';
import { recordKnowledgeRead, withKnowledgeReadCounts } from '../services/knowledge-usage.js';
import { sendSkillPackageResult } from './skills.js';

import { knowledgeChangeFields, knowledgeKind as kind, knowledgePageSize, knowledgeScope, knowledgeKeywordHint, knowledgeWriteFields as writeFields, preferenceSignal, observationSignal, memoryDeferFields, memoryMergeSources,
  inputErrorFields, positiveDecimal, positiveRevision as revision, searchText, searchTextOrEmpty, workspaceProjects, tabId as safeId } from './agent-docs-inputs.js';

const draftId = z.string().regex(/^[a-f0-9]{32}$/);
const selector = { scope: knowledgeScope.default('project'), project_id: safeId.optional() };
const browse = { kind: kind.optional(), q: searchText.optional(),
  limit: z.string().regex(positiveDecimal).transform(Number).pipe(knowledgePageSize).default(20) };
const projectQuery = z.object(selector).strict();
const listOffset = z.string().regex(/^\d+$/).transform(Number).pipe(z.number().int().nonnegative()).default(0);
const browserList = z.object({ ...selector, ...browse, offset: listOffset, preview: z.literal('1').optional() }).strict();
const itemParams = z.object({ kind, id: knowledgeChangeFields.item_id });
const draftParams = z.object({ id: draftId });
const revisionQuery = z.string().regex(positiveDecimal).transform(Number).pipe(revision).optional();
const detailQuery = z.object({ ...selector, revision: revisionQuery, owner_id: safeId.optional() }).strict();
const fileQuery = { file: z.string().max(500).optional(), download: z.literal('1').optional() };
const agentDetail = z.object({ revision: revisionQuery, history: z.literal('1').optional(), project_id: safeId.optional(), owner_id: safeId.optional() }).strict();
const changeParams = itemParams.extend({ tabId: safeId, scope: selector.scope, revision: revisionQuery });
const abilityQuery = z.object({ read_match: z.literal('1').optional(), scope: knowledgeScope.optional(), project_id: safeId.optional(), ...browse, offset: listOffset,
  q: searchTextOrEmpty.optional(), limit: browse.limit.default(5) }).strict();
const changeBase = { ...knowledgeChangeFields, kind };
const change = z.discriminatedUnion('operation', [
  z.object({ ...changeBase, operation: z.literal('write'), ...writeFields, preference_signal: preferenceSignal.optional() }).strict(),
  z.object({ ...changeBase, operation: z.literal('archive') }).strict(),
  z.object({ ...changeBase, operation: z.literal('restore'), revision }).strict(),
]);
const purge = z.strictObject({ ...knowledgeChangeFields, kind: z.literal('memory'), operation: z.literal('purge') }).omit({ message_id: true });
const browserChange = z.discriminatedUnion('operation', [...change.options, purge]);
const agentChange = z.discriminatedUnion('operation', [
  change.options[0].extend({retention:z.enum(['decision','requested','skip']).optional()}),
  change.options[1],change.options[2],purge,
  z.strictObject({...changeBase,kind:z.literal('memory'),operation:z.literal('use'),outcome:useOutcome,result_message_id:tabId.optional()}),
  z.strictObject({ ...changeBase, kind:z.literal('memory'), operation:z.literal('observe'),
    preference_signal:observationSignal }),
  z.strictObject({ ...changeBase, kind: z.literal('memory'), operation: z.literal('merge'), ...writeFields, merge_sources: memoryMergeSources }),
  z.strictObject({ operation: z.literal('defer'), ...memoryDeferFields }),
]);
const promotion = z.object({
  project_id: safeId, source_kind: kind, source_id: itemParams.shape.id, source_revision: revision,
  change: z.object({ ...changeBase, operation: z.literal('write'), ...writeFields }).strict(),
}).strict();
const accessQuery = z.strictObject({ scope: z.enum(personalKnowledgeScopes), kind, item_id: z.string().refine(isValidSkillName),
  project_id: safeId.optional() }).refine(input => (input.scope === 'private-project') === !!input.project_id, { path: ['project_id'] })
  .refine(input => input.scope !== 'personal' || input.kind === 'skill', { path: ['kind'] })
  .refine(input => input.scope === 'personal' || knowledgeChangeFields.item_id.safeParse(input.item_id).success, { path: ['item_id'] });
const changeAccess = z.strictObject({ user_id: safeId, allowed: z.boolean() });

async function respond<T>(reply: FastifyReply, task: () => Promise<T>) {
  reply.header('Cache-Control', 'private, no-store');
  try { return await task(); } catch (error) {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: '共享知识请求参数无效' + knowledgeKeywordHint(error), fields: inputErrorFields(error) });
    if (error instanceof KnowledgeError) return reply.code(error.statusCode).send({ error: error.message });
    throw error;
  }
}

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  return schema.parse(input);
}

function knowledgeAccess(userId: string, query: z.output<typeof projectQuery>) {
  if (!userHasPermission(userId, 'agent_api', 'read')) throw new KnowledgeError(403, '缺少共享知识读取权限');
  const platformWrite = userHasPermission(userId, 'settings', 'write');
  const personal = isPrivateKnowledge(query.scope);
  const apiWrite = userHasPermission(userId, 'agent_api', 'write');
  const scope = resolveKnowledgeScope(query.scope, query.project_id, userId);
  if (!isProjectKnowledge(query.scope)) {
    return { scope: scope!, canWrite: personal ? apiWrite : platformWrite, canRecover: !personal && platformWrite, canPromote: false };
  }
  if (!query.project_id || !scope) throw new KnowledgeError(400, '请指定项目');
  const project = getDb().prepare('SELECT owner_id FROM projects WHERE id=?').get(query.project_id) as { owner_id: string | null } | undefined;
  if (!project || !userOwnsProject(userId, query.project_id)) throw new KnowledgeError(404, '项目不可访问');
  const canWrite = apiWrite && userHasProjectLevel(userId,query.project_id,'write');
  const managesProject = project.owner_id === userId || isAdmin(userId);
  return { scope, canWrite,
    canRecover: !personal && canWrite && managesProject, canPromote: !personal && canWrite && managesProject && platformWrite };
}

function canPurgeMemory(userId: string, scope: KnowledgeScopeName, projectId?: string | null) {
  return userHasPermission(userId, scope === 'platform' ? 'settings' : 'agent_api', 'write')
    && (scope !== 'project' || userHasProjectLevel(userId, projectId, 'delete'));
}

function registerPersonalKnowledgeAccess(app: FastifyInstance, accessActor: (req: FastifyRequest, reply: FastifyReply) => SourceScope | undefined) {
  async function ownedAccessResource(actor: SourceScope, req: FastifyRequest, allowArchived = false) {
    const { userId, source } = actor;
    const query = req.query as Record<string, unknown>;
    const projectKey = query.scope === 'private-project' && query.project_id === undefined && actor.projectId ? { project_id: actor.projectId } : {};
    const { scope, kind, item_id: itemId, project_id: projectId } = parse(accessQuery, { ...query, ...projectKey });
    let revision: number | undefined;
    if (scope === 'personal') {
      if (!await readPlatformSkill(userId, scope, itemId, {})) throw new KnowledgeError(404, '找不到你拥有的个人条目');
    } else {
      const item = await getKnowledge(knowledgeAccess(userId, { scope, project_id: projectId }).scope, kind, itemId, { history: allowArchived });
      if (!item) throw new KnowledgeError(404, '找不到你拥有的个人条目');
      revision = item.item.revision;
    }
    if (source && !claimPrivateKnowledgeTab(source.id, userId)) throw new KnowledgeError(403, '当前会话无法管理个人知识授权');
    return { scope, kind, itemId, projectId, revision };
  }

  app.get('/knowledge/access', (req, reply) => respond(reply, async () => {
    const actor = accessActor(req, reply);
    if (!actor) return;
    return personalKnowledgeRecipients(actor.userId, await ownedAccessResource(actor, req, true));
  }));

  app.put('/knowledge/access', (req, reply) => respond(reply, async () => {
    const actor = accessActor(req, reply);
    if (!actor) return;
    const { user_id: recipientId, allowed } = parse(changeAccess, req.body);
    const ownerId = actor.userId;
    const ref = await ownedAccessResource(actor, req, !allowed);
    if (allowed && !await canReceivePersonalKnowledge(ownerId, recipientId, ref.projectId)) {
      throw new KnowledgeError(404, '该用户无法接收这项授权');
    }
    if (ref.scope === 'personal') setPersonalKnowledgeAccess(ownerId, ref, recipientId, allowed);
    else await changeManagedPersonalKnowledgeGrant(knowledgeAccess(ownerId, {
      scope: ref.scope, project_id: ref.projectId,
    }).scope, ref.kind, ref.itemId, recipientId, allowed, ref.revision);
    return personalKnowledgeRecipients(ownerId, ref);
  }));
}

type LiveActor = (req: FastifyRequest) => SourceScope | undefined;

// Pin the selection once. Recheck both the delegation and the same target after async work.
function knowledgeWriteAccess(req: FastifyRequest, actor: SourceScope, selection: z.output<typeof projectQuery>, liveActor?: LiveActor) {
  const { scope } = selection;
  if (!isProjectKnowledge(scope) && selection.project_id) throw new KnowledgeError(400,'平台范围不接受 project_id');
  const project_id = isProjectKnowledge(scope) ? selection.project_id ?? actor.projectId ?? undefined : undefined;
  function authorize() {
    const current = liveActor ? liveActor(req) : actor;
    if (!current || current.userId !== actor.userId || current.source?.id !== actor.source?.id || current.projectId !== actor.projectId)
      throw new KnowledgeError(403,'agent 授权已变化');
    const access = knowledgeAccess(actor.userId,{scope,project_id});
    if (!access.canWrite) throw new KnowledgeError(403,'缺少知识写权限');
    if (isPrivateKnowledge(scope) && (current.privateKnowledgeAllowed === false ||
      (current.source && !canUsePrivateKnowledgeTab(current.source.id,current.userId)))) throw new KnowledgeError(403,'当前会话无法使用个人知识');
    return access.scope;
  }
  const target = authorize();
  if (isPrivateKnowledge(scope) && actor.source && !claimPrivateKnowledgeTab(actor.source.id,actor.userId))
    throw new KnowledgeError(403,'当前会话无法使用个人知识');
  return {target, authorize};
}

function registerDreams(app: FastifyInstance, actorFor: (req: FastifyRequest) => SourceScope, liveActor?: LiveActor) {
  const body = z.strictObject({version:z.number().int().nonnegative(), command:dreamCommand});
  const handle = (req:FastifyRequest, reply:FastifyReply) => respond(reply,async () => {
    const actor = actorFor(req);
    const query = !actor.source && req.method==='GET'
      ? parse(projectQuery.extend({view:z.literal('summary').optional()}),req.query)
      : parse(projectQuery,req.query);
    const {target:scope,authorize} = knowledgeWriteAccess(req,actor,query,liveActor);
    if (req.method !== 'POST') {
      const result = 'view' in query && query.view==='summary' ? await readDreamSummary(scope,actor.userId) : await readDream(scope,actor.userId);
      authorize();
      return result;
    }
    const {version,command} = parse(body,req.body);
    return changeDream(scope,actor.userId,version,command,'manual',Date.now(),authorize);
  });
  app.get('/knowledge/dreams',handle);
  app.post('/knowledge/dreams',handle);
}

export const sharedKnowledgeRoutes: FastifyPluginAsync = async app => {
  registerDreams(app,req => ({userId:req.user!.id}));
  registerPersonalKnowledgeAccess(app, (req, reply) => requirePermission(req, reply, 'agent_api', 'write') ? { userId: req.user!.id } : undefined);

  function sourceTab(req: FastifyRequest, tabId: string) {
    const session = getSession(tabId);
    if (!session?.project_id || session.created_by_user_id !== req.user!.id || !agentDocsTabAccessible(session)) {
      throw new KnowledgeError(404, 'agent 不可访问');
    }
    return { id: session.id, projectId: session.project_id, conversationStartedAt: session.created_at, userId: req.user!.id };
  }

  app.get('/knowledge/tabs/:tabId/changes', (req, reply) => respond(reply, async () => {
    const { tabId } = parse(z.object({ tabId: safeId }), req.params);
    const tab = sourceTab(req, tabId);
    return { changes: await listTabKnowledgeChanges(tab.id, tab.projectId, tab.conversationStartedAt, tab.userId) };
  }));

  app.get('/knowledge/tabs/:tabId/changes/:scope/:kind/:id/:revision', (req, reply) => respond(reply, async () => {
    const { tabId, scope, kind, id, revision } = parse(changeParams, req.params);
    const tab = sourceTab(req, tabId);
    const target = resolveKnowledgeScope(scope, tab.projectId, tab.userId)!;
    const data = revision && await readTabKnowledgeChange(target, tab.id, kind, id, revision);
    if (!data) throw new KnowledgeError(404, '找不到该 agent 的变更记录');
    return data;
  }));

  app.get('/knowledge/tabs/:tabId/changes/:scope/skill/:id/:revision/files', (req, reply) => respond(reply, async () => {
    const { tabId, scope, id, revision } = parse(changeParams.omit({ kind: true }), req.params);
    const query = parse(z.strictObject(fileQuery), req.query);
    const tab = sourceTab(req, tabId);
    const target = resolveKnowledgeScope(scope, tab.projectId, tab.userId)!;
    const result = revision === undefined ? undefined : await withTabKnowledgeChange(target, tab.id, 'skill', id, revision, ({ version, bodyPath, isCurrent }) => {
      if (!isCurrent) throw new KnowledgeError(404, '此 Skill 的正文已被后续保存覆盖');
      return readSharedSkillPackage(bodyPath, version.title, { file: query.file, download: query.download === '1', includeFilePath: true });
    });
    return sendSkillPackageResult(reply, result, query.file);
  }));

  async function listForBrowser(userId:string, query:z.output<typeof browserList>) {
    const access = knowledgeAccess(userId, query);
    const includePreview = query.preview === '1';
    const availableGrants = await listGrantedKnowledge(access.scope, { ...query, limit: query.offset + query.limit }, { includePreview });
    const granted = availableGrants.slice(query.offset);
    const ownLimit = query.limit - granted.length;
    const items = ownLimit ? await listKnowledge(access.scope, { ...query, limit: ownLimit }, {
      includeArchived: access.canWrite, includePreview, offset: Math.max(query.offset - availableGrants.length, 0),
    }) : [];
    return { items: [...granted, ...withKnowledgeReadCounts(access.scope, items)], can_write: access.canWrite,
      can_recover_drafts: access.canRecover, can_promote: access.canPromote,
      can_purge_memory: access.canWrite && canPurgeMemory(userId, query.scope, query.project_id) };
  }

  app.get('/knowledge', (req, reply) => respond(reply, () =>
    listForBrowser(req.user!.id,parse(browserList,req.query))));

  const workspaceQuery=z.strictObject({
    project_ids:workspaceProjects, scope:z.enum(['project','private-project']), view:z.enum(['memory','skill','dreams','drafts']),
  });
  app.get('/knowledge/workspace',(req,reply)=>respond(reply,async()=>{
    const {project_ids,scope,view}=parse(workspaceQuery,req.query);
    const userId=req.user!.id;
    const projects=await Promise.all(project_ids.map(async project_id=>{
      try {
        const query={scope,project_id};
        let data;
        if(view==='drafts'){
          data=await legacyDrafts(userId,query);
        } else if(view==='dreams'){
          const access=knowledgeAccess(userId,query);
          if(!access.canWrite)throw new KnowledgeError(403,'缺少知识写权限');
          data=await readDreamSummary(access.scope,userId);
        } else {
          data=await listForBrowser(userId,{...query,kind:view,limit:50,offset:0,preview:view==='memory'?'1':undefined});
        }
        return {project_id,data};
      } catch(error) {
        return {project_id,error:error instanceof KnowledgeError?error.statusCode:500};
      }
    }));
    if(!stillAuthorizedRead(req))throw new KnowledgeError(403,'读取权限已变化');
    return {projects:projects.map(row=>row.data && !userOwnsProject(userId,row.project_id)
      ? {project_id:row.project_id,error:404} : row)};
  }));

  async function browserItemScope(userId: string, query: z.output<typeof detailQuery>, kind: 'memory' | 'skill', id: string) {
    const access = knowledgeAccess(userId, query);
    if (query.revision !== undefined && (!access.canWrite || query.owner_id)) throw new KnowledgeError(403, '缺少按变更编号读取的权限');
    const scope = await readableKnowledgeScope(query.scope, kind, id, query.project_id, userId, query.owner_id);
    if (!scope) throw new KnowledgeError(404, '找不到共享知识条目');
    return { scope, history: access.canWrite && !query.owner_id };
  }

  app.get('/knowledge/items/:kind/:id', (req, reply) => respond(reply, async () => {
    const params = parse(itemParams, req.params);
    const query = parse(detailQuery, req.query);
    const access = await browserItemScope(req.user!.id, query, params.kind, params.id);
    const result = await getKnowledge(access.scope, params.kind, params.id, { history: access.history, revision: query.revision, includeBodyPath: !query.owner_id });
    if (!result) throw new KnowledgeError(404, '找不到共享知识条目');
    return { ...result, item: withKnowledgeReadCounts(access.scope, [result.item])[0] };
  }));

  app.get('/knowledge/items/skill/:id/files', (req, reply) => respond(reply, async () => {
    const { id } = parse(itemParams.pick({ id: true }), req.params);
    const query = parse(detailQuery.extend(fileQuery), req.query);
    const access = await browserItemScope(req.user!.id, query, 'skill', id);
    const result = await getKnowledge(access.scope, 'skill', id, { history: access.history, revision: query.revision, includeBodyPath: true });
    if (!result?.body_path || result.item.archived) throw new KnowledgeError(404, '找不到当前的共享 Skill');
    const file = await readSharedSkillPackage(result.body_path, result.item.title, { file: query.file, download: query.download === '1', includeFilePath: !query.owner_id });
    return sendSkillPackageResult(reply, file, query.file);
  }));

  app.post('/knowledge/revisions', (req, reply) => respond(reply, async () => {
    const userId = req.user!.id;
    const selection = parse(projectQuery, req.query);
    const access = knowledgeAccess(userId, selection);
    if (!access.canWrite) throw new KnowledgeError(403, '缺少共享知识写权限');
    const parsed = parse(browserChange, req.body);
    if (parsed.operation === 'purge') {
      if (!canPurgeMemory(userId, selection.scope, selection.project_id)) throw new KnowledgeError(403, '缺少记忆永久删除权限');
      return permanentlyDeleteMemory(access.scope, parsed, userId);
    }
    const { message_id, ...input } = parsed;
    if (message_id) throw new KnowledgeError(400, '归档消息引用必须由所属 agent 提交');
    return { item: await writeKnowledge(access.scope, input, { user_id: req.user!.id }) };
  }));

  async function legacyDrafts(userId:string,query:z.output<typeof projectQuery>) {
    const access = knowledgeAccess(userId,query);
    if (!access.canRecover) throw new KnowledgeError(403, '缺少读取旧版草稿的权限');
    return { drafts: await listLegacyKnowledgeDrafts(access.scope) };
  }
  app.get('/knowledge/drafts', (req, reply) => respond(reply, () =>
    legacyDrafts(req.user!.id, parse(projectQuery, req.query))));

  app.get('/knowledge/drafts/:id', (req, reply) => respond(reply, async () => {
    const access = knowledgeAccess(req.user!.id, parse(projectQuery, req.query));
    if (!access.canRecover) throw new KnowledgeError(403, '缺少读取旧版草稿的权限');
    const data = await getLegacyKnowledgeDraft(access.scope, parse(draftParams, req.params).id);
    if (!data) throw new KnowledgeError(404, '找不到旧版草稿');
    return data;
  }));

  app.post('/knowledge/drafts/:id/save', (req, reply) => respond(reply, async () => {
    const access = knowledgeAccess(req.user!.id, parse(projectQuery, req.query));
    if (!access.canRecover) throw new KnowledgeError(403, '缺少保存旧版草稿的权限');
    return { item: await saveLegacyKnowledgeDraft(access.scope, parse(draftParams, req.params).id, req.user!.id) };
  }));

  app.post('/knowledge/promote', (req, reply) => respond(reply, async () => {
    const input = parse(promotion, req.body);
    const author = req.user!.id;
    const access = knowledgeAccess(author, { scope: 'project', project_id: input.project_id });
    if (!access.canPromote) throw new KnowledgeError(403, '推广需要项目管理权限和平台设置写权限');
    const original = await getKnowledge(access.scope, input.source_kind, input.source_id);
    if (!original || original.item.revision !== input.source_revision) throw new KnowledgeError(409, '项目条目已变化，请复查来源后推广');
    if (input.change.kind !== input.source_kind || input.change.message_id) throw new KnowledgeError(400, '推广条目类型或来源无效');
    const source = { user_id: author, project_id: input.project_id, item_id: input.source_id, item_revision: input.source_revision };
    return { item: await writeKnowledge({ scope: 'platform' }, input.change, source) };
  }));
};

type SourceScope = { userId: string; privateKnowledgeAllowed?: boolean; projectId?: string | null; source?: Pick<Session, 'id' | 'created_at'> };

function knowledgeReadProject(scope: SourceScope, projectId?: string, selection?: KnowledgeScopeName) {
  if (!projectId) {
    if (!scope.projectId && selection && isProjectKnowledge(selection)) throw new KnowledgeError(422, '项目共享知识需要指定 project_id 或在项目 agent 内查询');
    return scope.projectId ?? undefined;
  }
  if (selection && !isProjectKnowledge(selection)) throw new KnowledgeError(400, '平台共享知识无需指定项目');
  if (!userProjectIds(scope.userId).has(projectId)) throw new KnowledgeError(404, '找不到项目');
  return projectId;
}

export function registerAgentKnowledgeRoutes(app: FastifyInstance, scopeFor: (req: FastifyRequest) => SourceScope, liveActor: LiveActor) {
  registerDreams(app,scopeFor,liveActor);
  registerPersonalKnowledgeAccess(app, req => {
    const actor = scopeFor(req);
    if (!userHasPermission(actor.userId, 'agent_api', 'write') || actor.privateKnowledgeAllowed === false) {
      throw new KnowledgeError(403, '当前会话无法管理个人知识授权');
    }
    return actor;
  });
  app.get('/knowledge', (req, reply) => respond(reply, async () => {
    const query = parse(abilityQuery, req.query);
    const actor = scopeFor(req);
    const projectId = knowledgeReadProject(actor, query.project_id, query.scope);
    const userId = actor.privateKnowledgeAllowed === false ? undefined : actor.userId;
    if (query.read_match && (!query.scope || !query.q || query.offset || query.kind !== 'memory'))
      throw new KnowledgeError(400, '按标题直读需要记忆作用域、完整标题和首页');
    // Examine at least two matches even for limit=1. Never guess the owner
    // of a title shared by a personal and a granted memory.
    const page = await searchTabKnowledge(projectId, { ...query, read_match: !!query.read_match, projectOnly: !!query.project_id,
      limit: query.read_match ? Math.max(2, query.limit) : query.limit }, userId, actor.source?.id);
    if (!query.read_match) return page;
    const [hit, next] = page.items;
    const key = knowledgeTitleKey(query.q!);
    if (!hit || knowledgeTitleKey(hit.title) !== key || (next && knowledgeTitleKey(next.title) === key)) {
      return page.items.length > query.limit ? {items:page.items.slice(0,query.limit),next_offset:query.limit} : page;
    }
    const ownerId = 'owner_id' in hit && typeof hit.owner_id === 'string' ? hit.owner_id : undefined;
    const target = await readableKnowledgeScope(hit.scope, 'memory', hit.id, projectId, userId, ownerId);
    const entry = target && await getKnowledge(target, 'memory', hit.id);
    if (!target || !entry || entry.item.revision !== hit.revision ||
      ('userId' in target && actor.source && !claimPrivateKnowledgeTab(actor.source.id, actor.userId)))
      throw new KnowledgeError(409, '记忆或访问权已变化，请重新查找');
    return { items:[{...hit, persistence:'persistence' in entry.item ? entry.item.persistence : undefined, content:entry.content, agent_read_count:req.method === 'GET'
      ? recordKnowledgeRead(target,'memory',hit.id) : hit.agent_read_count}] };
  }));

  app.get('/knowledge/:scope/:kind/:id', (req, reply) => respond(reply, async () => {
    const params = parse(itemParams.extend({ scope: selector.scope }), req.params);
    const query = parse(agentDetail, req.query);
    const source = scopeFor(req);
    const projectId = knowledgeReadProject(source, query.project_id, params.scope);
    const history = query.history === '1';
    function checkRead() {
      knowledgeReadProject(source, query.project_id, params.scope);
      if (!history && query.revision === undefined) return;
      const permission = params.scope === 'platform' ? 'settings' : 'agent_api';
      if (query.owner_id || !userHasPermission(source.userId, permission, 'write'))
        throw new KnowledgeError(403, '缺少按变更编号读取的权限');
      if (isProjectKnowledge(params.scope) && !userHasProjectLevel(source.userId,projectId,'write'))
        throw new KnowledgeError(403, '缺少按变更编号读取的权限');
      if (projectId && projectId !== source.projectId &&
          (!source.source ||
           source.privateKnowledgeAllowed === false || !claimPrivateKnowledgeTab(source.source.id, source.userId)))
        throw new KnowledgeError(403, '缺少按变更编号读取的权限');
    }
    checkRead();
    const scope = await readableKnowledgeScope(params.scope, params.kind, params.id, projectId,
      source.privateKnowledgeAllowed === false ? undefined : source.userId, query.owner_id);
    const result = scope && await getKnowledge(scope, params.kind, params.id, { history, revision: query.revision });
    checkRead();
    if (!scope || !result || ('userId' in scope && source.source && !claimPrivateKnowledgeTab(source.source.id, source.userId))) {
      throw new KnowledgeError(404, '找不到当前的知识条目');
    }
    const item = req.method === 'GET' && result.content !== null
      ? { ...result.item, agent_read_count: recordKnowledgeRead(scope, params.kind, params.id) }
      : withKnowledgeReadCounts(scope, [result.item])[0];
    return { ...result, item: query.owner_id ? { ...item, owner_id: query.owner_id } : item };
  }));

  app.post('/knowledge/:scope/revisions', (req, reply) => respond(reply, async () => {
    const { scope } = parse(z.object({ scope: selector.scope }), req.params);
    const actor = scopeFor(req);
    const { userId, source } = actor;
    const query = parse(projectQuery.pick({project_id:true}), req.query);
    if (scope !== 'private-platform' && !actor.projectId && !query.project_id)
      throw new KnowledgeError(422,'写入项目知识需指定 project_id 或在项目 agent 内操作');
    const {target,authorize} = knowledgeWriteAccess(req,actor,{scope,...query},liveActor);
    const projectId = 'projectId' in target ? target.projectId : actor.projectId;
    const parsed = parse(agentChange, req.body);
    const messageId = 'message_id' in parsed ? parsed.message_id : undefined;
    const requestMessage=messageId && source ? await archivedRequestId(source.id,messageId) : null;
    if (messageId && requestMessage===null) throw new KnowledgeError(400, '找不到本 agent 的归档消息');
    if (parsed.operation==='write' && parsed.retention) {
      if (parsed.kind!=='memory') throw new KnowledgeError(400,'retention 仅用于记忆写入');
      if (parsed.retention==='skip') return {skipped:true};
    }
    if (parsed.operation === 'purge') {
      const checkPurge = () => {
        authorize();
        if (!canPurgeMemory(userId, scope, projectId)) throw new KnowledgeError(403, '缺少记忆永久删除权限');
      };
      checkPurge();
      return permanentlyDeleteMemory(target, parsed, userId, checkPurge);
    }
    if (parsed.operation === 'defer') return { threshold_change: await deferMemoryMaintenance(target, userId, parsed, authorize) };
    if (parsed.operation==='use') {
      let task_key:string|undefined;
      if (parsed.result_message_id) {
        if (!source || messageId) throw new KnowledgeError(400,'验收回执和归档消息只能选一个');
        const review=reviewedTask(source.id,userId,parsed.result_message_id);
        if (!review) throw new KnowledgeError(404,'找不到已验收的任务');
        if (parsed.outcome!==(review.verdict==='accepted'?'passed':'failed')) throw new KnowledgeError(409,'反馈与验收结果不一致');
        task_key=review.task_key ?? undefined;
      } else if (source && (!messageId || requestMessage)) {
        task_key=await taskKey(source.id,requestMessage ?? undefined).catch(()=>undefined);
      }
      return {feedback:await recordMemoryUse(target,parsed,{user_id:userId,tab_id:source?.id,task_key},authorize)};
    }
    const { message_id, ...input } = parsed;
    if ((input.operation==='write' || input.operation==='merge') && input.kind==='memory' && input.content.length<=2400) {
      if (!await verifyMemoryDiagram(input.content)) throw new KnowledgeError(400,'Mermaid 未通过渲染检查，请核对语法或改用简表。');
    }
    const { memory_maintenance, ...item } = await writeKnowledge(target, input satisfies KnowledgeChange, {
      user_id: userId, project_id: projectId ?? undefined, tab_id: source?.id, ...(message_id ? { message_id,...(requestMessage && {request_message_id:requestMessage}) } : {}),
    }, source?.created_at, true, authorize);
    if (source) broadcastEphemeral({ type: 'knowledge.changed', session_id: source.id, project_id: projectId ?? undefined, data: { user_id: userId } });
    return { item, ...(memory_maintenance && { memory_maintenance: { scope, ...memory_maintenance } }) };
  }));
}

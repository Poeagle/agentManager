import {sessionAgentId} from '../services/agents/registry.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { readSessionCookie, userCanUseSessionTool, userProjectIds } from '../auth.js';
import { conversationFeedback, deleteAgentFeedback, feedbackClueRequestId, listAgentFeedback, readAgentFeedback, saveAgentFeedback } from '../services/agent-feedback.js';
import { requirePermission, userHasPermission } from '../services/rbac.js';
import { nativeConversationId } from '../services/session-identity.js';
import { getSession } from '../services/session-manager.js';
import { claimPrivateKnowledgeTab } from '../services/shared-knowledge.js';
import { inputErrorFields, tabId } from './agent-docs-inputs.js';
import { feedbackReview, feedbackSelection, feedbackSelectionErrors, feedbackText, feedbackClueFields, feedbackFilters, feedbackId, feedbackRevision, feedbackWriteFields } from './agent-feedback-inputs.js';

const write = z.strictObject(feedbackWriteFields).superRefine((input,ctx) => {
  if (!feedbackSelection.safeParse(input).success) {
    for (const field of feedbackSelectionErrors(input)) ctx.addIssue({code:'custom',path:[field],message:'Invalid feedback selector'});
  }
});

const verify = z.strictObject({record_id:feedbackId,base_revision:feedbackRevision,review:feedbackReview});
const clueWrite = z.strictObject({ review:feedbackWriteFields.review, request_id: feedbackWriteFields.request_id, ...feedbackClueFields });

const list = z.strictObject({
  ...feedbackFilters,
  before: z.string().regex(/^\d{1,16}$/).transform(Number).pipe(feedbackFilters.before.unwrap()).optional(),
  limit: z.string().regex(/^\d{1,2}$/).transform(Number).pipe(feedbackFilters.limit.unwrap()).default(12),
}).refine(value => !value.from || !value.to || Date.parse(value.from) < Date.parse(value.to), { path: ['to'], message: 'to must be later than from' });
const read = z.strictObject({ scope: feedbackFilters.scope });
const remove = z.strictObject({ base_revision: feedbackRevision });

interface Actor {
  userId: string;
  source?: { id: string; project_id?: string | null };
  privateKnowledgeAllowed?: boolean;
  messageId?: string;
}

export function registerAgentFeedbackRoutes(app: FastifyInstance, actorFor: (request: FastifyRequest) => Actor) {
  function review(actor: Actor, scope: 'mine' | 'platform' | undefined) {
    if (actor.privateKnowledgeAllowed === false) return;
    const allUsers = scope === 'platform';
    if (allUsers && !userHasPermission(actor.userId, 'settings', 'write')) return;
    return { userId: actor.userId, allUsers, projectIds: userProjectIds(actor.userId) };
  }

  function protectTranscript(actor: Actor) {
    return !actor.source || claimPrivateKnowledgeTab(actor.source.id, actor.userId);
  }

  app.post('/feedback', { bodyLimit: 96 * 1024 }, async (req, reply) => {
    const actor = actorFor(req);
    const tab = actor.source && getSession(actor.source.id);
    const source = { userId: actor.userId, tabId: actor.source?.id ?? null, projectId: actor.source?.project_id ?? null,
      nativeId: tab ? nativeConversationId(tab) : null };
    const verification = verify.safeParse(req.body);
    if (verification.success) {
      const access = review(actor, 'mine');
      if (!access || !protectTranscript(actor)) return reply.code(403).send({error:'请在个人会话复验自己的反馈'});
      const {record_id,base_revision,review:check}=verification.data;
      const result=saveAgentFeedback(source,{recordId:record_id,projectIds:access.projectIds},undefined,base_revision,check);
      if ('error' in result) return reply.code(result.status).send({error:result.error});
      return {record:result.record};
    }
    if (typeof req.body !== 'object' || req.body === null || !Object.hasOwn(req.body, 'entry')) {
      const input = clueWrite.safeParse(req.body);
      if (!input.success) return reply.code(400).send({ error: '反馈线索参数无效', fields: inputErrorFields(input.error) });
      const { request_id, review:check, ...clue } = input.data;
      const entry = { ...clue, source_message_id: actor.messageId };
      const result = saveAgentFeedback(source, { requestId: request_id ?? feedbackClueRequestId(source, entry) }, entry, undefined, check);
      if ('error' in result) return reply.code(result.status).send({ error: result.error });
      return { record: result.record };
    }
    const input = write.safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: '完整反馈参数无效', fields: inputErrorFields(input.error) });
    const { request_id, record_id, entry, base_revision } = input.data;
    const access = record_id ? review(actor, 'mine') : undefined;
    if (record_id && (!access || !protectTranscript(actor))) return reply.code(403).send({ error: '请在个人会话更新自己的反馈' });
    const selector = record_id && access ? { recordId: record_id, projectIds: access.projectIds } : { requestId: request_id! };
    const result = saveAgentFeedback(source, selector, { ...entry, source_message_id: actor.messageId ?? entry.source_message_id }, base_revision, input.data.review);
    if ('error' in result) return reply.code(result.status).send({ error: result.error });
    return { record: result.record };
  });

  app.get('/feedback', async (req, reply) => {
    const input = list.safeParse(req.query);
    if (!input.success) return reply.code(400).send({ error: '失败经验查询参数无效', fields: inputErrorFields(input.error) });
    const actor = actorFor(req);
    const access = review(actor, input.data.scope);
    if (!access) return reply.code(403).send({ error: '当前用户或会话无权读取该范围的失败经验' });
    const page = listAgentFeedback(access, input.data);
    if (page.records.length && !protectTranscript(actor)) return reply.code(403).send({ error: '请在个人会话整理失败经验' });
    return page;
  });

  app.get<{ Params: { id: string } }>('/feedback/:id', async (req, reply) => {
    const input = read.safeParse(req.query);
    if (!input.success || !feedbackId.safeParse(req.params.id).success) return reply.code(400).send({ error: '失败经验标识或范围无效' });
    const actor = actorFor(req);
    const access = review(actor, input.data.scope);
    if (!access) return reply.code(403).send({ error: '当前用户或会话无权读取该范围的失败经验' });
    const result = readAgentFeedback(access, req.params.id);
    if (!result) return reply.code(404).send({ error: '找不到可读取的失败经验' });
    if (!protectTranscript(actor)) return reply.code(403).send({ error: '请在个人会话整理失败经验' });
    return result;
  });

  app.post<{ Params: { id: string } }>('/feedback/:id/delete', async (req, reply) => {
    const input = remove.safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: '失败经验删除参数无效', fields: inputErrorFields(input.error) });
    if (!feedbackId.safeParse(req.params.id).success) return reply.code(400).send({ error: '失败经验标识无效', fields: ['record_id'] });
    const actor = actorFor(req);
    const access = review(actor, 'mine');
    if (!access || !protectTranscript(actor)) return reply.code(403).send({ error: '请在个人会话删除自己的失败经验' });
    const result = deleteAgentFeedback(access, req.params.id, input.data.base_revision);
    if (result.status !== 200) return reply.code(result.status).send({ error: result.error });
    return { deleted: result.deleted, record_id: result.record_id };
  });
}

/** Browser-only history for the owner of the current native conversation. */
export function registerConversationFeedback(app: FastifyInstance) {
  app.get<{ Params: { id: string }; Querystring: { record_id?: string; native_id?: string } }>('/sessions/:id/feedback', (req, reply) => {
    if (!readSessionCookie(req) || req.headers.authorization) return reply.code(401).send({ error: '请在网页中查看反馈卡片' });
    if (!requirePermission(req, reply, 'agent_api', 'read')) return reply;
    const input = z.strictObject({ record_id: feedbackId.optional(), native_id: feedbackText(160).optional() }).safeParse(req.query);
    if (!input.success || !tabId.safeParse(req.params.id).success) return reply.code(400).send({ error: '反馈卡片参数无效' });
    const userId = req.user!.id;
    const session = getSession(req.params.id);
    if (!session || session.mode !== 'session' || session.created_by_user_id !== userId
      || !userCanUseSessionTool(userId, session.id, sessionAgentId(session), 'session')) {
      return reply.code(404).send({ error: '找不到可查看反馈卡片的会话' });
    }
    reply.header('Cache-Control', 'private, no-store');
    const nativeId = nativeConversationId(session);
    const id = input.data.record_id;
    if (input.data.native_id && input.data.native_id !== nativeId) return reply.code(404).send({ error: '当前会话已变化' });
    const result = nativeId
      ? conversationFeedback({ userId, tabId: session.id, nativeId }, id)
      : id ? undefined : { records: [] };
    return result ?? reply.code(404).send({ error: '找不到反馈卡片' });
  });
}

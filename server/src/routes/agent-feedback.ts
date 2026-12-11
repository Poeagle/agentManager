import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { userProjectIds } from '../auth.js';
import { deleteAgentFeedback, listAgentFeedback, readAgentFeedback, saveAgentFeedback } from '../services/agent-feedback.js';
import { userHasPermission } from '../services/rbac.js';
import { claimPrivateKnowledgeTab } from '../services/shared-knowledge.js';
import { inputErrorFields, tabId } from './agent-docs-inputs.js';

function text(max: number) {
  return z.string().trim().min(1).max(max).regex(/^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]*$/);
}

const feedbackRevision = z.string().regex(/^[a-f0-9]{64}$/);

export const feedbackWriteFields = {
  request_id: tabId.describe('Unique ID for this issue in the current task. Reuse it on retries and when adding evidence to the same record.'),
  base_revision: feedbackRevision.optional().describe('Use the previous save receipt for an update, or the current record revision for an explicitly requested deletion.'),
  entry: z.strictObject({
    title: text(160).regex(/^[^\r\n]+$/),
    trigger: z.enum(['guidance_mismatch', 'recurring_blocker', 'verified_workaround'])
      .describe('Use guidance_mismatch for one evidenced deviation from guidance or execution, recurring_blocker for two reasonable attempts blocked at the same workflow step, or verified_workaround when another path met the stated acceptance condition.'),
    task: text(1600).describe('The original task and its agreed delivery endpoint.'),
    reference: text(1600).optional().describe('Relevant Skill, document or tool, with version, section or command.'),
    expected: text(1600).describe('The agreed acceptance condition for a first-pass delivery.'),
    observed: text(1600).describe('Whether acceptance was reached on the first pass, the step that caused rework or blocked delivery, and the observed evidence.'),
    attempts: text(2400).describe('Material attempts and their results, in order.'),
    outcome: z.enum(['resolved', 'blocked', 'unverified']),
    verification: text(2000).describe('What was actually verified and what evidence or task input is still missing.'),
    improvement: text(1600).describe('The workflow, standard, delivery gate, prompt or input to improve and the check that would verify the change. Mark unconfirmed causes as hypotheses.'),
    source_message_id: tabId.optional(),
  }).refine(entry => entry.trigger !== 'guidance_mismatch' || Boolean(entry.reference),
    { path: ['reference'], message: 'Identify the guidance that produced a different result.' })
    .refine(entry => entry.trigger !== 'verified_workaround' || entry.outcome === 'resolved',
      { path: ['outcome'], message: 'A verified workaround must have a resolved outcome.' }),
};
const write = z.strictObject(feedbackWriteFields);

export const feedbackFilters = {
  scope: z.enum(['mine', 'platform']).optional().describe('For list and read only. Use mine for your own records (the default). Use platform only on explicit request with settings write permission.'),
  project_id: tabId.optional().describe('Filter by project ID. Use none for records without a project.'),
  user_id: tabId.optional(),
  tab_id: tabId.optional().describe('Filter by agent ID. Use none for records without an agent.'),
  from: z.iso.date().optional().describe('Inclusive UTC date, YYYY-MM-DD.'),
  to: z.iso.date().optional().describe('Exclusive UTC date, YYYY-MM-DD.'),
  before: z.number().int().positive().optional().describe('Use next_before to read the next page.'),
  limit: z.number().int().min(1).max(20).optional().describe('Records per page, 1–20. Defaults to 12.'),
};

const list = z.strictObject({
  ...feedbackFilters,
  before: z.string().regex(/^\d{1,16}$/).transform(Number).pipe(feedbackFilters.before.unwrap()).optional(),
  limit: z.string().regex(/^\d{1,2}$/).transform(Number).pipe(feedbackFilters.limit.unwrap()).default(12),
}).refine(value => !value.from || !value.to || value.from < value.to, { path: ['to'], message: 'to must be later than from' });
const read = z.strictObject({ scope: feedbackFilters.scope });
const remove = z.strictObject({ base_revision: feedbackRevision });
export const feedbackId = z.uuid();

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
    const input = write.safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: '失败经验记录参数无效', fields: inputErrorFields(input.error) });
    const actor = actorFor(req);
    const source = { userId: actor.userId, tabId: actor.source?.id ?? null, projectId: actor.source?.project_id ?? null };
    const { request_id, entry, base_revision } = input.data;
    const result = saveAgentFeedback(source, request_id, { ...entry, source_message_id: actor.messageId ?? entry.source_message_id }, base_revision);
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

import { randomUUID } from 'node:crypto';
import type { FastifyError, FastifyPluginAsync } from 'fastify';
import { agentForSession } from '../services/agents/index.js';
import { sessionAgentContext, sessionWorkspacePath } from '../services/agents/session.js';
import { withConversationInput } from '../services/conversation-input-queue.js';
import { decorateConversationAttachments } from '../services/conversation-attachments.js';
import { linkConversationInputs } from '../services/conversation-input-links.js';
import { conversationQuestionReply } from '../services/conversation-question-reply.js';
import { readConversation } from '../services/conversation-reader.js';
import { checkSendGuardSubmission } from '../services/conversation-send-guard.js';
import { rememberFirstSessionTask } from '../services/conversation-session-task.js';
import { sessionPresenter } from '../services/session-labels.js';
import { nativeConversationId } from '../services/session-identity.js';
import { beginSessionAction } from '../services/session-statistics.js';
import { claimTabShareInput, resolveTabShareLink } from '../services/tab-share-links.js';
import { openSharedAttachment, sharedAttachment, sharedNativeImages } from '../services/tab-share-attachments.js';
import { parseBriefContext } from '../shared/conversation-brief.js';
import { automaticConversationContext } from '../shared/conversation-context.js';
import { getSetting } from './settings.js';

const unavailable = { error: '共享链接无效、已过期或已撤销' };
const attachmentUnavailable = { error: '附件不可用' };
const conversationChanged = { error: '对话已变化，请刷新后再发送', submission: 'rejected' };

export const tabShareRoutes: FastifyPluginAsync = async app => {
  const sending = new Set<string>();
  app.addHook('onRequest', async (_req, reply) => {
    reply.header('Cache-Control', 'private, no-store').header('Referrer-Policy', 'no-referrer');
  });

  app.setErrorHandler<FastifyError>((error, req, reply) => {
    if (error.statusCode && error.statusCode >= 400 && error.statusCode < 500)
      return reply.code(error.statusCode).send({ error: '共享链接请求的格式无效' });
    req.log.warn({ code: error.code }, 'Agent share request failed');
    return reply.code(503).send(req.method === 'POST'
      ? { error: '暂时无法确认是否送达，请先查看对话记录', submission: 'unknown' }
      : { error: '共享对话暂不可用，请稍后重试' });
  });

  app.get<{Querystring:{before?:string;binding?:string}}>('/tab-share', async (req, reply) => {
    const { authorization } = req.headers;
    const access = resolveTabShareLink(authorization);
    if (!access) return reply.code(404).send(unavailable);
    const { link, session, binding } = access;
    const { before } = req.query;
    if (before !== undefined && (typeof before !== 'string' || !/^[a-f0-9]{32}$/.test(before)))
      return reply.code(400).send({ error: '分页标识无效' });
    if (before && req.query.binding !== binding)
      return reply.code(409).send(conversationChanged);

    const page = await readConversation({
      ...session,
      cli_type: session.cli_type || 'claude',
      codex_session_id: session.codex_session_id || null,
      claude_session_id: session.claude_session_id || null,
      project_path: sessionWorkspacePath(session),
    }, { before, plainText: true, includeGeneratedImages: true, limit: 40 });
    const current = resolveTabShareLink(authorization);
    if (!current) return reply.code(404).send(unavailable);
    if (current.binding !== binding || (before && page.reset))
      return reply.code(409).send(conversationChanged);

    const { tab_name, project_name } = sessionPresenter(link.created_by)(session);
    const linked = linkConversationInputs(session.id, nativeConversationId(session), page.messages);
    const decorated = decorateConversationAttachments(session.id, linked);
    return {
      tab_name, project_name, agent: agentForSession(session).descriptor.label, status: current.session.status,
      theme: getSetting('app_theme'), permission: link.permission, expires_at: link.expires_at, can_ask: current.canAsk, binding,
      messages: decorated.flatMap(({ id, role, text, timestamp, phase, presentation, attachments, generated_image, batch }, index) => {
        if ((role !== 'user' && role !== 'assistant') || presentation || phase === 'error') return [];
        const projectAttachments = (items: NonNullable<typeof attachments>, prefixLength = 0) => items.flatMap(item => {
          const attachment = sharedAttachment(access, item);
          return attachment ? [{ ...attachment, offset: item.offset === undefined ? undefined : Math.max(0, item.offset - prefixLength) }] : [];
        });
        const brief = role === 'user' ? parseBriefContext(text) : null;
        let files: NonNullable<ReturnType<typeof sharedAttachment>>[] = [];
        let parts: Array<{ text: string; attachments: typeof files }> | undefined;
        if (role === 'user') {
          text = brief?.input ?? text;
          if (automaticConversationContext(text)) return [];
          if (batch?.length) {
            parts = batch.flatMap((part, partIndex) => {
              const context = partIndex === 0 ? parseBriefContext(part.text) : null;
              const body = context?.input ?? part.text;
              if (automaticConversationContext(body)) return [];
              return [{ text: body, attachments: projectAttachments(part.attachments, context?.prefixLength) }];
            });
            text = parts.map(part => part.text).join('\n\n');
          } else if (attachments?.length) {
            files = projectAttachments(attachments, brief?.prefixLength);
          } else {
            const native = sharedNativeImages(access, text, linked[index].image_paths ?? []);
            ({ text, attachments: files } = native);
          }
        } else if (generated_image) {
          const image = sharedAttachment(access, { kind: 'image', name: generated_image.name, path: generated_image.path }, 'artifacts');
          if (image) files.push(image);
        }
        return text.trim() || files.length || parts?.length ? [{
          id, role, text, timestamp, phase, ...(files.length ? { attachments: files } : {}),
          ...(parts?.length ? { batch: parts } : {}),
        }] : [];
      }),
      next_before: page.has_more ? page.messages[0]?.id ?? null : null,
    };
  });

  app.get('/tab-share/attachment', async (req, reply) => {
    const { authorization } = req.headers;
    const access = resolveTabShareLink(authorization);
    const id = req.headers['x-tab-share-attachment'];
    if (!access || typeof id !== 'string') return reply.code(404).send(attachmentUnavailable);
    const attachment = await openSharedAttachment(access, id);
    if (!attachment) return reply.code(404).send(attachmentUnavailable);
    let streaming = false;
    try {
      if (resolveTabShareLink(authorization)?.binding !== access.binding || reply.raw.destroyed)
        return reply.code(404).send(attachmentUnavailable);
      const output = reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Security-Policy', "sandbox; default-src 'none'")
        .header('Content-Disposition', 'attachment')
        .header('Content-Length', attachment.size)
        .type(attachment.mime);
      if (!attachment.size) return output.send(Buffer.alloc(0));
      const stream = attachment.file.createReadStream({ end: attachment.size - 1 });
      streaming = true;
      return output.send(stream);
    } finally {
      if (!streaming) await attachment.file.close();
    }
  });

  app.post<{Body:{input?:unknown;binding?:unknown;guard_token?:unknown}}>('/tab-share/input', {
    bodyLimit: 128 * 1024,
  }, async (req, reply) => {
    const { authorization } = req.headers;
    const access = resolveTabShareLink(authorization);
    if (!access) return reply.code(404).send(unavailable);
    const { link, session } = access;
    if (link.permission !== 'ask') return reply.code(403).send({ error: '此共享链接为只读' });
    const { input, binding, guard_token } = req.body ?? {};
    if (typeof input !== 'string' || !input.trim() || Buffer.byteLength(input) > 16 * 1024
        || conversationQuestionReply(input)
        || (guard_token !== undefined && (typeof guard_token !== 'string' || guard_token.length > 1000)))
      return reply.code(400).send({ error: '请输入不超过 16 KiB 的普通文本问题' });
    if (binding !== access.binding) return reply.code(409).send(conversationChanged);
    if (!access.canAsk) return reply.code(409).send({ error: '此对话当前无法接收提问', submission: 'rejected' });
    if (sending.has(session.id))
      return reply.header('Retry-After', '3').code(429).send({ error: '请稍后再发送', submission: 'rejected' });

    sending.add(session.id);
    try {
      return await withConversationInput(session.id, async () => {
        const current = resolveTabShareLink(authorization);
        if (!current) return reply.code(404).send(unavailable);
        if (!current.canAsk || current.binding !== binding) return reply.code(409).send(conversationChanged);
        const guard = await checkSendGuardSubmission(current.session, link.created_by,
          { input, attachments: [], batch: null, share_link_id: link.id }, guard_token, true);
        const latest = resolveTabShareLink(authorization);
        if (!latest) return reply.code(404).send(unavailable);
        if (!latest.canAsk || latest.binding !== binding) return reply.code(409).send(conversationChanged);
        if (guard) return reply.code(409).send({
          error: guard.required_action ? '会话命中了发送保护，请联系分享者处理' : '发送这条问题可能产生额外的上下文费用，请确认后发送',
          submission: 'rejected',
          ...(guard.required_action ? {} : { guard_token: guard.token }),
        });

        if (!claimTabShareInput(link.id))
          return reply.header('Retry-After', '3').code(429).send({ error: '请稍后再发送', submission: 'rejected' });

        const clientId = randomUUID();
        const adapter = agentForSession(latest.session);
        const context = sessionAgentContext(latest.session, { actorUserId: link.created_by });
        const record = beginSessionAction(context, 'input', { client_id: clientId, message_id: adapter.input.messageId?.(clientId) });
        let accepted;
        try {
          accepted = await adapter.input.submit(context, input, clientId, [], { immediate: true });
        } catch (error) {
          if ((error as { submission?: string })?.submission === 'rejected') {
            record('failed');
            return reply.code(409).send({ error: 'Agent 暂时无法接收提问，请稍后重试', submission: 'rejected' });
          }
          record('unknown');
          return reply.code(503).send({ error: '暂时无法确认是否送达，请先查看对话记录', submission: 'unknown' });
        }
        if (!accepted) {
          record('failed');
          return reply.code(409).send({ error: 'Agent 暂时无法接收提问，请稍后重试', submission: 'rejected' });
        }
        record(accepted === 'queued' ? 'requested' : 'accepted');
        rememberFirstSessionTask(session.id, input);
        return reply.code(202).send({ status: accepted === 'queued' ? 'queued' : 'submitted' });
      });
    } finally {
      sending.delete(session.id);
    }
  });
};

import { randomUUID } from 'node:crypto';
import { nanoid } from 'nanoid';
import { getDb } from '../../db/index.js';
import { announceInboxArrival, publishMessage } from './live.js';
import { findUserById } from '../../auth.js';
import { isSessionTabPermanentlyClosed } from '../session-tabs.js';
import { ChannelError, type InboundMessage } from './channels.js';
import { storeImageSources, storeUploadedImages } from './attachments.js';

export interface Conversation {
  id: string; user_id: string; channel_id: string | null; external_chat_id: string;
  external_user_id: string; title: string; context: string; reply_context: string; session_id?: string | null;
}
export interface InboxMessage {
  id: string; conversation_id: string; external_id: string; content: string; progress?: string;
  status: string; attempts: number; lease_until: number; checkpoint: string; reply_context: string;
}
export interface TrackedTask {
  id: string; conversation_id: string; user_id: string; session_id: string;
  requirement: string; source_ref: string; status: string; cursor: number; output: string;
  last_fingerprint: string; last_assessed_fingerprint: string; last_assessed_output: string; summary: string; evidence: string;
  next_observe_at: number; last_assessed_at: number; last_notified_at: number; observation_failures: number;
  created_at: string;
}

export function formatTaskNotification(location: string, body: string): string {
  const label = location.replace(/[\r\n]/g, ' ').replace(/[\\`*_[\]<>]/g, '\\$&');
  return `**${label}**\n\n${body}`;
}

export function getConversation(id: string, includeClosed = false): Conversation | undefined {
  const conversation = getDb().prepare('SELECT * FROM platform_ai_conversations WHERE id=?').get(id) as Conversation | undefined;
  return !includeClosed && conversation?.session_id && isSessionTabPermanentlyClosed(conversation.session_id)
    ? undefined : conversation;
}

export function findOrCreateConversation(input: {userId: string; channelId?: string; externalUserId: string; chatId: string}, title: string): Conversation {
  const db = getDb();
  const existing = db.prepare(`SELECT * FROM platform_ai_conversations
    WHERE COALESCE(channel_id,'')=? AND external_chat_id=? AND external_user_id=? AND user_id=?`)
    .get(input.channelId || '', input.chatId, input.externalUserId, input.userId) as Conversation | undefined;
  if (existing) {
    if (existing.session_id && isSessionTabPermanentlyClosed(existing.session_id))
      throw new ChannelError('旧会话正在清理，请稍后重新发送。',409);
    return existing;
  }
  const id = nanoid(16);
  db.prepare(`INSERT INTO platform_ai_conversations
    (id,user_id,channel_id,external_chat_id,external_user_id,title) VALUES (?,?,?,?,?,?)`)
    .run(id, input.userId, input.channelId || null, input.chatId, input.externalUserId, title);
  return getConversation(id)!;
}

export function assertLiveUser(userId: string): void {
  const user = findUserById(userId);
  if (!user || user.disabled) throw new Error('平台用户不存在或已停用');
}

// A QQ reference is opaque and only meaningful inside the authorized chat.
function qqQuote(conversationId: string, ref: string) {
  const row = getDb().prepare(`SELECT COALESCE(m.content,r.sent_part) AS text FROM platform_ai_qq_refs r
    LEFT JOIN platform_ai_messages m ON m.id=r.message_id AND m.conversation_id=r.conversation_id
    WHERE r.conversation_id=? AND r.ref_idx=?`).get(conversationId,ref) as {text:string|null}|undefined;
  return row?.text ? {quoted_text:row.text} : {quote_unavailable:true};
}

export function receiveMessage(input: Omit<InboundMessage, 'replyContext'> & {
  userId: string; channelId?: string; replyContext?: Record<string, unknown>; uploads?: string[];
}) {
  assertLiveUser(input.userId);
  const result = getDb().transaction(() => {
    const conversation = findOrCreateConversation(input, input.channelId ? '' : input.content.slice(0, 60));
    const id = nanoid(16);
    // A share can arrive just after the text sent in response to it. Persist
    // both immediately, but let the inbox order them before starting a turn.
    const availableAt = input.sentAt == null ? 0 : Date.now() + 250;
    const {qq_msg_idx,qq_ref_idx,quote_unavailable,quoted_text,quoted_image_count,...conversationContext} = input.replyContext ?? {};
    const quote = typeof qq_ref_idx === 'string' ? qqQuote(conversation.id,qq_ref_idx) : {quoted_text,quote_unavailable};
    // Signed inbound traffic only. Explicit notice continuations keep their original destination.
    const receiver = input.channelId && !conversationContext.direct_route && !input.rejection
      ? getDb().prepare('SELECT id FROM platform_ai_agent_chats WHERE conversation_id=? AND receive=1')
          .pluck().get(conversation.id) as string|undefined : undefined;
    const replyContext = JSON.stringify({...conversationContext,...(receiver && {direct_route:'agent:'+receiver}),channel_time_ms:input.sentAt,quoted_image_count,qq_ref_idx,...quote});
    const inserted = getDb().prepare(`INSERT OR IGNORE INTO platform_ai_messages
      (id,conversation_id,external_id,role,content,reply_context,status,error,available_at) VALUES (?,?,?,'user',?,?,?,?,?)`)
      .run(id, conversation.id, input.messageId, input.content, replyContext,
        input.rejection ? 'failed' : 'queued', input.rejection ?? null, availableAt);
    if (inserted.changes) {
      if (typeof qq_msg_idx === 'string' && !input.rejection) {
        getDb().prepare('INSERT OR IGNORE INTO platform_ai_qq_refs(conversation_id,ref_idx,message_id) VALUES (?,?,?)')
          .run(conversation.id,qq_msg_idx,id);
      }
      if (input.rejection && !input.replyInCallback) enqueueChannelReply(conversation.id, id, input.rejection, replyContext);
      else {
        if (input.images?.length) storeImageSources(id, input.images);
        if (input.uploads?.length) storeUploadedImages(id, input.uploads);
      }
      getDb().prepare(`UPDATE platform_ai_conversations SET reply_context=?,updated_at=datetime('now') WHERE id=?`)
        .run(JSON.stringify(conversationContext), conversation.id);
    }
    const message = getDb().prepare("SELECT id,status FROM platform_ai_messages WHERE conversation_id=? AND external_id=? AND role='user'")
      .get(conversation.id, input.messageId) as { id: string; status: string };
    return { conversation_id: conversation.id, message_id: message.id, status: message.status, duplicate: !inserted.changes, ...(receiver && {routed:true}) };
  })();
  if (!result.duplicate) {
    if (input.rejection || input.sentAt != null) publishMessage(result.message_id);
    announceInboxArrival();
  }
  return result;
}

export function enqueueChannelReply(conversationId: string, replyId: string, content: string, replyContext: string): void {
  getDb().prepare(`INSERT OR IGNORE INTO platform_ai_outbox (id,conversation_id,dedupe_key,content,reply_context) VALUES (?,?,?,?,?)`)
    .run(randomUUID(), conversationId, 'reply:' + replyId, content, replyContext);
}

export function enqueueNotice(conversationId: string, dedupeKey: string, content: string, replyContext?: Record<string,unknown>): void {
  const conversation = getConversation(conversationId);
  if (!conversation) return;
  getDb().prepare(`INSERT OR IGNORE INTO platform_ai_messages
    (id,conversation_id,external_id,role,content,status) VALUES (?,?,?,'notice',?,'done')`)
    .run(nanoid(16), conversationId, dedupeKey, content);
  getDb().prepare(`INSERT OR IGNORE INTO platform_ai_outbox
    (id,conversation_id,dedupe_key,content,reply_context) VALUES (?,?,?,?,?)`)
    .run(nanoid(16), conversationId, dedupeKey, content, replyContext?JSON.stringify(replyContext):conversation.reply_context);
  if (dedupeKey.startsWith('task:') || dedupeKey.startsWith('observation-error:')) {
    const targets = getDb().prepare(`SELECT n.channel_id FROM platform_ai_notification_targets n JOIN platform_ai_channels ch ON ch.id=n.channel_id
      WHERE n.user_id=? AND ch.kind='wecom_webhook' AND ch.enabled=1`).all(conversation.user_id) as Array<{channel_id: string}>;
    for (const target of targets) {
      getDb().prepare(`INSERT OR IGNORE INTO platform_ai_outbox
        (id,conversation_id,dedupe_key,content,destination_channel_id,reply_context) VALUES (?,?,?,?,?,?)`)
        .run(nanoid(16), conversationId, `${dedupeKey}:target:${target.channel_id}`, content, target.channel_id, replyContext?JSON.stringify(replyContext):conversation.reply_context);
    }
  }
}

export function trackTask(conversation: Conversation, sessionId: string, requirement: string, cursor = 0, sourceRef = ''): TrackedTask {
  const existing = getDb().prepare("SELECT * FROM platform_ai_tasks WHERE session_id=? AND status IN ('running','blocked','uncertain')")
    .get(sessionId) as TrackedTask | undefined;
  if (existing) {
    if (existing.user_id !== conversation.user_id || existing.conversation_id !== conversation.id) {
      throw new Error('该 agent 已有其他对话正在跟踪的任务，请创建新 agent');
    }
    return existing;
  }
  const id = nanoid(16);
  getDb().prepare(`INSERT INTO platform_ai_tasks (id,conversation_id,user_id,session_id,requirement,cursor,source_ref)
    VALUES (?,?,?,?,?,?,?)`).run(id, conversation.id, conversation.user_id, sessionId, requirement, cursor, sourceRef);
  return getDb().prepare('SELECT * FROM platform_ai_tasks WHERE id=?').get(id) as TrackedTask;
}

// A confirmed queue deletion has no final answer for the reconciler to see.
export function cancelChannelSubmission(sessionId:string,nativeId:string,clientId:string) {
  getDb().prepare(`UPDATE platform_ai_messages SET status='failed',error='排队消息已取消',lease_until=0
    WHERE conversation_id=(SELECT id FROM platform_ai_conversations WHERE session_id=?)
      AND status='native_pending' AND role='user'
      AND json_extract(reply_context,'$.native_submission.user_request')=1
      AND json_extract(reply_context,'$.native_submission.native_id')=?
      AND json_extract(reply_context,'$.native_submission.client_id')=?`).run(sessionId,nativeId,clientId);
}

/** FIFO within each conversation and lane; native inputs must not block quoted replies. */
export function claimMessage(now: number, leaseMs: number, direct = false): InboxMessage | undefined {
  let quoteUpdated = false;
  const claimed = getDb().transaction(() => {
    const row = getDb().prepare(`SELECT m.* FROM platform_ai_messages m
      WHERE m.role='user' AND m.status='queued' AND json_extract(m.reply_context,'$.direct_route') IS ${direct?'NOT NULL':'NULL'} AND m.available_at<=@now
      AND EXISTS (SELECT 1 FROM platform_ai_conversations c WHERE c.id=m.conversation_id
        AND (c.channel_id IS NOT NULL OR c.external_chat_id LIKE 'manager:%'
          OR json_extract(m.reply_context,'$.report_id') IS NOT NULL))
      ${direct ? `AND NOT EXISTS (
        SELECT 1 FROM platform_ai_agent_chats dest
        JOIN platform_ai_agent_chats other ON other.session_id=dest.session_id AND other.receive=1
        JOIN platform_ai_messages busy ON busy.conversation_id=other.conversation_id AND busy.status='processing'
        WHERE dest.id=substr(json_extract(m.reply_context,'$.direct_route'),7)
          AND json_extract(busy.reply_context,'$.direct_route')='agent:'||other.id)` : ''}
      AND NOT EXISTS (SELECT 1 FROM platform_ai_messages prior WHERE prior.conversation_id=m.conversation_id
        AND prior.role='user' AND (json_extract(prior.reply_context,'$.direct_route') IS NOT NULL) = ${direct?1:0}
        AND (prior.status='processing'
          OR (prior.status='native_pending' AND json_extract(m.reply_context,'$.report_id') IS NOT NULL)
          OR (prior.status='queued' AND (
            ((json_extract(prior.reply_context,'$.report_id') IS NULL) = (json_extract(m.reply_context,'$.report_id') IS NULL)
              AND (COALESCE(json_extract(prior.reply_context,'$.channel_time_ms'),0),prior.rowid)
                < (COALESCE(json_extract(m.reply_context,'$.channel_time_ms'),0),m.rowid))
            OR (json_extract(prior.reply_context,'$.report_id') IS NULL AND json_extract(m.reply_context,'$.report_id') IS NOT NULL)))))
      ORDER BY (json_extract(m.reply_context,'$.report_id') IS NOT NULL), m.rowid LIMIT 1`).get({now}) as InboxMessage | undefined;
    if (!row) return undefined;
    // The original may have arrived during the existing QQ reorder window.
    const context = JSON.parse(row.reply_context);
    if (context.qq_ref_idx && context.quote_unavailable) {
      const quote = qqQuote(row.conversation_id,context.qq_ref_idx);
      if (quote.quoted_text) {
        quoteUpdated = true;
        delete context.quote_unavailable;
        row.reply_context = JSON.stringify({...context,...quote});
        getDb().prepare('UPDATE platform_ai_messages SET reply_context=? WHERE id=?').run(row.reply_context,row.id);
      }
    }
    getDb().prepare("UPDATE platform_ai_messages SET status='processing',attempts=attempts+1,lease_until=? WHERE id=?")
      .run(now + leaseMs, row.id);
    return { ...row, status: 'processing', attempts: row.attempts + 1, lease_until: now + leaseMs };
  })();
  if (claimed && quoteUpdated) publishMessage(claimed.id);
  return claimed;
}

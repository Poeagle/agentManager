import { EventEmitter } from 'events';
import { getDb } from '../../db/index.js';
import { messageAttachments } from './attachments.js';

export const publicMessageColumns = `id,role,content,status,error,progress,partial_content,created_at,
  CASE WHEN role='user' AND json_extract(reply_context,'$.msg_id')=external_id
    THEN COALESCE(json_extract(reply_context,'$.channel_time_ms'),json_extract(reply_context,'$.received_at')) END AS channel_time_ms,
  CASE WHEN role='user' AND json_extract(reply_context,'$.msg_id')=external_id
    THEN json_extract(reply_context,'$.quoted_text')
    WHEN role='user' AND json_extract(reply_context,'$.bot_message_id')=external_id
    THEN COALESCE(json_extract(reply_context,'$.quoted_text'), json_extract(reply_context,'$.rejected_quote')) END AS quoted_text,
  CASE WHEN role='user' AND json_extract(reply_context,'$.msg_id')=external_id
    AND json_extract(reply_context,'$.quote_unavailable')=1 THEN 1 ELSE 0 END AS quote_unavailable,
  CASE WHEN role='user' AND json_extract(reply_context,'$.bot_message_id')=external_id
    THEN json_extract(reply_context,'$.quoted_image_count') END AS quoted_image_count`;
const bus = new EventEmitter();
bus.setMaxListeners(0);
export type LiveEvent = {type: 'message'; merged?:boolean; message: Record<string, unknown>} | {type: 'refresh'};
export function subscribeConversation(id: string, listener: (event: LiveEvent) => void): () => void {
  bus.on(id, listener);
  return () => bus.off(id, listener);
}
export function publicQuote<T extends {quote_unavailable?:number}>(message:T) {
  const {quote_unavailable,...fields}=message;
  return quote_unavailable ? {...fields,quote_unavailable:true} : fields;
}
export function publishMessage(id: string, merged = false): void {
  const row = getDb().prepare(`SELECT conversation_id,${publicMessageColumns} FROM platform_ai_messages WHERE id=?`).get(id) as {conversation_id: string;quote_unavailable:number} | undefined;
  if (!row) return;
  const {conversation_id, ...message} = row;
  bus.emit(conversation_id, {type: 'message', ...(merged && {merged}), message: {...publicQuote(message), attachments: messageAttachments(String((message as Record<string, unknown>).id))}});
}
export function refreshConversation(id: string): void { bus.emit(id, {type: 'refresh'}); }

const inboxEvent = 'inbox:arrival';
export function onInboxArrival(listener: () => void): () => void {
  bus.on(inboxEvent,listener);
  return () => bus.off(inboxEvent,listener);
}
export function announceInboxArrival(): void {bus.emit(inboxEvent);}

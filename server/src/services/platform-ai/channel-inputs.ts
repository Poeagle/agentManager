import { getDb } from '../../db/index.js';
import type { ConversationMessage } from '../conversation-reader.js';

const channelQuoteHeader = '\n\n企微引用原文（供本次回复参考）：\n';
export const channelQuoteSuffix = (quotedText: string) =>
  channelQuoteHeader + quotedText.split('\n').map(line => '> ' + line).join('\n');

const channelNoticeTag = 'octoally_channel_notices';
const channelNoticeHeader = `\n\n<${channelNoticeTag}>\n`;

/** The transport receipt holds the original user text. Native history retains
 * the model input for correlation, including notification bodies in older turns. */
export function projectChannelInputs(sessionId: string, nativeId: string | null, messages: ConversationMessage[]) {
  const includesContext = (message: ConversationMessage) => message.role === 'user' &&
    (message.text.includes(channelNoticeHeader) || message.text.includes(channelQuoteHeader));
  if (!nativeId || !messages.some(includesContext)) return messages;
  const original = getDb().prepare(`SELECT m.content, json_extract(m.reply_context,'$.quoted_text') AS quoted_text FROM platform_ai_messages m
    JOIN platform_ai_conversations c ON c.id=m.conversation_id
    WHERE m.id=? AND c.session_id=? AND m.role='user' AND c.channel_id IS NOT NULL
      AND json_extract(m.reply_context,'$.native_submission.native_id')=?`);
  return messages.map(message => {
    const clientId = message.client_id;
    if (!clientId || !includesContext(message)) return message;
    const marker = channelNoticeHeader + `{"message_id":${JSON.stringify(clientId)}`;
    const row = original.get(clientId, sessionId, nativeId) as {content:string;quoted_text:string|null} | undefined;
    if (!row) return message;
    const suffix = row.quoted_text ? channelQuoteSuffix(row.quoted_text) : null;
    const projectText = (value: string) => suffix && value.endsWith(suffix)
      ? value.slice(0, -suffix.length) : value.includes(marker) ? row.content : value;
    const text = projectText(message.text);
    return text === message.text ? message : {...message, text, ...(message.content_blocks ?
      {content_blocks:message.content_blocks.map(block => block.type === 'text' ? {...block,text:projectText(block.text)} : block)} : {})};
  });
}

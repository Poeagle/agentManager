import { createContext } from 'react';
export const WorkspaceSearch = createContext<((query: string) => void) | null>(null);
import type { ConversationMessage } from './api';
import { remoteMessage } from './conversation-remote';
import { parseConversationInput } from './conversation-attachments';
import { searchInput } from '../../../server/src/shared/history-search';
import { automaticConversationContext } from './conversation-context';

export function readableText(message: ConversationMessage) {
  if (
    message.queued ||
    message.presentation ||
    message.input_source?.kind === 'channel_report' ||
    message.startup_kind ||
    automaticConversationContext(message.text)
  )
    return '';
  if (message.role === 'assistant')
    return (
      message.content_blocks?.length
        ? message.content_blocks
            .filter((b) => b.type === 'text')
            .map((b) => b.text)
            .join('\n')
        : message.text
    ).trim();
  const input = parseConversationInput(message.text);
  return (
    (!message.input_source && remoteMessage(input.text)?.body) || searchInput(input.text) ||
    (input.attachments.length ? input.attachments : message.attachments)?.map((a) => a.name).join('、') ||
    ''
  );
}

import { parseSearch } from '../../../server/src/shared/history-search';
export { plain, readingMatch, type SearchMatch as Match } from '../../../server/src/shared/history-search';
export function searchTerms(query: string) {
  return parseSearch(query).terms;
}

export interface ConversationOutlineItem {
  id: string;
  prompt: string;
  question: string;
  response: string;
  answers: string[];
  streaming: boolean;
}
function excerpt(text: string, limit: number) {
  return text
    .slice(0, limit * 3)
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_#>`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, limit);
}
export function conversationOutline(messages: ConversationMessage[]): ConversationOutlineItem[] {
  const items: ConversationOutlineItem[] = [];
  for (const message of messages) {
    if (message.presentation || message.queued) continue;
    if (message.role === 'user') {
      const text = readableText(message);
      if (!text) continue;
      items.push({
        id: message.id,
        prompt: excerpt(text, 140) || '未命名提问',
        question: text.slice(0, 4000) || '附件提问',
        response: '',
        answers: [],
        streaming: false,
      });
    } else {
      if (!items.length)
        items.push({ id: message.id, prompt: '较早的回复', question: '', response: '', answers: [], streaming: false });
      const item = items[items.length - 1];
      item.answers.push(message.id);
      item.streaming ||= !!message.streaming;
      if (message.text.trim()) item.response = excerpt(message.text, 200);
    }
  }
  return items;
}

import { createContext } from 'react';
export const WorkspaceSearch = createContext<((query: string) => void) | null>(null);
import type { ConversationMessage } from './api';
import { parseConversationInput } from './conversation-attachments';
import { parseBriefContext } from './conversation-brief-context';
import { automaticConversationContext } from './conversation-context';

export function readableText(message: ConversationMessage) {
  if (message.queued || message.presentation || message.startup_kind || automaticConversationContext(message.text))
    return '';
  if (message.role === 'assistant')
    return (
      message.content_blocks
        ?.filter((b) => b.type === 'text')
        .map((b) => b.text)
        .join('\n') || message.text
    ).trim();
  const input = parseConversationInput(message.text);
  let text = input.text.trim();
  for (let i = 0; i < 6; i++) {
    const previous = text;
    text = text.replace(/^\[Agent Manager handoff\s*·\s*source_tab_id=[\w-]+\s*·\s*message_id=[\w-]+[^\]\n]*\]\s*/, '');
    text = (parseBriefContext(text)?.input ?? text).trim();
    if (text === previous) break;
  }
  // Old handoffs may have an earlier version of the archive instruction.
  if (text.startsWith('以下是上一会话的记录节选') && text.includes('<agentmanager_brief_context>')) {
    const request = text.lastIndexOf('当前需求：');
    text = request >= 0 ? text.slice(request + 5).trim() : '';
  }
  return (
    text.replace(/\s*\[Platform task reference: [\w-]+\]\s*$/, '').trim() ||
    (input.attachments.length ? input.attachments : message.attachments)?.map((a) => a.name).join('、') ||
    ''
  );
}

export function plain(value: string) {
  return value
    .replace(/!?(\[[^\]\n]+\])\([^\n)]*\)/g, (_, s: string) => s.slice(1, -1))
    .replace(/(?:^|\n)\s*#{1,6}\s+|\*\*|~~|\x60/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
export function searchTerms(query: string) {
  return [
    ...new Set(
      query
        .trim()
        .toLowerCase()
        .split(/[\s,，、]+/)
        .filter(Boolean),
    ),
  ].slice(0, 12);
}
export type Match = { rank: number; start: number; hits: Array<[number, number]> };
// Exact phrases outrank unordered terms. Bound gaps to keep short Chinese
// queries from matching unrelated characters on opposite sides of a report.
export function readingMatch(value: string, terms: string[]): Match | null {
  if (!terms.length) return { rank: 0, start: 0, hits: [] };
  const text = value.toLowerCase();
  const hits: Match['hits'] = [];
  const phrase = terms.join(' ');
  const exact = text.indexOf(phrase);
  if (exact >= 0) return { rank: exact === 0 ? 0 : 1, start: exact, hits: [[exact, exact + phrase.length]] };
  let rank = 2;
  for (const term of terms) {
    const index = text.indexOf(term);
    if (index >= 0) {
      hits.push([index, index + term.length]);
      continue;
    }
    if (term.length < 2 || term.length > 48) return null;
    let match = false;
    for (let pos = text.indexOf(term[0]); pos >= 0; pos = text.indexOf(term[0], pos + 1)) {
      const group: [number, number][] = [[pos, pos + 1]];
      let cursor = pos + 1;
      for (let i = 1; i < term.length; i++) {
        const found = text.slice(cursor, cursor + 9).indexOf(term[i]);
        if (found < 0) break;
        cursor += found;
        group.push([cursor, cursor + 1]);
        cursor++;
      }
      if (group.length === term.length) {
        rank = 3;
        hits.push(...group);
        match = true;
        break;
      }
    }
    if (!match) return null;
  }
  hits.sort((a, b) => a[0] - b[0]);
  return { rank, start: hits[0][0], hits };
}

export interface ConversationOutlineItem {id:string;prompt:string;question:string;response:string;answers:string[];streaming:boolean}
function excerpt(text:string,limit:number) {return text.slice(0,limit*3).replace(/\[([^\]]+)\]\([^)]*\)/g,'$1').replace(/[*_#>`~]/g,'').replace(/\s+/g,' ').trim().slice(0,limit);}
export function conversationOutline(messages:ConversationMessage[]):ConversationOutlineItem[] {
  const items:ConversationOutlineItem[]=[];
  for(const message of messages) {
    if(message.presentation||message.queued)continue;
    if(message.role==='user'){
      const text=readableText(message);if(!text)continue;
      items.push({id:message.id,prompt:excerpt(text,140)||'未命名提问',question:text.slice(0,4000)||'附件提问',response:'',answers:[],streaming:false});
    }
    else {
      if(!items.length)items.push({id:message.id,prompt:'较早的回复',question:'',response:'',answers:[],streaming:false});
      const item=items[items.length-1];item.answers.push(message.id);item.streaming ||= !!message.streaming;
      if(message.text.trim())item.response=excerpt(message.text,200);
    }
  }
  return items;
}

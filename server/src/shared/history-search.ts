import { parseBriefContext } from './conversation-brief.js';

export function searchInput(value: string) {
  let text = value.trim();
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
  return text.replace(/\s*\[Platform task reference: [\w-]+\]\s*$/, '').trim();
}

// Offsets always refer to the displayed text, including when a full-width form folds.
export type SearchQuery = { terms: string[]; quoted: string[]; role?: 'user' | 'assistant'; after?: number };
export type SearchMatch = { rank: number; start: number; hits: [number, number][] };
export type HistoryFile = { store: 'attachments' | 'artifacts'; path: string; name: string; kind: 'file' | 'image' };
export type SearchRow = { turnKey?: string; files?: HistoryFile[]; id: string; kind: 'user' | 'final' | 'progress'; text: string; timestamp: string | null };
export type SearchCursor = { native: string | null; generation: string | null; archive: boolean; fallback?: boolean; before?: string };
export type HistoryTarget = { id: string; native: string; around: string; query: string; cursor?: SearchCursor };
export type SearchPage = {
  rows: (SearchRow & { match: SearchMatch; cursor?: SearchCursor })[];
  links: string[];
  next: SearchCursor | null;
  native: string | null;
  partial?: string;
  artifacts?: string;
};
export function fold(value: string) {
  return value
    .replace(/[！-～　]/g, (c) => (c === '　' ? ' ' : String.fromCharCode(c.charCodeAt(0) - 0xfee0)))
    .replace(/İ/g, 'i')
    .toLowerCase();
}
export function parseSearch(input: string): SearchQuery {
  const result: SearchQuery = { terms: [], quoted: [] };
  for (const part of input.matchAll(/"([^"]*)"?|[^\s,，、"]+/gu)) {
    const term = fold((part[1] ?? part[0]).trim());
    if (!term) continue;
    if (part[1] === undefined) {
      if (term === 'from:me' || term === 'from:ai') {
        result.role = term === 'from:me' ? 'user' : 'assistant';
        continue;
      }
      if (/^after:\d{4}-\d{2}-\d{2}$/.test(term) && Number.isFinite(Date.parse(term.slice(6)))) {
        result.after = Date.parse(term.slice(6));
        continue;
      }
    }
    if (!result.terms.includes(term)) result.terms.push(term);
    if (part[1] !== undefined) result.quoted.push(term);
  }
  return result;
}
export function matchesFilter(q: SearchQuery, role?: string, time?: string | null) {
  return (!q.role || role === q.role) && (q.after === undefined || (!!time && Date.parse(time) >= q.after));
}
export function plain(value: string) {
  return value
    .replace(/!?(\[[^\[\]\n]+\])\([^\n)]{0,4096}\)/g, (_, s: string) => s.slice(1, -1))
    .replace(/(?:^|\n)[ \t]*#{1,6}\s+|\*\*|~~|\x60/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function fuzzy(text: string, term: string): SearchMatch['hits'] | undefined {
  if (term.length < 2 || term.length > 48) return;
  // Most candidates fail after one or two characters. Materialize offsets
  // only for a complete match, even when searching a long page of text.
  const positions = new Array<number>(term.length);
  for (let i = text.indexOf(term[0]); i >= 0; i = text.indexOf(term[0], i + 1)) {
    positions[0] = i;
    let at = i + 1,
      j = 1;
    for (; j < term.length; j++) {
      const end = Math.min(text.length, at + 9);
      const code = term.charCodeAt(j);
      while (at < end && text.charCodeAt(at) !== code) at++;
      if (at === end) break;
      positions[j] = at++;
    }
    if (j === term.length) return positions.map((pos) => [pos, pos + 1]);
  }
}
export function readingMatch(value: string, terms: string[], quoted: string[] = [], folded = false): SearchMatch | null {
  if (!terms.length) return { rank: 0, start: 0, hits: [] };
  const text = folded ? value : fold(value),
    phrase = terms.join(' '),
    exact = text.indexOf(phrase);
  if (exact >= 0) return { rank: exact === 0 ? 0 : 1, start: exact, hits: [[exact, exact + phrase.length]] };
  let rank = 2;
  const groups: SearchMatch['hits'][] = [];
  for (const term of terms) {
    let at = text.indexOf(term);
    if (at < 0) {
      const hits = !quoted.includes(term) && fuzzy(text, term);
      if (!hits) return null;
      groups.push(hits);
      rank = 3;
      continue;
    }
    const group: SearchMatch['hits'] = [];
    while (at >= 0 && group.length < 64) {
      group.push([at, at + term.length]);
      at = text.indexOf(term, at + term.length);
    }
    groups.push(group);
  }
  // Advance the leftmost occurrence until the smallest covering span is found.
  let hits = groups.flat(),
    span = Infinity;
  if (rank === 2) {
    const positions = groups.map(() => 0);
    for (;;) {
      const window = groups.map((g, i) => g[positions[i]]);
      const left = Math.min(...window.map((p) => p[0]));
      const width = Math.max(...window.map((p) => p[1])) - left;
      if (width < span) {
        span = width;
        hits = window;
      }
      const i = window.findIndex((p) => p[0] === left);
      if (++positions[i] === groups[i].length) break;
    }
  }
  hits.sort((a, b) => a[0] - b[0]);
  return { rank, start: hits[0][0], hits };
}
export function weightedRank(match: SearchMatch, weight: number) {
  const span = (match.hits.at(-1)?.[1] ?? 0) - match.start;
  return match.rank * 10 - weight + Math.min(span, 200) / 250;
}

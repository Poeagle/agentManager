import type { SearchCursor, SearchRow } from '../shared/history-search.js';

type Member = Pick<SearchRow, 'id' | 'kind' | 'turnKey'>;
export type TurnPart = { id: string; cursor?: SearchCursor; read: () => Promise<string> };
export type Turn = { question?: TurnPart; answer?: TurnPart };
export type TurnLookup = {
  global?: boolean;
  currentSource?: number;
  native: (SearchRow & { cursor?: SearchCursor })[];
  pairs: Map<string, Turn>;
};

// Rows are chronological. Old archives have no engine turn ID. Never cross
// another question, a final answer or a native conversation boundary.
export function turnAt<T extends Member>(rows: T[], at: number, part: (row: T) => TurnPart, archive = false): Turn {
  const hit = rows[at];
  const sameTurn = (row: T) =>
    (!archive || parseInt(row.id, 10) === parseInt(hit.id, 10)) &&
    (!hit.turnKey || !row.turnKey || row.turnKey === hit.turnKey);
  let first = at,
    last = at;
  while (first > 0 && rows[first].kind !== 'user' && rows[first - 1].kind !== 'final' && sameTurn(rows[first - 1]))
    first--;
  while (
    last + 1 < rows.length &&
    rows[last].kind !== 'final' &&
    rows[last + 1].kind !== 'user' &&
    sameTurn(rows[last + 1])
  )
    last++;
  return {
    question: rows[first].kind === 'user' ? part(rows[first]) : undefined,
    answer: rows[last].kind === 'final' ? part(rows[last]) : undefined,
  };
}

import Database from 'better-sqlite3';
import {
  searchInput,
  fold,
  matchesFilter,
  plain,
  readingMatch,
  type SearchQuery,
  type SearchRow,
  type SearchPage,
} from '../shared/history-search.js';

// An in-memory, contentless candidate index. Only the caller's current, authorized
// page supplies document IDs. Always verify candidates against the source text.
type Document = Omit<SearchRow, 'text'> & { key: string; read: () => Promise<string> };
type IndexEntry = { row: number; cost: number };
const pageLimit = 16 * 1024 * 1024;
type NativePage = { rows: SearchRow[]; generation: string | null; before?: string; hasMore: boolean };
const pages = new Map<string, { page: NativePage; size: number }>();
let pageBytes = 0;
// Cache only normalized public rows, never tool events or raw native JSON.
export function nativeSearchPage(tab: string, revision: string, before?: string, page?: NativePage) {
  const key = tab + '\0' + JSON.stringify([revision, before]);
  const old = pages.get(key);
  if (old) {
    pages.delete(key);
    pages.set(key, old);
    return old.page;
  }
  if (!page) return;
  const size = key.length * 2 + 256 + page.rows.reduce((sum, r) => sum + r.text.length * 2 + 256, 0);
  if (size > pageLimit / 4) return;
  pages.set(key, { page, size });
  pageBytes += size;
  while (pageBytes > pageLimit || pages.size > 512) {
    const [id, value] = pages.entries().next().value!;
    pages.delete(id);
    pageBytes -= value.size;
  }
}
const limit = 32 * 1024 * 1024;
let index: ReturnType<typeof createIndex> | undefined;
function createIndex() {
  const db = new Database(':memory:');
  db.exec(`PRAGMA temp_store=MEMORY; PRAGMA page_size=4096; PRAGMA max_page_count=16384;
    CREATE VIRTUAL TABLE grams USING fts5(tokens, content='', contentless_delete=1, detail=none, tokenize='ascii');`);
  return {
    db,
    entries: new Map<string, IndexEntry>(),
    used: 0,
    insert: db.prepare('INSERT INTO grams(tokens) VALUES (?)'),
    remove: db.prepare('DELETE FROM grams WHERE rowid=?'),
    // Unary + keeps SQLite from re-running MATCH for each ID in the page.
    // BETWEEN bounds the scan, then IN enforces the exact authorized set.
    find: db.prepare(
      'SELECT rowid FROM grams WHERE grams MATCH ? AND rowid BETWEEN ? AND ? AND +rowid IN (SELECT value FROM json_each(?))',
    ),
  };
}
function remove(key: string, entry: IndexEntry) {
  if (!index) return;
  index.remove.run(entry.row);
  index.entries.delete(key);
  index.used -= entry.cost;
}
// Warm only newly committed rows. Backpressure drops speculative work; the
// next search synchronously fills any gaps. This queue holds at most 1 MiB.
const pending = new Map<string, string>();
let queuedBytes = 0;
let scheduled = false;
export function warmHistoryIndex(tab: string, key: string, text: string) {
  const id = tab + '\0' + key;
  const bytes = (text.length + id.length) * 2;
  if (text.length > 32768 || pending.has(id) || queuedBytes + bytes > 1024 * 1024 || index?.entries.has(id)) return;
  pending.set(id, text);
  queuedBytes += bytes;
  if (!scheduled) {
    scheduled = true;
    setImmediate(warmSlice).unref();
  }
}
function warmSlice() {
  const start = Date.now();
  for (const [id, text] of pending) {
    pending.delete(id);
    queuedBytes -= (id.length + text.length) * 2;
    add(id, text);
    if (Date.now() - start >= 8) break;
  }
  scheduled = pending.size > 0;
  if (scheduled) setTimeout(warmSlice, 24).unref();
}
export function dropHistoryIndex(tab: string) {
  for (const [id, text] of pending)
    if (id.startsWith(tab + '\0')) {
      pending.delete(id);
      queuedBytes -= (id.length + text.length) * 2;
    }
  for (const [key, value] of pages)
    if (key.startsWith(tab + '\0')) {
      pageBytes -= value.size;
      pages.delete(key);
    }
  try {
    if (index) for (const [key, entry] of index.entries) if (key.startsWith(tab + '\0')) remove(key, entry);
  } catch {
    index?.db.close();
    index = undefined;
  }
}
// Encode Unicode scalar values as ASCII tokens so punctuation, CJK, paths and
// query operators have literal semantics. Single grams retain fuzzy candidates.
function grams(value: string) {
  const result = new Set<string>();
  let last = '',
    pair = '';
  for (const c of fold(value)) {
    const token = c.codePointAt(0)!.toString(16);
    result.add(token);
    if (last) result.add(last + 'x' + token);
    if (pair) result.add(pair + 'x' + token);
    pair = last ? last + 'x' + token : '';
    last = token;
  }
  return [...result].join(' ');
}
function predicate(query: SearchQuery, strict: boolean) {
  const tokens = new Set<string>();
  for (const term of query.terms) {
    const chars = Array.from(term, (c) => c.codePointAt(0)!.toString(16));
    const width = strict || query.quoted.includes(term) || term.length > 48 ? Math.min(chars.length, 3) : 1;
    for (let i = 0; i <= chars.length - width; i++) tokens.add(chars.slice(i, i + width).join('x'));
  }
  return [...tokens].slice(0, 32).join(' AND ');
}
function add(key: string, value: string) {
  if (value.length > 32768) return;
  try {
    insert(key, value);
  } catch {
    // A failed optional index must not prevent archival or make matches disappear.
    index?.db.close();
    index = undefined;
  }
}
function insert(key: string, value: string) {
  const store = (index ??= createIndex());
  if (store.entries.has(key)) return;
  const visible = plain(value);
  const decoded = value.includes('%') ? Array.from(linkNames(value), (v) => v.name).join('\n') : '';
  const tokens = grams(value + (visible === value ? '' : '\n' + visible) + (decoded ? '\n' + decoded : ''));
  const cost = tokens.length + key.length * 2 + 256;
  while (store.used + cost > limit) {
    const [old, entry] = store.entries.entries().next().value!;
    remove(old, entry);
  }
  const row = Number(store.insert.run(tokens).lastInsertRowid);
  store.entries.set(key, { row, cost });
  store.used += cost;
}
function* linkNames(raw: string) {
  for (const link of raw.matchAll(/\]\(([^)\n]{1,2048})\)/g)) {
    let name = link[1].split('/').pop()!;
    try {
      name = decodeURIComponent(name);
    } catch {
      /* keep literal filename */
    }
    yield { name, path: link[1] };
  }
}

export async function searchDocuments(
  tab: string,
  docs: Document[],
  query: SearchQuery,
  files = false,
  mode: 'preview' | 'literal' | 'fulltext' = 'preview',
) {
  const rows: SearchPage['rows'] = [],
    links: string[] = [];
  const literal = mode === 'literal' ? query.terms[0].toLowerCase() : undefined;
  query = { ...query, terms: query.terms.map(fold), quoted: query.quoted.map(fold) };
  const candidates = docs.filter((d) => matchesFilter(query, d.kind === 'user' ? 'user' : 'assistant', d.timestamp));
  const key = (d: Document) => tab + '\0' + d.key;
  const fresh = new Map<Document, string>();
  let slice = Date.now();
  for (const doc of candidates) {
    const id = key(doc);
    const cached = index?.entries.get(id);
    if (cached) {
      index!.entries.delete(id);
      index!.entries.set(id, cached);
    } else {
      const raw = await doc.read();
      fresh.set(doc, raw);
      // Include both raw Markdown for literal history queries and visible text.
      add(id, raw);
    }
    if (Date.now() - slice >= 10) {
      await new Promise((resolve) => setImmediate(resolve));
      slice = Date.now();
    }
  }
  const ids = candidates.map((doc) => index?.entries.get(key(doc))?.row);
  const known = ids.filter((id): id is number => id !== undefined);
  const select = (expr: string) =>
    expr && index && known.length
      ? new Set(
          (
            index.find.all(expr, Math.min(...known), Math.max(...known), JSON.stringify(known)) as { rowid: number }[]
          ).map((r) => r.rowid),
        )
      : null;
  const strict = predicate(query, true),
    loose = predicate(query, false);
  const exact = select(strict);
  const matches = loose === strict ? exact : select(loose);
  const required = query.terms;
  for (const [i, doc] of candidates.entries()) {
    if (matches && ids[i] !== undefined && !matches.has(ids[i]!)) continue;
    const raw = fresh.get(doc) ?? (await doc.read());
    if (files && doc.kind !== 'user') {
      for (const { name, path } of linkNames(raw)) {
        if (links.length >= 200) break;
        if (readingMatch(name, query.terms, query.quoted)) links.push(path);
      }
    }
    const text = mode !== 'preview' ? raw : plain(doc.kind === 'user' ? searchInput(raw) : raw);
    // Exact FTS hits still need verification (grams can occur far apart).
    let match;
    if (literal !== undefined) {
      const at = text.toLowerCase().indexOf(literal);
      if (at < 0) continue;
      match = { rank: 0, start: at, hits: [[at, at + literal.length] as [number, number]] };
    } else {
      const precise = ids[i] !== undefined && exact?.has(ids[i]!) ? readingMatch(text, required, required) : null;
      match = precise ?? readingMatch(text, required, query.quoted);
    }
    if (!match || !text) continue;
    const start = Math.max(0, match.start - 40);
    rows.push({
      id: doc.id,
      kind: doc.kind,
      timestamp: doc.timestamp,
      text: mode !== 'preview' ? text : text.slice(start, start + 250),
      match:
        mode !== 'preview'
          ? match
          : { ...match, start: match.start - start, hits: match.hits.map(([a, b]) => [a - start, b - start]) },
    });
  }
  return { rows, links };
}

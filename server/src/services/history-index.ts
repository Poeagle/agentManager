import { dropSearchText } from './history-filter.js';
import Database from 'better-sqlite3';
import {
  searchInput,
  fold,
  matchesFilter,
  plain,
  readingMatch,
  type SearchQuery,
  type SearchMatch,
  type SearchRow,
  type SearchPage,
} from '../shared/history-search.js';

// An in-memory, contentless candidate index. Only the caller's current, authorized
// page supplies document IDs. Always verify candidates against the source text.
type Document = Omit<SearchRow, 'text'> & { key: string; signature?: string; read: () => Promise<string> };
type IndexEntry = { row: number; cost: number };
const pageLimit = 16 * 1024 * 1024;
type NativePage = { prepared?: PreparedRow[]; rows: SearchRow[]; generation: string | null; before?: string; hasMore: boolean };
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
  if (page.rows.reduce((sum,row)=>sum+row.text.length,0)>pageLimit/16) return;
  const prepared=page.rows.map(prepareSearchRow);
  const size = key.length * 2 + 256 + prepared.reduce((sum,r)=>sum+r.cost,0);
  if (size > pageLimit / 4) return;
  pages.set(key, { page:{...page,prepared}, size });
  pageBytes += size;
  while (pageBytes > pageLimit || pages.size > 512) {
    const [id, value] = pages.entries().next().value!;
    pages.delete(id);
    pageBytes -= value.size;
  }
  return pages.get(key)?.page;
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
async function warmSlice() {
  const batch: [string,string][]=[];
  let bytes=0;
  for (const [id, text] of pending) {
    pending.delete(id);
    queuedBytes -= (id.length + text.length) * 2;
    batch.push([id,text]);
    bytes+=(id.length+text.length)*2;
    if(bytes>=64*1024)break;
  }
  if(batch.length)await dispatchIndex({add:batch});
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
  dropSearchText(tab);
  void dispatchIndex({drop:tab});
}
function evict(tab:string) {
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

// Return one byte for each caller-authorized key. Missing/evicted entries
// always fall back to verification against the authenticated original.
const excluded=1, candidate=2, preciseCandidate=3;
export type IndexTask={drop:string}|{add:[string,string][]}|{
  keys:string[];strict:string;loose:string;add?:[string,string][];
};
type IndexRunner=(task:IndexTask)=>Promise<Uint8Array>;
let runner:IndexRunner|undefined;
export function setIndexRunner(next?:IndexRunner){runner=next;}

async function dispatchIndex(task:IndexTask) {
  try {return runner?await runner(task):runIndexTask(task);}
  catch {return new Uint8Array(0);}
}

export function runIndexTask(task:IndexTask):Uint8Array {
  if('drop' in task){
    evict(task.drop);
    return new Uint8Array(0);
  }
  if(task.add)for(const [key,raw] of task.add)add(key,raw);
  if(!('keys' in task)||!index)return new Uint8Array(0);
  const store=index;
  const ids=task.keys.map(key=>{
    const entry=store.entries.get(key);
    if(!entry)return;
    store.entries.delete(key);
    store.entries.set(key,entry);
    return entry.row;
  });
  const known=ids.filter((id):id is number=>id!==undefined);
  if(!known.length)return new Uint8Array(0);
  const args=[Math.min(...known),Math.max(...known),JSON.stringify(known)];
  const select=(expr:string)=>expr?new Set((store.find.all(expr,...args) as {rowid:number}[]).map(r=>r.rowid)):null;
  const exact=select(task.strict);
  const matches=task.loose===task.strict?exact:select(task.loose);
  return Uint8Array.from(ids,id=>id===undefined?0:matches&&!matches.has(id)?excluded:
    exact?.has(id)?preciseCandidate:candidate);
}

// Encrypted archive metadata holds a compact character presence filter.
// False positives are fine: every candidate is checked against its original.
export function historySignature(text: string) {
  if (text.length > 8192) return;
  const bytes = Buffer.alloc(64);
  for (const value of [text.toLowerCase(), fold(text)]) {
    for (let i = 0; i < value.length; i++) {
      const bit = value.charCodeAt(i) & 511;
      bytes[bit >>> 3] |= 1 << (bit & 7);
    }
  }
  return bytes.toString('base64');
}

function archiveCandidates(terms: string[]) {
  const bits = new Set<number>();
  for (const term of terms) for (let i = 0; i < term.length; i++) bits.add(term.charCodeAt(i) & 511);
  return (signature?: string) => {
    if (!signature || !bits.size) return true;
    const bytes = Buffer.from(signature, 'base64');
    if (bytes.length !== 64) return true;
    for (const bit of bits) if (!(bytes[bit >>> 3] & (1 << (bit & 7)))) return false;
    return true;
  };
}

// Hot search works on the same public text as the disk path. Keep the raw
// text for archive offsets, and prepare folded text once, outside the query.
export function prepareSearchRow(row: SearchRow) {
  const visible = plain(row.kind === 'user' ? searchInput(row.text) : row.text);
  const folded = fold(visible);
  const names = row.files?.map((file) => file.name).join(' ');
  const links: { name: string; path: string }[] = [];
  let overflow = false;
  if (row.kind !== 'user')
    for (const link of linkNames(row.text)) {
      if (links.length === 200) {
        overflow = true;
        break;
      }
      links.push(link);
    }
  const bits = new Uint32Array(16);
  for (const value of [folded, fold(names ?? ''), ...links.map((link) => fold(link.name))]) {
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      bits[(code >>> 5) & 15] |= 1 << (code & 31);
    }
  }
  const cost =
    640 +
    2 * (row.text.length + visible.length + folded.length + (names?.length ?? 0)) +
    (row.files?.reduce((sum, file) => sum + 2 * (file.path.length + file.name.length) + 160, 0) ?? 0) +
    links.reduce((sum, link) => sum + 2 * (link.name.length + link.path.length) + 128, 0);
  return { row, visible, folded, names, links, overflow, bits, cost };
}
export type PreparedRow = ReturnType<typeof prepareSearchRow>;

export async function searchPrepared(rows: Iterable<PreparedRow>, query: SearchQuery, files: boolean, media: boolean) {
  const hits: SearchPage['rows'] = [],
    links: string[] = [];
  const chars = query.terms.join('');
  let slice = performance.now();
  outer: for (const item of rows) {
    if (performance.now() - slice >= 3) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      slice = performance.now();
    }
    const { row, visible, folded, names, bits } = item;
    if (!matchesFilter(query, row.kind === 'user' ? 'user' : 'assistant', row.timestamp)) continue;
    if (!files || !item.overflow)
      for (let i = 0; i < chars.length; i++) {
        const code = chars.charCodeAt(i);
        if (!(bits[(code >>> 5) & 15] & (1 << (code & 31)))) continue outer;
      }
    if (files)
      for (const link of item.overflow ? linkNames(row.text) : item.links) {
        if (links.length >= 200) break;
        if (readingMatch(link.name, query.terms, query.quoted)) links.push(link.path);
      }
    let text = visible;
    let match = readingMatch(folded, query.terms, query.quoted, true);
    if (media && names && (!match || match.rank >= 2)) {
      const combined = visible + ' ' + names;
      const withFiles = readingMatch(combined, query.terms, query.quoted);
      if (withFiles && (!match || withFiles.rank < match.rank)) {
        text = combined;
        match = withFiles;
      }
    }
    if (!match || !text) continue;
    hits.push(preview(row, text, match, media));
  }
  return { rows: hits, links };
}

function preview(row: Omit<SearchRow, 'text'>, text: string, match: SearchMatch, media: boolean) {
  const start = Math.max(0, match.start - 40);
  return {
    id: row.id,
    kind: row.kind,
    timestamp: row.timestamp,
    ...(media && row.files?.length && { files: row.files }),
    text: text.slice(start, start + 250),
    match: {
      ...match,
      start: match.start - start,
      hits: match.hits.map(([a, b]): [number, number] => [a - start, b - start]),
    },
  };
}

export async function searchDocuments(
  tab: string,
  docs: Document[],
  query: SearchQuery,
  files = false,
  mode: 'preview' | 'literal' | 'fulltext' = 'preview',
  maxRows?: number,
  scannedText?: string[],
) {
  const rows: SearchPage['rows'] = [],
    links: string[] = [];
  const literal = mode === 'literal' ? query.terms[0].toLowerCase() : undefined;
  query = { ...query, terms: query.terms.map(fold), quoted: query.quoted.map(fold) };
  const candidates = docs.filter((d) => matchesFilter(query, d.kind === 'user' ? 'user' : 'assistant', d.timestamp));
  // Agent pages have a strict row budget. Avoid building FTS for a cold
  // page (including unread entries past the continuation cursor).
  const fresh = new Map<Document, string>();
  let flags: Uint8Array;
  if (
    !files &&
    ((maxRows !== undefined && mode !== 'preview') || (mode === 'preview' && candidates.some((doc) => doc.signature)))
  ) {
    // Markdown normalization can insert spaces. Other visible characters
    // must occur in the original or the associated file names.
    const possible = archiveCandidates(
      literal !== undefined
        ? [literal]
        : mode === 'preview'
          ? query.terms.map((term) => term.replaceAll(' ', ''))
          : query.terms,
    );
    flags = Uint8Array.from(candidates, (doc) => (possible(doc.signature) ? candidate : excluded));
  } else {
    const key = (d: Document) => tab + '\0' + d.key;
    const keys = candidates.map(key);
    const lookup = { keys, strict: predicate(query, true), loose: predicate(query, false) };
    flags = await dispatchIndex(lookup);
    let batch: [string, string][] = [];
    let size = 0;
    for (const [i, doc] of candidates.entries()) {
      if (flags[i]) continue;
      const raw = await doc.read();
      fresh.set(doc, raw);
      if (raw.length > 32768) continue;
      batch.push([keys[i], raw]);
      size += (keys[i].length + raw.length) * 2;
      if (size >= 64 * 1024) {
        await dispatchIndex({ add: batch });
        batch = [];
        size = 0;
      }
    }
    if (fresh.size) flags = await dispatchIndex({ ...lookup, add: batch });
  }
  let slice = Date.now();
  const required = query.terms;
  for (const [i, doc] of candidates.entries()) {
    if (flags[i] === excluded && !doc.files?.length) continue;
    if (Date.now() - slice >= 5) {
      await new Promise((resolve) => setImmediate(resolve));
      slice = Date.now();
    }
    const raw = fresh.get(doc) ?? (await doc.read());
    if (files && doc.kind !== 'user') {
      for (const { name, path } of linkNames(raw)) {
        if (links.length >= 200) break;
        if (readingMatch(name, query.terms, query.quoted)) links.push(path);
      }
    }
    let text = mode !== 'preview' ? raw : plain(doc.kind === 'user' ? searchInput(raw) : raw);
    if (scannedText) scannedText.push(doc.files?.length ? text + ' ' + doc.files.map((f) => f.name).join(' ') : text);
    // Exact FTS hits still need verification (grams can occur far apart).
    let match;
    if (literal !== undefined) {
      const at = text.toLowerCase().indexOf(literal);
      if (at < 0) continue;
      match = { rank: 0, start: at, hits: [[at, at + literal.length] as [number, number]] };
    } else {
      const precise = flags[i] === preciseCandidate ? readingMatch(text, required, required) : null;
      match = precise ?? readingMatch(text, required, query.quoted);
      if (doc.files?.length && (!match || match.rank >= 2)) {
        const names = doc.files.map((file) => file.name).join(' ');
        const combined = text + ' ' + names;
        const withFiles = readingMatch(combined, required, query.quoted);
        if (withFiles && (!match || withFiles.rank < match.rank)) {
          match = withFiles;
          text = combined;
        }
      }
    }
    if (!match || !text) continue;
    rows.push(
      mode === 'preview'
        ? preview(doc, text, match, true)
        : {
            id: doc.id,
            kind: doc.kind,
            timestamp: doc.timestamp,
            text,
            match,
          },
    );
    if (maxRows !== undefined && rows.length >= maxRows) break;
  }
  return { rows, links };
}

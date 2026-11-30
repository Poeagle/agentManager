import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { join, relative } from 'node:path';
import { Worker } from 'node:worker_threads';
import { StringDecoder } from 'node:string_decoder';
import { legacyTabStorageRoot, preserveReferencedTabAttachments, tabFileDirectory, tabStoragePath, tabStorageRoot, tabUserFile } from './tab-storage.js';
import { parseBriefContext } from '../shared/conversation-brief.js';
import { automaticConversationContext } from '../shared/conversation-context.js';
import type { AgentContext, AgentMessage } from './agents/types.js';
import { canonicalStoragePath } from './attachment-storage.js';
import { decorateConversationAttachments } from './conversation-attachments.js';
import { sessionAgentContext } from './agents/session.js';
import { getDb } from '../db/index.js';
import { nativeConversationId } from './session-identity.js';
import { readConversation } from './conversation-reader.js';

type Kind = 'user' | 'progress' | 'final';
type Source = { number: number; key: string; generation: string | null; head: string | null };
type Entry = { id: string; kind: Kind; timestamp: string | null; start: number; bytes: number; files?: string[] };
type Index = { bytes: number; sources: Source[]; entries: Entry[] };
type CaptureResult = 'saved' | 'empty' | 'unavailable' | 'unsupported';
type MemoryQuery = { before?: string; limit: number; q?: string; regex?: string; from?: string; to?: string; from_entry?: number; to_entry?: number };
type Match = { index: number; text_offset: number; text: string; next_offset: number | null };

export const tabMemoryLimits = { page_size: 20, preview_chars: 600, message_chars: 6000 } as const;
const scanLimit = 120;
const maxMessageBytes = 16 * 1024 * 1024;
const scanBytes = 2 * maxMessageBytes;
const memoryRoot = tabStorageRoot;
const writes = new Map<string, Promise<unknown>>();
let activeRegexSearches = 0;

export class TabMemoryRegexError extends Error {}

const tabPath = tabStoragePath;

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT';
}

async function writeArchive<T>(path: string, work: () => Promise<T>): Promise<T> {
  const running = (writes.get(path) ?? Promise.resolve()).catch(() => {}).then(work);
  writes.set(path, running);
  try { return await running; } finally {
    if (writes.get(path) === running) writes.delete(path);
  }
}

async function ensureDirectory(path: string, create = false): Promise<boolean> {
  if (create) await mkdir(path, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const stat = await lstat(path).catch(error => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (!stat) return false;
  if (!stat.isDirectory()) throw Error('标签页归档目录无效');
  return true;
}

async function openRegular(path: string, flags = constants.O_RDONLY): Promise<FileHandle> {
  const file = await open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  if ((await file.stat()).isFile()) return file;
  await file.close();
  throw Error('标签页归档文件无效');
}

async function syncDirectory(path: string): Promise<void> {
  const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await dir.sync(); } finally { await dir.close(); }
}

async function readIndex(path: string): Promise<Index> {
  const empty = { bytes: 0, sources: [], entries: [] };
  if (!await ensureDirectory(memoryRoot()) || !await ensureDirectory(path)) return empty;
  const file = await openRegular(join(path, 'index.json')).catch(error => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (!file) return empty;
  try {
    const index: Index = JSON.parse(await file.readFile('utf8'));
    if (!Number.isSafeInteger(index.bytes) || index.bytes < 0 || !Array.isArray(index.sources) || !Array.isArray(index.entries)) {
      throw Error('标签页归档索引无效');
    }
    return index;
  } finally {
    await file.close();
  }
}

async function saveIndex(path: string, index: Index) {
  const temporary = join(path, '.' + randomUUID() + '.tmp');
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(index) + '\n', 'utf8');
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, join(path, 'index.json'));
    await syncDirectory(path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function writeAt(file: FileHandle, data: Buffer, position: number) {
  for (let offset = 0; offset < data.length;) {
    const { bytesWritten } = await file.write(data, offset, data.length - offset, position + offset);
    if (!bytesWritten) throw Error('标签页归档写入未完成');
    offset += bytesWritten;
  }
}

async function readAt(file: FileHandle, position: number, bytes: number): Promise<Buffer> {
  if (!Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > maxMessageBytes) {
    throw Error('标签页归档位置无效');
  }
  const data = Buffer.alloc(bytes);
  for (let offset = 0; offset < bytes;) {
    const { bytesRead } = await file.read(data, offset, bytes - offset, position + offset);
    if (!bytesRead) throw Error('标签页归档正文不完整');
    offset += bytesRead;
  }
  return data;
}

function sourceKey(context: AgentContext, nativeId = context.nativeId, environment = context.session.agent_environment_id) {
  const { session } = context;
  return JSON.stringify([session.agent_id || session.cli_type, environment || 'native', nativeId]);
}

function publicText(message: AgentMessage): { kind: Kind; text: string } | undefined {
  if (message.streaming || message.queued || message.presentation || message.phase === 'error') return;
  if (message.role === 'user') {
    const text = parseBriefContext(message.text)?.input ?? message.text;
    if (!automaticConversationContext(text)) return { kind: 'user', text };
  } else if (message.phase === 'final' || message.phase === 'commentary') {
    const text = message.content_blocks?.length
      ? message.content_blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n\n')
      : message.text;
    return { kind: message.phase === 'final' ? 'final' : 'progress', text };
  }
}

async function appendDialogue(path: string, index: Index, source: Source, spool: FileHandle, pending: Entry[], existing: Set<string>) {
  const file = await openRegular(join(path, 'conversation.md'), constants.O_RDWR | constants.O_CREAT);
  let position = index.bytes;
  const append = async (data: Buffer) => {
    await writeAt(file, data, position);
    position += data.length;
  };
  try {
    const stat = await file.stat();
    if (stat.size < position) throw Error('标签页归档正文不完整');
    // A restart between the append and index commit can leave an unindexed tail.
    if (stat.size > position) await file.truncate(position);
    if (!position) await append(Buffer.from('# 标签页对话归档\n\n'));
    if (!existing.size) await append(Buffer.from(`## 会话阶段 ${source.number}\n\n`));
    for (const entry of pending.reverse()) {
      const label = { user: '用户', progress: 'Progress', final: 'Final' }[entry.kind];
      await append(Buffer.from(`### ${entry.timestamp ?? '时间未知'} · ${label}\n\n`));
      const start = position;
      await append(await readAt(spool, entry.start, entry.bytes));
      await append(Buffer.from('\n\n'));
      index.entries.push({ ...entry, start });
    }
    await file.sync();
    index.bytes = position;
  } finally {
    await file.close();
  }
}

/** Page backwards through the canonical public history and append new messages
 * in chronological order. Only a small index stays in memory while scanning. */
export function captureTabConversationMemory(context: AgentContext, current: () => boolean = () => true, includeGeneratedImages = false, archiveTabId = context.session.id): Promise<CaptureResult> {
  const { session, nativeId } = context;
  if (!nativeId || !session.id || !session.created_by_user_id || !archiveTabId) return Promise.resolve('unsupported');
  const path = tabPath(archiveTabId);
  return writeArchive(path, () => current() ? captureDialogue(context, path, current, includeGeneratedImages) : Promise.resolve('unsupported'));
}

async function captureDialogue(context: AgentContext, path: string, current: () => boolean, includeGeneratedImages: boolean): Promise<CaptureResult> {
  const { session, nativeId, projectPath } = context;
  const index = await readIndex(path);
  const key = sourceKey(context);
  const prior = index.sources.find(entry => entry.key === key);
  const source: Source = prior ?? { number: (index.sources.at(-1)?.number ?? 0) + 1, key, generation: null, head: null };
  const existing = new Set(index.entries.filter(entry => entry.id.startsWith(source.number + '-')).map(entry => entry.id));
  const seen = new Set(existing);
  const pending: Entry[] = [];
  const temporary = join(path, '.' + randomUUID() + '.capture');
  let spool: FileHandle | undefined, spoolBytes = 0;
  let before: string | undefined, newest: string | undefined;
  let generation: string | null | undefined;
  let emptyPages = 0;

  try {
    for (;;) {
      if (!current()) return 'unsupported';
      const page = await readConversation({ ...session, native_session_id: nativeId, project_path: projectPath,
        cli_type: session.cli_type ?? null, claude_session_id: session.claude_session_id ?? null, codex_session_id: session.codex_session_id ?? null },
      { before, limit: 80, plainText: true, includeGeneratedImages });
      if (!page.available && generation === undefined) return 'unavailable';
      if (!page.available || (generation !== undefined && (page.reset || generation !== page.generation))) {
        throw Error('原会话历史在归档时变化，请重试。');
      }
      generation = page.generation;
      if (!page.messages.length) {
        if (!page.has_more) break;
        if (++emptyPages > 32) throw Error('无法完整读取原会话，已暂停归档。');
        continue;
      }
      emptyPages = 0;
      newest ??= page.messages.at(-1)!.id;
      const next = page.messages[0].id;
      if (!next || next === before) throw Error('原会话历史分页未推进，已暂停归档。');

      for (const message of decorateConversationAttachments(session.id!, [...page.messages].reverse())) {
        const hash = createHash('sha256').update(message.id).digest('hex').slice(0, 32);
        const id = source.number + '-' + hash;
        if (seen.has(id)) continue;
        const content = publicText(message);
        if (!content?.text.trim()) continue;
        if (!spool) {
          await ensureDirectory(memoryRoot(), true);
          await ensureDirectory(path, true);
          spool = await open(temporary, 'wx+', 0o600);
        }
        const body = Buffer.from(content.text, 'utf8');
        if (body.length > maxMessageBytes) throw Error('单条消息超出归档可读范围，已保留原会话。');
        await writeAt(spool, body, spoolBytes);
        const time = message.timestamp ? Date.parse(message.timestamp) : NaN;
        const files = (message.attachments ?? []).flatMap(item => {
          const file = tabUserFile(item.path);
          return file && file.id === session.id ? [relative(path, file.path)] : [];
        });
        pending.push({ id, kind: content.kind, timestamp: Number.isFinite(time) ? new Date(time).toISOString() : null,
          start: spoolBytes, bytes: body.length, ...(files.length ? { files } : {}) });
        spoolBytes += body.length;
        seen.add(id);
      }
      if (!page.has_more || (!includeGeneratedImages && source.head && generation === source.generation && page.messages.some(message => message.id === source.head))) break;
      before = next;
    }

    if (!current()) return 'unsupported';
    if (spool) await appendDialogue(path, index, source, spool, pending, existing);
    if ((prior || pending.length) && newest && (pending.length || source.head !== newest || source.generation !== generation)) {
      source.head = newest;
      source.generation = generation ?? null;
      if (!prior) index.sources.push(source);
      await saveIndex(path, index);
      await syncDirectory(memoryRoot());
    }
    return prior || pending.length ? 'saved' : 'empty';
  } finally {
    if (spool) {
      await spool.close();
      await rm(temporary, { force: true });
    }
  }
}

/**
 * The storage-layout migration copies existing Markdown. This one-time pass
 * also captures readable native dialogue, even for tabs never compacted.
 */
export async function backfillTabConversationMemory(continueWork: () => boolean = () => true) {
  const db = getDb();
  const marker = 'tab_conversation_archive_backfill_v1';
  const readMarker = db.prepare('SELECT value FROM settings WHERE key=?');
  if (readMarker.get(marker)) return;
  const report = { saved: 0, empty: 0, unavailable: 0, failed: 0, changed: 0, unbound: 0, unowned: 0 };
  const highWater = (db.prepare('SELECT max(rowid) AS last FROM sessions').get() as { last: number | null }).last ?? 0;
  const read = db.prepare('SELECT rowid AS position,* FROM sessions WHERE rowid>? AND rowid<=? ORDER BY rowid LIMIT 32');
  const readBinding = db.prepare('SELECT * FROM sessions WHERE id=?');
  let cursor = 0;
  while (continueWork()) {
    const rows = read.all(cursor,highWater) as Array<AgentContext['session'] & { id: string; position: number }>;
    if (!rows.length) {
      db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').run(marker,JSON.stringify(report));
      return report;
    }
    for (const row of rows) {
      if (!continueWork()) return;
      cursor = row.position;
      if (!row.created_by_user_id || !row.project_id) { report.unowned++; continue; }
      try {
        tabFileDirectory(row.id,'attachments',true);
        tabFileDirectory(row.id,'artifacts',true);
        const nativeId = nativeConversationId(row);
        if (!nativeId) { report.unbound++; continue; }
        const current = () => {
          if (!continueWork()) return false;
          const live = readBinding.get(row.id) as AgentContext['session'] | undefined;
          return !!live && live.created_by_user_id === row.created_by_user_id && live.project_id === row.project_id
            && live.agent_environment_id === row.agent_environment_id && nativeConversationId(live) === nativeId;
        };
        const result = await captureTabConversationMemory(sessionAgentContext(row,{nativeId}),current,true);
        report[result === 'unsupported' ? 'changed' : result]++;
      } catch { report.failed++; }
    }
  }
}

/** A verified native fork carries the same conversation and archive segment. */
export async function transferTabConversationMemory(context: AgentContext, nativeId: string, environment: string) {
  if (!context.session.id || context.session.mode !== 'session') return;
  const path = tabPath(context.session.id);
  await writeArchive(path, async () => {
    const index = await readIndex(path);
    const source = index.sources.find(entry => entry.key === sourceKey(context));
    if (!source) return;
    source.key = sourceKey(context, nativeId, environment);
    source.generation = null;
    source.head = null;
    await saveIndex(path, index);
  });
}

export async function removeTabConversationMemory(tabId: string) {
  const path = tabPath(tabId);
  await writeArchive(path, async () => {
    await preserveReferencedTabAttachments(tabId);
    if (await ensureDirectory(memoryRoot())) await rm(path, { recursive: true, force: true });
    const legacy = canonicalStoragePath(legacyTabStorageRoot());
    if (legacy !== memoryRoot() && await ensureDirectory(legacy)) await rm(join(legacy,tabId), { recursive: true, force: true });
  });
}

function entryInfo(entry: Entry, number: number) {
  return { id: entry.id, entry_number: number, timestamp: entry.timestamp,
    role: entry.kind === 'user' ? 'user' : 'assistant',
    phase: entry.kind === 'user' ? null : entry.kind === 'progress' ? 'commentary' : 'final' };
}

function excerpt(text: string, offset: number, length: number) {
  let end = offset + length;
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  return { text: text.slice(offset, end), next_offset: end < text.length ? end : null };
}

async function regexMatches(file: string, pattern: string, ranges: Entry[], limit: number): Promise<{ matches: Match[]; scanned: number }> {
  if (activeRegexSearches >= 2) throw new TabMemoryRegexError('已有正则查询在执行，请稍后重试');
  activeRegexSearches++;
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // Run user-supplied patterns off the request thread so pathological
    // backtracking can be interrupted without blocking the API.
    worker = new Worker(`
      const { workerData, parentPort } = require('node:worker_threads');
      const { openSync, readSync, closeSync, constants } = require('node:fs');
      const data = workerData;
      const re = new RegExp(data.pattern, 'iu');
      const file = openSync(data.file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const matches = [];
      let scanned = 0;
      try {
        for (const [index, range] of data.ranges.entries()) {
          const bytes = Buffer.alloc(range.bytes);
          let offset = 0;
          while (offset < bytes.length) {
            const n = readSync(file, bytes, offset, bytes.length - offset, range.start + offset);
            if (!n) throw Error('Archive text is incomplete');
            offset += n;
          }
          scanned++;
          const text = bytes.toString('utf8');
          const hit = re.exec(text);
          if (!hit) continue;
          const start = Math.max(0, hit.index - 100);
          let end = start + data.preview;
          if (end < text.length && /[\\uD800-\\uDBFF]/.test(text[end - 1])) end--;
          matches.push({ index, text_offset: start, text: text.slice(start, end), next_offset: end < text.length ? end : null });
          if (matches.length >= data.limit) break;
        }
        parentPort.postMessage({ matches, scanned });
      } finally { closeSync(file); }
    `, { eval: true, workerData: { file, pattern, ranges, limit, preview: tabMemoryLimits.preview_chars } });
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new TabMemoryRegexError('正则搜索超时，请缩小时间或条数范围')), 1500);
      worker!.once('message', resolve);
      worker!.once('error', reject);
    });
  } finally {
    clearTimeout(timer);
    await worker?.terminate();
    activeRegexSearches--;
  }
}

export async function listTabConversationMemory(tabId: string, query: MemoryQuery) {
  if (query.regex) {
    try { new RegExp(query.regex, 'iu'); }
    catch { throw new TabMemoryRegexError('无效的正则表达式'); }
  }
  const path = tabPath(tabId);
  const { entries } = await readIndex(path);
  const before = query.before === undefined ? entries.length : entries.findIndex(entry => entry.id === query.before);
  if (before < 0) return null;
  const from = query.from ? Date.parse(query.from) : undefined;
  const to = query.to ? Date.parse(query.to) : undefined;
  const term = query.q?.toLowerCase();
  const first = (query.from_entry ?? 1) - 1;
  const last = Math.min(before, query.to_entry ?? entries.length);
  const relevant: { entry: Entry; number: number }[] = [];
  const searching = !!(term || query.regex);
  const maxEntries = searching ? scanLimit : query.limit;
  let bytes = 0, hasOlder = false;
  for (let index = last - 1; index >= first; index--) {
    const entry = entries[index];
    const time = entry.timestamp ? Date.parse(entry.timestamp) : null;
    if ((from !== undefined && (time === null || time < from)) ||
      (to !== undefined && (time === null || time >= to))) continue;
    if (relevant.length >= maxEntries || (searching && bytes + entry.bytes > scanBytes)) {
      hasOlder = true;
      break;
    }
    relevant.push({ entry, number: index + 1 });
    bytes += entry.bytes;
  }
  const ranges = relevant;
  if (!ranges.length) return { messages: [], next_before: null };
  const fileName = join(path, 'conversation.md');
  const matches: Match[] = [];
  let scanned = 0;
  if (query.regex) {
    const found = await regexMatches(fileName, query.regex, ranges.map(range => range.entry), query.limit);
    matches.push(...found.matches);
    scanned = found.scanned;
  } else {
    const file = await openRegular(fileName);
    try {
      for (const [index, { entry }] of ranges.entries()) {
        const bytes = term ? entry.bytes : Math.min(entry.bytes, 4 * (tabMemoryLimits.preview_chars + 1));
        const data = await readAt(file, entry.start, bytes);
        const text = bytes === entry.bytes ? data.toString('utf8') : new StringDecoder('utf8').write(data);
        scanned++;
        const match = term ? text.toLowerCase().indexOf(term) : 0;
        if (match < 0) continue;
        const offset = Math.max(0, match - 100);
        matches.push({ index, text_offset: offset, ...excerpt(text, offset, tabMemoryLimits.preview_chars) });
        if (matches.length >= query.limit) break;
      }
    } finally {
      await file.close();
    }
  }
  return {
    messages: matches.map(({ index, ...preview }) => ({ ...entryInfo(ranges[index].entry, ranges[index].number), ...preview })).reverse(),
    next_before: hasOlder || scanned < ranges.length ? ranges[scanned - 1].entry.id : null,
  };
}

export async function readTabConversationMemory(tabId: string, id: string, offset: number) {
  const path = tabPath(tabId);
  const { entries } = await readIndex(path);
  const index = entries.findIndex(entry => entry.id === id);
  if (index < 0) return null;
  const entry = entries[index];
  const file = await openRegular(join(path, 'conversation.md'));
  try {
    const text = (await readAt(file, entry.start, entry.bytes)).toString('utf8');
    return { message: entryInfo(entry, index + 1), offset, ...excerpt(text, offset, tabMemoryLimits.message_chars) };
  } finally {
    await file.close();
  }
}

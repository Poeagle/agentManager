import { excludesSearch, rememberSearchText } from './history-filter.js';
import { prepareSearchRow, searchPrepared, type PreparedRow, historySignature, searchDocuments, dropHistoryIndex, warmHistoryIndex } from './history-index.js';
import { withHistoryRead } from './history-read-limit.js';
import { turnAt,type TurnLookup } from './history-turns.js';
import { messageFiles } from './agent-artifacts.js';
import { parseBriefContext } from '../shared/conversation-brief.js';
import { parseSearch, type SearchQuery, type SearchRow, type HistoryFile } from '../shared/history-search.js';
import { archiveCipherOverhead, archiveCiphertext, archiveEncryptionEnabled, openArchive, sealArchive } from './archive-encryption.js';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, type FileHandle } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { StringDecoder } from 'node:string_decoder';
import { legacyTabStorageRoot, preserveReferencedTabAttachments, tabFileDirectory, tabStoragePath, tabStorageRoot } from './tab-storage.js';
import { automaticConversationContext } from '../shared/conversation-context.js';
import type { AgentContext, AgentMessage, AgentStatistics } from './agents/types.js';
import { canonicalStoragePath } from './attachment-storage.js';
import { decorateConversationAttachments } from './conversation-attachments.js';
import { sessionAgentContext } from './agents/session.js';
import { getDb } from '../db/index.js';
import { sessionFactsEnabled } from './session-statistics.js';
import { nativeConversationId } from './session-identity.js';
import { projectChannelInputs } from './platform-ai/channel-inputs.js';
import { linkConversationInputs } from './conversation-input-links.js';
import { archivedBoundaryUsage, retainedArchiveSource } from './conversation-boundary-usage.js';
import { conversationMessageId, publicAssistantText, readConversation } from './conversation-reader.js';

type Kind = 'user' | 'progress' | 'final';
type Boundary = { action: 'new' | 'brief' | 'compact'; timestamp: string; duration_ms?:number; before_tokens?:number; before_window?:number };
// Keep only measurements and placement. A model summary is private context,
// never a public message or a searchable entry in the agent archive.
type CompactMark = {kind:'compact';id:string;timestamp:string|null;at:number;position:number;
  before_tokens:number|null;after_tokens:number|null;before_window?:number;after_window?:number;duration_ms:number|null};
type Source = { separateAnswers?: true; inlineStatistics?: true; compactions?:CompactMark[]; end?: Boundary; number: number; key: string; generation: string | null; head: string | null };
type Block = { bytes: number; chars: number };
type Entry = { turnKey?:string; signature?: string; statistics?: AgentStatistics; clientId?: string; id: string; kind: Kind; timestamp: string | null; start: number; bytes: number; files?: string[]; media?: HistoryFile[]; blocks?: Block[] };
type Index = { encrypted?: true; bytes: number; sources: Source[]; entries: Entry[] };
type CaptureResult = 'saved' | 'empty' | 'unavailable' | 'unsupported';
type MemoryQuery = { mode?: 'fulltext' | 'literal'; before?: string; limit: number; q?: string; regex?: string; from?: string; to?: string; from_entry?: number; to_entry?: number };
type Match = { index: number; text_offset: number; text: string; next_offset: number | null };

export const tabMemoryLimits = { page_size: 20, preview_chars: 600, message_chars: 6000 } as const;
const scanLimit = 120;
const archiveBlockBytes = 16 * 1024;
const maxMessageBytes = 16 * 1024 * 1024;
const scanBytes = 2 * maxMessageBytes;
const memoryRoot = tabStorageRoot;
const writes = new Map<string, Promise<unknown>>();
const indexCache = new Map<string, { ciphertext: Buffer; data: Index; bytes: number }>();
const maxIndexCacheBytes = 16 * 1024 * 1024;
let indexCacheBytes = 0;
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
  if (!stat.isDirectory()) throw Error('agent 归档目录无效');
  return true;
}

async function openRegular(path: string, flags = constants.O_RDONLY): Promise<FileHandle> {
  const file = await open(path, flags | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  if ((await file.stat()).isFile()) return file;
  await file.close();
  throw Error('agent 归档文件无效');
}

async function syncDirectory(path: string): Promise<void> {
  const dir = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { await dir.sync(); } finally { await dir.close(); }
}

async function readIndex(path: string, storageRoot = memoryRoot(), migrating = false): Promise<Index> {
  const empty = { bytes: 0, sources: [], entries: [] };
  if (!await ensureDirectory(storageRoot) || !await ensureDirectory(path)) return empty;
  const file = await openRegular(join(path, 'index.json')).catch(error => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (!file) return empty;
  try {
    const {size}=await file.stat();
    // One bounded read replaces many small readFile chunks on hot indexes.
    // Still verify the exact bytes, even if a writer preserved all timestamps.
    const data = size<=maxIndexCacheBytes ? await readAt(file,0,size) : await file.readFile();
    const encrypted = archiveCiphertext(data);
    // An in-place overwrite can leave filesystem timestamps and size unchanged.
    const cacheable = encrypted && archiveEncryptionEnabled() && !migrating && data.length <= maxIndexCacheBytes;
    const cached = indexCache.get(path);
    if (cached) {
      indexCache.delete(path);
      if (cacheable && cached.ciphertext.equals(data)) {
        indexCache.set(path, cached);
        return cached.data;
      }
      indexCacheBytes -= cached.bytes;
    }
    if (!encrypted && archiveEncryptionEnabled() && !migrating) throw Error('agent 归档索引尚未完成加密迁移');
    const index: Index = JSON.parse((encrypted ? openArchive(data, archiveIdentity(path, 'index')) : data).toString('utf8'));
    if (encrypted !== (index.encrypted === true)) throw Error('agent 归档索引格式不一致');
    if (!Number.isSafeInteger(index.bytes) || index.bytes < 0 || !Array.isArray(index.sources) || !Array.isArray(index.entries)) {
      throw Error('agent 归档索引无效');
    }
    if (cacheable) {
      indexCache.set(path, { ciphertext:data, data: index, bytes: data.length });
      indexCacheBytes += data.length;
      while (indexCacheBytes > maxIndexCacheBytes || indexCache.size > 32) {
        const oldest = indexCache.keys().next().value!;
        indexCacheBytes -= indexCache.get(oldest)!.bytes;
        indexCache.delete(oldest);
      }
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
      const data = Buffer.from(JSON.stringify(index) + '\n');
      await file.writeFile(index.encrypted ? sealArchive(data, archiveIdentity(path, 'index')) : data);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, join(path, 'index.json'));
    if (snapshots.has(path)) {
      forgetSnapshot(path);
      void warmTabHistory(basename(path)).catch(()=>{});
    }
    await syncDirectory(path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function writeAt(file: FileHandle, data: Buffer, position: number) {
  for (let offset = 0; offset < data.length;) {
    const { bytesWritten } = await file.write(data, offset, data.length - offset, position + offset);
    if (!bytesWritten) throw Error('agent 归档写入未完成');
    offset += bytesWritten;
  }
}

async function readAt(file: FileHandle, position: number, bytes: number): Promise<Buffer> {
  if (!Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(bytes) || bytes < 0 || bytes > maxMessageBytes) {
    throw Error('agent 归档位置无效');
  }
  const data = Buffer.allocUnsafe(bytes); // Filled in full below or discarded on short read.
  for (let offset = 0; offset < bytes;) {
    const { bytesRead } = await file.read(data, offset, bytes - offset, position + offset);
    if (!bytesRead) throw Error('agent 归档正文不完整');
    offset += bytesRead;
  }
  return data;
}

function archiveIdentity(path: string, kind: string, id = '', chunk = 0) {
  return JSON.stringify(['tab-archive', basename(path), kind, id, chunk]);
}

function dialogueFile(path: string, index: Index) {
  return join(path, index.encrypted ? 'conversation.enc' : 'conversation.md');
}

async function writeEncryptedEntry(file: FileHandle, path: string, kind: string, entry: Entry, body: Buffer, verify = false) {
  let position = entry.start;
  const blocks: Block[] | undefined = body.length > archiveBlockBytes ? [] : undefined;
  for (let offset = 0, chunk = 0; offset < body.length; chunk++) {
    let end = Math.min(offset + archiveBlockBytes, body.length);
    // Keep a UTF-8 code point inside one block so the index can locate UTF-16 offsets.
    while (end < body.length && (body[end] & 0xc0) === 0x80) end--;
    const plain = body.subarray(offset, end);
    const identity = archiveIdentity(path, kind, entry.id, chunk);
    const ciphertext = sealArchive(plain, identity);
    await writeAt(file, ciphertext, position);
    if (verify && !openArchive(await readAt(file, position, ciphertext.length), identity).equals(plain)) {
      throw Error('agent 归档迁移校验失败');
    }
    if (blocks) blocks.push({ bytes: plain.length, chars: plain.toString('utf8').length });
    position += ciphertext.length;
    offset = end;
  }
  if (blocks) entry.blocks = blocks;
  return position;
}

async function readEncryptedEntry(file: FileHandle, path: string, kind: string, entry: Entry, bytes = entry.bytes) {
  const blocks: Buffer[] = [];
  let position = entry.start;
  let consumed = 0;
  for (let chunk = 0; consumed < bytes; chunk++) {
    const length = (entry.blocks?.[chunk].bytes ?? entry.bytes) + archiveCipherOverhead;
    const ciphertext = await readAt(file, position, length);
    const data = openArchive(ciphertext, archiveIdentity(path, kind, entry.id, chunk));
    blocks.push(data);
    consumed += data.length;
    position += length;
  }
  return Buffer.concat(blocks, bytes);
}

// Read consecutive small entries with one bounded I/O. Authentication stays
// per entry, including its original identity and chunk number. Long messages
// retain selective block reads, so previews never fetch an entire large body.
function pageReader(file:FileHandle,path:string,encrypted:boolean,entries:Entry[]) {
  let start=-1,buffer:Buffer|undefined;
  const overhead=encrypted ? archiveCipherOverhead : 0;
  const positions=new Map(entries.map((e,i)=>[e,i]));
  return async (entry:Entry,bytes=entry.bytes)=>{
    const end=entry.start+entry.bytes+overhead;
    if(entry.blocks || entry.bytes>64*1024 || entry.bytes<1 || bytes<entry.bytes)
      return encrypted ? readEncryptedEntry(file,path,'body',entry,bytes) : readAt(file,entry.start,bytes);
    if(!buffer || entry.start<start || end>start+buffer.length){
      start=entry.start;
      for(let i=(positions.get(entry)??entries.length)+1;i<entries.length;i++){
        const next=entries[i];
        if(next.blocks || next.start+next.bytes+overhead!==start || end-next.start>256*1024)break;
        start=next.start;
      }
      buffer=await readAt(file,start,end-start);
    }
    const data=buffer.subarray(entry.start-start,end-start);
    return encrypted ? openArchive(data,archiveIdentity(path,'body',entry.id)) : data;
  };
}

async function encryptedDialoguePage(file: FileHandle, path: string, entry: Entry, offset: number) {
  if (!entry.blocks) {
    const text = (await readEncryptedEntry(file, path, 'body', entry)).toString('utf8');
    return excerpt(text, offset, tabMemoryLimits.message_chars);
  }
  let text = '';
  let position = entry.start;
  let chars = 0;
  let start = offset;
  for (const [chunk, block] of entry.blocks.entries()) {
    const length = block.bytes + archiveCipherOverhead;
    if (chars + block.chars > offset) {
      if (!text) start = offset - chars;
      const bytes = await readAt(file, position, length);
      text += openArchive(bytes, archiveIdentity(path, 'body', entry.id, chunk)).toString('utf8');
      if (text.length > start + tabMemoryLimits.message_chars) break;
    }
    chars += block.chars;
    position += length;
  }
  const result = excerpt(text, start, tabMemoryLimits.message_chars);
  return { text: result.text, next_offset: result.next_offset === null ? null : result.next_offset + offset - start };
}

async function migrateDialogue(path: string, index: Index) {
  const oldPath = dialogueFile(path, index);
  const temporary = join(path, '.' + randomUUID() + '.sealing');
  const source = await openRegular(oldPath);
  let bytes = 0;
  try {
    const target = await open(temporary, 'wx+', 0o600);
    try {
      for (const entry of index.entries) {
        const data = await readAt(source, entry.start, entry.bytes);
        entry.start = bytes;
        bytes = await writeEncryptedEntry(target, path, 'body', entry, data, true);
      }
      await target.sync();
    } finally { await target.close(); }
    index.encrypted = true;
    index.bytes = bytes;
    await rename(temporary, dialogueFile(path, index));
    await syncDirectory(path);
    await saveIndex(path, index);
    await rm(oldPath);
    await syncDirectory(path);
  } finally {
    await source.close();
    await rm(temporary, { force: true });
  }
}

export async function migrateTabArchiveEncryption() {
  const roots = new Set([memoryRoot(), canonicalStoragePath(legacyTabStorageRoot())]);
  for (const root of roots) {
    if (!await ensureDirectory(root)) continue;
    const tabs = await readdir(root, { withFileTypes: true });
    for (const tab of tabs) {
      if (!tab.isDirectory() || !/^[\w-]{1,100}$/.test(tab.name)) continue;
      const path = join(root, tab.name);
      const files = await readdir(path, { withFileTypes: true });
      if (files.some(file => file.name === 'conversation.md')) {
        const index = await readIndex(path, root, true);
        if (!index.entries.length && !index.encrypted) throw Error('旧 agent 归档缺少消息索引');
        if (index.encrypted) {
          // The encrypted index is published before retiring the old source.
          const body = await openRegular(dialogueFile(path, index));
          try {
            if ((await body.stat()).size < index.bytes) throw Error('agent 归档正文不完整');
            for (const entry of index.entries) await readEncryptedEntry(body, path, 'body', entry);
          } finally { await body.close(); }
          await rm(join(path, 'conversation.md'));
          await syncDirectory(path);
        } else await migrateDialogue(path, index);
      }
      for (const file of files) {
        if (file.isFile() && /^\.[a-f0-9-]{36}\.(?:capture|sealing|migration|tmp)$/.test(file.name)) await rm(join(path, file.name));
      }
    }
  }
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
    return { kind: message.phase === 'final' ? 'final' : 'progress', text: publicAssistantText(message) };
  }
}

function archiveSearchKey(path:string,entry:Entry){
  return JSON.stringify([path,entry.id,entry.start,entry.bytes]);
}
async function appendDialogue(path: string, index: Index, source: Source, spool: FileHandle, pending: Entry[], existing: Set<string>,warm: Map<Entry,string>) {
  const file = await openRegular(dialogueFile(path, index), constants.O_RDWR | constants.O_CREAT);
  let position = index.bytes;
  const append = async (data: Buffer) => {
    await writeAt(file, data, position);
    position += data.length;
  };
  try {
    const stat = await file.stat();
    if (stat.size < position) throw Error('agent 归档正文不完整');
    // A restart between the append and index commit can leave an unindexed tail.
    if (stat.size > position) await file.truncate(position);
    if (index.encrypted) {
      for (const entry of pending.reverse()) {
        const data = await readEncryptedEntry(spool, path, 'spool', entry);
        const archived = { ...entry, start: position, signature:data.length<=32768 ? historySignature(data.toString('utf8')) : undefined };
        position = await writeEncryptedEntry(file, path, 'body', archived, data);
        index.entries.push(archived);
        if(data.length<=32768){
          if(warm.size>=16)warm.delete(warm.keys().next().value!);
          warm.set(archived,data.toString('utf8'));
        }
      }
      await file.sync();
      index.bytes = position;
      return;
    }
    if (!position) await append(Buffer.from('# agent 对话归档\n\n'));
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

// The body file remains append-only. Reorder only the affected source's index,
// including native compaction boundaries, before publishing it atomically.
function repairAnswerOrder(index: Index, source: Source, anchors: Map<string, string>) {
  const rows = archivePositions(index).segments.get(source.number)!;
  archivePages.delete(index);
  const before = new Map<string, Array<Entry | CompactMark>>();
  for (const row of rows) {
    const anchor = anchors.get(row.id);
    if (!anchor) continue;
    const group = before.get(anchor) ?? [];
    group.push(row);
    before.set(anchor, group);
  }
  const ordered: Entry[] = [];
  const marks: CompactMark[] = [];
  function add(row: Entry | CompactMark) {
    if (row.kind === 'compact') marks.push({ ...row, at: ordered.length });
    else ordered.push(row);
  }
  for (const row of rows) {
    if (anchors.has(row.id)) continue;
    before.get(row.id)?.forEach(add);
    add(row);
  }
  if (marks.length) source.compactions = marks;
  let cursor = 0;
  for (let i = 0; i < index.entries.length; i++) {
    if (index.entries[i].id.startsWith(source.number + '-')) index.entries[i] = ordered[cursor++];
  }
}

/** Page backwards through the canonical public history and append new messages
 * in chronological order. Only a small index stays in memory while scanning. */
export function captureTabConversationMemory(context: AgentContext, current: () => boolean = () => true, includeGeneratedImages = false, archiveTabId = context.session.id): Promise<CaptureResult> {
  const { session, nativeId } = context;
  if (!nativeId || !session.id || !session.created_by_user_id || !archiveTabId) return Promise.resolve('unsupported');
  const path = tabPath(archiveTabId);
  return writeArchive(path, () => current() ? captureDialogue(context, path, current, includeGeneratedImages, archiveTabId) : Promise.resolve('unsupported'));
}

async function captureDialogue(context: AgentContext, path: string, current: () => boolean, includeGeneratedImages: boolean, archiveTabId: string): Promise<CaptureResult> {
  const { session, nativeId, projectPath } = context;
  const index = structuredClone(await readIndex(path));
  const boundaries = pendingBoundaries(archiveTabId);
  applyBoundaries(index,boundaries);
  if (archiveEncryptionEnabled() && !index.encrypted) {
    if (index.entries.length) throw Error('agent 归档需要完成加密迁移');
    index.encrypted = true;
  }
  const key = sourceKey(context);
  const prior = index.sources.find(entry => entry.key === key);
  const source: Source = prior ?? { number: (index.sources.at(-1)?.number ?? 0) + 1, key, generation: null, head: null };
  // Some histories carry their only usage receipt on the final message.
  // Revisit pre-upgrade entries once while the original history is still available.
  const inline = !sessionFactsEnabled(context);
  // Old cursors advanced past replies whose only blocks were thinking summaries.
  // On the first complete rescan, anchor missed rows before the next known row
  // (not by timestamps: multiple messages can share a timestamp or have none).
  const repair = prior && !prior.separateAnswers;
  const backfill = repair || (inline && prior && !prior.inlineStatistics);
  const anchors = repair ? new Map<string, string>() : undefined;
  let nextKnown = '';
  const existingRows = index.entries.filter(entry => entry.id.startsWith(source.number + '-'));
  const previous = backfill ? new Map(existingRows.map(entry => [entry.id, entry])) : undefined;
  const existing = new Set(existingRows.map(entry => entry.id));
  const seen = new Set(existing);
  const known = repair ? new Set(existing) : undefined;
  for (const mark of source.compactions ?? []) {
    seen.add(mark.id);
    known?.add(mark.id);
  }
  const marks:CompactMark[]=[];
  let pending: Entry[] = [];
  // Reading backwards can encounter a channel report decision one page before
  // its internal request. Neither belongs in the public timeline.
  const channelTurns = new Map<Entry,string>();
  const hiddenTurns = new Set<string>();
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
      { before, limit: 80, plainText: true, includeGeneratedImages: true, storageTabId: archiveTabId });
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

      // Input links move to the snapshot. Transport receipts stay on the stable agent.
      const messages = session.project_id ? page.messages :
        projectChannelInputs(archiveTabId, nativeId, linkConversationInputs(session.id!, nativeId, page.messages));
      for (const message of decorateConversationAttachments(session.id!, [...messages].reverse())) {
        if (message.input_source?.kind === 'channel_report') {
          if (message.turn_id) hiddenTurns.add(message.turn_id);
          continue;
        }
        const id = archiveMessageId(source.number, message.id);
        if (seen.has(id)) {
          if (known?.has(id)) nextKnown = id;
          const old = previous?.get(id);
          if (old?.kind === 'final' && !old.statistics && message.statistics && publicText(message)?.kind === 'final')
            old.statistics = message.statistics;
          continue;
        }
        if(message.presentation==='compaction_summary'&&message.compaction&&message.sequence!=null){
          const {before_tokens,after_tokens,before_window,after_window,duration_ms}=message.compaction;
          if (nextKnown) anchors?.set(id, nextKnown);
          marks.push({kind:'compact',id,timestamp:message.timestamp,at:pending.length,
            position:Math.floor(message.sequence),before_tokens,after_tokens,before_window,after_window,duration_ms});
          seen.add(id);
          continue;
        }
        const content = publicText(message);
        if (!content) continue;
        const media = messageFiles(archiveTabId, message);
        if (!content.text.trim()) {
          if (!media.length) continue;
          content.text = media[0].kind==='image'?'[图片]':'[文件]';
        }
        if (!spool) {
          await ensureDirectory(memoryRoot(), true);
          await ensureDirectory(path, true);
          spool = await open(temporary, 'wx+', 0o600);
        }
        const body = Buffer.from(content.text, 'utf8');
        if (body.length > maxMessageBytes) throw Error('单条消息超出归档可读范围，已保留原会话。');
        const time = message.timestamp ? Date.parse(message.timestamp) : NaN;
        const entry: Entry = { id, kind: content.kind,
          ...(message.turn_id && {turnKey:createHash('sha256').update(message.turn_id).digest('hex').slice(0,32)}),
          ...(inline && content.kind === 'final' && message.statistics ? { statistics: message.statistics } : {}),
          ...(!session.project_id && message.client_id ? { clientId: message.client_id } : {}), timestamp: Number.isFinite(time) ? new Date(time).toISOString() : null,
          start: spoolBytes, bytes: body.length, ...(media.length ? { media } : {}) };
        if (!session.project_id && message.turn_id) channelTurns.set(entry,message.turn_id);
        if (nextKnown) anchors?.set(id, nextKnown);
        pending.push(entry);
        if (index.encrypted) spoolBytes = await writeEncryptedEntry(spool, path, 'spool', entry, body);
        else {
          await writeAt(spool, body, spoolBytes);
          spoolBytes += body.length;
        }
        seen.add(id);
      }
      if (!page.has_more || (!backfill && !includeGeneratedImages && source.head && generation === source.generation && page.messages.some(message => message.id === source.head))) break;
      before = next;
    }

    if (!current()) return 'unsupported';
    // The page walk is newest-first. Convert reverse offsets to public row
    // counts before appendDialogue reverses the pending array.
    if(marks.length){
      const size=existing.size+pending.length;
      for(const mark of marks)mark.at=size-mark.at;
      if(hiddenTurns.size){
        const hidden=pending.map(entry=>hiddenTurns.has(channelTurns.get(entry)??'')).reverse();
        for(const mark of marks)mark.at-=hidden.slice(0,mark.at-existing.size).filter(Boolean).length;
      }
      (source.compactions??=[]).push(...marks.reverse());
    }
    if (hiddenTurns.size) pending = pending.filter(entry => !hiddenTurns.has(channelTurns.get(entry) ?? ''));
    const warm=new Map<Entry,string>();
    if (spool && pending.length) await appendDialogue(path, index, source, spool, pending, existing,warm);
    if (anchors?.size) repairAnswerOrder(index, source, anchors);
    if ((prior || pending.length || marks.length) && newest && (backfill || pending.length || marks.length || source.head !== newest || source.generation !== generation)) {
      source.separateAnswers = true;
      if (inline) source.inlineStatistics = true;
      source.head = newest;
      source.generation = generation ?? null;
      if (!prior) index.sources.push(source);
    } else if (!boundaries.length) {
      return prior || pending.length || marks.length ? 'saved' : 'empty';
    }
    if (!spool && (boundaries.length || !prior)) {
      await ensureDirectory(memoryRoot(),true);
      await ensureDirectory(path,true);
    }
    await saveIndex(path, index);
    for(const [entry,text] of warm)warmHistoryIndex(archiveTabId,archiveSearchKey(path,entry),text);
    await syncDirectory(memoryRoot());
    if (boundaries.length) {
      // Never acknowledge a newer switch that arrived during async file I/O.
      getDb().prepare('DELETE FROM pending_conversation_boundaries WHERE tab_id=? AND id<=?')
        .run(archiveTabId, boundaries.at(-1)!.id);
    }
    return prior || pending.length || marks.length ? 'saved' : 'empty';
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

// Persist only the boundary metadata on the request path. The per-tab writer
// folds it into the archive on its next successful capture, including empty turns.
export function finishTabConversation(context: AgentContext, action: Boundary['action'], durationMs?:number, reading?: Pick<Boundary,'before_tokens'|'before_window'>) {
  const tab = context.session.id;
  if (!tab || !context.session.created_by_user_id || !context.nativeId) return;
  const end: Boundary = {...reading,action, timestamp: new Date().toISOString(), duration_ms:durationMs};
  getDb().prepare(`INSERT INTO pending_conversation_boundaries(tab_id,source,boundary)
    VALUES(?,?,?) ON CONFLICT(tab_id,source) DO NOTHING`).run(tab,sourceKey(context),JSON.stringify(end));
}

function pendingBoundaries(tab: string) {
  return getDb().prepare(`SELECT id,source,boundary FROM pending_conversation_boundaries
    WHERE tab_id=? ORDER BY id`).all(tab) as Array<{id:number;source:string;boundary:string}>;
}

function applyBoundaries(index: Index, rows: ReturnType<typeof pendingBoundaries>) {
  if (!rows.length) return;
  const sources = new Map(index.sources.map(source => [source.key,source]));
  for (const row of rows) {
    const end = JSON.parse(row.boundary) as Boundary;
    const source = sources.get(row.source);
    if (source) source.end = end;
    else index.sources.push({number:(index.sources.at(-1)?.number ?? 0)+1,key:row.source,generation:null,head:null,end});
  }
}

export function archiveMessageId(source: number, id: string) {
  return source + '-' + createHash('sha256').update(id).digest('hex').slice(0, 32);
}

// Archived IDs are digests. Walk only the retained source's Final index and
// decode just the requested answers, even for archives made before this change.
function archivedAnswerStatistics(context:AgentContext, source:Source, ids:string[]) {
  const result = new Map<string,AgentStatistics>();
  const key = retainedArchiveSource(context, source.key);
  if (!key) return result;
  const db = getDb();
  const wanted = new Set(ids);
  const finals = db.prepare(`SELECT item_id,position FROM statistics_messages
    WHERE source=? AND is_final=1 ORDER BY position DESC,item_id DESC`);
  const lookup = db.prepare('SELECT facts FROM statistics_message_details WHERE source=? AND item_id=?');
  for (const item of finals.iterate(key) as Iterable<{item_id:string;position:number}>) {
    // The history reader uses the record offset when no native item ID exists.
    let id = archiveMessageId(source.number, item.item_id);
    if (!wanted.has(id)) id = archiveMessageId(source.number, conversationMessageId('', 'assistant', String(item.position)));
    if (!wanted.delete(id)) continue;
    const row = lookup.get(key,item.item_id) as {facts:string};
    result.set(id, JSON.parse(row.facts));
    if (!wanted.size) break;
  }
  return result;
}

type ArchivedRow = {
  statistics?:AgentStatistics;
  duration_ms?:number|null;
  before_tokens?:number|null;after_tokens?:number|null;before_window?:number;after_window?:number;
  usage?:import('./agents/types.js').BoundaryUsage;
  id: string; timestamp: string | null; kind: Kind | Boundary['action'] | 'compact' | 'switch';
  text?: string; client_id?: string;
};

/** Read only previous native segments. Current history, including reload and
 * native compaction snapshots, stays under the native reader's cursor. */
// The encrypted-index cache compares the complete ciphertext. Its immutable
// value is the lifetime and invalidation boundary for these derived offsets.
type ArchivePositions = {
  byId:Map<string,number>;
  segments:Map<number,Array<Entry|CompactMark>>;
  positions:Map<string,{source:number;offset:number}>;
};
const archivePages=new WeakMap<Index,ArchivePositions>();
function archivePositions(index:Index):ArchivePositions {
  const cached=archivePages.get(index);
  if(cached)return cached;
  const segments:ArchivePositions['segments']=new Map();
  const positions:ArchivePositions['positions']=new Map();
  for(const source of index.sources)segments.set(source.number,[]);
  for(const entry of index.entries)segments.get(parseInt(entry.id,10))?.push(entry);
  for(const source of index.sources){
    let entries=segments.get(source.number)!;
    const marks=source.compactions;
    if(marks?.length){
      const merged:Array<Entry|CompactMark>=[];
      let mark=0;
      for(let at=0;at<=entries.length;at++){
        while(mark<marks.length&&marks[mark].at<=at)merged.push(marks[mark++]);
        if(at<entries.length)merged.push(entries[at]);
      }
      segments.set(source.number,entries=merged);
    }
    entries.forEach((entry,offset)=>positions.set(entry.id,{source:source.number,offset}));
  }
  const result={segments,positions,byId:new Map(index.entries.map((entry,i)=>[entry.id,i]))};
  archivePages.set(index,result);
  return result;
}

// Old inline archives only recorded turn and item sums. A complete
// single-request interval is the only such sum that identifies the last request.
function inlineTokens(entries: Array<Entry|CompactMark>, side: 'before'|'after') {
  const item = side === 'before' ? entries.at(-1) : entries.find(e => e.kind === 'final');
  if (item?.kind !== 'final' || !item.statistics) return null;
  const stats = item.statistics;
  const edge = side === 'before' ? stats.last_total_tokens : stats.first_input_tokens;
  if (edge !== undefined) return edge;
  const counts = side === 'before' && stats.interval?.requests ? stats.interval : stats;
  return counts.complete && counts.requests === 1
    ? counts.tokens?.[side === 'before' ? 'total_tokens' : 'input_tokens'] ?? null : null;
}

export async function previousTabConversations(context: AgentContext, before?: string) {
  const path = tabPath(context.session.id!);
  // Snapshot before reading: a concurrent writer can remove rows only after
  // publishing the same boundaries. Never mutate cached archive entries.
  const rowsAtStart = pendingBoundaries(context.session.id!);
  const saved = await readIndex(path);
  const index = rowsAtStart.length ? {...saved,sources:saved.sources.map(source=>({...source}))} : saved;
  applyBoundaries(index,rowsAtStart);
  const current = sourceKey(context);
  const {segments,positions}=archivePositions(saved);
  const cursor=before && positions.get(before);
  const sourceNumber=cursor ? cursor.source : before?.startsWith('end-') ? Number(before.slice(4)) : undefined;
  const start=before ? index.sources.findIndex(s=>s.number===sourceNumber && s.key!==current) : index.sources.length-1;
  if(before && (start<0 || (!cursor && before!=='end-'+sourceNumber)))return null;

  const pageSize = 40;
  const rows: ArchivedRow[] = [];
  let bytes = 0;
  let file: FileHandle | undefined;
  try {
    for (let i=start;i>=0;i--) {
      const source=index.sources[i];
      if(source.key===current)continue;
      const entries=segments.get(source.number)??[];
      let answers:Map<string,AgentStatistics>|undefined;
      let measurements:Awaited<ReturnType<typeof archivedBoundaryUsage>>;
      let readPage:ReturnType<typeof pageReader>|undefined;
      const first=before && i===start ? (cursor ? cursor.offset : entries.length)-1 : entries.length;
      for (let j = first; j >= 0; j--) {
        const entry = entries[j];
        if(!entry&&source.end?.action==='compact'&&entries.some(item=>item.kind==='compact'))continue;
        const id = entry?.id ?? 'end-' + source.number;
        const remaining = pageSize - rows.length;
        if (!remaining || (entry && 'bytes' in entry && bytes && bytes + entry.bytes > 512 * 1024))
          return {before:rows.at(-1)!.id, rows:rows.reverse()};
        if (!entry || entry.kind==='compact') {
          const next = index.sources[i+1]?.key ?? current;
          if(source.end&&!measurements)measurements=await archivedBoundaryUsage(context,source.key,next,current,
            entries.slice(Math.max(0,j-remaining+1),j+1).flatMap(item=>item.kind==='compact'?[item.position]:[]));
          const usage=measurements?.get(entry?.position??Number.MAX_SAFE_INTEGER);
          const following = index.sources[i+1];
          const inline = !entry && source.end && (source.inlineStatistics || source.end.before_tokens != null);
          rows.push({id,kind:entry?.kind??source.end?.action??'switch',
            timestamp:entry?entry.timestamp:source.end?.timestamp??null,
            duration_ms:entry?entry.duration_ms:source.end?.duration_ms,
            ...(entry?{before_tokens:entry.before_tokens,after_tokens:entry.after_tokens,
              before_window:entry.before_window,after_window:entry.after_window}:{}),
            ...(inline ? {
              before_tokens:source.end?.before_tokens ?? inlineTokens(entries,'before'),
              before_window:source.end?.before_window,
              after_tokens:following?.inlineStatistics ? inlineTokens(segments.get(following.number) ?? [],'after') : null,
            } : {}),
            ...(usage?{usage}:{})});
          continue;
        }
        file ??= await openRegular(dialogueFile(path, index));
        readPage ??= pageReader(file,path,!!index.encrypted,entries.slice(Math.max(0,j-remaining+1),j+1)
          .filter((e):e is Entry=>'bytes' in e).reverse());
        const body = await readPage(entry);
        bytes += entry.bytes;
        if (entry.kind === 'final' && !entry.statistics && !answers) {
          const page = entries.slice(Math.max(0, j - remaining + 1), j + 1);
          answers = archivedAnswerStatistics(context, source, page.filter(item => item.kind === 'final').map(item => item.id));
        }
        const statistics = entry.statistics ?? answers?.get(id);
        rows.push({id, kind:entry.kind, timestamp:entry.timestamp, text:body.toString('utf8'),
          ...(statistics ? {statistics} : {}),
          ...(entry.clientId ? {client_id:entry.clientId} : {})});
      }
    }
    return {before:null, rows:rows.reverse()};
  } finally { await file?.close(); }
}

/** A verified native fork carries the same conversation and archive segment. */
export async function transferTabConversationMemory(context: AgentContext, nativeId: string, environment: string) {
  if (!context.session.id || context.session.mode !== 'session') return;
  const path = tabPath(context.session.id);
  await writeArchive(path, async () => {
    const index = structuredClone(await readIndex(path));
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
    forgetSnapshot(path);
    dropHistoryIndex(tabId);
    await preserveReferencedTabAttachments(tabId);
    const cached = indexCache.get(path);
    if (cached) {
      indexCache.delete(path);
      indexCacheBytes -= cached.bytes;
    }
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

async function regexMatches(
  read: (entry: Entry) => Promise<Buffer>, pattern: string, ranges: Entry[], limit: number,
): Promise<{ matches: Match[]; scanned: number }> {
  if (activeRegexSearches >= 2) throw new TabMemoryRegexError('已有正则查询在执行，请稍后重试');
  activeRegexSearches++;
  let worker: Worker | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let scanned = 0;
  const matches: Match[] = [];
  try {
    worker = new Worker(`
      const { workerData, parentPort } = require('node:worker_threads');
      const re = new RegExp(workerData, 'iu');
      parentPort.on('message', text => {
        const hit = re.exec(text);
        if (!hit) return parentPort.postMessage(null);
        const start = Math.max(0, hit.index - 100);
        let end = start + ${tabMemoryLimits.preview_chars};
        if (end < text.length && /[\\uD800-\\uDBFF]/.test(text[end - 1])) end--;
        parentPort.postMessage({ text_offset: start, text: text.slice(start, end), next_offset: end < text.length ? end : null });
      });
    `, { eval: true, workerData: pattern });
    return await new Promise((resolve, reject) => {
      const next = async () => {
        if (scanned === ranges.length || matches.length === limit) return resolve({ matches, scanned });
        try {
          const data = await read(ranges[scanned]);
          if (!stopped) worker!.postMessage(data.toString('utf8'));
        } catch (error) { reject(error); }
      };
      timer = setTimeout(() => reject(new TabMemoryRegexError('正则搜索超时，请缩小时间或条数范围')), 1500);
      worker!.on('message', (hit: Omit<Match, 'index'> | null) => {
        if (hit) matches.push({ ...hit, index: scanned });
        scanned++;
        void next();
      });
      worker!.once('error', reject);
      void next();
    });
  } finally {
    stopped = true;
    clearTimeout(timer);
    await worker?.terminate();
    activeRegexSearches--;
  }
}

// Search snapshots contain public messages only. Identity, permissions and the
// native binding are checked by the route on every use. Re-read metadata when
// either file changes, including same-size rewrites with restored mtime.
type SearchSnapshot = { stamp: string; index: Index; rows: Map<string, PreparedRow>; cost: number };
const snapshots = new Map<string, SearchSnapshot>();
const warming = new Map<string, Promise<void>>();
const snapshotBudget = 64 * 1024 * 1024;
let snapshotBytes = 0;

function forgetSnapshot(path: string) {
  const old = snapshots.get(path);
  if (old) {
    snapshotBytes -= old.cost;
    snapshots.delete(path);
  }
}
async function searchStamp(path: string, encrypted: boolean) {
  const files = await Promise.all(
    [join(path, 'index.json'), join(path, encrypted ? 'conversation.enc' : 'conversation.md')].map((file) =>
      lstat(file, { bigint: true }).catch(() => undefined),
    ),
  );
  if (!files.every((file) => file?.isFile())) return;
  return files.map((file) => `${file!.dev}:${file!.ino}:${file!.size}:${file!.ctimeNs}`).join('/');
}
async function currentSnapshot(path: string) {
  const old = snapshots.get(path);
  if (!old) return;
  const stamp = await searchStamp(path, !!old.index.encrypted);
  if (old !== snapshots.get(path)) return;
  forgetSnapshot(path);
  if (stamp !== old.stamp || !!old.index.encrypted !== archiveEncryptionEnabled()) return;
  snapshots.set(path, old);
  snapshotBytes += old.cost;
  return old;
}

export function warmTabHistory(id: string): Promise<void> {
  const path = tabPath(id);
  const pending = warming.get(path);
  if (pending) return pending;
  if (warming.size >= 2) return Promise.resolve();
  const work = withHistoryRead(() => loadSnapshot(path)).finally(() => warming.delete(path));
  warming.set(path, work);
  return work;
}

async function loadSnapshot(path: string) {
  if (await currentSnapshot(path)) return;
  const stamp = await searchStamp(path, archiveEncryptionEnabled());
  if (!stamp) return;
  const index = await readIndex(path);
  const metadata = await lstat(join(path, 'index.json'));
  let cost = metadata.size * 4 + index.entries.length * 256;
  const limit = snapshotBudget / 4;
  if (!index.entries.length || cost > limit) return;
  const file = await openRegular(dialogueFile(path, index));
  const rows = new Map<string, PreparedRow>();
  try {
    const entries = index.entries.slice(-8192).reverse();
    const read = pageReader(file, path, !!index.encrypted, entries);
    let slice = performance.now();
    for (const entry of entries) {
      if (cost + entry.bytes * 6 > limit || entry.bytes > 512 * 1024) break;
      const text = (await read(entry)).toString('utf8');
      const prepared = prepareSearchRow({
        id: entry.id,
        kind: entry.kind,
        timestamp: entry.timestamp,
        text,
        files: archivedFiles(entry),
      });
      if (cost + prepared.cost > limit) break;
      rows.set(entry.id, prepared);
      cost += prepared.cost;
      if (performance.now() - slice >= 3) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        slice = performance.now();
      }
    }
  } finally {
    await file.close();
  }
  if (!rows.size || stamp !== (await searchStamp(path, !!index.encrypted))) return;
  forgetSnapshot(path);
  snapshots.set(path, { stamp, index, rows, cost });
  snapshotBytes += cost;
  while (snapshotBytes > snapshotBudget || snapshots.size > 64) forgetSnapshot(snapshots.keys().next().value!);
}

function archivedFiles(entry: Entry): HistoryFile[] | undefined {
  if (entry.media) return entry.media;
  // Older indexes stored only relative attachment paths.
  return entry.files?.slice(0, 8).flatMap((value) => {
    if (!/^attachments\/[^/]+$/.test(value)) return [];
    const path = basename(value);
    return [
      {
        store: 'attachments' as const,
        path,
        name: path,
        kind: /\.(png|jpe?g|webp|gif)$/i.test(path) ? ('image' as const) : ('file' as const),
      },
    ];
  });
}

function archivedDocs(path: string, entries: Entry[], read: ReturnType<typeof pageReader>, media = false) {
  return entries.map((entry) => ({
    id: entry.id,
    timestamp: entry.timestamp,
    kind: entry.kind,
    files: media ? archivedFiles(entry) : undefined,
    key: archiveSearchKey(path, entry),
    signature: entry.signature,
    read: async () => (await read(entry)).toString('utf8'),
  }));
}

export async function searchPrevious(
  context: AgentContext,
  query: SearchQuery,
  before?: string,
  files = false,
  media = false,
  includeCurrent = false,
  turns?: TurnLookup,
) {
  const id = context.session.id!,
    path = tabPath(id);
  const snapshot = await currentSnapshot(path);
  const key = id + '\0archive';
  const stamp =
    !snapshot && turns?.global && !before && !files && includeCurrent
      ? await searchStamp(path, archiveEncryptionEnabled())
      : undefined;
  const revision = stamp && JSON.stringify([path, stamp, media, archiveEncryptionEnabled()]);
  if (revision && (await excludesSearch(key, revision, query))) return { rows: [], links: [], before: null };
  const archive = snapshot?.index ?? (await withHistoryRead(() => readIndex(path)));
  if (!snapshot && !turns?.global && archive.entries.length) void warmTabHistory(id).catch(() => {});
  const current = archive.sources.find((s) => s.key === sourceKey(context))?.number;
  if (turns) turns.currentSource = current;
  let end = before ? archivePositions(archive).byId.get(before) : archive.entries.length;
  if (end === undefined) return null;
  // Reuse a verified index across sparse pages. Keep dense-result cursors
  // identical on cold and hot reads.
  const started = performance.now();
  for (let batch = 0; ; batch++) {
    const entries: Entry[] = [];
    let bytes = 0;
    while (end > 0 && entries.length < scanLimit) {
      const entry = archive.entries[end - 1];
      if (!includeCurrent && parseInt(entry.id, 10) === current) {
        end--;
        continue;
      }
      if (bytes + entry.bytes > scanBytes) break;
      entries.push(entry);
      bytes += entry.bytes;
      end--;
    }
    if (!entries.length) return { rows: [], links: [], before: null };
    let result;
    if (snapshot?.rows.has(entries.at(-1)!.id)) {
      result = await searchPrepared(
        entries.map((e) => snapshot.rows.get(e.id)!),
        query,
        files,
        media,
      );
    } else {
      result = await withHistoryRead(async () => {
        const file = await openRegular(dialogueFile(path, archive));
        try {
          const docs = archivedDocs(path, entries, pageReader(file, path, !!archive.encrypted, entries), media);
          const texts = revision && !end && !batch && bytes <= 1024 * 1024 ? ([] as string[]) : undefined;
          const hits = await searchDocuments(id, docs, query, files, 'preview', undefined, texts);
          // A role, date or signature filter can skip rows. Only a complete,
          // unchanged archive may rule out a later query.
          if (
            revision &&
            texts?.length === archive.entries.length &&
            stamp === (await searchStamp(path, !!archive.encrypted))
          )
            rememberSearchText(key, revision, texts);
          return hits;
        } finally {
          await file.close();
        }
      });
    }
    if (end && !result.rows.length && !result.links.length && batch < 15 && performance.now() - started < 50) continue;
    if (turns && result.rows.length) {
      // Locate the pair from metadata. Only materialize the few selected turns.
      const part = (entry: Entry) => ({
        id: 'archive-' + entry.id,
        read: async () => {
          const cached = snapshot?.rows.get(entry.id);
          if (cached) return cached.row.text;
          return withHistoryRead(async () => {
            const handle = await openRegular(dialogueFile(path, archive));
            try {
              const read = pageReader(handle, path, !!archive.encrypted, [entry]);
              const buffer = await read(entry, Math.min(entry.bytes, 16384));
              return new StringDecoder('utf8').write(buffer);
            } finally {
              await handle.close();
            }
          });
        },
      });
      const { byId } = archivePositions(archive);
      for (const row of result.rows)
        turns.pairs.set('archive-' + row.id, turnAt(archive.entries, byId.get(row.id)!, part, true));
    }
    return {
      ...result,
      rows: result.rows.map((row) => ({ ...row, id: 'archive-' + row.id })),
      before: end ? entries.at(-1)!.id : null,
    };
  }
}

export async function archiveWindow(context: AgentContext, message: string, media = false) {
  const path = tabPath(context.session.id!),
    archive = await readIndex(path);
  const at = archivePositions(archive).byId.get(message);
  const source = archive.sources.find((s) => s.number === parseInt(message, 10));
  if (at === undefined || !source) return null;
  const file = await openRegular(dialogueFile(path, archive));
  try {
    const rows: SearchRow[] = [];
    const entries = archive.entries
      .slice(Math.max(0, at - 4), at + 5)
      .filter((e) => parseInt(e.id, 10) === source.number);
    const read = pageReader(file, path, !!archive.encrypted, [...entries].reverse());
    for (const e of entries) {
      const bytes = e.id === message ? e.bytes : Math.min(e.bytes, 32768);
      const data = await read(e, bytes);
      rows.push({
        id: 'archive-' + e.id,
        ...(media && { files: archivedFiles(e) }),
        kind: e.kind,
        timestamp: e.timestamp,
        text: bytes < e.bytes ? new StringDecoder('utf8').write(data) + '…' : data.toString('utf8'),
      });
    }
    return rows;
  } finally {
    await file.close();
  }
}

export async function listTabConversationMemory(tabId: string, query: MemoryQuery) {
  if (query.regex) {
    try {
      new RegExp(query.regex, 'iu');
    } catch {
      throw new TabMemoryRegexError('无效的正则表达式');
    }
  }
  const path = tabPath(tabId);
  const snapshot = query.q ? await currentSnapshot(path) : undefined;
  const archive = snapshot?.index ?? (await readIndex(path));
  // Keep one verified index snapshot across sparse pages. Never treat an
  // intermediate empty batch as a negative result. Regex has its own deadline.
  const start = performance.now();
  for (let batch = 1; ; batch++) {
    const result = await archiveBatch(path, archive, query, snapshot);
    if (!query.q || result?.messages.length || !result?.next_before || batch >= 16 || performance.now() - start >= 500)
      return result;
    query = { ...query, before: result.next_before };
  }
}

async function archiveBatch(path: string, archive: Index, query: MemoryQuery, snapshot?: SearchSnapshot) {
  const { entries } = archive;
  const before = query.before === undefined ? entries.length : (archivePositions(archive).byId.get(query.before) ?? -1);
  if (before < 0) return null;
  const from = query.from ? Date.parse(query.from) : undefined;
  const to = query.to ? Date.parse(query.to) : undefined;
  const term = query.q?.toLowerCase();
  const first = (query.from_entry ?? 1) - 1;
  const last = Math.min(before, query.to_entry ?? entries.length);
  const relevant: { entry: Entry; number: number }[] = [];
  const searching = !!(term || query.regex);
  const maxEntries = searching ? scanLimit : query.limit;
  let bytes = 0,
    hasOlder = false;
  for (let index = last - 1; index >= first; index--) {
    const entry = entries[index];
    const time = entry.timestamp ? Date.parse(entry.timestamp) : null;
    if ((from !== undefined && (time === null || time < from)) || (to !== undefined && (time === null || time >= to)))
      continue;
    if (relevant.length >= maxEntries || (searching && bytes + entry.bytes > scanBytes)) {
      hasOlder = true;
      break;
    }
    relevant.push({ entry, number: index + 1 });
    bytes += entry.bytes;
  }
  const ranges = relevant;
  if (!ranges.length) return { messages: [], next_before: null };
  const matches: Match[] = [];
  let scanned = 0;
  const cached = snapshot && ranges.every(({ entry }) => snapshot.rows.has(entry.id));
  const file = cached ? undefined : await openRegular(dialogueFile(path, archive));
  const read = file
    ? pageReader(
        file,
        path,
        !!archive.encrypted,
        ranges.map((r) => r.entry),
      )
    : async (entry: Entry) => Buffer.from(snapshot!.rows.get(entry.id)!.row.text);
  try {
    if (query.regex) {
      const found = await regexMatches(
        read,
        query.regex,
        ranges.map((range) => range.entry),
        query.limit,
      );
      matches.push(...found.matches);
      scanned = found.scanned;
    } else if (term) {
      const queryText = query.mode === 'literal' ? { terms: [term], quoted: [term] } : parseSearch(term);
      const docs = archivedDocs(
        path,
        ranges.map((r) => r.entry),
        read,
      );
      const hits = await searchDocuments(basename(path), docs, queryText, false, query.mode ?? 'fulltext', query.limit);
      scanned = ranges.length;
      for (const hit of hits.rows) {
        const index = docs.findIndex((d) => d.id === hit.id);
        const offset = Math.max(0, hit.match.start - 100);
        matches.push({ index, text_offset: offset, ...excerpt(hit.text, offset, tabMemoryLimits.preview_chars) });
        if (matches.length >= query.limit) {
          scanned = index + 1;
          break;
        }
      }
    } else {
      for (const [index, { entry }] of ranges.entries()) {
        const bytes = Math.min(entry.bytes, 4 * (tabMemoryLimits.preview_chars + 1));
        const data = await read(entry, bytes);
        const text = bytes === entry.bytes ? data.toString('utf8') : new StringDecoder('utf8').write(data);
        scanned++;
        const offset = 0;
        matches.push({ index, text_offset: offset, ...excerpt(text, offset, tabMemoryLimits.preview_chars) });
        if (matches.length >= query.limit) break;
      }
    }
  } finally {
    await file?.close();
  }
  return {
    messages: matches
      .map(({ index, ...preview }) => ({ ...entryInfo(ranges[index].entry, ranges[index].number), ...preview }))
      .reverse(),
    next_before: hasOlder || scanned < ranges.length ? ranges[scanned - 1].entry.id : null,
  };
}

// Match live requests with future archive entries using the same source and
// message digest. A previous conversation must never anchor a new assignment.
export async function taskRequest(context:AgentContext,request?:string) {
  const {session,nativeId,projectPath}=context;
  if (!session.id) return;
  if (request) {
    const index=await readIndex(tabPath(session.id));
    const source=index.sources.find(s=>s.number===parseInt(request,10));
    const entry=source && await readTabConversationMemory(session.id,request,0);
    if (entry?.message.role==='user') return {source:source!.key,digest:request.split('-')[1],text:entry.text};
    return;
  }
  if (!nativeId) return;
  const page=await readConversation({...session,project_path:projectPath,cli_type:session.cli_type ?? null,
    native_session_id:nativeId,claude_session_id:session.claude_session_id ?? null,codex_session_id:session.codex_session_id ?? null},
    {limit:40,plainText:true});
  if (!page.available) return;
  for (const message of [...page.messages].reverse()) {
    if (message.role!=='user' || message.queued) continue;
    const entry=publicText(message);
    if (entry) return {source:sourceKey(context),digest:archiveMessageId(0,message.id).slice(2),text:entry.text};
  }
}

export async function archivedRequestId(tabId:string,id:string) {
  const archive=await readIndex(tabPath(tabId));
  const {entries}=archive;
  let i=archivePositions(archive).byId.get(id) ?? -1;
  if(i<0)return null;
  const source=id.split('-')[0]+'-';
  while(i>=0 && entries[i].id.startsWith(source)){
    if(entries[i].kind==='user')return entries[i].id;
    i--;
  }
  return undefined;
}

export async function readTabConversationMemory(tabId: string, id: string, offset: number) {
  const path = tabPath(tabId);
  const archive = await readIndex(path);
  const { entries } = archive;
  const index = archivePositions(archive).byId.get(id) ?? -1;
  if (index < 0) return null;
  const entry = entries[index];
  const file = await openRegular(dialogueFile(path, archive));
  try {
    const page = archive.encrypted ? await encryptedDialoguePage(file, path, entry, offset)
      : excerpt((await readAt(file, entry.start, entry.bytes)).toString('utf8'), offset, tabMemoryLimits.message_chars);
    return { message: entryInfo(entry, index + 1), offset, ...page };
  } finally {
    await file.close();
  }
}

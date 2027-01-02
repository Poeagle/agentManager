import type { DreamLog } from './knowledge-dreams.js';
import { confirmedPreference, type Preference, type PreferenceSignal } from '../shared/preference.js';
import { openSecret, sealSecret } from './platform-ai/config.js';
import { archiveCiphertext, archiveEncryptionEnabled, openArchive, sealArchive } from './archive-encryption.js';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { cp, lstat, mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { diffArrays, diffChars, diffLines } from 'diff';
import { getDb } from '../db/index.js';
import { config } from '../config.js';
import { knowledgeReadCounts, removeKnowledgeReadCount, withKnowledgeReadCounts } from './knowledge-usage.js';
import { broadcastEphemeral } from './event-store.js';
import type { KnowledgeNotice } from '../shared/knowledge-notice.js';
import { hasPersonalKnowledgeAccess, notifyPersonalKnowledgeRecipients, personalKnowledgeGrantRecipients, receivedPersonalKnowledge, removePersonalKnowledgeAccess, setPersonalKnowledgeAccess } from './personal-knowledge-access.js';

export const knowledgeScopes = ['platform', 'project', 'private-platform', 'private-project'] as const;
export type KnowledgeScopeName = typeof knowledgeScopes[number];
export type KnowledgeScope = { scope: 'platform' } | { scope: 'project'; projectId: string }
  | { scope: 'private-platform'; userId: string } | { scope: 'private-project'; userId: string; projectId: string };

export function isProjectKnowledge(scope: string) { return scope === 'project' || scope === 'private-project'; }
export function isPrivateKnowledge(scope: string) { return scope === 'private-platform' || scope === 'private-project'; }

export function resolveKnowledgeScope(scope: KnowledgeScopeName, projectId?: string | null, userId?: string): KnowledgeScope | undefined {
  switch (scope) {
    case 'platform': return { scope };
    case 'project': return projectId ? { scope, projectId } : undefined;
    case 'private-platform': return userId ? { scope, userId } : undefined;
    case 'private-project': return userId && projectId ? { scope, userId, projectId } : undefined;
  }
}

export function knowledgeScopesFor(projectId?: string | null, privateUserId?: string) {
  return (['private-project', 'project', 'private-platform', 'platform'] as const).flatMap(name => {
    const scope = resolveKnowledgeScope(name, projectId, privateUserId);
    return scope ? [scope] : [];
  });
}

export async function readableKnowledgeScope(scope: KnowledgeScopeName, kind: KnowledgeKind, itemId: string,
  projectId: string | null | undefined, userId?: string, ownerId?: string) {
  if (!ownerId) return resolveKnowledgeScope(scope, projectId, userId);
  if (!userId || (scope !== 'private-project' && scope !== 'private-platform')) return;
  const project = scope === 'private-project' ? projectId : undefined;
  if (!await hasPersonalKnowledgeAccess(userId, ownerId, { scope, kind, itemId, projectId: project })) return;
  return resolveKnowledgeScope(scope, project, ownerId);
}

// A transcript can contain knowledge the Agent used. An already shared tab
// cannot load private knowledge, and a tab that loaded it cannot be shared later.
const privateKnowledgeTabCondition = `id = ? AND created_by_user_id = ? AND private_knowledge_state IN ('available','used')
  AND NOT EXISTS (SELECT 1 FROM session_user_access WHERE session_id = sessions.id)
  AND NOT EXISTS (SELECT 1 FROM session_share_links WHERE session_id = sessions.id AND expires_at > ?)`;

export function canUsePrivateKnowledgeTab(tabId:string,userId:string) {
  return !!getDb().prepare(`SELECT 1 FROM sessions WHERE ${privateKnowledgeTabCondition}`).get(tabId,userId,Date.now());
}

export function claimPrivateKnowledgeTab(tabId: string, userId: string) {
  return getDb().prepare(`UPDATE sessions SET private_knowledge_state = 'used' WHERE ${privateKnowledgeTabCondition}`)
    .run(tabId, userId, Date.now()).changes === 1;
}

export type KnowledgeKind = 'memory' | 'skill';
export type KnowledgeSource = { task_key?:string; request_message_id?:string; user_id: string; project_id?: string; tab_id?: string; message_id?: string; item_id?: string; item_revision?: number };
type Summary = { preference?: Preference; title: string; description: string; keywords: string[]; startup: boolean };
type Body = { reference?: string };
export type KnowledgeMark = { start: number; end: number; kind: 'added' | 'modified' | 'removed' };
type MergeSource = { item_id: string; revision: number };
type MemoryMaintenance = { active_count: number; threshold: number };
type ThresholdChange = MemoryMaintenance & { previous_threshold: number; key: string; fingerprint: string; reason: string; updated_by: string };
type ChangeMarks = { body: KnowledgeMark[]; keywords: KnowledgeMark[] };
type CurrentBody = { kind: KnowledgeKind; id: string; content: string };
type Revision = Summary & Body & {
  revision: number; archived: boolean; requested?:true; proposal_id?: string; reason: string;
  operation?: Change['operation'];
  conversation_started_at?: string;
  merged_sources?: MergeSource[];
  evidence_key?: string;
  source: KnowledgeSource; published_by: string; published_at: string;
};
type BodySnapshot = { revision:number; sealed:string; recipients?:string[] };
export type UseOutcome = 'adopted' | 'passed' | 'failed' | 'obsolete' | 'corrected' | 'irrelevant' | 'missed';
type UseRecord = { key:string; fingerprint:string; revision:number; outcome:UseOutcome; reason:string; task?:string; at:string };
type Item = { uses?:UseRecord[]; searchText?:string; edits?:BodySnapshot[]; kind: KnowledgeKind; id: string; versions: Revision[]; marks?: ChangeMarks;
  beforeMerge?: { revision: number; content: string; recipients?: string[] } };
type Change = { item_id: string; kind: KnowledgeKind; base_revision: number; reason: string } &
  ({ operation: 'write' | 'merge'; retention?:'decision'|'requested'|'skip'; preference_signal?: PreferenceSignal; merge_sources?: MergeSource[]; title: string; description: string; keywords?: string[]; startup?: boolean; content: string }
  | { operation: 'archive' }
  | { operation: 'restore'; revision: number });
type Observation = Pick<Change,'item_id'|'base_revision'|'reason'> & {
  kind:'memory'; operation:'observe'; preference_signal:'support'|'conflict';
};
export type KnowledgeChange = (Change | Observation) & { request_id: string };
type LegacyDraft = Summary & Partial<Body> & {
  id: string; fingerprint: string; item_id: string; kind: KnowledgeKind; operation: Change['operation'];
  base_revision: number; base_reference?: string; reason: string; source: KnowledgeSource; created_at: string;
  status: 'pending' | 'published' | 'rejected';
  reviewed_by?: string; reviewed_at?: string; review_note?: string; published_revision?: number;
};
type Receipt = { id: string; fingerprint: string; revision: number; memory_maintenance?: MemoryMaintenance };
type PurgedMemory = { itemId: string; key: string; fingerprint: string };
type MemoryRemoval = { itemId: string; references: string[] };
type Catalog = { generation?:number; dreams?: DreamLog; layout?: 2; items: Item[]; changes?: Receipt[]; proposals?: LegacyDraft[]; memory_threshold?: ThresholdChange;
  purged_memories?: PurgedMemory[] };
type KnowledgeFileChange = { bodies: CurrentBody[] } | { body: CurrentBody } | { removeMemory: MemoryRemoval };
type PendingWrite = { data: Catalog } & KnowledgeFileChange;
export type KnowledgeFilter = { kind?: KnowledgeKind; q?: string; limit: number };

const itemName = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const safeName = /^[\w-]{1,100}$/;
const root = () => join(dirname(resolve(config.dbPath)), 'knowledge');
const mutations = new Map<string, Promise<unknown>>();
const defaultMemoryThreshold = 40;
export const sharedKnowledgeMaxBodyBytes = 48 * 1024;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

export class KnowledgeError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

function location(scope: KnowledgeScope) {
  const parts = [root()];
  if ('projectId' in scope) {
    if (!safeName.test(scope.projectId)) throw new KnowledgeError(400, '项目标识无效');
    parts.push('projects', scope.projectId);
  } else parts.push('platform');
  if ('userId' in scope) {
    if (!safeName.test(scope.userId) || ['memory', 'skills'].includes(scope.userId.toLowerCase())) {
      throw new KnowledgeError(400, '用户标识无效');
    }
    parts.push(scope.userId);
  }
  return join(...parts);
}

async function directory(path: string, create = false, deferSync = false): Promise<boolean> {
  if (create) {
    try {
      await mkdir(path, { mode: 0o700 });
      if (!deferSync) await syncDirectory(dirname(path));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  const stat = await lstat(path).catch(error => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (!stat) return false;
  if (!stat.isDirectory()) throw Error('共享知识目录无效');
  return true;
}

async function syncDirectory(path: string) {
  const directory = await open(path, constants.O_DIRECTORY | constants.O_RDONLY);
  try { await directory.sync(); } finally { await directory.close(); }
}

async function scopeDirectory(scope: KnowledgeScope, create = false, deferSync = false) {
  const base = root();
  const parents = [location(scope)];
  while (parents[0] !== base) parents.unshift(dirname(parents[0]));
  for (const path of parents) {
    if (!await directory(path, create, deferSync)) return false;
  }
  return true;
}

const catalogCache = new Map<string, { fingerprint: string; data: Catalog; bytes: number }>();
let catalogCacheBytes = 0;
const maxCatalogCacheBytes = 8 * 1024 * 1024;

function knowledgeIdentity(path: string) {
  return JSON.stringify(['knowledge', relative(root(), path)]);
}

function protectedKnowledgeFile(path: string) {
  const name = basename(path);
  return name === 'index.json' || name === '.pending-write.json'
    || name === 'MEMORY.md' || (basename(dirname(path)) === 'memory' && name.endsWith('.md'));
}

async function openKnowledgeFile(path: string) {
  return open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
}

function decodeKnowledge(path: string, bytes: Buffer) {
  if (archiveCiphertext(bytes)) return openArchive(bytes, knowledgeIdentity(path));
  if (archiveEncryptionEnabled() && protectedKnowledgeFile(path)) throw Error('共享知识文件尚未完成加密迁移');
  return bytes;
}

async function readText(path: string) {
  const latest = pendingKnowledgeText(path);
  if (latest !== undefined) return latest;
  const file = await openKnowledgeFile(path);
  try {
    if (!(await file.stat()).isFile()) throw Error('共享知识文件无效');
    return decodeKnowledge(path, await file.readFile()).toString('utf8');
  } finally { await file.close(); }
}

async function atomicWrite(path: string, text: string, verify = false) {
  const parent = dirname(path);
  const temporary = join(parent, '.' + randomUUID() + '.tmp');
  const original = Buffer.from(text);
  const data = archiveEncryptionEnabled() && protectedKnowledgeFile(path) ? sealArchive(original, knowledgeIdentity(path)) : original;
  try {
    const file = await open(temporary, 'wx', 0o600);
    try { await file.writeFile(data); await file.sync(); }
    finally { await file.close(); }
    if (verify) {
      const copy = await openKnowledgeFile(temporary);
      try {
        if (!decodeKnowledge(path, await copy.readFile()).equals(original)) throw Error('共享知识迁移校验失败');
      } finally { await copy.close(); }
    }
    await rename(temporary, path);
    await syncDirectory(parent);
  } finally { await rm(temporary, { force: true }); }
}

async function readJson<T>(path: string): Promise<T | undefined> {
  try { return JSON.parse(await readText(path)) as T; }
  catch (error) { if (!missing(error)) throw error; }
}

async function readCatalog(path: string): Promise<Catalog | undefined> {
  if (!archiveEncryptionEnabled()) return readJson<Catalog>(path);
  const file = await openKnowledgeFile(path).catch(error => { if (!missing(error)) throw error; });
  if (!file) return;
  try {
    const stat = await file.stat({ bigint: true });
    if (!stat.isFile()) throw Error('共享知识索引无效');
    const fingerprint = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
    const cached = catalogCache.get(path);
    if (cached) {
      catalogCache.delete(path);
      if (cached.fingerprint === fingerprint) {
        catalogCache.set(path, cached);
        return cached.data;
      }
      catalogCacheBytes -= cached.bytes;
    }
    const data: Catalog = JSON.parse(decodeKnowledge(path, await file.readFile()).toString('utf8'));
    if (data.layout !== undefined && stat.size <= maxCatalogCacheBytes) {
      catalogCache.set(path, { fingerprint, data, bytes: Number(stat.size) });
      catalogCacheBytes += Number(stat.size);
      while (catalogCacheBytes > maxCatalogCacheBytes || catalogCache.size > 128) {
        const oldest = catalogCache.keys().next().value!;
        catalogCacheBytes -= catalogCache.get(oldest)!.bytes;
        catalogCache.delete(oldest);
      }
    }
    return data;
  } finally { await file.close(); }
}

async function encryptKnowledgeFile(path: string) {
  const file = await openKnowledgeFile(path);
  let bytes: Buffer;
  try {
    if (!(await file.stat()).isFile()) throw Error('共享知识文件无效');
    bytes = await file.readFile();
  } finally { await file.close(); }
  if (archiveCiphertext(bytes)) openArchive(bytes, knowledgeIdentity(path));
  else await atomicWrite(path, bytes.toString('utf8'), true);
}

export async function migrateKnowledgeEncryption() {
  async function entries(path: string) {
    if (!await directory(path)) return [];
    return readdir(path, { withFileTypes: true });
  }
  async function migrateTree(path: string, mode: 'scope' | 'memory' | 'legacy') {
    for (const entry of await entries(path)) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) {
        if (mode === 'memory' || (mode === 'legacy' && entry.name === 'memory') ||
            (mode === 'scope' && ['memory', '.legacy'].includes(entry.name))) {
          await migrateTree(child, entry.name === '.legacy' && mode === 'scope' ? 'legacy' : 'memory');
        }
      } else if (entry.isFile()) {
        if (protectedKnowledgeFile(child)) await encryptKnowledgeFile(child);
        else if (/^\.[a-f0-9-]{36}\.tmp$/.test(entry.name)) await rm(child);
      }
    }
  }
  if (!await directory(root())) return;
  const scopes = [join(root(), 'platform')];
  for (const entry of await entries(join(root(), 'projects'))) {
    if (entry.isDirectory() && safeName.test(entry.name)) scopes.push(join(root(), 'projects', entry.name));
  }
  for (const scope of scopes) {
    await migrateTree(scope, 'scope');
    for (const entry of await entries(scope)) {
      if (entry.isDirectory() && safeName.test(entry.name) && !['memory', 'skills'].includes(entry.name.toLowerCase())) {
        await migrateTree(join(scope, entry.name), 'scope');
      }
    }
  }
}

function bodyDirectory(kind: KnowledgeKind) { return kind === 'skill' ? 'skills' : 'memory'; }

async function bodyPath(scope: KnowledgeScope, kind: KnowledgeKind, id: string, create = false, deferSync = false) {
  const file = bodyFile(scope, kind, id);
  if (!create && pendingKnowledgeText(file) !== undefined) return file;
  const bodies = join(location(scope), bodyDirectory(kind));
  if (!await directory(bodies, create, deferSync)) throw Error('共享知识正文目录丢失');
  if (kind === 'memory') return file;
  const skill = join(bodies, id);
  if (!await directory(skill, create, deferSync)) throw Error('共享 Skill 目录丢失');
  return file;
}

function legacyDirectory(scope: KnowledgeScope, kind: KnowledgeKind, reference: string) {
  if (!/^[a-f0-9]{32}$/.test(reference)) throw Error('旧版共享知识标识无效');
  return join(location(scope), '.legacy', bodyDirectory(kind), reference);
}

async function legacyBodyPath(scope: KnowledgeScope, kind: KnowledgeKind, reference: string) {
  const folder = legacyDirectory(scope, kind, reference);
  const legacy = join(location(scope), '.legacy');
  if (!await directory(legacy) || !await directory(dirname(folder)) || !await directory(folder)) {
    throw Error('旧版共享知识目录丢失');
  }
  return join(folder, kind === 'skill' ? 'SKILL.md' : 'MEMORY.md');
}

async function copyLegacySkillFiles(source: string, target: string) {
  await cp(source, target, { recursive: true, force: false, filter: async path => {
    if (path === join(source, 'SKILL.md')) return false;
    const stat = await lstat(path);
    return stat.isDirectory() || stat.isFile();
  } });
}

async function migrateCatalog(scope: KnowledgeScope, data: Catalog) {
  const path = location(scope);
  const legacy = join(path, '.legacy');
  await directory(legacy, true);
  const backup = join(legacy, 'index.json');
  if (!await readJson<Catalog>(backup)) await atomicWrite(backup, JSON.stringify(data) + '\n');
  const references = { memory: new Set<string>(), skill: new Set<string>() };
  for (const item of data.items) {
    for (const version of item.versions) if (version.reference) references[item.kind].add(version.reference);
  }
  for (const draft of data.proposals ?? []) {
    draft.base_reference = itemFor(data, draft.kind, draft.item_id)?.versions.find(version => version.revision === draft.base_revision)?.reference;
    if (draft.reference) references[draft.kind].add(draft.reference);
  }
  // Move known legacy packages before creating named Skill directories. The backup paths
  // also let a restart resume safely after any individual move or copy.
  for (const kind of ['memory', 'skill'] as const) {
    for (const reference of references[kind]) {
      const target = legacyDirectory(scope, kind, reference);
      await directory(dirname(target), true);
      if (await directory(target)) continue;
      const source = join(path, bodyDirectory(kind), reference);
      if (!await directory(dirname(source)) || !await directory(source)) throw Error('旧版共享知识目录丢失');
      await rename(source, target);
      await syncDirectory(dirname(source));
      await syncDirectory(dirname(target));
    }
  }
  for (const item of data.items) {
    const current = item.versions.at(-1);
    if (!current?.reference) continue;
    const source = await legacyBodyPath(scope, item.kind, current.reference);
    const target = await bodyPath(scope, item.kind, item.id, true);
    if (item.kind === 'skill') await copyLegacySkillFiles(dirname(source), dirname(target));
    await atomicWrite(target, await readText(source));
    for (const version of item.versions) delete version.reference;
  }
  data.layout = 2;
  await atomicWrite(join(path, 'index.json'), JSON.stringify(data) + '\n');
}

function detachMemory(data: Catalog, itemId: string) {
  const item = itemFor(data, 'memory', itemId);
  const matchesDraft = (draft: LegacyDraft) => draft.kind === 'memory' && draft.item_id === itemId;
  const drafts = (data.proposals ?? []).filter(matchesDraft);
  data.items = data.items.filter(entry => entry !== item);
  if (data.proposals) data.proposals = data.proposals.filter(draft => !matchesDraft(draft));
  const references = [
    ...(item?.versions ?? []).map(version => version.reference),
    ...drafts.flatMap(draft => [draft.reference, draft.base_reference]),
  ].filter((ref): ref is string => Boolean(ref));
  return { references, changed: !!item || drafts.length > 0 };
}

function retainedMemoryReferences(data: Catalog) {
  return [
    ...data.items.filter(item => item.kind === 'memory').flatMap(item => item.versions.map(version => version.reference)),
    ...(data.proposals ?? []).filter(draft => draft.kind === 'memory').flatMap(draft => [draft.reference, draft.base_reference]),
  ];
}

async function removeMemoryFiles(scope: KnowledgeScope, data: Catalog, { itemId, references }: MemoryRemoval) {
  if (!itemName.test(itemId)) throw Error('共享记忆条目标识无效');
  const base = location(scope);
  const bodies = join(base, 'memory');
  if (await directory(bodies)) {
    await rm(join(bodies, itemId + '.md'), { force: true });
    await syncDirectory(bodies);
  }

  const legacy = join(base, '.legacy');
  if (await directory(legacy)) {
    const indexPath = join(legacy, 'index.json');
    const index = await readJson<Catalog>(indexPath);
    const old = index && detachMemory(index, itemId);
    const kept = new Set([...retainedMemoryReferences(data), ...(index ? retainedMemoryReferences(index) : [])]);
    if (await directory(join(legacy, 'memory'))) {
      for (const ref of new Set([...references, ...(old?.references ?? [])])) {
        if (kept.has(ref)) continue;
        const folder = legacyDirectory(scope, 'memory', ref);
        if (await directory(folder)) {
          await rm(join(folder, 'MEMORY.md'), { force: true });
          await syncDirectory(folder);
        }
      }
    }
    if (old?.changed) await atomicWrite(indexPath, JSON.stringify(index) + '\n');
  }
  removeKnowledgeReadCount(scope, 'memory', itemId);
  if ('userId' in scope) removePersonalKnowledgeAccess(scope.userId, {
    scope: scope.scope, kind: 'memory', itemId, projectId: 'projectId' in scope ? scope.projectId : undefined,
  });
}

async function finishWrite(scope: KnowledgeScope, pendingPath: string, pending: PendingWrite) {
  if ('body' in pending || 'bodies' in pending) {
    const bodies = [
      ...new Map(('body' in pending ? [pending.body] : pending.bodies).map((b) => [b.kind + ':' + b.id, b])).values(),
    ];
    // Coalesced bursts have one body per file. Wait for all writes in
    // a slice even on error, so a retry never races an outstanding rename.
    for (let i = 0; i < bodies.length; i += 3) {
      const results = await Promise.allSettled(
        bodies.slice(i, i + 3).map(async (body) => {
          await atomicWrite(await bodyPath(scope, body.kind, body.id, true), body.content);
        }),
      );
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }
  } else await removeMemoryFiles(scope, pending.data, pending.removeMemory);
  await atomicWrite(join(location(scope), 'index.json'), JSON.stringify(pending.data) + '\n');
  await rm(pendingPath, { force: true });
  await syncDirectory(location(scope));
}

// SQLite's existing WAL records only changed items and a receipt. The
// in-memory catalog and body overlay are published together, under withCatalog.
type KnowledgeDelta = {
  scope: KnowledgeScope;
  generation: number;
  items: Item[];
  receipt: Receipt;
  bodies: CurrentBody[];
};
type Queued = {
  scope: KnowledgeScope;
  data: Catalog;
  bodies: Map<string, CurrentBody>;
  ids: string[];
  failed?: boolean;
};
const queued = new Map<string, Queued>();
let accepting = false;
let stopping = false;
let scheduled: NodeJS.Timeout | undefined;
let writing: Promise<void> | undefined;
let queuedBytes = 0;
const sizes = new Map<string, number>();
const maxQueueBytes = 32 * 1024 * 1024;
const journalKey = (id: string) => 'knowledge-delta/v1/' + id;

function bodyFile(scope: KnowledgeScope, kind: KnowledgeKind, id: string) {
  if (!itemName.test(id)) throw Error('共享知识条目标识无效');
  return join(location(scope), bodyDirectory(kind), ...(kind === 'memory' ? [id + '.md'] : [id, 'SKILL.md']));
}

export function pendingKnowledgeText(path: string) {
  const directory = dirname(path);
  const parent = basename(path) !== 'SKILL.md' ? dirname(directory) : dirname(dirname(directory));
  return queued.get(parent)?.bodies.get(path)?.content;
}

function publishDelta(id: string, bytes: number, delta: KnowledgeDelta, data: Catalog) {
  const path = location(delta.scope);
  const batch = queued.get(path) ?? { scope: delta.scope, data, bodies: new Map<string, CurrentBody>(), ids: [] };
  batch.data = data;
  batch.ids.push(id);
  for (const body of delta.bodies) batch.bodies.set(bodyFile(delta.scope, body.kind, body.id), body);
  queued.set(path, batch);
  sizes.set(id, bytes);
  queuedBytes += bytes;
}

function enqueue(scope: KnowledgeScope, current: Catalog, data: Catalog, bodies: CurrentBody[]) {
  if (data.changes?.length === (current.changes?.length ?? 0)) return; // Idempotent receipt.
  if (stopping || sizes.size >= 512 || (!queued.has(location(scope)) && queued.size >= 32))
    throw new KnowledgeError(503, '知识写回繁忙，请稍后使用原请求 ID 重试');
  const generation = (data.generation = (current.generation ?? 0) + 1);
  const items = data.items.filter((item, i) => {
    const prior = current.items[i];
    // A merge revises multiple entries. The global edit budget can also
    // prune old snapshots on an otherwise unchanged item.
    return !prior || prior.versions.length !== item.versions.length || prior.edits?.length !== item.edits?.length;
  });
  const delta: KnowledgeDelta = { scope, generation, items, receipt: data.changes!.at(-1)!, bodies };
  const id = randomUUID();
  const payload = sealArchive(Buffer.from(JSON.stringify(delta)), journalKey(id));
  if (queuedBytes + payload.length > maxQueueBytes) throw new KnowledgeError(503, '知识写回队列已满');
  getDb().prepare('INSERT INTO knowledge_writeback(id,payload) VALUES(?,?)').run(id, payload);
  publishDelta(id, payload.length, delta, data);
  scheduleWriteback();
}

function scheduleWriteback(delay = 30) {
  if (stopping || scheduled || writing || !queued.size) return;
  scheduled = setTimeout(() => {
    scheduled = undefined;
    void flushKnowledge().catch(() => console.warn('知识文件写回未完成，已保留加密变更并安排重试'));
  }, delay);
  scheduled.unref();
}

async function writeBatch(path: string, batch: Queued) {
  const data = batch.data;
  const ids = batch.ids.slice();
  const bodies = [...batch.bodies.values()];
  const pending = { data, bodies };
  await scopeDirectory(batch.scope, true);
  const file = join(path, '.pending-write.json');
  await atomicWrite(file, JSON.stringify(pending) + '\n');
  await finishWrite(batch.scope, file, pending);
  if (bodies.some((body) => body.kind === 'skill')) {
    await syncDirectory(join(path, 'skills'));
    for (let dir = path; dir !== root(); dir = dirname(dir)) await syncDirectory(dirname(dir));
    await syncDirectory(dirname(root()));
  }
  getDb()
    .prepare('DELETE FROM knowledge_writeback WHERE id IN (SELECT value FROM json_each(?))')
    .run(JSON.stringify(ids));
  for (const id of ids) {
    queuedBytes -= sizes.get(id)!;
    sizes.delete(id);
  }
  batch.ids.splice(0, ids.length);
  for (const body of bodies) {
    const key = bodyFile(batch.scope, body.kind, body.id);
    if (batch.bodies.get(key) === body) batch.bodies.delete(key);
  }
  batch.failed = false;
  if (!batch.ids.length) queued.delete(path);
}

async function flushKnowledge() {
  if (writing) return writing;
  clearTimeout(scheduled);
  scheduled = undefined;
  let failed = false;
  writing = (async () => {
    for (const [path, batch] of [...queued]) {
      try {
        await writeBatch(path, batch);
      } catch {
        failed = batch.failed = true;
      }
    }
    if (failed) throw new KnowledgeError(503, '知识文件写回失败，变更已保留');
  })();
  try {
    await writing;
  } finally {
    writing = undefined;
    scheduleWriteback(failed ? 3000 : 30);
  }
}

export async function startKnowledgeJournal() {
  if (!archiveEncryptionEnabled() || accepting) return;
  const db = getDb();
  db.exec('CREATE TABLE IF NOT EXISTS knowledge_writeback(id TEXT UNIQUE NOT NULL,payload BLOB NOT NULL)');
  // Recover a partially materialized snapshot first. An old WAL frame must
  // never resurrect a purged item or overwrite a newer completed generation.
  const read = db.prepare('SELECT rowid,id,payload FROM knowledge_writeback WHERE rowid>? ORDER BY rowid LIMIT 1');
  let cursor = 0;
  for (;;) {
    const row = read.get(cursor) as { rowid: number; id: string; payload: Buffer } | undefined;
    if (!row) break;
    cursor = row.rowid;
    const delta: KnowledgeDelta = JSON.parse(openArchive(row.payload, journalKey(row.id)).toString('utf8'));
    await withCatalog(delta.scope, async (current) => {
      if ((current.generation ?? 0) >= delta.generation) {
        db.prepare('DELETE FROM knowledge_writeback WHERE id=?').run(row.id);
        return;
      }
      if ((current.generation ?? 0) + 1 !== delta.generation) throw Error('知识写回版本不连续');
      const data = structuredClone(current);
      for (const item of delta.items) {
        const i = data.items.findIndex((x) => x.id === item.id && x.kind === item.kind);
        if (i < 0) data.items.push(item);
        else data.items[i] = item;
      }
      data.generation = delta.generation;
      (data.changes ??= []).push(delta.receipt);
      publishDelta(row.id, row.payload.length, delta, data);
    });
  }
  stopping = false;
  accepting = true;
  scheduleWriteback();
}

export async function stopKnowledgeJournal() {
  if (!accepting) return;
  stopping = true;
  clearTimeout(scheduled);
  scheduled = undefined;
  try {
    await Promise.allSettled([...mutations.values(), ...warmingBodies]);
    if (writing) await writing;
    if (queued.size) await flushKnowledge();
  } finally {
    accepting = false;
    queued.clear();
    sizes.clear();
    queuedBytes = 0;
  }
}

async function withCatalog<T>(scope: KnowledgeScope, action: (data: Catalog) => Promise<T>) {
  const path = location(scope);
  const previous = mutations.get(path);
  const running = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
    const latest = queued.get(path)?.data;
    if (latest) return action(latest);
    if (!await scopeDirectory(scope)) return action({ layout: 2, items: [] });
    const pendingPath = join(path, '.pending-write.json');
    const pending = await readJson<PendingWrite>(pendingPath);
    if (pending) await finishWrite(scope, pendingPath, pending);
    const data: Catalog = await readCatalog(join(path, 'index.json')) ?? { layout: 2, items: [] };
    if (data.layout === undefined) await migrateCatalog(scope, data);
    if (data.dreams && data.dreams.format !== 2) {
      const migrated = {...data, dreams: migrateDreamLog(data.dreams)};
      await atomicWrite(join(path, 'index.json'), JSON.stringify(migrated) + '\n');
      return action(migrated);
    }
    return action(data);
  });
  mutations.set(path, running);
  try { return await running; } finally { if (mutations.get(path) === running) mutations.delete(path); }
}

// Only share the immutable index while its read is at the head of this
// scope's queue. A queued write immediately changes the key. Keep ranking,
// grant checks and private tab claims outside this shared read.
const startupReads = new WeakMap<Promise<unknown>, Promise<Catalog>>();
function startupCatalog(scope: KnowledgeScope) {
  const path = location(scope);
  const tail = mutations.get(path);
  const pending = tail && startupReads.get(tail);
  if (pending) return pending;
  const read = withCatalog(scope, async data => {
    warmLegacyBodies(scope,data);
    return data;
  });
  startupReads.set(mutations.get(path)!, read);
  return read;
}

// Shared startup summaries depend on the index revision AND read ranking.
// Keep only the launch window, never a tab's permissions or merged prompt.
type SharedScope = Extract<KnowledgeScope, { scope: 'project' | 'platform' }>;
type StartupRows = Awaited<ReturnType<typeof listCatalogKnowledge>>;
const summaries = new WeakMap<Catalog, Map<KnowledgeKind, {
  limit: number; ranking: string; rows: StartupRows;
}>>();
async function sharedStartupRows(scope: SharedScope, data: Catalog, kind: KnowledgeKind, limit: number) {
  const ids = data.items.filter(item => item.kind === kind).map(item => item.id);
  const counts = knowledgeReadCounts(scope, ids);
  const ranking = ids.map(id => counts(kind, id)).join(',');
  const previous = summaries.get(data)?.get(kind);
  if (previous?.limit === limit && previous.ranking === ranking) return previous.rows;
  const rows = await listCatalogKnowledge(scope, data, { kind, limit }, {
    preferRead: true, startupOnly: kind === 'memory' && scope.scope === 'platform',
  }, counts);
  const cached = summaries.get(data) ?? new Map();
  cached.set(kind, { limit, ranking, rows });
  summaries.set(data, cached);
  return rows;
}

// Read-only prefetch never replays a journal or claims a private tab.
// An overlapping write wins through the next descriptor fingerprint check.
let warming = 0;
export async function warmSharedIndex(scope: SharedScope) {
  if (!archiveEncryptionEnabled() || warming >= 4) return;
  warming++;
  try {
    if (mutations.has(location(scope)) || !await scopeDirectory(scope)) return;
    const data = await readCatalog(join(location(scope), 'index.json'));
    if (!data?.layout) return;
    await Promise.all([sharedStartupRows(scope, data, 'memory', 21),
      sharedStartupRows(scope, data, 'skill', scope.scope === 'project' ? 9 : 5)]);
  } catch { /* The authoritative read reports availability at launch. */ }
  finally { warming--; }
}

async function mutate<T>(
  scope: KnowledgeScope,
  action: (data: Catalog, stage: (change: KnowledgeFileChange) => void) => Promise<T>,
  incremental = false,
  authorize?: () => void,
) {
  return withCatalog(scope, async (current) => {
    if (!incremental && queued.has(location(scope))) {
      // Another scope's retry must not block a successful local purge.
      if (writing) await writing.catch(() => {});
      if (queued.has(location(scope)))
        await flushKnowledge().catch((error) => {
          if (queued.has(location(scope))) throw error;
        });
    }
    const data = structuredClone(current);
    const warm = memoryTexts.get(current.items);
    if (warm && archiveEncryptionEnabled()) {
      for (const item of data.items) if (item.kind === 'memory') item.searchText ??= warm.get(item.id);
    }
    let change: KnowledgeFileChange | undefined;
    const result = await action(data, (value) => {
      change = value;
    });
    if (change && archiveEncryptionEnabled()) {
      const bodies = 'body' in change ? [change.body] : 'bodies' in change ? change.bodies : [];
      for (const body of bodies) {
        if (body.kind !== 'memory') continue;
        const item = itemFor(data, 'memory', body.id);
        if (item) item.searchText = body.content.toLowerCase();
      }
    }
    if (accepting && incremental && !(change && 'removeMemory' in change)) {
      const bodies = change ? ('body' in change ? [change.body] : change.bodies) : [];
      // A Skill may immediately receive references next to SKILL.md.
      // Make the directory available now, synchronizing parents in writeBatch.
      for (const body of bodies)
        if (body.kind === 'skill') {
          await scopeDirectory(scope, true, true);
          await bodyPath(scope, body.kind, body.id, true, true);
        }
      authorize?.();
      enqueue(scope, current, data, bodies);
      return result;
    }
    await scopeDirectory(scope, true);
    authorize?.();
    if (change) {
      // Commit the journal before touching the body so the file operation and index can be replayed.
      const pending = { data, ...change };
      const path = join(location(scope), '.pending-write.json');
      await atomicWrite(path, JSON.stringify(pending) + '\n');
      await finishWrite(scope, path, pending);
    } else {
      await atomicWrite(join(location(scope), 'index.json'), JSON.stringify(data) + '\n');
    }
    return result;
  });
}

type Delta<T> = { value: T; added: boolean; removed: boolean };

function markChanges<T>(deltas: Delta<T>[], length: (value: T) => number,
  replacements?: (before: T, after: T) => KnowledgeMark[]): KnowledgeMark[] {
  let offset = 0;
  const marks: KnowledgeMark[] = [];
  for (const [index, delta] of deltas.entries()) {
    const next = deltas[index + 1];
    if (delta.removed) {
      if (!next?.added) marks.push({ start: offset, end: offset, kind: 'removed' });
      continue;
    }
    const end = offset + length(delta.value);
    if (delta.added) {
      const previous = deltas[index - 1];
      if (previous?.removed && replacements) {
        for (const mark of replacements(previous.value, delta.value)) {
          marks.push({ ...mark, start: offset + mark.start, end: offset + mark.end });
        }
      } else marks.push({ start: offset, end, kind: previous?.removed ? 'modified' : 'added' });
    }
    offset = end;
  }
  return marks;
}

function bodyMarks(before: string, after: string): KnowledgeMark[] {
  const modified = (text: string): KnowledgeMark[] => [{ start: 0, end: text.length, kind: 'modified' }];
  const lines = diffLines(before, after, { maxEditLength: 400, timeout: 40 });
  return lines ? markChanges(lines, text => text.length, (oldText, newText) => {
    const chars = diffChars(oldText, newText, { maxEditLength: 240, timeout: 20 });
    return chars ? markChanges(chars, text => text.length) : modified(newText);
  }) : modified(after);
}

// Evaluate on reads so inactive projects need no timers, scans or writes.
function effectivePreference(value?: Preference): Preference | undefined {
  if (!value || value.status === 'explicit' || value.status === 'disputed') return value;
  return Date.now() - Date.parse(value.last_evidence_at) >= 90 * 86400000
    ? {...value, status:'stale'} : value;
}

function publicRevision(version: Revision) {
  const { reference: _body, evidence_key: _key, source: _source, published_by: _by, proposal_id: _proposal, reason: _reason,
    conversation_started_at: _conversation, ...result } = version;
  if (result.preference) result.preference = effectivePreference(result.preference);
  return result;
}

function draftView(proposal: LegacyDraft) {
  const { fingerprint: _fingerprint, reference: _body, base_reference: _base, ...result } = proposal;
  return result;
}

function itemFor(data: Catalog, kind: KnowledgeKind, id: string) {
  return data.items.find(item => item.kind === kind && item.id === id);
}

function memoryMaintenance(data: Catalog) {
  return {
    active_count: data.items.reduce((count, item) => count + Number(item.kind === 'memory' && item.versions.at(-1)?.archived === false), 0),
    threshold: data.memory_threshold?.threshold ?? defaultMemoryThreshold,
  };
}

export async function deferMemoryMaintenance(scope: KnowledgeScope, userId: string,
  input: { request_id: string; threshold: number; reason: string }, authorize?: () => void) {
  if ('userId' in scope && scope.userId !== userId) throw new KnowledgeError(403, '只能整理自己的个人记忆');
  const key = JSON.stringify([userId, input.request_id]);
  const fingerprint = createHash('sha256').update(JSON.stringify([input.threshold, input.reason])).digest('hex');
  return mutate(scope, async data => {
    const saved = data.memory_threshold;
    if (saved?.key === key) {
      if (saved.fingerprint !== fingerprint) throw new KnowledgeError(409, '请求 ID 对应另一项阈值变更');
      return { active_count: saved.active_count, threshold: saved.threshold, previous_threshold: saved.previous_threshold };
    }
    const current = memoryMaintenance(data);
    if (input.threshold !== current.threshold || current.active_count < current.threshold) {
      throw new KnowledgeError(409, '记忆条数或阈值已变化，请按最新写入回执判断');
    }
    // Leave room for new knowledge when the current set has distinct uses.
    const result = { active_count: current.active_count, threshold: current.active_count + 10, previous_threshold: current.threshold };
    data.memory_threshold = { ...result, key, fingerprint, reason: input.reason, updated_by: userId };
    return result;
  }, false, authorize);
}

export async function changeManagedPersonalKnowledgeGrant(scope: KnowledgeScope, kind: KnowledgeKind, itemId: string,
  recipientId: string, allowed: boolean, expectedRevision?: number) {
  if (!('userId' in scope)) throw new KnowledgeError(403, '只能管理个人知识授权');
  return withCatalog(scope, async data => {
    const current = itemFor(data, kind, itemId)?.versions.at(-1);
    if (!current || (allowed && current.archived)) throw new KnowledgeError(404, '找不到你拥有的个人条目');
    if (allowed && current.revision !== expectedRevision) throw new KnowledgeError(409, '个人条目已更新，请查看最新版再授权');
    setPersonalKnowledgeAccess(scope.userId, {
      scope: scope.scope, kind, itemId, projectId: 'projectId' in scope ? scope.projectId : undefined,
    }, recipientId, allowed);
  });
}

function memoryRecipients(scope: KnowledgeScope, itemId: string, kind:KnowledgeKind='memory') {
  if ('userId' in scope) return personalKnowledgeGrantRecipients(scope.userId, {
    scope: scope.scope, kind, itemId, projectId: 'projectId' in scope ? scope.projectId : undefined,
  }).sort();
}

async function mergeInputs(scope: KnowledgeScope, data: Catalog, primary: Item | undefined, sources: MergeSource[] | undefined,
  content: string, allowExpansion: boolean) {
  if (!primary || primary.kind !== 'memory' || primary.versions.at(-1)?.archived) {
    throw new KnowledgeError(409, '保留的记忆必须仍处于发布状态');
  }
  if (!sources?.length || sources.length > 7 || new Set([primary.id, ...sources.map(source => source.item_id)]).size !== sources.length + 1) {
    throw new KnowledgeError(400, '合并需要 1 到 7 条不同的来源记忆');
  }
  const items = sources.map(source => {
    const item = itemFor(data, 'memory', source.item_id);
    const version = item?.versions.at(-1);
    if (!item || !version || version.archived || version.revision !== source.revision) {
      throw new KnowledgeError(409, '来源记忆已更新或归档，请重新读取');
    }
    return { item, version };
  });
  const original = await Promise.all([primary, ...items.map(({ item }) => item)].map(async item =>
    readText(await bodyPath(scope, 'memory', item.id))));
  if (!allowExpansion && Buffer.byteLength(content.trim()) >= original.reduce((total, body) => total + Buffer.byteLength(body.trim()), 0)) {
    throw new KnowledgeError(400, '合并后的正文须短于来源正文总量');
  }
  const recipients = memoryRecipients(scope, primary.id);
  if (recipients && items.some(({ item }) => JSON.stringify(memoryRecipients(scope, item.id)) !== JSON.stringify(recipients))) {
    throw new KnowledgeError(409, '授权对象不同的个人记忆不能合并');
  }
  primary.beforeMerge = { revision: primary.versions.at(-1)!.revision, content: original[0], recipients };
  return { items, before: original[0] };
}

function skillDocument(id: string, description: string, content: string) {
  // Shared procedural skills are one Markdown package. Keep the entry metadata
  // authoritative even if a caller submitted an existing SKILL.md.
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim();
  if (!body) throw new KnowledgeError(400, 'Skill 正文不能为空');
  return `---\nname: ${id}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`;
}

function publishKnowledgeChange(scope: KnowledgeScope, item: Pick<KnowledgeNotice, 'id' | 'kind' | 'title' | 'revision'> & {
  operation?: KnowledgeNotice['operation']; merged_sources?: MergeSource[];
}) {
  const projectId = 'projectId' in scope ? scope.projectId : undefined;
  const { id, kind, title, revision, operation = 'write', merged_sources } = item;
  broadcastEphemeral({
    type: 'knowledge.published', project_id: projectId,
    data: { scope: scope.scope, project_id: projectId, ...('userId' in scope && { user_id: scope.userId }), id, kind, title, revision, operation, merged_sources },
  });
  if ('userId' in scope) {
    notifyPersonalKnowledgeRecipients(scope.userId, { scope: scope.scope, projectId, itemId: id, kind }, { title, revision, operation });
    for (const source of merged_sources ?? []) {
      notifyPersonalKnowledgeRecipients(scope.userId, { scope: scope.scope, projectId, itemId: source.item_id, kind },
        { revision: source.revision + 1, operation: 'archive' });
    }
  }
}

export async function permanentlyDeleteMemory(scope: KnowledgeScope, input: {
  item_id: string; base_revision: number; request_id: string; reason: string;
}, userId: string, authorize?: () => void) {
  if ('userId' in scope && scope.userId !== userId) throw new KnowledgeError(403, '只能删除自己的个人记忆');
  if (!itemName.test(input.item_id)) throw new KnowledgeError(400, '条目标识无效');
  const { item_id: id } = input;
  const key = createHash('sha256').update(JSON.stringify([userId, input.request_id])).digest('hex').slice(0, 32);
  const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  let changed = false;
  await mutate(scope, async (data, stage) => {
    const previous = data.purged_memories?.find(record => record.key === key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new KnowledgeError(409, '请求 ID 对应另一项变更');
      return;
    }
    if (data.changes?.some(record => record.id === key)) throw new KnowledgeError(409, '请求 ID 对应另一项变更');
    const current = itemFor(data, 'memory', id)?.versions.at(-1);
    if (!current) throw new KnowledgeError(404, '找不到要删除的记忆');
    if (current.revision !== input.base_revision) throw new KnowledgeError(409, '记忆已更新，请查看最新版再删除');
    if (data.dreams) {
      for (const run of data.dreams.runs) {
        if (run.targets) run.targets=run.targets.filter(d=>d.id!==id);
        run.proposals = run.proposals.filter(p =>
          ![...p.before,...p.after].some(d => d.kind === 'memory' && d.id === id));
      }
      data.dreams.runs = data.dreams.runs.filter(run=>run.proposals.length);
      delete data.dreams.seen['memory:'+id];
      data.dreams.version++;
    }
    const { references } = detachMemory(data, id);
    (data.purged_memories ??= []).push({ itemId: id, key, fingerprint });
    stage({ removeMemory: { itemId: id, references } });
    changed = true;
  }, false, authorize);
  if (changed) publishKnowledgeChange(scope, { id, kind: 'memory', revision: input.base_revision, operation: 'purge' });
  return { id, deleted: true as const };
}

// The caller classifies the signal while handling the user request. The server
// owns evidence identity, transitions and the decision to surface a preference.
function updatePreference(scope: KnowledgeScope, input: Extract<Change, {operation:'write'|'merge'}> | Observation,
  source: KnowledgeSource, item: Item | undefined, sameStatement: boolean): Pick<Revision,'preference'|'evidence_key'> {
  const signal = input.preference_signal;
  const current = item?.versions.at(-1);
  const prior = effectivePreference(current?.preference);
  const last_evidence_at = new Date(Date.now()).toISOString();
  if (input.operation !== 'observe' && !signal) return prior && current?.title === input.title ? {preference:current.preference} : {};
  if (!('userId' in scope) || input.kind !== 'memory' || input.operation === 'merge')
    throw new KnowledgeError(400, '偏好信号仅可用于写入自己的个人记忆');
  if (current?.archived) throw new KnowledgeError(409, '请先恢复归档记忆');
  if (signal === 'clear') {
    if (!prior) throw new KnowledgeError(409, '没有可撤销的偏好');
    return {};
  }
  if (signal === 'explicit') return {preference:{status:'explicit',support:1,conflicts:0,last_evidence_at}};
  if (prior?.status === 'explicit') throw new KnowledgeError(409, '明确偏好只能由新的明确要求修正或撤销');
  if (prior && !sameStatement) throw new KnowledgeError(409, '新证据须对应原偏好，变更结论请明确纠正或撤销');
  if (!prior && signal === 'conflict') throw new KnowledgeError(409, '没有可降权的偏好');
  const evidence_key = createHash('sha256').update(JSON.stringify(source.message_id
    ? [source.tab_id, source.message_id] : input.reason.trim().replace(/\s+/g,' '))).digest('hex');
  if (item?.versions.some(v => v.evidence_key === evidence_key)) throw new KnowledgeError(409, '已记录这条证据');
  // Contradictory evidence suspends the summary until two fresh observations.
  const conflicts = (prior?.conflicts ?? 0) + Number(signal === 'conflict');
  const support = signal === 'conflict' ? 0 : prior?.status === 'stale' ? 1 : (prior?.support ?? 0) + 1;
  const status = support >= 2 ? 'stable' : conflicts ? 'disputed' : 'candidate';
  return {evidence_key, preference:{status,support,conflicts,last_evidence_at}};
}

export async function writeKnowledge(scope: KnowledgeScope, input: KnowledgeChange, source: KnowledgeSource,
  conversationStartedAt?: string, includeMaintenance = false, authorize?: () => void) {
  const notices: KnowledgeNoticeInput[] = [];
  const result = await mutate(scope, (data, stage) => stageKnowledge(scope, data, stage, notices, input, source, conversationStartedAt, includeMaintenance),true,authorize);
  for (const notice of notices) publishKnowledgeChange(scope, notice);
  if (notices.length && input.kind === 'memory') onMemoryWritten?.(scope);
  return {...result,...persistence(scope)};
}

function persistence(scope:KnowledgeScope) {
  const batch = queued.get(location(scope));
  return accepting ? { persistence: batch ? (batch.failed ? 'retrying' : 'queued') : 'synced' } : {};
}

function editIdentity(scope:KnowledgeScope,item:Item,revision:number) {
  return JSON.stringify(['knowledge',scope.scope,'userId' in scope && scope.userId,
    'projectId' in scope && scope.projectId,item.kind,item.id,revision]);
}

function editBody(scope:KnowledgeScope,item:Item,snapshot:BodySnapshot | NonNullable<Item['beforeMerge']>) {
  return 'sealed' in snapshot ? openSecret(snapshot.sealed,editIdentity(scope,item,snapshot.revision)) : snapshot.content;
}

// Commit encrypted snapshots with the body journal, even on unencrypted archives.
function saveEdit(data:Catalog,scope:KnowledgeScope,item:Item,revision:number,content:string) {
  const snapshot = {revision,sealed:sealSecret(content,editIdentity(scope,item,revision)),recipients:memoryRecipients(scope,item.id,item.kind)};
  item.edits = [snapshot,...(item.edits??[])].slice(0,3);
  let remaining=4*1024*1024;
  const candidates=data.items.filter(i=>i.edits?.length)
    .sort((a,b)=>Number(b===item)-Number(a===item) || b.versions.at(-1)!.published_at.localeCompare(a.versions.at(-1)!.published_at));
  for (const candidate of candidates) candidate.edits=candidate.edits!.filter(edit=>{
    const size=Buffer.byteLength(edit.sealed);
    if(size>remaining)return false;
    remaining-=size;
    return true;
  });
}

type KnowledgeNoticeInput = Parameters<typeof publishKnowledgeChange>[1];
async function stageKnowledge(scope: KnowledgeScope, data: Catalog, stage: (change: {body: CurrentBody}) => void,
  notices: KnowledgeNoticeInput[], input: KnowledgeChange, source: KnowledgeSource,
  conversationStartedAt?: string, includeMaintenance = false, dreamMerge = false) {
  if ('userId' in scope && scope.userId !== source.user_id) throw new KnowledgeError(403, '只能修改自己的个人知识');
  if (!itemName.test(input.item_id)) throw new KnowledgeError(400, '条目标识无效');
  if (input.kind === 'skill' && input.item_id === 'agent-docs') throw new KnowledgeError(409, '平台内置 agent-docs 随代码发布更新');
  const id = createHash('sha256').update(JSON.stringify([source.user_id, input.request_id])).digest('hex').slice(0, 32);
  const fingerprint = createHash('sha256').update(JSON.stringify([input, source])).digest('hex');
  if (data.purged_memories?.some(record => record.key === id)) throw new KnowledgeError(409, '请求 ID 对应另一项变更');
  if (input.kind === 'memory' && data.purged_memories?.some(record => record.itemId === input.item_id)) {
    throw new KnowledgeError(409, '记忆已永久删除，请为新记忆选择新的标识');
  }
  let item = itemFor(data, input.kind, input.item_id);
  const current = item?.versions.at(-1);
  const previous = data.changes?.find(change => change.id === id);
  if (previous) {
    if (previous.fingerprint !== fingerprint) throw new KnowledgeError(409, '请求 ID 对应另一项变更');
    const version = item?.versions.find(entry => entry.revision === previous.revision);
    if (!item || !version) throw Error('共享知识变更的版本丢失');
    return { scope: scope.scope, id: item.id, kind: item.kind, ...publicRevision(version),
      ...(includeMaintenance && previous.memory_maintenance && { memory_maintenance: previous.memory_maintenance }) };
  }
  if (data.proposals?.some(draft => draft.id === id)) throw new KnowledgeError(409, '请求 ID 已用于旧版草稿');
  if ((current?.revision ?? 0) !== input.base_revision) throw new KnowledgeError(409, '条目已更新，请查看最新版再提交');
  let summary: Summary;
  let preferenceFields: Pick<Revision,'preference'|'evidence_key'> = {};
  let marks: ChangeMarks | undefined;
  const merging = input.operation === 'merge' ? await mergeInputs(scope, data, item, input.merge_sources, input.content, dreamMerge) : undefined;
  if (input.operation === 'observe') {
    if (!current?.preference) throw new KnowledgeError(409, '需要已有个人偏好');
    const { title, description, keywords, startup } = current;
    summary = {title, description, keywords, startup};
    preferenceFields = updatePreference(scope, input, source, item, true);
  } else if (input.operation === 'write' || input.operation === 'merge') {
    let content = input.content.trim();
    if (input.kind === 'skill') content = skillDocument(input.item_id, input.description, content);
    if (Buffer.byteLength(content) > sharedKnowledgeMaxBodyBytes || (input.kind === 'memory' && content.length > 2400)) {
      throw new KnowledgeError(400, '正文超过限制，请将知识拆成可独立使用的条目');
    }
    summary = { title: input.title, description: input.description, keywords: input.keywords ?? current?.keywords ?? [],
      startup: input.kind === 'memory' && (input.startup ?? current?.startup ?? false) };
    if (!content.endsWith('\n')) content += '\n';
    const before = merging?.before ?? (current
      ? await readText(await bodyPath(scope, input.kind, input.item_id)) : '');
    // A complete old record wrapped in new paragraphs is a log, even when
    // the client repeats an explicit preference signal. Never rewrite it silently.
    if (source.tab_id && input.kind==='memory' && input.operation==='write' && current && !current.archived) {
      const normalize=(text:string)=>text.trim().replace(/\s+/gu,' ');
      const old=normalize(before), next=normalize(content);
      if (old && next!==old && (next.startsWith(old+' ') || next.endsWith(' '+old)))
        throw new KnowledgeError(409,'请勿整段保留旧记忆再追加。无新判断就跳过，变化时重写对应结论，保留偏好、权限和例外。依据放在 reason。');
      if (current.preference?.status==='explicit' && input.title!==current.title &&
          input.preference_signal!=='explicit' && input.preference_signal!=='clear')
        throw new KnowledgeError(409,'更改明确偏好标题须核实用户纠正，保留原意或显式撤销。');
    }
    if (item && current && !merging && !current.archived &&
        (before!==content || current.title!==input.title || current.description!==input.description ||
        current.startup!==summary.startup || JSON.stringify(current.keywords)!==JSON.stringify(summary.keywords))) {
      saveEdit(data,scope,item,current.revision,before);
    }
    preferenceFields = updatePreference(scope, input, source, item, current?.title === input.title &&
      current.description === input.description && before.trim() === content.trim());
    if (source.tab_id) marks = { body: bodyMarks(before, content),
      keywords: markChanges(diffArrays(current?.archived ? [] : current?.keywords ?? [], summary.keywords), words => words.length) };
    stage({ body: { id: input.item_id, kind: input.kind, content } });
  } else {
    if (!current) throw new KnowledgeError(404, '找不到要变更的条目');
    let selected = current;
    if (input.operation === 'restore' && input.revision !== current.revision) {
      const edit = !current.archived && item?.edits?.find(s=>s.revision===input.revision);
      const backup = edit || item?.beforeMerge;
      const previous = item?.versions.find(version => version.revision === input.revision);
      if (!item || !previous || backup?.revision !== input.revision) {
        throw new KnowledgeError(400, '找不到可恢复的历史版本');
      }
      if (memoryRecipients(scope, input.item_id, input.kind)?.some(id => !backup.recipients?.includes(id))) {
        throw new KnowledgeError(409, '保存后新增了授权对象，请先核对个人知识授权');
      }
      const restored = editBody(scope,item,backup);
      selected = previous;
      const before = await readText(await bodyPath(scope, input.kind, input.item_id));
      if (edit) saveEdit(data,scope,item,current.revision,before);
      if (source.tab_id) {
        marks = { body: bodyMarks(before, restored),
          keywords: markChanges(diffArrays(current.keywords, previous.keywords), words => words.length) };
      }
      stage({ body: { id: input.item_id, kind: input.kind, content: restored } });
    } else if (input.operation === 'restore' && !current.archived) {
      throw new KnowledgeError(400, '只能恢复当前归档或保留的历史版本');
    }
    if (input.operation === 'archive' && current.archived) throw new KnowledgeError(409, '条目已归档');
    const { title, description, keywords, startup } = selected;
    summary = { title, description, keywords, startup, ...(selected.preference && { preference:selected.preference }) };
  }
  if (!item) {
    item = { id: input.item_id, kind: input.kind, versions: [] };
    data.items.push(item);
  }
  const publishedAt = new Date().toISOString();
  for (const other of merging?.items ?? []) {
    const version: Revision = { ...other.version, revision: other.version.revision + 1, archived: true, operation: 'archive',
      reason: input.reason, source: { ...source, item_id: input.item_id, item_revision: input.base_revision + 1 },
      published_by: source.user_id, published_at: publishedAt, conversation_started_at: conversationStartedAt };
    delete version.merged_sources;
    other.item.versions.push(version);
    other.item.marks = undefined;
  }
  const version: Revision = { ...summary, ...preferenceFields, revision: input.base_revision + 1, archived: input.operation === 'archive',
    operation: input.operation === 'observe' ? 'write' : input.operation,
    reason: input.reason, source, published_at: publishedAt, published_by: source.user_id,
    ...((current?.requested || (input.operation==='write' && input.retention==='requested')) && {requested:true as const}),
    ...(input.operation === 'merge' && { merged_sources: input.merge_sources }),
    ...(conversationStartedAt && { conversation_started_at: conversationStartedAt }) };
  item.versions.push(version);
  item.marks = marks;
  // Evidence-only adjustments cannot create new duplicates. Conflict and
  // expiry affect this entry immediately, without a full-scope review.
  const evidenceOnly = input.operation === 'observe' || (current && input.operation === 'write' &&
    (input.preference_signal === 'support' || input.preference_signal === 'conflict'));
  const count = includeMaintenance && !evidenceOnly && input.kind === 'memory' && !version.archived ? memoryMaintenance(data) : undefined;
  const maintenance = count && count.active_count >= count.threshold ? { memory_maintenance: count } : {};
  (data.changes ??= []).push({ id, fingerprint, revision: version.revision, ...maintenance });
  const result = { scope: scope.scope, id: item.id, kind: item.kind, ...publicRevision(version), ...maintenance };
  notices.push(result);
  return result;
}

let onMemoryWritten: ((scope: KnowledgeScope) => void) | undefined;
export function watchKnowledgeWrites(handler?: typeof onMemoryWritten) { onMemoryWritten = handler; }

export async function* knowledgeLocations(): AsyncGenerator<KnowledgeScope> {
  if (!await directory(root())) return;
  const projects = join(root(), 'projects');
  const shared: KnowledgeScope[] = [{scope:'platform'}];
  if (await directory(projects)) {
    for (const entry of await readdir(projects, {withFileTypes:true})) {
      if (entry.isDirectory() && safeName.test(entry.name)) shared.push({scope:'project',projectId:entry.name});
    }
  }
  for (const scope of shared) {
    if (!await scopeDirectory(scope)) continue;
    yield scope;
    for (const entry of await readdir(location(scope), {withFileTypes:true})) {
      if (entry.isDirectory() && safeName.test(entry.name) && !['memory','skills'].includes(entry.name.toLowerCase())) {
        yield 'projectId' in scope ? {scope:'private-project',projectId:scope.projectId,userId:entry.name}
          : {scope:'private-platform',userId:entry.name};
      }
    }
  }
}

// Migrate once under the catalog lock. Invalidating shifted undo indexes keeps
// an old client from undoing the wrong proposal after a draft is retired.
function migrateDreamLog({individualReview,...log}: DreamLog & {individualReview?: boolean}): DreamLog {
  const seen = log.settings.ai && !individualReview ? {} : {...log.seen};
  const current = {...log, format: 2 as const, seen};
  if (!log.runs.some(r => r.proposals.some(p => ['pending','dismissed'].includes(p.status)))) return current;
  const runs = log.runs.map(run => {
    const proposals = run.proposals.filter(p => {
      if (String(p.status) === 'pending') {
        for (const d of p.before) {
          if (d.kind === 'memory' && seen['memory:'+d.id] === d.revision) delete seen['memory:'+d.id];
        }
        return false;
      }
      return String(p.status) !== 'dismissed';
    });
    const skipped = run.count - proposals.reduce((n,p) => n+p.before.filter(d=>d.kind==='memory').length,0);
    return {...run,proposals,skipped};
  });
  return {...current,runs,version:log.version+1};
}

export function readDreamLog(scope: KnowledgeScope) {
  return withCatalog(scope, async data => data.dreams);
}

// Only current-version, independently attributable outcomes can qualify a
// workflow. Feedback never rewrites the memory or changes its public history.
function useSummary(item:Item, revision=item.versions.at(-1)?.revision) {
  const records=(item.uses ?? []).filter(r=>r.revision===revision);
  const tasks=new Set<string>();
  const counts:Partial<Record<UseOutcome,number>>={};
  for (const r of records) {
    counts[r.outcome]=(counts[r.outcome] ?? 0)+1;
    if (r.outcome==='passed' && r.task) tasks.add(r.task);
  }
  // A disputed revision stays in review even if a later task succeeds.
  const disputed=!!(counts.failed || counts.corrected || counts.obsolete);
  const passed=disputed ? 0 : tasks.size;
  const effectiveness=records.length ? {events:records.length,counts,disputed,independent_passes:passed,
    last_at:records.at(-1)!.at} : undefined;
  return {value:disputed ? -2 : passed,disputed,passed,effectiveness,
    signals:records.slice(-6).map(({outcome,reason,at})=>({outcome,reason,at}))};
}

export async function recordKnowledgeUse(scope: KnowledgeScope, input: {
  kind:KnowledgeKind;
  item_id:string; base_revision:number; request_id:string; outcome:UseOutcome; reason:string; message_id?:string;
}, source:KnowledgeSource, authorize?: () => void) {
  const key=createHash('sha256').update(JSON.stringify([source.user_id,input.request_id])).digest('hex').slice(0,32);
  const fingerprint=createHash('sha256').update(JSON.stringify([source.user_id,source.tab_id,input])).digest('hex');
  const receipt=await mutate(scope,async data=>{
    if ('userId' in scope && source.user_id!==scope.userId) throw new KnowledgeError(403,'只能反馈自己的个人知识');
    const item=itemFor(data,input.kind,input.item_id);
    const v=item?.versions.at(-1);
    if (!item || !v || v.archived) throw new KnowledgeError(404,'找不到当前知识条目');
    const previous=item.uses?.find(r=>r.key===key);
    if (previous && previous.fingerprint!==fingerprint) throw new KnowledgeError(409,'请求 ID 对应另一项反馈');
    if (!previous) {
      if (v.revision!==input.base_revision) throw new KnowledgeError(409,'知识条目已更新，请核对使用的版本');
      const task=source.task_key;
      item.uses=[...(item.uses ?? []).slice(-31),{key,fingerprint,task,revision:v.revision,outcome:input.outcome,
        reason:input.reason,at:new Date().toISOString()}];
      if (data.dreams) delete data.dreams.seen[item.kind+':'+item.id];
    }
    return {item_id:item.id,revision:input.base_revision,outcome:input.outcome,independent_passes:useSummary(item,input.base_revision).passed};
  }, false, authorize);
  onMemoryWritten?.(scope);
  return receipt;
}

// Planning runs outside the write lock. Verify the same catalog and recipient set again before commit.
function dreamEntries(scope: KnowledgeScope, data: Catalog) {
  return data.items.flatMap(item => {
    const v = item.versions.at(-1);
    if (!v || v.archived || v.preference || v.requested || item.id === 'agent-docs') return [];
    if ('userId' in scope && personalKnowledgeGrantRecipients(scope.userId, {
      scope:scope.scope, kind:item.kind, itemId:item.id, projectId:'projectId' in scope ? scope.projectId : undefined,
    }).length) return [];
    const {title,description,keywords,startup,revision} = v;
    return [{id:item.id,kind:item.kind,title,description,keywords,startup,revision,
      signal:item.uses?.at(-1)?.key}];
  });
}

// Project lists need only metadata. Never open the bodies or send undo snapshots for a summary.
export function needsDreamCheck(log:DreamLog|undefined,key:string,revision:number,now:number) {
  return (log?.settings.ai && log.policy!==2 && key.startsWith('memory:')) || log?.seen[key]!==revision || (log.nextCheck?.[key] ?? Infinity)<=now;
}

export function dreamInventory(scope: KnowledgeScope,now=Date.now()) {
  return withCatalog(scope, async data => {
    const entries = dreamEntries(scope,data);
    const log = data.dreams;
    const memories = entries.filter(d => d.kind==='memory');
    const changed = entries.filter(d => needsDreamCheck(log,d.kind+':'+d.id,d.revision,now));
    const pending = changed.filter(d => d.kind==='memory').length;
    const eligibleSkills=new Set(entries.filter(d=>d.kind==='skill').map(d=>d.id));
    const skill_reviews=data.items.flatMap(item=>{
      if (item.kind!=='skill' || !eligibleSkills.has(item.id) || !item.uses?.length) return [];
      const {effectiveness}=useSummary(item);
      return effectiveness?.disputed ? [{id:item.id,revision:item.versions.at(-1)!.revision,effectiveness}] : [];
    }).sort((a,b)=>b.effectiveness.last_at.localeCompare(a.effectiveness.last_at)).slice(0,20);
    return {log, memories, skill_reviews, inventory:{memories:memories.length, skills:entries.length-memories.length,
      pending, changedSkills:changed.length-pending}};
  });
}

export function dreamSnapshot(scope: KnowledgeScope) {
  return withCatalog(scope, async data => {
    const entries = dreamEntries(scope,data);
    if (entries.length > 2000) throw new KnowledgeError(413,'当前范围超过 2000 条，请先分批整理');
    const docs = [];
    let bytes = 0;
    for (const {signal,...entry} of entries) {
      const content = (await readText(await bodyPath(scope,entry.kind,entry.id))).trim();
      bytes += Buffer.byteLength(content);
      if (bytes > 8*1024*1024) throw new KnowledgeError(413,'整理正文超过 8 MiB');
      docs.push({...entry,content});
    }
    const eligible = new Set(entries.map(d=>d.kind+':'+d.id));
    const disputedSkills=new Set<string>();
    const validated = new Set<string>();
    const evidence=new Map<string,ReturnType<typeof useSummary>>();
    for (const item of data.items) if (eligible.has(item.kind+':'+item.id) && item.uses?.length) {
      const summary=useSummary(item);
      if (item.kind==='skill') {
        if (summary.disputed) disputedSkills.add(item.id);
        continue;
      }
      evidence.set(item.id,summary);
      if (summary.passed>=2) validated.add(item.id);
    }
    return {docs, validated, evidence, disputedSkills, token: JSON.stringify(entries), log:data.dreams};
  });
}

export async function commitDream(scope: KnowledgeScope, userId: string, version: number, authorize: () => void,
  update: (log: DreamLog | undefined, write: (input: KnowledgeChange | {operation:'verify';kind:KnowledgeKind;item_id:string;base_revision:number}) => Promise<void>, stale:Set<string>) => Promise<DreamLog>,
  token?: string) {
  const notices: KnowledgeNoticeInput[] = [];
  const log = await mutate(scope, async (data, stage) => {
    authorize();
    if ((data.dreams?.version ?? 0) !== version)
      throw new KnowledgeError(409,'知识或梦境已更新，请刷新重试');
    const stale=new Set<string>();
    if (token) {
      const current=dreamEntries(scope,data);
      const previous=JSON.parse(token) as typeof current;
      const live=new Map(current.map(d=>[d.kind+':'+d.id,JSON.stringify(d)]));
      for (const doc of previous) {
        const key=doc.kind+':'+doc.id;
        if (live.get(key)!==JSON.stringify(doc)) stale.add(key);
        live.delete(key);
      }
      for (const key of live.keys()) stale.add(key);
    }
    const bodies: CurrentBody[] = [];
    data.dreams = await update(data.dreams, async input => {
      const item = itemFor(data,input.kind,input.item_id);
      if (item && (item.versions.at(-1)?.requested || item.versions.at(-1)?.preference || ('userId' in scope && personalKnowledgeGrantRecipients(scope.userId,{
        scope:scope.scope,kind:item.kind,itemId:item.id,projectId:'projectId' in scope ? scope.projectId : undefined,
      }).length))) throw new KnowledgeError(409,'条目偏好或授权已变更，请重新整理');
      if (input.operation === 'verify') {
        if (item?.versions.at(-1)?.revision !== input.base_revision) throw new KnowledgeError(409,'关联 Skill 已更新，请重新整理');
        return;
      }
      await stageKnowledge(scope,data,change => bodies.push(change.body),notices,input,{user_id:userId},undefined,false,true);
    },stale);
    if (bodies.length) stage({bodies});
    return data.dreams;
  }, false, authorize);
  for (const notice of notices) publishKnowledgeChange(scope,notice);
  return log;
}

export async function saveLegacyKnowledgeDraft(scope: KnowledgeScope, id: string, userId: string) {
  let changed = false;
  const result = await mutate(scope, async (data, stage) => {
    const draft = data.proposals?.find(candidate => candidate.id === id);
    if (!draft || draft.status === 'rejected') throw new KnowledgeError(404, '找不到旧版草稿');
    let item = itemFor(data, draft.kind, draft.item_id);
    if (draft.status === 'published') {
      const version = item?.versions.find(entry => entry.proposal_id === id);
      if (!version) throw Error('旧版草稿的版本丢失');
      return { scope: scope.scope, id: draft.item_id, kind: draft.kind, ...publicRevision(version) };
    }
    const revision = (item?.versions.at(-1)?.revision ?? 0) + 1;
    if (revision !== draft.base_revision + 1) throw new KnowledgeError(409, '现行版本已变化，可参照旧草稿另行修订');
    const { title, description, keywords, startup, source, reason, reference } = draft;
    if (draft.operation !== 'archive') {
      if (!reference) throw Error('旧版草稿正文丢失');
      const source = await legacyBodyPath(scope, draft.kind, reference);
      if (draft.kind === 'skill') await copyLegacySkillFiles(dirname(source), dirname(await bodyPath(scope, draft.kind, draft.item_id, true)));
      stage({ body: { id: draft.item_id, kind: draft.kind, content: await readText(source) } });
    } else if (!item) throw new KnowledgeError(409, '找不到草稿对应的条目');
    if (!item) {
      item = { kind: draft.kind, id: draft.item_id, versions: [] };
      data.items.push(item);
    }
    const version: Revision = { revision, archived: draft.operation === 'archive', operation: draft.operation, title, description, keywords, startup,
      source, reason, proposal_id: id, published_at: new Date().toISOString(), published_by: userId };
    item.versions.push(version);
    item.marks = undefined;
    draft.status = 'published';
    draft.published_revision = revision;
    changed = true;
    return { scope: scope.scope, id: item.id, kind: item.kind, ...publicRevision(version) };
  });
  if (changed) publishKnowledgeChange(scope, result);
  return result;
}

type KnowledgeListOptions = {
  bodyBudget?: {remaining:number; limited:boolean};
  startupOnly?: boolean; includeArchived?: boolean; includePreview?: boolean; offset?: number; preferRead?: boolean; allowedItems?: ReadonlySet<string>;
};

export function listKnowledge(scope: KnowledgeScope, filter: KnowledgeFilter, options: KnowledgeListOptions = {}) {
  return withCatalog(scope, data => listCatalogKnowledge(scope, data, filter, options));
}

export function knowledgeTitleKey(title: string) {
  return title.trim().toLowerCase().replace(/\s+/g, ' ');
}

// Spaces remain conjunctive. A pipe gives explicit alternatives. Only a
// single natural-language question can fall back to segmented matches.
function knowledgeQuery(query = '') {
  const normalized = knowledgeTitleKey(query);
  const alternatives = normalized.split('|').map(part=>part.trim().split(/\s+/).filter(Boolean)).filter(words=>words.length);
  const segments = alternatives.length===1 && alternatives[0].length===1 && /^[\p{Script=Han}]{5,}[？?]?$/u.test(normalized)
    ? [...new Intl.Segmenter('zh',{granularity:'word'}).segment(normalized)].filter(s=>s.isWordLike && s.segment.length>=2).map(s=>s.segment) : [];
  return (fields:string[]) => {
    if (!alternatives.length) return {score:0,terms:[]};
    let score=-1, terms:string[]=[];
    for (const words of alternatives) {
      const values=words.map(word=>fields.reduce((best,f)=>Math.max(best,f===word?2:f.includes(word)?1:0),0));
      if (values.includes(0)) continue;
      const rank=2+values.reduce((sum,v)=>sum+v,0)/words.length;
      if (rank>score) {score=rank;terms=words;}
    }
    if (score<0 && segments.length) {
      terms=segments.filter(word=>fields.some(f=>f.includes(word)));
      if (terms.length) score=terms.length/segments.length;
    }
    if (fields[1] && knowledgeTitleKey(fields[1])===normalized) return {score:5,terms:[normalized]};
    return {score,terms};
  };
}

function knowledgeScore(query?:string) {
  const match=knowledgeQuery(query);
  return (id:string,v:Summary)=>match([id,v.title,v.description,...v.keywords].map(s=>s.toLowerCase())).score;
}

// Only pre-existing entries need a file walk. Warm on catalog use, never
// walk unrelated projects. The catalog key changes after edits or revocation.
const warmingBodies = new Set<Promise<void>>();
const warmed = new WeakSet<Catalog>();
function warmLegacyBodies(scope: KnowledgeScope, data: Catalog) {
  if (!accepting || stopping || warmed.has(data) || warmingBodies.size >= 4) return;
  const old = data.items
    .filter((item) => item.kind === 'memory' && !item.versions.at(-1)?.archived && item.searchText === undefined)
    .slice(0, 256);
  warmed.add(data);
  if (!old.length) return;
  const work = (async () => {
    for (let i = 0; i < old.length && !stopping; i += 4) {
      await new Promise((resolve) => setImmediate(resolve));
      if (stopping || queued.has(location(scope))) return;
      await Promise.allSettled(old.slice(i, i + 4).map((item) => memorySearchText(scope, data.items, item.id)));
    }
  })();
  warmingBodies.add(work);
  void work.finally(() => warmingBodies.delete(work));
}
const memoryTexts = new WeakMap<Catalog['items'], Map<string, string>>();
async function memorySearchText(scope: KnowledgeScope, items: Catalog['items'], id: string) {
  let cached = memoryTexts.get(items);
  if (!cached) memoryTexts.set(items, (cached = new Map()));
  const text = cached.get(id);
  if (text !== undefined) return text;
  const body = (await readText(await bodyPath(scope, 'memory', id))).toLowerCase();
  if (cached.size >= 256) cached.delete(cached.keys().next().value!);
  if (body.length <= 2401) cached.set(id, body);
  return body;
}

async function listCatalogKnowledge(scope: KnowledgeScope, { items }: Catalog, filter: KnowledgeFilter,
  options: KnowledgeListOptions, ranking?: ReturnType<typeof knowledgeReadCounts>) {
  const scoreOf = knowledgeScore(filter.q);
  const offset = options.offset ?? 0;
  const misses: {id:string; version:Revision}[]=[];
  const match=knowledgeQuery(filter.q);
  const candidates = items.flatMap(item => {
    if (options.allowedItems && !options.allowedItems.has(`${item.kind}:${item.id}`)) return [];
    const version = item.versions.at(-1);
    if (!version || (version.archived && !options.includeArchived) || (filter.kind && item.kind !== filter.kind)) return [];
    if (options.startupOnly && version.preference && !confirmedPreference(effectivePreference(version.preference))) return [];
    const score = scoreOf(item.id, version);
    if (score < 0) {
      if (options.bodyBudget && item.kind==='memory' && !version.archived) {
        const text=item.searchText ?? memoryTexts.get(items)?.get(item.id);
        if (text === undefined) misses.push({id:item.id,version});
        else if (match([text]).score>=0)
          return [{score:0,item:{scope:scope.scope,kind:item.kind,id:item.id,...publicRevision(version)}}];
      }
      return [];
    }
    return [{ score, item: { scope: scope.scope, kind: item.kind, id: item.id, ...publicRevision(version) } }];
  });
  // Inspect only authorized, current memory bodies. Never read old edits
  // or increment usage counters when merely checking for a match.
  const budget=options.bodyBudget;
  if(budget && misses.length){
    misses.sort((a,b)=>b.version.published_at.localeCompare(a.version.published_at) || a.id.localeCompare(b.id));
    // Bound outstanding file operations on catalogs predating the encrypted body index.
    const count=Math.min(budget.remaining,misses.length);
    if(count<misses.length)budget.limited=true;
    budget.remaining-=count;
    for(let i=0;i<count;i+=4){
      await Promise.all(misses.slice(i,Math.min(i+4,count)).map(async ({id,version})=>{
        try {
          const body=await memorySearchText(scope,items,id);
          if(match([body]).score>=0)candidates.push({score:0,item:{scope:scope.scope,kind:'memory',id,...publicRevision(version)}});
        } catch { budget.limited=true; }
      }));
    }
  }
  const count = ranking ?? (options.preferRead ? knowledgeReadCounts(scope, candidates.map(({ item }) => item.id)) : () => 0);
  const priority = (value: Summary) => !value.preference ? 0 : value.preference.status === 'explicit' ? 2
    : confirmedPreference(value.preference) ? 1 : -1;
  const values = new Map(items.filter(i=>i.uses?.length).map(i=>[i.kind+':'+i.id, useSummary(i).value]));
  const value = (item:{kind:string;id:string})=>values.get(item.kind+':'+item.id) ?? 0;
  const matches = candidates.sort((a, b) => b.score - a.score
    || priority(b.item) - priority(a.item)
    || value(b.item) - value(a.item)
    || Math.min(3,count(b.item.kind,b.item.id)) - Math.min(3,count(a.item.kind,a.item.id))
    || b.item.published_at.localeCompare(a.item.published_at) || a.item.id.localeCompare(b.item.id))
    .slice(offset, offset + filter.limit);
  if (!options.includePreview) return matches.map(({ item }) => item);
  return Promise.all(matches.map(async ({ item }) => {
    if (item.archived) return item;
    const body = await bodyPath(scope, item.kind, item.id).then(readText).catch(error => {
      if (missing(error)) return '';
      throw error;
    });
    const text = (item.kind === 'skill' ? body.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '') : body).replace(/\s+/g, ' ').trim();
    const preview = text.length > 160 ? text.slice(0, 160) + '…' : text;
    return { ...item, preview };
  }));
}

async function grantedKnowledgeGroups(scope: Extract<KnowledgeScope, { userId: string }>, kind?: KnowledgeKind) {
  const projectId = 'projectId' in scope ? scope.projectId : undefined;
  const groups = new Map<string, { name: string; keys: Set<string> }>();
  for (const grant of await receivedPersonalKnowledge(scope.userId, scope.scope, projectId, kind)) {
    const group = groups.get(grant.owner_id) ?? { name: grant.owner_name, keys: new Set<string>() };
    group.keys.add(`${grant.kind}:${grant.item_id}`);
    groups.set(grant.owner_id, group);
  }
  return groups;
}

export async function listGrantedKnowledge(scope: KnowledgeScope, filter: KnowledgeFilter,
  options: Pick<KnowledgeListOptions,'includePreview'|'preferRead'|'startupOnly'|'bodyBudget'> = {}) {
  if (!('userId' in scope)) return [];
  const projectId = 'projectId' in scope ? scope.projectId : undefined;
  const items = [];
  for (const [ownerId, { name, keys }] of await grantedKnowledgeGroups(scope, filter.kind)) {
    const ownerScope = resolveKnowledgeScope(scope.scope, projectId, ownerId)!;
    const entries = await listKnowledge(ownerScope, filter, { ...options, allowedItems: keys });
    items.push(...withKnowledgeReadCounts(ownerScope, entries).map(item => ({ ...item, owner_id: ownerId, owner_name: name })));
  }
  const scoreOf = knowledgeScore(filter.q);
  return items.sort((a, b) => scoreOf(b.id, b) - scoreOf(a.id, a)
    || (options.preferRead ? b.agent_read_count - a.agent_read_count : 0)
    || b.published_at.localeCompare(a.published_at) || a.id.localeCompare(b.id)
    || a.owner_id.localeCompare(b.owner_id)).slice(0, filter.limit);
}

export async function searchTabKnowledge(projectId: string | undefined, filter: KnowledgeFilter & {
  scope?: KnowledgeScopeName; projectOnly?: boolean; offset?: number; read_match?: boolean;
}, privateUserId?: string, tabId?: string) {
  const scopes = knowledgeScopesFor(projectId, privateUserId).filter(({ scope }) =>
    (!filter.scope || scope === filter.scope) && (!filter.projectOnly || isProjectKnowledge(scope)));
  const offset = filter.offset ?? 0;
  const end = offset + filter.limit;
  let limited=false;
  const candidates = { ...filter, limit: end + 1 };
  const groups = await Promise.all(scopes.map(async scope => {
    const bodyBudget=filter.kind==='memory' && filter.q?.trim() ? {remaining:48,limited:false} : undefined;
    // Exact titles outrank every body hit. Check both owned and granted
    // metadata before reading any legacy body, including at limit=1.
    const direct = filter.read_match && bodyBudget && !offset && filter.scope;
    let items = await listKnowledge(scope, candidates, {bodyBudget:direct ? undefined : bodyBudget});
    let granted = await listGrantedKnowledge(scope, candidates, {bodyBudget:direct ? undefined : bodyBudget});
    if (direct && [...items,...granted].filter(i=>knowledgeTitleKey(i.title)===knowledgeTitleKey(filter.q!)).length!==1) {
      items = await listKnowledge(scope, candidates, {bodyBudget});
      granted = await listGrantedKnowledge(scope, candidates, {bodyBudget});
    }
    if(bodyBudget?.limited)limited=true;
    if ('userId' in scope && tabId && (items.length || granted.length) && !claimPrivateKnowledgeTab(tabId, scope.userId)) return [];
    return [...withKnowledgeReadCounts(scope, items), ...granted];
  }));
  // Stable sorting keeps the scope and ownership priority for equally relevant matches.
  const match = knowledgeQuery(filter.q);
  const ranked = groups.flat().map(item => {
    const {score,terms}=match([item.id,item.title,item.description,...item.keywords].map(f=>f.toLowerCase()));
    const basis=score<0 ? {field:'body'} : {field:'metadata',terms};
    return {item:filter.q ? {...item,match:basis} : item,score};
  })
    .sort((a, b) => b.score - a.score);
  return { ...(limited ? {body_search_limited:true} : {}), items: ranked.slice(offset, end).map(entry => entry.item), ...(ranked.length > end && { next_offset: end }) };
}

export async function getKnowledge(scope: KnowledgeScope, kind: KnowledgeKind, id: string,
  options: { history?: boolean; revision?: number; includeBodyPath?: boolean } = {}) {
  return withCatalog(scope, async data => {
    const item = itemFor(data, kind, id);
    const current = item?.versions.at(-1);
    if (!item || !current) return null;
    const { history, revision } = options;
    const snapshots=history ? [...(item.beforeMerge?[item.beforeMerge]:[]),...(current.archived?[]:item.edits??[])] : [];
    const backup=snapshots.find(v=>v.revision===revision);
    const entries=item.versions.filter(v=>snapshots.some(s=>s.revision===v.revision)).reverse();
    const earlier=entries.find(v=>v.revision===revision);
    // Reasons may describe the source task. Only writers inspecting history see them.
    const results=(v:Revision)=>{
      const {effectiveness,signals}=useSummary(item,v.revision);
      return effectiveness ? {effectiveness,...(history && {signals})} : {};
    };
    const versions = history ? {history:[current,...entries].map(v=>({...revisionDetails(v),...results(v)}))} : {};
    if (revision !== undefined && revision !== current.revision) {
      if (!backup || !earlier || earlier.revision !== revision) return null;
      return { item: { scope: scope.scope, kind, id, ...revisionDetails(earlier), ...results(earlier) },
        content: editBody(scope,item,backup), body_path: undefined, ...versions };
    }
    if (current.archived && !history && revision === undefined) return null;
    const path = !current.archived || options.includeBodyPath ? await bodyPath(scope, kind, id) : undefined;
    const content = !current.archived && path ? await readText(path) : null;
    const details = history || revision !== undefined ? revisionDetails(current) : publicRevision(current);
    return { item: { scope: scope.scope, kind, id, ...details, ...results(current), ...persistence(scope) }, content, ...versions,
      ...(options.includeBodyPath ? { body_path: path } : {}) };
  });
}

function revisionDetails(version: Revision) {
  const { reference: _body, evidence_key: _key, conversation_started_at: _conversation, ...details } = version;
  if (details.preference) details.preference = effectivePreference(details.preference);
  return details;
}

const tabUpdateLimit = 8;

function tabChange(scope: KnowledgeScope, item: Item, version: Revision) {
  const { revision, title, published_at } = version;
  const operation = version.operation ?? (version.archived ? 'archive' : 'write');
  return { scope: scope.scope, id: item.id, kind: item.kind, revision, title, operation, published_at };
}

function newestTabChanges<T extends { published_at: string }>(changes: T[]) {
  return changes.sort((a, b) => b.published_at.localeCompare(a.published_at)).slice(0, tabUpdateLimit);
}

export async function listTabKnowledgeChanges(tabId: string, projectId: string, conversationStartedAt: string, userId?: string) {
  // Revisions saved before conversation scoping only have a publication timestamp.
  const start = Date.parse(conversationStartedAt.includes(' ')
    ? conversationStartedAt.replace(' ', 'T') + 'Z' : conversationStartedAt);
  const scopes = knowledgeScopesFor(projectId, userId);
  const results = await Promise.all(scopes.map(scope => withCatalog(scope, async ({ items }) =>
    newestTabChanges(items.flatMap(item => item.versions
      .filter(version => version.source.tab_id === tabId && (version.conversation_started_at
        ? version.conversation_started_at === conversationStartedAt : Date.parse(version.published_at) >= start))
      .map(version => tabChange(scope, item, version)))))));
  return newestTabChanges(results.flat());
}

export async function withTabKnowledgeChange<T>(scope: KnowledgeScope, tabId: string, kind: KnowledgeKind, id: string, revision: number,
  read: (record: { item: Item; version: Revision; isCurrent: boolean; bodyPath: string }) => Promise<T>) {
  return withCatalog(scope, async data => {
    const item = itemFor(data, kind, id);
    const version = item?.versions.find(entry => entry.revision === revision);
    if (!item || !version || version.source.tab_id !== tabId) return;
    return read({ item, version, isCurrent: version === item.versions.at(-1), bodyPath: await bodyPath(scope, kind, id) });
  });
}

export function readTabKnowledgeChange(scope: KnowledgeScope, tabId: string, kind: KnowledgeKind, id: string, revision: number) {
  return withTabKnowledgeChange(scope, tabId, kind, id, revision, async ({ item, version, isCurrent, bodyPath }) => ({
    change: tabChange(scope, item, version), reason: version.reason, is_current: isCurrent,
    after: isCurrent ? await readText(bodyPath) : null, body_path: bodyPath,
    ...(isCurrent && item.marks ? { marks: item.marks, keywords: version.keywords } : {}),
  }));
}

export function listLegacyKnowledgeDrafts(scope: KnowledgeScope) {
  return withCatalog(scope, async ({ proposals }) =>
    (proposals ?? []).filter(entry => entry.status === 'pending').slice(-100).reverse().map(draftView));
}

export function getLegacyKnowledgeDraft(scope: KnowledgeScope, id: string) {
  return withCatalog(scope, async data => {
    const proposal = data.proposals?.find(candidate => candidate.id === id && candidate.status === 'pending');
    if (!proposal) return null;
    const previous = itemFor(data, proposal.kind, proposal.item_id)?.versions.find(version => version.revision === proposal.base_revision);
    return { draft: draftView(proposal), before: proposal.base_reference && !previous?.archived
        ? await readText(await legacyBodyPath(scope, proposal.kind, proposal.base_reference)) : null,
      after: proposal.reference && proposal.operation !== 'archive' ? await readText(await legacyBodyPath(scope, proposal.kind, proposal.reference)) : null };
  });
}

export async function knowledgeSkillSummaries(projectId: string | null | undefined, privateUserId?: string, tabId?: string,
  limits?: { project: number; platform: number; onLimited?:(reason:'more'|'unavailable')=>void }): Promise<(Awaited<ReturnType<typeof listKnowledge>>[number] & {
    owner_id?: string; owner_name?: string;
  })[]> {
  const blocks = await Promise.allSettled(knowledgeScopesFor(projectId, privateUserId).map(async scope => {
    const filter = { kind: 'skill' as const, limit: (isProjectKnowledge(scope.scope) ? limits?.project : limits?.platform) ?? 50 };
    const probe=limits?{...filter,limit:filter.limit+1}:filter;
    const items = !limits ? await listKnowledge(scope, probe)
      : 'userId' in scope ? await listCatalogKnowledge(scope, await startupCatalog(scope), probe, { preferRead: true })
      : structuredClone(await sharedStartupRows(scope, await startupCatalog(scope), 'skill', probe.limit));
    const granted = await listGrantedKnowledge(scope, probe, { preferRead: !!limits });
    if ('userId' in scope && tabId && (items.length || granted.length) && !claimPrivateKnowledgeTab(tabId, scope.userId)) return [];
    if(items.length>filter.limit || granted.length>filter.limit)limits?.onLimited?.('more');
    return [...items.slice(0,filter.limit), ...granted.slice(0,filter.limit)];
  }));
  if(blocks.some(b=>b.status==='rejected'))limits?.onLimited?.('unavailable');
  return blocks.flatMap(block => block.status === 'fulfilled' ? block.value : []);
}

export async function knowledgeStartupCatalog(projectId?: string, privateUserId?: string, tabId?: string) {
  const titlesByScope: Partial<Record<KnowledgeScopeName, string[]>> = { platform: [], project: [] };
  const preferences: Partial<Record<KnowledgeScopeName, {id:string;summary:string}[]>> = {};
  let projectMaintenance: MemoryMaintenance | undefined;
  const scopes = knowledgeScopesFor(projectId, privateUserId);
  // Resolve ownership before truncation, including entries beyond both
  // the five defaults and the twenty startup titles.
  const localScope=scopes.find(scope=>scope.scope==='private-project');
  const options = { preferRead:true, startupOnly:true };
  const startupFilter = {kind:'memory' as const,limit:21};
  // Derive overrides and visible titles from the same locked revision.
  // Only the private platform profile depends on the override set.
  const localCatalog = localScope && startupCatalog(localScope).then(async data=>{
    const overrides=new Set(data.items.flatMap(item=>{
      const v=item.versions.at(-1);
      return item.kind==='memory' && v && !v.archived && confirmedPreference(effectivePreference(v.preference)) ? [item.id] : [];
    }));
    return {overrides,items:await listCatalogKnowledge(localScope,data,startupFilter,options)};
  });
  let truncated=false;
  const blocks = await Promise.allSettled(scopes.map(async scope => {
    const filter = { kind: 'memory' as const, limit: 20 };
    const budget = 'projectId' in scope ? 1200 : 650;
    const pickTitles = (records: { title: string }[], used = 0, reserved = 0) => {
      let remaining = budget - used;
      const titles: string[] = [];
      const seen = new Set<string>();
      for (const {title} of records) {
        const key = knowledgeTitleKey(title);
        if (seen.has(key)) continue;
        seen.add(key);
        const size = JSON.stringify(title).length + 1;
        if (size > remaining) continue;
        titles.push(title);
        remaining -= size;
        if (titles.length + reserved === filter.limit) break;
      }
      return titles;
    };
    if (scope.scope === 'project') {
      return startupCatalog(scope).then(async data => {
        const maintenance = memoryMaintenance(data);
        const items = await sharedStartupRows(scope, data, 'memory', 21);
        if (pickTitles(items).length<items.length) truncated=true;
        return { scope: scope.scope, titles: pickTitles(items),
          maintenance: maintenance.active_count >= maintenance.threshold ? maintenance : undefined };
      });
    }
    // A failed local read must not reveal potentially overridden defaults.
    const overrides=scope.scope==='private-platform' && localCatalog
      ? await localCatalog.then(result=>result.overrides,()=>null) : undefined;
    const own = scope.scope==='private-project' && localCatalog ? (await localCatalog).items
      : await startupCatalog(scope).then(async data=>{
          if (scope.scope === 'platform') return sharedStartupRows(scope, data, 'memory', startupFilter.limit);
          const catalog=overrides===undefined?data:{...data,items:data.items.filter(item=>
            !item.versions.at(-1)?.preference || (overrides!==null && !overrides.has(item.id)))};
          return listCatalogKnowledge(scope,catalog,startupFilter,options);
        });
    const granted = await listGrantedKnowledge(scope, filter, options);
    // Only owner-authored summaries belong in a profile. Grants are discovery labels.
    const profile: {id:string;summary:string}[] = [];
    for (const {id,title,preference} of own) {
      if (!confirmedPreference(preference) || profile.some(entry => knowledgeTitleKey(entry.summary) === knowledgeTitleKey(title))) continue;
      const entry = {id, summary:title};
      if (JSON.stringify([...profile,entry]).length > budget) continue;
      profile.push(entry);
      if (profile.length === 5) break;
    }
    const selected = new Set(profile.map(p=>knowledgeTitleKey(p.summary)));
    const titles = pickTitles([...own, ...granted].filter(record => !selected.has(knowledgeTitleKey(record.title))),
      profile.length ? JSON.stringify(profile).length : 0, profile.length);
    if ('userId' in scope && ((!titles.length && !profile.length) || tabId && !claimPrivateKnowledgeTab(tabId, scope.userId))) return;
    if (titles.length+profile.length < own.length+granted.length) truncated=true;
    return { scope: scope.scope, titles, profile };
  }));
  for (const block of blocks) {
    if (block.status !== 'fulfilled' || !block.value) continue;
    const { scope, titles } = block.value;
    titlesByScope[scope] = titles;
    if ('profile' in block.value && block.value.profile.length) preferences[scope] = block.value.profile;
    if (scope === 'project') projectMaintenance = block.value.maintenance;
  }
  // A project override of the same personal topic is the effective default
  // here. Never alter the platform preference or infer identity across owners.
  const local = preferences['private-project']??[];
  if (preferences['private-platform']) {
    const global = preferences['private-platform'].filter(p => !local.some(q => q.id === p.id || knowledgeTitleKey(q.summary) === knowledgeTitleKey(p.summary)));
    if (global.length) preferences['private-platform'] = global;
    else delete preferences['private-platform'];
  }
  return { titlesByScope, preferences, projectMaintenance, truncated, unavailable:blocks.some(b=>b.status==='rejected') };
}

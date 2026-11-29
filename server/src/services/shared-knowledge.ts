import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { config } from '../config.js';

export type KnowledgeScope = { scope: 'platform' } | { scope: 'project'; projectId: string };
export type KnowledgeKind = 'memory' | 'skill';
export type KnowledgeSource = { user_id: string; project_id?: string; tab_id?: string; message_id?: string; item_id?: string; item_revision?: number };
type Summary = { title: string; description: string; keywords: string[]; startup: boolean };
type Body = { reference: string };
type Revision = Summary & Body & {
  revision: number; archived: boolean; proposal_id?: string; reason: string;
  operation?: KnowledgeChange['operation'];
  source: KnowledgeSource; published_by: string; published_at: string;
};
type Item = { kind: KnowledgeKind; id: string; versions: Revision[] };
type Change = { item_id: string; kind: KnowledgeKind; base_revision: number; reason: string } &
  ({ operation: 'write'; title: string; description: string; keywords: string[]; startup: boolean; content: string }
  | { operation: 'archive' }
  | { operation: 'restore'; revision: number });
export type KnowledgeChange = Change & { request_id: string };
type LegacyDraft = Summary & Partial<Body> & {
  id: string; fingerprint: string; item_id: string; kind: KnowledgeKind; operation: Change['operation'];
  base_revision: number; reason: string; source: KnowledgeSource; created_at: string;
  status: 'pending' | 'published' | 'rejected';
  reviewed_by?: string; reviewed_at?: string; review_note?: string; published_revision?: number;
};
type Receipt = { id: string; fingerprint: string; revision: number };
type Catalog = { items: Item[]; changes?: Receipt[]; proposals?: LegacyDraft[] };
export type KnowledgeFilter = { kind?: KnowledgeKind; q?: string; limit: number };

const safeName = /^[\w-]{1,100}$/;
const root = () => join(dirname(resolve(config.dbPath)), 'knowledge');
const mutations = new Map<string, Promise<unknown>>();
export const sharedKnowledgeMaxBodyBytes = 48 * 1024;
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

export class KnowledgeError extends Error {
  constructor(readonly statusCode: number, message: string) { super(message); }
}

function location(scope: KnowledgeScope) {
  if (scope.scope === 'platform') return join(root(), 'platform');
  if (!safeName.test(scope.projectId)) throw new KnowledgeError(400, '项目标识无效');
  return join(root(), 'projects', scope.projectId);
}

async function directory(path: string, create = false): Promise<boolean> {
  if (create) {
    try {
      await mkdir(path, { mode: 0o700 });
      await syncDirectory(dirname(path));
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

async function scopeDirectory(scope: KnowledgeScope, create = false) {
  const base = root();
  if (!await directory(base, create)) return false;
  if (scope.scope === 'project' && !await directory(join(base, 'projects'), create)) return false;
  return directory(location(scope), create);
}

async function readText(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw Error('共享知识文件无效');
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

async function atomicWrite(path: string, text: string) {
  const parent = dirname(path);
  const temporary = join(parent, '.' + randomUUID() + '.tmp');
  try {
    const file = await open(temporary, 'wx', 0o600);
    try { await file.writeFile(text, 'utf8'); await file.sync(); }
    finally { await file.close(); }
    await rename(temporary, path);
    await syncDirectory(parent);
  } finally { await rm(temporary, { force: true }); }
}

async function catalog(scope: KnowledgeScope): Promise<Catalog> {
  if (!await scopeDirectory(scope)) return { items: [] };
  const text = await readText(join(location(scope), 'index.json')).catch(error => {
    if (missing(error)) return undefined;
    throw error;
  });
  return text ? JSON.parse(text) as Catalog : { items: [] };
}

async function mutate<T>(scope: KnowledgeScope, action: (data: Catalog) => Promise<T>): Promise<T> {
  const path = location(scope);
  const previous = mutations.get(path);
  const running = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
    const data = await catalog(scope);
    await scopeDirectory(scope, true);
    const result = await action(data);
    await atomicWrite(join(path, 'index.json'), JSON.stringify(data) + '\n');
    return result;
  });
  mutations.set(path, running);
  try { return await running; } finally {
    if (mutations.get(path) === running) mutations.delete(path);
  }
}

async function bodyPath(scope: KnowledgeScope, kind: KnowledgeKind, reference: string, create = false) {
  if (!/^[a-f0-9]{32}$/.test(reference)) throw Error('共享知识版本标识无效');
  const bodies = join(location(scope), kind === 'skill' ? 'skills' : 'memory');
  if (!await directory(bodies, create)) throw Error('共享知识正文目录丢失');
  const revision = join(bodies, reference);
  if (!await directory(revision, create)) throw Error('共享知识版本目录丢失');
  return join(revision, kind === 'skill' ? 'SKILL.md' : 'MEMORY.md');
}

function publicRevision(version: Revision) {
  const { reference: _body, source: _source, published_by: _by, proposal_id: _proposal, reason: _reason, ...result } = version;
  return result;
}

function draftView(proposal: LegacyDraft) {
  const { fingerprint: _fingerprint, reference: _body, ...result } = proposal;
  return result;
}

function itemFor(data: Catalog, kind: KnowledgeKind, id: string) {
  return data.items.find(item => item.kind === kind && item.id === id);
}

function skillDocument(id: string, description: string, content: string) {
  // Shared procedural skills are one Markdown package. Keep the entry metadata
  // authoritative even if a caller submitted an existing SKILL.md.
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim();
  if (!body) throw new KnowledgeError(400, 'Skill 正文不能为空');
  return `---\nname: ${id}\ndescription: ${JSON.stringify(description)}\n---\n\n${body}\n`;
}

export async function writeKnowledge(scope: KnowledgeScope, input: KnowledgeChange, source: KnowledgeSource) {
  if (!safeName.test(input.item_id)) throw new KnowledgeError(400, '条目标识无效');
  if (input.kind === 'skill' && input.item_id === 'agent-docs') throw new KnowledgeError(409, '平台内置 agent-docs 随代码发布更新');
  const id = createHash('sha256').update(JSON.stringify([source.user_id, input.request_id])).digest('hex').slice(0, 32);
  const fingerprint = createHash('sha256').update(JSON.stringify([input, source])).digest('hex');
  return mutate(scope, async data => {
    let item = itemFor(data, input.kind, input.item_id);
    const current = item?.versions.at(-1);
    const previous = data.changes?.find(change => change.id === id);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new KnowledgeError(409, '请求 ID 对应另一项变更');
      const version = item?.versions.find(entry => entry.revision === previous.revision);
      if (!item || !version) throw Error('共享知识变更的版本丢失');
      return { scope: scope.scope, id: item.id, kind: item.kind, ...publicRevision(version) };
    }
    if (data.proposals?.some(draft => draft.id === id)) throw new KnowledgeError(409, '请求 ID 已用于旧版草稿');
    if ((current?.revision ?? 0) !== input.base_revision) throw new KnowledgeError(409, '条目已更新，请查看最新版再提交');
    let summary: Summary;
    let reference: string;
    if (input.operation === 'write') {
      let content = input.content.trim();
      if (input.kind === 'skill') content = skillDocument(input.item_id, input.description, content);
      if (Buffer.byteLength(content) > sharedKnowledgeMaxBodyBytes || (input.kind === 'memory' && content.length > 2400)) {
        throw new KnowledgeError(400, '正文超过限制，请将知识拆成可独立使用的条目');
      }
      summary = { title: input.title, description: input.description, keywords: input.keywords,
        startup: input.kind === 'memory' && input.startup };
      reference = id;
      await atomicWrite(await bodyPath(scope, input.kind, reference, true), content.endsWith('\n') ? content : content + '\n');
    } else {
      if (!current) throw new KnowledgeError(404, '找不到要变更的条目');
      const target = input.operation === 'restore' ? item!.versions.find(version => version.revision === input.revision) : current;
      if (!target || target.archived) throw new KnowledgeError(400, '请选择有正文的历史版本');
      const { title, description, keywords, startup } = target;
      summary = { title, description, keywords, startup };
      reference = target.reference;
    }
    if (!item) {
      item = { id: input.item_id, kind: input.kind, versions: [] };
      data.items.push(item);
    }
    const version: Revision = { ...summary, reference, revision: input.base_revision + 1, archived: input.operation === 'archive', operation: input.operation,
      reason: input.reason, source, published_at: new Date().toISOString(), published_by: source.user_id };
    item.versions.push(version);
    (data.changes ??= []).push({ id, fingerprint, revision: version.revision });
    return { scope: scope.scope, id: item.id, kind: item.kind, ...publicRevision(version) };
  });
}

export async function saveLegacyKnowledgeDraft(scope: KnowledgeScope, id: string, userId: string) {
  return mutate(scope, async data => {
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
    if (!reference) throw Error('旧版草稿正文丢失');
    if (!item) {
      item = { kind: draft.kind, id: draft.item_id, versions: [] };
      data.items.push(item);
    }
    const version: Revision = { revision, archived: draft.operation === 'archive', operation: draft.operation, title, description, keywords, startup,
      reference, source, reason, proposal_id: id, published_at: new Date().toISOString(), published_by: userId };
    item.versions.push(version);
    draft.status = 'published';
    draft.published_revision = revision;
    return { scope: scope.scope, id: item.id, kind: item.kind, ...publicRevision(version) };
  });
}

export async function listKnowledge(scope: KnowledgeScope, filter: KnowledgeFilter, options: { includeArchived?: boolean; includePreview?: boolean; offset?: number } = {}) {
  const { items } = await catalog(scope);
  const words = filter.q?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
  const offset = options.offset ?? 0;
  const matches = items.flatMap(item => {
    const version = item.versions.at(-1);
    if (!version || (version.archived && !options.includeArchived) || (filter.kind && item.kind !== filter.kind)) return [];
    const fields = [item.id, version.title, version.description, ...version.keywords].map(word => word.toLowerCase());
    const scores = words.map(word => fields.reduce((score, field) => Math.max(score, field === word ? 2 : field.includes(word) ? 1 : 0), 0));
    if (scores.some(score => !score)) return [];
    return [{ score: scores.reduce((sum, score) => sum + score, 0), reference: version.reference,
      item: { scope: scope.scope, kind: item.kind, id: item.id, ...publicRevision(version) } }];
  }).sort((a, b) => b.score - a.score || b.item.published_at.localeCompare(a.item.published_at) || a.item.id.localeCompare(b.item.id))
    .slice(offset, offset + filter.limit);
  if (!options.includePreview) return matches.map(({ item }) => item);
  return Promise.all(matches.map(async ({ item, reference }) => {
    if (item.archived) return item;
    const body = await bodyPath(scope, item.kind, reference).then(readText).catch(error => {
      if (missing(error)) return '';
      throw error;
    });
    const text = (item.kind === 'skill' ? body.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '') : body).replace(/\s+/g, ' ').trim();
    const preview = text.length > 160 ? text.slice(0, 160) + '…' : text;
    return { ...item, preview };
  }));
}

export async function searchTabKnowledge(projectId: string, filter: KnowledgeFilter & { scope?: KnowledgeScope['scope'] }) {
  const [project, platform] = await Promise.all([
    filter.scope !== 'platform' ? listKnowledge({ scope: 'project', projectId }, filter) : [],
    filter.scope !== 'project' ? listKnowledge({ scope: 'platform' }, filter) : [],
  ]);
  return { items: [...project, ...platform].slice(0, filter.limit) };
}

export async function getKnowledge(scope: KnowledgeScope, kind: KnowledgeKind, id: string,
  options: { history?: boolean; revision?: number; includeBodyPath?: boolean } = {}) {
  const item = itemFor(await catalog(scope), kind, id);
  const { history, revision } = options;
  const version = revision === undefined ? item?.versions.at(-1) : item?.versions.find(entry => entry.revision === revision);
  if (!item || !version || (version.archived && !history && revision === undefined)) return null;
  const path = !version.archived || options.includeBodyPath ? await bodyPath(scope, kind, version.reference) : undefined;
  const content = !version.archived && path ? await readText(path) : null;
  const { reference: _body, ...details } = version;
  return { item: { scope: scope.scope, kind, id, ...(history || revision !== undefined ? details : publicRevision(version)) }, content,
    ...(options.includeBodyPath ? { body_path: path } : {}),
    ...(history ? { history: [...item.versions].reverse().map(({ reference: _body, ...entry }) => entry) } : {}) };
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

export async function listTabKnowledgeChanges(tabId: string, projectId: string) {
  const scopes: KnowledgeScope[] = [{ scope: 'project', projectId }, { scope: 'platform' }];
  const results = await Promise.all(scopes.map(async scope => {
    const { items } = await catalog(scope);
    return newestTabChanges(items.flatMap(item => item.versions
      .filter(version => version.source.tab_id === tabId)
      .map(version => tabChange(scope, item, version))));
  }));
  return newestTabChanges(results.flat());
}

export async function locateTabKnowledgeChange(scope: KnowledgeScope, tabId: string, kind: KnowledgeKind, id: string, revision: number) {
  const item = itemFor(await catalog(scope), kind, id);
  const version = item?.versions.find(entry => entry.revision === revision);
  if (!item || !version || version.source.tab_id !== tabId) return null;
  return { item, version, body_path: await bodyPath(scope, kind, version.reference) };
}

export async function readTabKnowledgeChange(scope: KnowledgeScope, tabId: string, kind: KnowledgeKind, id: string, revision: number) {
  const record = await locateTabKnowledgeChange(scope, tabId, kind, id, revision);
  if (!record) return null;
  const { item, version, body_path } = record;
  const previous = item.versions.find(entry => entry.revision === revision - 1);
  const [before, after] = await Promise.all([
    previous && !previous.archived ? bodyPath(scope, kind, previous.reference).then(readText) : null,
    version.archived ? null : readText(body_path),
  ]);
  const metadata = (entry: Revision | undefined): Summary | null => {
    if (!entry || entry.archived) return null;
    const { title, description, keywords, startup } = entry;
    return { title, description, keywords, startup };
  };
  return { change: tabChange(scope, item, version), reason: version.reason, before, after, body_path,
    before_metadata: metadata(previous), after_metadata: metadata(version) };
}

export async function listLegacyKnowledgeDrafts(scope: KnowledgeScope) {
  const { proposals } = await catalog(scope);
  return (proposals ?? []).filter(entry => entry.status === 'pending').slice(-100).reverse().map(draftView);
}

export async function getLegacyKnowledgeDraft(scope: KnowledgeScope, id: string) {
  const data = await catalog(scope);
  const proposal = data.proposals?.find(candidate => candidate.id === id && candidate.status === 'pending');
  if (!proposal) return null;
  const previous = itemFor(data, proposal.kind, proposal.item_id)?.versions.find(version => version.revision === proposal.base_revision);
  return { draft: draftView(proposal), before: previous && !previous.archived ? await readText(await bodyPath(scope, proposal.kind, previous.reference)) : null,
    after: proposal.reference && proposal.operation !== 'archive' ? await readText(await bodyPath(scope, proposal.kind, proposal.reference)) : null };
}

export async function knowledgeStartupContext(projectId: string) {
  const scopes: KnowledgeScope[] = [{ scope: 'platform' }, { scope: 'project', projectId }];
  const blocks = await Promise.allSettled(scopes.map(async scope => {
    const records = (await catalog(scope)).items.flatMap(item => {
      const entry = item.versions.at(-1);
      return item.kind === 'memory' && entry?.startup && !entry.archived ? [{ id: item.id, ...entry }] : [];
    }).sort((a, b) => b.published_at.localeCompare(a.published_at)).slice(0, 20);
    const result: { id: string; title: string; revision: number; content: string }[] = [];
    let chars = 0;
    for (const entry of records) {
      const content = await readText(await bodyPath(scope, 'memory', entry.reference));
      const note = { id: entry.id, title: entry.title, revision: entry.revision, content: content.trim() };
      const size = JSON.stringify(note).length;
      if (chars + size > (scope.scope === 'platform' ? 650 : 1200)) continue;
      chars += size;
      result.push(note);
    }
    return result;
  }));
  const [platform, project] = blocks.map(result => result.status === 'fulfilled' ? result.value : []);
  return { platform, project };
}

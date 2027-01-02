import { createHash } from 'node:crypto';
import { sessionPresenter } from '../services/session-labels.js';
import { z } from 'zod';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { sessionToolAccessLookup, userCanReadArchivedOwnedSession, userProjectIds } from '../auth.js';
import { getDb } from '../db/index.js';
import { agentDocsTabAccessible } from '../services/agent-docs.js';
import { workingMemory } from '../services/agent-working-memory.js';
import { listArtifacts, readArtifact } from '../services/agent-artifacts.js';
import { routeDenial } from '../services/feature-permissions.js';
import { getSession, type Session } from '../services/session-manager.js';
import { nativeConversationId, sessionReadBinding } from '../services/session-identity.js';
import { sessionRecordDeletionState } from '../services/session-record-deletion.js';
import {
  canUsePrivateKnowledgeTab,
  claimPrivateKnowledgeTab,
  searchTabKnowledge,
} from '../services/shared-knowledge.js';
import {
  canReadChannelConversation,
  channelConversationForSession,
  privateKnowledgeAllowedForTab,
} from '../services/platform-ai/channel-tabs.js';
import { archiveMessageId } from '../services/tab-conversation-memory.js';
import { withHistoryRead } from '../services/history-read-limit.js';
import { turnAt, type TurnLookup, type TurnPart } from '../services/history-turns.js';
import {
  searchInput,
  type SearchCursor,
  type SearchPage,
  parseSearch,
  readingMatch,
  weightedRank,
} from '../shared/history-search.js';
import { presentConversationMessages } from './agent.js';
import { tabId } from './agent-docs-inputs.js';
import { contextWindow, historyCursor, search } from './history-search.js';

type Actor = { source: Session; userId: string; privateKnowledgeAllowed?: boolean };
function canRetrieve(actor: Actor) {
  const current = getSession(actor.source.id);
  return (
    actor.privateKnowledgeAllowed !== false &&
    current?.created_by_user_id === actor.userId &&
    sessionReadBinding(current) === sessionReadBinding(actor.source) &&
    privateKnowledgeAllowedForTab(current) &&
    !routeDenial('GET', '/api/agent-docs/memory/global', actor.userId, true) &&
    agentDocsTabAccessible(current) &&
    canUsePrivateKnowledgeTab(current.id, actor.userId)
  );
}

// IDs and continuations are hints, never capabilities. Check both ends again
// after any asynchronous index, archive or file work.
export function retrievalTarget(actor: Actor, id: string) {
  if (id !== actor.source.id && !canRetrieve(actor)) return;
  return ownedTarget(actor, id);
}
// A batch checks the source once before and after the scan. Each target still
// has independent ownership, channel, project and deletion checks at both ends.
function ownedTarget(actor: Actor, id: string, access?: ReturnType<typeof sessionToolAccessLookup>) {
  const target = access ? access.session(id) : getSession(id);
  if (
    !target ||
    target.created_by_user_id !== actor.userId ||
    target.mode !== 'session' ||
    sessionRecordDeletionState(id) === 'pending'
  )
    return;
  if (!target.project_id) {
    const channel = channelConversationForSession(id);
    if (!channel || !canReadChannelConversation(channel, actor.userId)) return;
  }
  if (!agentDocsTabAccessible(target, 'read', access) && !userCanReadArchivedOwnedSession(actor.userId, id)) return;
  return target;
}
export function stillReadable(actor: Actor, prior: Session) {
  const current = retrievalTarget(actor, prior.id);
  return (
    !!current &&
    current.project_id === prior.project_id &&
    sessionReadBinding(prior) === sessionReadBinding(current) &&
    (prior.id === actor.source.id || claimPrivateKnowledgeTab(actor.source.id, actor.userId))
  );
}
const pathPart = z
  .string()
  .max(2048)
  .refine((path) => !path || path.split('/').every((p) => p && !p.startsWith('.') && !/[\\\0]/.test(p)));
const offset = z
  .string()
  .regex(/^\d{1,15}$/)
  .transform(Number)
  .default(0);
const area = z.enum(['all', 'agents', 'dialogue', 'artifacts', 'attachments', 'memory']);
const query = z.string().trim().min(1).max(160);
const page = z.strictObject({
  q: query,
  tab_id: tabId.optional(),
  project_id: tabId.optional(),
  category: area.default('all'),
  cursor: z.string().max(16384).optional(),
});
const localPage = page.omit({ project_id: true, tab_id: true }).extend({
  category: z.enum(['all', 'dialogue', 'artifacts', 'attachments']).default('dialogue'),
});
const continuation = z.strictObject({
  filter: z.string(),
  before: z.number().int().positive(),
  project: z.number().int().nonnegative(),
  tab: tabId.optional(),
  page: historyCursor.optional(),
  directory: pathPart.optional(),
  offset: z.number().int().min(0).max(999999).optional(),
  skip: z.number().int().nonnegative().optional(),
});
const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64url');
function decode(value: string) {
  try {
    return JSON.parse(Buffer.from(value, 'base64url').toString()) as unknown;
  } catch {
    return null;
  }
}
const around = z.strictObject({
  tab_id: tabId,
  id: z.string().regex(/^(?:archive-\d+-)?[a-f0-9]{32}$/),
  native: z.string().min(1).max(2048).nullable(),
  cursor: historyCursor.optional(),
});
const fileAllowed = (actor: Actor) => !routeDenial('GET', '/api/files/artifacts', actor.userId, true);

export function registerAgentRetrieval(app: FastifyInstance, scope: (req: FastifyRequest) => Actor) {
  app.get('/memory/artifacts', async (req, reply) => {
    const parsed = z.strictObject({ tab_id: tabId, directory: pathPart.default(''), offset }).safeParse(req.query);
    if (!parsed.success || parsed.data.offset > 999999) return reply.code(400).send({ error: '交付物目录参数无效' });
    const actor = scope(req),
      input = parsed.data;
    const target = retrievalTarget(actor, input.tab_id);
    if (!target || !fileAllowed(actor)) return reply.code(404).send({ error: '找不到交付物目录' });
    const result = await listArtifacts(target.id, input.directory, input.offset, () => reply.raw.destroyed);
    if (!stillReadable(actor, target) || !fileAllowed(actor))
      return reply.code(404).send({ error: '找不到交付物目录' });
    return {
      ...result,
      tab_id: target.id,
      files: result.files.map((file) => ({ ...file, path: [input.directory, file.name].filter(Boolean).join('/') })),
    };
  });
  app.get('/memory/artifact', async (req, reply) => {
    const parsed = z
      .strictObject({
        tab_id: tabId,
        path: pathPart.min(1),
        offset,
        encoding: z.enum(['utf8', 'base64']).default('utf8'),
      })
      .safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: '交付物参数无效' });
    const actor = scope(req),
      input = parsed.data;
    const target = retrievalTarget(actor, input.tab_id);
    if (!target || !fileAllowed(actor)) return reply.code(404).send({ error: '找不到交付物' });
    const data = await readArtifact(target.id, input.path, input.offset, input.encoding);
    if (!data || !stillReadable(actor, target) || !fileAllowed(actor))
      return reply.code(404).send({ error: '找不到交付物' });
    return { ...data, tab_id: target.id };
  });
  app.get('/memory/file', async (req, reply) => {
    const input = z
      .strictObject({
        hit: z.string().max(16384),
        index: z
          .string()
          .regex(/^[0-7]$/)
          .transform(Number)
          .default(0),
        offset,
        encoding: z.enum(['utf8', 'base64']).default('base64'),
      })
      .safeParse(req.query);
    const hit = around.safeParse(input.success ? decode(input.data.hit) : null);
    if (!input.success || !hit.success) return reply.code(400).send({ error: '文件位置无效' });
    const actor = scope(req),
      { tab_id, id, native, cursor } = hit.data;
    const target = retrievalTarget(actor, tab_id);
    if (!target || !fileAllowed(actor)) return reply.code(404).send({ error: '找不到文件' });
    // Resolve only files actually associated with the authorized public message.
    const window = await contextWindow(target, true, { around: id, native, cursor }, presentConversationMessages, true);
    if (!window) return reply.code(409).send({ error: '对话已变化，请重新搜索' });
    const file = window.rows.find((row) => row.id === id)?.files?.[input.data.index];
    const data = file && (await readArtifact(tab_id, file.path, input.data.offset, input.data.encoding, file.store));
    if (!data || !stillReadable(actor, target) || !fileAllowed(actor))
      return reply.code(404).send({ error: '找不到文件' });
    return { ...data, tab_id, name: file.name, kind: file.kind };
  });
  app.get('/memory/context', async (req, reply) => {
    const input = z.strictObject({ hit: z.string().max(16384), q: query.optional() }).safeParse(req.query);
    const hit = around.safeParse(input.success ? decode(input.data.hit) : null);
    if (!input.success || !hit.success) return reply.code(400).send({ error: '命中位置无效' });
    const actor = scope(req),
      { tab_id, id, native, cursor } = hit.data;
    const target = retrievalTarget(actor, tab_id);
    if (!target) return reply.code(404).send({ error: '找不到对话' });
    const media = fileAllowed(actor);
    const result = await contextWindow(
      target,
      true,
      { around: id, native, cursor, query: input.data.q },
      presentConversationMessages,
      media,
    );
    if ((media && !fileAllowed(actor)) || !stillReadable(actor, target))
      return reply.code(404).send({ error: '找不到对话' });
    if (!result) return reply.code(409).send({ error: '对话已变化，请重新搜索' });
    return {
      tab_id,
      project_id: target.project_id,
      ...result,
      rows: result.rows.map((row) => ({
        ...row,
        ...(row.files?.length && { hit: encode({ ...hit.data, id: row.id }) }),
      })),
    };
  });
  app.get('/memory/find', (req, reply) => lookup(req, reply, true));
  app.get('/memory/global', (req, reply) => lookup(req, reply, false));
  async function lookup(req: FastifyRequest, reply: FastifyReply, local: boolean) {
    const actor = scope(req);
    const parsed = local ? localPage.safeParse(req.query) : page.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: '历史检索参数无效' });
    const { q, category, cursor } = parsed.data;
    const tab_id = local ? actor.source.id : 'tab_id' in parsed.data ? parsed.data.tab_id : undefined;
    const project_id = 'project_id' in parsed.data ? parsed.data.project_id : undefined;
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([actor.source.id, local, q, category, project_id]))
      .digest('base64url');
    const next = (data: object) => encode({ ...data, filter: fingerprint });
    const state = continuation.safeParse(
      cursor ? decode(cursor) : { filter: fingerprint, before: Number.MAX_SAFE_INTEGER, project: 0 },
    );
    if (!state.success || state.data.filter !== fingerprint || (cursor && state.data.tab !== tab_id))
      return reply.code(400).send({ error: '请沿用原检索范围与游标' });
    const mark = state.data;
    if (!local && !canRetrieve(actor)) return reply.code(403).send({ error: '当前会话无法读取个人历史' });
    const projects = local ? [] : [...userProjectIds(actor.userId)].sort();
    if (project_id && !projects.includes(project_id)) return reply.code(404).send({ error: '找不到项目' });
    const targets = tab_id
      ? [{ id: tab_id, position: 1 }]
      : (getDb()
          .prepare(
            `SELECT id,rowid position FROM sessions
      WHERE created_by_user_id=? AND mode='session' AND rowid<? AND (? IS NULL OR project_id=?) ORDER BY rowid DESC LIMIT 25`,
          )
          .all(actor.userId, mark.before, project_id ?? null, project_id ?? null) as {
          id: string;
          position: number;
        }[]);
    const filter = parseSearch(q),
      include = (kind: string) => category === 'all' || category === kind;
    const match = (text: string) => readingMatch(text, filter.terms, filter.quoted);
    const media = fileAllowed(actor);
    if (!media && (category === 'attachments' || category === 'artifacts'))
      return reply.code(403).send({ error: '无文件读取权限' });
    const files = include('artifacts') && media && !filter.role && filter.after === undefined;
    const attachments = category === 'attachments';
    const history = include('dialogue');
    const results: Record<string, unknown>[] = [];
    const scores = new Map<Record<string, unknown>, number>();
    const action = local ? 'find' : 'global';
    const present = sessionPresenter(actor.userId);
    const scanned: Session[] = [];
    const more: Record<string, unknown>[] = [];
    const started = Date.now();
    // Use the same order before slicing a dense page and when merging agents.
    const time = (value: unknown) => (typeof value === 'string' ? Date.parse(value) || 0 : 0);
    function compareHits(a: Record<string, unknown>, b: Record<string, unknown>) {
      return (scores.get(a) ?? 40) - (scores.get(b) ?? 40) || time(b.timestamp) - time(a.timestamp);
    }
    async function inspect(id: string, access?: ReturnType<typeof sessionToolAccessLookup>) {
      const target = ownedTarget(actor, id, access);
      if (!target || (project_id && target.project_id !== project_id)) return;
      scanned.push(target);
      const label = { tab_id: id, project_id: target.project_id, name: present(target).tab_name };
      if (!mark.page && !mark.skip && mark.directory === undefined) {
        if (!local && include('agents') && !filter.role && filter.after === undefined && match(label.name))
          results.push({ ...label, kind: 'agent' });
        if (
          !local &&
          include('memory') &&
          !filter.role &&
          filter.after === undefined &&
          target.private_knowledge_state === 'used'
        ) {
          const saved = workingMemory(id, actor.userId, target.project_id);
          const hit = saved && match(saved.notes);
          if (hit && saved)
            results.push({
              ...label,
              kind: 'working',
              text: saved.notes.slice(Math.max(0, hit.start - 48), hit.start + 180),
            });
        }
      }
      if (files && !mark.page && (!mark.skip || mark.directory !== undefined)) {
        const folders = [{ directory: mark.directory ?? '', offset: mark.offset ?? 0, skip: mark.skip ?? 0 }];
        const deferred = (directory: string, offset: number, skip = 0) =>
          more.push({
            tab_id: id,
            action,
            cursor: next({ before: 1, project: 0, tab: id, directory, offset, skip }),
          });
        let found = 0;
        // Bound both directory visits and the continuation list. A directory
        // listing can always be paged directly for unusually wide trees.
        for (let step = 0; step < 5 && folders.length && !reply.raw.destroyed; step++) {
          const { directory, offset, skip } = folders.shift()!;
          const list = await withHistoryRead(() =>
            listArtifacts(id, directory, offset, () => reply.raw.destroyed),
          ).catch(() => null);
          if (!list) {
            more.push({ tab_id: id, action: 'artifacts', directory, partial: '目录不可用' });
            continue;
          }
          const matches = list.files
            .map((file) => ({ path: [directory, file.name].filter(Boolean).join('/'), size: file.size }))
            .filter((file) => match(file.path));
          const end = skip + 6 - found;
          for (const file of matches.slice(skip, end)) {
            results.push({ ...label, kind: 'artifact', ...file });
            found++;
          }
          if (matches.length > end) {
            deferred(directory, offset, end);
            break;
          }
          if (list.next_offset) folders.push({ directory, offset: list.next_offset, skip: 0 });
          if (list.directories.length + folders.length > 12)
            more.push({ tab_id: id, action: 'artifacts', directory, offset, partial: '请分页查看子目录' });
          for (const sub of list.directories.slice(0, Math.max(0, 12 - folders.length)))
            folders.push({ directory: sub, offset: 0, skip: 0 });
          if (found === 6) break;
        }
        for (const item of folders) deferred(item.directory, item.offset);
      }
      if ((!history && !files && !attachments && category !== 'artifacts') || mark.directory !== undefined) return;
      const turns: TurnLookup = { global: !tab_id, native: [], pairs: new Map() };
      const limit = local ? 12 : 6;
      const native = nativeConversationId(target);
      // Native pages and prior sessions have independent cursors. Only steps
      // within a single source depend on the preceding result.
      async function scan(start?: SearchCursor) {
        let cursor = start;
        const archive = !!start?.archive;
        const matches: { row: SearchPage['rows'][number]; cursor?: SearchCursor }[] = [];
        const links: string[] = [];
        let unavailable = false;
        for (let step = 0; step < (local ? 20 : 8) && !reply.raw.destroyed; step++) {
          const page = await search(
            target!,
            true,
            { query: q, files, cursor },
            presentConversationMessages,
            media,
            turns,
          ).catch(() => undefined);
          if (!page) {
            more.push({ tab_id: id, partial: page === undefined ? '部分对话暂不可读' : '对话已变化，请重新检索' });
            unavailable = true;
            cursor = undefined;
            break;
          }
          if (page.partial) {
            more.push({ tab_id: id, action: 'search', mode: 'fulltext', partial: page.partial });
            unavailable = true;
          }
          for (const row of page.rows) {
            if (!history && !row.files?.some((file) => file.store === (attachments ? 'attachments' : 'artifacts')))
              continue;
            matches.push({ row, cursor });
          }
          links.push(...page.links);
          cursor = page.next?.archive === archive ? page.next : undefined;
          if (!cursor || (archive && matches.length >= limit) || Date.now() - started > 800) break;
        }
        return { matches, links, cursor, unavailable };
      }
      const pages = mark.page
        ? [await scan(mark.page)]
        : await Promise.all([scan(), scan({ native, archive: true, generation: null, fallback: true })]);
      const unavailable = !mark.page?.archive && pages[0].unavailable;
      const links = new Set(pages.flatMap((page) => page.links));
      const matches = pages.flatMap((page) => page.matches);
      // An in-place compaction can leave the same message in both sources.
      // Deduplicate by immutable message identity, never by similar text.
      const source = turns.currentSource;
      const duplicates = new Set<string>();
      if (source !== undefined)
        for (const { row } of matches)
          if (!row.id.startsWith('archive-')) duplicates.add('archive-' + archiveMessageId(source, row.id));
      const chronological = turns.native.reverse();
      const positions = new Map(chronological.map((row, i) => [row.id, i]));
      const ranked = matches
        .filter(({ row }) => !duplicates.has(row.id))
        .map(({ row, cursor }) => {
          const at = positions.get(row.id);
          const turn =
            at === undefined
              ? turns.pairs.get(row.id)
              : turnAt(chronological, at, (r) => ({ id: r.id, cursor: r.cursor, read: async () => r.text }));
          const score = weightedRank(row.match, row.kind === 'progress' ? 0 : 1);
          return { row, cursor, turn, score };
        })
        .sort((a, b) => a.score - b.score || time(b.row.timestamp) - time(a.row.timestamp));
      const seen = new Set<string>();
      const unique = ranked.filter(({ row, turn }) => {
        const identity = turn?.question?.id ?? turn?.answer?.id ?? row.id;
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
      });
      const skip = mark.skip ?? 0;
      async function excerpt(part?: TurnPart, user = false) {
        if (!part) return null;
        const raw = await part.read();
        const text = user ? searchInput(raw) : raw;
        return {
          text: text.slice(0, 600),
          truncated: text.length > 600,
          hit: encode({ tab_id: id, id: part.id, native, cursor: part.cursor }),
          ...(part.id.startsWith('archive-') && { message_id: part.id.slice(8) }),
        };
      }
      for (const { row, cursor, turn, score } of unique.slice(skip, skip + limit)) {
        const item = {
          ...label,
          kind: unavailable && cursor?.archive ? 'archive' : row.kind,
          role: row.kind === 'user' ? 'user' : 'assistant',
          phase: row.kind,
          text: row.text,
          timestamp: row.timestamp,
          ...(row.files?.length && { files: row.files }),
          ...(row.id.startsWith('archive-') && { message_id: row.id.slice(8) }),
          hit: encode({ tab_id: id, id: row.id, native, cursor }),
          ...(turn && { turn: { question: await excerpt(turn.question, true), answer: await excerpt(turn.answer) } }),
        };
        scores.set(item, score);
        results.push(item);
      }
      for (const path of [...links].slice(Math.max(0, skip - unique.length), Math.max(0, skip + limit - unique.length)))
        results.push({ ...label, kind: 'link', path });
      const within = skip + limit < unique.length + links.size;
      if (within)
        more.push({
          tab_id: id,
          action,
          cursor: next({ before: 1, project: 0, tab: id, page: mark.page, skip: skip + limit }),
        });
      else
        for (const { cursor } of pages)
          if (cursor) more.push({ tab_id: id, action, cursor: next({ before: 1, project: 0, tab: id, page: cursor }) });
    }
    const group = targets.slice(0, 24);
    const access = group.length > 1 ? sessionToolAccessLookup(group.map((t) => t.id)) : undefined;
    const reports = await Promise.allSettled(group.map((t) => inspect(t.id, access)));
    reports.forEach((result, i) => {
      if (result.status === 'rejected' && scanned.some((s) => s.id === group[i].id))
        more.push({ tab_id: group[i].id, partial: '检索未完成' });
    });
    const before = group.at(-1)?.position ?? mark.before;
    const position = group.length;
    if (tab_id && !scanned.length) return reply.code(404).send({ error: '找不到 agent' });
    const scopes =
      tab_id || !include('memory') || filter.role || filter.after !== undefined
        ? []
        : project_id
          ? [project_id]
          : [undefined, ...projects];
    const end = Math.min(scopes.length, mark.project + 6);
    const searched = scopes.slice(mark.project, end);
    for (const project of searched) {
      const data = await searchTabKnowledge(
        project,
        { kind: 'memory', q, limit: 4, projectOnly: !!project },
        actor.userId,
        actor.source.id,
      );
      for (const item of data.items) results.push({ ...item, project_id: project });
      if (data.next_offset || data.body_search_limited)
        more.push({
          action: 'memory.search',
          project_id: project,
          offset: data.next_offset,
          partial: data.body_search_limited,
        });
    }
    // Never reuse the authorization snapshot across asynchronous reads.
    const recheck = scanned.length > 1 ? sessionToolAccessLookup(scanned.map((s) => s.id)) : undefined;
    const current = local ? new Set<string>() : userProjectIds(actor.userId);
    if (
      (local ? !stillReadable(actor, actor.source) : !canRetrieve(actor)) ||
      (media && !fileAllowed(actor)) ||
      scanned.some((s) => {
        const now = ownedTarget(actor, s.id, recheck);
        return !now || sessionReadBinding(now) !== sessionReadBinding(s);
      }) ||
      searched.some((id) => id && !current.has(id))
    )
      return reply.code(403).send({ error: '检索期间权限或会话已变化，请重新查询' });
    if (!local && (results.length || more.length) && !claimPrivateKnowledgeTab(actor.source.id, actor.userId))
      return reply.code(403).send({ error: '会话权限已变化' });
    const order = new Map(targets.map((target, index) => [target.id, index]));
    const compare = (a: Record<string, unknown>, b: Record<string, unknown>) =>
      (order.get(String(a.tab_id)) ?? -1) - (order.get(String(b.tab_id)) ?? -1);
    results.sort((a, b) => compareHits(a, b) || compare(a, b));
    more.sort(compare);
    const hasNext = !tab_id && (position < targets.length || end < scopes.length);
    return {
      complete: !hasNext && !more.length,
      results,
      more,
      scanned: scanned.length,
      next_cursor: hasNext ? next({ before, project: end }) : null,
    };
  }
}

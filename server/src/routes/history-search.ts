import { excludesSearch, rememberSearchText } from '../services/history-filter.js';
import { agentForSession } from '../services/agents/index.js';
import { sessionAgentId } from '../services/agents/registry.js';
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  managedTabTransport,
  requestSessionUser,
  userCanUseSessionTool,
  userCanReadArchivedOwnedSession,
} from '../auth.js';
import { getSession, type Session } from '../services/session-manager.js';
import { sessionAgentContext, sessionWorkspacePath } from '../services/agents/session.js';
import { nativeConversationId, sessionReadBinding } from '../services/session-identity.js';
import { sessionRecordArchiveState, sessionRecordDeletionState } from '../services/session-record-deletion.js';
import { readConversation, type ConversationMessage } from '../services/conversation-reader.js';
import { withHistoryRead } from '../services/history-read-limit.js';
import { stat } from 'node:fs/promises';
import { nativeConversationFile } from '../services/prompt-context.js';
import { searchDocuments, nativeSearchPage, searchPrepared } from '../services/history-index.js';
import { archiveWindow, searchPrevious, warmTabHistory } from '../services/tab-conversation-memory.js';
import { parseSearch, plain, readingMatch, type SearchPage, type SearchRow } from '../shared/history-search.js';
import { searchInput } from '../shared/history-search.js';
import { automaticConversationContext } from '../shared/conversation-context.js';
import type { TurnLookup } from '../services/history-turns.js';
import { messageFiles } from '../services/agent-artifacts.js';
import { tabArtifactDirectory } from '../services/tab-storage.js';

const binding = z.string().min(1).max(2048).nullable();
export const historyCursor = z.strictObject({
  native: binding,
  generation: binding,
  archive: z.boolean(),
  fallback: z.boolean().optional(),
  before: z
    .string()
    .regex(/^(?:\d+-)?[a-f0-9]{32}$/)
    .optional(),
});
const request = z.union([
  z.strictObject({
    query: z.string().trim().min(1).max(160),
    cursor: historyCursor.optional(),
    files: z.boolean().optional(),
  }),
  z.strictObject({
    around: z.string().regex(/^(?:archive-\d+-)?[a-f0-9]{32}$/),
    native: binding,
    query: z.string().max(160).optional(),
    cursor: historyCursor.optional(),
  }),
]);
function browser(req: FastifyRequest) {
  return (
    !req.headers.authorization &&
    !req.apiKeyGrants &&
    !managedTabTransport(req) &&
    !!req.user &&
    requestSessionUser(req)?.id === req.user.id
  );
}
function accessible(user: string, id: string) {
  const session = getSession(id);
  if (!session || session.mode !== 'session' || sessionRecordDeletionState(id) === 'pending') return;
  const direct = userCanUseSessionTool(user, id, sessionAgentId(session), 'session');
  if (!direct && !userCanReadArchivedOwnedSession(user, id)) return;
  return { session, archive: direct && session.created_by_user_id === user };
}
// Browser search retains public attachment labels. Agent callers pass false when file access is denied.
function publicRow(m: ConversationMessage, mediaTab?: string | false): SearchRow | undefined {
  if (
    m.queued ||
    m.presentation ||
    m.phase === 'error' ||
    m.input_source?.kind === 'channel_report' ||
    automaticConversationContext(m.text)
  )
    return;
  let text = m.text;
  if (m.role === 'user') {
    text = searchInput(text.replace(/\n\n<agentmanager_attachments>[\s\S]*?<\/agentmanager_attachments>$/, ''));
    if (!text && mediaTab !== false) text = m.attachments?.map((a) => a.name).join('、') ?? '';
  } else if (m.content_blocks?.length)
    text = m.content_blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
  const files = mediaTab && messageFiles(mediaTab, m);
  if (!text.trim() && files) text = files.map((item) => item.name).join('、');
  if (!text.trim()) return;
  return {
    id: m.id,
    turnKey: m.turn_id,
    ...(files && files.length && { files }),
    text,
    timestamp: m.timestamp,
    kind: m.role === 'user' ? 'user' : m.phase === 'commentary' ? 'progress' : 'final',
  };
}
type Present = (id: string, native: string | null, messages: ConversationMessage[]) => ConversationMessage[];
type SearchRequest = Extract<z.infer<typeof request>, { query: string }>;
type AroundRequest = Extract<z.infer<typeof request>, { around: string }>;
export async function search(
  session: Session,
  archive: boolean,
  body: SearchRequest,
  present: Present,
  media?: boolean,
  turns?: TurnLookup,
): Promise<SearchPage | null> {
  const id = session.id,
    native = nativeConversationId(session);
  const { cursor, files } = body;
  if (cursor && cursor.native !== native) return null;
  const query = parseSearch(body.query);
  const artifacts = media === undefined && sessionWorkspacePath(session) ? tabArtifactDirectory(id) : undefined;
  if (cursor?.archive) {
    if (!archive) return null;
    const page = await searchPrevious(
      sessionAgentContext(session),
      query,
      cursor.before,
      files,
      media,
      cursor.fallback,
      turns,
    );
    if (!page) return null;
    const state = sessionRecordArchiveState(id);
    return {
      ...page,
      native,
      artifacts,
      next: page.before ? { ...cursor, before: page.before } : null,
      partial: state === 'failed' ? '部分归档暂不可用' : state === 'pending' ? '历史归档中' : undefined,
    };
  }
  const page = await nativePage(
    session,
    present,
    cursor,
    media,
    turns?.global && !files && !cursor ? query : undefined,
  );
  if (!page) return null;
  const { generation, hasMore, before, partial, prepared } = page;
  if (turns) for (const row of page.rows) turns.native.push({ ...row, text: row.text.slice(0, 601), cursor });
  const docs = prepared
    ? []
    : page.rows.map((row) => ({
        ...row,
        key: 'native:' + row.id + ':' + createHash('sha256').update(row.text).digest('hex'),
        read: async () => row.text,
      }));
  const hits = prepared
    ? await searchPrepared(prepared, query, !!files, !!media)
    : docs.length
      ? await searchDocuments(id, docs, query, files)
      : { rows: [], links: [] };
  return {
    ...hits,
    native,
    artifacts,
    partial,
    next: hasMore
      ? { native, generation, archive: false, before }
      : archive && native
        ? { native, generation, archive: true }
        : null,
  };
}
async function nativePage(
  session: Session,
  present: Present,
  cursor?: SearchRequest['cursor'],
  media?: boolean,
  filter?: ReturnType<typeof parseSearch>,
) {
  const id = session.id,
    native = nativeConversationId(session);
  if (cursor && (cursor.archive || cursor.native !== native)) return null;
  const source = { ...session, cli_type: sessionAgentId(session), project_path: sessionWorkspacePath(session) };
  // Channel receipts can change independently of the native file.
  const history = agentForSession(session).history;
  const file = session.project_id && history.file ? await nativeConversationFile(source).catch(() => null) : null;
  const revision = async () => {
    if (!session.project_id) return;
    const value = file
      ? await stat(file.path, { bigint: true })
          .then((s) => `${file.path}:${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}`)
          .catch(() => undefined)
      : await history.searchRevision?.(sessionAgentContext(session)).catch(() => undefined);
    return value && JSON.stringify([media, sessionReadBinding(session), value]);
  };
  const stamp = await revision();
  let page = stamp ? nativeSearchPage(id, stamp, cursor?.before) : undefined;
  let partial: string | undefined;
  const key = id + '\0native';
  if (!page && stamp && filter && (await excludesSearch(key, stamp, filter)))
    return { rows: [], before: undefined, hasMore: false, generation: null, partial, prepared: [] };
  if (!page) {
    const data = await withHistoryRead(() =>
      readConversation(source, {
        before: cursor?.before,
        limit: 80,
        plainText: true,
        ...(media && { includeGeneratedImages: true }),
      }),
    );
    if (cursor && data.reset) return null;
    if (!data.available && native) partial = '部分原生记录暂不可读';
    const rows = present(id, native, data.messages)
      .flatMap((m) => publicRow(m, media && id) ?? [])
      .reverse();
    page = { rows, before: data.messages[0]?.id, hasMore: data.has_more, generation: data.generation ?? null };
    if (data.available && stamp && stamp === (await revision())) {
      page = nativeSearchPage(id, stamp, cursor?.before, page) ?? page;
      if (filter && !page.hasMore && page.prepared)
        rememberSearchText(
          key,
          stamp,
          page.prepared.map((item) => (item.names ? item.visible + ' ' + item.names : item.visible)),
        );
    }
  }
  const { generation, hasMore, before } = page;
  if ((cursor && generation !== cursor.generation) || (hasMore && (!before || before === cursor?.before))) return null;
  return { ...page, partial };
}

// Opened tabs get priority. Coalesce double opens and yield between native
// pages so speculative reads cannot monopolize the foreground request loop.
const warming = new Set<string>();
export function warmConversationSearch(session: Session, present: Present) {
  const key = sessionReadBinding(session);
  if (warming.has(key) || warming.size >= 2) return;
  warming.add(key);
  setImmediate(async () => {
    try {
      await warmTabHistory(session.id);
      const history = agentForSession(session).history;
      if (!session.project_id || (!history.file && !history.searchRevision)) return;
      let cursor: SearchRequest['cursor'];
      for (let n = 0; n < 8; n++) {
        const current = getSession(session.id);
        if (!current || sessionReadBinding(current) !== key) break;
        const page = await nativePage(session, present, cursor, true);
        if (!page?.hasMore || !page.before || page.partial) break;
        cursor = {
          native: nativeConversationId(session),
          generation: page.generation,
          archive: false,
          before: page.before,
        };
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } catch {
      /* A foreground search can still read the authoritative sources. */
    } finally {
      warming.delete(key);
    }
  }).unref();
}

export async function contextWindow(
  session: Session,
  archive: boolean,
  body: AroundRequest,
  present: Present,
  media?: boolean,
) {
  if (body.native !== nativeConversationId(session) || (!body.native && !body.around.startsWith('archive-')))
    return null;
  let rows: SearchRow[] | null;
  if (body.around.startsWith('archive-')) {
    if (!archive) return null;
    rows = await archiveWindow(sessionAgentContext(session), body.around.slice(8), media);
  } else {
    const page = await nativePage(session, present, body.cursor, media);
    if (!page) return null;
    const at = page.rows.findIndex((row) => row.id === body.around);
    if (at < 0) return null;
    rows = page.rows.slice(Math.max(0, at - 4), at + 5).reverse();
  }
  if (!rows) return null;
  const query = parseSearch(body.query ?? '');
  return {
    rows: rows.map(({ turnKey: _, ...row }) => {
      const visible = row.kind === 'user' ? searchInput(row.text) : row.text;
      let text = visible;
      let hit = row.id === body.around ? readingMatch(text, query.terms, query.quoted) : null;
      // A phrase can span Markdown delimiters removed in the indexed preview.
      if (!hit && row.id === body.around) {
        text = plain(visible);
        hit = readingMatch(text, query.terms, query.quoted);
      }
      const start = Math.min(Math.max(0, text.length - 16000), Math.max(0, (hit?.start ?? 0) - 4000));
      return {
        ...row,
        text: (start ? '…' : '') + text.slice(start, start + 16000) + (text.length > start + 16000 ? '…' : ''),
      };
    }),
  };
}

// Coalesce sparse pages while keeping time, response size and continuation
// bounded. Preserve the input cursor of every deep native hit for direct reads.
async function searchBatch(
  session: Session,
  archive: boolean,
  body: SearchRequest,
  present: Present,
  closed: () => boolean,
) {
  const start = Date.now();
  let cursor = body.cursor;
  const result: SearchPage = { rows: [], links: [], native: nativeConversationId(session), next: null };
  for (let step = 0; step < 8 && !closed(); step++) {
    const page = await search(session, archive, { ...body, cursor }, present);
    if (!page) return null;
    for (const row of page.rows) result.rows.push(cursor ? { ...row, cursor } : row);
    result.links.push(...page.links);
    result.partial ??= page.partial;
    result.next = page.next;
    result.artifacts = page.artifacts;
    if (
      !page.next ||
      page.next.archive !== !!cursor?.archive ||
      result.rows.length >= 40 ||
      result.links.length >= 50 ||
      Date.now() - start >= 60
    )
      break;
    cursor = page.next;
  }
  return result;
}
export function registerHistorySearch(app: FastifyInstance, present: Present) {
  app.post<{ Params: { id: string } }>('/sessions/:id/conversation/search', async (req, reply) => {
    if (!browser(req)) return reply.code(403).send({ error: '需要网页登录' });
    const id = req.params.id,
      user = req.user!.id;
    const input = request.safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: '无效的对话搜索参数' });
    const access = accessible(user, id);
    if (!access) return reply.code(404).send({ error: '找不到对话' });
    const { session, archive } = access;
    const body = input.data;
    const result =
      'around' in body
        ? await contextWindow(session, archive, body, present)
        : await searchBatch(session, archive, body, present, () => reply.raw.destroyed);
    const current = accessible(user, id);
    if (
      !browser(req) ||
      !current ||
      current.archive !== archive ||
      sessionReadBinding(session) !== sessionReadBinding(current.session)
    )
      return reply.code(404).send({ error: '找不到对话' });
    if (!result) return reply.code(409).send({ error: '对话已变化，请重新搜索' });
    return reply.header('Cache-Control', 'private, no-store').send(result);
  });
}

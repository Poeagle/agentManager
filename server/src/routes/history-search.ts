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
import { stat } from 'node:fs/promises';
import { nativeConversationFile } from '../services/prompt-context.js';
import { searchDocuments, nativeSearchPage } from '../services/history-index.js';
import { archiveWindow, searchPrevious } from '../services/tab-conversation-memory.js';
import { historyAccess } from '../services/history-access.js';
import { parseSearch, plain, readingMatch, type SearchPage, type SearchRow } from '../shared/history-search.js';
import { searchInput } from '../shared/history-search.js';
import { automaticConversationContext } from '../shared/conversation-context.js';
import { tabArtifactDirectory } from '../services/tab-storage.js';

const binding = z.string().min(1).max(2048).nullable();
const cursor = z.strictObject({
  native: binding,
  generation: binding,
  archive: z.boolean(),
  before: z
    .string()
    .regex(/^(?:\d+-)?[a-f0-9]{32}$/)
    .optional(),
});
const request = z.union([
  z.strictObject({
    query: z.string().trim().min(1).max(160),
    cursor: cursor.optional(),
    files: z.boolean().optional(),
  }),
  z.strictObject({
    around: z.string().regex(/^(?:archive-\d+-)?[a-f0-9]{32}$/),
    native: binding,
    query: z.string().max(160).optional(),
    cursor: cursor.optional(),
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
  const direct = userCanUseSessionTool(user, id, session.agent_id || session.cli_type || 'claude', 'session');
  if (!direct && !userCanReadArchivedOwnedSession(user, id)) return;
  return { session, archive: direct && session.created_by_user_id === user };
}
function publicRow(m: ConversationMessage): SearchRow | undefined {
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
    if (!text) text = m.attachments?.map((a) => a.name).join('、') ?? '';
  } else if (m.content_blocks?.length)
    text = m.content_blocks.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
  if (!text.trim()) return;
  return {
    id: m.id,
    text,
    timestamp: m.timestamp,
    kind: m.role === 'user' ? 'user' : m.phase === 'commentary' ? 'progress' : 'final',
  };
}
type Present = (id: string, native: string | null, messages: ConversationMessage[]) => ConversationMessage[];
type SearchRequest = Extract<z.infer<typeof request>, { query: string }>;
type AroundRequest = Extract<z.infer<typeof request>, { around: string }>;
async function search(
  session: Session,
  archive: boolean,
  body: SearchRequest,
  present: Present,
): Promise<SearchPage | null> {
  const id = session.id,
    native = nativeConversationId(session);
  const { cursor, files } = body;
  if (cursor && cursor.native !== native) return null;
  const query = parseSearch(body.query);
  const artifacts = sessionWorkspacePath(session) ? tabArtifactDirectory(id) : undefined;
  if (cursor?.archive) {
    if (!archive || !native) return null;
    const page = await searchPrevious(sessionAgentContext(session), query, cursor.before, files);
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
  const page = await nativePage(session, present, cursor);
  if (!page) return null;
  const { generation, hasMore, before, partial } = page;
  const docs = page.rows.map((row) => ({
    ...row,
    key: 'native:' + row.id + ':' + createHash('sha256').update(row.text).digest('hex'),
    read: async () => row.text,
  }));
  const hits = await searchDocuments(id, docs, query, files);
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
async function nativePage(session: Session, present: Present, cursor?: SearchRequest['cursor']) {
  const id = session.id,
    native = nativeConversationId(session);
  if (cursor && (cursor.archive || cursor.native !== native)) return null;
  const source = { ...session, cli_type: session.cli_type || 'claude', project_path: sessionWorkspacePath(session) };
  // Channel receipts can change independently of the native file.
  const file = session.project_id ? await nativeConversationFile(source).catch(() => null) : null;
  const revision = async () =>
    file
      ? stat(file.path, { bigint: true })
          .then((s) =>
            JSON.stringify([sessionReadBinding(session), file.path, String(s.ino), String(s.size), String(s.ctimeNs)]),
          )
          .catch(() => undefined)
      : undefined;
  const stamp = await revision();
  let page = stamp ? nativeSearchPage(id, stamp, cursor?.before) : undefined;
  let partial: string | undefined;
  if (!page) {
    const data = await readConversation(source, { before: cursor?.before, limit: 80, plainText: true });
    if (cursor && data.reset) return null;
    if (!data.available && native) partial = '部分原生记录暂不可读';
    const rows = present(id, native, data.messages)
      .flatMap((m) => publicRow(m) ?? [])
      .reverse();
    page = { rows, before: data.messages[0]?.id, hasMore: data.has_more, generation: data.generation ?? null };
    if (data.available && stamp && stamp === (await revision())) nativeSearchPage(id, stamp, cursor?.before, page);
  }
  const { generation, hasMore, before } = page;
  if ((cursor && generation !== cursor.generation) || (hasMore && (!before || before === cursor?.before))) return null;
  return { ...page, partial };
}

async function contextWindow(session: Session, archive: boolean, body: AroundRequest, present: Present) {
  if (!body.native || body.native !== nativeConversationId(session)) return null;
  let rows: SearchRow[] | null;
  if (body.around.startsWith('archive-')) {
    if (!archive) return null;
    rows = await archiveWindow(sessionAgentContext(session), body.around.slice(8));
  } else {
    const page = await nativePage(session, present, body.cursor);
    if (!page) return null;
    const at = page.rows.findIndex((row) => row.id === body.around);
    if (at < 0) return null;
    rows = page.rows.slice(Math.max(0, at - 4), at + 5).reverse();
  }
  if (!rows) return null;
  const query = parseSearch(body.query ?? '');
  return {
    rows: rows.map((row) => {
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
  app.post<{ Params: { id: string } }>('/sessions/:id/conversation/history-access', async (req, reply) => {
    if (!browser(req)) return reply.code(403).send({ error: '需要网页登录' });
    const input = z
      .strictObject({ target_tab_id: z.string().regex(/^[\w-]{1,100}$/), action: z.enum(['grant', 'revoke', 'check']) })
      .safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: '无效的授权参数' });
    const expires = historyAccess(req.user!.id, req.params.id, input.data.target_tab_id, input.data.action);
    if (expires === undefined)
      return reply.code(403).send({ error: '仅可为本人未共享的项目 agent 授权，目标须为本人可读的项目 agent' });
    return reply.header('Cache-Control', 'private, no-store').send({ expires });
  });
}

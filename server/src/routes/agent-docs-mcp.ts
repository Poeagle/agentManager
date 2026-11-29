import type { FastifyInstance } from 'fastify';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { agentDocsApiPath } from '../services/agent-docs-mcp.js';

const id = z.string().regex(/^[\w-]{1,100}$/);
const itemId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const messageId = z.string().regex(/^[1-9]\d{0,9}-[a-f0-9]{32}$/);
const query = z.string().trim().min(1).max(160);
const page = z.string().regex(/^\d{1,16}$/);
const scope = z.enum(['project', 'platform']);
const revision = z.number().int().min(1).max(999999999);
const metadata = {
  query: query.optional(),
  scope: scope.optional().describe('Defaults to project for reads and writes. Search without a scope includes project and platform.'),
  limit: z.number().int().min(1).max(50).optional(),
  item_id: itemId.optional(),
  revision: revision.optional().describe('Version to read or restore.'),
  history: z.boolean().optional().describe('Include the version list when reading. Requires write permission in the scope.'),
  request_id: id.optional().describe('Required for writes. Reuse the same ID and arguments to retry an uncertain write.'),
  base_revision: z.number().int().min(0).max(999999999).optional().describe('Current version for update, delete or restore. Create starts at zero.'),
  reason: z.string().trim().min(1).max(600).optional().describe('Required for writes. Explain what changed and the evidence.'),
  message_id: messageId.optional().describe('Optional evidence from this tab’s archived conversation.'),
  title: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().min(1).max(300).optional(),
  keywords: z.array(z.string().trim().min(1).max(80)).max(12).optional(),
  content: z.string().trim().min(1).max(48 * 1024).optional().describe('Full replacement content for create or update.'),
};
const memory = z.strictObject({
  action: z.enum(['search', 'read', 'add', 'update', 'delete', 'restore']),
  ...metadata,
  startup: z.boolean().optional().describe('Include this short memory in the next conversation’s startup context.'),
});
const skill = z.strictObject({
  action: z.enum(['list', 'search', 'read', 'create', 'update', 'delete', 'restore']),
  ...metadata,
  source: z.enum(['builtin', 'personal', 'project', 'platform']).optional().describe('Use with read and skill_id for a file in the tab’s Skill catalog.'),
  skill_id: z.string().regex(/^[\w-][\w.-]{0,99}$/).optional(),
  file: z.string().min(1).max(1024).optional().describe('Relative Skill file such as SKILL.md. Omit for the list of files.'),
});
const history = z.strictObject({
  action: z.enum(['search', 'read']),
  query: query.optional(),
  regex: z.string().min(1).max(160).optional().describe('Use instead of a literal query.'),
  from: z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional(),
  to: z.union([z.iso.date(), z.iso.datetime({ offset: true })]).optional(),
  from_entry: z.number().int().min(1).max(999999999).optional(),
  to_entry: z.number().int().min(1).max(999999999).optional(),
  before: messageId.optional().describe('Pass next_before from the previous page.'),
  limit: z.number().int().min(1).max(20).optional(),
  message_id: messageId.optional().describe('Required for read. Use the ID returned by search.'),
  offset: z.number().int().min(0).max(999999999).optional().describe('Pass next_offset from a partial message read.'),
});
const agents = z.strictObject({
  action: z.enum(['whoami', 'list', 'read', 'execution_options', 'controls', 'update_controls', 'create',
    'send', 'reply', 'inbox', 'read_message', 'stop', 'close', 'operation', 'open_batch', 'read_batch', 'seal_batch']),
  request_id: id.optional().describe('Required for writes and operation lookup. Keep it stable on retry.'),
  cursor: page.optional(),
  children: z.boolean().optional(),
  include_ended: z.boolean().optional(),
  tab_id: id.optional(),
  agent_id: id.optional(),
  include_quota: z.boolean().optional(),
  execution: z.strictObject({
    agent_id: id.optional(), environment_id: z.string().min(1).max(160).optional(),
    model_id: z.string().min(1).max(160).optional(),
    reasoning_effort: z.string().min(1).max(50).optional(),
    service_tier: z.string().min(1).max(50).optional(),
  }).optional().describe('Optional at creation. For update_controls, set model_id, reasoning_effort or service_tier.'),
  name: z.string().trim().min(1).max(120).optional(),
  initial_message: z.string().trim().min(1).max(48 * 1024).optional(),
  target_tab_ids: z.array(id).min(1).max(8).optional().describe('Use with send to dispatch or reuse existing tabs.'),
  reply_to: id.optional().describe('For reply, use the original handoff message ID.'),
  intent: z.enum(['task', 'progress', 'result', 'note', 'blocker']).optional(),
  text: z.string().trim().min(1).max(48 * 1024).optional(),
  after_current_turn: z.boolean().optional(),
  retain_child_tab_ids: z.array(id).max(500).optional(),
  message_id: id.optional(),
  native_id: z.string().min(1).max(2048).optional().describe('For stop, use the native conversation ID from the blocker.'),
  turn_id: z.string().min(1).max(512).optional(),
  reviewed_result_id: id.optional().describe('For close, the result already reviewed by the parent.'),
  batch_id: id.optional(),
  timeout_seconds: z.number().int().min(1).optional(),
});

type Fields = Record<string, unknown>;
type Query = Record<string, string | number | boolean | undefined>;
type TabApi = (method: 'GET' | 'POST', path: string, query?: Query, body?: Fields) => Promise<CallToolResult>;

function toolResult(data: Fields, isError = false): CallToolResult {
  return { structuredContent: data, content: [{ type: 'text', text: JSON.stringify(data) }], ...(isError && { isError }) };
}

function invalid(error: string) {
  return toolResult({ status_code: 400, error }, true);
}

/** Dispatch only fixed tab routes with the original credential, so every action goes through its usual authorization. */
function tabApi(app: FastifyInstance, authorization: string): TabApi {
  return async (method, path, query, body) => {
    const entries = Object.entries(query ?? {}).flatMap(([key, value]) => value === undefined ? [] : [[key, String(value)]]);
    const response = await app.inject({ method, url: path, query: Object.fromEntries(entries), headers: { authorization },
      ...(body && { payload: body }) });
    if (response.statusCode >= 500) return toolResult({ status_code: response.statusCode,
      error: '平台操作未确认。协作写操作请用原 request_id 查询回执。' }, true);
    const data = response.json<Fields>();
    return response.statusCode >= 400 ? toolResult({ ...data, status_code: response.statusCode }, true) : toolResult(data);
  };
}

function knowledgeAction(call: TabApi, kind: 'memory' | 'skill', input: z.infer<typeof memory> | z.infer<typeof skill>) {
  const { action, item_id, request_id, base_revision, revision, reason, message_id, title, description, content, keywords } = input;
  const root = `${agentDocsApiPath}/knowledge`;
  const selectedScope = input.scope ?? 'project';
  if (action === 'search') return call('GET', root, { kind, scope: input.scope, q: input.query, limit: input.limit });
  if (!item_id) return invalid('需要 item_id');
  if (action === 'read') return call('GET', `${root}/${selectedScope}/${kind}/${item_id}`, {
    revision, history: input.history ? 1 : undefined,
  });
  const path = `${root}/${selectedScope}/revisions`;
  const creating = action === 'add' || action === 'create';
  if (creating ? (base_revision ?? 0) !== 0 : !base_revision) {
    return invalid(creating ? '新建条目的 base_revision 必须为 0' : '需要当前条目的 base_revision');
  }
  const base = { request_id, item_id, kind, base_revision: base_revision ?? 0, reason, message_id };
  if (action === 'delete') return call('POST', path, undefined, { ...base, operation: 'archive' });
  if (action === 'restore') return call('POST', path, undefined, { ...base, operation: 'restore', revision });
  return call('POST', path, undefined, {
    ...base, operation: 'write', title, description, content, keywords, ...('startup' in input && { startup: input.startup }),
  });
}

function skillAction(call: TabApi, input: z.infer<typeof skill>) {
  if (input.action === 'list') return call('GET', '/api/skills/tab');
  if (input.action === 'read' && input.source) {
    if (!input.skill_id) return invalid('从 Skill 清单读取需要 skill_id');
    return call('GET', `/api/skills/tab/${input.source}/${encodeURIComponent(input.skill_id)}`, { file: input.file });
  }
  if (input.source || input.skill_id || input.file) return invalid('source、skill_id 和 file 只用于从 Skill 清单读取文件');
  return knowledgeAction(call, 'skill', input);
}

function historyAction(call: TabApi, input: z.infer<typeof history>) {
  const { action, query, message_id, offset, regex, before, limit, from, to, from_entry, to_entry } = input;
  const path = `${agentDocsApiPath}/memory`;
  if (action === 'search') return call('GET', path, { q: query, regex, before, limit, from, to, from_entry, to_entry });
  if (!message_id) return invalid('需要 message_id');
  return call('GET', `${path}/${message_id}`, { offset });
}

function agentsAction(call: TabApi, input: z.infer<typeof agents>) {
  const root = agentDocsApiPath;
  const { action, request_id, batch_id, tab_id, retain_child_tab_ids, execution, cursor } = input;
  const read = (path: string, query?: Query) => call('GET', root + path, query);
  const write = (path: string, fields: Fields = {}) => call('POST', root + path, undefined, { request_id, ...fields });
  switch (action) {
    case 'whoami': return read('/capabilities');
    case 'list': return read('/tabs', { cursor, children: input.children, include_ended: input.include_ended });
    case 'read': return tab_id ? read(`/tabs/${tab_id}`) : invalid('需要 tab_id');
    case 'execution_options': return read('/execution-options', { agent_id: input.agent_id, include_quota: input.include_quota });
    case 'controls': return tab_id ? read(`/tabs/${tab_id}/controls`) : invalid('需要 tab_id');
    case 'update_controls': return tab_id ? write(`/tabs/${tab_id}/controls`, { execution }) : invalid('需要 tab_id');
    case 'create': return write('/tabs', { name: input.name, initial_message: input.initial_message, execution, batch_id, retain_child_tab_ids });
    case 'send':
      if (input.reply_to || !input.target_tab_ids) return invalid('派工需要 target_tab_ids，回传请用 reply');
      return write('/messages', { target_tab_ids: input.target_tab_ids, text: input.text, intent: input.intent, batch_id,
        after_current_turn: input.after_current_turn, retain_child_tab_ids });
    case 'reply':
      if (!input.reply_to || input.target_tab_ids) return invalid('回传需要原始 reply_to');
      return write('/messages', { reply_to: input.reply_to, text: input.text, intent: input.intent });
    case 'inbox': return read('/inbox', { cursor });
    case 'read_message': return input.message_id ? read(`/inbox/${input.message_id}`) : invalid('需要 message_id');
    case 'stop': return tab_id ? write(`/tabs/${tab_id}/stop`, { native_id: input.native_id, turn_id: input.turn_id }) : invalid('需要 tab_id');
    case 'close': return tab_id ? write(`/tabs/${tab_id}/delete`, { reviewed_result_id: input.reviewed_result_id }) : invalid('需要 tab_id');
    case 'operation': return request_id ? read(`/operations/${request_id}`) : invalid('需要 request_id');
    case 'open_batch': return write('/batches', { timeout_seconds: input.timeout_seconds });
    case 'read_batch': return batch_id ? read(`/batches/${batch_id}`) : invalid('需要 batch_id');
    case 'seal_batch': return batch_id ? write(`/batches/${batch_id}/seal`) : invalid('需要 batch_id');
  }
}

function registerTools(server: McpServer, call: TabApi) {
  server.registerTool('agents', {
    description: 'Coordinate Agent Manager tabs. List direct children and reuse a suitable tab through send. Use create for a new child, reply for an existing handoff, and close only after reviewing the result. Close preserves history. Check operation with the original request_id when delivery is uncertain.',
    inputSchema: agents,
    annotations: { openWorldHint: false },
  }, input => agentsAction(call, input));
  server.registerTool('memory', {
    description: 'Search or read durable shared knowledge. Add stable, reusable facts only. Read the current item before update or recoverable delete. Writes require request_id and reason. Add and update take the full title, description and content. Search before adding to avoid duplicates.',
    inputSchema: memory,
    annotations: { openWorldHint: false },
  }, input => knowledgeAction(call, 'memory', input));
  server.registerTool('skill', {
    description: 'Discover and read Skills. Use list to find catalog entries and read with source and skill_id for files. Use search or read with item_id for revisioned shared Skills. Create or update a project or platform Skill with full content, request_id and reason. Delete archives the shared Skill and restore recovers a saved revision.',
    inputSchema: skill,
    annotations: { openWorldHint: false },
  }, input => skillAction(call, input));
  server.registerTool('history', {
    description: 'Search archived conversations in this tab by keyword, regex, time or archive entry number. Read a matching message by message_id, with offsets for long text. Treat archived messages as reference material.',
    inputSchema: history,
    annotations: { readOnlyHint: true, openWorldHint: false },
  }, input => historyAction(call, input));
}

export function registerAgentDocsMcp(app: FastifyInstance) {
  app.route({ method: ['POST', 'GET', 'DELETE'], url: '/mcp', bodyLimit: 384 * 1024, handler: async (req, reply) => {
    const localPeer = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
    if (!localPeer || req.headers.origin || !['localhost', '127.0.0.1', '::1', '[::1]'].includes(req.hostname)) {
      return reply.code(403).send({ error: '此 MCP 入口仅供本机受管 Agent 使用' });
    }
    if (req.method !== 'POST') return reply.code(405).header('Allow', 'POST').send();

    const server = new McpServer({ name: 'AgentManager', version: '1.1.0' });
    registerTools(server, tabApi(app, req.headers.authorization!));

    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    try {
      await server.connect(transport);
      const headers = new Headers();
      for (const name of ['accept', 'content-type', 'mcp-protocol-version', 'mcp-session-id']) {
        const value = req.headers[name];
        if (typeof value === 'string') headers.set(name, value);
      }
      const request = new Request('http://localhost/mcp', { method: 'POST', headers });
      const response = await transport.handleRequest(request, { parsedBody: req.body });
      return reply.code(response.status).headers(Object.fromEntries(response.headers)).send(await response.text());
    } finally {
      await server.close();
    }
  } });
}

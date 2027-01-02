import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getDb } from '../../db/index.js';
import { deriveAgentSecret } from './management-store.js';
import { agentDescriptors } from './registry.js';
import { savedSessionTabName } from '../session-tabs.js';
import type { AgentContext } from './types.js';
import { config } from '../../config.js';

// Agents replay full histories, including base64 tool outputs. Keep the same
// byte ceiling at the local bridge and the authenticated inference gateway.
export const modelBodyLimit = 64 * 1024 * 1024;
export const modelPayloadError = {
  error: {
    type: 'invalid_request_error',
    code: 'model_payload_too_large',
    message: '模型请求超过 64 MiB，请压缩对话历史或减少图片后再发送。',
  },
};

export function modelBodyError(error: FastifyError, req: FastifyRequest, reply: FastifyReply) {
  if (error.code !== 'FST_ERR_CTP_BODY_TOO_LARGE') throw error;
  req.log.info({ bytes: req.headers['content-length'], limit: modelBodyLimit }, 'Model payload too large');
  return reply.code(413).send(modelPayloadError);
}

export const keyDigest = (value: string) => createHash('sha256').update(value).digest('hex');
export const agentKeyPrefix = 'sk-octo-agent-';
export function issueModelSecret(account?: string) {
  return account
    ? agentKeyPrefix + deriveAgentSecret('internal-model:' + account)
    : 'sk-octo-' + randomBytes(32).toString('base64url');
}

export function modelBaseUrl(origin = 'http://127.0.0.1:' + config.port) {
  return origin + '/api/v1';
}

export function upstreamSessionHeaders(affinity: string) {
  return { 'session-id': affinity, session_id: affinity, conversation_id: affinity };
}

export function modelSessionHeader(headers: IncomingMessage['headers']) {
  // Only session-scoped headers are stable across turns. Ignore request IDs.
  for (const name of [
    'session-id', 'session_id', 'conversation_id', 'x-session-affinity',
    'x-session-id', 'x-opencode-session', 'x-conversation-id',
  ]) {
    const value = headers[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
}

type Handler = (req: IncomingMessage, res: ServerResponse, signal: AbortSignal) => Promise<void>;
type AgentLink = { agent_id: string; session_id: string; model: string; name?: string };
type RunTiming = {
  input?: { requestId: string; receivedAt: number };
  runAt?: number;
  queryAt?: number;
  requestCount?: number;
  reused?: boolean;
  firstText?: Map<string, (receivedAt: number) => void>;
  toolGeneration?: (active: boolean) => void;
};
type Binding = {
  timing?: RunTiming;
  owner: string;
  project?: string | null;
  agent: AgentLink;
  digest: string;
  account: string;
  originalAccount: string;
  protocol: string;
  handle?: Handler;
  active: Set<AbortController>;
};

// A runtime owns its callbacks and outstanding requests, never the platform listener.
// The runtime handle is opaque. Store only a digest of the shared account key.
const bindings = new Map<string, Binding>();
export function bindModelGateway(
  account: string,
  protocol: string,
  session: AgentContext['session'],
  model: string,
  handle?: Handler,
  originalAccount = account,
) {
  if (bindings.size >= 8192) throw Error('运行中的模型连接已达上限');
  const token = issueModelSecret(account);
  // Use the platform's existing secret redaction prefix for diagnostic text.
  const id = 'sk-octo-runtime-' + randomBytes(24).toString('base64url');
  const active = new Set<AbortController>();
  // Local monotonic timestamps belong to one SDK execution, never to upstream headers.
  const timing: RunTiming | undefined = protocol === 'messages' ? {} : undefined;
  const binding: Binding = {
    timing,
    account,
    originalAccount,
    protocol,
    handle,
    active,
    digest: keyDigest(token),
    owner: session.created_by_user_id!,
    project: session.project_id,
    agent: { agent_id: session.agent_id ?? '', session_id: session.id ?? '', model },
  };
  bindings.set(id, binding);
  let closed = false;
  return {
    timing,
    suspend() {
      if (closed || protocol !== 'messages' || active.size) return false;
      return bindings.delete(id);
    },
    resume() {
      if (closed || protocol !== 'messages' || bindings.has(id) || bindings.size >= 8192) return false;
      bindings.set(id, binding);
      return true;
    },
    token,
    url: modelBaseUrl(),
    headers: { 'x-octo-runtime': id },
    async close() {
      closed = true;
      bindings.delete(id);
      for (const controller of active) controller.abort();
    },
  };
}

export function runtimeBinding(token: string, runtime: string | string[] | undefined) {
  const binding = typeof runtime === 'string' && bindings.get(runtime);
  return binding && binding.digest === keyDigest(token) ? binding : undefined;
}

export async function dispatchAgentRequest(
  token: string,
  protocol: string,
  req: IncomingMessage,
  res: ServerResponse,
) {
  const binding = runtimeBinding(token, req.headers['x-octo-runtime']);
  if (!binding?.handle) return res.writeHead(401).end();
  if (binding.protocol !== protocol) return res.writeHead(403).end();
  if (binding.active.size >= 8) return res.writeHead(429).end();
  const controller = new AbortController();
  binding.active.add(controller);
  const abort = () => controller.abort();
  const cancel = () => {
    if (!res.writableEnded) res.destroy();
  };
  const timer = setTimeout(abort, 30000).unref();
  req.once('end', clear);
  function clear() {
    clearTimeout(timer);
  }
  res.once('close', abort);
  controller.signal.addEventListener('abort', cancel, { once: true });
  try {
    await binding.handle(req, res, controller.signal);
  } finally {
    clear();
    req.off('end', clear);
    res.off('close', abort);
    controller.signal.removeEventListener('abort', cancel);
    binding.active.delete(controller);
  }
}

// These counters span runtime restarts. Do not retain the session handle,
// caller credentials or message text in the inventory.
export function internalRequest(account: string) {
  getDb()
    .prepare(
      `INSERT INTO internal_model_usage(id,day,day_requests,last_used_at,requests)
    VALUES(?,date('now'),1,?,1) ON CONFLICT(id) DO UPDATE SET
    day_requests=CASE WHEN day=excluded.day THEN day_requests+1 ELSE 1 END,
    day=excluded.day,last_used_at=excluded.last_used_at,requests=requests+1`,
    )
    .run(account, Date.now());
}

export function recordModelUsage(
  scope: 'internal' | 'customer',
  id: string,
  tokens: Record<string, number | null>,
) {
  const table = scope === 'internal' ? 'internal_model_usage' : 'customer_model_keys';
  getDb()
    .prepare(
      `UPDATE ${table} SET receipts=receipts+1,
    input_tokens=input_tokens+?,output_tokens=output_tokens+?,cached_tokens=cached_tokens+?,
    cache_receipts=cache_receipts+? WHERE id=?`,
    )
    .run(
      tokens.input_tokens,
      tokens.output_tokens,
      tokens.cached_input_tokens ?? 0,
      Number(tokens.cached_input_tokens != null),
      id,
    );
}

export function sdkSettings(account: string) {
  const row = getDb().prepare('SELECT forwarding,concurrency,instances,idle_seconds,prewarm_user IS NOT NULL AS prewarm FROM model_sdk_settings WHERE account=?')
    .get(account) as (import('./model-source.js').SdkLimits & {forwarding: 'direct' | 'sdk'; prewarm: number}) | undefined;
  return row ? {...row, prewarm: !!row.prewarm} :
    { forwarding: 'direct' as const, concurrency: 4, instances: 1, idle_seconds: 120, prewarm: false };
}

export type ModelLink = Pick<Binding,'account'|'agent'|'owner'|'project'>;
export function modelLinks():ModelLink[] {
  return [...bindings.values()].map(({account,agent,owner,project})=>({account,agent,owner,project}));
}
let remoteLinks: (()=>Promise<ModelLink[]>) | undefined;
export function setRemoteModelLinks(read:()=>Promise<ModelLink[]>) { remoteLinks = read; }
export async function internalInventory(
  user: string,
  accounts: { id: string; models: { model: string }[]; sdk?: { forwarding: string } }[],
  aliases: Map<string, string>,
) {
  // Restrict both live links and persisted counters to accounts this admin can manage.
  const allowed = new Map(accounts.map(a => [a.id, a.id]));
  for (const [alias, id] of aliases) if (allowed.has(id)) allowed.set(alias, id);
  const labels = new Map(agentDescriptors().map((a) => [a.id, a.label]));
  const links = new Map<string, { agent_id: string; label?: string; model: string; name?: string }[]>();
  for (const { account: source, agent, owner, project } of remoteLinks ? await remoteLinks() : modelLinks()) {
    const account = allowed.get(source);
    if (!account) continue;
    const list = links.get(account) ?? [];
    list.push({
      agent_id: agent.agent_id,
      label: labels.get(agent.agent_id),
      model: agent.model,
      name: project && owner === user ? savedSessionTabName(agent.session_id, owner, project) : undefined,
    });
    links.set(account, list);
  }
  const usage = getDb().prepare(`SELECT scope.value AS account, max(last_used_at) AS last_used_at,
    sum(CASE WHEN day=date('now') THEN day_requests ELSE 0 END) AS today,
    sum(requests) AS requests, sum(receipts) AS receipts,
    CASE WHEN sum(receipts)>0 THEN sum(input_tokens) END AS input_tokens,
    CASE WHEN sum(receipts)>0 THEN sum(output_tokens) END AS output_tokens,
    CASE WHEN sum(cache_receipts)=sum(receipts) AND sum(receipts)>0 THEN sum(cached_tokens) END AS cached_tokens
    FROM json_each(?) AS scope JOIN internal_model_usage AS u ON u.id=scope.key
    GROUP BY scope.value HAVING sum(requests)>0 ORDER BY last_used_at DESC`)
    .all(JSON.stringify(Object.fromEntries(allowed))) as { account: string }[];
  const totals = new Map(usage.map(row => [row.account, row]));
  const active = accounts.flatMap(({ id, models, sdk }) => {
    const agents = links.get(id);
    if (!agents?.length) return [];
    return [{
      id: 'internal-' + id,
      forwarding: sdk?.forwarding ?? 'direct',
      base_url: modelBaseUrl(),
      agents,
      models: models.map(m => m.model),
      // Retain the existing counters on live connections for API clients.
      ...(totals.get(id) ?? { account: id, last_used_at: null, today: 0, requests: 0, receipts: 0,
        input_tokens: null, output_tokens: null, cached_tokens: null }),
    }];
  });
  return { internal_keys: active, internal_usage: usage };
}

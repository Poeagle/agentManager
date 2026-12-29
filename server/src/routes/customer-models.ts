import {
  agentKeyPrefix,
  dispatchAgentRequest,
  internalKeys,
  modelBaseUrl,
  recordModelUsage,
} from '../services/agents/model-gateway.js';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { readSessionCookie } from '../auth.js';
import { getDb } from '../db/index.js';
import {
  customerAliases,
  customerSources,
  forwardCustomerModel,
  issueCustomerKey,
  keyList,
  lookupCustomerKey,
  reserveCustomerRequest,
  customerOrigin,
} from '../services/agents/customer-models.js';
import { monitorModelUsage } from '../services/agents/stdio/usage.js';

const management = '/agent-management/customer-keys';
const base = '/model-gateway/:account/v1';
const create = z.strictObject({
  account: z.string().length(24),
  name: z.string().trim().min(1).max(80),
  models: z.array(z.string().min(1).max(160)).min(1).max(256),
  days: z.number().int().min(1).max(365),
  daily_limit: z.number().int().min(1).max(1000000),
  concurrency_limit: z.number().int().min(1).max(8).default(4),
  authorized: z.literal(true),
});

function fail(reply: FastifyReply, status: number, message: string) {
  return reply
    .code(status)
    .send({ error: { message, type: status >= 500 ? 'upstream_error' : 'invalid_request_error' } });
}
function authenticate(req: FastifyRequest) {
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
  return lookupCustomerKey(token, (req.params as { account: string }).account);
}

async function gate(req: FastifyRequest, reply: FastifyReply, protocol: string) {
  reply.header('Cache-Control', 'no-store');
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
  // Require an explicit HTTPS reverse-proxy origin for off-host requests.
  // Never trust a client IP supplied via the dashboard dev proxy.
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
  const internal = token.startsWith(agentKeyPrefix) && token.length === agentKeyPrefix.length + 43;
  const origin = internal ? undefined : customerOrigin();
  if (
    !local ||
    req.headers['x-agentmanager-client-ip'] !== undefined ||
    (!origin &&
      (!['127.0.0.1', 'localhost', '[::1]'].includes(req.hostname) ||
        ['forwarded', 'x-forwarded-for', 'x-real-ip', 'x-forwarded-host', 'x-forwarded-proto', 'origin'].some(
          (h) => h in req.headers,
        ))) ||
    (origin && (req.headers.host !== new URL(origin).host || req.headers['x-forwarded-proto'] !== 'https'))
  )
    return fail(reply, 403, 'Model gateway access denied');
  if (internal) {
    // Keep the native stream intact (including SDKs sending text/plain).
    // Runtime grants are loopback-only even when the customer proxy is enabled.
    reply.hijack();
    await dispatchAgentRequest(
      token,
      (req.params as { account: string }).account,
      protocol,
      req.raw,
      reply.raw,
    );
    return reply;
  }
  if (!authenticate(req)) return fail(reply, 401, 'Invalid or expired customer key');
}

// Only stateless, inline inputs. Never resolve files, prompts, hosted tools
// or response IDs from another customer on the same provider account.
function inline(body: Record<string, unknown>, chat: boolean) {
  const common = [
    'model',
    'stream',
    'temperature',
    'top_p',
    'tools',
    'tool_choice',
    'parallel_tool_calls',
    'prompt_cache_key',
    'store',
  ];
  const allowed = chat
    ? [
        'messages',
        'max_tokens',
        'max_completion_tokens',
        'response_format',
        'reasoning_effort',
        'stop',
        'stream_options',
      ]
    : ['input', 'instructions', 'max_output_tokens', 'text', 'reasoning', 'include'];
  if (
    Object.keys(body).some((k) => !common.includes(k) && !allowed.includes(k)) ||
    (body.instructions !== undefined && typeof body.instructions !== 'string') ||
    (body.tool_choice &&
      typeof body.tool_choice === 'object' &&
      (body.tool_choice as { type?: string }).type !== 'function') ||
    (body.stream !== undefined && typeof body.stream !== 'boolean') ||
    (body.store !== undefined && body.store !== false) ||
    (body.tools !== undefined &&
      (!Array.isArray(body.tools) || body.tools.some((tool) => tool?.type !== 'function')))
  )
    return false;
  const input = chat ? body.messages : body.input;
  if (!chat && typeof input === 'string') return !!input;
  if (!Array.isArray(input) || !input.length) return false;
  return input.every((item) => {
    if (!item || typeof item !== 'object' || item.id || item.file_id || item.audio) return false;
    if (!chat && ['function_call', 'function_call_output'].includes(item.type))
      return item.type === 'function_call_output'
        ? typeof item.output === 'string'
        : item.type === 'function_call';
    if (item.type && item.type !== 'message') return false;
    const calls = item.tool_calls;
    if (
      calls !== undefined &&
      (!chat ||
        item.role !== 'assistant' ||
        !Array.isArray(calls) ||
        !calls.length ||
        calls.some((call) => call?.type !== 'function'))
    )
      return false;
    return (
      ['system', 'developer', 'user', 'assistant', 'tool'].includes(item.role) &&
      (typeof item.content === 'string' ||
        (calls !== undefined && item.content == null) ||
        (Array.isArray(item.content) &&
          item.content.every(
            (part: any) =>
              ['text', 'input_text', 'output_text'].includes(part?.type) && typeof part.text === 'string',
          )))
    );
  });
}

export const customerModelRoutes: FastifyPluginAsync = async (app) => {
  const admin = async (req: FastifyRequest, reply: FastifyReply) => {
    reply.header('Cache-Control', 'private, no-store');
    if (req.user?.role !== 'admin' || req.apiKeyGrants)
      return reply.code(403).send({ error: '仅管理员可管理模型 API Key' });
  };
  app.get(management, { onRequest: admin }, async (req) => {
    const aliases = customerAliases();
    const accounts = customerSources(req.user!.id, undefined, aliases).map((source) => source.info);
    return {
      accounts,
      keys: keyList().map(key => {
        const account = aliases.get(key.account);
        return account ? {...key, account, base_url:modelBaseUrl(key.account, customerOrigin())} : key;
      }),
      internal_keys: internalKeys(req.user!.id, accounts, aliases),
      local_only: !customerOrigin(),
    };
  });
  app.put<{ Params: { account: string } }>(
    management + '/subscriptions/:account',
    { onRequest: admin },
    async (req, reply) => {
      if (
        !getDb()
          .prepare(
            "SELECT 1 FROM auth_sessions WHERE token=? AND user_id=? AND session_kind='browser' AND expires_at>datetime('now')",
          )
          .get(readSessionCookie(req), req.user!.id)
      )
        return reply.code(403).send({ error: '授权登记需要浏览器登录' });
      const { account } = req.params;
      const source = customerSources(req.user!.id).find((s) => s.info.id === account);
      if (!source || source.info.kind === 'API')
        return reply.code(404).send({ error: '未找到可管理的订阅账号' });
      const parsed = z
        .discriminatedUnion('enabled', [
          z.strictObject({
            enabled: z.literal(true),
            reference: z.string().trim().min(1).max(120),
            authorized: z.literal(true),
          }),
          z.strictObject({ enabled: z.literal(false) }),
        ])
        .safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: '请填写上游单独授权的合同或审批编号' });
      const db = getDb();
      if (parsed.data.enabled) {
        db.prepare(
          'INSERT OR IGNORE INTO customer_model_grants(account,approved_by,approved_at,reference) VALUES(?,?,?,?)',
        ).run(account, req.user!.id, Date.now(), parsed.data.reference);
      } else {
        db.transaction(() => {
          db.prepare('DELETE FROM customer_model_grants WHERE account=?').run(account);
          db.prepare(
            'UPDATE customer_model_keys SET revoked_at=? WHERE account=? AND revoked_at IS NULL',
          ).run(Date.now(), account);
        })();
      }
      return { ok: true, enabled: parsed.data.enabled };
    },
  );
  app.post(management, { onRequest: admin }, async (req, reply) => {
    const parsed = create.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ error: '请确认对外服务授权、模型、每日请求上限、并发上限和有效期' });
    const input = parsed.data;
    const source = customerSources(req.user!.id).find((s) => s.info.id === input.account);
    if (!source?.info.enabled) return reply.code(403).send({ error: '账号不可用或未获对外服务授权' });
    if (input.models.some((m) => !source.info.models.some((o) => o.model === m)))
      return reply.code(400).send({ error: '包含未启用的模型' });
    const issued = issueCustomerKey(req.user!.id, source, input);
    if (!issued) return reply.code(409).send({ error: '已达到有效手动 Key 上限' });
    return issued;
  });
  app.delete<{ Params: { id: string } }>(management + '/:id', { onRequest: admin }, async (req, reply) => {
    const result = getDb()
      .prepare('UPDATE customer_model_keys SET revoked_at=COALESCE(revoked_at,?) WHERE id=?')
      .run(Date.now(), req.params.id);
    if (!result.changes) return reply.code(404).send({ error: '手动 Key 不存在' });
    return { ok: true };
  });

  const active = new Map<string, number>();
  let total = 0;
  for (const path of ['models', 'responses', 'chat/completions'] as const) {
    app.route({
      url: base + '/' + path,
      method: path === 'models' ? 'GET' : 'POST',
      onRequest: async (req, reply) => gate(req, reply, path),
      bodyLimit: 4 * 1024 * 1024,
      async handler(req, reply) {
        const key = authenticate(req);
        if (!key) return fail(reply, 401, 'Invalid or expired customer key');
        const account = (req.params as { account: string }).account;
        const source = customerSources(key.issuer, key.binding).find(
          (s) => s.info.id === account && s.info.enabled,
        );
        if (!source) return fail(reply, 403, 'Account unavailable');
        const allowed: string[] = JSON.parse(key.models);
        const models = source.info.models.filter((m) => allowed.includes(m.model));
        if (path === 'models')
          return {
            object: 'list',
            data: models.map(({ model, protocol }) => ({
              id: model,
              object: 'model',
              owned_by: 'gateway',
              protocol,
            })),
          };
        const body = req.body as Record<string, unknown>;
        if (!body || typeof body !== 'object' || !inline(body, path === 'chat/completions'))
          return fail(reply, 400, 'Use stateless text input and function tools only');
        const selected = models.find((m) => m.model === body.model);
        if (!selected) return fail(reply, 403, 'Model unavailable');
        if (selected.protocol !== path)
          return fail(reply, 400, 'Use /' + selected.protocol + ' for this model');
        const session =
          req.headers['session-id'] ??
          req.headers.session_id ??
          req.headers.conversation_id ??
          body.prompt_cache_key ??
          '';
        if (typeof session !== 'string' || session.length > 512)
          return fail(reply, 400, 'Invalid session identifier');
        const count = active.get(key.id) ?? 0;
        if (count >= key.concurrency_limit || total >= 64 || !reserveCustomerRequest(key.id))
          return fail(reply, 429, 'Request limit reached');
        active.set(key.id, count + 1);
        total++;
        const controller = new AbortController();
        const abort = () => controller.abort();
        reply.raw.once('close', abort);
        try {
          const upstream = await forwardCustomerModel(
            source,
            key,
            body,
            path,
            session,
            AbortSignal.any([controller.signal, AbortSignal.timeout(600000)]),
          );
          const type = upstream.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
          if (
            !upstream.ok ||
            !upstream.body ||
            !['application/json', 'text/event-stream'].includes(type ?? '')
          ) {
            await upstream.body?.cancel();
            return fail(
              reply,
              [400, 413, 429].includes(upstream.status) ? upstream.status : 502,
              'Upstream request failed',
            );
          }
          reply.hijack();
          reply.raw.writeHead(200, {
            'content-type': type!,
            'cache-control': 'no-store',
            'x-accel-buffering': 'no',
          });
          reply.raw.flushHeaders();
          await pipeline(
            Readable.fromWeb(upstream.body as any),
            monitorModelUsage(type === 'text/event-stream', (tokens) =>
              recordModelUsage('customer', key.id, tokens),
            ),
            reply.raw,
          );
          return reply;
        } catch {
          if (reply.raw.headersSent || reply.raw.destroyed) {
            reply.raw.destroy();
            return reply;
          }
          return fail(reply, 502, 'Upstream connection failed');
        } finally {
          reply.raw.off('close', abort);
          total--;
          const remaining = (active.get(key.id) ?? 1) - 1;
          if (remaining) active.set(key.id, remaining);
          else active.delete(key.id);
        }
      },
    });
  }
};

import {
  agentKeyPrefix,
  dispatchAgentRequest,
  internalKeys,
  modelBaseUrl,
  modelBodyError,
  modelBodyLimit,
  modelSessionHeader,
  recordModelUsage,
} from '../services/agents/model-gateway.js';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { imageMime } from '../services/image-mime.js';
import { isIP } from 'node:net';
import { requestLoginMetadata } from '../services/login-metadata.js';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import {
  customerAliases,
  customerClients,
  privateIPv4,
  recordCustomerClient,
  revealCustomerKey,
  customerSources,
  customerCacheGroup,
  customerCallLimit,
  forwardCustomerModel,
  issueCustomerKey,
  editCustomerKey,
  supportsBudget,
  settleCustomerRequest,
  keyList,
  lookupCustomerKey,
  reserveCustomerRequest,
  customerOrigin,
} from '../services/agents/customer-models.js';
import { sdkSettingsChanged } from '../services/agents/sdk-prewarm.js';
import { customerClient } from '../services/agents/customer-client.js';
import { customerCalls, callContent, captureCustomerCall } from '../services/agents/customer-calls.js';
import { restoreCustomerKey } from '../services/agents/customer-models.js';
import { ModelSetupError, retryAfter } from '../services/agents/model-source.js';
import { chatRequest, chatCompletion, chatStream } from '../services/agents/customer-chat.js';
import { monitorModelUsage } from '../services/agents/model-usage.js';

const management = '/agent-management/customer-keys';
const base = '/v1';
const forwarding = z.enum(['direct', 'sdk']);
const internal = z.strictObject({
  prewarm: z.boolean().optional(),
  forwarding,
  concurrency: z.number().int().min(1).max(32),
  instances: z.number().int().min(1).max(8),
  idle_seconds: z.number().int().min(1).max(1800),
}).refine(v => v.instances <= v.concurrency);
const settings = {
  forwarding: forwarding.optional(),
  name: z.string().trim().min(1).max(80),
  models: z.array(z.string().min(1).max(160)).min(1).max(256),
  daily_token_limit: z.number().int().min(1).max(1e12).nullable().optional(),
  daily_usd_limit: z.number().min(0.000001).max(1e6).multipleOf(0.000001).nullable().optional(),
  daily_limit: z.number().int().min(1).max(1000000).nullable(),
  concurrency_limit: z.number().int().min(1).max(8),
};
const edit = z
  .strictObject({
    ...settings,
    expires_at: z
      .number()
      .int()
      .refine((t) => t > Date.now() && t <= Date.now() + 365 * 86400000),
  })
  .partial()
  .refine((v) => Object.keys(v).length > 0);
const create = z.strictObject({
  ...settings,
  account: z.string().length(24),
  days: z.number().int().min(1).max(365).default(30),
  daily_limit: settings.daily_limit.default(100),
  concurrency_limit: settings.concurrency_limit.default(4),
  // Accept older dashboard tabs until they reload.
  authorized: z.literal(true).optional(),
});

function fail(reply: FastifyReply, status: number, message: string, code?: string) {
  return reply
    .code(status)
    .send({ error: { message, code, type: status >= 500 ? 'upstream_error' : 'invalid_request_error' } });
}
function authenticate(req: FastifyRequest) {
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
  return lookupCustomerKey(token);
}

async function gate(req: FastifyRequest, reply: FastifyReply, protocol: string) {
  reply.header('Cache-Control', 'no-store');
  const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
  const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
  const internal = token.startsWith(agentKeyPrefix) && token.length === agentKeyPrefix.length + 43;
  const origin = internal ? undefined : customerOrigin();
  const proxy = req.headers['x-agentmanager-client-ip'];
  const forwarded = [
    'forwarded',
    'x-forwarded-for',
    'x-real-ip',
    'x-forwarded-host',
    'x-forwarded-proto',
    'origin',
  ].some((name) => name in req.headers);
  // Vite overwrites the peer header from its socket. Only accept that route
  // for an explicitly configured private address, never for runtime grants.
  const https = origin?.startsWith('https:');
  const direct =
    !https && !forwarded && proxy === undefined && ['127.0.0.1', 'localhost', '[::1]'].includes(req.hostname);
  const configured = origin && req.headers.host === new URL(origin).host;
  const lan =
    configured &&
    !https &&
    !forwarded &&
    typeof proxy === 'string' &&
    isIP(proxy) &&
    privateIPv4(requestLoginMetadata(req).ip ?? '');
  const reverse = configured && https && proxy === undefined && req.headers['x-forwarded-proto'] === 'https';
  if (!local || !(direct || lan || reverse)) return fail(reply, 403, 'Model gateway access denied');
  if (internal) {
    // Keep the native stream intact (including SDKs sending text/plain).
    // Runtime grants are loopback-only even when the customer proxy is enabled.
    reply.hijack();
    await dispatchAgentRequest(token, protocol, req.raw, reply.raw);
    return reply;
  }
  if (!authenticate(req)) return fail(reply, 401, 'Invalid or expired customer key');
}

// A customer can supply inline tools but must never run a hosted tool or
// resolve a file, prompt or stored response from the shared account.
function clientTool(tool: unknown, chat = false): boolean {
  if (!tool || typeof tool !== 'object' || !('type' in tool)) return false;
  return tool.type === 'function' || (!chat && tool.type === 'custom');
}

function clientTools(tools: unknown): boolean {
  return (
    Array.isArray(tools) &&
    tools.every(
      (tool) =>
        clientTool(tool) ||
        (tool?.type === 'tool_search' && tool.execution === 'client') ||
        (tool?.type === 'namespace' &&
          Array.isArray(tool.tools) &&
          tool.tools.every((child: unknown) => clientTool(child))),
    )
  );
}

// Inline bytes only. Never fetch a URL or dereference an upstream file.
function inlineImage(part: any) {
  if (
    part?.type !== 'input_image' ||
    typeof part.image_url !== 'string' ||
    Object.keys(part).some((key) => !['type', 'image_url', 'detail'].includes(key)) ||
    (part.detail != null && !['auto', 'low', 'high', 'original'].includes(part.detail))
  )
    return false;
  const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(part.image_url);
  if (!match || match[2].length % 4 !== 0) return false;
  const bytes = Buffer.from(match[2], 'base64');
  return imageMime(bytes) === match[1] && bytes.toString('base64') === match[2];
}

function inlineContent(value: unknown, images: 'responses' | 'chat' | false) {
  return (
    typeof value === 'string' ||
    (Array.isArray(value) &&
      value.every(
        (part) =>
          (['text', 'input_text', 'output_text'].includes(part?.type) &&
            typeof part.text === 'string' &&
            !part.file_id &&
            !part.image_url) ||
          (images === 'responses' && inlineImage(part)) ||
          (images === 'chat' &&
            part?.type === 'image_url' &&
            Object.keys(part).every((key) => ['type', 'image_url'].includes(key)) &&
            part.image_url &&
            typeof part.image_url === 'object' &&
            Object.keys(part.image_url).every((key) => ['url', 'detail'].includes(key)) &&
            inlineImage({
              type: 'input_image',
              image_url: part.image_url.url,
              detail: part.image_url.detail,
            })),
      ))
  );
}

function inlineItem(item: any, chat: boolean): boolean {
  if (!item || typeof item !== 'object' || item.file_id || item.audio) return false;
  if (!chat) {
    // Only call_id pairs locally supplied calls and outputs. A provider item
    // id is never needed to replay inline content with store=false.
    // additional_tools identifies a declaration in this very request.
    if (item.type !== 'additional_tools') delete item.id;
    switch (item.type) {
      case 'function_call':
      case 'custom_tool_call':
        return typeof item.name === 'string' && typeof item.call_id === 'string';
      case 'function_call_output':
      case 'custom_tool_call_output':
        return typeof item.call_id === 'string' && inlineContent(item.output, 'responses');
      case 'reasoning':
        return typeof item.encrypted_content === 'string' && !!item.encrypted_content;
      case 'additional_tools':
        return clientTools(item.tools);
      case 'tool_search_call':
        return item.execution === 'client' && typeof item.call_id === 'string';
      case 'tool_search_output':
        return item.execution === 'client' && typeof item.call_id === 'string' && clientTools(item.tools);
    }
  }
  if (item.id || (item.type && item.type !== 'message')) return false;
  const calls = item.tool_calls;
  if (
    calls !== undefined &&
    (!chat ||
      item.role !== 'assistant' ||
      !Array.isArray(calls) ||
      !calls.length ||
      calls.some((call: any) => call?.type !== 'function'))
  )
    return false;
  return (
    ['system', 'developer', 'user', 'assistant', 'tool'].includes(item.role) &&
    (inlineContent(item.content, item.role === 'user' && (chat ? 'chat' : 'responses')) ||
      (calls !== undefined && item.content == null))
  );
}

function validateInline(
  body: Record<string, unknown>,
  chat: boolean,
  normalizeTier?: (value: unknown) => string | undefined,
) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return 'unsupported_input';
  if (!chat) {
    // The gateway owns account selection, cache isolation and transport.
    for (const field of [
      'client_metadata',
      'prompt_cache_options',
      'stream_options',
      'access_programs',
      'request_country',
    ])
      delete body[field];
    if (!normalizeTier || body.service_tier == null) delete body.service_tier;
    else {
      const tier = normalizeTier(body.service_tier);
      if (!tier) return 'unsupported_parameter';
      body.service_tier = tier;
    }
    // Native clients advertise optional search/image tools alongside local
    // tools on every turn. Never forward these or satisfy an explicit choice.
    if (
      Array.isArray(body.tools) &&
      (!body.tool_choice || body.tool_choice === 'auto' || body.tool_choice === 'none')
    ) {
      const local = body.tools.filter(
        (tool) => !['web_search', 'web_search_preview', 'image_generation'].includes(tool?.type),
      );
      if (local.length) body.tools = local;
    }
  }
  if (chat) {
    // Some clients serialize these defaults even for a single, unpenalized reply.
    if (body.n === 1) delete body.n;
    if (body.frequency_penalty === 0) delete body.frequency_penalty;
    if (body.presence_penalty === 0) delete body.presence_penalty;
  }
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
    : ['input', 'instructions', 'max_output_tokens', 'text', 'reasoning', 'include', 'service_tier'];
  if (
    Object.keys(body).some((k) => !common.includes(k) && !allowed.includes(k)) ||
    (body.instructions !== undefined && typeof body.instructions !== 'string') ||
    (body.stream !== undefined && typeof body.stream !== 'boolean') ||
    (body.store !== undefined && body.store !== false)
  )
    return 'unsupported_parameter';
  const choice = body.tool_choice;
  if (
    choice != null &&
    !(typeof choice === 'string' ? ['auto', 'none', 'required'].includes(choice) : clientTool(choice, chat))
  )
    return 'unsupported_tools';
  if (body.tools !== undefined) {
    const valid = chat
      ? Array.isArray(body.tools) && body.tools.every((tool) => clientTool(tool, true))
      : clientTools(body.tools);
    if (!valid) return 'unsupported_tools';
  }
  const input = chat ? body.messages : body.input;
  if (!chat && typeof input === 'string' && input) return;
  if (!Array.isArray(input) || !input.length || !input.every((item) => inlineItem(item, chat)))
    return 'unsupported_input';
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
      keys: keyList(req.user!.id).map((key) => {
        const account = aliases.get(key.account);
        return { ...key, account: account ?? key.account, base_url: modelBaseUrl(customerOrigin()) };
      }),
      internal_keys: await internalKeys(req.user!.id, accounts, aliases),
      local_only: !customerOrigin(),
      network: customerOrigin()?.startsWith('http:') ? 'lan' : customerOrigin() ? 'https' : 'local',
    };
  });
  app.post(management, { onRequest: admin }, async (req, reply) => {
    const parsed = create.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ error: '请检查账号、Key 名称、模型、使用限制和有效期' });
    const input = parsed.data;
    const source = customerSources(req.user!.id).find((s) => s.info.id === input.account);
    if (!source?.info.enabled) return reply.code(403).send({ error: '上游账号不可用' });
    if (input.forwarding === 'sdk' && !source.route.acceptsSdk)
      return reply.code(400).send({ error: '账号不支持 SDK' });
    if (input.models.some((m) => !source.info.models.some((o) => o.model === m)))
      return reply.code(400).send({ error: '包含未启用的模型' });
    if (input.daily_usd_limit != null && !supportsBudget(source.route, input.models))
      return reply.code(400).send({ error: '所选模型缺少美元价格，请调整模型或清空金额上限' });
    const issued = issueCustomerKey(req.user!.id, source, input);
    if (!issued) return reply.code(409).send({ error: '已达到有效手动 Key 上限' });
    if (input.forwarding === 'sdk') sdkSettingsChanged(input.account, source.binding, req.user!.id);
    return issued;
  });
  app.patch<{ Params: { id: string } }>(management + '/:id', { onRequest: admin }, async (req, reply) => {
    if (req.params.id.startsWith('internal-')) {
      const account = req.params.id.slice('internal-'.length);
      const source = customerSources(req.user!.id).find(s => s.info.id === account);
      if (!source?.info.enabled) return reply.code(403).send({ error: '上游账号不可用' });
      const parsed = internal.safeParse(req.body);
      if (!parsed.success || !source.route.acceptsSdk)
        return reply.code(400).send({ error: '请检查 SDK 支持、并发、实例上限及回收时间' });
      const {prewarm, ...settings} = parsed.data;
      getDb().prepare(`INSERT INTO model_sdk_settings(account,forwarding,concurrency,instances,idle_seconds,prewarm_user,prewarm_binding)
        VALUES(@account,@forwarding,@concurrency,@instances,@idle_seconds,@user,@binding)
        ON CONFLICT(account) DO UPDATE SET forwarding=@forwarding, concurrency=@concurrency,
          instances=@instances, idle_seconds=@idle_seconds,
          prewarm_user=CASE WHEN @preserve THEN prewarm_user ELSE @user END,
          prewarm_binding=CASE WHEN @preserve THEN prewarm_binding ELSE @binding END`).run({
            account,...settings, preserve: Number(prewarm === undefined),
            user: prewarm ? req.user!.id : null, binding: prewarm ? source.binding : null,
          });
      sdkSettingsChanged(account, source.binding, settings.forwarding === 'sdk' ? req.user!.id : undefined);
      return { ok: true };
    }
    const parsed = edit.safeParse(req.body);
    if (!parsed.success)
      return reply.code(400).send({ error: '请检查名称、模型、使用限制和到期时间（未来 365 天内）' });
    const result = editCustomerKey(req.params.id, req.user!.id, parsed.data);
    if (result.status) return reply.code(result.status).send({ error: result.error });
    if (parsed.data.forwarding || parsed.data.expires_at) {
      const key = getDb().prepare('SELECT account,binding,forwarding FROM customer_model_keys WHERE id=?')
        .get(req.params.id) as {account:string; binding:string; forwarding:string};
      sdkSettingsChanged(key.account, key.binding, key.forwarding === 'sdk' ? req.user!.id : undefined);
    }
    return result;
  });
  app.get<{ Params: { id: string } }>(
    management + '/:id/clients',
    { onRequest: admin },
    async (req, reply) => {
      return customerClients(req.params.id) ?? reply.code(404).send({ error: '手动 Key 不存在' });
    },
  );
  app.post<{ Params: { id: string } }>(
    management + '/:id/reveal',
    { onRequest: admin },
    async (req, reply) => {
      const result = revealCustomerKey(req.params.id, req.user!.id);
      if (result.status !== undefined) return reply.code(result.status).send({ error: result.error });
      return result;
    },
  );
  app.get<{ Params: { id: string } }>(management + '/:id/calls', { onRequest: admin }, async (req, reply) => {
    const parsed = z
      .union([
        z.strictObject({ view: z.literal('table') }),
        z.strictObject({
          before: z.coerce.number().int().positive().optional(),
          limit: z.coerce.number().int().min(1).max(50).default(15),
        }),
      ])
      .safeParse(req.query);
    if (!parsed.success) return reply.code(400).send({ error: '分页参数无效' });
    return (
      (await customerCalls(
        req.params.id,
        req.user!.id,
        ('before' in parsed.data && parsed.data.before) || Number.MAX_SAFE_INTEGER,
        'view' in parsed.data ? customerCallLimit : parsed.data.limit,
      )) ?? reply.code(404).send({ error: '手动 Key 不存在' })
    );
  });
  app.get<{ Params: { id: string; call: string } }>(
    management + '/:id/calls/:call',
    { onRequest: admin },
    async (req, reply) => {
      if (!/^\d{1,16}$/.test(req.params.call)) return reply.code(400).send({ error: '调用 ID 无效' });
      const result = callContent(req.params.id, Number(req.params.call), req.user!.id);
      if (result.status) return reply.code(result.status).send({ error: result.error });
      return result.data;
    },
  );
  app.post<{ Params: { id: string } }>(
    management + '/:id/restore',
    { onRequest: admin },
    async (req, reply) => {
      const parsed = z
        .strictObject({ secret: z.string().regex(/^sk-octo-[A-Za-z0-9_-]{43}$/) })
        .safeParse(req.body);
      if (!parsed.success) return reply.code(400).send({ error: '请填写完整的原 API Key' });
      if (!restoreCustomerKey(req.params.id, req.user!.id, parsed.data.secret))
        return reply.code(409).send({ error: '原 Key 不匹配或不可补录' });
      return { ok: true };
    },
  );
  app.delete<{ Params: { id: string } }>(management + '/:id', { onRequest: admin }, async (req, reply) => {
    const result = getDb()
      .prepare(
        'UPDATE customer_model_keys SET sealed_secret=NULL,key_suffix=NULL, revoked_at=COALESCE(revoked_at,?) WHERE id=? RETURNING account,binding,forwarding',
      )
      .get(Date.now(), req.params.id) as {account:string; binding:string; forwarding:string} | undefined;
    if (!result) return reply.code(404).send({ error: '手动 Key 不存在' });
    if (result.forwarding === 'sdk') sdkSettingsChanged(result.account, result.binding);
    return { ok: true };
  });

  const active = new Map<string, number>();
  app.delete<{ Params: { id: string } }>(
    management + '/:id/record',
    { onRequest: admin },
    async (req, reply) => {
      const { id } = req.params;
      if (active.has(id)) return reply.code(409).send({ error: '仍有调用进行中，请在调用结束后删除' });
      const db = getDb();
      // The key owns its IP totals, calls and encrypted call bodies via ON DELETE CASCADE.
      const result = db
        .prepare('DELETE FROM customer_model_keys WHERE id=? AND revoked_at IS NOT NULL')
        .run(id);
      if (result.changes) return { ok: true };
      if (db.prepare('SELECT 1 FROM customer_model_keys WHERE id=?').get(id))
        return reply.code(409).send({ error: '请先作废该 Key' });
      return reply.code(404).send({ error: '手动 Key 不存在' });
    },
  );
  let total = 0;
  // Keep the original JSON spelling before normalization and protocol conversion.
  const original = new WeakMap<FastifyRequest, string>();
  const parse = app.getDefaultJsonParser('error', 'error');
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, source, done) => {
    const raw = source.toString();
    if (req.routeOptions.url?.startsWith(app.prefix + base + '/')) original.set(req, raw);
    parse(req, raw, done);
  });
  // Charge unknown lengths at the per-request maximum.
  const byteBudget = 256 * 1024 * 1024;
  let reserved = 0;
  for (const path of ['models', 'responses', 'chat/completions'] as const) {
    app.route({
      url: base + '/' + path,
      method: path === 'models' ? 'GET' : 'POST',
      onRequest: async (req, reply) => {
        const denied = await gate(req, reply, path);
        if (denied || reply.sent || path === 'models') return denied;
        const bytes = Number(req.headers['content-length'] ?? modelBodyLimit);
        if (bytes > modelBodyLimit) return; // Fastify rejects this before parsing.
        if (reserved + bytes > byteBudget)
          return fail(reply, 429, 'Model request capacity reached', 'payload_capacity');
        reserved += bytes;
        const release = () => {
          reply.raw.off('finish', release);
          reply.raw.off('close', release);
          reserved -= bytes;
        };
        reply.raw.once('finish', release);
        reply.raw.once('close', release);
      },
      bodyLimit: modelBodyLimit,
      errorHandler: modelBodyError,
      async handler(req, reply) {
        const received = performance.now();
        const key = authenticate(req);
        if (!key) return fail(reply, 401, 'Invalid or expired customer key');
        const account = key.account;
        const source = customerSources(key.issuer, key.binding).find(
          (s) => s.info.id === account && s.info.enabled,
        );
        if (!source) return fail(reply, 403, 'Account unavailable');
        const allowed: string[] = JSON.parse(key.models);
        const models = source.info.models.filter((m) => allowed.includes(m.model));
        const real = req.headers['x-real-ip'];
        const ip = customerOrigin()?.startsWith('https:')
          ? typeof real === 'string' && isIP(real)
            ? real
            : 'unknown'
          : (requestLoginMetadata(req).ip ?? 'unknown');
        if (path === 'models') {
          recordCustomerClient(key.id, ip);
          return {
            object: 'list',
            data: models.map(({ model, protocol }) => ({
              id: model,
              object: 'model',
              owned_by: 'gateway',
              protocol,
            })),
          };
        }
        const body = req.body as Record<string, unknown>;
        const raw = original.get(req) ?? JSON.stringify(body);
        original.delete(req);
        if (path === 'responses' && body && typeof body === 'object' && !Array.isArray(body))
          source.route.normalizeResponses?.(body);
        const invalid = validateInline(
          body, path === 'chat/completions', key.forwarding === 'sdk' ? undefined : source.route.normalizeServiceTier,
        );
        if (invalid) {
          req.log.info({ protocol: path, code: invalid }, 'Rejected customer model request');
          return fail(reply, 400, 'Use stateless inline input and client-side tools only', invalid);
        }
        const selected = models.find((m) => m.model === body.model);
        if (!selected) return fail(reply, 403, 'Model unavailable');
        const bridge =
          path === 'chat/completions' && selected.protocol === 'responses' ? chatRequest(body) : undefined;
        if (bridge?.error) return fail(reply, 400, 'Cannot translate Chat request', bridge.error);
        if (!bridge && selected.protocol !== path)
          return fail(reply, 400, 'Use /' + selected.protocol + ' for this model');
        const payload = bridge?.payload ?? body;
        if (bridge) source.route.normalizeResponses?.(payload, body);
        const session = modelSessionHeader(req.headers) ?? body.prompt_cache_key ?? '';
        if (typeof session !== 'string' || session.length > 512)
          return fail(reply, 400, 'Invalid session identifier');
        const sdk = key.forwarding === 'sdk' && source.info.sdk
          ? { account: key.account, key: key.id, resume: !!session.trim(), limits: source.info.sdk } : undefined;
        if (key.forwarding === 'sdk' && (!sdk || !source.route.acceptsSdk?.(payload)))
          return fail(reply, 400, 'SDK requires inline text ending with a user message, without tools or output limits', 'unsupported_sdk_input');
        const count = active.get(key.id) ?? 0;
        if (count >= key.concurrency_limit || total >= 64) return fail(reply, 429, 'Request limit reached');
        const group = customerCacheGroup(source, key.id, payload, session);
        const cacheKey = typeof payload.prompt_cache_key === 'string' && payload.prompt_cache_key.length <= 512
          ? payload.prompt_cache_key.trim() : undefined;
        const cacheVariant = path === 'responses' && !sdk && cacheKey && cacheKey !== session.trim()
          ? cacheKey : undefined;
        const admission = reserveCustomerRequest(
          key.id,
          ip,
          selected.model,
          path,
          !!body.stream,
          group.label,
          customerClient(body, req.headers),
        );
        if (!admission) return fail(reply, 429, 'Request limit reached');
        if (typeof admission === 'string') {
          const reasons = {
            daily_limit: 'Daily request limit reached',
            daily_token_limit: 'Daily token limit reached',
            daily_usd_limit: 'Daily USD budget reached',
            usage_unknown: 'Daily usage unavailable',
            usage_pending: 'Awaiting previous usage receipt',
          };
          return fail(reply, 429, reasons[admission], admission);
        }
        const log = captureCustomerCall(key.id, admission.id, raw, received, {
          method: req.method,
          url: (req.headers['x-forwarded-proto'] === 'https' ? 'https' : req.protocol) + '://' + req.headers.host + req.raw.url,
          headers: req.raw.rawHeaders,
        });
        let usage: Record<string, number | null> | undefined;
        let setupFailure: ModelSetupError | undefined;
        let status = 'failed',
          http: number | null = null;
        active.set(key.id, count + 1);
        total++;
        const controller = new AbortController();
        const abort = () => controller.abort();
        reply.raw.once('close', abort);
        try {
          const stateHeader = session.trim() ? source.route.turnStateHeader : undefined;
          const upstream = await forwardCustomerModel(
            source,
            key,
            payload,
            bridge ? 'responses' : path,
            group.affinity,
            AbortSignal.any([controller.signal, AbortSignal.timeout(600000)]),
            log.timing,
            stateHeader ? req.headers[stateHeader] : undefined,
            sdk,
            source.route.clientPreferences?.(req.headers, cacheVariant),
          );
          http = upstream.status;
          const type = upstream.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
          if (
            !upstream.ok ||
            !upstream.body ||
            !['application/json', 'text/event-stream'].includes(type ?? '')
          ) {
            await upstream.body?.cancel();
            const delay = retryAfter(upstream);
            if (delay) reply.header('retry-after', delay);
            if (upstream.status === 413)
              return fail(reply, 413, 'Upstream payload too large', 'upstream_payload_too_large');
            return fail(
              reply,
              [400, 429].includes(upstream.status) ? upstream.status : 502,
              'Upstream request failed',
            );
          }
          const record = (tokens: Record<string, number | null>) => {
            usage = tokens;
            log.receipt(tokens);
            recordModelUsage('customer', key.id, tokens);
          };
          const sse = type === 'text/event-stream';
          log.stream(bridge ? !!body.stream : sse);
          const turnState = stateHeader && upstream.headers.get(stateHeader);
          if (stateHeader && turnState) reply.raw.setHeader(stateHeader, turnState);
          if (bridge && !body.stream) {
            const answer = await chatCompletion(upstream, sse, selected.model, record);
            log.observe(answer);
            status = 'success';
            return reply.send(answer);
          }
          reply.hijack();
          reply.raw.writeHead(200, {
            'content-type': bridge ? 'text/event-stream' : type!,
            'cache-control': 'no-store',
            'x-accel-buffering': 'no',
          });
          reply.raw.flushHeaders();
          if (bridge) {
            await pipeline(
              chatStream(upstream, sse, selected.model, bridge.includeUsage, record, log.observe),
              reply.raw,
              { end: false },
            );
            reply.raw.end();
          } else {
            await pipeline(
              Readable.fromWeb(upstream.body as any),
              monitorModelUsage(sse, record, log.observe),
              reply.raw,
            );
          }
          status = 'success';
          return reply;
        } catch (error) {
          if (controller.signal.aborted) status = 'interrupted';
          else if (http === null) {
            const cause = error instanceof Error ? error.cause : undefined;
            if (error instanceof ModelSetupError) setupFailure = error;
            else if (cause instanceof ModelSetupError) setupFailure = cause;
            req.log.warn(
              {
                callId: admission.id,
                stage: setupFailure?.stage ?? 'no_response',
                attempts: setupFailure?.attempts,
              },
              'Model request failed before upstream headers',
            );
          }
          if (reply.raw.headersSent || reply.raw.destroyed) {
            reply.raw.destroy();
            return reply;
          }
          return fail(reply, 502, 'Upstream connection failed');
        } finally {
          reply.raw.off('close', abort);
          total--;
          try {
            settleCustomerRequest(
              key.id,
              admission.started,
              source.route,
              selected.model,
              usage,
              !!setupFailure || (http !== null && http >= 400),
            );
            const stage =
              status === 'failed' && http === null ? (setupFailure?.stage ?? 'no_response') : null;
            log.finish(status, http, stage);
          } catch {
            req.log.warn('Unable to save customer call details');
          }
          const remaining = (active.get(key.id) ?? 1) - 1;
          if (remaining) active.set(key.id, remaining);
          else active.delete(key.id);
        }
      },
    });
  }
};

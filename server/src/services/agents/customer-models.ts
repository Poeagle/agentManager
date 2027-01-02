import { sdkInstanceState } from './sdk-prewarm.js';
import { randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { config } from '../../config.js';
import { deriveAgentSecret, openAgentSecret, sealAgentSecret } from './management-store.js';
import { getDb, mainWrite } from '../../db/index.js';
import { issueModelSecret, keyDigest as digest, modelBaseUrl, sdkSettings, upstreamSessionHeaders } from './model-gateway.js';
import { modelAccounts } from './index.js';
import { keyInventory } from './api-keys.js';
import { canControlEnvironment } from './environment-access.js';
import { providerApiUrl } from './provider-probe.js';
import { estimateProviderApiCost } from './provider-pricing.js';
import { referenceRate } from './model-usage.js';
import { protocolSelector } from './model-routing.js';
import { sendModelPost } from './model-post.js';
import { type ModelRequestTiming } from './model-source.js';

export function privateIPv4(address: string) {
  return isIPv4(address) && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(address);
}

export function customerOrigin() {
  const configured = process.env.AGENTMANAGER_CUSTOMER_ORIGIN;
  try {
    if (!configured) {
      const lan = process.env.AGENTMANAGER_CUSTOMER_LAN_ORIGIN;
      if (!lan || !config.isDev) return;
      const url = new URL(lan);
      if (url.protocol === 'http:' && url.origin === lan && privateIPv4(url.hostname)) return lan;
      return;
    }
    const url = new URL(configured);
    if (url.protocol === 'https:' && url.origin === configured) return configured;
  } catch {
    /* Invalid configuration keeps loopback-only access. */
  }
}

export function customerAliases() {
  return modelAccounts.gatewayAliases();
}

export function customerSources(
  user: string,
  binding?: string,
  aliases = binding ? undefined : customerAliases(),
) {
  const labels = binding ? undefined : keyInventory().labels;
  const sources = modelAccounts.choices(user, binding).flatMap((choice) => {
    try {
      const { agent, id, kind, environment, customerEligible } = modelAccounts.account(user, choice.id);
      if (!customerEligible || !canControlEnvironment(environment, user, agent)) return [];
      const route = modelAccounts.route(choice.id);
      const select = route.billing?.modelProtocols ? protocolSelector(route.billing,'customer') : undefined;
      const models = choice.models.map((model) => {
        const fallback = route.chat ? 'chat_completions' : 'responses';
        const protocol = select?.(model, fallback) ?? fallback;
        return {model, protocol:protocol === 'chat_completions' ? 'chat/completions' : 'responses'};
      });
      const info = {
        id,
        name: kind === 'API' ? (labels?.get(choice.id) ?? choice.name) : choice.name,
        kind,
        models,
        enabled: models.length > 0,
        base_url: modelBaseUrl(customerOrigin()),
        ...(route.acceptsSdk ? { sdk: {
          agent_id: agent, environment_id: environment, settings_id: 'internal-' + id,
          ...sdkSettings(id), state: sdkInstanceState(route.sdkPool, id),
        } } : {}),
      };
      return [{ info, binding: choice.id, route }];
    } catch {
      return [];
    }
  });
  // A key remains bound to the original source even when the inventory groups aliases.
  if (!aliases?.size) return sources;
  const visible = new Map<string, (typeof sources)[number]>();
  for (const source of sources) {
    const id = aliases.get(source.info.id) ?? source.info.id;
    if (!visible.has(id) || source.info.id === id) visible.set(id, source);
  }
  return [...visible.values()];
}

type Source = ReturnType<typeof customerSources>[number];

type Tokens = Record<string, number | null>;
type Route = Source['route'];
const nanos = 1_000_000_000;
function costNanos(route: Route | undefined, model: string, started: number, tokens: Tokens) {
  if (!route) return null;
  const at = new Date(started).toISOString();
  try {
    const price =
      estimateProviderApiCost(route.baseUrl, route.billing, model, at, tokens) ??
      referenceRate(model, at, tokens, route.billing);
    const value = price && Math.round(price.amount * nanos);
    return price?.unit === 'USD' && value != null && Number.isSafeInteger(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}

export function supportsBudget(route: Route, models: string[]) {
  return models.every(
    (model) =>
      costNanos(route, model, Date.now(), { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 }) !==
      null,
  );
}

type DailyRow = {
  id: string;
  binding: string;
  today: number;
  day_tokens: number | null;
  day_nanos: number | null;
  day_pending: number;
};
const dayFields = `CASE WHEN day=date('now') THEN day_requests ELSE 0 END AS today,
 CASE WHEN day=date('now') THEN day_pending ELSE 0 END AS day_pending,day_tokens,day_nanos`;

// Only pre-upgrade keys need a bounded reconstruction before the first new admission.
// Counters then live independently of the rolling call history. Negative means unknown.
function dailyUsage(row: DailyRow) {
  if (!row.today) return { tokens: 0, cost: 0 };
  if (row.day_tokens !== null) return { tokens: row.day_tokens, cost: row.day_nanos ?? -1 };
  const calls = getDb()
    .prepare(
      `SELECT started_at,model,status,input_tokens,output_tokens,cached_tokens FROM customer_model_calls
 WHERE key_id=? AND started_at>=unixepoch(date('now'))*1000 ORDER BY id DESC LIMIT 1000`,
    )
    .all(row.id) as {
    started_at: number;
    model: string;
    status: string;
    input_tokens: number | null;
    output_tokens: number | null;
    cached_tokens: number | null;
  }[];
  if (calls.length < row.today) return { tokens: -1, cost: -1 };
  let route: Route | undefined;
  try {
    route = modelAccounts.route(row.binding);
  } catch {
    /* Removed accounts may have no pricing metadata. */
  }
  let tokens = 0,
    cost = 0;
  for (const c of calls) {
    if (c.input_tokens == null || c.output_tokens == null) {
      if (c.status === 'failed') continue;
      return { tokens: -1, cost: -1 };
    }
    tokens += c.input_tokens + c.output_tokens;
    const price = costNanos(route, c.model, c.started_at, {
      input_tokens: c.input_tokens,
      output_tokens: c.output_tokens,
      cached_input_tokens: c.cached_tokens,
    });
    cost = cost < 0 || price == null ? -1 : cost + price;
  }
  return { tokens, cost };
}

export function settleCustomerRequest(
  id: string,
  started: number,
  route: Route,
  model: string,
  usage: Tokens | undefined,
  rejected: boolean,
) {
  const tokens = usage ? usage.input_tokens! + usage.output_tokens! : rejected ? 0 : -1;
  const cost = usage ? (costNanos(route, model, started, usage) ?? -1) : rejected ? 0 : -1;
  getDb()
    .prepare(
      `UPDATE customer_model_keys SET day_pending=day_pending-1,
 day_tokens=CASE WHEN day_tokens<0 OR @tokens<0 THEN -1 ELSE day_tokens+@tokens END,
 day_nanos=CASE WHEN day_nanos<0 OR @cost<0 THEN -1 ELSE day_nanos+@cost END
 WHERE id=@id AND day=date(@started/1000,'unixepoch') AND day_pending>0`,
    )
    .run({ id, started, tokens, cost });
}

export function keyList(user: string) {
  return getDb()
    .prepare(
      `SELECT id,account,name,forwarding,binding,issuer=? AND revoked_at IS NULL AS can_edit,CASE WHEN issuer=? AND sealed_secret IS NOT NULL AND revoked_at IS NULL AND expires_at>? AND key_suffix IS NOT NULL THEN 'sk-octo-••••••••'||key_suffix END AS masked_key,
    issuer=? AND sealed_secret IS NULL AND revoked_at IS NULL AND expires_at>? AS can_restore,issuer=? AND sealed_secret IS NOT NULL AND revoked_at IS NULL AND expires_at>? AS can_reveal,created_at,expires_at,revoked_at,last_used_at,
    NULLIF(daily_limit,0) AS daily_limit,daily_token_limit,daily_usd_limit,concurrency_limit,${dayFields},
    requests,receipts,CASE WHEN receipts>0 THEN input_tokens END AS input_tokens,
    CASE WHEN receipts>0 THEN output_tokens END AS output_tokens,
    CASE WHEN cache_receipts=receipts AND receipts>0 THEN cached_tokens END AS cached_tokens,
    models FROM customer_model_keys ORDER BY (revoked_at IS NULL AND expires_at>?) DESC,created_at DESC LIMIT 1000`,
    )
    .all(user, user, Date.now(), user, Date.now(), user, Date.now(), Date.now())
    .map((row) => {
      const data = row as DailyRow &
        Record<string, unknown> & { models: string; account: string; can_edit: number };
      const { models, binding, day_tokens, day_nanos, day_pending, ...info } = data;
      const { tokens, cost } = dailyUsage(data);
      return {
        ...info,
        can_edit: !!info.can_edit,
        today_tokens: tokens < 0 ? null : tokens,
        today_usd: cost < 0 ? null : cost / nanos,
        pending: day_pending,
        can_restore: !!info.can_restore,
        can_reveal: !!info.can_reveal,
        models: JSON.parse(models) as string[],
      };
    });
}
export function issueCustomerKey(
  issuer: string,
  source: Source,
  input: {
    name: string;
    models: string[];
    days: number;
    daily_limit: number | null;
    daily_token_limit?: number | null;
    daily_usd_limit?: number | null;
    concurrency_limit: number;
    forwarding?: 'direct' | 'sdk';
  },
) {
  const db = getDb();
  if (
    (
      db
        .prepare('SELECT count(*) AS n FROM customer_model_keys WHERE revoked_at IS NULL AND expires_at>?')
        .get(Date.now()) as { n: number }
    ).n >= 1000
  )
    return;
  const id = randomBytes(12).toString('hex');
  const secret = issueModelSecret();
  const now = Date.now();
  db.prepare(
    `INSERT INTO customer_model_keys
    (id,issuer,account,binding,token_hash,sealed_secret,key_suffix,name,models,created_at,expires_at,daily_limit,concurrency_limit,daily_token_limit,daily_usd_limit,forwarding)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    issuer,
    source.info.id,
    source.binding,
    digest(secret),
    sealAgentSecret(secret, 'customer-model:' + id),
    secret.slice(-4),
    input.name,
    JSON.stringify(input.models),
    now,
    now + input.days * 86400000,
    input.daily_limit ?? 0,
    input.concurrency_limit,
    input.daily_token_limit ?? null,
    input.daily_usd_limit ?? null,
    input.forwarding ?? 'direct',
  );
  return { id, secret, base_url: source.info.base_url };
}

export function editCustomerKey(
  id: string,
  user: string,
  patch: {
    name?: string;
    models?: string[];
    daily_limit?: number | null;
    daily_token_limit?: number | null;
    daily_usd_limit?: number | null;
    concurrency_limit?: number;
    forwarding?: 'direct' | 'sdk';
    expires_at?: number;
  },
) {
  const db = getDb();
  const row = db
    .prepare(
      'SELECT issuer,account,binding,models,revoked_at,daily_usd_limit,expires_at FROM customer_model_keys WHERE id=?',
    )
    .get(id) as
    | {
        issuer: string;
        account: string;
        binding: string;
        models: string;
        revoked_at: number | null;
        daily_usd_limit: number | null;
        expires_at: number;
      }
    | undefined;
  if (!row) return { status: 404, error: '手动 Key 不存在' };
  if (row.issuer !== user) return { status: 403, error: '仅签发管理员可编辑' };
  if (row.revoked_at !== null) return { status: 409, error: '已作废的 Key 不可编辑' };
  const source = customerSources(user, row.binding).find((s) => s.info.id === row.account && s.info.enabled);
  if (!source) return { status: 403, error: '上游账号不可用' };
  if (patch.forwarding === 'sdk' && !source.route.acceptsSdk) return { status: 400, error: '账号不支持 SDK' };
  const models = patch.models ?? (JSON.parse(row.models) as string[]);
  if (models.some((m) => !source.info.models.some((o) => o.model === m)))
    return { status: 400, error: '包含未启用的模型' };
  if (
    (patch.daily_usd_limit === undefined ? row.daily_usd_limit : patch.daily_usd_limit) != null &&
    !supportsBudget(source.route, models)
  )
    return { status: 400, error: '所选模型缺少美元价格，请调整模型或清空金额上限' };
  return mainWrite(db, () => {
    const now = Date.now();
    if (
      patch.expires_at !== undefined &&
      row.expires_at <= now &&
      Number(
        db
          .prepare('SELECT count(*) FROM customer_model_keys WHERE revoked_at IS NULL AND expires_at>?')
          .pluck()
          .get(now),
      ) >= 1000
    )
      return { status: 409, error: '已达到有效手动 Key 上限' };
    // Only fields from the strict edit schema may be updated. Never touch secrets or counters.
    const fields: Record<string, unknown> = {};
    if (patch.name !== undefined) fields.name = patch.name;
    if (patch.models) fields.models = JSON.stringify(patch.models);
    if (patch.daily_limit !== undefined) fields.daily_limit = patch.daily_limit ?? 0;
    for (const name of ['forwarding', 'concurrency_limit', 'daily_token_limit', 'daily_usd_limit', 'expires_at'] as const)
      if (patch[name] !== undefined) fields[name] = patch[name];
    const assignments = Object.keys(fields)
      .map((k) => k + '=?')
      .join(',');
    const result = db
      .prepare(
        'UPDATE customer_model_keys SET ' + assignments + ' WHERE id=? AND issuer=? AND revoked_at IS NULL',
      )
      .run(...Object.values(fields), id, user);
    if (!result.changes) return { status: 409, error: 'Key 已变化，请刷新' };
    return { ok: true };
  });
}

export function lookupCustomerKey(token: string) {
  if (!/^sk-octo-[A-Za-z0-9_-]{43}$/.test(token)) return;
  return getDb()
    .prepare(
      `SELECT k.id,k.issuer,k.account,k.binding,k.models,k.forwarding,k.concurrency_limit FROM customer_model_keys k
    JOIN users u ON u.id=k.issuer WHERE token_hash=? AND revoked_at IS NULL
    AND expires_at>? AND u.role='admin' AND u.disabled=0`,
    )
    .get(digest(token), Date.now()) as
    | {
        id: string;
        issuer: string;
        account: string;
        binding: string;
        models: string;
        forwarding: 'direct' | 'sdk';
        concurrency_limit: number;
      }
    | undefined;
}

export function restoreCustomerKey(id: string, user: string, secret: string) {
  return (
    getDb()
      .prepare(
        `UPDATE customer_model_keys SET sealed_secret=?,key_suffix=?
    WHERE id=? AND issuer=? AND sealed_secret IS NULL AND revoked_at IS NULL AND expires_at>? AND token_hash=?`,
      )
      .run(
        sealAgentSecret(secret, 'customer-model:' + id),
        secret.slice(-4),
        id,
        user,
        Date.now(),
        digest(secret),
      ).changes === 1
  );
}

export function revealCustomerKey(id: string, user: string) {
  const row = getDb()
    .prepare(
      `SELECT issuer, sealed_secret, token_hash, revoked_at, expires_at
    FROM customer_model_keys WHERE id=?`,
    )
    .get(id) as
    | {
        issuer: string;
        sealed_secret: string | null;
        token_hash: string;
        revoked_at: number | null;
        expires_at: number;
      }
    | undefined;
  if (!row) return { status: 404, error: '手动 Key 不存在' };
  if (row.issuer !== user) return { status: 403, error: '仅签发管理员可查看密钥' };
  if (row.revoked_at !== null || row.expires_at <= Date.now() || !row.sealed_secret)
    return { status: 409, error: '旧版、过期或已作废的 Key 无法查看' };
  try {
    const secret = openAgentSecret(row.sealed_secret, 'customer-model:' + id);
    if (digest(secret) === row.token_hash) return { secret };
  } catch {
    /* Do not expose storage or credential details. */
  }
  return { status: 409, error: '密钥不可读取，请重新签发' };
}

export function customerClients(id: string) {
  const db = getDb();
  const key = db.prepare('SELECT requests FROM customer_model_keys WHERE id=?').get(id) as
    { requests: number } | undefined;
  if (!key) return;
  const clients = db
    .prepare(
      `SELECT ip,requests,probes, last_model,last_seen,
    CASE WHEN day=date('now') THEN day_requests ELSE 0 END AS today
    FROM customer_model_clients WHERE key_id=? ORDER BY last_seen DESC,ip`,
    )
    .all(id) as { requests: number }[];
  return { clients, unattributed: key.requests - clients.reduce((n, c) => n + c.requests, 0) };
}

// Keep at most 256 individual addresses per key. Preserve additional traffic
// in a single bucket. Model discovery is visible but never spends quota.
export function recordCustomerClient(id: string, ip: string, model?: string) {
  const db = getDb();
  const count = model ? 1 : 0;
  db.prepare(
    `INSERT INTO customer_model_clients(key_id,ip,day,day_requests,requests,probes,last_model,last_seen)
    VALUES(?, CASE WHEN EXISTS(SELECT 1 FROM customer_model_clients WHERE key_id=? AND ip=?)
      OR (SELECT count(*) FROM customer_model_clients WHERE key_id=?)<256 THEN ? ELSE 'other' END,
      date('now'),?,?,?,?,?)
    ON CONFLICT(key_id,ip) DO UPDATE SET
      day_requests=CASE WHEN day=excluded.day THEN day_requests+excluded.day_requests ELSE excluded.day_requests END,
      day=excluded.day, requests=requests+excluded.requests, probes=probes+excluded.probes,
      last_model=coalesce(excluded.last_model,last_model),last_seen=excluded.last_seen`,
  ).run(id, id, ip, id, ip, count, count, 1 - count, model ?? null, Date.now());
}

export const customerCallLimit = 1000;

export function reserveCustomerRequest(
  id: string,
  ip: string,
  model: string,
  protocol: string,
  stream: boolean,
  cacheSession: string,
  clientAgent: string | null,
) {
  const db = getDb();
  return mainWrite(db, () => {
    const row = db
      .prepare(
        `SELECT id,binding,daily_limit,daily_token_limit,daily_usd_limit,${dayFields}
 FROM customer_model_keys WHERE id=? AND revoked_at IS NULL AND expires_at>?`,
      )
      .get(id, Date.now()) as
      | (DailyRow & { daily_limit: number; daily_token_limit: number | null; daily_usd_limit: number | null })
      | undefined;
    if (!row || (row.daily_limit && row.today >= row.daily_limit)) return 'daily_limit';
    const { tokens, cost } = dailyUsage(row);
    if (row.daily_token_limit != null || row.daily_usd_limit != null) {
      if (row.day_pending) return 'usage_pending';
      if ((row.daily_token_limit != null && tokens < 0) || (row.daily_usd_limit != null && cost < 0))
        return 'usage_unknown';
      if (row.daily_token_limit != null && tokens >= row.daily_token_limit) return 'daily_token_limit';
      if (row.daily_usd_limit != null && cost >= Math.round(row.daily_usd_limit * nanos))
        return 'daily_usd_limit';
    }
    const started = Date.now();
    db.prepare(
      `UPDATE customer_model_keys SET requests=requests+1,day_requests=?,day_pending=?,day_tokens=?,day_nanos=?,
 day=date(?/1000,'unixepoch'),last_used_at=? WHERE id=?`,
    ).run(row.today + 1, row.day_pending + 1, tokens, cost, started, started, id);
    recordCustomerClient(id, ip, model);
    const call = db
      .prepare(
        'INSERT INTO customer_model_calls(key_id,started_at,ip,model,protocol,stream,cache_session,client_agent) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(id, started, ip, model, protocol, Number(stream), cacheSession, clientAgent ?? 'unknown');
    db.prepare('DELETE FROM customer_model_calls WHERE id<=?').run(Number(call.lastInsertRowid) - 20000);
    db.prepare(
      `DELETE FROM customer_model_calls WHERE key_id=? AND id<=(
      SELECT id FROM customer_model_calls WHERE key_id=? ORDER BY id DESC LIMIT 1 OFFSET ?)`,
    ).run(id, id, customerCallLimit);
    return { id: Number(call.lastInsertRowid), started };
  });
}

// Only normalize the routing hint. Preserve tool schema and history order on the wire.
function prefixContent(content: unknown) {
  if (!Array.isArray(content)) return content;
  const parts = content.map((part) =>
    part.type === 'input_image' ? { image: digest(part.image_url), detail: part.detail } : part.text,
  );
  return parts.length === 1 ? parts[0] : parts;
}

// Without a client conversation ID, only the initial prefix is stable on
// follow-ups. This hint never selects stored history or authorizes a caller.
function initialPrefix(payload: Record<string, unknown>) {
  const input = payload.input ?? payload.messages;
  const system = [];
  let firstUser = typeof input === 'string' ? input : undefined;
  if (Array.isArray(input)) {
    let leading = true;
    for (const item of input) {
      if (item.role === 'user') {
        firstUser = prefixContent(item.content);
        break;
      }
      if (leading && (item.role === 'system' || item.role === 'developer'))
        system.push([item.role, prefixContent(item.content)]);
      else leading = false;
    }
  }
  const tools = Array.isArray(payload.tools) && payload.tools.length ? payload.tools : undefined;
  const prefix = [payload.instructions || '', system, tools, firstUser];
  // Object field order may change when a client reconnects. Arrays retain their order.
  const canonical = JSON.stringify(prefix, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
  return { prefix: digest(canonical) };
}

// Use the same group for routing and diagnostics. Only the scoped, keyed label goes into the log.
export function customerCacheGroup(
  source: Source,
  keyId: string,
  payload: Record<string, unknown>,
  session: string,
) {
  const group = session.trim() || initialPrefix(payload);
  const affinity = digest(JSON.stringify(['customer', source.info.id, keyId, payload.model, group]));
  const tag = digest(deriveAgentSecret('customer-cache-session:' + affinity)).slice(0, 12);
  return { affinity, label: (typeof group === 'string' ? 'S-' : 'P-') + tag };
}

export async function forwardCustomerModel(
  source: Source,
  key: { id: string; issuer: string },
  payload: Record<string, unknown>,
  path: 'responses' | 'chat/completions',
  affinity: string,
  signal: AbortSignal,
  timing: ModelRequestTiming,
  turnState?: string | string[],
  sdk?: import('./model-source.js').SdkRoute,
  clientPreferences?: import('./model-source.js').ModelRequestOptions['clientPreferences'],
) {
  const route = source.route.billing?.modelProtocols
    ? modelAccounts.route(source.binding, {model:String(payload.model),customer:true}) : source.route;
  if (path === 'responses' || payload.prompt_cache_key !== undefined) payload.prompt_cache_key = affinity;
  if (path === 'responses') payload.store = false;
  else if (payload.stream) payload.stream_options = { include_usage: true };
  // Attribute the receipt by key without charging the issuer as the sender.
  if (route.send)
    return route.send(key.issuer, affinity, payload, signal, { cwd: '客户 API', customerKeyId: key.id }, { timing, turnState, sdk, clientPreferences });
  const url = providerApiUrl(route.baseUrl, path);
  const init = {
    method: 'POST',
    signal,
    redirect: 'error' as const,
    body: JSON.stringify(payload),
    headers: {
      authorization: 'Bearer ' + route.key,
      'content-type': 'application/json',
      accept: payload.stream ? 'text/event-stream' : 'application/json',
      ...upstreamSessionHeaders(affinity),
    },
  };
  return sendModelPost(url, init, init.body, timing);
}

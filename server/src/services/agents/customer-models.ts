import { randomBytes } from 'node:crypto';
import { isIPv4 } from 'node:net';
import { config } from '../../config.js';
import { openAgentSecret, sealAgentSecret } from './management-store.js';
import { getDb, mainWrite } from '../../db/index.js';
import { issueModelSecret, keyDigest as digest, modelBaseUrl } from './model-gateway.js';
import { modelAccounts } from './index.js';
import { keyInventory } from './api-keys.js';
import { canControlEnvironment } from './environment-access.js';
import { providerApiUrl } from './codex/provider-probe.js';
import { useChatCompletions } from './model-source.js';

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
      const { id, kind, environment, customerEligible } = modelAccounts.account(user, choice.id);
      if (!customerEligible || !canControlEnvironment(environment, user)) return [];
      const route = modelAccounts.route(choice.id);
      const models = choice.models.map((model) => ({
        model,
        protocol: useChatCompletions(route, model) ? 'chat/completions' : 'responses',
      }));
      const info = {
        id,
        name: kind === 'API' ? (labels?.get(choice.id) ?? choice.name) : choice.name,
        kind,
        models,
        enabled: models.length > 0,
        base_url: modelBaseUrl(customerOrigin()),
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
export function keyList(user: string) {
  return getDb()
    .prepare(
      `SELECT id,account,name,CASE WHEN issuer=? AND sealed_secret IS NOT NULL AND revoked_at IS NULL AND expires_at>? AND key_suffix IS NOT NULL THEN 'sk-octo-••••••••'||key_suffix END AS masked_key,
    issuer=? AND sealed_secret IS NULL AND revoked_at IS NULL AND expires_at>? AS can_restore,issuer=? AND sealed_secret IS NOT NULL AND revoked_at IS NULL AND expires_at>? AS can_reveal,created_at,expires_at,revoked_at,last_used_at,
    daily_limit,concurrency_limit,CASE WHEN day=date('now') THEN day_requests ELSE 0 END AS today,
    requests,receipts,CASE WHEN receipts>0 THEN input_tokens END AS input_tokens,
    CASE WHEN receipts>0 THEN output_tokens END AS output_tokens,
    CASE WHEN cache_receipts=receipts AND receipts>0 THEN cached_tokens END AS cached_tokens,
    models FROM customer_model_keys ORDER BY (revoked_at IS NULL AND expires_at>?) DESC,created_at DESC LIMIT 1000`,
    )
    .all(user, Date.now(), user, Date.now(), user, Date.now(), Date.now())
    .map((row) => {
      const { models, ...info } = row as Record<string, unknown> & { models: string; account: string };
      return {
        ...info,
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
    daily_limit: number;
    concurrency_limit: number;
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
    (id,issuer,account,binding,token_hash,sealed_secret,key_suffix,name,models,created_at,expires_at,daily_limit,concurrency_limit)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
    input.daily_limit,
    input.concurrency_limit,
  );
  return { id, secret, base_url: source.info.base_url };
}

export function lookupCustomerKey(token: string) {
  if (!/^sk-octo-[A-Za-z0-9_-]{43}$/.test(token)) return;
  return getDb()
    .prepare(
      `SELECT k.id,k.issuer,k.account,k.binding,k.models,k.concurrency_limit FROM customer_model_keys k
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
    return { status: 409, error: '旧版、过期或已撤销的 Key 无法查看' };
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

export function reserveCustomerRequest(
  id: string,
  ip: string,
  model: string,
  protocol: string,
  stream: boolean,
) {
  const db = getDb();
  return mainWrite(db, () => {
    const accepted =
      db
        .prepare(
          `UPDATE customer_model_keys SET requests=requests+1,
      day_requests=CASE WHEN day=date('now') THEN day_requests+1 ELSE 1 END,
      day=date('now'), last_used_at=?
      WHERE id=? AND revoked_at IS NULL AND expires_at>?
      AND (day IS NOT date('now') OR day_requests<daily_limit)`,
        )
        .run(Date.now(), id, Date.now()).changes === 1;
    if (!accepted) return;
    recordCustomerClient(id, ip, model);
    const call = db
      .prepare(
        'INSERT INTO customer_model_calls(key_id,started_at,ip,model,protocol,stream) VALUES(?,?,?,?,?,?)',
      )
      .run(id, Date.now(), ip, model, protocol, Number(stream));
    db.prepare('DELETE FROM customer_model_calls WHERE id<=?').run(Number(call.lastInsertRowid) - 20000);
    db.prepare(
      `DELETE FROM customer_model_calls WHERE key_id=? AND id<=(
      SELECT id FROM customer_model_calls WHERE key_id=? ORDER BY id DESC LIMIT 1 OFFSET 1000)`,
    ).run(id, id);
    return Number(call.lastInsertRowid);
  });
}

// Only normalize the routing hint. Preserve tool schema and history order on the wire.
function prefixContent(content: unknown) {
  if (!Array.isArray(content)) return content;
  const parts = content.map((part) => part.text);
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
      ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, value[key]]))
      : value,
  );
  return { prefix: digest(canonical) };
}

export async function forwardCustomerModel(
  source: Source,
  key: { id: string; issuer: string },
  payload: Record<string, unknown>,
  path: 'responses' | 'chat/completions',
  session: string,
  signal: AbortSignal,
) {
  const { route } = source;
  const group = session.trim() || initialPrefix(payload);
  const affinity = digest(JSON.stringify(['customer', source.info.id, key.id, payload.model, group]));
  if (path === 'responses' || payload.prompt_cache_key !== undefined) payload.prompt_cache_key = affinity;
  if (path === 'responses') payload.store = false;
  else if (payload.stream) payload.stream_options = { include_usage: true };
  // A customer request has no local project or agent user. Aggregate under
  // a stable label without disclosing the customer or charging the issuer.
  if (route.send) return route.send(key.issuer, affinity, payload, signal, { cwd: '客户 API' });
  return fetch(providerApiUrl(route.baseUrl, path), {
    method: 'POST',
    signal,
    redirect: 'error',
    body: JSON.stringify(payload),
    headers: {
      authorization: 'Bearer ' + route.key,
      'content-type': 'application/json',
      accept: payload.stream ? 'text/event-stream' : 'application/json',
      'session-id': affinity,
      session_id: affinity,
      conversation_id: affinity,
    },
  });
}

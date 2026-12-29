import { createHash, randomBytes } from 'node:crypto';
import { getDb } from '../../db/index.js';
import { config } from '../../config.js';
import { sharedApi } from './codex/shared-api.js';
import { subscriptionAccounts } from './codex/subscription.js';
import { readGrokCredential } from './codex/grok-subscription.js';
import { canControlEnvironment } from './environment-access.js';
import { deriveAgentSecret } from './management-store.js';
import { providerApiUrl } from './codex/provider-probe.js';
import { useChatCompletions } from './stdio/provider.js';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export function customerOrigin() {
  const configured = process.env.AGENTMANAGER_CUSTOMER_ORIGIN;
  if (!configured) return;
  try {
    const url = new URL(configured);
    if (url.protocol === 'https:' && url.origin === configured) return configured;
  } catch {
    /* Invalid configuration keeps loopback-only access. */
  }
}

// Only a separately approved subscription may be delegated to customers.
// Allowlisting the opaque account handle binds the approval to this login.
function licensed(id: string) {
  return !!getDb().prepare('SELECT 1 FROM customer_model_grants WHERE account=?').get(id);
}

export function customerSources(user: string, binding?: string) {
  const subscriptions = new Map(
    (!binding || binding.startsWith('provider:_sub_')
      ? subscriptionAccounts(user, binding?.slice(9))
      : []
    ).map((a) => ['provider:' + a.alias, a]),
  );
  return sharedApi.choices(user, binding).flatMap((choice) => {
    const sub = subscriptions.get(choice.id);
    const providerId = choice.id.slice('provider:'.length);
    if (providerId.startsWith('_sub_') && !sub) return [];
    const fields = sub ? undefined : sharedApi.metadata?.(choice.id);
    const grok = fields?.authMode === 'grok_subscription';
    if (!sub && !grok && fields?.authMode && fields.authMode !== 'api') return [];
    if (!canControlEnvironment(sub?.account ?? (providerId === 'native' ? 'native' : choice.id), user))
      return [];
    try {
      const route = sharedApi.route(choice.id);
      const login = sub?.email ?? (grok ? readGrokCredential(providerId)?.email : undefined);
      if ((grok || sub) && !login) return [];
      // Neither names nor raw credentials occur in customer URLs. A replacement
      // login or destination must not silently inherit an earlier customer's grant.
      const kind = sub ? 'Codex' : grok ? 'Grok' : 'API';
      const id = deriveAgentSecret(
        'customer-source:' +
          JSON.stringify([choice.id, kind, login, fields?.baseUrl ?? route.baseUrl, fields?.protocol]),
      ).slice(0, 24);
      const models = choice.models.map((model) => ({
        model,
        protocol: useChatCompletions(route, model) ? 'chat/completions' : 'responses',
      }));
      const info = {
        id,
        name: choice.name,
        kind,
        models,
        enabled: kind === 'API' || licensed(id),
        base_url:
          (customerOrigin() ?? 'http://127.0.0.1:' + config.port) + '/api/model-gateway/' + id + '/v1',
      };
      return [{ info, binding: choice.id, route }];
    } catch {
      return [];
    }
  });
}

type Source = ReturnType<typeof customerSources>[number];
export function keyList() {
  return getDb()
    .prepare(
      `SELECT id,account,name,created_at,expires_at,revoked_at,last_used_at,
    daily_limit,CASE WHEN day=date('now') THEN day_requests ELSE 0 END AS today,
    requests,receipts,CASE WHEN receipts>0 THEN input_tokens END AS input_tokens,
    CASE WHEN receipts>0 THEN output_tokens END AS output_tokens,
    CASE WHEN cache_receipts=receipts AND receipts>0 THEN cached_tokens END AS cached_tokens,
    models FROM customer_model_keys ORDER BY (revoked_at IS NULL AND expires_at>?) DESC,created_at DESC LIMIT 1000`,
    )
    .all(Date.now())
    .map((row) => {
      const { models, ...info } = row as Record<string, unknown> & { models: string };
      return { ...info, models: JSON.parse(models) as string[] };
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
  const secret = 'sk-octo-' + randomBytes(32).toString('base64url');
  const now = Date.now();
  db.prepare(
    `INSERT INTO customer_model_keys
    (id,issuer,account,binding,token_hash,name,models,created_at,expires_at,daily_limit)
    VALUES (?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    issuer,
    source.info.id,
    source.binding,
    digest(secret),
    input.name,
    JSON.stringify(input.models),
    now,
    now + input.days * 86400000,
    input.daily_limit,
  );
  return { id, secret, base_url: source.info.base_url };
}

export function lookupCustomerKey(token: string, account: string) {
  if (!/^sk-octo-[A-Za-z0-9_-]{43}$/.test(token)) return;
  return getDb()
    .prepare(
      `SELECT k.id,k.issuer,k.binding,k.models FROM customer_model_keys k
    JOIN users u ON u.id=k.issuer WHERE token_hash=? AND account=? AND revoked_at IS NULL
    AND expires_at>? AND u.role='admin' AND u.disabled=0`,
    )
    .get(digest(token), account, Date.now()) as
    { id: string; issuer: string; binding: string; models: string } | undefined;
}

// Reserve before forwarding. Concurrent requests cannot both take the last
// slot. A missing receipt remains visible and never causes a replay.
export function reserveCustomerRequest(id: string) {
  return (
    getDb()
      .prepare(
        `UPDATE customer_model_keys SET requests=requests+1,
    day_requests=CASE WHEN day=date('now') THEN day_requests+1 ELSE 1 END,
    day=date('now'), last_used_at=?
    WHERE id=? AND revoked_at IS NULL AND expires_at>?
    AND (day IS NOT date('now') OR day_requests<daily_limit)`,
      )
      .run(Date.now(), id, Date.now()).changes === 1
  );
}
export function recordCustomerUsage(id: string, tokens: Record<string, number | null>) {
  getDb()
    .prepare(
      `UPDATE customer_model_keys SET receipts=receipts+1,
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

export async function forwardCustomerModel(
  source: Source,
  key: { id: string; issuer: string },
  payload: Record<string, unknown>,
  path: 'responses' | 'chat/completions',
  session: string,
  signal: AbortSignal,
) {
  const { route } = source;
  const affinity = digest(JSON.stringify(['customer', source.info.id, key.id, payload.model, session]));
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
    },
  });
}

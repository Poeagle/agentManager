import { randomBytes } from 'node:crypto';
import { getDb } from '../../db/index.js';
import { issueModelSecret, keyDigest as digest, modelBaseUrl } from './model-gateway.js';
import { modelAccounts } from './model-accounts.js';
import { canControlEnvironment } from './environment-access.js';
import { providerApiUrl } from './codex/provider-probe.js';
import { useChatCompletions } from './model-source.js';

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

export function customerAliases() {
  return modelAccounts.gatewayAliases();
}

export function customerSources(user: string, binding?: string, aliases = binding ? undefined : customerAliases()) {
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
        name: choice.name,
        kind,
        models,
        enabled: kind === 'API' || licensed(id),
        base_url: modelBaseUrl(id, customerOrigin()),
      };
      return [{ info, binding: choice.id, route }];
    } catch {
      return [];
    }
  });
  // Scoped lookups must still resolve the exact address issued with a manual key.
  if (!aliases?.size) return sources;
  const visible = new Map<string,typeof sources[number]>();
  for (const source of sources) {
    const id = aliases.get(source.info.id) ?? source.info.id;
    if (!visible.has(id) || source.info.id === id) visible.set(id,source);
  }
  return [...visible.values()];
}

type Source = ReturnType<typeof customerSources>[number];
export function keyList() {
  return getDb()
    .prepare(
      `SELECT id,account,name,created_at,expires_at,revoked_at,last_used_at,
    daily_limit,concurrency_limit,CASE WHEN day=date('now') THEN day_requests ELSE 0 END AS today,
    requests,receipts,CASE WHEN receipts>0 THEN input_tokens END AS input_tokens,
    CASE WHEN receipts>0 THEN output_tokens END AS output_tokens,
    CASE WHEN cache_receipts=receipts AND receipts>0 THEN cached_tokens END AS cached_tokens,
    models FROM customer_model_keys ORDER BY (revoked_at IS NULL AND expires_at>?) DESC,created_at DESC LIMIT 1000`,
    )
    .all(Date.now())
    .map((row) => {
      const { models, ...info } = row as Record<string, unknown> & { models: string; account: string };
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
    (id,issuer,account,binding,token_hash,name,models,created_at,expires_at,daily_limit,concurrency_limit)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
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
    input.concurrency_limit,
  );
  return { id, secret, base_url: source.info.base_url };
}

export function lookupCustomerKey(token: string, account: string) {
  if (!/^sk-octo-[A-Za-z0-9_-]{43}$/.test(token)) return;
  return getDb()
    .prepare(
      `SELECT k.id,k.issuer,k.binding,k.models,k.concurrency_limit FROM customer_model_keys k
    JOIN users u ON u.id=k.issuer WHERE token_hash=? AND account=? AND revoked_at IS NULL
    AND expires_at>? AND u.role='admin' AND u.disabled=0`,
    )
    .get(digest(token), account, Date.now()) as
    { id: string; issuer: string; binding: string; models: string; concurrency_limit: number } | undefined;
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

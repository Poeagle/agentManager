import { getDb } from '../../db/index.js';
import { modelAccounts } from './index.js';
import { canControlEnvironment } from './environment-access.js';
import { sdkSettings } from './model-gateway.js';
import type { SdkPool } from './model-source.js';

type Target = { account: string; binding: string; user: string };
const pending = new Map<string, Promise<void>>();
const retained = new Map<string, SdkPool>();
const retryAfter = new Map<string, number>();
let timer: NodeJS.Timeout | undefined;
let running = false;

function authorized({ account, binding, user }: Target) {
  try {
    if (
      !running ||
      !getDb().prepare("SELECT 1 FROM users WHERE id=? AND role='admin' AND disabled=0").get(user)
    )
      return false;
    const source = modelAccounts.account(user, binding);
    return source.id === account && canControlEnvironment(source.environment, user, source.agent);
  } catch {
    return false;
  }
}

function enabled(account: string) {
  return !!getDb()
    .prepare(
      `SELECT 1 FROM model_sdk_settings WHERE account=? AND forwarding='sdk'
    UNION ALL SELECT 1 FROM customer_model_keys k JOIN users u ON k.issuer=u.id
    WHERE k.account=? AND k.forwarding='sdk' AND k.revoked_at IS NULL AND k.expires_at>?
      AND u.role='admin' AND u.disabled=0 LIMIT 1`,
    )
    .get(account, account, Date.now());
}

export function sdkInstanceState(pool: SdkPool | undefined, account: string) {
  const state = pool?.state(account) ?? 'idle';
  return state === 'idle' && pending.has(account) ? 'warming' : state;
}

// The foreground path always performs its own authorization. Keep speculative
// work bounded and off the request path, with no queued prompts or credentials.
function prepare(target: Target, pool: SdkPool) {
  const { account, user } = target;
  if (pending.has(account) || pending.size >= 2 || pool.state(account) !== 'idle') return;
  if ((retryAfter.get(account) ?? 0) > Date.now()) return;
  retryAfter.delete(account);
  const current = () => authorized(target) && enabled(account);
  const task = Promise.resolve()
    .then(async () => {
      if (!current()) return;
      await pool.prepare(user, account, sdkSettings(account), current);
      if (running && !enabled(account)) pool.retire(account);
      else pool.retain(account, retained.has(account));
    })
    .catch(() => {
      // Back off only automatic recovery. A real request can still start normally.
      if (retained.has(account)) retryAfter.set(account, Date.now() + 60000);
    })
    .finally(() => pending.delete(account));
  pending.set(account, task);
}

function refresh() {
  clearTimeout(timer);
  if (!running) return;
  try {
    if (!reconcile()) return;
  } catch {
    // A transient database lock must not stop recovery or fail a committed edit.
  }
  timer = setTimeout(refresh, 15000).unref();
}

function reconcile() {
  const rows = getDb()
    .prepare(
      `SELECT account,prewarm_user AS user,prewarm_binding AS binding
    FROM model_sdk_settings WHERE prewarm_user IS NOT NULL AND
      (forwarding='sdk' OR account IN (SELECT account FROM customer_model_keys
        WHERE forwarding='sdk' AND revoked_at IS NULL AND expires_at>?))
    ORDER BY rowid`,
    )
    .all(Date.now()) as Target[];
  const next = new Set<string>();
  for (const target of rows) {
    const { account, binding } = target;
    if (!enabled(account) || !authorized(target)) continue;
    const pool = modelAccounts.route(binding).sdkPool;
    if (!pool) continue;
    next.add(account);
    retained.set(account, pool);
    pool.retain(account, true);
    prepare(target, pool);
    if (next.size === 4) break;
  }
  for (const [account, pool] of retained) {
    if (next.has(account)) continue;
    retained.delete(account);
    retryAfter.delete(account);
    if (enabled(account)) pool.retain(account, false);
    else pool.retire(account);
  }
  // Only explicit standby settings need restart recovery, expiry and rotation.
  return rows.length > 0;
}

export function sdkSettingsChanged(account: string, binding: string, user?: string) {
  if (!running) return;
  try {
    const pool = modelAccounts.route(binding).sdkPool;
    if (!pool) return;
    retryAfter.delete(account);
    refresh();
    if (!enabled(account)) pool.retire(account);
    else if (user) prepare({ account, binding, user }, pool);
  } catch {
    /* A committed key edit must never depend on speculative preparation. */
  }
}

export function startSdkPrewarm() {
  running = true;
  refresh();
}

export async function stopSdkPrewarm() {
  running = false;
  clearTimeout(timer);
  retained.clear();
  retryAfter.clear();
  await Promise.allSettled([...pending.values()]);
}

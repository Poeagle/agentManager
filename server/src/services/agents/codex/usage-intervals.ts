import { getDb } from '../../../db/index.js';
import { usageStoredTimezone } from './usage-time-migration.js';
import { publishQuotaIntervals } from './quota-ledger.js';

// Keep the v3 table name for imported checkpoints. No files are written.
// The persisted marker keeps the earliest day due for recomputation across restarts.
export function markPendingIntervals(account: string, firstDay: string): void {
  getDb()
    .prepare(
      `INSERT INTO codex_usage_csv_pending(account,from_day,revision) VALUES(?,?,1)
   ON CONFLICT(account) DO UPDATE SET from_day=MIN(from_day,excluded.from_day),revision=revision+1`,
    )
    .run(account, firstDay);
}

export function pendingIntervals(account: string) {
  return getDb()
    .prepare('SELECT from_day,revision FROM codex_usage_csv_pending WHERE account=?')
    .get(account) as { from_day: string; revision: number } | undefined;
}

export function publishUsageIntervals(account: string, options: { rebuild?: boolean } = {}) {
  const db = getDb();
  let pending = pendingIntervals(account);
  publishQuotaIntervals(
    account,
    usageStoredTimezone(account),
    options.rebuild ? '0001-01-01' : pending?.from_day,
    (firstDay) => {
      markPendingIntervals(account, firstDay);
      pending = pendingIntervals(account);
    },
  );
  if (pending)
    db.prepare('DELETE FROM codex_usage_csv_pending WHERE account=? AND revision=?').run(
      account,
      pending.revision,
    );
}

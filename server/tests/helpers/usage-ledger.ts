import { getDb } from '../../src/db/index.js';
import { localHour } from '../../src/services/agents/codex/quota-ledger.js';
import { aggregateKey } from '../../src/services/agents/codex/usage-aggregates.js';
import { startUsageDatabase } from '../../src/services/agents/codex/usage-database.js';

export function seedUsageLedger(
  account: string,
  data: {
    timezone: string;
    history: unknown[][];
    current: unknown[][];
    observed?: unknown[][];
    source?: string;
    day: string;
    checkpoint: string;
    quota: unknown[];
  },
) {
  startUsageDatabase();
  const db = getDb(),
    hour = localHour(data.timezone);
  db.transaction(() => {
    for (const table of ['codex_usage_records', 'codex_usage_archived_aggregates', 'usage_legacy_hours'])
      db.prepare(`DELETE FROM ${table} WHERE account=?`).run(account);
    const save = db.prepare('INSERT INTO codex_usage_dedup_events VALUES(?,?,?,?,?,?,?,?,?,?)');
    const archive = db.prepare('INSERT OR IGNORE INTO codex_usage_archived_aggregates VALUES(?,?)');
    for (const [i, row] of [...data.history, ...data.current].entries()) {
      const [day, time, cwd, model, tier, tokens, , session, provider, bucket, at, id] = row as any[];
      save.run(
        account,
        id ?? String(i),
        day,
        cwd,
        model,
        tier,
        provider ?? null,
        JSON.stringify({ ...tokens, _timezone: data.timezone, _session: session }),
        bucket ?? hour(Date.parse(time)),
        at ?? time,
      );
      archive.run(account, aggregateKey({ day, cwd, model, tier }, tokens));
    }
    for (const [bucket, value] of data.observed ?? [])
      db.prepare('INSERT INTO usage_legacy_hours VALUES(?,?,?,?,?)').run(
        account,
        data.source ?? null,
        data.timezone,
        bucket,
        value,
      );
  })();
}

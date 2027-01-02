import type Database from 'better-sqlite3';
import { getDb } from '../../../db/index.js';
import { createUsageStorage, createUsageViews, usesUsageDatabase } from './usage-storage.js';
import { initAccountStatus } from './account-status.js';
import { initAccountUsage } from './account-usage.js';

// One row per changed UTC hour. The version is updated by every write,
// including a repair moving an observation between dates or accounts.
function installWindows(db: Database.Database) {
  const bucket = (prefix: string) => 'CAST(unixepoch(' + prefix + 'at) / 3600 AS INTEGER)';
  db.exec(`CREATE TABLE IF NOT EXISTS usage_hours(hour INTEGER,account TEXT,revision BLOB NOT NULL,
   PRIMARY KEY(hour,account)) WITHOUT ROWID;
   CREATE INDEX IF NOT EXISTS usage_hour_lookup ON codex_usage_records(account,${bucket('')}) WHERE day IS NOT NULL;
   INSERT OR IGNORE INTO usage_hours SELECT ${bucket('')},account,randomblob(12) FROM codex_usage_records
     WHERE day IS NOT NULL AND unixepoch(at) IS NOT NULL GROUP BY account,${bucket('')};`);
  for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
    const sides = op === 'INSERT' ? ['NEW'] : op === 'DELETE' ? ['OLD'] : ['OLD', 'NEW'];
    db.exec(`CREATE TRIGGER IF NOT EXISTS usage_hour_${op} AFTER ${op} ON codex_usage_records BEGIN
    ${sides
      .map(
        (side) => `INSERT INTO usage_hours SELECT ${bucket(side + '.')},${side}.account,randomblob(12)
       WHERE ${side}.day IS NOT NULL AND unixepoch(${side}.at) IS NOT NULL
       ON CONFLICT(hour,account) DO UPDATE SET revision=excluded.revision;`,
      )
      .join(' ')}
   END;`);
  }
}

export function startUsageDatabase() {
  const db = getDb();
  if (!usesUsageDatabase(db)) {
    db.transaction(() => {
      createUsageStorage(db);
      createUsageViews(db);
      db.exec(`CREATE INDEX IF NOT EXISTS codex_usage_detail_days ON codex_usage_records(account,day) WHERE day IS NOT NULL;
     CREATE INDEX IF NOT EXISTS usage_analysis_time ON codex_usage_records(julianday(at)) WHERE day IS NOT NULL;
     CREATE TABLE usage_legacy_hours(account TEXT,source TEXT,timezone TEXT,hour TEXT,value REAL,PRIMARY KEY(account,hour)) WITHOUT ROWID;
     CREATE TABLE usage_sqlite_generation(verified INTEGER NOT NULL);`);
      installWindows(db);
      db.exec('INSERT INTO usage_sqlite_generation VALUES(1)');
    })();
  }
  initAccountUsage();
  initAccountStatus();
}

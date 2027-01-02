import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { getDb } from '../../../db/index.js';
import { createUsageStorage, createUsageViews, usesUsageDatabase } from './usage-storage.js';
import { initAccountStatus } from './account-status.js';
import { initAccountUsage, initCollectorTables } from './account-usage.js';
import { engine } from '../usage-native.js';
import {
  archiveTables,
  dailyManifest,
  decodeCsv,
  readPart,
  receiptColumns,
  statePattern,
  usageCsvDirectory,
} from './usage-csv.js';

const checksum = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
const unpack = (v: unknown) =>
  v && typeof v === 'object' && 'hex' in v ? Buffer.from(String(v.hex), 'hex') : v;
const base = () => dirname(usageCsvDirectory(''));
const control = new Set(archiveTables.slice(0, -3));

function regular(path: string) {
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1) throw Error('Invalid usage migration source');
}

function accounts(db: Database.Database) {
  const ids = new Set(db.prepare('SELECT account FROM codex_csv_accounts').pluck().all() as string[]);
  // A manifest can have committed just before the account catalog insert.
  if (existsSync(base())) {
    if (!lstatSync(base()).isDirectory()) throw Error('Invalid usage archive');
    for (const dir of readdirSync(base(), { withFileTypes: true })) {
      if (!/^[a-f0-9]{64}$/.test(dir.name)) continue;
      if (!dir.isDirectory()) throw Error('Invalid usage partition');
      const file = join(base(), dir.name, 'manifest.json');
      if (!existsSync(file)) continue;
      regular(file);
      const { account, version } = JSON.parse(readFileSync(file, 'utf8'));
      if (version !== 3) continue;
      if (typeof account !== 'string' || usageCsvDirectory(account) !== join(base(), dir.name))
        throw Error('Invalid usage account');
      ids.add(account);
    }
  }
  return ids;
}

// The same decoder feeds the transaction and an independent read-only
// connection after commit. Check every field, including BLOBs and NULLs.
function transfer(db: Database.Database, ids: string[], check: boolean) {
  const files = new Map<string, string>();
  const insert = new Map<string, (values: unknown[]) => void>();
  for (const table of [...archiveTables, 'usage_legacy_hours', 'usage_legacy_summaries', 'usage_imports']) {
    const info = db.pragma('table_info(' + table + ')') as { name: string; pk: number }[];
    const fields =
      table === 'codex_usage_records' ? ['account', ...receiptColumns.slice(1)] : info.map((c) => c.name);
    const keys = info.filter((c) => c.pk).map((c) => c.name);
    if (!keys.length || fields.some((f) => !/^[a-z_]+$/.test(f))) throw Error('Invalid usage schema');
    const save = check
      ? null
      : db.prepare(`INSERT INTO ${table}(${fields}) VALUES(${fields.map(() => '?')})`);
    const read = check
      ? db.prepare(`SELECT ${fields} FROM ${table} WHERE ${keys.map((k) => k + '=?').join(' AND ')}`).raw()
      : null;
    insert.set(table, (values) => {
      if (values.length !== fields.length) throw Error('Unexpected usage record width');
      if (save) {
        save.run(...values);
        return;
      }
      const actual = read!.get(...keys.map((k) => values[fields.indexOf(k)])) as unknown[] | undefined;
      if (
        !actual ||
        values.some((v, i) =>
          Buffer.isBuffer(v)
            ? !Buffer.isBuffer(actual[i]) || !v.equals(actual[i] as Buffer)
            : v !== actual[i],
        )
      )
        throw Error('Usage verification failed for ' + table);
    });
  }
  for (const account of ids) {
    const root = usageCsvDirectory(account),
      path = join(root, 'manifest.json');
    if (!lstatSync(root).isDirectory()) throw Error('Invalid usage directory');
    regular(path);
    const hash = checksum(path);
    const manifest = dailyManifest(account);
    if (manifest?.version !== 3 || !manifest.state || !statePattern.test(manifest.state))
      throw Error('Missing verified usage generation');
    const part = (name: string) => {
      const file = join(root, name);
      regular(file);
      files.set(file, name.slice(-68, -4));
      return readPart(root, name);
    };
    for (const [name, values] of part(manifest.state)) {
      if (typeof name !== 'string' || !control.has(name) || !Array.isArray(values))
        throw Error('Invalid usage checkpoint');
      insert.get(name)!([account, ...values.map(unpack)]);
    }
    let records = 0,
      samples = 0,
      intervals = 0;
    for (const [day, pair] of Object.entries(manifest.dates)) {
      let seq = 0;
      for (const row of part(pair.usage)) {
        if (row[0] === 'summary') {
          insert.get('usage_legacy_summaries')!([account, day, seq++, JSON.stringify(row[1])]);
        } else {
          insert.get('codex_usage_records')!([account, ...row.slice(1).map(unpack)]);
          records++;
        }
      }
      for (const [kind, at, value, reset, email, identity] of part(pair.quota)) {
        if (kind === 'sample') {
          insert.get('codex_quota_samples')!([account, identity, email, at, reset, value]);
          samples++;
        } else if (kind === 'interval') {
          insert.get('codex_usage_intervals')!([account, identity, at, reset, value]);
          intervals++;
        } else if (kind === 'hour')
          insert.get('usage_legacy_hours')!([account, manifest.source, manifest.timezone, at, value]);
        else throw Error('Invalid quota record');
      }
    }
    insert.get('usage_imports')!([account, hash, records, samples, intervals]);
    files.set(path, hash);
  }
  const inbox = join(base(), 'pending');
  if (existsSync(inbox)) {
    if (!lstatSync(inbox).isDirectory()) throw Error('Invalid pending usage directory');
    for (const name of readdirSync(inbox)) {
      if (!/^[a-f0-9]{64}\.csv$/.test(name)) continue;
      const path = join(inbox, name);
      regular(path);
      const hash = checksum(path);
      if (hash !== name.slice(0, -4)) throw Error('Invalid pending quota checksum');
      const data = decodeCsv(readFileSync(path, 'utf8'));
      if (data.length !== 1 || data[0].length !== 6) throw Error('Invalid pending quota sample');
      const row = data[0];
      const prior = db
        .prepare('SELECT * FROM codex_quota_samples WHERE account=? AND checked_at=?')
        .raw()
        .get(row[0], row[3]);
      if (prior) {
        if (JSON.stringify(prior) !== JSON.stringify(row)) throw Error('Conflicting quota sample');
      } else insert.get('codex_quota_samples')!(row);
      files.set(path, hash);
    }
  }
  return files;
}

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
  const legacy = !!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='codex_csv_accounts'").get();
  const ids = legacy && !usesUsageDatabase(db) ? [...accounts(db)] : [];
  if (!usesUsageDatabase(db)) {
    db.transaction(() => {
      createUsageStorage(db);
      createUsageViews(db);
      initCollectorTables(db);
      initAccountStatus();
      db.exec(`CREATE INDEX IF NOT EXISTS codex_usage_detail_days ON codex_usage_records(account,day) WHERE day IS NOT NULL;
     CREATE INDEX IF NOT EXISTS usage_analysis_time ON codex_usage_records(julianday(at)) WHERE day IS NOT NULL;
     CREATE TABLE usage_legacy_hours(account TEXT,source TEXT,timezone TEXT,hour TEXT,value REAL,PRIMARY KEY(account,hour)) WITHOUT ROWID;
     CREATE TABLE usage_legacy_summaries(account TEXT,day TEXT,seq INTEGER,body TEXT,PRIMARY KEY(account,day,seq)) WITHOUT ROWID;
     CREATE TABLE usage_imports(account TEXT PRIMARY KEY,manifest TEXT,records INTEGER,samples INTEGER,intervals INTEGER) WITHOUT ROWID;
     CREATE TABLE usage_sqlite_generation(verified INTEGER NOT NULL);`);
      if (legacy) transfer(db, ids, false);
      installWindows(db);
      db.prepare('INSERT INTO usage_sqlite_generation VALUES(?)').run(legacy ? 0 : 1);
    })();
  }
  if (!db.prepare('SELECT verified FROM usage_sqlite_generation').pluck().get()) {
    const reader = new Database(db.name, { readonly: true, fileMustExist: true });
    let files: Map<string, string>;
    try {
      const imported = reader.prepare('SELECT account FROM usage_imports').pluck().all() as string[];
      files = transfer(reader, imported, true);
      for (const name of archiveTables) {
        if (reader.pragma('quick_check(' + name + ')', { simple: true }) !== 'ok')
          throw Error('Usage SQLite integrity check failed');
      }
    } finally {
      reader.close();
    }
    for (const [file, digest] of files) {
      regular(file);
      if (checksum(file) !== digest) throw Error('Usage source changed during migration');
    }
    initAccountUsage();
    initAccountStatus();
    db.exec('UPDATE usage_sqlite_generation SET verified=1');
    // Never remove a directory, an unrelated export or an unverified generation.
    for (const [file, digest] of files) {
      try {
        regular(file);
        if (checksum(file) === digest) unlinkSync(file);
      } catch {
        console.warn('Verified usage import retained a legacy source');
      }
    }
    console.info('Usage SQLite import verified');
  } else {
    initAccountUsage();
    initAccountStatus();
  }
  try {
    cleanLegacyUsage(db);
  } catch {
    console.warn('Legacy usage cleanup incomplete');
  }
}

// A verified import owns its previous generation too. A changed file, a
// link or an unrelated export must never be swept up by directory cleanup.
function cleanLegacyUsage(db: Database.Database) {
  const root = base();
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  const empty = (path: string) => {
    if (!readdirSync(path).length) rmdirSync(path);
  };
  const imported = db.prepare('SELECT account FROM usage_imports').pluck().all() as string[];
  if (!imported.length) return;
  for (const account of imported) {
    try {
      const dir = usageCsvDirectory(account);
      if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() || existsSync(join(dir, 'manifest.json')))
        continue;
      const previous = join(dir, 'manifest.previous.json');
      if (existsSync(previous)) {
        regular(previous);
        const digest = checksum(previous);
        const manifest = dailyManifest(account, true);
        if (manifest?.version !== 3 || !manifest.state || !statePattern.test(manifest.state)) continue;
        const names = new Set([
          manifest.state,
          ...Object.values(manifest.dates).flatMap((pair) => [pair.usage, pair.quota]),
        ]);
        const validated = new Map<string, string>();
        for (const name of names) {
          const path = join(dir, name);
          if (!existsSync(path)) continue;
          regular(path);
          if (checksum(path) !== name.slice(-68, -4)) throw Error('Modified legacy partition');
          validated.set(path, name.slice(-68, -4));
        }
        if (checksum(previous) !== digest) continue;
        for (const [path, expected] of validated) {
          regular(path);
          if (checksum(path) !== expected) throw Error('Modified legacy partition');
          unlinkSync(path);
        }
        unlinkSync(previous);
      }
      empty(dir);
    } catch {
      console.warn('Retained unverified previous usage generation');
    }
  }
  const reports = join(root, 'reports');
  if (lstatSync(reports, { throwIfNoEntry: false })?.isDirectory()) {
    for (const name of readdirSync(reports)) {
      if (!/^[a-f0-9]{64}\.report$/.test(name)) continue;
      try {
        const path = join(reports, name);
        regular(path);
        if (lstatSync(path).size > 128 * 1024 * 1024) continue;
        const text = engine?.readSnapshot(path) ?? readFileSync(path, 'utf8');
        const header = /^octoally-usage-report-1[234]:\d+\n([a-f0-9]{64})\n/.exec(text);
        if (!header) continue;
        const body = text.slice(header[0].length);
        const hash = (value: string) => createHash('sha256').update(value).digest('hex');
        if (hash(body) !== header[1]) continue;
        const report = JSON.parse(body);
        if (
          typeof report.key === 'string' &&
          name === hash(report.key) + '.report' &&
          Array.isArray(report.day?.rows) &&
          Array.isArray(report.hour?.rows)
        )
          unlinkSync(path);
      } catch {
        console.warn('Retained unreadable legacy usage report');
      }
    }
    empty(reports);
  }
  const pending = join(root, 'pending');
  if (lstatSync(pending, { throwIfNoEntry: false })?.isDirectory()) empty(pending);
  empty(root);
}

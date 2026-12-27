import type Database from 'better-sqlite3';
import { isDeepStrictEqual } from 'node:util';
import { createStatisticsStorage, createStatisticsViews, tokenColumns } from './statistics-storage.js';
import { binaryKey, createUsageStorage, createUsageViews, projectionTokens } from '../services/agents/codex/usage-storage.js';

const specs = [
  ['session_statistics_requests','source','request_id','source request_id generation position input_id tool_calls fact','fact'],
  ['session_statistics_items','source','item_id','source item_id position revision facts','facts'],
  ['codex_usage_event_ids','account','event_id','account event_id day timezone',''],
  ['codex_usage_dedup_events','account','event_key','account event_key day cwd model tier provider tokens hour at','tokens'],
] as const;

type Key = {a:string;b:string|Buffer};
type Row = Record<string,string|Buffer|number|null>;
const batchSize = 1000;

function oldTable(db: Database.Database, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

export function statisticsAlreadyConverted(db:Database.Database) {
  const view=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='view' AND name=?");
  return specs.every(([name])=>view.get(name)) &&
    ['statistics_receipts','statistics_messages','statistics_daily','codex_usage_records'].every(name=>oldTable(db,name));
}

function prepareBatch(db: Database.Database, [name,a,b,columns,json]: typeof specs[number]) {
  const keys = `(${a},${b})`;
  const available = new Set((db.prepare(`PRAGMA table_info(${name})`).all() as {name:string}[]).map(c=>c.name));
  const fields = columns.split(' ');
  const select = fields.map(k=>available.has(k)?k:k==='timezone'?"'UTC' AS timezone":`NULL AS ${k}`).join(',');
  const get = db.prepare(`SELECT ${select} FROM ${name} WHERE ${keys}=(?,?)`);
  const first = db.prepare(`SELECT ${select} FROM ${name} ORDER BY ${a},${b} LIMIT ${batchSize}`);
  const next = db.prepare(`SELECT ${select} FROM ${name} WHERE ${keys}>(?,?) ORDER BY ${a},${b} LIMIT ${batchSize}`);
  const cursor = db.prepare('SELECT a,b FROM statistics_cursor WHERE name=?');
  const save = db.prepare('INSERT OR REPLACE INTO statistics_cursor VALUES(?,?,?)');
  const insert = db.prepare(`INSERT INTO stage_${name} VALUES(${fields.map(()=>'?')})`);
  const detail = name==='codex_usage_dedup_events';
  const compare = db.prepare(detail
    ? `SELECT account,CASE typeof(event_id) WHEN 'blob' THEN lower(hex(event_id)) ELSE event_id END AS event_key,
       day,cwd,model,tier,provider,${projectionTokens} AS tokens,hour,at
       FROM codex_usage_records WHERE account=?1 AND event_id=${binaryKey('?2')} AND day IS NOT NULL`
    : `SELECT * FROM stage_${name} WHERE ${keys}=(?1,?2)`);
  const remove = db.prepare(detail
    ? `UPDATE codex_usage_records SET day=NULL,cwd=NULL,model=NULL,tier=NULL,provider=NULL,metadata=NULL,
        hour=NULL,at=NULL,legacy_key=NULL,request_key=NULL,expanded=NULL,${tokenColumns.map(k=>k+'=NULL')} WHERE account=?1 AND event_id=${binaryKey('?2')}`
    : `DELETE FROM stage_${name} WHERE ${keys}=(?1,?2)`);
  const orphan = detail && db.prepare(`DELETE FROM codex_usage_records WHERE account=?1 AND event_id=${binaryKey('?2')} AND seen_day IS NULL`);
  const dirty = db.prepare('SELECT a,b FROM statistics_dirty WHERE name=? LIMIT ?');
  const clear = db.prepare('DELETE FROM statistics_dirty WHERE name=? AND a=? AND b=?');

  function copy(row: Row) {
    insert.run(...fields.map(k=>row[k]));
    const out = compare.get({1:row[a],2:row[b]}) as Row;
    if (!out || fields.some(k => {
      if (row[k]===out[k]) return false;
      if (k===json) return !isDeepStrictEqual(JSON.parse(String(row[k])),JSON.parse(String(out[k])));
      return !isDeepStrictEqual(row[k],out[k]);
    })) throw Error(`Failed to verify ${name} migration`);
  }
  return {
    advance() {
      const last = cursor.get(name) as Key | undefined;
      const rows = (last ? next.all(last.a,last.b) : first.all()) as Row[];
      for (const row of rows) copy(row);
      const end = rows.at(-1);
      if (end) save.run(name,end[a],end[b]);
      return rows.length === batchSize;
    },
    reconcile() {
      const changed = dirty.all(name,batchSize) as Key[];
      for (const key of changed) {
        const args = {1:key.a,2:key.b};
        if (orphan) orphan.run(args);
        remove.run(args);
        const row = get.get(key.a,key.b) as Row | undefined;
        if (row) copy(row);
        clear.run(name,key.a,key.b);
      }
      return changed.length === batchSize;
    },
  };
}

// Keep v40 authoritative until cutover. Record edits even while this process is
// down. A committed cursor means every row through that key passed a round trip.
export function stageStatistics(db: Database.Database, yieldWriter: () => void = () => {}) {
  const legacy = specs.filter(([name])=>oldTable(db,name));
  if (!legacy.length) return;
  db.transaction(()=>{
    createStatisticsStorage(db);
    createStatisticsViews(db,true);
    createUsageStorage(db);
    createUsageViews(db,true);
    db.exec(`CREATE TABLE IF NOT EXISTS statistics_cursor(name TEXT PRIMARY KEY,a TEXT,b BLOB);
      CREATE TABLE IF NOT EXISTS statistics_dirty(name TEXT,a TEXT,b BLOB,PRIMARY KEY(name,a,b)) WITHOUT ROWID;`);
    for (const [name,a,b] of legacy) {
      for (const [action,side] of [['INSERT','NEW'],['DELETE','OLD'],['UPDATE','OLD'],['UPDATE','NEW']]) {
        db.exec(`CREATE TRIGGER IF NOT EXISTS track_${name}_${action}_${side} AFTER ${action} ON ${name} BEGIN
          INSERT INTO statistics_dirty VALUES('${name}',${side}.${a},${side}.${b}) ON CONFLICT DO NOTHING;
        END;`);
      }
    }
  }).immediate();
  for (const spec of legacy) {
    const batch = prepareBatch(db,spec);
    const advance = db.transaction(batch.advance);
    do { yieldWriter(); } while (advance.immediate());
    // Drain edits under a bounded lock. Cutover handles the remaining tail.
    const reconcile = db.transaction(batch.reconcile);
    do { yieldWriter(); } while (reconcile.immediate());
  }
}

export function installStatisticsStorage(db: Database.Database) {
  if (oldTable(db,'statistics_cursor')) {
    for (const spec of specs) {
      const [name] = spec;
      if (oldTable(db,name)) {
        const batch = prepareBatch(db,spec);
        while (batch.reconcile()) { /* final edits */ }
        const count = (table:string) => db.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
        if (count(name)!==count('stage_'+name)) throw Error(`Row count mismatch for ${name}`);
        db.exec(`DROP TABLE ${name}`);
      }
      db.exec(`DROP VIEW stage_${name}`);
    }
    db.exec('DROP TABLE statistics_cursor; DROP TABLE statistics_dirty');
  }
  createStatisticsStorage(db);
  createStatisticsViews(db);
  if(oldTable(db,'codex_csv_accounts'))return;
  createUsageStorage(db);
  createUsageViews(db);
  db.exec(`CREATE INDEX IF NOT EXISTS codex_usage_detail_days ON codex_usage_records(account,day) WHERE day IS NOT NULL`);
}

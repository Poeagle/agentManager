import { createHash } from 'node:crypto';
import type Database from 'better-sqlite3';
import {tokenColumns} from '../../../db/statistics-storage.js';

// A request may be known without a projection, or projected under a different
// identity during reconciliation. Preserve each side's membership independently.
export function createUsageStorage(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS codex_usage_records(
    account TEXT NOT NULL,event_id BLOB NOT NULL,seen_day TEXT,timezone TEXT,
    day TEXT,cwd TEXT,model TEXT,tier TEXT,provider TEXT,hour TEXT,at TEXT,
    ${tokenColumns.map(k=>k+' INTEGER')},metadata TEXT,legacy_key BLOB,request_key BLOB,expanded INTEGER,
    PRIMARY KEY(account,event_id),
    CHECK(seen_day IS NOT NULL OR day IS NOT NULL),
    CHECK(day IS NULL OR (cwd IS NOT NULL AND metadata IS NOT NULL))
  ) WITHOUT ROWID`);
}

export function needsUsageHourBackfill(db: Database.Database, account: string) {
  return db.prepare('SELECT hour_backfilled FROM codex_usage_dedup_status WHERE account=?').pluck().get(account) === 0;
}

export function usageRequestKey(requestId: unknown) {
  return typeof requestId === 'string' && /^[!-~]{1,256}$/.test(requestId)
    ? createHash('sha256').update(JSON.stringify(['request', requestId])).digest('hex') : null;
}

export function binaryKey(expr: string) {
  return `CASE WHEN length(${expr})=64 AND ${expr} NOT GLOB '*[^a-f0-9]*' THEN unhex(${expr}) ELSE ${expr} END`;
}

const hashes = ['legacy_key','request_key'];
// Preserve absent, null and non-canonical extension fields in metadata.
const readMetadata = hashes.reduce((sql,k) =>
  `CASE WHEN ${k} IS NULL THEN ${sql} ELSE json_set(${sql},'$._${k}',lower(hex(${k}))) END`, 'metadata');
const digest = (k:string) => {
  const value = `json_extract(NEW.tokens,'$._${k}')`;
  return `CASE WHEN length(${value})=64 AND ${value} NOT GLOB '*[^a-f0-9]*' THEN unhex(${value}) END`;
};
export const projectionTokens = `CASE WHEN expanded THEN json_set(${readMetadata},${tokenColumns.map(k=>`'$.${k}',${k}`)}) ELSE metadata END`;

export function createUsageViews(db: Database.Database, staging = false, partitioned=false) {
  const target=partitioned?'codex_usage_live':'codex_usage_records';
  const ids = (staging?'stage_':'')+'codex_usage_event_ids';
  const events = (staging?'stage_':'')+'codex_usage_dedup_events';
  const fields = ['day','cwd','model','tier','provider','hour','at',...tokenColumns,'metadata','legacy_key','request_key','expanded'];
  const full = tokenColumns.map(k=>`json_type(NEW.tokens,'$.${k}') IS NOT NULL`).join(' AND ');
  const paths = tokenColumns.map(k=>`'$.${k}'`);
  const key = binaryKey('NEW.event_key');
  db.exec(`
    CREATE VIEW IF NOT EXISTS ${ids} AS SELECT account,event_id,seen_day AS day,timezone
      FROM codex_usage_records WHERE seen_day IS NOT NULL;
    CREATE VIEW IF NOT EXISTS ${events} AS SELECT account,
      CASE typeof(event_id) WHEN 'blob' THEN lower(hex(event_id)) ELSE event_id END AS event_key,
      day,cwd,model,tier,provider,
      ${projectionTokens} AS tokens,
      hour,at FROM ${partitioned?'usage_dated':'codex_usage_records'} WHERE day IS NOT NULL;
    CREATE TRIGGER IF NOT EXISTS ${ids}_insert INSTEAD OF INSERT ON ${ids} BEGIN
      SELECT RAISE(ABORT,'Duplicate usage identity') WHERE EXISTS(
        SELECT 1 FROM ${target} WHERE account=NEW.account AND event_id=NEW.event_id AND seen_day IS NOT NULL);
      INSERT INTO ${target}(account,event_id,seen_day,timezone) VALUES(NEW.account,NEW.event_id,NEW.day,COALESCE(NEW.timezone,'UTC'))
        ON CONFLICT(account,event_id) DO UPDATE SET seen_day=excluded.seen_day,timezone=excluded.timezone;
    END;
    CREATE TRIGGER IF NOT EXISTS ${ids}_delete INSTEAD OF DELETE ON ${ids} BEGIN
      DELETE FROM ${target} WHERE account=OLD.account AND event_id=OLD.event_id AND day IS NULL;
      UPDATE ${target} SET seen_day=NULL,timezone=NULL WHERE account=OLD.account AND event_id=OLD.event_id;
    END;
    CREATE TRIGGER IF NOT EXISTS ${events}_delete INSTEAD OF DELETE ON ${events} BEGIN
      DELETE FROM ${target} WHERE account=OLD.account AND event_id=${binaryKey('OLD.event_key')} AND seen_day IS NULL;
      UPDATE ${target} SET ${fields.map(k=>k+'=NULL')} WHERE account=OLD.account AND event_id=${binaryKey('OLD.event_key')};
    END;
  `);
  for (const action of ['INSERT','UPDATE']) db.exec(`
    CREATE TRIGGER IF NOT EXISTS ${events}_${action} INSTEAD OF ${action} ON ${events} BEGIN
      INSERT INTO ${target}(account,event_id,${fields}) VALUES(NEW.account,${key},
        NEW.day,NEW.cwd,NEW.model,NEW.tier,NEW.provider,NEW.hour,NEW.at,
        ${paths.map(path=>`json_extract(NEW.tokens,${path})`)},
        CASE WHEN ${full} THEN json_remove(NEW.tokens,${paths},
          ${hashes.map(k=>`CASE WHEN ${digest(k)} IS NOT NULL THEN '$._${k}' ELSE '$[0]' END`)})
          ELSE NEW.tokens END,${hashes.map(digest)},${full})
      ON CONFLICT(account,event_id) DO UPDATE SET ${fields.map(k=>{
        const keep = action==='INSERT' && (k==='hour'||k==='at');
        return k+'='+(keep ? `COALESCE(excluded.${k},${k})` : `excluded.${k}`);
      })};
    END;
  `);
}

// The marker is committed with all imported accounts. Workers open their own
// read-only connections, so they must detect the same storage generation.
const sqlConnections=new WeakSet<Database.Database>();
export function usesUsageDatabase(db:Database.Database){
 if(sqlConnections.has(db))return true;
 if(!db.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='usage_sqlite_generation'").get())return false;
 sqlConnections.add(db);
 return true;
}

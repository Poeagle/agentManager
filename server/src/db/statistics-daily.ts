import {statisticsSchemas} from './statistics-database.js';
import type Database from 'better-sqlite3';
import {tokenColumns} from './statistics-storage.js';

const fields = ['requests','tool_calls','tool_rounds',...tokenColumns,'amount','priced'];
const sum = (key:string) => `CASE WHEN ${key} IS NOT NULL OR excluded.${key} IS NOT NULL
  THEN coalesce(${key},0)+coalesce(excluded.${key},0) END`;
const day = 86_400_000;
const aggregate = (schema:string)=> `INSERT INTO ${schema}.statistics_daily
  SELECT at_ms/${day},source,template,min(at_ms),max(at_ms),count(*),sum(tool_calls),sum(tool_calls>0),
    ${tokenColumns.map(k=>`sum(${k})`)},sum(amount),count(amount),daily_evidence_total(details,${tokenColumns}) FROM ${schema}.statistics_receipts
  WHERE at_ms IS NOT NULL AND inherited IS NOT 1`;
const group = ' GROUP BY at_ms/86400000,source,template';

// Roll up by immutable source and pricing snapshot. Owners, projects and access
// rights are resolved when reading so revocation also applies to older days.
export function installDailyStatistics(db: Database.Database) {
  const backfill = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='statistics_daily'").get();
  if(!backfill&&!db.prepare("SELECT 1 FROM pragma_table_info('statistics_daily') WHERE name='evidence'").get()){
    db.transaction(()=>{
      db.exec(`ALTER TABLE statistics_daily ADD COLUMN evidence TEXT;
        DROP TRIGGER IF EXISTS daily_append;
        INSERT OR IGNORE INTO statistics_day_changes SELECT day,source FROM statistics_daily
          WHERE day>=CAST(unixepoch()/86400 AS INTEGER)-2`);
    })();
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS statistics_daily(
      day INTEGER,source TEXT REFERENCES session_statistics_sources(source) ON DELETE CASCADE,
      template INTEGER REFERENCES statistics_templates(id),first_ms INTEGER,last_ms INTEGER,
      requests INTEGER,tool_calls INTEGER,tool_rounds INTEGER,${tokenColumns.map(k=>k+' INTEGER')},
      amount REAL,priced INTEGER,evidence TEXT,PRIMARY KEY(day,source,template)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS statistics_daily_by_source ON statistics_daily(source,day);
    CREATE TABLE IF NOT EXISTS statistics_day_changes(
      day INTEGER,source TEXT REFERENCES session_statistics_sources(source) ON DELETE CASCADE,
      PRIMARY KEY(day,source)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS daily_append AFTER INSERT ON statistics_receipts
    WHEN NEW.at_ms IS NOT NULL AND NEW.inherited IS NOT 1 BEGIN
      INSERT INTO statistics_daily VALUES(NEW.at_ms/${day},NEW.source,NEW.template,NEW.at_ms,NEW.at_ms,
        1,NEW.tool_calls,NEW.tool_calls>0,${tokenColumns.map(k=>'NEW.'+k)},NEW.amount,NEW.amount IS NOT NULL,
        daily_evidence_add(NULL,NEW.details,${tokenColumns.map(k=>'NEW.'+k)}))
      ON CONFLICT(day,source,template) DO UPDATE SET
        first_ms=min(first_ms,excluded.first_ms),last_ms=max(last_ms,excluded.last_ms),
        evidence=CASE WHEN evidence IS NOT NULL THEN daily_evidence_add(evidence,NEW.details,${tokenColumns.map(k=>'NEW.'+k)}) END,
        ${fields.map(k=>k+'='+sum(k))};
    END;
  `);
  if (backfill) db.exec(aggregate('main')+group);
  for (const action of ['UPDATE','DELETE']) {
    const sides = action==='UPDATE' ? ['OLD','NEW'] : ['OLD'];
    db.exec(`CREATE TRIGGER IF NOT EXISTS daily_${action} AFTER ${action} ON statistics_receipts BEGIN
      ${sides.map(side=>`INSERT INTO statistics_day_changes SELECT ${side}.at_ms/${day},source
        FROM session_statistics_sources WHERE source=${side}.source AND ${side}.at_ms IS NOT NULL
          AND ${side}.inherited IS NOT 1 ON CONFLICT DO NOTHING;`).join('\n')}
    END;`);
  }
}

// Recompute corrected days once after a bulk reprice or source replacement.
// Repeated subtraction of floating-point charges would lose precision.
export function refreshDailyStatistics(db: Database.Database, limit: 1 | 16 = 16) {
  let done=0;
  for(const schema of statisticsSchemas(db)){
    if(!db.prepare(`SELECT 1 FROM ${schema}.statistics_day_changes LIMIT 1`).get())continue;
    done+=db.transaction(()=>{
      db.exec(`DELETE FROM ${schema}.statistics_day_changes WHERE 0`);
      const clear=db.prepare(`DELETE FROM ${schema}.statistics_daily WHERE day=? AND source=?`);
      const rebuild=db.prepare(aggregate(schema)+' AND source=? AND at_ms>=? AND at_ms<?'+group);
      const remove=db.prepare(`DELETE FROM ${schema}.statistics_day_changes WHERE day=? AND source=?`);
      const batch=db.prepare(`SELECT day,source FROM ${schema}.statistics_day_changes ORDER BY day DESC LIMIT ?`)
        .all(limit-done) as {day:number;source:string}[];
      for(const row of batch){
        clear.run(row.day,row.source);
        rebuild.run(row.source,row.day*day,(row.day+1)*day);
        remove.run(row.day,row.source);
      }
      return batch.length;
    })();
    if(done===limit)break;
  }
  return done;
}

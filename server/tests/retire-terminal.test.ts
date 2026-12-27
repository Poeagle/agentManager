import Database from 'better-sqlite3';
import { it, expect } from 'vitest';
import { createTestDatabase } from './helpers/database.js';
import { closeDb, getDb, initDb } from '../src/db/index.js';
import { splitStatistics } from '../src/db/statistics-database.js';

const caches = () => getDb().prepare("SELECT name FROM main.sqlite_schema WHERE tbl_name IN ('pty_output','session_snapshots')").pluck().all();

it('does not create terminal storage', () => {
  const f = createTestDatabase();
  try { expect(caches()).toEqual([]); } finally { f.cleanup(); }
});

it.each([41,42])('retires replay while preserving session records on v%i and restart', async version => {
  const f = createTestDatabase();
  try {
    const db=getDb();
    if(version===42) splitStatistics(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS pty_output(id INTEGER PRIMARY KEY,session_id TEXT,seq INTEGER,data TEXT,created_at TEXT);
      CREATE TABLE IF NOT EXISTS session_snapshots(session_id TEXT PRIMARY KEY,cols INTEGER,rows INTEGER,rendered TEXT,created_at TEXT);
      CREATE INDEX IF NOT EXISTS idx_pty_output_session_seq ON pty_output(session_id,seq);
      INSERT INTO sessions(id,task,mode,status,agent_id,native_session_id) VALUES
        ('a','Terminal','terminal','completed','codex','native-1'),('b','chat','session','completed','claude','native-2');
      INSERT INTO pty_output(session_id,seq,data) VALUES ('a',1,'output'),('b',1,'other');
      INSERT INTO session_snapshots(session_id,cols,rows,rendered) VALUES ('a',80,24,'one'),('b',90,25,'two');
    `);
    const history="SELECT id,mode,status,native_session_id FROM sessions WHERE id IN ('a','b') ORDER BY id";
    const original=db.prepare(history).all();
    for(let i=0;i<2;i++){
      closeDb();
      await initDb();
      expect(caches()).toEqual([]);
      expect(getDb().prepare(history).all()).toEqual(original);
      expect(getDb().pragma('user_version',{simple:true})).toBe(version);
    }
  } finally { f.cleanup(); }
});

it('keeps both tables intact when another table depends on replay', async () => {
  const f=createTestDatabase();
  try {
    getDb().exec(`CREATE TABLE pty_output(id INTEGER PRIMARY KEY);
      CREATE TABLE session_snapshots(session_id TEXT PRIMARY KEY);
      CREATE TABLE keep(id TEXT REFERENCES session_snapshots(session_id) ON DELETE CASCADE);
      INSERT INTO session_snapshots VALUES ('a');
      INSERT INTO keep VALUES ('a');`);
    closeDb();
    await expect(initDb()).rejects.toThrow('rolled back');
    const db=new Database(f.path,{readonly:true});
    try {
      for(const table of ['pty_output','session_snapshots','keep']){
        expect(db.prepare('SELECT count(*) FROM '+table).pluck().get()).toBe(table==='pty_output'?0:1);
      }
    } finally { db.close(); }
  } finally { f.cleanup(); }
});

import {afterEach, expect, it} from 'vitest';
import {createUser} from '../src/auth.js';
import {closeDb, getDb, initDb} from '../src/db/index.js';
import {createTestDatabase} from './helpers/database.js';

let cleanup: (() => void) | undefined;
afterEach(()=>cleanup?.());

it('repairs the missing watch rechecks column at the current schema version without losing data', async () => {
  const fixture=createTestDatabase(); cleanup=fixture.cleanup;
  const db=getDb();
  // Standalone and already-upgraded installations both exercise this path.
  db.exec('CREATE TABLE IF NOT EXISTS platform_ai_project_notification_watches (rule_id TEXT,session_id TEXT, failures INTEGER NOT NULL DEFAULT 0)');
  const columns=db.prepare('PRAGMA table_info(platform_ai_project_notification_watches)').all() as Array<{name:string}>;
  if(columns.some(column=>column.name==='rechecks')) db.exec('ALTER TABLE platform_ai_project_notification_watches DROP COLUMN rechecks');
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE name='platform_ai_project_notifications'").get()) {
    const user=createUser({username:'owner',password:'password1',role:'admin'}).id;
    db.prepare("INSERT INTO projects(id,name,path,owner_id) VALUES ('project','Project',?,?)").run(fixture.dir,user);
    db.exec("INSERT INTO sessions(id,project_id,task,status) VALUES ('tab','project','Task','running')");
    db.prepare("INSERT INTO platform_ai_conversations(id,user_id,external_chat_id,external_user_id) VALUES ('conversation',?,'chat','sender')").run(user);
    db.prepare("INSERT INTO platform_ai_project_notifications(id,user_id,project_id,recipient_id,conversation_id,since_ms) VALUES ('rule',?,'project','recipient','conversation',0)").run(user);
  }
  db.prepare("INSERT INTO platform_ai_project_notification_watches(rule_id,session_id,failures) VALUES ('rule','tab',2)").run();
  const version=db.pragma('user_version',{simple:true});
  closeDb(); await initDb();
  expect(getDb().prepare("SELECT rechecks,failures FROM platform_ai_project_notification_watches WHERE rule_id='rule'").get()).toEqual({rechecks:0,failures:2});
  expect(getDb().pragma('user_version',{simple:true})).toBe(version);
  closeDb(); await initDb();
  expect(getDb().prepare("SELECT COUNT(*) AS count FROM platform_ai_project_notification_watches").get()).toEqual({count:1});
});

it('adds the notification reply mapping to an existing current-version database without losing messages',async ()=>{
 const fixture=createTestDatabase();cleanup=fixture.cleanup;const db=getDb();
 const user=createUser({username:'owner',password:'password1',role:'admin'}).id;
 db.prepare("INSERT INTO platform_ai_conversations(id,user_id,external_chat_id,external_user_id) VALUES('kept',?,'chat','user')").run(user);
 db.exec("INSERT INTO platform_ai_messages(id,conversation_id,external_id,role,content) VALUES('message','kept','external','user','preserved')");
 db.exec('DROP TABLE platform_ai_reply_routes');closeDb();await initDb();
 expect(getDb().prepare("SELECT content FROM platform_ai_messages WHERE id='message'").get()).toEqual({content:'preserved'});
 expect(getDb().prepare('PRAGMA table_info(platform_ai_reply_routes)').all()).toEqual(expect.arrayContaining([expect.objectContaining({name:'native_id'}),expect.objectContaining({name:'turn_key'})]));
 closeDb();await initDb();expect(getDb().prepare('SELECT count(*) n FROM platform_ai_messages').get()).toEqual({n:1});
});

it('installs the QQ reference index on existing stores and removes links with their source receipts',async ()=>{
  const fixture=createTestDatabase();cleanup=fixture.cleanup;
  const user=createUser({username:'owner',password:'password1',role:'admin'}).id;
  getDb().prepare("INSERT INTO platform_ai_conversations(id,user_id,external_chat_id,external_user_id) VALUES('kept',?,'chat','user')").run(user);
  getDb().exec(`INSERT INTO platform_ai_messages(id,conversation_id,external_id,role,content) VALUES('message','kept','external','user','preserved');
    INSERT INTO platform_ai_outbox(id,conversation_id,dedupe_key,content) VALUES('out','kept','reply:message','answer');
    DROP TABLE platform_ai_qq_refs`);
  closeDb();await initDb();
  expect(getDb().prepare('SELECT count(*) n FROM platform_ai_qq_refs').get()).toEqual({n:0});
  getDb().exec(`INSERT INTO platform_ai_qq_refs(conversation_id,ref_idx,message_id) VALUES('kept','src','message');
    INSERT INTO platform_ai_qq_refs(conversation_id,ref_idx,outbox_id,sent_part) VALUES('kept','sent','out','answer')`);
  closeDb();await initDb();
  expect(getDb().prepare('SELECT count(*) n FROM platform_ai_qq_refs').get()).toEqual({n:2});
  getDb().exec("DELETE FROM platform_ai_outbox WHERE id='out'");
  expect(getDb().prepare('SELECT ref_idx FROM platform_ai_qq_refs').all()).toEqual([{ref_idx:'src'}]);
  getDb().exec("DELETE FROM platform_ai_messages WHERE id='message'");
  expect(getDb().prepare('SELECT count(*) n FROM platform_ai_qq_refs').get()).toEqual({n:0});
});

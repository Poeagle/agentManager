import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { config } from '../src/config.js';
import { closeDb, getDb, initDb } from '../src/db/index.js';
import { startWalCheckpointWorker } from '../src/db/wal-checkpoint.js';
import { createSession, createUser, getSessionUser } from '../src/auth.js';
import { createTestDatabase } from './helpers/database.js';
import { knowledgeReadCounts, recordKnowledgeRead } from '../src/services/knowledge-usage.js';
import { managedPlatformPrefix, saveManagedKnowledgeContext, sessionAgentContext } from '../src/services/agents/session.js';
import { MEMORY_TITLE_NOTICE } from '../src/shared/conversation-context.js';

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

it('checkpoints committed writes off the request connection and resumes after a reader releases its snapshot', async () => {
  const fixture = createTestDatabase();
  cleanup = fixture.cleanup;
  const db = getDb();
  db.exec('CREATE TABLE checkpoint_fixture (payload TEXT)');
  const threshold = db.pragma('wal_autocheckpoint', { simple: true });
  const warn = vi.fn();
  const stop = startWalCheckpointWorker(db, warn);
  const reader = new Database(fixture.path, { readonly: true });
  try {
    await vi.waitFor(() => expect(db.pragma('wal_autocheckpoint', { simple: true })).toBe(0));
    reader.exec('BEGIN');
    const count = reader.prepare('SELECT count(*) AS n FROM checkpoint_fixture');
    expect(count.get()).toEqual({ n: 0 });
    const marker = 'separate-thread-checkpoint-test';
    db.prepare('INSERT INTO checkpoint_fixture VALUES (?)').run(marker);
    expect(count.get()).toEqual({ n: 0 });
    expect(readFileSync(fixture.path).includes(marker)).toBe(false);
    reader.exec('COMMIT');
    await vi.waitFor(() => expect(readFileSync(fixture.path).includes(marker)).toBe(true), { timeout: 5000 });
    expect(warn).not.toHaveBeenCalled();
  } finally {
    reader.close();
    await stop();
  }
  expect(db.pragma('wal_autocheckpoint', { simple: true })).toBe(threshold);
});

describe('database schema and durable session identity', () => {
  it('checks foreign keys during schema repair and keeps enforcement on after a normal restart', () => {
    ({cleanup} = createTestDatabase());
    const pragma = vi.spyOn(Database.prototype, 'pragma');
    closeDb();
    initDb();
    expect(pragma).not.toHaveBeenCalledWith('foreign_key_check');
    expect(getDb().pragma('foreign_keys', {simple:true})).toBe(1);
    expect(() => getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES ('p','P','/tmp/p','missing-user')").run())
      .toThrow(/FOREIGN KEY constraint failed/);

    getDb().exec('DROP TRIGGER sessions_agent_identity_insert');
    closeDb();
    initDb();
    expect(pragma).toHaveBeenCalledWith('foreign_key_check');
  });

  it('adds reviewed sharing to existing databases at the current schema version',()=>{
    const fixture=createTestDatabase();cleanup=fixture.cleanup;
    getDb().exec(`DROP INDEX idx_session_isolated_recipient;
      ALTER TABLE session_user_access DROP COLUMN shared_history;
      ALTER TABLE session_user_access DROP COLUMN source_session_id`);
    closeDb();initDb();
    expect(getDb().prepare('SELECT source_session_id,shared_history FROM session_user_access').all()).toEqual([]);
    expect(getDb().pragma('index_list(session_user_access)')).toContainEqual(expect.objectContaining({name:'idx_session_isolated_recipient',unique:1}));
  });

  it('migrates old project tool grants without reducing the owner or expanding members',()=>{
    const fixture=createTestDatabase();cleanup=fixture.cleanup;
    const owner=createUser({username:'migration-owner',password:'password1'});
    const member=createUser({username:'migration-member',password:'password1'});
    getDb().prepare("INSERT INTO projects(id,name,path,owner_id) VALUES('permissions','Project','/tmp/permissions',?)").run(owner.id);
    for(const user of [owner,member])getDb().prepare(`INSERT INTO project_user_access(project_id,user_id,can_session,can_terminal,session_clients,granted_by)
      VALUES('permissions',?,1,0,'["claude"]',?)`).run(user.id,owner.id);
    getDb().exec('DROP TABLE session_user_access; ALTER TABLE project_user_access DROP COLUMN access_level; PRAGMA user_version=34;');
    closeDb();initDb();
    const rows=getDb().prepare("SELECT user_id,access_level FROM project_user_access WHERE project_id='permissions'").all() as Array<{user_id:string;access_level:string}>;
    expect(rows).toEqual(expect.arrayContaining([{user_id:owner.id,access_level:'delete'},{user_id:member.id,access_level:'write'}]));
    expect(getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_user_access'").get()).toBeTruthy();
  });
  it('preserves a managed platform prefix across catalog updates and server restarts', () => {
    const fixture = createTestDatabase();
    cleanup = fixture.cleanup;
    const session = { id: 'legacy-knowledge', cli_type: 'claude' };
    const nativeId = 'stored-native-id';
    const identity = '<octoally_tab_identity>\nStable agent instructions\n</octoally_tab_identity>';
    const notice = (title: string) => `<octoally_knowledge>\n${MEMORY_TITLE_NOTICE}\n{"project":["${title}"],"platform":[]}\n</octoally_knowledge>`;
    const original = identity + '\n\n' + notice('Original title');
    const updated = identity + '\n\n' + notice('Updated title');
    getDb().exec(`
      ALTER TABLE managed_knowledge_context DROP COLUMN platform_prefix;
      PRAGMA user_version=33;
      INSERT INTO sessions(id, task, cli_type, native_session_id) VALUES ('legacy-knowledge', 'Fixture', 'claude', 'stored-native-id');
    `);
    getDb().prepare('INSERT INTO managed_knowledge_context (session_id, native_id, notice) VALUES (?, ?, ?)')
      .run(session.id, nativeId, notice('Original title'));
    closeDb();
    initDb();
    expect(managedPlatformPrefix(session.id, nativeId, updated)).toBe(original);
    saveManagedKnowledgeContext(sessionAgentContext(session, { platformToolInstructions: updated }), nativeId);
    closeDb();
    initDb();
    expect(managedPlatformPrefix(session.id, nativeId, updated)).toBe(original);
    expect(managedPlatformPrefix(session.id, 'fresh-native-id', updated)).toBe(updated);
  });
  it('adds durable Agent knowledge reads to a v32 database', () => {
    const fixture = createTestDatabase();
    cleanup = fixture.cleanup;
    getDb().exec('DROP TABLE managed_knowledge_context; DROP TABLE knowledge_read_counts; PRAGMA user_version=32;');
    closeDb();
    initDb();
    const scope = { scope: 'platform' } as const;
    expect(recordKnowledgeRead(scope, 'memory', 'fixture')).toBe(1);
    expect(recordKnowledgeRead(scope, 'memory', 'fixture')).toBe(2);
    closeDb();
    initDb();
    const count = knowledgeReadCounts(scope, ['fixture']);
    expect(count('memory', 'fixture')).toBe(2);
    expect(count('skill', 'fixture')).toBe(0);
  });
  it('adds agent lineage when opening an existing v30 database and preserves it on restart', () => {
    const fixture = createTestDatabase();
    cleanup = fixture.cleanup;
    getDb().exec(`
      INSERT INTO sessions(id,task) VALUES ('parent','Keep parent'), ('child','Keep child');
      DROP INDEX session_usage_children;
      DROP TABLE session_tab_usage_sources;
      ALTER TABLE sessions DROP COLUMN parent_session_id;
      PRAGMA user_version=30;
    `);
    closeDb();
    initDb();
    expect(getDb().prepare("SELECT task,parent_session_id FROM sessions WHERE id='child'").get())
      .toEqual({ task: 'Keep child', parent_session_id: null });
    getDb().exec("UPDATE sessions SET parent_session_id='parent' WHERE id='child'");
    closeDb();
    initDb();
    expect(getDb().prepare("SELECT parent_session_id FROM sessions WHERE id='child'").get())
      .toEqual({ parent_session_id: 'parent' });
  });
  it('adds durable manual notification dismissal to v28 without changing existing notices',()=>{
    const fixture=createTestDatabase();cleanup=fixture.cleanup;
    const user=createUser({username:'dismiss-migration',password:'password1'});
    getDb().prepare("INSERT INTO sessions(id,task,status,created_by_user_id) VALUES('notice-migration','old','running',?)").run(user.id);
    getDb().prepare("INSERT INTO notifications(user_id,session_id,native_id,source_id,kind,state,title,body,read_at,created_at,updated_at) VALUES(?,'notice-migration','native','result','result','info','完成','保留正文','2026-11-17T00:00:00Z','2026-11-17T00:00:00Z','2026-11-17T00:00:00Z')").run(user.id);
    getDb().exec('ALTER TABLE notifications DROP COLUMN dismissed_at; PRAGMA user_version=28');closeDb();initDb();
    expect(getDb().prepare('SELECT body,read_at,dismissed_at FROM notifications').get()).toEqual({body:'保留正文',read_at:'2026-11-17T00:00:00Z',dismissed_at:null});
    getDb().prepare("UPDATE notifications SET dismissed_at='2026-11-17T01:00:00Z'").run();closeDb();initDb();
    expect(getDb().prepare('SELECT dismissed_at FROM notifications').get()).toEqual({dismissed_at:'2026-11-17T01:00:00Z'});
  });
  it('migrates v36 schedules without cascading into runs and channel links', () => {
    const fixture = createTestDatabase(); cleanup = fixture.cleanup;
    const user = createUser({ username: 'schedule-migration', password: 'password1' });
    const db = getDb();
    db.prepare("INSERT INTO projects(id,name,path,owner_id) VALUES ('project','Project',?,?)").run(fixture.dir, user.id);
    db.prepare("INSERT INTO platform_ai_conversations(id,user_id,external_chat_id,external_user_id) VALUES ('chat',?,'manager:chat',?)").run(user.id, user.id);
    const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name='scheduled_tasks'").pluck().get() as string;
    db.pragma('foreign_keys = OFF');
    db.exec(`DROP TABLE scheduled_tasks;
      ${schema.replace('project_id TEXT REFERENCES', 'project_id TEXT NOT NULL REFERENCES')};
      PRAGMA user_version = 36;`);
    db.pragma('foreign_keys = ON');
    db.prepare(`INSERT INTO scheduled_tasks(id,user_id,project_id,name,prompt,schedule_kind,schedule_value,target_type)
      VALUES ('schedule',?,'project','Project task','Inspect','daily','09:00','new')`).run(user.id);
    db.exec(`INSERT INTO scheduled_task_runs(id,task_id,trigger,scheduled_for,status) VALUES ('run','schedule','scheduled','2026-12-05','success');
      INSERT INTO platform_ai_schedule_links(schedule_id,conversation_id) VALUES ('schedule','chat');
      INSERT INTO platform_ai_schedule_receipts(run_id,baseline_cursor) VALUES ('run',12);`);
    closeDb(); initDb();
    expect(getDb().prepare('SELECT project_id, name FROM scheduled_tasks').get()).toEqual({ project_id: 'project', name: 'Project task' });
    expect(getDb().prepare('SELECT task_id,status FROM scheduled_task_runs').get()).toEqual({ task_id: 'schedule', status: 'success' });
    expect(getDb().prepare('SELECT conversation_id FROM platform_ai_schedule_links').get()).toEqual({ conversation_id: 'chat' });
    expect(getDb().prepare('SELECT baseline_cursor FROM platform_ai_schedule_receipts').get()).toEqual({ baseline_cursor: 12 });
    expect(getDb().pragma('foreign_key_check')).toEqual([]);
    expect(getDb().pragma('foreign_keys', { simple: true })).toBe(1);
    getDb().prepare("DELETE FROM projects WHERE id='project'").run();
    expect(getDb().prepare('SELECT id FROM scheduled_task_runs').all()).toEqual([]);
    expect(getDb().prepare('SELECT schedule_id FROM platform_ai_schedule_links').all()).toEqual([]);
    expect(getDb().prepare('SELECT run_id FROM platform_ai_schedule_receipts').all()).toEqual([]);
  });
  it('preserves v35 channel history and fences previously attempted model operations', () => {
    const fixture = createTestDatabase(); cleanup = fixture.cleanup;
    const user = createUser({username:'channel-migration',password:'password1'});
    const db = getDb();
    db.exec('DROP INDEX idx_platform_ai_conversation_session; ALTER TABLE platform_ai_conversations DROP COLUMN session_id; PRAGMA user_version=35');
    db.prepare("INSERT INTO platform_ai_conversations(id,user_id,external_chat_id,external_user_id) VALUES('manager',?,'manager:manager',?)").run(user.id,user.id);
    db.exec(`INSERT INTO platform_ai_messages(id,conversation_id,external_id,role,content,status,checkpoint) VALUES
      ('used','manager','first','user','旧消息','processing','[{"role":"user"}]'),
      ('waiting','manager','second','user','等待中的消息','queued','[]'),
      ('reply','manager','used','assistant','已保存的回复','done','[]')`);
    closeDb(); initDb();
    expect(getDb().prepare('SELECT id,status,content FROM platform_ai_messages ORDER BY rowid').all()).toEqual([
      {id:'used',status:'failed',content:'旧消息'}, {id:'waiting',status:'queued',content:'等待中的消息'},
      {id:'reply',status:'done',content:'已保存的回复'},
    ]);
    expect(getDb().prepare("SELECT session_id FROM platform_ai_conversations WHERE id='manager'").get()).toEqual({session_id:null});
    expect(readdirSync(fixture.dir).some(file => file.includes('.pre-v40-'))).toBe(true);
  });
  it('adds input provenance to v26 without reclassifying historical messages',()=>{
    const fixture=createTestDatabase();cleanup=fixture.cleanup;
    getDb().prepare("INSERT INTO sessions(id,task,status) VALUES('legacy-source','old','running')").run();
    getDb().exec('DROP TABLE conversation_input_sources; PRAGMA user_version=26');closeDb();initDb();
    expect(getDb().prepare("SELECT task FROM sessions WHERE id='legacy-source'").get()).toEqual({task:'old'});
    expect(getDb().prepare('SELECT count(*) n FROM conversation_input_sources').get()).toEqual({n:0});
    expect(getDb().pragma('user_version',{simple:true})).toBe(40);
  });
  it('upgrades existing queued deletions from version 31 without consuming them', () => {
    const fixture = createTestDatabase();
    cleanup = fixture.cleanup;
    const latest = getDb();
    latest.exec("INSERT INTO sessions(id,task,status) VALUES('old-history','old','completed')");
    latest.exec("INSERT INTO session_record_deletions(session_id,state) VALUES('old-history','pending')");
    latest.exec('DROP INDEX idx_session_record_deletions_archive; ALTER TABLE session_record_deletions DROP COLUMN archive_tab_id; ALTER TABLE session_record_deletions DROP COLUMN close_tab; PRAGMA user_version=31');
    closeDb();
    initDb();
    expect(getDb().prepare('SELECT session_id,state,archive_tab_id,close_tab FROM session_record_deletions').get())
      .toEqual({session_id:'old-history',state:'pending',archive_tab_id:null,close_tab:0});
  });
  it('upgrades a v25 database with per-user Engine access without changing existing policies',()=>{
    const fixture=createTestDatabase();cleanup=fixture.cleanup;
    const user=createUser({username:'engine-v25',password:'password1'});
    getDb().exec('DROP TABLE agent_environment_user_access; PRAGMA user_version=25');closeDb();initDb();
    expect(getDb().prepare('SELECT count(*) AS n FROM agent_environment_user_access').get()).toEqual({n:0});
    expect(getDb().prepare('SELECT id FROM users WHERE id=?').get(user.id)).toEqual({id:user.id});
    expect(getDb().pragma('user_version',{simple:true})).toBe(40);
  });
  it('upgrades version 24 schedules with Engine and model fields without losing data',()=>{
    const fixture=createTestDatabase();cleanup=fixture.cleanup;
    const user=createUser({username:'schedule-v24',password:'password1'});
    const db=getDb();
    db.prepare("INSERT INTO projects(id,name,path) VALUES('migration-project','Keep',?)").run(fixture.dir);
    db.prepare("INSERT INTO scheduled_tasks(id,user_id,project_id,name,prompt,schedule_kind,schedule_value,target_type) VALUES('migration-task',?,'migration-project','Keep','task','daily','09:00','new')").run(user.id);
    db.exec('ALTER TABLE scheduled_tasks DROP COLUMN new_environment_id; ALTER TABLE scheduled_tasks DROP COLUMN new_model_preference; PRAGMA user_version=24');
    closeDb();initDb();
    expect(getDb().prepare("SELECT name,new_environment_id,new_model_preference FROM scheduled_tasks WHERE id='migration-task'").get()).toEqual({name:'Keep',new_environment_id:null,new_model_preference:null});
    expect(getDb().pragma('user_version',{simple:true})).toBe(40);
  });
  it('adds API keys to a version 23 database without losing login sessions',()=>{
    const fixture=createTestDatabase();cleanup=fixture.cleanup;
    const user=createUser({username:'api-upgrade-owner',password:'password1'}),token=createSession(user.id);
    getDb().exec('DROP TABLE api_keys; PRAGMA user_version = 23');closeDb();initDb();
    expect(getSessionUser(token)?.id).toBe(user.id);
    expect(getDb().prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='api_keys'").get()).toBeTruthy();
    expect(getDb().pragma('user_version',{simple:true})).toBe(40);
  });
  it.each([22,23])('repairs actual legacy identity columns at version %s while preserving the native conversation and login',version=>{
    const fixture=createTestDatabase();cleanup=fixture.cleanup;
    const user=createUser({username:'identity-upgrade-owner',password:'password1'}),token=createSession(user.id);
    const db=getDb(),native='019ff001-3434-7434-8434-343434343434';
    db.prepare("INSERT INTO projects(id,name,path) VALUES('identity-project','Keep',?)").run(fixture.dir);
    db.prepare("INSERT INTO sessions(id,project_id,task,status,cli_type,codex_session_id,created_by_user_id) VALUES('legacy-identity','identity-project','Keep task','running','codex',?,?)").run(native,user.id);
    db.prepare("INSERT INTO conversation_attachments(session_id,client_id,input_key,input_text,attachments) VALUES('legacy-identity','keep-attachment','key','keep','[]')").run();
    db.exec('DROP TRIGGER sessions_agent_identity_insert; DROP TRIGGER sessions_agent_identity_legacy; DROP INDEX session_usage_native_owner; DROP INDEX statistics_claude_sessions; ALTER TABLE sessions DROP COLUMN agent_id; ALTER TABLE sessions DROP COLUMN native_session_id;');
    db.pragma(`user_version = ${version}`);closeDb();initDb();
    expect(getSessionUser(token)?.id).toBe(user.id);
    expect(getDb().prepare("SELECT id,task,status,cli_type,codex_session_id,agent_id,native_session_id FROM sessions WHERE id='legacy-identity'").get()).toEqual({id:'legacy-identity',task:'Keep task',status:'running',cli_type:'codex',codex_session_id:native,agent_id:'codex',native_session_id:native});
    expect(getDb().prepare("SELECT count(*) n FROM conversation_attachments WHERE session_id='legacy-identity'").get()).toEqual({n:1});
    expect(getDb().prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'sessions_agent_identity_%'").all()).toHaveLength(2);
    const backups=readdirSync(fixture.dir).filter(name=>name.includes('.pre-v40-'));expect(backups.length).toBeGreaterThan(0);
    getDb().prepare("UPDATE sessions SET codex_session_id=? WHERE id='legacy-identity'").run('019ff001-5656-7565-8565-565656565656');
    expect(getDb().prepare("SELECT native_session_id FROM sessions WHERE id='legacy-identity'").get()).toEqual({native_session_id:'019ff001-5656-7565-8565-565656565656'});
    closeDb();initDb();expect(readdirSync(fixture.dir).filter(name=>name.includes('.pre-v40-'))).toEqual(backups);
  });
  it('adds separate attachment storage to v18 while keeping sessions and login valid',()=>{
    const fixture=createTestDatabase();cleanup=fixture.cleanup;
    const user=createUser({username:'attachment-owner',password:'password1'}),token=createSession(user.id);
    getDb().prepare("INSERT INTO projects(id,name,path) VALUES('p','Keep','/tmp/attachment-migration')").run();
    getDb().prepare("INSERT INTO sessions(id,project_id,task,status) VALUES('s','p','Keep task','running')").run();
    getDb().exec('DROP TABLE conversation_attachments');getDb().pragma('user_version = 18');closeDb();initDb();
    expect(getSessionUser(token)?.id).toBe(user.id);expect(getDb().prepare("SELECT task,status FROM sessions WHERE id='s'").get()).toEqual({task:'Keep task',status:'running'});
    expect(getDb().prepare('SELECT COUNT(*) n FROM conversation_attachments').get()).toEqual({n:0});
    expect(getDb().pragma('user_version',{simple:true})).toBe(40);expect(readdirSync(fixture.dir).some(file=>file.includes('.pre-v40-'))).toBe(true);
  });
  it('removes retired browser configuration from v11 without losing projects, sessions, login or other agent state', () => {
    const database = createTestDatabase();
    cleanup = database.cleanup;
    const user = createUser({ username: 'browser-owner', password: 'password1' });
    const token = createSession(user.id);
    const db = getDb();
    db.exec('ALTER TABLE projects ADD COLUMN default_web_url TEXT');
    db.prepare(`INSERT INTO projects (id,name,path,session_prompt,color,default_web_url) VALUES ('p','Project','/tmp/browser-project','keep prompt','#123456','https://example.com')`).run();
    db.prepare(`INSERT INTO sessions (id,project_id,task,status,mode,created_by_user_id) VALUES ('s','p','keep session','running','terminal',?)`).run(user.id);
    const tabs = {
      terminalInstances: [{ id: 's', label: 'Terminal 1', customLabel: 'Investigation' }], activeTerminalId: null,
      terminalLabels: { s: 'Investigation' }, hiddenSessionIds: ['hidden'], explorerInstances: [{ id: 'files', label: 'Files' }],
      webPageInstances: [{ id: 'web', label: 'Preview', url: 'https://example.com' }], activeWebPageId: 'web',
    };
    db.prepare(`INSERT INTO user_ui_state (user_id,key,value) VALUES (?,'project:p',?)`).run(user.id, JSON.stringify(tabs));
    db.prepare(`INSERT INTO user_ui_state (user_id,key,value) VALUES (?,'project:corrupt','not-json')`).run(user.id);
    db.pragma('user_version = 11');
    closeDb();
    initDb();
    expect(getSessionUser(token)?.id).toBe(user.id);
    expect(getDb().prepare('SELECT name,session_prompt,color FROM projects WHERE id = ?').get('p')).toEqual({ name: 'Project', session_prompt: 'keep prompt', color: '#123456' });
    expect(getDb().prepare('SELECT task,status FROM sessions WHERE id = ?').get('s')).toEqual({ task: 'keep session', status: 'running' });
    expect((getDb().prepare('PRAGMA table_info(projects)').all() as Array<{ name: string }>).map((item) => item.name)).not.toContain('default_web_url');
    const state = getDb().prepare(`SELECT value FROM user_ui_state WHERE user_id = ? AND key = 'project:p'`).get(user.id) as { value: string };
    const { webPageInstances: _web, activeWebPageId: _active, ...retained } = tabs;
    expect(JSON.parse(state.value)).toEqual(retained);
    expect(getDb().prepare(`SELECT value FROM user_ui_state WHERE key = 'project:corrupt'`).get()).toEqual({ value: 'not-json' });
    const backup = readdirSync(database.dir).find((file) => file.includes('.pre-v40-') && file.endsWith('.bak'));
    expect(backup).toBeDefined();
    const original = new Database(join(database.dir, backup!), { readonly: true });
    try { expect(original.prepare('SELECT default_web_url FROM projects WHERE id = ?').get('p')).toEqual({ default_web_url: 'https://example.com' }); }
    finally { original.close(); }
  });
  it('adds daily execution windows to v7 while preserving existing schedules and login sessions', () => {
    const database = createTestDatabase();
    cleanup = database.cleanup;
    const user = createUser({ username: 'schedule-owner', password: 'password1' });
    const token = createSession(user.id);
    getDb().prepare("INSERT INTO projects (id,name,path) VALUES ('p','Project','/tmp/migration-project')").run();
    getDb().prepare(`INSERT INTO scheduled_tasks (id,user_id,project_id,name,prompt,schedule_kind,schedule_value,next_run_at,target_type) VALUES ('legacy',?,'p','Existing','keep','interval','30','2099-01-01T09:00:00.000Z','new')`).run(user.id);
    getDb().exec('ALTER TABLE scheduled_tasks DROP COLUMN daily_start_time; ALTER TABLE scheduled_tasks DROP COLUMN daily_end_time;');
    getDb().pragma('user_version = 7');
    closeDb();
    initDb();
    expect(getSessionUser(token)?.id).toBe(user.id);
    expect(getDb().prepare('SELECT enabled,next_run_at,daily_start_time,daily_end_time FROM scheduled_tasks WHERE id = ?').get('legacy')).toEqual({
      enabled: 1, next_run_at: '2099-01-01T09:00:00.000Z', daily_start_time: null, daily_end_time: null,
    });
    expect(readdirSync(database.dir).filter((file) => file.endsWith('.bak'))).toHaveLength(1);
  });
  it('creates native identity and per-user UI state columns', () => {
    ({ cleanup } = createTestDatabase());
    const db = getDb();
    const sessionColumns = db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>;
    expect(sessionColumns.map((column) => column.name)).toEqual(expect.arrayContaining([
      'claude_session_id',
      'codex_session_id',
      'cli_type',
      'terminal_cols',
      'terminal_rows',
    ]));

    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>;
    expect(tables.map((table) => table.name)).toContain('user_ui_state');
    expect(tables.map((table) => table.name)).toEqual(expect.arrayContaining([
      'scheduled_tasks',
      'scheduled_task_runs',
    ]));
    const scheduledTaskColumns = db.prepare('PRAGMA table_info(scheduled_tasks)').all() as Array<{ name: string }>;
    expect(scheduledTaskColumns.map((column) => column.name)).toEqual(expect.arrayContaining([
      'stop_at',
      'daily_stop_time',
      'daily_stop_at',
      'daily_start_time',
      'daily_end_time',
      'start_conditions',
      'daily_stop_conditions',
      'condition_unmet_policy',
      'daily_paused_until',
      'waiting_reason',
      'max_successful_runs',
      'quota_remaining_below',
      'max_consecutive_failures',
      'stop_on_target_unavailable',
      'successful_runs',
      'consecutive_failures',
      'stopped_at',
      'stop_reason',
    ]));
    expect(db.pragma('user_version', { simple: true })).toBe(40);
  });

  it('adds project notifications to v17 without losing users, projects or login sessions', () => {
    const database = createTestDatabase(); cleanup = database.cleanup;
    const user = createUser({username:'notification-owner',password:'password1'});
    const token = createSession(user.id);
    getDb().prepare("INSERT INTO projects (id,name,path,owner_id) VALUES ('notify','Notify','/tmp/notify-migration',?)").run(user.id);
    getDb().exec(`DROP TABLE platform_ai_project_notification_receipts;
      DROP TABLE platform_ai_project_notification_watches; DROP TABLE platform_ai_project_notifications;`);
    getDb().pragma('user_version = 17'); closeDb(); initDb();
    expect(getSessionUser(token)?.id).toBe(user.id);
    expect(getDb().prepare("SELECT name,owner_id FROM projects WHERE id='notify'").get()).toEqual({name:'Notify',owner_id:user.id});
    expect(getDb().prepare('SELECT * FROM platform_ai_project_notifications').all()).toEqual([]);
    expect(getDb().pragma('foreign_key_check')).toEqual([]);
    expect(readdirSync(database.dir).some(file => file.includes('.pre-v40-'))).toBe(true);
  });

  it('preserves legacy project prompt data while migrating', () => {
    closeDb();
    const dir = mkdtempSync(join(tmpdir(), 'agentmanager-legacy-db-'));
    const path = join(dir, 'agentmanager.db');
    const legacy = new Database(path);
    legacy.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        path TEXT NOT NULL UNIQUE,
        description TEXT,
        claude_flow_prompt TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `);
    legacy.prepare('INSERT INTO projects (id, name, path, claude_flow_prompt) VALUES (?, ?, ?, ?)')
      .run('legacy', 'Legacy', '/tmp/legacy', 'keep this prompt');
    legacy.close();

    config.dbPath = path;
    initDb();
    const migrated = getDb().prepare('SELECT session_prompt FROM projects WHERE id = ?').get('legacy') as { session_prompt: string };
    expect(migrated.session_prompt).toBe('keep this prompt');
    expect(getDb().pragma('user_version', { simple: true })).toBe(40);

    cleanup = () => {
      closeDb();
      rmSync(dir, { recursive: true, force: true });
    };
  });

  it('repairs a version 7 database missing project permissions and preserves login sessions', () => {
    const database = createTestDatabase();
    cleanup = database.cleanup;
    const user = createUser({ username: 'existing', password: 'password1' });
    const token = createSession(user.id);
    getDb().exec('ALTER TABLE users DROP COLUMN can_create_projects');
    getDb().pragma('user_version = 7');
    closeDb();

    initDb();
    expect(getSessionUser(token)).toMatchObject({ id: user.id, can_create_projects: 0 });
    const backups = readdirSync(database.dir).filter((file) => file.endsWith('.bak'));
    expect(backups).toHaveLength(1);
    const backup = new Database(join(database.dir, backups[0]), { readonly: true });
    try {
      const columns = backup.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>;
      expect(columns.map((column) => column.name)).not.toContain('can_create_projects');
    } finally {
      backup.close();
    }

    getDb().prepare('UPDATE users SET can_create_projects = 1 WHERE id = ?').run(user.id);
    closeDb();
    initDb();
    expect(getSessionUser(token)).toMatchObject({ id: user.id, can_create_projects: 1 });
    expect(readdirSync(database.dir).filter((file) => file.endsWith('.bak'))).toEqual(backups);
  });

  it('persists a stable app session to Codex conversation mapping', () => {
    ({ cleanup } = createTestDatabase());
    const db = getDb();
    db.prepare('INSERT INTO projects (id, name, path) VALUES (?, ?, ?)').run('project-1', 'Project', '/tmp/project');
    db.prepare(`
      INSERT INTO sessions (id, project_id, task, status, cli_type, codex_session_id)
      VALUES (?, ?, 'Terminal', 'running', 'codex', ?)
    `).run('app-session-1', 'project-1', '019f7f9d-6ad7-7110-8615-8410399fd932');

    const row = db.prepare('SELECT id, cli_type, codex_session_id FROM sessions WHERE id = ?')
      .get('app-session-1');
    expect(row).toEqual({
      id: 'app-session-1',
      cli_type: 'codex',
      codex_session_id: '019f7f9d-6ad7-7110-8615-8410399fd932',
    });
  });

  it('claims only legacy ownerless sessions belonging to an owned project', () => {
    const database = createTestDatabase();
    cleanup = database.cleanup;
    const db = getDb();
    db.prepare(`
      INSERT INTO users (id, username, password_hash, display_name, role)
      VALUES ('owner', 'owner', 'hash', 'Owner', 'admin'),
             ('creator', 'creator', 'hash', 'Creator', 'member')
    `).run();
    db.prepare("INSERT INTO projects (id, name, path, owner_id) VALUES ('owned', 'Owned', '/tmp/owned', 'owner')").run();
    db.prepare("INSERT INTO projects (id, name, path, owner_id) VALUES ('orphan', 'Orphan', '/tmp/orphan', NULL)").run();
    db.prepare(`
      INSERT INTO sessions (id, project_id, task, created_by_user_id)
      VALUES ('legacy-owned', 'owned', 'Terminal', NULL),
             ('explicit-creator', 'owned', 'Terminal', 'creator'),
             ('legacy-orphan-project', 'orphan', 'Terminal', NULL),
             ('legacy-no-project', NULL, 'Terminal', NULL)
    `).run();
    db.pragma('user_version = 2');
    closeDb();

    initDb();
    const owners = Object.fromEntries((getDb().prepare(`
      SELECT id, created_by_user_id FROM sessions ORDER BY id
    `).all() as Array<{ id: string; created_by_user_id: string | null }>).map((row) => [row.id, row.created_by_user_id]));
    expect(owners).toEqual({
      'explicit-creator': 'creator',
      'legacy-no-project': null,
      'legacy-orphan-project': null,
      'legacy-owned': 'owner',
    });
    expect(getDb().pragma('user_version', { simple: true })).toBe(40);
  });
});

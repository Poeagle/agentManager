import {legacySessionAgentSql} from './legacy-session-identity.js';
import {attachStatistics,splitStatistics,splitVersion,shardVersion} from './statistics-database.js';
import {registerStatisticsCodec} from './statistics-storage.js';
import {migrationBackup} from './migration-backup.js';
import {affectedChildren,validateReferences} from './migration-validation.js';
import {attachAccountIndex,releaseAccountIndex} from './account-index.js';
import {stageStatistics,statisticsAlreadyConverted} from './statistics-migration.js';
import Database from 'better-sqlite3';
import {dirname,join} from 'path';
import {closeSync,existsSync,mkdirSync,openSync,unlinkSync} from 'fs';
import {config} from '../config.js';
import {migrateRbac} from '../services/rbac.js';
import {migratePlatformAi} from '../services/platform-ai/schema.js';
import {migrateNotifications} from '../services/notification-schema.js';
import {migrateSessionStatistics} from './session-statistics.js';

let db: Database.Database;
const SCHEMA_VERSION = 41;

function tableColumns(table: string): Set<string> {
  return new Set(db.prepare('SELECT name FROM pragma_table_info(?)').pluck().all(table) as string[]);
}

function addColumn(table: string, column: string, definition: string): void {
  if (db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table,column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

function scheduledTasksTable(name: 'scheduled_tasks' | 'scheduled_tasks_v37'): string {
  return `
    CREATE TABLE IF NOT EXISTS ${name} (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule_kind TEXT NOT NULL,
      schedule_value TEXT NOT NULL,
      timezone TEXT NOT NULL DEFAULT 'UTC',
      target_type TEXT NOT NULL,
      target_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      new_mode TEXT,
      new_cli_type TEXT,
      new_environment_id TEXT,
      new_model_preference TEXT,
      inactive_policy TEXT NOT NULL DEFAULT 'resume',
      enabled INTEGER NOT NULL DEFAULT 1,
      next_run_at TEXT,
      stop_at TEXT,
      daily_stop_time TEXT,
      daily_stop_at TEXT,
      daily_start_time TEXT,
      daily_end_time TEXT,
      start_conditions TEXT,
      daily_stop_conditions TEXT,
      condition_unmet_policy TEXT NOT NULL DEFAULT 'skip',
      daily_paused_until TEXT,
      daily_pause_reason TEXT,
      waiting_reason TEXT,
      max_successful_runs INTEGER,
      quota_remaining_below INTEGER,
      max_consecutive_failures INTEGER,
      stop_on_target_unavailable INTEGER NOT NULL DEFAULT 0,
      successful_runs INTEGER NOT NULL DEFAULT 0,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      last_quota_remaining INTEGER,
      stopped_at TEXT,
      stop_reason TEXT,
      last_run_at TEXT,
      last_status TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `;
}

function migrateScheduledTaskProjectScope(): void {
  const columns = db.pragma("table_info('scheduled_tasks')") as Array<{name: string; notnull: number}>;
  if (!columns.find(column => column.name === 'project_id')?.notnull) return;
  db.exec(scheduledTasksTable('scheduled_tasks_v37'));
  const names = (db.pragma("table_info('scheduled_tasks_v37')") as Array<{name: string}>)
    .map(column => column.name).join(', ');
  db.exec(`INSERT INTO scheduled_tasks_v37 (${names}) SELECT ${names} FROM scheduled_tasks;
    DROP TABLE scheduled_tasks;
    ALTER TABLE scheduled_tasks_v37 RENAME TO scheduled_tasks;`);
}

function createCurrentSchema(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS execution_checkpoints (
      file_key TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL,
      state TEXT NOT NULL,
      last TEXT,
      turn TEXT,
      ended TEXT
    );
    CREATE TRIGGER IF NOT EXISTS trim_execution_checkpoints
      AFTER INSERT ON execution_checkpoints BEGIN
        DELETE FROM execution_checkpoints WHERE rowid <=
          (SELECT rowid FROM execution_checkpoints ORDER BY rowid DESC LIMIT 1 OFFSET 512);
      END;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'member',
      disabled INTEGER NOT NULL DEFAULT 0,
      max_tabs INTEGER NOT NULL DEFAULT 10,
      can_create_projects INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      description TEXT,
      session_prompt TEXT,
      openclaw_prompt TEXT,
      color TEXT DEFAULT '',
      owner_id TEXT REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS personal_knowledge_access (
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      recipient_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      project_id TEXT REFERENCES projects(id) ON DELETE CASCADE,
      scope TEXT NOT NULL CHECK(scope IN ('personal', 'private-platform', 'private-project')),
      kind TEXT NOT NULL CHECK(kind IN ('memory', 'skill')),
      item_id TEXT NOT NULL,
      CHECK(owner_id <> recipient_id),
      CHECK((scope = 'private-project') = (project_id IS NOT NULL)),
      CHECK(scope <> 'personal' OR kind = 'skill')
    );
    CREATE UNIQUE INDEX IF NOT EXISTS personal_knowledge_access_item ON personal_knowledge_access
      (owner_id, scope, kind, item_id, ifnull(project_id, ''), recipient_id);
    CREATE INDEX IF NOT EXISTS personal_knowledge_access_recipient ON personal_knowledge_access (recipient_id, scope, project_id);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id),
      task TEXT NOT NULL,
      created_by_user_id TEXT REFERENCES users(id),
      parent_session_id TEXT,
      mode TEXT NOT NULL DEFAULT 'session',
      status TEXT NOT NULL DEFAULT 'pending',
      pid INTEGER,
      started_at TEXT,
      completed_at TEXT,
      exit_code INTEGER,
      claude_session_id TEXT,
      codex_session_id TEXT,
      cli_type TEXT DEFAULT 'claude',
      agent_id TEXT,
      native_session_id TEXT,
      agent_environment_id TEXT,
      agent_session_host TEXT,
      private_knowledge_state TEXT NOT NULL DEFAULT 'available',
      terminal_cols INTEGER DEFAULT 120,
      terminal_rows INTEGER DEFAULT 40,
      external_socket TEXT,
      pre_popout_cols INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS agent_feedback (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      project_id TEXT,
      user_id TEXT NOT NULL,
      tab_id TEXT,
      native_id TEXT,
      project_key TEXT NOT NULL,
      tab_key TEXT NOT NULL,
      request_id TEXT NOT NULL,
      filename TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      updated_at TEXT,
      published INTEGER NOT NULL DEFAULT 0,
      UNIQUE(user_id, project_key, tab_key, request_id)
    );
    CREATE INDEX IF NOT EXISTS idx_agent_feedback_project ON agent_feedback(project_id, seq DESC) WHERE published=1;
    CREATE INDEX IF NOT EXISTS idx_agent_feedback_user ON agent_feedback(user_id, seq DESC) WHERE published=1;

    CREATE TABLE IF NOT EXISTS session_user_access (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      level TEXT NOT NULL CHECK(level IN ('read','write','delete')),
      granted_by TEXT REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (session_id,user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_session_user_access_user ON session_user_access(user_id,session_id);

    CREATE TABLE IF NOT EXISTS session_share_links (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE,
      permission TEXT NOT NULL CHECK(permission IN ('read','ask')),
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_input_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_session_share_links_tab ON session_share_links(session_id, expires_at);
    CREATE INDEX IF NOT EXISTS idx_session_share_links_expiry ON session_share_links(expires_at);

    CREATE TABLE IF NOT EXISTS pending_conversation_boundaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tab_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      source TEXT NOT NULL, boundary TEXT NOT NULL,
      UNIQUE(tab_id, source)
    );
    CREATE TABLE IF NOT EXISTS session_record_deletions (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      state TEXT NOT NULL CHECK(state IN ('pending','failed')),
      archive_tab_id TEXT,
      close_tab INTEGER NOT NULL DEFAULT 0,
      platform_only INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      retry_at INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      requested_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
    );
    CREATE INDEX IF NOT EXISTS idx_session_record_deletions_pending
      ON session_record_deletions(requested_at,session_id) WHERE state='pending';

    CREATE TABLE IF NOT EXISTS conversation_attachments (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      client_id TEXT NOT NULL,
      input_key TEXT NOT NULL,
      input_text TEXT NOT NULL,
      attachments TEXT NOT NULL,
      PRIMARY KEY (session_id,client_id)
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_attachments_input ON conversation_attachments(session_id,input_key);

    CREATE TABLE IF NOT EXISTS tab_file_migrations (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      old_path TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      PRIMARY KEY (session_id,old_path)
    );
    CREATE INDEX IF NOT EXISTS idx_tab_file_migrations_source ON tab_file_migrations(old_path);

    CREATE TABLE IF NOT EXISTS conversation_input_links (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      native_id TEXT NOT NULL,
      client_id TEXT NOT NULL,
      input_hash TEXT NOT NULL,
      after_offset INTEGER NOT NULL,
      message_id TEXT,
      handoff_accounts TEXT,
      PRIMARY KEY (session_id,native_id,client_id),
      UNIQUE (session_id,native_id,message_id)
    );

    CREATE TABLE IF NOT EXISTS conversation_batches (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      client_id TEXT NOT NULL,
      parts TEXT NOT NULL,
      message_id TEXT,
      PRIMARY KEY(session_id,client_id)
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_batch_message ON conversation_batches(session_id,message_id);

    CREATE TABLE IF NOT EXISTS conversation_input_sources (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      client_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      message_id TEXT,
      PRIMARY KEY(session_id, client_id)
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_input_source_message ON conversation_input_sources(session_id,message_id);

    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT REFERENCES sessions(id),
      project_id TEXT REFERENCES projects(id),
      type TEXT NOT NULL,
      tool_name TEXT,
      data TEXT,
      timestamp TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS knowledge_read_counts (
      scope TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      item_id TEXT NOT NULL,
      agent_read_count INTEGER NOT NULL,
      PRIMARY KEY (scope, owner_id, kind, item_id)
    );

    CREATE TABLE IF NOT EXISTS engine_transfers (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      native_id TEXT NOT NULL,
      source_label TEXT NOT NULL,
      mode TEXT NOT NULL,
      history_bytes INTEGER NOT NULL,
      history TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS managed_knowledge_context (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      native_id TEXT NOT NULL,
      notice TEXT NOT NULL,
      platform_prefix TEXT
    );

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id),
      title TEXT NOT NULL,
      description TEXT,
      priority INTEGER DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'queued',
      session_id TEXT REFERENCES sessions(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      started_at TEXT,
      completed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS shared_resource_injections (
      scope_key TEXT PRIMARY KEY,
      content_hash TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS user_shared_resources (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      directory TEXT NOT NULL,
      scope_path TEXT NOT NULL,
      env_file TEXT NOT NULL DEFAULT '',
      instructions TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS auth_sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      login_ip TEXT,
      last_ip TEXT,
      user_agent TEXT,
      session_kind TEXT NOT NULL DEFAULT 'browser',
      last_heartbeat_at TEXT
    );

    CREATE TABLE IF NOT EXISTS model_sdk_settings (
      account TEXT PRIMARY KEY, forwarding TEXT NOT NULL, concurrency INTEGER NOT NULL,
      instances INTEGER NOT NULL, idle_seconds INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_sdk_threads (
      scope TEXT PRIMARY KEY, history TEXT NOT NULL, thread TEXT NOT NULL, updated INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS model_sdk_threads_age ON model_sdk_threads(updated);

    CREATE TABLE IF NOT EXISTS internal_model_usage (
      id TEXT PRIMARY KEY, day TEXT NOT NULL, day_requests INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER, requests INTEGER NOT NULL DEFAULT 0, receipts INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0, cache_receipts INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS customer_model_keys (
      id TEXT PRIMARY KEY, issuer TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      account TEXT NOT NULL, binding TEXT NOT NULL, token_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      models TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER,
      daily_limit INTEGER NOT NULL, day TEXT, day_requests INTEGER NOT NULL DEFAULT 0,
      last_used_at INTEGER, requests INTEGER NOT NULL DEFAULT 0, receipts INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0, cache_receipts INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS customer_model_calls (
      id INTEGER PRIMARY KEY AUTOINCREMENT, key_id TEXT NOT NULL REFERENCES customer_model_keys(id) ON DELETE CASCADE,
      started_at INTEGER NOT NULL, ip TEXT NOT NULL, model TEXT NOT NULL, protocol TEXT NOT NULL, stream INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'running', http_status INTEGER, duration_ms INTEGER, first_token_ms INTEGER,
      tokens_per_second REAL, input_tokens INTEGER, cached_tokens INTEGER, output_tokens INTEGER, reasoning_tokens INTEGER
    );
    CREATE INDEX IF NOT EXISTS customer_calls_key ON customer_model_calls(key_id,id);
    CREATE TABLE IF NOT EXISTS customer_call_content (
      call_id INTEGER PRIMARY KEY REFERENCES customer_model_calls(id) ON DELETE CASCADE,
      key_id TEXT NOT NULL, sealed TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS customer_content_key ON customer_call_content(key_id,call_id);

    CREATE TABLE IF NOT EXISTS customer_model_clients (
      key_id TEXT NOT NULL REFERENCES customer_model_keys(id) ON DELETE CASCADE,
      ip TEXT NOT NULL, day TEXT NOT NULL, day_requests INTEGER NOT NULL,
      requests INTEGER NOT NULL, probes INTEGER NOT NULL, last_model TEXT, last_seen INTEGER NOT NULL,
      PRIMARY KEY(key_id,ip)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS api_keys (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      grants TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);

    CREATE TABLE IF NOT EXISTS agent_queued_inputs (
      agent_id TEXT NOT NULL, scope_key TEXT NOT NULL, native_id TEXT NOT NULL,
      client_id TEXT NOT NULL, PRIMARY KEY(agent_id,scope_key,native_id,client_id)
    );

    CREATE TABLE IF NOT EXISTS user_ui_state (
      user_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, key)
    );

    CREATE TABLE IF NOT EXISTS project_user_access (
      project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      can_session INTEGER NOT NULL DEFAULT 1,
      can_terminal INTEGER NOT NULL DEFAULT 1,
      access_level TEXT CHECK(access_level IN ('read','write','delete')),
      session_clients TEXT NOT NULL DEFAULT '["claude","codex"]',
      granted_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (project_id, user_id)
    );

    ${scheduledTasksTable('scheduled_tasks')}

    CREATE TABLE IF NOT EXISTS scheduled_task_runs (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
      trigger TEXT NOT NULL,
      scheduled_for TEXT NOT NULL,
      status TEXT NOT NULL,
      session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
      error TEXT,
      started_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT
    );

  `);
}

function createCurrentIndexes(): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_agent_feedback_conversation ON agent_feedback(user_id, tab_id, native_id, seq DESC) WHERE published=1;
    CREATE INDEX IF NOT EXISTS idx_events_project ON events(project_id);
    CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id);
    CREATE INDEX IF NOT EXISTS idx_events_timestamp ON events(timestamp);
    CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_session ON tasks(session_id);
    CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_session ON scheduled_task_runs(session_id);
    CREATE INDEX IF NOT EXISTS idx_user_ui_state_key ON user_ui_state(key);
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_auth_sessions_expiry ON auth_sessions(expires_at);
    CREATE INDEX IF NOT EXISTS idx_projects_owner ON projects(owner_id);
    CREATE INDEX IF NOT EXISTS idx_project_user_access_user ON project_user_access(user_id);
    CREATE INDEX IF NOT EXISTS idx_project_user_access_project ON project_user_access(project_id);
    CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_enabled_target ON scheduled_tasks(target_session_id)
      WHERE target_type='existing' AND enabled=1;
    CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_due ON scheduled_tasks(enabled, next_run_at);
    CREATE INDEX IF NOT EXISTS idx_scheduled_tasks_user_project ON scheduled_tasks(user_id, project_id);
    CREATE INDEX IF NOT EXISTS idx_scheduled_task_runs_task ON scheduled_task_runs(task_id, started_at DESC);
  `);
}

/** Reconcile actual columns on every startup, including databases stamped v23
 * by the earlier incomplete upgrade. This must not live in the v0-only path. */
function reconcileAgentIdentity(): void {
  addColumn('sessions','cli_type',"TEXT DEFAULT 'claude'");
  addColumn('sessions','codex_session_id','TEXT');
  addColumn('sessions','claude_session_id','TEXT');
  addColumn('sessions','agent_environment_id','TEXT');
  addColumn('sessions','agent_session_host','TEXT');
  addColumn('sessions','private_knowledge_state',"TEXT NOT NULL DEFAULT 'available'");
  db.exec(`CREATE TABLE IF NOT EXISTS agent_environments (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, config TEXT NOT NULL DEFAULT '{}', allowed_user_ids TEXT)`);
  db.exec(`CREATE TABLE IF NOT EXISTS agent_environment_user_access (environment_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, allowed INTEGER NOT NULL CHECK (allowed IN (0,1)), PRIMARY KEY(environment_id,user_id))`);
  addColumn('agent_environment_user_access','can_control','INTEGER NOT NULL DEFAULT 1 CHECK(can_control IN (0,1))');
  addColumn('sessions','agent_id','TEXT');
  addColumn('sessions','native_session_id','TEXT');
  // Older triggers forced a default even when only the other native ID
  // existed. Refresh them once, without reclassifying explicitly bound rows.
  const outdated=db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name IN ('sessions_agent_identity_insert','sessions_agent_identity_legacy') AND instr(sql,?)=0").get(legacySessionAgentSql);
  if(outdated)db.exec('DROP TRIGGER IF EXISTS sessions_agent_identity_insert; DROP TRIGGER IF EXISTS sessions_agent_identity_legacy');
  const resolved=`COALESCE(agent_id,cli_type,${legacySessionAgentSql})`;
  const recovered=`CASE ${resolved} WHEN 'codex' THEN codex_session_id WHEN 'claude' THEN claude_session_id END`;
  db.exec(`UPDATE sessions SET agent_id=${resolved},native_session_id=COALESCE(native_session_id,${recovered})
    WHERE agent_id IS NULL OR (native_session_id IS NULL AND (codex_session_id IS NOT NULL OR claude_session_id IS NOT NULL) AND ${recovered} IS NOT NULL);
    CREATE INDEX IF NOT EXISTS sessions_native_lookup ON sessions(native_session_id) WHERE native_session_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS sessions_codex_lookup ON sessions(codex_session_id) WHERE codex_session_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS sessions_agent_binding ON sessions(COALESCE(agent_id,cli_type),COALESCE(native_session_id,codex_session_id,claude_session_id));
    CREATE TRIGGER IF NOT EXISTS sessions_agent_identity_insert AFTER INSERT ON sessions BEGIN
      UPDATE sessions SET agent_id=${resolved},native_session_id=COALESCE(native_session_id,${recovered}) WHERE id=NEW.id;
    END;
    CREATE TRIGGER IF NOT EXISTS sessions_agent_identity_legacy AFTER UPDATE OF cli_type,codex_session_id,claude_session_id ON sessions BEGIN
      UPDATE sessions SET agent_id=COALESCE(NEW.cli_type,${resolved}),native_session_id=CASE NEW.cli_type WHEN 'codex' THEN NEW.codex_session_id WHEN 'claude' THEN NEW.claude_session_id ELSE COALESCE(NEW.native_session_id,${recovered}) END WHERE id=NEW.id;
    END;`);

}

function migrateLegacySchema(): void {
  addColumn('sessions', 'claude_session_id', 'TEXT');
  addColumn('sessions', 'terminal_cols', 'INTEGER DEFAULT 120');
  addColumn('sessions', 'external_socket', 'TEXT');
  addColumn('sessions', 'pre_popout_cols', 'INTEGER');
  addColumn('sessions', 'cli_type', "TEXT DEFAULT 'claude'");
  addColumn('sessions', 'codex_session_id', 'TEXT');
  addColumn('sessions', 'created_by_user_id', 'TEXT REFERENCES users(id)');
  addColumn('sessions', 'mode', "TEXT DEFAULT 'session'");
  addColumn('users', 'max_tabs', 'INTEGER NOT NULL DEFAULT 10');
  addColumn('users', 'can_create_projects', 'INTEGER NOT NULL DEFAULT 0');

  const projectColumns = tableColumns('projects');
  addColumn('projects', 'session_prompt', 'TEXT');
  addColumn('projects', 'openclaw_prompt', 'TEXT');
  addColumn('projects', 'color', "TEXT DEFAULT ''");
  addColumn('projects', 'owner_id', 'TEXT REFERENCES users(id)');
  addColumn('events', 'project_id', 'TEXT REFERENCES projects(id)');

  // Copy legacy prompt values instead of renaming columns in an order that can
  // silently strand data when more than one historical column exists.
  if (projectColumns.has('ruflo_prompt')) {
    db.exec(`UPDATE projects SET session_prompt = ruflo_prompt
      WHERE (session_prompt IS NULL OR session_prompt = '') AND ruflo_prompt IS NOT NULL`);
  }
  if (projectColumns.has('claude_flow_prompt')) {
    db.exec(`UPDATE projects SET session_prompt = claude_flow_prompt
      WHERE (session_prompt IS NULL OR session_prompt = '') AND claude_flow_prompt IS NOT NULL`);
  }

  db.exec("UPDATE sessions SET mode = 'session' WHERE mode IS NULL OR mode = ''");

  const ownerRows = db.prepare('SELECT id, owner_id FROM projects WHERE owner_id IS NOT NULL').all() as Array<{ id: string; owner_id: string }>;
  const grant = db.prepare(`
    INSERT OR IGNORE INTO project_user_access
      (project_id, user_id, can_session, can_terminal, session_clients)
    VALUES (?, ?, 1, 1, '["claude","codex"]')
  `);
  for (const row of ownerRows) grant.run(row.id, row.owner_id);
}

function migrateTerminalDimensionsAndOutputKeys(): void {
  addColumn('sessions', 'terminal_rows', 'INTEGER DEFAULT 40');
  db.exec('UPDATE sessions SET terminal_rows = 40 WHERE terminal_rows IS NULL OR terminal_rows < 1');

}

/**
 * Sessions created before per-user ownership was introduced have no creator,
 * even though their project already has an explicit owner. Claim those rows
 * once during the v2 -> v3 upgrade. Keeping this as a versioned migration (as
 * opposed to a permanent COALESCE fallback in every query) ensures sessions
 * orphaned later by account deletion remain unowned.
 */
function migrateLegacySessionOwnership(): void {
  db.exec(`
    UPDATE sessions
    SET created_by_user_id = (
      SELECT projects.owner_id
      FROM projects
      WHERE projects.id = sessions.project_id
    )
    WHERE created_by_user_id IS NULL
      AND project_id IS NOT NULL
      AND EXISTS (
        SELECT 1
        FROM projects
        WHERE projects.id = sessions.project_id
          AND projects.owner_id IS NOT NULL
      )
  `);
}

function migrateScheduledTaskStopConditions(): void {
  addColumn('scheduled_tasks', 'stop_at', 'TEXT');
  addColumn('scheduled_tasks', 'max_successful_runs', 'INTEGER');
  addColumn('scheduled_tasks', 'quota_remaining_below', 'INTEGER');
  addColumn('scheduled_tasks', 'max_consecutive_failures', 'INTEGER');
  addColumn('scheduled_tasks', 'stop_on_target_unavailable', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('scheduled_tasks', 'successful_runs', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('scheduled_tasks', 'consecutive_failures', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('scheduled_tasks', 'last_quota_remaining', 'INTEGER');
  addColumn('scheduled_tasks', 'stopped_at', 'TEXT');
  addColumn('scheduled_tasks', 'stop_reason', 'TEXT');
}

function migrateScheduledTaskDailyStop(): void {
  addColumn('scheduled_tasks', 'daily_stop_time', 'TEXT');
  addColumn('scheduled_tasks', 'daily_stop_at', 'TEXT');
}

/** Collapse Agent into Session and move client grants under Session. */
function migrateWorkspacePermissions(): void {
  addColumn('sessions', 'mode', "TEXT NOT NULL DEFAULT 'session'");
  const columns = tableColumns('project_user_access');
  addColumn('project_user_access', 'session_clients', "TEXT NOT NULL DEFAULT '[]'");
  if (columns.has('can_claude') && columns.has('can_codex')) {
    db.exec(`UPDATE project_user_access SET
      session_clients = CASE
        WHEN can_claude = 1 AND can_codex = 1 THEN '["claude","codex"]'
        WHEN can_claude = 1 THEN '["claude"]'
        WHEN can_codex = 1 THEN '["codex"]' ELSE '[]' END`);
    if (columns.has('can_agent')) db.exec('UPDATE project_user_access SET can_session = MAX(can_session, can_agent)');
    db.exec("UPDATE project_user_access SET can_session = 0, session_clients = '[]' WHERE can_session = 0 OR session_clients = '[]'");
  }
  for (const column of ['can_agent', 'can_claude', 'can_codex']) {
    if (tableColumns('project_user_access').has(column)) db.exec(`ALTER TABLE project_user_access DROP COLUMN ${column}`);
  }
  db.exec("UPDATE sessions SET mode = 'session' WHERE mode = 'agent'; UPDATE scheduled_tasks SET new_mode = 'session' WHERE new_mode = 'agent';");
  for (const [table, column] of [['sessions', 'agent_type'], ['scheduled_tasks', 'new_agent_type']]) {
    if (tableColumns(table).has(column)) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
  db.exec("DELETE FROM settings WHERE key IN ('agent_claude_command', 'agent_codex_command')");
  if (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'rbac_roles'").get()) {
    db.exec(`DELETE FROM rbac_roles WHERE builtin = 1 AND id IN ('observer','operator','project_creator')
      AND id NOT IN (SELECT role_id FROM rbac_user_roles);
      UPDATE rbac_roles SET builtin = 0 WHERE builtin = 1 AND id IN ('observer','operator','project_creator');`);
  }
}

type MigrationPlan={accountCutover?:boolean;full:boolean;disableActions:boolean;schema:number;data?:number};

function planMigration(conn:Database.Database,report:MigrationReport,accounts=false):MigrationPlan {
  const accountCutover=accounts&&!conn.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='codex_csv_accounts'").get()
    &&!!conn.prepare("SELECT 1 FROM main.sqlite_schema WHERE name='codex_usage_records'").get();
  const schema=conn.pragma('schema_version',{simple:true}) as number;
  const channels=conn.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='platform_ai_channels'").pluck().get() as string|undefined;
  const rebuildChannels=!!channels && !channels.includes("'wecom_bot'");
  const missing=conn.prepare(`SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?1
    AND NOT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name=?2)`);
  // Only explicitly reviewed upgrades can skip the backup. v40 data that
  // already uses v41 storage needs no cutover. Unknown version jumps default
  // to the full plan even if they happen to have matching table names.
  const versionChange=report.from!==report.to;
  const converted=report.from===40 && report.to===41 && statisticsAlreadyConverted(conn);
  const full=(versionChange&&!converted) || rebuildChannels ||
    !!conn.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='statistics_cursor'").get() ||
    !!missing.get({1:'sessions',2:'agent_id'}) || !!missing.get({1:'sessions',2:'native_session_id'}) ||
    !!missing.get({1:'platform_ai_conversations',2:'session_id'});
  return {schema,full,accountCutover,disableActions:report.from<37||rebuildChannels};
}

function runMigrations(report:MigrationReport,plan:MigrationPlan):void {
  const {full,disableActions}=plan;
  const current=report.from;
  if(full && current<41){
    const start=performance.now();
    stageStatistics(db);
    report.stageMs=elapsed(start);
  }
  const began=performance.now();
  const migrate = db.transaction(() => {
    const schema=db.pragma('schema_version',{simple:true});
    if((!full&&schema!==plan.schema) || db.pragma('user_version',{simple:true})!==current ||
       (plan.data!==undefined && db.pragma('data_version',{simple:true})!==plan.data))
      throw Error('Database changed during migration preparation');
    createCurrentSchema();
    addColumn('model_sdk_settings','prewarm_user','TEXT');
    addColumn('model_sdk_settings','prewarm_binding','TEXT');
    addColumn('customer_model_keys','forwarding',"TEXT NOT NULL DEFAULT 'direct'");
    addColumn('customer_model_keys','sealed_secret','TEXT');
    addColumn('customer_model_keys','key_suffix','TEXT');
    addColumn('customer_model_keys','concurrency_limit','INTEGER NOT NULL DEFAULT 4');
    addColumn('customer_model_keys','daily_token_limit','INTEGER');
    addColumn('customer_model_keys','daily_usd_limit','REAL');
    addColumn('customer_model_keys','day_tokens','INTEGER');
    addColumn('customer_model_keys','day_nanos','INTEGER');
    addColumn('customer_model_calls','cache_session','TEXT');
    addColumn('customer_model_calls','client_agent','TEXT');
    addColumn('customer_model_calls','failure_stage','TEXT');
    for (const column of ['admission_ms', 'gateway_ms', 'upstream_headers_ms', 'pool_wait_ms', 'first_event_ms'])
      addColumn('customer_model_calls', column, 'INTEGER');
    addColumn('customer_model_keys','day_pending','INTEGER NOT NULL DEFAULT 0');
    addColumn('session_user_access','source_session_id','TEXT REFERENCES sessions(id) ON DELETE CASCADE');
    addColumn('session_user_access','shared_history','TEXT');
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_session_isolated_recipient
      ON session_user_access(source_session_id,user_id) WHERE source_session_id IS NOT NULL`);
    // Feedback cards shipped without advancing user_version, so v38 can lack this column.
    addColumn('agent_feedback', 'native_id', 'TEXT');
    addColumn('agent_feedback', 'updated_at', 'TEXT');
    if (current < 39) db.exec('UPDATE agent_feedback SET updated_at=created_at WHERE updated_at IS NULL');
    addColumn('managed_knowledge_context', 'platform_prefix', 'TEXT');
    addColumn('sessions', 'parent_session_id', 'TEXT');
    addColumn('session_record_deletions', 'archive_tab_id', 'TEXT');
    addColumn('session_record_deletions', 'close_tab', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('session_record_deletions', 'platform_only', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('session_record_deletions', 'attempts', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('session_record_deletions', 'retry_at', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('session_record_deletions', 'last_error', 'TEXT');
    addColumn('conversation_input_links','handoff_accounts','TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_session_record_deletions_archive ON session_record_deletions(archive_tab_id,state) WHERE archive_tab_id IS NOT NULL');
    addColumn('auth_sessions', 'login_ip', 'TEXT');
    addColumn('auth_sessions', 'last_ip', 'TEXT');
    addColumn('auth_sessions', 'user_agent', 'TEXT');
    addColumn('auth_sessions', 'session_kind', "TEXT NOT NULL DEFAULT 'browser'");
    addColumn('auth_sessions', 'last_heartbeat_at', 'TEXT');
    addColumn('user_shared_resources', 'env_file', "TEXT NOT NULL DEFAULT ''");
    addColumn('user_shared_resources', 'instructions', "TEXT NOT NULL DEFAULT ''");
    if (current < 11) migrateWorkspacePermissions();
    if (current < 1) migrateLegacySchema();
    reconcileAgentIdentity();
    if (current < 2) migrateTerminalDimensionsAndOutputKeys();
    if (current < 3) migrateLegacySessionOwnership();
    if (current < 5) migrateScheduledTaskStopConditions();
    if (current < 6) migrateScheduledTaskDailyStop();
    if (current < 25) {
      addColumn('scheduled_tasks', 'new_environment_id', 'TEXT');
      addColumn('scheduled_tasks', 'new_model_preference', 'TEXT');
    }
    if (current < 8) {
      addColumn('scheduled_tasks', 'daily_start_time', 'TEXT');
      addColumn('scheduled_tasks', 'daily_end_time', 'TEXT');
    }
    if (current < 11) {
      addColumn('scheduled_tasks', 'start_conditions', 'TEXT');
      addColumn('scheduled_tasks', 'daily_stop_conditions', 'TEXT');
      addColumn('scheduled_tasks', 'condition_unmet_policy', "TEXT NOT NULL DEFAULT 'skip'");
      addColumn('scheduled_tasks', 'daily_paused_until', 'TEXT');
      addColumn('scheduled_tasks', 'daily_pause_reason', 'TEXT');
      addColumn('scheduled_tasks', 'waiting_reason', 'TEXT');
    }
    // Some existing databases were stamped v7 before this column was added.
    // Reconcile the actual schema even when the version already matches.
    addColumn('users', 'can_create_projects', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('project_user_access','access_level',"TEXT CHECK(access_level IN ('read','write','delete'))");
    if(current<35)db.exec(`UPDATE project_user_access SET access_level=CASE
      WHEN user_id=(SELECT owner_id FROM projects WHERE id=project_id) THEN 'delete' ELSE 'write' END
      WHERE access_level IS NULL AND (can_session=1 OR can_terminal=1)`);
    migrateRbac(db, current < 9);
    if (current < 12) {
      // Remove the retired browser configuration without touching projects,
      // sessions or other workspace state. initDb backs up before migration.
      if (tableColumns('projects').has('default_web_url')) {
        db.exec('ALTER TABLE projects DROP COLUMN default_web_url');
      }
      db.exec(`UPDATE user_ui_state
        SET value = json_remove(value, '$.webPageInstances', '$.activeWebPageId')
        WHERE key LIKE 'project:%' AND json_valid(value)`);
    }
    migratePlatformAi(db);
    migrateNotifications(db);
    if(current<splitVersion)migrateSessionStatistics(db, current < 31, current < 40);
    if (current < 37) migrateScheduledTaskProjectScope();
    addColumn('scheduled_tasks','notification','TEXT');
    addColumn('scheduled_task_runs','notice_reason','TEXT');
    addColumn('scheduled_task_runs','notice_policy','TEXT');
    addColumn('scheduled_tasks','program','TEXT');
    addColumn('scheduled_tasks','missed_policy',"TEXT NOT NULL DEFAULT 'latest'");
    addColumn('scheduled_task_runs','execution','TEXT');
    addColumn('scheduled_task_runs','discovered_at','TEXT');
    addColumn('scheduled_task_runs','dispatch_started_at','TEXT');
    addColumn('platform_ai_outbox','schedule_run_id','TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_schedule_delivery ON platform_ai_outbox(schedule_run_id) WHERE schedule_run_id IS NOT NULL');
    addColumn('conversation_input_sources','schedule_run_id','TEXT');
    db.exec(`
      CREATE TABLE IF NOT EXISTS program_results (
        run_id TEXT PRIMARY KEY REFERENCES scheduled_task_runs(id) ON DELETE CASCADE,
        task_id TEXT NOT NULL REFERENCES scheduled_tasks(id) ON DELETE CASCADE,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        name TEXT NOT NULL, finished TEXT NOT NULL, visible_at TEXT, bucket TEXT,
        alert INTEGER NOT NULL, result TEXT NOT NULL, stdout TEXT NOT NULL, stderr TEXT NOT NULL,
        analysis TEXT, bytes INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS program_history ON program_results(task_id,finished DESC);
      CREATE INDEX IF NOT EXISTS program_feed ON program_results(session_id,visible_at DESC);
      CREATE INDEX IF NOT EXISTS program_pending ON program_results(visible_at) WHERE bucket IS NOT NULL;
      CREATE TABLE IF NOT EXISTS program_files (
        run_id TEXT NOT NULL REFERENCES program_results(run_id) ON DELETE CASCADE,
        idx INTEGER NOT NULL, name TEXT NOT NULL, mime TEXT NOT NULL, data BLOB NOT NULL,
        PRIMARY KEY(run_id,idx)
      );
    `);
    addColumn('program_results','notice_pending','INTEGER NOT NULL DEFAULT 0');
    db.exec('CREATE INDEX IF NOT EXISTS program_notices ON program_results(session_id,finished DESC) WHERE notice_pending=1');
    createCurrentIndexes();
    const validationStart=performance.now();
    if(full){
      report.validation='full';
      report.checkedTables=null;
      validateReferences(db,'all');
    }else if(schema!==db.pragma('schema_version',{simple:true})){
      const original=new Database(db.name,{readonly:true,fileMustExist:true});
      let tables:string[];
      try { tables=affectedChildren(db,original); } finally { original.close(); }
      report.checkedTables=tables.length;
      if(tables.length)report.validation='scoped';
      validateReferences(db,tables);
    }
    // Retire only these two disposable caches. Refuse a nonstandard schema
    // with inbound references before DROP can cascade into user data.
    if (db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name IN ('pty_output','session_snapshots')").get()) {
      if (db.prepare(`SELECT 1 FROM main.sqlite_schema s JOIN pragma_foreign_key_list(s.name,'main') f
        WHERE s.type='table' AND lower(f."table") IN ('pty_output','session_snapshots') LIMIT 1`).get())
        throw Error('Unexpected reference to a retired terminal cache');
      db.exec('DROP TABLE IF EXISTS main.pty_output; DROP TABLE IF EXISTS main.session_snapshots');
    }
    report.validationMs=elapsed(validationStart);
    if (current < SCHEMA_VERSION) db.pragma(`user_version = ${SCHEMA_VERSION}`);
  });
  // Only legacy parent rebuilds need FK actions disabled, and they must pass
  // full validation before committing the version and replacing the tables.
  if(disableActions)db.pragma('foreign_keys = OFF');
  try { migrate.immediate(); } finally {
    if(disableActions)db.pragma('foreign_keys = ON');
    report.migrationMs=Math.max(0,Math.round((elapsed(began)-report.validationMs)*100)/100);
  }
}

export function getDb(): Database.Database {
  if (!db) {
    throw new Error('Database not initialized. Call initDb() first.');
  }
  return db;
}

// BEGIN IMMEDIATE also locks every attached statistics file. Take only
// the main write reservation before doing a read/modify/write operation.
export function mainWrite<T>(connection:Database.Database,work:()=>T):T {
  return connection.transaction(()=>{
    connection.exec('UPDATE main.settings SET value=value WHERE 0');
    return work();
  })();
}

/** Close the current connection. Primarily used by isolated tests and graceful tooling. */
export function closeDb(): void {
  if (!db) return;
  db.close();
  releaseAccountIndex();
  db = undefined as unknown as Database.Database;
}

/** Workers use their own connection after the server has initialized the schema. */
export function openWorkerDatabase(path: string, readonly: boolean): void {
  if (db) throw new Error('Database already initialized');
  config.dbPath = path;
  db = new Database(path, { readonly, fileMustExist: true, timeout: 5000 });
  registerStatisticsCodec(db);
  try{attachStatistics(db);attachAccountIndex(db);}catch(error){closeDb();throw error;}
  if (!readonly) {
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = NORMAL');
    db.pragma('journal_size_limit = 67108864');
  }
}

type MigrationReport = {
  from:number;to:number;backup:'none'|'pages';validation:'none'|'scoped'|'full';checkedTables:number|null;
  backupMs:number;stageMs:number;migrationMs:number;validationMs:number;totalMs:number;
};
function elapsed(start:number){return Math.round((performance.now()-start)*100)/100;}

function openDatabase(){
  const conn=new Database(config.dbPath);
  try{
    registerStatisticsCodec(conn);
    conn.pragma('journal_mode = WAL');
    conn.pragma('foreign_keys = ON');
    conn.pragma('busy_timeout = 5000');
    conn.pragma('synchronous = NORMAL');
    conn.pragma('journal_size_limit = 67108864');
    return conn;
  }catch(error){conn.close();throw error;}
}

function reportFor(conn:Database.Database):MigrationReport {
  const from=conn.pragma('user_version',{simple:true}) as number;
  if(from>shardVersion)throw Error(`Database schema version ${from} is newer than supported version ${shardVersion}`);
  return {from,to:from>=splitVersion?from:SCHEMA_VERSION,backup:'none',validation:'none',checkedTables:0,
    backupMs:0,stageMs:0,migrationMs:0,validationMs:0,totalMs:0};
}

function finishInitialization(conn:Database.Database,report:MigrationReport,start:number,plan:MigrationPlan) {
  db=conn;
  runMigrations(report,plan);
  // Only adapters without a durable native request ledger need this snapshot.
  conn.exec(`CREATE TABLE IF NOT EXISTS retained_usage_turns(
    tab TEXT NOT NULL,source TEXT NOT NULL,owner TEXT,project TEXT,turns TEXT NOT NULL,
    PRIMARY KEY(tab,source)) WITHOUT ROWID`);
  // A tab outlives native conversations. Keep only metrics, never message bodies.
  conn.exec(`CREATE TABLE IF NOT EXISTS tab_usage_transitions(
    tab TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, source TEXT NOT NULL,
    owner TEXT, project TEXT, at INTEGER NOT NULL, events TEXT NOT NULL, trace TEXT,
    PRIMARY KEY(tab,source)) WITHOUT ROWID`);
  migrateProjectsFromDevSwarm();
  report.totalMs=elapsed(start);
  console.log('📦 Database initialized',JSON.stringify(report));
  return report;
}

function abortInitialization(conn:Database.Database,cause:unknown):never {
  conn.close();
  if(db===conn)db=undefined as unknown as Database.Database;
  throw new Error('Database migration failed; schema cutover was rolled back',{cause});
}

// A fresh database cannot need a snapshot. Exclusive creation also keeps the
// synchronous fixture path from ever upgrading an existing installation.
export function createEmptyDb() {
  const start=performance.now();
  mkdirSync(dirname(config.dbPath),{recursive:true,mode:0o700});
  closeSync(openSync(config.dbPath,'wx',0o600));
  const conn=openDatabase();
  try{return finishInitialization(conn,reportFor(conn),start,{schema:0,full:true,disableActions:false});}
  catch(error){return abortInitialization(conn,error);}
}

export async function initDb(initializeAccounts?:()=>void):Promise<MigrationReport> {
  if(!existsSync(config.dbPath)){
    const report=createEmptyDb();
    try {
      splitStatistics(db,2);
      initializeAccounts?.();
      return {...report,to:shardVersion};
    } catch(error){closeDb();throw error;}
  }
  const start=performance.now();
  const conn=openDatabase();
  try{
    const report=reportFor(conn);
    attachStatistics(conn);
    const plan=planMigration(conn,report,!!initializeAccounts);
    if(report.from>=splitVersion&&plan.full)throw Error('Paired database repair requires an offline backup of both files');
    let cutoverBackup:string|undefined;
    if(plan.full||plan.accountCutover){
      const began=performance.now();
      plan.data=conn.pragma('data_version',{simple:true}) as number;
      const backup=await migrationBackup(conn,plan.full?'v'+SCHEMA_VERSION:'account-csv');
      if(!plan.full)cutoverBackup=backup;
      if(conn.pragma('data_version',{simple:true})!==plan.data)throw Error('Concurrent write during offline migration backup');
      report.backup='pages';
      report.backupMs=elapsed(began);
    }
    finishInitialization(conn,report,start,plan);
    initializeAccounts?.();
    // Only the account cutover uses a temporary page backup. Its independently
    // round-tripped CSV already contains every row of the retired tables.
    if(cutoverBackup)unlinkSync(cutoverBackup);
    return report;
  }catch(error){
    releaseAccountIndex();
    return abortInitialization(conn,error);
  }
}

function migrateProjectsFromDevSwarm(): void {
  const count = (db.prepare('SELECT COUNT(*) as n FROM projects').get() as { n: number }).n;
  if (count > 0) return; // already has projects, nothing to migrate

  const devSwarmPath = join(dirname(config.dbPath), 'dev-swarm.db');
  if (!existsSync(devSwarmPath)) return;

  try {
    const src = new Database(devSwarmPath, { readonly: true });

    // Source DB may have ruflo_prompt or session_prompt depending on version
    let projects: Array<Record<string, unknown>>;
    try {
      projects = src.prepare(
        'SELECT id, name, path, description, created_at, updated_at, session_prompt, openclaw_prompt FROM projects'
      ).all() as Array<Record<string, unknown>>;
    } catch {
      // Fallback: old schema with ruflo_prompt
      projects = src.prepare(
        'SELECT id, name, path, description, created_at, updated_at, ruflo_prompt AS session_prompt, openclaw_prompt FROM projects'
      ).all() as Array<Record<string, unknown>>;
    }

    // Only migrate sessions whose project_id exists in the projects we're bringing over
    const projectIds = projects.map((p) => p.id as string);
    const sessions = projectIds.length > 0
      ? src.prepare(
          `SELECT id, project_id, task, status, pid, started_at, completed_at, exit_code,
                  created_at, updated_at, claude_session_id, terminal_cols, external_socket,
                  pre_popout_cols, cli_type
           FROM sessions WHERE project_id IN (${projectIds.map(() => '?').join(',')})`
        ).all(...projectIds) as Array<Record<string, unknown>>
      : [];

    src.close();

    if (projects.length === 0) return;

    const insertProject = db.prepare(
      `INSERT OR IGNORE INTO projects (id, name, path, description, created_at, updated_at, session_prompt, openclaw_prompt)
       VALUES (@id, @name, @path, @description, @created_at, @updated_at, @session_prompt, @openclaw_prompt)`
    );
    const insertSession = db.prepare(
      `INSERT OR IGNORE INTO sessions (id, project_id, task, status, pid, started_at, completed_at, exit_code,
                                       created_at, updated_at, claude_session_id, terminal_cols, external_socket,
                                       pre_popout_cols, cli_type)
       VALUES (@id, @project_id, @task, @status, @pid, @started_at, @completed_at, @exit_code,
               @created_at, @updated_at, @claude_session_id, @terminal_cols, @external_socket,
               @pre_popout_cols, @cli_type)`
    );

    const tx = db.transaction(() => {
      for (const row of projects) insertProject.run(row);
      for (const row of sessions) insertSession.run(row);
    });
    tx();

    console.log(`📦 Migrated ${projects.length} project(s) and ${sessions.length} session(s) from dev-swarm.db`);
  } catch (err) {
    console.warn('⚠️  Failed to migrate projects from dev-swarm.db:', err);
  }
}

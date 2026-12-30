import { routeDenial } from './feature-permissions.js';
import { getSession } from './session-manager.js';
import { createHash } from 'node:crypto';
import { getDb } from '../db/index.js';
import { readArchiveSnapshot, writeArchiveSnapshot } from './archive-encryption.js';
import { taskRequest } from './tab-conversation-memory.js';

export function initWorkingMemory() {
  getDb().exec(`CREATE TABLE IF NOT EXISTS agent_working_memory (
    tab_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
    owner TEXT NOT NULL, project TEXT, revision INTEGER NOT NULL, notes TEXT NOT NULL
  )`);
}

export function workingMemory(tab: string, owner: string, project?: string | null) {
  const db = getDb();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_working_memory'").get()) return;
  const row = db
    .prepare('SELECT revision,notes FROM agent_working_memory WHERE tab_id=? AND owner=? AND project IS ?')
    .get(tab, owner, project ?? null) as { revision: number; notes: string } | undefined;
  if (!row) return;
  const identity = JSON.stringify(['working', tab, owner, project ?? null, row.revision]);
  return { revision: row.revision, notes: readArchiveSnapshot(row.notes, identity) };
}

export function replaceWorkingMemory(tab: string, owner: string, project: string | null, base: number, notes: string) {
  const revision = base + 1;
  const identity = JSON.stringify(['working', tab, owner, project, revision]);
  const sealed = writeArchiveSnapshot(notes, identity);
  return getDb().transaction(() => {
    if ((workingMemory(tab, owner, project)?.revision ?? 0) !== base)
      return { status: 'rejected', reason: '工作记忆已更新，请重新读取' };
    getDb()
      .prepare(
        `INSERT INTO agent_working_memory(tab_id,owner,project,revision,notes) VALUES(?,?,?,?,?)
      ON CONFLICT(tab_id) DO UPDATE SET owner=excluded.owner,project=excluded.project,revision=excluded.revision,notes=excluded.notes`,
      )
      .run(tab, owner, project, revision, sealed);
    return { status: 'saved', revision };
  })();
}

// Propagate only an opaque root identifier. An unresolved delegated request
// cannot establish a second independent verification, even across restarts.
export async function taskKey(tab: string, request?: string) {
  const session = getSession(tab);
  if (!session) return;
  const { sessionAgentContext } = await import('./agents/session.js');
  const entry = await taskRequest(sessionAgentContext(session), request);
  if (!entry) return;
  const handoff = /^\[Agent Manager handoff · source_tab_id=[\w-]+ · message_id=([\w-]+)/.exec(entry.text);
  const db = getDb();
  if (handoff) {
    const row = db
      .prepare(`SELECT task_key FROM agent_docs_handoffs WHERE id=? AND target_tab_id=? AND status<>'rejected'`)
      .get(handoff[1], tab) as { task_key: string | null } | undefined;
    return row?.task_key ?? undefined;
  }
  if (db.prepare('SELECT 1 FROM sessions WHERE id=? AND parent_session_id IS NOT NULL').get(tab)) return;
  return createHash('sha256')
    .update(JSON.stringify([tab, entry.source, entry.digest]))
    .digest('hex');
}

// Keep collaboration evidence within its original audience. Knowledge stores
// the root token, never the text of a private batch review.
export function reviewedTask(tab: string, user: string, id: string) {
  if (routeDenial('GET', '/api/agent-docs/batches/:id', user, true)) return;
  return getDb()
    .prepare(
      `SELECT t.task_key,r.verdict FROM agent_docs_handoffs r
    JOIN agent_docs_handoffs t ON t.id=r.reply_to AND t.batch_id=r.batch_id
      AND t.target_tab_id=r.source_tab_id AND t.source_tab_id=r.target_tab_id
    WHERE r.id=? AND r.target_tab_id=? AND r.intent='result' AND r.status='stored'
      AND r.verdict IS NOT NULL AND t.intent='task' AND t.status<>'rejected'`,
    )
    .get(id, tab) as { task_key: string | null; verdict: string } | undefined;
}

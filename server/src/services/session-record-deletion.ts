import {getDb} from '../db/index.js';
import {broadcastEphemeral} from './event-store.js';
import {notificationChanged,notificationSession,putNotification,tabDeletionNoticeSource} from './notifications.js';
import {hasEnabledScheduledTasks,removeSessionTabs} from './session-tabs.js';

type DeletionState = 'pending' | 'failed';
export const SESSION_RECORD_DELETION_BATCH_LIMIT = 1000;
// A full history batch can queue behind another full batch while the worker drains jobs serially.
const QUEUE_LIMIT = 2 * SESSION_RECORD_DELETION_BATCH_LIMIT;
const activeWorkers = new Set<() => void>();

export function sessionRecordDeletion(id: string) {
  return getDb().prepare('SELECT state, close_tab, platform_only FROM session_record_deletions WHERE session_id=?').get(id) as
    {state: DeletionState; close_tab: 0 | 1; platform_only: 0 | 1} | undefined;
}

export function sessionRecordDeletionState(id: string): DeletionState | undefined {
  return sessionRecordDeletion(id)?.state;
}

/** Each cleanup job retains the original archive destination through retries. */
export function enqueueSessionRecordDeletion(id: string, archiveTabId?: string, closeTab = false): boolean {
  if (!closeTab && hasEnabledScheduledTasks(id)) return false;
  const result = getDb().prepare(`INSERT INTO session_record_deletions(session_id, state, archive_tab_id, close_tab)
    SELECT ?, 'pending', ?, ? WHERE (SELECT count(*) FROM session_record_deletions WHERE state='pending') < ?
    ON CONFLICT(session_id) DO UPDATE SET state='pending', requested_at=excluded.requested_at,
      archive_tab_id=COALESCE(session_record_deletions.archive_tab_id,excluded.archive_tab_id),
      close_tab=max(session_record_deletions.close_tab,excluded.close_tab)`).run(id, archiveTabId ?? null, Number(closeTab), QUEUE_LIMIT);
  if (!result.changes && archiveTabId) {
    getDb().prepare(`INSERT INTO session_record_deletions(session_id,state,archive_tab_id)
      VALUES (?,'failed',?) ON CONFLICT(session_id) DO NOTHING`).run(id, archiveTabId);
  }
  // wake schedules a setImmediate, so the transaction finishes before the job runs.
  if (result.changes) for (const wake of activeWorkers) wake();
  return result.changes > 0;
}

export function sessionRecordArchiveTarget(id: string): string | undefined {
  return (getDb().prepare('SELECT archive_tab_id FROM session_record_deletions WHERE session_id=?').get(id) as
    { archive_tab_id: string | null } | undefined)?.archive_tab_id ?? undefined;
}

/** Queue copies before deleting the source, while its cascading grants still exist. */
export function enqueueRecipientClosures(sourceId:string) {
  const db=getDb();
  const copies=db.prepare('SELECT session_id,user_id FROM session_user_access WHERE source_session_id=?')
    .all(sourceId) as {session_id:string;user_id:string}[];
  for (const {session_id} of copies) {
    if (!enqueueSessionRecordDeletion(session_id,undefined,true)) throw Error('共享对话清理队列已满，请稍后重试');
    db.prepare("DELETE FROM scheduled_tasks WHERE target_type='existing' AND target_session_id=?").run(session_id);
    db.prepare('DELETE FROM notifications WHERE session_id=?').run(session_id);
  }
  return copies;
}

export function completeSessionRecordArchive(id: string, archiveTabId: string): void {
  getDb().prepare('UPDATE session_record_deletions SET archive_tab_id=NULL WHERE session_id=? AND archive_tab_id=?').run(id, archiveTabId);
}

export function sessionRecordArchiveState(tabId: string): DeletionState | undefined {
  const row = getDb().prepare(`SELECT state FROM session_record_deletions WHERE archive_tab_id=?
    ORDER BY state='pending' DESC LIMIT 1`).get(tabId) as {state: DeletionState} | undefined;
  return row?.state;
}

export function createSessionRecordDeletionWorker(
  purge: (id: string, closeTab: boolean) => Promise<{ok: boolean}>,
  logError: (error: unknown) => void,
) {
  let scheduled: NodeJS.Immediate | undefined;
  let running: Promise<void> | undefined;
  let closing = false;

  async function runNext(): Promise<boolean> {
    const db = getDb();
    const job = db.prepare(`SELECT d.session_id, d.close_tab, s.created_by_user_id, s.project_id FROM session_record_deletions d
      JOIN sessions s ON s.id=d.session_id WHERE d.state='pending' ORDER BY d.requested_at,d.session_id LIMIT 1`)
      .get() as {session_id: string; close_tab: 0 | 1; created_by_user_id: string | null; project_id: string | null} | undefined;
    if (!job) return false;

    const result = await purge(job.session_id, !!job.close_tab).catch(error => {
      logError(error);
      return {ok: false};
    });
    // An interrupted worker can retry from the durable queue at next startup.
    if (!result.ok && !closing) {
      db.transaction(() => {
        db.prepare("UPDATE session_record_deletions SET state='failed' WHERE session_id=?").run(job.session_id);
        const session = job.close_tab && notificationSession(job.session_id);
        if (session) putNotification(session, {
          source_id: tabDeletionNoticeSource, kind: 'error', state: 'pending',
          title: 'agent 清理失败', body: '后台清理未完成。可以重试，已关闭的 agent 会继续保持关闭。',
        });
      })();
    }
    if (job.created_by_user_id && !closing) {
      const projectPending = !!db.prepare(`SELECT 1 FROM session_record_deletions d
        JOIN sessions s ON s.id=d.session_id
        WHERE d.state='pending' AND s.created_by_user_id=? AND s.project_id IS ? LIMIT 1`)
        .get(job.created_by_user_id, job.project_id);
      broadcastEphemeral({
        type: 'session.record-deletion', session_id: job.session_id, project_id: job.project_id ?? undefined,
        data: { user_id: job.created_by_user_id, state: result.ok ? 'deleted' : 'failed', project_pending: projectPending },
      });
    }
    return true;
  }

  function wake(): void {
    if (closing || scheduled || running) return;
    scheduled = setImmediate(() => {
      scheduled = undefined;
      running = runNext().then(
        processed => { running = undefined; if (processed) wake(); },
        error => { running = undefined; logError(error); },
      );
    });
  }

  function enqueue(id: string, platformOnly = false): boolean {
    if (closing || !enqueueSessionRecordDeletion(id)) return false;
    // Persist the confirmed scope in the same transaction as the batch request.
    getDb().prepare('UPDATE session_record_deletions SET platform_only=? WHERE session_id=?').run(Number(platformOnly), id);
    wake();
    return true;
  }

  function closeTab(id: string, projectId: string | null, ownerId: string): boolean {
    if (closing) return false;
    const db = getDb();
    const existing = sessionRecordDeletion(id);
    if (existing?.close_tab && existing.state === 'pending') return true;
    const accepted = db.transaction(() => {
      if (existing?.state === 'pending') {
        db.prepare('UPDATE session_record_deletions SET close_tab=1 WHERE session_id=?').run(id);
      } else if (!enqueueSessionRecordDeletion(id, undefined, true)) return false;
      db.prepare("DELETE FROM scheduled_tasks WHERE target_type='existing' AND target_session_id=?").run(id);
      db.prepare('DELETE FROM session_share_links WHERE session_id=?').run(id);
      db.prepare('DELETE FROM notifications WHERE session_id=?').run(id);
      return true;
    })();
    if (accepted) {
      if (projectId) {
        removeSessionTabs(id, {projectId, userId:ownerId});
        const granted = db.prepare('SELECT user_id FROM session_user_access WHERE session_id=?').all(id) as {user_id:string}[];
        for (const {user_id} of granted) removeSessionTabs(id, {projectId, userId:user_id});
      }
      notificationChanged(ownerId);
      wake();
    }
    return accepted;
  }

  return {
    start() {
      activeWorkers.add(wake);
      wake();
    },
    wake,
    enqueue,
    closeTab,
    async close() {
      activeWorkers.delete(wake);
      closing = true;
      if (scheduled) clearImmediate(scheduled);
      await running;
    },
  };
}

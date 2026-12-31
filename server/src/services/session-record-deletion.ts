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
  return getDb().prepare('SELECT state, close_tab, platform_only, last_error FROM session_record_deletions WHERE session_id=?').get(id) as
    {state: DeletionState; close_tab: 0 | 1; platform_only: 0 | 1; last_error: string | null} | undefined;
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
      attempts=0, retry_at=0, last_error=NULL,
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

const stages = {
  stop: '停止会话', check: '核对会话状态', archive: '归档公开对话', facts: '保存会话用量',
  account: '核对账号用量', native: '删除原生历史', files: '清理归档文件', record: '清理平台记录',
};
export type DeletionResult = {ok:boolean; error?:string; stage?:keyof typeof stages; code?:string};
const retryDelays = [500, 3000];

// Adapter exceptions may contain paths, credentials or conversation data.
function failureReason(result: DeletionResult) {
  const code = result.code && /^(?:E[A-Z]{2,16}|SQLITE_[A-Z_]{2,32}|[45]\d\d)$/.test(result.code) ? result.code : null;
  const stage = stages[result.stage ?? 'check'];
  return code ? `${stage}失败（${code}）` : `${stage}失败`;
}

export function createSessionRecordDeletionWorker(
  purge: (id: string, closeTab: boolean) => Promise<DeletionResult>,
  logError: (error: unknown) => void,
) {
  let scheduled: NodeJS.Immediate | undefined;
  let retry: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let closing = false;

  function wakeLater(delay: number) {
    if (closing) return;
    retry = setTimeout(wake, delay);
    retry.unref();
  }

  async function runNext(): Promise<boolean> {
    const db = getDb();
    const job = db.prepare(`SELECT d.session_id, d.close_tab, d.attempts, d.retry_at, s.created_by_user_id, s.project_id
      FROM session_record_deletions d JOIN sessions s ON s.id=d.session_id
      WHERE d.state='pending' AND NOT EXISTS (SELECT 1 FROM session_record_deletions source
        WHERE source.archive_tab_id=d.session_id AND source.state='pending')
      ORDER BY d.retry_at,d.requested_at,d.session_id LIMIT 1`)
      .get() as {session_id:string; close_tab:0|1; attempts:number; retry_at:number;
        created_by_user_id:string|null; project_id:string|null} | undefined;
    if (!job) return false;
    const delay = job.retry_at - Date.now();
    if (delay > 0) {
      wakeLater(delay);
      return false;
    }
    let result: DeletionResult;
    try {
      result = await purge(job.session_id, !!job.close_tab);
    } catch (error) {
      result = {ok:false, stage:job.close_tab ? 'stop' : 'check', code:(error as NodeJS.ErrnoException)?.code};
    }
    if (closing) return false;
    if (!result.ok) {
      const reason = failureReason(result);
      const backoff = result.stage && !['EACCES','EPERM','403','404'].includes(result.code ?? '')
        ? retryDelays[job.attempts] : undefined;
      db.transaction(() => {
        db.prepare(`UPDATE session_record_deletions SET state=?,attempts=attempts+1,last_error=?,retry_at=?
          WHERE session_id=?`).run(backoff ? 'pending' : 'failed',reason,backoff ? Date.now()+backoff : 0,job.session_id);
        const session = !backoff && job.close_tab && notificationSession(job.session_id);
        if (session) putNotification(session, {
          source_id: tabDeletionNoticeSource, kind: 'error', state: 'pending',
          title: 'agent 清理失败', body: `${reason}。可以重试，已关闭的 agent 会继续保持关闭。`,
        });
      })();
      logError(new Error(`session=${job.session_id} attempt=${job.attempts+1} ${reason}`));
      if (backoff) return true;
    }
    if (job.created_by_user_id) {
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
    clearTimeout(retry);
    scheduled = setImmediate(() => {
      scheduled = undefined;
      running = runNext().then(
        processed => { running = undefined; if (processed) wake(); },
        error => { running = undefined; wakeLater(1000); logError(error); },
      );
    });
  }

  function enqueue(id: string, platformOnly = false): boolean {
    if (closing) return false;
    const db = getDb();
    // A restart must never turn a platform-only request into native deletion.
    const accepted = db.transaction(() => {
      if (!enqueueSessionRecordDeletion(id)) return false;
      db.prepare('UPDATE session_record_deletions SET platform_only=? WHERE session_id=?').run(Number(platformOnly), id);
      return true;
    })();
    if (accepted) wake();
    return accepted;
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
      clearTimeout(retry);
      if (scheduled) clearImmediate(scheduled);
      await running;
    },
  };
}

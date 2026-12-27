import { storedSteps } from './program-logs.js';
import { programRoot } from './program-execution.js';
import type { AgentContext, AgentTurnNotice } from './agents/types.js';
import { getDb } from '../db/index.js';
import { notificationSession, putNotification } from './notifications.js';
import type { ScheduledTaskRow } from './scheduled-task-runner.js';
import type { Execution, Program } from './program-execution.js';

// The run keeps its timeline position from launch through completion.
export function startProgramCard(task: ScheduledTaskRow, id: string, resumeKey?: string) {
  getDb()
    .prepare(
      `INSERT INTO program_results
    (run_id,task_id,session_id,name,finished,visible_at,alert,result,stdout,stderr,bytes)
    SELECT id,task_id,?,?,'',started_at,0,?,'','',0 FROM scheduled_task_runs WHERE id=?`,
    )
    .run(
      task.target_session_id,
      task.name,
      JSON.stringify({ resumeKey, summary: '', content: [], level: 'info', duration_ms: null, exit_code: null }),
      id,
    );
}

export function recordProgram(task: ScheduledTaskRow, id: string, execution: Execution) {
  const db = getDb(),
    session = task.target_session_id!,
    now = Date.now(),
    finished = new Date(now).toISOString();
  const { files, stdout, stderr, steps, ...result } = execution;
  const alert = !execution.cancelled && !execution.interrupted && ['warning', 'error'].includes(result.level);
  const previous = db
    .prepare(
      "SELECT alert FROM program_results WHERE task_id=? AND finished<>'' ORDER BY finished DESC,rowid DESC LIMIT 1",
    )
    .get(task.id) as { alert: number } | undefined;
  const recovery = !!previous?.alert && !alert && !result.cancelled && !result.interrupted;
  const body = JSON.stringify({ ...result, steps: steps && storedSteps(steps), recovery });
  const logs = steps ? steps.reduce((n, step) => n + (step.output?.log_bytes ?? 0), 0) : result.log_bytes ?? 0;
  const bytes = files.reduce((n, f) => n + f.bytes.length, Buffer.byteLength(body) + logs);
  db.prepare(
    `INSERT INTO program_results(run_id,task_id,session_id,name,finished,visible_at,alert,result,stdout,stderr,bytes,notice_pending)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,1)
    ON CONFLICT(run_id) DO UPDATE SET finished=excluded.finished,alert=excluded.alert,result=excluded.result,
      stdout=excluded.stdout,stderr=excluded.stderr,bytes=excluded.bytes,notice_pending=1`,
  ).run(id, task.id, session, task.name, finished, finished, +alert, body, '', '', bytes);
  files.forEach((f, i) =>
    db.prepare('INSERT INTO program_files VALUES(?,?,?,?,?)').run(id, i, f.name, f.mime, f.bytes),
  );
  // Large snapshots must not grow the database without limit. Preserve lightweight run receipts.
  const expired = db.prepare(
    `DELETE FROM program_results WHERE run_id IN (
    SELECT run_id FROM (SELECT run_id,row_number() OVER w n,sum(bytes) OVER w size FROM program_results
    WHERE task_id=? WINDOW w AS (ORDER BY finished DESC,rowid DESC)) WHERE n>2000 OR size>67108864) RETURNING run_id`,
  ).all(task.id) as {run_id:string}[];
  return { alert, recovery, expired };
}

export async function notifyProgram(
  task: ScheduledTaskRow,
  id: string,
  config: Program,
  execution: Execution,
  alert: boolean,
  recovery: boolean,
) {
  if (config.notify !== 'always' && (config.notify !== 'alerts' || !(alert || recovery))) return;
  const session = notificationSession(task.target_session_id!);
  if (session?.created_by_user_id !== task.user_id) return;
  const title =
    task.name + ' · ' + (execution.failure ? '执行失败' : alert ? '发现异常' : recovery ? '已恢复' : '执行成功');
  putNotification(session, {
    source_id: 'program:' + id,
    kind: alert ? 'error' : 'result',
    state: 'info',
    title,
    body: execution.summary,
  });
  if (config.channel_notify) {
    const { programProjectNotices } = await import('./platform-ai/project-notifications.js');
    const count = programProjectNotices(
      task.user_id,
      task.project_id ?? config.execution_project_id!,
      session.id,
      id,
      title + '\n' + execution.summary,
    );
    return count ? '已加入 ' + count + ' 个渠道发送队列' : '没有可用的项目完成通知订阅';
  }
}

export function programFeed(userId: string, session: string, before: number, projects: string[]) {
  const cursor = getDb()
    .prepare('SELECT visible_at FROM program_results WHERE rowid=? AND session_id=?')
    .get(before, session) as { visible_at: string } | undefined;
  const rows = getDb()
    .prepare(
      `SELECT p.rowid AS seq,p.run_id AS id,p.task_id,p.name,p.session_id,p.visible_at AS published_at,
    p.finished,CASE WHEN json_type(p.result,'$.steps')='array' THEN
    json_set(p.result,'$.steps',(SELECT json_group_array(json_remove(value,'$.output','$.input')) FROM json_each(p.result,'$.steps')))
    ELSE p.result END result,p.analysis,r.trigger,r.scheduled_for,r.started_at,r.status FROM program_results p
    JOIN scheduled_tasks t ON p.task_id=t.id JOIN scheduled_task_runs r ON p.run_id=r.id
    WHERE t.user_id=? AND p.session_id=? AND p.visible_at<=?
    AND coalesce(json_extract(t.program,'$.execution_project_id'),t.project_id) IN (SELECT value FROM json_each(?))
    AND (p.visible_at,p.rowid)<(?,?)
    ORDER BY p.visible_at DESC,p.rowid DESC LIMIT 31`,
    )
    .all(
      userId,
      session,
      new Date().toISOString(),
      JSON.stringify(projects),
      cursor?.visible_at ?? '9999',
      before,
    ) as Array<{
    seq: number;
    result: string;
  }>;
  return {
    messages: rows.slice(0, 30).map((r) => ({ ...r, result: JSON.parse(r.result) })),
    before: rows.length > 30 ? rows[29].seq : null,
  };
}

// Read only opaque references. Check live permissions again at the point of delivery.
export function programTurnNotice(context: AgentContext): AgentTurnNotice | undefined {
  const { id, created_by_user_id: user } = context.session;
  if (!id || !user || context.sharedAccess || (context.actorUserId && context.actorUserId !== user)) return;
  return () => {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT p.task_id,p.run_id,t.project_id,json_extract(t.program,'$.execution_project_id') execution_project_id
      FROM program_results p JOIN scheduled_tasks t ON t.id=p.task_id
      WHERE p.session_id=? AND p.notice_pending=1 AND t.user_id=? AND t.target_session_id=p.session_id
      ORDER BY p.finished DESC,p.rowid DESC LIMIT 3`,
      )
      .all(id, user) as {
      task_id: string;
      run_id: string;
      project_id: string | null;
      execution_project_id: string | null;
    }[];
    const visible = rows.filter((row) => {
      try {
        programRoot(user, {
          target_session_id: id,
          project_id: row.project_id,
          program: { execution_project_id: row.execution_project_id ?? undefined },
        });
        return true;
      } catch {
        return false;
      }
    });
    if (!visible.length) return;
    const refs = visible.map((r) => 'task_id=' + r.task_id + ' run_id=' + r.run_id).join('、');
    return {
      text: '定时任务已结束（' + refs + '），仅在用户提及时按需用 scheduled_tasks.runs 查询，否则忽略。',
      acknowledge() {
        // The native input may already be accepted. A failed receipt must not trigger resubmission.
        try {
          db.prepare(
            'UPDATE program_results SET notice_pending=0 WHERE session_id=? AND run_id IN (SELECT value FROM json_each(?))',
          ).run(id, JSON.stringify(visible.map((r) => r.run_id)));
        } catch {
          console.warn('Could not acknowledge scheduled program references');
        }
      },
    };
  };
}

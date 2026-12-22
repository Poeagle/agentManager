import { getDb } from '../db/index.js';
import { localDateKey, nextConditionDay } from './scheduled-task-conditions.js';
import { notificationSession, putNotification } from './notifications.js';
import type { ScheduledTaskRow } from './scheduled-task-runner.js';
import type { Execution, Program } from './program-execution.js';

interface Totals {
  count: number;
  alerts: number;
}
function periodEnd(time: number, zone: string, period: Program['period']) {
  if (period === 'day') return nextConditionDay(zone, time);
  const minute = Number(new Intl.DateTimeFormat('en-US', { minute: '2-digit', timeZone: zone }).format(time));
  return new Date((Math.floor(time / 60000) + 60 - minute) * 60000).toISOString();
}

// Keep every receipt independent. Only the timeline projection folds consecutive results.
export function recordProgram(task: ScheduledTaskRow, id: string, config: Program, execution: Execution) {
  const db = getDb(),
    session = task.target_session_id!,
    now = Date.now(),
    finished = new Date(now).toISOString();
  const { files, stdout, stderr, ...result } = execution;
  const alert = !execution.cancelled && ['warning', 'error'].includes(result.level);
  const previous = db
    .prepare(
      'SELECT run_id,alert,bucket,result FROM program_results WHERE task_id=? ORDER BY finished DESC,rowid DESC LIMIT 1',
    )
    .get(task.id) as { run_id: string; alert: number; bucket: string | null; result: string } | undefined;
  const recovery = !!previous?.alert && !alert && !result.cancelled;
  const display = config.display ?? 'each';
  let visible: string | null = finished,
    bucket: string | null = null;
  if (display === 'silent' || (display === 'alerts' && !alert && !recovery)) visible = null;
  if (display === 'digest' && !execution.cancelled) {
    visible = periodEnd(now, task.timezone, config.period);
    bucket = 'digest:' + visible;
  } else if (display === 'merge' && !execution.cancelled && !alert && !recovery)
    bucket = 'merge:' + localDateKey(now, task.timezone);
  const totals: Totals = { count: 1, alerts: +alert };
  if (bucket && previous?.bucket === bucket) {
    const old = JSON.parse(previous.result).totals as Totals;
    totals.count += old.count;
    totals.alerts += old.alerts;
    db.prepare('UPDATE program_results SET visible_at=NULL WHERE run_id=?').run(previous.run_id);
  }
  const body = JSON.stringify({ ...result, recovery, ...(bucket ? { totals, digest: display === 'digest' } : {}) });
  const bytes = files.reduce((n, f) => n + f.bytes.length, Buffer.byteLength(body + stdout + stderr));
  db.prepare(
    `INSERT INTO program_results(run_id,task_id,session_id,name,finished,visible_at,bucket,alert,result,stdout,stderr,bytes)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(id, task.id, session, task.name, finished, visible, bucket, +alert, body, stdout, stderr, bytes);
  files.forEach((f, i) =>
    db.prepare('INSERT INTO program_files VALUES(?,?,?,?,?)').run(id, i, f.name, f.mime, f.bytes),
  );
  // Large snapshots must not grow the database without limit. Preserve lightweight run receipts.
  db.prepare(
    `DELETE FROM program_results WHERE run_id IN (
    SELECT run_id FROM (SELECT run_id,row_number() OVER w n,sum(bytes) OVER w size FROM program_results
    WHERE task_id=? WINDOW w AS (ORDER BY finished DESC,rowid DESC)) WHERE n>2000 OR size>67108864)`,
  ).run(task.id);
  return { alert, recovery };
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
    p.finished,p.result,p.analysis,r.started_at,r.status FROM program_results p
    JOIN scheduled_tasks t ON p.task_id=t.id JOIN scheduled_task_runs r ON p.run_id=r.id
    WHERE t.user_id=? AND p.session_id=? AND p.visible_at<=?
    AND coalesce(json_extract(t.program,'$.execution_project_id'),t.project_id) IN (SELECT value FROM json_each(?))
    AND (p.visible_at,p.rowid)<(?,?)
    ORDER BY p.visible_at DESC,p.rowid DESC LIMIT 31`,
    )
    .all(userId, session, new Date().toISOString(), JSON.stringify(projects), cursor?.visible_at ?? '9999', before) as Array<{
    seq: number;
    result: string;
  }>;
  return {
    messages: rows.slice(0, 30).map((r) => ({ ...r, result: JSON.parse(r.result) })),
    before: rows.length > 30 ? rows[29].seq : null,
  };
}

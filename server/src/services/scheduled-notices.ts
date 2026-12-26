import { nanoid } from 'nanoid';
import { getDb } from '../db/index.js';
import { userOwnsProject, userCanUseToolForProject } from '../auth.js';
import { deniedFeature, featureLimits } from './feature-permissions.js';
import { userHasPermission } from './rbac.js';
import { notificationSession, putNotification } from './notifications.js';
import { canScheduleChannelSession } from './agents/scheduling.js';
import { ChannelError } from './platform-ai/channels.js';
import { channelConversationForSession } from './platform-ai/channel-tabs.js';
import {
  effectiveSubscription,
  notificationRecipients,
  enqueueProjectNotice,
  type ProjectNotificationRule,
} from './platform-ai/project-notifications.js';
import { getSession } from './session-manager.js';
import type { ScheduleNotification } from '../shared/schedule-notification.js';
import type { Program } from './program-execution.js';

type Target = {
  project_id: string | null;
  target_session_id?: string | null;
  target_type: string;
  program?: Program | null;
  notification?: ScheduleNotification | null;
};
function mayNotify(user: string) {
  return (
    userHasPermission(user, 'agent_api', 'write') &&
    !deniedFeature(featureLimits(user), ['channel_notifications', 'platform_ai', 'scheduled'], 'write')
  );
}
function targets(user: string, project: string, session?: string | null) {
  if (!userOwnsProject(user, project)) return [];
  const active = new Set(notificationRecipients(user).map((r) => r.id));
  const rules = getDb()
    .prepare(
      `SELECT r.* FROM platform_ai_project_notifications r LEFT JOIN sessions s ON s.id=?
    WHERE r.project_id=? AND r.user_id=? AND r.enabled=1 AND r.on_complete=1 AND ${effectiveSubscription}`,
    )
    .all(session ?? null, project, user) as ProjectNotificationRule[];
  return rules.filter((r) => active.has(r.recipient_id));
}
export function validateNotice(user: string, t: Target) {
  const n = t.notification;
  if (!n) return;
  if (n.channel === 'custom' ? !n.condition : !!n.condition) return '仅自定义通知需要填写判断条件';
  if (n.channel === 'signal' && !t.program) return '仅程序任务支持输出 notify 信号';
  if (n.channel === 'never') return n.recipient_ids ? '关闭渠道通知时请清空接收范围' : undefined;
  if (!mayNotify(user)) return '没有渠道通知权限';
  const project = t.project_id ?? t.program?.execution_project_id;
  const session = t.target_type === 'existing' ? t.target_session_id : null;
  if (!project) {
    const chat = session && channelConversationForSession(session);
    if (!chat || !chat.channel_id || n.recipient_ids) return '仅可通知当前已绑定的外部会话';
    return;
  }
  const allowed = targets(user, project, session);
  if (!allowed.length || n.recipient_ids?.some((id) => !allowed.some((r) => r.recipient_id === id)))
    return '请先配置有效的 agent 完成通知渠道，任务只能选择其中的接收会话';
}

type Run = {
  user_id: string;
  name: string;
  project_id: string | null;
  target_session_id: string | null;
  program: string | null;
  task_id: string;
  notification: string;
  notice_policy: string;
  started_at: string;
  notice_reason: string | null;
};
function readRun(id: string) {
  return getDb()
    .prepare(
      `SELECT r.task_id,r.started_at,r.notice_policy,r.notice_reason,t.name,t.project_id,t.target_session_id,t.user_id,t.program,t.notification
    FROM scheduled_task_runs r JOIN scheduled_tasks t ON t.id=r.task_id WHERE r.id=?`,
    )
    .get(id) as Run | undefined;
}
export function verifyScheduledNotice(id: string, session: string, recipient?: string, conversation?: string) {
  const r = readRun(id);
  const reject = () => new ChannelError('定时通知配置、接收会话或权限已变化', 403, true);
  if (
    !r?.notification ||
    r.notification !== r.notice_policy ||
    !mayNotify(r.user_id) ||
    (r.target_session_id && r.target_session_id !== session)
  )
    throw reject();
  const n: ScheduleNotification = JSON.parse(r.notification);
  if (n.channel === 'never' || (n.recipient_ids && (!recipient || !n.recipient_ids.includes(recipient))))
    throw reject();
  if (!r.project_id && !canScheduleChannelSession(session, r.user_id)) throw reject();
  if (
    conversation &&
    (!channelConversationForSession(session)?.channel_id || channelConversationForSession(session)?.id !== conversation)
  )
    throw reject();
  if (
    r.program &&
    !userCanUseToolForProject(r.user_id, r.project_id ?? JSON.parse(r.program).execution_project_id, 'terminal')
  )
    throw reject();
}

// One terminal result per run, even across native history replay. Commit notices
// with that result, keeping delivery failures separate from execution failures.
export function finishNotices(
  id: string,
  sessionId: string,
  body: string,
  alert: boolean,
  failed: boolean,
  signal = false,
  recovered?: boolean,
) {
  const db = getDb();
  const reason = (text: string) =>
    db.prepare('UPDATE scheduled_task_runs SET notice_reason=? WHERE id=?').run(text, id);
  try {
    db.transaction(() => {
      const r = readRun(id);
      if (!r?.notice_policy || r.notice_reason) return;
      if (r.notice_policy !== r.notification || (r.target_session_id && sessionId !== r.target_session_id)) {
        reason('任务设置已变更');
        return;
      }
      const n: ScheduleNotification = JSON.parse(r.notification);
      const session = getSession(sessionId);
      if (
        !session ||
        session.created_by_user_id !== r.user_id ||
        session.project_id !== r.project_id ||
        session.parent_session_id
      ) {
        reason('目标 agent 已失效');
        return;
      }
      const prior =
        alert || recovered !== undefined
          ? undefined
          : (db
              .prepare(
                `SELECT status,json_extract(execution,'$.state') state FROM scheduled_task_runs
        WHERE task_id=? AND id<>? AND started_at<=? AND (status='failed' OR json_extract(execution,'$.state') IN ('completed','failed'))
        ORDER BY started_at DESC,rowid DESC LIMIT 1`,
              )
              .get(r.task_id, id, r.started_at) as { status: string; state: string } | undefined);
      const recovery = recovered ?? (prior?.state === 'failed' || prior?.status === 'failed');
      const title = r.name + ' · ' + (failed ? '执行失败' : alert ? '发现异常' : recovery ? '已恢复' : '执行成功');
      if (n.site === 'always' || (n.site === 'alerts' && (alert || recovery))) {
        const source = notificationSession(sessionId);
        if (source)
          putNotification(source, {
            source_id: (r.program ? 'program:' : 'schedule:') + id,
            kind: alert ? 'error' : 'result',
            state: 'info',
            title,
            body: body.slice(0, 4000),
          });
      }
      if (n.channel === 'never') {
        reason('渠道通知已关闭');
        return;
      }
      if ((n.channel === 'alerts' && !alert && !recovery) || (n.channel === 'signal' && !signal)) {
        reason('未满足通知条件');
        return;
      }
      const duration = Math.max(0, Math.round((Date.now() - Date.parse(r.started_at)) / 1000));
      const status = title + ' · ' + duration + ' 秒';
      const full = status + '\n' + body.slice(0, 12000);
      const decision = n.channel === 'smart' || n.channel === 'custom' || n.content === 'summary';
      const content = n.content === 'status' ? status : full;
      const metadata = {
        scheduled_notice: {
          channel: n.channel,
          condition: n.condition,
          content: n.content,
          status,
          ...(decision && n.content === 'status' && { evaluation: full }),
        },
        direct: !decision,
      };
      const project = r.project_id ?? (r.program && JSON.parse(r.program).execution_project_id);
      let count = 0;
      if (project) {
        for (const rule of targets(r.user_id, project, sessionId)) {
          if (n.recipient_ids && !n.recipient_ids.includes(rule.recipient_id)) continue;
          try {
            enqueueProjectNotice(
              rule,
              session,
              'scheduled:' + id,
              'complete',
              content,
              null,
              null,
              undefined,
              metadata,
            );
            count++;
          } catch (error) {
            if (!(error instanceof ChannelError)) throw error;
          }
        }
      } else {
        const chat = channelConversationForSession(sessionId);
        if (chat?.channel_id) {
          verifyScheduledNotice(id, sessionId, undefined, chat.id);
          db.prepare(
            `INSERT OR IGNORE INTO platform_ai_outbox(id,conversation_id,dedupe_key,content,reply_context,schedule_run_id)
            VALUES(?,?,?,?,?,?)`,
          ).run(
            nanoid(16),
            chat.id,
            'scheduled-result:' + sessionId + ':' + id,
            content,
            JSON.stringify({ ...metadata, recipient_name: chat.title }),
            id,
          );
          count++;
        }
      }
      reason(count ? '已加入发送队列' : '没有可用的授权渠道');
    })();
  } catch {
    reason('通知处理失败，执行结果已保留');
  }
}

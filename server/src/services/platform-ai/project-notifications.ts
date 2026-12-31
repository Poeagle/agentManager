import {sessionAgentId} from '../agents/registry.js';
import {chatSelection,replaceChats} from './agent-chats.js';
import {verifyScheduledNotice} from '../scheduled-notices.js';
import {deniedFeature,featureLimits} from '../feature-permissions.js';
import {canScheduleChannelSession} from '../agents/scheduling.js';
import {agentForSession} from '../agents/index.js';
import type {FastifyInstance} from 'fastify';
import Database from 'better-sqlite3';
import {createHash} from 'crypto';
import {nanoid} from 'nanoid';
import {z} from 'zod';
import {getDb,mainWrite} from '../../db/index.js';
import {findUserById,userCanUseToolForProject,userCanUseSessionTool,userOwnsProject,userProjectIds} from '../../auth.js';
import {userHasPermission} from '../rbac.js';
import {sessionPresenter} from '../session-labels.js';
import {getSession} from '../session-manager.js';
import type {AgentTextMessage} from '../prompt-context.js';
import {ChannelError} from './channels.js';
import {publicFailure} from './config.js';
import {refreshConversation} from './live.js';
import {notificationReplyTarget,replyTurnKey} from './quoted-replies.js';
import {activeWebChannelTabs, channelChatDisplayName} from './channel-tabs.js';
import {formatTaskNotification,getConversation} from './store.js';
import {nativeConversationId} from '../session-identity.js';
import {readConversation} from '../conversation-reader.js';
import {sessionAgentContext} from '../agents/session.js';
import {hasScheduledConversationInput,isConversationInput,linkConversationInputs,precedingScheduledInput} from '../conversation-input-links.js';

export interface NotificationRecipient {
  id: string; name: string; channel_id: string; external_user_id: string; chat_id: string; group: boolean; local?: boolean;
}
export interface ProjectNotificationRule {
  id: string; user_id: string; project_id: string; recipient_id: string; conversation_id: string;
  is_default: number; enabled: number; on_complete: number; on_input: number; since_ms: number;
}
interface Watch extends ProjectNotificationRule { session_id: string; failures: number; rechecks: number }

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 40);

/** Only already-authorized identities are selectable. No credentials are returned. */
export function notificationRecipients(userId: string): NotificationRecipient[] {
  const bindings = getDb().prepare(`SELECT b.id,b.channel_id,b.external_user_id,ch.name,
    COALESCE(s.last_chat_id,(SELECT c.external_chat_id FROM platform_ai_conversations c
      WHERE c.user_id=b.user_id AND c.channel_id=b.channel_id AND c.external_user_id=b.external_user_id
      ORDER BY c.rowid DESC LIMIT 1),b.external_user_id) AS chat_id
    FROM platform_ai_bindings b JOIN platform_ai_channels ch ON ch.id=b.channel_id
    LEFT JOIN platform_ai_channel_senders s ON s.channel_id=b.channel_id AND s.external_user_id=b.external_user_id
    WHERE b.user_id=? AND ch.enabled=1 AND ch.kind!='wecom_webhook'`).all(userId) as Array<Omit<NotificationRecipient, 'group'>>;
  const chats = getDb().prepare(`
    SELECT c.id,c.channel_id,c.external_user_id,c.external_chat_id AS chat_id,c.title,ch.name AS channel_name
    FROM platform_ai_conversations c JOIN platform_ai_channels ch ON ch.id=c.channel_id
    JOIN platform_ai_bindings b ON b.channel_id=c.channel_id AND b.user_id=c.user_id AND b.external_user_id=c.external_user_id
    WHERE c.user_id=? AND ch.enabled=1 AND NOT EXISTS (
      SELECT 1 FROM session_record_deletions d WHERE d.session_id=c.session_id AND d.close_tab=1
    )
    ORDER BY c.updated_at DESC,c.rowid DESC
  `).all(userId) as Array<{id: string; channel_id: string; external_user_id: string; chat_id: string; title: string; channel_name: string}>;
  const local = activeWebChannelTabs(userId);
  const groups = getDb().prepare(`SELECT n.id,n.channel_id,ch.name FROM platform_ai_notification_targets n
    JOIN platform_ai_channels ch ON ch.id=n.channel_id WHERE n.user_id=? AND ch.enabled=1 AND ch.kind='wecom_webhook'`)
    .all(userId) as Array<{id: string; channel_id: string; name: string}>;
  return [
    ...chats.map(({id, title, channel_name, ...row}) => ({
      ...row, id: `chat:${id}`, name: `${channel_name} · ${channelChatDisplayName(title, row.chat_id === row.external_user_id)}`, group:false,
    })),
    ...bindings.map(row => ({...row, id: `binding:${row.id}`, name: `${row.name} · ${row.external_user_id}`, group: false})),
    ...local.map(row => ({id: `manager:${row.id}`, name: row.name, channel_id: '', external_user_id: userId,
      chat_id: `manager:${row.conversation_id}`, group: false, local: true})),
    ...groups.map(row => ({...row, id: `target:${row.id}`, name: `${row.name}（群通知）`, external_user_id: userId, chat_id: `notifications:${userId}`, group: true})),
  ];
}

export function projectNotificationSettings(userId: string, scope: 'accessible' | 'owned' = 'accessible', includeAgents=false) {
  const allowed = userProjectIds(userId);
  const db = getDb();
  const projects = ((scope === 'owned'
    ? db.prepare('SELECT id,name FROM projects WHERE owner_id=? ORDER BY name,id').all(userId)
    : db.prepare('SELECT id,name FROM projects ORDER BY name,id').all()) as Array<{id: string; name: string}>)
    .filter(project => allowed.has(project.id));
  const projectIds = new Set(projects.map(project => project.id));
  const rules = (db.prepare(`SELECT r.*,
    (SELECT w.error FROM platform_ai_project_notification_watches w WHERE w.rule_id=r.id AND w.error IS NOT NULL LIMIT 1) AS error
    FROM platform_ai_project_notifications r WHERE r.user_id=? ORDER BY r.rowid`).all(userId) as ProjectNotificationRule[])
    .filter(rule => projectIds.has(rule.project_id));
  return {projects, recipients: notificationRecipients(userId), rules: rules.filter(r=>r.is_default),
    ...(includeAgents && {agents: noticeAgents(userId,projectIds), custom_rules: rules.filter(r=>!r.is_default)})};
}

const ruleInput = z.object({
  project_id: z.string().min(1).max(256), recipient_id: z.string().min(1).max(300),
  enabled: z.boolean(), on_complete: z.boolean(), on_input: z.boolean(),
}).strict().refine(value => value.on_complete || value.on_input, {message: '请至少选择一种通知事件'});

export function saveProjectNotification(userId: string, value: unknown, id?: string, isDefault=true): ProjectNotificationRule {
  const input = ruleInput.parse(value);
  if (!userOwnsProject(userId, input.project_id)) throw new ChannelError('项目不存在或无访问权限', 404);
  const previous = id ? getDb().prepare('SELECT * FROM platform_ai_project_notifications WHERE id=? AND user_id=?').get(id, userId) as ProjectNotificationRule | undefined : undefined;
  if (id && !previous) throw new ChannelError('通知规则不存在', 404);
  const recipient = notificationRecipients(userId).find(item => item.id === input.recipient_id);
  if (!recipient && (!previous || input.enabled || previous.recipient_id !== input.recipient_id || previous.project_id !== input.project_id)) {
    throw new ChannelError('请选择已启用且已绑定当前用户的通知渠道');
  }
  const duplicate = getDb().prepare('SELECT id,is_default FROM platform_ai_project_notifications WHERE user_id=? AND project_id=? AND recipient_id=? AND id<>?')
    .get(userId, input.project_id, input.recipient_id, id || '');
  if (duplicate && !id && isDefault && !(duplicate as ProjectNotificationRule).is_default) {
    return saveProjectNotification(userId,input,(duplicate as ProjectNotificationRule).id);
  }
  if (duplicate) throw new ChannelError('此项目已配置该通知渠道，请修改现有规则', 409);
  return getDb().transaction(() => {
    const ruleId = id || nanoid(16);
    const changedDestination = !previous || previous.project_id !== input.project_id || previous.recipient_id !== input.recipient_id;
    let conversationId = previous?.conversation_id;
    if (changedDestination) {
      if (!recipient) throw new ChannelError('接收渠道已失效');
      const chatId = recipient.group ? `project:${ruleId}:${nanoid(8)}` : recipient.chat_id;
      const existing = getDb().prepare(`SELECT id FROM platform_ai_conversations WHERE user_id=? AND COALESCE(channel_id,'')=? AND external_chat_id=? AND external_user_id=?`)
        .get(userId, recipient.group || recipient.local ? '' : recipient.channel_id, chatId, recipient.external_user_id) as {id: string} | undefined;
      if (existing && getDb().prepare(`
        SELECT 1 FROM platform_ai_project_notifications WHERE user_id=? AND project_id=? AND conversation_id=? AND id<>?
      `).get(userId, input.project_id, existing.id, ruleId)) {
        throw new ChannelError('此项目已配置该聊天的通知，请修改现有规则', 409);
      }
      conversationId = existing?.id || nanoid(16);
      if (!existing) getDb().prepare(`INSERT INTO platform_ai_conversations
          (id,user_id,channel_id,external_chat_id,external_user_id,title) VALUES (?,?,?,?,?,?)`)
          .run(conversationId, userId, recipient.group || recipient.local ? null : recipient.channel_id, chatId, recipient.external_user_id, '项目自动通知');
    }
    if (!conversationId || !getConversation(conversationId)) throw new ChannelError('通知会话不可访问或正在清理',409);
    // Re-enabling starts a new observation window; never replay old completed work.
    const since = changedDestination || (!previous?.enabled && input.enabled) ? Math.max(Date.now(), (previous?.since_ms || 0) + 1) : previous!.since_ms;
    getDb().prepare(`INSERT INTO platform_ai_project_notifications
      (id,user_id,project_id,recipient_id,conversation_id,enabled,on_complete,on_input,since_ms) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,recipient_id=excluded.recipient_id,
      conversation_id=excluded.conversation_id,enabled=excluded.enabled,on_complete=excluded.on_complete,on_input=excluded.on_input,since_ms=excluded.since_ms`)
      .run(ruleId, userId, input.project_id, input.recipient_id, conversationId, Number(input.enabled), Number(input.on_complete), Number(input.on_input), since);
    if(previous && changedDestination && dbHasTargets(ruleId)) throw new ChannelError('已有 agent 独立订阅，请先移除默认订阅再新增渠道',409);
    getDb().prepare('UPDATE platform_ai_project_notifications SET is_default=? WHERE id=?').run(+isDefault,ruleId);
    if (changedDestination || (!previous?.enabled && input.enabled)) {
      getDb().prepare('DELETE FROM platform_ai_project_notification_watches WHERE rule_id=?').run(ruleId);
    }
    if (input.enabled && isDefault) getDb().prepare(`INSERT INTO platform_ai_project_notification_watches (rule_id,session_id,next_check_at)
      SELECT ?,id,? FROM sessions WHERE project_id=? AND created_by_user_id=? AND status IN ('pending','launching','running','detached','released')
      ON CONFLICT(rule_id,session_id) DO UPDATE SET next_check_at=excluded.next_check_at`)
      .run(ruleId, Date.now(), input.project_id, userId);
    return getDb().prepare('SELECT * FROM platform_ai_project_notifications WHERE id=?').get(ruleId) as ProjectNotificationRule;
  })();
}

export function replaceChannelProjects(userId: string, tabId: string, recipientId: string | undefined, projectIds: string[]): void {
  const channelId = tabId.startsWith('channel:') ? tabId.slice('channel:'.length) : '';
  const id = channelId ? recipientId : `manager:${tabId}`;
  const {projects, recipients, rules} = projectNotificationSettings(userId, 'owned');
  const recipient = recipients.find(item => item.id === id && item.channel_id === channelId);
  if (!recipient) throw new ChannelError('请选择此渠道下已授权的接收会话', 404);
  const allowedProjects = new Set(projects.map(project => project.id));
  if (projectIds.some(projectId => !allowedProjects.has(projectId))) throw new ChannelError('项目不存在或无访问权限', 404);
  const existing = rules.filter(rule => rule.recipient_id === id
    || (id?.startsWith('chat:') && rule.recipient_id.startsWith('binding:') && rule.conversation_id === id.slice(5)));
  const selected = new Set(projectIds);
  const existingProjects = new Set(existing.map(rule => rule.project_id));

  for (const rule of existing) {
    if (!selected.has(rule.project_id)) removeDefault(userId,rule.id);
  }
  for (const projectId of selected) {
    if (!existingProjects.has(projectId)) saveProjectNotification(userId, {
      project_id: projectId, recipient_id: recipient.id, enabled: true, on_complete: true, on_input: true,
    });
  }
}

export function canNotifyProject(rule: ProjectNotificationRule, sessionId: string, programRun?: string): boolean {
  const user = findUserById(rule.user_id);
  const session = getSession(sessionId);
  return !!(rule.enabled && appliesTo(rule,sessionId) && user && !user.disabled && userHasPermission(user.id, 'agent_api') && session && !session.parent_session_id
    && session.created_by_user_id === rule.user_id
    && (session.project_id === rule.project_id || (session.project_id === null && programRun
      && canScheduleChannelSession(sessionId, user.id) && getDb().prepare(`
        SELECT 1 FROM program_results p JOIN scheduled_tasks t ON t.id=p.task_id
        WHERE p.run_id=? AND p.session_id=? AND t.user_id=? AND t.target_session_id=? AND t.project_id IS NULL
          AND json_extract(t.program,'$.execution_project_id')=? AND (json_extract(t.program,'$.channel_notify')=1 OR t.notification IS NOT NULL)
      `).get(programRun, sessionId, user.id, sessionId, rule.project_id)))
    && userCanUseSessionTool(user.id, sessionId, agentForSession(session).descriptor.id, session.mode === 'terminal' ? 'terminal' : 'session'));
}

/** Recheck pending delivery authorization, including revocation after enqueue. */
export function authorizeProjectNotice(key: string, conversationId: string) {
  const [,ruleId,sessionId,kind,since,source,runId] = key.split(':');
  const rule = getDb().prepare('SELECT * FROM platform_ai_project_notifications WHERE id=? AND conversation_id=?').get(ruleId, conversationId) as ProjectNotificationRule | undefined;
  if (!rule || deniedFeature(featureLimits(rule.user_id),['channel_notifications','platform_ai'],'write') || String(rule.since_ms) !== since || !canNotifyProject(rule, sessionId, (source === 'program'||source==='scheduled') ? runId : undefined) || !(kind === 'error' ? true : kind === 'complete' ? rule.on_complete : rule.on_input)) {
    throw new ChannelError('项目通知已停用或会话访问权限已失效', 403, true);
  }
  if(source==='scheduled')verifyScheduledNotice(runId,sessionId,rule.recipient_id);
  if(source==='program' && (deniedFeature(featureLimits(rule.user_id),['channel_notifications','platform_ai'],'write') ||
      !userCanUseToolForProject(rule.user_id,rule.project_id,'terminal')))throw new ChannelError('无权发送程序通知',403,true);
  const recipient = notificationRecipients(rule.user_id).find(item => item.id === rule.recipient_id);
  if (!recipient) throw new ChannelError('通知渠道或用户绑定已失效', 403, true);
  if (recipient.group || recipient.local) return recipient;
  const conversation = getDb().prepare(`
    SELECT external_chat_id FROM platform_ai_conversations WHERE id=? AND channel_id=? AND external_user_id=? AND user_id=?
  `).get(conversationId, recipient.channel_id, recipient.external_user_id, rule.user_id) as {external_chat_id: string} | undefined;
  if (!conversation) throw new ChannelError('项目通知的原企微会话已失效', 403, true);
  // Legacy binding-based subscriptions retain their original chat even if the
  // same account later starts using another chat with this bot.
  return {...recipient, chat_id: conversation.external_chat_id};
}

export function enqueueProjectNotice(
  rule: ProjectNotificationRule,
  session: NonNullable<ReturnType<typeof getSession>>,
  key: string,
  kind: 'complete' | 'input' | 'error',
  body: string,
  turnKey: string | null,
  personalId?: number | null,
  completion?: CompletionNotice,
  extra?:Record<string,unknown>,
) {
  const dedupe = `project-notice:${rule.id}:${session.id}:${kind}:${rule.since_ms}:${key}`;
  const recipient = authorizeProjectNotice(dedupe, rule.conversation_id);
  const label = sessionPresenter(rule.user_id)(session);
  const content = formatTaskNotification(`${label.project_name} | ${label.tab_name}`, body);
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO platform_ai_messages (id,conversation_id,external_id,role,content,status) VALUES (?,?,?,'notice',?,'done')`,
    )
    .run(nanoid(16), rule.conversation_id, dedupe, content);
  getDb()
    .prepare(
      `INSERT OR IGNORE INTO platform_ai_outbox (id,conversation_id,dedupe_key,content,destination_channel_id,reply_context,schedule_run_id)
        VALUES (?,?,?,?,?,?,?)`,
    )
    .run(
      nanoid(16),
      rule.conversation_id,
      dedupe,
      content,
      recipient.group ? recipient.channel_id : null,
      JSON.stringify({
        notification_target: notificationReplyTarget(session.id, turnKey),
        direct: (noticePreference(session.id)?.policy??'smart')!=='smart',
        recipient_name:recipient.name, ...extra,
        ...(personalId ? { personal_notification_id: personalId } : {}),
        ...(completion ? { completion } : {}),
      }),
      key.startsWith('program:') ? key.slice(8) : key.startsWith('scheduled:')?key.slice(10):null,
    );
}

// Explicitly opted-in summaries use the existing project subscriptions and delivery checks.
export function programProjectNotices(
  userId: string,
  projectId: string,
  sessionId: string,
  runId: string,
  body: string,
) {
  const session = getSession(sessionId);
  if (!session) return 0;
  const rules = getDb()
    .prepare(
      `SELECT * FROM platform_ai_project_notifications
    WHERE user_id=? AND project_id=? AND enabled=1 AND on_complete=1`,
    )
    .all(userId, projectId) as ProjectNotificationRule[];
  let count = 0;
  for (const rule of rules) {
    try {
      getDb().transaction(() => enqueueProjectNotice(rule, session, 'program:' + runId, 'complete', body, null))();
      refreshConversation(rule.conversation_id);
      count++;
    } catch (e) {
      if (!(e instanceof ChannelError)) throw e;
    }
  }
  return count;
}

export interface CompletionNotice {
  session_id:string;
  native_id:string;
  timestamp:string|null;
  text_length:number;
  text_hash:string;
}

export function completionNotice(sessionId:string,text:string,timestamp:string|null):CompletionNotice|undefined {
  const session=getSession(sessionId),nativeId=session&&nativeConversationId(session);
  if(nativeId&&text)return {session_id:sessionId,native_id:nativeId,timestamp,text_length:text.length,text_hash:hash(text)};
}

/** The public excerpt may be clipped. Require a unique native final before
 * linking it to a web read receipt or to the preceding scheduled input. */
export async function resolveCompletionNotice(userId:string,notice:CompletionNotice|undefined):Promise<{personalId:number|null;scheduled?:boolean}> {
  const session=notice&&getSession(notice.session_id);
  if(!notice||!session||session.created_by_user_id!==userId||nativeConversationId(session)!==notice.native_id)return {personalId:null};
  const project=session.project_id?getDb().prepare('SELECT path FROM projects WHERE id=?').get(session.project_id) as {path:string}|undefined:undefined;
  const binding={...session,cli_type:session.cli_type??null,codex_session_id:session.codex_session_id??null,claude_session_id:session.claude_session_id??null,project_path:project?.path??null};
  try {
    const page=await readConversation(binding,{limit:80});
    const matches=page.messages.filter(item=>item.role==='assistant'&&item.phase==='final'&&
      (!notice.timestamp||item.timestamp===notice.timestamp)&&hash(item.text.slice(-notice.text_length))===notice.text_hash);
    if(matches.length!==1)return {personalId:null};
    const final=matches[0],index=page.messages.indexOf(final);
    const personal=getDb().prepare(`SELECT id FROM notifications WHERE user_id=? AND session_id=? AND native_id=?
      AND message_id=? AND kind IN ('result','question') ORDER BY kind='result' DESC LIMIT 1`).get(userId,session.id,notice.native_id,final.id) as {id:number}|undefined;
    let previous=linkConversationInputs(session.id,notice.native_id,page.messages.slice(0,index)).reverse().find(isConversationInput);
    if(!previous&&page.has_more){
      const older=await readConversation(binding,{before:final.id,limit:80});
      if(older.available&&!older.reset&&older.generation===page.generation)previous=linkConversationInputs(session.id,notice.native_id,older.messages).reverse().find(isConversationInput);
    }
    return {personalId:personal?.id??null,...(previous?{scheduled:previous.input_source?.kind==='scheduled'}:{})};
  }catch{return {personalId:null};}
}

/** Legacy errors may have been queued before personal notifications filtered the source. */
export async function isScheduledProjectError(userId:string,sessionId:string,messageId:string|null):Promise<boolean> {
  if(!messageId||!hasScheduledConversationInput(sessionId))return false;
  const session=getSession(sessionId),nativeId=session&&nativeConversationId(session);
  if(!session||!nativeId||session.created_by_user_id!==userId)return false;
  const binding={...session,cli_type:session.cli_type??null,codex_session_id:session.codex_session_id??null,claude_session_id:session.claude_session_id??null,project_path:sessionAgentContext(session).projectPath??null};
  return await precedingScheduledInput(binding,nativeId,messageId).catch(()=>undefined)===true;
}

/** The notification observer shares the HTTP thread. Contended writes yield
 * to its next scan instead of waiting synchronously on SQLite's busy handler. */
function writeObservation<T>(write: (db: Database.Database) => T): T {
  const db = getDb();
  const timeout = db.pragma('busy_timeout', {simple: true});
  db.pragma('busy_timeout = 0');
  try { return write(db); }
  finally { db.pragma(`busy_timeout = ${timeout}`); }
}

/** Event-driven observation; durable watches recover delayed native logs/restarts. */
export class ProjectNotifications {
  private pending = new Map<string, Promise<void>>();
  private lastDiscovery = 0;
  private retryAt = 0;
  private structuredSince:number;
  constructor(private app: FastifyInstance, private signal: AbortSignal) {
    const db=getDb();db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES('project-notice-structured-since',?)").run(String(Date.now()));
    this.structuredSince=Number((db.prepare("SELECT value FROM settings WHERE key='project-notice-structured-since'").get() as {value:string}).value);
  }

  wake(sessionId: string, urgent = false): void {
    const now = Date.now();
    writeObservation(db => db.prepare(`INSERT INTO platform_ai_project_notification_watches (rule_id,session_id,next_check_at,rechecks)
      SELECT r.id,s.id,?,? FROM platform_ai_project_notifications r JOIN sessions s ON s.project_id=r.project_id AND s.created_by_user_id=r.user_id
      WHERE r.enabled=1 AND ${effectiveSubscription} AND s.id=?
      ON CONFLICT(rule_id,session_id) DO UPDATE SET next_check_at=MIN(next_check_at,excluded.next_check_at),rechecks=MAX(rechecks,excluded.rechecks)
      WHERE failures=0`).run(now + 250, urgent ? 3 : 0, sessionId));
  }

  tick(): void {
    const now = Date.now();
    if (this.signal.aborted || now < this.retryAt) return;
    if (now - this.lastDiscovery >= 30000) {
      writeObservation(db => db.prepare(`INSERT OR IGNORE INTO platform_ai_project_notification_watches (rule_id,session_id,next_check_at)
        SELECT r.id,s.id,? FROM platform_ai_project_notifications r JOIN sessions s ON s.project_id=r.project_id AND s.created_by_user_id=r.user_id
        WHERE r.enabled=1 AND ${effectiveSubscription} AND (s.status IN ('pending','launching','running','detached','released')
        OR (julianday(s.updated_at)-2440587.5)*86400000>=r.since_ms)`).run(now));
      this.lastDiscovery = now;
    }
    const watches = getDb().prepare(`SELECT r.*,w.session_id,w.failures,w.rechecks FROM platform_ai_project_notification_watches w
      JOIN platform_ai_project_notifications r ON r.id=w.rule_id WHERE r.enabled=1 AND w.next_check_at<=?
      ORDER BY CASE WHEN w.rechecks>0 THEN 0 ELSE 1 END,w.next_check_at,w.rowid LIMIT 20`).all(now) as Watch[];
    for (const watch of watches) {
      if (this.pending.size >= 2) break;
      const key = `${watch.id}:${watch.session_id}`;
      if (this.pending.has(key)) continue;
      const work = this.observe(watch).catch(error => {
        if (this.retryAt <= Date.now()) this.app.log.warn({error: publicFailure(error)}, 'Project notification check deferred');
        this.retryAt = Date.now() + 5_000;
      }).finally(() => this.pending.delete(key));
      this.pending.set(key, work);
    }
  }

  async drain(): Promise<void> { await Promise.allSettled([...this.pending.values()]); }

  private alreadyTracked(watch: Watch, message?: AgentTextMessage): boolean {
    if (!message?.task_reference) return false;
    const tasks = getDb().prepare(`SELECT c.channel_id,c.external_user_id,c.user_id FROM platform_ai_tasks t
      JOIN platform_ai_conversations c ON c.id=t.conversation_id WHERE t.session_id=? AND t.user_id=? AND t.source_ref=?
      AND t.status NOT IN ('cancelled','superseded','suspended','failed')`).all(watch.session_id, watch.user_id, message.task_reference) as Array<{channel_id: string | null; external_user_id: string; user_id: string}>;
    const recipient = notificationRecipients(watch.user_id).find(item => item.id === watch.recipient_id);
    return !!recipient && tasks.some(task => recipient.group || (task.channel_id === recipient.channel_id && task.external_user_id === recipient.external_user_id));
  }

  private record(watch: Watch, key: string, kind?: 'complete' | 'input' | 'error', body = '', turnKey:string|null=null, personalId:number|null=null, completion?:CompletionNotice): void {
    writeObservation(db => mainWrite(db, () => {
      // Settings/permissions may have changed while the model/API call was pending.
      const rule = getDb().prepare('SELECT * FROM platform_ai_project_notifications WHERE id=?').get(watch.id) as ProjectNotificationRule | undefined;
      if (!rule || rule.conversation_id !== watch.conversation_id || rule.since_ms !== watch.since_ms || !canNotifyProject(rule, watch.session_id)) return;
      const session = getSession(watch.session_id)!;
      if(kind==='complete' && noticePreference(watch.session_id)?.policy==='alerts')return;
      const inserted = getDb().prepare('INSERT OR IGNORE INTO platform_ai_project_notification_receipts (rule_id,session_id,event_key) VALUES (?,?,?)')
        .run(watch.id, watch.session_id, key);
      if (!inserted.changes || !kind || !(kind === 'error' ? true : kind === 'complete' ? rule.on_complete : rule.on_input)) return;
      enqueueProjectNotice(rule,session,key,kind,body,turnKey,personalId,completion);
    }));
    refreshConversation(watch.conversation_id);
  }

  private seen(watch: Watch, key: string): boolean {
    return !!getDb().prepare('SELECT 1 FROM platform_ai_project_notification_receipts WHERE rule_id=? AND session_id=? AND event_key=?').get(watch.id, watch.session_id, key);
  }

  private async observe(watch: Watch): Promise<void> {
    const update = (delay: number, failures = 0, error: string | null = null) => writeObservation(db => db.prepare(`UPDATE platform_ai_project_notification_watches
      SET next_check_at=?,failures=?,error=? WHERE rule_id=? AND session_id=?`).run(Date.now() + delay, failures, error, watch.id, watch.session_id));
    update(30000);
    const pref=noticePreference(watch.session_id);
    const since=Math.max(watch.since_ms,pref?.since_ms??0);
    try {
      if (!canNotifyProject(watch, watch.session_id)) { update(300000); return; }
      if (!notificationRecipients(watch.user_id).some(item => item.id === watch.recipient_id)) { update(300000, 1, '通知渠道已停用或用户绑定已失效'); return; }
      const {platformApi} = await import('./tools.js');
      const native = await platformApi(this.app, watch.user_id, 'GET', `/api/sessions/${encodeURIComponent(watch.session_id)}/agent-messages`);
      const messages = (native.messages || []) as AgentTextMessage[];
      const latestUser = [...messages].reverse().find(message => message.role === 'user');
      const display = await platformApi(this.app, watch.user_id, 'GET', `/api/sessions/${encodeURIComponent(watch.session_id)}/state`);
      const session=getSession(watch.session_id),nativeId=session&&nativeConversationId(session);
      const structuredInteraction=nativeId&&getDb().prepare(`SELECT 1 FROM notifications WHERE user_id=? AND session_id=? AND native_id=?
        AND kind IN ('question','approval') AND state='pending' AND created_at>=? LIMIT 1`).get(watch.user_id,watch.session_id,nativeId,new Date(Math.max(since,this.structuredSince)).toISOString());
      if (!structuredInteraction && watch.on_input && display.processState === 'waiting_for_input'
        && (['choice','confirmation'].includes(display.promptType))) {
        const key = hash(['prompt', latestUser?.task_reference || latestUser?.timestamp || watch.since_ms, display.choices || [], display.promptType]);
        if (!this.seen(watch, key)) {
          const choices: string[] = display.choices || [];
          this.record(watch, key, 'input', `工作 Agent 正在等待交互确认，请打开对应 agent 处理。${choices.length ? '\n\n' + choices.join('\n') : ''}`,replyTurnKey(latestUser));
        }
      }
      if(nativeId){
        const rows=getDb().prepare(`SELECT id,kind,body,message_id,turn_id FROM notifications
          WHERE user_id=? AND session_id=? AND native_id=? AND kind IN ('question','approval','error') AND state='pending' AND created_at>=?
          AND NOT EXISTS (SELECT 1 FROM platform_ai_project_notification_receipts r WHERE r.rule_id=? AND r.session_id=notifications.session_id AND r.event_key=('structured:'||notifications.id||':'||COALESCE(notifications.message_id,''))) ORDER BY id LIMIT 100`)
          .all(watch.user_id,watch.session_id,nativeId,new Date(Math.max(since,this.structuredSince)).toISOString(),watch.id) as Array<{id:number;kind:string;body:string;message_id:string|null;turn_id:string|null}>;
        for(const row of rows){
          const key='structured:'+row.id+':'+(row.message_id||'');if(this.seen(watch,key))continue;
          if(row.kind==='error'&&await isScheduledProjectError(watch.user_id,watch.session_id,row.message_id)){
            this.record(watch,key);
            continue;
          }
          let turnKey=row.kind==='question'&&row.message_id&&row.turn_id?'turn:'+row.turn_id:null;
          if(!turnKey&&row.kind==='question'&&row.message_id&&session&&latestUser){
            // A quote may target a turn only when the native history proves
            // which user message owns this exact question.
            const project=session.project_id?getDb().prepare('SELECT path FROM projects WHERE id=?').get(session.project_id) as {path:string}|undefined:undefined;
            try {
              const page=await readConversation({...session,cli_type:sessionAgentId(session),codex_session_id:session.codex_session_id||null,claude_session_id:session.claude_session_id||null,project_path:project?.path||null},{limit:100});
              const index=page.messages.findIndex(item=>item.id===row.message_id);
              const user=index>=0?[...page.messages.slice(0,index)].reverse().find(item=>item.role==='user'):undefined;
              if(user&&user.timestamp===latestUser.timestamp&&user.text===latestUser.text)turnKey=replyTurnKey(latestUser);
            }catch{/* Unknown ownership must not be guessed. */}
          }
          this.record(watch,key,row.kind==='error'?'error':'input',row.body,turnKey,row.id);
        }
      }
      // Timestamps and durable receipts prevent stale finals from becoming new notifications.
      const finals = session?.parent_session_id ? [] : messages.filter(message => message.role === 'assistant' && message.phase === 'final'
        && message.timestamp && Date.parse(message.timestamp) >= since && message.text.trim());
      for (const message of finals) {
        const owningUser = [...messages].reverse().find(m => m.role === 'user' && !!m.timestamp && !!message.timestamp && Date.parse(m.timestamp) <= Date.parse(message.timestamp));
        const turn = message.task_reference || owningUser?.task_reference || owningUser?.timestamp;
        const legacyKey = hash(['final', message.task_reference, message.timestamp, message.text]);
        const key = turn ? hash(['final-v2', turn, message.text]) : legacyKey;
        if (this.seen(watch, key)) continue;
        if (key !== legacyKey && this.seen(watch, legacyKey)) { this.record(watch, key); continue; }
        // A truncated history can lose the user turn that identified an already
        // delivered final. Avoid replaying its exact text when identity is unknown.
        if (!turn) {
          const session = getSession(watch.session_id);
          if (session) {
            const label = sessionPresenter(watch.user_id)(session);
            const content = formatTaskNotification(`${label.project_name} | ${label.tab_name}`, message.text);
            const prefix = `project-notice:${watch.id}:${watch.session_id}:`;
            const prior = getDb().prepare(`SELECT 1 FROM platform_ai_outbox WHERE conversation_id=? AND substr(dedupe_key,1,?)=? AND content=? AND status IN ('sent','pending','sending') LIMIT 1`)
              .get(watch.conversation_id, prefix.length, prefix, content);
            if (prior) { this.record(watch, key); continue; }
          }
        }
        const handoffId = /^\[Agent Manager handoff · source_tab_id=[\w-]+ · message_id=([\w-]+)/.exec(owningUser?.text || '')?.[1];
        const delegatedHere = handoffId && getDb().prepare(`SELECT 1 FROM agent_docs_handoffs h
          JOIN platform_ai_conversations c ON c.session_id=h.source_tab_id
          WHERE h.id=? AND h.target_tab_id=? AND h.intent='task' AND h.status IN ('submitted','queued')
          AND c.id=? AND EXISTS (SELECT 1 FROM agent_docs_handoffs r
            WHERE r.reply_to=h.id AND r.source_tab_id=h.target_tab_id AND r.target_tab_id=h.source_tab_id
              AND r.intent='result' AND r.status='stored')`).get(handoffId,watch.session_id,watch.conversation_id);
        if (delegatedHere || this.alreadyTracked(watch, message.task_reference ? message : owningUser)) {
          this.record(watch, key);
          continue;
        }
        const completion=completionNotice(watch.session_id,message.text,message.timestamp);
        const {personalId,scheduled}=await resolveCompletionNotice(watch.user_id,completion);
        if(scheduled){this.record(watch,key);continue;}
        if(scheduled===undefined&&hasScheduledConversationInput(watch.session_id))continue;
        this.record(watch, key, 'complete', message.text,message.task_reference?'ref:'+message.task_reference:replyTurnKey(owningUser),personalId,completion);
      }
      if (watch.rechecks > 0) {
        writeObservation(db => db.prepare('UPDATE platform_ai_project_notification_watches SET next_check_at=MIN(next_check_at,?),rechecks=rechecks-1 WHERE rule_id=? AND session_id=? AND rechecks>0')
          .run(Date.now() + 2000, watch.id, watch.session_id));
      }
    } catch (error) {
      if (error instanceof Database.SqliteError && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(error.code)) throw error;
      update(Math.min(300000, 15000 * (watch.failures + 1)), watch.failures + 1, publicFailure(error));
    }
  }
}

// The project owns the delivery address. A private agent selection references that
// same address without implicitly subscribing the rest of the project.
const recipientIds=z.array(z.string().min(1).max(300)).max(100);
const agentId=z.string().min(1).max(256);
export const noticeSelection=z.discriminatedUnion('scope',[
  z.object({scope:z.literal('project'),project_id:agentId,recipient_ids:recipientIds}).strict(),
  z.object({scope:z.literal('agents'),project_id:agentId,session_ids:z.array(agentId).min(1).max(500),
    chats:chatSelection.optional(),mode:z.enum(['inherit','custom','off']),policy:z.enum(['smart','always','alerts']).optional(),recipient_ids:recipientIds.optional()}).strict(),
]);
export const chatOverrides=z.array(z.object({session_id:agentId,project_id:agentId,selected:z.boolean()}).strict()).max(500);
type Preference={mode:'inherit'|'custom'|'off';policy:'smart'|'always'|'alerts';since_ms:number};
export const effectiveSubscription=`(
  CASE COALESCE((SELECT mode FROM platform_ai_notice_preferences WHERE session_id=s.id),'inherit')
    WHEN 'inherit' THEN r.is_default=1
    WHEN 'custom' THEN EXISTS(SELECT 1 FROM platform_ai_notice_targets a WHERE a.session_id=s.id AND a.rule_id=r.id)
    ELSE 0 END)`;

function noticePreference(id:string){
  return getDb().prepare('SELECT * FROM platform_ai_notice_preferences WHERE session_id=?').get(id) as Preference|undefined;
}
function appliesTo(rule:ProjectNotificationRule,id:string){
  return !!getDb().prepare(`SELECT 1 FROM sessions s, platform_ai_project_notifications r WHERE s.id=? AND r.id=? AND ${effectiveSubscription}`).get(id,rule.id);
}
function dbHasTargets(id:string){
  return !!getDb().prepare('SELECT 1 FROM platform_ai_notice_targets WHERE rule_id=? LIMIT 1').get(id);
}
function pruneRules(user:string){
  getDb().prepare(`DELETE FROM platform_ai_project_notifications WHERE user_id=? AND is_default=0 AND NOT EXISTS
    (SELECT 1 FROM platform_ai_notice_targets WHERE rule_id=platform_ai_project_notifications.id)`).run(user);
}
export function removeDefault(user:string,id:string){
  const db=getDb();
  if(!dbHasTargets(id))return db.prepare('DELETE FROM platform_ai_project_notifications WHERE user_id=? AND id=? AND is_default=1').run(user,id);
  return db.prepare('UPDATE platform_ai_project_notifications SET is_default=0 WHERE user_id=? AND id=? AND is_default=1').run(user,id);
}
function noticeAgents(user:string,projects:Set<string>){
  const db=getDb(), label=sessionPresenter(user);
  const rows=db.prepare(`SELECT s.id,s.project_id,s.mode,s.created_by_user_id,substr(s.task,1,120) task,p.mode selection,p.policy,
    (SELECT json_group_array(r.recipient_id) FROM platform_ai_notice_targets t JOIN platform_ai_project_notifications r ON r.id=t.rule_id
     WHERE t.session_id=s.id AND r.user_id=s.created_by_user_id AND r.project_id=s.project_id AND r.enabled=1) recipients
    FROM sessions s LEFT JOIN platform_ai_notice_preferences p ON p.session_id=s.id
    WHERE s.created_by_user_id=? AND s.parent_session_id IS NULL AND s.project_id IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM session_record_deletions d WHERE d.session_id=s.id AND d.close_tab=1)
    ORDER BY s.rowid DESC LIMIT 5000`).all(user) as Array<{id:string;project_id:string;selection:string;policy:string;recipients:string}>;
  return rows.filter(s=>projects.has(s.project_id)).map(s=>({
    id:s.id,project_id:s.project_id,name:label(s).tab_name,mode:s.selection??'inherit',policy:s.policy??'smart',recipient_ids:JSON.parse(s.recipients) as string[]
  }));
}
function address(user:string,project:string,recipient:string,isDefault:boolean) {
  const db=getDb();
  const row=db.prepare(`SELECT * FROM platform_ai_project_notifications WHERE user_id=? AND project_id=? AND
    (recipient_id=? OR (recipient_id LIKE 'binding:%' AND 'chat:'||conversation_id=?))`).get(user,project,recipient,recipient) as ProjectNotificationRule|undefined;
  if(row){
    if(!row.enabled&&!isDefault)throw new ChannelError('目标订阅已暂停，请先在项目设置中启用');
    if(isDefault&&!row.enabled)db.prepare('UPDATE platform_ai_project_notifications SET enabled=1,since_ms=? WHERE id=?').run(Date.now(),row.id);
    if(isDefault&&!row.is_default)db.prepare('UPDATE platform_ai_project_notifications SET is_default=1,since_ms=? WHERE id=?').run(Date.now(),row.id);
    return row.id;
  }
  return saveProjectNotification(user,{project_id:project,recipient_id:recipient,enabled:true,on_complete:true,on_input:true},undefined,isDefault).id;
}
export function setNoticeSelection(user:string,input:z.infer<typeof noticeSelection>){
  const db=getDb(),project=input.project_id;
  if(!db.prepare('SELECT 1 FROM projects WHERE id=? AND owner_id=?').get(project,user)||!userOwnsProject(user,project)||deniedFeature(featureLimits(user),['channel_notifications','platform_ai'],'write'))throw new ChannelError('无权配置此项目通知',403);
  const recipients=new Set(input.recipient_ids);
  const allowed=new Set(notificationRecipients(user).map(r=>r.id));
  if([...recipients].some(r=>!allowed.has(r)))throw new ChannelError('接收会话未授权或已失效',403);
  db.transaction(()=>{
    if(input.scope==='project'){
      const keep=new Set([...recipients].map(r=>address(user,project,r,true)));
      const rules=db.prepare('SELECT id FROM platform_ai_project_notifications WHERE user_id=? AND project_id=? AND is_default=1').all(user,project) as {id:string}[];
      for(const r of rules)if(!keep.has(r.id))removeDefault(user,r.id);
      return;
    }
    if((input.mode==='custom')!==!!recipients.size)throw new ChannelError('仅自定义模式需要选择至少一个接收会话');
    if(input.chats){
      if(input.session_ids.length!==1)throw new ChannelError('请逐个设置 agent 收发权限',400);
      replaceChats(user,project,input.session_ids[0],input.chats);
    }
    const rules=[...recipients].map(r=>address(user,project,r,false));
    for(const id of new Set(input.session_ids)){
      const session=getSession(id);
      if(!session||session.created_by_user_id!==user||session.project_id!==project||session.parent_session_id||
        !userCanUseSessionTool(user,id,agentForSession(session).descriptor.id,session.mode==='terminal'?'terminal':'session','write')||
        db.prepare('SELECT 1 FROM session_record_deletions WHERE session_id=?').get(id))throw new ChannelError('agent 不属于此项目、不可写或已关闭',403);
      const policy=input.policy??noticePreference(id)?.policy??'smart';
      db.prepare(`INSERT INTO platform_ai_notice_preferences VALUES (?,?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET mode=excluded.mode,policy=excluded.policy,since_ms=excluded.since_ms`).run(id,input.mode,policy,Date.now());
      db.prepare('DELETE FROM platform_ai_notice_targets WHERE session_id=?').run(id);
      for(const rule of rules)db.prepare('INSERT OR IGNORE INTO platform_ai_notice_targets VALUES (?,?)').run(id,rule);
      db.prepare('DELETE FROM platform_ai_project_notification_watches WHERE session_id=?').run(id);
    }
    pruneRules(user);
  })();
}
export function updateChatAgents(user:string,recipient:string,changes:z.infer<typeof chatOverrides>){
  for(const change of changes){
    const id=change.session_id;
    const selected=getDb().prepare(`SELECT r.recipient_id,r.conversation_id FROM platform_ai_project_notifications r JOIN sessions s ON s.project_id=r.project_id
      WHERE r.enabled=1 AND r.user_id=? AND s.id=? AND ${effectiveSubscription}`).all(user,id) as {recipient_id:string;conversation_id:string}[];
    const ids=new Set(selected.filter(r=>recipient!=='chat:'+r.conversation_id).map(r=>r.recipient_id));
    if(change.selected)ids.add(recipient);else ids.delete(recipient);
    setNoticeSelection(user,{scope:'agents',project_id:change.project_id,session_ids:[id],mode:ids.size?'custom':'off',recipient_ids:[...ids]});
  }
}
export function moveNoticeSelection(id:string,user:string,project:string){
  const pref=noticePreference(id);
  if(!pref)return;
  const allowed=notificationRecipients(user);
  const rules=getDb().prepare(`SELECT r.recipient_id,r.conversation_id FROM platform_ai_notice_targets t JOIN platform_ai_project_notifications r ON r.id=t.rule_id
    WHERE t.session_id=? AND r.user_id=? AND r.enabled=1`).all(id,user) as {recipient_id:string;conversation_id:string}[];
  const ids=rules.map(r=>r.recipient_id.startsWith('binding:')?'chat:'+r.conversation_id:r.recipient_id).filter(r=>allowed.some(a=>a.id===r));
  // A move must never silently restore inheritance when a custom address is lost.
  try{
    setNoticeSelection(user,{scope:'agents',project_id:project,session_ids:[id],mode:pref.mode==='custom'&&!ids.length?'off':pref.mode,recipient_ids:ids});
  }catch(e){
    if(!(e instanceof ChannelError))throw e;
    getDb().prepare("UPDATE platform_ai_notice_preferences SET mode='off' WHERE session_id=?").run(id);
    getDb().prepare('DELETE FROM platform_ai_notice_targets WHERE session_id=?').run(id);
    pruneRules(user);
  }
}

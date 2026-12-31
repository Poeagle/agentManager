import {requireChat} from './agent-chats.js';
import { progressExcerpt } from './tab-progress.js';
import { nativeChannelConversation} from './channel-tabs.js';
import { dueChannelSessions, readOrQueueChannelReport, reconcileChannelSession, submitChannelIngress, wakeChannelSession } from './channel-session.js';
import {agentForSession} from '../agents/index.js';
import {isScheduledObservation} from './scheduled-observation.js';
import type {FastifyInstance} from 'fastify';
import {nanoid} from 'nanoid';
import {getDb} from '../../db/index.js';
import {AiClientBusyError} from '../ai-source.js';
import {userCanUseSessionTool} from '../../auth.js';
import {publicFailure} from './config.js';
import {ChannelError,deliverMessage,getChannel} from './channels.js';
import {platformApi} from './tools.js';
import {userHasPermission} from '../rbac.js';
import {deniedFeature,featureLimits} from '../feature-permissions.js';
import {assertLiveUser,claimMessage,enqueueNotice,formatTaskNotification,getConversation,type Conversation,type InboxMessage,type TrackedTask} from './store.js';
import {onInboxArrival,publishMessage,refreshConversation} from './live.js';
import {broadcastEphemeral,subscribe,type Event as PlatformEvent} from '../event-store.js';
import {getSession} from '../session-manager.js';
import {nativeConversationId} from '../session-identity.js';
import type {Notification} from '../notifications.js';
import {hasScheduledConversationInput} from '../conversation-input-links.js';
import {sessionPresenter} from '../session-labels.js';
import type {AgentTextMessage} from '../prompt-context.js';
import {verifyScheduledNotice} from '../scheduled-notices.js';
import {authorizeProjectNotice,ProjectNotifications,completionNotice,isScheduledProjectError,resolveCompletionNotice,type CompletionNotice} from './project-notifications.js';

import {notificationReplyTarget,prepareReplyNotification,dispatchQuotedReply,quotedReplyOperationId} from './quoted-replies.js';
import {prepareOutboundImages,readOutboundImage,assertOutboundImageAccess,type OutboundImage} from './outbound-images.js';
import {renderOutboundMermaid} from './outbound-mermaid.js';
import {getBotTransport} from './channel-runtime.js';

function completionBindingChanged(completion: CompletionNotice | undefined): boolean {
  if (!completion) return false;
  const session = getSession(completion.session_id);
  return !session || nativeConversationId(session) !== completion.native_id;
}

function taskLocation(task: TrackedTask): string {
  const session = getSession(task.session_id);
  if (!session) return task.requirement.split('\n')[0].slice(0,100) || '工作任务';
  const label = sessionPresenter(task.user_id)(session);
  return [label.project_name, label.tab_name].filter(Boolean).join(' | ');
}

export class PlatformAiWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private abort = new AbortController();
  private pending = new Set<Promise<unknown>>();
  private directReplies = new Set<string>();
  private deliveries = new Set<string>();
  private replyDeliveries = new Set<string>();
  private interactiveWake: ReturnType<typeof setImmediate> | null = null;
  private unsubscribeInbox: (() => void) | null = null;
  private stopped = false;
  private lastLeaseSweep = 0;
  private unsubscribeEvents: (() => void) | null = null;
  private queueErrors = new Map<string, number>();

  private projectNotifications: ProjectNotifications;
  private channelReconciliations = new Set<string>();
  private channelInputs = new Set<string>();

  constructor(private app: FastifyInstance) {
    this.projectNotifications = new ProjectNotifications(app, this.abort.signal);
  }

  start(): void {
    if (this.timer) return;
    getDb().prepare("UPDATE platform_ai_messages SET status='queued',lease_until=0 WHERE status='processing'").run();
    getDb().prepare("UPDATE platform_ai_outbox SET status='pending',lease_until=0 WHERE status='sending'").run();

    // Never replay an interrupted legacy web request. Its project session is independent.
    getDb().prepare(`UPDATE platform_ai_messages SET status='failed',error='旧版网页对话已停用，请核对原项目进度'
      WHERE status='queued' AND conversation_id IN (SELECT id FROM platform_ai_conversations
        WHERE channel_id IS NULL AND external_chat_id LIKE 'web:%')`).run();
    getDb().prepare(`UPDATE platform_ai_tasks SET status='suspended' WHERE status IN ('running','blocked','uncertain')
      AND source_ref NOT GLOB 'quoted_*' AND source_ref NOT GLOB 'native:question-*'`).run();
    getDb().prepare("UPDATE platform_ai_tasks SET next_observe_at=0 WHERE status IN ('running','uncertain')").run();
    this.unsubscribeEvents = subscribe(event => this.onSessionEvent(event));
    this.timer = setInterval(() => {
      try { this.tick(); }
      catch (error) { this.app.log.error({ error: publicFailure(error) }, 'Platform AI queue tick failed'); }
    }, 1000);
    this.timer.unref();
    this.unsubscribeInbox = onInboxArrival(() => this.wakeInteractive());
    this.wakeInteractive();
  }

  private onSessionEvent(event: PlatformEvent): void {
    if (!this.stopped && event.session_id && event.type==='notification.changed') { this.runQueueStep('project-notification-events', () => this.projectNotifications.wake(event.session_id!, true)); return; }
    if (!this.stopped && event.session_id && event.type === 'session.final' && wakeChannelSession(event.session_id)) this.wakeInteractive();
    if (this.stopped || !event.session_id || !['session.state','session.activity','session.final','session_start','session_end'].includes(event.type)) return;
    let state: {processState?: string} = {};
    try { state = event.data ? JSON.parse(event.data) : {}; } catch { return; }
    const urgent = event.type === 'session_end' || event.type === 'session.final' || (event.type === 'session.state' && ['idle','waiting_for_input'].includes(state.processState || ''));
    this.runQueueStep('project-notification-events', () => this.projectNotifications.wake(event.session_id!, urgent));

    if (urgent) getDb().prepare(`UPDATE platform_ai_tasks SET next_observe_at=0,observation_failures=0
      WHERE session_id=? AND status IN ('running','uncertain') AND (source_ref GLOB 'quoted_*' OR source_ref GLOB 'native:question-*')`).run(event.session_id);
  }

  private quotedResults = new Set<string>();
  private launch(work: Promise<unknown>, done: () => void): void {
    const pending = work.catch(error => this.app.log.error({ error: publicFailure(error) }, 'Platform AI background operation failed'))
      .finally(() => { this.pending.delete(pending); done(); });
    this.pending.add(pending);
  }

  private runQueueStep(component: string, work: () => void): void {
    try { work(); this.queueErrors.delete(component); }
    catch (error) {
      const now = Date.now();
      if (!this.queueErrors.has(component) || now - this.queueErrors.get(component)! >= 60000) {
        this.app.log.error({component, error: publicFailure(error)}, 'Platform AI queue component failed; other queues continue');
        this.queueErrors.set(component, now);
      }
    }
  }

  tick(): void {
    if (this.stopped) return;
    const now = Date.now();
    this.runQueueStep('project-notifications', () => this.projectNotifications.tick());
    if (now - this.lastLeaseSweep > 30000) {
      this.lastLeaseSweep = now;
      getDb().prepare("UPDATE platform_ai_messages SET status='queued' WHERE status='processing' AND lease_until<?").run(now);
      getDb().prepare("UPDATE platform_ai_outbox SET status='pending' WHERE status='sending' AND lease_until<?").run(now);
    }
    this.runInbox(now);
    this.runQueueStep('quoted-results', () => {
      const tasks = getDb().prepare(`SELECT * FROM platform_ai_tasks WHERE status IN ('running','uncertain')
        AND next_observe_at<=? AND (source_ref GLOB 'quoted_*' OR source_ref GLOB 'native:question-*')
        ORDER BY next_observe_at,rowid LIMIT 4`).all(now) as TrackedTask[];
      for (const task of tasks) {
        if (this.quotedResults.size >= 2) break;
        if (this.quotedResults.has(task.id)) continue;
        this.quotedResults.add(task.id);
        this.launch(this.reconcileQuotedResult(task), () => this.quotedResults.delete(task.id));
      }
    });
    this.runDeliveries(now,true);
    this.runDeliveries(now,false);
  }

  private wakeInteractive(): void {
    if (this.stopped || !this.timer || this.interactiveWake) return;
    this.interactiveWake = setImmediate(() => {
      this.interactiveWake = null;
      this.runQueueStep('interactive-wake', () => {
        const now = Date.now();
        this.runInbox(now);
        this.runDeliveries(now,true);
      });
    });
  }

  private runInbox(now: number): void {
    this.runQueueStep('channel-replies', () => {
      for (const {session_id} of dueChannelSessions(now)) {
        if (this.channelReconciliations.has(session_id)) continue;
        this.channelReconciliations.add(session_id);
        this.launch(reconcileChannelSession(session_id, now).catch(error => {
          this.app.log.warn({session_id, error:publicFailure(error)}, 'Channel reply reconciliation');
        }), () => this.channelReconciliations.delete(session_id));
      }
    });
    this.runQueueStep('quoted-replies',()=>{
      while(this.directReplies.size<2){
        const message=claimMessage(now,60000,true);
        if(!message)break;
        this.directReplies.add(message.id);
        this.launch(this.processQuotedReply(message),()=>{this.directReplies.delete(message.id);this.wakeInteractive();});
      }
    });
    this.runQueueStep('channel-inputs', () => {
      while (this.channelInputs.size < 8) {
        const message = claimMessage(now, 120_000, false);
        if (!message) break;
        const conversation = getConversation(message.conversation_id);
        if (!conversation) continue;
        this.channelInputs.add(message.id);
        this.launch(submitChannelIngress(this.app, conversation, message, this.abort.signal, reportId => {
          const item = getDb().prepare("SELECT * FROM platform_ai_outbox WHERE id=? AND conversation_id=? AND status IN ('pending','sending')")
            .get(reportId, conversation.id) as {dedupe_key:string;reply_context:string}|undefined;
          if (!item) throw new ChannelError('项目汇报已结束或不可访问', 409, true);
          this.deliveryDestination(item);
          const completion = JSON.parse(item.reply_context).completion as CompletionNotice|undefined;
          if (item.dedupe_key.startsWith('project-notice:') && completionBindingChanged(completion))
            throw new ChannelError('结果所属对话已变更', 409, true);
        }),
          () => {this.channelInputs.delete(message.id);this.wakeInteractive();});
      }
    });
  }

  private runDeliveries(now: number, replies: boolean): void {
    const inFlight = replies ? this.replyDeliveries : this.deliveries;
    if(inFlight.size>=2)return;
    this.runQueueStep(replies ? 'reply-deliveries' : 'deliveries', () => {
      const outbox = getDb().prepare(`SELECT * FROM platform_ai_outbox o WHERE status='pending' AND available_at<=?
        AND (o.dedupe_key LIKE 'reply:%')=?
        AND NOT EXISTS (SELECT 1 FROM platform_ai_outbox prior WHERE prior.id=json_extract(o.reply_context,'$.outbound_image.after_id')
          AND prior.status IN ('pending','sending'))
        ORDER BY CASE WHEN o.dedupe_key LIKE 'channel-handoff-blocker:%' THEN 0 ELSE 1 END, rowid LIMIT 10`).all(now, replies ? 1 : 0) as any[];
      for (const item of outbox) {
        if (inFlight.size >= 2) break;
        if (inFlight.has(item.id)) continue;
        inFlight.add(item.id);
        this.launch(this.deliver(item), () => {inFlight.delete(item.id);if(replies)this.wakeInteractive();});
      }
    });
  }

  /** Useful for isolated integrations; each lane remains independent in normal operation. */
  async drain(): Promise<void> { await Promise.allSettled([...this.pending, this.projectNotifications.drain()]); }

  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribeEvents?.(); this.unsubscribeEvents = null;
    this.unsubscribeInbox?.(); this.unsubscribeInbox = null;
    if (this.interactiveWake) clearImmediate(this.interactiveWake);
    this.interactiveWake = null;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.abort.abort();
    await this.drain();
  }

  private assertConversation(conversation: Conversation): void {
    try { assertLiveUser(conversation.user_id); }
    catch { throw new ChannelError('平台用户不存在或已停用', 403, true); }
    const limits = featureLimits(conversation.user_id);
    if (!userHasPermission(conversation.user_id, 'agent_api') || deniedFeature(limits,['platform_ai'],'write')) throw new ChannelError('superAgent 使用权限已失效', 403, true);
    if (!getConversation(conversation.id)) throw new ChannelError('渠道会话已关闭', 404, true);
    if (conversation.channel_id) {
      const binding = getDb().prepare('SELECT user_id FROM platform_ai_bindings WHERE channel_id=? AND external_user_id=?')
        .get(conversation.channel_id, conversation.external_user_id) as {user_id: string} | undefined;
      if (binding?.user_id !== conversation.user_id || !getChannel(conversation.channel_id)?.enabled) throw new ChannelError('渠道或用户绑定已失效', 403, true);
    }
  }

  private async processQuotedReply(message:InboxMessage):Promise<void> {
    const conversation=getConversation(message.conversation_id);
    if(!conversation)return;
    let content:string;
    try {
      this.assertConversation(conversation);
      content=await dispatchQuotedReply(this.app,conversation,message,authorizeProjectNotice,()=>this.assertConversation(conversation),this.abort.signal);
    }catch(error){
      const operation=getDb().prepare('SELECT status,result FROM platform_ai_operations WHERE id=?').get(quotedReplyOperationId(message.id)) as {status:string;result:string|null}|undefined;
      if((!operation || operation.status==='retry') && (this.abort.signal.aborted || error instanceof ChannelError && !error.permanent && error.statusCode>=500)){
        const next=this.abort.signal.aborted?0:Date.now()+Math.min(60_000,5_000*2**Math.min(message.attempts-1,4));
        getDb().prepare("UPDATE platform_ai_messages SET status='queued',lease_until=0,available_at=? WHERE id=? AND status='processing' AND attempts=?")
          .run(next,message.id,message.attempts);
        publishMessage(message.id);
        return;
      }
      if(operation?.status==='retry'){
        content=`未投递：${publicFailure(error)}。请核对原 agent 后重试。`;
        getDb().prepare("UPDATE platform_ai_operations SET status='done',result=?,arguments=json_remove(arguments,'$.resume') WHERE id=? AND status='retry'")
          .run(content,quotedReplyOperationId(message.id));
      }else content=operation?(operation.status==='done'&&operation.result?operation.result:'投递结果待核对，为避免重复执行不会自动重发，请查看原 agent。'):`未投递：${publicFailure(error)}。请核对原 agent 后重试。`;
    }
    const operation=getDb().prepare("SELECT json_extract(arguments,'$.quiet_success') AS quiet FROM platform_ai_operations WHERE id=? AND status='done'").get(quotedReplyOperationId(message.id)) as {quiet:number|null}|undefined;
    const route=JSON.parse(message.reply_context).direct_route;
    const bound=typeof route==='string'&&route.startsWith('agent:');
    this.finishMessage(message,conversation,content,operation?.quiet===1 || (bound && !this.canReply(conversation,route.slice(6))));
  }

  private canReply(conversation:Conversation,grantId:string) {
    try { return !!requireChat(conversation.user_id,conversation.id,grantId,'reply'); }
    catch { return false; }
  }

  private finishMessage(message: InboxMessage, conversation: Conversation, content: string, quietDelivery = false): void {
    getDb().transaction(() => {
      getDb().prepare(`INSERT OR IGNORE INTO platform_ai_messages (id,conversation_id,external_id,role,content,status) VALUES (?,?,?,'assistant',?,'done')`)
        .run(nanoid(16), conversation.id, message.id, content);
      getDb().prepare("UPDATE platform_ai_messages SET status='done',checkpoint='[]',error=NULL,progress='',partial_content='',lease_until=0 WHERE id=?").run(message.id);
      if(!quietDelivery)getDb().prepare(`INSERT OR IGNORE INTO platform_ai_outbox (id,conversation_id,dedupe_key,content,reply_context) VALUES (?,?,?,?,?)`)
        .run(nanoid(16), conversation.id, `reply:${message.id}`, content, message.reply_context);
    })();
    publishMessage(message.id);
    refreshConversation(conversation.id);
    this.wakeInteractive();
  }

  /** Look up only a quoted input on arrival, recovery or a native completion event. */
  async reconcileQuotedResult(task: TrackedTask): Promise<void> {
    if (!/^(quoted_|native:question-)/.test(task.source_ref)) return;
    const db = getDb();
    db.prepare('UPDATE platform_ai_tasks SET next_observe_at=? WHERE id=?').run(Number.MAX_SAFE_INTEGER,task.id);
    try {
      const conversation = getConversation(task.conversation_id);
      if (!conversation) return;
      this.assertConversation(conversation);
      const native = await platformApi(this.app, task.user_id, 'GET', `/api/sessions/${encodeURIComponent(task.session_id)}/agent-messages`);
      const messages: AgentTextMessage[] = native.messages || [];
      const finalMessage = [...messages].reverse().find(message => message.role === 'assistant'
        && message.phase === 'final' && message.task_reference === task.source_ref);
      const nativeFinal = finalMessage?.text;
      if (nativeFinal) {
        const completion=completionNotice(task.session_id,nativeFinal,finalMessage?.timestamp??null);
        const {personalId,scheduled}=await resolveCompletionNotice(task.user_id,completion);
        const canNotify=!scheduled&&(scheduled===false||!hasScheduledConversationInput(task.session_id));
        db.transaction(() => {
          const updated = db.prepare(`UPDATE platform_ai_tasks SET status='reported_complete',summary='Agent 已回复',evidence=?,updated_at=datetime('now')
            WHERE id=? AND status IN ('running','uncertain')`).run(nativeFinal.slice(0,3000),task.id);
          // A direct chat reply must never fan out to notification subscribers or another model.
          const inbound=db.prepare(`SELECT m.reply_context FROM platform_ai_operations o JOIN platform_ai_messages m ON m.id=o.message_id
            WHERE o.id=? AND m.conversation_id=?`).get(task.source_ref,conversation.id) as {reply_context:string}|undefined;
          const context=inbound && JSON.parse(inbound.reply_context);
          if(context?.direct_route?.startsWith('agent:')){
            const grantId=context.direct_route.slice(6);
            if(updated.changes && this.canReply(conversation,grantId))
              enqueueNotice(conversation.id,'agent-reply:'+task.id,nativeFinal,{...context,chat_grant:grantId});
            return;
          }
          if (updated.changes && canNotify && !getSession(task.session_id)?.parent_session_id)
            enqueueNotice(task.conversation_id, 'task:' + task.id + ':result', formatTaskNotification(taskLocation(task), nativeFinal),
              {notification_target:notificationReplyTarget(task.session_id,'ref:'+task.source_ref),personal_notification_id:personalId,completion});
        })();
        refreshConversation(task.conversation_id);
      }
    } catch (error) {
      if (task.observation_failures < 3)
        db.prepare('UPDATE platform_ai_tasks SET next_observe_at=MIN(next_observe_at,?),observation_failures=observation_failures+1 WHERE id=?')
          .run(Date.now()+2000*4**task.observation_failures,task.id);
      throw error;
    }
  }

  private assertHandoffSource(userId: string, sessionId: string) {
    const session = getSession(sessionId);
    if (!session?.project_id || session.created_by_user_id !== userId ||
        !userCanUseSessionTool(userId, session.id, agentForSession(session).descriptor.id, 'session'))
      throw new ChannelError('派工结果的项目访问权限已失效', 403, true);
  }

  private deliveryDestination(item:any) {
      const conversation = getConversation(item.conversation_id);
      if (!conversation) throw new ChannelError('通知对话不存在',404,true);
      this.assertConversation(conversation);
      const context=JSON.parse(item.reply_context);
      if(item.dedupe_key.startsWith('agent-send:') || item.dedupe_key.startsWith('agent-reply:'))
        requireChat(conversation.user_id,conversation.id,context.chat_grant,item.dedupe_key.startsWith('agent-send:')?'send':'reply');
      if(item.dedupe_key.startsWith('reply:') && context.direct_route?.startsWith('agent:'))
        requireChat(conversation.user_id,conversation.id,context.direct_route.slice(6),'reply');
      if(item.dedupe_key.startsWith('scheduled-result:'))verifyScheduledNotice(item.schedule_run_id,item.dedupe_key.split(':')[1],undefined,conversation.id);
      const projectRecipient = item.dedupe_key.startsWith('project-notice:') ? authorizeProjectNotice(item.dedupe_key, conversation.id) : undefined;
      const task = /^(task|observation-error):/.test(item.dedupe_key) ? getDb().prepare('SELECT session_id FROM platform_ai_tasks WHERE id=?')
        .get(item.dedupe_key.split(':')[1]) as {session_id: string} | undefined : undefined;
      const handoffNotice = /^(channel-handoff|channel-handoff-progress|channel-handoff-blocker|channel-handoff-batch):/.test(item.dedupe_key);
      const metadata = handoffNotice ? JSON.parse(item.reply_context) : {};
      const handoffSessionId = metadata.handoff_session_id as string | undefined;
      if (handoffSessionId) this.assertHandoffSource(conversation.user_id, handoffSessionId);
      let batchResults: {id:string; source_tab_id:string; source_label:string; content:string}[] | undefined;
      if (item.dedupe_key.startsWith('channel-handoff-batch:')) {
        const ids = metadata.batch_result_ids as string[];
        const batchId = item.dedupe_key.split(':')[1];
        batchResults = getDb().prepare(`SELECT id,source_tab_id,source_label,content FROM agent_docs_handoffs
          WHERE batch_id=? AND target_tab_id=? AND intent='result' AND status='stored'
          AND id IN (SELECT value FROM json_each(?)) ORDER BY rowid`)
          .all(batchId, conversation.session_id, JSON.stringify(ids)) as typeof batchResults;
        if (!batchResults || batchResults.length !== ids.length)
          throw new ChannelError('批次结果所属会话已变化', 409, true);
        for (const sessionId of new Set(batchResults.map(result => result.source_tab_id)))
          this.assertHandoffSource(conversation.user_id, sessionId);
      }
      // Check project access before sending externally or sharing with the
      // channel model, including web-only manager conversations.
      if (task && (conversation.channel_id || item.destination_channel_id || nativeChannelConversation(conversation))) {
        const session = getSession(task.session_id);
        if (!session || session.parent_session_id || !userCanUseSessionTool(conversation.user_id, task.session_id,
          agentForSession(session).descriptor.id, session.mode === 'terminal' ? 'terminal' : 'session'))
          throw new ChannelError('任务访问权限已失效', 403, true);
      }
      if (conversation.channel_id || item.destination_channel_id) {
        const destination = item.destination_channel_id || conversation.channel_id;
        const channel = getChannel(destination);
        if (!channel) throw new ChannelError('通知渠道不存在', 403, true);
        if (item.destination_channel_id) {
          const subscription = getDb().prepare('SELECT 1 FROM platform_ai_notification_targets WHERE channel_id=? AND user_id=?').get(destination, conversation.user_id);
          if (!subscription || channel.kind !== 'wecom_webhook') throw new ChannelError('通知订阅已取消', 403, true);
        }
        const sessionId=handoffSessionId||task?.session_id||(projectRecipient?item.dedupe_key.split(':')[2]:undefined);
        const project=sessionId?getDb().prepare('SELECT p.path FROM sessions s JOIN projects p ON p.id=s.project_id WHERE s.id=?').get(sessionId) as {path:string}|undefined:undefined;
        return {conversation,channel,projectRecipient,projectPath:project?.path,batchResults};
      }
      return {conversation,channel:undefined,projectRecipient,projectPath:undefined,batchResults};
  }

  private async deliver(item: any): Promise<void> {
    const claimed = getDb().prepare("UPDATE platform_ai_outbox SET status='sending',attempts=attempts+1,lease_until=? WHERE id=? AND status='pending'")
      .run(Date.now() + 60000, item.id);
    if (!claimed.changes) return;
    let image:OutboundImage|undefined;
    try {
      const cancel=(reason:string)=>getDb().prepare("UPDATE platform_ai_outbox SET status='cancelled',error=?,lease_until=0 WHERE id=?").run(reason,item.id);
      const [noticeType,reference,projectSessionId,projectKind,,projectEvent,projectNoticeId,...projectMessageId]=item.dedupe_key.split(':');
      const task=noticeType==='task'||noticeType==='observation-error'
        ? getDb().prepare('SELECT id,session_id,source_ref FROM platform_ai_tasks WHERE id=?').get(reference) as Pick<TrackedTask,'id'|'session_id'|'source_ref'>|undefined
        : undefined;
      if(noticeType==='schedule'||noticeType==='schedule-tracking'||task&&isScheduledObservation(task)){
        cancel('本轮来源为定时任务');return;
      }
      const metadata=JSON.parse(item.reply_context);
      if (metadata.update_for) {
        const inbound = getDb().prepare(`SELECT status FROM platform_ai_messages WHERE id=? AND conversation_id=? AND role='user'`)
          .get(metadata.update_for,item.conversation_id) as {status:string}|undefined;
        if (inbound?.status !== 'native_pending') {cancel('本轮已经结束');return;}
      }
      if (metadata.chat_send_started)
        throw new ChannelError('企微投递结果待核对，已停止重发',409,true);
      if (metadata.qq_part_started) {
        throw new ChannelError(`QQ 分条投递中断，第 ${metadata.qq_part_started} 条结果待核对，已停止重发`, 409, true);
      }
      const completion=metadata.completion as CompletionNotice|undefined;
      const completionSessionId=noticeType==='project-notice'&&projectKind==='complete'?projectSessionId:completion?.session_id;
      const isHandoffResult = noticeType === 'channel-handoff';
      const isHandoffNotice = isHandoffResult || noticeType === 'channel-handoff-progress' || noticeType === 'channel-handoff-blocker' || noticeType === 'channel-handoff-batch';
      const sourceSessionId=metadata.handoff_session_id||task?.session_id||(noticeType==='project-notice'?projectSessionId:completionSessionId);
      const sourceSession=sourceSessionId&&getSession(sourceSessionId);
      if(sourceSession?.parent_session_id && !isHandoffNotice){
        cancel('本轮来源为子 Agent');return;
      }
      const isProjectNotice=noticeType==='project-notice';
      if(isProjectNotice && completionBindingChanged(completion)){cancel('结果所属对话已变更');return;}
      let destination=this.deliveryDestination(item);
      let personalId=Number.isSafeInteger(metadata.personal_notification_id)?metadata.personal_notification_id as number:null;
      const structuredNotice=isProjectNotice&&projectEvent==='structured'&&projectNoticeId===String(personalId);
      const structuredMessageId=projectMessageId.join(':');
      if(structuredNotice&&projectKind==='error'){
        if(await isScheduledProjectError(destination.conversation.user_id,projectSessionId,structuredMessageId)){
          cancel('本轮来源为定时任务');return;
        }
        destination=this.deliveryDestination(item);
      }
      const hasScheduledInput=completionSessionId&&hasScheduledConversationInput(completionSessionId);
      if(destination.channel&&completion&&(!personalId||hasScheduledInput)){
        const resolved=await resolveCompletionNotice(destination.conversation.user_id,completion);
        if(resolved.scheduled){cancel('本轮来源为定时任务');return;}
        if(hasScheduledInput&&resolved.scheduled===undefined&&!personalId){cancel('无法核对本轮输入来源');return;}
        personalId??=resolved.personalId;
        destination=this.deliveryDestination(item);
      }
      const programSummary=isProjectNotice&&projectEvent==='program';
      const evaluatesReport = !metadata.direct && !programSummary && !metadata.outbound_image && (metadata.scheduled_notice || isProjectNotice || isHandoffNotice || !!task) && nativeChannelConversation(destination.conversation);
      if(metadata.scheduled_notice&&!metadata.direct&&!evaluatesReport)throw new ChannelError('接收会话无法执行通知评估',422,true);
      let resultReadOnWeb = false;
      const skipNotice=()=>{
        if(isProjectNotice && completionBindingChanged(completion)){cancel('结果所属对话已变更');return true;}
        if(!personalId)return false;
        const notice=getDb().prepare('SELECT kind,read_at,dismissed_at,state,message_id,native_id FROM notifications WHERE id=? AND user_id=?')
          .get(personalId,destination.conversation.user_id) as Pick<Notification,'kind'|'read_at'|'dismissed_at'|'state'|'message_id'|'native_id'>|undefined;
        if(structuredNotice){
          const current=getSession(projectSessionId);
          if(!notice||!current||nativeConversationId(current)!==notice.native_id||(notice.message_id||'')!==structuredMessageId){
            cancel('通知已被新状态取代');return true;
          }
        }
        resultReadOnWeb = !!(notice && (notice.read_at || notice.dismissed_at || notice.state === 'submitted' || notice.state === 'resolved'));
        if(structuredNotice&&notice?.state==='recovering'){
          // The same native error can become pending again if recovery fails.
          getDb().prepare("UPDATE platform_ai_outbox SET status='pending',available_at=?,attempts=attempts-1,lease_until=0 WHERE id=?")
            .run(Date.now()+5000,item.id);
          return true;
        }
        return false;
      };
      if(skipNotice())return;
      let reportedBody = item.content;
      if (metadata.direct && destination.batchResults?.length) {
        const limit = Math.floor(2600 / destination.batchResults.length);
        reportedBody += '\n\n' + destination.batchResults.map(result =>
          formatTaskNotification(result.source_label.slice(0,30),progressExcerpt(result.content,limit))).join('\n\n');
      }
      if (evaluatesReport) {
        const report = destination.batchResults
          ? readOrQueueChannelReport(item, destination.conversation, metadata.manager_report, resultReadOnWeb, destination.batchResults)
          : readOrQueueChannelReport(item, destination.conversation, metadata.manager_report, resultReadOnWeb);
        if (!report) return;
        destination = this.deliveryDestination(item);
        if (skipNotice()) return;
        if (report.action === 'hold') {
          if (metadata.manager_report_error) throw new ChannelError(metadata.manager_report_error, 422, true);
          if(metadata.scheduled_notice&&!['smart','custom'].includes(metadata.scheduled_notice.channel))throw new ChannelError('摘要未生成',422,true);
          cancel(metadata.scheduled_notice?.channel==='custom'?'未满足通知条件':'superAgent 已保留在网页');
          return;
        }
        const label = sourceSession ? sessionPresenter(destination.conversation.user_id)(sourceSession) : null;
        const location = [label?.project_name, label?.tab_name].filter(Boolean).join(' | ');
        if (metadata.scheduled_notice) {
          const notice = metadata.scheduled_notice;
          if (notice.content==='summary') reportedBody=notice.status+'\n'+report.content;
          else if (notice.content==='result' && !item.content.includes(report.content))
            reportedBody=report.content+'\n\n'+item.content;
        } else reportedBody = report.content === item.content || !location ? report.content : formatTaskNotification(location, report.content);
      }
      let deliveredContent: string | null = evaluatesReport && !destination.channel ? reportedBody : null;
      image=metadata.outbound_image as OutboundImage|undefined;
      if(image){
        if(destination.channel?.kind!=='wecom_bot')throw new ChannelError('此渠道不支持图片主动发送',400,true);
        const parent=getDb().prepare('SELECT status FROM platform_ai_outbox WHERE id=?').get(image.parent_id) as {status:string}|undefined;
        if(parent?.status!=='sent')throw new ChannelError('正文尚未送达或已被撤销，图片未发送',409,true);
        if(image.problem)throw new ChannelError(image.problem,400,true);
        getDb().prepare('UPDATE platform_ai_outbox SET lease_until=? WHERE id=?').run(Date.now()+600000,item.id);
        let file:Awaited<ReturnType<typeof readOutboundImage>>|undefined;
        if('path' in image){
          if(!image.sha256||!/^[a-f0-9]{64}$/.test(image.sha256))throw new ChannelError('截图投递记录无效',400,true);
          file=await readOutboundImage(destination.conversation.user_id,image.path,image.sha256);
        }
        destination=this.deliveryDestination(item);
        let transport=getBotTransport(destination.channel!.id);
        if(transport?.status.state!=='connected'||!transport.uploadImage||!transport.sendImage)throw new ChannelError('企微图片通道尚未就绪，将自动重试',503);
        if(!image.media_id||!image.expires_at||image.expires_at<=Date.now()||image.bot_id!==destination.channel!.config.bot_id){
          let data=file?.data;
          if('diagram' in image){
            try {data=await renderOutboundMermaid(image.diagram);}
            catch {throw new ChannelError('流程图无法渲染，请在平台查看',422,true);}
            destination=this.deliveryDestination(item);
            transport=getBotTransport(destination.channel!.id);
            if(transport?.status.state!=='connected'||!transport.uploadImage)throw new ChannelError('企微图片通道尚未就绪，将自动重试',503);
          }
          if(!data)throw new ChannelError('图片投递记录无效',400,true);
          if(file)assertOutboundImageAccess(destination.conversation.user_id,file.path);
          const botId=destination.channel!.config.bot_id;
          image.media_id=await transport.uploadImage(data,file?.filename||image.filename);image.expires_at=Date.now()+2*24*60*60*1000;
          image.bot_id=botId;
          getDb().prepare("UPDATE platform_ai_outbox SET reply_context=json_set(reply_context,'$.outbound_image.media_id',?,'$.outbound_image.expires_at',?,'$.outbound_image.bot_id',?) WHERE id=?")
            .run(image.media_id,image.expires_at,image.bot_id,item.id);
        }
        destination=this.deliveryDestination(item);
        if(file)assertOutboundImageAccess(destination.conversation.user_id,file.path);
        if(image.bot_id!==destination.channel!.config.bot_id)throw new ChannelError('企微机器人已更换，将重新上传图片',503);
        transport=getBotTransport(destination.channel!.id);
        if(transport?.status.state!=='connected'||!transport.sendImage)throw new ChannelError('企微图片通道尚未就绪，将自动重试',503);
        await transport.sendImage(destination.projectRecipient?.chat_id||destination.conversation.external_chat_id,image.media_id);
      }else if(destination.channel){
        let body=reportedBody;
        if(!metadata.chat_grant&&!metadata.update_for&&!metadata.scheduled_notice&&!programSummary&&destination.channel.kind==='wecom_bot'){
          body=await prepareOutboundImages({...item,content:body},destination.conversation.user_id,destination.projectPath);
          destination=this.deliveryDestination(item);
        }
        const {conversation,channel,projectRecipient}=destination;
        if(!channel)throw new ChannelError('通知渠道不存在',403,true);
        // Task notices are active messages, never updates to a user's still-open reply stream.
        const context = channel.kind === 'wecom_bot' && !item.dedupe_key.startsWith('reply:') && noticeType!=='agent-reply' ? {} : JSON.parse(item.reply_context);
        // Asynchronous notices have no inbound message to reply to. Preserve
        // the original QQ chat type without borrowing another input's msg_id.
        if (channel.kind==='qq' && !context.kind) context.kind=JSON.parse(conversation.reply_context).kind;
        const target=metadata.notification_target;
        const content=channel.kind==='wecom_bot'&&target?prepareReplyNotification({noticeId:item.id,noticeKey:item.dedupe_key,target,userId:conversation.user_id,channelId:channel.id,externalUserId:projectRecipient?.external_user_id||conversation.external_user_id,chatId:projectRecipient?.chat_id||conversation.external_chat_id,content:body}):body;
        if(skipNotice())return;
        if(metadata.chat_grant && channel.kind==='wecom_bot'){
          if(getBotTransport(channel.id)?.status.state!=='connected')throw new ChannelError('企微机器人尚未连接',503);
          const started=getDb().prepare(`UPDATE platform_ai_outbox SET reply_context=json_set(reply_context,'$.chat_send_started',1)
            WHERE id=? AND status='sending'`).run(item.id);
          if(!started.changes)throw new ChannelError('企微投递已停止',409,true);
        }
        const deliveredText = await deliverMessage(channel, projectRecipient?.chat_id || conversation.external_chat_id, projectRecipient?.external_user_id || conversation.external_user_id, content, context, item.id, this.abort.signal, part => {
          // Persist the send boundary before I/O so lease recovery cannot replay an uncertain part.
          const current = this.deliveryDestination(item);
          if (!current.channel?.enabled || current.channel.id !== channel.id || current.channel.config.app_id !== channel.config.app_id) {
            throw new ChannelError('QQ 渠道已变更，已停止分条投递', 409, true);
          }
          const updated = getDb().prepare(`UPDATE platform_ai_outbox SET lease_until=?,
            reply_context=json_set(reply_context,'$.qq_part_started',?) WHERE id=? AND status='sending'`)
            .run(Date.now() + 60000, part, item.id);
          if (!updated.changes) throw new ChannelError('QQ 投递已停止', 409, true);
        }, (index, part) => {
          // QQ has accepted this part. An indexing failure must never cause a resend.
          try {
            getDb().prepare(`INSERT OR IGNORE INTO platform_ai_qq_refs(conversation_id,ref_idx,outbox_id,sent_part)
              SELECT conversation_id,?,id,? FROM platform_ai_outbox WHERE id=? AND conversation_id=?`)
              .run(index,part,item.id,conversation.id);
          } catch {
            this.app.log.warn({delivery_id:item.id},'Could not index a confirmed QQ message');
          }
        });
        if (isProjectNotice || isHandoffNotice || task || noticeType === 'observation-error') deliveredContent = deliveredText;
      }
      getDb().prepare(`UPDATE platform_ai_outbox SET status='sent',error=NULL,lease_until=0,
        reply_context=json_patch(reply_context, json_object(
          'wecom_sent_at', CASE WHEN json_extract(reply_context,'$.wecom_quote_text') IS NOT NULL THEN ? END,
          'sent_at', datetime('now'), 'delivered_content', ?
        )) WHERE id=?`).run(Date.now(),deliveredContent,item.id);
      // Never replay legacy model-generated close commands after delivery.
      // Only the active coordination turn can present an authorized receipt.
    } catch (error) {
      if (error instanceof AiClientBusyError) {
        getDb().prepare(`UPDATE platform_ai_outbox SET status='pending', attempts=attempts-1,
          available_at=?, error=NULL, lease_until=0 WHERE id=? AND status='sending'`).run(Date.now()+5000,item.id);
        refreshConversation(item.conversation_id);
        return;
      }
      const attempts = item.attempts + 1;
      const boundSend=/^agent-(send|reply):/.test(item.dedupe_key);
      // A channel timeout after submission cannot safely be replayed.
      const failed = boundSend && (!(error instanceof ChannelError) || error.statusCode!==503) || attempts >= 8 || (error instanceof ChannelError && error.permanent);
      getDb().prepare('UPDATE platform_ai_outbox SET status=?,available_at=?,error=?,lease_until=0 WHERE id=?')
        .run(failed ? 'failed' : 'pending', Date.now() + Math.min(3600000, 5000 * 2 ** attempts), publicFailure(error), item.id);
      if(failed&&image&&!image.problem){
        // A text already acknowledged by WeCom remains sent. Report only the
        // missing image, through the same durable authorization boundary.
        try {
          const {conversation}=this.deliveryDestination(item);
          const parent=getDb().prepare("SELECT reply_context FROM platform_ai_outbox WHERE id=? AND status='sent'").get(image.parent_id) as {reply_context:string}|undefined;
          if(parent)getDb().prepare('INSERT OR IGNORE INTO platform_ai_outbox(id,conversation_id,dedupe_key,content,reply_context,destination_channel_id) VALUES(?,?,?,?,?,?)')
            .run(nanoid(16),conversation.id,item.dedupe_key+':failure',('diagram' in image?'流程图':'截图')+'未能发送，请在平台查看。',JSON.stringify({notification_target:JSON.parse(parent.reply_context).notification_target}),item.destination_channel_id||null);
        }catch{this.app.log.warn({notice_id:item.id},'Could not queue image failure notice');}
      }
    } finally {
      if (item.schedule_run_id) {
        const owner = getDb().prepare('SELECT t.user_id FROM scheduled_task_runs r JOIN scheduled_tasks t ON t.id=r.task_id WHERE r.id=?')
          .get(item.schedule_run_id) as {user_id:string}|undefined;
        if (owner) broadcastEphemeral({type:'scheduled-task.changed', data:{user_id:owner.user_id}});
      }
      if (/^(project-notice|channel-handoff|channel-handoff-progress|channel-handoff-blocker|channel-handoff-batch|task|observation-error):/.test(item.dedupe_key))
        refreshConversation(item.conversation_id);
    }
  }
}

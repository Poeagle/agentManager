import { ensureSuperAgentWorkspace } from '../services/tab-storage.js';
import { ensureChannelSession } from '../services/platform-ai/channel-session.js';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { nanoid } from 'nanoid';
import { z, ZodError } from 'zod';
import { getDb } from '../db/index.js';
import { findUserById, managedTabTransport, requestSessionUser, sessionAccessChanged } from '../auth.js';
import { effectivePermissions, grantsAllow, requirePermission, userHasPermission, type PermissionKey } from '../services/rbac.js';
import { readAiConfig, safeAiConfig, updateAiConfig, publicFailure } from '../services/platform-ai/config.js';
import { ChannelError, personalChannelIds, decodeCallback, getChannel, listChannels, isQqWebSocket, safeChannel, saveChannel, testChannelConnection } from '../services/platform-ai/channels.js';
import { acceptChannelMessage } from '../services/platform-ai/ingress.js';
import { QqBotManager } from '../services/platform-ai/qq-bot.js';
import { WecomBotManager } from '../services/platform-ai/wecom-bot.js';
import { channelsChanged } from '../services/platform-ai/channel-runtime.js';
import { findOrCreateConversation, getConversation, receiveMessage } from '../services/platform-ai/store.js';
import { featureLimits } from '../services/feature-permissions.js';
import { buildAgentDocsApiSearch } from '../services/agent-docs-api-search.js';
import { PLATFORM_TOOLS } from '../services/platform-ai/tools.js';
import { PlatformAiWorker } from '../services/platform-ai/worker.js';
import { discoverModels, testModelConnection } from '../services/platform-ai/model-probes.js';
import { detectWorkAgents } from '../services/platform-ai/agents.js';
import { publicMessageColumns, publicQuote, subscribeConversation, type LiveEvent } from '../services/platform-ai/live.js';
import { MAX_IMAGES, MAX_IMAGE_BYTES, messageAttachments, ownedImage } from '../services/platform-ai/attachments.js';
import { canReadChannelConversation, nativeChannelConversation, notificationChannelId, channelTabId, channelTabs, saveChannelTab } from '../services/platform-ai/channel-tabs.js';
import { noticeSelection,setNoticeSelection,chatOverrides,updateChatAgents,removeDefault,projectNotificationSettings, replaceChannelProjects, saveProjectNotification } from '../services/platform-ai/project-notifications.js';

const idSchema = z.string().min(1).max(256);
const channelTabInput = z.object({
  channel_id: idSchema.nullable().optional(), name: z.string().optional(), prompt: z.string().optional(),
  conversation: z.object({id:idSchema, title:z.string().trim().min(1).max(100)}).strict().optional(),
  projects: z.object({recipient_id: z.string().min(1).max(300).optional(), overrides:chatOverrides.optional(),project_ids: z.array(idSchema).max(1000)}).strict().optional(),
}).strict();
const callbackRate = new Map<string, { start: number; count: number }>();

function saveChannelWorkspace(userId: string, body: unknown, tabId?: string) {
  const {channel_id, conversation, projects, ...profile} = channelTabInput.parse(body);
  const db = getDb();
  return db.transaction(() => {
    const id = saveChannelTab(userId, profile, tabId, channel_id);
    if (conversation) {
      const chat = getConversation(conversation.id);
      const selectedChannelId = chat && (chat.channel_id || notificationChannelId(chat.id));
      if (!chat || !selectedChannelId || id !== channelTabId(selectedChannelId) || !canReadChannelConversation(chat, userId)) {
        throw new ChannelError('渠道会话不可访问', 404);
      }
      db.prepare('UPDATE platform_ai_conversations SET title=? WHERE id=?').run(conversation.title, chat.id);
    }
    if (projects) replaceChannelProjects(userId, id, projects.recipient_id, projects.project_ids);
    if(projects?.overrides?.length)updateChatAgents(userId,id.startsWith('channel:')?projects.recipient_id!:'manager:'+id,projects.overrides);
    if (!tabId && !channel_id) {
      try { ensureSuperAgentWorkspace(id); }
      catch { throw new ChannelError('无法创建 superAgent 工作目录',503); }
    }
    return {id};
  })();
}

function refreshChannelAccess(channelId: string, externalUserId?: string) {
  // A future binding must not reactivate a previous user's subscriptions.
  if (externalUserId) getDb().prepare(`DELETE FROM platform_ai_project_notifications
    WHERE conversation_id IN (SELECT c.id FROM platform_ai_conversations c
      WHERE c.channel_id=? AND c.external_user_id=? AND NOT EXISTS (
        SELECT 1 FROM platform_ai_bindings b WHERE b.channel_id=c.channel_id
          AND b.external_user_id=c.external_user_id AND b.user_id=c.user_id))`).run(channelId,externalUserId);
  const rows = getDb().prepare(`SELECT session_id FROM platform_ai_conversations
    WHERE channel_id=? AND session_id IS NOT NULL AND (? IS NULL OR external_user_id=?)`)
    .all(channelId,externalUserId ?? null,externalUserId ?? null) as {session_id:string}[];
  for (const row of rows) sessionAccessChanged(row.session_id);
}

function channelManagementScope(req: FastifyRequest, reply: FastifyReply) {
  if (req.user) {
    const grants = effectivePermissions(req.user.id);
    const allowed = (key: PermissionKey) => grantsAllow(grants,key,'write')
      && (!req.apiKeyGrants || grantsAllow(req.apiKeyGrants,key,'write'));
    if (allowed('settings') && allowed('roles')) return 'all';
    if (allowed('channels')) return 'personal';
  }
  reply.code(403).send({error:'权限不足',permission:'channels',required:'write'});
}

function requirePersonalChannel(userId: string, channelId: string) {
  if (!personalChannelIds(userId,channelId).length) throw new ChannelError('渠道不存在或不可管理',404);
}

function requirePersonalBinding(req: FastifyRequest, channelId: string, userId: string) {
  if (userId !== req.user!.id) throw new ChannelError('只能为自己的平台账号绑定渠道',403);
  requirePersonalChannel(userId,channelId);
}

export const platformAiRoutes: FastifyPluginAsync<{ runWorker?: boolean }> = async (app, options) => {
  const bots = options.runWorker !== false ? new WecomBotManager() : undefined;
  const qq = options.runWorker !== false ? new QqBotManager() : undefined;
  const liveClosers = new Set<() => void>();
  app.addHook('preClose', async () => { for (const close of [...liveClosers]) close(); });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ZodError) return reply.code(400).send({ error: error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ').slice(0, 1000) });
    if (error instanceof ChannelError) return reply.code(error.statusCode).send({ error: error.message });
    if (error instanceof SyntaxError) return reply.code(400).send({ error: '无效 JSON' });
    const statusCode = (error as {statusCode?: number})?.statusCode;
    reply.code(statusCode && statusCode < 500 ? statusCode : 400).send({ error: publicFailure(error) });
  });

  app.get('/platform-ai/config', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    return { config: safeAiConfig() };
  });
  app.put('/platform-ai/config', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    return { config: updateAiConfig(req.body) };
  });
  app.post('/platform-ai/config/models', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    return discoverModels(req.body);
  });
  app.post('/platform-ai/config/test', async (req, reply) => {
    if (!requirePermission(req, reply, 'settings', 'write')) return;
    return testModelConnection(req.body);
  });
  app.get('/platform-ai/status', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api')) return;
    return { enabled: readAiConfig().enabled };
  });
  app.get('/platform-ai/agents', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api')) return;
    return {agents: await detectWorkAgents()};
  });
  app.get('/platform-ai/project-notifications', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api')) return;
    const {scope,agents} = z.object({agents:z.enum(['true','false']).optional(),scope: z.enum(['accessible', 'owned']).optional()}).parse(req.query);
    return projectNotificationSettings(req.user!.id, scope,agents==='true');
  });
  app.put('/platform-ai/project-notifications',async(req,reply)=>{
    if(!requirePermission(req,reply,'agent_api','write'))return;
    setNoticeSelection(req.user!.id,noticeSelection.parse(req.body));
    return {ok:true};
  });
  app.post('/platform-ai/project-notifications', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api', 'write')) return;
    return {rule: saveProjectNotification(req.user!.id, req.body)};
  });
  app.put<{Params: {id: string}}>('/platform-ai/project-notifications/:id', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api', 'write')) return;
    return {rule: saveProjectNotification(req.user!.id, req.body, req.params.id)};
  });
  app.delete<{Params: {id: string}}>('/platform-ai/project-notifications/:id', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api', 'write')) return;
    const removed = removeDefault(req.user!.id,req.params.id);
    if (!removed.changes) return reply.code(404).send({error: '通知规则不存在'});
    return {ok: true};
  });
  app.get('/platform-ai/tools', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api')) return;
    const catalog = buildAgentDocsApiSearch(app);
    return { tools: PLATFORM_TOOLS, catalog_version: catalog.version,
      endpoints: catalog.list(effectivePermissions(req.user!.id), featureLimits(req.user!.id)) };
  });

  app.get('/platform-ai/channels', async (req, reply) => {
    const scope = channelManagementScope(req,reply);
    if (!scope) return;
    const {channel_id = null} = z.object({channel_id:idSchema.optional()}).parse(req.query);
    if (scope === 'personal' && channel_id) requirePersonalChannel(req.user!.id,channel_id);
    const channel = channel_id ? getChannel(channel_id) : undefined;
    if (channel_id && !channel) return reply.code(404).send({error:'渠道不存在'});
    const ids = channel_id ? [channel_id] : scope === 'personal' ? personalChannelIds(req.user!.id) : undefined;
    const filter = {ids:ids ? JSON.stringify(ids) : null};
    const bindings = getDb().prepare(`SELECT b.*,u.username,u.display_name FROM platform_ai_bindings b
      JOIN users u ON u.id=b.user_id WHERE (@ids IS NULL OR b.channel_id IN (SELECT value FROM json_each(@ids))) ORDER BY b.rowid`).all(filter);
    const senders = getDb().prepare(`SELECT s.* FROM platform_ai_channel_senders s
      LEFT JOIN platform_ai_bindings b ON b.channel_id=s.channel_id AND b.external_user_id=s.external_user_id
      WHERE b.id IS NULL AND (@ids IS NULL OR s.channel_id IN (SELECT value FROM json_each(@ids))) ORDER BY s.last_seen_at DESC LIMIT 200`).all(filter);
    const notification_targets = getDb().prepare(`SELECT n.*,u.username,u.display_name FROM platform_ai_notification_targets n
      JOIN users u ON u.id=n.user_id WHERE (@ids IS NULL OR n.channel_id IN (SELECT value FROM json_each(@ids))) ORDER BY n.rowid`).all(filter);
    const channels = channel ? [safeChannel(channel)] : ids ? ids.map(id=>safeChannel(getChannel(id)!)) : listChannels();
    return {channels, bindings, senders, notification_targets};
  });
  app.post<{Params: {id: string}}>('/platform-ai/channels/:id/bot-secret', async (req, reply) => {
    const scope = channelManagementScope(req,reply);
    if (!scope) return;
    const user = requestSessionUser(req);
    if (!user || user.id !== req.user!.id || managedTabTransport(req)) return reply.code(403).send({error:'请在网页登录后查看 Bot Secret'});
    const id = idSchema.parse(req.params.id);
    if (scope === 'personal') requirePersonalChannel(user.id,id);
    const visible = getDb().prepare(`SELECT 1 FROM platform_ai_channels ch WHERE ch.id=? AND
      (ch.owner_id=? OR EXISTS (SELECT 1 FROM platform_ai_bindings b WHERE b.channel_id=ch.id AND b.user_id=?))`).get(id, user.id, user.id);
    const channel = visible ? getChannel(id) : undefined;
    if (channel?.kind !== 'wecom_bot' || !channel.secrets.bot_secret) return reply.code(404).send({error:'此渠道没有可查看的 Bot Secret'});
    return reply.header('Cache-Control', 'no-store').send({bot_secret: channel.secrets.bot_secret});
  });
  app.post('/platform-ai/channels', async (req, reply) => {
    const scope = channelManagementScope(req,reply);
    if (!scope) return;
    const {create_tab} = z.object({create_tab:z.literal('true').optional()}).parse(req.query);
    if (scope === 'personal' && z.object({kind:z.string()}).parse(req.body).kind === 'webhook') {
      throw new ChannelError('通用 Webhook 的自定义出站地址由平台渠道管理员配置',403);
    }
    return { channel: saveChannel(req.body, undefined, create_tab || scope === 'personal' ? req.user!.id : undefined) };
  });
  app.put<{Params: {id: string}}>('/platform-ai/channels/:id', async (req, reply) => {
    const scope = channelManagementScope(req,reply);
    if (!scope) return;
    if (scope === 'personal') requirePersonalChannel(req.user!.id,req.params.id);
    const channel = saveChannel(req.body, req.params.id);
    refreshChannelAccess(req.params.id);
    return { channel };
  });
  app.delete<{Params: {id: string}}>('/platform-ai/channels/:id', async (req, reply) => {
    const scope = channelManagementScope(req,reply);
    if (!scope) return;
    if (scope === 'personal') requirePersonalChannel(req.user!.id,req.params.id);
    const linked = getDb().prepare('SELECT 1 FROM platform_ai_conversations WHERE channel_id=? UNION ALL SELECT 1 FROM platform_ai_outbox WHERE destination_channel_id=? LIMIT 1').get(req.params.id, req.params.id);
    if (linked) return reply.code(409).send({ error: '该渠道已有对话记录，请停用渠道以保留任务和历史' });
    getDb().prepare('DELETE FROM platform_ai_channels WHERE id=?').run(req.params.id);
    channelsChanged();
    return { ok: true };
  });
  app.post<{Params: {id: string}}>('/platform-ai/channels/:id/test', async (req, reply) => {
    const scope = channelManagementScope(req,reply);
    if (!scope) return;
    if (scope === 'personal') requirePersonalChannel(req.user!.id,req.params.id);
    const input=z.object({mode:z.enum(['connection','image_card']).default('connection'),recipient_id:idSchema.optional()}).strict().parse(req.body??{});
    const channel = getChannel(req.params.id);
    if (!channel) return reply.code(404).send({error: '渠道不存在'});
    if (!channel.enabled) return reply.code(400).send({error: '请先补齐配置并启用渠道'});
    if(input.mode==='image_card'&&(channel.kind!=='wecom_bot'||!input.recipient_id))return reply.code(400).send({error:'图文卡片试发请选择智能机器人和当前用户的接收身份'});
    if (channel.kind === 'wecom_bot') {
      if (!bots) return reply.code(503).send({error: '机器人连接服务未启动'});
      if(input.mode==='image_card')return bots.testImageCard(channel.id,req.user!.id,input.recipient_id!);
      return bots.test(channel.id);
    }
    if (isQqWebSocket(channel)) {
      if (!qq) return reply.code(503).send({error: 'QQ 连接服务未启动'});
      return qq.test(channel.id);
    }
    return testChannelConnection(channel);
  });
  app.post<{Params: {id: string}}>('/platform-ai/channels/:id/reconnect', async (req, reply) => {
    const scope = channelManagementScope(req,reply);
    if (!scope) return;
    if (scope === 'personal') requirePersonalChannel(req.user!.id,req.params.id);
    const channel = getChannel(req.params.id);
    if (!channel || !channel.enabled || (channel.kind !== 'wecom_bot' && !isQqWebSocket(channel))) {
      return reply.code(400).send({error: '请选择已启用的长连接机器人渠道'});
    }
    const manager = isQqWebSocket(channel) ? qq : bots;
    if (!manager) return reply.code(503).send({error: '机器人连接服务未启动'});
    manager.reconnect(channel.id);
    return {ok: true};
  });
  app.post('/platform-ai/notification-targets', async (req, reply) => {
    const scope = channelManagementScope(req,reply);
    if (!scope) return;
    const input = z.object({channel_id: idSchema, user_id: idSchema}).strict().parse(req.body);
    if (scope === 'personal') requirePersonalBinding(req,input.channel_id,input.user_id);
    if (getChannel(input.channel_id)?.kind !== 'wecom_webhook') return reply.code(400).send({error: '通知订阅请选择企业微信群机器人渠道'});
    const user = findUserById(input.user_id);
    if (!user || user.disabled) return reply.code(400).send({error: '请选择有效的平台用户'});
    getDb().prepare('INSERT OR IGNORE INTO platform_ai_notification_targets (id,channel_id,user_id) VALUES (?,?,?)').run(nanoid(16), input.channel_id, input.user_id);
    return {ok: true};
  });
  app.delete<{Params: {id: string}}>('/platform-ai/notification-targets/:id', async (req, reply) => {
    const scope = channelManagementScope(req,reply);
    if (!scope) return;
    if (scope === 'personal') {
      const target = getDb().prepare('SELECT channel_id,user_id FROM platform_ai_notification_targets WHERE id=?')
        .get(req.params.id) as {channel_id:string;user_id:string}|undefined;
      if (!target || target.user_id !== req.user!.id) throw new ChannelError('通知订阅不存在',404);
      requirePersonalChannel(target.user_id,target.channel_id);
    }
    getDb().prepare('DELETE FROM platform_ai_notification_targets WHERE id=?').run(req.params.id);
    return {ok: true};
  });
  app.post('/platform-ai/bindings', async (req, reply) => {
    const scope = channelManagementScope(req,reply);
    if (!scope) return;
    const input = z.object({ channel_id: idSchema, external_user_id: idSchema.trim().min(1), user_id: idSchema,
      chat_id: idSchema.optional(), open_conversation: z.boolean().optional() }).strict()
      .refine(value => !value.chat_id || !value.open_conversation, {message:'请选择一个会话来源'}).parse(req.body);
    if (scope === 'personal') requirePersonalBinding(req,input.channel_id,input.user_id);
    const channel = getChannel(input.channel_id);
    if (!channel) return reply.code(404).send({ error: '渠道不存在' });
    if (channel.kind === 'wecom_webhook') return reply.code(400).send({error: '群 Webhook 只接收通知，请使用任务通知订阅'});
    const user = findUserById(input.user_id);
    if (!user || user.disabled) return reply.code(400).send({ error: '请选择有效的平台用户' });
    const db = getDb();
    const conversation = db.transaction(() => {
      if (input.chat_id && !db.prepare(`SELECT 1 FROM platform_ai_channel_senders
        WHERE channel_id=? AND external_user_id=? AND last_chat_id=?`)
        .get(input.channel_id,input.external_user_id,input.chat_id)) {
        throw new ChannelError('最近的消息来源已变化，请刷新后重新选择。',409);
      }
      db.prepare(`INSERT INTO platform_ai_bindings (id,channel_id,external_user_id,user_id) VALUES (?,?,?,?)
        ON CONFLICT(channel_id,external_user_id) DO UPDATE SET user_id=excluded.user_id`)
        .run(nanoid(16), input.channel_id, input.external_user_id, input.user_id);
      const chatId = input.chat_id ?? (input.open_conversation ? input.external_user_id : undefined);
      if (chatId) return findOrCreateConversation({userId:input.user_id, channelId:input.channel_id,
        externalUserId:input.external_user_id, chatId}, '');
    })();
    refreshChannelAccess(input.channel_id,input.external_user_id);
    return {ok: true, ...(conversation && input.user_id === req.user!.id ? {conversation_id:conversation.id} : {})};
  });
  app.delete<{Params: {id: string}}>('/platform-ai/bindings/:id', async (req, reply) => {
    const scope = channelManagementScope(req,reply);
    if (!scope) return;
    if (scope === 'personal') {
      const binding = getDb().prepare('SELECT channel_id,user_id FROM platform_ai_bindings WHERE id=?')
        .get(req.params.id) as {channel_id:string;user_id:string}|undefined;
      if (!binding || binding.user_id !== req.user!.id) throw new ChannelError('身份绑定不存在',404);
      requirePersonalChannel(binding.user_id,binding.channel_id);
    }
    const removed = getDb().prepare('DELETE FROM platform_ai_bindings WHERE id=? RETURNING channel_id,external_user_id')
      .get(req.params.id) as {channel_id:string; external_user_id:string}|undefined;
    if (removed) refreshChannelAccess(removed.channel_id,removed.external_user_id);
    return { ok: true };
  });

  app.get('/platform-ai/channel-tabs', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api')) return;
    return {tabs: channelTabs(req.user!.id)};
  });
  app.post('/platform-ai/channel-tabs', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api', 'write')) return;
    return reply.code(201).send(saveChannelWorkspace(req.user!.id, req.body));
  });
  app.put<{Params: {id: string}}>('/platform-ai/channel-tabs/:id', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api', 'write')) return;
    return saveChannelWorkspace(req.user!.id, req.body, idSchema.parse(req.params.id));
  });

  app.post<{Params: {id: string};Body?:{activate?:boolean}}>('/platform-ai/channel-tabs/conversations/:id/session', async (req, reply) => {
    const {activate} = z.object({activate:z.boolean().default(true)}).strict().parse(req.body ?? {});
    if (!requirePermission(req, reply, 'agent_api', activate ? 'write' : 'read')) return;
    const conversation = getConversation(idSchema.parse(req.params.id));
    if (!conversation || !canReadChannelConversation(conversation, req.user!.id))
      return reply.code(404).send({error:'渠道会话不可访问'});
    const session = await ensureChannelSession(conversation, req.user!.id, activate);
    return {session_id:session.id};
  });

  app.get<{Querystring:{scope?:string}}>('/platform-ai/conversations', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api')) return;
    return { conversations: getDb().prepare(`SELECT c.id,c.title,c.channel_id,c.updated_at,ch.name AS channel_name
      FROM platform_ai_conversations c LEFT JOIN platform_ai_channels ch ON ch.id=c.channel_id
      WHERE c.user_id=? AND (?=0 OR (c.channel_id IS NULL AND c.external_chat_id LIKE 'web:%'))
        AND NOT EXISTS (SELECT 1 FROM session_record_deletions d WHERE d.session_id=c.session_id AND d.close_tab=1)
        AND (c.channel_id IS NULL OR EXISTS (SELECT 1 FROM platform_ai_bindings b
          WHERE b.channel_id=c.channel_id AND b.user_id=c.user_id AND b.external_user_id=c.external_user_id))
      ORDER BY c.updated_at DESC,c.rowid DESC LIMIT 100`).all(req.user!.id, req.query.scope === 'platform' ? 1 : 0) };
  });
  app.get<{Params: {id: string}}>('/platform-ai/conversations/:id', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api')) return;
    const conversation = getConversation(req.params.id);
    if (!conversation || !canReadChannelConversation(conversation, req.user!.id)) return reply.code(404).send({ error: '对话不存在' });
    const messages = getDb().prepare(`
      SELECT m.*,o.status AS report_status,o.error AS report_error,
        json_extract(o.reply_context,'$.manager_report.content') AS report_content,
        CASE WHEN o.status='sent' THEN COALESCE(
          json_extract(o.reply_context,'$.delivered_content'),
          CASE WHEN json_extract(o.reply_context,'$.wecom_sent_at') IS NOT NULL
            THEN json_extract(o.reply_context,'$.wecom_quote_text') END
        ) END AS delivered_content
      FROM (SELECT rowid AS sequence,external_id,json_extract(reply_context,'$.native_submission.client_id') AS native_client_id,${publicMessageColumns} FROM platform_ai_messages
        WHERE conversation_id=? AND json_extract(reply_context,'$.report_id') IS NULL ORDER BY rowid DESC LIMIT 100) m
      LEFT JOIN platform_ai_outbox o ON m.role='notice' AND o.dedupe_key=m.external_id AND o.conversation_id=?
      ORDER BY COALESCE(m.channel_time_ms, unixepoch(m.created_at)*1000), m.sequence
    `).all(conversation.id, conversation.id) as Array<{id: string; role: string; content: string; sequence: number; external_id: string; native_client_id: string | null;
      quoted_text: string|null; quote_unavailable:number; quoted_image_count: number|null;
      report_status: string|null; report_error: string|null; report_content: string|null; delivered_content: string|null}>;
    // Preserve the audit rows, but show identical historical notices once.
    const notices = new Set<string>();
    const visible = messages.slice().reverse().filter(message => {
      if (message.role !== 'notice' || message.report_status === 'sent' && message.delivered_content !== null) return true;
      if (notices.has(message.content)) return false;
      notices.add(message.content); return true;
    }).reverse();
    return {
      conversation: { id: conversation.id, title: conversation.title, channel_id: conversation.channel_id, session_id:conversation.session_id ?? null },
      messages: visible.map(({id, sequence: _sequence, external_id: _externalId, report_status, report_error, report_content, delivered_content, ...message}) => ({
        id, ...publicQuote(message), attachments: messageAttachments(id), ...(report_status ? {report: {status: report_status, error: report_error, content: report_content, delivered_content}} : {}),
      })),
    };
  });
  app.get<{Params: {id: string}}>('/platform-ai/attachments/:id', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api')) return;
    const image = ownedImage(req.params.id, req.user!.id);
    if (!image) return reply.code(404).send({error: '图片不存在或无访问权限'});
    return reply.header('Cache-Control', 'private, no-store').header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header('Content-Disposition', 'inline').type(image.mime).send(image.data);
  });
  app.get<{Params: {id: string}}>('/platform-ai/conversations/:id/events', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api')) return;
    const id = req.params.id, userId = req.user!.id;
    const canRead = () => {
      const conversation = getConversation(id);
      return !!conversation && canReadChannelConversation(conversation, userId);
    };
    if (!canRead()) return reply.code(404).send({error: '对话不存在'});
    reply.hijack();
    reply.raw.writeHead(200, {'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no'});
    reply.raw.flushHeaders();
    let closed = false;
    let heartbeat: ReturnType<typeof setInterval>;
    let unsubscribe: (() => void) | undefined;
    const close = () => {
      if (closed) return;
      closed = true; clearInterval(heartbeat); unsubscribe?.(); liveClosers.delete(close); reply.raw.end();
    };
    const authorized = () => requestSessionUser(req)?.id === userId && userHasPermission(userId, 'agent_api') && canRead();
    const send = (event: LiveEvent) => {
      if (closed) return;
      if (!authorized() || reply.raw.writableLength > 256 * 1024) {close(); return;}
      try { reply.raw.write(`data: ${JSON.stringify(event)}\n\n`); } catch {close();}
    };
    unsubscribe = subscribeConversation(id, send);
    heartbeat = setInterval(() => {if (!authorized()) close(); else reply.raw.write(': heartbeat\n\n');}, 15000);
    heartbeat.unref();
    liveClosers.add(close);
    reply.raw.on('close', close);
    send({type: 'refresh'});
  });
  app.post('/platform-ai/messages', {bodyLimit: Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 100_000}, async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api', 'write')) return;
    if (!readAiConfig().enabled) return reply.code(503).send({ error: '平台 AI 尚未启用，请先配置模型' });
    const input = z.object({content: z.string().trim().max(24000), request_id: idSchema, conversation_id: idSchema.optional(),
      images: z.array(z.string().min(1).max(Math.ceil(MAX_IMAGE_BYTES * 4 / 3) + 4)).max(MAX_IMAGES).optional(),
    }).strict().refine(value => !!value.content || !!value.images?.length, {message: '请输入消息或选择图片'}).parse(req.body);
    const conversation = input.conversation_id ? getConversation(input.conversation_id) : undefined;
    if (input.conversation_id && (!conversation || !canReadChannelConversation(conversation, req.user!.id))) return reply.code(404).send({ error: '对话不存在' });
    if (conversation && nativeChannelConversation(conversation)) return reply.code(409).send({error:'请在 Channels 的原生对话中发送'});
    const result = receiveMessage({ userId: req.user!.id,
      externalUserId: req.user!.id, chatId: conversation?.external_chat_id || `web:${input.request_id}`,
      messageId: `web:${input.request_id}`, content: input.content || '请查看我发送的图片。', uploads: input.images });
    return reply.code(202).send(result);
  });
  app.get('/platform-ai/tasks', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api')) return;
    return { tasks: getDb().prepare(`SELECT t.id,t.conversation_id,t.session_id,t.requirement,t.status,t.summary,t.evidence,t.updated_at,s.project_id
      FROM platform_ai_tasks t LEFT JOIN sessions s ON s.id=t.session_id WHERE t.user_id=? ORDER BY t.rowid DESC LIMIT 100`).all(req.user!.id) };
  });
  app.post<{Params: {id: string}}>('/platform-ai/tasks/:id/stop-tracking', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api', 'write')) return;
    const result = getDb().prepare("UPDATE platform_ai_tasks SET status='cancelled',summary='用户已停止跟踪；Agent 会话保持原状态',updated_at=datetime('now') WHERE id=? AND user_id=?")
      .run(req.params.id, req.user!.id);
    if (!result.changes) return reply.code(404).send({ error: '任务不存在' });
    return { ok: true };
  });
  app.get('/platform-ai/deliveries', async (req, reply) => {
    if (!requirePermission(req, reply, 'agent_api')) return;
    return { deliveries: getDb().prepare(`SELECT o.id,o.conversation_id,o.status,o.attempts,o.error,o.created_at,ch.name AS channel_name FROM platform_ai_outbox o
      JOIN platform_ai_conversations c ON c.id=o.conversation_id LEFT JOIN platform_ai_channels ch ON ch.id=COALESCE(o.destination_channel_id,c.channel_id)
      WHERE c.user_id=? ORDER BY o.rowid DESC LIMIT 100`).all(req.user!.id) };
  });

  await app.register(async callbacks => {
    // Raw bytes are needed for HMAC/Ed25519 verification. Scope parser changes to callbacks.
    callbacks.removeContentTypeParser('application/json');
    callbacks.addContentTypeParser(['application/json', 'application/xml', 'text/xml'], { parseAs: 'string' }, (_request, body, done) => done(null, body));
    callbacks.route<{Params: {id: string}; Querystring: Record<string, string>}>({
      method: ['GET', 'POST'], url: '/platform-ai/callbacks/:id', bodyLimit: 128 * 1024,
      handler: async (req, reply) => {
        const channel = getChannel(req.params.id);
        if (!channel || !channel.enabled) return reply.code(404).send({ error: '渠道不存在或未启用' });
        const now = Date.now();
        if (callbackRate.size > 1000) for (const [key, value] of callbackRate) if (now - value.start > 60000) callbackRate.delete(key);
        const prior = callbackRate.get(channel.id);
        const window = prior && now - prior.start < 60000 ? prior : { start: now, count: 0 };
        callbackRate.set(channel.id, window);
        if (++window.count > 120) return reply.code(429).send({ error: '渠道消息过于频繁' });
        const decoded = decodeCallback(channel, req.method, req.query, req.headers, typeof req.body === 'string' ? req.body : '');
        if (decoded.message) {
          acceptChannelMessage(channel, decoded.message);
        }
        if (typeof decoded.response === 'string') return reply.type('text/plain; charset=utf-8').send(decoded.response);
        return decoded.response;
      },
    });
  });

  if (options.runWorker !== false) {
    const worker = new PlatformAiWorker(app);
    app.addHook('onReady', async () => { bots!.start(); qq!.start(); worker.start(); });
    app.addHook('preClose', async () => { qq!.stop(); bots!.stop(); await worker.stop(); });
  }
};

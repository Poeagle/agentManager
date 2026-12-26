import { preferredChannelCodexAccount } from '../agents/codex/account-status.js';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { getDb } from '../../db/index.js';
import { ChannelError, personalChannelIds, type Channel } from './channels.js';
import type { Conversation } from './store.js';

interface TabProfile {
  id: string;
  name: string;
  prompt: string;
  channel_id: string | null;
  conversation_id: string | null;
}
const profileFields = z.object({name: z.string().trim().min(1).max(100), prompt: z.string().trim().max(8000).optional()}).strict();
const channelSettings = profileFields.partial();
export const channelTabId = (channelId: string) => 'channel:' + channelId;

export function channelChatDisplayName(title: string, isPrivate: boolean): string {
  const name = title.trim();
  return name && !/^[?？]+$/.test(name) ? name : isPrivate ? '私聊' : '聊天';
}

export const SUPER_AGENT_PROMPT = `## 职责
你的角色是平台级 superAgent。按用户权限查询项目、agent、定时任务和状态，实施交给相应项目 agent。核对完成、拒绝、排队和待确认的回执。

## 查询与路由
用 agents.list 查项目状态；需要全项目进展时加 include_latest=true，详情用 agents.read。缺少项目权威数据时用 agents.send 派工或 agents.create 新建，写清目标、来源和所需证据。多项结果需一起验收时用 open_batch → 带 batch_id 派工 → seal_batch。
优先用 platform_api.batch 并行处理独立操作。未知接口用 discover 按 resource、operation 定位，关键词 search 默认只查 GET。反馈用 feedback。归档、定时任务用 invoke_tool，参数未知时用 describe_tool。当前渠道定时任务使用默认目标。按动作要求提供独立 request_id，结果未知先查原回执。

## 汇报与收尾
用户交办时，派工拿到回执或封批后及时告知接手人和提交状态，无其他事项就结束当前轮。项目回传和定时任务结果会自动送达，结合用户目标自行决定下一步。可用同样的协作工具跟进，避免轮询、等待或重复派工。仅用户明确要求直发时，派工传 direct_reply:true。用户追问先答最新状态，追加要求转交原执行者。需要验收时依据回传证据核对。验收后回收无后续工作的空闲临时 agent，保留复用或待核实会话。
在 QQ 或企微，处理耗时请求时先简短说明正在做什么。需要中途主动回复，用 agents.channel_notices 获取当前 message_id，再用 agents.channel_update 发关键进展。
企微消息指向近期通知时用 agents.channel_notices。目标明确且用户要求接续时，用返回的 message_id 和 route_id 调用 continue_channel_notice 转发原话。`;

function visibleChannels(userId: string) {
  return getDb().prepare(`
    SELECT ch.id, ch.name, ch.kind, ch.enabled
    FROM platform_ai_channels ch
    WHERE ch.owner_id=?
       OR EXISTS (SELECT 1 FROM platform_ai_bindings b WHERE b.channel_id=ch.id AND b.user_id=?)
       OR EXISTS (SELECT 1 FROM platform_ai_notification_targets n WHERE n.channel_id=ch.id AND n.user_id=?)
    ORDER BY ch.name, ch.id
  `).all(userId, userId, userId) as Array<Pick<Channel, 'id' | 'name' | 'kind' | 'enabled'>>;
}

export function channelConversationForSession(sessionId: string): Conversation | undefined {
  return getDb().prepare('SELECT * FROM platform_ai_conversations WHERE session_id=?').get(sessionId) as Conversation | undefined;
}

export function nativeChannelConversation(conversation: Conversation): boolean {
  return !!(conversation.channel_id || conversation.external_chat_id.startsWith('manager:') || notificationChannelId(conversation.id));
}

export function notificationChannelId(conversationId: string): string | undefined {
  return (getDb().prepare(`SELECT n.channel_id FROM platform_ai_project_notifications r
    JOIN platform_ai_notification_targets n ON r.recipient_id='target:' || n.id AND n.user_id=r.user_id
    WHERE r.conversation_id=? LIMIT 1`).get(conversationId) as {channel_id:string} | undefined)?.channel_id;
}

export function privateKnowledgeAllowedForConversation(conversation: Conversation) {
  return conversation.channel_id
    ? conversation.external_chat_id === conversation.external_user_id
    : !notificationChannelId(conversation.id);
}

export function privateKnowledgeAllowedForTab(session: { id?: string; project_id?: string | null; private_knowledge_state?: string }) {
  if (session.private_knowledge_state === 'isolated') return false;
  if (session.project_id || !session.id) return true;
  const conversation = channelConversationForSession(session.id);
  return !!conversation && privateKnowledgeAllowedForConversation(conversation);
}

export function canReadChannelConversation(conversation: Conversation, userId: string): boolean {
  if (conversation.user_id !== userId) return false;
  if (!conversation.channel_id) return true;
  return !!getDb().prepare(`
    SELECT 1 FROM platform_ai_bindings WHERE channel_id=? AND user_id=? AND external_user_id=?
  `).get(conversation.channel_id, userId, conversation.external_user_id);
}

// Other channel-less conversations (e.g. platform AI history) are not sidebar agents.
export function isChannelTabConversation(chat: Conversation): boolean {
  return !!chat.channel_id || !!getDb().prepare(`
    SELECT 1 FROM platform_ai_channel_tabs WHERE user_id=? AND conversation_id=? AND channel_id IS NULL
  `).get(chat.user_id, chat.id);
}

export function activeWebChannelTabs(userId: string) {
  return getDb().prepare(`
    SELECT t.id,t.name,t.prompt,t.conversation_id,c.session_id
    FROM platform_ai_channel_tabs t JOIN platform_ai_conversations c ON c.id=t.conversation_id AND c.user_id=t.user_id
    WHERE t.user_id=? AND t.channel_id IS NULL AND c.channel_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM session_record_deletions d WHERE d.session_id=c.session_id AND d.close_tab=1
    )
    ORDER BY t.rowid
  `).all(userId) as Array<{id:string;name:string;prompt:string;conversation_id:string;session_id:string|null}>;
}

export function channelTabs(userId: string) {
  const db = getDb();
  const profiles = db.prepare('SELECT * FROM platform_ai_channel_tabs WHERE user_id=? AND channel_id IS NOT NULL').all(userId) as TabProfile[];
  const byChannel = new Map(profiles.map(profile => [profile.channel_id, profile]));
  const externalConversations = db.prepare(`
    SELECT c.id,c.title,c.channel_id,c.updated_at,c.external_chat_id,c.external_user_id,c.session_id,b.id AS binding_id
    FROM platform_ai_conversations c JOIN platform_ai_bindings b
      ON b.channel_id=c.channel_id AND b.user_id=c.user_id AND b.external_user_id=c.external_user_id
    WHERE c.user_id=@userId AND NOT EXISTS (
      SELECT 1 FROM session_record_deletions d WHERE d.session_id=c.session_id AND d.close_tab=1
    )
    ORDER BY c.updated_at DESC,c.rowid DESC
  `).all({userId}) as Array<{id: string; title: string; channel_id: string; updated_at: string; external_chat_id: string; external_user_id: string; session_id: string | null; binding_id: string}>;
  const personal = new Set(personalChannelIds(userId));
  const external = visibleChannels(userId).map(channel => {
    const conversations = externalConversations.filter(conversation => conversation.channel_id === channel.id);
    const groupConversationIds = channel.kind === 'wecom_webhook' ? db.prepare(`
      SELECT DISTINCT c.id,c.title,c.updated_at,c.session_id
      FROM platform_ai_conversations c
      JOIN platform_ai_project_notifications r ON r.conversation_id=c.id
      JOIN platform_ai_notification_targets n ON r.recipient_id='target:' || n.id
      WHERE c.user_id=? AND n.user_id=c.user_id AND n.channel_id=?
      ORDER BY c.updated_at DESC
    `).all(userId, channel.id) as Array<{id: string; title: string; updated_at: string; session_id: string | null}> : [];
    const profile = byChannel.get(channel.id);
    return {id: channelTabId(channel.id), name: profile?.name || channel.name, channel_id: channel.id, channel_name: channel.name, kind: channel.kind,
      enabled: !!channel.enabled, can_manage_connection: personal.has(channel.id), prompt: profile?.prompt || '',
      conversations: [
        ...conversations.map(({id, title, updated_at, external_chat_id, external_user_id, session_id, binding_id}) => ({
          id, title: channelChatDisplayName(title, external_chat_id === external_user_id), updated_at, session_id, binding_id,
          address: external_chat_id, kind: external_chat_id === external_user_id ? 'single' : 'chat', can_send: !!channel.enabled,
        })),
        ...groupConversationIds.map(row => ({...row, address: '', kind: 'notification', can_send: false})),
      ]};
  });
  const local = activeWebChannelTabs(userId).map(profile => ({
    id: profile.id, name: profile.name, channel_id: null, kind: null, enabled: true, prompt: profile.prompt,
    conversations: [{id: profile.conversation_id, session_id: profile.session_id, title: profile.name, updated_at: '', address: '', kind: 'web', can_send: true}],
  }));
  const preferred = preferredChannelCodexAccount(userId);
  return [...external, ...local].map(tab => ({...tab, preferred_account: preferred?.name ?? null}));
}

export function saveChannelTab(userId: string, value: unknown, id?: string, channelId?: string | null) {
  const db = getDb();
  if (channelId || id?.startsWith('channel:')) {
    const tabId = id ?? channelTabId(channelId!);
    const channel = visibleChannels(userId).find(candidate => channelTabId(candidate.id) === tabId);
    if (!channel) throw new ChannelError('渠道不可访问', 404);
    if (channelId !== undefined && channelId !== channel.id) throw new ChannelError('请选择要编辑的渠道 agent', 409);
    const {name, prompt} = channelSettings.parse(value);
    db.prepare(`
      INSERT INTO platform_ai_channel_tabs (id,user_id,channel_id,name,prompt) VALUES (?,?,?,COALESCE(?,''),COALESCE(?,''))
      ON CONFLICT(user_id,id) DO UPDATE SET name=COALESCE(?,name),prompt=COALESCE(?,prompt)
    `).run(tabId, userId, channel.id, name ?? null, prompt ?? null, name ?? null, prompt ?? null);
    return tabId;
  }
  return db.transaction(() => {
    if (id) {
      const {name,prompt} = channelSettings.parse(value);
      const profile = db.prepare('SELECT conversation_id FROM platform_ai_channel_tabs WHERE id=? AND user_id=? AND channel_id IS NULL')
        .get(id, userId) as {conversation_id: string} | undefined;
      if (!profile) throw new ChannelError('superAgent 不存在', 404);
      db.prepare('UPDATE platform_ai_channel_tabs SET name=COALESCE(?,name),prompt=COALESCE(?,prompt) WHERE id=? AND user_id=?')
        .run(name ?? null, prompt ?? null, id, userId);
      if (name !== undefined) db.prepare('UPDATE platform_ai_conversations SET title=? WHERE id=?').run(name, profile.conversation_id);
      return id;
    }
    const {name,prompt} = profileFields.parse(value);
    const tabId = nanoid(16);
    db.prepare(`
      INSERT INTO platform_ai_conversations (id,user_id,external_chat_id,external_user_id,title)
      VALUES (?,?,?,?,?)
    `).run(tabId, userId, `manager:${tabId}`, userId, name);
    db.prepare('INSERT INTO platform_ai_channel_tabs (id,user_id,conversation_id,name,prompt) VALUES (?,?,?,?,?)')
      .run(tabId, userId, tabId, name, prompt ?? '');
    return tabId;
  })();
}

export function superAgentPrompt(conversation: Conversation, destinationChannelId?: string): string | undefined {
  const channelId = conversation.channel_id || destinationChannelId || notificationChannelId(conversation.id);
  const profile = channelId
    ? getDb().prepare('SELECT prompt FROM platform_ai_channel_tabs WHERE channel_id=? AND user_id=?').get(channelId, conversation.user_id)
    : getDb().prepare('SELECT prompt FROM platform_ai_channel_tabs WHERE conversation_id=? AND user_id=?').get(conversation.id, conversation.user_id);
  if (!channelId && !profile) return undefined;
  const prompt = (profile as {prompt: string} | undefined)?.prompt;
  return prompt ? `${SUPER_AGENT_PROMPT}\n\n此 agent 的用户配置：\n${prompt}` : SUPER_AGENT_PROMPT;
}

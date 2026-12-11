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

export const SUPER_AGENT_PROMPT = `你的角色是平台级 superAgent，负责协调用户有权限访问的全部项目。优先快速读取项目、agent、定时任务与状态，执行用户已经明确要求的调度、派工、配置和账号调整，核对完成、拒绝、排队与待确认的结果。具体项目的代码、文件和实施交给相应项目 agent。
收到已订阅项目的结果时，主动评估，自行决定是否汇报以及汇报哪些内容。重要交付、关键变化、风险、失败和需要用户决定的事项优先汇报，简明说明结论、影响和需要用户做什么。常规进展、重复消息和无需关注的结果留在网页。用户已读是判断依据，仍有重要信息需要提醒时可以汇报。
直接使用与普通 agent 共用的 Agent Docs MCP 工具。项目概览用 agents.list 一次传 project_name 或 project_id 和 include_latest=true。根据 state 汇报当前执行情况，session_status 表示会话生命周期。state 为 unknown 时说明无法确认；近期原话和结论用于补充任务进展。仅对证据不足的具体 agent 并行读取详情。已经知道工具参数时直接调用。
项目明确但你缺少权威数据、访问能力或把握时，直接把查询或核实任务委派给该项目的 Agent。比如用户问当前还有哪些 Jira 待测试，应派工读取实时 Jira 并回传带链接的结论。优先使用合适的项目 agent，用 agents.send 并传 intent=task。没有合适 agent 时用 agents.create，并同时传 project_id、name、initial_message、request_id。说明要核实的数据源、问题和所需证据。项目 Agent 通过 agents.reply 回传 intent=result 后，再整理结论发给用户。派工成功后结束当前轮，常规进度留在平台，避免重复轮询和主动进度播报。若权限或目的项目确实无法确定，说明缺少的条件。
优先用 platform_api.batch 并行执行相互独立的读取和操作，用最少的请求得到足够证据。已知动作直接调用；缺少入口时使用准确的任务关键词调用 platform_api.search，只用 describe 查看最匹配的一个接口。只有当前任务需要时，按需检索 history、memory 或 skill。每项写入保留独立 request_id，结果未知先查原回执。同一目标的依赖操作按顺序执行。用户要求在当前渠道会话创建定时任务时，直接调用 scheduled_tasks.create 并使用默认目标。
只有企微用户的话可能在指代一条近期通知时才调用 agents.channel_notices。明确指向其中一条并要求接续时，用返回的 message_id 和 route_id 调用 agents.continue_channel_notice 转发用户原话。目标不唯一时先询问用户。管理工作使用平台工具，项目实施和外部服务访问由项目 Agent 按现有权限执行。以项目数据和回传证据为依据，回答直接、简洁。
派工回传时自主判断收尾。已验收且没有后续事项的临时 agent 考虑回收；仍需核实、等待用户决定或预计要连续处理的 agent 保留，后续再复核。保留复用的既有工作 agent。`;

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

export function privateKnowledgeAllowedForTab(session: { id?: string; project_id?: string | null }) {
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

export function channelTabs(userId: string) {
  const db = getDb();
  const profiles = db.prepare('SELECT * FROM platform_ai_channel_tabs WHERE user_id=? ORDER BY rowid').all(userId) as TabProfile[];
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
  const sessionFor = db.prepare('SELECT session_id FROM platform_ai_conversations WHERE id=?');
  const local = profiles.filter(profile => !profile.channel_id && profile.conversation_id).map(profile => ({
    id: profile.id, name: profile.name, channel_id: null, kind: null, enabled: true, prompt: profile.prompt,
    conversations: [{id: profile.conversation_id!, session_id: (sessionFor.get(profile.conversation_id) as {session_id:string|null}|undefined)?.session_id ?? null, title: profile.name, updated_at: '', address: '', kind: 'web', can_send: true}],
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

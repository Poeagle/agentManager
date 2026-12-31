import { agentDocsBatchLimits } from './agent-docs-batches.js';
import { AGENT_FEEDBACK_PROMPT } from './agent-feedback.js';
import { getDb } from '../db/index.js';
import { canReadChannelConversation, channelConversationForSession } from './platform-ai/channel-tabs.js';
import {tabArtifactDirectory} from './tab-storage.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { memoryWritingRule } from '../shared/knowledge-dreams.js';
import { CONVERSATION_HISTORY_HINT } from '../shared/conversation-brief.js';
import { userCanUseSessionTool, userCanUseToolForProject } from '../auth.js';
import { isRetiredEnvironment } from './agents/environment-access.js';
import { deniedFeature, featureLimits } from './feature-permissions.js';
import type { Session } from './session-manager.js';
import type { AgentSession } from './agents/types.js';
import { agentDocsApiPath, agentDocsMcpPath } from './agent-docs-mcp.js';
import { nativeConversationId } from './session-identity.js';

export { agentDocsApiPath } from './agent-docs-mcp.js';
export const agentDocsLiveStates = ['running', 'pending', 'launching', 'detached', 'released'];
export const childAgentInstructions = () => [
  'Child agent: verify the assigned work, then send one result with evidence and gaps. Use agents.reply with intent=result, the original message_id as reply_to, text and a unique request_id.',
  'Ask the parent for decisions or approval. Use intent=blocker for urgent blockers and progress on request. With no task ID, use whoami.parent_tab_id and send a note.',
].join(' ');
export const CHILD_AGENT_INPUT_ERROR = '子 Agent 通过协作协议接收任务和回复，请在负责协调的 agent 沟通。';
const recordGuidance = (includeFeedback: boolean) => [
  '## 重要记录',
  '- **时机** 先问下次会改变什么判断。无新增价值就不写。实现、字段、工单、单次验收和临时状态留在项目资料。文档或测试已覆盖时只留独特结论或必要入口。',
  '- **记忆** 保留用户明确要求记住的内容（retention=requested）、长期偏好与纠正、权限约束、关键例外和难再得的经验。先 memory.search 查读，同用途有变化才 memory.update 原地更新，不追加工单。新用途 memory.add。核对回执，失败说明原因。' + memoryWritingRule + '个人信息用私有范围。产品需求不推断为个人偏好。偏好用 preference_signal，证据不追加到正文，临时例外跳过，仅本人 explicit 或 stable 作默认。',
  '- **技能** 重要做法能标准化、可复验且比短记忆更便于复用时，先查同范围技能，再创建或更新 Skill，写清适用条件、步骤和验收标准。',
  '- **记忆整理** Skill 经复验、完整覆盖且原读者可访问时归档冗余记忆。梦境负责常规整理，手动整理可用 memory.defer。仅在用户明确要求永久删除指定记忆时用 memory.purge。',
  ...(includeFeedback ? [AGENT_FEEDBACK_PROMPT] : []),
].join('\n');
const audience = 'agent-docs:tab:v1';
let cachedSecret: { path: string; value: Buffer } | undefined;

function installationSecret() {
  const path = join(dirname(config.dbPath), '.agent-docs-secret');
  if (cachedSecret?.path === path) return cachedSecret.value;
  let secret: Buffer;
  try { secret = readFileSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    secret = randomBytes(32);
    try { writeFileSync(path, secret, { flag: 'wx', mode: 0o600 }); }
    catch (writeError) {
      if ((writeError as NodeJS.ErrnoException).code !== 'EEXIST') throw writeError;
      secret = readFileSync(path);
    }
  }
  if (secret.length !== 32) throw new Error('Agent Docs 安装凭据无效');
  cachedSecret = { path, value: secret };
  return secret;
}

const preparingConversation = new Map<string, Session>();

/** Permit the new runtime to initialize MCP before the replacement is committed. */
export async function withPreparingConversation<T>(source: Session, prepare: () => Promise<T>) {
  preparingConversation.set(source.id, source);
  try { return await prepare(); }
  finally { preparingConversation.delete(source.id); }
}

// Allow the local server to negotiate capabilities before an ID exists in
// sessions. These credentials are not accepted by authenticatedPlatformTab.
type StandbyIdentity={id:string;project_id:string;created_by_user_id:string;cli_type:string};
const standbyHandshakes=new Map<string,StandbyIdentity>();
export async function withStandbyHandshake<T>(identity:StandbyIdentity,work:()=>Promise<T>){
  const header='Bearer '+agentDocsEnvironment(identity).AGENT_MANAGER_COLLABORATION_SESSION;
  standbyHandshakes.set(header,identity);
  try{return await work();}
  finally{standbyHandshakes.delete(header);}
}
export function standbyHandshakeOwner(header:string|undefined){
  const identity=header&&standbyHandshakes.get(header);
  if(identity&&userCanUseToolForProject(identity.created_by_user_id,identity.project_id,'session',identity.cli_type))
    return identity.created_by_user_id;
}

// Only used for the local MCP initialization handshake. Data and tool calls
// must continue to authenticate against the committed session row.
export function preparingProjectTab(header: string | undefined) {
  return authenticatedPlatformTab(header,id=>{
    const target=preparingConversation.get(id);
    if (target?.mode==='session' && target.project_id && target.created_by_user_id &&
        userCanUseToolForProject(target.created_by_user_id,target.project_id,'session',target.agent_id||target.cli_type||'claude'))
      return target;
  });
}

export function agentDocsTabAccessible(session: AgentSession, level: 'read' | 'write' = 'read', canUse=userCanUseSessionTool) {
  const userId = session.created_by_user_id;
  if (session.private_knowledge_state === 'isolated') level = 'write';
  const source = level === 'read' && session.id ? preparingConversation.get(session.id) : undefined;
  const preparing = source && session.mode === 'terminal' && source.created_by_user_id === userId &&
    source.project_id === session.project_id && source.agent_environment_id === session.agent_environment_id &&
    source.agent_id === session.agent_id && nativeConversationId(source) === nativeConversationId(session) &&
    !!userId && userCanUseToolForProject(userId,session.project_id,'session',session.agent_id||session.cli_type||'claude');
  return !!(session.id && (session.project_id || channelConversationForSession(session.id)) && userId && (session.mode === 'session' || preparing) &&
    canUse(userId, session.id, session.agent_id || session.cli_type || 'claude', 'session',level));
}

export function channelReportPending(session: AgentSession) {
  return !session.project_id && !!session.id && !!getDb().prepare(`SELECT 1 FROM platform_ai_messages m
    JOIN platform_ai_conversations c ON c.id=m.conversation_id
    WHERE c.session_id=? AND m.status='native_pending' AND json_extract(m.reply_context,'$.report_id') IS NOT NULL LIMIT 1`).get(session.id);
}

// Only the original chat's server-recorded user input can anchor a task.
// Historical tasks without this link remain readable but cannot authorize a follow-up.
const requestOrigin = `LEFT JOIN platform_ai_conversations c ON c.session_id=t.source_tab_id
  LEFT JOIN platform_ai_messages u ON u.id=t.channel_request_id AND u.conversation_id=c.id
    AND u.role='user' AND json_extract(u.reply_context,'$.native_submission.user_request')=1
    AND json_extract(u.reply_context,'$.report_id') IS NULL`;

export function channelDelegation(sessionId:string|null|undefined, key:string,
  metadata:{assignment_id?:string;handoff_session_id?:string;scheduled_notice?:unknown;direct?:boolean}):
  {requestId:string;id:string;content:string}|{requestId:string;batchId:string}|undefined {
  if (!sessionId || metadata.scheduled_notice || metadata.direct) return;
  const [kind,ref,...extra] = key.split(':');
  if (!ref || extra.length) return;
  const db = getDb();
  if (kind === 'channel-handoff-batch') {
    return db.prepare(`SELECT b.id AS batchId,MIN(u.id) AS requestId FROM agent_docs_batches b JOIN agent_docs_handoffs t
        ON t.batch_id=b.id AND t.source_tab_id=b.tab_id ${requestOrigin}
      WHERE b.id=? AND b.tab_id=? AND b.wake_status='queued' AND t.intent='task'
        AND t.reply_to IS NULL AND t.channel_direct=0 AND t.status<>'rejected'
      HAVING COUNT(*)=COUNT(u.id) AND COUNT(DISTINCT u.id)=1`).get(ref, sessionId) as {requestId:string;batchId:string}|undefined;
  }
  const intent = kind === 'channel-handoff' ? 'result' : kind === 'channel-handoff-progress' ? 'progress'
    : kind === 'channel-handoff-blocker' ? 'blocker' : undefined;
  if (!intent || !metadata.assignment_id || !metadata.handoff_session_id) return;
  return db.prepare(`SELECT t.id,t.content,u.id AS requestId FROM agent_docs_handoffs t ${requestOrigin}
    JOIN agent_docs_handoffs r ON r.reply_to=t.id AND r.target_tab_id=t.source_tab_id AND r.source_tab_id=t.target_tab_id
    WHERE u.id IS NOT NULL AND t.id=? AND t.source_tab_id=? AND t.target_tab_id=? AND t.intent='task' AND t.reply_to IS NULL
      AND t.channel_direct=0 AND t.status<>'rejected' AND r.id=? AND r.intent=? AND r.status='stored'`)
    .get(metadata.assignment_id,sessionId,metadata.handoff_session_id,ref,intent) as {id:string;content:string;requestId:string}|undefined;
}

function authorizedChannel(session:AgentSession) {
  const chat = session.id && channelConversationForSession(session.id);
  if (!chat || !session.created_by_user_id || !canReadChannelConversation(chat,session.created_by_user_id)) return;
  if (chat.channel_id && !getDb().prepare('SELECT 1 FROM platform_ai_channels WHERE id=? AND enabled=1').get(chat.channel_id)) return;
  return chat;
}

// A pending report takes precedence over any queued user input. An unrelated
// notice must never borrow authority from another turn in the same chat.
export function channelRequestId(session: AgentSession) {
  if (!session.id || session.project_id) return;
  const chat = authorizedChannel(session);
  if (!chat) return;
  const native = nativeConversationId(session);
  if (!native) return;
  if (!channelReportPending(session)) {
    return getDb().prepare(`SELECT id FROM platform_ai_messages WHERE conversation_id=? AND status='native_pending'
      AND role='user' AND json_extract(reply_context,'$.native_submission.native_id')=?
      AND json_extract(reply_context,'$.native_submission.user_request')=1
      AND json_extract(reply_context,'$.report_id') IS NULL ORDER BY rowid DESC LIMIT 1`)
      .pluck().get(chat.id,native) as string|undefined;
  }
  const report = activeChannelReport(chat.id,native);
  return report && channelDelegation(session.id, report.dedupe_key,JSON.parse(report.reply_context))?.requestId;
}

function activeChannelReport(chatId:string,native:string|null|undefined) {
  return getDb().prepare(`SELECT o.dedupe_key,o.reply_context FROM platform_ai_messages m JOIN platform_ai_outbox o
      ON o.id=json_extract(m.reply_context,'$.report_id') AND o.conversation_id=m.conversation_id
    WHERE m.conversation_id=? AND m.status='native_pending' AND json_extract(m.reply_context,'$.coordination')=1
      AND json_extract(m.reply_context,'$.native_submission.native_id')=? AND o.status IN ('pending','sending','sent')
      AND m.external_id='report:'||o.id LIMIT 1`).get(chatId,native) as {dedupe_key:string;reply_context:string}|undefined;
}

// A report can only spend the grant for the exact task created with the tab.
// Match durable dispatch and receipt edges, never the model's event text.
export function channelCleanupGrants(session:AgentSession) {
  if (!session.id || session.project_id || !channelReportPending(session) || !agentDocsAllowed(session,'collaborate')) return [];
  const chat = authorizedChannel(session);
  const report = chat && activeChannelReport(chat.id,nativeConversationId(session));
  if (!chat || !report) return [];
  // Fail closed if more than one pending report could be using this credential.
  if (getDb().prepare(`SELECT 1 FROM platform_ai_messages WHERE conversation_id=? AND status='native_pending'
      AND json_extract(reply_context,'$.report_id') IS NOT NULL LIMIT 1 OFFSET 1`).get(chat.id)) return [];
  const meta = JSON.parse(report.reply_context);
  const delegation = channelDelegation(session.id,report.dedupe_key,meta);
  if (!delegation) return [];
  const batch = 'batchId' in delegation;
  if (!batch && !report.dedupe_key.startsWith('channel-handoff:')) return [];
  const results = batch ? meta.batch_result_ids : [report.dedupe_key.slice('channel-handoff:'.length)];
  if (!Array.isArray(results) || !results.length || results.length>agentDocsBatchLimits.batch_tasks) return [];
  return getDb().prepare(`
    SELECT t.id AS task, r.id AS result, r.source_tab_id AS target, r.cleanup_native_id AS native,
      json_extract(o.result,'$.project_id') AS project, json_extract(o.result,'$.applied_execution.agent_id') AS agent,
      json_extract(o.result,'$.applied_execution.environment_id') AS environment
    FROM agent_docs_handoffs r JOIN agent_docs_handoffs t ON t.id=r.reply_to
    JOIN agent_docs_operations o ON o.tab_id=t.source_tab_id AND o.request_id=t.request_id
    JOIN platform_ai_messages u ON u.id=t.channel_request_id AND u.conversation_id=@chat
    WHERE r.id IN (SELECT value FROM json_each(@results)) AND r.intent='result' AND r.status='stored'
      AND r.cleanup_state='reported' AND r.target_tab_id=@source AND r.source_tab_id=t.target_tab_id
      AND t.source_tab_id=@source AND t.intent='task' AND t.reply_to IS NULL AND t.channel_direct=0
      AND t.status IN ('submitted','queued') AND t.channel_request_id=@request
      AND t.batch_id IS r.batch_id AND t.batch_id IS o.batch_id
      AND (t.id=@task OR t.batch_id=@batch) AND o.state='settled'
      AND json_extract(o.result,'$.launch_status')='ready' AND json_extract(o.result,'$.tab_id')=r.source_tab_id
      AND json_extract(o.result,'$.initial_message_id')=t.id AND json_extract(o.result,'$.initial_message_status')=t.status
      AND u.status='done' AND (
        SELECT m.status='done' AND json_extract(m.reply_context,'$.native_submission.cleanup.allow')=1 FROM platform_ai_messages m
        WHERE m.conversation_id=@chat AND m.rowid>=u.rowid AND m.role='user' AND m.status IN ('done','native_pending')
          AND json_extract(m.reply_context,'$.native_submission.user_request')=1
          AND json_extract(m.reply_context,'$.report_id') IS NULL
          AND json_extract(m.reply_context,'$.native_submission.cleanup.user')=@user
          AND json_extract(m.reply_context,'$.native_submission.cleanup.session')=@source
          AND CASE json_extract(m.reply_context,'$.native_submission.cleanup.scope')
            WHEN 'request' THEN m.id=u.id
            WHEN 'task' THEN json_extract(m.reply_context,'$.native_submission.cleanup.id')=t.id
            WHEN 'batch' THEN json_extract(m.reply_context,'$.native_submission.cleanup.id')=t.batch_id END
        ORDER BY m.rowid DESC LIMIT 1
      )=1
    `).all({source:session.id,chat:chat.id,user:chat.user_id,request:delegation.requestId,
      results:JSON.stringify(results),task:batch?null:delegation.id,batch:batch?delegation.batchId:null}) as
    {task:string;result:string;target:string;native:string;project:string;agent:string;environment:string|null}[];
}

export function agentDocsAllowed(session: AgentSession, level: 'read' | 'write' | 'collaborate' | 'notify' = 'read', canUse:typeof userCanUseSessionTool & {isRetired?:typeof isRetiredEnvironment}=userCanUseSessionTool) {
  if (level === 'collaborate' && !session.project_id) {
    if (!channelRequestId(session)) return false;
  } else if (level !== 'read' && channelReportPending(session)) {
    if (level !== 'notify') return false;
    const chat = authorizedChannel(session);
    if (!chat || !activeChannelReport(chat.id,nativeConversationId(session))) return false;
  }
  const isRetired=canUse.isRetired??isRetiredEnvironment;
  return !isRetired(session.agent_environment_id) && agentDocsLiveStates.includes(session.status || '') &&
    agentDocsTabAccessible(session, level === 'read' ? 'read' : 'write', canUse);
}

const creationSource = new AsyncLocalStorage<{id: string; userId: string; projectId: string}>();

export function withAgentDocsCreation<T>(source: {id: string; userId: string; projectId: string}, create: () => Promise<T>) {
  return creationSource.run(source, create);
}

export function agentDocsParent(userId: string, projectId: string) {
  const source = creationSource.getStore();
  return source?.userId === userId && source.projectId === projectId ? source.id : undefined;
}

function signature(session: AgentSession) {
  return createHmac('sha256', installationSecret())
    .update(JSON.stringify([audience, session.id, session.created_by_user_id, session.project_id]))
    .digest('base64url');
}

export function verifyAgentDocsToken(session: AgentSession, token: string) {
  if (!/^[A-Za-z0-9_-]{43}$/.test(token) || !agentDocsAllowed(session)) return false;
  return timingSafeEqual(Buffer.from(signature(session)), Buffer.from(token));
}

// The platform user may read many conversations. An agent credential may
// retrieve the contents of only its own, including via streaming transports.
const ownHistoryReads = new Set([
  'GET /api/sessions/:id/conversation', 'GET /api/sessions/:id/conversation/brief',
  'GET /api/sessions/:id/agent-messages', 'GET /api/sessions/:id/completed-turn',
  'WS /api/sessions/:id/conversation/stream',
]);

export function agentHistoryAllowed(sourceId: string, endpoint: string, params: { id?: string; sessionId?: string }) {
  if (ownHistoryReads.has(endpoint)) return (params.id ?? params.sessionId) === sourceId;
  if (endpoint === 'GET /api/platform-ai/conversations/:id' || endpoint === 'GET /api/platform-ai/conversations/:id/events')
    return !!params.id && channelConversationForSession(sourceId)?.id === params.id;
  return true;
}

export function authenticatedPlatformTab<T extends AgentSession>(header: string | undefined, lookup: (id: string) => T | null | undefined): T | undefined {
  const match = /^Bearer ad1\.([\w-]{1,100})\.([\w-]{43})$/.exec(header || '');
  if (!match) return;
  const session = lookup(match[1]);
  if (session?.created_by_user_id && verifyAgentDocsToken(session, match[2])) return session;
}

export function agentDocsRecordGuidance(session: AgentSession) {
  const canRecord = agentDocsAllowed(session, 'write');
  if (!canRecord && !agentDocsAllowed(session)) return;
  // Both adapters refresh this block on follow-up turns, including after a resume.
  return [
    '<agents_record_guidance>',
    '- **回复** 默认在对话正文用 Markdown 直接回答。架构图、流程图、时序图等优先用独立的 `mermaid` 代码块展示，简述关键关系。用户未要求文件或网页时，不另建 .md 文件或 HTML 页面。用户指定格式时按要求交付。',
    ...(canRecord ? [recordGuidance(!deniedFeature(featureLimits(session.created_by_user_id!), ['feedback'], 'write'))] : []),
    '</agents_record_guidance>',
  ].join('\n');
}

export function agentDocsTabInstructions(session: AgentSession) {
  if (!agentDocsAllowed(session)) return;
  const identity = JSON.stringify({ source_tab_id: session.id, project_id: session.project_id })
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  const artifactDirectory = tabArtifactDirectory(session.id!, true);
  const guidance = agentDocsRecordGuidance(session);
  return [
    '<agents_tab_identity>',
    `Platform agent identity: ${identity}`,
    ...(guidance ? [guidance] : []),
    ...(session.project_id ? [
      '## 工作要求',
      '- **范围** 先查上下文和项目约定。明确任务直接做，复杂任务先复述目标和验收标准。发现更有价值的方向可说明收益，扩大范围由用户决定。',
      '- **澄清** 只问会改变交付的事项。独立问题合并，依赖问题按顺序问，说明影响和建议，继续可独立推进的工作。用户表达不清时，先给 8–12 个这个领域专家会用的专业词，再重述需求。',
      '- **交付** 查一手材料，完成关键检查。为影响决策或验收的结论提供证据，待验事项写明进展和缺项。',
      ...(session.parent_session_id ? ['- **协作** 你是子 agent，通过协作协议向父 agent 提问或请求批准。'] : []),
    ] : []),
    '## 平台操作',
    '- **身份** source_tab_id 指当前 agent，project_id 指当前项目。定时任务默认留在发消息的 agent，仅用户另指定时设置 target_session_id。渠道程序用 program.execution_project_id 指定执行项目。',
    ...(artifactDirectory ? [`- **产物** 需要交付文件时，保存到 ${JSON.stringify(artifactDirectory)}，在最终回复中使用文件的绝对路径链接。` + (session.project_id ? '项目源码和配置在项目目录修改。' : '')] : []),
    '- **工具** MCP 直接调用，反馈用独立 feedback。仅 history 和 scheduled_tasks 走 platform_api.invoke_tool。参数不明用 platform_api.describe_tool 查示例，按 fields、usage 纠错。备用见 agent-docs。',
    `- **历史** ${CONVERSATION_HISTORY_HINT} artifacts 列目录，artifact 读文件。`,
    '- **自主协作** 按任务和预算选择分工与模型。agents.meter 查用量、上下文和验收记录。memory.working / replace_working 管理笔记，memory.use 反馈采用、成效或纠正。',
    '</agents_tab_identity>',
  ].join('\n');
}

/** Call only for a platform-owned Agent launch. The credential stays in process configuration. */
export function agentDocsLaunch(session: AgentSession) {
  const instructions = agentDocsTabInstructions(session);
  if (!instructions) return;
  return {instructions,environment:agentDocsEnvironment(session)};
}

// A reserved ID has no database entry and therefore cannot authorize any tool.
// Only backend-owned identities may be passed here. Never return this to clients.
export function agentDocsEnvironment(session:AgentSession) {
  const ipv6Only = config.host.includes(':') && config.host !== '::';
  const host = ipv6Only ? '[::1]' : '127.0.0.1';
  return {
      AGENT_MANAGER_SKILLS_URL: `http://${host}:${config.port}/api/skills/tab`,
      AGENT_MANAGER_COLLABORATION_URL: `http://${host}:${config.port}${agentDocsApiPath}`,
      AGENT_MANAGER_COLLABORATION_SESSION: `ad1.${session.id}.${signature(session)}`,
      AGENT_MANAGER_MCP_URL: `http://${host}:${config.port}${agentDocsMcpPath}`,
  };
}

interface HandoffInput { targetId: string; userId: string; clientId: string; label: string }
const handoffInput = new AsyncLocalStorage<HandoffInput>();

/** Attribute platform-routed input without accepting sender identity in public request data. */
export function withAgentDocsHandoff<T>(input: HandoffInput, submit: () => Promise<T>) {
  return handoffInput.run(input, submit);
}

export function agentDocsHandoff(targetId: string, userId: string, clientId: unknown) {
  const current = handoffInput.getStore();
  return current?.targetId === targetId && current.userId === userId && current.clientId === clientId ? current : undefined;
}

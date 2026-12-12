import { AGENT_FEEDBACK_PROMPT } from './agent-feedback.js';
import { getDb } from '../db/index.js';
import { channelConversationForSession } from './platform-ai/channel-tabs.js';
import {tabArtifactDirectory} from './tab-storage.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { CONVERSATION_HISTORY_HINT } from '../shared/conversation-brief.js';
import { userCanUseSessionTool, userCanUseToolForProject } from '../auth.js';
import { isRetiredEnvironment } from './agents/environment-access.js';
import { userHasPermission } from './rbac.js';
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
const agentWorkGuidance = [
  '范围。先查上下文，明确任务直接做；复杂任务先复述目标和验收。发现更有价值的方向可说明收益，扩大范围由用户决定。',
  '澄清。只问会改变交付的事项。独立问题合并，依赖按顺序问，说明影响和推荐。继续独立工作。用户表达不清时，先给 8–12 个这个领域专家会用的专业词，再重述需求。',
  '交付。查相关一手材料，做范围内的关键检查。对影响决策或验收的结论给出证据，待验写明进展和缺项。',
  '沉淀。稳定事实写短记忆。重要做法可标准化和复验、做成 Skill 比保留为记忆更有收益时，更新同范围 Skill。完整覆盖且原读者可访问时归档冗余记忆。详见 references/knowledge.md。',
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

const preparingConversation = new Map<string, AgentSession>();

/** Permit the new runtime to initialize MCP before the replacement is committed. */
export async function withAgentDocsConversationPromotion<T>(source: AgentSession & {id:string}, prepare: () => Promise<T>) {
  preparingConversation.set(source.id, source);
  try { return await prepare(); }
  finally { preparingConversation.delete(source.id); }
}

export function agentDocsTabAccessible(session: AgentSession, level: 'read' | 'write' = 'read') {
  const userId = session.created_by_user_id;
  const source = level === 'read' && session.id ? preparingConversation.get(session.id) : undefined;
  const preparing = source && session.mode === 'terminal' && source.created_by_user_id === userId &&
    source.project_id === session.project_id && source.agent_environment_id === session.agent_environment_id &&
    source.agent_id === session.agent_id && nativeConversationId(source) === nativeConversationId(session) &&
    !!userId && userCanUseToolForProject(userId,session.project_id,'session',session.agent_id||session.cli_type||'claude');
  return !!(session.id && (session.project_id || channelConversationForSession(session.id)) && userId && (session.mode === 'session' || preparing) &&
    userHasPermission(userId, 'agent_api', level) &&
    userCanUseSessionTool(userId, session.id, session.agent_id || session.cli_type || 'claude', 'session',level));
}

export function channelReportPending(session: AgentSession) {
  return !session.project_id && !!session.id && !!getDb().prepare(`SELECT 1 FROM platform_ai_messages m
    JOIN platform_ai_conversations c ON c.id=m.conversation_id
    WHERE c.session_id=? AND m.status='native_pending' AND json_extract(m.reply_context,'$.report_id') IS NOT NULL LIMIT 1`).get(session.id);
}

export function agentDocsAllowed(session: AgentSession, level: 'read' | 'write' = 'read') {
  if (level === 'write' && channelReportPending(session)) return false;
  return !isRetiredEnvironment(session.agent_environment_id) && agentDocsLiveStates.includes(session.status || '') &&
    agentDocsTabAccessible(session, level);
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

export function authenticatedPlatformTab<T extends AgentSession>(header: string | undefined, lookup: (id: string) => T | null | undefined): T | undefined {
  const match = /^Bearer ad1\.([\w-]{1,100})\.([\w-]{43})$/.exec(header || '');
  if (!match) return;
  const session = lookup(match[1]);
  if (session?.created_by_user_id && verifyAgentDocsToken(session, match[2])) return session;
}

export function agentDocsTabInstructions(session: AgentSession) {
  if (!agentDocsAllowed(session)) return;
  const identity = JSON.stringify({ source_tab_id: session.id, project_id: session.project_id })
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  const artifactDirectory = tabArtifactDirectory(session.id!, true);
  return [
    '<octoally_tab_identity>',
    `Platform agent identity: ${identity}`,
    'Use source_tab_id for this agent and target_session_id when scheduling on it. Use project_id for this project; supply a project when an action requires one and project_id is empty.',
    ...(artifactDirectory ? [`Save files produced as user deliverables (images, PDFs and reports) in the agent artifact directory ${JSON.stringify(artifactDirectory)}. Link to the files in your final reply. Edit project source and configuration in the project directory.`] : []),
    'Use the matching MCP action. For feedback, history and scheduled_tasks use platform_api.invoke_tool; fetch an unfamiliar action with describe_tool. For fallback see agent-docs. Respect permission and validation errors.',
    'Before writing memory, search and update matches in place. Link authoritative sources and use private scope for personal facts. For memory_maintenance see references/knowledge.md. Use memory.defer if no safe merge. memory.purge needs an explicit request for a specific memory.',
    '工作规则按项目约定细化。',
    agentWorkGuidance,
    ...(session.parent_session_id
      ? ['You are a child Agent. Route questions and requests for approval to your parent agent through the collaboration protocol.']
      : []),
    CONVERSATION_HISTORY_HINT,
    ...(agentDocsAllowed(session, 'write') ? ['<octoally_feedback_guidance>', AGENT_FEEDBACK_PROMPT, '</octoally_feedback_guidance>'] : []),
    '</octoally_tab_identity>',
  ].join('\n');
}

/** Call only for a platform-owned Agent launch. The credential stays in process configuration. */
export function agentDocsLaunch(session: AgentSession) {
  const instructions = agentDocsTabInstructions(session);
  if (!instructions) return;
  const ipv6Only = config.host.includes(':') && config.host !== '::';
  const host = ipv6Only ? '[::1]' : '127.0.0.1';
  return {
    instructions,
    environment: {
      AGENT_MANAGER_SKILLS_URL: `http://${host}:${config.port}/api/skills/tab`,
      AGENT_MANAGER_COLLABORATION_URL: `http://${host}:${config.port}${agentDocsApiPath}`,
      AGENT_MANAGER_COLLABORATION_SESSION: `ad1.${session.id}.${signature(session)}`,
      AGENT_MANAGER_MCP_URL: `http://${host}:${config.port}${agentDocsMcpPath}`,
    },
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

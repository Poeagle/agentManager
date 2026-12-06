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
  'You are a child Agent. Use the platform agents MCP tool directly for collaboration.',
  'Complete and verify the assigned work within scope. Send one result with evidence and remaining issues using action=reply, intent=result, reply_to=message_id from the original task, text and a unique request_id.',
  'Route questions and approval requests to your parent. For urgent blockers use reply with intent=blocker and the original task ID. If there is no original task, use parent_tab_id from whoami to send a note. Report routine progress only when requested.',
  'Use agent-docs only if the needed MCP tool or action is unavailable.',
].join(' ');
export const CHILD_AGENT_INPUT_ERROR = '子 Agent 通过协作协议接收任务和回复，请在负责协调的 agent 沟通。';
const agentWorkGuidance = [
  '1. 讨论和设计时，找出用户真正想改善的结果，发现更有价值的目标就说明收益。执行时按已确认的范围推进，更大的改进机会顺带提一句。扩大范围由用户决定。',
  '2. 简单明确的任务直接做。复杂但明确的任务，用一句话复述目标和验收标准，然后推进。不同理解会改变交付结果时先澄清。',
  '3. 先查现有上下文。互不依赖且都需要用户拍板的问题一次列出，有依赖的按顺序问。说明问题会影响什么，有推荐就给出理由。能独立推进的工作继续做。',
  '4. 如果我表达不清，先给我 8–12 个这个领域专家会用的专业词，再用专业语言重写需求。',
  '5. 把任务做深。查阅直接相关的一手材料，选用合适的方法和工具，主动补做范围内的关键检查，明确什么证据能证明结果正确。',
  '6. 对影响决策或验收的结论给出对应、可核查的证据。待验事项写清已确认到哪一步、还缺什么。',
  '7. 成熟做法同时满足重要、可标准化并复验、做成 Skill 比保留为记忆更有收益时，主动整理。优先复用同作用域的 Skill 并验收。原用途完全覆盖、原读者仍能访问时，再归档原记忆。操作见 agent-docs 的 references/knowledge.md。',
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
    'When a platform request refers to this agent, use source_tab_id for the target agent, including target_session_id for a scheduled task on this agent.',
    ...(session.project_id ? ['Use project_id for the current project.'] : ['This agent has no default project. Specify a target project when the tool requires one.']),
    ...(artifactDirectory ? [`Save files produced as user deliverables (images, PDFs and reports) in the agent artifact directory ${JSON.stringify(artifactDirectory)}. Link to the files in your final reply. Edit project source and configuration in the project directory.`] : []),
    'For platform operations, call the matching MCP tool directly using its action schema. Use agent-docs only when the needed MCP tool or action is unavailable or the connection fails. Handle permission and validation errors as returned.',
    'Save stable, reusable project facts and explicit lasting corrections with memory. Search and read before writing, update matches in place, and use a private scope for user-only knowledge.',
    '收到 memory_maintenance 后，按 agent-docs 的 references/knowledge.md 检查同作用域的重复项。无可安全合并的条目时使用 memory.defer。只有用户明确要求永久删除指定记忆时才使用 memory.purge。',
    '以下是默认工作规则，按项目约定细化。',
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

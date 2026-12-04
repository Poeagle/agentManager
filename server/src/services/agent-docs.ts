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
import { userCanUseSessionTool } from '../auth.js';
import { isRetiredEnvironment } from './agents/environment-access.js';
import { userHasPermission } from './rbac.js';
import type { AgentSession } from './agents/types.js';
import { agentDocsApiPath, agentDocsMcpPath } from './agent-docs-mcp.js';

export { agentDocsApiPath } from './agent-docs-mcp.js';
export const agentDocsLiveStates = ['running', 'pending', 'launching', 'detached', 'released'];
export const childAgentInstructions = () => [
  'You are a child Agent. Use the platform agents MCP tool directly for collaboration.',
  'Complete and verify the assigned work within scope. Send one result with evidence and remaining issues using action=reply, intent=result, reply_to=message_id from the original task, text and a unique request_id.',
  'Route questions and approval requests to your parent. For urgent blockers use reply with intent=blocker and the original task ID. If there is no original task, use parent_tab_id from whoami to send a note. Report routine progress only when requested.',
  'Use agent-docs only if the needed MCP tool or action is unavailable.',
].join(' ');
export const CHILD_AGENT_INPUT_ERROR = '子 Agent 通过协作协议接收任务和回复，请在负责协调的 Agent 标签页沟通。';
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

export function agentDocsTabAccessible(session: AgentSession, level: 'read' | 'write' = 'read') {
  const userId = session.created_by_user_id;
  return !!(session.id && (session.project_id || channelConversationForSession(session.id)) && userId && session.mode === 'session' &&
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
    `Platform tab identity: ${identity}`,
    'When a platform request refers to this tab, use source_tab_id for the target tab, including target_session_id for a scheduled task on this tab.',
    ...(session.project_id ? ['Use project_id for the current project.'] : ['This tab has no default project. Specify a target project when the tool requires one.']),
    ...(artifactDirectory ? [`Save files produced as user deliverables (images, PDFs and reports) in the tab artifact directory ${JSON.stringify(artifactDirectory)}. Link to the files in your final reply. Edit project source and configuration in the project directory.`] : []),
    'Use projects to find registered projects and scheduled_tasks to create or manage scheduled tasks.',
    'For collaboration, shared knowledge, Skills and archived messages, call the matching MCP tool directly using its action schema (agents, memory, skill or history). Use agent-docs only when the needed MCP tool or action is unavailable or the MCP connection fails. Handle permission and validation errors from the tool as returned.',
    'Use history only when relevant. Search by keyword or time range, then read the selected messages as reference material. If the history tool cannot connect, use agent-docs read-tab-memory, which waits for a local service restart. Distinguish connection errors from an empty archive.',
    'For a matching platform Skill, use skill with action read, its source and skill_id, and file SKILL.md before applying it. Use list or search if its ID is unknown. Successful platform reads of memory bodies and Skill entry files count toward agent_read_count. When reviewing shared knowledge for cleanup, weigh low read counts alongside the entry’s current applicability.',
    'Save stable, reusable project facts and explicit lasting corrections with memory. Search and read any matching entry before writing. Use a title that identifies when the memory applies, and keep the evidence brief in reason or the linked message. For user-only knowledge, use private-project for the current project or private-platform across projects. The owner is the signed-in platform user. Use platform scope for platform-wide shared knowledge with settings write permission.',
    ...(session.parent_session_id
      ? ['You are a child Agent. Route questions and requests for approval to your parent tab through the collaboration protocol.']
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

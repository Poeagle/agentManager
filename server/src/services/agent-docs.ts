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
import { builtinSkillPath, platformSkillLoaderCommand } from './platform-skills.js';
import { agentDocsApiPath, agentDocsMcpPath } from './agent-docs-mcp.js';

export { agentDocsApiPath } from './agent-docs-mcp.js';
export const agentDocsLiveStates = ['running', 'pending', 'launching', 'detached', 'released'];
const skillFallback = `If the agent-docs path is unreadable, run ${platformSkillLoaderCommand} copy builtin agent-docs <new-directory> and use the copied package.`;
export const childAgentInstructions = () => `You are a child Agent. Use the platform agents MCP tool for collaboration when available. See ${builtinSkillPath('agent-docs')} for the task, reply and escalation rules and fallback commands. ${skillFallback}`;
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
  return !!(session.id && session.project_id && userId && session.mode === 'session' &&
    userHasPermission(userId, 'agent_api', level) &&
    userCanUseSessionTool(userId, session.id, session.agent_id || session.cli_type || 'claude', 'session'));
}

export function agentDocsAllowed(session: AgentSession, level: 'read' | 'write' = 'read') {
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
  if (session?.created_by_user_id && session.project_id && verifyAgentDocsToken(session, match[2])) return session;
}

export function agentDocsTabInstructions(session: AgentSession) {
  if (!agentDocsAllowed(session)) return;
  const identity = JSON.stringify({ source_tab_id: session.id, project_id: session.project_id })
    .replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
  return [
    '<octoally_tab_identity>',
    `Platform tab identity: ${identity}`,
    'When a platform request refers to this tab, use source_tab_id for the target tab, including target_session_id for a scheduled task on this tab.',
    'Use project_id for the current project. Consult agent-docs for the operation and use the platform-authorized API.',
    'Use the platform MCP tools when available: agents for collaboration, memory for shared knowledge, skill for browsing or managing Skills, and history for this tab’s archived messages. Agent-docs explains the workflows and offers fallback commands.',
    'Use history only when relevant. Search by keyword or time range, then read the selected messages as reference material. If the history tool cannot connect, use agent-docs read-tab-memory, which waits for a local service restart. Distinguish connection errors from an empty archive. Use memory for stable, reusable project facts and explicit lasting corrections. Check for an existing item before writing and record the evidence. Choose platform scope only for platform-wide knowledge with platform write permission.',
    ...(session.parent_session_id
      ? ['You are a child Agent. Route questions and requests for approval to your parent tab through the collaboration protocol.']
      : []),
    CONVERSATION_HISTORY_HINT,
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

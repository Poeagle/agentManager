import { keyInventory, uniqueKeyChoices } from './agents/api-keys.js';
import { z } from 'zod';
import { getDb } from '../db/index.js';
import { userCanUseToolForProject, userCanAccessSession } from '../auth.js';
import { automaticConversationContext } from '../shared/conversation-context.js';
import { parseBriefContext, prepareBriefPrefix, type BriefMessage } from '../shared/conversation-brief.js';
import { agentDescriptors, agentForSession, getAgent, type AgentContext } from './agents/index.js';
import { canUseEnvironment } from './agents/environment-access.js';
import { canHandoffSessionAccount } from './agents/session.js';
import { readArchiveSnapshot, writeArchiveSnapshot } from './archive-encryption.js';
import { readConversation } from './conversation-reader.js';
import { linkConversationInputs } from './conversation-input-links.js';
import { decorateConversationAttachments } from './conversation-attachments.js';
import type { Session } from './session-manager.js';

const id = z.string().trim().min(1).max(160);
export const engineTransferRequest = z.object({
  expected_native_id: z.string().min(1).max(2048),
  expected_agent_id: id,
  agent_id: id,
  environment_id: id,
  model_id: id,
  reasoning_effort: id.optional(),
  mode: z.enum(['full', 'brief', 'empty']),
}).strict();
export type EngineTransfer = z.infer<typeof engineTransferRequest>;

export function engineTargets(session: Session, userId: string, scope: 'other' | 'current' = 'other', inventory = keyInventory(), selected?: string) {
  const source = agentForSession(session);
  const current = scope === 'current';
  if ((current && !source.launch.supportsAccountTransfer) || !source.launch.transferEnvironments || session.mode !== 'session' || session.parent_session_id ||
      session.private_knowledge_state === 'isolated' || !canHandoffSessionAccount(session, userId) ||
      !userCanAccessSession(userId,session.id,'write')) return [];
  return agentDescriptors().flatMap(({id, label}) => {
    if (selected !== undefined && id !== selected) return [];
    const launch = getAgent(id).launch;
    if ((source.descriptor.id === id) !== current || !launch.transferEnvironments || !launch.validateCollaborationLaunch ||
        !launch.collaborationOptions || session.project_id && !userCanUseToolForProject(userId, session.project_id, 'session', id)) return [];
    // Include the current route during grouping so none of its aliases become switch targets.
    const allowed = launch.transferEnvironments(userId).filter(env => canUseEnvironment(id, env.id, userId));
    const active = current ? session.agent_environment_id : undefined;
    const environments = uniqueKeyChoices(allowed, inventory, active)
      .filter(env => env.id !== active)
      .map(({id, name, defaultModel}) => ({id, name, ...(current && defaultModel && {default_model:defaultModel})}));
    return environments.length ? [{id, label, environments}] : [];
  });
}

export function transferDestination(session: Session, transfer: EngineTransfer) {
  return {...session, agent_id: transfer.agent_id, cli_type: transfer.agent_id, agent: getAgent(transfer.agent_id).descriptor,
    agent_environment_id: transfer.environment_id, agent_session_host: 'managed' as const,
    native_session_id: null, codex_session_id: null, claude_session_id: null};
}

export function canTransferTo(session: Session, userId: string, target: EngineTransfer) {
  return canSelectTransferTarget(session, userId, target.agent_id, target.environment_id);
}

export function canSelectTransferTarget(session:Session,userId:string,agent:string,environment:string) {
  const scope = agentForSession(session).descriptor.id === agent ? 'current' : 'other';
  return engineTargets(session,userId,scope,undefined,agent).some(engine=>engine.id===agent &&
    engine.environments.some(env=>env.id===environment));
}

export function saveEngineHistory(sessionId: string, nativeId: string, history: string, source: string, mode: EngineTransfer['mode']) {
  getDb().prepare('INSERT INTO engine_transfers(session_id,native_id,source_label,mode,history_bytes,history) VALUES(?,?,?,?,?,?)')
    .run(sessionId, nativeId, source, mode, Buffer.byteLength(history), writeArchiveSnapshot(history, `engine-transfer:${nativeId}`));
}

export function engineTransferInfo(sessionId: string, nativeId: string) {
  return getDb().prepare('SELECT source_label,mode,history_bytes FROM engine_transfers WHERE session_id=? AND native_id=?')
    .get(sessionId,nativeId);
}

export function readEngineHistory(sessionId: string, nativeId: string) {
  const row = getDb().prepare('SELECT history FROM engine_transfers WHERE session_id=? AND native_id=?')
    .get(sessionId, nativeId) as {history: string} | undefined;
  return row && readArchiveSnapshot(row.history, `engine-transfer:${nativeId}`);
}

export function hasPendingEngineHistory(sessionId: string, nativeId: string, inherited = readEngineHistory(sessionId, nativeId)) {
  return inherited !== undefined && !getDb().prepare(
    'SELECT 1 FROM conversation_input_links WHERE session_id=? AND native_id=? LIMIT 1').get(sessionId, nativeId);
}

// A fresh managed session can have imported history before its first native message exists.
function inheritedMessages(history: string): BriefMessage[] {
  const prefix = parseBriefContext(history);
  const messages: BriefMessage[] = prefix ? [{id:'prior-brief',role:'user',text:history.slice(0,prefix.prefixLength),timestamp:null}] : [];
  for (const line of (prefix?.input ?? history).split('\n')) {
    if (!line) continue;
    const {role,text,phase,attachments} = JSON.parse(line);
    messages.push({id:`prior-${messages.length}`,role,text,phase,attachments,timestamp:null});
  }
  return messages;
}

export function pendingTransferBrief(sessionId: string, nativeId: string) {
  const history = readEngineHistory(sessionId, nativeId);
  if (!history || !hasPendingEngineHistory(sessionId, nativeId, history)) return [];
  return inheritedMessages(history);
}

export async function prepareEngineHistory(context: AgentContext, mode: EngineTransfer['mode']) {
  if (mode === 'empty') return '';
  const {session, projectPath, nativeId} = context;
  if (!session.id || !nativeId) throw Error('原会话尚未绑定');
  const sessionId = session.id;
  const inherited = readEngineHistory(sessionId, nativeId);
  const readPage = async ({before, limit}: {before?: string; limit: string}) => {
    const page = await readConversation({...session, cli_type: session.cli_type ?? null, project_path: projectPath,
      claude_session_id:session.claude_session_id ?? null, codex_session_id:session.codex_session_id ?? null},
      {before, limit: Number(limit), plainText: true, includeGeneratedImages: true });
    const messages = decorateConversationAttachments(sessionId, linkConversationInputs(sessionId, nativeId, page.messages));
    if (!page.available && !before && inherited !== undefined && hasPendingEngineHistory(sessionId, nativeId, inherited)) {
      return {...page,available:true,session_id:sessionId,native_id:nativeId,messages};
    }
    return {...page, session_id: sessionId, native_id: nativeId, messages};
  };
  if (mode === 'brief') return prepareBriefPrefix(sessionId, nativeId, 0, async query => {
    const page = await readPage(query);
    if (!inherited || page.has_more) return page;
    return {...page,messages:[...inheritedMessages(inherited), ...page.messages]};
  }, {allowEmpty:true});

  const pages: string[][] = [];
  const seen = new Set<string>();
  let before: string | undefined, generation: string | null | undefined;
  let bytes = Buffer.byteLength(inherited ?? '');
  for (let count = 0; count < 100; count++) {
    const page = await readPage({before, limit: '80'});
    if (!page.available || count && (page.reset || generation !== page.generation)) throw Error('历史读取不完整，请稍后重试');
    generation = page.generation;
    const records: string[] = [];
    for (const message of page.messages) {
      if (message.presentation === 'compaction_summary') continue;
      if (message.role === 'user' && automaticConversationContext(message.text)) continue;
      const tools = message.content_blocks?.filter(block => block.type === 'tool_use');
      const attachments = message.attachments?.map(({name, path, kind}) => ({name, path, kind}));
      if (!message.text && !tools?.length && !attachments?.length) continue;
      const record = JSON.stringify({role:message.role, text:message.text, phase:message.phase, tools, attachments}).replaceAll('<','\\u003c');
      bytes += Buffer.byteLength(record) + 1;
      if (bytes > 256 * 1024) throw Error('完整历史超过 256 KiB，请选择简要迁移或空白切换');
      records.push(record);
    }
    pages.push(records);
    if (!page.has_more) return [inherited, ...pages.reverse().flat()].filter(Boolean).join('\n');
    before = page.messages[0]?.id;
    if (!before || seen.has(before)) throw Error('历史分页不完整，原会话已保留');
    seen.add(before);
  }
  throw Error('历史页数过多，请选择简要迁移或空白切换');
}

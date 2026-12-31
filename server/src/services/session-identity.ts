import {agentForSession,agentDescriptors} from './agents/index.js';
import {basename} from 'path';

export type CliType = string;

export interface NativeConversationFields {
  cli_type?: CliType | null;
  agent_id?:string|null;native_session_id?:string|null;
  claude_session_id?: string | null;
  codex_session_id?: string | null;
}

export {NATIVE_SESSION_ID_RE} from './agents/native-identifiers.js';
export {explicitClaudeSessionId,selectClaudeSessionCandidate,type ClaudeLogCandidate} from './agents/claude/identity-parsing.js';
export {codexSessionIdFromOpenTargets,codexRolloutCandidateFromPrefix,selectCodexRolloutCandidate,type CodexRolloutCandidate} from './agents/codex/identity-parsing.js';

export function nativeConversationId(session: NativeConversationFields): string | null {
  return session.native_session_id??agentForSession(session).identity.read(session);
}

/** Identify only the real top-level CLI executable, not similarly named args. */
export function cliTypeFromArgv(args: string[]): CliType | null {
  const command = basename(args[0] || '').toLowerCase();
  return agentDescriptors().find(agent=>agentForSession({agent_id:agent.id}).identity.matchesProcess?.(args)??agent.id===command)?.id??null;
}

export function sessionReadBinding(tab:import('./agents/types.js').AgentSession) {
  return JSON.stringify([tab.id,tab.project_id,tab.created_by_user_id,tab.agent_id,tab.cli_type,
    tab.agent_environment_id,nativeConversationId(tab)]);
}

/** The published optimistic-concurrency token for an implicit account is always
 * "native". It is not the engine-specific ID used to look up that account. */
export function sessionBindingId(session: {agent_environment_id?: string | null}) {
  return session.agent_environment_id || 'native';
}

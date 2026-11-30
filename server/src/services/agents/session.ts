import { getDb } from '../../db/index.js';
import { platformSkillCatalog, platformSkillDirectories } from '../platform-skills.js';
import { agentContext, agentForSession } from './index.js';
import { canUseSessionEnvironment } from './environment-access.js';
import type { AgentSession, AgentContext, AgentRuntime } from './types.js';
import { knowledgeStartupContext, listKnowledge } from '../shared-knowledge.js';
export function sessionAgentContext(session: AgentSession, options: Partial<AgentContext> = {}): AgentContext {
    let projectPath = session.project_path ?? null;
    if (!projectPath && session.project_id)
        try {
            projectPath = (getDb().prepare('SELECT path FROM projects WHERE id=?').get(session.project_id) as {
                path: string;
            } | undefined)?.path ?? null;
        }
        catch { /* File-only adapter callers need no application database. */ }
    const actor=options.actorUserId||session.created_by_user_id||undefined;
    return agentContext(session, {
        projectPath,
        ...options,
        ...(actor?{environmentAccess:(environmentId:string)=>canUseSessionEnvironment({...session,agent_environment_id:environmentId},actor)}:{}),
    });
}
// Existing Codex threads may still have the startup instructions from before tab identity was injected.
async function platformSkillContext(session: AgentSession, tabInstructions: string, localEntries = false) {
    return `${await platformSkillCatalog(session.created_by_user_id!, localEntries, session.project_id)}\n\n${tabInstructions}`;
}

function knowledgeNotice(heading: string, data: unknown) {
    const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
    return `\n\n<octoally_knowledge>\n${heading}\n${json}\n</octoally_knowledge>`;
}

async function sharedMemory(projectId: string) {
    const data = await knowledgeStartupContext(projectId);
    return data.platform.length || data.project.length
      ? knowledgeNotice('Published shared memory for this tab. Project conventions refine platform defaults.', data) : '';
}

export async function sessionPlatformSkills(session: AgentSession, localEntries = false) {
    const { agentDocsTabInstructions } = await import('../agent-docs.js');
    const tabInstructions = agentDocsTabInstructions(session);
    if (tabInstructions) return platformSkillContext(session, tabInstructions + await sharedMemory(session.project_id!), localEntries);
}

export async function sessionPlatformTools(session: AgentSession): Promise<Partial<AgentContext>> {
    const launch = agentForSession(session).launch;
    if (!launch.supportsPlatformTools) return {};
    const docs = (await import('../agent-docs.js')).agentDocsLaunch(session);
    if (!docs) return {};
    const userId = session.created_by_user_id!;
    const nativeSkills = launch.platformSkillDiscovery === 'directories';
    const memory = await sharedMemory(session.project_id!);
    const sharedSkills = nativeSkills ? (await Promise.allSettled([
        listKnowledge({ scope: 'project', projectId: session.project_id! }, { kind: 'skill', limit: 8 }),
        listKnowledge({ scope: 'platform' }, { kind: 'skill', limit: 4 }),
    ])).flatMap(result => result.status === 'fulfilled' ? result.value : [])
        .map(({ scope, id, description }) => ({ scope, id, description: description.slice(0, 120) })) : [];
    const guide = sharedSkills.length ? knowledgeNotice('Shared Skills available via the skill MCP tool. Use read with item_id and scope.', sharedSkills) : '';
    return {
        platformToolEnvironment: docs.environment,
        platformToolInstructions: `${docs.instructions}${memory}${guide}`,
        ...(nativeSkills
            ? { platformSkillDirectories: await platformSkillDirectories(userId) }
            : { platformSkillInstructions: await platformSkillContext(session, `${docs.instructions}${memory}`) }),
    };
}

export function sessionAgentHost(session: AgentSession, adapter = agentForSession(session)): 'terminal' | 'managed' {
    return session.mode === 'terminal' ? 'terminal' : session.agent_session_host ?? adapter.descriptor.sessionHost;
}

export function presentAgentSession(session: AgentSession) {
    const adapter = agentForSession(session);
    const host = sessionAgentHost(session, adapter);
    const descriptor = adapter.descriptor;
    const onDemand = host === 'managed' && descriptor.terminal && adapter.launch.prepareTerminal;
    const agent = host === descriptor.sessionHost && !onDemand ? descriptor : {
        ...descriptor, sessionHost: host,
        ...(onDemand && descriptor.terminal ? { terminal: { ...descriptor.terminal, onDemand: true } } : {}),
    };
    return { agent, agent_id: agent.id, native_session_id: session.native_session_id ?? adapter.identity.read(session) };
}
export function sessionAccountLabels() {
    const labels = new Map<string, string | undefined>();
    // Callers authorize access to the session environment before reading its name.
    return (session: AgentSession): { agent_account_label?: string } => {
        try {
            const { descriptor, identity } = agentForSession(session);
            if (!identity.accountLabel) return {};
            if (session.mode === 'terminal' && !session.agent_environment_id && !(session.native_session_id ?? identity.read(session))) return {};
            const key = JSON.stringify([descriptor.id, session.agent_environment_id ?? null]);
            if (!labels.has(key)) labels.set(key, identity.accountLabel(session)?.trim() || undefined);
            const label = labels.get(key);
            return label ? { agent_account_label: label } : {};
        } catch {
            // A missing or outdated configuration leaves the account unknown.
            return {};
        }
    };
}

export async function readAgentRuntime(session: AgentSession, verifyProcess = false) { return agentForSession(session).runtime.read(sessionAgentContext(session, { verifyProcess })); }

export function canReplaceAgentConversation(runtime: AgentRuntime | null): boolean {
    return !!runtime && ['ready', 'idle', 'interrupted', 'failed'].includes(runtime.state);
}

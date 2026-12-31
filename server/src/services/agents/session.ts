import { workingMemory } from '../agent-working-memory.js';
import {claimPrivateKnowledgeTab} from '../shared-knowledge.js';
import {deniedFeature,featureLimits} from '../feature-permissions.js';
import { readArchiveSnapshot, snapshotIdentity, writeArchiveSnapshot } from '../archive-encryption.js';
import { channelConversationForSession, superAgentPrompt, privateKnowledgeAllowedForTab } from '../platform-ai/channel-tabs.js';
import { ensureSuperAgentWorkspace } from '../tab-storage.js';
import { getDb } from '../../db/index.js';
import { platformSkillCatalog, platformSkillDirectories } from '../platform-skills.js';
import { agentContext, agentForSession } from './index.js';
import { canUseSessionEnvironment } from './environment-access.js';
import { isAdmin,userCanUseSessionTool } from '../../auth.js';
import { userHasPermission } from '../rbac.js';
import type { AgentSession, AgentContext, AgentRuntime } from './types.js';
import { knowledgeStartupCatalog } from '../shared-knowledge.js';
import { MEMORY_TITLE_NOTICE, platformKnowledgeNotices, sessionContextParts } from '../../shared/conversation-context.js';
export function sessionWorkspacePath(session: AgentSession, requireChannelWorkspace = false): string | null {
    let projectPath = session.project_path ?? null;
    if (!projectPath && session.project_id)
        try {
            projectPath = (getDb().prepare('SELECT path FROM projects WHERE id=?').get(session.project_id) as {
                path: string;
            } | undefined)?.path ?? null;
        }
        catch { /* File-only adapter callers need no application database. */ }
    if (!projectPath && !session.project_id && session.id) {
        let channel;
        try { channel = channelConversationForSession(session.id); }
        catch { /* File-only adapter callers need no application database. */ }
        if (channel) {
            try { return ensureSuperAgentWorkspace(session.id); }
            catch {
                // Never let a managed engine fall back to a previous or default directory.
                if (requireChannelWorkspace) throw Error('渠道会话目录不可用');
            }
        }
    }
    return projectPath;
}

export function sessionAgentContext(session: AgentSession, options: Partial<AgentContext> = {}): AgentContext {
    const projectPath = sessionWorkspacePath(session, true);
    const actor=options.actorUserId||session.created_by_user_id||undefined;
    return agentContext(session, {
        projectPath,
        ...options,
        ...(actor?{environmentAccess:(environmentId:string)=>canUseSessionEnvironment({...session,agent_environment_id:environmentId},actor)}:{}),
    });
}
export function canHandoffSessionAccount(session: AgentSession,userId: string) {
    return !!session.id && session.created_by_user_id===userId && isAdmin(userId) &&
        userHasPermission(userId,'agent_api','write') &&
        userCanUseSessionTool(userId,session.id,agentForSession(session).descriptor.id,session.mode==='terminal'?'terminal':'session') &&
        canUseSessionEnvironment(session,userId);
}

type HandoffTarget = {id:string;label:string};
export function sessionHandoffTargets(context: AgentContext,visited: ReadonlySet<string>) {
    return (agentForSession(context.session).quota.handoffAccounts?.(context)??[]).filter(target=>!visited.has(target.id));
}

export async function trySessionHandoffTargets<T>(
    context: AgentContext,targets: ReadonlyArray<HandoffTarget>,visited: Set<string>,verifySource: ()=>Promise<void>,
    attempt: (target:HandoffTarget,stillEligible:()=>boolean)=>Promise<T|undefined>,
    onCheck?: (target:HandoffTarget)=>void,
): Promise<T|undefined> {
    const {quota}=agentForSession(context.session);
    for(const target of targets){
        await verifySource();
        if(visited.has(target.id))continue;
        const stillEligible=()=>quota.handoffAccounts?.(context).some(candidate=>candidate.id===target.id)??false;
        visited.add(target.id);
        if(!stillEligible())continue;
        onCheck?.(target);
        try{await quota.verifyHandoffAccount?.(context,target.id);}
        catch{continue;}
        await verifySource();
        if(!stillEligible())continue;
        const result=await attempt(target,stillEligible);
        if(result!==undefined)return result;
    }
}

async function platformSkillContext(session:AgentSession,tabInstructions:string,userId:string|undefined,canMaintain:boolean,localEntries=false) {
    const channelRole=channelRoleContext(session);
    const [skills,memory]=await Promise.all([
        platformSkillCatalog(session.created_by_user_id!,localEntries,session.project_id,
            {allowed:!!userId,tabId:session.id},agentForSession(session).launch.mcpOnlySkills),
        !channelRole||userId ? knowledgeMemoryContext(session.project_id,userId,session.id,canMaintain) : '',
    ]);
    return [skills,tabInstructions,...(channelRole?[channelRole]:[])].join('\n\n')+memory;
}

function knowledgeNotice(heading: string, data: unknown) {
    const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
    return `\n\n<agents_knowledge>\n${heading}\n${json}\n</agents_knowledge>`;
}

export async function knowledgeMemoryContext(projectId?: string | null, userId?: string, tabId?: string, canMaintainProject = false) {
    const { titlesByScope, preferences, projectMaintenance, truncated, unavailable } = await knowledgeStartupCatalog(projectId ?? undefined, userId, tabId);
    const saved=userId && tabId && !deniedFeature(featureLimits(userId),['knowledge'],'read')
      ? workingMemory(tabId,userId,projectId) : undefined;
    const working=saved?.notes && claimPrivateKnowledgeTab(tabId!,userId!) ? saved : undefined;
    const hasProfile = Object.keys(preferences).length > 0;
    return knowledgeNotice([
        MEMORY_TITLE_NOTICE,
        ...(unavailable ? ['部分记忆暂不可用，请按需重试。'] : []),
        ...(truncated ? ['目录已节选，更多记忆请按主题搜索。'] : []),
        '按需用 memory.search(scope, query, read_match=true) 查标题或关键词。缺正文时用 memory.read，带 scope、item_id 和返回的 owner_id。',
        ...(hasProfile ? ['preferences 是本人偏好摘要，按当前任务情境选择适用项，仅作默认参考。以当前要求为准，项目偏好优先，冲突时按 scope 和 id 读取最新版。'] : []),
        ...(canMaintainProject && projectMaintenance ? [
            `当前项目有 ${projectMaintenance.active_count} 条有效记忆，已达到整理阈值 ${projectMaintenance.threshold} 条。常规维护由梦境处理。手动整理后没有可安全合并的条目时，可用 memory.defer，scope 为 project，threshold 为 ${projectMaintenance.threshold}。`,
        ] : []),
        ...(working ? ['working 是本项目内的工作笔记。以当前用户要求为准，按引用核验，版本冲突先重读。'] : []),
    ].join('\n'), {...titlesByScope,...(hasProfile && {preferences}),...(working && {working})});
}

export function saveManagedKnowledgeContext(context: AgentContext, nativeId: string) {
    const { session, platformToolInstructions } = context;
    if (!session.id || !platformToolInstructions || agentForSession(session).launch.platformSkillDiscovery !== 'directories') return;
    const notice = platformKnowledgeNotices(platformToolInstructions);
    if (!notice) return;
    const prefix = managedPlatformPrefix(session.id, nativeId, platformToolInstructions);
    getDb().prepare(`
      INSERT INTO managed_knowledge_context (session_id, native_id, notice, platform_prefix) VALUES (?, ?, ?, ?)
      ON CONFLICT (session_id) DO UPDATE SET native_id = excluded.native_id, notice = excluded.notice,
        platform_prefix = excluded.platform_prefix
    `).run(session.id, nativeId, writeArchiveSnapshot(notice, snapshotIdentity(session.id, nativeId, 'notice')),
      prefix === undefined ? null : writeArchiveSnapshot(prefix, snapshotIdentity(session.id, nativeId, 'prefix')));
}

/** Legacy bindings already have the last public launch catalog. Preserve it when sealing their prefix. */
export function managedPlatformPrefix(sessionId: string | undefined, nativeId: string, current: string | undefined) {
    if (!sessionId || current === undefined) return current;
    const row = getDb().prepare('SELECT notice, platform_prefix FROM managed_knowledge_context WHERE session_id = ? AND native_id = ?')
      .get(sessionId, nativeId) as { notice: string; platform_prefix: string | null } | undefined;
    if (!row) return current;
    if (row.platform_prefix !== null) return readArchiveSnapshot(row.platform_prefix, snapshotIdentity(sessionId, nativeId, 'prefix'));
    const identity = sessionContextParts(current).find(part => part.context.kind === 'tab_identity')?.text;
    return [identity, readArchiveSnapshot(row.notice, snapshotIdentity(sessionId, nativeId, 'notice'))].filter(Boolean).join('\n\n');
}

export function managedKnowledgeContext(sessionId: string, nativeId: string | null, includePrefix = false) {
    if (!nativeId) return;
    const row = getDb().prepare('SELECT notice, CASE WHEN ? THEN platform_prefix END AS prefix FROM managed_knowledge_context WHERE session_id = ? AND native_id = ?')
      .get(Number(includePrefix), sessionId, nativeId) as { notice: string; prefix: string | null } | undefined;
    if (!row) return;
    const text = readArchiveSnapshot(row.notice, snapshotIdentity(sessionId, nativeId, 'notice'));
    const prefix = row.prefix && readArchiveSnapshot(row.prefix, snapshotIdentity(sessionId, nativeId, 'prefix'));
    return { id: `shared-knowledge:${nativeId}`, role: 'user' as const, text, timestamp: null,
      startup: prefix ? { id: `platform-prefix:${nativeId}`, role: 'user' as const, text: prefix, timestamp: null, sequence: -1 } : undefined };
}

export function channelRoleContext(session: AgentSession) {
    const channel = !session.project_id && session.id ? channelConversationForSession(session.id) : undefined;
    const role = channel ? superAgentPrompt(channel) : undefined;
    if (!channel || !role) return '';
    return `<agents_channel_role>\n${role.replace(/<\/?(?:agents|octoally)_[a-z_]+>/gi, '')}\n</agents_channel_role>`;
}

export async function sessionPlatformSkills(session: AgentSession, localEntries = false) {
    const { agentDocsAllowed, agentDocsTabInstructions } = await import('../agent-docs.js');
    const tabInstructions = agentDocsTabInstructions(session);
    if (tabInstructions) {
        const userId = privateKnowledgeAllowedForTab(session) ? session.created_by_user_id ?? undefined : undefined;
        return platformSkillContext(session,tabInstructions,userId,!!session.project_id && agentDocsAllowed(session,'write'),localEntries);
    }
}

export async function sessionPlatformTools(session: AgentSession, catalog: boolean | ((instructions: string) => boolean) = true): Promise<Partial<AgentContext>> {
    const launch = agentForSession(session).launch;
    if (!launch.supportsPlatformTools) return {};
    const { agentDocsAllowed, agentDocsLaunch } = await import('../agent-docs.js');
    const docs = agentDocsLaunch(session);
    if (!docs) return {};
    const includeCatalog = typeof catalog === 'function' ? catalog(docs.instructions) : catalog;
    const userId = session.created_by_user_id!;
    const nativeSkills = launch.platformSkillDiscovery === 'directories';
    const privateUserId = privateKnowledgeAllowedForTab(session) ? userId : undefined;
    const [paths, instructions] = await Promise.all([
        nativeSkills ? platformSkillDirectories(userId, { allowed: !!privateUserId, tabId: session.id }) : undefined,
        includeCatalog ? platformSkillContext(session,docs.instructions,privateUserId,!!session.project_id && agentDocsAllowed(session,'write')) : undefined,
    ]);
    const directories = paths ? { platformSkillDirectories: paths } : {};
    if (!includeCatalog) return { platformToolEnvironment: docs.environment, ...directories };
    return {
        platformToolEnvironment: docs.environment,
        ...(nativeSkills
            ? { ...directories, platformToolInstructions: instructions }
            : { platformSkillInstructions: instructions }),
    };
}

export function sessionAgentHost(session: AgentSession, adapter = agentForSession(session)): 'terminal' | 'managed' {
    return session.agent_session_host ?? (session.mode === 'terminal' ? 'terminal' : adapter.descriptor.sessionHost);
}

export function presentAgentSession(session: AgentSession) {
    const adapter = agentForSession(session);
    const host = sessionAgentHost(session, adapter);
    const descriptor = adapter.descriptor;
    const agent = host === descriptor.sessionHost ? descriptor : {...descriptor,sessionHost:host};
    return { agent, agent_id: agent.id, native_session_id: session.native_session_id ?? adapter.identity.read(session),
        ...(adapter.launch.canRecoverOnOpen?.(session) ? { can_recover_on_open: true } : {}) };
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

export function canReplaceAgentConversation(runtime: Pick<AgentRuntime,'state'> | null): boolean {
    return !!runtime && ['ready', 'idle', 'interrupted', 'failed'].includes(runtime.state);
}

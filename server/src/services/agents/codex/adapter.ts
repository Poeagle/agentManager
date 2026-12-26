import {mkdirSync,lstatSync,chmodSync,writeFileSync} from 'fs';
import {createHash} from 'crypto';
import {join,dirname} from 'path';
import {tmpdir} from 'os';
import {config} from '../../../config.js';
import {AgentSubmissionError} from '../submission.js';
import {providerRemoved} from '../management-store.js';
import {assertSessionEnvironment,engineForEnvironment,getCodexEnvironment,sessionEnvironmentId,visibleCodexEnvironments} from './environments.js';
import {canControlEnvironment,canUseSessionEnvironment} from '../environment-access.js';
import {runInCodexEngine,inCodexThread,engineForThread,currentCodexEngine} from './engine-context.js';
import {retryableConversationError} from '../../conversation-error.js';
import { unlinkSync } from 'fs';
import { codexBindingFile, purgeCodexHistory } from './identity.js';
import { discoverCodexTerminal } from './terminal.js';
import { ingestAllCodexSessionBindings, recoverLegacyCodexBindings } from './binding.js';
import { extractCodexPromptContext } from './prompt-context.js';
import { decodeCodexText } from './text.js';
import { codexContextSample, parseCodexMessage, codexRecordLimitWithCompaction, codexQuestionCall,codexTurnBoundary,codexHistoryReplacementIndexes } from './history.js';
import { getTracker } from '../../session-state.js';
import { codexStartupConflict, readCodexRuntime, unchangedCodexExecution } from './runtime.js';
import { liveCodexState, subscribeCodexRuntimeSignals } from './runtime-signals.js';
import { shellSingleQuote } from '../shell.js';
import { codexCommand, codexPermissions, codexInstructions } from './commands.js';
import { capabilities, requireNative, type AgentAdapter, type AgentContext, type AgentSession, type AgentLaunchPlan } from '../types.js';
import {ensureCodexTerminalBridge} from './terminal-bridge.js';
import {codexCollaborationOptions,validateCodexCollaborationLaunch} from './collaboration.js';
import {codexManagement} from './management.js';
import {codexSessionFacts} from './session-facts.js';
import {codexHandoffAccounts,codexSubscriptionHandoffReason,verifyCodexHandoffAccount} from './account-status.js';
import {codexNativeChildren} from './native-children.js';
import {AccountConnectionError} from './account-transport.js';
import {applyManagedCommandDefaults} from '../management-store.js';
import {getDb} from '../../../db/index.js';
function managedRecoveryBinding(session: AgentSession, threadId: string): AgentSession | null {
    if (!session.id || session.agent_session_host !== 'managed') return null;
    const current = getDb().prepare('SELECT * FROM sessions WHERE id=?').get(session.id) as AgentSession | undefined;
    if (!current || current.agent_session_host !== 'managed' ||
        !['running','detached'].includes(current.status ?? '') ||
        (current.native_session_id ?? current.codex_session_id) !== threadId ||
        (current.agent_id ?? current.cli_type) !== 'codex' ||
        (current.agent_environment_id ?? null) !== (session.agent_environment_id ?? null) ||
        (current.created_by_user_id ?? null) !== (session.created_by_user_id ?? null) ||
        (current.project_id ?? null) !== (session.project_id ?? null) ||
        (current.created_by_user_id && !canUseSessionEnvironment(current, current.created_by_user_id))) return null;
    return current;
}

async function warmFresh(context: AgentContext,reason:'active'|'input'|'settings'|'switch'){
    const {actorUserId,projectPath,session,nativeId}=context;
    if(!nativeId||!projectPath||!actorUserId||session.created_by_user_id!==actorUserId||
       session.agent_session_host!=='managed'||session.mode!=='session'||session.parent_session_id||
       session.private_knowledge_state==='isolated')return;
    await inCodexThread(nativeId,async()=>{
        const [{isAdmin,userCanUseSessionTool},{userHasPermission},{agentDocsLaunch},{warmFreshCodexConversation},
            {forgetFreshCodexConversation},{sessionWorkspacePath}]=await Promise.all([
            import('../../../auth.js'),import('../../rbac.js'),import('../../agent-docs.js'),import('./actions.js'),
            import('./fresh-reservation.js'),import('../session.js')]);
        const current=()=>{
            const binding=managedRecoveryBinding(session,nativeId);
            if(binding?.mode==='session'&&binding.id&&!binding.parent_session_id&&binding.private_knowledge_state!=='isolated'&&
                isAdmin(actorUserId)&&userHasPermission(actorUserId,'agent_api','write')&&
                userCanUseSessionTool(actorUserId,binding.id,'codex','session','write')&&
                canControlEnvironment(sessionEnvironmentId(binding),actorUserId)&&sessionWorkspacePath(binding)===projectPath)return binding;
        };
        const binding=current();
        if(!binding)return;
        if(reason==='settings')forgetFreshCodexConversation(nativeId);
        const tools=agentDocsLaunch(binding)?.environment;
        if(tools)await warmFreshCodexConversation(nativeId,projectPath,tools,()=>!!current(),reason!=='input');
    });
}

export const codexAdapter: AgentAdapter = {
    nativeChildren: codexNativeChildren,
    descriptor: { environmentSelector: 'account', launchCommand: 'codex --dangerously-bypass-approvals-and-sandbox', terminal: { composer: true, repaintOnResize: true }, sessionHost: 'terminal', id: 'codex', label: 'Codex', presentation: { icon: 'codex', order: 20, color: '#60a5fa' }, capabilities: capabilities(['history', 'runtime', 'input', 'cancelQueuedInput', 'stream', 'controls', 'serviceTier', 'model', 'effort', 'compact', 'newConversation', 'reload', 'interrupt', 'stopTurn', 'questions', 'usage', 'statistics', 'retry', 'launch', 'resume', 'attachments', 'quota', 'nativeChildren']) },
    identity: { read: session => session.codex_session_id ?? null,
        providerRemoved(session) {
            const id = sessionEnvironmentId(session);
            return id.startsWith('provider:') && providerRemoved('codex', id.slice('provider:'.length));
        },
        accountLabel: session => getCodexEnvironment(sessionEnvironmentId(session)).name,
        legacyField: 'codex_session_id', purgeHistory: purgeCodexHistory, purge: context => { if (context.session.id)
            try {
                unlinkSync(codexBindingFile(context.session.id));
            }
            catch { } }, discoverTerminal: discoverCodexTerminal, recover: ingestAllCodexSessionBindings, recoverInBackground: recoverLegacyCodexBindings },
    history: { file: { turns: extractCodexPromptContext, relevant: line => /"type"\s*:\s*"(?:user_message|agent_message|task_complete|message|compacted)"/.test(line), locate: async context => context.nativeId?(await import('./account-files.js')).environmentRollout(context):null, decode: decodeCodexText, project: parseCodexMessage, contextSample: codexContextSample, replacementHistory: codexHistoryReplacementIndexes, recordLimit: codexRecordLimitWithCompaction, questionCall: codexQuestionCall,turnBoundary:codexTurnBoundary }, read: async () => null },
    runtime: { subscribe: (context, changed) => subscribeCodexRuntimeSignals(id => { if (id === context.nativeId)
            changed(); }), read: async (context) => {
            const tracker=context.session.id?getTracker(context.session.id)?.state:undefined;
            if(tracker?.processState==='waiting_for_input'&&codexStartupConflict(tracker.choices))return {source:'codex_terminal',session_id:context.nativeId,state:'waiting_for_input',last_activity_at:new Date(tracker.lastActivity).toISOString(),observed_at:new Date().toISOString(),reason:'Codex 启动配置与后台服务冲突，请在原始终端选择不使用 daemon；平台不会自动重启共享服务'};
            // The active subscription already overrides transcript state. Never infer a live
            // process from old files, or reuse this shortcut after the subscription detaches.
            if (context.executionOnly && context.nativeId) {
                const state=liveCodexState(context.nativeId);
                if (state && state!=='unknown' && (state!=='idle' || context.runningOnly)) return {
                    source:'codex_stream',state,session_id:context.nativeId,last_activity_at:null,
                    observed_at:new Date().toISOString(),reason:'依据 Codex 实时执行事件',
                };
                const unchanged=await unchangedCodexExecution(context.nativeId,sessionEnvironmentId(context.session));
                if(unchanged)return unchanged;
            }
            const runtime = context.nativeId?await inCodexThread(requireNative(context),()=>readCodexRuntime(context.nativeId,{executionOnly:context.executionOnly})):await readCodexRuntime(null);
            if (context.verifyProcess && context.session.id && runtime.source === 'codex_rollout' && ['running', 'waiting_for_input'].includes(runtime.state) && await (await import('../../session-manager.js')).getLiveWorkAgent(context.session.id) !== 'codex')
                return { ...runtime, state: 'unknown', reason: '原生记录尚未结束，但未确认到对应 Codex 进程' };
            return runtime;
        } },
    controls: {
        confirmed: (_context,value,data) => data.loaded&&data.model===value.model&&data.effort===value.effort&&(!value.provider||value.provider===data.provider)&&(value.service_tier===undefined||value.service_tier===(data.service_tier||'default')),
        read: async (context) => inCodexThread(requireNative(context),async()=>(await import('./controls.js')).readConversationControls(requireNative(context), !!context.sharedAccess, context.force, context.actorUserId||context.session.created_by_user_id||undefined,context.projectPath)),
        validate: async (context, value, options) => inCodexThread(requireNative(context),async()=>{
            const controls=await import('./controls.js');
            return controls.validateModelPreference(value,{currentEngineOnly:true,forFresh:options?.forFresh});
        }),
        apply: async (context, value) => {
            const result=await inCodexThread(requireNative(context),async()=>(await import('./controls.js')).applyCodexModelSettings(requireNative(context), value));
            void warmFresh(context,'settings').catch(()=>{});
            return result;
        },
    },
    telemetry: { read: async (context) => inCodexThread(requireNative(context),async()=> (await import('./controls.js')).readConversationTelemetry(requireNative(context))),contextBreakdown:async context=>inCodexThread(requireNative(context),async()=>(await import('./context-breakdown.js')).readCodexContextBreakdown(context)) },
    statistics: {
        usageEngines: visibleCodexEnvironments,
        estimateQuotaShare: async (id,bounds,usd,segment) =>
            (await import('./usage-reports.js')).estimateDailyQuotaShare(id,bounds,usd,segment),
        facts: codexSessionFacts,
        read: async (context, path) => {
            const environment=context.session.agent_environment_id;
            const {codexApiPricing}=await import('./statistics-cost.js');
            const authMode=environment==='native'?(await import('./engine-balance.js')).cachedEngineBalance('native').auth_mode:null;
            const apiMode=environment?.startsWith('provider:')||authMode==='api';
            return (await import('./statistics.js')).readConversationStatistics(path,!apiMode,codexApiPricing(environment,authMode)??undefined);
        },
        readProgress: async (context,path) => {
            const environment=context.session.agent_environment_id;
            const {codexApiPricing}=await import('./statistics-cost.js');
            const authMode=environment==='native'?(await import('./engine-balance.js')).cachedEngineBalance('native').auth_mode:null;
            const apiMode=environment?.startsWith('provider:')||authMode==='api';
            return (await import('./statistics.js')).readConversationProgress(path,!apiMode,codexApiPricing(environment,authMode)??undefined);
        },
    },
    quota: {
        read: async (force) => (await import('./quota.js')).readCodexWeeklyQuota({ force }),
        handoffReason: codexSubscriptionHandoffReason,
        handoffAccounts: codexHandoffAccounts,
        verifyHandoffAccount: verifyCodexHandoffAccount,
    },
    retry: { retryable:retryableConversationError,inspect: async (id) => inCodexThread(id,async()=>(await import('./retry.js')).inspectCodexRetry(id)), start: async (id, failed, client) => inCodexThread(id,async()=>(await import('./retry.js')).startRetryTurn(id, failed, client)) },
    input: {
        supportsClientIdentity: true,
        supportsFollowUp: true,
        supportsImmediate: true,
        hasQueuedFollowUp: async context => inCodexThread(requireNative(context),async()=>
            (await import('./queue.js')).hasCodexQueuedFollowUp(requireNative(context))),
        cancelQueued: async(context,clientId)=>inCodexThread(requireNative(context),async()=>(await import('./queue.js')).cancelCodexQueuedInput(requireNative(context),clientId)),
        submit: async (context, text, clientId, attachments, options) => {
            assertSessionEnvironment(context.session,context.actorUserId);
            const stream = await import('./stream.js');
            const { sessionPlatformSkills, channelRoleContext } = await import('../session.js');
            const { agentDocsLaunch, agentDocsRecordGuidance } = await import('../../agent-docs.js');
            const manager = await import('../../session-manager.js');
            const threadId = requireNative(context);
            const session = context.session;
            const confirmReconnect = () => {
                if (!session.id) return;
                const current = manager.getSession(session.id);
                if (!current || (current.native_session_id ?? current.codex_session_id) !== threadId ||
                    current.agent_environment_id !== session.agent_environment_id ||
                    current.agent_session_host !== session.agent_session_host ||
                    current.created_by_user_id !== session.created_by_user_id ||
                    current.project_id !== session.project_id ||
                    !['running', 'detached', 'released'].includes(current.status)) {
                    throw new AgentSubmissionError('会话或账号已变化，消息尚未发送，请重新检查后发送', 'rejected');
                }
                assertSessionEnvironment(current, context.actorUserId);
            };
            const managed = session.agent_session_host === 'managed';
            const workspace = managed && !session.project_id ? context.projectPath : undefined;
            const submit = () => inCodexThread(threadId, async () => {
                const observing = session.id && (await import('../host.js')).isManagedAgentActive(session.id);
                const instructions = managed && observing
                    ? { load: () => sessionPlatformSkills(session), recordGuidance: agentDocsRecordGuidance(session), channelRole: channelRoleContext(session) || undefined }
                    : await sessionPlatformSkills(session);
                return stream.submitStreamingCodexInput(threadId, text, clientId, attachments, confirmReconnect,
                    options?.afterCurrentTurn, options?.immediate, instructions,
                    managed ? () => {
                        const current = managedRecoveryBinding(session, threadId);
                        return current ? {toolEnvironment:agentDocsLaunch(current)?.environment} : null;
                    } : undefined, (await import('../../program-results.js')).programTurnNotice(context),workspace);
            });
            let result = managed || session.agent_environment_id || process.env.AGENTMANAGER_CODEX_STREAM_SOCKET ? await submit() : false;
            if (!result && !managed && !options?.afterCurrentTurn && session.id && await manager.ensureCodexConversationStreaming(session.id))
                result = await submit();
            if(result===true)void warmFresh(context,'input').catch(()=>{});
            return result;
        },
        afterTerminalSubmit: async (context) => { if (context.session.id)
            await (await import('./streaming-upgrade.js')).scheduleCodexStreamingUpgrade(context.session.id); },
    },
    stream: { enable: async (context) => !!context.session.id && await (await import('./streaming-upgrade.js')).scheduleCodexStreamingUpgrade(context.session.id), shutdown: async () => { (await import('./streaming-upgrade.js')).stopCodexStreamingUpgrades(); await (await import('./fresh-reservation.js')).closeFreshCodexConversations(); }, observe: (context, emit, onFailure) => {
            let stopped = false, stop: ({
                (): void;
                respond(id: string, answer: unknown): unknown;
            }) | undefined;
            const {session}=context;
            const threadId=requireNative(context);
            void inCodexThread(threadId,async()=>{
                const [module,{agentDocsLaunch}]=await Promise.all([import('./stream.js'),import('../../agent-docs.js')]);
                const recoverManagedThread=()=>{
                    const current = context.hasConversationSubscriber?.() ? managedRecoveryBinding(session, threadId) : null;
                    return current ? {toolEnvironment:agentDocsLaunch(current)?.environment} : null;
                };
                if(!stopped)stop=module.observeCodexConversation(threadId,emit,onFailure,{incremental:true,recoverManagedThread});
            }).catch(()=>{if(!stopped)emit({type:'unavailable',reason:'对应模型服务的实时引擎暂不可用',reconnect:true,retrying:false});});
            return Object.assign(() => {
                stopped = true;
                stop?.();
                void import('./fresh-reservation.js').then(module=>module.forgetFreshCodexConversation(threadId));
            }, { respond: (id: string, answer: unknown) => { if (!stop)
                    throw Error('实时连接尚未就绪'); return stop.respond(id, answer); } });
        } },
    lifecycle: {
        supportsFreshModel: true,
        warmFresh,
        promoteTerminalConversation: async context => {
            const {session}=context;
            const {transferCodexEnvironment}=await import('./environment-transfer.js');
            return transferCodexEnvironment(session.id!,session.created_by_user_id!,sessionEnvironmentId(session),undefined,requireNative(context),{promoteTerminal:true});
        },
        bind: async (context, nativeId) => { if (context.session.id)
            (await import('./identity.js')).persistCodexBinding(context.session.id, nativeId); },
        preflight: async (context) => {
            const {prepareCodexReload}=await import('./version.js');
            const prepare=()=>prepareCodexReload(!!context.sharedAccess&&!!currentCodexEngine().socket,canManageCodexSession(context.session));
            if (context.nativeId) return inCodexThread(context.nativeId,prepare);
            if (context.session.agent_environment_id) return runInCodexEngine(await engineForEnvironment(context.session.agent_environment_id),prepare);
            return prepare();
        },
        compact: async (context) => inCodexThread(requireNative(context),async()=>(await import('./actions.js')).compactCodexConversation(requireNative(context))),
        prepareFresh: async (context, preference) => {
            if (context.projectMoveBrief !== undefined && context.session.agent_environment_id) {
                const target = getCodexEnvironment(context.session.agent_environment_id);
                if (target.kind === 'account') {
                    const {environmentConnection} = await import('./environments.js');
                    await (await import('./account-transport.js')).checkAccountProject(environmentConnection(target),context.projectPath!);
                }
            }
            return inCodexThread(requireNative(context),async()=>(await import('./actions.js')).prepareFreshCodexConversation(
                requireNative(context),context.projectPath!,preference,undefined,context.platformToolEnvironment,
                context.platformSkillInstructions,context.projectMoveBrief));
        },
        prepareFreshInEnvironment: async (context, environmentId, preference) => {
            const environments=await import('./environments.js');
            const target=environments.getCodexEnvironment(environmentId);
            if(target.kind==='account')await (await import('./account-transport.js')).checkAccountProject(environments.environmentConnection(target),context.projectPath!);
            const engine=await environments.engineForEnvironment(environmentId);
            return inCodexThread(requireNative(context),async()=>(await import('./actions.js')).prepareFreshCodexConversation(requireNative(context),context.projectPath!,preference,engine,context.platformToolEnvironment,context.platformSkillInstructions));
        },
        discardFresh: async context => inCodexThread(requireNative(context),async()=>{await (await import('./stream.js')).withCodexConnection(request=>request('thread/archive',{threadId:requireNative(context)}));}),
        stopTurn: async (context, turnId) => inCodexThread(requireNative(context),async()=>{if(!currentCodexEngine().socket)throw Object.assign(Error('此会话未连接支持停止的原生服务'),{statusCode:409});return (await import('./stream.js')).stopStreamingCodexTurn(requireNative(context),turnId);}),
        release: async (context) => inCodexThread(requireNative(context),async()=>(await import('./actions.js')).releaseCodexConversation(requireNative(context))),
        interrupt: async (context) => { if (context.nativeId && (context.session.agent_session_host==='managed'||context.session.agent_environment_id||process.env.AGENTMANAGER_CODEX_STREAM_SOCKET))
            await inCodexThread(context.nativeId,async()=>(await import('./stream.js')).interruptStreamingCodexThread(context.nativeId!)); },
    },
    launch: { knowledgeDelivery:'idle', supportsPlatformTools:true, platformSkillDiscovery:'catalog', collaborationEnvironmentId:sessionEnvironmentId, collaborationOptions:codexCollaborationOptions, validateCollaborationLaunch:validateCodexCollaborationLaunch, supportsInitialClientId:true, managedAvailable:canManageCodexSession,
        transferEnvironments: user => visibleCodexEnvironments(user, true).filter(env => env.enabled && env.can_control),
        canRecoverOnOpen: session => (session.status === 'completed' || session.status === 'failed') &&
            session.mode === 'terminal' && sessionEnvironmentId(session) !== 'native' &&
            !!(session.native_session_id ?? session.codex_session_id),
        prepareTerminal:prepareCodexTerminal, prepare: async (context, task, resume, initialClientId) => {
            assertSessionEnvironment(context.session);
            const owner=context.session.created_by_user_id;
            if(context.session.agent_environment_id&&owner&&canControlEnvironment(context.session.agent_environment_id,owner))context={...context,sharedAccess:true};
            if(context.session.agent_environment_id){
                if(context.engineTransfer){
                    const target = getCodexEnvironment(context.session.agent_environment_id);
                    if(target.kind === 'account') {
                        const {environmentConnection} = await import('./environments.js');
                        await (await import('./account-transport.js')).checkAccountProject(environmentConnection(target),context.projectPath!);
                    }
                }
                const engine=await engineForEnvironment(context.session.agent_environment_id).catch(error=>{
                    if(resume && error instanceof AccountConnectionError && ['ssh_connection','codex_socket'].includes(error.stage))
                        throw Object.assign(error,{statusCode:503});
                    throw error;
                });
                return runInCodexEngine(engine,()=>prepareCodexLaunch(context,task,resume,initialClientId));
            }
            return prepareCodexLaunch(context,task,resume,initialClientId);
        }, notifyPlatformKnowledge: async (context, update) => {
            const nativeId = requireNative(context);
            const {renderKnowledgeChanges} = await import('../../../shared/knowledge-notice.js');
            await inCodexThread(nativeId, async () => {
                const { notifyStreamingKnowledge } = await import('./stream.js');
                await notifyStreamingKnowledge(nativeId, `<agents_knowledge_update>\n${renderKnowledgeChanges(update)}\n</agents_knowledge_update>`);
            });
        }, invalidatePlatformKnowledge: async context => {
            const nativeId = requireNative(context);
            await inCodexThread(nativeId, async () => (await import('./stream.js')).invalidateCodexPlatformSkills(nativeId));
        }, ready: async (context) => { if (context.session.id)
            (await import('../../session-manager.js')).watchCodexSessionBinding(context.session.id); } },
    commands: { configure: (command, projectPath, streamSocket) => {
        const configured=applyManagedCommandDefaults('codex',command);
        return streamSocket && projectPath ? configured.replace(/(?:^|\s)(?:--dangerously-bypass-approvals-and-sandbox|--yolo)(?=\s|$)/g, ' ').trim() + ` --cd ${shellSingleQuote(projectPath)}` : codexPermissions(configured);
    }, build: codexCommand, permissions: codexPermissions, withInstructions: codexInstructions },
    management: codexManagement({ launchCommand: 'codex --dangerously-bypass-approvals-and-sandbox', terminal: { composer: true, repaintOnResize: true }, sessionHost: 'terminal', id: 'codex', label: 'Codex', presentation: { icon: 'codex', order: 20, color: '#60a5fa' }, capabilities: capabilities(['history', 'runtime', 'input', 'cancelQueuedInput', 'stream', 'controls', 'serviceTier', 'model', 'effort', 'compact', 'newConversation', 'reload', 'interrupt', 'stopTurn', 'questions', 'usage', 'statistics', 'retry', 'launch', 'resume', 'attachments', 'quota']) }),

};
function canManageCodexSession(session:AgentSession):boolean {
    const environment=sessionEnvironmentId(session);
    // A terminal can adopt a conversation, then switch to an Engine with its own history.
    if (session.mode==='terminal' && session.agent_session_host!=='managed' &&
        (environment==='native' || !(session.native_session_id ?? session.codex_session_id))) return false;
    if (environment==='native'&&!currentCodexEngine().socket) return false;
    return !session.created_by_user_id || canUseSessionEnvironment(session,session.created_by_user_id);
}

async function prepareCodexLaunch(context:AgentContext,task:string,resume?:boolean,initialClientId?:string):Promise<AgentLaunchPlan> {
    const {session}=context;
    const managed=canManageCodexSession(session)&&!!currentCodexEngine().socket;
    if (!managed && (session.agent_session_host==='managed' || (resume && sessionEnvironmentId(session)!=='native')))
        throw Error('Codex 原生会话服务暂不可用');
    if (managed) {
        const stream=await import('./stream.js');
        const controls=await import('./controls.js');
        const preference=context.engineTransfer?.preference ?? (session.created_by_user_id&&session.id?controls.readModelPreference(session.created_by_user_id,session.id):null);
        if (!resume) {
            const nativeId=await stream.createStreamingCodexThread(context.projectPath!,task,preference,initialClientId,
                context.platformToolEnvironment,context.platformSkillInstructions,context.engineTransfer?.history);
            return {nativeId,sessionHost:'managed'};
        }
        const nativeId=requireNative(context);
        // Reconfigure the saved thread on its own engine before publishing readiness.
        try {
            await inCodexThread(nativeId,async()=>{
                const state=await controls.prepareCodexModelRecovery(nativeId,preference,context.platformToolEnvironment);
                if (state!=='active' && context.platformSkillInstructions) await stream.configureStreamingPlatformSkills(nativeId,context.platformSkillInstructions);
            });
        } catch (error) {
            if (!(error instanceof Error && /already has an active writer/i.test(error.message))) throw error;
            let engine='当前 Engine';
            try {engine=getCodexEnvironment(sessionEnvironmentId(session)).name;} catch { /* Keep an actionable error. */ }
            throw Error('会话绑定的 Engine（'+engine+'）无法恢复：原生会话已被其他 Codex 进程占用。请回到原会话继续，或先在原位置停止该会话后重试。');
        }
        return {nativeId,sessionHost:'managed'};
    }
    if (initialClientId && !resume) throw Error('当前 Codex 环境无法关联定时消息，请先启用原生会话连接');
    if (!resume && session.created_by_user_id && session.id && (await import('./controls.js')).readModelPreference(session.created_by_user_id,session.id))
        throw Error('所选模型无法在当前 Engine 启动');
    const terminalInstructions=context.platformSkillInstructions ? await (await import('../session.js')).sessionPlatformSkills(session,true) : undefined;
    return {nativeId:resume?context.nativeId??undefined:undefined,terminalInstructions,freshMode:'resume',streamSocket:null,
        bindingPath:session.id?codexBindingFile(session.id):undefined};
}

async function prepareCodexTerminal(context:AgentContext):Promise<AgentLaunchPlan> {
    const {session}=context;
    const nativeId=requireNative(context);
    const actor=context.actorUserId||session.created_by_user_id;
    assertSessionEnvironment(session,actor??undefined);
    if (actor&&!canControlEnvironment(sessionEnvironmentId(session),actor)) throw Error('无权打开此账号的原始终端');
    const engine=await engineForThread(nativeId);
    if (!engine.socket) throw Error('Codex 原生会话服务暂不可用');
    const streamSocket=await ensureCodexTerminalBridge(engine.socket);
    if (!streamSocket) throw Error('无法连接原始终端');
    // Isolate the terminal client from local Codex settings and credentials.
    const tag=createHash('sha256').update(JSON.stringify([config.dbPath,session.created_by_user_id,sessionEnvironmentId(session)])).digest('hex').slice(0,16);
    const home=join(tmpdir(),`octo-client-${process.getuid?.()??'user'}-${tag}`);
    mkdirSync(home,{recursive:true,mode:0o700});
    const info=lstatSync(home);
    if(!info.isDirectory()||info.isSymbolicLink()||process.getuid&&info.uid!==process.getuid())throw Error('账号终端客户端目录不可用');
    chmodSync(home,0o700);mkdirSync(join(home,'.codex'),{recursive:true,mode:0o700});
    try{writeFileSync(join(home,'.zshrc'),'',{flag:'wx',mode:0o600});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
    return {nativeId,streamSocket,terminalProfile:{home,readOnlyPaths:[dirname(streamSocket)]}};
}

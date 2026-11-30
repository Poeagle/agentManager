import {mkdirSync,lstatSync,chmodSync,writeFileSync} from 'fs';
import {createHash} from 'crypto';
import {join,dirname} from 'path';
import {tmpdir} from 'os';
import {config} from '../../../config.js';
import {AgentSubmissionError} from '../submission.js';
import {assertSessionEnvironment,engineForEnvironment,getCodexEnvironment,sessionEnvironmentId} from './environments.js';
import {canControlEnvironment} from '../environment-access.js';
import {runInCodexEngine,inCodexThread,engineForThread,currentCodexEngine} from './engine-context.js';
import {retryableConversationError} from '../../conversation-retry.js';
import { unlinkSync } from 'fs';
import { codexBindingFile, purgeCodexHistory } from './identity.js';
import { discoverCodexTerminal } from './terminal.js';
import { ingestAllCodexSessionBindings, backfillLegacyCodexSessionIds } from './binding.js';
import { extractCodexPromptContext } from './prompt-context.js';
import { decodeCodexText } from './text.js';
import { parseCodexMessage, codexRecordLimitWithCompaction, codexQuestionCall,codexTurnBoundary,codexHistoryReplacementIndexes } from './history.js';
import { subscribeCodexRuntimeSignals } from './runtime-signals.js';
import { shellSingleQuote } from '../shell.js';
import { codexCommand, codexPermissions, codexResources } from './commands.js';
import { capabilities, requireNative, type AgentAdapter } from '../types.js';
import {ensureCodexTerminalBridge} from './terminal-bridge.js';
import {codexCollaborationOptions,validateCodexCollaborationLaunch} from './collaboration.js';
import {codexManagement} from './management.js';
import {codexSessionFacts} from './session-facts.js';
import {alternateCodexAccount,codexAccountRemaining,codexSubscriptionExhausted,observeCodexExhaustion} from './account-status.js';
import {codexNativeChildren} from './native-children.js';
import {applyManagedCommandDefaults} from '../management-store.js';
export const codexAdapter: AgentAdapter = {
    nativeChildren: codexNativeChildren,
    descriptor: { launchCommand: 'codex --dangerously-bypass-approvals-and-sandbox', terminal: { composer: true, repaintOnResize: true }, sessionHost: 'terminal', id: 'codex', label: 'Codex', presentation: { icon: 'codex', order: 20, color: '#60a5fa' }, capabilities: capabilities(['history', 'runtime', 'input', 'cancelQueuedInput', 'stream', 'controls', 'serviceTier', 'model', 'effort', 'compact', 'newConversation', 'reload', 'interrupt', 'stopTurn', 'questions', 'usage', 'statistics', 'retry', 'launch', 'resume', 'attachments', 'sharedResources', 'quota', 'nativeChildren']) },
    identity: { read: session => session.codex_session_id ?? null,
        accountLabel: session => getCodexEnvironment(sessionEnvironmentId(session)).name,
        legacyField: 'codex_session_id', purgeHistory: purgeCodexHistory, purge: context => { if (context.session.id)
            try {
                unlinkSync(codexBindingFile(context.session.id));
            }
            catch { } }, discoverTerminal: discoverCodexTerminal, recover: () => { ingestAllCodexSessionBindings(); backfillLegacyCodexSessionIds(); } },
    history: { file: { turns: extractCodexPromptContext, relevant: line => /"type"\s*:\s*"(?:user_message|agent_message|task_complete|message|compacted)"/.test(line), locate: async context => context.nativeId?(await import('./account-files.js')).environmentRollout(context):null, decode: decodeCodexText, project: parseCodexMessage, replacementHistory: codexHistoryReplacementIndexes, recordLimit: codexRecordLimitWithCompaction, questionCall: codexQuestionCall,turnBoundary:codexTurnBoundary }, read: async () => null },
    runtime: { subscribe: (context, changed) => subscribeCodexRuntimeSignals(id => { if (id === context.nativeId)
            changed(); }), read: async (context) => {
            const module=await import('./runtime.js');
            const tracker=context.session.id?(await import('../../session-state.js')).getTracker(context.session.id)?.state:undefined;
            if(tracker?.processState==='waiting_for_input'&&module.codexStartupConflict(tracker.choices))return {source:'codex_terminal',session_id:context.nativeId,state:'waiting_for_input',last_activity_at:new Date(tracker.lastActivity).toISOString(),observed_at:new Date().toISOString(),reason:'Codex 启动配置与后台服务冲突，请在原始终端选择不使用 daemon；平台不会自动重启共享服务'};
            const runtime = context.nativeId?await inCodexThread(requireNative(context),()=>module.readCodexRuntime(context.nativeId)):await module.readCodexRuntime(null);
            if (context.verifyProcess && context.session.id && runtime.source === 'codex_rollout' && ['running', 'waiting_for_input'].includes(runtime.state) && await (await import('../../session-manager.js')).getLiveWorkAgent(context.session.id) !== 'codex')
                return { ...runtime, state: 'unknown', reason: '原生记录尚未结束，但未确认到对应 Codex 进程' };
            return runtime;
        } },
    controls: {
        confirmed: (_context,value,data) => data.loaded&&data.model===value.model&&data.effort===value.effort&&(!value.provider||value.provider===data.provider)&&(value.service_tier===undefined||value.service_tier===(data.service_tier||'default')),
        read: async (context) => inCodexThread(requireNative(context),async()=>(await import('./controls.js')).readConversationControls(requireNative(context), !!context.sharedAccess, context.force, context.actorUserId||context.session.created_by_user_id||undefined,context.projectPath)),
        validate: async (context, value) => inCodexThread(requireNative(context),async()=>(await import('./controls.js')).validateModelPreference(value,true)),
        apply: async (context, value) => inCodexThread(requireNative(context),async()=>(await import('./controls.js')).applyCodexModelSettings(requireNative(context), value)),
    },
    telemetry: { read: async (context) => inCodexThread(requireNative(context),async()=> (await import('./controls.js')).readConversationTelemetry(requireNative(context))),contextBreakdown:async context=>inCodexThread(requireNative(context),async()=>(await import('./context-breakdown.js')).readCodexContextBreakdown(context)) },
    statistics: {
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
        accountRemaining: codexAccountRemaining,
        exhausted: codexSubscriptionExhausted,
        observeExhaustion: observeCodexExhaustion,
        alternateAccount: alternateCodexAccount,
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
            const { sessionPlatformSkills } = await import('../session.js');
            const manager = await import('../../session-manager.js');
            const threadId = requireNative(context);
            const session = context.session;
            const confirmReconnect = () => {
                if (!session.id) return;
                const current = manager.getSession(session.id);
                if (!current || (current.native_session_id ?? current.codex_session_id) !== threadId ||
                    current.agent_environment_id !== session.agent_environment_id ||
                    current.created_by_user_id !== session.created_by_user_id ||
                    current.project_id !== session.project_id ||
                    !['running', 'detached', 'released'].includes(current.status)) {
                    throw new AgentSubmissionError('会话或账号已变化，消息尚未发送，请重新检查后发送', 'rejected');
                }
                assertSessionEnvironment(current, context.actorUserId);
            };
            const submit = () => inCodexThread(threadId, async () =>
                stream.submitStreamingCodexInput(threadId, text, clientId, attachments, confirmReconnect, options?.afterCurrentTurn, options?.immediate, await sessionPlatformSkills(session)));
            let result = process.env.AGENTMANAGER_CODEX_STREAM_SOCKET ? await submit() : false;
            if (!result && !options?.afterCurrentTurn && session.id && await manager.ensureCodexConversationStreaming(session.id))
                result = await submit();
            return result;
        },
        afterTerminalSubmit: async (context) => { if (context.session.id)
            await (await import('./streaming-upgrade.js')).scheduleCodexStreamingUpgrade(context.session.id); },
    },
    stream: { enable: async (context) => !!context.session.id && await (await import('./streaming-upgrade.js')).scheduleCodexStreamingUpgrade(context.session.id), shutdown: async () => { (await import('./streaming-upgrade.js')).stopCodexStreamingUpgrades(); }, observe: (context, emit, onFailure) => {
            let stopped = false, stop: ({
                (): void;
                respond(id: string, answer: unknown): unknown;
            }) | undefined;
            void inCodexThread(requireNative(context),async()=>{const module=await import('./stream.js');if(!stopped)stop=module.observeCodexConversation(requireNative(context),emit,onFailure,{incremental:true});}).catch(()=>{if(!stopped)emit({type:'unavailable',reason:'对应模型服务的实时引擎暂不可用',reconnect:true,retrying:false});});
            return Object.assign(() => { stopped = true; stop?.(); }, { respond: (id: string, answer: unknown) => { if (!stop)
                    throw Error('实时连接尚未就绪'); return stop.respond(id, answer); } });
        } },
    lifecycle: {
        supportsFreshModel: true,
        bind: async (context, nativeId) => { if (context.session.id)
            (await import('./identity.js')).persistCodexBinding(context.session.id, nativeId); },
        preflight: async (context) => context.nativeId?inCodexThread(context.nativeId,async()=>(await import('./version.js')).prepareCodexReload(!!context.sharedAccess && !!currentCodexEngine().socket)):(await import('./version.js')).prepareCodexReload(!!context.sharedAccess && !!currentCodexEngine().socket),
        compact: async (context) => inCodexThread(requireNative(context),async()=>(await import('./actions.js')).compactCodexConversation(requireNative(context))),
        prepareFresh: async (context, instructions, preference) => inCodexThread(requireNative(context),async()=>(await import('./actions.js')).prepareFreshCodexConversation(requireNative(context), context.projectPath!, instructions,preference,undefined,context.platformToolEnvironment,context.platformToolInstructions,context.platformSkillInstructions)),
        prepareFreshInEnvironment: async (context, environmentId, instructions, preference) => {
            const environments=await import('./environments.js');
            const target=environments.getCodexEnvironment(environmentId);
            if(target.kind==='account')await (await import('./account-transport.js')).checkAccountProject(environments.environmentConnection(target),context.projectPath!);
            const engine=await environments.engineForEnvironment(environmentId);
            return inCodexThread(requireNative(context),async()=>(await import('./actions.js')).prepareFreshCodexConversation(requireNative(context),context.projectPath!,instructions,preference,engine,context.platformToolEnvironment,context.platformToolInstructions,context.platformSkillInstructions));
        },
        discardFresh: async context => inCodexThread(requireNative(context),async()=>{await (await import('./stream.js')).withCodexConnection(request=>request('thread/archive',{threadId:requireNative(context)}));}),
        stopTurn: async (context, turnId) => inCodexThread(requireNative(context),async()=>{if(!currentCodexEngine().socket)throw Object.assign(Error('此会话未连接支持停止的原生服务'),{statusCode:409});return (await import('./stream.js')).stopStreamingCodexTurn(requireNative(context),turnId);}),
        release: async (context) => inCodexThread(requireNative(context),async()=>(await import('./actions.js')).releaseCodexConversation(requireNative(context))),
        interrupt: async (context) => { if (context.nativeId && process.env.AGENTMANAGER_CODEX_STREAM_SOCKET)
            await inCodexThread(context.nativeId,async()=>(await import('./stream.js')).interruptStreamingCodexThread(context.nativeId!)); },
    },
    launch: { supportsPlatformTools:true, platformSkillDiscovery:'catalog', collaborationEnvironmentId:sessionEnvironmentId, collaborationOptions:codexCollaborationOptions, validateCollaborationLaunch:validateCodexCollaborationLaunch, supportsInitialClientId:true, prepare: async (context, task, instructions, resume, initialClientId) => {
            assertSessionEnvironment(context.session);
            const owner=context.session.created_by_user_id;
            if(context.session.agent_environment_id&&owner&&canControlEnvironment(context.session.agent_environment_id,owner))context={...context,sharedAccess:true};
            if(context.session.agent_environment_id)return runInCodexEngine(await engineForEnvironment(context.session.agent_environment_id),()=>prepareCodexLaunch(context,task,instructions,resume,initialClientId));
            return prepareCodexLaunch(context,task,instructions,resume,initialClientId);
        }, ready: async (context) => { if (context.session.id)
            (await import('../../session-manager.js')).watchCodexSessionBinding(context.session.id); } },
    commands: { configure: (command, projectPath, streamSocket) => {
        const configured=applyManagedCommandDefaults('codex',command);
        return streamSocket && projectPath ? configured.replace(/(?:^|\s)(?:--dangerously-bypass-approvals-and-sandbox|--yolo)(?=\s|$)/g, ' ').trim() + ` --cd ${shellSingleQuote(projectPath)}` : codexPermissions(configured);
    }, build: codexCommand, permissions: codexPermissions, sharedResources: codexResources },
    management: codexManagement({ launchCommand: 'codex --dangerously-bypass-approvals-and-sandbox', terminal: { composer: true, repaintOnResize: true }, sessionHost: 'terminal', id: 'codex', label: 'Codex', presentation: { icon: 'codex', order: 20, color: '#60a5fa' }, capabilities: capabilities(['history', 'runtime', 'input', 'cancelQueuedInput', 'stream', 'controls', 'serviceTier', 'model', 'effort', 'compact', 'newConversation', 'reload', 'interrupt', 'stopTurn', 'questions', 'usage', 'statistics', 'retry', 'launch', 'resume', 'attachments', 'sharedResources', 'quota']) }),

};
async function prepareCodexLaunch(context:import('../types.js').AgentContext,task:string,instructions:string|undefined,resume?:boolean,initialClientId?:string) {
            const streamSocket = context.sharedAccess ? (resume&&context.nativeId?(await engineForThread(context.nativeId)).socket:currentCodexEngine().socket)||null : null;
            if(initialClientId && !resume && !streamSocket)throw Error('当前 Codex 环境无法关联定时消息，请先启用原生会话连接');
            const terminalSocket=streamSocket?await ensureCodexTerminalBridge(streamSocket):null;
            const module = await import('./stream.js');
            let nativeId = resume ? context.nativeId || undefined : undefined;
            if (streamSocket) {
                if(resume && nativeId) try {await inCodexThread(nativeId,async()=>{
                    const controls=await import('./controls.js');
                    const preference=context.session.created_by_user_id&&context.session.id?controls.readModelPreference(context.session.created_by_user_id,context.session.id):null;
                    await controls.prepareCodexModelRecovery(nativeId!,preference,context.platformToolEnvironment);
                    if(instructions)await module.configureStreamingSharedResources(nativeId!,instructions,context.platformToolInstructions);
                    if (context.platformSkillInstructions)
                        await module.configureStreamingPlatformSkills(nativeId!, context.platformSkillInstructions);
                });} catch(error){
                    if(error instanceof Error&&/already has an active writer/i.test(error.message)){
                        let name='当前 Engine';try{name=(await import('./environments.js')).getCodexEnvironment(context.session.agent_environment_id||'native').name;}catch{/* Retain a useful error if configuration is unavailable. */}
                        throw Error(`会话绑定的 Engine（${name}）无法恢复：原生会话已被其他 Codex 进程占用。请回到原会话继续，或先在原位置停止该会话后重试。`);
                    }
                    throw error;
                }
                else if (!resume) {
                    const preference=context.session.created_by_user_id&&context.session.id?(await import('./controls.js')).readModelPreference(context.session.created_by_user_id,context.session.id):null;
                    nativeId = await module.createStreamingCodexThread(context.projectPath!, task, instructions, preference,initialClientId,context.platformToolEnvironment,context.platformToolInstructions,context.platformSkillInstructions);
                }
            }
            if (!streamSocket && !resume && context.session.created_by_user_id && context.session.id && (await import('./controls.js')).readModelPreference(context.session.created_by_user_id,context.session.id)) throw Error('所选模型无法在当前 Engine 启动');
            let terminalProfile:import('../types.js').AgentTerminalProfile|undefined;
            if(context.session.agent_environment_id&&terminalSocket){
                const tag=createHash('sha256').update(JSON.stringify([config.dbPath,context.session.created_by_user_id,context.session.agent_environment_id])).digest('hex').slice(0,16);
                const home=join(tmpdir(),`octo-client-${process.getuid?.()??'user'}-${tag}`);
                mkdirSync(home,{recursive:true,mode:0o700});const info=lstatSync(home);
                if(!info.isDirectory()||info.isSymbolicLink()||process.getuid&&info.uid!==process.getuid())throw Error('账号终端客户端目录不可用');chmodSync(home,0o700);mkdirSync(join(home,'.codex'),{recursive:true,mode:0o700});
                try{writeFileSync(join(home,'.zshrc'),'',{flag:'wx',mode:0o600});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
                terminalProfile={home,readOnlyPaths:[dirname(terminalSocket)]};
            }
            const manager = await import('../../session-manager.js');
            const terminalInstructions = !streamSocket && context.platformSkillInstructions
                ? await (await import('../session.js')).sessionPlatformSkills(context.session, true) : undefined;
            return { nativeId,terminalProfile, terminalInstructions, freshMode: 'resume' as const, streamSocket:terminalSocket, bindingPath: context.session.id ? manager.codexBindingPath(context.session.id) : undefined };

}

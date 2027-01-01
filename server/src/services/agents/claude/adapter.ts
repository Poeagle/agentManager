import {sessionEnvironment} from './session-environment.js';
import {platformRecordGuidance} from '../../../shared/conversation-context.js';
import {historyTypes} from '../history-text.js';
import { claudeCollaborationOptions, validateClaudeCollaborationLaunch } from "./collaboration.js";
import { readModelPreference } from "../model-preferences.js";
import { purgeClaudeHistory } from "./identity.js";
import { extractClaudePromptContext } from "./prompt-context.js";
import { decodeClaudeText } from "./text.js";
import { claudeStartupContext } from "./startup-context.js";
import { parseClaudeMessage, claudeRecordLimit } from "./history.js";
import { claudeSessionFacts } from "./session-facts.js";
import { NATIVE_SESSION_ID_RE } from "../native-identifiers.js";
import { join } from "path";
import { randomUUID } from "crypto";
import { conversationMessageId } from "../../conversation-reader.js";
import { rememberConversationInputMessage } from "../../conversation-input-links.js";
import { listClaudeSessions,resolveClaudeDir } from "./archive.js";
import { existsSync } from 'node:fs';
import {readAgentManagement} from '../management-store.js';
import {claudePermissions} from "./commands.js";
import {
  capabilities,
  requireNative,
  type AgentConnection,
  type AgentDefinition,
} from "../types.js";
import {
  readClaudeControls,
  readClaudeRuntime,
  canWarmClaudeHistory,
  indexedClaudeExecution,
  applyClaudeControls,
  validateClaudeControls,
  compactClaudeConversation,
  readClaudeTelemetry,
  confirmedClaudeControls,
  readClaudeSessionModelPreference,
  captureClaudeFreshRollback,
} from "./controls.js";
import { claudeManagement } from "./management.js";
import { runtimeEvents, claudeRuntimes } from './notifications.js';
import { claudeNativeChildren } from './native-children.js';
import {managedModelPreference} from '../management-store.js';
import {providerRemoved} from '../provider-interop.js';
import {
  canControlClaudeEnvironment,
  canUseClaudeEnvironment,
  claudeEnvironmentId,
  claudeUsageEngines,
  claudeSessionAccountLabel,
  claudeProviderIdForSession,
  enabledClaudeProviders,
  claudeEnvironmentName,
  claudeKeyRoute,
} from "./providers.js";

const isUserUuid = (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id);

async function pendingTransfer(sessionId: string | undefined, nativeId: string, cwd: string) {
  if (!sessionId) return;
  const dir = resolveClaudeDir(cwd);
  if (dir && existsSync(join(dir, `${nativeId}.jsonl`))) return;
  return (await import('../../engine-transfer.js')).readEngineHistory(sessionId, nativeId);
}
const descriptor: AgentDefinition['descriptor'] = {
    sessionHost: "managed",
    id: "claude",
    launchCommand:'claude --dangerously-skip-permissions',
    label: "Claude",
    freshInterestIntervalMs: 4 * 60_000,
    presentation: { icon: "claude", order: 10, color: "#D97757" },
    capabilities: capabilities([
      "history",
      "runtime",
      "input",
      "cancelQueuedInput",
      "stream",
      "controls",
      "model",
      "newConversation",
      "reload",
      "interrupt",
      "stopTurn",
      "compact",
      "usage",
      "contextBreakdown",
      "statistics",
      "launch",
      "resume",
      "attachments",
      "questions",
      "nativeChildren",
    ]),
};
export const claudeAdapter: AgentDefinition = {
  descriptor,
  nativeChildren: claudeNativeChildren,
  identity: {
    read: (session) =>
      session.native_session_id ?? session.claude_session_id ?? null,
    accountLabel: claudeSessionAccountLabel,
    providerRemoved(session) {
      const id = claudeProviderIdForSession(session);
      return !!id && id !== 'anthropic' && providerRemoved('claude', id);
    },
    legacyField: "claude_session_id",
    purgeHistory: purgeClaudeHistory,
    matchesProcess: (args) =>
      ["claude", "claude-code"].includes(
        args[0]?.split("/").at(-1)?.toLowerCase() || "",
      ),
  },
  history: {
    listProject:path=>listClaudeSessions(path).map(({uuid,...item})=>({...item,nativeId:uuid})),
    file: {
      startupContext: claudeStartupContext,
      turns: extractClaudePromptContext,
      ...historyTypes('user','assistant','system'),
      locate: async (context) => {
        if (
          !context.nativeId ||
          !NATIVE_SESSION_ID_RE.test(context.nativeId) ||
          !context.projectPath
        )
          return null;
        const directory = resolveClaudeDir(context.projectPath);
        return directory ? join(directory, `${context.nativeId}.jsonl`) : null;
      },
      decode: decodeClaudeText,
      project: parseClaudeMessage,
      recordLimit: claudeRecordLimit,
      questionCall: () => null,
    },
  },
  runtime: {
    liveExecution: (_session, native) => claudeRuntimes.get(native)?.executionState(),
    indexedExecution: (session, native) => session.project_path ? indexedClaudeExecution(session.project_path,native) : undefined,
    read: async (context) =>
      (await import("./sdk-runtime.js"))
        .claudeRuntime(requireNative(context))
        ?.runtime() ?? readClaudeRuntime(context),
    subscribe: runtimeEvents.subscribe,
  },
  controls: {
    confirmed: confirmedClaudeControls,
    read: readClaudeControls,
    validate: validateClaudeControls,
    apply: applyClaudeControls,
  },
  environment: {
    grantTargets:()=>readAgentManagement('claude').providers.map(({id,name,enabled})=>({
      id:'claude-provider:'+id,name,enabled,kind:id==='anthropic'?'native':'provider',
    })),
    session:sessionEnvironment,
    storageId: claudeEnvironmentId,
    canUseDefault: user => canUseClaudeEnvironment("", user),
    canUse: canUseClaudeEnvironment,
    canControl: canControlClaudeEnvironment,
  },
    telemetry: {
      liveUsageFromFile: true,
      read: readClaudeTelemetry,
      contextBreakdown: async (context) =>
        (await import("./context-breakdown.js")).readClaudeContextBreakdown(
          context,
        ),
    },
  input: {
    supportsClientIdentity: true,
    supportsFollowUp: true,
    supportsImmediate: true,
    hasQueuedFollowUp: async context => !!(await import("./sdk-runtime.js"))
      .claudeRuntime(requireNative(context))?.hasQueuedFollowUp(),
    messageId: clientId => isUserUuid(clientId) ? conversationMessageId('', 'user', clientId) : undefined,
    cancelQueued: async (context, clientId) => {
      const runtime = (await import("./sdk-runtime.js")).claudeRuntime(
        requireNative(context),
      );
      if (!runtime) throw Error("Claude managed runtime is not connected");
      await runtime.cancelQueued(clientId);
    },
    submit: async (context, text, clientId, attachments, options) => {
      const toolsAt = performance.now();
      const { sessionPlatformTools, saveManagedKnowledgeContext, managedPlatformPrefix, channelRoleContext } = await import('../session.js');
      const nativeId = requireNative(context);
      const sdk = await import('./sdk-runtime.js');
      const existing = sdk.claudeRuntime(nativeId);
      if (options?.afterCurrentTurn && !existing) return false;
      const platform = await sessionPlatformTools(context.session, instructions =>
        !existing?.hasPlatformKnowledge(platformRecordGuidance(instructions), channelRoleContext(context.session) || undefined));
      const prefix = managedPlatformPrefix(context.session.id, nativeId, platform.platformToolInstructions);
      const notice = (await import('../../program-results.js')).programTurnNotice(context);
      if (context.inputTiming) context.inputTiming.toolsMs = performance.now() - toolsAt;
      const submit = (runtime: NonNullable<typeof existing>) => {
        saveManagedKnowledgeContext({ ...context, ...platform }, nativeId);
        // The first input can precede the JSONL file, including a queued channel message.
        const userId = clientId && (isUserUuid(clientId) ? clientId : randomUUID());
        if (context.session.id && clientId && userId)
          rememberConversationInputMessage(context.session.id, nativeId, clientId, conversationMessageId('', 'user', userId));
        return runtime.submit(text, clientId, attachments, userId, options?.afterCurrentTurn, options?.immediate, options?.afterCurrentTurn ? undefined : notice, context.inputTiming);
      };
      if (options?.afterCurrentTurn) {
        existing!.configurePlatformContext(undefined, platform.platformToolEnvironment, platform.platformSkillDirectories ?? [], platform.platformToolInstructions, prefix);
        return submit(existing!);
      }
      const providerAt = performance.now();
      let provider = (
        await import("./providers.js")
      ).claudeRuntimeProvider({...context.session,native_session_id:nativeId}, context.environmentAccess);
      if (!provider && !context.session.agent_environment_id)
        provider = (await import("./providers.js")).claudeNativeRuntimeProvider(context.environmentAccess);
      if (context.inputTiming) context.inputTiming.providerMs = performance.now() - providerAt;
      const history = existing ? undefined : await pendingTransfer(context.session.id, nativeId, context.projectPath!);
      const runtime = sdk.ensureClaudeRuntime(
        nativeId,
        context.projectPath!,
        undefined,
        provider
          ? {
              model: runtimeModel(
                provider,
                readClaudeSessionModelPreference(context) ??
                  managedModelPreference("claude"),
                true,
              ),
              effort: "",
            }
          : undefined,
        history === undefined,
        provider,
        platform.platformToolEnvironment,
        platform.platformSkillDirectories ?? [],
        platform.platformToolInstructions,
        prefix,
        history,
      );
      return submit(runtime);
    },
  },
  statistics: {
    usageEngines: claudeUsageEngines,
    facts: claudeSessionFacts,
    read: async (_context, path) =>
      (await import("./statistics.js")).readClaudeStatistics(path),
    readProgress: async (_context, path) =>
      (await import("./statistics.js")).readClaudeProgress(path),
  },
  stream: {
    // A Provider owns its native runtime, credentials, environment variables
    // and model routing. Include it in the shared-subscription identity even
    // when two sessions happen to expose the same opaque native ID.
    scope: context =>
      context.session.agent_environment_id || context.projectPath || '',
    seed: async (context) => {
      if (!context.nativeId) throw Error("Claude managed session is not bound");
      const runtime = await import("./sdk-runtime.js");
      const live = runtime.claudeRuntime(context.nativeId);
      if (live) return { messages: live.snapshot().messages, generation: null };
      const reader = await import("../../conversation-reader.js");
      const page = await reader.readConversation(
        {
          ...context.session,
          cli_type: "claude",
          project_path: context.projectPath,
          codex_session_id: null,
          claude_session_id: context.nativeId,
        },
        { limit: 80 },
      );
      return { messages: page.messages, generation: page.generation };
    },
    observe: asyncObserve,
  },
  lifecycle: {
    hasActiveTurns: () => [...claudeRuntimes.values()].some(runtime =>
      runtime.executionState() !== 'idle' || runtime.hasQueuedFollowUp()),
    warmInput: async (context, stillCurrent) => {
      const nativeId = requireNative(context);
      const runtime = claudeRuntimes.get(nativeId);
      if (!runtime || runtime.cwd !== context.projectPath || !runtime.needsPrewarm()) return;
      if (!await canWarmClaudeHistory(context)) return;
      const { sessionPlatformTools, managedPlatformPrefix, channelRoleContext } = await import('../session.js');
      const platform = await sessionPlatformTools(context.session, instructions =>
        !runtime.hasPlatformKnowledge(platformRecordGuidance(instructions), channelRoleContext(context.session) || undefined));
      const prefix = managedPlatformPrefix(context.session.id, nativeId, platform.platformToolInstructions);
      await runtime.prewarm(stillCurrent, platform, prefix);
    },
    drainForShutdown: async signal => (await import('./sdk-runtime.js')).drainClaudeRuntimes(signal),
    freshRollback: context => captureClaudeFreshRollback(context),
    supportsFreshModel: true,
    bind: async () => {},
    preflight: async (context) => {
      const agent = await (
        await import("../../platform-ai/agents.js")
      ).detectWorkAgent("claude", context.projectPath || undefined, true);
      if (agent.status === "unavailable") throw Error(agent.reason);
      return null;
    },
    compact: compactClaudeConversation,
    prepareFresh: async (context,preference) => {
      if(!context.projectPath)throw Error("Claude managed session is missing project context");
      if(!preference){
        const current=await (await import('./controls.js')).readClaudeControls({...context,projectPath:context.sourceProjectPath ?? context.projectPath});
        if(!current.model)throw Error('无法确认当前模型，请选择新会话模型');
        preference={model:current.model,effort:''};
      }
      const nativeId=randomUUID();
      let provider=(await import("./providers.js")).claudeRuntimeProvider({...context.session,native_session_id:nativeId},context.environmentAccess);
      if(!provider&&!context.session.agent_environment_id)provider=(await import("./providers.js")).claudeNativeRuntimeProvider(context.environmentAccess);
      const runtime=(await import("./sdk-runtime.js")).ensureClaudeRuntime(nativeId,context.projectPath,undefined,
        provider?{model:runtimeModel(provider,preference),effort:""}:preference,false,provider,context.platformToolEnvironment,context.platformSkillDirectories,context.platformToolInstructions,undefined,context.projectMoveBrief);
      if(preference)
        (await import("./controls.js")).saveClaudeSessionModelPreference(
          {...context,nativeId},
          provider?{model:runtimeModel(provider,preference),effort:""}:preference,
        );
      return nativeId;
    },
    prepareFreshInEnvironment: async (context,environmentId,preference) => {
      const target={...context,session:{...context.session,agent_environment_id:environmentId}};
      const controls=await import('./controls.js');
      const current=await controls.readClaudeControls(context);
      const chosen=preference||{model:current.model,effort:''};
      if(!chosen.model)throw Error('无法确认当前模型，请选择目标模型');
      const providers=await import('./providers.js');
      if(!providers.claudeProviderModelsForEnvironment(environmentId).includes(chosen.model))throw Error('目标账号不支持所选模型，请重新选择');
      return claudeAdapter.lifecycle!.prepareFresh!(target,{model:chosen.model,effort:''});
    },
    release: async (context) => {
      if (context.nativeId)
        (await import("./sdk-runtime.js")).releaseClaudeRuntime(
          context.nativeId,
        );
    },
    stopTurn: async (context, turnId) => {
      const runtime=(await import("./sdk-runtime.js")).claudeRuntime(requireNative(context));
      return runtime ? runtime.stopTurn(turnId) : false;
    },
    interrupt: async (context) => {
      if (context.nativeId)
        await (
          await import("./sdk-runtime.js")
        )
          .claudeRuntime(context.nativeId)
          ?.interrupt();
    },
  },
  launch: {
    linkInitialInput: true,
    async availability() {
      try {
        await import('@anthropic-ai/claude-agent-sdk');
        return {status:'available', reason:'Claude Agent SDK 已安装，账号和模型权限在启动会话时验证'};
      } catch {
        return {status:'unavailable', reason:'Claude Agent SDK 未安装或无法加载'};
      }
    },
    transferEnvironments: () => enabledClaudeProviders({includeSharedCodex:true})
      .filter(provider => (provider.status === 'ready' || provider.id.startsWith('_codex_')) && provider.models.length)
      .map(provider => ({id:claudeEnvironmentName(provider.id), name:provider.name, api_key_id:claudeKeyRoute(provider.id)})),
    supportsPlatformTools: true,
    platformSkillDiscovery: 'directories',
    notifyPlatformKnowledge: async (context, update) => {
      (await import('./sdk-runtime.js')).notifyClaudeKnowledge(requireNative(context), update);
    },
    invalidatePlatformKnowledge: async context => {
      (await import('./sdk-runtime.js')).claudeRuntime(requireNative(context))?.invalidatePlatformKnowledge();
    },
    boundEnvironmentId: session => claudeEnvironmentId(session.agent_environment_id || 'anthropic'),
    modelOptions: claudeCollaborationOptions,
    validateSelection: validateClaudeCollaborationLaunch,
    supportsInitialClientId: true,
    prepare: async (context, task, resume, initialClientId) => {
      const nativeId = resume ? context.nativeId || undefined : randomUUID();
      if (!nativeId || !context.projectPath)
        throw Error("Claude managed session is missing project context");
      let provider = (
        await import("./providers.js")
      ).claudeRuntimeProvider({...context.session,native_session_id:nativeId}, context.environmentAccess);
      if (!provider && !context.session.agent_environment_id)
        provider = (await import("./providers.js")).claudeNativeRuntimeProvider(context.environmentAccess);
      const requested = context.engineTransfer?.preference ?? (!resume && context.session.created_by_user_id && context.session.id
        ? readModelPreference(context.session.created_by_user_id, context.session.id) : null);
      const history = resume ? await pendingTransfer(context.session.id, nativeId, context.projectPath) : context.engineTransfer?.history;
      const selectedPreference=provider
        ? {
            model: runtimeModel(
              provider,
              requested ?? readClaudeSessionModelPreference({...context,nativeId}) ??
                managedModelPreference("claude"),
              !!resume,
            ),
            effort: "",
          }
        : requested ?? readClaudeSessionModelPreference({...context,nativeId}) ??
          managedModelPreference("claude") ??
          undefined;
      const runtime = (await import("./sdk-runtime.js")).ensureClaudeRuntime(
        nativeId,
        context.projectPath,
        undefined,
        selectedPreference,
        !!resume && history === undefined,
        provider,
        context.platformToolEnvironment,
        context.platformSkillDirectories,
        context.platformToolInstructions,
        (await import('../session.js')).managedPlatformPrefix(context.session.id, nativeId, context.platformToolInstructions),
        history,
      );
      const userId = !resume && task.trim() && initialClientId ? randomUUID() : undefined;
      if(selectedPreference)
        (await import("./controls.js")).saveClaudeSessionModelPreference(
          {...context,nativeId},
          selectedPreference,
        );
      if (!resume && task.trim()) await runtime.submit(task, initialClientId, [], userId);
      else if (!resume && !history && provider?.runtimeScope && process.env.NODE_ENV !== 'test')
        void runtime.prewarm().catch(() => {});
      return { nativeId, ...userId ? {initialMessageId:conversationMessageId('', 'user', userId)} : {} };
    },
  },
  commands: {permissions:claudePermissions},
  management: claudeManagement(descriptor),
};

function asyncObserve(
  context: Parameters<NonNullable<AgentDefinition["stream"]["observe"]>>[0],
  emit: Parameters<NonNullable<AgentDefinition["stream"]["observe"]>>[1],
) {
  let stop:
      | AgentConnection
      | undefined,
    closed = false;
  void import("./sdk-runtime.js").then(async (module) => {
    if (closed) return;
    let provider = (
      await import("./providers.js")
    ).claudeRuntimeProvider({...context.session,native_session_id:context.nativeId}, context.environmentAccess);
    if (!provider && !context.session.agent_environment_id)
      provider = (await import("./providers.js")).claudeNativeRuntimeProvider(
        context.environmentAccess,
      );
    const history = module.claudeRuntime(context.nativeId!) ? undefined : await pendingTransfer(context.session.id, context.nativeId!, context.projectPath!);
    if (closed) return;
    const runtime = module.ensureClaudeRuntime(
      context.nativeId!,
      context.projectPath!,
      undefined,
      provider
        ? {
            model: runtimeModel(
              provider,
              readClaudeSessionModelPreference(context) ??
                managedModelPreference("claude"),
              true,
            ),
            effort: "",
          }
        : undefined,
      history === undefined,
      provider,
      context.platformToolEnvironment,
      context.platformSkillDirectories,
      context.platformToolInstructions,
      undefined,
      history,
    );
    if (!closed) stop = runtime.observe(emit);
  }).catch(() => {
    if (!closed) emit({type:"unavailable",reason:"Claude 实时连接初始化失败，请检查会话的 Provider 和模型配置。"});
  });
  return Object.assign(
    () => {
      closed = true;
      stop?.();
    },
    {
      respond: (id: string, answer: unknown) => {
        if (!stop) throw Error("Claude 实时连接尚未就绪");
        return stop.respond(id, answer);
      },
    },
  );
}

function runtimeModel(
  provider: { models: string[]; defaultModel: string | null },
  preference: { model?: string } | null | undefined,
  restore = false,
): string {
  const configured = preference && typeof preference.model === "string"
    ? preference.model
    : "";
  if (provider.models.includes(configured)) return configured;
  if (!configured && provider.defaultModel && provider.models.includes(provider.defaultModel))
    return provider.defaultModel;
  if (!configured && provider.models[0]) return provider.models[0];
  // A recovered native session may predate the Provider's current catalog.
  // Keep its exact persisted model instead of silently switching. New or
  // user-selected turns still reject a model outside the active catalog.
  if (restore && configured) return configured;
  throw Error(
    configured
      ? `所选模型 ${configured} 不在当前 Provider 的模型中`
      : "Claude Provider 没有默认模型",
  );
}

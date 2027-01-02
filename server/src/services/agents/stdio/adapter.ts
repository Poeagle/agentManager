import { type ModelChoice, type ModelSource } from '../model-source.js';
import { standbyLifetimeMs, stdioStandby } from './standby.js';
import type { ConversationUsageFrame } from '../../conversation-usage.js';
import { conversationMessageId } from '../../conversation-reader.js';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { capabilities, type AgentContext, type VerifiedExecutionInput, type AgentRuntime, type AgentDefinition, type ModelPreference } from '../types.js';
import { readModelPreference } from '../model-preferences.js';
import { contextDetails } from './context-breakdown.js';
import { Journal, verifiedTrace, searchRevision, settledTurns, storedContext, homeFor, purge, readPage, storedReceipt, storedModel } from './history.js';
import { provider } from './provider.js';
import type { Driver } from './protocol.js';
import {findExecutable} from '../management-cli.js';
import {registerApiSource} from '../api-keys.js';
import { managedProviders } from './providers.js';
import { AgentSubmissionError } from '../submission.js';
import { Runtime } from './runtime.js';

// A subscription lists explicit overrides only. Leaving the native setting
// untouched is always a separate choice, regardless of the catalog order.
function controlEfforts(levels: string[]) {
  return levels.length && levels[0] !== 'default'
    ? ['default', ...levels.filter(level => level !== 'default')]
    : levels;
}

export function stdioAdapter(
  id: string,
  label: string,
  color: string,
  driver: Driver,
  owner: ModelSource,
): AgentDefinition {
  registerApiSource(id);
  const { source, management, providers: available, metadataFor } = managedProviders(id, owner, driver.modelLimits);
  const providers: NonNullable<import('../types.js').AgentEnvironmentPort['choices']> = available;
  // Use the same model capabilities for discovery, startup and in-place changes.
  function effortsFor(selected: ModelChoice) {
    return (model: string) => controlEfforts(selected.reasoning_efforts?.[model] ?? []);
  }
  const descriptor: AgentDefinition['descriptor'] = {
    id,
    label,
    sessionHost: 'managed',
    freshInterestIntervalMs: standbyLifetimeMs - 50_000, // Allow two 25s heartbeat intervals.
    presentation: { icon: id, color, order: 30 },
    capabilities: capabilities([
      'history',
      'runtime',
      'input',
      ...(driver.supportsAttachments ? ['attachments' as const] : []),
      'stream',
      'controls',
      'usage',
      'contextBreakdown',
      'model',
      'effort',
      ...(driver.supportsQuestions === false ? [] : ['questions' as const]),
      'newConversation',
      'launch',
      'resume',
      'interrupt',
      'stopTurn',
    ]),
  };
  // A recovered platform binding may be observed before the first input.
  // Attaching viewers must never spawn a native process.
  const subscriptions = new Map<string, Set<(frame: import('../events.js').AgentStreamFrame) => void>>();
  const changes = new Map<string, Set<() => void>>();
  const key = (c: AgentContext) => JSON.stringify([c.session.id, c.nativeId, c.session.agent_environment_id]);
  function subscribe<T>(store: Map<string, Set<T>>, c: AgentContext, value: T) {
    const k = key(c),
      set = store.get(k) ?? new Set<T>();
    set.add(value);
    store.set(k, set);
    return () => {
      set.delete(value);
      if (!set.size) store.delete(k);
    };
  }
  const live = new Map<string, Runtime>();
  let draining = false;
  const get = (c: AgentContext) => {
    const runtime = c.nativeId ? live.get(c.nativeId) : undefined;
    if (
      runtime &&
      (runtime.context.session.id !== c.session.id ||
        runtime.context.session.created_by_user_id !== c.session.created_by_user_id ||
        runtime.context.session.agent_environment_id !== c.session.agent_environment_id)
    )
      throw Error('会话绑定已变化');
    return runtime;
  };
  function usageFrame(c: AgentContext): ConversationUsageFrame | undefined {
    const current = get(c);
    const receipt = current ? current.journal.receipt() : storedReceipt(id, c);
    if (!receipt?.observed_at || !c.nativeId) return;
    const { total, last, observed_at } = receipt;
    const model = current?.model ?? storedModel(id,c)?.model ?? receipt.model;
    const binding = c.session.agent_environment_id;
    const window = model && binding ? metadataFor(binding)(model).context_window ?? null : null;
    return { type: 'usage', native_id: c.nativeId, observed_at, usage: { total, last, costs: receipt.costs, window, window_source: 'catalog' } };
  }
  function restoredState(c: AgentContext): AgentRuntime {
    const page = readPage(id, c, { limit: 1 });
    const last = page?.messages.at(-1);
    let state: AgentRuntime['state'] = 'interrupted';
    if (!page) state = 'unknown';
    else if (!last) state = 'ready';
    else if (last.role === 'assistant' && last.phase === 'final') state = 'idle';
    else if (last.phase === 'error' && last.text !== '任务已停止' && last.error?.code !== 'session_closed') state = 'failed';
    return {
      source: 'managed_stdio', session_id: c.nativeId, state, reason: state,
      observed_at: new Date().toISOString(), last_activity_at: last?.timestamp ?? null,
      last_turn_ended_at: state === 'idle' ? last?.statistics?.item_at ?? null : null,
    };
  }
  const closing = new Map<string, Promise<void>>();
  async function release(c: AgentContext, shuttingDown = false) {
    const handle = c.nativeId;
    if (!handle) return;
    const runtime = get(c);
    standby.drop(handle);
    if (!runtime) return closing.get(handle);
    live.delete(handle);
    const done = runtime.close(shuttingDown).finally(() => closing.delete(handle));
    closing.set(handle, done);
    await done;
  }
  async function discard(c: AgentContext) {
    await release(c);
    purge(id, c);
  }
  async function launch(c: AgentContext, resume = false, requested?: ModelPreference, signal?: AbortSignal, executionInput?: VerifiedExecutionInput) {
    if (draining) throw Error('服务正在关闭，未启动会话');
    if (!c.projectPath || !c.session.id || !c.session.created_by_user_id)
      throw Error('缺少会话身份或工作目录');
    const item = provider(source, c);
    if (resume && c.nativeId && closing.has(c.nativeId)) await closing.get(c.nativeId);
    const existing = resume && get(c);
    if (existing) {
      await existing.start(undefined, c.actorUserId, executionInput);
      return existing;
    }
    const handle = resume ? c.nativeId : randomUUID();
    if (!handle) throw Error('会话标识缺失');
    const home = homeFor(id, handle);
    const journal = new Journal(home, !resume);
    let runtime: Runtime | undefined;
    try {
      const binding = resume ? journal.binding(c) : undefined;
      const preference = binding ?? requested ?? readModelPreference(c.session.created_by_user_id, c.session.id);
      const model = preference?.model ?? item.defaultModel;
      if (!item.models.includes(model)) throw Error('模型已不在 Provider 的可用列表');
      // Before the first input a transferred session can be detached and
      // resumed. The journal, not an in-memory flag, guards against replay.
      const history = resume && !journal.page(handle, { limit: 1 }).messages.length
        ? (await import('../../engine-transfer.js')).readEngineHistory(c.session.id, handle)
        : c.engineTransfer?.history;
      runtime = new Runtime(
        driver,
        source,
        { ...c, nativeId: handle },
        journal,
        model,
        preference?.effort ?? '',
        () => {
          if (runtime && live.get(handle) === runtime) void release(runtime.context);
        },
        usageFrame,
        driver.usesContextWindow ? model => metadataFor(item.id)(model).context_window ?? null : undefined,
        binding?.remote,
        history,
      );
      const k = key(runtime.context);
      runtime.listeners.add((frame) => {
        for (const emit of subscriptions.get(k) ?? []) emit(frame);
      });
      runtime.watchers.add(() => {
        for (const changed of changes.get(k) ?? []) changed();
      });
      live.set(handle, runtime);
      await runtime.start(signal, c.actorUserId, executionInput);
      return runtime;
    } catch (error) {
      if (live.get(handle) === runtime) live.delete(handle);
      if (runtime) await runtime.close();
      else journal.close();
      if (!resume) rmSync(home, { recursive: true, force: true });
      throw error;
    }
  }
  const standby = stdioStandby(id, (c, signal, preference) => launch(c, false, preference, signal), discard);
  const warmFresh = async (c: AgentContext) => {
    if (draining || !c.nativeId) return;
    const selection = get(c) ?? storedModel(id, c);
    if (selection) await standby.warmFresh(c, {model:selection.model, effort:selection.effort});
  };
  const messageId = (value: string) => conversationMessageId('', 'user', value);
  return {
    descriptor,
    identity: {
      read: (s) => s.native_session_id ?? null,
      purgeHistory: discard,
      providerRemoved: (s) => source.removed(s.agent_environment_id ?? ''),
      accountLabel: (s) => {
        if (!s.created_by_user_id) return;
        const choice = (s.agent_environment_id && source.authorizedChoice?.(s.created_by_user_id,s.agent_environment_id)) ||
          source.choices(s.created_by_user_id, s.agent_environment_id)
          .find((p) => p.id === s.agent_environment_id);
        return choice?.accountName ?? choice?.name;
      },
    },
    environment: {
      choices: user => providers(user).map(choice => {
        const efforts = effortsFor(choice);
        const entries = choice.models.map(model => [model, efforts(model)] as const).filter(([, levels]) => levels.length);
        return entries.length ? {...choice, reasoning_efforts: Object.fromEntries(entries)} : choice;
      }),
      canUse: (env, user) => !!source.authorizedChoice?.(user,env) || source.choices(user, env).some((p) => p.id === env),
      canControl: () => false,
    },
    management: {
      program: driver.installation && driver.command ? { ...driver.installation, command: driver.command, executable: driver.executable } : undefined,
      async initializeApiKey(keyId,user){
        const binding=owner.bindingFor(keyId);
        const choice=providers(user).find(p=>p.id===binding||p.api_key_id===keyId);
        if(!choice||!driver.command||!await findExecutable(driver.command()))throw Error('启动命令或 Key 不可用');
        metadataFor(choice.id)(choice.defaultModel);
        source.route(choice.id);
        return 'prepared';
      },
      ...management({
      agent: descriptor,
      installation: {
        status: 'unknown',
        executable: null,
        version: null,
        latestVersion: null,
        updateAvailable: false,
        installCommand: '',
        updateCommand: '',
      },
      authentication: { status: 'not_applicable', method: 'Provider', detail: '使用已授权的 API Provider' },
      actions: [],
      providers: [],
      configFiles: [],
      defaults: [],
      diagnostics: [],
      providerManagement: {
        create: false,
        delete: false,
        update: false,
        fields: [],
        actions: [],
      },
      applySemantics: {
        settings: 'new_session',
        providers: 'new_session',
        detail: '创建时选择上游 Key 和模型',
      },
      checkedAt: new Date().toISOString(),
    })},
    launch: {
      idlePool: standby.idlePool,
      warmTransfer: standby.warmTransfer,
      supportsPlatformTools: true,
      platformSkillDiscovery: 'catalog',
      mcpOnlySkills: driver.mcpOnlySkills,
      supportsInitialClientId: true,
      transferEnvironments: providers,
      supportsAccountTransfer: true,
      boundEnvironmentId: (s) => s.agent_environment_id ?? '',
      modelOptions: async (user, _project, quota, env) =>
        providers(user)
          .filter((p) => !env || p.id === env)
          .map((p) => {
            const efforts = effortsFor(p);
            return {
              agent_id: id,
              environment_id: p.id,
              name: p.name,
              default_model_id: p.defaultModel,
              models: p.models.map((model_id) => ({ model_id, reasoning_efforts: efforts(model_id), service_tiers: [] })),
              ...(quota ? { quota: { status: 'unknown' as const, windows: [] } } : {}),
            };
          }),
      validateSelection: async (user, _project, s) => {
        const p = providers(user).find((item) => item.id === s.environment_id);
        const model = s.model_id ?? p?.defaultModel;
        if (!p || !model || !p.models.includes(model) || s.service_tier ||
            (s.reasoning_effort && !effortsFor(p)(model).includes(s.reasoning_effort)))
          return { error: '无权使用所选 Provider 或模型配置不可用' };
        return { preference: { model, effort: s.reasoning_effort || '' } };
      },
      prepare: async (c, task, resume, clientId, executionInput) => {
        const blank = !resume && !task && c.engineTransfer?.sourceNativeId
          ? await standby.fresh(c, c.engineTransfer.preference) : undefined;
        const runtime = blank ?? await launch(c, resume, c.engineTransfer?.preference, undefined, executionInput);
        const nativeId = runtime.context.nativeId!;
        if (!resume && task.trim()) {
          const identity = clientId ?? randomUUID();
          const initialMessageId = messageId(identity);
          try {
            await runtime.submit(task, initialMessageId, identity, c.actorUserId, [], executionInput);
          } catch (e) {
            await discard(runtime.context);
            throw e;
          }
          return { nativeId, initialMessageId };
        }
        return { nativeId };
      },
    },
    history: {
      searchRevision: (c) => searchRevision(id, c),
      read: async (c, q) => readPage(id, c, q),
    },
    statistics: {read:async()=>[], settledTurns:c=>settledTurns(id,c),
      callTrace:driver.callTrace ? c=>verifiedTrace(id,c,driver.callTrace!) : undefined},
    telemetry: {
      contextBreakdown: async (c) => {
        const runtime = get(c);
        const receipt = runtime ? runtime.journal.contextReceipt() : storedContext(id, c);
        const model = runtime?.model ?? storedModel(id,c)?.model ?? receipt?.model;
        const environment = c.session.agent_environment_id;
        const window = model && environment ? metadataFor(environment)(model).context_window ?? null : null;
        return contextDetails(receipt, window);
      },
      read: async (c) => {
        const frame = usageFrame(c);
        return { usage: frame?.usage ?? null, observed_at: frame?.observed_at ?? null };
      },
    },
    runtime: {
      read: async (c) => get(c)?.state() ?? restoredState(c),
      liveExecution: (_, native) => live.get(native)?.state().state,
      subscribe: (c, changed) => subscribe(changes, c, changed),
    },
    controls: {
      validate: async (c, raw) => {
        const value = raw as Partial<ModelPreference> | null;
        const selected = provider(source, c);
        const efforts = value?.model ? effortsFor(selected)(value.model) : [];
        if (
          !value ||
          typeof value.model !== 'string' ||
          !selected.models.includes(value.model) ||
          (value.effort !== '' && !efforts.includes(value.effort ?? '')) ||
          value.service_tier !== undefined ||
          (value.provider !== undefined && value.provider !== selected.name)
        )
          throw Error('请从当前 Provider 选择可用的模型和推理强度，不支持调整服务档位');
        return { model: value.model, effort: value.effort || efforts[0] || '' };
      },
      apply: async (c, value) => {
        if (!c.nativeId || !provider(source, c).models.includes(value.model)) throw Error('模型不可用');
        const runtime = get(c);
        if (runtime?.model !== value.model) standby.drop(c.nativeId);
        if (runtime) runtime.selectModel(value.model, value.effort);
        else {
          const journal = new Journal(homeFor(id, c.nativeId));
          try {
            journal.selectModel(c, value.model, value.effort);
          } finally {
            journal.close();
          }
        }
        if (c.actorUserId) void warmFresh(c).catch(() => {});
        return value;
      },
      confirmed: (_context, value, data) =>
        data.loaded &&
        value.model === data.model &&
        (value.effort || 'default') === (data.effort || 'default') &&
        !value.service_tier &&
        (!value.provider || value.provider === data.provider),
      read: async (c) => {
        const runtime = get(c);
        const {created_by_user_id: owner,agent_environment_id: binding}=c.session;
        const existing=owner && binding && (!c.environmentAccess || c.environmentAccess(binding))
          ? source.authorizedChoice?.(owner,binding) : undefined;
        const selected=existing && !source.choices(owner!,existing.id).length
          ? {...existing,models:[],defaultModel:''} : provider(source,c);
        const preference = runtime ?? storedModel(id, c);
        const model = preference?.model ?? null;
        const efforts = effortsFor(selected);
        const metadata = metadataFor(selected.id);
        const choices = selected.models.map((model) => {
          const levels = efforts(model);
          return {
            model,
            name: model,
            description: '',
            ...metadata(model),
            efforts: levels.map((value) => ({
              value,
              description: value === 'default' ? '沿用客户端和 Provider 默认值' : '从下一轮消息开始使用',
            })),
            defaultEffort: levels[0] ?? '',
          };
        });
        const frame = usageFrame(c);
        const current = choices.find((item) => item.model === model);
        return {
          model,
          effort: current?.efforts.find((item) => item.value === preference?.effort)?.value ||
            current?.defaultEffort || null,
          provider: selected.name,
          cwd: c.projectPath,
          cli_version: null,
          engine_version: null,
          installed_cli_version: null,
          git: null,
          state: runtime?.state().state ?? null,
          permission: null,
          approval: null,
          service_tier: null,
          usage: frame?.usage ?? null,
          limits: [],
          usage_observed_at: frame?.observed_at ?? null,
          models: choices,
          loaded: !!model && choices.length > 0,
          warning: choices.length ? null : '订阅账号模型目录暂不可用，请稍后刷新',
          native_id: c.nativeId!,
          checked_at: new Date().toISOString(),
        };
      },
    },
    input: {
      supportsIdleHandoff: true,
      browserInput: driver.browserInput,
      supportsProjectAutomation: driver.supportsProjectAutomation,
      supportsImmediate: !!driver.steer,
      supportsClientIdentity: true,
      messageId,
      submit: async (c, text, clientId, attachments, options) => {
        if (draining || (attachments?.length && !driver.supportsAttachments) || options?.afterCurrentTurn) return false;
        provider(source, c);
        const automation = driver.supportsProjectAutomation ? options?.projectAutomation : undefined;
        const executionInput = automation ?? options?.directBrowser;
        const actor = c.actorUserId ?? automation?.userId;
        const runtime =
          get(c) ??
          (await launch(
            { ...c, actorUserId:actor, ...(await (await import('../session.js')).sessionPlatformTools(c.session)) },
            true, undefined, undefined, executionInput,
          ));
        const identity = clientId ?? randomUUID();
        if (attachments?.some(item => item.kind === 'image')) {
          const inputs = metadataFor(c.session.agent_environment_id!)(runtime.model).input_modalities;
          if (inputs?.length && !inputs.includes('image'))
            throw new AgentSubmissionError('当前模型不支持图片，请切换到支持图片输入的模型', 'rejected');
        }
        const accepted = await runtime.submit(text, messageId(identity), identity, actor, attachments, executionInput);
        if (accepted && c.actorUserId) void warmFresh(c).catch(() => {});
        return accepted;
      },
    },
    stream: {
      scope: (c) => c.session.id ?? '',
      observe: (c, emit) => {
        const runtime = get(c);
        if (runtime) {
          emit(runtime.snapshot());
          const progress = runtime.progressFrame();
          if (progress && c.streamFormat !== 'state') emit(progress);
        }
        else
          emit({
            type: 'snapshot',
            messages: readPage(id, c, { limit: 32 })?.messages ?? [],
            connected: true,
            interactions: [],
            activities: [],
            compaction: null,
            busy: false,
            turn_id: null,
            started_at: null,
            completed_at: null,
            stage: 'idle',
          });
        if (c.streamFormat !== 'state') {
          const frame = usageFrame(c);
          if (frame) emit(frame);
        }
        return Object.assign(subscribe(subscriptions, c, emit), {
          respond: (id: string, answer: unknown) => {
            const current = get(c);
            if (!current) throw Error('会话未连接');
            current.respond(id, answer);
          },
        });
      },
      shutdown: async () => {
        try {
          await standby.close();
          await Promise.all([...closing.values(), ...[...live.values()].map((r) => release(r.context, true))]);
        } finally { draining = false; }
      },
    },
    lifecycle: {
      hasActiveTurns: () => [...live.values()].some(runtime => runtime.snapshot().busy),
      drainForShutdown: async signal => {
        draining = true;
        if (signal.aborted) return;
        const active = [...live.values()].filter(r => r.snapshot().busy);
        if (!active.length) return;
        await new Promise<void>(resolve => {
          const check = () => {
            if (!signal.aborted && active.some(r => r.snapshot().busy)) return;
            signal.removeEventListener('abort', check);
            for (const runtime of active) runtime.watchers.delete(check);
            resolve();
          };
          signal.addEventListener('abort', check, {once:true});
          for (const runtime of active) runtime.watchers.add(check);
        });
      },
      release,
      warmOnAutomaticSwitch: true,
      warmFresh,
      discardFresh: discard,
      prepareFresh: async (c, preference) => {
        const selection = preference ?? get(c) ?? storedModel(id, c);
        const requested = selection && {model:selection.model, effort:selection.effort};
        const blank = await standby.fresh(c, requested);
        return (blank ?? await launch(c, false, requested)).context.nativeId!;
      },
      async detachIdleForReplacement(c) {
        const runtime = get(c);
        if (!runtime || runtime.snapshot().busy) return release(c);
        // release removes the live binding synchronously. The closing map
        // fences both resume (rollback) and purge until the process exits.
        void release(c).catch(() => console.warn('Idle Agent shutdown failed'));
      },
      interrupt: release,
      stopTurn: async (c, turn) => (await get(c)?.interrupt(turn)) ?? false,
    },
  };
}

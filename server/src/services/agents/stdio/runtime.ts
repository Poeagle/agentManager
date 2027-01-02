import { onEnvironmentChange } from '../environment-access.js';
import type { ModelSource } from '../model-source.js';
import type { ConversationUsageFrame } from '../../conversation-usage.js';
import { TurnUsage } from './usage.js';
import { getDb } from '../../../db/index.js';
import { isAdmin } from '../../../auth.js';
import { conversationMessageId } from '../../conversation-reader.js';
import { platformChannelRole, platformRecordGuidance } from '../../../shared/conversation-context.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { toolPath } from '../management-cli.js';
import { ActivityCommands, redactText, activityArgumentsPreview, activityResultPreview, activityLabelPreview, type ConversationActivity } from '../../conversation-activity.js';
import { encodeConversationImages, formatConversationInput, type ConversationAttachment, type ConversationImage } from '../../conversation-attachments.js';
import { approvalDecision, questionAnswer, type ConversationInteraction } from '../../conversation-interactions.js';
import type { AgentContext, VerifiedExecutionInput, AgentMessage, AgentRuntime, ModelPreference } from '../types.js';
import type { AgentStreamFrame, AgentStreamSnapshot } from '../events.js';
import { AgentSubmissionError, submissionFailure } from '../submission.js';
import { Journal } from './history.js';
import { openGateway, provider, type Gateway } from './provider.js';
import type { Driver, Events, ExecutionMode, Interaction, ToolUpdate } from './protocol.js';
import { Rpc } from './rpc.js';

const now = () => new Date().toISOString();
type Pending = { card: ConversationInteraction; interaction: Interaction; rpcId: string | number };
function initialPrompt(context: AgentContext, history?: string) {
  return [context.platformSkillInstructions, context.projectMoveBrief, history && `以下为已迁移的公开历史，仅供参考。请以最后的新消息为准。\n<history>\n${history}\n</history>`].filter(Boolean).join('\n\n');
}

export class Runtime implements Events {
  private rpc?: Rpc;
  private executionMode?: ExecutionMode;
  private contextWindow?: number | null;
  private gateway?: Gateway;
  private unwatch?: () => void;
  private stale = false;
  private disposeProgram?: () => Promise<void>;
  private remote = '';
  private starting?: Promise<void>;
  private stopping?: Promise<void>;
  private turn?: string;
  private actor?: string;
  private steering = false;
  private usage?: TurnUsage;
  private started: string | null = null;
  private ended: string | null = null;
  private failure = '';
  private interrupted = false;
  private retired = false;
  private interactions = new Map<string, Pending>();
  private commands = new ActivityCommands();
  private launchExecutable?: string;
  private activities: ConversationActivity[] = [];
  private messages: AgentMessage[];
  private output?: AgentMessage;
  private previewing = false;
  private summary = '';
  private summaryTimer?: NodeJS.Timeout;
  private progress?: {label: string; writePreview?: string};
  private providerError = '';
  private idleTimer?: NodeJS.Timeout;
  private interruptTimer?: NodeJS.Timeout;
  private prefix: string;
  private startupTurn?: string;
  private turnEffort = '';
  readonly listeners = new Set<(frame: AgentStreamFrame) => void>();
  readonly watchers = new Set<() => void>();
  constructor(
    private driver: Driver,
    private source: ModelSource,
    readonly context: AgentContext,
    readonly journal: Journal,
    public model: string,
    public effort: string,
    private onIdle: () => void,
    private usageFrame: (context: AgentContext) => ConversationUsageFrame | undefined,
    private resolveWindow?: (model: string) => number | null,
    remote?: string,
    history?: string,
  ) {
    this.remote = remote ?? '';
    const page = journal.page(context.nativeId!, { limit: 32, includeContext:true });
    this.messages = page.messages;
    // Native history has the launch catalog. Send only revised guidance and channel role on resume.
    if (this.messages.length) {
      const saved = page.startup_context?.find(message => message.id === 'startup:platform')?.text ?? '';
      const current = context.platformSkillInstructions ?? '';
      this.prefix = [platformRecordGuidance, platformChannelRole].map(read => {
        const value = read(current);
        return value && value !== read(saved) ? value : '';
      }).filter(Boolean).join('\n\n');
    } else {
      this.prefix = initialPrompt(context, history);
    }
  }
  isBlank() {
    return !!this.rpc && !!this.remote && !this.retired && !this.stopping && !this.starting &&
      !this.turn && !this.messages.length && !this.interactions.size && !this.failure &&
      this.launchExecutable === this.driver.command?.();
  }
  renewBlank() {
    if (!this.isBlank()) return false;
    // The runtime also has its own idle deadline, independent of the pool.
    this.idleTimer?.refresh();
    return true;
  }
  activateBlank(c: AgentContext, preference?: ModelPreference) {
    const current = this.context;
    if (!this.isBlank() || current.session.id !== c.session.id || current.projectPath !== c.projectPath ||
        current.session.created_by_user_id !== c.session.created_by_user_id ||
        current.session.project_id !== c.session.project_id || c.projectMoveBrief ||
        current.session.agent_environment_id !== c.session.agent_environment_id ||
        current.platformToolEnvironment?.AGENT_MANAGER_MCP_URL !== c.platformToolEnvironment?.AGENT_MANAGER_MCP_URL ||
        current.platformToolEnvironment?.AGENT_MANAGER_COLLABORATION_SESSION !== c.platformToolEnvironment?.AGENT_MANAGER_COLLABORATION_SESSION)
      return false;
    const item = provider(this.source, c);
    if (!item.models.includes(this.model) || this.model !== (preference?.model ?? item.defaultModel) ||
        !this.gateway?.matchesProtocol()) return false;
    if (preference && preference.effort !== this.effort) this.selectModel(this.model, preference.effort);
    // The gateway and subscription closures retain this exact context object.
    current.session = c.session;
    current.environmentAccess = c.environmentAccess;
    current.platformSkillInstructions = c.platformSkillInstructions;
    this.prefix = initialPrompt(c,c.engineTransfer?.history);
    this.scheduleIdle();
    return true;
  }
  state(): AgentRuntime {
    const state = this.interactions.size
      ? 'waiting_for_input'
      : this.turn
        ? 'running'
        : this.interrupted
          ? 'interrupted'
          : this.failure
            ? 'failed'
            : 'idle';
    return {
      source: 'managed_stdio',
      session_id: this.context.nativeId,
      state,
      reason: state,
      observed_at: now(),
      last_activity_at: this.ended ?? this.started,
      last_turn_ended_at: this.ended,
      // A stop-and-wait can race the final frame. Only this exact idle
      // turn may authorize a subsequent brief or new conversation.
      completed_turn_id: this.ended ? (this.messages.at(-1)?.turn_id ?? undefined) : undefined,
      pending_question_count: this.interactions.size,
    };
  }
  snapshot(): AgentStreamSnapshot {
    return {
      type: 'snapshot',
      messages: this.output ? [...this.messages, this.output] : this.messages,
      ...this.streamState(),
    };
  }
  private streamState(): Omit<AgentStreamSnapshot, 'type' | 'messages'> {
    return {
      interactions: [...this.interactions.values()].map((v) => v.card),
      activities: this.activities,
      compaction: null,
      busy: !!this.turn,
      connected: true,
      turn_id: this.turn ?? null,
      started_at: this.started,
      completed_at: this.ended,
      progress_label: this.progress?.label,
      write_preview: this.progress?.writePreview,
      stage: !this.turn
        ? 'idle'
        : this.output
          ? 'answering'
          : this.activities.some((a) => a.status === 'running')
            ? 'tools'
            : 'waiting',
    };
  }
  private publish(state = true) {
    const snapshot = this.snapshot();
    for (const emit of this.listeners) emit(snapshot);
    if (state) for (const changed of this.watchers) changed();
  }
  private scheduleIdle() {
    clearTimeout(this.idleTimer);
    if (!this.turn && !this.retired) this.idleTimer = setTimeout(this.onIdle, 300000).unref();
  }
  // A live turn keeps its own process and single-model binding. Reconnect the
  // same native session only when the next input actually needs another model.
  selectModel(model: string, effort: string) {
    this.journal.selectModel(this.context, model, effort);
    this.effort = effort;
    this.model = model;
  }
  async start(signal?: AbortSignal, actor?: string, executionInput?: VerifiedExecutionInput) {
    if (this.stopping) await this.stopping;
    if (this.retired) throw Error('会话已释放');
    if (this.starting) return this.starting;
    if (this.rpc) return;
    this.executionMode = this.driver.executionMode?.(this.context, actor, executionInput);
    this.starting = this.connect(signal, actor, executionInput);
    try {
      await this.starting;
    } finally {
      this.starting = undefined;
    }
  }
  private async connect(signal?: AbortSignal, actor?: string, input?: VerifiedExecutionInput) {
    const home = this.journal.home;
    const env = {
      HOME: home,
      XDG_CONFIG_HOME: join(home, '.config'),
      XDG_CACHE_HOME: join(home, '.cache'),
      XDG_DATA_HOME: join(home, '.local', 'share'),
      XDG_STATE_HOME: join(home, '.local', 'state'),
      PATH: toolPath(),
      LANG: process.env.LANG || 'C.UTF-8',
      SHELL: process.env.SHELL || '/bin/sh',
    };
    const gateway = (this.gateway = await openGateway(
      this.source,
      this.context,
      this.model,
      () => this.usage,
      () => {
        const turn = this.turn;
        // A delegated request can share this gateway during a tool call.
        // Only the root driver may commit a message to this conversation.
        if (!turn || this.activities.some((activity) => activity.status === 'running')) return;
        this.providerError = '';
        return {
          startup: this.startupTurn !== turn ? undefined : (instructions) => {
            if (this.startupTurn !== turn) return;
            this.startupTurn = undefined;
            const records: AgentMessage[] = [];
            const timestamp = now();
            if (instructions.trim()) records.push({
              id: 'startup:system', role: 'user', timestamp, sequence: 0,
              startup_kind: 'system', text: redactText(instructions),
            });
            const platform = this.context.platformSkillInstructions;
            if (platform && platform.length <= 256 * 1024) records.push({
              id: 'startup:platform', role: 'user', timestamp, sequence: 1, text: redactText(platform),
            });
            try { this.journal.saveStartup(records); } catch { /* Optional history must not reject the prompt. */ }
          },
          progress: (label, writePreview) => {
            if (this.turn !== turn || (this.progress?.label === label && this.progress.writePreview === writePreview)) return;
            this.progress = {label, writePreview};
            const state = this.streamState();
            for (const emit of this.listeners) emit({ type: 'patch', upserts: [], deltas: [], state });
          },
          thinking: (text) => {
            if (this.turn !== turn || this.output?.text || this.summary.length >= 65536) return;
            const first = !this.summary;
            this.summary += text.slice(0, 65536 - this.summary.length);
            if (first) this.flushSummary();
            else this.summaryTimer ??= setTimeout(() => this.flushSummary(), 100).unref();
          },
          preview: this.driver.completedMessagesOnly
            ? (text) => {
                if (this.turn !== turn || (this.output?.text && !this.previewing)) return;
                this.previewing = true;
                this.appendText(text);
              }
            : undefined,
          failed: (message) => {
            if (this.turn === turn) this.providerError ||= message;
          },
        };
      },
      () => this.turn ? this.turnEffort : this.effort,
      () => this.actor,
      this.driver.nativeMessages,
      {
        directClient: this.driver.directClient && (() => !this.retired &&
          (!this.driver.requiresOwnedProject || (!!actor && actor === this.context.session.created_by_user_id &&
            !!this.context.session.project_id && isAdmin(actor) &&
            !!getDb().prepare('SELECT 1 FROM projects WHERE id=? AND path=? AND owner_id=?')
              .get(this.context.session.project_id,this.context.projectPath,actor))) &&
          this.driver.directClient!(this.executionMode) && this.executionMode === this.driver.executionMode?.(this.context,actor,input)),
        active: () => !!this.turn && !this.interrupted,
        proxyReason: this.executionMode?.startsWith('sandbox') ? 'sandbox-network' : this.driver.proxyReason,
        nativeGemini: this.driver.nativeGemini,
      },
    ));
    try {
      this.stale = false;
      if (gateway.direct) this.unwatch = onEnvironmentChange(() => {
        try { if (gateway.matchesProtocol()) return; } catch { /* revoked */ }
        this.stale = true;
        if (!this.turn && !this.starting) void this.disconnect();
      });
      this.contextWindow = this.resolveWindow?.(gateway.model);
      const setup = {
        contextWindow: this.contextWindow,
        context: this.context, home, env, gateway, executionMode: this.executionMode, remote: this.remote || undefined,
        events: this, active: () => !!this.turn && !this.interrupted && this.gateway === gateway,
      };
      signal?.throwIfAborted();
      // A prewarmed process can only be claimed while its launch setting still matches.
      this.launchExecutable = this.driver.command?.();
      const program = await this.driver.program(setup);
      if (this.retired || this.gateway !== gateway) {
        await program.dispose?.();
        throw Error('会话已释放');
      }
      this.disposeProgram = program.dispose;
      signal?.throwIfAborted();
      const rpc = (this.rpc = new Rpc(
        program,
        this.context.projectPath!,
        (method, p, id) => {
          if (this.rpc !== rpc) return;
          // ACP load may replay the whole transcript before the handshake completes.
          if (this.starting && id === undefined) return;
          const handled = this.driver.receive(this, method, p, id, this.remote);
          if (!handled && id !== undefined)
            rpc.send({ id, error: { code: -32601, message: 'Unsupported request' } });
        },
        () => {
          if (this.rpc !== rpc) return;
          if (this.turn) this.finish(this.turn, '进程已断开，请检查历史后再继续');
          void this.disconnect();
          this.scheduleIdle();
        },
      ));
      // No user input can have been submitted during initialization or resume.
      const stop = () => { void this.disconnect(); };
      signal?.addEventListener('abort', stop, {once:true});
      const remote = await this.driver.start(rpc, setup).finally(() => signal?.removeEventListener('abort', stop)).catch((error) => {
        if (error instanceof AgentSubmissionError)
          throw new AgentSubmissionError('Agent 启动失败，请检查运行程序和版本，消息未发送', 'rejected');
        throw error;
      });
      if (this.rpc !== rpc || this.retired) throw Error('会话启动已中断');
      if (!this.remote)
        this.journal.bind({
          owner: this.context.session.created_by_user_id!,
          remote,
          model: gateway.model,
          effort: this.effort,
          environment: this.context.session.agent_environment_id!,
        });
      this.remote = remote;
      this.scheduleIdle();
    } catch (error) {
      await this.disconnect();
      throw error;
    }
  }
  private async disconnect() {
    if (this.stopping) return this.stopping;
    const rpc = this.rpc,
      gateway = this.gateway;
    this.rpc = undefined;
    this.unwatch?.();
    this.unwatch = undefined;
    this.gateway = undefined;
    clearTimeout(this.idleTimer);
    const dispose = this.disposeProgram;
    this.disposeProgram = undefined;
    // Let the native session release its broker and file locks before removing
    // the adapter's private runtime directory. Sibling connections may stay up.
    this.stopping = Promise.all([rpc?.stop(), gateway?.close()]).then(() => {}).finally(dispose);
    try {
      await this.stopping;
    } finally {
      this.stopping = undefined;
    }
  }
  async close(shuttingDown = false) {
    this.retired = true;
    if (this.turn) this.finish(this.turn, shuttingDown ? '服务关闭，本轮执行中断。请核对已完成的工具操作后再继续。' : '会话已关闭');
    await this.disconnect();
    await this.starting?.catch(() => {});
    this.watchers.clear();
    this.listeners.clear();
    this.commands.clear();
    this.journal.close();
  }
  private flushSummary() {
    clearTimeout(this.summaryTimer);
    this.summaryTimer = undefined;
    if (!this.turn || !this.summary || this.output?.text) return;
    const text = redactText(this.summary);
    this.output = {
      id: this.output?.id ?? conversationMessageId('', 'assistant', randomUUID()),
      turn_id: this.turn, timestamp: this.output?.timestamp ?? now(),
      role: 'assistant', text: '', streaming: true, phase: 'commentary',
      content_blocks: [{type:'thinking', index:0, text}],
    };
    for (const emit of this.listeners)
      emit({type:'patch', upserts:[this.output], deltas:[], state:this.streamState()});
  }
  private endSummary() {
    if (this.summaryTimer) this.flushSummary();
    this.summary = '';
  }
  progressFrame(): AgentStreamFrame | undefined {
    if (!this.turn || !this.context.nativeId || !this.usage) return;
    const progress = this.usage.progress(this.turn, this.started);
    if (!progress.tokens) return;
    const previous = this.messages.at(-1);
    const step = previous?.phase === 'commentary' && previous.turn_id === this.turn
      ? { ...this.usage.interval(), segment_id: this.turn, after_message_id: previous.id,
          after_sequence: previous.sequence ?? null, start_at: previous.statistics?.item_at ?? null }
      : undefined;
    return { type: 'progress_statistics', native_id: this.context.nativeId, progress: { ...progress, step } };
  }
  private reportProgress() {
    const frame = this.progressFrame();
    if (frame) for (const emit of this.listeners) emit(frame);
  }
  text(value: string) {
    if (!this.turn || !value) return;
    // The SDK's committed message replaces its transient preview in place.
    if (this.previewing && this.output) {
      this.previewing = false;
      if (value.length > 2 * 1024 * 1024) throw Error('输出超过上限');
      if (this.output.text !== value) {
        this.output = { ...this.output, text: value };
        this.publish(false);
      }
      return;
    }
    this.appendText(value);
  }
  private appendText(value: string) {
    this.endSummary();
    const clearProgress = !!this.progress;
    this.progress = undefined;
    const previous = this.output;
    if ((previous?.text.length ?? 0) + value.length > 2 * 1024 * 1024) throw Error('输出超过上限');
    this.output = {
      id: previous?.id ?? conversationMessageId('', 'assistant', randomUUID()),
      turn_id: this.turn,
      timestamp: previous?.timestamp ?? now(),
      role: 'assistant',
      text: (previous?.text ?? '') + value,
      ...(previous?.content_blocks ? {content_blocks: previous.content_blocks} : {}),
      streaming: true,
      phase: 'final',
    };
    if (previous?.text) {
      for (const emit of this.listeners)
        emit({
          type: 'patch',
          upserts: [],
          ...(clearProgress ? { state: this.streamState() } : {}),
          deltas: [{ id: previous.id, offset: previous.text.length, text: value }],
        });
    } else this.publish(false);
  }
  error(reason: string) {
    this.failure = reason;
  }
  activity(id: string, update: ToolUpdate) {
    if (!this.turn || typeof id !== 'string' || !id) return;
    this.progress = undefined;
    this.previewing = false;
    const old = this.activities.find((a) => a.id === id);
    if (!old) {
      this.usage?.tool(id);
      this.commitCommentary();
      this.reportProgress();
    }
    // ACP may replace a tool title with a path and send metadata-only patches after completion.
    const name = old?.tool_name || activityLabelPreview(update.name);
    const status = old && old.status !== 'running' ? old.status : update.status ?? 'running';
    let input = update.input;
    if (typeof input === 'string') {
      try { input = JSON.parse(input); } catch { /* plain text */ }
    }
    const args = activityArgumentsPreview(input);
    const fields = input && typeof input === 'object' ? input as Record<string, unknown> : {};
    const cmd = fields.command ?? fields.cmd ?? (typeof input === 'string' && /^(bash|shell|exec)$/i.test(name) ? input : undefined);
    const command = typeof cmd === 'string' ? cmd : undefined;
    const preview = command === undefined ? old?.command_preview :
      args?.endsWith('…') ? this.commands.preview(command, fields.cwd ?? fields.workdir, old?.command_preview) : undefined;
    const detail = command ?? fields.path ?? fields.filePath ?? fields.file_path ?? fields.pattern ?? fields.query;
    const summary = preview ? preview.head + (preview.tail ? '…' : '') :
      activityResultPreview(detail) || old?.input_preview;
    this.activities = [
      ...this.activities.filter((a) => a.id !== id).slice(-49),
      {
        id,
        label: command ? '运行命令 · ' + activityLabelPreview(command) : old?.tool_name ? old.label : name || '工具',
        tool_name: name || undefined,
        arguments_preview: args ?? old?.arguments_preview,
        input_preview: summary,
        command_preview: preview,
        result_preview: activityResultPreview(update.result) ?? old?.result_preview,
        status,
        after_message_id: old?.after_message_id ?? this.messages.at(-1)?.id ?? null,
        turn_id: this.turn,
        started_at: old?.started_at ?? now(),
        completed_at: status === 'running' ? null : old?.completed_at ?? now(),
        duration_ms: null,
      },
    ];
    this.publish(false);
  }
  ask(rpcId: number | string, interaction: Interaction) {
    if (!this.turn || this.interactions.size >= 20) throw Error('没有可交互的任务');
    // A sandboxed worker may have the same actor as an authorized host turn.
    // Drivers without execution modes retain their project approval policy.
    if (
      interaction.card.kind === 'command' &&
      this.rpc &&
      this.actor &&
      (this.driver.executionMode
        ? this.executionMode === 'host' || this.executionMode?.startsWith('sandbox-read:')
        : this.context.session.project_id) &&
      this.actor === this.context.session.created_by_user_id &&
      isAdmin(this.actor)
    ) {
      let result;
      try {
        result = interaction.answer({ decision: 'accept' });
      } catch {
        /* No single-use approval option. */
      }
      if (result) {
        if (interaction.reply) interaction.reply(result);
        else this.rpc.send({ id: rpcId, result });
        return;
      }
    }
    const id = randomUUID();
    this.interactions.set(id, {
      interaction,
      rpcId,
      card: { ...interaction.card, id, turn_id: this.turn, blocking: true, submitted: false },
    });
    this.publish();
  }
  cancelQuestion(id: string) {
    for (const [key, item] of this.interactions)
      if (item.interaction.requestId === id) this.interactions.delete(key);
    this.publish();
  }
  respond(id: string, value: unknown) {
    const pending = this.interactions.get(id);
    if (!pending || !this.rpc) throw Error('交互已结束');
    const answer = pending.card.kind === 'question'
      ? questionAnswer(pending.card, value)
      : { decision: approvalDecision(value) };
    const result = pending.interaction.answer(answer);
    if (pending.interaction.reply) pending.interaction.reply(result);
    else this.rpc.send({ id: pending.rpcId, result });
    this.interactions.delete(id);
    this.publish();
  }
  private append(message: AgentMessage) {
    if (message.role === 'assistant' && message.turn_id && this.usage) {
      message.statistics = message.phase === 'commentary'
        ? this.usage.finishStep(message.turn_id, message.id, this.started, now())
        : this.usage.snapshot(message.turn_id, message.id, this.started, now());
    }
    const sequence = this.journal.save(message, this.usage?.last, this.gateway?.model, this.usage?.visible);
    if (message.statistics) message.statistics.sequence = sequence;
    message = { ...message, sequence };
    this.messages = [...this.messages.slice(-31), message];
  }
  private commitCommentary() {
    this.endSummary();
    if (this.output) {
      this.append({ ...this.output, streaming: false, phase: 'commentary' });
      this.output = undefined;
    }
  }
  private async steer(message: AgentMessage, prompt: string, images: ConversationImage[], actor?: string, executionInput?: VerifiedExecutionInput) {
    const turn = this.turn, rpc = this.rpc;
    // A second writer must not inherit the first writer's automatic tool approvals.
    if (!turn || !rpc || !this.driver.steer || this.interrupted || this.interactions.size ||
        this.actor !== actor || this.executionMode !== this.driver.executionMode?.(this.context, actor, executionInput) ||
        this.steering || this.stale || this.retired) return false;
    if (!this.gateway?.matchesProtocol()) return false;
    message.turn_id = turn;
    this.journal.reserveInput(message);
    this.steering = true;
    let confirmed = false;
    try {
      await this.driver.steer(rpc, prompt, images, () => {
        if (this.turn !== turn || this.rpc !== rpc || confirmed) return;
        this.commitCommentary();
        const sequence = this.journal.confirmInput(message);
        this.messages = [...this.messages.slice(-31), { ...message, sequence }];
        confirmed = true;
        this.steering = false;
        this.publish(false);
      });
      if (!confirmed) throw new AgentSubmissionError('未确认本轮追问是否已提交', 'unknown');
      return true;
    } catch (error) {
      if (error instanceof AgentSubmissionError && error.submission === 'rejected')
        this.journal.discardReservation(message.id);
      throw submissionFailure(error, true);
    } finally {
      this.steering = false;
    }
  }
  async submit(text: string, id: string, clientId: string, actor?: string, attachments: ConversationAttachment[] = [], executionInput?: VerifiedExecutionInput) {
    const prior = this.journal.prior(id);
    if (prior) {
      if (prior.message.role !== 'user' || prior.message.text !== text ||
          JSON.stringify(prior.message.attachments ?? []) !== JSON.stringify(attachments))
        throw new AgentSubmissionError('消息标识已被其他内容使用', 'rejected');
      if (!prior.accepted) throw new AgentSubmissionError('上次提交结果未知，请先核对历史', 'unknown');
      return true;
    }
    const activeTurn = this.turn;
    if (activeTurn && !this.driver.steer) return false;
    let images: ConversationImage[] = [];
    if (attachments.some(item => item.kind === 'image')) {
      try { images = await encodeConversationImages(attachments); }
      catch { throw new AgentSubmissionError('图片不可用，请重新上传', 'rejected'); }
      if (this.turn !== activeTurn || this.retired) return false;
    }
    const message: AgentMessage = {
      id, text, client_id: clientId, role: 'user', timestamp: now(),
      ...(attachments.length ? { attachments } : {}),
    };
    const body = formatConversationInput(text, attachments);
    if (activeTurn) return this.steer(message, body, images, actor, executionInput);
    try {
      if (!provider(this.source, this.context).models.includes(this.model))
        throw Error('模型已停用，请切换到可用模型');
      // Steering stays on the live turn. Before a new turn, a prepared or resumed
      // process must still match the sender's privileges and the model settings.
      const mode = this.driver.executionMode?.(this.context, actor, executionInput);
      if (this.gateway && !this.starting && (this.stale ||
          (this.gateway.direct && actor !== this.context.session.created_by_user_id) ||
          this.launchExecutable !== this.driver.command?.() || !this.gateway.matchesProtocol() || this.gateway.model !== this.model || this.executionMode !== mode ||
          this.contextWindow !== this.resolveWindow?.(this.model)))
        await this.disconnect();
      await this.start(undefined, actor, executionInput);
      if (this.executionMode !== this.driver.executionMode?.(this.context, actor, executionInput)) {
        await this.disconnect();
        throw Error('执行权限已变化，请重新发送');
      }
      if (this.stale || (this.gateway?.direct && actor !== this.context.session.created_by_user_id) ||
          this.gateway?.model !== this.model || !this.gateway.matchesProtocol()) throw Error('模型设置已变化，请重新发送');
    } catch (e) {
      throw submissionFailure(e, false);
    }
    if (this.turn || !this.rpc || this.retired) return false;
    if (images.length && this.driver.canSendImages?.(this.rpc) === false)
      throw new AgentSubmissionError('当前引擎版本未启用图片输入，请升级或切换引擎', 'rejected');
    const turn = randomUUID();
    const timestamp = now();
    if (!this.messages.length) this.startupTurn = turn;
    this.append({ ...message, timestamp, turn_id: turn });
    this.actor = actor;
    // An edit during generation must not change subsequent tool calls in this turn.
    this.turnEffort = this.effort;
    this.usage = new TurnUsage(() => {
      if (this.turn === turn) this.reportProgress();
    }, turn);
    clearTimeout(this.idleTimer);
    this.turn = turn;
    this.started = timestamp;
    this.ended = null;
    this.failure = '';
    this.providerError = '';
    this.interrupted = false;
    this.commands.clear();
    this.activities = [];
    const prompt = this.prefix ? this.prefix + '\n\n' + body : body;
    this.prefix = '';
    this.publish();
    const { accepted, finished } = this.driver.submit(this.rpc, this.remote, prompt, images);
    void finished.then(
      () => this.finish(turn),
      (err) => {
        this.finish(turn, 'Agent 未能完成请求，请检查 Provider 或运行环境');
        if (err instanceof AgentSubmissionError) {
          void this.disconnect();
          this.scheduleIdle();
        }
      },
    );
    try {
      if (accepted) await accepted;
      this.journal.accept(id);
    } catch (e) {
      throw submissionFailure(e, true);
    }
    return true;
  }
  private finish(turn: string, reason = '') {
    if (this.turn !== turn) return;
    // A late queue acknowledgement belongs to this process only. Retire it
    // before a subsequent prompt can accidentally consume the pending input.
    // A process with extra filesystem access must never idle between turns.
    if (this.stale || this.steering || this.executionMode?.startsWith('sandbox-read:') ||
        (this.executionMode === 'host' && !this.context.session.project_id)) void this.disconnect();
    clearTimeout(this.interruptTimer);
    this.progress = undefined;
    this.endSummary();
    const failure = reason || this.failure || (this.previewing || !this.output?.text ? '未收到完整的模型回复' : '');
    this.failure = this.interrupted || !failure ? '' : this.providerError || failure;
    this.previewing = false;
    try {
      if (this.output)
        this.append({
          ...this.output,
          streaming: false,
          ...(this.interrupted || this.failure ? { phase: 'commentary' as const } : {}),
        });
      if (this.failure || this.interrupted)
        this.append({
          role: 'assistant',
          turn_id: turn,
          id: conversationMessageId('', 'assistant', randomUUID()),
          timestamp: now(),
          phase: 'error',
          text: this.interrupted ? '任务已停止' : this.failure,
          ...(this.retired && !this.interrupted && this.failure === reason
            ? {error:{code:'session_closed',will_retry:false}} : {}),
        });
    } catch {
      this.failure = '无法保存回复，请检查存储空间';
      this.messages = [
        ...this.messages.slice(-31),
        {
          role: 'assistant',
          turn_id: turn,
          id: conversationMessageId('', 'assistant', randomUUID()),
          timestamp: now(),
          phase: 'error',
          text: this.failure,
        },
      ];
    }
    this.output = undefined;
    this.turn = undefined;
    this.startupTurn = undefined;
    this.actor = undefined;
    this.usage = undefined;
    this.ended = now();
    this.interactions.clear();
    this.activities = this.activities.map((a) =>
      a.status === 'running' ? { ...a, status: 'failed', completed_at: this.ended } : a,
    );
    this.publish();
    this.scheduleIdle();
    if (this.messages.at(-1)?.statistics?.tokens) {
      // A telemetry read failure must not invalidate a persisted reply.
      try {
        const frame = this.usageFrame(this.context);
        if (frame) for (const emit of this.listeners) emit(frame);
      } catch { /* Controls can recover the receipt on reconnect. */ }
    }
  }
  async interrupt(expected?: string) {
    const turn = this.turn;
    if (!turn || (expected && turn !== expected) || !this.rpc) return false;
    this.interrupted = true;
    const stop = () => {
      if (this.turn === turn) {
        this.finish(turn);
        return this.disconnect();
      }
    };
    if (this.driver.cancel) {
      this.driver.cancel(this.rpc, this.remote);
      clearTimeout(this.interruptTimer);
      this.interruptTimer = setTimeout(stop, 5000).unref();
    } else await stop();
    return true;
  }
}

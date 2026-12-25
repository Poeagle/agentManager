import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { ConversationInteraction } from '../../conversation-interactions.js';
import type { AgentStreamFrame } from '../events.js';
import type {
  AgentConnection,
  AgentContext,
  AgentControls,
  AgentMessage,
  AgentModel,
  AgentRuntime,
  ModelPreference,
} from '../types.js';
import {
  AcpProcess,
  AntigravityError,
  acpFailure,
  antigravityCommand,
  assertAntigravityCommand,
  redact,
} from './protocol.js';
import {
  deleteTranscript,
  flushTranscripts,
  readTranscript,
  rememberMessage,
  rememberOptions,
  rememberSession,
  type AntigravityOption,
} from './transcript.js';

const ACCEPT_MS = 1500;
const PROMPT_TIMEOUT_MS = 30 * 60 * 1000;
const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

interface PermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

interface PendingPermission {
  interaction: ConversationInteraction;
  options: PermissionOption[];
  resolve: (result: unknown) => void;
}

interface ActiveTurn {
  id: string;
  userMessageId: string;
  startedAt: string;
  accepted: boolean;
  accept: () => void;
  failAccept: (error: Error) => void;
  acceptedPromise: Promise<void>;
  finish: () => void;
  done: Promise<void>;
}

type Listener = (frame: AgentStreamFrame) => void;

const sessions = new Map<string, AntigravitySession>();
const opening = new Map<string, Promise<AntigravitySession>>();
const runtimeListeners = new Map<string, Set<() => void>>();

function messageIdentity(role: string, itemId: string) {
  return createHash('sha256').update(`item:${role}:${itemId}`).digest('hex').slice(0, 32);
}

export function antigravityUserMessageId(clientId: string | undefined, turnId: string) {
  if (clientId && USER_ID.test(clientId)) return messageIdentity('user', clientId);
  return messageIdentity('user', turnId);
}

function optionById(options: AntigravityOption[], id: string) {
  return options.find(option => option.id === id) ?? options.find(option => option.category === id);
}

function textOf(content: unknown) {
  if (!content || typeof content !== 'object') return '';
  const block = content as { type?: string; text?: string };
  return block.type === 'text' && typeof block.text === 'string' ? block.text : '';
}

function toolStatus(status: unknown): 'running' | 'completed' | 'failed' {
  if (status === 'completed') return 'completed';
  if (status === 'failed' || status === 'cancelled') return 'failed';
  return 'running';
}

function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[隐藏]';
  if (typeof value === 'string') return redact(value, 2000);
  if (typeof value === 'number' || typeof value === 'boolean' || value == null) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map(item => redactValue(item, depth + 1));
  if (typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value).slice(0, 30)) {
      output[key] = /token|secret|password|authorization|api[_-]?key/i.test(key) ? '[隐藏]' : redactValue(item, depth + 1);
    }
    return output;
  }
  return undefined;
}

function toolResult(update: Record<string, unknown>) {
  if (!Array.isArray(update.content)) return undefined;
  const parts: string[] = [];
  for (const item of update.content) {
    if (!item || typeof item !== 'object') continue;
    const block = item as Record<string, unknown>;
    const nested = block.content && typeof block.content === 'object' ? block.content as Record<string, unknown> : undefined;
    if (block.type === 'content' && nested?.type === 'text' && typeof nested.text === 'string') parts.push(nested.text);
    else if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
    else if (block.type === 'diff' && typeof block.path === 'string') parts.push(block.path);
  }
  const text = redact(parts.join('\n').trim(), 2000);
  return text || undefined;
}

function cloneMessage(message: AgentMessage): AgentMessage {
  return { ...message, content_blocks: message.content_blocks?.map(block => ({ ...block })) };
}

function controlsFrom(nativeId: string, options: AntigravityOption[], cwd: string | null): AgentControls {
  const model = optionById(options, 'model');
  const effort = optionById(options, 'thought_level');
  const mode = optionById(options, 'mode');
  const efforts = (effort?.options ?? [])
    .filter(choice => typeof choice.value === 'string')
    .map(choice => ({ value: choice.value, description: choice.description || choice.name || '' }));
  const defaultEffort = typeof effort?.currentValue === 'string' ? effort.currentValue : efforts[0]?.value ?? '';
  const models: AgentModel[] = (model?.options ?? [])
    .filter(choice => typeof choice.value === 'string')
    .map(choice => ({
      model: choice.value,
      name: choice.name || choice.value,
      description: choice.description || model?.description || '',
      efforts,
      defaultEffort,
    }));
  return {
    supports_fresh_model: true,
    model: typeof model?.currentValue === 'string' ? model.currentValue : null,
    effort: typeof effort?.currentValue === 'string' ? effort.currentValue : null,
    provider: null,
    cwd,
    cli_version: null,
    engine_version: null,
    installed_cli_version: null,
    git: null,
    state: null,
    permission: null,
    approval: typeof mode?.currentValue === 'string' ? mode.currentValue : null,
    service_tier: null,
    usage: null,
    limits: [],
    usage_observed_at: null,
    models,
    loaded: !!model,
    warning: null,
    native_id: nativeId,
    checked_at: new Date().toISOString(),
  };
}

function notifyRuntime(nativeId: string) {
  for (const listener of runtimeListeners.get(nativeId) ?? []) listener();
}

class AntigravitySession {
  nativeId = '';
  cwd: string;
  options: AntigravityOption[] = [];
  messages: AgentMessage[] = [];
  capabilities: Record<string, unknown> = {};
  private readonly connection: AcpProcess;
  private readonly listeners = new Set<Listener>();
  private readonly permissions = new Map<string, PendingPermission>();
  private readonly echoes = new Map<string, { id: string; text: string }>();
  private ready!: Promise<void>;
  private turn: ActiveTurn | null = null;
  private closing = false;
  private replaying = false;
  private completedAt: string | null = null;
  private completedTurnId: string | null = null;
  private exitReason: string | null = null;
  private sequence = 0;

  private constructor(cwd: string, launch = antigravityCommand()) {
    this.cwd = cwd;
    this.connection = new AcpProcess(cwd, launch);
    this.connection.onNotification = (method, params) => this.onNotification(method, params);
    this.connection.onRequest = (id, method, params) => this.onRequest(id, method, params);
    this.connection.onExit = () => {
      this.exitReason = 'Antigravity 进程已退出。';
      if (sessions.get(this.nativeId) === this) sessions.delete(this.nativeId);
      if (this.turn) this.failTurn(new AntigravityError(this.exitReason, 'unknown'));
      this.emit(this.closing
        ? { type: 'unavailable', reason: 'Antigravity 会话已关闭。', reconnect: false }
        : { type: 'unavailable', reason: this.exitReason, reconnect: true });
      notifyRuntime(this.nativeId);
    };
  }

  static async open(projectPath: string, nativeId: string | null) {
    const cwd = resolve(projectPath);
    const launch = antigravityCommand();
    await assertAntigravityCommand(launch.command);
    const session = new AntigravitySession(cwd, launch);
    session.ready = session.handshake(nativeId).catch(async error => {
      await session.close();
      throw error;
    });
    await session.ready;
    return session;
  }

  whenReady() {
    return this.ready;
  }

  isOpen() {
    return this.connection.alive && !this.closing;
  }

  async submit(text: string, clientId?: string) {
    await this.ready;
    if (!text.trim()) throw new AntigravityError('消息是空的。', 'rejected');
    if (this.turn) return false;
    const started = this.connection.startRequest('session/prompt', {
      sessionId: this.nativeId,
      prompt: [{ type: 'text', text }],
    }, PROMPT_TIMEOUT_MS);
    const turn = this.beginTurn(started.id, text, clientId);
    const timer = setTimeout(() => {
      if (this.turn === turn && this.connection.alive) turn.accept();
    }, ACCEPT_MS);
    timer.unref?.();
    started.promise.then(result => {
      clearTimeout(timer);
      const reason = result && typeof result === 'object' && typeof (result as { stopReason?: unknown }).stopReason === 'string'
        ? (result as { stopReason: string }).stopReason
        : 'end_turn';
      this.finishTurn(reason);
    }, error => {
      clearTimeout(timer);
      const failure = error instanceof Error ? error : new AntigravityError('Antigravity 请求失败。', 'unknown');
      if (!turn.accepted) {
        this.removeMessage(turn.userMessageId);
        this.turn = null;
        turn.failAccept(failure);
        this.emitSnapshot();
        return;
      }
      this.failTurn(failure);
    });
    await turn.acceptedPromise;
    return true;
  }

  async stop(turnId: string) {
    await this.ready;
    if (!this.turn || this.turn.id !== turnId) return false;
    this.connection.notify('session/cancel', { sessionId: this.nativeId });
    this.cancelPermissions();
    this.emitSnapshot();
    return true;
  }

  async setOption(configId: 'model' | 'thought_level', value: string) {
    await this.ready;
    const current = optionById(this.options, configId);
    if (current?.currentValue === value) return;
    const result = await this.connection.request('session/set_config_option', {
      sessionId: this.nativeId,
      configId,
      value,
    }, 15000);
    const options = result && typeof result === 'object' ? (result as { configOptions?: unknown }).configOptions : undefined;
    if (Array.isArray(options)) this.replaceOptions(options);
    else if (current) current.currentValue = value;
  }

  answer(requestId: string, value: unknown) {
    const pending = this.permissions.get(requestId);
    if (!pending) throw Error('这个确认已经结束。');
    const result = permissionResult(pending, value);
    this.permissions.delete(requestId);
    pending.resolve(result);
    this.emitSnapshot();
    notifyRuntime(this.nativeId);
  }

  subscribe(listener: Listener) {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => { this.listeners.delete(listener); };
  }

  runtime(): AgentRuntime {
    const pending = [...this.permissions.values()];
    return {
      source: 'antigravity',
      session_id: this.nativeId || null,
      state: this.runtimeState(),
      last_activity_at: this.messages.at(-1)?.timestamp ?? null,
      observed_at: new Date().toISOString(),
      reason: this.exitReason || (this.turn ? '正在执行' : pending.length ? '等待确认' : '空闲'),
      last_turn_ended_at: this.completedAt,
      ...(this.completedTurnId ? { completed_turn_id: this.completedTurnId } : {}),
      pending_question_count: pending.length,
      pending_questions: pending.map(item => ({
        id: item.interaction.id,
        questions: [{ id: item.interaction.id, title: item.interaction.title, options: null }],
        timestamp: null,
        ...(item.interaction.turn_id ? { turn_id: item.interaction.turn_id } : {}),
      })),
    };
  }

  controls() {
    return controlsFrom(this.nativeId, this.options, this.cwd);
  }

  activeTurnId() {
    return this.turn?.id ?? null;
  }

  whenSettled() {
    const pending = this.turn?.done ?? Promise.resolve();
    return pending.then(() => flushTranscripts());
  }

  async close() {
    if (this.closing) return;
    this.closing = true;
    this.cancelPermissions();
    if (sessions.get(this.nativeId) === this) sessions.delete(this.nativeId);
    await this.connection.close();
  }

  private async handshake(nativeId: string | null) {
    if (nativeId) {
      const stored = await readTranscript(nativeId);
      this.messages = stored.messages;
      this.options = stored.options;
      this.sequence = stored.messages.reduce((max, message) => Math.max(max, message.sequence ?? 0), 0);
    }
    const initialized = await this.connection.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'agents', title: 'Agents', version: '1' },
    }, 20000);
    const version = initialized && typeof initialized === 'object' ? (initialized as { protocolVersion?: unknown }).protocolVersion : undefined;
    if (version !== 1) throw new AntigravityError(`Antigravity 使用了当前适配器不支持的 ACP 版本 ${String(version ?? '')}。`, 'rejected');
    this.capabilities = initialized && typeof initialized === 'object' && (initialized as { agentCapabilities?: unknown }).agentCapabilities && typeof (initialized as { agentCapabilities?: unknown }).agentCapabilities === 'object'
      ? (initialized as { agentCapabilities: Record<string, unknown> }).agentCapabilities
      : {};
    if (nativeId) await this.restore(nativeId);
    else await this.create();
  }

  private async create() {
    const created = await this.connection.request('session/new', { cwd: this.cwd, mcpServers: [] }, 30000);
    const sessionId = created && typeof created === 'object' ? (created as { sessionId?: unknown }).sessionId : undefined;
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 512) {
      throw new AntigravityError('Antigravity 没有返回会话标识。', 'rejected');
    }
    this.nativeId = sessionId;
    sessions.set(sessionId, this);
    await rememberSession(sessionId, this.cwd);
    this.replaceOptions(created && typeof created === 'object' ? (created as { configOptions?: unknown }).configOptions : undefined);
  }

  private async restore(nativeId: string) {
    this.nativeId = nativeId;
    sessions.set(nativeId, this);
    const sessionCapabilities = this.capabilities.sessionCapabilities;
    const canResume = !!sessionCapabilities && typeof sessionCapabilities === 'object' && 'resume' in sessionCapabilities;
    const canLoad = this.capabilities.loadSession === true;
    const params = { sessionId: nativeId, cwd: this.cwd, mcpServers: [] };
    if (canResume) {
      const result = await this.connection.request('session/resume', params, 30000);
      this.replaceOptions(result && typeof result === 'object' ? (result as { configOptions?: unknown }).configOptions : undefined);
      return;
    }
    if (canLoad) {
      this.replaying = true;
      try {
        const result = await this.connection.request('session/load', params, 60000);
        this.replaceOptions(result && typeof result === 'object' ? (result as { configOptions?: unknown }).configOptions : undefined);
      } finally { this.replaying = false; }
      return;
    }
    throw new AntigravityError('这个 Antigravity 版本不能按原会话恢复。', 'rejected');
  }

  private beginTurn(rpcId: number, text: string, clientId?: string): ActiveTurn {
    const id = `prompt:${rpcId}`;
    const userMessageId = antigravityUserMessageId(clientId, id);
    const message: AgentMessage = {
      id: userMessageId,
      role: 'user',
      text,
      timestamp: new Date().toISOString(),
      turn_id: id,
      sequence: ++this.sequence,
      ...(clientId ? { client_id: clientId } : {}),
    };
    this.messages.push(message);
    let accept!: () => void;
    let failAccept!: (error: Error) => void;
    const acceptedPromise = new Promise<void>((resolve, reject) => { accept = resolve; failAccept = reject; });
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const turn: ActiveTurn = {
      id,
      userMessageId,
      startedAt: message.timestamp!,
      accepted: false,
      accept: () => {
        if (turn.accepted) return;
        turn.accepted = true;
        void rememberMessage(this.nativeId, cloneMessage(message));
        accept();
      },
      failAccept,
      acceptedPromise,
      finish,
      done,
    };
    this.turn = turn;
    this.emitSnapshot();
    return turn;
  }

  private finishTurn(stopReason: string) {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    this.completedAt = new Date().toISOString();
    this.completedTurnId = turn.id;
    for (const message of this.messages) {
      if (message.turn_id !== turn.id || !message.streaming) continue;
      message.streaming = false;
      if (stopReason === 'refusal' && message.role === 'assistant') {
        message.phase = 'error';
        message.error = { code: 'refusal', will_retry: false };
      }
      void rememberMessage(this.nativeId, cloneMessage(message));
    }
    if (!turn.accepted) turn.accept();
    turn.finish();
    this.emitSnapshot();
    notifyRuntime(this.nativeId);
  }

  private failTurn(error: Error) {
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    this.completedAt = new Date().toISOString();
    this.completedTurnId = turn.id;
    const failure: AgentMessage = {
      id: messageIdentity('assistant', `${turn.id}:error`),
      role: 'assistant',
      text: error.message,
      timestamp: this.completedAt,
      turn_id: turn.id,
      phase: 'error',
      error: { will_retry: false },
      sequence: ++this.sequence,
    };
    this.messages.push(failure);
    void rememberMessage(this.nativeId, failure);
    if (!turn.accepted) turn.failAccept(error);
    turn.finish();
    this.emitSnapshot();
    notifyRuntime(this.nativeId);
  }

  private onNotification(method: string, params: unknown) {
    if (method !== 'session/update' || !params || typeof params !== 'object') return;
    const update = (params as { update?: unknown }).update;
    if (!update || typeof update !== 'object') return;
    const record = update as Record<string, unknown>;
    const kind = record.sessionUpdate;
    if (kind === 'config_option_update') {
      this.replaceOptions(record.configOptions);
      return;
    }
    if (kind === 'user_message_chunk') this.appendUser(record);
    else if (kind === 'agent_message_chunk') this.appendAssistant(record, false);
    else if (kind === 'agent_thought_chunk') this.appendAssistant(record, true);
    else if (kind === 'tool_call' || kind === 'tool_call_update') this.upsertTool(record);
    else this.turn?.accept();
  }

  private onRequest(id: number | string, method: string, params: unknown) {
    if (method !== 'session/request_permission') {
      this.connection.fail(id, -32601, 'Method not found');
      return;
    }
    const record = params && typeof params === 'object' ? params as Record<string, unknown> : {};
    const tool = record.toolCall && typeof record.toolCall === 'object' ? record.toolCall as Record<string, unknown> : {};
    const options = Array.isArray(record.options) ? record.options.flatMap(permissionOption) : [];
    const interaction = interactionFor(String(id), this.turn?.id ?? 'permission', tool, options);
    let resolve!: (result: unknown) => void;
    const decided = new Promise<unknown>(done => { resolve = done; });
    this.permissions.set(String(id), { interaction, options, resolve });
    void decided.then(result => this.connection.respond(id, result));
    this.turn?.accept();
    this.emitSnapshot();
    notifyRuntime(this.nativeId);
  }

  private appendUser(update: Record<string, unknown>) {
    const piece = textOf(update.content);
    if (!piece) return;
    const key = typeof update.messageId === 'string' ? update.messageId : `user:${this.turn?.id ?? 'replay'}`;
    const known = this.echoes.get(key);
    if (known) {
      known.text += piece;
      this.updateMessage(known.id, message => { message.text = known.text; });
      return;
    }
    const ours = this.turn ? this.messages.find(message => message.id === this.turn?.userMessageId) : undefined;
    if (ours && (ours.text === piece || ours.text.startsWith(piece))) {
      this.echoes.set(key, { id: ours.id, text: piece });
      this.turn?.accept();
      return;
    }
    const id = messageIdentity('user', key);
    const existing = this.messages.find(message => message.id === id);
    if (existing) {
      this.echoes.set(key, { id, text: existing.text + piece });
      this.updateMessage(id, message => { message.text += piece; });
      return;
    }
    const message: AgentMessage = {
      id,
      role: 'user',
      text: piece,
      timestamp: new Date().toISOString(),
      ...(this.turn ? { turn_id: this.turn.id } : {}),
      sequence: ++this.sequence,
    };
    this.echoes.set(key, { id, text: piece });
    this.messages.push(message);
    if (!this.replaying) void rememberMessage(this.nativeId, cloneMessage(message));
    this.turn?.accept();
    this.publish(message);
  }

  private appendAssistant(update: Record<string, unknown>, thought: boolean) {
    const piece = textOf(update.content);
    if (!piece) return;
    const key = typeof update.messageId === 'string'
      ? update.messageId
      : `${thought ? 'thought' : 'assistant'}:${this.turn?.id ?? 'replay'}`;
    const id = messageIdentity('assistant', key);
    let message = this.messages.find(item => item.id === id) ?? this.currentAssistant();
    if (!message) {
      message = {
        id,
        role: 'assistant',
        text: '',
        timestamp: new Date().toISOString(),
        ...(this.turn ? { turn_id: this.turn.id } : {}),
        phase: thought ? 'commentary' : 'final',
        streaming: !!this.turn,
        content_blocks: [],
        sequence: ++this.sequence,
      };
      this.messages.push(message);
    }
    if (thought) {
      const blocks = message.content_blocks ?? [];
      let block = blocks.find(item => item.type === 'thinking');
      if (!block || block.type !== 'thinking') {
        block = { type: 'thinking', index: blocks.length, text: '' };
        blocks.push(block);
      }
      block.text += piece;
      message.content_blocks = blocks;
      if (!message.text) message.phase = 'commentary';
    } else {
      message.text += piece;
      message.phase = 'final';
    }
    message.streaming = !!this.turn;
    if (!this.replaying) void rememberMessage(this.nativeId, cloneMessage(message));
    this.turn?.accept();
    this.publish(message);
  }

  private upsertTool(update: Record<string, unknown>) {
    const toolId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
    if (!toolId) return;
    const message = this.ensureAssistant();
    const blocks = message.content_blocks ?? [];
    const name = typeof update.name === 'string' ? update.name : typeof update.title === 'string' ? update.title : 'tool';
    const status = toolStatus(update.status);
    const result = toolResult(update);
    let block = blocks.find(item => item.type === 'tool_use' && item.id === toolId);
    if (!block || block.type !== 'tool_use') {
      blocks.push({
        type: 'tool_use',
        index: blocks.length,
        id: toolId,
        name,
        input: redactValue(update.rawInput ?? {}),
        status,
        ...(result ? { result } : {}),
        ...(status === 'failed' ? { is_error: true } : {}),
      });
    } else {
      block.status = status;
      if (update.rawInput !== undefined) block.input = redactValue(update.rawInput);
      if (typeof update.name === 'string') block.name = update.name;
      if (result) block.result = result;
      if (status === 'failed') block.is_error = true;
    }
    message.content_blocks = blocks;
    message.streaming = !!this.turn;
    if (!this.replaying) void rememberMessage(this.nativeId, cloneMessage(message));
    this.turn?.accept();
    this.publish(message);
  }

  private ensureAssistant() {
    const current = this.currentAssistant();
    if (current) return current;
    const message: AgentMessage = {
      id: messageIdentity('assistant', `assistant:${this.turn?.id ?? 'replay'}`),
      role: 'assistant',
      text: '',
      timestamp: new Date().toISOString(),
      ...(this.turn ? { turn_id: this.turn.id } : {}),
      phase: 'commentary',
      streaming: !!this.turn,
      content_blocks: [],
      sequence: ++this.sequence,
    };
    this.messages.push(message);
    return message;
  }

  private currentAssistant() {
    if (!this.turn) return undefined;
    return [...this.messages].reverse().find(item => item.role === 'assistant' && item.turn_id === this.turn?.id && item.phase !== 'error');
  }

  private updateMessage(id: string, change: (message: AgentMessage) => void) {
    const message = this.messages.find(item => item.id === id);
    if (!message) return;
    change(message);
    if (!this.replaying) void rememberMessage(this.nativeId, cloneMessage(message));
    this.turn?.accept();
    this.publish(message);
  }

  private removeMessage(id: string) {
    this.messages = this.messages.filter(message => message.id !== id);
  }

  private replaceOptions(value: unknown) {
    if (!Array.isArray(value)) return;
    const options = value.flatMap(configOption);
    if (!options.length) return;
    this.options = options;
    if (this.nativeId) void rememberOptions(this.nativeId, options);
    notifyRuntime(this.nativeId);
  }

  private cancelPermissions() {
    for (const [id, pending] of this.permissions) {
      pending.resolve({ outcome: { outcome: 'cancelled' } });
      this.permissions.delete(id);
    }
  }

  private runtimeState(): AgentRuntime['state'] {
    if (this.permissions.size) return 'waiting_for_input';
    if (this.turn) return 'running';
    if (this.exitReason && !this.closing) return 'failed';
    return 'idle';
  }

  private stage(): 'waiting' | 'tools' | 'answering' | 'finishing' | 'idle' {
    if (this.permissions.size) return 'waiting';
    if (!this.turn) return 'idle';
    const current = this.messages.filter(message => message.turn_id === this.turn?.id);
    const tools = current.some(message => message.content_blocks?.some(block => block.type === 'tool_use' && block.status === 'running'));
    if (tools) return 'tools';
    if (current.some(message => message.role === 'assistant' && message.text)) return 'answering';
    return 'waiting';
  }

  private activities() {
    return this.messages.flatMap(message => (message.content_blocks ?? []).flatMap(block => {
      if (block.type !== 'tool_use') return [];
      return [{
        id: block.id,
        label: block.name,
        status: block.status,
        started_at: message.timestamp,
        completed_at: block.status === 'running' ? null : message.timestamp,
        duration_ms: null,
        after_message_id: message.id,
        turn_id: message.turn_id ?? null,
        tool_name: block.name,
        result_preview: block.result,
      }];
    }));
  }

  private snapshot(): Extract<AgentStreamFrame, { type: 'snapshot' }> {
    return {
      type: 'snapshot',
      messages: this.messages.map(cloneMessage),
      interactions: [...this.permissions.values()].map(item => item.interaction),
      activities: this.activities(),
      compaction: null,
      busy: !!this.turn,
      connected: true,
      turn_id: this.turn?.id ?? null,
      started_at: this.turn?.startedAt ?? null,
      completed_at: this.completedAt,
      stage: this.stage(),
    };
  }

  private publish(message: AgentMessage) {
    const snapshot = this.snapshot();
    const { type, messages, ...state } = snapshot;
    void type;
    void messages;
    this.emit({ type: 'patch', upserts: [cloneMessage(message)], deltas: [], state });
  }

  private emitSnapshot() {
    this.emit(this.snapshot());
  }

  private emit(frame: AgentStreamFrame) {
    for (const listener of this.listeners) listener(frame);
    if (this.nativeId) notifyRuntime(this.nativeId);
  }
}

function configOption(value: unknown): AntigravityOption[] {
  if (!value || typeof value !== 'object') return [];
  const option = value as Record<string, unknown>;
  if (typeof option.id !== 'string' || typeof option.name !== 'string') return [];
  const choices = Array.isArray(option.options) ? option.options.flatMap(choice => {
    if (!choice || typeof choice !== 'object') return [];
    const item = choice as Record<string, unknown>;
    if (typeof item.value !== 'string') return [];
    return [{ value: item.value, name: typeof item.name === 'string' ? item.name : item.value, ...(typeof item.description === 'string' ? { description: item.description } : {}) }];
  }) : undefined;
  return [{
    id: option.id,
    name: option.name,
    ...(typeof option.description === 'string' ? { description: option.description } : {}),
    ...(typeof option.category === 'string' ? { category: option.category } : {}),
    ...(typeof option.type === 'string' ? { type: option.type } : {}),
    ...(typeof option.currentValue === 'string' || typeof option.currentValue === 'boolean' ? { currentValue: option.currentValue } : {}),
    ...(choices ? { options: choices } : {}),
  }];
}

function permissionOption(value: unknown): PermissionOption[] {
  if (!value || typeof value !== 'object') return [];
  const option = value as Record<string, unknown>;
  if (typeof option.optionId !== 'string' || typeof option.name !== 'string') return [];
  return [{ optionId: option.optionId, name: option.name, ...(typeof option.kind === 'string' ? { kind: option.kind } : {}) }];
}

function interactionFor(id: string, turnId: string, tool: Record<string, unknown>, options: PermissionOption[]): ConversationInteraction {
  const toolKind = typeof tool.kind === 'string' ? tool.kind : '';
  const title = typeof tool.title === 'string' ? tool.title : 'Antigravity 需要确认';
  const detail = [title, typeof tool.rawInput === 'undefined' ? '' : JSON.stringify(redactValue(tool.rawInput), null, 2)].filter(Boolean).join('\n\n').slice(0, 4000);
  const common = { id, turn_id: turnId, blocking: true, submitted: false, detail };
  const structured = options.some(option => option.kind === 'allow_once' || option.kind === 'reject_once');
  if (!structured) {
    return {
      ...common,
      kind: 'question',
      title: 'Antigravity 需要你的选择',
      questions: [{
        id: 'choice',
        header: '',
        question: detail || title,
        isOther: false,
        isSecret: false,
        options: options.map(option => ({ label: option.name, description: option.kind || '' })),
      }],
    };
  }
  const kind = toolKind === 'execute' ? 'command' : toolKind === 'edit' || toolKind === 'delete' || toolKind === 'move' ? 'file' : 'permissions';
  return { ...common, kind, title: kind === 'command' ? '确认执行命令' : kind === 'file' ? '确认修改文件' : '确认操作' };
}

function permissionResult(pending: PendingPermission, value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('回答格式无效');
  const answer = value as Record<string, unknown>;
  if (pending.interaction.kind === 'question') {
    const answers = answer.answers;
    const selected = answers && typeof answers === 'object' ? (answers as Record<string, { answers?: unknown }>).choice?.answers : undefined;
    const label = Array.isArray(selected) ? selected[0] : undefined;
    const option = pending.options.find(item => item.name === label || item.optionId === label);
    if (!option) throw Error('请选择提供的选项');
    return { outcome: { outcome: 'selected', optionId: option.optionId } };
  }
  if (answer.decision === 'cancel') return { outcome: { outcome: 'cancelled' } };
  if (answer.decision === 'decline') {
    const option = pending.options.find(item => item.kind === 'reject_once') || pending.options.find(item => item.kind === 'reject_always');
    if (!option) throw Error('这次请求没有拒绝选项。');
    return { outcome: { outcome: 'selected', optionId: option.optionId } };
  }
  if (answer.decision === 'accept') {
    const option = pending.options.find(item => item.kind === 'allow_once');
    if (!option) throw Error('这次请求没有仅此一次允许。请取消，或改用对话里的明确选项。');
    return { outcome: { outcome: 'selected', optionId: option.optionId } };
  }
  throw Error('请选择允许本次、拒绝或取消');
}

export async function createAntigravitySession(projectPath: string) {
  return AntigravitySession.open(projectPath, null);
}

export function ensureAntigravitySession(nativeId: string, projectPath: string) {
  const existing = sessions.get(nativeId);
  if (existing?.isOpen()) return existing.whenReady().then(() => existing);
  const current = opening.get(nativeId);
  if (current) return current;
  const promise = AntigravitySession.open(projectPath, nativeId).finally(() => {
    if (opening.get(nativeId) === promise) opening.delete(nativeId);
  });
  opening.set(nativeId, promise);
  return promise;
}

export function antigravityTurnSettled(nativeId: string) {
  const session = sessions.get(nativeId);
  if (!session) return flushTranscripts();
  return session.whenReady().then(() => session.whenSettled());
}

export async function readAntigravityRuntime(nativeId: string | null): Promise<AgentRuntime> {
  const session = nativeId ? sessions.get(nativeId) : undefined;
  if (session) return session.runtime();
  return {
    source: 'antigravity',
    session_id: nativeId,
    state: nativeId ? 'idle' : 'unknown',
    last_activity_at: null,
    observed_at: new Date().toISOString(),
    reason: nativeId ? '未连接' : '尚未绑定会话',
  };
}

export function subscribeAntigravityRuntime(nativeId: string, changed: () => void) {
  const listeners = runtimeListeners.get(nativeId) ?? new Set<() => void>();
  listeners.add(changed);
  runtimeListeners.set(nativeId, listeners);
  return () => { listeners.delete(changed); };
}

export async function readAntigravityControls(nativeId: string): Promise<AgentControls> {
  const session = sessions.get(nativeId);
  if (session) return session.controls();
  const transcript = await readTranscript(nativeId);
  return controlsFrom(nativeId, transcript.options, transcript.cwd);
}

export async function validateAntigravityControls(nativeId: string, value: unknown): Promise<ModelPreference> {
  if (!value || typeof value !== 'object') throw Error('无效的模型设置');
  const model = (value as { model?: unknown }).model;
  const effort = (value as { effort?: unknown }).effort ?? '';
  if (typeof model !== 'string' || !model) throw Error('请选择模型');
  if (typeof effort !== 'string') throw Error('请选择思考档位');
  const controls = await readAntigravityControls(nativeId);
  if (!controls.loaded) throw Error('尚未从 Antigravity 读取模型列表，请先恢复会话。');
  if (controls.models.length && !controls.models.some(item => item.model === model)) throw Error(`所选模型 ${model} 不在当前账号的模型中`);
  const efforts = controls.models.find(item => item.model === model)?.efforts ?? [];
  if (efforts.length && !efforts.some(item => item.value === effort)) throw Error(`所选思考档位 ${effort || '空'} 不可用`);
  return { model, effort };
}

export async function applyAntigravityControls(nativeId: string, projectPath: string, value: ModelPreference) {
  const session = await ensureAntigravitySession(nativeId, projectPath);
  await session.setOption('model', value.model);
  if (value.effort) await session.setOption('thought_level', value.effort);
  return { model: value.model, effort: value.effort };
}

export function observeAntigravity(context: AgentContext, emit: (frame: AgentStreamFrame) => void): AgentConnection {
  const nativeId = context.nativeId;
  const projectPath = context.projectPath;
  if (!nativeId || !projectPath) {
    emit({ type: 'unavailable', reason: 'Antigravity 会话还没有绑定。', reconnect: false });
    return Object.assign(() => {}, { respond: () => { throw Error('Antigravity 实时连接尚未就绪'); } });
  }
  let closed = false;
  let unsubscribe = () => {};
  void ensureAntigravitySession(nativeId, projectPath).then(session => {
    if (closed) return;
    unsubscribe = session.subscribe(emit);
  }).catch(error => {
    if (closed) return;
    const failure = error instanceof Error ? error : new AntigravityError('Antigravity 连接失败。', 'unknown');
    const auth = failure instanceof AntigravityError && failure.acpCode === -32000;
    emit({ type: 'unavailable', reason: failure.message, reconnect: !auth });
  });
  return Object.assign(() => { closed = true; unsubscribe(); }, {
    respond: (id: string, answer: unknown) => {
      const session = sessions.get(nativeId);
      if (!session) throw Error('Antigravity 实时连接尚未就绪');
      return session.answer(id, answer);
    },
  });
}

export async function releaseAntigravity(nativeId: string | null) {
  if (!nativeId) return;
  const session = sessions.get(nativeId);
  if (session) await session.close();
}

export async function interruptAntigravity(nativeId: string | null) {
  if (!nativeId) return;
  const session = sessions.get(nativeId);
  if (!session) return;
  const active = session.activeTurnId();
  if (active) await session.stop(active).catch(() => {});
  await session.close();
}

export async function stopAntigravityTurn(nativeId: string, turnId: string) {
  const session = sessions.get(nativeId);
  if (!session) return false;
  return session.stop(turnId);
}

export async function discardAntigravity(nativeId: string | null) {
  if (!nativeId) return;
  await releaseAntigravity(nativeId);
  await deleteTranscript(nativeId);
}

export async function drainAntigravity() {
  await Promise.all([...sessions.values()].map(session => session.close()));
}

export function antigravityFailure(error: unknown) {
  return error instanceof AntigravityError ? error : acpFailure(undefined, error instanceof Error ? error.message : 'Antigravity 请求失败。');
}

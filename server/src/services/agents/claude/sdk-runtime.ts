import { traceRoute } from '../model-trace.js';
import { onEnvironmentChange } from '../environment-access.js';
import { spawn } from 'node:child_process';
import { keyDigest } from '../model-gateway.js';
import { isDeepStrictEqual } from 'node:util';
import { engineHistoryBlock } from '../../../shared/conversation-context.js';
import {
  query,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { readFile } from "fs/promises";
import { extname } from "path";
import { randomUUID } from "crypto";
import { AgentQueueOccupiedError, AgentSubmissionError } from "../submission.js";
import { conversationMessageId } from "../../conversation-reader.js";
import { agentDocsMcpConnection } from "../../agent-docs-mcp.js";
import {
  formatConversationInput,
  type ConversationAttachment,
} from "../../conversation-attachments.js";
import type { ConversationActivity } from "../../conversation-activity.js";
import {
  ActivityCommands,
  activityArgumentsPreview,
  activityLabelPreview,
  activityResultPreview,
  type ConversationActivity as AgentActivity,
} from "../../conversation-activity.js";
import type {
  AgentConnection,
  AgentContext,
  AgentMessage,
  AgentNativeChild,
  AgentRuntime,
  AgentStreamPort,
  ModelPreference,
} from "../types.js";
import type { AgentCompaction, AgentStreamSnapshot } from "../events.js";
import type { ClaudeProviderRuntime } from "./providers.js";
import { claudeErrorCode, isClaudeExecutionDiagnostic } from "./errors.js";
import { withoutClaudeKnowledgeUpdate } from "./text.js";
import { childEvents, runtimeEvents, claudeRuntimes as runtimes } from './notifications.js';
import { ClaudeQuestions } from './questions.js';
import { platformChannelRole, platformRecordGuidance, platformTurnNotices } from "../../../shared/conversation-context.js";
import { PendingKnowledgeNotices, renderKnowledgeChanges, type KnowledgeNoticeBatch } from '../../../shared/knowledge-notice.js';

type Listener = (frame: AgentStreamSnapshot) => void;
type Pending = {
  timing?: AgentContext['inputTiming'];
  turnNotice?: import('../types.js').AgentTurnNotice;
  text: string;
  clientId?: string;
  attachments: ConversationAttachment[];
  userId: string;
  clientGenerated: boolean;
  nativeUuid?: string;
  priority?: SDKUserMessage["priority"];
};
type AssistantEnvelope = {
  ordinal: number;
  nativeId?: string;
  blocks: Map<number, NonNullable<AgentMessage["content_blocks"]>[number]>;
  inputDeltas: Map<number, string>;
  sawText: boolean;
};

// Closing the SDK transport does not guarantee that a pending next() settles.
async function nextMessage(iterator: AsyncIterator<SDKMessage>, signal: AbortSignal, deadline?: number, first?: Promise<IteratorResult<SDKMessage>>) {
  const remaining = deadline === undefined ? undefined : deadline - Date.now();
  if (signal.aborted || (remaining !== undefined && remaining <= 0)) return null;
  let stop!: () => void;
  const stopped = new Promise<null>(resolve => { stop = () => resolve(null); });
  const timer = remaining === undefined ? undefined : setTimeout(stop, remaining);
  signal.addEventListener('abort', stop, {once:true});
  try {
    return await Promise.race([first ?? iterator.next(), stopped]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

function matchesSubmittedInput(item: Pending, message: SDKUserMessage): boolean {
  const echoedClientId = (message as SDKUserMessage & { client_id?: string }).client_id;
  return item.nativeUuid === message.uuid || item.userId === message.uuid ||
    (!!echoedClientId && item.clientId === echoedClientId);
}

function textContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      block &&
      typeof block === "object" &&
      (block as any).type === "text" &&
      typeof (block as any).text === "string"
        ? [(block as any).text]
        : [],
    )
    .join("");
}

function toolLabel(name: string, input: unknown): string {
  const value =
    input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : {};
  const short = (item: unknown) =>
    String(item || "")
      .replace(/\s+/g, " ")
      .slice(0, 160);
  if (name === "Bash")
    return `运行命令 · ${short(value.command) || "终端命令"}`;
  if (["Read", "Write", "Edit", "NotebookEdit"].includes(name))
    return `${name === "Read" ? "读取" : "修改"}文件 · ${short(value.file_path || value.notebook_path) || "项目文件"}`;
  if (["Glob", "Grep"].includes(name))
    return `搜索文件 · ${short(value.pattern) || name}`;
  if (name === "WebSearch") return `搜索 · ${short(value.query) || "网页搜索"}`;
  if (name === "WebFetch") return `读取网页 · ${short(value.url) || "网页"}`;
  return name ? `调用工具 · ${name}` : "调用工具";
}

async function userMessage(
  pending: Pending,
  sessionId: string,
  priority?: SDKUserMessage["priority"],
): Promise<SDKUserMessage> {
  const files = pending.attachments.filter((item) => item.kind === "file");
  const images = pending.attachments.filter((item) => item.kind === "image");
  const body = formatConversationInput(pending.text, files, true);
  let content: any = body;
  if (images.length) {
    content = [];
    for (const image of images) {
      const extension = extname(image.path).toLowerCase();
      const media_type =
        extension === ".png"
          ? "image/png"
          : extension === ".gif"
            ? "image/gif"
            : extension === ".webp"
              ? "image/webp"
              : "image/jpeg";
      content.push({
        type: "image",
        source: {
          type: "base64",
          media_type,
          data: (await readFile(image.path)).toString("base64"),
        },
      });
    }
    if (body.trim()) content.push({ type: "text", text: body });
  }
  return {
    type: "user",
    message: { role: "user", content },
    parent_tool_use_id: null,
    session_id: sessionId,
    ...(priority ? { priority } : {}),
    ...(pending.nativeUuid
      ? { uuid: pending.nativeUuid as `${string}-${string}-${string}-${string}-${string}` }
      : {}),
  };
}

class ClaudeInputStream {
  private values: SDKUserMessage[] = [];
  private waiting: ((value: IteratorResult<SDKUserMessage>) => void) | null = null;
  private closed = false;

  push(value: SDKUserMessage) {
    if (this.closed) throw Error("Claude input stream is closed");
    if (this.waiting) {
      const resolve = this.waiting;
      this.waiting = null;
      resolve({ done: false, value });
    } else this.values.push(value);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.waiting?.({ done: true, value: undefined });
    this.waiting = null;
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage> {
    while (true) {
      const value = this.values.shift();
      if (value) {
        yield value;
        continue;
      }
      if (this.closed) return;
      const next = await new Promise<IteratorResult<SDKUserMessage>>(
        (resolve) => (this.waiting = resolve),
      );
      if (next.done) return;
      yield next.value;
    }
  }
}

type ClaudeConnection = {
  options: Options;
  scope?: string;
  launchKey?: string;
  unwatch?: () => void;
  grant?: ReturnType<NonNullable<ClaudeProviderRuntime['bindMessages']>>;
  input: ClaudeInputStream;
  abort: AbortController;
  query: Query;
  iterator: AsyncIterator<SDKMessage>;
  first?: Promise<IteratorResult<SDKMessage>>;
};

// Only the owning native session can reclaim a process. The bound applies to
// idle processes across all sessions and never evicts a running turn.
const idleQueries = new Map<ClaudeRuntime, { connection: ClaudeConnection; expiry: NodeJS.Timeout }>();
const maxIdleQueries = 4;
const idleMs = 5 * 60_000;

export class ClaudeRuntime {
  private readonly children = new Map<string, AgentNativeChild>();
  private readonly questions = new ClaudeQuestions(() => {
    this.publish();
    runtimeEvents.changed(this.id);
  });
  private listeners = new Set<Listener>();
  private messages: AgentMessage[] = [];
  private activities = new Map<string, ConversationActivity>();
  private commands = new ActivityCommands();
  /** Latest native activity by ID; tool updates replace this state rather than
   * accumulating another visible item. */
  private liveActivities = new Map<string, AgentActivity>();
  private input: ClaudeInputStream | null = null;
  private activeDirect?: ClaudeConnection;
  /** Follow-ups accepted into the same SDK query for native ordering and echo correlation. */
  private submitted: Pending[] = [];
  private currentClientId: string | undefined;
  private currentInputUuid: string | undefined;
  private currentNativeUserSeen = false;
  private active: Query | null = null;
  private abort: AbortController | null = null;
  private busy = false;
  private running: Promise<void> | null = null;
  private generatingTools = 0;
  private stage: AgentStreamSnapshot["stage"] = "idle";
  private turnId: string | null = null;
  private completedTurnId: string | null = null;
  private startedAt: string | null = null;
  private completedAt: string | null = null;
  private assistantIds = new Set<string>();
  private assistantOrdinal = 0;
  private currentAssistant: AssistantEnvelope | null = null;
  private completedAssistants: AssistantEnvelope[] = [];
  private pending: Pending[] = [];
  private model: string | undefined;
  private queryModel: string | undefined;
  private lastActivity: string | null = null;
  private compaction: AgentCompaction | null = null;
  private nativeRetry: AgentStreamSnapshot['native_retry'] = null;
  private pendingModelMismatch: string | null = null;
  private providerAliases = new Set<string>();
  private resumeOnNextQuery: boolean;
  private provider: ClaudeProviderRuntime | null;
  private systemPlatformInstructions?: string;
  private platformContext?: { text: string; guidance?: string; role?: string; notices: string[] };
  private sentPlatformNotices?: string[];
  private readonly knowledgeUpdates = new PendingKnowledgeNotices();

  constructor(
    readonly id: string,
    readonly cwd: string,
    private instructions?: string,
    preference?: ModelPreference,
    resume = false,
    provider: ClaudeProviderRuntime | null = null,
    private platformToolEnvironment?: Record<string, string>,
    private skillDirectories?: string[],
    platformInstructions?: string,
    systemPlatformInstructions = platformInstructions,
    private transferHistory?: string,
  ) {
    this.model = preference?.model || undefined;
    this.resumeOnNextQuery = resume;
    this.provider = provider;
    this.configurePlatformContext(instructions, platformToolEnvironment, skillDirectories, platformInstructions, systemPlatformInstructions);
    this.rememberProviderAliases();
  }

  configurePlatformContext(instructions?: string, environment?: Record<string, string>, skillDirectories?: string[],
    platformInstructions?: string, systemPlatformInstructions = platformInstructions) {
    if (instructions !== undefined) this.instructions = instructions;
    if (environment !== undefined) this.platformToolEnvironment = environment;
    if (skillDirectories !== undefined) this.skillDirectories = skillDirectories;
    if (platformInstructions !== undefined && this.platformContext?.text !== platformInstructions) {
      this.platformContext = {
        text: platformInstructions,
        guidance: platformRecordGuidance(platformInstructions),
        role: platformChannelRole(platformInstructions),
        notices: platformTurnNotices(platformInstructions),
      };
    }
    this.setPlatformPrefix(systemPlatformInstructions);
  }

  hasPlatformKnowledge(recordGuidance: string | undefined, channelRole?: string) {
    return this.platformContext !== undefined && this.sentPlatformNotices !== undefined &&
      this.platformContext.guidance === recordGuidance && this.platformContext.role === channelRole;
  }

  notifyPlatformKnowledge(update: KnowledgeNoticeBatch) {
    this.knowledgeUpdates.add(update);
  }

  invalidatePlatformKnowledge() {
    this.sentPlatformNotices = undefined;
  }

  private setPlatformPrefix(prefix?: string) {
    if (prefix === undefined || this.systemPlatformInstructions !== undefined) return;
    this.systemPlatformInstructions = prefix;
    this.sentPlatformNotices = this.platformContext?.text === prefix ? this.platformContext.notices : platformTurnNotices(prefix);
  }

  private appendKnowledgeUpdate(input: SDKUserMessage, pending: Pending) {
    const notice=pending.turnNotice?.();
    const notices = this.platformContext?.notices ?? [];
    const batch = this.knowledgeUpdates.snapshot();
    const changes = renderKnowledgeChanges(batch);
    const previous = this.sentPlatformNotices;
    const removed = previous && notices.length < previous.length;
    const snapshot = notices.filter(section => removed || !previous?.includes(section)).join('\n\n');
    if (!removed && !snapshot && !changes && !notice) return;
    const text = [
      '<agents_knowledge_update>',
      removed ? 'Complete platform update. These are the current catalogs, record guidance and channel role. Omitted sections no longer apply.'
        : snapshot && 'Each updated section below replaces its previous version. Other sections are unchanged.',
      snapshot,
      changes,
      notice?.text,
      '</agents_knowledge_update>',
    ].filter(Boolean).join('\n');
    const content = input.message.content;
    input.message.content = [
      ...(typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content),
      { type: 'text', text },
    ];
    return () => {
      this.sentPlatformNotices = notices;
      this.knowledgeUpdates.acknowledge(batch);
      notice?.acknowledge();
    };
  }

  private rememberProviderAliases() {
    if (!this.provider) return;
    for (const model of [
      this.provider.defaultModel,
      this.provider.haikuModel,
      this.provider.subagentModel,
    ])
      if (model) this.providerAliases.add(model.toLowerCase());
  }

  private observedTurnId() {
    return this.currentClientId ?? this.turnId;
  }

  configure(
    provider: ClaudeProviderRuntime | null,
    preference?: ModelPreference,
  ) {
    if (!provider) return;
    if (
      this.provider &&
      this.provider.id !== provider.id
    )
      throw Error("Claude 会话正在使用另一个 Provider，完成后才能切换");
    if (this.provider?.runtimeScope !== provider.runtimeScope) this.discardIdle();
    this.provider = provider;
    this.rememberProviderAliases();
    if (preference?.model) this.model = preference.model;
  }

  snapshot(): AgentStreamSnapshot {
    const generating = this.busy && this.generatingTools > 0 &&
      ![...this.liveActivities.values()].some(activity => activity.status === 'running');
    return {
      type: "snapshot",
      messages: this.messages
        .slice(-128)
        .flatMap((message) => {
          if (message.role !== "assistant" || !message.content_blocks?.length)
            return [message];
          const tools = message.content_blocks.filter(
            (block) => block.type === "tool_use",
          );
          if (!tools.length) return [message];
          const visible = message.content_blocks.filter(
            (block) => block.type !== "tool_use",
          );
          return message.text.trim() || visible.length
            ? [{
                ...message,
                content_blocks: visible.length ? visible : undefined,
              }]
            : [];
        }),
      interactions: this.questions.cards(),
      activities: [...this.liveActivities.values()],
      compaction: this.compaction,
      native_retry: this.nativeRetry,
      busy: this.busy,
      connected: true,
      turn_id: this.turnId,
      started_at: this.startedAt,
      completed_at: this.completedAt,
      stage: generating ? 'answering' : this.stage,
      ...(generating && { progress_label: '正在生成工具参数' }),
    };
  }
  private compactionSummary(message: SDKMessage) {
    if (
      (message as any).type !== "system" ||
      (message as any).subtype !== "compact_boundary"
    ) return;
    if (!(message as any).uuid) return;
    const metadata = (message as any).compact_metadata;
    if (!metadata || typeof metadata !== "object") return;
    const timestamp = new Date().toISOString();
    this.upsert({
      id: conversationMessageId("", "assistant", message.uuid),
      role: "assistant",
      text: "",
      timestamp,
      phase: "commentary",
      streaming: false,
      presentation: "compaction_summary",
      compaction: {
        before_tokens:
          typeof metadata.pre_tokens === "number" ? metadata.pre_tokens : null,
        after_tokens:
          typeof metadata.post_tokens === "number"
            ? metadata.post_tokens
            : null,
        duration_ms:
          typeof metadata.duration_ms === "number"
            ? metadata.duration_ms
            : null,
      },
    });
  }
  private recordObservedModel(model: unknown) {
    if (
      !this.queryModel ||
      typeof model !== "string" ||
      !model ||
      model.startsWith("<") ||
      model.toLowerCase() === this.queryModel.toLowerCase() ||
      this.providerAliases.has(model.toLowerCase())
    ) return;
    this.pendingModelMismatch = model;
  }

  private publish() {
    if (!this.listeners.size) return;
    const frame = this.snapshot();
    for (const listener of this.listeners) listener(frame);
  }

  observe(emit: Listener): AgentConnection {
    this.listeners.add(emit);
    emit(this.snapshot());
    return Object.assign(() => this.listeners.delete(emit), {
      respond: (id: string, answer: unknown) => this.questions.respond(id, answer),
    });
  }

  async submit(
    text: string,
    clientId?: string,
    attachments: ConversationAttachment[] = [],
    userId?: string,
    afterCurrentTurn = false,
    immediate = false,
    turnNotice?: import('../types.js').AgentTurnNotice,
    timing?: AgentContext['inputTiming'],
  ): Promise<boolean | "queued"> {
    requireAcceptingWork();
    if (afterCurrentTurn && this.hasQueuedFollowUp()) throw new AgentQueueOccupiedError();
    const uuid = clientId &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(clientId)
      ? clientId
      : undefined;
    const resolvedUserId = userId ?? uuid ?? randomUUID();
    const pending: Pending = {
      turnNotice,
      timing,
      text,
      clientId,
      attachments,
      userId: resolvedUserId,
      clientGenerated: !userId && !uuid,
      nativeUuid: userId ?? uuid ?? resolvedUserId,
    };
    if (!afterCurrentTurn && this.busy && this.input && this.active && this.compaction?.status !== 'running') {
      // Claude can continue the same streaming query after interrupt(); the
      // next user message starts the continuation turn in that same session.
      let accepted = false;
      const input = this.input;
      const active = this.active;
      try {
        const message = await userMessage(pending, this.id);
        requireAcceptingWork();
        if (this.input !== input || this.active !== active) throw Error('Claude query changed');
        if (this.activeDirect && !this.currentDirect(this.activeDirect)) throw Error('Claude Provider 已变化');
        const sent = this.appendKnowledgeUpdate(message,pending);
        input.push(message);
        sent?.();
        this.submitted.push(pending);
        accepted = true;
      } catch {
        // Fall through to the queue path without creating a second identity.
      }
      if (!accepted) {
        requireAcceptingWork();
        if (immediate) throw new AgentSubmissionError('目标会话当前无法插入消息，本次未发送','rejected');
        if (!this.running && !this.busy) {
          this.start(pending);
          return true;
        }
        this.pending.push(pending);
        this.upsert({
          id: conversationMessageId("", "user", pending.userId),
          role: "user",
          text: pending.text.trim() || "请查看附件。",
          timestamp: new Date().toISOString(),
          turn_id: this.turnId || pending.userId,
          client_id: pending.clientId,
          queued: true,
          streaming: false,
        });
        this.publish();
        return "queued";
      }
      this.upsert({
        id: conversationMessageId("", "user", pending.userId),
        role: "user",
        text: pending.text.trim() || "请查看附件。",
        timestamp: new Date().toISOString(),
        turn_id: this.turnId || pending.userId,
        client_id: pending.clientId,
        queued: false,
        streaming: false,
      });
      this.publish();
      // Submission is already committed even if the interrupt RPC hangs.
      void Promise.resolve().then(() => active.interrupt()).catch(() => {});
      return true;
    }
    if (this.busy || this.running) {
      if (immediate) throw new AgentSubmissionError('目标会话当前无法插入消息，本次未发送','rejected');
      this.pending.push(pending);
      this.upsert({
        id: conversationMessageId("", "user", pending.userId),
        role: "user",
        text: pending.text.trim() || "请查看附件。",
        timestamp: new Date().toISOString(),
        turn_id: this.turnId || pending.userId,
        client_id: pending.clientId,
        queued: true,
        streaming: false,
      });
      this.publish();
      return "queued";
    }
    // run() publishes the user message and running state together before its first await.
    this.start(pending);
    return true;
  }

  hasQueuedFollowUp(): boolean {
    return this.pending.length > 0;
  }

  async waitForIdle() {
    // Each completion can start a previously accepted follow-up in finally.
    while (this.running) await this.running;
  }

  async cancelQueued(clientId: string) {
    const index = this.pending.findIndex(
      (pending) => pending.clientId === clientId,
    );
    if (index < 0)
      throw Object.assign(Error("该消息已开始或不在等待队列中"), {
        statusCode: 409,
      });
    const [removed] = this.pending.splice(index, 1);
    this.messages = this.messages.filter(
      (message) =>
        !(
          message.role === "user" &&
          message.client_id === removed.clientId &&
          message.queued
        ),
    );
    this.publish();
  }

  private start(pending: Pending) {
    if (this.busy) {
      this.pending.push(pending);
      return;
    }
    this.running = this.run(pending).finally(() => {
      this.running = null;
      const next = this.pending.shift();
      if (next) this.start(next);
    });
  }

  private upsert(message: AgentMessage) {
    const index = this.messages.findIndex((item) => item.id === message.id);
    if (index < 0) this.messages.push(message);
    else this.messages[index] = { ...this.messages[index], ...message };
    if (this.messages.length > 256)
      this.messages.splice(0, this.messages.length - 256);
  }

  private assistant(nativeId: string) {
    const id = conversationMessageId("", "assistant", nativeId);
    let message = this.messages.find((item) => item.id === id);
    if (!message) {
      message = {
        id,
        role: "assistant",
        text: "",
        timestamp: new Date().toISOString(),
        turn_id: this.turnId || undefined,
        phase: "commentary",
        streaming: true,
      };
      this.messages.push(message);
      this.assistantIds.add(id);
    }
    return message;
  }

  private bindNativeId(envelope: AssistantEnvelope, nativeId: string) {
    const oldKey = envelope.nativeId;
    const oldId = conversationMessageId(
      "",
      "assistant",
      oldKey ?? `turn:${this.turnId || "claude"}:assistant:${envelope.ordinal}`,
    );
    const newId = conversationMessageId("", "assistant", nativeId);
    envelope.nativeId = nativeId;
    if (oldId === newId) return;
    const index = this.messages.findIndex((message) => message.id === oldId);
    if (index < 0) return;
    const old = this.messages[index],
      existing = this.messages.find((message) => message.id === newId);
    if (existing && existing !== old) {
      this.messages[this.messages.indexOf(existing)] = {
        ...old,
        ...existing,
        id: newId,
        content_blocks: existing.content_blocks?.length
          ? existing.content_blocks
          : old.content_blocks,
      };
      this.messages.splice(index, 1);
    } else this.messages[index] = { ...old, id: newId };
    this.assistantIds.delete(oldId);
    this.assistantIds.add(newId);
    for (const [id, activity] of this.liveActivities) {
      if (activity.after_message_id === oldId || activity.request_message_id === oldId) {
        this.liveActivities.set(id, {
          ...activity,
          after_message_id: activity.after_message_id === oldId ? newId : activity.after_message_id,
          request_message_id: activity.request_message_id === oldId ? newId : activity.request_message_id,
        });
      }
    }
  }

  private beginAssistant(): AssistantEnvelope {
    const envelope = {
      ordinal: this.assistantOrdinal++,
      blocks: new Map<
        number,
        NonNullable<AgentMessage["content_blocks"]>[number]
      >(),
      inputDeltas: new Map<number, string>(),
      sawText: false,
    };
    this.currentAssistant = envelope;
    return envelope;
  }

  private assistantEnvelope() {
    return this.currentAssistant ?? this.beginAssistant();
  }

  private appendThinking(envelope: AssistantEnvelope, index: number, text: string) {
    if (!text) return;
    const existing = envelope.blocks.get(index);
    const previous =
      existing?.type === "thinking" ? existing.text : "";
    envelope.blocks.set(index, {
      type: "thinking",
      index,
      text: previous + text,
    });
    const message = this.assistant(this.textBlock(envelope));
    this.upsert({
      ...message,
      content_blocks: [...envelope.blocks.values()].sort(
        (a, b) => a.index - b.index,
      ),
      streaming: true,
    });
  }

  private finishAssistantEnvelope() {
    const envelope = this.currentAssistant;
    if (!envelope) return;
    this.settleAssistant(envelope);
    this.completedAssistants.push(envelope);
    this.currentAssistant = null;
  }

  private settleAssistant(envelope: AssistantEnvelope, final = false) {
    const id = conversationMessageId("", "assistant", this.textBlock(envelope));
    const message = this.messages.find((item) => item.id === id);
    if (!message) return;
    const phase = final && message.text.trim() ? "final" : message.phase;
    if (message.streaming || phase !== message.phase) {
      this.upsert({ ...message, streaming: false, phase });
    }
  }

  private textBlock(envelope: AssistantEnvelope) {
    if (envelope.nativeId) return envelope.nativeId;
    return `turn:${this.turnId || "claude"}:assistant:${envelope.ordinal}`;
  }

  private startTool(
    envelope: AssistantEnvelope,
    index: number,
    id: string,
    name: string,
    input: unknown,
  ) {
    const old = this.activities.get(id);
    if (!old) {
      this.activities.set(id, {
        id,
        label: toolLabel(name, input),
        status: "running",
        started_at: new Date().toISOString(),
        completed_at: null,
        duration_ms: null,
      });
    }
    const previous = [...envelope.blocks.values()].find(
      (block) => block.type === "tool_use" && block.id === id,
    );
    if (previous) index = previous.index;
    const mergedInput = {
      ...(previous?.type === "tool_use" && previous.input && typeof previous.input === "object" ? previous.input : {}),
      ...(input && typeof input === "object" ? input : {}),
    };
    envelope.blocks.set(index, {
      ...(previous?.type === "tool_use" ? previous : {}),
      type: "tool_use",
      index,
      id,
      name,
      input: mergedInput,
      status: old?.status ?? "running",
    });
    envelope.inputDeltas.delete(index);
    const message = this.assistant(this.textBlock(envelope));
    this.upsert({
      ...message,
      content_blocks: [...envelope.blocks.values()].sort(
        (a, b) => a.index - b.index,
      ),
    });
    this.settleAssistant(envelope);
    if (!old || old.status === "running") this.stage = "tools";
    this.publishActivity(envelope, id, name, mergedInput);
  }

  private publishActivity(
    envelope: AssistantEnvelope,
    id: string,
    name: string,
    input: unknown,
  ) {
    const previous = this.liveActivities.get(id);
    const value = input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : {};
    const detail =
      name === "Bash" ? value.command :
      value.file_path ?? value.path ?? value.pattern ?? value.query ?? value.description;
    const boundary = this.messages.slice().reverse().find((message) =>
      message.turn_id === this.turnId && message.role === "assistant" && !!message.text.trim(),
    );
    const requestId = conversationMessageId("", "assistant", this.textBlock(envelope));
    const args = activityArgumentsPreview(input);
    const command = name === "Bash" && typeof detail === "string" && args?.endsWith("\n…")
      ? this.commands.preview(detail, value.cwd ?? value.workdir, previous?.command_preview)
      : undefined;
    this.liveActivities.set(id, {
      id,
      status: "running",
      started_at: new Date().toISOString(),
      completed_at: null,
      duration_ms: null,
      turn_id: this.turnId,
      after_message_id: boundary?.id ?? requestId,
      request_message_id: requestId,
      ...previous,
      label: activityResultPreview(toolLabel(name, input)) ?? '调用工具',
      tool_name: activityLabelPreview(name) || previous?.tool_name,
      arguments_preview: args,
      command_preview: command,
      ...(command ? {input_preview:command.head+(command.tail?"…":"")} :
      typeof detail === "string" && detail.trim()
        ? { input_preview: activityResultPreview(detail.trim()) }
        : {}),
    });
  }

  private mergeCompletedAssistant(
    envelope: AssistantEnvelope,
    nativeId: string | undefined,
    content: unknown,
  ) {
    if (!envelope.nativeId && nativeId) this.bindNativeId(envelope, nativeId);
    const blocks = Array.isArray(content) ? content : [];
    for (const [position, block] of blocks.entries()) {
      let index = position;
      const atPosition = envelope.blocks.get(position);
      // The SDK can report one completed block at a time, each at position 0.
      // Look for the streamed block before allocating a slot for new content.
      if (atPosition && (atPosition.type !== block?.type ||
        atPosition.type === "tool_use" && atPosition.id !== block.id)) {
        const matching = [...envelope.blocks.values()].find((existing) =>
          (existing.type === "tool_use" && block?.type === "tool_use" && existing.id === block.id) ||
          (existing.type === "thinking" && block?.type === "thinking" && existing.text === block.thinking) ||
          (existing.type === "text" && block?.type === "text" && existing.text === block.text),
        );
        index = matching?.index ?? Math.max(...envelope.blocks.keys()) + 1;
      }
      if (block?.type === "tool_use") {
        this.startTool(envelope, index, block.id, block.name, block.input);
        continue;
      }
      if (block?.type === "thinking" && typeof block.thinking === "string") {
        const existing = envelope.blocks.get(index);
        const previous = existing?.type === "thinking" ? existing.text : "";
        const current = block.thinking;
        if (current !== previous)
          this.appendThinking(
            envelope,
            index,
            current.startsWith(previous) ? current.slice(previous.length) : current,
          );
        continue;
      }
      if (
        block?.type !== "text" ||
        typeof block.text !== "string"
      )
        continue;
      if (!block.text) continue;
      const existing = envelope.blocks.get(index);
      const duplicateText = [...envelope.blocks.values()].some(
        (item) => item.type === "text" && item.text === block.text,
      );
      if (!duplicateText && (!envelope.sawText || !existing))
        this.appendText(envelope, index, block.text);
    }
    if (!envelope.nativeId) return;
    const target = this.assistant(envelope.nativeId);
    const value = textContent(content);
    this.upsert({
      ...target,
      ...(value && !target.text ? { text: value } : {}),
      content_blocks: [...envelope.blocks.values()].sort(
        (a, b) => a.index - b.index,
      ),
    });
  }

  private finishTool(id: string, failed = false, result?: string) {
    const old = this.activities.get(id);
    if (!old) return;
    const completed_at = new Date().toISOString();
    this.activities.set(id, {
      ...old,
      status: failed ? "failed" : "completed",
      completed_at,
      duration_ms: old.started_at
        ? Math.max(0, Date.parse(completed_at) - Date.parse(old.started_at))
        : null,
    });
    const live = this.liveActivities.get(id);
    if (live) {
      const completed_at = this.activities.get(id)!.completed_at;
      this.liveActivities.set(id, {
        ...live,
        status: failed ? "failed" : "completed",
        completed_at,
        duration_ms: this.activities.get(id)!.duration_ms,
        ...(result !== undefined
          ? { result_preview: activityResultPreview(result) }
          : {}),
      });
    }
    for (const message of this.messages) {
      if (
        message.role !== "assistant" ||
        !message.content_blocks?.some(
          (block) => block.type === "tool_use" && block.id === id,
        )
      )
        continue;
      const content_blocks = message.content_blocks.map((block) =>
        block.type === "tool_use" && block.id === id
          ? {
              ...block,
              status: failed ? ("failed" as const) : ("completed" as const),
              ...(result !== undefined ? { result } : {}),
              ...(failed ? { is_error: true } : {}),
            }
          : block,
      );
      this.upsert({ ...message, content_blocks });
    }
  }

  child(id: string) { return this.children.get(id); }

  private consume(message: SDKMessage, currentTurnUser = false) {
    this.lastActivity = new Date().toISOString();
    if (message.type === 'system' && message.subtype === 'task_started' && (message.subagent_type || message.spawn_depth)) {
      const id = message.task_id;
      this.children.set(id, {id, parent_id:null, name:message.subagent_type || '子 Agent',
        role:message.subagent_type ?? null, model:null, status:'running', updated_at:this.lastActivity});
      if (this.children.size > 100) this.children.delete(this.children.keys().next().value!);
      childEvents.changed(this.id);
    }
    if (message.type === 'system' && message.subtype === 'task_notification') {
      const child = this.children.get(message.task_id);
      if (child) {
        child.status = message.status === 'stopped' ? 'interrupted' : message.status;
        child.updated_at = this.lastActivity;
        childEvents.changed(this.id);
      }
    }
    const previousRetry = this.nativeRetry;
    if (message.type === 'assistant' || message.type === 'tool_progress' ||
        (message.type === 'stream_event' && message.parent_tool_use_id == null &&
          ['content_block_start','content_block_delta'].includes(message.event.type))) this.nativeRetry = null;
    if (message.type === "system" && message.subtype === "api_retry") {
      const status = message.error_status;
      const detail = message.no_response
        ? "Provider 未及时返回响应"
        : status === null ? "无法连接 Provider" : `Provider 请求失败（HTTP ${status}）`;
      this.upsertError(
        `api-retry:${this.turnId}`,
        `${detail}，重试次数 ${message.attempt}/${message.max_retries}。`,
        status === null ? "provider_connection_failed" : claudeErrorCode(String(status), message.error),
        true,
      );
      this.publish();
      return;
    }
    if (message.type === "system" && message.subtype === "status") {
      if (message.status === "compacting") {
        this.compaction = {
          id: this.compaction?.status === "running"
            ? this.compaction.id
            : `compact:${new Date().toISOString()}`,
          status: "running",
          started_at: this.compaction?.status === "running"
            ? this.compaction.started_at
            : new Date().toISOString(),
          completed_at: null,
          duration_ms: null,
        };
      } else if (this.compaction?.status === "running" && message.compact_result) {
        const completed_at = new Date().toISOString();
        this.compaction = {
          ...this.compaction,
          status: message.compact_result === "success" ? "completed" : "failed",
          completed_at,
          duration_ms: this.compaction.started_at
            ? Math.max(0, Date.parse(completed_at) - Date.parse(this.compaction.started_at))
            : null,
        };
      }
      this.publish();
      return;
    }
    if (message.type === "system" && message.subtype === "compact_boundary") {
      this.invalidatePlatformKnowledge();
      this.compactionSummary(message);
      const startedAt = this.compaction?.started_at ?? null;
      this.compaction = {
        id: message.uuid,
        status: "completed",
        started_at: startedAt,
        completed_at: new Date().toISOString(),
        duration_ms: message.compact_metadata.duration_ms ?? null,
      };
      this.publish();
      return;
    }
    if (message.type === "user" && !message.parent_tool_use_id && message.uuid) {
      if (currentTurnUser) {
        const previousTurnId = this.turnId;
        this.turnId = message.uuid;
        const index = this.messages.findIndex(
          (item) =>
            item.role === "user" &&
            (
              item.id === conversationMessageId("", "user", message.uuid) ||
              item.turn_id === previousTurnId ||
              item.turn_id === this.currentClientId
            ),
        );
        if (index >= 0) {
          this.messages[index] = {
            ...this.messages[index],
            id: conversationMessageId("", "user", message.uuid),
            turn_id: message.uuid,
            ...(this.currentClientId
              ? { native_client_id: this.currentClientId }
              : {}),
          };
        }
        this.publish();
        return;
      }
      const nativeText = textContent(withoutClaudeKnowledgeUpdate(message.message.content));
      const submitted = this.submitted.find(
        (item) => matchesSubmittedInput(item, message),
      ) ?? this.submitted.find((item, index) =>
        index === 0 && item.clientGenerated && nativeText === item.text,
      );
      if (submitted) {
        this.submitted.splice(this.submitted.indexOf(submitted), 1);
        this.finishAssistantEnvelope();
        this.turnId = message.uuid;
        this.currentClientId = submitted.clientId;
        this.nativeRetry = null;
        this.linkNativeUserMessage(submitted, message.uuid);
      }
    }
    if (message.type === "stream_event") {
      const event: any = message.event;
      if (event?.type === "message_start") {
        const previous = this.currentAssistant;
        if (previous) this.finishAssistantEnvelope();
        const envelope = this.beginAssistant();
        if (typeof event.message?.id === "string")
          envelope.nativeId = event.message.id;
        // Opening an empty envelope changes no public state. Avoid a full snapshot
        // and per-subscriber authorization before the first visible delta.
        if (!previous) return;
      } else if (event?.type === "message_stop") {
        this.finishAssistantEnvelope();
      } else if (event?.type === "message_delta" && event.delta?.stop_reason === "end_turn" &&
        this.currentAssistant && message.parent_tool_use_id == null) {
        this.settleAssistant(this.currentAssistant, true);
      } else if (event?.type === "content_block_stop" && this.currentAssistant) {
        const block = this.currentAssistant.blocks.get(event.index);
        if (block?.type === "text" || block?.type === "thinking") this.settleAssistant(this.currentAssistant);
      } else if (
        event?.type === "content_block_start" &&
        event.content_block?.type === "thinking" &&
        message.parent_tool_use_id === null
      ) {
        this.appendThinking(
          this.assistantEnvelope(),
          event.index,
          String(event.content_block.thinking || ""),
        );
      } else if (
        event?.type === "content_block_delta" &&
        event.delta?.type === "thinking_delta" &&
        message.parent_tool_use_id === null
      ) {
        this.appendThinking(
          this.assistantEnvelope(),
          event.index,
          String(event.delta.thinking || ""),
        );
      } else if (
        event?.type === "content_block_start" &&
        event.content_block?.type === "tool_use"
      ) {
        const envelope = this.assistantEnvelope();
        this.startTool(
          envelope,
          event.index,
          event.content_block.id,
          event.content_block.name || "",
          event.content_block.input,
        );
      } else if (
        event?.type === "content_block_delta" &&
        event.delta?.type === "input_json_delta"
      ) {
        const envelope = this.assistantEnvelope();
        const partial =
          (envelope.inputDeltas.get(event.index) || "") +
          String(event.delta.partial_json || "");
        envelope.inputDeltas.set(event.index, partial);
        const tool = envelope.blocks.get(event.index);
        if (tool?.type === "tool_use") {
          try {
            const value = JSON.parse(partial);
            if (value && typeof value === "object" && !Array.isArray(value)) {
              const input = {
                ...(tool.input && typeof tool.input === "object" ? tool.input : {}),
                ...value,
              };
              envelope.blocks.set(event.index, { ...tool, input });
              const target = this.assistant(
                this.textBlock(envelope),
              );
              this.upsert({
                ...target,
                content_blocks: [...envelope.blocks.values()].sort(
                  (a, b) => a.index - b.index,
                ),
              });
              this.publishActivity(envelope, tool.id, tool.name, input);
            }
          } catch {
            /* Claudian keeps the last valid tool snapshot until JSON is complete. */
          }
        }
      } else if (
        event?.type === "content_block_start" &&
        event.content_block?.type === "text" &&
        message.parent_tool_use_id === null
      ) {
        const envelope = this.assistantEnvelope();
        const value = String(event.content_block.text || "");
        if (!value && !previousRetry) return;
        if (value) this.appendText(envelope, event.index, value);
      } else if (
        event?.type === "content_block_delta" &&
        event.delta?.type === "text_delta" &&
        message.parent_tool_use_id === null
      ) {
        const envelope = this.assistantEnvelope();
        const value = String(event.delta.text || "");
        if (!value && !previousRetry) return;
        if (value) this.appendText(envelope, event.index, value);
      }
      this.publish();
      return;
    }
    if (message.type === "assistant") {
      const isSubagent = (message.parent_tool_use_id ?? null) !== null;
      if (isSubagent) {
        this.publish();
        return;
      }
      const nativeId =
        typeof message.message.id === "string" ? message.message.id : undefined;
      if (message.error) {
        const text = textContent(message.message.content).trim().slice(0, 8000) || 'Claude 执行失败';
        this.upsertError(nativeId || message.uuid, text, claudeErrorCode(text, message.error));
        this.publish();
        return;
      }
      this.recordObservedModel(message.message.model);
      let envelope =
        (nativeId
          ? this.completedAssistants.find(
              (candidate) => candidate.nativeId === nativeId,
            )
          : undefined) ??
        (this.currentAssistant &&
          (!nativeId || !this.currentAssistant.nativeId || this.currentAssistant.nativeId === nativeId)
          ? this.currentAssistant : undefined);
      if (!envelope) {
        const streamed = this.completedAssistants.find((candidate) => !nativeId || !candidate.nativeId);
        if (streamed) envelope = streamed;
        else {
          this.finishAssistantEnvelope();
          envelope = this.beginAssistant();
        }
      }
      this.mergeCompletedAssistant(
        envelope,
        nativeId,
        message.message.content,
      );
      const visibleText = !!textContent(message.message.content).trim();
      if (visibleText || envelope !== this.currentAssistant) {
        this.settleAssistant(envelope, visibleText && message.message.stop_reason === "end_turn");
      }
      this.publish();
      return;
    }
    if (message.type === "user") {
      const content = Array.isArray(message.message.content)
        ? message.message.content
        : [];
      const results = content.filter(
        (block: any) =>
          block?.type === "tool_result" &&
          typeof block.tool_use_id === "string",
      );
      for (const block of results)
        this.finishTool(
          (block as any).tool_use_id,
          !!(block as any).is_error,
          textContent((block as any).content),
        );
      if (!results.length && message.parent_tool_use_id) {
        const rawResult = (message as any).tool_use_result;
        const resultText =
          typeof rawResult === "string"
            ? rawResult
            : textContent(rawResult) || textContent(message.message.content);
        this.finishTool(message.parent_tool_use_id, false, resultText);
      }
      this.publish();
      return;
    }
    if (message.type === "tool_progress") {
      const envelope = this.assistantEnvelope();
      this.startTool(
        envelope,
        envelope.blocks.size,
        message.tool_use_id,
        message.tool_name,
        {},
      );
      this.publish();
      return;
    }
    if (message.type === "result") {
      if (message.subtype === 'success' && !message.is_error) return;
      const errors = message.subtype === 'success' ? [message.result || ''] : message.errors ?? [];
      const detail = errors.filter(error => !isClaudeExecutionDiagnostic(error)).join('\n').trim();
      const diagnostic = errors.some(isClaudeExecutionDiagnostic);
      if (!detail && diagnostic && (
        message.terminal_reason === 'aborted_tools' || message.terminal_reason === 'aborted_streaming'
      )) return;
      const status = message.subtype === 'success' ? message.api_error_status : undefined;
      const code = claudeErrorCode(`${status ?? ''} ${detail}`);
      if (this.messages.some(item => item.turn_id === this.turnId && item.phase === 'error' && !item.error?.will_retry && (
        !detail || item.text === detail || (code && item.error?.code === code)
      ))) return;
      this.upsertError(message.uuid, detail || (diagnostic ? 'Claude 提前结束了本轮，未生成最终回复。' : 'Claude 执行失败'), code);
    }
  }

  private upsertError(nativeId: string, text: string, code?: string, willRetry = false) {
    const id = conversationMessageId('', 'assistant', nativeId);
    if (willRetry) this.nativeRetry = {message_id:id, started_at:new Date().toISOString()};
    else this.nativeRetry = null;
    this.upsert({
      id, role: 'assistant', text,
      timestamp: new Date().toISOString(), turn_id: this.turnId || undefined,
      phase: 'error', streaming: false, content_blocks: [],
      error: { ...(code ? {code} : {}), will_retry: willRetry },
    });
    this.assistantIds.add(id);
  }

  private textDeltaId(message: SDKMessage) {
    return message.type === 'stream_event' && message.parent_tool_use_id === null &&
      message.event.type === 'content_block_delta' && message.event.delta.type === 'text_delta' &&
      this.currentAssistant?.nativeId;
  }

  private completedNativeTurn(message: SDKMessage) {
    return (
      message.type === "assistant" &&
      !message.error &&
      message.parent_tool_use_id === null &&
      message.message.stop_reason === "end_turn" &&
      !!textContent(message.message.content).trim()
    );
  }

  private linkNativeUserMessage(pending: Pending, nativeId: string) {
    const linked = pending as Pending & { nativeLinked?: boolean };
    if (linked.nativeLinked) return;
    linked.nativeLinked = true;
    const optimisticId = conversationMessageId("", "user", pending.userId);
    const nativeMessageId = conversationMessageId("", "user", nativeId);
    const index = this.messages.findIndex(message => message.id === optimisticId);
    if (index < 0) return;
    const existing = this.messages.findIndex(
      (message) => message.id === nativeMessageId,
    );
    const message = {
      ...this.messages[index],
      id: nativeMessageId,
      turn_id: nativeId,
      ...(pending.clientId ? { native_client_id: pending.clientId } : {}),
    };
    if (existing >= 0 && existing !== index) this.messages[existing] = message;
    else this.messages[index] = message;
    if (existing >= 0 && existing !== index) this.messages.splice(index, 1);
    for (const [activityId, activity] of this.liveActivities) {
      if (activity.after_message_id === optimisticId) {
        this.liveActivities.set(activityId, { ...activity, after_message_id: nativeMessageId });
      }
    }
    this.publish();
  }

  private appendText(envelope: AssistantEnvelope, index: number, text: string) {
    envelope.sawText = true;
    this.stage = "answering";
    const current = this.assistant(this.textBlock(envelope));
    const old = envelope.blocks.get(index),
      previous = old?.type === "text" ? old.text : "";
    envelope.blocks.set(index, { type: "text", index, text: previous + text });
    this.upsert({
      ...current,
      text: current.text + text,
      content_blocks: [...envelope.blocks.values()].sort(
        (a, b) => a.index - b.index,
      ),
      streaming: true,
    });
  }

  private sdkOptions(model?: string, providerEnvironment?: Record<string, string>, platform?: Partial<AgentContext>, prefix?: string) {
    const environment = platform?.platformToolEnvironment ?? this.platformToolEnvironment;
    const directories = platform ? platform.platformSkillDirectories ?? [] : this.skillDirectories;
    const platformMcp = agentDocsMcpConnection(environment);
    const text = platform?.platformToolInstructions;
    const current = text === undefined ? this.platformContext : {
      text, guidance: platformRecordGuidance(text), role: platformChannelRole(text),
    };
    let platformPrefix = this.systemPlatformInstructions ?? prefix ?? '';
    if (current && current.text !== platformPrefix) {
      // A resumed coordinator can have an older project brief. Other threads
      // retain the original catalog prefix but use the current guidance.
      if (current.role) platformPrefix = current.text;
      else {
        const saved = platformRecordGuidance(platformPrefix);
        if (saved) platformPrefix = platformPrefix.replace(saved, () => current.guidance ?? '');
      }
    }
    const instructions = [this.instructions, platformPrefix].filter(Boolean).join('\n\n');
    const options: Options = {
      cwd: this.cwd,
      includePartialMessages: true,
      permissionMode: "bypassPermissions",
      allowDangerouslySkipPermissions: true,
      settingSources: ["user", "project", "local"],
      ...(directories?.length ? { additionalDirectories: directories } : {}),
      tools: { type: "preset", preset: "claude_code" },
      ...(platformMcp && { mcpServers: { agent_manager: { type: "http", ...platformMcp, alwaysLoad: true } } }),
      persistSession: true,
      ...(providerEnvironment || environment
        ? { env: { ...(providerEnvironment || process.env), ...environment } }
        : {}),
      ...(this.provider?.adaptiveThinking
        ? { thinking: { type: "adaptive" as const } }
        : {}),
      ...(instructions
        ? {
            systemPrompt: {
              type: "preset",
              preset: "claude_code",
              append: instructions,
            },
          }
        : {}),
      ...(model ? { model } : {}),
    };
    return options;
  }

  private nativeCredential(options: Options) {
    if (!options.env?.CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR || !this.provider?.direct) return;
    const resolved = this.provider.direct(options.model || this.provider.defaultModel || '');
    if (!resolved || resolved.baseUrl !== options.env.ANTHROPIC_BASE_URL)
      throw Error('Claude Provider 已变更，请重新启动会话');
    return resolved.key;
  }

  private currentDirect(connection: ClaudeConnection) {
    try {
      if (connection.scope !== this.provider?.runtimeScope) return false;
      const key = this.nativeCredential(connection.options);
      return !!key && connection.launchKey === keyDigest(key);
    } catch { return false; }
  }

  private connect(options: Options, abort: AbortController): ClaudeConnection {
    const input = new ClaudeInputStream();
    const key = this.nativeCredential(options);
    const grant = key ? undefined : this.provider?.bindMessages?.(options.model || this.provider.defaultModel || '');
    try {
      const conversation = query({ prompt: input, options: {
        ...options,
        ...(key && {
          spawnClaudeCodeProcess: ({command,args,env,cwd,signal}: import('@anthropic-ai/claude-agent-sdk').SpawnOptions) => {
            const child = spawn(command,args,{cwd,env,signal,stdio:['pipe','pipe','pipe','pipe']});
            (child.stdio[3] as import('node:stream').Writable).on('error',()=>{}).end(key);
            child.stderr.resume();
            return child;
          },
        }),
        ...(grant && { env: { ...options.env, ANTHROPIC_CUSTOM_HEADERS: 'x-octo-runtime: ' + grant.headers['x-octo-runtime'] } }),
        abortController: abort,
        hooks: { PreToolUse: [{matcher:'AskUserQuestion', timeout:3600,
          hooks:[this.questions.handler(() => this.abort === abort ? this.turnId : null, abort.signal)]}] },
        // Use a local native title instead of sending the first prompt to the
        // shared provider a second time for the CLI's automatic title.
        ...((grant || key) && !this.resumeOnNextQuery && { title: 'AgentManager ' + this.id.slice(0, 8) }),
        ...(this.resumeOnNextQuery ? { resume: this.id } : { sessionId: this.id }),
      } });
      return { options, scope: this.provider?.runtimeScope, launchKey: key && keyDigest(key), grant, input, abort,
        query: conversation, iterator: conversation[Symbol.asyncIterator]() };
    } catch (error) {
      void grant?.close();
      input.close();
      throw error;
    }
  }

  private disposeConnection(connection: ClaudeConnection) {
    void connection.grant?.close();
    connection.input.close();
    try { connection.query.close(); } catch { /* The CLI may have exited. */ }
  }

  private takeIdle() {
    const idle = idleQueries.get(this);
    if (!idle) return;
    clearTimeout(idle.expiry);
    idle.connection.unwatch?.();
    idleQueries.delete(this);
    return idle.connection;
  }

  private discardIdle() {
    const idle = this.takeIdle();
    if (idle) this.disposeConnection(idle);
  }

  private keepIdle(connection: ClaudeConnection) {
    if (!connection.scope || draining || connection.abort.signal.aborted || (!connection.launchKey && !connection.grant?.suspend())) return false;
    if (idleQueries.size >= maxIdleQueries) idleQueries.keys().next().value?.discardIdle();
    const expiry = setTimeout(() => this.discardIdle(), idleMs).unref();
    idleQueries.set(this, { connection, expiry });
    if (connection.launchKey) {
      const check = () => {
        if (!this.currentDirect(connection)) this.discardIdle();
      };
      connection.unwatch = onEnvironmentChange(check);
      check();
      if (!idleQueries.has(this)) return true;
    }
    // Watch for a CLI exit between turns. Once claimed, pass this exact read to
    // the foreground loop so there is only one consumer of SDK events.
    const watch = () => {
      connection.first = connection.iterator.next();
      connection.first.then(next => {
        if (idleQueries.get(this)?.connection !== connection) return;
        if (!next.done && ['command_lifecycle', 'system'].includes(next.value.type)) watch();
        else this.discardIdle();
      }, () => {
        if (idleQueries.get(this)?.connection === connection) this.discardIdle();
      });
    };
    watch();
    return true;
  }

  needsPrewarm() {
    if (!this.provider?.runtimeScope || this.busy || draining) return false;
    const idle = idleQueries.get(this);
    if (!idle) return true;
    idle.expiry.refresh();
    idleQueries.delete(this);
    idleQueries.set(this, idle);
    return false;
  }

  async prewarm(stillCurrent?: () => boolean | Promise<boolean>, platform?: Partial<AgentContext>, prefix?: string) {
    const provider = this.provider;
    if (!provider?.runtimeScope || !this.needsPrewarm()) return;
    const model = this.model;
    const env = await (await import('./providers.js')).claudeProviderEnvironment(provider, model);
    if (stillCurrent && !await stillCurrent()) return;
    if (runtimes.get(this.id) !== this || this.busy || idleQueries.has(this) ||
        this.provider !== provider || this.model !== model || draining) return;
    // Derive the same options as submission without committing speculative catalog changes.
    const connection = this.connect(this.sdkOptions(model, env, platform, prefix), new AbortController());
    if (!this.keepIdle(connection)) this.disposeConnection(connection);
  }

  private async run(pending: Pending) {
    const runAt = performance.now();
    this.busy = true;
    this.stage = "waiting";
    this.turnId = pending.userId;
    this.currentClientId = pending.clientId;
    this.currentInputUuid = undefined;
    this.currentNativeUserSeen = false;
    this.submitted = [];
    this.completedTurnId = null;
    this.startedAt = new Date().toISOString();
    this.lastActivity = this.startedAt;
    runtimeEvents.changed(this.id);
    this.completedAt = null;
    this.assistantIds.clear();
    this.activities.clear();
    this.liveActivities.clear();
    this.commands.clear();
    this.assistantOrdinal = 0;
    this.currentAssistant = null;
    this.completedAssistants = [];
    this.upsert({
      id: conversationMessageId("", "user", pending.nativeUuid ?? pending.userId),
      role: "user",
      text: pending.text.trim() || "请查看附件。",
      timestamp: this.startedAt,
      ...(pending.attachments.length ? { attachments: pending.attachments } : {}),
      turn_id: pending.userId,
      client_id: pending.clientId,
      ...(pending.nativeUuid === pending.userId && pending.clientId && pending.clientId !== pending.userId
        ? { native_client_id: pending.clientId }
        : {}),
      queued: false,
      streaming: false,
    });
    this.publish();
    let abort = new AbortController();
    this.abort = abort;
    const sessionId = this.id;
    let completedSuccessfully = false;
    let reusable = false;
    let connection: ClaudeConnection | undefined;
    try {
      if (!pending.nativeUuid)
        pending.nativeUuid = randomUUID() as Pending["nativeUuid"];
      const currentInput = await userMessage(pending, sessionId, pending.priority);
      if (abort.signal.aborted) return;
      const resume = this.resumeOnNextQuery;
      if (!resume && this.transferHistory) {
        const content = currentInput.message.content;
        currentInput.message.content = [
          {type: 'text', text: engineHistoryBlock(this.transferHistory)},
          ...typeof content === 'string' ? [{type: 'text' as const, text: content}] : content,
        ];
      }
      const model = this.queryModel = this.model;
      this.setPlatformPrefix('');
      const providerEnvironment = this.provider
        ? await (await import("./providers.js")).claudeProviderEnvironment(
            this.provider,
            model,
          )
        : undefined;
      const options = this.sdkOptions(model, providerEnvironment);
      if (abort.signal.aborted) return;
      const key = this.nativeCredential(options);
      const idle = this.takeIdle();
      if (idle && idle.scope === this.provider?.runtimeScope && isDeepStrictEqual(idle.options, options) &&
          this.compaction?.status !== 'running' && (key ? idle.launchKey === keyDigest(key) : idle.grant?.resume())) {
        connection = idle;
        this.abort = abort = idle.abort;
      } else {
        if (idle) this.disposeConnection(idle);
        connection = this.connect(options, abort);
      }
      const { input, iterator, grant } = connection;
      this.activeDirect = connection.launchKey ? connection : undefined;
      this.input = input;
      this.active = connection.query;
      this.currentInputUuid = currentInput.uuid;
      const sent = this.appendKnowledgeUpdate(currentInput,pending);
      if (grant?.timing) {
        grant.timing.input = pending.timing;
        grant.timing.runAt = runAt;
        grant.timing.queryAt = performance.now();
        grant.timing.reused = connection === idle;
        grant.timing.requestCount = 0;
        grant.timing.toolGeneration = active => {
          if (this.abort !== abort || abort.signal.aborted) return;
          const previous = this.generatingTools;
          this.generatingTools += active ? 1 : -1;
          if (!previous || !this.generatingTools) this.publish();
        };
      }
      input.push(currentInput);
      sent?.();
      this.resumeOnNextQuery = true;
      let reportedDirect = false;
      let receiptDeadline: number | undefined;
      while (!abort.signal.aborted) {
        const next = await nextMessage(iterator, abort.signal, receiptDeadline, connection.first);
        connection.first = undefined;
        if (!next || next.done || abort.signal.aborted) break;
        const message = next.value;
        if (connection.launchKey && message.type === 'assistant' && !message.parent_tool_use_id && !reportedDirect) {
          reportedDirect = true;
          traceRoute(undefined, {agent:'claude',provider:this.provider!.id,session:this.id,model,
            input:'anthropic_messages',output:'anthropic_messages',payload:{}})?.finish(undefined,true);
        }
        // An SDK result for interrupted work can arrive before the input
        // already queued in this same query starts. Leave it on that stream.
        if (this.submitted.length && message.type === 'result' && message.subtype === 'error_during_execution' &&
            message.errors?.length && message.errors.every(isClaudeExecutionDiagnostic) &&
            (message.terminal_reason === 'aborted_tools' || message.terminal_reason === 'aborted_streaming' ||
             message.errors.some(error => error.startsWith('[ede_diagnostic] result_type=user ') && error.endsWith(' stop_reason=tool_use')))) {
          receiptDeadline ??= Date.now() + 60_000;
          continue;
        }
        const outstanding = this.submitted.length;
        const followup = message.type === "user" && this.submitted.some((item) => matchesSubmittedInput(item, message));
        const current =
          message.type === "user" &&
          !message.parent_tool_use_id &&
          !followup &&
          !this.currentNativeUserSeen &&
          (
            !this.currentInputUuid ||
            message.uuid === this.currentInputUuid ||
            textContent(message.message.content) ===
              textContent(currentInput.message.content)
          );
        if (current) this.currentNativeUserSeen = true;
        if ((message.type === 'result' || message.type === 'assistant' || message.type === 'stream_event') && this.submitted.length) {
          // A result may acknowledge several inputs even when user echoes are disabled.
          const receipts = new Set([message.user_message_uuid, ...(message.user_message_uuids ?? [])]);
          for (const item of this.submitted.filter(item => receipts.has(item.userId))) {
            this.submitted.splice(this.submitted.indexOf(item), 1);
            this.finishAssistantEnvelope();
            this.turnId = item.userId;
            this.currentClientId = item.clientId;
            this.linkNativeUserMessage(item, item.userId);
          }
        }
        const deltaId = grant?.timing?.firstText && this.textDeltaId(message);
        const published = deltaId && grant?.timing?.firstText?.get(deltaId);
        const receivedAt = published ? performance.now() : undefined;
        this.consume(message, current);
        if (published && receivedAt !== undefined) {
          grant?.timing?.firstText?.delete(deltaId);
          published(receivedAt);
        }
        if (this.submitted.length < outstanding) receiptDeadline = undefined;
        const nativeTurnCompleted = this.completedNativeTurn(message);
        if (message.type === "result" || nativeTurnCompleted) {
          if (this.submitted.length) {
            receiptDeadline ??= Date.now() + 60_000;
            continue;
          }
          completedSuccessfully =
            message.type === "result" ? message.subtype === "success" && !message.is_error : true;
          reusable = message.type === 'result' && completedSuccessfully && pending.text !== '/compact' && !this.pendingModelMismatch;
          // A Claude result is the end of the current native turn. The SDK
          // sometimes omits that result after a native end_turn, and its input
          // stream can remain open after either completion signal. Do not wait
          // for closure before releasing the runtime or starting a follow-up.
          break;
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        const text = error instanceof Error ? error.message : "Claude 连接失败";
        this.upsertError(`error:${this.turnId}`, text, claudeErrorCode(text));
      }
    } finally {
      if (connection) {
        this.generatingTools = 0;
        if (connection.grant?.timing) {
          connection.grant.timing.firstText = undefined;
          connection.grant.timing.toolGeneration = undefined;
        }
        if (!reusable || !this.keepIdle(connection)) this.disposeConnection(connection);
      }
      this.questions.clear();
      if (this.pendingModelMismatch && this.queryModel) {
        const observed = this.pendingModelMismatch;
        this.pendingModelMismatch = null;
        this.upsert({
          id: conversationMessageId(
            this.turnId || "claude",
            "assistant",
            `model-mismatch:${this.turnId}`,
          ),
          role: "assistant",
          text: `Provider 实际返回模型 ${observed}，与所选模型 ${this.queryModel} 不一致。该结果未按所选模型执行，请检查 Provider 路由或模型目录。`,
          timestamp: new Date().toISOString(),
          turn_id: this.turnId || undefined,
          phase: "error",
          streaming: false,
          error: { code: "model_mismatch", will_retry: false },
        });
      }
      this.queryModel = undefined;
      this.active = null;
      this.activeDirect = undefined;
      this.input = null;
      this.abort = null;
      this.busy = false;
      this.stage = "idle";
      this.completedAt ??= new Date().toISOString();
      this.nativeRetry = null;
      this.settleCompaction(abort.signal.aborted ? 'interrupted' : 'failed');
      if (this.submitted.length && !abort.signal.aborted) {
        this.upsertError(`unconfirmed:${this.turnId}`, '后续消息的执行结果尚未确认，请核对会话记录。', 'submission_unknown');
      }
      this.submitted = [];
      this.completedTurnId = this.observedTurnId();
      this.finalizeAssistantMessages(completedSuccessfully);
      for (const [id, activity] of this.activities)
        if (activity.status === "running") this.finishTool(id);
      this.publish();
      if (!abort.signal.aborted) runtimeEvents.changed(this.id);
    }
  }

  /** Claude emits assistant protocol messages for commentary and tool rounds as
   * well as the conclusion. Only a successful final text message represents the
   * answer; tools stay in the shared progress transcript. */
  private finalizeAssistantMessages(success: boolean) {
    const assistants = [...this.assistantIds].flatMap((id) => {
      const message = this.messages.find((item) => item.id === id);
      return message && message.role === "assistant" ? [message] : [];
    });
    const last = assistants.at(-1);
    const finalMessage = success && last?.phase !== "error" && last?.content_blocks?.some(
      (block) => block.type === "text" && !!block.text.trim(),
    ) ? last : undefined;
    for (const message of assistants) {
      if (message.phase === "error") {
        this.upsert({ ...message, streaming: false });
        continue;
      }
      const final = message === finalMessage;
      this.upsert({
        ...message,
        phase: final ? "final" : "commentary",
        streaming: false,
        ...(final && this.completedAt ? { timestamp: this.completedAt } : {}),
      });
    }
  }

  async stopTurn(turnId:string):Promise<boolean> {
    if(!this.busy)return false;
    if(
      turnId!==this.turnId &&
      turnId!==this.currentClientId &&
      turnId!==this.id
    )return false;
    await this.interrupt();
    return true;
  }
  async interrupt() {
    const turnId = this.turnId;
    if (!this.busy || !turnId) return;
    const active = this.active;
    this.closeActiveQuery();
    // Closing the query and aborting its transport are authoritative local
    // stop signals. The SDK's interrupt RPC may wait on a remote stream that is
    // already gone; never keep the session busy while waiting for that courtesy
    // notification to settle.
    this.active = null;
    this.abort = null;
    this.busy = false;
    this.stage = "idle";
    this.completedAt = new Date().toISOString();
    this.nativeRetry = null;
    this.settleCompaction('interrupted');
    this.completedTurnId = this.observedTurnId();
    for (const [id, activity] of this.activities)
      if (activity.status === "running") this.finishTool(id);
    this.publish();
    runtimeEvents.changed(this.id);
    void Promise.resolve()
      .then(() => active?.interrupt())
      .catch(() => {
        /* Closing the query remains authoritative. */
      });
  }
  private closeActiveQuery() {
    const active = this.active;
    const abort = this.abort;
    this.active = null;
    this.abort = null;
    try {
      active?.close();
    } catch {
      // The SDK process may already have exited.
    }
    try {
      abort?.abort();
    } catch {
      // Query close is the primary lifecycle boundary.
    }
  }
  close() {
    this.discardIdle();
    this.closeActiveQuery();
    this.input?.close();
    this.input = null;
    this.pending.length = 0;
    this.busy = false;
    this.stage = "idle";
    this.questions.clear();
    runtimeEvents.changed(this.id);
  }
  private settleCompaction(status: 'failed' | 'interrupted') {
    if (this.compaction?.status !== 'running') return;
    const start = this.compaction.started_at;
    this.compaction = {...this.compaction, status, completed_at:this.completedAt,
      duration_ms:start ? Math.max(0, Date.now() - Date.parse(start)) : null};
  }
  async compact() {
    requireAcceptingWork();
    if (this.busy || this.running)
      throw Object.assign(
        Error("当前任务仍在运行，请在本轮结束后再压缩"),
        { submission: "rejected" },
      );
    this.compaction = {
      id: `compact:${new Date().toISOString()}`,
      status: "running",
      started_at: new Date().toISOString(),
      completed_at: null,
      duration_ms: null,
    };
    this.publish();
    const pending: Pending = {
      text: "/compact",
      attachments: [],
      userId: randomUUID(),
      clientGenerated: true,
    };
    this.start(pending);
  }
  setModel(preference: ModelPreference, nextTurn = false) {
    if (
      this.provider &&
      !this.provider.models.includes(preference.model)
    )
      throw Error(
        `所选模型 ${preference.model} 不属于当前 Provider ${this.provider.name}`,
      );
    const query = this.active;
    if (!nextTurn && query && preference.model) {
      return query.setModel(preference.model).then(() => {
        if (query === this.active) this.queryModel = preference.model;
        this.model = preference.model;
      });
    }
    this.model = preference.model || undefined;
  }
  executionState(): AgentRuntime['state'] {
    return this.questions.hasPending ? 'waiting_for_input' : this.busy ? 'running' : 'idle';
  }
  runtime(): AgentRuntime {
    const questions = this.questions.summary();
    return {
      source: "claude_agent_sdk",
      session_id: this.id,
      state: this.executionState(),
      last_activity_at: this.lastActivity,
      last_turn_ended_at: this.completedAt,
      ...(this.completedTurnId ? { completed_turn_id: this.completedTurnId } : {}),
      observed_at: new Date().toISOString(),
      reason: "Claude Agent SDK structured event stream",
      pending_question_count: questions.length,
      pending_questions: questions,
    };
  }
  selectedModel(): string | null {
    return this.model || this.provider?.defaultModel || null;
  }
}

const waitingKnowledge = new Map<string, PendingKnowledgeNotices>();
let draining = false;

function requireAcceptingWork() {
  if (draining) throw new AgentSubmissionError('服务正在重启，本次未发送，请稍后重试', 'rejected');
}

export async function drainClaudeRuntimes(signal: AbortSignal) {
  draining = true;
  const active = [...runtimes.values()];
  const close = () => {
    for (const runtime of active) runtime.close();
  };
  if (signal.aborted) return close();
  signal.addEventListener('abort', close, {once:true});
  try {
    await Promise.all(active.map(runtime => runtime.waitForIdle()));
    close();
  } finally {
    signal.removeEventListener('abort', close);
  }
}

export function notifyClaudeKnowledge(id: string, update: KnowledgeNoticeBatch) {
  const runtime = runtimes.get(id);
  if (runtime) {
    runtime.notifyPlatformKnowledge(update);
    return;
  }
  // A restored tab can observe publications before its first SDK query.
  const pending = waitingKnowledge.get(id) ?? new PendingKnowledgeNotices();
  pending.add(update);
  waitingKnowledge.delete(id);
  waitingKnowledge.set(id, pending);
  if (waitingKnowledge.size > 256) waitingKnowledge.delete(waitingKnowledge.keys().next().value!);
}

export function ensureClaudeRuntime(
  id: string,
  cwd: string,
  instructions?: string,
  preference?: ModelPreference,
  resume = false,
  provider: ClaudeProviderRuntime | null = null,
  platformToolEnvironment?: Record<string, string>,
  skillDirectories?: string[],
  platformInstructions?: string,
  systemPlatformInstructions = platformInstructions,
  transferHistory?: string,
) {
  let runtime = runtimes.get(id);
  if (!runtime) {
    runtime = new ClaudeRuntime(id, cwd, instructions, preference, resume, provider, platformToolEnvironment, skillDirectories, platformInstructions, systemPlatformInstructions, transferHistory);
    runtimes.set(id, runtime);
    const pending = waitingKnowledge.get(id);
    if (pending) {
      waitingKnowledge.delete(id);
      runtime.notifyPlatformKnowledge(pending.snapshot());
    }
  } else {
    runtime.configure(provider, preference);
    runtime.configurePlatformContext(instructions, platformToolEnvironment, skillDirectories, platformInstructions, systemPlatformInstructions);
  }
  return runtime;
}
export function claudeRuntime(id: string) {
  return runtimes.get(id);
}
export function releaseClaudeRuntime(id: string) {
  waitingKnowledge.delete(id);
  const runtime = runtimes.get(id);
  if (runtime) {
    runtime.close();
    runtimes.delete(id);
  }
}

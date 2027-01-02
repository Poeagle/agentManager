import { nativeBoundaryUsage } from './conversation-boundary-usage.js';
import { getAgent, agentContext, agentForSession } from "./agents/index.js";
import {
  type ConversationAsyncQuestion,
  type ConversationQuestionReply,
} from "./conversation-interactions.js";
import { open } from "fs/promises";
import { createHash } from "crypto";
import {
  nativeConversationFile,
  type PromptContextSession,
} from "./prompt-context.js";
import type { CliType } from "./session-identity.js";
import { publishConversationGeneratedImage, recoverConversationImageAttachments, type ConversationAttachment } from "./conversation-attachments.js";
import { sessionContextParts } from "../shared/conversation-context.js";

import type { AgentStatistics as ConversationStatistics } from "./agents/types.js";

// Keep the exact replacement link for server observers, outside the JSON transcript.
export const supersededAnswerId = Symbol('supersededAnswerId');
/** A thinking summary can arrive first and remain in content_blocks when the
 * adapter writes the public answer separately in text. Never flatten tools. */
export function publicAssistantText(message: Pick<ConversationMessage, 'content_blocks' | 'text'>, separator = '\n\n') {
  const blocks = message.content_blocks;
  if (!blocks?.length) return message.text;
  const body = blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join(separator);
  return body.trim() || blocks.some(block => block.type === 'tool_use') ? body : message.text;
}

export type ConversationMessage = import("./agents/types.js").AgentMessage & {
  usage?: Record<string,number|null>;
  injected_context?: string;
  [supersededAnswerId]?: string;
};

interface IndexedMessage extends Omit<ConversationMessage, "phase"> {
  offset: number;
  order: number;
  length: number;
  recordType: string;
  userEchoIds?: Set<string>;
  revisedAnswerOrder?: number;
  nativeItem: boolean;
  itemId?: string;
  declaredTurnId?: string;
  questionSignature?: string;
  questionCallId?: string;
  projectionIndex?: number;
  compactionEchoText?: string;
  statistics?: ConversationStatistics;
  resetBefore?: boolean;
  sourceRole?: "tool_result";
  toolResult?: { toolUseId: string; result: string; failed: boolean };
  phase?: "unknown" | "commentary" | "final" | "error";
}
interface NativeQuestionCall {
  offset: number;
  id: string;
  turnId?: string;
  signature: string;
}
interface TurnBoundary {
  offset: number;
  kind: "start" | "end";
  turnId: string;
}
function questionSignature(questions: ConversationAsyncQuestion[]) {
  return createHash("sha256")
    .update(
      JSON.stringify(
        questions.map((q) => ({ title: q.title, options: q.options })),
      ),
    )
    .digest("hex");
}
interface Index {
  inode: number;
  mtime: number;
  start: number;
  offset: number;
  partial: Buffer;
  messages: IndexedMessage[];
  generation: string;
  skipPartial: boolean;
  anchor: Buffer;
  questionCalls: NativeQuestionCall[];
  turnBoundaries: TurnBoundary[];
}
const WINDOW = 2 * 1024 * 1024;
const MAX_PAGE_READ = 256 * 1024;
const MAX_PAGE_GAP = 4096;
const MAX_RECORD = 512 * 1024;
const MAX_INPUT_RECORD = 16 * 1024 * 1024;
function recordLimit(buffer: Buffer, kind: CliType) {
  return getAgent(kind).history.file!.recordLimit(buffer);
}
async function previousWindow(
  handle: Awaited<ReturnType<typeof open>>,
  end: number,
) {
  let length = Math.min(WINDOW, end);
  while (true) {
    const start = Math.max(0, end - length),
      buffer = Buffer.alloc(end - start);
    await handle.read(buffer, 0, buffer.length, start);
    const newline = buffer.indexOf(10),
      skip = start ? newline + 1 : 0;
    if (
      start === 0 ||
      (newline >= 0 && newline < buffer.length - 1) ||
      length >= MAX_INPUT_RECORD + WINDOW
    )
      return {
        start,
        buffer,
        skip,
        nextStart: start + (skip >= buffer.length ? 0 : skip),
      };
    length = Math.min(MAX_INPUT_RECORD + WINDOW, length + WINDOW, end);
  }
}
const indexes = new Map<string, Index>();
const locks = new Map<string, Promise<unknown>>();

export function conversationMessageId(
  turnId: string,
  role: string,
  itemId?: string,
) {
  // Native item IDs are stable across the live protocol and the durable
  // transcript. Turn IDs are not: a provider can expose different container
  // IDs for the same item in those two channels.
  return createHash("sha256")
    .update(itemId ? `item:${role}:${itemId}` : `turn:${turnId}:${role}`)
    .digest("hex")
    .slice(0, 32);
}

function publicMessage(
  line: Buffer,
  kind: CliType,
  questionCallId?: string,
  projectionIndex?: number,
  projectFiles?: boolean,
) {
  return getAgent(kind).history.file!.project(line, questionCallId, {
    replacementIndex: projectionIndex,
    attachmentDigests: projectFiles,
    generatedImageData: projectFiles,
  });
}

function scan(
  buffer: Buffer,
  base: number,
  kind: CliType,
  questionCalls: NativeQuestionCall[],
  turnBoundaries: TurnBoundary[],
  context?: { nativeId?: string | null },
): IndexedMessage[] {
  const result: IndexedMessage[] = [],
    codec = getAgent(kind).history.file!;
  const addProjection = (
    record: Buffer,
    offset: number,
    length: number,
    projectionIndex?: number,
    order = offset,
    resetBefore = false,
  ) => {
    const parsed = codec.project(record, undefined, {
      ...context,
      ...(projectionIndex === undefined
        ? {}
        : { replacementIndex: projectionIndex }),
    });
    if (!parsed) return false;
    const { message, failure, recordType, turnId, itemId, clientId } = parsed;
    if (parsed.startsTurn && turnId && !boundaryOffsets.has(offset)) {
      turnBoundaries.push({kind:'start',turnId,offset});
      boundaryOffsets.add(offset);
    }
    const id =
      failure?.id ||
      (itemId
        ? conversationMessageId("", message.role, itemId)
        : turnId && message.role === "assistant"
          ? conversationMessageId(
              turnId,
              message.role,
              recordType === "completion_echo" ? undefined : String(offset),
            )
          : createHash("sha256")
              .update(`${offset}:${message.role}`)
              .digest("hex")
              .slice(0, 32));
    let compacted = parsed.compaction;
    if (compacted) {
      const index = samples.findIndex(item => item.offset > offset);
      const previous = samples[(index < 0 ? samples.length : index) - 1];
      const before = previous?.window;
      const after = samples[index]?.window ?? before;
      compacted = {
        ...compacted,
        ...(before ? { before_window: before } : {}),
        ...(after ? { after_window: after } : {}),
        after_tokens: compacted.after_tokens ??
          samples.find(item => item.offset > offset && item.tokens != null)?.tokens ?? null,
      };
    }
    result.push({
      id,
      role: message.role,
      text: message.text,
      injected_context: parsed.injectedContext,
      timestamp: message.timestamp,
      turn_id: turnId,
      ...(clientId ? { client_id: clientId } : {}),
      ...(parsed.contentBlocks?.length
        ? { content_blocks: parsed.contentBlocks }
        : {}),
      ...(message.role === "assistant"
        ? {
            phase:
              message.phase === "error"
                ? ("error" as const)
                : message.phase === "final"
                  ? ("final" as const)
                  : message.phase === "commentary"
                    ? ("commentary" as const)
                    : ("unknown" as const),
          }
        : {}),
      ...(failure ? { error: failure.error } : {}),
      offset,
      order,
      length,
      recordType,
      nativeItem: !!itemId,
      itemId,
      declaredTurnId: turnId,
      sourceRole: parsed.sourceRole,
      toolResult: parsed.toolResult,
      usage: parsed.usage,
      ...(parsed.presentation ? { presentation: parsed.presentation } : {}),
      ...(compacted ? { compaction: compacted } : {}),
      ...(parsed.compactionEchoText ? {compactionEchoText: parsed.compactionEchoText} : {}),
      ...(parsed.asyncQuestions
        ? { questionSignature: questionSignature(parsed.asyncQuestions) }
        : {}),
      ...(projectionIndex === undefined ? {} : { projectionIndex }),
      ...(resetBefore ? { resetBefore: true } : {}),
    });
    return true;
  };
  const samples: Array<{ offset: number; tokens: number | null; window: number | null }> = [];
  if (codec.contextSample) {
    for (let cursor = 0; cursor < buffer.length;) {
      const end = buffer.indexOf(10, cursor);
      if (end < 0) break;
      const sample = codec.contextSample(buffer.subarray(cursor, end));
      if (sample) samples.push({ offset: base + cursor, ...sample });
      cursor = end + 1;
    }
  }
  const boundaryOffsets = new Set(turnBoundaries.map((item) => item.offset));
  let start = 0;
  for (
    let end = buffer.indexOf(10);
    end >= 0;
    end = buffer.indexOf(10, start)
  ) {
    const record = buffer.subarray(start, end);
    const boundary = codec.turnBoundary?.(record);
    if (boundary && !boundaryOffsets.has(base + start)) {
      turnBoundaries.push({ ...boundary, offset: base + start });
      boundaryOffsets.add(base + start);
    }
    // Older native rollouts put async metadata on agent_message without an ID.
    // Bind it to the actual preceding request call, never infer from prose or
    // parse quoted tool results as interactive input.
    const call = codec.questionCall(record);
    if (call && !questionCalls.some((item) => item.offset === base + start))
      questionCalls.push({ ...call, offset: base + start });
    const offset = base + start,
      length = end - start;
    const replacements = codec.replacementHistory?.(record);
    if (replacements) {
      const projected: IndexedMessage[] = [];
      for (const [
        replacementOrder,
        replacementIndex,
      ] of replacements.entries()) {
        const previousLength = result.length;
        addProjection(
          record,
          offset,
          length,
          replacementIndex,
          offset + (replacementOrder + 1) / (replacements.length + 1),
          false,
        );
        if (result.length > previousLength) {
          const item = result.pop()!;
          if (item.presentation === "compaction_summary") projected.push(item);
        }
      }
      const hasSummary = projected.some(
        (message) => message.presentation === "compaction_summary",
      );
      let fallback: IndexedMessage | undefined;
      if (!hasSummary) {
        // Without projected summaries, keep the native event position for archived usage.
        if (addProjection(record, offset, length))
          fallback = result.pop();
      }
      result.push(...projected);
      if (fallback) result.push(fallback);
      start = end + 1;
      continue;
    }
    addProjection(record, offset, length);
    start = end + 1;
  }
  return result;
}
function appendScanned(
  messages: IndexedMessage[],
  scanned: IndexedMessage[],
  resetOld: boolean,
) {
  const resetAt = scanned.findIndex((message) => message.resetBefore);
  if (resetOld && resetAt >= 0) messages.length = 0;
  for (const message of scanned) {
    delete message.resetBefore;
    messages.push(message);
  }
}
function reconcileCompactionEchoes(messages: IndexedMessage[]): IndexedMessage[] {
  const result: IndexedMessage[] = [];
  for (const message of messages) {
    const previous = result.at(-1);
    if (message.compaction && message.compactionEchoText && previous?.recordType === 'native_message' &&
        previous.role === 'assistant' && previous.phase === 'final' && previous.nativeItem &&
        previous.text.replace(/\r\n/g, '\n') === message.compactionEchoText && previous.id !== message.id) {
      result.pop();
      message.compaction = {...message.compaction, replaces_message_id: previous.id};
    }
    result.push(message);
  }
  return result;
}

function projectToolResults(messages: IndexedMessage[]): IndexedMessage[] {
  const visible = messages.filter(
    (message) => message.sourceRole !== "tool_result",
  );
  const results = new Map<string, { result: string; failed: boolean }>();
  for (const message of messages) {
    if (message.sourceRole !== "tool_result") continue;
    if (message.toolResult)
      results.set(message.toolResult.toolUseId, {
        result: message.toolResult.result,
        failed: message.toolResult.failed,
      });
  }
  if (!results.size) return visible;
  return visible.map((message) =>
    message.content_blocks?.some((block) => block.type === "tool_use")
      ? {
          ...message,
          content_blocks: message.content_blocks.map((block) => {
            if (block.type !== "tool_use") return block;
            const result = results.get(block.id);
            if (!result) return block;
            return {
              ...block,
              status: result.failed
                ? ("failed" as const)
                : ("completed" as const),
              result: result.result,
              ...(result.failed ? { is_error: true } : {}),
            };
          }),
        }
      : message,
  );
}
/** Tool calls are live progress, never public conversation content. Normalize
 * every adapter's projected assistant message here so persisted history has
 * the same shape as the live message stream. */
function projectProgressBlocks(messages: IndexedMessage[]): IndexedMessage[] {
  return messages.flatMap((message) => {
    if (message.role !== "assistant" || !message.content_blocks?.length)
      return [message];
    const visible = message.content_blocks.filter(
      (block) => block.type === "text" || block.type === "thinking",
    );
    if (visible.length === message.content_blocks.length) return [message];
    return [{
      ...message,
      content_blocks: visible.length ? visible : undefined,
    }];
  });
}
function compactTurnMessages(messages: IndexedMessage[]): IndexedMessage[] {
  const result: IndexedMessage[] = [];
  for (const message of messages) {
    if (
      message.role === "assistant" &&
      message.recordType === "native_message" &&
      message.content_blocks?.length &&
      message.content_blocks.some(
        (block) => block.type !== "text" && block.type !== "thinking",
      )
    ) {
      const previous = result.at(-1);
      if (
        previous?.role === "assistant" &&
        previous.recordType === "native_message" &&
        (!previous.turn_id ||
          !message.turn_id ||
          previous.turn_id === message.turn_id)
      ) {
        previous.text = "";
        previous.content_blocks = [
          ...(previous.content_blocks || []),
          ...message.content_blocks.map((block, index) => ({
            ...block,
            index: (previous.content_blocks?.length || 0) + index,
          })),
        ];
        previous.phase = message.phase;
        previous.timestamp = message.timestamp;
        continue;
      }
    }
    result.push(message);
  }
  return result;
}
function bindTurnBoundaries(
  messages: IndexedMessage[],
  boundaries: TurnBoundary[],
) {
  boundaries.sort((a, b) => a.offset - b.offset);
  let cursor = 0,
    active: string | undefined;
  for (const message of messages) {
    if (message.sourceRole === "tool_result") continue;
    if (
      message.presentation === "compaction_summary" ||
      message.projectionIndex !== undefined
    )
      continue;
    while (
      cursor < boundaries.length &&
      boundaries[cursor].offset < message.offset
    ) {
      const boundary = boundaries[cursor++];
      active = boundary.kind === "start" ? boundary.turnId : undefined;
    }
    while (
      cursor < boundaries.length &&
      boundaries[cursor].offset === message.offset &&
      boundaries[cursor].kind === "start"
    )
      active = boundaries[cursor++].turnId;
    // A bounded cold window may start inside a completed turn. Its closing
    // boundary still identifies that prefix without reading the whole rollout.
    const next = boundaries[cursor];
    const canonical =
      active ||
      message.declaredTurnId ||
      (next?.kind === "end" ? next.turnId : undefined);
    if (canonical && message.turn_id !== canonical) {
      message.turn_id = canonical;
      if (
        message.phase !== "error" &&
        (message.role === "assistant" || message.itemId)
      )
        message.id = conversationMessageId(
          canonical,
          message.role,
          message.questionCallId ||
            message.itemId ||
            (message.recordType === "completion_echo"
              ? undefined
              : String(message.offset)),
        );
    }
    while (
      cursor < boundaries.length &&
      boundaries[cursor].offset === message.offset
    ) {
      const boundary = boundaries[cursor++];
      active = boundary.kind === "start" ? boundary.turnId : undefined;
    }
  }
  return messages;
}
function bindQuestionCalls(
  messages: IndexedMessage[],
  calls: NativeQuestionCall[],
) {
  calls.sort((a, b) => a.offset - b.offset);
  for (const message of messages) {
    if (!message.questionSignature || message.nativeItem) continue;
    let source: NativeQuestionCall | undefined;
    for (let i = calls.length - 1; i >= 0; i--) {
      const call = calls[i];
      if (
        call.offset < message.offset &&
        call.signature === message.questionSignature &&
        (!message.turn_id || !call.turnId || message.turn_id === call.turnId)
      ) {
        source = call;
        break;
      }
    }
    if (source) {
      message.questionCallId = source.id;
      message.turn_id ||= source.turnId;
      message.id = conversationMessageId(
        message.turn_id || "async",
        message.role,
        source.id,
      );
      message.nativeItem = true;
    }
  }
  return messages;
}
/** An adapter can emit visible reasoning and answer fragments with one native
 * message identity. Keep the answer record's lifecycle and all reasoning. */
function reconcileNativeReasoning(previous: IndexedMessage, message: IndexedMessage): IndexedMessage {
  if (message.role !== 'assistant' || message.recordType !== 'native_message' ||
      previous.recordType !== 'native_message' || !message.itemId || previous.itemId !== message.itemId ||
      previous.phase === 'error') return message;
  const reasoning = [...(previous.content_blocks ?? []), ...(message.content_blocks ?? [])]
    .flatMap(block => block.type === 'thinking' ? [block.text] : []);
  if (!reasoning.length) return message;
  const primary = message.text.trim() || !previous.text.trim() ? message : previous;
  const blocks = primary.content_blocks?.filter(block => block.type !== 'thinking') ?? [];
  if (!blocks.length && primary.text) blocks.push({type:'text',text:primary.text,index:0});
  let index = blocks.reduce((max, block) => Math.max(max, block.index), -1) + 1;
  return {
    ...primary,
    content_blocks: [
      ...blocks,
      ...Array.from(new Set(reasoning), text => ({type:'thinking' as const, text, index:index++})),
    ],
  };
}

function dedupe(messages: IndexedMessage[], boundaries: TurnBoundary[]): IndexedMessage[] {
  const result: IndexedMessage[] = [];
  const indexes = new Map<string, number>();
  const priority = (message: IndexedMessage) =>
    message.recordType === "compaction_summary"
      ? 7
      : message.recordType === "async_question" || message.recordType === "async_progress"
        ? 6
        : message.recordType === "shared_context"
          ? 5
          : message.recordType === "event_user_item"
            ? 4
            : message.recordType === "native_message"
              ? 3
              : message.recordType === "event_message"
                ? 2
                : 1;
  for (const message of messages) {
    if (message.sourceRole === "tool_result") {
      result.push(message);
      continue;
    }
    if (message.phase === "error") {
      const existing = indexes.get(message.id);
      if (existing === undefined) {
        indexes.set(message.id, result.length);
        result.push(message);
      } else result[existing] = message;
      continue;
    }
    const existing = indexes.get(message.id);
    if (existing === undefined) {
      indexes.set(message.id, result.length);
      result.push(message);
    } else if (priority(message) >= priority(result[existing]))
      result[existing] = reconcileNativeReasoning(result[existing], message);
  }

  const turns: IndexedMessage[][] = [];
  const nativeTurnIds = new Set(boundaries.map(boundary => boundary.turnId));
  let turn: IndexedMessage[] = [];
  let currentNativeTurn: string | undefined;
  let hasAssistant = false;
  for (const message of result) {
    // A native continuation can start without a new user entry. Honor the
    // recorded boundary before applying completion and echo rules.
    const nativeTurn = message.turn_id && nativeTurnIds.has(message.turn_id) ? message.turn_id : undefined;
    const changedTurn = nativeTurn && currentNativeTurn && nativeTurn !== currentNativeTurn;
    if (!turn.length || changedTurn || (message.role === "user" && hasAssistant)) {
      turn = [];
      turns.push(turn);
      currentNativeTurn = undefined;
      hasAssistant = false;
    }
    currentNativeTurn = nativeTurn ?? currentNativeTurn;
    turn.push(message);
    if (message.role === "assistant") hasAssistant = true;
  }
  const omit = new Set<IndexedMessage>();
  for (const turn of turns) {
    // Codex can persist the same user item as a response_item and later as an
    // item_completed event with a different native ID. Pair only exact records
    // from the same turn, in order and within two seconds, one for one.
    // Retain the first public ID so incremental readers can reconcile it.
    const nativeUsers=turn.filter(message=>message.role==='user'&&message.recordType==='native_message');
    const matched=new Set<IndexedMessage>();
    for(const event of turn.filter(message=>message.role==='user'&&message.recordType==='event_user_item')){
      const native=[...nativeUsers].reverse().find(item=>{
        const elapsed=Date.parse(event.timestamp||'')-Date.parse(item.timestamp||'');
        return !matched.has(item)&&item.offset<event.offset&&elapsed>=0&&elapsed<=2000&&item.turn_id===event.turn_id&&item.text===event.text;
      });
      if(!native)continue;
      matched.add(native);native.client_id ||= event.client_id;
      // A newer page may already have used this echo as its history cursor.
      (native.userEchoIds ??= new Set()).add(event.id);
      if(!native.image_paths?.length&&event.image_paths?.length)native.image_paths=event.image_paths;
      omit.add(event);
    }
    const asyncUpdates = turn.filter(message => message.recordType === "async_progress");
    let completed = false;
    for (const message of turn) {
      if (message.recordType !== "completion_echo" || message.phase === "error") continue;
      if (asyncUpdates.some(update => update.turn_id === message.turn_id && update.text === message.text)) omit.add(message);
      else completed = true;
    }
    const questions = turn.filter(
      (message) => message.recordType === "async_question",
    );
    if (questions.length) {
      const firstQuestion = turn.indexOf(questions[0]);
      for (const message of turn) {
        if (
          message.role !== "assistant" ||
          message.recordType === "async_question" ||
          message.recordType === "reasoning" ||
          message.recordType === "generated_image" ||
          message.phase === "error"
        )
          continue;
        if (
          completed ||
          (message.recordType === "event_message" &&
            turn.indexOf(message) < firstQuestion)
        )
          omit.add(message);
      }
      continue;
    }
    for (const role of ["user", "assistant"] as const) {
      const native = turn.filter(
        (message) =>
          message.role === role && message.recordType === "native_message",
      );
      const events = turn.filter(
        (message) =>
          message.role === role &&
          (message.recordType === "event_message" ||
            (role === "user" && message.recordType === "event_user_item")),
      );
      if (native.length)
        for (const message of events) {
          if (role === "user") {
            if (message.recordType !== "event_user_item") omit.add(message);
          } else if (
            message.phase !== "commentary" ||
            native.some((item) => item.phase === "commentary")
          )
            omit.add(message);
        }
      if (role === "assistant" && completed) {
        const authoritative = native.length ? native : events;
        if (authoritative.length) {
          for (const message of turn)
            if (
              message.recordType === "completion_echo" &&
              message.phase !== "error"
            )
              omit.add(message);
          const last = authoritative.at(-1)!;
          if (last.phase === "unknown") last.phase = "final";
        }
      }
    }
  }
  const visible = result.filter((message) => !omit.has(message));
  // Older sessions could receive a platform notice between two answers to
  // one input. Preserve the first item's identity and text as a readable step.
  let answer: IndexedMessage | undefined;
  let updated = false;
  for (const message of visible) {
    if (message.turn_id !== answer?.turn_id) answer = undefined;
    if (message.recordType === 'shared_context' && answer &&
        sessionContextParts(message.text).some(part => part.context.kind === 'knowledge_update')) {
      updated = true;
    } else if (message.role === 'user' || message.phase === 'error' ||
               message.questionSignature || message.presentation) {
      answer = undefined;
    } else if (message.phase === 'final' && message.turn_id) {
      if (updated && answer) {
        answer.phase = 'commentary';
        message.revisedAnswerOrder = answer.order;
        message[supersededAnswerId] = answer.id;
      }
      answer = message;
      updated = false;
    }
  }
  return visible;
}

function contextRecords(items: IndexedMessage[]) {
  const context = new Map<string, ConversationMessage>();
  for (const item of items) {
    const { id, role, text, timestamp, order } = item;
    if (role !== 'user') continue;
    if (!item.client_id && sessionContextParts(text).length) context.set(id, { id, role, text, timestamp, sequence: order });
    if (item.injected_context) {
      const key = `injected:${id}`;
      context.set(key, {id:key, role, text:item.injected_context, timestamp, sequence:order});
    }
  }
  return [...context.values()];
}

async function readStartupContext(handle: Awaited<ReturnType<typeof open>>, size: number, kind: CliType, generation: string, nativeId?: string | null) {
  const buffer = Buffer.alloc(Math.min(size, WINDOW));
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
  const head = buffer.subarray(0, bytesRead);
  const items = scan(head, 0, kind, [], [], { nativeId });
  const startup = new Map<string, ConversationMessage>();
  let inDialogue = false;
  let hasUpdates = false;
  for (const item of items) {
    const parts = item.role === 'user' && !item.client_id ? sessionContextParts(item.text) : [];
    if (!parts.length) {
      inDialogue = true;
      if (item.injected_context) hasUpdates = true;
      continue;
    }
    if (inDialogue) {
      hasUpdates = true;
      break;
    }
    const prompts = parts.filter(part => part.context.kind !== 'knowledge_update');
    if (prompts.length !== parts.length) hasUpdates = true;
    if (!prompts.length) continue;
    const text = prompts.length === parts.length ? item.text : prompts.map(part => part.text).join('\n\n');
    startup.set(item.id, {id:item.id, role:'user', text, timestamp:item.timestamp, sequence:item.order});
  }
  const native = getAgent(kind).history.file?.startupContext?.(head, nativeId) ?? [];
  return {
    startup_context: [...startup.values(), ...native].sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0)),
    ...(hasUpdates || size > bytesRead ? {context_before: `${generation}:${size}`} : {}),
  };
}

/** History readers can request later injections separately from the launch snapshot. */
export async function readEarlierContext(session: PromptContextSession, cursor: string) {
  const file = await nativeConversationFile(session);
  if (!file) return;
  const handle = await open(file.path, 'r');
  try {
    const stats = await handle.stat();
    const generation = `${stats.ino}:${stats.birthtimeMs}`;
    const end = Number(cursor.split(':').at(-1));
    if (cursor !== `${generation}:${end}` || end > stats.size || end <= 0) return;
    const { start, buffer, skip, nextStart } = await previousWindow(handle, end);
    const offset = start + skip;
    const entries = contextRecords(scan(buffer.subarray(skip), offset, file.kind, [], [], agentContext(session)));
    return {
      startup_context: entries,
      ...(nextStart > 0 ? {context_before:`${generation}:${nextStart}`} : {}),
    };
  } finally {
    await handle.close();
  }
}

/** A bounded incremental byte index. Cached metadata never contains message
 * bodies or tool output; only the requested page's public text is read. */
export async function readConversation(
  session: PromptContextSession & {id?: string},
  query: { after?: string; before?: string; limit?: number; includeContext?: boolean; plainText?: boolean; includeGeneratedImages?: boolean; storageTabId?: string } = {},
) {
  const adapter = agentForSession(session);
  const context = agentContext(session);
  const durable = !query.plainText && sessionFactsEnabled(context);
  const includeContext = query.includeContext && !query.after && !query.before;
  const nativePage = await adapter.history.read(context, query);
  if (nativePage) return {...nativePage, metadata: null, cache_drops: []};
  const file = await nativeConversationFile(session).catch(() => null);
  const empty = {
    messages: [] as ConversationMessage[],
    statistics: [] as ConversationStatistics[],
    has_more: false,
    reset: false,
    available: false,
    generation: null as string | null,
    metadata: query.plainText ? null : readSessionMetadata(context, false),
    cache_drops: [],
  };
  if (!file) return empty;
  const previous = locks.get(file.path) || Promise.resolve();
  const work = previous
    .catch(() => {})
    .then(async () => {
      const handle = await open(file.path, "r");
      try {
        const stats = await handle.stat();
        let index = indexes.get(file.path);
        let reset = false;
        const previousIndex = index;
        const previousOffset = index?.offset;
        if (index && index.offset > 0 && stats.size >= index.offset) {
          const anchor = Buffer.alloc(index.anchor.length);
          await handle.read(
            anchor,
            0,
            anchor.length,
            index.offset - anchor.length,
          );
          if (!anchor.equals(index.anchor)) {
            index = undefined;
            reset = true;
          }
        }
        if (
          !index ||
          index.inode !== stats.ino ||
          stats.size < index.offset ||
          (stats.size === index.offset && stats.mtimeMs !== index.mtime)
        ) {
          reset ||= !!index;
          const { start, buffer, skip, nextStart } = await previousWindow(
            handle,
            stats.size,
          );
          const data = buffer.subarray(skip);
          const end = data.lastIndexOf(10) + 1;
          const questionCalls: NativeQuestionCall[] = [],
            turnBoundaries: TurnBoundary[] = [];
          const messages = scan(
            data.subarray(0, end),
            start + skip,
            file.kind,
            questionCalls,
            turnBoundaries,
            agentContext(session),
          );
          for (const message of messages) delete message.resetBefore;
          index = {
            inode: stats.ino,
            mtime: stats.mtimeMs,
            start: nextStart,
            offset: stats.size,
            partial: Buffer.from(data.subarray(end)),
            messages,
            generation: `${stats.ino}:${stats.birthtimeMs}`,
            skipPartial: false,
            anchor: Buffer.alloc(0),
            questionCalls,
            turnBoundaries,
          };
          if (index.partial.length > recordLimit(index.partial, file.kind)) {
            index.partial = Buffer.alloc(0);
            index.skipPartial = true;
          }
          if (indexes.size >= 32 && !indexes.has(file.path))
            indexes.delete(indexes.keys().next().value!);
          indexes.set(file.path, index);
        } else if (stats.size > index.offset) {
          // Read append-only output in small chunks, dropping oversized tool lines.
          while (index.offset < stats.size) {
            const length = Math.min(WINDOW, stats.size - index.offset);
            const buffer = Buffer.alloc(length);
            const { bytesRead } = await handle.read(
              buffer,
              0,
              length,
              index.offset,
            );
            if (!bytesRead) break;
            let data = Buffer.concat([
              index.partial,
              buffer.subarray(0, bytesRead),
            ]);
            let base = index.offset - index.partial.length;
            if (index.skipPartial) {
              const newline = data.indexOf(10);
              if (newline < 0) {
                index.partial = Buffer.alloc(0);
                index.offset += bytesRead;
                continue;
              }
              base += newline + 1;
              data = data.subarray(newline + 1);
              index.skipPartial = false;
            }
            const end = data.lastIndexOf(10) + 1;
            appendScanned(
              index.messages,
              scan(
                data.subarray(0, end),
                base,
                file.kind,
                index.questionCalls,
                index.turnBoundaries,
                agentContext(session),
              ),
              true,
            );
            index.partial = Buffer.from(data.subarray(end));
            if (index.partial.length > recordLimit(index.partial, file.kind)) {
              index.partial = Buffer.alloc(0);
              index.skipPartial = true;
            }
            index.offset += bytesRead;
          }
          index.mtime = stats.mtimeMs;
        }
        if (index !== previousIndex || index.offset !== previousOffset) {
          index.anchor = Buffer.alloc(Math.min(128, index.offset));
          await handle.read(index.anchor, 0, index.anchor.length, index.offset - index.anchor.length);
        }
        const bind = (messages: IndexedMessage[]) =>
          projectProgressBlocks(
            compactTurnMessages(
              projectToolResults(
                dedupe(
                  bindQuestionCalls(
                    bindTurnBoundaries(reconcileCompactionEchoes(messages), index!.turnBoundaries),
                    index!.questionCalls,
                  ),
                  index!.turnBoundaries,
                ),
              ),
            ),
          );
        // Normalization walks every indexed turn. A stable file already
        // has a bound index; expanding older pages binds the merged window below.
        if (index !== previousIndex || index.offset !== previousOffset)
          index.messages = bind(index.messages);
        const prependWindow = async () => {
          const { start, buffer, skip, nextStart } = await previousWindow(
            handle,
            index!.start,
          );
          const older = scan(
            buffer.subarray(skip),
            start + skip,
            file.kind,
            index!.questionCalls,
            index!.turnBoundaries,
            agentContext(session),
          );
          for (const message of older) delete message.resetBefore;
          index!.messages = bind([...older, ...index!.messages]);
          index!.start = nextStart;
        };
        // A cold window can begin between an async request and its message.
        // Fetch the preceding window before exposing a question without its ID.
        for (
          let scan = 0;
          index.start > 0 &&
          scan < 2 &&
          index.messages
            .slice(-80)
            .some(
              (message) => message.questionSignature && !message.nativeItem,
            );
          scan++
        )
          await prependWindow();
        // A large trailing tool result must not hide the last real conversation.
        // Bound cold discovery; older pages can continue backwards on demand.
        const limit = Math.max(1, Math.min(80, query.limit || 40));
        for (
          let scan = 0;
          index.messages.length < limit && index.start > 0 && scan < 4;
          scan++
        )
          await prependWindow();
        const olderBoundary = (id: string) => index!.messages.findIndex(
          (message) => message.id === id || message.userEchoIds?.has(id),
        );
        let before = query.before ? olderBoundary(query.before) : index.messages.length;
        // Older pages expand the index backwards only on explicit demand.
        if (query.before && before < limit && index.start > 0) {
          await prependWindow();
          before = olderBoundary(query.before);
        }
        let selected: IndexedMessage[];
        if (before < 0) {
          before = index.messages.length;
          reset = true;
        }
        if (query.after && !reset) {
          const after = index.messages.findIndex(
            (message) => message.id === query.after,
          );
          const next = after >= 0 ? after + 1 : index.messages.findIndex(
            message => message.compaction?.replaces_message_id === query.after,
          );
          reset ||= next < 0;
          selected = next < 0 ? index.messages.slice(-limit) : index.messages.slice(next, next + limit);
          // A cursor at or beyond the draft has already seen it marked final.
          if (after >= 0 && selected.some(item => item.revisedAnswerOrder !== undefined &&
              item.revisedAnswerOrder <= index!.messages[after].order)) {
            reset = true;
            selected = index.messages.slice(-limit);
          }
        } else {
          selected = index.messages.slice(
            Math.max(0, before - limit),
            before < 0 ? undefined : before,
          );
        }
        const messages: ConversationMessage[] = [];
        let metadata = null;
        let statistics: ConversationStatistics[];
        if (durable) {
          const available = await updateSessionFacts(context, file.path).catch(() => false);
          metadata = readSessionMetadata(context, available);
          statistics = readSessionItemStatistics(context, selected.filter(item => item.role === "assistant"));
        } else if (!query.plainText) {
          statistics = await adapter.statistics.read(context, file.path).catch(() => []);
        } else statistics = [];
        const boundaries = durable && selected.some(item=>item.presentation==='compaction_summary')
          ? await nativeBoundaryUsage(context, selected.filter(item=>item.presentation==='compaction_summary').map(item=>item.offset))
          : undefined;
        const byOffset = new Map(
          statistics.map((item) => [item.sequence, item]),
        );
        const byMessage = new Map(
          statistics
            .filter((item) => item.message_id)
            .map((item) => [item.message_id!, item]),
        );
        // Combine nearby JSONL records, retaining the original slice for each
        // projection. Large images and distant records are read separately.
        let sourceOffset = -1;
        let sourceBuffer = Buffer.alloc(0);
        for (const [i, item] of selected.entries()) {
          const end = item.offset + item.length;
          if (item.offset < sourceOffset || end > sourceOffset + sourceBuffer.length) {
            sourceOffset = item.offset;
            let through = end;
            for (let j = i + 1; j < selected.length; j++) {
              const next = selected[j];
              if (next.offset < sourceOffset || next.offset > through + MAX_PAGE_GAP ||
                  next.offset + next.length - sourceOffset > MAX_PAGE_READ) break;
              through = Math.max(through, next.offset + next.length);
            }
            sourceBuffer = Buffer.alloc(through - sourceOffset);
            let filled = 0;
            while (filled < sourceBuffer.length) {
              const { bytesRead } = await handle.read(sourceBuffer, filled, sourceBuffer.length - filled, sourceOffset + filled);
              if (!bytesRead) throw Error("Conversation history changed during read");
              filled += bytesRead;
            }
          }
          const buffer = sourceBuffer.subarray(item.offset - sourceOffset, end - sourceOffset);
          const parsed = publicMessage(
            buffer,
            file.kind,
            item.questionCallId,
            item.projectionIndex,
            (!query.plainText || query.includeGeneratedImages === true) && !!session.id && !!context.projectPath,
          );
          if (parsed) {
            const image = parsed.generatedImage;
            const generatedImagePath = image?.pngBase64 && context.projectPath
              ? await publishConversationGeneratedImage(query.storageTabId ?? session.id!, image.pngBase64)
              : undefined;
            if (image && !generatedImagePath) continue;
            const restored = parsed.imageDigests && session.id && context.projectPath
              ? await recoverConversationImageAttachments(session.id, context.nativeId, item.id, context.projectPath, parsed.message.text, parsed.imageDigests,query.storageTabId)
              : undefined;
            messages.push({
              id: item.id,
              ...(item[supersededAnswerId] ? { [supersededAnswerId]: item[supersededAnswerId] } : {}),
              role: item.role,
              text: restored?.text ?? parsed.message.text,
              ...(parsed.injectedContext ? {injected_context: parsed.injectedContext} : {}),
              ...(restored ? { attachments: restored.attachments } : {}),
              ...(image && generatedImagePath ? {generated_image:{
                path: generatedImagePath, name: image.name,
                ...(image.sourcePath ? {source_path: image.sourcePath} : {}),
              }} : {}),
              timestamp: item.timestamp,
              turn_id: item.turn_id,
              ...(item.client_id ? { client_id: item.client_id } : {}),
              ...(item.content_blocks?.length
                ? { content_blocks: item.content_blocks }
                : parsed.contentBlocks?.length
                  ? { content_blocks: parsed.contentBlocks }
                  : {}),
              phase: item.phase === "unknown" ? "commentary" : item.phase,
              ...(parsed.presentation
                ? { presentation: parsed.presentation }
                : {}),
              ...(item.compaction ? { compaction: boundaries?.has(item.offset)
                ? {...item.compaction,usage:boundaries.get(item.offset)} : item.compaction } : {}),
              ...(byMessage.has(item.id)
                ? { statistics: byMessage.get(item.id) }
                : item.role === "assistant" && byOffset.has(item.offset)
                  ? { statistics: byOffset.get(item.offset) }
                  : item.statistics
                    ? { statistics: item.statistics }
                    : {}),
              ...(item.usage ? { usage: item.usage } : {}),
              ...(parsed.questionReplies
                ? { question_replies: parsed.questionReplies }
                : {}),
              ...(parsed.asyncQuestions
                ? { async_questions: parsed.asyncQuestions }
                : {}),
              ...(item.error ? { error: item.error } : {}),
              sequence: item.order,
              ...(parsed.imagePaths.length
                ? { image_paths: parsed.imagePaths }
                : {}),
            });
          }
        }
        const first = selected[0];
        return {
          messages,
          ...(includeContext ? await readStartupContext(handle, stats.size, file.kind, index.generation, context.nativeId) : {}),
          statistics,
          metadata,
          cache_drops: query.plainText ? [] : readSessionCacheDrops(context,
            messages.map(message => message.id),
            messages.flatMap(message => message.presentation === "compaction_summary" && message.timestamp ? [message.timestamp] : []),
            messages.filter(message => message.role === "user").map(message => message.id)),
          has_more:
            index.start > 0 || (!!first && index.messages[0]?.id !== first.id),
          reset,
          available: true,
          generation: index.generation,
        };
      } finally {
        await handle.close();
      }
    })
    .catch(() => empty);
  locks.set(file.path, work);
  try {
    return await work;
  } finally {
    if (locks.get(file.path) === work) locks.delete(file.path);
  }
}
import {
  readSessionCacheDrops, readSessionItemStatistics, readSessionMetadata,
  sessionFactsEnabled, updateSessionFacts,
} from "./session-statistics.js";

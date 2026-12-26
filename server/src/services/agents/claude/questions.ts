import type { HookCallback, PreToolUseHookSpecificOutput } from '@anthropic-ai/claude-agent-sdk';
import { conversationQuestions, nativeInteractionAnswer, type ConversationInteraction } from '../../conversation-interactions.js';

type PendingQuestion = {
  card: ConversationInteraction;
  timestamp: string;
  answer(value: unknown): void;
  cancel(): void;
};

export class ClaudeQuestions {
  private readonly pending = new Map<string, PendingQuestion>();

  constructor(private readonly changed: () => void) {}

  get hasPending() { return this.pending.size > 0; }
  cards() { return Array.from(this.pending.values(), item => item.card); }

  summary() {
    return Array.from(this.pending.values(), ({card, timestamp}) => ({
      id: card.id, turn_id: card.turn_id, timestamp,
      questions: card.questions!.map(q => ({id:q.id, title:q.question, options:q.options?.map(o => o.label) ?? null})),
    }));
  }

  respond(id: string, answer: unknown) {
    const request = this.pending.get(id);
    if (!request) throw Error('该问题已结束或已回答');
    request.answer(answer);
  }

  clear() {
    for (const request of this.pending.values()) request.cancel();
  }

  handler(turn: () => string | null, querySignal: AbortSignal): HookCallback {
    return async (event, _, {signal}) => {
      if (event.hook_event_name !== 'PreToolUse' || event.tool_name !== 'AskUserQuestion') return {};
      const toolUseID = event.tool_use_id;
      const input = event.tool_input as Record<string, unknown>;
      const turnId = turn();
      const id = JSON.stringify([turnId, toolUseID]);
      const items = input?.questions;
      const questions = Array.isArray(items) && items.length <= 20 && conversationQuestions(
        items.map((q, index) => ({...q, id:`question-${index + 1}`, isOther:true, isSecret:false})),
      );
      if (!turnId || signal.aborted || querySignal.aborted || !questions || !toolUseID || this.pending.has(id) ||
          this.pending.size >= 20 || questions.some(q => !q.question.trim()) ||
          new Set(questions.map(q => q.question)).size !== questions.length) {
        return {hookSpecificOutput:{hookEventName:'PreToolUse', permissionDecision:'deny', permissionDecisionReason:'问题格式无效、重复或已结束'}};
      }
      const card: ConversationInteraction = {id, turn_id:turnId, kind:'question', title:'Agent 需要你的回答',
        detail:'', blocking:true, submitted:false, questions};
      return new Promise<{hookSpecificOutput:PreToolUseHookSpecificOutput}>(resolve => {
        const finish = (result: PreToolUseHookSpecificOutput) => {
          if (!this.pending.delete(id)) return;
          signal.removeEventListener('abort', cancel);
          querySignal.removeEventListener('abort', cancel);
          resolve({hookSpecificOutput:result});
          this.changed();
        };
        const cancel = () => finish({hookEventName:'PreToolUse', permissionDecision:'deny', permissionDecisionReason:'问题已取消'});
        const answer = (value: unknown) => {
          const checked = nativeInteractionAnswer(card, {}, value) as {answers:Record<string,{answers:string[]}>};
          const answers = Object.fromEntries(questions.map(q => [q.question, checked.answers[q.id].answers[0]]));
          finish({hookEventName:'PreToolUse', permissionDecision:'allow', updatedInput:{...input, answers}});
        };
        this.pending.set(id, {card, timestamp:new Date().toISOString(), cancel, answer});
        signal.addEventListener('abort', cancel, {once:true});
        querySignal.addEventListener('abort', cancel, {once:true});
        this.changed();
      });
    };
  }
}

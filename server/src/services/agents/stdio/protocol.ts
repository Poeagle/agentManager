import type { ConversationImage } from '../../conversation-attachments.js';
import type { AgentContext, DirectBrowserInput, VerifiedExecutionInput } from '../types.js';
import type { Gateway } from './provider.js';
import type { Json, Program, Rpc } from './rpc.js';
import type { ConversationInteraction } from '../../conversation-interactions.js';

export interface Interaction {
  card: Omit<ConversationInteraction, 'turn_id' | 'id' | 'blocking' | 'submitted'>;
  answer: (value: Record<string, any>) => Json;
  requestId?: string;
  /** Native hooks can answer on their own transport instead of stdio. */
  reply?(result: Json): void;
}
export interface ToolUpdate {
  name?: string;
  input?: unknown;
  result?: string;
  status?: 'running' | 'completed' | 'failed';
}

export function toolText(blocks: unknown): string | undefined {
  if (!Array.isArray(blocks)) return;
  const text = blocks.flatMap(b => b?.type === 'text' && typeof b.text === 'string' ? [b.text] : []);
  return text.length ? text.join('\n') : undefined;
}

export interface Events {
  text(value: string): void;
  activity(id: string, update: ToolUpdate): void;
  ask(id: number | string, interaction: Interaction): void;
  cancelQuestion(id: string): void;
  error(reason: string): void;
}
// Include the immutable read grant in the process identity so a changed
// or revoked grant cannot reuse a process with the previous filesystem view.
export type ExecutionMode = 'host' | 'sandbox' | `sandbox-read:${string}`;
export type Setup = {
  executionMode?: ExecutionMode;
  /** Effective provider window. null explicitly clears a previous model's override. */
  contextWindow?: number | null;
  context: AgentContext;
  home: string;
  env: Record<string, string>;
  gateway: Gateway;
  remote?: string;
  events: Events;
  active(): boolean;
};
export interface Driver {
  callTrace?(home: string, remote: string): import('../../../shared/request-insights.js').CallTrace | undefined;
  nativeMessages?: boolean;
  nativeGemini?: boolean;
  /** Verified launch profile. Native credentials bind to this process only. */
  directClient?(mode?: ExecutionMode): boolean;
  /** Only the administrator who owns both the session and project may launch this client directly. */
  requiresOwnedProject?: boolean;
  proxyReason?: string;
  /** A change of execution privileges requires a fresh process before the next input. */
  supportsProjectAutomation?: boolean;
  executionMode?(context: AgentContext, actor?: string, executionInput?: VerifiedExecutionInput): ExecutionMode;
  browserInput?(context: AgentContext): DirectBrowserInput | undefined;
  /** Receives validated files by reference and raster images as native blocks. */
  supportsAttachments?: boolean;
  canSendImages?(rpc: Rpc): boolean;
  command?():string;
  executable?: import('../types.js').SessionExecutable;
  installation?: import('../types.js').AgentPackage;
  /** Limits applied to every custom model by this CLI profile, when known. */
  readonly modelLimits?: { contextWindow: number; maxTokens: number };
  /** The native process takes its context window at launch or resume. */
  readonly usesContextWindow?: boolean;
  /** The driver sends complete public messages only, with no native deltas. */
  completedMessagesOnly?: boolean;
  /** Only MCP is reachable inside a filesystem-isolated runtime. */
  mcpOnlySkills?: string;
  supportsQuestions?: boolean;
  program(setup: Setup): Program | Promise<Program>;
  start(rpc: Rpc, setup: Setup): Promise<string>;
  receive(
    events: Events,
    method: string,
    params: Json,
    id: number | string | undefined,
    remote: string,
  ): boolean;
  // ACP settles a long-running prompt, SDK returns a durable enqueue receipt.
  submit(rpc: Rpc, remote: string, text: string, images: ConversationImage[]): { accepted?: Promise<unknown>; finished: Promise<unknown> };
  /** Append to the active turn. Confirm synchronously before processing any subsequent output. */
  steer?(rpc: Rpc, text: string, images: ConversationImage[], accept: () => void): Promise<void>;
  cancel?(rpc: Rpc, remote: string): void;
}
export {approvalDecision as decision} from '../../conversation-interactions.js';

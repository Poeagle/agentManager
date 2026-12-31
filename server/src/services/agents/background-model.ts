import type { AgentBackgroundModel } from './types.js';

export class AccountModelError extends Error {
  constructor(message: string, readonly httpStatus?: number) { super(message); }
}

// Only an unsupported or unavailable automatic account may be skipped. Never
// replay a failed request or substitute another account for a pinned model.
export async function requestAccountModel(
  userId: string, messages: Parameters<AgentBackgroundModel>[1], signal: AbortSignal,
  selection?: {agentId: string; modelId: string},
) {
  const {agentDescriptors, getAgent} = await import('./registry.js');
  for (const {id} of selection ? [{id: selection.agentId}] : agentDescriptors()) {
    signal.throwIfAborted();
    const result = await getAgent(id).backgroundModel?.(userId, messages, signal, selection?.modelId);
    if (selection && result?.model !== selection.modelId) throw new AccountModelError('所选模型不可用');
    if (result) return result;
  }
}

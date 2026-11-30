import {api, type SendGuardPayload} from './api';
import {prependBriefPayload} from '../../../server/src/shared/conversation-brief';
export {BRIEF_TURN_LIMIT, CONVERSATION_HISTORY_HINT, parseBriefContext, prependBriefPayload} from '../../../server/src/shared/conversation-brief';
export type {BriefContext, BriefTurn} from '../../../server/src/shared/conversation-brief';

export async function prepareBriefSend(sessionId: string, nativeId: string, payload: SendGuardPayload, signal: AbortSignal): Promise<SendGuardPayload> {
  const draftBytes = new TextEncoder().encode(payload.input).byteLength;
  const { prefix } = await api.agent.conversationBrief(sessionId, nativeId, draftBytes, signal);
  return prependBriefPayload(payload, prefix);
}

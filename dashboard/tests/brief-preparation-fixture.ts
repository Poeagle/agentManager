import { vi } from 'vitest';
import { prepareBriefPrefix } from '../../server/src/shared/conversation-brief';
import { api } from '../src/lib/api';

export function mockBriefRead() {
  vi.spyOn(api.agent, 'conversationBrief').mockImplementation(async (sessionId, nativeId, bytes, signal) => ({
    prefix: await prepareBriefPrefix(sessionId, nativeId, bytes, query => api.agent.conversation(sessionId, query, signal)),
  }));
}

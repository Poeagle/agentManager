import { privateKnowledgeAllowedForConversation } from './channel-tabs.js';
import type { Conversation } from './store.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyRequest } from 'fastify';
import { findUserById } from '../../auth.js';
import { getDb } from '../../db/index.js';
import { userHasPermission } from '../rbac.js';

export interface PlatformConversationScope {
  conversationId: string;
  messageId: string;
  userId: string;
  contextTabId?: string;
  privateKnowledgeAllowed?: boolean;
}

interface Invocation extends PlatformConversationScope {
  method: string;
  path: string;
  consumed?: boolean;
}

export const platformCapabilityInvocation = new AsyncLocalStorage<Invocation>();

/** Only accept an exact, single internal dispatch from a live bound conversation. */
export function takePlatformCapabilityScope(request: FastifyRequest): PlatformConversationScope | undefined {
  const scope = platformCapabilityInvocation.getStore();
  if (!scope || scope.consumed || request.method !== scope.method || request.url.split('?')[0] !== scope.path) return;
  scope.consumed = true;
  const user = findUserById(scope.userId);
  if (!user || user.disabled || !userHasPermission(scope.userId, 'agent_api', 'read')) return;
  const valid = getDb().prepare(`
    SELECT c.* FROM platform_ai_conversations c
    JOIN platform_ai_messages m ON m.conversation_id=c.id AND m.role='user'
    WHERE c.id=? AND c.user_id=? AND m.id=?
      AND (c.channel_id IS NULL OR EXISTS (
        SELECT 1 FROM platform_ai_channels ch
        JOIN platform_ai_bindings b ON b.channel_id=ch.id
        WHERE ch.id=c.channel_id AND ch.enabled=1 AND b.user_id=c.user_id
          AND b.external_user_id=c.external_user_id
      ))
  `).get(scope.conversationId, scope.userId, scope.messageId) as Conversation | undefined;
  return valid ? { ...scope, privateKnowledgeAllowed: privateKnowledgeAllowedForConversation(valid) } : undefined;
}

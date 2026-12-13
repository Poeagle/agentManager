import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { findUserById, isAdmin, userCanAccessSession } from '../auth.js';
import { getDb } from '../db/index.js';
import { agentForSession } from './agents/index.js';
import { canUseSessionEnvironment, isRetiredEnvironment } from './agents/environment-access.js';
import { nativeConversationId } from './session-identity.js';
import { getSession, type Session } from './session-manager.js';
import { sessionRecordDeletionState } from './session-record-deletion.js';

export const MAX_SHARE_LIFETIME_MS = 30 * 24 * 60 * 60_000;
const MAX_ACTIVE_LINKS = 20;
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export type TabSharePermission = 'read' | 'ask';

interface ShareLink {
  id: string;
  session_id: string;
  created_by: string;
  permission: TabSharePermission;
  created_at: number;
  expires_at: number;
}
export interface TabShareAccess {
  link: ShareLink;
  session: Session;
  canAsk: boolean;
  binding: string;
}

export function canManageTabShareLinks(userId: string, session: Session, write = false): boolean {
  return session.private_knowledge_state !== 'isolated' && !!session.project_id && (session.mode !== 'terminal' || !!nativeConversationId(session))
    && (session.created_by_user_id === userId || isAdmin(userId))
    && userCanAccessSession(userId, session.id, write ? 'write' : 'read')
    && canUseSessionEnvironment(session, userId);
}

export function supportsTabShareQuestions(session: Session): boolean {
  return !session.parent_session_id && agentForSession(session).input.supportsImmediate === true
    && !isRetiredEnvironment(session.agent_environment_id);
}

export function listTabShareLinks(sessionId: string) {
  return getDb().prepare(`SELECT id, permission, created_at, expires_at FROM session_share_links
    WHERE session_id=? AND expires_at>? ORDER BY created_at DESC, id`).all(sessionId, Date.now());
}

export function createTabShareLink(sessionId: string, creator: string, permission: TabSharePermission, expiresAt: number) {
  const id = randomUUID();
  const token = 'asl_' + randomBytes(32).toString('base64url');
  const now = Date.now();
  // One SQL statement enforces the per-tab active limit across requests.
  const result = getDb().prepare(`INSERT INTO session_share_links (id, session_id, created_by, token_hash, permission, created_at, expires_at)
    SELECT ?,?,?,?,?,?,? WHERE (SELECT count(*) FROM session_share_links WHERE session_id=? AND expires_at>?) < ?`)
    .run(id, sessionId, creator, hash(token), permission, now, expiresAt, sessionId, now, MAX_ACTIVE_LINKS);
  return result.changes ? { id, permission, created_at: now, expires_at: expiresAt, share_path: '/share#' + token } : null;
}

export function revokeTabShareLink(sessionId: string, id: string): boolean {
  return getDb().prepare('DELETE FROM session_share_links WHERE session_id=? AND id=?').run(sessionId, id).changes > 0;
}

export function purgeExpiredTabShareLinks(now = Date.now()): number {
  return getDb().prepare('DELETE FROM session_share_links WHERE expires_at<=?').run(now).changes;
}

/** Read the credential and the issuer's current access on every request. */
export function resolveTabShareLink(authorization: string | undefined): TabShareAccess | null {
  const token = /^Bearer (asl_[A-Za-z0-9_-]{43})$/.exec(authorization ?? '')?.[1];
  if (!token) return null;
  const link = getDb().prepare(`SELECT id, session_id, created_by, permission, created_at, expires_at
    FROM session_share_links WHERE token_hash=? AND expires_at>?`).get(hash(token), Date.now()) as ShareLink | undefined;
  if (!link) return null;
  const session = getSession(link.session_id);
  const creator = findUserById(link.created_by);
  if (!session || !creator || creator.disabled || !canManageTabShareLinks(creator.id, session)
      || sessionRecordDeletionState(session.id) === 'pending') return null;

  const nativeId = nativeConversationId(session);
  const canAsk = link.permission === 'ask' && !!nativeId
    && ['running', 'detached', 'released'].includes(session.status)
    && supportsTabShareQuestions(session) && userCanAccessSession(creator.id, session.id, 'write');
  return { link, session, canAsk, binding: hash(JSON.stringify([link.id, session.agent_id, nativeId, session.agent_environment_id])) };
}

export function claimTabShareInput(id: string): boolean {
  const now = Date.now();
  return getDb().prepare(`UPDATE session_share_links SET last_input_at=? WHERE id=? AND expires_at>?
    AND (last_input_at IS NULL OR last_input_at<=?)`).run(now, id, now, now - 3000).changes > 0;
}

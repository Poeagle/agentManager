import { sessionReadBinding } from './session-identity.js';
import { agentDocsTabAccessible } from './agent-docs.js';
import { sessionRecordDeletionState } from './session-record-deletion.js';
import { getSession } from './session-manager.js';
import { getDb } from '../db/index.js';

// Short-lived, directed archive access. Never inherit it on a new native
// conversation, project move, ownership change, shared agent or service restart.
const grants = new Map<string, { scope: string; expires: number }>();
function scope(user: string, source: string, target: string) {
  const a = getSession(source),
    b = getSession(target);
  if (
    !a ||
    !b ||
    source === target ||
    !a.project_id ||
    !b.project_id ||
    a.created_by_user_id !== user ||
    b.created_by_user_id !== user ||
    a.private_knowledge_state === 'isolated' ||
    b.private_knowledge_state === 'isolated' ||
    !agentDocsTabAccessible(a, 'write') ||
    !agentDocsTabAccessible(b) ||
    sessionRecordDeletionState(source) ||
    sessionRecordDeletionState(target) ||
    getDb().prepare('SELECT 1 FROM session_user_access WHERE session_id=? LIMIT 1').get(source)
  )
    return;
  return JSON.stringify([sessionReadBinding(a), sessionReadBinding(b)]);
}
export function historyAccess(
  user: string,
  source: string,
  target: string,
  action: 'grant' | 'revoke' | 'check' = 'check',
) {
  const key = JSON.stringify([user, source, target]);
  if (action === 'revoke') {
    grants.delete(key);
    return 0;
  }
  const binding = scope(user, source, target);
  if (!binding) {
    grants.delete(key);
    return;
  }
  const now = Date.now();
  if (action === 'grant') {
    for (const [id, grant] of grants) if (grant.expires <= now) grants.delete(id);
    if (grants.size >= 1024 && !grants.has(key)) return;
    grants.set(key, { scope: binding, expires: now + 30 * 60_000 });
  }
  const found = grants.get(key);
  if (!found || found.scope !== binding || found.expires <= now) {
    grants.delete(key);
    return 0;
  }
  return found.expires;
}

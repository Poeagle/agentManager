import { getDb } from '../db/index.js';
import { broadcastEphemeral } from './event-store.js';
import { userHasPermission } from './rbac.js';
import type { KnowledgeNotice } from '../shared/knowledge-notice.js';

export const personalKnowledgeScopes = ['personal', 'private-platform', 'private-project'] as const;
export type PersonalKnowledgeRef = {
  scope: typeof personalKnowledgeScopes[number];
  kind: 'memory' | 'skill';
  itemId: string;
  projectId?: string | null;
};
export type ReceivedKnowledge = { owner_id: string; owner_name: string; item_id: string; kind: PersonalKnowledgeRef['kind'] };

const recipientColumns = 'u.id, u.username, u.display_name';
type Recipient = { id: string; username: string; display_name: string };

function resource(ownerId: string, ref: PersonalKnowledgeRef) {
  return [ownerId, ref.scope, ref.kind, ref.itemId, ref.projectId ?? null] as const;
}

const resourceWhere = 'owner_id = ? AND scope = ? AND kind = ? AND item_id = ? AND project_id IS ?';

async function eligible(userId: string, projectId?: string | null) {
  if (!userHasPermission(userId, 'agent_api', 'read')) return false;
  if (!projectId) return true;
  // Auth imports the Agent registry. Resolve project permissions after initialization.
  const { userOwnsProject } = await import('../auth.js');
  return userOwnsProject(userId, projectId);
}

export async function canReceivePersonalKnowledge(ownerId: string, recipientId: string, projectId?: string | null) {
  return ownerId !== recipientId && eligible(recipientId, projectId);
}

export async function personalKnowledgeRecipients(ownerId: string, ref: PersonalKnowledgeRef) {
  const db = getDb();
  const users = db.prepare(`SELECT ${recipientColumns} FROM users u WHERE u.disabled = 0 AND u.id <> ? ORDER BY u.username`)
    .all(ownerId) as Recipient[];
  const grants = db.prepare(`SELECT ${recipientColumns} FROM personal_knowledge_access a
    JOIN users u ON u.id = a.recipient_id WHERE ${resourceWhere} ORDER BY u.username`)
    .all(...resource(ownerId, ref)) as Recipient[];
  const candidates = (await Promise.all(users.map(async user => await eligible(user.id, ref.projectId) ? user : null)))
    .filter(user => user !== null);
  const active = new Set(candidates.map(user => user.id));
  return { users: candidates, grants: grants.map(user => ({ ...user, active: active.has(user.id) })) };
}

type RecipientUpdate = Pick<KnowledgeNotice, 'operation' | 'revision' | 'title'>;

function notifyRecipient(ref: PersonalKnowledgeRef, ownerId: string, recipientId: string, update: RecipientUpdate) {
  broadcastEphemeral({ type: 'knowledge.published', project_id: ref.projectId ?? undefined, data: {
    scope: ref.scope === 'personal' ? 'private-platform' : ref.scope,
    entry_scope: ref.scope, project_id: ref.projectId ?? undefined, user_id: recipientId,
    ...(ownerId !== recipientId && { owner_id: ownerId }),
    id: ref.itemId, kind: ref.kind, ...update,
  } });
}

export function notifyOwnedPersonalSkillChange(userId: string, id: string, update: RecipientUpdate) {
  notifyRecipient({ scope: 'personal', kind: 'skill', itemId: id }, userId, userId, update);
}

export function personalKnowledgeGrantRecipients(ownerId: string, ref: PersonalKnowledgeRef) {
  return (getDb().prepare(`SELECT recipient_id FROM personal_knowledge_access WHERE ${resourceWhere}`)
    .all(...resource(ownerId, ref)) as { recipient_id: string }[]).map(row => row.recipient_id);
}

export function notifyPersonalKnowledgeRecipients(ownerId: string, ref: PersonalKnowledgeRef, update: RecipientUpdate) {
  for (const recipientId of personalKnowledgeGrantRecipients(ownerId, ref)) notifyRecipient(ref, ownerId, recipientId, update);
}

export function setPersonalKnowledgeAccess(ownerId: string, ref: PersonalKnowledgeRef, recipientId: string, allowed: boolean) {
  const db = getDb();
  const result = allowed ? db.prepare(`INSERT OR IGNORE INTO personal_knowledge_access
    (owner_id, scope, kind, item_id, project_id, recipient_id) VALUES (?, ?, ?, ?, ?, ?)`)
    .run(...resource(ownerId, ref), recipientId)
    : db.prepare(`DELETE FROM personal_knowledge_access WHERE ${resourceWhere} AND recipient_id = ?`)
      .run(...resource(ownerId, ref), recipientId);
  if (result.changes) notifyRecipient(ref, ownerId, recipientId, { operation: allowed ? 'grant' : 'revoke' });
}

export function removePersonalKnowledgeAccess(ownerId: string, ref: PersonalKnowledgeRef) {
  const recipients = personalKnowledgeGrantRecipients(ownerId, ref);
  getDb().prepare(`DELETE FROM personal_knowledge_access WHERE ${resourceWhere}`).run(...resource(ownerId, ref));
  for (const recipient of recipients) notifyRecipient(ref, ownerId, recipient, { operation: 'revoke' });
}

export async function hasPersonalKnowledgeAccess(recipientId: string, ownerId: string, ref: PersonalKnowledgeRef) {
  if (!await eligible(recipientId, ref.projectId) || !await eligible(ownerId, ref.projectId)) return false;
  return !!getDb().prepare(`SELECT 1 FROM personal_knowledge_access WHERE ${resourceWhere} AND recipient_id = ?`)
    .get(...resource(ownerId, ref), recipientId);
}

export async function receivedPersonalKnowledge(recipientId: string, scope: PersonalKnowledgeRef['scope'], projectId?: string | null,
  kind?: PersonalKnowledgeRef['kind']): Promise<ReceivedKnowledge[]> {
  const project = scope === 'private-project' ? projectId : null;
  if ((scope === 'private-project' && !project) || !await eligible(recipientId, project)) return [];
  const rows = getDb().prepare(`SELECT a.owner_id, a.item_id, a.kind, coalesce(nullif(u.display_name, ''), u.username) AS owner_name
    FROM personal_knowledge_access a JOIN users u ON u.id = a.owner_id
    WHERE a.recipient_id = ? AND a.scope = ? AND a.project_id IS ? AND (? IS NULL OR a.kind = ?)
    ORDER BY a.owner_id, a.item_id`).all(recipientId, scope, project ?? null, kind ?? null, kind ?? null) as ReceivedKnowledge[];
  const ownerIds = [...new Set(rows.map(row => row.owner_id))];
  const owners = new Map(await Promise.all(ownerIds.map(async id => [id, await eligible(id, project)] as const)));
  return rows.filter(row => owners.get(row.owner_id));
}

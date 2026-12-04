import { getDb } from '../db/index.js';
import type { KnowledgeKind, KnowledgeScope } from './shared-knowledge.js';

export type KnowledgeUsageScope = KnowledgeScope | { scope: 'builtin' } | { scope: 'personal'; userId: string };

function owner(scope: KnowledgeUsageScope) {
  if (scope.scope === 'private-project') return JSON.stringify([scope.userId, scope.projectId]);
  if (scope.scope === 'private-platform') return scope.userId;
  if (scope.scope === 'project') return scope.projectId;
  if (scope.scope === 'personal') return scope.userId;
  return '';
}

export function recordKnowledgeRead(scope: KnowledgeUsageScope, kind: KnowledgeKind, id: string): number {
  const row = getDb().prepare(`
    INSERT INTO knowledge_read_counts (scope, owner_id, kind, item_id, agent_read_count)
    VALUES (?, ?, ?, ?, 1)
    ON CONFLICT (scope, owner_id, kind, item_id) DO UPDATE SET agent_read_count = agent_read_count + 1
    RETURNING agent_read_count
  `).get(scope.scope, owner(scope), kind, id) as { agent_read_count: number };
  return row.agent_read_count;
}

export function removeKnowledgeReadCount(scope: KnowledgeUsageScope, kind: KnowledgeKind, id: string) {
  getDb().prepare('DELETE FROM knowledge_read_counts WHERE scope=? AND owner_id=? AND kind=? AND item_id=?')
    .run(scope.scope, owner(scope), kind, id);
}

export function knowledgeReadCounts(scope: KnowledgeUsageScope, ids: string[]) {
  const rows = ids.length ? getDb().prepare(`
    SELECT kind, item_id, agent_read_count FROM knowledge_read_counts
    WHERE scope = ? AND owner_id = ? AND item_id IN (SELECT value FROM json_each(?))
  `).all(scope.scope, owner(scope), JSON.stringify(ids)) as {
    kind: KnowledgeKind; item_id: string; agent_read_count: number;
  }[] : [];
  const counts = new Map(rows.map(row => [`${row.kind}:${row.item_id}`, row.agent_read_count]));
  return (kind: KnowledgeKind, id: string) => counts.get(`${kind}:${id}`) ?? 0;
}

export function withKnowledgeReadCounts<T extends { kind: KnowledgeKind; id: string }>(scope: KnowledgeUsageScope, items: T[]) {
  const count = knowledgeReadCounts(scope, items.map(item => item.id));
  return items.map(item => ({ ...item, agent_read_count: count(item.kind, item.id) }));
}

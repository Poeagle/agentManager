export type KnowledgeNotice = {
  scope: 'project' | 'platform' | 'private-project' | 'private-platform' | 'personal';
  kind: 'memory' | 'skill';
  id: string;
  operation: 'write' | 'merge' | 'archive' | 'restore' | 'purge' | 'grant' | 'revoke';
  title?: string;
  revision?: number;
  owner_id?: string;
};

export type KnowledgeNoticeBatch = { changes: KnowledgeNotice[]; omitted?: number };

function noticeKey(change: KnowledgeNotice) {
  return JSON.stringify([change.scope, change.kind, change.owner_id, change.id]);
}

export class PendingKnowledgeNotices {
  private readonly items = new Map<string, KnowledgeNotice>();
  private omitted = 0;

  add(batch: KnowledgeNoticeBatch) {
    this.omitted += batch.omitted ?? 0;
    for (const change of batch.changes) {
      const key = noticeKey(change);
      this.items.delete(key);
      this.items.set(key, change);
      if (this.items.size > 32) {
        this.items.delete(this.items.keys().next().value!);
        this.omitted++;
      }
    }
  }

  snapshot(): KnowledgeNoticeBatch {
    return { changes: [...this.items.values()], ...(this.omitted && { omitted: this.omitted }) };
  }

  acknowledge(batch: KnowledgeNoticeBatch) {
    this.omitted -= batch.omitted ?? 0;
    for (const change of batch.changes) {
      const key = noticeKey(change);
      if (this.items.get(key) === change) this.items.delete(key);
    }
  }
}

export function renderKnowledgeChanges(batch: KnowledgeNoticeBatch) {
  if (!batch.changes.length && !batch.omitted) return '';
  return [
    'Platform knowledge changed. If a listed item matters to the task, read its current version with memory or skill before relying on it. Archive, purge and revoke entries may no longer be readable.',
    JSON.stringify({ changes: batch.changes }).replace(/[<>]/g, sign => sign === '<' ? '\\u003c' : '\\u003e'),
    batch.omitted ? 'For relevant changes outside this notice, search the current catalog with memory or skill.' : '',
  ].filter(Boolean).join('\n');
}

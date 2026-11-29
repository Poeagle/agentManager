import { fetchJSON } from './api';

export type KnowledgeScope = 'platform' | 'project';
export type KnowledgeKind = 'memory' | 'skill';
export type KnowledgeEntry = {
  id: string; kind: KnowledgeKind; title: string; description: string; keywords: string[];
  revision: number; startup: boolean; archived: boolean; published_at: string;
  reason?: string; source?: KnowledgeSource; preview?: string;
};
export type KnowledgeRevisionMetadata = Pick<KnowledgeEntry, 'title' | 'description' | 'keywords' | 'startup'>;
type KnowledgeSource = { user_id: string; project_id?: string; tab_id?: string; message_id?: string; item_id?: string; item_revision?: number };
export type LegacyKnowledgeDraft = {
  id: string; item_id: string; kind: KnowledgeKind; title: string; description: string;
  operation: 'write' | 'archive' | 'restore'; reason: string; base_revision: number;
  source: KnowledgeSource;
};
export type KnowledgeChange = {
  request_id: string; kind: KnowledgeKind; item_id: string; base_revision: number; reason: string;
} & ({
  operation: 'write'; title: string; description: string; keywords: string[]; startup: boolean; content: string;
} | { operation: 'archive' } | { operation: 'restore'; revision: number });
export type TabKnowledgeChange = {
  scope: KnowledgeScope; kind: KnowledgeKind; id: string; revision: number; title: string;
  operation: KnowledgeChange['operation']; published_at: string;
};

export function knowledgeItemsKey(scope: KnowledgeScope, projectId: string, kind: KnowledgeKind, query = '', preview = false) {
  return ['shared-knowledge', projectId, scope, 'items', kind, query, preview] as const;
}

function endpoint(scope: KnowledgeScope, projectId: string, path = '', values?: Record<string, string>) {
  const params = new URLSearchParams({ scope, ...values });
  if (scope === 'project') params.set('project_id', projectId);
  return `/knowledge${path}?${params}`;
}

function post<T>(url: string, data: unknown) {
  return fetchJSON<T>(url, { method: 'POST', body: JSON.stringify(data) });
}

function tabRevisionEndpoint(tabId: string, change: TabKnowledgeChange) {
  return `/knowledge/tabs/${encodeURIComponent(tabId)}/changes/${change.scope}/${change.kind}/${encodeURIComponent(change.id)}/${change.revision}`;
}

export const knowledgeApi = {
  tabChanges(tabId: string) {
    return fetchJSON<{ changes: TabKnowledgeChange[] }>(`/knowledge/tabs/${encodeURIComponent(tabId)}/changes`);
  },
  tabChange(tabId: string, change: TabKnowledgeChange) {
    return fetchJSON<{ change: TabKnowledgeChange; reason: string; before: string | null; after: string | null;
      before_metadata?: KnowledgeRevisionMetadata | null; after_metadata?: KnowledgeRevisionMetadata | null; body_path?: string }>(
      tabRevisionEndpoint(tabId, change));
  },
  tabChangeFiles(tabId: string, change: TabKnowledgeChange) { return tabRevisionEndpoint(tabId, change) + '/files'; },
  async list(scope: KnowledgeScope, projectId: string, kind: KnowledgeKind, search: string, preview = false, signal?: AbortSignal) {
    type Page = { items: KnowledgeEntry[]; can_write: boolean; can_recover_drafts: boolean; can_promote: boolean };
    const limit = 50;
    const params: Record<string, string> = { kind, limit: String(limit) };
    if (preview) params.preview = '1';
    if (search) params.q = search;
    const readPage = (offset: number) => fetchJSON<Page>(endpoint(scope, projectId, '', { ...params, offset: String(offset) }), { signal });
    const first = await readPage(0);
    const items = new Map(first.items.map(item => [item.id, item]));
    for (let offset = limit, size = first.items.length; size === limit; offset += limit) {
      const page = await readPage(offset);
      size = page.items.length;
      for (const item of page.items) items.set(item.id, item);
    }
    return { ...first, items: [...items.values()] };
  },
  skillFiles(scope: KnowledgeScope, projectId: string, id: string, revision?: number) {
    return endpoint(scope, projectId, `/items/skill/${encodeURIComponent(id)}/files`, revision === undefined ? undefined : { revision: String(revision) });
  },
  read(scope: KnowledgeScope, projectId: string, kind: KnowledgeKind, id: string, revision?: number) {
    return fetchJSON<{ item: KnowledgeEntry; content: string | null; history?: KnowledgeEntry[]; body_path?: string }>(
      endpoint(scope, projectId, `/items/${kind}/${encodeURIComponent(id)}`, revision === undefined ? undefined : { revision: String(revision) }));
  },
  legacyDrafts(scope: KnowledgeScope, projectId: string) {
    return fetchJSON<{ drafts: LegacyKnowledgeDraft[] }>(endpoint(scope, projectId, '/drafts'));
  },
  legacyDraft(scope: KnowledgeScope, projectId: string, id: string) {
    return fetchJSON<{ draft: LegacyKnowledgeDraft; before: string | null; after: string | null }>(
      endpoint(scope, projectId, '/drafts/' + encodeURIComponent(id)));
  },
  write(scope: KnowledgeScope, projectId: string, change: KnowledgeChange) {
    return post<{ item: KnowledgeEntry }>(endpoint(scope, projectId, '/revisions'), change);
  },
  saveLegacyDraft(scope: KnowledgeScope, projectId: string, id: string) {
    return post<{ item: KnowledgeEntry }>(endpoint(scope, projectId, '/drafts/' + encodeURIComponent(id) + '/save'), {});
  },
  promote(projectId: string, original: KnowledgeEntry, change: KnowledgeChange) {
    return post<{ item: KnowledgeEntry }>('/knowledge/promote', { project_id: projectId, source_id: original.id, source_kind: original.kind,
      source_revision: original.revision, change });
  },
};

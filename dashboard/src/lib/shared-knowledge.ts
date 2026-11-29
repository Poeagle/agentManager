import { fetchJSON } from './api';

export type KnowledgeScope = 'platform' | 'project';
export type KnowledgeKind = 'memory' | 'skill';
export type KnowledgeEntry = {
  id: string; kind: KnowledgeKind; title: string; description: string; keywords: string[];
  revision: number; startup: boolean; archived: boolean; published_at: string;
};
export type KnowledgeProposal = {
  id: string; item_id: string; kind: KnowledgeKind; title: string; description: string;
  operation: 'write' | 'archive' | 'restore'; reason: string; base_revision: number;
  source: { user_id: string; project_id?: string; tab_id?: string; message_id?: string; item_id?: string; item_revision?: number };
};
export type KnowledgeChange = {
  request_id: string; kind: KnowledgeKind; item_id: string; base_revision: number; reason: string;
} & ({
  operation: 'write'; title: string; description: string; keywords: string[]; startup: boolean; content: string;
} | { operation: 'archive' } | { operation: 'restore'; revision: number });

function endpoint(scope: KnowledgeScope, projectId: string, path = '', values?: Record<string, string>) {
  const params = new URLSearchParams({ scope, ...values });
  if (scope === 'project') params.set('project_id', projectId);
  return `/knowledge${path}?${params}`;
}

function post<T>(url: string, data: unknown) {
  return fetchJSON<T>(url, { method: 'POST', body: JSON.stringify(data) });
}

export const knowledgeApi = {
  list(scope: KnowledgeScope, projectId: string, kind: KnowledgeKind, search: string) {
    return fetchJSON<{ items: KnowledgeEntry[]; can_publish: boolean; can_propose: boolean }>(
      endpoint(scope, projectId, '', { kind, limit: '50', ...(search ? { q: search } : {}) }));
  },
  read(scope: KnowledgeScope, projectId: string, kind: KnowledgeKind, id: string, revision?: number) {
    return fetchJSON<{ item: KnowledgeEntry; content: string | null; history?: KnowledgeEntry[] }>(
      endpoint(scope, projectId, `/items/${kind}/${encodeURIComponent(id)}`, revision === undefined ? undefined : { revision: String(revision) }));
  },
  proposals(scope: KnowledgeScope, projectId: string) {
    return fetchJSON<{ proposals: KnowledgeProposal[] }>(endpoint(scope, projectId, '/proposals'));
  },
  proposal(scope: KnowledgeScope, projectId: string, id: string) {
    return fetchJSON<{ proposal: KnowledgeProposal; before: string | null; after: string | null }>(
      endpoint(scope, projectId, '/proposals/' + encodeURIComponent(id)));
  },
  propose(scope: KnowledgeScope, projectId: string, change: KnowledgeChange) {
    return post<{ proposal: KnowledgeProposal }>(endpoint(scope, projectId, '/proposals'), change);
  },
  review(scope: KnowledgeScope, projectId: string, id: string, decision: 'publish' | 'reject') {
    return post(endpoint(scope, projectId, '/proposals/' + encodeURIComponent(id) + '/review'), { decision });
  },
  promote(projectId: string, original: KnowledgeEntry, change: KnowledgeChange) {
    return post('/knowledge/promote', { project_id: projectId, source_id: original.id, source_kind: original.kind,
      source_revision: original.revision, change });
  },
};

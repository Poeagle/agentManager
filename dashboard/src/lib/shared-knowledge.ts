import type { DreamState, DreamCommand, DreamSummary } from '../../../server/src/shared/knowledge-dreams';
import type { Preference, PreferenceSignal } from '../../../server/src/shared/preference';
import { fetchJSON } from './api';

export type KnowledgeScope = 'platform' | 'project' | 'private-platform' | 'private-project';

export const knowledgeScopeLabels: Record<KnowledgeScope, string> = {
  project: '项目共享', platform: '平台共享', 'private-project': '项目个人', 'private-platform': '平台个人',
};
export type KnowledgeKind = 'memory' | 'skill';
export type KnowledgeEntry = {
  id: string; kind: KnowledgeKind; title: string; description: string; keywords: string[];
  revision: number; archived: boolean; published_at: string;
  preference?: Preference;
  agent_read_count?: number;
  reason?: string; source?: KnowledgeSource; preview?: string;
  owner_id?: string; owner_name?: string;
};
export type PersonalKnowledgeAccess = {
  scope: 'personal' | 'private-platform' | 'private-project'; kind: KnowledgeKind; id: string; projectId: string;
};
type Recipient = { id: string; username: string; display_name: string };
type AccessList = { users: Recipient[]; grants: (Recipient & { active: boolean })[] };
export type KnowledgeMark = { start: number; end: number; kind: 'added' | 'modified' | 'removed' };
type KnowledgeSource = { user_id: string; project_id?: string; tab_id?: string; message_id?: string; item_id?: string; item_revision?: number };
export type LegacyKnowledgeDraft = {
  id: string; item_id: string; kind: KnowledgeKind; title: string; description: string;
  operation: 'write' | 'archive' | 'restore'; reason: string; base_revision: number;
  source: KnowledgeSource;
};
export type KnowledgeChange = {
  request_id: string; kind: KnowledgeKind; item_id: string; base_revision: number; reason: string;
} & ({
  operation: 'write'; preference_signal?: PreferenceSignal; title: string; description: string; keywords: string[]; content: string;
} | { operation: 'archive' } | { operation: 'restore'; revision: number });
export type TabKnowledgeChange = {
  scope: KnowledgeScope; kind: KnowledgeKind; id: string; revision: number; title: string;
  operation: KnowledgeChange['operation'] | 'merge'; published_at: string;
};

export function knowledgeItemsKey(scope: KnowledgeScope, projectId: string, kind: KnowledgeKind, query = '', preview = false, userId?: string) {
  return ['shared-knowledge', projectId, scope, 'items', kind, query, preview, userId] as const;
}

function endpoint(scope: KnowledgeScope | 'personal', projectId: string, path = '', values?: Record<string, string>) {
  const params = new URLSearchParams({ scope, ...values });
  if (scope === 'project' || scope === 'private-project') params.set('project_id', projectId);
  return `/knowledge${path}?${params}`;
}

function accessEndpoint(target: PersonalKnowledgeAccess) {
  return endpoint(target.scope, target.projectId, '/access', { kind: target.kind, item_id: target.id });
}

export const personalKnowledgeAccessApi = {
  list: (target: PersonalKnowledgeAccess, signal?: AbortSignal) => fetchJSON<AccessList>(accessEndpoint(target), {signal}),
  set: (target: PersonalKnowledgeAccess, userId: string, allowed: boolean) => fetchJSON<AccessList>(accessEndpoint(target), {
    method: 'PUT', body: JSON.stringify({ user_id: userId, allowed }),
  }),
};

export function knowledgeEntryKey(item: Pick<KnowledgeEntry, 'id' | 'owner_id'>) {
  return `${item.owner_id ?? ''}:${item.id}`;
}

function post<T>(url: string, data: unknown) {
  return fetchJSON<T>(url, { method: 'POST', body: JSON.stringify(data) });
}

function tabRevisionEndpoint(tabId: string, change: TabKnowledgeChange) {
  return `/knowledge/tabs/${encodeURIComponent(tabId)}/changes/${change.scope}/${change.kind}/${encodeURIComponent(change.id)}/${change.revision}`;
}

export type KnowledgePage = { items: KnowledgeEntry[]; can_write: boolean; can_recover_drafts: boolean; can_promote: boolean; can_purge_memory?: boolean };

export const knowledgeApi = {
  dreamSummary: (scope:KnowledgeScope, projectId:string, signal:AbortSignal) =>
    fetchJSON<DreamSummary>(endpoint(scope,projectId,'/dreams',{view:'summary'}),{signal}),
  dreams: (scope:KnowledgeScope, projectId:string, signal:AbortSignal) =>
    fetchJSON<DreamState>(endpoint(scope,projectId,'/dreams'),{signal}),
  changeDream: (scope:KnowledgeScope, projectId:string, version:number, command:DreamCommand) =>
    post<DreamState>(endpoint(scope,projectId,'/dreams'),{version,command}),
  purgeMemory(scope: KnowledgeScope, projectId: string, input: {
    item_id: string; base_revision: number; request_id: string; reason: string;
  }) {
    return post<{ id: string; deleted: true }>(endpoint(scope, projectId, '/revisions'), {
      ...input, kind: 'memory', operation: 'purge',
    });
  },
  tabChanges(tabId: string, signal: AbortSignal) {
    return fetchJSON<{ changes: TabKnowledgeChange[] }>(`/knowledge/tabs/${encodeURIComponent(tabId)}/changes`, { signal });
  },
  tabChange(tabId: string, change: TabKnowledgeChange) {
    return fetchJSON<{ change: TabKnowledgeChange; reason: string; is_current: boolean; after: string | null; body_path: string;
      marks?: { body: KnowledgeMark[]; keywords: KnowledgeMark[] }; keywords?: string[] }>(
      tabRevisionEndpoint(tabId, change));
  },
  tabChangeFiles(tabId: string, change: TabKnowledgeChange) { return tabRevisionEndpoint(tabId, change) + '/files'; },
  page(scope:KnowledgeScope,projectId:string,kind:KnowledgeKind,search:string,preview:boolean,offset:number,signal?:AbortSignal) {
    const params:Record<string,string>={kind,limit:'50',offset:String(offset)};
    if(preview)params.preview='1';
    if(search)params.q=search;
    return fetchJSON<KnowledgePage>(endpoint(scope,projectId,'',params),{signal});
  },
  async list(scope: KnowledgeScope, projectId: string, kind: KnowledgeKind, search: string, preview = false, signal?: AbortSignal, firstPage?:Promise<KnowledgePage>) {
    const limit=50;
    const readPage=(offset:number)=>knowledgeApi.page(scope,projectId,kind,search,preview,offset,signal);
    const first=await (firstPage??readPage(0));
    const items = new Map(first.items.map(item => [knowledgeEntryKey(item), item]));
    for (let offset = limit, size = first.items.length; size === limit; offset += limit) {
      const page = await readPage(offset);
      size = page.items.length;
      for (const item of page.items) items.set(knowledgeEntryKey(item), item);
    }
    return { ...first, items: [...items.values()] };
  },
  skillFiles(scope: KnowledgeScope, projectId: string, id: string, ownerId?: string) {
    return endpoint(scope, projectId, `/items/skill/${encodeURIComponent(id)}/files`, ownerId ? { owner_id: ownerId } : undefined);
  },
  read(scope: KnowledgeScope, projectId: string, kind: KnowledgeKind, id: string, ownerId?: string, revision?: number) {
    return fetchJSON<{ item: KnowledgeEntry; content: string | null; body_path?: string; history?: Pick<KnowledgeEntry,'revision'|'title'|'published_at'>[] }>(
      endpoint(scope, projectId, `/items/${kind}/${encodeURIComponent(id)}`, ownerId ? { owner_id: ownerId } : revision ? { revision: String(revision) } : undefined));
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

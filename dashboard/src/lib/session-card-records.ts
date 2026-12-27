import { useQuery } from '@tanstack/react-query';
import { ApiError, fetchJSON } from './api';
import { knowledgeApi } from './shared-knowledge';

export function useSessionKnowledgeChanges(tabId: string, nativeId: string | null, projectId: string | null | undefined, enabled: boolean) {
  return useQuery({ queryKey: ['tab-knowledge-changes', tabId, nativeId, projectId],
    queryFn: ({ signal }) => knowledgeApi.tabChanges(tabId, signal), enabled,
    retry: (count, error) => count < 2 && (error instanceof TypeError || error instanceof ApiError && error.status >= 500) });
}

export function conversationRecordsByNextInput<T extends { published_at: string }>(
  changes: T[], inputs: { id: string; timestamp: string | null }[], hasMore: boolean,
) {
  const boundaries = inputs.flatMap(input => {
    const time = Date.parse(input.timestamp ?? '');
    return Number.isFinite(time) ? [{ id: input.id, time }] : [];
  });
  const result = new Map<string | null, T[]>();
  if (!boundaries.length) return result;
  for (const change of [...changes].reverse()) {
    const savedAt = Date.parse(change.published_at);
    const previous = boundaries.reduce((last, input, index) => input.time <= savedAt ? index : last, -1);
    // Wait for older pages before placing an update that predates the visible inputs.
    if (previous === -1 && hasMore) continue;
    const nextId = boundaries[previous + 1]?.id ?? null;
    const entries = result.get(nextId) ?? [];
    entries.push(change);
    result.set(nextId, entries);
  }
  return result;
}

export type FeedbackRecord = {
  id: string;
  title: string;
  category?: 'workflow' | 'skill';
  created_at: string;
  revision: string;
};

export const feedbackEndpoint = (tabId: string, nativeId: string | null | undefined, recordId?: string) => {
  const query = new URLSearchParams();
  if (nativeId) query.set('native_id', nativeId);
  if (recordId) query.set('record_id', recordId);
  return '/sessions/' + encodeURIComponent(tabId) + '/feedback?' + query;
};

export function useSessionFeedback(tabId: string, nativeId: string | null | undefined, enabled: boolean) {
  return useQuery({
    queryKey: ['session-feedback', tabId, nativeId],
    queryFn: ({ signal }) => fetchJSON<{ records: FeedbackRecord[] }>(feedbackEndpoint(tabId, nativeId), { signal }),
    enabled,
    retry: (count, error) => count < 2 && (error instanceof TypeError || error instanceof ApiError && error.status >= 500),
  });
}

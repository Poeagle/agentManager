import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BookOpen, ChevronRight } from 'lucide-react';
import { ApiError } from '../lib/api';
import { knowledgeApi, type TabKnowledgeChange } from '../lib/shared-knowledge';
import { ConversationDialogCard } from './ConversationDialogCard';
import { KnowledgeChangeDiff } from './KnowledgeChangeDiff';
import { KnowledgeFilePath } from './KnowledgeFilePath';

function label(change: TabKnowledgeChange) {
  const kind = change.kind === 'skill' ? ' Skill' : '记忆';
  if (change.operation === 'archive') return `已归档${kind}`;
  if (change.operation === 'restore') return `已恢复${kind}`;
  return `${change.revision === 1 ? '已创建' : '已更新'}${kind}`;
}

export function useSessionKnowledgeChanges(tabId: string, enabled: boolean) {
  return useQuery({ queryKey: ['tab-knowledge-changes', tabId],
    queryFn: () => knowledgeApi.tabChanges(tabId), enabled,
    retry: (count, error) => count < 2 && (error instanceof TypeError || error instanceof ApiError && error.status >= 500) });
}

export function knowledgeChangesByNextInput(
  changes: TabKnowledgeChange[], inputs: { id: string; timestamp: string | null }[], hasMore: boolean,
) {
  const boundaries = inputs.flatMap(input => {
    const time = Date.parse(input.timestamp ?? '');
    return Number.isFinite(time) ? [{ id: input.id, time }] : [];
  });
  const result = new Map<string | null, TabKnowledgeChange[]>();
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

function UpdateDetails({ tabId, change }: { tabId: string; change: TabKnowledgeChange }) {
  const [expanded, setExpanded] = useState(false);
  const update = useQuery({ queryKey: ['tab-knowledge-change', tabId, change.scope, change.kind, change.id, change.revision],
    queryFn: () => knowledgeApi.tabChange(tabId, change) });
  if (update.isPending) return <p role="status">正在读取变更…</p>;
  if (update.isError) return <div className="flex items-center gap-2 text-xs" role="alert">
    <span>{update.error.message}</span><button type="button" className="underline" onClick={() => void update.refetch()}>重试</button>
  </div>;
  const { before, after, body_path, reason, before_metadata, after_metadata } = update.data;
  const preview = change.kind === 'skill'
    ? after?.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, '').trim()
    : after?.trim();
  return <div className="space-y-3">
    {!expanded && <p className="line-clamp-6 whitespace-pre-wrap text-sm leading-relaxed [overflow-wrap:anywhere]">{preview || reason}</p>}
    <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
      className="inline-flex items-center gap-1 text-xs text-[var(--text-secondary)] hover:underline">
      <ChevronRight className={expanded ? 'rotate-90' : undefined} size={13} aria-hidden="true" />
      {expanded ? '收起完整变更' : '完整变更'}
    </button>
    {expanded && <div className="space-y-3 border-t border-[var(--border)] pt-3">
      <div className="grid gap-1 text-xs text-[var(--text-secondary)]">
        <span>{change.scope === 'project' ? '项目' : '平台'} · v{change.revision}</span>
        {body_path && <div><KnowledgeFilePath path={body_path} /></div>}
      </div>
      <p className="whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{reason}</p>
      <KnowledgeChangeDiff before={before} after={after} kind={change.kind}
        beforeMetadata={before_metadata ?? null} afterMetadata={after_metadata ?? null} />
    </div>}
  </div>;
}

export function SessionKnowledgeCards({ tabId, changes }: { tabId: string; changes: TabKnowledgeChange[] }) {
  return <section aria-label="知识更新" className="session-chat-knowledge-changes">
    {changes.map(change => <ConversationDialogCard
      key={`${change.scope}:${change.kind}:${change.id}:${change.revision}`} title={change.title} dialogWidth={560}
      summary={<><BookOpen size={14} aria-hidden="true" /><span>{label(change)} ·</span>
        <strong title={change.title}>{change.title}</strong>
        <ChevronRight size={14} aria-hidden="true" /></>}>
      <UpdateDetails tabId={tabId} change={change} />
    </ConversationDialogCard>)}
  </section>;
}

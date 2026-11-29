import { useQuery } from '@tanstack/react-query';
import { BookOpen, ChevronRight } from 'lucide-react';
import { knowledgeApi, type TabKnowledgeChange } from '../lib/shared-knowledge';
import { ConversationDialogCard } from './ConversationDialogCard';
import { KnowledgeChangeDiff } from './KnowledgeChangeDiff';
import { KnowledgeFilePath } from './KnowledgeFilePath';

function label(change: TabKnowledgeChange) {
  const kind = change.kind === 'skill' ? 'Skill' : '记忆';
  if (change.operation === 'archive') return `归档${kind}`;
  if (change.operation === 'restore') return `恢复${kind}`;
  return `${change.revision === 1 ? '新建' : '更新'}${kind}`;
}

export function useSessionKnowledgeChanges(tabId: string, enabled: boolean) {
  return useQuery({ queryKey: ['tab-knowledge-changes', tabId],
    queryFn: () => knowledgeApi.tabChanges(tabId), enabled, retry: false });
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
  const update = useQuery({ queryKey: ['tab-knowledge-change', tabId, change.scope, change.kind, change.id, change.revision],
    queryFn: () => knowledgeApi.tabChange(tabId, change) });
  if (update.isPending) return <p role="status">正在读取变更…</p>;
  if (update.isError) return <div className="flex items-center gap-2 text-xs" role="alert">
    <span>{update.error.message}</span><button type="button" className="underline" onClick={() => void update.refetch()}>重试</button>
  </div>;
  return <>
    <div className="mb-3 flex flex-wrap items-start gap-2">
      <p className="min-w-0 flex-1 basis-60 whitespace-pre-wrap break-words">{update.data.reason}</p>
      {update.data.body_path && <KnowledgeFilePath path={update.data.body_path} />}
    </div>
    <KnowledgeChangeDiff before={update.data.before} after={update.data.after} kind={change.kind}
      beforeMetadata={update.data.before_metadata ?? null} afterMetadata={update.data.after_metadata ?? null} />
  </>;
}

export function SessionKnowledgeCards({ tabId, changes }: { tabId: string; changes: TabKnowledgeChange[] }) {
  return <section aria-label="知识更新" className="session-chat-knowledge-changes">
    {changes.map(change => <ConversationDialogCard
      key={`${change.scope}:${change.kind}:${change.id}:${change.revision}`} title={change.title}
      summary={<><BookOpen size={14} aria-hidden="true" /><strong title={change.title}>{change.title}</strong>
        <span>{label(change)} · {change.scope === 'project' ? '项目' : '平台'} · v{change.revision}</span>
        <ChevronRight size={14} aria-hidden="true" /></>}>
      <UpdateDetails tabId={tabId} change={change} />
    </ConversationDialogCard>)}
  </section>;
}

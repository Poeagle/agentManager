import { useQuery } from '@tanstack/react-query';
import { BookOpen, ChevronRight } from 'lucide-react';
import type { ReactNode } from 'react';
import { ApiError } from '../lib/api';
import { knowledgeApi, type TabKnowledgeChange } from '../lib/shared-knowledge';
import { ConversationDialogCard } from './ConversationDialogCard';
import { Dialog } from './Dialog';
import { KnowledgeFilePath } from './KnowledgeFilePath';
import { SkillPackagePreview } from './CollaborationSkillPanel';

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

function KnowledgeFileDialog({ title, path, onClose, children }: { title: string; path?: string; onClose: () => void; children: ReactNode }) {
  return <Dialog title={title} size="image" width={840} onClose={onClose}
    actions={path && <div className="min-w-0 max-w-[58%] text-right"><KnowledgeFilePath path={path} /></div>}>
    {children}
  </Dialog>;
}

function KnowledgeContentDialog({ tabId, change, onClose }: { tabId: string; change: TabKnowledgeChange; onClose: () => void }) {
  const update = useQuery({ queryKey: ['tab-knowledge-change', tabId, change.scope, change.kind, change.id, change.revision],
    queryFn: () => knowledgeApi.tabChange(tabId, change) });
  const path = update.data?.body_path;
  const content = change.operation === 'archive' ? update.data?.before : update.data?.after;
  return <KnowledgeFileDialog title={change.title} path={path} onClose={onClose}>
    {update.isPending ? <p role="status" className="text-sm text-[var(--text-secondary)]">正在读取文件…</p>
      : update.isError ? <div className="flex items-center gap-2 text-xs" role="alert">
        <span>{update.error.message}</span><button type="button" className="underline" onClick={() => void update.refetch()}>重试</button>
      </div> : <section aria-label="正文">
        {content == null ? <p className="text-sm text-[var(--text-secondary)]">此版本无正文</p>
          : <pre className="m-0 whitespace-pre-wrap border-t border-[var(--border)] pt-4 text-sm leading-relaxed [overflow-wrap:anywhere]">{content}</pre>}
      </section>}
  </KnowledgeFileDialog>;
}

export function SessionKnowledgeCards({ tabId, changes }: { tabId: string; changes: TabKnowledgeChange[] }) {
  return <section aria-label="知识更新" className="session-chat-knowledge-changes">
    {changes.map(change => <ConversationDialogCard
      key={`${change.scope}:${change.kind}:${change.id}:${change.revision}`} title={change.title}
      summary={<><BookOpen size={14} aria-hidden="true" /><span>{label(change)} ·</span>
        <strong title={change.title}>{change.title}</strong>
        <ChevronRight size={14} aria-hidden="true" /></>}
      renderDialog={onClose => change.kind === 'skill'
        ? <SkillPackagePreview endpoint={knowledgeApi.tabChangeFiles(tabId, change)} download
            renderLayout={(children, path) => <KnowledgeFileDialog title={change.title} path={path} onClose={onClose}>{children}</KnowledgeFileDialog>} />
        : <KnowledgeContentDialog tabId={tabId} change={change} onClose={onClose} />} />)}
  </section>;
}

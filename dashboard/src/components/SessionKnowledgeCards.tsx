import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BookOpen, ChevronDown, ChevronRight } from 'lucide-react';
import { knowledgeApi, type TabKnowledgeChange } from '../lib/shared-knowledge';

function label(change: TabKnowledgeChange) {
  const kind = change.kind === 'skill' ? 'Skill' : '记忆';
  if (change.operation === 'archive') return `归档${kind}`;
  if (change.operation === 'restore') return `恢复${kind}`;
  return `${change.revision === 1 ? '新建' : '更新'}${kind}`;
}

function UpdateCard({ tabId, change }: { tabId: string; change: TabKnowledgeChange }) {
  const [open, setOpen] = useState(false);
  const update = useQuery({ queryKey: ['tab-knowledge-change', tabId, change.scope, change.kind, change.id, change.revision],
    queryFn: () => knowledgeApi.tabChange(tabId, change), enabled: open });
  const metadata = 'text-xs text-[var(--text-secondary)]';
  return <article className="min-w-0 rounded border border-[var(--border)] bg-[var(--bg-secondary)]">
    <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}
      className="flex w-full items-center gap-2 px-2.5 py-2 text-left hover:bg-[var(--bg-tertiary)]">
      <BookOpen size={14} aria-hidden="true" className="shrink-0" />
      <span className="min-w-0 flex-1 truncate text-sm" title={change.title}>{change.title}</span>
      <span className={metadata}>{label(change)} · {change.scope === 'project' ? '项目' : '平台'} · v{change.revision}</span>
      {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
    </button>
    {open && <div className="border-t border-[var(--border)] px-2.5 py-2">
      {update.isPending && <p role="status" className={metadata}>正在读取变更…</p>}
      {update.isError && <div className="flex items-center gap-2 text-xs" role="alert">
        <span>{update.error.message}</span><button type="button" className="underline" onClick={() => void update.refetch()}>重试</button>
      </div>}
      {update.data && <>
        <p className={'mb-2 whitespace-pre-wrap break-words ' + metadata}>{update.data.reason}</p>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
          {[{ title: '更新前', content: update.data.before }, { title: '更新后', content: update.data.after }].map(({ title, content }) =>
            <div key={title} className="min-w-0">
              <h4 className={metadata}>{title}</h4>
              <pre className="mt-1 max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border border-[var(--border)] p-2 text-xs">
                {content ?? '无正文'}
              </pre>
            </div>)}
        </div>
      </>}
    </div>}
  </article>;
}

export function SessionKnowledgeCards({ tabId }: { tabId: string }) {
  const [showAll, setShowAll] = useState(false);
  const updates = useQuery({ queryKey: ['tab-knowledge-changes', tabId], queryFn: () => knowledgeApi.tabChanges(tabId), retry: false });
  const changes = updates.data?.changes;
  if (!changes?.length) return null;
  return <section aria-label="知识更新" className="mx-3 mb-1 mt-1 grid max-h-[38vh] gap-1.5 overflow-auto">
    {changes.slice(0, showAll ? changes.length : 1).map(change => <UpdateCard
      key={`${change.scope}:${change.kind}:${change.id}:${change.revision}`} tabId={tabId} change={change} />)}
    {changes.length > 1 && <button type="button" aria-expanded={showAll} className="justify-self-start px-2 py-0.5 text-xs text-[var(--text-secondary)] hover:underline"
      onClick={() => setShowAll(!showAll)}>{showAll ? '收起较早的更新' : `查看较早的更新（${changes.length - 1}）`}</button>}
  </section>;
}

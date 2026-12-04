import { useQuery } from '@tanstack/react-query';
import { BookOpen, ChevronRight } from 'lucide-react';
import { ApiError } from '../lib/api';
import { knowledgeApi, type KnowledgeMark, type TabKnowledgeChange } from '../lib/shared-knowledge';
import { ConversationDialogCard } from './ConversationDialogCard';
import { KnowledgeFileDialog } from './KnowledgeFileDialog';
import { SkillPackagePreview } from './CollaborationSkillPanel';

function label(change: TabKnowledgeChange) {
  const personal = change.scope === 'private-project' || change.scope === 'private-platform';
  const kind = change.kind === 'skill' ? personal ? '个人 Skill' : ' Skill' : personal ? '个人记忆' : '记忆';
  if (change.operation === 'archive') return `已归档${kind}`;
  if (change.operation === 'restore') return `已恢复${kind}`;
  return `${change.revision === 1 ? '已创建' : '已更新'}${kind}`;
}

export function useSessionKnowledgeChanges(tabId: string, nativeId: string | null, projectId: string | null | undefined, enabled: boolean) {
  return useQuery({ queryKey: ['tab-knowledge-changes', tabId, nativeId, projectId],
    queryFn: ({ signal }) => knowledgeApi.tabChanges(tabId, signal), enabled,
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
  if (!boundaries.length) {
    const received = changes.filter(change => change.source_tab_name).reverse();
    if (received.length) result.set(null, received);
    return result;
  }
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

const changeColors = {
  added: { text: '新增', color: 'var(--success)' },
  removed: { text: '删除', color: 'var(--error)' },
  modified: { text: '修改', color: 'var(--warning)' },
};

function MarkedText({ content, marks }: { content: string; marks: KnowledgeMark[] }) {
  let offset = 0;
  const parts = marks.map(({ start, end, kind }, index) => {
    const plain = content.slice(offset, start);
    offset = end;
    const style = { color: changeColors[kind].color };
    return <span key={index}>{plain}{kind === 'removed'
      ? <span role="img" aria-label="此处有删除" title="此处有删除" data-change={kind}
          className="mx-0.5 select-none font-semibold before:content-['−']" style={style} />
      : <span data-change={kind} title={changeColors[kind].text} style={style}>{content.slice(start, end)}</span>}</span>;
  });
  return <>{parts}{content.slice(offset)}</>;
}

function ChangeLegend() {
  return <div aria-label="变更颜色" className="mb-2 flex gap-3 text-xs">
    {Object.entries(changeColors).map(([kind, { text, color }]) => <span key={kind} style={{ color }}>{text}</span>)}
  </div>;
}

function ChangedKeywords({ keywords, marks }: { keywords: string[]; marks: KnowledgeMark[] }) {
  const starts = [0];
  for (const keyword of keywords) starts.push(starts.at(-1)! + keyword.length + 1);
  const content = keywords.join('、');
  const textMarks = marks.map(mark => ({ ...mark, start: Math.min(starts[mark.start], content.length),
    end: mark.kind === 'removed' ? Math.min(starts[mark.end], content.length) : starts[mark.end] - 1 }));
  return <p className="mb-2 text-xs">关键词 <MarkedText content={content} marks={textMarks} /></p>;
}

function KnowledgeContentDialog({ tabId, change, onClose }: { tabId: string; change: TabKnowledgeChange; onClose: () => void }) {
  const update = useQuery({ queryKey: ['tab-knowledge-change', tabId, change.scope, change.kind, change.id, change.revision],
    queryFn: () => knowledgeApi.tabChange(tabId, change) });
  const data = update.isFetching ? undefined : update.data;
  const marks = data?.marks;
  const summary = marks && <>
    {(marks.body.length > 0 || marks.keywords.length > 0) && <ChangeLegend />}
    {marks.keywords.length > 0 && <ChangedKeywords keywords={data.keywords ?? []} marks={marks.keywords} />}
  </>;
  if (change.kind === 'skill' && data?.is_current) return <SkillPackagePreview
    endpoint={knowledgeApi.tabChangeFiles(tabId, change)} download raw
    renderContent={(file, content) => file === 'SKILL.md' && content === data.after && marks
      ? <MarkedText content={content} marks={marks.body} /> : content}
    renderLayout={(children, path) => <KnowledgeFileDialog title={change.title} path={path ?? data.body_path} onClose={onClose} wide>
      {summary}{children}
    </KnowledgeFileDialog>} />;
  return <KnowledgeFileDialog title={change.title} path={data?.body_path} onClose={onClose}>
    {update.isFetching || update.isPending ? <p role="status" className="text-sm text-[var(--text-secondary)]">正在读取文件…</p>
      : update.isError ? <div className="flex items-center gap-2 text-xs" role="alert">
        <span>{update.error.message}</span><button type="button" className="underline" onClick={() => void update.refetch()}>重试</button>
      </div> : !data?.is_current ? <div className="space-y-2 text-sm">
        <p className="text-[var(--text-secondary)]">这次保存的正文已被后续更新覆盖。</p>
        <p className="whitespace-pre-wrap break-words">{data?.reason}</p>
      </div> : <section aria-label="正文">
        {summary}
        {data.after != null && <pre className="m-0 whitespace-pre-wrap border-t border-[var(--border)] pt-4 text-sm leading-relaxed [overflow-wrap:anywhere]">
          <MarkedText content={data.after} marks={marks?.body ?? []} />
        </pre>}
      </section>}
  </KnowledgeFileDialog>;
}

function ReceivedKnowledgeDialog({ projectId, change, onClose }: { projectId: string; change: TabKnowledgeChange; onClose: () => void }) {
  const { scope, kind, id, owner_id: ownerId } = change;
  const detail = useQuery({ queryKey: ['shared-knowledge', projectId, scope, 'received', kind, id, ownerId],
    queryFn: () => knowledgeApi.read(scope, projectId, kind, id, ownerId), enabled: kind === 'memory', retry: false });
  if (kind === 'skill') return <SkillPackagePreview endpoint={knowledgeApi.skillFiles(scope, projectId, id, ownerId)} download raw
    renderLayout={(children, path) => <KnowledgeFileDialog title={change.title} path={path} onClose={onClose} wide>{children}</KnowledgeFileDialog>} />;
  return <KnowledgeFileDialog title={detail.data?.item.title ?? change.title} path={detail.data?.body_path} onClose={onClose}>
    {detail.isPending ? <p role="status" className="text-sm">正在读取记忆…</p>
      : detail.isError ? <p role="alert" className="text-sm">{detail.error.message}</p>
      : detail.data.content === null ? <p className="text-sm">记忆已归档。</p>
      : <pre className="m-0 whitespace-pre-wrap text-sm [overflow-wrap:anywhere]">{detail.data.content}</pre>}
  </KnowledgeFileDialog>;
}

export function SessionKnowledgeCards({ tabId, projectId, changes }: { tabId: string; projectId: string; changes: TabKnowledgeChange[] }) {
  return <section aria-label="知识更新" className="session-chat-knowledge-changes">
    {changes.map(change => {
      const platformMemoryBroadcast = !!change.source_tab_name && change.kind === 'memory'
        && (change.scope === 'platform' || change.scope === 'private-platform');
      const title = change.source_tab_name && !platformMemoryBroadcast ? `${change.source_tab_name} | ${change.title}` : change.title;
      return <ConversationDialogCard
        key={`${change.scope}:${change.owner_id ?? ''}:${change.kind}:${change.id}:${change.revision}`} title={title}
        triggerClassName={platformMemoryBroadcast ? 'session-chat-knowledge-broadcast' : undefined}
        summary={<><BookOpen size={14} aria-hidden="true" />{!change.source_tab_name && <span>{label(change)} ·</span>}
          <strong title={title}>{title}</strong><ChevronRight size={14} aria-hidden="true" /></>}
        renderDialog={onClose => change.source_tab_name
          ? <ReceivedKnowledgeDialog projectId={projectId} change={change} onClose={onClose} />
          : <KnowledgeContentDialog tabId={tabId} change={change} onClose={onClose} />} />;
    })}
  </section>;
}

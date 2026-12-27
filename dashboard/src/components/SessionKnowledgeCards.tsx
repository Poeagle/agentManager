import type { PhoneCardDismissals } from '../lib/phone-card-dismissals';
import { useQuery } from '@tanstack/react-query';
import { BookOpen } from 'lucide-react';
import { knowledgeApi, type KnowledgeMark, type TabKnowledgeChange } from '../lib/shared-knowledge';
import { ConversationDialogCard } from './ConversationDialogCard';
import { KnowledgeFileDialog } from './KnowledgeFileDialog';
import { SkillPackagePreview } from './CollaborationSkillPanel';
import { KnowledgeMarkdown } from './KnowledgeMarkdown';

function label(change: TabKnowledgeChange) {
  const personal = change.scope === 'private-project' || change.scope === 'private-platform';
  const kind = change.kind === 'skill' ? personal ? '个人 Skill' : ' Skill' : personal ? '个人记忆' : '记忆';
  if (change.operation === 'archive') return `已归档${kind}`;
  if (change.operation === 'restore') return `已恢复${kind}`;
  return `${change.revision === 1 ? '已创建' : '已更新'}${kind}`;
}

const changeColors = {
  added: { text: '新增', color: 'var(--success)' },
  removed: { text: '删除', color: 'var(--error)' },
  modified: { text: '修改', color: 'var(--warning)' },
};

function MarkedText({ content, marks }: { content: string; marks: KnowledgeMark[] }) {
  const parts = marks.map(({ start, end, kind }, index) => {
    const plain = content.slice(marks[index - 1]?.end ?? 0, start);
    const style = { color: changeColors[kind].color };
    return <span key={index}>{plain}{kind === 'removed'
      ? <span role="img" aria-label="此处有删除" title="此处有删除" data-change={kind}
          className="mx-0.5 select-none font-semibold before:content-['−']" style={style} />
      : <span data-change={kind} title={changeColors[kind].text} style={style}>{content.slice(start, end)}</span>}</span>;
  });
  return <>{parts}{content.slice(marks.at(-1)?.end ?? 0)}</>;
}

function ChangedKeywords({ keywords, marks }: { keywords: string[]; marks: KnowledgeMark[] }) {
  const starts = [0];
  for (const keyword of keywords) starts.push(starts.at(-1)! + keyword.length + 1);
  const content = keywords.join('、');
  const textMarks = marks.map(mark => ({ ...mark, start: Math.min(starts[mark.start], content.length),
    end: mark.kind === 'removed' ? Math.min(starts[mark.end], content.length) : starts[mark.end] - 1 }));
  return <p className="mb-2 text-xs">关键词 <MarkedText content={content} marks={textMarks} /></p>;
}

function KnowledgeContentDialog({ tabId, change, projectId, projectPath, onClose }: {
  tabId: string; change: TabKnowledgeChange; projectId?: string | null; projectPath?: string; onClose: () => void;
}) {
  const update = useQuery({ queryKey: ['tab-knowledge-change', tabId, change.scope, change.kind, change.id, change.revision],
    queryFn: () => knowledgeApi.tabChange(tabId, change) });
  const data = update.isFetching ? undefined : update.data;
  if (change.kind === 'skill' && data?.is_current) {
    const marks = data.marks;
    return <SkillPackagePreview
      endpoint={knowledgeApi.tabChangeFiles(tabId, change)} download
      renderContent={(file, content) => file === 'SKILL.md' && content === data.after && marks
        ? <MarkedText content={content} marks={marks.body} /> : content}
      renderLayout={(children, path, toolbar) => <KnowledgeFileDialog toolbar={toolbar} title={change.title} path={path ?? data.body_path} onClose={onClose} wide>
        {marks && marks.keywords.length > 0 && <ChangedKeywords keywords={data.keywords ?? []} marks={marks.keywords} />}
        {children}
      </KnowledgeFileDialog>} />;
  }
  return <KnowledgeFileDialog title={change.title} path={change.kind === 'skill' ? data?.body_path : undefined} onClose={onClose}>
    {update.isFetching || update.isPending ? <p role="status" className="text-sm text-[var(--text-secondary)]">正在读取文件…</p>
      : update.isError ? <div className="flex items-center gap-2 text-xs" role="alert">
        <span>{update.error.message}</span><button type="button" className="underline" onClick={() => void update.refetch()}>重试</button>
      </div> : !data?.is_current ? <div className="space-y-2 text-sm">
        <p className="text-[var(--text-secondary)]">这次保存的正文已被后续更新覆盖。</p>
        <p className="conversation-text">{data?.reason}</p>
      </div> : <section aria-label="正文">
        {data.after != null && <KnowledgeMarkdown content={data.after} projectId={projectId} projectPath={projectPath} />}
      </section>}
  </KnowledgeFileDialog>;
}

export function SessionKnowledgeCards({ dismissals, tabId, changes, projectId, projectPath }: {
  dismissals?: PhoneCardDismissals; tabId: string; changes: TabKnowledgeChange[]; projectId?: string | null; projectPath?: string;
}) {
  const key = (change: TabKnowledgeChange) => JSON.stringify([tabId, change.scope, change.kind, change.id, change.revision, change.published_at]);
  const visible = dismissals ? changes.filter(change => !dismissals.hidden.has(key(change))) : changes;
  if (!visible.length) return null;
  return <section aria-label="知识更新" className="session-chat-knowledge-changes">
    {visible.map(change => <ConversationDialogCard key={key(change)}
      onDismiss={dismissals && (() => dismissals.dismiss(key(change)))} title={change.title}
      summary={{icon:<BookOpen size={14}/>,label:label(change),title:change.title}}
      renderDialog={onClose => <KnowledgeContentDialog tabId={tabId} change={change} projectId={projectId} projectPath={projectPath} onClose={onClose} />} />)}
  </section>;
}

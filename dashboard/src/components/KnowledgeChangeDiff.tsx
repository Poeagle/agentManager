import { useMemo, useState, type ReactNode } from 'react';
import { diffChars, diffLines } from 'diff';
import type { KnowledgeRevisionMetadata } from '../lib/shared-knowledge';

const colors = { added: 'var(--success)', removed: 'var(--error)', modified: 'var(--warning)' };

function ChangeLine({ type, label, text }: { type: keyof typeof colors; label: string; text: ReactNode }) {
  const color = colors[type];
  return <div data-change={type} className="flex items-start gap-2 border-s-2 px-2 py-1 text-xs"
    style={{ borderInlineStartColor: color, background: `color-mix(in srgb, ${color} 12%, transparent)` }}>
    <span className="shrink-0 font-medium">{label}</span>
    <code className="min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]">{text || '（空）'}</code>
  </div>;
}

function ValueChange({ before, after }: { before: string | null; after: string | null }) {
  if (before === after) return null;
  if (after === null) return <ChangeLine type="removed" label="− 删除" text={before} />;
  if (before === null) return <ChangeLine type="added" label="+ 新增" text={after} />;
  const parts = diffChars(before, after, { maxEditLength: 240 });
  const emphasize = (side: 'added' | 'removed', fallback: string) => parts?.map((part, index) => {
    if (part[side]) return <mark key={index} className="bg-[color-mix(in_srgb,var(--warning)_36%,transparent)] text-inherit">{part.value}</mark>;
    return !part.added && !part.removed ? part.value : null;
  }) ?? fallback;
  return <>
    <ChangeLine type="modified" label="~ 修改前" text={before ? emphasize('removed', before) : before} />
    <ChangeLine type="modified" label="~ 修改后" text={after ? emphasize('added', after) : after} />
  </>;
}

const withoutFinalNewline = (text: string) => text.replace(/\n$/, '');

function compareBody(before: string, after: string): BodyChange[] {
  // Keep large, completely rewritten Skills responsive.
  const chunks = diffLines(before, after, { maxEditLength: 1200, stripTrailingCr: true });
  if (!chunks) return [{ removed: withoutFinalNewline(before) }, { added: withoutFinalNewline(after) }];
  return chunks.flatMap<BodyChange>((chunk, index) => {
    if (!chunk.added && !chunk.removed) return [{ context: withoutFinalNewline(chunk.value) }];
    if (chunk.added && chunks[index - 1]?.removed) return [];
    const next = chunks[index + 1];
    if (!chunk.removed || !next?.added) {
      return [chunk.removed ? { removed: withoutFinalNewline(chunk.value) } : { added: withoutFinalNewline(chunk.value) }];
    }
    const beforeLines = withoutFinalNewline(chunk.value).split('\n');
    const afterLines = withoutFinalNewline(next.value).split('\n');
    const paired = Math.min(beforeLines.length, afterLines.length);
    const rows: BodyChange[] = [{ before: beforeLines.slice(0, paired).join('\n'), after: afterLines.slice(0, paired).join('\n') }];
    if (beforeLines.length > paired) rows.push({ removed: beforeLines.slice(paired).join('\n') });
    if (afterLines.length > paired) rows.push({ added: afterLines.slice(paired).join('\n') });
    return rows;
  });
}

type BodyChange = { context: string } | { before: string; after: string } | { added: string } | { removed: string };

export function KnowledgeChangeDiff({ before, after, beforeMetadata, afterMetadata, kind }: {
  before: string | null; after: string | null; kind: 'memory' | 'skill';
  beforeMetadata: KnowledgeRevisionMetadata | null; afterMetadata: KnowledgeRevisionMetadata | null;
}) {
  const [showContext, setShowContext] = useState(false);
  const rows = useMemo(() => compareBody(before ?? '', after ?? ''), [before, after]);
  const bodyChanged = rows.some(row => !('context' in row));
  const fields = [
    { label: '标题', before: beforeMetadata?.title ?? null, after: afterMetadata?.title ?? null },
    { label: '用途', before: beforeMetadata?.description ?? null, after: afterMetadata?.description ?? null },
    ...(kind === 'memory' ? [{ label: '新会话常用记忆', before: startupText(beforeMetadata), after: startupText(afterMetadata) }] : []),
  ].filter(field => field.before !== field.after);
  const oldKeywords = beforeMetadata?.keywords ?? [];
  const newKeywords = afterMetadata?.keywords ?? [];
  const removedKeywords = oldKeywords.filter(word => !newKeywords.includes(word));
  const addedKeywords = newKeywords.filter(word => !oldKeywords.includes(word));
  const keywordOrderChanged = !removedKeywords.length && !addedKeywords.length
    && (oldKeywords.length !== newKeywords.length || oldKeywords.some((word, index) => word !== newKeywords[index]));
  const keywordsChanged = removedKeywords.length > 0 || addedKeywords.length > 0 || keywordOrderChanged;

  return <div className="space-y-3">
    {(fields.length > 0 || keywordsChanged) && <section aria-label="条目信息差异" className="space-y-2">
      {fields.map(field => <div key={field.label}>
        <h4 className="mb-1 text-xs font-semibold">{field.label}</h4>
        <ValueChange before={field.before} after={field.after} />
      </div>)}
      {keywordsChanged && <div>
        <h4 className="mb-1 text-xs font-semibold">关键词</h4>
        {!!removedKeywords.length && <ChangeLine type="removed" label="− 删除" text={removedKeywords.join('、')} />}
        {!!addedKeywords.length && <ChangeLine type="added" label="+ 新增" text={addedKeywords.join('、')} />}
        {keywordOrderChanged && <ValueChange before={oldKeywords.join('、')} after={newKeywords.join('、')} />}
      </div>}
    </section>}
    <section aria-label="正文差异">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-xs font-semibold">正文差异</h4>
        {rows.some(row => 'context' in row && row.context) && <button type="button"
          className="rounded border border-[var(--border)] px-2 py-1 text-xs hover:bg-[var(--bg-tertiary)]"
          aria-expanded={showContext} onClick={() => setShowContext(value => !value)}>
          {showContext ? '隐藏上下文' : '显示上下文'}
        </button>}
      </div>
      {!bodyChanged && <p className="text-xs text-[var(--text-secondary)]">正文无变化。</p>}
      {(bodyChanged || showContext) && <div className="overflow-hidden rounded border border-[var(--border)]">
        {rows.map((row, index) => {
          if ('context' in row) return showContext && <pre key={index}
            className="whitespace-pre-wrap px-2 py-1 text-xs [overflow-wrap:anywhere]">{row.context}</pre>;
          if ('added' in row) return <ChangeLine key={index} type="added" label="+ 新增" text={row.added} />;
          if ('removed' in row) return <ChangeLine key={index} type="removed" label="− 删除" text={row.removed} />;
          return <ValueChange key={index} before={row.before} after={row.after} />;
        })}
      </div>}
    </section>
  </div>;
}

function startupText(metadata: KnowledgeRevisionMetadata | null) {
  return metadata ? (metadata.startup ? '是' : '否') : null;
}

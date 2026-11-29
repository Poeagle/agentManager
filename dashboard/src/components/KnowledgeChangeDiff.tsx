import { useMemo } from 'react';
import { diffArrays, diffChars, diffLines } from 'diff';
import type { KnowledgeRevisionMetadata } from '../lib/shared-knowledge';

const statuses = {
  added: { color: '--success', label: '新增' },
  removed: { color: '--error', label: '删除' },
  modified: { color: '--warning', label: '修改' },
} as const;

function changeColor(kind: keyof typeof statuses) {
  return `color-mix(in srgb, var(${statuses[kind].color}) 68%, var(--text-primary))`;
}

type Delta<T> = { value: T; added: boolean; removed: boolean };
type Shown<T> = { kind: 'unchanged' | 'added' | 'modified'; value: T } | { kind: 'removed' };

function showCurrent<T>(deltas: Delta<T>[], replacements: (previous: T, current: T) => Shown<T>[]): Shown<T>[] {
  return deltas.flatMap<Shown<T>>((delta, index) => {
    if (delta.removed) {
      const next = deltas[index + 1];
      return next?.added ? replacements(delta.value, next.value) : [{ kind: 'removed' }];
    }
    if (delta.added) return deltas[index - 1]?.removed ? [] : [{ kind: 'added', value: delta.value }];
    return [{ kind: 'unchanged', value: delta.value }];
  });
}

function showReplacement<T>(_previous: T, value: T): Shown<T>[] {
  return [{ kind: 'modified', value }];
}

function showText(previous: string, current: string): Shown<string>[] {
  if (!previous) return current ? [{ kind: 'added', value: current }] : [];
  if (!current) return [{ kind: 'removed' }];
  const deltas = diffChars(previous, current, { maxEditLength: 240 });
  return deltas ? showCurrent(deltas, showReplacement) : showReplacement(previous, current);
}

function showBody(previous: string, current: string): Shown<string>[] {
  if (!previous || !current) return showText(previous, current);
  // Compare lines first so unchanged paragraphs stay intact and large Skills remain responsive.
  const deltas = diffLines(previous, current, { maxEditLength: 1200 });
  return deltas ? showCurrent(deltas, showText) : showReplacement(previous, current);
}

function showKeywords(previous: string[], current: string[]): Shown<string>[] {
  let first = true;
  return showCurrent(diffArrays(previous, current), showReplacement).flatMap<Shown<string>>(part => {
    if (part.kind === 'removed') return [part];
    if (part.value.length === 0) return [];
    const separator: Shown<string>[] = first ? [] : [{ kind: 'unchanged', value: '、' }];
    first = false;
    return [...separator, { kind: part.kind, value: part.value.join('、') }];
  });
}

function DocumentText({ parts }: { parts: Shown<string>[] }) {
  return <>{parts.map((part, index) => {
    if (part.kind === 'unchanged') return part.value;
    if (part.kind === 'removed') {
      return <span key={index} role="img" aria-label="此处有删除" title="此处有删除"
        data-change="removed" className="mx-0.5 select-none font-semibold before:content-['−']"
        style={{ color: changeColor('removed') }} />;
    }
    return <span key={index} data-change={part.kind} title={statuses[part.kind].label}
      style={{ color: changeColor(part.kind) }}>{part.value}</span>;
  })}</>;
}

function startupText(metadata: KnowledgeRevisionMetadata | null) {
  return metadata ? (metadata.startup ? '是' : '否') : undefined;
}

export function KnowledgeChangeDiff({ before, after, beforeMetadata, afterMetadata, kind }: {
  before: string | null; after: string | null; kind: 'memory' | 'skill';
  beforeMetadata: KnowledgeRevisionMetadata | null; afterMetadata: KnowledgeRevisionMetadata | null;
}) {
  const body = useMemo(() => showBody(before ?? '', after ?? ''), [before, after]);
  const fields = [
    { label: '标题', before: beforeMetadata?.title, after: afterMetadata?.title },
    { label: '用途', before: beforeMetadata?.description, after: afterMetadata?.description },
    ...(kind === 'memory' ? [{ label: '新会话常用记忆', before: startupText(beforeMetadata), after: startupText(afterMetadata) }] : []),
  ].filter(field => field.before !== undefined || field.after !== undefined);
  const keywords = showKeywords(beforeMetadata?.keywords ?? [], afterMetadata?.keywords ?? []);

  return <div className="space-y-3">
    <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
      <h4 className="text-sm font-semibold">更新后</h4>
      <div aria-label="变更颜色" className="flex gap-3 text-xs">
        {Object.entries(statuses).map(([status, { label }]) =>
          <span key={status} style={{ color: changeColor(status as keyof typeof statuses) }}>{label}</span>)}
      </div>
    </div>
    {(fields.length > 0 || keywords.length > 0) && <section aria-label="条目信息">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs [overflow-wrap:anywhere]">
        {fields.map(field => <div key={field.label} className="contents">
          <dt className="text-[var(--text-secondary)]">{field.label}</dt>
          <dd className="whitespace-pre-wrap"><DocumentText parts={showText(field.before ?? '', field.after ?? '')} /></dd>
        </div>)}
        {keywords.length > 0 && <div className="contents">
          <dt className="text-[var(--text-secondary)]">关键词</dt>
          <dd><DocumentText parts={keywords} /></dd>
        </div>}
      </dl>
    </section>}
    <section aria-label="正文">
      <pre className="min-w-0 whitespace-pre-wrap rounded border border-[var(--border)] p-2 text-xs leading-relaxed [overflow-wrap:anywhere]">
        <DocumentText parts={body} />
      </pre>
    </section>
  </div>;
}

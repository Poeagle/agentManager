export function KnowledgeFilePath({ path, compact }: { path: string; compact?: boolean }) {
  const layout = compact ? 'block truncate text-left [direction:rtl]' : 'ml-auto text-right [overflow-wrap:anywhere]';
  return <code aria-label="文件路径" title={path}
    className={`min-w-0 max-w-full text-xs text-[var(--text-secondary)] ${layout}`}>
    {compact ? <bdi dir="ltr">{path}</bdi> : path}
  </code>;
}

export function KnowledgeFilePath({ path }: { path: string }) {
  return <code aria-label="文件路径" title={path}
    className="ml-auto min-w-0 max-w-full text-right text-xs text-[var(--text-secondary)] [overflow-wrap:anywhere]">
    {path}
  </code>;
}

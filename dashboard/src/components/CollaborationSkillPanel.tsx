import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FileText, FolderOpen } from 'lucide-react';
import { fetchJSON } from '../lib/api';
import { KnowledgeFilePath } from './KnowledgeFilePath';
import { MarkdownFileView } from './MarkdownFileView';

interface SkillFile { name: string; path: string; children?: SkillFile[] }

function buildTree(files: string[]): SkillFile[] {
  const root: SkillFile[] = [];
  for (const file of files) {
    let nodes = root;
    let path = '';
    const segments = file.split('/');
    for (const [index, name] of segments.entries()) {
      path += (path ? '/' : '') + name;
      let entry = nodes.find(node => node.name === name);
      if (!entry) {
        entry = { name, path, children: index < segments.length - 1 ? [] : undefined };
        nodes.push(entry);
      }
      if (entry.children) nodes = entry.children;
    }
  }
  return root;
}

function FileTree({ nodes, selected, onSelect }: { nodes: SkillFile[]; selected: string; onSelect: (file: string) => void }) {
  return <ul className="space-y-0.5 pl-3">
    {nodes.map(node => <li key={node.path}>
      {node.children ? <details open>
        <summary className="cursor-pointer rounded px-1 py-0.5"><FolderOpen className="mx-1 inline h-3.5 w-3.5" aria-hidden="true" />{node.name}/</summary>
        <FileTree nodes={node.children} selected={selected} onSelect={onSelect} />
      </details> : <button type="button" onClick={() => onSelect(node.path)} aria-current={selected === node.path ? 'page' : undefined}
        className="flex w-full min-w-0 items-center gap-1.5 rounded px-1.5 py-0.5 text-left [overflow-wrap:anywhere]"
        style={selected === node.path ? { background: 'var(--ops-primary-soft)', color: 'var(--accent)' } : undefined}>
        <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />{node.name}
      </button>}
    </li>)}
  </ul>;
}

function linkedFile(current: string, href: string | undefined) {
  if (!href || /^[\w+.-]+:|^[/#]/.test(href)) return undefined;
  const parts = current.split('/').slice(0, -1);
  for (const part of href.split('#')[0].split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return parts.join('/');
}

export function CollaborationSkillPanel() {
  return <SkillPackagePreview endpoint="/integrations/agent-docs" />;
}

export function SkillPackagePreview({ endpoint, ownerKey, download, renderLayout, renderContent }: {
  endpoint: string; ownerKey?: string; download?: boolean;
  renderLayout?: (content: ReactNode, filePath?: string) => ReactNode;
  renderContent?: (file: string, content: string) => ReactNode;
}) {
  const [selection, setSelection] = useState({ file: 'SKILL.md', openCount: 0 });
  const { file, openCount } = selection;
  const contentPane = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (contentPane.current) contentPane.current.scrollTop = 0;
  }, [openCount]);
  const select = (path: string) => setSelection(current => ({ file: path, openCount: current.openCount + 1 }));
  const fileEndpoint = `${endpoint}${endpoint.includes('?') ? '&' : '?'}file=${encodeURIComponent(file)}`;
  const granted = new URLSearchParams(endpoint.split('?')[1]).has('owner_id');
  const manifest = useQuery({
    queryKey: ['skill-package', ownerKey, endpoint, 'files'],
    queryFn: ({ signal }) => fetchJSON<{ root: string; files: string[] }>(endpoint, { signal }),
    retry: granted ? false : undefined,
  });
  const document = useQuery({
    queryKey: ['skill-package', ownerKey, endpoint, 'file', file],
    queryFn: ({ signal }) => fetchJSON<{ content: string | null; file_path?: string }>(fileEndpoint, { signal }),
    enabled: manifest.data?.files.includes(file) === true,
    retry: granted ? false : undefined,
  });
  const markdown = /\.(?:md|mdx|markdown)$/i.test(file);
  const failure = manifest.isError ? manifest : document.isError ? document : null;

  const gridSize = renderLayout ? 'md:max-h-[calc(100dvh-8rem)]' : 'min-h-0 flex-1 max-md:grid-rows-[auto_minmax(0,1fr)]';
  const contentScroll = renderLayout ? 'md:overflow-y-auto md:overscroll-contain' : 'overflow-y-auto overscroll-contain';
  const panel = <div className={renderLayout ? 'min-w-0 text-sm' : 'page-content flex h-full min-w-0 flex-col'}>
    {manifest.isPending && <p role="status">正在加载文件目录…</p>}
    {failure && <div role="alert" className="mb-2 flex flex-wrap items-center gap-2">
      <span>加载失败。{failure.error?.message}</span>
      <button type="button" className="underline" onClick={() => { void failure.refetch(); }}>重试</button>
    </div>}
    {manifest.data && !(granted && manifest.isError) && <div className={`grid min-w-0 gap-3 md:grid-cols-[minmax(10rem,15rem)_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)] ${gridSize}`}>
      <nav aria-label={`${manifest.data.root} 文件目录`} className="min-h-0 min-w-0 max-h-[35dvh] self-start overflow-y-auto overscroll-contain rounded border p-2 md:max-h-full" style={{ borderColor: 'var(--border)' }}>
        <details open>
          <summary className="cursor-pointer font-semibold"><FolderOpen className="mx-1 inline h-4 w-4" aria-hidden="true" />{manifest.data.root}/</summary>
          <FileTree nodes={buildTree(manifest.data.files)} selected={file} onSelect={select} />
        </details>
      </nav>
      <section ref={contentPane} className={`min-h-0 min-w-0 ${contentScroll}`} tabIndex={0} aria-label="文件内容">
        {!renderLayout && <KnowledgeFilePath path={document.data?.file_path ?? `${manifest.data.root}/${file}`} />}
        {document.isLoading && <p role="status">正在加载文件…</p>}
        {document.data && !(granted && document.isError) && (document.data.content === null
          ? <p className="text-sm">此文件可下载后查看。 {download && <a className="underline" href={`/api${fileEndpoint}&download=1`}>下载文件</a>}</p>
          : markdown
          ? <MarkdownFileView key={openCount} content={document.data.content}
            previewContent={document.data.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')}
            sourceContent={renderContent?.(file, document.data.content)}
            components={{
              ...(!download ? { img: 'img' as const } : {}),
              a: ({ href, children }) => {
                const target = linkedFile(file, href);
                return target && manifest.data.files.includes(target)
                  ? <button type="button" className="inline text-left underline" style={{ color: 'var(--accent)' }} onClick={() => select(target)}>{children}</button>
                  : <a href={href}>{children}</a>;
              },
            }} />
          : <pre className={renderLayout ? 'source-code m-0 whitespace-pre-wrap [overflow-wrap:anywhere]' : 'source-code max-w-full overflow-x-auto rounded bg-[var(--bg-secondary)] px-3 py-2'}><code>{renderContent?.(file, document.data.content) ?? document.data.content}</code></pre>)}
      </section>
    </div>}
  </div>;
  return renderLayout ? renderLayout(panel, document.data?.file_path) : panel;
}

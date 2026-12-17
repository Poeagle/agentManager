import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FileText, FolderOpen } from 'lucide-react';
import { fetchJSON } from '../lib/api';
import { followDocumentLink, scrollDocumentFragment } from '../lib/document-links';
import { KnowledgeFilePath } from './KnowledgeFilePath';
import { PlainCodeBlock } from './MarkdownContent';
import { MarkdownFileView } from './MarkdownFileView';
import './SkillPackagePreview.css';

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
        className="flex min-h-[32px] w-full min-w-0 items-center gap-1.5 rounded p-[4px_6px] text-left [overflow-wrap:anywhere]"
        style={selected === node.path ? { background: 'var(--ops-primary-soft, color-mix(in srgb, var(--accent) 10%, transparent))', color: 'var(--accent)' } : undefined}>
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
  renderLayout?: (content: ReactNode, filePath: string | undefined, toolbar: ReactNode) => ReactNode;
  renderContent?: (file: string, content: string) => ReactNode;
}) {
  const [selection, setSelection] = useState<{ file: string; openCount: number; fragment?: string }>({ file: 'SKILL.md', openCount: 0 });
  const { file, openCount, fragment } = selection;
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
  const contentPane = useRef<HTMLElement>(null);
  const select = (path: string, fragment?: string) =>
    setSelection(current => ({ file: path, openCount: current.openCount + 1, fragment }));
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
  const loaded = !!document.data;
  useLayoutEffect(() => {
    const pane = contentPane.current;
    if (!pane) return;
    pane.scrollTop = 0;
    if (loaded && fragment) scrollDocumentFragment(pane, fragment);
  }, [openCount, loaded, fragment]);
  const markdown = /\.(?:md|mdx|markdown)$/i.test(file);
  const filePath = !renderLayout && manifest.data && (
    <KnowledgeFilePath compact path={document.data?.file_path ?? `${manifest.data.root}/${file}`} />
  );
  const failure = manifest.isError ? manifest : document.isError ? document : null;

  const panel = <div className={renderLayout ? 'flex min-h-0 min-w-0 flex-1 flex-col text-sm' : 'page-content flex h-full min-w-0 flex-col'}>
    {manifest.isPending && <p role="status">正在加载文件目录…</p>}
    {failure && <div role="alert" className="mb-2 flex flex-wrap items-center gap-2">
      <span>加载失败。{failure.error?.message}</span>
      <button type="button" className="underline" onClick={() => { void failure.refetch(); }}>重试</button>
    </div>}
    {manifest.data && !(granted && manifest.isError) && <div className="grid min-h-0 min-w-0 flex-1 gap-4 max-md:grid-rows-[auto_minmax(0,1fr)] md:grid-cols-[minmax(10rem,15rem)_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)]">
      <nav aria-label={`${manifest.data.root} 文件目录`} className="min-h-0 min-w-0 max-h-[30dvh] overflow-y-auto overscroll-contain rounded-md border bg-[var(--bg-secondary)] p-2 md:max-h-full" style={{ borderColor: 'var(--border)' }}>
        <details open>
          <summary className="cursor-pointer font-semibold"><FolderOpen className="mx-1 inline h-4 w-4" aria-hidden="true" />{manifest.data.root}/</summary>
          <FileTree nodes={buildTree(manifest.data.files)} selected={file} onSelect={select} />
        </details>
      </nav>
      <section ref={contentPane} className="skill-package-file min-h-0 min-w-0 overflow-y-auto overscroll-contain" tabIndex={0} aria-label="文件内容">
        {(!markdown || document.data?.content == null) && filePath}
        {document.isLoading && <p role="status">正在加载文件…</p>}
        {document.data && !(granted && document.isError) && (document.data.content === null
          ? <p className="text-sm">此文件可下载后查看。 {download && <a className="underline" href={`/api${fileEndpoint}&download=1`}>下载文件</a>}</p>
          : markdown
          ? <MarkdownFileView key={openCount} toolbarHost={renderLayout ? toolbarHost : undefined} filePath={filePath} content={document.data.content}
            previewContent={document.data.content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')}
            sourceContent={renderContent?.(file, document.data.content)}
            components={{
              ...(!download ? { img: 'img' as const } : {}),
              a: ({ href, children }) => {
                const target = linkedFile(file, href);
                if (!href) return <>{children}</>;
                if (!href.startsWith('#') && !(target && manifest.data.files.includes(target))) {
                  return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
                }
                return <a href={href} onClick={event => {
                  event.preventDefault();
                  if (contentPane.current) followDocumentLink(href, contentPane.current, () => target ?? null, select);
                }}>{children}</a>;
              },
            }} />
          : <PlainCodeBlock key={openCount} source={document.data.content} language={file.split('.').at(-1) || 'text'}>
              {renderContent?.(file, document.data.content)}
            </PlainCodeBlock>)}
      </section>
    </div>}
  </div>;
  return renderLayout ? renderLayout(panel, document.data?.file_path,
    <div ref={setToolbarHost} className="flex shrink-0 text-sm empty:hidden [&>button]:min-h-8" />) : panel;
}

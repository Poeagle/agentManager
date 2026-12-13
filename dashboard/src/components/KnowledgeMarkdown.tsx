import {useMemo, useState} from 'react';
import type {Components} from 'react-markdown';
import {followDocumentLink, resolveDocumentPath} from '../lib/document-links';
import {ConversationFilePreview, type ConversationPreviewFile} from './ConversationFilePreview';
import {MarkdownFilePreview, MarkdownFileView} from './MarkdownFileView';

export function KnowledgeMarkdown({content, projectId, projectPath, showSource}: {
  content: string; projectId?: string | null; projectPath?: string; showSource?: boolean;
}) {
  const [file, setFile] = useState<ConversationPreviewFile | null>(null);
  const components = useMemo<Components>(() => ({
    a: ({href, children, title}) => {
      if (!href) return <>{children}</>;
      if (/^(https?:|mailto:|tel:|\/\/)/i.test(href)) {
        return <a href={href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>;
      }
      const root = projectId ? projectPath : undefined;
      const path = root ? resolveDocumentPath(href, root) : null;
      if (!path && !href.startsWith('#')) return <>{children}</>;
      return <a href={href} title={title} onClick={event => {
        event.preventDefault();
        const markdown = event.currentTarget.closest<HTMLElement>('.markdown-preview');
        if (!markdown) return;
        followDocumentLink(href, markdown, () => path, (resolved, fragment) => {
          if (root && projectId) {
            setFile({path: resolved, fragment, rootPath: root, projectId, name: resolved.split('/').pop() || resolved});
          }
        });
      }}>{children}</a>;
    },
  }), [projectId, projectPath]);

  return <>
    {showSource
      ? <MarkdownFileView content={content} components={components} />
      : <MarkdownFilePreview content={content} components={components} />}
    {file && <ConversationFilePreview file={file} onClose={() => setFile(null)} />}
  </>;
}

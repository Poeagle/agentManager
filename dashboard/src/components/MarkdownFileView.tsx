import { useState, type ReactNode } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { MarkdownTable } from './AiReply';

const fileComponents: Components = {
  table: ({ children }) => <MarkdownTable>{children}</MarkdownTable>,
  img: ({ alt }) => <span>{alt}</span>,
};

export function MarkdownFilePreview({ content, components }: { content: string; components?: Components }) {
  return <article className="markdown-preview min-w-0 max-w-4xl break-words [&_pre]:max-w-full [&_pre]:overflow-x-auto">
    <ReactMarkdown skipHtml remarkPlugins={[remarkGfm]} components={{ ...fileComponents, ...components }}>
      {content}
    </ReactMarkdown>
  </article>;
}

export function MarkdownFileView({ content, previewContent = content, sourceContent = content, components }: {
  content: string;
  previewContent?: string;
  sourceContent?: ReactNode;
  components?: Components;
}) {
  const [source, setSource] = useState(false);
  return <>
    <div className="mb-2 flex border-b pb-2" style={{ borderColor: 'var(--border)' }}>
      <button type="button" onClick={() => setSource(value => !value)}
        className="rounded border px-2" style={{ borderColor: 'var(--border)' }}>
        {source ? '返回预览' : '查看源码'}
      </button>
    </div>
    {source
      ? <pre className="source-code m-0 max-w-full overflow-x-auto whitespace-pre-wrap [overflow-wrap:anywhere]"><code>{sourceContent}</code></pre>
      : <MarkdownFilePreview content={previewContent} components={components} />}
  </>;
}

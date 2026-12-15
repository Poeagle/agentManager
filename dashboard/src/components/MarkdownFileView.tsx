import { useState, type ReactNode } from 'react';
import type { Components } from 'react-markdown';
import { MarkdownDocument, PlainCodeBlock } from './MarkdownContent';

const fileComponents: Components = { img: ({ alt }) => <span>{alt}</span> };

export function MarkdownFilePreview({ content, components }: { content: string; components?: Components }) {
  return <MarkdownDocument content={content} components={{ ...fileComponents, ...components }} />;
}

export function MarkdownFileView({ filePath, content, previewContent = content, sourceContent, components }: {
  content: string;
  filePath?: ReactNode;
  previewContent?: string;
  sourceContent?: ReactNode;
  components?: Components;
}) {
  const [source, setSource] = useState(false);
  return <>
    <div className="mb-2 flex shrink-0 items-center justify-between gap-2 border-b pb-2" style={{ borderColor: 'var(--border)' }}>
      {filePath}
      <button type="button" onClick={() => setSource(value => !value)}
        className="shrink-0 whitespace-nowrap rounded border px-2" style={{ borderColor: 'var(--border)' }}>
        {source ? '返回预览' : '查看源码'}
      </button>
    </div>
    {source
      ? <PlainCodeBlock source={content} language="md">{sourceContent}</PlainCodeBlock>
      : <MarkdownFilePreview content={previewContent} components={components} />}
  </>;
}

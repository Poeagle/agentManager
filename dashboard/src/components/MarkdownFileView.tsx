import { useState, type ReactNode } from 'react';
import type { Components } from 'react-markdown';
import { MarkdownDocument, PlainCodeBlock } from './MarkdownContent';

const fileComponents: Components = { img: ({ alt }) => <span>{alt}</span> };

export function MarkdownFilePreview({ content, components }: { content: string; components?: Components }) {
  return <MarkdownDocument content={content} components={{ ...fileComponents, ...components }} />;
}

export function MarkdownFileView({ content, previewContent = content, sourceContent, components }: {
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
      ? <PlainCodeBlock source={content} language="md">{sourceContent}</PlainCodeBlock>
      : <MarkdownFilePreview content={previewContent} components={components} />}
  </>;
}

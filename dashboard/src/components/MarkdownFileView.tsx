import { useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { Components } from 'react-markdown';
import { MarkdownDocument, PlainCodeBlock } from './MarkdownContent';

const fileComponents: Components = { img: ({ alt }) => <span>{alt}</span> };

export function MarkdownFilePreview({ content, components }: { content: string; components?: Components }) {
  return <MarkdownDocument content={content} components={{ ...fileComponents, ...components }} />;
}

export function MarkdownFileView({ toolbarHost, filePath, content, previewContent = content, sourceContent, components }: {
  content: string;
  filePath?: ReactNode;
  toolbarHost?: HTMLElement | null;
  previewContent?: string;
  sourceContent?: ReactNode;
  components?: Components;
}) {
  const [source, setSource] = useState(false);
  const toggle = <button type="button" onClick={() => setSource(value => !value)}
    className="shrink-0 whitespace-nowrap rounded border border-[var(--border)] px-2 hover:bg-[var(--bg-secondary)]">
    {source ? '返回预览' : '查看源码'}
  </button>;
  return <>
    {toolbarHost === undefined
      ? <div className="mb-2 flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] pb-2">
          {filePath}
          {toggle}
        </div>
      : toolbarHost && createPortal(toggle, toolbarHost)}
    {source
      ? <PlainCodeBlock source={content} language="md">{sourceContent}</PlainCodeBlock>
      : <MarkdownFilePreview content={previewContent} components={components} />}
  </>;
}

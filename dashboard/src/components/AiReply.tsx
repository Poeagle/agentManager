import {MarkdownDiagramPre} from './MermaidDiagram';
import { Children, cloneElement, isValidElement, memo, useState, type ReactNode } from 'react';
import { documentLineTargetClass } from '../lib/document-line';
import { TablePagination, tablePageRows, useTablePagination } from './table/TablePagination';
import ReactMarkdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

export function ScrollableTable({children,className='my-3 max-w-full overflow-x-auto rounded-md'}:{children:ReactNode;className?:string}) {
  return <div role="region" aria-label="横向滚动表格" tabIndex={0} className={className}>
    <table style={{width:'max-content',minWidth:'100%',margin:0}}>{children}</table>
  </div>;
}

export function MarkdownTable({children}:{children:ReactNode}) {
  const sections = Children.toArray(children);
  const body = sections.find(section=>isValidElement<{children?:ReactNode}>(section)&&section.type==='tbody');
  const rows = isValidElement<{children?:ReactNode}>(body) ? Children.toArray(body.props.children).filter(isValidElement) : [];
  const pagination = useTablePagination(rows.length);
  const targetRow = rows.findIndex(row=>isValidElement<{className?:string}>(row)&&row.props.className?.split(' ').includes(documentLineTargetClass));
  const [lastTarget,setLastTarget] = useState(targetRow);
  if (lastTarget!==targetRow) {
    setLastTarget(targetRow);
    if (targetRow>=0 && pagination.pageSize!=='all') pagination.setPage(Math.floor(targetRow/pagination.pageSize));
  }
  const paged = isValidElement<{children?:ReactNode}>(body)&&pagination.pageSize!=='all'
    ? sections.map(section=>section===body?cloneElement(body,{},tablePageRows(rows,pagination)):section)
    : children;
  return <>
    <ScrollableTable>{paged}</ScrollableTable>
    {rows.length>0&&<TablePagination label="表格" pagination={pagination}/>}
  </>;
}

const components: Components = {
  pre:MarkdownDiagramPre,
  table: ({ children }) => <ScrollableTable>{children}</ScrollableTable>,
  a: ({ href, children, title }) => <a href={href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>,
};

// Unchanged replies should not be parsed again for each streamed text update.
export const AiReply = memo(function AiReply({content}: {content: string}) {
  return <div className="markdown-preview min-w-0 max-w-full break-words [&>:first-child]:mt-0 [&>:last-child]:mb-0 [&_pre]:max-w-full [&_pre_code]:whitespace-pre [&_th]:whitespace-nowrap">
    <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} skipHtml>{content}</ReactMarkdown>
  </div>;
});

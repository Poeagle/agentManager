import {Children, createContext, isValidElement, lazy, memo, Suspense, useContext, useEffect, useMemo, useState, type ReactNode} from 'react';
import ReactMarkdown, {type Components, type Options} from 'react-markdown';
import remarkGfm from 'remark-gfm';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import {conversationMath} from '../lib/conversation-math';
import {Check, Copy, Download, Maximize2, WrapText} from 'lucide-react';
import {conversationProse} from '../lib/conversation-prose';
import {copyConversationText} from '../lib/conversation-clipboard';
import {conversationSvgImage, startsWithSvg} from '../lib/conversation-svg';
import {isMermaidCode} from '../lib/mermaid-render';
import {ImagePreview, useConversationImagePreview, useConversationPreviewActive} from './ConversationImagePreview';
import {MermaidDiagram} from './MermaidDiagram';
import {HighlightedCode} from './HighlightedCode';
import {Dialog} from './Dialog';
import './SessionConversation.css';

export const Streaming = createContext(false);

export function isRawDocument(content: string) {
  return startsWithSvg(content) || htmlDocumentStart.test(content);
}

export function ScrollableTable({children, columns}: {children: ReactNode; columns?: string[]}) {
  return <div role="region" aria-label="横向滚动表格" tabIndex={0} className="conversation-table-scroll">
    <table style={{width:'max-content',minWidth:'100%',margin:0}}>
      {columns ? <>
        <thead><tr>{columns.map(key => <th key={key} scope="col">{key}</th>)}</tr></thead>
        <tbody>{children}</tbody>
      </> : children}
    </table>
  </div>;
}

function MarkdownPreviewImage({src,alt,title}:{src:string;alt?:string;title?:string}) {
  const preview=useConversationImagePreview();
  const active=useConversationPreviewActive();
  const [expanded,setExpanded]=useState(false);
  const name=alt||'文档图片';
  useEffect(()=>{if(!active)setExpanded(false);},[active]);

  function open(target:HTMLImageElement) {
    if(target.closest('a'))return;
    if(preview)preview({src,name},target);
    else setExpanded(true);
  }

  return <>
    <img src={src} alt={alt} title={title||'点击放大图片'} tabIndex={0} loading="lazy" className="cursor-zoom-in"
      onClick={event=>open(event.currentTarget)} onKeyDown={event=>{
        if((event.key==='Enter'||event.key===' ')&&!event.currentTarget.closest('a')) {
          event.preventDefault();
          open(event.currentTarget);
        }
      }}/>
    {expanded&&active&&<ImagePreview image={{src,name}} onClose={()=>setExpanded(false)}/>}
  </>;
}

const commonComponents: Components = {
  span: ({node, children, className, ...props}) => {
    if (className !== 'conversation-math' || typeof children !== 'string') {
      return <span {...props} className={className}>{children}</span>;
    }
    const displayMode = children.startsWith('\\[') || children.startsWith('$$');
    const width = !displayMode && children.startsWith('$') ? 1 : 2;
    const source = children.slice(width, -width).trim();
    if (!source) return children;
    try {
      const html = katex.renderToString(source, {displayMode, trust: false, maxSize: 20, maxExpand: 500});
      return <span className={className} dangerouslySetInnerHTML={{__html: html}}/>;
    } catch {
      return children;
    }
  },
  table: ({children}) => <ScrollableTable>{children}</ScrollableTable>,
  img: ({src,alt,title}) => typeof src==='string'&&src ? <MarkdownPreviewImage src={src} alt={alt} title={title}/> : <span>{alt}</span>,
  pre: ({children, className}) => {
    const child = Children.toArray(children).find(element => isValidElement(element));
    if (!isValidElement<{children?: ReactNode; className?: string}>(child)) return <pre className={className}>{children}</pre>;
    // Remove only the newline inserted by the Markdown parser. File sources stay verbatim.
    const source = String(child.props.children ?? '').replace(/\n$/, '');
    const language = (child.props.className || '').replace(/^language-/, '').split(/\s/)[0];
    const block = <CodeBlock source={source} language={language}/>;
    return className ? <div className={className}>{block}</div> : block;
  },
  a: ({href, children, title}) => <a href={href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>,
};

// Only conversation segments opt into workspace path detection and attachment resolution.
export function MarkdownContent({children, components, remarkPlugins, ...options}: Options) {
  const streaming = useContext(Streaming);
  return <ReactMarkdown {...options} skipHtml remarkPlugins={[remarkGfm, [conversationMath, {streaming}], conversationProse, ...(remarkPlugins ?? [])]}
    components={{...commonComponents, ...components}}>{children}</ReactMarkdown>;
}

export const MarkdownDocument = memo(function MarkdownDocument({content, components, rehypePlugins, className = ''}: {
  content: string; className?: string; components?: Components; rehypePlugins?: Options['rehypePlugins'];
}) {
  return <div className={`markdown-preview conversation-markdown ${className}`}>
    {isRawDocument(content) ? <CodeBlock source={content} language=""/>
      : <MarkdownContent components={components} rehypePlugins={rehypePlugins}>{content}</MarkdownContent>}
  </div>;
});

const svgLanguages = new Set(['', 'svg', 'xml', 'html', 'text', 'txt', 'plaintext']);
const htmlLanguages = new Set(['', 'html', 'text', 'txt', 'plaintext']);
const htmlDocumentStart=/^\s*(?:<!doctype\s+html\s*>\s*)?<html(?=[\s>])/i;
const htmlDocumentEnd=/<\/html\s*>\s*$/i;
const ConversationHtmlPreview=lazy(()=>import('./ConversationHtmlPreview'));
export const CodeBlock=memo(function DiagramOrCode({source,language}:{source:string;language:string}){
  const streaming=useContext(Streaming);
  const codeLanguage=language.toLowerCase();
  if(isMermaidCode(source,language))return <MermaidDiagram source={source} streaming={streaming}/>;
  if(svgLanguages.has(codeLanguage)&&startsWithSvg(source))return <SvgCodeBlock source={source} language={language}/>;
  if(htmlLanguages.has(codeLanguage)&&htmlDocumentStart.test(source)&&htmlDocumentEnd.test(source)){
    const sourceView=<PlainCodeBlock source={source} language="html"/>;
    return <Suspense fallback={sourceView}><ConversationHtmlPreview source={source} sourceView={sourceView}/></Suspense>;
  }
  return <PlainCodeBlock source={source} language={language}/>;
});
function SvgCodeBlock({source,language}:{source:string;language:string}) {
  const image=useMemo(()=>conversationSvgImage(source),[source]);
  const preview=useConversationImagePreview();
  const [expanded,setExpanded]=useState(false);
  const [failed,setFailed]=useState<string>();
  const [showSource,setShowSource]=useState(false);
  if(!image||image.src===failed)return <PlainCodeBlock source={source} language={language}/>;
  return <figure className="conversation-svg-preview">
    <button type="button" className="conversation-inline-image" aria-label={`预览图片 ${image.name}`}
      data-chat-artifact="" data-chat-artifact-name={image.name} onClick={event=>preview ? preview(image,event.currentTarget) : setExpanded(true)}>
      <img src={image.src} alt={image.name} loading="lazy" onError={()=>setFailed(image.src)}/>
    </button>
    {expanded&&<ImagePreview image={image} onClose={()=>setExpanded(false)}/>}
    <details onToggle={event=>setShowSource(event.currentTarget.open)}>
      <summary>查看 SVG 源码</summary>
      {showSource&&<PlainCodeBlock source={source} language="svg"/>}
    </details>
  </figure>;
}
export const PlainCodeBlock=memo(function PlainCodeBlock({source:code,language,children}:{
  source:string;language:string;children?:ReactNode;
}) {
  const streaming=useContext(Streaming);const [wrap,setWrap]=useState(false);const [copied,setCopied]=useState(false);const [copyError,setCopyError]=useState(false);
  const [expanded,setExpanded]=useState(false);
  const [maximized,setMaximized]=useState(false);
  const active=useConversationPreviewActive();
  useEffect(()=>{if(!active)setExpanded(false);},[active]);
  useEffect(()=>{if(!copied)return;const timer=setTimeout(()=>setCopied(false),1800);return ()=>clearTimeout(timer);},[copied]);
  const actions=<>
    <button type="button" aria-label="代码自动换行" aria-pressed={wrap} title="代码自动换行" onClick={()=>setWrap(value=>!value)}><WrapText size={14}/></button>
    <button type="button" aria-label="下载代码" title="下载代码" onClick={()=>{
      const url=URL.createObjectURL(new Blob([code],{type:'text/plain;charset=utf-8'}));
      const link=document.createElement('a');
      link.href=url;
      link.download=`code.${/^[a-z\d]+$/i.test(language)?language:'txt'}`;
      link.click();
      setTimeout(()=>URL.revokeObjectURL(url),1000);
    }}><Download size={14}/></button>
    <button type="button" aria-label={copied?'代码已复制':'复制代码'} title={copyError?'复制失败，请手动选择代码':copied?'已复制':'复制代码'} onClick={()=>{
      void copyConversationText(code).then(()=>{setCopied(true);setCopyError(false);}).catch(()=>setCopyError(true));
    }}>{copied?<Check size={14}/>:<Copy size={14}/>}</button>
  </>;
  const content=<pre tabIndex={0} aria-label="代码内容" className={wrap?'conversation-code-wrap':undefined}>{children == null || typeof children === 'string'
    ? <HighlightedCode code={code} language={language} streaming={streaming}/>
    : <code>{children}</code>}</pre>;
  return <>
    <div className="conversation-code" data-language={language||'text'}>
      <div className="conversation-code-toolbar">
        <span>{language||'text'}</span>
        <div>{actions}
          <button type="button" aria-label="放大代码" title="放大代码" onClick={()=>{setMaximized(false);setExpanded(true);}}><Maximize2 size={14}/></button>
        </div>
      </div>
      {content}
    </div>
    {expanded&&active&&<Dialog dismissOnTap title={language?`代码预览 · ${language}`:'代码预览'} size="image" maxWidth="min(100%, 1400px)"
      onClose={()=>setExpanded(false)} actions={<div className="conversation-code-actions">{actions}</div>}
      maximized={maximized} onToggleMaximized={()=>setMaximized(value=>!value)}>
      <div className={`conversation-code conversation-code-expanded${maximized?' conversation-code-maximized':''}`}>{content}</div>
    </Dialog>}
  </>;
});

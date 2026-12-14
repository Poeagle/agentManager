import type {Element, Root, RootContent} from 'hast';
import {conversationFilePaths} from '../lib/conversation-file-paths';
import {copyConversationText} from '../lib/conversation-clipboard';
export {copyConversationText} from '../lib/conversation-clipboard';
import {MermaidDiagram,isMermaidCode} from './MermaidDiagram';
import {ConversationImagePreviewRoot,useConversationImagePreview,useConversationFilePreview,useConversationLocalFiles,useConversationPreviewActive} from './ConversationImagePreview';
import {Children,createContext,isValidElement,lazy,memo,Suspense,useContext,useEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import ReactMarkdown,{defaultUrlTransform,type Components} from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {Check,Copy,Download,Maximize2,WrapText} from 'lucide-react';
import {api} from '../lib/api';
import type {FileSourcePosition} from '../lib/document-links';
import {isWithinExplorerRoot,normalizeExplorerPath} from '../lib/explorer-path';
import {highlightConversationCode,type CodeToken} from '../lib/conversation-highlight';
import {ConversationMarkdownBlocks} from '../lib/conversation-markdown-blocks';
import {conversationCjkStrong} from '../lib/conversation-cjk-strong';
import {conversationSvgImage,startsWithSvg} from '../lib/conversation-svg';
import {ScrollableTable} from './AiReply';
import {Dialog} from './Dialog';
import {getConversationPathInfo} from './ConversationFilePreview';

const Streaming=createContext(false);
const InsideLink=createContext(false);
const SourceOffset=createContext(0);
const Trailing=createContext<{content:ReactNode;end:number;kind?:string}|null>(null);
const ImagePaths=createContext<{root?:string;projectId:string|null;generatedImages?:ReadonlyMap<string,string>}>({projectId:null});
const MarkdownSegment=memo(function MarkdownSegment({source,offset,components,footer,kind}:{source:string;offset:number;components:Components;footer?:ReactNode;kind?:string}) {
  const {root,generatedImages}=useContext(ImagePaths);
  const imagePreviews=useMemo(()=>planImagePreviews(root,generatedImages),[root,generatedImages]);
  const trailing=useMemo(()=>footer?{content:footer,end:source.trimEnd().length,kind}:null,[footer,source,kind]);
  return <SourceOffset.Provider value={offset}><Trailing.Provider value={trailing}><ReactMarkdown remarkPlugins={[remarkGfm,conversationCjkStrong,[conversationFilePaths,{relativeImages:!!root}]]} rehypePlugins={[imagePreviews]} components={components} urlTransform={url=>/^(?:file:|sandbox:\/)/i.test(url)||bareSourceReference.test(url)?url:defaultUrlTransform(url)} skipHtml>{source}</ReactMarkdown></Trailing.Provider></SourceOffset.Provider>;
});
const trailingKinds=new Set(['paragraph','list','blockquote']);
function FooterParagraph({children,node,className,...props}:any){
  const trailing=useContext(Trailing),show=!!trailing&&['paragraph','blockquote','list'].includes(trailing.kind||'')&&node?.position?.end.offset===trailing.end;
  const {root,projectId}=useContext(ImagePaths);
  const parts=node?.children||[];
  const imageOnly=parts.some((part:any)=>part.type==='element')&&parts.every((part:any)=>
    part.type==='text'?!part.value.trim():part.type==='element'&&(part.tagName==='img'||part.tagName==='a'&&part.children?.length===1&&part.children[0].tagName==='img'));
  const images=linkedImages(parts);
  return <><p {...props} className={[className,imageOnly?'conversation-image-paragraph':'',show?'conversation-footer-line':''].filter(Boolean).join(' ')}>{show?<span>{children}</span>:children}{show&&<span className="conversation-inline-meta">{trailing!.content}</span>}</p><LinkedImagePreviews images={images} root={root} projectId={projectId}/></>;
}
function FooterListItem({children,node,className,...props}:any){
  const trailing=useContext(Trailing),show=!!trailing&&trailing.kind==='list'&&node?.position?.end.offset===trailing.end&&!node.children?.some((child:any)=>['ul','ol'].includes(child.tagName)||child.tagName==='p'&&child.position?.end.offset===trailing.end);
  const {root,projectId}=useContext(ImagePaths);
  // Paragraphs and nested lists render their own previews.
  const images=linkedImages(listItemInlineParts(node?.children||[]));
  return <li {...props} className={[className,show?'conversation-footer-line':''].filter(Boolean).join(' ')}>{children}{show&&<span className="conversation-inline-meta">{trailing!.content}</span>}<LinkedImagePreviews images={images} root={root} projectId={projectId}/></li>;
}
export function conversationLocalPath(source:string|undefined,root:string|undefined):string|null {
  if(!source||!root||source.startsWith('#')||source.startsWith('?')||source.startsWith('//')||/^[a-z][a-z\d+.-]*:/i.test(source))return null;
  try{
    const decoded=decodeURIComponent(source.split(/[?#]/,1)[0]).replace(/:\d+(?::\d+)?$/,'');
    if(decoded.includes('\0'))return null;
    const path=normalizeExplorerPath(decoded.startsWith('/')?decoded:`${root}/${decoded}`);
    return path && isWithinExplorerRoot(path,root)?path:null;
  }catch{return null;}
}

const bareSourceReference=/^[^/?#:\s]+\.[^/?#:\s]+:\d+(?::\d+)?(?:[?#]|$)/;
const pathPosition= /:(\d+)(?::(\d+))?$/;
const anchorPosition= /^#L(\d+)(?:C(\d+))?(?:-L\d+(?:C\d+)?)?$/i;

/** Resolve the file separately from its editor position. */
function conversationFileLocation(source:string|undefined,root:string|undefined):{path:string;position?:FileSourcePosition}|null {
  if(!source||source.startsWith('#')||source.startsWith('?')||source.startsWith('//'))return null;
  try {
    let raw=source;
    if(/^sandbox:\//i.test(raw))raw=raw.slice('sandbox:'.length);
    if(/^file:/i.test(raw)){
      const url=new URL(raw);
      if(url.protocol!=='file:'||url.hostname||!url.pathname.startsWith('/'))return null;
      raw=url.pathname+url.hash;
    } else if(/^[a-z][a-z\d+.-]*:/i.test(raw)&&!bareSourceReference.test(raw))return null;
    const encoded=raw.split(/[?#]/,1)[0];
    let decoded:string;
    try{decoded=decodeURIComponent(encoded);}catch{decoded=encoded;}
    const match=pathPosition.exec(decoded)??anchorPosition.exec(raw.slice(raw.indexOf('#')));
    const line=Number(match?.[1]),column=Number(match?.[2]);
    const position=Number.isSafeInteger(line)&&line>0
      ? {line,...(Number.isSafeInteger(column)&&column>0?{column}:{})} : undefined;
    decoded=decoded.replace(pathPosition,'');
    if(decoded.includes('\0')||(!decoded.startsWith('/')&&!root))return null;
    const path=normalizeExplorerPath(decoded.startsWith('/')?decoded:root+'/'+decoded);
    return path?{path,position}:null;
  }catch{return null;}
}

export function conversationFileLink(source:string|undefined,root:string|undefined):string|null {
  return conversationFileLocation(source,root)?.path??null;
}

function FileReference({path,position,href,projectPath,projectId,label,referenceText,fallback,title,onOpenFile}:{
  path:string;position?:FileSourcePosition;href?:string;projectPath?:string;projectId:string|null;
  label?:ReactNode;referenceText?:string;fallback:ReactNode;title?:string;onOpenFile?:(path:string)=>void;
}) {
  const previewFile=useConversationFilePreview();
  const previewActive=useConversationPreviewActive(),allowLocalFiles=useConversationLocalFiles();
  const active=previewActive&&allowLocalFiles;
  const inProject=!!projectPath&&isWithinExplorerRoot(path,projectPath);
  const scope=inProject?projectId:null;
  const [available,setAvailable]=useState<{path:string;scope:string|null}|null>(null);

  useEffect(()=>{
    setAvailable(null);
    if(!active)return;
    const controller=new AbortController();
    void getConversationPathInfo(path,scope,controller.signal).then(info=>{
      if(!controller.signal.aborted&&(info.type==='file'||info.type==='directory'))setAvailable({path,scope});
    }).catch(()=>{/* Keep the original text when the path cannot be verified. */});
    return ()=>controller.abort();
  },[active,path,scope]);

  if(!active||available?.path!==path||available.scope!==scope)return <InsideLink.Provider value>{fallback}</InsideLink.Provider>;

  const name=path.split('/').pop()||path;
  const suffix=position?`:${position.line}${position.column?`:${position.column}`:''}`:'';
  const reference=<span className="conversation-file-reference" aria-hidden={label!=null||undefined}>
    {referenceText ?? name+suffix}
  </span>;
  const rootPath=inProject?projectPath:path.slice(0,path.lastIndexOf('/'))||'/';
  return <a href={href||path} data-chat-artifact={path} data-chat-artifact-name={name} title={title?`${path}${suffix} · ${title}`:`${path}${suffix}`} onClick={event=>{
    event.preventDefault();
    if(previewFile)previewFile({path,position,rootPath,projectId:scope,name});
    else if(inProject)onOpenFile?.(path);
  }}>
    {label==null?reference:<InsideLink.Provider value>{label}{position&&<> {reference}</>}</InsideLink.Provider>}
  </a>;
}

const localImageExtension=/\.(?:png|jpe?g|gif|webp|bmp|svg|ico|avif)$/i;
const imageMarkdown=/!\[|(?:\.|%2e)(?:png|jpe?g|gif|webp|bmp|svg|ico|avif)\b/i;

function listItemInlineParts(parts:RootContent[]):RootContent[] {
  return parts.filter(part=>part.type!=='element'||!['p','ul','ol','pre'].includes(part.tagName));
}

function* inlineImageCandidates(parts:RootContent[]):Generator<Element> {
  for(const part of parts){
    if(part.type!=='element'||part.tagName==='img')continue;
    if(part.tagName==='a'||part.tagName==='code'){
      if(!part.children.some(child=>child.type==='element'&&child.tagName==='img'))yield part;
      continue;
    }
    yield* inlineImageCandidates(part.children);
  }
}

function linkedImages(parts:RootContent[]):string[] {
  return [...inlineImageCandidates(parts)].flatMap(part=>{
    const path=part.properties.dataConversationImagePreview;
    return typeof path==='string'?[path]:[];
  });
}

function* imageElements(parts:RootContent[]):Generator<Element> {
  for(const part of parts){
    if(part.type!=='element')continue;
    yield part;
    yield* imageElements(part.children);
  }
}

/** Prefer the explicit image, retain ordinary links, and mark a single
 * preview across paragraphs, lists and reference links in the message. */
function planImagePreviews(root?:string, generatedImages?:ReadonlyMap<string,string>) {
  return () => (tree:Root) => {
    const claimed=new Set(generatedImages?.keys());
    for(const node of imageElements(tree.children)){
      if(node.tagName!=='img'||typeof node.properties.src!=='string')continue;
      const key=conversationFileLink(node.properties.src,root)??node.properties.src;
      if(claimed.has(key))node.properties.dataConversationImageHidden=true;
      else claimed.add(key);
    }
    for(const container of imageElements(tree.children)){
      const parts=container.tagName==='li'?listItemInlineParts(container.children)
        :container.tagName==='p'?container.children:undefined;
      if(!parts)continue;
      let count=0;
      for(const node of inlineImageCandidates(parts)){
        const raw=node.tagName==='a'?node.properties.href
          :node.children.map(child=>child.type==='text'?child.value:'').join('');
        const path=typeof raw==='string'?conversationFileLink(raw,root):null;
        if(!path||!localImageExtension.test(path)||claimed.has(path))continue;
        node.properties.dataConversationImagePreview=path;
        claimed.add(path);
        if(++count===16)break;
      }
    }
  };
}

function LinkedImagePreviews({images,root,projectId}:{images:string[];root?:string;projectId:string|null}) {
  return images.length>0?<div className="conversation-linked-images">{images.map(path=><MarkdownImage key={path} src={path} alt={path.split('/').pop()} root={root} projectId={projectId} optional/>)}</div>:null;
}

const svgLanguages = new Set(['', 'svg', 'xml', 'html', 'text', 'txt', 'plaintext']);
const htmlLanguages = new Set(['', 'html', 'text', 'txt', 'plaintext']);
const htmlDocumentStart=/^\s*(?:<!doctype\s+html\s*>\s*)?<html(?=[\s>])/i;
const htmlDocumentEnd=/<\/html\s*>\s*$/i;
const ConversationHtmlPreview=lazy(()=>import('./ConversationHtmlPreview'));
const CodeBlock=memo(function DiagramOrCode({source,language}:{source:string;language:string}){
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
  const [failed,setFailed]=useState<string>();
  const [showSource,setShowSource]=useState(false);
  if(!image||image.src===failed)return <PlainCodeBlock source={source} language={language}/>;
  return <figure className="conversation-svg-preview">
    <button type="button" className="conversation-inline-image" aria-label={`预览图片 ${image.name}`}
      data-chat-artifact="" data-chat-artifact-name={image.name} onClick={()=>preview?.(image)}>
      <img src={image.src} alt={image.name} loading="lazy" onError={()=>setFailed(image.src)}/>
    </button>
    <details onToggle={event=>setShowSource(event.currentTarget.open)}>
      <summary>查看 SVG 源码</summary>
      {showSource&&<PlainCodeBlock source={source} language="svg"/>}
    </details>
  </figure>;
}
const PlainCodeBlock=memo(function PlainCodeBlock({source,language}:{source:string;language:string}) {
  const streaming=useContext(Streaming);const [wrap,setWrap]=useState(false);const [copied,setCopied]=useState(false);const [copyError,setCopyError]=useState(false);
  const [highlighted,setHighlighted]=useState<{source:string;tokens:CodeToken[]}|null>(null);
  const [expanded,setExpanded]=useState(false);
  const active=useConversationPreviewActive();
  useEffect(()=>{if(!active)setExpanded(false);},[active]);
  const code=source.endsWith('\n')?source.slice(0,-1):source;
  useEffect(()=>{
    let disposed=false;const timer=setTimeout(()=>{void highlightConversationCode(code,language).then(tokens=>{if(!disposed)setHighlighted({source:code,tokens});});},streaming?150:0);
    return ()=>{disposed=true;clearTimeout(timer);};
  },[code,language,streaming]);
  useEffect(()=>{if(!copied)return;const timer=setTimeout(()=>setCopied(false),1800);return ()=>clearTimeout(timer);},[copied]);
  const tokens=highlighted?.source===code?highlighted.tokens:[];const pieces:ReactNode[]=[];let offset=0;
  for(const token of tokens){if(token.from>offset)pieces.push(code.slice(offset,token.from));pieces.push(<span key={token.from} className={token.className}>{code.slice(token.from,token.to)}</span>);offset=token.to;}
  if(offset<code.length)pieces.push(code.slice(offset));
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
  const content=<pre tabIndex={0} aria-label="代码内容" className={wrap?'conversation-code-wrap':undefined}><code>{pieces}</code></pre>;
  return <>
    <div className="conversation-code" data-language={language||'text'}>
      <div className="conversation-code-toolbar">
        <span>{language||'text'}</span>
        <div>{actions}
          <button type="button" aria-label="放大代码" title="放大代码" onClick={()=>setExpanded(true)}><Maximize2 size={14}/></button>
        </div>
      </div>
      {content}
    </div>
    {expanded&&active&&<Dialog title={language?`代码预览 · ${language}`:'代码预览'} size="image" maxWidth="min(100%, 1400px)"
      onClose={()=>setExpanded(false)} actions={<div className="conversation-code-actions">{actions}</div>}>
      <div className="conversation-code conversation-code-expanded">{content}</div>
    </Dialog>}
  </>;
});
function externalImageUrl(src: string) {
  try { return new URL(src).origin !== window.location.origin; }
  catch { return false; }
}

export function MarkdownImage({src,alt,root,projectId,projectScoped=false,optional=false}:{src?:string;alt?:string;root?:string;projectId:string|null;projectScoped?:boolean;optional?:boolean}) {
  const openPreview=useConversationImagePreview();
  const allowLocalFiles=useConversationLocalFiles();
  const local=allowLocalFiles?conversationFileLink(src,root):null,inProject=projectScoped||!!local&&!!root&&isWithinExplorerRoot(local,root);const [preview,setPreview]=useState<{path:string;url:string}|null>(null);const [error,setError]=useState(false);
  useEffect(()=>{
    setError(false);if(!local)return;const controller=new AbortController();let objectUrl:string|undefined;
    void api.files.preview(local,controller.signal,inProject?projectId||undefined:undefined).then(blob=>{if(controller.signal.aborted)return;objectUrl=URL.createObjectURL(blob);setPreview({path:local,url:objectUrl});}).catch(()=>{if(!controller.signal.aborted)setError(true);});
    return ()=>{controller.abort();if(objectUrl)URL.revokeObjectURL(objectUrl);};
  },[local,projectId,src,inProject]);
  const url=local?(preview?.path===local?preview.url:undefined):src && /^https?:\/\//i.test(src) && (allowLocalFiles || externalImageUrl(src))?src:undefined;
  if(optional&&(!url||error))return null;
  if(!allowLocalFiles&&!url)return <span>{alt}</span>;
  return error?<span className="conversation-image-error">图片加载失败{alt?`：${alt}`:''}</span>:<button type="button" className="conversation-inline-image" data-chat-artifact={local??url} data-chat-artifact-name={alt||'图片'} aria-label={`预览图片 ${alt||'图片'}`} disabled={!url} onClick={event=>{event.preventDefault();event.stopPropagation();if(url)openPreview?.({src:url,name:alt||'图片'});}}><img src={url} alt={alt||'图片'} loading="lazy" referrerPolicy={allowLocalFiles?undefined:"no-referrer"} onError={()=>setError(true)}/></button>;
}

export const ConversationMarkdown=memo(function ConversationMarkdown({content,messageId,streaming=false,projectPath,projectId,onOpenFile,onNavigate,footer,generatedImages,preserveFilePaths=false}:{
  content:string;messageId:string;streaming?:boolean;projectPath?:string;projectId:string|null;onOpenFile?:(path:string)=>void;onNavigate:()=>void;footer?:ReactNode;generatedImages?:ReadonlyMap<string,string>;preserveFilePaths?:boolean;
}) {
  const allowLocalFiles=useConversationLocalFiles();
  const rawDocument=startsWithSvg(content)||htmlDocumentStart.test(content);
  const blockReader=useRef<ConversationMarkdownBlocks|null>(null);
  blockReader.current??=new ConversationMarkdownBlocks();
  const chunks=blockReader.current.update(rawDocument?'':content,streaming);
  // Keep one Markdown tree when image occurrences need a shared identity.
  const blocks=imageMarkdown.test(content)?[{key:0,offset:0,source:content,kind:chunks.at(-1)?.kind}]:chunks;
  const components=useMemo<Components>(()=>{
    const heading=(level:1|2|3|4|5|6):Components['h1']=>function MarkdownHeading({children,node}){
      const offset=useContext(SourceOffset);
      const Tag=`h${level}` as const;return <Tag id={`chat-${messageId}-section-${offset+(node?.position?.start.offset??0)}`} data-chat-heading={level}>{children}</Tag>;
    };
    return {
      p:FooterParagraph,li:FooterListItem,
      h1:heading(1),h2:heading(2),h3:heading(3),h4:heading(4),h5:heading(5),h6:heading(6),
      pre:({children})=>{
        const child=Children.toArray(children).find(element=>isValidElement(element));
        if(!isValidElement<{children?:ReactNode;className?:string}>(child))return <pre>{children}</pre>;
        const source=String(child.props.children??'');const language=(child.props.className||'').replace(/^language-/,'').split(/\s/)[0];
        return <CodeBlock source={source} language={language}/>;
      },
      table:({children})=><ScrollableTable className="conversation-table-scroll">{children}</ScrollableTable>,
      code:({children,className})=>{
        const insideLink=useContext(InsideLink);
        const value=String(children??'');
        const looksLikePath=/^(?:\/|\.{1,2}\/|file:|sandbox:\/)/i.test(value)||/^[^\s]+\/[\w.-]+$/.test(value)||/^[^\s]+\.(?:tsx?|jsx?|py|go|rs|java|cpp|c|h|mdx?|txt|json|ya?ml|toml|ini|conf|csv|tsv|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|svg|zip|tar|gz|sh|sql|log|html|css|ipynb|parquet|dos)(?::\d+(?::\d+)?)?$/i.test(value);
        const location=!insideLink&&!className&&looksLikePath?conversationFileLocation(value,projectPath):null;
        const fallback=<code className={className}>{children}</code>;
        if(!location)return fallback;
        const path=generatedImages?.get(location.path)??location.path;
        return <FileReference path={path} position={location.position} projectPath={projectPath} projectId={projectId}
          referenceText={preserveFilePaths?value:undefined} fallback={fallback}/>;
      },
      a:({href,children,title,node})=>{
        if(node?.children.some(child=>child.type==='element'&&child.tagName==='img'))return <>{children}</>;
        const location=conversationFileLocation(href,projectPath);
        if(location){
          const path=generatedImages?.get(location.path)??location.path;
          const [first,...rest]=node?.children??[];
          const text=first?.type==='element'&&first.tagName==='code'&&first.children.length===1?first.children[0]:first;
          const targetLabel=!rest.length&&text?.type==='text'&&conversationFileLocation(text.value.trim(),projectPath)?.path===location.path;
          return <FileReference path={path} position={location.position} projectPath={projectPath} projectId={projectId}
            href={path===location.path&&href&&!bareSourceReference.test(href)?href:undefined}
            label={targetLabel?undefined:children} referenceText={preserveFilePaths&&targetLabel?text.value:undefined}
            fallback={children} title={title} onOpenFile={onOpenFile}/>;
        }
        if(href?.startsWith('#'))return <a href={href} onClick={event=>{
          if(!allowLocalFiles)event.preventDefault();
          const scope=event.currentTarget.closest('.session-chat-message, .session-chat-sourced-content');let fragment:string;try{fragment=decodeURIComponent(href.slice(1));}catch{return;}
          const target=[...(scope?.querySelectorAll<HTMLElement>('[id]')||[])].find(node=>node.id===fragment || node.id===`user-content-${fragment}` || node.dataset.chatHeading && (node.textContent||'').trim().toLowerCase().replace(/\s+/g,'-')===fragment);
          if(target){event.preventDefault();onNavigate();target.scrollIntoView({block:'start'});}
        }}><InsideLink.Provider value>{children}</InsideLink.Provider></a>;
        if(!href||!/^(https?:|mailto:|tel:|\/\/)/i.test(href))return <InsideLink.Provider value>{children}</InsideLink.Provider>;
        return <a href={href} title={title} target="_blank" rel="noopener noreferrer"><InsideLink.Provider value>{children}</InsideLink.Provider></a>;
      },
      img:({src,alt,node})=>node?.properties.dataConversationImageHidden?null:
        <MarkdownImage src={typeof src==='string'?src:undefined} alt={alt} root={projectPath} projectId={projectId}/>,
    };
  },[messageId,projectPath,projectId,onOpenFile,onNavigate,generatedImages,allowLocalFiles,preserveFilePaths]);
  const inline=trailingKinds.has(blocks.at(-1)?.kind||'');
  return <ConversationImagePreviewRoot><Streaming.Provider value={streaming}><ImagePaths.Provider value={{root:projectPath,projectId,generatedImages}}><div className="markdown-preview conversation-markdown">{rawDocument?<CodeBlock source={content} language=""/>:blocks.map((block,index)=><MarkdownSegment key={block.key} source={block.source} offset={block.offset} components={components} kind={block.kind} footer={inline&&index===blocks.length-1?footer:undefined}/>)}{(rawDocument||!inline)&&footer&&<div className="conversation-footer-fallback">{footer}</div>}</div></ImagePaths.Provider></Streaming.Provider></ConversationImagePreviewRoot>;
});

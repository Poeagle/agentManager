import type {Element, Root, RootContent} from 'hast';
import {ConversationImageCopies} from '../lib/conversation-image-copies';
import {conversationFilePaths} from '../lib/conversation-file-paths';
export {copyConversationText} from '../lib/conversation-clipboard';
import {ConversationImagePreviewRoot,useConversationImagePreview,useConversationFilePreview,useConversationLocalFiles,useConversationPreviewActive} from './ConversationImagePreview';
import {createContext,memo,useContext,useEffect,useMemo,useRef,useState,type ReactNode} from 'react';
import {CodeBlock, isRawDocument, MarkdownContent, Streaming} from './MarkdownContent';
import {defaultUrlTransform,type Components} from 'react-markdown';
import {api,ApiError} from '../lib/api';
import type {FileSourcePosition} from '../lib/document-links';
import {isWithinExplorerRoot,normalizeExplorerPath} from '../lib/explorer-path';
import {ConversationMarkdownBlocks} from '../lib/conversation-markdown-blocks';
import {getConversationPathInfo} from '../lib/file-preview';

export const ConversationArtifactDirectory=createContext<string|undefined>(undefined);
export const ConversationImageScope=createContext<ConversationImageCopies|null>(null);
const InsideLink=createContext(false);
const SourceOffset=createContext(0);
const Trailing=createContext<{content:ReactNode;end:number;kind?:string}|null>(null);
const ImagePaths=createContext<{turnId?:string;root?:string;projectId:string|null;generatedImages?:ReadonlyMap<string,string>}>({projectId:null});
const MarkdownSegment=memo(function MarkdownSegment({source,offset,components,footer,kind}:{source:string;offset:number;components:Components;footer?:ReactNode;kind?:string}) {
  const {root,generatedImages}=useContext(ImagePaths);
  const imagePreviews=useMemo(()=>planImagePreviews(root,generatedImages),[root,generatedImages]);
  const trailing=useMemo(()=>footer?{content:footer,end:source.trimEnd().length,kind}:null,[footer,source,kind]);
  return <SourceOffset.Provider value={offset}><Trailing.Provider value={trailing}><MarkdownContent remarkPlugins={[[conversationFilePaths,{relativeImages:!!root}]]} rehypePlugins={[imagePreviews]} components={components} urlTransform={url=>/^(?:file:|sandbox:\/)/i.test(url)||bareSourceReference.test(url)?url:defaultUrlTransform(url)}>{source}</MarkdownContent></Trailing.Provider></SourceOffset.Provider>;
});
const trailingKinds=new Set(['paragraph','list','blockquote']);
function FooterParagraph({children,node,className,...props}:any){
  const trailing=useContext(Trailing),show=!!trailing&&['paragraph','blockquote','list'].includes(trailing.kind||'')&&node?.position?.end.offset===trailing.end;
  const {root,projectId}=useContext(ImagePaths);
  const parts=node?.children||[];
  const headingLine=parts.length===1&&parts[0].tagName==='strong';
  const imageOnly=parts.some((part:any)=>part.type==='element')&&parts.every((part:any)=>
    part.type==='text'?!part.value.trim():part.type==='element'&&(part.tagName==='img'||part.tagName==='a'&&part.children?.length===1&&part.children[0].tagName==='img'));
  const images=linkedImages(parts);
  return <><p {...props} className={[className,headingLine?'conversation-heading-line':'',imageOnly?'conversation-image-paragraph':'',show?'conversation-footer-line':''].filter(Boolean).join(' ')}>{show?<span>{children}</span>:children}{show&&<span className="conversation-inline-meta">{trailing!.content}</span>}</p><LinkedImagePreviews images={images} root={root} projectId={projectId}/></>;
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
export function conversationFileLocation(source:string|undefined,root:string|undefined):{path:string;displayPath:string;position?:FileSourcePosition}|null {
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
    const relative=!decoded.startsWith('/');
    const path=normalizeExplorerPath(relative?root+'/'+decoded:decoded);
    if(relative&&(!path||!root||!isWithinExplorerRoot(path,root)))return null;
    // Keep the authored directory separate from the resolved path used for authorization.
    return path?{path,displayPath:decoded,position}:null;
  }catch{return null;}
}

export function conversationFileLink(source:string|undefined,root:string|undefined):string|null {
  return conversationFileLocation(source,root)?.path??null;
}

// Only explicit artifacts/ paths and single filenames are aliases. Never
// reinterpret an absolute path or a traversal as a different agent's file.
export function artifactCandidate(source:string|undefined,directory:string|undefined) {
  if(!source||!directory)return;
  let decoded:string;
  try{decoded=decodeURIComponent(source.split(/[?#]/,1)[0]);}catch{return;}
  const path=decoded.replace(pathPosition,'').replace(/^\.\//,'');
  if(!path||path.includes('\\')||path.includes(':')||path.split('/').some(part=>!part||part==='.'||part==='..'))return;
  if(path.includes('/')&&!path.startsWith('artifacts/'))return;
  return normalizeExplorerPath(directory+'/'+path.replace(/^artifacts\//,''))??undefined;
}

export async function resolveReference(path:string,scope:string|null,alternate:string|undefined,signal:AbortSignal) {
  try{
    const info=await getConversationPathInfo(path,scope,signal);
    return {path,available:info.type==='file'||info.type==='directory',directory:info.type==='directory'};
  }catch(error){
    if(!signal.aborted&&alternate&&alternate!==path&&error instanceof ApiError&&error.status===404){
      const info=await getConversationPathInfo(alternate,scope,signal).catch(()=>null);
      return {path:alternate,available:info?.type==='file'};
    }
    return {path,available:false};
  }
}

function linkText(node:RootContent):string {
  if(node.type==='text')return node.value;
  return node.type==='element'?node.children.map(linkText).join(''):'';
}

function FileReference({path:primary,source,explicit,position,href,projectPath,projectId,label,displayPath,fallback,title,onOpenFile}:{
  path:string;source?:string;explicit?:boolean;position?:FileSourcePosition;href?:string;projectPath?:string;projectId:string|null;
  label?:ReactNode;displayPath:string;fallback:ReactNode;title?:string;onOpenFile?:(path:string)=>void;
}) {
  const previewFile=useConversationFilePreview();
  const previewActive=useConversationPreviewActive(),allowLocalFiles=useConversationLocalFiles();
  const active=previewActive&&allowLocalFiles;
  const inProject=!!projectPath&&isWithinExplorerRoot(primary,projectPath);
  const scope=inProject?projectId:null;
  const directory=useContext(ConversationArtifactDirectory);
  const alternate=inProject?artifactCandidate(source,directory):undefined;
  const [result,setResult]=useState<{primary:string;scope:string|null;alternate?:string;path:string;available:boolean}|null>(null);
  useEffect(()=>{
    setResult(null);
    if(!active)return;
    const controller=new AbortController();
    void resolveReference(primary,scope,alternate,controller.signal).then(resolved=>{
      if(!controller.signal.aborted)setResult({primary,scope,alternate,...resolved});
    });
    return ()=>controller.abort();
  },[active,primary,scope,alternate]);

  const suffix=position?`:${position.line}${position.column?`:${position.column}`:''}`:'';
  const reference=<span className="conversation-file-reference" aria-hidden={label!=null||undefined}>
    {displayPath}{suffix}
  </span>;
  if(!active||result?.primary!==primary||result.scope!==scope||result.alternate!==alternate||(!result.available&&!explicit))
    return explicit&&label==null?reference:<InsideLink.Provider value>{fallback}</InsideLink.Provider>;

  const {path,available}=result;
  const name=path.split('/').pop()||path;
  const rootPath=inProject&&path===primary?projectPath:path.slice(0,path.lastIndexOf('/'))||'/';
  return <a href={available?(path===primary&&href||path):'#'} data-chat-artifact={available?path:undefined} data-chat-artifact-project={available?scope:undefined} data-chat-artifact-name={available?name:undefined} title={title?`${path}${suffix} · ${title}`:`${path}${suffix}`} onClick={event=>{
    event.preventDefault();
    if(previewFile)previewFile({path,position,rootPath,projectId:scope,name,source});
    else if(available&&inProject&&path===primary)onOpenFile?.(path);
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
        node.properties.dataConversationImagePreview=raw;
        claimed.add(path);
        if(++count===16)break;
      }
    }
  };
}

function LinkedImagePreviews({images,root,projectId}:{images:string[];root?:string;projectId:string|null}) {
  return images.length>0?<div className="conversation-linked-images">{images.map(path=><MarkdownImage key={path} src={path} alt={conversationFileLink(path,root)?.split('/').pop()} root={root} projectId={projectId} optional/>)}</div>:null;
}

function externalImageUrl(src: string) {
  try { return new URL(src).origin !== window.location.origin; }
  catch { return false; }
}

export function MarkdownImage({src,alt,root,projectId,projectScoped=false,optional=false,turnId}:{turnId?:string;src?:string;alt?:string;root?:string;projectId:string|null;projectScoped?:boolean;optional?:boolean}) {
  const openPreview=useConversationImagePreview();
  const copies=useContext(ConversationImageScope);
  const paths=useContext(ImagePaths);
  const turn=turnId??paths.turnId;
  const [hidden,setHidden]=useState(false);
  const allowLocalFiles=useConversationLocalFiles();
  const local=allowLocalFiles?conversationFileLink(src,root):null;
  const scope=projectScoped||local&&root&&isWithinExplorerRoot(local,root)?projectId:null;
  const directory=useContext(ConversationArtifactDirectory);
  const alternate=local&&root&&isWithinExplorerRoot(local,root)?artifactCandidate(src,directory):undefined;
  const [preview,setPreview]=useState<{local:string;alternate?:string;path:string;url:string}|null>(null);
  const [error,setError]=useState(false);
  useEffect(()=>{
    setError(false);setHidden(false);if(!local)return;const controller=new AbortController();let objectUrl:string|undefined;
    const {signal}=controller;
    async function loadImage(path:string){
      if(alternate){
        const result=await resolveReference(path,scope,alternate,signal);
        if(signal.aborted)return;
        if(!result.available){setError(true);return;}
        path=result.path;
      }
      const blob=await api.files.preview(path,signal,scope??undefined);
      if(signal.aborted)return;
      const show=(visible:boolean)=>{
        setHidden(!visible);
        if(!visible||objectUrl)return;
        objectUrl=URL.createObjectURL(blob);
        setPreview({local:local!,alternate,path,url:objectUrl});
      };
      if(copies&&turn)copies.add(turn,blob,{priority:projectScoped?2:optional?0:1,show},signal);
      else show(true);
    }
    void loadImage(local).catch(()=>{if(!signal.aborted)setError(true);});
    return ()=>{controller.abort();if(objectUrl)URL.revokeObjectURL(objectUrl);};
  },[local,scope,alternate,copies,turn,projectScoped,optional]);
  const current=preview?.local===local&&preview?.alternate===alternate?preview:null;
  const url=local?current?.url:src && /^https?:\/\//i.test(src) && (allowLocalFiles || externalImageUrl(src))?src:undefined;
  if(hidden||optional&&(!url||error))return null;
  if(!allowLocalFiles&&!url)return <span>{alt}</span>;
  return error?<span className="conversation-image-error">图片加载失败{alt?`：${alt}`:''}</span>:<button type="button" className="conversation-inline-image" data-chat-artifact={current?.path??url} data-chat-artifact-name={alt||'图片'} aria-label={`预览图片 ${alt||'图片'}`} disabled={!url} onClick={event=>{event.preventDefault();event.stopPropagation();if(url)openPreview?.({src:url,name:alt||'图片'},event.currentTarget);}}><img src={url} alt={alt||'图片'} loading="lazy" referrerPolicy={allowLocalFiles?undefined:"no-referrer"} onError={()=>setError(true)}/></button>;
}

export const ConversationMarkdown=memo(function ConversationMarkdown({content,messageId,streaming=false,projectPath,projectId,onOpenFile,onNavigate,footer,generatedImages,turnId}:{
  turnId?:string;content:string;messageId:string;streaming?:boolean;projectPath?:string;projectId:string|null;onOpenFile?:(path:string)=>void;onNavigate:()=>void;footer?:ReactNode;generatedImages?:ReadonlyMap<string,string>;
}) {
  const allowLocalFiles=useConversationLocalFiles();
  const inherited=useContext(ConversationImageScope);
  const copies=useMemo(()=>turnId&&inherited?inherited:new ConversationImageCopies(),[inherited,turnId]);
  const rawDocument=isRawDocument(content);
  const blockReader=useRef<ConversationMarkdownBlocks|null>(null);
  // Complete history needs just one Markdown parse. Preserve the block tree
  // through stream completion, and inspect the last block for inline footers.
  if(streaming || footer)blockReader.current??=new ConversationMarkdownBlocks();
  const chunks=blockReader.current?.update(rawDocument?'':content,streaming);
  const blocks=chunks&&!imageMarkdown.test(content)?chunks:[{key:0,offset:0,source:content,kind:chunks?.at(-1)?.kind}];
  const components=useMemo<Components>(()=>{
    const heading=(level:1|2|3|4|5|6):Components['h1']=>function MarkdownHeading({children,node}){
      const offset=useContext(SourceOffset);
      const Tag=`h${level}` as const;return <Tag id={`chat-${messageId}-section-${offset+(node?.position?.start.offset??0)}`} data-chat-heading={level}>{children}</Tag>;
    };
    return {
      p:FooterParagraph,li:FooterListItem,
      h1:heading(1),h2:heading(2),h3:heading(3),h4:heading(4),h5:heading(5),h6:heading(6),
      code:({children,className})=>{
        const insideLink=useContext(InsideLink);
        const value=String(children??'');
        const looksLikePath=/^(?:\/|\.{1,2}\/|file:|sandbox:\/)/i.test(value)||/^[^\s]+\/[\w.-]+$/.test(value)||/^[^\s]+\.(?:tsx?|jsx?|py|go|rs|java|cpp|c|h|mdx?|txt|json|ya?ml|toml|ini|conf|csv|tsv|pdf|docx?|xlsx?|pptx?|png|jpe?g|gif|webp|svg|zip|tar|gz|sh|sql|log|html|css|ipynb|parquet|dos)(?::\d+(?::\d+)?)?$/i.test(value);
        const location=!insideLink&&!className&&looksLikePath?conversationFileLocation(value,projectPath):null;
        const fallback=<code className={className}>{children}</code>;
        if(!location)return fallback;
        const path=generatedImages?.get(location.path)??location.path;
        return <FileReference path={path} position={location.position} projectPath={projectPath} projectId={projectId}
          source={value} displayPath={location.displayPath} fallback={fallback}/>;
      },
      a:({href,children,title,node})=>{
        if(node?.children.some(child=>child.type==='element'&&child.tagName==='img'))return <>{children}</>;
        const location=conversationFileLocation(href,projectPath);
        if(location){
          const path=generatedImages?.get(location.path)??location.path;
          // A file label can contain emphasis or just the last few path segments.
          // Prefer an authored absolute label when its target is project-relative.
          const text=node?linkText(node).trim():'';
          const labelLocation=conversationFileLocation(text,projectPath);
          const sameFile=labelLocation?.path===location.path;
          const displayPath=sameFile&&labelLocation.displayPath.startsWith('/')?labelLocation.displayPath:location.displayPath;
          const shortPath=labelLocation?.displayPath??text;
          const targetLabel=sameFile||(!!shortPath&&displayPath.endsWith('/'+shortPath));
          const position=location.position??(targetLabel?labelLocation?.position:undefined);
          return <FileReference path={path} position={position} projectPath={projectPath} projectId={projectId}
            source={href} explicit={!!node?.position}
            href={path===location.path&&href&&!bareSourceReference.test(href)?href:undefined}
            label={targetLabel?undefined:children} displayPath={displayPath}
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
  },[messageId,projectPath,projectId,onOpenFile,onNavigate,generatedImages,allowLocalFiles]);
  const imagePaths=useMemo(()=>({turnId:turnId??messageId,root:projectPath,projectId,generatedImages}),[turnId,messageId,projectPath,projectId,generatedImages]);
  const inline=trailingKinds.has(blocks.at(-1)?.kind||'');
  return <ConversationImagePreviewRoot><ConversationImageScope.Provider value={copies}><Streaming.Provider value={streaming}><ImagePaths.Provider value={imagePaths}><div className="markdown-preview conversation-markdown">{rawDocument?<CodeBlock source={content} language=""/>:blocks.map((block,index)=><MarkdownSegment key={block.key} source={block.source} offset={block.offset} components={components} kind={block.kind} footer={inline&&index===blocks.length-1?footer:undefined}/>)}{(rawDocument||!inline)&&footer&&<div className="conversation-footer-fallback">{footer}</div>}</div></ImagePaths.Provider></Streaming.Provider></ConversationImageScope.Provider></ConversationImagePreviewRoot>;
});

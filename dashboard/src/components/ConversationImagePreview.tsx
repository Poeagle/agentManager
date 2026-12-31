import {phoneLayout,useTouchPhone} from '../lib/phone-workspace';
import {usePhonePreviewZoom} from '../lib/phone-preview-zoom';
import {needsLightPaper,usePhoneImage} from '../lib/phone-image';
import {useNodeTrace} from './MermaidTrace';
import type {FlowTrace} from '../lib/mermaid-trace';
import {createContext,useCallback,useContext,useEffect,useLayoutEffect,useRef,useState,useMemo,type ReactNode} from 'react';
import {Copy,Download,Loader2,Minus,Plus,Scan,X} from 'lucide-react';
import {createPortal} from 'react-dom';
import {api} from '../lib/api';
import {ConversationFilePreview,type ConversationPreviewFile} from './ConversationFilePreview';
import {ImageExportFormatPicker} from './ImageExportFormatPicker';
import {exportBlobToLocalFolder} from '../lib/file-export';
import {imageExportBlob,imageExportFormats,imageExportMimeType,imageExportName,isSvgImage,type ExportableImage,type ImageExportFormat} from '../lib/image-export';
import './ConversationImagePreview.css';

type AttachmentLoader=(id:string,signal:AbortSignal)=>Promise<Response>;
type PreviewImage=ExportableImage & {size?:{width:number;height:number};trace?:FlowTrace;load?: (signal:AbortSignal)=>Promise<Response>};
type Selection=({kind:'image';gallery?:PreviewImage[];index?:number}&PreviewImage)|({kind:'file'}&ConversationPreviewFile);
// Switching tabs should notify dialogs, without invalidating every Markdown
// segment and attachment that only consumes the preview actions.
const PreviewActive = createContext(true);
const Preview=createContext<{allowLocalFiles:boolean;loadAttachment?:AttachmentLoader;image:(image:PreviewImage, trigger?:HTMLElement)=>void;file:(file:ConversationPreviewFile)=>void;hover:{show:(image:PreviewImage,anchor:HTMLElement)=>void;hide:()=>void}}|null>(null);
const sidebarWidthKey='conversation-preview-width';
function savedSidebarWidth(){try{const value=Number(localStorage.getItem(sidebarWidthKey));if(value>=.2&&value<=.7)return value;}catch{/* Storage may be unavailable. */}return .46;}
function usePreviewImageSource(image:PreviewImage,prepareShare=false) {
  // On phones use one local blob for both display and sharing. Fetching after
  // the tap can lose Safari's transient user activation on a slow connection.
  const load=image.load;
  const local=prepareShare && !load && /^(?:blob:|data:image\/|\/(?!\/))/.test(image.src)?image.src:undefined;
  const [source,setSource]=useState<{src?:string;failed?:boolean;mimeType?:string;blob?:Blob;key?:string|PreviewImage['load']}>({});
  useEffect(()=>{
    if(!load&&!local)return;
    const controller=new AbortController();
    const {signal}=controller;
    let url:string|undefined;
    const response=load?load(signal):fetch(local!,{credentials:'same-origin',signal});
    void response.then(result=>{
      if(!result.ok)throw Error('图片读取失败');
      return result.blob();
    }).then(blob=>{
      if(signal.aborted)return;
      url=URL.createObjectURL(blob);
      setSource({key:load??local,src:url,mimeType:blob.type,blob});
    }).catch(()=>{if(!signal.aborted)setSource({key:load??local,failed:true});});
    return ()=>{controller.abort();if(url)URL.revokeObjectURL(url);};
  },[load,local]);
  if(load||local){
    if(source.key!==(load??local))return {};
    if(!source.failed||load)return source;
  }
  return {src:image.src,mimeType:image.mimeType};
}

export function MessageDetailImage({path,name,projectId}:{path:string;name:string;projectId:string|null}) {
  const preview=useConversationImagePreview();
  const loadShared=useConversationAttachmentLoader();
  const image=useMemo(()=>({
    name,
    src:loadShared ? path : api.files.previewUrl(path,projectId||undefined),
    load:loadShared && ((signal:AbortSignal)=>loadShared(path,signal)),
  }),[loadShared,path,name,projectId]);
  const source=usePreviewImageSource(image);
  const [failed,setFailed]=useState(false);
  return <button type="button" aria-label={`打开附件 ${name}`} onClick={event=>preview?.(image,event.currentTarget)}>
    {failed||source.failed ? <span>{name} 加载失败</span> : source.src
      ? <img src={source.src} alt={name} decoding="async" onError={()=>setFailed(true)}/>
      : <Loader2 aria-label="正在加载图片" size={16}/>}
  </button>;
}
function HoverImagePreview({image}:{image:PreviewImage&{anchor:DOMRect}}) {
  const [natural,setNatural]=useState({width:0,height:0}),[failed,setFailed]=useState(false);
  const source=usePreviewImageSource(image);
  const above=image.anchor.top>=window.innerHeight-image.anchor.bottom;
  const maxWidth=Math.max(1,Math.min(960,window.innerWidth-32)-18);
  const maxHeight=Math.max(1,Math.min(560,(above?image.anchor.top:window.innerHeight-image.anchor.bottom)-48));
  const scale=natural.width?Math.min(1,maxWidth/natural.width,maxHeight/natural.height):1;
  const width=natural.width?natural.width*scale:Math.min(300,maxWidth),height=natural.height?natural.height*scale:undefined;
  return <div className="conversation-image-hover" role="tooltip" aria-label={`图片缩略预览 · ${image.name}`} style={{left:Math.max(8,Math.min(image.anchor.left,window.innerWidth-width-26)),...(above?{bottom:window.innerHeight-image.anchor.top+8}:{top:image.anchor.bottom+8})}}>
    {failed||source.failed?<span>图片加载失败，点击可重试预览</span>:source.src?<img src={source.src} alt={image.name} style={{width:natural.width?width:undefined,height,maxWidth,maxHeight}} onLoad={event=>setNatural({width:event.currentTarget.naturalWidth,height:event.currentTarget.naturalHeight})} onError={()=>setFailed(true)}/>:<span>正在加载图片…</span>}
    <span>{image.name}</span>
  </div>;
}
/** One preview per conversation; hiding/switching a session releases its overlay. */
type PreviewRootProps={children:ReactNode;active?:boolean;allowLocalFiles?:boolean;onOpen?:()=>void;onRestoreScroll?:(node:HTMLElement)=>void;loadAttachment?:AttachmentLoader};
export function ConversationImagePreviewRoot(props:PreviewRootProps) {
  const inherited=useContext(Preview);
  return inherited?<>{props.children}</>:<PreviewProvider {...props}/>;
}

function PreviewProvider({children,active=true,allowLocalFiles=true,onOpen,onRestoreScroll,loadAttachment}:PreviewRootProps) {
  const [selected,setSelected]=useState<Selection|null>(null);
  const [viewedPath,setViewedPath]=useState<string|null>(null);
  const [hovered,setHovered]=useState<(PreviewImage&{anchor:DOMRect})|null>(null);
  const hoverTimer=useRef<ReturnType<typeof setTimeout>|null>(null);
  const hideHover=useCallback(()=>{if(hoverTimer.current)clearTimeout(hoverTimer.current);hoverTimer.current=null;setHovered(null);},[]);
  const hover=useMemo(()=>({hide:hideHover,show:(image:PreviewImage,anchor:HTMLElement)=>{hideHover();if(window.matchMedia?.("(hover: none)").matches)return;hoverTimer.current=setTimeout(()=>{hoverTimer.current=null;if(anchor.isConnected)setHovered({...image,anchor:anchor.getBoundingClientRect()});},200);}}),[hideHover]);
  useEffect(()=>()=>{if(hoverTimer.current)clearTimeout(hoverTimer.current);},[]);
  useEffect(()=>{if(!active)hideHover();},[active,hideHover]);
  useEffect(()=>{if(!hovered)return;window.addEventListener('resize',hideHover);window.addEventListener('scroll',hideHover,true);return()=>{window.removeEventListener('resize',hideHover);window.removeEventListener('scroll',hideHover,true);};},[!!hovered,hideHover]);
  const [docked,setDocked]=useState(false),[dock,setDock]=useState<{left:number;top:number;width:number;height:number}>(),[canDock,setCanDock]=useState(false);
  const layout=useRef<HTMLDivElement>(null),sidebar=useRef<HTMLDivElement>(null);
  const [sidebarWidth,setSidebarWidth]=useState(savedSidebarWidth),[dragging,setDragging]=useState(false);
  const drag=useRef<{pointerId:number;startX:number;startWidth:number}|null>(null);
  const setWidth=(pixels:number)=>{
    const total=layout.current?.clientWidth||0;if(total<720)return;
    const ratio=Math.max(300,Math.min(total*.7,total-328,pixels))/total;
    setSidebarWidth(ratio);try{localStorage.setItem(sidebarWidthKey,String(ratio));}catch{/* Keep in-memory sizing. */}
  };
  useEffect(()=>{if(!active||!canDock||!docked||!selected){drag.current=null;setDragging(false);}},[active,canDock,docked,!!selected]);
  useEffect(()=>{
    if(!dragging)return;
    const cursor=document.body.style.cursor,selection=document.body.style.userSelect;
    document.body.style.cursor='col-resize';document.body.style.userSelect='none';
    return()=>{document.body.style.cursor=cursor;document.body.style.userSelect=selection;};
  },[dragging]);
  const showSide=docked&&canDock;
  useLayoutEffect(()=>{
    if(!active)return;
    const measure=()=>{
      const root=layout.current,side=sidebar.current;
      if(root&&root.clientWidth>0)setCanDock(root.clientWidth>=720);
      if(side){
        const {left,top,width,height}=side.getBoundingClientRect();
        setDock(previous=>previous&&previous.left===left&&previous.top===top&&previous.width===width&&previous.height===height
          ?previous:{left,top,width,height});
      }
    };
    measure();
    const observer=typeof ResizeObserver==='undefined'?null:new ResizeObserver(measure);if(layout.current)observer?.observe(layout.current);if(sidebar.current)observer?.observe(sidebar.current);window.addEventListener('resize',measure);window.addEventListener('scroll',measure,true);
    return()=>{observer?.disconnect();window.removeEventListener('resize',measure);window.removeEventListener('scroll',measure,true);};
  },[active,showSide,!!selected]);
  const position=useRef<{node:HTMLElement;top:number;left:number}|null>(null);
  const open=useCallback((image:Selection, trigger?:HTMLElement)=>{
    hideHover();
    const node=(trigger ?? document.activeElement)?.closest<HTMLElement>('.session-chat-scroll')
      ?? layout.current?.querySelector<HTMLElement>('.session-chat-scroll');
    position.current=node?{node,top:node.scrollTop,left:node.scrollLeft}:null;
    setViewedPath(null);
    onOpen?.();if(image.kind==='image')setDocked(false);setSelected(image);
  },[onOpen,hideHover]);
  const actions=useMemo(()=>({allowLocalFiles,loadAttachment,image:(image:PreviewImage, trigger?:HTMLElement)=>{
    // Read the original dimensions, never the cropped thumbnail's layout box.
    const thumb=trigger instanceof HTMLImageElement?trigger:trigger?.querySelector('img');
    if(!image.load && thumb?.complete && thumb.naturalWidth && thumb.naturalHeight &&
      (thumb.getAttribute('src')===image.src || thumb.src===image.src)) {
      image={...image,size:{width:thumb.naturalWidth,height:thumb.naturalHeight}};
    }
    // Only use URLs already resolved by the rendered, authorized message group.
    const group = trigger?.closest('.conversation-image-grid, .conversation-linked-images, .message-detail-images') ?? trigger?.closest('.conversation-markdown');
    const entries = Array.from(group?.querySelectorAll<HTMLImageElement>('button:not(:disabled) > img[src]') ?? []);
    const index = entries.findIndex(entry => trigger?.contains(entry));
    if (index < 0 || entries.length < 2 || image.load) return open({...image,kind:'image'},trigger);
    const gallery: PreviewImage[] = entries.map(entry => ({src: entry.src, name: entry.alt || '图片'}));
    gallery[index] = image;
    open({...image,kind:'image',gallery,index},trigger);
  },file:(file:ConversationPreviewFile)=>open({...file,kind:'file'}),hover}),[allowLocalFiles,loadAttachment,open,hover]);
  const close=()=>{
    setViewedPath(null);setSelected(null);setDocked(false);
    const saved=position.current;position.current=null;
    if(saved)requestAnimationFrame(()=>{
      if(!saved.node.isConnected)return;
      saved.node.scrollTop=saved.top;
      saved.node.scrollLeft=saved.left;
      onRestoreScroll?.(saved.node);
    });
  };
  // Keep just the docked selection and split ratio in this conversation.
  // Its reader unmounts while hidden and rechecks access and contents on return.
  useEffect(()=>{if(!active&&!docked){setSelected(null);setViewedPath(null);}},[active,docked]);
  useEffect(()=>{if(!selected||!active||showSide)return;const before=document.body.style.overflow;document.body.style.overflow='hidden';return()=>{document.body.style.overflow=before;};},[!!selected,active,showSide]);
  return <PreviewActive.Provider value={active}><Preview.Provider value={actions}>
    <div ref={layout} className="conversation-preview-layout">
      <div className="conversation-preview-main">{children}</div>
      {active&&showSide&&selected?.kind==='file'&&<div ref={sidebar} className="conversation-preview-sidebar" style={{width:`${sidebarWidth*100}%`}} aria-hidden="true"/>}
    </div>
    {active&&selected&&(selected.kind==='image'
      ?<ImagePreview key={selected.src + ':' + selected.index} image={selected} onClose={close}
        index={selected.index} count={selected.gallery?.length} step={delta=>{
          const {gallery,index=0} = selected;
          const next = index + delta;
          if (gallery?.[next]) setSelected({...gallery[next],kind:'image',gallery,index:next});
        }}/>
      :<ConversationFilePreview key={selected.path} file={selected} onClose={close}
          initialPath={viewedPath} onPathChange={setViewedPath}
          dock={showSide?dock:undefined} canDock={canDock} onDock={()=>setDocked(value=>!value)}/>)}
    {active&&hovered&&createPortal(<HoverImagePreview key={hovered.src} image={hovered}/>,document.body)}
    {active&&showSide&&selected?.kind==='file'&&dock&&createPortal(<>
      {dragging&&<div className="conversation-preview-resize-shield"/>}
      <div className="conversation-preview-resizer" role="separator" aria-label="调整文件预览宽度" aria-orientation="vertical" tabIndex={0} aria-valuemin={300} aria-valuemax={Math.round(Math.min((layout.current?.clientWidth||0)*.7,(layout.current?.clientWidth||0)-328))} aria-valuenow={Math.round(dock.width)} title="左右拖动调整宽度，双击恢复默认"
        style={{left:dock.left-8,top:dock.top,height:dock.height}}
        onPointerDown={event=>{if(event.button!==0)return;event.preventDefault();event.currentTarget.setPointerCapture(event.pointerId);drag.current={pointerId:event.pointerId,startX:event.clientX,startWidth:dock.width};setDragging(true);}}
        onPointerMove={event=>{const current=drag.current;if(current?.pointerId===event.pointerId)setWidth(current.startWidth+current.startX-event.clientX);}}
        onPointerUp={event=>{if(drag.current?.pointerId!==event.pointerId)return;setWidth(drag.current.startWidth+drag.current.startX-event.clientX);drag.current=null;setDragging(false);if(event.currentTarget.hasPointerCapture(event.pointerId))event.currentTarget.releasePointerCapture(event.pointerId);}}
        onPointerCancel={()=>{drag.current=null;setDragging(false);}} onLostPointerCapture={()=>{drag.current=null;setDragging(false);}}
        onDoubleClick={()=>setWidth((layout.current?.clientWidth||0)*.46)}
        onKeyDown={event=>{const total=layout.current?.clientWidth||0,step=event.shiftKey?64:32;let width:number;if(event.key==='ArrowLeft')width=dock.width+step;else if(event.key==='ArrowRight')width=dock.width-step;else if(event.key==='Home')width=300;else if(event.key==='End')width=Math.min(total*.7,total-328);else return;event.preventDefault();setWidth(width);}}/>
    </>,document.body)}
  </Preview.Provider></PreviewActive.Provider>;
}
export function useConversationLocalFiles(){return useContext(Preview)?.allowLocalFiles??true;}
export function useConversationPreviewActive(){return useContext(PreviewActive);}
export function useConversationImagePreview(){return useContext(Preview)?.image;}
export function useConversationFilePreview(){return useContext(Preview)?.file;}
export function useConversationImageHover(){return useContext(Preview)?.hover;}
export function useConversationAttachmentLoader(){return useContext(Preview)?.loadAttachment;}

const imageDialogWidth=960;
const viewportGutter=32; // Dialog leaves 16px on each edge.
const imageInset=24; // Breathing room around a fitted image.
const frameSides=18,frameBottom=10; // Dialog border and image body padding.

export function ImagePreview({image,onClose,initiallyMaximized=false,index=0,count=1,step}:{image:PreviewImage;onClose:()=>void;initiallyMaximized?:boolean;index?:number;count?:number;step?:(delta:number)=>void}) {
  const phone = window.matchMedia?.(phoneLayout).matches ?? false;
  const touch=useTouchPhone();
  const shareSupported=touch && typeof navigator.share==='function' && typeof navigator.canShare==='function';
  const source=usePreviewImageSource(image,shareSupported);
  const [manualSave,setManualSave]=useState(false);
  const lastTouchExport=useRef(-Infinity);
  const stage=useRef<HTMLDivElement>(null),frame=useRef<HTMLDivElement>(null);
  usePhonePreviewZoom(stage, phone, 'image');
  // Phone previews also need the paper colour sampled from the loaded image.
  const [natural,setNatural]=useState(()=>({
    ...(!phone && image.size ? image.size : {width:0,height:0}),lightPaper:false,
  }));
  const [viewport,setViewport]=useState(()=>({width:window.innerWidth,height:window.innerHeight}));
  const [maximized,setMaximized]=useState(initiallyMaximized);
  const [headerHeight,setHeaderHeight]=useState(36);
  const [zoom,setZoom]=useState<{value:number;detail:boolean}|null>(null),[failed,setFailed]=useState(false);
  const [format,setFormat]=useState<ImageExportFormat>('png'),[exporting,setExporting]=useState<'copy'|'download'|null>(null),[exportError,setExportError]=useState(''),[exportNotice,setExportNotice]=useState('');
  const formats=useMemo(()=>imageExportFormats({...image,mimeType:source.mimeType||image.mimeType}),[image,source.mimeType]);
  const preferred = phone ? 'original' : format;
  const selectedFormat=formats.some(option=>option.value===preferred)?preferred:'png';
  const exportController=useRef<AbortController|null>(null);
  useEffect(()=>()=>exportController.current?.abort(),[]);
  useLayoutEffect(()=>{
    const previous=document.activeElement instanceof HTMLElement?document.activeElement:null;
    frame.current?.focus({preventScroll:true});
    return ()=>{previous?.focus({preventScroll:true});};
  },[]);
  // Switching toolbars can unmount the focused button. Keep Escape working
  // without taking focus from another dialog opened above this preview.
  useLayoutEffect(()=>{
    if(document.activeElement===document.body)frame.current?.focus({preventScroll:true});
  },[phone]);
  useEffect(() => {
    if (!exportNotice) return;
    const timer = window.setTimeout(() => setExportNotice(''), 3000);
    return () => window.clearTimeout(timer);
  }, [exportNotice]);
  async function exportImageTo(destination:'copy'|'download',fileOnly=false) {
    if(exportController.current||!source.src)return;
    const controller=new AbortController();exportController.current=controller;setExporting(destination);setExportError('');setExportNotice('');
    try {
      const background=stage.current?getComputedStyle(stage.current).backgroundColor:undefined;
      const exportImage={...image,src:source.src,mimeType:source.mimeType};
      if(destination==='copy') {
        const clipboard=navigator.clipboard;
        if(!clipboard?.write||typeof ClipboardItem==='undefined') {
          throw new Error('当前页面无法写入图片剪贴板。可通过 HTTPS 打开、右键复制图片，或下载所选格式。');
        }
        const type=imageExportMimeType(exportImage,selectedFormat);
        const clipboardType=type&&(type==='image/png'||type==='text/plain'||ClipboardItem.supports?.(type)?type:`web ${type}`);
        if(!clipboardType||(clipboardType.startsWith('web ')&&!ClipboardItem.supports?.(clipboardType))) {
          throw new Error('浏览器无法复制所选格式。可选择 PNG 复制，或下载所选格式。');
        }
        const options={signal:controller.signal,background,quality:1};
        const data=imageExportBlob(exportImage,selectedFormat,options).then(blob=>{
          controller.signal.throwIfAborted();
          if(blob.type.split(';')[0]!==type)throw new Error('无法确认原图格式，请选择 PNG 或下载原图。');
          return blob.type===type?blob:blob.slice(0,blob.size,type);
        });
        const compatiblePng=clipboardType.startsWith('web image/');
        const representations:Record<string,Promise<Blob>>={[clipboardType]:data};
        if(compatiblePng)representations['image/png']=imageExportBlob(exportImage,'png',options);
        // Invoke the clipboard API during the click. The browser can await the export data.
        const write=async()=>clipboard.write([new ClipboardItem(representations)]);
        await Promise.all([write(),...Object.values(representations)]);
        if(!controller.signal.aborted) {
          const label=selectedFormat==='svg'?'SVG':formats.find(option=>option.value===selectedFormat)?.label;
          setExportNotice(`已复制 ${label}${compatiblePng?'（通用粘贴支持 PNG）':''}`);
        }
        return;
      }
      const {signal}=controller;
      const original=selectedFormat==='original'?source.blob:undefined;
      const name=imageExportName(image.name,selectedFormat,source.mimeType|| (isSvgImage(image)?'image/svg+xml':undefined));
      const read=()=>imageExportBlob(exportImage,selectedFormat,{signal,background});
      if(phone && touch && !fileOnly){
        setManualSave(false);
        if(!shareSupported){setManualSave(true);return;}
        try{
          const blob=original??await read();
          signal.throwIfAborted();
          const type=blob.type.split(';')[0]||imageExportMimeType(exportImage,selectedFormat);
          if(!blob.size||!type?.startsWith('image/')){setManualSave(true);return;}
          const payload={files:[new File([blob],imageExportName(image.name,selectedFormat,type),{type})]};
          if(!navigator.canShare(payload)){setManualSave(true);return;}
          await navigator.share(payload);
        }catch(error){
          if(!signal.aborted && (error as DOMException)?.name!=='AbortError')setManualSave(true);
        }
        return;
      }
      const result=await exportBlobToLocalFolder(()=>original?Promise.resolve(original):read(),name,{signal});
      if(!signal.aborted)setManualSave(false);
      if(!controller.signal.aborted&&result.kind!=='cancelled')setExportNotice(result.kind==='saved'?'图片已保存':'已开始下载图片');
    }catch(error){
      if(!controller.signal.aborted) {
        if(destination==='copy'&&error instanceof DOMException&&error.name==='NotAllowedError')setExportError('无法写入剪贴板，请检查浏览器权限，或下载所选格式。');
        else setExportError(error instanceof Error?error.message:destination==='copy'?'复制失败，请重试。':'图片下载失败，请重试。');
      }
    }finally{const active=!controller.signal.aborted;controller.abort();exportController.current=null;if(active)setExporting(null);}
  }
  useEffect(()=>{
    const measure=()=>setViewport({width:window.innerWidth,height:window.innerHeight});
    window.addEventListener('resize',measure);
    return ()=>window.removeEventListener('resize',measure);
  },[]);
  useLayoutEffect(()=>{
    // The toolbar can wrap on narrow screens. Measure it independently of the image.
    const header=stage.current?.parentElement?.querySelector<HTMLElement>('.conversation-image-preview-toolbar');
    if(!header)return;
    const measure=()=>setHeaderHeight(header.offsetHeight||36);
    measure();
    if(typeof ResizeObserver==='undefined')return;
    const observer=new ResizeObserver(measure);
    observer.observe(header,{box:'border-box'});
    return ()=>observer.disconnect();
  },[phone,natural.width,natural.height]);
  const [screen,setScreen] = useState<{width:number;height:number}>();
  useLayoutEffect(()=>{
    const el = stage.current;
    if (!phone || !el) return;
    const measure = () => {
      if (!el.clientWidth || !el.clientHeight) return;
      setScreen({width:el.clientWidth, height:el.clientHeight});
      setZoom(null);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return ()=>observer.disconnect();
  },[phone]);
  const availableWidth=Math.max(1,viewport.width-viewportGutter);
  const availableHeight=Math.max(1,viewport.height-viewportGutter-headerHeight-frameBottom);
  const baseWidth=Math.min(imageDialogWidth,availableWidth);
  const baseHeight=Math.min(560,viewport.height*.65,availableHeight);
  const fitWithin=(width:number,height:number)=>natural.width&&natural.height
    ? Math.min(Math.max(1,width-frameSides-imageInset)/natural.width,Math.max(1,height-imageInset)/natural.height)
    : 1;
  const fullFit=phone && natural.width && natural.height
    ? Math.min((screen?.width ?? viewport.width)/natural.width,(screen?.height ?? viewport.height)/natural.height)
    : fitWithin(availableWidth,availableHeight);
  const fit=Math.min(1,phone||maximized?fullFit:fitWithin(baseWidth,baseHeight));
  const scale=zoom?.detail?zoom.value:Math.min(zoom?.value??fit,fullFit);
  // The stage hugs the image. A wide dialog frame leaves empty sides around a tall picture.
  const displayedWidth=natural.width?Math.ceil(natural.width*scale):0;
  const displayedHeight=natural.height?Math.ceil(natural.height*scale):0;
  const stageWidth=displayedWidth?Math.min(displayedWidth,availableWidth):undefined;
  const stageHeight=displayedHeight?Math.min(displayedHeight,availableHeight):undefined;
  const stageScrolls=!!displayedWidth&&(displayedWidth>availableWidth+.5||displayedHeight>availableHeight+.5);

  // Keep the fitted margins fixed while zooming. Otherwise a short image
  // keeps centering itself vertically, moving the point under the fingers.
  const canvasStyle = phone && screen && natural.width ? {
    paddingInline: Math.max(0, screen.width - natural.width * fit) / 2,
    paddingBlock: Math.max(0, screen.height - natural.height * fit) / 2,
  } : undefined;
  const gestures = usePhoneImage(stage, phone && !!natural.width && !failed, scale, fit,
    value=>setZoom(value===fit ? null : {value,detail:true}),
    delta=>{if(!exporting)step?.(delta);}, ()=>{if(!exporting)onClose();});
  function changeZoom(direction:1|-1) {
    if (phone) {
      const value = Math.max(fit, Math.min(4, scale*(direction===1 ? 1.5 : 1/1.5)));
      setZoom(value===fit ? null : {value,detail:true});
      return;
    }
    let value=direction===1?Math.min(4,scale*1.25):Math.max(Math.min(.1,fit),scale/1.25);
    // Stop once at the last whole-image size before entering scrollable detail zoom.
    if(Math.abs(value-fullFit)<1e-9||(scale<fullFit&&value>fullFit)||(scale>fullFit&&value<fullFit))value=fullFit;
    if(direction===-1&&scale>fit&&value<=fit+1e-9)return setZoom(null);
    setZoom({value,detail:value>fullFit});
  }
  function previewKey(event:React.KeyboardEvent<HTMLDivElement>) {
    if(event.key==='Escape'){event.preventDefault();if(!exporting)onClose();return;}
    if(event.defaultPrevented||event.ctrlKey||event.metaKey||event.altKey||event.nativeEvent.isComposing||
      !(event.target instanceof Element)||event.target.closest('input,textarea,select,[contenteditable],[role="combobox"],[role="listbox"]')||
      event.target.closest('[role="dialog"]')!==event.currentTarget)return;
    const key=event.key.toLowerCase();
    if (phone && !exporting && count>1 && (key==='arrowleft'||key==='arrowright')) {
      event.preventDefault();step?.(key==='arrowleft'?-1:1);return;
    }
    if(key==='f'&&!event.repeat){event.preventDefault();setMaximized(value=>!value);return;}
    if(!natural.width||failed)return;
    if(key==='+'||key==='=')changeZoom(1);
    else if(key==='-')changeZoom(-1);
    else if(key==='0')setZoom(null);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
  const trace=useNodeTrace(image.trace);
  const loadFailed=failed||source.failed;
  const pending=!loadFailed && (!source.src||!natural.width);
  const exportDisabled=pending||loadFailed||!!exporting;
  const toolbar=!phone && (
    <div className="conversation-image-preview-toolbar" role="group" aria-label="图片缩放">
      <strong title={image.name}>{image.name}</strong>
      <span>{natural.width?`${natural.width} × ${natural.height}` :'正在加载…'}</span>
      <button type="button" disabled={!natural.width||scale<=Math.min(.1,fit)} aria-label="缩小图片" aria-keyshortcuts="-" title="缩小图片（-）" onClick={()=>changeZoom(-1)}><Minus size={15}/></button>
      <output aria-label="图片缩放比例">{Math.round(scale*100)}%</output>
      <button type="button" disabled={!natural.width||scale>=4} aria-label="放大图片" aria-keyshortcuts="Plus =" title={scale>=fullFit?'继续放大可滚动查看细节（+ 或 =）':'放大图片（+ 或 =）'} onClick={()=>changeZoom(1)}><Plus size={15}/></button>
      <button type="button" disabled={!natural.width} aria-keyshortcuts="0" title="适应窗口（0）"
        onPointerUp={event=>{
          // A browser may suppress the compatibility click immediately after a pinch.
          if (event.pointerType==='touch' && event.currentTarget.contains(document.elementFromPoint(event.clientX,event.clientY))) setZoom(null);
        }} onClick={()=>setZoom(null)}><Scan size={15}/>适应窗口</button>
      <ImageExportFormatPicker formats={formats} value={selectedFormat} disabled={!!exporting} onChange={value=>{setFormat(value);setExportNotice('');setExportError('');}}/>
      <button type="button" aria-label="复制图片" title="按原始尺寸复制" disabled={exportDisabled} onClick={()=>void exportImageTo('copy')}>{exporting==='copy'?<Loader2 size={15} className="animate-spin"/>:<Copy size={15}/>}复制</button>
      <button type="button" aria-label="下载图片" title="按原始尺寸下载" disabled={exportDisabled} onClick={()=>void exportImageTo('download')}>{exporting==='download'?<Loader2 size={15} className="animate-spin"/>:<Download size={15}/>}下载</button>
      <button type="button" aria-label={`关闭图片预览 · ${image.name}`} disabled={!!exporting} onClick={onClose}><X size={15}/>关闭</button>
    </div>
  );
  return createPortal(<div className="conversation-image-lightbox" data-loading={pending||undefined} data-paper={image.mermaidSource ? 'diagram' : natural.lightPaper ? 'light' : undefined} onMouseDown={event=>{if(!exporting&&(event.target===event.currentTarget||event.target===frame.current))onClose();}}>
    <div ref={frame} role="dialog" aria-busy={pending} aria-modal="true" aria-label={`图片预览 · ${image.name}`} tabIndex={-1} onKeyDown={previewKey}
      className={`conversation-image-lightbox-frame${maximized?' maximized':''}`}>
    {pending && <button type="button" className="conversation-image-loading" onClick={onClose}>正在加载图片… 取消</button>}
    {phone && <header className="phone-image-header">
      <strong className="truncate">{image.name}</strong>
      {count>1 && <span aria-live="polite">{index+1} / {count}</span>}
      {scale>fit && <button type="button" aria-label="适应窗口"
        onPointerUp={event=>{
          if (event.pointerType==='touch' && event.currentTarget.contains(document.elementFromPoint(event.clientX,event.clientY))) setZoom(null);
        }} onClick={()=>setZoom(null)}><Scan size={20}/></button>}
      <button type="button" aria-label="下载图片" disabled={exportDisabled}
        onPointerUp={event=>{
          // A gallery swipe can suppress the next compatibility click. Share
          // during the touch gesture and ignore only its synthesized click.
          if(event.pointerType!=='touch'||!event.isPrimary||exportDisabled||
             !event.currentTarget.contains(document.elementFromPoint(event.clientX,event.clientY)))return;
          lastTouchExport.current=event.timeStamp;
          void exportImageTo('download');
        }}
        onClick={event=>{
          if(event.detail && event.timeStamp-lastTouchExport.current<700)return;
          void exportImageTo('download');
        }}>
        {exporting?<Loader2 size={20} className="animate-spin"/>:<Download size={20}/>}
      </button>
      <button type="button" aria-label={`关闭图片预览 · ${image.name}`} disabled={!!exporting} onClick={onClose}><X size={23}/></button>
    </header>}
    <div ref={stage} {...gestures} className="conversation-image-preview-stage" style={!phone && stageWidth?{width:stageWidth,height:stageHeight,overflow:stageScrolls?'auto':'hidden'}:undefined} tabIndex={0} aria-label="图片预览区域">
      {loadFailed?<p role="alert">图片加载失败，请关闭后重试。</p>:source.src?<div className="conversation-image-preview-canvas" style={canvasStyle}>
        {trace.renderImage({src:source.src,alt:image.name,draggable:false,
          onLoad:event=>{
            const img = event.currentTarget;
            if(!img.naturalWidth||!img.naturalHeight)return setFailed(true);
            if(!phone && natural.width===img.naturalWidth && natural.height===img.naturalHeight)return;
            setNatural({width:img.naturalWidth,height:img.naturalHeight,
              lightPaper:phone && !image.mermaidSource && needsLightPaper(img)});
          },
          onError:()=>setFailed(true),style:natural.width?{width:natural.width*scale,height:natural.height*scale}:undefined})}
      </div>:null}
    </div>
    {toolbar}
    {trace.details}
    {phone && manualSave && <div className="phone-image-save" role="alert">
      <span>未能打开系统分享，可长按图片保存</span>
      <button type="button" disabled={exportDisabled} onClick={()=>void exportImageTo('download',true)}>下载文件</button>
    </div>}
    {exportError&&<p role="alert" className="conversation-image-export-error">{exportError}</p>}
    <p role="status" className="conversation-image-preview-hint">{exportNotice}</p>
    </div>
  </div>, document.body);
}

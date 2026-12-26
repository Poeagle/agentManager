import {useTouchPhone} from '../lib/phone-workspace';
import {lazy,Suspense,useEffect,useMemo,useRef,useState,type HTMLAttributes} from 'react';
import {Dialog} from './Dialog';
import {PanelRight,Maximize2,Loader2,Download} from 'lucide-react';
import {ApiError} from '../lib/api';
import {getConversationPathInfo,type PathInfo} from '../lib/file-preview';
import type {FileSourcePosition} from '../lib/document-links';
import {isWithinExplorerRoot} from '../lib/explorer-path';
import {exportBlobToLocalFolder} from '../lib/file-export';
import {PlainCodeBlock} from './MarkdownContent';
import {MarkdownFileView} from './MarkdownFileView';
import './ConversationFilePreview.css';
const FileExplorer=lazy(()=>import('./FileExplorer').then(module=>({default:module.FileExplorer})));
const PdfPreview=lazy(()=>import('./PdfPreview').then(module=>({default:module.PdfPreview})));
export interface ConversationPreviewFile {path:string;source?:string;rootPath:string;projectId:string|null;name:string;fileOnly?:boolean;position?:FileSourcePosition;fragment?:string;load?:(signal:AbortSignal)=>Promise<Response>}
interface PreviewProps {
  initialPath?:string|null;
  onPathChange?:(path:string|null)=>void;
  file:ConversationPreviewFile;onClose:()=>void;dock?:{left:number;top:number;width:number;height:number};onDock?:()=>void;canDock?:boolean}
/** Reuse the workspace's read-only tree and renderers without changing its tabs. */
export function ConversationFilePreview(props:PreviewProps) {
  const {file}=props;
  if(file.load)return <SharedFilePreview key={file.path} name={file.name} load={file.load} onClose={props.onClose}/>;
  return <ScopedFilePreview key={JSON.stringify([file.path,file.rootPath,file.projectId,!!file.fileOnly])} {...props}/>;
}

// Let the browser own scrolling, text selection and zoom. Dismiss only on
// the click that follows a short, stationary touch inside the document.
function usePhoneFileTap(enabled:boolean, onClose:()=>void):HTMLAttributes<HTMLDivElement> {
  const start=useRef<{x:number;y:number;time:number} | null>(null);
  if (!enabled) return {};
  function cancel() { start.current=null; }
  function isDocumentTarget(target:EventTarget) {
    return target instanceof Element && !target.closest(
      'a,button,label,select,input,textarea,summary,audio,video,iframe,[contenteditable=true],[role=button],[role=link],[role=tab],[role=slider]'
    ) && window.getSelection()?.isCollapsed!==false;
  }
  return {
    onPointerDownCapture(event) {
      start.current=event.pointerType==='touch' && event.isPrimary && isDocumentTarget(event.target)
        ? {x:event.clientX,y:event.clientY,time:event.timeStamp} : null;
    },
    onPointerMoveCapture(event) {
      const p=start.current;
      if (p && Math.hypot(event.clientX-p.x,event.clientY-p.y)>10) cancel();
    },
    onPointerCancelCapture:cancel,
    onContextMenuCapture:cancel,
    onClick(event) {
      const p=start.current;
      cancel();
      if (!p || event.defaultPrevented || event.timeStamp-p.time>500 || !isDocumentTarget(event.target)) return;
      // Header buttons and nested dialogs can bubble through React portals.
      if (event.target instanceof Node && event.currentTarget.contains(event.target)) onClose();
    },
  };
}

function SharedFilePreview({name,load,onClose}:{name:string;load:(signal:AbortSignal)=>Promise<Response>;onClose:()=>void}) {
  const pdf=/\.pdf$/i.test(name);
  const markdown=/\.(?:md|mdx|markdown)$/i.test(name);
  const text=markdown||/\.(?:txt|csv|tsv|json|log|xml|ya?ml|py|js|ts|dos|sql)$/i.test(name);
  const [preview,setPreview]=useState<string|Uint8Array|null>(null);
  const [loading,setLoading]=useState(pdf||text);
  const [error,setError]=useState('');
  const [downloading,setDownloading]=useState(false);
  const phone = useTouchPhone();
  const tap=usePhoneFileTap(phone,onClose);
  const [maximized,setMaximized]=useState(false);
  const downloadController=useRef<AbortController|null>(null);
  useEffect(()=>()=>{
    downloadController.current?.abort();
  },[]);
  useEffect(()=>{
    if(!pdf&&!text)return;
    const controller=new AbortController();
    void load(controller.signal).then(async response=>{
      const length=Number(response.headers.get('Content-Length'));
      if(length>(pdf?20:1)*1024*1024){
        await response.body?.cancel();
        return;
      }
      const data=pdf?new Uint8Array(await response.arrayBuffer()):await response.text();
      if(!controller.signal.aborted)setPreview(data);
    }).catch(()=>{if(!controller.signal.aborted)setError('附件预览失败。');}).finally(()=>{
      if(!controller.signal.aborted)setLoading(false);
    });
    return ()=>controller.abort();
  },[load,pdf,text]);
  async function download() {
    if(downloadController.current)return;
    const controller=new AbortController();
    downloadController.current=controller;
    setDownloading(true);
    setError('');
    try {
      await exportBlobToLocalFolder(()=>load(controller.signal),name,{signal:controller.signal});
    } catch {
      if(!controller.signal.aborted)setError('附件下载失败，请重试。');
    } finally {
      downloadController.current=null;
      if(!controller.signal.aborted)setDownloading(false);
    }
  }
  return <Dialog title={`文件预览 · ${name}`} size="image" onClose={onClose} className={phone?'phone-document':''} maximized={phone||maximized}
    onToggleMaximized={!phone&&preview!==null?()=>setMaximized(value=>!value):undefined}
    actions={<button type="button" className="conversation-preview-dock" onClick={()=>void download()} disabled={downloading}>
      <Download size={15}/>{downloading?'正在下载…':'下载文件'}
    </button>}>
    <div {...tap} className="min-h-0 flex-1 overflow-auto p-4 text-sm" style={phone||maximized?undefined:{maxHeight:'74dvh',height:preview instanceof Uint8Array?'74dvh':undefined}}>
      {loading?<p role="status">正在读取附件…</p>:typeof preview==='string'?(markdown
        ? <MarkdownFileView content={preview}/>
        : <PlainCodeBlock source={preview} language={name.split('.').at(-1) || 'text'}/>):preview?
        <Suspense fallback={<p role="status">正在加载 PDF…</p>}><PdfPreview data={preview}/></Suspense>:!error&&<p>下载文件后可在本地打开。</p>}
      {error&&<p role="alert">{error}</p>}
    </div>
  </Dialog>;
}

function ScopedFilePreview({file,onClose,dock,onDock,canDock=true,initialPath,onPathChange}:PreviewProps) {
  // Capture only on mount. Following a link in the reader must not trigger a second open.
  const [resumePath]=useState(initialPath);
  const rootPath=file.fileOnly?file.path:file.rootPath;
  const [tabsHost,setTabsHost]=useState<HTMLDivElement|null>(null);
  const [previewToolbarHost,setPreviewToolbarHost]=useState<HTMLDivElement|null>(null);
  const [result,setResult]=useState<{requestKey:string;info?:PathInfo;error?:string}|null>(null);
  const [revision,setRevision]=useState(0);
  const [maximizedFrom,setMaximizedFrom]=useState<'center'|'side'|null>(null);
  const allowed=isWithinExplorerRoot(file.path,rootPath);
  const requestKey=JSON.stringify([file.path,rootPath,file.projectId,file.fileOnly,revision]);
  useEffect(()=>{
    if(!allowed)return;
    const controller=new AbortController();
    void getConversationPathInfo(file.path,file.projectId,controller.signal).then(info=>{
      if(!controller.signal.aborted)setResult((info.type==='other'||file.fileOnly&&info.type!=='file')?{requestKey,error:'该路径不是普通文件或目录，暂不支持预览'}:{requestKey,info});
    }).catch(error=>{
      if(!controller.signal.aborted)setResult({requestKey,error:error instanceof ApiError&&error.status===404?'路径不存在或已被删除':error instanceof ApiError&&error.status===403?'没有权限访问此路径':error instanceof Error?error.message:'无法读取路径信息'});
    });
    return ()=>controller.abort();
  },[file.path,file.projectId,file.fileOnly,requestKey,allowed]);
  const current=!allowed?{error:'只能访问当前项目目录及其子目录',info:undefined}:result?.requestKey===requestKey?result:null;
  const directory=current?.info?.type==='directory';
  const info=current?.info;
  const request=useMemo(()=>{
    if(!info)return null;
    const root=info.type==='directory'?info.path:rootPath;
    if(resumePath&&resumePath!==info.path&&isWithinExplorerRoot(resumePath,root)){
      return {path:resumePath,key:Symbol()};
    }
    return info.type==='file'?{path:info.path,key:Symbol(),position:file.position,fragment:file.fragment}:null;
  },[info,rootPath,resumePath,file.position,file.fragment]);
  const dockLabel=dock?'居中显示':'显示到侧边';
  const phone = useTouchPhone();
  const tap=usePhoneFileTap(phone&&!directory&&!dock,onClose);
  const maximized=phone||maximizedFrom!==null;
  const fillPreview=dock||maximized;
  function toggleMaximized() {
    if(maximized) {
      setMaximizedFrom(null);
      if(maximizedFrom==='side'&&canDock)onDock?.();
    }else {
      setMaximizedFrom(dock?'side':'center');
      if(dock)onDock?.();
    }
  }
  return <Dialog title={`${directory?'目录':'文件'}预览 · ${file.name}`} size="image" onClose={onClose} dock={dock}
    maximized={maximized} onToggleMaximized={!phone&&info?toggleMaximized:undefined}
    className={[(directory?'':'conversation-file-preview-dialog'),phone?'phone-document':''].join(' ')}
    actions={<>
      {!directory&&<>
        <div ref={setTabsHost} className="conversation-file-preview-tabs" role="group" aria-label="预览文件"/>
        <div ref={setPreviewToolbarHost} className="conversation-file-preview-toolbar"/>
      </>}
      {!phone&&onDock&&<button type="button" className="conversation-preview-dock" onClick={()=>{setMaximizedFrom(null);onDock();}} disabled={!dock&&!canDock}
        aria-label={dockLabel} title={!canDock&&!dock?'窗口较窄，请使用居中预览':dockLabel}>
        {dock?<Maximize2 size={15}/>:<PanelRight size={15}/>}<span>{dockLabel}</span>
      </button>}
    </>}>
    <div {...tap} className={`conversation-file-preview-stage${directory?' conversation-directory-preview':''}`} style={{height:fillPreview?undefined:'min(74dvh,950px)',flex:fillPreview?1:undefined,minHeight:0,position:'relative',overflow:'hidden'}}>
      {!current&&<p role="status" className="flex items-center gap-2 p-4 text-sm"><Loader2 size={16} className="animate-spin"/>正在读取路径信息…</p>}
      {current?.error&&<div role="alert" className="p-4 text-sm"><p>{current.error}</p><code style={{overflowWrap:'anywhere'}}>{file.source||file.path}</code><br/><button type="button" className="mt-3 hover:underline" style={{color:'var(--accent)'}} onClick={()=>setRevision(value=>value+1)}>重新加载</button></div>}
      {current?.info&&<Suspense fallback={<p role="status" className="p-4">正在加载预览…</p>}><FileExplorer key={`${directory?'directory':'file'}:${directory?current.info.path:rootPath}`} rootPath={directory?current.info.path:rootPath} projectId={file.projectId||undefined} readOnly inPreviewDialog dockedPreview={!!dock} openFileRequest={request} onPathChange={onPathChange}
        workspace={directory?undefined:{treeHost:null,tabsHost,previewToolbarHost,editorActive:true,onActivate:()=>{},onEmpty:onClose}}/></Suspense>}
    </div>
  </Dialog>;
}

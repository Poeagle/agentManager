import type {ComposerCopy} from './composer-clipboard';
import {useEffect,useRef,useState} from 'react';
import {api} from './api';
import {readFileAsDataUrl,snapshotDroppedFile} from './file-data-url';
import {conversationClientId} from './conversation-timeline';
import {scheduleConversationUpload} from './conversation-upload-queue';
import type {ConversationAttachment,DraftAttachment} from './conversation-attachments';
import {packDirectory,readDroppedDirectory,type DirectoryFile,type DroppedEntry} from './directory-upload';
import {MAX_FILE_UPLOAD_BYTES,MAX_FILE_UPLOAD_MB} from './file-upload';

export function attachmentLimit(items:Pick<DraftAttachment,'kind'|'size'>[],answer=false) {
  const scope=answer?'本次回答':'每条消息';
  if(items.length>8)return answer?'本次回答合计最多支持 8 个附件':'每条消息最多支持 8 个附件';
  if(items.reduce((n,item)=>n+item.size,0)>MAX_FILE_UPLOAD_BYTES)return scope+`的附件合计最多 ${MAX_FILE_UPLOAD_MB} MB`;
  if(items.reduce((n,item)=>n+(item.kind==='image'?item.size:0),0)>10*1024*1024)return scope+'的图片合计最多 10 MB';
  return '';
}

export function useConversationAttachments(sessionId:string,initial:DraftAttachment[]=[]) {
  const [items,setItems]=useState<DraftAttachment[]>(initial),[error,setError]=useState('');
  const current=useRef(items),alive=useRef(true);
  const controllers=useRef(new Map<string,AbortController>()),urls=useRef(new Set<string>());
  const retries=useRef(new Map<string,()=>void>());
  useEffect(()=>{
    alive.current=true;const active=controllers.current,previews=urls.current,tasks=retries.current;
    return()=>{alive.current=false;for(const controller of active.values())controller.abort();active.clear();tasks.clear();for(const url of previews)URL.revokeObjectURL(url);previews.clear();};
  },[sessionId]);
  function publish(next:DraftAttachment[]) {current.current=next;if(alive.current)setItems(next);}
  function patch(id:string,change:Partial<DraftAttachment>) {publish(current.current.map(item=>item.id===id?{...item,...change}:item));}
  function remove(id:string) {
    controllers.current.get(id)?.abort();controllers.current.delete(id);
    retries.current.delete(id);
    const item=current.current.find(item=>item.id===id);if(item?.thumbnail){URL.revokeObjectURL(item.thumbnail);urls.current.delete(item.thumbnail);}
    publish(current.current.filter(item=>item.id!==id));
  }
  function imageThumbnail(file:File) {
    if(typeof URL.createObjectURL!=='function')return;
    const url=URL.createObjectURL(file);
    urls.current.add(url);
    return url;
  }
  function enqueue(files:File[],dropEntries?:Array<DroppedEntry|null|undefined>) {
    setError('');
    const directories=new Map<string,File[]>(),plain:Array<{file:File;entry?:DroppedEntry|null}>=[];
    for(const [index,file] of files.entries()){
      if(!file.webkitRelativePath){plain.push({file,entry:dropEntries?.[index]});continue;}
      const name=file.webkitRelativePath.split('/')[0],group=directories.get(name);
      if(group)group.push(file);
      else directories.set(name,[file]);
    }
    for(const [name,files] of directories)enqueueDirectory(name,async()=>files.map(file=>({path:file.webkitRelativePath,file})));
    for(const {file,entry} of plain) {
      const image=/^image\/(png|jpeg|gif|webp)$/i.test(file.type),name=file.name || (image?'截图.png':'文件');
      if(file.size>MAX_FILE_UPLOAD_BYTES){setError(`单个文件最多 ${MAX_FILE_UPLOAD_MB} MB`);continue;}
      const limit=attachmentLimit([...current.current,{kind:image?'image':'file',size:file.size}]);
      if(limit){setError(limit);if(current.current.length>=8)break;continue;}
      const id=conversationClientId(),controller=new AbortController();controllers.current.set(id,controller);
      const thumbnail=image&&!dropEntries?imageThumbnail(file):undefined;
      publish([...current.current,{id,name,kind:image?'image':'file',size:file.size,thumbnail,status:'queued'}]);

      // Desktop apps can expose a temporary file that disappears while the upload is queued.
      // Read it at drop time and use the same captured bytes for network retries.
      const reopen=entry?.name===file.name?entry.file?.bind(entry):undefined;
      const snapshot=dropEntries?snapshotDroppedFile(file,controller.signal,reopen).catch(()=>{
        if(!controller.signal.aborted&&alive.current) {
          patch(id,{status:'error',retryable:false,error:'无法读取拖入的文件。请移除这个附件，下载或另存为本地文件后重新拖入。'});
        }
        return null;
      }):undefined;
      upload(id,name,image,controller,async()=>snapshot??file,thumbnail);
    }
  }

  function upload(id:string,name:string,image:boolean,controller:AbortController,read:()=>Promise<File|null>,thumbnail?:string) {
    void scheduleConversationUpload(sessionId,async()=>{
      try {
        const signal=controller.signal;
        signal.throwIfAborted();
        const file=await read();
        if(!file||signal.aborted)return;
        retries.current.set(id,()=>enqueue([file]));
        patch(id,{status:'uploading',thumbnail:thumbnail??(image?imageThumbnail(file):undefined)});
        const uploaded=image
          ? await api.sessions.pasteImage(sessionId,await readFileAsDataUrl(file,signal),signal)
          : await api.sessions.pasteFile(sessionId,file,name,signal,
            fraction=>patch(id,{progress:Math.round(fraction*100)}));
        if(!signal.aborted&&alive.current){patch(id,{status:'ready',path:uploaded.path});retries.current.delete(id);}
      }catch(failure){
        if(!controller.signal.aborted&&alive.current)patch(id,{
          status:'error',retryable:retries.current.has(id)?undefined:false,
          error:failure instanceof Error?failure.message:'上传失败',
        });
      }finally{controllers.current.delete(id);}
    });
  }

  function paste(copy:ComposerCopy,replaced:string[],index:number,otherAnswers?:DraftAttachment[]) {
    const retained=current.current.filter(item=>!replaced.includes(item.id));
    const limit=attachmentLimit([...(otherAnswers??[]),...retained,...copy.attachments],!!otherAnswers);
    setError(limit);
    if(limit)return;
    const added=copy.attachments.map(({kind,name,size,path,offset}):DraftAttachment=>{
      const id=conversationClientId();
      const base={id,kind,name,size,offset};
      if(copy.sessionId===sessionId)return {...base,path,status:'ready'};

      // References belong to their source agent. Read with current permissions
      // and upload sequentially so the destination owns independent files.
      const controller=new AbortController();
      controllers.current.set(id,controller);
      upload(id,name,kind==='image',controller,async()=>{
        const response=await api.files.export(path,controller.signal,copy.projectId??undefined);
        const length=Number(response.headers.get('Content-Length')??NaN);
        const limit=attachmentLimit([...current.current.filter(item=>item.id!==id),{kind,size:length}]);
        if(!Number.isSafeInteger(length)||length<0||limit||(size&&size!==length)){
          await response.body?.cancel();
          throw Error(limit||'源附件已变化，请重新复制。');
        }
        patch(id,{size:length});
        const blob=await response.blob();
        if(blob.size!==length)throw Error('附件读取不完整，请重新复制。');
        const ext=path.split('.').pop()?.toLowerCase();
        const type=kind==='image'?'image/'+(ext==='jpg'?'jpeg':ext):'application/octet-stream';
        return new File([blob],name,{type});
      });
      return {...base,status:'queued'};
    });
    for(const id of replaced)remove(id);
    retained.splice(index,0,...added);
    publish(retained);
    return added;
  }
  function enqueueDirectory(name:string,read:(signal:AbortSignal)=>Promise<DirectoryFile[]>){
    setError('');if(current.current.length>=8){setError('每条消息最多支持 8 个附件');return;}
    const id=conversationClientId(),controller=new AbortController();controllers.current.set(id,controller);
    retries.current.set(id,()=>enqueueDirectory(name,read));
    publish([...current.current,{id,name:name+'.zip',kind:'file',size:0,status:'queued',progress:0}]);
    void scheduleConversationUpload(sessionId,async()=>{
      if(controller.signal.aborted)return;
      try{
        patch(id,{status:'packing',progress:0});
        const entries=await read(controller.signal);controller.signal.throwIfAborted();
        const file=await packDirectory(name,entries,controller.signal,progress=>{if(!controller.signal.aborted&&alive.current)patch(id,{progress});});
        if(file.size>100*1024*1024)throw Error('单个目录 ZIP 最多 100 MB');
        if(current.current.filter(item=>item.id!==id).reduce((sum,item)=>sum+item.size,0)+file.size>MAX_FILE_UPLOAD_BYTES)throw Error(`附件合计最多 ${MAX_FILE_UPLOAD_MB} MB`);
        patch(id,{status:'uploading',size:file.size,progress:0});
        const uploaded=await api.sessions.pasteFile(sessionId,file,file.name,controller.signal,
          fraction=>patch(id,{progress:Math.round(fraction*100)}));
        if(!controller.signal.aborted&&alive.current){patch(id,{status:'ready',path:uploaded.path});retries.current.delete(id);}
      }catch(error){if(!controller.signal.aborted&&alive.current)patch(id,{status:'error',error:error instanceof Error?error.message:'目录打包或上传失败'});}
      finally{controllers.current.delete(id);}
    });
  }
  function enqueueTransfer(transfer:DataTransfer,validateFiles?:(files:File[])=>string){
    const entries=Array.from(transfer.items||[]).filter(item=>item.kind==='file').map(item=>{
      const entry=item.webkitGetAsEntry?.() as DroppedEntry|null|undefined;
      return {entry,file:entry?.isDirectory?null:item.getAsFile()};
    });
    const hasDirectories=entries.some(({entry})=>entry?.isDirectory);
    const listed=Array.from(transfer.files);
    const fileItems=entries.flatMap(({entry,file})=>file?[{file,entry}]:[]);
    const useFileList=!hasDirectories&&listed.length>0;
    const files=useFileList?listed:fileItems.map(({file})=>file);
    const error=validateFiles?.(files);
    if(error){setError(error);return;}
    if(!hasDirectories){
      if(!files.length){
        setError('浏览器未收到可读取的文件。请先下载或另存为本地文件，再拖入。');
        return;
      }
      // FileList follows item order. If the counts differ, only pair entries
      // with the File returned by their own item.
      const dropEntries=useFileList
        ? entries.length===listed.length?entries.map(({entry})=>entry):[]
        : fileItems.map(({entry})=>entry);
      enqueue(files,dropEntries);
      return;
    }
    for(const {entry,file} of entries){
      if(entry?.isDirectory)enqueueDirectory(entry.name,signal=>readDroppedDirectory(entry,signal));
      else if(file)enqueue([file],[entry]);
    }
  }
  // Keep sent previews alive until acknowledgement so a failed send can put
  // the original attachments back without uploading them again.
  function take(ids:string[]) {const selected=current.current.filter(item=>ids.includes(item.id));publish(current.current.filter(item=>!ids.includes(item.id)));return selected;}
  function restore(saved:DraftAttachment[]) {publish([...saved.filter(item=>!current.current.some(value=>value.id===item.id)),...current.current]);}
  function release(saved:DraftAttachment[]) {for(const item of saved)if(item.thumbnail&&!current.current.some(value=>value.id===item.id)){URL.revokeObjectURL(item.thumbnail);urls.current.delete(item.thumbnail);}}
  function retry(id:string,offset?:number){const index=current.current.findIndex(item=>item.id===id&&item.status==='error'),task=retries.current.get(id);if(index<0||!task)return;const previous=current.current[index],known=new Set(current.current.map(item=>item.id));remove(id);task();const replacement=current.current.find(item=>!known.has(item.id));if(replacement){const next=current.current.filter(item=>item.id!==replacement.id);next.splice(index,0,{...replacement,offset:offset??previous.offset});publish(next);}}
  return {items,error,paste,enqueue,enqueueTransfer,remove,retry,take,restore,release,hasDraft:()=>current.current.length>0,clear:(ids:string[])=>{for(const id of ids)remove(id);},uploading:items.some(item=>['queued','uploading','packing'].includes(item.status)),failed:items.some(item=>item.status==='error'),values:()=>current.current.filter(item=>item.status==='ready' && item.path).map(item=>({kind:item.kind,name:item.name,path:item.path!})) as ConversationAttachment[]};
}

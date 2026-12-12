import {ConversationImagePreviewRoot,useConversationImagePreview,useConversationFilePreview,useConversationImageHover,useConversationLocalFiles,useConversationAttachmentLoader} from './ConversationImagePreview';
import {useRef} from 'react';
import {Paperclip,FolderOpen} from 'lucide-react';
import {api} from '../lib/api';
import {attachmentLabel, type ConversationAttachment} from '../lib/conversation-attachments';


export function ConversationAttachmentPicker({disabled,onFiles,label='对话',accept}:{label?:string;disabled:boolean;onFiles:(files:File[])=>void;accept?:string}) {
  const input=useRef<HTMLInputElement>(null),directory=useRef<HTMLInputElement>(null);
  function select(event: React.ChangeEvent<HTMLInputElement>) {
    onFiles(Array.from(event.currentTarget.files || []));
    event.currentTarget.value = '';
  }
  const action = accept ? '添加图片' : '上传图片或文件';
  return <>
    <input ref={input} type="file" multiple hidden accept={accept} aria-label={`选择${label}附件`} disabled={disabled} onChange={select}/>
    {!accept && <input ref={directory} type="file" multiple hidden {...{webkitdirectory:''}} aria-label={`选择${label}目录`} disabled={disabled} onChange={select}/>}
    <button type="button" className="session-chat-attach" aria-label={action} title={action} disabled={disabled} onClick={()=>input.current?.click()}><Paperclip size={17}/></button>
    {!accept && <button type="button" className="session-chat-attach" aria-label="上传目录" title="选择目录，平台自动打包为 ZIP" disabled={disabled} onClick={()=>directory.current?.click()}><FolderOpen size={17}/></button>}
  </>;
}

export function ConversationMessageAttachments({items,projectId,onOpenFile,projectPath,text}:{text?:string;items:ConversationAttachment[];projectId:string|null;projectPath?:string;onOpenFile?:(path:string)=>void}) {
  return <ConversationImagePreviewRoot><MessageAttachments text={text} items={items} projectId={projectId} projectPath={projectPath} onOpenFile={onOpenFile}/></ConversationImagePreviewRoot>;
}
function MessageAttachments({items,projectId,projectPath,text}:{text?:string;items:ConversationAttachment[];projectId:string|null;projectPath?:string;onOpenFile?:(path:string)=>void}) {
  const preview=useConversationImagePreview(),previewFile=useConversationFilePreview(),hover=useConversationImageHover();
  const allowLocalFiles=useConversationLocalFiles();
  const loadShared=useConversationAttachmentLoader();
  if(!items.length)return text||null;
  const body=text??'';const ordered=items.map((item,index)=>({item,index,offset:Math.min(body.length,Math.max(0,item.offset??body.length))})).sort((a,b)=>a.offset-b.offset||a.index-b.index);
  return <span className="session-chat-message-attachments">{ordered.map(({item,index,offset},position)=>{
  const prefix=body.slice(position?ordered[position-1].offset:0,offset);
  const key=`${loadShared?item.name:item.path}-${index}`;
  if(!allowLocalFiles&&!loadShared)return <span key={key}>{prefix}<span className="session-chat-message-attachment" title={item.name}>{item.kind === 'file' ? attachmentLabel(items, index) : item.name}</span></span>;
  const load=loadShared && ((signal:AbortSignal)=>loadShared(item.path,signal));
  const image={src:load?item.path:api.files.previewUrl(item.path,projectId||undefined),name:item.name,load};
  const showHover=(anchor:HTMLElement)=>{if(item.kind==='image')hover?.show(image,anchor);};
  return <span key={key}>{prefix}<button type="button" className="session-chat-message-attachment" title={item.kind==='image'?undefined:item.name} aria-label={`打开附件 ${item.name}`} onMouseEnter={event=>showHover(event.currentTarget)} onMouseLeave={()=>hover?.hide()} onFocus={event=>showHover(event.currentTarget)} onBlur={()=>hover?.hide()} onClick={()=>item.kind==='image'?preview?.(image):previewFile?.({path:item.path,rootPath:load?'':projectPath||item.path.slice(0,item.path.lastIndexOf('/'))||'/',projectId,name:item.name,fileOnly:true,load})}>
    {attachmentLabel(items, index)}
  </button></span>;})}{body.slice(ordered.at(-1)?.offset??0)}</span>;
}

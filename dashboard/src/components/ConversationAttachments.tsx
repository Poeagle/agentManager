import {ConversationImagePreviewRoot,MessageDetailImage,useConversationImagePreview,useConversationFilePreview,useConversationImageHover,useConversationLocalFiles,useConversationAttachmentLoader} from './ConversationImagePreview';
import {useRef,type ReactNode} from 'react';
import {Plus,Paperclip,FolderOpen} from 'lucide-react';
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
    <button type="button" className="session-chat-attach" aria-label={action} title={action} disabled={disabled} onClick={()=>input.current?.click()}>{accept?<Plus size={23}/>:<Paperclip size={17}/>}</button>
    {!accept && <button type="button" className="session-chat-attach" aria-label="上传目录" title="选择目录，平台自动打包为 ZIP" disabled={disabled} onClick={()=>directory.current?.click()}><FolderOpen size={17}/></button>}
  </>;
}

type MessageAttachmentProps = {
  text?:string;
  items:ConversationAttachment[];
  projectId:string|null;
  projectPath?:string;
  onOpenFile?:(path:string)=>void;
  detail?:boolean;
};

export function ConversationMessageAttachments(props:MessageAttachmentProps) {
  return <ConversationImagePreviewRoot><MessageAttachments {...props}/></ConversationImagePreviewRoot>;
}
function MessageAttachments({items,projectId,projectPath,text,detail}:MessageAttachmentProps) {
  const preview=useConversationImagePreview(),previewFile=useConversationFilePreview(),hover=useConversationImageHover();
  const allowLocalFiles=useConversationLocalFiles();
  const loadShared=useConversationAttachmentLoader();
  if(!items.length)return text||null;
  const body=text??'';const ordered=items.map((item,index)=>({item,index,offset:Math.min(body.length,Math.max(0,item.offset??body.length))})).sort((a,b)=>a.offset-b.offset||a.index-b.index);
  const content:ReactNode[]=[];
  let images:ReactNode[]=[];
  let cursor=0;
  function flushImages() {
    if (!images.length) return;
    content.push(<span key={`images-${content.length}`} className="message-detail-images" role="group" aria-label="消息图片">{images}</span>);
    images=[];
  }
  for (const {item,index,offset} of ordered) {
    const prefix=body.slice(cursor,offset);
    const textBefore=images.length ? prefix.replace(/^\s*\n/,'') : prefix;
    cursor=offset;
    const key=`${item.path}-${index}`;
    if (detail && item.kind==='image' && (allowLocalFiles||loadShared)) {
      if (prefix.trim()) {
        flushImages();
        content.push(textBefore.trimEnd());
      }
      images.push(<MessageDetailImage key={key} path={item.path} name={item.name} projectId={projectId}/>);
      continue;
    }
    flushImages();
    content.push(textBefore);
    if (!allowLocalFiles&&!loadShared) {
      content.push(<span key={key} className="session-chat-message-attachment" title={item.name}>{item.kind === 'file' ? attachmentLabel(items, index) : item.name}</span>);
      continue;
    }
    const load=loadShared && ((signal:AbortSignal)=>loadShared(item.path,signal));
    const image={src:load?item.path:api.files.previewUrl(item.path,projectId||undefined),name:item.name,load};
    const showHover=(anchor:HTMLElement)=>{if(item.kind==='image')hover?.show(image,anchor);};
    content.push(<button key={key} type="button" className="session-chat-message-attachment" title={item.kind==='image'?undefined:item.name}
      aria-label={`打开附件 ${item.name}`} onMouseEnter={event=>showHover(event.currentTarget)} onMouseLeave={()=>hover?.hide()}
      onFocus={event=>showHover(event.currentTarget)} onBlur={()=>hover?.hide()}
      onClick={()=>item.kind==='image'?preview?.(image):previewFile?.({path:item.path,rootPath:load?'':projectPath||item.path.slice(0,item.path.lastIndexOf('/'))||'/',projectId,name:item.name,fileOnly:true,load})}>
      {attachmentLabel(items, index)}
    </button>);
  }
  const suffix=body.slice(cursor);
  const trailingText=images.length?suffix.replace(/^\s*\n/,''):suffix;
  flushImages();
  return <span className="session-chat-message-attachments">{content}{trailingText}</span>;
}

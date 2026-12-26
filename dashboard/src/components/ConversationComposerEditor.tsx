import {useImperativeHandle,useLayoutEffect,useRef} from 'react';
import {api} from '../lib/api';

import {attachmentLabel, type DraftAttachment} from '../lib/conversation-attachments';
import {useConversationImagePreview,useConversationFilePreview,useConversationImageHover} from './ConversationImagePreview';
import {composerAttachmentPositions,composerPlainText} from '../lib/conversation-composer';
const SPACE='\u200b';
function rangeAtTextOffset(root:HTMLElement,offset:number) {
  const range=document.createRange(),walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT,{acceptNode:node=>node.parentElement?.closest('[data-attachment-id]')?NodeFilter.FILTER_REJECT:NodeFilter.FILTER_ACCEPT});
  let remaining=Math.max(0,offset),node:Node|null;
  while((node=walker.nextNode())) {
    const raw=node.textContent||'',visible=raw.replaceAll(SPACE,'');
    if(remaining<=visible.length&&visible.length){let index=0,count=0;while(index<raw.length&&count<remaining){if(raw[index]!==SPACE)count++;index++;}range.setStart(node,index);range.collapse(true);return range;}
    remaining-=visible.length;
  }
  range.selectNodeContents(root);range.collapse(false);return range;
}
export function ConversationComposerEditor({value,items,disabled,placeholder,projectId,projectPath,onChange,onRemove,onRetry,onFiles,onSubmit,onDirectSubmit,insertRef,snapshotRef,label='发送给当前 Agent 的消息'}:{label?:string;insertRef?:{current:((text:string)=>void)|null};snapshotRef?:{current:(()=>Map<string,number>)|null};value:string;items:DraftAttachment[];disabled:boolean;placeholder:string;projectId:string|null;projectPath?:string;onChange:(value:string)=>void;onRemove:(id:string)=>void;onRetry?:(id:string,offset?:number)=>void;onFiles:(files:File[])=>void;onSubmit?:()=>void;onDirectSubmit?:()=>void}) {
  const root=useRef<HTMLDivElement>(null),composing=useRef(false),known=useRef(new Set<string>()),savedRange=useRef<Range|null>(null);
  const preview=useConversationImagePreview(),filePreview=useConversationFilePreview(),hover=useConversationImageHover();
  function rememberCaret(){const selection=window.getSelection(),node=root.current;if(node&&selection?.rangeCount&&node.contains(selection.anchorNode))savedRange.current=selection.getRangeAt(0).cloneRange();}
  function syncText(){const node=root.current;if(!node)return;const ids=new Set([...node.querySelectorAll<HTMLElement>('[data-attachment-id]')].map(token=>token.dataset.attachmentId!));for(const id of known.current)if(!ids.has(id))onRemove(id);for(const token of node.querySelectorAll<HTMLElement>('[data-attachment-id]'))if(!items.some(item=>item.id===token.dataset.attachmentId))token.remove();onChange(composerPlainText(node));}
  useLayoutEffect(()=>{
    const node=root.current;if(!node||composing.current)return;if(snapshotRef)snapshotRef.current=()=>composerAttachmentPositions(node);
    if(composerPlainText(node)!==value){node.textContent=value;savedRange.current=null;}
    let insertion=savedRange.current?.cloneRange();if(!insertion||!node.contains(insertion.startContainer)){insertion=document.createRange();insertion.selectNodeContents(node);insertion.collapse(false);}
    const container=insertion.startContainer instanceof HTMLElement?insertion.startContainer:insertion.startContainer.parentElement;const atom=container?.closest('[data-attachment-id]');if(atom){insertion.setStartAfter(atom);insertion.collapse(true);}
    const added=items.some(item=>!known.current.has(item.id));
    for(const token of node.querySelectorAll<HTMLElement>('[data-attachment-id]'))if(!items.some(item=>item.id===token.dataset.attachmentId))token.remove();
    let last:HTMLElement|undefined;
    for(const [index,item] of items.entries()) {
      let token=[...node.querySelectorAll<HTMLElement>('[data-attachment-id]')].find(value=>value.dataset.attachmentId===item.id);
      if(!token){
        if(item.offset!==undefined){const positions=composerAttachmentPositions(node),sameOffset=[...node.querySelectorAll<HTMLElement>('[data-attachment-id]')].filter(value=>positions.get(value.dataset.attachmentId!)===item.offset).at(-1);insertion=rangeAtTextOffset(node,item.offset);if(sameOffset){insertion.setStartAfter(sameOffset);insertion.collapse(true);}}
        token=document.createElement('span');token.contentEditable='false';token.dataset.attachmentId=item.id;token.className='session-chat-inline-attachment';token.setAttribute('role','group');const preview=document.createElement('button');preview.type='button';preview.dataset.attachmentPreview='';preview.className='session-chat-inline-attachment-preview';const remove=document.createElement('button');remove.type='button';remove.dataset.attachmentRemove='';remove.className='session-chat-inline-attachment-remove';token.append(preview,remove);const fragment=document.createDocumentFragment();fragment.append(document.createTextNode(SPACE),token,document.createTextNode(SPACE));insertion.deleteContents();insertion.insertNode(fragment);insertion.setStartAfter(token);insertion.collapse(true);}
      const preview=token.querySelector<HTMLButtonElement>('[data-attachment-preview]')!,remove=token.querySelector<HTMLButtonElement>('[data-attachment-remove]')!;
      preview.textContent=`${attachmentLabel(items, index)}${item.status==='queued'?'（排队中）':item.status==='packing'?`（打包中 ${item.progress||0}%）`:item.status==='uploading'?(item.progress===undefined?'（上传中）':`（上传中 ${item.progress}%）`):item.status==='error'?'（处理失败）':''}`;
      if (item.kind === 'image' && item.thumbnail?.startsWith('blob:')) {
        preview.style.setProperty('--draft-image', `url("${item.thumbnail}")`);
        preview.dataset.thumbnail = 'true';
      } else {
        preview.style.removeProperty('--draft-image');
        delete preview.dataset.thumbnail;
      }
      preview.setAttribute('aria-label',`${item.kind==='image'?'预览待发送图片':'预览待发送文件'} ${item.name}`);preview.title=item.name;preview.dataset.status=item.status;
      remove.setAttribute('aria-label',`移除附件 ${item.name}`);remove.title=`移除 ${item.name}`;remove.disabled=disabled;
      token.setAttribute('aria-label',`附件 ${item.name}`);token.dataset.status=item.status;last=token;
    }
    known.current=new Set(items.map(item=>item.id));
    if(added&&last&&!disabled){node.focus({preventScroll:true});const range=document.createRange();range.setStartAfter(last);range.collapse(true);const selection=window.getSelection();selection?.removeAllRanges();selection?.addRange(range);savedRange.current=range.cloneRange();}
  },[value,items,disabled,snapshotRef]);
  function open(token:HTMLElement){hover?.hide();const item=items.find(item=>item.id===token.dataset.attachmentId);if(!item)return;if(item.kind==='image'){const src=item.thumbnail||(item.path?api.files.previewUrl(item.path,projectId||undefined):undefined);if(src)preview?.({src,name:item.name});}else if(item.path&&projectPath)filePreview?.({path:item.path,rootPath:projectPath,projectId,name:item.name,fileOnly:true});}
  function insert(text:string) {
    const node=root.current,selection=window.getSelection();
    if(!node||!selection)return;
    node.focus();
    const range=selection.rangeCount&&node.contains(selection.anchorNode)?selection.getRangeAt(0):document.createRange();
    if(!node.contains(range.startContainer)){range.selectNodeContents(node);range.collapse(false);}
    range.deleteContents();
    // Keep a caret position on the line after a trailing newline.
    const textNode=document.createTextNode(text.endsWith('\n')?text+SPACE:text);
    range.insertNode(textNode);
    range.setStart(textNode,text.length);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    syncText();
  }
  useImperativeHandle(insertRef, () => (text:string) => {
    const node=root.current;
    if(!node||disabled||composing.current)return;
    // Dictation goes through the same editor path as paste, keeping attachment positions.
    node.focus({preventScroll:true});
    if(!text)return;
    const range=savedRange.current?.cloneRange() ?? document.createRange();
    if(!node.contains(range.startContainer)||!range.collapsed){
      range.selectNodeContents(node);
      range.collapse(false);
    }
    const selection=window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    insert(text);
    rememberCaret();
  });
  function deleteToken(event:React.KeyboardEvent<HTMLDivElement>){
    const node=root.current,selection=window.getSelection();if(!node||!selection)return;
    const target=event.target instanceof HTMLElement?event.target.closest<HTMLElement>('[data-attachment-id]'):null;
    let token=target;
    const caret=selection.rangeCount?selection.getRangeAt(0):document.createRange();
    if(!token&&selection.isCollapsed){const atoms=[...node.querySelectorAll<HTMLElement>('[data-attachment-id]')];if(event.key==='Backspace')atoms.reverse();for(const atom of atoms){try{const relation=caret.comparePoint(atom,0);if(event.key==='Backspace'?relation>=0:relation<=0)continue;const between=document.createRange();if(event.key==='Backspace'){between.setStartAfter(atom);between.setEnd(caret.startContainer,caret.startOffset);}else{between.setStart(caret.startContainer,caret.startOffset);between.setEndBefore(atom);}const fragment=between.cloneContents();if(!(fragment.textContent||'').replaceAll(SPACE,'')&&!fragment.querySelector('[data-attachment-id]')){token=atom;break;}}catch{/* Caret and token can move during an IME update. */}}}
    if(!token)return;event.preventDefault();removeToken(token);
  }
  function removeToken(token:HTMLElement){const node=root.current,selection=window.getSelection();if(!node||!selection||disabled)return;hover?.hide();const parent=token.parentNode!,offset=[...parent.childNodes].indexOf(token);const id=token.dataset.attachmentId!;token.remove();onRemove(id);known.current.delete(id);node.focus({preventScroll:true});const next=document.createRange();next.setStart(parent,Math.min(offset,parent.childNodes.length));next.collapse(true);selection.removeAllRanges();selection.addRange(next);onChange(composerPlainText(node));
  }
  return <><div ref={root} className="session-chat-editor" role="textbox" aria-label={label} aria-multiline="true" aria-keyshortcuts={onDirectSubmit?"Control+Enter Meta+Enter":undefined} aria-disabled={disabled} contentEditable={!disabled} suppressContentEditableWarning tabIndex={disabled?-1:0} spellCheck={false} data-placeholder={placeholder}
    onInput={()=>{if(!composing.current)syncText();rememberCaret();}} onKeyUp={rememberCaret} onMouseUp={rememberCaret} onBlur={rememberCaret}
    onCompositionStart={()=>{composing.current=true;}} onCompositionEnd={()=>{composing.current=false;syncText();}}
    onMouseOver={event=>{if(event.target instanceof HTMLElement&&event.target.closest('[data-attachment-remove]')){hover?.hide();return;}const token=event.target instanceof HTMLElement?event.target.closest<HTMLElement>('[data-attachment-id]'):null;if(!token)return;const item=items.find(item=>item.id===token.dataset.attachmentId);if(item?.kind==='image'){const src=item.thumbnail||(item.path?api.files.previewUrl(item.path,projectId||undefined):undefined);if(src)hover?.show({src,name:item.name},token);}}} onMouseOut={()=>hover?.hide()}
    onClick={event=>{const target=event.target instanceof HTMLElement?event.target:null,token=target?.closest<HTMLElement>('[data-attachment-id]');if(!token)return;event.preventDefault();if(target?.closest('[data-attachment-remove]'))removeToken(token);else open(token);}}
    onPaste={event=>{event.preventDefault();if(disabled)return;const files=Array.from(event.clipboardData.files);if(files.length){rememberCaret();onFiles(files);}else insert(event.clipboardData.getData('text/plain'));}}
    onDrop={event=>{if(!Array.from(event.dataTransfer.types).includes('Files')){event.preventDefault();if(!disabled)insert(event.dataTransfer.getData('text/plain'));}}}
    onKeyDown={event=>{if(disabled||event.nativeEvent.isComposing||composing.current)return;if(event.target instanceof HTMLElement&&event.target.closest('[data-attachment-remove]'))return;if(event.key==='Enter'&&(event.ctrlKey||event.metaKey)&&onDirectSubmit){event.preventDefault();if(!event.repeat)onDirectSubmit();return;}const token=event.target instanceof HTMLElement?event.target.closest<HTMLElement>('[data-attachment-id]'):null;if(token&&(event.key==='Enter'||event.key===' ')){event.preventDefault();open(token);return;}if(['Backspace','Delete'].includes(event.key))deleteToken(event);else if(event.key==='Enter'){event.preventDefault();if(event.shiftKey||!onSubmit)insert('\n');else onSubmit();}else if((event.ctrlKey||event.metaKey)&&['b','i','u'].includes(event.key.toLowerCase()))event.preventDefault();}}
  />{items.some(item=>item.error)&&<div role="alert" className="session-chat-error">{items.filter(item=>item.error).map(item=><p key={item.id}>{item.name}：{item.error}{onRetry&&item.retryable!==false&&<button type="button" disabled={disabled} onClick={()=>onRetry(item.id,root.current?composerAttachmentPositions(root.current).get(item.id):undefined)} aria-label={`重试上传 ${item.name}`}>重试上传</button>}</p>)}</div>}</>;
}

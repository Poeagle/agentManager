import {useState} from 'react';import{fireEvent,render,screen}from'@testing-library/react';import{describe,it,expect,vi}from'vitest';
import {ConversationComposerEditor} from '../src/components/ConversationComposerEditor';
import {composerPlainText} from '../src/lib/conversation-composer';
import {ConversationImagePreviewRoot} from '../src/components/ConversationImagePreview';

import type {DraftAttachment} from '../src/lib/conversation-attachments';
vi.mock('../src/lib/api',()=>({api:{files:{previewUrl:(path:string)=>path}}}));
const first:DraftAttachment={id:'one',kind:'image',name:'first.png',size:100,status:'ready',path:'/project/one.png'},second:DraftAttachment={...first,id:'two',name:'second.png',path:'/project/two.png'};
function mount(){const submit=vi.fn();function Harness(){const [text,setText]=useState('我的问题'),[items,setItems]=useState([first,second]);return <ConversationImagePreviewRoot><ConversationComposerEditor value={text} items={items} disabled={false} placeholder="输入" projectId="p" projectPath="/project" onChange={setText} onRemove={id=>setItems(current=>current.filter(item=>item.id!==id))} onFiles={()=>{}} onSubmit={submit}/></ConversationImagePreviewRoot>;}render(<Harness/>);return submit;}
function caret(node:Node,offset:number){const selection=window.getSelection()!,range=document.createRange();range.setStart(node,offset);range.collapse(true);selection.removeAllRanges();selection.addRange(range);}
describe('attachment text in the composer',()=>{
 it('keeps the filename ending and the full accessible name without changing the submitted text', () => {
   const name = '季度报告-2026-各地区客户数据汇总-修订版-12月.xlsx';
   const item: DraftAttachment = {...first, kind: 'file', name};
   render(<ConversationComposerEditor value="正文" items={[item]} disabled={false} placeholder="输入" projectId="p"
     onChange={vi.fn()} onRemove={vi.fn()} onFiles={vi.fn()} onSubmit={vi.fn()} />);
   const file = screen.getByRole('button', {name: `预览待发送文件 ${name}`});
   expect(file).toHaveTextContent(/^季度报告.*….*12月\.xlsx$/);
   expect(file).toHaveAttribute('title', name);
   expect(composerPlainText(screen.getByRole('textbox'))).toBe('正文');
 });
 it('uses the latest committed text and callbacks when removing an existing token',()=>{
  const oldChange=vi.fn(),oldRemove=vi.fn(),onChange=vi.fn(),onRemove=vi.fn();
  const props={value:'原文',items:[first],disabled:false,placeholder:'输入',projectId:'p',onFiles:()=>{},onSubmit:()=>{}};
  const view=render(<ConversationComposerEditor {...props} onChange={oldChange} onRemove={oldRemove}/>);
  view.rerender(<ConversationComposerEditor {...props} value="更新后的正文" onChange={onChange} onRemove={onRemove}/>);
  fireEvent.click(screen.getByRole('button',{name:'移除附件 first.png'}));
  expect(onRemove).toHaveBeenCalledExactlyOnceWith('one');expect(onChange).toHaveBeenCalledExactlyOnceWith('更新后的正文');
  expect(oldChange).not.toHaveBeenCalled();expect(oldRemove).not.toHaveBeenCalled();
 });
 it('previews the local image after upload when a thumbnail is available',()=>{
  const item={...first,thumbnail:'blob:local-image'};
  render(<ConversationImagePreviewRoot><ConversationComposerEditor value="" items={[item]} disabled={false} placeholder="输入" projectId="p" projectPath="/project" onChange={()=>{}} onRemove={()=>{}} onFiles={()=>{}} onSubmit={()=>{}}/></ConversationImagePreviewRoot>);
  fireEvent.click(screen.getByRole('button',{name:'预览待发送图片 first.png'}));
  expect(screen.getByRole('img',{name:'first.png'})).toHaveAttribute('src','blob:local-image');
 });
 it('removes an attachment with its desktop button while keeping the text and the next attachment',()=>{
  const submit=mount(),editor=screen.getByRole('textbox');fireEvent.click(screen.getByRole('button',{name:'移除附件 first.png'}));
  expect(screen.queryByRole('button',{name:'预览待发送图片 first.png'})).not.toBeInTheDocument();expect(screen.getByRole('button',{name:'预览待发送图片 second.png'})).toHaveTextContent('图片 1');expect(composerPlainText(editor)).toBe('我的问题');expect(submit).not.toHaveBeenCalled();
 });
 it('shows ordered atomic text, opens preview and deletes the focused token with Backspace',()=>{
  mount();const editor=screen.getByRole('textbox');expect(composerPlainText(editor)).toBe('我的问题');const token=screen.getByRole('button',{name:'预览待发送图片 first.png'});expect(token).toHaveTextContent('图片 1');expect(screen.getByRole('button',{name:'预览待发送图片 second.png'})).toHaveTextContent('图片 2');expect(screen.getAllByRole('button',{name:/移除附件/})).toHaveLength(2);fireEvent.click(token);const dialog=screen.getByRole('dialog');fireEvent.keyDown(dialog,{key:'Escape'});fireEvent.keyDown(token,{key:'Backspace'});expect(screen.queryByRole('button',{name:'预览待发送图片 first.png'})).not.toBeInTheDocument();expect(screen.getByRole('button',{name:'预览待发送图片 second.png'})).toHaveTextContent('图片 1');expect(composerPlainText(editor)).toBe('我的问题');
 });
 it('deletes the atom next to the caret without changing ordinary message text',()=>{
  mount();const editor=screen.getByRole('textbox'),token=screen.getByRole('button',{name:'预览待发送图片 second.png'}).closest('[data-attachment-id]')!,parent=token.parentNode!;caret(parent,Array.from(parent.childNodes).indexOf(token)+1);fireEvent.keyDown(editor,{key:'Backspace'});expect(screen.queryByRole('button',{name:'预览待发送图片 second.png'})).not.toBeInTheDocument();expect(composerPlainText(editor)).toBe('我的问题');const firstToken=screen.getByRole('button',{name:'预览待发送图片 first.png'}).closest('[data-attachment-id]')!;caret(firstToken.parentNode!,Array.from(firstToken.parentNode!.childNodes).indexOf(firstToken));fireEvent.keyDown(editor,{key:'Delete'});expect(editor.querySelectorAll('[data-attachment-id]')).toHaveLength(0);
 });
 it('inserts an uploaded image at the caret between ordinary text without a block wrapper',()=>{
  function Harness({items=[]}:{items?:DraftAttachment[]}){return <ConversationComposerEditor value="前文后文" items={items} disabled={false} placeholder="输入" projectId="p" onChange={()=>{}} onRemove={()=>{}} onFiles={()=>{}} onSubmit={()=>{}}/>;}const view=render(<Harness/>);const editor=screen.getByRole('textbox');caret(editor.firstChild!,2);fireEvent.mouseUp(editor);view.rerender(<Harness/>);view.rerender(<Harness items={[first]}/>);expect(editor.textContent?.replaceAll('\u200b','')).toBe('前文图片 1后文');expect(editor.querySelector('[data-attachment-line]')).toBeNull();expect(composerPlainText(editor)).toBe('前文后文');
 });
 it('keeps IME Enter from sending and pastes HTML as plain text',()=>{
  const submit=mount(),editor=screen.getByRole('textbox');fireEvent.compositionStart(editor);fireEvent.keyDown(editor,{key:'Enter',isComposing:true});expect(submit).not.toHaveBeenCalled();fireEvent.compositionEnd(editor);caret(editor.firstChild!,4);fireEvent.paste(editor,{clipboardData:{files:[],getData:()=>'<img src=x onerror=bad>'}});expect(editor.querySelector('img')).toBeNull();expect(composerPlainText(editor)).toContain('<img src=x onerror=bad>');fireEvent.keyDown(editor,{key:'Enter'});expect(submit).toHaveBeenCalledOnce();
 });
});

it('does not send on the IME confirmation Enter after compositionend',()=>{
  const submit=mount(),editor=screen.getByRole('textbox');
  fireEvent.compositionStart(editor);
  fireEvent.compositionEnd(editor);
  fireEvent.keyDown(editor,{key:'Enter',keyCode:229,isComposing:false});
  expect(submit).not.toHaveBeenCalled();
  fireEvent.keyDown(editor,{key:'Enter',keyCode:13});
  expect(submit).toHaveBeenCalledTimes(1);
});

it('recovers the committed draft on blur when the keyboard omits compositionend',()=>{
  const onChange=vi.fn();
  render(<ConversationComposerEditor value="" items={[]} disabled={false} placeholder="输入" projectId="p"
    onChange={onChange} onRemove={vi.fn()} onFiles={vi.fn()} />);
  const editor=screen.getByRole('textbox');
  editor.focus();
  fireEvent.compositionStart(editor);
  editor.textContent='xian liao';
  fireEvent.input(editor,{isComposing:true});
  expect(onChange).not.toHaveBeenCalled();
  editor.textContent='闲聊';
  editor.blur();
  expect(onChange).toHaveBeenLastCalledWith('闲聊');
});

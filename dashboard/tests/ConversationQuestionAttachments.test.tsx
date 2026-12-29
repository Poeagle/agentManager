import {act,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {beforeEach,describe,expect,it,vi} from 'vitest';
import {ConversationAsyncQuestion} from '../src/components/ConversationInteraction';
import {api,type ConversationMessage} from '../src/lib/api';
import {decodeQuestionReply} from '../src/lib/conversation-question-reply';
import {packDirectory} from '../src/lib/directory-upload';
vi.mock('../src/lib/directory-upload',async()=>({...await vi.importActual('../src/lib/directory-upload'),packDirectory:vi.fn()}));
const question:ConversationMessage={id:'ask',role:'assistant',text:'',timestamp:null,async_questions:[{id:'native-question',title:'补充截图或日志',options:null}]};
const context={sessionId:'session',projectId:'project',projectPath:'/project',enabled:true};
function mount(reply=vi.fn().mockResolvedValue(undefined),message=question,enabled=true,canAnswer=true){return render(<ConversationAsyncQuestion message={message} agentName="Agent" storageKey="attachment-question" connected canAnswer={canAnswer} attachmentContext={{...context,enabled}} onReply={reply} onRaw={()=>{}} onMinimize={()=>{}}/>);}
const file=(name='report.txt')=>new File(['log'],name,{type:'text/plain'});
function paste(files:File[],label='补充截图或日志'){fireEvent.paste(screen.getByRole('textbox',{name:label}),{clipboardData:{files,getData:()=>''}});}
beforeEach(()=>{sessionStorage.clear();vi.spyOn(api.sessions,'pasteFile').mockImplementation(async(_id,_data,name)=>({path:'/project/.agentmanager/pastes/'+name}));vi.spyOn(api.sessions,'pasteImage').mockResolvedValue({path:'/project/.agentmanager/pastes/screenshot.png'});});
describe('question reply attachments',()=>{
 it('does not rewrite the saved draft for directory progress-only updates',async()=>{
  let progress!:(percent:number)=>void,finish!:(file:File)=>void;
  vi.mocked(packDirectory).mockImplementation(async(_name,_entries,_signal,changed)=>{progress=changed;return new Promise<File>(resolve=>{finish=resolve;});});
  mount();const save=vi.spyOn(Storage.prototype,'setItem'),source=file();Object.defineProperty(source,'webkitRelativePath',{value:'data/report.txt'});
  fireEvent.change(screen.getByLabelText('选择回答目录'),{target:{files:[source]}});await waitFor(()=>expect(packDirectory).toHaveBeenCalledOnce());
  const before=save.mock.calls.filter(([key])=>key==='attachment-question').length;
  try {
   for(let i=1;i<=30;i++)act(()=>progress(i));
   expect(save.mock.calls.filter(([key])=>key==='attachment-question')).toHaveLength(before);
  }finally{await act(async()=>finish(new File(['zip'],'data.zip',{type:'application/zip'})));}
  await waitFor(()=>expect(screen.getByRole('button',{name:'预览待发送文件 data.zip'})).toHaveAttribute('data-status','ready'));
  expect(save.mock.calls.filter(([key])=>key==='attachment-question')).toHaveLength(before+1);expect(sessionStorage.getItem('attachment-question')).toContain('data.zip');
 });
 it('shares upload work across answer fields and canceling an active upload releases the next field',async()=>{
  vi.mocked(api.sessions.pasteFile).mockImplementation(async(_id,_data,name,signal)=>{
   if(name==='first.txt')await new Promise<void>((_resolve,reject)=>signal?.addEventListener('abort',()=>reject(new DOMException('canceled','AbortError')),{once:true}));
   return {path:'/project/.agentmanager/pastes/'+name};
  });
  mount(vi.fn(),{...question,async_questions:[{id:'one',title:'问题一',options:null},{id:'two',title:'问题二',options:null}]});
  paste([file('first.txt')],'问题一');paste([file('second.txt')],'问题二');await waitFor(()=>expect(api.sessions.pasteFile).toHaveBeenCalledOnce());
  expect(screen.getByRole('button',{name:'预览待发送文件 second.txt'})).toHaveTextContent('排队中');fireEvent.click(screen.getByRole('button',{name:'移除附件 first.txt'}));
  await waitFor(()=>expect(screen.getByRole('button',{name:'预览待发送文件 second.txt'})).toHaveAttribute('data-status','ready'));expect(api.sessions.pasteFile).toHaveBeenCalledTimes(2);expect(screen.queryByRole('button',{name:'移除附件 first.txt'})).not.toBeInTheDocument();
 });
 it('restores the attachment position inside a text answer after reopening the question',async()=>{
  const view=mount();const editor=screen.getByRole('textbox',{name:'补充截图或日志'});editor.textContent='前文后文';fireEvent.input(editor);
  const range=document.createRange();range.setStart(editor.firstChild!,2);range.collapse(true);const selection=window.getSelection()!;selection.removeAllRanges();selection.addRange(range);fireEvent.mouseUp(editor);paste([file()]);
  await waitFor(()=>expect(screen.getByRole('button',{name:'预览待发送文件 report.txt'})).toHaveAttribute('data-status','ready'));
  expect(editor.textContent?.replaceAll('\u200b','')).toBe('前文report.txt后文');view.unmount();mount();const restored=screen.getByRole('textbox',{name:'补充截图或日志'});
  expect(restored.textContent?.replaceAll('\u200b','')).toBe('前文report.txt后文');expect(api.sessions.pasteFile).toHaveBeenCalledOnce();
 });
 it('pastes images and files, waits for uploads and submits them in the same answer',async()=>{
  let finish!:(value:{path:string})=>void;vi.mocked(api.sessions.pasteImage).mockReturnValue(new Promise(resolve=>{finish=resolve;}));const reply=vi.fn().mockResolvedValue(undefined);mount(reply);
  paste([new File(['png'],'screenshot.png',{type:'image/png'}),file()]);
  const submit=screen.getByRole('button',{name:'提交回答'});await waitFor(()=>expect(api.sessions.pasteImage).toHaveBeenCalledOnce());expect(submit).toBeDisabled();
  await act(async()=>finish({path:'/project/.agentmanager/pastes/screenshot.png'}));await waitFor(()=>expect(submit).toBeEnabled());
  await act(async()=>fireEvent.click(submit));expect(reply).toHaveBeenCalledOnce();
  expect(decodeQuestionReply(reply.mock.calls[0][0])?.answers[0]).toMatchObject({question_id:'native-question',answer:expect.stringContaining('screenshot.png、report.txt')});
  expect(reply.mock.calls[0][1]).toEqual([{kind:'image',name:'screenshot.png',path:'/project/.agentmanager/pastes/screenshot.png'},{kind:'file',name:'report.txt',path:'/project/.agentmanager/pastes/report.txt'}]);
 });
 it('captures a dropped file exposed only through data transfer items',async()=>{
  mount();
  const dropped=file('报告.docx');
  fireEvent.drop(screen.getByRole('textbox',{name:'补充截图或日志'}),{
   dataTransfer:{types:['Files'],files:[],items:[{kind:'file',getAsFile:()=>dropped}]},
  });
  await waitFor(()=>expect(screen.getByRole('button',{name:'预览待发送文件 报告.docx'})).toHaveAttribute('data-status','ready'));
  expect(api.sessions.pasteFile).toHaveBeenCalledOnce();
 });
 it('reopens the same dropped file if its original snapshot cannot be read',async()=>{
  mount();
  const filename='测试报告.xlsx';
  const payload=new Uint8Array([0x50,0x4b,0,0x80,0xff]);
  const dropped=new File([payload],filename);
  const reopened=new File([payload],filename,{lastModified:dropped.lastModified+1000});
  const open=vi.fn((done:(file:File)=>void)=>done(reopened));
  const read=vi.spyOn(FileReader.prototype,'readAsArrayBuffer').mockImplementationOnce(()=>{
   throw new DOMException('The file changed','NotReadableError');
  });
  try{
   fireEvent.drop(screen.getByRole('textbox',{name:'补充截图或日志'}),{
    dataTransfer:{types:['Files'],files:[dropped],items:[{
     kind:'file',getAsFile:()=>dropped,webkitGetAsEntry:()=>({name:filename,isDirectory:false,file:open}),
    }]},
   });
   await waitFor(()=>expect(screen.getByRole('button',{name:`预览待发送文件 ${filename}`})).toHaveAttribute('data-status','ready'));
   expect(open).toHaveBeenCalledOnce();
   expect(api.sessions.pasteFile).toHaveBeenCalledOnce();
   const uploaded=vi.mocked(api.sessions.pasteFile).mock.calls[0][1] as File;
   expect(uploaded.name).toBe(filename);
   expect(new Uint8Array(await uploaded.arrayBuffer())).toEqual(payload);
  }finally{read.mockRestore();}
 });
 it('shows how to recover from an unreadable drop without offering a doomed upload retry',async()=>{
  mount();
  const read=vi.spyOn(FileReader.prototype,'readAsArrayBuffer').mockImplementationOnce(()=>{
   throw new DOMException('File unavailable','NotReadableError');
  });
  try{
   fireEvent.drop(screen.getByRole('textbox',{name:'补充截图或日志'}),{
    dataTransfer:{types:['Files'],files:[file()]},
   });
   expect(await screen.findByRole('alert')).toHaveTextContent('无法读取拖入的文件。请移除这个附件，下载或另存为本地文件后重新拖入。');
   expect(screen.queryByRole('button',{name:'重试上传 report.txt'})).not.toBeInTheDocument();
   expect(api.sessions.pasteFile).not.toHaveBeenCalled();
   fireEvent.click(screen.getByRole('button',{name:'移除附件 report.txt'}));
   expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  }finally{read.mockRestore();}
 });
 it('retries failed uploads and restores a rejected answer after remount without uploading again',async()=>{
  vi.mocked(api.sessions.pasteFile).mockRejectedValueOnce(new Error('网络中断'));const reply=vi.fn().mockRejectedValueOnce(new Error('回答未受理')).mockResolvedValue(undefined);const view=mount(reply);paste([file()]);
  await screen.findByRole('button',{name:'重试上传 report.txt'});expect(screen.getByRole('button',{name:'提交回答'})).toBeDisabled();fireEvent.click(screen.getByRole('button',{name:'重试上传 report.txt'}));
  await waitFor(()=>expect(screen.getByRole('button',{name:'提交回答'})).toBeEnabled());expect(document.querySelectorAll('[data-attachment-id]')).toHaveLength(1);
  await act(async()=>fireEvent.click(screen.getByRole('button',{name:'提交回答'})));expect(await screen.findByRole('alert')).toHaveTextContent('回答未受理');view.unmount();mount(reply);
  await waitFor(()=>expect(screen.getByRole('button',{name:'提交回答'})).toBeEnabled());await act(async()=>fireEvent.click(screen.getByRole('button',{name:'提交回答'})));
  expect(api.sessions.pasteFile).toHaveBeenCalledTimes(2);expect(reply).toHaveBeenCalledTimes(2);expect(reply.mock.calls[1]).toEqual(reply.mock.calls[0]);
 });
 it('enforces one attachment budget across multiple question fields',async()=>{
  mount(vi.fn(),{...question,async_questions:[{id:'one',title:'问题一',options:null},{id:'two',title:'问题二',options:null}]});
  paste(Array.from({length:5},(_,i)=>file(`one-${i}.txt`)),'问题一');paste(Array.from({length:4},(_,i)=>file(`two-${i}.txt`)),'问题二');
  expect(await screen.findByText('本次回答合计最多支持 8 个附件')).toBeVisible();expect(screen.getByRole('button',{name:'提交回答'})).toBeDisabled();
 });
 it('accepts 500 MB in an answer and enforces the total across question fields',async()=>{
  mount(vi.fn(),{...question,async_questions:[{id:'one',title:'问题一',options:null},{id:'two',title:'问题二',options:null}]});
  const second=screen.getByRole('textbox',{name:'问题二'});second.textContent='补充说明';fireEvent.input(second);
  const large=file('large.zip');Object.defineProperty(large,'size',{value:500*1024*1024});paste([large],'问题一');
  await waitFor(()=>expect(screen.getByRole('button',{name:'提交回答'})).toBeEnabled());
  paste([file('extra.txt')],'问题二');
  expect(await screen.findByText('本次回答的附件合计最多 500 MB')).toBeVisible();expect(screen.getByRole('button',{name:'提交回答'})).toBeEnabled();
  expect(screen.queryByRole('button',{name:'预览待发送文件 extra.txt'})).not.toBeInTheDocument();
  expect(api.sessions.pasteFile).toHaveBeenCalledOnce();
 });
 it.each([false,true])('respects provider capabilities and readonly access (canAnswer %s)',async canAnswer=>{
  mount(vi.fn(),question,!canAnswer,canAnswer);paste([file()]);await act(async()=>{});expect(api.sessions.pasteFile).not.toHaveBeenCalled();expect(api.sessions.pasteImage).not.toHaveBeenCalled();
  if(canAnswer)expect(screen.getByRole('alert')).toHaveTextContent('不支持附件');
 });
});

function copySelection(editor:HTMLElement,range?:Range){
 const selection=window.getSelection()!,selected=range??document.createRange();
 if(!range)selected.selectNodeContents(editor);
 selection.removeAllRanges();selection.addRange(selected);
 const formats=new Map<string,string>();
 const clipboardData={files:[],setData:(type:string,value:string)=>formats.set(type,value),getData:(type:string)=>formats.get(type)??''};
 fireEvent.copy(editor,{clipboardData});
 return {clipboardData,formats};
}

it('copies mixed content between answer fields and replaces a selection without uploading again',async()=>{
 const view=mount(vi.fn(),{...question,async_questions:[{id:'one',title:'问题一',options:null},{id:'two',title:'问题二',options:null}]});
 const [source,target]=screen.getAllByRole('textbox');
 source.textContent='前文\n后文';fireEvent.input(source);
 window.getSelection()!.collapse(source.firstChild!,2);fireEvent.mouseUp(source);
 paste([new File(['png'],'截图.png',{type:'image/png'}),file()],'问题一');
 await waitFor(()=>expect(source.querySelectorAll('[data-attachment-id][data-status="ready"]')).toHaveLength(2));
 const {clipboardData,formats}=copySelection(source);
 expect(clipboardData.getData('text/plain')).toBe('前文[截图.png][report.txt]\n后文');
 expect([...formats.values()].join('')).not.toMatch(/\/project|blob:|data:image/);
 target.textContent='甲替换乙';fireEvent.input(target);
 target.focus();window.getSelection()!.setBaseAndExtent(target.firstChild!,1,target.firstChild!,3);
 fireEvent.paste(target,{clipboardData});
 expect(target.textContent?.replaceAll('\u200b','')).toBe('甲前文图片 1report.txt\n后文乙');
 expect(target.querySelectorAll('[data-attachment-id]')).toHaveLength(2);
 const range=document.createRange();range.selectNode(source.querySelectorAll('[data-attachment-id]')[1]);
 const justFile=copySelection(source,range);
 expect(justFile.clipboardData.getData('text/plain')).toBe('[report.txt]');
 target.focus();window.getSelection()!.selectAllChildren(target);
 fireEvent.paste(target,{clipboardData:justFile.clipboardData});
 expect(target.textContent?.replaceAll('\u200b','')).toBe('report.txt');
 expect(target.querySelectorAll('[data-attachment-id]')).toHaveLength(1);
 expect(source.querySelectorAll('[data-attachment-id]')).toHaveLength(2);
 expect(api.sessions.pasteImage).toHaveBeenCalledOnce();expect(api.sessions.pasteFile).toHaveBeenCalledOnce();
 view.unmount();
});

it('keeps the target intact when copying would exceed the shared answer budget',async()=>{
 mount(vi.fn(),{...question,async_questions:[{id:'a',title:'甲',options:null},{id:'b',title:'乙',options:null}]});
 const [a,b]=screen.getAllByRole('textbox');
 paste(Array.from({length:5},(_,i)=>file(i+'.txt')),'甲');
 await waitFor(()=>expect(a.querySelectorAll('[data-attachment-id][data-status="ready"]')).toHaveLength(5));
 const {clipboardData}=copySelection(a);
 b.textContent='保留原文';fireEvent.input(b);
 b.focus();window.getSelection()!.selectAllChildren(b);
 fireEvent.paste(b,{clipboardData});
 expect(b.textContent).toBe('保留原文');
 expect(await screen.findByText('本次回答合计最多支持 8 个附件')).toBeVisible();
 // Replacing the originals counts only the final five.
 a.focus();window.getSelection()!.selectAllChildren(a);
 fireEvent.paste(a,{clipboardData});
 expect(a.querySelectorAll('[data-attachment-id]')).toHaveLength(5);
 expect(api.sessions.pasteFile).toHaveBeenCalledTimes(5);
});

it('restores from the HTML marker but never turns external markup or a filename alone into a file',async()=>{
 mount();
 const editor=screen.getByRole('textbox');
 paste([file('示例.txt')]);
 await waitFor(()=>expect(editor.querySelector('[data-attachment-id]')).toHaveAttribute('data-status','ready'));
 editor.focus();window.getSelection()!.collapse(editor,0);
 fireEvent.keyDown(editor,{key:'a',metaKey:true});
 expect(window.getSelection()!.getRangeAt(0).cloneContents().querySelectorAll('[data-attachment-id]')).toHaveLength(1);
 const {formats,clipboardData}=copySelection(editor);
 for(const key of formats.keys())if(!key.startsWith('text/'))formats.delete(key);
 fireEvent.click(screen.getByRole('button',{name:'移除附件 示例.txt'}));
 fireEvent.paste(editor,{clipboardData});
 expect(editor.querySelectorAll('[data-attachment-id]')).toHaveLength(1);
 fireEvent.click(screen.getByRole('button',{name:'移除附件 示例.txt'}));
 formats.set('text/html','<span data-octoally-copy="'+'0'.repeat(32)+'"><img src="bad"></span>');
 fireEvent.paste(editor,{clipboardData});
 expect(editor.textContent?.replaceAll('\u200b','')).toBe('[示例.txt]');
 expect(editor.querySelector('img,[data-attachment-id]')).toBeNull();
 expect(api.sessions.pasteFile).toHaveBeenCalledOnce();
});

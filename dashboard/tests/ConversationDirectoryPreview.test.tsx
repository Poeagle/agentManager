import {act,fireEvent,render,screen,waitFor} from '@testing-library/react';
import {beforeAll,beforeEach,describe,expect,it,vi} from 'vitest';
import * as phoneWorkspace from '../src/lib/phone-workspace';
import {ConversationFilePreview} from '../src/components/ConversationFilePreview';
import {api,ApiError,fetchJSON} from '../src/lib/api';
import {startExportTransfer} from '../src/lib/export-transfer';
vi.mock('../src/lib/export-transfer',async()=>({...await vi.importActual('../src/lib/export-transfer'),startExportTransfer:vi.fn()}));
vi.mock('../src/lib/api',async()=>{
 const actual=await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
 return {...actual,fetchJSON:vi.fn(),api:{...actual.api,files:{...actual.api.files,list:vi.fn(),read:vi.fn()}}};
});
// Load the real lazy preview outside individual query timeouts under parallel suites.
beforeAll(async()=>{await import('../src/components/FileExplorer');});
const file={path:'/project/reports',rootPath:'/project',projectId:'project-1',name:'reports'};
const entry=(name:string,type:'file'|'directory')=>({name,type,size:10,extension:type==='file'?'md':'',modified_at:'2026-11-03T01:00:00Z'});
beforeEach(()=>{
 vi.clearAllMocks();vi.mocked(fetchJSON).mockResolvedValue({path:file.path,type:'directory'});
 vi.mocked(api.files.list).mockImplementation(async path=>({path,files:path===file.path?[entry('nested','directory')]:path===file.path+'/nested'?[entry('README.md','file')]:[]}));
 vi.mocked(api.files.read).mockImplementation(async path=>({path,content:'# 目录中的说明',extension:'md',size:25}));
});
it('only dismisses a shared document on a plain phone tap, leaving controls and selections usable',async()=>{
 const phone=vi.spyOn(phoneWorkspace,'useTouchPhone').mockReturnValue(true);
 const onClose=vi.fn();
 const load=async()=>new Response('# 共享附件正文');
 const tap=(target:HTMLElement)=>{
  fireEvent(target,Object.assign(new MouseEvent('pointerdown',{bubbles:true}),{pointerType:'touch',isPrimary:true}));
  fireEvent.click(target);
 };
 const selection=window.getSelection()!;
 try {
  render(<ConversationFilePreview file={{...file,name:'report.md',load}} onClose={onClose}/>);
  const heading=await screen.findByRole('heading',{name:'共享附件正文'});
  selection.selectAllChildren(heading);
  tap(heading);
  selection.removeAllRanges();
  tap(screen.getByRole('button',{name:'查看源码'}));
  tap(screen.getByRole('button',{name:'返回预览'}));
  expect(onClose).not.toHaveBeenCalled();
  tap(screen.getByRole('heading',{name:'共享附件正文'}));
  expect(onClose).toHaveBeenCalledTimes(1);
 } finally {
  selection.removeAllRanges();
  phone.mockRestore();
 }
});

describe('directory conversation previews',()=>{
 it('checks only the visible dock, stops late reads and hides files after access is revoked',async()=>{
  const path='/project/README.md';
  const props={file:{...file,path,name:'README.md'},onClose:()=>{}};
  const dock={left:0,top:0,width:500,height:650};
  vi.mocked(fetchJSON).mockResolvedValue({path,type:'file',version:'a'});
  vi.mocked(api.files.read).mockResolvedValue({path,content:'# 初稿',extension:'md',size:10,version:'a'});
  const view=render(<ConversationFilePreview {...props} dock={dock}/>);
  expect(await screen.findByRole('heading',{name:'初稿'})).toBeVisible();
  await waitFor(()=>expect(fetchJSON).toHaveBeenCalledTimes(2));
  expect(api.files.read).toHaveBeenCalledTimes(1);
  const visibility=vi.spyOn(document,'hidden','get').mockReturnValue(true);
  try {
    fireEvent(document,new Event('visibilitychange'));
    expect(fetchJSON).toHaveBeenCalledTimes(2);
    vi.mocked(fetchJSON).mockResolvedValue({path,type:'file',version:'b'});
    let resolveRead!:(data:Awaited<ReturnType<typeof api.files.read>>)=>void;
    vi.mocked(api.files.read).mockImplementationOnce(()=>new Promise(resolve=>{resolveRead=resolve;}));
    visibility.mockReturnValue(false);
    fireEvent(document,new Event('visibilitychange'));
    await waitFor(()=>expect(api.files.read).toHaveBeenCalledTimes(2));
    const [target,project,options]=vi.mocked(api.files.read).mock.calls[1];
    expect([target,project]).toEqual([path,'project-1']);
    view.rerender(<ConversationFilePreview {...props}/>);
    expect(options?.signal?.aborted).toBe(true);
    await act(async()=>resolveRead({path,content:'# 过期读取',extension:'md',size:15,version:'b'}));
    expect(screen.getByRole('heading',{name:'初稿'})).toBeVisible();
    vi.mocked(fetchJSON).mockRejectedValueOnce(new ApiError('Forbidden',403));
    view.rerender(<ConversationFilePreview {...props} dock={dock}/>);
    expect(await screen.findByRole('alert')).toHaveTextContent('没有权限');
    expect(screen.queryByRole('heading',{name:'初稿'})).toBeNull();
  } finally {visibility.mockRestore();}
 });
 it('clears the visible file immediately when its authorization scope changes',async()=>{
  const path='/project/README.md';vi.mocked(fetchJSON).mockResolvedValue({path,type:'file'});
  const props={file:{...file,path,name:'README.md'},onClose:()=>{}};
  const view=render(<ConversationFilePreview {...props}/>);
  expect(await screen.findByRole('heading',{name:'目录中的说明'})).toBeVisible();
  const reject:Array<(error:Error)=>void>=[];
  vi.mocked(fetchJSON).mockImplementation(()=>new Promise((_resolve,fail)=>{reject.push(fail);}));
  view.rerender(<ConversationFilePreview {...props} file={{...props.file,projectId:'other-project'}}/>);
  expect(screen.queryByRole('heading',{name:'目录中的说明'})).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('正在读取路径信息');
  // Returning before the intervening request completes must not reuse its old result.
  view.rerender(<ConversationFilePreview {...props}/>);
  expect(screen.queryByRole('heading',{name:'目录中的说明'})).not.toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('正在读取路径信息');
  await act(async()=>{for(const fail of reject)fail(new ApiError('Forbidden',403));});
  expect(await screen.findByRole('alert')).toHaveTextContent('没有权限访问此路径');
  expect(api.files.read).not.toHaveBeenCalledWith(path,'other-project');
 });
 it('previews an external attachment with project authorization and no directory listing',async()=>{
  const path='/platform/attachments/project/pastes/paste-report.md';
  vi.mocked(fetchJSON).mockResolvedValue({path,type:'file'});
  render(<ConversationFilePreview file={{path,rootPath:'/project',projectId:'project-1',name:'report.md',fileOnly:true}} onClose={()=>{}}/>);
  expect(await screen.findByRole('heading',{name:'目录中的说明'},{timeout:3000})).toBeVisible();
  expect(fetchJSON).toHaveBeenCalledWith(`/files/stat?path=${encodeURIComponent(path)}&project_id=project-1`,expect.anything());
  expect(api.files.read).toHaveBeenCalledWith(path,'project-1');expect(api.files.list).not.toHaveBeenCalled();
 });
 it('expands folders lazily and opens a file without trying to read the directory as a file',async()=>{
  render(<ConversationFilePreview file={file} onClose={()=>{}}/>);
  const folder=await screen.findByText('nested');expect(screen.getByRole('dialog',{name:'目录预览 · reports'})).toBeVisible();expect(api.files.read).not.toHaveBeenCalled();expect(api.files.list).toHaveBeenCalledTimes(1);
  fireEvent.click(folder);const readme=await screen.findByText('README.md');expect(api.files.list).toHaveBeenCalledWith('/project/reports/nested',true,'project-1');fireEvent.click(readme);
  expect(await screen.findByRole('heading',{name:'目录中的说明'},{timeout:3000})).toBeVisible();expect(api.files.read).toHaveBeenCalledExactlyOnceWith('/project/reports/nested/README.md','project-1');expect(screen.queryByRole('button',{name:'上传文件',exact:true})).not.toBeInTheDocument();expect(screen.queryByText('Path is not a file')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button',{name:'下载原文件'}));expect(startExportTransfer).toHaveBeenCalledExactlyOnceWith({path:'/project/reports/nested/README.md',name:'README.md',isDirectory:false,projectId:'project-1'});
  fireEvent.click(screen.getByTitle('Close'));expect(screen.getByRole('dialog',{name:'目录预览 · reports'})).toBeVisible();expect(screen.getByText('nested')).toBeVisible();
 });
 it('shows empty directories without a download error',async()=>{
  vi.mocked(api.files.list).mockResolvedValue({path:file.path,files:[]});render(<ConversationFilePreview file={file} onClose={()=>{}}/>);expect(await screen.findByText('No files found')).toBeVisible();expect(api.files.read).not.toHaveBeenCalled();expect(screen.queryByText('下载原文件')).not.toBeInTheDocument();
 });
 it('opens an authorized external file through unscoped read-only APIs',async()=>{
  const path='/data/other/readme.md';vi.mocked(fetchJSON).mockResolvedValue({path,type:'file'});
  render(<ConversationFilePreview file={{path,rootPath:'/data/other',projectId:null,name:'readme.md'}} onClose={()=>{}}/>);
  expect(await screen.findByRole('heading',{name:'目录中的说明'},{timeout:3000})).toBeVisible();expect(api.files.read).toHaveBeenCalledWith(path);
  expect(screen.queryByRole('button',{name:'上传文件',exact:true})).not.toBeInTheDocument();
 });
 it('checks an external path without inheriting the current project scope',async()=>{
  const path='/tmp/outside.py';vi.mocked(fetchJSON).mockRejectedValueOnce(new ApiError('Forbidden',403));
  render(<ConversationFilePreview file={{path,rootPath:'/tmp',projectId:null,name:'outside.py'}} onClose={()=>{}}/>);
  expect(await screen.findByRole('alert')).toHaveTextContent('没有权限访问此路径');
  expect(fetchJSON).toHaveBeenCalledWith(`/files/stat?path=${encodeURIComponent(path)}`,expect.objectContaining({signal:expect.any(AbortSignal)}));expect(api.files.read).not.toHaveBeenCalled();
 });
 it('keeps files in the existing viewer',async()=>{
  vi.mocked(fetchJSON).mockResolvedValue({path:'/project/README.md',type:'file'});render(<ConversationFilePreview file={{...file,path:'/project/README.md',name:'README.md'}} onClose={()=>{}}/>);expect(await screen.findByRole('heading',{name:'目录中的说明'},{timeout:3000})).toBeVisible();expect(screen.getByRole('dialog',{name:'文件预览 · README.md'})).toBeVisible();
 });
 it('shows permission errors and retries after a path becomes available',async()=>{
  vi.mocked(fetchJSON).mockRejectedValueOnce(new ApiError('Forbidden',403));render(<ConversationFilePreview file={file} onClose={()=>{}}/>);expect(await screen.findByRole('alert')).toHaveTextContent('没有权限访问此路径');expect(api.files.list).not.toHaveBeenCalled();fireEvent.click(screen.getByRole('button',{name:'重新加载'}));expect(await screen.findByText('nested')).toBeVisible();
 });
 it('rejects paths outside the current root before making a metadata request',async()=>{
  render(<ConversationFilePreview file={{...file,path:'/other'}} onClose={()=>{}}/>);expect(await screen.findByRole('alert')).toHaveTextContent('只能访问当前项目');expect(fetchJSON).not.toHaveBeenCalled();expect(api.files.list).not.toHaveBeenCalled();
 });
 it('uses path metadata for dotted directory names and does not reload on docking',async()=>{
  vi.mocked(fetchJSON).mockResolvedValue({path:'/project/reports.md',type:'directory'});const props={file:{...file,path:'/project/reports.md',name:'reports.md'},onClose:()=>{}};const view=render(<ConversationFilePreview {...props}/>);await screen.findByRole('dialog',{name:'目录预览 · reports.md'});view.rerender(<ConversationFilePreview {...props} dock={{left:0,top:0,width:500,height:650}}/>);expect(screen.getByRole('complementary',{name:'目录预览 · reports.md'})).toBeVisible();await waitFor(()=>expect(fetchJSON).toHaveBeenCalledTimes(1));
 });
});

vi.mock('../src/lib/api',async()=>{const actual=await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');return {...actual,fetchJSON:vi.fn(async(url:string)=>({path:new URL(url,'http://test').searchParams.get('path'),type:'file'}))};});
import {fireEvent,render,screen,within,waitFor} from '@testing-library/react';
import {describe,expect,it,vi} from 'vitest';
import * as phoneWorkspace from '../src/lib/phone-workspace';
import {ConversationMessageAttachments} from '../src/components/ConversationAttachments';
import {ConversationImagePreviewRoot,ImagePreview} from '../src/components/ConversationImagePreview';
import {ConversationMarkdown} from '../src/components/ConversationMarkdown';
import {api,ApiError,fetchJSON} from '../src/lib/api';
vi.mock('../src/components/FileExplorer',()=>({FileExplorer:({openFileRequest,readOnly}:{openFileRequest:{path:string};readOnly:boolean})=><div data-testid="preview-file" data-readonly={readOnly}>{openFileRequest.path}</div>}));
const image={kind:'image' as const,name:'截图.png',path:'/project/.agentmanager/pastes/test.png'};
describe('conversation image preview',()=>{
  it('fits a loaded inline image on click, before the preview has its own load event',()=>{
    vi.stubGlobal('innerWidth',1280);
    vi.stubGlobal('innerHeight',690);
    try {
      render(<ConversationMarkdown content="![竖图](https://example.com/tall.png)" messageId="m" projectId="p" onNavigate={()=>{}}/>);
      const thumb=screen.getByRole('img',{name:'竖图'});
      Object.defineProperties(thumb,{complete:{value:true},naturalWidth:{value:1280},naturalHeight:{value:1920}});
      fireEvent.click(thumb);
      const dialog=within(screen.getByRole('dialog'));
      const picture=dialog.getByRole('img');
      const stage=dialog.getByLabelText('图片预览区域');
      expect(dialog.getByLabelText('图片缩放比例')).toHaveTextContent('22%');
      expect(stage).toHaveStyle({width:'283px',height:'425px'});
      const first=picture.style.cssText;
      Object.defineProperties(picture,{naturalWidth:{value:1280},naturalHeight:{value:1920}});
      fireEvent.load(picture);
      expect(picture.style.cssText).toBe(first);
    } finally {vi.unstubAllGlobals();}
  });
  it('shares the original phone image on tap, cancels quietly and offers a manual fallback',async()=>{
    const share=vi.fn().mockResolvedValue(undefined);
    const canShare=vi.fn().mockReturnValue(true);
    const click=vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(()=>{});
    const original=new Blob(['image bytes'],{type:'image/png'});
    const read=vi.fn(async()=>({ok:true,blob:async()=>original}));
    vi.spyOn(phoneWorkspace,'useTouchPhone').mockReturnValue(true);
    vi.stubGlobal('matchMedia',vi.fn(()=>({matches:true,addEventListener:vi.fn(),removeEventListener:vi.fn()})));
    vi.stubGlobal('navigator',Object.assign(Object.create(navigator),{share,canShare}));
    vi.stubGlobal('fetch',read);
    vi.spyOn(URL,'createObjectURL').mockReturnValue('blob:phone');
    const release=vi.spyOn(URL,'revokeObjectURL').mockImplementation(()=>{});
    try{
      const view=render(<ImagePreview image={{name:'folder/截图.png',src:'/image.png'}} onClose={()=>{}}/>);
      const picture=await screen.findByRole('img');
      Object.defineProperties(picture,{naturalWidth:{value:1600},naturalHeight:{value:900}});
      fireEvent.load(picture);
      const button=screen.getByRole('button',{name:'下载图片'});
      fireEvent.click(button);
      expect(share).toHaveBeenCalledOnce();
      const payload=share.mock.calls[0][0];
      expect(Object.keys(payload)).toEqual(['files']);
      expect(payload.files[0]).toMatchObject({name:'截图.png',type:'image/png',size:original.size});
      expect(canShare).toHaveBeenCalledWith(payload);
      await waitFor(()=>expect(button).toBeEnabled());
      share.mockRejectedValueOnce(new DOMException('cancelled','AbortError'));
      fireEvent.click(button);
      await waitFor(()=>expect(button).toBeEnabled());
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.queryByText(/已保存|已开始下载/)).toBeNull();
      expect(click).not.toHaveBeenCalled();
      share.mockRejectedValueOnce(new DOMException('denied','NotAllowedError'));
      fireEvent.click(button);
      expect(await screen.findByRole('alert')).toHaveTextContent('长按图片');
      canShare.mockReturnValue(false);
      fireEvent.click(button);
      expect(await screen.findByRole('button',{name:'下载文件'})).toBeEnabled();
      expect(share).toHaveBeenCalledTimes(3);
      expect(click).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button',{name:'下载文件'}));
      await waitFor(()=>expect(click).toHaveBeenCalledOnce());
      expect(read).toHaveBeenCalledOnce();
      view.unmount();
      expect(release).toHaveBeenCalledWith('blob:phone');
    }finally{vi.restoreAllMocks();vi.unstubAllGlobals();}
  });
  it('groups adjacent detail images and keeps captions in reading order',()=>{
    const items=[image,{...image,name:'第二张.png'},{...image,name:'第三张.png',offset:4}];
    render(<ConversationMessageAttachments detail projectId="p" text="前文说明后文" items={items.map(item=>({offset:2,...item}))}/>);
    const pictures=screen.getAllByRole('img');
    expect(pictures.map(node=>node.getAttribute('alt'))).toEqual(['截图.png','第二张.png','第三张.png']);
    const groups=screen.getAllByRole('group',{name:'消息图片'});
    expect(within(groups[0]).getAllByRole('img')).toHaveLength(2);
    expect(groups[0].previousSibling?.textContent).toBe('前文');
    expect(groups[1].previousSibling?.textContent).toBe('说明');
    expect(groups[1].nextSibling?.textContent).toBe('后文');
    fireEvent.error(pictures[0]);
    expect(screen.getByText(/截图.png 加载失败/)).toBeVisible();
    expect(screen.getAllByRole('img')).toHaveLength(2);
  });
  it('explains when the page cannot write an image to the clipboard',async()=>{
    render(<ImagePreview image={{name:'截图.png',src:'/test.png'}} onClose={()=>{}}/>);
    const dialog=screen.getByRole('dialog');
    const preview=within(dialog).getByRole('img');
    Object.defineProperties(preview,{naturalWidth:{value:1600},naturalHeight:{value:900}});
    fireEvent.load(preview);
    fireEvent.click(within(dialog).getByRole('button',{name:'复制图片'}));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('当前页面无法写入图片剪贴板');
    expect(within(dialog).getByRole('button',{name:'下载图片'})).toBeEnabled();
  });
  it('previews linked images in tight and nested lists without duplicating loose-list previews',async()=>{
    const preview=vi.spyOn(api.files,'preview').mockRejectedValue(new Error('Forbidden'));
    try{
      const content='- 告警详情：[弹窗截图](/tmp/dialog.png) · [报告截图](/tmp/report.png)\n  - 子项：nested/child.png\n- 其他内容';
      const view=render(<ConversationMarkdown content={content} streaming messageId="m" projectPath="/project" projectId="p" onNavigate={()=>{}}/>);
      await waitFor(()=>expect(preview).toHaveBeenCalledTimes(3));
      expect(preview).toHaveBeenCalledWith('/tmp/dialog.png',expect.any(AbortSignal),undefined);
      expect(preview).toHaveBeenCalledWith('/project/nested/child.png',expect.any(AbortSignal),'p');
      expect(view.container.querySelectorAll('.conversation-linked-images')).toHaveLength(2);
      view.rerender(<ConversationMarkdown content={'- 第一项：[图片](/tmp/loose.png)\n\n- 第二项'} messageId="m" projectPath="/project" projectId="p" onNavigate={()=>{}}/>);
      await waitFor(()=>expect(preview).toHaveBeenCalledTimes(4));
      expect(view.container.querySelectorAll('.conversation-linked-images')).toHaveLength(1);
    }finally{preview.mockRestore();}
  });
  it('opens an attachment in a centered dialog, zooms and restores focus without opening a file',()=>{
    const open=vi.fn();render(<ConversationMessageAttachments items={[image]} projectId="p" onOpenFile={open}/>);
    const button=screen.getByRole('button',{name:'打开附件 截图.png'});button.focus();fireEvent.click(button);
    const dialog=screen.getByRole('dialog',{name:'图片预览 · 截图.png'});expect(open).not.toHaveBeenCalled();expect(document.body.style.overflow).toBe('hidden');
    const full=within(dialog).getByRole('img',{name:'截图.png'});Object.defineProperties(full,{naturalWidth:{value:1600},naturalHeight:{value:900}});fireEvent.load(full);
    const stage=within(dialog).getByLabelText('图片预览区域');
    const frame={width:dialog.style.maxWidth,height:stage.style.height};
    const initial=within(dialog).getByLabelText('图片缩放比例').textContent;fireEvent.click(within(dialog).getByRole('button',{name:'放大图片'}));expect(within(dialog).getByLabelText('图片缩放比例').textContent).not.toBe(initial);
    expect(parseFloat(stage.style.height)).toBeGreaterThan(parseFloat(frame.height));
    fireEvent.click(within(dialog).getByRole('button',{name:'缩小图片'}));
    expect({width:dialog.style.maxWidth,height:stage.style.height}).toEqual(frame);
    fireEvent.click(within(dialog).getByRole('button',{name:'适应窗口'}));expect(within(dialog).getByLabelText('图片缩放比例')).toHaveTextContent(initial!);
    fireEvent.keyDown(dialog,{key:'Escape'});expect(screen.queryByRole('dialog')).not.toBeInTheDocument();expect(button).toHaveFocus();expect(document.body.style.overflow).toBe('');
  });
  it('handles zoom, fit and maximize keys only in the active preview',()=>{
    render(<ImagePreview image={{name:'Mermaid 图表',src:'/chart.svg'}} onClose={()=>{}}/>);
    const dialog=screen.getByRole('dialog'),picture=within(dialog).getByRole('img');
    const ratio=within(dialog).getByLabelText('图片缩放比例');
    Object.defineProperties(picture,{naturalWidth:{value:997},naturalHeight:{value:930}});
    fireEvent.load(picture);
    const initial=ratio.textContent;
    fireEvent.keyDown(document.body,{key:'+'});
    for(const modifier of [{ctrlKey:true},{metaKey:true},{altKey:true},{isComposing:true}]){
      fireEvent.keyDown(dialog,{key:'=',...modifier});
    }
    expect(ratio.textContent).toBe(initial);
    expect(fireEvent.keyDown(dialog,{key:'+',shiftKey:true})).toBe(false);
    expect(ratio.textContent).not.toBe(initial);
    fireEvent.keyDown(dialog,{key:'-'});
    expect(ratio.textContent).toBe(initial);
    fireEvent.keyDown(dialog,{key:'='});
    expect(ratio.textContent).not.toBe(initial);
    fireEvent.keyDown(dialog,{key:'0'});
    expect(ratio.textContent).toBe(initial);
    fireEvent.keyDown(dialog,{key:'f'});
    fireEvent.keyDown(dialog,{key:'f',repeat:true});
    expect(dialog).toHaveClass('maximized');
    fireEvent.keyDown(dialog,{key:'F'});
    expect(dialog).not.toHaveClass('maximized');
  });
  it('grows the preview for a wide diagram, stops at a whole-image step, then allows detail zoom',()=>{
    vi.stubGlobal('innerWidth',1244);
    vi.stubGlobal('innerHeight',503);
    try {
      render(<ImagePreview image={{name:'Mermaid 图表',src:'/diagram.svg'}} onClose={()=>{}}/>);
      const dialog=screen.getByRole('dialog');
      const picture=within(dialog).getByRole('img');
      Object.defineProperties(picture,{naturalWidth:{value:1704},naturalHeight:{value:310}});
      fireEvent.load(picture);
      const stage=within(dialog).getByLabelText('图片预览区域');
      const grow=within(dialog).getByRole('button',{name:'放大图片'});
      const original=picture.style.width;
      fireEvent.click(grow);
      expect(parseFloat(picture.style.width)).toBeGreaterThan(parseFloat(original));
      fireEvent.click(grow);
      expect(parseFloat(picture.style.width)).toBeLessThanOrEqual(1244-32);
      expect(parseFloat(picture.style.height)).toBeLessThanOrEqual(parseFloat(stage.style.height));
      fireEvent.click(grow);
      expect(parseFloat(picture.style.width)).toBeGreaterThan(1244);
      fireEvent.click(within(dialog).getByRole('button',{name:'适应窗口'}));
      expect(picture.style.width).toBe(original);
    }finally{vi.unstubAllGlobals();}
  });
  it('hugs a small image instead of reserving a wide preview frame',()=>{
    render(<ConversationMessageAttachments items={[image]} projectId="p"/>);fireEvent.click(screen.getByRole('button',{name:'打开附件 截图.png'}));
    const dialog=screen.getByRole('dialog');expect(within(dialog).getByRole('group',{name:'图片缩放'})).toHaveTextContent('截图.png');
    expect(within(dialog).getByLabelText('图片预览区域').compareDocumentPosition(within(dialog).getByRole('group',{name:'图片缩放'}))&Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const stage=within(dialog).getByLabelText('图片预览区域');
    expect(stage.style.width).toBe('');expect(stage.style.height).toBe('');
    const full=within(dialog).getByRole('img');Object.defineProperties(full,{naturalWidth:{value:312},naturalHeight:{value:171}});fireEvent.load(full);
    expect(stage).toHaveStyle({width:'312px',height:'171px'});
    expect(full).toHaveStyle({width:'312px',height:'171px'});
    expect(dialog.style.width).toBe('');
  });
  it('does not leave side gutters around a tall image',()=>{
    vi.stubGlobal('innerWidth',1440);
    vi.stubGlobal('innerHeight',900);
    try {
      render(<ImagePreview image={{name:'晚礼服写真',src:'/portrait.jpg'}} onClose={()=>{}}/>);
      const dialog=screen.getByRole('dialog');
      const picture=within(dialog).getByRole('img');
      Object.defineProperties(picture,{naturalWidth:{value:1280},naturalHeight:{value:1920}});
      fireEvent.load(picture);
      const stage=within(dialog).getByLabelText('图片预览区域');
      expect(parseFloat(stage.style.width)).toBeLessThan(500);
      expect(Math.abs(parseFloat(stage.style.width)-parseFloat(picture.style.width))).toBeLessThan(1);
      const ratio=within(dialog).getByLabelText('图片缩放比例').textContent;
      fireEvent.click(within(dialog).getByRole('button',{name:'放大图片'}));
      expect(within(dialog).getByLabelText('图片缩放比例').textContent).not.toBe(ratio);
      expect(parseFloat(picture.style.width)).toBeGreaterThan(parseFloat(stage.style.width)-1);
      fireEvent.click(within(dialog).getByRole('button',{name:'缩小图片'}));
      expect(within(dialog).getByLabelText('图片缩放比例')).toHaveTextContent(ratio!);
      expect(Math.abs(parseFloat(stage.style.height)-parseFloat(picture.style.height))).toBeLessThan(1);
    } finally {vi.unstubAllGlobals();}
  });
  it('shrinks past the whole-image step on consecutive clicks',()=>{
    vi.stubGlobal('innerWidth',1280);
    vi.stubGlobal('innerHeight',690);
    try {
      render(<ImagePreview image={{name:'portrait.png',src:'/portrait.png'}} onClose={()=>{}}/>);
      const picture=screen.getByRole('img');
      Object.defineProperties(picture,{naturalWidth:{value:1280},naturalHeight:{value:1920}});
      fireEvent.load(picture);
      const grow=screen.getByRole('button',{name:'放大图片'});
      const shrink=screen.getByRole('button',{name:'缩小图片'});
      for(let i=0;i<5;i++)fireEvent.click(grow);
      for(let i=0;i<5;i++){
        const height=parseFloat(picture.style.height);
        fireEvent.click(shrink);
        expect(parseFloat(picture.style.height)).toBeLessThan(height-1);
      }
    } finally {vi.unstubAllGlobals();}
  });
  it('previews files without changing agents, closes on the backdrop and releases the modal when switching sessions',async()=>{
    const open=vi.fn();const view=render(<ConversationImagePreviewRoot active><ConversationMessageAttachments items={[image,{kind:'file',name:'说明.txt',path:'/project/note.txt'}]} projectId="p" onOpenFile={open}/></ConversationImagePreviewRoot>);
    fireEvent.click(screen.getByRole('button',{name:'打开附件 说明.txt'}));expect(open).not.toHaveBeenCalled();expect(await screen.findByTestId('preview-file')).toHaveTextContent('/project/note.txt');expect(screen.getByTestId('preview-file')).toHaveAttribute('data-readonly','true');fireEvent.keyDown(screen.getByRole('dialog'),{key:'Escape'});
    fireEvent.click(screen.getByRole('button',{name:'打开附件 截图.png'}));fireEvent.mouseDown(screen.getByRole('dialog').parentElement!);expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button',{name:'打开附件 截图.png'}));view.rerender(<ConversationImagePreviewRoot active={false}><ConversationMessageAttachments items={[image]} projectId="p"/></ConversationImagePreviewRoot>);expect(screen.queryByRole('dialog')).not.toBeInTheDocument();expect(document.body.style.overflow).toBe('');
  });
  it('docks a file without remounting the reader or trapping conversation focus, and switches back',async()=>{
    const size=vi.spyOn(HTMLElement.prototype,'clientWidth','get').mockReturnValue(1000);
    try {
      render(<ConversationImagePreviewRoot><textarea aria-label="对话草稿" defaultValue="保留反馈"/><ConversationMessageAttachments items={[{kind:'file',name:'说明.txt',path:'/project/note.txt'}]} projectId="p"/></ConversationImagePreviewRoot>);
      fireEvent.click(screen.getByRole('button',{name:'打开附件 说明.txt'}));const reader=await screen.findByTestId('preview-file');
      fireEvent.click(screen.getByRole('button',{name:'显示到侧边'}));const side=screen.getByRole('complementary',{name:'文件预览 · 说明.txt'});
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();expect(screen.getByTestId('preview-file')).toBe(reader);expect(document.body.style.overflow).toBe('');
      const draft=screen.getByRole('textbox',{name:'对话草稿'});draft.focus();fireEvent.change(draft,{target:{value:'继续反馈'}});expect(draft).toHaveFocus();expect(draft).toHaveValue('继续反馈');expect(fireEvent.keyDown(side,{key:'Tab'})).toBe(true);
      fireEvent.click(within(side).getByRole('button',{name:'居中显示'}));expect(screen.getByRole('dialog')).toBeInTheDocument();expect(screen.getByTestId('preview-file')).toBe(reader);expect(document.body.style.overflow).toBe('hidden');
    }finally{size.mockRestore();}
  });
  it('checks external Markdown images with the user-scoped preview API',async()=>{
    const preview=vi.spyOn(api.files,'preview').mockRejectedValue(new Error('Forbidden'));
    try{render(<ConversationMarkdown content="![外部截图](/tmp/example.png)" messageId="m" projectPath="/project" projectId="p" onNavigate={()=>{}}/>);
      await waitFor(()=>expect(preview).toHaveBeenCalledWith('/tmp/example.png',expect.any(AbortSignal),undefined));expect(await screen.findByText('图片加载失败：外部截图')).toBeVisible();
    }finally{preview.mockRestore();}
  });
  it('previews local image links and paths together while retaining the original links',async()=>{
    const preview=vi.spyOn(api.files,'preview').mockImplementation(async path=>new Blob([path]));
    const create=vi.fn().mockReturnValue('blob:test-image'),revoke=vi.fn();
    vi.stubGlobal('URL',class extends URL {static createObjectURL=create;static revokeObjectURL=revoke;});
    try{
      const first='结果：[弹窗](/tmp/dialog.png) · /project/report.jpg';
      const view=render(<ConversationMarkdown content={first} streaming messageId="m" projectPath="/project" projectId="p" onNavigate={()=>{}}/>);
      await waitFor(()=>expect(preview).toHaveBeenCalledTimes(2));
      expect(preview).toHaveBeenCalledWith('/tmp/dialog.png',expect.any(AbortSignal),undefined);
      expect(preview).toHaveBeenCalledWith('/project/report.jpg',expect.any(AbortSignal),'p');
      expect(await screen.findByRole('link',{name:/弹窗/})).toBeVisible();
      const row=view.container.querySelector('.conversation-linked-images')!;
      expect(await within(row).findAllByRole('button')).toHaveLength(2);
      view.rerender(<ConversationMarkdown content={first+' · [重复](/tmp/dialog.png) · [文本](/tmp/readme.txt)'} messageId="m" projectPath="/project" projectId="p" onNavigate={()=>{}}/>);
      expect(within(row).getAllByRole('button')).toHaveLength(2);expect(preview).toHaveBeenCalledTimes(2);
      fireEvent.click(await screen.findByRole('button',{name:'预览图片 dialog.png'}));expect(screen.getByRole('dialog',{name:'图片预览 · dialog.png'})).toBeVisible();
      view.unmount();expect(revoke).toHaveBeenCalledTimes(2);
    }finally{preview.mockRestore();vi.unstubAllGlobals();}
  });
  it('shows a renamed copy once, retains its link and keeps different bytes of the same size',async()=>{
    const preview=vi.spyOn(api.files,'preview').mockImplementation(async path=>new Blob([path.endsWith('other.png')?'ABC2':'ABC1']));
    vi.stubGlobal('URL',class extends URL {static createObjectURL=vi.fn(()=>'blob:preview');static revokeObjectURL=vi.fn();});
    try{
      const props={messageId:'m',projectPath:'/project',projectId:'p',onNavigate:()=>{}};
      const copy='[下载高清原图](/tmp/renamed.png)';
      const view=render(<ConversationMarkdown {...props} streaming content={copy}/>);
      expect(await screen.findByRole('img',{name:'renamed.png'})).toBeVisible();
      view.rerender(<ConversationMarkdown {...props} content={copy+'\n\n![原图](/project/source.png)\n\n[另一张](/tmp/other.png)'}/>);
      expect(await screen.findByRole('img',{name:'other.png'})).toBeVisible();
      await waitFor(()=>expect(screen.getAllByRole('img')).toHaveLength(2));
      expect(screen.getByRole('img',{name:'原图'})).toBeVisible();
      expect(screen.getByRole('link',{name:'下载高清原图'})).toHaveAttribute('href','/tmp/renamed.png');
      view.rerender(<ConversationMarkdown {...props} content={copy}/>);
      expect(await screen.findByRole('img',{name:'renamed.png'})).toBeVisible();
    }finally{preview.mockRestore();vi.unstubAllGlobals();}
  });
  it('previews the same image once across paragraphs and keeps its links',async()=>{
    const preview=vi.spyOn(api.files,'preview').mockRejectedValue(new Error('Forbidden'));
    const content='[打开原图](./rain.png)\n\n![雨景](/project/rain.png)\n\n![重复](sandbox:/project/rain.png)\n\n- [再打开](/project/rain.png)';
    render(<ConversationMarkdown content={content} messageId="m" projectPath="/project" projectId="p" onNavigate={()=>{}}/>);
    await waitFor(()=>expect(preview).toHaveBeenCalledTimes(1));
    expect(preview).toHaveBeenCalledWith('/project/rain.png',expect.any(AbortSignal),'p');
    expect(await screen.findByRole('link',{name:'打开原图'})).toBeVisible();
    expect(await screen.findByRole('link',{name:'再打开'})).toBeVisible();
    expect(await screen.findByText('图片加载失败：雨景')).toBeVisible();
  });
  it('does not create local previews for remote links, code blocks or existing Markdown images',()=>{
    const preview=vi.spyOn(api.files,'preview').mockRejectedValue(new Error('Forbidden'));
    try{
      render(<ConversationMarkdown content={'[远程](https://example.com/a.png)\n\n```\n/tmp/code.png\n```\n\n![图片](https://example.com/b.png)'} messageId="m" projectPath="/project" projectId="p" onNavigate={()=>{}}/>);
      expect(preview).not.toHaveBeenCalled();expect(screen.getAllByRole('button',{name:/预览图片/})).toHaveLength(1);
    }finally{preview.mockRestore();}
  });
  it('shows only the original text when an inline image path is denied',async()=>{
    vi.mocked(fetchJSON).mockRejectedValueOnce(new ApiError('Forbidden',403));
    const preview=vi.spyOn(api.files,'preview').mockRejectedValue(new Error('Forbidden'));
    try{
      render(<ConversationMarkdown content={'截图：`/tmp/private.png`'} messageId="m" projectPath="/project" projectId="p" onNavigate={()=>{}}/>);
      await waitFor(()=>expect(preview).toHaveBeenCalledWith('/tmp/private.png',expect.any(AbortSignal),undefined));
      expect(screen.getByText('/tmp/private.png')).toBeVisible();
      expect(screen.queryByRole('link')).toBeNull();
      expect(screen.queryByRole('button',{name:/预览图片/})).toBeNull();
      expect(screen.queryByText(/图片加载失败/)).toBeNull();
    }finally{preview.mockRestore();}
  });
  it('previews plain relative image paths against the project as the stream grows',async()=>{
    const preview=vi.spyOn(api.files,'preview').mockRejectedValue(new Error('Forbidden'));
    try{
      const first='截图：screenshots/report.final.png，另一个 ./images/第二张.JPG';
      const view=render(<ConversationMarkdown content={first} streaming messageId="m" projectPath="/project" projectId="p" onNavigate={()=>{}}/>);
      await waitFor(()=>expect(preview).toHaveBeenCalledTimes(2));
      expect(preview).toHaveBeenCalledWith('/project/screenshots/report.final.png',expect.any(AbortSignal),'p');
      expect(preview).toHaveBeenCalledWith('/project/images/第二张.JPG',expect.any(AbortSignal),'p');
      const link=await screen.findByRole('link',{name:'screenshots/report.final.png'});
      expect(link).toBeVisible();
      expect(link).toHaveAttribute('data-chat-artifact-name','report.final.png');
      view.rerender(<ConversationMarkdown content={first+'，文件名 third.webp。'} messageId="m" projectPath="/project" projectId="p" onNavigate={()=>{}}/>);
      await waitFor(()=>expect(preview).toHaveBeenCalledTimes(3));
      expect(preview).toHaveBeenCalledWith('/project/third.webp',expect.any(AbortSignal),'p');
    }finally{preview.mockRestore();}
  });
  it('does not treat plain relative paths as project files without a project or interpret URLs and code as local images',()=>{
    const preview=vi.spyOn(api.files,'preview').mockRejectedValue(new Error('Forbidden'));
    try{
      const view=render(<ConversationMarkdown content={'screenshots/a.png\n\n```\nscreenshots/b.png\n```\n\nhttps://example.com/assets/c.png'} messageId="m" projectId={null} onNavigate={()=>{}}/>);
      expect(screen.queryByRole('link',{name:'a.png'})).toBeNull();expect(preview).not.toHaveBeenCalled();
      view.rerender(<ConversationMarkdown content={'普通文字和 report.png.txt。\n\n```\nscreenshots/b.png\n```\n\nhttps://example.com/assets/c.png'} messageId="m" projectPath="/project" projectId="p" onNavigate={()=>{}}/>);
      expect(preview).not.toHaveBeenCalled();
    }finally{preview.mockRestore();}
  });
  it('uses the same dialog for Markdown image links and reports loading failures',()=>{
    render(<ConversationMarkdown content="[![示意图](https://example.com/image.png)](https://example.com/full.png)" messageId="m" projectId="p" onNavigate={()=>{}}/>);
    expect(screen.queryByRole('link')).not.toBeInTheDocument();fireEvent.click(screen.getByRole('button',{name:'预览图片 示意图'}));const dialog=screen.getByRole('dialog');fireEvent.error(within(dialog).getByRole('img'));expect(within(dialog).getByRole('alert')).toHaveTextContent('图片加载失败');
  });
});

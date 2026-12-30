import {fireEvent,render,screen,waitFor,within} from '@testing-library/react';
import {beforeEach,describe,expect,it,vi} from 'vitest';
import {ConversationArtifactDirectory,ConversationMarkdown,conversationLocalPath,conversationFileLink} from '../src/components/ConversationMarkdown';
import {ConversationImagePreviewRoot} from '../src/components/ConversationImagePreview';
import {MarkdownDocument} from '../src/components/MarkdownContent';
import {ConversationAutomaticContext} from '../src/components/ConversationAutomaticContext';
import * as apiModule from '../src/lib/api';
import {ConversationMarkdownBlocks} from '../src/lib/conversation-markdown-blocks';

vi.mock('../src/components/FileExplorer',()=>({FileExplorer:({openFileRequest}:{openFileRequest:{path:string;position?:{line:number;column?:number}}})=>
  <div data-testid="source-preview" data-line={openFileRequest.position?.line} data-column={openFileRequest.position?.column}>{openFileRequest.path}</div>}));
const props={messageId:'message',projectId:'project',projectPath:'/work/project',onNavigate:()=>{}};
describe('conversation Markdown',()=>{
  it('keeps inline emphasis in ordinary prose and groups standalone bold lines with the next paragraph',()=>{
    render(<ConversationMarkdown {...props} content={'这是 **行内重点** 的例子。\n\n**分段标题**\n\n正文'}/>);
    expect(screen.getByText('行内重点').closest('p')).not.toHaveClass('conversation-heading-line');
    expect(screen.getByText('分段标题').closest('p')).toHaveClass('conversation-heading-line');
  });
  it.each([false,true])('opens an ordinary Markdown image in the shared preview (provider %s)', (withProvider)=>{
    const document=<MarkdownDocument content={'![交付图片](/test.png)\n\n[![链接图片](/linked.png)](https://example.com/)'}/>;
    render(withProvider?<ConversationImagePreviewRoot>{document}</ConversationImagePreviewRoot>:document);
    const linkedImage=screen.getByRole('img',{name:'链接图片'});
    expect(linkedImage.closest('a')).toHaveAttribute('href','https://example.com/');
    fireEvent.keyDown(linkedImage,{key:'Enter'});
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole('img',{name:'交付图片'}),{key:'Enter'});
    const preview=screen.getByRole('dialog',{name:'图片预览 · 交付图片'});
    fireEvent.keyDown(preview,{key:'f'});
    expect(preview).toHaveClass('maximized');
    const picture=within(preview).getByRole('img');
    Object.defineProperties(picture,{naturalWidth:{value:1280},naturalHeight:{value:1920}});
    fireEvent.load(picture);
    const picker=within(preview).getByRole('combobox',{name:'图片下载格式'});
    fireEvent.click(picker);
    fireEvent.keyDown(picker,{key:'End'});
    fireEvent.keyDown(picker,{key:'Enter'});
    expect(picker).toHaveTextContent('原图');
  });

  it.each([['\\[','\\]'],['$$','$$']])('keeps display math %s intact across Markdown block boundaries', (open,close)=>{
    const product=String.raw`P(x_1,x_2,\ldots,x_n)
=
\prod_{t=1}^{n}P(x_t\mid x_1,\ldots,x_{t-1})`;
    const loss=String.raw`\mathcal{L}(\theta)
=
-\sum_{t=1}^{n} \log P_\theta(x_t\mid x_{<t})`;
    const start=`训练目标：\n${open}\n${product}`;
    const content=`${start}\n${close}\n损失函数：\n${open}\n${loss}\n${close}\n\n正常标题\n===`;
    const view=render(<ConversationMarkdown {...props} streaming content={start}/>);
    expect(view.container.querySelector('h1')).toBeNull();
    for(const streaming of [true,false]){
      view.rerender(<ConversationMarkdown {...props} streaming={streaming} content={content}/>);
      expect(Array.from(view.container.querySelectorAll('math[display="block"] annotation'),node=>node.textContent)).toEqual([product,loss]);
      expect(view.container.querySelectorAll('h1')).toHaveLength(1);
      expect(view.container.querySelector('h1')).toHaveAttribute('id','chat-message-section-'+content.indexOf('正常标题'));
    }
    const history=render(<ConversationMarkdown {...props} content={content}/>);
    expect(history.container.querySelectorAll('math[display="block"]')).toHaveLength(2);
  });
  it('keeps an open display block together until its closing line arrives',()=>{
    const start='说明\n\\[\na\n=\nb\n\n+ c\n\n+ d';
    const view=render(<ConversationMarkdown {...props} streaming content={start}/>);
    expect(view.container.querySelector('h1,ul,math')).toBeNull();
    view.rerender(<ConversationMarkdown {...props} streaming content={start+'\n\\]  \n结束'}/>);
    expect(view.container.querySelector('annotation')).toHaveTextContent('a = b + c + d');
    view.rerender(<ConversationMarkdown {...props} content={start}/>);
    expect(view.container.querySelector('h1')).toBeVisible();
  });
  it('typesets the throughput fraction once when streaming closes and when history opens',()=>{
    const start='理论吞吐量只有：\n\\[\n\\frac{100B}{0.01s}=100KB/s';
    const content=start+'\n\\]\n即使拥有万兆网卡也无法充分利用带宽。';
    const view=render(<ConversationMarkdown {...props} streaming content={start}/>);
    expect(view.container.querySelector('math')).toBeNull();
    for(const streaming of [true,false]){
      view.rerender(<ConversationMarkdown {...props} streaming={streaming} content={content}/>);
      expect(view.container.querySelectorAll('math[display="block"] mfrac')).toHaveLength(1);
      expect(view.container.querySelector('annotation')).toHaveTextContent('\\frac{100B}{0.01s}=100KB/s');
      expect(view.container).toHaveTextContent('即使拥有万兆网卡');
    }
  });
  it('keeps math separate from Markdown code, links, prices and ordinary brackets',()=>{
    const content='\\(a_1+b_2\\) 和 $$x^2$$、$y$、$10 到 $20、[说明]、[链接](https://example.com)\n\n`\\(x\\)`\n\n```tex\n\\[x\\]\n```';
    const {container}=render(<ConversationMarkdown {...props} content={content}/>);
    expect(container.querySelectorAll('math')).toHaveLength(3);
    expect(container.querySelectorAll('msub')).toHaveLength(2);
    expect(container).toHaveTextContent('$10 到 $20、[说明]');
    expect(screen.getByRole('link',{name:'链接'})).toBeVisible();
    expect(screen.getByText('\\(x\\)')).toBeVisible();
    expect(screen.getByLabelText('代码内容')).toHaveTextContent('\\[x\\]');
  });
  it('preserves shell paths and file placeholders during streaming and history rendering',()=>{
    const prompt='目录 R="$HOME/.local/share/manager-release"，核对报告与 <SHA>.facts.json。运行 "$R/finalize.py" "$SHA"。';
    const view=render(<ConversationMarkdown {...props} streaming content={prompt.split('/finalize')[0]}/>);
    for(const streaming of [true,false]){
      view.rerender(<ConversationMarkdown {...props} streaming={streaming} content={prompt}/>);
      expect(view.container.querySelector('math')).toBeNull();
      expect(view.container.textContent).toBe(prompt);
    }
  });
  it('keeps adjacent variables literal alongside real inline math',()=>{
    const shell='参数 "$root/bin" "$_target" "${rev}" "$(pwd)"，检查 $HOME/$file。';
    const {container}=render(<MarkdownDocument content={shell+' 计算 $x/y$、$y$和$z_1$。'}/>);
    expect(container).toHaveTextContent(shell);
    expect(Array.from(container.querySelectorAll('annotation'),node=>node.textContent)).toEqual(['x/y','y','z_1']);
  });
  it('only restores filename placeholders as text and leaves HTML inert',()=>{
    const {container}=render(<MarkdownDocument content={'文件 <ID>.log 和 <TAG>，<b>正文</b>。'}/>);
    expect(container.textContent).toBe('文件 <ID>.log 和 ，正文。');
    expect(container.querySelector('id,tag,b')).toBeNull();
  });
  it('preserves invalid TeX and heading offsets alongside a single-line display formula',()=>{
    const content='\\[ \\frac{100B}{0.01s}=100KB/s \\]\n\n\\(\\frac{1}\\)\n\n## 速度';
    const {container}=render(<ConversationMarkdown {...props} content={content}/>);
    expect(container.querySelectorAll('.katex-display .mfrac')).toHaveLength(1);
    expect(container).toHaveTextContent('\\(\\frac{1}\\)');
    expect(screen.getByRole('heading')).toHaveAttribute('id','chat-message-section-'+content.indexOf('##'));
  });
  beforeEach(()=>{
    vi.spyOn(apiModule,'fetchJSON').mockImplementation(async url=>({
      path:new URL(url,'http://test').searchParams.get('path'),type:'file'
    }) as never);
  });
  it('renders complete history with anchors without running the streaming parser',()=>{
    const split=vi.spyOn(ConversationMarkdownBlocks.prototype,'update');
    try {
      const content='历史记录\n\n## 明细\n\n**已完成**';
      render(<ConversationMarkdown {...props} content={content}/>);
      expect(screen.getByRole('heading',{name:'明细'})).toHaveAttribute('id','chat-message-section-'+content.indexOf('##'));
      expect(screen.getByText('已完成').tagName).toBe('STRONG');
      expect(split).not.toHaveBeenCalled();
    } finally {split.mockRestore();}
  });
  const htmlDocument='<!DOCTYPE html>\n<html lang="zh-CN"><head><title>网页样例</title><style>h1 { color: teal }</style></head>\n<body><h1>页面内容</h1></body></html>';
  it.each(['raw','html','text'])('previews complete HTML in %s format and preserves its source',async format=>{
    const content=format==='raw'?htmlDocument:`\`\`\`${format}\n${htmlDocument}\n\`\`\``;
    render(<ConversationMarkdown {...props} content={content}/>);
    const frame=await screen.findByTitle('网页预览 · 网页样例');
    expect(screen.queryByText('网页预览 · 网页样例')).toBeNull();
    expect(frame).toHaveAttribute('sandbox','');
    expect(frame.getAttribute('srcdoc')).toContain('<h1>页面内容</h1>');
    expect(screen.queryByRole('heading',{name:'页面内容'})).toBeNull();
    fireEvent.click(screen.getByText('查看 HTML 源码'));
    expect((await screen.findByLabelText('代码内容')).textContent).toBe(htmlDocument);
    fireEvent.click(screen.getByRole('button',{name:'放大网页预览'}));
    expect(screen.getByRole('dialog',{name:'网页预览 · 网页样例'})).toBeVisible();
  });
  it('keeps a growing HTML reply as source until its closing tag arrives',async()=>{
    const view=render(<ConversationMarkdown {...props} streaming content={htmlDocument.replace('</html>','')}/>);
    expect(screen.queryByTitle('网页预览 · 网页样例')).toBeNull();
    expect(screen.getByLabelText('代码内容')).toHaveTextContent('<!DOCTYPE html>');
    view.rerender(<ConversationMarkdown {...props} streaming content={htmlDocument}/>);
    const frame=await screen.findByTitle('网页预览 · 网页样例');
    view.rerender(<ConversationMarkdown {...props} content={htmlDocument}/>);
    expect(screen.getByTitle('网页预览 · 网页样例')).toBe(frame);
  });
  const svg = '<svg viewBox="0 0 120 80">\n  <title>鹈鹕</title>\n\n  <path d="M5 5H110V75Z" fill="#526c72"/>\n</svg>';
  it.each(['raw','svg','text'])('previews a complete SVG in %s format and keeps its source',async format=>{
    const content=format==='raw'?svg:`\`\`\`${format}\n${svg}\n\`\`\``;
    render(<ConversationMarkdown {...props} content={content}/>);
    const image=screen.getByRole('img',{name:'鹈鹕'});
    expect(image.getAttribute('src')).toMatch(/^data:image\/svg\+xml/);
    const previewMarkup=decodeURIComponent(image.getAttribute('src')!.split(',')[1]);
    expect(previewMarkup).toContain('width="120" height="80"');
    expect(document.querySelector('svg[viewBox="0 0 120 80"]')).toBeNull();
    fireEvent.click(screen.getByText('查看 SVG 源码'));
    expect((await screen.findByLabelText('代码内容')).textContent).toBe(svg);
    fireEvent.click(screen.getByRole('button',{name:'预览图片 鹈鹕'}));
    expect(screen.getByRole('dialog',{name:'图片预览 · 鹈鹕'})).toBeVisible();
  });
  it('renders raw SVG only once the streamed document is complete and restores the same preview after settling',()=>{
    const view=render(<ConversationMarkdown {...props} streaming content={svg.replace('</svg>','')}/>);
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByLabelText('代码内容')).toHaveTextContent('<svg');
    view.rerender(<ConversationMarkdown {...props} streaming content={svg}/>);
    const image=screen.getByRole('img',{name:'鹈鹕'});
    view.rerender(<ConversationMarkdown {...props} content={svg}/>);
    expect(screen.getByRole('img',{name:'鹈鹕'})).toBe(image);
  });
  it.each([
    '<path d="M0 0H10"/>',
    '<svg><path></svg>',
    '<svg onload="window.fixture=1"><rect width="100" height="100"/></svg>',
    '<svg><image href="https://example.invalid/img.png"/></svg>',
    '<svg><rect fill="url(https://example.invalid/paint.svg#fill)"/></svg>',
    '<svg><use href="#shape"><animate attributeName="href" to="https://example.invalid/shape.svg#shape"/></use></svg>',
    '<svg><style>@import "https://example.invalid/styles.css";</style><rect/></svg>',
    '<svg><script>window.fixture = 1;</script><rect/></svg>',
  ])('keeps incomplete or unsupported SVG as source (%s)',source=>{
    render(<ConversationMarkdown {...props} content={'```svg\n'+source+'\n```'}/>);
    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByLabelText('代码内容')).toHaveTextContent(source);
  });
  it('keeps consecutive image paragraphs inline as streamed content grows and settles',()=>{
    const first='说明。\n\n![第一张](https://example.com/one.png)';
    const view=render(<ConversationMarkdown {...props} streaming content={first}/>);
    const image=screen.getByRole('button',{name:'预览图片 第一张'});
    view.rerender(<ConversationMarkdown {...props} streaming content={first+'\n\n[![第二张](https://example.com/two.png)](https://example.com/full.png)\n\n后续说明。'}/>);
    const paragraphs=[...view.container.querySelectorAll('p')];
    expect(paragraphs.map(p=>p.classList.contains('conversation-image-paragraph'))).toEqual([false,true,true,false]);
    expect(screen.getByRole('button',{name:'预览图片 第一张'})).toBe(image);
    expect(screen.getByRole('button',{name:'预览图片 第二张'})).toBeVisible();
    view.rerender(<ConversationMarkdown {...props} content={first+'\n\n[![第二张](https://example.com/two.png)](https://example.com/full.png)\n\n后续说明。'}/>);
    expect(view.container.querySelectorAll('.conversation-image-paragraph')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button',{name:'预览图片 第二张'}));expect(screen.getByRole('dialog',{name:'图片预览 · 第二张'})).toBeVisible();
  });
  it.each(['完成。','- 第一项\n- 最后一项','- 第一项\n\n- 最后一项','- 第一项\n  - 最后子项','> 引用结论。'])('keeps one metadata footer in the last prose block: %s',content=>{
    const view=render(<ConversationMarkdown {...props} content={content} footer={<time>12:30</time>}/>);
    expect(view.container.querySelectorAll('time')).toHaveLength(1);expect(view.container.querySelector('.conversation-inline-meta time')).toHaveTextContent('12:30');
  });
  it('renders quoted Chinese strong text without interpreting code or escaped markers',()=>{
    const view=render(<ConversationMarkdown {...props} content={'**“重点”**内容\n\n`**“代码”**内容`\n\n\\*\\*“原样”\\*\\*内容'}/>);
    expect(view.container.querySelector('strong')).toHaveTextContent('“重点”');expect(view.container.querySelectorAll('strong')).toHaveLength(1);
    expect(view.container.querySelector('code')).toHaveTextContent('**“代码”**内容');expect(screen.getByText('**“原样”**内容')).toBeVisible();
  });
  it('keeps growing fences mounted, preserves wrapping and highlights settled code',async()=>{
    const view=render(<ConversationMarkdown {...props} streaming content={'## 示例\n\n```ts\nconst value = 1;'}/>);
    const pre=view.container.querySelector('pre');const heading=screen.getByRole('heading',{name:'示例'});const id=heading.id;
    fireEvent.click(screen.getByRole('button',{name:'代码自动换行'}));expect(pre).toHaveClass('conversation-code-wrap');
    const text='## 示例\n\n```ts\nconst value = 1;\nconsole.log(value);\n```\n\n完成。';
    view.rerender(<ConversationMarkdown {...props} streaming content={text}/>);
    expect(view.container.querySelector('pre')).toBe(pre);expect(screen.getByRole('heading',{name:'示例'}).id).toBe(id);
    view.rerender(<ConversationMarkdown {...props} content={text}/>);
    expect(view.container.querySelector('pre')).toBe(pre);expect(pre).toHaveClass('conversation-code-wrap');
    await waitFor(()=>expect(pre?.querySelector('.tok-keyword')).toHaveTextContent('const'));
  });
  it('expands a live code block, preserves wrap and focus, and dismisses it when the session is hidden',()=>{
    const code=(content:string,active=true)=><ConversationImagePreviewRoot active={active}>
      <ConversationMarkdown {...props} streaming content={content}/>
    </ConversationImagePreviewRoot>;
    const first='```ts\nconst value = 1;';
    const view=render(code(first));
    const expand=screen.getByRole('button',{name:'放大代码'});
    expand.focus();
    fireEvent.click(expand);
    const dialog=screen.getByRole('dialog',{name:'代码预览 · ts'});
    expect(within(dialog).getByLabelText('代码内容')).toHaveTextContent('const value = 1;');
    fireEvent.click(within(dialog).getByRole('button',{name:'代码自动换行'}));
    const next=first+'\nconsole.log(value);\n```';
    view.rerender(code(next));
    expect(within(dialog).getByLabelText('代码内容')).toHaveTextContent('console.log(value);');
    fireEvent.keyDown(dialog,{key:'Escape'});
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(expand).toHaveFocus();
    expect(screen.getByLabelText('代码内容')).toHaveClass('conversation-code-wrap');
    fireEvent.click(expand);
    view.rerender(code(next,false));
    expect(screen.queryByRole('dialog')).toBeNull();
    view.rerender(code(next));
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it.each([true,false])('keeps the directory visible after path resolution (streaming=%s)', async streaming=>{
    const path='/etc/security/limits.conf';
    const content=['修改 '+path+'。','修改 `'+path+'`。','[limits.conf]('+path+')',
      '[`limits.conf`]('+path+')','[说明]('+path+')','[配置文件](config/app.conf#L3)',
      '[limits.conf](https://example.org/limits.conf)'].join('\n\n');
    render(<ConversationMarkdown {...props} content={content} streaming={streaming}/>);
    await waitFor(()=>expect(screen.getAllByRole('link',{name:path})).toHaveLength(4));
    for(const link of screen.getAllByRole('link',{name:path})) {
      expect(link).toHaveTextContent(path);
      expect(link).toHaveAttribute('data-chat-artifact-name','limits.conf');
      expect(link).toHaveAttribute('href',path);
    }
    expect(screen.getByRole('link',{name:'说明'})).toHaveTextContent(/^说明$/);
    expect(screen.getByRole('link',{name:'配置文件'})).toHaveTextContent('config/app.conf:3');
    expect(screen.getByRole('link',{name:'limits.conf'})).toHaveAttribute('href','https://example.org/limits.conf');
  });
  it('keeps same-name files distinct even before lookup, with formatted or abbreviated path labels',async()=>{
    const content='[**limits.conf**](/etc/security/limits.conf) · [security/limits.conf](/backup/security/limits.conf) · [/work/project/src/main.ts](src/main.ts#L9) · [limits.conf:24](/opt/limits.conf)';
    const view=render(<ConversationMarkdown {...props} content={content}/>);
    const paths=['/etc/security/limits.conf','/backup/security/limits.conf','/work/project/src/main.ts:9','/opt/limits.conf:24'];
    for(const path of paths)expect(view.container).toHaveTextContent(path);
    for(const path of paths)expect(await screen.findByRole('link',{name:path})).toHaveTextContent(path);
  });
  it('preserves authored link labels and complete paths inside linked code without nested links',async()=>{
    render(<ConversationMarkdown {...props} content={'[**验证**](src/main.ts#L25C4) · [`src/main.ts:17`](src/main.ts:17) · [`README.md`](https://example.com)'}/>);
    const check=await screen.findByRole('link',{name:'验证'});
    expect(within(check).getByText('验证').tagName).toBe('STRONG');
    expect(check).toHaveTextContent('main.ts:25:4');
    expect(await screen.findByRole('link',{name:'src/main.ts:17'})).toBeVisible();
    expect(screen.getByRole('link',{name:'README.md'})).toHaveAttribute('href','https://example.com');
    expect(document.querySelectorAll('a a')).toHaveLength(0);
  });
  it.each(['agent','superAgent'])('shows every %s reply table row without pagination',kind=>{
    const content = ['| 项目 |','| --- |',...Array.from({length:12},(_,index)=>`| 项目 ${index+1} |`)].join('\n');
    render(kind==='agent' ? <ConversationMarkdown {...props} content={content}/> : <MarkdownDocument content={content}/>);
    const table = within(screen.getByRole('region',{name:'横向滚动表格'}));
    expect(table.getAllByRole('cell')).toHaveLength(12);
    expect(screen.queryByRole('group',{name:'表格分页'})).not.toBeInTheDocument();
  });
  it('renders tables, task lists and file links while treating raw HTML as inert',async()=>{
    const onOpenFile=vi.fn();const view=render(<ConversationMarkdown {...props} onOpenFile={onOpenFile} content={'## 内容\n\n| 列名 | 数值 |\n| --- | --- |\n| 测试 | 42 |\n\n- [x] 完成\n- [ ] 待处理\n\n[说明](README.md)\n\n<script>window.bad=1</script>'}/>);
    expect(screen.getByRole('region',{name:'横向滚动表格'})).toContainElement(screen.getByRole('table'));
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);expect(view.container.querySelector('script')).toBeNull();
    fireEvent.click(await screen.findByRole('link',{name:'说明'}));expect(onOpenFile).not.toHaveBeenCalled();expect(screen.getByRole('dialog',{name:'文件预览 · README.md'})).toBeVisible();
  });
  it('shows complete paths in a rendered skill prompt while preserving access checks',async()=>{
    const installed='/work/project/.codex/skills';
    const shared='/work/project/.agents/skills';
    const inaccessible='/unavailable/.codex/skills/.system';
    vi.spyOn(apiModule,'fetchJSON').mockImplementation(async url=>{
      const path=new URL(url,'http://test').searchParams.get('path');
      if(path===inaccessible)throw Error('Access denied');
      return {path,type:'directory'} as never;
    });
    const text=['<skills_instructions>','### Skill roots',
      '- `r0` = '+installed,'- `r1` = `'+shared+'`','- `r2` = '+inaccessible,
      '</skills_instructions>'].join('\n');
    render(<ConversationAutomaticContext {...props} message={{id:'skills',role:'user',text,timestamp:null}}
      context={{kind:'skills',source:'',label:'技能说明'}} copied={false} onCopy={()=>{}}/>);
    fireEvent.click(screen.getByRole('button',{name:/技能说明/}));
    const dialog=within(screen.getByRole('dialog',{name:'自动信息 · 技能说明'}));
    expect(await dialog.findByRole('link',{name:installed})).toHaveAttribute('href',installed);
    expect(await dialog.findByRole('link',{name:shared})).toHaveAttribute('href',shared);
    expect(dialog.getByRole('list')).toHaveTextContent(inaccessible);
    expect(dialog.queryByRole('link',{name:inaccessible})).not.toBeInTheDocument();
  });
  it('keeps unavailable automatic paths as text and explains explicit links on click',async()=>{
    const stat=vi.spyOn(apiModule,'fetchJSON').mockImplementation(async url=>{
      const path=new URL(url,'http://test').searchParams.get('path');
      if(path==='/work/project/README.md')return {path,type:'file'} as never;
      if(path==='/tmp/special')return {path,type:'other'} as never;
      const status=path?.startsWith('/restricted')?403:404;
      throw new apiModule.ApiError('Unavailable',status);
    });
    render(<ConversationMarkdown {...props} content={'映射：`/tmp/libExample.so`，源码：/tmp/missing.ts:24。 [**受限文档**](/restricted/notes.txt) · [特殊路径](/tmp/special) · [项目说明](README.md)'}/>);
    expect(await screen.findByRole('link',{name:'项目说明'})).toBeVisible();
    expect(screen.getByText('/tmp/libExample.so')).toBeVisible();
    expect(screen.getByText(/源码：\/tmp\/missing\.ts:24/)).toBeVisible();
    expect(screen.getByText('受限文档').tagName).toBe('STRONG');
    expect(screen.getByRole('link',{name:'特殊路径'})).not.toHaveAttribute('data-chat-artifact');
    const denied=screen.getByRole('link',{name:'受限文档'});
    expect(denied).not.toHaveAttribute('data-chat-artifact');
    fireEvent.click(denied);
    const alert=await screen.findByRole('alert');
    expect(alert).toHaveTextContent('没有权限访问此路径');
    expect(alert).toHaveTextContent('/restricted/notes.txt');
    expect(stat).toHaveBeenCalledWith('/files/stat?path=%2Ftmp%2FlibExample.so',expect.anything());
    expect(stat).toHaveBeenCalledWith('/files/stat?path=%2Fwork%2Fproject%2FREADME.md&project_id=project',expect.anything());
  });
  it('checks only the current artifact directory for relative filenames and prefixed paths',async()=>{
    const paths:string[]=[];
    vi.spyOn(apiModule,'fetchJSON').mockImplementation(async url=>{
      const query=new URL(url,'http://test').searchParams;
      const path=query.get('path')!;
      paths.push(path);
      if(path.startsWith('/tabs/')||path==='/work/project/artifacts/same.md')return {path,type:'file'} as never;
      throw new apiModule.ApiError('unavailable',path.endsWith('private.pdf')?403:path.endsWith('error.pdf')?500:404);
    });
    const links='[原件](artifacts/same.md) [网页](./index.html) [报告](report.pdf) [分组](artifacts/sub/a%20b.md#L3) '
      +'[受限](./private.pdf) [失败](error.pdf) [代码](./src/main.ts) [绝对](/work/project/abs.md) '
      +'[跳出](artifacts/%2e%2e/%2e%2e/other.md) [外链](https://example.org)';
    const view=(directory:string)=><ConversationArtifactDirectory.Provider value={directory}>
      <ConversationMarkdown {...props} streaming content={links}/>
    </ConversationArtifactDirectory.Provider>;
    const rendered=render(view('/tabs/a/artifacts'));
    expect(await screen.findByRole('link',{name:'网页'})).toHaveAttribute('data-chat-artifact','/tabs/a/artifacts/index.html');
    expect(screen.getByRole('link',{name:'报告'})).toHaveAttribute('data-chat-artifact','/tabs/a/artifacts/report.pdf');
    expect(screen.getByRole('link',{name:'分组'})).toHaveAttribute('data-chat-artifact','/tabs/a/artifacts/sub/a b.md');
    expect(screen.getByRole('link',{name:'原件'})).toHaveAttribute('data-chat-artifact','/work/project/artifacts/same.md');
    expect(screen.getByRole('link',{name:'外链'})).toHaveAttribute('href','https://example.org');
    expect(paths.filter(path=>path.startsWith('/tabs/')).sort()).toEqual([
      '/tabs/a/artifacts/index.html','/tabs/a/artifacts/report.pdf','/tabs/a/artifacts/sub/a b.md',
    ]);
    expect(paths).not.toContain('/work/other.md');
    rendered.rerender(view('/tabs/b/artifacts'));
    expect(await screen.findByRole('link',{name:'报告'})).toHaveAttribute('data-chat-artifact','/tabs/b/artifacts/report.pdf');
  });
  it('reports the original missing relative path without adding a deliverable',async()=>{
    vi.spyOn(apiModule,'fetchJSON').mockRejectedValue(new apiModule.ApiError('missing',404));
    render(<ConversationArtifactDirectory.Provider value="/tabs/example/artifacts">
      <ConversationMarkdown {...props} content="[报告](./artifacts/gone.pdf)"/>
    </ConversationArtifactDirectory.Provider>);
    const link=await screen.findByRole('link',{name:'报告'});
    expect(link).not.toHaveAttribute('data-chat-artifact');
    fireEvent.click(link);
    const alert=await screen.findByRole('alert');
    expect(alert).toHaveTextContent('路径不存在或已被删除');
    expect(alert).toHaveTextContent('./artifacts/gone.pdf');
  });
  it('resolves inline and linked image previews to the same agent as the download',async()=>{
    vi.spyOn(apiModule,'fetchJSON').mockImplementation(async url=>{
      const path=new URL(url,'http://test').searchParams.get('path')!;
      if(path.startsWith('/work/'))throw new apiModule.ApiError('missing',404);
      return {path,type:'file'} as never;
    });
    const preview=vi.spyOn(apiModule.api.files,'preview').mockResolvedValue(new Blob(['png']));
    vi.spyOn(URL,'createObjectURL').mockReturnValue('blob:image');
    render(<ConversationArtifactDirectory.Provider value="/tabs/example/artifacts">
      <ConversationMarkdown {...props} content="![图片](artifacts/photo.png) [截图](./chart.png)"/>
    </ConversationArtifactDirectory.Provider>);
    const path='/tabs/example/artifacts/';
    expect(await screen.findByRole('link',{name:'截图'})).toHaveAttribute('data-chat-artifact',path+'chart.png');
    for(const file of ['photo.png','chart.png'])expect(preview).toHaveBeenCalledWith(path+file,expect.any(AbortSignal),'project');
    expect(await screen.findByRole('button',{name:'预览图片 图片'})).toHaveAttribute('data-chat-artifact',path+'photo.png');
  });
  it('opens external absolute paths and file URLs through the authorized file preview',async()=>{
    render(<ConversationMarkdown {...props} content={'[脚本](/data/ymchen/dolphindb_exporter/scripts/export_cpu_metrics.py)\n\n[截图](file:///tmp/ops945.png)'}/>);
    expect(await screen.findByRole('link',{name:'脚本'})).toHaveTextContent(/^脚本$/);
    expect(await screen.findByRole('link',{name:'截图'})).toHaveTextContent(/^截图$/);
    fireEvent.click(screen.getByRole('link',{name:/脚本/}));expect(screen.getByRole('dialog',{name:'文件预览 · export_cpu_metrics.py'})).toBeVisible();
    fireEvent.click(screen.getByRole('button',{name:'关闭文件预览 · export_cpu_metrics.py'}));
    fireEvent.click(screen.getByRole('link',{name:/截图/}));expect(screen.getByRole('dialog',{name:'文件预览 · ops945.png'})).toBeVisible();
  });
  it('opens plain paths, inline-code files and sandbox image links through server authorization',async()=>{
    render(<ConversationMarkdown {...props} content={'文件在 /tmp/output.csv。源码：`/data/source.py:24`，图片：[查看](sandbox:/tmp/chart.png)。命令：`Object.values`。'}/>);
    for(const [name,title] of [[/output.csv/,'output.csv'],['/data/source.py:24','source.py'],[/查看/,'chart.png']] as const){
      fireEvent.click(await screen.findByRole('link',{name}));expect(screen.getByRole('dialog',{name:'文件预览 · '+title})).toBeVisible();
      fireEvent.click(screen.getByRole('button',{name:'关闭文件预览 · '+title}));
    }
    expect(screen.getByText('Object.values').closest('a')).toBeNull();
  });
  it.each([
    ['[源码](src/main.ts:24:5)','源码','24','5'],
    ['[源码](file:///work/project/src/main.ts#L85)','源码','85',undefined],
    ['在 /work/project/src/main.ts:53。','/work/project/src/main.ts:53','53',undefined],
    ['`src/main.ts:17`','src/main.ts:17','17',undefined],
  ])('forwards source positions without including them in the file path: %s',async(content,link,line,column)=>{
    const stat=vi.spyOn(apiModule,'fetchJSON').mockResolvedValue({path:'/work/project/src/main.ts',type:'file'});
    try {
      render(<ConversationMarkdown {...props} content={content}/>);
      const reference=await screen.findByRole('link',{name:link});
      const suffix=column?`:${line}:${column}`:`:${line}`;
      expect(reference).toHaveTextContent('main.ts'+suffix);
      expect(reference).toHaveAttribute('title','/work/project/src/main.ts'+suffix);
      fireEvent.click(reference);
      const preview=await screen.findByTestId('source-preview');
      expect(preview).toHaveTextContent('/work/project/src/main.ts');
      expect(preview).toHaveAttribute('data-line',line);
      if(column)expect(preview).toHaveAttribute('data-column',column);
      expect(stat).toHaveBeenCalledWith('/files/stat?path=%2Fwork%2Fproject%2Fsrc%2Fmain.ts&project_id=project',expect.anything());
    } finally {stat.mockRestore();}
  });
  it('accepts local links without accepting remote file hosts or unsafe schemes',()=>{
    expect(conversationFileLink('/data/project/x.py:24','/work/project')).toBe('/data/project/x.py');
    expect(conversationFileLink('file:///tmp/a%20b.png','/work/project')).toBe('/tmp/a b.png');
    expect(conversationFileLink('/tmp/100%.py','/work/project')).toBe('/tmp/100%.py');
    expect(conversationFileLink('../../other/file.md','/work/project')).toBeNull();
    for(const value of ['javascript:alert(1)','file://otherhost/private','//example.com/path','#section','%00bad'])expect(conversationFileLink(value,'/work/project')).toBeNull();
  });
  it('repairs incomplete tables and resolves document-wide reference links and footnotes',()=>{
    const view=render(<ConversationMarkdown {...props} streaming content={'首段。\n\n| 名称 | 数值 |'}/>);
    view.rerender(<ConversationMarkdown {...props} content={'首段。\n\n| 名称 | 数值 |\n| --- | --- |\n| A | 1 |\n\n[文档][ref]\n\n注释[^a]\n\n[ref]: https://example.com\n[^a]: 完整脚注'}/>);
    expect(screen.getByRole('table')).toHaveTextContent('A');expect(screen.getByRole('link',{name:'文档'})).toHaveAttribute('href','https://example.com');
    expect(screen.getByText('完整脚注')).toBeVisible();
  });
  it('renders newly appended streamed headings after a settled baseline',()=>{
    const text='## 已有内容\n\n原文。';const view=render(<ConversationMarkdown {...props} content={text}/>);
    view.rerender(<ConversationMarkdown {...props} streaming content={text+'\n\n## 新增章节\n\n继续输出'}/>);
    expect(screen.getByRole('heading',{name:'新增章节'})).toBeVisible();expect(screen.getByText('原文。')).toBeVisible();
    view.rerender(<ConversationMarkdown {...props} streaming content={text+'\n\n## 新增章节\n\n继续输出中。'}/>);
    expect(screen.getByText('继续输出中。')).toBeVisible();
  });
  it('only resolves project files and preserves encoded paths and line suffixes',()=>{
    expect(conversationLocalPath('src/My%20File.ts:24','/work/project')).toBe('/work/project/src/My File.ts');
    expect(conversationLocalPath('/work/project/README.md#L3','/work/project')).toBe('/work/project/README.md');
    for(const href of ['../../private.txt','javascript:alert(1)','//external/path','#section','%00bad'])expect(conversationLocalPath(href,'/work/project')).toBeNull();
  });
});
describe('stream block frontier',()=>{
  it('retains frozen blocks and global offsets while only the trailing blocks grow',()=>{
    const parser=new ConversationMarkdownBlocks();const first=parser.update('第一段。\n\n第二段。\n\n第三段。',true);
    const next=parser.update('第一段。\n\n第二段。\n\n第三段。继续。\n\n第四段。',true);
    expect(next[0]).toBe(first[0]);expect(next.map(block=>block.source).join('')).toBe('第一段。\n\n第二段。\n\n第三段。继续。\n\n第四段。');
    expect(new Set(next.map(block=>block.key)).size).toBe(next.length);
    expect(parser.update('重新开始',false).map(block=>block.source).join('')).toBe('重新开始');
  });
});

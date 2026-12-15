import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FileExplorer } from '../src/components/FileExplorer';
import { MarkdownDocument } from '../src/components/MarkdownContent';
import { ConversationMarkdown } from '../src/components/ConversationMarkdown';
import { MarkdownFilePreview, MarkdownFileView } from '../src/components/MarkdownFileView';
import { SpreadsheetPreview } from '../src/components/SpreadsheetPreview';
import { api } from '../src/lib/api';
import type { PreviewCell } from '../src/lib/spreadsheet-preview';

vi.mock('@uiw/react-codemirror', async importOriginal => ({
  ...await importOriginal<typeof import('@uiw/react-codemirror')>(),
  default: ({ value }: { value: string }) => <textarea aria-label="源码内容" readOnly value={value} />,
}));

vi.mock('../src/lib/api', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/api')>('../src/lib/api');
  return {
    ...actual,
    api: {
      ...actual.api,
      files: { ...actual.api.files, list: vi.fn(), read: vi.fn(), preview: vi.fn() },
    },
  };
});

beforeEach(() => {
  vi.clearAllMocks();
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('URL', Object.assign(URL, {
    createObjectURL: vi.fn(() => 'blob:diagram'),
    revokeObjectURL: vi.fn(),
  }));
  vi.mocked(api.files.list).mockResolvedValue({
    path: '/project',
    files: [{ name: 'README.md', type: 'file', size: 100, extension: 'md' }],
  });
  vi.mocked(api.files.read).mockImplementation(async (path) => ({
    path,
    content: path.endsWith('README.md')
      ? '## 先看整体流程\n\n[diagram](backupRestore.png)\n\n![backupRestore](./backupRestore.png)\n\n1. `initParamsEnv`\n   作用：检查环境\n\n2. `initFunctionEnv`\n   作用：初始化函数'
      : '',
    extension: path.endsWith('.md') ? 'md' : 'png',
    size: 100,
    previewType: path.endsWith('.md') ? 'text' : 'image',
  }));
  vi.mocked(api.files.preview).mockResolvedValue(new Blob(['image'], { type: 'image/png' }));
});

describe('Markdown file preview', () => {
  it('loads a relative image through the scoped file preview API', async () => {
    render(<FileExplorer rootPath="/project" projectId="project-1" />);
    fireEvent.click(await screen.findByText('README.md'));

    const image = await screen.findByRole('img', { name: 'backupRestore' });
    await waitFor(() => expect(image).toHaveAttribute('src', 'blob:diagram'));
    expect(api.files.preview).toHaveBeenCalledWith('/project/backupRestore.png', expect.any(AbortSignal), 'project-1');
  });

  it('keeps readonly image nodes and Blob URLs stable across workspace rerenders',async()=>{
    const view=render(<FileExplorer rootPath="/project" projectId="project-1" readOnly/>);fireEvent.click(await screen.findByText('README.md'));const image=await screen.findByRole('img',{name:'backupRestore'});await waitFor(()=>expect(image).toHaveAttribute('src','blob:diagram'));
    for(let index=0;index<5;index++)view.rerender(<FileExplorer rootPath="/project" projectId="project-1" readOnly active={index%2===0}/>);
    expect(screen.getByRole('img',{name:'backupRestore'})).toBe(image);expect(api.files.preview).toHaveBeenCalledTimes(1);expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    fireEvent.click(image);expect(await screen.findByRole('dialog',{name:'图片预览 · backupRestore'})).toBeVisible();fireEvent.keyDown(screen.getByRole('dialog'),{key:'Escape'});expect(screen.queryByRole('dialog')).not.toBeInTheDocument();expect(screen.getByRole('img',{name:'backupRestore'})).toBe(image);
  });
  it('opens relative file links with Ctrl-click while editing', async () => {
    render(<FileExplorer rootPath="/project" projectId="project-1" />);
    fireEvent.click(await screen.findByText('README.md'));
    fireEvent.click(await screen.findByRole('link', { name: 'diagram' }), { ctrlKey: true });

    await waitFor(() => expect(api.files.read).toHaveBeenCalledWith('/project/backupRestore.png', 'project-1'));
  });

  it('defaults to rendered Markdown for a positioned link and when reopening an existing tab', async () => {
    const path = '/project/README.md';
    const { rerender } = render(<FileExplorer rootPath="/project" readOnly openFileRequest={{ path, key: 1, position: { line: 1 } }} />);
    expect(await screen.findByRole('heading', { name: '先看整体流程' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '源码' }));
    const source = screen.getByRole<HTMLTextAreaElement>('textbox', { name: '源码内容' });
    expect(source.value).toContain('## 先看整体流程');
    expect(screen.getByText('第 1 行')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '渲染预览' }));
    expect(await screen.findByRole('heading', { name: '先看整体流程' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: '源码' }));
    rerender(<FileExplorer rootPath="/project" readOnly openFileRequest={{ path, key: 2, position: { line: 3 } }} />);
    expect(await screen.findByRole('heading', { name: '先看整体流程' })).toBeVisible();
    expect(api.files.read).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: '源码' }));
    expect(screen.getByText('第 3 行')).toBeVisible();
  });

  it('scrolls to the rendered table row for its original line after frontmatter', async () => {
    const path = '/project/README.md';
    const lines = [
      '---', 'title: 配置说明', '---', '', '# 部署参数', '',
      '| 入口 | 说明 |', '| --- | --- |', '| 正常入口 | 第一项 |', '| 目标入口 | 第二项 |',
    ];
    vi.mocked(api.files.read).mockResolvedValueOnce({
      path, extension: 'md', size: 100, previewType: 'text', content: lines.join('\n'),
    });
    render(<FileExplorer rootPath="/project" readOnly openFileRequest={{ path, key: 1, position: { line: 10 } }} />);
    const target = await screen.findByRole('row', { name: '目标入口 第二项' });
    expect(target).toHaveClass('document-line-target');
    expect(screen.getByRole('row', { name: '正常入口 第一项' })).not.toHaveClass('document-line-target');
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(target);
    expect(screen.getByText('第 10 行')).toBeVisible();
  });

  it('keeps the code toolbar and highlights the block for a linked source line', async () => {
    const path = '/project/README.md';
    vi.mocked(api.files.read).mockResolvedValueOnce({
      path, extension: 'md', size: 80, previewType: 'text', content: '# 示例\n\n~~~ts\nconst n = 1;\n~~~',
    });
    render(<FileExplorer rootPath="/project" readOnly openFileRequest={{path, key: 1, position: {line: 4}}}/>);
    const pre = await screen.findByLabelText('代码内容');
    expect(pre.closest('.document-line-target')).toContainElement(screen.getByRole('button', {name:'放大代码'}));
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(pre.closest('.document-line-target'));
  });

  it('defaults to source when only a line range of a Markdown file can be loaded', async () => {
    const path = '/project/README.md';
    vi.mocked(api.files.read).mockResolvedValueOnce({
      path, extension: 'md', size: 6 * 1024 * 1024, previewType: 'text',
      content: 'partial text\n## 大文档的目标段落',
      lineWindow: { firstLine: 105, lastLine: 106, targetLine: 106 },
    });
    render(<FileExplorer rootPath="/project" readOnly openFileRequest={{ path, key: 1, position: { line: 106 } }} />);
    expect(await screen.findByRole('textbox', { name: '源码内容' })).toHaveValue('partial text\n## 大文档的目标段落');
    expect(screen.getByText('第 106 行')).toBeVisible();
    expect(screen.getByText('预览 105–106 行')).toBeVisible();
  });

});

it.each(['file', 'superAgent', 'workspace'])('renders the same Markdown as a conversation in %s', async kind => {
  const content = ['# 说明', '', '**中文“强调”**后文', '', '~~~js', 'const n = 1;', '~~~', '',
    '| 项目 |', '| --- |', ...Array.from({length:12}, (_,i) => '| 项目 ' + (i+1) + ' |')].join('\n');
  vi.mocked(api.files.read).mockResolvedValueOnce({
    path:'/project/README.md', extension:'md', size:content.length, previewType:'text', content,
  });
  const {container} = render(<>
    <div data-testid="reply"><ConversationMarkdown content={content} messageId="reply" projectId={null} onNavigate={()=>{}}/></div>
    <div data-testid="preview">{kind === 'workspace'
      ? <FileExplorer rootPath="/project" readOnly openFileRequest={{ path:'/project/README.md', key:1 }}/>
      : kind === 'superAgent' ? <MarkdownDocument content={content}/> : <MarkdownFilePreview content={content}/>}</div>
  </>);
  const preview = within(screen.getByTestId('preview'));
  await preview.findByRole('heading', {name:'说明'});
  expect(preview.getAllByRole('cell')).toHaveLength(12);
  expect(preview.queryByRole('group',{name:'表格分页'})).toBeNull();
  const expected = container.querySelector('[data-testid=reply] .conversation-markdown')!;
  const actual = container.querySelector('[data-testid=preview] .conversation-markdown')!;
  expect(actual).toBeInTheDocument();
  for (const tag of ['h1','strong','pre','table']) {
    expect(actual.querySelector(tag)?.textContent).toBe(expected.querySelector(tag)!.textContent);
  }
  fireEvent.click(preview.getByRole('button',{name:'代码自动换行'}));
  expect(preview.getByLabelText('代码内容')).toHaveClass('conversation-code-wrap');
});

it('keeps source literal and avoids resolving untrusted paths as conversation attachments', () => {
  const content = '# 示例\n\n`/private/file.md` ![图片](/private/image.png)\n';
  const {container} = render(<MarkdownFileView content={content}/>);
  expect(container.querySelector('img, [data-chat-artifact]')).toBeNull();
  expect(api.files.preview).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', {name:'查看源码'}));
  expect(screen.getByLabelText('代码内容').textContent).toBe(content);
  expect(screen.getByRole('button', {name:'复制代码'})).toBeVisible();
});

it('keeps original row numbers and repeats merged cells across worksheet pages', () => {
  const rows:PreviewCell[][] = Array.from({length:12},(_,index)=>[{text:'内容 '+(index+1)}]);
  rows[9]=[{text:'合并列',rowSpan:3},{text:'内容 10'}];
  render(<SpreadsheetPreview sheets={[{name:'表一',rows,truncated:false}]}/>);
  const table = within(screen.getByRole('table'));
  const footer = within(screen.getByRole('group',{name:'工作表分页'}));
  fireEvent.change(footer.getByRole('combobox',{name:'每页条数'}),{target:{value:'10'}});
  expect(table.getByRole('cell',{name:'合并列'})).toHaveAttribute('rowspan','1');
  fireEvent.click(footer.getByRole('button',{name:'下一页'}));
  expect(table.getByRole('columnheader',{name:'11',exact:true})).toBeVisible();
  expect(table.getByRole('cell',{name:'合并列'})).toHaveAttribute('rowspan','2');
  expect(table.queryByText('内容 10',{exact:true})).not.toBeInTheDocument();
  expect(table.getByRole('cell',{name:'内容 12'})).toBeVisible();
});

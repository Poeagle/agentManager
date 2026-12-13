import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { FileExplorer } from '../src/components/FileExplorer';
import { MarkdownFilePreview } from '../src/components/MarkdownFileView';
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

it('changes the page of a Markdown table without removing the header', () => {
  const content = ['| 项目 |','| --- |',...Array.from({length:12},(_,index)=>`| 项目 ${index+1} |`)].join('\n');
  render(<MarkdownFilePreview content={content}/>);
  const table = within(screen.getByRole('table'));
  const footer = within(screen.getByRole('group',{name:'表格分页'}));
  expect(table.getByText('项目 12',{exact:true})).toBeVisible();
  fireEvent.change(footer.getByRole('combobox',{name:'每页条数'}),{target:{value:'10'}});
  expect(table.queryByText('项目 12',{exact:true})).not.toBeInTheDocument();
  fireEvent.click(footer.getByRole('button',{name:'下一页'}));
  expect(table.getByRole('columnheader',{name:'项目'})).toBeVisible();
  expect(table.getByText('项目 12',{exact:true})).toBeVisible();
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

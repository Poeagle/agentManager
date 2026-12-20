import {fireEvent,render,screen,waitFor} from '@testing-library/react';
import {beforeEach,expect,it,vi} from 'vitest';
import {ConversationMarkdown} from '../src/components/ConversationMarkdown';
import {cleanMermaidSource, isMermaidCode, MermaidSourceError, renderMermaid} from '../src/lib/mermaid-render';
import {MermaidDiagram} from '../src/components/MermaidDiagram';
vi.mock('../src/lib/mermaid-render',async actual=>({...await actual<typeof import('../src/lib/mermaid-render')>(),renderMermaid:vi.fn()}));
beforeEach(()=>{vi.stubGlobal('URL',Object.assign(URL,{createObjectURL:vi.fn(()=>'blob:diagram'),revokeObjectURL:vi.fn()}));vi.mocked(renderMermaid).mockReset().mockResolvedValue('<svg/>');});
it('recognizes explicit and unlabelled diagrams without converting ordinary code',()=>{expect(isMermaidCode('flowchart TD\n A-->B')).toBe(true);expect(isMermaidCode('sequenceDiagram\n A->>B: Hi','')).toBe(true);expect(isMermaidCode('flowchart TD\n A-->B','bash')).toBe(false);expect(isMermaidCode('const a=1','js')).toBe(false);});
it('detects unlabelled XY diagrams while respecting explicit code languages',()=>{
  expect(isMermaidCode('xychart-beta\n x-axis [1月, 2月]')).toBe(true);
  expect(isMermaidCode('xychart horizontal\n bar [1, 2]')).toBe(true);
  expect(isMermaidCode('xychart\n bar [1, 2]', 'js')).toBe(false);
});
it('renders a diagram in conversation, keeps source toggle and lets invalid diagrams fall back to source',async()=>{const view=render(<ConversationMarkdown messageId="m" content={'```mermaid\nflowchart TD\n A-->B\n```'} projectId={null} onNavigate={()=>{}}/>);await screen.findByRole('img',{name:'Mermaid 图表'});expect(view.container.querySelector('.conversation-code')).toBeNull();fireEvent.click(screen.getByRole('button',{name:'查看源码'}));expect(view.container.querySelector('code')).toHaveTextContent('flowchart TD');vi.mocked(renderMermaid).mockRejectedValueOnce(Error('syntax'));view.rerender(<ConversationMarkdown messageId="m" content={'```mermaid\ninvalid diagram\n```'} projectId={null} onNavigate={()=>{}}/>);await waitFor(()=>expect(screen.getByRole('alert')).toHaveTextContent('图表暂时无法显示'));expect(view.container.querySelector('code')).toHaveTextContent('invalid diagram');});

it('shows the syntax line without replaying the failed diagram or leaking raw errors', async () => {
  vi.mocked(renderMermaid).mockRejectedValueOnce(new Error('Parse error on line 2:\ninternal diagnostic'));
  render(<ConversationMarkdown messageId="syntax" content={'```mermaid\nflowchart LR\n A[\n```'} projectId={null} onNavigate={()=>{}}/>);
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('第 2 行');
  expect(alert).not.toHaveTextContent('internal diagnostic');
  expect(renderMermaid).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', {name: '重试绘图'})).toBeNull();
  fireEvent.click(screen.getByRole('button', {name: '收起源码'}));
  expect(screen.queryByRole('code')).toBeNull();
});

it('preserves local validation messages without retrying a rejected source', async () => {
  const reason = '图表不支持加载外部图片，请使用文字节点。';
  vi.mocked(renderMermaid).mockRejectedValueOnce(new MermaidSourceError(reason));
  render(<MermaidDiagram source="flowchart LR"/>);
  expect(await screen.findByRole('alert')).toHaveTextContent(reason);
  expect(screen.queryByRole('button', { name: '重试绘图' })).toBeNull();
  expect(renderMermaid).toHaveBeenCalledTimes(1);
});

it('does not show a stale graph or surface a late error after switching sources', async () => {
  let rejectOld!: (error: Error) => void;
  const pending = new Promise<string>((_, reject) => { rejectOld = reject; });
  const view = render(<MermaidDiagram source="flowchart LR\nA --> B"/>);
  await screen.findByRole('img');
  vi.mocked(renderMermaid).mockReturnValueOnce(pending);
  view.rerender(<MermaidDiagram source="flowchart LR\nA --> C"/>);
  expect(screen.queryByRole('img')).toBeNull();
  await waitFor(() => expect(renderMermaid).toHaveBeenCalledTimes(2));
  view.rerender(<MermaidDiagram source="flowchart LR\nA --> D"/>);
  await screen.findByRole('img');
  rejectOld(new Error('Parse error on line 2'));
  await pending.catch(() => {});
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByRole('img')).toBeVisible();
});

it('does not suggest a nonexistent line at end of input', async () => {
  vi.mocked(renderMermaid).mockRejectedValueOnce(new Error('Parse error on line 4:'));
  render(<MermaidDiagram source={'flowchart LR\n A[\n'}/>);
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('语法');
  expect(alert).not.toHaveTextContent('第 4 行');
});

it('shows the diagram without a title row and keeps its actions accessible', async () => {
  render(<MermaidDiagram source="flowchart LR"/>);
  await screen.findByRole('button', { name: '放大 Mermaid 图表' });
  expect(screen.queryByText('Mermaid 图表')).toBeNull();
  expect(screen.getByRole('button', { name: '复制源码' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: '查看源码' }));
  expect(screen.getByRole('code')).toHaveTextContent('flowchart LR');
});

it('treats a detached fan-out note as a shared edge label only in flowcharts', () => {
  const edge = 'A --> B & C  (多副本)';
  expect(cleanMermaidSource(`graph LR\r\n${edge};\r\n`)).toBe('graph LR\r\nA -->|"多副本"| B & C;\r\n');
  const source = `flowchart TB
    A --> B & C(圆角节点)
    A -->|标签| B & C
    A --> B (说明)
    X["示例
    ${edge}
    结束"]`;
  expect(cleanMermaidSource(source)).toBe(source);
  expect(cleanMermaidSource(`sequenceDiagram\n${edge}`)).toBe(`sequenceDiagram\n${edge}`);
});

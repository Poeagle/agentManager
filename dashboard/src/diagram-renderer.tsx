import {createRoot} from 'react-dom/client';
import {flushSync} from 'react-dom';
import type {Root, RootContent} from 'mdast';
import {CodeBlock, MarkdownContent} from './components/MarkdownContent';
import {conversationSvgImage} from './lib/conversation-svg';
import './index.css';

// Only mount a single table. Reject mixed documents and resources before
// React creates any media, HTML previews or workspace link handlers.
function tableOnly() {
  return (tree: Root) => {
    const blocked = (node: RootContent): boolean =>
      ['image', 'imageReference', 'html'].includes(node.type) || ('children' in node && node.children.some(blocked));
    if (tree.children.length !== 1 || tree.children[0].type !== 'table' || blocked(tree.children[0])) tree.children = [];
  };
}

type Input = {type: 'mermaid' | 'svg' | 'table'; content: string; theme: 'light' | 'dark'};
const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

async function draw({type, content, theme}: Input) {
  document.documentElement.dataset.theme = theme === 'light' ? 'light' : 'midnight';
  const host = document.getElementById('root')!;
  const root = createRoot(host);
  flushSync(() => root.render(<div className="markdown-preview conversation-markdown">
    {type === 'table'
      ? <MarkdownContent remarkPlugins={[tableOnly]}>{content}</MarkdownContent>
      : <CodeBlock language={type} source={content}/>}
  </div>));
  // Let the same ResizeObserver as chat choose the chart layout.
  await frame();
  await frame();
  while (host.querySelector('[role=status]')) await frame();
  const error = host.querySelector('[role=alert]');
  if (error) return {error: error.textContent?.slice(0, 160)};
  const target = host.querySelector<HTMLElement>(type === 'table' ? '.conversation-table-scroll' : 'figure img');
  if (!target) return {error: type === 'table' ? '请提交单个 Markdown 表格，不能包含图片或 HTML' : '无效或不安全的 SVG'};
  let svg: string | undefined;
  if (target instanceof HTMLImageElement) {
    try { await target.decode(); } catch { return {error:'图片解码失败'}; }
    // Apply the same standalone SVG allowlist to generated markup as uploads.
    // Complex Mermaid output (e.g. HTML labels) may only be safe as a raster.
    const safe = conversationSvgImage(await (await fetch(target.src)).text());
    if (safe) svg = decodeURIComponent(safe.src.slice(safe.src.indexOf(',') + 1));
  } else {
    await document.fonts.ready;
    target.style.maxHeight = 'none';
    if (target.scrollWidth > target.clientWidth) {
      target.style.maxWidth = 'none';
      target.style.width = (target.scrollWidth + target.offsetWidth - target.clientWidth) + 'px';
    }
  }
  await frame();
  target.id = 'output';
  const {width, height} = target.getBoundingClientRect();
  return {width, height, svg};
}

// No URL parameters, postMessage listeners, or authenticated app bootstrap.
Object.assign(window, {drawDiagram: draw});

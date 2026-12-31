import {useNodeTrace} from './MermaidTrace';
import type {FlowTrace} from '../lib/mermaid-trace';
import {Check, CodeXml, Copy, Maximize2} from 'lucide-react';
import {useEffect,useMemo,useRef,useState} from 'react';
import {ImagePreview,useConversationImagePreview} from './ConversationImagePreview';
import {copyConversationText} from '../lib/conversation-clipboard';
import {cleanMermaidSource,renderMermaid,MermaidLoadError,MermaidSourceError} from '../lib/mermaid-render';
import { phoneLayout } from '../lib/phone-workspace';
import { hasChartLayout } from '../lib/mermaid-charts';
import type {ExportableImage} from '../lib/image-export';
import './MermaidDiagram.css';

type Failure = { message: string; retry: boolean };

function describeFailure(error: unknown, source: string): Failure {
  if (error instanceof MermaidLoadError) {
    return { message: 'Mermaid 渲染器加载失败。请检查网络后重试，仍失败时请刷新页面。', retry: true };
  }
  if (error instanceof MermaidSourceError) return { message: error.message, retry: false };
  const message = error instanceof Error ? error.message : '';
  const syntax = /^(?:parse|lexical|syntax) error(?: on line (\d+))?/i.exec(message);
  if (syntax || /^No diagram type detected/i.test(message)) {
    // Mermaid counts synthetic lines at EOF and parses the cleaned source.
    const number = Number(syntax?.[1]);
    const hasLine = number > 0 && number <= source.trimEnd().split('\n').length && cleanMermaidSource(source) === source;
    const line = hasLine ? `第 ${number} 行附近的` : '';
    return { message: '无法解析 Mermaid 图表，请检查' + line + '语法。', retry: false };
  }
  return { message: '图表暂时无法显示，请重试绘图。', retry: true };
}

type RenderResult = {
  request: { source: string; dark: boolean; streaming: boolean; attempt: number; width: number };
  image?: ExportableImage & {trace?: FlowTrace; load: () => Promise<Response>};
  failure?: Failure;
};

export function MermaidDiagram({ source, streaming = false }: { source: string; streaming?: boolean }) {
  const [result, setResult] = useState<RenderResult>();
  const [attempt, setAttempt] = useState(0);
  const [showSource, setShowSource] = useState<boolean>();
  const [expanded, setExpanded] = useState<RenderResult['image']>();
  const [copy, setCopy] = useState<{ source: string; ok: boolean }>();
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme !== 'light');
  const preview = useConversationImagePreview();
  const body = useRef<HTMLDivElement>(null);
  const flow = /^\s*(?:flowchart|graph)\s/im.test(source);
  const [phone, setPhone] = useState(() => window.matchMedia?.(phoneLayout).matches ?? false);
  useEffect(() => {
    if (!flow) return;
    const media = window.matchMedia?.(phoneLayout);
    if (!media) return;
    const update = () => setPhone(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [flow]);
  const [chartWidth, setChartWidth] = useState(800);
  const responsive = useMemo(() => hasChartLayout(cleanMermaidSource(source)), [source]);
  useEffect(() => {
    if (!responsive || !body.current || typeof ResizeObserver === 'undefined') return;
    // Use a few stable layouts so panel dragging doesn't enqueue a render per pixel.
    const observer = new ResizeObserver(([entry]) => {
      const space = entry.contentRect.width - 38; // Image padding and action rail.
      if (space > 0) setChartWidth(space < 340 ? 280 : space < 450 ? 360 : space < 650 ? 480 : 800);
    });
    observer.observe(body.current);
    return () => observer.disconnect();
  }, [responsive]);
  const phoneFlow = flow && phone;
  const width = responsive ? chartWidth : phoneFlow ? 360 : 800;
  const request = useMemo(() => ({ source, dark, streaming, attempt, width }), [source, dark, streaming, attempt, width]);
  const current = result?.request === request ? result : undefined;
  const image = current?.image;
  const trace = useNodeTrace(image?.trace);
  const failure = !streaming && current?.failure;
  const visible = showSource ?? Boolean(failure);
  useEffect(() => {
    const observer = new MutationObserver(() => setDark(document.documentElement.dataset.theme !== 'light'));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    let cancelled = false;
    let url: string | undefined;
    const { source, dark, streaming, attempt } = request;
    const timer = setTimeout(async () => {
      try {
        let trace: FlowTrace | undefined;
        const svg = await renderMermaid(source, dark, attempt > 0, request.width, value=>{ trace=value; });
        if (cancelled) return;
        const blob = new Blob([svg], { type: 'image/svg+xml' });
        url = URL.createObjectURL(blob);
        // An open preview owns its URL even when a resize replaces the inline SVG.
        setResult({ request, image: {
          trace, src: url, name: 'Mermaid 图表', mimeType: blob.type, mermaidSource: source,
          load: async () => new Response(blob),
        } });
      } catch (error) {
        if (!cancelled) setResult({ request, failure: describeFailure(error, source) });
      }
    }, streaming ? 350 : 0);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    };
  }, [request]);

  // Show the start of a wide diagram, then keep the reader's position when
  // tracing a node swaps the image for a highlighted copy.
  const positioned = useRef<string | null>(null);
  function positionFlow(viewport: HTMLDivElement) {
    if (!image || positioned.current === image.src) return;
    positioned.current = image.src;
    if (viewport.scrollWidth <= viewport.clientWidth) return;
    const direction = source.match(/^\s*(?:flowchart|graph)\s+(\w+)/im)?.[1].toUpperCase();
    if (direction === 'LR') return;
    if (direction === 'RL') {
      viewport.scrollLeft = viewport.scrollWidth;
      return;
    }
    const nodes = image.trace?.nodes;
    const top = nodes?.length ? nodes.reduce((a, b) => a.top <= b.top ? a : b) : undefined;
    const center = top ? (top.left + top.width / 2) / 100 : 0.5;
    viewport.scrollLeft = center * viewport.scrollWidth - viewport.clientWidth / 2;
  }

  const zoom = () => image && (preview ? preview(image) : setExpanded(image));
  const graphic = image && trace.renderImage({src:image.src,alt:'Mermaid 图表',onClick:zoom});
  const sourceLabel = visible ? '收起源码' : '查看源码';
  const copied = copy?.source === source && copy.ok;
  const copyLabel = copied ? '已复制' : '复制源码';
  return <figure className="mermaid-diagram" data-flow={flow || undefined} data-chart={responsive || undefined} aria-label="Mermaid 图表" contentEditable={false}>
    <div className="mermaid-diagram-body" ref={body}>
      {image ? <div className="mermaid-diagram-image">
        <button type="button" className="mermaid-diagram-zoom" data-chat-artifact="" data-chat-artifact-name="Mermaid 图表"
        aria-label="放大 Mermaid 图表" title="放大" onClick={zoom}>
          <Maximize2 size={14}/>
        </button>
        {phoneFlow ? <div className="mermaid-flow-scroll" onLoadCapture={event => positionFlow(event.currentTarget)}>
          {graphic}
        </div> : graphic}
      </div> : failure ? <p role="alert">
        {failure.message}
        {failure.retry && <button type="button" onClick={() => setAttempt(value => value + 1)}>重试绘图</button>}
      </p> : <p role="status">{streaming ? '正在接收图表…' : '正在绘制图表…'}</p>}
      <div className="mermaid-diagram-actions">
        <button type="button" aria-label={sourceLabel} title={sourceLabel} aria-expanded={visible} onClick={() => setShowSource(!visible)}>
          <CodeXml size={15}/>
        </button>
        <button type="button" aria-label={copyLabel} title={copyLabel} onClick={() => void copyConversationText(source).then(
          () => setCopy({source, ok: true}), () => setCopy({source, ok: false}),
        )}>{copied ? <Check size={14}/> : <Copy size={14}/>}</button>
      </div>
    </div>
    {trace.details}
    {copy?.source === source && !copy.ok && <p role="alert">复制失败，请展开源码手动复制。</p>}
    {visible && <pre className="mermaid-diagram-source source-code"><code>{source}</code></pre>}
    {expanded && <ImagePreview image={expanded} onClose={() => setExpanded(undefined)}/>}
  </figure>;
}

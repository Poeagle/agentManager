import {Maximize2} from 'lucide-react';
import {Children,isValidElement,useEffect,useMemo,useState,type ComponentProps} from 'react';
import {ImagePreview,useConversationImagePreview} from './ConversationImagePreview';
import {copyConversationText} from '../lib/conversation-clipboard';
import {cleanMermaidSource,isMermaidCode,renderMermaid,MermaidLoadError,MermaidSourceError} from '../lib/mermaid-render';
import type {ExportableImage} from '../lib/image-export';
import './MermaidDiagram.css';

export function MarkdownDiagramPre({children,...props}:ComponentProps<'pre'>&{node?:unknown}) {
  const code=Children.toArray(children).find(child=>isValidElement(child));
  if(isValidElement<{children?:unknown;className?:string}>(code)){
    const source=String(code.props.children??''),language=(code.props.className||'').replace(/^language-/,'').split(/\s/)[0];
    if(isMermaidCode(source,language))return <MermaidDiagram source={source}/>;
  }
  delete props.node;
  return <pre {...props}>{children}</pre>;
}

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
  request: { source: string; dark: boolean; streaming: boolean; attempt: number };
  image?: ExportableImage;
  failure?: Failure;
};

export function MermaidDiagram({ source, streaming = false }: { source: string; streaming?: boolean }) {
  const [result, setResult] = useState<RenderResult>();
  const [attempt, setAttempt] = useState(0);
  const [showSource, setShowSource] = useState<boolean>();
  const [expanded, setExpanded] = useState(false);
  const [copy, setCopy] = useState<{ source: string; ok: boolean }>();
  const [dark, setDark] = useState(() => document.documentElement.dataset.theme !== 'light');
  const preview = useConversationImagePreview();
  const request = useMemo(() => ({ source, dark, streaming, attempt }), [source, dark, streaming, attempt]);
  const current = result?.request === request ? result : undefined;
  const image = current?.image;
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
        const svg = await renderMermaid(source, dark, attempt > 0);
        if (cancelled) return;
        url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
        setResult({ request, image: { src: url, name: 'Mermaid 图表', mimeType: 'image/svg+xml', mermaidSource: source } });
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

  return <figure className="mermaid-diagram" aria-label="Mermaid 图表" contentEditable={false}>
    <figcaption>
      <span>Mermaid 图表</span>
      <div>
        {failure && failure.retry && <button type="button" onClick={() => setAttempt(value => value + 1)}>重试绘图</button>}
        <button type="button" aria-expanded={visible} onClick={() => setShowSource(!visible)}>{visible ? '收起源码' : '查看源码'}</button>
        <button type="button" onClick={() => void copyConversationText(source).then(
          () => setCopy({source, ok: true}), () => setCopy({source, ok: false}),
        )}>{copy?.source === source && copy.ok ? '已复制' : '复制源码'}</button>
      </div>
    </figcaption>
    {image && <button type="button" className="mermaid-diagram-image" data-chat-artifact="" data-chat-artifact-name="Mermaid 图表"
      aria-label="放大 Mermaid 图表" onClick={() => preview ? preview(image) : setExpanded(true)}>
      <img src={image.src} alt="Mermaid 图表"/>
      <span className="mermaid-diagram-zoom" aria-hidden="true"><Maximize2 size={13}/>放大</span>
    </button>}
    {!image && !failure && <p role="status">{streaming ? '正在接收图表…' : '正在绘制图表…'}</p>}
    {failure && <p role="alert">{failure.message}</p>}
    {copy?.source === source && !copy.ok && <p role="alert">复制失败，请展开源码手动复制。</p>}
    {visible && <pre className="mermaid-diagram-source source-code"><code>{source}</code></pre>}
    {expanded && image && <ImagePreview image={image} onClose={() => setExpanded(false)}/>}
  </figure>;
}

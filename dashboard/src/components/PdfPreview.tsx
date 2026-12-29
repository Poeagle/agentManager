import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { getDocument, GlobalWorkerOptions, type PDFDocumentProxy, type PDFPageProxy, type RenderTask } from 'pdfjs-dist/legacy/build/pdf.mjs';
import {pdfLayout,type PdfPageSize} from '../lib/pdf-layout';
import { pinch } from '../lib/phone-preview-zoom';
import { useTouchPhone } from '../lib/phone-workspace';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';

GlobalWorkerOptions.workerSrc = workerUrl;

interface Props {
  data: Uint8Array;
  fitWidth?: boolean;
}

function PdfZoomButton({increase, disabled, onZoom}: {
  increase: boolean;
  disabled: boolean;
  onZoom: (delta: number) => void;
}) {
  const lastTap = useRef(-Infinity);
  const activate = () => onZoom(increase ? 0.25 : -0.25);
  return <button type="button" disabled={disabled} aria-label={increase ? '放大 PDF' : '缩小 PDF'}
    className="shrink-0 rounded px-2 py-1 hover:bg-slate-100 disabled:opacity-40 pointer-coarse:size-11 pointer-coarse:text-xl touch-manipulation"
    onPointerDown={() => { lastTap.current = -Infinity; }}
    onPointerUp={event => {
      // Touch browsers may omit the subsequent click. Act on release and
      // consume only the compatibility click from this tap.
      if (disabled || event.pointerType !== 'touch' || !event.isPrimary) return;
      const button = event.currentTarget;
      if (!button.contains(button.ownerDocument.elementFromPoint(event.clientX, event.clientY))) return;
      lastTap.current = event.timeStamp;
      activate();
    }}
    onClick={event => {
      if (event.detail && event.timeStamp - lastTap.current < 700) return;
      activate();
    }}>{increase ? '+' : '−'}</button>;
}

function PdfPage({ document, number, width, renderWidth, scrollRoot }: {
  document: PDFDocumentProxy;
  number: number;
  width: number;
  renderWidth: number;
  scrollRoot: RefObject<HTMLDivElement | null>;
}) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const activeRenderRef = useRef<RenderTask | null>(null);
  const [visible, setVisible] = useState(false);
  const [loadedPage, setLoadedPage] = useState<{ document: PDFDocumentProxy; page: PDFPageProxy } | null>(null);
  const [renderedKey, setRenderedKey] = useState<string | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void document.getPage(number).then(page => {
      if (!cancelled) setLoadedPage({ document, page });
    }).catch(error => {
      if (!cancelled) setRenderError(error instanceof Error ? error.message : 'PDF 页面加载失败');
    });
    return () => { cancelled = true; };
  }, [document, number]);

  useEffect(() => {
    const wrapper = wrapperRef.current;
    if (!wrapper) return;
    if (typeof IntersectionObserver === 'undefined') {
      const timer = window.setTimeout(() => setVisible(true), 0);
      return () => window.clearTimeout(timer);
    }
    const observer = new IntersectionObserver(([entry]) => {
      const isVisible = entry.isIntersecting;
      setVisible(isVisible);
      if (!isVisible) {
        setRenderedKey(null);
        const canvas = canvasRef.current;
        if (canvas) { canvas.width = 0; canvas.height = 0; }
      }
    }, { root: scrollRoot.current, rootMargin: '600px 0px' });
    observer.observe(wrapper);
    return () => observer.disconnect();
  }, [scrollRoot]);

  const page = loadedPage?.document === document ? loadedPage.page : null;
  const viewport = useMemo(() => {
    if (!page || !renderWidth) return null;
    const base = page.getViewport({ scale: 1 });
    return page.getViewport({ scale: renderWidth / base.width });
  }, [page, renderWidth]);
  const renderKey = `${document.fingerprints[0]}:${number}:${renderWidth}`;

  useEffect(() => {
    if (!visible || !page || !viewport) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    let cancelled = false;
    let renderTask: RenderTask | null = null;
    void (async () => {
      // PDF.js cannot start a second render on the same canvas until the
      // previous task has finished cancelling (for example after fast scrolling).
      const previous = activeRenderRef.current;
      if (previous) {
        previous.cancel();
        try { await previous.promise; } catch { /* cancellation */ }
        if (activeRenderRef.current === previous) activeRenderRef.current = null;
      }
      if (cancelled) return;
      // Keep a high-DPI page bounded even at the largest phone zoom.
      const pixelRatio = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(16_000_000 / (viewport.width * viewport.height)));
      canvas.width = Math.floor(viewport.width * pixelRatio);
      canvas.height = Math.floor(viewport.height * pixelRatio);
      const context = canvas.getContext('2d');
      if (!context) {
        setRenderError('无法创建 PDF 画布');
        return;
      }
      renderTask = page.render({
        canvasContext: context,
        canvas,
        viewport,
        transform: pixelRatio === 1 ? undefined : [pixelRatio, 0, 0, pixelRatio, 0, 0],
      });
      activeRenderRef.current = renderTask;
      try {
        await renderTask.promise;
        if (!cancelled) { setRenderError(null); setRenderedKey(renderKey); }
      } catch (error) {
        if (!cancelled && (error as Error)?.name !== 'RenderingCancelledException') {
          setRenderError(error instanceof Error ? error.message : 'PDF 页面渲染失败');
        }
      } finally {
        if (activeRenderRef.current === renderTask) activeRenderRef.current = null;
      }
    })();
    return () => { cancelled = true; renderTask?.cancel(); };
  }, [visible, page, viewport, renderKey]);

  const pageHeight = viewport ? width * viewport.height / viewport.width : width * 1.414;
  return <div ref={wrapperRef} data-pdf-page={number} aria-label={`PDF 第 ${number} 页容器`} className="bg-white shadow" style={{ width, height: pageHeight }}>
    {renderError && <div role="alert" className="p-4 text-sm text-red-700">PDF 第 {number} 页渲染失败：{renderError}</div>}
    <canvas ref={canvasRef} aria-label={`PDF 第 ${number} 页`} data-rendered={visible && renderedKey === renderKey && width === renderWidth} className="block h-full w-full" />
  </div>;
}

export function PdfPreview({ data, fitWidth = false }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [loaded, setLoaded] = useState<{ document: PDFDocumentProxy; pageSize:PdfPageSize } | null>(null);
  const [loadError, setLoadError] = useState<{ source: Uint8Array; message: string } | null>(null);
  const [zoom, setZoom] = useState(1);
  const [size,setSize]=useState<PdfPageSize>({width:0,height:0});
  const sizeRef=useRef(size);
  const phone = useTouchPhone();
  const [pinchWidth, setPinchWidth] = useState<number | null>(null);
  type Anchor = {page: number; fractionX: number; fractionY: number; x?: number; y: number};
  const anchor = useRef<Anchor | null>(null);
  const gesture = useRef<{start: Anchor; distance: number; zoom: number} | null>(null);
  const captureAnchor = useCallback((point?: {x: number; y: number}) => {
    anchor.current = null;
    const container = containerRef.current;
    if (!container) return;
    const bounds = container.getBoundingClientRect();
    const y = point?.y ?? 16;
    const pages = container.querySelectorAll<HTMLElement>('[data-pdf-page]');
    const page = Array.from(pages).find(node => {
      const rect = node.getBoundingClientRect();
      return rect.bottom > bounds.top + y && (!point || node.parentElement?.dataset.columns === '1' || rect.right >= bounds.left + point.x);
    }) ?? pages[pages.length - 1];
    if (!page) return;
    const rect = page.getBoundingClientRect();
    anchor.current = {
      page: Number(page.dataset.pdfPage), x: point?.x, y,
      fractionX: point ? (bounds.left + point.x - rect.left) / rect.width : 0,
      fractionY: Math.max(0, (bounds.top + y - rect.top) / rect.height),
    };
  }, []);
  const maxZoom = phone ? 4 : 2.5;
  function clampZoom(value: number) {
    return Math.max(0.5, Math.min(maxZoom, Math.round(value * 100) / 100));
  }
  function changeZoom(delta: number) {
    const container = containerRef.current;
    captureAnchor(phone && container ? {x: container.clientWidth / 2, y: container.clientHeight / 2} : undefined);
    setZoom(value => clampZoom(value + delta));
  }

  useEffect(() => {
    let cancelled = false;
    // PDF.js transfers this buffer to its worker. Keep the source supplied by
    // the parent intact in case the component remounts.
    const task = getDocument({ data: data.slice() });
    task.promise.then(async document => {
      const firstPage=await document.getPage(1);
      const viewport=firstPage.getViewport({scale:1});
      if (!cancelled) {
        captureAnchor();
        setLoadError(null);
        setLoaded({ document, pageSize:{width:viewport.width,height:viewport.height} });
      }
    }).catch(error => {
      if (!cancelled) {
        setLoaded(null);
        setLoadError({ source: data, message: error instanceof Error ? error.message : 'PDF 加载失败' });
      }
    });
    return () => {
      cancelled = true;
      void task.destroy();
    };
  }, [data, captureAnchor]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const measure=(bounds?:{width:number;height:number})=>{
      const next=bounds?{width:bounds.width,height:bounds.height}:{width:Math.max(0,container.clientWidth-(fitWidth?16:32)),height:Math.max(0,container.clientHeight-32)};
      if(fitWidth && (!bounds || next.width!==sizeRef.current.width))setZoom(1);
      if(next.width===sizeRef.current.width && next.height===sizeRef.current.height)return;
      captureAnchor();
      sizeRef.current=next;setSize(next);
    };
    measure();
    const observer = new ResizeObserver(entries => measure(entries[0]?.contentRect));
    observer.observe(container);
    return () => observer.disconnect();
  }, [captureAnchor,fitWidth]);

  // Keep the existing page geometry until the replacement has been parsed.
  const document = loaded?.document;
  const layout=pdfLayout(size,loaded?.pageSize||{width:595,height:842},document?.numPages||0,zoom,fitWidth);
  useLayoutEffect(()=>{
    const container=containerRef.current;const saved=anchor.current;
    if(!container || !saved || !document)return;
    const page=container.querySelector<HTMLElement>(`[data-pdf-page="${Math.min(saved.page,document.numPages)}"]`);
    if(page) {
      const rect=page.getBoundingClientRect();
      const bounds = container.getBoundingClientRect();
      container.scrollTop += rect.top - bounds.top - saved.y + rect.height * saved.fractionY;
      if (saved.x !== undefined) {
        container.scrollLeft += rect.left - bounds.left - saved.x + rect.width * saved.fractionX;
      }
      anchor.current=null;
    }
  },[layout.columns,layout.pageWidth,document]);

  function endPinch() {
    gesture.current = null;
    setPinchWidth(null);
  }

  return <div className="flex min-h-0 flex-1 flex-col bg-white text-slate-900" aria-label="PDF 预览" data-preview-zoom={phone || undefined}>
    {document && <div data-preview-interactive="" className="flex shrink-0 items-center justify-center gap-2 border-b border-slate-200 px-3 py-1.5 text-xs pointer-coarse:gap-1 pointer-coarse:py-0">
      <span className="truncate">{document.numPages} 页 · 连续滚动</span>
      <span className="shrink-0 text-slate-500" aria-live="polite">{fitWidth?'适合宽度':layout.columns===2?'自动双页':'自动单页'}</span>
      <PdfZoomButton increase={false} disabled={zoom <= 0.5} onZoom={changeZoom}/>
      <output className="w-11 shrink-0 text-center tabular-nums" title={fitWidth?'以适合栏宽为 100%':'以适合窗口大小为 100%'}>{Math.round(zoom * 100)}%</output>
      <PdfZoomButton increase disabled={zoom >= maxZoom} onZoom={changeZoom}/>
    </div>}
    <div ref={containerRef} className={`relative min-h-0 flex-1 overflow-auto bg-slate-200 py-4 ${phone ? 'touch-pan-x touch-pan-y' : ''} ${fitWidth?'px-2':'px-4'}`}
      onTouchStart={event => {
        if (!phone || !document || event.touches.length !== 2) return;
        const point = pinch(event.touches, event.currentTarget.getBoundingClientRect());
        captureAnchor(point);
        if (!anchor.current) return;
        gesture.current = {start: anchor.current, distance: point.distance, zoom};
        // Stretch existing canvases during the gesture. Redraw at full resolution once on release.
        setPinchWidth(layout.pageWidth);
      }}
      onTouchMove={event => {
        const initial = gesture.current;
        if (!initial || event.touches.length !== 2) return;
        const point = pinch(event.touches, event.currentTarget.getBoundingClientRect());
        anchor.current = {...initial.start, x: point.x, y: point.y};
        setZoom(clampZoom(initial.zoom * point.distance / initial.distance));
      }}
      onTouchEnd={endPinch} onTouchCancel={endPinch}>
      {!document && loadError?.source !== data && <div role="status" className="py-8 text-center text-sm">正在解析 PDF…</div>}
      {loadError?.source === data && <div role="alert" className="py-8 text-center text-sm text-red-700">PDF 加载失败：{loadError.message}</div>}
      {document && layout.pageWidth>0 && <div className="grid gap-4" aria-label="PDF 页面" data-columns={layout.columns} style={{width:'max-content',minWidth:'100%',gridTemplateColumns:`repeat(${layout.columns}, max-content)`,justifyContent:'center',alignItems:'start'}}>
        {Array.from({ length: document.numPages }, (_, index) => <PdfPage key={index + 1} document={document} number={index + 1} width={layout.pageWidth} renderWidth={pinchWidth ?? layout.pageWidth} scrollRoot={containerRef} />)}
      </div>}
    </div>
  </div>;
}

import { useLayoutEffect, type RefObject } from 'react';

type PreviewRef = RefObject<HTMLDivElement | null>;

export function pinch(touches: ArrayLike<{clientX: number; clientY: number}>, rect: DOMRect) {
  const a = touches[0], b = touches[1];
  return {
    x: (a.clientX + b.clientX) / 2 - rect.left,
    y: (a.clientY + b.clientY) / 2 - rect.top,
    distance: Math.max(1, Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)),
  };
}

// Never give the browser a page pinch inside a preview. Images already handle
// their own pointers. Files scale inside the dialog's scrollable body, leaving
// the header and the underlying chat at their original size.
export function usePhonePreviewZoom(stage: PreviewRef, enabled: boolean, kind: 'file' | 'image') {
  useLayoutEffect(() => {
    if (!enabled) return;
    const dialog = stage.current?.closest<HTMLElement>('[role="dialog"]');
    if (!dialog) return;
    const content = kind === 'file' ? stage.current : null;
    const viewport = content?.parentElement;
    let scale = 1;
    let initial: {x: number; y: number; distance: number; rect: DOMRect} | undefined;

    // Nested readers (e.g. CodeMirror) may re-anchor their own scroll position
    // after measuring scaled text. Only the outer viewport should move.
    const offsets = new Map<Element, { left: number; top: number }>();
    let release = 0;
    function keepReaderPosition(event: Event) {
      const reader = event.target;
      if (!(reader instanceof Element)) return;
      const offset = offsets.get(reader);
      if (offset) reader.scrollTo(offset.left, offset.top);
    }

    function start(event: TouchEvent) {
      cancelAnimationFrame(release);
      offsets.clear();
      if (event.touches.length < 2) return;
      if (event.cancelable) event.preventDefault();
      initial = undefined;
      // Readers with their own zoom keep their controls outside the scaled pages.
      if (!viewport || event.touches.length !== 2 || content?.querySelector('[data-preview-zoom]')) return;
      const rect = viewport.getBoundingClientRect();
      const point = pinch(event.touches, rect);
      let node = document.elementFromPoint(rect.left + point.x, rect.top + point.y);
      while (node && content?.contains(node)) {
        if (node.scrollHeight > node.clientHeight || node.scrollWidth > node.clientWidth)
          offsets.set(node, { left: node.scrollLeft, top: node.scrollTop });
        node = node.parentElement;
      }
      initial = {
        rect, distance: point.distance / scale,
        x: (viewport.scrollLeft + point.x) / scale,
        y: (viewport.scrollTop + point.y) / scale,
      };
    }

    function move(event: TouchEvent) {
      if (!initial || !content || !viewport || event.touches.length !== 2) return;
      if (event.cancelable) event.preventDefault();
      const point = pinch(event.touches, initial.rect);
      scale = Math.max(1, Math.min(4, point.distance / initial.distance));
      content.style.transform = scale === 1 ? '' : `scale(${scale})`;
      viewport.scrollLeft = initial.x * scale - point.x;
      viewport.scrollTop = initial.y * scale - point.y;
    }

    function end() {
      if (!initial) return;
      initial = undefined;
      // Let the reader finish its last measurement before releasing the anchor.
      release = requestAnimationFrame(() => {
        release = requestAnimationFrame(() => offsets.clear());
      });
    }
    function preventPageZoom(event: Event) { event.preventDefault(); }
    const controller = new AbortController();
    const options = { capture: true, passive: false, signal: controller.signal };
    dialog.addEventListener('gesturestart', preventPageZoom, options);
    dialog.addEventListener('touchstart', start, options);
    if (content) {
      dialog.addEventListener('scroll', keepReaderPosition, { capture: true, signal: controller.signal });
      dialog.addEventListener('touchmove', move, options);
      dialog.addEventListener('touchend', end, options);
      dialog.addEventListener('touchcancel', end, options);
    }
    return () => {
      controller.abort();
      cancelAnimationFrame(release);
      if (content) content.style.transform = '';
    };
  }, [enabled, stage, kind]);
}

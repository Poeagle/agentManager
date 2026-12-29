import { useLayoutEffect, type RefObject } from 'react';

type PreviewRef = RefObject<HTMLDivElement | null>;

function pinch(touches: TouchList, rect: DOMRect) {
  const [a, b] = touches;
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

    function start(event: TouchEvent) {
      if (event.touches.length < 2) return;
      if (event.cancelable) event.preventDefault();
      initial = undefined;
      if (!viewport || event.touches.length !== 2) return;
      const rect = viewport.getBoundingClientRect();
      const point = pinch(event.touches, rect);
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

    function end() { initial = undefined; }
    function preventPageZoom(event: Event) { event.preventDefault(); }
    const controller = new AbortController();
    const options = { capture: true, passive: false, signal: controller.signal };
    dialog.addEventListener('gesturestart', preventPageZoom, options);
    dialog.addEventListener('touchstart', start, options);
    if (content) {
      dialog.addEventListener('touchmove', move, options);
      dialog.addEventListener('touchend', end, options);
      dialog.addEventListener('touchcancel', end, options);
    }
    return () => {
      controller.abort();
      if (content) content.style.transform = '';
    };
  }, [enabled, stage, kind]);
}

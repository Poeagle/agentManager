import { useSyncExternalStore, useEffect, type RefObject } from 'react';

export const phoneLayout = '(max-width: 767px), (pointer: coarse) and (max-width: 960px) and (max-height: 500px)';
export type PhonePanel = 'projects' | 'channels' | 'tools' | null;

const touchPhone = '(pointer: coarse) and (max-width: 767px), (pointer: coarse) and (max-width: 960px) and (max-height: 500px)';
let touchMedia: MediaQueryList | undefined;
function phoneInput() {
  return touchMedia ??= window.matchMedia?.(touchPhone);
}
function observePhone(notify: () => void) {
  const media = phoneInput();
  media?.addEventListener('change', notify);
  return () => media?.removeEventListener('change', notify);
}
export function useTouchPhone() {
  return useSyncExternalStore(observePhone, () => phoneInput()?.matches ?? false);
}

function ownsSwipe(target: Element, root: HTMLElement) {
  if (target.closest('input, textarea, select, [contenteditable], [role=slider], [role=dialog], .xterm, .cm-editor, .session-chat-composer, video, canvas')) return true;
  for (let node: Element | null = target; node && node !== root; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(node).overflowX)) return true;
  }
  return false;
}

export function usePhoneWorkspace(mobile: boolean, layout: RefObject<HTMLDivElement | null>, setPanel: (value: PhonePanel) => void) {
  useEffect(() => {
    const root = layout.current;
    if (!mobile || !root) return;
    const viewport = window.visualViewport;
    const style = document.documentElement.style;
    function measure() {
      // Safari can pan the visual viewport without resizing it when moving the caret.
      if (!viewport || viewport.scale !== 1) return;
      style.setProperty('--phone-height', viewport.height + 'px');
      style.setProperty('--phone-top', Math.max(0, viewport.offsetTop) + 'px');
    }
    measure();
    viewport?.addEventListener('resize', measure);
    viewport?.addEventListener('scroll', measure);

    let drag: { x: number; y: number; side: number; open: boolean; width: number; travel: number; locked: boolean } | null = null;
    const reset = () => {
      drag = null;
      delete root.dataset.dragging;
      root.style.removeProperty('--drawer-offset');
      root.style.removeProperty('--drawer-shade');
    };
    const finish = (cancelled: boolean) => {
      if (drag?.locked) {
        const toggle = !cancelled && drag.travel >= Math.min(86, drag.width * .28);
        if (drag.open === toggle) setPanel(null);
      }
      reset();
    };
    const cancel = () => finish(true);
    const start = (event: TouchEvent) => {
      if (event.touches.length !== 1) return cancel();
      const target = event.target;
      if (!(target instanceof Element) || (viewport && viewport.scale !== 1) ||
          root.dataset.tools === 'true' || document.querySelector('[aria-modal=true]') ||
          window.getSelection()?.type === 'Range' || ownsSwipe(target, root)) return;
      const { clientX: x, clientY: y } = event.touches[0];
      // Reserve the screen edges for the browser's back/forward gesture.
      if (x < 18 || x > window.innerWidth - 18) return;
      const open = root.dataset.drawer === 'true';
      drag = { x, y, open, side: open ? (root.dataset.side === 'right' ? -1 : 1) : 0,
        width: Math.min(430, root.clientWidth - 44), travel: 0, locked: false };
    };
    const move = (event: TouchEvent) => {
      if (!drag) return;
      if (event.touches.length !== 1 || !event.cancelable) return cancel();
      const dx = event.touches[0].clientX - drag.x;
      const dy = event.touches[0].clientY - drag.y;
      if (!drag.locked) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
        if (Math.abs(dx) < Math.abs(dy) * 1.4 || (drag.open && dx * drag.side > 0)) return reset();
        drag.locked = true;
        root.dataset.dragging = "true";
        if (!drag.open) {
          drag.side = Math.sign(dx);
          root.dataset.side = dx < 0 ? 'right' : 'left';
          if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
          setPanel('projects');
        }
      }
      event.preventDefault();
      drag.travel = Math.min(drag.width, Math.max(0, dx * drag.side * (drag.open ? -1 : 1)));
      const visible = drag.open ? drag.width - drag.travel : drag.travel;
      root.style.setProperty('--drawer-offset', (visible - drag.width) * drag.side + 'px');
      root.style.setProperty('--drawer-shade', String(visible / drag.width));
    };
    const end = () => finish(false);
    let lastWidth = root.clientWidth;
    const resize = () => {
      // Dismissing the keyboard can change height in the middle of a swipe.
      if (root.clientWidth !== lastWidth) cancel();
      lastWidth = root.clientWidth;
    };
    root.addEventListener('touchstart', start, { passive: true });
    root.addEventListener('touchmove', move, { passive: false });
    root.addEventListener('touchend', end);
    root.addEventListener('touchcancel', cancel);
    window.addEventListener('resize', resize);
    return () => {
      root.removeEventListener('touchstart', start);
      root.removeEventListener('touchmove', move);
      root.removeEventListener('touchend', end);
      root.removeEventListener('touchcancel', cancel);
      window.removeEventListener('resize', resize);
      viewport?.removeEventListener('resize', measure);
      viewport?.removeEventListener('scroll', measure);
      reset();
      delete root.dataset.side;
      style.removeProperty('--phone-height');
      style.removeProperty('--phone-top');
    };
  }, [mobile, layout, setPanel]);
}

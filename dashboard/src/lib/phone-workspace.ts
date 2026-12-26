import { createContext, useSyncExternalStore, useEffect, type RefObject } from 'react';

// Only the active conversation owns the account slot, including channel chats.
export const PhoneAccountHost = createContext<HTMLDivElement | null>(null);

export const phoneLayout =
  '(max-width: 767px), (pointer: coarse) and (max-width: 960px) and (max-height: 500px)';
export type PhonePanel = 'picker' | 'projects' | 'channels' | 'tools' | null;

const touchPhone =
  '(pointer: coarse) and (max-width: 767px), (pointer: coarse) and (max-width: 960px) and (max-height: 500px)';
let touchMedia: MediaQueryList | undefined;
function phoneInput() {
  return (touchMedia ??= window.matchMedia?.(touchPhone));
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
  if (
    target.closest(
      'input, textarea, select, [contenteditable], [role=slider], [role=dialog], .xterm, .cm-editor, .session-chat-composer, video, canvas',
    )
  )
    return true;
  for (let node: Element | null = target; node && node !== root; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(node).overflowX))
      return true;
  }
  return false;
}

export function usePhoneWorkspace(
  mobile: boolean,
  layout: RefObject<HTMLDivElement | null>,
  onBack: () => void,
) {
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

    let drag: { x: number; y: number; direction: number; travel: number } | null = null;
    const cancel = () => {
      drag = null;
    };
    const start = (event: TouchEvent) => {
      cancel();
      if (event.touches.length !== 1 || !phoneInput()?.matches) return;
      const target = event.target;
      if (
        !(target instanceof Element) ||
        (viewport && viewport.scale !== 1) ||
        document.querySelector('[aria-modal=true]') ||
        window.getSelection()?.type === 'Range' ||
        ownsSwipe(target, root)
      )
        return;
      const { clientX: x, clientY: y } = event.touches[0];
      if (x < 18 || x > window.innerWidth - 18) return;
      drag = { x, y, direction: 0, travel: 0 };
    };
    const move = (event: TouchEvent) => {
      if (!drag) return;
      if (event.touches.length !== 1 || !event.cancelable) return cancel();
      const dx = event.touches[0].clientX - drag.x,
        dy = event.touches[0].clientY - drag.y;
      if (!drag.direction) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
        if (Math.abs(dx) < Math.abs(dy) * 1.5) return cancel();
        drag.direction = Math.sign(dx);
      }
      event.preventDefault();
      drag.travel = dx * drag.direction;
    };
    const end = () => {
      if (drag && drag.travel >= Math.min(86, root.clientWidth * 0.25)) onBack();
      cancel();
    };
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
      cancel();
      style.removeProperty('--phone-height');
      style.removeProperty('--phone-top');
    };
  }, [mobile, layout, onBack]);
}

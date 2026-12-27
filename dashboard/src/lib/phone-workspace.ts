import { flushSync } from 'react-dom';
import { useSyncExternalStore, useEffect, type RefObject } from 'react';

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
  if (target.closest('[role=dialog]') !== root.closest('[role=dialog]')) return true;
  if (
    target.closest(
      'input, textarea, select, [contenteditable], [role=slider], .cm-editor, .session-chat-composer button, video, canvas',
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
    const workspace = root.parentElement!;
    const standalone = window.matchMedia('(display-mode: standalone)');
    const viewport = window.visualViewport;
    const style = document.documentElement.style;
    const home = workspace.querySelector<HTMLElement>('.phone-home');
    const tabs = home?.querySelector('nav');
    let restingTabs: { top: number; bottom: number; width: number } | undefined;
    function resetTabs() {
      home?.style.removeProperty('--filter-tabs-top');
      home?.removeAttribute('data-filter-keyboard');
      if (tabs) tabs.inert = false;
      restingTabs = undefined;
    }
    function measure() {
      // Safari can pan the visual viewport without resizing it when moving the caret.
      if (!viewport || viewport.height <= 0 || viewport.width <= 0) return;
      // Track Safari's focus zoom while typing, but ignore zoom in file previews.
      const editing = document.activeElement?.matches('input,textarea,[contenteditable="true"]');
      if (viewport.scale !== 1 && !editing) return;
      // Keep home tabs at their pre-keyboard position through Safari's resize and pan,
      // including the interval between blur and keyboard dismissal.
      const filtering = editing && document.activeElement?.matches('.phone-filter input');
      if (filtering && tabs && !restingTabs) {
        const { top, bottom } = tabs.getBoundingClientRect();
        restingTabs = { top, bottom, width: window.innerWidth };
      }
      if (restingTabs && home && tabs) {
        const bottom = viewport.offsetTop + viewport.height;
        const shrink = Math.round(restingTabs.bottom - bottom);
        if (window.innerWidth !== restingTabs.width || shrink < 0 || (!filtering && shrink === 0)) {
          resetTabs();
        } else {
          home.style.setProperty('--filter-tabs-top', (restingTabs.top - viewport.offsetTop) + 'px');
          home.toggleAttribute('data-filter-keyboard', shrink > 0);
          tabs.inert = bottom <= restingTabs.top;
        }
      }
      // Never draw outside the visual viewport. A standalone window can end
      // above the home indicator, already leaving the bottom inset clear.
      const gap = screen.height - viewport.height;
      const bottomCovered = gap > 0 && viewport.scale === 1 && viewport.offsetTop === 0 &&
        Math.round(viewport.width) === screen.width &&
        (standalone.matches || ('standalone' in navigator && navigator.standalone === true)) &&
        Math.abs(gap - parseFloat(getComputedStyle(workspace).paddingTop)) < 1;
      if (bottomCovered) style.setProperty('--phone-bottom-inset', '0px');
      else style.removeProperty('--phone-bottom-inset');
      style.setProperty('--phone-width', viewport.width + 'px');
      style.setProperty('--phone-left', Math.max(0, viewport.offsetLeft) + 'px');
      style.setProperty('--phone-height', viewport.height + 'px');
      style.setProperty('--phone-top', Math.max(0, viewport.offsetTop) + 'px');
    }
    // In standalone mode the first event can precede the keyboard animation.
    let settled: number | undefined;
    const remeasure = () => {
      measure();
      window.clearTimeout(settled);
      settled = window.setTimeout(measure, 450);
    };
    measure();
    document.addEventListener('focusin', remeasure);
    document.addEventListener('focusout', remeasure);
    window.addEventListener('pageshow', remeasure);
    viewport?.addEventListener('resize', measure);
    viewport?.addEventListener('scroll', measure);

    const header = workspace.querySelector<HTMLElement>('.workspace-header');
    const unbind = bindSwipeBack({ workspace, root, header, home, onBack });
    window.addEventListener('resize', remeasure);
    return () => {
      unbind();
      resetTabs();
      window.removeEventListener('resize', remeasure);
      viewport?.removeEventListener('resize', measure);
      viewport?.removeEventListener('scroll', measure);
      document.removeEventListener('focusin', remeasure);
      document.removeEventListener('focusout', remeasure);
      window.removeEventListener('pageshow', remeasure);
      window.clearTimeout(settled);
      style.removeProperty('--phone-width');
      style.removeProperty('--phone-left');
      style.removeProperty('--phone-height');
      style.removeProperty('--phone-bottom-inset');
      style.removeProperty('--phone-top');
    };
  }, [mobile, layout, onBack]);
}

export function usePhoneSettingsBack(enabled: boolean, dialog: RefObject<HTMLElement | null>, onBack: () => void) {
  useEffect(() => {
    const workspace = dialog.current;
    if (!enabled || !workspace) return;
    const root = workspace.querySelector<HTMLElement>('.manager-detail');
    if (!root) return;
    return bindSwipeBack({
      workspace, root, settings: true, onBack,
      header: workspace.querySelector<HTMLElement>('.manager-platform-header'),
      home: workspace.querySelector<HTMLElement>('.manager-navigation'),
    });
  }, [enabled, dialog, onBack]);
}

function bindSwipeBack({ workspace, root, header, home, onBack, settings = false }: {
  workspace: HTMLElement;
  root: HTMLElement;
  header: HTMLElement | null;
  home: HTMLElement | null;
  onBack: () => void;
  settings?: boolean;
}) {
  const viewport = window.visualViewport;
  let drag: { x: number; y: number; started: number; intent: 'back' | 'quote' | 'dismiss' | null; travel: number } | null = null;
  let settling: Animation[] = [];
  let returning = false;
  let card: HTMLButtonElement | null = null;
  let quote: { message: HTMLElement; action: HTMLButtonElement } | null = null;
  let origin: EventTarget | null = null;
  const release = () => {
    drag = null;
    origin?.removeEventListener('touchmove', move as EventListener);
    origin?.removeEventListener('touchend', end);
    origin?.removeEventListener('touchcancel', cancel);
    origin = null;
  };
  const clear = () => {
    release();
    if (card) {
      card.style.removeProperty('transform');
      card.style.removeProperty('opacity');
      card = null;
    }
    if (quote) {
      quote.message.style.removeProperty('transform');
      quote = null;
      root.removeAttribute('data-quoting');
      root.style.removeProperty('--quote-y');
      root.style.removeProperty('--quote-progress');
    }
    for (const animation of settling) animation.cancel();
    settling = [];
    returning = false;
    if (!workspace.hasAttribute('data-swipe')) return;
    workspace.removeAttribute('data-swipe');
    for (const element of [header, root, home]) element?.style.removeProperty('transform');
    home?.style.removeProperty('opacity');
  };
  const translate = (distance: number) => 'translate3d(' + distance + 'px,0,0)';
  const listOffset = (remaining: number) => -remaining * 0.15;
  const leftThreshold = 58;
  // Only move the existing layers. The list keeps its filter and scroll position,
  // and the conversation remains active until the user commits the gesture.
  const settle = (commit: boolean) => {
    if (!drag?.intent || !home || !header) return clear();
    const { travel } = drag;
    if (card) {
      const button = card;
      const ready = commit && travel >= leftThreshold && button.isConnected;
      if (!ready && !window.matchMedia('(prefers-reduced-motion: reduce)').matches)
        button.animate([{ transform: button.style.transform, opacity: button.style.opacity },
          { transform: 'none', opacity: 1 }], { duration: 150, easing: 'ease-out' });
      clear();
      if (ready) button.dispatchEvent(new Event('dismiss-card'));
      return;
    }
    if (quote) {
      const { message, action } = quote;
      const ready = commit && travel >= leftThreshold && action.isConnected;
      if (!window.matchMedia('(prefers-reduced-motion: reduce)').matches)
        message.animate([{ transform: message.style.transform }, { transform: 'none' }], {
          duration: 150,
          easing: 'ease-out',
        });
      clear();
      // Keep focus inside the touch event so iOS can present the keyboard.
      if (ready) action.click();
      return;
    }
    release();
    const finish = () => {
      if (commit) flushSync(onBack);
      clear();
    };
    if (!travel || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return finish();
    const width = root.clientWidth;
    const to = commit ? width : 0;
    const options: KeyframeAnimationOptions = {
      duration: 110 + (110 * Math.abs(to - travel)) / width,
      easing: 'cubic-bezier(.2,.72,.25,1)',
      fill: 'forwards',
    };
    const front = { transform: translate(to) };
    const back = { transform: translate(listOffset(width - to)), opacity: commit ? 1 : 0.68 };
    const animations = [
      header.animate([front], options),
      root.animate([front], options),
      home.animate([back], options),
    ];
    returning = commit;
    settling = animations;
    animations[0].onfinish = () => {
      if (settling === animations) finish();
    };
  };
  const cancel = () => {
    if (drag) settle(false);
  };
  // Image and file previews live outside the workspace. If a document was
  // closed while zoomed, let the user pinch back to normal size.
  const preventChatZoom = (event: Event) => {
    if (!settings && home?.inert && (viewport?.scale ?? 1) <= 1) event.preventDefault();
  };
  const start = (event: TouchEvent) => {
    if (event.touches.length > 1) preventChatZoom(event);
    if (returning || !home || !header || !home.inert) return;
    // A second attempt can arrive before the previous drag has snapped back.
    if (settling.length) clear();
    cancel();
    if (settling.length || event.touches.length !== 1 || !phoneInput()?.matches) return;
    const target = event.target;
    if (
      !(target instanceof Element) ||
      (viewport && viewport.scale !== 1) ||
      Array.from(document.querySelectorAll('[aria-modal=true]')).some(modal => modal !== workspace) ||
      (settings && target.closest('button,[role=switch],label,a')) ||
      window.getSelection()?.type === 'Range' ||
      ownsSwipe(target, workspace)
    )
      return;
    const { clientX: x, clientY: y } = event.touches[0];
    drag = { x, y, started: event.timeStamp, intent: null, travel: 0 };
    // Touch events stay on the initial node even when the live transcript
    // replaces it. A detached node no longer bubbles events to the workspace.
    origin = target;
    origin.addEventListener('touchmove', move as EventListener, { passive: false });
    origin.addEventListener('touchend', end);
    origin.addEventListener('touchcancel', cancel);
  };
  const move = (event: TouchEvent) => {
    if (!drag) return;
    if (event.touches.length !== 1 || !event.cancelable) return cancel();
    const dx = event.touches[0].clientX - drag.x,
      dy = event.touches[0].clientY - drag.y;
    if (!drag.intent) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 7) return;
      if (Math.abs(dy) > Math.abs(dx) * 1.2) return cancel();
      if (Math.abs(dx) < Math.abs(dy) * 1.2) return;
      if (dx < 0) {
        // This horizontal drag is outside native scrollers. Consume it even if
        // there is no quote action, so it cannot become a tap or a back gesture.
        event.preventDefault();
        const target = event.target;
        if (settings || !(target instanceof Element)) return clear();
        card = target.closest<HTMLButtonElement>('button.conversation-card-trigger[data-dismissible]');
        if (card) {
          drag.intent = 'dismiss';
        } else {
          if (target.closest('a,button:not(.session-chat-final-copy),img,pre,table')) return clear();
          const message = target.closest<HTMLElement>('.session-chat-message');
          const action = message?.querySelector<HTMLButtonElement>('.session-chat-quote-action');
          if (!message || !action || action.disabled) return clear();
          drag.intent = 'quote';
          quote = { message, action };
          root.style.setProperty('--quote-y', drag.y - root.getBoundingClientRect().top + 'px');
        }
      } else {
        drag.intent = 'back';
        workspace.setAttribute('data-swipe', '');
      }
    }
    event.preventDefault();
    const width = root.clientWidth;
    drag.travel = Math.min(width, Math.max(0, drag.intent === 'back' ? dx : -dx));
    if (card) {
      card.style.transform = translate(-drag.travel);
      card.style.opacity = String(Math.max(0.15, 1 - drag.travel / (leftThreshold * 2)));
      return;
    }
    if (quote) {
      quote.message.style.transform = translate(
        -Math.min(drag.travel, 68 + Math.max(0, drag.travel - 68) * 0.09),
      );
      root.style.setProperty('--quote-progress', String(Math.min(1, drag.travel / leftThreshold)));
      root.dataset.quoting = drag.travel >= leftThreshold ? 'ready' : 'drag';
      return;
    }
    const shift = translate(drag.travel);
    root.style.transform = shift;
    header!.style.transform = shift;
    home!.style.transform = translate(listOffset(width - drag.travel));
    home!.style.opacity = String(0.68 + (0.32 * drag.travel) / width);
  };
  const end = (event: Event) => {
    if (!drag?.intent) return clear();
    // The last move can be coalesced while the transcript is rendering.
    const touch = (event as TouchEvent).changedTouches[0];
    if (touch) drag.travel = Math.max(0, drag.intent === 'back' ? touch.clientX - drag.x : drag.x - touch.clientX);
    if (drag.intent !== 'back') return settle(true);
    const bounds = workspace.getBoundingClientRect();
    const room = bounds.right - drag.x;
    const threshold = Math.min(48, Math.max(12, room * 0.4));
    const duration = event.timeStamp - drag.started;
    const flick = duration > 0 && drag.travel >= 30 && drag.travel / duration >= 0.4;
    settle(drag.travel >= threshold || flick);
  };
  let lastWidth = root.clientWidth;
  const resize = () => {
    // Dismissing the keyboard can change height in the middle of a swipe.
    if (root.clientWidth !== lastWidth) clear();
    lastWidth = root.clientWidth;
  };
  workspace.addEventListener('touchstart', start, { passive: false });
  workspace.addEventListener('gesturestart', preventChatZoom, { passive: false });
  window.addEventListener('pagehide', clear);
  window.addEventListener('blur', clear);
  window.addEventListener('resize', resize);
  return () => {
    workspace.removeEventListener('touchstart', start);
    workspace.removeEventListener('gesturestart', preventChatZoom);
    window.removeEventListener('pagehide', clear);
    window.removeEventListener('blur', clear);
    window.removeEventListener('resize', resize);
    clear();
  };
}

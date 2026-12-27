import {createContext, useRef, type HTMLAttributes} from 'react';

// A card can supply its own detail component instead of using the default dialog.
export const CardPreviewContext = createContext(false);

// Let the browser own scrolling, text selection and zoom. Dismiss only on
// the click that follows a short, stationary touch inside the preview.
export function usePhonePreviewTap(enabled:boolean, onClose:()=>void):HTMLAttributes<HTMLDivElement> {
  const start=useRef<{x:number;y:number;time:number} | null>(null);
  if (!enabled) return {};
  function cancel() { start.current=null; }
  function isDocumentTarget(target:EventTarget) {
    return target instanceof Element && !target.closest(
      'a,button,label,select,input,textarea,summary,audio,video,iframe,[contenteditable=true],[role=button],[role=link],[role=tab],[role=slider],[data-preview-interactive]'
    ) && window.getSelection()?.isCollapsed!==false;
  }
  return {
    onPointerDownCapture(event) {
      start.current=event.pointerType==='touch' && event.isPrimary && isDocumentTarget(event.target)
        ? {x:event.clientX,y:event.clientY,time:event.timeStamp} : null;
    },
    onPointerMoveCapture(event) {
      const p=start.current;
      if (p && Math.hypot(event.clientX-p.x,event.clientY-p.y)>10) cancel();
    },
    onPointerCancelCapture:cancel,
    onContextMenuCapture:cancel,
    onClick(event) {
      const p=start.current;
      cancel();
      if (!p || event.defaultPrevented || event.timeStamp-p.time>500 || !isDocumentTarget(event.target)) return;
      // Header buttons and nested dialogs can bubble through React portals.
      if (event.target instanceof Node && event.currentTarget.contains(event.target)) onClose();
    },
  };
}

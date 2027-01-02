import { useContext, useEffect, useId, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Maximize2, Minimize2, X } from 'lucide-react';
import { useTouchPhone } from '../lib/phone-workspace';
import { CardPreviewContext, usePhonePreviewTap } from '../lib/phone-preview-tap';
import './ManagerUI.css';

/** Shared centered frame for workspace forms. */
export function Dialog({ open = true, title, hideTitle = false, children, onClose, busy = false, size = 'md', initialFocus,onKeyDown,actions,dock,width,appearance,wrapHeader=false,maxWidth,maxHeight=size==='report'?'min(76dvh, 680px)':'calc(100dvh - 32px)',className='',maximized=false,onToggleMaximized,dismissOnTap,touchHandlers }: {
  /** Hide the portal without unmounting draft editors or cancelling uploads. */
  open?: boolean;
  title: string; onKeyDown?:React.KeyboardEventHandler<HTMLDivElement>; hideTitle?: boolean; children: ReactNode; onClose: () => void; busy?: boolean; size?: 'md' | 'lg' | 'image' | 'report';initialFocus?:RefObject<HTMLElement|null>;actions?:ReactNode;dock?:{left:number;top:number;width:number;height:number};width?:number;appearance?:'manager';wrapHeader?:boolean;maxWidth?:string;className?:string;
  dismissOnTap?: boolean;
  touchHandlers?: Pick<React.DOMAttributes<HTMLDivElement>, 'onTouchStart' | 'onTouchMove' | 'onTouchEnd' | 'onTouchCancel'>;
  maxHeight?: string;
  maximized?: boolean;
  onToggleMaximized?: () => void;
}) {
  if(size==='report') maxWidth ??= `min(100%, ${width ?? 1280}px)`;
  const cardPreview = useContext(CardPreviewContext);
  const phone = useTouchPhone();
  const phoneCard = phone && cardPreview && !dock;
  const frameMaxHeight = dock ? '100%' : phoneCard ? `min(100%, ${maxHeight})` : maxHeight;
  const tap = usePhonePreviewTap(phone && (dismissOnTap ?? cardPreview) && open && !busy && !dock, onClose);
  const titleId = useId();
  const frame = useRef<HTMLDivElement>(null);
  const windowAction = maximized ? '还原预览窗口' : '最大化预览窗口';

  function handleFrameKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    onKeyDown?.(event);
    if (!onToggleMaximized || event.key.toLowerCase() !== 'f' || event.defaultPrevented ||
      event.ctrlKey || event.metaKey || event.altKey || event.nativeEvent.isComposing ||
      !(event.target instanceof Element) || event.target.closest('[data-dialog-frame]') !== event.currentTarget ||
      event.target.closest('input,textarea,select,[contenteditable],[role="combobox"],[role="listbox"]')) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) onToggleMaximized();
  }
  useEffect(() => {
    if(!open||dock)return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const node = frame.current;
    const first = initialFocus?.current ?? node?.querySelector<HTMLElement>('input:checked')
      ?? node?.querySelector<HTMLElement>('input:not(:disabled), textarea:not(:disabled), select:not(:disabled)')
      ?? node;
    first?.focus();
    if(node&&!node.contains(document.activeElement))node.focus();
    return () => { if (previous?.isConnected) previous.focus({preventScroll:true}); };
  }, [open,initialFocus,!!dock]);
  useEffect(() => {
    if (open && busy && !frame.current?.contains(document.activeElement)) frame.current?.focus();
  }, [open, busy]);
  useEffect(() => {
    if (!open) return;
    const handleKey = (event: KeyboardEvent) => {
      const node = frame.current;
      if (!node || !node.contains(event.target as Node)) return;
      if((event.ctrlKey||event.metaKey)&&['w','s'].includes(event.key.toLowerCase())) {event.preventDefault();event.stopPropagation();if(event.key.toLowerCase()==='w'&&!busy)onClose();return;}
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation();
        if (!busy) onClose();
      }
      if (event.key !== 'Tab'||dock) return;
      const controls = [...node.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], summary, [tabindex="0"]')]
        .filter((control) => !control.closest('[hidden]') && getComputedStyle(control).display !== 'none');
      if (!controls.length) { event.preventDefault(); node.focus(); }
      else if (event.shiftKey && (document.activeElement === controls[0] || document.activeElement === node)) {
        event.preventDefault(); controls.at(-1)?.focus();
      } else if (!event.shiftKey && document.activeElement === controls.at(-1)) {
        event.preventDefault(); controls[0].focus();
      }
    };
    document.addEventListener('keydown', handleKey);
    return () => document.removeEventListener('keydown', handleKey);
  }, [open,busy, onClose,!!dock]);
  // Nested editors and confirmations must not inherit the outer card's tap behavior.
  return createPortal(<CardPreviewContext.Provider value={false}><div className={`fixed inset-0 z-50 flex items-center justify-center p-4${dock?'':' dialog-backdrop'}${phoneCard?' phone-card-preview':''}${appearance==='manager'?' manager-ui-host':''}`} style={!open?{display:'none'}:dock?{inset:'auto',...dock,padding:0,pointerEvents:'none'}:undefined}
    onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose(); }}>
    <div ref={frame} {...touchHandlers} data-dialog-frame onKeyDown={handleFrameKey} role={dock?'complementary':'dialog'} aria-modal={open&&!dock?true:undefined} aria-labelledby={hideTitle ? undefined : titleId} aria-label={hideTitle ? title : undefined} tabIndex={-1}
      className={`flex w-full min-h-0 flex-col overflow-hidden rounded-lg border ${size === 'report' ? 'report-dialog' : size === 'image' ? '' : size === 'lg' ? 'max-w-4xl' : 'max-w-md'}${appearance==='manager'?' manager-ui manager-dialog':''} ${className}`}
      style={{ width:!dock&&!maximized&&width&&size!=='report'?`min(${maxWidth||'92vw'},${width}px)`:undefined,maxHeight:frameMaxHeight,height:dock?'100%':maximized?maxHeight:undefined,pointerEvents:'auto', maxWidth:dock||maximized?'none':size==='report'?maxWidth:size==='image'?(maxWidth||'min(92vw,1600px)'):undefined, background: 'var(--bg-primary)', borderColor: 'var(--border)', color: 'var(--text-primary)' }}>
      <header className={`flex shrink-0 items-center justify-between gap-3 px-4 pt-4 pb-3${wrapHeader?' flex-wrap resource-dialog-header':''}`}>
        {!hideTitle && <h3 id={titleId} className={`min-w-0 truncate text-base font-semibold${wrapHeader?'':' flex-1'}`} title={title}>{title}</h3>}
        {actions}
        {onToggleMaximized && <button type="button" className="dialog-window-toggle shrink-0 rounded p-1 hover:bg-[var(--bg-secondary)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--accent)]" aria-label={windowAction}
          aria-keyshortcuts="F" title={windowAction+'（F）'} onClick={onToggleMaximized}>
          {maximized ? <Minimize2 size={15}/> : <Maximize2 size={15}/>}
        </button>}
        <button type="button" aria-label={`关闭${title}`} disabled={busy} onClick={onClose} className="grid h-7 w-7 shrink-0 place-items-center rounded-full only:ms-auto bg-[var(--bg-secondary)] hover:bg-[var(--bg-tertiary)] disabled:opacity-40"><X className="h-4 w-4" /></button>
      </header>
      <div {...tap} className={`min-h-0 overflow-y-auto px-4 pb-4${dock||maximized?' flex flex-1 flex-col':''}`}>{children}</div>
    </div>
  </div></CardPreviewContext.Provider>, document.body);
}

import { useLayoutEffect, useRef, useState, type ComponentPropsWithRef } from 'react';
import { createPortal } from 'react-dom';

type Props = ComponentPropsWithRef<'button'> & { 'aria-label': string };

export function ReadingToolButton({ onClick, ...props }: Props) {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const tooltip = useRef<HTMLSpanElement>(null);
  const hide = () => setAnchor(null);

  useLayoutEffect(() => {
    const node = tooltip.current;
    if (!anchor || !node) return;
    const box = anchor.getBoundingClientRect();
    const centered = box.left + (box.width - node.offsetWidth) / 2;
    node.style.left = Math.max(4, Math.min(centered, innerWidth - node.offsetWidth - 4)) + 'px';
    node.style.top = (box.bottom + node.offsetHeight + 6 <= innerHeight
      ? box.bottom + 6 : box.top - node.offsetHeight - 6) + 'px';
    const dismiss = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide();
    };
    document.addEventListener('keydown', dismiss);
    window.addEventListener('resize', hide);
    return () => {
      document.removeEventListener('keydown', dismiss);
      window.removeEventListener('resize', hide);
    };
  }, [anchor]);

  return <>
    <button type="button" {...props}
      onPointerEnter={event => { if (event.pointerType !== 'touch') setAnchor(event.currentTarget); }}
      onPointerLeave={hide}
      onFocus={event => { if (event.currentTarget.matches(':focus-visible')) setAnchor(event.currentTarget); }}
      onBlur={hide}
      onClick={event => { hide(); onClick?.(event); }}/>
    {anchor && createPortal(<span ref={tooltip} role="tooltip" className="conversation-tool-tip">
      {props['aria-label']}
    </span>, document.body)}
  </>;
}

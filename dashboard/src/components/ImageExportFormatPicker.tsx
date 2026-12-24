import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import type { ImageExportFormat } from '../lib/image-export';

export function ImageExportFormatPicker({ formats, value, disabled, onChange }: {
  formats: ReadonlyArray<{ value: ImageExportFormat; label: string }>;
  value: ImageExportFormat;
  disabled: boolean;
  onChange: (value: ImageExportFormat) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [cursor, setActive] = useState<number | null>(null);
  const active = cursor === null ? null : Math.min(cursor, formats.length - 1);
  const selected = formats.findIndex(format => format.value === value);
  const open = active !== null && !disabled;

  useLayoutEffect(() => {
    const button = trigger.current, menu = list.current;
    if (!open || !button || !menu) return;
    const dialog = button.closest('[role="dialog"]')!;
    const place = () => {
      const anchor = button.getBoundingClientRect();
      const gap = 4;
      const width = Math.min(204, document.documentElement.clientWidth - 2 * gap);
      const above = anchor.top - gap;
      const below = window.innerHeight - anchor.bottom - gap;
      const openAbove = above >= below;
      menu.style.width = `${width}px`;
      menu.style.left = `${Math.max(gap, Math.min(anchor.left, document.documentElement.clientWidth - gap - width))}px`;
      menu.style.top = openAbove ? 'auto' : `${anchor.bottom + gap}px`;
      menu.style.bottom = openAbove ? `${window.innerHeight - above}px` : 'auto';
      menu.style.maxHeight = `${Math.max(0, above - gap, below - gap)}px`;
    };
    place();
    menu.showPopover?.();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(place);
    observer?.observe(dialog);
    observer?.observe(button);
    window.addEventListener('scroll', place, true);
    window.addEventListener('resize', place);
    const dismiss = (event: PointerEvent) => {
      if (event.target instanceof Node && !button.contains(event.target) && !menu.contains(event.target)) setActive(null);
    };
    document.addEventListener('pointerdown', dismiss);
    return () => {
      menu.hidePopover?.();
      observer?.disconnect();
      window.removeEventListener('scroll', place, true);
      window.removeEventListener('resize', place);
      document.removeEventListener('pointerdown', dismiss);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (open && active !== null) list.current?.children[active]?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active]);

  const choose = (index: number) => {
    onChange(formats[index].value);
    setActive(null);
  };
  const handleKey = (event: KeyboardEvent<HTMLButtonElement>) => {
    switch (event.key) {
      case 'ArrowDown': setActive(active === null ? selected : Math.min(active + 1, formats.length - 1)); break;
      case 'ArrowUp': setActive(active === null ? selected : Math.max(active - 1, 0)); break;
      case 'Home': setActive(0); break;
      case 'End': setActive(formats.length - 1); break;
      case 'Enter':
      case ' ': if (active === null) setActive(selected); else choose(active); break;
      case 'Escape':
        if (!open) return;
        setActive(null);
        break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  };
  return <div className="conversation-image-export-format">
    <button ref={trigger} type="button" role="combobox" aria-label="图片下载格式" aria-expanded={open}
      aria-controls={open ? id : undefined} aria-activedescendant={open ? `${id}-${active}` : undefined}
      disabled={disabled} onBlur={() => setActive(null)} onKeyDown={handleKey}
      onClick={() => setActive(open ? null : selected)}>
      <span>{formats[selected]?.label}</span><ChevronDown aria-hidden="true"/>
    </button>
    {open && <div ref={list} id={id} role="listbox" aria-label="可选下载格式" popover="manual" className="conversation-image-export-options">
      {formats.map((format, index) => <div key={format.value} id={`${id}-${index}`} role="option"
        aria-selected={index === selected} data-active={index === active}
        onMouseDown={event => event.preventDefault()} onClick={() => choose(index)}>
        <span>{format.label}</span>{index === selected && <Check aria-hidden="true"/>}
      </div>)}
    </div>}
  </div>;
}

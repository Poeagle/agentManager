import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { CalendarDays, ChevronDown } from 'lucide-react';
import './usage-range.css';

export function shiftDate(date: string, days: number) {
  return new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10);
}
export function usagePresets(timezone: string, now = Date.now()) {
  const today = new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(now);
  const yesterday = shiftDate(today, -1),
    first = today.slice(0, 7) + '-01',
    last = shiftDate(first, -1);
  return [
    { label: '今天', from: today, to: today },
    { label: '昨天', from: yesterday, to: yesterday },
    { label: '近 24 小时', from: '', to: '', rolling: true },
    ...[7, 14, 30].map((n) => ({ label: `近 ${n} 天`, from: shiftDate(today, 1 - n), to: today })),
    { label: '本月', from: first, to: today },
    { label: '上月', from: last.slice(0, 7) + '-01', to: last },
  ];
}
export function UsageRangePicker({
  from,
  to,
  timezone,
  onChange,
  rolling24 = false,
  allowRolling = false,
}: {
  from: string;
  to: string;
  timezone: string;
  onChange: (from: string, to: string, rolling24: boolean) => void;
  rolling24?: boolean;
  allowRolling?: boolean;
}) {
  const button = useRef<HTMLButtonElement>(null),
    panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false),
    [start, setStart] = useState(''),
    [end, setEnd] = useState('');
  const choices = usagePresets(timezone),
    today = choices[0].to;
  const current =
    choices.find((p) => p.from === from && p.to === to && !!p.rolling === rolling24)?.label ??
    (from || to ? `${from || '起始'} 至 ${to || '至今'}` : '全部历史');
  const reversed = !!start && !!end && start > end;
  function close() {
    setOpen(false);
    button.current?.focus();
  }
  function choose(a: string, b: string, rolling = false) {
    onChange(a, b, rolling);
    close();
  }
  useLayoutEffect(() => {
    if (!open) return;
    const position = () => {
      const rect = button.current!.getBoundingClientRect(),
        box = panel.current!;
      box.style.left = Math.max(8, Math.min(rect.left, innerWidth - box.offsetWidth - 8)) + 'px';
      box.style.top =
        Math.max(
          8,
          rect.bottom + box.offsetHeight + 6 <= innerHeight ? rect.bottom + 6 : rect.top - box.offsetHeight - 6,
        ) + 'px';
    };
    position();
    panel.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    window.addEventListener('resize', position);
    window.addEventListener('scroll', position, true);
    return () => {
      window.removeEventListener('resize', position);
      window.removeEventListener('scroll', position, true);
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!panel.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
    };
  }, [open]);
  return (
    <>
      <button
        type="button"
        className="usage-range-button"
        ref={button}
        aria-label={`时间范围 ${current}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          setStart(from);
          setEnd(to);
          setOpen(!open);
        }}
      >
        <CalendarDays size={14} />
        {current}
        <ChevronDown size={14} />
      </button>
      {open &&
        createPortal(
          <div
            className="usage-range-panel"
            role="dialog"
            aria-label="选择时间范围"
            ref={panel}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation();
                close();
              }
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {choices.map((p) => (
              <button
                type="button"
                key={p.label}
                aria-pressed={current === p.label}
                disabled={!!p.rolling && !allowRolling}
                title={p.rolling && !allowRolling ? '此报表仅有自然日数据' : undefined}
                onClick={() => choose(p.from, p.to, p.rolling)}
              >
                {p.label}
              </button>
            ))}
            <hr />
            <label>
              开始日期
              <input type="date" max={today} value={start} onChange={(e) => setStart(e.target.value)} />
            </label>
            <label>
              结束日期
              <input type="date" max={today} value={end} onChange={(e) => setEnd(e.target.value)} />
            </label>
            {reversed && <small role="alert">结束日期不能早于开始日期</small>}
            <button type="button" onClick={() => choose('', '')}>
              全部历史
            </button>
            <button
              type="button"
              className="apply"
              disabled={reversed || start > today || end > today}
              onClick={() => choose(start, end)}
            >
              应用
            </button>
          </div>,
          button.current?.closest('dialog') ?? document.body,
        )}
    </>
  );
}

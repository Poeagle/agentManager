import { ChevronDown, Search } from 'lucide-react';
import { usePhoneTable } from './use-phone-table';
import { useState, useRef, useEffect, useLayoutEffect } from 'react';
import type { Group } from '../../../server/src/shared/request-insights';
import {
  caption,
  labels,
  withinLimit,
  withSelection,
  type Filters,
  type FilterOptions,
} from './insight-metrics';
export function InsightFilters({
  report,
  filters,
  apply,
  dimensions,
}: {
  dimensions: Group[];
  report: FilterOptions;
  filters: Filters;
  apply: (next: Filters) => void;
}) {
  const [open, show] = useState<Group>();
  const [left, position] = useState(0);
  const [draft, set] = useState<string[]>([]);
  const [search, find] = useState('');
  const root = useRef<HTMLDivElement>(null);
  const phone = usePhoneTable();
  const panel = useRef<HTMLFormElement>(null);
  // Safari can pan the visual viewport as well as reducing its height.
  // Keep the actions visible and let only the choices scroll.
  useLayoutEffect(() => {
    const form = panel.current;
    const viewport = window.visualViewport;
    if (!open || !phone || !form || !viewport) return;
    const anchor = form.offsetParent;
    if (!anchor) return;
    const fit = () => {
      const bounds = anchor.getBoundingClientRect();
      const bottom = viewport.offsetTop + viewport.height - 8;
      const top = Math.max(viewport.offsetTop + 6, Math.min(bounds.bottom + 4, bottom - 185));
      form.style.top = top - bounds.top + 'px';
      form.style.maxHeight = Math.min(420, bottom - top) + 'px';
    };
    fit();
    viewport.addEventListener('resize', fit);
    viewport.addEventListener('scroll', fit);
    return () => {
      viewport.removeEventListener('resize', fit);
      viewport.removeEventListener('scroll', fit);
      form.style.removeProperty('top');
      form.style.removeProperty('max-height');
    };
  }, [phone, open]);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) show(undefined);
    };
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
    };
  }, [open]);
  function close() {
    show(undefined);
    trigger.current?.focus();
  }
  function choices(k: Group) {
    if (k === 'key')
      return report.keys
        .filter((x) => !filters.upstream || filters.upstream.includes(x.upstream))
        .map((x) => x.id);
    if (k === 'upstream') return [...new Set(report.keys.map((x) => x.upstream))];
    return report.options[k] ?? [];
  }
  const term = search.trim().toLowerCase();
  const ids = open
    ? [...new Set([...choices(open), ...(filters[open] ?? [])])].filter(
        (id) => !term || caption(report, open, id).toLowerCase().includes(term),
      )
    : [];
  const next = open ? withSelection(filters, open, draft) : filters;
  const valid = withinLimit(next);
  return (
    <div
      ref={root}
      className="ri-filters"
      role="group"
      aria-label="用量筛选"
      onKeyDown={(e) => {
        if (open && e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
      }}
    >
      {dimensions.map((k) => {
        const values = filters[k] ?? [],
          choicesForField = choices(k);
        if (!choicesForField.length && !values.length) return null;
        const single = !values.length && choicesForField.length === 1;
        const text =
          values.length > 1
            ? '已选 ' + values.length + ' 项'
            : values.length
              ? caption(report, k, values[0])
              : single
                ? caption(report, k, choicesForField[0])
                : '全部';
        return (
          <button
            key={k}
            className="ri-filter-trigger"
            aria-label={labels[k] + '筛选'}
            title={labels[k] + ' · ' + text}
            disabled={single}
            aria-expanded={open === k}
            data-chosen={!!values.length}
            onClick={(e) => {
              trigger.current = e.currentTarget;
              position(
                Math.min(
                  e.currentTarget.offsetLeft,
                  Math.max(0, (root.current?.offsetParent?.clientWidth ?? 0) - 335),
                ),
              );
              find('');
              set(values);
              show(open === k ? undefined : k);
            }}
          >
            <span>{labels[k]}</span>
            <b>{text}</b>
            {!single && <ChevronDown size={13} />}
          </button>
        );
      })}
      {open && (
        <form
          ref={panel}
          className="ri-filter-panel"
          style={{ left }}
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) {
              apply(next);
              close();
            }
          }}
        >
          <label className="ri-filter-search">
            <Search size={14} />
            <input
              type="search"
              autoFocus={!phone}
              aria-label="搜索筛选项"
              placeholder={open === 'provider' ? '搜索账号、Provider 或模型' : '搜索' + labels[open]}
              value={search}
              onChange={(e) => find(e.target.value)}
            />
          </label>
          <div className="ri-filter-list" key={open}>
            {ids.map((id) => (
              <label key={id}>
                <input
                  type="checkbox"
                  checked={draft.includes(id)}
                  onChange={(e) => set(e.target.checked ? [...draft, id] : draft.filter((v) => v !== id))}
                />
                {caption(report, open, id)}
              </label>
            ))}
            {!ids.length && <small>无匹配记录</small>}
          </div>
          {!valid && <small role="alert">超出筛选上限，请减少选择</small>}
          <div className="ri-filter-tools">
            <button type="button" onClick={() => set([...new Set([...draft, ...ids])])}>
              全选
            </button>
            <button type="button" onClick={() => set([])}>
              清空
            </button>
            <span>{draft.length ? '已选 ' + draft.length + ' 项' : '不限'}</span>
            <button type="button" onClick={close}>
              取消
            </button>
            <button type="submit" className="ri-apply" disabled={!valid}>
              应用
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

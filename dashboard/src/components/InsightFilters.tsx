import { ChevronDown } from 'lucide-react';
import { useState, useRef, useEffect } from 'react';
import type { Group } from '../../../server/src/shared/request-insights';
import { caption, labels, type FilterOptions } from './insight-metrics';
export type Filters = Partial<Record<Group, string[]>>;
export function InsightFilters({
  report,
  filters,
  apply,
  dimensions,
}: {
  dimensions: Group[];
  report: FilterOptions;
  filters: Filters;
  apply: (f: Filters) => void;
}) {
  const [alignRight, setAlignRight] = useState(false);
  const [field, show] = useState<Group>();
  const [search, find] = useState('');
  const [error, warn] = useState('');
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!field) return;
    const close = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) show(undefined);
    };
    document.addEventListener('pointerdown', close, true);
    document.addEventListener('focusin', close);
    return () => {
      document.removeEventListener('pointerdown', close, true);
      document.removeEventListener('focusin', close);
    };
  }, [field]);
  function options(k: Group) {
    if (k === 'key')
      return report.keys
        .filter((item) => !filters.upstream || filters.upstream.includes(item.upstream))
        .map((x) => x.id);
    if (k === 'upstream') return [...new Set(report.keys.map((x) => x.upstream))];
    return report.options[k] ?? [];
  }
  function change(k: Group, ids: string[]) {
    const next = { ...filters };
    if (k === 'upstream') delete next.key;
    if (ids.length) next[k] = ids;
    else delete next[k];
    if (ids.length > 100 || encodeURIComponent(JSON.stringify(next)).length > 6000) {
      warn('已达筛选上限，请缩小搜索范围');
      return;
    }
    warn('');
    apply(next);
  }
  const visible = dimensions.filter((k) => filters[k]?.length || options(k).length);
  if (!visible.length) return null;
  return (
    <div
      ref={root}
      className="ri-filters"
      role="group"
      aria-label="用量筛选"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && field) {
          e.stopPropagation();
          root.current?.querySelector<HTMLButtonElement>('[aria-expanded=true]')?.focus();
          show(undefined);
        }
      }}
    >
      {visible.map((k) => {
        const selected = filters[k] ?? [],
          active = field === k;
        const choices = options(k);
        if (choices.length === 1 && !selected.length) {
          const value = caption(report, k, choices[0]);
          return (
            <span className="ri-single" key={k} title={labels[k] + ' · ' + value}>
              {labels[k]}
              <b>{value}</b>
            </span>
          );
        }
        const ids = active
          ? [...new Set([...choices, ...selected])].filter((id) =>
              (id + ' ' + caption(report, k, id)).toLowerCase().includes(search.trim().toLowerCase()),
            )
          : [];
        return (
          <div key={k} className="ri-picker">
            <button
              aria-label={labels[k] + '筛选'}
              aria-expanded={active}
              data-chosen={!!selected.length}
              onClick={(e) => {
                const box = e.currentTarget.getBoundingClientRect();
                setAlignRight(box.left + box.width / 2 > window.innerWidth / 2);
                show(active ? undefined : k);
                find('');
                warn('');
              }}
            >
              <span>{labels[k]}</span>
              <b>{selected.length ? caption(report, k, selected[0]) : '全部'}</b>
              {selected.length > 1 && <em>+{selected.length - 1}</em>}
              <ChevronDown size={13} />
            </button>
            {active && (
              <div className="ri-menu" style={alignRight ? { right: 0 } : { left: 0 }}>
                <input
                  type="search"
                  aria-label="搜索筛选项"
                  placeholder={'搜索' + labels[k] + '名称或 ID'}
                  value={search}
                  onChange={(e) => find(e.target.value)}
                />
                <div className="ri-line">
                  已选 {selected.length} 项<span className="ri-fill" />
                  <button onClick={() => change(k, [...new Set([...selected, ...ids])])}>全选</button>
                  <button onClick={() => change(k, [])}>清空</button>
                </div>
                {error && <small role="alert">{error}</small>}
                <div>
                  {ids.map((id) => (
                    <label key={id}>
                      <input
                        type="checkbox"
                        checked={selected.includes(id)}
                        onChange={(e) =>
                          change(k, e.target.checked ? [...selected, id] : selected.filter((v) => v !== id))
                        }
                      />
                      {caption(report, k, id)}
                    </label>
                  ))}
                  {!ids.length && <small>无匹配记录</small>}
                </div>
              </div>
            )}
          </div>
        );
      })}
      {visible.some((k) => options(k).length > 1 || filters[k]?.length) && (
        <button
          disabled={!Object.keys(filters).length}
          onClick={() => {
            show(undefined);
            apply({});
          }}
        >
          重置
        </button>
      )}
    </div>
  );
}

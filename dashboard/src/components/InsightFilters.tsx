import { useState } from 'react';
import type { Group, InsightReport } from '../../../server/src/shared/request-insights';
import { labels } from './insight-metrics';
export type Filters = Partial<Record<Group, string>>;
const statuses: Record<string, string> = {
  success: '成功',
  failed: '失败',
  interrupted: '中断',
  unknown: '未记录状态',
};
export function caption(report: InsightReport | undefined, k: Group, id: string) {
  if (k === 'status' && Object.hasOwn(statuses, id)) return statuses[id];
  if (k === 'key') return report?.keys.find((key) => key.id === id)?.name ?? id;
  if (k === 'upstream') return id;
  const map = report?.names?.[k];
  if (map && Object.hasOwn(map, id) && map[id]) return map[id];
  if (k === 'turn' || k === 'session') return report ? '无匹配记录' : '…';
  return id;
}
const sections: [string, Group[]][] = [
  ['资源', ['upstream', 'key', 'account', 'engine', 'model']],
  ['归属', ['user', 'project', 'agent', 'session']],
  ['请求特征', ['turn', 'effort', 'context', 'cacheState', 'status']],
];
export function InsightFilters({
  report,
  filters,
  apply,
  close,
  locked,
}: {
  report: InsightReport;
  filters: Filters;
  apply: (f: Filters) => void;
  close: () => void;
  locked: Filters;
}) {
  const [draft, set] = useState(filters),
    [search, find] = useState('');
  function options(k: Group) {
    if (k === 'upstream') return [...new Set(report.keys.map((t) => t.upstream))];
    if (k === 'key')
      return report.keys.filter((t) => !draft.upstream || draft.upstream === t.upstream).map((t) => t.id);
    return report.options[k] ?? [];
  }
  return (
    <form
      className="ri-filters"
      aria-label="高级筛选"
      onSubmit={(e) => {
        e.preventDefault();
        apply(draft);
      }}
    >
      <div className="ri-line">
        <input
          type="search"
          aria-label="搜索筛选项"
          value={search}
          placeholder="搜索名称或 ID"
          onChange={(e) => find(e.target.value)}
        />
        <button
          type="button"
          onClick={() => {
            set({});
            find('');
          }}
        >
          重置
        </button>
        <span className="ri-fill" />
        <button type="button" onClick={close}>
          取消
        </button>
        <button type="submit">应用筛选</button>
      </div>
      {sections.map(([section, items]) => {
        const fields = items.flatMap((k) => {
          if (locked[k]) return [];
          const ids = options(k).filter(
            (id) => !search || `${id} ${caption(report, k, id)}`.toLowerCase().includes(search.trim().toLowerCase()),
          );
          if (!ids.length && !draft[k]) return [];
          return (
            <label key={k}>
              {labels[k]}
              <select
                aria-label={labels[k]}
                value={draft[k] ?? ''}
                onChange={(e) => {
                  const next = { ...draft };
                  if (k === 'upstream') delete next.key;
                  if (e.target.value) next[k] = e.target.value;
                  else delete next[k];
                  set(next);
                }}
              >
                <option value="">全部</option>
                {[...new Set([...ids, draft[k]])].map(
                  (id) =>
                    id && (
                      <option key={id} value={id}>
                        {caption(report, k, id)}
                      </option>
                    ),
                )}
              </select>
            </label>
          );
        });
        return fields.length ? (
          <fieldset key={section}>
            <legend>{section}</legend>
            {fields}
          </fieldset>
        ) : null;
      })}
    </form>
  );
}

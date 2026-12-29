import { useMemo, useState } from 'react';

export type TableValue = string | number | boolean | null | undefined;
export interface TableColumn<T> {
  key: string;
  title: string;
  description?: string;
  unit?: string;
  interactive?: boolean;
  value: (row: T) => TableValue;
  kind?: 'text' | 'number' | 'date';
  filterMode?: 'range' | 'text' | 'enum';
  format?: (value: TableValue) => string;
  compare?: (left: T, right: T) => number;
}
export type ColumnFilter = { text?: string; values?: string[];min?:string;max?:string };
const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
export const filterKey = (value: TableValue): string => value == null || value === '' ? 'empty:' : `${typeof value}:${value}`;
export const filterLabel = (value: TableValue): string => value == null || value === '' ? '（空）' : typeof value === 'boolean' ? value ? '是' : '否' : String(value);

export function tableTime(value: TableValue): number | null {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value).replace(' ', 'T');
  const normalized = /Z$|[+-]\d\d:\d\d$/.test(text) ? text : text.includes('T') ? `${text}Z` : `${text}T00:00:00Z`;
  const parsed = Date.parse(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function useTableRows<T>(data: readonly T[], columns: readonly TableColumn<T>[],
  sort: { key: string; direction: 'asc' | 'desc' } | null, filters: Record<string, ColumnFilter>,
  parentOf?: (row: T) => T | null) {
  return useMemo(() => {
    const activeColumns = columns.filter(column => filters[column.key]);
    const filtered = data.filter((row) => activeColumns.every((column) => {
      const filter = filters[column.key];
      if (!filter) return true;
      const value = column.value(row);
      if (filter.values?.length && !filter.values.includes(filterKey(value))) return false;
      if(filter.min||filter.max){const n=column.kind==='date'?tableTime(value):value==null||value===''?null:Number(value);const min=filter.min?(column.kind==='date'?tableTime(filter.min):Number(filter.min)):null,max=filter.max?(column.kind==='date'?tableTime(filter.max):Number(filter.max)):null;if(n===null||!Number.isFinite(n)||min!==null&&n<min||max!==null&&n>max)return false;}
      return !filter.text || `${filterLabel(value)} ${column.format?.(value) ?? ''}`.toLocaleLowerCase().includes(filter.text.toLocaleLowerCase());
    }));
    let visible = filtered;
    if (parentOf && filtered.length !== data.length) {
      const included = new Set(filtered);
      for (const row of filtered) {
        for (let parent = parentOf(row); parent && !included.has(parent); parent = parentOf(parent)) {
          included.add(parent);
        }
      }
      visible = data.filter(row => included.has(row));
    }
    const column = columns.find((item) => item.key === sort?.key);
    if (!column || !sort) return visible;
    // Normalize expensive date and derived values once per row, not on every comparison.
    return visible.map((row, index) => {
      const raw = column.value(row);
      const key = column.kind === 'date' ? tableTime(raw) : raw === '' ? null : raw;
      return {row, index, key};
    }).sort((a, b) => {
      const left = a.key, right = b.key;
      if (left == null) return right == null ? a.index - b.index : 1;
      if (right == null) return -1;
      const comparison = column.compare ? column.compare(a.row,b.row) : typeof left === 'number' && typeof right === 'number' ? left - right
          : column.kind === 'number' ? Number(left) - Number(right)
            : collator.compare(String(left), String(right));
      return (sort.direction === 'asc' ? comparison : -comparison) || a.index - b.index;
    }).map((item) => item.row);
  }, [data, columns, sort, filters, parentOf]);
}

export function useTableModel<T>(data: readonly T[], columns: readonly TableColumn<T>[],
  defaultSort?: { key: string; direction: 'asc' | 'desc' }, parentOf?: (row: T) => T | null) {
  const [sort, setSort] = useState<{ key: string; direction: 'asc' | 'desc' } | null>(defaultSort ?? null);
  const [filters, setFilters] = useState<Record<string, ColumnFilter>>({});
  const rows = useTableRows(data, columns, sort, filters, parentOf);
  return {
    rows, columns, sort, filters,
    active: !!sort || Object.keys(filters).length > 0,
    toggleSort(key: string) {
      setSort((current) => current?.key !== key ? { key, direction: 'asc' }
        : current.direction === 'asc' ? { key, direction: 'desc' } : null);
    },
    setFilter(key: string, filter: ColumnFilter) {
      setFilters((current) => {
        const next = { ...current };
        if (!filter.text && !filter.values?.length&&!filter.min&&!filter.max) delete next[key];
        else next[key] = filter;
        return next;
      });
    },
    options(key: string) {
      const column = columns.find((item) => item.key === key);
      const unique = new Map<string, { key: string; label: string; value: TableValue }>();
      if (column) for (const row of data) {
        const value = column.value(row);
        unique.set(filterKey(value), { key: filterKey(value), label: column.format?.(value) ?? filterLabel(value), value });
      }
      return [...unique.values()].sort((a, b) => typeof a.value === 'number' && typeof b.value === 'number'
        ? a.value - b.value : collator.compare(a.label, b.label));
    },
    reset() { setSort(null); setFilters({}); },
  };
}

export type TableModel<T> = ReturnType<typeof useTableModel<T>>;

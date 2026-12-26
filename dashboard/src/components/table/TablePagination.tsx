import { useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';

const pageSizes = [10, 25, 50, 100, 'all'] as const;
export type TablePageSize = typeof pageSizes[number];

export function tablePageCount(total: number | undefined, size: TablePageSize) {
  return size === 'all' ? 1 : total === undefined ? undefined : Math.max(1, Math.ceil(total / size));
}

export function useTablePagination(total?: number, {resetKey = '',initialPageSize='all'}: {resetKey?: string;initialPageSize?:TablePageSize} = {}) {
  const [pageSize, setSize] = useState<TablePageSize>(initialPageSize);
  const [position, setPosition] = useState({key: resetKey, page: 0});
  const pages = tablePageCount(total,pageSize);
  const page = position.key !== resetKey ? 0 : Math.min(position.page, (pages ?? Infinity) - 1);
  if (position.key !== resetKey || position.page !== page) setPosition({key: resetKey, page});
  const setPage = (next: number) => setPosition({key: resetKey, page: Math.max(0, next)});
  return {
    page, pageSize, total, pages, setPage,
    setPageSize(size: TablePageSize) {
      setSize(size);
      setPage(0);
    },
  };
}

export type TablePaginationState = ReturnType<typeof useTablePagination>;

export function tablePageRows<T>(rows: readonly T[], {page, pageSize}: Pick<TablePaginationState, 'page' | 'pageSize'>) {
  return pageSize === 'all' ? rows : rows.slice(page * pageSize, (page + 1) * pageSize);
}

export function TablePagination({label, pagination, hasNext, disabled = false}: {
  label: string; pagination: TablePaginationState; hasNext?: boolean; disabled?: boolean;
}) {
  const {page, pageSize, total, pages, setPage, setPageSize} = pagination;
  if (total === 0 || total === 1 && pageSize === 'all') return null;
  return <div className="table-pagination" role="group" aria-label={label + '分页'}>
    {total !== undefined && <span>共 {total} 条</span>}
    <label>每页
      <select aria-label="每页条数" value={pageSize} disabled={disabled} onChange={event => {
        const size = pageSizes.find(option => String(option) === event.target.value);
        if (size !== undefined) setPageSize(size);
      }}>
        {pageSizes.map(size => <option key={size} value={size}>{size === 'all' ? '全部' : size + ' 条'}</option>)}
      </select>
    </label>
    <div className="table-page-navigation">
      <button type="button" aria-label="上一页" disabled={disabled || page === 0} onClick={() => setPage(page - 1)}><ChevronLeft size={15}/></button>
      <span aria-live="polite">{pages === undefined ? '第 ' + (page + 1) + ' 页' : (page + 1) + ' / ' + pages}</span>
      <button type="button" aria-label="下一页" disabled={disabled || pageSize === 'all' || !(hasNext ?? page + 1 < (pages ?? 1))} onClick={() => setPage(page + 1)}><ChevronRight size={15}/></button>
    </div>
  </div>;
}

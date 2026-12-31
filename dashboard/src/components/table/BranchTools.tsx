import { useState } from 'react';
import { ListFilter } from 'lucide-react';
import { Dialog } from '../Dialog';
import { ColumnControls } from './TableColumnHeader';
import { TablePagination, type TablePaginationState } from './TablePagination';
import type { TableModel } from './use-table-model';

// Child lists share their parent's header. Keep their own sort, filter and paging controls on demand.
export function BranchTools<T>({
  label,
  model,
  page,
}: {
  label: string;
  model: TableModel<T>;
  page: TablePaginationState;
}) {
  const [open, setOpen] = useState(false);
  const title = label + '排序与筛选';
  if (!model.active && (page.total ?? 0) < 2) return null;
  return (
    <>
      <button
        type="button"
        className="branch-tools"
        title={title}
        aria-label={title}
        aria-haspopup="dialog"
        data-active={model.active}
        onClick={() => setOpen(true)}
      >
        <ListFilter size={14} />
      </button>
      {open && (
        <Dialog appearance="manager" width={380} title={title} onClose={() => setOpen(false)}>
          <div className="branch-filters">
            {model.columns
              .filter((item) => item.interactive !== false)
              .map((item) => (
                <ColumnControls key={item.key} table={model} columnKey={item.key} />
              ))}
            {model.active && (
              <button type="button" onClick={model.reset}>
                清除排序和筛选
              </button>
            )}
            <TablePagination label={label} pagination={page} />
          </div>
        </Dialog>
      )}
    </>
  );
}

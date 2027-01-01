import { useState, type ReactNode } from 'react';
import { TableSpanningCell, TableExpandButton } from './DataTable';

// A branch is a single pagination item, so the parent cannot be split from its children.
export function GroupedRows<T>({
  items,
  label,
  columns,
  summary,
  render,
}: {
  items: T[];
  label: string;
  columns: number;
  summary?: ReactNode;
  render: (item: T, child: boolean) => ReactNode;
}) {
  const [open, setOpen] = useState(true);
  if (summary == null && items.length === 1) return render(items[0], false);
  return (
    <>
      <tr className="branch-parent">
        <TableSpanningCell columnCount={summary == null ? 2 : columns}>
          <div className="branch-heading">
            <TableExpandButton expanded={open} label={label} onClick={() => setOpen(!open)} />
            {summary ?? <strong title={label}>{label}</strong>}
          </div>
        </TableSpanningCell>
        {summary == null && <TableSpanningCell columnCount={columns - 2}>{items.length} 项</TableSpanningCell>}
      </tr>
      {open && items.map((item) => render(item, true))}
    </>
  );
}

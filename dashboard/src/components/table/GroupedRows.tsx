import { useState, type ReactNode } from 'react';
import { TableExpandButton } from './DataTable';

// A branch is a single pagination item, so the parent cannot be split from its children.
export function GroupedRows<T>({
  items,
  label,
  columns,
  render,
}: {
  items: T[];
  label: string;
  columns: number;
  render: (item: T, child: boolean) => ReactNode;
}) {
  const [open, setOpen] = useState(true);
  if (items.length === 1) return render(items[0], false);
  return (
    <>
      <tr className="branch-parent">
        <td colSpan={2}>
          <TableExpandButton expanded={open} label={label} onClick={() => setOpen(!open)} />
          <strong title={label}>{label}</strong>
        </td>
        <td colSpan={columns - 2}>{items.length} 项</td>
      </tr>
      {open && items.map((item) => render(item, true))}
    </>
  );
}

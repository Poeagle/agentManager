import { TableActionButton } from './TableActions';
import { Children, isValidElement, type CSSProperties, type Ref, type ReactNode, type TdHTMLAttributes } from 'react';
import { Loader2 } from 'lucide-react';
import { TableColumnHeader } from './TableColumnHeader';
import type { TableModel } from './use-table-model';
import { TablePagination, tablePageRows, useTablePagination, type TablePaginationState } from './TablePagination';

interface DataTableProps<T> {
  label: string;
  model: TableModel<T>;
  children?: ReactNode;
  minWidth?: number;
  fitWidth?: boolean;
  columnWidths?: readonly string[];
  expandable?: boolean;
  selectionHeader?:ReactNode;
  actions?: boolean;
  actionsWidth?: number;
  className?: string;
  loading?: boolean;
  error?: string;
  empty?: boolean;
  emptyMessage?: string;
  onRetry?: () => void;
  pagination?: TablePaginationState;
  resetPageKey?: string;
}

export function TableHeaders<T>({model, groups}:{model:TableModel<T>; groups?:readonly (readonly [string,string?])[]}){
 if(groups)return <>{groups.map(([key,secondary])=><TableColumnHeader key={key} table={model} columnKey={key} secondary={secondary}/>)}</>;
 return <>{model.columns.map(column=><TableColumnHeader key={column.key} table={model} columnKey={column.key}/>)}</>;
}

/** Shared table frame for list models and hierarchical aggregate views. */
export function TableFrame({label,header,summary,children,columns,className='',tableClassName='data-table',loading=false,style,fitWidth=false,scrollLabel,id,pagination,resetPageKey,footer}:{label:string;header:ReactNode;summary?:ReactNode;children:ReactNode;columns?:ReactNode;className?:string;tableClassName?:string;loading?:boolean;style?:CSSProperties;fitWidth?:boolean;scrollLabel?:string;id?:string;
  pagination?:TablePaginationState|false;resetPageKey?:string;footer?:ReactNode;
}){
 const rows = pagination === undefined ? Children.toArray(children) : [];
 const total = rows.filter(row => !isValidElement(row) || row.type !== TableStateRow).length;
 const local = useTablePagination(total, {resetKey:resetPageKey});
 const page = pagination === false ? null : pagination ?? local;
 const visible = pagination === undefined && total ? tablePageRows(rows, local) : children;
 return <><div id={id} className={`table-wrap ${className}`} role={fitWidth?undefined:'region'} aria-label={fitWidth?undefined:scrollLabel??`${label}，可横向滚动查看全部列`} tabIndex={fitWidth?undefined:0}><table className={tableClassName} aria-label={label} aria-busy={loading} style={style}
  onMouseOver={event=>{if(!event.currentTarget.closest('.manager-ui'))return;const cell=(event.target as HTMLElement).closest('td');if(cell?.closest('table')!==event.currentTarget||cell.colSpan>1||cell.querySelector('button,input,select,textarea'))return;cell.title=cell.dataset.fieldDescription?`${cell.dataset.fieldDescription} ${cell.textContent?.trim()||''}`:cell.textContent?.trim()||'';}}>
  {columns}<thead><tr>{header}</tr>{summary}</thead><tbody>{visible}</tbody>
 </table></div>
 {footer ?? (page && !loading && page.total !== 0 && <TablePagination label={label} pagination={page}/>)}
 </>;
}
/** All platform lists and nested lists share this structure and state handling. */
export function DataTable<T>({ label, model, children, minWidth = 640, fitWidth = false, columnWidths, expandable = false, actions = false,
  selectionHeader, actionsWidth, className = '', loading = false, error, empty = false, emptyMessage = '暂无数据', onRetry, pagination, resetPageKey }: DataTableProps<T>) {
  const columnCount = model.columns.length + Number(expandable) + Number(actions) + Number(selectionHeader!==undefined);
  const textWidth=(value:string)=>{let width=0;for(const c of value){width+=c.charCodeAt(0)>255?12:7;if(width>=300)break;}return width;};
  const widths = fitWidth ? [] : model.columns.map(column => {
    let width = Math.max(/授权|级别/.test(column.title) ? 160 : 96, textWidth(column.title)+48);
    for (const row of model.rows) {
      if (width >= 320) return 320;
      const value = column.value(row);
      width = Math.max(width, textWidth(String(column.format?.(value) ?? value ?? ''))+20);
    }
    return model.rows.length ? Math.min(width, 320) : width;
  });
  const actionWidth=actionsWidth??(className.includes('user-management-table')?264:140);
  const natural=widths.reduce((n,w)=>n+w,0)+(expandable?28:0)+(selectionHeader!==undefined?32:0)+(actions?actionWidth:0);
  return <TableFrame label={label} className={className} loading={loading} fitWidth={fitWidth} pagination={error || empty ? false : pagination}
    resetPageKey={JSON.stringify([resetPageKey, model.sort, model.filters])}
    style={fitWidth?undefined:{minWidth:`var(--manager-table-minimum,${minWidth}px)`,'--table-requested':`${minWidth}px`,'--table-natural':`${natural}px`} as CSSProperties}
    columns={!fitWidth&&!columnWidths&&<colgroup>{selectionHeader!==undefined&&<col style={{width:32}}/>}{expandable&&<col style={{'--column-width':'28px'} as CSSProperties}/>}{widths.map((width,i)=><col key={i} style={{'--column-width':`${width}px`} as CSSProperties}/>)}{actions&&<col style={{'--column-width':`${actionWidth}px`} as CSSProperties}/>}</colgroup>}
    header={<>{selectionHeader!==undefined&&<th style={{width:32}}>{selectionHeader}</th>}{expandable&&<th className="table-expand-column" aria-label="展开详情"/>}{model.columns.map((column,index)=><TableColumnHeader key={column.key} table={model} columnKey={column.key} className={columnWidths?.[index]}/>)}{actions&&<TableActionsHeader width={actionsWidth}/>}</>}>
    {loading?<TableStateRow columnCount={columnCount} loading>加载中…</TableStateRow>:error?<TableStateRow columnCount={columnCount} error onRetry={onRetry}>{error}</TableStateRow>:empty?<TableStateRow columnCount={columnCount}>{emptyMessage}</TableStateRow>:children}
  </TableFrame>;
}

export function TableActionsHeader({ width, headerRef }: { width?: number; headerRef?: Ref<HTMLTableCellElement> }) {
  return <th ref={headerRef} className="table-actions-column" style={width===undefined ? undefined : {width}}>操作</th>;
}

export function TableSpanningCell({columnCount, ...props}: {columnCount: number} & Omit<TdHTMLAttributes<HTMLTableCellElement>, 'colSpan'>) {
  return <td {...props} colSpan={columnCount} />;
}

export function TableDetailRow({ columnCount, children }: { columnCount: number; children: ReactNode }) {
  return <tr className="table-detail-row"><td colSpan={columnCount} className="detail-cell">{children}</td></tr>;
}

export function TableExpandButton({ expanded, label, onClick }: { expanded: boolean; label: string; onClick: () => void }) {
  return <button type="button" className="row-expand" aria-expanded={expanded} aria-label={`${expanded ? '收起' : '展开'}${label}`}
    title={expanded ? '收起详情' : '展开详情'} onClick={onClick}>{expanded ? '−' : '+'}</button>;
}

export function TableStateRow({ columnCount, children, loading = false, error = false, onRetry }: {
  columnCount: number; children: ReactNode; loading?: boolean; error?: boolean; onRetry?: () => void;
}) {
  return <tr><td colSpan={columnCount} className="table-state-cell">
    <div className="table-state" role={error ? 'alert' : 'status'} style={error ? { color: 'var(--error)' } : undefined}>
      {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{children}
      {error && onRetry && <TableActionButton type="button"  onClick={onRetry}>重试</TableActionButton>}
    </div>
  </td></tr>;
}

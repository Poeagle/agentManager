import { Fragment } from 'react';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { DataTable, TableDetailRow } from '../src/components/table/DataTable';
import { useTableModel } from '../src/components/table/use-table-model';

function List({ loading = false, error, empty = false, onRetry }: { loading?: boolean; error?: string; empty?: boolean; onRetry?: () => void }) {
  const model = useTableModel([{ name: 'B' }, { name: 'A' }], [{ key: 'name', title: '名称', value: (row) => row.name }]);
  return <DataTable label="测试列表" model={model} expandable actions loading={loading} error={error} empty={empty} onRetry={onRetry} emptyMessage="暂无记录">
    {model.rows.map((row) => <tr key={row.name}><td>+</td><td>{row.name}</td><td>查看</td></tr>)}
    <TableDetailRow columnCount={3}><span>展开内容</span></TableDetailRow>
  </DataTable>;
}

it('preserves headers and nested row structure through loading, empty, and failed states', async () => {
  const user = userEvent.setup();
  const retry = vi.fn();
  const view = render(<List loading />);
  const table = screen.getByRole('table', { name: '测试列表' });
  expect(within(table).getAllByRole('columnheader')).toHaveLength(3);
  expect(table).toHaveAttribute('aria-busy', 'true');
  view.rerender(<List empty />);
  expect(screen.getByRole('table', { name: '测试列表' })).toBe(table);
  expect(within(table).getByRole('status')).toHaveTextContent('暂无记录');
  view.rerender(<List error="请求失败" onRetry={retry} />);
  expect(within(table).getByRole('alert')).toHaveTextContent('请求失败');
  await user.click(within(table).getByRole('button', { name: '重试' }));
  expect(retry).toHaveBeenCalledOnce();
  view.rerender(<List />);
  await user.click(within(table).getByRole('button', { name: '名称排序' }));
  expect(within(table).getAllByRole('row')[1]).toHaveTextContent('A');
  expect(within(table).getByText('展开内容').closest('td')).toHaveAttribute('colspan', '3');
});
it('provides complete plain cell text on hover in management tables',async()=>{
 const user=userEvent.setup();render(<div className="manager-ui"><List/></div>);const cell=screen.getByText('B').closest('td')!;await user.hover(cell);expect(cell).toHaveAttribute('title','B');
});

it('paginates sorted parent records together with their expanded details', async () => {
  const user = userEvent.setup();
  function ExpandedList() {
    const model = useTableModel(Array.from({length:12},(_,index)=>12-index),[
      {key:'name',title:'名称',kind:'number',value:id=>id},
    ]);
    return <DataTable label="项目" model={model}>
      {model.rows.map(id=><Fragment key={id}><tr><td>项目 {id}</td></tr>
        <TableDetailRow columnCount={1}>详情 {id}</TableDetailRow>
      </Fragment>)}
    </DataTable>;
  }
  render(<ExpandedList/>);
  const table = within(screen.getByRole('table',{name:'项目'}));
  const controls = within(screen.getByRole('group',{name:'项目分页'}));
  const size = controls.getByRole('combobox',{name:'每页条数'});
  expect(size).toHaveValue('all');
  expect(table.getAllByRole('row')).toHaveLength(25);
  await user.selectOptions(size,'10');
  expect(controls.getByText('共 12 条')).toBeVisible();
  expect(table.queryByText('详情 1',{exact:true})).not.toBeInTheDocument();
  await user.click(controls.getByRole('button',{name:'下一页'}));
  expect(table.getByText('详情 1',{exact:true})).toBeVisible();
  expect(table.queryByText('项目 12',{exact:true})).not.toBeInTheDocument();
  await user.click(table.getByRole('button',{name:'名称排序'}));
  expect(controls.getByRole('button',{name:'上一页'})).toBeDisabled();
  expect(table.getAllByRole('row')[1]).toHaveTextContent('项目 1');
  expect(table.queryByText('详情 12',{exact:true})).not.toBeInTheDocument();
  await user.selectOptions(size,'all');
  expect(table.getByText('详情 12',{exact:true})).toBeVisible();
});

it('normalizes a date sort key only once per row, preserving empty dates and tie order', () => {
  const data = Array.from({length:200}, (_, i) => ({id:i, date:i%5 ? '2026-12-'+(i%2?'03':'01') : null}));
  const getDate = vi.fn((row: typeof data[number]) => row.date);
  function Sorted() {
    const model = useTableModel(data, [{key:'day',title:'日期',kind:'date',value:getDate}], {key:'day',direction:'desc'});
    return <output>{model.rows.map(item=>item.id).join(',')}</output>;
  }
  const result=render(<Sorted/>);
  expect(result.container.textContent).toBe(['2026-12-03','2026-12-01',null].flatMap(day=>data.filter(row=>row.date===day).map(row=>row.id)).join(','));
  expect(getDate).toHaveBeenCalledTimes(data.length);
});

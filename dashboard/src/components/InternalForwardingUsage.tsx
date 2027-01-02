import { metricColor } from '../lib/usage-color';
import { formatDisplayTimestamp } from '../lib/display-clock';
import { cacheRate } from './CustomerCallTable';
import { useCustomerCatalog } from './customer-model-catalog';
import { metricText } from './metric-text';
import { TableFrame } from './table/DataTable';
import { formatUsageTokens } from './usage-report-data';

function tokens(value: number | null, metric: 'tokens' | 'output' = 'tokens') {
  return <td data-field-description={value?.toLocaleString()}>
    {metricText(formatUsageTokens(value), metricColor(metric, value))}
  </td>;
}

export function InternalForwardingUsage() {
  const query = useCustomerCatalog();
  const names = new Map(query.data?.accounts.map(account => [account.id, account.name]));
  const rows = query.data?.internal_usage ?? [];
  return <div className="grid min-w-0 gap-2 text-xs">
    <div className="flex items-center justify-between gap-2">
      <span>方向为 Agent → 平台网关 → 上游，仅统计平台转发的内部请求，今日按 UTC 计算。</span>
      <button type="button" className="ci-button shrink-0" disabled={query.isFetching}
        onClick={() => void query.refetch()}>{query.isError ? '重试' : '刷新'}</button>
    </div>
    {query.isError && <p role="alert">读取内部转发用量失败</p>}
    {query.isPending && <p role="status">正在读取用量…</p>}
    {query.isSuccess && !rows.length && <p role="status">暂无内部转发记录</p>}
    {!!rows.length && <TableFrame label="内部转发用量" className="ci-table-scroll" tableClassName="ci-table ci-forwarding-table"
      header={<><th>上游账号</th><th>方向</th><th>今日请求</th><th>累计请求</th><th>回执</th><th>输入</th><th>缓存</th><th>缓存率</th><th>输出</th><th>最近调用</th></>}>
      {rows.map(row => <tr key={row.account}>
        <td>{names.get(row.account) ?? row.account}</td>
        <td data-field-description="Agent 经平台网关转发到上游">Agent → 上游</td>
        <td>{row.today.toLocaleString()}</td>
        <td>{row.requests.toLocaleString()}</td>
        <td>{row.receipts.toLocaleString()}</td>
        {tokens(row.input_tokens)}{tokens(row.cached_tokens)}<td>{cacheRate(row)}</td>{tokens(row.output_tokens, 'output')}
        <td>{row.last_used_at ? formatDisplayTimestamp(row.last_used_at) : '—'}</td>
      </tr>)}
    </TableFrame>}
  </div>;
}
